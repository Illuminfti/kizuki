import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdirSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { countRetrievalDocuments, readRetrievalDocuments, rebuildRetrieval } from "../../src/retrieval/rebuild";
import { recordedPage, serveFixture } from "../serving/helpers";
import { OWNER } from "../../src/agents";
import { insertClaim } from "../../src/claims/store";
import { accept } from "../../src/ledger/ledger";
import { registerConnection } from "../../src/ledger/connections";
import { runPurge } from "../../src/ledger/purge";
import { revokeSourceGrant, setSourceGrant } from "../../src/ledger/source-grants";
import { seedConnectorSensitivity } from "../../src/sensitivity/store";
import { currentQuotedSource, eventDecision } from "../../src/serving/ledger";
import { ulid } from "../../src/util/ulid";
import { claimInput, putEvent, FixtureVectorPort } from "../claims/helpers";
import { validEvent } from "../fixtures";
import type { RetrievalDoc, RetrievalPort, RetrievalQuery } from "../../src/contracts/retrieval";
import type { Fixture } from "../serving/helpers";
import { tryWriteFlock } from "../../src/serve/flock";
import { Database } from "bun:sqlite";
import { searchDb, storedEvent, tempVault } from "../search/helpers";
import { createFts5RetrievalPort, FTS5_RETRIEVAL_DESCRIPTOR } from "../../src/retrieval";
import { temporaryPortContext } from "../contracts/fixtures";
let fixture: Fixture | undefined;
afterEach(() => fixture?.dispose());

function snapshotSearch(db: Database) {
  return {
    documents: db.query("SELECT * FROM search_documents ORDER BY doc_id").all(),
    docs: db.query("SELECT * FROM search_docs ORDER BY doc_id").all(),
    meta: db.query("SELECT * FROM derived_meta WHERE layer='search'").all(),
  };
}

function snapshotGraph(db: Database) {
  return db.query("SELECT * FROM graph_edges ORDER BY src, dst, kind").all();
}

function snapshotGraphMeta(db: Database) {
  return db.query("SELECT * FROM derived_meta WHERE layer='graph'").all();
}

test("recorded canon has receipt dates and stable projections", async () => {
  fixture = await serveFixture();
  const docs = readRetrievalDocuments(fixture.db, fixture.vaultPath);
  const pages = docs.filter(doc => doc.kind === "page");
  expect(pages.length).toBeGreaterThan(0);
  for (const page of pages) {
    expect(Number.isFinite(Date.parse(page.updated_at ?? ""))).toBe(true);
    expect(page.occurred_at).toBeNull();
    expect(page.authority).toBe("model_inference");
  }
  expect(readRetrievalDocuments(fixture.db, fixture.vaultPath)).toEqual(docs);
});

test("rebuild snapshots and selected ports use locale-independent document order", async () => {
  fixture = await serveFixture();
  const pageIds = ["fact:order-a", "fact:order-Z"];
  for (const [index, id] of pageIds.entries()) {
    await recordedPage(fixture.db, fixture.vaultPath, `facts/order-${index}.md`, {
      id, title: id, type: "fact", status: "active", sensitivity: "public", taint: "clean",
    }, `Ordering fixture ${id}.`);
  }
  const expected = ["page:fact:order-Z", "page:fact:order-a"];
  const selected = (docs: readonly RetrievalDoc[]) => docs.map(doc => doc.doc_id)
    .filter(id => id.startsWith("page:fact:order-"));
  const snapshot = readRetrievalDocuments(fixture.db, fixture.vaultPath);
  expect(selected(snapshot)).toEqual(expected);
  expect(snapshot.map(doc => doc.doc_id)).toEqual(snapshot.map(doc => doc.doc_id).sort());
  class OrderedPort extends FixtureVectorPort {
    async rebuildFromDocuments(docs: readonly RetrievalDoc[]) {
      expect(selected(docs)).toEqual(expected);
      this.docs.clear();
      await this.upsert(docs);
    }
  }
  const port = new OrderedPort();
  await rebuildRetrieval(fixture.db, fixture.vaultPath, port);
  expect([...port.docs.values()]).toEqual(snapshot);
  await rebuildRetrieval(fixture.db, fixture.vaultPath, port);
  expect([...port.docs.values()]).toEqual(snapshot);
});

