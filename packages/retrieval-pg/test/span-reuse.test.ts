import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { PortError, type EmbeddingSpace, type RetrievalDoc } from "@kizuki/core";
import { openEmbeddedRetrievalPort } from "../src/index";
import { SqlStore } from "../src/sql-store";
import { FIXTURE_SPACE, FixtureEmbeddingPort, SYNTHETIC_DOCS, SYNTHETIC_QUERY, temporaryPortContext } from "./helpers";

setDefaultTimeout(60_000);

const recipe = { ...FIXTURE_SPACE, chunk: { tokens: 1, overlap: 0 } };

function longDoc(length: number, edits: number[] = []): RetrievalDoc {
  return {
    ...SYNTHETIC_DOCS[0]!, title: "Synthetic spans", doc_id: "page:spans",
    provenance: ["event:fixture-span-1"], subjects: ["person:grace"],
    text: Array.from({ length }, (_, i) => (edits.includes(i) ? "edited" : "token") + i).join(" "),
  };
}

async function state(dir: string) {
  const store = await SqlStore.open(dir);
  try {
    const { rows } = await store.db.query<{
      chunk_id: string; revision: string; content_hash: string; body: string; bytes: string;
    }>("SELECT chunk_id, revision, content_hash, body, hex(embedding) AS bytes FROM retrieval_chunks ORDER BY chunk_index");
    const count = async (table: string) => (await store.db.query<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]!.n;
    return { rows, cache: await count("chunk_embedding_cache"), staged: await count("rebuild_vectors") };
  } finally { await store.close(); }
}

for (const mode of ["rebuild", "upsert"] as const) {
  test(`${mode} keeps 499 exact revisions, replaces one, and removes stale tails across restarts`, async () => {
    const f = temporaryPortContext();
    try {
      const embedding = new FixtureEmbeddingPort(recipe);
      const old = longDoc(500);
      const edited = longDoc(500, [248]);
      const first = await openEmbeddedRetrievalPort(f.ctx, { embedding });
      try { await first.rebuildFromDocuments([old]); } finally { await first.close(); }
      expect(embedding.calls).toBe(500);
      const before = await state(f.ctx.data_dir);
      expect(before.rows.length).toBe(500);
      expect(before.cache).toBe(0);
      const change = async (doc: RetrievalDoc) => {
        let ready: Promise<void> | undefined;
        const port = await openEmbeddedRetrievalPort(f.ctx, {
          embedding, ...(mode === "rebuild" ? { backgroundStartup: (p: Promise<void>) => { ready = p; } } : {}),
        });
        try {
          await ready;
          embedding.calls = 0;
          if (mode === "upsert") await port.upsert([doc]);
          else await port.rebuildFromDocuments([doc]);
          expect((await port.health()).status).toBe("ready");
          const hits = (await port.search({ ...SYNTHETIC_QUERY, text: "edited248", mode: "lexical" })).hits;
          expect(hits.length).toBe(doc.text.includes("edited248") ? 1 : 0);
        } finally { await port.close(); }
      };
      await change(edited);
      expect(embedding.calls).toBe(1);
      const after = await state(f.ctx.data_dir);
      expect(after.staged).toBe(0);
      expect(after.cache).toBe(mode === "upsert" ? 1 : 0);
      expect(after.rows).toHaveLength(500);
      expect(after.rows[248]!.revision).not.toEqual(before.rows[248]!.revision);
      for (const [i, row] of after.rows.entries()) if (i !== 248) expect(row).toEqual(before.rows[i]!);
      if (mode === "upsert") {
        await change(old);
        expect(embedding.calls).toBe(0);
        const undone = await state(f.ctx.data_dir);
        expect(undone.rows[248]!.bytes).toBe(before.rows[248]!.bytes);
        expect(undone.cache).toBe(1);
      }
      await change(longDoc(23));
      expect(embedding.calls).toBe(0);
      expect((await state(f.ctx.data_dir)).rows).toEqual(before.rows.slice(0, 23));
      const erase = await openEmbeddedRetrievalPort(f.ctx, { embedding });
      try {
        await erase.removeByProvenance(["fixture-span-1"]);
        expect((await erase.verifyProvenanceAbsent(["fixture-span-1"])).found).toEqual([]);
      } finally { await erase.close(); }
      expect(await state(f.ctx.data_dir)).toEqual({ rows: [], staged: 0, cache: 0 });
    } finally { f.cleanup(); }
  });
}

