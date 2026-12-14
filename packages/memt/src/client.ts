import { isPlainObject, omitUndefined } from "./db";
import {
  buildCommitRid,
  buildQueryRid,
  MEMT_DEFAULT_CHUNK_TOKENS,
  MemTClientError,
  parseMemTCapabilities,
  parseMemTControlResponse,
  parseMemTGenerateResponse,
  parseMemTIdentity,
  validateGenerateRequest,
  validateLeaseTtl,
} from "./protocol";
import type {
  MemTCapabilities,
  MemTControlAction,
  MemTControlRequest,
  MemTControlResponse,
  MemTErrorStage,
  MemTGenerateRequest,
  MemTGenerateResponse,
  MemTIdentity,
  MemTSessionInspect,
  MemTTransactionReceipt,
} from "./protocol";

export interface MemTClientOptions {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly timeoutMs?: number;
  readonly probeTimeoutMs?: number;
  readonly fetch?: typeof fetch;
}

export interface MemTRequestOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface MemTSessionCreateOptions {
  readonly session?: string;
  readonly memoryRead?: boolean;
  readonly source?: string;
  readonly sourceLease?: string;
  readonly retainKv?: boolean;
  readonly leaseTtlSeconds?: number;
  readonly acquireLease?: boolean;
}

export interface MemTConversationTurn {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string;
}

export interface MemTQueryOptions {
  readonly maxNewTokens?: number;
  readonly temperature?: number;
  readonly topP?: number;
  readonly stop?: readonly string[];
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface MemTQueryResult {
  readonly text: string;
  readonly rid: string;
  readonly epoch: string;
  readonly metaInfo?: Readonly<Record<string, unknown>>;
}

export interface MemTCommitOptions {
  /** Revalidate at each asynchronous submission boundary. Throw to stop. */
  readonly assertCurrent?: () => void;
  readonly chunkTokens?: number;
  readonly tokenCounter?: (text: string) => number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface MemTCommitResult {
  readonly session: string;
  readonly epoch: string;
  readonly transactions: readonly string[];
  readonly chunksCommitted: number;
  readonly tokensCommitted: number;
}

export interface MemTSnapshotTarget {
  readonly assertCurrent?: () => void;
  readonly path?: string;
  readonly name?: string;
}

export interface MemTSnapshotExportResult {
  readonly session: string;
  readonly epoch: string;
  readonly snapshotPath?: string;
  readonly snapshotName?: string;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface MemTSnapshotImportResult extends MemTSnapshotExportResult {}

export interface MemTSessionStatus {
  readonly session: string;
  readonly epoch: string;
  readonly lease: string | null;
  readonly memoryRead: boolean;
  readonly retainKv: boolean;
  readonly closed: boolean;
  readonly pendingUncertainTransaction: { readonly transaction: string; readonly stage: MemTErrorStage } | null;
  readonly serverState?: MemTSessionInspect;
}

export interface MemTRecoveryReport {
  readonly status: "clean" | "epoch_changed" | "reconciled_committed" | "aborted_open_transaction" | "reconciled_aborted";
  readonly epochChanged: boolean;
  readonly previousEpoch: string;
  readonly currentEpoch: string;
  readonly transaction?: string;
  readonly transactionState?: string;
  readonly safeToRetry: boolean;
  readonly receipt?: MemTTransactionReceipt;
}

export function estimateMemTTokens(text: string): number {
  const bytes = Buffer.byteLength(text, "utf8");
  return bytes === 0 ? 0 : Math.max(1, Math.ceil(bytes / 3.5));
}

export function chunkTextByTokens(
  text: string,
  maxTokens: number,
  tokenCounter: (value: string) => number = estimateMemTTokens,
): string[] {
  if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) throw new RangeError("maxTokens must be a positive integer");
  if (text.length === 0) return [];
  if (tokenCounter(text) <= maxTokens) return [text];

  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    let low = 1;
    let high = text.length - cursor;
    let best = 1;
    let step = Math.min(high, maxTokens * 4);
    while (step < high && tokenCounter(text.slice(cursor, cursor + step)) <= maxTokens) {
      low = best = step;
      step = Math.min(high, step * 2);
    }
    high = step;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      if (tokenCounter(text.slice(cursor, cursor + mid)) <= maxTokens) {
        best = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    let end = cursor + best;
    if (end < text.length) {
      const prevCode = text.charCodeAt(end - 1);
      if (prevCode >= 0xd800 && prevCode <= 0xdbff) end -= 1;
    }
    if (end < text.length) {
      const floor = cursor + Math.max(1, Math.floor((end - cursor) * 0.75));
      const slice = text.slice(floor, end);
      for (const [sep, offset] of [["\n\n", 2], ["\n", 1], [" ", 1]] as const) {
        const idx = slice.lastIndexOf(sep);
        if (idx >= 0) {
          end = floor + idx + offset;
          break;
        }
      }
    }
    if (end <= cursor) {
      const code = text.charCodeAt(cursor);
      end = cursor + (code >= 0xd800 && code <= 0xdbff ? 2 : 1);
    }
    const chunk = text.slice(cursor, end);
    if (chunk.length > 0) chunks.push(chunk);
    cursor = end;
  }
  return chunks;
}

function normalizeBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new MemTClientError(`Invalid MemT server URL: ${rawUrl}`, { code: "invalid_config", stage: "transport" });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new MemTClientError(`MemT server URL must use http or https (got ${parsed.protocol})`, { code: "invalid_config", stage: "transport" });
  }
  return parsed.toString().replace(/\/+$/, "");
}

