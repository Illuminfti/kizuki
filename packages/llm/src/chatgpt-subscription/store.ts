import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { isNonEmptyString, isPlainObject } from "@kizuki/core";
import {
  CHATGPT_SUBSCRIPTION_CREDENTIAL_KEY,
  CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
  CHATGPT_SUBSCRIPTION_TERMS_DISCLOSURE,
  ChatGptSubscriptionError,
  type ChatGptSubscriptionHealthState,
  type ChatGptSubscriptionStatus,
  type ChatGptTokenRecord,
} from "./types";

const MAX_STORE_FILE_BYTES = 64 * 1024;
const DEFAULT_LOCK_TIMEOUT_MS = 15_000;
const DEFAULT_LOCK_STALE_MS = 30_000;
const LOCK_POLL_MS = 25;
const HOST_ID_RE = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** In-process mutex chain so concurrent promises in the same PID serialize cleanly before touching the cross-process lockfile. */
const inProcessLocks = new Map<string, Promise<void>>();

export interface ChatGptStoreOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly credentialsDir?: string;
  readonly now?: () => Date;
  readonly lockTimeoutMs?: number;
  readonly lockStaleMs?: number;
  readonly signal?: AbortSignal;
}

export interface ChatGptStorePaths {
  readonly dir: string;
  readonly tokensPath: string;
  readonly healthPath: string;
  readonly hostIdPath: string;
  readonly lockPath: string;
}

/**
 * Resolve Kizuki's private credential store directory outside the vault and serve.toml.
 * Never reads or copies tokens from any external CLI or third-party auth store.
 */
export function resolveCredentialsDir(options: ChatGptStoreOptions = {}): string {
  if (options.credentialsDir !== undefined) {
    if (!isAbsolute(options.credentialsDir)) {
      throw new ChatGptSubscriptionError("store_error", "credentialsDir must be an absolute path", false);
    }
    return options.credentialsDir;
  }
  const env = options.env ?? process.env;
  const override = env["KIZUKI_CREDENTIALS_DIR"];
  if (isNonEmptyString(override)) {
    if (!isAbsolute(override)) {
      throw new ChatGptSubscriptionError("store_error", "KIZUKI_CREDENTIALS_DIR must be an absolute path", false);
    }
    return override;
  }
  const xdgConfig = env["XDG_CONFIG_HOME"];
  if (isNonEmptyString(xdgConfig) && isAbsolute(xdgConfig)) {
    return join(xdgConfig, "kizuki", "credentials");
  }
  const home = env["HOME"];
  if (isNonEmptyString(home) && isAbsolute(home)) {
    return join(home, ".config", "kizuki", "credentials");
  }
  return join(homedir(), ".config", "kizuki", "credentials");
}

export function chatGptStorePaths(options: ChatGptStoreOptions = {}): ChatGptStorePaths {
  const dir = resolveCredentialsDir(options);
  return {
    dir,
    tokensPath: join(dir, `${CHATGPT_SUBSCRIPTION_CREDENTIAL_KEY}.json`),
    healthPath: join(dir, `${CHATGPT_SUBSCRIPTION_CREDENTIAL_KEY}.health.json`),
    hostIdPath: join(dir, `${CHATGPT_SUBSCRIPTION_CREDENTIAL_KEY}.host-id`),
    lockPath: join(dir, `${CHATGPT_SUBSCRIPTION_CREDENTIAL_KEY}.refresh.lock`),
  };
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new ChatGptSubscriptionError("store_error", "credential store directory is unsafe", false);
  }
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best-effort on filesystems where chmod is restricted.
  }
}

function writeAtomicPrivateFile(path: string, contents: string): void {
  const parent = dirname(path);
  ensurePrivateDir(parent);
  const tempPath = join(parent, `.tmp.${process.pid}.${randomUUID()}`);
  const fd = openSync(tempPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    const buffer = Buffer.from(contents, "utf8");
    let offset = 0;
    while (offset < buffer.byteLength) {
      offset += writeSync(fd, buffer, offset, buffer.byteLength - offset);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tempPath, path);
    chmodSync(path, 0o600);
    try {
      const dirFd = openSync(parent, constants.O_RDONLY);
      try {
        fsyncSync(dirFd);
      } finally {
        closeSync(dirFd);
      }
    } catch {
      // Directory fsync is best-effort on filesystems that do not support it.
    }
  } catch (error) {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {
      // Cleanup is best-effort.
    }
    throw new ChatGptSubscriptionError("store_error", "failed to write credential store file atomically", false, {
      cause: error,
    });
  }
}

