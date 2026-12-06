import { KizukiError } from "../errors";

export type DateOrder = "dmy" | "mdy" | "ymd";

export interface RawDate { a: number; b: number; c: number; wide_first: boolean; wide_last?: boolean; }
export interface RawTime { hour: number; minute: number; second: number | null; meridiem: "am" | "pm" | null; }
interface DateParts { year: number; month: number; day: number; }

const DATE_ORDERS: readonly DateOrder[] = ["dmy", "mdy", "ymd"];
const FIXED_OFFSET = /^([+-])(\d{2}):(\d{2})$/;
const LOCAL_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;
const DAY_MS = 86_400_000;
const ZONE_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

export function isDateOrder(value: unknown): value is DateOrder {
  return typeof value === "string" && (DATE_ORDERS as readonly string[]).includes(value);
}

const expandYear = (value: number, wide = false): number => (!wide && value < 100 ? 2000 + value : value);

function partsOf(date: RawDate, order: DateOrder): DateParts {
  if (order === "ymd") return { year: date.a, month: date.b, day: date.c };
  if (order === "dmy") return { year: expandYear(date.c, date.wide_last), month: date.b, day: date.a };
  return { year: expandYear(date.c, date.wide_last), month: date.a, day: date.b };
}

function isRealDate(parts: DateParts): boolean {
  if (parts.year < 1000 || parts.month < 1 || parts.day < 1) return false;
  const instant = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  return instant.getUTCFullYear() === parts.year && instant.getUTCMonth() === parts.month - 1 && instant.getUTCDate() === parts.day;
}

function isChronological(dates: readonly RawDate[], order: DateOrder): boolean {
  let previous = Number.NEGATIVE_INFINITY;
  for (const date of dates) {
    const p = partsOf(date, order);
    const current = p.year * 10000 + p.month * 100 + p.day;
    if (current < previous) return false;
    previous = current;
  }
  return true;
}

export function detectDateOrder(dates: readonly RawDate[]): DateOrder {
  const wide = dates.filter((date) => date.wide_first).length;
  if (wide > 0) {
    if (wide !== dates.length) throw new KizukiError("parse_error", "inconsistent date formats");
    return "ymd";
  }
  const dayFirst = dates.some((date) => date.a > 12);
  const monthFirst = dates.some((date) => date.b > 12);
  if (dayFirst && monthFirst) throw new KizukiError("parse_error", "inconsistent dates");
  if (dayFirst) return "dmy";
  if (monthFirst) return "mdy";
  const dmy = isChronological(dates, "dmy");
  const mdy = isChronological(dates, "mdy");
  if (dmy && !mdy) return "dmy";
  if (mdy && !dmy) return "mdy";
  throw new KizukiError("parse_error", 'ambiguous date order (DD/MM vs MM/DD); set date_order to "dmy" or "mdy"');
}

const pad = (value: number, width = 2): string => String(value).padStart(width, "0");

function resolveHour(time: RawTime, line: number): number {
  if (time.meridiem === null) {
    if (time.hour > 23) throw new KizukiError("parse_error", `line ${line}: hour out of range`);
    return time.hour;
  }
  if (time.hour < 1 || time.hour > 12) throw new KizukiError("parse_error", `line ${line}: hour out of range for a twelve-hour clock`);
  if (time.meridiem === "am") return time.hour === 12 ? 0 : time.hour;
  return time.hour === 12 ? 12 : time.hour + 12;
}

export function localTimestamp(date: RawDate, time: RawTime, order: DateOrder, line: number): string {
  const parts = partsOf(date, order);
  if (!isRealDate(parts)) throw new KizukiError("parse_error", `line ${line}: not a real calendar date`);
  const hour = resolveHour(time, line);
  if (time.minute > 59 || (time.second !== null && time.second > 59)) {
    throw new KizukiError("parse_error", `line ${line}: time out of range`);
  }
  const base = `${pad(parts.year, 4)}-${pad(parts.month)}-${pad(parts.day)}T${pad(hour)}:${pad(time.minute)}`;
  return time.second === null ? base : `${base}:${pad(time.second)}`;
}

function zoneFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = ZONE_FORMATTERS.get(timeZone);
  if (cached !== undefined) return cached;
  try {
    const format = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    ZONE_FORMATTERS.set(timeZone, format);
    return format;
  } catch (error) {
    throw new KizukiError("misconfigured", `unknown time zone: ${timeZone}`, { cause: error });
  }
}

export function resolveTimezone(value: string | undefined): string {
  if (value === undefined) return Intl.DateTimeFormat().resolvedOptions().timeZone;
  const fixed = FIXED_OFFSET.exec(value);
  if (fixed !== null) {
    const hours = Number(fixed[2]), minutes = Number(fixed[3]);
    if (hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0)) {
      throw new KizukiError("misconfigured", `time zone offset out of range: ${value}`);
    }
    return value;
  }
  zoneFormatter(value);
  return value;
}

function wallClockMs(format: Intl.DateTimeFormat, instant: number): number {
  const parts = new Map(format.formatToParts(new Date(instant)).map((p) => [p.type, p.value] as const));
  return Date.UTC(
    Number(parts.get("year")), Number(parts.get("month")) - 1, Number(parts.get("day")),
    Number(parts.get("hour")), Number(parts.get("minute")), Number(parts.get("second")),
  );
}

export function localToUtc(local_timestamp: string, timezone: string): string {
  const m = LOCAL_TIMESTAMP.exec(local_timestamp);
  if (m === null) throw new KizukiError("parse_error", `not a local timestamp: ${local_timestamp}`);
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), m[6] === undefined ? 0 : Number(m[6]));
  const fixed = FIXED_OFFSET.exec(timezone);
  if (fixed !== null) {
    const offset = (fixed[1] === "-" ? -1 : 1) * (Number(fixed[2]) * 60 + Number(fixed[3])) * 60_000;
    return new Date(wall - offset).toISOString();
  }
  const format = zoneFormatter(timezone);
  const before = wallClockMs(format, wall - DAY_MS) - (wall - DAY_MS);
  const after = wallClockMs(format, wall + DAY_MS) - (wall + DAY_MS);
  const candidates = before === after ? [wall - before] : [wall - before, wall - after];
  const valid = candidates.filter((instant) => wallClockMs(format, instant) === wall).sort((a, b) => a - b);
  return new Date(valid[0] ?? wall + (after - before) - after).toISOString();
}
