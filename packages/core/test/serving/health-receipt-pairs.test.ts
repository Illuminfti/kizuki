import { expect, spyOn, test } from "bun:test";
import { OWNER_AGENT_GRANT, addAgent, authenticate, initAgents } from "../../src/agents";
import { applyCanonWrite } from "../../src/canon/apply";
import { parseWorldAdmission } from "../../src/contracts/world-admission";
import { authorizedSupportSql } from "../../src/world/policy-sql";
import { prefetchWorldReceiptClaims } from "../../src/world/pipeline/eligible";
import { worldAdmissionHash, worldBasisAllowed, worldCanonPath, worldClaimHandle } from "../../src/canon/world-materialization";
import { getClaim } from "../../src/claims/store";
import { runPurge } from "../../src/ledger/purge";
import { revokeSourceGrant } from "../../src/ledger/source-grants";
import { eligible, loadHealthCanon, pageDecision } from "../../src/serving/canon";
import { serveHealth, type HealthV2Data } from "../../src/serving/health";
import { ENVELOPE_V2_SCHEMA, type ServeContext } from "../../src/serving/types";
import { budget, canonFixture } from "../canon/helpers";
import { observe } from "../helpers/noninterference";
import { worldSeed, type WorldSeedOptions } from "../helpers/world-seed";

function fixture() {
  const f = canonFixture();
  initAgents(f.db);
  const agent = addAgent(f.db, "receipt-reader", { ...OWNER_AGENT_GRANT, ceiling: "public" });
  const reader: ServeContext = { db: f.db, vaultPath: f.vault, principal: authenticate(f.db, agent.token)! };
  const page = async (id: number, options: WorldSeedOptions = {}) => {
    const seed = await worldSeed(f.db, { subject: "topic:sample-" + id, label: "Orchard " + id, discover: false, ...options });
    const path = worldCanonPath(worldClaimHandle(f.db, seed.claims[0]!)!);
    applyCanonWrite(f.io, seed.claims.map(key => getClaim(f.db, key)!),
      { action: "create", rel_path: path }, { writer: "loop", budget: budget() });
    return seed;
  };
  return { ...f, reader, page };
}

function check(reader: ServeContext, expected: number) {
  const index = loadHealthCanon(reader);
  const scalar = index.pages.filter(p => eligible(p) && pageDecision(index, reader.principal.grant, p).allow);
  expect(scalar.length).toBe(expected);
  expect(serveHealth(reader).data?.pages.servable).toBe(expected);
  const v2 = serveHealth(reader, ENVELOPE_V2_SCHEMA).data as unknown as HealthV2Data;
  expect(v2.counts.servable_pages).toBe(expected);
}

test("scoped health batches typed receipts without changing either envelope", async () => {
  const f = fixture();
  try {
    const predicates = Array.from({ length: 6 }, (_, i) => ({
      predicate: "concept.definition", object: { kind: "literal" as const, value: "Fruit " + i },
    }));
    const first = await f.page(0, { predicates });
    for (let i = 1; i < 6; ++i) await f.page(i, { predicates, sourceKey: first.sourceKey, occurrence: i % 2 === 0 });
    for (const contract of ["kizuki.envelope/v1", ENVELOPE_V2_SCHEMA] as const) {
      // A caller-supplied budget always uses the ordinary proof path.
      const scalar = await observe(f.reader, {
        name: "shared budget", run: ctx => serveHealth({ ...ctx, worldReadBudget: { bytes: 0, verifiedClaims: new WeakMap() } }, contract),
      });
      const batch = await observe(f.reader, { name: "health", run: ctx => serveHealth(ctx, contract) });
      expect(scalar.error).toBeNull();
      expect(batch.error).toBeNull();
      expect(batch.bytes).toBe(scalar.bytes);
      expect(batch.stats.statements!).toBeLessThan(scalar.stats.statements! * 0.8);
    }
    check(f.reader, 6);
  } finally { f.dispose(); }
});

