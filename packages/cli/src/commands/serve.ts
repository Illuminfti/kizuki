import { readEmptyReplayPlan, readSourceBackfillPlan } from "../empty-replay-plan";
import {
  detectSupervisorKind,
  inspectServeDoctor,
  inspectCanonRecovery,
  installServeService,
  LedgerLeaseHeldError,
  isCrashPoint,
  isRailId,
  queryServeService,
  readServePid,
  requestServeStop,
  retrySkippedRecords,
  replayEmptyExtractSegment,
  backfillSourceWindow,
  ExtractReplayError,
  SourceBackfillError,
  PRODUCER_V2_CONTRACT,
  ServeStopError,
  OWNER,
  serveHealth,
  runRail,
  runServeDaemon,
  serveExecHint,
  systemdUnitName,
  thisProcess,
  uninstallServeService,
} from "@kizuki/core";
import { UsageError, parseArguments } from "../args";
import { LedgerMigrationRequiredError, withReadVault, withVault } from "../context";
import { liveReadDaemon } from "./daemon-read";
import { jsonEnvelope } from "../output";
import { memtBriefingPort } from "../memt-briefing";
import type { CliIo, Command, CommandHelpSchema } from "./index";
import { serveSupervisorHost } from "../service-host";
import { embeddingConfigured, openConfiguredRetrieval } from "../retrieval-runtime";
import { configuredModelBinding, createServeRuntime, inspectModelBinding } from "../serve-runtime-llm";
import { runServiceCustodyBroker, startServiceCustody, ServiceCustodyError, type ServiceCustodyHandle } from "@kizuki/core/internal";
import { untilLedgerFree } from "../startup-wait";
import { custodyUnavailableMessage, launchServiceCustodyBroker, serviceStartupExit } from "../service-custody";
import { isAbsolute, resolve } from "node:path";

/** Supervisor-only launch modes. Parsed so installed units can start; omitted from public help. */
const PRIVATE_LAUNCH_MODES = [
  "--service-custody",
  "--custody-broker-launch",
  "--custody-broker-child",
] as const;

export const SERVE_SCHEMA = {
  options: ["--port", "--crash-after", "--plan", "--plan-sha256"],
  flags: ["--once", "--no-http", "--json", "--install", "--uninstall", "--canon-only"],
} as const satisfies CommandHelpSchema;

