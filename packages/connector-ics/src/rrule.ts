import type { IcsInstant, LocalDateTime } from "./datetime";
import { daysInMonth, formatLocal, localToMs, msToLocal, parseLocal } from "./datetime";

export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export interface ByDay {
  /** `null` for plain weekday; `2` for `2MO`, `-1` for `-1FR`. */
  ordinal: number | null;
  weekday: Weekday;
}

export interface RecurrenceRule {
  freq: "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
  interval: number;
  count?: number;
  until?: IcsInstant;
  byday?: ByDay[];
  bymonthday?: number[];
  bymonth?: number[];
  wkst: Weekday;
}

export interface ExpandOptions {
  windowEnd: LocalDateTime;
  maxInstances: number;
  exdates: Set<string>;
  rdates: LocalDateTime[];
  maxSteps: number;
}

export interface ExpandResult {
  instances: LocalDateTime[];
  truncated: boolean;
  steps: number;
}

const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;
const SUPPORTED = new Set(["FREQ", "INTERVAL", "COUNT", "UNTIL", "BYDAY", "BYMONTHDAY", "BYMONTH", "WKST"]);
const ALL_MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;
const DAY_MS = 86_400_000;

function weekdayOf(token: string): Weekday | null {
  const index = WEEKDAYS.indexOf(token.toUpperCase() as (typeof WEEKDAYS)[number]);
  return index === -1 ? null : (index as Weekday);
}

function posInt(raw: string): number | null {
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1 ? value : null;
}

function intList(raw: string, valid: (n: number) => boolean): number[] | null {
  const nums = raw.split(",").map((piece) => Number(piece.trim()));
  return nums.every((n) => Number.isInteger(n) && valid(n)) ? nums : null;
}

/** Reject BY* parts not modeled for a frequency so callers emit unexpanded rather than wrong dates. */
function ignoredForFrequency(rule: RecurrenceRule): string | null {
  if (rule.freq === "DAILY") {
    return rule.byday ? "BYDAY" : rule.bymonthday ? "BYMONTHDAY" : rule.bymonth ? "BYMONTH" : null;
  }
  if (rule.freq === "WEEKLY") {
    if (rule.byday?.some((e) => e.ordinal !== null)) return "BYDAY";
    return rule.bymonthday ? "BYMONTHDAY" : rule.bymonth ? "BYMONTH" : null;
  }
  return rule.freq === "MONTHLY" && rule.bymonth ? "BYMONTH" : null;
}

/** Parses the supported RFC 5545 subset; anything else returns `{ unsupported }`. */
export function parseRrule(value: string): { rule: RecurrenceRule } | { unsupported: string } {
  const parts = new Map<string, string>();
  for (const piece of value.split(";")) {
    const sep = piece.indexOf("=");
    if (sep !== -1) parts.set(piece.slice(0, sep).trim().toUpperCase(), piece.slice(sep + 1).trim());
  }
  for (const key of parts.keys()) {
    if (!SUPPORTED.has(key)) return { unsupported: key };
  }

  const freq = (parts.get("FREQ") ?? "").toUpperCase();
  if (freq !== "DAILY" && freq !== "WEEKLY" && freq !== "MONTHLY" && freq !== "YEARLY") {
    return { unsupported: `FREQ=${freq}` };
  }

  const rule: RecurrenceRule = { freq, interval: 1, wkst: 1 };
  for (const [key, field] of [["INTERVAL", "interval"], ["COUNT", "count"]] as const) {
    const raw = parts.get(key);
    if (raw === undefined) continue;
    const parsed = posInt(raw);
    if (parsed === null) return { unsupported: key };
    rule[field] = parsed;
  }
  const until = parts.get("UNTIL");
  if (until !== undefined) {
    if (/^\d{8}T\d{6}Z$/.test(until)) {
      rule.until = { kind: "utc", iso: new Date(localToMs(parseLocal(until))).toISOString() };
    } else if (/^\d{8}$/.test(until)) {
      rule.until = { kind: "date", date: until };
    } else {
      return { unsupported: "UNTIL" };
    }
  }
  const byday = parts.get("BYDAY");
  if (byday !== undefined) {
    const entries: ByDay[] = [];
    for (const token of byday.split(",")) {
      const match = /^([+-]?\d+)?([A-Za-z]{2})$/.exec(token.trim());
      const weekday = match ? weekdayOf(match[2] ?? "") : null;
      if (match === null || weekday === null) return { unsupported: "BYDAY" };
      entries.push({ ordinal: match[1] === undefined ? null : Number(match[1]), weekday });
    }
    rule.byday = entries;
  }
  const bymonthday = parts.get("BYMONTHDAY");
  if (bymonthday !== undefined) {
    const days = intList(bymonthday, (d) => d !== 0 && Math.abs(d) <= 31);
    if (days === null) return { unsupported: "BYMONTHDAY" };
    rule.bymonthday = days;
  }
  const bymonth = parts.get("BYMONTH");
  if (bymonth !== undefined) {
    const months = intList(bymonth, (m) => m >= 1 && m <= 12);
    if (months === null) return { unsupported: "BYMONTH" };
    rule.bymonth = months;
  }
  const wkst = parts.get("WKST");
  if (wkst !== undefined) {
    const weekday = weekdayOf(wkst);
    if (weekday === null) return { unsupported: "WKST" };
    rule.wkst = weekday;
  }
  const ignored = ignoredForFrequency(rule);
  return ignored !== null ? { unsupported: ignored } : { rule };
}

