import {
  LLM_CAPABILITIES,
  LLM_CONTRACT,
  LLM_CONTRACT_MINOR,
  PortError,
  isNonEmptyString,
  isPlainObject,
  validatePortDescriptor,
  type LlmMessage,
  type LlmPort,
  type LlmRequest,
  type LlmResponse,
  type LlmUsage,
  type PortContext,
  type PortDescriptor,
  type PortHealth,
  type OAuthTransport,
} from "@kizuki/core";
import { ensureValidAccessToken } from "./oauth";
import {
  inspectChatGptSubscriptionStatus,
  readChatGptHealthState,
  updateChatGptHealthState,
  type ChatGptStoreOptions,
} from "./store";
import {
  CHATGPT_SUBSCRIPTION_PROVIDER_ID,
  CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
  ChatGptSubscriptionError,
  assertSafeEndpointUrl,
  parseChatGptSubscriptionConfig,
  redactSecrets,
  type ChatGptAuthEndpointOverrides,
  type ChatGptSubscriptionConfig,
} from "./types";

export const CHATGPT_SUBSCRIPTION_LLM_DESCRIPTOR: PortDescriptor = validatePortDescriptor({
  id: CHATGPT_SUBSCRIPTION_PROVIDER_ID,
  kind: "llm",
  contract: LLM_CONTRACT,
  contract_minor: LLM_CONTRACT_MINOR,
  supports: LLM_CAPABILITIES,
  requires_lease: false,
  optional_package: null,
});

export const DEFAULT_MAX_RESPONSES_BYTES = 2 * 1024 * 1024;
const DEFAULT_INSTRUCTIONS = "You are a helpful assistant.";
const ROLES = new Set(["system", "user", "assistant"]);
const MAX_MESSAGES = 32;
const MAX_CONTENT_CHARS = 400_000;
const MAX_OUTPUT_TOKENS = 16_384;
const FIRST_RETRY_MS = 2_000;
const RETRY_CAP_MS = 30_000;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;

