import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { canonicalJson } from "../util/hash";
import { ulid } from "../util/ulid";
import {
  DISCOVERY_TRACKER_SCHEMA,
  type DiscoveryAccuracyMetrics,
  type DiscoveryCandidate,
  type DiscoveryTrackerState,
  type FrontierRankingResult,
  type PredictReactionOptions,
  type RankFrontierOptions,
  type ReactionPrediction,
  type ReconciledPredictionOutcome,
  computeDiscoveryMetrics,
  createDiscoveryTracker,
  predictReaction,
  rankFrontierDiscoveries,
  reconcileDiscoveryVerdict,
  recordPrediction,
} from "./discovery";
import {
  type AxisState,
  type CreateTasteManifoldOptions,
  type DomainManifoldState,
  type RecordedTasteVerdict,
  type SlopSignature,
  TASTE_DOMAINS,
  TASTE_MANIFOLD_SCHEMA,
  type TasteDomain,
  TasteEngineError,
  type TasteManifold,
  type TasteVerdictInput,
  type TasteVerdictUpdateResult,
  assertAxisName,
  assertFiniteInRange,
  assertIdentifier,
  assertTasteDomain,
  assertTasteVerdictStance,
  canonicalTimestamp,
  createSafeRecord,
  createTasteManifold,
  isSafeObjectKey,
  recordTasteVerdict,
  registerSlopSignature,
  resolveHyperparameters,
} from "./manifold";
import {
  STYLE_MASTERY_GRAPH_SCHEMA,
  type FixateOnStyleRequest,
  type FixateOnStyleResult,
  type StyleMasteryDossier,
  type StyleMasteryGraph,
  createStyleMasteryGraph,
  fixateOnStyle,
  registerStyleDossier,
} from "./mastery";

export * from "./manifold";
export * from "./mastery";
export * from "./discovery";

export const TASTE_ENGINE_SNAPSHOT_SCHEMA = "kizuki.taste-engine/v1" as const;

const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;

export interface TasteEngineState {
  readonly schema: typeof TASTE_ENGINE_SNAPSHOT_SCHEMA;
  readonly canonApprovalQueue: false;
  readonly manifold: TasteManifold;
  readonly masteryGraph: StyleMasteryGraph;
  readonly discoveryTracker: DiscoveryTrackerState;
}

export interface RecordEngineVerdictResult {
  readonly state: TasteEngineState;
  readonly manifoldUpdate: TasteVerdictUpdateResult;
  readonly discoveryMatch: boolean;
  readonly discoveryOutcome: ReconciledPredictionOutcome | null;
  readonly discoveryMetrics: DiscoveryAccuracyMetrics;
  readonly updatedDossier: StyleMasteryDossier | null;
}

export interface PredictAndTrackResult {
  readonly state: TasteEngineState;
  readonly prediction: ReactionPrediction;
}

export interface RankAndTrackResult {
  readonly state: TasteEngineState;
  readonly ranking: FrontierRankingResult;
  readonly trackedPredictionIds: readonly string[];
}

export interface FixateEngineStyleOptions {
  readonly syncCounterExamplesToSlop?: boolean;
}

export interface FixateEngineStyleResult {
  readonly state: TasteEngineState;
  readonly fixation: FixateOnStyleResult;
  readonly syncedSlopSignatureIds: readonly string[];
}

export function createTasteEngineState(
  options: CreateTasteManifoldOptions = {},
): TasteEngineState {
  const now = canonicalTimestamp(options.now);
  return Object.freeze({
    schema: TASTE_ENGINE_SNAPSHOT_SCHEMA,
    canonApprovalQueue: false,
    manifold: createTasteManifold({ ...options, now }),
    masteryGraph: createStyleMasteryGraph({ now }),
    discoveryTracker: createDiscoveryTracker({ now }),
  });
}

/**
 * Unified verdict pipeline:
 * 1. Updates the Latent Taste DNA manifold via online Bayesian/EMA update.
 * 2. Reconciles any pending pre-show discovery prediction to update `discoveryHitRate`.
 * 3. Deepens an active StyleMasteryDossier when `styleId` matches a positive verdict.
 */
