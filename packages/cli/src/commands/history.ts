import {
  MemoryHistoryError,
  createMemorySnapshot,
  diffMemoryState,
  listMemoryHistory,
  revertMemoryBatch,
  type MemoryHistoryEntry,
  type MemoryStateDiff,
} from "../../../core/src/canon/history";
import { getCanonReceipt, getCanonReceiptRecord, isErasedReceipt } from "../../../core/src/canon/receipts";
import { tableExists } from "../../../core/src/ledger/schema";
import { isRfc3339 } from "../../../core/src/util/time";
import { UsageError, parseArguments } from "../args";
import { withReadVault, withVault } from "../context";
import { tryRefreshDerived } from "../derived";
import { HISTORY_SCHEMA, HISTORY_SUBCOMMANDS } from "../option-schema";
import { clean, jsonEnvelope } from "../output";
import { whileWriterBusy } from "../writer-wait";
import type { CliIo, Command } from "./index";

export { HISTORY_SCHEMA };

const ACTIONS = new Set(["log", "snapshot", "diff", "revert"]);

function parseLimit(raw: string): number {
  if (!/^[0-9]+$/.test(raw)) throw new UsageError("invalid --limit");
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 1_000) {
    throw new UsageError("invalid --limit");
  }
  return value;
}

function rejectDisallowed(
  parsed: { options: Map<string, string>; flags: Set<string> },
  allowedOptions: readonly string[],
  allowedFlags: readonly string[],
  usage: string,
): void {
  for (const opt of parsed.options.keys()) {
    if (!allowedOptions.includes(opt)) {
      throw new UsageError(`${opt} is not valid for this subcommand; ${usage}`);
    }
  }
  for (const flag of parsed.flags) {
    if (!allowedFlags.includes(flag)) {
      throw new UsageError(`${flag} is not valid for this subcommand; ${usage}`);
    }
  }
}

function formatHistoryEntry(entry: MemoryHistoryEntry): string {
  if (entry.kind === "snapshot") {
    const namePart = entry.name === null ? "" : ` name=${clean(entry.name)}`;
    const msgPart = entry.message === null ? "" : ` ${clean(entry.message)}`;
    return `snapshot ${entry.id} ${entry.at} branch=${clean(entry.branch)}${namePart} pages=${entry.page_count} claims=${entry.claim_count}${msgPart}`;
  }
  const pathPart = entry.erased ? "(erased)" : clean(entry.page_path);
  const revPart = entry.reverted_by === null ? "" : ` reverted_by=${entry.reverted_by}`;
  const revertsPart = entry.reverts === null ? "" : ` reverts=${entry.reverts}`;
  return `receipt ${entry.id} ${entry.at} ${entry.receipt_kind} ${entry.page_action} ${pathPart} writer=${clean(entry.writer)} claims=${entry.claim_count}${revertsPart}${revPart}`;
}

function printDiffText(io: CliIo, diff: MemoryStateDiff): void {
  io.out(`from=${clean(diff.from.ref)} (${diff.from.kind}) at=${diff.from.at}`);
  io.out(`to=${clean(diff.to.ref)} (${diff.to.kind}) at=${diff.to.at}`);
  io.out(`direction=${diff.direction}`);
  io.out(`summary=${clean(diff.summary)}`);
  for (const page of diff.added_pages) {
    io.out(`+ page ${clean(page.page_path)} receipts=${page.receipt_ids.length}`);
  }
  for (const page of diff.modified_pages) {
    io.out(`~ page ${clean(page.page_path)} receipts=${page.receipt_ids.length}`);
  }
  for (const page of diff.reverted_pages) {
    io.out(`- page ${clean(page.page_path)} receipts=${page.receipt_ids.length}`);
  }
  for (const claim of diff.added_claims) {
    io.out(`+ claim ${claim.claim_id} kind=${clean(claim.kind)} status=${clean(claim.status)}`);
  }
  for (const claim of diff.superseded_claims) {
    io.out(`- claim ${claim.claim_id} kind=${clean(claim.kind)} status=${clean(claim.status)}`);
  }
}

interface PlannedRevertItem {
  readonly receipt_id: string;
  readonly page_path: string;
  readonly page_action: string;
  readonly at: string;
}

