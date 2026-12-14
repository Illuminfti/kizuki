import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OWNER } from "../../src/agents";
import { recordImmediateAudit } from "../../src/agents/audit";
import { DOCUMENT_SCOPE_CAPABILITY } from "../../src/contracts/retrieval";
import type { PortDescriptor } from "../../src/contracts/ports";
import { bindLocalSourcePort, bindSourceEvent, setSourceGrant, sourceCaptureAdmission } from "../../src/ledger/source-grants";
import { openLedgerRead } from "../../src/ledger/read-context";
import { hardenLedgerFile } from "../../src/vault/init";
import { rebuildDerived } from "../../src/derived";
import { visibleLedgerIndexMissing } from "../../src/serving/index-health";
import type { CanonIndex } from "../../src/serving/canon";
import { gateAsync } from "../../src/serving/gate";
import { observeRecallSearch, serveSearch } from "../../src/serving/search";
import { ENVELOPE_V2_SCHEMA } from "../../src/serving/types";
import { serializePage } from "../../src/vault/frontmatter";
import { canonAdmissionFailures, createCanonPageCache, listCanonPagesReport, splitServingSkips } from "../../src/vault/pages";
import { canonFixture } from "../canon/helpers";
import { temporaryPortContext } from "../contracts/fixtures";
import { DIRECT_RETRIEVAL_DESCRIPTOR, ReferenceRetrievalPort } from "../contracts/reference-retrieval";
import { serveFixture, storeEvent } from "./helpers";
import { LABEL, writeIdentity } from "./subject-label-fixture";

test("owner recall revalidates local and daemon V1 evidence before returning it", async () => {
  const f = await serveFixture({ held: false });
  try {
    const owner = f.owner();
    const local = observeRecallSearch(owner);
    const daemon = observeRecallSearch(owner);
    const request = { query: "kettle", scope: "all", limit: 10 } as const;
    const direct = (await serveSearch(local.context, request)).canon;
    const remote = (await serveSearch(owner, request)).canon;
    expect(direct.length).toBeGreaterThan(0);
    expect(remote).toEqual(direct);
    local.check(direct.length);
    daemon.check(remote.length, remote);
    expect(() => daemon.check(remote.length + 1, remote)).toThrow("canon changed");
    const wrong = remote.map(item => ({ ...item, excerpt: "replaced excerpt" }));
    expect(() => daemon.check(wrong.length, wrong)).toThrow("canon changed");
    const path = join(f.vaultPath, "entities/person-ada.md");
    writeFileSync(path, readFileSync(path, "utf8") + "\nManual edit.\n");
    expect(() => local.check(direct.length)).toThrow("canon changed");
    expect(() => daemon.check(remote.length, remote)).toThrow("canon changed");
    expect(() => daemon.check(0, [])).not.toThrow();
  } finally { f.dispose(); }
});

class PageReads extends Map<string, CanonIndex> {
  loaded = 0;
  override set(key: string, value: CanonIndex): this {
    this.loaded++;
    return super.set(key, value);
  }
}

const args = { query: "kettle", scope: "ledger", limit: 10, full_text: true } as const;

test("bound ledger search refuses a pinned snapshot and sees a committed removal after reset", async () => {
  const f = await serveFixture({ held: false });
  try {
    hardenLedgerFile(join(f.vaultPath, ".kizuki/kizuki.db"));
    const read = openLedgerRead(f.vaultPath, { audit: true });
    try {
      const ctx = { ...f.owner(), db: read.db };
      const search = async () => (await serveSearch(ctx, args)).quoted.map(chunk => chunk.event_id);
      expect(await search()).toContain(f.events.public!);
      const statement = read.db.prepare("SELECT event_id FROM events ORDER BY event_id");
      try {
        for (const _ of statement) break;
        expect(read.db.inTransaction).toBe(false);
        storeEvent(f.db, "rec-public", "2026-02-28T10:00:00Z", "the public kettle is on", "person:ada", "public", true);
        await expect(search()).rejects.toThrow("not settled");
        statement.get();
        expect(await search()).not.toContain(f.events.public!);
        expect(read.db.query("PRAGMA query_only").get()).toEqual({ query_only: 1 });
      } finally { statement.finalize(); }
    } finally { read.close(); }
  } finally { f.dispose(); }
});

