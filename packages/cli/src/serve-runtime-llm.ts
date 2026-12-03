import type { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  MODEL_PRODUCER_ID,
  MODEL_PRODUCER_V2_ID,
  PRODUCER_CONTRACT,
  PRODUCER_V2_CONTRACT,
  PortError,
  PortRegistry,
  SourceGrantError,
  bindEpochZeroProducerPort,
  bindSourceJudgePort,
  bindSourceModelPort,
  classifyAppModelCredential,
  isLedgerBusy,
  isPlainObject,
  llmInputTokenOverhead,
  readAppModelConfiguration,
  readAppModelFileCredential,
  readRetrievalDocuments,
  redactReceiptError,
  registerModelProducerPort,
  registerModelProducerV2Port,
  runToCompletion,
  sourcePolicyEpoch,
  type ClaimsIo,
  type LlmPort,
  type PortContext,
  type ProducerPort,
  type ProducerV2Port,
  type RailSyncDrain,
  type RailSyncResult,
  type RetrievalPort,
  type SystemOnePort,
} from "@kizuki/core";
import { endpointHost, modelRef, parseSystemOneJevConfig, registerSystemOnePorts } from "@kizuki/llm";
import {
  CHATGPT_SUBSCRIPTION_PROVIDER_ID,
  CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
  inspectChatGptSubscriptionStatus,
  parseChatGptSubscriptionConfig,
  registerChatGptSubscriptionPort,
  type ChatGptSubscriptionConfig,
  type ChatGptSubscriptionPortOptions,
} from "@kizuki/llm/chatgpt-subscription";
import { closeHostConnector, listHostConnections, loadConnector } from "./connections";
import { serveTomlModeHint } from "./config-custody";
import { DERIVED_PASS_RECORDS, tryRefreshDerived } from "./derived";
import { embeddingConfigured } from "./retrieval-runtime";
import { tokenResolver } from "./secrets";
import {
  ServeRuntimeError,
  configuredModelBinding as baseConfiguredModelBinding,
  createServeRuntime as baseCreateServeRuntime,
  inspectModelBinding as baseInspectModelBinding,
  type ModelBindingSummary,
  type ServeRuntime,
} from "./serve-runtime";
import { loadSystemOneBinding } from "./vault-config";

export { ServeRuntimeError };
export type { ModelBindingSummary, ServeRuntime };

const SYSTEMONE_JEV_ID = "kizuki.systemone.jev";
const MAX_SYNC_ERRORS = 32;

export interface ServeRuntimeLlmOptions {
  readonly db: Database;
  readonly vaultPath: string;
  readonly store: Parameters<typeof listHostConnections>[1];
  readonly env: Record<string, string | undefined>;
  readonly retrieval?: RetrievalPort;
  readonly err: (line: string) => void;
  readonly configurationErrorMode?: "throw" | "disable-model";
  readonly signal?: AbortSignal;
  readonly pace?: () => void;
  readonly chatgptOptions?: ChatGptSubscriptionPortOptions;
}

function runtimeError(message: string): never {
  throw new ServeRuntimeError(`serve model configuration: ${message}`);
}

function readChatGptSelection(
  vaultPath: string,
  options: { reconcile?: boolean } = {},
): { readonly revision: string; readonly config: ChatGptSubscriptionConfig } | null {
  let document: ReturnType<typeof readAppModelConfiguration>;
  try {
    document = readAppModelConfiguration(
      vaultPath,
      (value) => {
        if (isPlainObject(value) && value["id"] === CHATGPT_SUBSCRIPTION_PROVIDER_ID) {
          const rest = { ...value };
          delete rest["id"];
          parseChatGptSubscriptionConfig(rest);
        }
      },
      options,
    );
  } catch {
    return null;
  }
  if (!isPlainObject(document.llm) || document.llm["id"] !== CHATGPT_SUBSCRIPTION_PROVIDER_ID) {
    return null;
  }
  const rest = { ...document.llm };
  delete rest["id"];
  return {
    revision: document.revision,
    config: parseChatGptSubscriptionConfig(rest),
  };
}

function isRawChatGptConfigured(vaultPath: string): boolean {
  try {
    const document = readAppModelConfiguration(vaultPath, () => {}, { reconcile: false });
    return isPlainObject(document.llm) && document.llm["id"] === CHATGPT_SUBSCRIPTION_PROVIDER_ID;
  } catch {
    return false;
  }
}

function chatGptBindingSummary(config: ChatGptSubscriptionConfig): ModelBindingSummary {
  return {
    model_ref: modelRef(CHATGPT_SUBSCRIPTION_PROVIDER_ID, config.model, endpointHost(config.base_url)),
    reasoning_effort: null,
  };
}

/**
 * Inspect the configured model binding, supporting both OpenAI-compatible ports
 * (via untouched `serve-runtime.ts`) and the ChatGPT subscription port.
 */
