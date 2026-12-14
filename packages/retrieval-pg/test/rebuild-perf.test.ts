import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RetrievalDoc } from "@kizuki/core";
import { openEmbeddedRetrievalPort } from "../src/index";
import { FIXTURE_SPACE, FixtureEmbeddingPort, SYNTHETIC_DOCS, SYNTHETIC_QUERY, temporaryPortContext } from "./helpers";

setDefaultTimeout(60_000);

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function makeDoc(id: string, overrides: Partial<RetrievalDoc> = {}): RetrievalDoc {
  return {
    ...SYNTHETIC_DOCS[0]!,
    doc_id: id,
    title: `Title ${id}`,
    text: `Body text for ${id} discussing retrieval indexing and graph state.`,
    subjects: ["person:grace"],
    provenance: [`event:${id}`],
    ...overrides,
  };
}

describe("differential rebuild, metadata-only updates, and batched reuse", () => {
  test("warm unchanged, metadata-only, partial edit/delete/add, and phantom-repair rebuilds stay exact", async () => {
    const f = temporaryPortContext();
    cleanups.push(f.cleanup);
    const embedding = new FixtureEmbeddingPort({ ...FIXTURE_SPACE, chunk: { tokens: 100, overlap: 0 } });
    (embedding as unknown as { batch_size: number }).batch_size = 16;
    const port = await openEmbeddedRetrievalPort(f.ctx, {
      embedding,
      chunk_tokens: 100,
      chunk_overlap: 0,
      max_text_bytes: 2 * 1024 * 1024,
    });
    cleanups.unshift(() => port.close());

    const base = Array.from({ length: 40 }, (_, i) => makeDoc(`page:d-${String(i).padStart(2, "0")}`));
    await port.rebuildFromDocuments(base);
    expect(embedding.calls).toBe(40);

    // 1. Trigger a capacity refusal, then confirm unchanged warm rebuild clears it with 0 embed calls.
    await expect(port.upsert([makeDoc("page:huge", { text: "x".repeat(3 * 1024 * 1024) })])).rejects.toMatchObject({
      code: "budget_exhausted",
    });
    expect(JSON.parse(readFileSync(join(f.ctx.data_dir, "engine.json"), "utf8")).refusal).toBeDefined();

    embedding.calls = 0;
    await port.rebuildFromDocuments(base);
    expect(embedding.calls).toBe(0);
    expect(JSON.parse(readFileSync(join(f.ctx.data_dir, "engine.json"), "utf8")).refusal).toBeUndefined();

    // 2. Metadata-only edit (sensitivity + subjects changed, title/text unchanged): 0 embed calls, updates ceiling & graph.
    const metaEdited = base.map((d, i) =>
      i === 0 ? { ...d, sensitivity: "public" as const, subjects: ["topic:promoted"] } : d,
    );
    embedding.calls = 0;
    await port.rebuildFromDocuments(metaEdited);
    expect(embedding.calls).toBe(0);
    const publicVec = await port.search({ ...SYNTHETIC_QUERY, mode: "vector", text: "retrieval indexing", scope: {}, ceiling: "public" });
    expect(publicVec.hits.map((h) => h.doc_id)).toEqual(["page:d-00"]);
    const graph = await port.neighbors({ entity_id: "topic:promoted" }, { hops: 1, limit: 10, ceiling: "public" });
    expect(graph.edges.map((e) => e.from)).toEqual(["page:d-00"]);

    // 3. Partial diff: remove 2 docs, edit 2 docs, add 2 docs -> embeds only the 4 edited/added docs.
    const delta = [
      ...metaEdited.slice(2).map((d, idx) => (idx < 2 ? { ...d, text: `${d.text} revised v2` } : d)),
      makeDoc("page:added-1", { text: "brand new alpha evidence" }),
      makeDoc("page:added-2", { text: "brand new beta evidence" }),
    ];
    embedding.calls = 0;
    await port.rebuildFromDocuments(delta);
    expect(embedding.calls).toBe(4);
    expect((await port.verifyAbsent(["page:d-00", "page:d-01"])).found).toEqual([]);
    expect((await port.search({ ...SYNTHETIC_QUERY, mode: "hybrid", text: "revised v2", scope: {}, ceiling: "private" })).hits.length).toBeGreaterThanOrEqual(2);
    expect((await port.search({ ...SYNTHETIC_QUERY, mode: "vector", text: "brand new alpha", scope: {}, ceiling: "private" })).hits.map((h) => h.doc_id)).toContain("page:added-1");

    // 4. Phantom repair: inject phantom on one doc -> rebuild re-embeds only that 1 doc and restores ready health.
    await port.injectPhantom("page:added-1");
    expect((await port.health()).status).toBe("unavailable");
    embedding.calls = 0;
    await port.rebuildFromDocuments(delta);
    expect(embedding.calls).toBe(1);
    expect((await port.health()).status).toBe("ready");
  });

  test("custom countTokens same-space warm rebuild uses batched reuse with zero redundant embeds", async () => {
    const f = temporaryPortContext();
    cleanups.push(f.cleanup);
    class CustomTokenEmbedding extends FixtureEmbeddingPort {
      countTokens(text: string): number {
        return text.length;
      }
    }
    const embedding = new CustomTokenEmbedding({ ...FIXTURE_SPACE, chunk: { tokens: 200, overlap: 0 } });
    const port = await openEmbeddedRetrievalPort(f.ctx, { embedding, chunk_tokens: 200, chunk_overlap: 0 });
    cleanups.unshift(() => port.close());

    const docs = Array.from({ length: 15 }, (_, i) => makeDoc(`page:tok-${i}`));
    await port.rebuildFromDocuments(docs);
    expect(embedding.calls).toBe(15);

    embedding.calls = 0;
    await port.rebuildFromDocuments([
      ...docs.slice(0, 14),
      { ...docs[14]!, text: "changed body under custom tokenizer" },
    ]);
    expect(embedding.calls).toBe(1);
  });
});