test("duplicate chunks share a model call within one batch and across documents, then separate on title edits", async () => {
  const f = temporaryPortContext();
  const embedding = new FixtureEmbeddingPort(recipe);
  const first = { ...longDoc(1), text: Array(12).fill("boilerplate").join(" ") };
  const sibling = { ...first, doc_id: "page:second", provenance: ["event:fixture-span-2"] };
  const port = await openEmbeddedRetrievalPort(f.ctx, { embedding, embedding_batch_size: 32 });
  try {
    await port.upsert([first, sibling]);
    expect(embedding.calls).toBe(1);
    await port.removeByProvenance(["fixture-span-1"]);
    expect((await port.verifyAbsent([first.doc_id, sibling.doc_id])).found).toEqual([sibling.doc_id]);
    await port.upsert([first]);
    expect(embedding.calls).toBe(1);
    await port.upsert([{ ...first, title: "Entered separately" }]);
    expect(embedding.calls).toBe(2);
    expect((await port.health()).status).toBe("ready");
  } finally { await port.close(); f.cleanup(); }
});

test("interrupted sparse span staging keeps the old generation, resumes completed work, and rechecks every damaged row", async () => {
  const f = temporaryPortContext();
  const embedding = new FixtureEmbeddingPort(recipe);
  const open = () => openEmbeddedRetrievalPort(f.ctx, { embedding, embedding_batch_size: 2 });
  const doc = longDoc(32);
  const edited = longDoc(32, [1, 16, 29]);
  try {
    const first = await open();
    try { await first.rebuildFromDocuments([doc]); } finally { await first.close(); }
    const before = await state(f.ctx.data_dir);
    const interrupted = await open();
    try {
      embedding.calls = 0;
      embedding.failAfter = 2;
      await expect(interrupted.rebuildFromDocuments([edited])).rejects.toThrow("embedder killed");
    } finally { await interrupted.close(); }
    const failed = await state(f.ctx.data_dir);
    expect(failed.rows).toEqual(before.rows);
    expect(failed.staged).toBe(2);
    embedding.failAfter = null;
    embedding.calls = 0;
    const resumed = await open();
    try {
      let checks = 0;
      await expect(resumed.rebuildFromDocuments([edited], { assertCurrent: () => {
        if (++checks === 2) throw new DOMException("abort publish", "AbortError");
      } })).rejects.toThrow("abort publish");
      expect(embedding.calls).toBe(1);
    } finally { await resumed.close(); }
    expect(await state(f.ctx.data_dir)).toEqual({ ...before, staged: 3 });
    const retry = await open();
    try {
      embedding.calls = 0;
      await retry.rebuildFromDocuments([edited]);
      expect(embedding.calls).toBe(0);
    } finally { await retry.close(); }
    const stable = await state(f.ctx.data_dir);
    expect(stable.rows.filter((row, i) => row.revision !== before.rows[i]!.revision)).toHaveLength(3);
    const raw = await SqlStore.open(f.ctx.data_dir);
    try {
      await raw.db.query("UPDATE retrieval_chunks SET embedding=zeroblob(4) WHERE chunk_index=3");
      await raw.db.query("UPDATE retrieval_chunks SET content_hash='forged' WHERE chunk_index=4");
      await raw.db.query("UPDATE retrieval_chunks SET body='different' WHERE chunk_index=5");
      await raw.db.query("UPDATE retrieval_chunks SET space='other' WHERE chunk_index=6");
      await raw.db.query("UPDATE retrieval_chunks SET embedding=? WHERE chunk_index = 7", [
        new Uint8Array(new Float32Array(recipe.dims).fill(Number.NaN).buffer),
      ]);
      await raw.db.query("UPDATE retrieval_chunks SET embedding=? WHERE chunk_index = 8", [
        new Uint8Array(new Float32Array(recipe.dims).fill(Number.POSITIVE_INFINITY).buffer),
      ]);
    } finally { await raw.close(); }
    const repaired = await open();
    try {
      await repaired.rebuildFromDocuments([edited]);
      expect(embedding.calls).toBe(6);
    } finally { await repaired.close(); }
    const clean = await state(f.ctx.data_dir);
    expect(clean.rows.map(({ revision, ...rest }) => rest)).toEqual(stable.rows.map(({ revision, ...rest }) => rest));
    expect(clean.rows.filter((row, i) => row.revision !== stable.rows[i]!.revision)).toHaveLength(6);
  } finally { f.cleanup(); }
});

