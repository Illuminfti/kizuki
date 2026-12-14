import {
  buildExperienceFilter, EXPERIENCE_META_COLS, experimentHistory, HARNESS_EXPERIMENT_DOMAIN,
  includeExperiments, makeExperienceRecord, metaRowToExperience, ordinaryDomainSql, type ExperienceMetaRow,
} from "./experience-reader";
export { HARNESS_EXPERIMENT_DOMAIN } from "./experience-reader";
import { SnapshotCustodyRegistry } from "./snapshot";
import { admitsEvidence, type EvidenceCheck } from "./evidence";
import { erasureDependents, supportedLessonIds } from "./lesson-support";
import { checkNewCondition, registryStamp, managedExperiment, requireCompletion, validExperimentQuery, type ExperimentQuery, type ExperimentWindow } from "./history";
import type { Database, SQLQueryBindings, Statement } from "bun:sqlite";
import {
  MEMT_SENSITIVITY_ORDER,
  allowedSensitivitiesForCeiling,
  canonicalSourceRef,
  chunked,
  clampInt,
  clampUnit,
  evictOldestIfFull,
  expandSourceRefTargets,
  generatePrefixedId,
  hasEngramSchema,
  hasSessionOutcomeSchema,
  isMemtSensitivity,
  isPlainObject,
  isRowWithinCeiling,
  isStringIn,
  maxSensitivity,
  mergeUniqueStrings,
  normalizeSourceRefVariants,
  omitUndefined,
  parseStringArrayJson,
  requireNonEmpty,
  requireSensitivity,
  resolveRegistryDb,
  safeSensitivity,
  sha256Hex,
  sqlPlaceholders,
  withinSensitivityCeiling,
} from "./db";
import type { MemtSensitivity } from "./db";
import {
  computeOutcomeTransition,
  demoteTrace,
  evaluatePromotionEligibility,
  isSessionOutcomeKind,
  resolveOutcomePromotionPolicy,
} from "./outcome";
import type {
  EngramOutcomeSummary,
  OutcomeLinkEffect,
  OutcomePromotionPolicy,
  SessionOutcomeKind,
} from "./outcome";
import {
  hourEpoch,
  initialTrace,
  livedHoursAt,
  livedHoursBetween,
  projectTrace,
  reinforceTrace,
  replayTrace,
  resolveEngramParams,
  tieBreak,
  useSignal,
} from "./engram";
import type { EngramParams, EngramTrace, LivedClock, TraceState } from "./engram";
import { renderEngramBriefing } from "./briefing";
import type { BriefingEngram, EngramBriefing } from "./briefing";

export const EXPERIENCE_OUTCOMES = ["verified", "observed", "failed", "superseded"] as const;
export type ExperienceOutcome = (typeof EXPERIENCE_OUTCOMES)[number];

