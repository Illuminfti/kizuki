import type { Database } from "bun:sqlite";
import { guardLedgerRead } from "../../../core/src/serving/audit-capability";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  ENGRAM_ANSWER_VERDICTS, EXPERIENCE_OUTCOMES, ExperienceBank, MEMT_MODEL_FAMILIES,
  MEMT_PROTOCOL_VERSION, MEMT_SENSITIVITIES, MEMT_SNAPSHOT_FORMAT, MemTClient,
  MemTCustodyError, SnapshotCustodyRegistry, createMemtEngine, fuseHybridRecall,
  isExperimentDomain, isMemtSensitivity, loadMemtConfig, recallExperiments, recallView, renderEngramBriefing, validateMemTSnapshotFile,
  withinSensitivityCeiling, openReadOnlyRegistry, withReadOnlyBank, searchExperienceRegistry, HARNESS_EXPERIMENT_DOMAIN,
  type AnswerQuestionResult, type ConsolidateReport, type EngramAnswerVerdict,
  type EngramQuestion, type EngramTrace, type ExperienceOutcome, type HybridRecallResult, type MemTCapabilities,
  type MemTIdentity, type MemTModelFamily, type MemtEngine, type MemtSensitivity,
  type MemtSnapshotRecord, type MemtSnapshotTaintState, type System2EvidenceHit,
} from "@kizuki/memt";
import { UsageError, type ParsedArguments as ParsedArgs } from "../args";
import { withReadVault, type ReadVaultContext } from "../context";
import { clean, errorText, jsonEnvelope } from "../output";
import { MEMT_SUBCOMMANDS, type MemtSubcommand } from "../option-schema";
import { emitOk, parseCeiling, parseEnumOption, parseIntRange, runVault } from "./memt-entry";
export { memtCommand } from "./memt-entry";
import type { CliIo } from "./index";

const TAINT_STATES = ["clean", "stale", "purged_invalidated"] as const;
const ENGRAM_VERBS = ["add", "list", "search", "verify", "used", "standing", "trace", "link"] as const;
const CLI_LINK_RELATIONS = ["supports", "contradicts"] as const;
const MAX_USE_IDS = 100;
const MAX_SESSION_KEY_CHARS = 200;
const MAX_LISTED_QUESTIONS = 20;
const ENGRAM_COUNT_CAP = 1000;

export interface DoctorMemtReport {
  mode: "native-gpu" | "local-hybrid";
  gpu_backend: "online" | "offline";
  gpu_configured: boolean;
  endpoint_host: string | null;
  model: string | null;
  protocol: string | null;
  epoch: string | null;
  experiences: number;
  uninternalized: number;
  snapshots: number;
  clean_snapshots: number;
  stale_snapshots: number;
  invalidated_snapshots: number;
  detail: string;
}

function safeEndpointHost(url: string | null): string | null {
  if (url === null) return null;
  try { return new URL(url).host; } catch { return null; }
}

function safeRedactedUrl(url: string | null): string | null {
  if (url === null) return null;
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

interface ProbeOutcome {
  online: boolean;
  identity: MemTIdentity | null;
  capabilities: MemTCapabilities | null;
  error: string | null;
}

async function probeMemtEndpoint(
  url: string,
  apiKey: string | null,
  timeoutMs: number,
  withIdentity = true,
): Promise<ProbeOutcome> {
  const client = new MemTClient({
    baseUrl: url,
    ...(apiKey !== null ? { apiKey } : {}),
    probeTimeoutMs: timeoutMs,
    timeoutMs,
  });
  try {
    const capabilities = await client.getCapabilities({ timeoutMs });
    const identity = withIdentity ? await client.getIdentity({ timeoutMs }) : null;
    return { online: true, identity, capabilities, error: null };
  } catch (error) {
    return { online: false, identity: null, capabilities: null, error: errorText(error) };
  }
}

function readLocalMemtCounts(registryPath: string): {
  experiences: { total: number; uninternalized: number };
  snapshots: { total: number; clean: number; stale: number; purgedInvalidated: number };
  snapshotList: MemtSnapshotRecord[];
} {
  if (!existsSync(registryPath)) {
    return {
      experiences: { total: 0, uninternalized: 0 },
      snapshots: { total: 0, clean: 0, stale: 0, purgedInvalidated: 0 },
      snapshotList: [],
    };
  }
  const { db } = openReadOnlyRegistry(registryPath);
  try {
    const experiences = new ExperienceBank({ db });
    const snapshots = new SnapshotCustodyRegistry({ db });
    return {
      experiences: experiences.countExperiences(),
      snapshots: snapshots.countSnapshots(),
      snapshotList: snapshots.listSnapshots(),
    };
  } finally {
    db.close();
  }
}

export async function inspectMemtForDoctor(
  vaultPath: string,
  env: Record<string, string | undefined>,
): Promise<DoctorMemtReport> {
  const config = loadMemtConfig(vaultPath, env);
  const counts = readLocalMemtCounts(config.registryPath);
  const endpointHost = safeEndpointHost(config.url);
  const gpuConfigured = config.enabled && config.url !== null;
  const probe =
    gpuConfigured && config.url !== null
      ? await probeMemtEndpoint(config.url, config.apiKey, Math.min(config.probeTimeoutMs, 800))
      : { online: false, identity: null, capabilities: null, error: null };

  const mode = probe.online ? "native-gpu" : "local-hybrid";
  const gpuBackend = probe.online ? "online" : "offline";
  const model = probe.identity?.model ?? config.model;
  const detail =
    `memt native layer: mode=${mode} gpu=${gpuBackend}` +
    (model === null ? "" : ` model=${clean(model)}`) +
    (endpointHost === null ? "" : ` endpoint=${clean(endpointHost)}`) +
    ` experiences=${counts.experiences.total} uninternalized=${counts.experiences.uninternalized}` +
    ` snapshots=${counts.snapshots.total}` +
    (counts.snapshots.purgedInvalidated > 0 ? ` invalidated=${counts.snapshots.purgedInvalidated}` : "");

  return {
    mode,
    gpu_backend: gpuBackend,
    gpu_configured: gpuConfigured,
    endpoint_host: endpointHost,
    model,
    protocol: probe.capabilities?.protocol ?? null,
    epoch: probe.capabilities?.epoch ?? null,
    experiences: counts.experiences.total,
    uninternalized: counts.experiences.uninternalized,
    snapshots: counts.snapshots.total,
    clean_snapshots: counts.snapshots.clean,
    stale_snapshots: counts.snapshots.stale,
    invalidated_snapshots: counts.snapshots.purgedInvalidated,
    detail,
  };
}

function parseConfidenceOption(raw: string | undefined, flagName: string): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) throw new UsageError(`invalid ${flagName} (expected 0..1)`);
  return value;
}

const parseCitationsOption = (raw: string | undefined): string[] =>
  raw === undefined ? [] : raw.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);

function parseIdsOption(raw: string): string[] {
  const ids = [...new Set(raw.split(/[,\s]+/).filter(Boolean))];
  if (ids.length === 0 || ids.length > MAX_USE_IDS) {
    throw new UsageError(`invalid --ids (expected 1 to ${MAX_USE_IDS} comma-separated engram ids)`);
  }
  return ids;
}

function parseSessionOption(raw: string): string {
  const key = raw.trim();
  if (key.length === 0 || key.length > MAX_SESSION_KEY_CHARS) {
    throw new UsageError(`invalid --session (expected 1 to ${MAX_SESSION_KEY_CHARS} characters)`);
  }
  return key;
}

function latestEventWatermark(db: Database): string {
  const hasEvents =
    db.query<{ ok: number }, []>("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='events' LIMIT 1").get() !== null;
  if (!hasEvents) return new Date().toISOString();
  return (
    db.query<{ accepted_at: string }, []>("SELECT accepted_at FROM events ORDER BY accepted_at DESC, event_id DESC LIMIT 1").get()?.accepted_at ??
    new Date().toISOString()
  );
}

const mapCoreSensitivity = (raw: unknown): MemtSensitivity => (isMemtSensitivity(raw) ? raw : "private");