function planRevertDryRun(
  db: Parameters<typeof listMemoryHistory>[0],
  targets: readonly string[],
): { target_ref: string | null; planned: PlannedRevertItem[] } {
  let targetRef: string | null = null;
  let receiptIds: string[];

  if (targets.length === 1) {
    const ref = targets[0]!;
    targetRef = ref;
    const direct = getCanonReceipt(db, ref);
    if (direct !== null) {
      receiptIds = [direct.receipt_id];
    } else {
      const directRec = getCanonReceiptRecord(db, ref);
      if (directRec !== null && isErasedReceipt(directRec)) {
        throw new MemoryHistoryError("erased", `cannot revert erased receipt ${ref}`);
      }
      const diff = diffMemoryState(db, ref, "HEAD");
      const rows = tableExists(db, "canon_receipts")
        ? db
            .query<{ receipt_id: string }, [number]>(
              `SELECT receipt_id FROM canon_receipts
                WHERE rowid > ?
                  AND receipt_kind = 'write'
                  AND reverted_by IS NULL
                ORDER BY rowid DESC`,
            )
            .all(diff.from.receipt_rowid)
        : [];
      receiptIds = rows.map((row) => row.receipt_id);
    }
  } else {
    receiptIds = [...new Set(targets)];
  }

  const loaded: { rowid: number; item: PlannedRevertItem }[] = [];
  for (const receiptId of receiptIds) {
    const rec = getCanonReceiptRecord(db, receiptId);
    if (rec !== null && isErasedReceipt(rec)) {
      throw new MemoryHistoryError("erased", `cannot revert erased receipt ${receiptId}`);
    }
    const receipt = getCanonReceipt(db, receiptId);
    if (receipt === null) {
      throw new MemoryHistoryError("receipt_unknown", `unknown receipt ${receiptId}`);
    }
    if (receipt.kind === "purge_rewrite") {
      throw new MemoryHistoryError("purge_protected", `cannot revert purge rewrite receipt ${receiptId}`);
    }
    if (receipt.reverted_by !== null) {
      throw new MemoryHistoryError("already_reverted", `receipt ${receiptId} was already reverted by ${receipt.reverted_by}`);
    }
    const rowid =
      db.query<{ rowid: number }, [string]>("SELECT rowid FROM canon_receipts WHERE receipt_id = ?").get(receiptId)?.rowid ?? 0;
    loaded.push({
      rowid,
      item: {
        receipt_id: receipt.receipt_id,
        page_path: receipt.page_path,
        page_action: receipt.page_action,
        at: receipt.at,
      },
    });
  }
  loaded.sort((a, b) => b.rowid - a.rowid || b.item.receipt_id.localeCompare(a.item.receipt_id));
  return { target_ref: targetRef, planned: loaded.map((entry) => entry.item) };
}

export const HISTORY_USAGE =
  "history [log] [--limit N] [--branch NAME] [--since TIME] [--until TIME] [--json] | history snapshot [--name NAME] [--message TEXT] [--branch NAME] [--json] | history diff <from> <to> [--json] | history revert <ref-or-receipt-ids...> [--dry-run] [--apply] [--json]";