function readPrivateFileStrict(path: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw new ChatGptSubscriptionError("store_error", "credential store file cannot be opened safely", false, {
      cause: error,
    });
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_STORE_FILE_BYTES) {
      throw new ChatGptSubscriptionError("store_error", "credential store file is invalid or oversized", false);
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new ChatGptSubscriptionError(
        "store_error",
        "credential store file permissions must be owner-only (0600)",
        false,
      );
    }
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const read = readSync(fd, buf, offset, stat.size - offset, null);
      if (read === 0) break;
      offset += read;
    }
    return buf.subarray(0, offset).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function validateTokenRecord(raw: unknown): ChatGptTokenRecord {
  if (!isPlainObject(raw)) {
    throw new ChatGptSubscriptionError("store_error", "stored credential record is malformed", false);
  }
  if (raw["schema"] !== "kizuki.chatgpt-subscription.tokens/v1") {
    throw new ChatGptSubscriptionError("store_error", "stored credential schema is unsupported", false);
  }
  const accessToken = raw["access_token"];
  const refreshToken = raw["refresh_token"];
  const expiresAt = raw["expires_at"];
  const scope = raw["scope"];
  const tokenType = raw["token_type"];
  const clientId = raw["client_id"];
  const hostId = raw["host_id"];
  const accountId = raw["account_id"];
  const accountEmail = raw["account_email"];
  const planType = raw["plan_type"];
  const retentionClass = raw["retention_class"];
  const updatedAt = raw["updated_at"];

  if (
    !isNonEmptyString(accessToken) ||
    (refreshToken !== null && !isNonEmptyString(refreshToken)) ||
    !isNonEmptyString(expiresAt) ||
    !Number.isFinite(Date.parse(expiresAt)) ||
    typeof scope !== "string" ||
    tokenType !== "Bearer" ||
    !isNonEmptyString(clientId) ||
    !isNonEmptyString(hostId) ||
    (accountId !== null && typeof accountId !== "string") ||
    (accountEmail !== null && typeof accountEmail !== "string") ||
    (planType !== null && typeof planType !== "string") ||
    retentionClass !== CHATGPT_SUBSCRIPTION_RETENTION_CLASS ||
    !isNonEmptyString(updatedAt)
  ) {
    throw new ChatGptSubscriptionError("store_error", "stored credential record has invalid fields", false);
  }
  return {
    schema: "kizuki.chatgpt-subscription.tokens/v1",
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_at: expiresAt,
    scope,
    token_type: "Bearer",
    client_id: clientId,
    host_id: hostId,
    account_id: accountId,
    account_email: accountEmail,
    plan_type: planType,
    retention_class: CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
    updated_at: updatedAt,
  };
}

export function readChatGptTokens(options: ChatGptStoreOptions = {}): ChatGptTokenRecord | null {
  const { tokensPath } = chatGptStorePaths(options);
  const raw = readPrivateFileStrict(tokensPath);
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ChatGptSubscriptionError("store_error", "stored credential record is not valid JSON", false, {
      cause: error,
    });
  }
  return validateTokenRecord(parsed);
}

export function writeChatGptTokens(record: ChatGptTokenRecord, options: ChatGptStoreOptions = {}): void {
  const validated = validateTokenRecord(record);
  const { tokensPath } = chatGptStorePaths(options);
  writeAtomicPrivateFile(tokensPath, `${JSON.stringify(validated, null, 2)}\n`);
}

