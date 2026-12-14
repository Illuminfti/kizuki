import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { revokeAgent, setGrant } from "../../src/agents";
import { acceptInBatch, createAcceptBatchContext } from "../../src/ledger/ledger";
import { EXTRACT_BACKLOG_CAP } from "../../src/serve/types";
import { openLedger } from "../../src/ledger/db";
import { openLedgerRead } from "../../src/ledger/read-context";
import { hardenLedgerFile } from "../../src/vault/init";
import { loadHealthCanon, trimServingCaches } from "../../src/serving/canon";
import { extractBacklog } from "../../src/serve/doctor-rails";
import { advanceExtractCheckpoint } from "../../src/serve/extract-checkpoint";
import { buildHealthV2 } from "../../src/serving/health-v2";
import { purgeEvents } from "../../src/ledger/purge";
import { reserveServingAudit } from "../../src/serving/audit-capability";
import { readOwnerReceiptHistory } from "../../src/serving/receipt-history";
import { gate, guardLedgerRead, type ServeCall } from "../../src/serving/gate";
import { ENVELOPE_SCHEMA, ENVELOPE_V2_SCHEMA } from "../../src/serving/types";
import { listClaims } from "../../src/claims/store";
import { bindSourceEvent, revokeSourceGrant, setSourceGrant, sourceCaptureAdmission } from "../../src/ledger/source-grants";
import { claimReader } from "../../src/serving/claims";
import { serveHealth, type HealthV2Data } from "../../src/serving/health";
import { authorizeEventsBatch, createSourceGrantLookup, eventDecision, readServableEvents } from "../../src/serving/ledger";
import type { ServeContext } from "../../src/serving/types";
import { authorizedEventSql } from "../../src/world/policy-sql";
import { observe } from "../helpers/noninterference";
import { ulid } from "../../src/util/ulid";
import { validEvent } from "../fixtures";
import { serveFixture, storeEvent } from "./helpers";

// Independent references use the regular record readers, not the health counter.
function reference(ctx: ServeContext) {
  const grant = ctx.principal.grant;
  const reader = claimReader(ctx.db, grant, { owner: false, purpose: ctx.sourcePurpose ?? "recall" }, ctx.selection);
  const claims = listClaims(ctx.db, { status: "live", limit: 100_000, filter: reader.canRead, scope: reader.scope });
  const sql = authorizedEventSql(ctx);
  const ids = ctx.db.query<{ event_id: string }, (string | number)[]>(
    `SELECT event_id FROM events WHERE ${sql.clauses.join(" AND ")} ORDER BY event_id LIMIT 100000`,
  ).all(...sql.bindings).map(row => row.event_id);
  const facts = readServableEvents(ctx.db, ids);
  const events = ids.filter(id => {
    const event = facts.get(id);
    return event !== undefined && eventDecision(grant, event, ctx).allow;
  });
  return { claims, events };
}

function check(ctx: ServeContext) {
  const { claims, events } = reference(ctx);
  const counts = { live_claims: claims.length, events: events.length };
  expect(serveHealth(ctx).data).toMatchObject(counts);
  const data = serveHealth(ctx, "kizuki.envelope/v2").data as unknown as HealthV2Data;
  expect(data.counts).toMatchObject(counts);
  return counts;
}

test("agent health applies the exact selection before counting, even on a cache hit", async () => {
  const f = await serveFixture();
  try {
    const ctx = f.agent("reader-private");
    const { claims } = reference(ctx);
    expect(claims.length).toBeGreaterThan(1);
    const one = { ...ctx, selection: { claimIds: [claims[0]!.claim_id] } };
    expect(check(one).live_claims).toBe(1);
    expect(check({ ...ctx, selection: { claimIds: [] } }).live_claims).toBe(0);
    expect(check({ ...ctx, selection: { subjects: [] } })).toEqual({ live_claims: 0, events: 0 });
    expect(check(ctx).live_claims).toBe(claims.length);
    expect(check(one).live_claims).toBe(1);
  } finally { f.dispose(); }
});

test("scoped counters agree with full record decisions under grant and purpose changes", async () => {
  const f = await serveFixture();
  try {
    for (const name of ["typed", "windowed", "subjected", "reader-public", "reader-personal", "reader-private"]) {
      check(f.agent(name));
    }
    const reader = f.agent("reader-public");
    const eventId = f.events["public"]!;
    const policy = { purposes: ["capture", "recall", "derive"], allowed_fields: ["text", "subjects", "attachments", "metadata"],
      retention: "persistent_owned_until_revoked", egress: "local_only", sensitivity_floor: "public" };
    const source_key = f.sourceKey;
    setSourceGrant(f.db, { source_key, expected_revision: 0, operation_id: "counts-allow", policy });
    bindSourceEvent(f.db, eventId, sourceCaptureAdmission(f.db, "fixture", source_key)!);
    expect(check(reader).events).toBe(1);
    expect(check({ ...reader, sourcePurpose: "extract" })).toEqual({ live_claims: 0, events: 0 });
    expect(check({ ...reader, selection: { source: { sourceKey: null, captureEventId: f.events["private"]! } } }).events).toBe(0);
    setSourceGrant(f.db, { source_key, expected_revision: 1, operation_id: "counts-floor", policy: { ...policy, sensitivity_floor: "private" } });
    expect(check(reader)).toEqual({ live_claims: 0, events: 0 });
    const high = f.agent("reader-private");
    expect(check(high).events).toBe(1);
    revokeSourceGrant(f.db, { source_key, expected_revision: 2, operation_id: "counts-revoke" });
    expect(check(high)).toEqual({ live_claims: 0, events: 0 });
    expect(serveHealth(high).data?.connections).toEqual([]);
  } finally { f.dispose(); }
});

test("missing and malformed claim labels never become private permission", async () => {
  const f = await serveFixture();
  try {
    const ctx = f.agent("reader-private");
    const { claims } = reference(ctx);
    expect(claims.length).toBeGreaterThan(1);
    const id = claims[0]!.claim_id;
    const one = { ...ctx, selection: { claimIds: [id] } };
    expect(check(one).live_claims).toBe(1);
    for (const malformed of [null, "unknown"]) {
      f.db.query("UPDATE claims SET sensitivity = ? WHERE claim_id = ?").run(malformed, id);
      expect(check(one).live_claims).toBe(0);
    }
    f.db.query("UPDATE claims SET sensitivity = 'private', provenance='[]' WHERE claim_id = ?").run(id);
    expect(check(one).live_claims).toBe(0);
  } finally { f.dispose(); }
});

