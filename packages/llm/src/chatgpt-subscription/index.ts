import type { PortRegistry } from "@kizuki/core";
import {
  CHATGPT_SUBSCRIPTION_LLM_DESCRIPTOR,
  createChatGptSubscriptionPort,
  type ChatGptSubscriptionPortOptions,
} from "./responses-client";

export {
  CHATGPT_SUBSCRIPTION_AGENT_NAME_HINT,
  CHATGPT_SUBSCRIPTION_AUTHORIZATION_ENDPOINT,
  CHATGPT_SUBSCRIPTION_CLIENT_ID,
  CHATGPT_SUBSCRIPTION_CREDENTIAL_KEY,
  CHATGPT_SUBSCRIPTION_DEFAULT_MODEL,
  CHATGPT_SUBSCRIPTION_ISSUER,
  CHATGPT_SUBSCRIPTION_PROVIDER_ID,
  CHATGPT_SUBSCRIPTION_REDIRECT_PATH,
  CHATGPT_SUBSCRIPTION_RESOURCE,
  CHATGPT_SUBSCRIPTION_RESPONSES_ENDPOINT,
  CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
  CHATGPT_SUBSCRIPTION_REVOCATION_ENDPOINT,
  CHATGPT_SUBSCRIPTION_SCOPES,
  CHATGPT_SUBSCRIPTION_TERMS_DISCLOSURE,
  CHATGPT_SUBSCRIPTION_TOKEN_ENDPOINT,
  ChatGptSubscriptionError,
  DEFAULT_CHATGPT_AUTH_ENDPOINTS,
  DEFAULT_CHATGPT_MAX_RETRIES,
  DEFAULT_CHATGPT_TIMEOUT_MS,
  MAX_CHATGPT_RETRIES,
  MAX_CHATGPT_TIMEOUT_MS,
  MIN_CHATGPT_TIMEOUT_MS,
  assertSafeEndpointUrl,
  isLoopbackHostname,
  normalizeResponsesEndpoint,
  parseChatGptSubscriptionConfig,
  redactSecrets,
  resolveChatGptEndpoints,
  validateChatGptModelName,
} from "./types";
export type {
  ChatGptAuthEndpointOverrides,
  ChatGptAuthEndpoints,
  ChatGptErrorCode,
  ChatGptRetentionClass,
  ChatGptSubscriptionConfig,
  ChatGptSubscriptionHealthState,
  ChatGptSubscriptionStatus,
  ChatGptTokenRecord,
  SafeEndpointUrlOptions,
} from "./types";

export {
  chatGptStorePaths,
  deleteChatGptTokens,
  inspectChatGptSubscriptionStatus,
  readChatGptHealthState,
  readChatGptTokens,
  readHostId,
  readOrCreateHostId,
  resolveCredentialsDir,
  updateChatGptHealthState,
  withRefreshLock,
  writeChatGptHealthState,
  writeChatGptTokens,
} from "./store";
export type { ChatGptStoreOptions, ChatGptStorePaths } from "./store";

export {
  buildChatGptAuthorizationUrl,
  ensureValidAccessToken,
  loginChatGptSubscription,
  logoutChatGptSubscription,
  refreshAccessToken,
} from "./oauth";
export type {
  ChatGptAuthorizationPrompt,
  ChatGptLoginOptions,
  ChatGptLogoutOptions,
  ChatGptLogoutResult,
  ChatGptRefreshOptions,
} from "./oauth";

export {
  CHATGPT_SUBSCRIPTION_LLM_DESCRIPTOR,
  DEFAULT_MAX_RESPONSES_BYTES,
  MAX_RATE_LIMIT_COOLDOWN_MS,
  buildResponsesRequestBody,
  createChatGptSubscriptionPort,
  parseResponsesSsePayload,
  postResponsesStream,
} from "./responses-client";
export type {
  ChatGptSubscriptionPortOptions,
  ResponsesTransport,
  ResponsesTransportRequest,
  ResponsesTransportResult,
} from "./responses-client";

export function registerChatGptSubscriptionPort(
  registry: PortRegistry,
  options: ChatGptSubscriptionPortOptions = {},
): void {
  registry.registerPort(CHATGPT_SUBSCRIPTION_LLM_DESCRIPTOR, (ctx) =>
    createChatGptSubscriptionPort(ctx, options),
  );
}