export interface ResponsesTransportRequest {
  readonly url: string;
  readonly accessToken: string;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly body: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export type ResponsesTransportResult =
  | {
      readonly ok: true;
      readonly status: number;
      readonly contentType: string;
      readonly bodyText: string;
    }
  | {
      readonly ok: false;
      readonly kind: "http";
      readonly status: number;
      readonly retryAfterMs: number | null;
      readonly errorCode: string | null;
      readonly errorType: string | null;
    }
  | {
      readonly ok: false;
      readonly kind: "transport";
      readonly failure: "timeout" | "network" | "redirect" | "too_large" | "aborted";
    };

export type ResponsesTransport = (request: ResponsesTransportRequest) => Promise<ResponsesTransportResult>;

export interface ChatGptSubscriptionPortOptions extends ChatGptStoreOptions {
  readonly endpoints?: ChatGptAuthEndpointOverrides;
  readonly oauthTransport?: OAuthTransport;
  readonly transport?: ResponsesTransport;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly maxResponseBytes?: number;
  readonly onUsage?: (usage: { readonly model: string; readonly input_tokens: number; readonly output_tokens: number }) => void;
}

function requestError(message: string): never {
  throw new PortError("config_invalid", message, false);
}

function validateMessages(messages: readonly LlmMessage[]): readonly LlmMessage[] {
  if (messages.length === 0 || messages.length > MAX_MESSAGES) {
    requestError("messages must be a bounded non-empty list");
  }
  return messages.map((message) => {
    if (!ROLES.has(message.role) || typeof message.content !== "string") {
      requestError("each message must have a role and string content");
    }
    if (message.content.length > MAX_CONTENT_CHARS) {
      requestError("message content exceeds the input bound");
    }
    return { role: message.role, content: message.content };
  });
}

function validateRequest(request: LlmRequest): {
  readonly messages: readonly LlmMessage[];
  readonly max_output_tokens: number;
  readonly deadline_ms: number;
} {
  if (
    typeof request.max_output_tokens !== "number" ||
    !Number.isSafeInteger(request.max_output_tokens) ||
    request.max_output_tokens < 1 ||
    request.max_output_tokens > MAX_OUTPUT_TOKENS
  ) {
    requestError("max_output_tokens is out of range");
  }
  if (
    typeof request.deadline_ms !== "number" ||
    !Number.isSafeInteger(request.deadline_ms) ||
    request.deadline_ms < 1
  ) {
    requestError("deadline_ms is out of range");
  }
  return {
    messages: validateMessages(request.messages),
    max_output_tokens: request.max_output_tokens,
    deadline_ms: request.deadline_ms,
  };
}

/**
 * Build the ChatGPT subscription Responses API request payload.
 * Intentionally omits unsupported subscription preview parameters such as
 * temperature, top_p, and max_output_tokens.
 */
export function buildResponsesRequestBody(
  config: ChatGptSubscriptionConfig,
  messages: readonly LlmMessage[],
): Record<string, unknown> {
  const systemParts: string[] = [];
  const input: Array<{
    readonly role: "user" | "assistant";
    readonly content: ReadonlyArray<{ readonly type: "input_text" | "output_text"; readonly text: string }>;
  }> = [];

  for (const message of messages) {
    if (message.role === "system") {
      if (message.content.trim().length > 0) systemParts.push(message.content);
      continue;
    }
    input.push({
      role: message.role,
      content: [
        {
          type: message.role === "assistant" ? "output_text" : "input_text",
          text: message.content,
        },
      ],
    });
  }

  if (input.length === 0) {
    requestError("messages must contain at least one user or assistant message");
  }

  return {
    model: config.model,
    instructions: systemParts.length > 0 ? systemParts.join("\n\n") : DEFAULT_INSTRUCTIONS,
    input,
    store: false,
    stream: true,
  };
}

function parseRetryAfterHeader(value: string | null): number | null {
  if (value === null || value.length === 0) return null;
  if (/^\d+$/.test(value.trim())) {
    const seconds = Number(value.trim());
    if (!Number.isSafeInteger(seconds) || seconds < 0) return null;
    return seconds * 1000;
  }
  const when = Date.parse(value);
  if (Number.isNaN(when)) return null;
  return Math.max(0, when - Date.now());
}

function extractErrorMeta(text: string): {
  readonly code: string | null;
  readonly type: string | null;
  readonly retryAfterMs: number | null;
} {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isPlainObject(parsed)) return { code: null, type: null, retryAfterMs: null };
    const errObj = isPlainObject(parsed["error"]) ? parsed["error"] : parsed;
    const code = isNonEmptyString(errObj["code"]) ? errObj["code"] : null;
    const type = isNonEmptyString(errObj["type"]) ? errObj["type"] : null;
    const resetSec =
      typeof errObj["resets_in_seconds"] === "number" && Number.isFinite(errObj["resets_in_seconds"])
        ? Math.max(0, Math.round(errObj["resets_in_seconds"] * 1000))
        : typeof errObj["retry_after_seconds"] === "number" && Number.isFinite(errObj["retry_after_seconds"])
          ? Math.max(0, Math.round(errObj["retry_after_seconds"] * 1000))
          : null;
    return { code, type, retryAfterMs: resetSec };
  } catch {
    return { code: null, type: null, retryAfterMs: null };
  }
}

function classifyFetchError(error: unknown, signal?: AbortSignal): "timeout" | "network" | "redirect" | "aborted" {
  if (signal?.aborted === true) return "aborted";
  if (error instanceof DOMException && error.name === "TimeoutError") return "timeout";
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "timeout";
    if (
      error.name === "UnexpectedRedirect" ||
      error.message.startsWith("UnexpectedRedirect") ||
      error.message.toLowerCase().includes("redirect")
    ) {
      return "redirect";
    }
  }
  return "network";
}

async function readBoundedText(response: Response, limit: number): Promise<string | null> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > limit) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

