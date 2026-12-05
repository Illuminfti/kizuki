import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runRetrievalConformance } from "../../src/contracts/conformance/retrieval";
import type { Chunk, EmbeddingPort, EmbeddingSpace } from "../../src/contracts/embedding";
import { PortError } from "../../src/contracts/ports";
import type { PortContext, PortDescriptor, PortHealth } from "../../src/contracts/ports";
import {
  DOCUMENT_SCOPE_CAPABILITY,
  MUTATION_FENCE_CAPABILITY,
  PROVENANCE_ERASURE_CAPABILITY,
  retrievalDocumentScope,
  validateRetrievalResult,
} from "../../src/contracts/retrieval";
import type { RetrievalDoc, RetrievalQuery } from "../../src/contracts/retrieval";
import {
  HYBRID_RETRIEVAL_DESCRIPTOR,
  HYBRID_RETRIEVAL_ID,
  createHybridRetrievalPort,
  eraseOwnedHybridGeneration,
} from "../../src/retrieval/hybrid";
import { KIND_BIT, NormalizedVectorSlab } from "../../src/retrieval/vector-index";
import type { VectorSlabEntry } from "../../src/retrieval/vector-index";

const FIXED_NOW = "2026-09-02T12:00:00.000Z";
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const FIXTURE_SPACE: EmbeddingSpace = {
  id: "hybrid-test:hash@16",
  provider: "fixture",
  model: "hash",
  dims: 16,
  prompt_query: "{q}",
  prompt_doc: "{title}\n{text}",
  tokenizer_id: "whitespace",
  chunk: { tokens: 120, overlap: 16 },
};

function hashVec(text: string, dims = 16): Float32Array {
  const v = new Float32Array(dims);
  const terms = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (const term of terms) {
    let h = 2166136261;
    for (let i = 0; i < term.length; i += 1) {
      h ^= term.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    v[h % dims] = (v[h % dims] ?? 0) + 1;
  }
  return v;
}

class CountingEmbedder implements EmbeddingPort {
  readonly descriptor: PortDescriptor = {
    id: "kizuki.embedding.counting",
    kind: "embedding",
    contract: "kizuki.embedding/v1",
    contract_minor: 0,
    supports: ["query", "documents"],
    requires_lease: false,
    optional_package: null,
  };
  docCalls = 0;
  chunksEmbedded = 0;
  queryCalls = 0;

  constructor(private readonly resolved: EmbeddingSpace = FIXTURE_SPACE) {}

  space(): EmbeddingSpace {
    return this.resolved;
  }
  async embedQuery(texts: readonly string[]): Promise<Float32Array[]> {
    this.queryCalls += 1;
    return texts.map((t) => hashVec(t, this.resolved.dims));
  }
  async embedDocs(chunks: readonly Chunk[]): Promise<Float32Array[]> {
    this.docCalls += 1;
    this.chunksEmbedded += chunks.length;
    return chunks.map((c) => hashVec(`${c.title} ${c.text}`, this.resolved.dims));
  }
  async health(): Promise<PortHealth> {
    return { status: "ready", detail: { docCalls: this.docCalls } };
  }
  async close(): Promise<void> {}
}

function makeCtx(): { root: string; ctx: PortContext } {
  const root = mkdtempSync(join(tmpdir(), "kizuki-hybrid-"));
  const vault = join(root, "vault");
  const dataDir = join(vault, ".kizuki", "retrieval", HYBRID_RETRIEVAL_ID);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    ctx: {
      vault_path: vault,
      data_dir: dataDir,
      config: {},
      secrets: async () => "unused",
      clock: () => FIXED_NOW,
      logger: () => {},
    },
  };
}

