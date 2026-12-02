/**
 * Engram dynamics for MemT: a lived clock, a trace that strengthens on use
 * and fades in lived time, and the bounded factor the trace contributes to
 * ranking. Pure and deterministic: every function takes time as an argument.
 */

export interface EngramParams {
  readonly initialStrength: number;
  readonly initialStability: number;
  readonly initialAccessibility: number;
  /** Accessibility decay per lived hour before stability and link shielding. */
  readonly decayRate: number;
  /** `eff = decayRate * exp(-stabilityProtection * stability)`. */
  readonly stabilityProtection: number;
  /** With n > 0 links: `eff *= 1 - linkShieldMax * min(1, linkShieldBase + linkShieldSlope * ln(1 + n))`. */
  readonly linkShieldMax: number;
  readonly linkShieldBase: number;
  readonly linkShieldSlope: number;
  /** Strength decays at this share of the accessibility rate. */
  readonly strengthDecayShare: number;
  readonly graceLivedHours: number;
  readonly graceAccessibility: number;
  readonly useStrengthGain: number;
  readonly useAccessibility: number;
  /** Stability gain per use: `spacing * min(stabilityGainCap, stabilityGainBase * (1 + stabilityGainLogSlope * ln(1 + priorUses)))`. */
  readonly stabilityGainBase: number;
  readonly stabilityGainLogSlope: number;
  readonly stabilityGainCap: number;
  /** `spacing = min(1, livedHoursSincePreviousUse / spacingLivedHours)`; creation counts as the first exposure. */
  readonly spacingLivedHours: number;
  readonly stabilityCap: number;
  readonly fadingBelow: number;
  readonly dormantBelow: number;
  readonly newLinkWeight: number;
  readonly linkReinforcement: number;
  /** Only the first N distinct engrams of one `used` call are linked to each other. */
  readonly coActivationLimit: number;
  /** The trace factor stays within `[1 - traceWeight, 1 + traceWeight]`. */
  readonly traceWeight: number;
  readonly traceAccessibilityShare: number;
  /** Score multiplier `confidenceFloor + (1 - confidenceFloor) * confidence`. */
  readonly confidenceFloor: number;
  readonly verifiedWeight: number;
  readonly observedWeight: number;
  readonly failedWeight: number;
  readonly supersededWeight: number;
  /** Spreading activation: each hop multiplies the arrival by this decay. */
  readonly spreadHopDecay: number;
  readonly spreadSupportsWeight: number;
  readonly spreadDistilledWeight: number;
  readonly spreadCoActivatedWeight: number;
  readonly spreadContradictsWeight: number;
  /** Neighbours whose summed activation stays below this are dropped. */
  readonly spreadMinActivation: number;
}

export const DEFAULT_ENGRAM_PARAMS: EngramParams = Object.freeze({
  initialStrength: 0.5,
  initialStability: 0.1,
  initialAccessibility: 0.5,
  decayRate: 0.01,
  stabilityProtection: 3.0,
  linkShieldMax: 0.5,
  linkShieldBase: 0.2,
  linkShieldSlope: 0.2,
  strengthDecayShare: 0.1,
  graceLivedHours: 72,
  graceAccessibility: 0.4,
  useStrengthGain: 0.05,
  useAccessibility: 0.8,
  stabilityGainBase: 0.01,
  stabilityGainLogSlope: 0.5,
  stabilityGainCap: 0.03,
  spacingLivedHours: 24,
  stabilityCap: 0.9,
  fadingBelow: 0.15,
  dormantBelow: 0.05,
  newLinkWeight: 0.3,
  linkReinforcement: 0.1,
  coActivationLimit: 15,
  traceWeight: 0.1,
  traceAccessibilityShare: 0.5,
  confidenceFloor: 0.5,
  verifiedWeight: 1.2,
  observedWeight: 1.0,
  failedWeight: 0.4,
  supersededWeight: 0.2,
  spreadHopDecay: 0.5,
  spreadSupportsWeight: 1.0,
  spreadDistilledWeight: 0.9,
  spreadCoActivatedWeight: 0.6,
  spreadContradictsWeight: 0.5,
  spreadMinActivation: 0.05,
});

