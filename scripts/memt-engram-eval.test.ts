import { describe, expect, test } from "bun:test";
import {
  DEFAULT_WORLD_CONFIG,
  TEST_SEEDS,
  TUNE_SEEDS,
  buildSpace,
  fromUnit,
  generateWorld,
  objectiveDetail,
  toUnit,
  worldFingerprint,
} from "./memt-engram-eval-lib";
import type { ReportLike, WorldConfig } from "./memt-engram-eval-lib";

const SMALL: WorldConfig = {
  ...DEFAULT_WORLD_CONFIG,
  dim: 16,
  topicsPerDomain: 3,
  hotTopics: 4,
  quietTopics: 4,
  bgPerTopic: 6,
  s4Golds: 6,
  s2Groups: 6,
  s3Pairs: 4,
  s6Pairs: 3,
  s6SpuriousPairs: 3,
  livedDays: 30,
};

describe("memt engram eval generator", () => {
  test("is deterministic per seed and differs across seeds", () => {
    const a = worldFingerprint(generateWorld(TUNE_SEEDS[0]!, SMALL));
    const b = worldFingerprint(generateWorld(TUNE_SEEDS[0]!, SMALL));
    const c = worldFingerprint(generateWorld(TUNE_SEEDS[1]!, SMALL));
    expect(a).toBe(b);
    expect(c).not.toBe(a);
  });

  test("tune and test seed sets are disjoint and non-trivial", () => {
    expect(TUNE_SEEDS.length).toBeGreaterThanOrEqual(3);
    expect(TEST_SEEDS.length).toBeGreaterThanOrEqual(3);
    expect(new Set(TUNE_SEEDS).size).toBe(TUNE_SEEDS.length);
    expect(new Set(TEST_SEEDS).size).toBe(TEST_SEEDS.length);
    expect(TUNE_SEEDS.filter((s) => TEST_SEEDS.includes(s))).toEqual([]);
  });

  test("never schedules a use before the engram exists and never evaluates on a lived day", () => {
    const world = generateWorld(TEST_SEEDS[0]!, SMALL);
    const recordDay = new Map(world.engrams.map((e) => [e.key, e.recordDay]));
    for (const task of world.tasks) {
      for (const key of task.useKeys) expect(recordDay.get(key)!).toBeLessThanOrEqual(task.day);
    }
    expect(world.livedCalendarDays).not.toContain(world.evalCalendarDay);
    for (const t of world.tests) expect(recordDay.has(t.goldKey)).toBe(true);
  });
});

describe("memt engram eval objective", () => {
  const report = (over: Record<string, Record<string, number>>, recordUse = true): ReportLike => {
    const base: Record<string, Record<string, number>> = {
      S1: { mrr: 0.7, hitAt1: 0.68 },
      S2: { mrr: 0.3 },
      S3: { mrr: 0.4 },
      S4: { coldHitAt1: 0.66, hotIntrusionAt5: 0.02 },
      S5: { pass: 1 },
      S6: { recallAt5: 0 },
      latency: { p95Ms: 3.5 },
    };
    const aggregate: ReportLike["aggregate"] = {};
    for (const [scenario, metrics] of Object.entries(base)) {
      aggregate[scenario] = {};
      for (const [k, v] of Object.entries({ ...metrics, ...(over[scenario] ?? {}) })) {
        aggregate[scenario]![k] = { mean: v, sd: 0, min: v, max: v };
      }
    }
    aggregate["S6"]!["status"] = recordUse ? "measured" : "not available";
    return { seeds: TUNE_SEEDS, features: { recordUse }, aggregate };
  };

  test("rewards S2/S3/S6 gains and lets a guardrail loss dominate", () => {
    const baseline = report({}, false);
    const better = objectiveDetail(report({ S2: { mrr: 0.6 }, S3: { mrr: 0.6 }, S6: { recallAt5: 0.3 } }), baseline);
    expect(better.score).toBeCloseTo((0.3 + 0.2 + 0.3) / 3, 6);
    expect(better.penalties).toEqual([]);
    const worse = objectiveDetail(
      report({ S2: { mrr: 0.6 }, S3: { mrr: 0.6 }, S6: { recallAt5: 0.3 }, S1: { mrr: 0.6 } }),
      baseline,
    );
    expect(worse.score).toBeLessThan(0);
    expect(worse.penalties.map((p) => p.name)).toContain("S1_mrr");
  });

  test("refuses to compare reports over different seeds", () => {
    expect(() => objectiveDetail(report({}), { ...report({}), seeds: TEST_SEEDS })).toThrow();
  });

  test("climb space skips excluded keys and round-trips values", () => {
    const { space, skipped } = buildSpace({ traceWeight: 0.1, verifiedWeight: 1.2, graceLivedHours: 72, novelKnob: 0.2 });
    expect(skipped).toContain("verifiedWeight");
    expect(space.map((e) => e.key)).toEqual(["graceLivedHours", "novelKnob", "traceWeight"]);
    expect(space.find((e) => e.key === "novelKnob")!.derived).toBe(true);
    for (const e of space) expect(fromUnit(e, toUnit(e, e.defaultValue))).toBeCloseTo(e.defaultValue, 4);
  });
});
