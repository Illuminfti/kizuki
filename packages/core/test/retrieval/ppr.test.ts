import { describe, expect, test } from "bun:test";
import {
  DEFAULT_PPR_DAMPING,
  DEFAULT_PPR_EPS,
  DEFAULT_PPR_MAX_ITER,
  PPR_MAX_NODES,
  buildSparseTransition,
  decayBfsExpand,
  exceedsPprSizeGate,
  personalizedPageRank,
  runPprWithMatrix,
} from "../../src/retrieval/ppr";
import type { PprEdge } from "../../src/retrieval/ppr";

describe("CSR Personalized PageRank", () => {
  test("buildSparseTransition builds a row-stochastic CSR matrix with sorted nodes and summed parallel edges", () => {
    const edges: PprEdge[] = [
      { from: "b", to: "c", weight: 2 },
      { from: "a", to: "b", weight: 1 },
      { from: "a", to: "b", weight: 3 }, // parallel sum = 4
      { from: "a", to: "c", weight: 1 },
      { from: "a", to: "d", weight: -5 }, // dropped
      { from: "a", to: "e", weight: Number.NaN }, // dropped
    ];
    const m = buildSparseTransition(edges);
    expect(m.nodes).toEqual(["a", "b", "c", "d", "e"]);
    expect(m.hasOutgoing[0]).toBe(1); // a
    expect(m.hasOutgoing[1]).toBe(1); // b
    expect(m.hasOutgoing[2]).toBe(0); // c (dangling)

    // Row a: b has 4/5 = 0.8, c has 1/5 = 0.2
    const startA = m.rowPtr[0]!;
    const endA = m.rowPtr[1]!;
    expect(endA - startA).toBe(2);
    expect(m.colIdx[startA]).toBe(1);
    expect(m.values[startA]).toBeCloseTo(0.8, 5);
    expect(m.colIdx[startA + 1]).toBe(2);
    expect(m.values[startA + 1]).toBeCloseTo(0.2, 5);
  });

  test("conserves total probability mass at 1.0 even with dangling nodes and self-loops", () => {
    const edges: PprEdge[] = [
      { from: "seed", to: "hub", weight: 1 },
      { from: "hub", to: "leaf1", weight: 1 },
      { from: "hub", to: "leaf2", weight: 1 },
      { from: "hub", to: "hub", weight: 0.5 }, // self-loop
    ];
    const res = personalizedPageRank(edges, { seed: 1.0 });
    expect(res.method).toBe("ppr");
    expect(res.nodes).toBe(4);
    expect(res.iterations).toBeLessThanOrEqual(DEFAULT_PPR_MAX_ITER);
    const total = [...res.scores.values()].reduce((acc, v) => acc + v, 0);
    expect(total).toBeCloseTo(1.0, 5);
    expect(res.scores.get("seed")!).toBeGreaterThan(res.scores.get("hub")!);
    expect(res.scores.get("hub")!).toBeGreaterThan(res.scores.get("leaf1")!);
    expect(res.scores.get("leaf1")!).toBeCloseTo(res.scores.get("leaf2")!, 6);
  });

  test("property: PPR scores are byte-identical regardless of input edge insertion order", () => {
    const baseEdges: PprEdge[] = [
      { from: "doc:1", to: "topic:a", weight: 1 },
      { from: "doc:2", to: "topic:a", weight: 1 },
      { from: "doc:2", to: "topic:b", weight: 2 },
      { from: "doc:3", to: "topic:b", weight: 1 },
      { from: "doc:4", to: "topic:c", weight: 1 },
      { from: "topic:a", to: "topic:c", weight: 0.5 },
      { from: "doc:1", to: "doc:3", weight: 0.75 },
    ];
    const seeds = new Map([
      ["doc:1", 0.7],
      ["doc:2", 0.3],
    ]);
    const reference = personalizedPageRank(baseEdges, seeds, {
      damping: DEFAULT_PPR_DAMPING,
      max_iter: DEFAULT_PPR_MAX_ITER,
      eps: DEFAULT_PPR_EPS,
      undirected: true,
    });
    const refEntries = [...reference.scores.entries()];

    let state = 42;
    const nextRand = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state;
    };

    for (let trial = 0; trial < 20; trial += 1) {
      const shuffled = [...baseEdges];
      for (let i = shuffled.length - 1; i > 0; i -= 1) {
        const j = nextRand() % (i + 1);
        const tmp = shuffled[i]!;
        shuffled[i] = shuffled[j]!;
        shuffled[j] = tmp;
      }
      const run = personalizedPageRank(shuffled, seeds, { undirected: true });
      expect([...run.scores.entries()]).toEqual(refEntries);
      expect(run.iterations).toBe(reference.iterations);
    }
  });

  test("uniform fallback handles empty or absent personalization cleanly without throwing", () => {
    const m = buildSparseTransition([
      { from: "a", to: "b" },
      { from: "b", to: "a" },
    ]);
    const res = runPprWithMatrix(m, { missing: 1.0 });
    expect(res.scores.get("a")).toBeCloseTo(0.5, 5);
    expect(res.scores.get("b")).toBeCloseTo(0.5, 5);
  });

  test("exceedsPprSizeGate triggers decay-BFS fallback above max_nodes and honors opt_in override", () => {
    expect(PPR_MAX_NODES).toBe(250_000);
    const edges: PprEdge[] = Array.from({ length: 20 }, (_, i) => ({
      from: `n:${i}`,
      to: `n:${i + 1}`,
    }));
    expect(exceedsPprSizeGate(edges, 10, false)).toBe(true);
    expect(exceedsPprSizeGate(edges, 10, true)).toBe(false);
    expect(exceedsPprSizeGate(edges, 25, false)).toBe(false);

    const fallback = personalizedPageRank(edges, { "n:0": 1 }, { max_nodes: 10, opt_in: false });
    expect(fallback.method).toBe("decay-bfs");
    expect(fallback.scores.get("n:0")!).toBeGreaterThan(fallback.scores.get("n:1")!);
    expect(fallback.scores.get("n:1")!).toBeGreaterThan(fallback.scores.get("n:2")!);
    // Bounded to 2 hops so far-away node n:10 is not expanded.
    expect(fallback.scores.has("n:10")).toBe(false);

    const optedIn = personalizedPageRank(edges, { "n:0": 1 }, { max_nodes: 10, opt_in: true });
    expect(optedIn.method).toBe("ppr");
    expect(optedIn.nodes).toBe(21);
  });

  test("decayBfsExpand is deterministic and normalizes mass to 1.0", () => {
    const edges: PprEdge[] = [
      { from: "root", to: "left", weight: 2 },
      { from: "root", to: "right", weight: 1 },
      { from: "left", to: "deep", weight: 1 },
    ];
    const scores = decayBfsExpand(edges, { root: 1 }, { maxHops: 2, decay: 0.5 });
    const sum = [...scores.values()].reduce((acc, v) => acc + v, 0);
    expect(sum).toBeCloseTo(1.0, 10);
    expect(scores.get("root")!).toBeGreaterThan(scores.get("left")!);
    expect(scores.get("left")!).toBeGreaterThan(scores.get("right")!);
    expect(scores.get("left")!).toBeGreaterThan(scores.get("deep")!);
  });

  test("NativeRetrievalDb handles 32KB trigram queries without SQLITE_MAX_VARIABLE_NUMBER and keeps warm edgeCount exact", () => {
    const { mkdtempSync, rmSync } = require("node:fs") as typeof import("node:fs");
    const { join } = require("node:path") as typeof import("node:path");
    const { tmpdir } = require("node:os") as typeof import("node:os");
    const { NativeRetrievalDb } = require("../../src/retrieval/native-store") as typeof import("../../src/retrieval/native-store");
    const dir = mkdtempSync(join(tmpdir(), "kizuki-native-reg-"));
    try {
      const store = new NativeRetrievalDb(dir);
      try {
        store.initialize();
        store.writeDoc(
          {
            doc_id: "page:alpha",
            kind: "page",
            title: "Quantum Navigation Manual",
            text: "Reference handbook for navigation.",
            sensitivity: "public",
            taint: "clean",
            authority: "owner_authored",
            subjects: ["nav"],
            occurred_at: "2026-04-01T00:00:00.000Z",
            updated_at: "2026-04-01T00:00:00.000Z",
            provenance: ["ev-1"],
          },
          { tokens: 256, overlap: 32 },
        );
        store.writeDoc(
          {
            doc_id: "page:beta",
            kind: "page",
            title: "Orbital Charts",
            text: "Chart reference.",
            sensitivity: "public",
            taint: "clean",
            authority: "owner_authored",
            subjects: ["nav"],
            occurred_at: "2026-04-01T00:00:00.000Z",
            updated_at: "2026-04-01T00:00:00.000Z",
            provenance: ["ev-2"],
          },
          { tokens: 256, overlap: 32 },
        );
        store.rebuildEntityEdges();

        // Warm vs cold transitionMatrix must return identical edgeCount (not 2x colIdx.length).
        const cold = store.transitionMatrix("public");
        const warm = store.transitionMatrix("public");
        expect(warm.edgeCount).toBe(cold.edgeCount);

        // A 20KB query with thousands of unique trigrams must not hit SQLITE_MAX_VARIABLE_NUMBER.
        const longText = Array.from({ length: 1500 }, (_, i) => `tok${i.toString(36)}xyz`).join(" ");
        const hits = store.lexical({
          text: longText,
          mode: "lexical",
          limit: 5,
          ceiling: "public",
          deadline_ms: 5_000,
          scope: {},
        });
        expect(Array.isArray(hits)).toBe(true);
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
