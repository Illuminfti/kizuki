import { HealthReport, KizukiError, freezeManifest, isPlainObject, validateEventInput, withDeadline } from "@kizuki/core";
import type { AttachmentRef, CaptureEventInput, Connector, Cursor, Manifest, SecretResolver, SyncBatch } from "@kizuki/core";
import { BEEPER_CURSOR_SCHEMA, encodeBeeperCursor, parseBeeperCursor } from "./cursor";
import type { BeeperCursor } from "./cursor";

export const BEEPER_CONNECTOR_ID = "kizuki.beeper" as const;
const DEFAULT_BASE_URL = "http://127.0.0.1:23373";
const PAGE_LIMIT = 20;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const ATTACHMENT_TYPES = new Set(["unknown", "img", "video", "audio"]);

export interface BeeperConnectorConfig { base_url?: string; token_secret_ref: string; }
export type BeeperFetch = (input: URL, init: RequestInit) => Promise<Response>;
export interface BeeperConnectorDeps { fetch: BeeperFetch; now: () => Date; }

const MANIFEST: Manifest = freezeManifest({
  schema: "kizuki.connector/v1", connector_id: BEEPER_CONNECTOR_ID, version: "0.1.0",
  contract_minor: 1, implementation: "@kizuki/connector-beeper", allowed_egress: ["127.0.0.1"],
  cursor_schema: BEEPER_CURSOR_SCHEMA, kinds: ["message"],
  capabilities: { backfill: true, sync: true, tombstones: true, purge: false, fixture: true, sync_from_backfill_before_first_success: true },
  required_secrets: [], emits_sensitivity_hint: true, default_sensitivity: "private", sensitivity_floor: "personal", auth_modes: ["secret_ref"],
});

interface Config { baseUrl: URL; tokenRef: string; }
interface Message { id: string; accountID: string; chatID: string; senderID?: string; sortKey: string; timestamp: string; text?: string; attachments: Attachment[]; isDeleted?: boolean; editedTimestamp?: string; }
interface Attachment { id?: string; fileName?: string; fileSize?: number; mimeType?: string; type: "unknown" | "img" | "video" | "audio"; }
interface Page { items: Message[]; hasMore: boolean; oldestCursor?: string; newestCursor?: string; }

export class BeeperConnector implements Connector {
  readonly #config: Config;
  readonly #deps: BeeperConnectorDeps;
  readonly #manifest: Manifest;
  #token: string | null = null;
  #revoked = false;
  #lastSuccessAt: string | undefined;