const weekdayAt = (local: LocalDateTime): Weekday =>
  new Date(localToMs(local)).getUTCDay() as Weekday;

const withDay = (base: LocalDateTime, year: number, month: number, day: number): LocalDateTime => ({
  ...base, year, month, day,
});

/**
 * Generates candidate dates across `months` (1 month for MONTHLY or YEARLY+BYMONTH,
 * all 12 months for YEARLY without BYMONTH so ordinals like `20MO` span the year).
 */
function periodCandidates(
  rule: RecurrenceRule,
  base: LocalDateTime,
  year: number,
  months: readonly number[],
): LocalDateTime[] {
  if (rule.byday === undefined && rule.bymonthday === undefined) {
    return months.flatMap((m) =>
      base.day <= daysInMonth(year, m) ? [withDay(base, year, m, base.day)] : [],
    );
  }
  let byMonthDay: Set<number> | null = null;
  if (rule.bymonthday !== undefined) {
    byMonthDay = new Set();
    for (const m of months) {
      const total = daysInMonth(year, m);
      for (const day of rule.bymonthday) {
        const resolved = day > 0 ? day : total + day + 1;
        if (resolved >= 1 && resolved <= total) byMonthDay.add((m << 5) | resolved);
      }
    }
  }
  let byDay: Set<number> | null = null;
  if (rule.byday !== undefined) {
    byDay = new Set();
    const byWeekday: number[][] = [[], [], [], [], [], [], []];
    for (const m of months) {
      const total = daysInMonth(year, m);
      let wd = weekdayAt(withDay(base, year, m, 1));
      for (let d = 1; d <= total; d += 1) {
        byWeekday[wd]!.push((m << 5) | d);
        wd = (wd + 1) % 7;
      }
    }
    for (const entry of rule.byday) {
      const matching = byWeekday[entry.weekday]!;
      if (entry.ordinal === null) {
        for (const key of matching) byDay.add(key);
      } else {
        const key = matching[entry.ordinal > 0 ? entry.ordinal - 1 : matching.length + entry.ordinal];
        if (key !== undefined) byDay.add(key);
      }
    }
  }
  // RFC 5545 §3.3.10: BYDAY expands alone, but intersects an explicit BYMONTHDAY.
  const keys =
    byMonthDay && byDay ? [...byMonthDay].filter((k) => byDay.has(k)) : [...(byMonthDay ?? byDay!)];
  return keys.sort((a, b) => a - b).map((k) => withDay(base, year, k >> 5, k & 31));
}