test("unreadable canon refuses before the selected engine or lexical floor changes", async () => {
  fixture = await serveFixture();
  const before = fixture.db.query("SELECT * FROM search_documents ORDER BY doc_id").all();
  writeFileSync(join(fixture.vaultPath, "facts", "malformed.md"), "---\ninvalid: [\n---\nsecret");
  let called = false;
  const port = { rebuildFromDocuments: async () => { called = true; } } as never;
  await expect(rebuildRetrieval(fixture.db, fixture.vaultPath, port)).rejects.toThrow();
  expect(called).toBe(false);
  expect(fixture.db.query("SELECT * FROM search_documents ORDER BY doc_id").all()).toEqual(before);
});

test("source byte limits refuse before a sparse oversized canon file can be read or swapped", async () => {
  fixture = await serveFixture();
  const path = join(fixture.vaultPath, "facts", "oversized.md");
  writeFileSync(path, "");
  truncateSync(path, 64 * 1024 * 1024 + 1);
  let called = false;
  const port = { rebuildFromDocuments: async () => { called = true; } } as never;
  await expect(rebuildRetrieval(fixture.db, fixture.vaultPath, port)).rejects.toThrow("rebuild corpus exceeds");
  expect(called).toBe(false);
});

test("rebuild corpus bound counts nested archive pages and still excludes root archive", async () => {
  fixture = await serveFixture();
  mkdirSync(join(fixture.vaultPath, "archive"), { recursive: true, mode: 0o700 });
  const rootArchive = join(fixture.vaultPath, "archive", "oversized.md");
  writeFileSync(rootArchive, "");
  truncateSync(rootArchive, 64 * 1024 * 1024 + 1);
  await rebuildRetrieval(fixture.db, fixture.vaultPath);
  mkdirSync(join(fixture.vaultPath, "facts", "archive"), { recursive: true, mode: 0o700 });
  const nested = join(fixture.vaultPath, "facts", "archive", "oversized.md");
  writeFileSync(nested, "");
  truncateSync(nested, 64 * 1024 * 1024 + 1);
  let called = false;
  const port = { rebuildFromDocuments: async () => { called = true; } } as never;
  await expect(rebuildRetrieval(fixture.db, fixture.vaultPath, port)).rejects.toThrow("rebuild corpus exceeds");
  expect(called).toBe(false);
});

test("the default rebuild reconstructs its existing lexical floor", async () => {
  fixture = await serveFixture();
  const result = await rebuildRetrieval(fixture.db, fixture.vaultPath);
  expect(result.store).toBe("kizuki.retrieval.fts5");
  const actual = fixture.db.query<{ n: number }, []>("SELECT count(*) AS n FROM search_documents").get()!.n;
  expect(actual).toBeGreaterThan(0);
  expect(result.documents).toBe(actual);
  expect(result).toMatchObject({ backend: "sqlite-floor", floor_documents: actual });
});


test("full lexical repair regenerates damaged postings without replacing exact FTS content", async () => {
  const source = searchDb();
  const vault = tempVault();
  const stale = "phantomterm stale copy";
  const fresh = "correctterm fresh copy";
  try {
    storedEvent(source, "lexical-repair", { text: fresh });
    const before = await rebuildRetrieval(source, vault.path);
    source.query("UPDATE search_docs SET body=?").run(stale);
    // Simulate damaged postings in a disposable copy. The phrase is stored
    // once as plain text, separately from its tokenized index entries.
    const image = source.serialize();
    const offset = image.indexOf(stale);
    expect(offset).toBeGreaterThan(0);
    expect(image.lastIndexOf(stale)).toBe(offset);
    expect(image.write(fresh, offset)).toBe(Buffer.byteLength(stale));
    const db = Database.deserialize(image);
    const writes = spyOn(db, "exec");
    try {
      const hits = (word: string) => db.query("SELECT rowid FROM search_docs WHERE search_docs MATCH ?").all(word);
      expect(db.query("SELECT body FROM search_docs").get()).toEqual({ body: fresh });
      expect(hits("phantomterm")).toHaveLength(1);
      expect(hits("correctterm")).toEqual([]);
      const original = snapshotSearch(db);
      db.exec(`CREATE TEMP TRIGGER abort_stamp BEFORE UPDATE ON derived_meta WHEN NEW.layer='search'
               BEGIN SELECT RAISE(ABORT, 'synthetic stamp failure'); END`);
      await expect(rebuildRetrieval(db, vault.path)).rejects.toThrow("synthetic stamp failure");
      expect(snapshotSearch(db)).toEqual(original);
      expect(hits("phantomterm")).toHaveLength(1);
      expect(hits("correctterm")).toEqual([]);
      db.exec("DROP TRIGGER abort_stamp");
      const after = await rebuildRetrieval(db, vault.path);
      expect(after.generation).not.toBe(before.generation);
      expect(hits("phantomterm")).toEqual([]);
      expect(hits("correctterm")).toHaveLength(1);
      db.exec("INSERT INTO search_docs(search_docs, rank) VALUES ('integrity-check', 1)");
      expect(writes.mock.calls.some(([sql]) => sql === "DELETE FROM search_docs")).toBe(false);
    } finally {
      writes.mockRestore();
      db.close();
    }
  } finally {
    source.close();
    vault.dispose();
  }
});