export function recordEngineVerdict(
  state: TasteEngineState,
  verdict: TasteVerdictInput,
): RecordEngineVerdictResult {
  const manifoldUpdate = recordTasteVerdict(state.manifold, verdict);

  const reconciled = reconcileDiscoveryVerdict(state.discoveryTracker, manifoldUpdate.verdict);

  let nextGraph = state.masteryGraph;
  let updatedDossier: StyleMasteryDossier | null = null;
  const recordedStyleId = manifoldUpdate.verdict.styleId;
  if (
    !manifoldUpdate.duplicate &&
    recordedStyleId !== null &&
    (manifoldUpdate.verdict.stance === "love" || manifoldUpdate.verdict.stance === "like")
  ) {
    const existingDossier = state.masteryGraph.dossiers[recordedStyleId];
    if (existingDossier !== undefined && existingDossier.domain === manifoldUpdate.verdict.domain) {
      const fix = fixateOnStyle(state.masteryGraph, manifoldUpdate.manifold, {
        id: existingDossier.id,
        styleName: existingDossier.name,
        domain: existingDossier.domain,
        intensity: manifoldUpdate.verdict.stance === "love" ? 0.25 : 0.12,
        evidenceVerdictIds: [manifoldUpdate.verdict.id],
        observedAt: manifoldUpdate.verdict.observedAt,
      });
      nextGraph = fix.graph;
      updatedDossier = fix.dossier;
    }
  }

  const nextState: TasteEngineState = Object.freeze({
    schema: TASTE_ENGINE_SNAPSHOT_SCHEMA,
    canonApprovalQueue: false,
    manifold: manifoldUpdate.manifold,
    masteryGraph: nextGraph,
    discoveryTracker: reconciled.tracker,
  });

  return Object.freeze({
    state: nextState,
    manifoldUpdate,
    discoveryMatch: reconciled.matched,
    discoveryOutcome: reconciled.outcome,
    discoveryMetrics: reconciled.metrics,
    updatedDossier,
  });
}

export function predictAndTrackReaction(
  state: TasteEngineState,
  candidate: DiscoveryCandidate,
  options: Omit<PredictReactionOptions, "masteryGraph"> = {},
): PredictAndTrackResult {
  const prediction = predictReaction(state.manifold, candidate, {
    ...options,
    masteryGraph: state.masteryGraph,
  });
  const nextTracker = recordPrediction(state.discoveryTracker, prediction);
  const nextState: TasteEngineState = Object.freeze({
    schema: TASTE_ENGINE_SNAPSHOT_SCHEMA,
    canonApprovalQueue: false,
    manifold: state.manifold,
    masteryGraph: state.masteryGraph,
    discoveryTracker: nextTracker,
  });
  return Object.freeze({ state: nextState, prediction });
}

export function rankAndTrackDiscoveries(
  state: TasteEngineState,
  candidates: readonly DiscoveryCandidate[],
  options: Omit<RankFrontierOptions, "masteryGraph"> & { readonly trackTopK?: number } = {},
): RankAndTrackResult {
  const ranking = rankFrontierDiscoveries(state.manifold, candidates, {
    ...options,
    masteryGraph: state.masteryGraph,
  });
  const trackCount = options.trackTopK ?? ranking.ranked.length;
  if (!Number.isSafeInteger(trackCount) || trackCount < 0) {
    throw new TasteEngineError("INVALID_INPUT", "options.trackTopK must be a non-negative integer");
  }
  let nextTracker = state.discoveryTracker;
  const trackedIds: string[] = [];
  for (const item of ranking.ranked.slice(0, trackCount)) {
    nextTracker = recordPrediction(nextTracker, item.prediction);
    trackedIds.push(item.prediction.predictionId);
  }
  const nextState: TasteEngineState = Object.freeze({
    schema: TASTE_ENGINE_SNAPSHOT_SCHEMA,
    canonApprovalQueue: false,
    manifold: state.manifold,
    masteryGraph: state.masteryGraph,
    discoveryTracker: nextTracker,
  });
  return Object.freeze({
    state: nextState,
    ranking,
    trackedPredictionIds: Object.freeze(trackedIds),
  });
}