for (const churn of ["once", "always"] as const) {
  test(`bound publication rechecks canon outside the writer lock under ${churn} churn`, async () => {
    const f = await serveFixture({ held: false });
    try {
      const { canon } = await serveSearch(f.owner(), { query: "kettle", scope: "canon", limit: 1 });
      expect(canon).toHaveLength(1);
      hardenLedgerFile(join(f.vaultPath, ".kizuki/kizuki.db"));
      const read = openLedgerRead(f.vaultPath, { audit: true });
      try {
        f.db.exec("PRAGMA busy_timeout=0");
        const commit = () => recordImmediateAudit(f.db, f.owner().principal, "system_health", {}, [], []);
        const count = () => f.db.query<{ n: number }, []>(
          "SELECT count(*) n FROM agent_audit WHERE tool='search'",
        ).get()!.n;
        const before = count();
        let calls = 0;
        let probes = 0;
        let committed = 0;
        class DuringVerification extends Map<string, CanonIndex> {
          override set(key: string, value: CanonIndex): this {
            probes++;
            if (churn === "always" || committed === 0) {
              commit();
              committed++;
            }
            return super.set(key, value);
          }
        }
        const ctx = { ...f.owner(), db: read.db, requestCanon: new DuringVerification() };
        const pending = gateAsync(ctx, "search", {}, async () => {
          calls++;
          return { canon, quoted: [], withheld: [] };
        });
        commit();
        if (churn === "always") {
          await expect(pending).rejects.toThrow("ledger changed");
          expect(committed).toBeGreaterThan(1);
          expect(committed).toBeLessThanOrEqual(3);
        } else {
          expect((await pending).canon).toEqual(canon);
          expect(committed).toBe(1);
          expect(probes).toBe(2);
        }
        expect(calls).toBe(1);
        expect(count()).toBe(before + 1);
        expect(read.db.inTransaction).toBe(false);
      } finally { read.close(); }
    } finally { f.dispose(); }
  });
}

test("bound publication checks a removed quote even if the caller reset its cursor", async () => {
  const f = await serveFixture({ held: false });
  try {
    hardenLedgerFile(join(f.vaultPath, ".kizuki/kizuki.db"));
    const read = openLedgerRead(f.vaultPath, { audit: true });
    try {
      const ctx = { ...f.owner(), db: read.db };
      const { quoted } = await serveSearch(ctx, args);
      expect(quoted.map(chunk => chunk.event_id)).toContain(f.events.public!);
      const statement = read.db.prepare("SELECT event_id FROM events ORDER BY event_id");
      try {
        const pending = gateAsync(ctx, "search", {}, async () => {
          for (const _ of statement) break;
          return { canon: [], quoted, withheld: [] };
        });
        storeEvent(f.db, "rec-public", "2026-02-28T10:00:00Z", "the public kettle is on", "person:ada", "public", true);
        statement.get();
        await expect(pending).rejects.toThrow("authorized evidence changed");
      } finally { statement.finalize(); }
    } finally { read.close(); }
  } finally { f.dispose(); }
});

