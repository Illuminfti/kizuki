import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import type { RetrievalDoc } from "@kizuki/core";
import { openNativeDatabase } from "../src/assets";
import { openEmbeddedRetrievalPort } from "../src/index";
import { chunkContentHash, chunkLayoutDigest, SqlStore } from "../src/sql-store";
import { FIXTURE_SPACE, FixtureEmbeddingPort, SYNTHETIC_DOCS, SYNTHETIC_QUERY, temporaryPortContext } from "./helpers";

setDefaultTimeout(60_000);

class Bytes extends FixtureEmbeddingPort {
  scale = 1;
  countTokens(text: string): number { return Buffer.byteLength(text) * this.scale; }
  constructor() { super({ ...FIXTURE_SPACE, tokenizer_id: "fixture:bytes", chunk: { tokens: 96, overlap: 8 } }); }
}

function doc(i: number): RetrievalDoc {
  return { ...SYNTHETIC_DOCS[0]!, title: `Unique title ${i}`, doc_id: `page:delta-${i}`,
    text: `Agrimony record ${i} with Unicode 猫🍃 and a distinct history.`,
    sensitivity: "personal", provenance: [`event:proof-${i}`] };
}

async function state(dir: string) {
  const store = await SqlStore.open(dir);
  try {
    const { rows } = await store.db.query<{ chunk_id: string; revision: string }>(
      "SELECT chunk_id, revision FROM retrieval_chunks ORDER BY chunk_id");
    const { rows: staged } = await store.db.query<{ doc_id: string }>(
      "SELECT doc_id FROM rebuild_docs ORDER BY doc_id");
    return { revisions: new Map(rows.map(row => [row.chunk_id, row.revision])), staged: staged.map(row => row.doc_id) };
  } finally { await store.close(); }
}

test("a custom tokenizer only rewrites changed chunks and metadata grants apply immediately", async () => {
  const f = temporaryPortContext();
  try {
    const embedding = new Bytes();
    const base = Array.from({ length: 32 }, (_, i) => doc(i));
    const first = await openEmbeddedRetrievalPort(f.ctx, { embedding });
    try { await first.rebuildFromDocuments(base); } finally { await first.close(); }
    const before = await state(f.ctx.data_dir);
    expect(before.revisions.size).toBe(base.length);
    const next = await openEmbeddedRetrievalPort(f.ctx, { embedding });
    const updated = { ...base[1]!, sensitivity: "private" as const, subjects: ["person:new"], provenance: ["event:new-proof"] };
    try {
      embedding.calls = 0;
      const changes = [updated, ...base.slice(2, 31), { ...base[31]!, text: "One new edit." }, doc(32)];
      await next.rebuildFromDocuments([...changes].reverse());
      expect(embedding.calls).toBe(2);
      const hits = await next.search({ ...SYNTHETIC_QUERY, mode: "lexical", ceiling: "personal", text: "agrimony" });
      expect(hits.hits.length).toBeGreaterThan(0);
      expect(hits.hits.some(hit => hit.doc_id === updated.doc_id)).toBe(false);
      expect((await next.verifyAbsent([base[0]!.doc_id])).found).toEqual([]);
      expect((await next.verifyProvenanceAbsent(["proof-1"])).found).toEqual([]);
      expect((await next.verifyProvenanceAbsent(["new-proof"])).found).toEqual(["new-proof"]);
    } finally { await next.close(); }
    const after = await state(f.ctx.data_dir);
    for (const unchanged of base.slice(1, 31)) {
      const key = unchanged.doc_id + "#0";
      expect(after.revisions.get(key)).toBe(before.revisions.get(key)!);
    }
    expect(after.revisions.get(base[31]!.doc_id + "#0")).not.toBe(before.revisions.get(base[31]!.doc_id + "#0"));
    expect(after.staged).toEqual([]);
  } finally { f.cleanup(); }
});

test("interrupted sparse writes only retain changed docs and rollback keeps all active revisions", async () => {
  const f = temporaryPortContext();
  try {
    const embedding = new Bytes();
    const base = Array.from({ length: 40 }, (_, i) => doc(i));
    const changed = [...base.slice(0, -1), doc(60), doc(61)];
    const first = await openEmbeddedRetrievalPort(f.ctx, { embedding });
    try { await first.rebuildFromDocuments(base); } finally { await first.close(); }
    const before = await state(f.ctx.data_dir);
    const interrupted = await openEmbeddedRetrievalPort(f.ctx, { embedding });
    try {
      let checks = 0;
      await expect(interrupted.rebuildFromDocuments(changed, { assertCurrent: () => {
        if (++checks === 2) throw new DOMException("superseded generation", "AbortError");
      } })).rejects.toThrow("superseded generation");
    } finally { await interrupted.close(); }
    const failed = await state(f.ctx.data_dir);
    expect(failed.revisions).toEqual(before.revisions);
    expect(failed.staged).toEqual([doc(60).doc_id, doc(61).doc_id]);
    const resumed = await openEmbeddedRetrievalPort(f.ctx, { embedding });
    try {
      embedding.calls = 0;
      await resumed.rebuildFromDocuments([...changed].reverse());
      expect(embedding.calls).toBe(0);
      expect((await resumed.verifyAbsent([doc(39).doc_id])).found).toEqual([]);
    } finally { await resumed.close(); }
    expect((await state(f.ctx.data_dir)).staged).toEqual([]);
  } finally { f.cleanup(); }
});

test("same advertised space cannot mask a changed chunk layout or incomplete embeddings", async () => {
  const f = temporaryPortContext();
  try {
    const embedding = new Bytes();
    const docs = [doc(1), doc(2)];
    const port = await openEmbeddedRetrievalPort(f.ctx, { embedding });
    try {
      await port.rebuildFromDocuments(docs);
      embedding.scale = 2;
      embedding.calls = 0;
      await port.rebuildFromDocuments(docs);
      expect(embedding.calls).toBeGreaterThan(2);
      expect((await port.health()).status).toBe("ready");
    } finally { await port.close(); }
    const saved = await state(f.ctx.data_dir);
    expect(saved.revisions.size).toBeGreaterThan(docs.length);
    const external = await SqlStore.open(f.ctx.data_dir);
    try {
      await external.db.query("UPDATE retrieval_chunks SET embedding = NULL WHERE doc_id = ?", [doc(1).doc_id]);
    } finally { await external.close(); }
    const repaired = await openEmbeddedRetrievalPort(f.ctx, { embedding });
    try {
      embedding.calls = 0;
      await repaired.rebuildFromDocuments(docs);
      expect((await repaired.health()).status).toBe("ready");
      expect(embedding.calls).toBeGreaterThan(0);
    } finally { await repaired.close(); }
    const final = await state(f.ctx.data_dir);
    expect(final.revisions.get("page:delta-2#0")).toBe(saved.revisions.get("page:delta-2#0")!);
  } finally { f.cleanup(); }
});

test("duplicate IDs resolve to the last validated version, including a return to the original", async () => {
  const f = temporaryPortContext();
  const embedding = new Bytes();
  const port = await openEmbeddedRetrievalPort(f.ctx, { embedding });
  try {
    const original = doc(1);
    const other = { ...original, text: "Lobelia is a different term." };
    await port.rebuildFromDocuments([original]);
    embedding.calls = 0;
    await port.rebuildFromDocuments([other, original]);
    expect(embedding.calls).toBe(0);
    await port.rebuildFromDocuments([original, other]);
    expect(embedding.calls).toBe(1);
    const found = await port.search({ ...SYNTHETIC_QUERY, text: "lobelia", mode: "lexical" });
    expect(found.hits.map(hit => hit.doc_id)).toEqual([original.doc_id]);
  } finally { await port.close(); f.cleanup(); }
});

