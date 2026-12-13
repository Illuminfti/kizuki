import { expect, setDefaultTimeout, test } from "bun:test";
import { PortError } from "@kizuki/core";
import { openEmbeddedRetrievalPort } from "../src/index";
import { SqlStore } from "../src/sql-store";
import { FixtureEmbeddingPort, FIXTURE_SPACE, SYNTHETIC_DOCS, SYNTHETIC_QUERY, temporaryPortContext } from "./helpers";
setDefaultTimeout(60_000);
const docs = Array.from({ length: 10 }, (_, i) => ({ ...SYNTHETIC_DOCS[0]!, doc_id: `page:resume-${i}`, title: `Grace ${i}`, text: `Grace synthetic resume record ${i}.`, provenance: [`event:resume-${i}`] }));
async function stage(f: ReturnType<typeof temporaryPortContext>) {
  const embedding = new FixtureEmbeddingPort();
  const port = await openEmbeddedRetrievalPort(f.ctx, { embedding });
  await port.rebuildFromDocuments([SYNTHETIC_DOCS[1]!]);
  embedding.failAfter = embedding.calls + 8;
  await expect(port.rebuildFromDocuments(docs)).rejects.toThrow("embedder killed");
  expect((await port.search(SYNTHETIC_QUERY)).hits.map(hit => hit.doc_id)).toEqual(["claim:grace-email"]);
  await port.close();
}
async function counts(f: ReturnType<typeof temporaryPortContext>) {
  const store = await SqlStore.open(f.ctx.data_dir);
  try { return (await store.db.query<{docs: number; vectors: number}>("SELECT (SELECT count(*) FROM rebuild_docs) AS docs, (SELECT count(*) FROM rebuild_vectors) AS vectors")).rows[0]!; }
  finally { await store.close(); }
}
test("interrupted work resumes after reopen and activates only a complete generation", async () => {
  const f = temporaryPortContext();
  try {
    await stage(f);
    expect(await counts(f)).toEqual({ docs: 10, vectors: 8 });
    const embedding = new FixtureEmbeddingPort();
    const reopened = await openEmbeddedRetrievalPort(f.ctx, { embedding });
    try {
      await reopened.rebuildFromDocuments([...docs].reverse());
      expect(embedding.calls).toBe(2);
      expect((await reopened.search({ ...SYNTHETIC_QUERY, mode: "vector" })).hits).toHaveLength(10);
      expect((await reopened.verifyAbsent(["claim:grace-email"])).found).toEqual([]);
    } finally { await reopened.close(); }
    expect(await counts(f)).toEqual({ docs: 0, vectors: 0 });
  } finally { f.cleanup(); }
});
for (const change of ["text", "provenance", "space", "chunking", "policy"] as const) {
  test(`changed ${change} invalidates every staged vector before reuse`, async () => {
    const f = temporaryPortContext();
    try {
      await stage(f);
      const embedding = new FixtureEmbeddingPort(change === "space" ? { ...FIXTURE_SPACE, id: "fixture:next@8" } : FIXTURE_SPACE);
      const reopened = await openEmbeddedRetrievalPort(f.ctx, { embedding, ...(change === "chunking" ? { chunk_tokens: 9 } : {}) });
      try {
        const changed = docs.map((doc, i) => i !== 0 ? doc : { ...doc,
          ...(change === "text" ? { text: "Grace changed current record." } : {}),
          ...(change === "provenance" ? { provenance: ["event:replacement"] } : {}) });
        await reopened.rebuildFromDocuments(changed, change === "policy" ? { snapshot_id: "new-authorized-policy-epoch" } : {});
        expect(embedding.calls).toBe(10);
      } finally { await reopened.close(); }
    } finally { f.cleanup(); }
  });
}
for (const byProvenance of [false, true]) {
  test(`erasure includes private staging (${byProvenance ? "provenance" : "document"})`, async () => {
    const f = temporaryPortContext();
    try {
      await stage(f);
      const reopened = await openEmbeddedRetrievalPort(f.ctx, { embedding: new FixtureEmbeddingPort() });
      try {
        const ids = [byProvenance ? "resume-0" : "page:resume-0"];
        expect((await (byProvenance ? reopened.verifyProvenanceAbsent(ids) : reopened.verifyAbsent(ids))).found).toEqual(ids);
        await (byProvenance ? reopened.removeByProvenance(ids) : reopened.remove(ids));
        expect((await (byProvenance ? reopened.verifyProvenanceAbsent(ids) : reopened.verifyAbsent(ids))).found).toEqual([]);
      } finally { await reopened.close(); }
      expect(await counts(f)).toEqual({ docs: 9, vectors: 7 });
      const again = await openEmbeddedRetrievalPort(f.ctx, { embedding: new FixtureEmbeddingPort() });
      await again.eraseOwnedGeneration();
      expect(await counts(f)).toEqual({ docs: 0, vectors: 0 });
    } finally { f.cleanup(); }
  });
}
test("final authority rejection rolls activation back and cancellation resumes only completed batches", async () => {
  const f = temporaryPortContext();
  const embedding = new FixtureEmbeddingPort();
  const port = await openEmbeddedRetrievalPort(f.ctx, { embedding });
  try {
    await port.rebuildFromDocuments([SYNTHETIC_DOCS[1]!]);
    let checks = 0;
    await expect(port.rebuildFromDocuments(docs, { assertCurrent: () => {
      if (++checks === 2) throw new PortError("unavailable", "synthetic authority changed", true);
    } })).rejects.toThrow("synthetic authority changed");
    expect(checks).toBe(2);
    expect((await port.search(SYNTHETIC_QUERY)).hits.map(hit => hit.doc_id)).toEqual(["claim:grace-email"]);
    await port.remove(docs.map(doc => doc.doc_id));
    const stop = new AbortController();
    const original = embedding.embedDocs.bind(embedding);
    let batches = 0;
    embedding.embedDocs = async chunks => {
      if (++batches === 2) { stop.abort(); return new Promise(() => {}); }
      return original(chunks);
    };
    await expect(port.rebuildFromDocuments(docs, { signal: stop.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect((await port.search(SYNTHETIC_QUERY)).hits.map(hit => hit.doc_id)).toEqual(["claim:grace-email"]);
    const before = embedding.calls;
    embedding.embedDocs = original;
    await port.rebuildFromDocuments(docs);
    expect(embedding.calls - before).toBe(8);
  } finally { await port.close(); f.cleanup(); }
});

for (const worker of [false, true]) {
  test(`fresh activation rolls every vector batch back together (worker=${worker})`, async () => {
    const f = temporaryPortContext();
    const item = { ...docs[0]!, text: Array(1_031).fill("Grace").join(" ") };
    let ready: Promise<void> | undefined;
    const settings = { chunk_tokens: 1, chunk_overlap: 0,
      ...(worker ? { backgroundStartup: (p: Promise<void>) => { ready = p; } } : {}) };
    try {
      const first = await openEmbeddedRetrievalPort(f.ctx, { embedding: new FixtureEmbeddingPort(), ...settings });
      try {
        await ready;
        const { store } = first as unknown as { store: SqlStore };
        // Abort only after at least one vector was copied and before the
        // last one is active. The private checkpoint must remain complete.
        await store.db.exec(`CREATE TEMP TRIGGER interrupt_activation AFTER DELETE ON main.rebuild_vectors
          WHEN EXISTS (SELECT 1 FROM retrieval_chunks WHERE embedding IS NULL)
           AND EXISTS (SELECT 1 FROM retrieval_chunks WHERE embedding IS NOT NULL)
          BEGIN SELECT RAISE(ABORT, 'synthetic activation interruption'); END`);
        const rejection = await first.rebuildFromDocuments([item]).catch((error: unknown) => error);
        expect(rejection).toMatchObject({ code: "unavailable" });
        expect((await first.search(SYNTHETIC_QUERY)).hits).toHaveLength(0);
        expect((await first.verifyProvenanceAbsent(["resume-0"])).found).toEqual(["resume-0"]);
      } finally { await first.close(); }
      expect(await counts(f)).toEqual({ docs: 1, vectors: 1_031 });

      const embedding = new FixtureEmbeddingPort();
      const retry = await openEmbeddedRetrievalPort(f.ctx, { embedding, ...settings });
      try {
        await ready;
        const { store } = retry as unknown as { store: SqlStore };
        await store.db.exec(`CREATE TEMP TRIGGER skip_one BEFORE UPDATE OF embedding ON main.retrieval_chunks
          WHEN NEW.chunk_index = 501 BEGIN SELECT RAISE(IGNORE); END`);
        const incomplete = await retry.rebuildFromDocuments([item]).catch((error: unknown) => error);
        expect(incomplete).toMatchObject({ code: "unavailable", retryable: true, message: "rebuild staging is incomplete" });
        await store.db.exec("DROP TRIGGER skip_one");
        let checks = 0;
        const revoked = await retry.rebuildFromDocuments([item], { assertCurrent() {
          if (++checks === 2) throw new PortError("unavailable", "synthetic authority changed", true);
        } }).catch((error: unknown) => error);
        expect(revoked).toMatchObject({ code: "unavailable", retryable: true });
        expect((await retry.search(SYNTHETIC_QUERY)).hits).toHaveLength(0);
        await retry.rebuildFromDocuments([item]);
        expect(embedding.calls).toBe(0);
        expect((await retry.search({ ...SYNTHETIC_QUERY, mode: "vector" })).hits).toHaveLength(1);
        await retry.removeByProvenance(["resume-0"]);
        expect((await retry.verifyProvenanceAbsent(["resume-0"])).found).toEqual([]);
        expect((await retry.verifyAbsent(["page:resume-0"])).found).toEqual([]);
      } finally { await retry.close(); }
      expect(await counts(f)).toEqual({ docs: 0, vectors: 0 });
    } finally { f.cleanup(); }
  });
}

for (const change of ["prompt", "extension", "renamed", "nested", "order"] as const) {
  test(`rebuild checks the complete embedding recipe after a provider call (${change})`, async () => {
    const f = temporaryPortContext();
    const nested = { revision: 1 };
    const settings = { ...FIXTURE_SPACE, extension: change === "nested" ? nested : "initial" };
    const embedding = new FixtureEmbeddingPort(settings);
    const generate = embedding.embedDocs.bind(embedding);
    embedding.embedDocs = async chunks => {
      const vectors = await generate(chunks);
      switch (change) {
        case "prompt": settings.prompt_doc = "changed prompt"; break;
        case "extension": settings.extension = "revised"; break;
        case "renamed":
          Reflect.deleteProperty(settings, "extension");
          Object.assign(settings, { renamed: "initial" });
          break;
        case "nested": nested.revision++; break;
        case "order":
          Reflect.deleteProperty(settings, "id");
          settings.id = FIXTURE_SPACE.id;
          break;
      }
      return vectors;
    };
    const writer = await openEmbeddedRetrievalPort(f.ctx, { embedding });
    try {
      const result = await writer.rebuildFromDocuments([docs[0]!]).catch((error: unknown) => error);
      if (change === "order") {
        expect(result).toBeUndefined();
        expect((await writer.search(SYNTHETIC_QUERY)).hits).toHaveLength(1);
      } else {
        expect(result).toMatchObject({ code: "space_mismatch" });
        expect((await writer.search(SYNTHETIC_QUERY)).hits).toHaveLength(0);
        const { store } = writer as unknown as { store: SqlStore };
        expect((await store.db.query("SELECT count(*) AS n FROM rebuild_vectors")).rows[0]).toEqual({ n: 0 });
      }
    } finally { await writer.close(); f.cleanup(); }
  });
}