test("fresh ledger-only capture checks keep audit and sensitivity without materializing unrelated pages", async () => {
  const f = await serveFixture();
  try {
    for (const ctx of [f.agent("reader-public"), f.owner()]) {
      const requestCanon = new PageReads();
      const before = f.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM agent_audit").get()!.n;
      const result = await serveSearch({ ...ctx, requestCanon }, args);
      expect(result.quoted.map(chunk => chunk.event_id)).toContain(f.events["public"]!);
      expect(result.quoted.some(chunk => chunk.text === "the public kettle is on")).toBe(true);
      expect(result.quoted.some(chunk => chunk.event_id === f.events["private"])).toBe(ctx.principal.kind === "owner");
      expect(result.canon).toEqual([]);
      expect((await serveSearch({ ...ctx, requestCanon }, { ...args, query: "missingnohit" })).quoted).toEqual([]);
      const projected = await serveSearch({ ...ctx, requestCanon }, args, ENVELOPE_V2_SCHEMA);
      expect(projected.quoted.length).toBeGreaterThan(0);
      expect(projected.canon).toEqual([]);
      expect(requestCanon.loaded).toBe(0);
      const after = f.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM agent_audit").get()!.n;
      expect(after - before).toBe(3);
      const mixed = await serveSearch({ ...ctx, requestCanon }, { ...args, scope: "all" });
      expect(mixed.canon.length).toBeGreaterThan(0);
      expect(requestCanon.loaded).toBeGreaterThan(0);
    }
  } finally { f.dispose(); }
}, 30_000);

test("a provider cannot add a page to ledger search or a capture to canon search", async () => {
  const f = await serveFixture({ held: false });
  const temp = temporaryPortContext(DIRECT_RETRIEVAL_DESCRIPTOR);
  const retrieval = new ReferenceRetrievalPort(temp.ctx);
  try {
    const event = `event:${f.events["public"]!}`;
    const page = { doc_id: "page:person:ada", kind: "page", score: 1, snippet: "Synthetic mention",
      sensitivity: "public", taint: "clean", authority: "owner_authored" } as const;
    const capture = { ...page, doc_id: event, kind: "event", taint: "quoted", authority: "connector_evidence" } as const;
    const ctx = { ...f.owner(), retrieval };
    for (const swapKind of [false, true]) {
      retrieval.search = async () => ({
        hits: [{ ...page, kind: swapKind ? "event" : "page" }, { ...capture, kind: swapKind ? "page" : "event" }],
        degraded: [], timings_ms: {}, space: null,
      });
      const ledger = await serveSearch(ctx, { ...args, query: "unknownnomination" });
      const canon = await serveSearch(ctx, { ...args, query: "unknownnomination", scope: "canon" });
      expect(ledger.canon).toEqual([]);
      expect(canon.quoted).toEqual([]);
      if (swapKind) {
        expect(ledger.quoted).toEqual([]);
        expect(canon.canon).toEqual([]);
      } else {
        expect(ledger.quoted.map(chunk => chunk.event_id)).toContain(f.events["public"]!);
        expect(canon.canon.map(chunk => chunk.page_id)).toContain("person:ada");
      }
    }
  } finally { await retrieval.close(); temp.cleanup(); f.dispose(); }
}, 30_000);

test("one unindexed capture affects only its own permitted selection", async () => {
  const f = await serveFixture({ held: false });
  try {
    const publicId = f.events["public"]!, privateId = f.events["private"]!;
    const ctx = f.agent("reader-private");
    const selected = (captureEventId: string) => ({ ...ctx, selection: { source: { sourceKey: null, captureEventId } } });
    const check = (id: string) => visibleLedgerIndexMissing(selected(id), ctx.principal.grant);
    expect(check(publicId)).toBe(false);
    expect(check(privateId)).toBe(false);
    const remove = f.db.query("DELETE FROM search_docs WHERE rowid IN (SELECT rowid FROM search_documents WHERE doc_id=?)");
    // Bun includes FTS shadow-table work in .changes. Count logical rows.
    const exists = f.db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM search_docs WHERE doc_id=?");
    const id = `event:${privateId}`;
    expect(exists.get(id)?.n).toBe(1);
    remove.run(id);
    expect(exists.get(id)?.n).toBe(0);
    expect(check(privateId)).toBe(true);
    expect(check(publicId)).toBe(false);
    const other = f.agent("reader-public");
    expect(visibleLedgerIndexMissing(other, other.principal.grant)).toBe(false);
    expect(visibleLedgerIndexMissing({ ...ctx, selection: { subjects: [] } }, ctx.principal.grant)).toBe(false);
    const admitted = await serveSearch(selected(publicId), args);
    expect(admitted.quoted.map(chunk => chunk.event_id)).toEqual([publicId]);
    expect(admitted.data?.degraded ?? []).not.toContain("index-degraded");
    const missing = await serveSearch(selected(privateId), args);
    expect(missing.quoted).toEqual([]);
    expect(missing.data?.degraded).toContain("index-degraded");
  } finally { f.dispose(); }
}, 30_000);

