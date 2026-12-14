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

export const SOCIAL_ARCHIVE_CONNECTOR_ID = "kizuki.import-social-archive" as const;
export const SOCIAL_ARCHIVE_CONSENT = "owner-selected-local-file" as const;
export const DEFAULT_MAX_SOCIAL_ARCHIVE_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_SOCIAL_ARCHIVE_RECORDS = 100_000;
export const DEFAULT_X_OWNER_SUBJECT_ID = "social-archive:x:self" as const;
export const DEFAULT_META_OWNER_SUBJECT_ID = "social-archive:meta:self" as const;

const MAX_PATH_BYTES = 4096;
const MAX_OWNER_SUBJECT_BYTES = 256;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const TEXT_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const ARCHIVE_SUFFIX = /\.(?:zip|tgz|tar|tar\.gz)$/i;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const YTD_WRAPPER = /^window\.YTD\.([A-Za-z0-9_]+)\.part([0-9]+)\s*=\s*([\s\S]*?)\s*;?\s*$/u;
const X_NATIVE_ID = /^[0-9]{1,20}$/;
const X_USERNAME = /^[A-Za-z0-9_]{1,64}$/;
const META_PLATFORMS = new Set(["meta", "facebook", "instagram"]);

export type MetaPlatform = "meta" | "facebook" | "instagram";

export type SocialArchiveRefusalCode =
  | "consent_required"
  | "invalid_observation"
  | "invalid_path"
  | "vault_boundary_violation"
  | "invalid_input"
  | "byte_limit"
  | "depth_limit"
  | "bound_exceeded"
  | "record_limit"
  | "invalid_wrapper"
  | "invalid_json"
  | "invalid_root"
  | "prototype_pollution"
  | "read_error";

export type SocialArchiveStatus = "ok" | "partial" | "refused";

export interface SocialArchiveParseOptions {
  observedAt: string;
  consent?: string;
  sourcePath?: string;
  maxBytes?: number;
  maxRecords?: number;
  ownerSubjectId?: string;
  accountId?: string;
  username?: string;
  platform?: MetaPlatform;
}

export interface SocialArchiveReceipt {
  connector_id: typeof SOCIAL_ARCHIVE_CONNECTOR_ID;
  dataset: string;
  input_sha256: string;
  input_bytes: number;
  records_seen: number;
  events_emitted: number;
  errors_count: number;
}

export interface SocialArchiveParseResult extends ImportParseResult {
  status: SocialArchiveStatus;
  code: "ok" | "partial" | SocialArchiveRefusalCode;
  reason?: string;
  receipt: SocialArchiveReceipt;
}

export type ArchivePathValidationResult =
  | { ok: true; normalized: string }
  | { ok: false; code: "invalid_path" | "vault_boundary_violation"; reason: string };

