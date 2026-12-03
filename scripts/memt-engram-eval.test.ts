import { describe, expect, test } from "bun:test";
import {
  BUSY_ELSEWHERE_LIMIT,
  DEFAULT_WORLD_CONFIG,
  FINAL_SEEDS,
  LIFECYCLE_TOLERANCE,
  TEST_SEEDS,
  TUNE_SEEDS,
  buildSpace,
  fromUnit,
  generateWorld,
  mixedObjectiveDetail,
  objectiveDetail,
  toUnit,
  worldConfigFor,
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

  test("tune, test and final seed sets are disjoint and non-trivial", () => {
    const sets = [TUNE_SEEDS, TEST_SEEDS, FINAL_SEEDS];
    for (const set of sets) {
      expect(set.length).toBeGreaterThanOrEqual(3);
      expect(new Set(set).size).toBe(set.length);
    }
    expect(new Set(sets.flat()).size).toBe(sets.flat().length);
  });

  test("the shared world deals the same content into shared scopes and adds always-on bots", () => {
    const config = { ...SMALL, sharedScopes: 4, bots: [{ firstHour: 0, lastHour: 23 }, { firstHour: 8, lastHour: 20 }] };
    const plain = generateWorld(TUNE_SEEDS[0]!, SMALL);
    const shared = generateWorld(TUNE_SEEDS[0]!, config);
    expect(plain.bots).toEqual([]);
    expect(new Set(plain.engrams.map((e) => e.scope)).size).toBe(plain.engrams.length > 0 ? 24 : 0);
    const bots = shared.engrams.filter((e) => e.kind === "bot");
    expect(shared.engrams.filter((e) => e.kind !== "bot").map(({ scope: _scope, ...rest }) => rest)).toEqual(
      plain.engrams.map(({ scope: _scope, ...rest }) => rest),
    );
    expect(shared.tasks).toEqual(plain.tasks);
    expect(shared.tests).toEqual(plain.tests);
    expect([...new Set(shared.engrams.map((e) => e.scope))].sort()).toEqual(["g0", "g1", "g2", "g3"]);
    const scopeOfTopic = new Map<number, string>();
    for (const e of shared.engrams) {
      if (e.kind === "bot") continue;
      expect(scopeOfTopic.get(e.topic) ?? e.scope).toBe(e.scope);
      scopeOfTopic.set(e.topic, e.scope);
    }
    expect(shared.bots.map((b) => [b.scope, b.keys.length, b.firstHour, b.lastHour])).toEqual([
      ["g0", SMALL.engramsPerBot, 0, 23],
      ["g1", SMALL.engramsPerBot, 8, 20],
    ]);
    expect(bots.map((e) => e.key).sort()).toEqual(shared.bots.flatMap((b) => b.keys).sort());
    expect(worldFingerprint(shared)).not.toBe(worldFingerprint(plain));
    expect(() => generateWorld(TUNE_SEEDS[0]!, { ...SMALL, bots: config.bots })).toThrow();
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
    for (const scenario of new Set([...Object.keys(base), ...Object.keys(over)])) {
      aggregate[scenario] = {};
      for (const [k, v] of Object.entries({ ...base[scenario], ...over[scenario] })) {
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

  test("refuses to compare reports over different seeds or worlds", () => {
    expect(() => objectiveDetail(report({}), { ...report({}), seeds: TEST_SEEDS })).toThrow();
    expect(() => objectiveDetail({ ...report({}), harness: { world: "s2-noisy" } }, report({}))).toThrow();
  });

  test("the latency guard can be dropped for parameter climbs, and only the latency guard", () => {
    const slow = report({ latency: { p95Ms: 50 }, S1: { mrr: 0.6 } });
    const guarded = objectiveDetail(slow, report({}, false));
    expect(guarded.penalties.map((p) => p.name).sort()).toEqual(["S1_mrr", "latency_p95"]);
    const unguarded = objectiveDetail(slow, report({}, false), { latencyGuard: false });
    expect(unguarded.penalties.map((p) => p.name)).toEqual(["S1_mrr"]);
  });

  test("world variants change only what they name, and the default world is the default config", () => {
    expect(worldConfigFor("default")).toEqual(DEFAULT_WORLD_CONFIG);
    expect(worldConfigFor("s2-noisy")).toEqual({ ...DEFAULT_WORLD_CONFIG, s2UsesPerGroup: 2, s2UseNoise: 0.4 });
    expect(() => worldConfigFor("nope")).toThrow();
    const noisy = generateWorld(TUNE_SEEDS[0]!, { ...SMALL, s2UsesPerGroup: 2, s2UseNoise: 0.4 });
    const perGroup = new Map<string, number>();
    for (const t of noisy.tasks) {
      if (t.kind === "search-use" && t.scenario === "S2") perGroup.set(t.useKeys[0]!, (perGroup.get(t.useKeys[0]!) ?? 0) + 1);
    }
    expect([...perGroup.values()].every((n) => n <= 2)).toBe(true);
  });

  test("lifecycle and busy-elsewhere guards are absolute and apply only where measured", () => {
    const baseline = report({}, false);
    const measured = (lifecycle: Record<string, number>, s5: Record<string, number>) =>
      report({ lifecycle: { recentlyUsedN: 10, shortFadeShare: 0, recentlyUsedActiveShare: 1, ...lifecycle }, S5: { pass: 1, ...s5 } });
    expect(objectiveDetail(measured({}, {}), baseline).penalties).toEqual([]);
    expect(objectiveDetail(report({ lifecycle: { shortFadeShare: -1, recentlyUsedActiveShare: -1 } }), baseline).penalties).toEqual([]);
    const names = (r: ReportLike) => objectiveDetail(r, baseline).penalties.map((p) => p.name).sort();
    expect(names(measured({ shortFadeShare: LIFECYCLE_TOLERANCE + 0.01 }, {}))).toEqual(["lifecycle_shortFade"]);
    expect(names(measured({ recentlyUsedActiveShare: 1 - LIFECYCLE_TOLERANCE - 0.01 }, {}))).toEqual([
      "lifecycle_recentlyUsedActive",
    ]);
    expect(names(measured({ recentlyUsedN: 0, recentlyUsedActiveShare: 0 }, {}))).toEqual([]);
    expect(
      names(measured({}, { busyElsewhereStateChangedShare: BUSY_ELSEWHERE_LIMIT + 0.01, busyElsewhereS1ChangedShare: 0.5 })),
    ).toEqual(["busyElsewhere_S1", "busyElsewhere_state"]);
  });

  test("a mixed objective averages gains across worlds and keeps every world's penalties", () => {
    const inWorld = (world: string, r: ReportLike): ReportLike => ({ ...r, harness: { world } });
    const pairs = [
      { report: inWorld("default", report({ S2: { mrr: 0.5 } })), baseline: inWorld("default", report({}, false)) },
      {
        report: inWorld("shared", report({ S2: { mrr: 0.4 }, S1: { mrr: 0.6 } })),
        baseline: inWorld("shared", report({}, false)),
      },
    ];
    const mixed = mixedObjectiveDetail(pairs);
    expect(mixed.gains["S2_mrr"]).toBeCloseTo(0.15, 12);
    expect(mixed.penalties.map((p) => p.name)).toEqual(["shared:S1_mrr"]);
    const each = pairs.map((p) => objectiveDetail(p.report, p.baseline));
    const meanGain = Object.keys(mixed.gains).reduce((acc, k) => acc + mixed.gains[k]!, 0) / Object.keys(mixed.gains).length;
    expect(mixed.score).toBeCloseTo(meanGain - each[1]!.penalties[0]!.penalty, 12);
    expect(mixedObjectiveDetail([pairs[0]!])).toEqual(each[0]!);
  });

  test("climb space skips excluded keys and round-trips values", () => {
    const { space, skipped } = buildSpace({
      tieMargin: 0.1,
      verifiedWeight: 1.2,
      decayRate: 0.006,
      graceLivedHours: 72,
      novelKnob: 0.2,
    });
    expect(skipped).toContain("verifiedWeight");
    expect(skipped).toContain("decayRate");
    expect(space.map((e) => e.key)).toEqual(["graceLivedHours", "novelKnob", "tieMargin"]);
    expect(space.find((e) => e.key === "novelKnob")!.derived).toBe(true);
    for (const e of space) expect(fromUnit(e, toUnit(e, e.defaultValue))).toBeCloseTo(e.defaultValue, 4);
  });
});