test("an empty text field is not extraction permission or a connection witness", async () => {
  const f = await serveFixture();
  try {
    const source_key = f.sourceKey;
    const eventId = storeEvent(f.db, "empty-field", "2026-02-28T10:52:00Z", "", "person:ada", "public");
    const policy = { purposes: ["capture", "recall", "extract"], allowed_fields: ["subjects", "metadata", "attachments"],
      retention: "persistent_owned_until_revoked", egress: "local_only", sensitivity_floor: "public" };
    setSourceGrant(f.db, { source_key, expected_revision: 0, operation_id: "empty-nontext", policy });
    bindSourceEvent(f.db, eventId, sourceCaptureAdmission(f.db, "fixture", source_key)!);
    const reader = f.agent("reader-public");
    const extract: ServeContext = { ...reader, sourcePurpose: "extract" };
    const matches = (ctx: ServeContext) => {
      const sql = authorizedEventSql(ctx);
      return f.db.query(`SELECT 1 FROM events WHERE event_id = ? AND ${sql.clauses.join(" AND ")}`)
        .get(eventId, ...sql.bindings) !== null;
    };
    expect(matches(extract)).toBe(false);
    expect(matches({ ...f.owner(), sourcePurpose: "extract" })).toBe(false);
    expect(serveHealth(extract).data?.connections).toEqual([]);
    const denied = serveHealth(extract, "kizuki.envelope/v2").data as unknown as HealthV2Data;
    expect(denied.counts.connections).toBe(0);
    expect(denied.backlog.extract_events).toBe(0);
    expect(check(reader).events).toBe(1);
    expect(serveHealth(reader).data?.connections).toHaveLength(1);
    f.db.query("UPDATE events SET text = ? WHERE event_id = ?").run("\0non-empty", eventId);
    expect(matches(reader)).toBe(false);
    expect(matches(f.owner())).toBe(false);
    expect(serveHealth(reader).data?.connections).toEqual([]);
    f.db.query("UPDATE events SET text = '' WHERE event_id = ?").run(eventId);
    setSourceGrant(f.db, { source_key, expected_revision: 1, operation_id: "empty-text",
      policy: { ...policy, allowed_fields: [...policy.allowed_fields, "text"] } });
    expect(check(extract).events).toBe(1);
    expect(serveHealth(extract).data?.connections).toHaveLength(1);
  } finally { f.dispose(); }
});

test("a missing in-memory class cannot trigger a denied source lookup", async () => {
  const f = await serveFixture();
  try {
    const reader = f.agent("reader-public");
    const eventId = f.events["public"]!;
    const policy = { purposes: ["capture", "recall"], allowed_fields: ["text", "subjects", "metadata", "attachments"],
      retention: "persistent_owned_until_revoked", egress: "local_only", sensitivity_floor: "public" };
    setSourceGrant(f.db, { source_key: f.sourceKey, expected_revision: 0, operation_id: "counts-class", policy });
    bindSourceEvent(f.db, eventId, sourceCaptureAdmission(f.db, "fixture", f.sourceKey)!);
    f.db.query("INSERT OR IGNORE INTO event_classes(event_id, class) VALUES (?, 'credential')").run(eventId);
    const { classes: _classes, ...facts } = readServableEvents(f.db, [eventId]).get(eventId)!;
    const decisions = authorizeEventsBatch(reader, { ...reader.principal.grant, deny_classes: ["credential"] },
      [facts], () => { throw new Error("forbidden grant lookup"); });
    expect(decisions.get(eventId)).toEqual({ allow: false, reason: "held" });
  } finally { f.dispose(); }
});

test("a withdrawn occurrence invalidates selected pages even with unchanged page bytes", async () => {
  const f = await serveFixture();
  try {
    const occurrence = "a".repeat(64);
    f.db.query(`INSERT INTO claim_occurrences
         (occurrence_id, event_id, content_hash_version, event_content_hash, text_hash, origin_binding, accepted_at, start_utf16, end_utf16)
         SELECT ?, event_id, content_hash_version, content_hash, text_hash, origin_binding, accepted_at, 0, 1
           FROM events WHERE event_id = ?`).run(occurrence, f.events["public"]!);
    const ctx: ServeContext = { ...f.agent("reader-private"),
      selection: { subjects: [{ kind: "occurrence", id: occurrence }] } };
    expect(serveHealth(ctx).data?.pages.servable).toBeGreaterThan(0);
    f.db.query("DELETE FROM claim_occurrences WHERE occurrence_id=?").run(occurrence);
    expect(serveHealth(ctx).data?.pages.servable).toBe(0);
    const data = serveHealth(ctx, "kizuki.envelope/v2").data as unknown as HealthV2Data;
    expect(data.counts.servable_pages).toBe(0);
  } finally { f.dispose(); }
});

for (const contract of [ENVELOPE_SCHEMA, ENVELOPE_V2_SCHEMA]) {
  for (const change of ["grant", "claims"]) {
    test(`${contract} health refuses a concurrent ${change} change before publication`, async () => {
      const f = await serveFixture();
      const writer = openLedger(join(f.vaultPath, ".kizuki", "kizuki.db"));
      try {
        const ctx = f.agent("reader-private");
        const call = () => gate(ctx, "system_health", {}, () => {
          if (change === "grant") setGrant(writer, "reader-private", { ceiling: "public" });
          else {
            const updated = writer.query(`UPDATE claims SET authority = 'owner_correction'
              WHERE claim_id = (SELECT claim_id FROM claims WHERE authority <> 'owner_correction' LIMIT 1)`).run();
            expect(updated.changes).toBeGreaterThan(0);
          }
          return { canon: [], quoted: [], withheld: [], data: null };
        }, contract);
        expect(call).toThrow(change === "grant" ? "authority changed" : "memory changed");
      } finally { writer.close(); f.dispose(); }
    });
  }
}

for (const external of [false, true]) {
  test(`health rechecks page liveness when a ${external ? "second" : "same"} connection adds a tombstone`, async () => {
    const f = await serveFixture({ held:false });
    const writer = external ? openLedger(join(f.vaultPath, ".kizuki", "kizuki.db")) : f.db;
    try {
      const ctx = f.agent("reader-public");
      const before = serveHealth(ctx).data!.pages.servable;
      expect(before).toBeGreaterThan(0);
      expect(serveHealth(ctx).data!.pages.servable).toBe(before);
      const add = () => storeEvent(writer, "rec-public", "2026-02-28T10:00:00Z",
        "the public kettle is on", "person:ada", "public", true);
      expect(() => writer.transaction(() => { add(); throw new Error("undo"); })()).toThrow("undo");
      expect(serveHealth(ctx).data!.pages.servable).toBe(before);
      add();
      expect(serveHealth(ctx).data!.pages.servable).toBeLessThan(before);
      const v2 = serveHealth(ctx, ENVELOPE_V2_SCHEMA).data as unknown as HealthV2Data;
      expect(v2.counts.servable_pages).toBeLessThan(before);
    } finally { if (external) writer.close(); f.dispose(); }
  });
}

test("a tombstone bound to a page's exact source invalidates an otherwise identical scoped view", async () => {
  const f = await serveFixture({ held:false });
  try {
    const tomb = storeEvent(f.db, "rec-public", "2026-02-28T10:00:00Z",
      "the public kettle is on", "person:ada", "public", true);
    const source_key = f.sourceKey;
    setSourceGrant(f.db, { source_key, expected_revision: 0, operation_id: "serve-bind", policy: {
      purposes: ["capture", "recall", "derive"], allowed_fields: ["text", "subjects", "metadata", "attachments"],
      retention: "persistent_owned_until_revoked", egress: "local_only", sensitivity_floor: "public",
    } });
    const source = sourceCaptureAdmission(f.db, "fixture", source_key)!;
    bindSourceEvent(f.db, f.events["public"]!, source);
    const ctx = f.agent("reader-public");
    const a = serveHealth(ctx).data!;
    expect(a.pages.servable).toBeGreaterThan(0);
    bindSourceEvent(f.db, tomb, source);
    const b = serveHealth(ctx).data!;
    expect(b.events).toBe(0);
    expect(b.pages.servable).toBeLessThan(a.pages.servable);
  } finally { f.dispose(); }
});

