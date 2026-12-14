import { randomBytes } from "node:crypto";
import { isPlainObject, isStringIn, omitUndefined } from "./db";

export const MEMT_PROTOCOL_VERSION = "memt-http-v1" as const;
export const MEMT_SNAPSHOT_FORMAT = "memt-memory-v1" as const;
export const MEMT_DEFAULT_CHUNK_TOKENS = 2048;
export const MEMT_LEASE_MIN_TTL_S = 1;
export const MEMT_LEASE_MAX_TTL_S = 3600;

export const MEMT_MODEL_FAMILIES = ["memt-nano", "memt-flash", "memt-pro"] as const;
export type MemTModelFamily = (typeof MEMT_MODEL_FAMILIES)[number];

export const MEMT_COMMIT_CHUNK_POLICIES = ["atomic", "global", "tail"] as const;
export type MemTCommitChunkPolicy = (typeof MEMT_COMMIT_CHUNK_POLICIES)[number];

export const MEMT_CONTROL_ACTIONS = [
  "create", "acquire", "renew", "release", "begin", "publish",
  "abort", "export", "import", "memory_read", "inspect", "close",
] as const;
export type MemTControlAction = (typeof MEMT_CONTROL_ACTIONS)[number];

export type MemTErrorStage =
  | "identity" | "capabilities" | "control" | "query" | "commit"
  | "begin" | "publish" | "abort" | "export" | "import" | "recover" | "transport";

export interface MemTClientErrorOptions {
  readonly status?: number;
  readonly code?: string;
  readonly uncertain?: boolean;
  readonly stage: MemTErrorStage;
  readonly transaction?: string;
  readonly answer?: string;
  readonly epoch?: string;
  readonly expectedEpoch?: string;
  readonly cause?: unknown;
}

export class MemTClientError extends Error {
  readonly status: number | undefined;
  readonly code: string;
  readonly uncertain: boolean;
  readonly stage: MemTErrorStage;
  readonly transaction: string | undefined;
  readonly answer: string | undefined;
  readonly epoch: string | undefined;
  readonly expectedEpoch: string | undefined;

  constructor(message: string, options: MemTClientErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "MemTClientError";
    this.status = options.status;
    this.code = options.code ?? "memt_error";
    this.uncertain = options.uncertain ?? false;
    this.stage = options.stage;
    this.transaction = options.transaction;
    this.answer = options.answer;
    this.epoch = options.epoch;
    this.expectedEpoch = options.expectedEpoch;
  }
}

export interface MemTIdentity {
  readonly model: MemTModelFamily;
  readonly config_sha256: string;
  readonly checkpoint_id: string;
  readonly sglang_version: string;
  readonly memt_runtime: Readonly<Record<string, unknown>>;
}

