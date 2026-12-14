import { ulid } from "../util/ulid";
import {
  type RecordedTasteVerdict,
  type SlopSignature,
  TASTE_DOMAINS,
  type TasteDomain,
  TasteEngineError,
  type TasteManifold,
  type TasteVerdictStance,
  assertFiniteInRange,
  assertIdentifier,
  assertNonEmptyString,
  assertTasteDomain,
  assertTasteVerdictStance,
  canonicalTimestamp,
  clamp,
  createSafeRecord,
  getDomainSlopSignatures,
  isSafeObjectKey,
  normalizeSlug,
  normalizeTag,
  round6,
  sanitizeAxisScores,
  sanitizeStringList,
  weightedAxisDistance,
  weightedCosineSimilarity,
} from "./manifold";
import {
  type DossierEvaluationResult,
  type StyleMasteryGraph,
  evaluateCandidateAgainstDossier,
  findCrossDomainBridges,
  projectTasteAcrossBridge,
} from "./mastery";

export const DISCOVERY_TRACKER_SCHEMA = "kizuki.taste-discovery-tracker/v1" as const;

export type VerdictPolarity = "positive" | "neutral" | "negative";

export interface DiscoveryCandidate {
  readonly id: string;
  readonly domain: TasteDomain;
  readonly title: string;
  readonly axisScores: Readonly<Record<string, number>>;
  readonly tags?: readonly string[];
  readonly styleId?: string;
  readonly creator?: string;
  readonly era?: string;
  readonly description?: string;
  readonly metadata?: Readonly<Record<string, string | number | boolean>>;
}

export interface DiscoveryScoringWeights {
  readonly alignmentWeight: number;
  readonly noveltyWeight: number;
  readonly slopWeight: number;
  readonly masteryWeight: number;
}

export const DEFAULT_DISCOVERY_SCORING_WEIGHTS: DiscoveryScoringWeights = Object.freeze({
  alignmentWeight: 0.65,
  noveltyWeight: 0.25,
  slopWeight: 0.85,
  masteryWeight: 0.15,
});

export interface MatchedAntiPattern {
  readonly id: string;
  readonly label: string;
  readonly domain: TasteDomain | "global";
  readonly severity: number;
  readonly veto: boolean;
  readonly matchedBy: "tag" | "axis_bounds" | "both";
}

export interface AxisContribution {
  readonly axis: string;
  readonly userMean: number;
  readonly candidateScore: number;
  readonly weight: number;
  readonly alignmentProduct: number;
}

export interface DiscoveryScoreBreakdown {
  readonly cosineAlignment: number;
  readonly noveltyEdgeBonus: number;
  readonly slopPenalty: number;
  readonly masteryBonus: number;
  readonly minSeenDistance: number;
  readonly targetEdgeDistance: number;
  readonly axisCoverage: number;
  readonly vetoed: boolean;
  readonly matchedAntiPatterns: readonly MatchedAntiPattern[];
  readonly topAlignedAxes: readonly AxisContribution[];
  readonly topMisalignedAxes: readonly AxisContribution[];
  readonly dossierEvaluation: DossierEvaluationResult | null;
  readonly bridgeResonance: {
    readonly bridgeId: string;
    readonly sourceDomain: TasteDomain;
    readonly sourceStyleId: string;
    readonly alignment: number;
  } | null;
}

export interface ReactionPrediction {
  readonly predictionId: string;
  readonly candidateId: string;
  readonly domain: TasteDomain;
  readonly title: string;
  readonly predictedVerdict: TasteVerdictStance;
  readonly predictedPolarity: VerdictPolarity;
  readonly frontierScore: number;
  readonly confidence: number;
  readonly whyYouWillLoveIt: readonly string[];
  readonly riskFactors: readonly string[];
  readonly falsifiableClaim: string;
  readonly scoreBreakdown: DiscoveryScoreBreakdown;
  readonly predictedAt: string;
}

export interface PredictReactionOptions {
  readonly predictionId?: string;
  readonly now?: string;
  readonly masteryGraph?: StyleMasteryGraph;
  readonly weights?: Partial<DiscoveryScoringWeights>;
}

export interface RankFrontierOptions {
  readonly domain?: TasteDomain;
  readonly limit?: number;
  readonly excludeSeen?: boolean;
  readonly excludeVetoed?: boolean;
  readonly minConfidence?: number;
  readonly diversityWeight?: number;
  readonly masteryGraph?: StyleMasteryGraph;
  readonly weights?: Partial<DiscoveryScoringWeights>;
  readonly now?: string;
}

export interface RankedDiscovery {
  readonly rank: number;
  readonly candidate: DiscoveryCandidate;
  readonly prediction: ReactionPrediction;
  readonly diversityAdjustedScore: number;
}

export interface FrontierRankingResult {
  readonly ranked: readonly RankedDiscovery[];
  readonly totalCandidates: number;
  readonly excludedSeenCount: number;
  readonly filteredOutCount: number;
  readonly vetoedCount: number;
}

export interface ReconciledPredictionOutcome {
  readonly predictionId: string;
  readonly candidateId: string;
  readonly domain: TasteDomain;
  readonly verdictId: string;
  readonly predictedVerdict: TasteVerdictStance;
  readonly actualVerdict: TasteVerdictStance;
  readonly predictedPolarity: VerdictPolarity;
  readonly actualPolarity: VerdictPolarity;
  readonly confidence: number;
  readonly polarityHit: boolean;
  readonly exactStanceHit: boolean;
  readonly ordinalError: number;
  readonly brierScore: number;
  readonly falsePositive: boolean;
  readonly falseNegative: boolean;
  readonly predictedAt: string;
  readonly reconciledAt: string;
}