test("owner recipe changes force a full rebuild even if model, provider or tokenizer reuses the space ID", async () => {
  const f = temporaryPortContext();
  try {
    const doc = longDoc(31);
    const recipes: EmbeddingSpace[] = [
      recipe, { ...recipe, prompt_doc: "different" }, { ...recipe, model: "another" },
      { ...recipe, tokenizer_id: "new" }, { ...recipe, provider: "different" },
    ];
    for (const space of recipes) {
      const embedding = new FixtureEmbeddingPort(space);
      const port = await openEmbeddedRetrievalPort(f.ctx, { embedding });
      try {
        await port.rebuildFromDocuments([doc]);
        expect(embedding.calls).toBe(31);
        await port.rebuildLayer("vector");
        expect(embedding.calls).toBe(62);
      } finally { await port.close(); }
    }
  } finally { f.cleanup(); }
});

for (const transient of [true, false]) {
  test(`a ${transient ? "transient" : "persistent"} budget refusal leaves unaffected spans intact`, async () => {
    const f = temporaryPortContext();
    const embedding = new FixtureEmbeddingPort(recipe);
    try {
      const first = await openEmbeddedRetrievalPort(f.ctx, { embedding });
      try { await first.rebuildFromDocuments([longDoc(500)]); } finally { await first.close(); }
      const before = await state(f.ctx.data_dir);
      const next = await openEmbeddedRetrievalPort(f.ctx, { embedding });
      const base = embedding.embedDocs.bind(embedding);
      let refusals = 0;
      embedding.calls = 0;
      embedding.embedDocs = async chunks => {
        if (!transient || refusals === 0) {
          refusals++;
          throw new PortError("budget_exhausted", "retry the edit", false);
        }
        return base(chunks);
      };
      try {
        const response = next.upsert([longDoc(500, [248])]);
        if (transient) await response;
        else await expect(response).rejects.toMatchObject({ code: "budget_exhausted" });
      } finally { await next.close(); }
      expect(embedding.calls).toBe(transient ? 1 : 0);
      expect(refusals).toBe(transient ? 1 : 2);
      const after = await state(f.ctx.data_dir);
      expect(after.rows).toHaveLength(500);
      expect(after.rows.filter(row => row.bytes === "")).toHaveLength(transient ? 0 : 1);
      expect(after.rows.filter((row, i) => row.revision !== before.rows[i]!.revision)).toHaveLength(1);
    } finally { f.cleanup(); }
  });
}

