import type { Database, SQLQueryBindings, Statement } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import {
  MEMT_SENSITIVITY_ORDER,
  allowedSensitivitiesForCeiling,
  canonicalSourceRef,
  defaultMemtRegistryPath,
  hasEngramSchema,
  isMemtSensitivity,
  maxSensitivity,
  normalizeSourceRefVariants,
  openMemtRegistryDb,
  sha256Hex,
  withinSensitivityCeiling,
} from "./db";
import type { MemtSensitivity } from "./db";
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

export const EXPERIENCE_OUTCOMES = [
  "verified",
  "observed",
  "failed",
  "superseded",
] as const;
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
  readonly id?: string;
  readonly domain: string;
  readonly scope_key: string;
  readonly sensitivity: MemtSensitivity;
  /** Optional caller ceiling restricting which existing rows may be deduplicated against. */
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
  /** Set only on a neighbour reached through links by spreading activation. */
  readonly via?: "link";
  /** The direct hits whose activation reached this neighbour, strongest contribution first. */
  readonly litBy?: readonly string[];
  /** Summed arrival in `[spreadMinActivation, 1]`, relative to the top direct hit. */
  readonly activation?: number;
}

export interface SpreadActivationInput {
  /** Direct hits in rank order, as `searchExperiences` returned them. */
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
export const ENGRAM_ANSWER_VERDICTS = [
  "still_true",
  "changed",
  "no_longer_true",
  "unsure",
  "skip",
] as const;
export type EngramAnswerVerdict = (typeof ENGRAM_ANSWER_VERDICTS)[number];

export interface EngramQuestion {
  readonly id: string;
  readonly experienceId: string;
  readonly kind: EngramQuestionKind;
  readonly status: EngramQuestionStatus;
  /** A fixed template chosen by kind; never stored. */
  readonly prompt: string;
  readonly askedAt: string;
  readonly surfacedCount: number;
  readonly answeredAt?: string;
  readonly verdict?: EngramAnswerVerdict;
  /** The source engram's text, quoted data for the agent to answer against. */
  readonly condition: string;
  readonly recommendation: string;
}

export interface OpenQuestionsInput {
  readonly sensitivityCeiling: MemtSensitivity;
  readonly scopeKey?: string;
  readonly domain?: string;
  /** Default 5, at most 20. */
  readonly limit?: number;
}

export interface SurfaceQuestionInput {
  readonly questionId: string;
  readonly sensitivityCeiling: MemtSensitivity;
}

export interface AnswerQuestionInput {
  readonly questionId: string;
  /** Lesson questions: what the fading engram taught, at least 10 characters. */
  readonly answer?: string;
  /** Fact questions take one of the fact verdicts; `skip` closes either kind. */
  readonly verdict?: EngramAnswerVerdict;
  /** Required with `changed`: the text that replaces the source engram. */
  readonly replacement?: { readonly condition?: string; readonly recommendation: string };
  readonly sessionKey: string;
  readonly sensitivityCeiling: MemtSensitivity;
  readonly now?: Date;
}

export interface AnswerQuestionResult {
  readonly question: EngramQuestion;
  /** The lesson engram a lesson answer created. */
  readonly lesson?: ExperienceRecord;
  /** The engram a `changed` verdict recorded in place of the source. */
  readonly replacement?: ExperienceRecord;
  readonly supersededId?: string;
}

export interface ConsolidatePassInput {
  readonly now?: Date;
  readonly sensitivityCeiling?: MemtSensitivity;
  /** At most this many engrams are examined; capped at 100. */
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
  readonly sensitivityCeiling: MemtSensitivity;
  readonly scopeKey?: string;
  readonly domain?: string;
  /** Hard cap on `text`; default 2000, accepted range 200 to 20000. */
  readonly maxChars?: number;
  readonly now?: Date;
  /** Optional caller-supplied authorization filter applied to every engram and open question. */
  readonly allow?: (candidate: EngramBriefingCandidate) => boolean;
}

export interface MarkOutcomeOptions {
  readonly confidence?: number;
  readonly verification?: string;
  readonly addCitations?: readonly string[];
  /** Counts as a use of the engram, once per engram per `sessionKey`. */
  readonly incrementUseCount?: boolean;
  /** Defaults to `verify:<UTC date>`, so a verification counts at most once per engram per day. */
  readonly sessionKey?: string;
  readonly now?: string;
}

export const ENGRAM_LINK_RELATIONS = [
  "co_activated",
  "distilled_into",
  "supports",
  "contradicts",
] as const;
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
  readonly ids: readonly string[];
  readonly sessionKey: string;
  readonly now?: Date;
  /** Engrams above this ceiling are reported as unknown and left untouched. */
  readonly sensitivityCeiling?: MemtSensitivity;
}

export interface RecordUseResult {
  readonly reinforced: readonly string[];
  readonly alreadyThisSession: readonly string[];
  readonly unknown: readonly string[];
  readonly linksFormed: number;
}

export interface AddLinkInput {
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

interface ExperienceRow {
  id: string;
  domain: string;
  scope_key: string;
  sensitivity: string;
  condition: string;
  recommendation: string;
  verification: string;
  outcome: string;
  citations_json: string;
  confidence: number;
  use_count: number;
  internalized_in_snapshot: string | null;
  embedding: Uint8Array | null;
  dedup_key: string;
  created_at: string;
  updated_at: string;
}

interface ExperienceMetaRow {
  id: string;
  domain: string;
  scope_key: string;
  sensitivity: string;
  condition: string;
  recommendation: string;
  verification: string;
  outcome: string;
  citations_json: string;
  confidence: number;
  use_count: number;
  internalized_in_snapshot: string | null;
  has_embedding: number;
  created_at: string;
  updated_at: string;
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

/** What the trace projection needs about one engram, independent of the clock. */
interface EngramFacts {
  /** Whose lived clock the engram ages on. */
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

const EXPERIENCE_META_COLS = `e.id, e.domain, e.scope_key, e.sensitivity, e.condition, e.recommendation,
  e.verification, e.outcome, e.citations_json, e.confidence, e.use_count,
  e.internalized_in_snapshot,
  (e.embedding IS NOT NULL AND length(e.embedding) > 0) AS has_embedding,
  e.created_at, e.updated_at`;

const sensitivityRankSql = (column: string): string =>
  `CASE ${column} ${Object.entries(MEMT_SENSITIVITY_ORDER)
    .map(([name, rank]) => `WHEN '${name}' THEN ${rank}`)
    .join(" ")} ELSE ${MEMT_SENSITIVITY_ORDER.private} END`;

/**
 * Links counted for an engram, in one direction: only those whose other end
 * is no more sensitive than the engram itself, so whoever may see the engram
 * may see everything counted, and never `contradicts`, which is no support.
 */
const countedLinksSql = (near: "source_id" | "target_id", far: "source_id" | "target_id"): string =>
  `(SELECT count(*) FROM engram_links l JOIN experiences o ON o.id = l.${far}
     WHERE l.${near} = e.id AND l.relation != 'contradicts'
       AND ${sensitivityRankSql("o.sensitivity")} <= ${sensitivityRankSql("e.sensitivity")})`;

/**
 * Distinct close competitors used since the engram's last use, so a burst of
 * reports from many sessions counts once. Under the same rule as the link
 * count, only competitors no more sensitive than the engram count.
 */
const OUTCOMPETED_SQL = `(SELECT count(DISTINCT i.cause_id) FROM engram_interference i JOIN experiences c ON c.id = i.cause_id
     WHERE i.experience_id = e.id AND i.at > t.last_used_at
       AND ${sensitivityRankSql("c.sensitivity")} <= ${sensitivityRankSql("e.sensitivity")})`;

const ENGRAM_FACT_COLS = `e.standing AS standing, e.is_lesson AS is_lesson,
  t.strength AS trace_strength, t.stability AS trace_stability,
  t.accessibility AS trace_accessibility, t.as_of_lived_hours AS trace_as_of,
  t.use_count AS trace_use_count, t.spaced_uses AS trace_spaced_uses,
  t.last_used_at AS trace_last_used_at,
  ${countedLinksSql("source_id", "target_id")} + ${countedLinksSql("target_id", "source_id")} AS link_count,
  ${OUTCOMPETED_SQL} AS outcompeted`;
const ENGRAM_FACT_JOIN = "LEFT JOIN engram_trace t ON t.experience_id = e.id";
const LEGACY_FACT_COLS = `0 AS standing, 0 AS is_lesson, NULL AS trace_strength, NULL AS trace_stability,
  NULL AS trace_accessibility, NULL AS trace_as_of, NULL AS trace_use_count,
  NULL AS trace_spaced_uses, NULL AS trace_last_used_at, 0 AS link_count, 0 AS outcompeted`;

const MAX_USE_IDS_PER_CALL = 100;
const MAX_SESSION_KEY_LENGTH = 200;
const MAX_LINKS_OF = 100;
const FORMED_BY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

const SPREAD_LINKS_PER_NODE = 5;
const SPREAD_HOPS = 2;
/** Hop-2 expansion starts from at most this many hop-1 neighbours, strongest first. */
const SPREAD_MAX_FRONTIER = 50;

/** Two engrams are similar at cosine >= this when both carry embeddings of one size, at token overlap >= the other otherwise. */
const SIMILAR_MIN_COSINE = 0.7;
const SIMILAR_MIN_OVERLAP = 0.3;

const CONSOLIDATE_MAX_ENGRAMS = 100;
const CONSOLIDATE_NEW_LINKS_PER_ENGRAM = 5;
/** Same-scope candidates compared with each examined engram, most recently updated first. */
const CONSOLIDATE_CANDIDATES_PER_ENGRAM = 200;

/** A use logs at most this many competitors, the most similar among the most recently used candidates. */
const INTERFERENCE_MAX_COMPETITORS = 5;
const INTERFERENCE_CANDIDATES = 200;

const QUESTIONS_PER_PASS = 2;
const QUESTION_MIN_AGE_LIVED_HOURS = 24;
const QUESTION_MAX_SURFACINGS = 3;
const MAX_OPEN_QUESTIONS = 20;
const MIN_LESSON_LENGTH = 10;
const MAX_ANSWER_LENGTH = 2000;
/** Weight of the `distilled_into` link from a source to its lesson, and of the `contradicts` link from a replacement to the engram it supersedes. */
const ANSWER_LINK_WEIGHT = 0.9;
const QUESTION_PROMPTS: Readonly<Record<EngramQuestionKind, string>> = {
  lesson: "This engram is fading. What did it teach you?",
  fact: "Is this still true?",
};

const BRIEFING_SECTION_CAP = 5;
/** Candidates read per ordering for the "left off" section before merging. */
const BRIEFING_RECENT_CANDIDATES = 20;
const BRIEFING_DEFAULT_CHARS = 2000;
const BRIEFING_MIN_CHARS = 200;
const BRIEFING_MAX_CHARS = 20_000;

const IS_LITTLE_ENDIAN =
  new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;

const OUTCOME_BIT: Readonly<Record<ExperienceOutcome, number>> = {
  verified: 1,
  observed: 2,
  failed: 4,
  superseded: 8,
};

const FTS_STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "being", "but", "by",
  "can", "could", "did", "do", "does", "doing", "for", "from", "had", "has",
  "have", "having", "he", "her", "hers", "him", "his", "how", "i", "if", "in",
  "into", "is", "it", "its", "me", "my", "no", "nor", "not", "of", "on", "or",
  "our", "ours", "out", "she", "should", "so", "some", "than", "that", "the",
  "their", "theirs", "them", "then", "there", "these", "they", "this", "those",
  "to", "too", "up", "us", "very", "was", "we", "were", "what", "when", "where",
  "which", "while", "who", "whom", "why", "will", "with", "would", "you", "your",
  "yours",
]);

const MAX_DEDUP_SCOPES = 4096;
/** Scopes whose lived clocks the read path remembers at once; past this the memo starts over. */
const MAX_CACHED_SCOPE_CLOCKS = 1024;
const MAX_DEDUP_ENTRIES_PER_SCOPE = 100;
const MAX_CACHED_FTS_STATEMENTS = 64;

function outcomeToBit(raw: string): number {
  switch (raw) {
    case "verified":
      return 1;
    case "observed":
      return 2;
    case "failed":
      return 4;
    case "superseded":
      return 8;
    default:
      return 0;
  }
}

function sensitivityToRank(raw: string): number {
  return isMemtSensitivity(raw) ? MEMT_SENSITIVITY_ORDER[raw] : 3;
}

function generateExperienceId(): string {
  const ts = Date.now().toString(36).padStart(9, "0");
  const rand = randomBytes(6).toString("hex");
  return `exp_${ts}_${rand}`;
}

function normalizeTextForDedup(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function tokenizeNormalized(value: string): Set<string> {
  const norm = normalizeTextForDedup(value);
  if (norm.length === 0) return new Set();
  const out = new Set<string>();
  for (const token of norm.split(" ")) {
    if (token.length >= 2) out.add(token);
  }
  return out;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let intersection = 0;
  for (const token of small) {
    if (large.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function computeDedupKey(
  domain: string,
  scopeKey: string,
  condition: string,
  recommendation: string,
): string {
  return sha256Hex(
    [
      domain.trim().toLowerCase(),
      scopeKey.trim().toLowerCase(),
      normalizeTextForDedup(condition),
      normalizeTextForDedup(recommendation),
    ].join("\0"),
  );
}

export function encodeFloat32Vector(
  vector: Float32Array | readonly number[],
): Uint8Array {
  const len = vector.length;
  const bytes = new Uint8Array(len * 4);
  if (IS_LITTLE_ENDIAN) {
    const f32 = new Float32Array(bytes.buffer, 0, len);
    for (let i = 0; i < len; i += 1) {
      const val = vector[i];
      if (val === undefined || !Number.isFinite(val)) {
        throw new RangeError(
          `embedding vector contains non-finite value at index ${i}`,
        );
      }
      f32[i] = val;
    }
    return bytes;
  }
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < len; i += 1) {
    const val = vector[i];
    if (val === undefined || !Number.isFinite(val)) {
      throw new RangeError(
        `embedding vector contains non-finite value at index ${i}`,
      );
    }
    view.setFloat32(i * 4, val, true);
  }
  return bytes;
}

export function decodeFloat32Vector(bytes: Uint8Array): Float32Array {
  if (bytes.byteLength % 4 !== 0) {
    return new Float32Array(0);
  }
  const count = bytes.byteLength >>> 2;
  const out = new Float32Array(count);
  if (IS_LITTLE_ENDIAN && (bytes.byteOffset & 3) === 0) {
    out.set(new Float32Array(bytes.buffer, bytes.byteOffset, count));
    return out;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < count; i += 1) {
    out[i] = view.getFloat32(i * 4, true);
  }
  return out;
}

function encodeAndNormalizeFloat32(
  vector: Float32Array | readonly number[],
): { blob: Uint8Array; unit: Float32Array | null } {
  const len = vector.length;
  const blob = new Uint8Array(len * 4);
  if (len === 0) return { blob, unit: null };

  let normSq = 0;
  if (IS_LITTLE_ENDIAN) {
    const f32 = new Float32Array(blob.buffer, 0, len);
    for (let i = 0; i < len; i += 1) {
      const val = vector[i];
      if (val === undefined || !Number.isFinite(val)) {
        throw new RangeError(
          `embedding vector contains non-finite value at index ${i}`,
        );
      }
      f32[i] = val;
      normSq += val * val;
    }
    if (normSq <= 0 || !Number.isFinite(normSq)) return { blob, unit: null };
    const inv = 1 / Math.sqrt(normSq);
    const unit = new Float32Array(len);
    for (let i = 0; i < len; i += 1) unit[i] = f32[i]! * inv;
    return { blob, unit };
  }

  const view = new DataView(blob.buffer);
  for (let i = 0; i < len; i += 1) {
    const val = vector[i];
    if (val === undefined || !Number.isFinite(val)) {
      throw new RangeError(
        `embedding vector contains non-finite value at index ${i}`,
      );
    }
    view.setFloat32(i * 4, val, true);
    normSq += val * val;
  }
  if (normSq <= 0 || !Number.isFinite(normSq)) return { blob, unit: null };
  const inv = 1 / Math.sqrt(normSq);
  const unit = new Float32Array(len);
  for (let i = 0; i < len; i += 1) unit[i] = (vector[i] ?? 0) * inv;
  return { blob, unit };
}

function normalizeToUnitFloat32(
  vector: Float32Array | readonly number[],
): Float32Array | null {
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
  for (let i = 0; i < len; i += 1) {
    unit[i] = (vector[i] ?? 0) * inv;
  }
  return unit;
}

function decodeAndNormalizeInto(
  bytes: Uint8Array,
  target: Float32Array,
  targetOffset: number,
  dim: number,
): boolean {
  if (bytes.byteLength !== dim * 4) return false;
  let normSq = 0;
  if (IS_LITTLE_ENDIAN && (bytes.byteOffset & 3) === 0) {
    const src = new Float32Array(bytes.buffer, bytes.byteOffset, dim);
    for (let i = 0; i < dim; i += 1) {
      const v = src[i]!;
      if (!Number.isFinite(v)) return false;
      normSq += v * v;
    }
    if (normSq <= 0 || !Number.isFinite(normSq)) return false;
    const inv = 1 / Math.sqrt(normSq);
    for (let i = 0; i < dim; i += 1) {
      target[targetOffset + i] = src[i]! * inv;
    }
    return true;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < dim; i += 1) {
    const v = view.getFloat32(i * 4, true);
    if (!Number.isFinite(v)) return false;
    target[targetOffset + i] = v;
    normSq += v * v;
  }
  if (normSq <= 0 || !Number.isFinite(normSq)) return false;
  const inv = 1 / Math.sqrt(normSq);
  for (let i = 0; i < dim; i += 1) {
    target[targetOffset + i] = target[targetOffset + i]! * inv;
  }
  return true;
}

function unitDotPacked(
  query: Float32Array,
  packed: Float32Array,
  base: number,
  dim: number,
): number {
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  let i = 0;
  const limit4 = dim - 3;
  for (; i < limit4; i += 4) {
    const b = base + i;
    s0 += query[i]! * packed[b]!;
    s1 += query[i + 1]! * packed[b + 1]!;
    s2 += query[i + 2]! * packed[b + 2]!;
    s3 += query[i + 3]! * packed[b + 3]!;
  }
  let dot = s0 + s1 + s2 + s3;
  for (; i < dim; i += 1) {
    dot += query[i]! * packed[base + i]!;
  }
  return dot;
}

function unitDotPackedPair(
  packedA: Float32Array,
  baseA: number,
  packedB: Float32Array,
  baseB: number,
  dim: number,
): number {
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  let i = 0;
  const limit4 = dim - 3;
  for (; i < limit4; i += 4) {
    s0 += packedA[baseA + i]! * packedB[baseB + i]!;
    s1 += packedA[baseA + i + 1]! * packedB[baseB + i + 1]!;
    s2 += packedA[baseA + i + 2]! * packedB[baseB + i + 2]!;
    s3 += packedA[baseA + i + 3]! * packedB[baseB + i + 3]!;
  }
  let dot = s0 + s1 + s2 + s3;
  for (; i < dim; i += 1) {
    dot += packedA[baseA + i]! * packedB[baseB + i]!;
  }
  return dot;
}

export function cosineSimilarity(
  a: Float32Array | readonly number[],
  b: Float32Array | readonly number[],
): number {
  const len = a.length;
  if (len === 0 || len !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  let i = 0;
  const limit4 = len - 3;
  for (; i < limit4; i += 4) {
    const a0 = a[i] ?? 0;
    const b0 = b[i] ?? 0;
    const a1 = a[i + 1] ?? 0;
    const b1 = b[i + 1] ?? 0;
    const a2 = a[i + 2] ?? 0;
    const b2 = b[i + 2] ?? 0;
    const a3 = a[i + 3] ?? 0;
    const b3 = b[i + 3] ?? 0;
    dot += a0 * b0 + a1 * b1 + a2 * b2 + a3 * b3;
    normA += a0 * a0 + a1 * a1 + a2 * a2 + a3 * a3;
    normB += b0 * b0 + b1 * b1 + b2 * b2 + b3 * b3;
  }
  for (; i < len; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  const denom = Math.sqrt(normA * normB);
  if (denom === 0 || !Number.isFinite(denom)) return 0;
  return dot / denom;
}

function clampConfidence(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.max(0, Math.min(1, value));
}

function parseCitationsJson(raw: string): string[] {
  if (raw === "[]" || raw.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === "string");
    }
  } catch {
    // fallback
  }
  return [];
}

function mergeCitations(
  existing: readonly string[],
  incoming: readonly string[],
): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const item of [...existing, ...incoming]) {
    const trimmed = item.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      merged.push(trimmed);
    }
  }
  return merged;
}

function metaRowToExperience(row: ExperienceMetaRow): ExperienceRecord {
  return Object.freeze({
    id: row.id,
    domain: row.domain,
    scope_key: row.scope_key,
    sensitivity: isMemtSensitivity(row.sensitivity) ? row.sensitivity : "private",
    condition: row.condition,
    recommendation: row.recommendation,
    verification: row.verification,
    outcome: row.outcome as ExperienceOutcome,
    citations: Object.freeze(parseCitationsJson(row.citations_json)),
    confidence: row.confidence,
    use_count: row.use_count,
    internalized_in_snapshot: row.internalized_in_snapshot,
    has_embedding: row.has_embedding !== 0,
    created_at: row.created_at,
    updated_at: row.updated_at,
  });
}

interface AnalyzedQueryTerm {
  readonly raw: string;
  readonly stem: string | null;
  readonly allowPrefix: boolean;
}

function stemEnglishToken(token: string): { stem: string | null; allowPrefix: boolean } {
  if (token.length < 4 || !/^[a-z]+$/.test(token)) {
    return { stem: null, allowPrefix: false };
  }

  if (token.length >= 7 && token.endsWith("ations")) {
    return { stem: token.slice(0, -5), allowPrefix: true };
  }
  if (token.length >= 6 && token.endsWith("ation")) {
    return { stem: token.slice(0, -4), allowPrefix: true };
  }
  if (token.length >= 7 && token.endsWith("ments")) {
    return { stem: token.slice(0, -5), allowPrefix: true };
  }
  if (token.length >= 6 && token.endsWith("ment")) {
    return { stem: token.slice(0, -4), allowPrefix: true };
  }
  if (token.length >= 6 && token.endsWith("ying")) {
    const base = token.slice(0, -4);
    if (base.length >= 4) return { stem: base, allowPrefix: true };
  }
  if (token.length >= 6 && token.endsWith("ing")) {
    let base = token.slice(0, -3);
    if (base.length >= 4 && /(?:pp|tt|nn|mm|gg|dd|bb|rr)$/.test(base)) {
      base = base.slice(0, -1);
    }
    if (base.length >= 4) return { stem: base, allowPrefix: true };
    if (base.length === 3) return { stem: base, allowPrefix: false };
  }
  if (token.length >= 6 && token.endsWith("ied")) {
    const base = token.slice(0, -3);
    if (base.length >= 4) return { stem: base, allowPrefix: true };
  }
  if (token.length >= 5 && token.endsWith("ies")) {
    const base = token.slice(0, -3);
    if (base.length >= 4) return { stem: base, allowPrefix: true };
    if (base.length === 3) return { stem: `${base}y`, allowPrefix: false };
  }
  if (token.length >= 5 && token.endsWith("ed")) {
    let base = token.slice(0, -2);
    if (base.length >= 4 && /(?:pp|tt|nn|mm|gg|dd|bb|rr)$/.test(base)) {
      base = base.slice(0, -1);
    }
    if (base.length >= 4) return { stem: base, allowPrefix: true };
    if (base.length === 3) return { stem: base, allowPrefix: false };
  }
  if (token.length >= 5 && /(?:sh|ch|ss|x|z)es$/.test(token)) {
    const base = token.slice(0, -2);
    if (base.length >= 3) return { stem: base, allowPrefix: base.length >= 4 };
  }
  if (
    token.length >= 4 &&
    token.endsWith("s") &&
    !token.endsWith("ss") &&
    !token.endsWith("us") &&
    !token.endsWith("is")
  ) {
    const base = token.slice(0, -1);
    if (base.length >= 4) return { stem: base, allowPrefix: true };
    if (base.length === 3) return { stem: base, allowPrefix: false };
  }
  if (token.length >= 6 && token.endsWith("ly")) {
    const base = token.slice(0, -2);
    if (base.length >= 4) return { stem: base, allowPrefix: true };
  }
  return { stem: null, allowPrefix: false };
}

function analyzeQueryForFts5(raw: string): AnalyzedQueryTerm[] {
  const matches = raw.match(/[\p{L}\p{N}_]+/gu);
  if (matches === null) return [];

  const allTokens: string[] = [];
  const seenAll = new Set<string>();
  for (const token of matches) {
    const lower = token.toLowerCase();
    if (lower.length > 0 && !seenAll.has(lower)) {
      seenAll.add(lower);
      allTokens.push(lower);
    }
    if (allTokens.length >= 24) break;
  }
  if (allTokens.length === 0) return [];

  const filtered = allTokens.filter(
    (t) =>
      !FTS_STOPWORDS.has(t) &&
      (t.length >= 2 || /[0-9]/.test(t)),
  );
  const chosen = filtered.length > 0 ? filtered : allTokens;

  return chosen.map((token) => {
    const { stem, allowPrefix } = stemEnglishToken(token);
    return { raw: token, stem, allowPrefix };
  });
}

function escapeFtsQuote(token: string): string {
  return token.replaceAll('"', "");
}

function buildSmartFts5Expression(
  terms: readonly AnalyzedQueryTerm[],
  mode: "AND" | "OR",
): string {
  const parts: string[] = [];
  for (const term of terms) {
    const safeRaw = escapeFtsQuote(term.raw);
    if (safeRaw.length === 0) continue;
    if (term.stem !== null && term.stem !== term.raw) {
      const safeStem = escapeFtsQuote(term.stem);
      if (term.allowPrefix) {
        parts.push(`("${safeRaw}" OR "${safeStem}"*)`);
      } else {
        parts.push(`("${safeRaw}" OR "${safeStem}")`);
      }
    } else {
      parts.push(`"${safeRaw}"`);
    }
  }
  return parts.join(` ${mode} `);
}

function buildSimpleFts5Expression(
  terms: readonly AnalyzedQueryTerm[],
  mode: "AND" | "OR",
): string {
  return terms
    .map((t) => `"${escapeFtsQuote(t.raw)}"`)
    .filter((s) => s.length > 2)
    .join(` ${mode} `);
}

function computeLexicalCoverage(
  row: ExperienceMetaRow,
  terms: readonly AnalyzedQueryTerm[],
): { coverage: number; exactRatio: number } {
  if (terms.length === 0) return { coverage: 1, exactRatio: 1 };
  const haystack =
    `${row.domain} ${row.scope_key} ${row.condition} ${row.recommendation} ${row.verification}`.toLowerCase();
  let matched = 0;
  let exactMatched = 0;
  for (const term of terms) {
    if (haystack.includes(term.raw)) {
      matched += 1;
      exactMatched += 1;
    } else if (term.stem !== null && haystack.includes(term.stem)) {
      matched += 1;
    }
  }
  return {
    coverage: matched / terms.length,
    exactRatio: exactMatched / terms.length,
  };
}

function outcomeWeight(outcome: string, params: EngramParams): number {
  switch (outcome) {
    case "verified":
      return params.verifiedWeight;
    case "observed":
      return params.observedWeight;
    case "failed":
      return params.failedWeight;
    default:
      return params.supersededWeight;
  }
}

function outcomeFromBit(bit: number): ExperienceOutcome {
  switch (bit) {
    case 1:
      return "verified";
    case 2:
      return "observed";
    case 4:
      return "failed";
    default:
      return "superseded";
  }
}

/** Lexical and vector evidence fused by reciprocal rank; either side may be absent. */
function fusedRelevance(
  bm25Rank: number | null,
  coverage: number,
  vectorRank: number | null,
  cosine: number | null,
  rrfK: number,
): number {
  let relevance = 0;
  if (bm25Rank !== null) {
    const lexFactor =
      coverage >= 0.55 ? 0.85 + 0.3 * coverage : 0.16 + 1.25 * coverage;
    relevance += (1 / (rrfK + bm25Rank)) * lexFactor;
  }
  if (vectorRank !== null) {
    const clampedCos = Math.max(0, Math.min(1, cosine ?? 0));
    relevance +=
      (1 / (rrfK + vectorRank)) * (0.45 + 0.55 * clampedCos) +
      0.022 * clampedCos * clampedCos;
  }
  if (
    bm25Rank !== null &&
    vectorRank !== null &&
    coverage >= 0.4 &&
    (cosine ?? 0) >= 0.35
  ) {
    relevance *= 1.12;
  }
  return relevance;
}

interface ScoreInput {
  readonly relevance: number;
  readonly confidence: number;
  readonly outcome: string;
  readonly trace: EngramTrace;
}

/**
 * The one scoring implementation, applied to a query's whole candidate list:
 * fused relevance, tie-broken by use among the candidates within the margin
 * of the best relevance, then weighted by confidence and outcome.
 *
 * The margin is judged on fused relevance before the confidence and outcome
 * weights. Those weights are priors about the engram, not about how well it
 * matches this query, and their spread (up to 1.2x from outcome alone) is
 * wider than the reciprocal-rank gap between neighbouring matches (about 1.6%
 * per rank at k = 60), so a margin taken after them would let the priors
 * decide which engrams count as tied.
 */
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

/** `clock` must be the lived clock of the engram's own scope. */
function projectFacts(
  facts: EngramFacts,
  clock: LivedClock,
  nowMs: number,
  params: EngramParams,
): EngramTrace {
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
    throw new RangeError(
      `sessionKey must be 1 to ${MAX_SESSION_KEY_LENGTH} characters`,
    );
  }
  return key;
}