export interface PreparedSocialJson {
  parsed: unknown;
  observedAt: string;
  ownerSubjectId?: string;
  accountId?: string;
  username?: string;
  platform: MetaPlatform;
  maxRecords: number;
  inputSha256: string;
  inputBytes: number;
  archivePart?: number;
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

export function validateLocalArchivePath(filePath: unknown): ArchivePathValidationResult {
  if (typeof filePath !== "string" || filePath.length === 0) {
    return { ok: false, code: "invalid_path", reason: "archive path must be a non-empty string" };
  }
  if (filePath.length > MAX_PATH_BYTES || utf8Bytes(filePath) > MAX_PATH_BYTES) {
    return { ok: false, code: "invalid_path", reason: "archive path exceeds path length bound" };
  }
  if (CONTROL_CHARS.test(filePath) || !isLosslessUtf8(filePath)) {
    return { ok: false, code: "invalid_path", reason: "archive path contains invalid characters" };
  }
  const segments = filePath.split(/[/\\]/);
  if (segments.some((segment) => segment === "..")) {
    return { ok: false, code: "invalid_path", reason: "archive path must not contain traversal segments" };
  }
  if (segments.some((segment) => segment.toLowerCase() === ".kizuki")) {
    return {
      ok: false,
      code: "vault_boundary_violation",
      reason: "archive path must stay outside Kizuki vault directories",
    };
  }
  if (ARCHIVE_SUFFIX.test(filePath)) {
    return {
      ok: false,
      code: "invalid_path",
      reason: "extract the target JSON or JS file from the archive before importing",
    };
  }
  return { ok: true, normalized: filePath };
}

export function refuseSocialArchive(
  dataset: string,
  code: SocialArchiveRefusalCode,
  reason: string,
  stats: { inputSha256?: string; inputBytes?: number; recordsSeen?: number } = {},
): SocialArchiveParseResult {
  return {
    status: "refused",
    code,
    reason,
    events: [],
    errors: [{ location: ".", code, reason }],
    receipt: {
      connector_id: SOCIAL_ARCHIVE_CONNECTOR_ID,
      dataset,
      input_sha256: stats.inputSha256 ?? "",
      input_bytes: stats.inputBytes ?? 0,
      records_seen: stats.recordsSeen ?? 0,
      events_emitted: 0,
      errors_count: 1,
    },
  };
}

export function finishSocialArchive(
  dataset: string,
  events: CaptureEventInput[],
  errors: ImportRecordError[],
  stats: { inputSha256: string; inputBytes: number; recordsSeen: number },
): SocialArchiveParseResult {
  const partial = errors.length > 0;
  return {
    status: partial ? "partial" : "ok",
    code: partial ? "partial" : "ok",
    events,
    errors,
    receipt: {
      connector_id: SOCIAL_ARCHIVE_CONNECTOR_ID,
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
  | {
      ok: true;
      observedAt: string;
      ownerSubjectId?: string;
      accountId?: string;
      username?: string;
      platform: MetaPlatform;
      maxBytes: number;
      maxRecords: number;
    }
  | { ok: false; result: SocialArchiveParseResult } {
  if (!isPlainObject(options)) {
    return {
      ok: false,
      result: refuseSocialArchive(dataset, "consent_required", "import options with explicit consent are required"),
    };
  }
  if (options["consent"] !== SOCIAL_ARCHIVE_CONSENT) {
    return {
      ok: false,
      result: refuseSocialArchive(
        dataset,
        "consent_required",
        "explicit owner-selected local file consent is required",
      ),
    };
  }
  const observedAt = options["observedAt"];
  if (!isRfc3339(observedAt)) {
    return {
      ok: false,
      result: refuseSocialArchive(dataset, "invalid_observation", "observedAt must be a valid RFC3339 timestamp"),
    };
  }
  const sourcePath = options["sourcePath"];
  if (sourcePath !== undefined) {
    const checkedPath = validateLocalArchivePath(sourcePath);
    if (!checkedPath.ok) {
      return { ok: false, result: refuseSocialArchive(dataset, checkedPath.code, checkedPath.reason) };
    }
  }
  let maxBytes = DEFAULT_MAX_SOCIAL_ARCHIVE_BYTES;
  if (options["maxBytes"] !== undefined) {
    const v = options["maxBytes"];
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1 || v > MAX_EXPORT_BYTES) {
      return {
        ok: false,
        result: refuseSocialArchive(dataset, "invalid_input", "maxBytes must be a positive safe integer within bounds"),
      };
    }
    maxBytes = v;
  }
  let maxRecords = DEFAULT_MAX_SOCIAL_ARCHIVE_RECORDS;
  if (options["maxRecords"] !== undefined) {
    const v = options["maxRecords"];
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1 || v > MAX_RECORDS) {
      return {
        ok: false,
        result: refuseSocialArchive(
          dataset,
          "invalid_input",
          "maxRecords must be a positive safe integer within bounds",
        ),
      };
    }
    maxRecords = v;
  }
  let ownerSubjectId: string | undefined;
  if (options["ownerSubjectId"] !== undefined) {
    const v = options["ownerSubjectId"];
    if (
      typeof v !== "string" ||
      v.length === 0 ||
      v.trim() !== v ||
      utf8Bytes(v) > MAX_OWNER_SUBJECT_BYTES ||
      CONTROL_CHARS.test(v) ||
      !isLosslessUtf8(v)
    ) {
      return {
        ok: false,
        result: refuseSocialArchive(dataset, "invalid_input", "ownerSubjectId must be a bounded visible identifier"),
      };
    }
    ownerSubjectId = v;
  }
  let accountId: string | undefined;
  if (options["accountId"] !== undefined) {
    const v = options["accountId"];
    if (typeof v !== "string" || !X_NATIVE_ID.test(v)) {
      return {
        ok: false,
        result: refuseSocialArchive(dataset, "invalid_input", "accountId must be a numeric X account identifier"),
      };
    }
    accountId = v;
  }
  let username: string | undefined;
  if (options["username"] !== undefined) {
    const rawUser = options["username"];
    if (typeof rawUser !== "string") {
      return {
        ok: false,
        result: refuseSocialArchive(dataset, "invalid_input", "username must be a valid X handle"),
      };
    }
    const stripped = rawUser.startsWith("@") ? rawUser.slice(1) : rawUser;
    if (!X_USERNAME.test(stripped)) {
      return {
        ok: false,
        result: refuseSocialArchive(dataset, "invalid_input", "username must be a valid X handle"),
      };
    }
    username = stripped;
  }
  let platform: MetaPlatform = "meta";
  if (options["platform"] !== undefined) {
    const v = options["platform"];
    if (typeof v !== "string" || !META_PLATFORMS.has(v)) {
      return {
        ok: false,
        result: refuseSocialArchive(dataset, "invalid_input", "platform must be meta, facebook, or instagram"),
      };
    }
    platform = v as MetaPlatform;
  }
  return {
    ok: true,
    observedAt,
    ...(ownerSubjectId !== undefined ? { ownerSubjectId } : {}),
    ...(accountId !== undefined ? { accountId } : {}),
    ...(username !== undefined ? { username } : {}),
    platform,
    maxBytes,
    maxRecords,
  };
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
      stack.push({ value: (val as Record<string, unknown>)[key], depth: current.depth + 1 });
    }
  }
  return { ok: true };
}