test("a legacy cache without an owning recipe cannot seed a model using the same ID and width", async () => {
  const f = temporaryPortContext();
  try {
    const doc = longDoc(1);
    const first = await openEmbeddedRetrievalPort(f.ctx, { embedding: new FixtureEmbeddingPort(recipe) });
    try { await first.rebuildFromDocuments([doc]); } finally { await first.close(); }
    const raw = await SqlStore.open(f.ctx.data_dir);
    try {
      // State written by older lexical resets. No active vectors, recipe absent.
      await raw.db.query(`INSERT OR REPLACE INTO chunk_embedding_cache(space,content_hash,dims,embedding,created_at)
        SELECT space,content_hash,dims,zeroblob(4*dims),embedded_at FROM retrieval_chunks`);
      await raw.db.query("DELETE FROM retrieval_fts");
      await raw.db.query("DELETE FROM retrieval_docs");
      await raw.db.query("DELETE FROM retrieval_meta WHERE key='space'");
    } finally { await raw.close(); }
    const replacement = new FixtureEmbeddingPort({ ...recipe, prompt_doc: "new prompt" });
    const port = await openEmbeddedRetrievalPort(f.ctx, { embedding: replacement });
    try {
      await port.upsert([doc]);
      expect(replacement.calls).toBe(1);
    } finally { await port.close(); }
    const after = await state(f.ctx.data_dir);
    expect(after.cache).toBe(0);
    expect(after.rows[0]!.bytes).not.toEqual("0".repeat(8 * recipe.dims));
  } finally { f.cleanup(); }
});

test("rebuild after incremental undo consumes the matching displaced vector", async () => {
  const f = temporaryPortContext();
  try {
    const embedding = new FixtureEmbeddingPort(recipe);
    const port = await openEmbeddedRetrievalPort(f.ctx, { embedding });
    try {
      await port.rebuildFromDocuments([longDoc(12)]);
      await port.upsert([longDoc(12, [3])]);
      embedding.calls=0;
      await port.rebuildFromDocuments([longDoc(12)]);
      expect(embedding.calls).toBe(0);
    } finally { await port.close(); }
    expect((await state(f.ctx.data_dir)).cache).toBe(0);
  } finally { f.cleanup(); }
});


test("rebuild bounds duplicate destinations even when a model batch never fills", async () => {
  const f = temporaryPortContext();
  const embedding = new FixtureEmbeddingPort(recipe);
  const old = { ...longDoc(1), text: Array(713).fill("stable").join(" ") };
  const corpus = Array.from({ length: 5 }, (_, i) => ({ ...old, doc_id: "page:dup-" + i }));
  const sizes: number[] = [];
  const original = SqlStore.prototype.insertRebuildVectors;
  const spy = spyOn(SqlStore.prototype, "insertRebuildVectors").mockImplementation(function (
    this: SqlStore, entries: Parameters<typeof original>[0],
  ) {
    sizes.push(entries.length);
    return original.call(this, entries);
  });
  try {
    const port = await openEmbeddedRetrievalPort(f.ctx, { embedding, embedding_batch_size: 32 });
    try {
      await port.rebuildFromDocuments(corpus);
      expect((await port.health()).status).toBe("ready");
    } finally { await port.close(); }
    const result = await state(f.ctx.data_dir);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(713 * 5);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(500);
    expect(embedding.calls).toBe(1);
    expect(result.staged).toBe(0);
    expect(result.cache).toBe(0);
    expect(result.rows).toHaveLength(713 * 5);
    expect(result.rows[0]!.bytes.length).toBe(recipe.dims * 8);
    expect(new Set(result.rows.map(row => row.bytes)).size).toBe(1);
  } finally { spy.mockRestore(); f.cleanup(); }
});


class QuerySwitch extends FixtureEmbeddingPort {
  inputs = 0;
  changed = false;
  afterQuery?: () => Promise<void>;
  override space() {
    const now = super.space();
    return this.changed ? { ...now, prompt_query: "new prompt {q}" } : now;
  }
  override async embedQuery(input: readonly string[]) {
    const result = await super.embedQuery(input);
    this.inputs += input.length;
    await this.afterQuery?.();
    return result;
  }
}

