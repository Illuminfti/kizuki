import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import {
  HealthReport,
  MAX_SYNC_BATCH_BYTES,
  MAX_SYNC_BATCH_EVENTS,
  isPlainObject,
} from "@kizuki/core";
import type { CaptureEventInput, Cursor, PurgePlan, SyncBatch } from "@kizuki/core";
import { KizukiError } from "./errors";

export const MAX_EXPORT_BYTES = 256 * 1024 * 1024;
export const MAX_RECORDS = 1_000_000;
export const MAX_RECORD_BYTES = 1024 * 1024;
export const MAX_JSON_DEPTH = 64;
export const FIXTURE_OBSERVED_AT = "2026-01-01T00:00:00.000Z";

const MAX_UNIX_SECONDS = 2 ** 40;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const HEALTH_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;
const MAX_HEALTH_DETAIL = 256;
const BIDI_CONTROLS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export function sanitizeHealthDetail(detail: string): string {
  const cleaned = detail.replace(HEALTH_CONTROL_CHARS, "?");
  return cleaned.length <= MAX_HEALTH_DETAIL ? cleaned : cleaned.slice(0, MAX_HEALTH_DETAIL);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export function fitsUtf8(value: string, maxBytes: number): boolean {
  return value.length <= maxBytes && utf8Bytes(value) <= maxBytes;
}

export function isNonNegSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function misconfiguredError(connectorId: string, detail: string, cause?: unknown): KizukiError {
  return new KizukiError("misconfigured", `${connectorId}: ${detail}`, cause === undefined ? undefined : { cause });
}

export function requirePathConfig(config: unknown, connectorId: string): string {
  if (!isPlainObject(config) || typeof config["path"] !== "string" || config["path"].length === 0) {
    throw misconfiguredError(connectorId, "config.path must be a non-empty string");
  }
  return config["path"];
}

export async function pathHealth(path: string, expected: "file" | "directory"): Promise<HealthReport> {
  const checked_at = new Date().toISOString();
  try {
    const info = await stat(path);
    const matches = expected === "file" ? info.isFile() : info.isDirectory();
    return new HealthReport({
      state: matches ? "ok" : "misconfigured",
      checked_at,
      ...(!matches ? { detail: `path is not a ${expected}` } : {}),
    });
  } catch {
    return new HealthReport({ state: "misconfigured", checked_at, detail: "cannot access configured path" });
  }
}

export async function probeHealth(check: () => Promise<void>): Promise<HealthReport> {
  const checked_at = new Date().toISOString();
  try {
    await check();
    return new HealthReport({ state: "ok", checked_at });
  } catch (error) {
    return new HealthReport({ state: "misconfigured", checked_at, detail: sanitizeHealthDetail(errorMessage(error)) });
  }
}

export async function readUtf8(path: string, connectorId: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    throw misconfiguredError(connectorId, `cannot read ${path}: ${errorMessage(error)}`, error);
  }
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function jsonNestingDepth(source: string): number {
  let depth = 0;
  let max = 0;
  let inString = false;
  let escape = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (inString) {
      if (escape) escape = false;
      else if (char === "\\") escape = true;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === "{" || char === "[") {
      if (++depth > max) max = depth;
    } else if ((char === "}" || char === "]") && depth > 0) {
      depth -= 1;
    }
  }
  return max;
}

export function parseJsonArray(source: string, label: string, maxRecords = MAX_RECORDS): unknown[] {
  if (jsonNestingDepth(source) > MAX_JSON_DEPTH) {
    throw new KizukiError("parse_error", `${label}: JSON nesting exceeds ${MAX_JSON_DEPTH}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source) as unknown;
  } catch (error) {
    throw new KizukiError("parse_error", `${label}: malformed JSON`, { cause: error });
  }
  if (!Array.isArray(parsed)) throw new KizukiError("parse_error", `${label}: expected a JSON array`);
  if (parsed.length > maxRecords) {
    throw new KizukiError("parse_error", `${label}: export holds more than ${maxRecords} records`);
  }
  return parsed;
}

export function parseJsonObjectCursor(
  cursor: Cursor,
  connectorId: string,
  malformedMessage = `${connectorId}: malformed cursor`,
  nonObjectMessage = malformedMessage,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(cursor) as unknown;
  } catch (error) {
    throw new KizukiError("parse_error", malformedMessage, { cause: error });
  }
  if (!isPlainObject(parsed)) throw new KizukiError("parse_error", nonObjectMessage);
  return parsed;
}

export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function unixSecondsToIso(value: unknown, where: string): string {
  const seconds =
    typeof value === "string" && /^\d+$/.test(value) ? Number(value)
    : typeof value === "number" && Number.isFinite(value) ? value
    : undefined;
  if (seconds === undefined || seconds <= 0 || seconds >= MAX_UNIX_SECONDS) {
    throw new KizukiError("parse_error", `${where}: invalid unix timestamp`);
  }
  return new Date(seconds * 1000).toISOString();
}

export function isoToRfc3339(value: unknown, where: string): string {
  if (typeof value === "string" && Number.isFinite(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  throw new KizukiError("parse_error", `${where}: invalid timestamp`);
}

export function safeFilename(name: string): string | null {
  if (
    name.length === 0 || name.length > 255 ||
    name === "." || name === ".." ||
    name.includes("/") || name.includes("\\") ||
    basename(name) !== name || name.startsWith("-") ||
    CONTROL_CHARACTERS.test(name)
  ) return null;
  return name;
}

export function subjectName(name: string): string {
  return name.normalize("NFC").replace(BIDI_CONTROLS, "").trim();
}

export function subjectSlug(name: string): string {
  const slug = subjectName(name)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 128);
  return slug.length > 0 ? slug : "unknown";
}

export function numberRepeats(ids: readonly string[]): string[] {
  const taken = new Set(ids);
  const seen = new Map<string, number>();
  const resume = new Map<string, number>();
  return ids.map((id) => {
    const count = (seen.get(id) ?? 0) + 1;
    seen.set(id, count);
    if (count === 1) return id;
    let suffix = Math.max(count, resume.get(id) ?? 0);
    while (taken.has(`${id}#${suffix}`)) suffix += 1;
    const numbered = `${id}#${suffix}`;
    resume.set(id, suffix + 1);
    taken.add(numbered);
    return numbered;
  });
}

