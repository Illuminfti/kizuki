import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RetrievalDoc } from "../../src/contracts/retrieval";
import { NativeRetrievalDb, chunkLayoutDigest } from "../../src/retrieval/native-store";

function doc(i: number): RetrievalDoc {
  return {
    doc_id: `page:budget-${i}`, title: `Tōkyō ${i}`, kind: "page", sensitivity: "personal", taint: "clean",
    text: `Text 🍃 你好 ${i} `.repeat(i % 5 + 1), subjects: ["topic:a", "topic:a", `topic:item-${i}`],
    provenance: [`event:trace-${i}`], authority: "connector_evidence",
    occurred_at: "2026-09-02T12:00:00.000Z", updated_at: "2026-09-03T12:00:00.000Z",
  };
}

function check(store: NativeRetrievalDb) {
  const full = store.queryRows<{ doc_id: string; doc: string; title: string; body: string }>(
    "SELECT doc_id, doc, title, body FROM retrieval_docs").rows;
  const links = store.queryRows<{ doc_id: string }>("SELECT doc_id FROM retrieval_doc_subjects").rows;
  const chunks = store.queryRows<{ doc_id: string; missing: number; phantom: number }>(
    "SELECT doc_id, embedding IS NULL AS missing, (embedding IS NULL AND embedded_at IS NOT NULL) AS phantom FROM retrieval_chunks").rows;
  for (const exclude of [[], [doc(1).doc_id], [doc(3).doc_id, doc(3).doc_id, "missing"], full.map(row => row.doc_id)]) {
    const keep = (row: { doc_id: string }) => !exclude.includes(row.doc_id);
    const docs = full.filter(keep);
    expect(store.retainedSize(exclude)).toEqual({
      documents: docs.length, links: links.filter(keep).length, chunks: chunks.filter(keep).length,
      text_bytes: docs.reduce((n, d) => n + Buffer.byteLength(d.title) + Buffer.byteLength(d.body), 0),
      payload_bytes: docs.reduce((n, d) => n + Buffer.byteLength(d.doc) * 2, 0),
    });
  }
  expect(store.healthCounts()).toEqual({
    documents: full.length,
    text_bytes: full.reduce((n, d) => n + Buffer.byteLength(d.title) + Buffer.byteLength(d.body), 0),
    backlog_depth: chunks.filter(row => row.missing).length,
    phantoms: chunks.filter(row => row.phantom).length,
  });
}