async function withEngine<T>(
  vaultPath: string,
  env: Record<string, string | undefined>,
  run: (engine: MemtEngine) => T | Promise<T>,
  readOnly = false,
): Promise<T> {
  const engine = createMemtEngine(vaultPath, { env, readOnly });
  try { return await run(engine); } finally { await engine.close(); }
}

const traceTokens = (trace: EngramTrace): string =>
  `state=${trace.state} strength=${trace.strength.toFixed(2)} stability=${trace.stability.toFixed(2)} accessibility=${trace.accessibility.toFixed(2)} uses=${trace.useCount}`;

function refuse(io: CliIo, asJson: boolean, payload: Record<string, unknown>, message: string): number {
  if (asJson) io.out(jsonEnvelope("memt", "error", payload));
  else io.err(`error: ${clean(message)}`);
  return 1;
}

interface EngramCounts {
  active: number; fading: number; dormant: number; standing: number;
  lessons: number; links: number; open_questions: number; capped: boolean;
}

function readEngramCounts(registryPath: string): EngramCounts {
  const counts: EngramCounts = { active: 0, fading: 0, dormant: 0, standing: 0, lessons: 0, links: 0, open_questions: 0, capped: false };
  if (!existsSync(registryPath)) return counts;
  return withReadOnlyBank(registryPath, (bank) => {
    const engrams = bank.listExperiences({ limit: ENGRAM_COUNT_CAP });
    let linkEnds = 0;
    for (const engram of engrams) {
      const trace = bank.getTrace(engram.id);
      if (trace === null) continue;
      counts[trace.state] += 1;
      if (trace.standing) counts.standing += 1;
      if (trace.isLesson) counts.lessons += 1;
      linkEnds += trace.linkCount;
    }
    counts.links = Math.floor(linkEnds / 2);
    counts.open_questions = bank.openQuestions({ sensitivityCeiling: "private", limit: MAX_LISTED_QUESTIONS }).length;
    counts.capped = engrams.length === ENGRAM_COUNT_CAP || counts.open_questions === MAX_LISTED_QUESTIONS;
    return counts;
  });
}

function runStatus(io: CliIo, rest: string[], asJson: boolean): Promise<number> {
  if (rest.length !== 0) throw new UsageError(MEMT_SUBCOMMANDS.status.usage);
  return runVault(io, async (ctx) => {
    const config = loadMemtConfig(ctx.vaultPath, io.env);
    const counts = readLocalMemtCounts(config.registryPath);
    const engrams = readEngramCounts(config.registryPath);
    const endpoint = safeRedactedUrl(config.url);
    const gpuConfigured = config.enabled && config.url !== null;
    const probe =
      gpuConfigured && config.url !== null
        ? await probeMemtEndpoint(config.url, config.apiKey, config.probeTimeoutMs)
        : { online: false, identity: null, capabilities: null, error: null };

    const mode = probe.online ? "native-gpu" : "local-hybrid";
    const gpuBackend = probe.online ? "online" : "offline";
    const payload = {
      subcommand: "status" as const,
      mode,
      gpu_backend: gpuBackend,
      gpu_configured: gpuConfigured,
      enabled: config.enabled,
      endpoint,
      api_key_configured: config.apiKey !== null,
      configured_model: config.model,
      default_partition: config.defaultPartition,
      identity: probe.identity,
      capabilities: probe.capabilities,
      last_probe_error: probe.error,
      experiences: counts.experiences,
      snapshots: { ...counts.snapshots, partitions: counts.snapshotList },
      engrams,
    };

    return emitOk(io, asJson, payload, () => {
      io.out(`mode=${mode} gpu_backend=${gpuBackend} configured=${gpuConfigured ? "yes" : "no"}`);
      io.out(`endpoint=${endpoint ?? "none"}`);
      if (probe.identity !== null) {
        io.out(`identity model=${clean(probe.identity.model)} checkpoint=${clean(probe.identity.checkpoint_id)} sha256=${clean(probe.identity.config_sha256)}`);
      }
      if (probe.capabilities !== null) {
        io.out(
          `capabilities protocol=${clean(probe.capabilities.protocol)} format=${clean(probe.capabilities.snapshot_format)} epoch=${clean(probe.capabilities.epoch)} chunk_tokens=${probe.capabilities.chunk_tokens} max_commit_tokens=${probe.capabilities.max_commit_tokens}`,
        );
      }
      if (probe.error !== null) io.out(`probe_note=${clean(probe.error)}`);
      io.out(`experiences total=${counts.experiences.total} uninternalized=${counts.experiences.uninternalized}`);
      io.out(
        `engrams active=${engrams.active} fading=${engrams.fading} dormant=${engrams.dormant} standing=${engrams.standing} lessons=${engrams.lessons} links=${engrams.links} open_questions=${engrams.open_questions}${engrams.capped ? " capped=yes" : ""}`,
      );
      io.out(`snapshots total=${counts.snapshots.total} clean=${counts.snapshots.clean} stale=${counts.snapshots.stale} purged_invalidated=${counts.snapshots.purgedInvalidated}`);
      for (const snap of counts.snapshotList) {
        io.out(`partition ${clean(snap.partition_key)} ceiling=${snap.sensitivity_ceiling} taint=${snap.taint_state} snapshot=${clean(snap.snapshot_name)} watermark=${clean(snap.event_watermark)}`);
      }
    });
  });
}

function readDomain(parsed: ParsedArgs): string | undefined {
  const domain = parsed.options.get("--domain");
  if (domain !== undefined && isExperimentDomain(domain) && domain !== HARNESS_EXPERIMENT_DOMAIN) {
    throw new UsageError("use --domain harness-sim for experiments");
  }
  return domain;
}

async function memoryAuthorizerFactory(ctx: ReadVaultContext, writingSnapshot = false) {
  const [{ createEngramEvidenceAuthorizer }, { OWNER }] = await Promise.all([
    import("@kizuki/core/internal"), import("@kizuki/core"),
  ]);
  return () => {
    const base = { db: ctx.db, vaultPath: ctx.vaultPath, principal: OWNER };
    const recall = createEngramEvidenceAuthorizer({ ...base, sourcePurpose: "recall" });
    if (!writingSnapshot) return recall;
    const derive = createEngramEvidenceAuthorizer({ ...base, sourcePurpose: "derive" });
    return (candidate: Parameters<typeof recall>[0]) => recall(candidate) && derive(candidate);
  };
}

/** Observe the selected store and ledger until the projection is ready
 * for output. The registry reader checks its own file and SQLite commit. */
function beginMemoryRead(ctx: ReadVaultContext, io: CliIo) {
  const checkLedger = guardLedgerRead(ctx.db);
  const config = loadMemtConfig(ctx.vaultPath, io.env);
  return {
    config,
    finish() {
      ctx.assertCurrent();
      if (loadMemtConfig(ctx.vaultPath, io.env).registryPath !== config.registryPath) {
        throw new Error("memory registry changed");
      }
      checkLedger();
    },
  };
}

async function memoryAuthorizer(ctx: ReadVaultContext) {
  return (await memoryAuthorizerFactory(ctx))();
}