test("full lexical repair removes orphaned postings when FTS content is missing", async () => {
  const source = searchDb();
  const vault = tempVault();
  try {
    storedEvent(source, "lexical-orphan", { text: "correctterm" });
    await rebuildRetrieval(source, vault.path);
    source.exec("UPDATE search_docs SET body='phantomterm'");
    // Restore only the empty content page in a disposable one-row image.
    // The FTS index still contains the original row's postings and sizes.
    const image = source.serialize();
    const { rootpage } = source.query<{ rootpage: number }, []>(
      "SELECT rootpage FROM main.sqlite_schema WHERE name='search_docs_content'",
    ).get()!;
    const { page_size } = source.query<{ page_size: number }, []>("PRAGMA page_size").get()!;
    source.exec("DELETE FROM search_docs");
    const start = (rootpage - 1) * page_size;
    source.serialize().copy(image, start, start, start + page_size);
    const db = Database.deserialize(image);
    try {
      const hits = (word: string) => db.query("SELECT rowid FROM search_docs WHERE search_docs MATCH ?").all(word);
      expect(db.query("SELECT rowid FROM search_docs").all()).toEqual([]);
      expect(hits("phantomterm")).toEqual([{ rowid: 1 }]);
      await rebuildRetrieval(db, vault.path);
      expect(hits("phantomterm")).toEqual([]);
      expect(hits("correctterm")).toEqual([{ rowid: 1 }]);
      db.exec("INSERT INTO search_docs(search_docs, rank) VALUES ('integrity-check', 1)");
    } finally {
      db.close();
    }
  } finally {
    source.close();
    vault.dispose();
  }
});

test("full lexical repair restores exact rowids, missing, extra, swapped and stale content", async () => {
  fixture = await serveFixture();
  const { db, vaultPath } = fixture;
  await rebuildRetrieval(db, vaultPath);
  const rows = () => db.query("SELECT rowid, * FROM search_docs ORDER BY rowid").all();
  const original = rows();
  const damage = [
    "DELETE FROM search_docs WHERE rowid=1",
    "INSERT INTO search_docs(rowid,doc_id,body) VALUES (-1,'stray','phantomterm')",
    "UPDATE search_docs SET rowid=9007199254740993 WHERE rowid=1",
    "UPDATE search_docs SET doc_id=(SELECT d.doc_id FROM search_documents d WHERE d.rowid=3-search_docs.rowid) WHERE rowid IN (1,2)",
    "UPDATE search_docs SET provenance='[]',path='changed',subjects=NULL WHERE rowid=1",
    "UPDATE search_docs SET body=CAST(body AS BLOB) WHERE rowid=1",
    "UPDATE search_docs SET title='stale' WHERE rowid=1; UPDATE search_documents SET title='stale' WHERE rowid=1",
  ];
  for (const sql of damage) {
    db.exec(sql);
    expect(rows()).not.toEqual(original);
    await rebuildRetrieval(db, vaultPath, undefined, { layer: "search" });
    expect(rows()).toEqual(original);
    expect(db.query("SELECT rowid, * FROM search_documents ORDER BY rowid").all()).toEqual(original);
    db.exec("INSERT INTO search_docs(search_docs, rank) VALUES ('integrity-check', 1)");
  }
});

test("full lexical repair rolls back content, postings and generation on a failed stamp", async () => {
  fixture = await serveFixture();
  const { db, vaultPath } = fixture;
  await rebuildRetrieval(db, vaultPath);
  db.exec("UPDATE search_docs SET body='phantomterm' WHERE rowid=1");
  const original = snapshotSearch(db);
  db.exec(`CREATE TEMP TRIGGER abort_stamp BEFORE UPDATE ON derived_meta WHEN NEW.layer='search'
           BEGIN SELECT RAISE(ABORT, 'synthetic stamp failure'); END`);
  await expect(rebuildRetrieval(db, vaultPath)).rejects.toThrow("synthetic stamp failure");
  expect(snapshotSearch(db)).toEqual(original);
  expect(db.query("SELECT rowid FROM search_docs WHERE search_docs MATCH 'phantomterm'").all()).toEqual([{ rowid: 1 }]);
  db.exec("DROP TRIGGER abort_stamp");
  await rebuildRetrieval(db, vaultPath);
  expect(db.query("SELECT rowid FROM search_docs WHERE search_docs MATCH 'phantomterm'").all()).toEqual([]);
});