/** Applies `override` on top of `base`, which must itself be a resolved params object. */
export function resolveEngramParams(
  override?: Partial<EngramParams>,
  base: EngramParams = DEFAULT_ENGRAM_PARAMS,
): EngramParams {
  if (override === undefined) return base;
  const merged: Record<string, number> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_ENGRAM_PARAMS, key)) {
      throw new RangeError(`unknown engram param: ${key}`);
    }
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new RangeError(`engram param ${key} must be a finite number`);
    }
    merged[key] = value;
  }
  if (!(merged["traceWeight"]! >= 0 && merged["traceWeight"]! < 1)) {
    throw new RangeError("engram param traceWeight must be in [0, 1)");
  }
  if (!(merged["traceAccessibilityShare"]! >= 0 && merged["traceAccessibilityShare"]! <= 1)) {
    throw new RangeError("engram param traceAccessibilityShare must be in [0, 1]");
  }
  return Object.freeze(merged) as unknown as EngramParams;
}

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

/** Sorted UTC epoch-day numbers on which a MemT write happened. */
export interface LivedClock {
  readonly days: readonly number[];
}

export const EMPTY_LIVED_CLOCK: LivedClock = Object.freeze({ days: Object.freeze([]) });

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function epochDayOf(day: string): number | null {
  const ms = Date.parse(`${day}T00:00:00.000Z`);
  return Number.isFinite(ms) ? Math.floor(ms / MS_PER_DAY) : null;
}

export function createLivedClock(days: Iterable<string>): LivedClock {
  const parsed = new Set<number>();
  for (const day of days) {
    const n = epochDayOf(day);
    if (n !== null) parsed.add(n);
  }
  return Object.freeze({ days: Object.freeze([...parsed].sort((a, b) => a - b)) });
}

/**
 * `L(t)`: 24 hours for every lived day before the UTC date of `t`, plus the
 * hours into that date when it is lived. Unlived days add nothing.
 */
export function livedHoursAt(clock: LivedClock, ms: number): number {
  if (!Number.isFinite(ms)) return 0;
  const day = Math.floor(ms / MS_PER_DAY);
  const { days } = clock;
  let lo = 0;
  let hi = days.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (days[mid]! < day) lo = mid + 1;
    else hi = mid;
  }
  const into = days[lo] === day ? (ms - day * MS_PER_DAY) / MS_PER_HOUR : 0;
  return 24 * lo + into;
}

export function livedHoursBetween(clock: LivedClock, fromMs: number, toMs: number): number {
  return Math.max(0, livedHoursAt(clock, toMs) - livedHoursAt(clock, fromMs));
}

/** The cached trace row: state as of the last use, or creation when unused. */
export interface TraceState {
  readonly strength: number;
  readonly stability: number;
  readonly accessibility: number;
  readonly asOfLivedHours: number;
  readonly useCount: number;
  readonly lastUsedAt: string | null;
}

export type EngramState = "active" | "fading" | "dormant";

export interface EngramTrace {
  readonly strength: number;
  readonly stability: number;
  readonly accessibility: number;
  readonly useCount: number;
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
    lastUsedAt: null,
  };
}

function decayPerLivedHour(stability: number, linkCount: number, params: EngramParams): number {
  let eff = params.decayRate * Math.exp(-params.stabilityProtection * stability);
  if (linkCount > 0) {
    eff *= 1 - params.linkShieldMax *
      Math.min(1, params.linkShieldBase + params.linkShieldSlope * Math.log1p(linkCount));
  }
  return eff;
}

/**
 * One reinforcement. The decay since the previous use runs unshielded so the
 * cached row depends on the use log alone; links shield only the stretch
 * since the last use, at projection time.
 */