export interface DiscoveryTrackerState {
  readonly schema: typeof DISCOVERY_TRACKER_SCHEMA;
  readonly predictions: Readonly<Record<string, ReactionPrediction>>;
  readonly outcomes: Readonly<Record<string, ReconciledPredictionOutcome>>;
  readonly pendingByCandidate: Readonly<Record<string, string>>;
  readonly updatedAt: string;
}

export interface DomainDiscoveryMetrics {
  readonly domain: TasteDomain;
  readonly totalPredictions: number;
  readonly resolvedPredictions: number;
  readonly pendingPredictions: number;
  readonly polarityHits: number;
  readonly exactStanceHits: number;
  readonly discoveryHitRate: number | null;
  readonly exactStanceHitRate: number | null;
  readonly meanOrdinalError: number | null;
  readonly meanBrierScore: number | null;
  readonly falsePositives: number;
  readonly falseNegatives: number;
}

export interface DiscoveryAccuracyMetrics {
  readonly totalPredictions: number;
  readonly resolvedPredictions: number;
  readonly pendingPredictions: number;
  readonly polarityHits: number;
  readonly exactStanceHits: number;
  readonly discoveryHitRate: number | null;
  readonly exactStanceHitRate: number | null;
  readonly meanOrdinalError: number | null;
  readonly meanBrierScore: number | null;
  readonly calibrationGap: number | null;
  readonly falsePositives: number;
  readonly falseNegatives: number;
  readonly byDomain: Readonly<Partial<Record<TasteDomain, DomainDiscoveryMetrics>>>;
}

export interface ReconcileVerdictResult {
  readonly tracker: DiscoveryTrackerState;
  readonly matched: boolean;
  readonly outcome: ReconciledPredictionOutcome | null;
  readonly metrics: DiscoveryAccuracyMetrics;
}

const MAX_CANDIDATES_PER_BATCH = 2000;
const EDGE_KERNEL_SIGMA = 0.24;

const STANCE_ORDINAL: Readonly<Record<TasteVerdictStance, number>> = Object.freeze({
  reject: -2,
  dislike: -1,
  mixed: 0,
  like: 1,
  love: 2,
});

export function stancePolarity(stance: TasteVerdictStance): VerdictPolarity {
  if (stance === "love" || stance === "like") return "positive";
  if (stance === "dislike" || stance === "reject") return "negative";
  return "neutral";
}

export function resolveDiscoveryWeights(
  override?: Partial<DiscoveryScoringWeights>,
): DiscoveryScoringWeights {
  if (override === undefined) return DEFAULT_DISCOVERY_SCORING_WEIGHTS;
  return Object.freeze({
    alignmentWeight: assertFiniteInRange(
      override.alignmentWeight ?? DEFAULT_DISCOVERY_SCORING_WEIGHTS.alignmentWeight,
      0,
      2,
      "weights.alignmentWeight",
    ),
    noveltyWeight: assertFiniteInRange(
      override.noveltyWeight ?? DEFAULT_DISCOVERY_SCORING_WEIGHTS.noveltyWeight,
      0,
      2,
      "weights.noveltyWeight",
    ),
    slopWeight: assertFiniteInRange(
      override.slopWeight ?? DEFAULT_DISCOVERY_SCORING_WEIGHTS.slopWeight,
      0,
      2,
      "weights.slopWeight",
    ),
    masteryWeight: assertFiniteInRange(
      override.masteryWeight ?? DEFAULT_DISCOVERY_SCORING_WEIGHTS.masteryWeight,
      0,
      2,
      "weights.masteryWeight",
    ),
  });
}

function validateCandidate(candidate: DiscoveryCandidate): {
  readonly id: string;
  readonly domain: TasteDomain;
  readonly title: string;
  readonly axisScores: Readonly<Record<string, number>>;
  readonly tags: readonly string[];
  readonly styleId: string | null;
} {
  if (typeof candidate !== "object" || candidate === null) {
    throw new TasteEngineError("INVALID_INPUT", "candidate must be an object");
  }
  const id = assertIdentifier(candidate.id, "candidate.id");
  const domain = assertTasteDomain(candidate.domain);
  const title = assertNonEmptyString(candidate.title, "candidate.title", 256);
  const axisScores = sanitizeAxisScores(candidate.axisScores, "candidate.axisScores", false);
  const tags = sanitizeStringList(candidate.tags, "candidate.tags", 64, 80, normalizeTag);
  const styleId = candidate.styleId === undefined ? null : normalizeSlug(candidate.styleId);
  if (candidate.metadata !== undefined) {
    if (typeof candidate.metadata !== "object" || candidate.metadata === null || Array.isArray(candidate.metadata)) {
      throw new TasteEngineError("INVALID_INPUT", "candidate.metadata must be a plain record");
    }
    for (const key of Object.keys(candidate.metadata)) {
      if (!isSafeObjectKey(key)) {
        throw new TasteEngineError("INVALID_INPUT", `candidate.metadata contains forbidden key "${key}"`);
      }
    }
  }
  return { id, domain, title, axisScores, tags, styleId: styleId !== null && styleId.length > 0 ? styleId : null };
}

