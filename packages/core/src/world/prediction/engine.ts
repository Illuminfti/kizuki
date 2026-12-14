import type { EvidenceRef, WorldWireRef } from "../../contracts/world-card-kit";
import { canonicalJson, sha256Hex } from "../../util/hash";
import type {
  ContradictionItem,
  ContradictionKind,
  OpenLoopItem,
  OpenLoopParty,
  ProactiveRadarReport,
  RelationshipBrief,
  SituationBrief,
} from "../attention/radar";
import {
  adviseCounterfactuals,
  createCogentCliAdvisor,
  defaultLocalAdvisor,
  enforceAdvisoryGuard,
} from "./advisor";
import {
  applyPredictionCalibrationSchema,
  createPredictionCalibrationLedger,
  PredictionCalibrationLedger,
} from "./calibration";
import {
  COUNTERFACTUAL_ACTIONS,
  COUNTERFACTUAL_SIMULATION_SCHEMA,
  PREDICTIVE_ACTIONS_SCHEMA,
  type ActionCitations,
  type ActionKind,
  type ActionSourceKind,
  type CounterfactualAction,
  type CounterfactualContext,
  type CounterfactualOption,
  type CounterfactualSimulation,
  type CounterfactualSimulationReport,
  type PredictedAction,
  type PredictiveActionReport,
  type PredictNextActionsOptions,
  type ResolvedCounterfactualContext,
  type TimeHorizon,
} from "./types";

const DEFAULT_MAX_ACTIONS = 20;
const MAX_ALLOWED_ACTIONS = 100;
const DEFAULT_EFFORT_WEIGHT = 22;
const DEFAULT_REGRET_WEIGHT = 30;
const DEFAULT_MIN_RESOLVED_FOR_CALIBRATION = 5;
const DEFAULT_MIN_CATEGORY_RESOLVED_FOR_CALIBRATION = 4;

const DEFAULT_CAPACITY_REMAINING = 0.7;
const DEFAULT_RISK_AVERSION = 1.0;
const DEFAULT_DELEGATION_OVERHEAD = 0.25;
const DEFAULT_TIME_DECAY_SENSITIVITY = 1.0;
const DEFAULT_MAX_IMMEDIATE_SLOTS = 3;
const DETERMINISTIC_EPOCH_FALLBACK = "1970-01-01T00:00:00.000Z";

const SOURCE_KIND_TIE_ORDER: Readonly<Record<ActionSourceKind, number>> = Object.freeze({
  contradiction: 0,
  open_loop: 1,
  situation_brief: 2,
  relationship_brief: 3,
});

const COUNTERFACTUAL_LABELS: Readonly<Record<CounterfactualAction, string>> = Object.freeze({
  act_now: "Act now",
  defer_24h: "Defer 24h",
  delegate: "Delegate",
  drop: "Drop",
});

const COUNTERFACTUAL_TIE_ORDER: Readonly<Record<CounterfactualAction, number>> = Object.freeze({
  act_now: 0,
  delegate: 1,
  defer_24h: 2,
  drop: 3,
});

const HORIZON_DECAY_24H: Readonly<Record<TimeHorizon, number>> = Object.freeze({
  immediate: 0.42,
  today: 0.24,
  this_week: 0.08,
  next_sprint: 0.02,
});

