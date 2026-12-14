import { describe, expect, test } from "bun:test";
import {
  DEFAULT_RRF_K,
  convexMinMaxFusion,
  reciprocalRankFusion,
  weightedRrfFusion,
} from "../../src/retrieval/fusion";
import type { WeightedLane } from "../../src/retrieval/fusion";

describe("fusion primitives", () => {
  test("convexMinMaxFusion normalizes heterogeneous score scales and attributes per-lane scores", () => {
    const fused = convexMinMaxFusion([
      {
        name: "lexical",
        weight: 0.4,
        hits: [
          { doc_id: "page:a", score: 100 },
          { doc_id: "page:b", score: 50 },
          { doc_id: "page:c", score: 0 },
        ],
      },
      {
        name: "vector",
        weight: 0.6,
        hits: [
          { doc_id: "page:b", score: 0.9 },
          { doc_id: "page:a", score: 0.5 },
          { doc_id: "page:d", score: 0.1 },
        ],
      },
    ]);

    // page:b -> 0.4 * 0.5 + 0.6 * 1.0 = 0.8
    // page:a -> 0.4 * 1.0 + 0.6 * 0.5 = 0.7
    // page:c -> 0.4 * 0.0 = 0.0
    // page:d -> 0.6 * 0.0 = 0.0
    expect(fused.map((h) => h.doc_id)).toEqual(["page:b", "page:a", "page:c", "page:d"]);
    expect(fused[0]!.score).toBeCloseTo(0.8, 10);
    expect(fused[0]!.lane_scores).toEqual({ lexical: 0.2, vector: 0.6 });
    expect(fused[1]!.score).toBeCloseTo(0.7, 10);
    expect(fused[1]!.lane_scores).toEqual({ lexical: 0.4, vector: 0.3 });
    // Exact tie at 0.0 breaks ascending on doc_id
    expect(fused[2]!.doc_id).toBe("page:c");
    expect(fused[3]!.doc_id).toBe("page:d");
  });

  test("convexMinMaxFusion applies the 0.5 degenerate-score guard when all scores in a lane are equal", () => {
    const fused = convexMinMaxFusion([
      {
        name: "lexical",
        weight: 0.8,
        hits: [
          { doc_id: "page:z", score: 42 },
          { doc_id: "page:a", score: 42 },
        ],
      },
    ]);
    expect(fused.map((h) => h.doc_id)).toEqual(["page:a", "page:z"]);
    expect(fused[0]!.score).toBeCloseTo(0.4, 10);
    expect(fused[0]!.lane_scores).toEqual({ lexical: 0.4 });
  });

  test("convexMinMaxFusion collapses duplicate doc_ids in one lane to max finite score and ignores zero weights", () => {
    const fused = convexMinMaxFusion([
      {
        name: "lexical",
        weight: 1.0,
        hits: [
          { doc_id: "page:a", score: 1 },
          { doc_id: "page:a", score: 10 },
          { doc_id: "page:b", score: 0 },
          { doc_id: "page:nan", score: Number.NaN },
        ],
      },
      {
        name: "disabled",
        weight: 0,
        hits: [{ doc_id: "page:ignored", score: 999 }],
      },
    ]);
    expect(fused.map((h) => h.doc_id)).toEqual(["page:a", "page:b"]);
    expect(fused[0]!.score).toBeCloseTo(1.0, 10);
    expect(fused[1]!.score).toBeCloseTo(0.0, 10);
  });

  test("weightedRrfFusion applies weight / (k + rank + 1) with deterministic doc_id tie-breaks", () => {
    expect(DEFAULT_RRF_K).toBe(60);
    const fused = weightedRrfFusion(
      [
        {
          name: "lexical",
          weight: 0.3,
          hits: [
            { doc_id: "page:a", score: 10 },
            { doc_id: "page:b", score: 5 },
            { doc_id: "page:a", score: 1 }, // duplicate ignored
          ],
        },
        {
          name: "vector",
          weight: 1.0,
          hits: [
            { doc_id: "page:b", score: 0.95 },
            { doc_id: "page:a", score: 0.85 },
          ],
        },
      ],
      60,
    );

    const expectedB = 0.3 / 62 + 1.0 / 61;
    const expectedA = 0.3 / 61 + 1.0 / 62;
    expect(fused.map((h) => h.doc_id)).toEqual(["page:b", "page:a"]);
    expect(fused[0]!.score).toBeCloseTo(expectedB, 10);
    expect(fused[1]!.score).toBeCloseTo(expectedA, 10);
    expect(fused[0]!.lane_scores["lexical"]).toBeCloseTo(0.3 / 62, 10);
    expect(fused[0]!.lane_scores["vector"]).toBeCloseTo(1.0 / 61, 10);
  });

  test("reciprocalRankFusion breaks equal fused scores ascending on doc_id", () => {
    const fused = reciprocalRankFusion([
      ["page:b", "page:a"],
      ["page:a", "page:b"],
    ]);
    expect(fused.map((h) => h.doc_id)).toEqual(["page:a", "page:b"]);
    expect(fused[0]!.score).toBeCloseTo(fused[1]!.score, 12);
  });

  test("property: convexMinMaxFusion is invariant to lane ordering and bounded by sum of weights", () => {
    let seed = 1337;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    for (let trial = 0; trial < 25; trial += 1) {
      const w1 = 0.1 + rand();
      const w2 = 0.1 + rand();
      const w3 = 0.1 + rand();
      const makeHits = (n: number) =>
        Array.from({ length: n }, (_, i) => ({ doc_id: `doc:${i}`, score: rand() * 100 - 20 }));
      const lanes: WeightedLane[] = [
        { name: "lexical", weight: w1, hits: makeHits(12) },
        { name: "vector", weight: w2, hits: makeHits(12) },
        { name: "graph", weight: w3, hits: makeHits(12) },
      ];
      const forward = convexMinMaxFusion(lanes);
      const reversed = convexMinMaxFusion([...lanes].reverse());

      expect(forward.map((h) => h.doc_id)).toEqual(reversed.map((h) => h.doc_id));
      const maxTotal = w1 + w2 + w3 + 1e-9;
      for (let i = 0; i < forward.length; i += 1) {
        expect(forward[i]!.score).toBeGreaterThanOrEqual(0);
        expect(forward[i]!.score).toBeLessThanOrEqual(maxTotal);
        expect(forward[i]!.score).toBeCloseTo(reversed[i]!.score, 10);
        if (i > 0) {
          expect(forward[i - 1]!.score).toBeGreaterThanOrEqual(forward[i]!.score);
        }
      }
    }
  });
});