test("ledger coverage requires an unambiguous subject in the grant and the selected source", async () => {
  const f = await serveFixture({ held: false });
  try {
    const source_key = f.sourceKey;
    const event = storeEvent(f.db, "coverage", "2026-02-28T11:00:00Z", "orchard", "person:ada", "public");
    setSourceGrant(f.db, { source_key, expected_revision: 0, operation_id: "coverage",
      policy: { purposes: ["capture", "recall"], allowed_fields: ["text", "subjects"],
        retention: "persistent_owned_until_revoked", sensitivity_floor: "public", egress: "local_only" } });
    bindSourceEvent(f.db, event, sourceCaptureAdmission(f.db, "fixture", source_key)!);
    const reader = f.agent("subjected");
    const selected = { ...f.agent("reader-public"), selection: { subjects: [{
      kind: "supplied" as const, id: "person:ada", namespace: { connector_id: "fixture", source_key },
    }] } };
    const update = f.db.query("UPDATE events SET subjects=? WHERE event_id=?");
    const query = { ...args, query: "orchard" };
    // Simulate damaged stored JSON. SQLite and JSON.parse choose opposite duplicate keys.
    for (const [subjects, expected] of [
      ['[{"subject_id":"person:ada","subject_id":"person:grace"}]', false],
      ['[{"subject_id":"person:grace","subject_id":"person:ada"}]', false],
      ['[{"subject_id":"person:ada","subject_\\u0069d":"person:ada"}]', false],
      ['["person:ada",null,{},{"subject_id":42}]', false],
      [JSON.stringify([JSON.stringify({subject_id: "person:ada"})]), false],
      ['[{"subject_id":"person:grace","role":"from"}]', false],
      ['[{"subject_id":"person:ada","role":"from"}]', true],
      ['[{"subject_\\u0069d":"person:ada","role":"from"}]', true],
      ['[{"subject_id":"person:grace"},{"subject_id":"person:ada"}]', true],
    ] as const) {
      update.run(subjects, event);
      const v1 = await serveSearch(reader, query);
      const v2 = await serveSearch(reader, query, ENVELOPE_V2_SCHEMA);
      expect(v1.quoted).toEqual([]);
      expect(v2.quoted).toEqual([]);
      expect(v1.data?.degraded.includes("index-degraded") ?? false).toBe(expected);
      expect(v2.data?.gaps.includes("coverage") ?? false).toBe(expected);
      expect(visibleLedgerIndexMissing(reader, reader.principal.grant)).toBe(expected);
      expect(visibleLedgerIndexMissing(selected, selected.principal.grant)).toBe(expected);
    }
  } finally { f.dispose(); }
}, 30_000);

test("a bound identity needs the admitted page at its current hash on each read", async () => {
  const f = canonFixture();
  try {
    const record = await writeIdentity(f.io);
    rebuildDerived(f.db, f.vault);
    const requestCanon = new PageReads();
    const ctx = { db: f.db, vaultPath: f.vault, principal: OWNER, requestCanon };
    const get = async () => (await serveSearch(ctx, { ...args, query: "orchard" })).quoted.find(item => item.event_id === record.event);
    expect((await get())?.subject_labels?.[0]?.display_name).toBe(LABEL);
    expect(requestCanon.loaded).toBeGreaterThan(0);
    const path = join(f.vault, record.receipt!.page_path);
    writeFileSync(path, readFileSync(path, "utf8") + "\nManual change without a receipt.\n");
    const fresh = await get();
    expect(fresh).toBeDefined();
    expect(fresh?.subject_labels).toBeUndefined();
  } finally { f.dispose(); }
}, 30_000);