test("rebuild repairs stale authorization hashes, subject projections and erasure links", async () => {
  const f = temporaryPortContext();
  try {
    const embedding = new Bytes();
    const item = doc(1);
    const first = await openEmbeddedRetrievalPort(f.ctx, { embedding });
    try { await first.rebuildFromDocuments([item]); } finally { await first.close(); }
    const fault = await SqlStore.open(f.ctx.data_dir);
    try {
      await fault.db.query("UPDATE retrieval_doc_subjects SET subject = 'person:other'");
      await fault.db.query("DELETE FROM retrieval_doc_provenance");
      await fault.db.query("UPDATE entity_edges SET target = 'person:other'");
      await fault.db.query("UPDATE retrieval_docs SET text_sha256 = 'stale'");
    } finally { await fault.close(); }
    const rebuilt = await openEmbeddedRetrievalPort(f.ctx, { embedding });
    try {
      embedding.calls = 0;
      await rebuilt.rebuildFromDocuments([item]);
      expect(embedding.calls).toBe(0);
      const hits = async (id: string) => (await rebuilt.search({ ...SYNTHETIC_QUERY,
        text: "agrimony", mode: "lexical", scope: { subjects: [id] } })).hits.map(hit => hit.doc_id);
      expect(await hits("person:other")).toEqual([]);
      expect(await hits("person:grace")).toEqual([item.doc_id]);
      expect((await rebuilt.verifyProvenanceAbsent(["proof-1"])).found).toEqual(["proof-1"]);
    } finally { await rebuilt.close(); }
    const repaired = await SqlStore.open(f.ctx.data_dir);
    try {
      const row = (await repaired.db.query<{ digest: string; target: string }>(
        "SELECT d.text_sha256 AS digest, e.target FROM retrieval_docs d JOIN entity_edges e ON e.source = d.doc_id")).rows[0]!;
      expect(row.digest).toBe(new Bun.CryptoHasher("sha256").update(item.text).digest("hex"));
      expect(row.target).toBe("person:grace");
    } finally { await repaired.close(); }
  } finally { f.cleanup(); }
});

test("a tokenizer that changes during embedding cannot publish a mismatched layout", async () => {
  const f = temporaryPortContext();
  class Unstable extends Bytes {
    mutate = false;
    override async embedDocs(input: Parameters<Bytes["embedDocs"]>[0]) {
      const result = await super.embedDocs(input);
      if (this.mutate) this.scale = 2;
      return result;
    }
  }
  const embedding = new Unstable();
  const port = await openEmbeddedRetrievalPort(f.ctx, { embedding });
  try {
    await port.rebuildFromDocuments([doc(1)]);
    embedding.mutate = true;
    await expect(port.rebuildFromDocuments([doc(1), doc(2)])).rejects.toMatchObject({ code: "space_mismatch" });
    const answer = await port.search({ ...SYNTHETIC_QUERY, text: "agrimony", mode: "lexical" });
    expect(answer.hits.map(hit => hit.doc_id)).toEqual([doc(1).doc_id]);
    embedding.mutate = false;
    await port.rebuildFromDocuments([doc(1), doc(2)]);
    expect((await port.health()).status).toBe("ready");
  } finally { await port.close(); f.cleanup(); }
});

test("a missing tail chunk under the default tokenizer forces repair", async () => {
  const f = temporaryPortContext();
  try {
    const embedding = new FixtureEmbeddingPort();
    const settings = { embedding, chunk_tokens: 4, chunk_overlap: 0 };
    const first = await openEmbeddedRetrievalPort(f.ctx, settings);
    try { await first.rebuildFromDocuments([doc(1)]); } finally { await first.close(); }
    const before = await state(f.ctx.data_dir);
    expect(before.revisions.size).toBeGreaterThan(1);
    const fault = await SqlStore.open(f.ctx.data_dir);
    try {
      await fault.db.query("DELETE FROM retrieval_chunks WHERE chunk_index = (SELECT max(chunk_index) FROM retrieval_chunks)");
    } finally { await fault.close(); }
    const repaired = await openEmbeddedRetrievalPort(f.ctx, settings);
    try {
      await repaired.rebuildFromDocuments([doc(1)]);
      expect((await repaired.health()).status).toBe("ready");
    } finally { await repaired.close(); }
    expect((await state(f.ctx.data_dir)).revisions.size).toBe(before.revisions.size);
  } finally { f.cleanup(); }
});

test("a space change with the same width during embedding cannot publish or poison a retry", async () => {
  const f = temporaryPortContext();
  class Reconfigured extends Bytes {
    mutate = false;
    changed = false;
    override space() {
      const current = super.space();
      return this.changed ? { ...current, prompt_doc: "changed prompt {text}" } : current;
    }
    override async embedDocs(input: Parameters<Bytes["embedDocs"]>[0]) {
      const vectors = await super.embedDocs(input);
      if (this.mutate) this.changed = true;
      return vectors;
    }
  }
  const embedding = new Reconfigured();
  const port = await openEmbeddedRetrievalPort(f.ctx, { embedding });
  try {
    await port.rebuildFromDocuments([doc(1)]);
    embedding.mutate = true;
    await expect(port.rebuildFromDocuments([doc(1), doc(2)])).rejects.toMatchObject({ code: "space_mismatch" });
    const first = await port.search({ ...SYNTHETIC_QUERY, text: "agrimony" });
    expect(first.hits.map(hit => hit.doc_id)).toEqual([doc(1).doc_id]);
    embedding.mutate = embedding.changed = false;
    embedding.calls = 0;
    await port.rebuildFromDocuments([doc(1), doc(2)]);
    expect(embedding.calls).toBe(1);
    expect((await port.health()).status).toBe("ready");
  } finally { await port.close(); f.cleanup(); }
});

test("rebuild refuses an out-of-band commit during the authoritative input stream", async () => {
  const f = temporaryPortContext();
  const port = await openEmbeddedRetrievalPort(f.ctx, { embedding: new Bytes() });
  try {
    await port.rebuildFromDocuments([doc(1)]);
    async function* interrupted() {
      yield doc(1);
      const other = await SqlStore.open(f.ctx.data_dir);
      try {
        await other.db.query("UPDATE retrieval_docs SET text_sha256 = 'invalid' WHERE doc_id = ?", [doc(1).doc_id]);
      } finally { await other.close(); }
      yield doc(2);
    }
    await expect(port.rebuildFromDocuments(interrupted())).rejects.toThrow("retrieval generation changed");
    const answer = await port.search({ ...SYNTHETIC_QUERY, text: "agrimony" });
    expect(answer.hits.some(hit => hit.doc_id === doc(2).doc_id)).toBe(false);
    await port.rebuildFromDocuments([doc(1), doc(2)]);
    expect((await port.health()).status).toBe("ready");
  } finally { await port.close(); f.cleanup(); }
});