export function prepareSocialJson(
  rawText: unknown,
  options: SocialArchiveParseOptions,
  dataset: string,
  ytdDatasets?: readonly string[],
): { ok: true; value: PreparedSocialJson } | { ok: false; result: SocialArchiveParseResult } {
  const checkedOpts = validateOptions(options, dataset);
  if (!checkedOpts.ok) return checkedOpts;

  if (typeof rawText !== "string") {
    return { ok: false, result: refuseSocialArchive(dataset, "invalid_input", "export input must be a UTF-8 string") };
  }
  if (rawText.length > checkedOpts.maxBytes) {
    return {
      ok: false,
      result: refuseSocialArchive(dataset, "byte_limit", `export exceeds ${checkedOpts.maxBytes} UTF-8 byte limit`),
    };
  }
  const bytes = Buffer.from(rawText, "utf8");
  if (bytes.byteLength > checkedOpts.maxBytes) {
    return {
      ok: false,
      result: refuseSocialArchive(dataset, "byte_limit", `export exceeds ${checkedOpts.maxBytes} UTF-8 byte limit`, {
        inputBytes: bytes.byteLength,
      }),
    };
  }
  if (bytes.toString("utf8") !== rawText) {
    return {
      ok: false,
      result: refuseSocialArchive(
        dataset,
        "invalid_input",
        "export input must be lossless UTF-8 without lone surrogates",
        { inputBytes: bytes.byteLength },
      ),
    };
  }

  const inputSha256 = sha256Hex(bytes);
  const inputBytes = bytes.byteLength;
  const trimmed = (rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText).trim();

  let jsonBody = trimmed;
  let archivePart: number | undefined;
  if (ytdDatasets !== undefined && ytdDatasets.length > 0 && !trimmed.startsWith("[")) {
    const match = YTD_WRAPPER.exec(trimmed);
    if (match === null) {
      return {
        ok: false,
        result: refuseSocialArchive(
          dataset,
          "invalid_wrapper",
          `expected JSON array or window.YTD.(${ytdDatasets.join("|")}).partN = [...] wrapper`,
          { inputSha256, inputBytes },
        ),
      };
    }
    const foundDataset = match[1] ?? "";
    const partText = match[2] ?? "";
    const partNumber = Number(partText);
    if (!ytdDatasets.includes(foundDataset) || !Number.isSafeInteger(partNumber) || partNumber < 0) {
      return {
        ok: false,
        result: refuseSocialArchive(
          dataset,
          "invalid_wrapper",
          `YTD wrapper dataset "${foundDataset}" does not match expected ${ytdDatasets.join("/")}`,
          { inputSha256, inputBytes },
        ),
      };
    }
    archivePart = partNumber;
    jsonBody = match[3] ?? "";
  }

  if (jsonNestingDepth(jsonBody) > MAX_JSON_DEPTH) {
    return {
      ok: false,
      result: refuseSocialArchive(dataset, "depth_limit", `JSON nesting exceeds ${MAX_JSON_DEPTH}`, {
        inputSha256,
        inputBytes,
      }),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonBody) as unknown;
  } catch {
    return {
      ok: false,
      result: refuseSocialArchive(dataset, "invalid_json", "export text is not valid JSON", {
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
      result: refuseSocialArchive(dataset, safeTree.code, safeTree.reason, {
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
      ...(checkedOpts.ownerSubjectId !== undefined ? { ownerSubjectId: checkedOpts.ownerSubjectId } : {}),
      ...(checkedOpts.accountId !== undefined ? { accountId: checkedOpts.accountId } : {}),
      ...(checkedOpts.username !== undefined ? { username: checkedOpts.username } : {}),
      platform: checkedOpts.platform,
      maxRecords: checkedOpts.maxRecords,
      inputSha256,
      inputBytes,
      ...(archivePart !== undefined ? { archivePart } : {}),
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

export async function readConsentedArchiveFile(
  filePath: string,
  options: SocialArchiveParseOptions,
  dataset: string,
): Promise<{ ok: true; text: string } | { ok: false; result: SocialArchiveParseResult }> {
  const checkedOpts = validateOptions({ ...options, sourcePath: filePath }, dataset);
  if (!checkedOpts.ok) return checkedOpts;

  try {
    await assertFileOutsideVault(filePath);
  } catch (error) {
    return {
      ok: false,
      result: refuseSocialArchive(dataset, "vault_boundary_violation", errorMessage(error)),
    };
  }

  try {
    const file = await readBoundedUtf8File(filePath, SOCIAL_ARCHIVE_CONNECTOR_ID, checkedOpts.maxBytes, dataset);
    return { ok: true, text: file.text };
  } catch (error) {
    const msg = errorMessage(error);
    const code: SocialArchiveRefusalCode = msg.includes("import limit") ? "byte_limit" : "read_error";
    return { ok: false, result: refuseSocialArchive(dataset, code, msg) };
  }
}