const DOCS: readonly RetrievalDoc[] = [
  {
    doc_id: "page:grace",
    kind: "page",
    title: "Grace at Acme",
    text: "# Partnerships\nGrace runs partnerships and compiler outreach at Acme.",
    sensitivity: "personal",
    taint: "clean",
    authority: "owner_authored",
    subjects: ["person:grace", "org:acme"],
    provenance: ["event:acme-1"],
    occurred_at: "2026-08-14T09:00:00.000Z",
    updated_at: FIXED_NOW,
  },
  {
    doc_id: "claim:grace-email",
    kind: "claim",
    title: "Grace contact",
    text: "Grace can be reached at grace@acme.test for partnerships.",
    sensitivity: "private",
    taint: "clean",
    authority: "connector_evidence",
    subjects: ["person:grace"],
    provenance: ["event:acme-1"],
    occurred_at: "2026-08-15T09:00:00.000Z",
    updated_at: FIXED_NOW,
  },
  {
    doc_id: "event:unlabeled",
    kind: "event",
    title: "Unlabeled note",
    text: "Grace secret unlabeled note.",
    sensitivity: null,
    taint: "quoted",
    authority: "connector_evidence",
    subjects: ["person:grace"],
    provenance: ["event:unlabeled"],
    occurred_at: "2026-08-16T09:00:00.000Z",
    updated_at: FIXED_NOW,
  },
];

const QUERY: RetrievalQuery = {
  text: "grace",
  mode: "hybrid",
  scope: { kinds: ["page", "claim"], subjects: ["person:grace"] },
  ceiling: "private",
  limit: 10,
  deadline_ms: 2_000,
};

function directoryContainsBytes(dir: string, needle: string): boolean {
  if (!existsSync(dir)) return false;
  const buf = Buffer.from(needle);
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (readFileSync(full).includes(buf)) return true;
  }
  return false;
}