test("a same-id query prompt change cannot use the previous cache or publish an in-flight answer", async () => {
  const f = temporaryPortContext();
  const embedding = new QuerySwitch(recipe);
  const port = await openEmbeddedRetrievalPort(f.ctx, { embedding });
  const q = { ...SYNTHETIC_QUERY, text: "token2", mode: "vector" as const };
  try {
    await port.upsert([longDoc(5)]);
    const other = await SqlStore.open(f.ctx.data_dir);
    try {
      expect((await port.search(q)).hits).toHaveLength(1);
      expect((await port.search(q)).hits).toHaveLength(1);
      expect(embedding.inputs).toBe(1);
      embedding.changed = true;
      // Only the query template changed. The stored document vectors are identical.
      await other.setMeta("space", embedding.space());
      expect((await port.search(q)).hits).toHaveLength(1);
      expect(embedding.inputs).toBe(2);
      embedding.afterQuery = async () => { embedding.changed = false; };
      await expect(port.search({ ...q, text: "token3" })).rejects.toMatchObject({ code: "space_mismatch" });
      embedding.changed = true;
      embedding.afterQuery = async () => {};
      expect((await port.search({ ...q, text: "token3" })).hits).toHaveLength(1);
      expect(embedding.inputs).toBe(4);
    } finally { await other.close(); }
  } finally { await port.close(); f.cleanup(); }
});

for (const mode of ["vector", "hybrid"] as const) {
  test(mode + " rechecks the index in the selection snapshot after a concurrent recipe deletion", async () => {
    const f = temporaryPortContext();
    const embedding = new QuerySwitch(recipe);
    let ready: Promise<void> | undefined;
    const port = await openEmbeddedRetrievalPort(f.ctx, {
      embedding, ...(mode === "hybrid" ? { backgroundStartup: (p: Promise<void>) => { ready = p; } } : {}),
    });
    try {
      await ready;
      await port.upsert([longDoc(4)]);
      const other = await SqlStore.open(f.ctx.data_dir);
      try {
        embedding.afterQuery = () => other.deleteMetaKeys(["space"]);
        const q = { ...SYNTHETIC_QUERY, mode, text: "token2", deadline_ms: 5_000 };
        if (mode === "vector") {
          await expect(port.search(q)).rejects.toMatchObject({ code: "space_mismatch" });
        } else {
          const answer = await port.search(q);
          expect(answer.degraded).toContain("embedding-space-mismatch");
          expect(answer.space).toBeNull();
          expect(answer.hits.map(hit => hit.doc_id)).toEqual([longDoc(4).doc_id]);
        }
        expect((await port.health()).status).toBe("degraded");
        await other.setMeta("space", recipe);
        expect((await port.health()).status).toBe("ready");
      } finally { await other.close(); }
    } finally { await port.close(); f.cleanup(); }
  });
}

test("a prefix insertion and a new document with identical inputs reuse verified active bytes", async () => {
  const f = temporaryPortContext();
  const embedding = new FixtureEmbeddingPort(recipe);
  const old = longDoc(500);
  const moved = {...old,text:"inserted " + old.text};
  const duplicate = {...moved, doc_id:"page:duplicate"};
  try {
    const first = await openEmbeddedRetrievalPort(f.ctx,{embedding});
    try { await first.rebuildFromDocuments([old]); } finally {await first.close();}
    const saved = await state(f.ctx.data_dir);
    const port = await openEmbeddedRetrievalPort(f.ctx,{embedding});
    try {
      embedding.calls=0;
      await port.rebuildFromDocuments([moved]);
      expect(embedding.calls).toBe(1);
      embedding.calls=0;
      await port.rebuildFromDocuments([moved,duplicate]);
      expect(embedding.calls).toBe(0);
      await port.rebuildFromDocuments([{...duplicate,doc_id:"page:renamed"}]);
      expect(embedding.calls).toBe(0);
    } finally {await port.close();}
    const result = await state(f.ctx.data_dir);
    expect(result.rows.slice(1).map(x => x.bytes)).toEqual(saved.rows.map(x => x.bytes));
    expect(result.cache).toBe(0);
    const refreshed = await openEmbeddedRetrievalPort(f.ctx,{embedding});
    try {
      await refreshed.rebuildLayer("vector");
      expect(embedding.calls).toBe(501);
    } finally { await refreshed.close(); }
  } finally { f.cleanup(); }
});