test("selected port reports its validated corpus including readable claims separately from floor rows", async () => {
  fixture = await serveFixture();
  const event = putEvent(fixture.db);
  const stored = await insertClaim({ db: fixture.db }, claimInput(event));
  if (stored.outcome !== "stored") throw new Error("synthetic claim was not stored");
  class RebuildPort extends FixtureVectorPort {
    async rebuildFromDocuments(docs: readonly RetrievalDoc[]) {
      this.docs.clear();
      await this.upsert(docs);
    }
  }
  const port = new RebuildPort();
  const result = await rebuildRetrieval(fixture.db, fixture.vaultPath, port);
  expect(port.docs.get(`claim:${stored.claim.claim_id}`)).toMatchObject({ kind: "claim", authority: stored.claim.authority });
  expect(result.documents).toBe(port.docs.size);
  const actual = fixture.db.query<{ n: number }, []>("SELECT count(*) AS n FROM search_documents").get()!.n;
  expect(result).toMatchObject({ backend: "retrieval-port", floor_documents: actual, store: port.descriptor.id });
  expect(fixture.db.query("SELECT 1 FROM search_documents WHERE doc_id=?").all(`claim:${stored.claim.claim_id}`)).toHaveLength(0);
  fixture.db.query("UPDATE claims SET sensitivity=NULL WHERE claim_id=?").run(stored.claim.claim_id);
  const after = await rebuildRetrieval(fixture.db, fixture.vaultPath, port);
  expect(port.docs.has(`claim:${stored.claim.claim_id}`)).toBe(false);
  expect(after.documents).toBe(result.documents - 1);
  expect(after.floor_documents).toBe(actual);
});

test("graph-only rebuild restores graph edges without touching search", async () => {
  fixture = await serveFixture();
  const search = snapshotSearch(fixture.db);
  const graph = snapshotGraph(fixture.db);
  expect(graph.length).toBeGreaterThan(0);
  expect(search.documents.length).toBeGreaterThan(0);
  fixture.db.exec("DELETE FROM graph_edges");
  expect(snapshotGraph(fixture.db)).toEqual([]);
  const result = await rebuildRetrieval(fixture.db, fixture.vaultPath, undefined, { layer: "graph" });
  expect(snapshotGraph(fixture.db)).toEqual(graph);
  expect(snapshotSearch(fixture.db)).toEqual(search);
  expect(result).toMatchObject({ backend: "sqlite-floor", store: "kizuki.retrieval.fts5" });
  expect(result.documents).toBeGreaterThan(0);
});

test("graph-only rebuild refuses malformed canon and a busy writer before mutation", async () => {
  fixture = await serveFixture();
  const graph = snapshotGraph(fixture.db);
  const search = snapshotSearch(fixture.db);
  writeFileSync(join(fixture.vaultPath, "facts", "malformed.md"), "---\ninvalid: [\n---\nsecret");
  await expect(rebuildRetrieval(fixture.db, fixture.vaultPath, undefined, { layer: "graph" })).rejects.toThrow(
    "canon is unreadable; derived rebuild refused",
  );
  expect(snapshotGraph(fixture.db)).toEqual(graph);
  expect(snapshotSearch(fixture.db)).toEqual(search);
  const lock = tryWriteFlock(fixture.vaultPath);
  expect(lock).not.toBeNull();
  try {
    await expect(rebuildRetrieval(fixture.db, fixture.vaultPath, undefined, { layer: "graph" })).rejects.toThrow(
      "canon writer is busy; retry rebuild",
    );
    expect(snapshotGraph(fixture.db)).toEqual(graph);
    expect(snapshotSearch(fixture.db)).toEqual(search);
  } finally {
    lock?.release();
  }
});

test("graph-only rebuild refuses a configured retrieval engine before mutation", async () => {
  fixture = await serveFixture();
  const graph = snapshotGraph(fixture.db);
  const search = snapshotSearch(fixture.db);
  let called = false;
  const port = { rebuildFromDocuments: async () => { called = true; } } as never;
  await expect(rebuildRetrieval(fixture.db, fixture.vaultPath, port, { layer: "graph" })).rejects.toThrow(
    "partial layer rebuild is not supported for a configured retrieval engine",
  );
  expect(called).toBe(false);
  expect(snapshotGraph(fixture.db)).toEqual(graph);
  expect(snapshotSearch(fixture.db)).toEqual(search);
});

