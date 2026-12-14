import { expect, setDefaultTimeout, test } from "bun:test";
import { PortError } from "@kizuki/core";
import { openEmbeddedRetrievalPort } from "../src/index";
import { SqlStore } from "../src/sql-store";
import { FIXTURE_SPACE, FixtureEmbeddingPort, SYNTHETIC_DOCS, temporaryPortContext } from "./helpers";

setDefaultTimeout(60_000);

async function counts(observer: SqlStore) {
  const { rows } = await observer.db.query<{ cached: number; staged: number }>(
    "SELECT (SELECT count(*) FROM chunk_embedding_cache) AS cached, (SELECT count(*) FROM rebuild_vectors) AS staged",
  );
  return rows[0]!;
}

for (const worker of [false, true]) {
  test(`authoritative publication retires undo only on commit with ${worker ? "worker" : "direct"} storage`, async () => {
    const f = temporaryPortContext();
    const embedding = Object.assign(new FixtureEmbeddingPort(FIXTURE_SPACE), { countTokens: Buffer.byteLength });
    const first = { ...SYNTHETIC_DOCS[0]!, text: "one" };
    const edit = { ...first, text: "two" };
    const sibling = { ...first, doc_id: "page:sibling", text: "safe", provenance: ["event:sibling"] };
    const open = async () => {
      let ready: Promise<void> | undefined;
      const port = await openEmbeddedRetrievalPort(f.ctx, {
        embedding, ...(worker ? { backgroundStartup: (p: Promise<void>) => { ready = p; } } : {}),
      });
      await ready;
      return port;
    };
    const cancelAtCommit = () => {
      const controller = new AbortController();
      let checks = 0;
      return { signal: controller.signal, assertCurrent() { if (++checks === 2) controller.abort(); } };
    };
    let port = await open();
    const observer = await SqlStore.open(f.ctx.data_dir);
    try {
      await port.rebuildFromDocuments([first, sibling]);
      // Previous releases duplicated every active vector, including untouched siblings.
      await observer.db.query(`INSERT INTO chunk_embedding_cache(space,content_hash,dims,embedding,created_at)
        SELECT space,content_hash,dims,embedding,embedded_at FROM retrieval_chunks`);
      await port.upsert([edit]);
      expect(await port.rebuildFromDocuments([edit, sibling], cancelAtCommit()).catch(error => error)).toMatchObject({ name: "AbortError" });
      expect(await counts(observer)).toEqual({ cached: 2, staged: 0 });
      const calls = embedding.calls;
      await port.upsert([first]);
      await port.upsert([edit]);
      expect(embedding.calls).toBe(calls);
      await port.close();
      port = await open();
      await port.rebuildFromDocuments([edit, sibling]);
      expect(await counts(observer)).toEqual({ cached: 1, staged: 0 });
      await port.rebuildFromDocuments([edit, sibling]);
      expect(embedding.calls).toBe(calls);
      await port.upsert([first]);
      expect(embedding.calls).toBe(calls + 1);
      const revised = { ...first, subjects: ["person:synthetic"] };
      await port.rebuildFromDocuments([revised, sibling]);
      expect(await counts(observer)).toEqual({ cached: 1, staged: 0 });
      await port.upsert([edit]);
      expect(await port.rebuildFromDocuments([first, sibling], cancelAtCommit()).catch(error => error)).toMatchObject({ name: "AbortError" });
      expect(await counts(observer)).toEqual({ cached: 2, staged: 1 });
      await port.rebuildFromDocuments([first, sibling]);
      expect(embedding.calls).toBe(calls + 2);
      expect(await counts(observer)).toEqual({ cached: 1, staged: 0 });
      await port.upsert([edit]);
      await port.removeByProvenance(["acme-note", "sibling"]);
      expect(await counts(observer)).toEqual({ cached: 0, staged: 0 });
    } finally { await observer.close(); await port.close(); f.cleanup(); }
  }, 30_000);
}