test("deduplicating model inputs preserves checkpoint order across reopen", async () => {
  const f = temporaryPortContext();
  const embedding = new FixtureEmbeddingPort(recipe);
  const doc = {...longDoc(1),text:"a b a"};
  const open = () => openEmbeddedRetrievalPort(f.ctx, {embedding,embedding_batch_size:3});
  try {
    const port = await open();
    try {
      await port.upsert([doc]);
      expect(embedding.calls).toBe(2);
      expect(port.embedCheckpoint()).toMatchObject({doc_id:doc.doc_id,chunk_index:3});
    } finally {await port.close();}
    const reopened = await open();
    try {expect(reopened.embedCheckpoint()).toMatchObject({doc_id:doc.doc_id,chunk_index:3});}
    finally {await reopened.close();}
  } finally {f.cleanup();}
});

for (const damage of ["short","nan"] as const) {
  test("resume replaces a single " + damage + " staged vector, preserving independent completed work", async () => {
    const f = temporaryPortContext();
    const embedding = new FixtureEmbeddingPort(recipe);
    const open = () => openEmbeddedRetrievalPort(f.ctx,{embedding,embedding_batch_size:3});
    const old = longDoc(12);
    const changed = longDoc(12,[2,4,7]);
    try {
      const first = await open();
      try {
        await first.rebuildFromDocuments([old]);
        let calls = 0;
        await expect(first.rebuildFromDocuments([changed], {assertCurrent:() => {
          if (++calls===2) throw new DOMException("abort publish","AbortError");
        }})).rejects.toThrow("abort publish");
      } finally {await first.close();}
      const before = await state(f.ctx.data_dir);
      expect(before.staged).toBe(3);
      const raw = await SqlStore.open(f.ctx.data_dir);
      try {
        const poison = damage==="short" ? new Uint8Array(2) : new Uint8Array(new Float32Array(recipe.dims).fill(Number.NaN).buffer);
        await raw.db.query("UPDATE rebuild_vectors SET embedding=? WHERE chunk_id=?",[poison,old.doc_id+"#4"]);
      } finally {await raw.close();}
      embedding.calls=0;
      const next = await open();
      try {
        await next.rebuildFromDocuments([changed]);
        expect(embedding.calls).toBe(1);
        expect((await next.health()).status).toBe("ready");
      } finally {await next.close();}
      const result = await state(f.ctx.data_dir);
      expect(result.staged).toBe(0);
      expect(result.rows.filter((row,i)=>row.revision!==before.rows[i]!.revision)).toHaveLength(3);
    } finally { f.cleanup(); }
  });
}

test("a late query cannot retain input after closing", async () => {
  const f=temporaryPortContext();
  const embedding = new FixtureEmbeddingPort(recipe);
  const port = await openEmbeddedRetrievalPort(f.ctx,{embedding});
  const ready = Promise.withResolvers<void>();
  const returned = Promise.withResolvers<void>();
  try {
    await port.rebuildFromDocuments([longDoc(12)]);
    const embed = embedding.embedQuery.bind(embedding);
    embedding.embedQuery = async queries => {
      const answer=await embed(queries);
      ready.resolve();
      await returned.promise;
      return answer;
    };
    const pending = port.search({...SYNTHETIC_QUERY,mode:"vector",deadline_ms:20_000});
    await ready.promise;
    await port.close();
    returned.resolve();
    await expect(pending).rejects.toThrow();
    expect((port as unknown as {queryVectorCache:Map<string,Float32Array>}).queryVectorCache.size).toBe(0);
  } finally {returned.resolve();await port.close();f.cleanup();}
});