export const serveCommand: Command = {
  name: "serve",
  usage:
    "serve [--once] [--no-http] [--port N] [--json] [--install] [--uninstall] | serve status [--json] | serve health [--json] | serve stop | serve run <rail> [--json] | serve run sync --canon-only [--json] | serve retry-skipped [--json] | serve replay-empty --plan FILE --plan-sha256 SHA256 [--json] | serve backfill-source --plan FILE --plan-sha256 SHA256 [--json]",
  summary: "run the always-on loop, or install it as a user service",
  schema: SERVE_SCHEMA,
  async run(io: CliIo, args: string[]): Promise<number> {
    const parsed = parseArguments(args, {
      options: [...SERVE_SCHEMA.options, ...PRIVATE_LAUNCH_MODES],
      flags: [...SERVE_SCHEMA.flags],
    });
    const [verb, rail] = parsed.positionals;
    const canonOnly = parsed.flags.has("--canon-only");
    const replayEmpty = verb === "replay-empty";
    const sourceBackfill = verb === "backfill-source";
    if (replayEmpty || sourceBackfill ? (parsed.positionals.length !== 1 || parsed.options.size !== 2 || !parsed.options.has("--plan") ||
        !parsed.options.has("--plan-sha256") || [...parsed.flags].some(flag => flag !== "--json")) :
        (parsed.options.has("--plan") || parsed.options.has("--plan-sha256"))) throw new UsageError(this.usage);
    const replayPlan = replayEmpty ? readEmptyReplayPlan(parsed.options.get("--plan")!, parsed.options.get("--plan-sha256")!) : null;
    const backfillPlan = sourceBackfill ? readSourceBackfillPlan(parsed.options.get("--plan")!, parsed.options.get("--plan-sha256")!) : null;
    if (canonOnly && (verb !== "run" || rail !== "sync" || parsed.positionals.length !== 2 ||
        [...parsed.flags].some(flag => flag !== "--canon-only" && flag !== "--json") ||
        [...parsed.options.keys()].some(option => option !== "--crash-after"))) {
      throw new UsageError(this.usage);
    }
    const portRaw = parsed.options.get("--port");
    const port = portRaw === undefined ? undefined : Number(portRaw);
    if (portRaw !== undefined && (
      portRaw.length === 0 || /[^0-9]/.test(portRaw) ||
      port === undefined || !Number.isInteger(port) || port < 0 || port > 65535
    )) {
      throw new UsageError(this.usage);
    }
    const modes = PRIVATE_LAUNCH_MODES.filter(mode => parsed.options.has(mode));
    if (modes.length > 1) throw new ServiceCustodyError();
    let custody: ServiceCustodyHandle | undefined;
    if (modes.length === 1) {
      if (verb !== undefined || parsed.flags.size !== 0 || parsed.options.size !== 1 ||
          io.vaultOverride === null || !isAbsolute(io.vaultOverride) || resolve(io.vaultOverride) !== io.vaultOverride) {
        throw new ServiceCustodyError();
      }
      const mode = modes[0]!, id = parsed.options.get(mode)!, vault = io.vaultOverride;
      // The service log is the only place these failures are read, so they
      // carry what the refusal observed instead of a bare code. The unit name
      // is derived, not queried: this process is the unit. An id core would
      // refuse names no unit, so the message omits it rather than echo it.
      const unit = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id) ? systemdUnitName(id) : null;
      try {
        if (mode === "--custody-broker-launch") {
          await launchServiceCustodyBroker(vault, id, io.env);
          return 0;
        }
        if (mode === "--custody-broker-child") return runServiceCustodyBroker(vault, id, io.env);
        custody = await startServiceCustody(vault, id, io.env, () => {
          // Lost metadata authority is a daemon failure, including while a rail
          // would otherwise catch an adapter error. Durable recovery handles the
          // same boundary as a killed service; never continue with stale custody.
          io.err(custodyUnavailableMessage(vault, unit, "custody_lost"));
          process.exit(1);
        });
      } catch (error) {
        if (!(error instanceof ServiceCustodyError)) throw error;
        io.err(custodyUnavailableMessage(vault, unit, error.reason));
        // Only a refusal that repeats on every start exits 78, which the
        // unit's RestartPreventExitStatus never restarts; a transient custody
        // failure exits 1 and the start limit bounds any real loop.
        return mode === "--service-custody" ? serviceStartupExit(error.reason) : 1;
      }
    }
    if (verb === "health") {
      if (parsed.positionals.length !== 1 || parsed.options.size !== 0 || [...parsed.flags].some(flag => flag !== "--json"))
        throw new UsageError("serve health [--json]");
      const remote = liveReadDaemon(io);
      const envelope = await withReadVault(
        remote ? { ...io, vaultOverride: remote.vaultPath } : io,
        async ctx => remote ? remote.health() : serveHealth({ db: ctx.db, vaultPath: ctx.vaultPath, principal: OWNER }),
        { retrieval: "none", audit: remote === undefined },
      );
      const data = envelope.data;
      if (!data) throw new Error("health snapshot unavailable");
      if (parsed.flags.has("--json")) io.out(jsonEnvelope("serve", "ok", envelope));
      else io.out(`events=${data.events} servable_pages=${data.pages.servable} live_claims=${data.live_claims}`);
      return 0;
    }
    // Stop is a file control request, so it must not acquire SQLite's writer.
    if (verb === "stop") {
      try {
        return await withReadVault(io, async ctx => {
          const result = await requestServeStop(ctx.vaultPath);
          if (parsed.flags.has("--json")) io.out(jsonEnvelope("serve", "ok", result));
          else io.out(result.status === "queued" ? "stop request queued" : "stop request already queued");
          return 0;
        }, { retrieval: "none" });
      } catch (error) {
        if (!(error instanceof ServeStopError)) throw error;
        io.err(error.message);
        return 1;
      } finally { custody?.close(); }
    }
    const daemon = verb === undefined && !["--once", "--install", "--uninstall"].some(flag => parsed.flags.has(flag));
    const stop = new AbortController();
    const requestStop = (): void => stop.abort();
    let started = false;
    let completed = false;
    const start = (): Promise<number> => withVault(io, async (ctx) => {
      const kind = detectSupervisorKind(io.env);
      const host = serveSupervisorHost(io.env, ctx.vaultPath);

      if (parsed.flags.has("--install")) {
        if (kind === "none") {
          installServeService(ctx.vaultPath, host);
          io.out("supervisor: none (loop runs only while you run it)");
          io.out(`run: ${serveExecHint(ctx.vaultPath)}`);
          return 0;
        }
        const result = installServeService(ctx.vaultPath, host);
        if (parsed.flags.has("--json")) io.out(jsonEnvelope("serve", "ok", result));
        else {
          io.out(`supervisor=${result.status.kind} state=${result.status.state}`);
          if (result.unitPath !== null) io.out(`unit=${result.unitPath}`);
        }
        return 0;
      }

      if (parsed.flags.has("--uninstall")) {
        const result = uninstallServeService(ctx.vaultPath, host);
        if (parsed.flags.has("--json")) io.out(jsonEnvelope("serve", "ok", result));
        else io.out(`supervisor=${result.status.kind} state=${result.status.state} removed=${result.removed}`);
        return 0;
      }

      if (verb === "status") {
        const supervisor = queryServeService(ctx.vaultPath, host);
        // The same local, no-network check doctor runs, so both show one model
        // line. A binding that cannot be inspected stays reported as unverified.
        const model = await inspectModelBinding(ctx.vaultPath, io.env).catch(() => null);
        const configured = model ?? configuredModelBinding(ctx.vaultPath);
        const doctor = inspectServeDoctor(ctx.db, ctx.vaultPath, {
          supervisor: host,
          model_ref: model?.model_ref ?? null,
          reasoning_effort: model?.reasoning_effort ?? null,
          embedding_configured: embeddingConfigured(ctx.vaultPath),
          ...(configured === null ? {} : { configured_model_ref: configured.model_ref }),
        });
        const pid = readServePid(ctx.vaultPath);
        const body = { pid, supervisor, doctor };
        if (parsed.flags.has("--json")) {
          io.out(jsonEnvelope("serve", doctor.ok ? "ok" : "error", body));
        }
        else {
          io.out(`pid=${pid ?? "none"} supervisor=${supervisor.kind} state=${supervisor.state}`);
          io.out(supervisor.detail);
          io.out(doctor.model.detail);
          io.out(doctor.throughput.detail);
          io.out(doctor.oversized.detail);
          io.out(doctor.quarantined.detail);
        }
        return doctor.ok ? 0 : 1;
      }

      if (replayPlan !== null || backfillPlan !== null) {
        const runtime = await createServeRuntime({ ...ctx, env: io.env, err: io.err });
        try {
          const producer = runtime.hooks.producer;
          if (producer === undefined || producer.descriptor.contract !== PRODUCER_V2_CONTRACT || !("model_ref" in producer) || producer.model_ref === null) {
            throw backfillPlan === null ? new ExtractReplayError("producer_changed") : new SourceBackfillError("producer_changed");
          }
          if (backfillPlan !== null) {
            const result = await backfillSourceWindow({ db: ctx.db, vault_path: ctx.vaultPath, producer }, backfillPlan);
            // Admission and filesystem projection have separate durable receipts.
            // Canon-only cannot capture or issue another model request.
            const canon = result.outcome === "settled" ? await runRail(ctx.db, ctx.vaultPath, "sync", {
              syncMode: "canon-only", hooks: runtime.hooks,
            }) : null;
            const recovery = inspectCanonRecovery(ctx.db);
            const missing = result.claims_added.some(id => ctx.db.query("SELECT 1 FROM claims WHERE claim_id=? AND receipt_id IS NOT NULL").get(id) === null);
            const ok = result.outcome === "settled" && canon?.status === "ok" && canon.stopped === null &&
              !recovery.pending && recovery.projection_pending === 0 && !missing;
            if (parsed.flags.has("--json")) io.out(jsonEnvelope("serve", ok ? "ok" : "error", { admission: result, canon, projection_complete: ok }));
            else io.out(`backfill=${result.outcome} operation_id=${result.operation_id} canon=${canon?.status ?? "not_started"}`);
            return ok ? 0 : 1;
          }
          const result = replayEmptyExtractSegment({ db: ctx.db, vault_path: ctx.vaultPath, producer }, replayPlan!);
          if (parsed.flags.has("--json")) io.out(jsonEnvelope("serve", "ok", result));
          else io.out(`replay=${result.status} operation_id=${result.operation_id}`);
          return 0;
        } finally { await runtime.close(); }
      }

      if (verb === "retry-skipped") {
        if (rail !== undefined) throw new UsageError(this.usage);
        const requeued = retrySkippedRecords(ctx.db);
        if (parsed.flags.has("--json")) io.out(jsonEnvelope("serve", "ok", { requeued }));
        else io.out(`requeued=${requeued}`);
        return 0;
      }

      if (verb === "run") {
        if (rail === undefined || !isRailId(rail)) throw new UsageError(this.usage);
        const crashAfter = parsed.options.get("--crash-after");
        const receipt = await runRail(ctx.db, ctx.vaultPath, rail, {
          ...(canonOnly ? { syncMode: "canon-only" as const } : {}),
          acquireRuntime: () => createServeRuntime({ ...ctx, env: io.env, err: io.err }),
          ...(crashAfter !== undefined && isCrashPoint(crashAfter)
            ? { crashAfter }
            : {}),
        });
        if (parsed.flags.has("--json")) {
          io.out(
            jsonEnvelope(
              "serve",
              receipt.status === "failed" ? "error" : receipt.status === "ok" ? "ok" : "degraded",
              receipt,
            ),
          );
        }
        else io.out(`rail=${receipt.rail}${receipt.sync_mode === undefined ? "" : ` mode=${receipt.sync_mode}`} status=${receipt.status} run_id=${receipt.run_id}`);
        return receipt.status === "failed" ? 1 : 0;
      }

      if (verb !== undefined) throw new UsageError(this.usage);

      const crashAfter = parsed.options.get("--crash-after");
      let hydration: Promise<void> | undefined;
      let startupFailure: unknown;
      const retrieval = daemon ? await openConfiguredRetrieval(ctx.vaultPath, undefined, {
        backgroundStartup: ready => {
          hydration = ready;
          void ready.catch(error => { startupFailure = error; stop.abort(); });
        },
      }) : ctx.retrieval;
      const result = await runServeDaemon(ctx.db, ctx.vaultPath, {
        once: parsed.flags.has("--once"),
        http: !parsed.flags.has("--no-http"),
        ...(port === undefined ? {} : { port }),
        ...(crashAfter !== undefined && isCrashPoint(crashAfter)
          ? { crashAfter }
          : {}),
        process: thisProcess(),
        memtBriefing: memtBriefingPort(io.env),
        ...(daemon ? { signal: stop.signal, onStarted: () => { started = true; } } : {}),
        log: line => io.err(line),
        acquireRuntime: async ({ signal }) => {
          await hydration;
          signal.throwIfAborted();
          return createServeRuntime({ ...ctx, ...(retrieval === undefined ? {} : { retrieval }),
            env: io.env, err: io.err, configurationErrorMode: "disable-model", signal });
        },
        ...(retrieval === undefined ? {} : { retrieval }),
      }).finally(async () => { if (daemon) await retrieval?.close(); });
      if (startupFailure !== undefined) throw startupFailure;
      completed = true;
      if (parsed.flags.has("--json")) {
        io.out(
          jsonEnvelope("serve", "ok", {
            receipts: result.receipts,
            http:
              result.http === null
                ? null
                : { host: result.http.host, port: result.http.port, token_path: result.http.tokenPath },
          }),
        );
      } else {
        io.out(`receipts=${result.receipts}`);
        if (result.http !== null) {
          io.out(`http=${result.http.url}`);
          io.out(`token_path=${result.http.tokenPath}`);
        }
      }
      if (result.http !== null) await result.http.stop();
      return 0;
    }, { retrieval: daemon || canonOnly || replayEmpty || sourceBackfill || verb === "status" || verb === "retry-skipped" || parsed.flags.has("--install") || parsed.flags.has("--uninstall") ? "none" : "required",
      ...(daemon ? { nonblockingSeal: true } : {}),
    });
    // The long-running loop outwaits a held ledger; every other verb reports it.
    if (daemon) {
      process.on("SIGTERM", requestStop);
      process.on("SIGINT", requestStop);
    }
    try { return (await (daemon ? untilLedgerFree(start, {
      log: line => io.err(line), signal: stop.signal, shouldRetry: () => !started && !completed,
    }) : start())) ?? 0;
    } catch (error) {
      // The daemon already closed its runtime, marker and lease. A busy final
      // seal is bounded cleanup, never a reason to run that lifecycle again.
      // Keep the prior monotonic floor; the next successful writer seals it.
      if (daemon && completed && error instanceof LedgerLeaseHeldError) {
        io.err("serve: ledger seal deferred while another writer is active; shutdown complete");
        return 0;
      }
      // An older sealed ledger needs the explicit init migration. Restarting
      // the installed unit cannot change that, so it exits as a refusal.
      if (!(error instanceof LedgerMigrationRequiredError) || custody === undefined) throw error;
      io.err(`error: ${error.message}`);
      return serviceStartupExit("migration_required");
    } finally {
      if (daemon) {
        process.off("SIGTERM", requestStop);
        process.off("SIGINT", requestStop);
      }
      custody?.close();
    }
  },
};
