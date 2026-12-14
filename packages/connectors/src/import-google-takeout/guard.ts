import { isPlainObject, isRfc3339 } from "@kizuki/core";
import type { CaptureEventInput } from "@kizuki/core";
import type { ImportParseResult, ImportRecordError } from "../import-report";
import { readBoundedUtf8File } from "../read";
import { sha256Hex } from "../source-id";
import {
  MAX_EXPORT_BYTES,
  MAX_JSON_DEPTH,
  MAX_RECORDS,
  errorMessage,
  jsonNestingDepth,
  utf8Bytes,
} from "../util";
import { assertFileOutsideVault } from "../vault-boundary";

export const GOOGLE_TAKEOUT_CONNECTOR_ID = "kizuki.import-google-takeout" as const;
export const GOOGLE_TAKEOUT_CONSENT = "owner-selected-local-file" as const;
export const DEFAULT_MAX_GOOGLE_TAKEOUT_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_GOOGLE_TAKEOUT_RECORDS = 100_000;
export const DEFAULT_GOOGLE_TAKEOUT_OWNER_SUBJECT_ID = "google-takeout:self" as const;

const MAX_PATH_BYTES = 4096;
const MAX_OWNER_SUBJECT_BYTES = 256;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const TEXT_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const ARCHIVE_SUFFIX = /\.(?:zip|tgz|tar|tar\.gz)$/i;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type GoogleTakeoutRefusalCode =
  | "consent_required"
  | "invalid_observation"
  | "invalid_path"
  | "vault_boundary_violation"
  | "invalid_input"
  | "byte_limit"
  | "depth_limit"
  | "bound_exceeded"
  | "record_limit"
  | "invalid_json"
  | "invalid_root"
  | "prototype_pollution"
  | "read_error";

export type GoogleTakeoutStatus = "ok" | "partial" | "refused";

export interface GoogleTakeoutParseOptions {
  observedAt: string;
  consent?: string;
  sourcePath?: string;
  maxBytes?: number;
  maxRecords?: number;
  ownerSubjectId?: string;
}

export interface GoogleTakeoutReceipt {
  connector_id: typeof GOOGLE_TAKEOUT_CONNECTOR_ID;
  dataset: string;
  input_sha256: string;
  input_bytes: number;
  records_seen: number;
  events_emitted: number;
  errors_count: number;
}

export interface GoogleTakeoutParseResult extends ImportParseResult {
  status: GoogleTakeoutStatus;
  code: "ok" | "partial" | GoogleTakeoutRefusalCode;
  reason?: string;
  receipt: GoogleTakeoutReceipt;
}

export type PathValidationResult =
  | { ok: true; normalized: string }
  | { ok: false; code: "invalid_path" | "vault_boundary_violation"; reason: string };

export interface PreparedTakeoutJson {
  parsed: unknown;
  observedAt: string;
  ownerSubjectId: string;
  maxRecords: number;
  inputSha256: string;
  inputBytes: number;
}

export function isLosslessUtf8(value: string): boolean {
  return Buffer.from(value, "utf8").toString("utf8") === value;
}

export function truncateUtf8(value: string, maxBytes: number): string {
  if (utf8Bytes(value) <= maxBytes) return value;
  let result = "";
  let bytes = 0;
  for (const ch of value) {
    const size = utf8Bytes(ch);
    if (bytes + size > maxBytes) break;
    result += ch;
    bytes += size;
  }
  return result;
}