async function runRecall(io: CliIo, parsed: ParsedArgs, rest: string[], asJson: boolean): Promise<number> {
  if (rest.length !== 1 || !rest[0]?.trim()) throw new UsageError(MEMT_SUBCOMMANDS.recall.usage);
  const query = rest[0];
  const domain = readDomain(parsed);
  const scopeKey = parsed.options.get("--scope-key");
  const partitionKey = parsed.options.get("--partition");
  const ceiling = parseCeiling(parsed);
  const limit = parseIntRange(parsed.options.get("--limit"), 10, 1, 50, "--limit");
  const includeSynthesis = !parsed.flags.has("--no-synthesis");
  const [{ liveReadDaemon }, { OWNER, serveSearch }, { observeRecallSearch }] =
    await Promise.all([import("./daemon-read"), import("@kizuki/core"), import("@kizuki/core/internal")]);
  const daemon = liveReadDaemon(io);

  return withReadVault(
    daemon === undefined ? io : { ...io, vaultOverride: daemon.vaultPath },
    async (ctx) => {
      const search = observeRecallSearch({
        db: ctx.db, vaultPath: ctx.vaultPath, principal: OWNER,
        ...(ctx.retrieval !== undefined ? { retrieval: ctx.retrieval } : {}),
        ...(ctx.retrievalUnavailable ? { retrievalUnavailable: ctx.retrievalUnavailable } : {}),
      });
      const system2Hits: System2EvidenceHit[] = [];
      let checkPages = (): void => {};
      const searchDegraded: string[] = [];
      try {
        const request = { query, scope: "all" as const, limit };
        const envelope =
          daemon === undefined
            ? await serveSearch(search.context, request)
            : await daemon.search(request);
        checkPages = () => search.check(envelope.canon.length, daemon ? envelope.canon : undefined);
        for (const [index, chunk] of envelope.canon.entries()) {
          const sens = mapCoreSensitivity(chunk.sensitivity);
          if (!withinSensitivityCeiling(sens, ceiling)) continue;
          system2Hits.push({
            id: `page:${chunk.page_id}`, kind: "page", title: chunk.title, text: chunk.excerpt,
            score: 1 / (index + 1), sensitivity: sens, taint: chunk.taint,
            authority: chunk.authority ?? "model_inference", citations: [`page:${chunk.path}`, ...chunk.sources],
          });
        }
        for (const [index, chunk] of envelope.quoted.entries()) {
          const sens = mapCoreSensitivity(chunk.sensitivity);
          if (!withinSensitivityCeiling(sens, ceiling)) continue;
          system2Hits.push({
            id: `event:${chunk.event_id}`, kind: "event", title: `${chunk.connector_id} ${chunk.kind}`,
            text: chunk.text, score: 1 / (index + 1), sensitivity: sens, taint: "quoted",
            authority: "connector_evidence", citations: [`event:${chunk.event_id}`],
          });
        }
        searchDegraded.push(...(envelope.data?.degraded ?? []));
      } catch (error) {
        if (daemon !== undefined) throw error;
        searchDegraded.push("system2-search-unavailable");
      }

      ctx.assertCurrent();
      const { config, finish } = beginMemoryRead(ctx, io);
      const experimental = domain === HARNESS_EXPERIMENT_DOMAIN;
      if (!experimental && !existsSync(config.registryPath)) {
        const fused = fuseHybridRecall({
          system2Hits, experienceHits: [], sensitivityCeiling: ceiling,
          mode: "local-hybrid", degraded: searchDegraded, limit, rrfK: config.rrfK,
        });
        checkPages();
        finish();
        return emitOk(
          io, asJson, { subcommand: "recall", query, ceiling, ...fused },
          () => {
            io.out(`mode=${fused.mode} hits=${fused.items.length} system2=${fused.system2Count} experiences=${fused.experienceCount}`);
            for (const item of fused.items) {
              io.out(`${item.source}:${item.kind} [${item.trustTag}] (${item.sensitivity}) ${clean(item.text)}`);
            }
          },
          fused.degraded.length === 0 ? "ok" : "degraded",
          fused.degraded,
        );
      }

      const render = (recalled: HybridRecallResult, traceOf: (id: string) => EngramTrace | null) => {
        checkPages();
        const allDegraded = [...new Set([...searchDegraded, ...recalled.degraded])];
        const traced = recalled.items.map((item) => ({
          item,
          trace: item.experience === undefined ? null : traceOf(item.experience.id),
        }));
        finish();
        return emitOk(
          io, asJson,
          {
            subcommand: "recall" as const, query, ceiling, ...recalled,
            items: traced.map(({ item, trace }) => (trace === null ? item : { ...item, trace })),
            degraded: allDegraded,
          },
          () => {
            io.out(`mode=${recalled.mode} hits=${recalled.items.length} system2=${recalled.system2Count} experiences=${recalled.experienceCount}`);
            if (recalled.synthesis !== null) {
              io.out(`synthesis (${recalled.synthesis.source}, ${recalled.synthesis.trustTag}): ${clean(recalled.synthesis.text)}`);
            }
            for (const { item, trace } of traced) {
              io.out(
                `${item.source}:${item.kind} [${item.trustTag}] (${item.sensitivity}) ${clean(item.text)} citations=${item.citations.map(clean).join(",")}` +
                  (trace === null ? "" : ` ${traceTokens(trace)}`) +
                  (item.via === "link" ? ` via=link lit_by=${(item.litBy ?? []).map(clean).join(",")}` : ""),
              );
            }
          },
          allDegraded.length === 0 ? "ok" : "degraded",
          allDegraded,
        );
      };
      const input = {
        query, sensitivityCeiling: ceiling, system2Hits, limit,
        ...(scopeKey !== undefined ? { scopeKey } : {}),
      };
      if (experimental) {
        const { result, traces } = recallExperiments(config.registryPath, {
          ...input, rrfK: config.rrfK, allow: await memoryAuthorizer(ctx),
        });
        return render(result, id => traces.get(id) ?? null);
      }
      return withEngine(ctx.vaultPath, io.env, async (engine) => {
        // A read withholds unavailable evidence. Physical purges belong to maintenance.
        const revision = engine.registryRevision();
        const refreshEvidence = await memoryAuthorizerFactory(ctx);
        const recalled = await engine.recall({
          ...input, includeSynthesis, allowEvidence: refreshEvidence(), refreshEvidence,
          ...(domain !== undefined ? { domain } : {}),
          ...(partitionKey !== undefined ? { partitionKey } : {}),
        });
        const finalAllow = refreshEvidence();
        const traces = new Map(recalled.items.flatMap(({ experience }) => experience
          ? [[experience.id, engine.experiences.getTrace(experience.id, undefined, finalAllow)] as const] : []));
        engine.assertRecallCurrent(recalled, refreshEvidence());
        if (engine.registryRevision() !== revision) throw new Error("memory changed during recall. Retry the request");
        return render(recalled, id => traces.get(id) ?? null);
      }, true);
    },
    { audit: daemon === undefined, retrieval: daemon === undefined ? "optional" : "none" },
  );
}

