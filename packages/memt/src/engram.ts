/**
 * Engram dynamics for MemT: a lived clock per scope, a trace that strengthens
 * on spaced use and fades in lived time, and the margin-gated tie-break the
 * trace contributes to ranking. Pure and deterministic: every function takes
 * time as an argument.
 *
 * The trace runs on two timescales. Accessibility is the fast recency signal
 * that ranking reads. Strength is the slow retention signal that the
 * lifecycle state (and so the questions and the briefing labels) reads.
 */

export interface EngramParams {
  readonly initialStrength: number;
  readonly initialStability: number;
  readonly initialAccessibility: number;
  /** Strength decay per lived hour before stability and link shielding: how fast an unused engram fades. */
  readonly decayRate: number;
  /** Accessibility decay per lived hour before stability and link shielding: how fast the ranking forgets a use. */
  readonly accessibilityDecayRate: number;
  /** Both rates are multiplied by `exp(-stabilityProtection * stability)`. */
  readonly stabilityProtection: number;
  /** With n > 0 links both rates are multiplied by `1 - linkShieldMax * min(1, linkShieldBase + linkShieldSlope * ln(1 + n))`. */
  readonly linkShieldMax: number;
  readonly linkShieldBase: number;
  readonly linkShieldSlope: number;
  /** An engram younger than this many lived hours keeps accessibility at or above `graceAccessibility`. */
  readonly graceLivedHours: number;
  readonly graceAccessibility: number;
  /** Strength gained by a fully spaced use; a massed use gains `spacing` of it. */
  readonly useStrengthGain: number;
  readonly useAccessibility: number;
  /**
   * Share of accessibility an engram loses for each distinct close competitor
   * (see `ExperienceBank.recordUse`) used since its own last use; its next use restores it.
   */
  readonly interference: number;
  /** Stability gain per use: `spacing * min(stabilityGainCap, stabilityGainBase * (1 + stabilityGainLogSlope * ln(1 + priorSpacedUses)))`. */
  readonly stabilityGainBase: number;
  readonly stabilityGainLogSlope: number;
  readonly stabilityGainCap: number;
  /**
   * `spacing = min(1, livedHoursSincePreviousUse / spacingLivedHours)`; creation
   * counts as the first exposure. Spacing scales every gain of a use and its
   * weight in the spaced use count, so massed reports cannot max a trace out.
   */
  readonly spacingLivedHours: number;
  readonly stabilityCap: number;
  /** Lifecycle thresholds on strength. */
  readonly fadingBelow: number;
  readonly dormantBelow: number;
  readonly newLinkWeight: number;
  readonly linkReinforcement: number;
  /** Only the first N distinct engrams of one `used` call are linked to each other. */
  readonly coActivationLimit: number;
  /**
   * Tie-break among one query's candidates: an engram whose fused relevance is
   * within `tieMargin` (relative) of the best can be lifted by at most
   * `tieBoostMax` times the best relevance; one outside the margin never moves.
   */
  readonly tieMargin: number;
  readonly tieBoostMax: number;
  /** Spaced uses at which the use term reaches `1 - 1/e`. */
  readonly useCountScale: number;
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

/**
 * Round two (2026-12-02): climbed with scripts/memt-engram-eval.ts on its tune
 * seeds over two world shapes, then backed off along the tie-break's reach
 * (tieMargin) until every guardrail held on the validation seeds with a 15%
 * longer reach as well. Strength's params (decayRate, initialStrength,
 * useStrengthGain and the state thresholds) were set from the lifecycle
 * report, not climbed: strength never reaches ranking. Outcome weights, the
 * confidence floor and the co-activation limit were not tuned: the
 * simulation cannot see them.
 */
export const DEFAULT_ENGRAM_PARAMS: EngramParams = Object.freeze({
  initialStrength: 0.5,
  initialStability: 0.125,
  initialAccessibility: 0.5,
  decayRate: 0.006,
  accessibilityDecayRate: 0.125743,
  stabilityProtection: 3.125,
  linkShieldMax: 0.275,
  linkShieldBase: 0.0125,
  linkShieldSlope: 0,
  graceLivedHours: 30,
  graceAccessibility: 0.2,
  useStrengthGain: 0.105737,
  useAccessibility: 0.8,
  interference: 0.475,
  stabilityGainBase: 0.00948683,
  stabilityGainLogSlope: 1.75,
  stabilityGainCap: 0.1,
  spacingLivedHours: 3.72242,
  stabilityCap: 0.9,
  fadingBelow: 0.15,
  dormantBelow: 0.05,
  newLinkWeight: 0.775,
  linkReinforcement: 0.175,
  coActivationLimit: 15,
  tieMargin: 0.15,
  tieBoostMax: 1,
  useCountScale: 0.5,
  confidenceFloor: 0.5,
  verifiedWeight: 1.2,
  observedWeight: 1.0,
  failedWeight: 0.4,
  supersededWeight: 0.2,
  spreadHopDecay: 1,
  spreadSupportsWeight: 1.0,
  spreadDistilledWeight: 0.9,
  spreadCoActivatedWeight: 0.975,
  spreadContradictsWeight: 0.5,
  spreadMinActivation: 0.5,
});

/** Accepted range per param, `[min, max]`; a third element `true` excludes the minimum. */
const PARAM_BOUNDS: Readonly<Record<keyof EngramParams, readonly [number, number, true?]>> = {
  initialStrength: [0, 1],
  initialStability: [0, 1],
  initialAccessibility: [0, 1],
  decayRate: [0, Infinity],
  accessibilityDecayRate: [0, Infinity],
  stabilityProtection: [0, Infinity],
  linkShieldMax: [0, 1],
  linkShieldBase: [0, Infinity],
  linkShieldSlope: [0, Infinity],
  graceLivedHours: [0, Infinity],
  graceAccessibility: [0, 1],
  useStrengthGain: [0, 1],
  useAccessibility: [0, 1, true],
  interference: [0, 1],
  stabilityGainBase: [0, Infinity],
  stabilityGainLogSlope: [0, Infinity],
  stabilityGainCap: [0, 1, true],
  spacingLivedHours: [0, Infinity, true],
  stabilityCap: [0, 1, true],
  fadingBelow: [0, 1],
  dormantBelow: [0, 1],
  newLinkWeight: [0, 1, true],
  linkReinforcement: [0, 1],
  coActivationLimit: [0, 100],
  tieMargin: [0, 1, true],
  tieBoostMax: [0, 1],
  useCountScale: [0, Infinity, true],
  confidenceFloor: [0, 1],
  verifiedWeight: [0, Infinity],
  observedWeight: [0, Infinity],
  failedWeight: [0, Infinity],
  supersededWeight: [0, Infinity],
  spreadHopDecay: [0, 1],
  spreadSupportsWeight: [0, 1],
  spreadDistilledWeight: [0, 1],
  spreadCoActivatedWeight: [0, 1],
  spreadContradictsWeight: [0, 1],
  spreadMinActivation: [0, 1],
};

/**
 * Applies `override` on top of `base`, which must itself be a resolved params
 * object, and throws a RangeError for an unknown key, a non-finite value, a
 * value out of its range, thresholds out of order or a fractional link limit.
 */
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
    const [min, max, minExcluded] = PARAM_BOUNDS[key as keyof EngramParams];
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

/** The hour a timestamp falls in, counted from the Unix epoch. */
export function hourEpoch(ms: number): number {
  return Math.floor(ms / MS_PER_HOUR);
}

/**
 * One scope's lived clock: the sorted hour epochs in which a MemT write
 * touched that scope. An engram ages on its own scope's clock only.
 */
export interface LivedClock {
  readonly hours: readonly number[];
}

/** Not frozen: JavaScriptCore indexes frozen arrays several times slower, and clocks sit on the search path. */
export function createLivedClock(hours: Iterable<number>): LivedClock {
  const unique = new Set<number>();
  for (const hour of hours) if (Number.isSafeInteger(hour)) unique.add(hour);
  return { hours: [...unique].sort((a, b) => a - b) };
}

/**
 * `L(t)`: one hour for every lived hour before the hour of `t`, plus the
 * fraction of that hour already past when it is lived. Unlived hours add nothing.
 */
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

/** The cached trace row: state as of the last use, or creation when unused. */
export interface TraceState {
  readonly strength: number;
  readonly stability: number;
  readonly accessibility: number;
  readonly asOfLivedHours: number;
  readonly useCount: number;
  /** Uses weighted by their spacing: a massed use counts only fractionally. */
  readonly spacedUses: number;
  readonly lastUsedAt: string | null;
}

export type EngramState = "active" | "fading" | "dormant";

export interface EngramTrace {
  readonly strength: number;
  readonly stability: number;
  readonly accessibility: number;
  readonly useCount: number;
  /** Uses weighted by their spacing: a massed use counts only fractionally. */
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

/** The factor stability and links apply to both decay rates. */
function decayShield(stability: number, linkCount: number, params: EngramParams): number {
  let shield = Math.exp(-params.stabilityProtection * stability);
  if (linkCount > 0) {
    shield *= 1 - params.linkShieldMax *
      Math.min(1, params.linkShieldBase + params.linkShieldSlope * Math.log1p(linkCount));
  }
  return shield;
}

/**
 * One reinforcement. The decay since the previous use runs unshielded so the
 * cached row depends on the use log alone; links shield, and competitor uses
 * demote, only the stretch since the last use, at projection time. Spacing
 * scales the strength gain, the stability gain and the use's weight in
 * `spacedUses`. Any use restores accessibility, and lifts strength at least
 * back to where a new engram starts, so an engram in use is never left fading.
 */
export function reinforceTrace(
  prev: TraceState,
  usedLivedHours: number,
  usedAt: string,
  params: EngramParams,
): TraceState {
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
      Math.max(
        params.initialStrength,
        prev.strength * Math.exp(-params.decayRate * shield * dt) + spacing * params.useStrengthGain,
      ),
    ),
    stability: Math.min(params.stabilityCap, prev.stability + spacing * gain),
    accessibility: Math.min(
      1,
      Math.max(prev.accessibility * Math.exp(-params.accessibilityDecayRate * shield * dt), params.useAccessibility),
    ),
    asOfLivedHours: Math.max(prev.asOfLivedHours, usedLivedHours),
    useCount: prev.useCount + 1,
    spacedUses: prev.spacedUses + spacing,
    lastUsedAt:
      prev.lastUsedAt !== null && Date.parse(prev.lastUsedAt) > Date.parse(usedAt) ? prev.lastUsedAt : usedAt,
  };
}

