import type { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DEFAULT_REBUILD_BUDGET,
  MODEL_PRODUCER_ID,
  llmInputTokenOverhead,
  MODEL_PRODUCER_V2_ID,
  PRODUCER_CONTRACT,
  PRODUCER_V2_CONTRACT,
  PortError,
  PortRegistry,
  SourceGrantError,
  bindSourceJudgePort,
  bindSourceModelPort,
  bindEpochZeroProducerPort,
  loadConfiguredRetrieval,
  sourcePolicyEpoch,
  isLedgerBusy,
  isPlainObject,
  registerModelProducerPort,
  registerModelProducerV2Port,
  runToCompletion,
  readRetrievalDocuments,
  readAppModelConfiguration,
  redactReceiptError,
  classifyAppModelCredential,
  readAppModelFileCredential,
  type ClaimsIo,
  type LlmPort,
  type PortContext,
  type ProducerPort,
  type ProducerV2Port,
  type RailRuntimeV2,
  type RailSyncDrain,
  type RailSyncResult,
  type RebuildBudget,
  type RetrievalPort,
  type SystemOnePort,
} from "@kizuki/core";
import { chatCompletionsUrl, parseOpenAiCompatibleConfig, parseSystemOneJevConfig, registerLlmPorts, registerSystemOnePorts, endpointHost, modelRef } from "@kizuki/llm";
import type { ReasoningEffort } from "@kizuki/llm";
import { tableExists } from "../../core/src/ledger/schema";
import { canonFilesStamp } from "../../core/src/vault/pages";
import type { listHostConnections } from "./connections";
import { DERIVED_PASS_RECORDS, tryRefreshDerived } from "./derived";
import { serveTomlModeHint } from "./config-custody";
import { embeddingConfigured } from "./retrieval-runtime";
import { tokenResolver } from "./secrets";
import { loadSystemOneBinding } from "./vault-config";

const NONE_LLM_ID = "kizuki.llm.none";
const MODEL_LLM_ID = "kizuki.llm.openai-compatible";
const SYSTEMONE_JEV_ID = "kizuki.systemone.jev";
const MAX_SYNC_ERRORS = 32;
const RETRIEVAL_REFRESH_RECHECK_MS = 30 * 60_000;

interface RetrievalRefreshStamp {
  readonly stamp: string;
  readonly at: number;
}
const retrievalRefreshStamps = new WeakMap<RetrievalPort, RetrievalRefreshStamp>();

function configuredRetrievalBudget(vaultPath: string): Partial<RebuildBudget> {
  let config: Record<string, unknown>;
  try {
    config = loadConfiguredRetrieval(vaultPath).config;
  } catch {
    return {};
  }
  const overrides: {
    max_source_bytes?: number;
    max_records?: number;
    max_filesystem_entries?: number;
  } = {};
  const maxTextBytes = config["max_text_bytes"];
  if (
    typeof maxTextBytes === "number" &&
    Number.isSafeInteger(maxTextBytes) &&
    maxTextBytes > DEFAULT_REBUILD_BUDGET.max_source_bytes
  ) {
    overrides.max_source_bytes = maxTextBytes;
    const scale = Math.ceil(maxTextBytes / DEFAULT_REBUILD_BUDGET.max_source_bytes);
    overrides.max_records = Math.min(
      Number.MAX_SAFE_INTEGER,
      DEFAULT_REBUILD_BUDGET.max_records * scale,
    );
    overrides.max_filesystem_entries = Math.min(
      Number.MAX_SAFE_INTEGER,
      DEFAULT_REBUILD_BUDGET.max_filesystem_entries * scale,
    );
  }
  const maxRecords = config["max_records"];
  if (
    typeof maxRecords === "number" &&
    Number.isSafeInteger(maxRecords) &&
    maxRecords > (overrides.max_records ?? DEFAULT_REBUILD_BUDGET.max_records)
  ) {
    overrides.max_records = maxRecords;
  }
  const maxEntries = config["max_filesystem_entries"];
  if (
    typeof maxEntries === "number" &&
    Number.isSafeInteger(maxEntries) &&
    maxEntries > (overrides.max_filesystem_entries ?? DEFAULT_REBUILD_BUDGET.max_filesystem_entries)
  ) {
    overrides.max_filesystem_entries = maxEntries;
  }
  return overrides;
}

