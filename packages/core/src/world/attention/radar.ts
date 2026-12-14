import { createHash } from "node:crypto";
import { resolvePrincipal, toolAllowed } from "../../agents";
import { compareRfc3339 } from "../../agents/time";
import type { PersonCard } from "../../contracts/person-card";
import {
  SITUATION_CARD_V2_SCHEMA,
  type CommitmentEntry,
  type CommitmentStatus,
  type DecisionEntry,
  type SituationCardV2,
} from "../../contracts/situation-card-v2";
import type {
  EvidenceRef,
  Perspective,
  Relation,
  ViewGap,
  WorldWireRef,
} from "../../contracts/world-card-kit";
import { exactCommitmentDue } from "../../contracts/world-vocab/commitment";
import { activeWorldRegistry } from "../../contracts/world-vocabulary";
import { packetTokens } from "../../serving/packet-tokenizer";
import { createRedactor, oneLine, type Redactor } from "../../serving/redact";
import { ServeError, type ServeContext } from "../../serving/types";
import { canonicalJson } from "../../util/hash";
import { issuedOpaqueFields } from "../../util/issued-opaque";
import { canonicalizeRfc3339Utc } from "../../util/time";
import { sourceCoverage } from "../coverage";
import {
  mergeWorldDependencies,
  worldDependencies,
  type WorldDependencies,
} from "../dependencies";
import { validOverlap } from "../enrich/conflict";
import {
  activeExtractionProfile,
  type ExtractionProfileName,
} from "../extraction-profile";
import type { WorldFrame, WorldValidQuery } from "../ops/types";
import { populationEnabled } from "../pipeline/assemble";
import { foldLabel } from "../pipeline/collect";
import { newReadFrame } from "../pipeline/frame";
import { readWorldCard, readWorldMatches } from "../pipeline/read";
import {
  resolveWorldObject,
  worldNamespace,
  type WorldNamespace,
} from "../references";
import { queryTerms } from "../slice/relevance";

export const PROACTIVE_RADAR_SCHEMA = "kizuki.proactive-radar/v1" as const;
export const RADAR_DEFAULT_SCAN_LIMIT = 32;
export const RADAR_DEFAULT_BUDGET_TOKENS = 4096;
export const RADAR_DEFAULT_DUE_SOON_DAYS = 3;
export const RADAR_DEFAULT_STALE_DAYS = 7;

const DAY_MS = 86_400_000;

export type OpenLoopKind =
  | "overdue_commitment"
  | "unverified_completion"
  | "due_soon_commitment"
  | "unfollowed_commitment";

export type OpenLoopUrgency = "high" | "medium" | "low";

export type OpenLoopDueState =
  | "exact_overdue"
  | "exact_due_soon"
  | "exact_future"
  | "conflicting"
  | "missing"
  | "uncertain";

export interface OpenLoopParty {
  readonly ref: WorldWireRef<"object">;
  readonly label: string | null;
}

export interface OpenLoopItem {
  readonly id: string;
  readonly kind: OpenLoopKind;
  readonly origin: "structured_commitment" | "stated_commitment";
  readonly urgency: OpenLoopUrgency;
  readonly situationRef: WorldWireRef<"object">;
  readonly situationLabel: string;
  readonly commitmentRef: WorldWireRef<"object">;
  readonly label: string;
  readonly status: CommitmentStatus | "stated";
  readonly overdue: boolean | "unknown";
  readonly dueState: OpenLoopDueState;
  readonly dueValues: readonly string[];
  readonly daysUntilDue: number | null;
  readonly stale: boolean;
  readonly hasExplicitObjective: boolean;
  readonly debtors: readonly OpenLoopParty[];
  readonly creditors: readonly OpenLoopParty[];
  readonly deliverables: readonly string[];
  readonly claims: readonly WorldWireRef<"claim">[];
  readonly provenance: readonly EvidenceRef[];
}

export type ContradictionKind =
  | "decision_status_conflict"
  | "decision_dependency_conflict"
  | "commitment_status_conflict"
  | "commitment_due_conflict"
  | "situation_claim_conflict";

export type ContradictionSeverity = "high" | "medium";

export interface ContradictionItem {
  readonly id: string;
  readonly kind: ContradictionKind;
  readonly severity: ContradictionSeverity;
  readonly situationRef: WorldWireRef<"object">;
  readonly situationLabel: string;
  readonly subjectRef: WorldWireRef<"object">;
  readonly subjectLabel: string;
  readonly summary: string;
  readonly conflictingValues: readonly string[];
  readonly claims: readonly WorldWireRef<"claim">[];
  readonly provenance: readonly EvidenceRef[];
}

export interface BriefClaimSnippet {
  readonly text: string;
  readonly mode: Perspective["mode"];
  readonly polarity: "positive" | "negative";
  readonly conflicted: boolean;
  readonly claim: WorldWireRef<"claim">;
}

export interface BriefCommitmentSnippet {
  readonly ref: WorldWireRef<"object">;
  readonly label: string;
  readonly status: CommitmentStatus;
  readonly overdue: boolean | "unknown";
  readonly dueValues: readonly string[];
  readonly debtors: readonly OpenLoopParty[];
  readonly creditors: readonly OpenLoopParty[];
  readonly claims: readonly WorldWireRef<"claim">[];
}

export interface BriefDecisionSnippet {
  readonly ref: WorldWireRef<"object">;
  readonly label: string;
  readonly status: "open" | "decided" | "reversed";
  readonly conflicted: boolean;
  readonly claim: WorldWireRef<"claim">;
}

export interface SituationBrief {
  readonly situationRef: WorldWireRef<"object">;
  readonly label: string;
  readonly objective: BriefClaimSnippet | null;
  readonly blocker: BriefClaimSnippet | null;
  readonly recentChange: BriefClaimSnippet | null;
  readonly participants: readonly OpenLoopParty[];
  readonly openCommitments: readonly BriefCommitmentSnippet[];
  readonly activeDecisions: readonly BriefDecisionSnippet[];
  readonly openLoopCount: number;
  readonly contradictionCount: number;
  readonly uncertaintyCount: number;
  readonly provenance: readonly EvidenceRef[];
  readonly coverage: {
    readonly status: "complete_for_query" | "partial";
    readonly gaps: readonly ViewGap[];
  };
}

export interface RelationshipEdgeSnippet {
  readonly targetRef: WorldWireRef<"object">;
  readonly targetLabel: string | null;
  readonly predicate: string;
  readonly mode: Perspective["mode"];
  readonly polarity: "positive" | "negative";
  readonly claim: WorldWireRef<"claim">;
}

export interface RelationshipCommitmentSnippet {
  readonly role: "debtor" | "creditor";
  readonly situationRef: WorldWireRef<"object">;
  readonly situationLabel: string;
  readonly commitmentRef: WorldWireRef<"object">;
  readonly label: string;
  readonly status: CommitmentStatus;
  readonly overdue: boolean | "unknown";
  readonly dueValues: readonly string[];
  readonly claims: readonly WorldWireRef<"claim">[];
}

export interface RelationshipSituationLink {
  readonly situationRef: WorldWireRef<"object">;
  readonly label: string;
  readonly hasBlocker: boolean;
  readonly openLoopCount: number;
}

export interface RelationshipPerspectiveSummary {
  readonly holder: WorldWireRef<"object"> | null;
  readonly speaker: WorldWireRef<"object"> | null;
  readonly mode: Perspective["mode"];
  readonly claimCount: number;
}

export interface RelationshipBrief {
  readonly personRef: WorldWireRef<"object">;
  readonly label: string;
  readonly roles: readonly BriefClaimSnippet[];
  readonly relationships: readonly RelationshipEdgeSnippet[];
  readonly activeCommitments: readonly RelationshipCommitmentSnippet[];
  readonly sharedSituations: readonly RelationshipSituationLink[];
  readonly perspectives: readonly RelationshipPerspectiveSummary[];
  /** Separate statements never establish an invented agreement. */
  readonly agreedDeadline: null;
  readonly openLoopCount: number;
  readonly provenance: readonly EvidenceRef[];
  readonly coverage: {
    readonly status: "complete_for_query" | "partial";
    readonly gaps: readonly ViewGap[];
  };
}

export interface ProactiveRadarOptions {
  readonly now?: string;
  readonly query?: string;
  readonly situationRefs?: readonly WorldWireRef<"object">[];
  readonly personRefs?: readonly WorldWireRef<"object">[];
  readonly budgetTokens?: number;
  readonly scanLimit?: number;
  readonly dueSoonDays?: number;
  readonly staleAfterDays?: number;
  readonly includeScheduledFuture?: boolean;
}

export interface ProactiveRadarSummary {
  readonly overdueCount: number;
  readonly unverifiedCompletionCount: number;
  readonly dueSoonCount: number;
  readonly unfollowedCount: number;
  readonly contradictionCount: number;
  readonly highSeverityContradictionCount: number;
  readonly situationBriefCount: number;
  readonly relationshipBriefCount: number;
}