export function requireKnownKeys(config: unknown, connectorId: string, allowed: readonly string[]): void {
  if (!isPlainObject(config)) return;
  for (const key of Object.keys(config)) {
    if (!allowed.includes(key)) throw misconfiguredError(connectorId, `unknown config key ${key}`);
  }
}

export function takeSyncPage(
  events: readonly CaptureEventInput[],
  opts: {
    start?: number | undefined;
    maxEvents?: number | undefined;
    maxBytes?: number | undefined;
    singleEventError?: string | undefined;
  } = {},
): { page: CaptureEventInput[]; next: number } {
  const start = opts.start ?? 0;
  const maxEvents = opts.maxEvents ?? MAX_SYNC_BATCH_EVENTS;
  const maxBytes = opts.maxBytes ?? MAX_SYNC_BATCH_BYTES;
  const page: CaptureEventInput[] = [];
  let bytes = 2;
  for (let index = start; index < events.length; index += 1) {
    const event = events[index];
    if (event === undefined) break;
    const extra = utf8Bytes(JSON.stringify(event)) + (page.length === 0 ? 0 : 1);
    if (page.length === 0 && opts.singleEventError !== undefined && bytes + extra > maxBytes) {
      throw new KizukiError("parse_error", opts.singleEventError);
    }
    if (page.length > 0 && (page.length >= maxEvents || bytes + extra > maxBytes)) {
      return { page, next: index };
    }
    page.push(event);
    bytes += extra;
  }
  return { page, next: events.length };
}

export interface ExportSnapshotIdentity {
  sha256: string;
  size: number;
}

export function pageExportSnapshot(
  events: readonly CaptureEventInput[],
  identity: ExportSnapshotIdentity,
  cursor: Cursor | null,
  opts: { schema: string; connectorId: string; rejectTerminalCursor?: boolean; singleEventError?: string },
): SyncBatch {
  let start = 0;
  if (cursor !== null) {
    const parsed = parseJsonObjectCursor(cursor, opts.connectorId);
    const exported = parsed["export"];
    const after = parsed["after"];
    if (
      !isPlainObject(exported) ||
      parsed["schema"] !== opts.schema ||
      parsed["connector_id"] !== opts.connectorId ||
      typeof exported["sha256"] !== "string" ||
      !isNonNegSafeInt(exported["size"]) ||
      !isNonNegSafeInt(after)
    ) {
      throw new KizukiError("parse_error", `${opts.connectorId}: malformed cursor`);
    }
    const sameSnapshot = exported["sha256"] === identity.sha256 && exported["size"] === identity.size;
    if (sameSnapshot && opts.rejectTerminalCursor && after >= events.length) {
      throw new KizukiError("parse_error", `${opts.connectorId}: malformed cursor`);
    }
    start = sameSnapshot ? after : 0;
  }
  if (start >= events.length) return { events: [], cursor: null };
  const { page, next } = takeSyncPage(events, { start, singleEventError: opts.singleEventError });
  return {
    events: page,
    cursor: next < events.length
      ? JSON.stringify({ schema: opts.schema, connector_id: opts.connectorId, export: identity, after: next })
      : null,
  };
}

export function planUnreachablePurge(subject_id: string, events: readonly CaptureEventInput[]): PurgePlan {
  return {
    subject_id,
    complete: true,
    source_record_ids: [],
    unreachable_source_record_ids: events
      .filter((event) => event.subjects.some((subject) => subject.subject_id === subject_id))
      .map((event) => event.source_record_id)
      .sort(compareStrings),
  };
}

const MEDIA_TYPES: Readonly<Record<string, string>> = Object.freeze({
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif",
  webp: "image/webp", heic: "image/heic", mp4: "video/mp4", "3gp": "video/3gpp",
  mov: "video/quicktime", mp3: "audio/mpeg", opus: "audio/ogg", ogg: "audio/ogg",
  m4a: "audio/mp4", aac: "audio/aac", pdf: "application/pdf", vcf: "text/vcard",
  txt: "text/plain", html: "text/html", md: "text/markdown",
});

export function mediaTypeFor(filename: string): string {
  const dot = filename.lastIndexOf(".");
  const ext = dot === -1 ? "" : filename.slice(dot + 1).toLowerCase();
  return Object.hasOwn(MEDIA_TYPES, ext) ? MEDIA_TYPES[ext]! : "application/octet-stream";
}
