import { parseConsolidationRunReport } from "../contracts/consolidation";
import { redactReceiptText, redactReceiptError } from "../util/receipt-redaction";
export { redactReceiptText, redactReceiptError } from "../util/receipt-redaction";
import type { Database } from "bun:sqlite";
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tableExists } from "../ledger/schema";
import { isPlainObject } from "../util/validate";
import { sha256Hex } from "../util/hash";
import { readProducerDiagnostic } from "../producer/diagnostics";
import { REDACTION_KINDS } from "../producer/scrub";
import { VaultMutationError, withVaultMutationSync } from "../vault/mutation-scope";
import { pidAlive, readBootId } from "./leases";
import { loadServeConfig } from "./config";
import { isRailId, railDefinition } from "./rail-registry";
import { assertRailPeriod } from "./rail-definition";
import {
  DOCTOR_JOURNAL_TAIL_BYTES,
  InjectedCrash,
  LEDGER_LEASE_HELD_STOP,
  NOOP_RECEIPT_HEARTBEAT_S,
  RUN_RECEIPT_JOURNAL_MAX_BYTES,
  RUN_RECEIPTS_PATH,
  emptyRunTotals,
  type CrashPoint,
  type RunReceipt,
  type RunExecution,
  type RunScheduleTransition,
  type RunStatus,
  type CanonQuarantineNotice,
} from "./types";

const RUN_STATUSES = new Set(["ok", "degraded", "stopped", "failed"]);

export function runReceiptsPath(vaultPath: string): string {
  return join(vaultPath, RUN_RECEIPTS_PATH);
}

function quarantineNotices(value: unknown): { canon_quarantined?: CanonQuarantineNotice[] } {
  if (!Array.isArray(value) || value.length === 0 || value.length > 10_000) return {};
  const notices: CanonQuarantineNotice[] = [];
  for (const item of value) {
    if (!isPlainObject(item) || Object.keys(item).sort().join() !== "attempts,handle,path,until" ||
        typeof item.handle !== "string" || !/^[0-9a-f]{32}$/.test(item.handle) || item.path !== `auto/world/${item.handle}.md` ||
        typeof item.attempts !== "number" || !Number.isSafeInteger(item.attempts) || item.attempts < 3 ||
        typeof item.until !== "string" || !Number.isFinite(Date.parse(item.until)) || new Date(item.until).toISOString() !== item.until) return {};
    notices.push({ handle: item.handle, path: item.path as string, attempts: item.attempts, until: item.until });
  }
  return { canon_quarantined: notices };
}

/** A display marker cannot recover the original model reference identity. */
export function isRedactedModelReference(reference: string): boolean {
  return reference.includes("[redacted]") || reference.includes("[path]");
}

export function readModelReferenceDigest(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : undefined;
}

export function parseRunExecution(value: unknown): RunExecution | undefined {
  if (!isPlainObject(value) || typeof value["instance_id"] !== "string" ||
      value["instance_id"].length === 0 || value["instance_id"].length > 128 ||
      !Number.isSafeInteger(value["pid"]) || Number(value["pid"]) <= 0 ||
      typeof value["boot_id"] !== "string" || value["boot_id"].length === 0 || value["boot_id"].length > 128 ||
      (typeof value["trigger"] !== "string" || !["scheduled", "manual", "once"].includes(value["trigger"])) ||
      (value["due_at"] !== null && (typeof value["due_at"] !== "string" || !Number.isFinite(Date.parse(value["due_at"]))))) return undefined;
  if (value["trigger"] === "scheduled" && value["due_at"] === null) return undefined;
  return { instance_id: value["instance_id"], pid: Number(value["pid"]), boot_id: value["boot_id"],
    trigger: value["trigger"] as RunExecution["trigger"], due_at: value["due_at"] as string | null };
}

function parseTransition(value: unknown): RunScheduleTransition | undefined {
  if (!isPlainObject(value) || Object.keys(value).sort().join() !== "brief_hour,next_run_at,period_s,previous_due_at" ||
      !Number.isSafeInteger(value["period_s"]) || Number(value["period_s"]) <= 0 ||
      (value["brief_hour"] !== null && (!Number.isInteger(value["brief_hour"]) || Number(value["brief_hour"]) < 0 || Number(value["brief_hour"]) > 23))) return undefined;
  const validDate = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
  if (!validDate(value["next_run_at"]) || (value["previous_due_at"] !== null && !validDate(value["previous_due_at"]))) return undefined;
  return { previous_due_at: value["previous_due_at"] as string | null, next_run_at: value["next_run_at"] as string,
    period_s: Number(value["period_s"]), brief_hour: value["brief_hour"] as number | null };
}

function parsePrefiltered(value: unknown): Record<string, number> | undefined {
  if (!isPlainObject(value)) return undefined;
  const counts = Object.entries(value).filter(
    (entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]) && entry[1] > 0,
  );
  return counts.length === 0 ? undefined : Object.fromEntries(counts);
}