/** Single Responses API streaming transport fetch for `@kizuki/llm/chatgpt-subscription`. */
export const postResponsesStream: ResponsesTransport = async (request) => {
  assertSafeEndpointUrl(request.url, "responses_endpoint");
  const headers = new Headers({
    accept: "text/event-stream",
    "content-type": "application/json",
    authorization: `Bearer ${request.accessToken}`,
  });

  let response: Response;
  try {
    const init: RequestInit & { timeout: false } = {
      method: "POST",
      headers,
      body: JSON.stringify(request.body),
      redirect: "error",
      timeout: false,
      signal:
        request.signal === undefined
          ? AbortSignal.timeout(request.timeoutMs)
          : AbortSignal.any([AbortSignal.timeout(request.timeoutMs), request.signal]),
    };
    response = await fetch(request.url, init);
  } catch (error) {
    return {
      ok: false,
      kind: "transport",
      failure: classifyFetchError(error, request.signal),
    };
  }

  const announced = response.headers.get("content-length");
  if (announced !== null && /^\d+$/.test(announced) && Number(announced) > request.maxResponseBytes) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, kind: "transport", failure: "too_large" };
  }

  let bodyText: string | null;
  try {
    bodyText = await readBoundedText(response, request.maxResponseBytes);
  } catch (error) {
    return {
      ok: false,
      kind: "transport",
      failure: classifyFetchError(error, request.signal),
    };
  }
  if (bodyText === null) {
    return { ok: false, kind: "transport", failure: "too_large" };
  }

  if (!response.ok) {
    const meta = extractErrorMeta(bodyText);
    const headerRetry = parseRetryAfterHeader(response.headers.get("retry-after"));
    return {
      ok: false,
      kind: "http",
      status: response.status,
      retryAfterMs: headerRetry ?? meta.retryAfterMs,
      errorCode: meta.code,
      errorType: meta.type,
    };
  }

  return {
    ok: true,
    status: response.status,
    contentType: response.headers.get("content-type") ?? "",
    bodyText,
  };
};

function nonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function parseUsage(raw: unknown): LlmUsage {
  if (!isPlainObject(raw)) return { input_tokens: 0, output_tokens: 0 };
  const input = nonNegativeInt(raw["input_tokens"] ?? raw["prompt_tokens"]);
  const output = nonNegativeInt(raw["output_tokens"] ?? raw["completion_tokens"]);
  return { input_tokens: input, output_tokens: output };
}

function extractTextFromOutputArray(output: unknown): string {
  if (!Array.isArray(output)) return "";
  const parts: string[] = [];
  for (const item of output) {
    if (!isPlainObject(item)) continue;
    if (typeof item["text"] === "string") {
      parts.push(item["text"]);
    }
    const content = item["content"];
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (isPlainObject(block) && typeof block["text"] === "string") {
        parts.push(block["text"]);
      }
    }
  }
  return parts.join("");
}

function classifyCapOrRateLimit(code: string | null, type: string | null): {
  readonly isRateLimit: boolean;
  readonly isUsageCap: boolean;
} {
  const normalizedCode = (code ?? "").toLowerCase();
  const normalizedType = (type ?? "").toLowerCase();
  const isUsageCap =
    normalizedCode === "usage_limit_reached" ||
    normalizedCode === "insufficient_quota" ||
    normalizedType === "usage_limit_reached" ||
    normalizedType === "insufficient_quota";
  const isRateLimit =
    isUsageCap ||
    normalizedCode === "rate_limit_exceeded" ||
    normalizedType === "rate_limit_error" ||
    normalizedType === "rate_limit_exceeded";
  return { isRateLimit, isUsageCap };
}

export interface ParsedResponsesResult {
  readonly response: LlmResponse;
}

/**
 * Parse an OpenAI Responses API SSE stream (or JSON fallback) into Kizuki's LlmResponse.
 * Throws ChatGptSubscriptionError on stream failures (`response.failed`, `error`).
 */