const RETRIEVAL_ROWID_TABLES = [
  "source_event_bindings",
  "event_purges",
  "canon_receipts",
  "native_owner_evidence",
  "claim_v2_semantics",
  "claim_v2_support",
  "semantic_allocations",
  "semantic_bindings",
] as const;

const RETRIEVAL_STATE_TABLES = [
  "claims_epoch",
  "canon_read_generation",
  "canon_holds",
  "canon_write_intents",
  "canon_projection_obligations",
] as const;

function retrievalCorpusStamp(
  db: Database,
  vaultPath: string,
  budget: Partial<RebuildBudget>,
  now: number,
): string | null {
  const files = canonFilesStamp(vaultPath, now);
  if (files === null) return null;
  const dbParts = db.transaction(() => {
    const parts: unknown[] = [
      db.query(
        `SELECT (SELECT count(*) FROM events) AS n,
                (SELECT max(rowid) FROM events) AS head,
                (SELECT count(*) FROM events WHERE deleted = 1) AS del,
                (SELECT count(*) FROM events WHERE sensitivity_hint IN ('public', 'personal', 'private')) AS labeled`,
      ).get(),
      db.query(
        `SELECT (SELECT count(*) FROM claims) AS n,
                (SELECT max(rowid) FROM claims) AS head,
                (SELECT count(*) FROM claims WHERE status = 'live') AS live,
                (SELECT count(*) FROM claims WHERE status = 'live' AND sensitivity IN ('public', 'personal', 'private')) AS labeled`,
      ).get(),
    ];
    for (const table of RETRIEVAL_ROWID_TABLES) {
      parts.push(
        tableExists(db, table)
          ? db.query(`SELECT (SELECT count(*) FROM ${table}) AS n, (SELECT max(rowid) FROM ${table}) AS head`).get()
          : null,
      );
    }
    parts.push(
      tableExists(db, "event_classes")
        ? db.query("SELECT count(*) AS n FROM event_classes").get()
        : null,
    );
    parts.push(
      tableExists(db, "source_grants")
        ? db.query("SELECT source_key, revision, status, policy_digest FROM source_grants ORDER BY source_key").all()
        : null,
    );
    parts.push(
      tableExists(db, "source_grant_receipts")
        ? db.query("SELECT coalesce(max(sequence), 0) AS seq FROM source_grant_receipts").get()
        : null,
    );
    for (const table of RETRIEVAL_STATE_TABLES) {
      parts.push(tableExists(db, table) ? db.query(`SELECT * FROM ${table}`).all() : null);
    }
    return parts;
  }).deferred();
  return JSON.stringify([resolve(vaultPath), budget, files, dbParts]);
}

export class ServeRuntimeError extends Error {
  override readonly name = "ServeRuntimeError";
}

interface LlmSelection {
  readonly id: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly secret_ref: string | null;
}

export type ServeRuntime = RailRuntimeV2;

function runtimeError(message: string): never {
  throw new ServeRuntimeError(`serve model configuration: ${message}`);
}

