import { clampUnit, isStringIn } from "./db";
import type { TraceState } from "./engram";
import type { ExperienceOutcome } from "./experience";

/**
 * Pure, deterministic outcome-driven closed-loop dynamics for MemT engrams.
 * Maps verified session outcomes (`verified_win`, `user_correction`, `regression`,
 * `rejected_draft`) onto bounded confidence/outcome transitions, trace attenuation,
 * flagging, and outcome-backed promotion eligibility.
 */
export const SESSION_OUTCOME_KINDS = [
  "verified_win",
  "user_correction",
  "regression",
  "rejected_draft",
] as const;
export type SessionOutcomeKind = (typeof SESSION_OUTCOME_KINDS)[number];

export const OUTCOME_LINK_EFFECTS = ["reinforced", "demoted", "flagged", "neutral"] as const;
export type OutcomeLinkEffect = (typeof OUTCOME_LINK_EFFECTS)[number];

export type OutcomeFlagReason = "regression" | "user_correction" | "rejected_draft";

export type PromotionBlocker =
  | "insufficient_wins"
  | "low_confidence"
  | "has_regression"
  | "has_user_correction"
  | "low_win_rate"
  | "flagged"
  | "superseded"
  | "failed"
  | "frozen_experiment";

export interface OutcomePromotionPolicy {
  /** Minimum distinct sessions with a `verified_win` outcome (default: 2). */
  readonly minVerifiedWins: number;
  /** Minimum current confidence in [0, 1] (default: 0.75). */
  readonly minConfidence: number;
  /** Maximum regressions permitted for promotion (default: 0). */
  readonly maxRegressions: number;
  /** Maximum user corrections permitted for promotion (default: 0). */
  readonly maxUserCorrections: number;
  /** Minimum win rate (verifiedWins / totalOutcomes) in [0, 1] (default: 0.75). */
  readonly minWinRate: number;
}

export const DEFAULT_OUTCOME_PROMOTION_POLICY: OutcomePromotionPolicy = Object.freeze({
  minVerifiedWins: 2,
  minConfidence: 0.75,
  maxRegressions: 0,
  maxUserCorrections: 0,
  minWinRate: 0.75,
});

export interface EngramOutcomeSummary {
  readonly experienceId: string;
  readonly outcome: ExperienceOutcome;
  readonly confidence: number;
  readonly verifiedWins: number;
  readonly distinctWinSessions: number;
  readonly userCorrections: number;
  readonly regressions: number;
  readonly rejectedDrafts: number;
  readonly totalOutcomes: number;
  readonly winRate: number;
  readonly lastOutcomeKind: SessionOutcomeKind | null;
  readonly lastOutcomeAt: string | null;
  readonly flagged: boolean;
  readonly flagReason: OutcomeFlagReason | null;
  readonly promotionEligible: boolean;
  readonly promotionBlockers: readonly PromotionBlocker[];
}

export interface OutcomeTransitionInput {
  readonly currentOutcome: ExperienceOutcome;
  readonly currentConfidence: number;
  readonly outcomeKind: SessionOutcomeKind;
  readonly priorRejectedDrafts: number;
  readonly priorVerifiedWins: number;
  readonly alreadyRecordedInSession: boolean;
}

export interface OutcomeTransition {
  readonly effect: OutcomeLinkEffect;
  readonly nextOutcome: ExperienceOutcome;
  readonly nextConfidence: number;
  readonly shouldReinforceTrace: boolean;
  readonly shouldDemoteTrace: boolean;
  readonly shouldQueueReview: boolean;
  readonly flagged: boolean;
  readonly demoted: boolean;
}

export interface EvaluatePromotionInput {
  readonly experienceId: string;
  readonly outcome: ExperienceOutcome;
  readonly confidence: number;
  readonly isFrozenExperiment: boolean;
  readonly verifiedWins: number;
  readonly distinctWinSessions: number;
  readonly userCorrections: number;
  readonly regressions: number;
  readonly rejectedDrafts: number;
  readonly lastOutcomeKind: SessionOutcomeKind | null;
  readonly lastOutcomeAt: string | null;
}

const WIN_CONFIDENCE_STEP = 0.1;
const REGRESSION_CONFIDENCE_MULT = 0.55;
const REGRESSION_CONFIDENCE_DROP = 0.15;
const REGRESSION_CONFIDENCE_FLOOR = 0.05;
const CORRECTION_CONFIDENCE_MULT = 0.7;
const CORRECTION_CONFIDENCE_DROP = 0.15;
const CORRECTION_CONFIDENCE_FLOOR = 0.05;
const REJECTED_CONFIDENCE_MULT = 0.85;
const REJECTED_CONFIDENCE_DROP = 0.05;
const REJECTED_CONFIDENCE_FLOOR = 0.1;