function round4(value: number): number {
  const rounded = Math.round(value * 10_000) / 10_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function round6(value: number): number {
  const rounded = Math.round(value * 1_000_000) / 1_000_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sanitizeText(value: string, maxChars = 240): string {
  return value
    .replace(/[\r\n\t\u0000-\u001F\u007F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

function evidenceKey(ref: EvidenceRef): string {
  const span =
    ref.span.kind === "text"
      ? `t:${ref.span.startUtf16}:${ref.span.endUtf16}`
      : `m:${ref.span.field}`;
  return `${ref.admission.token}|${ref.eventVersion.token}|${span}`;
}

function dedupeEvidence(lists: readonly (readonly EvidenceRef[])[]): readonly EvidenceRef[] {
  const seen = new Map<string, EvidenceRef>();
  for (const list of lists) {
    for (const ref of list) {
      const key = evidenceKey(ref);
      if (!seen.has(key)) {
        seen.set(key, ref);
      }
    }
  }
  return Object.freeze(
    [...seen.entries()]
      .sort(([a], [b]) => compareLex(a, b))
      .map(([, ref]) => ref),
  );
}

function dedupeObjectRefs(
  refs: readonly (WorldWireRef<"object"> | null | undefined)[],
): readonly WorldWireRef<"object">[] {
  const seen = new Map<string, WorldWireRef<"object">>();
  for (const ref of refs) {
    if (ref === null || ref === undefined) continue;
    if (!seen.has(ref.token)) {
      seen.set(ref.token, ref);
    }
  }
  return Object.freeze(
    [...seen.entries()]
      .sort(([a], [b]) => compareLex(a, b))
      .map(([, ref]) => ref),
  );
}

function dedupeClaimRefs(
  lists: readonly (readonly WorldWireRef<"claim">[])[],
): readonly WorldWireRef<"claim">[] {
  const seen = new Map<string, WorldWireRef<"claim">>();
  for (const list of lists) {
    for (const ref of list) {
      if (!seen.has(ref.token)) {
        seen.set(ref.token, ref);
      }
    }
  }
  return Object.freeze(
    [...seen.entries()]
      .sort(([a], [b]) => compareLex(a, b))
      .map(([, ref]) => ref),
  );
}

function dedupeParties(
  lists: readonly (readonly OpenLoopParty[])[],
): readonly OpenLoopParty[] {
  const seen = new Map<string, OpenLoopParty>();
  for (const list of lists) {
    for (const party of list) {
      const existing = seen.get(party.ref.token);
      if (existing === undefined || (existing.label === null && party.label !== null)) {
        seen.set(party.ref.token, party);
      }
    }
  }
  return Object.freeze(
    [...seen.entries()]
      .sort(([a], [b]) => compareLex(a, b))
      .map(([, party]) => party),
  );
}

function deterministicCandidateId(
  sourceKind: ActionSourceKind,
  actionKind: ActionKind,
  sourceId: string,
  subjectToken: string,
): string {
  const digest = sha256Hex(
    canonicalJson([PREDICTIVE_ACTIONS_SCHEMA, sourceKind, actionKind, sourceId, subjectToken]),
  );
  return `pred_${digest.slice(0, 24)}`;
}

interface DraftCandidate {
  readonly sourceKind: ActionSourceKind;
  readonly sourceId: string;
  readonly actionKind: ActionKind;
  readonly title: string;
  readonly summary: string;
  readonly situationRef: WorldWireRef<"object"> | null;
  readonly situationLabel: string | null;
  readonly subjectRef: WorldWireRef<"object">;
  readonly subjectLabel: string;
  readonly stakeholders: readonly OpenLoopParty[];
  readonly baseImpact: number;
  readonly urgencyMultiplier: number;
  readonly blockerBoost: number;
  readonly rawConfidenceBase: number;
  readonly regretRisk: number;
  readonly effortCost: number;
  readonly timeHorizon: TimeHorizon;
  readonly delegable: boolean;
  readonly itemPartialCoverage: boolean;
  readonly citations: ActionCitations;
  readonly rationaleDetails: string;
}

function buildOpenLoopCandidate(
  loop: OpenLoopItem,
  situationBrief: SituationBrief | undefined,
): DraftCandidate | null {
  const provenance = dedupeEvidence([loop.provenance]);
  if (provenance.length === 0) return null;

  const stakeholders = dedupeParties([
    loop.debtors,
    loop.creditors,
    situationBrief?.participants ?? [],
  ]);
  const hasBlocker = situationBrief?.blocker !== null && situationBrief?.blocker !== undefined;
  const blockerBoost = hasBlocker ? 0.1 : 0;

  let actionKind: ActionKind;
  let title: string;
  let summary: string;
  let baseImpact: number;
  let urgencyMultiplier: number;
  let rawConfidenceBase: number;
  let regretRisk: number;
  let effortCost: number;
  let timeHorizon: TimeHorizon;
  let details: string;

  const cleanLabel = sanitizeText(loop.label, 140);
  const cleanSit = sanitizeText(loop.situationLabel, 100);
  const daysOverdue =
    loop.daysUntilDue !== null && loop.daysUntilDue < 0 ? Math.abs(loop.daysUntilDue) : 0;

  if (loop.kind === "overdue_commitment") {
    actionKind = "resolve_overdue_commitment";
    title = `Resolve overdue commitment: ${cleanLabel}`;
    summary = `Overdue commitment in "${cleanSit}" (${daysOverdue > 0 ? `${round4(daysOverdue)}d overdue` : "past due"}).`;
    baseImpact = 82 + Math.min(18, Math.max(1, daysOverdue) * 2.5);
    urgencyMultiplier = loop.urgency === "high" ? 1.15 : loop.urgency === "medium" ? 1.0 : 0.9;
    rawConfidenceBase = 0.86;
    regretRisk = clamp(
      0.78 +
        Math.min(0.12, daysOverdue * 0.025) +
        (loop.hasExplicitObjective ? 0.04 : 0) +
        (loop.creditors.length > 0 ? 0.04 : 0),
      0.05,
      0.96,
    );
    effortCost = loop.deliverables.length > 0 ? 0.42 : 0.36;
    timeHorizon = daysOverdue >= 3 || hasBlocker ? "immediate" : "today";
    details = `overdue commitment (${loop.dueState}${daysOverdue > 0 ? `, ${round4(daysOverdue)}d late` : ""})`;
  } else if (loop.kind === "unverified_completion") {
    actionKind = "verify_claimed_completion";
    title = `Verify claimed completion: ${cleanLabel}`;
    summary = `Commitment in "${cleanSit}" is self-reported done without independent verification.`;
    baseImpact = 58 + (loop.hasExplicitObjective ? 6 : 0);
    urgencyMultiplier = loop.urgency === "high" ? 1.12 : 1.0;
    rawConfidenceBase = 0.78;
    regretRisk = clamp(0.52 + (hasBlocker ? 0.12 : 0) + (loop.creditors.length > 0 ? 0.06 : 0), 0.05, 0.95);
    effortCost = 0.18;
    timeHorizon = hasBlocker || (situationBrief?.openLoopCount ?? 0) >= 3 ? "today" : "this_week";
    details = "unverified self-reported completion (low verification cost, high rework prevention)";
  } else if (loop.kind === "due_soon_commitment") {
    actionKind = "prepare_due_soon_commitment";
    title = `Deliver due-soon commitment: ${cleanLabel}`;
    const daysLeft = loop.daysUntilDue !== null ? Math.max(0, loop.daysUntilDue) : 3;
    summary = `Commitment in "${cleanSit}" is due in ${round4(daysLeft)}d.`;
    baseImpact = 68 + Math.max(0, 3 - daysLeft) * 5;
    urgencyMultiplier = loop.urgency === "high" ? 1.12 : loop.urgency === "medium" ? 1.0 : 0.9;
    rawConfidenceBase = 0.8;
    regretRisk = clamp(0.62 + (daysLeft <= 1 ? 0.16 : 0.05) + (loop.creditors.length > 0 ? 0.04 : 0), 0.05, 0.95);
    effortCost = loop.deliverables.length > 0 ? 0.38 : 0.33;
    timeHorizon = daysLeft <= 1 ? "today" : "this_week";
    details = `due soon (${round4(daysLeft)}d remaining)`;
  } else {
    actionKind = "follow_up_stale_commitment";
    title = `Follow up unfollowed commitment: ${cleanLabel}`;
    summary = `Open commitment in "${cleanSit}" lacks clear follow-through (${loop.stale ? "stale" : loop.dueState}).`;
    baseImpact = 46 + (loop.stale ? 12 : 0) + (loop.dueState === "conflicting" ? 10 : 0);
    urgencyMultiplier = loop.urgency === "high" ? 1.1 : loop.urgency === "medium" ? 1.0 : 0.85;
    rawConfidenceBase = 0.68;
    regretRisk = clamp(0.4 + (loop.stale ? 0.16 : 0) + (loop.dueState === "conflicting" ? 0.1 : 0), 0.05, 0.92);
    effortCost = 0.26;
    timeHorizon = loop.stale || loop.dueState === "conflicting" ? "this_week" : "next_sprint";
    details = `unfollowed commitment (${loop.stale ? "stale" : "active"}, dueState=${loop.dueState})`;
  }

  if (loop.origin === "stated_commitment") {
    rawConfidenceBase -= 0.12;
  }
  if (loop.dueState === "conflicting" || loop.dueState === "uncertain") {
    rawConfidenceBase -= 0.08;
  } else if (loop.dueState === "missing") {
    rawConfidenceBase -= 0.05;
  }

  const objectRefs = dedupeObjectRefs([
    loop.situationRef,
    loop.commitmentRef,
    ...loop.debtors.map((p) => p.ref),
    ...loop.creditors.map((p) => p.ref),
  ]);
  const claimRefs = dedupeClaimRefs([loop.claims]);

  return {
    sourceKind: "open_loop",
    sourceId: loop.id,
    actionKind,
    title,
    summary,
    situationRef: loop.situationRef,
    situationLabel: loop.situationLabel,
    subjectRef: loop.commitmentRef,
    subjectLabel: loop.label,
    stakeholders,
    baseImpact,
    urgencyMultiplier,
    blockerBoost,
    rawConfidenceBase: clamp(rawConfidenceBase, 0.05, 0.95),
    regretRisk: round6(regretRisk),
    effortCost: round6(effortCost),
    timeHorizon,
    delegable: loop.debtors.length > 0 || stakeholders.length > 0,
    itemPartialCoverage: situationBrief?.coverage.status === "partial",
    citations: Object.freeze({
      sourceKind: "open_loop" as const,
      sourceId: loop.id,
      objectRefs,
      claimRefs,
      provenance,
    }),
    rationaleDetails: details,
  };
}

function contradictionProfile(kind: ContradictionKind, severity: ContradictionItem["severity"]): {
  readonly baseImpact: number;
  readonly regretRisk: number;
  readonly confidence: number;
  readonly effortCost: number;
  readonly defaultHorizon: TimeHorizon;
} {
  switch (kind) {
    case "decision_dependency_conflict":
      return { baseImpact: 86, regretRisk: 0.86, confidence: 0.88, effortCost: 0.34, defaultHorizon: "immediate" };
    case "decision_status_conflict":
      return { baseImpact: 84, regretRisk: 0.84, confidence: 0.88, effortCost: 0.32, defaultHorizon: "today" };
    case "situation_claim_conflict":
      return {
        baseImpact: severity === "high" ? 74 : 62,
        regretRisk: severity === "high" ? 0.72 : 0.56,
        confidence: 0.82,
        effortCost: 0.28,
        defaultHorizon: severity === "high" ? "today" : "this_week",
      };
    case "commitment_due_conflict":
      return { baseImpact: 64, regretRisk: 0.64, confidence: 0.82, effortCost: 0.24, defaultHorizon: "today" };
    case "commitment_status_conflict":
      return { baseImpact: 62, regretRisk: 0.6, confidence: 0.8, effortCost: 0.24, defaultHorizon: "this_week" };
  }
}

function buildContradictionCandidate(
  contradiction: ContradictionItem,
  situationBrief: SituationBrief | undefined,
): DraftCandidate | null {
  const provenance = dedupeEvidence([contradiction.provenance]);
  if (provenance.length === 0) return null;

  const profile = contradictionProfile(contradiction.kind, contradiction.severity);
  const stakeholders = dedupeParties([situationBrief?.participants ?? []]);
  const hasBlocker = situationBrief?.blocker !== null && situationBrief?.blocker !== undefined;
  const urgencyMultiplier = contradiction.severity === "high" ? 1.18 : 1.0;
  const timeHorizon: TimeHorizon =
    contradiction.severity === "high" && (hasBlocker || (situationBrief?.openLoopCount ?? 0) > 0)
      ? "immediate"
      : profile.defaultHorizon;

  const cleanSubject = sanitizeText(contradiction.subjectLabel, 120);
  const cleanSummary = sanitizeText(contradiction.summary, 220);

  return {
    sourceKind: "contradiction",
    sourceId: contradiction.id,
    actionKind: "resolve_contradiction",
    title: `Resolve ${contradiction.kind.replaceAll("_", " ")}: ${cleanSubject}`,
    summary: cleanSummary,
    situationRef: contradiction.situationRef,
    situationLabel: contradiction.situationLabel,
    subjectRef: contradiction.subjectRef,
    subjectLabel: contradiction.subjectLabel,
    stakeholders,
    baseImpact: profile.baseImpact + Math.min(8, contradiction.conflictingValues.length * 2),
    urgencyMultiplier,
    blockerBoost: hasBlocker ? 0.08 : 0,
    rawConfidenceBase: profile.confidence,
    regretRisk: round6(clamp(profile.regretRisk + (hasBlocker ? 0.05 : 0), 0.05, 0.96)),
    effortCost: profile.effortCost,
    timeHorizon,
    // Decision/claim contradictions require authority or owner reconciliation unless participants exist.
    delegable:
      stakeholders.length > 0 &&
      contradiction.kind !== "decision_dependency_conflict" &&
      contradiction.kind !== "decision_status_conflict",
    itemPartialCoverage: situationBrief?.coverage.status === "partial",
    citations: Object.freeze({
      sourceKind: "contradiction" as const,
      sourceId: contradiction.id,
      objectRefs: dedupeObjectRefs([contradiction.situationRef, contradiction.subjectRef]),
      claimRefs: dedupeClaimRefs([contradiction.claims]),
      provenance,
    }),
    rationaleDetails: `${contradiction.severity}-severity ${contradiction.kind} (${contradiction.conflictingValues.join(" vs ")})`,
  };
}

function buildSituationBriefCandidates(brief: SituationBrief): DraftCandidate[] {
  const out: DraftCandidate[] = [];
  const provenance = dedupeEvidence([brief.provenance]);
  if (provenance.length === 0) return out;

  const cleanSit = sanitizeText(brief.label, 120);
  const hasOverdue = brief.openCommitments.some((c) => c.overdue === true);

  if (brief.blocker !== null) {
    const blockerText = sanitizeText(brief.blocker.text, 140);
    let confidence = 0.78;
    if (brief.blocker.mode !== "asserted") confidence -= 0.12;
    if (brief.blocker.conflicted) confidence -= 0.08;
    if (brief.uncertaintyCount > 0) confidence -= Math.min(0.08, brief.uncertaintyCount * 0.02);

    out.push({
      sourceKind: "situation_brief",
      sourceId: `${brief.situationRef.token}:blocker:${brief.blocker.claim.token}`,
      actionKind: "clear_situation_blocker",
      title: `Clear blocker in ${cleanSit}: ${blockerText}`,
      summary: `Active blocker impacting "${cleanSit}" (${brief.openLoopCount} open loops, ${brief.openCommitments.length} open commitments).`,
      situationRef: brief.situationRef,
      situationLabel: brief.label,
      subjectRef: brief.situationRef,
      subjectLabel: brief.label,
      stakeholders: dedupeParties([brief.participants]),
      baseImpact:
        74 +
        Math.min(16, brief.openLoopCount * 4) +
        (brief.objective !== null ? 6 : 0),
      urgencyMultiplier: hasOverdue ? 1.14 : brief.openLoopCount > 0 ? 1.05 : 0.95,
      blockerBoost: 0,
      rawConfidenceBase: clamp(confidence, 0.05, 0.95),
      regretRisk: round6(clamp(0.74 + (hasOverdue ? 0.12 : 0) + (brief.objective !== null ? 0.04 : 0), 0.05, 0.95)),
      effortCost: 0.45,
      timeHorizon: hasOverdue ? "immediate" : brief.openLoopCount > 0 ? "today" : "this_week",
      delegable: brief.participants.length > 0,
      itemPartialCoverage: brief.coverage.status === "partial",
      citations: Object.freeze({
        sourceKind: "situation_brief" as const,
        sourceId: `${brief.situationRef.token}:blocker:${brief.blocker.claim.token}`,
        objectRefs: dedupeObjectRefs([brief.situationRef, ...brief.participants.map((p) => p.ref)]),
        claimRefs: dedupeClaimRefs([
          [brief.blocker.claim],
          brief.objective !== null ? [brief.objective.claim] : [],
        ]),
        provenance,
      }),
      rationaleDetails: `situation blocker (${brief.blocker.mode}) across ${brief.openLoopCount} open loops`,
    });
  }

  for (const decision of brief.activeDecisions) {
    if (decision.status !== "open" || decision.conflicted) continue;
    const cleanDecision = sanitizeText(decision.label, 140);
    out.push({
      sourceKind: "situation_brief",
      sourceId: `${brief.situationRef.token}:decision:${decision.ref.token}`,
      actionKind: "close_open_decision",
      title: `Close open decision in ${cleanSit}: ${cleanDecision}`,
      summary: `Unresolved decision "${cleanDecision}" in "${cleanSit}" with ${brief.openCommitments.length} open commitments.`,
      situationRef: brief.situationRef,
      situationLabel: brief.label,
      subjectRef: decision.ref,
      subjectLabel: decision.label,
      stakeholders: dedupeParties([brief.participants]),
      baseImpact:
        56 +
        (brief.objective !== null ? 6 : 0) +
        Math.min(12, brief.openCommitments.length * 3),
      urgencyMultiplier: brief.blocker !== null ? 1.08 : 1.0,
      blockerBoost: brief.blocker !== null ? 0.06 : 0,
      rawConfidenceBase: 0.74,
      regretRisk: round6(clamp(0.54 + (hasOverdue ? 0.1 : 0), 0.05, 0.92)),
      effortCost: 0.34,
      timeHorizon: brief.blocker !== null ? "today" : "this_week",
      delegable: brief.participants.length > 0,
      itemPartialCoverage: brief.coverage.status === "partial",
      citations: Object.freeze({
        sourceKind: "situation_brief" as const,
        sourceId: `${brief.situationRef.token}:decision:${decision.ref.token}`,
        objectRefs: dedupeObjectRefs([brief.situationRef, decision.ref]),
        claimRefs: dedupeClaimRefs([[decision.claim]]),
        provenance,
      }),
      rationaleDetails: `open decision in situation with ${brief.openCommitments.length} open commitments`,
    });
  }

  return out;
}

function buildRelationshipBriefCandidate(brief: RelationshipBrief): DraftCandidate | null {
  const provenance = dedupeEvidence([brief.provenance]);
  if (provenance.length === 0) return null;

  const overdueCount = brief.activeCommitments.filter((c) => c.overdue === true).length;
  const blockedSituations = brief.sharedSituations.filter((s) => s.hasBlocker);
  const qualifies =
    brief.openLoopCount >= 2 || (overdueCount >= 1 && blockedSituations.length >= 1);
  if (!qualifies) return null;

  const cleanPerson = sanitizeText(brief.label, 120);
  const party: OpenLoopParty = Object.freeze({ ref: brief.personRef, label: brief.label });
  const primarySit = blockedSituations[0] ?? brief.sharedSituations[0] ?? null;

  const objectRefs = dedupeObjectRefs([
    brief.personRef,
    ...brief.sharedSituations.map((s) => s.situationRef),
    ...brief.activeCommitments.map((c) => c.commitmentRef),
  ]);
  const claimRefs = dedupeClaimRefs([
    brief.roles.map((r) => r.claim),
    brief.relationships.map((r) => r.claim),
    ...brief.activeCommitments.map((c) => c.claims),
  ]);

  return {
    sourceKind: "relationship_brief",
    sourceId: `${brief.personRef.token}:relationship`,
    actionKind: "coordinate_relationship",
    title: `Coordinate with ${cleanPerson} (${brief.openLoopCount} open loops)`,
    summary: `Consolidate ${brief.openLoopCount} open loops with ${cleanPerson}${overdueCount > 0 ? ` (${overdueCount} overdue)` : ""}; separate statements do not imply an agreed deadline.`,
    situationRef: primarySit?.situationRef ?? null,
    situationLabel: primarySit?.label ?? null,
    subjectRef: brief.personRef,
    subjectLabel: brief.label,
    stakeholders: Object.freeze([party]),
    baseImpact:
      52 +
      Math.min(20, brief.openLoopCount * 5) +
      (blockedSituations.length > 0 ? 8 : 0),
    urgencyMultiplier: overdueCount > 0 ? 1.12 : 1.0,
    blockerBoost: blockedSituations.length > 0 ? 0.06 : 0,
    rawConfidenceBase: 0.72,
    regretRisk: round6(clamp(0.5 + Math.min(0.25, overdueCount * 0.12), 0.05, 0.92)),
    effortCost: 0.28,
    timeHorizon: overdueCount > 0 ? "today" : "this_week",
    delegable: false,
    itemPartialCoverage: brief.coverage.status === "partial",
    citations: Object.freeze({
      sourceKind: "relationship_brief" as const,
      sourceId: `${brief.personRef.token}:relationship`,
      objectRefs,
      claimRefs,
      provenance,
    }),
    rationaleDetails: `multi-loop counterparty sync (${brief.openLoopCount} open loops, ${overdueCount} overdue, agreedDeadline=null)`,
  };
}

/**
 * Generate EV-ranked, provenance-cited, strictly advisory candidate actions from a live
 * `ProactiveRadarReport` (open loops, contradictions, situation briefs, relationship briefs).
 */
export function predictNextActions(
  radar: ProactiveRadarReport,
  options: PredictNextActionsOptions = {},
): PredictiveActionReport {
  const maxActions =
    options.maxActions !== undefined && Number.isFinite(options.maxActions)
      ? Math.max(1, Math.min(MAX_ALLOWED_ACTIONS, Math.floor(options.maxActions)))
      : DEFAULT_MAX_ACTIONS;
  const minConfidence =
    options.minConfidence !== undefined && Number.isFinite(options.minConfidence)
      ? clamp(options.minConfidence, 0, 1)
      : 0;
  const minExpectedValue =
    options.minExpectedValue !== undefined && Number.isFinite(options.minExpectedValue)
      ? options.minExpectedValue
      : -Infinity;
  const includeBriefActions = options.includeBriefActions ?? true;
  const includeRelationshipActions = options.includeRelationshipActions ?? true;
  const effortWeight =
    options.effortWeight !== undefined &&
    Number.isFinite(options.effortWeight) &&
    options.effortWeight >= 0
      ? options.effortWeight
      : DEFAULT_EFFORT_WEIGHT;
  const regretWeight =
    options.regretWeight !== undefined &&
    Number.isFinite(options.regretWeight) &&
    options.regretWeight >= 0
      ? options.regretWeight
      : DEFAULT_REGRET_WEIGHT;
  const minResolved = options.minResolvedForCalibration ?? DEFAULT_MIN_RESOLVED_FOR_CALIBRATION;
  const minCategoryResolved =
    options.minCategoryResolvedForCalibration ?? DEFAULT_MIN_CATEGORY_RESOLVED_FOR_CALIBRATION;

  const briefBySituation = new Map<string, SituationBrief>();
  for (const brief of radar.situationBriefs) {
    briefBySituation.set(brief.situationRef.token, brief);
  }

  let skippedUngroundedCount = 0;
  const drafts: DraftCandidate[] = [];

  for (const loop of radar.openLoops) {
    const draft = buildOpenLoopCandidate(loop, briefBySituation.get(loop.situationRef.token));
    if (draft === null) {
      skippedUngroundedCount += 1;
    } else {
      drafts.push(draft);
    }
  }

  for (const contradiction of radar.contradictions) {
    const draft = buildContradictionCandidate(
      contradiction,
      briefBySituation.get(contradiction.situationRef.token),
    );
    if (draft === null) {
      skippedUngroundedCount += 1;
    } else {
      drafts.push(draft);
    }
  }

  if (includeBriefActions) {
    for (const brief of radar.situationBriefs) {
      if (brief.provenance.length === 0 && (brief.blocker !== null || brief.activeDecisions.some((d) => d.status === "open" && !d.conflicted))) {
        skippedUngroundedCount += 1;
        continue;
      }
      drafts.push(...buildSituationBriefCandidates(brief));
    }
  }

  if (includeRelationshipActions) {
    for (const relBrief of radar.relationshipBriefs) {
      if (relBrief.provenance.length === 0 && relBrief.openLoopCount >= 2) {
        skippedUngroundedCount += 1;
        continue;
      }
      const draft = buildRelationshipBriefCandidate(relBrief);
      if (draft !== null) {
        drafts.push(draft);
      }
    }
  }

  const radarPartial = radar.coverage.status === "partial";
  const dedupedById = new Map<string, PredictedAction>();
  let calibrationApplied = false;

  for (const draft of drafts) {
    const id = deterministicCandidateId(
      draft.sourceKind,
      draft.actionKind,
      draft.sourceId,
      draft.subjectRef.token,
    );
    if (dedupedById.has(id)) continue;

    const stakeholderMultiplier = round4(1 + Math.min(0.18, draft.stakeholders.length * 0.04));
    const isPartial = radarPartial || draft.itemPartialCoverage;
    const coverageDiscount = isPartial ? (radar.truncated ? 0.85 : 0.9) : 1.0;

    const rawConfidence = round6(clamp(draft.rawConfidenceBase * coverageDiscount, 0.05, 0.95));
    let confidence = rawConfidence;
    let calibrationDelta = 0;

    if (options.calibrationLedger !== undefined) {
      const cal = options.calibrationLedger.calibrateProbability(rawConfidence, draft.actionKind, {
        minResolved,
        minCategoryResolved,
      });
      if (cal.applied) {
        confidence = cal.calibratedConfidence;
        calibrationDelta = round6(confidence - rawConfidence);
        calibrationApplied = true;
      }
    }

    const grossPayoff =
      draft.baseImpact * draft.urgencyMultiplier * stakeholderMultiplier * (1 + draft.blockerBoost);
    const avoidedRegret = draft.regretRisk * regretWeight;
    const executionCost = draft.effortCost * effortWeight;

    const rawExpectedValue = round4(rawConfidence * (grossPayoff + avoidedRegret) - executionCost);
    const expectedValue = round4(confidence * (grossPayoff + avoidedRegret) - executionCost);

    if (confidence < minConfidence || expectedValue < minExpectedValue) {
      continue;
    }

    const calNote =
      calibrationDelta !== 0
        ? `, calibrated ${calibrationDelta > 0 ? "+" : ""}${calibrationDelta} from ledger history`
        : "";
    const coverageNote = isPartial ? ", discounted for partial radar coverage" : "";
    const rationale = `Advisory only (not an execution permit): ${draft.rationaleDetails}; EV=${expectedValue}, confidence=${confidence}${calNote}${coverageNote}, regretRisk=${draft.regretRisk}, horizon=${draft.timeHorizon}, citations=${draft.citations.provenance.length} evidence span(s).`;

    dedupedById.set(
      id,
      Object.freeze({
        id,
        advisoryOnly: true as const,
        executionPermit: false as const,
        rank: 0,
        actionKind: draft.actionKind,
        title: draft.title,
        summary: draft.summary,
        situationRef: draft.situationRef,
        situationLabel: draft.situationLabel,
        subjectRef: draft.subjectRef,
        subjectLabel: draft.subjectLabel,
        stakeholders: draft.stakeholders,
        expectedValue,
        rawExpectedValue,
        confidence,
        rawConfidence,
        regretRisk: draft.regretRisk,
        effortCost: draft.effortCost,
        timeHorizon: draft.timeHorizon,
        delegable: draft.delegable,
        rationale,
        factors: Object.freeze({
          baseImpact: round4(draft.baseImpact),
          urgencyMultiplier: round4(draft.urgencyMultiplier),
          stakeholderMultiplier,
          blockerBoost: round4(draft.blockerBoost),
          coverageDiscount: round4(coverageDiscount),
          calibrationDelta,
        }),
        citations: draft.citations,
      }),
    );
  }

  const ranked = [...dedupedById.values()]
    .sort((a, b) => {
      if (b.expectedValue !== a.expectedValue) return b.expectedValue - a.expectedValue;
      if (b.regretRisk !== a.regretRisk) return b.regretRisk - a.regretRisk;
      if (b.confidence !== a.confidence) return b.confidence - a.confidence;
      const srcDiff =
        SOURCE_KIND_TIE_ORDER[a.citations.sourceKind] -
        SOURCE_KIND_TIE_ORDER[b.citations.sourceKind];
      if (srcDiff !== 0) return srcDiff;
      return compareLex(a.id, b.id);
    })
    .slice(0, maxActions)
    .map((action, index) => Object.freeze({ ...action, rank: index + 1 }));

  let calibrationSummary: PredictiveActionReport["calibrationSummary"] = null;
  if (options.calibrationLedger !== undefined) {
    const scorecard = options.calibrationLedger.calibrationScorecard();
    calibrationSummary = Object.freeze({
      resolvedCount: scorecard.resolved,
      brierScore: scorecard.brierScore,
      hitRate: scorecard.hitRate,
      overconfidenceBias: scorecard.overconfidenceBias,
    });
  }

  return Object.freeze({
    schema: PREDICTIVE_ACTIONS_SCHEMA,
    advisoryOnly: true as const,
    executionPermit: false as const,
    evaluatedAt: options.now ?? radar.evaluatedAt,
    radarEvaluatedAt: radar.evaluatedAt,
    profile: radar.profile,
    actions: Object.freeze(ranked),
    skippedUngroundedCount,
    calibrationApplied,
    calibrationSummary,
    coverage: Object.freeze({
      status: radar.coverage.status,
      gaps: Object.freeze([...radar.coverage.gaps]),
      radarTruncated: radar.truncated,
    }),
  });
}

function isPredictiveActionReport(
  input: readonly PredictedAction[] | PredictiveActionReport,
): input is PredictiveActionReport {
  return !Array.isArray(input) && "actions" in input && input.schema === PREDICTIVE_ACTIONS_SCHEMA;
}

function resolveCounterfactualContext(
  context: CounterfactualContext | undefined,
  defaultEvaluatedAt: string,
): ResolvedCounterfactualContext {
  const capacityRemaining =
    context?.capacityRemaining !== undefined && Number.isFinite(context.capacityRemaining)
      ? round4(clamp(context.capacityRemaining, 0, 1))
      : DEFAULT_CAPACITY_REMAINING;
  const riskAversion =
    context?.riskAversion !== undefined && Number.isFinite(context.riskAversion)
      ? round4(clamp(context.riskAversion, 0.25, 3.0))
      : DEFAULT_RISK_AVERSION;
  const delegationAvailable = context?.delegationAvailable ?? true;
  const delegationOverhead =
    context?.delegationOverhead !== undefined && Number.isFinite(context.delegationOverhead)
      ? round4(clamp(context.delegationOverhead, 0, 1))
      : DEFAULT_DELEGATION_OVERHEAD;
  const timeDecaySensitivity =
    context?.timeDecaySensitivity !== undefined && Number.isFinite(context.timeDecaySensitivity)
      ? round4(clamp(context.timeDecaySensitivity, 0.25, 3.0))
      : DEFAULT_TIME_DECAY_SENSITIVITY;
  const maxImmediateSlots =
    context?.maxImmediateSlots !== undefined && Number.isFinite(context.maxImmediateSlots)
      ? Math.max(1, Math.min(50, Math.floor(context.maxImmediateSlots)))
      : DEFAULT_MAX_IMMEDIATE_SLOTS;
  const focusKeywords = Object.freeze(
    (context?.focusKeywords ?? [])
      .map((kw) => kw.trim().toLowerCase())
      .filter((kw) => kw.length > 0),
  );

  return Object.freeze({
    capacityRemaining,
    riskAversion,
    delegationAvailable,
    delegationOverhead,
    timeDecaySensitivity,
    maxImmediateSlots,
    focusKeywords,
    evaluatedAt: context?.now ?? defaultEvaluatedAt,
  });
}

function focusBoostFor(candidate: PredictedAction, focusKeywords: readonly string[]): number {
  if (focusKeywords.length === 0) return 1.0;
  const haystack = `${candidate.title} ${candidate.summary} ${candidate.situationLabel ?? ""}`.toLowerCase();
  const matched = focusKeywords.some((kw) => haystack.includes(kw));
  return matched ? 1.15 : 1.0;
}

function simulateCandidateCounterfactuals(
  candidate: PredictedAction,
  candidateIndex: number,
  ctx: ResolvedCounterfactualContext,
): CounterfactualSimulation {
  const focusBoost = focusBoostFor(candidate, ctx.focusKeywords);
  const effortBase = candidate.effortCost * DEFAULT_EFFORT_WEIGHT;
  const rawGross = candidate.expectedValue + effortBase;
  const grossGain = Math.max(
    4,
    (rawGross > 0 ? rawGross : candidate.factors.baseImpact * candidate.confidence) * focusBoost,
  );

  const capacityScarcity = 1 - ctx.capacityRemaining;
  const slotCongestion =
    candidateIndex >= ctx.maxImmediateSlots
      ? 0.15 * Math.min(3, candidateIndex - ctx.maxImmediateSlots + 1)
      : 0;
  const congestionFactor = 1 + capacityScarcity * 0.9 + slotCongestion;

  // 1. Act now (baseline)
  const actNowUpside = round4(grossGain);
  const actNowDownside = round4(
    effortBase * congestionFactor + (1 - candidate.confidence) * 8 * ctx.riskAversion,
  );
  const actNowRegret = round6(
    clamp(candidate.regretRisk * 0.18 + (1 - candidate.confidence) * 0.2, 0.02, 0.95),
  );
  const actNowEv = round4(actNowUpside - actNowDownside - actNowRegret * 12 * ctx.riskAversion);
  const actNowConf = round6(clamp(candidate.confidence, 0.05, 0.95));

  const actNow: CounterfactualOption = Object.freeze({
    action: "act_now",
    label: COUNTERFACTUAL_LABELS.act_now,
    advisoryOnly: true as const,
    executionPermit: false as const,
    feasible: true,
    expectedValue: actNowEv,
    upside: actNowUpside,
    downside: actNowDownside,
    regretRisk: actNowRegret,
    confidence: actNowConf,
    expectedValueDelta: 0,
    upsideDelta: 0,
    downsideDelta: 0,
    regretDelta: 0,
    rationale: `Baseline immediate execution captures upside ${actNowUpside} while reducing omission regret to ${actNowRegret} at congestion-adjusted cost ${actNowDownside}.`,
  });

  // 2. Defer 24h
  const decay = clamp(
    HORIZON_DECAY_24H[candidate.timeHorizon] * ctx.timeDecaySensitivity,
    0.01,
    0.85,
  );
  const infoBonus =
    candidate.timeHorizon === "immediate" ? 0 : (1 - candidate.confidence) * 10;
  const deferUpside = round4(grossGain * (1 - decay) + infoBonus);
  const costRelief = Math.min(0.65, capacityScarcity * 0.55 + slotCongestion * 0.65);
  const slippagePenalty =
    grossGain * decay * 0.55 * ctx.riskAversion +
    candidate.regretRisk * decay * 35 * ctx.riskAversion;
  const deferDownside = round4(effortBase * Math.max(0.35, 1 - costRelief) + slippagePenalty);
  const deferRegret = round6(clamp(candidate.regretRisk * (0.45 + decay * 0.85), 0.05, 0.98));
  const deferEv = round4(deferUpside - deferDownside - deferRegret * 12 * ctx.riskAversion);
  const deferConf = round6(clamp(candidate.confidence * (1 - decay * 0.18), 0.05, 0.95));

  const defer24h: CounterfactualOption = Object.freeze({
    action: "defer_24h",
    label: COUNTERFACTUAL_LABELS.defer_24h,
    advisoryOnly: true as const,
    executionPermit: false as const,
    feasible: true,
    expectedValue: deferEv,
    upside: deferUpside,
    downside: deferDownside,
    regretRisk: deferRegret,
    confidence: deferConf,
    expectedValueDelta: round4(deferEv - actNowEv),
    upsideDelta: round4(deferUpside - actNowUpside),
    downsideDelta: round4(deferDownside - actNowDownside),
    regretDelta: round6(deferRegret - actNowRegret),
    rationale: `Deferring 24h applies ${Math.round(decay * 100)}% horizon decay (${candidate.timeHorizon}), shifting EV by ${round4(deferEv - actNowEv)} and regret by ${round6(deferRegret - actNowRegret)}.`,
  });

  // 3. Delegate
  const canDelegate =
    ctx.delegationAvailable && (candidate.delegable || candidate.stakeholders.length > 0);
  const contradictionFriction = candidate.actionKind === "resolve_contradiction" ? 10 : 0;
  let delegateUpside: number;
  let delegateDownside: number;
  let delegateRegret: number;
  let delegateConf: number;

  if (canDelegate) {
    delegateUpside = round4(grossGain * (1 - ctx.delegationOverhead * 0.42));
    delegateDownside = round4(
      effortBase * (0.3 + ctx.delegationOverhead * 0.45) +
        (1 - candidate.confidence) * 9 * ctx.riskAversion +
        contradictionFriction,
    );
    delegateRegret = round6(
      clamp(candidate.regretRisk * (0.3 + ctx.delegationOverhead * 0.45), 0.05, 0.95),
    );
    delegateConf = round6(
      clamp(candidate.confidence * (1 - ctx.delegationOverhead * 0.2), 0.05, 0.95),
    );
  } else {
    delegateUpside = round4(grossGain * 0.45);
    delegateDownside = round4(effortBase + 30 * ctx.riskAversion + contradictionFriction);
    delegateRegret = round6(clamp(candidate.regretRisk * 0.85 + 0.12, 0.2, 0.98));
    delegateConf = round6(clamp(candidate.confidence * 0.65, 0.05, 0.95));
  }
  const delegateEv = round4(
    delegateUpside - delegateDownside - delegateRegret * 12 * ctx.riskAversion,
  );

  const delegate: CounterfactualOption = Object.freeze({
    action: "delegate",
    label: COUNTERFACTUAL_LABELS.delegate,
    advisoryOnly: true as const,
    executionPermit: false as const,
    feasible: canDelegate,
    expectedValue: delegateEv,
    upside: delegateUpside,
    downside: delegateDownside,
    regretRisk: delegateRegret,
    confidence: delegateConf,
    expectedValueDelta: round4(delegateEv - actNowEv),
    upsideDelta: round4(delegateUpside - actNowUpside),
    downsideDelta: round4(delegateDownside - actNowDownside),
    regretDelta: round6(delegateRegret - actNowRegret),
    rationale: canDelegate
      ? `Delegating saves operator effort with ${Math.round(ctx.delegationOverhead * 100)}% handoff overhead across ${candidate.stakeholders.length} stakeholder(s) (EV delta ${round4(delegateEv - actNowEv)}).`
      : `Delegation unavailable (${!ctx.delegationAvailable ? "delegation disabled in context" : "no eligible stakeholders on candidate"}); marked infeasible.`,
  });

  // 4. Drop
  const dropUpside = round4(effortBase * congestionFactor);
  const dropDownside = round4(
    grossGain * (0.55 + 0.45 * candidate.regretRisk) * ctx.riskAversion,
  );
  const dropRegret = round6(clamp(Math.max(candidate.regretRisk, 0.1), 0.05, 0.99));
  const dropEv = round4(dropUpside - dropDownside - dropRegret * 18 * ctx.riskAversion);
  const dropConf = round6(clamp(0.5 + 0.4 * candidate.confidence, 0.05, 0.95));

  const drop: CounterfactualOption = Object.freeze({
    action: "drop",
    label: COUNTERFACTUAL_LABELS.drop,
    advisoryOnly: true as const,
    executionPermit: false as const,
    feasible: true,
    expectedValue: dropEv,
    upside: dropUpside,
    downside: dropDownside,
    regretRisk: dropRegret,
    confidence: dropConf,
    expectedValueDelta: round4(dropEv - actNowEv),
    upsideDelta: round4(dropUpside - actNowUpside),
    downsideDelta: round4(dropDownside - actNowDownside),
    regretDelta: round6(dropRegret - actNowRegret),
    rationale: `Dropping recovers ${dropUpside} effort bandwidth but incurs ${dropDownside} omission downside with unmitigated regret ${dropRegret} (regret delta +${round6(dropRegret - actNowRegret)}).`,
  });

  const byAction: Readonly<Record<CounterfactualAction, CounterfactualOption>> = Object.freeze({
    act_now: actNow,
    defer_24h: defer24h,
    delegate,
    drop,
  });

  const sortedOptions = Object.freeze(
    [actNow, defer24h, delegate, drop].sort((a, b) => {
      if (a.feasible !== b.feasible) return a.feasible ? -1 : 1;
      if (b.expectedValue !== a.expectedValue) return b.expectedValue - a.expectedValue;
      return COUNTERFACTUAL_TIE_ORDER[a.action] - COUNTERFACTUAL_TIE_ORDER[b.action];
    }),
  );

  const feasibleOptions = sortedOptions.filter((opt) => opt.feasible);
  const best = feasibleOptions[0] ?? actNow;
  const runnerUp = feasibleOptions[1];
  const decisionMargin =
    runnerUp !== undefined ? round4(best.expectedValue - runnerUp.expectedValue) : 0;

  const rationale =
    runnerUp !== undefined
      ? `Advisory recommendation "${best.action}" (EV=${best.expectedValue}) leads runner-up "${runnerUp.action}" (EV=${runnerUp.expectedValue}) by +${decisionMargin} EV (regret=${best.regretRisk} vs ${runnerUp.regretRisk}).`
      : `Advisory recommendation "${best.action}" (EV=${best.expectedValue}, regret=${best.regretRisk}).`;

  return Object.freeze({
    candidateId: candidate.id,
    advisoryOnly: true as const,
    executionPermit: false as const,
    candidate,
    baselineAction: "act_now" as const,
    recommendedAction: best.action,
    recommendedOption: best,
    options: sortedOptions,
    byAction,
    decisionMargin,
    rationale,
  });
}

/**
 * Simulate "act now" vs "defer 24h" vs "delegate" vs "drop" counterfactuals for every candidate
 * action with explicit upside, downside, regret, and EV deltas relative to `act_now`.
 */
export function simulateCounterfactuals(
  candidates: readonly PredictedAction[] | PredictiveActionReport,
  context?: CounterfactualContext,
): CounterfactualSimulationReport {
  const isReport = isPredictiveActionReport(candidates);
  const actionList = isReport ? candidates.actions : candidates;
  const defaultEvaluatedAt = isReport ? candidates.evaluatedAt : DETERMINISTIC_EPOCH_FALLBACK;
  const resolvedContext = resolveCounterfactualContext(context, defaultEvaluatedAt);

  const simulations = actionList.map((candidate, index) =>
    simulateCandidateCounterfactuals(candidate, index, resolvedContext),
  );

  const counts: Record<CounterfactualAction, number> = {
    act_now: 0,
    defer_24h: 0,
    delegate: 0,
    drop: 0,
  };
  let marginSum = 0;
  let highRegretCount = 0;

  for (const sim of simulations) {
    counts[sim.recommendedAction] += 1;
    marginSum += sim.decisionMargin;
    if (sim.candidate.regretRisk >= 0.7) {
      highRegretCount += 1;
    }
  }

  return Object.freeze({
    schema: COUNTERFACTUAL_SIMULATION_SCHEMA,
    advisoryOnly: true as const,
    executionPermit: false as const,
    evaluatedAt: resolvedContext.evaluatedAt,
    context: resolvedContext,
    simulations: Object.freeze(simulations),
    summary: Object.freeze({
      totalCandidates: simulations.length,
      recommendedCounts: Object.freeze(counts),
      averageDecisionMargin:
        simulations.length > 0 ? round4(marginSum / simulations.length) : 0,
      highRegretCount,
    }),
  });
}

export {
  COUNTERFACTUAL_ACTIONS,
  COUNTERFACTUAL_SIMULATION_SCHEMA,
  PREDICTIVE_ACTIONS_SCHEMA,
  PredictionCalibrationLedger,
  adviseCounterfactuals,
  applyPredictionCalibrationSchema,
  createCogentCliAdvisor,
  createPredictionCalibrationLedger,
  defaultLocalAdvisor,
  enforceAdvisoryGuard,
};

export type {
  ActionCitations,
  ActionKind,
  ActionScoringFactors,
  ActionSourceKind,
  ActualPredictionOutcome,
  AdvisorBatchResult,
  AdvisorMode,
  AdvisorOptionScore,
  AdvisorRecommendation,
  AdvisorRequest,
  CalibrationReliabilityBin,
  CalibrationScorecardOptions,
  CategoryCalibrationSummary,
  CogentCliAdvisorOptions,
  CogentDecisionAdvisor,
  CounterfactualAction,
  CounterfactualContext,
  CounterfactualOption,
  CounterfactualSimulation,
  CounterfactualSimulationReport,
  CounterfactualSimulationSummary,
  ListPredictionsFilter,
  PredictNextActionsOptions,
  PredictedAction,
  PredictionCalibrationLedgerOptions,
  PredictionCalibrationProvider,
  PredictionCalibrationScorecard,
  PredictionLedgerEntry,
  PredictionResolutionDetails,
  PredictiveActionCalibrationSummary,
  PredictiveActionReport,
  ProbabilityCalibrationResult,
  RecordPredictionInput,
  ResolvedCounterfactualContext,
  TimeHorizon,
} from "./types";