export function fixateEngineStyle(
  state: TasteEngineState,
  request: FixateOnStyleRequest,
  options: FixateEngineStyleOptions = {},
): FixateEngineStyleResult {
  const fixation = fixateOnStyle(state.masteryGraph, state.manifold, request);
  const syncSlop = options.syncCounterExamplesToSlop ?? true;
  let nextManifold = state.manifold;
  const syncedSlopIds: string[] = [];

  if (syncSlop) {
    for (const ce of fixation.dossier.counterExamples) {
      if (ce.slopSignatureId === null || ce.triggerTags.length === 0) continue;
      nextManifold = registerSlopSignature(nextManifold, {
        id: ce.slopSignatureId,
        label: ce.failureMode,
        domain: fixation.dossier.domain,
        severity: 0.72,
        veto: false,
        triggerTags: ce.triggerTags,
        provenance: [`dossier:${fixation.dossier.id}`],
        observedAt: fixation.dossier.updatedAt,
      });
      syncedSlopIds.push(ce.slopSignatureId);
    }
  }

  const nextState: TasteEngineState = Object.freeze({
    schema: TASTE_ENGINE_SNAPSHOT_SCHEMA,
    canonApprovalQueue: false,
    manifold: nextManifold,
    masteryGraph: fixation.graph,
    discoveryTracker: state.discoveryTracker,
  });

  return Object.freeze({
    state: nextState,
    fixation,
    syncedSlopSignatureIds: Object.freeze(syncedSlopIds),
  });
}

function assertNoForbiddenKeysDeep(value: unknown, depth = 0): void {
  if (depth > 32) {
    throw new TasteEngineError("SNAPSHOT_INVALID", "snapshot nesting depth exceeded");
  }
  if (Array.isArray(value)) {
    for (const item of value) assertNoForbiddenKeysDeep(item, depth + 1);
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const key of Object.keys(value)) {
      if (!isSafeObjectKey(key)) {
        throw new TasteEngineError("SNAPSHOT_INVALID", `snapshot contains forbidden key "${key}"`);
      }
      assertNoForbiddenKeysDeep((value as Record<string, unknown>)[key], depth + 1);
    }
  }
}

function hydrateAxisState(raw: unknown): AxisState {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TasteEngineError("SNAPSHOT_INVALID", "axis state must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const axis = assertAxisName(obj["axis"]);
  const mean = assertFiniteInRange(obj["mean"], -1, 1, `axis.${axis}.mean`);
  const variance = assertFiniteInRange(obj["variance"], 0.02, 1, `axis.${axis}.variance`);
  const precision = assertFiniteInRange(obj["precision"], 0.5, 100, `axis.${axis}.precision`);
  const weight = assertFiniteInRange(obj["weight"], 0.1, 2, `axis.${axis}.weight`);
  const obs = obj["observations"];
  if (typeof obs !== "number" || !Number.isSafeInteger(obs) || obs < 0) {
    throw new TasteEngineError("SNAPSHOT_INVALID", `axis.${axis}.observations must be non-negative integer`);
  }
  const updatedAt = obj["updatedAt"] === null ? null : canonicalTimestamp(String(obj["updatedAt"]));
  return Object.freeze({ axis, mean, variance, precision, weight, observations: obs, updatedAt });
}

function hydrateSlopMap(
  raw: unknown,
  expectedDomain: TasteDomain | "global",
): Readonly<Record<string, SlopSignature>> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TasteEngineError("SNAPSHOT_INVALID", "slopSignatures must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const entries: Array<readonly [string, SlopSignature]> = [];
  for (const key of Object.keys(obj).sort()) {
    const item = obj[key];
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new TasteEngineError("SNAPSHOT_INVALID", `slopSignature.${key} must be an object`);
    }
    const s = item as Record<string, unknown>;
    const id = assertIdentifier(s["id"], "slopSignature.id");
    if (id !== key) {
      throw new TasteEngineError("SNAPSHOT_INVALID", `slopSignature key mismatch for "${key}"`);
    }
    if (s["domain"] !== expectedDomain) {
      throw new TasteEngineError("SNAPSHOT_INVALID", `slopSignature.${key} domain mismatch`);
    }
    const severity = assertFiniteInRange(s["severity"], 0, 1, `slopSignature.${key}.severity`, true);
    if (typeof s["veto"] !== "boolean") {
      throw new TasteEngineError("SNAPSHOT_INVALID", `slopSignature.${key}.veto must be boolean`);
    }
    if (
      typeof s["rejectionCount"] !== "number" ||
      !Number.isSafeInteger(s["rejectionCount"]) ||
      s["rejectionCount"] < 0
    ) {
      throw new TasteEngineError("SNAPSHOT_INVALID", `slopSignature.${key}.rejectionCount invalid`);
    }
    if (
      typeof s["acceptanceCount"] !== "number" ||
      !Number.isSafeInteger(s["acceptanceCount"]) ||
      s["acceptanceCount"] < 0
    ) {
      throw new TasteEngineError("SNAPSHOT_INVALID", `slopSignature.${key}.acceptanceCount invalid`);
    }
    const triggerTags = Array.isArray(s["triggerTags"])
      ? Object.freeze(s["triggerTags"].map((t) => String(t)))
      : (() => {
          throw new TasteEngineError("SNAPSHOT_INVALID", `slopSignature.${key}.triggerTags invalid`);
        })();
    const provenance = Array.isArray(s["provenance"])
      ? Object.freeze(s["provenance"].map((p) => String(p)))
      : (() => {
          throw new TasteEngineError("SNAPSHOT_INVALID", `slopSignature.${key}.provenance invalid`);
        })();
    const boundsObj =
      typeof s["axisBounds"] === "object" && s["axisBounds"] !== null && !Array.isArray(s["axisBounds"])
        ? (s["axisBounds"] as Record<string, unknown>)
        : {};
    const boundEntries: Array<readonly [string, { readonly min?: number; readonly max?: number }]> = [];
    for (const bk of Object.keys(boundsObj).sort()) {
      const axis = assertAxisName(bk);
      const bVal = boundsObj[bk] as Record<string, unknown>;
      const min = bVal["min"] === undefined ? undefined : assertFiniteInRange(bVal["min"], -1, 1, "bound.min");
      const max = bVal["max"] === undefined ? undefined : assertFiniteInRange(bVal["max"], -1, 1, "bound.max");
      boundEntries.push([
        axis,
        Object.freeze({
          ...(min === undefined ? {} : { min }),
          ...(max === undefined ? {} : { max }),
        }),
      ]);
    }
    entries.push([
      id,
      Object.freeze({
        id,
        label: String(s["label"] ?? ""),
        domain: expectedDomain,
        severity,
        veto: s["veto"],
        triggerTags,
        axisBounds: createSafeRecord(boundEntries),
        rejectionCount: s["rejectionCount"],
        acceptanceCount: s["acceptanceCount"],
        lastTriggeredAt: s["lastTriggeredAt"] === null ? null : canonicalTimestamp(String(s["lastTriggeredAt"])),
        provenance,
      }),
    ]);
  }
  return createSafeRecord(entries);
}