function combineSignals(timeoutMs: number, external?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`MemT request timed out after ${timeoutMs}ms`)), timeoutMs);
  const onExternalAbort = (): void => controller.abort(external?.reason ?? new Error("MemT request aborted"));
  if (external !== undefined) {
    if (external.aborted) onExternalAbort();
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener("abort", onExternalAbort);
    },
  };
}

function firstString(...values: unknown[]): string | undefined {
  for (const v of values) if (typeof v === "string") return v;
  return undefined;
}

function extractErrorDetails(body: unknown): { message?: string; code?: string; epoch?: string; answer?: string } {
  if (!isPlainObject(body)) return {};
  const errObj = isPlainObject(body["error"]) ? body["error"] : body;
  const epochRaw = errObj["epoch"] ?? body["epoch"] ?? body["memt_epoch"];
  return omitUndefined({
    message: firstString(errObj["message"], body["detail"], body["error"]),
    code: firstString(errObj["code"], body["code"]),
    epoch: typeof epochRaw === "string" ? epochRaw : typeof epochRaw === "number" ? String(epochRaw) : undefined,
    answer: firstString(body["text"], body["answer"]),
  });
}

const STAGE_ACTIONS = new Set<MemTControlAction>(["begin", "publish", "abort", "export", "import"]);
const mapActionToStage = (action: MemTControlAction): MemTErrorStage =>
  STAGE_ACTIONS.has(action) ? (action as MemTErrorStage) : "control";

interface RequestMeta {
  readonly stage: MemTErrorStage;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly uncertainOnTransportFailure: boolean;
  readonly transaction?: string;
  readonly expectedEpoch?: string;
}

// The wire protocol permits omitted echoes. Compare the raw keys before
// normalized aliases or fallback session IDs can hide a contradictory reply.
function echoes(raw: Readonly<Record<string, unknown>>, key: string, value: string | undefined): boolean {
  return value === undefined || !Object.hasOwn(raw, key) || raw[key] === value;
}

function controlMatches(request: MemTControlRequest, reply: MemTControlResponse): boolean {
  const { raw, receipt, state } = reply;
  if (!echoes(raw, "action", request.action) || !echoes(raw, "session", request.session)) return false;
  if (state && request.session !== undefined && state.session !== request.session) return false;
  if (state && reply.epoch !== undefined && state.epoch !== reply.epoch) return false;
  if (request.action === "import" || request.action === "export") {
    return echoes(raw, "snapshot_path", request.path) && echoes(raw, "path", request.path)
      && echoes(raw, "snapshot_name", request.name) && echoes(raw, "name", request.name);
  }
  if (request.action === "publish" || request.action === "abort" || request.action === "begin") {
    if (!echoes(raw, "transaction", request.transaction)) return false;
    if (raw["receipt"] === undefined || raw["receipt"] === null) return true;
    if (!receipt || receipt.transaction !== (request.transaction ?? reply.transaction)) return false;
    if (request.action === "publish") return receipt.state === "committed" || receipt.state === "published";
    return receipt.state === (request.action === "abort" ? "aborted" : "open");
  }
  return true;
}

