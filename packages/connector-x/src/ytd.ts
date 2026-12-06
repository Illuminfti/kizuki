import { KizukiError, isPlainObject } from "@kizuki/core";

export const MAX_JSON_DEPTH = 64;
export const MAX_YTD_BYTES = 16 * 1024 * 1024;
export const NATIVE_ID = /^[0-9]{1,20}$/;
export const ARCHIVE_USERNAME = /^[A-Za-z0-9_]{1,64}$/;

const WRAPPER = /^\uFEFF?\s*window\.YTD\.([A-Za-z0-9_]+)\.part([0-9]+)\s*=\s*([\s\S]*?)\s*;?\s*$/u;
const ARCHIVE_DATE = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([0-9]{2}) ([0-9]{2}):([0-9]{2}):([0-9]{2}) ([+-])([0-9]{2})([0-9]{2}) ([0-9]{4})$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function archiveError(code: "misconfigured" | "parse_error" | "unavailable" | "not_supported", detail: string): KizukiError {
  return new KizukiError(code, `kizuki.import-x-archive: ${detail}`, { retryable: code === "unavailable" });
}
export function errorDetail(error: unknown): string {
  return error instanceof KizukiError ? error.message : "kizuki.import-x-archive: archive could not be inspected";
}
export function nativeId(value: unknown, field: string): string {
  if (typeof value !== "string" || !NATIVE_ID.test(value)) throw archiveError("parse_error", `${field} must be a native numeric X id`);
  return value;
}
export function userSubjectId(id: string): string { return `x:user:${nativeId(id, "account id")}`; }
export function postRecordId(id: string): string { return `post:${nativeId(id, "post id")}`; }

/** Parse X's archive timestamp without Date.parse normalization or rollover. */
export function parseArchiveDate(value: unknown): string {
  const invalid = () => archiveError("parse_error", "post created_at is missing or invalid");
  const match = typeof value === "string" ? ARCHIVE_DATE.exec(value) : null;
  if (match === null) throw invalid();
  const [, weekday, monthName, d, h, m, s, sign, oh, om, y] = match;
  const month = MONTHS.indexOf(monthName!);
  const [day, hour, minute, second, offsetHour, offsetMinute, year] = [d, h, m, s, oh, om, y].map(Number) as number[];
  if (month < 0 || year! < 2006 || hour! > 23 || minute! > 59 || second! > 59 || offsetHour! > 14 || offsetMinute! > 59 ||
    (offsetHour === 14 && offsetMinute !== 0) || (sign === "-" && offsetHour === 0 && offsetMinute === 0)) throw invalid();
  const local = new Date(Date.UTC(year!, month, day!, hour!, minute!, second!));
  if (local.getUTCFullYear() !== year || local.getUTCMonth() !== month || local.getUTCDate() !== day ||
    local.getUTCHours() !== hour || local.getUTCMinutes() !== minute || local.getUTCSeconds() !== second ||
    WEEKDAYS[local.getUTCDay()] !== weekday) throw invalid();
  const result = new Date(local.getTime() - (offsetHour! * 60 + offsetMinute!) * (sign === "+" ? 1 : -1) * 60_000);
  if (!Number.isFinite(result.getTime()) || result.getUTCFullYear() < 2006 || result.getUTCFullYear() > 9999) throw invalid();
  return result.toISOString();
}
export function jsonDepth(source: string): number {
  let depth = 0, maximum = 0, inString = false, escape = false;
  for (const char of source) {
    if (inString) {
      if (escape) escape = false;
      else if (char === "\\") escape = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{" || char === "[") maximum = Math.max(maximum, ++depth);
    else if (char === "}" || char === "]") { if (--depth < 0) return MAX_JSON_DEPTH + 1; }
  }
  return inString || depth !== 0 ? MAX_JSON_DEPTH + 1 : maximum;
}
export function parseYtd(source: string, expectedDataset: "account" | "tweets", expectedPart: number): unknown[] {
  const prefix = `${expectedDataset} part ${expectedPart}`;
  if (Buffer.byteLength(source, "utf8") > MAX_YTD_BYTES) throw archiveError("parse_error", `${prefix} exceeds ${MAX_YTD_BYTES} bytes`);
  const match = WRAPPER.exec(source);
  if (match === null || match[1] !== expectedDataset || !Number.isSafeInteger(expectedPart) || match[2] !== String(expectedPart)) {
    throw archiveError("parse_error", `${prefix} has an invalid archive wrapper`);
  }
  const json = match[3] ?? "";
  if (jsonDepth(json) > MAX_JSON_DEPTH) throw archiveError("parse_error", `${prefix} exceeds JSON depth ${MAX_JSON_DEPTH}`);
  let parsed: unknown;
  try { parsed = JSON.parse(json) as unknown; } catch { throw archiveError("parse_error", `${prefix} contains malformed JSON`); }
  if (!Array.isArray(parsed)) throw archiveError("parse_error", `${prefix} must contain an array`);
  return parsed;
}
export function requiredObject(value: unknown, field: string): Record<string, unknown> {
  if (!isPlainObject(value)) throw archiveError("parse_error", `${field} must be an object`);
  return value;
}