function hydrateManifold(raw: unknown): TasteManifold {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TasteEngineError("SNAPSHOT_INVALID", "manifold must be an object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj["schema"] !== TASTE_MANIFOLD_SCHEMA) {
    throw new TasteEngineError("SNAPSHOT_INVALID", `unsupported manifold schema "${String(obj["schema"])}"`);
  }
  if (obj["canonApprovalQueue"] !== false) {
    throw new TasteEngineError("SNAPSHOT_INVALID", "manifold.canonApprovalQueue must be false");
  }
  const hyperparameters = resolveHyperparameters(obj["hyperparameters"] as Record<string, number> | undefined);
  const createdAt = canonicalTimestamp(String(obj["createdAt"]));
  const updatedAt = canonicalTimestamp(String(obj["updatedAt"]));
  const rawDomains = obj["domains"];
  if (typeof rawDomains !== "object" || rawDomains === null || Array.isArray(rawDomains)) {
    throw new TasteEngineError("SNAPSHOT_INVALID", "manifold.domains must be an object");
  }
  const rawDomainsMap = rawDomains as Record<string, unknown>;

  const domainEntries: Array<readonly [TasteDomain, DomainManifoldState]> = [];
  for (const domain of TASTE_DOMAINS) {
    const rawDomain = rawDomainsMap[domain];
    if (typeof rawDomain !== "object" || rawDomain === null || Array.isArray(rawDomain)) {
      throw new TasteEngineError("SNAPSHOT_INVALID", `missing domain state for "${domain}"`);
    }
    const dObj = rawDomain as Record<string, unknown>;
    if (dObj["domain"] !== domain) {
      throw new TasteEngineError("SNAPSHOT_INVALID", `domain state mismatch for "${domain}"`);
    }
    const rawAxes = dObj["axes"];
    if (typeof rawAxes !== "object" || rawAxes === null || Array.isArray(rawAxes)) {
      throw new TasteEngineError("SNAPSHOT_INVALID", `domain.${domain}.axes must be an object`);
    }
    const axisEntries: Array<readonly [string, AxisState]> = [];
    for (const ak of Object.keys(rawAxes as Record<string, unknown>).sort()) {
      const hydrated = hydrateAxisState((rawAxes as Record<string, unknown>)[ak]);
      if (hydrated.axis !== ak) {
        throw new TasteEngineError("SNAPSHOT_INVALID", `axis key mismatch "${ak}"`);
      }
      axisEntries.push([ak, hydrated]);
    }
    const slopSignatures = hydrateSlopMap(dObj["slopSignatures"], domain);
    const rawVerdicts = dObj["verdicts"];
    if (!Array.isArray(rawVerdicts)) {
      throw new TasteEngineError("SNAPSHOT_INVALID", `domain.${domain}.verdicts must be an array`);
    }
    const verdicts = Object.freeze(
      rawVerdicts.map((rv): RecordedTasteVerdict => {
        if (typeof rv !== "object" || rv === null || Array.isArray(rv)) {
          throw new TasteEngineError("SNAPSHOT_INVALID", "verdict entry must be an object");
        }
        const v = rv as Record<string, unknown>;
        if (v["domain"] !== domain) {
          throw new TasteEngineError("SNAPSHOT_INVALID", `verdict domain mismatch in "${domain}"`);
        }
        const stance = assertTasteVerdictStance(v["stance"]);
        const axisScoresRaw = v["axisScores"] as Record<string, number>;
        const scoreEntries: Array<readonly [string, number]> = [];
        for (const sk of Object.keys(axisScoresRaw ?? {}).sort()) {
          scoreEntries.push([assertAxisName(sk), assertFiniteInRange(axisScoresRaw[sk], -1, 1, "verdict.axis")]);
        }
        return Object.freeze({
          id: assertIdentifier(v["id"], "verdict.id"),
          payloadHash: assertIdentifier(v["payloadHash"], "verdict.payloadHash"),
          domain,
          candidateId: assertIdentifier(v["candidateId"], "verdict.candidateId"),
          label: String(v["label"] ?? ""),
          stance,
          strength: assertFiniteInRange(v["strength"], 0, 1, "verdict.strength", true),
          axisScores: createSafeRecord(scoreEntries),
          tags: Object.freeze(Array.isArray(v["tags"]) ? v["tags"].map(String) : []),
          antiPatterns: Object.freeze(Array.isArray(v["antiPatterns"]) ? v["antiPatterns"].map(String) : []),
          highlightedAxes: Object.freeze(Array.isArray(v["highlightedAxes"]) ? v["highlightedAxes"].map(String) : []),
          reasons: Object.freeze(Array.isArray(v["reasons"]) ? v["reasons"].map(String) : []),
          styleId: v["styleId"] === null ? null : String(v["styleId"]),
          predictionId: v["predictionId"] === null ? null : String(v["predictionId"]),
          provenanceRef: v["provenanceRef"] === null ? null : String(v["provenanceRef"]),
          observedAt: canonicalTimestamp(String(v["observedAt"])),
          independence:
            v["independence"] === "independent" ||
            v["independence"] === "dependent" ||
            v["independence"] === "unknown"
              ? v["independence"]
              : "independent",
        });
      }),
    );

    const rawConflicts = Array.isArray(dObj["conflicts"]) ? dObj["conflicts"] : [];
    const conflicts = Object.freeze(
      rawConflicts.map((rc) => {
        const c = rc as Record<string, unknown>;
        return Object.freeze({
          candidateId: assertIdentifier(c["candidateId"], "conflict.candidateId"),
          label: String(c["label"] ?? ""),
          positiveVerdictIds: Object.freeze(Array.isArray(c["positiveVerdictIds"]) ? c["positiveVerdictIds"].map(String) : []),
          negativeVerdictIds: Object.freeze(Array.isArray(c["negativeVerdictIds"]) ? c["negativeVerdictIds"].map(String) : []),
          lastObservedAt: canonicalTimestamp(String(c["lastObservedAt"])),
        });
      }),
    );

    domainEntries.push([
      domain,
      Object.freeze({
        domain,
        axes: createSafeRecord(axisEntries),
        slopSignatures,
        verdicts,
        conflicts,
        updatedAt: dObj["updatedAt"] === null ? null : canonicalTimestamp(String(dObj["updatedAt"])),
      }),
    ]);
  }

  const globalSlopSignatures = hydrateSlopMap(obj["globalSlopSignatures"], "global");
  const rawIndex = obj["verdictIndex"];
  if (typeof rawIndex !== "object" || rawIndex === null || Array.isArray(rawIndex)) {
    throw new TasteEngineError("SNAPSHOT_INVALID", "manifold.verdictIndex must be an object");
  }
  const indexEntries: Array<readonly [string, { readonly domain: TasteDomain; readonly payloadHash: string }]> = [];
  for (const vid of Object.keys(rawIndex as Record<string, unknown>).sort()) {
    const entry = (rawIndex as Record<string, unknown>)[vid] as Record<string, unknown>;
    indexEntries.push([
      assertIdentifier(vid, "verdictIndex.key"),
      Object.freeze({
        domain: assertTasteDomain(entry["domain"]),
        payloadHash: assertIdentifier(entry["payloadHash"], "verdictIndex.payloadHash"),
      }),
    ]);
  }

  return Object.freeze({
    schema: TASTE_MANIFOLD_SCHEMA,
    canonApprovalQueue: false,
    hyperparameters,
    domains: createSafeRecord(domainEntries) as Readonly<Record<TasteDomain, DomainManifoldState>>,
    globalSlopSignatures,
    verdictIndex: createSafeRecord(indexEntries),
    createdAt,
    updatedAt,
  });
}