test("long edit histories retain a bounded window including the preceding multi-document edit", async () => {
  const f = temporaryPortContext();
  const embedding = new FixtureEmbeddingPort({ ...FIXTURE_SPACE, chunk: { tokens: 1, overlap: 0 } });
  const port = await openEmbeddedRetrievalPort(f.ctx, { embedding, embedding_batch_size: 32 });
  const observer = await SqlStore.open(f.ctx.data_dir);
  const batch = (revision: number, length = 128) => ["a", "b"].map(id => ({
    ...SYNTHETIC_DOCS[0]!, doc_id: `page:${id}`, text: Array.from({ length }, (_, i) => `${id}${revision}x${i}`).join(" "),
  }));
  try {
    for (let i = 0; i <= 8; i++) await port.upsert(batch(i, 16));
    expect((await counts(observer)).cached).toBe(256);
    await port.upsert(batch(9, 16));
    expect((await counts(observer)).cached).toBe(160);
    await port.rebuildFromDocuments(batch(0));
    for (let i = 1; i <= 4; i++) await port.upsert(batch(i));
    expect((await counts(observer)).cached).toBeLessThanOrEqual(512);
    const calls = embedding.calls;
    await port.upsert(batch(3));
    expect(embedding.calls).toBe(calls);
    await port.rebuildFromDocuments(batch(3));
    expect(await counts(observer)).toEqual({ cached: 0, staged: 0 });
  } finally { await observer.close(); await port.close(); f.cleanup(); }
}, 30_000);

test("an older writer's checkpoint reopens legacy cleanup after a rollback edit", async () => {
  const f = temporaryPortContext();
  const open = () => openEmbeddedRetrievalPort(f.ctx, { embedding: new FixtureEmbeddingPort() });
  const first = { ...SYNTHETIC_DOCS[0]!, text: "one" };
  const last = { ...first, text: "two" };
  const port = await open();
  try {
    try {
      await port.rebuildFromDocuments([first]);
      await port.upsert([last]);
    } finally { await port.close(); }
    const raw = await SqlStore.open(f.ctx.data_dir);
    try {
      // The old writer stored both the checkpoint vector and previous revisions by bare hash.
      await raw.db.exec(`DELETE FROM chunk_embedding_cache;
        INSERT INTO chunk_embedding_cache(space,content_hash,dims,embedding,created_at)
          SELECT space,content_hash,dims,embedding,embedded_at FROM retrieval_chunks
          UNION ALL SELECT space,lower(hex(zeroblob(32))),dims,embedding,embedded_at FROM retrieval_chunks`);
      expect((await counts(raw)).cached).toBe(2);
    } finally { await raw.close(); }
    const next = await open();
    try { await next.rebuildFromDocuments([last]); } finally { await next.close(); }
    const check = await SqlStore.open(f.ctx.data_dir);
    try { expect((await counts(check)).cached).toBe(1); } finally { await check.close(); }
  } finally { f.cleanup(); }
}, 30_000);