function matchSlopSignatures(
  signatures: readonly SlopSignature[],
  candidateTags: ReadonlySet<string>,
  axisScores: Readonly<Record<string, number>>,
): readonly MatchedAntiPattern[] {
  const matched: MatchedAntiPattern[] = [];

  for (const sig of signatures) {
    const tagHit = sig.triggerTags.some((t) => candidateTags.has(t));
    const boundKeys = Object.keys(sig.axisBounds);
    let boundsHit = false;
    if (boundKeys.length > 0) {
      let allMatched = true;
      for (const axis of boundKeys) {
        const bound = sig.axisBounds[axis];
        const val = Object.hasOwn(axisScores, axis) ? axisScores[axis] : undefined;
        if (bound === undefined || val === undefined) {
          allMatched = false;
          break;
        }
        if (bound.min !== undefined && val < bound.min) {
          allMatched = false;
          break;
        }
        if (bound.max !== undefined && val > bound.max) {
          allMatched = false;
          break;
        }
      }
      boundsHit = allMatched;
    }

    if (tagHit || boundsHit) {
      matched.push(
        Object.freeze({
          id: sig.id,
          label: sig.label,
          domain: sig.domain,
          severity: sig.severity,
          veto: sig.veto,
          matchedBy: tagHit && boundsHit ? "both" : tagHit ? "tag" : "axis_bounds",
        }),
      );
    }
  }

  matched.sort((a, b) => Number(b.veto) - Number(a.veto) || b.severity - a.severity || (a.id < b.id ? -1 : 1));
  return Object.freeze(matched);
}

function scoreToVerdict(frontierScore: number, vetoed: boolean): TasteVerdictStance {
  if (vetoed || frontierScore <= -0.35) return "reject";
  if (frontierScore < -0.05) return "dislike";
  if (frontierScore < 0.25) return "mixed";
  if (frontierScore < 0.55) return "like";
  return "love";
}

function distanceToNearestBoundary(score: number): number {
  const boundaries = [-0.35, -0.05, 0.25, 0.55];
  let best = Number.POSITIVE_INFINITY;
  for (const b of boundaries) {
    const d = Math.abs(score - b);
    if (d < best) best = d;
  }
  return best;
}

/**
 * Predict the user's reaction to an unseen candidate from their domain TasteManifold
 * (and optional StyleMasteryGraph), emitting a falsifiable pre-show prediction.
 */