function protocolFailure(stage: MemTErrorStage, transaction?: string) {
  return new MemTClientError("Malformed or mismatched MemT reply", omitUndefined({
    code: "protocol_error", stage, transaction, uncertain: stage === "publish" || stage === "commit",
  }));
}

export class MemTClient {
  readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly timeoutMs: number;
  private readonly probeTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private trackedEpoch: string | null = null;

  constructor(options: MemTClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.apiKey = typeof options.apiKey === "string" && options.apiKey.length > 0 ? options.apiKey : undefined;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.probeTimeoutMs = options.probeTimeoutMs ?? 1_500;
    this.fetchImpl = options.fetch ?? fetch;
  }

  get epoch(): string | null { return this.trackedEpoch; }
  setEpoch(epoch: string): void { this.trackedEpoch = epoch; }

  async getIdentity(options: MemTRequestOptions = {}): Promise<MemTIdentity> {
    const raw = await this.requestJson("GET", "/memt/identity", undefined, omitUndefined({
      stage: "identity" as const,
      timeoutMs: options.timeoutMs ?? this.probeTimeoutMs,
      signal: options.signal,
      uncertainOnTransportFailure: false,
    }));
    return parseMemTIdentity(raw);
  }

  async getCapabilities(options: MemTRequestOptions = {}): Promise<MemTCapabilities> {
    const raw = await this.requestJson("GET", "/memt/capabilities", undefined, omitUndefined({
      stage: "capabilities" as const,
      timeoutMs: options.timeoutMs ?? this.probeTimeoutMs,
      signal: options.signal,
      uncertainOnTransportFailure: false,
    }));
    const caps = parseMemTCapabilities(raw);
    this.trackedEpoch = caps.epoch;
    return caps;
  }

  async control(request: MemTControlRequest, options: MemTRequestOptions = {}): Promise<MemTControlResponse> {
    request = { ...request };
    const stage = mapActionToStage(request.action);
    if ((request.action === "acquire" || request.action === "renew" || request.action === "create") && request.ttl !== undefined) {
      validateLeaseTtl(request.ttl, stage);
    }
    const expectedEpoch = request.epoch ?? this.trackedEpoch ?? undefined;
    const transaction = "transaction" in request ? request.transaction : undefined;
    const session = "session" in request ? request.session : undefined;
    const uncertainOnTransportFailure = request.action === "publish";

    const raw = await this.requestJson(
      "POST",
      "/memt/control",
      { ...request, ...(expectedEpoch !== undefined ? { epoch: expectedEpoch } : {}) },
      omitUndefined({
        stage,
        timeoutMs: options.timeoutMs ?? this.timeoutMs,
        signal: options.signal,
        uncertainOnTransportFailure,
        transaction,
        expectedEpoch,
      }),
    );

    let parsed: MemTControlResponse;
    try {
      parsed = parseMemTControlResponse(request.action, raw, session);
    } catch (error) {
      if (uncertainOnTransportFailure) throw protocolFailure(stage, transaction);
      throw error;
    }
    if (!controlMatches(request, parsed) || (parsed.raw["ok"] !== undefined && typeof parsed.raw["ok"] !== "boolean")) {
      throw protocolFailure(stage, transaction);
    }
    if (parsed.epoch !== undefined) {
      if (expectedEpoch !== undefined && parsed.epoch !== expectedEpoch && request.action !== "create" && request.action !== "inspect") {
        throw new MemTClientError(
          `MemT server epoch changed from '${expectedEpoch}' to '${parsed.epoch}' during '${request.action}'`,
          omitUndefined({ code: "epoch_mismatch", stage, uncertain: uncertainOnTransportFailure, epoch: parsed.epoch, expectedEpoch, transaction }),
        );
      }
      this.trackedEpoch = parsed.epoch;
    }
    if (!parsed.ok) {
      throw new MemTClientError(
        `MemT control action '${request.action}' returned ok=false`,
        omitUndefined({ code: "control_rejected", stage, uncertain: false, epoch: parsed.epoch, transaction }),
      );
    }
    return parsed;
  }

