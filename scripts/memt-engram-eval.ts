import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  DAY_MS,
  DEFAULT_WORLD_CONFIG,
  TEST_SEEDS,
  TUNE_SEEDS,
  aggregate,
  buildSpace,
  consolidateTimeMs,
  evalTimeMs,
  flattenNumeric,
  fromUnit,
  generateWorld,
  makeRng,
  maxRankChange,
  objectiveDetail,
  percentile,
  rankMetrics,
  rankOf,
  recordTimeMs,
  taskTimeMs,
  toUnit,
  unflatten,
  worldConfigFor,
  worldFingerprint,
} from "./memt-engram-eval-lib";
import type {
  Aggregate,
  ObjectiveDetail,
  SeedScenarioMetrics,
  SpaceEntry,
  Task,
  TestQuery,
  World,
} from "./memt-engram-eval-lib";

export { objective, objectiveDetail } from "./memt-engram-eval-lib";

/**
 * Engram evaluation harness for @kizuki/memt.
 *
 * Replays a seeded simulation of an agent using MemT over ~90 lived days
 * (~2,000 engrams), then scores held-out future queries. The same script runs
 * against any checkout of packages/memt: features are detected at runtime, so
 * a tree without recordUse yields the no-usage baseline.
 *
 *   bun scripts/memt-engram-eval.ts --seeds tune --json out.json
 *   bun scripts/memt-engram-eval.ts --memt /path/to/packages/memt/src/index.ts --seeds test --json base.json
 *   bun scripts/memt-engram-eval.ts --seeds tune --params p.json --baseline base-tune.json
 *   bun scripts/memt-engram-eval.ts --climb --baseline base-tune.json --baseline-test base-test.json \
 *       --budget 60 --trail climb.jsonl --out climb.json
 *
 * Scenario definitions, noise rates and the objective live in
 * memt-engram-eval-lib.ts. Only temp-dir registries are opened.
 */

type UseSignal = "none" | "legacy" | "engram";
type QueryMode = "hybrid" | "lexical";

interface HitLike {
  readonly experience: { readonly id: string };
  readonly trace?: unknown;
}

interface BankLike {
  recordExperience(input: Record<string, unknown>): {
    readonly experience: { readonly id: string };
    readonly deduplicated: boolean;
    readonly mergedIntoId?: string;
  };
  searchExperiences(input: Record<string, unknown>): HitLike[];
  getExperience(id: string): { readonly outcome: string } | null;
  recordOutcome(id: string, outcome: string, options: Record<string, unknown>): unknown;
  countExperiences(): { readonly total: number };
  recordUse?: (input: Record<string, unknown>) => unknown;
  getTrace?: (id: string, now?: Date) => { readonly accessibility: number; readonly strength: number } | null;
}

interface EngineLike {
  readonly experiences: BankLike;
  recall(input: Record<string, unknown>): Promise<{
    readonly items: readonly { readonly id: string; readonly source: string; readonly experience?: { readonly id: string } }[];
  }>;
  consolidate?: (input?: Record<string, unknown>) => unknown;
  briefing?: (input?: Record<string, unknown>) => unknown;
  close(): Promise<void>;
}

interface MemtModule {
  createMemtEngine(vaultPath: string, options: Record<string, unknown>): EngineLike;
  DEFAULT_ENGRAM_PARAMS?: Record<string, unknown>;
}

export interface Features {
  recordUse: boolean;
  engramParamsExport: boolean;
  consolidate: boolean;
  briefing: boolean;
  traceOnHits: boolean;
  consolidateError: string | null;
}

export interface MemtProvenance {
  readonly path: string;
  readonly gitSha: string | null;
  readonly gitDirty: boolean | null;
  readonly srcSha256: string;
}

interface WorldStats {
  readonly engrams: number;
  readonly dedupMerges: Record<string, number>;
  readonly livedDays: number;
  readonly calendarDays: number;
  readonly searchTasks: number;
  readonly directTasks: number;
  readonly usesReported: number;
  readonly wrongUses: number;
  readonly foundOtherwise: number;
  readonly skippedUses: number;
  readonly consolidateCalls: number;
}

export interface SeedReport {
  readonly seed: number;
  readonly fingerprint: string;
  readonly world: WorldStats;
  readonly metrics: SeedScenarioMetrics;
  readonly elapsedMs: number;
}

export interface Report {
  readonly schema: "kizuki.memt-engram-eval/v1";
  readonly generatedAt: string;
  readonly harness: {
    readonly world: string;
    readonly worldConfig: typeof DEFAULT_WORLD_CONFIG;
    readonly queryMode: QueryMode;
    readonly useSignal: UseSignal;
    readonly trainingSearchLimit: number;
    readonly evalSearchLimit: number;
    readonly searchTimeArgument: "now";
    /** Seeds run in this many parallel processes; latency is only comparable at equal values. */
    readonly jobs: number;
    readonly engramParamsPassedTo: readonly string[];
  };
  readonly memt: MemtProvenance;
  readonly features: Features;
  readonly params: {
    readonly source: string | null;
    readonly override: Record<string, unknown> | null;
    readonly effective: Record<string, unknown> | null;
  };
  readonly seedSet: string;
  readonly seeds: readonly number[];
  readonly perSeed: readonly SeedReport[];
  readonly aggregate: Aggregate;
  readonly objective?: ObjectiveDetail;
}

const TRAINING_LIMIT = 5;
const EVAL_LIMIT = 10;
const LATENCY_PASSES = 3;

function gitOutput(cwd: string, args: string[]): string | null {
  const res = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  return res.exitCode === 0 ? res.stdout.toString().trim() : null;
}

function provenance(memtIndexPath: string): MemtProvenance {
  const srcDir = dirname(memtIndexPath);
  const h = createHash("sha256");
  for (const name of readdirSync(srcDir).filter((n) => n.endsWith(".ts")).sort()) {
    h.update(name);
    h.update(readFileSync(join(srcDir, name)));
  }
  const status = gitOutput(srcDir, ["status", "--porcelain", "--", "."]);
  return {
    path: memtIndexPath,
    gitSha: gitOutput(srcDir, ["rev-parse", "HEAD"]),
    gitDirty: status === null ? null : status.length > 0,
    srcSha256: h.digest("hex"),
  };
}