export function predictReaction(
  manifold: TasteManifold,
  candidate: DiscoveryCandidate,
  options: PredictReactionOptions = {},
): ReactionPrediction {
  const clean = validateCandidate(candidate);
  const weights = resolveDiscoveryWeights(options.weights);
  const predictedAt = canonicalTimestamp(options.now);
  const predictionId =
    options.predictionId === undefined
      ? ulid()
      : assertIdentifier(options.predictionId, "options.predictionId");

  const domainState = manifold.domains[clean.domain];

  // 1. Weighted Cosine Alignment (strictly scoped to candidate.domain).
  const userMeans: Record<string, number> = Object.create(null);
  const effectiveWeights: Record<string, number> = Object.create(null);
  let totalManifoldEnergy = 0;
  let coveredManifoldEnergy = 0;
  let varianceSum = 0;
  let coveredCount = 0;
  let uncertaintyExploreSum = 0;
  let decisiveAxesCount = 0;

  for (const axis of Object.keys(domainState.axes)) {
    const state = domainState.axes[axis];
    if (state === undefined) continue;
    const effW = state.weight / (1 + 0.5 * state.variance);
    userMeans[axis] = state.mean;
    effectiveWeights[axis] = effW;
    const energy = effW * (state.mean * state.mean + 0.05);
    totalManifoldEnergy += energy;
    if (Object.hasOwn(clean.axisScores, axis)) {
      coveredManifoldEnergy += energy;
      varianceSum += state.variance;
      coveredCount += 1;
      const candVal = clean.axisScores[axis] ?? 0;
      if (Math.abs(candVal) >= 0.4) {
        uncertaintyExploreSum += Math.sqrt(state.variance);
        decisiveAxesCount += 1;
      }
    }
  }

  const cosineAlignment = weightedCosineSimilarity(userMeans, clean.axisScores, effectiveWeights);
  const axisCoverage =
    totalManifoldEnergy > 1e-9 ? round6(clamp(coveredManifoldEnergy / totalManifoldEnergy, 0, 1)) : 0;

  // Compute per-axis alignment contributions for transparent rationale.
  const contributions: AxisContribution[] = [];
  for (const axis of Object.keys(clean.axisScores)) {
    const state = domainState.axes[axis];
    const candVal = clean.axisScores[axis];
    if (state === undefined || candVal === undefined) continue;
    const prod = round6(state.mean * candVal * state.weight);
    contributions.push(
      Object.freeze({
        axis,
        userMean: state.mean,
        candidateScore: candVal,
        weight: state.weight,
        alignmentProduct: prod,
      }),
    );
  }
  const topAlignedAxes = Object.freeze(
    [...contributions]
      .filter((c) => c.alignmentProduct > 0.08)
      .sort((a, b) => b.alignmentProduct - a.alignmentProduct || (a.axis < b.axis ? -1 : 1))
      .slice(0, 3),
  );
  const topMisalignedAxes = Object.freeze(
    [...contributions]
      .filter((c) => c.alignmentProduct < -0.08)
      .sort((a, b) => a.alignmentProduct - b.alignmentProduct || (a.axis < b.axis ? -1 : 1))
      .slice(0, 3),
  );

  // 2. Novelty-at-the-Edge Bonus.
  const positiveHistory = domainState.verdicts.filter((v) => v.stance === "love" || v.stance === "like");
  let minSeenDistance = 0.5;
  if (positiveHistory.length > 0) {
    let bestDist = 1.0;
    for (const seen of positiveHistory) {
      const d = weightedAxisDistance(seen.axisScores, clean.axisScores, effectiveWeights);
      if (d < bestDist) bestDist = d;
    }
    minSeenDistance = round6(bestDist);
  }

  const noveltyPref = domainState.axes["novelty"]?.mean ?? 0;
  const targetEdgeDistance = round6(0.35 + 0.25 * ((noveltyPref + 1) / 2));
  const edgeKernel = Math.exp(
    -((minSeenDistance - targetEdgeDistance) ** 2) / (2 * EDGE_KERNEL_SIGMA * EDGE_KERNEL_SIGMA),
  );
  const uncertaintyExplore =
    decisiveAxesCount > 0 ? clamp(uncertaintyExploreSum / decisiveAxesCount, 0, 1) : 0.25;
  // Gate novelty bonus by alignment so alienated garbage never receives a novelty reward.
  const alignmentGate = clamp((cosineAlignment + 0.1) / 1.1, 0, 1);
  const noveltyEdgeBonus = round6(
    clamp(alignmentGate * (0.78 * edgeKernel + 0.22 * uncertaintyExplore), 0, 1),
  );

  // 3. Slop & Anti-Pattern Penalty.
  const candidateTagSet = new Set(clean.tags);
  const domainSigs = getDomainSlopSignatures(manifold, clean.domain, true);
  const matchedAntiPatterns = matchSlopSignatures(domainSigs, candidateTagSet, clean.axisScores);
  const vetoed = matchedAntiPatterns.some((m) => m.veto);

  let rawSlopAggregate = 0;
  if (matchedAntiPatterns.length > 0) {
    let survival = 1.0;
    for (const m of matchedAntiPatterns) {
      survival *= 1 - clamp(m.severity, 0, 0.99);
    }
    rawSlopAggregate = 1 - survival;
  }
  const slopAversionMean = domainState.axes["slop_aversion"]?.mean ?? 0;
  const aversionMultiplier = 0.65 + 0.6 * ((slopAversionMean + 1) / 2);
  const slopPenalty = round6(clamp(rawSlopAggregate * aversionMultiplier, 0, 1.5));

  // 4. Optional Style Mastery Dossier & Cross-Domain Bridge Resonance.
  let masteryBonus = 0;
  let dossierEvaluation: DossierEvaluationResult | null = null;
  let bridgeResonance: DiscoveryScoreBreakdown["bridgeResonance"] = null;

  if (options.masteryGraph !== undefined) {
    const graph = options.masteryGraph;
    const directDossier =
      clean.styleId !== null ? graph.dossiers[clean.styleId] : undefined;
    const matchedDossier =
      directDossier !== undefined && directDossier.domain === clean.domain
        ? directDossier
        : Object.values(graph.dossiers)
            .filter((d) => d.domain === clean.domain)
            .sort((a, b) => b.fixationScore - a.fixationScore || (a.id < b.id ? -1 : 1))[0];

    if (matchedDossier !== undefined) {
      const evaluation = evaluateCandidateAgainstDossier(matchedDossier, {
        axisScores: clean.axisScores,
        tags: clean.tags,
      });
      // Only attach dossierEvaluation if candidate targets this style OR has clear adherence/violation.
      if (
        clean.styleId === matchedDossier.id ||
        evaluation.triggeredCounterExamples.length > 0 ||
        evaluation.signatureAlignment >= 0.55
      ) {
        dossierEvaluation = evaluation;
        const hardViolations = evaluation.violatedInvariants.filter((v) => v.severity === "hard").length;
        const counterHits = evaluation.triggeredCounterExamples.length;
        if (counterHits > 0 || hardViolations > 0) {
          masteryBonus = round6(
            clamp(-0.18 * hardViolations - 0.25 * counterHits, -0.5, 0),
          );
        } else if (evaluation.adherenceScore >= 0.6) {
          masteryBonus = round6(
            clamp((evaluation.adherenceScore - 0.5) * 0.5 * matchedDossier.fixationScore, 0, 0.25),
          );
        }
      }
    }

    // Check incoming cross-domain bridges targeting this domain.
    const incomingBridges = findCrossDomainBridges(graph, {
      targetDomain: clean.domain,
      minStrength: 0.5,
    });
    let bestBridgeScore = 0;
    for (const bridge of incomingBridges) {
      const projection = projectTasteAcrossBridge(manifold, bridge);
      const sim = weightedCosineSimilarity(projection.projectedVector, clean.axisScores);
      if (sim > 0.55 && sim * projection.transferStrength > bestBridgeScore) {
        bestBridgeScore = sim * projection.transferStrength;
        bridgeResonance = Object.freeze({
          bridgeId: bridge.id,
          sourceDomain: bridge.sourceDomain,
          sourceStyleId: bridge.sourceStyleId,
          alignment: round6(sim),
        });
      }
    }
    if (bridgeResonance !== null && masteryBonus >= 0) {
      masteryBonus = round6(clamp(masteryBonus + bestBridgeScore * 0.18, -0.5, 0.3));
    }
  }

  // 5. Composite Frontier Score & Verdict Prediction.
  const rawScore =
    weights.alignmentWeight * cosineAlignment +
    weights.noveltyWeight * noveltyEdgeBonus -
    weights.slopWeight * slopPenalty +
    weights.masteryWeight * masteryBonus;

  const frontierScore = round6(
    clamp(vetoed ? Math.min(rawScore, -0.55) : rawScore, -1.5, 1.5),
  );
  const predictedVerdict = scoreToVerdict(frontierScore, vetoed);
  const predictedPolarity = stancePolarity(predictedVerdict);

  // 6. Calibrated Confidence Estimate.
  let confidence: number;
  if (vetoed) {
    const maxVetoSeverity = Math.max(...matchedAntiPatterns.filter((m) => m.veto).map((m) => m.severity));
    confidence = round6(clamp(0.82 + 0.14 * maxVetoSeverity, 0.82, 0.97));
  } else {
    const verdictCount = domainState.verdicts.length;
    const sampleMaturity = 1 - Math.exp(-verdictCount / 5);
    const meanVar = coveredCount > 0 ? varianceSum / coveredCount : 0.5;
    const precisionCertainty = 1 / (1 + meanVar);
    const marginFactor = clamp(distanceToNearestBoundary(frontierScore) / 0.35, 0.2, 1.0);
    const evidenceFloor = Math.max(0.25, sampleMaturity);
    confidence = round6(
      clamp(
        0.12 +
          0.84 *
            (0.45 * sampleMaturity +
              0.3 * precisionCertainty * clamp(axisCoverage, 0.2, 1.0) +
              0.25 * marginFactor * evidenceFloor),
        0.05,
        0.98,
      ),
    );
  }

  // 7. Grounded Rationale (`whyYouWillLoveIt`) & Falsifiable `riskFactors`.
  const whyYouWillLoveIt: string[] = [];
  for (const axis of topAlignedAxes) {
    whyYouWillLoveIt.push(
      `Strong ${axis.axis.replace(/_/g, " ")} resonance (candidate ${axis.candidateScore >= 0 ? "+" : ""}${axis.candidateScore.toFixed(2)} vs taste DNA ${axis.userMean >= 0 ? "+" : ""}${axis.userMean.toFixed(2)})`,
    );
  }
  if (noveltyEdgeBonus >= 0.35 && !vetoed) {
    whyYouWillLoveIt.push(
      `Frontier novelty-at-the-edge sweet spot (distance ${minSeenDistance.toFixed(2)} near target ${targetEdgeDistance.toFixed(2)}, bonus +${noveltyEdgeBonus.toFixed(2)})`,
    );
  }
  if (dossierEvaluation !== null && dossierEvaluation.adherenceScore >= 0.65 && dossierEvaluation.violatedInvariants.length === 0) {
    whyYouWillLoveIt.push(
      `High adherence (${(dossierEvaluation.adherenceScore * 100).toFixed(0)}%) to fixated style dossier "${dossierEvaluation.dossierId}"`,
    );
  }
  if (bridgeResonance !== null) {
    whyYouWillLoveIt.push(
      `Cross-domain bridge resonance from ${bridgeResonance.sourceDomain} ("${bridgeResonance.sourceStyleId}", ${(bridgeResonance.alignment * 100).toFixed(0)}% alignment)`,
    );
  }

  const riskFactors: string[] = [];
  for (const anti of matchedAntiPatterns) {
    riskFactors.push(
      `${anti.veto ? "HARD VETO" : "Slop penalty"}: matched anti-pattern "${anti.label}" (severity ${anti.severity.toFixed(2)}, via ${anti.matchedBy})`,
    );
  }
  for (const axis of topMisalignedAxes) {
    riskFactors.push(
      `Axis friction on ${axis.axis.replace(/_/g, " ")} (candidate ${axis.candidateScore >= 0 ? "+" : ""}${axis.candidateScore.toFixed(2)} opposes taste DNA ${axis.userMean >= 0 ? "+" : ""}${axis.userMean.toFixed(2)})`,
    );
  }
  if (dossierEvaluation !== null) {
    for (const v of dossierEvaluation.violatedInvariants) {
      riskFactors.push(`Violates ${v.severity} style invariant "${v.id}": ${v.rule}`);
    }
    for (const ce of dossierEvaluation.triggeredCounterExamples) {
      riskFactors.push(`Triggers style counter-example "${ce.failureMode}": ${ce.whyItRuinsIt}`);
    }
  }
  if (domainState.verdicts.length < 2) {
    riskFactors.push(
      `Low-evidence domain cold start (${domainState.verdicts.length} prior ${clean.domain} verdict(s)); confidence discounted`,
    );
  }
  if (axisCoverage < 0.5) {
    riskFactors.push(
      `Partial axis coverage (${(axisCoverage * 100).toFixed(0)}% of weighted ${clean.domain} taste energy)`,
    );
  }
  if (positiveHistory.length > 0 && minSeenDistance < 0.12) {
    riskFactors.push(
      `Near-duplicate of previously seen taste item (distance ${minSeenDistance.toFixed(2)}); limited frontier discovery upside`,
    );
  }

  const falsificationTarget =
    predictedPolarity === "positive"
      ? "actual stance is dislike/reject"
      : predictedPolarity === "negative"
        ? "actual stance is like/love"
        : "actual stance is strongly polar (love/reject)";
  const headlineDriver =
    vetoed
      ? `hard anti-pattern veto (${matchedAntiPatterns.find((m) => m.veto)?.id ?? "slop"})`
      : `cosine ${cosineAlignment.toFixed(2)}, edge +${noveltyEdgeBonus.toFixed(2)}, slop -${slopPenalty.toFixed(2)}`;
  const falsifiableClaim =
    `Predict ${predictedVerdict.toUpperCase()} (score ${frontierScore.toFixed(2)}, conf ${confidence.toFixed(2)}) for "${clean.title}" via ${headlineDriver}; falsified if ${falsificationTarget}.`;

  const scoreBreakdown: DiscoveryScoreBreakdown = Object.freeze({
    cosineAlignment,
    noveltyEdgeBonus,
    slopPenalty,
    masteryBonus,
    minSeenDistance,
    targetEdgeDistance,
    axisCoverage,
    vetoed,
    matchedAntiPatterns,
    topAlignedAxes,
    topMisalignedAxes,
    dossierEvaluation,
    bridgeResonance,
  });

  return Object.freeze({
    predictionId,
    candidateId: clean.id,
    domain: clean.domain,
    title: clean.title,
    predictedVerdict,
    predictedPolarity,
    frontierScore,
    confidence,
    whyYouWillLoveIt: Object.freeze(whyYouWillLoveIt),
    riskFactors: Object.freeze(riskFactors),
    falsifiableClaim,
    scoreBreakdown,
    predictedAt,
  });
}

