import { describe, expect, test, setDefaultTimeout } from "bun:test";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { openEmbeddedRetrievalPort, McpEngineSurface } from "../src/index";
import { SqlStore } from "../src/sql-store";
import { temporaryPortContext, FixtureEmbeddingPort, SYNTHETIC_DOCS, SYNTHETIC_QUERY, FIXTURE_SPACE } from "./helpers";
import type { Chunk, RetrievalDoc } from "@kizuki/core";
setDefaultTimeout(60000);
const doc = (id: string, extras: Partial<RetrievalDoc> = {}): RetrievalDoc => ({ ...SYNTHETIC_DOCS[0]!, doc_id: id, ...extras });
describe("real embedded SQL engine", () => {
  test("a cold daemon lease serves no premature reads and queued mutations commit after startup", async () => {
    const fixture = temporaryPortContext();
    let ready!: Promise<void>;
    const port = await openEmbeddedRetrievalPort(fixture.ctx, { backgroundStartup: opening => { ready = opening; } });
    try {
      expect(await port.health()).toMatchObject({ status: "unavailable" });
      await expect(port.search(SYNTHETIC_QUERY)).rejects.toMatchObject({ code: "unavailable", retryable: true });
      await expect(openEmbeddedRetrievalPort(fixture.ctx)).rejects.toMatchObject({ code: "lease_required" });
      const write = port.upsert(SYNTHETIC_DOCS);
      await ready;
      expect((await write).processed).toBe(SYNTHETIC_DOCS.length);
      expect((await port.search(SYNTHETIC_QUERY)).hits).toHaveLength(2);
    } finally { await port.close(); fixture.cleanup(); }
  });

  test("failed worker transactions roll back and a failed startup releases ownership on close", async () => {
    const fixture = temporaryPortContext();
    try {
      const store = await SqlStore.connect(fixture.ctx.data_dir, true);
      try {
        await store.initialize(fixture.ctx.data_dir);
        const rejected = await store.transaction(async tx => {
          await store.setMeta("test-key", 7, tx);
          throw new Error("cancel synthetic update");
        }).catch(error => error);
        expect(rejected).toBeInstanceOf(Error);
        expect(rejected.message).toBe("cancel synthetic update");
        expect(await store.meta("test-key")).toBeNull();
        await store.db.exec("INSERT INTO schema_migrations VALUES(99)");
      } finally { await store.close(); }
      let ready!: Promise<void>;
      const port = await openEmbeddedRetrievalPort(fixture.ctx, { backgroundStartup: opening => { ready = opening; } });
      try { expect(await ready.catch(error => error)).toMatchObject({ code: "config_invalid" }); }
      finally { await port.close(); }
      const reopened = await openEmbeddedRetrievalPort(fixture.ctx).catch(error => error);
      expect(reopened).toMatchObject({ code: "config_invalid" });
    } finally { fixture.cleanup(); }
  });

  test("erasure sees active hydration and refuses mutations queued before custody changed", async () => {
    const fixture = temporaryPortContext();
    const store = await SqlStore.connect(fixture.ctx.data_dir, true);
    const settling = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    try {
      const ready = store.initialize(fixture.ctx.data_dir, async () => { settling.resolve(); await release.promise; });
      await settling.promise;
      const mutation = store.run(() => store.setMeta("queued-key", 1));
      await Promise.resolve();
      expect(store.abortForErasure()).toBe(true);
      release.resolve();
      await ready;
      await expect(mutation).rejects.toThrow("owned_generation_changed_restart_required");
      expect(await store.meta("queued-key")).toBeNull();
    } finally { release.resolve(); await store.close(); fixture.cleanup(); }
  });

  test("native SQLite indexes exist and planner uses FTS5, title trigrams, and cached vector slab after reopen", async () => {
    const fixture = temporaryPortContext();
    const port = await openEmbeddedRetrievalPort(fixture.ctx, { embedding: new FixtureEmbeddingPort() });
    try {
      await port.upsert([doc("page:compiler", { title: "Compiler architecture", text: "Compiler recipes for testing", sensitivity: "public" })]);
    }
    finally {
      await port.close();
    }
    const store = await SqlStore.open(fixture.ctx.data_dir);
    try {
      const objects = JSON.stringify((await store.db.query("SELECT name FROM sqlite_master WHERE type IN ('table','index')")).rows);
      for (const name of [
        "retrieval_fts",
        "retrieval_title_trigrams",
        "retrieval_docs_scope",
        "retrieval_chunks_pending",
        "retrieval_chunks_space",
        "chunk_embedding_cache",
      ]) {
        expect(objects).toContain(name);
      }
      const ftsPlan = JSON.stringify((await store.db.query("EXPLAIN QUERY PLAN SELECT doc_id FROM retrieval_fts WHERE retrieval_fts MATCH 'compiler'")).rows);
      expect(ftsPlan).toContain("retrieval_fts");
      const trigramPlan = JSON.stringify((await store.db.query("EXPLAIN QUERY PLAN SELECT doc_id FROM retrieval_title_trigrams WHERE trigram = 'com'")).rows);
      expect(trigramPlan).toContain("PRIMARY KEY");
      const vecHits = await store.vector(
        { ...SYNTHETIC_QUERY, mode: "vector", text: "compiler", scope: {}, ceiling: "public" },
        new Float32Array([1, 0, 0, 0, 0, 0, 0, 0]),
        FIXTURE_SPACE,
      );
      expect(vecHits.map((row) => row.doc.doc_id)).toEqual(["page:compiler"]);
    }
    finally {
      await store.close();
      fixture.cleanup();
    }
  });

  test("legacy pgdata directory is automatically migrated away without loading PGlite", async () => {
    const fixture = temporaryPortContext();
    const pgdata = join(fixture.ctx.data_dir, "store", "pgdata");
    mkdirSync(pgdata, { recursive: true, mode: 0o700 });
    writeFileSync(join(pgdata, "PG_VERSION"), "17\n");
    const port = await openEmbeddedRetrievalPort(fixture.ctx);
    try {
      expect(existsSync(pgdata)).toBe(false);
      expect(existsSync(join(fixture.ctx.data_dir, "store", "retrieval.db"))).toBe(true);
      await port.upsert([SYNTHETIC_DOCS[0]!]);
      expect((await port.search(SYNTHETIC_QUERY)).hits.map((h) => h.doc_id)).toEqual(["page:grace"]);
    } finally {
      await port.close();
      fixture.cleanup();
    }
  });
  test("scope precedes lexical and vector windows and typo rescue stays within ceiling", async () => {
    const fixture = temporaryPortContext();
    const port = await openEmbeddedRetrievalPort(fixture.ctx, { embedding: new FixtureEmbeddingPort() });
    try {
      const hidden = Array.from({ length: 205 }, (_, i) => doc(`page:hidden-${i}`, { title: "Compiler", sensitivity: "private", subjects: ["topic:secret"] }));
      await port.upsert([...hidden, doc("page:visible", { title: "Compiler architecture", text: "Visible lexical evidence", sensitivity: "public", subjects: ["topic:visible"] })]);
      for (const mode of ["lexical", "vector", "hybrid"] as const) {
        const result = await port.search({ ...SYNTHETIC_QUERY, mode, text: "compiler", scope: { subjects: ["topic:visible"] }, ceiling: "public", limit: 1, deadline_ms: 5000 });
        expect(result.hits.map(hit => hit.doc_id)).toEqual(["page:visible"]);
      }
      const typo = await port.search({ ...SYNTHETIC_QUERY, text: "compilor", scope: {}, ceiling: "public", deadline_ms: 5000 });
      expect(typo.hits.map(hit => hit.doc_id)).toEqual(["page:visible"]);
    }
    finally {
      await port.close();
      fixture.cleanup();
    }
  });
  test("legacy JSON is never served and a failed authoritative rebuild preserves active SQL", async () => {
    const fixture = temporaryPortContext();
    const legacy = join(fixture.ctx.data_dir, "store", "docs.json");
    mkdirSync(join(fixture.ctx.data_dir, "store"), { recursive: true });
    writeFileSync(legacy, JSON.stringify([doc("page:legacy")]));
    const port = await openEmbeddedRetrievalPort(fixture.ctx);
    try {
      expect((await port.health()).status).toBe("unavailable");
      await expect(port.search(SYNTHETIC_QUERY)).rejects.toMatchObject({ code: "unavailable" });
      expect(existsSync(legacy)).toBe(true);
      await port.rebuildFromDocuments([doc("page:active")]);
      expect(existsSync(legacy)).toBe(false);
      async function* failing() { yield doc("page:replacement"); throw new Error("synthetic source unavailable"); }
      await expect(port.rebuildFromDocuments(failing())).rejects.toThrow("synthetic source unavailable");
      expect((await port.search(SYNTHETIC_QUERY)).hits.map(hit => hit.doc_id)).toEqual(["page:active"]);
      await port.rebuildFromDocuments([doc("page:active")]);
      expect((await port.search(SYNTHETIC_QUERY)).hits.map(hit => hit.doc_id)).toEqual(["page:active"]);
    }
    finally {
      await port.close();
      fixture.cleanup();
    }
  });
  test("removal during a delayed embed commits immediately and stale model output cannot resurrect a row", async () => {
    const fixture = temporaryPortContext();
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>(resolve => release = resolve);
    const started = new Promise<void>(resolve => entered = resolve);
    class Delayed extends FixtureEmbeddingPort {
      override async embedDocs(chunks: readonly Chunk[]) { entered(); await blocked; return super.embedDocs(chunks); }
    }
    const port = await openEmbeddedRetrievalPort(fixture.ctx, { embedding: new Delayed() });
    try {
      const write = port.upsert([doc("page:remove")]);
      await started;
      expect((await port.search(SYNTHETIC_QUERY)).hits).toHaveLength(1);
      await port.remove(["page:remove"]);
      release();
      await write;
      expect((await port.verifyAbsent(["page:remove"])).found).toEqual([]);
      expect((await port.neighbors({ entity_id: "person:grace" }, { hops: 2, limit: 10, ceiling: "private" })).edges).toEqual([]);
    }
    finally {
      release();
      await port.close();
      fixture.cleanup();
    }
  });
  test("same ID with changed embedding dimensions fails closed and keeps lexical usable", async () => {
    const fixture = temporaryPortContext();
    let port = await openEmbeddedRetrievalPort(fixture.ctx, { embedding: new FixtureEmbeddingPort() });
    try {
      await port.upsert([doc("page:space")]);
      await port.close();
      port = await openEmbeddedRetrievalPort(fixture.ctx, { embedding: new FixtureEmbeddingPort({ ...FIXTURE_SPACE, dims: 9 }) });
      expect((await port.search({ ...SYNTHETIC_QUERY, mode: "hybrid" })).degraded).toContain("embedding-space-mismatch");
      await expect(port.search({ ...SYNTHETIC_QUERY, mode: "vector" })).rejects.toMatchObject({ code: "space_mismatch" });
      expect((await port.search(SYNTHETIC_QUERY)).hits).toHaveLength(1);
    }
    finally {
      await port.close();
      fixture.cleanup();
    }
  });
  test("concurrent surface opens share one pending database open", async () => {
    const fixture = temporaryPortContext();
    const surface = new McpEngineSurface();
    try {
      const [a, b] = await Promise.all([surface.open(fixture.ctx), surface.open(fixture.ctx)]);
      expect(a).toBe(b);
      expect(surface.engineOpens).toBe(1);
    }
    finally {
      await surface.close();
      fixture.cleanup();
    }
  });
});