function parseLlmSelection(llm: unknown): LlmSelection {
  if (llm === undefined || llm === NONE_LLM_ID) {
    return { id: NONE_LLM_ID, config: {}, secret_ref: null };
  }
  if (typeof llm === "string") {
    runtimeError("ports.llm must be kizuki.llm.none or a configured [ports.llm] table");
  }
  if (!isPlainObject(llm)) runtimeError("[ports.llm] must be a table");
  const id = llm["id"];
  if (id === NONE_LLM_ID) return { id: NONE_LLM_ID, config: {}, secret_ref: null };
  if (id !== MODEL_LLM_ID) runtimeError("[ports.llm].id must select kizuki.llm.openai-compatible or kizuki.llm.none");
  const config: Record<string, unknown> = { ...llm };
  delete config["id"];
  const secret = config["secret_ref"];
  return {
    id,
    config,
    secret_ref: typeof secret === "string" ? secret : null,
  };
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
  if (db.query("SELECT 1 FROM connections WHERE disconnected_at IS NULL LIMIT 1").get() === null) {
    return { events_synced: 0, events_stored: 0, events_duplicate: 0, events_self_skipped: 0, errors };
  }
  const { listHostConnections, loadConnector, closeHostConnector } = await import("./connections");
  const connections = listHostConnections(db, store);
  const started = performance.now();
  for (const [index, selected] of connections.entries()) {
    // A connection not reached resumes from its durable cursor next pass.
    if (drain.stopRequested?.() === true || signal?.aborted) { has_more = true; break; }
    // Earlier finishers lend their remaining time to later connections.
    const deadline_ms = Math.max(0, drain.deadline_ms - (performance.now() - started)) / (connections.length - index);
    if (selected.state === null) {
      if (errors.length < MAX_SYNC_ERRORS) errors.push("connection state unavailable");
      continue;
    }
    try {
      const connector = await loadConnector(selected, store, db, env);
      try {
        if (drain.stopRequested?.() === true || signal?.aborted) { has_more = true; break; }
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
        // A refused purged record is stored nowhere and advances the cursor, so
        // the receipt is the only place the owner learns why it never arrived.
        if (result.suppressed !== undefined && errors.length < MAX_SYNC_ERRORS) {
          errors.push(`connector ${selected.connection.connector_id} refused ${result.suppressed} purged source record(s); see: kizuki purge --suppressions`);
        }
        // Why, not only that: the receipt is where an owner looks first.
        if (result.errors.length > 0 && errors.length < MAX_SYNC_ERRORS) {
          errors.push(`connector ${selected.connection.connector_id} sync failed: ${redactReceiptError(result.errors[0])}`);
        }
      } finally { await closeHostConnector(connector); }
    } catch (error) {
      // A held ledger is the whole pass's skip, not this connector's failure.
      if (isLedgerBusy(error)) throw error;
      if (errors.length < MAX_SYNC_ERRORS) {
        errors.push(`connector ${selected.connection.connector_id} sync unavailable: ${redactReceiptError(error)}`);
      }
    }
  }
  return { ...(has_more ? { has_more: true as const } : {}), events_synced, events_stored, events_duplicate, events_self_skipped: 0, errors };
}

interface ServeRuntimeOptions {
  readonly db: Database;
  readonly vaultPath: string;
  readonly store: Parameters<typeof listHostConnections>[1];
  readonly env: Record<string, string | undefined>;
  readonly retrieval?: RetrievalPort;
  readonly err: (line: string) => void;
  /** Strict by default; the daemon can retain its useful local capture floor. */
  readonly configurationErrorMode?: "throw" | "disable-model";
  /** Aborts model requests and stops connector draining after its current committed batch. */
  readonly signal?: AbortSignal;
  /** A foreground caller's pacer, so its sync leaves the ledger free between commits for a running daemon. */
  readonly pace?: () => void;
}

/** What doctor and serve status show about a bindable model. Never the credential. */
export interface ModelBindingSummary {
  readonly model_ref: string;
  readonly reasoning_effort: ReasoningEffort | null;
}

function bindingSummary(selected: LlmSelection): ModelBindingSummary {
  const configured = parseOpenAiCompatibleConfig(selected.config);
  return {
    model_ref: modelRef(selected.id, configured.model, endpointHost(configured.base_url)),
    reasoning_effort: configured.reasoning_effort,
  };
}

/** Validate the held configuration and credential without port/runtime initialization. */
export async function inspectModelBinding(vaultPath: string, env: Record<string, string | undefined>): Promise<ModelBindingSummary | null> {
  const document = readAppModelConfiguration(vaultPath, value => { parseLlmSelection(value); }, { reconcile: false });
  const selected = parseLlmSelection(document.llm);
  if (selected.id === NONE_LLM_ID) return null;
  const summary = bindingSummary(selected);
  if (selected.secret_ref !== null) {
    if (classifyAppModelCredential(vaultPath, selected.secret_ref) === "env") {
      await tokenResolver(selected.secret_ref, env)(selected.secret_ref);
    } else readAppModelFileCredential(vaultPath, document.revision, selected.secret_ref, { reconcile: false });
  }
  // Recheck after the async environment resolver; never report a superseded model.
  if (readAppModelConfiguration(vaultPath, value => { parseLlmSelection(value); }, { reconcile: false }).revision !== document.revision) {
    runtimeError("configuration changed during inspection");
  }
  return summary;
}

/**
 * The configured model named the way its port names it, host included, without
 * resolving any credential. A shell that lacks the daemon's secret still knows
 * the reference the daemon's run receipts carry. Null when no model is
 * configured or the configuration does not parse.
 */