for (const worker of [false, true]) {
  const mode = worker ? "worker" : "direct";
  const open = async (f: ReturnType<typeof temporaryPortContext>, embedding = new FixtureEmbeddingPort()) => {
    let ready: Promise<void> | undefined;
    const port = await openEmbeddedRetrievalPort(f.ctx, {
      embedding, ...(worker ? { backgroundStartup: (p: Promise<void>) => { ready = p; } } : {}),
    });
    await ready;
    return port;
  };
  const doc = (text: string) => ({...SYNTHETIC_DOCS[0]!, text});

  test(mode + " publication cleans foreign and bare orphans even without a saved checkpoint", async () => {
    const f = temporaryPortContext();
    try {
      const first = await open(f);
      try { await first.rebuildFromDocuments([doc("c")]); } finally { await first.close(); }
      // A rollback writer can complete a zero-embedding rebuild, removing
      // the checkpoint but retaining obsolete vectors from prior writes.
      const raw = await SqlStore.open(f.ctx.data_dir);
      const inject = () => raw.db.query(`INSERT INTO chunk_embedding_cache(space,content_hash,dims,embedding,created_at)
        SELECT space, lower(hex(zeroblob(32))), dims, embedding, embedded_at FROM retrieval_chunks
        UNION ALL SELECT 'old', 'u0:old', dims, embedding, embedded_at FROM retrieval_chunks`);
      try {
        await inject();
        expect(await raw.meta("checkpoint")).toBeNull();
        const restored = await open(f);
        try {
          for (let i=0; i<2; ++i) {
            if (i) await inject();
            expect((await counts(raw)).cached).toBe(2);
            await restored.rebuildFromDocuments([doc("c")]);
            expect((await counts(raw)).cached).toBe(0);
          }
        } finally { await restored.close(); }
      } finally { await raw.close(); }
    } finally { f.cleanup(); }
  });

  for (const kind of ["bare","displaced"]) {
    test(mode + " rejects " + kind + " cache rows from an older recipe with the same id and width", async () => {
      const f = temporaryPortContext();
      try {
        const first = await open(f);
        try {
          await first.rebuildFromDocuments([doc("old")]);
          await first.upsert([doc("new")]);
        } finally { await first.close(); }
        const raw = await SqlStore.open(f.ctx.data_dir);
        const recipe = { ...FIXTURE_SPACE, prompt_doc: "changed {title} {text}" };
        try {
          // Model a completed reset and rebind by the previous writer. Its
          // retained cache may be bare or displaced by a previous session.
          if (kind === "bare") await raw.db.query("UPDATE chunk_embedding_cache SET content_hash=substr(content_hash,-64)");
          await raw.setMeta("space",recipe);
          expect((await counts(raw)).cached).toBe(1);
        } finally { await raw.close(); }
        const nextModel = new FixtureEmbeddingPort(recipe);
        const restored = await open(f,nextModel);
        try {
          await restored.rebuildFromDocuments([doc("old")]);
          expect(nextModel.calls).toBe(1);
        } finally { await restored.close(); }
      } finally { f.cleanup(); }
    });
  }

  test(mode + " recutting a partially retained document cannot leave optimistic progress", async () => {
    const f = temporaryPortContext();
    const recipe = { ...FIXTURE_SPACE, chunk:{tokens:2,overlap:0} };
    try {
      let state = "normal";
      const model = () => Object.assign(new FixtureEmbeddingPort(recipe), {
        countTokens(text: string) { return state === "normal" || state === "recut" ? text.length : text.length * 2; },
      });
      const embedding = model();
      const embed = embedding.embedDocs.bind(embedding);
      embedding.embedDocs = async chunks => {
        if (state === "recut") {
          state = "refuse";
          throw new PortError("budget_exhausted","retry",false);
        }
        if (state === "refuse") throw new PortError("unavailable","interrupted",true);
        return embed(chunks);
      };
      const first = await open(f,embedding);
      try {
        await first.upsert([doc("abcd")]);
        expect(first.embedCheckpoint()?.chunk_index).toBe(2);
        state = "recut";
        expect(await first.upsert([doc("abef")]).catch((e:PortError)=>e.code)).toBe("unavailable");
        expect(first.embedCheckpoint()).toBeNull();
      } finally { await first.close(); }
      const next = model();
      const restored = await open(f,next);
      try {
        expect(restored.embedCheckpoint()).toBeNull();
        expect((await restored.embedPending()).remaining).toBe(0);
        expect(next.calls).toBe(4);
        expect(restored.embedCheckpoint()?.chunk_index).toBe(4);
      } finally { await restored.close(); }
    } finally { f.cleanup(); }
  });

  test(mode + " verifies a saved checkpoint before returning progress on reopen", async () => {
    const f = temporaryPortContext();
    const recipe = { ...FIXTURE_SPACE, chunk:{tokens:1,overlap:0} };
    try {
      const first = await open(f, new FixtureEmbeddingPort(recipe));
      try { await first.upsert([doc("first second")]); } finally { await first.close(); }
      const raw = await SqlStore.open(f.ctx.data_dir);
      try {
        await raw.db.query("UPDATE retrieval_chunks SET embedding=NULL, dims=NULL, embedded_at=NULL WHERE chunk_index=0");
        expect(await raw.meta("checkpoint")).toMatchObject({ chunk_index:2 });
      } finally { await raw.close(); }
      const next = new FixtureEmbeddingPort(recipe);
      const restored = await open(f,next);
      try {
        expect(restored.embedCheckpoint()).toBeNull();
        expect((await restored.embedPending()).remaining).toBe(0);
        expect(next.calls).toBe(1);
        expect(restored.embedCheckpoint()?.chunk_index).toBe(2);
      } finally { await restored.close(); }
    } finally { f.cleanup(); }
  });
}