function requireValidDate(now: Date): Date {
  if (!Number.isFinite(now.getTime())) throw new RangeError("invalid now timestamp");
  return now;
}

function isEngramLinkRelation(value: unknown): value is EngramLinkRelation {
  return (
    typeof value === "string" &&
    (ENGRAM_LINK_RELATIONS as readonly string[]).includes(value)
  );
}

/** A bank-owned lived clock; only `markLivedHour` appends to it. */
interface ScopeClock extends LivedClock {
  readonly hours: number[];
}

interface CompetitorRow {
  id: string;
  condition: string;
  recommendation: string;
  embedding: Uint8Array | null;
}

interface UseReplayRow {
  experience_id: string;
  used_at: string;
  created_at: string;
  scope_key: string;
}

interface LinkRow {
  source_id: string;
  target_id: string;
  relation: string;
  weight: number;
  formed_at: string;
  formed_by: string;
}

function linkFromRow(row: LinkRow): EngramLink {
  return Object.freeze({
    sourceId: row.source_id,
    targetId: row.target_id,
    relation: isEngramLinkRelation(row.relation) ? row.relation : "co_activated",
    weight: row.weight,
    formedAt: row.formed_at,
    formedBy: row.formed_by,
  });
}

function mergeOutcomes(
  existing: ExperienceOutcome,
  incoming: ExperienceOutcome,
): ExperienceOutcome {
  if (incoming === "superseded" || incoming === "failed") return incoming;
  if (existing === "verified" || incoming === "verified") return "verified";
  return incoming;
}

function createVectorBucket(dim: number, initialCapacity = 64): VectorBucket {
  return {
    dim,
    count: 0,
    capacity: initialCapacity,
    data: new Float32Array(initialCapacity * dim),
    ids: new Array<string>(initialCapacity),
    domains: new Array<string>(initialCapacity),
    scopeKeys: new Array<string>(initialCapacity),
    sensitivityRanks: new Uint8Array(initialCapacity),
    outcomeBits: new Uint8Array(initialCapacity),
    confidences: new Float32Array(initialCapacity),
    updatedAtMs: new Float64Array(initialCapacity),
    facts: new Array<EngramFacts>(initialCapacity),
    indexById: new Map<string, number>(),
  };
}

function ensureBucketCapacity(bucket: VectorBucket, needed: number): void {
  if (needed <= bucket.capacity) return;
  let nextCap = bucket.capacity;
  while (nextCap < needed) nextCap *= 2;
  const nextData = new Float32Array(nextCap * bucket.dim);
  nextData.set(bucket.data.subarray(0, bucket.count * bucket.dim));
  const nextSens = new Uint8Array(nextCap);
  nextSens.set(bucket.sensitivityRanks.subarray(0, bucket.count));
  const nextOut = new Uint8Array(nextCap);
  nextOut.set(bucket.outcomeBits.subarray(0, bucket.count));
  const nextConf = new Float32Array(nextCap);
  nextConf.set(bucket.confidences.subarray(0, bucket.count));
  const nextUpdated = new Float64Array(nextCap);
  nextUpdated.set(bucket.updatedAtMs.subarray(0, bucket.count));
  bucket.data = nextData;
  bucket.sensitivityRanks = nextSens;
  bucket.outcomeBits = nextOut;
  bucket.confidences = nextConf;
  bucket.updatedAtMs = nextUpdated;
  bucket.facts.length = nextCap;
  bucket.ids.length = nextCap;
  bucket.domains.length = nextCap;
  bucket.scopeKeys.length = nextCap;
  bucket.capacity = nextCap;
}

const DEFAULT_SEARCH_OUTCOMES: readonly ExperienceOutcome[] = ["verified", "observed", "failed"];

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sumValues(values: ReadonlyMap<string, number>): number {
  let total = 0;
  for (const value of values.values()) total += value;
  return total;
}

function* chunked<T>(items: readonly T[], size: number): Generator<T[]> {
  for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size);
}

function touchedAt(row: ExperienceHitRow): string {
  const used = row.trace_last_used_at;
  return used !== null && used > row.created_at ? used : row.created_at;
}

function boundedText(raw: string | undefined, field: string): string {
  const text = (raw ?? "").trim();
  if (text.length > MAX_ANSWER_LENGTH) {
    throw new RangeError(`${field} must be at most ${MAX_ANSWER_LENGTH} characters`);
  }
  return text;
}

/** Deterministic per (engram, kind), so a question id carries no text and re-queueing is idempotent. */
function questionIdFor(experienceId: string, kind: EngramQuestionKind): string {
  return `eq_${sha256Hex(`${experienceId}\0${kind}`).slice(0, 24)}`;
}

const CONSOLIDATE_COLS = `e.id, e.domain, e.scope_key, e.sensitivity, e.condition, e.recommendation,
  e.embedding, e.outcome, e.standing, e.is_lesson`;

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

function similarityFeatures(row: {
  readonly condition: string;
  readonly recommendation: string;
  readonly embedding: Uint8Array | null;
}): SimilarityFeatures {
  return {
    tokens: tokenizeNormalized(`${row.condition} ${row.recommendation}`),
    unit:
      row.embedding !== null && row.embedding.byteLength > 0
        ? normalizeToUnitFloat32(decodeFloat32Vector(row.embedding))
        : null,
  };
}

/** Cosine when both carry embeddings of one size, token overlap otherwise; null below that measure's threshold. */
function similarity(a: SimilarityFeatures, b: SimilarityFeatures): number | null {
  if (a.unit !== null && b.unit !== null && a.unit.length === b.unit.length) {
    const cosine = unitDotPacked(a.unit, b.unit, 0, a.unit.length);
    return cosine >= SIMILAR_MIN_COSINE ? cosine : null;
  }
  const overlap = jaccardSimilarity(a.tokens, b.tokens);
  return overlap >= SIMILAR_MIN_OVERLAP ? overlap : null;
}

const QUESTION_COLS = `q.id, q.experience_id, q.kind, q.status, q.asked_at, q.surfaced_count,
  q.answered_at, q.verdict, e.condition, e.recommendation`;

interface QuestionRow {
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
  return Object.freeze({
    id: row.id,
    experienceId: row.experience_id,
    kind,
    status: row.status as EngramQuestionStatus,
    prompt: QUESTION_PROMPTS[kind],
    askedAt: row.asked_at,
    surfacedCount: row.surfaced_count,
    ...(row.answered_at !== null ? { answeredAt: row.answered_at } : {}),
    ...(row.verdict !== null ? { verdict: row.verdict as EngramAnswerVerdict } : {}),
    condition: row.condition,
    recommendation: row.recommendation,
  });
}