test("an unresolved purge still refuses unrelated ledger lookups", async () => {
  const f = await serveFixture();
  try {
    expect(f.db.query("UPDATE purge_batches SET state='legacy_unresolved'").run().changes).toBeGreaterThan(0);
    for (const ctx of [f.owner(), f.agent("reader-private")]) {
      await expect(serveSearch(ctx, args)).rejects.toMatchObject({ code: "held" });
    }
  } finally { f.dispose(); }
}, 30_000);

test("missing roots, incomplete parse and duplicate identifiers stay fatal, even on a ledger miss", async () => {
  const f = await serveFixture({ held: false });
  try {
    const source = join(f.vaultPath, "entities", "person-ada.md");
    const path = join(f.vaultPath, "entities", "other.md");
    for (const ctx of [f.owner(), f.agent("reader-public")]) {
      const bad = { ...ctx, vaultPath: join(f.vaultPath, "absent") };
      const miss = { ...args, query: "missingnohit" };
      await expect(serveSearch(bad, args)).rejects.toMatchObject({ code: "error" });
      await expect(serveSearch(bad, miss, ENVELOPE_V2_SCHEMA)).rejects.toMatchObject({ code: "error" });
      expect((await serveSearch(ctx, args)).quoted.length).toBeGreaterThan(0);
      for (const content of ["no header\n", readFileSync(source, "utf8")]) {
        writeFileSync(path, content);
        await expect(serveSearch(ctx, miss)).rejects.toMatchObject({ code: "error" });
        await expect(serveSearch(ctx, args, ENVELOPE_V2_SCHEMA)).rejects.toMatchObject({ code: "error" });
        rmSync(path);
        expect((await serveSearch(ctx, args)).quoted.length).toBeGreaterThan(0);
      }
    }
  } finally { f.dispose(); }
}, 30_000);

test("mutating provider inputs cannot widen a search or change a subsequent publication proof", async () => {
  const f = await serveFixture({ held: false });
  const descriptor = { ...DIRECT_RETRIEVAL_DESCRIPTOR, supports: ["lexical", DOCUMENT_SCOPE_CAPABILITY] } as const satisfies PortDescriptor;
  const temp = temporaryPortContext(descriptor);
  const local = new ReferenceRetrievalPort(temp.ctx, descriptor);
  const retrieval = bindLocalSourcePort(local, { store_id: "local:test.ledger" });
  try {
    const views: string[] = [];
    local.search = async request => {
      const { subjects, documents, kinds } = request.scope;
      views.push(JSON.stringify({ subjects, documents, kinds }));
      if (subjects) (subjects as string[]).splice(0, 1, "person:grace");
      if (kinds) (kinds as string[]).push("page");
      if (documents?.length) {
        (documents[0]!.metadata.provenance as string[]).push("forged-proof");
        (documents[0]!.metadata.subjects as string[]).push("person:grace");
      }
      return { hits: [], degraded: [], timings_ms: {}, space: null };
    };
    for (const principal of [f.owner(), f.agent("reader-private")]) {
      const subjectArgs = { ...args, subjects: ["person:ada"] };
      for (let i = 0; i < 2; i++) {
        const response = await serveSearch({ ...principal, retrieval }, subjectArgs);
        expect(response.quoted.map(chunk => chunk.event_id)).toContain(f.events["public"]!);
        expect(response.quoted.map(chunk => chunk.event_id)).not.toContain(f.events["private"]!);
        expect(response.data?.degraded ?? []).not.toContain("retrieval-unavailable");
        expect(subjectArgs.subjects).toEqual(["person:ada"]);
      }
      const first = views.splice(0, 2);
      expect(first).toHaveLength(2);
      expect(first[0]).toBe(first[1]);
      expect(first[0]).toContain("event:" + f.events["public"]!);
      expect(first[0]).not.toContain("forged-proof");
      expect(first[0]).not.toContain(f.events["private"]!);
    }
  } finally { await retrieval.close(); temp.cleanup(); f.dispose(); }
}, 30_000);

