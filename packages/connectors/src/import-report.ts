import { HealthReport } from "@kizuki/core";
import type { CaptureEventInput } from "@kizuki/core";
import { compareStrings, sanitizeHealthDetail } from "./util";

export interface ImportRecordError {
  location: string;
  code: string;
  reason: string;
}

export interface ImportParseResult {
  events: CaptureEventInput[];
  errors: ImportRecordError[];
}

export const MAX_REPORTED_ERRORS = 32;

export function summarizeImportErrors(errors: readonly ImportRecordError[]): string {
  const counts = new Map<string, number>();
  for (const error of errors) counts.set(error.code, (counts.get(error.code) ?? 0) + 1);
  const parts = [...counts.entries()].sort(([a], [b]) => compareStrings(a, b)).map(([code, count]) => `${code}=${count}`);
  const extra = errors.length > MAX_REPORTED_ERRORS ? `; truncated=${errors.length - MAX_REPORTED_ERRORS}` : "";
  return `${errors.length} record errors (${parts.join(" ")}${extra})`;
}

export function importHealthReport(opts: {
  checked_at: string;
  events: number;
  errors: readonly ImportRecordError[];
  truncated?: boolean;
}): HealthReport {
  const parts = [`records=${opts.events}`];
  if (opts.errors.length > 0) parts.push(summarizeImportErrors(opts.errors));
  if (opts.truncated === true) parts.push("scan truncated");
  return new HealthReport({
    state: opts.errors.length > 0 || opts.truncated === true ? "degraded" : "ok",
    checked_at: opts.checked_at,
    detail: sanitizeHealthDetail(parts.join("; ")),
  });
}

export function misconfiguredHealth(checked_at: string, detail: string): HealthReport {
  return new HealthReport({ state: "misconfigured", checked_at, detail: sanitizeHealthDetail(detail) });
}