export interface ProactiveRadarReport {
  readonly schema: typeof PROACTIVE_RADAR_SCHEMA;
  readonly evaluatedAt: string;
  readonly profile: ExtractionProfileName | "custom";
  readonly openLoops: readonly OpenLoopItem[];
  readonly contradictions: readonly ContradictionItem[];
  readonly situationBriefs: readonly SituationBrief[];
  readonly relationshipBriefs: readonly RelationshipBrief[];
  readonly summary: ProactiveRadarSummary;
  readonly budgetTokens: number;
  readonly tokens: number;
  readonly truncated: boolean;
  readonly dependencies: WorldDependencies;
  readonly coverage: {
    readonly status: "complete_for_query" | "partial";
    readonly gaps: readonly ViewGap[];
  };
}

const LOOP_KIND_ORDER: Readonly<Record<OpenLoopKind, number>> = Object.freeze({
  overdue_commitment: 0,
  unverified_completion: 1,
  due_soon_commitment: 2,
  unfollowed_commitment: 3,
});

const URGENCY_ORDER: Readonly<Record<OpenLoopUrgency, number>> = Object.freeze({
  high: 0,
  medium: 1,
  low: 2,
});

const CONTRADICTION_SEVERITY_ORDER: Readonly<Record<ContradictionSeverity, number>> = Object.freeze({
  high: 0,
  medium: 1,
});

const CONTRADICTION_KIND_ORDER: Readonly<Record<ContradictionKind, number>> = Object.freeze({
  decision_status_conflict: 0,
  decision_dependency_conflict: 1,
  situation_claim_conflict: 2,
  commitment_status_conflict: 3,
  commitment_due_conflict: 4,
});

function cleanText(redactor: Redactor, value: string): string {
  return redactor.text(oneLine(redactor.text(value)));
}

function normalizeScanLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return RADAR_DEFAULT_SCAN_LIMIT;
  return Math.max(1, Math.min(RADAR_DEFAULT_SCAN_LIMIT, Math.floor(value)));
}

function normalizeBudgetTokens(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return RADAR_DEFAULT_BUDGET_TOKENS;
  return Math.max(1, Math.floor(value));
}

function normalizeNonNegativeDays(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, value);
}

/**
 * Re-resolve the live principal, enforce `world_view` grant, bind the live
 * authorization namespace, and allocate a call-local redactor so scanning
 * never leaks stale authority or inflates a shared `ctx.redactor.counts`.
 */
function authorizeRadarFrame(frame: WorldFrame): {
  readonly ctx: ServeContext;
  readonly ns: WorldNamespace;
  readonly redactor: Redactor;
} {
  const live = resolvePrincipal(frame.ctx.db, frame.ctx.principal);
  if (live === null) {
    throw new ServeError("unknown_agent", "unknown agent");
  }
  if (!toolAllowed(live.grant, "world_view")) {
    throw new ServeError("tool_not_granted", "tool not granted");
  }
  const { redactor: _sharedRedactor, ...restCtx } = frame.ctx;
  const ctx: ServeContext = {
    ...restCtx,
    principal: live,
    sourcePurpose: frame.ctx.sourcePurpose ?? "recall",
  };
  const ns = worldNamespace(ctx.db, live);
  const redactor = createRedactor(live, ctx.servingSecrets);
  return { ctx, ns, redactor };
}

function relationEvidence(relation: Relation): EvidenceRef[] {
  const seen = new Map<string, EvidenceRef>();
  for (const ref of [...relation.perspective.evidence, ...relation.assessments.flatMap((a) => a.evidence)]) {
    seen.set(canonicalJson(ref), ref);
  }
  return [...seen.values()].sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b)));
}

function mergeEvidence(...groups: readonly (readonly EvidenceRef[])[]): EvidenceRef[] {
  const seen = new Map<string, EvidenceRef>();
  for (const group of groups) {
    for (const ref of group) seen.set(canonicalJson(ref), ref);
  }
  return [...seen.values()].sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b)));
}

function mergeClaims(...groups: readonly (readonly WorldWireRef<"claim">[])[]): WorldWireRef<"claim">[] {
  const seen = new Map<string, WorldWireRef<"claim">>();
  for (const group of groups) {
    for (const ref of group) seen.set(ref.token, ref);
  }
  return [...seen.values()].sort((a, b) => a.token.localeCompare(b.token));
}

function visibleMeaning(row: Relation) {
  return {
    subject: row.subject,
    predicate: row.predicate,
    object: row.object,
    perspective: {
      holder: row.perspective.holder,
      speaker: row.perspective.speaker,
      addressee: row.perspective.addressee,
      mode: row.perspective.mode,
      interpretation: row.perspective.interpretation,
    },
    polarity: row.polarity,
    valid: row.valid,
  };
}

function radarKey(
  namespaceId: string,
  category: string,
  situationToken: string,
  subjectToken: string,
  grounds: readonly Relation[],
  detail?: Record<string, unknown>,
): string {
  const basis = grounds
    .map(visibleMeaning)
    .sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b)));
  return createHash("sha256")
    .update(
      canonicalJson({
        namespace: namespaceId,
        category,
        situation: situationToken,
        subject: subjectToken,
        basis,
        ...(detail === undefined ? {} : { detail }),
      }),
    )
    .digest("base64url");
}

function firstCardLabel(
  labels: readonly { readonly text: string }[],
  redactor: Redactor,
  fallback: string,
): string {
  const text = labels[0]?.text;
  return text === undefined ? fallback : cleanText(redactor, text) || fallback;
}

function relationValueText(relation: Relation, redactor: Redactor): string {
  if (relation.object.kind === "literal") return cleanText(redactor, relation.object.value);
  if (relation.object.kind === "vocabulary") return cleanText(redactor, relation.object.id);
  return relation.object.ref.token;
}

function relationSnippet(
  relation: Relation,
  redactor: Redactor,
): { readonly snippet: BriefClaimSnippet; readonly provenance: readonly EvidenceRef[] } | null {
  const provenance = relationEvidence(relation);
  if (provenance.length === 0) return null;
  return {
    snippet: {
      text: relationValueText(relation, redactor),
      mode: relation.perspective.mode,
      polarity: relation.polarity,
      conflicted: relation.conflict === "present",
      claim: relation.claim,
    },
    provenance,
  };
}

function resolveEvaluatedAt(valid: WorldValidQuery, nowOption?: string): { readonly at: string; readonly deadlineReady: boolean } {
  if (nowOption !== undefined) {
    const normalized = canonicalizeRfc3339Utc(nowOption);
    if (normalized === null) throw new RangeError("radar `now` must be an RFC 3339 timestamp");
    return { at: normalized, deadlineReady: true };
  }
  if (valid.kind === "at") {
    const normalized = canonicalizeRfc3339Utc(valid.at);
    if (normalized === null) throw new RangeError("valid.at must be an RFC 3339 timestamp");
    return { at: normalized, deadlineReady: true };
  }
  const current = new Date().toISOString();
  return { at: current, deadlineReady: valid.kind === "all" };
}

interface DueEvaluation {
  readonly overdue: boolean | "unknown";
  readonly dueState: OpenLoopDueState;
  readonly dueValues: readonly string[];
  readonly daysUntilDue: number | null;
  readonly conflictingDueValues: readonly string[];
}

