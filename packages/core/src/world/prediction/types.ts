import type { Database } from "bun:sqlite";
import type { EvidenceRef, ViewGap, WorldWireRef } from "../../contracts/world-card-kit";
import type { OpenLoopParty, ProactiveRadarReport } from "../attention/radar";

export const PREDICTIVE_ACTIONS_SCHEMA = "kizuki.predictive-actions/v1" as const;
export const COUNTERFACTUAL_SIMULATION_SCHEMA = "kizuki.counterfactual-simulation/v1" as const;
export const ADVISOR_EVALUATION_SCHEMA = "kizuki.decision-advisor/v1" as const;
export const PREDICTION_CALIBRATION_SCHEMA = "kizuki.prediction-calibration/v1" as const;

export const COUNTERFACTUAL_ACTIONS = [
  "act_now",
  "defer_24h",
  "delegate",
  "drop",
] as const;

export type CounterfactualAction = (typeof COUNTERFACTUAL_ACTIONS)[number];

export const ACTION_KINDS = [
  "resolve_overdue_commitment",
  "verify_claimed_completion",
  "prepare_due_soon_commitment",
  "follow_up_stale_commitment",
  "resolve_contradiction",
  "clear_situation_blocker",
  "close_open_decision",
  "coordinate_relationship",
] as const;

export type ActionKind = (typeof ACTION_KINDS)[number];

export type ActionSourceKind =
  | "open_loop"
  | "contradiction"
  | "situation_brief"
  | "relationship_brief";

export const TIME_HORIZONS = [
  "immediate",
  "today",
  "this_week",
  "next_sprint",
] as const;

export type TimeHorizon = (typeof TIME_HORIZONS)[number];

/** Strict provenance citations tying every advisory action back to live radar evidence. */
export interface ActionCitations {
  readonly sourceKind: ActionSourceKind;
  readonly sourceId: string;
  readonly objectRefs: readonly WorldWireRef<"object">[];
  readonly claimRefs: readonly WorldWireRef<"claim">[];
  readonly provenance: readonly EvidenceRef[];
}

export interface ActionScoringFactors {
  readonly baseImpact: number;
  readonly urgencyMultiplier: number;
  readonly stakeholderMultiplier: number;
  readonly blockerBoost: number;
  readonly coverageDiscount: number;
  readonly calibrationDelta: number;
}

/**
 * One EV-ranked candidate action produced from a live `ProactiveRadarReport`.
 * Strictly advisory: `advisoryOnly` is always `true` and `executionPermit` is always `false`.
 */
export interface PredictedAction {
  readonly id: string;
  readonly advisoryOnly: true;
  readonly executionPermit: false;
  readonly rank: number;
  readonly actionKind: ActionKind;
  readonly title: string;
  readonly summary: string;
  readonly situationRef: WorldWireRef<"object"> | null;
  readonly situationLabel: string | null;
  readonly subjectRef: WorldWireRef<"object">;
  readonly subjectLabel: string;
  readonly stakeholders: readonly OpenLoopParty[];
  readonly expectedValue: number;
  readonly rawExpectedValue: number;
  readonly confidence: number;
  readonly rawConfidence: number;
  readonly regretRisk: number;
  readonly effortCost: number;
  readonly timeHorizon: TimeHorizon;
  readonly delegable: boolean;
  readonly rationale: string;
  readonly factors: ActionScoringFactors;
  readonly citations: ActionCitations;
}

export interface PredictionCalibrationProvider {
  calibrateProbability(
    rawConfidence: number,
    category?: string,
    options?: { readonly minResolved?: number; readonly minCategoryResolved?: number },
  ): ProbabilityCalibrationResult;
  calibrationScorecard(options?: CalibrationScorecardOptions): PredictionCalibrationScorecard;
}

export interface PredictNextActionsOptions {
  /** Maximum number of actions to return (default 20, clamped to [1, 100]). */
  readonly maxActions?: number;
  /** Minimum calibrated confidence threshold in [0, 1] (default 0). */
  readonly minConfidence?: number;
  /** Minimum expected value filter (default -Infinity). */
  readonly minExpectedValue?: number;
  /** Include blocker and open-decision actions mined from `situationBriefs` (default true). */
  readonly includeBriefActions?: boolean;
  /** Include multi-loop counterparty sync actions mined from `relationshipBriefs` (default true). */
  readonly includeRelationshipActions?: boolean;
  /** Optional calibration ledger used to recalibrate probabilities from resolved history. */
  readonly calibrationLedger?: PredictionCalibrationProvider;
  /** Minimum total resolved entries before applying empirical calibration (default 5). */
  readonly minResolvedForCalibration?: number;
  /** Minimum per-category resolved entries before preferring category-specific calibration (default 4). */
  readonly minCategoryResolvedForCalibration?: number;
  /** Weight applied to `effortCost` in EV calculation (default 22). */
  readonly effortWeight?: number;
  /** Weight applied to avoided `regretRisk` in EV calculation (default 30). */
  readonly regretWeight?: number;
  /** Optional evaluation timestamp override (defaults to `radar.evaluatedAt`). */
  readonly now?: string;
}