test("a retained document is still checked when a mutable counter changes during a different edit", async () => {
  const f = temporaryPortContext();
  const embedding = new Bytes();
  const port = await openEmbeddedRetrievalPort(f.ctx, { embedding });
  const a = { ...doc(1), text: "x".repeat(80) }, b = { ...doc(2), text: "Borage" };
  try {
    await port.rebuildFromDocuments([a]);
    const original = embedding.embedDocs.bind(embedding);
    embedding.embedDocs = async chunks => {
      embedding.scale = 2;
      return original(chunks);
    };
    await expect(port.rebuildFromDocuments([a, b])).rejects.toThrow("tokenizer changed");
    // The erasure check must see unpublished recovery staging as well.
    // The live search must only see the last coherent generation.
    expect((await port.verifyAbsent([b.doc_id])).found).toEqual([b.doc_id]);
    const search = async () => (await port.search({ ...SYNTHETIC_QUERY, text: "borage",
      mode: "lexical", ceiling:"personal" })).hits.map(h => h.doc_id);
    expect(await search()).toEqual([]);
    embedding.scale = 1;
    embedding.embedDocs = original;
    await port.rebuildFromDocuments([a, b]);
    expect(await search()).toEqual([b.doc_id]);
    let checks = 0;
    await expect(port.rebuildFromDocuments([a, b], { assertCurrent: () => {
      if (++checks === 2) embedding.scale = 2;
    } })).rejects.toThrow("tokenizer changed");
    expect((await port.health()).status).toBe("ready");
  } finally { await port.close(); f.cleanup(); }
});

test("removing an optional counter with the same advertised recipe still rechecks boundaries", async () => {
  const f = temporaryPortContext();
  try {
    const embedding = new Bytes();
    const a = { ...doc(2), text: "a  b" };
    const custom = await openEmbeddedRetrievalPort(f.ctx, { embedding });
    try { await custom.rebuildFromDocuments([a]); } finally { await custom.close(); }
    const fallback = new FixtureEmbeddingPort(embedding.space());
    const words = await openEmbeddedRetrievalPort(f.ctx, { embedding: fallback });
    try {
      await words.rebuildFromDocuments([a]);
      expect(fallback.calls).toBe(1);
    } finally { await words.close(); }
    const store = await SqlStore.open(f.ctx.data_dir);
    try {
      expect((await store.db.query<{ body: string }>("SELECT body FROM retrieval_chunks")).rows)
        .toEqual([{ body: "a b" }]);
    } finally { await store.close(); }
  } finally { f.cleanup(); }
});

test("a preserved lexical document pays for actual chunks after reopen with wider settings", async () => {
  const f = temporaryPortContext();
  try {
    const a = { ...doc(1), text: "word ".repeat(10_000) };
    const first = await openEmbeddedRetrievalPort(f.ctx, { chunk_tokens: 1, chunk_overlap: 0 });
    try { await first.upsert([a]); } finally { await first.close(); }
    const wide = await openEmbeddedRetrievalPort(f.ctx, {});
    try {
      await expect(wide.upsert([a, doc(2)])).rejects.toThrow("chunks exceeds");
      expect((await wide.verifyAbsent([a.doc_id, doc(2).doc_id])).found).toEqual([a.doc_id]);
    } finally { await wide.close(); }
    const saved = await SqlStore.open(f.ctx.data_dir);
    try {
      expect(await saved.retainedSize()).toMatchObject({ documents: 1, chunks: 10_000 });
      expect(await saved.meta("refusal")).toMatchObject({resource:"chunks", requested:10_001, limit:10_000});
    } finally { await saved.close(); }
  } finally { f.cleanup(); }
});

for (const mode of ["cancel", "revoke"] as const) {
  test("a final capacity check cannot hide " + mode + " before publication", async () => {
    const f = temporaryPortContext();
    const embedding = new Bytes();
    const port = await openEmbeddedRetrievalPort(f.ctx,{embedding});
    const old = { ...doc(1), text:"Agrimony" };
    const update = { ...doc(2), text:"Borage" };
    const stop = new AbortController();
    try {
      await port.rebuildFromDocuments([old]);
      let changed = false;
      const original = SqlStore.prototype.retainedSize;
      const spy = spyOn(SqlStore.prototype,"retainedSize").mockImplementation(async function(
        this:SqlStore, excluded?:readonly string[],
      ) {
        const value = await original.call(this,excluded);
        if (!excluded?.length) {
          changed = true;
          if (mode === "cancel") stop.abort();
        }
        return value;
      });
      try {
        const result = port.rebuildFromDocuments([update], {
          signal:stop.signal, assertCurrent: () => { if (mode === "revoke" && changed) throw new Error("source no longer current"); },
        });
        if (mode === "cancel") await expect(result).rejects.toMatchObject({name:"AbortError"});
        else await expect(result).rejects.toThrow();
        expect(changed).toBe(true);
      } finally {spy.mockRestore();}
      const search = async (text:string) => (await port.search({...SYNTHETIC_QUERY,text,mode:"lexical",ceiling:"personal"})).hits.map(v => v.doc_id);
      expect(await search("agrimony")).toEqual([old.doc_id]);
      expect(await search("borage")).toEqual([]);
      await port.rebuildFromDocuments([update]);
      expect(await search("borage")).toEqual([update.doc_id]);
    } finally { await port.close(); f.cleanup(); }
  });
}

for (const damage of ["missing-text", "wrong-row", "missing-title", "wrong-title", "nonfinite"] as const) {
  test("unchanged custom-tokenizer rebuild repairs isolated " + damage + " damage", async () => {
    const f = temporaryPortContext();
    const embedding = new Bytes();
    const open = () => openEmbeddedRetrievalPort(f.ctx,{embedding});
    const a = {...doc(1),title:"Agrimony text",text:"Needleword"}, b = doc(2);
    const projection = async () => {
      const raw = await SqlStore.open(f.ctx.data_dir);
      try {
        return {
          fulltext:(await raw.db.query("SELECT rowid,doc_id,title,body FROM retrieval_fts ORDER BY rowid")).rows,
          title:(await raw.db.query("SELECT trigram,doc_id FROM retrieval_title_trigrams ORDER BY trigram,doc_id")).rows,
          vectors:(await raw.db.query("SELECT chunk_id,hex(embedding) AS bytes FROM retrieval_chunks ORDER BY chunk_id")).rows,
        };
      } finally {await raw.close();}
    };
    try {
      const writer = await open();
      try { await writer.rebuildFromDocuments([a,b]); } finally {await writer.close();}
      const original = await projection();
      const raw = await SqlStore.open(f.ctx.data_dir);
      try {
        switch (damage) {
          case "missing-text": await raw.db.query("DELETE FROM retrieval_fts WHERE doc_id=?",[a.doc_id]); break;
          case "wrong-row": await raw.db.query("UPDATE retrieval_fts SET doc_id='wrong',body='misleading' WHERE doc_id=?",[a.doc_id]); break;
          case "missing-title": await raw.db.query("DELETE FROM retrieval_title_trigrams WHERE doc_id=?",[a.doc_id]); break;
          case "wrong-title":
            await raw.db.query("UPDATE retrieval_title_trigrams SET trigram='zzz' WHERE doc_id=? AND trigram=(SELECT min(trigram) FROM retrieval_title_trigrams WHERE doc_id=?)",[a.doc_id,a.doc_id]); break;
          case "nonfinite": {
            const vector = new Float32Array(FIXTURE_SPACE.dims);
            vector[vector.length-1] = Number.NaN;
            await raw.db.query("UPDATE retrieval_chunks SET embedding=? WHERE doc_id=?",[new Uint8Array(vector.buffer),a.doc_id]);
          }
        }
      } finally {await raw.close();}
      expect(await projection()).not.toEqual(original);
      const repaired = await open();
      try {
        embedding.calls=0;
        await repaired.rebuildFromDocuments([a,b]);
        expect(embedding.calls).toBe(damage === "nonfinite" ? 1 : 0);
        const hits = (await repaired.search({...SYNTHETIC_QUERY,text:"needleword",mode:"lexical",ceiling:"personal"})).hits;
        expect(hits.map(hit => hit.doc_id)).toContain(a.doc_id);
        await repaired.rebuildFromDocuments([a,b]);
        expect(embedding.calls).toBe(damage === "nonfinite" ? 1 : 0);
      } finally {await repaired.close();}
      expect(await projection()).toEqual(original);
    } finally {f.cleanup();}
  });
}


