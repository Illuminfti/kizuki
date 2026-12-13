import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EmbeddingSpace } from "../../src/contracts/embedding";
import { retrievalDocumentScope, type RetrievalDoc, type RetrievalDocumentScope, type RetrievalQuery } from "../../src/contracts/retrieval";
import {
  NativeRetrievalDb,
  canonicalJson,
  extractTrigrams,
} from "../../src/retrieval/native-store";

const SPACE: EmbeddingSpace = {
  id: "test:compact@32",
  provider: "test",
  model: "compact",
  dims: 32,
  prompt_query: "q:{q}",
  prompt_doc: "{title}\n{text}",
  tokenizer_id: "whitespace",
  chunk: { tokens: 800, overlap: 120 },
};

function syntheticVec(seed: number, dims = 32): Float32Array {
  const vec = new Float32Array(dims);
  let state = (seed * 2654435761 + 1013904223) >>> 0;
  for (let i = 0; i < dims; i += 1) {
    state = (state * 1664525 + 1013904223) >>> 0;
    vec[i] = ((state & 0xffff) / 0xffff) * 2 - 1;
  }
  return vec;
}

function makeDoc(i: number, overrides: Partial<RetrievalDoc> = {}): RetrievalDoc {
  const kinds = ["page", "claim", "event"] as const;
  const sens = ["public", "personal", "private"] as const;
  const kind = overrides.kind ?? kinds[i % 3]!;
  return {
    doc_id: `${kind}:perf-${String(i).padStart(4, "0")}`,
    kind,
    title: `Record ${i} Alpha Topic ${i % 13}`,
    text: `Compact slab retrieval verification document ${i} covering quantization and scope filtering.`,
    sensitivity: sens[i % 3]!,
    taint: "clean",
    authority: "connector_evidence",
    subjects: [`topic:t${i % 13}`, `person:p${i % 19}`],
    provenance: [`event:ev-${i}`, `event:ev-${i}`],
    occurred_at: `2026-08-${String((i % 28) + 1).padStart(2, "0")}T09:00:00.000Z`,
    updated_at: "2026-09-02T12:00:00.000Z",
    ...overrides,
  };
}