test("schema v1 migrates to nullable update dates without losing documents; unknown dates queue last", async () => {
  const fixture = temporaryPortContext();
  try {
    const first = await openEmbeddedRetrievalPort(fixture.ctx);
    await first.upsert([doc("page:known", { updated_at: "2026-01-01T00:00:00Z" })]);
    await first.close();
    const v1 = await SqlStore.open(fixture.ctx.data_dir);
    await v1.db.exec("DELETE FROM schema_migrations WHERE version IN (2, 3)");
    await v1.close();
    const reopened = await openEmbeddedRetrievalPort(fixture.ctx);
    await reopened.upsert([doc("page:unknown", { updated_at: null })]);
    await reopened.close();
    const migrated = await SqlStore.open(fixture.ctx.data_dir);
    try {
      expect((await migrated.db.query("SELECT version FROM schema_migrations ORDER BY version")).rows).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }]);
      expect((await migrated.db.query("SELECT updated_at FROM retrieval_docs WHERE doc_id='page:unknown'")).rows).toEqual([{ updated_at: null }]);
      expect((await migrated.pending(1))[0]?.doc_id).toBe("page:known");
      expect((await migrated.db.query("SELECT count(*) AS n FROM retrieval_docs")).rows).toEqual([{ n: 2 }]);
    } finally { await migrated.close(); }
  } finally { fixture.cleanup(); }
});