for (const worker of [false, true]) {
  test("identical batches skip projection reads until the owning generation changes (" +
      (worker ? "worker" : "direct") + ")", async () => {
    const f = temporaryPortContext();
    const embedding = new Bytes();
    const docs = Array.from({length: 1_103}, (_, i) => doc(i));
    let ready: Promise<void> | undefined;
    const port = await openEmbeddedRetrievalPort(f.ctx, {
      embedding, ...(worker ? {backgroundStartup: (p: Promise<void>) => { ready = p; }} : {}),
    });
    const checked = spyOn(SqlStore.prototype, "stageIncomingRebuildBatch");
    try {
      await ready;
      const run = async (rows: RetrievalDoc[], snapshot_id = "same") => {
        checked.mockClear();
        await port.rebuildFromDocuments(rows, {snapshot_id});
        return checked.mock.calls.reduce((sum, [batch]) => sum + batch.length, 0);
      };
      expect(await run(docs)).toBe(docs.length);
      for (let i = 0; i < 3; i++) expect(await run(docs)).toBe(0);
      const edited = docs.slice();
      edited[552] = {...docs[552]!, provenance: ["event:new-batch-proof"]};
      expect(await run(edited)).toBe(500);
      expect((await port.verifyProvenanceAbsent(["new-batch-proof"])).found).toEqual(["new-batch-proof"]);
      expect(await run(edited)).toBe(0);
      expect(await run(edited, "new")).toBe(docs.length);
      expect(await run(edited, "new")).toBe(0);
      expect(await run(edited.slice(0, 1_000), "new")).toBe(0);
      expect((await port.verifyAbsent([docs[1_000]!.doc_id])).found).toEqual([]);
      const raw = await SqlStore.open(f.ctx.data_dir);
      try {
        await raw.db.query("DELETE FROM retrieval_title_trigrams WHERE doc_id=?", [edited[0]!.doc_id]);
        expect(await run(edited.slice(0, 1_000), "new")).toBe(1_000);
        expect((await raw.db.query("SELECT 1 FROM retrieval_title_trigrams WHERE doc_id=?", [edited[0]!.doc_id])).rows.length).toBeGreaterThan(0);
      } finally { await raw.close(); }
    } finally { checked.mockRestore(); await port.close(); f.cleanup(); }
  });
}

test("a later duplicate never blesses the overwritten prefix and failure consumes any previous proof", async () => {
  const f = temporaryPortContext();
  const port = await openEmbeddedRetrievalPort(f.ctx);
  const docs = Array.from({length:500}, (_, i) => doc(i));
  const checked = spyOn(SqlStore.prototype, "stageIncomingRebuildBatch");
  try {
    await port.rebuildFromDocuments(docs);
    await port.rebuildFromDocuments([...docs, {...docs[0]!, text:"Borage"}]);
    const borage = async () => (await port.search({...SYNTHETIC_QUERY,text:"Borage",mode:"lexical",ceiling:"personal"})).hits;
    expect(await borage()).toHaveLength(1);
    checked.mockClear();
    await port.rebuildFromDocuments(docs);
    expect(checked).toHaveBeenCalledTimes(1);
    expect(await borage()).toHaveLength(0);
    checked.mockClear();
    await port.rebuildFromDocuments(docs);
    expect(checked).not.toHaveBeenCalled();
    let rejected = false;
    await expect(port.rebuildFromDocuments(docs, {assertCurrent() {
      rejected = true;
      throw new Error("revoked");
    }})).rejects.toMatchObject({code: "unavailable", retryable: false});
    expect(rejected).toBe(true);
    checked.mockClear();
    await port.rebuildFromDocuments(docs);
    expect(checked).toHaveBeenCalledTimes(1);
  } finally { checked.mockRestore(); await port.close(); f.cleanup(); }
});

test("in-flight staging excludes diagnostic mutations and rechecks the same connection", async () => {
  const f = temporaryPortContext();
  const port = await openEmbeddedRetrievalPort(f.ctx);
  const store = (port as unknown as {store: SqlStore}).store;
  try {
    await port.rebuildFromDocuments([doc(0)]);
    async function* staged() {
      yield doc(0);
      await expect(port.injectPhantom("page:phantom")).rejects.toMatchObject({retryable:true});
    }
    await port.rebuildFromDocuments(staged());
    async function* changed() {
      yield doc(0);
      await store.run(() => store.db.query("DELETE FROM retrieval_title_trigrams"));
    }
    await expect(port.rebuildFromDocuments(changed())).rejects.toMatchObject({retryable:true});
    await port.rebuildFromDocuments([doc(0)]);
    expect((await store.db.query("SELECT 1 FROM retrieval_title_trigrams")).rows.length).toBeGreaterThan(0);
  } finally { await port.close(); f.cleanup(); }
});

test("a restart and an explicit vector refresh both require fresh work", async () => {
  const f = temporaryPortContext();
  const embedding = new Bytes();
  const checked = spyOn(SqlStore.prototype,"stageIncomingRebuildBatch");
  try {
    const first = await openEmbeddedRetrievalPort(f.ctx,{embedding});
    try { await first.rebuildFromDocuments([doc(0)]); } finally { await first.close(); }
    const next = await openEmbeddedRetrievalPort(f.ctx,{embedding});
    try {
      checked.mockClear();
      await next.rebuildFromDocuments([doc(0)]);
      expect(checked).toHaveBeenCalledTimes(1);
      checked.mockClear();
      await next.rebuildFromDocuments([doc(0)]);
      expect(checked).not.toHaveBeenCalled();
      embedding.calls = 0;
      await next.rebuildLayer("vector");
      expect(embedding.calls).toBe(1);
      expect(checked).toHaveBeenCalledTimes(1);
    } finally { await next.close(); }
  } finally { checked.mockRestore(); f.cleanup(); }
});

test("a rolled-back same-connection mutation and main triggers disable replay", async () => {
  const f = temporaryPortContext();
  const port = await openEmbeddedRetrievalPort(f.ctx);
  const store = (port as unknown as {store: SqlStore}).store;
  const checked = spyOn(SqlStore.prototype,"stageIncomingRebuildBatch");
  try {
    const run = async () => {
      checked.mockClear();
      await port.rebuildFromDocuments([doc(0)]);
      return checked.mock.calls.length;
    };
    expect(await run()).toBe(1);
    expect(await run()).toBe(0);
    await store.run(async () => {
      await store.db.exec("BEGIN IMMEDIATE; DELETE FROM retrieval_title_trigrams; ROLLBACK;");
    });
    expect(await run()).toBe(1);
    expect(await run()).toBe(0);
    await store.run(() => store.db.exec("CREATE TRIGGER test_after_doc AFTER UPDATE ON retrieval_docs BEGIN SELECT 1; END"));
    expect(await run()).toBe(1);
    expect(await run()).toBe(1);
    await store.run(() => store.db.exec("DROP TRIGGER test_after_doc"));
    expect(await run()).toBe(1);
    expect(await run()).toBe(0);
  } finally { checked.mockRestore(); await port.close(); f.cleanup(); }
});