/** Internal normalizer used by the content-digest observer as well as storage. */
export function parseRunReceipt(value: unknown): RunReceipt | null {
  if (!isPlainObject(value)) return null;
  if (typeof value["run_id"] !== "string" || value["run_id"].length === 0) {
    return null;
  }
  if (typeof value["rail"] !== "string") return null;
  if (typeof value["started_at"] !== "string") return null;
  if (typeof value["finished_at"] !== "string") return null;
  if (
    typeof value["status"] !== "string" ||
    !RUN_STATUSES.has(value["status"])
  ) {
    return null;
  }
  const totals = emptyRunTotals();
  const model = isPlainObject(value["model"]) ? value["model"] : {};
  const diagnostic = readProducerDiagnostic(model["diagnostic"]);
  const consolidation = parseConsolidationRunReport(value["consolidation"]);
  const modelRefDigest = readModelReferenceDigest(model["model_ref_sha256"]);
  const retrieval = isPlainObject(value["retrieval"]) ? value["retrieval"] : {};
  const oversized = isPlainObject(value["oversized"]) ? value["oversized"] : null;
  const execution = parseRunExecution(value["execution"]);
  const syncMode = value["sync_mode"];
  if (syncMode !== undefined && (syncMode !== "canon-only" || value["rail"] !== "sync" ||
      execution?.trigger !== "manual" || value["schedule_transition"] !== undefined)) {
    throw new Error("invalid receipt sync mode");
  }
  const prefiltered = parsePrefiltered(value["records_prefiltered"]);
  const transition = parseTransition(value["schedule_transition"]);
  if (value["schedule_transition"] !== undefined && transition === undefined) throw new Error("invalid receipt schedule transition");
  return {
    ...(execution === undefined ? {} : { execution }),
    ...(syncMode === undefined ? {} : { sync_mode: syncMode }),
    ...(consolidation === undefined ? {} : { consolidation }),
    ...(transition === undefined ? {} : { schedule_transition: transition }),
    run_id: value["run_id"],
    rail: value["rail"],
    started_at: value["started_at"],
    finished_at: value["finished_at"],
    status: value["status"] as RunStatus,
    stopped: typeof value["stopped"] === "string" ? value["stopped"] : null,
    events_synced: numberOr(value["events_synced"], totals.events_synced),
    events_stored: numberOr(value["events_stored"], totals.events_stored),
    events_duplicate: numberOr(value["events_duplicate"], totals.events_duplicate),
    events_self_skipped: numberOr(
      value["events_self_skipped"],
      totals.events_self_skipped,
    ),
    ...(value["has_more"] === true ? { has_more: true as const } : {}),
    claims_extracted: numberOr(value["claims_extracted"], totals.claims_extracted),
    claims_written: numberOr(value["claims_written"], totals.claims_written),
    ...(typeof value["claims_written_extracted"] === "number" && Number.isFinite(value["claims_written_extracted"])
      ? { claims_written_extracted: value["claims_written_extracted"] }
      : {}),
    claims_deduped: numberOr(value["claims_deduped"], totals.claims_deduped),
    claims_superseded: numberOr(
      value["claims_superseded"],
      totals.claims_superseded,
    ),
    claims_rejected: isPlainObject(value["claims_rejected"])
      ? Object.fromEntries(
          Object.entries(value["claims_rejected"]).filter(
            (entry): entry is [string, number] => typeof entry[1] === "number",
          ),
        )
      : {},
    ...(isPlainObject(value["claims_skipped"]) && Object.keys(value["claims_skipped"]).length > 0
      ? {
          claims_skipped: Object.fromEntries(
            Object.entries(value["claims_skipped"]).filter(
              (entry): entry is [string, number] =>
                Number.isSafeInteger(entry[1]) && (entry[1] as number) > 0,
            ),
          ),
        }
      : {}),
    ...(typeof value["records_skipped"] === "number" && Number.isFinite(value["records_skipped"])
      ? { records_skipped: value["records_skipped"] }
      : {}),
    ...(prefiltered === undefined ? {} : { records_prefiltered: prefiltered }),
    ...(typeof value["pages_repaired"] === "number" && Number.isFinite(value["pages_repaired"])
      ? { pages_repaired: value["pages_repaired"] }
      : {}),
    ...(typeof value["captures_skipped"] === "number" && Number.isFinite(value["captures_skipped"])
      ? { captures_skipped: value["captures_skipped"] }
      : {}),
    canon_writes: numberOr(value["canon_writes"], totals.canon_writes),
    canon_reverts: numberOr(value["canon_reverts"], totals.canon_reverts),
    model: {
      ...(diagnostic === undefined ? {} : { diagnostic }),
      ...(modelRefDigest === undefined ? {} : { model_ref_sha256: modelRefDigest }),
      ...(model["usage_unknown"] === true ? { usage_unknown: true } : {}),
      ...(typeof model["answered"] === "number" && Number.isFinite(model["answered"]) ? { answered: model["answered"] } : {}),
      ...(typeof model["consecutive_rejections"] === "number" && Number.isSafeInteger(model["consecutive_rejections"]) && model["consecutive_rejections"] > 0
        && typeof model["last_rejection_rule"] === "string" && model["last_rejection_rule"].length <= 64
        ? { consecutive_rejections: model["consecutive_rejections"], last_rejection_rule: model["last_rejection_rule"] } : {}),
      ...(model["last_request"] === "answered" || model["last_request"] === "failed" ? { last_request: model["last_request"] } : {}),
      calls: numberOr(model["calls"], 0),
      input_tokens: numberOr(model["input_tokens"], 0),
      output_tokens: numberOr(model["output_tokens"], 0),
      ...redactedOf(model["redacted"]),
      unavailable: numberOr(model["unavailable"], 0),
      wall_ms: numberOr(model["wall_ms"], 0),
      model_ref: typeof model["model_ref"] === "string" ? model["model_ref"] : null,
    },
    ...(oversized === null ? {} : {
      oversized: { segments: numberOr(oversized["segments"], 0), skipped: numberOr(oversized["skipped"], 0) },
    }),
    retrieval: {
      upserts: numberOr(retrieval["upserts"], 0),
      removals: numberOr(retrieval["removals"], 0),
      pending_ops: numberOr(retrieval["pending_ops"], 0),
      degraded: Array.isArray(retrieval["degraded"])
        ? retrieval["degraded"].filter((item): item is string => typeof item === "string")
        : [],
    },
    budget: isPlainObject(value["budget"])
      ? Object.fromEntries(
          Object.entries(value["budget"]).flatMap(([name, used]) => {
            if (!isPlainObject(used)) return [];
            if (typeof used["used"] !== "number" || typeof used["limit"] !== "number") {
              return [];
            }
            return [[name, { used: used["used"], limit: used["limit"] }]];
          }),
        )
      : {},
    errors: Array.isArray(value["errors"])
      ? value["errors"]
          .filter((item): item is string => typeof item === "string")
          .map(redactReceiptText)
      : [],
    ...quarantineNotices(value["canon_quarantined"]),
  };
}