describe("Native Zero-WASM HybridRetrievalPort", () => {
  test("passes full kizuki.retrieval/v1 conformance with vector, graph, erasure, fence, and document-scope", async () => {
    expect(HYBRID_RETRIEVAL_DESCRIPTOR.supports).toEqual([
      "lexical",
      "vector",
      "hybrid",
      "graph",
      PROVENANCE_ERASURE_CAPABILITY,
      MUTATION_FENCE_CAPABILITY,
      DOCUMENT_SCOPE_CAPABILITY,
    ]);

    const report = await runRetrievalConformance({
      descriptor: HYBRID_RETRIEVAL_DESCRIPTOR,
      create: async (ctx) => createHybridRetrievalPort(ctx, { embedding: new CountingEmbedder() }),
      destroy: async (port) => port.close(),
      fixtures: {
        docs: DOCS,
        query: QUERY,
        expected_doc_ids: ["claim:grace-email", "page:grace"],
        delete_ids: ["page:grace"],
      },
    });
    expect(report.failures).toEqual([]);
    expect(report.pass).toBe(true);
  });

  test("returns lane_scores and token-budget transparency counters for both convex and rrf fusion", async () => {
    for (const fusion of ["convex", "rrf"] as const) {
      const { ctx } = makeCtx();
      const embedder = new CountingEmbedder();
      const port = createHybridRetrievalPort(ctx, { embedding: embedder, fusion });
      cleanups.unshift(() => port.close());
      await port.upsert(DOCS);

      const result = await port.search({ ...QUERY, limit: 1 });
      const validated = validateRetrievalResult(result, 1);
      expect(validated.hits).toHaveLength(1);
      expect(validated.hits[0]!.lane_scores).toBeDefined();
      expect(validated.hits[0]!.lane_scores!["lexical"]).toBeGreaterThanOrEqual(0);
      expect(validated.hits[0]!.lane_scores!["vector"]).toBeGreaterThanOrEqual(0);
      expect(validated.hits[0]!.lane_scores!["graph"]).toBeGreaterThan(0);
      expect(validated.candidates_seen).toBe(2);
      expect(validated.dropped).toBe(1);
      expect(validated.tokens_used).toBeGreaterThan(0);
      expect(validated.space).toBe(FIXTURE_SPACE.id);
    }
  });

  test("content-addressed embedding cache avoids redundant embed calls on re-ingest, metadata edits, and duplicate chunks", async () => {
    const { ctx } = makeCtx();
    const embedder = new CountingEmbedder();
    const port = createHybridRetrievalPort(ctx, { embedding: embedder });
    cleanups.unshift(() => port.close());

    await port.upsert([DOCS[0]!]);
    expect(embedder.chunksEmbedded).toBe(1);

    // 1. Exact re-ingest -> 0 embed calls
    await port.upsert([DOCS[0]!]);
    expect(embedder.chunksEmbedded).toBe(1);

    // 2. Metadata/frontmatter-only edit (subjects, authority, updated_at) -> 0 embed calls
    await port.upsert([
      {
        ...DOCS[0]!,
        subjects: ["person:grace", "org:acme", "topic:updated"],
        authority: "owner_correction",
        updated_at: "2026-09-05T00:00:00.000Z",
      },
    ]);
    expect(embedder.chunksEmbedded).toBe(1);

    // 3. Another document with identical title + chunk text -> 0 redundant embed calls (sidecar cache hit!)
    await port.upsert([{ ...DOCS[0]!, doc_id: "page:grace-copy" }]);
    expect(embedder.chunksEmbedded).toBe(1);

    // 4. Editing body text DOES trigger re-embed
    await port.upsert([{ ...DOCS[0]!, text: "# Partnerships\nGrace leads new initiatives." }]);
    expect(embedder.chunksEmbedded).toBe(2);
  });

  test("sensitivity ceiling is fail-closed and hidden docs never affect hits or diagnostics", async () => {
    const { ctx } = makeCtx();
    const embedder = new CountingEmbedder();
    const port = createHybridRetrievalPort(ctx, { embedding: embedder });
    cleanups.unshift(() => port.close());

    const publicDoc: RetrievalDoc = {
      ...DOCS[0]!,
      doc_id: "page:public-compiler",
      title: "Compiler basics",
      text: "Compiler architecture and lexical analysis.",
      sensitivity: "public",
      subjects: ["topic:compiler"],
    };
    await port.upsert([publicDoc]);

    const query: RetrievalQuery = {
      text: "compiler",
      mode: "hybrid",
      scope: {},
      ceiling: "public",
      limit: 5,
      deadline_ms: 2_000,
    };
    const before = await port.search(query);

    // Insert 50 private + unlabeled docs matching "compiler"
    const hidden: RetrievalDoc[] = [
      ...Array.from({ length: 40 }, (_, i) => ({
        ...publicDoc,
        doc_id: `page:private-${i}`,
        sensitivity: "private" as const,
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        ...publicDoc,
        doc_id: `event:unlabeled-${i}`,
        kind: "event" as const,
        sensitivity: null,
      })),
    ];
    await port.upsert(hidden);

    const after = await port.search(query);
    expect(after.hits.map((h) => h.doc_id)).toEqual(["page:public-compiler"]);
    expect(after.candidates_seen).toBe(before.candidates_seen);
    expect(after.dropped).toBe(before.dropped);
    expect(after.hits[0]!.score).toBeCloseTo(before.hits[0]!.score, 8);
  });

  test("document-scope/v1 enforces exact title, text, and metadata hashes", async () => {
    const { ctx } = makeCtx();
    const port = createHybridRetrievalPort(ctx, { embedding: new CountingEmbedder() });
    cleanups.unshift(() => port.close());
    await port.upsert([DOCS[0]!]);

    const matching = await port.search({
      ...QUERY,
      scope: { documents: [retrievalDocumentScope(DOCS[0]!)] },
    });
    expect(matching.hits.map((h) => h.doc_id)).toEqual(["page:grace"]);

    const stale = await port.search({
      ...QUERY,
      scope: { documents: [retrievalDocumentScope({ ...DOCS[0]!, text: "altered body" })] },
    });
    expect(stale.hits).toEqual([]);
  });

  test("provenance-erasure/v1 physically wipes canary bytes from SQLite and returns clean absence proof", async () => {
    const { ctx } = makeCtx();
    const embedder = new CountingEmbedder();
    const port = createHybridRetrievalPort(ctx, { embedding: embedder });
    cleanups.unshift(() => port.close());

    const canary = "HYBRID_PURGE_CANARY_TOKEN_948271";
    await port.upsert([
      { ...DOCS[0]!, doc_id: "page:purge-target", text: canary, provenance: ["event:ev-purge-1"] },
      { ...DOCS[0]!, doc_id: "page:survivor", text: "unrelated survivor", provenance: ["event:ev-keep-1"] },
    ]);

    expect((await port.verifyProvenanceAbsent(["ev-purge-1"])).found).toEqual(["ev-purge-1"]);
    await port.removeByProvenance(["ev-purge-1"]);
    expect((await port.verifyProvenanceAbsent(["ev-purge-1"])).found).toEqual([]);
    expect((await port.verifyAbsent(["page:purge-target", "page:survivor"])).found).toEqual([
      "page:survivor",
    ]);

    // Verify physical absence of canary bytes across retrieval.db, -wal, -shm
    expect(directoryContainsBytes(join(ctx.data_dir, "store"), canary)).toBe(false);
  });

  test("mutation-fence/v1 enforces exclusive custody and eraseOwnedHybridGeneration cleans store", async () => {
    const { ctx } = makeCtx();
    const port = createHybridRetrievalPort(ctx);
    try {
      await port.upsert([DOCS[0]!]);
      const fence = await port.fenceMutations();
      expect(fence.store).toBe(HYBRID_RETRIEVAL_ID);
      expect(() => fence.assertCurrent()).not.toThrow();
      expect(() => createHybridRetrievalPort(ctx)).toThrow(PortError);

      // Replacing writer.lock invalidates custody synchronously
      rmSync(join(ctx.data_dir, "writer.lock"));
      writeFileSync(join(ctx.data_dir, "writer.lock"), "", { mode: 0o600 });
      expect(() => fence.assertCurrent()).toThrow("custody changed");
      await expect(port.upsert([DOCS[1]!])).rejects.toThrow("custody changed");
    } finally {
      await port.close();
    }

    await eraseOwnedHybridGeneration(ctx);
    expect(existsSync(join(ctx.data_dir, "store"))).toBe(false);
  });

  test("NormalizedVectorSlab Int8 pre-filter matches exact Float32 top-10 with high recall and enforces ceiling", () => {
    const dims = 64;
    const count = 12_000;
    let seed = 2026;
    const nextFloat = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return ((seed & 0xffff) / 32768) - 1;
    };
    const makeVec = () => {
      const v = new Float32Array(dims);
      for (let i = 0; i < dims; i += 1) v[i] = nextFloat();
      return v;
    };

    const entries: VectorSlabEntry[] = [];
    for (let i = 0; i < count; i += 1) {
      entries.push({
        chunk_id: `page:d${i}#0`,
        doc_id: `page:d${i}`,
        chunk_index: 0,
        sensitivity: i % 10 === 0 ? -1 : i % 3, // 10% unlabeled (-1)
        kind: "page",
        occurred_at_ms: Number.NaN,
        vector: makeVec(),
      });
    }

    const exactSlab = NormalizedVectorSlab.build(entries, "bench@64", dims, 1, {
      quantizeThreshold: 100_000,
    });
    const int8Slab = NormalizedVectorSlab.build(entries, "bench@64", dims, 1, {
      quantizeThreshold: 10_000,
    });

    const query = makeVec();
    const filter = {
      ceiling: 1, // personal (excludes sensitivity 2 and -1)
      kindMask: KIND_BIT.page | KIND_BIT.event | KIND_BIT.claim,
      sinceMs: null,
      untilMs: null,
      allowedDocIds: null,
    };

    const exact = exactSlab.search(query, filter, 10);
    const approx = int8Slab.search(query, filter, 10);

    expect(exact.usedInt8Prefilter).toBe(false);
    expect(approx.usedInt8Prefilter).toBe(true);
    expect(approx.evaluated).toBe(exact.evaluated);
    expect(approx.hits).toHaveLength(10);

    // Zero sensitivity violations
    for (const hit of approx.hits) {
      expect(entries[hit.index]!.sensitivity).toBeGreaterThanOrEqual(0);
      expect(entries[hit.index]!.sensitivity).toBeLessThanOrEqual(1);
    }

    // Exact rescore over Int8 shortlist should hit 100% (or >= 90%) recall@10
    const exactIds = new Set(exact.hits.map((h) => h.doc_id));
    const overlap = approx.hits.filter((h) => exactIds.has(h.doc_id)).length;
    expect(overlap).toBeGreaterThanOrEqual(9);
  });
});