for (const reader of ["health", "vector"] as const) {
  for (const worker of [false, true]) {
    test("a first concurrent " + reader + " read preserves identical replay (worker=" + worker + ")", async () => {
      const f = temporaryPortContext();
      let ready: Promise<void> | undefined;
      const port = await openEmbeddedRetrievalPort(f.ctx, {embedding: new Bytes(),
        ...(worker ? {backgroundStartup: (p:Promise<void>) => { ready = p; }} : {})});
      const checked = spyOn(SqlStore.prototype,"stageIncomingRebuildBatch");
      try {
        await ready;
        await port.rebuildFromDocuments([doc(0)]);
        checked.mockClear();
        async function* incoming() {
          yield doc(0);
          if (reader === "health") expect((await port.health()).status).not.toBe("unavailable");
          else expect((await port.search({...SYNTHETIC_QUERY, mode:"vector", deadline_ms:20_000})).hits.length).toBeGreaterThan(0);
        }
        await port.rebuildFromDocuments(incoming());
        expect(checked).not.toHaveBeenCalled();
      } finally { checked.mockRestore(); await port.close(); f.cleanup(); }
    });
  }
}

test("a same-connection change during the model await cannot be published or remembered", async () => {
  const f = temporaryPortContext();
  const embedding = new Bytes();
  const port = await openEmbeddedRetrievalPort(f.ctx,{embedding});
  const store = (port as unknown as {store: SqlStore}).store;
  try {
    const docs = Array.from({length:501}, (_, i) => doc(i));
    await port.rebuildFromDocuments(docs);
    const generate = embedding.embedDocs.bind(embedding);
    docs[500] = {...docs[500]!,text:"changed at end of batch"};
    embedding.embedDocs = async chunks => {
      await store.run(() => store.db.query("DELETE FROM retrieval_doc_provenance WHERE doc_id=?", [docs[0]!.doc_id]));
      return generate(chunks);
    };
    await expect(port.rebuildFromDocuments(docs)).rejects.toMatchObject({retryable:true});
    embedding.embedDocs = generate;
    await port.rebuildFromDocuments(docs);
    expect((await port.verifyProvenanceAbsent(["proof-0"])).found).toEqual(["proof-0"]);
  } finally { await port.close(); f.cleanup(); }
});

for (const route of ["rebuild", "upsert", "query"] as const) {
  test("provider cannot mutate " + route + " bytes after validation", async () => {
    const f = temporaryPortContext();
    const embedding = new Bytes();
    const port = await openEmbeddedRetrievalPort(f.ctx,{embedding});
    const store = (port as unknown as {store: SqlStore}).store;
    const generate = embedding.embedDocs.bind(embedding);
    const search = embedding.embedQuery.bind(embedding);
    const query = {...SYNTHETIC_QUERY, mode:"vector" as const, deadline_ms:20_000};
    let sent!: Float32Array;
    const check = () => {
      sent[0] = NaN;
    };
    try {
      if (route === "query") {
        await port.rebuildFromDocuments([doc(0)]);
        embedding.embedQuery = async texts => {
          const values = await search(texts);
          sent = values[0]!;
          return values;
        };
        await port.search(query);
        check();
        const cached = (port as unknown as {queryVectorCache:Map<string,Float32Array>}).queryVectorCache.get(query.text)!;
        expect(Number.isFinite(cached[0])).toBe(true);
        await port.search(query);
      } else {
        embedding.embedDocs = async chunks => {
          const values = await generate(chunks);
          sent = values[0]!;
          queueMicrotask(() => queueMicrotask(check));
          return values;
        };
        if (route === "upsert") await port.upsert([doc(0)]);
        else await port.rebuildFromDocuments([doc(0)]);
        expect(Number.isNaN(sent[0])).toBe(true);
        const row = (await store.db.query<{embedding:Uint8Array}>("SELECT embedding FROM retrieval_chunks LIMIT 1")).rows[0]!;
        expect(Number.isFinite(new DataView(row.embedding.buffer, row.embedding.byteOffset).getFloat32(0, true))).toBe(true);
        if (route === "rebuild") {
          await port.rebuildFromDocuments([doc(0)]);
          expect(embedding.calls).toBe(1);
        }
      }
    } finally { await port.close(); f.cleanup(); }
  });
}


class NativeBytes extends FixtureEmbeddingPort {
  readonly countTokens: (text: string) => number = Buffer.byteLength;
  constructor() {super({...FIXTURE_SPACE,tokenizer_id:"fixture:bytes", chunk:{tokens:96,overlap:8}});}
}

for (const kind of ["byte","words","custom"] as const) {
  test("only exact built-in replays skip repeated chunking and TEMP row writes: " + kind, async () => {
    const f=temporaryPortContext();
    const embedding=kind==="byte" ? new NativeBytes() : kind==="custom" ? new Bytes() : new FixtureEmbeddingPort();
    const port=await openEmbeddedRetrievalPort(f.ctx,{embedding});
    const chunks=spyOn(port as unknown as {countDocChunks:(doc:RetrievalDoc)=>number},"countDocChunks");
    const docs=Array.from({length:1_013},(_,i)=>doc(i));
    const store=(port as unknown as {store:SqlStore}).store;
    const publishedRows=async()=> {
      const row=(await store.db.query<{changes:number}>("SELECT total_changes() AS changes")).rows[0]!;
      return row.changes;
    };
    try {
      await port.rebuildFromDocuments(docs);
      expect(chunks.mock.calls.length).toBe(docs.length);
      chunks.mockClear();
      const before=await publishedRows();
      let granted=0;
      await port.rebuildFromDocuments(docs,{assertCurrent:()=>{granted++;}});
      expect(granted).toBeGreaterThan(0);
      if(kind==="custom") {
        expect(chunks.mock.calls.length).toBe(docs.length);
        return;
      }
      expect(chunks.mock.calls.length).toBe(0);
      expect((await publishedRows())-before).toBeLessThan(32);
      // A late mismatch must materialize the full earlier prefix. The
      // published checkpoint must remain usable after a failed model call.
      const edited=docs.slice();
      edited[1_001]={...docs[1_001]!,text:"Borage replacement"};
      edited[1_008]={...docs[1_008]!,text:"Clover replacement"};
      embedding.failAfter=embedding.calls;
      await expect(port.rebuildFromDocuments(edited)).rejects.toThrow();
      expect(chunks.mock.calls.length).toBe(13);
      embedding.failAfter=null;
      await port.rebuildFromDocuments(edited);
      expect((await port.verifyAbsent([docs[0]!.doc_id])).found).toEqual([docs[0]!.doc_id]);
      expect((await port.verifyAbsent([docs[501]!.doc_id])).found).toEqual([docs[501]!.doc_id]);
      const search=async(text:string)=>(await port.search({...SYNTHETIC_QUERY,text,mode:"lexical",ceiling:"personal"})).hits;
      expect((await search("Borage")).map(h=>h.doc_id)).toEqual([edited[1_001]!.doc_id]);
      await port.rebuildFromDocuments(edited.slice(0,500));
      expect((await search("Borage")).length).toBe(0);
      expect((await port.verifyAbsent([docs[0]!.doc_id])).found).toHaveLength(1);
    } finally {chunks.mockRestore();await port.close();f.cleanup();}
  });
}

test("a deferred prefix never retains caller-owned objects and charges duplicate inputs", async () => {
  const f=temporaryPortContext();
  const port=await openEmbeddedRetrievalPort(f.ctx,{embedding:new NativeBytes()});
  try {
    const docs=Array.from({length:501},(_,i)=>doc(i));
    await port.rebuildFromDocuments(docs);
    const first={...docs[0]!};
    async function* changes(){
      yield first;
      first.text="altered after yield";
      first.provenance=["event:after-yield"];
      yield* docs.slice(1,500);
      yield {...docs[500]!,text:"changed tail"};
    }
    await port.rebuildFromDocuments(changes());
    expect((await port.verifyProvenanceAbsent(["after-yield"])).found).toEqual([]);
    expect((await port.verifyProvenanceAbsent(["proof-0"])).found).toEqual(["proof-0"]);
    await expect(port.rebuildFromDocuments([...docs,...Array(4_500).fill(doc(0))])).rejects.toThrow();
    expect((await port.verifyProvenanceAbsent(["proof-500"])).found).toEqual(["proof-500"]);
  } finally {await port.close();f.cleanup();}
});