function evaluateCommitmentDue(
  entry: CommitmentEntry,
  card: SituationCardV2,
  sourceComplete: boolean,
  evaluatedAt: string,
  deadlineReady: boolean,
  dueSoonDays: number,
  redactor: Redactor,
): DueEvaluation {
  if (entry.due.length === 0) {
    return { overdue: "unknown", dueState: "missing", dueValues: [], daysUntilDue: null, conflictingDueValues: [] };
  }
  const allQualified = entry.due.every(
    (rel) => rel.polarity === "positive" && ["asserted", "reported", "quoted"].includes(rel.perspective.mode),
  );
  const exactValues = entry.due.map((rel) =>
    rel.object.kind === "literal" && exactCommitmentDue(rel.object.value) ? rel.object.value : null,
  );
  const rawDisplayValues = [
    ...new Set(
      entry.due
        .map((rel) => (rel.object.kind === "literal" ? cleanText(redactor, rel.object.value) : null))
        .filter((v): v is string => v !== null && v.length > 0),
    ),
  ].sort();

  const exactQualified = entry.due
    .filter(
      (rel) =>
        rel.polarity === "positive" &&
        ["asserted", "reported", "quoted"].includes(rel.perspective.mode) &&
        rel.object.kind === "literal" &&
        exactCommitmentDue(rel.object.value),
    )
    .map((rel) => (rel.object.kind === "literal" ? rel.object.value : ""));
  const normalizedExact = new Map<string, string>();
  for (const val of exactQualified) {
    const norm = val.length === 10 ? val : canonicalizeRfc3339Utc(val)!;
    if (!normalizedExact.has(norm)) normalizedExact.set(norm, cleanText(redactor, val));
  }

  if (normalizedExact.size > 1) {
    const conflicting = [...normalizedExact.values()].sort();
    return {
      overdue: "unknown",
      dueState: "conflicting",
      dueValues: conflicting,
      daysUntilDue: null,
      conflictingDueValues: conflicting,
    };
  }

  if (!allQualified || exactValues.some((v) => v === null)) {
    return {
      overdue: "unknown",
      dueState: "uncertain",
      dueValues: rawDisplayValues,
      daysUntilDue: null,
      conflictingDueValues: [],
    };
  }

  const value = exactValues[0]!;
  const cleanValue = cleanText(redactor, value);
  // Optional summary consolidation (`summaryEnricher`) does not make deadlines
  // incomplete, but any `sourceCoverage` gap — including `pending_consolidation`
  // extraction backlog — does.
  const complete =
    sourceComplete &&
    card.coverage.gaps.every((gap) => gap === "pending_consolidation");
  if (!complete || !deadlineReady) {
    return {
      overdue: "unknown",
      dueState: "uncertain",
      dueValues: [cleanValue],
      daysUntilDue: null,
      conflictingDueValues: [],
    };
  }

  let isOverdue: boolean;
  let daysUntilDue: number;
  if (value.length === 10) {
    const nowDate = evaluatedAt.slice(0, 10);
    isOverdue = nowDate > value;
    daysUntilDue = Math.round(
      (Date.parse(`${value}T00:00:00.000Z`) - Date.parse(`${nowDate}T00:00:00.000Z`)) / DAY_MS,
    );
  } else {
    isOverdue = compareRfc3339(evaluatedAt, "now", value, "due") > 0;
    const rawDays = (Date.parse(value) - Date.parse(evaluatedAt)) / DAY_MS;
    daysUntilDue = Math.round(rawDays * 100) / 100;
  }

  if (isOverdue) {
    return {
      overdue: true,
      dueState: "exact_overdue",
      dueValues: [cleanValue],
      daysUntilDue,
      conflictingDueValues: [],
    };
  }
  if (daysUntilDue <= dueSoonDays) {
    return {
      overdue: false,
      dueState: "exact_due_soon",
      dueValues: [cleanValue],
      daysUntilDue,
      conflictingDueValues: [],
    };
  }
  return {
    overdue: false,
    dueState: "exact_future",
    dueValues: [cleanValue],
    daysUntilDue,
    conflictingDueValues: [],
  };
}

function relationsStale(relations: readonly Relation[], evaluatedAtMs: number, staleAfterDays: number): boolean {
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const rel of relations) {
    if (rel.valid.kind !== "known") continue;
    const parsed = Date.parse(rel.valid.from);
    if (Number.isFinite(parsed) && parsed > latestMs) latestMs = parsed;
  }
  if (!Number.isFinite(latestMs) || !Number.isFinite(evaluatedAtMs)) return false;
  return (evaluatedAtMs - latestMs) / DAY_MS >= staleAfterDays;
}

function relationsConflictPair(a: Relation, b: Relation): boolean {
  if (a.claim.token === b.claim.token) return false;
  if (a.conflict === "present" || b.conflict === "present") {
    const overlap = validOverlap(a.valid, b.valid);
    if (overlap !== false) return true;
  }
  const sameObject = canonicalJson(a.object) === canonicalJson(b.object);
  const negatesSame = a.polarity !== b.polarity && sameObject;
  const competingValues = a.polarity === "positive" && b.polarity === "positive" && !sameObject;
  if (!negatesSame && !competingValues) return false;
  return validOverlap(a.valid, b.valid) !== false;
}

function hasConflictingPair(relations: readonly Relation[]): boolean {
  for (let i = 0; i < relations.length; i++) {
    for (let j = i + 1; j < relations.length; j++) {
      if (relationsConflictPair(relations[i]!, relations[j]!)) return true;
    }
  }
  return false;
}

function formatStatusLabel(rel: Relation, prefix: string, redactor: Redactor): string {
  const base =
    rel.object.kind === "vocabulary" && rel.object.id.startsWith(prefix)
      ? rel.object.id.slice(prefix.length)
      : relationValueText(rel, redactor);
  const qualifiers: string[] = [];
  if (rel.polarity === "negative") qualifiers.push("negated");
  if (rel.perspective.mode !== "asserted") qualifiers.push(rel.perspective.mode);
  return cleanText(redactor, qualifiers.length === 0 ? base : `${base} (${qualifiers.join(", ")})`);
}

function selectCurrentDecisionEntry(entries: readonly DecisionEntry[]): DecisionEntry {
  const sorted = [...entries].sort((a, b) => {
    const aOpenEnded = a.statement.valid.kind === "known" && a.statement.valid.until === null ? 0 : 1;
    const bOpenEnded = b.statement.valid.kind === "known" && b.statement.valid.until === null ? 0 : 1;
    if (aOpenEnded !== bOpenEnded) return aOpenEnded - bOpenEnded;
    const aFrom = a.statement.valid.kind === "known" ? a.statement.valid.from : "";
    const bFrom = b.statement.valid.kind === "known" ? b.statement.valid.from : "";
    if (aFrom !== bFrom) return bFrom.localeCompare(aFrom);
    return a.statement.claim.token.localeCompare(b.statement.claim.token);
  });
  return sorted[0]!;
}

function lexicalScore(text: string, terms: readonly string[]): number {
  if (terms.length === 0) return 0;
  const folded = new Set(foldLabel(text).match(/[\p{L}\p{N}_]+/gu) ?? []);
  let hits = 0;
  for (const term of terms) if (folded.has(term)) hits += 1;
  return hits;
}

interface PersonLabelLookup {
  labelOf(ref: WorldWireRef<"object">): string | null;
}

interface AnalyzedSituation {
  readonly brief: SituationBrief;
  readonly openLoops: readonly OpenLoopItem[];
  readonly contradictions: readonly ContradictionItem[];
  readonly personCommitments: readonly {
    readonly personToken: string;
    readonly item: RelationshipCommitmentSnippet;
    readonly provenance: readonly EvidenceRef[];
    readonly isOpenLoop: boolean;
  }[];
  readonly personSituationTokens: readonly string[];
  readonly cardGaps: readonly ViewGap[];
}

