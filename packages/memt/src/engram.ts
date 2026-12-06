import { clampUnit } from "./db";

/**
 * Pure, deterministic engram dynamics on two timescales:
 * accessibility (fast recency signal for ranking) and strength (slow retention for lifecycle).
 */
export interface EngramParams {
  readonly initialStrength: number;
  readonly initialStability: number;
  readonly initialAccessibility: number;
  readonly decayRate: number;
  readonly accessibilityDecayRate: number;
  readonly stabilityProtection: number;
  readonly linkShieldMax: number;
  readonly linkShieldBase: number;
  readonly linkShieldSlope: number;
  readonly graceLivedHours: number;
  readonly graceAccessibility: number;
  readonly useStrengthGain: number;
  readonly useAccessibility: number;
  readonly interference: number;
  readonly stabilityGainBase: number;
  readonly stabilityGainLogSlope: number;
  readonly stabilityGainCap: number;
  readonly spacingLivedHours: number;
  readonly stabilityCap: number;
  readonly fadingBelow: number;
  readonly dormantBelow: number;
  readonly newLinkWeight: number;
  readonly linkReinforcement: number;
  readonly coActivationLimit: number;
  readonly tieMargin: number;
  readonly tieBoostMax: number;
  readonly useCountScale: number;
  readonly confidenceFloor: number;
  readonly verifiedWeight: number;
  readonly observedWeight: number;
  readonly failedWeight: number;
  readonly supersededWeight: number;
  readonly spreadHopDecay: number;
  readonly spreadSupportsWeight: number;
  readonly spreadDistilledWeight: number;
  readonly spreadCoActivatedWeight: number;
  readonly spreadContradictsWeight: number;
  readonly spreadMinActivation: number;
}

/** Single source of truth: `[default, min, max, minExcluded?]`. */
const PARAM_SPEC: Readonly<Record<keyof EngramParams, readonly [number, number, number, true?]>> = {
  initialStrength: [0.5, 0, 1],
  initialStability: [0.125, 0, 1],
  initialAccessibility: [0.5, 0, 1],
  decayRate: [0.006, 0, Infinity],
  accessibilityDecayRate: [0.125743, 0, Infinity],
  stabilityProtection: [3.125, 0, Infinity],
  linkShieldMax: [0.275, 0, 1],
  linkShieldBase: [0.0125, 0, Infinity],
  linkShieldSlope: [0, 0, Infinity],
  graceLivedHours: [30, 0, Infinity],
  graceAccessibility: [0.2, 0, 1],
  useStrengthGain: [0.105737, 0, 1],
  useAccessibility: [0.8, 0, 1, true],
  interference: [0.475, 0, 1],
  stabilityGainBase: [0.00948683, 0, Infinity],
  stabilityGainLogSlope: [1.75, 0, Infinity],
  stabilityGainCap: [0.1, 0, 1, true],
  spacingLivedHours: [3.72242, 0, Infinity, true],
  stabilityCap: [0.9, 0, 1, true],
  fadingBelow: [0.15, 0, 1],
  dormantBelow: [0.05, 0, 1],
  newLinkWeight: [0.775, 0, 1, true],
  linkReinforcement: [0.175, 0, 1],
  coActivationLimit: [15, 0, 100],
  tieMargin: [0.15, 0, 1, true],
  tieBoostMax: [1, 0, 1],
  useCountScale: [0.5, 0, Infinity, true],
  confidenceFloor: [0.5, 0, 1],
  verifiedWeight: [1.2, 0, Infinity],
  observedWeight: [1.0, 0, Infinity],
  failedWeight: [0.4, 0, Infinity],
  supersededWeight: [0.2, 0, Infinity],
  spreadHopDecay: [1, 0, 1],
  spreadSupportsWeight: [1.0, 0, 1],
  spreadDistilledWeight: [0.9, 0, 1],
  spreadCoActivatedWeight: [0.975, 0, 1],
  spreadContradictsWeight: [0.5, 0, 1],
  spreadMinActivation: [0.5, 0, 1],
};

export const DEFAULT_ENGRAM_PARAMS: EngramParams = Object.freeze(
  Object.fromEntries(Object.entries(PARAM_SPEC).map(([k, [def]]) => [k, def])),
) as unknown as EngramParams;