test("scoped health checks the exact receipted support even after 33 earlier candidates", async () => {
  const f = fixture();
  try {
    const first = await f.page(1);
    await f.page(2);
    const claim = first.claims[0]!;
    const original = f.db.query<{ support_key: string }, [string]>(
      "SELECT support_key FROM claim_v2_support WHERE claim_id=?",
    ).get(claim)!.support_key;
    // Unrelated, syntactically readable supports must neither crowd out nor substitute for a pinned proof.
    for (let i = 0; i < 33; ++i) {
      const key = i.toString(16).padStart(64, "0");
      f.db.query(`INSERT INTO claim_v2_support(support_key,claim_id,anchors,source_key,grant_revision,admission,admitted_at,support_origin)
        SELECT ?,claim_id,anchors,source_key,grant_revision,admission,admitted_at,support_origin FROM claim_v2_support WHERE support_key=?`)
        .run(key, original);
      f.db.query(`INSERT INTO claim_v2_support_events(support_key,event_id,event_content_hash)
        SELECT ?,event_id,event_content_hash FROM claim_v2_support_events WHERE support_key=?`).run(key, original);
    }
    expect(f.db.query<{ n: number }, [string, string]>(
      "SELECT count(*) AS n FROM claim_v2_support WHERE claim_id=? AND support_key<?",
    ).get(claim, original)!.n).toBe(33);
    check(f.reader, 2);
    f.db.query("UPDATE claim_v2_support SET admission=json_set(admission,'$.confidence',0.75) WHERE support_key=?")
      .run(original);
    check(f.reader, 1);
  } finally { f.dispose(); }
});

test("scoped health reads current evidence, authorization and corroboration on each projection", async () => {
  const f = fixture();
  try {
    const first = await f.page(1);
    const second = await f.page(2, { perspectiveEvidence: true });
    const third = await f.page(3);
    await f.page(4);
    check(f.reader, 4);
    const repeated = await worldSeed(f.db, {
      sourceKey: first.sourceKey, subject: "topic:sample-1", label: first.label, discover: false,
    });
    expect(repeated.claims[0]).toBe(first.claims[0]!);
    f.db.query(`UPDATE claim_v2_support SET admission=json_set(admission,'$.rendering.body','agent access')
      WHERE support_key IN (SELECT support_key FROM claim_v2_support_events WHERE event_id=?)`).run(repeated.eventId);
    check(f.reader, 3);
    f.db.query("UPDATE events SET text='Altered' WHERE event_id=?").run(second.eventId);
    check(f.reader, 2);
    revokeSourceGrant(f.db, { source_key: third.sourceKey, expected_revision: 1, operation_id: "receipt-revoke" });
    check(f.reader, 1);
  } finally { f.dispose(); }
});

test("a hidden typed page cannot alter scoped health bytes, errors or statement and row counts", async () => {
  const f = fixture();
  try {
    await f.page(1);
    await f.page(2);
    const read = () => observe(f.reader, { name: "typed health", run: ctx => serveHealth(ctx, ENVELOPE_V2_SCHEMA) });
    serveHealth(f.reader, ENVELOPE_V2_SCHEMA);
    const before = await read();
    expect(before.error).toBeNull();
    const hidden = await f.page(3, { floor: "private" });
    expect(await read()).toEqual(before);
    revokeSourceGrant(f.db, { source_key: hidden.sourceKey, expected_revision: 1, operation_id: "hidden-revoke" });
    expect(await read()).toEqual(before);
  } finally { f.dispose(); }
});

test("support byte limits apply independently to each page and respect a supplied request budget", async () => {
  const f = fixture();
  try {
    const predicates = Array.from({ length: 4 }, (_, i) => ({
      predicate: "concept.definition", object: { kind: "literal" as const, value: "Leaf " + i },
    }));
    for (let i = 0; i < 3; ++i) {
      const seed = await f.page(i, { predicates });
      // JSON whitespace raises the byte charge and leaves the parsed admission and receipt hash intact.
      f.db.query("UPDATE claim_v2_support SET admission=admission||? WHERE source_key=?")
        .run(" ".repeat(i === 0 ? 365_000 : 200_000), seed.sourceKey);
    }
    check(f.reader, 2);
    const worldReadBudget = { bytes: 2 * 1024 * 1024 - 1, verifiedClaims: new WeakMap() };
    expect(serveHealth({ ...f.reader, worldReadBudget }).data?.pages.servable).toBe(0);
    expect(worldReadBudget.bytes).toBeGreaterThan(2 * 1024 * 1024);
  } finally { f.dispose(); }
});