function untilMs(rule: RecurrenceRule): number | null {
  if (rule.until === undefined) return null;
  if (rule.until.kind === "utc") return Date.parse(rule.until.iso);
  if (rule.until.kind === "date") return localToMs(parseLocal(rule.until.date)) + DAY_MS - 1;
  return localToMs(parseLocal(rule.until.local));
}

function stepCandidates(rule: RecurrenceRule, dtstart: LocalDateTime, cursor: LocalDateTime): LocalDateTime[] {
  if (rule.freq === "DAILY") return [cursor];
  if (rule.freq === "WEEKLY") {
    const weekdays = rule.byday ? rule.byday.map((e) => e.weekday) : [weekdayAt(dtstart)];
    const startOfWeek = localToMs(cursor) - ((weekdayAt(cursor) - rule.wkst + 7) % 7) * DAY_MS;
    return weekdays
      .map((wd) => startOfWeek + ((wd - rule.wkst + 7) % 7) * DAY_MS)
      .sort((a, b) => a - b)
      .map((ms) => ({ ...msToLocal(ms), hour: dtstart.hour, minute: dtstart.minute, second: dtstart.second }));
  }
  if (rule.freq === "MONTHLY") return periodCandidates(rule, dtstart, cursor.year, [cursor.month]);
  if (rule.bymonth !== undefined) {
    return [...rule.bymonth]
      .sort((a, b) => a - b)
      .flatMap((m) => periodCandidates(rule, dtstart, cursor.year, [m]));
  }
  return periodCandidates(rule, dtstart, cursor.year, rule.byday || rule.bymonthday ? ALL_MONTHS : [dtstart.month]);
}

function advanceCursor(rule: RecurrenceRule, cursor: LocalDateTime): LocalDateTime {
  if (rule.freq === "DAILY") return msToLocal(localToMs(cursor) + rule.interval * DAY_MS);
  if (rule.freq === "WEEKLY") return msToLocal(localToMs(cursor) + rule.interval * 7 * DAY_MS);
  if (rule.freq === "MONTHLY") {
    const advanced = cursor.month - 1 + rule.interval;
    return { ...cursor, year: cursor.year + Math.floor(advanced / 12), month: (advanced % 12) + 1, day: 1 };
  }
  return { ...cursor, year: cursor.year + rule.interval };
}

/** Expands in local civil time with hard step and instance bounds. */
export function expand(
  rule: RecurrenceRule,
  dtstart: LocalDateTime,
  opts: ExpandOptions,
): ExpandResult {
  const startMs = localToMs(dtstart);
  const limitMs = localToMs(opts.windowEnd);
  const ruleUntil = untilMs(rule);
  const collected: LocalDateTime[] = [];
  const seen = new Set<string>();
  let emitted = 0;
  let steps = 0;
  let truncated = false;

  const accept = (candidate: LocalDateTime): boolean => {
    const ms = localToMs(candidate);
    if (ms < startMs) return true;
    if ((ruleUntil !== null && ms > ruleUntil) || ms > limitMs) return false;
    emitted += 1;
    const key = formatLocal(candidate);
    if (!opts.exdates.has(key)) {
      collected.push(candidate);
      seen.add(key);
    }
    return !(rule.count !== undefined && emitted >= rule.count);
  };

  let cursor = { ...dtstart };
  outer: for (;;) {
    if (++steps > opts.maxSteps) {
      truncated = true;
      break;
    }
    for (const candidate of stepCandidates(rule, dtstart, cursor)) {
      if (!accept(candidate)) break outer;
    }
    if (localToMs(cursor) > limitMs) break;
    cursor = advanceCursor(rule, cursor);
    if (localToMs(cursor) > limitMs && collected.length > 0) break;
  }

  for (const rdate of opts.rdates) {
    const key = formatLocal(rdate);
    if (!opts.exdates.has(key) && !seen.has(key)) {
      collected.push(rdate);
      seen.add(key);
    }
  }
  collected.sort((a, b) => localToMs(a) - localToMs(b));

  // Keep the most recent tail when a long-running series exceeds the instance cap.
  return collected.length > opts.maxInstances
    ? { instances: collected.slice(-opts.maxInstances), truncated: true, steps }
    : { instances: collected, truncated, steps };
}