test("scoped health refuses malformed active grants even after a warm successful projection", async () => {
  const f = await serveFixture({ held: false });
  try {
    const source_key = f.sourceKey;
    const eventId = storeEvent(f.db, "fixture-only", "2026-02-28T11:00:00Z", "fixture", "person:ada", "public");
    setSourceGrant(f.db, { source_key, expected_revision: 0, operation_id: "view-grant", policy: {
      purposes: ["capture", "recall", "derive"], allowed_fields: ["text", "subjects", "metadata", "attachments"],
      retention: "persistent_owned_until_revoked", egress: "local_only", sensitivity_floor: "public",
    } });
    bindSourceEvent(f.db, eventId, sourceCaptureAdmission(f.db, "fixture", source_key)!);
    const ctx = f.agent("reader-public");
    expect(check(ctx).events).toBe(1);
    f.db.query("UPDATE source_grants SET policy_digest = ? WHERE source_key = ?").run("1".repeat(64), source_key);
    expect(() => serveHealth(ctx)).toThrow();
    expect(() => serveHealth(ctx, ENVELOPE_V2_SCHEMA)).toThrow();
  } finally { f.dispose(); }
});

test("grouped health respects per-field policies, inherited classes and changes to individual rows", async () => {
  const f = await serveFixture({ held:false });
  try {
    const source_key = f.sourceKey, id = f.events["public"]!;
    const extra = storeEvent(f.db, "bulk-extra", "2026-02-28T11:00:00Z", "fixture", "person:ada", "public");
    const policy = { purposes:["capture","derive","recall"], allowed_fields:["text","subjects","metadata"],
      retention:"persistent_owned_until_revoked", egress:"local_only", sensitivity_floor:"public" };
    setSourceGrant(f.db, {source_key,expected_revision:0,operation_id:"bulk-floor",policy});
    const source = sourceCaptureAdmission(f.db, "fixture", source_key)!;
    for (const key of [id,extra]) bindSourceEvent(f.db, key, source);
    const ctx = f.agent("reader-public");
    const before = check(ctx);
    expect(before.events).toBe(2);
    expect(before.live_claims).toBeGreaterThan(0);
    f.db.query("UPDATE events SET attachments = '[{}]' WHERE event_id = ?").run(id);
    const denied = check(ctx);
    expect(denied.events).toBe(1);
    expect(denied.live_claims).toBe(0);
    f.db.query("UPDATE events SET attachments = '[ ]' WHERE event_id = ?").run(id);
    expect(check(ctx)).toEqual(before);
    f.db.query("UPDATE events SET attachments = '[]' WHERE event_id = ?").run(id);
    f.db.query("INSERT OR IGNORE INTO event_classes(event_id, class) VALUES (?, 'credential')").run(id);
    setGrant(f.db, "reader-public", {deny_classes:["credential"]});
    expect(check(f.agent("reader-public"))).toEqual(denied);
    f.db.query("DELETE FROM event_classes WHERE event_id=?").run(id);
    expect(check(f.agent("reader-public"))).toEqual(before);
    const first = reference(ctx).claims[0]!;
    f.db.query("UPDATE claims SET provenance=? WHERE claim_id=?").run(JSON.stringify([extra,id,extra]), first.claim_id);
    expect(check(ctx)).toEqual(before);
    f.db.query("UPDATE claims SET provenance = '[]' WHERE claim_id = ?").run(first.claim_id);
    expect(check(ctx).live_claims).toBe(before.live_claims-1);
  } finally { f.dispose(); }
});

for (const contract of [ENVELOPE_SCHEMA,ENVELOPE_V2_SCHEMA] as const) {
  test("scoped health respects a query-only reader and its dedicated audit handle on " + contract, async () => {
    const f = await serveFixture({held:false});
    try {
      hardenLedgerFile(join(f.vaultPath,".kizuki/kizuki.db"));
      const read = openLedgerRead(f.vaultPath,{audit:true});
      try {
        const agent = f.agent("reader-private");
        if (agent.principal.kind !== "agent") throw new Error("expected scoped fixture");
        if (contract === ENVELOPE_V2_SCHEMA) serveHealth(agent, contract);
        const ctx = { ...agent, db: read.db };
        const before = f.db.query<{n:number},[]>("SELECT count(*) AS n FROM agent_audit").get()!.n;
        const reply = serveHealth(ctx,contract);
        expect(reply.data).toBeDefined();
        if (contract === ENVELOPE_V2_SCHEMA) {
          expect(reply.principal).toMatchObject({ kind: "principal" });
          const { token } = reply.principal as { token: string };
          const row = f.db.query("SELECT principal_id FROM world_wire_principal_targets WHERE wire_ref = ?").get(token);
          expect(row).toEqual({ principal_id: agent.principal.agent.agent_id });
        }
        expect(read.db.query("PRAGMA query_only").get()).toEqual({query_only:1});
        expect(f.db.query<{n:number},[]>("SELECT count(*) AS n FROM agent_audit").get()!.n).toBe(before+1);
      } finally { read.close(); }
    } finally {f.dispose();}
  });
}

test("owner scan stamps do not cross separate connections", async () => {
  const f = await serveFixture({held:false});
  const read = () => {
    const db = openLedger(join(f.vaultPath,".kizuki","kizuki.db"));
    try {return serveHealth({...f.owner(),db}).data!.pages.servable;} finally {db.close();}
  };
  try {
    const prior = read();
    storeEvent(f.db,"rec-public","2026-02-28T10:00:00Z","the public kettle is on","person:ada","public",true);
    const updated = read();
    trimServingCaches();
    const cold = read();
    expect(cold).toBeLessThan(prior);
    expect(updated).toBe(cold);
  } finally {f.dispose();}
});

for (const op of ["insert", "bind", "hidden"] as const) {
  test("an intervening " + op + " while building scoped health cannot publish stale counts",async () => {
    const f = await serveFixture({held:false});
    const writer = openLedger(join(f.vaultPath,".kizuki","kizuki.db"));
    try {
      const tombstone = () => storeEvent(writer,"rec-public","2026-02-28T10:00:00Z",
        "the public kettle is on","person:ada","public",true);
      let change:() => void = tombstone;
      if (op === "hidden") change = () => storeEvent(writer,"other-private","2026-02-28T11:00:00Z",
        "unrelated","person:ada","private");
      if (op === "bind") {
        const tomb=tombstone();
        const source_key=f.sourceKey;
        setSourceGrant(f.db,{source_key,expected_revision:0,operation_id:"delayed-binding",policy:{
          purposes:["capture","recall","derive"], allowed_fields:["text","subjects","metadata","attachments"],
          retention:"persistent_owned_until_revoked",egress:"local_only",sensitivity_floor:"public",
        }});
        const source=sourceCaptureAdmission(f.db,"fixture",source_key)!;
        bindSourceEvent(f.db,f.events["public"]!,source);
        change = () => bindSourceEvent(writer,tomb,source);
      }
      const ctx = f.agent("reader-public");
      const counts = (context:ServeContext) => (serveHealth(context,ENVELOPE_V2_SCHEMA).data as unknown as HealthV2Data).counts;
      const before = counts(ctx);
      let invoked=0;
      const actual = counts({...ctx,memtHealth:() => {
        if (++invoked===1) change();
        return {enabled:false,mode:"disabled",status:"disabled"};
      }});
      const latest=counts(ctx);
      if (op==="hidden") expect(latest).toEqual(before);
      else expect(latest.events).toBeLessThan(before.events);
      expect(actual).toEqual(latest);
      expect(invoked).toBe(1);
    } finally {writer.close();f.dispose();}
  });
}

for (const contract of [ENVELOPE_SCHEMA, ENVELOPE_V2_SCHEMA] as const) {
  test("health cannot release a nested reply before its surrounding transaction commits " + contract, async () => {
    const f = await serveFixture({ held: false });
    try {
      const before = serveHealth(f.owner()).data!.pages.servable;
      f.db.exec("BEGIN IMMEDIATE");
      try {
        storeEvent(f.db, "rec-public", "2026-02-28T10:00:00Z", "the public kettle is on", "person:ada", "public", true);
        for (const ctx of [f.owner(), f.agent("reader-private")]) {
          expect(() => serveHealth(ctx, contract)).toThrow();
        }
      } finally { f.db.exec("ROLLBACK"); }
      expect(serveHealth(f.owner()).data!.pages.servable).toBe(before);
    } finally { f.dispose(); }
  });
}