function runEngram(io: CliIo, parsed: ParsedArgs, rest: string[], asJson: boolean): Promise<number> {
  const [action, ...expArgs] = rest;
  if (action === undefined || !(ENGRAM_VERBS as readonly string[]).includes(action)) {
    throw new UsageError(MEMT_SUBCOMMANDS.engram.usage);
  }
  const ceiling = parseCeiling(parsed);

  const visibility = { sensitivityCeiling: ceiling,
    domain: parsed.options.get("--domain") ?? null, scopeKey: parsed.options.get("--scope-key") ?? null };

  if (action === "add") {
    if (expArgs.length !== 0) {
      throw new UsageError(
        "memt engram add --domain D --condition C --recommendation R [--scope-key S] [--verification V|--verification-stdin] [--sensitivity L] [--outcome O] [--confidence N] [--citation REF] [--json]",
      );
    }
    const domain = parsed.options.get("--domain");
    const condition = parsed.options.get("--condition");
    const recommendation = parsed.options.get("--recommendation");
    if (domain === undefined || condition === undefined || recommendation === undefined) {
      throw new UsageError("memt engram add requires --domain, --condition, and --recommendation");
    }
    const scopeKey = parsed.options.get("--scope-key") ?? "general";
    const verification = parsed.options.get("--verification");
    const sensitivity = parseEnumOption(parsed.options.get("--sensitivity"), MEMT_SENSITIVITIES, "--sensitivity", "work");
    const outcome = parseEnumOption(parsed.options.get("--outcome"), EXPERIENCE_OUTCOMES, "--outcome", "observed");
    const confidence = parseConfidenceOption(parsed.options.get("--confidence"), "--confidence");
    const citations = parseCitationsOption(parsed.options.get("--citation"));

    return runVault(io, (ctx) =>
      withEngine(ctx.vaultPath, io.env, async (engine) => {
        const recorded = engine.experiences.recordExperience({
          allowEvidence:await memoryAuthorizer(ctx),
          domain, scope_key: scopeKey, sensitivity, condition, recommendation,
          ...(verification !== undefined ? { verification } : {}),
          outcome,
          ...(confidence !== undefined ? { confidence } : {}),
          citations,
        });
        return emitOk(
          io, asJson,
          { subcommand: "experience.add" as const, deduplicated: recorded.deduplicated, merged_into_id: recorded.mergedIntoId ?? null, experience: recorded.experience },
          () => io.out(`engram id=${recorded.experience.id} domain=${clean(recorded.experience.domain)}/${clean(recorded.experience.scope_key)} outcome=${recorded.experience.outcome} deduplicated=${recorded.deduplicated ? "yes" : "no"}`),
        );
      }),
    );
  }

  if (action === "list") {
    if (expArgs.length !== 0) throw new UsageError("memt engram list [--domain D] [--ceiling L] [--limit N] [--uninternalized] [--json]");
    const domain = parsed.options.get("--domain");
    const limit = parseIntRange(parsed.options.get("--limit"), 50, 1, 200, "--limit");
    const onlyUninternalized = parsed.flags.has("--uninternalized");
    return runVault(io, async (ctx) => {
      const { config: { registryPath: reg }, finish } = beginMemoryRead(ctx, io);
      const allowEvidence = await memoryAuthorizer(ctx);
      const listed = !existsSync(reg)
        ? []
        : withReadOnlyBank(reg, (bank) => {
            const filter = { allowEvidence, ...(domain !== undefined ? { domain } : {}), sensitivityCeiling: ceiling, limit };
            const list = onlyUninternalized ? bank.getUninternalizedExperiences(filter) : bank.listExperiences(filter);
            return list.map((exp) => ({ ...exp, trace: bank.getTrace(exp.id, undefined, allowEvidence) }));
          });
      finish();
      return emitOk(io, asJson, { subcommand: "experience.list", experiences: listed, total: listed.length }, () => {
        if (listed.length === 0) { io.out("0 engrams"); return; }
        for (const exp of listed) {
          io.out(
            `engram ${exp.id} ${clean(exp.domain)}/${clean(exp.scope_key)} outcome=${exp.outcome} conf=${exp.confidence.toFixed(2)} sensitivity=${exp.sensitivity} internalized=${exp.internalized_in_snapshot ?? "no"}` +
              (exp.trace === null ? "" : ` ${traceTokens(exp.trace)}`),
          );
        }
      });
    });
  }

  if (action === "search") {
    if (expArgs.length !== 1 || expArgs[0] === undefined) {
      throw new UsageError("memt engram search <query> [--domain D] [--scope-key S] [--ceiling L] [--limit N] [--json]");
    }
    const query = expArgs[0];
    const domain = readDomain(parsed);
    const scopeKey = parsed.options.get("--scope-key");
    const limit = parseIntRange(parsed.options.get("--limit"), 10, 1, 100, "--limit");
    return runVault(io, async (ctx) => {
      const { config: { registryPath: reg }, finish } = beginMemoryRead(ctx, io);
      const hits = searchExperienceRegistry(reg, {
        query, sensitivityCeiling: ceiling, limit,
        ...(domain !== undefined ? { domain } : {}),
        ...(scopeKey !== undefined ? { scopeKey } : {}),
      }, await memoryAuthorizer(ctx));
      finish();
      return emitOk(io, asJson, { subcommand: "experience.search", query, hits }, () => {
        if (hits.length === 0) { io.out("0 hits"); return; }
        for (const hit of hits) {
          io.out(`hit ${hit.experience.id} score=${hit.score.toFixed(4)} ${clean(hit.experience.domain)}/${clean(hit.experience.scope_key)} (${hit.experience.outcome}) ${clean(hit.experience.recommendation)}`);
        }
      });
    });
  }

  if (action === "verify") {
    if (expArgs.length !== 1 || expArgs[0] === undefined) {
      throw new UsageError("memt engram verify <id> [--domain D --scope-key S] [--verification V|--verification-stdin] [--confidence N] [--citation REF] [--outcome O] [--json]");
    }
    const expId = expArgs[0];
    const verification = parsed.options.get("--verification");
    const confidence = parseConfidenceOption(parsed.options.get("--confidence"), "--confidence");
    const addCitations = parseCitationsOption(parsed.options.get("--citation"));
    const outcome = parseEnumOption(parsed.options.get("--outcome"), EXPERIENCE_OUTCOMES, "--outcome", "verified");
    return runVault(io, async (ctx) => {
      const notFoundErr = () => refuse(io, asJson, { subcommand: "experience.verify", id: expId, error: "not_found" }, `engram not found: ${expId}`);
      if (!existsSync(loadMemtConfig(ctx.vaultPath, io.env).registryPath)) return notFoundErr();
      // Owner withdrawal is still available for an inaccessible note. It
      // grants only an acknowledgement of the requested action.
      const withdrawing = outcome === "superseded" && !addCitations.length &&
        verification === undefined && confidence === undefined;
      const allowEvidence = await memoryAuthorizer(ctx);
      const checked = { ...visibility, allowEvidence };
      return withEngine(ctx.vaultPath, io.env, (engine) => {
        const markOpts = {
          visibility:checked,
          ...(verification !== undefined ? { verification } : {}),
          ...(confidence !== undefined ? { confidence } : {}),
          ...(addCitations.length > 0 ? { addCitations } : {}),
        };
        const updated = outcome === "verified"
            ? engine.experiences.markVerified(expId, markOpts)
            : engine.experiences.recordOutcome(expId, outcome, markOpts);
        if (updated === null) {
          // A normal update checks the original citations and any private
          // support in the writer snapshot. Only the owner can still retire
          // a held record. Never use that write as authority to disclose it.
          if (!withdrawing || !engine.experiences.recordOutcome(expId, outcome, { visibility })) return notFoundErr();
          return emitOk(io, asJson,
            { subcommand: "experience.verify", experience: { id: expId, outcome } },
            () => io.out(`verified id=${expId} outcome=${outcome}`));
        }
        return emitOk(
          io, asJson, { subcommand: "experience.verify", experience: recallView(updated) },
          () => io.out(`verified id=${updated.id} outcome=${updated.outcome} confidence=${updated.confidence.toFixed(2)} use_count=${updated.use_count}`),
        );
      });
    });
  }

  if (action === "used") {
    const rawIds = parsed.options.get("--ids");
    const rawSession = parsed.options.get("--session");
    if (expArgs.length !== 0 || rawIds === undefined || rawSession === undefined) {
      throw new UsageError("memt engram used --ids ID[,ID...] --session KEY [--domain D --scope-key S] [--ceiling L] [--json]");
    }
    const ids = parseIdsOption(rawIds);
    const sessionKey = parseSessionOption(rawSession);
    return runVault(io, async (ctx) => {
      const notFoundErr = () => refuse(io, asJson, { subcommand: "engram.used", ids, error: "not_found" }, "no engram matches --ids");
      if (!existsSync(loadMemtConfig(ctx.vaultPath, io.env).registryPath)) return notFoundErr();
      const allowEvidence = await memoryAuthorizer(ctx);
      return withEngine(ctx.vaultPath, io.env, (engine) => {
        const used = engine.experiences.recordUse({ ids, sessionKey, ...visibility, allowEvidence });
        if (used.unknown.length === ids.length) return notFoundErr();
        return emitOk(
          io, asJson,
          { subcommand: "engram.used" as const, reinforced: used.reinforced, already_this_session: used.alreadyThisSession, unknown: used.unknown, links_formed: used.linksFormed },
          () => {
            io.out(`used reinforced=${used.reinforced.length} already_this_session=${used.alreadyThisSession.length} unknown=${used.unknown.length} links_formed=${used.linksFormed}`);
            for (const id of used.unknown) io.out(`unknown engram ${clean(id)}`);
          },
        );
      });
    });
  }

  if (action === "standing") {
    const id = parsed.options.get("--id");
    const on = parsed.flags.has("--on");
    if (expArgs.length !== 0 || id === undefined || on === parsed.flags.has("--off")) {
      throw new UsageError("memt engram standing --id ID (--on|--off) [--ceiling L] [--json]");
    }
    return runVault(io, async (ctx) => {
      const notFoundErr = () => refuse(io, asJson, { subcommand: "engram.standing", id, error: "not_found" }, `engram not found: ${id}`);
      if (!existsSync(loadMemtConfig(ctx.vaultPath, io.env).registryPath)) return notFoundErr();
      const allowEvidence = await memoryAuthorizer(ctx);
      return withEngine(ctx.vaultPath, io.env, (engine) => {
        const trace = engine.experiences.setStanding(id, on, new Date(), {...visibility,allowEvidence});
        if (trace === null) return notFoundErr();
        return emitOk(
          io, asJson, { subcommand: "engram.standing", id, standing: on, trace },
          () => io.out(`engram ${clean(id)} standing=${on ? "on" : "off"} ${traceTokens(trace)}`),
        );
      });
    });
  }

  if (action === "trace") {
    const id = parsed.options.get("--id");
    if (expArgs.length !== 0 || id === undefined) throw new UsageError("memt engram trace --id ID [--ceiling L] [--json]");
    return runVault(io, async (ctx) => {
      const { config: { registryPath: reg }, finish } = beginMemoryRead(ctx, io);
      const allowEvidence = await memoryAuthorizer(ctx);
      const found = !existsSync(reg)
        ? null
        : withReadOnlyBank(reg, bank => bank.traceWithLinks(id, 20, {...visibility,allowEvidence}));
      finish();
      if (found === null) return refuse(io, asJson, { subcommand: "engram.trace", id, error: "not_found" }, `engram not found: ${id}`);
      return emitOk(io, asJson, { subcommand: "engram.trace", id, ...found }, () => {
        const { trace, links } = found;
        io.out(`engram ${clean(id)} ${traceTokens(trace)} last_used=${trace.lastUsedAt ?? "never"} standing=${trace.standing ? "yes" : "no"} lesson=${trace.isLesson ? "yes" : "no"} links=${trace.linkCount}`);
        for (const link of links) {
          io.out(`link ${link.relation} ${clean(link.sourceId)} -> ${clean(link.targetId)} weight=${link.weight.toFixed(2)} formed_by=${clean(link.formedBy)}`);
        }
      });
    });
  }

  const from = parsed.options.get("--from");
  const to = parsed.options.get("--to");
  const rawRelation = parsed.options.get("--relation");
  if (expArgs.length !== 0 || from === undefined || to === undefined || rawRelation === undefined) {
    throw new UsageError("memt engram link --from ID --to ID --relation supports|contradicts [--ceiling L] [--json]");
  }
  const linkRelation = parseEnumOption(rawRelation, CLI_LINK_RELATIONS, "--relation", "supports");
  if (from === to) throw new UsageError("--from and --to must name two different engrams");

  return runVault(io, async (ctx) => {
    const notFoundErr = () => refuse(io, asJson, { subcommand: "engram.link", from, to, error: "not_found" }, "engram not found: --from or --to");
    if (!existsSync(loadMemtConfig(ctx.vaultPath, io.env).registryPath)) return notFoundErr();
    const allowEvidence = await memoryAuthorizer(ctx);
    return withEngine(ctx.vaultPath, io.env, (engine) => {
      const linked = engine.experiences.addLink({ sourceId: from, targetId: to, relation: linkRelation, formedBy: "cli", visibility:{...visibility,allowEvidence} });
      if (linked === null) return notFoundErr();
      return emitOk(
        io, asJson, { subcommand: "engram.link", created: linked.created, link: linked.link },
        () => io.out(`link ${linked.link.relation} ${clean(from)} -> ${clean(to)} weight=${linked.link.weight.toFixed(2)} created=${linked.created ? "yes" : "no"}`),
      );
    });
  });
}