export async function loadMemt(memtIndexPath: string): Promise<{
  mod: MemtModule;
  features: Features;
  provenance: MemtProvenance;
}> {
  const abs = resolve(memtIndexPath);
  const mod = (await import(pathToFileURL(abs).href)) as MemtModule;
  if (typeof mod.createMemtEngine !== "function") {
    throw new Error(`${abs} does not export createMemtEngine`);
  }
  const probeDir = mkdtempSync(join(tmpdir(), "kizuki-engram-probe-"));
  chmodSync(probeDir, 0o700);
  let features: Features;
  try {
    const engine = openEngine(mod, probeDir);
    try {
      features = {
        recordUse: typeof engine.experiences.recordUse === "function",
        engramParamsExport:
          typeof mod.DEFAULT_ENGRAM_PARAMS === "object" && mod.DEFAULT_ENGRAM_PARAMS !== null,
        consolidate: typeof engine.consolidate === "function",
        briefing: typeof engine.briefing === "function",
        traceOnHits: false,
        consolidateError: null,
      };
    } finally {
      await engine.close();
    }
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
  return { mod, features, provenance: provenance(abs) };
}

/**
 * Trial params go to the engine constructor only, so the write path (uses,
 * links, consolidation) and the read path (search, spreading) run the same
 * dynamics in every trial.
 */
function openEngine(
  mod: MemtModule,
  dir: string,
  engramParams: Record<string, unknown> | null = null,
): EngineLike {
  return mod.createMemtEngine(join(dir, "vault"), {
    dbPath: join(dir, "memt.sqlite"),
    env: {},
    config: { enabled: false, url: null, apiKey: null },
    ...(engramParams !== null ? { engramParams } : {}),
  });
}

interface RunOptions {
  readonly world: string;
  readonly useSignal: UseSignal;
  readonly queryMode: QueryMode;
  readonly engramParams: Record<string, unknown> | null;
  readonly jobs: number;
}

const worldCache = new Map<string, World>();
function worldFor(seed: number, variant: string): World {
  const key = `${variant}:${seed}`;
  let w = worldCache.get(key);
  if (w === undefined) {
    w = generateWorld(seed, worldConfigFor(variant));
    worldCache.set(key, w);
  }
  return w;
}

export async function runSeed(
  mod: MemtModule,
  features: Features,
  seed: number,
  options: RunOptions,
): Promise<SeedReport> {
  const started = performance.now();
  const world = worldFor(seed, options.world);
  const config = world.config;
  const dir = mkdtempSync(join(tmpdir(), "kizuki-engram-eval-"));
  chmodSync(dir, 0o700);
  const engine = openEngine(mod, dir, options.engramParams);
  const bank = engine.experiences;

  const idOf = new Map<string, string>();
  const id = (key: string): string => {
    const v = idOf.get(key);
    if (v === undefined) throw new Error(`engram ${key} used before it was recorded`);
    return v;
  };
  const dedupMerges: Record<string, number> = {};
  let usesReported = 0;
  let wrongUses = 0;
  let foundOtherwise = 0;
  let skippedUses = 0;
  let consolidateCalls = 0;
  let searchTasks = 0;
  let directTasks = 0;

  const search = (text: string, vector: Float32Array, limit: number, nowMs: number | null): HitLike[] =>
    bank.searchExperiences({
      query: text,
      sensitivityCeiling: "private",
      limit,
      ...(options.queryMode === "hybrid" ? { queryVector: vector } : {}),
      ...(nowMs !== null ? { now: new Date(nowMs) } : {}),
    });

  const reportUse = (ids: readonly string[], sessionKey: string, nowMs: number): void => {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return;
    usesReported += unique.length;
    if (options.useSignal === "engram") {
      bank.recordUse!({ ids: unique, sessionKey, now: new Date(nowMs) });
    } else if (options.useSignal === "legacy") {
      for (const expId of unique) {
        const current = bank.getExperience(expId);
        if (current === null) continue;
        bank.recordOutcome(expId, current.outcome, {
          incrementUseCount: true,
          now: new Date(nowMs).toISOString(),
        });
      }
    }
  };

  const replayTask = (task: Task): void => {
    const nowMs = taskTimeMs(world, task.day, task.slot);
    const sessionKey = `eval-${seed}-d${task.day}-k${task.slot}`;
    if (task.kind === "direct-use") {
      directTasks += 1;
      reportUse(task.useKeys.map(id), sessionKey, nowMs);
      return;
    }
    searchTasks += 1;
    const shown = search(task.query.text, task.query.vector, TRAINING_LIMIT, nowMs).map(
      (h) => h.experience.id,
    );
    const useIds = task.useKeys.map(id);
    const target = useIds[0]!;
    if (task.uWrong < (task.scenario === "S2" ? config.s2UseNoise : config.useNoise)) {
      const wrongPool = task.wrongPool.map(id);
      const shownWrong = shown.filter((s) => wrongPool.includes(s));
      const shownOther = shown.filter((s) => !useIds.includes(s));
      const pool = shownWrong.length > 0 ? shownWrong : shownOther.length > 0 ? shownOther : wrongPool;
      if (pool.length === 0) {
        skippedUses += 1;
        return;
      }
      useIds[task.noisySlot] = pool[Math.floor(task.uPick * pool.length)]!;
      wrongUses += 1;
      reportUse(useIds, sessionKey, nowMs);
      return;
    }
    if (shown.includes(target)) {
      reportUse(useIds, sessionKey, nowMs);
    } else if (task.uFind < config.findOtherwise) {
      foundOtherwise += 1;
      reportUse(useIds, sessionKey, nowMs);
    } else {
      skippedUses += 1;
    }
  };

  try {
    const byDay = new Map<number, { records: number[]; tasks: Task[] }>();
    const slotFor = (day: number) => {
      let s = byDay.get(day);
      if (s === undefined) {
        s = { records: [], tasks: [] };
        byDay.set(day, s);
      }
      return s;
    };
    world.engrams.forEach((e, i) => slotFor(e.recordDay).records.push(i));
    for (const t of world.tasks) slotFor(t.day).tasks.push(t);
    const consolidateDays = new Set(world.consolidateDays);
    const replayUses = options.useSignal !== "none";

    for (let day = 0; day < world.livedCalendarDays.length; day += 1) {
      const bucket = byDay.get(day);
      bucket?.records.forEach((engramIndex, ordinal) => {
        const e = world.engrams[engramIndex]!;
        const res = bank.recordExperience({
          id: `exp_eval_${seed}_${e.key}`,
          domain: e.domain,
          scope_key: e.scope,
          sensitivity: "work",
          condition: e.condition,
          recommendation: e.recommendation,
          outcome: e.outcome,
          confidence: e.confidence,
          citations: [`eval:${seed}:${e.key}`],
          embedding: e.vector,
          now: new Date(recordTimeMs(world, day, ordinal)).toISOString(),
        });
        if (res.deduplicated) dedupMerges[e.kind] = (dedupMerges[e.kind] ?? 0) + 1;
        idOf.set(e.key, res.mergedIntoId ?? res.experience.id);
      });
      if (replayUses) for (const t of bucket?.tasks ?? []) replayTask(t);
      if (
        options.useSignal === "engram" &&
        features.consolidate &&
        features.consolidateError === null &&
        consolidateDays.has(day)
      ) {
        try {
          await engine.consolidate!({ now: new Date(consolidateTimeMs(world, day)) });
          consolidateCalls += 1;
        } catch (error) {
          features.consolidateError = error instanceof Error ? error.message : String(error);
        }
      }
    }

    const tEval = evalTimeMs(world);
    const hot = new Set(world.hotKeys.map(id));
    const ranked = new Map<TestQuery, string[]>();
    const directTests = world.tests.filter(
      (t) => t.scenario !== "S6" && t.scenario !== "S6-spurious",
    );
    for (const t of directTests) {
      const hits = search(t.query.text, t.query.vector, EVAL_LIMIT, tEval);
      if (hits.length > 0 && hits[0]!.trace !== undefined) features.traceOnHits = true;
      ranked.set(t, hits.map((h) => h.experience.id));
    }
    const ranksFor = (scenario: TestQuery["scenario"], filter?: (t: TestQuery) => boolean) =>
      directTests
        .filter((t) => t.scenario === scenario && (filter === undefined || filter(t)))
        .map((t) => rankOf(ranked.get(t)!, id(t.goldKey)));

    const s1 = rankMetrics(ranksFor("S1"));
    const s2 = rankMetrics(ranksFor("S2"));
    const s2Massed = rankMetrics(ranksFor("S2", (t) => t.massedDecoy === true));
    const s3 = rankMetrics(ranksFor("S3"));
    const s3Tests = directTests.filter((t) => t.scenario === "S3");
    const oldAtRank1 =
      s3Tests.length === 0
        ? 0
        : s3Tests.filter((t) => ranked.get(t)![0] === id(t.rivalKey!)).length / s3Tests.length;
    const s4Tests = directTests.filter((t) => t.scenario === "S4");
    const s4 = rankMetrics(ranksFor("S4"));
    const intrusion =
      s4Tests.length === 0
        ? 0
        : s4Tests.reduce(
            (acc, t) => acc + ranked.get(t)!.slice(0, 5).filter((x) => hot.has(x)).length / 5,
            0,
          ) / s4Tests.length;

    const usedIds = new Set(world.tasks.flatMap((t) => t.useKeys.map(id)));
    const usedIntrusion =
      s4Tests.length === 0
        ? 0
        : s4Tests.reduce(
            (acc, t) => acc + ranked.get(t)!.slice(0, 5).filter((x) => usedIds.has(x)).length / 5,
            0,
          ) / s4Tests.length;

    const tAway = tEval + config.awayGapDays * DAY_MS;
    let changed = 0;
    let worstChange = 0;
    for (const t of directTests) {
      const after = search(t.query.text, t.query.vector, EVAL_LIMIT, tAway).map((h) => h.experience.id);
      const before = ranked.get(t)!;
      const delta = maxRankChange(before, after);
      if (delta > 0) changed += 1;
      worstChange = Math.max(worstChange, delta);
    }

    const latencies: number[] = [];
    for (let pass = 0; pass < LATENCY_PASSES; pass += 1) {
      for (const t of directTests) {
        const t0 = performance.now();
        search(t.query.text, t.query.vector, EVAL_LIMIT, tEval);
        latencies.push(performance.now() - t0);
      }
    }

    const s6Measured = features.recordUse && options.useSignal === "engram";
    const s6Rank = async (t: TestQuery): Promise<{ rank: number | null; spread: boolean }> => {
      const res = await engine.recall({
        query: t.query.text,
        sensitivityCeiling: "private",
        limit: EVAL_LIMIT,
        includeSynthesis: false,
        ...(options.queryMode === "hybrid" ? { queryVector: t.query.vector } : {}),
        now: new Date(tEval),
      });
      const ids = res.items
        .filter((it) => it.source === "experience" && it.experience !== undefined)
        .map((it) => it.experience!.id);
      const direct = new Set([
        ...search(t.query.text, t.query.vector, EVAL_LIMIT, tEval).map((h) => h.experience.id),
        ...search(t.query.text, t.query.vector, EVAL_LIMIT, null).map((h) => h.experience.id),
      ]);
      return { rank: rankOf(ids, id(t.goldKey)), spread: ids.some((x) => !direct.has(x)) };
    };
    const s6Ranks: (number | null)[] = [];
    const s6SpuriousRanks: (number | null)[] = [];
    let spreadingObserved = false;
    for (const t of world.tests) {
      if (t.scenario !== "S6" && t.scenario !== "S6-spurious") continue;
      const r = await s6Rank(t);
      if (r.spread) spreadingObserved = true;
      (t.scenario === "S6" ? s6Ranks : s6SpuriousRanks).push(r.rank);
    }
    const within = (ranks: readonly (number | null)[], k: number) =>
      ranks.length === 0 ? 0 : ranks.filter((r) => r !== null && r <= k).length / ranks.length;

    // S5, time lived elsewhere. Runs last: it writes. One hot scope alone is
    // busy for 30 active days after the gap (8 hourly uses a day); nothing
    // outside that scope may age.
    let busyElsewhereTraceChangedShare = -1;
    let busyElsewhereS1ChangedShare = -1;
    if (options.useSignal === "engram" && bank.getTrace !== undefined) {
      const busyScope = world.engrams.find((e) => e.kind === "workhorse" && world.hotKeys.includes(e.key))!.scope;
      const busyIds = world.engrams.filter((e) => e.scope === busyScope).map((e) => id(e.key));
      const busyIdSet = new Set(busyIds);
      const probes = [
        ...new Set(
          directTests
            .filter((t) => t.scenario === "S1" || t.scenario === "S4")
            .flatMap((t) => ranked.get(t)!)
            .filter((x) => !busyIdSet.has(x)),
        ),
      ];
      const traceKey = (x: string, at: number) => {
        const tr = bank.getTrace!(x, new Date(at));
        return tr === null ? "gone" : `${tr.accessibility}|${tr.strength}`;
      };
      const before = new Map(probes.map((x) => [x, traceKey(x, tAway)]));
      const busyStart = tAway + DAY_MS;
      for (let d = 0; d < 30; d += 1) {
        for (let h = 0; h < 8; h += 1) {
          bank.recordUse!({
            ids: [busyIds[(d * 8 + h) % busyIds.length]!],
            sessionKey: `eval-${seed}-busy-${d}-${h}`,
            now: new Date(busyStart + d * DAY_MS + (9 + h) * 3_600_000),
          });
        }
      }
      const tBusyEnd = busyStart + 30 * DAY_MS;
      busyElsewhereTraceChangedShare =
        probes.length === 0 ? 0 : probes.filter((x) => traceKey(x, tBusyEnd) !== before.get(x)).length / probes.length;
      const s1Tests = directTests.filter((t) => t.scenario === "S1");
      const changedAfterBusy = (t: TestQuery): boolean => {
        const after = search(t.query.text, t.query.vector, EVAL_LIMIT, tBusyEnd).map((h) => h.experience.id);
        return maxRankChange(ranked.get(t)!, after) > 0;
      };
      busyElsewhereS1ChangedShare =
        s1Tests.length === 0 ? 0 : s1Tests.filter(changedAfterBusy).length / s1Tests.length;
    }

    const metrics: SeedScenarioMetrics = {
      S1: s1,
      S2: { ...s2, massedDecoyHitAt1: s2Massed.hitAt1, massedDecoyN: s2Massed.n },
      S3: { ...s3, oldAtRank1 },
      S4: { n: s4.n, coldHitAt1: s4.hitAt1, coldMrr: s4.mrr, hotIntrusionAt5: intrusion, usedIntrusionAt5: usedIntrusion },
      S5: {
        n: directTests.length,
        gapDays: config.awayGapDays,
        pass: changed === 0,
        changedQueryShare: directTests.length === 0 ? 0 : changed / directTests.length,
        maxRankChange: worstChange,
        busyElsewhereTraceChangedShare,
        busyElsewhereS1ChangedShare,
      },
      S6: {
        status: s6Measured ? "measured" : "not available",
        note: s6Measured
          ? "co-use links from recordUse, read through MemtEngine.recall"
          : features.recordUse
            ? `use signal is ${options.useSignal}; value is the no-link control through MemtEngine.recall`
            : "no recordUse in this tree; links cannot form; value is the no-link control through MemtEngine.recall",
        n: s6Ranks.length,
        recallAt5: within(s6Ranks, 5),
        recallAt10: within(s6Ranks, 10),
        spuriousAt5: within(s6SpuriousRanks, 5),
        spreadingObserved,
      },
      latency: {
        n: latencies.length,
        engrams: bank.countExperiences().total,
        p50Ms: percentile(latencies, 0.5),
        p95Ms: percentile(latencies, 0.95),
      },
    };

    return {
      seed,
      fingerprint: worldFingerprint(world),
      world: {
        engrams: bank.countExperiences().total,
        dedupMerges,
        livedDays: world.livedCalendarDays.length,
        calendarDays: world.evalCalendarDay,
        searchTasks,
        directTasks,
        usesReported,
        wrongUses,
        foundOtherwise,
        skippedUses,
        consolidateCalls,
      },
      metrics,
      elapsedMs: Math.round(performance.now() - started),
    };
  } finally {
    await engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function effectiveParams(
  defaults: Record<string, unknown> | undefined,
  override: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (defaults === undefined) return null;
  return unflatten({ ...flattenNumeric(defaults), ...flattenNumeric(override ?? {}) });
}

async function runSeedsInChildren(
  memtPath: string,
  seeds: readonly number[],
  options: RunOptions,
): Promise<Report[]> {
  const dir = mkdtempSync(join(tmpdir(), "kizuki-engram-jobs-"));
  chmodSync(dir, 0o700);
  try {
    let paramsFile: string | null = null;
    if (options.engramParams !== null) {
      paramsFile = join(dir, "params.json");
      writeFileSync(paramsFile, JSON.stringify(options.engramParams));
    }
    const results: Report[] = new Array(seeds.length);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < seeds.length) {
        const i = next;
        next += 1;
        const seed = seeds[i]!;
        const out = join(dir, `seed-${seed}.json`);
        const proc = Bun.spawn(
          [
            process.execPath,
            import.meta.path,
            "--memt", memtPath,
            "--seeds", String(seed),
            "--world", options.world,
            "--use-signal", options.useSignal,
            "--query-mode", options.queryMode,
            "--json", out,
            "--quiet",
            ...(paramsFile !== null ? ["--params", paramsFile] : []),
          ],
          { stdout: "ignore", stderr: "pipe" },
        );
        const code = await proc.exited;
        if (code !== 0) {
          throw new Error(`seed ${seed} child exited ${code}: ${await new Response(proc.stderr).text()}`);
        }
        results[i] = readJson<Report>(out);
      }
    };
    await Promise.all(Array.from({ length: Math.min(options.jobs, seeds.length) }, worker));
    return results;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function runReport(
  loaded: Awaited<ReturnType<typeof loadMemt>>,
  seeds: readonly number[],
  seedSet: string,
  options: RunOptions & { readonly paramsSource: string | null },
  log: (line: string) => void = () => {},
): Promise<Report> {
  const features = { ...loaded.features };
  const perSeed: SeedReport[] = [];
  if (options.jobs > 1 && seeds.length > 1) {
    for (const child of await runSeedsInChildren(loaded.provenance.path, seeds, options)) {
      const r = child.perSeed[0]!;
      log(`seed ${r.seed}: ${r.world.engrams} engrams, ${r.elapsedMs} ms`);
      perSeed.push(r);
      if (child.features.traceOnHits) features.traceOnHits = true;
      if (features.consolidateError === null) features.consolidateError = child.features.consolidateError;
    }
  } else {
    for (const seed of seeds) {
      const r = await runSeed(loaded.mod, features, seed, options);
      log(`seed ${seed}: ${r.world.engrams} engrams, ${r.elapsedMs} ms`);
      perSeed.push(r);
    }
  }
  return {
    schema: "kizuki.memt-engram-eval/v1",
    generatedAt: new Date().toISOString(),
    harness: {
      world: options.world,
      worldConfig: worldConfigFor(options.world),
      queryMode: options.queryMode,
      useSignal: options.useSignal,
      trainingSearchLimit: TRAINING_LIMIT,
      evalSearchLimit: EVAL_LIMIT,
      searchTimeArgument: "now",
      jobs: options.jobs > 1 && seeds.length > 1 ? Math.min(options.jobs, seeds.length) : 1,
      engramParamsPassedTo: options.engramParams === null ? [] : ["createMemtEngine"],
    },
    memt: loaded.provenance,
    features,
    params: {
      source: options.paramsSource,
      override: options.engramParams,
      effective: effectiveParams(loaded.mod.DEFAULT_ENGRAM_PARAMS, options.engramParams),
    },
    seedSet,
    seeds: [...seeds],
    perSeed,
    aggregate: aggregate(perSeed.map((p) => p.metrics)),
  };
}

const TABLE_ROWS: readonly [string, string][] = [
  ["S1", "hitAt1"],
  ["S1", "hitAt5"],
  ["S1", "mrr"],
  ["S2", "hitAt1"],
  ["S2", "mrr"],
  ["S2", "massedDecoyHitAt1"],
  ["S3", "hitAt1"],
  ["S3", "mrr"],
  ["S3", "oldAtRank1"],
  ["S4", "coldHitAt1"],
  ["S4", "coldMrr"],
  ["S4", "hotIntrusionAt5"],
  ["S4", "usedIntrusionAt5"],
  ["S5", "pass"],
  ["S5", "changedQueryShare"],
  ["S5", "maxRankChange"],
  ["S5", "busyElsewhereTraceChangedShare"],
  ["S5", "busyElsewhereS1ChangedShare"],
  ["S6", "recallAt5"],
  ["S6", "recallAt10"],
  ["S6", "spuriousAt5"],
  ["latency", "p50Ms"],
  ["latency", "p95Ms"],
];

export function formatTable(report: Report): string {
  const lines: string[] = [];
  const f = report.features;
  lines.push(
    `memt ${report.memt.path} @ ${report.memt.gitSha?.slice(0, 9) ?? "?"}${report.memt.gitDirty === true ? "+dirty" : ""}  signal=${report.harness.useSignal} query=${report.harness.queryMode}  seeds=${report.seedSet} [${report.seeds.join(",")}]`,
  );
  lines.push(
    `features: recordUse=${f.recordUse} params=${f.engramParamsExport} trace=${f.traceOnHits} consolidate=${f.consolidate}${f.consolidateError !== null ? ` (error: ${f.consolidateError})` : ""}`,
  );
  lines.push(`${"metric".padEnd(24)}${"mean".padStart(8)}${"sd".padStart(8)}${"min".padStart(8)}${"max".padStart(8)}`);
  const fmt = (v: number) => (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(3)).padStart(8);
  for (const [scenario, metric] of TABLE_ROWS) {
    const cell = report.aggregate[scenario]?.[metric];
    if (typeof cell !== "object") continue;
    lines.push(`${`${scenario}.${metric}`.padEnd(24)}${fmt(cell.mean)}${fmt(cell.sd)}${fmt(cell.min)}${fmt(cell.max)}`);
  }
  const s6 = report.aggregate["S6"]?.["status"];
  if (typeof s6 === "string" && s6 !== "measured") lines.push(`S6: ${s6} (${String(report.aggregate["S6"]?.["note"])})`);
  if (report.objective !== undefined) {
    const o = report.objective;
    lines.push(
      `objective ${o.score.toFixed(4)}  gains ${Object.entries(o.gains)
        .map(([k, v]) => `${k}=${v.toFixed(4)}`)
        .join(" ")}${o.penalties.length > 0 ? `  penalties ${o.penalties.map((p) => `${p.name}(-${p.penalty.toFixed(3)})`).join(" ")}` : ""}`,
    );
    const consistency = Object.entries(o.seedConsistency)
      .map(([k, t]) => `${k} up ${t.up} down ${t.down} same ${t.same}`)
      .join("; ");
    if (consistency.length > 0) lines.push(`paired seeds: ${consistency}`);
    for (const w of o.warnings) lines.push(`warning: ${w}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Hill-climb

export interface ClimbOptions {
  readonly budget: number;
  readonly restarts: number;
  readonly climbSeed: number;
  readonly trailPath: string;
  readonly outPath: string;
  readonly baselineTune: Report;
  readonly baselineTest: Report | null;
  readonly queryMode: QueryMode;
  readonly jobs: number;
  readonly keys: readonly string[] | null;
  readonly latencyGuard: boolean;
  /** Restart 0 starts here; searched keys it omits start at their defaults, unsearched keys keep its values. */
  readonly start: Record<string, unknown> | null;
  /** Moves scored concurrently: both directions of max(1, parallel / 2) coordinates. */
  readonly parallel: number;
}

async function climb(
  loaded: Awaited<ReturnType<typeof loadMemt>>,
  options: ClimbOptions,
  log: (line: string) => void,
): Promise<void> {
  const defaults = loaded.mod.DEFAULT_ENGRAM_PARAMS;
  if (!loaded.features.recordUse || defaults === undefined) {
    throw new Error("--climb needs a tree that exports DEFAULT_ENGRAM_PARAMS and ExperienceBank.recordUse");
  }
  const { space, skipped } = buildSpace(defaults, options.keys);
  if (space.length === 0) throw new Error("no searchable numeric keys in DEFAULT_ENGRAM_PARAMS");
  const rng = makeRng(options.climbSeed);
  mkdirSync(dirname(resolve(options.trailPath)), { recursive: true });
  writeFileSync(options.trailPath, "");

  const cache = new Map<string, { score: number; detail: ObjectiveDetail; report: Report }>();
  let evaluations = 0;
  // Keys outside the searched space keep their start values.
  const known = flattenNumeric(defaults);
  const startFlat = options.start === null ? {} : flattenNumeric(options.start);
  const toParams = (u: readonly number[]): Record<string, number> => {
    const flat: Record<string, number> = {};
    for (const [key, value] of Object.entries(startFlat)) if (key in known) flat[key] = value;
    space.forEach((entry, i) => (flat[entry.key] = fromUnit(entry, u[i]!)));
    return flat;
  };
  const evaluate = async (u: readonly number[], restart: number, step: number) => {
    const flat = toParams(u);
    const key = JSON.stringify(flat);
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    evaluations += 1;
    const evaluation = evaluations;
    const t0 = performance.now();
    const report = await runReport(loaded, TUNE_SEEDS, "tune", {
      world: "default",
      useSignal: "engram",
      queryMode: options.queryMode,
      jobs: options.jobs,
      engramParams: unflatten(flat),
      paramsSource: "climb",
    });
    const detail = objectiveDetail(report, options.baselineTune, { latencyGuard: options.latencyGuard });
    const entry = { score: detail.score, detail, report };
    cache.set(key, entry);
    appendFileSync(
      options.trailPath,
      `${JSON.stringify({
        evaluation,
        restart,
        step,
        params: flat,
        objective: detail.score,
        gains: detail.gains,
        penalties: detail.penalties,
        aggregate: report.aggregate,
        elapsedMs: Math.round(performance.now() - t0),
      })}\n`,
    );
    log(`eval ${evaluation}/${options.budget} restart ${restart} step ${step.toFixed(3)} objective ${detail.score.toFixed(4)}`);
    return entry;
  };

  const startUnit = space.map((e) => toUnit(e, startFlat[e.key] ?? e.defaultValue));
  // Coordinates are tried in groups of max(1, parallel / 2); both moves of
  // every coordinate in a group are scored concurrently and the best improving
  // one is taken. Unlike a one-move-at-a-time climb, the second direction is
  // scored even when the first improves.
  const groupSize = Math.max(1, Math.floor(options.parallel / 2));
  let best: { u: number[]; score: number } | null = null;
  for (let restart = 0; restart <= options.restarts && evaluations < options.budget; restart += 1) {
    let current = restart === 0 ? startUnit : space.map(() => rng());
    let currentScore = (await evaluate(current, restart, 0)).score;
    let step = 0.25;
    while (step >= 1 / 32 && evaluations < options.budget) {
      let improved = false;
      const order = space.map((_, i) => i).sort(() => rng() - 0.5);
      for (let g = 0; g < order.length && evaluations < options.budget; g += groupSize) {
        const moves: number[][] = [];
        for (const i of order.slice(g, g + groupSize)) {
          for (const dir of [1, -1]) {
            const cand = [...current];
            cand[i] = Math.min(1, Math.max(0, cand[i]! + dir * step));
            if (JSON.stringify(toParams(cand)) !== JSON.stringify(toParams(current))) moves.push(cand);
          }
        }
        const batch = moves.slice(0, Math.max(1, options.budget - evaluations));
        const results = await Promise.all(batch.map((cand) => evaluate(cand, restart, step)));
        let pick = -1;
        results.forEach((res, k) => {
          if (res.score > currentScore + 1e-9 && (pick < 0 || res.score > results[pick]!.score)) pick = k;
        });
        if (pick >= 0) {
          current = batch[pick]!;
          currentScore = results[pick]!.score;
          improved = true;
        }
      }
      if (!improved) step /= 2;
    }
    if (best === null || currentScore > best.score) best = { u: current, score: currentScore };
  }
  if (best === null) throw new Error("climb made no evaluations");

  const scores = [...cache.values()].map((c) => c.score);
  const flatScores = scores.every((s) => s === scores[0]);
  if (flatScores && scores.length > 1) {
    log("warning: every evaluated point scored the same; engramParams may not reach ranking");
  }

  const bestFlat = toParams(best.u);
  const bestTune = cache.get(JSON.stringify(bestFlat))!;
  const defaultFlat = toParams(space.map((e) => toUnit(e, e.defaultValue)));
  const defaultTune = cache.get(JSON.stringify(defaultFlat)) ?? null;
  // Test seeds are touched only when a test baseline is given, so a tuning
  // climb can run without looking at held-out data.
  const testRun = async (flat: Record<string, number>, baselineTest: Report) => {
    const report = await runReport(loaded, TEST_SEEDS, "test", {
      world: "default",
      useSignal: "engram",
      queryMode: options.queryMode,
      jobs: options.jobs,
      engramParams: unflatten(flat),
      paramsSource: "climb",
    });
    return {
      aggregate: report.aggregate,
      objective: objectiveDetail(report, baselineTest, { latencyGuard: options.latencyGuard }),
    };
  };
  let bestTest: Awaited<ReturnType<typeof testRun>> | null = null;
  let defaultTest: Awaited<ReturnType<typeof testRun>> | null = null;
  if (options.baselineTest !== null) {
    log("scoring best and default params on test seeds");
    bestTest = await testRun(bestFlat, options.baselineTest);
    defaultTest = await testRun(defaultFlat, options.baselineTest);
  }

  const out = {
    schema: "kizuki.memt-engram-climb/v1",
    generatedAt: new Date().toISOString(),
    memt: loaded.provenance,
    budget: options.budget,
    evaluations,
    restarts: options.restarts,
    climbSeed: options.climbSeed,
    latencyGuard: options.latencyGuard,
    parallel: options.parallel,
    start: options.start,
    trail: resolve(options.trailPath),
    space: space.map((e: SpaceEntry) => ({ ...e })),
    derivedRangeKeys: space.filter((e) => e.derived).map((e) => e.key),
    skippedKeys: skipped,
    flatObjectiveWarning: flatScores && scores.length > 1,
    bestParams: unflatten(bestFlat),
    tune: {
      best: bestTune.detail,
      defaults: defaultTune?.detail ?? null,
    },
    test:
      bestTest === null || defaultTest === null
        ? null
        : {
            best: bestTest.objective,
            defaults: defaultTest.objective,
            bestAggregate: bestTest.aggregate,
            defaultAggregate: defaultTest.aggregate,
          },
  };
  mkdirSync(dirname(resolve(options.outPath)), { recursive: true });
  writeFileSync(options.outPath, `${JSON.stringify(out, null, 2)}\n`);
  log(
    `best tune ${bestTune.score.toFixed(4)} (defaults ${defaultTune?.score.toFixed(4) ?? "n/a"}); test ${bestTest?.objective.score.toFixed(4) ?? "not run"} (defaults ${defaultTest?.objective.score.toFixed(4) ?? "not run"})`,
  );
}

// ---------------------------------------------------------------------------
// Sensitivity

export interface SensitivityOptions {
  readonly center: Record<string, unknown>;
  /** Relative perturbation, e.g. 0.15 for plus and minus 15%. */
  readonly perturb: number;
  readonly baselineTune: Report;
  readonly queryMode: QueryMode;
  readonly jobs: number;
  readonly parallel: number;
  readonly keys: readonly string[] | null;
  readonly outPath: string;
}

/**
 * Scores the center point and each searchable key moved by plus and minus
 * `perturb` (clamped to its declared range) on tune seeds, without the latency
 * guard, and flags keys sitting within 2% of a range end.
 */
async function sensitivity(
  loaded: Awaited<ReturnType<typeof loadMemt>>,
  options: SensitivityOptions,
  log: (line: string) => void,
): Promise<void> {
  const defaults = loaded.mod.DEFAULT_ENGRAM_PARAMS;
  if (defaults === undefined) throw new Error("--sensitivity needs DEFAULT_ENGRAM_PARAMS");
  const { space } = buildSpace(defaults, options.keys);
  const centerFlat: Record<string, number> = { ...flattenNumeric(defaults), ...flattenNumeric(options.center) };
  const score = async (flat: Record<string, number>) => {
    const report = await runReport(loaded, TUNE_SEEDS, "tune", {
      world: "default",
      useSignal: "engram",
      queryMode: options.queryMode,
      jobs: options.jobs,
      engramParams: unflatten(flat),
      paramsSource: "sensitivity",
    });
    return objectiveDetail(report, options.baselineTune, { latencyGuard: false });
  };
  const moved = (entry: SpaceEntry, sign: 1 | -1): number => {
    const v = centerFlat[entry.key]!;
    const raw = v === 0 ? sign * options.perturb * (entry.max - entry.min) : v * (1 + sign * options.perturb);
    const clamped = Math.min(entry.max, Math.max(entry.min, raw));
    return entry.integer === true ? Math.round(clamped) : Number(clamped.toPrecision(6));
  };
  const jobs: { key: string | null; sign: 1 | -1 | 0; flat: Record<string, number> }[] = [
    { key: null, sign: 0, flat: centerFlat },
  ];
  for (const entry of space) {
    for (const sign of [1, -1] as const) {
      const value = moved(entry, sign);
      if (value !== centerFlat[entry.key]) jobs.push({ key: entry.key, sign, flat: { ...centerFlat, [entry.key]: value } });
    }
  }
  const results: ObjectiveDetail[] = new Array(jobs.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < jobs.length) {
      const i = next;
      next += 1;
      results[i] = await score(jobs[i]!.flat);
      log(`sensitivity ${i + 1}/${jobs.length} ${jobs[i]!.key ?? "center"} ${jobs[i]!.sign} objective ${results[i]!.score.toFixed(4)}`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.parallel) }, worker));
  const center = results[0]!;
  const keys = space.map((entry) => {
    const unit = toUnit(entry, centerFlat[entry.key]!);
    const side = (sign: 1 | -1) => {
      const i = jobs.findIndex((j) => j.key === entry.key && j.sign === sign);
      return i < 0
        ? null
        : {
            value: jobs[i]!.flat[entry.key],
            objective: results[i]!.score,
            delta: results[i]!.score - center.score,
            penalties: results[i]!.penalties.map((p) => p.name),
          };
    };
    return {
      key: entry.key,
      value: centerFlat[entry.key],
      range: [entry.min, entry.max],
      unit,
      atRangeEnd: unit <= 0.02 ? "min" : unit >= 0.98 ? "max" : null,
      plus: side(1),
      minus: side(-1),
    };
  });
  const out = {
    schema: "kizuki.memt-engram-sensitivity/v1",
    generatedAt: new Date().toISOString(),
    memt: loaded.provenance,
    perturb: options.perturb,
    latencyGuard: false,
    center: { params: unflatten(centerFlat), objective: center },
    keys,
  };
  mkdirSync(dirname(resolve(options.outPath)), { recursive: true });
  writeFileSync(options.outPath, `${JSON.stringify(out, null, 2)}\n`);
}

// ---------------------------------------------------------------------------
// CLI

interface Cli {
  memt: string;
  world: string;
  seeds: string;
  json: string | null;
  params: string | null;
  baseline: string | null;
  baselineTest: string | null;
  useSignal: "auto" | UseSignal;
  queryMode: QueryMode;
  climb: boolean;
  sensitivity: number | null;
  budget: number;
  restarts: number;
  climbSeed: number;
  trail: string;
  jobs: number | null;
  keys: string[] | null;
  latencyGuard: boolean;
  start: string | null;
  parallel: number;
  quiet: boolean;
  out: string;
}

const USAGE = `usage: bun scripts/memt-engram-eval.ts [options]
  --memt <path>          packages/memt/src/index.ts to evaluate (default: this checkout)
  --seeds tune|test|a,b  seed set (default tune)
  --world <name>         world variant: default|s2-noisy (report only; the objective needs matching worlds)
  --json <path>          write the full report
  --params <file>        JSON override for EngramParams (needs the feature)
  --baseline <file>      baseline report on the same seeds; adds the objective
  --use-signal <mode>    auto|none|legacy|engram (default auto: engram if recordUse exists, else none)
  --query-mode <mode>    hybrid|lexical (default hybrid)
  --climb                coordinate hill-climb on tune seeds (needs --baseline)
  --sensitivity <frac>   score --params and each key moved by +-frac on tune seeds (needs --baseline; writes --out)
  --baseline-test <file> baseline report on test seeds; only then is the climb result scored on test seeds
  --budget <n>           climb evaluation budget (default 40)
  --restarts <n>         random restarts after the defaults start (default 2)
  --climb-seed <n>       climb RNG seed (default 1)
  --trail <path>         climb JSONL trail (default engram-climb-trail.jsonl)
  --out <path>           climb result JSON (default engram-climb.json)
  --keys <a,b,...>       climb only these EngramParams keys (default: all declared, minus exclusions)
  --jobs <n>             run seeds in n parallel processes (default 1; climb default 5)
  --latency-guard on|off climb only: off drops the p95 penalty, which params cannot move (default on)
  --start <file>         climb only: JSON params restart 0 starts from (default: DEFAULT_ENGRAM_PARAMS)
  --parallel <n>         climb only: moves evaluated at once, best improving one taken (default 1)
  --quiet                no table on stdout`;

function parseCli(argv: readonly string[]): Cli {
  const cli: Cli = {
    memt: resolve(import.meta.dir, "../packages/memt/src/index.ts"),
    world: "default",
    seeds: "tune",
    json: null,
    params: null,
    baseline: null,
    baselineTest: null,
    useSignal: "auto",
    queryMode: "hybrid",
    climb: false,
    sensitivity: null,
    budget: 40,
    restarts: 2,
    climbSeed: 1,
    trail: "engram-climb-trail.jsonl",
    jobs: null,
    keys: null,
    latencyGuard: true,
    start: null,
    parallel: 1,
    quiet: false,
    out: "engram-climb.json",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const value = (): string => {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`${arg} needs a value\n${USAGE}`);
      i += 1;
      return v;
    };
    const int = (): number => {
      const v = Number(value());
      if (!Number.isSafeInteger(v) || v < 0) throw new Error(`${arg} needs a non-negative integer`);
      return v;
    };
    switch (arg) {
      case "--memt": cli.memt = resolve(value()); break;
      case "--seeds": cli.seeds = value(); break;
      case "--world": cli.world = value(); worldConfigFor(cli.world); break;
      case "--json": cli.json = value(); break;
      case "--params": cli.params = value(); break;
      case "--baseline": cli.baseline = value(); break;
      case "--baseline-test": cli.baselineTest = value(); break;
      case "--use-signal": {
        const v = value();
        if (v !== "auto" && v !== "none" && v !== "legacy" && v !== "engram") throw new Error(`bad --use-signal ${v}`);
        cli.useSignal = v;
        break;
      }
      case "--query-mode": {
        const v = value();
        if (v !== "hybrid" && v !== "lexical") throw new Error(`bad --query-mode ${v}`);
        cli.queryMode = v;
        break;
      }
      case "--climb": cli.climb = true; break;
      case "--sensitivity": {
        const v = Number(value());
        if (!(v > 0 && v < 1)) throw new Error("--sensitivity needs a fraction in (0, 1)");
        cli.sensitivity = v;
        break;
      }
      case "--budget": cli.budget = int(); break;
      case "--restarts": cli.restarts = int(); break;
      case "--climb-seed": cli.climbSeed = int(); break;
      case "--trail": cli.trail = value(); break;
      case "--out": cli.out = value(); break;
      case "--jobs": cli.jobs = Math.max(1, int()); break;
      case "--keys": cli.keys = value().split(",").map((k) => k.trim()).filter((k) => k.length > 0); break;
      case "--quiet": cli.quiet = true; break;
      case "--start": cli.start = value(); break;
      case "--parallel": cli.parallel = Math.max(1, int()); break;
      case "--latency-guard": {
        const v = value();
        if (v !== "on" && v !== "off") throw new Error(`bad --latency-guard ${v}`);
        cli.latencyGuard = v === "on";
        break;
      }
      case "--help": case "-h": process.stdout.write(`${USAGE}\n`); process.exit(0);
      default: throw new Error(`unknown argument ${arg}\n${USAGE}`);
    }
  }
  return cli;
}

function parseSeeds(spec: string): { name: string; seeds: readonly number[] } {
  if (spec === "tune") return { name: "tune", seeds: TUNE_SEEDS };
  if (spec === "test") return { name: "test", seeds: TEST_SEEDS };
  const seeds = spec.split(",").map((s) => Number(s.trim()));
  if (seeds.length === 0 || seeds.some((s) => !Number.isSafeInteger(s))) {
    throw new Error(`bad --seeds ${spec}`);
  }
  return { name: "custom", seeds };
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

async function main(): Promise<void> {
  const cli = parseCli(process.argv.slice(2));
  const log = cli.quiet ? () => {} : (line: string) => process.stderr.write(`${line}\n`);
  const loaded = await loadMemt(cli.memt);

  if (cli.climb) {
    if (cli.baseline === null) throw new Error("--climb needs --baseline <tune baseline report>");
    await climb(
      loaded,
      {
        budget: cli.budget,
        restarts: cli.restarts,
        climbSeed: cli.climbSeed,
        trailPath: cli.trail,
        outPath: cli.out,
        baselineTune: readJson<Report>(cli.baseline),
        baselineTest: cli.baselineTest !== null ? readJson<Report>(cli.baselineTest) : null,
        queryMode: cli.queryMode,
        jobs: cli.jobs ?? 5,
        keys: cli.keys,
        latencyGuard: cli.latencyGuard,
        start: cli.start === null ? null : readJson<Record<string, unknown>>(cli.start),
        parallel: cli.parallel,
      },
      log,
    );
    return;
  }

  if (cli.sensitivity !== null) {
    if (cli.baseline === null) throw new Error("--sensitivity needs --baseline <tune baseline report>");
    await sensitivity(
      loaded,
      {
        center: cli.params === null ? {} : readJson<Record<string, unknown>>(cli.params),
        perturb: cli.sensitivity,
        baselineTune: readJson<Report>(cli.baseline),
        queryMode: cli.queryMode,
        jobs: cli.jobs ?? 5,
        parallel: cli.parallel,
        keys: cli.keys,
        outPath: cli.out,
      },
      log,
    );
    return;
  }

  const useSignal: UseSignal =
    cli.useSignal === "auto" ? (loaded.features.recordUse ? "engram" : "none") : cli.useSignal;
  if (useSignal === "engram" && !loaded.features.recordUse) {
    throw new Error("--use-signal engram needs ExperienceBank.recordUse, which this tree lacks");
  }
  let engramParams: Record<string, unknown> | null = null;
  if (cli.params !== null) {
    if (!loaded.features.engramParamsExport) {
      throw new Error("--params needs DEFAULT_ENGRAM_PARAMS, which this tree lacks");
    }
    engramParams = readJson<Record<string, unknown>>(cli.params);
  }
  const { name, seeds } = parseSeeds(cli.seeds);
  let report = await runReport(
    loaded,
    seeds,
    name,
    { world: cli.world, useSignal, queryMode: cli.queryMode, engramParams, paramsSource: cli.params, jobs: cli.jobs ?? 1 },
    log,
  );
  if (cli.baseline !== null) {
    report = { ...report, objective: objectiveDetail(report, readJson<Report>(cli.baseline)) };
  }
  if (cli.json !== null) {
    mkdirSync(dirname(resolve(cli.json)), { recursive: true });
    writeFileSync(cli.json, `${JSON.stringify(report, null, 2)}\n`);
  }
  if (!cli.quiet) process.stdout.write(`${formatTable(report)}\n`);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