test("scoped health never upgrades a bare reader or publishes through a failed audit", async () => {
  const f = await serveFixture({ held: false });
  try {
    hardenLedgerFile(join(f.vaultPath, ".kizuki/kizuki.db"));
    const ctx = f.agent("reader-private");
    const bare = openLedgerRead(f.vaultPath);
    try {
      for (const contract of [ENVELOPE_SCHEMA, ENVELOPE_V2_SCHEMA]) {
        expect(() => serveHealth({ ...ctx, db: bare.db }, contract)).toThrow();
      }
      expect(bare.db.query("PRAGMA query_only").get()).toEqual({ query_only: 1 });
    } finally { bare.close(); }
    const reader = openLedgerRead(f.vaultPath, { audit: true });
    try {
      const sealed = () => serveHealth({ ...ctx, db: reader.db }, ENVELOPE_V2_SCHEMA);
      const identities = () => ["world_authorization_namespaces", "world_wire_principal_targets", "world_wire_refs"]
        .map(table => f.db.query("SELECT * FROM " + table).all());
      const before = identities();
      // A v2 identity is a durable opaque reference. Only an ordinary writer
      // can issue it. A read binding may use an existing grant-matched one.
      expect(sealed).toThrow();
      expect(identities()).toEqual(before);
      const identity = serveHealth(ctx, ENVELOPE_V2_SCHEMA).principal;
      const issued = identities();
      expect(sealed().principal).toEqual(identity);
      f.db.exec("CREATE TRIGGER block_health BEFORE UPDATE ON agent_audit BEGIN SELECT RAISE(IGNORE); END");
      expect(sealed).toThrow();
      expect(identities()).toEqual(issued);
      f.db.exec("DROP TRIGGER block_health");
      expect(sealed().data).toBeDefined();
      expect(identities()).toEqual(issued);
      setGrant(f.db, "reader-private", { ceiling: "public" });
      const revoked = identities();
      expect(sealed).toThrow();
      expect(identities()).toEqual(revoked);
      expect(reader.db.query("PRAGMA query_only").get()).toEqual({ query_only: 1 });
    } finally { reader.close(); }
  } finally { f.dispose(); }
});

test("a hot source encountered after a large cold prefix still amortizes validation", async () => {
  const f = await serveFixture({ held: false });
  try {
    setSourceGrant(f.db, { source_key: f.sourceKey, expected_revision: 0, operation_id: "hot-tail", policy: {
      purposes: ["capture", "recall"], allowed_fields: ["text", "subjects", "metadata", "attachments"],
      retention: "persistent_owned_until_revoked", egress: "local_only", sensitivity_floor: "public",
    } });
    const grant = createSourceGrantLookup(f.db);
    for (let i = 0; i < 2048; ++i) expect(grant("missing-" + i)).toBeNull();
    const hot = grant(f.sourceKey);
    expect(hot).not.toBeNull();
    expect(grant(f.sourceKey)).toBe(hot);
  } finally { f.dispose(); }
});

for (const change of ["private-insert", "hidden-policy"] as const) {
  test("a companion " + change + " cannot affect scoped bytes, errors or work", async () => {
    const f = await serveFixture({ held: false });
    const writer = openLedger(join(f.vaultPath, ".kizuki", "kizuki.db"));
    try {
      const ctx = f.agent("reader-public");
      const other = ulid();
      f.db.query(`INSERT INTO connections(connector_id, source_key, config, secret_refs, connected_at)
        SELECT connector_id, ?, config, secret_refs, connected_at
        FROM connections WHERE source_key = ?`).run(other, f.sourceKey);
      // Bind the public event first so an unrelated grant changes no condition of access.
      const policy = { purposes: ["capture", "recall"], allowed_fields: ["text", "subjects", "metadata", "attachments"],
        retention: "persistent_owned_until_revoked", egress: "local_only", sensitivity_floor: "public" };
      setSourceGrant(f.db, { source_key: f.sourceKey, expected_revision: 0, operation_id: "boundary-public", policy });
      bindSourceEvent(f.db, f.events["public"]!, sourceCaptureAdmission(f.db, "fixture", f.sourceKey)!);
      serveHealth(ctx, ENVELOPE_V2_SCHEMA);
      let calls = 0;
      const read = (mutate: boolean) => observe(ctx, {
        name: "health",
        run: (current) => serveHealth({ ...current, memtHealth: () => {
          ++calls;
          if (mutate && change === "private-insert") {
            storeEvent(writer, "novel", "2026-02-28T13:00:00Z", "hidden", "person:ada", "private");
          }
          if (mutate && change === "hidden-policy") {
            setSourceGrant(writer, { source_key: other, expected_revision: 0,
              operation_id: "boundary-private", policy: { ...policy, sensitivity_floor: "private" } });
          }
          return { enabled: false, mode: "disabled", status: "disabled" };
        } }, ENVELOPE_V2_SCHEMA),
      });
      const before = await read(false);
      expect(before.error).toBeNull();
      const during = await read(true);
      expect(calls).toBe(2);
      expect(during.error).toBeNull();
      expect(during.stats).toEqual(before.stats);
      expect(during.bytes).toBe(before.bytes);
    } finally { writer.close(); f.dispose(); }
  });
}

for (const corruption of ["ignored-insert", "ignored-update", "removed", "deleted-after"] as const) {
  test("an ordinary reader cannot receive an unaudited health result when audit is " + corruption, async () => {
    const f = await serveFixture({ held: false });
    const writer = openLedger(join(f.vaultPath, ".kizuki", "kizuki.db"));
    try {
      if (corruption === "ignored-insert") f.db.exec("CREATE TRIGGER stop_ins BEFORE INSERT ON agent_audit BEGIN SELECT RAISE(IGNORE); END");
      if (corruption === "ignored-update") f.db.exec("CREATE TRIGGER stop_upd BEFORE UPDATE ON agent_audit BEGIN SELECT RAISE(IGNORE); END");
      if (corruption === "deleted-after") f.db.exec("CREATE TRIGGER stop_after AFTER UPDATE ON agent_audit BEGIN DELETE FROM agent_audit WHERE audit_id = NEW.audit_id; END");
      const ctx: ServeContext = { ...f.agent("reader-private"), memtHealth: () => {
        if (corruption === "removed") writer.exec("DELETE FROM agent_audit WHERE tool = 'system_health'");
        return { enabled: false, mode: "disabled", status: "disabled" };
      } };
      expect(() => serveHealth(ctx, ENVELOPE_V2_SCHEMA)).toThrow();
    } finally { writer.close(); f.dispose(); }
  });
}