const TRACE_DEMOTE_FACTORS: Readonly<
  Record<Exclude<SessionOutcomeKind, "verified_win">, readonly [strength: number, accessibility: number, stability: number]>
> = {
  regression: [0.55, 0.45, 0.75],
  user_correction: [0.65, 0.55, 0.8],
  rejected_draft: [0.85, 0.75, 0.92],
};
const TRACE_FLOOR = 0.01;

const round6 = (value: number): number => Number(value.toFixed(6));

export function isSessionOutcomeKind(value: unknown): value is SessionOutcomeKind {
  return isStringIn(value, SESSION_OUTCOME_KINDS);
}

export function resolveOutcomePromotionPolicy(
  override?: Partial<OutcomePromotionPolicy>,
  base: OutcomePromotionPolicy = DEFAULT_OUTCOME_PROMOTION_POLICY,
): OutcomePromotionPolicy {
  if (override === undefined) return base;
  const merged = {
    minVerifiedWins: override.minVerifiedWins ?? base.minVerifiedWins,
    minConfidence: override.minConfidence ?? base.minConfidence,
    maxRegressions: override.maxRegressions ?? base.maxRegressions,
    maxUserCorrections: override.maxUserCorrections ?? base.maxUserCorrections,
    minWinRate: override.minWinRate ?? base.minWinRate,
  };
  if (!Number.isSafeInteger(merged.minVerifiedWins) || merged.minVerifiedWins < 1 || merged.minVerifiedWins > 1000) {
    throw new RangeError("promotionPolicy.minVerifiedWins must be an integer between 1 and 1000");
  }
  if (!Number.isFinite(merged.minConfidence) || merged.minConfidence < 0 || merged.minConfidence > 1) {
    throw new RangeError("promotionPolicy.minConfidence must be in [0, 1]");
  }
  if (!Number.isSafeInteger(merged.maxRegressions) || merged.maxRegressions < 0 || merged.maxRegressions > 1000) {
    throw new RangeError("promotionPolicy.maxRegressions must be a non-negative integer");
  }
  if (!Number.isSafeInteger(merged.maxUserCorrections) || merged.maxUserCorrections < 0 || merged.maxUserCorrections > 1000) {
    throw new RangeError("promotionPolicy.maxUserCorrections must be a non-negative integer");
  }
  if (!Number.isFinite(merged.minWinRate) || merged.minWinRate < 0 || merged.minWinRate > 1) {
    throw new RangeError("promotionPolicy.minWinRate must be in [0, 1]");
  }
  return Object.freeze(merged);
}

export function computeOutcomeTransition(input: OutcomeTransitionInput): OutcomeTransition {
  const currentConfidence = clampUnit(input.currentConfidence, 0.5);
  if (input.alreadyRecordedInSession) {
    return Object.freeze({
      effect: "neutral",
      nextOutcome: input.currentOutcome,
      nextConfidence: currentConfidence,
      shouldReinforceTrace: false,
      shouldDemoteTrace: false,
      shouldQueueReview: false,
      flagged: false,
      demoted: false,
    });
  }

  if (input.outcomeKind === "verified_win") {
    const nextConfidence = clampUnit(round6(currentConfidence + WIN_CONFIDENCE_STEP), 0.5);
    return Object.freeze({
      effect: "reinforced",
      nextOutcome: input.currentOutcome,
      nextConfidence,
      shouldReinforceTrace: true,
      shouldDemoteTrace: false,
      shouldQueueReview: false,
      flagged: false,
      demoted: false,
    });
  }

  if (input.outcomeKind === "regression") {
    const nextConfidence = Math.max(
      REGRESSION_CONFIDENCE_FLOOR,
      clampUnit(round6(Math.min(currentConfidence * REGRESSION_CONFIDENCE_MULT, currentConfidence - REGRESSION_CONFIDENCE_DROP)), REGRESSION_CONFIDENCE_FLOOR),
    );
    return Object.freeze({
      effect: "demoted",
      nextOutcome: "failed",
      nextConfidence,
      shouldReinforceTrace: false,
      shouldDemoteTrace: true,
      shouldQueueReview: true,
      flagged: true,
      demoted: true,
    });
  }

  if (input.outcomeKind === "user_correction") {
    const nextConfidence = Math.max(
      CORRECTION_CONFIDENCE_FLOOR,
      clampUnit(round6(Math.min(currentConfidence * CORRECTION_CONFIDENCE_MULT, currentConfidence - CORRECTION_CONFIDENCE_DROP)), CORRECTION_CONFIDENCE_FLOOR),
    );
    return Object.freeze({
      effect: "demoted",
      nextOutcome: "failed",
      nextConfidence,
      shouldReinforceTrace: false,
      shouldDemoteTrace: true,
      shouldQueueReview: true,
      flagged: true,
      demoted: true,
    });
  }

  // rejected_draft: soft demotion & warning flag; repeated unrecovered rejections demote to failed.
  const nextConfidence = Math.max(
    REJECTED_CONFIDENCE_FLOOR,
    clampUnit(round6(Math.min(currentConfidence * REJECTED_CONFIDENCE_MULT, currentConfidence - REJECTED_CONFIDENCE_DROP)), REJECTED_CONFIDENCE_FLOOR),
  );
  const totalRejections = input.priorRejectedDrafts + 1;
  let nextOutcome: ExperienceOutcome = input.currentOutcome;
  let demoted = false;
  if (input.currentOutcome === "verified") {
    nextOutcome = "observed";
    demoted = true;
  } else if (input.currentOutcome === "observed" && totalRejections >= 2 && totalRejections > input.priorVerifiedWins) {
    nextOutcome = "failed";
    demoted = true;
  }
  return Object.freeze({
    effect: demoted ? "demoted" : "flagged",
    nextOutcome,
    nextConfidence,
    shouldReinforceTrace: false,
    shouldDemoteTrace: true,
    shouldQueueReview: demoted,
    flagged: true,
    demoted,
  });
}