function runQuestions(io: CliIo, parsed: ParsedArgs, rest: string[], asJson: boolean): Promise<number> {
  if (rest.length !== 0) throw new UsageError(MEMT_SUBCOMMANDS.questions.usage);
  const scopeKey = parsed.options.get("--scope-key");
  const domain = parsed.options.get("--domain");
  const ceiling = parseCeiling(parsed);
  const limit = parseIntRange(parsed.options.get("--limit"), 5, 1, MAX_LISTED_QUESTIONS, "--limit");

  return runVault(io, async (ctx) => {
    let listed: EngramQuestion[] = [];
    let shown: EngramQuestion | null = null;
    if (existsSync(loadMemtConfig(ctx.vaultPath, io.env).registryPath)) {
      const allowEvidence = await memoryAuthorizer(ctx);
      await withEngine(ctx.vaultPath, io.env, (engine) => {
        listed = engine.openQuestions({
          sensitivityCeiling: ceiling, allowEvidence,
          ...(scopeKey !== undefined ? { scopeKey } : {}),
          ...(domain !== undefined ? { domain } : {}),
          limit,
        });
        const first = listed[0];
        shown = first === undefined ? null : engine.surfaceQuestion({ questionId: first.id, sensitivityCeiling: ceiling, allowEvidence });
      });
    }
    const open = listed.map((q) => ({
      id: q.id, kind: q.kind, experience_id: q.experienceId, asked_at: q.askedAt,
      surfaced_count: q.id === shown?.id ? shown.surfacedCount : q.surfacedCount,
    }));
    return emitOk(io, asJson, { subcommand: "questions", open, shown }, () => {
      if (open.length === 0) io.out("0 open questions");
      for (const q of open) io.out(`question ${clean(q.id)} kind=${q.kind} engram=${clean(q.experience_id)} surfaced=${q.surfaced_count}`);
      if (shown !== null) {
        io.out(`shown ${clean(shown.id)}: ${shown.prompt}`);
        io.out(`engram says: when ${JSON.stringify(clean(shown.condition))}, do ${JSON.stringify(clean(shown.recommendation))}`);
      }
    });
  });
}

function runAnswer(io: CliIo, parsed: ParsedArgs, rest: string[], asJson: boolean): Promise<number> {
  const questionId = parsed.options.get("--question");
  const text = parsed.options.get("--text");
  const rawVerdict = parsed.options.get("--verdict");
  const replacementRecommendation = parsed.options.get("--replacement-recommendation");
  const rawSession = parsed.options.get("--session");
  if (rest.length !== 0 || questionId === undefined || rawSession === undefined || (text === undefined) === (rawVerdict === undefined)) {
    throw new UsageError(MEMT_SUBCOMMANDS.answer.usage);
  }
  const verdict: EngramAnswerVerdict | undefined =
    rawVerdict === undefined ? undefined : parseEnumOption(rawVerdict, ENGRAM_ANSWER_VERDICTS, "--verdict", "still_true");
  if ((verdict === "changed") !== (replacementRecommendation !== undefined)) {
    throw new UsageError("--replacement-recommendation goes with --verdict changed, and only with it");
  }
  const sessionKey = parseSessionOption(rawSession);
  const ceiling = parseCeiling(parsed);

  return runVault(io, async (ctx) => {
    const notFoundErr = () => refuse(io, asJson, { subcommand: "answer", question: questionId, error: "not_found" }, `question not found: ${questionId}`);
    if (!existsSync(loadMemtConfig(ctx.vaultPath, io.env).registryPath)) return notFoundErr();
    const allowEvidence = await memoryAuthorizer(ctx);
    return withEngine(ctx.vaultPath, io.env, (engine) => {
      let answered: AnswerQuestionResult;
      try {
        answered = engine.answerQuestion({
          questionId, allowEvidence,
          ...(text !== undefined ? { answer: text } : {}),
          ...(verdict !== undefined ? { verdict } : {}),
          ...(replacementRecommendation !== undefined ? { replacement: { recommendation: replacementRecommendation } } : {}),
          sessionKey,
          sensitivityCeiling: ceiling,
        });
      } catch (error) {
        const message = errorText(error);
        if (message === "unknown engram question") return notFoundErr();
        return refuse(io, asJson, { subcommand: "answer", question: questionId, error: "rejected", message }, message);
      }
      const payload = {
        subcommand: "answer" as const,
        question: answered.question,
        lesson: answered.lesson ?? null,
        replacement: answered.replacement ?? null,
        superseded_id: answered.supersededId ?? null,
      };
      return emitOk(io, asJson, payload, () =>
        io.out(
          `answered ${clean(answered.question.id)} status=${answered.question.status} verdict=${answered.question.verdict ?? "none"}` +
            (answered.lesson === undefined ? "" : ` lesson=${answered.lesson.id}`) +
            (answered.replacement === undefined ? "" : ` replacement=${answered.replacement.id}`) +
            (answered.supersededId === undefined ? "" : ` superseded=${clean(answered.supersededId)}`),
        ),
      );
    });
  });
}