for (const bound of [false,true]) {
  test("a late health refresh leaves the writer available, bound audit="+bound, async () => {
    const f=await serveFixture({held:false});
    const writer=openLedger(join(f.vaultPath,".kizuki","kizuki.db"));
    try {
      hardenLedgerFile(join(f.vaultPath,".kizuki/kizuki.db"));
      const handle=bound ? openLedgerRead(f.vaultPath,{audit:true}) : null;
      try {
        writer.exec("PRAGMA busy_timeout=1");
        const ctx = {...f.agent("reader-public"), db:handle?.db ?? f.db};
        const audits=()=>f.db.query<{n:number},[]>("SELECT count(*) AS n FROM agent_audit").get()!.n;
        const initial=audits();
        const project=({ctx:current}:ServeCall) => ({canon:[],quoted:[],withheld:[],data:{
          count: reference(current).events.length,
        }});
        let started=0,refreshes=0;
        const reply=gate(ctx,"system_health",{},call=>{
          const before=project(call);
          started=before.data.count;
          storeEvent(writer,"rec-public","2026-02-28T10:00:00Z",
            "the public kettle is on","person:ada","public",true);
          return before;
        },ENVELOPE_SCHEMA,call=>{
          const next=project(call);
          // Simulate an audit or an unrelated private insert on another
          // connection while we are rechecking the public projection.
          if (++refreshes===1) storeEvent(writer,"unrelated-commit","2026-02-28T11:00:00Z",
            "unrelated","person:ada","private");
          return next;
        });
        expect(started).toBeGreaterThan(0);
        expect(reply.data!.count).toBeLessThan(started);
        expect(reply.data!.count).toBe(reference(ctx).events.length);
        expect(refreshes).toBe(2);
        expect(audits()).toBe(initial+1);
        expect(ctx.db.inTransaction).toBeFalse();
      } finally {handle?.close();}
    } finally {writer.close();f.dispose();}
  });
}

test("unrelenting commits give an audited busy response after bounded health retries", async () => {
  const f=await serveFixture({held:false});
  const writer=openLedger(join(f.vaultPath,".kizuki","kizuki.db"));
  try {
    writer.exec("PRAGMA busy_timeout=1");
    const ctx = f.agent("reader-public");
    const audits=()=>f.db.query<{n:number},[]>("SELECT count(*) AS n FROM agent_audit").get()!.n;
    const initial=audits();
    let runs=0;
    const changing=()=>{
      storeEvent(writer,"moving-"+(++runs),"2026-02-28T11:00:00Z","other","person:ada","private");
      return {canon:[],quoted:[],withheld:[],data:null};
    };
    let code:string|undefined;
    try {gate(ctx,"system_health",{},changing,ENVELOPE_SCHEMA,changing);}
    catch (e) {code=(e as {code:string}).code;}
    expect(code).toBe("busy");
    expect(runs).toBe(3);
    expect(audits()).toBe(initial+1);
    expect(ctx.db.inTransaction).toBeFalse();
    expect(serveHealth(ctx).data).toBeDefined();
  } finally {writer.close();f.dispose();}
});


test("recall visibility never serves as implicit empty-text extraction consent",async() => {
  const f=await serveFixture({held:false});
  try {
    const source_key=f.sourceKey;
    const event=storeEvent(f.db,"empty-grant","2026-02-28T11:00:00Z","","person:ada","public");
    const policy={purposes:["capture","recall","extract"],allowed_fields:["subjects","attachments","metadata"],
      retention:"persistent_owned_until_revoked",sensitivity_floor:"public",
      egress:{model_endpoint:"https://fixture.invalid/v1",model:"fixture",external_retention:"provider_managed"}};
    setSourceGrant(f.db,{source_key,expected_revision:0,operation_id:"empty-visible",policy});
    bindSourceEvent(f.db,event,sourceCaptureAdmission(f.db,"fixture",source_key)!);
    const extract=(ctx:ServeContext)=>(serveHealth(ctx,ENVELOPE_V2_SCHEMA).data as unknown as HealthV2Data).backlog.extract_events;
    const reader=f.agent("reader-public");
    expect(check(reader).events).toBe(1);
    expect(extract(reader)).toBe(0);
    expect(extract(f.owner())).toBe(0);
    expect(extractBacklog(f.db,10)).toBe(0);
    setSourceGrant(f.db,{source_key,expected_revision:1,operation_id:"empty-permitted",
      policy:{...policy,allowed_fields:["text",...policy.allowed_fields]}});
    expect(extract(reader)).toBe(1);
    expect(extract(f.owner())).toBe(1);
    expect(extractBacklog(f.db,10)).toBe(1);
  } finally {f.dispose();}
});

for (const kind of ["connection","pending","extraction"] as const) {
  test("a "+kind+" witness outside the aggregate count still requires a genuine source policy",async() => {
    const f=await serveFixture({held:false});
    try {
      const source_key=f.sourceKey;
      const event=storeEvent(f.db,"outside-witness","2026-02-28T11:00:00Z","other","person:ada","public");
      const policy={purposes:["capture","recall","extract"],allowed_fields:["text","subjects","metadata","attachments"],
        retention:"persistent_owned_until_revoked",sensitivity_floor:"public",
        egress:kind==="extraction" ? {model_endpoint:"https://fixture.invalid/v1",model:"fixture",external_retention:"provider_managed"} : "local_only"};
      setSourceGrant(f.db,{source_key,expected_revision:0,operation_id:"late-witness",policy});
      bindSourceEvent(f.db,event,sourceCaptureAdmission(f.db,"fixture",source_key)!);
      const ctx=f.agent("reader-public");
      const index=loadHealthCanon(ctx);
      if (kind==="pending") f.db.query(`INSERT INTO retrieval_ops(op_id,store,op,doc_id,state,created_at)
        VALUES ('fixture-op','fixture-retrieval','upsert',?,'pending','2026-02-28T11:00:00Z')`).run("event:"+event);
      // Exercise the post-cap branches without manufacturing 100,000
      // unrelated events. Replace only the aggregate count's bound.
      let reduced=0;
      const short=new Proxy(f.db,{ get(target,key) {
        if (key==="query" || key==="prepare") return (sql:string)=>{
          const stmt=target[key](sql);
          if (!sql.includes("GROUP BY b.source_key,required_fields")) return stmt;
          return new Proxy(stmt,{get(inner,prop) {
            if (prop==="all" || prop==="iterate") return (...values:(string|number)[])=>{
              if (values.at(-1)===100_000) {values[values.length-1]=0;reduced++;}
              return prop==="all" ? inner.all(...values) : inner.iterate(...values);
            };
            const value=Reflect.get(inner,prop,inner);
            return typeof value==="function" ? value.bind(inner) : value;
          }});
        };
        const value=Reflect.get(target,key,target);
        return typeof value==="function" ? value.bind(target) : value;
      }});
      const view=()=>{
        if (kind==="connection") return serveHealth({...ctx,db:short}).data!.connections.length;
        const data=buildHealthV2(ctx,{events:0,claims:0,capped:true,connections:0},index,[]);
        return kind==="pending" ? data.backlog.pending_retrieval_ops : data.backlog.extract_events;
      };
      expect(view()).toBe(1);
      if (kind==="connection") expect(reduced).toBeGreaterThan(0);
      f.db.query("UPDATE source_grants SET policy_digest=? WHERE source_key=?").run("1".repeat(64),source_key);
      expect(view).toThrow();
    } finally {f.dispose();}
  });
}

test("health refuses changed effective authority even with the same grant epoch", async () => {
  const f = await serveFixture({held:false});
  try {
    const reader = f.agent("reader-private");
    const before = serveHealth(reader).data!.events;
    expect(before).toBeGreaterThan(serveHealth(f.agent("reader-public")).data!.events);
    let sampled = 0;
    expect(() => serveHealth({...reader,memtHealth:() => {
      ++sampled;
      f.db.exec(`UPDATE agent_grants SET ceiling='public'
        WHERE agent_id=(SELECT agent_id FROM agents WHERE name='reader-private')`);
      return {enabled:false,mode:"disabled",status:"disabled"};
    }},ENVELOPE_V2_SCHEMA)).toThrow("authority changed");
    expect(sampled).toBe(1);
    expect(serveHealth(reader).data!.events).toBeLessThan(before);
  } finally {f.dispose();}
});