describe("NativeRetrievalDb large-corpus & streaming optimizations", () => {
  test("CompactInt8Slab matches NormalizedVectorSlab on scores, scope filters, zero-query, and includeVectors", () => {
    const dirFull = mkdtempSync(join(tmpdir(), "kizuki-slab-full-"));
    const dirCompact = mkdtempSync(join(tmpdir(), "kizuki-slab-compact-"));
    try {
      const fullDb = new NativeRetrievalDb(dirFull, { compactSlabBytes: 64 * 1024 * 1024 });
      const compactDb = new NativeRetrievalDb(dirCompact, { compactSlabBytes: 1 });
      fullDb.initialize();
      compactDb.initialize();

      const docs = Array.from({ length: 120 }, (_, i) => makeDoc(i));
      const now = "2026-09-02T12:00:00.000Z";
      for (const store of [fullDb, compactDb]) {
        store.transaction(() => {
          store.ensureSpace(SPACE);
          for (const doc of docs) {
            store.writeDoc(doc, { tokens: 800, overlap: 120, mode: "plain" }, { knownEmpty: true });
          }
          const pending = store.pending(200);
          store.persistEmbeddings(
            pending.map((row) => ({
              chunk_id: row.chunk_id,
              revision: row.revision,
              content_hash: row.content_hash,
              vector: syntheticVec(Number(row.doc_id.slice(-4))),
            })),
            SPACE,
            now,
          );
        });
      }

      const queryVec = syntheticVec(42);
      const queries: RetrievalQuery[] = [
        { text: "quantization", mode: "vector", scope: {}, ceiling: "private", limit: 10, deadline_ms: 5000 },
        { text: "quantization", mode: "vector", scope: { kinds: ["page"] }, ceiling: "public", limit: 10, deadline_ms: 5000 },
        {
          text: "quantization",
          mode: "vector",
          scope: { since: "2026-08-10T00:00:00.000Z", until: "2026-08-20T00:00:00.000Z" },
          ceiling: "personal",
          limit: 10,
          deadline_ms: 5000,
        },
        { text: "quantization", mode: "vector", scope: { subjects: ["topic:t5"] }, ceiling: "private", limit: 10, deadline_ms: 5000 },
      ];

      for (const query of queries) {
        const fullRes = fullDb.vector(query, queryVec, SPACE, undefined, true);
        const compactRes = compactDb.vector(query, queryVec, SPACE, undefined, true);
        expect(compactRes.usedInt8Prefilter).toBe(true);
        expect(compactRes.evaluated).toBe(fullRes.evaluated);
        expect(compactRes.rows.map((r) => r.doc.doc_id)).toEqual(fullRes.rows.map((r) => r.doc.doc_id));
        for (let i = 0; i < fullRes.rows.length; i += 1) {
          expect(compactRes.rows[i]!.score).toBeCloseTo(fullRes.rows[i]!.score, 5);
          expect(compactRes.rows[i]!.vector?.length).toBe(SPACE.dims);
        }
      }

      // Zero query vector returns deterministic doc_id ASC order with score 0.
      const zeroVec = new Float32Array(SPACE.dims);
      const fullZero = fullDb.vector(queries[0]!, zeroVec, SPACE);
      const compactZero = compactDb.vector(queries[0]!, zeroVec, SPACE);
      expect(compactZero.evaluated).toBe(fullZero.evaluated);
      expect(compactZero.rows.map((r) => r.doc.doc_id)).toEqual(fullZero.rows.map((r) => r.doc.doc_id));

      fullDb.close();
      compactDb.close();
    } finally {
      rmSync(dirFull, { recursive: true, force: true });
      rmSync(dirCompact, { recursive: true, force: true });
    }
  });

  test("pure-SQL rebuild staging, provenance dedup, UPDATE FROM apply, and paginated FTS/edge rebuilds work identically", () => {
    const dir = mkdtempSync(join(tmpdir(), "kizuki-stage-sql-"));
    try {
      const store = new NativeRetrievalDb(dir);
      store.initialize();

      const docs = [
        makeDoc(0, { provenance: ["ev-a", "ev-b", "ev-a"], subjects: ["person:ada", "person:ada", "topic:math"] }),
        makeDoc(1, { provenance: [], subjects: [] }),
        makeDoc(2, { title: "Café Über naïve 42_bar", provenance: ["event:ev-c"] }),
      ];

      store.prepareIncomingRebuildTable();
      store.stageIncomingRebuildBatch(docs.map((d) => ({ doc_id: d.doc_id, doc: JSON.stringify(d) })));
      const identity = store.computeIncomingRebuildIdentity("whitespace:800:120", "snap-1", SPACE);
      expect(store.transaction(() => store.commitIncomingRebuildStagingIfChanged(identity))).toBe(true);
      expect(store.transaction(() => store.commitIncomingRebuildStagingIfChanged(identity))).toBe(false);

      // Provenance staging deduplicated ev-a and handled empty provenance array.
      const stagedProvs = store.queryRows<{ prov: string; doc_id: string }>(
        "SELECT prov, doc_id FROM rebuild_doc_provenance ORDER BY doc_id, prov",
      ).rows;
      expect(stagedProvs).toEqual([
        { doc_id: docs[2]!.doc_id, prov: "event:ev-c" },
        { doc_id: docs[0]!.doc_id, prov: "ev-a" },
        { doc_id: docs[0]!.doc_id, prov: "ev-b" },
      ]);

      store.transaction(() => {
        store.insertRebuildVectors(
          docs.map((d, idx) => ({ chunk_id: `${d.doc_id}#0`, doc_id: d.doc_id, vector: syntheticVec(idx + 1) })),
        );
        for (const doc of docs) store.writeDoc(doc, { tokens: 800, overlap: 120, mode: "plain" }, { knownEmpty: true });
        store.applyRebuildVectorsToChunks(SPACE, "2026-09-02T12:00:00.000Z");
        store.setMeta("space", SPACE);
        store.clearRebuildStaging();
      });

      expect(store.hasPending()).toBe(false);
      expect(store.healthCounts().documents).toBe(3);

      // Paginated rebuildFtsIndex and rebuildEntityEdges preserve lexical, trigram, and graph lookup.
      store.transaction(() => {
        store.rebuildFtsIndex();
        store.rebuildEntityEdges();
      });
      const lex = store.lexical({ text: "Café", mode: "lexical", scope: {}, ceiling: "private", limit: 10, deadline_ms: 5000 });
      expect(lex.map((r) => r.doc.doc_id)).toContain(docs[2]!.doc_id);
      const edges = store.edges("private");
      expect(edges.map((e) => `${e.from}->${e.to}`).sort()).toEqual([
        `${docs[2]!.doc_id}->person:p2`,
        `${docs[2]!.doc_id}->topic:t2`,
        `${docs[0]!.doc_id}->person:ada`,
        `${docs[0]!.doc_id}->topic:math`,
      ]);

      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("extractTrigrams ASCII fast-path matches Unicode reference on diverse inputs", () => {
    const reference = (text: string): string[] => {
      const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu);
      if (words === null || words.length === 0) return [];
      const set = new Set<string>();
      for (const word of words) {
        const padded = `  ${word} `;
        for (let i = 0; i <= padded.length - 3; i += 1) set.add(padded.slice(i, i + 3));
      }
      return [...set];
    };
    for (const sample of [
      "",
      "   ",
      "a",
      "Bench Record 42 Topic 7",
      "foo_bar-baz/qux:123!",
      "UPPER lower MiXeD 09",
      "Café naïve über 日本語 42",
      "---...___",
    ]) {
      expect(extractTrigrams(sample)).toEqual(reference(sample));
    }

    // Verify canonicalJson parity on sorted keys.
    const doc = makeDoc(5);
    const { title: _t, text: _b, ...meta } = doc;
    expect(canonicalJson(meta)).toContain('"authority":"connector_evidence"');
    expect(canonicalJson(doc)).toContain('"updated_at":"2026-09-02T12:00:00.000Z"');
  });

  test("resolveAllowedDocIds fast-path matches canonicalJson across >500 docs and extra metadata keys", () => {
    const dir = mkdtempSync(join(tmpdir(), "kizuki-native-scope-"));
    try {
      const store = new NativeRetrievalDb(dir);
      store.initialize();

      const docs: RetrievalDoc[] = [];
      for (let i = 0; i < 620; i += 1) {
        docs.push(makeDoc(i, { kind: "event", sensitivity: i % 3 === 0 ? "public" : "personal" }));
      }
      const extraDoc = {
        ...makeDoc(999, { kind: "event", sensitivity: "public" }),
        custom_ext: { z: 1, a: 2 },
      } as RetrievalDoc;
      docs.push(extraDoc);

      store.transaction(() => {
        for (const doc of docs) store.writeDoc(doc, { tokens: 800, overlap: 120, mode: "plain" }, { knownEmpty: true });
      });

      const scopes: RetrievalDocumentScope[] = docs.map((doc) => {
        const base = retrievalDocumentScope(doc);
        if (doc.doc_id === extraDoc.doc_id) {
          return {
            ...base,
            metadata: { ...base.metadata, custom_ext: { a: 2, z: 1 } } as RetrievalDocumentScope["metadata"],
          };
        }
        return base;
      });
      // Tamper one scope's text hash and one scope's provenance to confirm strict verification.
      const tamperedHashId = scopes[10]!.doc_id;
      scopes[10] = { ...scopes[10]!, text_sha256: "0".repeat(64) };
      const tamperedProvId = scopes[550]!.doc_id;
      scopes[550] = { ...scopes[550]!, metadata: { ...scopes[550]!.metadata, provenance: ["ev-forged"] } };

      const allowed = store.resolveAllowedDocIds({
        text: "retrieval",
        mode: "lexical",
        scope: { kinds: ["event"], documents: scopes },
        ceiling: "personal",
        limit: 20,
        deadline_ms: 5000,
      });
      expect(allowed).not.toBeNull();
      expect(allowed!.size).toBe(docs.length - 2);
      expect(allowed!.has(extraDoc.doc_id)).toBe(true);
      expect(allowed!.has(tamperedHashId)).toBe(false);
      expect(allowed!.has(tamperedProvId)).toBe(false);

      // Subject filter works identically with fast-path metadata subjects.
      const subjectAllowed = store.resolveAllowedDocIds({
        text: "retrieval",
        mode: "lexical",
        scope: { kinds: ["event"], subjects: ["person:p0"], documents: scopes },
        ceiling: "personal",
        limit: 20,
        deadline_ms: 5000,
      });
      expect(subjectAllowed).not.toBeNull();
      expect(subjectAllowed!.size).toBeGreaterThan(0);
      for (const id of subjectAllowed!) {
        const matched = docs.find((d) => d.doc_id === id);
        expect(matched?.subjects).toContain("person:p0");
      }

      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
