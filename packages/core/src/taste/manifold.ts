import { canonicalJson, sha256Hex } from "../util/hash";
import { canonicalizeRfc3339Utc } from "../util/time";
import { ulid } from "../util/ulid";

export const TASTE_MANIFOLD_SCHEMA = "kizuki.taste-manifold/v1" as const;

export const TASTE_DOMAINS = Object.freeze([
  "ui",
  "film_anime",
  "music",
  "architecture",
  "writing",
  "code",
  "fashion",
] as const);
export type TasteDomain = (typeof TASTE_DOMAINS)[number];

export const CORE_TASTE_AXES = Object.freeze([
  "restraint",
  "density",
  "rhythm",
  "contrast",
  "material_fidelity",
  "novelty",
  "slop_aversion",
] as const);
export type CoreTasteAxis = (typeof CORE_TASTE_AXES)[number];

export const TASTE_VERDICT_STANCES = Object.freeze([
  "love",
  "like",
  "mixed",
  "dislike",
  "reject",
] as const);
export type TasteVerdictStance = (typeof TASTE_VERDICT_STANCES)[number];

export type VerdictIndependence = "independent" | "dependent" | "unknown";

export type TasteEngineErrorCode =
  | "INVALID_DOMAIN"
  | "INVALID_AXIS"
  | "INVALID_STANCE"
  | "INVALID_SCORE"
  | "INVALID_INPUT"
  | "INVALID_TIMESTAMP"
  | "VERDICT_ID_CONFLICT"
  | "STYLE_NOT_FOUND"
  | "SNAPSHOT_INVALID"
  | "UNSAFE_PATH";

export class TasteEngineError extends Error {
  readonly code: TasteEngineErrorCode;

  constructor(code: TasteEngineErrorCode, message: string) {
    super(message);
    this.name = "TasteEngineError";
    this.code = code;
  }
}

export interface AxisState {
  readonly axis: string;
  /** Posterior aesthetic preference coordinate in [-1, 1]. */
  readonly mean: number;
  /** Bayesian posterior uncertainty variance in [MIN_AXIS_VARIANCE, MAX_AXIS_VARIANCE]. */
  readonly variance: number;
  /** Effective Bayesian precision (inverse variance scale adjusted by forgetting). */
  readonly precision: number;
  /** Learned salience weight in [MIN_AXIS_WEIGHT, MAX_AXIS_WEIGHT]. */
  readonly weight: number;
  /** Number of verdicts that have informed this axis. */
  readonly observations: number;
  /** Last verdict timestamp touching this axis, or null if untouched prior. */
  readonly updatedAt: string | null;
}

export interface AxisBound {
  readonly min?: number;
  readonly max?: number;
}

export interface SlopSignature {
  readonly id: string;
  readonly label: string;
  readonly domain: TasteDomain | "global";
  /** Penalty severity in (0, 1]. */
  readonly severity: number;
  /** Hard veto forces reject prediction regardless of positive cosine alignment. */
  readonly veto: boolean;
  readonly triggerTags: readonly string[];
  readonly axisBounds: Readonly<Record<string, AxisBound>>;
  readonly rejectionCount: number;
  readonly acceptanceCount: number;
  readonly lastTriggeredAt: string | null;
  readonly provenance: readonly string[];
}

export interface SlopSignatureInput {
  readonly id?: string;
  readonly label: string;
  readonly domain: TasteDomain | "global";
  readonly severity?: number;
  readonly veto?: boolean;
  readonly triggerTags?: readonly string[];
  readonly axisBounds?: Readonly<Record<string, AxisBound>>;
  readonly provenance?: readonly string[];
  readonly observedAt?: string;
}

export interface TasteVerdictInput {
  readonly id?: string;
  readonly domain: TasteDomain;
  readonly candidateId: string;
  readonly label: string;
  readonly stance: TasteVerdictStance;
  readonly axisScores: Readonly<Record<string, number>>;
  readonly strength?: number;
  readonly tags?: readonly string[];
  readonly antiPatterns?: readonly string[];
  readonly highlightedAxes?: readonly string[];
  readonly reasons?: readonly string[];
  readonly styleId?: string;
  readonly predictionId?: string;
  readonly provenanceRef?: string;
  readonly observedAt?: string;
  readonly independence?: VerdictIndependence;
}

export interface RecordedTasteVerdict {
  readonly id: string;
  readonly payloadHash: string;
  readonly domain: TasteDomain;
  readonly candidateId: string;
  readonly label: string;
  readonly stance: TasteVerdictStance;
  readonly strength: number;
  readonly axisScores: Readonly<Record<string, number>>;
  readonly tags: readonly string[];
  readonly antiPatterns: readonly string[];
  readonly highlightedAxes: readonly string[];
  readonly reasons: readonly string[];
  readonly styleId: string | null;
  readonly predictionId: string | null;
  readonly provenanceRef: string | null;
  readonly observedAt: string;
  readonly independence: VerdictIndependence;
}

export interface TasteConflict {
  readonly candidateId: string;
  readonly label: string;
  readonly positiveVerdictIds: readonly string[];
  readonly negativeVerdictIds: readonly string[];
  readonly lastObservedAt: string;
}

export interface DomainManifoldState {
  readonly domain: TasteDomain;
  readonly axes: Readonly<Record<string, AxisState>>;
  readonly slopSignatures: Readonly<Record<string, SlopSignature>>;
  readonly verdicts: readonly RecordedTasteVerdict[];
  readonly conflicts: readonly TasteConflict[];
  readonly updatedAt: string | null;
}

export interface ManifoldHyperparameters {
  /** Prior variance for untouched axes (default 0.5). */
  readonly priorVariance: number;
  /** Observation measurement noise variance for Bayesian gain (default 0.35). */
  readonly observationVariance: number;
  /** Exponential forgetting factor applied to prior precision per update in (0.5, 1] (default 0.94). */
  readonly forgettingFactor: number;
  /** Scale factor for negative repulsive updates in (0, 1] (default 0.65). */
  readonly negativeRepulsionScale: number;
  /** Variance inflation factor on surprising observations (default 0.28). */
  readonly surpriseVarianceInflation: number;
  /** Learning rate for axis salience weight adaptation (default 0.06). */
  readonly weightAdaptationRate: number;
  /** Reject count threshold to auto-promote a learned anti-pattern to hard veto (default 3). */
  readonly autoVetoRejections: number;
}