for (const mutation of ["prior","trigger","collateral"] as const) {
  test("health refuses a displaced reservation or a side effect of audit publication: "+mutation, async () => {
    const f=await serveFixture({held:false});
    try {
      if (mutation==="trigger") f.db.exec(`CREATE TRIGGER relabel AFTER UPDATE ON agent_audit
        BEGIN UPDATE agent_audit SET agent_id='owner' WHERE audit_id=NEW.audit_id; END`);
      if (mutation==="collateral") f.db.exec(`CREATE TEMP TRIGGER revoke AFTER UPDATE ON main.agent_audit
        BEGIN INSERT OR IGNORE INTO event_classes(event_id,class)
          SELECT event_id,'credential' FROM events WHERE deleted=0; END`);
      let called=0;
      const ctx:ServeContext={...f.agent("reader-public"), memtHealth:()=>{
        ++called;
        if (mutation==="prior") f.db.exec("UPDATE agent_audit SET agent_id='owner' WHERE tool='system_health'");
        return {enabled:false,mode:"disabled",status:"disabled"};
      }};
      expect(() => serveHealth(ctx,ENVELOPE_V2_SCHEMA)).toThrow();
      expect(called).toBe(1);
    } finally { f.dispose(); }
  });
}

const queuePolicy = {
  purposes:["capture","recall","extract"], allowed_fields:["text","subjects","metadata","attachments"],
  retention:"persistent_owned_until_revoked", sensitivity_floor:"public",
  egress:{model_endpoint:"https://fixture.invalid/v1",model:"fixture",external_retention:"provider_managed"},
};

test("a missing grant log cannot promote a denied source to legacy access", async () => {
  const f=await serveFixture({held:false});
  try {
    const ctx=f.agent("reader-private"), source_key=f.sourceKey;
    expect(serveHealth(ctx).data!.events).toBeGreaterThan(0);
    setSourceGrant(f.db,{source_key,expected_revision:0,operation_id:"enroll-test",policy:queuePolicy});
    bindSourceEvent(f.db,f.events["public"]!,sourceCaptureAdmission(f.db,"fixture",source_key)!);
    expect(serveHealth(ctx).data!.events).toBe(1);
    revokeSourceGrant(f.db,{source_key,expected_revision:1,operation_id:"stop-test"});
    expect(serveHealth(ctx).data!.events).toBe(0);
    f.db.exec("DELETE FROM source_grant_receipts");
    for (const contract of [ENVELOPE_SCHEMA,ENVELOPE_V2_SCHEMA] as const) {
      expect(() => serveHealth(ctx,contract)).toThrow();
    }
    expect(() => extractBacklog(f.db,10)).toThrow();
  } finally { f.dispose(); }
});

for (const field of ["subject","policy"] as const) {
  test("ambiguous "+field+" cannot witness a visible connection or queue", async () => {
    const f=await serveFixture({held:false});
    try {
      const source_key=f.sourceKey, ctx=f.agent(field==="policy"?"reader-public":"subjected");
      const event=storeEvent(f.db,"ambiguous-fields","2026-02-28T11:00:00Z","other","person:ada","public");
      setSourceGrant(f.db,{source_key,expected_revision:0,operation_id:"counter-test",
        policy:{...queuePolicy,sensitivity_floor:field==="policy"?"private":"public"}});
      bindSourceEvent(f.db,event,sourceCaptureAdmission(f.db,"fixture",source_key)!);
      f.db.query(`INSERT INTO retrieval_ops(op_id,store,op,doc_id,state,created_at)
        VALUES ('fixture-op','fixture-retrieval','upsert',?,'pending','2026-02-28T11:00:00Z')`).run("event:"+event);
      const summary=()=> (serveHealth(ctx,ENVELOPE_V2_SCHEMA).data as unknown as HealthV2Data);
      if (field==="subject") {
        expect(summary().backlog.extract_events).toBe(1);
        expect(summary().backlog.pending_retrieval_ops).toBe(1);
        expect(serveHealth(ctx).data?.connections.length).toBe(1);
        f.db.query("UPDATE events SET subjects=? WHERE event_id=?")
          .run('[{"subject_id":"person:ada","subject_id":"person:grace","role":"from"}]',event);
        expect(reference(ctx).events).toEqual([]);
        expect(summary().backlog).toMatchObject({extract_events:0,pending_retrieval_ops:0});
        expect(serveHealth(ctx).data?.connections).toEqual([]);
      } else {
        expect(summary().backlog.extract_events).toBe(0);
        f.db.query(`UPDATE source_grants SET policy='{"sensitivity_floor":"public",' || substr(policy,2)
          WHERE source_key=?`).run(source_key);
        expect(summary).toThrow();
        expect(() => serveHealth(ctx)).toThrow();
      }
    } finally { f.dispose(); }
  });
}

test("more than 256 proved groups never replay the entire event scan", async () => {
  const f=await serveFixture({held:false});
  try {
    f.db.transaction(() => {
      for (let i=0;i<258;i++) {
        const source_key=ulid();
        f.db.query(`INSERT INTO connections(connector_id, source_key, config, secret_refs, connected_at)
          SELECT connector_id, ?, config, secret_refs, connected_at
          FROM connections WHERE source_key = ?`).run(source_key, f.sourceKey);
        const id=storeEvent(f.db,"multiple-"+i,"2026-02-28T11:00:00Z","other","person:ada","public");
        setSourceGrant(f.db,{source_key,expected_revision:0,operation_id:"many-"+i,policy:queuePolicy});
        bindSourceEvent(f.db,id,sourceCaptureAdmission(f.db,"fixture",source_key)!);
      }
    })();
    let replayed=0;
    const db=new Proxy(f.db,{get(target,key) {
      if (key==="query") return (sql:string) => {
        if (sql.includes("AND events.event_id > ? ORDER BY events.event_id LIMIT ?")) ++replayed;
        return target.query(sql);
      };
      const value=Reflect.get(target,key,target);
      return typeof value==="function" ? value.bind(target) : value;
    }});
    const result=serveHealth({...f.agent("reader-public"),db}).data!;
    expect(result.events).toBe(258);
    expect(result.connections).toHaveLength(258);
    expect(replayed).toBe(0);
  } finally { f.dispose(); }
},30_000);


test("early fallback releases both grouped cursors on a plain database handle", async () => {
  const f=await serveFixture({held:false});
  const base=f.agent("reader-public");
  const raw=new Database(join(base.vaultPath, ".kizuki", "kizuki.db"));
  const queries:(()=>boolean)[]=[];
  try {
    // Force the residual path, without changing the underlying event or
    // grant. The raw Bun query pool does not finalize abandoned iterators.
    const handle=new Proxy(raw,{get(target,key) {
      if (key==="query" || key==="prepare") return (sql:string)=>{
        if (!sql.includes("GROUP BY b.source_key,required_fields")) return target[key](sql);
        const stmt=target[key](`SELECT NULL source_key, 1 n, 16 required_fields UNION ALL
          SELECT * FROM (${sql})`);
        queries.push(() => Reflect.get(stmt, "isFinalized") === true);
        return stmt;
      };
      const value=Reflect.get(target,key,target);
      return typeof value==="function" ? value.bind(target) : value;
    }});
    const ctx={...base,db:handle};
    const before = check(ctx);
    expect(queries.length).toBeGreaterThanOrEqual(4);
    expect(queries.every(isClosed=>isClosed())).toBe(true);
    storeEvent(f.db,"later-visible","2026-03-01T11:00:00Z","other","person:ada","public");
    expect(check(ctx).events).toBe(before.events+1);
    expect(queries.every(isClosed=>isClosed())).toBe(true);
  } finally {raw.close();f.dispose();}
});