export function deleteChatGptTokens(options: ChatGptStoreOptions = {}): boolean {
  const { tokensPath } = chatGptStorePaths(options);
  try {
    unlinkSync(tokensPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new ChatGptSubscriptionError("store_error", "failed to delete stored credentials", false, {
      cause: error,
    });
  }
}

export function readOrCreateHostId(options: ChatGptStoreOptions = {}): string {
  const { hostIdPath } = chatGptStorePaths(options);
  try {
    const existing = readPrivateFileStrict(hostIdPath)?.trim();
    if (existing !== undefined && HOST_ID_RE.test(existing)) {
      return existing;
    }
  } catch {
    // Regenerate an opaque host ID if the host-id file is corrupt.
  }
  const hostId = `urn:uuid:${randomUUID()}`;
  writeAtomicPrivateFile(hostIdPath, `${hostId}\n`);
  return hostId;
}

export function readHostId(options: ChatGptStoreOptions = {}): string | null {
  const { hostIdPath } = chatGptStorePaths(options);
  try {
    const existing = readPrivateFileStrict(hostIdPath)?.trim();
    return existing !== undefined && HOST_ID_RE.test(existing) ? existing : null;
  } catch {
    return null;
  }
}

export function readChatGptHealthState(options: ChatGptStoreOptions = {}): ChatGptSubscriptionHealthState | null {
  const { healthPath } = chatGptStorePaths(options);
  let raw: string | null;
  try {
    raw = readPrivateFileStrict(healthPath);
  } catch {
    return null;
  }
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed) || parsed["schema"] !== "kizuki.chatgpt-subscription.health/v1") return null;
    return {
      schema: "kizuki.chatgpt-subscription.health/v1",
      signed_in: parsed["signed_in"] === true,
      has_refresh_token: parsed["has_refresh_token"] === true,
      expires_at: typeof parsed["expires_at"] === "string" ? parsed["expires_at"] : null,
      account_email: typeof parsed["account_email"] === "string" ? parsed["account_email"] : null,
      plan_type: typeof parsed["plan_type"] === "string" ? parsed["plan_type"] : null,
      host_id: typeof parsed["host_id"] === "string" ? parsed["host_id"] : null,
      rate_limited_until: typeof parsed["rate_limited_until"] === "string" ? parsed["rate_limited_until"] : null,
      usage_cap_reached: parsed["usage_cap_reached"] === true,
      last_error_code: typeof parsed["last_error_code"] === "string" ? (parsed["last_error_code"] as ChatGptSubscriptionHealthState["last_error_code"]) : null,
      last_error_at: typeof parsed["last_error_at"] === "string" ? parsed["last_error_at"] : null,
      last_ok_at: typeof parsed["last_ok_at"] === "string" ? parsed["last_ok_at"] : null,
      retention_class: CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
      updated_at: typeof parsed["updated_at"] === "string" ? parsed["updated_at"] : new Date(0).toISOString(),
    };
  } catch {
    return null;
  }
}