export interface TasteManifold {
  readonly schema: typeof TASTE_MANIFOLD_SCHEMA;
  readonly canonApprovalQueue: false;
  readonly hyperparameters: ManifoldHyperparameters;
  readonly domains: Readonly<Record<TasteDomain, DomainManifoldState>>;
  readonly globalSlopSignatures: Readonly<Record<string, SlopSignature>>;
  readonly verdictIndex: Readonly<Record<string, { readonly domain: TasteDomain; readonly payloadHash: string }>>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AxisUpdateDelta {
  readonly axis: string;
  readonly previousMean: number;
  readonly nextMean: number;
  readonly previousVariance: number;
  readonly nextVariance: number;
  readonly previousWeight: number;
  readonly nextWeight: number;
  readonly gain: number;
  readonly surprise: number;
}

export interface SlopUpdateReceipt {
  readonly id: string;
  readonly domain: TasteDomain | "global";
  readonly action: "registered" | "escalated" | "softened";
  readonly previousSeverity: number | null;
  readonly nextSeverity: number;
  readonly veto: boolean;
}

export interface TasteVerdictUpdateResult {
  readonly manifold: TasteManifold;
  readonly verdict: RecordedTasteVerdict;
  readonly duplicate: boolean;
  readonly axisDeltas: readonly AxisUpdateDelta[];
  readonly surprise: number;
  readonly slopUpdates: readonly SlopUpdateReceipt[];
  readonly conflictDetected: boolean;
}

export interface DomainAxisPrior {
  readonly mean?: number;
  readonly variance?: number;
  readonly weight?: number;
}

export interface CreateTasteManifoldOptions {
  readonly now?: string;
  readonly hyperparameters?: Partial<ManifoldHyperparameters>;
  readonly domainPriors?: Readonly<Partial<Record<TasteDomain, Readonly<Partial<Record<string, DomainAxisPrior>>>>>>;
  readonly globalSlopSignatures?: readonly SlopSignatureInput[];
  readonly domainSlopSignatures?: readonly SlopSignatureInput[];
}

export const DEFAULT_MANIFOLD_HYPERPARAMETERS: ManifoldHyperparameters = Object.freeze({
  priorVariance: 0.5,
  observationVariance: 0.35,
  forgettingFactor: 0.94,
  negativeRepulsionScale: 0.65,
  surpriseVarianceInflation: 0.28,
  weightAdaptationRate: 0.06,
  autoVetoRejections: 3,
});

const MIN_AXIS_VARIANCE = 0.02;
const MAX_AXIS_VARIANCE = 1.0;
const MIN_AXIS_WEIGHT = 0.1;
const MAX_AXIS_WEIGHT = 2.0;
const MIN_PRECISION = 1.0 / MAX_AXIS_VARIANCE;
const MAX_PRECISION = 1.0 / MIN_AXIS_VARIANCE;

const MAX_ID_LENGTH = 128;
const MAX_LABEL_LENGTH = 256;
const MAX_TEXT_LENGTH = 1024;
const MAX_CUSTOM_AXES_PER_DOMAIN = 32;
const MAX_TAGS_PER_ITEM = 64;
const MAX_REASONS_PER_VERDICT = 32;
const MAX_ANTIPATTERNS_PER_VERDICT = 32;
const MAX_SLOP_SIGNATURES_PER_SCOPE = 256;

const AXIS_NAME_PATTERN = /^[a-z][a-z0-9_]{1,47}$/;
const SLUG_ID_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,127}$/;

const FORBIDDEN_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
]);

const DOMAIN_SET: ReadonlySet<string> = new Set(TASTE_DOMAINS);
const STANCE_SET: ReadonlySet<string> = new Set(TASTE_VERDICT_STANCES);

const STANCE_SIGNAL: Readonly<Record<TasteVerdictStance, number>> = Object.freeze({
  love: 1.0,
  like: 0.6,
  mixed: 0.0,
  dislike: -0.65,
  reject: -1.0,
});

const INDEPENDENCE_WEIGHT: Readonly<Record<VerdictIndependence, number>> = Object.freeze({
  independent: 1.0,
  unknown: 0.85,
  dependent: 0.55,
});

/**
 * Domain-tailored default salience weights over the 7 core axes.
 * Prior means stay neutral (0.0) until observed so the engine never invents
 * ungrounded user preferences before verdicts arrive.
 */
export const DEFAULT_DOMAIN_AXIS_WEIGHTS: Readonly<Record<TasteDomain, Readonly<Record<CoreTasteAxis, number>>>> =
  Object.freeze({
    ui: Object.freeze({
      restraint: 1.2,
      density: 1.1,
      rhythm: 1.0,
      contrast: 1.15,
      material_fidelity: 1.1,
      novelty: 0.9,
      slop_aversion: 1.25,
    }),
    film_anime: Object.freeze({
      restraint: 1.0,
      density: 1.0,
      rhythm: 1.25,
      contrast: 1.15,
      material_fidelity: 1.2,
      novelty: 1.05,
      slop_aversion: 1.15,
    }),
    music: Object.freeze({
      restraint: 1.0,
      density: 1.05,
      rhythm: 1.3,
      contrast: 1.1,
      material_fidelity: 1.15,
      novelty: 1.1,
      slop_aversion: 1.1,
    }),
    architecture: Object.freeze({
      restraint: 1.2,
      density: 1.0,
      rhythm: 1.15,
      contrast: 1.1,
      material_fidelity: 1.3,
      novelty: 0.95,
      slop_aversion: 1.15,
    }),
    writing: Object.freeze({
      restraint: 1.25,
      density: 1.15,
      rhythm: 1.2,
      contrast: 1.0,
      material_fidelity: 0.9,
      novelty: 1.05,
      slop_aversion: 1.3,
    }),
    code: Object.freeze({
      restraint: 1.25,
      density: 1.1,
      rhythm: 0.95,
      contrast: 0.9,
      material_fidelity: 1.15,
      novelty: 0.95,
      slop_aversion: 1.3,
    }),
    fashion: Object.freeze({
      restraint: 1.1,
      density: 0.95,
      rhythm: 1.0,
      contrast: 1.2,
      material_fidelity: 1.3,
      novelty: 1.15,
      slop_aversion: 1.15,
    }),
  });

export function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function isSafeObjectKey(key: string): boolean {
  return key.length > 0 && !FORBIDDEN_KEYS.has(key);
}

export function createSafeRecord<T>(entries: Iterable<readonly [string, T]>): Readonly<Record<string, T>> {
  const out = Object.create(null) as Record<string, T>;
  for (const [key, value] of entries) {
    if (!isSafeObjectKey(key)) {
      throw new TasteEngineError("INVALID_INPUT", `forbidden key rejected: ${key}`);
    }
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  return Object.freeze(out);
}

export function isTasteDomain(value: unknown): value is TasteDomain {
  return typeof value === "string" && DOMAIN_SET.has(value);
}

export function assertTasteDomain(value: unknown): TasteDomain {
  if (!isTasteDomain(value)) {
    throw new TasteEngineError(
      "INVALID_DOMAIN",
      `invalid taste domain: expected one of ${TASTE_DOMAINS.join(", ")}`,
    );
  }
  return value;
}

export function isTasteVerdictStance(value: unknown): value is TasteVerdictStance {
  return typeof value === "string" && STANCE_SET.has(value);
}

export function assertTasteVerdictStance(value: unknown): TasteVerdictStance {
  if (!isTasteVerdictStance(value)) {
    throw new TasteEngineError(
      "INVALID_STANCE",
      `invalid verdict stance: expected one of ${TASTE_VERDICT_STANCES.join(", ")}`,
    );
  }
  return value;
}

export function normalizeSlug(raw: string, maxLength = MAX_ID_LENGTH): string {
  const trimmed = raw.trim().toLowerCase();
  const slug = trimmed
    .replace(/[^a-z0-9._:-]+/g, "_")
    .replace(/^[_:-]+|[_:-]+$/g, "")
    .replace(/_{2,}/g, "_")
    .slice(0, maxLength);
  return slug;
}

export function normalizeTag(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_")
    .replace(/[^a-z0-9_.:/-]/g, "")
    .slice(0, 80);
}

export function assertAxisName(axis: unknown): string {
  if (typeof axis !== "string") {
    throw new TasteEngineError("INVALID_AXIS", "axis name must be a string");
  }
  const normalized = axis.trim().toLowerCase();
  if (!isSafeObjectKey(normalized) || !AXIS_NAME_PATTERN.test(normalized)) {
    throw new TasteEngineError(
      "INVALID_AXIS",
      `invalid axis name "${axis.slice(0, 32)}": must match ${AXIS_NAME_PATTERN.source}`,
    );
  }
  return normalized;
}

export function assertFiniteInRange(
  value: unknown,
  min: number,
  max: number,
  label: string,
  exclusiveMin = false,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TasteEngineError("INVALID_SCORE", `${label} must be a finite number`);
  }
  const lowerOk = exclusiveMin ? value > min : value >= min;
  if (!lowerOk || value > max) {
    const bracket = exclusiveMin ? "(" : "[";
    throw new TasteEngineError("INVALID_SCORE", `${label} must be in ${bracket}${min}, ${max}]`);
  }
  return round6(value);
}