test("grant type, subject and purpose still restrict every receipt event, and purge erases its proof", async () => {
  const f = fixture();
  try {
    const first = await f.page(1);
    await f.page(2);
    await f.page(3, { purposes: ["capture", "derive"] });
    const scoped = (name: string, types: string[], subjects: string[] | null = null) => {
      const agent = addAgent(f.db, name, {
        ...OWNER_AGENT_GRANT, ceiling: "public", types, subjects,
      });
      return { ...f.reader, principal: authenticate(f.db, agent.token)! };
    };
    check(f.reader, 2);
    check({ ...f.reader, sourcePurpose: "derive" }, 3);
    check(scoped("read-all", ["topic", "claim", "note"]), 2);
    // Typed pages here have no frontmatter subjects. A subject match in the event alone is insufficient.
    check(scoped("deny-page", ["topic", "claim", "note"], ["topic:sample-1"]), 0);
    check(scoped("deny-event", ["topic", "claim"]), 0);
    check(scoped("deny-claim", ["topic", "note"]), 0);
    check({ ...f.reader, selection: { source: { sourceKey: first.sourceKey, captureEventId: null } } }, 1);
    await runPurge(f.db, f.vault, { event_id: first.eventId }, "synthetic receipt purge");
    check({ ...f.reader, sourcePurpose: "derive" }, 2);
  } finally { f.dispose(); }
});

test("hidden evidence on the very same claim cannot provide a hold or change work", async () => {
  const f = fixture();
  try {
    const first = await f.page(1);
    await f.page(2);
    const hidden = await worldSeed(f.db, {
      sourceKey: first.sourceKey, subject: "topic:sample-1", label: first.label, floor: "private", discover: false,
    });
    expect(hidden.claims).toEqual(first.claims);
    check(f.reader, 2);
    const read = () => observe(f.reader, { name: "same claim", run: ctx => serveHealth(ctx, ENVELOPE_V2_SCHEMA) });
    const before = await read();
    expect(before.error).toBeNull();
    f.db.query(`UPDATE claim_v2_support SET admission=json_set(admission,'$.rendering.body','agent access')
      WHERE support_key IN (SELECT support_key FROM claim_v2_support_events WHERE event_id=?)`).run(hidden.eventId);
    expect(await read()).toEqual(before);
    check(f.reader, 2);
  } finally { f.dispose(); }
});