export function parseResponsesSsePayload(
  bodyText: string,
  contentType: string,
  fallbackModel: string,
): LlmResponse {
  const trimmed = bodyText.trim();
  if (contentType.toLowerCase().includes("application/json") || (trimmed.startsWith("{") && !trimmed.includes("\ndata:"))) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new ChatGptSubscriptionError("invalid_response", "Responses API returned malformed JSON", false);
    }
    if (!isPlainObject(parsed)) {
      throw new ChatGptSubscriptionError("invalid_response", "Responses API returned non-object JSON", false);
    }
    if (isPlainObject(parsed["error"])) {
      const code = isNonEmptyString(parsed["error"]["code"]) ? parsed["error"]["code"] : null;
      const type = isNonEmptyString(parsed["error"]["type"]) ? parsed["error"]["type"] : null;
      const { isRateLimit, isUsageCap } = classifyCapOrRateLimit(code, type);
      throw new ChatGptSubscriptionError(
        isUsageCap ? "usage_limit_reached" : isRateLimit ? "rate_limited" : "provider_error",
        `ChatGPT Responses error${code ? ` (${code})` : ""}`,
        isRateLimit,
        { capReached: isUsageCap },
      );
    }
    const text =
      typeof parsed["output_text"] === "string" && parsed["output_text"].length > 0
        ? parsed["output_text"]
        : extractTextFromOutputArray(parsed["output"]);
    if (text.length === 0) {
      throw new ChatGptSubscriptionError("invalid_response", "Responses API returned empty output", false);
    }
    const model = isNonEmptyString(parsed["model"]) ? parsed["model"] : fallbackModel;
    return { text, model, usage: parseUsage(parsed["usage"]) };
  }

  // Parse SSE blocks separated by blank lines (\n\n or \r\n\r\n).
  const normalized = bodyText.replace(/\r\n/g, "\n");
  const blocks = normalized.split(/\n\n+/);
  const deltas: string[] = [];
  let doneText = "";
  let completedText = "";
  let responseModel = fallbackModel;
  let usage: LlmUsage = { input_tokens: 0, output_tokens: 0 };
  let sawCompleted = false;

  for (const block of blocks) {
    if (block.trim().length === 0) continue;
    let eventName = "";
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        eventName = line.slice("event:".length).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const rawData = dataLines.join("\n").trim();
    if (rawData === "[DONE]" || rawData.length === 0) continue;

    let payload: unknown;
    try {
      payload = JSON.parse(rawData);
    } catch {
      throw new ChatGptSubscriptionError("invalid_response", "Responses SSE frame contained invalid JSON", false);
    }
    if (!isPlainObject(payload)) continue;

    const kind = isNonEmptyString(payload["type"]) ? payload["type"] : eventName;
    if (kind === "response.output_text.delta") {
      if (typeof payload["delta"] === "string") {
        deltas.push(payload["delta"]);
      }
    } else if (kind === "response.output_text.done") {
      if (typeof payload["text"] === "string") {
        doneText = payload["text"];
      }
    } else if (kind === "response.completed") {
      sawCompleted = true;
      const resp = isPlainObject(payload["response"]) ? payload["response"] : payload;
      if (isNonEmptyString(resp["model"])) responseModel = resp["model"];
      usage = parseUsage(resp["usage"]);
      if (typeof resp["output_text"] === "string" && resp["output_text"].length > 0) {
        completedText = resp["output_text"];
      } else {
        const extracted = extractTextFromOutputArray(resp["output"]);
        if (extracted.length > 0) completedText = extracted;
      }
    } else if (kind === "response.failed" || kind === "error") {
      const resp = isPlainObject(payload["response"]) ? payload["response"] : payload;
      const errObj = isPlainObject(resp["error"]) ? resp["error"] : isPlainObject(payload["error"]) ? payload["error"] : payload;
      const code = isNonEmptyString(errObj["code"]) ? errObj["code"] : null;
      const type = isNonEmptyString(errObj["type"]) ? errObj["type"] : null;
      const resetSec =
        typeof errObj["resets_in_seconds"] === "number" && Number.isFinite(errObj["resets_in_seconds"])
          ? Math.max(0, Math.round(errObj["resets_in_seconds"] * 1000))
          : null;
      const { isRateLimit, isUsageCap } = classifyCapOrRateLimit(code, type);
      throw new ChatGptSubscriptionError(
        isUsageCap ? "usage_limit_reached" : isRateLimit ? "rate_limited" : "provider_error",
        `ChatGPT Responses stream failed${code ? ` (${code})` : ""}`,
        isRateLimit,
        { retryAfterMs: resetSec, capReached: isUsageCap },
      );
    }
  }

  const text = deltas.length > 0 ? deltas.join("") : doneText.length > 0 ? doneText : completedText;
  if (!sawCompleted && text.length === 0) {
    throw new ChatGptSubscriptionError("invalid_response", "Responses SSE stream ended without completion or output", false);
  }
  if (text.length === 0) {
    throw new ChatGptSubscriptionError("invalid_response", "Responses SSE stream completed with empty text", false);
  }
  return { text, model: responseModel, usage };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function orUntilAborted(work: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return work;
  return new Promise((resolve, reject) => {
    if (signal.aborted) return resolve();
    const onAbort = (): void => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function subscriptionErrorToPortError(error: ChatGptSubscriptionError): PortError {
  if (error.code === "timeout") {
    return new PortError("timeout", error.message, true);
  }
  return new PortError("unavailable", error.message, error.retryable);
}

export function createChatGptSubscriptionPort(
  ctx: PortContext,
  options: ChatGptSubscriptionPortOptions = {},
): LlmPort {
  const config = parseChatGptSubscriptionConfig(ctx.config);
  const transport = options.transport ?? postResponsesStream;
  const wait = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => new Date());
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSES_BYTES;
  const host = new URL(config.base_url).hostname;
  const ref = `${CHATGPT_SUBSCRIPTION_PROVIDER_ID}:${config.model}@${host}`;
  let closed = false;

  const assertOpen = (): void => {
    if (closed) {
      throw new PortError("unavailable", "llm port is closed", false);
    }
  };

  const refreshBaseOptions = {
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.credentialsDir === undefined ? {} : { credentialsDir: options.credentialsDir }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
    ...(options.lockStaleMs === undefined ? {} : { lockStaleMs: options.lockStaleMs }),
    ...(options.endpoints === undefined ? {} : { endpoints: options.endpoints }),
    ...(options.oauthTransport === undefined ? {} : { transport: options.oauthTransport }),
  };

  return {
    descriptor: CHATGPT_SUBSCRIPTION_LLM_DESCRIPTOR,
    model_ref: ref,
    input_token_overhead: config.input_token_overhead,
    async health(): Promise<PortHealth> {
      if (closed) {
        return { status: "unavailable", reason: "llm port is closed" };
      }
      const status = inspectChatGptSubscriptionStatus(options);
      if (!status.signedIn) {
        return { status: "unavailable", reason: "chatgpt subscription not signed in" };
      }
      if (status.lastErrorCode === "refresh_rejected") {
        return { status: "unavailable", reason: "chatgpt subscription refresh rejected" };
      }
      if (status.rateLimited) {
        return {
          status: "degraded",
          degraded: [status.usageCapReached ? "usage_limit_reached" : "rate_limited"],
          detail: {
            model_ref: ref,
            host,
            retention_class: CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
            rate_limited_until: status.rateLimitedUntil,
            usage_cap_reached: status.usageCapReached,
            expires_at: status.expiresAt,
          },
        };
      }
      return {
        status: "ready",
        detail: {
          model_ref: ref,
          host,
          retention_class: CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
          input_token_overhead: config.input_token_overhead,
          signed_in: true,
          expires_at: status.expiresAt,
        },
      };
    },

    async complete(request: LlmRequest): Promise<LlmResponse> {
      assertOpen();
      const validated = validateRequest(request);
      const { signal } = request;
      if (signal?.aborted) {
        throw new PortError("unavailable", "model request aborted", false);
      }
      const deadline = Date.now() + Math.min(config.timeout_ms, validated.deadline_ms);

      // Honor persisted subscription rate-limit / usage-cap backoff so the daemon does not hammer the endpoint.
      const priorHealth = readChatGptHealthState(options);
      if (priorHealth?.rate_limited_until !== null && priorHealth?.rate_limited_until !== undefined) {
        const untilMs = Date.parse(priorHealth.rate_limited_until);
        const waitMs = untilMs - now().getTime();
        if (Number.isFinite(waitMs) && waitMs > 0) {
          const remaining = deadline - Date.now();
          if (waitMs >= remaining || waitMs > RETRY_CAP_MS) {
            throw new PortError(
              "unavailable",
              priorHealth.usage_cap_reached
                ? `chatgpt subscription usage limit reached; retry after ${priorHealth.rate_limited_until}`
                : `chatgpt subscription rate limited; retry after ${priorHealth.rate_limited_until}`,
              true,
            );
          }
          await orUntilAborted(wait(waitMs), signal);
          if (signal?.aborted) throw new PortError("unavailable", "model request aborted", false);
        }
      }

      const body = buildResponsesRequestBody(config, validated.messages);
      const secrets: string[] = [];

      let tokenInfo: Awaited<ReturnType<typeof ensureValidAccessToken>>;
      try {
        tokenInfo = await ensureValidAccessToken(refreshBaseOptions);
      } catch (error) {
        if (error instanceof ChatGptSubscriptionError) {
          throw subscriptionErrorToPortError(error);
        }
        throw new PortError("unavailable", "chatgpt subscription token resolution failed", false);
      }
      secrets.push(tokenInfo.accessToken);
      if (tokenInfo.record.refresh_token !== null) secrets.push(tokenInfo.record.refresh_token);

      let refreshedAfter401 = false;
      let attempt = 0;

      while (attempt <= config.max_retries) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new PortError("timeout", "model request timed out", true);
        }

        const result = await transport({
          url: config.base_url,
          accessToken: tokenInfo.accessToken,
          timeoutMs: remaining,
          maxResponseBytes,
          body,
          ...(signal === undefined ? {} : { signal }),
        });

        if (result.ok) {
          try {
            const parsed = parseResponsesSsePayload(result.bodyText, result.contentType, config.model);
            updateChatGptHealthState(
              {
                signed_in: true,
                has_refresh_token: tokenInfo.record.refresh_token !== null,
                expires_at: tokenInfo.record.expires_at,
                account_email: tokenInfo.record.account_email,
                plan_type: tokenInfo.record.plan_type,
                host_id: tokenInfo.record.host_id,
                rate_limited_until: null,
                usage_cap_reached: false,
                last_error_code: null,
                last_error_at: null,
                last_ok_at: now().toISOString(),
              },
              options,
            );
            options.onUsage?.({
              model: parsed.model,
              input_tokens: parsed.usage.input_tokens,
              output_tokens: parsed.usage.output_tokens,
            });
            return parsed;
          } catch (error) {
            if (error instanceof ChatGptSubscriptionError) {
              const isCapOrRate = error.code === "usage_limit_reached" || error.code === "rate_limited";
              if (isCapOrRate) {
                const cooldownMs = error.retryAfterMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS;
                const untilIso = new Date(now().getTime() + cooldownMs).toISOString();
                updateChatGptHealthState(
                  {
                    rate_limited_until: untilIso,
                    usage_cap_reached: error.capReached,
                    last_error_code: error.code,
                    last_error_at: now().toISOString(),
                  },
                  options,
                );
              } else {
                updateChatGptHealthState(
                  { last_error_code: error.code, last_error_at: now().toISOString() },
                  options,
                );
              }
              throw new PortError(
                error.code === "timeout" ? "timeout" : "unavailable",
                redactSecrets(error.message, secrets),
                error.retryable,
              );
            }
            throw new PortError("unavailable", "rejected: bad_response", false);
          }
        }

        if (result.kind === "transport") {
          if (result.failure === "aborted") {
            throw new PortError("unavailable", "model request aborted", false);
          }
          if (result.failure === "too_large") {
            updateChatGptHealthState(
              { last_error_code: "response_too_large", last_error_at: now().toISOString() },
              options,
            );
            throw new PortError("unavailable", "rejected: response_too_large", false);
          }
          if (result.failure === "redirect") {
            updateChatGptHealthState(
              { last_error_code: "redirect_refused", last_error_at: now().toISOString() },
              options,
            );
            throw new PortError("unavailable", "model redirect refused", false);
          }
          const retryable = result.failure === "timeout" || result.failure === "network";
          if (!retryable || attempt === config.max_retries) {
            updateChatGptHealthState(
              { last_error_code: result.failure, last_error_at: now().toISOString() },
              options,
            );
            throw result.failure === "timeout"
              ? new PortError("timeout", "model request timed out", true)
              : new PortError("unavailable", `model ${result.failure}`, true);
          }
          const backoff = Math.min(FIRST_RETRY_MS * 2 ** attempt, RETRY_CAP_MS);
          if (backoff >= deadline - Date.now()) {
            throw result.failure === "timeout"
              ? new PortError("timeout", "model request timed out", true)
              : new PortError("unavailable", `model ${result.failure}`, true);
          }
          await orUntilAborted(wait(backoff), signal);
          if (signal?.aborted) throw new PortError("unavailable", "model request aborted", false);
          attempt += 1;
          continue;
        }

        // HTTP failure path
        if (result.status === 401 && !refreshedAfter401) {
          refreshedAfter401 = true;
          try {
            tokenInfo = await ensureValidAccessToken({
              ...refreshBaseOptions,
              forceRefresh: true,
              previousAccessToken: tokenInfo.accessToken,
            });
            secrets.push(tokenInfo.accessToken);
            if (tokenInfo.record.refresh_token !== null) secrets.push(tokenInfo.record.refresh_token);
            continue;
          } catch (error) {
            if (error instanceof ChatGptSubscriptionError) {
              throw subscriptionErrorToPortError(error);
            }
            throw new PortError("unavailable", "chatgpt subscription authentication failed", false);
          }
        }

        const { isRateLimit, isUsageCap } = classifyCapOrRateLimit(result.errorCode, result.errorType);
        if (result.status === 429 || isRateLimit) {
          const retryAfterMs = result.retryAfterMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS;
          const untilIso = new Date(now().getTime() + retryAfterMs).toISOString();
          const errorCode = isUsageCap ? "usage_limit_reached" : "rate_limited";
          updateChatGptHealthState(
            {
              rate_limited_until: untilIso,
              usage_cap_reached: isUsageCap,
              last_error_code: errorCode,
              last_error_at: now().toISOString(),
            },
            options,
          );
          const backoff = result.retryAfterMs ?? Math.min(FIRST_RETRY_MS * 2 ** attempt, RETRY_CAP_MS);
          const canRetryNow =
            !isUsageCap &&
            attempt < config.max_retries &&
            backoff <= RETRY_CAP_MS &&
            backoff < deadline - Date.now();
          if (!canRetryNow) {
            throw new PortError(
              "unavailable",
              isUsageCap
                ? `chatgpt subscription usage limit reached (http ${result.status}; retry after ${untilIso})`
                : `chatgpt subscription rate limited (http ${result.status}; retry after ${untilIso})`,
              true,
            );
          }
          await orUntilAborted(wait(backoff), signal);
          if (signal?.aborted) throw new PortError("unavailable", "model request aborted", false);
          attempt += 1;
          continue;
        }

        const retryable = isRetryableHttpStatus(result.status);
        if (!retryable || attempt === config.max_retries) {
          updateChatGptHealthState(
            { last_error_code: "provider_error", last_error_at: now().toISOString() },
            options,
          );
          throw new PortError(
            "unavailable",
            redactSecrets(`http ${result.status}${result.errorCode ? ` (${result.errorCode})` : ""}`, secrets),
            retryable,
          );
        }
        const backoff = Math.min(result.retryAfterMs ?? FIRST_RETRY_MS * 2 ** attempt, RETRY_CAP_MS);
        if (backoff >= deadline - Date.now()) {
          throw new PortError("unavailable", `http ${result.status}`, true);
        }
        await orUntilAborted(wait(backoff), signal);
        if (signal?.aborted) throw new PortError("unavailable", "model request aborted", false);
        attempt += 1;
      }

      throw new PortError("unavailable", "model unavailable", true);
    },

    async close(): Promise<void> {
      closed = true;
    },
  };
}
