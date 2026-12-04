import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  buildPkce,
  isNonEmptyString,
  isPlainObject,
  loopbackTransport,
  type OAuthTransport,
} from "@kizuki/core";
import {
  deleteChatGptTokens,
  inspectChatGptSubscriptionStatus,
  readChatGptTokens,
  readOrCreateHostId,
  updateChatGptHealthState,
  withRefreshLock,
  writeChatGptTokens,
  type ChatGptStoreOptions,
} from "./store";
import {
  CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
  ChatGptSubscriptionError,
  assertSafeEndpointUrl,
  redactSecrets,
  resolveChatGptEndpoints,
  type ChatGptAuthEndpointOverrides,
  type ChatGptAuthEndpoints,
  type ChatGptSubscriptionStatus,
  type ChatGptTokenRecord,
} from "./types";

const STATE_BYTES = 32;
const DEFAULT_LOGIN_TIMEOUT_MS = 300_000;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 10_000;
const DEFAULT_REFRESH_SKEW_MS = 60_000;
const MAX_DISCOVERY_BYTES = 256 * 1024;
const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

export interface ChatGptAuthorizationPrompt {
  readonly flow: "pkce_loopback" | "device_code";
  readonly provider: string;
  readonly authorizationUrl: string;
  readonly destination: string;
  readonly requestedAccess: readonly string[];
  readonly browserOpened: boolean;
  readonly userCode: string | null;
  readonly sshPortForward: string | null;
}

export interface ChatGptLoginOptions extends ChatGptStoreOptions {
  readonly endpoints?: ChatGptAuthEndpointOverrides;
  readonly transport?: OAuthTransport;
  readonly noBrowser?: boolean;
  readonly deviceCode?: boolean;
  /** When true, fail with device_code_unsupported instead of falling back to headless loopback. */
  readonly requireDeviceCode?: boolean;
  readonly openUrl?: (url: string) => Promise<void>;
  readonly notify?: (message: string) => void;
  readonly onAuthorization?: (prompt: ChatGptAuthorizationPrompt) => void;
  /** Optional interactive headless callback/code input for SSH/headless sessions without port forwarding. */
  readonly readManualCallback?: () => Promise<string | null>;
  readonly timeoutMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly randomBytes?: (length: number) => Uint8Array;
  readonly discoverMetadata?: (issuer: string) => Promise<Record<string, unknown> | null>;
}

export interface ChatGptRefreshOptions extends ChatGptStoreOptions {
  readonly endpoints?: ChatGptAuthEndpointOverrides;
  readonly transport?: OAuthTransport;
  readonly skewMs?: number;
  readonly forceRefresh?: boolean;
  readonly previousAccessToken?: string;
  readonly deadlineMs?: number;
}

export interface ChatGptLogoutOptions extends ChatGptStoreOptions {
  readonly endpoints?: ChatGptAuthEndpointOverrides;
  readonly transport?: OAuthTransport;
}

export interface ChatGptLogoutResult {
  readonly hadTokens: boolean;
  readonly revokedRemote: boolean;
  readonly remoteError: string | null;
  readonly status: ChatGptSubscriptionStatus;
}

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.byteLength !== right.byteLength) return false;
  return timingSafeEqual(left, right);
}

/** Decode non-secret display claims from an OIDC id_token payload without storing the JWT. */
function extractIdTokenClaims(idToken: unknown): {
  accountId: string | null;
  email: string | null;
  planType: string | null;
} {
  if (!isNonEmptyString(idToken)) {
    return { accountId: null, email: null, planType: null };
  }
  const parts = idToken.split(".");
  if (parts.length !== 3 || !parts[1]) {
    return { accountId: null, email: null, planType: null };
  }
  try {
    const payload: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (!isPlainObject(payload)) return { accountId: null, email: null, planType: null };
    const authClaim = isPlainObject(payload["https://api.openai.com/auth"])
      ? payload["https://api.openai.com/auth"]
      : null;
    const accountId =
      (authClaim && isNonEmptyString(authClaim["chatgpt_account_id"]) ? authClaim["chatgpt_account_id"] : null) ??
      (isNonEmptyString(payload["sub"]) ? payload["sub"] : null);
    const email = isNonEmptyString(payload["email"]) ? payload["email"] : null;
    const planType =
      (authClaim && isNonEmptyString(authClaim["chatgpt_plan_type"]) ? authClaim["chatgpt_plan_type"] : null) ??
      (isNonEmptyString(payload["plan_type"]) ? payload["plan_type"] : null);
    return { accountId, email, planType };
  } catch {
    return { accountId: null, email: null, planType: null };
  }
}