export interface ReplayTraceInput {
  readonly createdAt: string;
  /** ISO timestamps of the use log, in any order; a non-finite one throws. */
  readonly uses: readonly string[];
  readonly clock: LivedClock;
  readonly params?: EngramParams;
}

export function replayTrace(input: ReplayTraceInput): TraceState {
  const params = input.params ?? DEFAULT_ENGRAM_PARAMS;
  const { clock } = input;
  const createdMs = Date.parse(input.createdAt);
  if (!Number.isFinite(createdMs)) throw new RangeError(`invalid engram createdAt: ${input.createdAt}`);
  const ordered = input.uses
    .map((usedAt) => {
      const ms = Date.parse(usedAt);
      if (!Number.isFinite(ms)) throw new RangeError(`invalid engram use timestamp: ${usedAt}`);
      return { usedAt, ms };
    })
    .sort((a, b) => a.ms - b.ms);
  let state = initialTrace(livedHoursAt(clock, createdMs), params);
  for (const { usedAt, ms } of ordered) {
    state = reinforceTrace(state, livedHoursAt(clock, ms), usedAt, params);
  }
  return state;
}

export function engramState(strength: number, params: EngramParams): EngramState {
  if (strength < params.dormantBelow) return "dormant";
  if (strength < params.fadingBelow) return "fading";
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
  /** Distinct close competitors used since the engram's last use; each costs `interference` of its accessibility. */
  readonly outcompeted?: number;
  readonly params: EngramParams;
}