/**
 * Rank unseen frontier candidates by cosine alignment + novelty-at-the-edge bonus - slop penalty,
 * with optional seen-item exclusion, veto filtering, confidence floors, and MMR diversity selection.
 */
export function rankFrontierDiscoveries(
  manifold: TasteManifold,
  candidates: readonly DiscoveryCandidate[],
  options: RankFrontierOptions = {},
): FrontierRankingResult {
  if (!Array.isArray(candidates)) {
    throw new TasteEngineError("INVALID_INPUT", "candidates must be an array");
  }
  if (candidates.length > MAX_CANDIDATES_PER_BATCH) {
    throw new TasteEngineError(
      "INVALID_INPUT",
      `candidates batch exceeds maximum of ${MAX_CANDIDATES_PER_BATCH}`,
    );
  }

  const filterDomain = options.domain === undefined ? undefined : assertTasteDomain(options.domain);
  const excludeSeen = options.excludeSeen ?? true;
  const excludeVetoed = options.excludeVetoed ?? false;
  const minConfidence =
    options.minConfidence === undefined
      ? 0
      : assertFiniteInRange(options.minConfidence, 0, 1, "options.minConfidence");
  const diversityWeight =
    options.diversityWeight === undefined
      ? 0
      : assertFiniteInRange(options.diversityWeight, 0, 0.5, "options.diversityWeight");
  const limit =
    options.limit === undefined
      ? candidates.length
      : (() => {
          if (!Number.isSafeInteger(options.limit) || options.limit < 0) {
            throw new TasteEngineError("INVALID_INPUT", "options.limit must be a non-negative integer");
          }
          return options.limit;
        })();

  const seenByDomain = new Map<TasteDomain, Set<string>>();
  for (const domain of TASTE_DOMAINS) {
    seenByDomain.set(domain, new Set(manifold.domains[domain].verdicts.map((v) => v.candidateId)));
  }

  const seenBatchIds = new Set<string>();
  let excludedSeenCount = 0;
  let filteredOutCount = 0;
  let vetoedCount = 0;

  const scored: Array<{ readonly candidate: DiscoveryCandidate; readonly prediction: ReactionPrediction }> = [];
  for (const candidate of candidates) {
    const clean = validateCandidate(candidate);
    const batchKey = `${clean.domain}:${clean.id}`;
    if (seenBatchIds.has(batchKey)) {
      throw new TasteEngineError(
        "INVALID_INPUT",
        `duplicate candidate id "${clean.id}" in domain "${clean.domain}"`,
      );
    }
    seenBatchIds.add(batchKey);

    if (filterDomain !== undefined && clean.domain !== filterDomain) {
      filteredOutCount += 1;
      continue;
    }
    if (excludeSeen && (seenByDomain.get(clean.domain)?.has(clean.id) ?? false)) {
      excludedSeenCount += 1;
      continue;
    }

    const prediction = predictReaction(manifold, candidate, {
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.masteryGraph === undefined ? {} : { masteryGraph: options.masteryGraph }),
      ...(options.weights === undefined ? {} : { weights: options.weights }),
    });

    if (prediction.scoreBreakdown.vetoed) {
      vetoedCount += 1;
      if (excludeVetoed) {
        filteredOutCount += 1;
        continue;
      }
    }
    if (prediction.confidence < minConfidence) {
      filteredOutCount += 1;
      continue;
    }
    scored.push({ candidate, prediction });
  }

  // Deterministic base sort: frontierScore desc, confidence desc, candidate.id asc.
  scored.sort(
    (a, b) =>
      b.prediction.frontierScore - a.prediction.frontierScore ||
      b.prediction.confidence - a.prediction.confidence ||
      (a.candidate.id < b.candidate.id ? -1 : a.candidate.id > b.candidate.id ? 1 : 0),
  );

  const selected: RankedDiscovery[] = [];
  if (diversityWeight <= 0 || scored.length <= 1 || limit <= 1) {
    const sliced = scored.slice(0, limit);
    for (let i = 0; i < sliced.length; i += 1) {
      const entry = sliced[i]!;
      selected.push(
        Object.freeze({
          rank: i + 1,
          candidate: entry.candidate,
          prediction: entry.prediction,
          diversityAdjustedScore: entry.prediction.frontierScore,
        }),
      );
    }
  } else {
    // Greedy MMR-style frontier diversity selection.
    const remaining = [...scored];
    const targetCount = Math.min(limit, remaining.length);
    while (selected.length < targetCount && remaining.length > 0) {
      let bestIdx = 0;
      let bestMmr = Number.NEGATIVE_INFINITY;
      for (let i = 0; i < remaining.length; i += 1) {
        const item = remaining[i]!;
        let maxSimToSelected = 0;
        for (const picked of selected) {
          if (picked.candidate.domain !== item.candidate.domain) continue;
          const sim = Math.max(
            0,
            weightedCosineSimilarity(picked.candidate.axisScores, item.candidate.axisScores),
          );
          if (sim > maxSimToSelected) maxSimToSelected = sim;
        }
        const mmr = round6(
          (1 - diversityWeight) * item.prediction.frontierScore - diversityWeight * maxSimToSelected,
        );
        const currentBest = remaining[bestIdx]!;
        if (
          mmr > bestMmr ||
          (mmr === bestMmr &&
            (item.prediction.frontierScore > currentBest.prediction.frontierScore ||
              (item.prediction.frontierScore === currentBest.prediction.frontierScore &&
                item.candidate.id < currentBest.candidate.id)))
        ) {
          bestMmr = mmr;
          bestIdx = i;
        }
      }
      const chosen = remaining.splice(bestIdx, 1)[0]!;
      selected.push(
        Object.freeze({
          rank: selected.length + 1,
          candidate: chosen.candidate,
          prediction: chosen.prediction,
          diversityAdjustedScore: bestMmr,
        }),
      );
    }
  }

  return Object.freeze({
    ranked: Object.freeze(selected),
    totalCandidates: candidates.length,
    excludedSeenCount,
    filteredOutCount,
    vetoedCount,
  });
}

