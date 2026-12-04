import { PortError, isNonEmptyString, isPlainObject, validateInputTokenOverhead } from "@kizuki/core";

export const CHATGPT_SUBSCRIPTION_PROVIDER_ID = "kizuki.llm.chatgpt-subscription" as const;
export const CHATGPT_SUBSCRIPTION_DEFAULT_MODEL = "gpt-5.4-mini" as const;
export const CHATGPT_SUBSCRIPTION_RETENTION_CLASS = "logged_and_trained" as const;
export const CHATGPT_SUBSCRIPTION_CREDENTIAL_KEY = "kizuki.llm.chatgpt-subscription" as const;

export const CHATGPT_SUBSCRIPTION_ISSUER = "https://auth.openai.com" as const;
export const CHATGPT_SUBSCRIPTION_AUTHORIZATION_ENDPOINT = "https://auth.openai.com/oauth/authorize" as const;
export const CHATGPT_SUBSCRIPTION_TOKEN_ENDPOINT = "https://auth.openai.com/oauth/token" as const;
export const CHATGPT_SUBSCRIPTION_REVOCATION_ENDPOINT = "https://auth.openai.com/api/accounts/oauth/revoke" as const;
export const CHATGPT_SUBSCRIPTION_RESPONSES_ENDPOINT = "https://api.openai.com/v1/responses" as const;
export const CHATGPT_SUBSCRIPTION_RESOURCE = "https://api.openai.com/v1" as const;
export const CHATGPT_SUBSCRIPTION_CLIENT_ID = "dynamic_agent_client" as const;
export const CHATGPT_SUBSCRIPTION_AGENT_NAME_HINT = "Kizuki" as const;
export const CHATGPT_SUBSCRIPTION_REDIRECT_PATH = "/auth/callback" as const;

export const CHATGPT_SUBSCRIPTION_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "resource.invoke",
  "chatgpt.tokens.use.direct",
] as const;

export const CHATGPT_SUBSCRIPTION_TERMS_DISCLOSURE =
  "ChatGPT subscription inference uses retention class logged_and_trained. ChatGPT subscription data terms differ from API zero-retention routing." as const;

export const DEFAULT_CHATGPT_TIMEOUT_MS = 60_000;
export const MIN_CHATGPT_TIMEOUT_MS = 1_000;
export const MAX_CHATGPT_TIMEOUT_MS = 600_000;
export const DEFAULT_CHATGPT_MAX_RETRIES = 2;
export const MAX_CHATGPT_RETRIES = 8;

export type ChatGptRetentionClass = typeof CHATGPT_SUBSCRIPTION_RETENTION_CLASS;

export type ChatGptErrorCode =
  | "unauthenticated"
  | "refresh_rejected"
  | "rate_limited"
  | "usage_limit_reached"
  | "timeout"
  | "aborted"
  | "network"
  | "redirect_refused"
  | "invalid_endpoint"
  | "invalid_response"
  | "response_too_large"
  | "provider_error"
  | "state_mismatch"
  | "device_code_unsupported"
  | "device_code_expired"
  | "access_denied"
  | "store_error"
  | "lock_timeout";

export class ChatGptSubscriptionError extends Error {
  override readonly name = "ChatGptSubscriptionError";
  readonly retryAfterMs: number | null;
  readonly capReached: boolean;
  readonly status?: number;

  constructor(
    readonly code: ChatGptErrorCode,
    message: string,
    readonly retryable: boolean,
    options?: {
      readonly retryAfterMs?: number | null;
      readonly capReached?: boolean;
      readonly status?: number;
      readonly cause?: unknown;
    },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.retryAfterMs = options?.retryAfterMs ?? null;
    this.capReached = options?.capReached ?? false;
    if (options?.status !== undefined) this.status = options.status;
  }
}

export interface ChatGptAuthEndpoints {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly revocationEndpoint: string;
  readonly deviceAuthorizationEndpoint?: string;
  readonly responsesEndpoint: string;
  readonly resource: string;
  readonly clientId: string;
  readonly agentNameHint: string;
  readonly scopes: readonly string[];
  readonly redirectPath: string;
}

export type ChatGptAuthEndpointOverrides = Partial<ChatGptAuthEndpoints>;