export function resolveEngramParams(
  override?: Partial<EngramParams>,
  base: EngramParams = DEFAULT_ENGRAM_PARAMS,
): EngramParams {
  if (override === undefined) return base;
  const merged: Record<string, number> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (!Object.prototype.hasOwnProperty.call(PARAM_SPEC, key)) {
      throw new RangeError(`unknown engram param: ${key}`);
    }
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new RangeError(`engram param ${key} must be a finite number`);
    }
    const [, min, max, minExcluded] = PARAM_SPEC[key as keyof EngramParams];
    if (value > max || (minExcluded === true ? value <= min : value < min)) {
      throw new RangeError(`engram param ${key} must be in ${minExcluded === true ? "(" : "["}${min}, ${max}]`);
    }
    merged[key] = value;
  }
  if (!Number.isInteger(merged["coActivationLimit"])) {
    throw new RangeError("engram param coActivationLimit must be an integer");
  }
  if (!(merged["dormantBelow"]! <= merged["fadingBelow"]!)) {
    throw new RangeError("engram params need dormantBelow <= fadingBelow");
  }
  return Object.freeze(merged) as unknown as EngramParams;
}

const MS_PER_HOUR = 3_600_000;

export function hourEpoch(ms: number): number {
  return Math.floor(ms / MS_PER_HOUR);
}

export interface LivedClock {
  readonly hours: readonly number[];
}

/** Not frozen: JavaScriptCore indexes frozen arrays slower on the search hot path. */
export function createLivedClock(hours: Iterable<number>): LivedClock {
  const unique = new Set<number>();
  for (const hour of hours) if (Number.isSafeInteger(hour)) unique.add(hour);
  return { hours: [...unique].sort((a, b) => a - b) };
}

export function livedHoursAt(clock: LivedClock, ms: number): number {
  if (!Number.isFinite(ms)) return 0;
  const hour = hourEpoch(ms);
  const { hours } = clock;
  let lo = 0;
  let hi = hours.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (hours[mid]! < hour) lo = mid + 1;
    else hi = mid;
  }
  return lo + (hours[lo] === hour ? (ms - hour * MS_PER_HOUR) / MS_PER_HOUR : 0);
}

export function livedHoursBetween(clock: LivedClock, fromMs: number, toMs: number): number {
  return Math.max(0, livedHoursAt(clock, toMs) - livedHoursAt(clock, fromMs));
}

export interface TraceState {
  readonly strength: number;
  readonly stability: number;
  readonly accessibility: number;
  readonly asOfLivedHours: number;
  readonly useCount: number;
  readonly spacedUses: number;
  readonly lastUsedAt: string | null;
}

export type EngramState = "active" | "fading" | "dormant";

export interface EngramTrace {
  readonly strength: number;
  readonly stability: number;
  readonly accessibility: number;
  readonly useCount: number;
  readonly spacedUses: number;
  readonly lastUsedAt: string | null;
  readonly state: EngramState;
  readonly standing: boolean;
  readonly isLesson: boolean;
  readonly linkCount: number;
}

export function initialTrace(createdLivedHours: number, params: EngramParams): TraceState {
  return {
    strength: params.initialStrength,
    stability: params.initialStability,
    accessibility: params.initialAccessibility,
    asOfLivedHours: createdLivedHours,
    useCount: 0,
    spacedUses: 0,
    lastUsedAt: null,
  };
}

function decayShield(stability: number, linkCount: number, params: EngramParams): number {
  let shield = Math.exp(-params.stabilityProtection * stability);
  if (linkCount > 0) {
    shield *= 1 - params.linkShieldMax * Math.min(1, params.linkShieldBase + params.linkShieldSlope * Math.log1p(linkCount));
  }
  return shield;
}

export function reinforceTrace(prev: TraceState, usedLivedHours: number, usedAt: string, params: EngramParams): TraceState {
  const dt = Math.max(0, usedLivedHours - prev.asOfLivedHours);
  const shield = decayShield(prev.stability, 0, params);
  const spacing = Math.min(1, dt / params.spacingLivedHours);
  const gain = Math.min(
    params.stabilityGainCap,
    params.stabilityGainBase * (1 + params.stabilityGainLogSlope * Math.log1p(prev.spacedUses)),
  );
  return {
    strength: Math.min(
      1,
      Math.max(params.initialStrength, prev.strength * Math.exp(-params.decayRate * shield * dt) + spacing * params.useStrengthGain),
    ),
    stability: Math.min(params.stabilityCap, prev.stability + spacing * gain),
    accessibility: Math.min(
      1,
      Math.max(prev.accessibility * Math.exp(-params.accessibilityDecayRate * shield * dt), params.useAccessibility),
    ),
    asOfLivedHours: Math.max(prev.asOfLivedHours, usedLivedHours),
    useCount: prev.useCount + 1,
    spacedUses: prev.spacedUses + spacing,
    lastUsedAt: prev.lastUsedAt !== null && Date.parse(prev.lastUsedAt) > Date.parse(usedAt) ? prev.lastUsedAt : usedAt,
  };
}