test("search-only rebuild restores lexical rows without touching graph", async () => {
  fixture = await serveFixture();
  const search = snapshotSearch(fixture.db);
  const graph = snapshotGraph(fixture.db);
  const graphMeta = snapshotGraphMeta(fixture.db);
  expect(graph.length).toBeGreaterThan(0);
  expect(search.documents.length).toBeGreaterThan(0);
  fixture.db.exec("DELETE FROM search_documents");
  expect(fixture.db.query("SELECT count(*) AS n FROM search_documents").get()).toEqual({ n: 0 });
  const result = await rebuildRetrieval(fixture.db, fixture.vaultPath, undefined, { layer: "search" });
  const restored = snapshotSearch(fixture.db);
  expect(restored.documents).toEqual(search.documents);
  expect(restored.docs).toEqual(search.docs);
  expect(snapshotGraph(fixture.db)).toEqual(graph);
  expect(snapshotGraphMeta(fixture.db)).toEqual(graphMeta);
  expect(result).toMatchObject({ backend: "sqlite-floor", store: "kizuki.retrieval.fts5" });
  expect(result.documents).toBe(search.documents.length);
});

test("search-only rebuild refuses malformed canon and a busy writer before mutation", async () => {
  fixture = await serveFixture();
  const graph = snapshotGraph(fixture.db);
  const search = snapshotSearch(fixture.db);
  writeFileSync(join(fixture.vaultPath, "facts", "malformed.md"), "---\ninvalid: [\n---\nsecret");
  await expect(rebuildRetrieval(fixture.db, fixture.vaultPath, undefined, { layer: "search" })).rejects.toThrow(
    "canon is unreadable; derived rebuild refused",
  );
  expect(snapshotGraph(fixture.db)).toEqual(graph);
  expect(snapshotSearch(fixture.db)).toEqual(search);
  const lock = tryWriteFlock(fixture.vaultPath);
  expect(lock).not.toBeNull();
  try {
    await expect(rebuildRetrieval(fixture.db, fixture.vaultPath, undefined, { layer: "search" })).rejects.toThrow(
      "canon writer is busy; retry rebuild",
    );
    expect(snapshotGraph(fixture.db)).toEqual(graph);
    expect(snapshotSearch(fixture.db)).toEqual(search);
  } finally {
    lock?.release();
  }
});

test("search-only rebuild refuses a configured retrieval engine before mutation", async () => {
  fixture = await serveFixture();
  const graph = snapshotGraph(fixture.db);
  const search = snapshotSearch(fixture.db);
  let called = false;
  const port = { rebuildFromDocuments: async () => { called = true; } } as never;
  await expect(rebuildRetrieval(fixture.db, fixture.vaultPath, port, { layer: "search" })).rejects.toThrow(
    "partial layer rebuild is not supported for a configured retrieval engine",
  );
  expect(called).toBe(false);
  expect(snapshotGraph(fixture.db)).toEqual(graph);
  expect(snapshotSearch(fixture.db)).toEqual(search);
});

function lexicalQuery(text: string): RetrievalQuery {
  return {
    text,
    mode: "lexical",
    scope: {},
    ceiling: "private",
    limit: 100,
    deadline_ms: 5_000,
  };
}

async function hitIds(port: RetrievalPort, text: string): Promise<string[]> {
  return (await port.search(lexicalQuery(text))).hits.map(({ doc_id }) => doc_id);
}

test("rebuild fails when the selected store drops a snapshot document", async () => {
  fixture = await serveFixture();
  class DroppingPort extends FixtureVectorPort {
    async rebuildFromDocuments(docs: readonly RetrievalDoc[]) {
      this.docs.clear();
      await this.upsert(docs.slice(1));
    }
  }
  const port = new DroppingPort();
  await expect(rebuildRetrieval(fixture.db, fixture.vaultPath, port)).rejects.toThrow(
    "rebuild document set did not match the authoritative snapshot",
  );
});