export interface PredictiveActionCalibrationSummary {
  readonly resolvedCount: number;
  readonly brierScore: number | null;
  readonly hitRate: number | null;
  readonly overconfidenceBias: number | null;
}

export interface PredictiveActionReport {
  readonly schema: typeof PREDICTIVE_ACTIONS_SCHEMA;
  readonly advisoryOnly: true;
  readonly executionPermit: false;
  readonly evaluatedAt: string;
  readonly radarEvaluatedAt: string;
  readonly profile: ProactiveRadarReport["profile"];
  readonly actions: readonly PredictedAction[];
  readonly skippedUngroundedCount: number;
  readonly calibrationApplied: boolean;
  readonly calibrationSummary: PredictiveActionCalibrationSummary | null;
  readonly coverage: {
    readonly status: "complete_for_query" | "partial";
    readonly gaps: readonly ViewGap[];
    readonly radarTruncated: boolean;
  };
}

export interface CounterfactualContext {
  /** Remaining operator capacity budget in [0, 1] (0 = saturated, 1 = ample). Default 0.7. */
  readonly capacityRemaining?: number;
  /** Risk aversion multiplier in [0.25, 3.0]. Default 1.0. */
  readonly riskAversion?: number;
  /** Whether trusted delegation partners are available. Default true. */
  readonly delegationAvailable?: boolean;
  /** Delegation handoff friction in [0, 1]. Default 0.25. */
  readonly delegationOverhead?: number;
  /** 24-hour time-decay sensitivity multiplier in [0.25, 3.0]. Default 1.0. */
  readonly timeDecaySensitivity?: number;
  /** Maximum concurrent immediate slots before congestion penalty applies. Default 3. */
  readonly maxImmediateSlots?: number;
  /** Optional focus keywords boosting upside when matched against action title/situation. */
  readonly focusKeywords?: readonly string[];
  /** Optional calibration ledger used for telemetry / calibration-aware confidence bounds. */
  readonly calibrationLedger?: PredictionCalibrationProvider;
  /** Optional evaluation timestamp override. */
  readonly now?: string;
}

export interface ResolvedCounterfactualContext {
  readonly capacityRemaining: number;
  readonly riskAversion: number;
  readonly delegationAvailable: boolean;
  readonly delegationOverhead: number;
  readonly timeDecaySensitivity: number;
  readonly maxImmediateSlots: number;
  readonly focusKeywords: readonly string[];
  readonly evaluatedAt: string;
}

export interface CounterfactualOption {
  readonly action: CounterfactualAction;
  readonly label: string;
  readonly advisoryOnly: true;
  readonly executionPermit: false;
  readonly feasible: boolean;
  readonly expectedValue: number;
  readonly upside: number;
  readonly downside: number;
  readonly regretRisk: number;
  readonly confidence: number;
  /** Delta relative to `act_now` baseline (`option.expectedValue - actNow.expectedValue`). */
  readonly expectedValueDelta: number;
  /** Delta relative to `act_now` baseline (`option.upside - actNow.upside`). */
  readonly upsideDelta: number;
  /** Delta relative to `act_now` baseline (`option.downside - actNow.downside`). */
  readonly downsideDelta: number;
  /** Delta relative to `act_now` baseline (`option.regretRisk - actNow.regretRisk`). */
  readonly regretDelta: number;
  readonly rationale: string;
}

export interface CounterfactualSimulation {
  readonly candidateId: string;
  readonly advisoryOnly: true;
  readonly executionPermit: false;
  readonly candidate: PredictedAction;
  readonly baselineAction: "act_now";
  readonly recommendedAction: CounterfactualAction;
  readonly recommendedOption: CounterfactualOption;
  /** All four counterfactuals ranked best-first by EV (feasible preferred on ties). */
  readonly options: readonly CounterfactualOption[];
  /** Direct lookup of all four counterfactuals keyed by action name. */
  readonly byAction: Readonly<Record<CounterfactualAction, CounterfactualOption>>;
  /** EV advantage of the recommended option over the runner-up feasible option. */
  readonly decisionMargin: number;
  readonly rationale: string;
}