function analyzeSituationCard(
  namespaceId: string,
  card: SituationCardV2,
  sourceComplete: boolean,
  evaluatedAt: string,
  deadlineReady: boolean,
  dueSoonDays: number,
  staleAfterDays: number,
  includeScheduledFuture: boolean,
  redactor: Redactor,
  people: PersonLabelLookup,
): AnalyzedSituation {
  const situationRef = card.situation.ref;
  const situationLabel = firstCardLabel(card.situation.labels, redactor, situationRef.token);
  const hasExplicitObjective =
    card.objective !== null &&
    card.objective.polarity === "positive" &&
    card.objective.perspective.mode === "asserted";
  const evaluatedAtMs = Date.parse(evaluatedAt);

  const openLoops: OpenLoopItem[] = [];
  const contradictions: ContradictionItem[] = [];
  const openCommitments: BriefCommitmentSnippet[] = [];
  const personCommitments: {
    readonly personToken: string;
    readonly item: RelationshipCommitmentSnippet;
    readonly provenance: readonly EvidenceRef[];
    readonly isOpenLoop: boolean;
  }[] = [];
  const personSituationTokens = new Set<string>();
  const briefEvidence: EvidenceRef[][] = [];

  for (const ref of card.participants) personSituationTokens.add(ref.token);

  const resolveParties = (rels: readonly Relation[]): OpenLoopParty[] => {
    const byToken = new Map<string, OpenLoopParty>();
    for (const rel of rels) {
      if (rel.object.kind !== "node") continue;
      const ref = rel.object.ref;
      if (!byToken.has(ref.token)) {
        byToken.set(ref.token, { ref, label: people.labelOf(ref) });
      }
      personSituationTokens.add(ref.token);
    }
    return [...byToken.values()].sort((a, b) =>
      (a.label ?? "").localeCompare(b.label ?? "") || a.ref.token.localeCompare(b.ref.token),
    );
  };

  // 1. Structured v2 commitments -> open loops, commitment contradictions, brief snippets, person links.
  for (const entry of card.commitments) {
    const statusUncertainty = card.uncertainty.filter(
      (r) => r.predicate === "commitment.status" && r.subject.token === entry.commitment.token,
    );
    const primaryRelations: Relation[] = [
      ...(entry.label === null ? [] : [entry.label]),
      ...entry.due,
      ...entry.deliverable,
      ...statusUncertainty,
    ];
    const commitmentRelations: Relation[] = [
      ...primaryRelations,
      ...entry.debtor,
      ...entry.creditor,
    ];
    const primaryProvenance = mergeEvidence(...primaryRelations.map(relationEvidence));
    const provenance =
      primaryProvenance.length > 0
        ? primaryProvenance
        : mergeEvidence(...commitmentRelations.map(relationEvidence));
    const label =
      entry.label !== null && entry.label.object.kind === "literal"
        ? cleanText(redactor, entry.label.object.value) || entry.commitment.token
        : entry.commitment.token;
    const dueEval = evaluateCommitmentDue(
      entry,
      card,
      sourceComplete,
      evaluatedAt,
      deadlineReady,
      dueSoonDays,
      redactor,
    );
    const debtors = resolveParties(entry.debtor);
    const creditors = resolveParties(entry.creditor);
    const deliverables = [
      ...new Set(
        entry.deliverable.map((rel) => relationValueText(rel, redactor)).filter((v) => v.length > 0),
      ),
    ].sort();
    const claims = mergeClaims(
      entry.statusBasis,
      commitmentRelations.map((r) => r.claim),
    );

    // Check overlapping commitment.status contradiction (non-overlapping history stays quiet).
    if (statusUncertainty.length >= 2 && hasConflictingPair(statusUncertainty)) {
      const statusProv = mergeEvidence(
        ...statusUncertainty.map(relationEvidence),
        ...(entry.label === null ? [] : [relationEvidence(entry.label)]),
      );
      if (statusProv.length > 0) {
        const values = [
          ...new Set(statusUncertainty.map((rel) => formatStatusLabel(rel, "commitment/", redactor))),
        ].sort();
        const id = radarKey(
          namespaceId,
          "commitment_status_conflict",
          situationRef.token,
          entry.commitment.token,
          statusUncertainty,
          { values },
        );
        contradictions.push(
          issuedOpaqueFields(
            {
              id,
              kind: "commitment_status_conflict",
              severity: "medium",
              situationRef,
              situationLabel,
              subjectRef: entry.commitment,
              subjectLabel: label,
              summary: cleanText(
                redactor,
                `Commitment "${label}" has conflicting status assertions: ${values.join(" vs ")}`,
              ),
              conflictingValues: values,
              claims: mergeClaims(statusUncertainty.map((r) => r.claim)),
              provenance: statusProv,
            },
            ["id"],
          ),
        );
        briefEvidence.push(statusProv);
      }
    }

    const isActive = entry.status === "open" || entry.status === "claimed_done";
    if (!isActive) continue;

    // Check conflicting commitment due dates on active commitments.
    if (dueEval.dueState === "conflicting" && dueEval.conflictingDueValues.length > 1) {
      const dueProv = mergeEvidence(
        ...entry.due.map(relationEvidence),
        ...(entry.label === null ? [] : [relationEvidence(entry.label)]),
      );
      if (dueProv.length > 0) {
        const id = radarKey(
          namespaceId,
          "commitment_due_conflict",
          situationRef.token,
          entry.commitment.token,
          entry.due,
          { dueValues: dueEval.conflictingDueValues },
        );
        contradictions.push(
          issuedOpaqueFields(
            {
              id,
              kind: "commitment_due_conflict",
              severity: "medium",
              situationRef,
              situationLabel,
              subjectRef: entry.commitment,
              subjectLabel: label,
              summary: cleanText(
                redactor,
                `Commitment "${label}" has conflicting due dates: ${dueEval.conflictingDueValues.join(" vs ")}`,
              ),
              conflictingValues: dueEval.conflictingDueValues,
              claims: mergeClaims(entry.due.map((r) => r.claim)),
              provenance: dueProv,
            },
            ["id"],
          ),
        );
        briefEvidence.push(dueProv);
      }
    }

    // Strict provenance gate: never surface an ungrounded commitment without EvidenceRef[].
    if (provenance.length === 0) continue;
    briefEvidence.push(provenance);

    openCommitments.push({
      ref: entry.commitment,
      label,
      status: entry.status,
      overdue: dueEval.overdue,
      dueValues: dueEval.dueValues,
      debtors,
      creditors,
      claims,
    });

    const stale = relationsStale(commitmentRelations, evaluatedAtMs, staleAfterDays);
    let loopKind: OpenLoopKind | null = null;
    let urgency: OpenLoopUrgency = "low";
    if (dueEval.overdue === true) {
      loopKind = "overdue_commitment";
      urgency = "high";
    } else if (entry.status === "claimed_done") {
      loopKind = "unverified_completion";
      urgency = "medium";
    } else if (dueEval.dueState === "exact_due_soon") {
      loopKind = "due_soon_commitment";
      urgency = "medium";
    } else if (dueEval.dueState !== "exact_future" || includeScheduledFuture) {
      loopKind = "unfollowed_commitment";
      urgency = stale || dueEval.dueState === "conflicting" ? "medium" : "low";
    }

    for (const party of debtors) {
      personCommitments.push({
        personToken: party.ref.token,
        isOpenLoop: loopKind !== null,
        provenance,
        item: {
          role: "debtor",
          situationRef,
          situationLabel,
          commitmentRef: entry.commitment,
          label,
          status: entry.status,
          overdue: dueEval.overdue,
          dueValues: dueEval.dueValues,
          claims,
        },
      });
    }
    for (const party of creditors) {
      personCommitments.push({
        personToken: party.ref.token,
        isOpenLoop: loopKind !== null,
        provenance,
        item: {
          role: "creditor",
          situationRef,
          situationLabel,
          commitmentRef: entry.commitment,
          label,
          status: entry.status,
          overdue: dueEval.overdue,
          dueValues: dueEval.dueValues,
          claims,
        },
      });
    }

    if (loopKind !== null) {
      const id = radarKey(
        namespaceId,
        loopKind,
        situationRef.token,
        entry.commitment.token,
        commitmentRelations,
        { status: entry.status, dueState: dueEval.dueState },
      );
      openLoops.push(
        issuedOpaqueFields(
          {
            id,
            kind: loopKind,
            origin: "structured_commitment",
            urgency,
            situationRef,
            situationLabel,
            commitmentRef: entry.commitment,
            label,
            status: entry.status,
            overdue: dueEval.overdue,
            dueState: dueEval.dueState,
            dueValues: dueEval.dueValues,
            daysUntilDue: dueEval.daysUntilDue,
            stale,
            hasExplicitObjective,
            debtors,
            creditors,
            deliverables,
            claims,
            provenance,
          },
          ["id"],
        ),
      );
    }
  }

  // 2. Stated v1 literal commitments (`situation.commitment`) remain surfaced as unscheduled open loops.
  for (const stated of card.statedCommitments) {
    if (stated.polarity !== "positive" || stated.perspective.mode !== "asserted") continue;
    const provenance = relationEvidence(stated);
    if (provenance.length === 0) continue;
    const label = relationValueText(stated, redactor);
    const stale = relationsStale([stated], evaluatedAtMs, staleAfterDays);
    const id = radarKey(
      namespaceId,
      "unfollowed_stated_commitment",
      situationRef.token,
      stated.claim.token,
      [stated],
    );
    briefEvidence.push(provenance);
    openLoops.push(
      issuedOpaqueFields(
        {
          id,
          kind: "unfollowed_commitment",
          origin: "stated_commitment",
          urgency: stale ? "medium" : "low",
          situationRef,
          situationLabel,
          commitmentRef: situationRef,
          label,
          status: "stated",
          overdue: "unknown",
          dueState: "missing",
          dueValues: [],
          daysUntilDue: null,
          stale,
          hasExplicitObjective,
          debtors: [],
          creditors: [],
          deliverables: [],
          claims: [stated.claim],
          provenance,
        },
        ["id"],
      ),
    );
  }

  // 3. Decisions: detect overlapping status conflicts, structural dependency conflicts, and brief active decisions.
  const decisionsByToken = new Map<string, { entries: DecisionEntry[]; uncertain: Relation[] }>();
  for (const entry of card.decisions) {
    const bucket = decisionsByToken.get(entry.decision.token) ?? { entries: [], uncertain: [] };
    bucket.entries.push(entry);
    decisionsByToken.set(entry.decision.token, bucket);
  }
  for (const rel of card.uncertainty) {
    if (rel.predicate !== "decision.status") continue;
    const bucket = decisionsByToken.get(rel.subject.token) ?? { entries: [], uncertain: [] };
    bucket.uncertain.push(rel);
    decisionsByToken.set(rel.subject.token, bucket);
  }

  const activeDecisions: BriefDecisionSnippet[] = [];
  const decisionMetaByToken = new Map<
    string,
    {
      readonly ref: WorldWireRef<"object">;
      readonly label: string;
      readonly currentStatus: "open" | "decided" | "reversed";
      readonly conflicted: boolean;
      readonly statements: readonly Relation[];
    }
  >();

  for (const [token, bucket] of decisionsByToken) {
    const byClaim = new Map<string, Relation>();
    for (const entry of bucket.entries) byClaim.set(entry.statement.claim.token, entry.statement);
    for (const rel of bucket.uncertain) byClaim.set(rel.claim.token, rel);
    const allStatements = [...byClaim.values()].sort((a, b) => a.claim.token.localeCompare(b.claim.token));
    const labelRel = bucket.entries.find((e) => e.label !== null)?.label ?? null;
    const decisionRef = bucket.entries[0]?.decision ?? allStatements[0]!.subject;
    const label =
      labelRel !== null && labelRel.object.kind === "literal"
        ? cleanText(redactor, labelRel.object.value) || token
        : token;

    const conflicted = allStatements.length >= 2 && hasConflictingPair(allStatements);
    if (conflicted) {
      const provenance = mergeEvidence(
        ...allStatements.map(relationEvidence),
        ...(labelRel === null ? [] : [relationEvidence(labelRel)]),
      );
      if (provenance.length > 0) {
        const conflictingValues = [
          ...new Set(allStatements.map((rel) => formatStatusLabel(rel, "decision/", redactor))),
        ].sort();
        const id = radarKey(
          namespaceId,
          "decision_status_conflict",
          situationRef.token,
          decisionRef.token,
          allStatements,
          { conflictingValues },
        );
        contradictions.push(
          issuedOpaqueFields(
            {
              id,
              kind: "decision_status_conflict",
              severity: "high",
              situationRef,
              situationLabel,
              subjectRef: decisionRef,
              subjectLabel: label,
              summary: cleanText(
                redactor,
                `Decision "${label}" has conflicting active status assertions: ${conflictingValues.join(" vs ")}`,
              ),
              conflictingValues,
              claims: mergeClaims(allStatements.map((r) => r.claim)),
              provenance,
            },
            ["id"],
          ),
        );
        briefEvidence.push(provenance);
      }
    }

    if (bucket.entries.length > 0) {
      const current = selectCurrentDecisionEntry(bucket.entries);
      decisionMetaByToken.set(token, {
        ref: current.decision,
        label,
        currentStatus: current.status,
        conflicted,
        statements: allStatements,
      });
      if (current.status === "open" || current.status === "decided" || conflicted) {
        const provenance = mergeEvidence(
          ...allStatements.map(relationEvidence),
          ...(labelRel === null ? [] : [relationEvidence(labelRel)]),
        );
        if (provenance.length > 0) {
          briefEvidence.push(provenance);
          activeDecisions.push({
            ref: current.decision,
            label,
            status: current.status,
            conflicted,
            claim: current.statement.claim,
          });
        }
      }
    }
  }

  // Structural contradictions between Situation dependencies and Decisions.
  for (const dep of card.dependencies) {
    const meta = decisionMetaByToken.get(dep.to.token);
    if (meta === undefined) continue;
    let summary: string | null = null;
    let conflictingValues: string[] = [];
    if (dep.predicate === "situation.invalidated_by" && (meta.currentStatus === "decided" || meta.currentStatus === "open" || meta.conflicted)) {
      summary = `Situation "${situationLabel}" is invalidated by active decision "${meta.label}" (${meta.currentStatus})`;
      conflictingValues = [dep.predicate, `decision/${meta.currentStatus}`];
    } else if (dep.predicate === "situation.blocks" && (meta.currentStatus === "decided" || meta.currentStatus === "open" || meta.conflicted)) {
      summary = `Situation "${situationLabel}" blocks active decision "${meta.label}" (${meta.currentStatus})`;
      conflictingValues = [dep.predicate, `decision/${meta.currentStatus}`];
    } else if (dep.predicate === "situation.requires" && meta.currentStatus === "reversed" && !meta.conflicted) {
      summary = `Situation "${situationLabel}" requires reversed decision "${meta.label}"`;
      conflictingValues = [dep.predicate, "decision/reversed"];
    }
    if (summary === null) continue;
    const grounds = [dep.relation, ...meta.statements];
    const provenance = mergeEvidence(...grounds.map(relationEvidence));
    if (provenance.length === 0) continue;
    const id = radarKey(
      namespaceId,
      "decision_dependency_conflict",
      situationRef.token,
      meta.ref.token,
      grounds,
      { predicate: dep.predicate, status: meta.currentStatus },
    );
    contradictions.push(
      issuedOpaqueFields(
        {
          id,
          kind: "decision_dependency_conflict",
          severity: "high",
          situationRef,
          situationLabel,
          subjectRef: meta.ref,
          subjectLabel: meta.label,
          summary: cleanText(redactor, summary),
          conflictingValues,
          claims: mergeClaims(grounds.map((r) => r.claim)),
          provenance,
        },
        ["id"],
      ),
    );
    briefEvidence.push(provenance);
  }

  // 4. Situation-level claim conflicts (`situation.objective`, `situation.blocker`, `situation.change`).
  const situationOperational = new Map<string, Relation[]>();
  const addOperational = (rel: Relation | null) => {
    if (rel === null) return;
    if (!["situation.objective", "situation.blocker", "situation.change"].includes(rel.predicate)) return;
    const list = situationOperational.get(rel.predicate) ?? [];
    if (!list.some((existing) => existing.claim.token === rel.claim.token)) list.push(rel);
    situationOperational.set(rel.predicate, list);
  };
  addOperational(card.objective);
  addOperational(card.blocker);
  addOperational(card.recentChange);
  for (const rel of card.uncertainty) addOperational(rel);

  for (const [predicate, rels] of situationOperational) {
    if (rels.length < 2 || !hasConflictingPair(rels)) continue;
    const provenance = mergeEvidence(...rels.map(relationEvidence));
    if (provenance.length === 0) continue;
    const conflictingValues = [
      ...new Set(
        rels.map((rel) => {
          const val = relationValueText(rel, redactor);
          return cleanText(redactor, rel.polarity === "negative" ? `not: ${val}` : val);
        }),
      ),
    ].sort();
    const id = radarKey(
      namespaceId,
      "situation_claim_conflict",
      situationRef.token,
      situationRef.token,
      rels,
      { predicate, conflictingValues },
    );
    contradictions.push(
      issuedOpaqueFields(
        {
          id,
          kind: "situation_claim_conflict",
          severity: predicate === "situation.objective" ? "high" : "medium",
          situationRef,
          situationLabel,
          subjectRef: situationRef,
          subjectLabel: situationLabel,
          summary: cleanText(
            redactor,
            `Situation "${situationLabel}" has conflicting ${predicate} assertions`,
          ),
          conflictingValues,
          claims: mergeClaims(rels.map((r) => r.claim)),
          provenance,
        },
        ["id"],
      ),
    );
    briefEvidence.push(provenance);
  }

  const objectiveEntry = card.objective === null ? null : relationSnippet(card.objective, redactor);
  const blockerEntry = card.blocker === null ? null : relationSnippet(card.blocker, redactor);
  const recentChangeEntry = card.recentChange === null ? null : relationSnippet(card.recentChange, redactor);
  if (objectiveEntry !== null) briefEvidence.push([...objectiveEntry.provenance]);
  if (blockerEntry !== null) briefEvidence.push([...blockerEntry.provenance]);
  if (recentChangeEntry !== null) briefEvidence.push([...recentChangeEntry.provenance]);
  const objective = objectiveEntry?.snippet ?? null;
  const blocker = blockerEntry?.snippet ?? null;
  const recentChange = recentChangeEntry?.snippet ?? null;

  const participants: OpenLoopParty[] = card.participants
    .map((ref) => ({ ref, label: people.labelOf(ref) }))
    .sort((a, b) => (a.label ?? "").localeCompare(b.label ?? "") || a.ref.token.localeCompare(b.ref.token));

  // Preserve V2 coverage semantics: absence of optional v2 nodes on a v1-only situation
  // stays transparent on the brief while non-coverage gaps always propagate upward.
  const cardGaps =
    card.commitments.length > 0 || card.decisions.length > 0
      ? card.coverage.gaps
      : card.coverage.gaps.filter((gap) => gap !== "coverage");

  const brief: SituationBrief = {
    situationRef,
    label: situationLabel,
    objective,
    blocker,
    recentChange,
    participants,
    openCommitments: openCommitments.sort(
      (a, b) => a.label.localeCompare(b.label) || a.ref.token.localeCompare(b.ref.token),
    ),
    activeDecisions: activeDecisions.sort(
      (a, b) => Number(b.conflicted) - Number(a.conflicted) || a.label.localeCompare(b.label) || a.ref.token.localeCompare(b.ref.token),
    ),
    openLoopCount: openLoops.length,
    contradictionCount: contradictions.length,
    uncertaintyCount: card.uncertainty.length,
    provenance: mergeEvidence(...briefEvidence),
    coverage: {
      status: card.coverage.gaps.length === 0 ? "complete_for_query" : "partial",
      gaps: [...card.coverage.gaps],
    },
  };

  return {
    brief,
    openLoops,
    contradictions,
    personCommitments,
    personSituationTokens: [...personSituationTokens],
    cardGaps,
  };
}