export function configuredModelBinding(vaultPath: string): ModelBindingSummary | null {
  try {
    const selected = parseLlmSelection(readAppModelConfiguration(vaultPath, value => { parseLlmSelection(value); }, { reconcile: false }).llm);
    return selected.id === NONE_LLM_ID ? null : bindingSummary(selected);
  } catch { return null; }
}

async function bindModel(options: ServeRuntimeOptions): Promise<{ llm: LlmPort; producer?: ProducerPort | ProducerV2Port; systemone?: SystemOnePort }> {
  let document: ReturnType<typeof readAppModelConfiguration>;
  try {
    document = readAppModelConfiguration(options.vaultPath, value => { parseLlmSelection(value); });
  } catch {
    const hint = serveTomlModeHint(options.vaultPath);
    if (hint !== null) options.err(hint);
    runtimeError("configuration snapshot unavailable");
  }
  const selected = parseLlmSelection(document.llm);
  let secret: string | null = null;
  if (selected.secret_ref !== null) {
    try {
      secret = classifyAppModelCredential(options.vaultPath, selected.secret_ref) === "env"
        ? await tokenResolver(selected.secret_ref, options.env)(selected.secret_ref)
        : readAppModelFileCredential(options.vaultPath, document.revision, selected.secret_ref);
    } catch {
      runtimeError("configured secret reference cannot be resolved");
    }
  }
  const registry = new PortRegistry();
  registerLlmPorts(registry);
  const boundLlm = (await registry.bindFromConfig<LlmPort>(
    "llm",
    { llm: selected.id },
    portContext(options.vaultPath, "llm", selected.id, selected.config, selected.secret_ref, secret, options.err),
  )).port;
  const { signal } = options;
  const llm: LlmPort = signal === undefined ? boundLlm
    : { ...boundLlm, input_token_overhead: llmInputTokenOverhead(boundLlm), complete: (request) => boundLlm.complete({ ...request, signal: request.signal === undefined ? signal : AbortSignal.any([signal, request.signal]) }) };
  let producer: ProducerPort | ProducerV2Port | undefined;
  let systemone: SystemOnePort | undefined;
  let judge: ReturnType<typeof parseSystemOneJevConfig> | undefined;
  try {
    if (llm.model_ref !== null) {
      const configured = selected.id === MODEL_LLM_ID ? parseOpenAiCompatibleConfig(selected.config) : null;
      // The owner's configured model timeout is the extraction deadline; the
      // producer's own default must not silently cap a slower endpoint.
      const producerConfig = configured === null ? {} : { deadline_ms: configured.timeout_ms };
      const binding = loadSystemOneBinding(options.vaultPath);
      if (binding !== null && binding.id === SYSTEMONE_JEV_ID) {
        const config: Record<string, unknown> = { ...binding.config };
        const secretRef = binding.secret_ref;
        let systemoneSecret: string | null = null;
        if (secretRef !== null) {
          try {
            systemoneSecret = classifyAppModelCredential(options.vaultPath, secretRef) === "env"
              ? await tokenResolver(secretRef, options.env)(secretRef)
              : readAppModelFileCredential(options.vaultPath, document.revision, secretRef);
          } catch {
            runtimeError("configured systemone secret reference cannot be resolved");
          }
        }
        judge = parseSystemOneJevConfig(config);
        registerSystemOnePorts(registry);
        const boundJudge = (await registry.bindFromConfig<SystemOnePort>(
          "systemone",
          { systemone: SYSTEMONE_JEV_ID },
          portContext(options.vaultPath, "systemone", SYSTEMONE_JEV_ID, config, secretRef, systemoneSecret, options.err),
        )).port;
        systemone = signal === undefined ? boundJudge
          : { ...boundJudge, evaluate: (request) => boundJudge.evaluate({ ...request, signal }) };
      }
      // Epoch-zero journals predate typed source support. Keep their declared
      // v1 producer/draft codec end-to-end; the modern, source-bound route is
      // the only route that invokes and persists producer/v2.
      if (sourcePolicyEpoch(options.db) === 0) {
        registerModelProducerPort(() => llm, registry, () => systemone);
        producer = bindEpochZeroProducerPort((await registry.bindFromConfig<ProducerPort>(
          "producer",
          { producer: MODEL_PRODUCER_ID },
          portContext(options.vaultPath, "producer", MODEL_PRODUCER_ID, producerConfig, null, null, options.err),
          PRODUCER_CONTRACT,
        )).port);
      } else {
        registerModelProducerV2Port(() => llm, registry, () => systemone);
        producer = (await registry.bindFromConfig<ProducerV2Port>(
          "producer",
          { producer: MODEL_PRODUCER_V2_ID },
          portContext(options.vaultPath, "producer", MODEL_PRODUCER_V2_ID, producerConfig, null, null, options.err),
          PRODUCER_V2_CONTRACT,
        )).port;
      }
      if (configured !== null) {
        bindSourceModelPort(producer, {
          model_endpoint: chatCompletionsUrl(configured.base_url),
          model: configured.model,
          ...(configured.retention === null ? {} : { retention: configured.retention }),
        });
        bindSourceModelPort(llm, {
          model_endpoint: chatCompletionsUrl(configured.base_url),
          model: configured.model,
          ...(configured.retention === null ? {} : { retention: configured.retention }),
        });
      }
      // The judge is sent the same events and claims, so it is egress: consent must name it too.
      if (judge !== undefined) bindSourceJudgePort(producer, { model_endpoint: `${judge.base_url}/systemone`, model: judge.model });
    }
  } catch (error) {
    // A partially bound producer is still owned here. Cleanup failures must
    // escape, rather than being mistaken for a safe model-disabled runtime.
    try {
      try { await producer?.close(); } finally {
        try { await systemone?.close(); } finally { await llm.close(); }
      }
    } catch { throw new Error("model runtime cleanup failed"); }
    throw error;
  }
  return {
    llm,
    ...(producer === undefined ? {} : { producer }),
    ...(systemone === undefined ? {} : { systemone }),
  };
}