export async function inspectModelBinding(
  vaultPath: string,
  env: Record<string, string | undefined>,
  chatgptOptions?: ChatGptSubscriptionPortOptions,
): Promise<ModelBindingSummary | null> {
  if (!isRawChatGptConfigured(vaultPath)) {
    return baseInspectModelBinding(vaultPath, env);
  }
  const document = readAppModelConfiguration(
    vaultPath,
    (value) => {
      if (!isPlainObject(value) || value["id"] !== CHATGPT_SUBSCRIPTION_PROVIDER_ID) {
        runtimeError("chatgpt-subscription configuration changed");
      }
      const rest = { ...value };
      delete rest["id"];
      parseChatGptSubscriptionConfig(rest);
    },
    { reconcile: false },
  );
  const rest = { ...(document.llm as Record<string, unknown>) };
  delete rest["id"];
  const config = parseChatGptSubscriptionConfig(rest);
  const status = inspectChatGptSubscriptionStatus({ env, ...chatgptOptions });
  if (!status.signedIn) {
    runtimeError("chatgpt subscription is not signed in; run: kizuki model login chatgpt");
  }
  if (status.lastErrorCode === "refresh_rejected") {
    runtimeError("chatgpt subscription refresh token was rejected; run: kizuki model login chatgpt");
  }
  if (status.lastErrorCode === "store_error") {
    runtimeError("chatgpt subscription credential store is unreadable");
  }
  if (
    readAppModelConfiguration(vaultPath, () => {}, { reconcile: false }).revision !== document.revision
  ) {
    runtimeError("configuration changed during inspection");
  }
  return chatGptBindingSummary(config);
}

/**
 * Return the configured model reference without checking credentials or contacting
 * any network endpoint.
 */
export function configuredModelBinding(vaultPath: string): ModelBindingSummary | null {
  const selected = readChatGptSelection(vaultPath, { reconcile: false });
  if (selected !== null) {
    return chatGptBindingSummary(selected.config);
  }
  return baseConfiguredModelBinding(vaultPath);
}

function portContext(
  vaultPath: string,
  kind: "llm" | "producer" | "systemone",
  id: string,
  config: Readonly<Record<string, unknown>>,
  secretRef: string | null,
  secret: string | null,
  log: (line: string) => void,
): PortContext {
  const data_dir = join(vaultPath, ".kizuki", kind, id);
  mkdirSync(data_dir, { recursive: true, mode: 0o700 });
  return {
    vault_path: vaultPath,
    data_dir,
    config,
    secrets: async (requested) => {
      if (secret === null || requested !== secretRef) {
        runtimeError("secret reference is not bound to the selected model port");
      }
      return secret;
    },
    clock: () => new Date().toISOString(),
    logger: (line) => log(`model ${line.level}: ${line.message}`),
  };
}

async function syncConnections(
  db: Database,
  vaultPath: string,
  store: Parameters<typeof listHostConnections>[1],
  env: Record<string, string | undefined>,
  drain: RailSyncDrain,
  pace: (() => void) | undefined,
  signal: AbortSignal | undefined,
): Promise<RailSyncResult> {
  let has_more = false;
  let events_synced = 0;
  let events_stored = 0;
  let events_duplicate = 0;
  const errors: string[] = [];
  const connections = listHostConnections(db, store);
  const started = performance.now();
  for (const [index, selected] of connections.entries()) {
    if (drain.stopRequested?.() === true || signal?.aborted) {
      has_more = true;
      break;
    }
    const deadline_ms =
      Math.max(0, drain.deadline_ms - (performance.now() - started)) / (connections.length - index);
    if (selected.state === null) {
      if (errors.length < MAX_SYNC_ERRORS) errors.push("connection state unavailable");
      continue;
    }
    try {
      const connector = await loadConnector(selected, store, db, env);
      try {
        if (drain.stopRequested?.() === true || signal?.aborted) {
          has_more = true;
          break;
        }
        const result = await runToCompletion(
          db,
          connector,
          selected.connection.connector_id,
          selected.connection.source_key,
          "sync",
          {
            vault_path: vaultPath,
            slice: { max_batches: drain.max_batches, deadline_ms },
            ...(drain.stopRequested === undefined ? {} : { stopRequested: drain.stopRequested }),
            ...(pace === undefined ? {} : { pace }),
            ...(signal === undefined ? {} : { signal }),
          },
        );
        if (result.has_more === true) has_more = true;
        events_stored += result.stored;
        events_duplicate += result.duplicates;
        events_synced += result.stored + result.duplicates;
        if (result.suppressed !== undefined && errors.length < MAX_SYNC_ERRORS) {
          errors.push(
            `connector ${selected.connection.connector_id} refused ${result.suppressed} purged source record(s); see: kizuki purge --suppressions`,
          );
        }
        if (result.errors.length > 0 && errors.length < MAX_SYNC_ERRORS) {
          errors.push(
            `connector ${selected.connection.connector_id} sync failed: ${redactReceiptError(result.errors[0])}`,
          );
        }
      } finally {
        await closeHostConnector(connector);
      }
    } catch (error) {
      if (isLedgerBusy(error)) throw error;
      if (errors.length < MAX_SYNC_ERRORS) {
        errors.push(
          `connector ${selected.connection.connector_id} sync unavailable: ${redactReceiptError(error)}`,
        );
      }
    }
  }
  return {
    ...(has_more ? { has_more: true as const } : {}),
    events_synced,
    events_stored,
    events_duplicate,
    events_self_skipped: 0,
    errors,
  };
}