test("broad coverage scans only keys and verifies the FTS row and document together", async () => {
  const f=await serveFixture({held:false});
  try {
    const reader=f.agent("reader-private");
    const statements:string[]=[];
    const observed=new Proxy(f.db,{get(t,k) {
      if(k==="query") return (sql:string)=>{
        if(sql.includes("FROM search_documents d JOIN")) statements.push(sql);
        return t.query(sql);
      };
      const value=Reflect.get(t,k,t);
      return typeof value==="function" ? value.bind(t) : value;
    }});
    const coverage=()=>visibleLedgerIndexMissing({...reader,db:observed},reader.principal.grant);
    for (const ctx of [reader, f.agent("subjected")]) {
      expect(visibleLedgerIndexMissing({ ...ctx, db: observed }, ctx.principal.grant)).toBe(false);
      const query = statements.at(-1)!;
      using plan=f.db.prepare<{detail:string},null[]>(`EXPLAIN QUERY PLAN ${query}`);
      const steps=plan.all(...Array((query.match(/\?/g)??[]).length).fill(null));
      expect(steps.some(s=>s.detail==="SCAN events")).toBe(false);
      expect(steps.some(s=>s.detail.startsWith("SCAN k USING COVERING INDEX"))).toBe(true);
      expect(steps.some(s=>s.detail.startsWith("SEARCH f USING INTEGER PRIMARY KEY"))).toBe(true);
    }
    const first="event:"+f.events["public"]!,second="event:"+f.events["private"]!;
    const docs=f.db.query<{id:number;doc_id:string},[string,string]>(
      "SELECT rowid AS id,doc_id FROM search_documents WHERE doc_id IN (?,?)").all(first,second);
    expect(docs.length).toBe(2);
    for(const row of docs) f.db.query("UPDATE search_docs SET doc_id=? WHERE rowid=?").run(row.doc_id===first?second:first,row.id);
    expect(coverage()).toBe(true);
    for(const row of docs) f.db.query("UPDATE search_docs SET doc_id=? WHERE rowid=?").run(row.doc_id,row.id);
    expect(coverage()).toBe(false);
    // A compatible virtual table can have a different column order.
    // Its c0 is not a doc_id. Use its public columns in that case.
    f.db.exec("DROP TABLE search_docs");
    f.db.exec("CREATE VIRTUAL TABLE search_docs USING fts5(title,doc_id UNINDEXED)");
    f.db.exec("INSERT INTO search_docs(rowid,title,doc_id) SELECT rowid,'',doc_id FROM search_documents");
    expect(coverage()).toBe(false);
    expect(statements.at(-1)).not.toContain("search_docs_content");
    f.db.query("DELETE FROM search_docs WHERE doc_id=?").run(first);
    expect(coverage()).toBe(true);
  } finally {f.dispose();}
},30_000);