/** Bind one immutable model destination and credential for one rail attempt. */
export async function createServeRuntime(options: ServeRuntimeOptions): Promise<ServeRuntime> {
  let binding: Awaited<ReturnType<typeof bindModel>> | undefined;
  let configurationUnavailable = false;
  try { binding = await bindModel(options); }
  catch (error) {
    if (options.configurationErrorMode !== "disable-model" ||
        !(error instanceof ServeRuntimeError || error instanceof PortError || error instanceof SourceGrantError)) throw error;
    configurationUnavailable = true;
  }
  const claims: ClaimsIo = { db: options.db,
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
        const result = await syncConnections(options.db, options.vaultPath, options.store, options.env, drain, options.pace, options.signal);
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
            const budget = configuredRetrievalBudget(options.vaultPath);
            const now = Date.now();
            const stampBefore = retrievalCorpusStamp(options.db, options.vaultPath, budget, now);
            const prior = retrievalRefreshStamps.get(options.retrieval);
            const unchanged =
              stampBefore !== null &&
              prior !== undefined &&
              prior.stamp === stampBefore &&
              now >= prior.at &&
              now - prior.at < RETRIEVAL_REFRESH_RECHECK_MS;
            if (!unchanged) {
              // Reuse the public bounded, authority-preserving projection. Drain
              // the snapshot array through a one-shot generator so large corpora
              // are released for GC as soon as staging finishes instead of being
              // pinned across the entire embedding phase.
              let snapshot: ReturnType<typeof readRetrievalDocuments> | null = readRetrievalDocuments(
                options.db,
                options.vaultPath,
                budget,
              );
              const stream = (function* () {
                const list = snapshot!;
                snapshot = null;
                for (let i = 0; i < list.length; i += 1) {
                  const doc = list[i]!;
                  list[i] = undefined as unknown as (typeof list)[number];
                  yield doc;
                }
              })();
              await options.retrieval.rebuildFromDocuments(
                stream,
                options.signal === undefined ? {} : { signal: options.signal },
              );
              const completedAt = Date.now();
              if (
                stampBefore !== null &&
                completedAt >= now &&
                retrievalCorpusStamp(options.db, options.vaultPath, budget, completedAt) === stampBefore
              ) {
                retrievalRefreshStamps.set(options.retrieval, { stamp: stampBefore, at: completedAt });
              } else {
                retrievalRefreshStamps.delete(options.retrieval);
              }
            }
          } catch {
            retrievalRefreshStamps.delete(options.retrieval);
            options.signal?.throwIfAborted();
            degraded.push("retrieval refresh unavailable");
          }
        }
        options.signal?.throwIfAborted();
        // Bounded per pass: progress is written after every batch, so an
        // interrupted pass still leaves the next one less to do.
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
