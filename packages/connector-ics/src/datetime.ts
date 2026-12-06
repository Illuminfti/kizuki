import { KizukiError, isRfc3339 } from "@kizuki/core";
import type { ZoneInfo } from "./parse";

export type IcsInstant =
  | { kind: "utc"; iso: string }
  | { kind: "date"; date: string }
  | { kind: "floating"; local: string }
  | { kind: "zoned"; local: string; tzid: string };

export interface LocalDateTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export type TzApproximation = "none" | "floating" | "vtimezone-fixed-offset" | "unresolved";

export interface ZoneResolver {
  offsetMinutes(tzid: string, utcGuessMs: number): number | null;
}

const COMPACT = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/;
const DATE_ONLY = /^\d{8}$/;
const OFFSET = /GMT(?:([+-])(\d{2}):(\d{2}))?/;
const DAY_MS = 86_400_000;
const PROBE_DELTAS = [0, -DAY_MS, DAY_MS, -3 * 3_600_000, 3 * 3_600_000];

function malformed(): never {
  throw new KizukiError("parse_error", "kizuki.ics: malformed date-time value");
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function parseLocal(compact: string): LocalDateTime {
  const m = COMPACT.exec(compact);
  if (m === null) malformed();
  const [year, month, day, hour, minute, second] = [
    Number(m[1]), Number(m[2]), Number(m[3]),
    Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0),
  ];
  // Reject year 0 (no RFC3339 spelling) and nonexistent days; allow RFC 5545 leap second 60.
  if (
    year < 1 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month) ||
    hour > 23 || minute > 59 || second > 60
  ) {
    malformed();
  }
  return { year, month, day, hour, minute, second };
}

const pad = (value: number, width = 2): string => String(value).padStart(width, "0");

export function formatLocalDate(local: LocalDateTime): string {
  return `${pad(local.year, 4)}${pad(local.month)}${pad(local.day)}`;
}

export function formatLocal(local: LocalDateTime): string {
  return `${formatLocalDate(local)}T${pad(local.hour)}${pad(local.minute)}${pad(local.second)}`;
}

/** Civil time read as if it were UTC; the zone shift is applied separately. */
export function localToMs(local: LocalDateTime): number {
  const ms = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second);
  // Date.UTC maps years 0..99 into 1900..1999; ICS years are absolute.
  return local.year >= 0 && local.year < 100 ? new Date(ms).setUTCFullYear(local.year) : ms;
}

export function msToLocal(ms: number): LocalDateTime {
  const d = new Date(ms);
  return {
    year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(),
    hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds(),
  };
}

export function parseDateTime(value: string, params: Record<string, string>): IcsInstant {
  const compact = value.trim();
  const valueType = (params["VALUE"] ?? "").toUpperCase();
  if (valueType !== "" && valueType !== "DATE" && valueType !== "DATE-TIME") malformed();
  const isDate = DATE_ONLY.test(compact);
  if ((valueType === "DATE" && !isDate) || (valueType === "DATE-TIME" && isDate)) malformed();
  const local = parseLocal(compact);
  if (isDate) return { kind: "date", date: formatLocalDate(local) };
  if (compact.endsWith("Z")) return { kind: "utc", iso: new Date(localToMs(local)).toISOString() };
  const tzid = (params["TZID"] ?? "").trim();
  return tzid.length > 0
    ? { kind: "zoned", local: formatLocal(local), tzid }
    : { kind: "floating", local: formatLocal(local) };
}

/** Queries the platform IANA database; unknown ids return null rather than guessing. */
export const intlZones: ZoneResolver = {
  offsetMinutes(tzid, utcGuessMs) {
    try {
      const rendered = new Intl.DateTimeFormat("en-US", { timeZone: tzid, timeZoneName: "longOffset" })
        .format(new Date(utcGuessMs));
      const match = OFFSET.exec(rendered);
      if (match === null) return null;
      return match[1] === undefined
        ? 0
        : (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]));
    } catch {
      return null;
    }
  },
};