export interface ExperienceBankOptions {
  readonly db?: Database;
  readonly dbPath?: string;
  readonly vaultPath?: string;
  readonly nearDuplicateThreshold?: number;
  readonly semanticDuplicateThreshold?: number;
  /** Engram dynamics shared by the write path (uses, links, rebuild) and the read path. */
  readonly engramParams?: Partial<EngramParams>;
}

export class ExperienceBank {
  readonly engramParams: EngramParams;
  private readonly db: Database;
  private readonly ownsDb: boolean;
  private readonly nearDuplicateThreshold: number;
  private readonly semanticDuplicateThreshold: number;

  // Prepared read-only statements
  private readonly stmtDataVersion: Statement<{ data_version: number }, []>;
  private readonly stmtGetByIdFull: Statement<ExperienceRow, [string]>;
  private readonly stmtGetByIdMeta: Statement<ExperienceMetaRow, [string]>;
  private readonly stmtGetByDedup: Statement<ExperienceRow, [string]>;
  private readonly stmtScopeCandidates: Statement<ScopeCandidateRow, [string, string]>;
  private readonly stmtLoadVectors: Statement<VectorCacheRow, []>;
  private readonly stmtCheckSourcesTable: Statement<{ ok: number }, []>;
  private readonly stmtFactsById: Statement<EngramFactsRow, [string]>;
  private readonly stmtLivedHoursOf: Statement<{ hour: number }, [string]> | null;
  private readonly engramSchema: boolean;
  private readonly factCols: string;
  private readonly factJoin: string;
  private readonly ftsStmtCache = new Map<
    string,
    Statement<ExperienceHitRow, SQLQueryBindings[]>
  >();
  private readonly inStmtCache = new Map<
    number,
    Statement<ExperienceHitRow, string[]>
  >();

  // Lazy write statements (never prepared on read-only DB handles)
  private stmtInsertExp: Statement<unknown, SQLQueryBindings[]> | null = null;
  private stmtUpdateExp: Statement<unknown, SQLQueryBindings[]> | null = null;
  private stmtDeleteFts: Statement<unknown, [string]> | null = null;
  private stmtInsertFts: Statement<unknown, [string, string, string, string, string, string]> | null = null;
  private stmtInsertSource: Statement<unknown, [string, string]> | null = null;
  private stmtDeleteExp: Statement<unknown, [string]> | null = null;
  private stmtUpdateOutcome: Statement<unknown, SQLQueryBindings[]> | null = null;
  private stmtMarkInternalized: Statement<unknown, [string, string, string]> | null = null;
  private stmtMarkLivedHour: Statement<unknown, [string, number]> | null = null;
  private stmtLatestLivedHour: Statement<{ hour: number }, [string]> | null = null;
  private stmtCompetitors: Statement<CompetitorRow, [string, string, string, string, string]> | null = null;
  private stmtInsertInterference: Statement<unknown, [string, string, string, string]> | null = null;
  private stmtInsertUse: Statement<unknown, [string, string, string]> | null = null;
  private stmtUsesOf: Statement<{ used_at: string }, [string]> | null = null;
  private stmtUpsertTrace: Statement<unknown, SQLQueryBindings[]> | null = null;
  private stmtIncrementUseCount: Statement<unknown, [string]> | null = null;
  private stmtGetLink: Statement<LinkRow, [string, string, string]> | null = null;
  private stmtInsertLink: Statement<unknown, SQLQueryBindings[]> | null = null;
  private stmtReinforceLink: Statement<unknown, SQLQueryBindings[]> | null = null;
  private stmtSetStanding: Statement<unknown, [number, string]> | null = null;
  private stmtNeighbours: Statement<{ id: string }, [string, string]> | null = null;
  private stmtLessonsOf: Statement<{ id: string }, [string]> | null = null;
  private stmtPairLinked: Statement<{ ok: number }, [string, string, string, string]> | null = null;
  private stmtSetExamined: Statement<unknown, [string, string]> | null = null;
  private stmtInsertQuestion: Statement<unknown, [string, string, string, string]> | null = null;
  private stmtSurfaceQuestion: Statement<unknown, [string]> | null = null;
  private stmtCloseQuestion: Statement<unknown, [string, string, string | null, string]> | null = null;
  private stmtSupersede: Statement<unknown, [string, string]> | null = null;
  private txInsertExp: ((
    id: string,
    domain: string,
    scopeKey: string,
    sensitivity: MemtSensitivity,
    condition: string,
    recommendation: string,
    verification: string,
    outcome: ExperienceOutcome,
    citationsJson: string,
    confidence: number,
    embeddingBlob: Uint8Array | null,
    dedupKey: string,
    now: string,
    citations: readonly string[],
  ) => void) | null = null;
  private txUpdateExp: ((
    dupId: string,
    dupDomain: string,
    dupScope: string,
    dupCondition: string,
    dupRec: string,
    mergedSensitivity: MemtSensitivity,
    mergedVerification: string,
    mergedOutcome: ExperienceOutcome,
    mergedCitationsJson: string,
    mergedConfidence: number,
    mergedUseCount: number,
    mergedEmbedding: Uint8Array | null,
    now: string,
    newCitations: readonly string[],
  ) => void) | null = null;

  private hasSourcesTableCached: boolean | null = null;
  private vectorCacheLoaded = false;
  private vectorCacheDataVersion = -1;
  private readonly vectorBuckets = new Map<number, VectorBucket>();
  private readonly vectorDimById = new Map<string, number>();
  /** Read-path lived clocks by scope, valid while no other connection has committed; this bank's own marks append in place. */
  private livedClockCache: { readonly dataVersion: number; readonly byScope: Map<string, ScopeClock> } | null = null;

  // Per-(domain, scope_key) dedup cache synced with PRAGMA data_version
  private dedupCacheDataVersion = -1;
  private readonly dedupScopeCache = new Map<string, DedupEntry[]>();
  private readonly dedupScopeKeyById = new Map<string, string>();

  constructor(options: ExperienceBankOptions) {
    if (options.db !== undefined) {
      this.db = options.db;
      this.ownsDb = false;
    } else {
      const dbPath =
        options.dbPath ??
        (options.vaultPath !== undefined
          ? defaultMemtRegistryPath(options.vaultPath)
          : ":memory:");
      this.db = openMemtRegistryDb(dbPath);
      this.ownsDb = true;
    }
    this.nearDuplicateThreshold = options.nearDuplicateThreshold ?? 0.82;
    this.semanticDuplicateThreshold = options.semanticDuplicateThreshold ?? 0.92;
    this.engramParams = resolveEngramParams(options.engramParams);

    this.stmtDataVersion = this.db.query<{ data_version: number }, []>(
      "PRAGMA data_version",
    );
    this.stmtGetByIdFull = this.db.query<ExperienceRow, [string]>(
      "SELECT * FROM experiences WHERE id = ?",
    );
    this.stmtGetByIdMeta = this.db.query<ExperienceMetaRow, [string]>(
      `SELECT ${EXPERIENCE_META_COLS} FROM experiences e WHERE e.id = ?`,
    );
    this.stmtGetByDedup = this.db.query<ExperienceRow, [string]>(
      "SELECT * FROM experiences WHERE dedup_key = ? AND outcome != 'superseded' ORDER BY updated_at DESC LIMIT 1",
    );
    this.stmtScopeCandidates = this.db.query<ScopeCandidateRow, [string, string]>(
      `SELECT id, dedup_key, sensitivity, condition, recommendation, embedding
       FROM experiences
       WHERE domain = ? AND scope_key = ? AND outcome != 'superseded'
       ORDER BY updated_at DESC
       LIMIT ${MAX_DEDUP_ENTRIES_PER_SCOPE}`,
    );
    this.engramSchema = hasEngramSchema(this.db);
    this.factCols = this.engramSchema ? ENGRAM_FACT_COLS : LEGACY_FACT_COLS;
    this.factJoin = this.engramSchema ? ENGRAM_FACT_JOIN : "";
    this.stmtLoadVectors = this.db.query<VectorCacheRow, []>(
      `SELECT e.id, e.domain, e.scope_key, e.sensitivity, e.outcome, e.confidence,
              e.updated_at, e.created_at, e.embedding, ${this.factCols}
       FROM experiences e ${this.factJoin}
       WHERE e.embedding IS NOT NULL`,
    );
    this.stmtCheckSourcesTable = this.db.query<{ ok: number }, []>(
      "SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='experience_sources' LIMIT 1",
    );
    this.stmtFactsById = this.db.query<EngramFactsRow, [string]>(
      `SELECT e.scope_key, e.created_at, ${this.factCols} FROM experiences e ${this.factJoin} WHERE e.id = ?`,
    );
    this.stmtLivedHoursOf = this.engramSchema
      ? this.db.query<{ hour: number }, [string]>(
          "SELECT hour FROM engram_lived_hours WHERE scope_key = ? ORDER BY hour",
        )
      : null;
  }

  /** Uncached; the write path reads its own uncommitted marks through this. Rows come sorted and unique by key. */
  private loadScopeClock(scopeKey: string): ScopeClock {
    return { hours: this.stmtLivedHoursOf === null ? [] : this.stmtLivedHoursOf.all(scopeKey).map((row) => row.hour) };
  }

  /**
   * Read-path clocks: checks once that no other connection has committed and
   * returns a lookup that loads each scope's clock on first use.
   */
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

  /**
   * The one way this bank opens a write transaction. A rollback also drops the
   * read-path clocks, which `markLivedHour` advances before the commit.
   */
  private writeTransaction<A extends unknown[], T>(fn: (...args: A) => T): (...args: A) => T {
    const tx = this.db.transaction(fn);
    return (...args: A): T => {
      try {
        return tx(...args);
      } catch (error) {
        this.livedClockCache = null;
        throw error;
      }
    };
  }

  /**
   * Marks the hour of `iso` lived for `scopeKey`. Must run inside a
   * `writeTransaction`. A new latest hour extends the cached clock in place.
   * A backdated hour, earlier than the scope's latest, shifts every later
   * lived-hour coordinate of the scope, so the scope's cached traces are
   * rebuilt from the use log in the same transaction.
   */
  private markLivedHour(scopeKey: string, iso: string): void {
    const hour = hourEpoch(timestampMs(iso));
    const latest = this.stmtLatestLivedHour!.get(scopeKey)?.hour ?? null;
    if (this.stmtMarkLivedHour!.run(scopeKey, hour).changes === 0) return;
    const cached = this.livedClockCache?.byScope.get(scopeKey);
    if (cached !== undefined && (latest === null || hour > latest)) cached.hours.push(hour);
    else this.livedClockCache?.byScope.delete(scopeKey);
    if (latest !== null && hour < latest) {
      this.replayUsesInTx(
        this.db
          .query<UseReplayRow, [string]>(
            `SELECT u.experience_id, u.used_at, e.created_at, e.scope_key
             FROM engram_uses u JOIN experiences e ON e.id = u.experience_id
             WHERE e.scope_key = ?
             ORDER BY u.experience_id, u.used_at`,
          )
          .iterate(scopeKey),
        this.engramParams,
      );
      this.invalidateVectorCache();
    }
  }

