import { createHash } from "node:crypto";

/**
 * Pure, deterministic parts of the engram evaluation harness: the seeded world
 * generator, rank metrics, aggregation, the objective and the hill-climb
 * parameter space. Nothing here touches a database or the clock, so it can be
 * tested fast and reused by the CLI in memt-engram-eval.ts.
 */

export const TUNE_SEEDS: readonly number[] = [1101, 1213, 1327, 1439, 1553];
/** Held out in round one, then scored six times while backing off; round two uses them for validation only. */
export const TEST_SEEDS: readonly number[] = [7919, 8011, 8123, 8237, 8353];
/** Drawn fresh for round two (2026-12-02) and scored once, for its final table. */
export const FINAL_SEEDS: readonly number[] = [2671, 3389, 4507, 5651, 6763];

export type SeedSetName = "tune" | "test" | "final";

export function seedsFor(name: SeedSetName): readonly number[] {
  return name === "tune" ? TUNE_SEEDS : name === "test" ? TEST_SEEDS : FINAL_SEEDS;
}

export function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface WorldConfig {
  readonly dim: number;
  readonly domains: number;
  readonly topicsPerDomain: number;
  readonly hotTopics: number;
  readonly quietTopics: number;
  readonly bgPerTopic: number;
  readonly workhorsesPerTopic: number;
  readonly hubs: number;
  readonly s1GoldsPerQuietTopic: number;
  readonly s4Golds: number;
  readonly hardNegativesPerGold: number;
  readonly s2Groups: number;
  readonly s2GroupSizes: readonly number[];
  readonly s2UsesPerGroup: number;
  readonly s2MassedDecoyShare: number;
  readonly s2MassedBurst: number;
  /** Share of S2 search-uses reported against a wrong engram; the other scenarios use `useNoise`. */
  readonly s2UseNoise: number;
  readonly s3Pairs: number;
  readonly s3OldUses: number;
  readonly s3NewUses: number;
  readonly s6Pairs: number;
  readonly s6Uses: number;
  readonly s6SpuriousPairs: number;
  /**
   * Active days: calendar days with any simulated write. The engine's lived
   * time is per scope and per hour, so on an active day a scope ages only in
   * the hours it is written (records at 08:xx, tasks at 09:00, 10:30, 12:00
   * and 13:30), and a scope nothing touches does not age at all.
   */
  readonly livedDays: number;
  readonly hotShare: number;
  readonly backgroundTasksPerDay: readonly [number, number];
  readonly hubUseChance: number;
  readonly hubCoReportChance: number;
  readonly useNoise: number;
  readonly findOtherwise: number;
  readonly paraphraseSwap: number;
  readonly queryVectorNoise: number;
  readonly testParaphrases: number;
  readonly awayGapDays: number;
  readonly consolidateEveryLivedDays: number;
  /** 0: one scope per topic. n > 0: the topics are dealt into n shared scopes. */
  readonly sharedScopes: number;
  /**
   * Always-on bots, one per shared scope from the first: bot b reports one of
   * its own engrams used once an hour, from `firstHour` to `lastHour` of every
   * calendar day, active or not. Needs `sharedScopes` of at least as many.
   */
  readonly bots: readonly { readonly firstHour: number; readonly lastHour: number }[];
  readonly engramsPerBot: number;
}

export const DEFAULT_WORLD_CONFIG: WorldConfig = Object.freeze({
  dim: 384,
  domains: 8,
  topicsPerDomain: 6,
  hotTopics: 10,
  quietTopics: 8,
  bgPerTopic: 32,
  workhorsesPerTopic: 3,
  hubs: 12,
  s1GoldsPerQuietTopic: 4,
  s4Golds: 36,
  hardNegativesPerGold: 2,
  s2Groups: 36,
  s2GroupSizes: [2, 3, 3, 4],
  s2UsesPerGroup: 8,
  s2MassedDecoyShare: 1 / 3,
  s2MassedBurst: 4,
  s2UseNoise: 0.15,
  s3Pairs: 24,
  s3OldUses: 10,
  s3NewUses: 4,
  s6Pairs: 20,
  s6Uses: 6,
  s6SpuriousPairs: 20,
  livedDays: 90,
  hotShare: 0.8,
  backgroundTasksPerDay: [1, 3] as const,
  hubUseChance: 0.5,
  hubCoReportChance: 0.3,
  useNoise: 0.15,
  findOtherwise: 0.7,
  paraphraseSwap: 0.5,
  queryVectorNoise: 0.8,
  testParaphrases: 2,
  awayGapDays: 180,
  consolidateEveryLivedDays: 7,
  sharedScopes: 0,
  bots: [],
  engramsPerBot: 8,
});

/**
 * Report-only world variants. Each changes generation, so a variant is only
 * comparable with other arms run on the same variant, never with the default
 * baselines or the objective.
 */
export const WORLD_VARIANTS: Readonly<Record<string, Partial<WorldConfig>>> = {
  default: {},
  /** S2 with a bad reporter: 40% of uses go to a wrong engram, and the right one is used only twice. */
  "s2-noisy": { s2UsesPerGroup: 2, s2UseNoise: 0.4 },
  /**
   * The same content dealt into ten shared scopes of about five topics each,
   * two of which also host an always-on bot: one writes every hour of every
   * calendar day, one every hour from 08:00 to 20:00.
   */
  shared: { sharedScopes: 10, bots: [{ firstHour: 0, lastHour: 23 }, { firstHour: 8, lastHour: 20 }] },
};

/** The worlds a climb scores and mixes by default. */
export const CLIMB_WORLDS: readonly string[] = ["default", "shared"];

export function worldConfigFor(variant: string): WorldConfig {
  const override = WORLD_VARIANTS[variant];
  if (override === undefined) throw new Error(`unknown world variant ${variant}`);
  return { ...DEFAULT_WORLD_CONFIG, ...override };
}

export const SIM_START_MS = Date.UTC(2026, 0, 5, 0, 0, 0);
export const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export type EngramKind =
  | "bot"
  | "bg"
  | "workhorse"
  | "hub"
  | "s1-gold"
  | "s1-neg"
  | "s4-gold"
  | "s4-neg"
  | "s2-sib"
  | "s3-old"
  | "s3-new"
  | "s6-a"
  | "s6-b"
  | "s6-c"
  | "s6-d";

export type Outcome = "verified" | "observed";

export interface EngramSpec {
  readonly key: string;
  readonly kind: EngramKind;
  readonly topic: number;
  readonly domain: string;
  readonly scope: string;
  readonly condition: string;
  readonly recommendation: string;
  readonly vector: Float32Array;
  /** Index into World.livedCalendarDays. */
  readonly recordDay: number;
  readonly outcome: Outcome;
  readonly confidence: number;
}

export interface QuerySpec {
  readonly text: string;
  readonly vector: Float32Array;
}

/**
 * The agent searches, then reports a use. Random draws are fixed at generation
 * time (common random numbers) so two arms only diverge through what the
 * ranking shows the agent.
 */
export interface SearchUseTask {
  readonly kind: "search-use";
  readonly scenario: "S2" | "S3" | "S6";
  readonly day: number;
  readonly slot: number;
  readonly query: QuerySpec;
  /** The first key is the one the agent searched for; all keys are reported in one call. */
  readonly useKeys: readonly string[];
  /** Which key gets swapped for a wrong engram when the use is noisy. */
  readonly noisySlot: number;
  readonly wrongPool: readonly string[];
  readonly uWrong: number;
  readonly uFind: number;
  readonly uPick: number;
}

export interface DirectUseTask {
  readonly kind: "direct-use";
  readonly scenario: "background" | "hub" | "S2-massed-decoy";
  readonly day: number;
  readonly slot: number;
  readonly useKeys: readonly string[];
}

export type Task = SearchUseTask | DirectUseTask;

export type TestScenario = "S1" | "S2" | "S3" | "S4" | "S6" | "S6-spurious";

