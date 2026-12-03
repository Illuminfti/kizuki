import { join, resolve } from "node:path";
import {
  AppModelSettingsError,
  KizukiError,
  classifyAppModelCredential,
  isPlainObject,
  normalizeSourceModelEndpoint,
  normalizeSourceModelName,
  readAppModelConfiguration,
  readAppModelFileCredential,
  saveAppModelConfiguration,
  withDeadline,
  type AppModelCredentialChange,
  type AppModelDocument,
} from "@kizuki/core";
import {
  chatCompletionsUrl,
  createOpenAiCompatibleLlmPort,
  parseOpenAiCompatibleConfig,
  type LlmRetentionClass,
  type OpenAiCompatibleLlmConfig,
  type ProviderPrivacy,
} from "@kizuki/llm";
import {
  CHATGPT_SUBSCRIPTION_DEFAULT_MODEL,
  CHATGPT_SUBSCRIPTION_PROVIDER_ID,
  CHATGPT_SUBSCRIPTION_RESPONSES_ENDPOINT,
  CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
  CHATGPT_SUBSCRIPTION_TERMS_DISCLOSURE,
  createChatGptSubscriptionPort,
  inspectChatGptSubscriptionStatus,
  isLoopbackHostname,
  parseChatGptSubscriptionConfig,
  type ChatGptSubscriptionConfig,
  type ChatGptSubscriptionPortOptions,
} from "@kizuki/llm/chatgpt-subscription";
import { tokenResolver } from "../secrets";

export { AppModelSettingsError } from "@kizuki/core";

export type ModelSelectionInput =
  | { readonly kind: "none" }
  | { readonly kind: "openai_compatible"; readonly base_url: string; readonly model: string }
  | { readonly kind: "chatgpt_subscription"; readonly model?: string; readonly base_url?: string };

export type ModelSelection =
  | { readonly kind: "none" }
  | { readonly kind: "openai_compatible"; readonly base_url: string; readonly model: string; readonly model_endpoint: string }
  | {
      readonly kind: "chatgpt_subscription";
      readonly base_url: string;
      readonly model: string;
      readonly model_endpoint: string;
      readonly retention: typeof CHATGPT_SUBSCRIPTION_RETENTION_CLASS;
    };

export interface AppChatGptSubscriptionStatus {
  readonly signed_in: boolean;
  readonly has_refresh_token: boolean;
  readonly expires_at: string | null;
  readonly expired: boolean;
  readonly account_email: string | null;
  readonly plan_type: string | null;
  readonly rate_limited: boolean;
  readonly rate_limited_until: string | null;
  readonly usage_cap_reached: boolean;
  readonly last_error_code: string | null;
  readonly last_ok_at: string | null;
  readonly retention_class: typeof CHATGPT_SUBSCRIPTION_RETENTION_CLASS;
  readonly terms_disclosure: string;
}

export interface AppModelTestResult {
  readonly revision: string;
  readonly at: string;
  readonly outcome: "succeeded" | "failed";
  readonly latency_ms: number;
  readonly error_code: string | null;
}

export interface AppModelSettingsStatus {
  readonly revision: string;
  readonly selection: ModelSelection;
  readonly credential: "none" | "configured" | "unavailable";
  readonly last_test: null;
  readonly subscription?: AppChatGptSubscriptionStatus;
}

export interface AppModelSaveInput {
  readonly expected_revision: string;
  readonly selection: ModelSelectionInput;
  readonly credential: AppModelCredentialChange;
}

interface Configured {
  selection: ModelSelection;
  openaiConfig: OpenAiCompatibleLlmConfig | null;
  chatgptConfig: ChatGptSubscriptionConfig | null;
  secret_ref: string | null;
}

const NONE = "kizuki.llm.none";
const OPENAI = "kizuki.llm.openai-compatible";
const CHATGPT = CHATGPT_SUBSCRIPTION_PROVIDER_ID;

function invalid(): never {
  throw new AppModelSettingsError("configuration_invalid");
}