export function vtimezoneFixedOffset(zone: ZoneInfo | undefined): number | null {
  return zone?.standardOffsetMinutes ?? null;
}

/** RFC 5545 §3.3.5: overlapping civil time takes the first occurrence; gaps use the prior offset. */
function rfc5545CivilUtcMs(
  tzid: string,
  localAsUtcMs: number,
  zones: ZoneResolver,
  seedOffset: number,
): number {
  const offsets = new Set<number>([seedOffset]);
  for (const delta of PROBE_DELTAS) {
    const offset = zones.offsetMinutes(tzid, localAsUtcMs + delta);
    if (offset !== null) offsets.add(offset);
  }
  const matching: number[] = [];
  for (const offset of offsets) {
    const utcMs = localAsUtcMs - offset * 60_000;
    if (zones.offsetMinutes(tzid, utcMs) === offset) matching.push(utcMs);
  }
  if (matching.length > 0) return Math.min(...matching);
  const before = zones.offsetMinutes(tzid, localAsUtcMs - DAY_MS);
  return localAsUtcMs - (before ?? seedOffset) * 60_000;
}

function converted(iso: string, approximation: TzApproximation): { iso: string; approximation: TzApproximation } {
  if (!isRfc3339(iso)) malformed();
  return { iso, approximation };
}

export function toUtc(
  instant: IcsInstant,
  zones: ZoneResolver,
  file: Map<string, ZoneInfo>,
): { iso: string; approximation: TzApproximation } {
  if (instant.kind === "utc") return converted(instant.iso, "none");
  if (instant.kind === "date") {
    const d = instant.date;
    return converted(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T00:00:00.000Z`, "none");
  }
  const guess = localToMs(parseLocal(instant.local));
  if (instant.kind === "floating") return converted(new Date(guess).toISOString(), "floating");

  const first = zones.offsetMinutes(instant.tzid, guess);
  if (first !== null) {
    return converted(new Date(rfc5545CivilUtcMs(instant.tzid, guess, zones, first)).toISOString(), "none");
  }
  const fixed = vtimezoneFixedOffset(file.get(instant.tzid));
  return fixed !== null
    ? converted(new Date(guess - fixed * 60_000).toISOString(), "vtimezone-fixed-offset")
    : converted(new Date(guess).toISOString(), "unresolved");
}

export function instantLocal(instant: IcsInstant): LocalDateTime {
  if (instant.kind === "date") return parseLocal(instant.date);
  return instant.kind === "utc" ? msToLocal(Date.parse(instant.iso)) : parseLocal(instant.local);
}

/** UTC -> civil time in `tzid`, reading offset at the UTC instant (safe across DST folds). */
export function utcMsToLocal(
  utcMs: number,
  tzid: string,
  zones: ZoneResolver,
  file: Map<string, ZoneInfo>,
): LocalDateTime {
  const offset = zones.offsetMinutes(tzid, utcMs) ?? vtimezoneFixedOffset(file.get(tzid));
  return msToLocal(utcMs + (offset ?? 0) * 60_000);
}

/** Projects EXDATE/RDATE/RECURRENCE-ID (which RFC 5545 allows in UTC) into the series civil zone. */
export function civilLocal(
  instant: IcsInstant,
  series: IcsInstant,
  zones: ZoneResolver,
  file: Map<string, ZoneInfo>,
): LocalDateTime {
  if (
    series.kind === "date" || instant.kind === "date" ||
    series.kind === "floating" || instant.kind === "floating" ||
    (instant.kind === "utc" && series.kind === "utc") ||
    (instant.kind === "zoned" && series.kind === "zoned" && instant.tzid === series.tzid)
  ) {
    return instantLocal(instant);
  }
  const utcMs = Date.parse(toUtc(instant, zones, file).iso);
  return series.kind === "zoned" ? utcMsToLocal(utcMs, series.tzid, zones, file) : msToLocal(utcMs);
}

export function occurrenceStamp(series: IcsInstant, local: LocalDateTime): string {
  return series.kind === "date" ? formatLocalDate(local) : formatLocal(local);
}