export const DEFAULT_CHATGPT_AUTH_ENDPOINTS: ChatGptAuthEndpoints = Object.freeze({
  issuer: CHATGPT_SUBSCRIPTION_ISSUER,
  authorizationEndpoint: CHATGPT_SUBSCRIPTION_AUTHORIZATION_ENDPOINT,
  tokenEndpoint: CHATGPT_SUBSCRIPTION_TOKEN_ENDPOINT,
  revocationEndpoint: CHATGPT_SUBSCRIPTION_REVOCATION_ENDPOINT,
  responsesEndpoint: CHATGPT_SUBSCRIPTION_RESPONSES_ENDPOINT,
  resource: CHATGPT_SUBSCRIPTION_RESOURCE,
  clientId: CHATGPT_SUBSCRIPTION_CLIENT_ID,
  agentNameHint: CHATGPT_SUBSCRIPTION_AGENT_NAME_HINT,
  scopes: CHATGPT_SUBSCRIPTION_SCOPES,
  redirectPath: CHATGPT_SUBSCRIPTION_REDIRECT_PATH,
});

export interface ChatGptTokenRecord {
  readonly schema: "kizuki.chatgpt-subscription.tokens/v1";
  readonly access_token: string;
  readonly refresh_token: string | null;
  readonly expires_at: string;
  readonly scope: string;
  readonly token_type: "Bearer";
  readonly client_id: string;
  readonly host_id: string;
  readonly account_id: string | null;
  readonly account_email: string | null;
  readonly plan_type: string | null;
  readonly retention_class: ChatGptRetentionClass;
  readonly updated_at: string;
}

/** Sanitized metadata stored separately from tokens so doctor and status never expose secrets. */
export interface ChatGptSubscriptionHealthState {
  readonly schema: "kizuki.chatgpt-subscription.health/v1";
  readonly signed_in: boolean;
  readonly has_refresh_token: boolean;
  readonly expires_at: string | null;
  readonly account_email: string | null;
  readonly plan_type: string | null;
  readonly host_id: string | null;
  readonly rate_limited_until: string | null;
  readonly usage_cap_reached: boolean;
  readonly last_error_code: ChatGptErrorCode | null;
  readonly last_error_at: string | null;
  readonly last_ok_at: string | null;
  readonly retention_class: ChatGptRetentionClass;
  readonly updated_at: string;
}

/** Public secret-free and path-free status summary for CLI, doctor, and local App. */
export interface ChatGptSubscriptionStatus {
  readonly signedIn: boolean;
  readonly hasRefreshToken: boolean;
  readonly expiresAt: string | null;
  readonly expired: boolean;
  readonly accountEmail: string | null;
  readonly planType: string | null;
  readonly hostId: string | null;
  readonly rateLimitedUntil: string | null;
  readonly rateLimited: boolean;
  readonly usageCapReached: boolean;
  readonly lastErrorCode: ChatGptErrorCode | null;
  readonly lastErrorAt: string | null;
  readonly lastOkAt: string | null;
  readonly retentionClass: ChatGptRetentionClass;
  readonly termsDisclosure: string;
}

export interface ChatGptSubscriptionConfig {
  readonly model: string;
  readonly base_url: string;
  readonly retention: ChatGptRetentionClass;
  readonly timeout_ms: number;
  readonly max_retries: number;
  readonly input_token_overhead: number;
}

const ALLOWED_CONFIG_KEYS = new Set([
  "model",
  "base_url",
  "retention",
  "timeout_ms",
  "max_retries",
  "input_token_overhead",
]);

const MODEL_NAME_BYTES = 256;
const HAS_WHITESPACE_OR_CONTROL = /[\s\p{C}]/u;

export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "::1" || host === "[::1]") return true;
  const dotted = host.startsWith("::ffff:") ? host.slice(7) : host;
  const parts = dotted.split(".");
  if (parts.length !== 4 || parts[0] !== "127") return false;
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255);
}

export interface SafeEndpointUrlOptions {
  readonly allowQuery?: boolean;
}