export interface MemTCapabilities {
  readonly protocol: typeof MEMT_PROTOCOL_VERSION;
  readonly epoch: string;
  readonly snapshot_format: typeof MEMT_SNAPSHOT_FORMAT;
  readonly chunk_tokens: number;
  readonly max_prefill_tokens: number;
  readonly commit_chunk_policy: MemTCommitChunkPolicy;
  readonly max_commit_tokens: number;
  readonly streaming: boolean;
  readonly retain_kv: boolean;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface MemTControlCreateRequest {
  readonly action: "create";
  readonly session?: string;
  readonly memory_read?: boolean;
  readonly source?: string;
  readonly source_lease?: string;
  readonly retain_kv?: boolean;
  readonly ttl?: number;
  readonly epoch?: string;
}

export interface MemTControlLeaseRequest {
  readonly action: "acquire" | "renew" | "release";
  readonly session: string;
  readonly lease?: string;
  readonly ttl?: number;
  readonly epoch?: string;
}

export interface MemTControlTransactionRequest {
  readonly action: "begin" | "publish" | "abort";
  readonly session: string;
  readonly lease: string;
  readonly transaction?: string;
  readonly epoch?: string;
}

export interface MemTControlSnapshotRequest {
  readonly action: "export" | "import";
  readonly session: string;
  readonly lease: string;
  readonly path?: string;
  readonly name?: string;
  readonly epoch?: string;
}

export interface MemTControlMemoryReadRequest {
  readonly action: "memory_read";
  readonly session: string;
  readonly lease?: string;
  readonly memory_read: boolean;
  readonly epoch?: string;
}

export interface MemTControlInspectRequest {
  readonly action: "inspect";
  readonly session: string;
  readonly lease?: string;
  readonly epoch?: string;
}

export interface MemTControlCloseRequest {
  readonly action: "close";
  readonly session: string;
  readonly lease?: string;
  readonly epoch?: string;
}

export type MemTControlRequest =
  | MemTControlCreateRequest
  | MemTControlLeaseRequest
  | MemTControlTransactionRequest
  | MemTControlSnapshotRequest
  | MemTControlMemoryReadRequest
  | MemTControlInspectRequest
  | MemTControlCloseRequest;

export type MemTTransactionState = "open" | "committed" | "published" | "aborted" | "unknown";

export interface MemTTransactionReceipt {
  readonly transaction: string;
  readonly state: MemTTransactionState;
  readonly committed_tokens?: number;
  readonly committed_chunks?: number;
  readonly updated_at?: string;
}

export interface MemTSessionInspect {
  readonly session: string;
  readonly epoch: string;
  readonly memory_read: boolean;
  readonly retain_kv: boolean;
  readonly lease: string | null;
  readonly lease_expires_at: string | null;
  readonly active_transaction: string | null;
  readonly committed_tokens: number;
  readonly transactions: Readonly<Record<string, MemTTransactionReceipt>>;
  readonly last_transaction: MemTTransactionReceipt | null;
}

export interface MemTControlResponse {
  readonly ok: boolean;
  readonly action: MemTControlAction;
  readonly session?: string;
  readonly epoch?: string;
  readonly lease?: string;
  readonly lease_expires_at?: string;
  readonly transaction?: string;
  readonly memory_read?: boolean;
  readonly retain_kv?: boolean;
  readonly snapshot_path?: string;
  readonly snapshot_name?: string;
  readonly committed_tokens?: number;
  readonly state?: MemTSessionInspect;
  readonly receipt?: MemTTransactionReceipt;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface MemTSamplingParams {
  readonly max_new_tokens: number;
  readonly n: 1;
  readonly ignore_eos: false;
  readonly temperature?: number;
  readonly top_p?: number;
  readonly stop?: readonly string[];
}

export interface MemTGenerateRequest {
  readonly rid: string;
  readonly text?: string;
  readonly input_ids?: readonly number[];
  readonly memt_epoch: string;
  readonly memt_lease?: string;
  readonly memt_transaction?: string;
  readonly sampling_params: MemTSamplingParams;
  readonly stream?: false;
}

export interface MemTGenerateResponse {
  readonly text: string;
  readonly rid?: string;
  readonly memt_epoch?: string;
  readonly meta_info?: Readonly<Record<string, unknown>>;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface ParsedMemTRid {
  readonly session: string;
  readonly mode: "query" | "commit";
  readonly tokenCount?: number;
  readonly nonce: string;
}

const RID_TOKEN_PATTERN = /^[A-Za-z0-9._:@/-]{1,128}$/;
const KNOWN_TX_STATES = ["open", "committed", "published", "aborted"] as const;

function fail(message: string, code: string, stage: MemTErrorStage): never {
  throw new MemTClientError(message, { code, stage });
}

function assertObject(raw: unknown, label: string, stage: MemTErrorStage): Record<string, unknown> {
  if (!isPlainObject(raw)) fail(`${label} returned non-object JSON`, "protocol_error", stage);
  return raw;
}

function optStr(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) if (typeof obj[k] === "string") return obj[k];
  return undefined;
}

function optBool(obj: Record<string, unknown>, key: string): boolean | undefined {
  return typeof obj[key] === "boolean" ? obj[key] : undefined;
}

function optNum(obj: Record<string, unknown>, key: string): number | undefined {
  const v = obj[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function assertRidSegment(value: string, label: string, stage: MemTErrorStage): void {
  if (!RID_TOKEN_PATTERN.test(value) || value.includes("|")) {
    fail(`Invalid MemT ${label} for RID construction: must be non-empty without '|' or whitespace`, "invalid_rid_segment", stage);
  }
}

export function generateMemTNonce(): string {
  return randomBytes(8).toString("hex");
}

export function buildQueryRid(session: string, nonce: string = generateMemTNonce()): string {
  assertRidSegment(session, "session", "query");
  assertRidSegment(nonce, "nonce", "query");
  return `memt|${session}|query|${nonce}`;
}

export function buildCommitRid(session: string, tokenCount: number, nonce: string = generateMemTNonce()): string {
  assertRidSegment(session, "session", "commit");
  assertRidSegment(nonce, "nonce", "commit");
  if (!Number.isSafeInteger(tokenCount) || tokenCount <= 0) {
    fail(`Invalid MemT commit token_count (${String(tokenCount)}): must be a positive integer`, "invalid_commit_tokens", "commit");
  }
  return `memt|${session}|commit:${tokenCount}|${nonce}`;
}

export function parseMemTRid(rid: string): ParsedMemTRid | null {
  const parts = rid.split("|");
  if (parts.length !== 4 || parts[0] !== "memt") return null;
  const [, session, op, nonce] = parts;
  if (!session || !op || !nonce || !RID_TOKEN_PATTERN.test(session) || !RID_TOKEN_PATTERN.test(nonce)) return null;
  if (op === "query") return { session, mode: "query", nonce };
  if (op.startsWith("commit:")) {
    const rawCount = op.slice("commit:".length);
    if (!/^[1-9][0-9]*$/.test(rawCount)) return null;
    const tokenCount = Number(rawCount);
    if (!Number.isSafeInteger(tokenCount) || tokenCount <= 0) return null;
    return { session, mode: "commit", tokenCount, nonce };
  }
  return null;
}

export function validateLeaseTtl(ttl: number, stage: MemTErrorStage = "control"): number {
  if (typeof ttl !== "number" || !Number.isSafeInteger(ttl) || ttl < MEMT_LEASE_MIN_TTL_S || ttl > MEMT_LEASE_MAX_TTL_S) {
    fail(`Lease TTL must be an integer between ${MEMT_LEASE_MIN_TTL_S} and ${MEMT_LEASE_MAX_TTL_S} seconds`, "invalid_lease_ttl", stage);
  }
  return ttl;
}

export function normalizeMemTModel(raw: unknown): MemTModelFamily | null {
  if (typeof raw !== "string") return null;
  const lower = raw.trim().toLowerCase();
  for (const family of MEMT_MODEL_FAMILIES) {
    const suffix = family.slice("memt-".length);
    if (lower === family || lower.includes(`memt-1.0-${suffix}`) || lower.endsWith(`/${family}`)) return family;
  }
  return null;
}

function readNonEmptyString(obj: Record<string, unknown>, key: string, stage: MemTErrorStage): string {
  const value = obj[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    fail(`Missing or invalid '${key}' in MemT response`, "protocol_error", stage);
  }
  return value.trim();
}

function readEpochString(value: unknown, stage: MemTErrorStage, required: boolean): string | undefined {
  if (value === undefined || value === null) {
    if (required) fail("Missing 'epoch' in MemT response", "protocol_error", stage);
    return undefined;
  }
  if (typeof value === "string" && value.trim().length > 0) return value.trim();
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  fail("Invalid 'epoch' in MemT response", "protocol_error", stage);
}

function readPositiveInt(obj: Record<string, unknown>, key: string, stage: MemTErrorStage, fallback?: number): number {
  const value = obj[key];
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    fail(`Invalid positive integer '${key}' in MemT response`, "protocol_error", stage);
  }
  return value;
}

export function parseMemTIdentity(raw: unknown): MemTIdentity {
  const obj = assertObject(raw, "GET /memt/identity", "identity");
  const model = normalizeMemTModel(obj["model"]);
  if (model === null) {
    fail(`Unsupported MemT model identity '${String(obj["model"])}' (expected memt-nano | memt-flash | memt-pro)`, "protocol_error", "identity");
  }
  const runtimeRaw = obj["memt_runtime"];
  if (!isPlainObject(runtimeRaw)) fail("Missing or invalid 'memt_runtime' in /memt/identity", "protocol_error", "identity");
  return Object.freeze({
    model,
    config_sha256: readNonEmptyString(obj, "config_sha256", "identity"),
    checkpoint_id: readNonEmptyString(obj, "checkpoint_id", "identity"),
    sglang_version: readNonEmptyString(obj, "sglang_version", "identity"),
    memt_runtime: Object.freeze({ ...runtimeRaw }),
  });
}

export function parseMemTCapabilities(raw: unknown): MemTCapabilities {
  const obj = assertObject(raw, "GET /memt/capabilities", "capabilities");
  if (obj["protocol"] !== MEMT_PROTOCOL_VERSION) {
    fail(`Unsupported MemT protocol '${String(obj["protocol"])}' (expected '${MEMT_PROTOCOL_VERSION}')`, "protocol_mismatch", "capabilities");
  }
  const epoch = readEpochString(obj["epoch"], "capabilities", true)!;
  if (obj["snapshot_format"] !== MEMT_SNAPSHOT_FORMAT) {
    fail(`Unsupported MemT snapshot format '${String(obj["snapshot_format"])}' (expected '${MEMT_SNAPSHOT_FORMAT}')`, "protocol_mismatch", "capabilities");
  }
  const policy = obj["commit_chunk_policy"];
  if (!isStringIn(policy, MEMT_COMMIT_CHUNK_POLICIES)) {
    fail(`Unsupported commit_chunk_policy '${String(policy)}'`, "protocol_error", "capabilities");
  }
  const streaming = obj["streaming"] ?? obj["supports_streaming"] ?? false;
  const retain_kv = obj["retain_kv"] ?? obj["supports_retain_kv"] ?? false;
  if (typeof streaming !== "boolean" || typeof retain_kv !== "boolean") {
    fail("Invalid boolean capability flags in /memt/capabilities", "protocol_error", "capabilities");
  }
  return Object.freeze({
    protocol: MEMT_PROTOCOL_VERSION,
    epoch,
    snapshot_format: MEMT_SNAPSHOT_FORMAT,
    chunk_tokens: readPositiveInt(obj, "chunk_tokens", "capabilities", MEMT_DEFAULT_CHUNK_TOKENS),
    max_prefill_tokens: readPositiveInt(obj, "max_prefill_tokens", "capabilities"),
    commit_chunk_policy: policy,
    max_commit_tokens: readPositiveInt(obj, "max_commit_tokens", "capabilities"),
    streaming,
    retain_kv,
    raw: Object.freeze({ ...obj }),
  });
}

function parseTransactionReceipt(raw: unknown): MemTTransactionReceipt | null {
  if (!isPlainObject(raw)) return null;
  const tx = optStr(raw, "transaction");
  if (!tx) return null;
  const state: MemTTransactionState = isStringIn(raw["state"], KNOWN_TX_STATES) ? raw["state"] : "unknown";
  return Object.freeze(
    omitUndefined({
      transaction: tx,
      state,
      committed_tokens: typeof raw["committed_tokens"] === "number" ? raw["committed_tokens"] : undefined,
      committed_chunks: typeof raw["committed_chunks"] === "number" ? raw["committed_chunks"] : undefined,
      updated_at: optStr(raw, "updated_at"),
    }),
  );
}

function parseSessionInspect(
  raw: Record<string, unknown>,
  fallbackSession: string | undefined,
  fallbackEpoch: string | undefined,
): MemTSessionInspect {
  const transactions: Record<string, MemTTransactionReceipt> = {};
  const addReceipt = (entry: unknown) => {
    const parsed = parseTransactionReceipt(entry);
    if (parsed !== null) transactions[parsed.transaction] = parsed;
  };
  if (isPlainObject(raw["transactions"])) {
    for (const [key, entry] of Object.entries(raw["transactions"])) {
      addReceipt(isPlainObject(entry) ? { transaction: key, ...entry } : entry);
    }
  } else if (Array.isArray(raw["transactions"])) {
    for (const entry of raw["transactions"]) addReceipt(entry);
  }
  const lastTx = parseTransactionReceipt(raw["last_transaction"]);
  if (lastTx !== null && transactions[lastTx.transaction] === undefined) transactions[lastTx.transaction] = lastTx;
  return Object.freeze({
    session: (optStr(raw, "session") || fallbackSession) ?? "",
    epoch: readEpochString(raw["epoch"], "control", false) ?? fallbackEpoch ?? "",
    memory_read: Boolean(raw["memory_read"]),
    retain_kv: Boolean(raw["retain_kv"]),
    lease: optStr(raw, "lease") ?? null,
    lease_expires_at: optStr(raw, "lease_expires_at") ?? null,
    active_transaction: optStr(raw, "active_transaction") ?? null,
    committed_tokens: optNum(raw, "committed_tokens") ?? 0,
    transactions: Object.freeze(transactions),
    last_transaction: lastTx,
  });
}

export function parseMemTControlResponse(
  action: MemTControlAction,
  raw: unknown,
  fallbackSession?: string,
): MemTControlResponse {
  const obj = assertObject(raw, `POST /memt/control (${action})`, "control");
  const epoch = readEpochString(obj["epoch"], "control", false);
  const session = optStr(obj, "session") || fallbackSession;
  const stateSource = isPlainObject(obj["state"]) ? obj["state"] : action === "inspect" ? obj : undefined;
  return Object.freeze(
    omitUndefined({
      ok: obj["ok"] === undefined ? true : Boolean(obj["ok"]),
      action,
      session,
      epoch,
      lease: optStr(obj, "lease"),
      lease_expires_at: optStr(obj, "lease_expires_at"),
      transaction: optStr(obj, "transaction"),
      memory_read: optBool(obj, "memory_read"),
      retain_kv: optBool(obj, "retain_kv"),
      snapshot_path: optStr(obj, "snapshot_path", "path"),
      snapshot_name: optStr(obj, "snapshot_name", "name"),
      committed_tokens: optNum(obj, "committed_tokens"),
      state: stateSource !== undefined ? parseSessionInspect(stateSource, session, epoch) : undefined,
      receipt: parseTransactionReceipt(obj["receipt"]) ?? undefined,
      raw: Object.freeze({ ...obj }),
    }),
  );
}

export function validateGenerateRequest(req: MemTGenerateRequest): ParsedMemTRid {
  const parsedRid = parseMemTRid(req.rid);
  const stage: MemTErrorStage = parsedRid?.mode === "commit" ? "commit" : "query";
  if (parsedRid === null) {
    fail(
      `Invalid MemT generate RID '${req.rid}': expected memt|<session>|query|<nonce> or memt|<session>|commit:<tokens>|<nonce>`,
      "invalid_rid",
      stage,
    );
  }
  if (typeof req.memt_epoch !== "string" || req.memt_epoch.trim().length === 0) {
    fail("memt_epoch is required on POST /generate", "missing_epoch", stage);
  }
  if (req.text === undefined && req.input_ids === undefined) {
    fail("POST /generate requires 'text' or 'input_ids'", "invalid_request", stage);
  }
  const sp = req.sampling_params;
  if (sp.n !== 1) fail("sampling_params.n must be 1 for MemT requests", "invalid_sampling_params", stage);
  if (sp.ignore_eos !== false) fail("sampling_params.ignore_eos must be false for MemT requests", "invalid_sampling_params", stage);
  if (parsedRid.mode === "commit") {
    if (sp.max_new_tokens !== 0) fail("sampling_params.max_new_tokens must be 0 for MemT commit requests", "invalid_sampling_params", "commit");
    if (typeof req.memt_lease !== "string" || req.memt_lease.length === 0) fail("memt_lease is required for MemT commit requests", "missing_lease", "commit");
    if (typeof req.memt_transaction !== "string" || req.memt_transaction.length === 0) {
      fail("memt_transaction is required for MemT commit requests", "missing_transaction", "commit");
    }
  } else if (typeof sp.max_new_tokens !== "number" || !Number.isSafeInteger(sp.max_new_tokens) || sp.max_new_tokens <= 0) {
    fail("sampling_params.max_new_tokens must be an explicit positive integer for MemT query requests", "invalid_sampling_params", "query");
  }
  return parsedRid;
}

export function parseMemTGenerateResponse(raw: unknown, stage: "query" | "commit"): MemTGenerateResponse {
  const obj = assertObject(raw, "POST /generate", stage);
  return Object.freeze(
    omitUndefined({
      text: optStr(obj, "text") ?? "",
      rid: optStr(obj, "rid"),
      memt_epoch: readEpochString(obj["memt_epoch"] ?? obj["epoch"], stage, false),
      meta_info: isPlainObject(obj["meta_info"]) ? Object.freeze({ ...obj["meta_info"] }) : undefined,
      raw: Object.freeze({ ...obj }),
    }),
  );
}