  async generate(request: MemTGenerateRequest, options: MemTRequestOptions = {}): Promise<MemTGenerateResponse> {
    request = { ...request };
    const stage: "query" | "commit" = validateGenerateRequest(request).mode;
    const uncertainOnTransportFailure = stage === "commit";
    const raw = await this.requestJson("POST", "/generate", request, omitUndefined({
      stage,
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      signal: options.signal,
      uncertainOnTransportFailure,
      transaction: request.memt_transaction,
      expectedEpoch: request.memt_epoch,
    }));
    let parsed: MemTGenerateResponse;
    try {
      parsed = parseMemTGenerateResponse(raw, stage);
    } catch (error) {
      if (uncertainOnTransportFailure) throw protocolFailure(stage, request.memt_transaction);
      throw error;
    }
    if (!echoes(parsed.raw, "rid", request.rid) ||
        !echoes(parsed.raw, "memt_transaction", request.memt_transaction)) {
      throw protocolFailure(stage, request.memt_transaction);
    }
    if (parsed.memt_epoch !== undefined) {
      if (parsed.memt_epoch !== request.memt_epoch) {
        throw new MemTClientError(
          `MemT server epoch changed from '${request.memt_epoch}' to '${parsed.memt_epoch}' during ${stage}`,
          omitUndefined({
            code: "epoch_mismatch",
            stage,
            uncertain: uncertainOnTransportFailure,
            epoch: parsed.memt_epoch,
            expectedEpoch: request.memt_epoch,
            transaction: request.memt_transaction,
            answer: parsed.text.length > 0 ? parsed.text : undefined,
          }),
        );
      }
      this.trackedEpoch = parsed.memt_epoch;
    }
    return parsed;
  }

  /** @internal Shared session creation + lease acquisition used by `createSession` and `MemTSession.reset`. */
  async openServerSession(
    opts: {
      readonly epoch: string;
      readonly ttl: number;
      readonly memoryRead: boolean;
      readonly retainKv: boolean;
      readonly acquireLease: boolean;
      readonly session?: string;
      readonly source?: string;
      readonly sourceLease?: string;
      readonly context: "create" | "reset";
    },
  ): Promise<{ sessionId: string; epoch: string; lease: string | null; memoryRead: boolean; retainKv: boolean }> {
    const created = await this.control(
      omitUndefined({
        action: "create" as const,
        epoch: opts.epoch,
        memory_read: opts.memoryRead,
        retain_kv: opts.retainKv,
        session: opts.session,
        source: opts.source,
        source_lease: opts.sourceLease,
        ttl: opts.ttl,
      }),
    );
    const sessionId = created.session ?? opts.session;
    if (!sessionId) {
      throw new MemTClientError(`MemT server did not return a session id on ${opts.context}`, { code: "protocol_error", stage: "control" });
    }
    const epoch = created.epoch ?? opts.epoch;
    let lease: string | null = created.lease ?? null;
    if (lease === null && opts.acquireLease) {
      const acquired = await this.control({ action: "acquire", session: sessionId, ttl: opts.ttl, epoch });
      lease = acquired.lease ?? null;
    }
    return {
      sessionId,
      epoch,
      lease,
      memoryRead: created.memory_read ?? opts.memoryRead,
      retainKv: created.retain_kv ?? opts.retainKv,
    };
  }

  async createSession(options: MemTSessionCreateOptions = {}): Promise<MemTSession> {
    const [capabilities, identity] = await Promise.all([this.getCapabilities(), this.getIdentity().catch(() => null)]);
    const ttl = validateLeaseTtl(options.leaseTtlSeconds ?? 300, "control");
    const opened = await this.openServerSession(
      omitUndefined({
        epoch: capabilities.epoch,
        ttl,
        memoryRead: options.memoryRead ?? true,
        retainKv: options.retainKv ?? false,
        acquireLease: options.acquireLease ?? true,
        session: options.session,
        source: options.source,
        sourceLease: options.sourceLease,
        context: "create" as const,
      }),
    );
    return new MemTSession({
      client: this,
      capabilities,
      identity,
      leaseTtlSeconds: ttl,
      ...opened,
    });
  }

  private async requestJson(method: "GET" | "POST", path: string, body: unknown, meta: RequestMeta): Promise<unknown> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (method === "POST") headers["content-type"] = "application/json";
    if (this.apiKey !== undefined) headers["authorization"] = `Bearer ${this.apiKey}`;