function buildRelationshipBrief(
  card: PersonCard,
  redactor: Redactor,
  people: PersonLabelLookup,
  activeCommitments: readonly { readonly item: RelationshipCommitmentSnippet; readonly provenance: readonly EvidenceRef[] }[],
  openLoopCount: number,
  sharedSituations: readonly RelationshipSituationLink[],
  extraGaps: readonly ViewGap[] = [],
): RelationshipBrief {
  const personRef = card.person.ref;
  const label = firstCardLabel(card.person.labels, redactor, personRef.token);
  const evidenceGroups: (readonly EvidenceRef[])[] = [];

  const roles: BriefClaimSnippet[] = [];
  for (const rel of card.roles) {
    const entry = relationSnippet(rel, redactor);
    if (entry === null) continue;
    roles.push(entry.snippet);
    evidenceGroups.push(entry.provenance);
  }

  const relationships: RelationshipEdgeSnippet[] = [];
  for (const rel of card.relationships) {
    if (rel.object.kind !== "node") continue;
    let targetRef: WorldWireRef<"object"> | null = null;
    if (rel.subject.token === personRef.token) {
      if (rel.object.ref.token !== personRef.token) targetRef = rel.object.ref;
    } else if (rel.object.ref.token === personRef.token) {
      targetRef = rel.subject;
    }
    if (targetRef === null) continue;
    const provenance = relationEvidence(rel);
    if (provenance.length === 0) continue;
    relationships.push({
      targetRef,
      targetLabel: people.labelOf(targetRef),
      predicate: rel.predicate,
      mode: rel.perspective.mode,
      polarity: rel.polarity,
      claim: rel.claim,
    });
    evidenceGroups.push(provenance);
  }

  const perspectives: RelationshipPerspectiveSummary[] = card.perspectives.map((group) => ({
    holder: group.holder,
    speaker: group.speaker,
    mode: group.mode,
    claimCount: group.relations.length,
  }));

  for (const entry of activeCommitments) evidenceGroups.push(entry.provenance);
  // If a person has only attributed perspectives (no roles, relationships, or commitments),
  // cite one representative evidence ref per perspective group to keep the brief compact and grounded.
  if (evidenceGroups.length === 0) {
    for (const group of card.perspectives) {
      for (const rel of group.relations) {
        const ev = relationEvidence(rel);
        if (ev.length > 0) {
          evidenceGroups.push([ev[0]!]);
          break;
        }
      }
    }
  }

  const dedupedSituations = [
    ...new Map(sharedSituations.map((s) => [s.situationRef.token, s])).values(),
  ].sort((a, b) => b.openLoopCount - a.openLoopCount || a.label.localeCompare(b.label) || a.situationRef.token.localeCompare(b.situationRef.token));

  const sortedCommitments = activeCommitments
    .map((entry) => entry.item)
    .sort(
      (a, b) =>
        Number(b.overdue === true) - Number(a.overdue === true) ||
        a.label.localeCompare(b.label) ||
        a.commitmentRef.token.localeCompare(b.commitmentRef.token),
    );

  const briefGaps = [...new Set<ViewGap>([...card.coverage.gaps, ...extraGaps])];
  return {
    personRef,
    label,
    roles: roles.sort((a, b) => a.text.localeCompare(b.text) || a.claim.token.localeCompare(b.claim.token)),
    relationships: relationships.sort(
      (a, b) => (a.targetLabel ?? "").localeCompare(b.targetLabel ?? "") || a.claim.token.localeCompare(b.claim.token),
    ),
    activeCommitments: sortedCommitments,
    sharedSituations: dedupedSituations,
    perspectives,
    agreedDeadline: null,
    openLoopCount,
    provenance: mergeEvidence(...evidenceGroups),
    coverage: {
      status: briefGaps.length === 0 ? "complete_for_query" : "partial",
      gaps: briefGaps,
    },
  };
}