/** An always-on bot: it reports `keys[i % keys.length]` used in its i-th lived hour. */
export interface Bot {
  readonly scope: string;
  readonly keys: readonly string[];
  readonly firstHour: number;
  readonly lastHour: number;
}

export interface TestQuery {
  readonly scenario: TestScenario;
  readonly query: QuerySpec;
  readonly goldKey: string;
  /** S3 only: the engram that used to work. */
  readonly rivalKey?: string;
  readonly massedDecoy?: boolean;
}

export interface World {
  readonly seed: number;
  readonly config: WorldConfig;
  readonly engrams: readonly EngramSpec[];
  /** Calendar day offset from SIM_START_MS of each active day (see WorldConfig.livedDays), strictly increasing. */
  readonly livedCalendarDays: readonly number[];
  readonly tasks: readonly Task[];
  readonly consolidateDays: readonly number[];
  readonly tests: readonly TestQuery[];
  /** Calendar day offset of the evaluation; never a lived day. */
  readonly evalCalendarDay: number;
  /** Engrams counted as "hot" for the S4 intrusion metric: hot-topic workhorses and hubs. */
  readonly hotKeys: readonly string[];
  /** Bots run from 09:00 of calendar day 0 through the last active day. */
  readonly bots: readonly Bot[];
}

export function botTimeMs(calendarDay: number, hour: number): number {
  return SIM_START_MS + calendarDay * DAY_MS + hour * HOUR_MS + 20 * 60 * 1000;
}

export function recordTimeMs(world: World, day: number, ordinal: number): number {
  return (
    SIM_START_MS +
    world.livedCalendarDays[day]! * DAY_MS +
    8 * HOUR_MS +
    (ordinal % 3000) * 1000
  );
}

export function taskTimeMs(world: World, day: number, slot: number): number {
  return (
    SIM_START_MS +
    world.livedCalendarDays[day]! * DAY_MS +
    9 * HOUR_MS +
    slot * 90 * 60 * 1000
  );
}

export function consolidateTimeMs(world: World, day: number): number {
  return SIM_START_MS + world.livedCalendarDays[day]! * DAY_MS + 23 * HOUR_MS;
}

export function evalTimeMs(world: World): number {
  return SIM_START_MS + world.evalCalendarDay * DAY_MS + 9 * HOUR_MS;
}

const DOMAIN_NAMES = [
  "ops",
  "engineering",
  "security",
  "deploy",
  "database",
  "networking",
  "observability",
  "release",
] as const;

/** Real words shared across engrams, sampled with a Zipf law so IDF matters. */
const FILLERS = [
  "service", "error", "timeout", "latency", "request", "cluster", "node",
  "config", "restart", "spike", "slow", "fails", "update", "build", "job",
  "memory", "disk", "network", "queue", "cache", "token", "client", "server",
  "release", "test", "logs", "alert", "load", "retry", "worker", "storage",
  "backup", "schema", "index", "session", "permission", "certificate",
  "process", "thread", "limit",
] as const;

const QUERY_TEMPLATES: readonly ((body: string) => string)[] = [
  (b) => `what do we do when ${b}?`,
  (b) => `how should I handle ${b}`,
  (b) => `${b} again, what was the fix`,
  (b) => `when ${b} happens what is the procedure`,
  (b) => `${b}`,
];

const CONSONANTS = "bdfgklmnprtvz";
const VOWELS = "aeiou";
const FINALS = "kmnprtvz";

class Lexicon {
  private readonly used = new Set<string>();
  constructor(private readonly rng: () => number) {
    for (const f of FILLERS) this.used.add(f);
  }

  word(): string {
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      const syllables = 2 + Math.floor(this.rng() * 2);
      let w = "";
      for (let i = 0; i < syllables; i += 1) {
        w += CONSONANTS[Math.floor(this.rng() * CONSONANTS.length)]!;
        w += VOWELS[Math.floor(this.rng() * VOWELS.length)]!;
      }
      w += FINALS[Math.floor(this.rng() * FINALS.length)]!;
      if (this.used.has(w)) continue;
      this.used.add(w);
      return w;
    }
    throw new Error("lexicon exhausted");
  }
}

function normalize(v: Float32Array): Float32Array {
  let n = 0;
  for (let i = 0; i < v.length; i += 1) n += v[i]! * v[i]!;
  const inv = n > 0 ? 1 / Math.sqrt(n) : 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i += 1) out[i] = v[i]! * inv;
  return out;
}

function randomUnit(rng: () => number, dim: number): Float32Array {
  const v = new Float32Array(dim);
  for (let i = 0; i < dim; i += 1) v[i] = rng() + rng() + rng() - 1.5;
  return normalize(v);
}

function perturb(
  base: Float32Array,
  rng: () => number,
  scale: number,
): Float32Array {
  const noise = randomUnit(rng, base.length);
  const out = new Float32Array(base.length);
  for (let i = 0; i < base.length; i += 1) out[i] = base[i]! + noise[i]! * scale;
  return normalize(out);
}

function mix(
  a: Float32Array,
  wa: number,
  b: Float32Array,
  wb: number,
): Float32Array {
  const out = new Float32Array(a.length);
  for (let i = 0; i < a.length; i += 1) out[i] = a[i]! * wa + b[i]! * wb;
  return normalize(out);
}

export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) dot += a[i]! * b[i]!;
  return dot;
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