for (const worker of [false, true]) {
  const mode = worker ? "worker" : "direct";
  async function opened(f: ReturnType<typeof temporaryPortContext>) {
    const embedding = new FixtureEmbeddingPort(recipe);
    let ready: Promise<void> | undefined;
    const port = await openEmbeddedRetrievalPort(f.ctx, {
      embedding, embedding_batch_size: 3,
      ...(worker ? {backgroundStartup: (p: Promise<void>) => { ready = p; }} : {}),
    });
    await ready;
    return { port, embedding };
  }

  test("shortening to a retained prefix updates durable progress without a model call (" + mode + ")", async () => {
    const f = temporaryPortContext();
    try {
      const {port, embedding} = await opened(f);
      try {
        await port.upsert([longDoc(3)]);
        expect(port.embedCheckpoint()?.chunk_index).toBe(3);
        await port.upsert([longDoc(1)]);
        expect(embedding.calls).toBe(3);
        expect(port.embedCheckpoint()?.chunk_index).toBe(1);
      } finally { await port.close(); }
      const again = await opened(f);
      try {
        expect(again.port.embedCheckpoint()?.chunk_index).toBe(1);
        expect((await again.port.embedPending()).remaining).toBe(0);
        expect(again.embedding.calls).toBe(0);
      } finally { await again.port.close(); }
    } finally { f.cleanup(); }
  });

  for (const interrupt of [true, false]) {
    test("duplicate fallback commits the contiguous prefix (" + mode + ", interrupt=" + interrupt + ")", async () => {
      const f = temporaryPortContext();
      try {
        const {port, embedding} = await opened(f);
        const embed = embedding.embedDocs.bind(embedding);
        const calls: string[][] = [];
        embedding.embedDocs = async chunks => {
          calls.push(chunks.map(x => x.text));
          if (chunks.length > 1) throw new PortError("budget_exhausted", "retry separately", true);
          if (interrupt && chunks[0]?.text === "bravo") throw new PortError("unavailable", "stopped", true);
          return embed(chunks);
        };
        try {
          const result = await port.upsert([{...longDoc(3), text:"alpha bravo alpha"}])
            .catch((error: PortError) => error.code);
          expect(result).toEqual(interrupt ? "unavailable" : {processed:1});
          expect(calls).toEqual([["alpha","bravo"], ["alpha"], ["bravo"]]);
          expect(port.embedCheckpoint()?.chunk_index).toBe(interrupt ? 1 : 3);
        } finally { await port.close(); }
        const again = await opened(f);
        try {
          expect(again.port.embedCheckpoint()?.chunk_index).toBe(interrupt ? 1 : 3);
          expect((await again.port.embedPending()).remaining).toBe(0);
          expect(again.embedding.calls).toBe(interrupt ? 1 : 0);
          expect(again.port.embedCheckpoint()?.chunk_index).toBe(3);
        } finally { await again.port.close(); }
      } finally { f.cleanup(); }
    });
  }

  test("a failed checkpoint write cannot advance or discard published progress (" + mode + ")", async () => {
    const f = temporaryPortContext();
    try {
      const {port} = await opened(f);
      try {
        await port.upsert([longDoc(2)]);
        const prior = port.embedCheckpoint();
        const original = SqlStore.prototype.setMeta;
        const spy = spyOn(SqlStore.prototype,"setMeta").mockImplementation(async function(
          this: SqlStore, ...args: Parameters<typeof original>
        ) {
          await original.apply(this,args);
          if (args[0] === "checkpoint") throw new PortError("unavailable", "cancel checkpoint", false);
        });
        try {
          const changed = {...longDoc(1), doc_id:"page:second"};
          const fail = (error: Error) => error.message;
          expect(await port.upsert([changed]).catch(fail)).toContain("cancel checkpoint");
          expect(port.embedCheckpoint()).toEqual(prior);
          expect(await port.remove([longDoc(2).doc_id]).catch(fail)).toContain("cancel checkpoint");
          expect(port.embedCheckpoint()).toEqual(prior);
        } finally { spy.mockRestore(); }
      } finally { await port.close(); }
      const again = await opened(f);
      try {
        expect(again.port.embedCheckpoint()?.chunk_index).toBe(2);
        expect((await again.port.embedPending()).remaining).toBe(0);
        expect(again.port.embedCheckpoint()?.doc_id).toBe("page:second");
      } finally { await again.port.close(); }
    } finally { f.cleanup(); }
  });
}