function runDream(io: CliIo, parsed: ParsedArgs, rest: string[], asJson: boolean): Promise<number> {
  if (rest.length !== 0) throw new UsageError(MEMT_SUBCOMMANDS.dream.usage);
  const ceiling = parseCeiling(parsed);
  return runVault(io, async (ctx) => {
    const { listPurgedEventIds } = await import("@kizuki/core/internal");
    const report: ConsolidateReport = existsSync(loadMemtConfig(ctx.vaultPath, io.env).registryPath)
      ? await withEngine(ctx.vaultPath, io.env, (engine) =>
          engine.consolidate({ purgedSourceRefs: listPurgedEventIds(ctx.db), sensitivityCeiling: ceiling }),
        )
      : { examined: 0, linksFormed: 0, questionsQueued: 0, questionsRetired: 0, purged: 0 };
    const payload = {
      subcommand: "dream" as const,
      examined: report.examined,
      links_formed: report.linksFormed,
      questions_queued: report.questionsQueued,
      questions_retired: report.questionsRetired,
      purged: report.purged,
    };
    return emitOk(io, asJson, payload, () =>
      io.out(`dream examined=${payload.examined} links_formed=${payload.links_formed} questions_queued=${payload.questions_queued} questions_retired=${payload.questions_retired} purged=${payload.purged}`),
    );
  });
}

async function runBrief(io: CliIo, parsed: ParsedArgs, rest: string[], asJson: boolean): Promise<number> {
  if (rest.length !== 0) throw new UsageError(MEMT_SUBCOMMANDS.brief.usage);
  const scopeKey = parsed.options.get("--scope-key");
  const domain = parsed.options.get("--domain");
  const ceiling = parseCeiling(parsed);
  const [{ BRIEFING_DEFAULT_CHARS }, { createEngramEvidenceAuthorizer }, { OWNER }] = await Promise.all([
    import("../memt-briefing"), import("@kizuki/core/internal"), import("@kizuki/core"),
  ]);
  const maxChars = parseIntRange(parsed.options.get("--max-chars"), BRIEFING_DEFAULT_CHARS, 200, 20_000, "--max-chars");

  return runVault(io, async (ctx) => {
    const { config: { registryPath: reg }, finish } = beginMemoryRead(ctx, io);
    const allow = createEngramEvidenceAuthorizer(
      { db: ctx.db, vaultPath: ctx.vaultPath, principal: OWNER, sourcePurpose: "session" },
      OWNER,
    );
    const briefing = existsSync(reg)
      ? withReadOnlyBank(reg, (bank) =>
          bank.briefing({
            sensitivityCeiling: ceiling,
            ...(scopeKey !== undefined ? { scopeKey } : {}),
            ...(domain !== undefined ? { domain } : {}),
            maxChars,
            allowEvidence: allow,
          }),
        )
      : renderEngramBriefing({ standing: [], recent: [], lessons: [], question: null }, maxChars);
    finish();
    return emitOk(io, asJson, { subcommand: "brief", ...briefing }, () =>
      io.out(briefing.text.length === 0 ? "0 engrams" : briefing.text),
    );
  });
}

function runSync(io: CliIo, parsed: ParsedArgs, rest: string[], asJson: boolean): Promise<number> {
  if (rest.length !== 0) throw new UsageError(MEMT_SUBCOMMANDS.sync.usage);
  const dryRun = parsed.flags.has("--dry-run");
  const domainFilter = parsed.options.get("--domain");
  const explicitPartition = parsed.options.get("--partition");
  const ceiling = parseCeiling(parsed);
  const minConfidence = parseConfidenceOption(parsed.options.get("--min-confidence"), "--min-confidence");
  const includeCanonSummaries = parsed.flags.has("--include-canon-summaries");

  return runVault(io, async (ctx) => {
    const config = loadMemtConfig(ctx.vaultPath, io.env);
    const purgedIds = (await import("@kizuki/core/internal")).listPurgedEventIds(ctx.db);
    const canon = includeCanonSummaries
      ? (await import("@kizuki/core/internal")).collectCanonSummaries({
          db: ctx.db, vaultPath: ctx.vaultPath, principal: (await import("@kizuki/core")).OWNER,
        }, ceiling === "work" ? "public" : ceiling)
      : { summaries: [], sourceIds: [] };

    const emitDryRun = (
      mode: string,
      gpuBackend: string,
      pendingCount: number,
      plannedPartitions: ReadonlyArray<{ domain: string; partition_key: string; pending_experiences: number }>,
    ): number =>
      emitOk(
        io, asJson,
        {
          subcommand: "sync" as const, dry_run: true, mode, gpu_backend: gpuBackend,
          pending_experiences: pendingCount, canon_summaries: canon.summaries.length,
          planned_partitions: plannedPartitions, purged_source_candidates: purgedIds.length,
        },
        () => io.out(`Dry run: mode=${mode} gpu_backend=${gpuBackend} pending_experiences=${pendingCount} partitions=${plannedPartitions.length}`),
      );

    if (dryRun && !existsSync(config.registryPath)) {
      const online =
        config.enabled && config.url !== null
          ? (await probeMemtEndpoint(config.url, config.apiKey, config.probeTimeoutMs, false)).online
          : false;
      const domains = domainFilter !== undefined ? [domainFilter] : canon.summaries.length > 0 ? [config.defaultPartition] : [];
      return emitDryRun(
        online ? "native-gpu" : "local-hybrid",
        online ? "online" : "offline",
        0,
        domains.map((dom) => ({ domain: dom, partition_key: explicitPartition ?? dom, pending_experiences: 0 })),
      );
    }

    return withEngine(ctx.vaultPath, io.env, async (engine) => {
      const purged =
        !dryRun && purgedIds.length > 0
          ? engine.purgeSources(purgedIds)
          : {
              snapshots: { invalidatedPartitions: [] as readonly string[], checkedSources: purgedIds.length },
              experiences: { purgedIds: [] as readonly string[], purgedCount: 0 },
            };
      const status = await engine.probe({ force: true });
      const refreshEvidence = await memoryAuthorizerFactory(ctx, true);
      const pending = engine.experiences.getUninternalizedExperiences({
        allowEvidence: refreshEvidence(),
        ...(domainFilter !== undefined ? { domain: domainFilter } : {}),
        sensitivityCeiling: ceiling,
        ...(minConfidence !== undefined ? { minConfidence } : {}),
        limit: 500,
      });
      const domains = domainFilter !== undefined ? [domainFilter] : [...new Set(pending.map((item) => item.domain))].sort();
      if (includeCanonSummaries && domains.length === 0 && canon.summaries.length > 0) {
        domains.push(engine.config.defaultPartition);
      }
      const plannedPartitions = domains.map((dom) => ({
        domain: dom,
        partition_key: explicitPartition ?? dom,
        pending_experiences: pending.filter((item) => item.domain === dom).length,
      }));

      if (dryRun) return emitDryRun(status.mode, status.gpu_backend, pending.length, plannedPartitions);

      if (status.mode !== "native-gpu") {
        return emitOk(
          io, asJson,
          {
            subcommand: "sync" as const, dry_run: false, mode: status.mode, gpu_backend: status.gpu_backend,
            internalized: false, pending_experiences: pending.length, internalized_partitions: [], purged,
            note: "MemT GPU server is offline; experiences remain active in local-hybrid SQLite bank",
          },
          () => io.out(`mode=local-hybrid gpu_backend=offline pending_experiences=${pending.length} (GPU server offline; local-hybrid bank active)`),
        );
      }

      const watermark = latestEventWatermark(ctx.db);
      const results = [];
      for (const plan of plannedPartitions) {
        results.push(
          await engine.internalizePartition({
            partitionKey: plan.partition_key,
            domain: plan.domain, refreshEvidence,
            sensitivityCeiling: ceiling,
            ...(minConfidence !== undefined ? { minConfidence } : {}),
            ...(canon.summaries.length > 0 ? { summaryTexts: canon.summaries } : {}),
            ...(canon.sourceIds.length > 0 ? { sourceIds: canon.sourceIds } : {}),
            eventWatermark: watermark,
          }),
        );
      }
      const experiencesInternalized = results.reduce((sum, item) => sum + item.experienceIds.length, 0);
      const tokensCommitted = results.reduce((sum, item) => sum + item.tokensCommitted, 0);
      // Totals account for all committed work. Only the last successful
      // write per partition can still be its registered generation.
      const last = new Map(results.filter(item => item.internalized).map(item => [item.partitionKey, item]));
      const checkLedger = guardLedgerRead(ctx.db);
      const revision = engine.registryRevision();
      const publications: Array<() => void> = [];
      let changed = false;
      const current = results.filter(item => {
        if (!item.internalized) return true;
        if (last.get(item.partitionKey) !== item) return false;
        try {
          const checkFiles = engine.assertSnapshotCurrent(item, ceiling, refreshEvidence);
          if (!checkFiles) throw new Error("snapshot changed before publication");
          publications.push(checkFiles);
          return true;
        } catch (error) {
          if (!(error instanceof MemTCustodyError)) throw error;
          changed = true;
          return false;
        }
      });
      // Validating a later partition can outlive a prior proof. Check the
      // complete set again without awaiting or repeating any model work.
      for (const checkFiles of publications) checkFiles();
      if (engine.registryRevision() !== revision) throw new Error("memory changed during publication. Check snapshot status");
      checkLedger();
      if (changed && !asJson) io.err("degraded=snapshot-changed");
      return emitOk(
        io, asJson,
        {
          subcommand: "sync" as const, dry_run: false, mode: "native-gpu" as const, gpu_backend: "online" as const,
          internalized: current.some((item) => item.internalized),
          experiences_internalized: experiencesInternalized,
          tokens_committed: tokensCommitted,
          internalized_partitions: current,
          purged,
        },
        () => io.out(`mode=native-gpu internalized_experiences=${experiencesInternalized} tokens_committed=${tokensCommitted} partitions=${current.length}`),
        changed ? "degraded" : "ok", changed ? ["snapshot-changed"] : undefined,
      );
    }, dryRun);
  });
}