test("repeated v1 receipt content avoids reparsing and charges the same bytes from live evidence", async () => {
  const f = fixture();
  try {
    await f.page(0);
    await f.page(1, { occurrence: true });
    const rows = f.db.query<{
      claim_id: string; semantic_key: string; support_key: string; admission: string;
    }, []>(`SELECT s.claim_id,m.semantic_key,s.support_key,s.admission
      FROM claim_v2_support s JOIN claim_v2_semantics m USING(claim_id) ORDER BY s.claim_id`).all();
    expect(rows.length).toBeGreaterThanOrEqual(2);
    const basis = rows.map(row => ({
      claim_id: row.claim_id, semantic_key: row.semantic_key, supports: [{
        support_key: row.support_key,
        admission_hash: worldAdmissionHash(parseWorldAdmission(JSON.parse(row.admission))!),
      }],
    }));
    const bytes = rows.reduce((n, r) => n + Buffer.byteLength(r.admission), 0);
    const target = rows[0]!;
    const assess = (expected = basis, start = 0) => f.db.transaction(() => {
      const fresh = prefetchWorldReceiptClaims(f.reader, [expected])!;
      const budget = fresh();
      budget.bytes = start;
      const parse = spyOn(JSON, "parse");
      try {
        const admitted = worldBasisAllowed({ ...f.reader, worldReadBudget: budget }, expected, false, budget);
        return { admitted, bytes: budget.bytes, parsed: parse.mock.calls.some(args => args[0] === target.admission) };
      } finally { parse.mockRestore(); }
    }).deferred();
    expect(assess()).toEqual({ admitted: true, bytes, parsed: true });
    expect(assess()).toEqual({ admitted: true, bytes, parsed: false });
    expect(assess(basis, 2 * 1024 * 1024 - bytes).admitted).toBe(true);
    expect(assess(basis, 2 * 1024 * 1024 - bytes + 1).admitted).toBe(false);

    f.db.transaction(() => {
      const fresh = prefetchWorldReceiptClaims(f.reader, [basis])!;
      const principal = f.reader.principal;
      if (principal.kind !== "agent") throw Error("missing reader");
      const warm = fresh();
      const keys = spyOn(Object, "keys");
      let recanonicalized: number;
      try {
        expect(worldBasisAllowed({ ...f.reader, worldReadBudget: warm }, basis, false, warm)).toBe(true);
        recanonicalized = keys.mock.calls.filter(([obj]) => obj === principal).length;
      } finally { keys.mockRestore(); }
      // A caller cannot lend even a warmed batch to a more restricted grant
      // or keep its decisions after a change of purpose in the same snapshot.
      const narrow = { ...principal, grant: { ...principal.grant, types: ["topic", "claim"] } };
      expect(worldBasisAllowed({ ...f.reader, principal: narrow, worldReadBudget: warm }, basis, false, warm)).toBe(false);
      for (const purpose of ["derive", "recall"] as const) {
        const ctx = { ...f.reader, sourcePurpose: purpose };
        const independent = worldBasisAllowed(ctx, basis);
        const each = fresh();
        expect(worldBasisAllowed({ ...ctx, worldReadBudget: each }, basis, false, each)).toBe(independent);
      }
      expect(recanonicalized).toBe(0);
    }).deferred();
    const bad = structuredClone(basis);
    bad[0]!.supports[0]!.admission_hash = "0".repeat(64);
    expect(assess(bad).admitted).toBe(false);
    bad[0]!.supports[0]!.admission_hash = basis[0]!.supports[0]!.admission_hash;
    bad[0]!.semantic_key = "f".repeat(64);
    expect(assess(bad).admitted).toBe(false);
    for (const sql of [
      "DELETE FROM semantic_allocations WHERE support_key=?",
      "UPDATE claim_v2_support SET anchors='[]' WHERE support_key=?",
      "UPDATE claim_v2_support SET grant_revision=grant_revision+1 WHERE support_key=?",
      "UPDATE claim_v2_support_events SET event_content_hash=lower(hex(zeroblob(32))) WHERE support_key=?",
      "UPDATE claim_v2_semantics SET payload=json_set(payload,'$.predicate','concept.other') WHERE claim_id=(SELECT claim_id FROM claim_v2_support WHERE support_key=?)",
    ]) {
      f.db.exec("SAVEPOINT change_proof");
      try {
        expect(f.db.query(sql).run(target.support_key).changes).toBeGreaterThan(0);
        expect(assess().admitted).toBe(false);
      } finally { f.db.exec("ROLLBACK TO change_proof; RELEASE change_proof"); }
      expect(assess().admitted).toBe(true);
    }
    // A changed but equivalent admission must re-enter the authoritative parser.
    f.db.query("UPDATE claim_v2_support SET admission=admission||' ' WHERE support_key=?").run(target.support_key);
    target.admission += " ";
    expect(assess()).toEqual({ admitted: true, bytes: bytes + 1, parsed: true });
    expect(assess()).toEqual({ admitted: true, bytes: bytes + 1, parsed: false });
  } finally { f.dispose(); }
});

for (const v2 of [false,true]) {
  for (const during of [false,true]) {
    test(`caller budget preserves charges but never receipt proofs (v2=${v2}, retry=${during})`,async()=>{
      const f=fixture();
      try {
        const first=await f.page(1);
        await f.page(2);
        const change=()=>expect(f.db.query("UPDATE claim_v2_support SET anchors='[]' WHERE claim_id=?")
          .run(first.claims[0]!).changes).toBe(1);
        // Mutate after the read snapshot closes but before the gate seals
        // it. This exercises the internal retry on a single connection.
        let attempts=0;
        const db=new Proxy(f.db,{get(target,prop) {
          if (prop==="transaction") return (run:()=>unknown)=>{
            const tx=target.transaction(run);
            return Object.assign((...args:[])=>tx(...args),{
              immediate:tx.immediate,exclusive:tx.exclusive,
              deferred:()=>{
                const result=tx.deferred();
                if (typeof result==="object" && result!==null && "served" in result) {
                  attempts++;
                  if (during && attempts===1) change();
                }
                return result;
              },
            });
          };
          const value=Reflect.get(target,prop,target);
          return typeof value==="function" ? value.bind(target) : value;
        }});
        const worldReadBudget: NonNullable<ServeContext["worldReadBudget"]>={bytes:1,verifiedClaims:new WeakMap()};
        const reader={...f.reader,db,worldReadBudget};
        const read=(ctx: ServeContext)=>v2
          ? (serveHealth(ctx,ENVELOPE_V2_SCHEMA).data as unknown as HealthV2Data).counts.servable_pages
          : serveHealth(ctx).data!.pages.servable;
        const count=()=>f.db.query<{n:number},[]>("SELECT count(*) n FROM agent_audit").get()!.n;
        if(!during) {
          expect(read(reader)).toBe(2);
          change();
        }
        const start=count(), prior=worldReadBudget.bytes;
        const current=read(reader);
        expect(count()-start).toBe(1);
        expect(attempts).toBe(2);
        expect(read(f.reader)).toBe(1);
        expect(current).toBe(1);
        expect(worldReadBudget.bytes).toBeGreaterThan(prior);
        expect(worldReadBudget.claimVerifications).toBeUndefined();
      } finally {f.dispose();}
    });
  }
}