    const { signal, cleanup } = combineSignals(meta.timeoutMs, meta.signal);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal,
      });
    } catch (error) {
      const isAbort =
        error instanceof Error && (error.name === "AbortError" || error.message.toLowerCase().includes("timed out"));
      throw new MemTClientError(
        isAbort ? `MemT ${meta.stage} request timed out after ${meta.timeoutMs}ms` : `MemT ${meta.stage} transport failed`,
        omitUndefined({
          code: isAbort ? "timeout" : "network_error",
          stage: meta.stage,
          uncertain: meta.uncertainOnTransportFailure,
          transaction: meta.transaction,
          expectedEpoch: meta.expectedEpoch,
          cause: error,
        }),
      );
    } finally {
      cleanup();
    }

    let rawText = "";
    try {
      rawText = await response.text();
    } catch (error) {
      throw new MemTClientError(
        `Failed to read MemT ${meta.stage} response body`,
        omitUndefined({
          status: response.status,
          code: "read_error",
          stage: meta.stage,
          uncertain: meta.uncertainOnTransportFailure,
          transaction: meta.transaction,
          cause: error,
        }),
      );
    }

    let parsed: unknown;
    if (rawText.length > 0) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = undefined;
      }
    }

    if (!response.ok) {
      const details = extractErrorDetails(parsed);
      const isEpochMismatch =
        details.code === "epoch_mismatch" ||
        response.status === 412 ||
        (details.epoch !== undefined && meta.expectedEpoch !== undefined && details.epoch !== meta.expectedEpoch);
      const code = isEpochMismatch
        ? "epoch_mismatch"
        : response.status === 409
          ? (details.code ?? "lease_conflict")
          : (details.code ?? `http_${response.status}`);
      throw new MemTClientError(
        details.message ?? `MemT ${meta.stage} failed with HTTP ${response.status}`,
        omitUndefined({
          status: response.status,
          code,
          stage: meta.stage,
          uncertain: meta.uncertainOnTransportFailure && response.status >= 500,
          transaction: meta.transaction,
          answer: details.answer,
          epoch: details.epoch,
          expectedEpoch: meta.expectedEpoch,
        }),
      );
    }

    if (parsed === undefined) {
      throw new MemTClientError(
        `MemT ${meta.stage} returned invalid JSON (HTTP ${response.status})`,
        omitUndefined({
          status: response.status,
          code: "invalid_json",
          stage: meta.stage,
          uncertain: meta.uncertainOnTransportFailure,
          transaction: meta.transaction,
        }),
      );
    }
    return parsed;
  }
}

interface MemTSessionInit {
  readonly client: MemTClient;
  readonly sessionId: string;
  readonly epoch: string;
  readonly capabilities: MemTCapabilities;
  readonly identity: MemTIdentity | null;
  readonly lease: string | null;
  readonly leaseTtlSeconds: number;
  readonly memoryRead: boolean;
  readonly retainKv: boolean;
}

export class MemTSession {
  private readonly client: MemTClient;
  private _sessionId: string;
  private _epoch: string;
  private _capabilities: MemTCapabilities;
  private _identity: MemTIdentity | null;
  private _lease: string | null;
  private readonly leaseTtlSeconds: number;
  private _memoryRead: boolean;
  private _retainKv: boolean;
  private _closed = false;
  private pendingUncertain: { readonly transaction: string; readonly stage: MemTErrorStage } | null = null;

  constructor(init: MemTSessionInit) {
    this.client = init.client;
    this._sessionId = init.sessionId;
    this._epoch = init.epoch;
    this._capabilities = init.capabilities;
    this._identity = init.identity;
    this._lease = init.lease;
    this.leaseTtlSeconds = init.leaseTtlSeconds;
    this._memoryRead = init.memoryRead;
    this._retainKv = init.retainKv;
  }

  get sessionId(): string { return this._sessionId; }
  get epoch(): string { return this._epoch; }
  get lease(): string | null { return this._lease; }
  get capabilities(): MemTCapabilities { return this._capabilities; }
  get identity(): MemTIdentity | null { return this._identity; }
  get memoryRead(): boolean { return this._memoryRead; }
  get retainKv(): boolean { return this._retainKv; }
  get isClosed(): boolean { return this._closed; }
  get hasUncertainTransaction(): boolean { return this.pendingUncertain !== null; }