  /** Rewrites the cached trace of every engram in `rows` (grouped by engram) from its use log. */
  private replayUsesInTx(rows: Iterable<UseReplayRow>, params: EngramParams): number {
    const clocks = new Map<string, LivedClock>();
    const clockOf = (scopeKey: string): LivedClock => {
      let clock = clocks.get(scopeKey);
      if (clock === undefined) clocks.set(scopeKey, (clock = this.loadScopeClock(scopeKey)));
      return clock;
    };
    let count = 0;
    let current: UseReplayRow | null = null;
    let uses: string[] = [];
    const flush = (): void => {
      if (current === null) return;
      this.writeTrace(
        current.experience_id,
        replayTrace({ createdAt: current.created_at, uses, clock: clockOf(current.scope_key), params }),
      );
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

  private readDataVersion(): number {
    return this.stmtDataVersion.get()?.data_version ?? 0;
  }

  private hasSourcesTable(): boolean {
    if (this.hasSourcesTableCached === null) {
      this.hasSourcesTableCached = this.stmtCheckSourcesTable.get() !== null;
    }
    return this.hasSourcesTableCached;
  }

  private ensureWriteStatements(): void {
    if (this.stmtInsertExp !== null) return;
    this.stmtInsertExp = this.db.query(
      `INSERT INTO experiences (
        id, domain, scope_key, sensitivity, condition, recommendation,
        verification, outcome, citations_json, confidence, use_count,
        internalized_in_snapshot, embedding, dedup_key, created_at, updated_at, is_lesson
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpdateExp = this.db.query(
      `UPDATE experiences
       SET sensitivity = ?,
           verification = ?,
           outcome = ?,
           citations_json = ?,
           confidence = ?,
           use_count = ?,
           embedding = ?,
           updated_at = ?
       WHERE id = ?`,
    );
    this.stmtDeleteFts = this.db.query("DELETE FROM experiences_fts WHERE id = ?");
    this.stmtInsertFts = this.db.query(
      `INSERT INTO experiences_fts (id, domain, scope_key, condition, recommendation, verification)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    this.stmtDeleteExp = this.db.query("DELETE FROM experiences WHERE id = ?");
    this.stmtUpdateOutcome = this.db.query(
      `UPDATE experiences
       SET outcome = ?,
           confidence = ?,
           verification = ?,
           citations_json = ?,
           updated_at = ?
       WHERE id = ?`,
    );
    this.stmtMarkInternalized = this.db.query(
      "UPDATE experiences SET internalized_in_snapshot = ?, updated_at = ? WHERE id = ?",
    );
    this.stmtMarkLivedHour = this.db.query(
      "INSERT OR IGNORE INTO engram_lived_hours (scope_key, hour) VALUES (?, ?)",
    );
    this.stmtLatestLivedHour = this.db.query(
      "SELECT hour FROM engram_lived_hours WHERE scope_key = ? ORDER BY hour DESC LIMIT 1",
    );
    this.stmtCompetitors = this.db.query(
      `SELECT e.id, e.condition, e.recommendation, e.embedding
       FROM experiences e JOIN engram_trace t ON t.experience_id = e.id
       WHERE e.domain = ? AND e.scope_key = ? AND e.sensitivity = ? AND e.id != ?
         AND e.standing = 0 AND e.is_lesson = 0 AND e.outcome != 'superseded'
         AND NOT EXISTS (SELECT 1 FROM engram_uses u WHERE u.experience_id = e.id AND u.session_key = ?)
       ORDER BY t.last_used_at DESC, e.id ASC
       LIMIT ${INTERFERENCE_CANDIDATES}`,
    );
    this.stmtInsertInterference = this.db.query(
      "INSERT OR IGNORE INTO engram_interference (experience_id, cause_id, session_key, at) VALUES (?, ?, ?, ?)",
    );
    this.stmtInsertUse = this.db.query(
      "INSERT OR IGNORE INTO engram_uses (experience_id, session_key, used_at) VALUES (?, ?, ?)",
    );
    this.stmtUsesOf = this.db.query(
      "SELECT used_at FROM engram_uses WHERE experience_id = ? ORDER BY used_at",
    );
    this.stmtUpsertTrace = this.db.query(
      `INSERT INTO engram_trace (
         experience_id, strength, stability, accessibility,
         as_of_lived_hours, use_count, spaced_uses, last_used_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (experience_id) DO UPDATE SET
         strength = excluded.strength,
         stability = excluded.stability,
         accessibility = excluded.accessibility,
         as_of_lived_hours = excluded.as_of_lived_hours,
         use_count = excluded.use_count,
         spaced_uses = excluded.spaced_uses,
         last_used_at = excluded.last_used_at`,
    );
    this.stmtIncrementUseCount = this.db.query(
      "UPDATE experiences SET use_count = use_count + 1 WHERE id = ?",
    );
    this.stmtGetLink = this.db.query(
      `SELECT source_id, target_id, relation, weight, formed_at, formed_by
       FROM engram_links WHERE source_id = ? AND target_id = ? AND relation = ?`,
    );
    this.stmtInsertLink = this.db.query(
      `INSERT INTO engram_links (source_id, target_id, relation, weight, formed_at, formed_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    this.stmtReinforceLink = this.db.query(
      `UPDATE engram_links SET weight = min(1.0, weight + ?)
       WHERE source_id = ? AND target_id = ? AND relation = ?`,
    );
    this.stmtSetStanding = this.db.query(
      "UPDATE experiences SET standing = ? WHERE id = ?",
    );
    this.stmtNeighbours = this.db.query(
      `SELECT target_id AS id FROM engram_links WHERE source_id = ?
       UNION SELECT source_id AS id FROM engram_links WHERE target_id = ?`,
    );
    this.stmtLessonsOf = this.db.query(
      "SELECT target_id AS id FROM engram_links WHERE source_id = ? AND relation = 'distilled_into'",
    );
    this.stmtPairLinked = this.db.query(
      `SELECT 1 AS ok FROM engram_links
       WHERE (source_id = ? AND target_id = ?) OR (source_id = ? AND target_id = ?)
       LIMIT 1`,
    );
    this.stmtSetExamined = this.db.query("UPDATE experiences SET examined_at = ? WHERE id = ?");
    this.stmtInsertQuestion = this.db.query(
      `INSERT OR IGNORE INTO engram_questions (id, experience_id, kind, status, asked_at, surfaced_count)
       VALUES (?, ?, ?, 'open', ?, 0)`,
    );
    this.stmtSurfaceQuestion = this.db.query(
      `UPDATE engram_questions SET surfaced_count = surfaced_count + 1
       WHERE id = ? AND status = 'open' AND surfaced_count < ${QUESTION_MAX_SURFACINGS}`,
    );
    this.stmtCloseQuestion = this.db.query(
      "UPDATE engram_questions SET status = ?, answered_at = ?, verdict = ? WHERE id = ? AND status = 'open'",
    );
    this.stmtSupersede = this.db.query(
      "UPDATE experiences SET outcome = 'superseded', updated_at = ? WHERE id = ?",
    );
    if (this.hasSourcesTable()) {
      this.stmtInsertSource = this.db.query(
        "INSERT OR IGNORE INTO experience_sources (experience_id, source_ref) VALUES (?, ?)",
      );
    }

    this.txInsertExp = this.writeTransaction(
      (
        id: string,
        domain: string,
        scopeKey: string,
        sensitivity: MemtSensitivity,
        condition: string,
        recommendation: string,
        verification: string,
        outcome: ExperienceOutcome,
        citationsJson: string,
        confidence: number,
        embeddingBlob: Uint8Array | null,
        dedupKey: string,
        now: string,
        citations: readonly string[],
      ) => {
        this.stmtInsertExp!.run(
          id,
          domain,
          scopeKey,
          sensitivity,
          condition,
          recommendation,
          verification,
          outcome,
          citationsJson,
          confidence,
          embeddingBlob,
          dedupKey,
          now,
          now,
          0,
        );
        this.stmtInsertFts!.run(
          id,
          domain,
          scopeKey,
          condition,
          recommendation,
          verification,
        );
        this.indexExperienceSources(id, citations);
        this.markLivedHour(scopeKey, now);
      },
    );

    this.txUpdateExp = this.writeTransaction(
      (
        dupId: string,
        dupDomain: string,
        dupScope: string,
        dupCondition: string,
        dupRec: string,
        mergedSensitivity: MemtSensitivity,
        mergedVerification: string,
        mergedOutcome: ExperienceOutcome,
        mergedCitationsJson: string,
        mergedConfidence: number,
        mergedUseCount: number,
        mergedEmbedding: Uint8Array | null,
        now: string,
        newCitations: readonly string[],
      ) => {
        this.stmtUpdateExp!.run(
          mergedSensitivity,
          mergedVerification,
          mergedOutcome,
          mergedCitationsJson,
          mergedConfidence,
          mergedUseCount,
          mergedEmbedding,
          now,
          dupId,
        );
        this.stmtDeleteFts!.run(dupId);
        this.stmtInsertFts!.run(
          dupId,
          dupDomain,
          dupScope,
          dupCondition,
          dupRec,
          mergedVerification,
        );
        this.indexExperienceSources(dupId, newCitations);
        this.markLivedHour(dupScope, now);
      },
    );
  }

  private indexExperienceSources(experienceId: string, citations: readonly string[]): void {
    if (citations.length === 0 || this.stmtInsertSource === null) return;
    for (const citation of citations) {
      const ref = canonicalSourceRef(citation);
      if (ref.length > 0) {
        this.stmtInsertSource.run(experienceId, ref);
      }
    }
  }

  private getCachedFtsStatement(
    whereClause: string,
  ): Statement<ExperienceHitRow, SQLQueryBindings[]> {
    const cached = this.ftsStmtCache.get(whereClause);
    if (cached !== undefined) return cached;
    const stmt = this.db.query<ExperienceHitRow, SQLQueryBindings[]>(
      `SELECT ${EXPERIENCE_META_COLS}, ${this.factCols}
       FROM experiences_fts f
       JOIN experiences e ON e.id = f.id
       ${this.factJoin}
       WHERE experiences_fts MATCH ? AND ${whereClause}
       ORDER BY f.rank ASC
       LIMIT ?`,
    );
    if (this.ftsStmtCache.size >= MAX_CACHED_FTS_STATEMENTS) {
      const oldest = this.ftsStmtCache.keys().next().value;
      if (oldest !== undefined) this.ftsStmtCache.delete(oldest);
    }
    this.ftsStmtCache.set(whereClause, stmt);
    return stmt;
  }

  private fetchHitRowsByIds(ids: readonly string[]): ExperienceHitRow[] {
    if (ids.length === 0) return [];
    const out: ExperienceHitRow[] = [];
    const chunkSize = 200;
    for (let i = 0; i < ids.length; i += chunkSize) {
      const slice = ids.slice(i, i + chunkSize);
      const n = slice.length;
      let stmt = this.inStmtCache.get(n);
      if (stmt === undefined) {
        const placeholders = Array.from({ length: n }, () => "?").join(", ");
        stmt = this.db.query<ExperienceHitRow, string[]>(
          `SELECT ${EXPERIENCE_META_COLS}, ${this.factCols}
           FROM experiences e ${this.factJoin}
           WHERE e.id IN (${placeholders})`,
        );
        if (this.inStmtCache.size < 64) {
          this.inStmtCache.set(n, stmt);
        }
      }
      const rows = stmt.all(...slice);
      for (const r of rows) out.push(r);
    }
    return out;
  }

  private invalidateVectorCache(): void {
    this.vectorCacheLoaded = false;
    this.vectorBuckets.clear();
    this.vectorDimById.clear();
  }

  private ensureVectorCache(): void {
    const dv = this.readDataVersion();
    if (this.vectorCacheLoaded && dv === this.vectorCacheDataVersion) {
      return;
    }
    this.rebuildVectorCache(dv);
  }

  private rebuildVectorCache(dataVersion: number): void {
    this.vectorBuckets.clear();
    this.vectorDimById.clear();

    const rows = this.stmtLoadVectors.all();
    for (const row of rows) {
      const bytes = row.embedding;
      if (bytes === null || bytes.byteLength === 0 || (bytes.byteLength & 3) !== 0) {
        continue;
      }
      const dim = bytes.byteLength >>> 2;
      let bucket = this.vectorBuckets.get(dim);
      if (bucket === undefined) {
        bucket = createVectorBucket(dim, Math.max(64, Math.min(4096, rows.length)));
        this.vectorBuckets.set(dim, bucket);
      }
      const idx = bucket.count;
      ensureBucketCapacity(bucket, idx + 1);
      if (!decodeAndNormalizeInto(bytes, bucket.data, idx * dim, dim)) {
        continue;
      }
      bucket.ids[idx] = row.id;
      bucket.domains[idx] = row.domain;
      bucket.scopeKeys[idx] = row.scope_key;
      bucket.sensitivityRanks[idx] = sensitivityToRank(row.sensitivity);
      bucket.outcomeBits[idx] = outcomeToBit(row.outcome);
      bucket.confidences[idx] = row.confidence;
      bucket.updatedAtMs[idx] = Date.parse(row.updated_at);
      bucket.facts[idx] = factsFromRow(row);
      bucket.indexById.set(row.id, idx);
      bucket.count = idx + 1;
      this.vectorDimById.set(row.id, dim);
    }

    this.vectorCacheDataVersion = dataVersion;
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
    if (!this.vectorCacheLoaded) return;
    if (this.readDataVersion() !== this.vectorCacheDataVersion) {
      this.invalidateVectorCache();
      return;
    }

    const updatedMs = Date.parse(updatedAt);
    const prevDim = this.vectorDimById.get(id);
    if (unitVector === null) {
      if (prevDim !== undefined) {
        const bucket = this.vectorBuckets.get(prevDim);
        const idx = bucket?.indexById.get(id);
        if (bucket !== undefined && idx !== undefined) {
          bucket.sensitivityRanks[idx] = MEMT_SENSITIVITY_ORDER[sensitivity];
          bucket.outcomeBits[idx] = OUTCOME_BIT[outcome];
          bucket.confidences[idx] = confidence;
          bucket.updatedAtMs[idx] = updatedMs;
        }
      }
      return;
    }

    const dim = unitVector.length;
    if (prevDim !== undefined && prevDim !== dim) {
      this.removeVectorCacheEntry(id);
    }

    let bucket = this.vectorBuckets.get(dim);
    if (bucket === undefined) {
      bucket = createVectorBucket(dim);
      this.vectorBuckets.set(dim, bucket);
    }

    const existingIdx = bucket.indexById.get(id);
    if (existingIdx !== undefined) {
      bucket.data.set(unitVector, existingIdx * dim);
      bucket.domains[existingIdx] = domain;
      bucket.scopeKeys[existingIdx] = scopeKey;
      bucket.sensitivityRanks[existingIdx] = MEMT_SENSITIVITY_ORDER[sensitivity];
      bucket.outcomeBits[existingIdx] = OUTCOME_BIT[outcome];
      bucket.confidences[existingIdx] = confidence;
      bucket.updatedAtMs[existingIdx] = updatedMs;
      return;
    }

    const factsRow = this.stmtFactsById.get(id);
    if (factsRow === null) return;
    const idx = bucket.count;
    ensureBucketCapacity(bucket, idx + 1);
    bucket.data.set(unitVector, idx * dim);
    bucket.ids[idx] = id;
    bucket.domains[idx] = domain;
    bucket.scopeKeys[idx] = scopeKey;
    bucket.sensitivityRanks[idx] = MEMT_SENSITIVITY_ORDER[sensitivity];
    bucket.outcomeBits[idx] = OUTCOME_BIT[outcome];
    bucket.confidences[idx] = confidence;
    bucket.updatedAtMs[idx] = updatedMs;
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
    if (bucket === undefined) return;
    const idx = bucket.indexById.get(id);
    if (idx === undefined) return;
    bucket.indexById.delete(id);

    const lastIdx = bucket.count - 1;
    if (idx !== lastIdx) {
      const movedId = bucket.ids[lastIdx]!;
      bucket.data.copyWithin(idx * dim, lastIdx * dim, (lastIdx + 1) * dim);
      bucket.ids[idx] = movedId;
      bucket.domains[idx] = bucket.domains[lastIdx]!;
      bucket.scopeKeys[idx] = bucket.scopeKeys[lastIdx]!;
      bucket.sensitivityRanks[idx] = bucket.sensitivityRanks[lastIdx]!;
      bucket.outcomeBits[idx] = bucket.outcomeBits[lastIdx]!;
      bucket.confidences[idx] = bucket.confidences[lastIdx]!;
      bucket.updatedAtMs[idx] = bucket.updatedAtMs[lastIdx]!;
      bucket.facts[idx] = bucket.facts[lastIdx]!;
      bucket.indexById.set(movedId, idx);
    }
    bucket.ids[lastIdx] = "";
    bucket.domains[lastIdx] = "";
    bucket.scopeKeys[lastIdx] = "";
    bucket.count = lastIdx;
  }

  /** Refreshes the cached engram facts of these ids after this connection changed their trace, links or standing. */
  private syncEngramFacts(ids: Iterable<string>): void {
    if (!this.vectorCacheLoaded) return;
    if (this.readDataVersion() !== this.vectorCacheDataVersion) {
      this.invalidateVectorCache();
      return;
    }
    for (const id of ids) {
      const dim = this.vectorDimById.get(id);
      if (dim === undefined) continue;
      const bucket = this.vectorBuckets.get(dim);
      const idx = bucket?.indexById.get(id);
      if (bucket === undefined || idx === undefined) continue;
      const row = this.stmtFactsById.get(id);
      if (row !== null) bucket.facts[idx] = factsFromRow(row);
    }
  }

  private getScopeDedupEntries(domain: string, scopeKey: string): DedupEntry[] {
    const dv = this.readDataVersion();
    if (dv !== this.dedupCacheDataVersion) {
      this.dedupScopeCache.clear();
      this.dedupScopeKeyById.clear();
      this.dedupCacheDataVersion = dv;
    }

    const cacheKey = `${domain}\0${scopeKey}`;
    const cached = this.dedupScopeCache.get(cacheKey);
    if (cached !== undefined) return cached;

    const rows = this.stmtScopeCandidates.all(domain, scopeKey);
    const entries: DedupEntry[] = [];
    for (const row of rows) {
      let unitVector: Float32Array | null = null;
      let dim = 0;
      if (row.embedding !== null && row.embedding.byteLength > 0) {
        const decoded = decodeFloat32Vector(row.embedding);
        unitVector = normalizeToUnitFloat32(decoded);
        dim = unitVector !== null ? unitVector.length : 0;
      }
      const sens: MemtSensitivity = isMemtSensitivity(row.sensitivity) ? row.sensitivity : "private";
      entries.push({
        id: row.id,
        dedupKey: row.dedup_key,
        sensitivityRank: MEMT_SENSITIVITY_ORDER[sens],
        tokens: tokenizeNormalized(`${row.condition} ${row.recommendation}`),
        unitVector,
        dim,
      });
      this.dedupScopeKeyById.set(row.id, cacheKey);
    }

    if (this.dedupScopeCache.size >= MAX_DEDUP_SCOPES) {
      const oldestKey = this.dedupScopeCache.keys().next().value;
      if (oldestKey !== undefined) {
        const evicted = this.dedupScopeCache.get(oldestKey);
        if (evicted !== undefined) {
          for (const e of evicted) this.dedupScopeKeyById.delete(e.id);
        }
        this.dedupScopeCache.delete(oldestKey);
      }
    }
    this.dedupScopeCache.set(cacheKey, entries);
    return entries;
  }

  recordExperience(input: RecordExperienceInput): RecordExperienceResult {
    const domain = input.domain.trim();
    const scopeKey = input.scope_key.trim();
    const condition = input.condition.trim();
    const recommendation = input.recommendation.trim();
    const verification = (input.verification ?? "").trim();

    if (domain.length === 0) throw new Error("experience domain must be non-empty");
    if (scopeKey.length === 0) {
      throw new Error("experience scope_key must be non-empty");
    }
    if (condition.length === 0) {
      throw new Error("experience condition must be non-empty");
    }
    if (recommendation.length === 0) {
      throw new Error("experience recommendation must be non-empty");
    }
    if (!isMemtSensitivity(input.sensitivity)) {
      throw new Error(
        `invalid experience sensitivity: ${String(input.sensitivity)}`,
      );
    }

    const outcome: ExperienceOutcome = input.outcome ?? "observed";
    if (!(EXPERIENCE_OUTCOMES as readonly string[]).includes(outcome)) {
      throw new Error(`invalid experience outcome: ${String(outcome)}`);
    }

    this.ensureWriteStatements();

    const confidence = clampConfidence(
      input.confidence ?? (outcome === "verified" ? 0.85 : 0.6),
    );
    const citations = mergeCitations([], input.citations ?? []);
    const now = input.now === undefined ? new Date().toISOString() : requireValidDate(new Date(input.now)).toISOString();
    const dedupKey = computeDedupKey(domain, scopeKey, condition, recommendation);

    let embeddingBlob: Uint8Array | null = null;
    let incomingUnit: Float32Array | null = null;
    if (input.embedding !== undefined) {
      const encoded = encodeAndNormalizeFloat32(input.embedding);
      embeddingBlob = encoded.blob;
      incomingUnit = encoded.unit;
    }
    const incomingDim = incomingUnit !== null ? incomingUnit.length : 0;

    const scopeEntries = this.getScopeDedupEntries(domain, scopeKey);
    const dedupCeilingRank =
      input.dedupSensitivityCeiling !== undefined
        ? MEMT_SENSITIVITY_ORDER[input.dedupSensitivityCeiling]
        : null;
    const incomingTokens = tokenizeNormalized(`${condition} ${recommendation}`);
    const incomingTokenCount = incomingTokens.size;
    const jaccThreshold = this.nearDuplicateThreshold;
    const semThreshold = this.semanticDuplicateThreshold;

    let matchedEntry: DedupEntry | null = null;
    let duplicateRow: ExperienceRow | null = null;

    // 1. Fast exact dedup_key check in scope cache (with indexed DB fallback)
    for (const entry of scopeEntries) {
      if (dedupCeilingRank !== null && entry.sensitivityRank > dedupCeilingRank) {
        continue;
      }
      if (entry.dedupKey === dedupKey) {
        matchedEntry = entry;
        break;
      }
    }
    if (matchedEntry === null) {
      const exactRow = this.stmtGetByDedup.get(dedupKey);
      if (
        exactRow !== null &&
        exactRow.domain === domain &&
        exactRow.scope_key === scopeKey &&
        (dedupCeilingRank === null ||
          (isMemtSensitivity(exactRow.sensitivity) &&
            MEMT_SENSITIVITY_ORDER[exactRow.sensitivity] <= dedupCeilingRank))
      ) {
        duplicateRow = exactRow;
      }
    }

    // 2. Lexical Jaccard (with O(1) length-bound prune) + semantic cosine near-duplicate check
    if (matchedEntry === null && duplicateRow === null) {
      let bestScore = -1;
      for (const entry of scopeEntries) {
        if (dedupCeilingRank !== null && entry.sensitivityRank > dedupCeilingRank) {
          continue;
        }
        const entrySize = entry.tokens.size;
        const maxLen =
          incomingTokenCount >= entrySize ? incomingTokenCount : entrySize;
        const minLen =
          incomingTokenCount <= entrySize ? incomingTokenCount : entrySize;
        if (maxLen === 0 || minLen / maxLen >= jaccThreshold) {
          const jacc = jaccardSimilarity(incomingTokens, entry.tokens);
          if (jacc >= jaccThreshold && jacc > bestScore) {
            bestScore = jacc;
            matchedEntry = entry;
            continue;
          }
        }
        if (
          incomingUnit !== null &&
          entry.unitVector !== null &&
          entry.dim === incomingDim
        ) {
          const sim = unitDotPacked(incomingUnit, entry.unitVector, 0, incomingDim);
          if (sim >= semThreshold && sim > bestScore) {
            bestScore = sim;
            matchedEntry = entry;
          }
        }
      }
    }

    if (matchedEntry !== null && duplicateRow === null) {
      duplicateRow = this.stmtGetByIdFull.get(matchedEntry.id);
    }

    if (duplicateRow !== null) {
      const mergedSensitivity = maxSensitivity(
        isMemtSensitivity(duplicateRow.sensitivity)
          ? duplicateRow.sensitivity
          : "private",
        input.sensitivity,
      );
      const mergedCitations = mergeCitations(
        parseCitationsJson(duplicateRow.citations_json),
        citations,
      );
      const mergedOutcome = mergeOutcomes(
        duplicateRow.outcome as ExperienceOutcome,
        outcome,
      );
      const mergedConfidence =
        outcome === "failed"
          ? clampConfidence(Math.min(duplicateRow.confidence, confidence) * 0.85)
          : clampConfidence(
              Math.min(1, Math.max(duplicateRow.confidence, confidence) + 0.05),
            );
      const mergedVerification =
        verification.length > duplicateRow.verification.length
          ? verification
          : duplicateRow.verification;
      const mergedUseCount = duplicateRow.use_count + 1;

      // Centroid blend when both existing & incoming carry embeddings of same dimension
      let mergedEmbedding = embeddingBlob ?? duplicateRow.embedding;
      let mergedUnit: Float32Array | null = incomingUnit;
      if (
        incomingUnit !== null &&
        duplicateRow.embedding !== null &&
        duplicateRow.embedding.byteLength === incomingDim * 4
      ) {
        const existingVec = decodeFloat32Vector(duplicateRow.embedding);
        const existingUnit = normalizeToUnitFloat32(existingVec);
        if (existingUnit !== null) {
          const wExisting = duplicateRow.use_count + 1;
          const blended = new Float32Array(incomingDim);
          for (let i = 0; i < incomingDim; i += 1) {
            blended[i] = existingUnit[i]! * wExisting + incomingUnit[i]!;
          }
          const centroid = normalizeToUnitFloat32(blended);
          if (centroid !== null) {
            mergedUnit = centroid;
            mergedEmbedding = encodeFloat32Vector(centroid);
          }
        }
      }

      const dupId = duplicateRow.id;
      const dupDomain = duplicateRow.domain;
      const dupScope = duplicateRow.scope_key;
      const dupCondition = duplicateRow.condition;
      const dupRec = duplicateRow.recommendation;

      this.txUpdateExp!(
        dupId,
        dupDomain,
        dupScope,
        dupCondition,
        dupRec,
        mergedSensitivity,
        mergedVerification,
        mergedOutcome,
        JSON.stringify(mergedCitations),
        mergedConfidence,
        mergedUseCount,
        mergedEmbedding,
        now,
        citations,
      );

      if (matchedEntry !== null) {
        matchedEntry.sensitivityRank = MEMT_SENSITIVITY_ORDER[mergedSensitivity];
        if (mergedUnit !== null) {
          matchedEntry.unitVector = mergedUnit;
          matchedEntry.dim = mergedUnit.length;
        }
      }
      if (mergedOutcome === "superseded") {
        const idx = scopeEntries.findIndex((e) => e.id === dupId);
        if (idx >= 0) scopeEntries.splice(idx, 1);
        this.dedupScopeKeyById.delete(dupId);
      }
      this.upsertVectorCacheEntry(
        dupId,
        dupDomain,
        dupScope,
        mergedSensitivity,
        mergedOutcome,
        mergedConfidence,
        now,
        mergedUnit,
      );
      if (this.engramSchema && mergedSensitivity !== duplicateRow.sensitivity) {
        // Link counts and competitor interference depend on sensitivity of both ends.
        const outcompetedIds = this.db
          .query<{ id: string }, [string]>("SELECT experience_id AS id FROM engram_interference WHERE cause_id = ?")
          .all(dupId)
          .map((row) => row.id);
        this.syncEngramFacts([
          dupId,
          ...this.stmtNeighbours!.all(dupId, dupId).map((row) => row.id),
          ...outcompetedIds,
        ]);
      }

      const updated: ExperienceRecord = Object.freeze({
        id: dupId,
        domain: dupDomain,
        scope_key: dupScope,
        sensitivity: mergedSensitivity,
        condition: dupCondition,
        recommendation: dupRec,
        verification: mergedVerification,
        outcome: mergedOutcome,
        citations: Object.freeze(mergedCitations),
        confidence: mergedConfidence,
        use_count: mergedUseCount,
        internalized_in_snapshot: duplicateRow.internalized_in_snapshot,
        has_embedding: mergedEmbedding !== null && mergedEmbedding.byteLength > 0,
        created_at: duplicateRow.created_at,
        updated_at: now,
      });

      return {
        experience: updated,
        deduplicated: true,
        mergedIntoId: dupId,
      };
    }

    const id = input.id?.trim() || generateExperienceId();
    this.txInsertExp!(
      id,
      domain,
      scopeKey,
      input.sensitivity,
      condition,
      recommendation,
      verification,
      outcome,
      JSON.stringify(citations),
      confidence,
      embeddingBlob,
      dedupKey,
      now,
      citations,
    );

    if (outcome !== "superseded") {
      const cacheKey = `${domain}\0${scopeKey}`;
      scopeEntries.unshift({
        id,
        dedupKey,
        sensitivityRank: MEMT_SENSITIVITY_ORDER[input.sensitivity],
        tokens: incomingTokens,
        unitVector: incomingUnit,
        dim: incomingDim,
      });
      this.dedupScopeKeyById.set(id, cacheKey);
      if (scopeEntries.length > MAX_DEDUP_ENTRIES_PER_SCOPE) {
        const dropped = scopeEntries.pop();
        if (dropped !== undefined) this.dedupScopeKeyById.delete(dropped.id);
      }
    }
    if (incomingUnit !== null) {
      this.upsertVectorCacheEntry(
        id,
        domain,
        scopeKey,
        input.sensitivity,
        outcome,
        confidence,
        now,
        incomingUnit,
      );
    }

    const created: ExperienceRecord = Object.freeze({
      id,
      domain,
      scope_key: scopeKey,
      sensitivity: input.sensitivity,
      condition,
      recommendation,
      verification,
      outcome,
      citations: Object.freeze(citations),
      confidence,
      use_count: 0,
      internalized_in_snapshot: null,
      has_embedding: embeddingBlob !== null && embeddingBlob.byteLength > 0,
      created_at: now,
      updated_at: now,
    });

    return {
      experience: created,
      deduplicated: false,
    };
  }

  searchExperiences(input: SearchExperiencesInput): ExperienceSearchHit[] {
    if (!isMemtSensitivity(input.sensitivityCeiling)) {
      throw new Error(
        `invalid sensitivityCeiling: ${String(input.sensitivityCeiling)}`,
      );
    }
    const rawLimit = input.limit ?? 10;
    const limit = Math.max(1, Math.min(100, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 10));
    const rrfK = input.rrfK ?? 60;
    const now = requireValidDate(input.now ?? new Date());
    const params = resolveEngramParams(input.engramParams, this.engramParams);
    const clockOf = this.livedClocks();
    const nowMs = now.getTime();
    const traceOf = (facts: EngramFacts): EngramTrace =>
      projectFacts(facts, clockOf(facts.scopeKey), nowMs, params);
    const ceilingRank = MEMT_SENSITIVITY_ORDER[input.sensitivityCeiling];
    const allowedSens = allowedSensitivitiesForCeiling(input.sensitivityCeiling);
    const allowedOutcomes = input.outcomes ?? DEFAULT_SEARCH_OUTCOMES;

    if (allowedOutcomes.length === 0) return [];

    let outcomeMask = 0;
    for (const o of allowedOutcomes) {
      outcomeMask |= OUTCOME_BIT[o] ?? 0;
    }

    const domainFilter =
      input.domain !== undefined && input.domain.trim().length > 0
        ? input.domain.trim()
        : null;
    const scopeFilter =
      input.scopeKey !== undefined && input.scopeKey.trim().length > 0
        ? input.scopeKey.trim()
        : null;

    const sensPlaceholders = allowedSens.map(() => "?").join(", ");
    const outcomePlaceholders = allowedOutcomes.map(() => "?").join(", ");

    const baseFilters: string[] = [
      `e.sensitivity IN (${sensPlaceholders})`,
      `e.outcome IN (${outcomePlaceholders})`,
    ];
    const baseParams: SQLQueryBindings[] = [...allowedSens, ...allowedOutcomes];
    if (domainFilter !== null) {
      baseFilters.push("e.domain = ?");
      baseParams.push(domainFilter);
    }
    if (scopeFilter !== null) {
      baseFilters.push("e.scope_key = ?");
      baseParams.push(scopeFilter);
    }
    const whereClause = baseFilters.join(" AND ");

    const bm25RankById = new Map<string, number>();
    const lexicalCoverageById = new Map<string, number>();
    const rowById = new Map<string, ExperienceHitRow>();
    const terms = analyzeQueryForFts5(input.query);

    if (terms.length > 0) {
      const ftsStmt = this.getCachedFtsStatement(whereClause);

      const runFtsSafe = (
        smartExpr: string,
        fallbackExpr: string,
        cap: number,
      ): ExperienceHitRow[] => {
        if (smartExpr.length === 0) return [];
        try {
          return ftsStmt.all(smartExpr, ...baseParams, cap);
        } catch {
          if (fallbackExpr.length === 0) return [];
          try {
            return ftsStmt.all(fallbackExpr, ...baseParams, cap);
          } catch {
            return [];
          }
        }
      };

      const fetchCap = Math.min(80, Math.max(limit * 4, 24));
      const andRows = runFtsSafe(
        buildSmartFts5Expression(terms, "AND"),
        buildSimpleFts5Expression(terms, "AND"),
        fetchCap,
      );

      interface LexicalCandidate {
        readonly row: ExperienceHitRow;
        readonly isAndTier: boolean;
        readonly rawOrder: number;
        readonly coverage: number;
        readonly exactRatio: number;
      }

      const lexicalCandidates: LexicalCandidate[] = [];
      const seenLex = new Set<string>();
      for (let i = 0; i < andRows.length; i += 1) {
        const row = andRows[i]!;
        if (
          !isMemtSensitivity(row.sensitivity) ||
          !withinSensitivityCeiling(row.sensitivity, input.sensitivityCeiling)
        ) {
          continue;
        }
        seenLex.add(row.id);
        const { coverage, exactRatio } = computeLexicalCoverage(row, terms);
        lexicalCandidates.push({
          row,
          isAndTier: true,
          rawOrder: i,
          coverage,
          exactRatio,
        });
      }

      const hasQueryVector =
        input.queryVector !== undefined && input.queryVector.length > 0;
      const orThreshold = hasQueryVector ? Math.min(limit, 3) : Math.max(limit * 2, 10);
      if (lexicalCandidates.length < orThreshold && terms.length > 1) {
        const orCap = Math.min(48, Math.max(limit * 4, 20));
        const orRows = runFtsSafe(
          buildSmartFts5Expression(terms, "OR"),
          buildSimpleFts5Expression(terms, "OR"),
          orCap,
        );
        for (let i = 0; i < orRows.length; i += 1) {
          const row = orRows[i]!;
          if (seenLex.has(row.id)) continue;
          if (
            !isMemtSensitivity(row.sensitivity) ||
            !withinSensitivityCeiling(row.sensitivity, input.sensitivityCeiling)
          ) {
            continue;
          }
          seenLex.add(row.id);
          const { coverage, exactRatio } = computeLexicalCoverage(row, terms);
          lexicalCandidates.push({
            row,
            isAndTier: false,
            rawOrder: i,
            coverage,
            exactRatio,
          });
        }
      }

      lexicalCandidates.sort((a, b) => {
        if (a.isAndTier !== b.isAndTier) return a.isAndTier ? -1 : 1;
        const scoreA =
          1 / (20 + a.rawOrder) + a.coverage * 0.045 + a.exactRatio * 0.012;
        const scoreB =
          1 / (20 + b.rawOrder) + b.coverage * 0.045 + b.exactRatio * 0.012;
        if (scoreB !== scoreA) return scoreB - scoreA;
        return a.rawOrder - b.rawOrder;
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
        this.ensureVectorCache();
        const dim = queryUnit.length;
        const bucket = this.vectorBuckets.get(dim);
        if (bucket !== undefined && bucket.count > 0) {
          activeVectorBucket = bucket;
          const vecCap = Math.min(128, Math.max(limit * 6, 32));
          const {
            count,
            data,
            ids,
            domains,
            scopeKeys,
            sensitivityRanks,
            outcomeBits,
          } = bucket;

          const topIds: string[] = [];
          const topSims: number[] = [];
          let minSim = 0;

          for (let i = 0; i < count; i += 1) {
            if (sensitivityRanks[i]! > ceilingRank) continue;
            if ((outcomeBits[i]! & outcomeMask) === 0) continue;
            if (domainFilter !== null && domains[i] !== domainFilter) continue;
            if (scopeFilter !== null && scopeKeys[i] !== scopeFilter) continue;

            const sim = unitDotPacked(queryUnit, data, i * dim, dim);
            if (sim <= minSim) continue;

            const id = ids[i]!;
            if (topSims.length < vecCap) {
              let lo = 0;
              let hi = topSims.length;
              while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (topSims[mid]! >= sim) lo = mid + 1;
                else hi = mid;
              }
              topSims.splice(lo, 0, sim);
              topIds.splice(lo, 0, id);
              if (topSims.length === vecCap) {
                minSim = topSims[vecCap - 1]!;
              }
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

          // Pure-vector fast path: score + MMR 100% in memory, then hydrate ONLY final `limit` rows!
          if (terms.length === 0) {
            const pureCandidates: (ScoreInput & {
              id: string;
              bucketIdx: number;
              vectorRank: number;
              cos: number;
              updatedAtMs: number;
            })[] = [];
            for (let i = 0; i < topIds.length; i += 1) {
              const id = topIds[i]!;
              const bIdx = bucket.indexById.get(id);
              if (bIdx === undefined) continue;
              const cos = topSims[i]!;
              const vRank = i + 1;
              pureCandidates.push({
                id,
                bucketIdx: bIdx,
                relevance: fusedRelevance(null, 0, vRank, cos, rrfK),
                confidence: bucket.confidences[bIdx]!,
                outcome: outcomeFromBit(bucket.outcomeBits[bIdx]!),
                trace: traceOf(bucket.facts[bIdx]!),
                vectorRank: vRank,
                cos,
                updatedAtMs: bucket.updatedAtMs[bIdx]!,
              });
            }
            const pureScores = scoreCandidates(pureCandidates, params);
            const scoredPure = pureCandidates.map((c, i) => ({ ...c, score: pureScores[i]! }));
            scoredPure.sort((a, b) => {
              if (b.score !== a.score) return b.score - a.score;
              return b.updatedAtMs - a.updatedAtMs;
            });

            const diversityLambda =
              input.diversityLambda !== undefined && Number.isFinite(input.diversityLambda)
                ? Math.max(0, Math.min(1, input.diversityLambda))
                : 0.68;

            let chosenPure = scoredPure.slice(0, limit);
            if (diversityLambda < 1 && scoredPure.length > 1 && limit > 1) {
              const poolSize = Math.min(scoredPure.length, Math.max(limit * 4, 24));
              const pool = scoredPure.slice(0, poolSize);
              const maxScore = pool[0]!.score;
              if (maxScore > 0) {
                const selected: number[] = [0];
                const used = new Uint8Array(poolSize);
                used[0] = 1;
                const maxSim = new Float64Array(poolSize);
                const b0 = pool[0]!.bucketIdx * dim;
                for (let i = 1; i < poolSize; i += 1) {
                  const d = unitDotPackedPair(data, pool[i]!.bucketIdx * dim, data, b0, dim);
                  maxSim[i] = d > 0 ? d : 0;
                }
                const excessThreshold = 0.42;
                const excessDenom = 1 - excessThreshold;
                while (selected.length < limit && selected.length < poolSize) {
                  let bestIdx = -1;
                  let bestMmr = -Infinity;
                  for (let i = 1; i < poolSize; i += 1) {
                    if (used[i] === 1) continue;
                    const normRel = pool[i]!.score / maxScore;
                    const rawSim = maxSim[i]!;
                    const excess =
                      rawSim <= excessThreshold ? 0 : (rawSim - excessThreshold) / excessDenom;
                    const mmr =
                      diversityLambda * normRel * (1 - excess * excess) -
                      (1 - diversityLambda) * excess;
                    if (mmr > bestMmr) {
                      bestMmr = mmr;
                      bestIdx = i;
                    }
                  }
                  if (bestIdx < 0) break;
                  used[bestIdx] = 1;
                  selected.push(bestIdx);
                  const bSel = pool[bestIdx]!.bucketIdx * dim;
                  for (let i = 1; i < poolSize; i += 1) {
                    if (used[i] === 1) continue;
                    const d = unitDotPackedPair(data, pool[i]!.bucketIdx * dim, data, bSel, dim);
                    if (d > maxSim[i]!) maxSim[i] = d;
                  }
                }
                chosenPure = selected.map((idx) => pool[idx]!);
              }
            }

            const hydrated = new Map<string, ExperienceHitRow>();
            for (const row of this.fetchHitRowsByIds(chosenPure.map((c) => c.id))) {
              if (
                isMemtSensitivity(row.sensitivity) &&
                withinSensitivityCeiling(row.sensitivity, input.sensitivityCeiling)
              ) {
                hydrated.set(row.id, row);
              }
            }

            const outHits: ExperienceSearchHit[] = [];
            for (const item of chosenPure) {
              const row = hydrated.get(item.id);
              if (row === undefined) continue;
              outHits.push({
                experience: metaRowToExperience(row),
                score: item.score,
                bm25Rank: null,
                vectorRank: item.vectorRank,
                cosineSimilarity: item.cos,
                trace: item.trace,
              });
            }
            return outHits;
          }

          // Batch-fetch ONLY rows not already hydrated from FTS5, without reading embedding BLOBs
          const missingIds: string[] = [];
          for (let i = 0; i < topIds.length; i += 1) {
            const id = topIds[i]!;
            vectorRankById.set(id, i + 1);
            cosineById.set(id, topSims[i]!);
            if (!rowById.has(id)) {
              missingIds.push(id);
            }
          }

          if (missingIds.length > 0) {
            for (const row of this.fetchHitRowsByIds(missingIds)) {
              if (
                isMemtSensitivity(row.sensitivity) &&
                withinSensitivityCeiling(row.sensitivity, input.sensitivityCeiling)
              ) {
                rowById.set(row.id, row);
              }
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
             FROM experiences e
             WHERE ${whereClause}
             ORDER BY e.confidence DESC, e.use_count DESC, e.updated_at DESC
             LIMIT ?
           ) m
           JOIN experiences e ON e.id = m.id
           ${this.factJoin}
           ORDER BY m.c DESC, m.u DESC, m.t DESC`,
        )
        .all(...baseParams, limit);
      const fallback = fallbackRows.map((row, index) => ({
        row,
        relevance: 1 / (rrfK + index + 1),
        confidence: row.confidence,
        outcome: row.outcome,
        trace: traceOf(factsFromRow(row)),
      }));
      const fallbackScores = scoreCandidates(fallback, params);
      return fallback
        .map((c, i) => ({
          experience: metaRowToExperience(c.row),
          score: fallbackScores[i]!,
          bm25Rank: null,
          vectorRank: null,
          cosineSimilarity: null,
          trace: c.trace,
        }))
        .sort((a, b) => b.score - a.score);
    }

    interface ScoredMetaHit {
      readonly row: ExperienceHitRow;
      readonly score: number;
      readonly bm25Rank: number | null;
      readonly vectorRank: number | null;
      readonly cosineSimilarity: number | null;
      readonly trace: EngramTrace;
    }

    const candidates: (ScoreInput & Omit<ScoredMetaHit, "score">)[] = [];
    for (const [id, row] of rowById.entries()) {
      if (
        !isMemtSensitivity(row.sensitivity) ||
        !withinSensitivityCeiling(row.sensitivity, input.sensitivityCeiling)
      ) {
        continue;
      }
      const bm25Rank = bm25RankById.get(id) ?? null;
      const vectorRank = vectorRankById.get(id) ?? null;
      const cos = cosineById.get(id) ?? null;
      const coverage = lexicalCoverageById.get(id) ?? 0;
      candidates.push({
        row,
        relevance: fusedRelevance(bm25Rank, coverage, vectorRank, cos, rrfK),
        confidence: row.confidence,
        outcome: row.outcome,
        trace: traceOf(factsFromRow(row)),
        bm25Rank,
        vectorRank,
        cosineSimilarity: cos,
      });
    }
    const candidateScores = scoreCandidates(candidates, params);
    const scoredHits: ScoredMetaHit[] = candidates.map((c, i) => ({
      row: c.row,
      score: candidateScores[i]!,
      bm25Rank: c.bm25Rank,
      vectorRank: c.vectorRank,
      cosineSimilarity: c.cosineSimilarity,
      trace: c.trace,
    }));

    scoredHits.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.row.updated_at.localeCompare(a.row.updated_at);
    });

    const diversityLambda =
      input.diversityLambda !== undefined && Number.isFinite(input.diversityLambda)
        ? Math.max(0, Math.min(1, input.diversityLambda))
        : 0.68;

    const selectedMeta =
      diversityLambda >= 1 || scoredHits.length <= 1 || limit <= 1
        ? scoredHits.slice(0, limit)
        : this.applyMmrDiversityMeta(scoredHits, limit, diversityLambda, activeVectorBucket);

    return selectedMeta.map((h) => ({
      experience: metaRowToExperience(h.row),
      score: h.score,
      bm25Rank: h.bm25Rank,
      vectorRank: h.vectorRank,
      cosineSimilarity: h.cosineSimilarity,
      trace: h.trace,
    }));
  }