function hydrateMasteryGraph(raw: unknown): StyleMasteryGraph {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TasteEngineError("SNAPSHOT_INVALID", "masteryGraph must be an object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj["schema"] !== STYLE_MASTERY_GRAPH_SCHEMA) {
    throw new TasteEngineError("SNAPSHOT_INVALID", `unsupported masteryGraph schema "${String(obj["schema"])}"`);
  }
  let graph = createStyleMasteryGraph({ now: canonicalTimestamp(String(obj["updatedAt"])) });
  const rawDossiers = obj["dossiers"];
  if (typeof rawDossiers !== "object" || rawDossiers === null || Array.isArray(rawDossiers)) {
    throw new TasteEngineError("SNAPSHOT_INVALID", "masteryGraph.dossiers must be an object");
  }
  for (const key of Object.keys(rawDossiers as Record<string, unknown>).sort()) {
    const rawDossier = (rawDossiers as Record<string, unknown>)[key] as StyleMasteryDossier;
    graph = registerStyleDossier(graph, rawDossier);
  }
  return graph;
}

function hydrateDiscoveryTracker(raw: unknown): DiscoveryTrackerState {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TasteEngineError("SNAPSHOT_INVALID", "discoveryTracker must be an object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj["schema"] !== DISCOVERY_TRACKER_SCHEMA) {
    throw new TasteEngineError("SNAPSHOT_INVALID", `unsupported discoveryTracker schema "${String(obj["schema"])}"`);
  }
  const updatedAt = canonicalTimestamp(String(obj["updatedAt"]));
  const rawPreds = obj["predictions"];
  const rawOuts = obj["outcomes"];
  const rawPending = obj["pendingByCandidate"];
  if (
    typeof rawPreds !== "object" ||
    rawPreds === null ||
    typeof rawOuts !== "object" ||
    rawOuts === null ||
    typeof rawPending !== "object" ||
    rawPending === null
  ) {
    throw new TasteEngineError("SNAPSHOT_INVALID", "discoveryTracker maps must be objects");
  }

  const predEntries: Array<readonly [string, ReactionPrediction]> = [];
  for (const key of Object.keys(rawPreds as Record<string, unknown>).sort()) {
    const p = (rawPreds as Record<string, unknown>)[key] as ReactionPrediction;
    assertIdentifier(p.predictionId, "prediction.predictionId");
    assertTasteDomain(p.domain);
    assertTasteVerdictStance(p.predictedVerdict);
    assertFiniteInRange(p.confidence, 0, 1, "prediction.confidence");
    predEntries.push([key, Object.freeze({ ...p })]);
  }

  const outEntries: Array<readonly [string, ReconciledPredictionOutcome]> = [];
  for (const key of Object.keys(rawOuts as Record<string, unknown>).sort()) {
    const o = (rawOuts as Record<string, unknown>)[key] as ReconciledPredictionOutcome;
    assertIdentifier(o.predictionId, "outcome.predictionId");
    assertTasteDomain(o.domain);
    assertTasteVerdictStance(o.predictedVerdict);
    assertTasteVerdictStance(o.actualVerdict);
    outEntries.push([key, Object.freeze({ ...o })]);
  }

  const pendingEntries: Array<readonly [string, string]> = [];
  for (const key of Object.keys(rawPending as Record<string, unknown>).sort()) {
    const val = (rawPending as Record<string, unknown>)[key];
    if (typeof val !== "string" || val.length === 0) {
      throw new TasteEngineError("SNAPSHOT_INVALID", "pendingByCandidate value must be non-empty string");
    }
    pendingEntries.push([key, val]);
  }

  return Object.freeze({
    schema: DISCOVERY_TRACKER_SCHEMA,
    predictions: createSafeRecord(predEntries),
    outcomes: createSafeRecord(outEntries),
    pendingByCandidate: createSafeRecord(pendingEntries),
    updatedAt,
  });
}