export interface ExperienceRecord {
  readonly id: string;
  readonly domain: string;
  readonly scope_key: string;
  readonly sensitivity: MemtSensitivity;
  readonly condition: string;
  readonly recommendation: string;
  readonly verification: string;
  readonly outcome: ExperienceOutcome;
  readonly citations: readonly string[];
  readonly confidence: number;
  readonly use_count: number;
  readonly internalized_in_snapshot: string | null;
  readonly has_embedding: boolean;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface RecordExperienceInput {
  readonly allowEvidence?: EvidenceCheck | undefined;
  readonly id?: string;
  readonly domain: string;
  readonly scope_key: string;
  readonly sensitivity: MemtSensitivity;
  readonly dedupSensitivityCeiling?: MemtSensitivity;
  readonly condition: string;
  readonly recommendation: string;
  readonly verification?: string;
  readonly outcome?: ExperienceOutcome;
  readonly citations?: readonly string[];
  readonly confidence?: number;
  readonly embedding?: Float32Array | readonly number[];
  readonly now?: string;
}

export interface RecordExperienceResult {
  readonly experience: ExperienceRecord;
  readonly deduplicated: boolean;
  readonly mergedIntoId?: string;
}

export interface SearchExperiencesInput {
  readonly allowEvidence?: EvidenceCheck | undefined;
  readonly query: string;
  readonly sensitivityCeiling: MemtSensitivity;
  readonly domain?: string;
  readonly scopeKey?: string;
  readonly outcomes?: readonly ExperienceOutcome[];
  readonly queryVector?: Float32Array | readonly number[];
  readonly limit?: number;
  readonly rrfK?: number;
  readonly diversityLambda?: number;
  readonly now?: Date;
  readonly engramParams?: Partial<EngramParams>;
}

export interface ExperienceSearchHit {
  readonly experience: ExperienceRecord;
  readonly score: number;
  readonly bm25Rank: number | null;
  readonly vectorRank: number | null;
  readonly cosineSimilarity: number | null;
  readonly trace: EngramTrace;
  readonly via?: "link";
  readonly litBy?: readonly string[];
  readonly activation?: number;
}

export interface SpreadActivationInput {
  readonly allowEvidence?: EvidenceCheck | undefined;
  readonly hits: readonly ExperienceSearchHit[];
  readonly sensitivityCeiling: MemtSensitivity;
  readonly domain?: string;
  readonly scopeKey?: string;
  readonly outcomes?: readonly ExperienceOutcome[];
  readonly now?: Date;
  readonly engramParams?: Partial<EngramParams>;
}

export const ENGRAM_QUESTION_KINDS = ["lesson", "fact"] as const;
export type EngramQuestionKind = (typeof ENGRAM_QUESTION_KINDS)[number];
export const ENGRAM_QUESTION_STATUSES = ["open", "answered", "retired", "skipped"] as const;
export type EngramQuestionStatus = (typeof ENGRAM_QUESTION_STATUSES)[number];
export const ENGRAM_ANSWER_VERDICTS = ["still_true", "changed", "no_longer_true", "unsure", "skip"] as const;
export type EngramAnswerVerdict = (typeof ENGRAM_ANSWER_VERDICTS)[number];

export interface EngramQuestion {
  readonly id: string;
  readonly experienceId: string;
  readonly kind: EngramQuestionKind;
  readonly status: EngramQuestionStatus;
  readonly prompt: string;
  readonly askedAt: string;
  readonly surfacedCount: number;
  readonly answeredAt?: string;
  readonly verdict?: EngramAnswerVerdict;
  readonly condition: string;
  readonly recommendation: string;
}

export interface OpenQuestionsInput {
  readonly allowEvidence?: EvidenceCheck | undefined;
  readonly sensitivityCeiling: MemtSensitivity;
  readonly scopeKey?: string;
  readonly domain?: string;
  readonly limit?: number;
}

export interface SurfaceQuestionInput {
  readonly allowEvidence?: EvidenceCheck | undefined;
  readonly questionId: string;
  readonly sensitivityCeiling: MemtSensitivity;
}

export interface AnswerQuestionInput {
  readonly allowEvidence?: EvidenceCheck | undefined;
  readonly questionId: string;
  readonly answer?: string;
  readonly verdict?: EngramAnswerVerdict;
  readonly replacement?: { readonly condition?: string; readonly recommendation: string };
  readonly sessionKey: string;
  readonly sensitivityCeiling: MemtSensitivity;
  readonly now?: Date;
}

export interface AnswerQuestionResult {
  readonly question: EngramQuestion;
  readonly lesson?: ExperienceRecord;
  readonly replacement?: ExperienceRecord;
  readonly supersededId?: string;
}

export interface ConsolidatePassInput {
  readonly now?: Date;
  readonly sensitivityCeiling?: MemtSensitivity;
  readonly maxEngrams?: number;
}

export interface ConsolidatePassReport {
  readonly examined: number;
  readonly linksFormed: number;
  readonly questionsQueued: number;
  readonly questionsRetired: number;
}

export interface EngramBriefingCandidate {
  readonly id: string;
  readonly domain: string;
  readonly scopeKey: string;
  readonly sensitivity: MemtSensitivity;
  readonly citations: readonly string[];
  readonly createdAt: string;
}

export interface EngramBriefingInput {
  readonly allowEvidence?: EvidenceCheck | undefined;
  readonly sensitivityCeiling: MemtSensitivity;
  readonly scopeKey?: string;
  readonly domain?: string;
  readonly maxChars?: number;
  readonly now?: Date;
  readonly allow?: (candidate: EngramBriefingCandidate) => boolean;
}

/** Direct tool operations carry the same explicit scope as search. Raw
 * owner inspection remains separate so a retired result can be audited. */
export interface EngramVisibility {
  readonly allowEvidence?: EvidenceCheck | undefined;
  readonly sensitivityCeiling: MemtSensitivity;
  readonly domain?: string | null;
  readonly scopeKey?: string | null;
}

export interface MarkOutcomeOptions {
  readonly visibility?: EngramVisibility;
  readonly confidence?: number;
  readonly verification?: string;
  readonly addCitations?: readonly string[];
  readonly incrementUseCount?: boolean;
  readonly sessionKey?: string;
  readonly now?: string;
}

export const ENGRAM_LINK_RELATIONS = ["co_activated", "distilled_into", "supports", "contradicts"] as const;
export type EngramLinkRelation = (typeof ENGRAM_LINK_RELATIONS)[number];

export interface EngramLink {
  readonly sourceId: string;
  readonly targetId: string;
  readonly relation: EngramLinkRelation;
  readonly weight: number;
  readonly formedAt: string;
  readonly formedBy: string;
}

export interface RecordUseInput {
  readonly allowEvidence?: EvidenceCheck | undefined;
  readonly domain?: string | null;
  readonly scopeKey?: string | null;
  readonly ids: readonly string[];
  readonly sessionKey: string;
  readonly now?: Date;
  readonly sensitivityCeiling?: MemtSensitivity;
}

export interface RecordUseResult {
  readonly reinforced: readonly string[];
  readonly alreadyThisSession: readonly string[];
  readonly unknown: readonly string[];
  readonly linksFormed: number;
}

export interface SessionOutcomeLinkRecord {
  readonly outcomeId: string;
  readonly experienceId: string;
  readonly effect: OutcomeLinkEffect;
  readonly confidenceBefore: number;
  readonly confidenceAfter: number;
  readonly recordedAt: string;
}

export interface SessionOutcomeRecord {
  readonly id: string;
  readonly sessionKey: string;
  readonly idempotencyKey: string | null;
  readonly outcomeKind: SessionOutcomeKind;
  readonly sensitivity: MemtSensitivity;
  readonly domain: string;
  readonly scopeKey: string;
  readonly summary: string;
  readonly evidenceRefs: readonly string[];
  readonly recordedAt: string;
  readonly links: readonly SessionOutcomeLinkRecord[];
}

export interface RecordSessionOutcomeInput {
  readonly allowEvidence?: EvidenceCheck | undefined;
  readonly sessionKey: string;
  readonly outcome: SessionOutcomeKind;
  readonly recalledIds: readonly string[];
  readonly idempotencyKey?: string;
  readonly sensitivityCeiling?: MemtSensitivity;
  readonly sensitivity?: MemtSensitivity;
  readonly domain?: string | null;
  readonly scopeKey?: string | null;
  readonly summary?: string;
  readonly evidenceRefs?: readonly string[];
  readonly autoPromote?: boolean;
  readonly promotionPolicy?: Partial<OutcomePromotionPolicy>;
  readonly now?: Date;
}

export interface RecordSessionOutcomeResult {
  readonly outcomeRecord: SessionOutcomeRecord;
  readonly idempotentReplay: boolean;
  readonly reinforced: readonly string[];
  readonly demoted: readonly string[];
  readonly flagged: readonly string[];
  readonly alreadyThisSession: readonly string[];
  readonly skipped: readonly string[];
  readonly unknown: readonly string[];
  readonly linksFormed: number;
  readonly questionsQueued: number;
  readonly promotionEligible: readonly string[];
  readonly promoted: readonly string[];
  readonly summaries: readonly EngramOutcomeSummary[];
}

export interface PromotionEligibleFilter {
  readonly allowEvidence?: EvidenceCheck | undefined;
  readonly sensitivityCeiling: MemtSensitivity;
  readonly domain?: string | null;
  readonly scopeKey?: string | null;
  readonly outcomes?: readonly ExperienceOutcome[];
  readonly policy?: Partial<OutcomePromotionPolicy>;
  readonly limit?: number;
}

export interface ListSessionOutcomesFilter {
  readonly allowEvidence?: EvidenceCheck | undefined;
  readonly sensitivityCeiling: MemtSensitivity;
  readonly sessionKey?: string;
  readonly outcomeKind?: SessionOutcomeKind;
  readonly experienceId?: string;
  readonly domain?: string | null;
  readonly scopeKey?: string | null;
  readonly limit?: number;
}

export interface AddLinkInput {
  readonly visibility?: EngramVisibility;
  readonly sourceId: string;
  readonly targetId: string;
  readonly relation: EngramLinkRelation;
  readonly weight?: number;
  readonly formedBy: string;
  readonly now?: Date;
}

export interface AddLinkResult {
  readonly link: EngramLink;
  readonly created: boolean;
}

export interface UninternalizedExperiencesFilter {
  readonly allowEvidence?: EvidenceCheck | undefined;
  readonly domain?: string;
  readonly sensitivityCeiling?: MemtSensitivity;
  readonly minConfidence?: number;
  readonly limit?: number;
}

export interface PurgeExperiencesResult {
  readonly purgedIds: readonly string[];
  readonly purgedCount: number;
  readonly visiblePurgedCount?: number;
}

export interface ExperienceCountStats {
  readonly total: number;
  readonly uninternalized: number;
  readonly verified: number;
  readonly observed: number;
  readonly failed: number;
}

interface ExperienceRow extends Omit<ExperienceMetaRow, "has_embedding"> {
  embedding: Uint8Array | null;
  dedup_key: string;
}

interface ScopeCandidateRow {
  id: string;
  dedup_key: string;
  sensitivity: string;
  condition: string;
  recommendation: string;
  embedding: Uint8Array | null;
}

interface EngramFactsRow {
  scope_key: string;
  created_at: string;
  standing: number;
  is_lesson: number;
  trace_strength: number | null;
  trace_stability: number | null;
  trace_accessibility: number | null;
  trace_as_of: number | null;
  trace_use_count: number | null;
  trace_spaced_uses: number | null;
  trace_last_used_at: string | null;
  link_count: number;
  outcompeted: number;
}

type ExperienceHitRow = ExperienceMetaRow & EngramFactsRow;

interface EngramFacts {
  readonly scopeKey: string;
  readonly createdAtMs: number;
  readonly standing: boolean;
  readonly isLesson: boolean;
  readonly linkCount: number;
  readonly outcompeted: number;
  readonly trace: TraceState | null;
}

interface VectorCacheRow extends EngramFactsRow {
  id: string;
  domain: string;
  scope_key: string;
  sensitivity: string;
  outcome: string;
  confidence: number;
  updated_at: string;
  embedding: Uint8Array;
}

interface VectorBucket {
  readonly dim: number;
  count: number;
  capacity: number;
  data: Float32Array;
  ids: string[];
  domains: string[];
  scopeKeys: string[];
  sensitivityRanks: Uint8Array;
  outcomeBits: Uint8Array;
  confidences: Float32Array;
  updatedAtMs: Float64Array;
  facts: EngramFacts[];
  readonly indexById: Map<string, number>;
}

interface DedupEntry {
  readonly id: string;
  dedupKey: string;
  sensitivityRank: number;
  tokens: Set<string>;
  unitVector: Float32Array | null;
  dim: number;
}

const sensitivityRankSql = (column: string): string =>
  `CASE ${column} ${Object.entries(MEMT_SENSITIVITY_ORDER).map(([n, r]) => `WHEN '${n}' THEN ${r}`).join(" ")} ELSE ${MEMT_SENSITIVITY_ORDER.private} END`;

export function isExperimentDomain(value: string): boolean {
  return value.trim().toLowerCase() === HARNESS_EXPERIMENT_DOMAIN;
}

// An experiment gains support from verified results, never from nearby
// traces. Its eligible links remain available for explicit scoped inspection.
// Filter both ends here, before projecting decay or caching ranking facts.
// Count only links/competitors whose far end is no more sensitive than `e` (strict ceiling noninterference).
const influenceScopeSql = (other: "o" | "c") =>
  `${ordinaryDomainSql("e")} AND ${ordinaryDomainSql(other)}
   AND ${sensitivityRankSql(other + ".sensitivity")} <= ${sensitivityRankSql("e.sensitivity")}`;
const countedLinksSql = (near: "source_id" | "target_id", far: "source_id" | "target_id"): string =>
  `(SELECT count(*) FROM engram_links l JOIN experiences o ON o.id = l.${far}
     WHERE l.${near} = e.id AND l.relation != 'contradicts'
       AND ${influenceScopeSql("o")})`;

const OUTCOMPETED_SQL = `(SELECT count(DISTINCT i.cause_id) FROM engram_interference i JOIN experiences c ON c.id = i.cause_id
     WHERE i.experience_id = e.id AND i.at > t.last_used_at
       AND ${influenceScopeSql("c")})`;

const ENGRAM_FACT_COLS = `e.standing AS standing, e.is_lesson AS is_lesson,
  t.strength AS trace_strength, t.stability AS trace_stability,
  t.accessibility AS trace_accessibility, t.as_of_lived_hours AS trace_as_of,
  t.use_count AS trace_use_count, t.spaced_uses AS trace_spaced_uses, t.last_used_at AS trace_last_used_at,
  ${countedLinksSql("source_id", "target_id")} + ${countedLinksSql("target_id", "source_id")} AS link_count,
  ${OUTCOMPETED_SQL} AS outcompeted`;
const ENGRAM_FACT_JOIN = "LEFT JOIN engram_trace t ON t.experience_id = e.id";
const LEGACY_FACT_COLS = `0 AS standing, 0 AS is_lesson, NULL AS trace_strength, NULL AS trace_stability,
  NULL AS trace_accessibility, NULL AS trace_as_of, NULL AS trace_use_count,
  NULL AS trace_spaced_uses, NULL AS trace_last_used_at, 0 AS link_count, 0 AS outcompeted`;

const MAX_USE_IDS_PER_CALL = 100;
const MAX_SESSION_KEY_LENGTH = 200;
const MAX_IDEMPOTENCY_KEY_LENGTH = 256;
const MAX_LINKS_OF = 100;
const FORMED_BY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const SPREAD_LINKS_PER_NODE = 5;
const SPREAD_HOPS = 2;
const SPREAD_MAX_FRONTIER = 50;
const SIMILAR_MIN_COSINE = 0.7;
const SIMILAR_MIN_OVERLAP = 0.3;
const CONSOLIDATE_MAX_ENGRAMS = 100;
const CONSOLIDATE_NEW_LINKS_PER_ENGRAM = 5;
const CONSOLIDATE_CANDIDATES_PER_ENGRAM = 200;
const INTERFERENCE_MAX_COMPETITORS = 5;
const INTERFERENCE_CANDIDATES = 200;
const QUESTIONS_PER_PASS = 2;
const QUESTION_MIN_AGE_LIVED_HOURS = 24;
const QUESTION_MAX_SURFACINGS = 3;
const MAX_OPEN_QUESTIONS = 20;
const MIN_LESSON_LENGTH = 10;
const MAX_ANSWER_LENGTH = 2000;
const ANSWER_LINK_WEIGHT = 0.9;
const BRIEFING_SECTION_CAP = 5;
const BRIEFING_RECENT_CANDIDATES = 20;
const BRIEFING_DEFAULT_CHARS = 2000;
const BRIEFING_MIN_CHARS = 200;
const BRIEFING_MAX_CHARS = 20_000;
const MAX_DEDUP_SCOPES = 4096;
const MAX_CACHED_SCOPE_CLOCKS = 1024;
const MAX_DEDUP_ENTRIES_PER_SCOPE = 100;
const MAX_CACHED_FTS_STATEMENTS = 64;

const QUESTION_PROMPTS: Readonly<Record<EngramQuestionKind, string>> = {
  lesson: "This engram is fading. What did it teach you?",
  fact: "Is this still true?",
};
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;
const OUTCOME_BIT: Readonly<Record<ExperienceOutcome, number>> = { verified: 1, observed: 2, failed: 4, superseded: 8 };
const OUTCOME_BY_BIT: Readonly<Record<number, ExperienceOutcome>> = { 1: "verified", 2: "observed", 4: "failed", 8: "superseded" };
const DEFAULT_SEARCH_OUTCOMES: readonly ExperienceOutcome[] = ["verified", "observed", "failed"];
const FTS_STOPWORDS = new Set(
  "a an and are as at be been being but by can could did do does doing for from had has have having he her hers him his how i if in into is it its me my no nor not of on or our ours out she should so some than that the their theirs them then there these they this those to too up us very was we were what when where which while who whom why will with would you your yours".split(" "),
);

const outcomeToBit = (raw: string): number => (OUTCOME_BIT as Record<string, number | undefined>)[raw] ?? 0;
const outcomeFromBit = (bit: number): ExperienceOutcome => OUTCOME_BY_BIT[bit] ?? "superseded";
const sensitivityToRank = (raw: string): number => MEMT_SENSITIVITY_ORDER[safeSensitivity(raw)];
const compareIds = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const normalizeTextForDedup = (v: string): string =>
  v.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");

function tokenizeNormalized(value: string): Set<string> {
  const norm = normalizeTextForDedup(value);
  const out = new Set<string>();
  if (norm.length === 0) return out;
  for (const token of norm.split(" ")) if (token.length >= 2) out.add(token);
  return out;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let intersection = 0;
  for (const token of small) if (large.has(token)) intersection += 1;
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function computeDedupKey(domain: string, scopeKey: string, condition: string, recommendation: string): string {
  return sha256Hex(
    [domain.trim().toLowerCase(), scopeKey.trim().toLowerCase(), normalizeTextForDedup(condition), normalizeTextForDedup(recommendation)].join("\0"),
  );
}

function readFinite(vector: Float32Array | readonly number[], index: number): number {
  const val = vector[index];
  if (val === undefined || !Number.isFinite(val)) {
    throw new RangeError(`embedding vector contains non-finite value at index ${index}`);
  }
  return val;
}

export function encodeFloat32Vector(vector: Float32Array | readonly number[]): Uint8Array {
  const len = vector.length;
  const bytes = new Uint8Array(len * 4);
  if (IS_LITTLE_ENDIAN) {
    const f32 = new Float32Array(bytes.buffer, 0, len);
    for (let i = 0; i < len; i += 1) f32[i] = readFinite(vector, i);
    return bytes;
  }
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < len; i += 1) view.setFloat32(i * 4, readFinite(vector, i), true);
  return bytes;
}

export function decodeFloat32Vector(bytes: Uint8Array): Float32Array {
  if (bytes.byteLength % 4 !== 0) return new Float32Array(0);
  const count = bytes.byteLength >>> 2;
  const out = new Float32Array(count);
  if (IS_LITTLE_ENDIAN && (bytes.byteOffset & 3) === 0) {
    out.set(new Float32Array(bytes.buffer, bytes.byteOffset, count));
    return out;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < count; i += 1) out[i] = view.getFloat32(i * 4, true);
  return out;
}

function normalizeToUnitFloat32(vector: Float32Array | readonly number[]): Float32Array | null {
  const len = vector.length;
  if (len === 0) return null;
  let normSq = 0;
  for (let i = 0; i < len; i += 1) {
    const v = vector[i];
    if (v === undefined || !Number.isFinite(v)) return null;
    normSq += v * v;
  }
  if (normSq <= 0 || !Number.isFinite(normSq)) return null;
  const inv = 1 / Math.sqrt(normSq);
  const unit = new Float32Array(len);
  for (let i = 0; i < len; i += 1) unit[i] = (vector[i] ?? 0) * inv;
  return unit;
}

function encodeAndNormalizeFloat32(vector: Float32Array | readonly number[]): { blob: Uint8Array; unit: Float32Array | null } {
  const blob = encodeFloat32Vector(vector);
  if (vector.length === 0) return { blob, unit: null };
  return { blob, unit: normalizeToUnitFloat32(IS_LITTLE_ENDIAN ? new Float32Array(blob.buffer, 0, vector.length) : vector) };
}

function decodeAndNormalizeInto(bytes: Uint8Array, target: Float32Array, targetOffset: number, dim: number): boolean {
  if (bytes.byteLength !== dim * 4) return false;
  const src = IS_LITTLE_ENDIAN && (bytes.byteOffset & 3) === 0 ? new Float32Array(bytes.buffer, bytes.byteOffset, dim) : null;
  const view = src === null ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null;
  let normSq = 0;
  for (let i = 0; i < dim; i += 1) {
    const v = src !== null ? src[i]! : view!.getFloat32(i * 4, true);
    if (!Number.isFinite(v)) return false;
    target[targetOffset + i] = v;
    normSq += v * v;
  }
  if (normSq <= 0 || !Number.isFinite(normSq)) return false;
  const inv = 1 / Math.sqrt(normSq);
  for (let i = 0; i < dim; i += 1) target[targetOffset + i] = target[targetOffset + i]! * inv;
  return true;
}

function unitDotPackedPair(packedA: Float32Array, baseA: number, packedB: Float32Array, baseB: number, dim: number): number {
  let s0 = 0, s1 = 0, s2 = 0, s3 = 0, i = 0;
  for (const limit4 = dim - 3; i < limit4; i += 4) {
    const a = baseA + i, b = baseB + i;
    s0 += packedA[a]! * packedB[b]!;
    s1 += packedA[a + 1]! * packedB[b + 1]!;
    s2 += packedA[a + 2]! * packedB[b + 2]!;
    s3 += packedA[a + 3]! * packedB[b + 3]!;
  }
  let dot = s0 + s1 + s2 + s3;
  for (; i < dim; i += 1) dot += packedA[baseA + i]! * packedB[baseB + i]!;
  return dot;
}

export function cosineSimilarity(a: Float32Array | readonly number[], b: Float32Array | readonly number[]): number {
  const len = a.length;
  if (len === 0 || len !== b.length) return 0;
  let dot = 0, normA = 0, normB = 0, i = 0;
  for (const limit4 = len - 3; i < limit4; i += 4) {
    const a0 = a[i] ?? 0, b0 = b[i] ?? 0, a1 = a[i + 1] ?? 0, b1 = b[i + 1] ?? 0;
    const a2 = a[i + 2] ?? 0, b2 = b[i + 2] ?? 0, a3 = a[i + 3] ?? 0, b3 = b[i + 3] ?? 0;
    dot += a0 * b0 + a1 * b1 + a2 * b2 + a3 * b3;
    normA += a0 * a0 + a1 * a1 + a2 * a2 + a3 * a3;
    normB += b0 * b0 + b1 * b1 + b2 * b2 + b3 * b3;
  }
  for (; i < len; i += 1) {
    const av = a[i] ?? 0, bv = b[i] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  const denom = Math.sqrt(normA * normB);
  return denom === 0 || !Number.isFinite(denom) ? 0 : dot / denom;
}

function selectMmrIndices(
  poolSize: number,
  limit: number,
  lambda: number,
  scoreAt: (index: number) => number,
  pairSimilarity: (i: number, j: number) => number,
): number[] {
  const maxScore = scoreAt(0);
  if (maxScore <= 0) return Array.from({ length: Math.min(limit, poolSize) }, (_, i) => i);
  const selected: number[] = [0];
  const chosen = new Uint8Array(poolSize);
  chosen[0] = 1;
  const maxSim = new Float64Array(poolSize);
  for (let i = 1; i < poolSize; i += 1) maxSim[i] = pairSimilarity(i, 0);

  const excessThreshold = 0.42;
  const excessDenom = 1 - excessThreshold;
  while (selected.length < limit && selected.length < poolSize) {
    let bestIdx = -1;
    let bestMmr = -Infinity;
    for (let i = 1; i < poolSize; i += 1) {
      if (chosen[i] === 1) continue;
      const rawSim = maxSim[i]!;
      const excess = rawSim <= excessThreshold ? 0 : (rawSim - excessThreshold) / excessDenom;
      const mmr = lambda * (scoreAt(i) / maxScore) * (1 - excess * excess) - (1 - lambda) * excess;
      if (mmr > bestMmr) {
        bestMmr = mmr;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    chosen[bestIdx] = 1;
    selected.push(bestIdx);
    for (let i = 1; i < poolSize; i += 1) {
      if (chosen[i] === 1) continue;
      const sim = pairSimilarity(i, bestIdx);
      if (sim > maxSim[i]!) maxSim[i] = sim;
    }
  }
  return selected;
}

/** Only the owner history wire and the internal audit reader need the
 * source keys. Project a work-level lesson after the live support gate,
 * before lexical matching, graph expansion or rendering any search hit. */
export function recallView(exp: ExperienceRecord): ExperienceRecord {
  if (exp.scope_key !== "sim-harnesses" || !managedExperiment(exp.domain,exp.scope_key,exp.condition)) return exp;
  const parsed: unknown = JSON.parse(exp.verification);
  if (!isPlainObject(parsed) || parsed.kind!=="shared" || !isPlainObject(parsed.lesson)) throw new Error("invalid shared lesson");
  const {problem,context,guidance,check} = parsed.lesson;
  return makeExperienceRecord({
    ...exp, condition: "simhistory " + String(problem),
    verification: JSON.stringify({kind:"shared",lesson:{problem,context,guidance,check}}),
    citations: ["experience:" + exp.id], internalized_in_snapshot:null,
  });
}

function recalled(row: ExperienceMetaRow): ExperienceRecord {
  return recallView(metaRowToExperience(row));
}

interface AnalyzedQueryTerm {
  readonly raw: string;
  readonly stem: string | null;
  readonly allowPrefix: boolean;
}

const DOUBLE_CONS_RE = /(?:pp|tt|nn|mm|gg|dd|bb|rr)$/;
const PREFIX_STEM_RULES: readonly (readonly [string, number, number])[] = [
  ["ations", 7, 5], ["ation", 6, 4], ["ments", 7, 5], ["ment", 6, 4], ["ying", 8, 4], ["ied", 7, 3],
];

function stemEnglishToken(token: string): { stem: string | null; allowPrefix: boolean } {
  if (token.length < 4 || !/^[a-z]+$/.test(token)) return { stem: null, allowPrefix: false };
  for (const [suffix, minLen, cut] of PREFIX_STEM_RULES) {
    if (token.length >= minLen && token.endsWith(suffix)) return { stem: token.slice(0, -cut), allowPrefix: true };
  }
  const undouble = (base: string): string =>
    base.length >= 4 && DOUBLE_CONS_RE.test(base) ? base.slice(0, -1) : base;
  if (token.length >= 6 && token.endsWith("ing")) {
    const base = undouble(token.slice(0, -3));
    return { stem: base, allowPrefix: base.length >= 4 };
  }
  if (token.length >= 5 && token.endsWith("ies")) {
    const base = token.slice(0, -3);
    return base.length >= 4 ? { stem: base, allowPrefix: true } : { stem: `${base}y`, allowPrefix: false };
  }
  if (token.length >= 5 && token.endsWith("ed")) {
    const base = undouble(token.slice(0, -2));
    return { stem: base, allowPrefix: base.length >= 4 };
  }
  if (token.length >= 5 && /(?:sh|ch|ss|x|z)es$/.test(token)) {
    const base = token.slice(0, -2);
    return { stem: base, allowPrefix: base.length >= 4 };
  }
  if (token.endsWith("s") && !/(?:ss|us|is)$/.test(token)) {
    const base = token.slice(0, -1);
    return { stem: base, allowPrefix: base.length >= 4 };
  }
  if (token.length >= 6 && token.endsWith("ly")) return { stem: token.slice(0, -2), allowPrefix: true };
  return { stem: null, allowPrefix: false };
}

function analyzeQueryForFts5(raw: string): AnalyzedQueryTerm[] {
  const matches = raw.match(/[\p{L}\p{N}_]+/gu);
  if (matches === null) return [];
  const allTokens: string[] = [];
  const seen = new Set<string>();
  for (const token of matches) {
    const lower = token.toLowerCase();
    if (lower.length > 0 && !seen.has(lower)) {
      seen.add(lower);
      allTokens.push(lower);
      if (allTokens.length >= 24) break;
    }
  }
  if (allTokens.length === 0) return [];
  const filtered = allTokens.filter((t) => !FTS_STOPWORDS.has(t) && (t.length >= 2 || /[0-9]/.test(t)));
  return (filtered.length > 0 ? filtered : allTokens).map((raw) => ({ raw, ...stemEnglishToken(raw) }));
}

function buildFts5Expression(terms: readonly AnalyzedQueryTerm[], mode: "AND" | "OR", smart: boolean): string {
  const parts: string[] = [];
  for (const term of terms) {
    const safeRaw = term.raw.replaceAll('"', "");
    if (safeRaw.length === 0) continue;
    if (smart && term.stem !== null && term.stem !== term.raw) {
      const safeStem = term.stem.replaceAll('"', "");
      parts.push(`("${safeRaw}" OR "${safeStem}"${term.allowPrefix ? "*" : ""})`);
    } else {
      parts.push(`"${safeRaw}"`);
    }
  }
  return parts.join(` ${mode} `);
}

// SQLite's built-in BM25 reads global document frequencies and average
// length, even with a filtered JOIN. Measure only admitted FTS5 postings.
// The registry's contentful FTS5 table stores id in c0, followed in order
// by domain, scope_key, condition, recommendation and verification. Read
// these same indexed bytes by rowid once, avoiding repeated virtual column
// reads. The authoritative eligibility check always uses experiences.
const FTS_WEIGHTS = [2.5, 2, 3, 2.5, 1] as const;
const FTS_FREQUENCY = FTS_WEIGHTS.map((weight, i) => {
  // Compare marked and unmarked renders at NUL, where SQLite can truncate.
  const frequency = `${weight} * (octet_length(highlight(experiences_fts, ${i + 1}, '|', '')) -
    CASE WHEN instr(c.c${i + 1}, char(0)) THEN octet_length(highlight(experiences_fts, ${i + 1}, '', ''))
    ELSE octet_length(c.c${i + 1}) END)`;
  // Short domains and scope keys often cannot contain any query token.
  return i < 2 ? `CASE WHEN octet_length(c.c${i + 1}) < ?1 THEN 0 ELSE ${frequency} END` : frequency;
}).join(" + ");
const FTS_SIZE = FTS_WEIGHTS.map((_, i) => `octet_length(c.c${i + 1})`).join(" + ");

function admittedPostings(whereClause: string, multiple: boolean): string {
  return `FROM ${multiple ? "json_each(?) q CROSS JOIN " : ""}experiences_fts f
    CROSS JOIN experiences_fts_content c ON c.id = f.rowid
    CROSS JOIN experiences e ON e.id = c.c0
    WHERE experiences_fts MATCH ${multiple ? "q.value" : "?"} AND ${whereClause}`;
}

// SQLite's math functions are optional. On builds without ln(), collect at
// most one count per expression, in the same read snapshot as ranking.
function portableIdf(db: Database, whereClause: string, params: SQLQueryBindings[]): string {
  const counts = db.query<{ phrase: number; df: number; n: number }, SQLQueryBindings[]>(`
    WITH postings AS MATERIALIZED (
      SELECT f.rowid AS slot, q.key AS phrase ${admittedPostings(whereClause, true)}
    )
    SELECT phrase, count(*) AS df, (SELECT count(DISTINCT slot) FROM postings) AS n
    FROM postings GROUP BY phrase`).all(...params);
  const weights: number[] = [];
  for (const { phrase, df, n } of counts) weights[phrase] = Math.log((n + 1) / (df + 0.5));
  return JSON.stringify(weights);
}

type FtsScorer = "single" | "native" | "portable";

function rankedFtsSql(whereClause: string, scorer: FtsScorer): string {
  const multiple = scorer !== "single";
  // Materialize only integer keys and measurements, never text or graph facts.
  const matches = `matches AS MATERIALIZED (
    SELECT e.rowid AS doc, f.rowid AS slot, ${multiple ? "q.key" : "0"} AS phrase,
           (${FTS_FREQUENCY}) AS frequency, (${FTS_SIZE}) AS bytes
    ${admittedPostings(whereClause, multiple)}
  )`;
  // A single posting list has constant inverse document frequency. Sorting
  // by length-normalized frequency alone gives the same order as saturation.
  if (!multiple) return `
    WITH ${matches}
    SELECT doc, slot, frequency / (0.25 + 0.75 * bytes / (SELECT avg(bytes) FROM matches)) AS weight
    FROM matches ORDER BY weight DESC, slot LIMIT ?`;

  // Compute one smoothed inverse document frequency per phrase. Stream the
  // original phrase order into each slot's sum and break ties by posting id.
  const weights = scorer === "portable"
    ? "SELECT key AS phrase, value AS idf FROM json_each(?)"
    : `SELECT phrase, ln(((SELECT n FROM stats) + 1.0) / (count(*) + 0.5)) AS idf
       FROM matches GROUP BY phrase`;
  return `
    WITH ${matches}, stats AS (
      SELECT count(*) AS n, avg(bytes) AS mean FROM (SELECT slot, bytes FROM matches GROUP BY slot)
    ), weights AS MATERIALIZED (${weights})
    SELECT doc, slot, sum(idf * frequency / (frequency + 1.2 * (0.25 + 0.75 * bytes / mean))) AS weight
    FROM stats CROSS JOIN matches CROSS JOIN weights USING (phrase)
    GROUP BY slot ORDER BY weight DESC, slot LIMIT ?`;
}

function matchingExpressions(terms: readonly AnalyzedQueryTerm[], mode: "AND" | "OR", smart: boolean): string[] {
  // Intersect in FTS5 before measuring a complete match. Separate fallback
  // terms so rarer matches and literal inflections can survive the limit.
  const groups = mode === "AND" ? [terms] : terms.map(term => [term]);
  const expressions = new Set<string>();
  for (const group of groups) {
    expressions.add(buildFts5Expression(group, mode, smart));
    if (smart && group.some(t => t.stem !== null)) expressions.add(buildFts5Expression(group, mode, false));
  }
  return [...expressions];
}

function computeLexicalCoverage(row: Pick<ExperienceMetaRow,"domain"|"scope_key"|"condition"|"recommendation"|"verification">, terms: readonly AnalyzedQueryTerm[]): { coverage: number; exactRatio: number } {
  if (terms.length === 0) return { coverage: 1, exactRatio: 1 };
  const haystack = `${row.domain} ${row.scope_key} ${row.condition} ${row.recommendation} ${row.verification}`.toLowerCase();
  let matched = 0, exactMatched = 0;
  for (const term of terms) {
    if (haystack.includes(term.raw)) {
      matched += 1;
      exactMatched += 1;
    } else if (term.stem !== null && haystack.includes(term.stem)) {
      matched += 1;
    }
  }
  return { coverage: matched / terms.length, exactRatio: exactMatched / terms.length };
}

// The ordinary FTS path has already matched words. For a shared lesson
// the only searchable vocabulary is the projected text, never JSON keys,
// opaque source tags, the domain name, or a substring of a longer word.
function lessonCoverage(row: ExperienceMetaRow, terms: readonly AnalyzedQueryTerm[]) {
  const { lesson } = JSON.parse(recalled(row).verification) as {lesson: Record<string,string>};
  const text = ["simhistory", ...Object.values(lesson)].join(" ");
  const tokens = new Set(text.toLowerCase().match(/[\p{L}\p{N}_]+/gu));
  const stems = new Set<string>();
  for (const token of tokens) {
    const {stem} = stemEnglishToken(token);
    if (stem) stems.add(stem);
  }
  let exact = 0, matched = 0;
  for (const term of terms) {
    if (tokens.has(term.raw)) {
      exact++;
      matched++;
    } else if (stems.has(term.raw) || (term.stem !== null &&
        (stems.has(term.stem) || tokens.has(term.stem) ||
         (term.allowPrefix && [...tokens].some(word => word.startsWith(term.stem!)))))) {
      matched++;
    }
  }
  return {coverage: matched / terms.length, exactRatio: exact / terms.length};
}

function outcomeWeight(outcome: string, params: EngramParams): number {
  return outcome === "verified"
    ? params.verifiedWeight
    : outcome === "observed"
      ? params.observedWeight
      : outcome === "failed"
        ? params.failedWeight
        : params.supersededWeight;
}

function fusedRelevance(
  bm25Rank: number | null,
  coverage: number,
  vectorRank: number | null,
  cosine: number | null,
  rrfK: number,
): number {
  let relevance = 0;
  if (bm25Rank !== null) {
    relevance += (1 / (rrfK + bm25Rank)) * (coverage >= 0.55 ? 0.85 + 0.3 * coverage : 0.16 + 1.25 * coverage);
  }
  if (vectorRank !== null) {
    const clampedCos = clampUnit(cosine ?? 0);
    relevance += (1 / (rrfK + vectorRank)) * (0.45 + 0.55 * clampedCos) + 0.022 * clampedCos * clampedCos;
  }
  if (bm25Rank !== null && vectorRank !== null && coverage >= 0.4 && (cosine ?? 0) >= 0.35) relevance *= 1.12;
  return relevance;
}

interface ScoreInput {
  readonly relevance: number;
  readonly confidence: number;
  readonly outcome: string;
  readonly trace: EngramTrace;
}

function scoreCandidates(candidates: readonly ScoreInput[], params: EngramParams): number[] {
  let best = 0;
  for (const c of candidates) if (c.relevance > best) best = c.relevance;
  return candidates.map(
    (c) =>
      tieBreak(c.relevance, best, useSignal(c.trace, params), params) *
      (params.confidenceFloor + (1 - params.confidenceFloor) * c.confidence) *
      outcomeWeight(c.outcome, params),
  );
}

function factsFromRow(row: EngramFactsRow): EngramFacts {
  return {
    scopeKey: row.scope_key,
    createdAtMs: Date.parse(row.created_at),
    standing: row.standing === 1,
    isLesson: row.is_lesson === 1,
    linkCount: row.link_count,
    outcompeted: row.outcompeted,
    trace:
      row.trace_strength === null
        ? null
        : {
            strength: row.trace_strength,
            stability: row.trace_stability ?? 0,
            accessibility: row.trace_accessibility ?? 0,
            asOfLivedHours: row.trace_as_of ?? 0,
            useCount: row.trace_use_count ?? 0,
            spacedUses: row.trace_spaced_uses ?? 0,
            lastUsedAt: row.trace_last_used_at,
          },
  };
}

function projectFacts(facts: EngramFacts, clock: LivedClock, nowMs: number, params: EngramParams): EngramTrace {
  return projectTrace({
    trace: facts.trace,
    createdLivedHours: livedHoursAt(clock, facts.createdAtMs),
    nowLivedHours: livedHoursAt(clock, nowMs),
    linkCount: facts.linkCount,
    outcompeted: facts.outcompeted,
    standing: facts.standing,
    isLesson: facts.isLesson,
    params,
  });
}

function timestampMs(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : Date.now();
}

function normalizeSessionKey(raw: string): string {
  const key = raw.trim();
  if (key.length === 0 || key.length > MAX_SESSION_KEY_LENGTH) {
    throw new RangeError(`sessionKey must be 1 to ${MAX_SESSION_KEY_LENGTH} characters`);
  }
  return key;
}

function normalizeIdempotencyKey(raw: string): string {
  const key = raw.trim();
  if (key.length === 0 || key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new RangeError(`idempotencyKey must be 1 to ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`);
  }
  return key;
}

interface SessionOutcomeRow {
  id: string;
  session_key: string;
  idempotency_key: string | null;
  request_fingerprint: string;
  outcome_kind: string;
  sensitivity: string;
  domain: string;
  scope_key: string;
  summary: string;
  evidence_refs_json: string;
  recorded_at: string;
}

function canonicalEvidenceRefsForFingerprint(refs: readonly string[]): string[] {
  return [...new Set(refs.map((r) => canonicalSourceRef(r)).filter((r) => r.length > 0))].sort(compareIds);
}

function computeOutcomeRequestFingerprint(input: {
  readonly outcome: SessionOutcomeKind;
  readonly domain: string;
  readonly scopeKey: string;
  readonly recalledIds: readonly string[];
  readonly evidenceRefs: readonly string[];
}): string {
  return sha256Hex(
    JSON.stringify({
      outcome: input.outcome,
      domain: input.domain,
      scopeKey: input.scopeKey,
      recalledIds: [...input.recalledIds].sort(compareIds),
      evidenceRefs: canonicalEvidenceRefsForFingerprint(input.evidenceRefs),
    }),
  );
}

function matchesOutcomeRequestFingerprint(
  row: SessionOutcomeRow,
  fingerprint: string,
  expected: {
    readonly outcome: SessionOutcomeKind;
    readonly domain: string;
    readonly scopeKey: string;
    readonly recalledIds: readonly string[];
    readonly evidenceRefs: readonly string[];
  },
  storedLinkExpIds: () => readonly string[],
): boolean {
  if (typeof row.request_fingerprint === "string" && row.request_fingerprint.length > 0) {
    return row.request_fingerprint === fingerprint;
  }
  if (row.outcome_kind !== expected.outcome || row.domain !== expected.domain || row.scope_key !== expected.scopeKey) {
    return false;
  }
  const storedRefs = canonicalEvidenceRefsForFingerprint(parseStringArrayJson(row.evidence_refs_json));
  const expectedRefs = canonicalEvidenceRefsForFingerprint(expected.evidenceRefs);
  if (storedRefs.length !== expectedRefs.length || storedRefs.some((r, i) => r !== expectedRefs[i])) {
    return false;
  }
  const expectedSet = new Set(expected.recalledIds);
  return storedLinkExpIds().every((id) => expectedSet.has(id));
}

interface SessionOutcomeLinkRow {
  outcome_id: string;
  experience_id: string;
  effect: string;
  confidence_before: number;
  confidence_after: number;
  recorded_at: string;
}

interface JoinedOutcomeStatRow {
  session_key: string;
  outcome_kind: string;
  effect: string;
  recorded_at: string;
  evidence_refs_json: string;
  domain: string;
  scope_key: string;
}

function outcomeLinkFromRow(row: SessionOutcomeLinkRow): SessionOutcomeLinkRecord {
  return Object.freeze({
    outcomeId: row.outcome_id,
    experienceId: row.experience_id,
    effect: row.effect as OutcomeLinkEffect,
    confidenceBefore: row.confidence_before,
    confidenceAfter: row.confidence_after,
    recordedAt: row.recorded_at,
  });
}

function sessionOutcomeFromRow(
  row: SessionOutcomeRow,
  links: readonly SessionOutcomeLinkRecord[],
): SessionOutcomeRecord {
  return Object.freeze({
    id: row.id,
    sessionKey: row.session_key,
    idempotencyKey: row.idempotency_key,
    outcomeKind: row.outcome_kind as SessionOutcomeKind,
    sensitivity: safeSensitivity(row.sensitivity),
    domain: row.domain,
    scopeKey: row.scope_key,
    summary: row.summary,
    evidenceRefs: Object.freeze(parseStringArrayJson(row.evidence_refs_json)),
    recordedAt: row.recorded_at,
    links: Object.freeze(links),
  });
}

function requireValidDate(now: Date): Date {
  if (!Number.isFinite(now.getTime())) throw new RangeError("invalid now timestamp");
  return now;
}

const isEngramLinkRelation = (value: unknown): value is EngramLinkRelation =>
  isStringIn(value, ENGRAM_LINK_RELATIONS);

interface ScopeClock extends LivedClock { readonly hours: number[]; }
interface CompetitorRow { id: string; condition: string; recommendation: string; embedding: Uint8Array | null; }
interface UseReplayRow { experience_id: string; used_at: string; created_at: string; scope_key: string; }
interface LinkRow { source_id: string; target_id: string; relation: string; weight: number; formed_at: string; formed_by: string; }

const linkFromRow = (row: LinkRow): EngramLink =>
  Object.freeze({
    sourceId: row.source_id,
    targetId: row.target_id,
    relation: isEngramLinkRelation(row.relation) ? row.relation : "co_activated",
    weight: row.weight,
    formedAt: row.formed_at,
    formedBy: row.formed_by,
  });

function mergeOutcomes(existing: ExperienceOutcome, incoming: ExperienceOutcome): ExperienceOutcome {
  if (incoming === "superseded" || incoming === "failed") return incoming;
  return existing === "verified" || incoming === "verified" ? "verified" : incoming;
}

function createVectorBucket(dim: number, cap = 64): VectorBucket {
  return {
    dim,
    count: 0,
    capacity: cap,
    data: new Float32Array(cap * dim),
    ids: new Array<string>(cap),
    domains: new Array<string>(cap),
    scopeKeys: new Array<string>(cap),
    sensitivityRanks: new Uint8Array(cap),
    outcomeBits: new Uint8Array(cap),
    confidences: new Float32Array(cap),
    updatedAtMs: new Float64Array(cap),
    facts: new Array<EngramFacts>(cap),
    indexById: new Map<string, number>(),
  };
}

function growArray<T extends Float32Array | Float64Array | Uint8Array>(
  ctor: new (len: number) => T,
  src: T,
  nextLen: number,
  usedLen: number,
): T {
  const next = new ctor(nextLen);
  next.set(src.subarray(0, usedLen));
  return next;
}

function ensureBucketCapacity(bucket: VectorBucket, needed: number): void {
  if (needed <= bucket.capacity) return;
  let nextCap = bucket.capacity;
  while (nextCap < needed) nextCap *= 2;
  bucket.data = growArray(Float32Array, bucket.data, nextCap * bucket.dim, bucket.count * bucket.dim);
  bucket.sensitivityRanks = growArray(Uint8Array, bucket.sensitivityRanks, nextCap, bucket.count);
  bucket.outcomeBits = growArray(Uint8Array, bucket.outcomeBits, nextCap, bucket.count);
  bucket.confidences = growArray(Float32Array, bucket.confidences, nextCap, bucket.count);
  bucket.updatedAtMs = growArray(Float64Array, bucket.updatedAtMs, nextCap, bucket.count);
  bucket.facts.length = bucket.ids.length = bucket.domains.length = bucket.scopeKeys.length = nextCap;
  bucket.capacity = nextCap;
}

function writeBucketMeta(
  bucket: VectorBucket,
  idx: number,
  domain: string,
  scopeKey: string,
  sensRank: number,
  outBit: number,
  confidence: number,
  updatedMs: number,
): void {
  bucket.domains[idx] = domain;
  bucket.scopeKeys[idx] = scopeKey;
  bucket.sensitivityRanks[idx] = sensRank;
  bucket.outcomeBits[idx] = outBit;
  bucket.confidences[idx] = confidence;
  bucket.updatedAtMs[idx] = updatedMs;
}

function addVectorRow(bucket: VectorBucket, row: VectorCacheRow): boolean {
  const {dim} = bucket;
  const bytes = row.embedding;
  const idx = bucket.count;
  ensureBucketCapacity(bucket, idx + 1);
  if (!decodeAndNormalizeInto(bytes, bucket.data, idx * dim, dim)) return false;
  bucket.ids[idx] = row.id;
  writeBucketMeta(bucket, idx, row.domain, row.scope_key, sensitivityToRank(row.sensitivity), outcomeToBit(row.outcome), row.confidence, Date.parse(row.updated_at));
  bucket.facts[idx] = factsFromRow(row);
  bucket.indexById.set(row.id, idx);
  bucket.count = idx + 1;
  return true;
}

function sumValues(values: ReadonlyMap<string, number>): number {
  let total = 0;
  for (const value of values.values()) total += value;
  return total;
}

const touchedAt = (row: ExperienceHitRow): string =>
  row.trace_last_used_at !== null && row.trace_last_used_at > row.created_at ? row.trace_last_used_at : row.created_at;

function boundedText(raw: string | undefined, field: string): string {
  const text = (raw ?? "").trim();
  if (text.length > MAX_ANSWER_LENGTH) throw new RangeError(`${field} must be at most ${MAX_ANSWER_LENGTH} characters`);
  return text;
}

const questionIdFor = (experienceId: string, kind: EngramQuestionKind): string =>
  `eq_${sha256Hex(`${experienceId}\0${kind}`).slice(0, 24)}`;

const CONSOLIDATE_COLS = `e.id, e.domain, e.scope_key, e.sensitivity, e.condition, e.recommendation, e.embedding, e.outcome, e.standing, e.is_lesson`;

interface ConsolidateRow {
  id: string;
  domain: string;
  scope_key: string;
  sensitivity: string;
  condition: string;
  recommendation: string;
  embedding: Uint8Array | null;
  outcome: string;
  standing: number;
  is_lesson: number;
}

interface SimilarityFeatures {
  readonly tokens: Set<string>;
  readonly unit: Float32Array | null;
}

function similarityFeatures(row: { readonly condition: string; readonly recommendation: string; readonly embedding: Uint8Array | null }): SimilarityFeatures {
  return {
    tokens: tokenizeNormalized(`${row.condition} ${row.recommendation}`),
    unit: row.embedding !== null && row.embedding.byteLength > 0 ? normalizeToUnitFloat32(decodeFloat32Vector(row.embedding)) : null,
  };
}

function similarity(a: SimilarityFeatures, b: SimilarityFeatures): number | null {
  if (a.unit !== null && b.unit !== null && a.unit.length === b.unit.length) {
    const cosine = unitDotPackedPair(a.unit, 0, b.unit, 0, a.unit.length);
    return cosine >= SIMILAR_MIN_COSINE ? cosine : null;
  }
  const overlap = jaccardSimilarity(a.tokens, b.tokens);
  return overlap >= SIMILAR_MIN_OVERLAP ? overlap : null;
}

const QUESTION_COLS = `q.id, q.experience_id, q.kind, q.status, q.asked_at, q.surfaced_count, q.answered_at, q.verdict, e.condition, e.recommendation, e.citations_json`;

interface QuestionRow {
  readonly citations_json: string;
  id: string;
  experience_id: string;
  kind: string;
  status: string;
  asked_at: string;
  surfaced_count: number;
  answered_at: string | null;
  verdict: string | null;
  condition: string;
  recommendation: string;
}

function questionFromRow(row: QuestionRow): EngramQuestion {
  const kind = row.kind as EngramQuestionKind;
  return Object.freeze(
    omitUndefined({
      id: row.id,
      experienceId: row.experience_id,
      kind,
      status: row.status as EngramQuestionStatus,
      prompt: QUESTION_PROMPTS[kind],
      askedAt: row.asked_at,
      surfacedCount: row.surfaced_count,
      answeredAt: row.answered_at ?? undefined,
      verdict: row.verdict !== null ? (row.verdict as EngramAnswerVerdict) : undefined,
      condition: row.condition,
      recommendation: row.recommendation,
    }),
  );
}

function blendCentroid(
  existingBlob: Uint8Array | null,
  incomingUnit: Float32Array | null,
  existingUseCount: number,
  fallbackBlob: Uint8Array | null,
): { blob: Uint8Array | null; unit: Float32Array | null } {
  if (incomingUnit !== null && existingBlob !== null && existingBlob.byteLength === incomingUnit.length * 4) {
    const existingUnit = normalizeToUnitFloat32(decodeFloat32Vector(existingBlob));
    if (existingUnit !== null) {
      const w = existingUseCount + 1;
      const blended = new Float32Array(incomingUnit.length);
      for (let i = 0; i < incomingUnit.length; i += 1) blended[i] = existingUnit[i]! * w + incomingUnit[i]!;
      const centroid = normalizeToUnitFloat32(blended);
      if (centroid !== null) return { blob: encodeFloat32Vector(centroid), unit: centroid };
    }
  }
  return { blob: fallbackBlob ?? existingBlob, unit: incomingUnit };
}

export interface ExperienceBankOptions {
  readonly db?: Database;
  readonly dbPath?: string;
  readonly snapshotDir?: string;
  readonly vaultPath?: string;
  readonly nearDuplicateThreshold?: number;
  readonly semanticDuplicateThreshold?: number;
  readonly engramParams?: Partial<EngramParams>;
}

export class ExperienceBank {
  readonly engramParams: EngramParams;
  private readonly db: Database;
  private readonly ownsDb: boolean;
  private readonly nearDuplicateThreshold: number;
  private readonly semanticDuplicateThreshold: number;
  private schemaPresent?: boolean;
  private outcomeSchemaPresent?: boolean;
  private readStmts?: ReturnType<ExperienceBank["prepareReadStatements"]>;
  private writeStmts: ReturnType<ExperienceBank["prepareWriteStatements"]> | null = null;
  private ftsHasLn?: boolean;
  private readonly ftsStmtCache = new Map<string, Statement<ExperienceHitRow, SQLQueryBindings[]>>();
  private readonly inStmtCache = new Map<number, Statement<ExperienceHitRow, string[]>>();

  private hasSourcesTableCached: boolean | null = null;
  private vectorCacheLoaded = false;
  private vectorCacheDataVersion = "";
  private readonly vectorBuckets = new Map<number, VectorBucket>();
  private readonly vectorDimById = new Map<string, number>();
  private livedClockCache: { readonly dataVersion: number; readonly byScope: Map<string, ScopeClock> } | null = null;
  private dedupCacheDataVersion = "";
  private readonly dedupScopeCache = new Map<string, DedupEntry[]>();
  private readonly dedupScopeKeyById = new Map<string, string>();

  private readonly snapshotDir: string | undefined;

  private invalidateMembership(
    row: Pick<ExperienceRecord, "internalized_in_snapshot" | "domain">, now: string,
    ceiling: MemtSensitivity = "private", allow: EvidenceCheck = () => true,
  ) {
    if (row.internalized_in_snapshot === null) return null;
    return new SnapshotCustodyRegistry({ db: this.db }).invalidateMember(
      row.internalized_in_snapshot, row.domain, this.snapshotDir, now, ceiling, allow,
    );
  }

  constructor(options: ExperienceBankOptions) {
    this.snapshotDir = options.snapshotDir;
    ({ db: this.db, ownsDb: this.ownsDb } = resolveRegistryDb(options));
    this.nearDuplicateThreshold = options.nearDuplicateThreshold ?? 0.82;
    this.semanticDuplicateThreshold = options.semanticDuplicateThreshold ?? 0.92;
    this.engramParams = resolveEngramParams(options.engramParams);
  }

  // A fresh history reader needs only the experiences table. Prepare
  // graph, deduplication and vector statements on first use instead.
  private get engramSchema(): boolean { return this.schemaPresent ??= hasEngramSchema(this.db); }
  private get outcomeSchema(): boolean { return this.outcomeSchemaPresent ??= hasSessionOutcomeSchema(this.db); }
  private get factCols(): string { return this.engramSchema ? ENGRAM_FACT_COLS : LEGACY_FACT_COLS; }
  private get factJoin(): string { return this.engramSchema ? ENGRAM_FACT_JOIN : ""; }
  private get reads() { return this.readStmts ??= this.prepareReadStatements(); }

  private prepareReadStatements() {
    return {
      dataVersion: this.db.query<{ data_version: number }, []>("PRAGMA data_version"),
      getByIdFull: this.db.query<ExperienceRow, [string]>("SELECT * FROM experiences WHERE id = ?"),
      getByIdMeta: this.db.query<ExperienceMetaRow, [string]>(`SELECT ${EXPERIENCE_META_COLS} FROM experiences e WHERE e.id = ?`),
      getByDedup: this.db.query<ExperienceRow, [string, string, string, number]>(
        `SELECT * FROM experiences WHERE dedup_key = ? AND domain = ? AND scope_key = ?
           AND ${sensitivityRankSql("sensitivity")} <= ? AND outcome != 'superseded'
         ORDER BY updated_at DESC, id ASC LIMIT 1`,
      ),
      scopeCandidates: this.db.query<ScopeCandidateRow, [string, string]>(
        `SELECT id, dedup_key, sensitivity, condition, recommendation, embedding
         FROM experiences WHERE domain = ? AND scope_key = ? AND outcome != 'superseded'
         ORDER BY updated_at DESC LIMIT ${MAX_DEDUP_ENTRIES_PER_SCOPE}`,
      ),
      loadVectors: this.db.query<VectorCacheRow, []>(
        `SELECT e.id, e.domain, e.scope_key, e.sensitivity, e.outcome, e.confidence,
                e.updated_at, e.created_at, e.embedding, ${this.factCols}
         FROM experiences e ${this.factJoin} WHERE e.embedding IS NOT NULL AND ${ordinaryDomainSql("e")}`,
      ),
      checkSourcesTable: this.db.query<{ ok: number }, []>(
        "SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='experience_sources' LIMIT 1",
      ),
      factsById: this.db.query<EngramFactsRow, [string]>(
        `SELECT e.scope_key, e.created_at, ${this.factCols} FROM experiences e ${this.factJoin} WHERE e.id = ?`,
      ),
      livedHoursOf: this.engramSchema
        ? this.db.query<{ hour: number }, [string]>("SELECT hour FROM engram_lived_hours WHERE scope_key = ? ORDER BY hour")
        : null,
    };
  }

  private prepareWriteStatements() {
    const insertExp = this.db.query<unknown, SQLQueryBindings[]>(
      `INSERT INTO experiences (
        id, domain, scope_key, sensitivity, condition, recommendation,
        verification, outcome, citations_json, confidence, use_count,
        internalized_in_snapshot, embedding, dedup_key, created_at, updated_at, is_lesson
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?)`,
    );
    const updateExp = this.db.query<unknown, SQLQueryBindings[]>(
      `UPDATE experiences
       SET sensitivity = ?, verification = ?, outcome = ?, citations_json = ?,
           confidence = ?, use_count = ?, embedding = ?, updated_at = ?
       WHERE id = ?`,
    );
    const deleteFts = this.db.query<unknown, [string]>("DELETE FROM experiences_fts WHERE id = ?");
    const insertFts = this.db.query<unknown, [string, string, string, string, string, string]>(
      "INSERT INTO experiences_fts (id, domain, scope_key, condition, recommendation, verification) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const insertSource = this.hasSourcesTable()
      ? this.db.query<unknown, [string, string]>("INSERT OR IGNORE INTO experience_sources (experience_id, source_ref) VALUES (?, ?)")
      : null;
    const insertSessionOutcomeSourceForExp = this.outcomeSchema
      ? this.db.query<unknown, [string, string]>(
          `INSERT OR IGNORE INTO engram_session_outcome_sources (outcome_id, source_ref)
           SELECT outcome_id, ?2 FROM engram_outcome_links WHERE experience_id = ?1`,
        )
      : null;

    const indexSources = (experienceId: string, citations: readonly string[]): void => {
      if (citations.length === 0) return;
      for (const c of citations) {
        const ref = canonicalSourceRef(c);
        if (ref.length > 0) {
          insertSource?.run(experienceId, ref);
          insertSessionOutcomeSourceForExp?.run(experienceId, ref);
        }
      }
    };

    const stmts = {
      insertExp,
      updateExp,
      deleteFts,
      insertFts,
      insertSource,
      indexSources,
      deleteExp: this.db.query<unknown, [string]>("DELETE FROM experiences WHERE id = ?"),
      updateOutcome: this.db.query<unknown, SQLQueryBindings[]>(
        "UPDATE experiences SET outcome = ?, confidence = ?, verification = ?, citations_json = ?, updated_at = ? WHERE id = ?",
      ),
      updateOutcomeConfidence: this.db.query<unknown, [string, number, string, string]>(
        "UPDATE experiences SET outcome = ?, confidence = ?, updated_at = ? WHERE id = ?",
      ),
      insertSessionOutcome: this.outcomeSchema
        ? this.db.query<unknown, SQLQueryBindings[]>(
            `INSERT INTO engram_session_outcomes (
              id, session_key, idempotency_key, request_fingerprint, outcome_kind, sensitivity,
              domain, scope_key, summary, evidence_refs_json, recorded_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
        : null,
      listSessionOutcomesByIdempotency: this.outcomeSchema
        ? this.db.query<SessionOutcomeRow, [string, string]>(
            "SELECT * FROM engram_session_outcomes WHERE session_key = ? AND idempotency_key = ? ORDER BY recorded_at ASC, id ASC",
          )
        : null,
      insertSessionOutcomeSource: this.outcomeSchema
        ? this.db.query<unknown, [string, string]>(
            "INSERT OR IGNORE INTO engram_session_outcome_sources (outcome_id, source_ref) VALUES (?, ?)",
          )
        : null,
      insertOutcomeLink: this.outcomeSchema
        ? this.db.query<unknown, [string, string, string, number, number, string]>(
            `INSERT INTO engram_outcome_links (
              outcome_id, experience_id, effect, confidence_before, confidence_after, recorded_at
            ) VALUES (?, ?, ?, ?, ?, ?)`,
          )
        : null,
      outcomeLinksByOutcome: this.outcomeSchema
        ? this.db.query<SessionOutcomeLinkRow, [string]>(
            "SELECT outcome_id, experience_id, effect, confidence_before, confidence_after, recorded_at FROM engram_outcome_links WHERE outcome_id = ? ORDER BY experience_id ASC",
          )
        : null,
      deleteOutcomeLinksByExp: this.outcomeSchema
        ? this.db.query<unknown, [string]>("DELETE FROM engram_outcome_links WHERE experience_id = ?")
        : null,
      deleteOutcomeLinksByOutcome: this.outcomeSchema
        ? this.db.query<unknown, [string]>("DELETE FROM engram_outcome_links WHERE outcome_id = ?")
        : null,
      deleteOutcomeSourcesByOutcome: this.outcomeSchema
        ? this.db.query<unknown, [string]>("DELETE FROM engram_session_outcome_sources WHERE outcome_id = ?")
        : null,
      reopenFactQuestion: this.db.query<unknown, [string, string]>(
        `UPDATE engram_questions SET status = 'open', asked_at = ?, surfaced_count = 0, answered_at = NULL, verdict = NULL
         WHERE experience_id = ? AND kind = 'fact' AND status != 'open'`,
      ),
      deleteSessionOutcome: this.outcomeSchema
        ? this.db.query<unknown, [string]>("DELETE FROM engram_session_outcomes WHERE id = ?")
        : null,
      markInternalized: this.db.query<unknown, [string, string, string]>(
        "UPDATE experiences SET internalized_in_snapshot = ?, updated_at = ? WHERE id = ?",
      ),
      markLivedHour: this.db.query<unknown, [string, number]>(
        "INSERT OR IGNORE INTO engram_lived_hours (scope_key, hour) VALUES (?, ?)",
      ),
      latestLivedHour: this.db.query<{ hour: number }, [string]>(
        "SELECT hour FROM engram_lived_hours WHERE scope_key = ? ORDER BY hour DESC LIMIT 1",
      ),
      competitors: this.db.query<CompetitorRow, [string, string, string, string, string]>(
        `SELECT e.id, e.condition, e.recommendation, e.embedding
         FROM experiences e JOIN engram_trace t ON t.experience_id = e.id
         WHERE e.domain = ? AND e.scope_key = ? AND e.sensitivity = ? AND e.id != ?
           AND e.standing = 0 AND e.is_lesson = 0 AND e.outcome != 'superseded'
           AND NOT EXISTS (SELECT 1 FROM engram_uses u WHERE u.experience_id = e.id AND u.session_key = ?)
         ORDER BY t.last_used_at DESC, e.id ASC LIMIT ${INTERFERENCE_CANDIDATES}`,
      ),
      insertInterference: this.db.query<unknown, [string, string, string, string]>(
        "INSERT OR IGNORE INTO engram_interference (experience_id, cause_id, session_key, at) VALUES (?, ?, ?, ?)",
      ),
      insertUse: this.db.query<unknown, [string, string, string]>(
        "INSERT OR IGNORE INTO engram_uses (experience_id, session_key, used_at) VALUES (?, ?, ?)",
      ),
      usesOf: this.db.query<{ used_at: string }, [string]>(
        "SELECT used_at FROM engram_uses WHERE experience_id = ? ORDER BY used_at",
      ),
      traceById: this.db.query<
        { strength: number; stability: number; accessibility: number; as_of_lived_hours: number; use_count: number; spaced_uses: number; last_used_at: string },
        [string]
      >("SELECT strength, stability, accessibility, as_of_lived_hours, use_count, spaced_uses, last_used_at FROM engram_trace WHERE experience_id = ?"),
      outcompetedBy: this.db.query<{ id: string }, [string]>("SELECT experience_id AS id FROM engram_interference WHERE cause_id = ?"),
      upsertTrace: this.db.query<unknown, SQLQueryBindings[]>(
        `INSERT INTO engram_trace (experience_id, strength, stability, accessibility, as_of_lived_hours, use_count, spaced_uses, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (experience_id) DO UPDATE SET
           strength = excluded.strength, stability = excluded.stability, accessibility = excluded.accessibility,
           as_of_lived_hours = excluded.as_of_lived_hours, use_count = excluded.use_count,
           spaced_uses = excluded.spaced_uses, last_used_at = excluded.last_used_at`,
      ),
      incrementUseCount: this.db.query<unknown, [string]>("UPDATE experiences SET use_count = use_count + 1 WHERE id = ?"),
      getLink: this.db.query<LinkRow, [string, string, string]>(
        "SELECT source_id, target_id, relation, weight, formed_at, formed_by FROM engram_links WHERE source_id = ? AND target_id = ? AND relation = ?",
      ),
      insertLink: this.db.query<unknown, SQLQueryBindings[]>(
        "INSERT INTO engram_links (source_id, target_id, relation, weight, formed_at, formed_by) VALUES (?, ?, ?, ?, ?, ?)",
      ),
      reinforceLink: this.db.query<unknown, SQLQueryBindings[]>(
        "UPDATE engram_links SET weight = min(1.0, weight + ?) WHERE source_id = ? AND target_id = ? AND relation = ?",
      ),
      setStanding: this.db.query<unknown, [number, string]>("UPDATE experiences SET standing = ? WHERE id = ?"),
      neighbours: this.db.query<{ id: string }, [string, string]>(
        "SELECT target_id AS id FROM engram_links WHERE source_id = ? UNION SELECT source_id AS id FROM engram_links WHERE target_id = ?",
      ),
      lessonsOf: this.db.query<{ id: string }, [string]>(
        "SELECT target_id AS id FROM engram_links WHERE source_id = ? AND relation = 'distilled_into'",
      ),
      setExamined: this.db.query<unknown, [string, string]>("UPDATE experiences SET examined_at = ? WHERE id = ?"),
      insertQuestion: this.db.query<unknown, [string, string, string, string]>(
        "INSERT OR IGNORE INTO engram_questions (id, experience_id, kind, status, asked_at, surfaced_count) VALUES (?, ?, ?, 'open', ?, 0)",
      ),
      surfaceQuestion: this.db.query<unknown, [string]>(
        `UPDATE engram_questions SET surfaced_count = surfaced_count + 1
         WHERE id = ? AND status = 'open' AND surfaced_count < ${QUESTION_MAX_SURFACINGS}`,
      ),
      closeQuestion: this.db.query<unknown, [string, string, string | null, string]>(
        "UPDATE engram_questions SET status = ?, answered_at = ?, verdict = ? WHERE id = ? AND status = 'open'",
      ),
      supersede: this.db.query<unknown, [string, string]>(
        "UPDATE experiences SET outcome = 'superseded', updated_at = ? WHERE id = ?",
      ),
    };
    return stmts;
  }

  private get writes() {
    return (this.writeStmts ??= this.prepareWriteStatements());
  }

  private readDataVersion(): number {
    return this.reads.dataVersion.get()?.data_version ?? 0;
  }

  private hasSourcesTable(): boolean {
    return (this.hasSourcesTableCached ??= this.reads.checkSourcesTable.get() !== null);
  }

  private loadScopeClock(scopeKey: string): ScopeClock {
    return { hours: this.reads.livedHoursOf === null ? [] : this.reads.livedHoursOf.all(scopeKey).map((r) => r.hour) };
  }

  private makeTxClockLookup(): (scopeKey: string) => LivedClock {
    const clocks = new Map<string, LivedClock>();
    return (scopeKey) => {
      let clock = clocks.get(scopeKey);
      if (clock === undefined) clocks.set(scopeKey, (clock = this.loadScopeClock(scopeKey)));
      return clock;
    };
  }

  private livedClocks(): (scopeKey: string) => LivedClock {
    const dataVersion = this.readDataVersion();
    if (this.livedClockCache?.dataVersion !== dataVersion) {
      this.livedClockCache = { dataVersion, byScope: new Map() };
    }
    const byScope = this.livedClockCache.byScope;
    return (scopeKey) => {
      let clock = byScope.get(scopeKey);
      if (clock === undefined) {
        clock = this.loadScopeClock(scopeKey);
        if (byScope.size >= MAX_CACHED_SCOPE_CLOCKS) byScope.clear();
        byScope.set(scopeKey, clock);
      }
      return clock;
    };
  }

  private writeTransaction<A extends unknown[], T>(fn: (...args: A) => T): (...args: A) => T {
    const tx = this.db.transaction(fn);
    return (...args: A): T => {
      try {
        // Only advance the stamps of caches maintained incrementally by
        // this bank. Another bank's writes and every unknown trigger force
        // reloading. A savepoint is never an outer commit.
        const track = !this.db.inTransaction && (this.vectorCacheLoaded || this.dedupScopeCache.size > 0) &&
          !this.db.query(`SELECT 1 FROM sqlite_schema WHERE type='trigger'
            UNION ALL SELECT 1 FROM sqlite_temp_schema WHERE type='trigger' LIMIT 1`).get();
        const before = track ? registryStamp(this.db) : "";
        const result = tx(...args);
        if (before) {
          const after = registryStamp(this.db);
          if (after.startsWith(before.slice(0,before.lastIndexOf(":")+1))) {
            if (before === this.vectorCacheDataVersion) this.vectorCacheDataVersion = after;
            if (before === this.dedupCacheDataVersion) this.dedupCacheDataVersion = after;
          }
        }
        return result;
      } catch (error) {
        this.invalidateLocalCaches();
        this.livedClockCache = null;
        throw error;
      }
    };
  }

  /** Marks `iso`'s hour lived for `scopeKey` inside a writeTransaction; backdated hours replay the scope's traces. */
  private markLivedHour(scopeKey: string, iso: string): void {
    const w = this.writes;
    const hour = hourEpoch(timestampMs(iso));
    const latest = w.latestLivedHour.get(scopeKey)?.hour ?? null;
    if (w.markLivedHour.run(scopeKey, hour).changes === 0) return;
    const cached = this.livedClockCache?.byScope.get(scopeKey);
    if (cached !== undefined && (latest === null || hour > latest)) cached.hours.push(hour);
    else this.livedClockCache?.byScope.delete(scopeKey);
    if (latest !== null && hour < latest) {
      this.replayUsesInTx(
        this.db
          .query<UseReplayRow, [string]>(
            `SELECT u.experience_id, u.used_at, e.created_at, e.scope_key
             FROM engram_uses u JOIN experiences e ON e.id = u.experience_id
             WHERE e.scope_key = ? ORDER BY u.experience_id, u.used_at`,
          )
          .iterate(scopeKey),
        this.engramParams,
      );
      this.invalidateVectorCache();
    }
  }

  private replayUsesInTx(rows: Iterable<UseReplayRow>, params: EngramParams): number {
    const clockOf = this.makeTxClockLookup();
    let count = 0;
    let current: UseReplayRow | null = null;
    let uses: string[] = [];
    const flush = (): void => {
      if (current === null) return;
      this.writeTrace(current.experience_id, replayTrace({ createdAt: current.created_at, uses, clock: clockOf(current.scope_key), params }));
      count += 1;
    };
    for (const row of rows) {
      if (row.experience_id !== current?.experience_id) {
        flush();
        current = row;
        uses = [];
      }
      uses.push(row.used_at);
    }
    flush();
    return count;
  }

  private getCachedFtsStatement(whereClause: string, scorer: FtsScorer): Statement<ExperienceHitRow, SQLQueryBindings[]> {
    const key = scorer + ":" + whereClause;
    const cached = this.ftsStmtCache.get(key);
    if (cached !== undefined) return cached;
    const stmt = this.db.query<ExperienceHitRow, SQLQueryBindings[]>(
      `WITH picked AS MATERIALIZED (${rankedFtsSql(whereClause, scorer)})
       SELECT ${EXPERIENCE_META_COLS}, ${this.factCols}
       FROM picked CROSS JOIN experiences e ON e.rowid = picked.doc ${this.factJoin}
       ORDER BY picked.weight DESC, picked.slot`,
    );
    evictOldestIfFull(this.ftsStmtCache, MAX_CACHED_FTS_STATEMENTS);
    this.ftsStmtCache.set(key, stmt);
    return stmt;
  }

  private fetchHitRowsByIds(ids: readonly string[]): ExperienceHitRow[] {
    if (ids.length === 0) return [];
    const out: ExperienceHitRow[] = [];
    for (const slice of chunked(ids)) {
      let stmt = this.inStmtCache.get(slice.length);
      if (stmt === undefined) {
        stmt = this.db.query<ExperienceHitRow, string[]>(
          `SELECT ${EXPERIENCE_META_COLS}, ${this.factCols} FROM experiences e ${this.factJoin} WHERE e.id IN (${sqlPlaceholders(slice.length)})`,
        );
        if (this.inStmtCache.size < 64) this.inStmtCache.set(slice.length, stmt);
      }
      for (const r of stmt.all(...slice)) out.push(r);
    }
    return out;
  }

  private fetchRowsByIdsMap<R extends { id: string }>(selectPrefix: string, ids: readonly string[]): Map<string, R> {
    const out = new Map<string, R>();
    for (const chunk of chunked(ids)) {
      for (const row of this.db.query<R, string[]>(`${selectPrefix} WHERE e.id IN (${sqlPlaceholders(chunk.length)})`).all(...chunk)) {
        out.set(row.id, row);
      }
    }
    return out;
  }

  private fetchFactsByIds(ids: readonly string[]): Map<string, EngramFactsRow> {
    return this.fetchRowsByIdsMap<EngramFactsRow & { id: string }>(
      `SELECT e.id, e.scope_key, e.created_at, ${this.factCols} FROM experiences e ${this.factJoin}`,
      ids,
    );
  }

  private fetchMetaByIds(ids: readonly string[]): Map<string, ExperienceMetaRow> {
    if (ids.length === 1) {
      const row = this.reads.getByIdMeta.get(ids[0]!);
      return row === null ? new Map() : new Map([[row.id, row]]);
    }
    return this.fetchRowsByIdsMap<ExperienceMetaRow>(`SELECT ${EXPERIENCE_META_COLS} FROM experiences e`, ids);
  }

  private invalidateVectorCache(): void {
    this.smallScope = undefined;
    this.vectorCacheLoaded = false;
    this.vectorBuckets.clear();
    this.vectorDimById.clear();
  }

  /** A small, complete, currently eligible bucket for one exact scope.
   * Recheck the live SQL predicate first. Never memoize a ranking, partial
   * top-k, caller-owned transaction, or mutable result of an external write. */
  private smallScope: { key: string; stamp: string; bucket: VectorBucket } | undefined;

  private smallVectorSet(
    where: string, values: SQLQueryBindings[], dim: number,
  ): VectorBucket | undefined {
    const key = JSON.stringify([where,values,dim]);
    const stamp = registryStamp(this.db);
    const cached = this.smallScope;
    if (cached?.key === key && cached.stamp === stamp) return cached.bucket;
    this.smallScope = undefined;
    // Count only through the first overflow, on a cache miss. This
    // replaces the eligibility probe and bounds the data to one MiB.
    const cap = Math.min(256,Math.floor(1_048_576/(4*dim)));
    const rows = this.db.query<{n:number},SQLQueryBindings[]>(
      `SELECT count(*) AS n FROM (SELECT 1 FROM experiences e WHERE ${where} LIMIT ?)`,
    ).get(...values,cap+1)?.n ?? 0;
    if (rows > cap) return undefined;
    const bucket = createVectorBucket(dim,rows);
    if (rows === 0) return bucket;
    const query = this.db.query<VectorCacheRow,SQLQueryBindings[]>(
      `SELECT e.id,e.domain,e.scope_key,e.sensitivity,e.outcome,e.confidence,
         e.updated_at,e.created_at,e.embedding,${this.factCols}
        FROM experiences e ${this.factJoin}
       WHERE ${where} AND length(e.embedding) = ? ORDER BY e.rowid`,
    );
    for (const row of query.iterate(...values,dim*4)) addVectorRow(bucket,row);
    this.smallScope = {key,stamp,bucket};
    return bucket;
  }

  private ensureVectorCache(ownSnapshot: boolean): void {
    // PRAGMA data_version alone misses writes through another bank on
    // this same handle. A caller-owned transaction may still roll back.
    const dv = ownSnapshot ? registryStamp(this.db) : "";
    if (ownSnapshot && this.vectorCacheLoaded && dv === this.vectorCacheDataVersion) return;
    this.vectorCacheLoaded = false;
    this.vectorBuckets.clear();
    this.vectorDimById.clear();
    for (const row of this.reads.loadVectors.iterate()) {
      const bytes = row.embedding;
      if (bytes === null || bytes.byteLength === 0 || (bytes.byteLength & 3) !== 0) continue;
      const dim = bytes.byteLength >>> 2;
      let bucket = this.vectorBuckets.get(dim);
      if (bucket === undefined) {
        bucket = createVectorBucket(dim);
        this.vectorBuckets.set(dim, bucket);
      }
      if (addVectorRow(bucket,row)) this.vectorDimById.set(row.id, dim);
    }
    this.vectorCacheDataVersion = dv;
    this.vectorCacheLoaded = true;
  }

  private upsertVectorCacheEntry(
    id: string,
    domain: string,
    scopeKey: string,
    sensitivity: MemtSensitivity,
    outcome: ExperienceOutcome,
    confidence: number,
    updatedAt: string,
    unitVector: Float32Array | null,
  ): void {
    if (!this.vectorCacheLoaded || isExperimentDomain(domain)) return;
    if (registryStamp(this.db) !== this.vectorCacheDataVersion) {
      this.invalidateVectorCache();
      return;
    }
    const updatedMs = Date.parse(updatedAt);
    const sensRank = MEMT_SENSITIVITY_ORDER[sensitivity];
    const outBit = OUTCOME_BIT[outcome];
    const prevDim = this.vectorDimById.get(id);

    if (unitVector === null) {
      if (prevDim !== undefined) {
        const bucket = this.vectorBuckets.get(prevDim);
        const idx = bucket?.indexById.get(id);
        if (bucket !== undefined && idx !== undefined) {
          writeBucketMeta(bucket, idx, bucket.domains[idx]!, bucket.scopeKeys[idx]!, sensRank, outBit, confidence, updatedMs);
        }
      }
      return;
    }

    const dim = unitVector.length;
    if (prevDim !== undefined && prevDim !== dim) this.removeVectorCacheEntry(id);
    let bucket = this.vectorBuckets.get(dim);
    if (bucket === undefined) this.vectorBuckets.set(dim, (bucket = createVectorBucket(dim)));

    const existingIdx = bucket.indexById.get(id);
    if (existingIdx !== undefined) {
      bucket.data.set(unitVector, existingIdx * dim);
      writeBucketMeta(bucket, existingIdx, domain, scopeKey, sensRank, outBit, confidence, updatedMs);
      return;
    }

    const factsRow = this.reads.factsById.get(id);
    if (factsRow === null) return;
    const idx = bucket.count;
    ensureBucketCapacity(bucket, idx + 1);
    bucket.data.set(unitVector, idx * dim);
    bucket.ids[idx] = id;
    writeBucketMeta(bucket, idx, domain, scopeKey, sensRank, outBit, confidence, updatedMs);
    bucket.facts[idx] = factsFromRow(factsRow);
    bucket.indexById.set(id, idx);
    bucket.count = idx + 1;
    this.vectorDimById.set(id, dim);
  }

  private removeVectorCacheEntry(id: string): void {
    if (!this.vectorCacheLoaded) return;
    const dim = this.vectorDimById.get(id);
    if (dim === undefined) return;
    this.vectorDimById.delete(id);
    const bucket = this.vectorBuckets.get(dim);
    const idx = bucket?.indexById.get(id);
    if (bucket === undefined || idx === undefined) return;
    bucket.indexById.delete(id);

    const lastIdx = bucket.count - 1;
    if (idx !== lastIdx) {
      const movedId = bucket.ids[lastIdx]!;
      bucket.data.copyWithin(idx * dim, lastIdx * dim, (lastIdx + 1) * dim);
      bucket.ids[idx] = movedId;
      writeBucketMeta(
        bucket, idx, bucket.domains[lastIdx]!, bucket.scopeKeys[lastIdx]!,
        bucket.sensitivityRanks[lastIdx]!, bucket.outcomeBits[lastIdx]!, bucket.confidences[lastIdx]!, bucket.updatedAtMs[lastIdx]!,
      );
      bucket.facts[idx] = bucket.facts[lastIdx]!;
      bucket.indexById.set(movedId, idx);
    }
    bucket.ids[lastIdx] = bucket.domains[lastIdx] = bucket.scopeKeys[lastIdx] = "";
    bucket.count = lastIdx;
  }

  private syncEngramFacts(ids: Iterable<string>): void {
    if (!this.vectorCacheLoaded) return;
    if (registryStamp(this.db) !== this.vectorCacheDataVersion) {
      this.invalidateVectorCache();
      return;
    }
    for (const id of ids) {
      const dim = this.vectorDimById.get(id);
      if (dim === undefined) continue;
      const bucket = this.vectorBuckets.get(dim);
      const idx = bucket?.indexById.get(id);
      if (bucket === undefined || idx === undefined) continue;
      const row = this.reads.factsById.get(id);
      if (row !== null) bucket.facts[idx] = factsFromRow(row);
    }
  }

  private removeFromDedupCache(id: string, scopeKeyHint?: string): void {
    const cacheKey = scopeKeyHint ?? this.dedupScopeKeyById.get(id);
    this.dedupScopeKeyById.delete(id);
    if (cacheKey === undefined) return;
    const entries = this.dedupScopeCache.get(cacheKey);
    if (entries === undefined) return;
    const idx = entries.findIndex((e) => e.id === id);
    if (idx >= 0) entries.splice(idx, 1);
  }

  private getScopeDedupEntries(domain: string, scopeKey: string): DedupEntry[] {
    const dv = this.db.inTransaction ? "" : registryStamp(this.db);
    if (!dv || dv !== this.dedupCacheDataVersion) {
      this.dedupScopeCache.clear();
      this.dedupScopeKeyById.clear();
      this.dedupCacheDataVersion = dv;
    }
    const cacheKey = `${domain}\0${scopeKey}`;
    const cached = this.dedupScopeCache.get(cacheKey);
    if (cached !== undefined) return cached;

    const entries: DedupEntry[] = [];
    for (const row of this.reads.scopeCandidates.all(domain, scopeKey)) {
      if (managedExperiment(domain, scopeKey, row.condition)) continue;
      const unitVector =
        row.embedding !== null && row.embedding.byteLength > 0
          ? normalizeToUnitFloat32(decodeFloat32Vector(row.embedding))
          : null;
      entries.push({
        id: row.id,
        dedupKey: row.dedup_key,
        sensitivityRank: sensitivityToRank(row.sensitivity),
        tokens: tokenizeNormalized(`${row.condition} ${row.recommendation}`),
        unitVector,
        dim: unitVector !== null ? unitVector.length : 0,
      });
      this.dedupScopeKeyById.set(row.id, cacheKey);
    }
    evictOldestIfFull(this.dedupScopeCache, MAX_DEDUP_SCOPES, (_k, evicted) => {
      for (const e of evicted) this.dedupScopeKeyById.delete(e.id);
    });
    this.dedupScopeCache.set(cacheKey, entries);
    return entries;
  }

  recordExperience(input: RecordExperienceInput): RecordExperienceResult {
    const domain = requireNonEmpty(input.domain, "experience domain");
    const scopeKey = requireNonEmpty(input.scope_key, "experience scope_key");
    const condition = requireNonEmpty(input.condition, "experience condition");
    const recommendation = requireNonEmpty(input.recommendation, "experience recommendation");
    const verification = (input.verification ?? "").trim();
    requireSensitivity(input.sensitivity, "experience sensitivity");
    const outcome: ExperienceOutcome = input.outcome ?? "observed";
    if (!isStringIn(outcome, EXPERIENCE_OUTCOMES)) throw new Error(`invalid experience outcome: ${String(outcome)}`);

    if (isExperimentDomain(input.domain)) {
      const shared = scopeKey === "sim-harnesses";
      if (input.domain !== HARNESS_EXPERIMENT_DOMAIN || input.scope_key !== scopeKey ||
          !validExperimentQuery(scopeKey) || input.sensitivity !== (shared ? "work" : "private") ||
          (shared && !managedExperiment(domain, scopeKey, condition))) {
        throw new Error("invalid experiment scope or sensitivity");
      }
    }

    const w = this.writes;
    const confidence = clampUnit(input.confidence ?? (outcome === "verified" ? 0.85 : 0.6), 0.5);
    const citations = mergeUniqueStrings([], input.citations ?? []);
    const now = input.now === undefined ? new Date().toISOString() : requireValidDate(new Date(input.now)).toISOString();
    const dedupKey = computeDedupKey(domain, scopeKey, condition, recommendation);

    const encoded = input.embedding !== undefined ? encodeAndNormalizeFloat32(input.embedding) : null;
    const embeddingBlob = encoded?.blob ?? null;
    const incomingUnit = encoded?.unit ?? null;
    const incomingDim = incomingUnit?.length ?? 0;

    const frozen = managedExperiment(domain, scopeKey, condition);
    if (frozen && recommendation !== "Experiment evidence") throw new Error("invalid experiment recommendation");
    if (domain === HARNESS_EXPERIMENT_DOMAIN) {
      let kind: unknown;
      try {
        const value: unknown = JSON.parse(verification);
        if (isPlainObject(value)) kind = value.kind;
      } catch { /* ordinary free-form verification */ }
      if ((kind === "shared" && scopeKey !== "sim-harnesses") ||
          (kind === "attempt" && scopeKey === "sim-harnesses")) {
        throw new Error("invalid experiment scope or sensitivity");
      }
    }
    const scopeEntries = frozen ? [] : this.getScopeDedupEntries(domain, scopeKey);
    const dedupCeilingRank = input.dedupSensitivityCeiling !== undefined
      ? MEMT_SENSITIVITY_ORDER[requireSensitivity(input.dedupSensitivityCeiling)] : null;
    const incomingTokens = tokenizeNormalized(`${condition} ${recommendation}`);
    const incomingTokenCount = incomingTokens.size;

    let matchedEntry: DedupEntry | null = null;
    let duplicateRow: ExperienceRow | null = null;

    for (const entry of scopeEntries) {
      if (dedupCeilingRank !== null && entry.sensitivityRank > dedupCeilingRank) continue;
      if (entry.dedupKey === dedupKey) {
        matchedEntry = entry;
        break;
      }
    }
    if (!frozen && matchedEntry === null) {
      // The digest folds case. A different scope or a note above this
      // caller's ceiling must not displace a matching older record.
      duplicateRow = this.reads.getByDedup.get(dedupKey, domain, scopeKey,
        dedupCeilingRank ?? MEMT_SENSITIVITY_ORDER.private);
    }
    if (matchedEntry === null && duplicateRow === null) {
      let bestScore = -1;
      for (const entry of scopeEntries) {
        if (dedupCeilingRank !== null && entry.sensitivityRank > dedupCeilingRank) continue;
        const entrySize = entry.tokens.size;
        const maxLen = Math.max(incomingTokenCount, entrySize);
        const minLen = Math.min(incomingTokenCount, entrySize);
        if (maxLen === 0 || minLen / maxLen >= this.nearDuplicateThreshold) {
          const jacc = jaccardSimilarity(incomingTokens, entry.tokens);
          if (jacc >= this.nearDuplicateThreshold && jacc > bestScore) {
            bestScore = jacc;
            matchedEntry = entry;
            continue;
          }
        }
        if (incomingUnit !== null && entry.unitVector !== null && entry.dim === incomingDim) {
          const sim = unitDotPackedPair(incomingUnit, 0, entry.unitVector, 0, incomingDim);
          if (sim >= this.semanticDuplicateThreshold && sim > bestScore) {
            bestScore = sim;
            matchedEntry = entry;
          }
        }
      }
    }
    if (matchedEntry !== null && duplicateRow === null) duplicateRow = this.reads.getByIdFull.get(matchedEntry.id);

    if (duplicateRow !== null) {
      if (duplicateRow.domain !== domain || duplicateRow.scope_key !== scopeKey ||
          duplicateRow.outcome === "superseded" || (dedupCeilingRank !== null &&
            sensitivityToRank(duplicateRow.sensitivity) > dedupCeilingRank)) {
        throw new Error("experience changed during deduplication");
      }
      if (managedExperiment(duplicateRow.domain, duplicateRow.scope_key, duplicateRow.condition)) {
        throw new Error("cannot merge a frozen experiment");
      }
      const mergedSensitivity = maxSensitivity(safeSensitivity(duplicateRow.sensitivity), input.sensitivity);
      const mergedCitations = mergeUniqueStrings(parseStringArrayJson(duplicateRow.citations_json), citations);
      const mergedOutcome = mergeOutcomes(duplicateRow.outcome as ExperienceOutcome, outcome);
      const mergedConfidence =
        outcome === "failed"
          ? clampUnit(Math.min(duplicateRow.confidence, confidence) * 0.85, 0.5)
          : clampUnit(Math.min(1, Math.max(duplicateRow.confidence, confidence) + 0.05), 0.5);
      const mergedVerification = verification.length > duplicateRow.verification.length ? verification : duplicateRow.verification;
      const mergedUseCount = duplicateRow.use_count + 1;
      const { blob: mergedEmbedding, unit: mergedUnit } = blendCentroid(
        duplicateRow.embedding, incomingUnit, duplicateRow.use_count, embeddingBlob,
      );
      const { id: dupId, domain: dupDomain, scope_key: dupScope, condition: dupCondition, recommendation: dupRec } = duplicateRow;

      const expected = duplicateRow;
      const membership = this.writeTransaction(() => {
        const live = this.reads.getByIdFull.get(dupId);
        if (!live || live.domain !== domain || live.scope_key !== scopeKey ||
            live.updated_at !== expected.updated_at || live.outcome !== expected.outcome ||
            live.sensitivity !== expected.sensitivity || live.dedup_key !== expected.dedup_key ||
            live.verification !== expected.verification || live.citations_json !== expected.citations_json) {
          throw new Error("experience changed during deduplication");
        }
        if (input.allowEvidence && (!admitsEvidence(input.allowEvidence, live.citations_json) ||
            !input.allowEvidence({citations:mergedCitations}))) throw new Error("experience unavailable");
        const storedCitations = JSON.stringify(mergedCitations);
        const membership = live.sensitivity !== mergedSensitivity || live.verification !== mergedVerification ||
          live.outcome !== mergedOutcome || live.citations_json !== storedCitations
          ? this.invalidateMembership(live, now, input.dedupSensitivityCeiling, input.allowEvidence)
          : live.internalized_in_snapshot;
        if (w.updateExp.run(
          mergedSensitivity, mergedVerification, mergedOutcome, storedCitations,
          mergedConfidence, mergedUseCount, mergedEmbedding, now, dupId,
        ).changes !== 1) throw new Error("experience changed during deduplication");
        w.deleteFts.run(dupId);
        w.insertFts.run(dupId, dupDomain, dupScope, dupCondition, dupRec, mergedVerification);
        w.indexSources(dupId, citations);
        this.markLivedHour(dupScope, now);
        return membership;
      })();

      if (matchedEntry !== null) {
        matchedEntry.sensitivityRank = MEMT_SENSITIVITY_ORDER[mergedSensitivity];
        if (mergedUnit !== null) {
          matchedEntry.unitVector = mergedUnit;
          matchedEntry.dim = mergedUnit.length;
        }
      }
      if (mergedOutcome === "superseded") this.removeFromDedupCache(dupId, `${domain}\0${scopeKey}`);
      this.upsertVectorCacheEntry(dupId, dupDomain, dupScope, mergedSensitivity, mergedOutcome, mergedConfidence, now, mergedUnit);
      if (this.engramSchema && mergedSensitivity !== duplicateRow.sensitivity) {
        this.syncEngramFacts([
          dupId,
          ...w.neighbours.all(dupId, dupId).map((r) => r.id),
          ...w.outcompetedBy.all(dupId).map((r) => r.id),
        ]);
      }

      return {
        experience: makeExperienceRecord({
          id: dupId, domain: dupDomain, scope_key: dupScope, sensitivity: mergedSensitivity,
          condition: dupCondition, recommendation: dupRec, verification: mergedVerification,
          outcome: mergedOutcome, citations: mergedCitations, confidence: mergedConfidence,
          use_count: mergedUseCount, internalized_in_snapshot: membership,
          has_embedding: mergedEmbedding !== null && mergedEmbedding.byteLength > 0,
          created_at: duplicateRow.created_at, updated_at: now,
        }),
        deduplicated: true,
        mergedIntoId: dupId,
      };
    }

    const id = input.id?.trim() || generatePrefixedId("exp");
    const outer = !this.db.inTransaction;
    const publishConditions = this.writeTransaction(() => {
      if (input.allowEvidence && !input.allowEvidence({citations})) throw new Error("experience unavailable");
      const afterInsert = frozen ? checkNewCondition(this.db,scopeKey,condition,outer) : null;
      w.insertExp.run(
        id, domain, scopeKey, input.sensitivity, condition, recommendation,
        verification, outcome, JSON.stringify(citations), confidence, embeddingBlob,
        dedupKey, now, now, 0,
      );
      // A withdrawal or erasure may have happened since the helper read
      // its inputs. Check inside the same writer transaction as the insert.
      if (frozen && scopeKey === "sim-harnesses" &&
          !supportedLessonIds(this.db, {onlyId:id,allowEvidence:input.allowEvidence}).includes(id)) {
        throw new Error("experiment has no valid support");
      }
      w.insertFts.run(id, domain, scopeKey, condition, recommendation, verification);
      w.indexSources(id, citations);
      this.markLivedHour(scopeKey, now);
      return afterInsert;
    })();
    publishConditions?.();

    if (!frozen && outcome !== "superseded") {
      const cacheKey = `${domain}\0${scopeKey}`;
      scopeEntries.unshift({
        id, dedupKey, sensitivityRank: MEMT_SENSITIVITY_ORDER[input.sensitivity],
        tokens: incomingTokens, unitVector: incomingUnit, dim: incomingDim,
      });
      this.dedupScopeKeyById.set(id, cacheKey);
      if (scopeEntries.length > MAX_DEDUP_ENTRIES_PER_SCOPE) {
        const dropped = scopeEntries.pop();
        if (dropped !== undefined) this.dedupScopeKeyById.delete(dropped.id);
      }
    }
    if (incomingUnit !== null) {
      this.upsertVectorCacheEntry(id, domain, scopeKey, input.sensitivity, outcome, confidence, now, incomingUnit);
    }

    return {
      experience: makeExperienceRecord({
        id, domain, scope_key: scopeKey, sensitivity: input.sensitivity,
        condition, recommendation, verification, outcome, citations, confidence,
        use_count: 0, internalized_in_snapshot: null,
        has_embedding: embeddingBlob !== null && embeddingBlob.byteLength > 0,
        created_at: now, updated_at: now,
      }),
      deduplicated: false,
    };
  }

  experimentHistory(input: ExperimentQuery): ExperimentWindow {
    return experimentHistory(this.db, input);
  }

  searchExperiences(input: SearchExperiencesInput): ExperienceSearchHit[] {
    if ((input.domain?.trim() === HARNESS_EXPERIMENT_DOMAIN || input.queryVector?.length || input.allowEvidence) && !this.db.inTransaction) {
      return this.db.transaction(() => this.searchInSnapshot(input,true)).deferred();
    }
    return this.searchInSnapshot(input,false);
  }

  private searchInSnapshot(input: SearchExperiencesInput, ownSnapshot: boolean): ExperienceSearchHit[] {
    const ceiling = requireSensitivity(input.sensitivityCeiling);
    const limit = clampInt(input.limit, 10, 1, 100);
    const rrfK = input.rrfK ?? 60;
    const diversityLambda = clampUnit(input.diversityLambda ?? 0.68, 0.68);
    const nowMs = requireValidDate(input.now ?? new Date()).getTime();
    const params = resolveEngramParams(input.engramParams, this.engramParams);
    const clockOf = this.livedClocks();
    const traceOf = (id: string, facts: EngramFacts): EngramTrace =>
      projectFacts(this.admittedFacts(id, facts, input.allowEvidence), clockOf(facts.scopeKey), nowMs, params);
    const ceilingRank = MEMT_SENSITIVITY_ORDER[ceiling];
    const allowedOutcomes = input.outcomes ?? DEFAULT_SEARCH_OUTCOMES;
    if (allowedOutcomes.length === 0) return [];

    let outcomeMask = 0;
    for (const o of allowedOutcomes) outcomeMask |= OUTCOME_BIT[o] ?? 0;
    const domainFilter = input.domain?.trim() || null;
    const scopeFilter = input.scopeKey?.trim() || null;
    const includeTrials = includeExperiments(domainFilter, scopeFilter);
    // Only ids from the exact eligibility query enter scoped buckets.
    // Re-check the hydrated record as well, even for cached ordinary vectors.
    const eligibleNow = (row: ExperienceMetaRow): boolean =>
      isRowWithinCeiling(row.sensitivity, ceiling) && (outcomeToBit(row.outcome) & outcomeMask) !== 0 &&
      (domainFilter === null || domainFilter === row.domain) &&
      (scopeFilter === null || scopeFilter === row.scope_key) &&
      (includeTrials ? row.domain === HARNESS_EXPERIMENT_DOMAIN && row.outcome !== "superseded" &&
        row.sensitivity === (scopeFilter === "sim-harnesses" ? "work" : "private") : !isExperimentDomain(row.domain));

    const { clauses: baseFilters, params: baseParams } = buildExperienceFilter(this.db, "e", {
      sensitivityCeiling: ceiling,
      outcomes: allowedOutcomes,
      allowEvidence: input.allowEvidence,
      domain: domainFilter,
      scopeKey: scopeFilter,
    });
    const whereClause = baseFilters.join(" AND ");
    // Probe the same predicate as ranking. An unrelated scope may have
    // millions of keyword hits or vectors, and none are eligible here.
    if (domainFilter === HARNESS_EXPERIMENT_DOMAIN && !includeTrials) return [];
    const scopedVectors = includeTrials || input.allowEvidence !== undefined;
    let compact: VectorBucket | undefined;
    const width = input.queryVector?.length ?? 0;
    if (ownSnapshot && scopedVectors && width > 0 && width <= 16_384) {
      compact = this.smallVectorSet(whereClause,baseParams,width);
      if (compact?.capacity === 0) return [];
    } else if (domainFilter !== null && scopeFilter !== null &&
        this.db.query(`SELECT 1 FROM experiences e WHERE ${whereClause} LIMIT 1`).get(...baseParams) === null) return [];

    const bm25RankById = new Map<string, number>();
    const lexicalCoverageById = new Map<string, number>();
    const rowById = new Map<string, ExperienceHitRow>();
    const terms = analyzeQueryForFts5(input.query);

    if (terms.length > 0) {
      // Each ASCII letter or digit requires at least one source byte under
      // unicode61. Phrases and non-ASCII spellings take the full matcher.
      const minBytes = Math.min(16, ...terms.map(t => /^[a-z0-9]+$/.test(t.raw) ? (t.stem ?? t.raw).length : 0));
      const projectedLessons = includeTrials && scopeFilter === "sim-harnesses";
      const mayNeedIdf = terms.length > 1 || terms[0]!.stem !== null;
      if (!projectedLessons && mayNeedIdf && this.ftsHasLn === undefined) {
        this.ftsHasLn = this.db.query("SELECT 1 FROM pragma_function_list WHERE name='ln' AND narg=1").get() !== null;
      }
      const runFtsSafe = (mode: "AND" | "OR", cap: number): ExperienceHitRow[] => {
        for (const smart of [true, false]) {
          const expr = matchingExpressions(terms, mode, smart);
          const scorer = expr.length === 1 ? "single" : this.ftsHasLn ? "native" : "portable";
          const ftsStmt = this.getCachedFtsStatement(whereClause, scorer);
          const bindings = [expr.length === 1 ? expr[0]! : JSON.stringify(expr), ...baseParams];
          try {
            if (scorer !== "portable") return ftsStmt.all(minBytes, ...bindings, cap);
            return ftsStmt.all(minBytes, ...bindings, portableIdf(this.db, whereClause, bindings), cap);
          } catch {
            // fall back from smart prefix syntax to quoted literals
          }
        }
        return [];
      };

      const lexicalCandidates: {
        readonly row: ExperienceHitRow;
        readonly isAndTier: boolean;
        readonly rawOrder: number;
        readonly coverage: number;
        readonly exactRatio: number;
      }[] = [];
      const seenLex = new Set<string>();
      const ingestLexical = (rows: readonly ExperienceHitRow[], isAndTier: boolean): void => {
        for (let i = 0; i < rows.length; i += 1) {
          const row = rows[i]!;
          if (seenLex.has(row.id) || !isRowWithinCeiling(row.sensitivity, ceiling)) continue;
          seenLex.add(row.id);
          lexicalCandidates.push({ row, isAndTier, rawOrder: i, ...computeLexicalCoverage(row, terms) });
        }
      };

      if (projectedLessons) {
        // Historical postings include private support tokens. Even a yes/no
        // exact match against them would identify the originating experiment.
        const eligible = this.db.query<ExperienceHitRow, SQLQueryBindings[]>(
          `SELECT ${EXPERIENCE_META_COLS}, ${this.factCols} FROM experiences e ${this.factJoin}
            WHERE ${whereClause} ORDER BY e.updated_at DESC, e.id ASC`,
        );
        const cap = Math.max(24,limit * 4);
        for (const row of eligible.iterate(...baseParams)) {
          const match = lessonCoverage(row, terms);
          if (!match.coverage) continue;
          lexicalCandidates.push({row,rawOrder:0,isAndTier:match.coverage===1,...match});
          if (lexicalCandidates.length >= 2*cap) {
            lexicalCandidates.sort((a,b) => b.coverage-a.coverage || b.exactRatio-a.exactRatio);
            lexicalCandidates.length = cap;
          }
        }
      } else {
        const readTiers = () => {
          ingestLexical(runFtsSafe("AND", Math.min(80, Math.max(limit * 4, 24))), true);
          const orThreshold = input.queryVector && input.queryVector.length > 0 ? Math.min(limit, 3) : Math.max(limit * 2, 10);
          if (lexicalCandidates.length < orThreshold && terms.length > 1) {
            ingestLexical(runFtsSafe("OR", Math.min(48, Math.max(limit * 4, 20))), false);
          }
        };
        // A portable scorer reads phrase counts separately. Keep both tiers
        // and their weights on one revision even when a writer commits.
        if (mayNeedIdf && !this.ftsHasLn && !this.db.inTransaction) this.db.transaction(readTiers).deferred();
        else readTiers();
      }

      lexicalCandidates.sort((a, b) => {
        if (a.isAndTier !== b.isAndTier) return a.isAndTier ? -1 : 1;
        const diff =
          (1 / (20 + b.rawOrder) + b.coverage * 0.045 + b.exactRatio * 0.012) -
          (1 / (20 + a.rawOrder) + a.coverage * 0.045 + a.exactRatio * 0.012);
        return diff !== 0 ? diff : a.rawOrder - b.rawOrder;
      });
      for (let i = 0; i < lexicalCandidates.length; i += 1) {
        const cand = lexicalCandidates[i]!;
        bm25RankById.set(cand.row.id, i + 1);
        lexicalCoverageById.set(cand.row.id, cand.coverage);
        rowById.set(cand.row.id, cand.row);
      }
    }

    const vectorRankById = new Map<string, number>();
    const cosineById = new Map<string, number>();
    let activeVectorBucket: VectorBucket | null = null;

    if (input.queryVector !== undefined && input.queryVector.length > 0) {
      const queryUnit = normalizeToUnitFloat32(input.queryVector);
      if (queryUnit !== null) {
        const dim = queryUnit.length;
        const vecCap = Math.min(128, Math.max(limit * 6, 32));
        const topIds: string[] = [];
        const topSims: number[] = [];
        let minSim = 0;
        function offer(id: string, sim: number): void {
          if (sim <= minSim) return;
          if (topSims.length < vecCap) {
            let lo = 0, hi = topSims.length;
            while (lo < hi) {
              const mid = (lo + hi) >>> 1;
              if (topSims[mid]! >= sim) lo = mid + 1;
              else hi = mid;
            }
            topSims.splice(lo, 0, sim);
            topIds.splice(lo, 0, id);
            if (topSims.length === vecCap) minSim = topSims[vecCap - 1]!;
          } else {
            let pos = vecCap - 1;
            while (pos > 0 && topSims[pos - 1]! < sim) {
              topSims[pos] = topSims[pos - 1]!;
              topIds[pos] = topIds[pos - 1]!;
              pos -= 1;
            }
            topSims[pos] = sim;
            topIds[pos] = id;
            minSim = topSims[vecCap - 1]!;
          }
        }
        let bucket: VectorBucket | undefined;
        if (scopedVectors && compact === undefined) {
          // A scoped lookup must never populate the process-wide cache.
          // Rank only visible same-width rows. Keep one scratch vector,
          // then hydrate the bounded union used in scoring and diversity.
          const scratch = new Float32Array(dim);
          const scan = this.db.query<{id:string;embedding:Uint8Array}, SQLQueryBindings[]>(
            `SELECT e.id,e.embedding FROM experiences e
             WHERE ${whereClause} AND length(e.embedding)=? ORDER BY e.rowid`,
          );
          for (const row of scan.iterate(...baseParams,dim*4)) {
            if (decodeAndNormalizeInto(row.embedding,scratch,0,dim)) {
              offer(row.id,unitDotPackedPair(queryUnit,0,scratch,0,dim));
            }
          }
          const chosenIds = new Set([...topIds,...rowById.keys()]);
          if (chosenIds.size) {
            bucket = createVectorBucket(dim,chosenIds.size);
            const hydrate = this.db.query<VectorCacheRow,[string,number]>(
              `SELECT e.id, e.domain, e.scope_key, e.sensitivity, e.outcome, e.confidence,
                e.updated_at, e.created_at, e.embedding, ${this.factCols}
               FROM experiences e ${this.factJoin}
               WHERE e.id IN (SELECT value FROM json_each(?)) AND length(e.embedding)=?`,
            );
            for (const row of hydrate.iterate(JSON.stringify([...chosenIds]),dim*4)) addVectorRow(bucket,row);
          }
        } else {
          if (scopedVectors) {
            bucket = compact;
          } else {
            this.ensureVectorCache(ownSnapshot);
            bucket = this.vectorBuckets.get(dim);
          }
          if (bucket) {
            const {count,data,ids,domains,scopeKeys,sensitivityRanks,outcomeBits} = bucket;
            for (let i=0; i<count; i+=1) {
              if (sensitivityRanks[i]! > ceilingRank || (outcomeBits[i]! & outcomeMask)===0) continue;
              if (domainFilter !== null && domains[i] !== domainFilter) continue;
              if (scopeFilter !== null && scopeKeys[i] !== scopeFilter) continue;
              offer(ids[i]!,unitDotPackedPair(queryUnit,0,data,i*dim,dim));
            }
          }
        }
        if (bucket !== undefined && bucket.count > 0) {
          activeVectorBucket = bucket;
          const {data} = bucket;

          // Pure-vector fast path: score + MMR fully in memory, hydrating only final `limit` rows.
          if (terms.length === 0) {
            const pureCandidates = topIds
              .map((id, i) => ({ id, bIdx: bucket.indexById.get(id), cos: topSims[i]!, vectorRank: i + 1 }))
              .filter((x): x is { id: string; bIdx: number; cos: number; vectorRank: number } => x.bIdx !== undefined)
              .map(({ id, bIdx, cos, vectorRank }) => ({
                id,
                bucketIdx: bIdx,
                relevance: fusedRelevance(null, 0, vectorRank, cos, rrfK),
                confidence: bucket.confidences[bIdx]!,
                outcome: outcomeFromBit(bucket.outcomeBits[bIdx]!),
                trace: traceOf(id, bucket.facts[bIdx]!),
                vectorRank,
                cos,
                updatedAtMs: bucket.updatedAtMs[bIdx]!,
              }));
            const pureScores = scoreCandidates(pureCandidates, params);
            const scoredPure = pureCandidates
              .map((c, i) => ({ ...c, score: pureScores[i]! }))
              .sort((a, b) => (b.score !== a.score ? b.score - a.score : b.updatedAtMs - a.updatedAtMs));

            let chosenPure = scoredPure.slice(0, limit);
            if (diversityLambda < 1 && scoredPure.length > 1 && limit > 1) {
              const pool = scoredPure.slice(0, Math.min(scoredPure.length, Math.max(limit * 4, 24)));
              chosenPure = selectMmrIndices(
                pool.length,
                limit,
                diversityLambda,
                (i) => pool[i]!.score,
                (i, j) => Math.max(0, unitDotPackedPair(data, pool[i]!.bucketIdx * dim, data, pool[j]!.bucketIdx * dim, dim)),
              ).map((idx) => pool[idx]!);
            }

            // The score and trace already came from the same bucket.
            // Avoid joining the graph a second time for the response text.
            const hydrated = this.fetchMetaByIds(chosenPure.map(c => c.id));
            for (const [id,row] of hydrated) {
              if (!eligibleNow(row)) hydrated.delete(id);
            }
            return chosenPure
              .filter((item) => hydrated.has(item.id))
              .map((item) => ({
                experience: recalled(hydrated.get(item.id)!),
                score: item.score,
                bm25Rank: null,
                vectorRank: item.vectorRank,
                cosineSimilarity: item.cos,
                trace: item.trace,
              }));
          }

          const missingIds: string[] = [];
          for (let i = 0; i < topIds.length; i += 1) {
            const id = topIds[i]!;
            vectorRankById.set(id, i + 1);
            cosineById.set(id, topSims[i]!);
            if (!rowById.has(id)) missingIds.push(id);
          }
          if (missingIds.length > 0) {
            for (const row of this.fetchHitRowsByIds(missingIds)) {
              if (eligibleNow(row)) rowById.set(row.id, row);
            }
          }
        }
      }
    }

    if (terms.length === 0 && input.queryVector === undefined) {
      const fallbackRows = this.db
        .query<ExperienceHitRow, SQLQueryBindings[]>(
          `SELECT ${EXPERIENCE_META_COLS}, ${this.factCols}
           FROM (
             SELECT e.id AS id, e.confidence AS c, e.use_count AS u, e.updated_at AS t
             FROM experiences e WHERE ${whereClause}
             ORDER BY e.confidence DESC, e.use_count DESC, e.updated_at DESC LIMIT ?
           ) m JOIN experiences e ON e.id = m.id ${this.factJoin}
           ORDER BY m.c DESC, m.u DESC, m.t DESC`,
        )
        .all(...baseParams, limit);
      const fallback = fallbackRows.map((row, index) => ({
        row,
        relevance: 1 / (rrfK + index + 1),
        confidence: row.confidence,
        outcome: row.outcome,
        trace: traceOf(row.id, factsFromRow(row)),
      }));
      const scores = scoreCandidates(fallback, params);
      return fallback
        .map((c, i) => ({
          experience: recalled(c.row),
          score: scores[i]!,
          bm25Rank: null,
          vectorRank: null,
          cosineSimilarity: null,
          trace: c.trace,
        }))
        .sort((a, b) => b.score - a.score);
    }

    const candidates: (ScoreInput & {
      readonly row: ExperienceHitRow;
      readonly bm25Rank: number | null;
      readonly vectorRank: number | null;
      readonly cosineSimilarity: number | null;
    })[] = [];
    for (const [id, row] of rowById.entries()) {
      if (!eligibleNow(row)) continue;
      const bm25Rank = bm25RankById.get(id) ?? null;
      const vectorRank = vectorRankById.get(id) ?? null;
      const cos = cosineById.get(id) ?? null;
      candidates.push({
        row,
        relevance: fusedRelevance(bm25Rank, lexicalCoverageById.get(id) ?? 0, vectorRank, cos, rrfK),
        confidence: row.confidence,
        outcome: row.outcome,
        trace: traceOf(row.id, factsFromRow(row)),
        bm25Rank,
        vectorRank,
        cosineSimilarity: cos,
      });
    }
    const candidateScores = scoreCandidates(candidates, params);
    const scoredHits = candidates
      .map((c, i) => ({
        row: c.row,
        score: candidateScores[i]!,
        bm25Rank: c.bm25Rank,
        vectorRank: c.vectorRank,
        cosineSimilarity: c.cosineSimilarity,
        trace: c.trace,
      }))
      .sort((a, b) => (b.score !== a.score ? b.score - a.score : b.row.updated_at.localeCompare(a.row.updated_at)));

    const selectedMeta =
      diversityLambda >= 1 || scoredHits.length <= 1 || limit <= 1
        ? scoredHits.slice(0, limit)
        : this.applyMmrDiversityMeta(scoredHits, limit, diversityLambda, activeVectorBucket);
    return selectedMeta.map((h) => ({
      experience: recalled(h.row),
      score: h.score,
      bm25Rank: h.bm25Rank,
      vectorRank: h.vectorRank,
      cosineSimilarity: h.cosineSimilarity,
      trace: h.trace,
    }));
  }

  private applyMmrDiversityMeta<T extends { readonly row: ExperienceMetaRow; readonly score: number }>(
    sortedHits: readonly T[],
    limit: number,
    lambda: number,
    bucket: VectorBucket | null,
  ): T[] {
    const pool = sortedHits.slice(0, Math.min(sortedHits.length, Math.max(limit * 4, 24)));
    const vecIndices = Int32Array.from(pool, (h) => bucket?.indexById.get(h.row.id) ?? -1);
    const tokenSets: (Set<string> | null)[] = new Array(pool.length).fill(null);
    const dim = bucket?.dim ?? 0;
    const tokensOf = (i: number): Set<string> =>
      (tokenSets[i] ??= tokenizeNormalized(`${pool[i]!.row.condition} ${pool[i]!.row.recommendation}`));

    return selectMmrIndices(pool.length, limit, lambda, (i) => pool[i]!.score, (i, j) => {
      const vi = vecIndices[i]!, vj = vecIndices[j]!;
      if (bucket !== null && vi >= 0 && vj >= 0) {
        return Math.max(0, unitDotPackedPair(bucket.data, vi * dim, bucket.data, vj * dim, dim));
      }
      return jaccardSimilarity(tokensOf(i), tokensOf(j));
    }).map((idx) => pool[idx]!);
  }

  private visibleIds(ids: readonly string[], visibility: EngramVisibility): Set<string> {
    if (ids.length === 0) return new Set();
    const { clauses, params } = buildExperienceFilter(this.db, "e", { ...visibility, onlyIds: ids });
    const found = this.db.query<{ id: string }, SQLQueryBindings[]>(`
      SELECT e.id FROM experiences e WHERE ${clauses.join(" AND ")}`
    ).all(...params);
    return new Set(found.map(r => r.id));
  }

  recordOutcome(id: string, outcome: ExperienceOutcome, options?: MarkOutcomeOptions): ExperienceRecord | null;
  recordOutcome(input: RecordSessionOutcomeInput): RecordSessionOutcomeResult;
  recordOutcome(
    idOrInput: string | RecordSessionOutcomeInput,
    outcome?: ExperienceOutcome,
    options: MarkOutcomeOptions = {},
  ): ExperienceRecord | null | RecordSessionOutcomeResult {
    if (typeof idOrInput !== "string") {
      return this.recordSessionOutcome(idOrInput);
    }
    if (outcome === undefined || !isStringIn(outcome, EXPERIENCE_OUTCOMES)) {
      throw new Error(`invalid outcome: ${String(outcome)}`);
    }
    const id = idOrInput;
    const existing = this.reads.getByIdMeta.get(id);
    if (existing === null) return null;

    const w = this.writes;
    const now = options.now === undefined ? new Date().toISOString() : requireValidDate(new Date(options.now)).toISOString();
    const nextConfidence =
      options.confidence !== undefined
        ? clampUnit(options.confidence, 0.5)
        : outcome === "verified"
          ? clampUnit(Math.max(existing.confidence, 0.85), 0.5)
          : outcome === "failed"
            ? clampUnit(existing.confidence * 0.6, 0.5)
            : existing.confidence;
    const nextVerification = options.verification !== undefined ? options.verification.trim() : existing.verification;
    const existingCitations = parseStringArrayJson(existing.citations_json);
    const nextCitations = options.addCitations !== undefined ? mergeUniqueStrings(existingCitations, options.addCitations) : existingCitations;
    const usedAt = new Date(timestampMs(now)).toISOString();
    const sessionKey =
      options.incrementUseCount === true ? normalizeSessionKey(options.sessionKey ?? `verify:${usedAt.slice(0, 10)}`) : null;

    let outcompeted: readonly string[] = [];
    let retiredLessons = false;
    let membership = existing.internalized_in_snapshot;
    const reinforced = this.writeTransaction((): boolean | null => {
      if (options.visibility !== undefined) {
        if (!this.visibleIds([id], options.visibility).has(id) ||
            (options.visibility.allowEvidence && !options.visibility.allowEvidence({citations:nextCitations}))) return null;
      }
      const live = this.reads.getByIdMeta.get(id);
      const managed = managedExperiment(existing.domain, existing.scope_key, existing.condition);
      if (!live || live.domain !== existing.domain || live.scope_key !== existing.scope_key ||
          live.sensitivity !== existing.sensitivity || live.condition !== existing.condition ||
          live.recommendation !== existing.recommendation || live.verification !== existing.verification ||
          live.outcome !== existing.outcome || live.citations_json !== existing.citations_json) {
        if (managed && !options.visibility) throw new Error("experiment changed during evaluation");
        return null;
      }
      if (managed) {
        const retiring = outcome === "superseded" && nextVerification === existing.verification &&
          nextCitations.length === existingCitations.length;
        if (retiring && existing.sensitivity === "private" && existing.scope_key !== "sim-harnesses" &&
            existing.outcome === "observed") {
          // Resolve actual support before retiring the source. Never retire
          // unrelated work, even if a note contains the same opaque tag.
          const links = supportedLessonIds(this.db, {sourceCondition:existing.condition});
          if (links.length > 0) {
            this.db.query(`UPDATE experiences SET outcome = 'superseded', updated_at = ?
                WHERE id IN (SELECT value FROM json_each(?))
                  AND domain = 'harness-sim' AND scope_key = 'sim-harnesses'
                  AND sensitivity = 'work' AND outcome = 'verified'`).run(now, JSON.stringify(links));
            this.markLivedHour("sim-harnesses", now);
            retiredLessons = true;
          }
        }
        if (!retiring) {
          if (existing.outcome !== "observed") throw new Error("experiment result is frozen");
          requireCompletion(existing.verification, nextVerification, outcome, nextCitations);
        }
      }
      // Retirement can be requested for a note whose original citations
      // cannot be parsed. Never turn a withheld citation into an empty list.
      const storedCitations = options.addCitations?.length ? JSON.stringify(nextCitations) : existing.citations_json;
      membership = live.outcome !== outcome || live.verification !== nextVerification || live.citations_json !== storedCitations
        ? this.invalidateMembership(live, now, options.visibility?.sensitivityCeiling, options.visibility?.allowEvidence)
        : live.internalized_in_snapshot;
      if (w.updateOutcome.run(outcome, nextConfidence, nextVerification, storedCitations, now, id).changes !== 1) {
        throw new Error("experience changed during correction");
      }
      w.deleteFts.run(id);
      w.insertFts.run(id, existing.domain, existing.scope_key, existing.condition, existing.recommendation, nextVerification);
      if (options.addCitations && options.addCitations.length > 0) w.indexSources(id, options.addCitations);
      this.markLivedHour(existing.scope_key, now);
      if (sessionKey === null || !this.reinforceInTx(id, existing.created_at, sessionKey, usedAt, this.loadScopeClock(existing.scope_key))) {
        return false;
      }
      outcompeted = this.interfereInTx(id, sessionKey, usedAt);
      return true;
    })();

    if (reinforced === null) return null;
    // FTS contains no outcome. Frozen rows do not enter fuzzy dedup.
    // Rebuild any already materialized vector metadata after a cascade.
    if (retiredLessons) this.invalidateVectorCache();
    const sens = safeSensitivity(existing.sensitivity);
    this.upsertVectorCacheEntry(id, existing.domain, existing.scope_key, sens, outcome, nextConfidence, now, null);
    if (reinforced) this.syncEngramFacts([id, ...outcompeted]);
    if (outcome === "superseded") this.removeFromDedupCache(id, `${existing.domain}\0${existing.scope_key}`);

    return makeExperienceRecord({
      id: existing.id,
      domain: existing.domain,
      scope_key: existing.scope_key,
      sensitivity: sens,
      condition: existing.condition,
      recommendation: existing.recommendation,
      verification: nextVerification,
      outcome,
      citations: nextCitations,
      confidence: nextConfidence,
      use_count: existing.use_count + (reinforced ? 1 : 0),
      internalized_in_snapshot: membership,
      has_embedding: existing.has_embedding !== 0,
      created_at: existing.created_at,
      updated_at: now,
    });
  }

  markVerified(id: string, options: MarkOutcomeOptions = {}): ExperienceRecord | null {
    return this.recordOutcome(id, "verified", { ...options, incrementUseCount: options.incrementUseCount ?? true });
  }

  private outcomeRowsForExperienceInTx(
    experienceId: string,
    visibility: EngramVisibility,
  ): JoinedOutcomeStatRow[] {
    if (!this.outcomeSchema) return [];
    const allowed = allowedSensitivitiesForCeiling(visibility.sensitivityCeiling);
    const domain = visibility.domain?.trim() || null;
    const scopeKey = visibility.scopeKey?.trim() || null;
    const includeTrials = includeExperiments(domain, scopeKey);
    if (domain === HARNESS_EXPERIMENT_DOMAIN && !includeTrials) return [];
    const clauses: string[] = [
      "l.experience_id = ?",
      "l.effect != 'neutral'",
      `o.sensitivity IN (${sqlPlaceholders(allowed.length)})`,
    ];
    const params: SQLQueryBindings[] = [experienceId, ...allowed];
    if (includeTrials) {
      if (!validExperimentQuery(scopeKey!)) return [];
      if (scopeKey !== "sim-harnesses") {
        if (visibility.sensitivityCeiling !== "private") return [];
        clauses.push("o.domain = ?", "o.scope_key = ?", "o.sensitivity = 'private'");
      } else {
        if (visibility.sensitivityCeiling === "public") return [];
        clauses.push("o.domain = ?", "o.scope_key = ?", "o.sensitivity != 'public'");
      }
      params.push(HARNESS_EXPERIMENT_DOMAIN, scopeKey!);
    } else {
      clauses.push(ordinaryDomainSql("o"));
      if (domain !== null) {
        clauses.push("(o.domain = '' OR o.domain = ?)");
        params.push(domain);
      }
      if (scopeKey !== null) {
        clauses.push("(o.scope_key = '' OR o.scope_key = ?)");
        params.push(scopeKey);
      }
    }
    const rows = this.db
      .query<JoinedOutcomeStatRow, SQLQueryBindings[]>(
        `SELECT o.session_key, o.outcome_kind, l.effect, l.recorded_at, o.evidence_refs_json, o.domain, o.scope_key
         FROM engram_outcome_links l
         JOIN engram_session_outcomes o ON o.id = l.outcome_id
         WHERE ${clauses.join(" AND ")}
         ORDER BY l.recorded_at ASC, o.id ASC`,
      )
      .all(...params);
    if (!visibility.allowEvidence) return rows;
    return rows.filter((r) => admitsEvidence(visibility.allowEvidence!, r.evidence_refs_json));
  }

  private outcomeSummaryFromStatRows(
    row: Pick<ExperienceMetaRow, "id" | "domain" | "scope_key" | "condition" | "outcome" | "confidence">,
    statRows: readonly JoinedOutcomeStatRow[],
    policy: OutcomePromotionPolicy,
    override?: { readonly outcome?: ExperienceOutcome; readonly confidence?: number },
  ): EngramOutcomeSummary {
    let verifiedWins = 0;
    let userCorrections = 0;
    let regressions = 0;
    let rejectedDrafts = 0;
    const winSessions = new Set<string>();
    let lastOutcomeKind: SessionOutcomeKind | null = null;
    let lastOutcomeAt: string | null = null;

    for (const s of statRows) {
      if (s.outcome_kind === "verified_win") {
        verifiedWins += 1;
        winSessions.add(s.session_key);
      } else if (s.outcome_kind === "user_correction") {
        userCorrections += 1;
      } else if (s.outcome_kind === "regression") {
        regressions += 1;
      } else if (s.outcome_kind === "rejected_draft") {
        rejectedDrafts += 1;
      }
      if (lastOutcomeAt === null || s.recorded_at >= lastOutcomeAt) {
        lastOutcomeAt = s.recorded_at;
        lastOutcomeKind = s.outcome_kind as SessionOutcomeKind;
      }
    }

    return evaluatePromotionEligibility(
      {
        experienceId: row.id,
        outcome: override?.outcome ?? (row.outcome as ExperienceOutcome),
        confidence: override?.confidence ?? row.confidence,
        isFrozenExperiment: managedExperiment(row.domain, row.scope_key, row.condition),
        verifiedWins,
        distinctWinSessions: winSessions.size,
        userCorrections,
        regressions,
        rejectedDrafts,
        lastOutcomeKind,
        lastOutcomeAt,
      },
      policy,
    );
  }

  private outcomeSummaryFromRowInTx(
    row: Pick<ExperienceMetaRow, "id" | "domain" | "scope_key" | "condition" | "outcome" | "confidence">,
    visibility: EngramVisibility,
    policy: OutcomePromotionPolicy,
    override?: { readonly outcome?: ExperienceOutcome; readonly confidence?: number },
  ): EngramOutcomeSummary {
    return this.outcomeSummaryFromStatRows(
      row,
      this.outcomeRowsForExperienceInTx(row.id, visibility),
      policy,
      override,
    );
  }

  private isSessionOutcomeVisible(row: SessionOutcomeRow, visibility: EngramVisibility): boolean {
    if (!isRowWithinCeiling(row.sensitivity, visibility.sensitivityCeiling)) return false;
    if (visibility.allowEvidence && !admitsEvidence(visibility.allowEvidence, row.evidence_refs_json)) return false;
    const domain = visibility.domain?.trim() || null;
    const scopeKey = visibility.scopeKey?.trim() || null;
    const includeTrials = includeExperiments(domain, scopeKey);
    if (domain === HARNESS_EXPERIMENT_DOMAIN && !includeTrials) return false;
    if (isExperimentDomain(row.domain)) {
      if (!includeTrials || row.domain !== HARNESS_EXPERIMENT_DOMAIN || row.scope_key !== scopeKey) return false;
      if (!validExperimentQuery(scopeKey!)) return false;
      if (scopeKey !== "sim-harnesses") {
        return visibility.sensitivityCeiling === "private" && row.sensitivity === "private";
      }
      return visibility.sensitivityCeiling !== "public" && row.sensitivity !== "public";
    }
    if (includeTrials) return false;
    if (domain !== null && row.domain !== domain) return false;
    if (scopeKey !== null && row.scope_key !== scopeKey) return false;
    return true;
  }

  recordSessionOutcome(input: RecordSessionOutcomeInput): RecordSessionOutcomeResult {
    if (!this.outcomeSchema) {
      throw new Error("session outcome schema unavailable on this registry");
    }
    const sessionKey = normalizeSessionKey(input.sessionKey);
    if (!isSessionOutcomeKind(input.outcome)) {
      throw new RangeError(`invalid session outcome: ${String(input.outcome)}`);
    }
    const ceiling = input.sensitivityCeiling !== undefined ? requireSensitivity(input.sensitivityCeiling) : "private";
    const explicitSensitivity = input.sensitivity !== undefined ? requireSensitivity(input.sensitivity, "sensitivity") : undefined;
    if (explicitSensitivity !== undefined && !withinSensitivityCeiling(explicitSensitivity, ceiling)) {
      throw new Error("requested sensitivity exceeds ceiling");
    }
    const rawDomain = input.domain ?? null;
    if (rawDomain !== null && isExperimentDomain(rawDomain) && rawDomain !== HARNESS_EXPERIMENT_DOMAIN) {
      throw new TypeError("invalid experiment domain");
    }
    const domain = rawDomain?.trim() || null;
    const scopeKey = input.scopeKey?.trim() || null;
    const storedDomain = domain ?? "";
    const storedScopeKey = scopeKey ?? "";
    const includeTrials = includeExperiments(domain, scopeKey);
    const isExperimentCall = domain === HARNESS_EXPERIMENT_DOMAIN;
    const canPersistExperiment =
      !isExperimentCall || (includeTrials && validExperimentQuery(scopeKey!) && ceiling === "private");
    const idempotencyKey = input.idempotencyKey !== undefined ? normalizeIdempotencyKey(input.idempotencyKey) : null;
    const summary = boundedText(input.summary, "summary");
    const evidenceRefs = mergeUniqueStrings([], input.evidenceRefs ?? []);
    const recalledIds = [...new Set(input.recalledIds.map((id) => id.trim()).filter((id) => id.length > 0))];
    if (recalledIds.length > MAX_USE_IDS_PER_CALL) {
      throw new RangeError(`at most ${MAX_USE_IDS_PER_CALL} engrams per outcome call`);
    }
    const at = requireValidDate(input.now ?? new Date()).toISOString();
    const policy = resolveOutcomePromotionPolicy(input.promotionPolicy);
    const autoPromote = input.autoPromote === true;
    const visibility: EngramVisibility = {
      sensitivityCeiling: ceiling,
      allowEvidence: input.allowEvidence,
      domain,
      scopeKey,
    };
    const requestFingerprint = computeOutcomeRequestFingerprint({
      outcome: input.outcome,
      domain: storedDomain,
      scopeKey: storedScopeKey,
      recalledIds,
      evidenceRefs,
    });

    const w = this.writes;
    const updatedRows: { readonly row: ExperienceMetaRow; readonly nextOutcome: ExperienceOutcome; readonly nextConfidence: number }[] = [];
    const outcompeted = new Set<string>();
    const activeIds: string[] = [];

    const result = this.writeTransaction((): RecordSessionOutcomeResult => {
      if (input.allowEvidence && !input.allowEvidence({ citations: evidenceRefs })) {
        throw new Error("experience unavailable");
      }

      if (!canPersistExperiment) {
        const allowed = this.visibleIds(recalledIds, visibility);
        const fetchedMeta = this.fetchMetaByIds([...allowed]);
        const unknown: string[] = [];
        const skipped: string[] = [];
        for (const id of recalledIds) {
          const row = fetchedMeta.get(id) ?? null;
          if (row === null || !isRowWithinCeiling(row.sensitivity, ceiling)) {
            unknown.push(id);
          } else {
            skipped.push(id);
          }
        }
        return Object.freeze({
          outcomeRecord: Object.freeze({
            id: "",
            sessionKey,
            idempotencyKey,
            outcomeKind: input.outcome,
            sensitivity: explicitSensitivity ?? ceiling,
            domain: storedDomain,
            scopeKey: storedScopeKey,
            summary,
            evidenceRefs: Object.freeze(evidenceRefs),
            recordedAt: at,
            links: Object.freeze([]),
          }),
          idempotentReplay: false,
          reinforced: Object.freeze([]),
          demoted: Object.freeze([]),
          flagged: Object.freeze([]),
          alreadyThisSession: Object.freeze([]),
          skipped: Object.freeze(skipped),
          unknown: Object.freeze(unknown),
          linksFormed: 0,
          questionsQueued: 0,
          promotionEligible: Object.freeze([]),
          promoted: Object.freeze([]),
          summaries: Object.freeze([]),
        });
      }

      if (idempotencyKey !== null) {
        const candidates = w.listSessionOutcomesByIdempotency!.all(sessionKey, idempotencyKey);
        const visibleCandidates = candidates.filter((row) => this.isSessionOutcomeVisible(row, visibility));
        if (visibleCandidates.length > 0) {
          const expectedReq = {
            outcome: input.outcome,
            domain: storedDomain,
            scopeKey: storedScopeKey,
            recalledIds,
            evidenceRefs,
          };
          const matching = visibleCandidates.filter((row) =>
            matchesOutcomeRequestFingerprint(row, requestFingerprint, expectedReq, () =>
              w.outcomeLinksByOutcome!.all(row.id).map((l) => l.experience_id),
            ),
          );
          if (matching.length === 0) {
            throw new RangeError("idempotencyKey already used for a different request");
          }
          const existing =
            (explicitSensitivity !== undefined
              ? matching.find((row) => row.sensitivity === explicitSensitivity)
              : undefined) ?? matching[0]!;
          const storedLinks = w.outcomeLinksByOutcome!.all(existing.id);
          const visibleLinked = this.visibleIds(storedLinks.map((l) => l.experience_id), visibility);
          const visibleLinks = storedLinks.filter((l) => visibleLinked.has(l.experience_id)).map(outcomeLinkFromRow);
          const visibleRecalled = this.visibleIds(recalledIds, visibility);
          const metaIds = [...new Set([...visibleLinks.map((l) => l.experienceId), ...visibleRecalled])];
          const metaMap = this.fetchMetaByIds(metaIds);
          const linkByExpId = new Map(visibleLinks.map((l) => [l.experienceId, l]));
          const reinforced: string[] = [];
          const demoted: string[] = [];
          const flagged: string[] = [];
          const alreadyThisSession: string[] = [];
          const skipped: string[] = [];
          const unknown: string[] = [];
          const promotionEligible: string[] = [];
          const summaries: EngramOutcomeSummary[] = [];
          const seenLinked = new Set<string>();
          const recordLinkEffect = (link: SessionOutcomeLinkRecord): void => {
            const meta = metaMap.get(link.experienceId);
            if (meta === undefined) return;
            seenLinked.add(link.experienceId);
            if (link.effect === "reinforced") reinforced.push(link.experienceId);
            else if (link.effect === "demoted") {
              demoted.push(link.experienceId);
              flagged.push(link.experienceId);
            } else if (link.effect === "flagged") {
              flagged.push(link.experienceId);
            } else if (link.effect === "neutral") {
              alreadyThisSession.push(link.experienceId);
            }
            const itemSummary = this.outcomeSummaryFromRowInTx(meta, visibility, policy);
            summaries.push(itemSummary);
            if (itemSummary.promotionEligible) promotionEligible.push(meta.id);
          };
          for (const id of recalledIds) {
            const link = linkByExpId.get(id);
            if (link !== undefined) {
              recordLinkEffect(link);
              continue;
            }
            const meta = metaMap.get(id) ?? null;
            if (meta === null || !visibleRecalled.has(id) || !isRowWithinCeiling(meta.sensitivity, ceiling)) {
              unknown.push(id);
            } else if (meta.outcome === "superseded" || managedExperiment(meta.domain, meta.scope_key, meta.condition)) {
              skipped.push(id);
            }
          }
          for (const link of visibleLinks) {
            if (!seenLinked.has(link.experienceId)) recordLinkEffect(link);
          }
          return Object.freeze({
            outcomeRecord: sessionOutcomeFromRow(existing, visibleLinks),
            idempotentReplay: true,
            reinforced: Object.freeze(reinforced),
            demoted: Object.freeze(demoted),
            flagged: Object.freeze(flagged),
            alreadyThisSession: Object.freeze(alreadyThisSession),
            skipped: Object.freeze(skipped),
            unknown: Object.freeze(unknown),
            linksFormed: 0,
            questionsQueued: 0,
            promotionEligible: Object.freeze(promotionEligible),
            promoted: Object.freeze([]),
            summaries: Object.freeze(summaries),
          });
        }
      }

      const allowed = this.visibleIds(recalledIds, visibility);
      const fetchedMeta = this.fetchMetaByIds([...allowed]);
      const unknown: string[] = [];
      const skipped: string[] = [];
      const active: ExperienceMetaRow[] = [];

      for (const id of recalledIds) {
        const row = fetchedMeta.get(id) ?? null;
        if (row === null || !isRowWithinCeiling(row.sensitivity, ceiling)) {
          unknown.push(id);
          continue;
        }
        if (row.outcome === "superseded" || managedExperiment(row.domain, row.scope_key, row.condition)) {
          skipped.push(id);
          continue;
        }
        active.push(row);
        activeIds.push(id);
      }

      let outcomeSensitivity: MemtSensitivity;
      if (active.length > 0) {
        outcomeSensitivity = active.reduce<MemtSensitivity>(
          (acc, r) => maxSensitivity(acc, safeSensitivity(r.sensitivity)),
          explicitSensitivity ?? "public",
        );
      } else {
        outcomeSensitivity = explicitSensitivity ?? ceiling;
      }
      if (isExperimentCall) {
        outcomeSensitivity =
          scopeKey !== "sim-harnesses" ? "private" : maxSensitivity(outcomeSensitivity, "work");
      }

      const outcomeId = generatePrefixedId("eso");
      const evidenceRefsJson = JSON.stringify(evidenceRefs);
      w.insertSessionOutcome!.run(
        outcomeId, sessionKey, idempotencyKey, requestFingerprint, input.outcome, outcomeSensitivity,
        storedDomain, storedScopeKey, summary, evidenceRefsJson, at,
      );
      for (const ref of evidenceRefs) {
        const canonical = canonicalSourceRef(ref);
        if (canonical.length > 0) w.insertSessionOutcomeSource!.run(outcomeId, canonical);
      }
      for (const row of active) {
        for (const citation of parseStringArrayJson(row.citations_json)) {
          const canonical = canonicalSourceRef(citation);
          if (canonical.length > 0) w.insertSessionOutcomeSource!.run(outcomeId, canonical);
        }
      }

      const clocks = new Map<string, LivedClock>();
      if (active.length > 0) {
        const scopes = new Set(active.map((r) => r.scope_key));
        for (const s of scopes) this.markLivedHour(s, at);
        for (const s of scopes) clocks.set(s, this.loadScopeClock(s));
      }

      const reinforced: string[] = [];
      const demoted: string[] = [];
      const flagged: string[] = [];
      const alreadyThisSession: string[] = [];
      const promoted: string[] = [];
      const freshReinforced = new Set<string>();
      const linkRecords: SessionOutcomeLinkRecord[] = [];
      const finalStateById = new Map<string, { outcome: ExperienceOutcome; confidence: number }>();
      let linksFormed = 0;
      let questionsQueued = 0;

      for (const row of active) {
        const priorRows = this.outcomeRowsForExperienceInTx(row.id, visibility);
        const alreadyRecordedInSession = priorRows.some(
          (r) => r.session_key === sessionKey && r.outcome_kind === input.outcome,
        );
        const prior = this.outcomeSummaryFromStatRows(row, priorRows, policy);
        const transition = computeOutcomeTransition({
          currentOutcome: row.outcome as ExperienceOutcome,
          currentConfidence: row.confidence,
          outcomeKind: input.outcome,
          priorRejectedDrafts: prior.rejectedDrafts,
          priorVerifiedWins: prior.verifiedWins,
          alreadyRecordedInSession,
        });

        w.insertOutcomeLink!.run(
          outcomeId, row.id, transition.effect, row.confidence, transition.nextConfidence, at,
        );
        linkRecords.push(
          Object.freeze({
            outcomeId,
            experienceId: row.id,
            effect: transition.effect,
            confidenceBefore: row.confidence,
            confidenceAfter: transition.nextConfidence,
            recordedAt: at,
          }),
        );

        if (alreadyRecordedInSession) {
          alreadyThisSession.push(row.id);
          finalStateById.set(row.id, { outcome: row.outcome as ExperienceOutcome, confidence: row.confidence });
          continue;
        }

        let nextOutcome: ExperienceOutcome = transition.nextOutcome;
        const nextConfidence = transition.nextConfidence;

        if (input.outcome === "verified_win" && autoPromote && row.outcome === "observed") {
          const provisional = this.outcomeSummaryFromRowInTx(row, visibility, policy, {
            outcome: nextOutcome,
            confidence: nextConfidence,
          });
          if (provisional.promotionEligible) {
            nextOutcome = "verified";
            promoted.push(row.id);
          }
        }

        if (nextOutcome !== row.outcome) {
          this.invalidateMembership(row, at, ceiling, input.allowEvidence);
        }
        if (nextOutcome !== row.outcome || nextConfidence !== row.confidence) {
          if (w.updateOutcomeConfidence.run(nextOutcome, nextConfidence, at, row.id).changes !== 1) {
            throw new Error("experience changed during outcome update");
          }
          updatedRows.push({ row, nextOutcome, nextConfidence });
        }
        finalStateById.set(row.id, { outcome: nextOutcome, confidence: nextConfidence });

        if (transition.shouldReinforceTrace) {
          if (this.reinforceInTx(row.id, row.created_at, sessionKey, at, clocks.get(row.scope_key)!)) {
            freshReinforced.add(row.id);
          }
          reinforced.push(row.id);
        } else if (transition.shouldDemoteTrace && input.outcome !== "verified_win") {
          const tr = w.traceById.get(row.id);
          if (tr !== null) {
            this.writeTrace(
              row.id,
              demoteTrace(
                {
                  strength: tr.strength,
                  stability: tr.stability,
                  accessibility: tr.accessibility,
                  asOfLivedHours: tr.as_of_lived_hours,
                  useCount: tr.use_count,
                  spacedUses: tr.spaced_uses,
                  lastUsedAt: tr.last_used_at,
                },
                input.outcome,
              ),
            );
          }
        }

        if (transition.demoted) demoted.push(row.id);
        if (transition.flagged) flagged.push(row.id);

        if (transition.shouldQueueReview && this.engramSchema && !isExperimentDomain(row.domain)) {
          const inserted = w.insertQuestion.run(questionIdFor(row.id, "fact"), row.id, "fact", at).changes;
          if (inserted > 0) {
            questionsQueued += 1;
          } else if (w.reopenFactQuestion.run(at, row.id).changes > 0) {
            questionsQueued += 1;
          }
        }
      }

      for (const id of freshReinforced) {
        for (const competitor of this.interfereInTx(id, sessionKey, at)) outcompeted.add(competitor);
      }

      if (input.outcome === "verified_win" && reinforced.length > 1) {
        const linked = reinforced.slice(0, this.engramParams.coActivationLimit);
        for (let i = 0; i < linked.length; i += 1) {
          for (let j = i + 1; j < linked.length; j += 1) {
            if (
              this.upsertLinkInTx(
                linked[i]!,
                linked[j]!,
                "co_activated",
                this.engramParams.newLinkWeight,
                at,
                "outcome",
              ).created
            ) {
              linksFormed += 1;
            }
          }
        }
      }

      const summaries: EngramOutcomeSummary[] = [];
      const promotionEligible: string[] = [];
      for (const row of active) {
        const finalState = finalStateById.get(row.id)!;
        const itemSummary = this.outcomeSummaryFromRowInTx(row, visibility, policy, finalState);
        summaries.push(itemSummary);
        if (itemSummary.promotionEligible) promotionEligible.push(row.id);
      }

      const outcomeRecord: SessionOutcomeRecord = Object.freeze({
        id: outcomeId,
        sessionKey,
        idempotencyKey,
        outcomeKind: input.outcome,
        sensitivity: outcomeSensitivity,
        domain: storedDomain,
        scopeKey: storedScopeKey,
        summary,
        evidenceRefs: Object.freeze(evidenceRefs),
        recordedAt: at,
        links: Object.freeze(linkRecords),
      });

      return Object.freeze({
        outcomeRecord,
        idempotentReplay: false,
        reinforced: Object.freeze(reinforced),
        demoted: Object.freeze(demoted),
        flagged: Object.freeze(flagged),
        alreadyThisSession: Object.freeze(alreadyThisSession),
        skipped: Object.freeze(skipped),
        unknown: Object.freeze(unknown),
        linksFormed,
        questionsQueued,
        promotionEligible: Object.freeze(promotionEligible),
        promoted: Object.freeze(promoted),
        summaries: Object.freeze(summaries),
      });
    })();

    for (const { row, nextOutcome, nextConfidence } of updatedRows) {
      this.upsertVectorCacheEntry(
        row.id,
        row.domain,
        row.scope_key,
        safeSensitivity(row.sensitivity),
        nextOutcome,
        nextConfidence,
        at,
        null,
      );
    }
    if (activeIds.length > 0 || outcompeted.size > 0) {
      this.syncEngramFacts([...activeIds, ...outcompeted]);
    }
    return result;
  }

  getOutcomeSummary(
    id: string,
    visibility: EngramVisibility = { sensitivityCeiling: "private" },
    policyOverride?: Partial<OutcomePromotionPolicy>,
  ): EngramOutcomeSummary | null {
    const policy = resolveOutcomePromotionPolicy(policyOverride);
    const read = (): EngramOutcomeSummary | null => {
      if (!this.visibleIds([id], visibility).has(id)) return null;
      const row = this.reads.getByIdMeta.get(id);
      if (row === null || !isRowWithinCeiling(row.sensitivity, visibility.sensitivityCeiling)) return null;
      return this.outcomeSummaryFromRowInTx(row, visibility, policy);
    };
    return this.db.inTransaction ? read() : this.db.transaction(read).deferred();
  }

  listPromotionEligible(filter: PromotionEligibleFilter): EngramOutcomeSummary[] {
    const ceiling = requireSensitivity(filter.sensitivityCeiling);
    if (filter.domain !== undefined && filter.domain !== null && isExperimentDomain(filter.domain) && filter.domain !== HARNESS_EXPERIMENT_DOMAIN) {
      throw new TypeError("invalid experiment domain");
    }
    const policy = resolveOutcomePromotionPolicy(filter.policy);
    const limit = clampInt(filter.limit, 50, 1, 200);
    const read = (): EngramOutcomeSummary[] => {
      if (!this.outcomeSchema) return [];
      const outcomes = filter.outcomes ?? ["observed", "verified"];
      if (outcomes.length === 0) return [];
      const domain = filter.domain?.trim() || null;
      const scopeKey = filter.scopeKey?.trim() || null;
      const visibility: EngramVisibility = {
        sensitivityCeiling: ceiling,
        allowEvidence: filter.allowEvidence,
        domain,
        scopeKey,
      };
      const { clauses, params } = buildExperienceFilter(this.db, "e", {
        sensitivityCeiling: ceiling,
        outcomes,
        domain,
        scopeKey,
        allowEvidence: filter.allowEvidence,
      });
      const allowed = allowedSensitivitiesForCeiling(ceiling);
      const rows = this.db
        .query<ExperienceMetaRow, SQLQueryBindings[]>(
          `SELECT ${EXPERIENCE_META_COLS} FROM experiences e
           WHERE ${clauses.join(" AND ")}
             AND EXISTS (
               SELECT 1 FROM engram_outcome_links l
               JOIN engram_session_outcomes o ON o.id = l.outcome_id
               WHERE l.experience_id = e.id
                 AND o.outcome_kind = 'verified_win'
                 AND l.effect != 'neutral'
                 AND o.sensitivity IN (${sqlPlaceholders(allowed.length)})
             )
           ORDER BY e.confidence DESC, e.id ASC`,
        )
        .all(...params, ...allowed);
      const eligible: EngramOutcomeSummary[] = [];
      for (const row of rows) {
        const itemSummary = this.outcomeSummaryFromRowInTx(row, visibility, policy);
        if (itemSummary.promotionEligible) eligible.push(itemSummary);
      }
      eligible.sort(
        (a, b) =>
          b.distinctWinSessions - a.distinctWinSessions ||
          b.winRate - a.winRate ||
          b.confidence - a.confidence ||
          compareIds(a.experienceId, b.experienceId),
      );
      return eligible.slice(0, limit);
    };
    return this.db.inTransaction ? read() : this.db.transaction(read).deferred();
  }

  listSessionOutcomes(filter: ListSessionOutcomesFilter): SessionOutcomeRecord[] {
    const ceiling = requireSensitivity(filter.sensitivityCeiling);
    if (filter.domain !== undefined && filter.domain !== null && isExperimentDomain(filter.domain) && filter.domain !== HARNESS_EXPERIMENT_DOMAIN) {
      throw new TypeError("invalid experiment domain");
    }
    if (filter.outcomeKind !== undefined && !isSessionOutcomeKind(filter.outcomeKind)) {
      throw new RangeError(`invalid session outcome: ${String(filter.outcomeKind)}`);
    }
    const limit = clampInt(filter.limit, 50, 1, 200);
    const read = (): SessionOutcomeRecord[] => {
      if (!this.outcomeSchema) return [];
      const domain = filter.domain?.trim() || null;
      const scopeKey = filter.scopeKey?.trim() || null;
      const includeTrials = includeExperiments(domain, scopeKey);
      if (domain === HARNESS_EXPERIMENT_DOMAIN && !includeTrials) return [];
      const visibility: EngramVisibility = {
        sensitivityCeiling: ceiling,
        allowEvidence: filter.allowEvidence,
        domain,
        scopeKey,
      };
      const allowed = allowedSensitivitiesForCeiling(ceiling);
      const clauses: string[] = [`o.sensitivity IN (${sqlPlaceholders(allowed.length)})`];
      const params: SQLQueryBindings[] = [...allowed];
      if (includeTrials) {
        if (!validExperimentQuery(scopeKey!)) return [];
        if (scopeKey !== "sim-harnesses") {
          if (ceiling !== "private") return [];
          clauses.push("o.domain = ?", "o.scope_key = ?", "o.sensitivity = 'private'");
        } else {
          if (ceiling === "public") return [];
          clauses.push("o.domain = ?", "o.scope_key = ?", "o.sensitivity != 'public'");
        }
        params.push(HARNESS_EXPERIMENT_DOMAIN, scopeKey!);
      } else {
        clauses.push(ordinaryDomainSql("o"));
        if (domain !== null) {
          clauses.push("o.domain = ?");
          params.push(domain);
        }
        if (scopeKey !== null) {
          clauses.push("o.scope_key = ?");
          params.push(scopeKey);
        }
      }
      if (filter.sessionKey !== undefined) {
        clauses.push("o.session_key = ?");
        params.push(filter.sessionKey.trim());
      }
      if (filter.outcomeKind !== undefined) {
        clauses.push("o.outcome_kind = ?");
        params.push(filter.outcomeKind);
      }
      if (filter.experienceId !== undefined) {
        if (!this.visibleIds([filter.experienceId], visibility).has(filter.experienceId)) return [];
        clauses.push("EXISTS (SELECT 1 FROM engram_outcome_links l WHERE l.outcome_id = o.id AND l.experience_id = ?)");
        params.push(filter.experienceId);
      }
      const rows = this.db
        .query<SessionOutcomeRow, SQLQueryBindings[]>(
          `SELECT * FROM engram_session_outcomes o WHERE ${clauses.join(" AND ")} ORDER BY o.recorded_at DESC, o.id ASC`,
        )
        .all(...params);
      const stmtLinks = this.db.query<SessionOutcomeLinkRow, [string]>(
        "SELECT outcome_id, experience_id, effect, confidence_before, confidence_after, recorded_at FROM engram_outcome_links WHERE outcome_id = ? ORDER BY experience_id ASC",
      );
      const out: SessionOutcomeRecord[] = [];
      for (const row of rows) {
        if (!this.isSessionOutcomeVisible(row, visibility)) continue;
        const rawLinks = stmtLinks.all(row.id);
        const visibleExpIds = this.visibleIds(rawLinks.map((l) => l.experience_id), visibility);
        const links = rawLinks.filter((l) => visibleExpIds.has(l.experience_id)).map(outcomeLinkFromRow);
        out.push(sessionOutcomeFromRow(row, links));
        if (out.length >= limit) break;
      }
      return out;
    };
    return this.db.inTransaction ? read() : this.db.transaction(read).deferred();
  }

  private reinforceInTx(id: string, createdAt: string, sessionKey: string, usedAt: string, clock: LivedClock): boolean {
    const w = this.writes;
    if (w.insertUse.run(id, sessionKey, usedAt).changes === 0) return false;
    const params = this.engramParams;
    const tr = w.traceById.get(id);
    const cached: TraceState | null =
      tr === null
        ? null
        : {
            strength: tr.strength, stability: tr.stability, accessibility: tr.accessibility,
            asOfLivedHours: tr.as_of_lived_hours, useCount: tr.use_count, spacedUses: tr.spaced_uses, lastUsedAt: tr.last_used_at,
          };
    const next =
      cached?.lastUsedAt != null && Date.parse(usedAt) < Date.parse(cached.lastUsedAt)
        ? replayTrace({ createdAt, uses: w.usesOf.all(id).map((r) => r.used_at), clock, params })
        : reinforceTrace(
            cached ?? initialTrace(livedHoursAt(clock, Date.parse(createdAt)), params),
            livedHoursAt(clock, Date.parse(usedAt)),
            usedAt,
            params,
          );
    this.writeTrace(id, next);
    w.incrementUseCount.run(id);
    return true;
  }

  private writeTrace(id: string, trace: TraceState): void {
    this.writes.upsertTrace.run(
      id, trace.strength, trace.stability, trace.accessibility,
      trace.asOfLivedHours, trace.useCount, trace.spacedUses, trace.lastUsedAt,
    );
  }

  private interfereInTx(causeId: string, sessionKey: string, at: string): string[] {
    const cause = this.reads.getByIdFull.get(causeId);
    if (cause === null || isExperimentDomain(cause.domain)) return [];
    const w = this.writes;
    const own = similarityFeatures(cause);
    const scored: { readonly id: string; readonly similarity: number }[] = [];
    for (const row of w.competitors.all(cause.domain, cause.scope_key, cause.sensitivity, causeId, sessionKey)) {
      const value = similarity(own, similarityFeatures(row));
      if (value !== null) scored.push({ id: row.id, similarity: value });
    }
    scored.sort((a, b) => b.similarity - a.similarity || compareIds(a.id, b.id));
    const logged: string[] = [];
    for (const { id } of scored.slice(0, INTERFERENCE_MAX_COMPETITORS)) {
      if (w.insertInterference.run(id, causeId, sessionKey, at).changes > 0) logged.push(id);
    }
    return logged;
  }

  private upsertLinkInTx(
    a: string,
    b: string,
    relation: EngramLinkRelation,
    weight: number,
    formedAt: string,
    formedBy: string,
  ): AddLinkResult {
    const w = this.writes;
    const [sourceId, targetId] = relation === "co_activated" && b < a ? [b, a] : [a, b];
    const existing = w.getLink.get(sourceId, targetId, relation);
    if (existing === null) w.insertLink.run(sourceId, targetId, relation, weight, formedAt, formedBy);
    else w.reinforceLink.run(this.engramParams.linkReinforcement, sourceId, targetId, relation);
    return { link: linkFromRow(w.getLink.get(sourceId, targetId, relation)!), created: existing === null };
  }

  recordUse(input: RecordUseInput): RecordUseResult {
    const sessionKey = normalizeSessionKey(input.sessionKey);
    const ceiling = input.sensitivityCeiling !== undefined ? requireSensitivity(input.sensitivityCeiling) : undefined;
    const ids = [...new Set(input.ids.map((id) => id.trim()).filter((id) => id.length > 0))];
    if (ids.length > MAX_USE_IDS_PER_CALL) throw new RangeError(`at most ${MAX_USE_IDS_PER_CALL} engrams per use call`);
    const usedAt = requireValidDate(input.now ?? new Date()).toISOString();
    const touched = new Set<string>();
    const result = this.writeTransaction(() => {
      const allowed = this.visibleIds(ids, { sensitivityCeiling: ceiling ?? "private", allowEvidence:input.allowEvidence,
        domain: input.domain ?? null, scopeKey: input.scopeKey ?? null });
      return this.recordUseInTx(ids, sessionKey, usedAt, ceiling, touched, allowed);
    })();
    this.syncEngramFacts([...result.reinforced, ...result.alreadyThisSession, ...touched]);
    return result;
  }

  private recordUseInTx(
    ids: readonly string[],
    sessionKey: string,
    usedAt: string,
    ceiling: MemtSensitivity | undefined,
    outcompeted: Set<string>,
    visible?: ReadonlySet<string>,
  ): RecordUseResult {
    const reinforced: string[] = [];
    const alreadyThisSession: string[] = [];
    const unknown: string[] = [];
    const present: string[] = [];
    const rowById = new Map<string, ExperienceMetaRow>();
    const fetchedMeta = this.fetchMetaByIds(visible ? ids.filter(id => visible.has(id)) : ids);

    for (const id of ids) {
      const row = fetchedMeta.get(id) ?? null;
      if (row === null || (ceiling !== undefined && !isRowWithinCeiling(row.sensitivity, ceiling))) {
        unknown.push(id);
        continue;
      }
      rowById.set(id, row);
      present.push(id);
    }

    let linksFormed = 0;
    if (present.length > 0) {
      const scopes = new Set(present.map((id) => rowById.get(id)!.scope_key));
      for (const scopeKey of scopes) this.markLivedHour(scopeKey, usedAt);
      const clocks = new Map([...scopes].map((s) => [s, this.loadScopeClock(s)]));
      const fresh = new Set<string>();
      for (const id of present) {
        const row = rowById.get(id)!;
        if (this.reinforceInTx(id, row.created_at, sessionKey, usedAt, clocks.get(row.scope_key)!)) {
          fresh.add(id);
          reinforced.push(id);
        } else {
          alreadyThisSession.push(id);
        }
      }
      for (const id of fresh) {
        for (const competitor of this.interfereInTx(id, sessionKey, usedAt)) outcompeted.add(competitor);
      }
      const linked = present.slice(0, this.engramParams.coActivationLimit);
      for (let i = 0; i < linked.length; i += 1) {
        for (let j = i + 1; j < linked.length; j += 1) {
          if (!fresh.has(linked[i]!) && !fresh.has(linked[j]!)) continue;
          if (this.upsertLinkInTx(linked[i]!, linked[j]!, "co_activated", this.engramParams.newLinkWeight, usedAt, "used").created) {
            linksFormed += 1;
          }
        }
      }
    }
    return {
      reinforced: Object.freeze(reinforced),
      alreadyThisSession: Object.freeze(alreadyThisSession),
      unknown: Object.freeze(unknown),
      linksFormed,
    };
  }

  /** A rejected neighbour cannot change the strength or rank of a visible
   * trace. The cached fact counts are upper bounds. Only visit a real
   * neighbourhood, never the whole registry or the vector column. */
  private admittedFacts(id: string, facts: EngramFacts, allow?: EvidenceCheck): EngramFacts {
    if (!allow || (!facts.linkCount && !facts.outcompeted)) return facts;
    let linkCount = 0, outcompeted = 0;
    using influences = this.db.prepare<{ competition: number; citations_json: string }, [string, string, string, string]>(`
      WITH influences(neighbour, competition) AS (
        SELECT target_id, 0 FROM engram_links WHERE source_id = ? AND relation != 'contradicts'
        UNION ALL
        SELECT source_id, 0 FROM engram_links WHERE target_id = ? AND relation != 'contradicts'
        UNION ALL
        SELECT DISTINCT i.cause_id, 1 FROM engram_interference i
          JOIN engram_trace t ON t.experience_id = i.experience_id
         WHERE i.experience_id = ? AND i.at > t.last_used_at
      )
      SELECT i.competition, o.citations_json FROM influences i
        JOIN experiences o ON o.id = i.neighbour JOIN experiences e ON e.id = ?
       WHERE ${influenceScopeSql("o")}`);
    for (const row of influences.iterate(id, id, id, id)) {
      if (!admitsEvidence(allow, row.citations_json)) continue;
      if (row.competition) outcompeted++;
      else linkCount++;
    }
    return { ...facts, linkCount, outcompeted };
  }

  getTrace(id: string, now: Date = new Date(), allowEvidence?: EvidenceCheck): EngramTrace | null {
    if (allowEvidence) {
      if (!this.db.inTransaction) return this.db.transaction(() => this.getTrace(id, now, allowEvidence)).deferred();
      const exp = this.reads.getByIdMeta.get(id);
      if (!exp || !admitsEvidence(allowEvidence, exp.citations_json)) return null;
    }
    const row = this.reads.factsById.get(id);
    return row === null ? null : projectFacts(
      this.admittedFacts(id, factsFromRow(row), allowEvidence),
      this.livedClocks()(row.scope_key), requireValidDate(now).getTime(), this.engramParams,
    );
  }

  setStanding(id: string, standing: boolean, now: Date = new Date(), visibility?: EngramVisibility): EngramTrace | null {
    const at = requireValidDate(now).toISOString();
    const w = this.writes;
    const found = this.writeTransaction((): boolean => {
      if (visibility !== undefined && !this.visibleIds([id], visibility).has(id)) return false;
      const row = this.reads.getByIdMeta.get(id);
      if (row === null) return false;
      w.setStanding.run(standing ? 1 : 0, id);
      this.markLivedHour(row.scope_key, at);
      return true;
    })();
    if (!found) return null;
    this.syncEngramFacts([id]);
    return visibility ? this.traceWithLinks(id, 1, visibility, now)?.trace ?? null : this.getTrace(id, now);
  }

  addLink(input: AddLinkInput): AddLinkResult | null {
    if (!isEngramLinkRelation(input.relation)) throw new Error(`invalid engram link relation: ${String(input.relation)}`);
    const sourceId = input.sourceId.trim();
    const targetId = input.targetId.trim();
    if (sourceId.length === 0 || targetId.length === 0 || sourceId === targetId) {
      throw new Error("engram link needs two distinct engram ids");
    }
    const weight = input.weight ?? this.engramParams.newLinkWeight;
    if (!Number.isFinite(weight) || weight <= 0 || weight > 1) throw new RangeError("engram link weight must be in (0, 1]");
    if (!FORMED_BY_PATTERN.test(input.formedBy)) throw new Error("formedBy must be a short identifier");
    const at = requireValidDate(input.now ?? new Date()).toISOString();

    const result = this.writeTransaction((): AddLinkResult | null => {
      if (input.visibility !== undefined && this.visibleIds([sourceId, targetId], input.visibility).size !== 2) return null;
      const source = this.reads.getByIdMeta.get(sourceId);
      const target = this.reads.getByIdMeta.get(targetId);
      if (source === null || target === null) return null;
      this.markLivedHour(source.scope_key, at);
      this.markLivedHour(target.scope_key, at);
      return this.upsertLinkInTx(sourceId, targetId, input.relation, weight, at, input.formedBy);
    })();
    if (result !== null) this.syncEngramFacts([sourceId, targetId]);
    return result;
  }

  /** Check both ends before applying a limit. The count shown beside a
   * trace uses the same visibility predicate as the listed edges. */
  private scopedLinks(id: string, limit: number, visibility: EngramVisibility): { links: EngramLink[]; count: number } {
    if (!this.engramSchema) return { links: [], count: 0 };
    const cap = clampInt(limit, 20, 1, MAX_LINKS_OF);
    const { clauses, params } = buildExperienceFilter(this.db, "e", visibility);
    const rows = this.db.query<LinkRow & { visible_count: number }, SQLQueryBindings[]>(`
      WITH visible AS NOT MATERIALIZED (SELECT e.id FROM experiences e WHERE ${clauses.join(" AND ")})
      SELECT l.source_id, l.target_id, l.relation, l.weight, l.formed_at, l.formed_by,
             count(*) OVER () AS visible_count
        FROM engram_links l JOIN visible s ON s.id=l.source_id JOIN visible n ON n.id=l.target_id
       WHERE l.source_id = ? OR l.target_id = ?
       ORDER BY l.weight DESC, l.formed_at ASC, l.source_id ASC, l.target_id ASC LIMIT ?`
    ).all(...params, id, id, cap);
    return { links: rows.map(linkFromRow), count: rows[0]?.visible_count ?? 0 };
  }

  linksOf(id: string, limit = 20, sensitivityCeiling?: MemtSensitivity): EngramLink[] {
    return this.scopedLinks(id, limit, { sensitivityCeiling: sensitivityCeiling ?? "private" }).links;
  }

  traceWithLinks(id: string, limit: number, visibility: EngramVisibility, now = new Date()):
    { trace: EngramTrace; links: EngramLink[] } | null {
    if (!this.db.inTransaction) return this.db.transaction(() => this.traceWithLinks(id, limit, visibility, now)).deferred();
    if (!this.visibleIds([id], visibility).has(id)) return null;
    const trace = this.getTrace(id, now, visibility.allowEvidence);
    if (trace === null) return null;
    const { links, count } = this.scopedLinks(id, limit, visibility);
    return { trace: { ...trace, linkCount: count }, links };
  }

  inspectEngram(
    id: string,
    limit: number,
    visibility: EngramVisibility,
    now = new Date(),
    policyOverride?: Partial<OutcomePromotionPolicy>,
  ): { trace: EngramTrace; links: EngramLink[]; outcomeSummary: EngramOutcomeSummary } | null {
    const policy = resolveOutcomePromotionPolicy(policyOverride);
    const read = () => {
      const inspected = this.traceWithLinks(id, limit, visibility, now);
      if (inspected === null) return null;
      const row = this.reads.getByIdMeta.get(id);
      if (row === null) return null;
      return {
        ...inspected,
        outcomeSummary: this.outcomeSummaryFromRowInTx(row, visibility, policy),
      };
    };
    return this.db.inTransaction ? read() : this.db.transaction(read).deferred();
  }

  rebuildTraces(input: { readonly engramParams?: Partial<EngramParams> } = {}): { readonly rebuilt: number } {
    const params = resolveEngramParams(input.engramParams, this.engramParams);
    const rebuilt = this.writeTransaction((): number => {
      this.db.exec("DELETE FROM engram_trace");
      return this.replayUsesInTx(
        this.db
          .query<UseReplayRow, []>(
            `SELECT u.experience_id, u.used_at, e.created_at, e.scope_key
             FROM engram_uses u JOIN experiences e ON e.id = u.experience_id
             ORDER BY u.experience_id, u.used_at`,
          )
          .iterate(),
        params,
      );
    })();
    this.invalidateVectorCache();
    return { rebuilt };
  }

  spreadActivation(input: SpreadActivationInput): ExperienceSearchHit[] {
    if ((input.allowEvidence || input.domain?.trim() === HARNESS_EXPERIMENT_DOMAIN) && !this.db.inTransaction) {
      return this.db.transaction(() => this.spreadActivation(input)).deferred();
    }
    const ceiling = requireSensitivity(input.sensitivityCeiling);
    const outcomes = input.outcomes ?? DEFAULT_SEARCH_OUTCOMES;
    const scoped = input.domain?.trim() === HARNESS_EXPERIMENT_DOMAIN && Boolean(input.scopeKey?.trim());
    if (outcomes.length === 0 || input.hits.length === 0) return [];
    const { clauses: filters, params: filterParams } = buildExperienceFilter(this.db, "n", {
      sensitivityCeiling: ceiling, allowEvidence:input.allowEvidence,
      outcomes,
      domain: input.domain ?? null,
      scopeKey: input.scopeKey ?? null,
    });
    let hits = [...input.hits];
    if (scoped || input.allowEvidence) {
      // A caller can pass a hit from an earlier read. Recheck the seed,
      // not just its neighbours, before it can activate another record.
      hits = hits.filter(h => h.via === undefined && h.litBy === undefined);
      const current = new Map(this.db.query<ExperienceMetaRow, SQLQueryBindings[]>(
        `SELECT ${EXPERIENCE_META_COLS} FROM experiences e WHERE e.id IN (
          SELECT n.id FROM experiences n WHERE n.id IN (SELECT value FROM json_each(?)) AND ${filters.join(" AND ")}
         )`,
      ).all(JSON.stringify(hits.map(h => h.experience.id)), ...filterParams).map(r => [r.id, recalled(r)]));
      hits = hits.flatMap(hit => {
        const original = hit.experience, fresh = current.get(original.id);
        return fresh && original.domain === fresh.domain && original.scope_key === fresh.scope_key &&
          fresh.verification===original.verification ? [{...hit,experience:fresh}] : [];
      });
    } else hits = hits.filter(h => !isExperimentDomain(h.experience.domain));
    const topScore = hits.reduce((max, h) => Math.max(max, h.score), 0);
    if (!this.engramSchema || hits.length === 0 || !(topScore > 0)) return hits;
    const params = resolveEngramParams(input.engramParams, this.engramParams);
    const relationWeight: Readonly<Record<EngramLinkRelation, number>> = {
      supports: params.spreadSupportsWeight,
      distilled_into: params.spreadDistilledWeight,
      co_activated: params.spreadCoActivatedWeight,
      contradicts: params.spreadContradictsWeight,
    };

    const stmtLinks = this.db.query<{ id: string; relation: string; weight: number }, SQLQueryBindings[]>(
      `SELECT n.id AS id, l.relation AS relation, l.weight AS weight
       FROM engram_links l
       JOIN experiences n ON n.id = CASE WHEN l.source_id = ? THEN l.target_id ELSE l.source_id END
       WHERE (l.source_id = ? OR l.target_id = ?) AND ${filters.join(" AND ")}
       ORDER BY l.weight DESC, n.id ASC LIMIT ${SPREAD_LINKS_PER_NODE}`,
    );

    const directIndex = new Map(hits.map((h, i) => [h.experience.id, i]));
    const arrivals = new Map<string, Map<string, number>>();
    let frontier = new Map<string, Map<string, number>>(
      hits.slice(0, 100).map((h) => [h.experience.id, new Map([[h.experience.id, h.score / topScore]])]),
    );
    for (let hop = 1; hop <= SPREAD_HOPS && frontier.size > 0; hop += 1) {
      let nodes = [...frontier.entries()];
      if (hop > 1) {
        nodes = nodes
          .map((entry) => ({ entry, total: sumValues(entry[1]) }))
          .sort((a, b) => b.total - a.total || compareIds(a.entry[0], b.entry[0]))
          .slice(0, SPREAD_MAX_FRONTIER)
          .map(({ entry }) => entry);
      }
      const next = new Map<string, Map<string, number>>();
      for (const [node, roots] of nodes) {
        for (const link of stmtLinks.all(node, node, node, ...filterParams)) {
          if (directIndex.has(link.id) || !isEngramLinkRelation(link.relation)) continue;
          const factor = params.spreadHopDecay * relationWeight[link.relation] * link.weight;
          if (!(factor > 0)) continue;
          let reached = next.get(link.id);
          if (reached === undefined) next.set(link.id, (reached = new Map()));
          for (const [root, activation] of roots) reached.set(root, (reached.get(root) ?? 0) + activation * factor);
        }
      }
      for (const [id, roots] of next) {
        let total = arrivals.get(id);
        if (total === undefined) arrivals.set(id, (total = new Map()));
        for (const [root, value] of roots) total.set(root, (total.get(root) ?? 0) + value);
      }
      frontier = next;
    }

    const kept = [...arrivals.entries()]
      .map(([id, roots]) => ({ id, roots, activation: Math.min(1, sumValues(roots)) }))
      .filter((n) => n.activation >= params.spreadMinActivation);
    if (kept.length === 0) return hits;

    const nowMs = requireValidDate(input.now ?? new Date()).getTime();
    const clockOf = this.livedClocks();
    const rows = new Map<string, ExperienceHitRow>();
    for (const row of this.fetchHitRowsByIds(kept.map((n) => n.id))) {
      if (isRowWithinCeiling(row.sensitivity, ceiling)) rows.set(row.id, row);
    }

    const neighbours: { readonly hit: ExperienceSearchHit; readonly after: number }[] = [];
    for (const n of kept) {
      const row = rows.get(n.id);
      if (row === undefined) continue;
      const litBy = [...n.roots.entries()].sort((a, b) => b[1] - a[1] || compareIds(a[0], b[0])).map(([root]) => root);
      const rootScore = Math.min(...litBy.map((root) => hits[directIndex.get(root)!]!.score));
      neighbours.push({
        hit: {
          experience: recalled(row),
          score: Math.min(n.activation * topScore, rootScore),
          bm25Rank: null,
          vectorRank: null,
          cosineSimilarity: null,
          trace: projectFacts(this.admittedFacts(row.id, factsFromRow(row), input.allowEvidence), clockOf(row.scope_key), nowMs, params),
          via: "link",
          litBy: Object.freeze(litBy),
          activation: n.activation,
        },
        after: Math.max(...litBy.map((root) => directIndex.get(root)!)),
      });
    }
    neighbours.sort((a, b) => b.hit.score - a.hit.score || compareIds(a.hit.experience.id, b.hit.experience.id));

    const slots: ExperienceSearchHit[][] = hits.map(() => []);
    for (const { hit, after } of neighbours) {
      let slot = after;
      while (slot + 1 < hits.length && hits[slot + 1]!.score >= hit.score) slot += 1;
      slots[slot]!.push(hit);
    }
    return hits.flatMap((hit, i) => [hit, ...slots[i]!]);
  }

  consolidate(input: ConsolidatePassInput = {}): ConsolidatePassReport {
    const ceiling = requireSensitivity(input.sensitivityCeiling ?? "private");
    const maxEngrams = input.maxEngrams ?? CONSOLIDATE_MAX_ENGRAMS;
    if (!Number.isSafeInteger(maxEngrams) || maxEngrams < 1) throw new RangeError("maxEngrams must be a positive integer");
    const now = requireValidDate(input.now ?? new Date());
    const at = now.toISOString();
    const params = this.engramParams;
    const allowed = allowedSensitivitiesForCeiling(ceiling);
    const sensIn = `IN (${sqlPlaceholders(allowed.length)})`;
    const w = this.writes;

    const report = this.writeTransaction((): ConsolidatePassReport => {
      const batch = this.db
        .query<ConsolidateRow, SQLQueryBindings[]>(
          `SELECT ${CONSOLIDATE_COLS} FROM experiences e
           WHERE e.sensitivity ${sensIn} AND e.outcome != 'superseded' AND ${ordinaryDomainSql("e")}
           ORDER BY e.examined_at ASC, e.id ASC LIMIT ?`,
        )
        .all(...allowed, Math.min(maxEngrams, CONSOLIDATE_MAX_ENGRAMS));
      const stmtCandidates = this.db.query<ConsolidateRow, [string, string, string, string]>(
        `SELECT ${CONSOLIDATE_COLS} FROM experiences e
         WHERE e.domain = ? AND e.scope_key = ? AND e.sensitivity = ? AND e.id != ? AND e.outcome != 'superseded'
         ORDER BY e.updated_at DESC, e.id ASC LIMIT ${CONSOLIDATE_CANDIDATES_PER_ENGRAM}`,
      );
      const features = new Map<string, SimilarityFeatures>();
      const featuresOf = (row: ConsolidateRow): SimilarityFeatures => {
        let f = features.get(row.id);
        if (f === undefined) features.set(row.id, (f = similarityFeatures(row)));
        return f;
      };

      let linksFormed = 0;
      for (const row of batch) {
        const own = featuresOf(row);
        const similar: { readonly id: string; readonly similarity: number }[] = [];
        for (const candidate of stmtCandidates.all(row.domain, row.scope_key, row.sensitivity, row.id)) {
          const value = similarity(own, featuresOf(candidate));
          if (value !== null) similar.push({ id: candidate.id, similarity: value });
        }
        if (similar.length > 0) {
          similar.sort((a, b) => b.similarity - a.similarity || compareIds(a.id, b.id));
          const linkedNeighbors = new Set(w.neighbours.all(row.id, row.id).map((n) => n.id));
          let formed = 0;
          for (const { id } of similar) {
            if (formed >= CONSOLIDATE_NEW_LINKS_PER_ENGRAM) break;
            if (linkedNeighbors.has(id)) continue;
            this.upsertLinkInTx(row.id, id, "co_activated", params.newLinkWeight, at, "consolidate");
            linkedNeighbors.add(id);
            formed += 1;
          }
          linksFormed += formed;
        }
        w.setExamined.run(at, row.id);
      }

      const questionsRetired = this.db
        .query(
          `UPDATE engram_questions SET status = 'retired'
           WHERE status = 'open'
             AND (surfaced_count >= ${QUESTION_MAX_SURFACINGS} OR experience_id IN (SELECT id FROM experiences WHERE outcome = 'superseded'))
             AND experience_id IN (SELECT id FROM experiences WHERE sensitivity ${sensIn})`,
        )
        .run(...allowed).changes;

      const clockOf = this.makeTxClockLookup();
      const asked = new Set<string>();
      for (const chunk of chunked(batch.map((r) => r.id))) {
        for (const q of this.db
          .query<{ experience_id: string; kind: string }, string[]>(
            `SELECT experience_id, kind FROM engram_questions WHERE experience_id IN (${sqlPlaceholders(chunk.length)})`,
          )
          .all(...chunk)) {
          asked.add(`${q.experience_id}\0${q.kind}`);
        }
      }

      const candidateBatch: { readonly id: string; readonly kind: EngramQuestionKind }[] = [];
      for (const row of batch) {
        if (row.standing === 1 || row.is_lesson === 1) continue;
        const kind: EngramQuestionKind = row.outcome === "verified" ? "fact" : "lesson";
        if (!asked.has(`${row.id}\0${kind}`)) candidateBatch.push({ id: row.id, kind });
      }
      const factsById = this.fetchFactsByIds(candidateBatch.map((c) => c.id));
      const eligible: { readonly id: string; readonly kind: EngramQuestionKind; readonly trace: EngramTrace }[] = [];
      for (const { id, kind } of candidateBatch) {
        const factsRow = factsById.get(id);
        if (factsRow === undefined) continue;
        const facts = factsFromRow(factsRow);
        const clock = clockOf(facts.scopeKey);
        if (livedHoursBetween(clock, facts.createdAtMs, now.getTime()) < QUESTION_MIN_AGE_LIVED_HOURS) continue;
        const trace = projectFacts(facts, clock, now.getTime(), params);
        if (trace.state !== "active") eligible.push({ id, kind, trace });
      }
      eligible.sort(
        (a, b) =>
          (a.trace.state === "dormant" ? 1 : 0) - (b.trace.state === "dormant" ? 1 : 0) ||
          a.trace.strength - b.trace.strength ||
          compareIds(a.id, b.id),
      );
      let questionsQueued = 0;
      for (const { id, kind } of eligible.slice(0, QUESTIONS_PER_PASS)) {
        questionsQueued += w.insertQuestion.run(questionIdFor(id, kind), id, kind, at).changes;
      }
      return { examined: batch.length, linksFormed, questionsQueued, questionsRetired };
    })();

    if (report.linksFormed > 0) this.invalidateVectorCache();
    return report;
  }

  openQuestions(input: OpenQuestionsInput): EngramQuestion[] {
    const ceiling = requireSensitivity(input.sensitivityCeiling);
    // Consolidation queues ordinary memories only, just like questionWithin.
    if (!this.engramSchema || isExperimentDomain(input.domain ?? "")) return [];
    const limit = clampInt(input.limit, 5, 1, MAX_OPEN_QUESTIONS);
    const { clauses, params } = buildExperienceFilter(this.db, "e", {
      sensitivityCeiling: ceiling, excludeSuperseded: true,
      domain: input.domain ?? null, scopeKey: input.scopeKey ?? null,
    });
    // Visit only open questions. An unavailable source must never fill a
    // slot, and unrelated citations in the bank do not need to be checked.
    using rows = this.db.prepare<QuestionRow, SQLQueryBindings[]>(
      `SELECT ${QUESTION_COLS} FROM engram_questions q JOIN experiences e ON e.id = q.experience_id
       WHERE q.status = 'open' AND q.surfaced_count < ${QUESTION_MAX_SURFACINGS} AND ${clauses.join(" AND ")}
       ORDER BY q.asked_at ASC, q.id ASC`,
    );
    const listed: EngramQuestion[] = [];
    for (const row of rows.iterate(...params)) {
      if (input.allowEvidence && !admitsEvidence(input.allowEvidence, row.citations_json)) continue;
      listed.push(questionFromRow(row));
      if (listed.length === limit) break;
    }
    return listed;
  }

  surfaceQuestion(input: SurfaceQuestionInput): EngramQuestion | null {
    const w = this.writes;
    return this.writeTransaction((): EngramQuestion | null => {
      if (this.questionWithin(input.questionId, input.sensitivityCeiling, input) === null) return null;
      if (w.surfaceQuestion.run(input.questionId).changes === 0) return null;
      const shown = this.questionWithin(input.questionId, input.sensitivityCeiling, input);
      if (shown === null) throw new Error("unknown engram question");
      return shown;
    })();
  }

  answerQuestion(input: AnswerQuestionInput): AnswerQuestionResult {
    const sessionKey = normalizeSessionKey(input.sessionKey);
    const at = requireValidDate(input.now ?? new Date()).toISOString();
    const verdict = input.verdict;
    if (verdict !== undefined && !isStringIn(verdict, ENGRAM_ANSWER_VERDICTS)) {
      throw new RangeError(`invalid engram answer verdict: ${String(verdict)}`);
    }
    const w = this.writes;
    let changedText = false;
    const outcompeted = new Set<string>();

    const result = this.writeTransaction((): AnswerQuestionResult => {
      const question = this.questionWithin(input.questionId, input.sensitivityCeiling, input);
      if (question === null) throw new Error("unknown engram question");
      if (question.status !== "open") throw new Error(`engram question is ${question.status}`);
      const source = this.reads.getByIdFull.get(question.experienceId)!;
      this.markLivedHour(source.scope_key, at);
      const closeAndReload = (status: EngramQuestionStatus, v: EngramAnswerVerdict | null, includeSuperseded = false): EngramQuestion => {
        w.closeQuestion.run(status, at, v, question.id);
        const closed = this.questionWithin(question.id, input.sensitivityCeiling, { includeSuperseded, allowEvidence: input.allowEvidence });
        if (closed === null) throw new Error("unknown engram question");
        return closed;
      };

      if (verdict === "skip") return { question: closeAndReload("skipped", "skip") };
      if (question.kind === "lesson") {
        if (verdict !== undefined) throw new RangeError("a lesson question takes an answer, not a verdict");
        const answer = boundedText(input.answer, "answer");
        if (answer.length < MIN_LESSON_LENGTH) throw new RangeError(`a lesson needs at least ${MIN_LESSON_LENGTH} characters`);
        const lesson = this.insertDerivedInTx(source, source.condition, answer, true, at);
        this.upsertLinkInTx(source.id, lesson.id, "distilled_into", ANSWER_LINK_WEIGHT, at, "answer");
        changedText = true;
        return { question: closeAndReload("answered", null), lesson };
      }

      if (verdict === undefined) throw new RangeError("a fact question takes a verdict");
      if (verdict === "still_true") {
        this.recordUseInTx([source.id], sessionKey, at, input.sensitivityCeiling, outcompeted);
        return { question: closeAndReload("answered", verdict) };
      }
      if (verdict === "changed") {
        if (input.replacement === undefined) throw new RangeError("changed needs a replacement");
        const recommendation = boundedText(input.replacement.recommendation, "replacement.recommendation");
        if (recommendation.length === 0) throw new RangeError("replacement.recommendation must be non-empty");
        const condition =
          input.replacement.condition === undefined
            ? source.condition
            : boundedText(input.replacement.condition, "replacement.condition") || source.condition;
        const replacement = this.insertDerivedInTx(source, condition, recommendation, false, at);
        this.invalidateMembership(source, at, input.sensitivityCeiling, input.allowEvidence);
        if (w.supersede.run(at, source.id).changes !== 1) throw new Error("experience changed during correction");
        this.upsertLinkInTx(replacement.id, source.id, "contradicts", ANSWER_LINK_WEIGHT, at, "answer");
        changedText = true;
        return { question: closeAndReload("answered", verdict, true), replacement, supersededId: source.id };
      }
      if (verdict === "no_longer_true") {
        this.invalidateMembership(source, at, input.sensitivityCeiling, input.allowEvidence);
        if (w.supersede.run(at, source.id).changes !== 1) throw new Error("experience changed during correction");
        changedText = true;
        return { question: closeAndReload("answered", verdict, true), supersededId: source.id };
      }
      return { question: closeAndReload("answered", "unsure") };
    })();

    if (changedText) this.invalidateLocalCaches();
    else this.syncEngramFacts([result.question.experienceId, ...outcompeted]);
    return result;
  }

  briefing(input: EngramBriefingInput): EngramBriefing {
    if (!this.db.inTransaction) {
      return this.db.transaction(() => this.briefing(input)).deferred();
    }
    const ceiling = requireSensitivity(input.sensitivityCeiling);
    const maxChars = input.maxChars ?? BRIEFING_DEFAULT_CHARS;
    if (!Number.isSafeInteger(maxChars) || maxChars < BRIEFING_MIN_CHARS || maxChars > BRIEFING_MAX_CHARS) {
      throw new RangeError(`maxChars must be an integer from ${BRIEFING_MIN_CHARS} to ${BRIEFING_MAX_CHARS}`);
    }
    if (!this.engramSchema) {
      return renderEngramBriefing({ standing: [], recent: [], lessons: [], question: null }, maxChars);
    }
    const nowMs = requireValidDate(input.now ?? new Date()).getTime();
    const clockOf = this.livedClocks();
    const domain = input.domain?.trim() ?? "";
    const scopeKey = input.scopeKey?.trim() ?? "";
    const { clauses, params: filterParams } = buildExperienceFilter(this.db, "e", {
      sensitivityCeiling: ceiling,
      excludeSuperseded: true,
      domain,
      scopeKey,
      allowEvidence: input.allowEvidence,
      allowSupport: input.allow,
    });
    const where = clauses.join(" AND ");
    const rowsFor = (innerSql: string, limit: number): ExperienceHitRow[] =>
      this.db
        .query<ExperienceHitRow, SQLQueryBindings[]>(
          `SELECT ${EXPERIENCE_META_COLS}, ${this.factCols} FROM (${innerSql} LIMIT ?) m JOIN experiences e ON e.id = m.id ${this.factJoin}`,
        )
        .all(...filterParams, limit);
    const toBriefing = (row: ExperienceHitRow): BriefingEngram =>
      Object.freeze({
        id: row.id,
        domain: row.domain,
        scopeKey: row.scope_key,
        sensitivity: safeSensitivity(row.sensitivity),
        outcome: row.outcome as ExperienceOutcome,
        condition: row.scope_key === "sim-harnesses" ? recalled(row).condition : row.condition,
        recommendation: row.recommendation,
        touchedAt: touchedAt(row),
        state: projectFacts(this.admittedFacts(row.id, factsFromRow(row), input.allowEvidence), clockOf(row.scope_key), nowMs, this.engramParams).state,
      });
    const newestFirst = (a: ExperienceHitRow, b: ExperienceHitRow, key: (r: ExperienceHitRow) => string) =>
      key(b).localeCompare(key(a)) || compareIds(a.id, b.id);

    const allow = input.allow;
    const isAllowedRow = (row: Pick<ExperienceMetaRow, "id" | "domain" | "scope_key" | "sensitivity" | "citations_json" | "created_at">): boolean =>
      allow === undefined ||
      allow({
        id: row.id,
        domain: row.domain,
        scopeKey: row.scope_key,
        sensitivity: safeSensitivity(row.sensitivity),
        citations: parseStringArrayJson(row.citations_json),
        createdAt: row.created_at,
      });
    const scanCap = allow === undefined ? BRIEFING_SECTION_CAP : 200;
    const recentScanCap = allow === undefined ? BRIEFING_RECENT_CANDIDATES : 200;

    const pickSection = (flag: "standing" | "is_lesson", orderCol: "updated_at" | "created_at"): ExperienceHitRow[] =>
      rowsFor(`SELECT e.id FROM experiences e WHERE e.${flag} = 1 AND ${where} ORDER BY e.${orderCol} DESC, e.id ASC`, scanCap)
        .filter(isAllowedRow)
        .sort((a, b) => newestFirst(a, b, (r) => r[orderCol]))
        .slice(0, BRIEFING_SECTION_CAP);

    const standing = pickSection("standing", "updated_at");
    const lessons = pickSection("is_lesson", "created_at");
    const recentById = new Map<string, ExperienceHitRow>();
    for (const row of [
      ...rowsFor(`SELECT e.id FROM experiences e WHERE e.standing = 0 AND e.is_lesson = 0 AND ${where} ORDER BY e.created_at DESC, e.id ASC`, recentScanCap),
      ...rowsFor(
        `SELECT t.experience_id AS id FROM engram_trace t JOIN experiences e ON e.id = t.experience_id
         WHERE e.standing = 0 AND e.is_lesson = 0 AND ${where} ORDER BY t.last_used_at DESC, t.experience_id ASC`,
        recentScanCap,
      ),
    ]) {
      if (isAllowedRow(row)) recentById.set(row.id, row);
    }
    const recent = [...recentById.values()].sort((a, b) => newestFirst(a, b, touchedAt)).slice(0, BRIEFING_SECTION_CAP);

    const openCandidates = this.openQuestions(
      omitUndefined({
        sensitivityCeiling: ceiling,
        scopeKey: scopeKey || undefined,
        domain: domain || undefined,
        allowEvidence: input.allowEvidence,
        limit: allow === undefined ? 1 : MAX_OPEN_QUESTIONS,
      }),
    );
    let question: EngramQuestion | null = null;
    if (allow === undefined) {
      question = openCandidates[0] ?? null;
    } else if (openCandidates.length > 0) {
      const sourceRows = this.fetchMetaByIds(openCandidates.map((c) => c.experienceId));
      question = openCandidates.find((c) => {
        const src = sourceRows.get(c.experienceId);
        return src !== undefined && isAllowedRow(src);
      }) ?? null;
    }

    return renderEngramBriefing(
      { standing: standing.map(toBriefing), recent: recent.map(toBriefing), lessons: lessons.map(toBriefing), question },
      maxChars,
    );
  }

  private questionWithin(
    questionId: string,
    ceiling: MemtSensitivity,
    opts?: { readonly includeSuperseded?: boolean; readonly allowEvidence?: EvidenceCheck | undefined },
  ): EngramQuestion | null {
    requireSensitivity(ceiling);
    if (!this.engramSchema) return null;
    const allowed = allowedSensitivitiesForCeiling(ceiling);
    const supersededClause = opts?.includeSuperseded ? "" : "AND e.outcome != 'superseded' ";
    const row = this.db
      .query<QuestionRow, SQLQueryBindings[]>(
        `SELECT ${QUESTION_COLS} FROM engram_questions q JOIN experiences e ON e.id = q.experience_id
         WHERE q.id = ? ${supersededClause}AND ${ordinaryDomainSql("e")} AND e.sensitivity IN (${sqlPlaceholders(allowed.length)})`,
      )
      .get(questionId, ...allowed);
    return row === null || (opts?.allowEvidence && !admitsEvidence(opts.allowEvidence, row.citations_json))
      ? null : questionFromRow(row);
  }

  private insertDerivedInTx(
    source: ExperienceRow,
    condition: string,
    recommendation: string,
    isLesson: boolean,
    now: string,
  ): ExperienceRecord {
    const w = this.writes;
    const id = generatePrefixedId("exp");
    const citations = parseStringArrayJson(source.citations_json);
    const sensitivity = safeSensitivity(source.sensitivity);
    const confidence = 0.6;
    w.insertExp.run(
      id, source.domain, source.scope_key, sensitivity, condition, recommendation,
      "", "observed", JSON.stringify(citations), confidence, null,
      computeDedupKey(source.domain, source.scope_key, condition, recommendation),
      now, now, isLesson ? 1 : 0,
    );
    w.insertFts.run(id, source.domain, source.scope_key, condition, recommendation, "");
    w.indexSources(id, citations);
    return makeExperienceRecord({
      id, domain: source.domain, scope_key: source.scope_key, sensitivity,
      condition, recommendation, verification: "", outcome: "observed", citations,
      confidence, use_count: 0, internalized_in_snapshot: null, has_embedding: false, created_at: now, updated_at: now,
    });
  }

  private invalidateLocalCaches(): void {
    this.invalidateVectorCache();
    this.dedupScopeCache.clear();
    this.dedupScopeKeyById.clear();
  }

  getUninternalizedExperiences(filter: UninternalizedExperiencesFilter = {}): ExperienceRecord[] {
    if (filter.allowEvidence && !this.db.inTransaction) {
      return this.db.transaction(() => this.getUninternalizedExperiences(filter)).deferred();
    }
    const { clauses, params } = buildExperienceFilter(this.db, "e", omitUndefined({
      sensitivityCeiling: filter.sensitivityCeiling, domain: filter.domain ?? null, allowEvidence: filter.allowEvidence,
    }));
    clauses.unshift("e.internalized_in_snapshot IS NULL", "e.outcome IN ('verified', 'observed')");
    if (filter.minConfidence !== undefined) {
      clauses.push("e.confidence >= ?");
      params.push(clampUnit(filter.minConfidence, 0.5));
    }
    const limit = clampInt(filter.limit, 200, 1, 1000);
    return this.db
      .query<ExperienceMetaRow, SQLQueryBindings[]>(
        `SELECT ${EXPERIENCE_META_COLS} FROM experiences e WHERE ${clauses.join(" AND ")} ORDER BY e.confidence DESC, e.updated_at ASC LIMIT ?`,
      )
      .all(...params, limit)
      .map(metaRowToExperience);
  }

  markInternalized(experienceIds: readonly string[], snapshotName: string, now: string = new Date().toISOString()): number {
    if (experienceIds.length === 0) return 0;
    requireNonEmpty(snapshotName, "snapshotName");
    const w = this.writes;
    let updated = 0;
    this.writeTransaction(() => {
      for (const id of experienceIds) updated += w.markInternalized.run(snapshotName, now, id).changes;
    })();
    return updated;
  }

  purgeBySourceRefs(
    sourceRefs: readonly string[],
    options?: { readonly sensitivityCeiling?: MemtSensitivity },
  ): PurgeExperiencesResult {
    const targets = expandSourceRefTargets(sourceRefs, true);
    if (targets.length === 0) return { purgedIds: [], purgedCount: 0 };

    const lookup = () => {
      const toPurgeSet = new Set<string>();
      if (this.hasSourcesTable()) {
        for (const slice of chunked(targets)) {
          for (const row of this.db
            .query<{ experience_id: string }, string[]>(
              `SELECT DISTINCT experience_id FROM experience_sources WHERE source_ref IN (${sqlPlaceholders(slice.length)})`,
            )
            .all(...slice)) {
            toPurgeSet.add(row.experience_id);
          }
        }
      } else {
        const targetSet = new Set(targets);
        for (const row of this.db.query<{ id: string; citations_json: string }, []>(
          "SELECT id, citations_json FROM experiences WHERE citations_json != '[]'",
        ).all()) {
          if (parseStringArrayJson(row.citations_json).some((c) => normalizeSourceRefVariants(c).some((v) => targetSet.has(v)))) {
            toPurgeSet.add(row.id);
          }
        }
      }
      return toPurgeSet;
    };
    const w = this.writes;
    const prevSecureDelete = this.db.query<{ secure_delete: number }, []>("PRAGMA secure_delete").get()?.secure_delete ?? 0;
    this.db.exec("PRAGMA secure_delete = ON");
    const neighbours = new Set<string>();
    const ceiling = options?.sensitivityCeiling;
    let visiblePurgedCount = 0;
    let toPurge: string[];
    try {
      toPurge = this.writeTransaction((): string[] => {
        const directPurgedOutcomes = new Set<string>();
        const deleteOutcomeExplicitly = (outcomeId: string): void => {
          w.deleteOutcomeLinksByOutcome!.run(outcomeId);
          w.deleteOutcomeSourcesByOutcome!.run(outcomeId);
          w.deleteSessionOutcome!.run(outcomeId);
        };
        const assertOutcomePurgeCustody = (
          purgedExpIds: readonly string[],
          purgedOutcomeIds: ReadonlySet<string>,
        ): void => {
          if (!this.outcomeSchema) return;
          const expJson = JSON.stringify(purgedExpIds);
          const outJson = JSON.stringify([...purgedOutcomeIds]);
          if (
            this.db
              .query(
                `SELECT 1 FROM engram_outcome_links WHERE experience_id IN (SELECT value FROM json_each(?1))
                 UNION ALL SELECT 1 FROM engram_session_outcomes WHERE id IN (SELECT value FROM json_each(?2))
                 UNION ALL SELECT 1 FROM engram_outcome_links WHERE outcome_id IN (SELECT value FROM json_each(?2))
                 UNION ALL SELECT 1 FROM engram_session_outcome_sources WHERE outcome_id IN (SELECT value FROM json_each(?2))
                 UNION ALL SELECT 1 FROM engram_outcome_links l
                   WHERE NOT EXISTS (SELECT 1 FROM engram_session_outcomes o WHERE o.id = l.outcome_id)
                      OR NOT EXISTS (SELECT 1 FROM experiences e WHERE e.id = l.experience_id)
                 UNION ALL SELECT 1 FROM engram_session_outcome_sources s
                   WHERE NOT EXISTS (SELECT 1 FROM engram_session_outcomes o WHERE o.id = s.outcome_id)
                 LIMIT 1`,
              )
              .get(expJson, outJson)
          ) {
            throw new Error("session outcome purge did not remove the record");
          }
        };
        if (this.outcomeSchema) {
          for (const slice of chunked(targets)) {
            for (const row of this.db
              .query<{ outcome_id: string }, string[]>(
                `SELECT DISTINCT outcome_id FROM engram_session_outcome_sources WHERE source_ref IN (${sqlPlaceholders(slice.length)})`,
              )
              .all(...slice)) {
              directPurgedOutcomes.add(row.outcome_id);
            }
          }
          for (const outcomeId of directPurgedOutcomes) {
            deleteOutcomeExplicitly(outcomeId);
          }
        }
        const toPurgeSet = lookup();
        if (toPurgeSet.size === 0) {
          if (directPurgedOutcomes.size > 0) assertOutcomePurgeCustody([], directPurgedOutcomes);
          return [];
        }
        const dependents = erasureDependents(this.db);
        const ids = [...toPurgeSet];
        for (let i = 0; i < ids.length; i += 1) {
          const current = ids[i]!;
          const copied = w.lessonsOf.all(current).map(row => row.id);
          for (const child of copied.concat(dependents(current))) {
            if (!toPurgeSet.has(child)) {
              toPurgeSet.add(child);
              ids.push(child);
            }
          }
        }
        const touchedOutcomes = new Set<string>();
        if (this.outcomeSchema) {
          for (const slice of chunked(ids)) {
            for (const row of this.db
              .query<{ outcome_id: string }, string[]>(
                `SELECT DISTINCT outcome_id FROM engram_outcome_links WHERE experience_id IN (${sqlPlaceholders(slice.length)})`,
              )
              .all(...slice)) {
              touchedOutcomes.add(row.outcome_id);
            }
          }
        }
        const scopes = new Set<string>();
        const metaById = this.fetchMetaByIds(ids);
        for (const id of ids) {
          const meta = metaById.get(id) ?? null;
          if (meta !== null) {
            scopes.add(meta.scope_key);
            if (ceiling === undefined || isRowWithinCeiling(meta.sensitivity, ceiling)) visiblePurgedCount += 1;
          }
          for (const row of w.neighbours.all(id, id)) neighbours.add(row.id);
          if (this.engramSchema) for (const row of w.outcompetedBy.all(id)) neighbours.add(row.id);
          if (this.outcomeSchema) w.deleteOutcomeLinksByExp!.run(id);
          w.deleteExp.run(id);
        }
        if (this.outcomeSchema && touchedOutcomes.size > 0) {
          // Any outcome linked to a purged experience is tainted by that erased source
          // (and any outcome with no non-neutral links left has no surviving provenance).
          for (const outcomeId of touchedOutcomes) {
            deleteOutcomeExplicitly(outcomeId);
          }
        }
        // FTS ids aren't indexed. Delete one set instead of scanning the
        // entire posting store once per derivative. Bun's change count also
        // includes FK cascades, so verify the actual postcondition.
        const removed = JSON.stringify(ids);
        this.db.query("DELETE FROM experiences_fts WHERE id IN (SELECT value FROM json_each(?))").run(removed);
        if (this.db.query(`SELECT 1 FROM experiences WHERE id IN (SELECT value FROM json_each(?1))
            UNION ALL SELECT 1 FROM experiences_fts WHERE id IN (SELECT value FROM json_each(?1)) LIMIT 1`).get(removed)) {
          throw new Error("experience purge did not remove the record");
        }
        assertOutcomePurgeCustody(ids, new Set([...directPurgedOutcomes, ...touchedOutcomes]));
        if (this.engramSchema) {
          const dropHours = this.db.query<unknown, [string]>(
            "DELETE FROM engram_lived_hours WHERE scope_key = ?1 AND NOT EXISTS (SELECT 1 FROM experiences WHERE scope_key = ?1)",
          );
          for (const scopeKey of scopes) {
            if (dropHours.run(scopeKey).changes > 0) this.livedClockCache?.byScope.delete(scopeKey);
          }
        }
        return ids;
      })();
    } finally {
      if (prevSecureDelete !== 1) this.db.exec(prevSecureDelete ? "PRAGMA secure_delete = FAST" : "PRAGMA secure_delete = OFF");
    }

    for (const id of toPurge) {
      neighbours.delete(id);
      this.removeVectorCacheEntry(id);
      this.removeFromDedupCache(id);
    }
    this.syncEngramFacts(neighbours);

    return {
      purgedIds: Object.freeze(toPurge),
      purgedCount: toPurge.length,
      ...(ceiling === undefined ? {} : { visiblePurgedCount }),
    };
  }

  getExperience(id: string): ExperienceRecord | null {
    const row = this.reads.getByIdMeta.get(id);
    return row === null ? null : metaRowToExperience(row);
  }

  listExperienceDomains(filter: Pick<SearchExperiencesInput, "allowEvidence" | "sensitivityCeiling" | "limit">): string[] {
    if (filter.allowEvidence && !this.db.inTransaction) {
      return this.db.transaction(() => this.listExperienceDomains(filter)).deferred();
    }
    const { clauses, params } = buildExperienceFilter(this.db, "e", {
      sensitivityCeiling: filter.sensitivityCeiling, allowEvidence: filter.allowEvidence,
    });
    return this.db.query<{ domain: string }, SQLQueryBindings[]>(
      `SELECT DISTINCT e.domain FROM experiences e WHERE ${clauses.join(" AND ")} ORDER BY e.domain LIMIT ?`,
    ).all(...params, clampInt(filter.limit, 64, 1, 1000)).map(row => row.domain);
  }

  listExperiences(filter: Partial<Pick<SearchExperiencesInput,
    "allowEvidence" | "domain" | "sensitivityCeiling" | "outcomes" | "limit"
  >> = {}): ExperienceRecord[] {
    if (filter.allowEvidence && !this.db.inTransaction) {
      return this.db.transaction(() => this.listExperiences(filter)).deferred();
    }
    const { clauses, params } = buildExperienceFilter(this.db, "e", omitUndefined({
      sensitivityCeiling: filter.sensitivityCeiling, domain: filter.domain ?? null,
      allowEvidence: filter.allowEvidence, outcomes: filter.outcomes,
    }));
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.db
      .query<ExperienceMetaRow, SQLQueryBindings[]>(
        `SELECT ${EXPERIENCE_META_COLS} FROM experiences e ${where} ORDER BY e.updated_at DESC LIMIT ?`,
      )
      .all(...params, clampInt(filter.limit, 100, 1, 1000))
      .map(metaRowToExperience);
  }

  countExperiences(filter: {
    readonly sensitivityCeiling?: MemtSensitivity;
    readonly allowEvidence?: EvidenceCheck;
  } = {}): ExperienceCountStats {
    if (filter.allowEvidence && !this.db.inTransaction) {
      return this.db.transaction(() => this.countExperiences(filter)).deferred();
    }
    const { clauses, params } = buildExperienceFilter(this.db, "e", omitUndefined({
      sensitivityCeiling: filter.sensitivityCeiling, allowEvidence: filter.allowEvidence,
      excludeSuperseded: filter.allowEvidence !== undefined,
    }));
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const row = this.db
      .query<{ total: number; verified: number | null; observed: number | null; failed: number | null; uninternalized: number | null }, SQLQueryBindings[]>(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN outcome = 'verified' THEN 1 ELSE 0 END) AS verified,
           SUM(CASE WHEN outcome = 'observed' THEN 1 ELSE 0 END) AS observed,
           SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) AS failed,
           SUM(CASE WHEN internalized_in_snapshot IS NULL AND outcome IN ('verified', 'observed') THEN 1 ELSE 0 END) AS uninternalized
         FROM experiences e ${where}`,
      )
      .get(...params);
    return {
      total: row?.total ?? 0,
      uninternalized: row?.uninternalized ?? 0,
      verified: row?.verified ?? 0,
      observed: row?.observed ?? 0,
      failed: row?.failed ?? 0,
    };
  }

  close(): void {
    this.invalidateLocalCaches();
    this.ftsStmtCache.clear();
    this.inStmtCache.clear();
    if (this.ownsDb) this.db.close();
  }
}