  private applyMmrDiversityMeta<
    T extends { readonly row: ExperienceMetaRow; readonly score: number },
  >(
    sortedHits: readonly T[],
    limit: number,
    lambda: number,
    primaryBucket: VectorBucket | null,
  ): T[] {
    const poolSize = Math.min(sortedHits.length, Math.max(limit * 4, 24));
    const pool = sortedHits.slice(0, poolSize);
    const maxScore = pool[0]!.score;
    if (maxScore <= 0) return pool.slice(0, limit);

    const vecIndices = new Int32Array(poolSize).fill(-1);
    const tokenSets: (Set<string> | null)[] = new Array(poolSize).fill(null);
    const bucket = primaryBucket;
    const dim = bucket?.dim ?? 0;

    for (let i = 0; i < poolSize; i += 1) {
      const id = pool[i]!.row.id;
      if (bucket !== null) {
        const idx = bucket.indexById.get(id);
        if (idx !== undefined) {
          vecIndices[i] = idx;
          continue;
        }
      }
      const row = pool[i]!.row;
      tokenSets[i] = tokenizeNormalized(`${row.condition} ${row.recommendation}`);
    }

    const pairSimilarity = (i: number, j: number): number => {
      const vi = vecIndices[i]!;
      const vj = vecIndices[j]!;
      if (bucket !== null && vi >= 0 && vj >= 0) {
        const dot = unitDotPackedPair(bucket.data, vi * dim, bucket.data, vj * dim, dim);
        return dot > 0 ? dot : 0;
      }
      const ti =
        tokenSets[i] ??
        (tokenSets[i] = tokenizeNormalized(
          `${pool[i]!.row.condition} ${pool[i]!.row.recommendation}`,
        ));
      const tj =
        tokenSets[j] ??
        (tokenSets[j] = tokenizeNormalized(
          `${pool[j]!.row.condition} ${pool[j]!.row.recommendation}`,
        ));
      return jaccardSimilarity(ti, tj);
    };

    const selectedIndices: number[] = [0]; // Rank #1 strictly preserved
    const chosen = new Uint8Array(poolSize);
    chosen[0] = 1;
    const maxSimToSelected = new Float64Array(poolSize);

    for (let i = 1; i < poolSize; i += 1) {
      maxSimToSelected[i] = pairSimilarity(i, 0);
    }

    const excessThreshold = 0.42;
    const excessDenom = 1 - excessThreshold;

    while (selectedIndices.length < limit && selectedIndices.length < poolSize) {
      let bestIdx = -1;
      let bestMmr = -Infinity;

      for (let i = 1; i < poolSize; i += 1) {
        if (chosen[i] === 1) continue;
        const normRel = pool[i]!.score / maxScore;
        const rawSim = maxSimToSelected[i]!;
        const excess =
          rawSim <= excessThreshold ? 0 : (rawSim - excessThreshold) / excessDenom;
        const novelty = 1 - excess * excess;
        const mmr = lambda * normRel * novelty - (1 - lambda) * excess;
        if (mmr > bestMmr) {
          bestMmr = mmr;
          bestIdx = i;
        }
      }

      if (bestIdx < 0) break;
      chosen[bestIdx] = 1;
      selectedIndices.push(bestIdx);

      for (let i = 1; i < poolSize; i += 1) {
        if (chosen[i] === 1) continue;
        const sim = pairSimilarity(i, bestIdx);
        if (sim > maxSimToSelected[i]!) {
          maxSimToSelected[i] = sim;
        }
      }
    }

    return selectedIndices.map((idx) => pool[idx]!);
  }