  private assertOpen(stage: MemTErrorStage): void {
    if (this._closed) throw new MemTClientError("MemT session is closed", { code: "session_closed", stage });
  }

  private assertNoUncertainWrite(stage: MemTErrorStage): void {
    if (this.pendingUncertain !== null) {
      throw new MemTClientError(
        `Session has an unresolved uncertain transaction '${this.pendingUncertain.transaction}' (stage: ${this.pendingUncertain.stage}); call recover() before writing again`,
        {
          code: "uncertain_transaction_pending",
          stage,
          uncertain: true,
          transaction: this.pendingUncertain.transaction,
          epoch: this._epoch,
        },
      );
    }
  }

  private reqOpts(o: { readonly timeoutMs?: number; readonly signal?: AbortSignal }): MemTRequestOptions {
    return omitUndefined({ timeoutMs: o.timeoutMs, signal: o.signal });
  }

  async acquireLease(ttlSeconds: number = this.leaseTtlSeconds): Promise<string> {
    this.assertOpen("control");
    const ttl = validateLeaseTtl(ttlSeconds, "control");
    const res = await this.client.control({ action: "acquire", session: this._sessionId, ttl, epoch: this._epoch });
    if (!res.lease) throw new MemTClientError("MemT server did not return a lease token", { code: "protocol_error", stage: "control" });
    this._lease = res.lease;
    return res.lease;
  }

  async renewLease(ttlSeconds: number = this.leaseTtlSeconds): Promise<string> {
    this.assertOpen("control");
    const ttl = validateLeaseTtl(ttlSeconds, "control");
    if (this._lease === null) return this.acquireLease(ttl);
    const res = await this.client.control({ action: "renew", session: this._sessionId, lease: this._lease, ttl, epoch: this._epoch });
    if (res.lease) this._lease = res.lease;
    return this._lease;
  }

  async releaseLease(): Promise<void> {
    if (this._lease === null) return;
    const lease = this._lease;
    this._lease = null;
    await this.client.control({ action: "release", session: this._sessionId, lease, epoch: this._epoch });
  }

  private async ensureLease(): Promise<string> {
    return this._lease ?? this.acquireLease(this.leaseTtlSeconds);
  }

  async setMemoryRead(enabled: boolean): Promise<boolean> {
    this.assertOpen("control");
    const res = await this.client.control(
      omitUndefined({
        action: "memory_read" as const,
        session: this._sessionId,
        lease: this._lease ?? undefined,
        memory_read: enabled,
        epoch: this._epoch,
      }),
    );
    this._memoryRead = res.memory_read ?? enabled;
    return this._memoryRead;
  }

  async query(prompt: string, options: MemTQueryOptions = {}): Promise<MemTQueryResult> {
    this.assertOpen("query");
    const rid = buildQueryRid(this._sessionId);
    const req: MemTGenerateRequest = omitUndefined({
      rid,
      text: prompt,
      memt_epoch: this._epoch,
      memt_lease: this._lease ?? undefined,
      sampling_params: omitUndefined({
        max_new_tokens: options.maxNewTokens ?? 512,
        n: 1 as const,
        ignore_eos: false as const,
        temperature: options.temperature,
        top_p: options.topP,
        stop: options.stop,
      }),
      stream: false as const,
    });
    const res = await this.client.generate(req, this.reqOpts(options));
    return omitUndefined({
      text: res.text,
      rid: res.rid ?? rid,
      epoch: res.memt_epoch ?? this._epoch,
      metaInfo: res.meta_info,
    });
  }

  async commitTurns(turns: readonly MemTConversationTurn[], options: MemTCommitOptions = {}): Promise<MemTCommitResult> {
    this.assertOpen("commit");
    this.assertNoUncertainWrite("commit");
    if (turns.length === 0) {
      return { session: this._sessionId, epoch: this._epoch, transactions: [], chunksCommitted: 0, tokensCommitted: 0 };
    }
    return this.ingestDocument(turns.map((t) => `[${t.role}]\n${t.content.trim()}`).join("\n\n"), options);
  }