async function bindChatGptModel(
  options: ServeRuntimeLlmOptions,
): Promise<{ llm: LlmPort; producer?: ProducerPort | ProducerV2Port; systemone?: SystemOnePort }> {
  let document: ReturnType<typeof readAppModelConfiguration>;
  try {
    document = readAppModelConfiguration(options.vaultPath, (value) => {
      if (!isPlainObject(value) || value["id"] !== CHATGPT_SUBSCRIPTION_PROVIDER_ID) {
        runtimeError("chatgpt-subscription configuration expected");
      }
      const rest = { ...value };
      delete rest["id"];
      parseChatGptSubscriptionConfig(rest);
    });
  } catch (error) {
    const hint = serveTomlModeHint(options.vaultPath);
    if (hint !== null) options.err(hint);
    if (error instanceof PortError || error instanceof ServeRuntimeError) throw error;
    runtimeError("configuration snapshot unavailable");
  }

  const rawConfig = { ...(document.llm as Record<string, unknown>) };
  delete rawConfig["id"];
  const configured = parseChatGptSubscriptionConfig(rawConfig);

  const subStatus = inspectChatGptSubscriptionStatus({
    env: options.env,
    ...options.chatgptOptions,
  });
  if (!subStatus.signedIn) {
    runtimeError("chatgpt subscription is not signed in; run: kizuki model login chatgpt");
  }
  if (subStatus.lastErrorCode === "refresh_rejected") {
    runtimeError("chatgpt subscription refresh token was rejected; run: kizuki model login chatgpt");
  }
  if (subStatus.lastErrorCode === "store_error") {
    runtimeError("chatgpt subscription credential store is unreadable");
  }

  const registry = new PortRegistry();
  registerChatGptSubscriptionPort(registry, {
    env: options.env,
    ...options.chatgptOptions,
  });

  const boundLlm = (
    await registry.bindFromConfig<LlmPort>(
      "llm",
      { llm: CHATGPT_SUBSCRIPTION_PROVIDER_ID },
      portContext(
        options.vaultPath,
        "llm",
        CHATGPT_SUBSCRIPTION_PROVIDER_ID,
        rawConfig,
        null,
        null,
        options.err,
      ),
    )
  ).port;

  const { signal } = options;
  const llm: LlmPort =
    signal === undefined
      ? boundLlm
      : {
          ...boundLlm,
          input_token_overhead: llmInputTokenOverhead(boundLlm),
          complete: (request) =>
            boundLlm.complete({
              ...request,
              signal: request.signal === undefined ? signal : AbortSignal.any([signal, request.signal]),
            }),
        };

  let producer: ProducerPort | ProducerV2Port | undefined;
  let systemone: SystemOnePort | undefined;
  let judge: ReturnType<typeof parseSystemOneJevConfig> | undefined;

  try {
    if (llm.model_ref !== null) {
      const producerConfig = { deadline_ms: configured.timeout_ms };
      const binding = loadSystemOneBinding(options.vaultPath);
      if (binding !== null && binding.id === SYSTEMONE_JEV_ID) {
        const config: Record<string, unknown> = { ...binding.config };
        const secretRef = binding.secret_ref;
        let systemoneSecret: string | null = null;
        if (secretRef !== null) {
          try {
            systemoneSecret =
              classifyAppModelCredential(options.vaultPath, secretRef) === "env"
                ? await tokenResolver(secretRef, options.env)(secretRef)
                : readAppModelFileCredential(options.vaultPath, document.revision, secretRef);
          } catch {
            runtimeError("configured systemone secret reference cannot be resolved");
          }
        }
        judge = parseSystemOneJevConfig(config);
        registerSystemOnePorts(registry);
        const boundJudge = (
          await registry.bindFromConfig<SystemOnePort>(
            "systemone",
            { systemone: SYSTEMONE_JEV_ID },
            portContext(
              options.vaultPath,
              "systemone",
              SYSTEMONE_JEV_ID,
              config,
              secretRef,
              systemoneSecret,
              options.err,
            ),
          )
        ).port;
        systemone =
          signal === undefined
            ? boundJudge
            : { ...boundJudge, evaluate: (request) => boundJudge.evaluate({ ...request, signal }) };
      }

      if (sourcePolicyEpoch(options.db) === 0) {
        registerModelProducerPort(() => llm, registry, () => systemone);
        producer = bindEpochZeroProducerPort(
          (
            await registry.bindFromConfig<ProducerPort>(
              "producer",
              { producer: MODEL_PRODUCER_ID },
              portContext(options.vaultPath, "producer", MODEL_PRODUCER_ID, producerConfig, null, null, options.err),
              PRODUCER_CONTRACT,
            )
          ).port,
        );
      } else {
        registerModelProducerV2Port(() => llm, registry, () => systemone);
        producer = (
          await registry.bindFromConfig<ProducerV2Port>(
            "producer",
            { producer: MODEL_PRODUCER_V2_ID },
            portContext(
              options.vaultPath,
              "producer",
              MODEL_PRODUCER_V2_ID,
              producerConfig,
              null,
              null,
              options.err,
            ),
            PRODUCER_V2_CONTRACT,
          )
        ).port;
      }

      bindSourceModelPort(producer, {
        model_endpoint: configured.base_url,
        model: configured.model,
        retention: CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
      });
      bindSourceModelPort(llm, {
        model_endpoint: configured.base_url,
        model: configured.model,
        retention: CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
      });

      if (judge !== undefined) {
        bindSourceJudgePort(producer, {
          model_endpoint: `${judge.base_url}/systemone`,
          model: judge.model,
        });
      }
    }
  } catch (error) {
    try {
      try {
        await producer?.close();
      } finally {
        try {
          await systemone?.close();
        } finally {
          await llm.close();
        }
      }
    } catch {
      throw new Error("model runtime cleanup failed");
    }
    throw error;
  }

  return {
    llm,
    ...(producer === undefined ? {} : { producer }),
    ...(systemone === undefined ? {} : { systemone }),
  };
}