function responseErrorCode(body: unknown): string | undefined {
  if (!isPlainObject(body)) return undefined;
  const direct = body["error"];
  if (typeof direct === "string" && direct.length > 0) return direct;
  if (isPlainObject(direct) && typeof direct["code"] === "string" && direct["code"].length > 0) {
    return direct["code"];
  }
  return undefined;
}

export function buildChatGptAuthorizationUrl(
  endpoints: ChatGptAuthEndpoints,
  params: {
    readonly redirectUri: string;
    readonly state: string;
    readonly codeChallenge: string;
    readonly hostId: string;
  },
): string {
  const url = assertSafeEndpointUrl(endpoints.authorizationEndpoint, "authorization_endpoint");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", endpoints.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("scope", endpoints.scopes.join(" "));
  url.searchParams.set("resource", endpoints.resource);
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("agent_name_hint", endpoints.agentNameHint);
  url.searchParams.set("ext_agent_host_id", params.hostId);
  return url.toString();
}

function parseTokenRecordFromResponse(
  endpoints: ChatGptAuthEndpoints,
  hostId: string,
  status: number,
  body: unknown,
  now: Date,
  previous?: ChatGptTokenRecord,
): ChatGptTokenRecord {
  if (status !== 200) {
    const code = responseErrorCode(body);
    if ((status === 400 || status === 401) && code === "invalid_grant") {
      throw new ChatGptSubscriptionError("refresh_rejected", "ChatGPT refresh token was rejected (invalid_grant)", false, {
        status,
      });
    }
    throw new ChatGptSubscriptionError(
      "provider_error",
      `ChatGPT OAuth token request failed (http ${status}${code ? `: ${code}` : ""})`,
      status >= 500 || status === 429,
      { status },
    );
  }
  if (!isPlainObject(body)) {
    throw new ChatGptSubscriptionError("invalid_response", "ChatGPT OAuth token response was not a JSON object", false);
  }
  const accessToken = body["access_token"];
  const tokenType = body["token_type"];
  const expiresIn = body["expires_in"];
  if (!isNonEmptyString(accessToken)) {
    throw new ChatGptSubscriptionError("invalid_response", "ChatGPT OAuth token response is missing access_token", false);
  }
  if (typeof tokenType !== "string" || tokenType.toLowerCase() !== "bearer") {
    throw new ChatGptSubscriptionError("invalid_response", "ChatGPT OAuth token response has unsupported token_type", false);
  }
  if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new ChatGptSubscriptionError("invalid_response", "ChatGPT OAuth token response has invalid expires_in", false);
  }

  const rotatedRefresh = body["refresh_token"];
  let refreshToken: string | null;
  if (rotatedRefresh === undefined) {
    refreshToken = previous?.refresh_token ?? null;
  } else if (isNonEmptyString(rotatedRefresh)) {
    refreshToken = rotatedRefresh;
  } else {
    throw new ChatGptSubscriptionError("invalid_response", "ChatGPT OAuth token response has invalid refresh_token", false);
  }

  const grantedScope = body["scope"];
  if (grantedScope !== undefined && typeof grantedScope !== "string") {
    throw new ChatGptSubscriptionError("invalid_response", "ChatGPT OAuth token response has invalid scope", false);
  }

  const expiresAtDate = new Date(now.getTime() + expiresIn * 1000);
  if (Number.isNaN(expiresAtDate.getTime())) {
    throw new ChatGptSubscriptionError("invalid_response", "ChatGPT OAuth token expiry is out of range", false);
  }

  const claims = extractIdTokenClaims(body["id_token"]);
  return {
    schema: "kizuki.chatgpt-subscription.tokens/v1",
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_at: expiresAtDate.toISOString(),
    scope: grantedScope ?? previous?.scope ?? endpoints.scopes.join(" "),
    token_type: "Bearer",
    client_id: endpoints.clientId,
    host_id: hostId,
    account_id: claims.accountId ?? previous?.account_id ?? null,
    account_email: claims.email ?? previous?.account_email ?? null,
    plan_type: claims.planType ?? previous?.plan_type ?? null,
    retention_class: CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
    updated_at: now.toISOString(),
  };
}