export function validateLocalExportPath(filePath: unknown): PathValidationResult {
  if (typeof filePath !== "string" || filePath.length === 0) {
    return { ok: false, code: "invalid_path", reason: "export path must be a non-empty string" };
  }
  if (filePath.length > MAX_PATH_BYTES || utf8Bytes(filePath) > MAX_PATH_BYTES) {
    return { ok: false, code: "invalid_path", reason: "export path exceeds path length bound" };
  }
  if (CONTROL_CHARS.test(filePath) || !isLosslessUtf8(filePath)) {
    return { ok: false, code: "invalid_path", reason: "export path contains invalid characters" };
  }
  const segments = filePath.split(/[/\\]/);
  if (segments.some((segment) => segment === "..")) {
    return { ok: false, code: "invalid_path", reason: "export path must not contain traversal segments" };
  }
  if (segments.some((segment) => segment.toLowerCase() === ".kizuki")) {
    return {
      ok: false,
      code: "vault_boundary_violation",
      reason: "export path must stay outside Kizuki vault directories",
    };
  }
  if (ARCHIVE_SUFFIX.test(filePath)) {
    return {
      ok: false,
      code: "invalid_path",
      reason: "extract the target JSON file from the Takeout archive before importing",
    };
  }
  return { ok: true, normalized: filePath };
}

export function refuseTakeout(
  dataset: string,
  code: GoogleTakeoutRefusalCode,
  reason: string,
  stats: { inputSha256?: string; inputBytes?: number; recordsSeen?: number } = {},
): GoogleTakeoutParseResult {
  return {
    status: "refused",
    code,
    reason,
    events: [],
    errors: [{ location: ".", code, reason }],
    receipt: {
      connector_id: GOOGLE_TAKEOUT_CONNECTOR_ID,
      dataset,
      input_sha256: stats.inputSha256 ?? "",
      input_bytes: stats.inputBytes ?? 0,
      records_seen: stats.recordsSeen ?? 0,
      events_emitted: 0,
      errors_count: 1,
    },
  };
}

export function finishTakeout(
  dataset: string,
  events: CaptureEventInput[],
  errors: ImportRecordError[],
  stats: { inputSha256: string; inputBytes: number; recordsSeen: number },
): GoogleTakeoutParseResult {
  const partial = errors.length > 0;
  return {
    status: partial ? "partial" : "ok",
    code: partial ? "partial" : "ok",
    events,
    errors,
    receipt: {
      connector_id: GOOGLE_TAKEOUT_CONNECTOR_ID,
      dataset,
      input_sha256: stats.inputSha256,
      input_bytes: stats.inputBytes,
      records_seen: stats.recordsSeen,
      events_emitted: events.length,
      errors_count: errors.length,
    },
  };
}

function validateOptions(
  options: unknown,
  dataset: string,
):
  | { ok: true; observedAt: string; ownerSubjectId: string; maxBytes: number; maxRecords: number }
  | { ok: false; result: GoogleTakeoutParseResult } {
  if (!isPlainObject(options)) {
    return { ok: false, result: refuseTakeout(dataset, "consent_required", "import options with explicit consent are required") };
  }
  if (options["consent"] !== GOOGLE_TAKEOUT_CONSENT) {
    return {
      ok: false,
      result: refuseTakeout(dataset, "consent_required", "explicit owner-selected local file consent is required"),
    };
  }
  const observedAt = options["observedAt"];
  if (!isRfc3339(observedAt)) {
    return { ok: false, result: refuseTakeout(dataset, "invalid_observation", "observedAt must be a valid RFC3339 timestamp") };
  }
  const sourcePath = options["sourcePath"];
  if (sourcePath !== undefined) {
    const checkedPath = validateLocalExportPath(sourcePath);
    if (!checkedPath.ok) {
      return { ok: false, result: refuseTakeout(dataset, checkedPath.code, checkedPath.reason) };
    }
  }
  const rawMaxBytes = options["maxBytes"];
  let maxBytes = DEFAULT_MAX_GOOGLE_TAKEOUT_BYTES;
  if (rawMaxBytes !== undefined) {
    if (
      typeof rawMaxBytes !== "number" ||
      !Number.isSafeInteger(rawMaxBytes) ||
      rawMaxBytes < 1 ||
      rawMaxBytes > MAX_EXPORT_BYTES
    ) {
      return { ok: false, result: refuseTakeout(dataset, "invalid_input", "maxBytes must be a positive safe integer within export bounds") };
    }
    maxBytes = rawMaxBytes;
  }
  const rawMaxRecords = options["maxRecords"];
  let maxRecords = DEFAULT_MAX_GOOGLE_TAKEOUT_RECORDS;
  if (rawMaxRecords !== undefined) {
    if (
      typeof rawMaxRecords !== "number" ||
      !Number.isSafeInteger(rawMaxRecords) ||
      rawMaxRecords < 1 ||
      rawMaxRecords > MAX_RECORDS
    ) {
      return { ok: false, result: refuseTakeout(dataset, "invalid_input", "maxRecords must be a positive safe integer within record bounds") };
    }
    maxRecords = rawMaxRecords;
  }
  const rawOwner = options["ownerSubjectId"];
  let ownerSubjectId: string = DEFAULT_GOOGLE_TAKEOUT_OWNER_SUBJECT_ID;
  if (rawOwner !== undefined) {
    if (
      typeof rawOwner !== "string" ||
      rawOwner.length === 0 ||
      rawOwner.trim() !== rawOwner ||
      utf8Bytes(rawOwner) > MAX_OWNER_SUBJECT_BYTES ||
      CONTROL_CHARS.test(rawOwner) ||
      !isLosslessUtf8(rawOwner)
    ) {
      return { ok: false, result: refuseTakeout(dataset, "invalid_input", "ownerSubjectId must be a bounded visible identifier") };
    }
    ownerSubjectId = rawOwner;
  }
  return { ok: true, observedAt, ownerSubjectId, maxBytes, maxRecords };
}