/**
 * Assemble a compact, strictly authorized Chief-of-Staff Proactive Radar report
 * surfacing overdue/unfollowed commitments, conflicting active decisions, and
 * just-in-time situation & relationship briefs within a token budget.
 *
 * Runs strictly read-only inside the caller's current authorization transaction.
 * Hidden records, private ceilings, and unpermitted sources change neither output
 * bytes nor charged work counters.
 */
export function readProactiveRadar(
  frame: WorldFrame,
  valid: WorldValidQuery = { kind: "all" },
  options: ProactiveRadarOptions = {},
): ProactiveRadarReport {
  const { ctx, ns, redactor } = authorizeRadarFrame(frame);
  const { at: evaluatedAt, deadlineReady } = resolveEvaluatedAt(valid, options.now);
  const scanLimit = normalizeScanLimit(options.scanLimit);
  const budgetTokens = normalizeBudgetTokens(options.budgetTokens);
  const dueSoonDays = normalizeNonNegativeDays(options.dueSoonDays, RADAR_DEFAULT_DUE_SOON_DAYS);
  const staleAfterDays = normalizeNonNegativeDays(options.staleAfterDays, RADAR_DEFAULT_STALE_DAYS);
  const includeScheduledFuture = options.includeScheduledFuture === true;
  const terms = options.query === undefined ? [] : queryTerms(options.query);

  const deps = worldDependencies();
  let failed = false;
  try {
    const sourceGaps = sourceCoverage(ctx, deps);
    const sourceComplete = sourceGaps.length === 0;
    const gaps = new Set<ViewGap>(sourceGaps);
    const scan = newReadFrame(ctx, ns, valid, deps);
    const maxRefScan = scanLimit * 4;

    // 1. Load authorized people first so party/participant labels resolve cleanly with zero redundant reads.
    const personCards = new Map<string, PersonCard>();
    const personLabelCache = new Map<string, string | null>();
    const loadedPersonTokens: string[] = [];

    const loadPersonByHandle = (handle: string): PersonCard | null => {
      const work = newReadFrame(ctx, ns, valid, deps);
      const card = readWorldCard(work, handle, "person") as PersonCard | null;
      if (card === null) return null;
      const token = card.person.ref.token;
      if (!personCards.has(token)) {
        personCards.set(token, card);
        personLabelCache.set(token, firstCardLabel(card.person.labels, redactor, token));
        loadedPersonTokens.push(token);
      }
      return card;
    };

    if (options.personRefs !== undefined) {
      const seen = new Set<string>();
      let inspected = 0;
      for (const ref of options.personRefs) {
        if (inspected >= maxRefScan) {
          gaps.add("traversal_limit");
          break;
        }
        inspected += 1;
        if (seen.has(ref.token)) continue;
        if (seen.size >= scanLimit) {
          gaps.add("traversal_limit");
          break;
        }
        seen.add(ref.token);
        const handle = resolveWorldObject(ctx.db, ns, ref.token);
        if (handle !== null) loadPersonByHandle(handle);
      }
    } else {
      const personMatches = readWorldMatches(scan, "person", "", null, scanLimit);
      if (personMatches.cursor !== null) gaps.add("traversal_limit");
      for (const match of personMatches.matches) {
        const handle = resolveWorldObject(ctx.db, ns, match.ref.token);
        if (handle !== null) loadPersonByHandle(handle);
      }
    }

    let onDemandPersonLookups = 0;
    const personLookup: PersonLabelLookup = {
      labelOf(ref) {
        if (personLabelCache.has(ref.token)) return personLabelCache.get(ref.token)!;
        // Only fetch on-demand when person scan was filtered (e.g. targeted personRefs).
        if (options.personRefs === undefined || onDemandPersonLookups >= scanLimit) {
          personLabelCache.set(ref.token, null);
          return null;
        }
        onDemandPersonLookups += 1;
        const handle = resolveWorldObject(ctx.db, ns, ref.token);
        if (handle === null) {
          personLabelCache.set(ref.token, null);
          return null;
        }
        const work = newReadFrame(ctx, ns, valid, deps);
        const card = readWorldCard(work, handle, "person") as PersonCard | null;
        const label = card === null ? null : firstCardLabel(card.person.labels, redactor, ref.token);
        personLabelCache.set(ref.token, label);
        return label;
      },
    };

    // 2. Load authorized Situations (v2 schema) and analyze open loops, contradictions, and situation briefs.
    const situationCards: SituationCardV2[] = [];
    let situationScanTruncated = false;
    if (options.situationRefs !== undefined) {
      const seen = new Set<string>();
      let inspected = 0;
      for (const ref of options.situationRefs) {
        if (inspected >= maxRefScan) {
          situationScanTruncated = true;
          gaps.add("traversal_limit");
          break;
        }
        inspected += 1;
        if (seen.has(ref.token)) continue;
        if (seen.size >= scanLimit) {
          situationScanTruncated = true;
          gaps.add("traversal_limit");
          break;
        }
        seen.add(ref.token);
        const handle = resolveWorldObject(ctx.db, ns, ref.token);
        if (handle === null) continue;
        const work = newReadFrame(ctx, ns, valid, deps);
        const card = readWorldCard(work, handle, "situation", SITUATION_CARD_V2_SCHEMA) as SituationCardV2 | null;
        if (card !== null) situationCards.push(card);
      }
    } else {
      const sitMatches = readWorldMatches(scan, "situation", "", null, scanLimit);
      for (const gap of sitMatches.coverage.gaps) gaps.add(gap);
      if (sitMatches.cursor !== null) {
        situationScanTruncated = true;
        gaps.add("traversal_limit");
      }
      for (const match of sitMatches.matches) {
        const handle = resolveWorldObject(ctx.db, ns, match.ref.token);
        if (handle === null) continue;
        const work = newReadFrame(ctx, ns, valid, deps);
        const card = readWorldCard(work, handle, "situation", SITUATION_CARD_V2_SCHEMA) as SituationCardV2 | null;
        if (card !== null) situationCards.push(card);
      }
    }

    const openLoopPool: OpenLoopItem[] = [];
    const contradictionPool: ContradictionItem[] = [];
    const situationBriefPool: SituationBrief[] = [];
    const commitmentsByPerson = new Map<
      string,
      { readonly item: RelationshipCommitmentSnippet; readonly provenance: readonly EvidenceRef[] }[]
    >();
    const openLoopCountByPerson = new Map<string, number>();
    const situationsByPerson = new Map<string, RelationshipSituationLink[]>();

    for (const card of situationCards) {
      const analyzed = analyzeSituationCard(
        ns.id,
        card,
        sourceComplete,
        evaluatedAt,
        deadlineReady,
        dueSoonDays,
        staleAfterDays,
        includeScheduledFuture,
        redactor,
        personLookup,
      );
      for (const gap of analyzed.cardGaps) gaps.add(gap);
      openLoopPool.push(...analyzed.openLoops);
      contradictionPool.push(...analyzed.contradictions);
      situationBriefPool.push(analyzed.brief);
      for (const pc of analyzed.personCommitments) {
        const list = commitmentsByPerson.get(pc.personToken) ?? [];
        list.push({ item: pc.item, provenance: pc.provenance });
        commitmentsByPerson.set(pc.personToken, list);
        if (pc.isOpenLoop) {
          openLoopCountByPerson.set(pc.personToken, (openLoopCountByPerson.get(pc.personToken) ?? 0) + 1);
        }
      }
      const sitLink: RelationshipSituationLink = {
        situationRef: analyzed.brief.situationRef,
        label: analyzed.brief.label,
        hasBlocker: analyzed.brief.blocker !== null,
        openLoopCount: analyzed.brief.openLoopCount,
      };
      for (const pToken of analyzed.personSituationTokens) {
        const list = situationsByPerson.get(pToken) ?? [];
        list.push(sitLink);
        situationsByPerson.set(pToken, list);
      }
    }

    // 3. Build compact just-in-time Relationship Briefs for authorized people.
    const relationshipBriefPool: RelationshipBrief[] = [];
    for (const token of loadedPersonTokens) {
      const card = personCards.get(token)!;
      for (const gap of card.coverage.gaps) {
        if (gap !== "coverage") gaps.add(gap);
      }
      relationshipBriefPool.push(
        buildRelationshipBrief(
          card,
          redactor,
          personLookup,
          commitmentsByPerson.get(token) ?? [],
          openLoopCountByPerson.get(token) ?? 0,
          situationsByPerson.get(token) ?? [],
          situationScanTruncated ? ["traversal_limit"] : [],
        ),
      );
    }

    // Disclose dark extraction coverage when a queried frontier kind has no visible objects and extraction is off.
    const registry = activeWorldRegistry();
    const personSpec = registry.kind("person");
    if (
      loadedPersonTokens.length === 0 &&
      personSpec !== undefined &&
      !populationEnabled(personSpec) &&
      options.personRefs !== undefined &&
      options.personRefs.length > 0
    ) {
      gaps.add("coverage");
    }

    // 4. Deterministic priority ranking.
    const scoreLoop = (item: OpenLoopItem) =>
      lexicalScore(
        `${item.situationLabel} ${item.label} ${item.deliverables.join(" ")} ${item.debtors.map((d) => d.label ?? "").join(" ")} ${item.creditors.map((c) => c.label ?? "").join(" ")}`,
        terms,
      );
    openLoopPool.sort((a, b) => {
      const q = scoreLoop(b) - scoreLoop(a);
      if (q !== 0) return q;
      const k = LOOP_KIND_ORDER[a.kind] - LOOP_KIND_ORDER[b.kind];
      if (k !== 0) return k;
      const obj = Number(b.hasExplicitObjective) - Number(a.hasExplicitObjective);
      if (obj !== 0) return obj;
      const u = URGENCY_ORDER[a.urgency] - URGENCY_ORDER[b.urgency];
      if (u !== 0) return u;
      if (a.daysUntilDue !== null && b.daysUntilDue !== null && a.daysUntilDue !== b.daysUntilDue) {
        return a.daysUntilDue - b.daysUntilDue;
      }
      return a.id.localeCompare(b.id);
    });

    const scoreContradiction = (item: ContradictionItem) =>
      lexicalScore(
        `${item.situationLabel} ${item.subjectLabel} ${item.summary} ${item.conflictingValues.join(" ")}`,
        terms,
      );
    contradictionPool.sort((a, b) => {
      const q = scoreContradiction(b) - scoreContradiction(a);
      if (q !== 0) return q;
      const s = CONTRADICTION_SEVERITY_ORDER[a.severity] - CONTRADICTION_SEVERITY_ORDER[b.severity];
      if (s !== 0) return s;
      const k = CONTRADICTION_KIND_ORDER[a.kind] - CONTRADICTION_KIND_ORDER[b.kind];
      if (k !== 0) return k;
      return a.id.localeCompare(b.id);
    });

    const scoreSituation = (item: SituationBrief) =>
      lexicalScore(
        `${item.label} ${item.objective?.text ?? ""} ${item.blocker?.text ?? ""} ${item.recentChange?.text ?? ""}`,
        terms,
      );
    situationBriefPool.sort((a, b) => {
      const q = scoreSituation(b) - scoreSituation(a);
      if (q !== 0) return q;
      const issues = b.openLoopCount + b.contradictionCount - (a.openLoopCount + a.contradictionCount);
      if (issues !== 0) return issues;
      const blk = Number(b.blocker !== null) - Number(a.blocker !== null);
      if (blk !== 0) return blk;
      return a.label.localeCompare(b.label) || a.situationRef.token.localeCompare(b.situationRef.token);
    });

    const scorePerson = (item: RelationshipBrief) =>
      lexicalScore(
        `${item.label} ${item.roles.map((r) => r.text).join(" ")} ${item.sharedSituations.map((s) => s.label).join(" ")}`,
        terms,
      );
    relationshipBriefPool.sort((a, b) => {
      const q = scorePerson(b) - scorePerson(a);
      if (q !== 0) return q;
      const loops = b.openLoopCount - a.openLoopCount;
      if (loops !== 0) return loops;
      const activity =
        b.activeCommitments.length + b.sharedSituations.length - (a.activeCommitments.length + a.sharedSituations.length);
      if (activity !== 0) return activity;
      return a.label.localeCompare(b.label) || a.personRef.token.localeCompare(b.personRef.token);
    });

    // 5. Indivisible token-budget compilation: never strip provenance or qualifiers to fit.
    const profile = activeExtractionProfile();

    const buildSummaryFor = (
      loops: readonly OpenLoopItem[],
      contras: readonly ContradictionItem[],
      sits: readonly SituationBrief[],
      rels: readonly RelationshipBrief[],
    ): ProactiveRadarSummary => ({
      overdueCount: loops.filter((item) => item.kind === "overdue_commitment").length,
      unverifiedCompletionCount: loops.filter((item) => item.kind === "unverified_completion").length,
      dueSoonCount: loops.filter((item) => item.kind === "due_soon_commitment").length,
      unfollowedCount: loops.filter((item) => item.kind === "unfollowed_commitment").length,
      contradictionCount: contras.length,
      highSeverityContradictionCount: contras.filter((item) => item.severity === "high").length,
      situationBriefCount: sits.length,
      relationshipBriefCount: rels.length,
    });

    const buildWirePayload = (
      loops: readonly OpenLoopItem[],
      contras: readonly ContradictionItem[],
      sits: readonly SituationBrief[],
      rels: readonly RelationshipBrief[],
      isTruncated: boolean,
    ) => {
      const finalGaps = isTruncated ? [...new Set<ViewGap>([...gaps, "traversal_limit"])] : [...gaps];
      return {
        schema: PROACTIVE_RADAR_SCHEMA,
        evaluatedAt,
        profile,
        openLoops: loops,
        contradictions: contras,
        situationBriefs: sits,
        relationshipBriefs: rels,
        summary: buildSummaryFor(loops, contras, sits, rels),
        budgetTokens,
        truncated: isTruncated,
        coverage: {
          status: finalGaps.length === 0 ? ("complete_for_query" as const) : ("partial" as const),
          gaps: finalGaps,
        },
      };
    };

    let openLoops: OpenLoopItem[] = [];
    let contradictions: ContradictionItem[] = [];
    let situationBriefs: SituationBrief[] = [];
    let relationshipBriefs: RelationshipBrief[] = [];
    let truncated = false;

    const hasCandidates =
      openLoopPool.length > 0 ||
      contradictionPool.length > 0 ||
      situationBriefPool.length > 0 ||
      relationshipBriefPool.length > 0;

    if (hasCandidates) {
      const fullPayload = buildWirePayload(
        openLoopPool,
        contradictionPool,
        situationBriefPool,
        relationshipBriefPool,
        false,
      );
      if (packetTokens(JSON.stringify(fullPayload)) <= budgetTokens) {
        openLoops = openLoopPool;
        contradictions = contradictionPool;
        situationBriefs = situationBriefPool;
        relationshipBriefs = relationshipBriefPool;
      } else {
        // Full set exceeds budget: price every candidate against the final truncated
        // envelope (with `truncated: true` and `"traversal_limit"`) so flipping
        // truncation can never exceed `budgetTokens`.
        truncated = true;
        const fits = () =>
          packetTokens(
            JSON.stringify(
              buildWirePayload(openLoops, contradictions, situationBriefs, relationshipBriefs, true),
            ),
          ) <= budgetTokens;
        const tryPush = <T>(target: T[], item: T) => {
          target.push(item);
          if (!fits()) {
            target.pop();
          }
        };
        for (const item of openLoopPool) tryPush(openLoops, item);
        for (const item of contradictionPool) tryPush(contradictions, item);
        for (const item of situationBriefPool) tryPush(situationBriefs, item);
        for (const item of relationshipBriefPool) tryPush(relationshipBriefs, item);
      }
    }

    const finalPayload = buildWirePayload(
      openLoops,
      contradictions,
      situationBriefs,
      relationshipBriefs,
      truncated,
    );
    const tokens = packetTokens(JSON.stringify(finalPayload));

    return {
      ...finalPayload,
      tokens,
      dependencies: deps,
    };
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (frame.dependencies !== undefined && (!failed || frame.dependencies.children.length < 32)) {
      mergeWorldDependencies(frame.dependencies, deps);
    }
  }
}