function shuffle<T>(rng: () => number, items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function distinctDays(
  rng: () => number,
  lo: number,
  hi: number,
  count: number,
): number[] {
  const span = Math.max(0, hi - lo + 1);
  const pool: number[] = [];
  for (let d = lo; d <= hi; d += 1) pool.push(d);
  return shuffle(rng, pool)
    .slice(0, Math.min(count, span))
    .sort((a, b) => a - b);
}

function zipfSampler(rng: () => number, n: number, s: number): () => number {
  const weights: number[] = [];
  let total = 0;
  for (let i = 1; i <= n; i += 1) {
    const w = 1 / Math.pow(i, s);
    weights.push(w);
    total += w;
  }
  const cdf: number[] = [];
  let acc = 0;
  for (const w of weights) {
    acc += w / total;
    cdf.push(acc);
  }
  return () => {
    const u = rng();
    for (let i = 0; i < cdf.length; i += 1) if (u <= cdf[i]!) return i;
    return n - 1;
  };
}

interface Topic {
  readonly index: number;
  readonly domainIndex: number;
  readonly centroid: Float32Array;
  /** Concept slots, each a list of interchangeable words. */
  readonly concepts: readonly (readonly string[])[];
  readonly heat: "hot" | "cold" | "quiet";
}

interface ConceptChoice {
  readonly slot: number;
  readonly synonym: number;
}

/** Generates a complete, deterministic scenario world from a seed. */
export function generateWorld(
  seed: number,
  config: WorldConfig = DEFAULT_WORLD_CONFIG,
): World {
  const rng = makeRng(seed);
  const lex = new Lexicon(makeRng(seed ^ 0x5bd1e995));
  const filler = zipfSampler(rng, FILLERS.length, 1.1);
  const dim = config.dim;
  const nDays = config.livedDays;

  const livedCalendarDays: number[] = [];
  {
    let cal = 0;
    const vacations = new Set(distinctDays(rng, 10, nDays - 10, 3));
    for (let d = 0; d < nDays; d += 1) {
      livedCalendarDays.push(cal);
      let gap = 1;
      while (rng() < 0.45) gap += 1;
      if (vacations.has(d)) gap += 14 + Math.floor(rng() * 17);
      cal += gap;
    }
  }
  const evalCalendarDay = livedCalendarDays[nDays - 1]! + 1;

  const domainCentroids: Float32Array[] = [];
  const domainWords: string[][] = [];
  const domainConcepts: string[][] = [];
  for (let d = 0; d < config.domains; d += 1) {
    domainCentroids.push(randomUnit(rng, dim));
    domainWords.push([lex.word(), lex.word(), lex.word()]);
    domainConcepts.push([lex.word(), lex.word(), lex.word()]);
  }

  const nTopics = config.domains * config.topicsPerDomain;
  const heatOrder = shuffle(
    rng,
    Array.from({ length: nTopics }, (_, i) => i),
  );
  const heatOf = new Map<number, "hot" | "cold" | "quiet">();
  heatOrder.forEach((t, i) =>
    heatOf.set(
      t,
      i < config.hotTopics
        ? "hot"
        : i < config.hotTopics + config.quietTopics
          ? "quiet"
          : "cold",
    ),
  );

  const topics: Topic[] = [];
  for (let t = 0; t < nTopics; t += 1) {
    const domainIndex = t % config.domains;
    // Slot 0 is shared by every topic in the domain, so neighbouring topics
    // (hot next to cold) compete lexically as well as by vector.
    const concepts: string[][] = [domainConcepts[domainIndex]!];
    for (let c = 1; c < 4; c += 1) concepts.push([lex.word(), lex.word(), lex.word()]);
    topics.push({
      index: t,
      domainIndex,
      centroid: mix(domainCentroids[domainIndex]!, 0.75, randomUnit(rng, dim), 0.66),
      concepts,
      heat: heatOf.get(t)!,
    });
  }
  const hotTopics = topics.filter((t) => t.heat === "hot");
  const coldTopics = topics.filter((t) => t.heat === "cold");
  const quietTopics = topics.filter((t) => t.heat === "quiet");

  const engrams: EngramSpec[] = [];
  let keyCounter = 0;
  const nextKey = (kind: EngramKind): string => {
    keyCounter += 1;
    return `${kind}-${keyCounter}`;
  };
  const fillers = (min: number, max: number): string[] => {
    const n = min + Math.floor(rng() * (max - min + 1));
    const out: string[] = [];
    for (let i = 0; i < n; i += 1) out.push(FILLERS[filler()]!);
    return out;
  };
  const randomOutcome = (): Outcome => (rng() < 0.4 ? "verified" : "observed");
  const randomConfidence = (): number => 0.6 + rng() * 0.3;
  const domainName = (topic: Topic): string => DOMAIN_NAMES[topic.domainIndex % DOMAIN_NAMES.length]!;
  const scopeFor = (topic: Topic): string => `t${topic.index}`;
  const conceptWords = (topic: Topic, choices: readonly ConceptChoice[]): string[] =>
    choices.map((c) => topic.concepts[c.slot]![c.synonym]!);
  const chooseConcepts = (n: number): ConceptChoice[] =>
    shuffle(rng, [0, 1, 2, 3])
      .slice(0, n)
      .map((slot) => ({ slot, synonym: Math.floor(rng() * 3) }));

  const add = (
    spec: Omit<EngramSpec, "key" | "domain" | "scope"> & { topicRef: Topic },
  ): EngramSpec => {
    const { topicRef, ...rest } = spec;
    const engram: EngramSpec = {
      ...rest,
      key: nextKey(spec.kind),
      domain: domainName(topicRef),
      scope: scopeFor(topicRef),
    };
    engrams.push(engram);
    return engram;
  };

  const paraphrase = (
    topic: Topic,
    choices: readonly ConceptChoice[],
    specific: string | null,
    vectorCenter: Float32Array,
  ): QuerySpec => {
    const words: string[] = [];
    for (const c of choices) {
      let syn = c.synonym;
      if (rng() < config.paraphraseSwap) syn = (syn + 1 + Math.floor(rng() * 2)) % 3;
      words.push(topic.concepts[c.slot]![syn]!);
    }
    if (specific !== null && rng() < 0.3) words.push(specific);
    if (rng() < 0.5) words.push(pick(rng, domainWords[topic.domainIndex]!));
    words.push(...fillers(1, 2));
    const body = shuffle(rng, words).join(" ");
    return {
      text: pick(rng, QUERY_TEMPLATES)(body),
      vector: perturb(vectorCenter, rng, config.queryVectorNoise),
    };
  };

  const conditionText = (words: readonly string[]): string =>
    `When ${words.join(" ")}`;
  const recommendationText = (): string =>
    `${lex.word()} the ${lex.word()} then ${lex.word()} ${FILLERS[filler()]!}`;

  // Hubs: generic, heavily used, irrelevant to any specific query.
  const hubSum = new Float32Array(dim);
  for (const c of domainCentroids) for (let i = 0; i < dim; i += 1) hubSum[i] = hubSum[i]! + c[i]!;
  const hubCenter = normalize(hubSum);
  const hubs: EngramSpec[] = [];
  for (let h = 0; h < config.hubs; h += 1) {
    const topic = pick(rng, topics);
    hubs.push(
      add({
        kind: "hub",
        topicRef: topic,
        topic: topic.index,
        condition: conditionText([
          lex.word(),
          pick(rng, domainWords[topic.domainIndex]!),
          ...fillers(3, 4),
        ]),
        recommendation: recommendationText(),
        vector: perturb(hubCenter, rng, 0.9),
        recordDay: 0,
        outcome: "verified",
        confidence: 0.85,
      }),
    );
  }

  // Background engrams per topic; the first few of each topic are its workhorses.
  const workhorsesByTopic = new Map<number, EngramSpec[]>();
  for (const topic of topics) {
    const list: EngramSpec[] = [];
    for (let i = 0; i < config.bgPerTopic; i += 1) {
      const isWorkhorse = i < config.workhorsesPerTopic;
      // Workhorses are the general, domain-wide procedures an agent reaches for
      // often; that generality is what lets them compete with cold-topic golds.
      const words = isWorkhorse
        ? [
            topic.concepts[0]![Math.floor(rng() * 3)]!,
            ...conceptWords(topic, chooseConcepts(1)),
            pick(rng, domainWords[topic.domainIndex]!),
            lex.word(),
            ...fillers(1, 2),
          ]
        : [
            ...conceptWords(topic, chooseConcepts(2)),
            lex.word(),
            ...(rng() < 0.5 ? [pick(rng, domainWords[topic.domainIndex]!)] : []),
            ...fillers(1, 2),
          ];
      const e = add({
        kind: isWorkhorse ? "workhorse" : "bg",
        topicRef: topic,
        topic: topic.index,
        condition: conditionText(shuffle(rng, words)),
        recommendation: recommendationText(),
        vector: isWorkhorse
          ? perturb(mix(domainCentroids[topic.domainIndex]!, 0.85, topic.centroid, 0.53), rng, 0.8)
          : perturb(topic.centroid, rng, 1.2),
        recordDay: isWorkhorse
          ? Math.floor(rng() * Math.floor(nDays * 0.3))
          : Math.floor(rng() * nDays),
        outcome: randomOutcome(),
        confidence: randomConfidence(),
      });
      if (isWorkhorse) list.push(e);
    }
    workhorsesByTopic.set(topic.index, list);
  }

  const tests: TestQuery[] = [];
  const tasks: Task[] = [];

  // S1 and S4: an unused gold with hard negatives that share two of its three concepts.
  const addGoldWithNegatives = (
    topic: Topic,
    goldKind: "s1-gold" | "s4-gold",
    negKind: "s1-neg" | "s4-neg",
    scenario: "S1" | "S4",
  ): void => {
    const choices = chooseConcepts(3);
    const specific = lex.word();
    const vec = perturb(topic.centroid, rng, 0.6);
    const gold = add({
      kind: goldKind,
      topicRef: topic,
      topic: topic.index,
      condition: conditionText([...conceptWords(topic, choices), specific, ...fillers(1, 2)]),
      recommendation: recommendationText(),
      vector: vec,
      recordDay: Math.floor(rng() * nDays),
      outcome: randomOutcome(),
      confidence: randomConfidence(),
    });
    const usedSlots = new Set(choices.map((c) => c.slot));
    const spareSlot = [0, 1, 2, 3].find((s) => !usedSlots.has(s))!;
    for (let n = 0; n < config.hardNegativesPerGold; n += 1) {
      const keep = shuffle(rng, choices).slice(0, 2);
      const negChoices = [...keep, { slot: spareSlot, synonym: Math.floor(rng() * 3) }];
      add({
        kind: negKind,
        topicRef: topic,
        topic: topic.index,
        condition: conditionText([...conceptWords(topic, negChoices), lex.word(), ...fillers(1, 2)]),
        recommendation: recommendationText(),
        vector: perturb(vec, rng, 0.7),
        recordDay: Math.floor(rng() * nDays),
        outcome: randomOutcome(),
        confidence: randomConfidence(),
      });
    }
    for (let p = 0; p < config.testParaphrases; p += 1) {
      tests.push({
        scenario,
        query: paraphrase(topic, choices, specific, vec),
        goldKey: gold.key,
      });
    }
  };
  for (const topic of quietTopics) {
    for (let g = 0; g < config.s1GoldsPerQuietTopic; g += 1) {
      addGoldWithNegatives(topic, "s1-gold", "s1-neg", "S1");
    }
  }
  for (let g = 0; g < config.s4Golds; g += 1) {
    const hotDomain = pick(rng, hotTopics).domainIndex;
    const neighbours = coldTopics.filter((t) => t.domainIndex === hotDomain);
    addGoldWithNegatives(pick(rng, neighbours.length > 0 ? neighbours : coldTopics), "s4-gold", "s4-neg", "S4");
  }

  // Near-tie group: same concepts, same outcome, close confidence, distinct recommendations.
  const nearTieGroup = (
    topic: Topic,
    size: number,
    kinds: readonly EngramKind[],
    recordDayMax: number,
  ): {
    members: EngramSpec[];
    choices: ConceptChoice[];
    specific: string;
    center: Float32Array;
  } => {
    const choices = chooseConcepts(3);
    const specific = lex.word();
    const center = perturb(topic.centroid, rng, 0.6);
    const outcome = randomOutcome();
    const confidence = randomConfidence();
    const members: EngramSpec[] = [];
    for (let i = 0; i < size; i += 1) {
      members.push(
        add({
          kind: kinds[Math.min(i, kinds.length - 1)]!,
          topicRef: topic,
          topic: topic.index,
          condition: conditionText([...conceptWords(topic, choices), specific, lex.word()]),
          recommendation: recommendationText(),
          vector: perturb(center, rng, 0.35),
          recordDay: Math.floor(rng() * recordDayMax),
          outcome,
          confidence: Math.min(0.95, Math.max(0.5, confidence + (rng() - 0.5) * 0.06)),
        }),
      );
    }
    return { members, choices, specific, center };
  };

  const searchTask = (
    scenario: "S2" | "S3" | "S6",
    day: number,
    query: QuerySpec,
    useKeys: readonly string[],
    noisySlot: number,
    wrongPool: readonly string[],
  ): SearchUseTask => ({
    kind: "search-use",
    scenario,
    day,
    slot: Math.floor(rng() * 4),
    query,
    useKeys,
    noisySlot,
    wrongPool,
    uWrong: rng(),
    uFind: rng(),
    uPick: rng(),
  });

  // S2: usage disambiguation among near-ties, with massed-use decoys in a share of groups.
  for (let g = 0; g < config.s2Groups; g += 1) {
    const topic = pick(rng, coldTopics);
    const size = pick(rng, config.s2GroupSizes);
    const group = nearTieGroup(topic, size, ["s2-sib"], Math.max(1, Math.floor(nDays * 0.2)));
    const goldIndex = Math.floor(rng() * size);
    const gold = group.members[goldIndex]!;
    const siblings = group.members.filter((m) => m !== gold).map((m) => m.key);
    const firstDay = Math.max(...group.members.map((m) => m.recordDay)) + 1;
    for (const day of distinctDays(rng, firstDay, nDays - 1, config.s2UsesPerGroup)) {
      tasks.push(
        searchTask(
          "S2",
          day,
          paraphrase(topic, group.choices, group.specific, group.center),
          [gold.key],
          0,
          siblings,
        ),
      );
    }
    const massed = rng() < config.s2MassedDecoyShare && siblings.length > 0;
    if (massed) {
      const decoy = pick(rng, siblings);
      const day = firstDay + Math.floor(rng() * Math.max(1, nDays - 1 - firstDay));
      for (let k = 0; k < config.s2MassedBurst; k += 1) {
        tasks.push({
          kind: "direct-use",
          scenario: "S2-massed-decoy",
          day: Math.min(nDays - 1, day),
          slot: k,
          useKeys: [decoy],
        });
      }
    }
    for (let p = 0; p < config.testParaphrases; p += 1) {
      tests.push({
        scenario: "S2",
        query: paraphrase(topic, group.choices, group.specific, group.center),
        goldKey: gold.key,
        massedDecoy: massed,
      });
    }
  }

  // S3: drift. Old works early and is used often; New works later and is used less.
  for (let p = 0; p < config.s3Pairs; p += 1) {
    const topic = pick(rng, coldTopics);
    const group = nearTieGroup(topic, 2, ["s3-old", "s3-new"], Math.max(1, Math.floor(nDays * 0.1)));
    const [oldE, newE] = group.members as [EngramSpec, EngramSpec];
    const firstDay = Math.max(oldE.recordDay, newE.recordDay) + 1;
    for (const day of distinctDays(rng, firstDay, Math.floor(nDays * 0.6), config.s3OldUses)) {
      tasks.push(
        searchTask("S3", day, paraphrase(topic, group.choices, group.specific, group.center), [oldE.key], 0, [newE.key]),
      );
    }
    for (const day of distinctDays(rng, Math.floor(nDays * 0.75), nDays - 1, config.s3NewUses)) {
      tasks.push(
        searchTask("S3", day, paraphrase(topic, group.choices, group.specific, group.center), [newE.key], 0, [oldE.key]),
      );
    }
    for (let q = 0; q < config.testParaphrases; q += 1) {
      tests.push({
        scenario: "S3",
        query: paraphrase(topic, group.choices, group.specific, group.center),
        goldKey: newE.key,
        rivalKey: oldE.key,
      });
    }
  }

  // S6: a lexically and semantically distant partner used together with a matching engram.
  const linkedPair = (
    kindA: EngramKind,
    kindB: EngramKind,
  ): { topic: Topic; a: EngramSpec; b: EngramSpec; choices: ConceptChoice[]; specific: string } => {
    const topic = pick(rng, coldTopics);
    const otherTopics = topics.filter((t) => t.domainIndex !== topic.domainIndex && t.heat !== "hot");
    const far = pick(rng, otherTopics);
    const choices = chooseConcepts(3);
    const specific = lex.word();
    const recordDayMax = Math.max(1, Math.floor(nDays * 0.2));
    const a = add({
      kind: kindA,
      topicRef: topic,
      topic: topic.index,
      condition: conditionText([...conceptWords(topic, choices), specific, ...fillers(1, 1)]),
      recommendation: recommendationText(),
      vector: perturb(topic.centroid, rng, 0.6),
      recordDay: Math.floor(rng() * recordDayMax),
      outcome: randomOutcome(),
      confidence: randomConfidence(),
    });
    const b = add({
      kind: kindB,
      topicRef: far,
      topic: far.index,
      condition: conditionText([...conceptWords(far, chooseConcepts(2)), lex.word(), lex.word()]),
      recommendation: recommendationText(),
      vector: perturb(far.centroid, rng, 0.6),
      recordDay: Math.floor(rng() * recordDayMax),
      outcome: randomOutcome(),
      confidence: randomConfidence(),
    });
    return { topic, a, b, choices, specific };
  };
  for (let p = 0; p < config.s6Pairs; p += 1) {
    const { topic, a, b, choices, specific } = linkedPair("s6-a", "s6-b");
    const firstDay = Math.max(a.recordDay, b.recordDay) + 1;
    for (const day of distinctDays(rng, firstDay, nDays - 1, config.s6Uses)) {
      tasks.push(
        searchTask("S6", day, paraphrase(topic, choices, specific, a.vector), [a.key, b.key], 1, []),
      );
    }
    for (let q = 0; q < config.testParaphrases; q += 1) {
      tests.push({ scenario: "S6", query: paraphrase(topic, choices, specific, a.vector), goldKey: b.key });
    }
  }
  for (let p = 0; p < config.s6SpuriousPairs; p += 1) {
    const { topic, a, b, choices, specific } = linkedPair("s6-c", "s6-d");
    const day = Math.max(a.recordDay, b.recordDay) + 1 + Math.floor(rng() * Math.floor(nDays * 0.5));
    tasks.push(
      searchTask("S6", Math.min(nDays - 1, day), paraphrase(topic, choices, specific, a.vector), [a.key, b.key], 1, []),
    );
    tests.push({ scenario: "S6-spurious", query: paraphrase(topic, choices, specific, a.vector), goldKey: b.key });
  }

  // Background: 80/20 hot/cold usage of topic workhorses, plus habitual hub use.
  const [minTasks, maxTasks] = config.backgroundTasksPerDay;
  for (let day = 0; day < nDays; day += 1) {
    const n = minTasks + Math.floor(rng() * (maxTasks - minTasks + 1));
    for (let i = 0; i < n; i += 1) {
      const topic = rng() < config.hotShare ? pick(rng, hotTopics) : pick(rng, coldTopics);
      const ready = workhorsesByTopic.get(topic.index)!.filter((w) => w.recordDay <= day);
      if (ready.length === 0) continue;
      const w = pick(rng, ready);
      const keys = [w.key];
      if (rng() < config.hubCoReportChance) keys.push(pick(rng, hubs).key);
      tasks.push({ kind: "direct-use", scenario: "background", day, slot: Math.floor(rng() * 4), useKeys: keys });
    }
    if (rng() < config.hubUseChance) {
      tasks.push({ kind: "direct-use", scenario: "hub", day, slot: Math.floor(rng() * 4), useKeys: [pick(rng, hubs).key] });
    }
  }

  tasks.sort((x, y) => x.day - y.day || x.slot - y.slot);

  const consolidateDays: number[] = [];
  for (let d = config.consolidateEveryLivedDays - 1; d < nDays; d += config.consolidateEveryLivedDays) {
    consolidateDays.push(d);
  }

  const hotKeys = [
    ...hubs.map((h) => h.key),
    ...hotTopics.flatMap((t) => workhorsesByTopic.get(t.index)!.map((w) => w.key)),
  ];

  const shared = shareScopes(seed, config, topics.length, engrams, keyCounter);
  return {
    seed,
    config,
    engrams: shared.engrams,
    livedCalendarDays,
    tasks,
    consolidateDays,
    tests,
    evalCalendarDay,
    hotKeys,
    bots: shared.bots,
  };
}

/** Bot vocabulary: no filler words, and every word has a letter the generated lexicon never uses, so no query matches it. */
const BOT_SOURCES = ["heartbeat", "inbox", "digest", "webhook", "harvest", "sweep", "checkpoint", "schedule"] as const;
const BOT_ITEMS = ["messages", "hooks", "checks", "scans", "sheets", "batches", "snapshots", "receipts"] as const;
const BOT_ACTIONS = ["Archive", "Forward", "Summarise", "Replay", "Shelve", "Hash", "Stash", "Sort"] as const;

/**
 * Deals topics into shared scopes and adds the bots, from a stream of its own
 * so that every other draw, and so the default world, stays as it was.
 */
function shareScopes(
  seed: number,
  config: WorldConfig,
  nTopics: number,
  engrams: readonly EngramSpec[],
  keyCounter: number,
): { engrams: EngramSpec[]; bots: Bot[] } {
  if (config.sharedScopes === 0) {
    if (config.bots.length > 0) throw new Error("bots need shared scopes");
    return { engrams: [...engrams], bots: [] };
  }
  if (config.bots.length > config.sharedScopes) throw new Error("more bots than shared scopes");
  const rng = makeRng(seed ^ 0x2545f491);
  const order = shuffle(rng, Array.from({ length: nTopics }, (_, i) => i));
  const scopeOfTopic = new Map(order.map((topic, i) => [topic, `g${i % config.sharedScopes}`]));
  const out = engrams.map((e) => ({ ...e, scope: scopeOfTopic.get(e.topic)! }));
  const bots = config.bots.map((schedule, b): Bot => {
    const scope = `g${b}`;
    const keys: string[] = [];
    for (let i = 0; i < config.engramsPerBot; i += 1) {
      keyCounter += 1;
      const key = `bot-${keyCounter}`;
      keys.push(key);
      const k = i % BOT_SOURCES.length;
      out.push({
        key,
        kind: "bot",
        topic: -1 - b,
        domain: "automation",
        scope,
        condition: `When ${BOT_SOURCES[k]} ${BOT_ITEMS[k]} arrive`,
        recommendation: `${BOT_ACTIONS[k]} them on bot${b}`,
        vector: randomUnit(rng, config.dim),
        recordDay: 0,
        outcome: "verified",
        confidence: 0.8,
      });
    }
    return { scope, keys, firstHour: schedule.firstHour, lastHour: schedule.lastHour };
  });
  return { engrams: out, bots };
}

/** Stable digest of a world, vectors included, for determinism checks and reports. */
export function worldFingerprint(world: World): string {
  const h = createHash("sha256");
  h.update(JSON.stringify({ seed: world.seed, days: world.livedCalendarDays, eval: world.evalCalendarDay, hot: world.hotKeys }));
  for (const e of world.engrams) {
    h.update(`${e.key}|${e.kind}|${e.domain}|${e.scope}|${e.condition}|${e.recommendation}|${e.recordDay}|${e.outcome}|${e.confidence}`);
    h.update(new Uint8Array(e.vector.buffer, e.vector.byteOffset, e.vector.byteLength));
  }
  for (const t of world.tasks) {
    h.update(JSON.stringify(t, (k, v) => (k === "vector" ? undefined : v)));
    if (t.kind === "search-use") h.update(new Uint8Array(t.query.vector.buffer));
  }
  for (const t of world.tests) {
    h.update(`${t.scenario}|${t.goldKey}|${t.rivalKey ?? ""}|${t.query.text}|${t.massedDecoy === true}`);
    h.update(new Uint8Array(t.query.vector.buffer));
  }
  if (world.bots.length > 0) h.update(JSON.stringify(world.bots));
  return h.digest("hex");
}

// ---------------------------------------------------------------------------
// Metrics

export function rankOf(ids: readonly string[], gold: string): number | null {
  const i = ids.indexOf(gold);
  return i === -1 ? null : i + 1;
}

export interface RankMetrics {
  readonly n: number;
  readonly hitAt1: number;
  readonly hitAt5: number;
  readonly mrr: number;
}

export function rankMetrics(ranks: readonly (number | null)[]): RankMetrics {
  const n = ranks.length;
  if (n === 0) return { n: 0, hitAt1: 0, hitAt5: 0, mrr: 0 };
  let h1 = 0;
  let h5 = 0;
  let rr = 0;
  for (const r of ranks) {
    if (r === null) continue;
    if (r === 1) h1 += 1;
    if (r <= 5) h5 += 1;
    rr += 1 / r;
  }
  return { n, hitAt1: h1 / n, hitAt5: h5 / n, mrr: rr / n };
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx]!;
}