test("a flushed replay prefix and an overwritten ID preserve last-write-wins without lending a new proof", async () => {
  const f = temporaryPortContext();
  const embedding = new NativeBytes();
  const port = await openEmbeddedRetrievalPort(f.ctx, { embedding });
  const retained = spyOn(SqlStore.prototype, "stageRetainedRebuildBatch");
  try {
    const prefix = "page:" + "a".repeat(960);
    const docs = Array.from({ length: 2_007 }, (_, i) => ({...doc(i), doc_id: prefix + i}));
    const find = async (term: string) => (await port.search({
      ...SYNTHETIC_QUERY, text: term, mode: "lexical", ceiling:"personal",
    })).hits.map(h => h.doc_id);
    await port.rebuildFromDocuments(docs);
    const calls = embedding.calls;
    retained.mockClear();
    await port.rebuildFromDocuments(docs);
    expect(retained.mock.calls.length).toBeGreaterThan(0);
    expect(embedding.calls).toBe(calls);
    // Mismatch in between matching batches. A later unchanged batch wins
    // over the new duplicate, even if its payload was omitted.
    const prior = docs[1_517]!;
    const changed = docs.slice();
    changed[1_111] = {...prior, text: "Magnolia masked."};
    changed[1_130] = {...docs[0]!, text: "Cornflower retained."};
    await port.rebuildFromDocuments(changed);
    expect(await find("Magnolia")).toEqual([]);
    expect(await find("Cornflower")).toEqual([docs[0]!.doc_id]);
    expect((await port.verifyAbsent([docs[1_111]!.doc_id, docs[1_130]!.doc_id])).found).toEqual([]);
    // A duplicated stream is ineligible for replay. Restoring even a
    // single earlier batch must restore its original active payload.
    await port.rebuildFromDocuments(docs.slice(0, 500));
    expect(await find("Cornflower")).toEqual([]);
    expect((await port.verifyAbsent([docs[0]!.doc_id])).found).toEqual([docs[0]!.doc_id]);
    expect((await port.verifyAbsent([prior.doc_id])).found).toEqual([]);
  } finally { retained.mockRestore(); await port.close(); f.cleanup(); }
});

for (const worker of [false, true]) {
  const backend = worker ? "worker" : "direct";
  for (const route of ["generated", "duplicate"] as const) {
    test(`rebuild recovery rejects a stale ${route} vector before it contaminates replacement staging (${backend})`, async () => {
      const f = temporaryPortContext();
      const embedding = new FixtureEmbeddingPort();
      let ready: Promise<void> | undefined;
      const port = await openEmbeddedRetrievalPort(f.ctx, { embedding, embedding_batch_size: 1,
        ...(worker ? { backgroundStartup: (p: Promise<void>) => { ready = p; } } : {}) });
      const store = (port as unknown as { store: SqlStore }).store;
      const old = [0, 1].map(i => ({ ...doc(i), text: "first", title: "Shared" }));
      const next = old.map((d, i) => ({ ...d, text: `replacement${i}` }));
      let replaced = false;
      const replaceStage = async () => {
        const second = await SqlStore.open(f.ctx.data_dir);
        try {
          await second.prepareIncomingRebuildTable();
          await second.stageIncomingRebuildBatch(next.map(d => ({
            doc_id: d.doc_id, doc: JSON.stringify(d), layout: chunkLayoutDigest([d.text]), chunkCount: 1,
          })));
          const space = embedding.space();
          const identity = await second.computeIncomingRebuildIdentity(
            `${space.tokenizer_id}:${space.chunk.tokens}:${space.chunk.overlap}`, null, space);
          await second.transaction(() => second.commitIncomingRebuildStagingIfChanged(identity));
          replaced = true;
        } finally { await second.close(); }
      };
      const generate = embedding.embedDocs.bind(embedding);
      const page = store.incomingRebuildPage.bind(store);
      try {
        await ready;
        if (route === "generated") {
          embedding.embedDocs = async chunks => {
            const vectors = await generate(chunks);
            await replaceStage();
            return vectors;
          };
        } else {
          // The first generated vector is committed. A second destination
          // is still queued for the duplicate-only flush at the end of input.
          store.incomingRebuildPage = async (...args) => {
            const rows = await page(...args);
            if (typeof args[2] === "number" && rows.length === 0) await replaceStage();
            return rows;
          };
        }
        const failure = await port.rebuildFromDocuments(old).catch((error: unknown) => error);
        expect(failure).toMatchObject({ code: "unavailable", retryable: true });
        expect(replaced).toBe(true);
        embedding.embedDocs = generate;
        store.incomingRebuildPage = page;
        embedding.calls = 0;
        await port.rebuildFromDocuments(next);
        expect(embedding.calls).toBe(next.length);
        expect((await port.health()).status).toBe("ready");
      } finally { await port.close(); f.cleanup(); }
    });
  }

  test(`rebuild recovery verifies the saved identity even before the first vector batch (${backend})`, async () => {
    const f = temporaryPortContext();
    const embedding = new FixtureEmbeddingPort();
    let ready: Promise<void> | undefined;
    const port = await openEmbeddedRetrievalPort(f.ctx, { embedding,
      ...(worker ? { backgroundStartup: (p: Promise<void>) => { ready = p; } } : {}) });
    const store = (port as unknown as { store: SqlStore }).store;
    try {
      await ready;
      // This write happens before the post-staging change counter is sampled.
      await store.db.exec(`CREATE TRIGGER replace_stage AFTER INSERT ON retrieval_meta
        WHEN NEW.key = 'rebuild_identity' BEGIN
          UPDATE retrieval_meta SET value = '"other"' WHERE key = NEW.key;
        END`);
      const failure = await port.rebuildFromDocuments([doc(0)]).catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: "unavailable", retryable: true });
      expect(embedding.calls).toBe(0);
      expect(await store.meta("rebuild_identity")).toBeNull();
      await store.db.exec("DROP TRIGGER replace_stage");
      await port.rebuildFromDocuments([doc(0)]);
      expect(embedding.calls).toBeGreaterThan(0);
    } finally { await port.close(); f.cleanup(); }
  });

  test(`rebuild recovery repairs lexical pending layouts and phantom rows before replay (${backend})`, async () => {
    const f = temporaryPortContext();
    const settings = { chunk_tokens: 2, chunk_overlap: 0 };
    let ready: Promise<void> | undefined;
    const options = { ...settings, ...(worker ? { backgroundStartup: (p: Promise<void>) => { ready = p; } } : {}) };
    const port = await openEmbeddedRetrievalPort(f.ctx, options);
    const docs = [0, 1, 2, 3].map(i => ({ ...doc(i), text: "first second third fourth" }));
    try {
      await ready;
      await port.rebuildFromDocuments(docs);
      const before = await state(f.ctx.data_dir);
      await port.injectPhantom(docs[0]!.doc_id);
      const second = await SqlStore.open(f.ctx.data_dir);
      try {
        await second.db.query("DELETE FROM retrieval_chunks WHERE doc_id=?", [docs[1]!.doc_id]);
        const wrong = docs[2]!;
        await second.db.query("UPDATE retrieval_chunks SET body=?, content_hash=? WHERE doc_id=? AND chunk_index=0",
          ["wrong", chunkContentHash("wrong", wrong.title), wrong.doc_id]);
      } finally { await second.close(); }
      await port.rebuildFromDocuments(docs);
      await port.rebuildFromDocuments(docs);
      expect(await port.health()).toMatchObject({ status: "ready", detail: { backlog_depth: 8 } });
      const after = await state(f.ctx.data_dir);
      const stable = docs[3]!.doc_id + "#0";
      expect(after.revisions.get(stable)).toBe(before.revisions.get(stable));
      await port.close();
      const embedding = new FixtureEmbeddingPort({ ...FIXTURE_SPACE, tokenizer_id: "whitespace" });
      const rebound = await openEmbeddedRetrievalPort(f.ctx, { ...options, embedding });
      try {
        await ready;
        expect(await rebound.embedPending()).toEqual({ chunks: 8, documents: 4, remaining: 0 });
        const store = (rebound as unknown as { store: SqlStore }).store;
        expect((await store.db.query("SELECT DISTINCT body FROM retrieval_chunks ORDER BY body")).rows)
          .toEqual([{ body: "first second" }, { body: "third fourth" }]);
      } finally { await rebound.close(); }
    } finally { await port.close(); f.cleanup(); }
  });

  test(`rebuild recovery tolerates a health read after an earlier external commit (${backend})`, async () => {
    const f = temporaryPortContext();
    let ready: Promise<void> | undefined;
    const port = await openEmbeddedRetrievalPort(f.ctx, { embedding: new FixtureEmbeddingPort(),
      ...(worker ? { backgroundStartup: (p: Promise<void>) => { ready = p; } } : {}) });
    try {
      await ready;
      await port.rebuildFromDocuments([doc(0)]);
      await port.health();
      const second = await SqlStore.open(f.ctx.data_dir);
      try { await second.db.query("DELETE FROM retrieval_title_trigrams"); }
      finally { await second.close(); }
      async function* incoming() {
        yield doc(0);
        expect(await port.health()).toMatchObject({ status: "ready", detail: { documents: 1 } });
      }
      await port.rebuildFromDocuments(incoming());
      const store = (port as unknown as { store: SqlStore }).store;
      expect((await store.db.query("SELECT 1 FROM retrieval_title_trigrams LIMIT 1")).rows).toHaveLength(1);
    } finally { await port.close(); f.cleanup(); }
  });
}