export interface CounterfactualSimulationSummary {
  readonly totalCandidates: number;
  readonly recommendedCounts: Readonly<Record<CounterfactualAction, number>>;
  readonly averageDecisionMargin: number;
  readonly highRegretCount: number;
}

export interface CounterfactualSimulationReport {
  readonly schema: typeof COUNTERFACTUAL_SIMULATION_SCHEMA;
  readonly advisoryOnly: true;
  readonly executionPermit: false;
  readonly evaluatedAt: string;
  readonly context: ResolvedCounterfactualContext;
  readonly simulations: readonly CounterfactualSimulation[];
  readonly summary: CounterfactualSimulationSummary;
}

export interface AdvisorRequest {
  readonly simulation: CounterfactualSimulation;
  readonly context: ResolvedCounterfactualContext;
}

export interface AdvisorOptionScore {
  readonly action: CounterfactualAction;
  /** Normalized advisory probability/preference in [0, 1]. */
  readonly score: number;
  readonly adjustedExpectedValue: number;
  readonly feasible: boolean;
}

export type AdvisorMode = "local" | "cogent_cli" | "custom" | "fallback_local";

export interface AdvisorRecommendation {
  readonly candidateId: string;
  readonly advisoryOnly: true;
  readonly executionPermit: false;
  readonly advisorId: string;
  readonly mode: AdvisorMode;
  readonly recommendedAction: CounterfactualAction;
  readonly confidence: number;
  readonly confident: boolean;
  readonly optionScores: readonly AdvisorOptionScore[];
  readonly rationale: string;
  readonly usedFallback: boolean;
  readonly fallbackReason: string | null;
  readonly latencyMs: number;
}

export interface AdvisorBatchResult {
  readonly schema: typeof ADVISOR_EVALUATION_SCHEMA;
  readonly advisoryOnly: true;
  readonly executionPermit: false;
  readonly advisorId: string;
  readonly evaluations: readonly AdvisorRecommendation[];
  readonly rankedCandidateIds: readonly string[];
}

/**
 * Pluggable strictly-advisory decision advisor interface.
 * Implementations (local deterministic scorer, `cogent-decide` CLI adapter, or any frontier
 * model wrapper) score/rank counterfactuals and never hold execution authority.
 */
export interface CogentDecisionAdvisor {
  readonly id: string;
  readonly kind: "local" | "cogent_cli" | "custom";
  readonly advisoryOnly: true;
  evaluate(request: AdvisorRequest): Promise<AdvisorRecommendation>;
  rank?(
    simulations: readonly CounterfactualSimulation[],
    context: ResolvedCounterfactualContext,
  ): Promise<AdvisorBatchResult>;
}

export interface CogentCliAdvisorOptions {
  /** Override path to a Cogent JSON spec file; if omitted, an ephemeral 0600 spec is written in a 0700 temp dir. */
  readonly specPath?: string;
  /** Minimum top-choice posterior probability required to accept CLI output (default 0.5). */
  readonly confidenceThreshold?: number;
  /** Subprocess execution timeout in milliseconds (default 5000). */
  readonly timeoutMs?: number;
  /** Maximum stdout byte length accepted from CLI (default 262144). */
  readonly maxOutputBytes?: number;
  /** Blend weight applied to advisor posterior vs deterministic EV in [0, 1] (default 0.35). */
  readonly posteriorBlendWeight?: number;
  /** Optional parent directory for ephemeral 0700 spec directories. */
  readonly tempDir?: string;
  /** Additional CLI arguments passed after `--id <candidateId>`. */
  readonly extraArgs?: readonly string[];
  /** Fallback advisor invoked when binary is absent, fails, times out, or lacks confidence. */
  readonly fallbackAdvisor?: CogentDecisionAdvisor;
}

export interface PredictionCalibrationLedgerOptions {
  /** SQLite file path (or `:memory:` for pure in-memory SQLite). Ignored if `db` is provided. */
  readonly dbPath?: string;
  /** Existing `bun:sqlite` Database instance (caller retains ownership and closes it). */
  readonly db?: Database;
  /** Prior pseudo-count strength for empirical Bayes log-odds shrinkage (default 4). */
  readonly priorStrength?: number;
  /** Default minimum total resolved predictions before recalibrating (default 5). */
  readonly minResolvedForCalibration?: number;
  /** Default minimum category resolved predictions before using category recalibration (default 4). */
  readonly minCategoryResolvedForCalibration?: number;
}