function configured(value: unknown): Configured {
  try {
    if (value === undefined || value === NONE) {
      return { selection: { kind: "none" }, openaiConfig: null, chatgptConfig: null, secret_ref: null };
    }
    if (!isPlainObject(value)) invalid();
    const config = { ...value };
    delete config.id;
    if (value.id === NONE) {
      if (Object.keys(config).some((key) => key !== "secret_ref")) invalid();
      // Reuse the actual LLM parser for the optional reference even while off.
      const parsed = parseOpenAiCompatibleConfig({ base_url: "http://127.0.0.1", model: "disabled", ...config });
      return { selection: { kind: "none" }, openaiConfig: null, chatgptConfig: null, secret_ref: parsed.secret_ref };
    }
    if (value.id === CHATGPT) {
      const parsed = parseChatGptSubscriptionConfig(config);
      const model = normalizeSourceModelName(parsed.model);
      const model_endpoint = normalizeSourceModelEndpoint(parsed.base_url);
      return {
        selection: {
          kind: "chatgpt_subscription",
          base_url: parsed.base_url,
          model,
          model_endpoint,
          retention: CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
        },
        openaiConfig: null,
        chatgptConfig: parsed,
        secret_ref: null,
      };
    }
    if (value.id !== OPENAI) invalid();
    const parsed = parseOpenAiCompatibleConfig(config);
    const model = normalizeSourceModelName(parsed.model);
    const model_endpoint = normalizeSourceModelEndpoint(chatCompletionsUrl(parsed.base_url));
    return {
      selection: { kind: "openai_compatible", base_url: parsed.base_url, model, model_endpoint },
      openaiConfig: parsed,
      chatgptConfig: null,
      secret_ref: parsed.secret_ref,
    };
  } catch {
    invalid();
  }
}

const validateConfiguration = (value: unknown): void => {
  configured(value);
};

export function readModelSelection(
  vaultPath: string,
  options: { reconcile?: boolean } = {},
): { revision: string; selection: ModelSelection } {
  const document = readAppModelConfiguration(vaultPath, validateConfiguration, options);
  return { revision: document.revision, selection: configured(document.llm).selection };
}

