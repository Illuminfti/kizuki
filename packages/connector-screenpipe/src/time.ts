import { isRfc3339 } from "@kizuki/core";
import { ScreenpipeConnectorError } from "./errors";

const LEGACY_SQLX = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})(:\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/;
const LOCAL_WALL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/;
const FIXED_OFFSET = /^([+-])(\d{2}):(\d{2})$/;
const DAY_MS = 86_400_000;
export const MAX_AUDIO_OFFSET_SECONDS = 86_400;

export type TimestampParse =
  | { kind: "instant"; iso: string }
  | { kind: "offset_unknown"; local: string }
  | { kind: "unparseable" };

export type TimestampResolve =
  | { iso: string }
  | { reject: "unparseable" | "offset_unknown" };

const ZONE_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

export function parseTimestamp(raw: unknown): TimestampParse {
  if (typeof raw !== "string") return { kind: "unparseable" };

  if (isRfc3339(raw)) {
    if (raw.endsWith("-00:00")) return { kind: "offset_unknown", local: raw.slice(0, -6) };
    return toInstant(raw);
  }

  const match = LEGACY_SQLX.exec(raw);
  if (match === null || match[1] === undefined || match[2] === undefined) {
    return { kind: "unparseable" };
  }
  const local = `${match[1]}T${match[2]}${match[3] ?? ":00"}`;
  if (!isRfc3339(`${local}Z`)) return { kind: "unparseable" };
  const offset = match[4];
  if (offset === undefined || offset === "-00:00") return { kind: "offset_unknown", local };
  const rfc = `${local}${offset}`;
  return isRfc3339(rfc) ? toInstant(rfc) : { kind: "unparseable" };
}

export function resolveTimestamp(raw: unknown, timeZone: string | null): TimestampResolve {
  const parsed = parseTimestamp(raw);
  if (parsed.kind === "instant") return { iso: parsed.iso };
  if (parsed.kind === "unparseable") return { reject: "unparseable" };
  if (timeZone === null) return { reject: "offset_unknown" };
  const iso = localToUtc(parsed.local, timeZone);
  return iso === null ? { reject: "unparseable" } : { iso };
}

export function normalizeTimestamp(raw: unknown, timeZone: string | null = null): string | null {
  const resolved = resolveTimestamp(raw, timeZone);
  return "iso" in resolved ? resolved.iso : null;
}

export function offsetSeconds(base: string, seconds: unknown): string | null {
  if (seconds === null || seconds === undefined) return base;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0 || seconds >= MAX_AUDIO_OFFSET_SECONDS) {
    return null;
  }
  const start = Date.parse(base);
  const shifted = start + seconds * 1_000;
  return Number.isFinite(shifted) ? new Date(shifted).toISOString() : null;
}

export function parseTimeZone(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ScreenpipeConnectorError(
      "misconfigured",
      "kizuki.screenpipe: config.timezone must be an IANA name or ±HH:MM offset",
    );
  }
  if (value === "Z") return "Z";
  const fixed = parseFixedOffsetMs(value);
  if (fixed !== null) {
    if (Number.isNaN(fixed)) {
      throw new ScreenpipeConnectorError("misconfigured", "kizuki.screenpipe: config.timezone offset is out of range");
    }
    return value;
  }
  zoneFormatter(value);
  return value;
}

export function localToUtc(local: string, timeZone: string): string | null {
  const m = LOCAL_WALL.exec(local);
  if (m === null) return null;
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  if (timeZone === "Z") return new Date(wall).toISOString();

  const fixed = parseFixedOffsetMs(timeZone);
  if (fixed !== null) {
    return Number.isNaN(fixed) ? null : new Date(wall - fixed).toISOString();
  }

  try {
    const format = zoneFormatter(timeZone);
    const before = wallClockMs(format, wall - DAY_MS) - (wall - DAY_MS);
    const after = wallClockMs(format, wall + DAY_MS) - (wall + DAY_MS);
    const candidates = before === after ? [wall - before] : [wall - before, wall - after];
    const earliest = candidates
      .filter((instant) => wallClockMs(format, instant) === wall)
      .sort((left, right) => left - right)[0];
    return new Date(earliest ?? wall - before).toISOString();
  } catch {
    return null;
  }
}

function toInstant(rfc: string): TimestampParse {
  try {
    return { kind: "instant", iso: new Date(rfc).toISOString() };
  } catch {
    return { kind: "unparseable" };
  }
}

function parseFixedOffsetMs(value: string): number | null {
  const fixed = FIXED_OFFSET.exec(value);
  if (fixed === null) return null;
  const hours = Number(fixed[2]);
  const minutes = Number(fixed[3]);
  if (hours > 14 || minutes > 59) return Number.NaN;
  return (fixed[1] === "-" ? -1 : 1) * (hours * 60 + minutes) * 60_000;
}

function zoneFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = ZONE_FORMATTERS.get(timeZone);
  if (cached !== undefined) return cached;
  try {
    const format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    format.format(new Date(0));
    ZONE_FORMATTERS.set(timeZone, format);
    return format;
  } catch (error) {
    throw new ScreenpipeConnectorError(
      "misconfigured",
      "kizuki.screenpipe: config.timezone is not a recognized IANA name",
      { cause: error },
    );
  }
}

function wallClockMs(format: Intl.DateTimeFormat, instant: number): number {
  const parts = Object.fromEntries(format.formatToParts(new Date(instant)).map((p) => [p.type, Number(p.value)]));
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
}