export function reinforceTrace(
  prev: TraceState,
  usedLivedHours: number,
  usedAt: string,
  params: EngramParams,
): TraceState {
  const dt = Math.max(0, usedLivedHours - prev.asOfLivedHours);
  const eff = decayPerLivedHour(prev.stability, 0, params);
  const spacing = Math.min(1, dt / params.spacingLivedHours);
  const gain = Math.min(
    params.stabilityGainCap,
    params.stabilityGainBase * (1 + params.stabilityGainLogSlope * Math.log1p(prev.useCount)),
  );
  return {
    strength: Math.min(1, prev.strength * Math.exp(-eff * params.strengthDecayShare * dt) + params.useStrengthGain),
    stability: Math.min(params.stabilityCap, prev.stability + spacing * gain),
    accessibility: Math.min(1, Math.max(prev.accessibility * Math.exp(-eff * dt), params.useAccessibility)),
    asOfLivedHours: Math.max(prev.asOfLivedHours, usedLivedHours),
    useCount: prev.useCount + 1,
    lastUsedAt: usedAt,
  };
}

export interface ReplayTraceInput {
  readonly createdAt: string;
  /** ISO timestamps of the use log, in any order. */
  readonly uses: readonly string[];
  readonly clock: LivedClock;
  readonly params?: EngramParams;
}

export function replayTrace(input: ReplayTraceInput): TraceState {
  const params = input.params ?? DEFAULT_ENGRAM_PARAMS;
  const { clock } = input;
  let state = initialTrace(livedHoursAt(clock, Date.parse(input.createdAt)), params);
  const ordered = [...input.uses].sort();
  for (const usedAt of ordered) {
    state = reinforceTrace(state, livedHoursAt(clock, Date.parse(usedAt)), usedAt, params);
  }
  return state;
}

export function engramState(accessibility: number, params: EngramParams): EngramState {
  if (accessibility < params.dormantBelow) return "dormant";
  if (accessibility < params.fadingBelow) return "fading";
  return "active";
}

export interface ProjectTraceInput {
  /** The cached row, or null for an engram that has never been used. */
  readonly trace: TraceState | null;
  readonly createdLivedHours: number;
  readonly nowLivedHours: number;
  readonly linkCount: number;
  readonly standing: boolean;
  readonly isLesson?: boolean;
  readonly params: EngramParams;
}

/** Closed-form projection of a cached row to `nowLivedHours`, with the grace and standing floors. */
export function projectTrace(input: ProjectTraceInput): EngramTrace {
  const { params } = input;
  const base = input.trace ?? initialTrace(input.createdLivedHours, params);
  const dt = Math.max(0, input.nowLivedHours - base.asOfLivedHours);
  const eff = decayPerLivedHour(base.stability, input.linkCount, params);
  let accessibility = base.accessibility * Math.exp(-eff * dt);
  if (input.nowLivedHours - input.createdLivedHours < params.graceLivedHours) {
    accessibility = Math.max(accessibility, params.graceAccessibility);
  }
  if (input.standing || input.isLesson === true) {
    accessibility = Math.max(accessibility, params.fadingBelow);
  }
  return {
    strength: base.strength * Math.exp(-eff * params.strengthDecayShare * dt),
    stability: base.stability,
    accessibility,
    useCount: base.useCount,
    lastUsedAt: base.lastUsedAt,
    state: engramState(accessibility, params),
    standing: input.standing,
    isLesson: input.isLesson === true,
    linkCount: input.linkCount,
  };
}

/** Bounded ranking factor in `[1 - traceWeight, 1 + traceWeight]`; creation defaults give 1. */
export function traceFactor(accessibility: number, strength: number, params: EngramParams): number {
  const share = params.traceAccessibilityShare;
  const signal = share * clampUnit(accessibility) + (1 - share) * clampUnit(strength);
  return 1 + params.traceWeight * (2 * signal - 1);
}

function clampUnit(value: number): number {
  return value > 1 ? 1 : value < 0 ? 0 : value;
}