export function serializeTasteEngineState(state: TasteEngineState): string {
  return canonicalJson(state);
}

export function deserializeTasteEngineState(rawJson: string): TasteEngineState {
  if (typeof rawJson !== "string") {
    throw new TasteEngineError("SNAPSHOT_INVALID", "snapshot payload must be a string");
  }
  if (Buffer.byteLength(rawJson, "utf8") > MAX_SNAPSHOT_BYTES) {
    throw new TasteEngineError("SNAPSHOT_INVALID", "snapshot exceeds maximum byte size");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new TasteEngineError("SNAPSHOT_INVALID", "snapshot is not valid JSON");
  }
  assertNoForbiddenKeysDeep(parsed);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new TasteEngineError("SNAPSHOT_INVALID", "snapshot root must be an object");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj["schema"] !== TASTE_ENGINE_SNAPSHOT_SCHEMA) {
    throw new TasteEngineError("SNAPSHOT_INVALID", `unsupported snapshot schema "${String(obj["schema"])}"`);
  }
  if (obj["canonApprovalQueue"] !== false) {
    throw new TasteEngineError("SNAPSHOT_INVALID", "snapshot.canonApprovalQueue must be false");
  }

  const manifold = hydrateManifold(obj["manifold"]);
  const masteryGraph = hydrateMasteryGraph(obj["masteryGraph"]);
  const discoveryTracker = hydrateDiscoveryTracker(obj["discoveryTracker"]);

  return Object.freeze({
    schema: TASTE_ENGINE_SNAPSHOT_SCHEMA,
    canonApprovalQueue: false,
    manifold,
    masteryGraph,
    discoveryTracker,
  });
}