async function fetchDiscoveryDocument(issuer: string): Promise<Record<string, unknown> | null> {
  const url = assertSafeEndpointUrl(`${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`, "openid_configuration");
  let response: Response;
  try {
    response = await fetch(url.href, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(DEFAULT_DISCOVERY_TIMEOUT_MS),
    });
  } catch {
    return null;
  }
  if (!response.ok || response.body === null) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > MAX_DISCOVERY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(combined));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function postFormSafe(
  transport: OAuthTransport,
  url: string,
  form: Record<string, string>,
  secrets: readonly (string | null | undefined)[],
): Promise<{ status: number; body: unknown }> {
  assertSafeEndpointUrl(url, "oauth_endpoint");
  try {
    return await transport.postForm(url, form);
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const isRedirect =
      (error instanceof Error &&
        (error.name === "UnexpectedRedirect" || raw.startsWith("UnexpectedRedirect") || raw.includes("redirect"))) ||
      false;
    if (isRedirect) {
      throw new ChatGptSubscriptionError("redirect_refused", "ChatGPT OAuth endpoint attempted an HTTP redirect", false);
    }
    const isTimeout =
      (error instanceof DOMException && error.name === "TimeoutError") ||
      (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"));
    if (isTimeout) {
      throw new ChatGptSubscriptionError("timeout", "ChatGPT OAuth request timed out", true);
    }
    throw new ChatGptSubscriptionError(
      "network",
      redactSecrets(`ChatGPT OAuth transport failed: ${raw}`, secrets),
      true,
    );
  }
}

async function loginWithDeviceCode(
  endpoints: ChatGptAuthEndpoints,
  deviceEndpoint: string,
  hostId: string,
  transport: OAuthTransport,
  options: ChatGptLoginOptions,
): Promise<ChatGptTokenRecord> {
  const now = options.now ?? (() => new Date());
  const wait = options.sleep ?? defaultSleep;
  const notify = options.notify ?? (() => {});
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
  assertSafeEndpointUrl(deviceEndpoint, "device_authorization_endpoint");

  const startResponse = await postFormSafe(
    transport,
    deviceEndpoint,
    {
      client_id: endpoints.clientId,
      scope: endpoints.scopes.join(" "),
      resource: endpoints.resource,
      agent_name_hint: endpoints.agentNameHint,
      ext_agent_host_id: hostId,
    },
    [],
  );
  if (startResponse.status !== 200 || !isPlainObject(startResponse.body)) {
    const code = responseErrorCode(startResponse.body);
    throw new ChatGptSubscriptionError(
      "provider_error",
      `ChatGPT device authorization failed (http ${startResponse.status}${code ? `: ${code}` : ""})`,
      startResponse.status >= 500,
      { status: startResponse.status },
    );
  }

  const deviceCode = startResponse.body["device_code"];
  const userCode = startResponse.body["user_code"];
  const verificationUri = startResponse.body["verification_uri"];
  const verificationUriComplete = startResponse.body["verification_uri_complete"];
  const expiresIn = startResponse.body["expires_in"];
  const rawInterval = startResponse.body["interval"];

  if (
    !isNonEmptyString(deviceCode) ||
    !isNonEmptyString(userCode) ||
    !isNonEmptyString(verificationUri) ||
    typeof expiresIn !== "number" ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0
  ) {
    throw new ChatGptSubscriptionError("invalid_response", "device authorization response is missing required fields", false);
  }
  const verifiedUri = assertSafeEndpointUrl(verificationUri, "verification_uri");
  if (verificationUriComplete !== undefined) {
    if (!isNonEmptyString(verificationUriComplete)) {
      throw new ChatGptSubscriptionError("invalid_response", "verification_uri_complete is invalid", false);
    }
    const verifiedComplete = assertSafeEndpointUrl(
      verificationUriComplete,
      "verification_uri_complete",
      { allowQuery: true },
    );
    if (verifiedComplete.origin !== verifiedUri.origin) {
      throw new ChatGptSubscriptionError(
        "invalid_endpoint",
        "verification_uri_complete must share the same origin as verification_uri",
        false,
      );
    }
  }

  let intervalSec =
    typeof rawInterval === "number" && Number.isFinite(rawInterval) && rawInterval > 0 ? rawInterval : 5;
  const deadlineMs = Math.min(now().getTime() + timeoutMs, now().getTime() + expiresIn * 1000);
  const authDestination = `${verifiedUri.origin}${verifiedUri.pathname}`;

  options.onAuthorization?.({
    flow: "device_code",
    provider: "ChatGPT (OpenAI)",
    authorizationUrl: verificationUriComplete ?? verificationUri,
    destination: authDestination,
    requestedAccess: endpoints.scopes,
    browserOpened: false,
    userCode,
    sshPortForward: null,
  });

  notify(
    `Open ${verificationUriComplete ?? verificationUri} in a browser and enter code: ${userCode}`,
  );

  const signal = options.signal;
  const secrets = [deviceCode];
  while (now().getTime() < deadlineMs) {
    if (isAborted(signal)) {
      throw new ChatGptSubscriptionError("aborted", "ChatGPT sign-in was cancelled", false);
    }
    const remaining = deadlineMs - now().getTime();
    if (remaining <= 0) break;
    await raceWithAbort(wait(Math.min(intervalSec * 1000, remaining)), signal);
    if (isAborted(signal)) {
      throw new ChatGptSubscriptionError("aborted", "ChatGPT sign-in was cancelled", false);
    }
    if (now().getTime() >= deadlineMs) break;

    const poll = await postFormSafe(
      transport,
      endpoints.tokenEndpoint,
      {
        grant_type: DEVICE_GRANT_TYPE,
        device_code: deviceCode,
        client_id: endpoints.clientId,
        resource: endpoints.resource,
        ext_agent_host_id: hostId,
      },
      secrets,
    );

    if (poll.status === 200) {
      return parseTokenRecordFromResponse(endpoints, hostId, poll.status, poll.body, now());
    }
    const err = responseErrorCode(poll.body);
    if (err === "authorization_pending") {
      continue;
    }
    if (err === "slow_down") {
      intervalSec += 5;
      continue;
    }
    if (err === "expired_token") {
      throw new ChatGptSubscriptionError("device_code_expired", "ChatGPT device code expired before sign-in completed", false);
    }
    if (err === "access_denied") {
      throw new ChatGptSubscriptionError("access_denied", "ChatGPT sign-in was denied by the user", false);
    }
    throw new ChatGptSubscriptionError(
      "provider_error",
      `ChatGPT device token polling failed (http ${poll.status}${err ? `: ${err}` : ""})`,
      poll.status >= 500,
      { status: poll.status },
    );
  }
  throw new ChatGptSubscriptionError("device_code_expired", "ChatGPT device sign-in timed out", false);
}

function parseCallbackInput(rawInput: string, expectedState: string, expectedRedirectPath: string): URL {
  const trimmed = rawInput.trim();
  if (trimmed.length === 0) {
    throw new ChatGptSubscriptionError("provider_error", "empty sign-in callback input", false);
  }
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new ChatGptSubscriptionError("provider_error", "pasted callback is not a valid URL", false);
    }
    return parsed;
  }
  // Support pasting a bare authorization code only when explicitly entered in manual headless fallback.
  const synthetic = new URL(`http://127.0.0.1${expectedRedirectPath}`);
  synthetic.searchParams.set("code", trimmed);
  synthetic.searchParams.set("state", expectedState);
  return synthetic;
}