/** Require https for non-loopback endpoints; allow http only on loopback for local mock tests. */
export function assertSafeEndpointUrl(
  raw: string,
  label: string,
  options: SafeEndpointUrlOptions = {},
): URL {
  if (!isNonEmptyString(raw) || raw.length > 2048 || HAS_WHITESPACE_OR_CONTROL.test(raw)) {
    throw new ChatGptSubscriptionError("invalid_endpoint", `${label} is not a valid URL`, false);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ChatGptSubscriptionError("invalid_endpoint", `${label} is not a valid URL`, false);
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new ChatGptSubscriptionError("invalid_endpoint", `${label} must not include userinfo`, false);
  }
  if (url.hash.length > 0) {
    throw new ChatGptSubscriptionError("invalid_endpoint", `${label} must not include a fragment`, false);
  }
  if (!options.allowQuery && url.search.length > 0) {
    throw new ChatGptSubscriptionError("invalid_endpoint", `${label} must not include a query or fragment`, false);
  }
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && isLoopbackHostname(url.hostname)) return url;
  throw new ChatGptSubscriptionError(
    "invalid_endpoint",
    `${label} must use https, or http on a loopback host`,
    false,
  );
}

export function normalizeResponsesEndpoint(raw: string): string {
  const url = assertSafeEndpointUrl(raw, "base_url");
  const stripped = url.href.replace(/\/+$/, "");
  return stripped.endsWith("/responses") ? stripped : `${stripped}/responses`;
}

export function resolveChatGptEndpoints(overrides?: ChatGptAuthEndpointOverrides): ChatGptAuthEndpoints {
  const issuer = overrides?.issuer ?? DEFAULT_CHATGPT_AUTH_ENDPOINTS.issuer;
  assertSafeEndpointUrl(issuer, "issuer");
  const issuerBase = issuer.replace(/\/+$/, "");
  const authorizationEndpoint =
    overrides?.authorizationEndpoint ??
    (overrides?.issuer !== undefined
      ? `${issuerBase}/oauth/authorize`
      : DEFAULT_CHATGPT_AUTH_ENDPOINTS.authorizationEndpoint);
  const tokenEndpoint =
    overrides?.tokenEndpoint ??
    (overrides?.issuer !== undefined
      ? `${issuerBase}/oauth/token`
      : DEFAULT_CHATGPT_AUTH_ENDPOINTS.tokenEndpoint);
  const revocationEndpoint =
    overrides?.revocationEndpoint ??
    (overrides?.issuer !== undefined
      ? `${issuerBase}/api/accounts/oauth/revoke`
      : DEFAULT_CHATGPT_AUTH_ENDPOINTS.revocationEndpoint);
  const responsesEndpoint = normalizeResponsesEndpoint(
    overrides?.responsesEndpoint ?? DEFAULT_CHATGPT_AUTH_ENDPOINTS.responsesEndpoint,
  );
  const resource = overrides?.resource ?? DEFAULT_CHATGPT_AUTH_ENDPOINTS.resource;

  assertSafeEndpointUrl(authorizationEndpoint, "authorization_endpoint");
  assertSafeEndpointUrl(tokenEndpoint, "token_endpoint");
  assertSafeEndpointUrl(revocationEndpoint, "revocation_endpoint");
  assertSafeEndpointUrl(resource, "resource");
  if (overrides?.deviceAuthorizationEndpoint !== undefined) {
    assertSafeEndpointUrl(overrides.deviceAuthorizationEndpoint, "device_authorization_endpoint");
  }

  const clientId = overrides?.clientId ?? DEFAULT_CHATGPT_AUTH_ENDPOINTS.clientId;
  const agentNameHint = overrides?.agentNameHint ?? DEFAULT_CHATGPT_AUTH_ENDPOINTS.agentNameHint;
  const scopes = overrides?.scopes ?? DEFAULT_CHATGPT_AUTH_ENDPOINTS.scopes;
  const redirectPath = overrides?.redirectPath ?? DEFAULT_CHATGPT_AUTH_ENDPOINTS.redirectPath;

  if (!isNonEmptyString(clientId) || !isNonEmptyString(agentNameHint) || scopes.length === 0) {
    throw new ChatGptSubscriptionError("invalid_endpoint", "oauth client configuration is invalid", false);
  }
  if (!redirectPath.startsWith("/") || redirectPath.includes("?") || redirectPath.includes("#")) {
    throw new ChatGptSubscriptionError("invalid_endpoint", "redirect_path must be a rooted path", false);
  }

  return Object.freeze({
    issuer: issuerBase,
    authorizationEndpoint,
    tokenEndpoint,
    revocationEndpoint,
    ...(overrides?.deviceAuthorizationEndpoint === undefined
      ? {}
      : { deviceAuthorizationEndpoint: overrides.deviceAuthorizationEndpoint }),
    responsesEndpoint,
    resource,
    clientId,
    agentNameHint,
    scopes: Object.freeze([...scopes]),
    redirectPath,
  });
}