/** Largest position change of any id across two top-k lists; an id that leaves the list moves to k+1. */
export function maxRankChange(before: readonly string[], after: readonly string[]): number {
  const k = Math.max(before.length, after.length);
  let worst = 0;
  const ids = new Set([...before, ...after]);
  for (const id of ids) {
    const a = before.indexOf(id);
    const b = after.indexOf(id);
    const ra = a === -1 ? k + 1 : a + 1;
    const rb = b === -1 ? k + 1 : b + 1;
    worst = Math.max(worst, Math.abs(ra - rb));
  }
  return worst;
}

export interface SeedScenarioMetrics {
  readonly S1: RankMetrics;
  readonly S2: RankMetrics & { readonly massedDecoyHitAt1: number; readonly massedDecoyN: number };
  readonly S3: RankMetrics & { readonly oldAtRank1: number };
  readonly S4: {
    readonly n: number;
    readonly coldHitAt1: number;
    readonly coldMrr: number;
    readonly hotIntrusionAt5: number;
    /** Share of top-5 slots held by any engram the simulated agent uses in training. */
    readonly usedIntrusionAt5: number;
  };
  readonly S5: {
    readonly n: number;
    readonly gapDays: number;
    /** Time away: no write anywhere for `gapDays`; every ranking must be unchanged. */
    readonly pass: boolean;
    readonly changedQueryShare: number;
    readonly maxRankChange: number;
    /**
     * Time lived elsewhere: after the gap one hot scope alone is busy for 30
     * active days (240 lived hours). Among engrams outside it in the S1 and
     * S4 top-10s: the share whose trace changed at all, the share whose
     * lifecycle state changed, and their mean relative loss of accessibility;
     * and the share of S1 queries whose top-10, with the busy scope's own
     * engrams left out, changed order. -1 when the tree has no trace.
     */
    readonly busyElsewhereTraceChangedShare: number;
    readonly busyElsewhereStateChangedShare: number;
    readonly busyElsewhereAccessibilityLoss: number;
    readonly busyElsewhereS1ChangedShare: number;
  };
  /**
   * Engram lifecycle over the run, measured in lived hours of the engram's
   * own scope (as the harness itself logged them), sampled once at the end
   * of every simulated calendar day. -1 throughout on a tree without the trace.
   */
  readonly lifecycle: {
    /** Never-targeted engrams sampled (bg, S1 and S4 golds and negatives) that no noisy use reached. */
    readonly unusedSampled: number;
    readonly unusedReachedFadingShare: number;
    readonly unusedReachedDormantShare: number;
    /** Over the sampled engrams that went from active to dormant during the run. */
    readonly fadingHoursMedian: number;
    readonly fadingHoursMin: number;
    readonly fadingCalendarDaysMedian: number;
    /** Share of those whose fading stretch was shorter than LIFECYCLE_MIN_FADING_HOURS. */
    readonly shortFadeShare: number;
    /** Of the sampled engrams seen fading, the share with a question queued by the end. */
    readonly fadingAskedShare: number;
    /** Of all questions on engrams never used, the share queued while the engram was fading rather than dormant. */
    readonly askedWhileFadingShare: number;
    readonly questionsQueued: number;
    /** Engrams with at least 3 spaced uses, last used within LIFECYCLE_MIN_FADING_HOURS of the end. */
    readonly recentlyUsedN: number;
    readonly recentlyUsedActiveShare: number;
    /** Every engram used at least once (bots' own excluded): share active at the end. */
    readonly usedActiveShare: number;
  };
  readonly S6: {
    readonly status: "measured" | "not available";
    readonly note: string;
    readonly n: number;
    readonly recallAt5: number;
    readonly recallAt10: number;
    readonly spuriousAt5: number;
    readonly spreadingObserved: boolean;
  };
  readonly latency: {
    readonly n: number;
    readonly engrams: number;
    readonly p50Ms: number;
    readonly p95Ms: number;
  };
}