export function demoteTrace(
  prev: TraceState,
  outcomeKind: Exclude<SessionOutcomeKind, "verified_win">,
): TraceState {
  const [sFactor, aFactor, stFactor] = TRACE_DEMOTE_FACTORS[outcomeKind];
  return {
    strength: Math.max(TRACE_FLOOR, clampUnit(round6(prev.strength * sFactor), TRACE_FLOOR)),
    stability: Math.max(TRACE_FLOOR, clampUnit(round6(prev.stability * stFactor), TRACE_FLOOR)),
    accessibility: Math.max(TRACE_FLOOR, clampUnit(round6(prev.accessibility * aFactor), TRACE_FLOOR)),
    asOfLivedHours: prev.asOfLivedHours,
    useCount: prev.useCount,
    spacedUses: prev.spacedUses,
    lastUsedAt: prev.lastUsedAt,
  };
}

export function evaluatePromotionEligibility(
  input: EvaluatePromotionInput,
  policy: OutcomePromotionPolicy = DEFAULT_OUTCOME_PROMOTION_POLICY,
): EngramOutcomeSummary {
  const verifiedWins = Math.max(0, input.verifiedWins);
  const distinctWinSessions = Math.max(0, input.distinctWinSessions);
  const userCorrections = Math.max(0, input.userCorrections);
  const regressions = Math.max(0, input.regressions);
  const rejectedDrafts = Math.max(0, input.rejectedDrafts);
  const totalOutcomes = verifiedWins + userCorrections + regressions + rejectedDrafts;
  const winRate = totalOutcomes === 0 ? 0 : round6(verifiedWins / totalOutcomes);
  const confidence = clampUnit(input.confidence, 0);

  let flagged = false;
  let flagReason: OutcomeFlagReason | null = null;
  if (regressions > 0) {
    flagged = true;
    flagReason = "regression";
  } else if (userCorrections > 0) {
    flagged = true;
    flagReason = "user_correction";
  } else if (rejectedDrafts > 0 && input.lastOutcomeKind === "rejected_draft") {
    flagged = true;
    flagReason = "rejected_draft";
  }

  const blockers: PromotionBlocker[] = [];
  if (input.isFrozenExperiment) blockers.push("frozen_experiment");
  if (input.outcome === "superseded") blockers.push("superseded");
  if (input.outcome === "failed") blockers.push("failed");
  if (regressions > policy.maxRegressions) blockers.push("has_regression");
  if (userCorrections > policy.maxUserCorrections) blockers.push("has_user_correction");
  if (flagged) blockers.push("flagged");
  if (distinctWinSessions < policy.minVerifiedWins) blockers.push("insufficient_wins");
  if (confidence < policy.minConfidence) blockers.push("low_confidence");
  if (totalOutcomes === 0 || winRate < policy.minWinRate) blockers.push("low_win_rate");

  return Object.freeze({
    experienceId: input.experienceId,
    outcome: input.outcome,
    confidence,
    verifiedWins,
    distinctWinSessions,
    userCorrections,
    regressions,
    rejectedDrafts,
    totalOutcomes,
    winRate,
    lastOutcomeKind: input.lastOutcomeKind,
    lastOutcomeAt: input.lastOutcomeAt,
    flagged,
    flagReason,
    promotionEligible: blockers.length === 0,
    promotionBlockers: Object.freeze(blockers),
  });
}