export function writeChatGptHealthState(
  state: Omit<ChatGptSubscriptionHealthState, "schema" | "retention_class">,
  options: ChatGptStoreOptions = {},
): ChatGptSubscriptionHealthState {
  const record: ChatGptSubscriptionHealthState = {
    schema: "kizuki.chatgpt-subscription.health/v1",
    signed_in: state.signed_in,
    has_refresh_token: state.has_refresh_token,
    expires_at: state.expires_at,
    account_email: state.account_email,
    plan_type: state.plan_type,
    host_id: state.host_id,
    rate_limited_until: state.rate_limited_until,
    usage_cap_reached: state.usage_cap_reached,
    last_error_code: state.last_error_code,
    last_error_at: state.last_error_at,
    last_ok_at: state.last_ok_at,
    retention_class: CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
    updated_at: state.updated_at,
  };
  const { healthPath } = chatGptStorePaths(options);
  writeAtomicPrivateFile(healthPath, `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

export function updateChatGptHealthState(
  patch: Partial<Omit<ChatGptSubscriptionHealthState, "schema" | "retention_class">>,
  options: ChatGptStoreOptions = {},
): ChatGptSubscriptionHealthState {
  const now = (options.now ?? (() => new Date()))().toISOString();
  const prev = readChatGptHealthState(options);
  return writeChatGptHealthState(
    {
      signed_in: patch.signed_in ?? prev?.signed_in ?? false,
      has_refresh_token: patch.has_refresh_token ?? prev?.has_refresh_token ?? false,
      expires_at: patch.expires_at !== undefined ? patch.expires_at : (prev?.expires_at ?? null),
      account_email: patch.account_email !== undefined ? patch.account_email : (prev?.account_email ?? null),
      plan_type: patch.plan_type !== undefined ? patch.plan_type : (prev?.plan_type ?? null),
      host_id: patch.host_id !== undefined ? patch.host_id : (prev?.host_id ?? readHostId(options)),
      rate_limited_until:
        patch.rate_limited_until !== undefined ? patch.rate_limited_until : (prev?.rate_limited_until ?? null),
      usage_cap_reached: patch.usage_cap_reached ?? prev?.usage_cap_reached ?? false,
      last_error_code: patch.last_error_code !== undefined ? patch.last_error_code : (prev?.last_error_code ?? null),
      last_error_at: patch.last_error_at !== undefined ? patch.last_error_at : (prev?.last_error_at ?? null),
      last_ok_at: patch.last_ok_at !== undefined ? patch.last_ok_at : (prev?.last_ok_at ?? null),
      updated_at: patch.updated_at ?? now,
    },
    options,
  );
}

/** Read-only secret-free status projection for doctor, CLI model status, and local App. */
export function inspectChatGptSubscriptionStatus(options: ChatGptStoreOptions = {}): ChatGptSubscriptionStatus {
  const nowMs = (options.now ?? (() => new Date()))().getTime();
  let tokens: ChatGptTokenRecord | null = null;
  let storeCorrupt = false;
  try {
    tokens = readChatGptTokens(options);
  } catch {
    storeCorrupt = true;
  }
  const health = readChatGptHealthState(options);
  const signedIn = tokens !== null;
  const expiresAt = tokens?.expires_at ?? (signedIn ? (health?.expires_at ?? null) : null);
  const expiresMs = expiresAt !== null ? Date.parse(expiresAt) : Number.NaN;
  const expired = signedIn && (!Number.isFinite(expiresMs) || expiresMs <= nowMs);
  const rateLimitedUntil = health?.rate_limited_until ?? null;
  const rateLimitedMs = rateLimitedUntil !== null ? Date.parse(rateLimitedUntil) : Number.NaN;
  const rateLimited = Number.isFinite(rateLimitedMs) && rateLimitedMs > nowMs;

  return {
    signedIn,
    hasRefreshToken: tokens?.refresh_token !== null && tokens !== null,
    expiresAt,
    expired,
    accountEmail: signedIn ? (tokens?.account_email ?? health?.account_email ?? null) : null,
    planType: signedIn ? (tokens?.plan_type ?? health?.plan_type ?? null) : null,
    hostId: tokens?.host_id ?? health?.host_id ?? readHostId(options),
    rateLimitedUntil: rateLimited ? rateLimitedUntil : null,
    rateLimited,
    usageCapReached: rateLimited && health?.usage_cap_reached === true,
    lastErrorCode: storeCorrupt ? "store_error" : (health?.last_error_code ?? null),
    lastErrorAt: health?.last_error_at ?? null,
    lastOkAt: health?.last_ok_at ?? null,
    retentionClass: CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
    termsDisclosure: CHATGPT_SUBSCRIPTION_TERMS_DISCLOSURE,
  };
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // EPERM means the process exists under another UID; ESRCH means it is gone.
    return code === "EPERM";
  }
}

interface LockPayload {
  readonly pid: number;
  readonly token: string;
  readonly created_at_ms: number;
}

function tryReclaimStaleLock(lockPath: string, staleMs: number, nowMs: number): boolean {
  let beforeStat;
  try {
    beforeStat = lstatSync(lockPath);
  } catch {
    return true;
  }
  if (beforeStat.isSymbolicLink() || !beforeStat.isFile()) return false;

  let raw = "";
  let fd: number | undefined;
  try {
    fd = openSync(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096) return false;
    const buf = Buffer.alloc(stat.size);
    const n = readSync(fd, buf, 0, stat.size, null);
    raw = buf.subarray(0, n).toString("utf8");
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }

  let stale = false;
  if (raw.trim().length === 0) {
    stale = nowMs - beforeStat.mtimeMs > Math.min(staleMs, 2_000);
  } else {
    try {
      const parsed = JSON.parse(raw) as Partial<LockPayload>;
      const pid = typeof parsed.pid === "number" ? parsed.pid : -1;
      const created = typeof parsed.created_at_ms === "number" ? parsed.created_at_ms : beforeStat.mtimeMs;
      if (!isPidAlive(pid) || nowMs - created > staleMs) {
        stale = true;
      }
    } catch {
      stale = nowMs - beforeStat.mtimeMs > staleMs;
    }
  }
  if (!stale) return false;

  try {
    const check = lstatSync(lockPath);
    if (check.ino !== beforeStat.ino || check.dev !== beforeStat.dev) return false;
    unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function sleepAsync(ms: number, signal?: AbortSignal): Promise<void> {
  if (isAborted(signal) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function waitForTurn(
  prev: Promise<void>,
  deadline: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (isAborted(signal)) {
    return Promise.reject(new ChatGptSubscriptionError("aborted", "ChatGPT credential refresh aborted", false));
  }
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    return Promise.reject(
      new ChatGptSubscriptionError("lock_timeout", "timed out waiting for ChatGPT credential refresh lock", true),
    );
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new ChatGptSubscriptionError("aborted", "ChatGPT credential refresh aborted", false));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new ChatGptSubscriptionError("lock_timeout", "timed out waiting for ChatGPT credential refresh lock", true),
      );
    }, remaining);
    signal?.addEventListener("abort", onAbort, { once: true });
    prev.then(
      () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      },
      () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      },
    );
  });
}

/**
 * Acquire both an in-process serialization mutex and a cross-process advisory
 * lockfile next to the credential store so concurrent daemon and CLI processes
 * never race on single-use rotating refresh tokens.
 */
export async function withRefreshLock<T>(
  work: () => Promise<T>,
  options: ChatGptStoreOptions = {},
): Promise<T> {
  const signal = options.signal;
  if (isAborted(signal)) {
    throw new ChatGptSubscriptionError("aborted", "ChatGPT credential refresh aborted", false);
  }
  const { dir, lockPath } = chatGptStorePaths(options);
  ensurePrivateDir(dir);
  const timeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
  const now = options.now ?? (() => new Date());
  if (timeoutMs <= 0) {
    throw new ChatGptSubscriptionError("lock_timeout", "timed out waiting for ChatGPT credential refresh lock", true);
  }
  const deadline = Date.now() + timeoutMs;

  const prev = inProcessLocks.get(lockPath) ?? Promise.resolve();
  let releaseInProcess!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseInProcess = resolve;
  });
  const chained = prev.then(() => gate);
  inProcessLocks.set(lockPath, chained);
  void chained.then(() => {
    if (inProcessLocks.get(lockPath) === chained) {
      inProcessLocks.delete(lockPath);
    }
  });

  try {
    await waitForTurn(prev, deadline, signal);
    const token = randomUUID();
    let acquiredIno: number | null = null;
    let acquiredDev: number | null = null;

    while (true) {
      if (isAborted(signal)) {
        throw new ChatGptSubscriptionError("aborted", "ChatGPT credential refresh aborted", false);
      }
      let fd: number | undefined;
      try {
        fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
        const payload: LockPayload = {
          pid: process.pid,
          token,
          created_at_ms: now().getTime(),
        };
        const text = `${JSON.stringify(payload)}\n`;
        writeSync(fd, text);
        fsyncSync(fd);
        const st = fstatSync(fd);
        acquiredIno = st.ino;
        acquiredDev = st.dev;
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") {
          throw new ChatGptSubscriptionError("store_error", "failed to acquire credential refresh lock", true, {
            cause: error,
          });
        }
        if (tryReclaimStaleLock(lockPath, staleMs, now().getTime())) {
          continue;
        }
        if (isAborted(signal)) {
          throw new ChatGptSubscriptionError("aborted", "ChatGPT credential refresh aborted", false);
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new ChatGptSubscriptionError(
            "lock_timeout",
            "timed out waiting for ChatGPT credential refresh lock",
            true,
          );
        }
        await sleepAsync(Math.min(LOCK_POLL_MS, remaining), signal);
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    }

    try {
      if (isAborted(signal)) {
        throw new ChatGptSubscriptionError("aborted", "ChatGPT credential refresh aborted", false);
      }
      return await work();
    } finally {
      try {
        const st = lstatSync(lockPath);
        if (st.isFile() && st.ino === acquiredIno && st.dev === acquiredDev) {
          unlinkSync(lockPath);
        }
      } catch {
        // Lockfile already removed.
      }
    }
  } finally {
    releaseInProcess();
  }
}