/**
 * Wrapper around `serve-runtime.ts` that resolves the ChatGPT subscription port
 * when `[ports.llm].id = "kizuki.llm.chatgpt-subscription"` while leaving the
 * pinned `serve-runtime.ts` untouched.
 */
export async function createServeRuntime(options: ServeRuntimeLlmOptions): Promise<ServeRuntime> {
  if (!isRawChatGptConfigured(options.vaultPath)) {
    return baseCreateServeRuntime(options);
  }

  let binding: Awaited<ReturnType<typeof bindChatGptModel>> | undefined;
  let configurationUnavailable = false;
  try {
    binding = await bindChatGptModel(options);
  } catch (error) {
    if (
      options.configurationErrorMode !== "disable-model" ||
      !(error instanceof ServeRuntimeError || error instanceof PortError || error instanceof SourceGrantError)
    ) {
      throw error;
    }
    configurationUnavailable = true;
  }

  const claims: ClaimsIo = {
    db: options.db,
    ...(options.retrieval === undefined ? {} : { retrieval: options.retrieval }),
  };
  let closed = false;
  return {
    hooks: {
      model_ref: binding?.llm.model_ref ?? null,
      ...(binding === undefined ? {} : { llm: binding.llm }),
      embedding_configured: embeddingConfigured(options.vaultPath),
      ...(binding?.producer === undefined ? {} : { producer: binding.producer }),
      claims,
      sync: async (drain) => {
        const result = await syncConnections(
          options.db,
          options.vaultPath,
          options.store,
          options.env,
          drain,
          options.pace,
          options.signal,
        );
        return configurationUnavailable
          ? { ...result, errors: [...result.errors, "model configuration unavailable"] }
          : result;
      },
      refresh: async () => {
        options.signal?.throwIfAborted();
        const degraded: string[] = [];
        if (options.retrieval !== undefined) {
          try {
            if (options.retrieval.rebuildFromDocuments === undefined) throw new Error("rebuild unavailable");
            await options.retrieval.rebuildFromDocuments(
              readRetrievalDocuments(options.db, options.vaultPath),
              options.signal === undefined ? {} : { signal: options.signal },
            );
          } catch {
            options.signal?.throwIfAborted();
            degraded.push("retrieval refresh unavailable");
          }
        }
        options.signal?.throwIfAborted();
        const result = tryRefreshDerived(options.db, options.vaultPath, { limit: DERIVED_PASS_RECORDS });
        if (result.degraded.length > 0) degraded.push("derived index refresh degraded");
        return { indexed: result.events + result.pages, remaining: result.remaining, degraded };
      },
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      try {
        if (binding?.producer !== undefined) await binding.producer.close();
      } finally {
        try {
          if (binding?.systemone !== undefined) await binding.systemone.close();
        } finally {
          await binding?.llm.close();
        }
      }
    },
  };
}