for (const worker of [false,true]) test("built-in counters check once before activation and at the final commit, worker="+worker, async()=>{
  const f=temporaryPortContext();
  let ready:Promise<void> | undefined;
  const port=await openEmbeddedRetrievalPort(f.ctx,{embedding:new NativeBytes(),
    ...(worker ? {backgroundStartup: (p:Promise<void>) => { ready = p; }} : {})});
  await ready;
  let checks=0;
  try {
    await port.rebuildFromDocuments([doc(0)],{assertCurrent(){checks++;}});
    expect(checks).toBe(2);
    checks=0;
    const fault=await port.rebuildFromDocuments([doc(1)],{assertCurrent(){
      if (++checks===2) throw new Error("grant withdrawn");
    }}).catch((error: unknown) => error);
    expect(fault).toMatchObject({code:"unavailable"});
    expect(checks).toBe(2);
    // Erasure proofs inspect both the inactive resumable stage and live
    // documents. Neither search surface may see the refused replacement.
    const all=[doc(0).doc_id,doc(1).doc_id];
    expect((await port.verifyAbsent(all)).found).toEqual(all);
    for(const mode of ["lexical","vector"] as const) {
      const result=await port.search({...SYNTHETIC_QUERY,text:"Agrimony",mode,ceiling:"personal"});
      expect(result.hits.map(hit=>hit.doc_id)).toEqual([doc(0).doc_id]);
    }
    await port.rebuildFromDocuments([doc(0)]);
    expect((await port.verifyAbsent(all)).found).toEqual([doc(0).doc_id]);
  } finally {await port.close();f.cleanup();}
});

for (const [label, invalid] of [
  ["unknown label", () => ({ ...doc(2), sensitivity: "constructor" })],
  ["missing subject slot", () => ({ ...doc(2), subjects: Array(1) })],
  ["missing provenance slot", () => ({ ...doc(2), provenance: Array(1) })],
  ["alternate identity", () => ({ ...doc(2), toJSON() { return doc(5); } })],
  ["alternate provenance", () => ({ ...doc(2), provenance: Object.assign(["event:proof-2"], { toJSON() { return []; } }) })],
] as const) {
  test("invalid rebuild does not replace active evidence or charge the model: " + label, async () => {
    const f = temporaryPortContext();
    const embedding = new FixtureEmbeddingPort();
    const port = await openEmbeddedRetrievalPort(f.ctx, { embedding });
    try {
      await port.rebuildFromDocuments([doc(0)]);
      const calls = embedding.calls;
      const failure = await port.rebuildFromDocuments([invalid() as RetrievalDoc]).catch(e => e);
      expect(failure?.code).toBe("config_invalid");
      expect(embedding.calls).toBe(calls);
      expect((await port.verifyAbsent([doc(0).doc_id,doc(2).doc_id,doc(5).doc_id])).found).toEqual([doc(0).doc_id]);
      const rejected = await port.upsert([invalid() as RetrievalDoc]).catch(e => e);
      expect(rejected?.code).toBe("config_invalid");
      expect(embedding.calls).toBe(calls);
      expect((await port.verifyProvenanceAbsent(["proof-0","proof-2"])).found).toEqual(["proof-0"]);
    } finally { await port.close(); f.cleanup(); }
  });
}

test("upsert snapshots authority, identity and both membership lists before giving up control", async () => {
  const f = temporaryPortContext();
  const port = await openEmbeddedRetrievalPort(f.ctx);
  try {
    const raw = { ...doc(3), subjects: ["person:approved"], provenance: ["event:kept"] };
    const pending = port.upsert([raw]);
    raw.subjects[0] = "person:later";
    raw.provenance[0] = "event:lost";
    raw.sensitivity = "private";
    raw.doc_id = doc(4).doc_id;
    await pending;
    const store = (port as unknown as { store: SqlStore }).store;
    const stored = await store.db.query<{doc:string}>("SELECT doc FROM retrieval_docs");
    expect(stored.rows.map(row => JSON.parse(row.doc))).toEqual([
      { ...doc(3), subjects: ["person:approved"], provenance: ["event:kept"] },
    ]);
    expect((await port.verifyProvenanceAbsent(["kept","lost"])).found).toEqual(["kept"]);
  } finally { await port.close(); f.cleanup(); }
});