/** The configured model's consent identity and the provider controls it requests, or null when no model is configured or readable. */
export function readModelEgress(
  vaultPath: string,
): {
  readonly model_endpoint: string;
  readonly model: string;
  readonly provider: ProviderPrivacy | null;
  readonly retention: LlmRetentionClass | null;
} | null {
  try {
    const { selection, openaiConfig } = configured(
      readAppModelConfiguration(vaultPath, validateConfiguration, { reconcile: false }).llm,
    );
    if (selection.kind === "openai_compatible") {
      return {
        model_endpoint: selection.model_endpoint,
        model: selection.model,
        provider: openaiConfig?.provider ?? null,
        retention: openaiConfig?.retention ?? null,
      };
    }
    if (selection.kind === "chatgpt_subscription") {
      return {
        model_endpoint: selection.model_endpoint,
        model: selection.model,
        provider: null,
        retention: CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function projectSubscriptionStatus(env: Record<string, string | undefined>): AppChatGptSubscriptionStatus {
  const sub = inspectChatGptSubscriptionStatus({ env });
  return {
    signed_in: sub.signedIn,
    has_refresh_token: sub.hasRefreshToken,
    expires_at: sub.expiresAt,
    expired: sub.expired,
    account_email: sub.accountEmail,
    plan_type: sub.planType,
    rate_limited: sub.rateLimited,
    rate_limited_until: sub.rateLimitedUntil,
    usage_cap_reached: sub.usageCapReached,
    last_error_code: sub.lastErrorCode,
    last_ok_at: sub.lastOkAt,
    retention_class: sub.retentionClass,
    terms_disclosure: sub.termsDisclosure,
  };
}

async function credential(
  vaultPath: string,
  document: AppModelDocument,
  selected: Configured,
  env: Record<string, string | undefined>,
  options: { reconcile?: boolean } = {},
): Promise<string | null> {
  const ref = selected.secret_ref;
  if (ref === null) return null;
  return classifyAppModelCredential(vaultPath, ref) === "env"
    ? tokenResolver(ref, env)(ref)
    : readAppModelFileCredential(vaultPath, document.revision, ref, options);
}

async function status(
  vaultPath: string,
  document: AppModelDocument,
  env: Record<string, string | undefined>,
  options: { reconcile?: boolean } = {},
): Promise<AppModelSettingsStatus> {
  const selected = configured(document.llm);
  const subscription = projectSubscriptionStatus(env);
  let availability: AppModelSettingsStatus["credential"] = "none";

  if (selected.selection.kind === "chatgpt_subscription") {
    availability =
      subscription.signed_in &&
      subscription.last_error_code !== "refresh_rejected" &&
      subscription.last_error_code !== "store_error"
        ? "configured"
        : "unavailable";
  } else if (selected.secret_ref !== null) {
    try {
      await credential(vaultPath, document, selected, env, options);
      availability = "configured";
    } catch {
      availability = "unavailable";
    }
  }

  const includeSubscription = selected.selection.kind === "chatgpt_subscription" || subscription.signed_in;
  return {
    revision: document.revision,
    selection: selected.selection,
    credential: availability,
    last_test: null,
    ...(includeSubscription ? { subscription } : {}),
  };
}

export async function readModelSettings(
  vaultPath: string,
  env: Record<string, string | undefined> = {},
  options: { reconcile?: boolean } = {},
): Promise<AppModelSettingsStatus> {
  return status(vaultPath, readAppModelConfiguration(vaultPath, validateConfiguration, options), env, options);
}

export async function saveModelSettings(
  vaultPath: string,
  input: AppModelSaveInput,
  env: Record<string, string | undefined> = {},
): Promise<AppModelSettingsStatus> {
  if (
    !isPlainObject(input) ||
    Object.keys(input).sort().join() !== "credential,expected_revision,selection" ||
    typeof input.expected_revision !== "string" ||
    !isPlainObject(input.selection) ||
    !isPlainObject(input.credential)
  ) {
    invalid();
  }
  const selection = input.selection;
  const previous = readAppModelConfiguration(vaultPath, validateConfiguration);
  if (previous.revision !== input.expected_revision) throw new AppModelSettingsError("revision_conflict");

  let llm: Record<string, unknown>;
  if (selection.kind === "none" && Object.keys(selection).join() === "kind") {
    llm = { id: NONE };
  } else if (selection.kind === "openai_compatible" && Object.keys(selection).sort().join() === "base_url,kind,model") {
    const checked = configured({ id: OPENAI, base_url: selection.base_url, model: selection.model });
    const prior = isPlainObject(previous.llm) && previous.llm.id === OPENAI ? previous.llm : {};
    const priorConfig = configured(previous.llm).openaiConfig;
    const sameDestination =
      priorConfig?.base_url === checked.openaiConfig!.base_url && priorConfig?.model === checked.openaiConfig!.model;
    // A new destination starts undeclared; the owner's provider privacy controls still apply.
    const { retention: _retention, ...rest } = prior;
    llm = {
      ...(sameDestination ? prior : rest),
      id: OPENAI,
      base_url: checked.openaiConfig!.base_url,
      model: checked.openaiConfig!.model,
    };
  } else if (
    selection.kind === "chatgpt_subscription" &&
    Object.keys(selection).every((key) => key === "kind" || key === "model" || key === "base_url")
  ) {
    const modelInput = selection.model ?? CHATGPT_SUBSCRIPTION_DEFAULT_MODEL;
    const baseInput = selection.base_url ?? CHATGPT_SUBSCRIPTION_RESPONSES_ENDPOINT;
    const checked = configured({
      id: CHATGPT,
      base_url: baseInput,
      model: modelInput,
      retention: CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
    });
    const prior = isPlainObject(previous.llm) && previous.llm.id === CHATGPT ? previous.llm : {};
    llm = {
      ...prior,
      id: CHATGPT,
      base_url: checked.chatgptConfig!.base_url,
      model: checked.chatgptConfig!.model,
      retention: CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
    };
    delete llm.secret_ref;
    delete llm.provider;
  } else {
    invalid();
  }

  const keys = Object.keys(input.credential).sort().join();
  if (keys !== (input.credential.action === "replace" ? "action,value" : "action")) invalid();
  const document = saveAppModelConfiguration(
    vaultPath,
    { expected_revision: input.expected_revision, llm, credential: input.credential },
    validateConfiguration,
  );
  return status(vaultPath, document, env);
}

/** One immutable configuration/credential snapshot and one fixed synthetic call. */
export async function testModelSettings(
  vaultPath: string,
  expectedRevision: string,
  env: Record<string, string | undefined> = {},
  chatgptOptions: ChatGptSubscriptionPortOptions = {},
): Promise<AppModelTestResult> {
  const document = readAppModelConfiguration(vaultPath, validateConfiguration);
  if (document.revision !== expectedRevision) throw new AppModelSettingsError("revision_conflict");
  const selected = configured(document.llm);
  const started = Date.now();
  const result = (outcome: AppModelTestResult["outcome"], error_code: string | null): AppModelTestResult => ({
    revision: document.revision,
    at: new Date().toISOString(),
    outcome,
    latency_ms: Math.max(0, Date.now() - started),
    error_code,
  });

  if (selected.selection.kind === "chatgpt_subscription" && selected.chatgptConfig !== null) {
    const sub = inspectChatGptSubscriptionStatus({ env, ...chatgptOptions });
    if (!sub.signedIn || sub.lastErrorCode === "refresh_rejected" || sub.lastErrorCode === "store_error") {
      return result("failed", "credential_unavailable");
    }
    const port = createChatGptSubscriptionPort(
      {
        vault_path: resolve(vaultPath),
        data_dir: join(resolve(vaultPath), ".kizuki/app-model"),
        config: { ...selected.chatgptConfig, timeout_ms: 15_000, max_retries: 0 },
        secrets: async () => {
          throw new AppModelSettingsError("credential_invalid");
        },
        clock: () => new Date().toISOString(),
        logger: () => {},
      },
      { env, ...chatgptOptions },
    );
    try {
      await port.complete({
        messages: [
          {
            role: "user",
            content: "Reply with OK. This is a synthetic connection test containing no personal data.",
          },
        ],
        max_output_tokens: 8,
        deadline_ms: 15_000,
      });
      return result("succeeded", null);
    } catch {
      return result("failed", "model_test_failed");
    } finally {
      await port.close();
    }
  }

  if (selected.openaiConfig === null) return result("failed", "model_unconfigured");
  let secret: string | null;
  try {
    secret = await credential(vaultPath, document, selected, env);
  } catch {
    return result("failed", "credential_unavailable");
  }
  const port = createOpenAiCompatibleLlmPort({
    vault_path: resolve(vaultPath),
    data_dir: join(resolve(vaultPath), ".kizuki/app-model"),
    config: { ...selected.openaiConfig, timeout_ms: 15_000, max_retries: 0 },
    secrets: async (requested) => {
      if (secret === null || requested !== selected.secret_ref) throw new AppModelSettingsError("credential_invalid");
      return secret;
    },
    clock: () => new Date().toISOString(),
    logger: () => {},
  });
  try {
    await port.complete({
      messages: [
        { role: "user", content: "Reply with OK. This is a synthetic connection test containing no personal data." },
      ],
      max_output_tokens: 8,
      deadline_ms: 15_000,
    });
    return result("succeeded", null);
  } catch {
    return result("failed", "model_test_failed");
  } finally {
    secret = null;
    await port.close();
  }
}

/** Fixed executable and argv; no shell, provider text, URL echo, or copied credentials. */
export async function openChatGptBrowser(raw: string): Promise<void> {
  try {
    const url = new URL(raw);
    const isOpenAiAuth = url.origin === "https://auth.openai.com" && url.pathname === "/oauth/authorize";
    const isLoopbackAuth = url.protocol === "http:" && isLoopbackHostname(url.hostname);
    if ((!isOpenAiAuth && !isLoopbackAuth) || url.username || url.password || url.hash || raw.length > 8192) {
      throw new Error();
    }
    const command =
      process.platform === "linux" ? "/usr/bin/xdg-open" : process.platform === "darwin" ? "/usr/bin/open" : null;
    if (!command) throw new Error();
    const env: Record<string, string> = { PATH: "/usr/bin:/bin" };
    for (const key of [
      "HOME",
      "DISPLAY",
      "WAYLAND_DISPLAY",
      "DBUS_SESSION_BUS_ADDRESS",
      "XDG_RUNTIME_DIR",
      "XDG_CONFIG_HOME",
      "XDG_CURRENT_DESKTOP",
    ]) {
      if (process.env[key] !== undefined) env[key] = process.env[key]!;
    }
    const child = Bun.spawn([command, url.href], {
      env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      if ((await withDeadline(child.exited, 5000, "ChatGPT browser launch timeout")) !== 0) {
        throw new Error();
      }
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
        await withDeadline(child.exited, 1000, "ChatGPT browser cleanup timeout");
      }
    }
  } catch {
    throw new KizukiError(
      "unavailable",
      "ChatGPT sign-in browser could not be opened. Use --no-browser or open the printed URL manually.",
    );
  }
}

export { CHATGPT_SUBSCRIPTION_TERMS_DISCLOSURE };