  async ingestDocument(text: string, options: MemTCommitOptions = {}): Promise<MemTCommitResult> {
    this.assertOpen("commit");
    this.assertNoUncertainWrite("commit");
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      return { session: this._sessionId, epoch: this._epoch, transactions: [], chunksCommitted: 0, tokensCommitted: 0 };
    }

    const tokenCounter = options.tokenCounter ?? estimateMemTTokens;
    const chunkSize = Math.min(
      options.chunkTokens ?? this._capabilities.chunk_tokens ?? MEMT_DEFAULT_CHUNK_TOKENS,
      this._capabilities.max_commit_tokens,
    );
    const chunks = chunkTextByTokens(trimmed, chunkSize, tokenCounter);
    const lease = await this.ensureLease();
    const reqOpts = this.reqOpts(options);

    const batches: string[][] = [];
    let currentBatch: string[] = [];
    let currentBatchTokens = 0;
    for (const chunk of chunks) {
      const tokens = Math.max(1, tokenCounter(chunk));
      if (currentBatch.length > 0 && currentBatchTokens + tokens > this._capabilities.max_commit_tokens) {
        batches.push(currentBatch);
        currentBatch = [];
        currentBatchTokens = 0;
      }
      currentBatch.push(chunk);
      currentBatchTokens += tokens;
    }
    if (currentBatch.length > 0) batches.push(currentBatch);

    const transactions: string[] = [];
    let chunksCommitted = 0;
    let tokensCommitted = 0;

    for (const batch of batches) {
      options.assertCurrent?.();
      const beginRes = await this.client.control(
        { action: "begin", session: this._sessionId, lease, epoch: this._epoch },
        reqOpts,
      );
      const transaction = beginRes.transaction;
      if (!transaction) {
        throw new MemTClientError("MemT server did not return a transaction id on begin", { code: "protocol_error", stage: "begin" });
      }
      try {
        for (const chunk of batch) {
          const tokenCount = Math.max(1, tokenCounter(chunk));
          options.assertCurrent?.();
          await this.client.generate(
            {
              rid: buildCommitRid(this._sessionId, tokenCount),
              text: chunk,
              memt_epoch: this._epoch,
              memt_lease: lease,
              memt_transaction: transaction,
              sampling_params: { max_new_tokens: 0, n: 1, ignore_eos: false },
              stream: false,
            },
            reqOpts,
          );
          chunksCommitted += 1;
          tokensCommitted += tokenCount;
        }
        options.assertCurrent?.();
        await this.client.control(
          { action: "publish", session: this._sessionId, lease, transaction, epoch: this._epoch },
          reqOpts,
        );
        transactions.push(transaction);
      } catch (error) {
        if (error instanceof MemTClientError && error.uncertain) {
          this.pendingUncertain = { transaction, stage: error.stage };
          throw error;
        }
        try {
          await this.client.control({ action: "abort", session: this._sessionId, lease, transaction, epoch: this._epoch });
        } catch {
          // Preserve original error if abort fails.
        }
        throw error;
      }
    }