function assertSafeSnapshotPath(filePath: string): void {
  if (typeof filePath !== "string" || filePath.trim().length === 0 || filePath.includes("\0")) {
    throw new TasteEngineError("UNSAFE_PATH", "snapshot filePath must be a non-empty path without null bytes");
  }
}

function rejectIfSymlink(path: string): void {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) {
      throw new TasteEngineError("UNSAFE_PATH", "refusing to read or write symlink snapshot path");
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    if (err instanceof TasteEngineError) throw err;
    throw err;
  }
}

/**
 * Atomically persist a TasteEngineState snapshot with 0700 parent dir and 0600 file permissions.
 */
export function writeTasteEngineSnapshotFile(filePath: string, state: TasteEngineState): void {
  assertSafeSnapshotPath(filePath);
  rejectIfSymlink(filePath);

  const parent = dirname(filePath);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  rejectIfSymlink(parent);

  const payload = serializeTasteEngineState(state);
  const tmpPath = join(parent, `.taste-snapshot-${ulid()}.tmp`);
  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, "wx", 0o600);
    writeSync(fd, payload, undefined, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close cleanup error
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore unlink cleanup error
    }
    throw err;
  }
}

export function readTasteEngineSnapshotFile(filePath: string): TasteEngineState {
  assertSafeSnapshotPath(filePath);
  rejectIfSymlink(filePath);
  const st = lstatSync(filePath);
  if (!st.isFile()) {
    throw new TasteEngineError("UNSAFE_PATH", "snapshot path is not a regular file");
  }
  if (st.size > MAX_SNAPSHOT_BYTES) {
    throw new TasteEngineError("SNAPSHOT_INVALID", "snapshot file exceeds maximum byte size");
  }
  const raw = readFileSync(filePath, "utf8");
  return deserializeTasteEngineState(raw);
}

export function getEngineDiscoveryMetrics(
  state: TasteEngineState,
  options?: { readonly domain?: TasteDomain },
): DiscoveryAccuracyMetrics {
  return computeDiscoveryMetrics(state.discoveryTracker, options);
}