test("settled ledger admission verifies the live file set without turning headers into pages", async () => {
  const root = mkdtempSync(join(tmpdir(), "kizuki-admission-"));
  try {
    const cache = createCanonPageCache();
    const first = join(root, "first.md"), second = join(root, "second.md");
    const page = (id: string) => serializePage({
      data: { id, title: id, type: "fact", status: "active", sensitivity: "public", taint: "clean" },
      body: "ledger body".repeat(4_000),
    });
    writeFileSync(first, page("fact:a"));
    writeFileSync(second, page("fact:b"));
    writeFileSync(join(root, "archive-stub.md"), "---\nid: fact:a\nstatus: archived\n---\n");
    const hidden = join(root, "hidden.md");
    writeFileSync(hidden, "malformed");
    const excluded = new Set(["hidden.md"]);
    const admit = () => canonAdmissionFailures(root, cache, excluded);
    const check = () => {
      const report = listCanonPagesReport(root, undefined, excluded, {
        include_body: false, include_archived: false, track_capacity: false, skip_signatures: true,
      });
      const { fatal } = splitServingSkips(report.skipped);
      expect(admit()).toEqual(fatal);
      expect(canonAdmissionFailures(root, createCanonPageCache(), excluded)).toEqual(fatal);
      return fatal.map(entry => entry.code);
    };
    // ctime, unlike mtime, cannot be backdated. Wait for the real settlement window.
    await Bun.sleep(2_100);
    expect(admit()).toEqual([]);
    const settled = cache.files;
    expect(settled.size).toBe(3);
    for (const entry of settled.values()) {
      expect(entry.statKey).toBeDefined();
      expect(entry.signature).toMatch(/^\d+:\d+:\d+:\d+:\d+$/);
    }
    const shared = createCanonPageCache();
    expect(canonAdmissionFailures(root, shared, excluded)).toEqual([]);
    const full = listCanonPagesReport(root, shared, excluded, { track_capacity: false });
    expect(full).toEqual(listCanonPagesReport(root, undefined, excluded, { track_capacity: false }));
    expect(full.signatures.size).toBe(3);
    for (const sig of full.signatures.values()) expect(sig).toMatch(/^\d+:\d+:\d+:\d+:\d+$/);
    expect(shared.lastAdmission).toBeUndefined();
    expect(admit()).toEqual([]);
    expect(cache.files).toBe(settled);
    expect(cache.lastWalk).toBeUndefined();
    const config = join(root, ".kizuki", "serve.toml");
    mkdirSync(join(root, ".kizuki"));
    writeFileSync(config, "[canon]\nmax_scan_bytes = 65536\n");
    expect(check()).toEqual(["too_many"]);
    rmSync(config);
    expect(check()).toEqual([]);
    cache.files.delete(first);
    expect(check()).toEqual([]);
    expect(cache.files.has(first)).toBe(true);
    excluded.delete("hidden.md");
    excluded.add("second.md");
    expect(check()).toEqual(["parse"]);
    excluded.clear();
    rmSync(hidden);
    expect(check()).toEqual([]);
    const moved = join(root, "moved.md");
    renameSync(second, moved);
    expect(check()).toEqual([]);
    expect(cache.files.has(second)).toBe(false);
    writeFileSync(moved, "---\nid: fact:a\n---\n");
    expect(check()).toEqual(["duplicate", "duplicate"]);
    rmSync(moved);
    symlinkSync(first, second);
    expect(check()).toEqual([]);
    rmSync(second);
    writeFileSync(second, page("fact:b"));
    expect(check()).toEqual([]);
    expect(listCanonPagesReport(root, cache, undefined, { track_capacity: false }))
      .toEqual(listCanonPagesReport(root, undefined, undefined, { track_capacity: false }));
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("a settled ledger search rechecks receipt exclusions and files changed during retrieval", async () => {
  const f = await serveFixture({ held: false });
  const descriptor = { ...DIRECT_RETRIEVAL_DESCRIPTOR, supports: ["lexical", DOCUMENT_SCOPE_CAPABILITY] } as const satisfies PortDescriptor;
  const temp = temporaryPortContext(descriptor);
  const local = new ReferenceRetrievalPort(temp.ctx, descriptor);
  const retrieval = bindLocalSourcePort(local, { store_id: "local:test.admission" });
  try {
    const reader = f.agent("reader-public");
    const path = join(f.vaultPath, "facts", "kettle-private.md");
    const visible = join(f.vaultPath, "entities", "person-ada.md");
    const saved = readFileSync(visible);
    await Bun.sleep(2_100);
    const expected = (await serveSearch(reader, args)).quoted;
    writeFileSync(path, "malformed");
    expect((await serveSearch(reader, args)).quoted).toEqual(expected);
    await expect(serveSearch(f.owner(), args)).rejects.toMatchObject({ code: "error" });
    expect((await serveSearch(reader, args)).quoted).toEqual(expected);

    let called = false;
    local.search = async () => {
      called = true;
      writeFileSync(visible, "malformed");
      return { hits: [], degraded: [], timings_ms: {}, space: null };
    };
    await expect(serveSearch({ ...reader, retrieval }, args, ENVELOPE_V2_SCHEMA)).rejects.toMatchObject({ code: "error" });
    expect(called).toBe(true);
    writeFileSync(visible, saved);
    expect((await serveSearch(reader, args)).quoted).toEqual(expected);
  } finally { await retrieval.close(); temp.cleanup(); f.dispose(); }
}, 30_000);