function candidatePendingKey(domain: TasteDomain, candidateId: string): string {
  return `${domain}\0${candidateId}`;
}

export function createDiscoveryTracker(options: { readonly now?: string } = {}): DiscoveryTrackerState {
  return Object.freeze({
    schema: DISCOVERY_TRACKER_SCHEMA,
    predictions: createSafeRecord<ReactionPrediction>([]),
    outcomes: createSafeRecord<ReconciledPredictionOutcome>([]),
    pendingByCandidate: createSafeRecord<string>([]),
    updatedAt: canonicalTimestamp(options.now),
  });
}

export function recordPrediction(
  tracker: DiscoveryTrackerState,
  prediction: ReactionPrediction,
): DiscoveryTrackerState {
  const predictionId = assertIdentifier(prediction.predictionId, "prediction.predictionId");
  const candidateId = assertIdentifier(prediction.candidateId, "prediction.candidateId");
  const domain = assertTasteDomain(prediction.domain);

  const existing = tracker.predictions[predictionId];
  if (existing !== undefined) {
    if (existing.candidateId === candidateId && existing.domain === domain) {
      return tracker; // Idempotent
    }
    throw new TasteEngineError(
      "INVALID_INPUT",
      `predictionId "${predictionId}" already recorded for a different candidate`,
    );
  }

  const predEntries: Array<readonly [string, ReactionPrediction]> = [];
  for (const key of Object.keys(tracker.predictions)) {
    const val = tracker.predictions[key];
    if (val !== undefined) predEntries.push([key, val]);
  }
  predEntries.push([predictionId, Object.freeze({ ...prediction })]);
  predEntries.sort((a, b) => (a[0] < b[0] ? -1 : 1));

  const pendingKey = candidatePendingKey(domain, candidateId);
  const pendingEntries: Array<readonly [string, string]> = [];
  for (const key of Object.keys(tracker.pendingByCandidate)) {
    if (key === pendingKey) continue;
    const val = tracker.pendingByCandidate[key];
    if (val !== undefined) pendingEntries.push([key, val]);
  }
  pendingEntries.push([pendingKey, predictionId]);
  pendingEntries.sort((a, b) => (a[0] < b[0] ? -1 : 1));

  return Object.freeze({
    schema: DISCOVERY_TRACKER_SCHEMA,
    predictions: createSafeRecord(predEntries),
    outcomes: tracker.outcomes,
    pendingByCandidate: createSafeRecord(pendingEntries),
    updatedAt: prediction.predictedAt > tracker.updatedAt ? prediction.predictedAt : tracker.updatedAt,
  });
}