function checkSafeJsonTree(
  root: unknown,
  maxNodes: number,
  maxDepth: number,
): { ok: true } | { ok: false; code: "prototype_pollution" | "bound_exceeded" | "depth_limit" | "invalid_input"; reason: string } {
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  let nodes = 0;
  while (stack.length > 0) {
    const current = stack.pop()!;
    nodes += 1;
    if (nodes > maxNodes) {
      return { ok: false, code: "bound_exceeded", reason: "JSON payload exceeds node count bound" };
    }
    if (current.depth > maxDepth) {
      return { ok: false, code: "depth_limit", reason: `JSON nesting exceeds ${maxDepth}` };
    }
    const val = current.value;
    if (typeof val === "string") {
      if (!isLosslessUtf8(val)) {
        return { ok: false, code: "invalid_input", reason: "JSON string contains unpaired surrogate code units" };
      }
      continue;
    }
    if (val === null || typeof val !== "object") continue;
    if (Array.isArray(val)) {
      for (let i = val.length - 1; i >= 0; i -= 1) {
        stack.push({ value: val[i], depth: current.depth + 1 });
      }
      continue;
    }
    const keys = Reflect.ownKeys(val);
    for (const key of keys) {
      if (typeof key !== "string") {
        return { ok: false, code: "invalid_input", reason: "JSON object contains non-string key" };
      }
      if (FORBIDDEN_KEYS.has(key)) {
        return { ok: false, code: "prototype_pollution", reason: `forbidden object key "${key}" rejected` };
      }
      if (!isLosslessUtf8(key)) {
        return { ok: false, code: "invalid_input", reason: "JSON object key contains unpaired surrogate code units" };
      }
      const child = (val as Record<string, unknown>)[key];
      stack.push({ value: child, depth: current.depth + 1 });
    }
  }
  return { ok: true };
}