    return { session: this._sessionId, epoch: this._epoch, transactions, chunksCommitted, tokensCommitted };
  }

  private async transferSnapshot(action: "export" | "import", ref: string | MemTSnapshotTarget): Promise<MemTSnapshotExportResult> {
    this.assertOpen(action);
    this.assertNoUncertainWrite(action);
    const lease = await this.ensureLease();
    const spec: MemTSnapshotTarget = typeof ref === "string" ? { path: ref } : ref;
    spec.assertCurrent?.();
    const res = await this.client.control(
      omitUndefined({ action, session: this._sessionId, lease, epoch: this._epoch, path: spec.path, name: spec.name }),
    );
    return omitUndefined({
      session: this._sessionId,
      epoch: res.epoch ?? this._epoch,
      snapshotPath: res.snapshot_path,
      snapshotName: res.snapshot_name,
      raw: res.raw,
    });
  }

  async saveSnapshot(target: string | MemTSnapshotTarget): Promise<MemTSnapshotExportResult> {
    return this.transferSnapshot("export", target);
  }

  async loadSnapshot(source: string | MemTSnapshotTarget): Promise<MemTSnapshotImportResult> {
    return this.transferSnapshot("import", source);
  }

  private inspectServer(): Promise<MemTControlResponse> {
    return this.client.control(
      omitUndefined({
        action: "inspect" as const,
        session: this._sessionId,
        lease: this._lease ?? undefined,
        epoch: this._epoch,
      }),
    );
  }

  async status(): Promise<MemTSessionStatus> {
    const serverState = !this._closed ? (await this.inspectServer()).state : undefined;
    return omitUndefined({
      session: this._sessionId,
      epoch: this._epoch,
      lease: this._lease,
      memoryRead: this._memoryRead,
      retainKv: this._retainKv,
      closed: this._closed,
      pendingUncertainTransaction: this.pendingUncertain,
      serverState,
    });
  }

  async recover(): Promise<MemTRecoveryReport> {
    const previousEpoch = this._epoch;
    const freshCaps = await this.client.getCapabilities();
    this._capabilities = freshCaps;

    const finish = (
      status: MemTRecoveryReport["status"],
      safeToRetry: boolean,
      extra: { epochChanged?: boolean; transaction?: string; transactionState?: string; receipt?: MemTTransactionReceipt } = {},
    ): MemTRecoveryReport => {
      this.pendingUncertain = null;
      return omitUndefined({
        status,
        epochChanged: extra.epochChanged ?? false,
        previousEpoch,
        currentEpoch: this._epoch,
        transaction: extra.transaction,
        transactionState: extra.transactionState,
        safeToRetry,
        receipt: extra.receipt,
      });
    };

    if (freshCaps.epoch !== previousEpoch) {
      const uncertainTx = this.pendingUncertain?.transaction;
      this._epoch = freshCaps.epoch;
      this._lease = null;
      return finish("epoch_changed", false, omitUndefined({ epochChanged: true, transaction: uncertainTx, transactionState: "lost_after_restart" }));
    }

    const state = (await this.inspectServer()).state;
    const targetTx = this.pendingUncertain?.transaction ?? state?.active_transaction ?? undefined;
    if (targetTx === undefined) return finish("clean", true);

    const receipt =
      state?.transactions[targetTx] ??
      (state?.last_transaction?.transaction === targetTx ? state.last_transaction : undefined);
    if (receipt !== undefined && (receipt.state === "published" || receipt.state === "committed")) {
      return finish("reconciled_committed", false, { transaction: targetTx, transactionState: receipt.state, receipt });
    }
    if (receipt?.state === "open" || state?.active_transaction === targetTx) {
      const lease = await this.ensureLease();
      await this.client.control({ action: "abort", session: this._sessionId, lease, transaction: targetTx, epoch: this._epoch });
      return finish("aborted_open_transaction", true, omitUndefined({ transaction: targetTx, transactionState: "aborted", receipt }));
    }
    return finish("reconciled_aborted", true, omitUndefined({ transaction: targetTx, transactionState: receipt?.state ?? "aborted", receipt }));
  }

  async reset(options: { readonly memoryRead?: boolean; readonly retainKv?: boolean } = {}): Promise<void> {
    if (!this._closed) {
      try {
        await this.client.control(
          omitUndefined({ action: "close" as const, session: this._sessionId, lease: this._lease ?? undefined, epoch: this._epoch }),
        );
      } catch {
        // Ignore close errors if server restarted or session expired.
      }
    }
    const freshCaps = await this.client.getCapabilities();
    const opened = await this.client.openServerSession({
      epoch: freshCaps.epoch,
      ttl: this.leaseTtlSeconds,
      memoryRead: options.memoryRead ?? this._memoryRead,
      retainKv: options.retainKv ?? this._retainKv,
      acquireLease: true,
      context: "reset",
    });
    this._sessionId = opened.sessionId;
    this._epoch = opened.epoch;
    this._capabilities = freshCaps;
    this._lease = opened.lease;
    this._memoryRead = opened.memoryRead;
    this._retainKv = opened.retainKv;
    this.pendingUncertain = null;
    this._closed = false;
  }

  async close(): Promise<void> {
    if (this._closed) return;
    this._closed = true;
    const activeLease = this._lease;
    this._lease = null;
    if (activeLease !== null) {
      try {
        await this.client.control({ action: "release", session: this._sessionId, lease: activeLease, epoch: this._epoch });
      } catch {
        // Best-effort release before close.
      }
    }
    try {
      await this.client.control({ action: "close", session: this._sessionId, epoch: this._epoch });
    } catch {
      // Best-effort close.
    }
  }
}