export function computeDiscoveryMetrics(
  tracker: DiscoveryTrackerState,
  options: { readonly domain?: TasteDomain } = {},
): DiscoveryAccuracyMetrics {
  const filterDomain = options.domain === undefined ? undefined : assertTasteDomain(options.domain);

  const allPredictions = Object.values(tracker.predictions).filter(
    (p) => filterDomain === undefined || p.domain === filterDomain,
  );
  const allOutcomes = Object.values(tracker.outcomes).filter(
    (o) => filterDomain === undefined || o.domain === filterDomain,
  );

  const summarize = (
    preds: readonly ReactionPrediction[],
    outs: readonly ReconciledPredictionOutcome[],
  ) => {
    const totalPredictions = preds.length;
    const resolvedPredictions = outs.length;
    const pendingPredictions = Math.max(0, totalPredictions - resolvedPredictions);
    let polarityHits = 0;
    let exactStanceHits = 0;
    let ordinalErrorSum = 0;
    let brierSum = 0;
    let confSum = 0;
    let falsePositives = 0;
    let falseNegatives = 0;

    for (const o of outs) {
      if (o.polarityHit) polarityHits += 1;
      if (o.exactStanceHit) exactStanceHits += 1;
      ordinalErrorSum += o.ordinalError;
      brierSum += o.brierScore;
      confSum += o.confidence;
      if (o.falsePositive) falsePositives += 1;
      if (o.falseNegative) falseNegatives += 1;
    }

    const discoveryHitRate = resolvedPredictions > 0 ? round6(polarityHits / resolvedPredictions) : null;
    const exactStanceHitRate = resolvedPredictions > 0 ? round6(exactStanceHits / resolvedPredictions) : null;
    const meanOrdinalError = resolvedPredictions > 0 ? round6(ordinalErrorSum / resolvedPredictions) : null;
    const meanBrierScore = resolvedPredictions > 0 ? round6(brierSum / resolvedPredictions) : null;
    const calibrationGap =
      resolvedPredictions > 0 && discoveryHitRate !== null
        ? round6(confSum / resolvedPredictions - discoveryHitRate)
        : null;

    return {
      totalPredictions,
      resolvedPredictions,
      pendingPredictions,
      polarityHits,
      exactStanceHits,
      discoveryHitRate,
      exactStanceHitRate,
      meanOrdinalError,
      meanBrierScore,
      calibrationGap,
      falsePositives,
      falseNegatives,
    };
  };

  const overall = summarize(allPredictions, allOutcomes);

  const domainEntries: Array<readonly [TasteDomain, DomainDiscoveryMetrics]> = [];
  for (const domain of TASTE_DOMAINS) {
    if (filterDomain !== undefined && domain !== filterDomain) continue;
    const dPreds = allPredictions.filter((p) => p.domain === domain);
    const dOuts = allOutcomes.filter((o) => o.domain === domain);
    if (dPreds.length === 0 && dOuts.length === 0) continue;
    const s = summarize(dPreds, dOuts);
    domainEntries.push([
      domain,
      Object.freeze({
        domain,
        totalPredictions: s.totalPredictions,
        resolvedPredictions: s.resolvedPredictions,
        pendingPredictions: s.pendingPredictions,
        polarityHits: s.polarityHits,
        exactStanceHits: s.exactStanceHits,
        discoveryHitRate: s.discoveryHitRate,
        exactStanceHitRate: s.exactStanceHitRate,
        meanOrdinalError: s.meanOrdinalError,
        meanBrierScore: s.meanBrierScore,
        falsePositives: s.falsePositives,
        falseNegatives: s.falseNegatives,
      }),
    ]);
  }

  return Object.freeze({
    ...overall,
    byDomain: createSafeRecord(domainEntries) as Readonly<Partial<Record<TasteDomain, DomainDiscoveryMetrics>>>,
  });
}