function runSnapshot(io: CliIo, parsed: ParsedArgs, rest: string[], asJson: boolean): Promise<number> {
  const [action, ...snapArgs] = rest;
  if (action === undefined || !["list", "verify", "export"].includes(action)) {
    throw new UsageError(MEMT_SUBCOMMANDS.snapshot.usage);
  }

  if (action === "list") {
    if (snapArgs.length !== 0) throw new UsageError("memt snapshot list [--taint clean|stale|purged_invalidated] [--json]");
    const rawTaint = parsed.options.get("--taint");
    const taint: MemtSnapshotTaintState | undefined =
      rawTaint === undefined ? undefined : parseEnumOption(rawTaint, TAINT_STATES, "--taint", "clean");
    return runVault(io, async (ctx) => {
      const counts = readLocalMemtCounts(loadMemtConfig(ctx.vaultPath, io.env).registryPath);
      const filtered = taint === undefined ? counts.snapshotList : counts.snapshotList.filter((s) => s.taint_state === taint);
      return emitOk(io, asJson, { subcommand: "snapshot.list", counts: counts.snapshots, snapshots: filtered }, () => {
        if (filtered.length === 0) { io.out("0 snapshots"); return; }
        for (const snap of filtered) {
          io.out(`snapshot partition=${clean(snap.partition_key)} name=${clean(snap.snapshot_name)} taint=${snap.taint_state} ceiling=${snap.sensitivity_ceiling} watermark=${clean(snap.event_watermark)}`);
        }
      });
    });
  }

  if (action === "verify") {
    if (snapArgs.length > 1) throw new UsageError("memt snapshot verify [<file-or-partition>] [--ceiling L] [--json]");
    const target = snapArgs[0];
    const ceilingOpt = parsed.options.get("--ceiling");
    const requiredCeiling = ceilingOpt === undefined ? undefined : parseEnumOption(ceilingOpt, MEMT_SENSITIVITIES, "--ceiling", "private");

    if (target !== undefined && (target.endsWith(".safetensors") || existsSync(target))) {
      const filePath = resolve(target);
      const validation = validateMemTSnapshotFile(filePath);
      if (asJson) {
        io.out(jsonEnvelope("memt", validation.ok ? "ok" : "error", { subcommand: "snapshot.verify", target: filePath, ...validation }));
      } else if (validation.ok) {
        io.out(`verified file=${clean(filePath)} format=${validation.format} identity=${clean(validation.identity)} layers=${validation.layers.length}`);
      } else {
        io.err(`invalid snapshot ${clean(filePath)}: ${validation.errors.join("; ")}`);
      }
      return Promise.resolve(validation.ok ? 0 : 1);
    }

    return runVault(io, async (ctx) => {
      const config = loadMemtConfig(ctx.vaultPath, io.env);
      const counts = readLocalMemtCounts(config.registryPath);
      const candidates = target === undefined ? counts.snapshotList : counts.snapshotList.filter((s) => s.partition_key === target);
      if (target !== undefined && candidates.length === 0) {
        return refuse(
          io, asJson,
          { subcommand: "snapshot.verify", partition_key: target, ok: false, errors: [`partition '${target}' not found`] },
          `snapshot partition not found: ${target}`,
        );
      }
      const refreshEvidence = await memoryAuthorizerFactory(ctx);
      const db = existsSync(config.registryPath) ? openReadOnlyRegistry(config.registryPath).db : null;
      try {
        const registry = db === null ? null : new SnapshotCustodyRegistry({ db });
        const results = candidates.map((record) => {
          const filePath = join(config.snapshotDir, record.snapshot_name);
          try {
            if (!registry) throw new Error("Missing snapshot registry");
            const bound = registry.bindForRecall(record.partition_key, config.snapshotDir, requiredCeiling ?? "private", refreshEvidence);
            if (bound.path !== filePath) throw new Error("Snapshot registration changed");
            const fileCheck = validateMemTSnapshotFile(filePath);
            return {
              partition_key: record.partition_key, snapshot_name: record.snapshot_name,
              taint_state: record.taint_state, ok: fileCheck.ok,
              errors: fileCheck.ok ? ([] as readonly string[]) : fileCheck.errors,
            };
          } catch (error) {
            return {
              partition_key: record.partition_key, snapshot_name: record.snapshot_name,
              taint_state: record.taint_state, ok: false,
              errors: [error instanceof MemTCustodyError ? `${error.code}: ${error.message}` : errorText(error)],
            };
          }
        });
        const allOk = results.every((item) => item.ok);
        if (asJson) {
          io.out(jsonEnvelope("memt", allOk ? "ok" : "error", { subcommand: "snapshot.verify", ok: allOk, checked: results.length, results }));
        } else if (results.length === 0) {
          io.out("0 snapshots to verify");
        } else {
          for (const item of results) {
            if (item.ok) io.out(`verified partition=${clean(item.partition_key)} snapshot=${clean(item.snapshot_name)} taint=${item.taint_state}`);
            else io.err(`failed partition=${clean(item.partition_key)}: ${item.errors.join("; ")}`);
          }
        }
        return allOk ? 0 : 1;
      } finally {
        db?.close();
      }
    });
  }

  if (snapArgs.length !== 0) {
    throw new UsageError("memt snapshot export [--partition P] [--domain D] [--ceiling L] [--out PATH] [--name FILE] [--json]");
  }
  const requiredDomain = readDomain(parsed);
  if (requiredDomain !== undefined && (!requiredDomain.trim() || requiredDomain.trim() !== requiredDomain || isExperimentDomain(requiredDomain))) {
    throw new UsageError("snapshot export needs a non-experiment domain");
  }
  const partitionKey = parsed.options.get("--partition") ?? requiredDomain ?? "default";
  const domain = requiredDomain ?? partitionKey;
  const ceiling = parseCeiling(parsed);
  const outPath = parsed.options.get("--out");
  const snapshotName = parsed.options.get("--name");

  return runVault(io, (ctx) =>
    withEngine(ctx.vaultPath, io.env, async (engine) => {
      try {
        const purgedIds = (await import("@kizuki/core/internal")).listPurgedEventIds(ctx.db);
        if (purgedIds.length > 0) engine.purgeSources(purgedIds);
        const refreshEvidence = await memoryAuthorizerFactory(ctx, true);
        const bind = () => engine.snapshots.bindForRecall(
          partitionKey, engine.config.snapshotDir, ceiling, refreshEvidence, requiredDomain,
        );
        // Refuse a conflicting alias before probing a model. Recheck the
        // actual generation again before publication, including offline use.
        if (requiredDomain !== undefined && engine.snapshots.getSnapshot(partitionKey)?.taint_state === "clean") bind();
        const status = await engine.probe({ force: true });
        let exportedPath: string | null = null;
        let record: MemtSnapshotRecord | null = null;

        if (status.mode === "native-gpu") {
          const syncRes = await engine.internalizePartition({
            partitionKey, domain, sensitivityCeiling: ceiling, refreshEvidence, requireDomainMatch: requiredDomain !== undefined,
            ...(snapshotName !== undefined ? { snapshotName } : {}),
            eventWatermark: latestEventWatermark(ctx.db),
          });
          if (syncRes.snapshotPath !== undefined && syncRes.snapshotRecord !== undefined) {
            exportedPath = syncRes.snapshotPath;
            record = syncRes.snapshotRecord;
          }
        }
        if (!exportedPath && !engine.snapshots.getSnapshot(partitionKey)) {
          const msg =
            status.mode === "native-gpu"
              ? `no experiences or existing snapshot available for partition '${partitionKey}'`
              : `MemT GPU backend is offline and no clean local snapshot exists for partition '${partitionKey}'`;
          return refuse(io, asJson, { subcommand: "snapshot.export", partition_key: partitionKey, error: msg }, msg);
        }

        const bound = bind();
        if (record && JSON.stringify(record) !== JSON.stringify(bound.record)) throw new Error("Snapshot changed");
        record = bound.record;
        const finalPath = outPath === undefined ? bound.path : resolve(outPath);
        if (outPath !== undefined) bound.copyTo(finalPath);
        const validation = validateMemTSnapshotFile(finalPath);
        if (!validation.ok) {
          return refuse(
            io, asJson,
            { subcommand: "snapshot.export", partition_key: partitionKey, errors: validation.errors },
            `exported snapshot failed validation: ${validation.errors.join("; ")}`,
          );
        }
        return emitOk(
          io, asJson,
          { subcommand: "snapshot.export", partition_key: partitionKey, snapshot_path: finalPath, snapshot_record: record, layers: validation.layers.length },
          () => io.out(`exported partition=${clean(partitionKey)} path=${clean(finalPath)} format=${validation.format} layers=${validation.layers.length}`),
        );
      } catch (error) {
        const msg = errorText(error);
        return refuse(io, asJson, { subcommand: "snapshot.export", partition_key: partitionKey, error: msg }, msg);
      }
    }),
  );
}