export const historyCommand: Command = {
  name: "history",
  usage: HISTORY_USAGE,
  summary: "inspect versioned memory history, create snapshots, diff state, or revert a receipt batch",
  schema: HISTORY_SCHEMA,
  async run(io: CliIo, args: string[]): Promise<number> {
    const parsed = parseArguments(args, {
      options: [...HISTORY_SCHEMA.options],
      flags: [...HISTORY_SCHEMA.flags],
    });
    const asJson = parsed.flags.has("--json");
    const first = parsed.positionals[0];
    const action = first === undefined ? "log" : first;
    if (!ACTIONS.has(action)) {
      throw new UsageError(this.usage);
    }
    const rest = first === undefined ? [] : parsed.positionals.slice(1);

    try {
      if (action === "log") {
        if (rest.length > 0) throw new UsageError(HISTORY_SUBCOMMANDS.log.usage);
        rejectDisallowed(parsed, ["--limit", "--branch", "--since", "--until"], ["--json"], HISTORY_SUBCOMMANDS.log.usage);
        const rawLimit = parsed.options.get("--limit");
        const limit = rawLimit === undefined ? Number(HISTORY_SCHEMA.defaults["--limit"]) : parseLimit(rawLimit);
        const branch = parsed.options.get("--branch");
        const since = parsed.options.get("--since");
        const until = parsed.options.get("--until");
        if (since !== undefined && !isRfc3339(since)) throw new UsageError("invalid --since (expected RFC3339)");
        if (until !== undefined && !isRfc3339(until)) throw new UsageError("invalid --until (expected RFC3339)");

        return await withReadVault(io, async (ctx) => {
          const entries = listMemoryHistory(ctx.db, {
            limit,
            ...(branch === undefined ? {} : { branch }),
            ...(since === undefined ? {} : { since }),
            ...(until === undefined ? {} : { until }),
          });
          ctx.assertCurrent();
          if (asJson) {
            io.out(jsonEnvelope("history", "ok", { action: "log", count: entries.length, entries }));
            return 0;
          }
          if (entries.length === 0) {
            io.out("no history entries");
            return 0;
          }
          for (const entry of entries) io.out(formatHistoryEntry(entry));
          return 0;
        }, { retrieval: "none" });
      }

      if (action === "snapshot") {
        if (rest.length > 0) throw new UsageError(HISTORY_SUBCOMMANDS.snapshot.usage);
        rejectDisallowed(parsed, ["--name", "--message", "--branch"], ["--json"], HISTORY_SUBCOMMANDS.snapshot.usage);
        const name = parsed.options.get("--name");
        const message = parsed.options.get("--message");
        const branch = parsed.options.get("--branch");

        return await withVault(io, async (ctx) => {
          const snapshot = createMemorySnapshot(ctx.db, ctx.vaultPath, {
            ...(name === undefined ? {} : { name }),
            ...(message === undefined ? {} : { message }),
            ...(branch === undefined ? {} : { branch }),
          });
          if (asJson) {
            io.out(jsonEnvelope("history", "ok", { action: "snapshot", snapshot }));
            return 0;
          }
          io.out(`snapshot_id=${snapshot.snapshot_id}`);
          io.out(`branch=${clean(snapshot.branch)}`);
          if (snapshot.name !== null) io.out(`name=${clean(snapshot.name)}`);
          if (snapshot.message !== null) io.out(`message=${clean(snapshot.message)}`);
          io.out(`pages=${snapshot.page_count} claims=${snapshot.claim_count}`);
          io.out(`canon_digest=${snapshot.canon_digest}`);
          io.out(`created_at=${snapshot.created_at}`);
          return 0;
        }, { retrieval: "none" });
      }

      if (action === "diff") {
        if (rest.length !== 2) throw new UsageError(HISTORY_SUBCOMMANDS.diff.usage);
        rejectDisallowed(parsed, [], ["--json"], HISTORY_SUBCOMMANDS.diff.usage);
        const [fromRef, toRef] = rest as [string, string];

        return await withReadVault(io, async (ctx) => {
          const diff = diffMemoryState(ctx.db, fromRef, toRef);
          ctx.assertCurrent();
          if (asJson) {
            io.out(jsonEnvelope("history", "ok", { action: "diff", diff }));
            return 0;
          }
          printDiffText(io, diff);
          return 0;
        }, { retrieval: "none" });
      }

      // action === "revert"
      if (rest.length === 0) throw new UsageError(HISTORY_SUBCOMMANDS.revert.usage);
      rejectDisallowed(parsed, [], ["--dry-run", "--apply", "--json"], HISTORY_SUBCOMMANDS.revert.usage);
      const apply = parsed.flags.has("--apply");
      if (apply && parsed.flags.has("--dry-run")) {
        throw new UsageError("--dry-run and --apply cannot be combined");
      }

      if (!apply) {
        return await withReadVault(io, async (ctx) => {
          const plan = planRevertDryRun(ctx.db, rest);
          ctx.assertCurrent();
          if (asJson) {
            io.out(jsonEnvelope("history", "ok", {
              action: "revert",
              dry_run: true,
              target_ref: plan.target_ref,
              count: plan.planned.length,
              planned: plan.planned,
            }));
            return 0;
          }
          io.out(`dry_run=true count=${plan.planned.length}`);
          for (const item of plan.planned) {
            io.out(`would_revert ${item.receipt_id} ${item.page_action} ${clean(item.page_path)} at=${item.at}`);
          }
          if (plan.planned.length > 0) {
            io.out("re-run with --apply to execute batch revert");
          }
          return 0;
        }, { retrieval: "none" });
      }

      return await withVault(io, async (ctx) => {
        const target = rest.length === 1 ? rest[0]! : rest;
        const result = await whileWriterBusy(() =>
          revertMemoryBatch(ctx.db, ctx.vaultPath, target, {
            ...(ctx.retrieval === undefined ? {} : { retrieval: ctx.retrieval }),
          }),
        );
        const derived = tryRefreshDerived(ctx.db, ctx.vaultPath);
        for (const warning of derived.degraded) io.err(`degraded: ${warning}`);
        const projectionPending = result.reverted.some((item) => item.projection_pending === true);
        if (asJson) {
          io.out(jsonEnvelope(
            "history",
            projectionPending ? "error" : derived.degraded.length === 0 ? "ok" : "degraded",
            {
              action: "revert",
              dry_run: false,
              target_ref: result.target_ref,
              count: result.count,
              reverted: result.reverted,
            },
            { degraded: derived.degraded },
          ));
          return projectionPending ? 1 : 0;
        }
        io.out(`reverted=${result.count}`);
        for (const item of result.reverted) {
          io.out(`receipt_id=${item.receipt_id} reverts=${item.reverts ?? ""} page_path=${clean(item.page_path)}`);
        }
        if (projectionPending) {
          io.err("The memory batch is undone. Retrieval updates remain pending; run: kizuki recover --json");
          return 1;
        }
        return 0;
      }, { retrieval: "optional" });
    } catch (error) {
      if (error instanceof MemoryHistoryError) {
        io.err(`error: ${error.message}`);
        return 1;
      }
      throw error;
    }
  },
};