function configInvalid(message: string): never {
  throw new PortError("config_invalid", message, false);
}

export function validateChatGptModelName(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    Buffer.byteLength(value, "utf8") > MODEL_NAME_BYTES ||
    HAS_WHITESPACE_OR_CONTROL.test(value)
  ) {
    configInvalid("model must be a non-empty model identifier without whitespace");
  }
  return value;
}

export function parseChatGptSubscriptionConfig(value: unknown): ChatGptSubscriptionConfig {
  if (!isPlainObject(value)) {
    configInvalid("chatgpt-subscription config must be a table");
  }
  for (const key of Object.keys(value)) {
    if (!ALLOWED_CONFIG_KEYS.has(key)) {
      configInvalid(`unknown chatgpt-subscription config key ${key}`);
    }
  }
  const rawModel = value["model"];
  const model = rawModel === undefined ? CHATGPT_SUBSCRIPTION_DEFAULT_MODEL : validateChatGptModelName(rawModel);

  const rawBaseUrl = value["base_url"];
  let baseUrl: string;
  if (rawBaseUrl === undefined) {
    baseUrl = CHATGPT_SUBSCRIPTION_RESPONSES_ENDPOINT;
  } else if (typeof rawBaseUrl !== "string") {
    configInvalid("base_url must be a string");
  } else {
    try {
      baseUrl = normalizeResponsesEndpoint(rawBaseUrl);
    } catch (error) {
      configInvalid(error instanceof Error ? error.message : "base_url is invalid");
    }
  }

  const rawRetention = value["retention"];
  if (rawRetention !== undefined && rawRetention !== CHATGPT_SUBSCRIPTION_RETENTION_CLASS) {
    configInvalid(
      `chatgpt-subscription retention must be ${CHATGPT_SUBSCRIPTION_RETENTION_CLASS}; subscription terms do not offer zero_retention`,
    );
  }

  const rawTimeout = value["timeout_ms"];
  let timeoutMs = DEFAULT_CHATGPT_TIMEOUT_MS;
  if (rawTimeout !== undefined) {
    if (
      typeof rawTimeout !== "number" ||
      !Number.isSafeInteger(rawTimeout) ||
      rawTimeout < MIN_CHATGPT_TIMEOUT_MS ||
      rawTimeout > MAX_CHATGPT_TIMEOUT_MS
    ) {
      configInvalid("timeout_ms is out of range");
    }
    timeoutMs = rawTimeout;
  }

  const rawRetries = value["max_retries"];
  let maxRetries = DEFAULT_CHATGPT_MAX_RETRIES;
  if (rawRetries !== undefined) {
    if (
      typeof rawRetries !== "number" ||
      !Number.isSafeInteger(rawRetries) ||
      rawRetries < 0 ||
      rawRetries > MAX_CHATGPT_RETRIES
    ) {
      configInvalid("max_retries is out of range");
    }
    maxRetries = rawRetries;
  }

  return {
    model,
    base_url: baseUrl,
    retention: CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
    timeout_ms: timeoutMs,
    max_retries: maxRetries,
    input_token_overhead: validateInputTokenOverhead(value["input_token_overhead"]),
  };
}

/** Strip known secrets, Bearer values, and JWT-shaped strings from error or log messages. */
export function redactSecrets(
  text: string,
  secrets: readonly (string | null | undefined)[] = [],
): string {
  let out = text;
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 4) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
  out = out.replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, "[REDACTED]");
  return out;
}