test("each health scan reuses only its own pair cursor and releases it on partial fallback", async () => {
  const f = fixture();
  try {
    const first = await f.page(0);
    for (let i=1;i<35;i++) await f.page(i,{sourceKey:first.sourceKey});
    const cursors: { closed():boolean; executions: number }[] = [];
    let interrupt = false;
    const db = new Proxy(f.db, {get(target,key) {
      if (key === "prepare") return (sql: string) => {
        const statement = target.prepare(sql);
        if (!sql.includes("CROSS JOIN claim_v2_support s ON s.support_key=json_extract(j.value")) return statement;
        const cursor = {closed:()=>Reflect.get(statement,"isFinalized")===true, executions:0};
        cursors.push(cursor);
        return new Proxy(statement,{get(source,prop) {
          if (prop==="iterate") return function*(...values: Parameters<typeof statement.iterate>) {
            cursor.executions++;
            for (const row of source.iterate(...values)) {
              yield row;
              if (interrupt) {
                interrupt = false;
                throw new Error("force scalar fallback");
              }
            }
          };
          const value=Reflect.get(source,prop,source);
          return typeof value==="function" ? value.bind(source) : value;
        }});
      };
      const value=Reflect.get(target,key,target);
      return typeof value==="function" ? value.bind(target) : value;
    }});
    const view={...f.reader,db};
    for (let i=1;i<=2;i++) {
      expect(serveHealth(view).data?.pages.servable).toBe(35);
      expect(cursors).toHaveLength(i);
      expect(cursors.at(-1)?.executions).toBe(2);
      expect(cursors.every(c=>c.closed())).toBeTrue();
    }
    interrupt = true;
    expect((serveHealth(view, ENVELOPE_V2_SCHEMA).data as unknown as HealthV2Data).counts.servable_pages).toBe(35);
    expect(interrupt).toBeFalse();
    expect(cursors).toHaveLength(4);
    expect(cursors.every(c=>c.closed())).toBeTrue();
    expect(cursors.slice(2).map(c=>c.executions)).toEqual([1,1]);
  } finally { f.dispose(); }
},60_000);

test("health derives time and class facts once per visible page and releases them before the next snapshot", async () => {
  const f = fixture();
  try {
    const first = await f.page(0);
    await f.page(1, { sourceKey: first.sourceKey });
    const bounded = addAgent(f.db, "dated-reader", {
      ...OWNER_AGENT_GRANT, ceiling: "public", since: "1900-01-01T00:00:00.000Z", deny_classes: ["credential"],
    });
    let classes = 0;
    let times = 0;
    const db = new Proxy(f.db, { get(target,key) {
      if (key === "query") return (sql: string) => {
        if (sql.includes("SELECT credential FROM canon_page_classes")) classes++;
        if (sql.includes("SELECT event_id, occurred_at FROM events WHERE event_id IN")) times++;
        return target.query(sql);
      };
      const value = Reflect.get(target,key,target);
      return typeof value === "function" ? value.bind(target) : value;
    }});
    const reader = { ...f.reader, principal: authenticate(f.db, bounded.token)!, db };
    for (let i=0; i<2; ++i) {
      classes = times = 0;
      expect(serveHealth(reader).data?.pages.servable).toBe(2);
      expect([classes,times]).toEqual([2,2]);
      classes = times = 0;
      expect((serveHealth(reader, ENVELOPE_V2_SCHEMA).data as unknown as HealthV2Data).counts.servable_pages).toBe(2);
      expect([classes,times]).toEqual([2,2]);
    }
    f.db.query("INSERT INTO event_classes(event_id,class) VALUES (?, 'credential')").run(first.eventId);
    check(reader,1);
    f.db.query("DELETE FROM event_classes WHERE event_id=?").run(first.eventId);
    check(reader,2);
    f.db.query("UPDATE events SET occurred_at='1899-12-01T00:00:00.000Z' WHERE event_id=?").run(first.eventId);
    check(reader,1);
  } finally { f.dispose(); }
});