test("each health snapshot probes a table once during projection and drops the results before the next request", async () => {
  const f = await serveFixture();
  try {
    let calls = 0;
    const db = new Proxy(f.db, { get(target,key) {
      if (key === "query") return (sql: string) => {
        const stmt = target.query(sql);
        if (!sql.includes("pragma_table_list")) return stmt;
        return new Proxy(stmt, { get(inner, prop) {
          if (prop === "get") return (name: string) => {
            if (name === "canon_page_classes") calls++;
            return inner.get(name);
          };
          return Reflect.get(inner, prop, inner);
        }});
      };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    }});
    const ctx = { ...f.agent("reader-private"), db };
    const first = serveHealth(ctx).data!.events;
    expect(calls).toBe(1);
    calls = 0;
    expect(serveHealth(ctx).data!.events).toBe(first);
    expect(calls).toBe(1);
  } finally { f.dispose(); }
});

test("grouped health sorts keys and flags, never claim evidence or event text", async () => {
  const f = await serveFixture({ held: false });
  try {
    const widths: number[] = [];
    let statements = 0;
    const db = new Proxy(f.db, { get(target,key) {
      if (key === "prepare") return (sql: string) => {
        const stmt = target.prepare(sql);
        if (!sql.includes("GROUP BY b.source_key,required_fields")) return stmt;
        return new Proxy(stmt, { get(inner, prop) {
          if (prop === "iterate") return (...values: (string|number)[]) => {
            statements++;
            using explain = target.prepare<{opcode: string; p2: number}, (string|number)[]>("EXPLAIN " + sql);
            for (const op of explain.iterate(...values)) {
              if (op.opcode === "SorterOpen") widths.push(op.p2);
            }
            return inner.iterate(...values);
          };
          const value = Reflect.get(inner, prop, inner);
          return typeof value === "function" ? value.bind(inner) : value;
        }});
      };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    }});
    check({ ...f.agent("reader-private"), db });
    expect(statements).toBeGreaterThanOrEqual(2);
    // An index-only plan can eliminate sorting entirely. Any sorter used
    // must fit the source key, field mask and (claims only) first-ref flag.
    expect(Math.max(0, ...widths)).toBeLessThanOrEqual(3);
  } finally { f.dispose(); }
});

for (const opaque of [false, true]) {
  test("receipt history refuses a concurrent ledger change before publication, opaque=" + opaque, async () => {
    const f = await serveFixture({ held: false });
    try {
      hardenLedgerFile(join(f.vaultPath, ".kizuki/kizuki.db"));
      const read = openLedgerRead(f.vaultPath, { audit: true });
      try {
        const citations = [opaque ? "sha256:" + "e".repeat(64) : "event:" + f.events.private!];
        let purged = false;
        const project = () => readOwnerReceiptHistory(read.db, f.vaultPath, allow => {
          const yes = allow({ citations });
          if (yes && !purged) {
            purgeEvents(f.db, f.vaultPath, { event_id: f.events.private! }, "fixture purge");
            purged = true;
          }
          return yes;
        });
        const outcome = await project().catch((error: unknown) => error);
        expect(purged).toBe(true);
        expect(outcome).toMatchObject({ code: "held" });
        expect(read.db.inTransaction).toBe(false);
        expect(await project()).toBe(opaque);
        expect(read.db.query("PRAGMA query_only").get()).toEqual({ query_only: 1 });
      } finally { read.close(); }
    } finally { f.dispose(); }
  });
}

const cursorSql = "SELECT event_id FROM events ORDER BY event_id";

for (const kind of ["query", "prepare"] as const) {
  for (const change of ["narrow", "revoke", "tombstone", "purge"] as const) {
    test(`an open ${kind} cursor cannot conceal ${change} from health or recall`, async () => {
      const f = await serveFixture({ held: false });
      try {
        hardenLedgerFile(join(f.vaultPath, ".kizuki/kizuki.db"));
        const read = openLedgerRead(f.vaultPath, { audit: true });
        try {
          const agent = f.agent("reader-private");
          const ctx = { ...agent, db: read.db };
          const before = serveHealth(agent, ENVELOPE_SCHEMA).data!.events;
          serveHealth(agent, ENVELOPE_V2_SCHEMA);
          const check = guardLedgerRead(read.db);
          const statement = read.db[kind](cursorSql);
          const iterator = statement.iterate();
          try {
            expect(iterator.next().done).toBe(false);
            expect(read.db.inTransaction).toBe(false);
            if (change === "narrow") setGrant(f.db, "reader-private", { ceiling: "public" });
            if (change === "revoke") revokeAgent(f.db, "reader-private");
            if (change === "tombstone") storeEvent(f.db, "rec-public", "2026-02-28T10:00:00Z",
              "the public kettle is on", "person:ada", "public", true);
            if (change === "purge") purgeEvents(f.db, f.vaultPath, { event_id: f.events.private! }, "fixture purge");
            for (const contract of [ENVELOPE_SCHEMA, ENVELOPE_V2_SCHEMA] as const) {
              expect(() => serveHealth(ctx, contract)).toThrow("not settled");
            }
            expect(() => guardLedgerRead(read.db)).toThrow("not settled");
            expect(check).toThrow();
          } finally {
            iterator.return?.();
            statement.finalize();
          }
          expect(check).toThrow();
          guardLedgerRead(read.db)();
          if (change === "revoke") expect(() => serveHealth(ctx)).toThrow();
          else {
            const latest = serveHealth(agent).data!.events;
            expect(latest).toBeLessThan(before);
            expect(serveHealth(ctx).data!.events).toBe(latest);
            serveHealth(agent, ENVELOPE_V2_SCHEMA);
            const data = serveHealth(ctx, ENVELOPE_V2_SCHEMA).data as unknown as HealthV2Data;
            expect(data.counts.events).toBe(latest);
          }
        } finally { read.close(); }
      } finally { f.dispose(); }
    });
  }
}

test("a companion cannot leave a hidden transaction between reservation and health publication", async () => {
  const f = await serveFixture({ held: false });
  try {
    hardenLedgerFile(join(f.vaultPath, ".kizuki/kizuki.db"));
    const read = openLedgerRead(f.vaultPath, { audit: true });
    try {
      const agent = f.agent("reader-private");
      serveHealth(agent, ENVELOPE_V2_SCHEMA);
      const statement = read.db.query(cursorSql);
      const rows = statement.iterate();
      let calls = 0;
      try {
        expect(() => serveHealth({ ...agent, db: read.db, memtHealth: () => {
          calls++;
          expect(rows.next().done).toBe(false);
          setGrant(f.db, "reader-private", { ceiling: "public" });
          return { enabled: false, mode: "disabled", status: "disabled" };
        } }, ENVELOPE_V2_SCHEMA)).toThrow("not settled");
        expect(calls).toBe(1);
      } finally { rows.return?.(); statement.finalize(); }
      expect(serveHealth({ ...agent, db: read.db }).data!.events).toBe(serveHealth(agent).data!.events);
    } finally { read.close(); }
  } finally { f.dispose(); }
});