export interface ReplayTraceInput {
  readonly createdAt: string;
  readonly uses: readonly string[];
  readonly clock: LivedClock;
  readonly params?: EngramParams;
}

export function replayTrace(input: ReplayTraceInput): TraceState {
  const params = input.params ?? DEFAULT_ENGRAM_PARAMS;
  const createdMs = Date.parse(input.createdAt);
  if (!Number.isFinite(createdMs)) throw new RangeError(`invalid engram createdAt: ${input.createdAt}`);
  const ordered = input.uses
    .map((usedAt) => {
      const ms = Date.parse(usedAt);
      if (!Number.isFinite(ms)) throw new RangeError(`invalid engram use timestamp: ${usedAt}`);
      return { usedAt, ms };
    })
    .sort((a, b) => a.ms - b.ms);
  let state = initialTrace(livedHoursAt(input.clock, createdMs), params);
  for (const { usedAt, ms } of ordered) state = reinforceTrace(state, livedHoursAt(input.clock, ms), usedAt, params);
  return state;
}

export function engramState(strength: number, params: EngramParams): EngramState {
  if (strength < params.dormantBelow) return "dormant";
  if (strength < params.fadingBelow) return "fading";
  return "active";
}

export interface ProjectTraceInput {
  readonly trace: TraceState | null;
  readonly createdLivedHours: number;
  readonly nowLivedHours: number;
  readonly linkCount: number;
  readonly standing: boolean;
  readonly isLesson?: boolean;
  readonly outcompeted?: number;
  readonly params: EngramParams;
}

export function projectTrace(input: ProjectTraceInput): EngramTrace {
  const { params } = input;
  const base = input.trace ?? initialTrace(input.createdLivedHours, params);
  const dt = Math.max(0, input.nowLivedHours - base.asOfLivedHours);
  const shield = decayShield(base.stability, input.linkCount, params);
  const outcompeted = Math.max(0, input.outcompeted !== undefined && Number.isFinite(input.outcompeted) ? input.outcompeted : 0);
  let accessibility =
    base.accessibility * Math.exp(-params.accessibilityDecayRate * shield * dt) * (1 - params.interference) ** outcompeted;
  let strength = base.strength * Math.exp(-params.decayRate * shield * dt);
  const age = input.nowLivedHours - input.createdLivedHours;
  if (age >= 0 && age < params.graceLivedHours) accessibility = Math.max(accessibility, params.graceAccessibility);
  if (input.standing || input.isLesson === true) {
    accessibility = Math.max(accessibility, params.fadingBelow);
    strength = Math.max(strength, params.fadingBelow);
  }
  return {
    strength,
    stability: base.stability,
    accessibility,
    useCount: base.useCount,
    spacedUses: base.spacedUses,
    lastUsedAt: base.lastUsedAt,
    state: engramState(strength, params),
    standing: input.standing,
    isLesson: input.isLesson === true,
    linkCount: input.linkCount,
  };
}

export function useSignal(trace: Pick<EngramTrace, "spacedUses" | "accessibility">, params: EngramParams): number {
  if (!(trace.spacedUses > 0)) return 0;
  return (1 - Math.exp(-trace.spacedUses / params.useCountScale)) * clampUnit(trace.accessibility / params.useAccessibility);
}

export function tieBreak(relevance: number, bestRelevance: number, use: number, params: EngramParams): number {
  if (!(bestRelevance > 0) || !(relevance > 0)) return relevance;
  const d = Math.max(0, (bestRelevance - relevance) / bestRelevance);
  if (d >= params.tieMargin) return relevance;
  return relevance + params.tieBoostMax * bestRelevance * (1 - d / params.tieMargin) ** 2 * clampUnit(use);
}