test("rebuild verifies the snapshot document set and golden recall", async () => {
  fixture = await serveFixture();
  const temporary = temporaryPortContext(FTS5_RETRIEVAL_DESCRIPTOR);
  const port = createFts5RetrievalPort(temporary.ctx);
  try {
    const snapshot = readRetrievalDocuments(fixture.db, fixture.vaultPath);
    expect(snapshot.length).toBeGreaterThan(1);
    await port.upsert(snapshot);
    const ids = snapshot.map((doc) => doc.doc_id).sort();
    const incremental = (await port.verifyAbsent(ids)).found.slice().sort();
    expect(incremental).toEqual(ids);
    const incrementalGrace = await hitIds(port, "Grace");
    const incrementalKettle = await hitIds(port, "kettle");
    expect(incrementalGrace).toContain("page:person:grace");
    expect(incrementalKettle.length).toBeGreaterThan(0);

    const result = await rebuildRetrieval(fixture.db, fixture.vaultPath, port);
    expect(result.documents).toBe(snapshot.length);
    expect((await port.verifyAbsent(ids)).found.slice().sort()).toEqual(ids);
    const rebuiltGrace = await hitIds(port, "Grace");
    const rebuiltKettle = await hitIds(port, "kettle");
    expect(rebuiltGrace).toEqual(incrementalGrace);
    expect(rebuiltKettle).toEqual(incrementalKettle);

    const again = await rebuildRetrieval(fixture.db, fixture.vaultPath, port);
    expect(again.documents).toBe(snapshot.length);
    expect((await port.verifyAbsent(ids)).found.slice().sort()).toEqual(ids);
    expect(await hitIds(port, "Grace")).toEqual(rebuiltGrace);
    expect(await hitIds(port, "kettle")).toEqual(rebuiltKettle);
  } finally {
    await port.close();
    temporary.cleanup();
  }
});

test("the lexical floor rebuilds an estate above the historical record ceiling", async () => {
  fixture = await serveFixture();
  const records = 12_000;
  fixture.db.transaction(() => {
    for (let index = 0; index < records; index += 1) {
      putEvent(fixture!.db, {
        source_record_id: `ceiling-${index}`,
        text: `record ${index} estateword`,
      });
    }
  }).immediate();
  const report = await rebuildRetrieval(fixture.db, fixture.vaultPath);
  expect(report.backend).toBe("sqlite-floor");
  expect(report.floor_documents).toBeGreaterThanOrEqual(records);
}, 300_000);

test("a record budget refusal names the actual count and the flag that raises it", async () => {
  fixture = await serveFixture();
  for (let index = 0; index < 8; index += 1) {
    putEvent(fixture.db, { source_record_id: `budget-${index}`, text: `record ${index}` });
  }
  expect(() => readRetrievalDocuments(fixture!.db, fixture!.vaultPath, { max_records: 2 }))
    .toThrow(/record budget: \d+ > 2; raise it with --max-records/);
  expect(readRetrievalDocuments(fixture.db, fixture.vaultPath).length).toBeGreaterThan(2);
});

test("an entry budget refusal names the actual count and the flag that raises it", async () => {
  fixture = await serveFixture();
  await expect(rebuildRetrieval(fixture.db, fixture.vaultPath, undefined, {
    budget: { max_filesystem_entries: 1 },
  })).rejects.toThrow(/filesystem entry budget: 2 > 1; raise it with --max-entries/);
});