export interface RecordPredictionInput {
  readonly id?: string;
  readonly candidateId: string;
  readonly category: string;
  readonly actionChoice?: CounterfactualAction;
  readonly title: string;
  /** Deployed predicted probability in [0, 1]. */
  readonly confidence: number;
  /** Uncalibrated heuristic confidence in [0, 1] (defaults to `confidence`). */
  readonly rawConfidence?: number;
  readonly expectedValue: number;
  readonly regretRisk: number;
  readonly recordedAt?: string;
  readonly citations?: ActionCitations | null;
}

export interface PredictionResolutionDetails {
  readonly outcome: boolean | 0 | 1;
  readonly realizedValue?: number;
  readonly chosenAction?: CounterfactualAction;
  readonly notes?: string;
  readonly resolvedAt?: string;
}

export type ActualPredictionOutcome = boolean | 0 | 1 | PredictionResolutionDetails;

export interface PredictionLedgerEntry {
  readonly id: string;
  readonly candidateId: string;
  readonly category: string;
  readonly actionChoice: CounterfactualAction;
  readonly title: string;
  readonly confidence: number;
  readonly rawConfidence: number;
  readonly expectedValue: number;
  readonly regretRisk: number;
  readonly advisoryOnly: true;
  readonly executionPermit: false;
  readonly recordedAt: string;
  readonly citations: ActionCitations | null;
  readonly outcome: 0 | 1 | null;
  readonly realizedValue: number | null;
  readonly chosenAction: CounterfactualAction | null;
  readonly resolutionNotes: string | null;
  readonly resolvedAt: string | null;
}

export interface ListPredictionsFilter {
  readonly category?: string;
  readonly candidateId?: string;
  readonly resolved?: boolean;
  readonly actionChoice?: CounterfactualAction;
  readonly limit?: number;
}

export interface CalibrationScorecardOptions {
  readonly category?: string;
  readonly actionChoice?: CounterfactualAction;
  readonly since?: string;
  readonly until?: string;
  readonly numBins?: number;
}

export interface CalibrationReliabilityBin {
  readonly binIndex: number;
  readonly lower: number;
  readonly upper: number;
  readonly count: number;
  readonly meanConfidence: number;
  readonly observedRate: number;
  readonly absGap: number;
}

export interface CategoryCalibrationSummary {
  readonly total: number;
  readonly resolved: number;
  readonly unresolved: number;
  readonly hits: number;
  readonly misses: number;
  readonly brierScore: number | null;
  readonly hitRate: number | null;
  readonly observedOutcomeRate: number | null;
  readonly meanPredictedConfidence: number | null;
  readonly overconfidenceBias: number | null;
}

export interface PredictionCalibrationScorecard {
  readonly schema: typeof PREDICTION_CALIBRATION_SCHEMA;
  readonly advisoryOnly: true;
  readonly executionPermit: false;
  readonly total: number;
  readonly resolved: number;
  readonly unresolved: number;
  readonly hits: number;
  readonly misses: number;
  readonly correctPredictions: number;
  /** Mean squared probability error `(1/N) * sum((p_i - y_i)^2)`. Lower is better. */
  readonly brierScore: number | null;
  /** Fraction of resolved predictions whose thresholded direction (`p >= 0.5`) matched `y`. */
  readonly hitRate: number | null;
  /** Empirical positive realization rate (`hits / resolved`). */
  readonly observedOutcomeRate: number | null;
  /** Mean predicted confidence across resolved entries. */
  readonly meanPredictedConfidence: number | null;
  /** Signed calibration bias (`meanPredictedConfidence - observedOutcomeRate`). Positive = overconfident. */
  readonly overconfidenceBias: number | null;
  /** Expected Calibration Error weighted across reliability bins. */
  readonly expectedCalibrationError: number | null;
  /** Brier Skill Score vs climatology (`1 - brier / (baseRate * (1 - baseRate))`). */
  readonly brierSkillScore: number | null;
  /** Mean absolute error between predicted EV and `realizedValue` across entries with `realizedValue`. */
  readonly meanAbsoluteValueError: number | null;
  readonly bins: readonly CalibrationReliabilityBin[];
  readonly byCategory: Readonly<Record<string, CategoryCalibrationSummary>>;
}

export interface ProbabilityCalibrationResult {
  readonly rawConfidence: number;
  readonly calibratedConfidence: number;
  readonly applied: boolean;
  readonly scope: "none" | "global" | "category";
  readonly sampleSize: number;
  readonly logitShift: number;
}