/**
 * Compile a compact just-in-time brief for one authorized Situation, including its
 * open loops, contradictions, and full provenance citations. Returns `null` when
 * the Situation does not exist or is outside the caller's grant/ceiling.
 */
export function readSituationBrief(
  frame: WorldFrame,
  situationRef: WorldWireRef<"object">,
  valid: WorldValidQuery = { kind: "all" },
  options: {
    readonly now?: string;
    readonly dueSoonDays?: number;
    readonly staleAfterDays?: number;
    readonly includeScheduledFuture?: boolean;
  } = {},
): {
  readonly brief: SituationBrief;
  readonly openLoops: readonly OpenLoopItem[];
  readonly contradictions: readonly ContradictionItem[];
  readonly dependencies: WorldDependencies;
} | null {
  const { ctx, ns, redactor } = authorizeRadarFrame(frame);
  const { at: evaluatedAt, deadlineReady } = resolveEvaluatedAt(valid, options.now);
  const dueSoonDays = normalizeNonNegativeDays(options.dueSoonDays, RADAR_DEFAULT_DUE_SOON_DAYS);
  const staleAfterDays = normalizeNonNegativeDays(options.staleAfterDays, RADAR_DEFAULT_STALE_DAYS);
  const deps = worldDependencies();
  let failed = false;
  try {
    const sourceGaps = sourceCoverage(ctx, deps);
    const sourceComplete = sourceGaps.length === 0;
    const handle = resolveWorldObject(ctx.db, ns, situationRef.token);
    if (handle === null) return null;

    const work = newReadFrame(ctx, ns, valid, deps);
    const card = readWorldCard(work, handle, "situation", SITUATION_CARD_V2_SCHEMA) as SituationCardV2 | null;
    if (card === null) return null;

    const labelCache = new Map<string, string | null>();
    const people: PersonLabelLookup = {
      labelOf(ref) {
        if (labelCache.has(ref.token)) return labelCache.get(ref.token)!;
        const pHandle = resolveWorldObject(ctx.db, ns, ref.token);
        if (pHandle === null) {
          labelCache.set(ref.token, null);
          return null;
        }
        const pWork = newReadFrame(ctx, ns, valid, deps);
        const pCard = readWorldCard(pWork, pHandle, "person") as PersonCard | null;
        const label = pCard === null ? null : firstCardLabel(pCard.person.labels, redactor, ref.token);
        labelCache.set(ref.token, label);
        return label;
      },
    };

    const analyzed = analyzeSituationCard(
      ns.id,
      card,
      sourceComplete,
      evaluatedAt,
      deadlineReady,
      dueSoonDays,
      staleAfterDays,
      options.includeScheduledFuture === true,
      redactor,
      people,
    );
    return {
      brief: analyzed.brief,
      openLoops: analyzed.openLoops,
      contradictions: analyzed.contradictions,
      dependencies: deps,
    };
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (frame.dependencies !== undefined && (!failed || frame.dependencies.children.length < 32)) {
      mergeWorldDependencies(frame.dependencies, deps);
    }
  }
}