test("ledger custody covers prepared iterator return, finalization and a fresh reader", async () => {
  const f = await serveFixture({ held: false });
  try {
    hardenLedgerFile(join(f.vaultPath, ".kizuki/kizuki.db"));
    const read = openLedgerRead(f.vaultPath, { audit: true });
    try {
      const idle = () => guardLedgerRead(read.db)();
      const query = read.db.query(cursorSql);
      for (const _ of query.iterate()) break;
      idle();
      const statement = read.db.prepare(cursorSql);
      try {
        const delayed = statement.iterate();
        idle();
        expect([...delayed].length).toBeGreaterThan(1);
        idle();
        for (const _ of statement) break;
        // Bun leaves the partially stepped statement active after return.
        expect(idle).toThrow("not settled");
        setGrant(f.db, "reader-private", { ceiling: "public" });
        expect(idle).toThrow("not settled");
      } finally { statement.finalize(); }
      idle();
      const pinned = read.db.prepare(cursorSql);
      const iter = pinned.iterate();
      try {
        expect(iter.next().done).toBe(false);
        pinned.finalize();
        idle();
      } finally { iter.return?.(); pinned.finalize(); }
      idle();
    } finally { read.close(); }
  } finally { f.dispose(); }
});

test("each bound audit finalizer belongs to just one pending reservation", async () => {
  const f = await serveFixture({ held: false });
  try {
    hardenLedgerFile(join(f.vaultPath, ".kizuki/kizuki.db"));
    const read = openLedgerRead(f.vaultPath, { audit: true });
    try {
      const agent = f.agent("slow").principal;
      const reserve = () => reserveServingAudit(read.db, agent, "system_health", {}, "2026-03-04T00:00:00Z");
      const first = reserve(), second = reserve(), limited = reserve();
      if (!first.allow || !second.allow || limited.allow) throw new Error("expected two admissions");
      expect(limited).not.toHaveProperty("finish");
      expect(limited).not.toHaveProperty("audit_id");
      expect(first).not.toHaveProperty("audit_id");
      expect(second).not.toHaveProperty("audit_id");
      second.finish({}, [], [{ id: "tool:system_health", reason: "held" }]);
      first.finish({}, [], []);
      expect(() => second.finish({}, [], [])).toThrow();
      expect(() => first.finish({}, [], [{ id: "tool:system_health", reason: "error" }])).toThrow();
      const result = f.db.query<{ denied: string }, []>(
        "SELECT denied FROM agent_audit WHERE tool='system_health' ORDER BY rowid",
      ).all();
      expect(result.map(r => JSON.parse(r.denied).map((d: { reason: string }) => d.reason)))
        .toEqual([[], ["held"], ["rate_limited"]]);
      expect(read.db.query("PRAGMA query_only").get()).toEqual({ query_only: 1 });
    } finally { read.close(); }
  } finally { f.dispose(); }
});

test("a rolled-back audit completion permits only the final refusal", async () => {
  const f = await serveFixture({ held: false });
  try {
    const principal = f.agent("reader-public").principal;
    if (principal.kind !== "agent") throw new Error("expected scoped fixture");
    const reserved = reserveServingAudit(f.db, principal, "search", {}, "2026-03-04T00:00:00Z");
    if (!reserved.allow) throw new Error("expected admission");
    expect(() => f.db.transaction(() => {
      reserved.finish({}, [], []);
      throw new Error("cancel publication");
    }).immediate()).toThrow("cancel publication");
    setGrant(f.db, "reader-public", { tools: [] });
    reserved.finish({}, [], [{ id: "tool:search", reason: "held" }]);
    expect(() => reserved.finish({}, [], [])).toThrow();
    expect(f.db.query("SELECT grant_epoch, served_count, denied FROM agent_audit WHERE tool='search'").all())
      .toEqual([{ grant_epoch: principal.grant_epoch, served_count: 0, denied: '[{"id":"tool:search","reason":"held"}]' }]);
  } finally { f.dispose(); }
});

test("scoped extraction keeps the admitted queue across cursor and binding thresholds", async () => {
  const f = await serveFixture({ held: false });
  try {
    const { db, sourceKey } = f;
    setSourceGrant(db, { source_key: sourceKey, expected_revision: 0, operation_id: "queue-window", policy: queuePolicy });
    const admission = sourceCaptureAdmission(db, "fixture", sourceKey)!;
    const at = "2026-03-01T10:00:00Z";
    const bound = (name: string) => {
      const id = storeEvent(db, name, at, "sample", "person:ada", "public");
      bindSourceEvent(db, id, admission);
      return id;
    };
    const first = bound("queue-first");
    const denied = bound("queue-denied");
    db.query("INSERT INTO event_classes(event_id, class) VALUES (?, 'credential')").run(denied);
    const hidden = (n: number) => db.transaction(() => {
      const batch = createAcceptBatchContext(db);
      const input = { ...validEvent(), sensitivity_hint: "private" };
      for (let i = 0; i < n; i++) {
        const result = acceptInBatch(db, { ...input, source_record_id: `hidden-${n}-${i}` }, batch, { source: admission });
        if (result.status !== "stored") throw new Error("failed to seed hidden backlog");
      }
    }).immediate();
    hidden(2_048);
    const latest = bound("queue-latest");
    const accepted = (id: string) => db.query<{ accepted_at: string }, [string]>(
      "SELECT accepted_at FROM events WHERE event_id=?",
    ).get(id)!.accepted_at;
    const reader = f.agent("reader-public");
    const queue = (limit: number, asOf?: string) => {
      const verified: string[] = [];
      const scope = { ...authorizedEventSql(reader, true), prefilterBindings: true };
      const count = extractBacklog(db, limit, asOf, scope, key => verified.push(key));
      expect(verified).toEqual(count ? [sourceKey] : []);
      return count;
    };
    expect(queue(EXTRACT_BACKLOG_CAP)).toBe(2);
    expect(queue(1)).toBe(1);
    expect(queue(EXTRACT_BACKLOG_CAP, "2000-01-01T00:00:00Z")).toBe(0);
    // A recall-only event can still reach JSON checks before extraction
    // consent. Filtering its key must preserve those failures.
    db.exec("SAVEPOINT damage; PRAGMA ignore_check_constraints=ON");
    try {
      setSourceGrant(db, { source_key: sourceKey, expected_revision: 1, operation_id: "queue-local",
        policy: { ...queuePolicy, egress: "local_only" } });
      expect(queue(EXTRACT_BACKLOG_CAP)).toBe(0);
      db.exec("SAVEPOINT clean");
      for (const field of ["subjects", "metadata", "attachments"]) {
        db.query(`UPDATE events SET ${field}='{' WHERE event_id=?`).run(first);
        expect(() => queue(EXTRACT_BACKLOG_CAP)).toThrow("malformed JSON");
        db.exec("ROLLBACK TO clean");
      }
      db.query("UPDATE source_grants SET policy='{' WHERE source_key=?").run(sourceKey);
      expect(() => queue(EXTRACT_BACKLOG_CAP)).toThrow("malformed JSON");
    } finally {
      db.exec("PRAGMA ignore_check_constraints=OFF; ROLLBACK TO damage; RELEASE damage");
    }
    const advance = (id: string) => db.transaction(() =>
      advanceExtractCheckpoint(db, "extract", `${accepted(id)}\t${id}`),
    ).immediate();
    advance(first);
    expect(queue(EXTRACT_BACKLOG_CAP, accepted(latest))).toBe(1);
    advance(latest);
    expect(queue(10)).toBe(0);
    hidden(EXTRACT_BACKLOG_CAP);
    const after = bound("queue-after-overflow");
    expect(queue(EXTRACT_BACKLOG_CAP, accepted(after))).toBe(1);
    expect((serveHealth(reader, ENVELOPE_V2_SCHEMA).data as unknown as HealthV2Data).backlog.extract_events).toBe(1);
    advance(after);
    expect(queue(EXTRACT_BACKLOG_CAP)).toBe(0);
  } finally { f.dispose(); }
}, 60_000);