  recordOutcome(
    id: string,
    outcome: ExperienceOutcome,
    options: MarkOutcomeOptions = {},
  ): ExperienceRecord | null {
    if (!(EXPERIENCE_OUTCOMES as readonly string[]).includes(outcome)) {
      throw new Error(`invalid outcome: ${String(outcome)}`);
    }
    const existing = this.stmtGetByIdMeta.get(id);
    if (existing === null) return null;

    this.ensureWriteStatements();

    const now = options.now === undefined ? new Date().toISOString() : requireValidDate(new Date(options.now)).toISOString();
    const nextConfidence =
      options.confidence !== undefined
        ? clampConfidence(options.confidence)
        : outcome === "verified"
          ? clampConfidence(Math.max(existing.confidence, 0.85))
          : outcome === "failed"
            ? clampConfidence(existing.confidence * 0.6)
            : existing.confidence;
    const nextVerification =
      options.verification !== undefined
        ? options.verification.trim()
        : existing.verification;
    const nextCitations =
      options.addCitations !== undefined
        ? mergeCitations(
            parseCitationsJson(existing.citations_json),
            options.addCitations,
          )
        : parseCitationsJson(existing.citations_json);
    const usedAt = new Date(timestampMs(now)).toISOString();
    const sessionKey =
      options.incrementUseCount === true
        ? normalizeSessionKey(options.sessionKey ?? `verify:${usedAt.slice(0, 10)}`)
        : null;

    let outcompeted: readonly string[] = [];
    const reinforced = this.writeTransaction((): boolean => {
      this.stmtUpdateOutcome!.run(
        outcome,
        nextConfidence,
        nextVerification,
        JSON.stringify(nextCitations),
        now,
        id,
      );
      this.stmtDeleteFts!.run(id);
      this.stmtInsertFts!.run(
        id,
        existing.domain,
        existing.scope_key,
        existing.condition,
        existing.recommendation,
        nextVerification,
      );
      if (options.addCitations !== undefined && options.addCitations.length > 0) {
        this.indexExperienceSources(id, options.addCitations);
      }
      this.markLivedHour(existing.scope_key, now);
      if (
        sessionKey === null ||
        !this.reinforceInTx(id, existing.created_at, sessionKey, usedAt, this.loadScopeClock(existing.scope_key))
      ) {
        return false;
      }
      outcompeted = this.interfereInTx(id, sessionKey, usedAt);
      return true;
    })();
    const nextUseCount = existing.use_count + (reinforced ? 1 : 0);

    const sens: MemtSensitivity = isMemtSensitivity(existing.sensitivity)
      ? existing.sensitivity
      : "private";
    this.upsertVectorCacheEntry(
      id,
      existing.domain,
      existing.scope_key,
      sens,
      outcome,
      nextConfidence,
      now,
      null,
    );
    if (reinforced) this.syncEngramFacts([id, ...outcompeted]);
    if (outcome === "superseded") {
      const scopeKey = `${existing.domain}\0${existing.scope_key}`;
      const scopeEntries = this.dedupScopeCache.get(scopeKey);
      if (scopeEntries !== undefined) {
        const idx = scopeEntries.findIndex((e) => e.id === id);
        if (idx >= 0) scopeEntries.splice(idx, 1);
      }
      this.dedupScopeKeyById.delete(id);
    }

    return Object.freeze({
      id: existing.id,
      domain: existing.domain,
      scope_key: existing.scope_key,
      sensitivity: sens,
      condition: existing.condition,
      recommendation: existing.recommendation,
      verification: nextVerification,
      outcome,
      citations: Object.freeze(nextCitations),
      confidence: nextConfidence,
      use_count: nextUseCount,
      internalized_in_snapshot: existing.internalized_in_snapshot,
      has_embedding: existing.has_embedding !== 0,
      created_at: existing.created_at,
      updated_at: now,
    });
  }

  markVerified(
    id: string,
    options: MarkOutcomeOptions = {},
  ): ExperienceRecord | null {
    return this.recordOutcome(id, "verified", {
      ...options,
      incrementUseCount: options.incrementUseCount ?? true,
    });
  }

  /**
   * Logs one use and folds it into the cached trace. The use log's primary
   * key admits one reinforcement per engram per session; returns false when
   * this session already used the engram.
   */
  private reinforceInTx(
    id: string,
    createdAt: string,
    sessionKey: string,
    usedAt: string,
    clock: LivedClock,
  ): boolean {
    if (this.stmtInsertUse!.run(id, sessionKey, usedAt).changes === 0) return false;
    const params = this.engramParams;
    const facts = this.stmtFactsById.get(id);
    const cached = facts === null ? null : factsFromRow(facts).trace;
    const next =
      cached?.lastUsedAt != null && Date.parse(usedAt) < Date.parse(cached.lastUsedAt)
        ? replayTrace({
            createdAt,
            uses: this.stmtUsesOf!.all(id).map((row) => row.used_at),
            clock,
            params,
          })
        : reinforceTrace(
            cached ?? initialTrace(livedHoursAt(clock, Date.parse(createdAt)), params),
            livedHoursAt(clock, Date.parse(usedAt)),
            usedAt,
            params,
          );
    this.writeTrace(id, next);
    this.stmtIncrementUseCount!.run(id);
    return true;
  }

  private writeTrace(id: string, trace: TraceState): void {
    this.stmtUpsertTrace!.run(
      id,
      trace.strength,
      trace.stability,
      trace.accessibility,
      trace.asOfLivedHours,
      trace.useCount,
      trace.spacedUses,
      trace.lastUsedAt,
    );
  }

  /**
   * Logs that `causeId`, just reinforced in `sessionKey`, was used instead of
   * its closest competitors: up to five already-used engrams of the same
   * domain, scope and sensitivity, similar to it as consolidation judges
   * similarity, that are neither standing, lessons nor superseded and were not
   * themselves used in this session. Equal sensitivity keeps a hidden engram's
   * use from showing in a visible one's trace. Returns the competitors logged.
   */
  private interfereInTx(causeId: string, sessionKey: string, at: string): string[] {
    const cause = this.stmtGetByIdFull.get(causeId);
    if (cause === null) return [];
    const own = similarityFeatures(cause);
    const scored: { readonly id: string; readonly similarity: number }[] = [];
    for (const row of this.stmtCompetitors!.all(cause.domain, cause.scope_key, cause.sensitivity, causeId, sessionKey)) {
      const value = similarity(own, similarityFeatures(row));
      if (value !== null) scored.push({ id: row.id, similarity: value });
    }
    scored.sort((a, b) => b.similarity - a.similarity || compareIds(a.id, b.id));
    const logged: string[] = [];
    for (const { id } of scored.slice(0, INTERFERENCE_MAX_COMPETITORS)) {
      if (this.stmtInsertInterference!.run(id, causeId, sessionKey, at).changes > 0) logged.push(id);
    }
    return logged;
  }

  /** Inserts the link or, when it exists, adds the reinforcement to its weight. Co-activation is stored in one direction. */
  private upsertLinkInTx(
    a: string,
    b: string,
    relation: EngramLinkRelation,
    weight: number,
    formedAt: string,
    formedBy: string,
  ): AddLinkResult {
    const [sourceId, targetId] =
      relation === "co_activated" && b < a ? [b, a] : [a, b];
    const existing = this.stmtGetLink!.get(sourceId, targetId, relation);
    if (existing === null) {
      this.stmtInsertLink!.run(sourceId, targetId, relation, weight, formedAt, formedBy);
    } else {
      this.stmtReinforceLink!.run(
        this.engramParams.linkReinforcement,
        sourceId,
        targetId,
        relation,
      );
    }
    return {
      link: linkFromRow(this.stmtGetLink!.get(sourceId, targetId, relation)!),
      created: existing === null,
    };
  }

  /**
   * Records that an agent acted on these engrams in one session: logs each
   * use, reinforces each engram at most once per session, logs the close
   * competitors each fresh use outcompeted, and links the first few engrams
   * of the call to each other as co-activated.
   */
  recordUse(input: RecordUseInput): RecordUseResult {
    const sessionKey = normalizeSessionKey(input.sessionKey);
    const ceiling = input.sensitivityCeiling;
    if (ceiling !== undefined && !isMemtSensitivity(ceiling)) {
      throw new Error(`invalid sensitivityCeiling: ${String(ceiling)}`);
    }
    const ids = [...new Set(input.ids.map((id) => id.trim()).filter((id) => id.length > 0))];
    if (ids.length > MAX_USE_IDS_PER_CALL) {
      throw new RangeError(`at most ${MAX_USE_IDS_PER_CALL} engrams per use call`);
    }
    const usedAt = requireValidDate(input.now ?? new Date()).toISOString();
    this.ensureWriteStatements();
    const touched = new Set<string>();
    const result = this.writeTransaction(() => this.recordUseInTx(ids, sessionKey, usedAt, ceiling, touched))();
    this.syncEngramFacts([...result.reinforced, ...result.alreadyThisSession, ...touched]);
    return result;
  }