function runDeployCheck(io: CliIo, parsed: ParsedArgs, rest: string[], asJson: boolean): Promise<number> {
  if (rest.length !== 0) throw new UsageError(MEMT_SUBCOMMANDS["deploy-check"].usage);
  const modelFamily = parseEnumOption(parsed.options.get("--model"), MEMT_MODEL_FAMILIES, "--model", "memt-nano");
  const requireOnline = parsed.flags.has("--require-online");

  return runVault(io, async (ctx) => {
    const config = loadMemtConfig(ctx.vaultPath, io.env);
    const targetUrl = parsed.options.get("--url") ?? config.url ?? "http://127.0.0.1:30000";
    const redactedUrl = safeRedactedUrl(targetUrl) ?? "http://127.0.0.1:30000";
    const repoDeployDir = resolve(import.meta.dir, "../../../../deploy/memt-sglang");
    const scriptByModel: Record<MemTModelFamily, string> = {
      "memt-nano": "launch-nano-2gpu.sh",
      "memt-flash": "launch-flash-8gpu.sh",
      "memt-pro": "launch-pro-8gpu.sh",
    };
    const scriptsPresent =
      existsSync(join(repoDeployDir, scriptByModel[modelFamily])) &&
      existsSync(join(repoDeployDir, "kizuki-memt-tunnel.service"));

    const probe = await probeMemtEndpoint(targetUrl, config.apiKey, config.probeTimeoutMs);
    const protocolCompatible =
      probe.online &&
      probe.capabilities?.protocol === MEMT_PROTOCOL_VERSION &&
      probe.capabilities?.snapshot_format === MEMT_SNAPSHOT_FORMAT &&
      probe.identity?.memt_runtime["enabled"] !== false;

    const commands = {
      gpu_pod_launch: `./deploy/memt-sglang/${scriptByModel[modelFamily]}`,
      ssh_tunnel: "ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:30000:127.0.0.1:30000 root@<runpod-host> -p <ssh-port>",
      systemd_tunnel_enable: "systemctl --user enable --now kizuki-memt-tunnel.service",
      serve_toml_snippet: `[memt]\nenabled = true\nurl = "${redactedUrl}"\nmodel = "${modelFamily}"`,
    };
    const ready = probe.online && protocolCompatible;
    const ok = !requireOnline || ready;
    const payload = {
      subcommand: "deploy-check" as const,
      ready,
      endpoint: redactedUrl,
      endpoint_online: probe.online,
      protocol_compatible: protocolCompatible,
      model_family: modelFamily,
      deploy_kit_present: scriptsPresent,
      identity: probe.identity,
      capabilities: probe.capabilities,
      probe_error: probe.error,
      commands,
    };

    if (asJson) {
      io.out(jsonEnvelope("memt", ok ? "ok" : "error", payload));
    } else {
      io.out(`memt deploy-check ready=${ready ? "yes" : "no"} endpoint=${clean(redactedUrl)} online=${probe.online ? "yes" : "no"} deploy_kit=${scriptsPresent ? "present" : "missing"}`);
      if (probe.error !== null) io.out(`probe: ${clean(probe.error)} (local-hybrid fallback remains active)`);
      io.out(`1. GPU pod (${modelFamily}): ${commands.gpu_pod_launch}`);
      io.out(`2. SSH tunnel: ${commands.ssh_tunnel}`);
      io.out(`3. Systemd tunnel: ${commands.systemd_tunnel_enable}`);
    }
    return ok ? 0 : 1;
  });
}

export function runMemtOperation(
  io: CliIo, subcommand: MemtSubcommand, parsed: ParsedArgs, rest: string[], asJson: boolean,
): Promise<number> {
  switch (subcommand) {
    case "status": return runStatus(io, rest, asJson);
    case "recall": return runRecall(io, parsed, rest, asJson);
    case "engram": return runEngram(io, parsed, rest, asJson);
    case "questions": return runQuestions(io, parsed, rest, asJson);
    case "answer": return runAnswer(io, parsed, rest, asJson);
    case "dream": return runDream(io, parsed, rest, asJson);
    case "brief": return runBrief(io, parsed, rest, asJson);
    case "sync": return runSync(io, parsed, rest, asJson);
    case "snapshot": return runSnapshot(io, parsed, rest, asJson);
    case "deploy-check": return runDeployCheck(io, parsed, rest, asJson);
  }
}