test("capacity includes multibyte metadata, cascades and embedding state through rollback and reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "kizuki-capacity-"));
  const chunking = { tokens: 4, overlap: 1 };
  let store = new NativeRetrievalDb(dir);
  try {
    store.initialize();
    check(store);
    store.transaction(() => {
      for (let i = 0; i < 12; i++) store.writeDoc(doc(i), chunking);
    });
    check(store);
    store.transaction(() => {
      store.writeDoc({ ...doc(3), subjects: ["topic:b"], sensitivity: "private" }, chunking);
      store.writeDoc({ ...doc(2), title: "好", text: "short" }, chunking);
      store.db.exec("UPDATE retrieval_chunks SET embedding = zeroblob(32), embedded_at = 'now' WHERE chunk_index = 0");
      store.db.exec("UPDATE retrieval_chunks SET embedding = NULL WHERE doc_id = 'page:budget-1'");
    });
    check(store);
    store.beginImmediate();
    store.removeByIds([doc(2).doc_id, doc(3).doc_id]);
    store.writeDoc(doc(24), chunking);
    check(store);
    store.rollback();
    check(store);
    store.transaction(() => store.removeByProvenanceCore(["event:trace-1"]));
    check(store);
    const other = new NativeRetrievalDb(dir);
    try {
      other.initialize();
      other.transaction(() => other.writeDoc(doc(48), chunking));
      check(store);
      other.transaction(() => other.removeByIds([doc(48).doc_id]));
      check(store);
    } finally { other.close(); }
    const before = store.healthCounts();
    store.close();
    store = new NativeRetrievalDb(dir);
    store.initialize();
    check(store);
    expect(store.healthCounts()).toEqual(before);
    store.transaction(() => store.clearActiveDocs());
    check(store);
    const writer = new NativeRetrievalDb(dir);
    try {
      writer.initialize();
      writer.transaction(() => writer.writeDoc(doc(60), chunking));
      store.transaction(() => store.removeByIds([doc(60).doc_id]));
      check(store);
    } finally { writer.close(); }
    expect(store.db.query("SELECT name FROM sqlite_master WHERE name LIKE 'capacity_%'").all()).toEqual([]);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

const recipe = {
  id: "fixture:vector-undo", dims: 3, provider: "local", model: "fixture", prompt_query: "q",
  prompt_doc: "d", tokenizer_id: "words", chunk: { tokens: 48, overlap: 0 },
};
const sample = new Float32Array([0.125, -0.75, 0.25]);
const time = "2026-09-04T12:00:00.000Z";
const cacheSize = (store: NativeRetrievalDb) =>
  store.queryRows<{ n: number }>("SELECT count(*) AS n FROM chunk_embedding_cache").rows[0]!.n;

function seedVector(store: NativeRetrievalDb): string {
  store.initialize();
  store.ensureSpace(recipe);
  store.transaction(() => store.writeDoc(doc(0), recipe.chunk));
  const pending = store.pending(2);
  expect(pending.length).toBe(1);
  expect(store.persistEmbeddings([{ ...pending[0]!, vector: sample }], recipe, time)).toEqual([pending[0]!.chunk_id]);
  return pending[0]!.content_hash;
}

test("active vectors are stored once, recovered by hash on reopen, and disappear with the last source", () => {
  const dir = mkdtempSync(join(tmpdir(), "kizuki-unique-vector-"));
  let store = new NativeRetrievalDb(dir);
  try {
    const hash = seedVector(store);
    expect(cacheSize(store)).toBe(0);
    store.close();
    store = new NativeRetrievalDb(dir);
    store.initialize();
    const read = () => store.lookupCachedVector(recipe.id, recipe.dims, hash);
    expect(read()).toEqual(sample);
    expect(store.lookupCachedVector("somewhere-else", recipe.dims, hash)).toBeNull();
    expect(store.lookupCachedVector(recipe.id, 4, hash)).toBeNull();
    expect(store.lookupCachedVectorsBatch(recipe.id, recipe.dims, [hash, hash])[hash]).toEqual(sample);
    expect(store.lookupCachedVectorsBatch(recipe.id, recipe.dims, [hash], { ...recipe, prompt_doc: "different" })).toEqual({});
    const plan = store.queryRows<{ detail: string }>(
      "EXPLAIN QUERY PLAN SELECT embedding FROM retrieval_chunks WHERE space=? AND content_hash=? AND embedding IS NOT NULL LIMIT 1",
      [recipe.id, hash],
    );
    expect(plan.rows.some(row => row.detail.includes("retrieval_chunks_content_hash"))).toBe(true);
    store.transaction(() => store.writeDoc({
      ...doc(0), doc_id: doc(1).doc_id, provenance: doc(1).provenance,
    }, recipe.chunk, { cacheSpace: recipe, now: time }));
    expect(store.pendingCount()).toBe(0);
    expect(cacheSize(store)).toBe(0);
    store.transaction(() => store.removeByProvenanceCore(["trace-0"]));
    expect(read()).toEqual(sample);
    expect(() => store.transaction(() => {
      store.removeByProvenanceCore(["trace-1"]);
      expect(read()).toBeNull();
      throw new Error("cancel erasure");
    })).toThrow("cancel erasure");
    expect(read()).toEqual(sample);
    store.transaction(() => store.removeByProvenanceCore(["trace-1"]));
    expect(read()).toBeNull();
    expect(cacheSize(store)).toBe(0);
    check(store);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("reject malformed active or legacy rows and never publish a rolled-back cache hit", () => {
  const dir = mkdtempSync(join(tmpdir(), "kizuki-guarded-vector-"));
  const store = new NativeRetrievalDb(dir);
  try {
    const hash = seedVector(store);
    const read = () => store.lookupCachedVector(recipe.id, recipe.dims, hash);
    expect(read()).toEqual(sample);
    for (const mutation of [
      "UPDATE retrieval_chunks SET body = 'other'",
      "UPDATE retrieval_docs SET title = 'renamed'",
      "UPDATE retrieval_chunks SET embedded_at = NULL",
      "UPDATE retrieval_chunks SET embedding = zeroblob(4)",
      "UPDATE retrieval_chunks SET embedding = 'abcdefghijkl'",
      "UPDATE retrieval_chunks SET space = 'foreign'",
      "UPDATE retrieval_chunks SET dims = 1",
    ]) {
      store.beginImmediate();
      store.db.exec(mutation);
      expect(read()).toBeNull();
      store.rollback();
      expect(read()).toEqual(sample);
    }
    const displace = () => store.writeDoc({ ...doc(0), title: "edit" }, recipe.chunk);
    expect(() => store.transaction(() => {
      displace();
      expect(cacheSize(store)).toBe(1);
      expect(read()).toEqual(sample);
      throw new Error("cancel write");
    })).toThrow("cancel write");
    expect(cacheSize(store)).toBe(0);
    expect(read()).toEqual(sample);
    store.transaction(displace);
    expect(read()).toEqual(sample);
    store.db.exec("UPDATE chunk_embedding_cache SET embedding = zeroblob(4)");
    expect(read()).toBeNull();
    store.transaction(() => store.removeByIds([doc(0).doc_id]));
    expect(cacheSize(store)).toBe(0);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("displaced embeddings support undo and a pre-existing store without rehydrating duplicates", () => {
  const dir = mkdtempSync(join(tmpdir(), "kizuki-displaced-vector-"));
  let store = new NativeRetrievalDb(dir);
  try {
    const hash = seedVector(store);
    store.transaction(() => store.writeDoc({ ...doc(0), title: "edit" }, recipe.chunk));
    const [item] = store.pending(1);
    expect(item!.content_hash).not.toBe(hash);
    expect(store.persistEmbeddings([{ ...item!, content_hash: hash, vector: sample }], recipe, time)).toEqual([]);
    expect(store.persistEmbeddings([{ ...item!, vector: new Float32Array([1, 0, 0]) }], recipe, time)).toHaveLength(1);
    expect(cacheSize(store)).toBe(1);
    store.close();
    store = new NativeRetrievalDb(dir);
    store.initialize();
    expect(store.lookupCachedVector(recipe.id, 3, hash)).toEqual(sample);
    store.transaction(() => store.writeDoc(doc(0), recipe.chunk));
    const [undo] = store.pending(1);
    expect(undo!.content_hash).toBe(hash);
    const original = store.lookupCachedVector(recipe.id, 3, hash);
    expect(original).toEqual(sample);
    store.persistEmbeddings([{ ...undo!, vector: original! }], recipe, time);
    expect(cacheSize(store)).toBe(1);
    // Copy an active vector with the exact key shape used by the old writer.
    // Once there is no active copy, this row cannot prove the original recipe.
    const bare = store.db.query(`INSERT INTO chunk_embedding_cache(space, content_hash, dims, embedding, created_at)
      SELECT space, content_hash, dims, embedding, embedded_at FROM retrieval_chunks WHERE content_hash=?`);
    expect(bare.run(hash).changes).toBe(1);
    store.injectPhantom(doc(0).doc_id, time);
    store.close();
    store = new NativeRetrievalDb(dir);
    store.initialize();
    expect(store.lookupCachedVector(recipe.id, 3, hash)).toBeNull();
    store.transaction(() => store.removeByProvenanceCore(["trace-0"]));
    expect(store.lookupCachedVector(recipe.id, 3, hash)).toBeNull();
    expect(cacheSize(store)).toBe(0);
    check(store);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("capacity charges text bytes after NUL and non-BMP characters, through overflow pages and reopened pending counts", () => {
  const dir = mkdtempSync(join(tmpdir(), "kizuki-octets-"));
  let store = new NativeRetrievalDb(dir);
  const title = "🥝漢字";
  const body = " A\u0000B 🍃 私 ".repeat(8192);
  // Compute an independent byte oracle outside SQLite including embedded NUL.
  const rendered = JSON.stringify({ title, body });
  const expected = {
    text_bytes: Buffer.byteLength(title) + Buffer.byteLength(body),
    payload_bytes: 2 * Buffer.byteLength(rendered),
  };
  const id = doc(1).doc_id;
  const verify = (backlog: number, phantoms: number) => {
    expect(store.retainedSize([])).toMatchObject({ documents: 1, chunks: 1, ...expected });
    expect(store.retainedSize([id, id, "page:missing"])).toEqual({
      documents: 0, text_bytes: 0, payload_bytes: 0, links: 0, chunks: 0,
    });
    expect(store.healthCounts()).toEqual({
      documents: 1, text_bytes: expected.text_bytes, backlog_depth: backlog, phantoms,
    });
  };
  try {
    store.initialize();
    store.transaction(() => {
      store.writeDoc(doc(1), { tokens: 80, overlap: 0 });
      store.db.query("UPDATE retrieval_docs SET title=?,body=?,doc=? WHERE doc_id=?").run(title, body, rendered, id);
    });
    verify(1, 0);
    for (const complete of [true, false]) {
      store.db.exec(`UPDATE retrieval_chunks SET embedding=${complete ? "zeroblob(12)" : "NULL"},embedded_at='now'`);
      verify(complete ? 0 : 1, complete ? 0 : 1);
      store.close();
      store = new NativeRetrievalDb(dir);
      store.initialize();
      verify(complete ? 0 : 1, complete ? 0 : 1);
      store.beginImmediate();
      store.db.exec("DELETE FROM retrieval_docs");
      expect(store.healthCounts().documents).toBe(0);
      store.rollback();
      verify(complete ? 0 : 1, complete ? 0 : 1);
    }
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

const scoped = (subject: string) => ({
  text: "leaf", mode: "vector" as const, ceiling: "private" as const, limit: 3, deadline_ms: 500,
  scope: { subjects: [subject] },
});

test("a shape check observes in-transaction contradictions and the exact pre-savepoint state on undo", () => {
  const dir = mkdtempSync(join(tmpdir(), "kizuki-shape-"));
  const store = new NativeRetrievalDb(dir);
  try {
    seedVector(store);
    const check = () => store.spaceMismatch(recipe);
    expect(check()).toBe(false);
    store.beginImmediate();
    for (const change of [
      "UPDATE retrieval_chunks SET space=NULL", "UPDATE retrieval_chunks SET dims=NULL",
      "UPDATE retrieval_chunks SET dims=2", "UPDATE retrieval_chunks SET embedded_at=NULL",
      "UPDATE retrieval_chunks SET embedding=zeroblob(4)",
      "UPDATE retrieval_chunks SET embedding='abcdefghijkl'",
      `INSERT INTO retrieval_chunks SELECT 'extra',doc_id,1,body,content_hash,revision,embedding,dims,'other',embedded_at
       FROM retrieval_chunks LIMIT 1`,
    ]) {
      store.db.exec("SAVEPOINT edit");
      store.db.exec(change);
      expect(check()).toBe(true);
      expect(store.spaceMismatch(recipe, scoped("topic:item-0"))).toBe(true);
      expect(store.spaceMismatch(recipe, scoped("topic:elsewhere"))).toBe(false);
      store.db.exec("ROLLBACK TO edit; RELEASE edit");
      expect(check()).toBe(false);
    }
    store.db.exec("UPDATE retrieval_chunks SET space='other'");
    expect(check()).toBe(true);
    store.db.exec("DELETE FROM retrieval_chunks");
    expect(check()).toBe(false);
    store.rollback();
    expect(check()).toBe(false);
    expect(store.hasAnyEmbeddedChunks()).toBe(true);
    // Conversely, never remember a repair from a rolled-back transaction.
    store.db.exec("UPDATE retrieval_chunks SET space='foreign'");
    expect(check()).toBe(true);
    store.beginImmediate();
    store.db.query("UPDATE retrieval_chunks SET space=?").run(recipe.id);
    expect(check()).toBe(false);
    store.rollback();
    expect(check()).toBe(true);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("same-shape recipe edits, missing identity and an independent writer cannot borrow the previous validation", () => {
  const dir = mkdtempSync(join(tmpdir(), "kizuki-space-generation-"));
  let reader = new NativeRetrievalDb(dir);
  try {
    seedVector(reader);
    const writer = new NativeRetrievalDb(dir);
    try {
      writer.initialize();
      const miss = () => reader.spaceMismatch(recipe);
      expect(miss()).toBe(false);
      // The pinned snapshot must stay coherent, then see the very next commit.
      reader.db.transaction(() => {
        expect(miss()).toBe(false);
        writer.db.exec("UPDATE retrieval_chunks SET dims=4");
        expect(miss()).toBe(false);
      }).deferred();
      expect(miss()).toBe(true);
      writer.db.exec("UPDATE retrieval_chunks SET dims=3");
      expect(miss()).toBe(false);
      writer.setMeta("space", { ...recipe, prompt_doc: "changed" });
      expect(miss()).toBe(true);
      writer.setMeta("space", recipe);
      expect(miss()).toBe(false);
      reader.invalidateSpaceCache();
      expect(miss()).toBe(false);
      writer.deleteMetaKeys(["space"]);
      expect(miss()).toBe(true);
      expect(reader.spaceMismatch(recipe, scoped("topic:item-0"))).toBe(true);
      expect(reader.spaceMismatch(recipe, scoped("topic:elsewhere"))).toBe(false);
      expect(() => reader.ensureSpace(recipe)).toThrow();
    } finally { writer.close(); }
    reader.close();
    reader = new NativeRetrievalDb(dir);
    reader.initialize();
    expect(reader.spaceMismatch(recipe)).toBe(true);
    reader.transaction(() => reader.removeByIds([doc(0).doc_id]));
    reader.ensureSpace(recipe);
    expect(reader.spaceMismatch(recipe)).toBe(false);
    expect(reader.queryRows("SELECT name FROM sqlite_master WHERE name LIKE 'capacity_%'").rows).toEqual([]);
  } finally { reader.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("capacity and shape reads remain available on a cold query-only connection", () => {
  const dir = mkdtempSync(join(tmpdir(), "kizuki-space-read-"));
  let reader = new NativeRetrievalDb(dir);
  try {
    seedVector(reader);
    reader.close();
    reader = new NativeRetrievalDb(dir);
    reader.initialize();
    reader.db.exec("PRAGMA query_only = ON");
    const writes = () => reader.db.query("SELECT total_changes() AS n").get();
    const before = writes();
    expect(reader.spaceMismatch(recipe)).toBe(false);
    check(reader);
    expect(writes()).toEqual(before);
    expect(reader.db.query("PRAGMA query_only").get()).toEqual({ query_only: 1 });
  } finally { reader.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a conflicting replacement invalidates only the query scopes containing that vector", () => {
  const dir = mkdtempSync(join(tmpdir(), "kizuki-space-mixed-"));
  const store = new NativeRetrievalDb(dir);
  try {
    seedVector(store);
    store.transaction(() => store.writeDoc({ ...doc(1), sensitivity: "private" }, recipe.chunk));
    const pending = store.pending(2);
    expect(pending.length).toBe(1);
    store.persistEmbeddings([{ ...pending[0]!, vector: sample }], recipe, time);
    expect(store.spaceMismatch(recipe)).toBe(false);
    const replace = `INTO retrieval_chunks
      SELECT chunk_id,doc_id,chunk_index,body,content_hash,revision,embedding,dims,NULL,embedded_at
      FROM retrieval_chunks WHERE doc_id = ?`;
    store.db.query(`INSERT OR IGNORE ${replace}`).run(doc(1).doc_id);
    expect(store.spaceMismatch(recipe)).toBe(false);
    store.db.query(`INSERT OR REPLACE ${replace}`).run(doc(1).doc_id);
    expect(store.spaceMismatch(recipe)).toBe(true);
    expect(store.spaceMismatch(recipe, scoped("topic:item-1"))).toBe(true);
    expect(store.spaceMismatch(recipe, scoped("topic:item-0"))).toBe(false);
    expect(store.spaceMismatch(recipe, { ...scoped("topic:a"), ceiling: "personal" })).toBe(false);
    check(store);
    store.transaction(() => store.removeByIds([doc(1).doc_id]));
    expect(store.spaceMismatch(recipe)).toBe(false);
    check(store);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});


test("incoming pages account for vector fanout, allow one oversized doc and resume without omissions", () => {
  const dir = mkdtempSync(join(tmpdir(), "kizuki-page-limits-"));
  const store = new NativeRetrievalDb(dir);
  try {
    store.initialize();
    store.prepareIncomingRebuildTable();
    const rows = [700, 750, 1600, 100, 100].map((n, i) => ({
      doc_id: doc(i).doc_id, doc: JSON.stringify(doc(i)), chunkCount: n,
    }));
    store.stageIncomingRebuildBatch([...rows].reverse());
    const read = (vectors: number | null) => {
      const pages: string[][] = [];
      let after = "";
      for (;;) {
        const page = store.incomingRebuildPage(after, 500, vectors);
        if (!page.length) return pages;
        expect(page[0]!.doc_id > after).toBeTrue();
        for (const row of page) expect(JSON.parse(row.doc).doc_id).toBe(row.doc_id);
        pages.push(page.map(row => row.doc_id));
        after = page.at(-1)!.doc_id;
      }
    };
    const ids = [doc(0).doc_id, doc(1).doc_id, doc(2).doc_id, doc(3).doc_id, doc(4).doc_id] as const;
    expect(read(1024)).toEqual([[ids[0]], [ids[1]], [ids[2]], ids.slice(3)]);
    expect(read(null)).toEqual([[...ids]]);
    store.transaction(() => {
      store.db.exec("UPDATE incoming_rebuild_docs SET needs_vectors = 0 WHERE doc_id LIKE '%-1'");
      store.db.exec("UPDATE incoming_rebuild_docs SET doc = NULL, needs_vectors = 0 WHERE doc_id LIKE '%-3'");
      expect(read(1024)).toEqual([[ids[0]], [ids[2]], [ids[4]]]);
      expect(read(null)).toEqual([[ids[0], ids[1], ids[2], ids[4]]]);
    });
    store.stageIncomingRebuildBatch([{ ...rows[2]!, chunkCount: 1 }]);
    expect(read(1024)).toEqual([[ids[0], ids[2], ids[4]]]);
    expect(store.incomingRebuildPage("", 1, null).map(row => row.doc_id)).toEqual([ids[0]]);
    store.dropIncomingRebuildTable();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


test("recheck the full recipe at selection and invalidate after a nested trigger changes a sibling", () => {
  const dir = mkdtempSync(join(tmpdir(), "kizuki-shape-at-read-"));
  const store = new NativeRetrievalDb(dir);
  try {
    seedVector(store);
    const q = scoped("topic:item-0");
    const read = () => store.vector(q, sample, recipe).rows.length;
    expect(read()).toBe(1);
    store.db.exec(`CREATE TRIGGER mark_bad_after_change AFTER UPDATE OF title ON retrieval_docs BEGIN
      UPDATE retrieval_chunks SET space=NULL WHERE doc_id=NEW.doc_id;
    END`);
    store.beginImmediate();
    store.db.exec("UPDATE retrieval_docs SET title='new title'");
    expect(() => read()).toThrow("embedding-space-mismatch");
    store.rollback();
    expect(read()).toBe(1);
    store.setMeta("space", { ...recipe, prompt_query: "v2" });
    expect(() => read()).toThrow("embedding-space-mismatch");
    expect(store.vector(scoped("topic:elsewhere"), sample, recipe).rows).toHaveLength(0);
    store.setMeta("space", recipe);
    store.db.exec("PRAGMA query_only=ON");
    expect(read()).toBe(1);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("losing a retained row fails closed, releases the staging cursor and permits an immediate retry", () => {
  const dir = mkdtempSync(join(tmpdir(), "kizuki-identity-retry-"));
  const store = new NativeRetrievalDb(dir);
  try {
    store.initialize();
    store.prepareIncomingRebuildTable();
    const rows = [doc(1), doc(2)].map(d => ({doc_id:d.doc_id, doc:JSON.stringify(d)}));
    store.stageIncomingRebuildBatch(rows);
    store.db.exec("UPDATE incoming_rebuild_docs SET doc = NULL WHERE doc_id LIKE '%-1'");
    const identify = () => store.computeIncomingRebuildIdentity("chunk", null, null);
    expect(identify).toThrow("generation changed");
    store.dropIncomingRebuildTable();
    store.prepareIncomingRebuildTable();
    store.stageIncomingRebuildBatch(rows);
    expect(identify()).toMatch(/^[a-f0-9]{64}$/);
    store.dropIncomingRebuildTable();
  } finally { store.close(); rmSync(dir, {recursive:true, force:true}); }
});

test("layout commitments preserve canonical array bytes without serializing the combined payload", () => {
  const texts = ["", "café", "🍨", '"', "\\", "\t", "\0", "\ud800", "\udc00", "x".repeat(2048)];
  const digest = new Bun.CryptoHasher("sha256").update(JSON.stringify(texts)).digest("hex");
  expect(chunkLayoutDigest(texts)).toBe(digest);
  expect(chunkLayoutDigest([])).toBe(new Bun.CryptoHasher("sha256").update("[]").digest("hex"));
  Object.defineProperty(texts, "toJSON", {value: () => { throw new Error("whole-array serialization"); }});
  expect(chunkLayoutDigest(texts)).toBe(digest);
});

function retrievalHandles(path: string): string[] {
  return readdirSync("/proc/self/fd").flatMap(name => {
    try {
      const file = readlinkSync(join("/proc/self/fd", name));
      return file === path || file.startsWith(path + "-") ? [file] : [];
    } catch { return []; }
  });
}

test("last retrieval close releases held statements and the WAL without relying on GC", () => {
  const dir = mkdtempSync(join(tmpdir(), "kizuki-close-"));
  const store = new NativeRetrievalDb(dir);
  const path = store.dbPath;
  try {
    store.initialize();
    store.transaction(() => {
      for (let i = 0; i < 50; i++) store.writeDoc(doc(i), { tokens: 4, overlap: 1 });
    });
    const statements = Array.from({ length: 96 }, (_, i) => store.db.query("SELECT " + i + " AS n FROM retrieval_docs LIMIT 1"));
    const pending = store.db.prepare("SELECT rowid, doc FROM retrieval_docs");
    const cursor = pending.iterate();
    try {
      expect(cursor.next().done).toBeFalsy();
      expect(existsSync(path + "-wal")).toBe(true);
      if (process.platform === "linux") expect(retrievalHandles(path).length).toBeGreaterThan(0);
      store.close();
      expect(existsSync(path + "-wal")).toBe(false);
      if (process.platform === "linux") expect(retrievalHandles(path)).toEqual([]);
      for (const statement of [...statements, pending]) expect(() => statement.get()).toThrow();
      expect(() => store.close()).not.toThrow();
    } finally {
      for (const statement of [...statements, pending]) statement.finalize();
    }
    const reopened = new NativeRetrievalDb(dir);
    try {
      reopened.initialize();
      expect(reopened.healthCounts().documents).toBe(50);
      expect(reopened.db.query("PRAGMA quick_check").get()).toEqual({ quick_check: "ok" });
    } finally { reopened.close(); }
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a second retrieval reader retains its own WAL snapshot until it closes", () => {
  const dir = mkdtempSync(join(tmpdir(), "kizuki-two-handles-"));
  const writer = new NativeRetrievalDb(dir);
  writer.initialize();
  const other = new NativeRetrievalDb(dir);
  try {
    other.initialize();
    const read = () => other.db.query("SELECT COUNT(*) AS n FROM retrieval_docs").get();
    other.db.exec("BEGIN");
    expect(read()).toEqual({ n: 0 });
    writer.transaction(() => writer.writeDoc(doc(0), { tokens: 4, overlap: 1 }));
    writer.close();
    expect(existsSync(writer.dbPath + "-wal")).toBe(true);
    expect(read()).toEqual({ n: 0 });
    other.db.exec("COMMIT");
    expect(read()).toEqual({ n: 1 });
    other.close();
    expect(existsSync(writer.dbPath + "-wal")).toBe(false);
  } finally { other.close(); writer.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a retrieval iterator abandoned early releases the read snapshot before the next commit", () => {
  const dir = mkdtempSync(join(tmpdir(), "kizuki-iter-"));
  const reader = new NativeRetrievalDb(dir);
  reader.initialize();
  const writer = new NativeRetrievalDb(dir);
  try {
    writer.initialize();
    writer.transaction(() => { for (let i = 0; i < 4; i++) writer.writeDoc(doc(i), { tokens: 4, overlap: 1 }); });
    const query = reader.db.query("SELECT doc_id FROM retrieval_docs");
    for (const _ of query.iterate()) break;
    writer.transaction(() => writer.removeByIds([doc(0).doc_id]));
    expect(reader.db.query("SELECT COUNT(*) AS n FROM retrieval_docs").get()).toEqual({ n: 3 });
  } finally { reader.close(); writer.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("first activation seeks the bounded vector keys even with a formerly tiny pending index", () => {
  const dir=mkdtempSync(join(tmpdir(),"kizuki-activation-plan-"));
  const store=new NativeRetrievalDb(dir);
  try {
    store.initialize();
    store.db.exec(`ANALYZE;
      DELETE FROM sqlite_stat1;
      INSERT INTO sqlite_stat1(tbl,idx,stat) VALUES
        ('retrieval_chunks','sqlite_autoindex_retrieval_chunks_1','1000000 1'),
        ('retrieval_chunks','sqlite_autoindex_retrieval_chunks_2','1000000 2 1'),
        ('retrieval_chunks','retrieval_chunks_pending','200 2 1'),
        ('rebuild_vectors','sqlite_autoindex_rebuild_vectors_1','1000000 1'),
        ('rebuild_vectors','rebuild_vectors_doc','1000000 2');
      ANALYZE sqlite_schema;`);
    const spy=spyOn(store.db,"query");
    let sql:string|undefined;
    try {
      store.transaction(()=>store.applyRebuildVectorsToChunks(recipe,time,true));
      sql=spy.mock.calls.map(([stmt])=>String(stmt)).find(stmt=>stmt.startsWith("UPDATE retrieval_chunks SET embedding = v.embedding"));
    } finally {spy.mockRestore();}
    expect(sql).toBeDefined();
    using plan=store.db.prepare<{detail:string},null[]>(`EXPLAIN QUERY PLAN ${sql}`);
    const steps=plan.all(...Array((sql!.match(/\?/g)??[]).length).fill(null));
    expect(steps.some(s=>s.detail.startsWith("SCAN retrieval_chunks"))).toBe(false);
    expect(steps.some(s=>s.detail.startsWith("SEARCH retrieval_chunks") && s.detail.includes("(chunk_id=?)"))).toBe(true);
    expect(steps.some(s=>s.detail.startsWith("SEARCH v "))).toBe(true);
  } finally {store.close();rmSync(dir,{recursive:true,force:true});}
});