for (const worker of [false, true]) {
  for (const layer of ["all", "search", "empty"] as const) {
    test(`repair verifies active FTS postings, layer=${layer}, worker=${worker}`, async () => {
      const f = temporaryPortContext();
      const embedding = new NativeBytes();
      let ready: Promise<void> | undefined;
      const open = async () => {
        const port = await openEmbeddedRetrievalPort(f.ctx, { embedding,
          ...(worker ? { backgroundStartup: (p: Promise<void>) => { ready = p; } } : {}) });
        await ready;
        return port;
      };
      // Keep total bytes equal while changing the token count. A stale
      // FTS docsize must not turn a failed clear into an apparent success.
      const fresh = "correctterm fresh copy", stale = "phantomterm stalecopyx";
      const docs = [{ ...doc(1), text: fresh }, doc(2)];
      try {
        const original = await open();
        try { await original.rebuildFromDocuments(docs); } finally { await original.close(); }
        const before = await state(f.ctx.data_dir);
        // Keep the correct stored fields in a disposable image but swap
        // their postings. Row and body comparisons alone cannot see this.
        const raw = openNativeDatabase(f.ctx.data_dir);
        let image: Buffer;
        try {
          raw.db.query("UPDATE retrieval_fts SET body=? WHERE doc_id=?").run(stale, docs[0]!.doc_id);
          image = raw.db.serialize();
          const offset = image.indexOf(stale);
          expect(offset).toBeGreaterThan(0);
          expect(image.lastIndexOf(stale)).toBe(offset);
          expect(image.write(fresh, offset)).toBe(Buffer.byteLength(stale));
        } finally { raw.close(); }
        writeFileSync(raw.dbPath, image);
        embedding.calls = 0;
        const port = await open();
        try {
          const store = (port as unknown as { store: SqlStore }).store;
          const matches = async (term: string) => (await store.db.query(
            "SELECT rowid FROM retrieval_fts WHERE retrieval_fts MATCH ?", [term])).rows.length;
          expect(await matches("phantomterm")).toBe(1);
          expect(await matches("correctterm")).toBe(0);
          if (layer !== "search") {
            const target = layer === "empty" ? [] : docs;
            let checks = 0;
            // Let the worker reply before asking the test runner to match
            // the rejection. A synchronous matcher can starve its channel.
            const refusal = await port.rebuildFromDocuments(target, { assertCurrent() {
              if (++checks === 2) throw new Error("grant withdrawn");
            } }).catch((error: unknown) => error);
            expect(refusal).toMatchObject({ code: "unavailable" });
            expect(checks).toBe(2);
            expect(await matches("phantomterm")).toBe(1);
            expect(await matches("correctterm")).toBe(0);
            await port.rebuildFromDocuments(target);
          } else {
            await port.rebuildLayer("search");
          }
          expect(await matches("phantomterm")).toBe(0);
          expect(await matches("correctterm")).toBe(layer === "empty" ? 0 : 1);
          if (layer === "empty") expect((await store.db.query("SELECT doc_id FROM retrieval_fts")).rows).toEqual([]);
          await store.db.query("INSERT INTO retrieval_fts(retrieval_fts,rank) VALUES('integrity-check',1)");
          expect(embedding.calls).toBe(0);
        } finally { await port.close(); }
        expect((await state(f.ctx.data_dir)).revisions).toEqual(layer === "empty" ? new Map() : before.revisions);
        if (layer === "empty") {
          const reopened = await SqlStore.open(f.ctx.data_dir);
          try {
            expect((await reopened.db.query("SELECT doc_id FROM retrieval_fts")).rows).toEqual([]);
            expect((await reopened.db.query("SELECT doc_id FROM retrieval_title_trigrams")).rows).toEqual([]);
          } finally { await reopened.close(); }
        }
      } finally { f.cleanup(); }
    });
  }

  test("a second writer cannot hide a missing FTS row behind a surplus row, worker=" + worker, async () => {
    const f = temporaryPortContext();
    const embedding = new NativeBytes();
    let ready: Promise<void> | undefined;
    const port = await openEmbeddedRetrievalPort(f.ctx, { embedding,
      ...(worker ? { backgroundStartup: (p: Promise<void>) => { ready = p; } } : {}) });
    const docs = [doc(1), doc(2)];
    try {
      await ready;
      await port.rebuildFromDocuments(docs);
      const writer = await SqlStore.open(f.ctx.data_dir);
      try {
        await writer.db.query("DELETE FROM retrieval_fts WHERE doc_id=?", [docs[0]!.doc_id]);
        await writer.db.query("INSERT INTO retrieval_fts(rowid,doc_id,title,body) SELECT max(rowid)+1,'stray','surplus','phantomterm' FROM retrieval_docs");
      } finally { await writer.close(); }
      embedding.calls = 0;
      const store = (port as unknown as { store: SqlStore }).store;
      const verify = spyOn(store, "verifyRebuildSearch");
      try {
        await port.rebuildFromDocuments(docs);
        expect(embedding.calls).toBe(0);
        expect((await store.db.query("SELECT doc_id FROM retrieval_fts ORDER BY doc_id")).rows)
          .toEqual(docs.map(({ doc_id }) => ({ doc_id })));
        await port.rebuildFromDocuments(docs);
        expect(verify).toHaveBeenCalledTimes(1);

        // A stray at the next rowid must be removed before allocation,
        // even if the same call adds a new document at exactly that rowid.
        await store.db.query("INSERT INTO retrieval_fts(rowid,doc_id,title,body) SELECT max(rowid)+1,'stray','surplus','phantomterm' FROM retrieval_docs");
        await port.rebuildFromDocuments([...docs, doc(3)]);
        expect(verify).toHaveBeenCalledTimes(2);
        expect(embedding.calls).toBe(1);
        expect((await store.db.query("SELECT doc_id FROM retrieval_fts WHERE retrieval_fts MATCH 'phantomterm'")).rows).toEqual([]);
      } finally { verify.mockRestore(); }
    } finally { await port.close(); f.cleanup(); }
  });
}

for (const worker of [false, true]) {
  for (const step of ["staging", "erase"] as const) {
    test(`a failed ${step} statement rolls back the rebuild, worker=${worker}`, async () => {
      const f = temporaryPortContext();
      let ready: Promise<void> | undefined;
      const port = await openEmbeddedRetrievalPort(f.ctx, { embedding: new NativeBytes(),
        ...(worker ? { backgroundStartup: (p: Promise<void>) => { ready = p; } } : {}) });
      const store = (port as unknown as { store: SqlStore }).store;
      try {
        await ready;
        const old = doc(1);
        await port.rebuildFromDocuments([old]);
        const target = step === "staging" ? [doc(2)] : [];
        const event = step === "staging" ? "INSERT ON rebuild_docs" : "DELETE ON retrieval_docs";
        await store.db.exec(`CREATE TEMP TRIGGER stop_rebuild BEFORE ${event}
          BEGIN SELECT RAISE(ABORT, 'fixture blocked one item'); END`);
        const error = await port.rebuildFromDocuments(target).catch((cause: unknown) => cause);
        const rows = async (table: string) => (await store.db.query(`SELECT doc_id FROM ${table} ORDER BY doc_id`)).rows;
        // An activation failure may leave a *complete* stage for retry.
        // A failed staging transaction may never advertise its identity.
        if (step === "staging") {
          expect(await store.meta("rebuild_identity")).toBeNull();
          expect(await rows("rebuild_docs")).toEqual([]);
          expect(await rows("rebuild_doc_provenance")).toEqual([]);
        }
        expect(error).toBeInstanceOf(Error);
        expect(await rows("retrieval_docs")).toEqual([{ doc_id: old.doc_id }]);
        expect(await rows("retrieval_fts")).toEqual([{ doc_id: old.doc_id }]);
        expect((await port.verifyProvenanceAbsent(["proof-1"])).found).toEqual(["proof-1"]);
        await store.db.exec("DROP TRIGGER stop_rebuild");
        await port.rebuildFromDocuments(target);
        const ids = target.map(({ doc_id }) => ({ doc_id }));
        expect(await rows("retrieval_docs")).toEqual(ids);
        expect(await rows("retrieval_fts")).toEqual(ids);
        expect(await store.meta("rebuild_identity")).toBeNull();
        expect((await port.verifyProvenanceAbsent(["proof-1"])).found).toEqual([]);
      } finally { await port.close(); f.cleanup(); }
    });
  }
}