test("the selected support shortcut matches the scalar predicate for every field mask", async () => {
  const f = fixture();
  try {
    const first = await f.page(0);
    await f.page(1, { purposes: ["capture", "derive"] });
    const ordinary = authorizedSupportSql(f.reader);
    const grouped = authorizedSupportSql(f.reader, "s", true);
    expect(grouped.sql).not.toEqual(ordinary.sql);
    const query = (rule: typeof ordinary) => f.db.query<{support_key: string}, (string|number)[]>(
      `SELECT s.support_key FROM claim_v2_support s WHERE ${rule.sql} ORDER BY s.support_key`
    ).all(...rule.bindings);
    const visible = query(ordinary);
    expect(visible.length).toBeGreaterThan(0);
    expect(query(grouped)).toEqual(visible);
    const fields = ["text","subjects","metadata","attachments"];
    const update = f.db.query(`UPDATE source_grants SET policy=json_set(policy,
      '$.allowed_fields',json(?),'$.sensitivity_floor',?) WHERE source_key=?`);
    for (const mask of Array.from({length:16}, (_,i)=>i)) {
      for (const floor of ["private","public"]) {
        update.run(JSON.stringify(fields.filter((_,i)=>mask & (1<<i))),floor,first.sourceKey);
        for (const attachments of ["[]","[ ]",'[{"name":"synthetic"}]']) {
          f.db.query("UPDATE events SET attachments=? WHERE event_id=?").run(attachments,first.eventId);
          const expected = query(ordinary);
          expect(query(grouped)).toEqual(expected);
          if (floor === "private") expect(expected).toEqual([]);
        }
      }
    }
    f.db.query("INSERT INTO event_classes(event_id,class) VALUES (?, 'credential')").run(first.eventId);
    expect(query(grouped)).toEqual([]);
    expect(query(ordinary)).toEqual([]);
  } finally { f.dispose(); }
});

for (const field of ["subjects", "metadata", "attachments"] as const) {
  test("bulk support keeps scalar JSON errors for damaged " + field + " and matches denials", async () => {
    const f = fixture();
    try {
      const first = await f.page(0);
      const hidden = await f.page(1, { purposes: ["capture", "derive"] });
      f.db.exec("UPDATE events SET attachments='[]'");
      const query = (bulk: boolean) => {
        const rule = authorizedSupportSql(f.reader, "s", bulk);
        using q = f.db.prepare<{support_key: string}, (string|number)[]>(
          `SELECT s.support_key FROM claim_v2_support s WHERE ${rule.sql} ORDER BY s.support_key`,
        );
        return q.all(...rule.bindings);
      };
      const visible = query(false);
      expect(visible.length).toBeGreaterThan(0);
      expect(query(true)).toEqual(visible);
      const damage = (id: string) => {
        f.db.exec("PRAGMA ignore_check_constraints = ON");
        try { f.db.query(`UPDATE events SET ${field}='??' WHERE event_id=?`).run(id); }
        finally { f.db.exec("PRAGMA ignore_check_constraints = OFF"); }
      };
      // A damaged hidden event may be evaluated before the purpose
      // predicate. Preserve the actual scalar result, including errors.
      const probe = (bulk: boolean) => {
        try { return query(bulk); }
        catch (error) {
          if (error instanceof Error && /malformed JSON/.test(error.message)) return "malformed";
          throw error;
        }
      };
      f.db.exec("SAVEPOINT damage_hidden");
      damage(hidden.eventId);
      expect(probe(true)).toEqual(probe(false));
      f.db.exec("ROLLBACK TO damage_hidden; RELEASE damage_hidden");
      expect(query(true)).toEqual(visible);
      damage(first.eventId);
      expect(() => query(false)).toThrow(/malformed JSON/);
      expect(() => query(true)).toThrow(/malformed JSON/);
    } finally { f.dispose(); }
  });
}