/**
 * Compile a compact just-in-time Relationship Brief for one authorized Person,
 * gathering their roles, authorized relationships, active commitments across
 * authorized situations, and attributed perspectives (never inventing agreement).
 * Returns `null` when the Person does not exist or is outside the caller's grant.
 */
export function readRelationshipBrief(
  frame: WorldFrame,
  personRef: WorldWireRef<"object">,
  valid: WorldValidQuery = { kind: "all" },
  options: {
    readonly now?: string;
    readonly scanLimit?: number;
    readonly dueSoonDays?: number;
    readonly staleAfterDays?: number;
  } = {},
): {
  readonly brief: RelationshipBrief;
  readonly dependencies: WorldDependencies;
} | null {
  const { ctx, ns, redactor } = authorizeRadarFrame(frame);
  const { at: evaluatedAt, deadlineReady } = resolveEvaluatedAt(valid, options.now);
  const scanLimit = normalizeScanLimit(options.scanLimit);
  const dueSoonDays = normalizeNonNegativeDays(options.dueSoonDays, RADAR_DEFAULT_DUE_SOON_DAYS);
  const staleAfterDays = normalizeNonNegativeDays(options.staleAfterDays, RADAR_DEFAULT_STALE_DAYS);
  const deps = worldDependencies();
  let failed = false;
  try {
    const sourceGaps = sourceCoverage(ctx, deps);
    const sourceComplete = sourceGaps.length === 0;
    const handle = resolveWorldObject(ctx.db, ns, personRef.token);
    if (handle === null) return null;

    const work = newReadFrame(ctx, ns, valid, deps);
    const card = readWorldCard(work, handle, "person") as PersonCard | null;
    if (card === null) return null;

    const targetToken = card.person.ref.token;
    const labelCache = new Map<string, string | null>([
      [targetToken, firstCardLabel(card.person.labels, redactor, targetToken)],
    ]);
    const people: PersonLabelLookup = {
      labelOf(ref) {
        if (labelCache.has(ref.token)) return labelCache.get(ref.token)!;
        const pHandle = resolveWorldObject(ctx.db, ns, ref.token);
        if (pHandle === null) {
          labelCache.set(ref.token, null);
          return null;
        }
        const pWork = newReadFrame(ctx, ns, valid, deps);
        const pCard = readWorldCard(pWork, pHandle, "person") as PersonCard | null;
        const label = pCard === null ? null : firstCardLabel(pCard.person.labels, redactor, ref.token);
        labelCache.set(ref.token, label);
        return label;
      },
    };

    // Scan authorized situations to cross-link active commitments and shared situations for this person.
    const scan = newReadFrame(ctx, ns, valid, deps);
    const sitMatches = readWorldMatches(scan, "situation", "", null, scanLimit);
    const activeCommitments: { readonly item: RelationshipCommitmentSnippet; readonly provenance: readonly EvidenceRef[] }[] = [];
    const sharedSituations: RelationshipSituationLink[] = [];
    let openLoopCount = 0;

    for (const match of sitMatches.matches) {
      const sHandle = resolveWorldObject(ctx.db, ns, match.ref.token);
      if (sHandle === null) continue;
      const sWork = newReadFrame(ctx, ns, valid, deps);
      const sCard = readWorldCard(sWork, sHandle, "situation", SITUATION_CARD_V2_SCHEMA) as SituationCardV2 | null;
      if (sCard === null) continue;
      const analyzed = analyzeSituationCard(
        ns.id,
        sCard,
        sourceComplete,
        evaluatedAt,
        deadlineReady,
        dueSoonDays,
        staleAfterDays,
        false,
        redactor,
        people,
      );
      if (analyzed.personSituationTokens.includes(targetToken)) {
        sharedSituations.push({
          situationRef: analyzed.brief.situationRef,
          label: analyzed.brief.label,
          hasBlocker: analyzed.brief.blocker !== null,
          openLoopCount: analyzed.brief.openLoopCount,
        });
      }
      for (const pc of analyzed.personCommitments) {
        if (pc.personToken !== targetToken) continue;
        activeCommitments.push({ item: pc.item, provenance: pc.provenance });
        if (pc.isOpenLoop) openLoopCount += 1;
      }
    }

    const brief = buildRelationshipBrief(
      card,
      redactor,
      people,
      activeCommitments,
      openLoopCount,
      sharedSituations,
      sitMatches.cursor !== null ? ["traversal_limit"] : [],
    );
    return { brief, dependencies: deps };
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (frame.dependencies !== undefined && (!failed || frame.dependencies.children.length < 32)) {
      mergeWorldDependencies(frame.dependencies, deps);
    }
  }
}