  constructor(config: BeeperConnectorConfig, deps: Partial<BeeperConnectorDeps> = {}) {
    this.#config = parseConfig(config);
    this.#manifest = freezeManifest({ ...MANIFEST, required_secrets: [this.#config.tokenRef] });
    this.#deps = { fetch: deps.fetch ?? ((input, init) => fetch(input, init)), now: deps.now ?? (() => new Date()) };
  }
  manifest(): Manifest { return this.#manifest; }
  backfill(cursor: Cursor | null): Promise<SyncBatch> { return this.#advance(cursor, "backfill"); }
  sync(cursor: Cursor | null): Promise<SyncBatch> { return this.#advance(cursor, "sync"); }
  async revoke(): Promise<void> { this.#revoked = true; this.#token = null; }
  async connect(resolve: SecretResolver): Promise<void> {
    this.#assertActive();
    let token: string;
    try { token = await resolve(this.#config.tokenRef); } catch { throw unavailable("connection token could not be resolved"); }
    if (token.length === 0 || Buffer.byteLength(token) > 16 * 1024) throw unavailable("connection token is invalid");
    this.#token = token;
  }
  async health(): Promise<HealthReport> {
    const checked_at = this.#deps.now().toISOString();
    if (this.#revoked) return new HealthReport({ state: "disabled", checked_at, detail: "access was revoked" });
    if (this.#token === null) return new HealthReport({ state: "unauthenticated", checked_at, detail: "connect() has not been called" });
    try {
      const response = await this.#request("/v1/info");
      if (response.status === 401 || response.status === 403) return this.#health("unauthenticated", checked_at, "Beeper token was rejected");
      if (response.redirected || !response.ok) return this.#health("unreachable", checked_at, "Beeper Desktop did not accept the health probe");
      let parsed: unknown;
      try { parsed = JSON.parse(await boundedText(response)); } catch { return this.#health("misconfigured", checked_at, "Beeper Desktop returned an invalid health response"); }
      return isInfoResponse(parsed) ? this.#health("ok", checked_at) : this.#health("misconfigured", checked_at, "Beeper Desktop returned an invalid health response");
    } catch { return this.#health("unreachable", checked_at, "Beeper Desktop could not be reached"); }
  }
  async purgeSource(_subject_id: string): Promise<never> {
    this.#assertActive();
    throw new KizukiError("not_supported", "kizuki.beeper: source-side deletion is not supported by this read-only connector");
  }
  async fixture(): Promise<CaptureEventInput[]> {
    return [mapMessage({ id: "message-1", accountID: "account-1", chatID: "chat-1", senderID: "user-1", sortKey: "1", timestamp: "2026-01-02T03:04:05.000Z", text: "Synthetic Beeper message", attachments: [] }, "2026-01-02T03:04:06.000Z")];
  }
  async #advance(cursor: Cursor | null, mode: "backfill" | "sync"): Promise<SyncBatch> {
    this.#assertActive();
    if (this.#token === null) throw unavailable("connect() has not been called");
    const prior: BeeperCursor = cursor === null ? { schema: BEEPER_CURSOR_SCHEMA, phase: mode, before: null, after: null } : parseBeeperCursor(cursor);
    const walkingBack = mode === "backfill" || (prior.phase === "backfill" && prior.before !== null);
    const forward = !walkingBack && prior.after !== null;
    let page: Page;
    try { page = await this.#read(forward ? "after" : "before", forward ? prior.after : walkingBack ? prior.before : null); }
    catch (error) {
      if (error instanceof KizukiError && error.code !== "unreachable") throw error;
      return { events: [], cursor, status: "unavailable", detail: "Beeper Desktop could not be reached" };
    }
    const observed = this.#deps.now().toISOString();
    const events = page.items.map((item) => mapMessage(item, observed));
    if (events.some((event) => !validateEventInput(event).ok)) throw parseErr("malformed message");
    this.#lastSuccessAt = observed;
    return { events, ...(walkingBack ? this.#backward(prior, page) : this.#forward(prior, page)) };
  }
  #backward(prior: BeeperCursor, page: Page): { cursor: Cursor | null; has_more: boolean } {
    const next = page.hasMore ? page.oldestCursor : undefined;
    if (page.hasMore && (next === undefined || next === prior.before)) throw parseErr("invalid pagination cursor");
    const after = prior.before === null ? (page.newestCursor ?? prior.after) : prior.after;
    if (next !== undefined) return { cursor: encodeBeeperCursor({ phase: "backfill", before: next, after }), has_more: true };
    return { cursor: after === null ? null : encodeBeeperCursor({ phase: "sync", before: null, after }), has_more: false };
  }
  #forward(prior: BeeperCursor, page: Page): { cursor: Cursor | null; has_more: boolean } {
    if (prior.after === null) {
      const anchor = page.newestCursor ?? null;
      return { cursor: anchor === null ? null : encodeBeeperCursor({ phase: "sync", before: null, after: anchor }), has_more: false };
    }
    if (page.hasMore && (page.newestCursor === undefined || page.newestCursor === prior.after)) throw parseErr("invalid pagination cursor");
    return { cursor: encodeBeeperCursor({ phase: "sync", before: null, after: page.newestCursor ?? prior.after }), has_more: page.hasMore };
  }
  async #read(direction: "before" | "after", cursor: string | null): Promise<Page> {
    const url = new URL("/v1/messages/search", this.#config.baseUrl);
    for (const [k, v] of [["limit", String(PAGE_LIMIT)], ["direction", direction], ["excludeLowPriority", "false"], ["includeMuted", "true"]] as const) url.searchParams.set(k, v);
    if (cursor !== null) url.searchParams.set("cursor", cursor);
    let response: Response;
    try { response = await this.#request(url); } catch { throw unavailable("Beeper Desktop could not be reached"); }
    if (response.redirected || !response.ok) throw unavailable(response.status === 401 || response.status === 403 ? "Beeper token was rejected" : "Beeper Desktop request failed");
    return parsePage(await boundedText(response), direction);
  }
  #request(path: string | URL): Promise<Response> {
    const url = typeof path === "string" ? new URL(path, this.#config.baseUrl) : path;
    return this.#deps.fetch(url, { method: "GET", headers: { Authorization: `Bearer ${this.#token!}` }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
  }
  #health(state: "ok" | "misconfigured" | "unauthenticated" | "unreachable", checked_at: string, detail?: string): HealthReport {
    return new HealthReport({ state, checked_at, ...(detail === undefined ? {} : { detail }), ...(this.#lastSuccessAt === undefined ? {} : { last_success_at: this.#lastSuccessAt }) });
  }
  #assertActive(): void { if (this.#revoked) throw new KizukiError("unavailable", "kizuki.beeper: access was revoked"); }
}

export const createBeeperConnector = (config: BeeperConnectorConfig, deps?: Partial<BeeperConnectorDeps>): BeeperConnector => new BeeperConnector(config, deps);
const unavailable = (detail: string): KizukiError => new KizukiError("unreachable", `kizuki.beeper: ${detail}`);
const parseErr = (detail: string): KizukiError => new KizukiError("parse_error", `kizuki.beeper: ${detail}`);

function parseConfig(raw: unknown): Config {
  if (!isPlainObject(raw) || !Object.keys(raw).every((k) => k === "base_url" || k === "token_secret_ref") || typeof raw.token_secret_ref !== "string" || raw.token_secret_ref.length === 0) throw new KizukiError("misconfigured", "kizuki.beeper: token_secret_ref is required");
  const base = raw.base_url ?? DEFAULT_BASE_URL;
  if (typeof base !== "string") throw new KizukiError("misconfigured", "kizuki.beeper: base_url is invalid");
  let url: URL;
  try { url = new URL(base); } catch { throw new KizukiError("misconfigured", "kizuki.beeper: base_url is invalid"); }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new KizukiError("misconfigured", "kizuki.beeper: base_url must be an explicit http://127.0.0.1 loopback origin");
  return { baseUrl: url, tokenRef: raw.token_secret_ref };
}

/** Fixed-buffer bounded read with shared deadline; refusal never awaits stream cancellation. */
async function boundedText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) throw parseErr("response body is missing");
  try {
    const length = response.headers.get("content-length");
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BODY_BYTES)) throw parseErr("response is too large");
    const bytes = new Uint8Array(MAX_BODY_BYTES);
    let size = 0;
    const deadline = Date.now() + TIMEOUT_MS;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw unavailable("response body timed out");
      let part: Awaited<ReturnType<typeof reader.read>>;
      try { part = await withDeadline(reader.read(), remaining, "Beeper body deadline"); }
      catch { throw unavailable("response body could not be read"); }
      if (part.done) break;
      if (size + part.value.byteLength > MAX_BODY_BYTES) throw parseErr("response is too large");
      bytes.set(part.value, size);
      size += part.value.byteLength;
    }
    return new TextDecoder().decode(bytes.subarray(0, size));
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally { reader.releaseLock(); }
}

function parsePage(text: string, direction: "before" | "after"): Page {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw parseErr("malformed response"); }
  if (!isPlainObject(raw) || !Array.isArray(raw.items) || typeof raw.hasMore !== "boolean" || raw.items.length > PAGE_LIMIT) throw parseErr("malformed response");
  const items = raw.items.map(parseMessage);
  if (raw.hasMore && items.length === 0) throw parseErr("empty page claims more history");
  const oldestCursor = optionalCursor(raw.oldestCursor), newestCursor = optionalCursor(raw.newestCursor);
  if (raw.hasMore && (direction === "before" ? oldestCursor : newestCursor) === undefined) throw parseErr("malformed pagination response");
  return { items, hasMore: raw.hasMore, ...(oldestCursor === undefined ? {} : { oldestCursor }), ...(newestCursor === undefined ? {} : { newestCursor }) };
}

function optionalCursor(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || v.length === 0 || Buffer.byteLength(v) > 8 * 1024) throw parseErr("malformed pagination response");
  return v;
}

const optBoundedStr = (v: unknown, max: number, nonEmpty: boolean): boolean =>
  v === undefined || (typeof v === "string" && (!nonEmpty || v.length > 0) && Buffer.byteLength(v) <= max);

function parseMessage(raw: unknown): Message {
  if (!isPlainObject(raw)) throw parseErr("malformed message");
  const req = ["id", "accountID", "chatID", "sortKey", "timestamp"] as const;
  if (!req.every((k) => typeof raw[k] === "string" && raw[k].length > 0) || (raw.senderID !== undefined && typeof raw.senderID !== "string") || (raw.text !== undefined && typeof raw.text !== "string") || Number.isNaN(Date.parse(raw.timestamp as string)) || (raw.isDeleted !== undefined && typeof raw.isDeleted !== "boolean") || (raw.editedTimestamp !== undefined && typeof raw.editedTimestamp !== "string")) throw parseErr("malformed message");
  return {
    id: raw.id as string, accountID: raw.accountID as string, chatID: raw.chatID as string,
    ...(typeof raw.senderID === "string" ? { senderID: raw.senderID } : {}),
    sortKey: raw.sortKey as string, timestamp: new Date(raw.timestamp as string).toISOString(),
    ...(typeof raw.text === "string" ? { text: raw.text } : {}),
    attachments: parseAttachments(raw.attachments),
    ...(raw.isDeleted === true ? { isDeleted: true } : {}),
    ...(raw.editedTimestamp === undefined ? {} : { editedTimestamp: raw.editedTimestamp as string }),
  };
}

function parseAttachments(raw: unknown): Attachment[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 100) throw parseErr("malformed message");
  return raw.map((v) => {
    if (!isPlainObject(v) || typeof v.type !== "string" || !ATTACHMENT_TYPES.has(v.type) || !optBoundedStr(v.id, 2048, true) || !optBoundedStr(v.fileName, 512, false) || !optBoundedStr(v.mimeType, 256, true) || (v.fileSize !== undefined && (typeof v.fileSize !== "number" || !Number.isSafeInteger(v.fileSize) || v.fileSize < 0))) throw parseErr("malformed message");
    return { type: v.type as Attachment["type"], ...(typeof v.id === "string" ? { id: v.id } : {}), ...(typeof v.fileName === "string" ? { fileName: v.fileName } : {}), ...(typeof v.fileSize === "number" ? { fileSize: v.fileSize } : {}), ...(typeof v.mimeType === "string" ? { mimeType: v.mimeType } : {}) };
  });
}

function isInfoResponse(v: unknown): boolean {
  return isPlainObject(v) && isPlainObject(v.app) && isPlainObject(v.server) && typeof v.app.name === "string" && v.app.name.length > 0 && typeof v.app.version === "string" && v.app.version.length > 0 && typeof v.server.status === "string";
}

function mapMessage(m: Message, observed_at: string): CaptureEventInput {
  const deleted = m.isDeleted === true;
  const attachments: AttachmentRef[] = deleted ? [] : m.attachments.map((a, i) => ({
    attachment_id: a.id ?? `beeper:attachment:${JSON.stringify([m.accountID, m.chatID, m.id, i])}`,
    media_type: a.mimeType ?? "application/octet-stream",
    ...(a.fileName === undefined ? {} : { filename: a.fileName }),
    ...(a.fileSize === undefined ? {} : { byte_size: a.fileSize }),
  }));
  return {
    schema: "kizuki.event/v1", connector_id: BEEPER_CONNECTOR_ID,
    source_record_id: JSON.stringify([m.accountID, m.chatID, m.id]), kind: "message",
    occurred_at: m.timestamp, observed_at, text: deleted ? "" : (m.text ?? ""),
    subjects: [...(m.senderID === undefined ? [] : [{ subject_id: `beeper:sender:${JSON.stringify([m.accountID, m.senderID])}`, role: "from" as const }]), { subject_id: `beeper:chat:${JSON.stringify([m.accountID, m.chatID])}`, role: "about" }],
    sensitivity_hint: "private", deleted, attachments,
    metadata: { source_kind: "beeper", account_id: m.accountID, chat_id: m.chatID, message_id: m.id, sender_id: m.senderID ?? null, sort_key: m.sortKey, edited_timestamp: m.editedTimestamp ?? null },
  };
}