export function assertNonEmptyString(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string") {
    throw new TasteEngineError("INVALID_INPUT", `${label} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new TasteEngineError("INVALID_INPUT", `${label} must not be empty`);
  }
  if (trimmed.length > maxLength) {
    throw new TasteEngineError("INVALID_INPUT", `${label} exceeds max length ${maxLength}`);
  }
  return trimmed;
}

export function assertIdentifier(value: unknown, label: string): string {
  const trimmed = assertNonEmptyString(value, label, MAX_ID_LENGTH);
  if (!isSafeObjectKey(trimmed)) {
    throw new TasteEngineError("INVALID_INPUT", `${label} uses a forbidden key`);
  }
  return trimmed;
}

export function canonicalTimestamp(value: string | undefined, fallbackNow?: string): string {
  const candidate = value ?? fallbackNow ?? new Date().toISOString();
  const normalized = canonicalizeRfc3339Utc(candidate);
  if (normalized === null) {
    throw new TasteEngineError("INVALID_TIMESTAMP", "timestamp must be valid RFC3339");
  }
  return normalized;
}

export function sanitizeStringList(
  values: readonly string[] | undefined,
  label: string,
  maxItems: number,
  maxItemLength: number,
  transform?: (s: string) => string,
): readonly string[] {
  if (values === undefined) return Object.freeze([]);
  if (!Array.isArray(values)) {
    throw new TasteEngineError("INVALID_INPUT", `${label} must be an array`);
  }
  if (values.length > maxItems) {
    throw new TasteEngineError("INVALID_INPUT", `${label} exceeds maximum of ${maxItems} items`);
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of values) {
    if (typeof item !== "string") {
      throw new TasteEngineError("INVALID_INPUT", `${label} entries must be strings`);
    }
    const cleaned = transform ? transform(item) : item.trim();
    if (cleaned.length === 0) continue;
    if (cleaned.length > maxItemLength) {
      throw new TasteEngineError("INVALID_INPUT", `${label} entry exceeds max length ${maxItemLength}`);
    }
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      result.push(cleaned);
    }
  }
  return Object.freeze(result);
}

export function sanitizeAxisScores(
  scores: Readonly<Record<string, number>>,
  label = "axisScores",
  allowEmpty = false,
): Readonly<Record<string, number>> {
  if (typeof scores !== "object" || scores === null || Array.isArray(scores)) {
    throw new TasteEngineError("INVALID_INPUT", `${label} must be a plain record`);
  }
  const keys = Object.keys(scores);
  if (!allowEmpty && keys.length === 0) {
    throw new TasteEngineError("INVALID_INPUT", `${label} must contain at least one axis score`);
  }
  if (keys.length > MAX_CUSTOM_AXES_PER_DOMAIN) {
    throw new TasteEngineError(
      "INVALID_INPUT",
      `${label} exceeds maximum of ${MAX_CUSTOM_AXES_PER_DOMAIN} axes`,
    );
  }
  const entries: Array<readonly [string, number]> = [];
  const seen = new Set<string>();
  for (const rawKey of keys) {
    const axis = assertAxisName(rawKey);
    if (seen.has(axis)) {
      throw new TasteEngineError("INVALID_AXIS", `duplicate normalized axis "${axis}" in ${label}`);
    }
    seen.add(axis);
    const val = assertFiniteInRange(scores[rawKey], -1, 1, `${label}.${axis}`);
    entries.push([axis, val]);
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return createSafeRecord(entries);
}

export function resolveHyperparameters(
  override?: Partial<ManifoldHyperparameters>,
): ManifoldHyperparameters {
  if (override === undefined) return DEFAULT_MANIFOLD_HYPERPARAMETERS;
  const merged: ManifoldHyperparameters = {
    priorVariance: assertFiniteInRange(
      override.priorVariance ?? DEFAULT_MANIFOLD_HYPERPARAMETERS.priorVariance,
      MIN_AXIS_VARIANCE,
      MAX_AXIS_VARIANCE,
      "hyperparameters.priorVariance",
    ),
    observationVariance: assertFiniteInRange(
      override.observationVariance ?? DEFAULT_MANIFOLD_HYPERPARAMETERS.observationVariance,
      0.01,
      2.0,
      "hyperparameters.observationVariance",
    ),
    forgettingFactor: assertFiniteInRange(
      override.forgettingFactor ?? DEFAULT_MANIFOLD_HYPERPARAMETERS.forgettingFactor,
      0.5,
      1.0,
      "hyperparameters.forgettingFactor",
      true,
    ),
    negativeRepulsionScale: assertFiniteInRange(
      override.negativeRepulsionScale ?? DEFAULT_MANIFOLD_HYPERPARAMETERS.negativeRepulsionScale,
      0,
      1.0,
      "hyperparameters.negativeRepulsionScale",
      true,
    ),
    surpriseVarianceInflation: assertFiniteInRange(
      override.surpriseVarianceInflation ?? DEFAULT_MANIFOLD_HYPERPARAMETERS.surpriseVarianceInflation,
      0,
      1.0,
      "hyperparameters.surpriseVarianceInflation",
    ),
    weightAdaptationRate: assertFiniteInRange(
      override.weightAdaptationRate ?? DEFAULT_MANIFOLD_HYPERPARAMETERS.weightAdaptationRate,
      0,
      0.5,
      "hyperparameters.weightAdaptationRate",
    ),
    autoVetoRejections: (() => {
      const n = override.autoVetoRejections ?? DEFAULT_MANIFOLD_HYPERPARAMETERS.autoVetoRejections;
      if (!Number.isSafeInteger(n) || n < 1 || n > 100) {
        throw new TasteEngineError(
          "INVALID_INPUT",
          "hyperparameters.autoVetoRejections must be an integer in [1, 100]",
        );
      }
      return n;
    })(),
  };
  return Object.freeze(merged);
}

function sanitizeAxisBounds(
  bounds: Readonly<Record<string, AxisBound>> | undefined,
): Readonly<Record<string, AxisBound>> {
  if (bounds === undefined) return createSafeRecord<AxisBound>([]);
  if (typeof bounds !== "object" || bounds === null || Array.isArray(bounds)) {
    throw new TasteEngineError("INVALID_INPUT", "axisBounds must be a plain record");
  }
  const entries: Array<readonly [string, AxisBound]> = [];
  for (const rawKey of Object.keys(bounds)) {
    const axis = assertAxisName(rawKey);
    const rawBound = bounds[rawKey];
    if (typeof rawBound !== "object" || rawBound === null) {
      throw new TasteEngineError("INVALID_INPUT", `axisBounds.${axis} must be an object`);
    }
    const min = rawBound.min === undefined
      ? undefined
      : assertFiniteInRange(rawBound.min, -1, 1, `axisBounds.${axis}.min`);
    const max = rawBound.max === undefined
      ? undefined
      : assertFiniteInRange(rawBound.max, -1, 1, `axisBounds.${axis}.max`);
    if (min === undefined && max === undefined) {
      throw new TasteEngineError("INVALID_INPUT", `axisBounds.${axis} must specify min or max`);
    }
    if (min !== undefined && max !== undefined && min > max) {
      throw new TasteEngineError("INVALID_INPUT", `axisBounds.${axis}.min cannot exceed max`);
    }
    const cleanBound: AxisBound = Object.freeze({
      ...(min === undefined ? {} : { min }),
      ...(max === undefined ? {} : { max }),
    });
    entries.push([axis, cleanBound]);
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return createSafeRecord(entries);
}

function buildSlopSignature(input: SlopSignatureInput, defaultTimestamp: string): SlopSignature {
  if (input.domain !== "global") assertTasteDomain(input.domain);
  const label = assertNonEmptyString(input.label, "slopSignature.label", MAX_LABEL_LENGTH);
  const rawId = input.id !== undefined ? normalizeSlug(input.id) : normalizeSlug(label);
  if (rawId.length === 0 || !isSafeObjectKey(rawId) || !SLUG_ID_PATTERN.test(rawId)) {
    throw new TasteEngineError("INVALID_INPUT", "slopSignature.id must produce a valid slug");
  }
  const severity = assertFiniteInRange(input.severity ?? 0.65, 0, 1, "slopSignature.severity", true);
  const veto = input.veto ?? severity >= 0.95;
  const triggerTags = sanitizeStringList(
    input.triggerTags ?? [rawId],
    "slopSignature.triggerTags",
    MAX_TAGS_PER_ITEM,
    80,
    normalizeTag,
  );
  const axisBounds = sanitizeAxisBounds(input.axisBounds);
  if (triggerTags.length === 0 && Object.keys(axisBounds).length === 0) {
    throw new TasteEngineError(
      "INVALID_INPUT",
      "slopSignature must define at least one triggerTag or axisBound",
    );
  }
  const provenance = sanitizeStringList(
    input.provenance,
    "slopSignature.provenance",
    64,
    MAX_ID_LENGTH,
  );
  const lastTriggeredAt = input.observedAt === undefined
    ? null
    : canonicalTimestamp(input.observedAt, defaultTimestamp);
  return Object.freeze({
    id: rawId,
    label,
    domain: input.domain,
    severity,
    veto,
    triggerTags,
    axisBounds,
    rejectionCount: 0,
    acceptanceCount: 0,
    lastTriggeredAt,
    provenance,
  });
}

function createInitialAxisState(
  axis: string,
  defaultWeight: number,
  priorVariance: number,
  override?: DomainAxisPrior,
): AxisState {
  const mean = override?.mean === undefined
    ? 0
    : assertFiniteInRange(override.mean, -1, 1, `domainPrior.${axis}.mean`);
  const variance = override?.variance === undefined
    ? priorVariance
    : assertFiniteInRange(override.variance, MIN_AXIS_VARIANCE, MAX_AXIS_VARIANCE, `domainPrior.${axis}.variance`);
  const weight = override?.weight === undefined
    ? defaultWeight
    : assertFiniteInRange(override.weight, MIN_AXIS_WEIGHT, MAX_AXIS_WEIGHT, `domainPrior.${axis}.weight`);
  return Object.freeze({
    axis,
    mean,
    variance,
    precision: round6(1 / variance),
    weight,
    observations: 0,
    updatedAt: null,
  });
}

function createInitialDomainState(
  domain: TasteDomain,
  hyper: ManifoldHyperparameters,
  priorOverrides?: Readonly<Partial<Record<string, DomainAxisPrior>>>,
): DomainManifoldState {
  const defaults = DEFAULT_DOMAIN_AXIS_WEIGHTS[domain];
  const entries: Array<readonly [string, AxisState]> = [];
  const seen = new Set<string>();

  for (const axis of CORE_TASTE_AXES) {
    seen.add(axis);
    const override = priorOverrides !== undefined && Object.hasOwn(priorOverrides, axis)
      ? priorOverrides[axis]
      : undefined;
    entries.push([axis, createInitialAxisState(axis, defaults[axis], hyper.priorVariance, override)]);
  }

  if (priorOverrides !== undefined) {
    for (const rawKey of Object.keys(priorOverrides)) {
      const axis = assertAxisName(rawKey);
      if (seen.has(axis)) continue;
      if (entries.length >= MAX_CUSTOM_AXES_PER_DOMAIN) {
        throw new TasteEngineError(
          "INVALID_INPUT",
          `domain "${domain}" exceeds maximum of ${MAX_CUSTOM_AXES_PER_DOMAIN} axes`,
        );
      }
      seen.add(axis);
      entries.push([axis, createInitialAxisState(axis, 1.0, hyper.priorVariance, priorOverrides[rawKey])]);
    }
  }

  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return Object.freeze({
    domain,
    axes: createSafeRecord(entries),
    slopSignatures: createSafeRecord<SlopSignature>([]),
    verdicts: Object.freeze([]),
    conflicts: Object.freeze([]),
    updatedAt: null,
  });
}

export function createTasteManifold(options: CreateTasteManifoldOptions = {}): TasteManifold {
  const now = canonicalTimestamp(options.now);
  const hyperparameters = resolveHyperparameters(options.hyperparameters);

  const domainEntries: Array<readonly [TasteDomain, DomainManifoldState]> = [];
  for (const domain of TASTE_DOMAINS) {
    const prior = options.domainPriors !== undefined && Object.hasOwn(options.domainPriors, domain)
      ? options.domainPriors[domain]
      : undefined;
    domainEntries.push([domain, createInitialDomainState(domain, hyperparameters, prior)]);
  }

  let manifold: TasteManifold = Object.freeze({
    schema: TASTE_MANIFOLD_SCHEMA,
    canonApprovalQueue: false,
    hyperparameters,
    domains: createSafeRecord(domainEntries) as Readonly<Record<TasteDomain, DomainManifoldState>>,
    globalSlopSignatures: createSafeRecord<SlopSignature>([]),
    verdictIndex: createSafeRecord<{ readonly domain: TasteDomain; readonly payloadHash: string }>([]),
    createdAt: now,
    updatedAt: now,
  });

  if (options.globalSlopSignatures !== undefined) {
    for (const sig of options.globalSlopSignatures) {
      manifold = registerSlopSignature(manifold, { ...sig, domain: "global" });
    }
  }
  if (options.domainSlopSignatures !== undefined) {
    for (const sig of options.domainSlopSignatures) {
      manifold = registerSlopSignature(manifold, sig);
    }
  }
  return manifold;
}

function mergeSlopSignature(existing: SlopSignature, incoming: SlopSignature): SlopSignature {
  const tags = Array.from(new Set([...existing.triggerTags, ...incoming.triggerTags])).slice(0, MAX_TAGS_PER_ITEM);
  const prov = Array.from(new Set([...existing.provenance, ...incoming.provenance])).slice(0, 64);
  const mergedBoundsEntries: Array<readonly [string, AxisBound]> = [];
  const boundKeys = new Set([...Object.keys(existing.axisBounds), ...Object.keys(incoming.axisBounds)]);
  for (const key of Array.from(boundKeys).sort()) {
    const b = incoming.axisBounds[key] ?? existing.axisBounds[key];
    if (b !== undefined) mergedBoundsEntries.push([key, b]);
  }
  return Object.freeze({
    id: existing.id,
    label: incoming.label,
    domain: existing.domain,
    severity: round6(Math.max(existing.severity, incoming.severity)),
    veto: existing.veto || incoming.veto,
    triggerTags: Object.freeze(tags),
    axisBounds: createSafeRecord(mergedBoundsEntries),
    rejectionCount: existing.rejectionCount,
    acceptanceCount: existing.acceptanceCount,
    lastTriggeredAt: incoming.lastTriggeredAt ?? existing.lastTriggeredAt,
    provenance: Object.freeze(prov),
  });
}

export function registerSlopSignature(
  manifold: TasteManifold,
  input: SlopSignatureInput,
): TasteManifold {
  const sig = buildSlopSignature(input, manifold.updatedAt);

  if (sig.domain === "global") {
    const existing = manifold.globalSlopSignatures[sig.id];
    const currentKeys = Object.keys(manifold.globalSlopSignatures);
    if (existing === undefined && currentKeys.length >= MAX_SLOP_SIGNATURES_PER_SCOPE) {
      throw new TasteEngineError("INVALID_INPUT", "global slop signature registry limit exceeded");
    }
    const nextSig = existing === undefined ? sig : mergeSlopSignature(existing, sig);
    const entries: Array<readonly [string, SlopSignature]> = [];
    for (const key of currentKeys) {
      if (key === sig.id) continue;
      const item = manifold.globalSlopSignatures[key];
      if (item !== undefined) entries.push([key, item]);
    }
    entries.push([sig.id, nextSig]);
    entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return Object.freeze({
      ...manifold,
      globalSlopSignatures: createSafeRecord(entries),
      updatedAt: sig.lastTriggeredAt ?? manifold.updatedAt,
    });
  }

  const domainState = manifold.domains[sig.domain];
  const existing = domainState.slopSignatures[sig.id];
  const currentKeys = Object.keys(domainState.slopSignatures);
  if (existing === undefined && currentKeys.length >= MAX_SLOP_SIGNATURES_PER_SCOPE) {
    throw new TasteEngineError("INVALID_INPUT", `domain "${sig.domain}" slop signature limit exceeded`);
  }
  const nextSig = existing === undefined ? sig : mergeSlopSignature(existing, sig);
  const sigEntries: Array<readonly [string, SlopSignature]> = [];
  for (const key of currentKeys) {
    if (key === sig.id) continue;
    const item = domainState.slopSignatures[key];
    if (item !== undefined) sigEntries.push([key, item]);
  }
  sigEntries.push([sig.id, nextSig]);
  sigEntries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const nextDomainState: DomainManifoldState = Object.freeze({
    ...domainState,
    slopSignatures: createSafeRecord(sigEntries),
    updatedAt: sig.lastTriggeredAt ?? domainState.updatedAt,
  });

  return replaceDomainState(manifold, nextDomainState, sig.lastTriggeredAt ?? manifold.updatedAt);
}

function replaceDomainState(
  manifold: TasteManifold,
  nextDomainState: DomainManifoldState,
  updatedAt: string,
  nextVerdictIndex?: Readonly<Record<string, { readonly domain: TasteDomain; readonly payloadHash: string }>>,
): TasteManifold {
  const entries: Array<readonly [TasteDomain, DomainManifoldState]> = [];
  for (const domain of TASTE_DOMAINS) {
    entries.push([domain, domain === nextDomainState.domain ? nextDomainState : manifold.domains[domain]]);
  }
  return Object.freeze({
    ...manifold,
    domains: createSafeRecord(entries) as Readonly<Record<TasteDomain, DomainManifoldState>>,
    verdictIndex: nextVerdictIndex ?? manifold.verdictIndex,
    updatedAt,
  });
}

function computeVerdictPayloadHash(verdict: Omit<RecordedTasteVerdict, "id" | "payloadHash">): string {
  return sha256Hex(`kizuki.taste-verdict/v1\0${canonicalJson(verdict)}`);
}

function updateAxisBayesianEma(
  current: AxisState,
  observedValue: number,
  stance: TasteVerdictStance,
  strength: number,
  independence: VerdictIndependence,
  isHighlighted: boolean,
  observedAt: string,
  hyper: ManifoldHyperparameters,
): { readonly next: AxisState; readonly delta: AxisUpdateDelta } {
  const rawSignal = STANCE_SIGNAL[stance];
  const reliability = INDEPENDENCE_WEIGHT[independence];
  const highlightBoost = isHighlighted ? 1.35 : 1.0;

  if (rawSignal === 0) {
    // Mixed verdict: mean holds steady, slight variance increase on aligned axes to reflect nuance.
    const closeness = 1 - Math.abs(observedValue - current.mean) / 2;
    const nextVariance = round6(
      clamp(current.variance + 0.04 * strength * closeness, MIN_AXIS_VARIANCE, MAX_AXIS_VARIANCE),
    );
    const nextPrecision = round6(clamp(1 / nextVariance, MIN_PRECISION, MAX_PRECISION));
    const next: AxisState = Object.freeze({
      ...current,
      variance: nextVariance,
      precision: nextPrecision,
      observations: current.observations + 1,
      updatedAt: observedAt,
    });
    return {
      next,
      delta: Object.freeze({
        axis: current.axis,
        previousMean: current.mean,
        nextMean: next.mean,
        previousVariance: current.variance,
        nextVariance: next.variance,
        previousWeight: current.weight,
        nextWeight: next.weight,
        gain: 0,
        surprise: round6(Math.abs(observedValue - current.mean)),
      }),
    };
  }

  const isPositive = rawSignal > 0;
  const signalMag = Math.abs(rawSignal) * strength * reliability * highlightBoost;

  // Exponential forgetting on prior precision keeps the manifold adaptive over long horizons.
  const decayedPriorPrecision = clamp(
    current.precision * hyper.forgettingFactor,
    MIN_PRECISION,
    MAX_PRECISION,
  );

  // Target coordinate & observation precision:
  // - Positive verdict pulls directly toward observedValue.
  // - Negative verdict repels away from observedValue toward -observedValue, scaled by |observedValue|
  //   so neutral (0) axes on a rejected item never falsely drag existing preferences to zero.
  const target = isPositive ? observedValue : clamp(-observedValue, -1, 1);
  const obsInformativeness = isPositive
    ? signalMag
    : signalMag * Math.abs(observedValue) * hyper.negativeRepulsionScale;

  if (obsInformativeness <= 1e-9) {
    const next: AxisState = Object.freeze({
      ...current,
      observations: current.observations + 1,
      updatedAt: observedAt,
    });
    return {
      next,
      delta: Object.freeze({
        axis: current.axis,
        previousMean: current.mean,
        nextMean: next.mean,
        previousVariance: current.variance,
        nextVariance: next.variance,
        previousWeight: current.weight,
        nextWeight: next.weight,
        gain: 0,
        surprise: 0,
      }),
    };
  }

  const obsPrecision = obsInformativeness / hyper.observationVariance;
  const posteriorPrecision = clamp(decayedPriorPrecision + obsPrecision, MIN_PRECISION, MAX_PRECISION);
  const gain = obsPrecision / posteriorPrecision;

  const innovation = target - current.mean;
  const surprise = Math.abs(innovation);
  const nextMean = round6(clamp(current.mean + gain * innovation, -1, 1));

  // Bayesian variance contraction balanced by surprise-gated inflation on unexpected reversals.
  const basePosteriorVariance = 1 / posteriorPrecision;
  const surpriseInflation =
    current.observations > 0 ? hyper.surpriseVarianceInflation * gain * surprise * surprise : 0;
  const nextVariance = round6(
    clamp(basePosteriorVariance + surpriseInflation, MIN_AXIS_VARIANCE, MAX_AXIS_VARIANCE),
  );
  const calibratedPrecision = round6(clamp(1 / nextVariance, MIN_PRECISION, MAX_PRECISION));

  // Adaptive axis salience weight: strong polar observations and highlighted axes increase salience.
  let nextWeight = current.weight;
  if (Math.abs(observedValue) >= 0.35 || isHighlighted) {
    const polarFactor = Math.max(Math.abs(observedValue), isHighlighted ? 0.8 : 0);
    const consistency = surprise <= 0.75 ? 1 : -0.35;
    const weightDelta =
      hyper.weightAdaptationRate * Math.abs(rawSignal) * strength * polarFactor * consistency * highlightBoost;
    nextWeight = round6(clamp(current.weight + weightDelta, MIN_AXIS_WEIGHT, MAX_AXIS_WEIGHT));
  }

  const next: AxisState = Object.freeze({
    axis: current.axis,
    mean: nextMean,
    variance: nextVariance,
    precision: calibratedPrecision,
    weight: nextWeight,
    observations: current.observations + 1,
    updatedAt: observedAt,
  });

  return {
    next,
    delta: Object.freeze({
      axis: current.axis,
      previousMean: current.mean,
      nextMean,
      previousVariance: current.variance,
      nextVariance,
      previousWeight: current.weight,
      nextWeight,
      gain: round6(gain),
      surprise: round6(surprise),
    }),
  };
}

function updateConflicts(
  verdicts: readonly RecordedTasteVerdict[],
): readonly TasteConflict[] {
  const byCandidate = new Map<
    string,
    { label: string; pos: string[]; neg: string[]; lastObservedAt: string }
  >();

  for (const v of verdicts) {
    const entry = byCandidate.get(v.candidateId) ?? {
      label: v.label,
      pos: [],
      neg: [],
      lastObservedAt: v.observedAt,
    };
    entry.label = v.label;
    if (v.observedAt > entry.lastObservedAt) entry.lastObservedAt = v.observedAt;
    if (v.stance === "love" || v.stance === "like") entry.pos.push(v.id);
    if (v.stance === "dislike" || v.stance === "reject") entry.neg.push(v.id);
    byCandidate.set(v.candidateId, entry);
  }

  const conflicts: TasteConflict[] = [];
  for (const [candidateId, data] of byCandidate) {
    if (data.pos.length > 0 && data.neg.length > 0) {
      conflicts.push(
        Object.freeze({
          candidateId,
          label: data.label,
          positiveVerdictIds: Object.freeze([...data.pos]),
          negativeVerdictIds: Object.freeze([...data.neg]),
          lastObservedAt: data.lastObservedAt,
        }),
      );
    }
  }
  conflicts.sort((a, b) => (a.candidateId < b.candidateId ? -1 : a.candidateId > b.candidateId ? 1 : 0));
  return Object.freeze(conflicts);
}

/**
 * Online Bayesian / Precision-weighted EMA update from a single taste verdict.
 * Strictly domain-isolated, immutable, and idempotent on identical verdict IDs.
 */
export function recordTasteVerdict(
  manifold: TasteManifold,
  input: TasteVerdictInput,
): TasteVerdictUpdateResult {
  const domain = assertTasteDomain(input.domain);
  const stance = assertTasteVerdictStance(input.stance);
  const candidateId = assertIdentifier(input.candidateId, "verdict.candidateId");
  const label = assertNonEmptyString(input.label, "verdict.label", MAX_LABEL_LENGTH);
  const strength = assertFiniteInRange(input.strength ?? 1.0, 0, 1, "verdict.strength", true);
  const axisScores = sanitizeAxisScores(input.axisScores, "verdict.axisScores", false);
  const tags = sanitizeStringList(input.tags, "verdict.tags", MAX_TAGS_PER_ITEM, 80, normalizeTag);
  const antiPatterns = sanitizeStringList(
    input.antiPatterns,
    "verdict.antiPatterns",
    MAX_ANTIPATTERNS_PER_VERDICT,
    MAX_LABEL_LENGTH,
  );
  const highlightedAxes = sanitizeStringList(
    input.highlightedAxes,
    "verdict.highlightedAxes",
    MAX_CUSTOM_AXES_PER_DOMAIN,
    64,
    (s) => assertAxisName(s),
  );
  const reasons = sanitizeStringList(
    input.reasons,
    "verdict.reasons",
    MAX_REASONS_PER_VERDICT,
    MAX_TEXT_LENGTH,
  );
  const styleId = input.styleId === undefined ? null : normalizeSlug(input.styleId);
  if (input.styleId !== undefined && (styleId === null || styleId.length === 0)) {
    throw new TasteEngineError("INVALID_INPUT", "verdict.styleId must produce a valid slug");
  }
  const predictionId = input.predictionId === undefined
    ? null
    : assertIdentifier(input.predictionId, "verdict.predictionId");
  const provenanceRef = input.provenanceRef === undefined
    ? null
    : assertNonEmptyString(input.provenanceRef, "verdict.provenanceRef", MAX_ID_LENGTH);
  const observedAt = canonicalTimestamp(input.observedAt);
  const independence: VerdictIndependence = input.independence ?? "independent";
  if (independence !== "independent" && independence !== "dependent" && independence !== "unknown") {
    throw new TasteEngineError("INVALID_INPUT", "verdict.independence must be independent, dependent, or unknown");
  }

  const verdictId = input.id === undefined ? ulid() : assertIdentifier(input.id, "verdict.id");

  const corePayload = {
    domain,
    candidateId,
    label,
    stance,
    strength,
    axisScores,
    tags,
    antiPatterns,
    highlightedAxes,
    reasons,
    styleId,
    predictionId,
    provenanceRef,
    observedAt,
    independence,
  };
  const payloadHash = computeVerdictPayloadHash(corePayload);

  // Idempotency and conflict check on verdict ID.
  const existingIndex = manifold.verdictIndex[verdictId];
  if (existingIndex !== undefined) {
    if (existingIndex.payloadHash === payloadHash && existingIndex.domain === domain) {
      const existingVerdict = manifold.domains[domain].verdicts.find((v) => v.id === verdictId);
      if (existingVerdict !== undefined) {
        return Object.freeze({
          manifold,
          verdict: existingVerdict,
          duplicate: true,
          axisDeltas: Object.freeze([]),
          surprise: 0,
          slopUpdates: Object.freeze([]),
          conflictDetected: false,
        });
      }
    }
    throw new TasteEngineError(
      "VERDICT_ID_CONFLICT",
      `verdict id "${verdictId}" already exists with a different payload`,
    );
  }

  const recorded: RecordedTasteVerdict = Object.freeze({
    id: verdictId,
    payloadHash,
    ...corePayload,
  });

  const domainState = manifold.domains[domain];
  const hyper = manifold.hyperparameters;
  const highlightedSet = new Set(highlightedAxes);

  // Build effective axis inputs: explicit axisScores, plus implicit slop_aversion reinforcement
  // if antiPatterns were cited on a reject/dislike verdict and slop_aversion wasn't explicitly set.
  const effectiveAxisEntries: Array<readonly [string, number]> = Object.entries(axisScores);
  if (
    antiPatterns.length > 0 &&
    (stance === "reject" || stance === "dislike") &&
    !Object.hasOwn(axisScores, "slop_aversion")
  ) {
    // Rejecting explicit slop indicates strong anti-slop preference (+0.85 to +1.0):
    // we apply a direct positive reinforcement on slop_aversion below.
    effectiveAxisEntries.push(["__implicit_slop_aversion__", Math.min(1.0, 0.75 + 0.1 * antiPatterns.length)]);
  }

  const nextAxesMap = new Map<string, AxisState>();
  for (const key of Object.keys(domainState.axes)) {
    const state = domainState.axes[key];
    if (state !== undefined) nextAxesMap.set(key, state);
  }

  const deltas: AxisUpdateDelta[] = [];
  let weightedSurpriseSum = 0;
  let surpriseWeightSum = 0;

  for (const [rawAxis, rawValue] of effectiveAxisEntries) {
    if (rawAxis === "__implicit_slop_aversion__") {
      const current = nextAxesMap.get("slop_aversion")
        ?? createInitialAxisState("slop_aversion", 1.15, hyper.priorVariance);
      const { next, delta } = updateAxisBayesianEma(
        current,
        rawValue,
        "love", // reinforces positive slop_aversion coordinate
        strength * 0.65,
        independence,
        true,
        observedAt,
        hyper,
      );
      nextAxesMap.set("slop_aversion", next);
      deltas.push(delta);
      continue;
    }

    let current = nextAxesMap.get(rawAxis);
    if (current === undefined) {
      if (nextAxesMap.size >= MAX_CUSTOM_AXES_PER_DOMAIN) {
        throw new TasteEngineError(
          "INVALID_AXIS",
          `domain "${domain}" exceeds maximum of ${MAX_CUSTOM_AXES_PER_DOMAIN} axes`,
        );
      }
      current = createInitialAxisState(rawAxis, 1.0, hyper.priorVariance);
    }
    const { next, delta } = updateAxisBayesianEma(
      current,
      rawValue,
      stance,
      strength,
      independence,
      highlightedSet.has(rawAxis),
      observedAt,
      hyper,
    );
    nextAxesMap.set(rawAxis, next);
    deltas.push(delta);
    weightedSurpriseSum += delta.surprise * current.weight;
    surpriseWeightSum += current.weight;
  }

  // Online anti-pattern / slop signature learning & updating.
  const nextSlopMap = new Map<string, SlopSignature>();
  for (const key of Object.keys(domainState.slopSignatures)) {
    const sig = domainState.slopSignatures[key];
    if (sig !== undefined) nextSlopMap.set(key, sig);
  }

  const slopUpdates: SlopUpdateReceipt[] = [];
  for (const rawAnti of antiPatterns) {
    const slug = normalizeSlug(rawAnti);
    if (slug.length === 0 || !isSafeObjectKey(slug)) continue;
    const existing = nextSlopMap.get(slug);
    const isNegative = stance === "reject" || stance === "dislike";
    const isPositive = stance === "love" || stance === "like";

    if (isNegative) {
      if (existing === undefined) {
        if (nextSlopMap.size >= MAX_SLOP_SIGNATURES_PER_SCOPE) continue;
        const baseSeverity = round6(stance === "reject" ? clamp(0.65 + 0.15 * strength, 0.1, 0.92) : 0.45);
        const created: SlopSignature = Object.freeze({
          id: slug,
          label: rawAnti,
          domain,
          severity: baseSeverity,
          veto: hyper.autoVetoRejections <= 1 && stance === "reject",
          triggerTags: Object.freeze([normalizeTag(slug)].filter((t) => t.length > 0)),
          axisBounds: createSafeRecord<AxisBound>([]),
          rejectionCount: 1,
          acceptanceCount: 0,
          lastTriggeredAt: observedAt,
          provenance: Object.freeze([verdictId]),
        });
        nextSlopMap.set(slug, created);
        slopUpdates.push(
          Object.freeze({
            id: slug,
            domain,
            action: "registered",
            previousSeverity: null,
            nextSeverity: created.severity,
            veto: created.veto,
          }),
        );
      } else {
        const nextRejections = existing.rejectionCount + 1;
        const bump = (stance === "reject" ? 0.16 : 0.08) * strength;
        const nextSeverity = round6(clamp(existing.severity + (1 - existing.severity) * bump, 0.05, 1.0));
        const nextVeto =
          existing.veto || (nextRejections >= hyper.autoVetoRejections && nextSeverity >= 0.78);
        const nextProv = Array.from(new Set([...existing.provenance, verdictId])).slice(-64);
        const updated: SlopSignature = Object.freeze({
          ...existing,
          severity: nextSeverity,
          veto: nextVeto,
          rejectionCount: nextRejections,
          lastTriggeredAt: observedAt,
          provenance: Object.freeze(nextProv),
        });
        nextSlopMap.set(slug, updated);
        slopUpdates.push(
          Object.freeze({
            id: slug,
            domain,
            action: "escalated",
            previousSeverity: existing.severity,
            nextSeverity,
            veto: nextVeto,
          }),
        );
      }
    } else if (isPositive && existing !== undefined) {
      // User liked/loved an item despite this tag -> gently soften non-veto severity.
      const softenFactor = stance === "love" ? 0.78 : 0.88;
      const nextSeverity = round6(clamp(existing.severity * softenFactor, 0.1, 1.0));
      const nextVeto = existing.veto && stance !== "love";
      const updated: SlopSignature = Object.freeze({
        ...existing,
        severity: nextSeverity,
        veto: nextVeto,
        acceptanceCount: existing.acceptanceCount + 1,
        lastTriggeredAt: observedAt,
        provenance: Object.freeze(Array.from(new Set([...existing.provenance, verdictId])).slice(-64)),
      });
      nextSlopMap.set(slug, updated);
      slopUpdates.push(
        Object.freeze({
          id: slug,
          domain,
          action: "softened",
          previousSeverity: existing.severity,
          nextSeverity,
          veto: nextVeto,
        }),
      );
    }
  }

  const nextVerdicts = Object.freeze([...domainState.verdicts, recorded]);
  const nextConflicts = updateConflicts(nextVerdicts);
  const conflictDetected = nextConflicts.some((c) => c.candidateId === candidateId) &&
    !domainState.conflicts.some(
      (c) =>
        c.candidateId === candidateId &&
        c.positiveVerdictIds.length ===
          nextConflicts.find((n) => n.candidateId === candidateId)?.positiveVerdictIds.length &&
        c.negativeVerdictIds.length ===
          nextConflicts.find((n) => n.candidateId === candidateId)?.negativeVerdictIds.length,
    );

  const sortedAxes = Array.from(nextAxesMap.entries()).sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
  );
  const sortedSlop = Array.from(nextSlopMap.entries()).sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
  );

  const nextDomainState: DomainManifoldState = Object.freeze({
    domain,
    axes: createSafeRecord(sortedAxes),
    slopSignatures: createSafeRecord(sortedSlop),
    verdicts: nextVerdicts,
    conflicts: nextConflicts,
    updatedAt: observedAt,
  });

  const indexEntries: Array<readonly [string, { readonly domain: TasteDomain; readonly payloadHash: string }]> = [];
  for (const key of Object.keys(manifold.verdictIndex)) {
    const item = manifold.verdictIndex[key];
    if (item !== undefined) indexEntries.push([key, item]);
  }
  indexEntries.push([verdictId, Object.freeze({ domain, payloadHash })]);
  indexEntries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const nextManifold = replaceDomainState(
    manifold,
    nextDomainState,
    observedAt > manifold.updatedAt ? observedAt : manifold.updatedAt,
    createSafeRecord(indexEntries),
  );

  const surprise = surpriseWeightSum > 0 ? round6(weightedSurpriseSum / surpriseWeightSum) : 0;
  return Object.freeze({
    manifold: nextManifold,
    verdict: recorded,
    duplicate: false,
    axisDeltas: Object.freeze(deltas),
    surprise,
    slopUpdates: Object.freeze(slopUpdates),
    conflictDetected,
  });
}

export function getDomainTasteVector(
  manifold: TasteManifold,
  domain: TasteDomain,
): Readonly<Record<string, number>> {
  const validDomain = assertTasteDomain(domain);
  const state = manifold.domains[validDomain];
  const entries: Array<readonly [string, number]> = [];
  for (const axis of Object.keys(state.axes).sort()) {
    const axisState = state.axes[axis];
    if (axisState !== undefined) entries.push([axis, axisState.mean]);
  }
  return createSafeRecord(entries);
}

export function getDomainSlopSignatures(
  manifold: TasteManifold,
  domain: TasteDomain,
  includeGlobal = true,
): readonly SlopSignature[] {
  const validDomain = assertTasteDomain(domain);
  const combined = new Map<string, SlopSignature>();
  if (includeGlobal) {
    for (const key of Object.keys(manifold.globalSlopSignatures)) {
      const sig = manifold.globalSlopSignatures[key];
      if (sig !== undefined) combined.set(key, sig);
    }
  }
  const domainSigs = manifold.domains[validDomain].slopSignatures;
  for (const key of Object.keys(domainSigs)) {
    const sig = domainSigs[key];
    if (sig !== undefined) combined.set(key, sig);
  }
  return Object.freeze(
    Array.from(combined.values()).sort((a, b) => b.severity - a.severity || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  );
}

export interface DomainManifoldSummary {
  readonly domain: TasteDomain;
  readonly verdictCount: number;
  readonly conflictCount: number;
  readonly slopSignatureCount: number;
  readonly meanUncertainty: number;
  readonly strongestAxes: readonly { readonly axis: string; readonly mean: number; readonly weight: number }[];
  readonly updatedAt: string | null;
}

export function summarizeDomainManifold(
  manifold: TasteManifold,
  domain: TasteDomain,
): DomainManifoldSummary {
  const validDomain = assertTasteDomain(domain);
  const state = manifold.domains[validDomain];
  const axes = Object.values(state.axes);
  const meanUncertainty = axes.length === 0
    ? 1
    : round6(axes.reduce((sum, a) => sum + Math.sqrt(a.variance), 0) / axes.length);
  const strongestAxes = [...axes]
    .sort((a, b) => Math.abs(b.mean) * b.weight - Math.abs(a.mean) * a.weight || (a.axis < b.axis ? -1 : 1))
    .slice(0, 5)
    .map((a) => Object.freeze({ axis: a.axis, mean: a.mean, weight: a.weight }));

  return Object.freeze({
    domain: validDomain,
    verdictCount: state.verdicts.length,
    conflictCount: state.conflicts.length,
    slopSignatureCount: Object.keys(state.slopSignatures).length,
    meanUncertainty,
    strongestAxes: Object.freeze(strongestAxes),
    updatedAt: state.updatedAt,
  });
}

/**
 * Weighted cosine similarity between two aesthetic vectors over their shared axes.
 * Returns 0 when either vector has zero weighted norm (e.g. cold-start neutral prior).
 */
export function weightedCosineSimilarity(
  vectorA: Readonly<Record<string, number>>,
  vectorB: Readonly<Record<string, number>>,
  weights?: Readonly<Record<string, number>>,
): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;

  const axisSet = new Set<string>([...Object.keys(vectorA), ...Object.keys(vectorB)]);
  for (const axis of axisSet) {
    if (!isSafeObjectKey(axis)) continue;
    const a = Object.hasOwn(vectorA, axis) ? vectorA[axis] : undefined;
    const b = Object.hasOwn(vectorB, axis) ? vectorB[axis] : undefined;
    if (a === undefined || b === undefined) continue;
    const w = weights !== undefined && Object.hasOwn(weights, axis) ? (weights[axis] ?? 1) : 1;
    if (w <= 0) continue;
    dot += w * a * b;
    normA += w * a * a;
    normB += w * b * b;
  }

  if (normA <= 1e-12 || normB <= 1e-12) return 0;
  return round6(clamp(dot / (Math.sqrt(normA) * Math.sqrt(normB)), -1, 1));
}

/**
 * Weighted normalized L2 distance in [0, 1] between two aesthetic vectors in [-1, 1]^d.
 */
export function weightedAxisDistance(
  vectorA: Readonly<Record<string, number>>,
  vectorB: Readonly<Record<string, number>>,
  weights?: Readonly<Record<string, number>>,
): number {
  let sqDiffSum = 0;
  let weightSum = 0;

  const axisSet = new Set<string>([...Object.keys(vectorA), ...Object.keys(vectorB)]);
  for (const axis of axisSet) {
    if (!isSafeObjectKey(axis)) continue;
    const a = Object.hasOwn(vectorA, axis) ? vectorA[axis] : undefined;
    const b = Object.hasOwn(vectorB, axis) ? vectorB[axis] : undefined;
    if (a === undefined || b === undefined) continue;
    const w = weights !== undefined && Object.hasOwn(weights, axis) ? (weights[axis] ?? 1) : 1;
    if (w <= 0) continue;
    // Max difference per axis in [-1, 1] is 2, so divide by 2 to normalize to [0, 1].
    const diff = (a - b) / 2;
    sqDiffSum += w * diff * diff;
    weightSum += w;
  }

  if (weightSum <= 1e-12) return 0.5;
  return round6(clamp(Math.sqrt(sqDiffSum / weightSum), 0, 1));
}