export function prepareTakeoutJson(
  jsonText: unknown,
  options: GoogleTakeoutParseOptions,
  dataset: string,
): { ok: true; value: PreparedTakeoutJson } | { ok: false; result: GoogleTakeoutParseResult } {
  const checkedOpts = validateOptions(options, dataset);
  if (!checkedOpts.ok) return checkedOpts;

  if (typeof jsonText !== "string") {
    return { ok: false, result: refuseTakeout(dataset, "invalid_input", "export input must be a UTF-8 string") };
  }
  if (jsonText.length > checkedOpts.maxBytes) {
    return {
      ok: false,
      result: refuseTakeout(dataset, "byte_limit", `export exceeds ${checkedOpts.maxBytes} UTF-8 byte limit`),
    };
  }
  const bytes = Buffer.from(jsonText, "utf8");
  if (bytes.byteLength > checkedOpts.maxBytes) {
    return {
      ok: false,
      result: refuseTakeout(dataset, "byte_limit", `export exceeds ${checkedOpts.maxBytes} UTF-8 byte limit`, {
        inputBytes: bytes.byteLength,
      }),
    };
  }
  if (bytes.toString("utf8") !== jsonText) {
    return {
      ok: false,
      result: refuseTakeout(dataset, "invalid_input", "export input must be lossless UTF-8 without lone surrogates", {
        inputBytes: bytes.byteLength,
      }),
    };
  }

  const inputSha256 = sha256Hex(bytes);
  const inputBytes = bytes.byteLength;
  const clean = jsonText.startsWith("\uFEFF") ? jsonText.slice(1) : jsonText;

  if (jsonNestingDepth(clean) > MAX_JSON_DEPTH) {
    return {
      ok: false,
      result: refuseTakeout(dataset, "depth_limit", `JSON nesting exceeds ${MAX_JSON_DEPTH}`, {
        inputSha256,
        inputBytes,
      }),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(clean) as unknown;
  } catch {
    return {
      ok: false,
      result: refuseTakeout(dataset, "invalid_json", "export text is not valid JSON", {
        inputSha256,
        inputBytes,
      }),
    };
  }

  const maxNodes = Math.min(2_000_000, Math.max(10_000, checkedOpts.maxRecords * 64));
  const safeTree = checkSafeJsonTree(parsed, maxNodes, MAX_JSON_DEPTH);
  if (!safeTree.ok) {
    return {
      ok: false,
      result: refuseTakeout(dataset, safeTree.code, safeTree.reason, {
        inputSha256,
        inputBytes,
      }),
    };
  }

  return {
    ok: true,
    value: {
      parsed,
      observedAt: checkedOpts.observedAt,
      ownerSubjectId: checkedOpts.ownerSubjectId,
      maxRecords: checkedOpts.maxRecords,
      inputSha256,
      inputBytes,
    },
  };
}

export function boundedText(value: unknown, maxBytes: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxBytes || utf8Bytes(trimmed) > maxBytes) return undefined;
  if (TEXT_CONTROL_CHARS.test(trimmed) || !isLosslessUtf8(trimmed)) return undefined;
  return trimmed;
}

export function safeHttpUrl(value: unknown, maxBytes = 8192): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > maxBytes || utf8Bytes(value) > maxBytes) {
    return undefined;
  }
  if (CONTROL_CHARS.test(value) || !isLosslessUtf8(value)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
  if (parsed.username !== "" || parsed.password !== "") return undefined;
  return value;
}

export async function readConsentedTakeoutFile(
  filePath: string,
  options: GoogleTakeoutParseOptions,
  dataset: string,
): Promise<{ ok: true; text: string } | { ok: false; result: GoogleTakeoutParseResult }> {
  const checkedOpts = validateOptions({ ...options, sourcePath: filePath }, dataset);
  if (!checkedOpts.ok) return checkedOpts;

  try {
    await assertFileOutsideVault(filePath);
  } catch (error) {
    return {
      ok: false,
      result: refuseTakeout(dataset, "vault_boundary_violation", errorMessage(error)),
    };
  }

  try {
    const file = await readBoundedUtf8File(filePath, GOOGLE_TAKEOUT_CONNECTOR_ID, checkedOpts.maxBytes, dataset);
    return { ok: true, text: file.text };
  } catch (error) {
    const msg = errorMessage(error);
    const code: GoogleTakeoutRefusalCode = msg.includes("import limit") ? "byte_limit" : "read_error";
    return { ok: false, result: refuseTakeout(dataset, code, msg) };
  }
}