test("bulk event projection matches currentQuotedSource and eventDecision across deleted, tombstoned, recaptured, edited, purged, tainted, and source-grant edge cases", async () => {
  fixture = await serveFixture({ held: false });
  const db = fixture.db;

  const enroll = (connector: string, policy: Parameters<typeof setSourceGrant>[1]["policy"]) => {
    const sourceKey = ulid();
    registerConnection(db, connector, sourceKey);
    seedConnectorSensitivity(db, { connector_id: connector, source_key: sourceKey }, {
      default_sensitivity: "public",
      sensitivity_floor: "public",
    });
    setSourceGrant(db, {
      source_key: sourceKey,
      expected_revision: 0,
      operation_id: `grant-${connector}-${sourceKey}`,
      policy,
    });
    return sourceKey;
  };

  const captureAt = (
    order: number,
    overrides: Partial<ReturnType<typeof validEvent>> & { source_record_id: string },
    sourceKey?: string,
  ): string => {
    setSystemTime(new Date(Date.UTC(2026, 8, 10, 0, 0, order)));
    try {
      const res = accept(
        db,
        {
          ...validEvent(),
          connector_id: "bulk-test",
          sensitivity_hint: "public",
          deleted: false,
          attachments: [],
          metadata: {},
          ...overrides,
        },
        sourceKey === undefined ? {} : { source: { source_key: sourceKey, expected_revision: 1 } },
      );
      if (res.status !== "stored") throw new Error(`fixture capture refused: ${res.status}`);
      return res.event.event_id;
    } finally {
      setSystemTime();
    }
  };

  // 1. Edited live record (two live versions of same source_record_id): both stay admitted.
  const editedV1 = captureAt(1, { source_record_id: "edited-rec", text: "Version one text." });
  const editedV2 = captureAt(2, { source_record_id: "edited-rec", text: "Version two text." });

  // 2. Deleted / tombstoned record: claim inserted before tombstone, then both original, tombstone, and claim excluded.
  const deletedOrig = captureAt(3, { source_record_id: "deleted-rec", text: "Soon tombstoned." });
  const tombClaim = await insertClaim({ db }, claimInput(deletedOrig, {
    body: "Claim citing soon-to-be-tombstoned event.",
    subject: "person:tomb-subject",
    object: "tomb-object",
  }));
  if (tombClaim.outcome !== "stored") throw new Error("tombstoned claim was not stored");
  const deletedTomb = captureAt(4, { source_record_id: "deleted-rec", text: "", deleted: true });

  // 3. Tombstoned then recaptured: original & tombstone excluded, recapture included.
  const recapOrig = captureAt(5, { source_record_id: "recap-rec", text: "Before tombstone." });
  const recapTomb = captureAt(6, { source_record_id: "recap-rec", text: "", deleted: true });
  const recapNew = captureAt(7, { source_record_id: "recap-rec", text: "After recapture." });

  // 4. Credential-tainted event: stays in owner projection with taint="quoted".
  const taintedId = captureAt(8, {
    source_record_id: "tainted-rec",
    text: "Synthetic token password=fictional-bulk-secret-9911 observed",
  });
  expect(db.query("SELECT 1 FROM event_classes WHERE event_id=? AND class='credential'").get(taintedId)).not.toBeNull();

  // 5. Unlabeled sensitivity_hint (NULL): excluded.
  const unlabeledId = captureAt(9, { source_record_id: "unlabeled-rec", text: "Missing sensitivity." });
  db.query("UPDATE events SET sensitivity_hint = NULL WHERE event_id = ?").run(unlabeledId);

  // 6. Purged event: physically removed and excluded.
  const purgedId = captureAt(10, { connector_id: "purge-conn", source_record_id: "purged-rec", text: "To be purged." });
  await runPurge(db, fixture.vaultPath, { event_id: purgedId }, "synthetic purge test");

  // 7. Source-bound captured as public, then grant floor raised to private dynamically.
  const privateSource = enroll("src-private", {
    purposes: ["capture", "recall", "derive"],
    allowed_fields: ["text", "subjects", "attachments", "metadata"],
    retention: "persistent_owned_until_revoked",
    egress: "local_only",
    sensitivity_floor: "public",
  });
  const boundFloorId = captureAt(11, {
    connector_id: "src-private",
    source_record_id: "floor-rec",
    text: "Raised to private by grant floor.",
    sensitivity_hint: "public",
  }, privateSource);
  setSourceGrant(db, {
    source_key: privateSource,
    expected_revision: 1,
    operation_id: "raise-floor-private",
    policy: {
      purposes: ["capture", "recall", "derive"],
      allowed_fields: ["text", "subjects", "attachments", "metadata"],
      retention: "persistent_owned_until_revoked",
      egress: "local_only",
      sensitivity_floor: "private",
    },
  });

  // 8. Source-bound with active grant lacking "derive" purpose: excluded.
  const noDeriveSource = enroll("src-noderive", {
    purposes: ["capture", "recall"],
    allowed_fields: ["text", "subjects", "attachments", "metadata"],
    retention: "persistent_owned_until_revoked",
    egress: "local_only",
    sensitivity_floor: "public",
  });
  const noDeriveId = captureAt(12, {
    connector_id: "src-noderive",
    source_record_id: "noderive-rec",
    text: "Captured without derive purpose.",
  }, noDeriveSource);

  // 9. Source-bound with field restriction (metadata disallowed after capture): non-empty metadata excluded, empty allowed.
  const fieldSource = enroll("src-fields", {
    purposes: ["capture", "derive"],
    allowed_fields: ["text", "subjects", "attachments", "metadata"],
    retention: "persistent_owned_until_revoked",
    egress: "local_only",
    sensitivity_floor: "personal",
  });
  const withMetaId = captureAt(13, {
    connector_id: "src-fields",
    source_record_id: "meta-nonempty",
    text: "Has metadata.",
    metadata: { tag: "extra" },
  }, fieldSource);
  const emptyMetaId = captureAt(14, {
    connector_id: "src-fields",
    source_record_id: "meta-empty",
    text: "No metadata.",
    metadata: {},
  }, fieldSource);
  setSourceGrant(db, {
    source_key: fieldSource,
    expected_revision: 1,
    operation_id: "restrict-fields-no-metadata",
    policy: {
      purposes: ["capture", "derive"],
      allowed_fields: ["text", "subjects", "attachments"],
      retention: "persistent_owned_until_revoked",
      egress: "local_only",
      sensitivity_floor: "personal",
    },
  });

  // 10. Source-bound whose grant is revoked: event and its claim both excluded.
  const revokedSource = enroll("src-revoked", {
    purposes: ["capture", "derive"],
    allowed_fields: ["text", "subjects", "attachments", "metadata"],
    retention: "persistent_owned_until_revoked",
    egress: "local_only",
    sensitivity_floor: "public",
  });
  const revokedEventId = captureAt(15, {
    connector_id: "src-revoked",
    source_record_id: "revoked-rec",
    text: "Soon revoked.",
  }, revokedSource);
  const revokedClaim = await insertClaim({ db }, claimInput(revokedEventId, { body: "Claim from revoked source." }));
  if (revokedClaim.outcome !== "stored") throw new Error("revoked claim was not stored");
  revokeSourceGrant(db, { source_key: revokedSource, expected_revision: 1, operation_id: "revoke-src-test" });

  // 11. Live claim citing the private-floor event inherits raised sensitivity.
  const raisedClaim = await insertClaim({ db }, claimInput(boundFloorId, {
    body: "Claim raised by source floor.",
    subject: "person:floor-subject",
    object: "floor-object",
    sensitivity: "public",
  }));
  if (raisedClaim.outcome !== "stored") throw new Error("raised claim was not stored");

  const docs = readRetrievalDocuments(db, fixture.vaultPath);
  expect(countRetrievalDocuments(db, fixture.vaultPath)).toBe(docs.length);

  // Reference oracle using the original per-event currentQuotedSource + eventDecision path.
  const ctx = { db, vaultPath: fixture.vaultPath, principal: OWNER, sourcePurpose: "derive" as const };
  const expectedEventDocs: RetrievalDoc[] = [];
  for (const row of db.query<{ event_id: string; observed_at: string }, []>(
    "SELECT event_id, observed_at FROM events ORDER BY event_id",
  ).all()) {
    const source = currentQuotedSource(db, row.event_id);
    if (source === null) continue;
    const access = eventDecision(OWNER.grant, source, ctx);
    if (!access.allow) continue;
    expectedEventDocs.push({
      doc_id: `event:${source.event_id}`,
      kind: "event",
      title: source.connector_id,
      text: source.text,
      sensitivity: access.sensitivity,
      taint: "quoted",
      authority: "connector_evidence",
      subjects: source.subjects,
      provenance: [source.event_id],
      occurred_at: source.occurred_at,
      updated_at: row.observed_at,
    });
  }
  expectedEventDocs.sort((a, b) => (a.doc_id < b.doc_id ? -1 : a.doc_id > b.doc_id ? 1 : 0));

  const actualEventDocs = docs.filter((doc) => doc.kind === "event");
  expect(actualEventDocs).toEqual(expectedEventDocs);

  const byId = new Map(docs.map((doc) => [doc.doc_id, doc]));
  expect(byId.has(`event:${editedV1}`)).toBe(true);
  expect(byId.has(`event:${editedV2}`)).toBe(true);
  expect(byId.has(`event:${deletedOrig}`)).toBe(false);
  expect(byId.has(`event:${deletedTomb}`)).toBe(false);
  expect(byId.has(`event:${recapOrig}`)).toBe(false);
  expect(byId.has(`event:${recapTomb}`)).toBe(false);
  expect(byId.has(`event:${recapNew}`)).toBe(true);
  expect(byId.get(`event:${taintedId}`)?.taint).toBe("quoted");
  expect(byId.has(`event:${unlabeledId}`)).toBe(false);
  expect(byId.has(`event:${purgedId}`)).toBe(false);
  expect(byId.get(`event:${boundFloorId}`)?.sensitivity).toBe("private");
  expect(byId.has(`event:${noDeriveId}`)).toBe(false);
  expect(byId.has(`event:${withMetaId}`)).toBe(false);
  expect(byId.get(`event:${emptyMetaId}`)?.sensitivity).toBe("personal");
  expect(byId.has(`event:${revokedEventId}`)).toBe(false);
  expect(byId.has(`claim:${revokedClaim.claim.claim_id}`)).toBe(false);
  expect(byId.get(`claim:${raisedClaim.claim.claim_id}`)?.sensitivity).toBe("private");
  expect(byId.has(`claim:${tombClaim.claim.claim_id}`)).toBe(false);
});