function callbackPortFromRedirect(redirectUri: string): string | null {
  try {
    const parsed = new URL(redirectUri);
    return parsed.port.length > 0 ? parsed.port : null;
  } catch {
    return null;
  }
}

function raceWithAbort<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  if (signal.aborted) {
    return Promise.reject(new ChatGptSubscriptionError("aborted", "ChatGPT sign-in was cancelled", false));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new ChatGptSubscriptionError("aborted", "ChatGPT sign-in was cancelled", false));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function raceRefreshWithCallerLimits<T>(
  work: Promise<T>,
  deadlineAtMs: number | undefined,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (deadlineAtMs === undefined && signal === undefined) return work;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      // Allow a synchronous 200 response from the same turn to settle first so rotated tokens persist.
      queueMicrotask(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new ChatGptSubscriptionError("aborted", "ChatGPT credential refresh aborted", false));
      });
    };
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }
    if (deadlineAtMs !== undefined) {
      const remaining = Math.max(0, deadlineAtMs - Date.now());
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new ChatGptSubscriptionError("timeout", "ChatGPT credential refresh timed out", true));
      }, remaining);
    }
    work.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

async function loginWithPkceLoopback(
  endpoints: ChatGptAuthEndpoints,
  hostId: string,
  transport: OAuthTransport,
  options: ChatGptLoginOptions,
): Promise<ChatGptTokenRecord> {
  const signal = options.signal;
  if (isAborted(signal)) {
    throw new ChatGptSubscriptionError("aborted", "ChatGPT sign-in was cancelled", false);
  }
  const now = options.now ?? (() => new Date());
  const rng = options.randomBytes ?? ((n: number) => new Uint8Array(randomBytes(n)));
  const notify = options.notify ?? (() => {});
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
  const pkce = buildPkce(rng);
  const state = base64url(rng(STATE_BYTES));
  const secrets: (string | null | undefined)[] = [pkce.verifier, state];

  const listener = await transport.listen(endpoints.redirectPath);
  const redirectUrl = assertSafeEndpointUrl(listener.redirect_uri, "redirect_uri");
  if (redirectUrl.protocol !== "http:" || (redirectUrl.hostname !== "127.0.0.1" && redirectUrl.hostname !== "localhost" && redirectUrl.hostname !== "[::1]")) {
    await listener.close().catch(() => undefined);
    throw new ChatGptSubscriptionError("invalid_endpoint", "redirect_uri must be an http loopback address", false);
  }

  let closing = false;
  try {
    const authUrl = buildChatGptAuthorizationUrl(endpoints, {
      redirectUri: listener.redirect_uri,
      state,
      codeChallenge: pkce.challenge,
      hostId,
    });
    const parsedAuthUrl = new URL(authUrl);
    const authDestination = `${parsedAuthUrl.origin}${parsedAuthUrl.pathname}`;

    const callbackPromise = listener.callback();
    void callbackPromise.catch(() => undefined);

    let openedBrowser = false;
    if (!options.noBrowser && options.openUrl !== undefined) {
      try {
        await options.openUrl(authUrl);
        openedBrowser = true;
      } catch {
        openedBrowser = false;
      }
    }

    const port = callbackPortFromRedirect(listener.redirect_uri);
    const sshPortForward = port !== null ? `ssh -L ${port}:127.0.0.1:${port} <host>` : null;
    options.onAuthorization?.({
      flow: "pkce_loopback",
      provider: "ChatGPT (OpenAI)",
      authorizationUrl: authUrl,
      destination: authDestination,
      requestedAccess: endpoints.scopes,
      browserOpened: openedBrowser,
      userCode: null,
      sshPortForward,
    });

    if (!openedBrowser) {
      notify(
        options.noBrowser
          ? "Browser launch skipped (--no-browser)."
          : "No desktop browser could be opened on this machine.",
      );
      notify(`Open this URL to sign in with ChatGPT:\n${authUrl}`);
      if (sshPortForward !== null) {
        notify(
          `If signing in from another machine over SSH, forward the loopback callback port first:\n  ${sshPortForward}`,
        );
      }
    } else {
      notify(`Sign in with ChatGPT in your browser. If it did not open, visit:\n${authUrl}`);
    }

    const racers: Promise<URL>[] = [callbackPromise];
    if (options.noBrowser && options.readManualCallback !== undefined) {
      const manual = options
        .readManualCallback()
        .then((raw) => {
          if (raw === null || raw.trim().length === 0) {
            return new Promise<URL>(() => {
              // Empty input keeps waiting for the loopback callback.
            });
          }
          return parseCallbackInput(raw, state, endpoints.redirectPath);
        })
        .catch(() => new Promise<URL>(() => {}));
      racers.push(manual);
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const waitPromises: Promise<URL>[] = [
      Promise.race(racers),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new ChatGptSubscriptionError("timeout", "ChatGPT sign-in timed out waiting for callback", false)),
          timeoutMs,
        );
      }),
    ];
    if (signal !== undefined) {
      waitPromises.push(
        new Promise<never>((_resolve, reject) => {
          if (signal.aborted) {
            reject(new ChatGptSubscriptionError("aborted", "ChatGPT sign-in was cancelled", false));
            return;
          }
          onAbort = () => reject(new ChatGptSubscriptionError("aborted", "ChatGPT sign-in was cancelled", false));
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      );
    }
    const landed = await Promise.race(waitPromises).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
      if (signal !== undefined && onAbort !== undefined) {
        signal.removeEventListener("abort", onAbort);
      }
    });

    const returnedState = landed.searchParams.get("state");
    if (returnedState === null || !constantTimeEquals(returnedState, state)) {
      throw new ChatGptSubscriptionError(
        "state_mismatch",
        "ChatGPT sign-in callback state did not match",
        false,
      );
    }
    const providerErr = landed.searchParams.get("error");
    if (providerErr !== null) {
      throw new ChatGptSubscriptionError(
        providerErr === "access_denied" ? "access_denied" : "provider_error",
        `ChatGPT sign-in failed (${providerErr})`,
        false,
      );
    }
    const code = landed.searchParams.get("code");
    if (!isNonEmptyString(code)) {
      throw new ChatGptSubscriptionError("provider_error", "ChatGPT sign-in callback did not include an authorization code", false);
    }
    secrets.push(code);

    const tokenResponse = await postFormSafe(
      transport,
      endpoints.tokenEndpoint,
      {
        grant_type: "authorization_code",
        code,
        redirect_uri: listener.redirect_uri,
        client_id: endpoints.clientId,
        code_verifier: pkce.verifier,
        resource: endpoints.resource,
        ext_agent_host_id: hostId,
      },
      secrets,
    );
    const record = parseTokenRecordFromResponse(endpoints, hostId, tokenResponse.status, tokenResponse.body, now());
    closing = true;
    await listener.close();
    return record;
  } catch (error) {
    if (!closing) await listener.close().catch(() => undefined);
    if (error instanceof ChatGptSubscriptionError) {
      throw new ChatGptSubscriptionError(
        error.code,
        redactSecrets(error.message, secrets),
        error.retryable,
        { retryAfterMs: error.retryAfterMs, capReached: error.capReached, ...(error.status === undefined ? {} : { status: error.status }) },
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new ChatGptSubscriptionError("provider_error", redactSecrets(message, secrets), false);
  }
}

export async function loginChatGptSubscription(
  options: ChatGptLoginOptions = {},
): Promise<ChatGptSubscriptionStatus> {
  const endpoints = resolveChatGptEndpoints(options.endpoints);
  const transport = options.transport ?? loopbackTransport();
  const hostId = readOrCreateHostId(options);
  const notify = options.notify ?? (() => {});
  const now = options.now ?? (() => new Date());

  let deviceEndpoint = endpoints.deviceAuthorizationEndpoint;
  if (options.deviceCode && deviceEndpoint === undefined) {
    const discover = options.discoverMetadata ?? fetchDiscoveryDocument;
    const metadata = await discover(endpoints.issuer);
    const discovered = metadata?.["device_authorization_endpoint"];
    if (isNonEmptyString(discovered)) {
      assertSafeEndpointUrl(discovered, "device_authorization_endpoint");
      deviceEndpoint = discovered;
    } else if (options.requireDeviceCode) {
      throw new ChatGptSubscriptionError(
        "device_code_unsupported",
        "ChatGPT issuer does not advertise a device_authorization_endpoint",
        false,
      );
    } else {
      notify(
        "Issuer does not advertise device_authorization_endpoint; falling back to headless PKCE loopback sign-in.",
      );
    }
  }

  const record =
    deviceEndpoint !== undefined && (options.deviceCode || options.endpoints?.deviceAuthorizationEndpoint !== undefined)
      ? await loginWithDeviceCode(endpoints, deviceEndpoint, hostId, transport, options)
      : await loginWithPkceLoopback(endpoints, hostId, transport, {
          ...options,
          noBrowser: options.noBrowser || options.deviceCode === true,
        });

  await withRefreshLock(async () => {
    writeChatGptTokens(record, options);
    updateChatGptHealthState(
      {
        signed_in: true,
        has_refresh_token: record.refresh_token !== null,
        expires_at: record.expires_at,
        account_email: record.account_email,
        plan_type: record.plan_type,
        host_id: record.host_id,
        rate_limited_until: null,
        usage_cap_reached: false,
        last_error_code: null,
        last_error_at: null,
        last_ok_at: now().toISOString(),
      },
      options,
    );
  }, options);

  return inspectChatGptSubscriptionStatus(options);
}

/**
 * Single-refresher access token provider.
 * Acquires the cross-process lockfile, re-reads tokens after locking so concurrent
 * processes reuse an already-rotated token without double-refreshing the family,
 * and atomically writes rotated tokens before releasing the lock.
 */
export async function ensureValidAccessToken(
  options: ChatGptRefreshOptions = {},
): Promise<{ readonly accessToken: string; readonly record: ChatGptTokenRecord; readonly refreshed: boolean }> {
  const signal = options.signal;
  if (isAborted(signal)) {
    throw new ChatGptSubscriptionError("aborted", "ChatGPT credential refresh aborted", false);
  }
  const deadlineAtMs =
    options.deadlineMs === undefined ? undefined : Date.now() + Math.max(0, options.deadlineMs);
  if (deadlineAtMs !== undefined && deadlineAtMs <= Date.now()) {
    throw new ChatGptSubscriptionError("timeout", "ChatGPT credential refresh timed out", true);
  }

  const now = options.now ?? (() => new Date());
  const skewMs = options.skewMs ?? DEFAULT_REFRESH_SKEW_MS;

  if (!options.forceRefresh) {
    const current = readChatGptTokens(options);
    if (current === null) {
      throw new ChatGptSubscriptionError(
        "unauthenticated",
        "ChatGPT subscription is not signed in; run: kizuki model login chatgpt",
        false,
      );
    }
    const expiresAtMs = Date.parse(current.expires_at);
    if (Number.isFinite(expiresAtMs) && expiresAtMs - skewMs > now().getTime()) {
      return { accessToken: current.access_token, record: current, refreshed: false };
    }
  }

  const remainingBeforeLock =
    deadlineAtMs === undefined ? undefined : Math.max(0, deadlineAtMs - Date.now());
  if (remainingBeforeLock !== undefined && remainingBeforeLock <= 0) {
    throw new ChatGptSubscriptionError("timeout", "ChatGPT credential refresh timed out", true);
  }
  const effectiveLockTimeoutMs =
    remainingBeforeLock === undefined
      ? options.lockTimeoutMs
      : options.lockTimeoutMs === undefined
        ? remainingBeforeLock
        : Math.min(options.lockTimeoutMs, remainingBeforeLock);

  const persistStoreOptions: ChatGptStoreOptions = {
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.credentialsDir === undefined ? {} : { credentialsDir: options.credentialsDir }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
    ...(options.lockStaleMs === undefined ? {} : { lockStaleMs: options.lockStaleMs }),
  };

  return withRefreshLock(
    async () => {
      const latest = readChatGptTokens(persistStoreOptions);
      if (latest === null) {
        throw new ChatGptSubscriptionError(
          "unauthenticated",
          "ChatGPT subscription is not signed in; run: kizuki model login chatgpt",
          false,
        );
      }
      const latestExpiresMs = Date.parse(latest.expires_at);
      if (!options.forceRefresh && Number.isFinite(latestExpiresMs) && latestExpiresMs - skewMs > now().getTime()) {
        if (isAborted(signal)) {
          throw new ChatGptSubscriptionError("aborted", "ChatGPT credential refresh aborted", false);
        }
        if (deadlineAtMs !== undefined && Date.now() >= deadlineAtMs) {
          throw new ChatGptSubscriptionError("timeout", "ChatGPT credential refresh timed out", true);
        }
        return { accessToken: latest.access_token, record: latest, refreshed: false };
      }
      if (
        options.forceRefresh &&
        options.previousAccessToken !== undefined &&
        latest.access_token !== options.previousAccessToken &&
        Number.isFinite(latestExpiresMs) &&
        latestExpiresMs - skewMs > now().getTime()
      ) {
        if (isAborted(signal)) {
          throw new ChatGptSubscriptionError("aborted", "ChatGPT credential refresh aborted", false);
        }
        if (deadlineAtMs !== undefined && Date.now() >= deadlineAtMs) {
          throw new ChatGptSubscriptionError("timeout", "ChatGPT credential refresh timed out", true);
        }
        return { accessToken: latest.access_token, record: latest, refreshed: false };
      }
      if (latest.refresh_token === null) {
        updateChatGptHealthState(
          {
            signed_in: true,
            has_refresh_token: false,
            last_error_code: "refresh_rejected",
            last_error_at: now().toISOString(),
          },
          persistStoreOptions,
        );
        throw new ChatGptSubscriptionError(
          "refresh_rejected",
          "ChatGPT session has no refresh token; run: kizuki model login chatgpt",
          false,
        );
      }
      if (isAborted(signal)) {
        throw new ChatGptSubscriptionError("aborted", "ChatGPT credential refresh aborted", false);
      }
      const remainingForHttp =
        deadlineAtMs === undefined ? undefined : deadlineAtMs - Date.now();
      if (remainingForHttp !== undefined && remainingForHttp <= 0) {
        throw new ChatGptSubscriptionError("timeout", "ChatGPT credential refresh timed out", true);
      }

      const endpoints = resolveChatGptEndpoints(options.endpoints);
      const transport =
        options.transport ??
        loopbackTransport(
          remainingForHttp === undefined ? {} : { postTimeoutMs: Math.max(1, remainingForHttp) },
        );
      const secrets = [latest.refresh_token, latest.access_token];
      let persistedInLock = false;
      let refreshedRecord: ChatGptTokenRecord | null = null;

      const refreshCall = postFormSafe(
        transport,
        endpoints.tokenEndpoint,
        {
          grant_type: "refresh_token",
          refresh_token: latest.refresh_token,
          client_id: latest.client_id || endpoints.clientId,
          resource: endpoints.resource,
          ext_agent_host_id: latest.host_id,
        },
        secrets,
      );

      try {
        const response = await raceRefreshWithCallerLimits(refreshCall, deadlineAtMs, signal);
        const refreshed = parseTokenRecordFromResponse(
          endpoints,
          latest.host_id,
          response.status,
          response.body,
          now(),
          latest,
        );
        // Always persist a rotated refresh token atomically before surfacing any caller abort/deadline error.
        writeChatGptTokens(refreshed, persistStoreOptions);
        updateChatGptHealthState(
          {
            signed_in: true,
            has_refresh_token: refreshed.refresh_token !== null,
            expires_at: refreshed.expires_at,
            account_email: refreshed.account_email,
            plan_type: refreshed.plan_type,
            host_id: refreshed.host_id,
            last_error_code: null,
            last_error_at: null,
          },
          persistStoreOptions,
        );
        persistedInLock = true;
        refreshedRecord = refreshed;
      } catch (error) {
        if (!persistedInLock) {
          // If the caller timed out or aborted while the HTTP refresh remained in flight,
          // still capture and persist any rotated token if the server responds 200 later.
          void refreshCall.then(
            (lateResponse) => {
              if (persistedInLock || lateResponse.status !== 200) return;
              let lateRecord: ChatGptTokenRecord;
              try {
                lateRecord = parseTokenRecordFromResponse(
                  endpoints,
                  latest.host_id,
                  lateResponse.status,
                  lateResponse.body,
                  now(),
                  latest,
                );
              } catch {
                return;
              }
              return withRefreshLock(async () => {
                const onDisk = readChatGptTokens(persistStoreOptions);
                if (onDisk === null || onDisk.refresh_token !== latest.refresh_token) return;
                writeChatGptTokens(lateRecord, persistStoreOptions);
                updateChatGptHealthState(
                  {
                    signed_in: true,
                    has_refresh_token: lateRecord.refresh_token !== null,
                    expires_at: lateRecord.expires_at,
                    account_email: lateRecord.account_email,
                    plan_type: lateRecord.plan_type,
                    host_id: lateRecord.host_id,
                    last_error_code: null,
                    last_error_at: null,
                  },
                  persistStoreOptions,
                );
              }, persistStoreOptions).catch(() => undefined);
            },
            () => undefined,
          );
        }

        const failure =
          error instanceof ChatGptSubscriptionError
            ? new ChatGptSubscriptionError(
                error.code,
                redactSecrets(error.message, secrets),
                error.retryable,
                {
                  retryAfterMs: error.retryAfterMs,
                  capReached: error.capReached,
                  ...(error.status === undefined ? {} : { status: error.status }),
                },
              )
            : new ChatGptSubscriptionError(
                "provider_error",
                redactSecrets(error instanceof Error ? error.message : String(error), secrets),
                false,
              );
        if (failure.code !== "aborted") {
          updateChatGptHealthState(
            {
              last_error_code: failure.code,
              last_error_at: now().toISOString(),
            },
            persistStoreOptions,
          );
        }
        throw failure;
      }

      if (isAborted(signal)) {
        throw new ChatGptSubscriptionError("aborted", "ChatGPT credential refresh aborted", false);
      }
      if (deadlineAtMs !== undefined && Date.now() >= deadlineAtMs) {
        throw new ChatGptSubscriptionError("timeout", "ChatGPT credential refresh timed out", true);
      }
      return { accessToken: refreshedRecord.access_token, record: refreshedRecord, refreshed: true };
    },
    {
      ...options,
      ...(effectiveLockTimeoutMs === undefined ? {} : { lockTimeoutMs: effectiveLockTimeoutMs }),
    },
  );
}

export async function refreshAccessToken(
  options: ChatGptRefreshOptions = {},
): Promise<ChatGptTokenRecord> {
  const result = await ensureValidAccessToken({ ...options, forceRefresh: options.forceRefresh ?? true });
  return result.record;
}

/**
 * Revoke stored tokens best-effort at OpenAI's revocation endpoint and unconditionally
 * clear local token state under the refresh lock so rails cannot reuse revoked tokens.
 */
export async function logoutChatGptSubscription(
  options: ChatGptLogoutOptions = {},
): Promise<ChatGptLogoutResult> {
  const endpoints = resolveChatGptEndpoints(options.endpoints);
  const transport = options.transport ?? loopbackTransport();
  const now = options.now ?? (() => new Date());

  return withRefreshLock(async () => {
    let tokens: ChatGptTokenRecord | null = null;
    try {
      tokens = readChatGptTokens(options);
    } catch {
      tokens = null;
    }

    let revokedRemote = false;
    let remoteError: string | null = null;
    const secrets = tokens === null ? [] : [tokens.refresh_token, tokens.access_token];

    if (tokens !== null) {
      const revocations: Array<{ token: string; hint: "refresh_token" | "access_token" }> = [];
      if (tokens.refresh_token !== null) {
        revocations.push({ token: tokens.refresh_token, hint: "refresh_token" });
      }
      revocations.push({ token: tokens.access_token, hint: "access_token" });

      let allAccepted = true;
      for (const item of revocations) {
        try {
          const response = await postFormSafe(
            transport,
            endpoints.revocationEndpoint,
            {
              token: item.token,
              token_type_hint: item.hint,
              client_id: tokens.client_id || endpoints.clientId,
            },
            secrets,
          );
          const err = responseErrorCode(response.body);
          const ok = response.status === 200 || (response.status === 400 && err === "invalid_token");
          if (!ok) {
            allAccepted = false;
            remoteError = `revocation http ${response.status}${err ? `: ${err}` : ""}`;
          }
        } catch (error) {
          allAccepted = false;
          remoteError = redactSecrets(
            error instanceof Error ? error.message : "revocation failed",
            secrets,
          );
        }
      }
      revokedRemote = allAccepted;
    }

    const deleted = deleteChatGptTokens(options);
    updateChatGptHealthState(
      {
        signed_in: false,
        has_refresh_token: false,
        expires_at: null,
        account_email: null,
        plan_type: null,
        rate_limited_until: null,
        usage_cap_reached: false,
        last_error_code: null,
        last_error_at: null,
        last_ok_at: null,
        updated_at: now().toISOString(),
      },
      options,
    );

    return {
      hadTokens: tokens !== null || deleted,
      revokedRemote,
      remoteError,
      status: inspectChatGptSubscriptionStatus(options),
    };
  }, options);
}