export interface Spread {
  readonly mean: number;
  readonly sd: number;
  readonly min: number;
  readonly max: number;
}

export function spread(values: readonly number[]): Spread {
  if (values.length === 0) return { mean: 0, sd: 0, min: 0, max: 0 };
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance =
    values.length > 1
      ? values.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (values.length - 1)
      : 0;
  return {
    mean,
    sd: Math.sqrt(variance),
    min: Math.min(...values),
    max: Math.max(...values),
  };
}

export type Aggregate = Record<string, Record<string, Spread | string>>;

/** Mean and spread across seeds of every numeric metric; booleans become 0/1 rates. */
export function aggregate(perSeed: readonly SeedScenarioMetrics[]): Aggregate {
  const out: Aggregate = {};
  if (perSeed.length === 0) return out;
  const first = perSeed[0]!;
  for (const scenario of Object.keys(first) as (keyof SeedScenarioMetrics)[]) {
    const block: Record<string, Spread | string> = {};
    const sample = first[scenario] as unknown as Record<string, unknown>;
    for (const metric of Object.keys(sample)) {
      const values = perSeed.map((m) => (m[scenario] as unknown as Record<string, unknown>)[metric]);
      if (values.every((v) => typeof v === "number")) {
        block[metric] = spread(values as number[]);
      } else if (values.every((v) => typeof v === "boolean")) {
        block[metric] = spread(values.map((v) => (v === true ? 1 : 0)));
      } else if (values.every((v) => typeof v === "string")) {
        const distinct = [...new Set(values as string[])];
        block[metric] = distinct.join(" | ");
      }
    }
    out[scenario] = block;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Objective

export interface ReportLike {
  readonly seeds: readonly number[];
  readonly harness?: { readonly jobs?: number; readonly queryMode?: string; readonly world?: string };
  readonly perSeed?: readonly { readonly seed: number; readonly metrics: SeedScenarioMetrics }[];
  readonly features: { readonly recordUse: boolean };
  readonly aggregate: Aggregate;
}

export interface ObjectiveDetail {
  readonly score: number;
  readonly gains: Record<string, number>;
  readonly penalties: readonly { readonly name: string; readonly shortfall: number; readonly penalty: number }[];
  readonly warnings: readonly string[];
  /** Per gain, how many paired seeds moved up, down or not at all. */
  readonly seedConsistency: Record<string, { readonly up: number; readonly down: number; readonly same: number }>;
}

/** Absolute slack before a guardrail counts as lost; about 3 flipped queries across 5 seeds. */
export const GUARD_TOLERANCE = 0.01;
/**
 * An unused engram must spend at least this many lived hours of its scope
 * fading before it goes dormant. No scope lives more than 24 hours a day, so
 * 72 such hours are at least three calendar days: a daily consolidation pass
 * meets the engram at least three times while it fades. Any scope quieter
 * than one that lives every hour gets more calendar days for the same hours.
 */
export const LIFECYCLE_MIN_FADING_HOURS = 72;
/** Lifecycle guards: at most this share of unused engrams may fade too briefly, at least 1 minus it of recently used ones stay active. */
export const LIFECYCLE_TOLERANCE = 0.05;
/**
 * 240 lived hours in one other scope may change the lifecycle state of at
 * most this share of probed engrams elsewhere, and the top-10 of at most this
 * share of S1 queries.
 */
export const BUSY_ELSEWHERE_LIMIT = 0.05;
export const LATENCY_RATIO_LIMIT = 1.5;
export const LATENCY_SLACK_MS = 1;

function meanOf(report: ReportLike, scenario: string, metric: string): number | null {
  const v = report.aggregate[scenario]?.[metric];
  return typeof v === "object" && v !== null ? v.mean : null;
}

function requireMean(report: ReportLike, scenario: string, metric: string): number {
  const v = meanOf(report, scenario, metric);
  if (v === null) throw new Error(`report lacks ${scenario}.${metric}`);
  return v;
}

/**
 * The scalar a hill-climb maximises.
 *
 *   score = mean(gains) - sum(penalties)
 *
 * gains (candidate minus baseline, means over the same seeds):
 *   S2 MRR, S3 MRR, and S6 recall@5 when the candidate measured S6.
 *   On a tree without recordUse, S6 is a no-link control and is left out.
 *
 * penalties, each 1 + 10 * shortfall when triggered:
 *   S1 MRR or hit@1 below baseline minus GUARD_TOLERANCE
 *   S4 cold hit@1 below baseline minus GUARD_TOLERANCE
 *   S4 hot intrusion@5 above baseline plus GUARD_TOLERANCE
 *   search p95 above baseline p95 * LATENCY_RATIO_LIMIT + LATENCY_SLACK_MS
 *   S5 failing on any seed when the candidate has recordUse (lived time promises invariance)
 *   and, absolute and only where the candidate measured them:
 *   lifecycle short-fade share above LIFECYCLE_TOLERANCE
 *   lifecycle recently-used active share below 1 - LIFECYCLE_TOLERANCE
 *   busy-elsewhere state-changed or S1-changed share above BUSY_ELSEWHERE_LIMIT
 *
 * Gains are bounded by [-1, 1], so any triggered penalty dominates them.
 * Baseline and candidate must cover the same seeds; pairing is what makes small
 * differences meaningful.
 */
export interface ObjectiveOptions {
  /**
   * Off only for parameter climbs: no EngramParams value changes how much work
   * a search does (candidate caps, FTS, the vector scan and MMR are fixed), so
   * between two points of one code version the p95 differs by machine noise
   * alone. Latency is then checked per code version instead.
   */
  readonly latencyGuard?: boolean;
}

export function objectiveDetail(
  report: ReportLike,
  baseline: ReportLike,
  options: ObjectiveOptions = {},
): ObjectiveDetail {
  const a = [...report.seeds].sort((x, y) => x - y).join(",");
  const b = [...baseline.seeds].sort((x, y) => x - y).join(",");
  if (a !== b) {
    throw new Error(`objective needs the same seeds in report (${a}) and baseline (${b})`);
  }
  const worldA = report.harness?.world ?? "default";
  const worldB = baseline.harness?.world ?? "default";
  if (worldA !== worldB) {
    throw new Error(`objective needs the same world in report (${worldA}) and baseline (${worldB})`);
  }
  const gains: Record<string, number> = {
    S2_mrr: requireMean(report, "S2", "mrr") - requireMean(baseline, "S2", "mrr"),
    S3_mrr: requireMean(report, "S3", "mrr") - requireMean(baseline, "S3", "mrr"),
  };
  const s6Status = report.aggregate["S6"]?.["status"];
  if (report.features.recordUse && s6Status === "measured") {
    gains["S6_recallAt5"] =
      requireMean(report, "S6", "recallAt5") - requireMean(baseline, "S6", "recallAt5");
  }
  const penalties: { name: string; shortfall: number; penalty: number }[] = [];
  const guardBelow = (name: string, scenario: string, metric: string): void => {
    const cand = requireMean(report, scenario, metric);
    const base = requireMean(baseline, scenario, metric);
    const shortfall = base - GUARD_TOLERANCE - cand;
    if (shortfall > 0) penalties.push({ name, shortfall, penalty: 1 + 10 * shortfall });
  };
  const guardAbove = (name: string, scenario: string, metric: string): void => {
    const cand = requireMean(report, scenario, metric);
    const base = requireMean(baseline, scenario, metric);
    const shortfall = cand - (base + GUARD_TOLERANCE);
    if (shortfall > 0) penalties.push({ name, shortfall, penalty: 1 + 10 * shortfall });
  };
  guardBelow("S1_mrr", "S1", "mrr");
  guardBelow("S1_hitAt1", "S1", "hitAt1");
  guardBelow("S4_coldHitAt1", "S4", "coldHitAt1");
  guardAbove("S4_hotIntrusionAt5", "S4", "hotIntrusionAt5");
  if (options.latencyGuard !== false) {
    const cand = requireMean(report, "latency", "p95Ms");
    const base = requireMean(baseline, "latency", "p95Ms");
    const limit = base * LATENCY_RATIO_LIMIT + LATENCY_SLACK_MS;
    if (cand > limit) {
      const shortfall = (cand - limit) / Math.max(1, limit);
      penalties.push({ name: "latency_p95", shortfall, penalty: 1 + 10 * shortfall });
    }
  }
  if (report.features.recordUse) {
    const passRate = requireMean(report, "S5", "pass");
    if (passRate < 1) {
      penalties.push({ name: "S5_awayTime", shortfall: 1 - passRate, penalty: 1 + 10 * (1 - passRate) });
    }
  }
  const limit = (name: string, scenario: string, metric: string, bound: number, side: "max" | "min"): void => {
    const v = meanOf(report, scenario, metric);
    if (v === null || v < 0) return;
    const shortfall = side === "max" ? v - bound : bound - v;
    if (shortfall > 1e-12) penalties.push({ name, shortfall, penalty: 1 + 10 * shortfall });
  };
  limit("lifecycle_shortFade", "lifecycle", "shortFadeShare", LIFECYCLE_TOLERANCE, "max");
  if ((meanOf(report, "lifecycle", "recentlyUsedN") ?? 0) > 0) {
    limit("lifecycle_recentlyUsedActive", "lifecycle", "recentlyUsedActiveShare", 1 - LIFECYCLE_TOLERANCE, "min");
  }
  limit("busyElsewhere_state", "S5", "busyElsewhereStateChangedShare", BUSY_ELSEWHERE_LIMIT, "max");
  limit("busyElsewhere_S1", "S5", "busyElsewhereS1ChangedShare", BUSY_ELSEWHERE_LIMIT, "max");
  const warnings: string[] = [];
  const jobsA = report.harness?.jobs ?? 1;
  const jobsB = baseline.harness?.jobs ?? 1;
  if (jobsA !== jobsB) {
    warnings.push(`latency measured with jobs=${jobsA} against a baseline with jobs=${jobsB}; the p95 guard is not like for like`);
  }
  if ((report.harness?.queryMode ?? "hybrid") !== (baseline.harness?.queryMode ?? "hybrid")) {
    warnings.push("query mode differs from the baseline; scores are not comparable");
  }
  const seedConsistency: Record<string, { up: number; down: number; same: number }> = {};
  const metricOf = (m: SeedScenarioMetrics, gain: string): number | null => {
    switch (gain) {
      case "S2_mrr": return m.S2.mrr;
      case "S3_mrr": return m.S3.mrr;
      case "S6_recallAt5": return m.S6.recallAt5;
      default: return null;
    }
  };
  if (report.perSeed !== undefined && baseline.perSeed !== undefined) {
    const baseBySeed = new Map(baseline.perSeed.map((p) => [p.seed, p.metrics]));
    for (const gain of Object.keys(gains)) {
      const tally = { up: 0, down: 0, same: 0 };
      for (const p of report.perSeed) {
        const b = baseBySeed.get(p.seed);
        const x = metricOf(p.metrics, gain);
        const y = b === undefined ? null : metricOf(b, gain);
        if (x === null || y === null) continue;
        if (Math.abs(x - y) < 1e-12) tally.same += 1;
        else if (x > y) tally.up += 1;
        else tally.down += 1;
      }
      seedConsistency[gain] = tally;
    }
  }
  const gainValues = Object.values(gains);
  const meanGain = gainValues.reduce((x, y) => x + y, 0) / gainValues.length;
  const score = meanGain - penalties.reduce((x, p) => x + p.penalty, 0);
  return { score, gains, penalties, warnings, seedConsistency };
}

export function objective(report: ReportLike, baseline: ReportLike, options: ObjectiveOptions = {}): number {
  return objectiveDetail(report, baseline, options).score;
}

/**
 * One objective over several worlds, each report against the baseline of its
 * own world: each gain is averaged across the worlds, and every penalty of
 * every world counts, prefixed with its world. One world gives objectiveDetail.
 */
export function mixedObjectiveDetail(
  pairs: readonly { readonly report: ReportLike; readonly baseline: ReportLike }[],
  options: ObjectiveOptions = {},
): ObjectiveDetail {
  if (pairs.length === 0) throw new Error("mixed objective needs at least one world");
  if (pairs.length === 1) return objectiveDetail(pairs[0]!.report, pairs[0]!.baseline, options);
  const details = pairs.map(({ report, baseline }) => ({
    world: report.harness?.world ?? "default",
    detail: objectiveDetail(report, baseline, options),
  }));
  const keys = Object.keys(details[0]!.detail.gains).filter((k) => details.every((d) => k in d.detail.gains));
  const gains: Record<string, number> = {};
  for (const k of keys) gains[k] = details.reduce((acc, d) => acc + d.detail.gains[k]!, 0) / details.length;
  const penalties = details.flatMap((d) => d.detail.penalties.map((p) => ({ ...p, name: `${d.world}:${p.name}` })));
  const seedConsistency: Record<string, { up: number; down: number; same: number }> = {};
  for (const d of details) {
    for (const [k, v] of Object.entries(d.detail.seedConsistency)) seedConsistency[`${d.world}:${k}`] = v;
  }
  const meanGain = keys.reduce((acc, k) => acc + gains[k]!, 0) / Math.max(1, keys.length);
  return {
    score: meanGain - penalties.reduce((acc, p) => acc + p.penalty, 0),
    gains,
    penalties,
    warnings: details.flatMap((d) => d.detail.warnings.map((w) => `${d.world}: ${w}`)),
    seedConsistency,
  };
}

// ---------------------------------------------------------------------------
// Hill-climb parameter space

export interface ParamRange {
  readonly min: number;
  readonly max: number;
  readonly scale?: "linear" | "log";
  readonly integer?: boolean;
}

/**
 * Declared search ranges, keyed by dotted path into DEFAULT_ENGRAM_PARAMS
 * (names as of packages/memt/src/engram.ts on 2026-12-02, round two: two
 * timescales and interference). Only keys present in
 * the loaded defaults are searched. A numeric key that is neither declared nor
 * excluded gets a derived range (deriveRange) and is listed under
 * derivedRangeKeys in the climb output, so a reviewer can pin it here.
 */
export const PARAM_RANGES: Readonly<Record<string, ParamRange>> = {
  initialStability: { min: 0, max: 0.5 },
  initialAccessibility: { min: 0.1, max: 0.9 },
  // Per lived hour of the engram's own scope; a quiet scope lives only a few hours a day.
  accessibilityDecayRate: { min: 0.001, max: 0.5, scale: "log" },
  stabilityProtection: { min: 0, max: 6 },
  linkShieldMax: { min: 0, max: 0.9 },
  linkShieldBase: { min: 0, max: 0.5 },
  linkShieldSlope: { min: 0, max: 0.5 },
  graceLivedHours: { min: 0, max: 168, integer: true },
  graceAccessibility: { min: 0, max: 0.8 },
  useAccessibility: { min: 0.3, max: 1 },
  // Linear so that 0, no interference, stays reachable.
  interference: { min: 0, max: 0.95 },
  stabilityGainBase: { min: 0.002, max: 0.2, scale: "log" },
  stabilityGainLogSlope: { min: 0, max: 2 },
  stabilityGainCap: { min: 0.005, max: 0.5, scale: "log" },
  spacingLivedHours: { min: 0.25, max: 48, scale: "log" },
  stabilityCap: { min: 0.3, max: 1 },
  newLinkWeight: { min: 0.05, max: 1 },
  linkReinforcement: { min: 0, max: 0.3 },
  tieMargin: { min: 0.01, max: 0.6, scale: "log" },
  tieBoostMax: { min: 0.01, max: 1, scale: "log" },
  useCountScale: { min: 0.5, max: 20, scale: "log" },
  spreadHopDecay: { min: 0.1, max: 1 },
  spreadSupportsWeight: { min: 0, max: 1 },
  spreadDistilledWeight: { min: 0, max: 1 },
  spreadCoActivatedWeight: { min: 0, max: 1 },
  spreadContradictsWeight: { min: 0, max: 1 },
  spreadMinActivation: { min: 0.01, max: 0.5, scale: "log" },
};

/**
 * Keys the climb never moves, with the reason. Outcome weights and the
 * confidence floor: the generator draws outcome and confidence independently of
 * which engram is gold, so a climber would learn "ignore outcome", which is an
 * artefact of the simulator, not a property of real vaults. Strength and its
 * thresholds drive only the lifecycle, never ranking, so the objective could
 * reach them only through its lifecycle guards; they are set from the
 * lifecycle report instead. The co-activation limit cannot move any metric
 * here (no scenario reports more than two engrams in one call).
 */
export const EXCLUDED_PARAMS: Readonly<Record<string, string>> = {
  confidenceFloor: "simulator draws confidence independently of relevance",
  verifiedWeight: "simulator draws outcome independently of relevance",
  observedWeight: "simulator draws outcome independently of relevance",
  failedWeight: "simulator draws outcome independently of relevance",
  supersededWeight: "simulator draws outcome independently of relevance",
  decayRate: "lifecycle only: strength never reaches ranking; set from the lifecycle report",
  initialStrength: "lifecycle only: strength never reaches ranking; set from the lifecycle report",
  useStrengthGain: "lifecycle only: strength never reaches ranking; set from the lifecycle report",
  fadingBelow: "lifecycle only: strength never reaches ranking; set from the lifecycle report",
  dormantBelow: "lifecycle only: strength never reaches ranking; set from the lifecycle report",
  coActivationLimit: "no scenario reports more than two engrams per call",
  spreadSupportsWeight: "no scenario forms supports links",
  spreadDistilledWeight: "no scenario answers lesson questions, so no distilled_into links form",
  spreadContradictsWeight: "no scenario answers fact questions, so no contradicts links form",
};

export interface SpaceEntry extends ParamRange {
  readonly key: string;
  readonly defaultValue: number;
  readonly derived: boolean;
}

/** Fallback range for an undeclared numeric default; returns null when no scale can be inferred. */
export function deriveRange(value: number): ParamRange | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  if (Number.isInteger(value) && value > 1) {
    return { min: Math.max(1, Math.floor(value / 3)), max: Math.ceil(value * 3), integer: true };
  }
  if (value <= 1) return { min: value / 3, max: Math.min(1, value * 3), scale: "log" };
  return { min: value / 3, max: value * 3, scale: "log" };
}

export function flattenNumeric(
  obj: Record<string, unknown>,
  prefix = "",
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix.length > 0 ? `${prefix}.${k}` : k;
    if (typeof v === "number") out[path] = v;
    else if (typeof v === "object" && v !== null && !Array.isArray(v)) {
      Object.assign(out, flattenNumeric(v as Record<string, unknown>, path));
    }
  }
  return out;
}