/**
 * Reconcile an incoming verdict against a previously emitted pre-show prediction
 * and recompute live discovery prediction accuracy (`discoveryHitRate`, Brier score, calibration gap).
 */
export function reconcileDiscoveryVerdict(
  tracker: DiscoveryTrackerState,
  verdict: Pick<
    RecordedTasteVerdict,
    "id" | "domain" | "candidateId" | "stance" | "predictionId" | "observedAt"
  >,
): ReconcileVerdictResult {
  const domain = assertTasteDomain(verdict.domain);
  const candidateId = assertIdentifier(verdict.candidateId, "verdict.candidateId");
  const actualVerdict = assertTasteVerdictStance(verdict.stance);
  const reconciledAt = canonicalTimestamp(verdict.observedAt);

  const pendingKey = candidatePendingKey(domain, candidateId);
  const targetPredictionId =
    verdict.predictionId ?? tracker.pendingByCandidate[pendingKey] ?? null;

  if (targetPredictionId === null) {
    return Object.freeze({
      tracker,
      matched: false,
      outcome: null,
      metrics: computeDiscoveryMetrics(tracker),
    });
  }

  const prediction = tracker.predictions[targetPredictionId];
  if (prediction === undefined || prediction.domain !== domain || prediction.candidateId !== candidateId) {
    return Object.freeze({
      tracker,
      matched: false,
      outcome: null,
      metrics: computeDiscoveryMetrics(tracker),
    });
  }

  const existingOutcome = tracker.outcomes[targetPredictionId];
  if (existingOutcome !== undefined) {
    return Object.freeze({
      tracker,
      matched: existingOutcome.verdictId === verdict.id,
      outcome: existingOutcome,
      metrics: computeDiscoveryMetrics(tracker),
    });
  }

  const actualPolarity = stancePolarity(actualVerdict);
  const polarityHit = prediction.predictedPolarity === actualPolarity;
  const exactStanceHit = prediction.predictedVerdict === actualVerdict;
  const ordinalError = round6(
    Math.abs(STANCE_ORDINAL[prediction.predictedVerdict] - STANCE_ORDINAL[actualVerdict]) / 4,
  );
  const hitNumeric = polarityHit ? 1 : 0;
  const brierScore = round6((prediction.confidence - hitNumeric) ** 2);
  const falsePositive = prediction.predictedPolarity === "positive" && actualPolarity === "negative";
  const falseNegative = prediction.predictedPolarity === "negative" && actualPolarity === "positive";

  const outcome: ReconciledPredictionOutcome = Object.freeze({
    predictionId: targetPredictionId,
    candidateId,
    domain,
    verdictId: verdict.id,
    predictedVerdict: prediction.predictedVerdict,
    actualVerdict,
    predictedPolarity: prediction.predictedPolarity,
    actualPolarity,
    confidence: prediction.confidence,
    polarityHit,
    exactStanceHit,
    ordinalError,
    brierScore,
    falsePositive,
    falseNegative,
    predictedAt: prediction.predictedAt,
    reconciledAt,
  });

  const outcomeEntries: Array<readonly [string, ReconciledPredictionOutcome]> = [];
  for (const key of Object.keys(tracker.outcomes)) {
    const val = tracker.outcomes[key];
    if (val !== undefined) outcomeEntries.push([key, val]);
  }
  outcomeEntries.push([targetPredictionId, outcome]);
  outcomeEntries.sort((a, b) => (a[0] < b[0] ? -1 : 1));

  const pendingEntries: Array<readonly [string, string]> = [];
  for (const key of Object.keys(tracker.pendingByCandidate)) {
    const val = tracker.pendingByCandidate[key];
    if (val === undefined) continue;
    if (key === pendingKey && val === targetPredictionId) continue;
    pendingEntries.push([key, val]);
  }
  pendingEntries.sort((a, b) => (a[0] < b[0] ? -1 : 1));

  const nextTracker: DiscoveryTrackerState = Object.freeze({
    schema: DISCOVERY_TRACKER_SCHEMA,
    predictions: tracker.predictions,
    outcomes: createSafeRecord(outcomeEntries),
    pendingByCandidate: createSafeRecord(pendingEntries),
    updatedAt: reconciledAt > tracker.updatedAt ? reconciledAt : tracker.updatedAt,
  });

  return Object.freeze({
    tracker: nextTracker,
    matched: true,
    outcome,
    metrics: computeDiscoveryMetrics(nextTracker),
  });
}