/** Stable known receipt content: normalizes omitted defaults and object key order. */
export function canonicalReceiptContent(value: unknown): string {
  const receipt = parseRunReceipt(value);
  if (receipt === null) throw new Error("invalid run receipt content");
  // Already-persisted diagnostics are redacted. Hash exact supplied error text
  // rather than collapsing distinct malformed diagnostics through redaction.
  const content = { ...receipt, errors: isPlainObject(value) ? value["errors"] ?? receipt.errors : receipt.errors };
  return JSON.stringify(content, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Known redaction kinds with positive counts; absent on receipts from before the scrubber. */
function redactedOf(value: unknown): { redacted?: Record<string, number> } {
  if (!isPlainObject(value)) return {};
  const counts = Object.fromEntries(REDACTION_KINDS.flatMap(kind => {
    const count = value[kind];
    return typeof count === "number" && Number.isFinite(count) && count > 0 ? [[kind, count]] : [];
  }));
  return Object.keys(counts).length === 0 ? {} : { redacted: counts };
}

/** Select the newest matching receipts, then return them in chronological order. */
export function listRunReceipts(
  db: Database,
  options: { rail?: string; since?: string; limit?: number } = {},
): RunReceipt[] {
  if (!tableExists(db, "run_receipts")) return [];
  const limit = options.limit ?? 10_000;
  const rows =
    options.rail !== undefined && options.since !== undefined
      ? db
          .query<{ report: string }, [string, string, number]>(
            `SELECT report FROM run_receipts
              WHERE rail = ? AND finished_at >= ?
              ORDER BY finished_at DESC, run_id DESC
              LIMIT ?`,
          )
          .all(options.rail, options.since, limit)
      : options.rail !== undefined
        ? db
            .query<{ report: string }, [string, number]>(
              `SELECT report FROM run_receipts
                WHERE rail = ?
                ORDER BY finished_at DESC, run_id DESC
                LIMIT ?`,
            )
            .all(options.rail, limit)
        : options.since !== undefined
          ? db
              .query<{ report: string }, [string, number]>(
                `SELECT report FROM run_receipts
                  WHERE finished_at >= ?
                  ORDER BY finished_at DESC, run_id DESC
                  LIMIT ?`,
              )
              .all(options.since, limit)
          : db
              .query<{ report: string }, [number]>(
                `SELECT report FROM run_receipts
                  ORDER BY finished_at DESC, run_id DESC
                  LIMIT ?`,
              )
              .all(limit);
  return rows
    .reverse()
    .map((row) => {
      try {
        return parseRunReceipt(JSON.parse(row.report));
      } catch {
        return null;
      }
    })
    .filter((receipt): receipt is RunReceipt => receipt !== null);
}

export interface ModelRunHistory {
  /** Chronological candidates; null retains the position of an unreadable receipt. */
  readonly receipts: (RunReceipt | null)[];
  readonly truncated: boolean;
}

/** LIMIT applies before report parsing, using the rail/time/run-id index. */
const MODEL_RUN_HISTORY_SQL = `SELECT report, run_id, finished_at FROM run_receipts
  WHERE rail = 'sync' AND finished_at >= ?
  ORDER BY finished_at DESC, run_id DESC LIMIT ?`;

/** A bounded raw sync window; identity and outcome classification happen after normalization. */
export function readModelRunHistory(db: Database, since: string, limit = 10_000): ModelRunHistory {
  if (!tableExists(db, "run_receipts")) return { receipts: [], truncated: false };
  const rows = db.query<{ report: string; run_id: string; finished_at: string }, [string, number]>(
    MODEL_RUN_HISTORY_SQL,
  ).all(since, limit + 1);
  return {
    truncated: rows.length > limit,
    receipts: rows.slice(0, limit).reverse().map(row => {
      try {
        const receipt = parseRunReceipt(JSON.parse(row.report));
        // Keep an unknown position rather than letting malformed selected
        // history make an earlier success appear to be the latest attempt.
        return receipt?.rail === "sync" && receipt.run_id === row.run_id && receipt.finished_at === row.finished_at ? receipt : null;
      } catch { return null; }
    }),
  };
}

/** Newest embed-backfill runs `readEmbeddingReceipts` looks through: a day at the default period. */
const EMBEDDING_SCAN_ROWS = 1_500;

/**
 * The newest embed-backfill runs that embedded something, found among the
 * newest `EMBEDDING_SCAN_ROWS` runs. The rail runs every minute and most runs
 * embed nothing, so a window of newest runs would lose the measurement; the
 * filter runs in SQLite and only `limit` rows are parsed.
 */
export function readEmbeddingReceipts(db: Database, since: string, limit: number): RunReceipt[] {
  if (!tableExists(db, "run_receipts")) return [];
  return db
    .query<{ report: string }, [string, number]>(
      `SELECT report FROM (
         SELECT report, finished_at, run_id FROM run_receipts
          WHERE rail = 'embed-backfill' AND status = 'ok' AND finished_at >= ?
          ORDER BY finished_at DESC, run_id DESC LIMIT ${EMBEDDING_SCAN_ROWS})
        WHERE json_extract(report, '$.retrieval.upserts') > 0
        ORDER BY finished_at DESC, run_id DESC LIMIT ?`,
    )
    .all(since, limit)
    .reverse()
    .flatMap((row) => {
      try {
        const receipt = parseRunReceipt(JSON.parse(row.report));
        return receipt === null ? [] : [receipt];
      } catch { return []; }
    });
}

export function getRunReceipt(db: Database, runId: string): RunReceipt | null {
  if (!tableExists(db, "run_receipts")) return null;
  const row = db
    .query<{ report: string }, [string]>(
      "SELECT report FROM run_receipts WHERE run_id = ?",
    )
    .get(runId);
  if (row === undefined || row === null) return null;
  try {
    return parseRunReceipt(JSON.parse(row.report));
  } catch {
    return null;
  }
}

/** The journal's receipts; with `tailBytes`, only those in the newest that many bytes. */
export function readRunReceiptsLog(vaultPath: string, tailBytes?: number): RunReceipt[] {
  const path = runReceiptsPath(vaultPath);
  if (!existsSync(path)) return [];
  return readJournalText(path, tailBytes)
    .split("\n")
    .flatMap((line) => {
      if (line.trim().length === 0) return [];
      let value: unknown;
      try { value = JSON.parse(line); } catch { return []; }
      try {
        const parsed = parseRunReceipt(value);
        return parsed === null ? [] : [parsed];
      } catch (error) {
        // Inspection ignores invalid tail entries; recovery still fails closed
        // on invalid schedule transitions rather than silently losing them.
        if (tailBytes === undefined) throw error;
        return [];
      }
    });
}

function readJournalText(path: string, tailBytes: number | undefined): string {
  if (tailBytes === undefined) return readFileSync(path, "utf8");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return "";
    const size = stat.size;
    const buffer = Buffer.alloc(Math.min(size, tailBytes));
    const offset = Math.max(0, size - tailBytes);
    const count = readSync(fd, buffer, 0, buffer.length, offset);
    const text = buffer.subarray(0, count).toString("utf8");
    if (offset === 0) return text;
    // The window starts mid-line; drop the partial first line.
    const firstBreak = text.indexOf("\n");
    return firstBreak === -1 ? "" : text.slice(firstBreak + 1);
  } finally {
    closeSync(fd);
  }
}

/** Bounded, validated journal runs still awaiting SQLite publication. Persisted ids win. */
export function readPendingRunReceipts(db: Database, vaultPath: string): RunReceipt[] {
  const pending = new Map<string, RunReceipt>();
  const persisted = tableExists(db, "run_receipts")
    ? db.query<{ present: number }, [string]>("SELECT 1 AS present FROM run_receipts WHERE run_id = ?")
    : null;
  const validTime = (value: string): boolean => Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().replace(".000Z", "Z") === value.replace(".000Z", "Z");
  for (const receipt of readRunReceiptsLog(vaultPath, DOCTOR_JOURNAL_TAIL_BYTES)) {
    if (!isRailId(receipt.rail) || receipt.run_id.length > 128 ||
        !validTime(receipt.started_at) || !validTime(receipt.finished_at) ||
        receipt.finished_at < receipt.started_at || persisted?.get(receipt.run_id)) continue;
    // Repeated journal ids are one run. Recovery remains responsible for conflicts.
    if (!pending.has(receipt.run_id)) pending.set(receipt.run_id, receipt);
  }
  return [...pending.values()];
}

function appendJsonl(vaultPath: string, receipt: RunReceipt): void {
  const path = runReceiptsPath(vaultPath);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  appendFileSync(path, `${JSON.stringify(receipt)}\n`, { mode: 0o600 });
}

/** A repair batch has committed; its rail receipt still needs journal publication. */
export const CAPTURE_REPAIR_RECEIPT_PENDING = "capture-repair:receipt-pending";

/** Called inside the claim batch transaction. No filesystem effect precedes commit. */
export function stageCaptureRepairReceipt(db: Database, receipt: RunReceipt): void {
  if (!db.inTransaction || receipt.stopped !== CAPTURE_REPAIR_RECEIPT_PENDING ||
      receipt.rail !== "doctor-sweep" || !(receipt.captures_skipped! > 0)) {
    throw new Error("invalid capture repair progress");
  }
  const existing = getRunReceipt(db, receipt.run_id);
  if (existing !== null && (existing.stopped !== CAPTURE_REPAIR_RECEIPT_PENDING ||
      existing.captures_skipped! >= receipt.captures_skipped!)) throw new Error("conflicting capture repair progress");
  db.query(`INSERT INTO run_receipts (run_id, rail, started_at, finished_at, status, stopped, report)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(run_id) DO UPDATE SET report=excluded.report`)
    .run(receipt.run_id, receipt.rail, receipt.started_at, receipt.finished_at, receipt.status, receipt.stopped, JSON.stringify(receipt));
}

function insertReceiptRow(db: Database, receipt: RunReceipt): void {
  db.transaction(() => {
    const raw = db.query<{ report: string }, [string]>("SELECT report FROM run_receipts WHERE run_id = ?").get(receipt.run_id);
    const existing = getRunReceipt(db, receipt.run_id);
    if (raw !== null && raw !== undefined && existing === null) throw new Error("invalid existing run receipt");
    if (existing?.stopped === CAPTURE_REPAIR_RECEIPT_PENDING && receipt.stopped !== CAPTURE_REPAIR_RECEIPT_PENDING) {
      if (receipt.rail !== existing.rail || receipt.started_at !== existing.started_at ||
          receipt.captures_skipped !== existing.captures_skipped) throw new Error("conflicting capture repair receipt");
      // Replacing only this staged receipt and applying its schedule is atomic.
      db.query("DELETE FROM run_receipts WHERE run_id = ?").run(receipt.run_id);
    } else if (existing !== null && canonicalReceiptContent(existing) !== canonicalReceiptContent(receipt)) throw new Error("conflicting run receipt");
    if (existing !== null && existing.stopped !== CAPTURE_REPAIR_RECEIPT_PENDING) return;
    applyScheduleTransition(db, receipt);
    db.query(
      `INSERT INTO run_receipts
         (run_id, rail, started_at, finished_at, status, stopped, report)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      receipt.run_id,
      receipt.rail,
      receipt.started_at,
      receipt.finished_at,
      receipt.status,
      receipt.stopped,
      JSON.stringify(receipt),
    );
    if (tableExists(db, "extract_usage")) db.query("DELETE FROM extract_usage WHERE run_id = ?").run(receipt.run_id);
  }).immediate();
}

function redactReceipt(receipt: RunReceipt): RunReceipt {
  const { diagnostic: rawDiagnostic, model_ref_sha256: rawDigest, ...model } = receipt.model;
  const diagnostic = readProducerDiagnostic(rawDiagnostic);
  const reference = model.model_ref;
  // Hash the original reference before redaction. Recovered historical display
  // text cannot invent a stable identity; preserve a prior valid digest only.
  const modelRefDigest = reference !== null && !isRedactedModelReference(reference)
    ? sha256Hex(reference) : readModelReferenceDigest(rawDigest);
  return {
    ...receipt,
    errors: receipt.errors.map(redactReceiptText),
    model: {
      ...model,
      ...(diagnostic === undefined ? {} : { diagnostic }),
      ...(modelRefDigest === undefined ? {} : { model_ref_sha256: modelRefDigest }),
      model_ref: reference === null ? null : redactReceiptText(reference),
    },
  };
}

/** The UTC hour a rail's due slot is pinned to, or null for a rail that runs on a fixed period. */
function slotHour(vaultPath: string, rail: string): number | null {
  const pinned = railDefinition(rail)?.slot_hour;
  return pinned === undefined ? null : pinned(loadServeConfig(vaultPath));
}

/** Attach the compare-and-advance intent for the rail's next due slot. */
function withScheduleTransition(db: Database, vaultPath: string, receipt: RunReceipt): RunReceipt {
  // A skipped pass leaves its rail due: the daemon retries it with backoff.
  if (!isRailId(receipt.rail) || receipt.stopped === LEDGER_LEASE_HELD_STOP || receipt.sync_mode !== undefined) return receipt;
  const row = db.query<{ next_run_at: string | null; period_s: number }, [string]>("SELECT next_run_at,period_s FROM schedules WHERE rail=?").get(receipt.rail);
  if (row === null) return receipt;
  const scheduled = receipt.execution?.trigger === "scheduled";
  const previous = row.next_run_at;
  // If an in-pass recovery receipt already advanced `schedules.next_run_at`
  // away from this scheduled run's `due_at`, omit the transition instead of
  // appending a self-contradictory receipt that poisons journal recovery.
  if (scheduled && previous !== null && previous !== receipt.execution!.due_at) return receipt;
  const briefHour = slotHour(vaultPath, receipt.rail);
  const next = nextScheduleSlot(scheduled ? receipt.execution!.due_at! : receipt.finished_at, row.period_s, briefHour);
  return { ...receipt, schedule_transition: { previous_due_at: previous, next_run_at: next, period_s: row.period_s, brief_hour: briefHour } };
}

/** A run that changed nothing, reported nothing and failed at nothing. */
export function isNoopReceipt(receipt: RunReceipt): boolean {
  const counters = [
    receipt.events_synced, receipt.events_stored, receipt.events_duplicate, receipt.events_self_skipped,
    receipt.claims_extracted, receipt.claims_written, receipt.claims_deduped, receipt.claims_superseded,
    receipt.records_skipped ?? 0, receipt.captures_skipped ?? 0, receipt.canon_writes, receipt.canon_reverts,
    receipt.model.calls, receipt.model.unavailable, receipt.model.input_tokens, receipt.model.output_tokens,
    receipt.retrieval.upserts, receipt.retrieval.removals, receipt.retrieval.pending_ops,
  ];
  return receipt.sync_mode === undefined && receipt.status === "ok" && receipt.stopped === null && receipt.errors.length === 0 &&
    receipt.oversized === undefined && receipt.retrieval.degraded.length === 0 &&
    receipt.has_more === undefined && receipt.records_prefiltered === undefined &&
    Object.keys(receipt.claims_rejected).length === 0 && Object.keys(receipt.claims_skipped ?? {}).length === 0 && counters.every((count) => count === 0);
}

/**
 * Coalesce a scheduled no-op run into its rail's last no-op receipt: the schedule
 * still advances, but the journal gains a receipt only for the first idle run
 * after activity and then at most once per heartbeat. Returns true when the
 * receipt was not persisted. Manual and once runs, a rail that writes an
 * artifact (the brief's page) and every non-idle run always persist.
 */
export function coalesceNoopReceipt(db: Database, vaultPath: string, receipt: RunReceipt): boolean {
  if (railDefinition(receipt.rail)?.artifact !== undefined || railDefinition(receipt.rail)?.retain_receipt === true || receipt.execution?.trigger !== "scheduled" || !isNoopReceipt(receipt)) return false;
  const row = db.query<{ report: string }, [string]>(
    "SELECT report FROM run_receipts WHERE rail = ? ORDER BY finished_at DESC, run_id DESC LIMIT 1",
  ).get(receipt.rail);
  let last: RunReceipt | null = null;
  try { last = row === null ? null : parseRunReceipt(JSON.parse(row.report)); } catch { last = null; }
  if (last === null || !isNoopReceipt(last) ||
      Date.parse(receipt.finished_at) - Date.parse(last.finished_at) >= NOOP_RECEIPT_HEARTBEAT_S * 1000) return false;
  db.transaction(() => applyScheduleTransition(db, withScheduleTransition(db, vaultPath, receipt))).immediate();
  return true;
}

export function persistRunReceipt(
  db: Database,
  vaultPath: string,
  receipt: RunReceipt,
  options: { crashAfter?: CrashPoint; artifactPath?: string; advanceSchedule?: boolean } = {},
): void {
  receipt = redactReceipt(receipt);
  if (options.advanceSchedule !== false) receipt = withScheduleTransition(db, vaultPath, receipt);
  else {
    // A denied attempt records its audit result without claiming the active slot.
    const { schedule_transition: _transition, ...audit } = receipt;
    receipt = audit;
  }
  if (options.artifactPath !== undefined) {
    mkdirSync(dirname(options.artifactPath), { recursive: true, mode: 0o700 });
    if (!existsSync(options.artifactPath)) {
      writeFileSync(options.artifactPath, `${receipt.run_id}\n`, { mode: 0o600 });
    }
  }
  if (options.crashAfter === "after-file") {
    throw new InjectedCrash("after-file");
  }
  appendJsonl(vaultPath, receipt);
  if (options.crashAfter === "after-jsonl") {
    throw new InjectedCrash("after-jsonl");
  }
  insertReceiptRow(db, receipt);
  if (options.crashAfter === "after-db") {
    throw new InjectedCrash("after-db");
  }
}

/** Advance the intended slot, never the late completion baseline. */
export function nextScheduleSlot(at: string, periodSeconds: number, briefHour: number | null): string {
  assertRailPeriod(periodSeconds);
  const next = new Date(at);
  if (briefHour === null) return new Date(next.getTime() + periodSeconds * 1000).toISOString();
  next.setUTCHours(briefHour, 0, 0, 0);
  if (next.getTime() <= Date.parse(at)) next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString();
}

function applyScheduleTransition(db: Database, receipt: RunReceipt): void {
  const transition = receipt.schedule_transition;
  if (transition === undefined) return; // Legacy records have no recoverable slot intent.
  if (parseTransition(transition) === undefined) throw new Error("invalid receipt schedule transition");
  const row = db.query<{ period_s: number; next_run_at: string | null; last_run_at: string | null }, [string]>("SELECT period_s,next_run_at,last_run_at FROM schedules WHERE rail=?").get(receipt.rail);
  // The persisted policy survives removal or replacement of the definition.
  const briefHour = transition.brief_hour;
  const scheduled = receipt.execution?.trigger === "scheduled";
  if (row === null || row.period_s !== transition.period_s ||
      (scheduled && transition.previous_due_at !== null && transition.previous_due_at !== receipt.execution!.due_at) ||
      transition.next_run_at !== nextScheduleSlot(scheduled ? receipt.execution!.due_at! : receipt.finished_at, transition.period_s, briefHour)) throw new Error("conflicting receipt schedule policy");
  if (row.next_run_at === transition.previous_due_at) {
    db.query("UPDATE schedules SET last_run_at=?,next_run_at=? WHERE rail=? AND next_run_at IS ?").run(receipt.finished_at, transition.next_run_at, receipt.rail, transition.previous_due_at);
  } else {
    throw new Error("conflicting receipt due slot");
  }
}

/**
 * Replay the JSONL journal into `run_receipts`. A kill after the append and
 * before the row leaves an orphan the next start completes; a row that
 * already exists is ignored.
 */
export function recoverRunJournal(db: Database, vaultPath: string, activeRunIds: ReadonlySet<string> = new Set()): string[] {
  const recovered: string[] = [];
  for (const receipt of readRunReceiptsLog(vaultPath)) {
    const existing = getRunReceipt(db, receipt.run_id);
    insertReceiptRow(db, receipt);
    if (existing === null || existing.stopped === CAPTURE_REPAIR_RECEIPT_PENDING) recovered.push(receipt.run_id);
  }
  // A repair may stop before JSONL publication. Its committed progress row is
  // the outbox, so restart publishes the same run identity and count once.
  if (!tableExists(db, "run_receipts")) return recovered;
  const pending = db.query<{ run_id: string }, [string]>(
    "SELECT run_id FROM run_receipts WHERE stopped = ? ORDER BY run_id LIMIT 100",
  ).all(CAPTURE_REPAIR_RECEIPT_PENDING);
  if (pending.length > 0) {
    try {
      withVaultMutationSync({ db, vault_path: vaultPath }, () => {
        for (const row of pending) {
          // Re-read under the lock: another recovery may have published it.
          const receipt = getRunReceipt(db, row.run_id);
          if (receipt === null) throw new Error("invalid capture repair receipt");
          if (receipt.stopped !== CAPTURE_REPAIR_RECEIPT_PENDING || activeRunIds.has(row.run_id) ||
              (receipt.execution !== undefined && receipt.execution.boot_id === readBootId() &&
               receipt.execution.pid !== process.pid && pidAlive(receipt.execution.pid))) continue;
          persistRunReceipt(db, vaultPath, { ...receipt, status: "failed", stopped: null,
            errors: ["capture repair interrupted before receipt publication"] });
          recovered.push(row.run_id);
        }
      });
    } catch (error) {
      if (!(error instanceof VaultMutationError) || error.code !== "writer_busy") throw error;
      // The durable progress remains until the next recovery gets the writer.
    }
  }
  return recovered;
}

/**
 * Bound the receipt journal by age and size. Receipts older than `cutoff` go,
 * then the oldest survivors go until the journal fits `maxBytes`, but the newest
 * valid in-window receipt always stays. The newest weekly verification also
 * stays: if the two mandatory receipts cannot fit, those two alone may exceed
 * the byte cap, just as one oversized newest receipt could before.
 * Replay plans and settlements retain their exact report evidence at every
 * lineage depth, including completed operations. Mandatory replay history is
 * bounded to 4096 reports and 8 MiB; excess refuses before touching file or DB.
 * The surviving rows replace the JSONL file
 * atomically before the dropped rows are deleted, so a crash between the two
 * leaves at worst rows the journal no longer names, never journal rows the
 * ledger cannot replay.
 */
export function pruneRunReceipts(
  db: Database,
  vaultPath: string,
  cutoff: string,
  maxBytes: number = RUN_RECEIPT_JOURNAL_MAX_BYTES,
): { deleted: number; rewritten: number } {
  const before = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM run_receipts").get()?.n ?? 0;
  // A weekly verification can outlive the journal's seven-day window. Retain
  // exactly its newest result so doctor can report a stale failure honestly.
  const latestVerification = listRunReceipts(db, { rail: "verify-world", limit: 1 })[0];
  const retainedVerification = latestVerification === undefined ? null : JSON.stringify(latestVerification);
  const rows = db
    .query<{ run_id: string; report: string }, [string, string]>(
      "SELECT run_id, report FROM run_receipts WHERE finished_at >= ? AND stopped IS NOT ? ORDER BY finished_at DESC, run_id DESC",
    )
    .all(cutoff, CAPTURE_REPAIR_RECEIPT_PENDING);
  const replayProtected = tableExists(db, "extract_replay_receipts") && tableExists(db, "extract_segment_settlements")
    ? `(run_id IN (SELECT json_extract(plan,'$.old_run_id') FROM extract_replay_receipts)
        OR run_id IN (SELECT run_id FROM extract_segment_settlements WHERE replay_operation_id IS NOT NULL))` : "0";
  const replaySize = db.query<{ n: number; bytes: number }, []>(`SELECT count(*) AS n,coalesce(sum(octet_length(report)+1),0) AS bytes
    FROM run_receipts WHERE ${replayProtected}`).get()!;
  if (replaySize.n > 4096 || replaySize.bytes > RUN_RECEIPT_JOURNAL_MAX_BYTES) throw new Error("replay run receipts exceed journal retention bound");
  const replayRows = db.query<{ run_id: string; report: string }, []>(`SELECT run_id,report FROM run_receipts WHERE ${replayProtected} ORDER BY finished_at,run_id`).all();
  const replayIds = new Set(replayRows.map(row => row.run_id));
  for (const row of replayRows) {
    let valid = false;
    try { valid = parseRunReceipt(JSON.parse(row.report)) !== null; } catch { valid = false; }
    if (!valid) throw new Error("replay run receipt invalid");
  }
  const kept: string[] = [];
  let bytes = replaySize.bytes + (retainedVerification === null || replayIds.has(latestVerification!.run_id) ? 0 : Buffer.byteLength(retainedVerification) + 1);
  for (const row of rows) {
    if (row.run_id === latestVerification?.run_id || replayIds.has(row.run_id)) continue;
    let valid = false;
    try { valid = parseRunReceipt(JSON.parse(row.report)) !== null; } catch { valid = false; }
    if (!valid) continue;
    bytes += Buffer.byteLength(row.report) + 1;
    if (kept.length > 0 && bytes > maxBytes) break;
    kept.push(row.report);
  }
  kept.reverse();
  const oldestKept = kept.length === 0 ? null : (JSON.parse(kept[0]!) as { finished_at: string; run_id: string });
  if (retainedVerification !== null && !replayIds.has(latestVerification!.run_id)) {
    const index = kept.findIndex((report) => {
      const row = JSON.parse(report) as RunReceipt;
      return row.finished_at > latestVerification!.finished_at ||
        (row.finished_at === latestVerification!.finished_at && row.run_id > latestVerification!.run_id);
    });
    kept.splice(index < 0 ? kept.length : index, 0, retainedVerification);
  }
  kept.push(...replayRows.map(row => row.report));
  if (replayRows.length > 0) kept.sort((a, b) => {
    const left = JSON.parse(a) as RunReceipt, right = JSON.parse(b) as RunReceipt;
    return left.finished_at < right.finished_at ? -1 : left.finished_at > right.finished_at ? 1 : left.run_id < right.run_id ? -1 : left.run_id > right.run_id ? 1 : 0;
  });
  const path = runReceiptsPath(vaultPath);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const staged = `${path}.tmp`;
  const fd = openSync(staged, "w", 0o600);
  try {
    writeFileSync(fd, kept.map((report) => `${report}\n`).join(""));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(staged, path);
  db.transaction(() => {
    // A staged repair is an outbox record, never a published journal line.
    // Retention cannot erase it before its committed skips are receipted.
    if (oldestKept === null) db.query(`DELETE FROM run_receipts WHERE finished_at < ? AND stopped IS NOT ? AND run_id IS NOT ? AND NOT ${replayProtected}`)
      .run(cutoff, CAPTURE_REPAIR_RECEIPT_PENDING, latestVerification?.run_id ?? null);
    else db.query(`DELETE FROM run_receipts WHERE (finished_at < ? OR (finished_at = ? AND run_id < ?)) AND stopped IS NOT ? AND run_id IS NOT ? AND NOT ${replayProtected}`)
      .run(oldestKept.finished_at, oldestKept.finished_at, oldestKept.run_id, CAPTURE_REPAIR_RECEIPT_PENDING, latestVerification?.run_id ?? null);
  }).immediate();
  const after = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM run_receipts").get()?.n ?? 0;
  return { deleted: before - after, rewritten: kept.length };
}

/**
 * Receipts the journal names that the ledger lacks, among the newest
 * `DOCTOR_JOURNAL_TAIL_BYTES` of the file. An orphan is appended at the end
 * before its row is written, so the tail is where any live one sits; older
 * lines are the prune rail's to bound.
 */
export function orphanJournalReceipts(db: Database, vaultPath: string): string[] {
  const orphans: string[] = [];
  for (const receipt of readRunReceiptsLog(vaultPath, DOCTOR_JOURNAL_TAIL_BYTES)) {
    if (getRunReceipt(db, receipt.run_id) === null) {
      orphans.push(receipt.run_id);
    }
  }
  return orphans;
}
