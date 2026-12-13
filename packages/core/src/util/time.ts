/**
 * RFC3339 timestamp validation.
 *
 * `Date.parse` is not usable here: it accepts a superset of RFC3339 (bare
 * dates, month 13 rolled into the next year, "2026-02-30", offsets like
 * "+99:00"), so every field is range-checked against a real calendar instead.
 *
 * Fractional seconds are capped at nine digits (nanoseconds). Extra digits are
 * refused rather than rounded, so the accepted instant is unchanged.
 */

const RFC3339 =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:([Zz])|([+-])(\d{2}):(\d{2}))$/;

/** Nanosecond precision. Hostile extra digits are not a different instant. */
export const RFC3339_MAX_FRACTION_DIGITS = 9;

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

function calendarInstant(year: number, month: number, day: number, hour: number, minute: number, second: number): boolean {
  // A leap second is legal only at minute 59. An invalid digit produces NaN,
  // which fails the positive range tests (including the year and fraction).
  return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month) &&
    hour <= 23 && minute <= 59 && (second <= 59 || (second === 60 && minute === 59));
}

function decimalPair(s: string, index: number): number {
  const high = s.charCodeAt(index) - 48, low = s.charCodeAt(index + 1) - 48;
  return high >= 0 && high <= 9 && low >= 0 && low <= 9 ? high * 10 + low : NaN;
}

export function isRfc3339(s: unknown): s is string {
  if (typeof s !== "string") return false;
  // Standard ledger seconds and ISO milliseconds. Other precisions and
  // explicit offsets continue through the complete RFC3339 grammar below.
  if ((s.length === 20 || s.length === 24) && (s.endsWith("Z") || s.endsWith("z"))) {
    if (s[4] !== "-" || s[7] !== "-" || (s[10] !== "T" && s[10] !== "t") ||
        s[13] !== ":" || s[16] !== ":") return false;
    if (s.length === 24 && (s[19] !== "." || Number.isNaN(decimalPair(s, 20)) ||
        s.charCodeAt(22) < 48 || s.charCodeAt(22) > 57)) return false;
    return calendarInstant(decimalPair(s, 0) * 100 + decimalPair(s, 2), decimalPair(s, 5),
      decimalPair(s, 8), decimalPair(s, 11), decimalPair(s, 14), decimalPair(s, 17));
  }
  const m = RFC3339.exec(s);
  if (m === null) return false;
  if (!calendarInstant(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]))) return false;
  if ((m[7] ?? "").length > RFC3339_MAX_FRACTION_DIGITS) return false;

  const sign = m[9];
  if (sign !== undefined) {
    const offsetHour = Number(m[10]);
    const offsetMinute = Number(m[11]);
    if (offsetHour > 23) return false;
    if (offsetMinute > 59) return false;
    // "-00:00" means "offset unknown" in RFC3339 and is legal.
  }

  return true;
}


/** Canonical UTC spelling for lexical-safe storage and compare.
 * Offset-equivalent RFC3339 inputs map to one `...Z` form with nine nanos.
 * Leap second `:60` maps to nanosecond 999999999 of minute 59 (same as SQL).
 * Returns null when `isRfc3339` would reject, and also when shifting the
 * offset away carries the instant outside years 0001-9999: RFC3339 has no
 * spelling for those, so emitting one would hand callers a string their own
 * validators refuse. Rejecting fails closed instead.
 */
export function canonicalizeRfc3339Utc(s: string): string | null {
  if (!isRfc3339(s)) return null;
  const m = RFC3339.exec(s);
  if (m === null) return null;

  const second = Number(m[6]);
  const date = new Date(0);
  date.setUTCFullYear(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  date.setUTCHours(Number(m[4]), Number(m[5]), Math.min(second, 59), 0);
  let epochSecond = Math.trunc(date.getTime() / 1_000);

  const offsetSeconds = Number(m[10] ?? 0) * 3_600 + Number(m[11] ?? 0) * 60;
  if (m[9] === "+") epochSecond -= offsetSeconds;
  if (m[9] === "-") epochSecond += offsetSeconds;

  const nanos =
    second === 60
      ? 999_999_999
      : Number(((m[7] ?? "") + "000000000").slice(0, 9));
  if (!Number.isFinite(nanos)) return null;

  const utc = new Date(epochSecond * 1_000);
  const year = utc.getUTCFullYear();
  if (year < 1 || year > 9_999) return null;
  const yyyy = String(year).padStart(4, "0");
  const mm = String(utc.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(utc.getUTCDate()).padStart(2, "0");
  const hh = String(utc.getUTCHours()).padStart(2, "0");
  const mi = String(utc.getUTCMinutes()).padStart(2, "0");
  const ss = String(utc.getUTCSeconds()).padStart(2, "0");
  const frac = String(Math.trunc(nanos)).padStart(9, "0");
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}.${frac}Z`;
}