export function unflatten(flat: Record<string, number>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [path, value] of Object.entries(flat)) {
    const parts = path.split(".");
    let node = out;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const p = parts[i]!;
      if (typeof node[p] !== "object" || node[p] === null) node[p] = {};
      node = node[p] as Record<string, unknown>;
    }
    node[parts[parts.length - 1]!] = value;
  }
  return out;
}

export function buildSpace(
  defaults: Record<string, unknown>,
  only: readonly string[] | null = null,
): {
  space: SpaceEntry[];
  skipped: string[];
} {
  const flat = flattenNumeric(defaults);
  const space: SpaceEntry[] = [];
  const skipped: string[] = [];
  if (only !== null) {
    const missing = only.filter((k) => !(k in flat));
    if (missing.length > 0) throw new Error(`unknown climb keys: ${missing.join(", ")}`);
  }
  for (const [key, defaultValue] of Object.entries(flat).sort(([a], [b]) => a.localeCompare(b))) {
    if (only !== null ? !only.includes(key) : key in EXCLUDED_PARAMS) {
      skipped.push(key);
      continue;
    }
    const declared = PARAM_RANGES[key];
    const range = declared ?? deriveRange(defaultValue);
    if (range === null) {
      skipped.push(key);
      continue;
    }
    space.push({ key, defaultValue, derived: declared === undefined, ...range });
  }
  return { space, skipped };
}

export function toUnit(entry: SpaceEntry, value: number): number {
  const v = Math.min(entry.max, Math.max(entry.min, value));
  if (entry.max === entry.min) return 0;
  if (entry.scale === "log" && entry.min > 0) {
    return Math.log(v / entry.min) / Math.log(entry.max / entry.min);
  }
  return (v - entry.min) / (entry.max - entry.min);
}

export function fromUnit(entry: SpaceEntry, u: number): number {
  const c = Math.min(1, Math.max(0, u));
  let v =
    entry.scale === "log" && entry.min > 0
      ? entry.min * Math.pow(entry.max / entry.min, c)
      : entry.min + c * (entry.max - entry.min);
  if (entry.integer === true) v = Math.round(v);
  return Number(v.toPrecision(6));
}