/**
 * Closed-form projection of a cached row to `nowLivedHours`. Competitor uses
 * since the last use demote accessibility; grace then holds a young engram's
 * accessibility up (never at a negative age); standing engrams and lessons
 * never fall below the fading threshold in accessibility or strength. The
 * lifecycle state is read from strength, the slow signal.
 */
export function projectTrace(input: ProjectTraceInput): EngramTrace {
  const { params } = input;
  const base = input.trace ?? initialTrace(input.createdLivedHours, params);
  const dt = Math.max(0, input.nowLivedHours - base.asOfLivedHours);
  const shield = decayShield(base.stability, input.linkCount, params);
  const outcompeted = Math.max(
    0,
    input.outcompeted !== undefined && Number.isFinite(input.outcompeted) ? input.outcompeted : 0,
  );
  let accessibility =
    base.accessibility * Math.exp(-params.accessibilityDecayRate * shield * dt) *
    (1 - params.interference) ** outcompeted;
  let strength = base.strength * Math.exp(-params.decayRate * shield * dt);
  const age = input.nowLivedHours - input.createdLivedHours;
  if (age >= 0 && age < params.graceLivedHours) {
    accessibility = Math.max(accessibility, params.graceAccessibility);
  }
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

/**
 * The use term `u` in `[0, 1]`: zero for an engram never used, rising with
 * spaced uses and with how accessible the trace is now. Ranking reads only
 * the fast signal; strength never enters it.
 */
export function useSignal(
  trace: Pick<EngramTrace, "spacedUses" | "accessibility">,
  params: EngramParams,
): number {
  if (!(trace.spacedUses > 0)) return 0;
  return (1 - Math.exp(-trace.spacedUses / params.useCountScale)) * clampUnit(trace.accessibility / params.useAccessibility);
}

/**
 * Margin-gated additive tie-break. With `d = (best - relevance) / best`, a
 * candidate at `d >= tieMargin` keeps its relevance exactly, whatever its use;
 * inside the margin it gains `tieBoostMax * best * (1 - d / tieMargin)^2 * use`.
 */
export function tieBreak(relevance: number, bestRelevance: number, use: number, params: EngramParams): number {
  if (!(bestRelevance > 0) || !(relevance > 0)) return relevance;
  const d = Math.max(0, (bestRelevance - relevance) / bestRelevance);
  if (d >= params.tieMargin) return relevance;
  const g = (1 - d / params.tieMargin) ** 2;
  return relevance + params.tieBoostMax * bestRelevance * g * clampUnit(use);
}

/** Clamps to `[0, 1]`; any non-finite input gives 0. */
function clampUnit(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}