  /**
   * A pair is linked only when at least one of the two is new to this
   * session, so each pair is reinforced at most once per session however
   * often the same ids are reported again. Competitors are logged after every
   * engram of the call is reinforced, so engrams used together never
   * outcompete each other. `outcompeted` collects the competitors logged.
   */
  private recordUseInTx(
    ids: readonly string[],
    sessionKey: string,
    usedAt: string,
    ceiling: MemtSensitivity | undefined,
    outcompeted: Set<string>,
  ): RecordUseResult {
    const reinforced: string[] = [];
    const alreadyThisSession: string[] = [];
    const unknown: string[] = [];
    const present: string[] = [];
    const rowById = new Map<string, ExperienceMetaRow>();
    for (const id of ids) {
      const row = this.stmtGetByIdMeta.get(id);
      if (
        row === null ||
        (ceiling !== undefined &&
          !(isMemtSensitivity(row.sensitivity) && withinSensitivityCeiling(row.sensitivity, ceiling)))
      ) {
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
      const clocks = new Map([...scopes].map((scopeKey) => [scopeKey, this.loadScopeClock(scopeKey)]));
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
          const result = this.upsertLinkInTx(
            linked[i]!,
            linked[j]!,
            "co_activated",
            this.engramParams.newLinkWeight,
            usedAt,
            "used",
          );
          if (result.created) linksFormed += 1;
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

  /** Read-only projection of an engram's trace to `now`; never writes. */
  getTrace(id: string, now: Date = new Date()): EngramTrace | null {
    const row = this.stmtFactsById.get(id);
    if (row === null) return null;
    return projectFacts(
      factsFromRow(row),
      this.livedClocks()(row.scope_key),
      requireValidDate(now).getTime(),
      this.engramParams,
    );
  }

  /** Standing engrams never fade below the fading threshold. Returns null when the engram does not exist. */
  setStanding(id: string, standing: boolean, now: Date = new Date()): EngramTrace | null {
    const at = requireValidDate(now).toISOString();
    this.ensureWriteStatements();
    const found = this.writeTransaction((): boolean => {
      const row = this.stmtGetByIdMeta.get(id);
      if (row === null) return false;
      this.stmtSetStanding!.run(standing ? 1 : 0, id);
      this.markLivedHour(row.scope_key, at);
      return true;
    })();
    if (!found) return null;
    this.syncEngramFacts([id]);
    return this.getTrace(id, now);
  }

  /** Returns null when either engram does not exist. */
  addLink(input: AddLinkInput): AddLinkResult | null {
    if (!isEngramLinkRelation(input.relation)) {
      throw new Error(`invalid engram link relation: ${String(input.relation)}`);
    }
    const sourceId = input.sourceId.trim();
    const targetId = input.targetId.trim();
    if (sourceId.length === 0 || targetId.length === 0 || sourceId === targetId) {
      throw new Error("engram link needs two distinct engram ids");
    }
    const weight = input.weight ?? this.engramParams.newLinkWeight;
    if (!Number.isFinite(weight) || weight <= 0 || weight > 1) {
      throw new RangeError("engram link weight must be in (0, 1]");
    }
    if (!FORMED_BY_PATTERN.test(input.formedBy)) {
      throw new Error("formedBy must be a short identifier");
    }
    const at = requireValidDate(input.now ?? new Date()).toISOString();
    this.ensureWriteStatements();
    const result = this.writeTransaction((): AddLinkResult | null => {
      const source = this.stmtGetByIdMeta.get(sourceId);
      const target = this.stmtGetByIdMeta.get(targetId);
      if (source === null || target === null) return null;
      this.markLivedHour(source.scope_key, at);
      this.markLivedHour(target.scope_key, at);
      return this.upsertLinkInTx(sourceId, targetId, input.relation, weight, at, input.formedBy);
    })();
    if (result !== null) this.syncEngramFacts([sourceId, targetId]);
    return result;
  }

  /** Links touching this engram in either direction, strongest first. Neighbours above the ceiling are left out. */
  linksOf(
    id: string,
    limit = 20,
    sensitivityCeiling?: MemtSensitivity,
  ): EngramLink[] {
    if (!this.engramSchema) return [];
    const cap = Math.max(1, Math.min(MAX_LINKS_OF, Number.isFinite(limit) ? Math.floor(limit) : 20));
    const allowed = allowedSensitivitiesForCeiling(sensitivityCeiling ?? "private");
    const placeholders = allowed.map(() => "?").join(", ");
    return this.db
      .query<LinkRow, SQLQueryBindings[]>(
        `SELECT l.source_id, l.target_id, l.relation, l.weight, l.formed_at, l.formed_by
         FROM engram_links l
         JOIN experiences s ON s.id = ?
         JOIN experiences n ON n.id = CASE WHEN l.source_id = ? THEN l.target_id ELSE l.source_id END
         WHERE (l.source_id = ? OR l.target_id = ?)
           AND s.sensitivity IN (${placeholders})
           AND n.sensitivity IN (${placeholders})
         ORDER BY l.weight DESC, l.formed_at ASC, l.source_id ASC, l.target_id ASC
         LIMIT ?`,
      )
      .all(id, id, id, id, ...allowed, ...allowed, cap)
      .map(linkFromRow);
  }

  /**
   * Recomputes every cached trace from the use log under the bank's dynamics,
   * or under `engramParams` when an evaluator replays the log with other ones.
   * A maintenance action: it marks no lived hour.
   */
  rebuildTraces(
    input: { readonly engramParams?: Partial<EngramParams> } = {},
  ): { readonly rebuilt: number } {
    const params = resolveEngramParams(input.engramParams, this.engramParams);
    this.ensureWriteStatements();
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

  /**
   * Spreading activation over links. From each direct hit, up to two hops over
   * the five strongest links of each node whose far end passes the same
   * ceiling, outcome, domain and scope filters as a direct hit. Returns the
   * direct hits in their order with each neighbour placed below every direct
   * hit that lit it. Adds nothing when no visible link exists; never writes.
   */
  spreadActivation(input: SpreadActivationInput): ExperienceSearchHit[] {
    if (!isMemtSensitivity(input.sensitivityCeiling)) {
      throw new Error(`invalid sensitivityCeiling: ${String(input.sensitivityCeiling)}`);
    }
    const hits = [...input.hits];
    const topScore = hits.reduce((max, h) => Math.max(max, h.score), 0);
    if (!this.engramSchema || hits.length === 0 || !(topScore > 0)) return hits;
    const params = resolveEngramParams(input.engramParams, this.engramParams);
    const relationWeight: Readonly<Record<EngramLinkRelation, number>> = {
      supports: params.spreadSupportsWeight,
      distilled_into: params.spreadDistilledWeight,
      co_activated: params.spreadCoActivatedWeight,
      contradicts: params.spreadContradictsWeight,
    };

    const allowed = allowedSensitivitiesForCeiling(input.sensitivityCeiling);
    const outcomes = input.outcomes ?? DEFAULT_SEARCH_OUTCOMES;
    if (outcomes.length === 0) return hits;
    const filters = [
      `n.sensitivity IN (${allowed.map(() => "?").join(", ")})`,
      `n.outcome IN (${outcomes.map(() => "?").join(", ")})`,
    ];
    const filterParams: SQLQueryBindings[] = [...allowed, ...outcomes];
    const domain = input.domain?.trim() ?? "";
    const scopeKey = input.scopeKey?.trim() ?? "";
    if (domain.length > 0) {
      filters.push("n.domain = ?");
      filterParams.push(domain);
    }
    if (scopeKey.length > 0) {
      filters.push("n.scope_key = ?");
      filterParams.push(scopeKey);
    }
    const stmtLinks = this.db.query<{ id: string; relation: string; weight: number }, SQLQueryBindings[]>(
      `SELECT n.id AS id, l.relation AS relation, l.weight AS weight
       FROM engram_links l
       JOIN experiences n ON n.id = CASE WHEN l.source_id = ? THEN l.target_id ELSE l.source_id END
       WHERE (l.source_id = ? OR l.target_id = ?) AND ${filters.join(" AND ")}
       ORDER BY l.weight DESC, n.id ASC
       LIMIT ${SPREAD_LINKS_PER_NODE}`,
    );

    const directIndex = new Map(hits.map((h, i) => [h.experience.id, i]));
    /** neighbour id -> root (direct hit) id -> summed arrival */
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
          for (const [root, activation] of roots) {
            reached.set(root, (reached.get(root) ?? 0) + activation * factor);
          }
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
      if (isMemtSensitivity(row.sensitivity) && withinSensitivityCeiling(row.sensitivity, input.sensitivityCeiling)) {
        rows.set(row.id, row);
      }
    }
    const neighbours: { readonly hit: ExperienceSearchHit; readonly after: number }[] = [];
    for (const n of kept) {
      const row = rows.get(n.id);
      if (row === undefined) continue;
      const litBy = [...n.roots.entries()]
        .sort((a, b) => b[1] - a[1] || compareIds(a[0], b[0]))
        .map(([root]) => root);
      const rootScore = Math.min(...litBy.map((root) => hits[directIndex.get(root)!]!.score));
      neighbours.push({
        hit: {
          experience: metaRowToExperience(row),
          score: Math.min(n.activation * topScore, rootScore),
          bm25Rank: null,
          vectorRank: null,
          cosineSimilarity: null,
          trace: projectFacts(factsFromRow(row), clockOf(row.scope_key), nowMs, params),
          via: "link",
          litBy: Object.freeze(litBy),
          activation: n.activation,
        },
        after: Math.max(...litBy.map((root) => directIndex.get(root)!)),
      });
    }
    neighbours.sort(
      (a, b) => b.hit.score - a.hit.score || compareIds(a.hit.experience.id, b.hit.experience.id),
    );

    const slots: ExperienceSearchHit[][] = hits.map(() => []);
    for (const { hit, after } of neighbours) {
      let slot = after;
      while (slot + 1 < hits.length && hits[slot + 1]!.score >= hit.score) slot += 1;
      slots[slot]!.push(hit);
    }
    return hits.flatMap((hit, i) => [hit, ...slots[i]!]);
  }

  /**
   * One consolidation pass over at most 100 engrams, least recently examined
   * first: links each to up to five similar engrams of the same domain, scope
   * and sensitivity, retires questions shown too often, and queues up to two
   * questions for the eligible engrams of the batch that are no longer
   * active: fading before dormant, the faintest first within each. A system
   * action: it marks no lived hour, and an immediate second pass adds nothing new.
   */
  consolidate(input: ConsolidatePassInput = {}): ConsolidatePassReport {
    const ceiling = input.sensitivityCeiling ?? "private";
    if (!isMemtSensitivity(ceiling)) {
      throw new Error(`invalid sensitivityCeiling: ${String(ceiling)}`);
    }
    const maxEngrams = input.maxEngrams ?? CONSOLIDATE_MAX_ENGRAMS;
    if (!Number.isSafeInteger(maxEngrams) || maxEngrams < 1) {
      throw new RangeError("maxEngrams must be a positive integer");
    }
    const now = requireValidDate(input.now ?? new Date());
    const at = now.toISOString();
    const params = this.engramParams;
    const allowed = allowedSensitivitiesForCeiling(ceiling);
    const sensIn = `IN (${allowed.map(() => "?").join(", ")})`;
    this.ensureWriteStatements();

    const report = this.writeTransaction((): ConsolidatePassReport => {
      const batch = this.db
        .query<ConsolidateRow, SQLQueryBindings[]>(
          `SELECT ${CONSOLIDATE_COLS} FROM experiences e
           WHERE e.sensitivity ${sensIn} AND e.outcome != 'superseded'
           ORDER BY e.examined_at ASC, e.id ASC
           LIMIT ?`,
        )
        .all(...allowed, Math.min(maxEngrams, CONSOLIDATE_MAX_ENGRAMS));
      const stmtCandidates = this.db.query<ConsolidateRow, [string, string, string, string]>(
        `SELECT ${CONSOLIDATE_COLS} FROM experiences e
         WHERE e.domain = ? AND e.scope_key = ? AND e.sensitivity = ? AND e.id != ?
           AND e.outcome != 'superseded'
         ORDER BY e.updated_at DESC, e.id ASC
         LIMIT ${CONSOLIDATE_CANDIDATES_PER_ENGRAM}`,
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
        similar.sort((a, b) => b.similarity - a.similarity || compareIds(a.id, b.id));
        let formed = 0;
        for (const { id } of similar) {
          if (formed >= CONSOLIDATE_NEW_LINKS_PER_ENGRAM) break;
          if (this.stmtPairLinked!.get(row.id, id, id, row.id) !== null) continue;
          this.upsertLinkInTx(row.id, id, "co_activated", params.newLinkWeight, at, "consolidate");
          formed += 1;
        }
        linksFormed += formed;
        this.stmtSetExamined!.run(at, row.id);
      }

      const questionsRetired = this.db
        .query(
          `UPDATE engram_questions SET status = 'retired'
           WHERE status = 'open'
             AND (
               surfaced_count >= ${QUESTION_MAX_SURFACINGS}
               OR experience_id IN (SELECT id FROM experiences WHERE outcome = 'superseded')
             )
             AND experience_id IN (SELECT id FROM experiences WHERE sensitivity ${sensIn})`,
        )
        .run(...allowed).changes;

      const clocks = new Map<string, LivedClock>();
      const clockOf = (scopeKey: string): LivedClock => {
        let clock = clocks.get(scopeKey);
        if (clock === undefined) clocks.set(scopeKey, (clock = this.loadScopeClock(scopeKey)));
        return clock;
      };
      const asked = new Set<string>();
      for (const chunk of chunked(batch.map((r) => r.id), 200)) {
        for (const q of this.db
          .query<{ experience_id: string; kind: string }, string[]>(
            `SELECT experience_id, kind FROM engram_questions
             WHERE experience_id IN (${chunk.map(() => "?").join(", ")})`,
          )
          .all(...chunk)) {
          asked.add(`${q.experience_id}\0${q.kind}`);
        }
      }
      const eligible: { readonly id: string; readonly kind: EngramQuestionKind; readonly trace: EngramTrace }[] = [];
      for (const row of batch) {
        if (row.standing === 1 || row.is_lesson === 1) continue;
        const kind: EngramQuestionKind = row.outcome === "verified" ? "fact" : "lesson";
        if (asked.has(`${row.id}\0${kind}`)) continue;
        const factsRow = this.stmtFactsById.get(row.id);
        if (factsRow === null) continue;
        const facts = factsFromRow(factsRow);
        const clock = clockOf(facts.scopeKey);
        if (livedHoursBetween(clock, facts.createdAtMs, now.getTime()) < QUESTION_MIN_AGE_LIVED_HOURS) continue;
        const trace = projectFacts(facts, clock, now.getTime(), params);
        if (trace.state !== "active") eligible.push({ id: row.id, kind, trace });
      }
      const dormantLast = (t: EngramTrace) => (t.state === "dormant" ? 1 : 0);
      eligible.sort(
        (a, b) =>
          dormantLast(a.trace) - dormantLast(b.trace) || a.trace.strength - b.trace.strength || compareIds(a.id, b.id),
      );
      let questionsQueued = 0;
      for (const { id, kind } of eligible.slice(0, QUESTIONS_PER_PASS)) {
        questionsQueued += this.stmtInsertQuestion!.run(questionIdFor(id, kind), id, kind, at).changes;
      }
      return { examined: batch.length, linksFormed, questionsQueued, questionsRetired };
    })();
    if (report.linksFormed > 0) this.invalidateVectorCache();
    return report;
  }

  /** Open questions within the ceiling, oldest first. Read-only: listing is not surfacing. */
  openQuestions(input: OpenQuestionsInput): EngramQuestion[] {
    if (!isMemtSensitivity(input.sensitivityCeiling)) {
      throw new Error(`invalid sensitivityCeiling: ${String(input.sensitivityCeiling)}`);
    }
    if (!this.engramSchema) return [];
    const rawLimit = input.limit ?? 5;
    const limit = Math.max(1, Math.min(MAX_OPEN_QUESTIONS, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 5));
    const allowed = allowedSensitivitiesForCeiling(input.sensitivityCeiling);
    const clauses = [
      "q.status = 'open'",
      `q.surfaced_count < ${QUESTION_MAX_SURFACINGS}`,
      "e.outcome != 'superseded'",
      `e.sensitivity IN (${allowed.map(() => "?").join(", ")})`,
    ];
    const params: SQLQueryBindings[] = [...allowed];
    const scopeKey = input.scopeKey?.trim() ?? "";
    if (scopeKey.length > 0) {
      clauses.push("e.scope_key = ?");
      params.push(scopeKey);
    }
    const domain = input.domain?.trim() ?? "";
    if (domain.length > 0) {
      clauses.push("e.domain = ?");
      params.push(domain);
    }
    return this.db
      .query<QuestionRow, SQLQueryBindings[]>(
        `SELECT ${QUESTION_COLS} FROM engram_questions q
         JOIN experiences e ON e.id = q.experience_id
         WHERE ${clauses.join(" AND ")}
         ORDER BY q.asked_at ASC, q.id ASC
         LIMIT ?`,
      )
      .all(...params, limit)
      .map(questionFromRow);
  }

  /** Counts one showing of an open question to an agent; null when it is not open and visible under the ceiling. */
  surfaceQuestion(input: SurfaceQuestionInput): EngramQuestion | null {
    this.ensureWriteStatements();
    return this.writeTransaction((): EngramQuestion | null => {
      if (this.questionWithin(input.questionId, input.sensitivityCeiling) === null) return null;
      if (this.stmtSurfaceQuestion!.run(input.questionId).changes === 0) return null;
      return this.questionWithin(input.questionId, input.sensitivityCeiling);
    })();
  }

  /**
   * Closes an open question with the agent's answer. A lesson answer records
   * a lesson engram distilled from the source; fact verdicts reinforce,
   * replace or supersede it. A use-class write: it marks the lived hour.
   */
  answerQuestion(input: AnswerQuestionInput): AnswerQuestionResult {
    const sessionKey = normalizeSessionKey(input.sessionKey);
    const at = requireValidDate(input.now ?? new Date()).toISOString();
    const verdict = input.verdict;
    if (verdict !== undefined && !(ENGRAM_ANSWER_VERDICTS as readonly string[]).includes(verdict)) {
      throw new RangeError(`invalid engram answer verdict: ${String(verdict)}`);
    }
    this.ensureWriteStatements();

    let changedText = false;
    const outcompeted = new Set<string>();
    const result = this.writeTransaction((): AnswerQuestionResult => {
      const question = this.questionWithin(input.questionId, input.sensitivityCeiling);
      if (question === null) throw new Error("unknown engram question");
      if (question.status !== "open") throw new Error(`engram question is ${question.status}`);
      const source = this.stmtGetByIdFull.get(question.experienceId)!;
      this.markLivedHour(source.scope_key, at);
      const close = (status: EngramQuestionStatus, closedVerdict: EngramAnswerVerdict | null): void => {
        this.stmtCloseQuestion!.run(status, at, closedVerdict, question.id);
      };

      if (verdict === "skip") {
        close("skipped", "skip");
        return { question: this.questionWithin(question.id, input.sensitivityCeiling)! };
      }
      if (question.kind === "lesson") {
        if (verdict !== undefined) throw new RangeError("a lesson question takes an answer, not a verdict");
        const answer = boundedText(input.answer, "answer");
        if (answer.length < MIN_LESSON_LENGTH) {
          throw new RangeError(`a lesson needs at least ${MIN_LESSON_LENGTH} characters`);
        }
        const lesson = this.insertDerivedInTx(source, source.condition, answer, true, at);
        this.upsertLinkInTx(source.id, lesson.id, "distilled_into", ANSWER_LINK_WEIGHT, at, "answer");
        close("answered", null);
        changedText = true;
        return { question: this.questionWithin(question.id, input.sensitivityCeiling)!, lesson };
      }

      switch (verdict) {
        case undefined:
          throw new RangeError("a fact question takes a verdict");
        case "still_true":
          this.recordUseInTx([source.id], sessionKey, at, input.sensitivityCeiling, outcompeted);
          close("answered", verdict);
          return { question: this.questionWithin(question.id, input.sensitivityCeiling)! };
        case "changed": {
          if (input.replacement === undefined) throw new RangeError("changed needs a replacement");
          const recommendation = boundedText(input.replacement.recommendation, "replacement.recommendation");
          if (recommendation.length === 0) throw new RangeError("replacement.recommendation must be non-empty");
          const condition =
            input.replacement.condition === undefined
              ? source.condition
              : boundedText(input.replacement.condition, "replacement.condition") || source.condition;
          const replacement = this.insertDerivedInTx(source, condition, recommendation, false, at);
          this.stmtSupersede!.run(at, source.id);
          this.upsertLinkInTx(replacement.id, source.id, "contradicts", ANSWER_LINK_WEIGHT, at, "answer");
          close("answered", verdict);
          changedText = true;
          return {
            question: this.questionWithin(question.id, input.sensitivityCeiling, { includeSuperseded: true })!,
            replacement,
            supersededId: source.id,
          };
        }
        case "no_longer_true":
          this.stmtSupersede!.run(at, source.id);
          close("answered", verdict);
          changedText = true;
          return {
            question: this.questionWithin(question.id, input.sensitivityCeiling, { includeSuperseded: true })!,
            supersededId: source.id,
          };
      }
      close("answered", "unsure");
      return { question: this.questionWithin(question.id, input.sensitivityCeiling)! };
    })();
    if (changedText) this.invalidateLocalCaches();
    else this.syncEngramFacts([result.question.experienceId, ...outcompeted]);
    return result;
  }

  /**
   * A bounded, read-only Markdown briefing for the start of a session:
   * standing engrams, where the last sessions left off, lessons and one open
   * question. Empty on a registry without the engram schema.
   */
  briefing(input: EngramBriefingInput): EngramBriefing {
    if (!isMemtSensitivity(input.sensitivityCeiling)) {
      throw new Error(`invalid sensitivityCeiling: ${String(input.sensitivityCeiling)}`);
    }
    const maxChars = input.maxChars ?? BRIEFING_DEFAULT_CHARS;
    if (!Number.isSafeInteger(maxChars) || maxChars < BRIEFING_MIN_CHARS || maxChars > BRIEFING_MAX_CHARS) {
      throw new RangeError(`maxChars must be an integer from ${BRIEFING_MIN_CHARS} to ${BRIEFING_MAX_CHARS}`);
    }
    if (!this.engramSchema) {
      return renderEngramBriefing({ standing: [], recent: [], lessons: [], question: null }, maxChars);
    }
    const nowMs = requireValidDate(input.now ?? new Date()).getTime();
    const clockOf = this.livedClocks();
    const allowed = allowedSensitivitiesForCeiling(input.sensitivityCeiling);
    const clauses = [
      `e.sensitivity IN (${allowed.map(() => "?").join(", ")})`,
      "e.outcome != 'superseded'",
    ];
    const filterParams: SQLQueryBindings[] = [...allowed];
    const domain = input.domain?.trim() ?? "";
    const scopeKey = input.scopeKey?.trim() ?? "";
    if (domain.length > 0) {
      clauses.push("e.domain = ?");
      filterParams.push(domain);
    }
    if (scopeKey.length > 0) {
      clauses.push("e.scope_key = ?");
      filterParams.push(scopeKey);
    }
    const where = clauses.join(" AND ");
    const rowsFor = (innerSql: string, limit: number): ExperienceHitRow[] =>
      this.db
        .query<ExperienceHitRow, SQLQueryBindings[]>(
          `SELECT ${EXPERIENCE_META_COLS}, ${this.factCols}
           FROM (${innerSql} LIMIT ?) m
           JOIN experiences e ON e.id = m.id
           ${this.factJoin}`,
        )
        .all(...filterParams, limit);
    const toBriefing = (row: ExperienceHitRow): BriefingEngram => {
      const facts = factsFromRow(row);
      return Object.freeze({
        id: row.id,
        domain: row.domain,
        scopeKey: row.scope_key,
        sensitivity: isMemtSensitivity(row.sensitivity) ? row.sensitivity : "private",
        outcome: row.outcome as ExperienceOutcome,
        condition: row.condition,
        recommendation: row.recommendation,
        touchedAt: touchedAt(row),
        state: projectFacts(facts, clockOf(row.scope_key), nowMs, this.engramParams).state,
      });
    };
    const newestFirst = (a: ExperienceHitRow, b: ExperienceHitRow, key: (r: ExperienceHitRow) => string) =>
      key(b).localeCompare(key(a)) || compareIds(a.id, b.id);

    const allow = input.allow;
    const isAllowedRow = (row: ExperienceHitRow): boolean => {
      if (allow === undefined) return true;
      return allow({
        id: row.id,
        domain: row.domain,
        scopeKey: row.scope_key,
        sensitivity: isMemtSensitivity(row.sensitivity) ? row.sensitivity : "private",
        citations: parseCitationsJson(row.citations_json),
        createdAt: row.created_at,
      });
    };
    const scanCap = allow === undefined ? BRIEFING_SECTION_CAP : 200;
    const recentScanCap = allow === undefined ? BRIEFING_RECENT_CANDIDATES : 200;

    const standing = rowsFor(
      `SELECT e.id FROM experiences e WHERE e.standing = 1 AND ${where}
       ORDER BY e.updated_at DESC, e.id ASC`,
      scanCap,
    )
      .filter(isAllowedRow)
      .sort((a, b) => newestFirst(a, b, (r) => r.updated_at))
      .slice(0, BRIEFING_SECTION_CAP);
    const lessons = rowsFor(
      `SELECT e.id FROM experiences e WHERE e.is_lesson = 1 AND ${where}
       ORDER BY e.created_at DESC, e.id ASC`,
      scanCap,
    )
      .filter(isAllowedRow)
      .sort((a, b) => newestFirst(a, b, (r) => r.created_at))
      .slice(0, BRIEFING_SECTION_CAP);
    const recentById = new Map<string, ExperienceHitRow>();
    for (const row of [
      ...rowsFor(
        `SELECT e.id FROM experiences e WHERE e.standing = 0 AND e.is_lesson = 0 AND ${where}
         ORDER BY e.created_at DESC, e.id ASC`,
        recentScanCap,
      ),
      ...rowsFor(
        `SELECT t.experience_id AS id FROM engram_trace t JOIN experiences e ON e.id = t.experience_id
         WHERE e.standing = 0 AND e.is_lesson = 0 AND ${where}
         ORDER BY t.last_used_at DESC, t.experience_id ASC`,
        recentScanCap,
      ),
    ]) {
      if (!isAllowedRow(row)) continue;
      recentById.set(row.id, row);
    }
    const recent = [...recentById.values()]
      .sort((a, b) => newestFirst(a, b, touchedAt))
      .slice(0, BRIEFING_SECTION_CAP);

    const openCandidates = this.openQuestions({
      sensitivityCeiling: input.sensitivityCeiling,
      ...(scopeKey.length > 0 ? { scopeKey } : {}),
      ...(domain.length > 0 ? { domain } : {}),
      limit: allow === undefined ? 1 : MAX_OPEN_QUESTIONS,
    });
    let question: EngramQuestion | null = null;
    for (const candidate of openCandidates) {
      if (allow === undefined) {
        question = candidate;
        break;
      }
      const sourceRow = this.stmtGetByIdFull.get(candidate.experienceId);
      if (sourceRow === null) continue;
      if (
        allow({
          id: sourceRow.id,
          domain: sourceRow.domain,
          scopeKey: sourceRow.scope_key,
          sensitivity: isMemtSensitivity(sourceRow.sensitivity) ? sourceRow.sensitivity : "private",
          citations: parseCitationsJson(sourceRow.citations_json),
          createdAt: sourceRow.created_at,
        })
      ) {
        question = candidate;
        break;
      }
    }

    return renderEngramBriefing(
      {
        standing: standing.map(toBriefing),
        recent: recent.map(toBriefing),
        lessons: lessons.map(toBriefing),
        question,
      },
      maxChars,
    );
  }

  private questionWithin(
    questionId: string,
    ceiling: MemtSensitivity,
    opts?: { readonly includeSuperseded?: boolean },
  ): EngramQuestion | null {
    if (!isMemtSensitivity(ceiling)) {
      throw new Error(`invalid sensitivityCeiling: ${String(ceiling)}`);
    }
    if (!this.engramSchema) return null;
    const allowed = allowedSensitivitiesForCeiling(ceiling);
    const supersededClause = opts?.includeSuperseded ? "" : "AND e.outcome != 'superseded' ";
    const row = this.db
      .query<QuestionRow, SQLQueryBindings[]>(
        `SELECT ${QUESTION_COLS} FROM engram_questions q
         JOIN experiences e ON e.id = q.experience_id
         WHERE q.id = ? ${supersededClause}AND e.sensitivity IN (${allowed.map(() => "?").join(", ")})`,
      )
      .get(questionId, ...allowed);
    return row === null ? null : questionFromRow(row);
  }

  /** Records an engram derived from `source` (same domain, scope, sensitivity and citations) without deduplication against it. */
  private insertDerivedInTx(
    source: ExperienceRow,
    condition: string,
    recommendation: string,
    isLesson: boolean,
    now: string,
  ): ExperienceRecord {
    const id = generateExperienceId();
    const citations = parseCitationsJson(source.citations_json);
    const sensitivity: MemtSensitivity = isMemtSensitivity(source.sensitivity) ? source.sensitivity : "private";
    const confidence = 0.6;
    this.stmtInsertExp!.run(
      id,
      source.domain,
      source.scope_key,
      sensitivity,
      condition,
      recommendation,
      "",
      "observed",
      JSON.stringify(citations),
      confidence,
      null,
      computeDedupKey(source.domain, source.scope_key, condition, recommendation),
      now,
      now,
      isLesson ? 1 : 0,
    );
    this.stmtInsertFts!.run(id, source.domain, source.scope_key, condition, recommendation, "");
    this.indexExperienceSources(id, citations);
    return Object.freeze({
      id,
      domain: source.domain,
      scope_key: source.scope_key,
      sensitivity,
      condition,
      recommendation,
      verification: "",
      outcome: "observed",
      citations: Object.freeze(citations),
      confidence,
      use_count: 0,
      internalized_in_snapshot: null,
      has_embedding: false,
      created_at: now,
      updated_at: now,
    });
  }

  /** Drops the in-memory vector and dedup caches after a write that changed several engrams at once. */
  private invalidateLocalCaches(): void {
    this.invalidateVectorCache();
    this.dedupScopeCache.clear();
    this.dedupScopeKeyById.clear();
  }

  getUninternalizedExperiences(
    filter: UninternalizedExperiencesFilter = {},
  ): ExperienceRecord[] {
    const clauses: string[] = [
      "e.internalized_in_snapshot IS NULL",
      "e.outcome IN ('verified', 'observed')",
    ];
    const params: SQLQueryBindings[] = [];

    if (filter.domain !== undefined && filter.domain.trim().length > 0) {
      clauses.push("e.domain = ?");
      params.push(filter.domain.trim());
    }
    if (filter.sensitivityCeiling !== undefined) {
      const allowed = allowedSensitivitiesForCeiling(filter.sensitivityCeiling);
      clauses.push(`e.sensitivity IN (${allowed.map(() => "?").join(", ")})`);
      params.push(...allowed);
    }
    if (filter.minConfidence !== undefined) {
      clauses.push("e.confidence >= ?");
      params.push(clampConfidence(filter.minConfidence));
    }

    const limit = Math.max(1, Math.min(1000, filter.limit ?? 200));
    const rows = this.db
      .query<ExperienceMetaRow, SQLQueryBindings[]>(
        `SELECT ${EXPERIENCE_META_COLS}
         FROM experiences e
         WHERE ${clauses.join(" AND ")}
         ORDER BY e.confidence DESC, e.updated_at ASC
         LIMIT ?`,
      )
      .all(...params, limit);

    return rows.map(metaRowToExperience);
  }

  markInternalized(
    experienceIds: readonly string[],
    snapshotName: string,
    now: string = new Date().toISOString(),
  ): number {
    if (experienceIds.length === 0) return 0;
    if (snapshotName.trim().length === 0) {
      throw new Error("snapshotName must be non-empty");
    }
    this.ensureWriteStatements();
    let updated = 0;
    const tx = this.writeTransaction(() => {
      for (const id of experienceIds) {
        const res = this.stmtMarkInternalized!.run(snapshotName, now, id);
        updated += res.changes;
      }
    });
    tx();
    return updated;
  }

  purgeBySourceRefs(
    sourceRefs: readonly string[],
    options?: { readonly sensitivityCeiling?: MemtSensitivity },
  ): PurgeExperiencesResult {
    const canonicalTargets = new Set<string>();
    const targetVariants = new Set<string>();
    for (const ref of sourceRefs) {
      const canon = canonicalSourceRef(ref);
      if (canon.length > 0) canonicalTargets.add(canon);
      for (const variant of normalizeSourceRefVariants(ref)) {
        targetVariants.add(variant);
      }
    }
    if (targetVariants.size === 0) {
      return { purgedIds: [], purgedCount: 0 };
    }

    const toPurgeSet = new Set<string>();

    if (this.hasSourcesTable()) {
      // Query canonical refs (and raw variants for backward compat with any pre-existing rows)
      const targets = [...new Set([...canonicalTargets, ...targetVariants])];
      const chunkSize = 200;
      for (let i = 0; i < targets.length; i += chunkSize) {
        const slice = targets.slice(i, i + chunkSize);
        const placeholders = slice.map(() => "?").join(", ");
        const matched = this.db
          .query<{ experience_id: string }, string[]>(
            `SELECT DISTINCT experience_id FROM experience_sources WHERE source_ref IN (${placeholders})`,
          )
          .all(...slice);
        for (const row of matched) {
          toPurgeSet.add(row.experience_id);
        }
      }
    } else {
      const rows = this.db
        .query<{ id: string; citations_json: string }, []>(
          "SELECT id, citations_json FROM experiences WHERE citations_json != '[]'",
        )
        .all();

      for (const row of rows) {
        const citations = parseCitationsJson(row.citations_json);
        let matched = false;
        for (const citation of citations) {
          for (const variant of normalizeSourceRefVariants(citation)) {
            if (targetVariants.has(variant)) {
              matched = true;
              break;
            }
          }
          if (matched) break;
        }
        if (matched) {
          toPurgeSet.add(row.id);
        }
      }
    }

    if (toPurgeSet.size === 0) {
      return { purgedIds: [], purgedCount: 0 };
    }
    this.ensureWriteStatements();
    const prevSecureDelete = this.db.query<{ secure_delete: number }, []>("PRAGMA secure_delete").get()?.secure_delete ?? 0;
    this.db.exec("PRAGMA secure_delete = ON");
    const neighbours = new Set<string>();
    const ceiling = options?.sensitivityCeiling;
    let visiblePurgedCount = 0;
    let toPurge: string[];
    try {
      toPurge = this.writeTransaction((): string[] => {
        const ids = [...toPurgeSet];
        for (let i = 0; i < ids.length; i += 1) {
          for (const lesson of this.stmtLessonsOf!.all(ids[i]!)) {
            if (!toPurgeSet.has(lesson.id)) {
              toPurgeSet.add(lesson.id);
              ids.push(lesson.id);
            }
          }
        }
        const scopes = new Set<string>();
        const outcompetedBy = this.engramSchema
          ? this.db.query<{ id: string }, [string]>("SELECT experience_id AS id FROM engram_interference WHERE cause_id = ?")
          : null;
        for (const id of ids) {
          const meta = this.stmtGetByIdMeta.get(id);
          if (meta !== null) {
            scopes.add(meta.scope_key);
            if (
              ceiling === undefined ||
              (isMemtSensitivity(meta.sensitivity) && withinSensitivityCeiling(meta.sensitivity, ceiling))
            ) {
              visiblePurgedCount += 1;
            }
          }
          for (const row of this.stmtNeighbours!.all(id, id)) neighbours.add(row.id);
          for (const row of outcompetedBy?.all(id) ?? []) neighbours.add(row.id);
          this.stmtDeleteExp!.run(id);
          this.stmtDeleteFts!.run(id);
        }
        // A scope left with no engram keeps no trace of its name or its hours.
        if (this.engramSchema) {
          const dropHours = this.db.query<unknown, [string]>(
            `DELETE FROM engram_lived_hours WHERE scope_key = ?1
               AND NOT EXISTS (SELECT 1 FROM experiences WHERE scope_key = ?1)`,
          );
          for (const scopeKey of scopes) {
            if (dropHours.run(scopeKey).changes > 0) this.livedClockCache?.byScope.delete(scopeKey);
          }
        }
        return ids;
      })();
    } finally {
      if (prevSecureDelete === 0) this.db.exec("PRAGMA secure_delete = OFF");
    }
    for (const id of toPurge) neighbours.delete(id);
    this.syncEngramFacts(neighbours);

    for (const id of toPurge) {
      this.removeVectorCacheEntry(id);
      const scopeKey = this.dedupScopeKeyById.get(id);
      if (scopeKey !== undefined) {
        this.dedupScopeKeyById.delete(id);
        const entries = this.dedupScopeCache.get(scopeKey);
        if (entries !== undefined) {
          const idx = entries.findIndex((e) => e.id === id);
          if (idx >= 0) entries.splice(idx, 1);
        }
      }
    }

    return {
      purgedIds: Object.freeze(toPurge),
      purgedCount: toPurge.length,
      ...(ceiling === undefined ? {} : { visiblePurgedCount }),
    };
  }

  getExperience(id: string): ExperienceRecord | null {
    const row = this.stmtGetByIdMeta.get(id);
    return row === null ? null : metaRowToExperience(row);
  }

  listExperiences(
    filter: {
      readonly domain?: string;
      readonly sensitivityCeiling?: MemtSensitivity;
      readonly limit?: number;
    } = {},
  ): ExperienceRecord[] {
    const clauses: string[] = [];
    const params: SQLQueryBindings[] = [];
    if (filter.domain !== undefined && filter.domain.trim().length > 0) {
      clauses.push("e.domain = ?");
      params.push(filter.domain.trim());
    }
    if (filter.sensitivityCeiling !== undefined) {
      const allowed = allowedSensitivitiesForCeiling(filter.sensitivityCeiling);
      clauses.push(`e.sensitivity IN (${allowed.map(() => "?").join(", ")})`);
      params.push(...allowed);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(1000, filter.limit ?? 100));
    const rows = this.db
      .query<ExperienceMetaRow, SQLQueryBindings[]>(
        `SELECT ${EXPERIENCE_META_COLS} FROM experiences e ${where} ORDER BY e.updated_at DESC LIMIT ?`,
      )
      .all(...params, limit);
    return rows.map(metaRowToExperience);
  }

  countExperiences(
    filter: { readonly sensitivityCeiling?: MemtSensitivity } = {},
  ): ExperienceCountStats {
    let where = "";
    const params: string[] = [];
    if (filter.sensitivityCeiling !== undefined) {
      const allowed = allowedSensitivitiesForCeiling(filter.sensitivityCeiling);
      where = `WHERE sensitivity IN (${allowed.map(() => "?").join(", ")})`;
      params.push(...allowed);
    }

    const row = this.db
      .query<
        {
          total: number;
          verified: number | null;
          observed: number | null;
          failed: number | null;
          uninternalized: number | null;
        },
        string[]
      >(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN outcome = 'verified' THEN 1 ELSE 0 END) AS verified,
           SUM(CASE WHEN outcome = 'observed' THEN 1 ELSE 0 END) AS observed,
           SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) AS failed,
           SUM(CASE WHEN internalized_in_snapshot IS NULL AND outcome IN ('verified', 'observed') THEN 1 ELSE 0 END) AS uninternalized
         FROM experiences ${where}`,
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
    this.invalidateVectorCache();
    this.dedupScopeCache.clear();
    this.dedupScopeKeyById.clear();
    this.ftsStmtCache.clear();
    this.inStmtCache.clear();
    if (this.ownsDb) {
      this.db.close();
    }
  }
}
