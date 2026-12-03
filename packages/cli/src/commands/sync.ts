import { closeHostConnector } from "../connections";
import { LEGACY_WIKI_CONNECTOR_ID, MARKDOWN_FOLDER_CONNECTOR_ID } from "@kizuki/connectors";
import { asLeaseHeld, parseMassWithdrawalDetail, runRail, runToCompletion } from "@kizuki/core";
import { beginIngest } from "@kizuki/core/internal";
import { UsageError, parseArguments } from "../args";
import {
  ConnectionError,
  listHostConnections,
  loadConnector,
  resolveConnectorId,
  selectConnection,
} from "../connections";
import { withVault } from "../context";
import { refreshAndPublishDerived } from "../derived";
import { formatRunCounts } from "../output";
import { createServeRuntime } from "../serve-runtime-llm";
import { withdrawalHoldLine } from "../withdrawal-hold";
import type { CliIo, Command, CommandHelpSchema } from "./index";

export const SYNC_SCHEMA = {
  options: ["--source", "--confirm-withdrawals"],
  flags: ["--once"],
} as const satisfies CommandHelpSchema;

export const syncCommand: Command = {
  name: "sync",
  usage: "sync [connector] [--source PATH|KEY] [--confirm-withdrawals N] | sync --once",
  summary: "refresh selected sources until each connector reports exhaustion",
  schema: SYNC_SCHEMA,
  async run(io: CliIo, args: string[]): Promise<number> {
    const parsed = parseArguments(args, {
      options: [...SYNC_SCHEMA.options],
      flags: [...SYNC_SCHEMA.flags],
    });
    if (parsed.positionals.length > 1) throw new UsageError(this.usage);
    const rawId = parsed.positionals[0];
    const source = parsed.options.get("--source");
    if (source !== undefined && rawId === undefined) {
      throw new UsageError("--source requires an explicit connector");
    }
    if (parsed.flags.has("--once") && (rawId !== undefined || source !== undefined)) {
      throw new UsageError("sync --once runs all enrolled sources and takes no connector selection");
    }
    const confirmRaw = parsed.options.get("--confirm-withdrawals");
    const confirm = confirmRaw === undefined ? undefined : Number(confirmRaw);
    if (confirm !== undefined) {
      if (source === undefined || !Number.isSafeInteger(confirm) || confirm < 1 || !/^\d+$/.test(confirmRaw ?? "")) {
        throw new UsageError("--confirm-withdrawals N releases one held mass withdrawal of at most N records: sync CONNECTOR --source KEY --confirm-withdrawals N");
      }
    }

    return withVault(io, async (ctx) => {
      if (parsed.flags.has("--once")) {
        // Foreground automation deliberately composes the same capability
        // graph as `kizuki serve`; it is not a second ingest-only path.
        using ingest = beginIngest(ctx.db, ctx.vaultPath);
        const runtime = await createServeRuntime({ ...ctx, env: io.env, err: io.err, pace: ingest.pace });
        try {
          const receipt = await runRail(ctx.db, ctx.vaultPath, "sync", { hooks: runtime.hooks });
          io.out(`sync events_stored=${receipt.events_stored} duplicates=${receipt.events_duplicate} errors=${receipt.errors.length}`);
          for (const text of receipt.errors) io.err(`error: ${text}`);
          return receipt.status === "failed" || receipt.errors.length > 0 ? 1 : 0;
        } finally {
          await runtime.close();
        }
      }
      const connectorId =
        rawId === undefined ? undefined : resolveConnectorId(rawId);
      if (
        confirm !== undefined &&
        connectorId !== MARKDOWN_FOLDER_CONNECTOR_ID &&
        connectorId !== LEGACY_WIKI_CONNECTOR_ID
      ) {
        throw new UsageError("--confirm-withdrawals applies to markdown-folder and import-legacy-wiki sources only");
      }
      const targets =
        connectorId !== undefined && source !== undefined
          ? [selectConnection(ctx.db, ctx.store, connectorId, source)]
          : listHostConnections(ctx.db, ctx.store, connectorId);

      if (targets.length === 0) {
        throw new ConnectionError(
          connectorId === undefined
            ? "no_connections: no active connections; run: kizuki connect <connector> --source PATH"
            : `no_connections: no active connections for ${connectorId}; run: kizuki connect ${connectorId} --source PATH`,
        );
      }

      let failed = false;
      // Between commits the ingest leaves the ledger free for a running daemon.
      using ingest = beginIngest(ctx.db, ctx.vaultPath);
      for (const selected of targets) {
        try {
          if (selected.state === null) {
            io.err(
              `${selected.connection.connector_id} source=${selected.connection.source_key} skipped: ${selected.problem ?? "state missing"}`,
            );
            failed = true;
            continue;
          }
          const connector = await loadConnector(selected, ctx.store, ctx.db, io.env, undefined, confirm);
          try {
            const result = await runToCompletion(
              ctx.db,
              connector,
              selected.connection.connector_id,
              selected.connection.source_key,
              "sync",
              { vault_path: ctx.vaultPath, pace: ingest.pace },
            );
            const derived = await refreshAndPublishDerived(ctx.db, ctx.vaultPath, ctx.retrieval, ingest.pace);
            io.out(
              `${selected.connection.connector_id} source=${selected.connection.source_key} ${formatRunCounts(result)}`,
            );
            if (result.suppressed !== undefined) {
              io.err(`notice: ${result.suppressed} source record(s) purged earlier were refused; see: kizuki purge --suppressions`);
            }
            for (const text of result.errors) {
              io.err(`error: ${text}`);
              const hold = parseMassWithdrawalDetail(text);
              if (hold !== null) {
                io.err(withdrawalHoldLine(selected.connection.connector_id, selected.connection.source_key, hold));
              }
              failed = true;
            }
            for (const warning of derived.degraded) io.err(`degraded: ${warning}`);
          } finally { await closeHostConnector(connector); }
        } catch (raw) {
          // One busy source must not be reported as a broken connector, and
          // must not stop the sources after it.
          const error = asLeaseHeld(ctx.vaultPath, raw, ctx.db) ?? raw;
          failed = true;
          io.err(
            `error: ${selected.connection.connector_id} source=${selected.connection.source_key}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      return failed ? 1 : 0;
    }, { retrieval: parsed.flags.has("--once") ? "required" : "optional" });
  },
};
