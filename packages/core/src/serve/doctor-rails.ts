import type { Database } from "bun:sqlite";
import { countUnwrittenLiveClaims, oldestUnwrittenLiveClaimAt } from "../claims/store";
import { formatProducerDiagnostic } from "../producer/diagnostics";
import { sourcePolicyEpoch } from "../ledger/source-grants";
import { tableExists } from "../ledger/schema";
import { readExtractCursor } from "./extract";
import type { PendingWork } from "./rail-definition";
import { railDefinition } from "./rail-registry";
import {
  DEGRADED_STREAK,
  EMPTY_STREAK,
  EXTRACT_BACKLOG_CAP,
  LEDGER_LEASE_HELD_STOP,
  type ExtractionConfig,
  type RailDoctor,
  type RailId,
  type RunReceipt,
} from "./types";

/** Far enough ahead that every timestamp is before it: "now" for an as-of query. */
const NOW = "9999-12-31T23:59:59.999Z";
const REASON_CAP = 160;

const MIN_QUEUE_WINDOW = 2_048;
const EXTRACT_SOURCES = `SELECT g.source_key FROM source_grants g
 WHERE g.status = 'active' AND json_valid(g.policy)
   AND json_extract(g.policy, '$.egress') <> 'local_only'
   AND EXISTS (SELECT 1 FROM json_each(g.policy, '$.allowed_fields') f WHERE f.value = 'text')
   AND EXISTS (SELECT 1 FROM json_each(g.policy, '$.purposes') p WHERE p.value = 'extract')`;

/** What a rail can do, judged from ledger state and the model the vault is configured with. */
export interface WorkContext {
  readonly db: Database;
  /** Extraction and canon writing need a bound model; without one they are not the rail's work. */
  readonly model_configured: boolean;
  /** Only a configured embedding port gives embed-backfill work to do. */
  readonly embedding_configured: boolean;
}

/**
 * Events past the extract cursor that a granted source would send to a model,
 * counted up to `limit` and no further. `asOf` ignores events accepted later.
 * A vault with no source grants has no per-source policy. Serving passes
 * the caller's event predicates so hidden rows never consume the limit.
 */
export function extractBacklog(
  db: Database,
  limit: number,
  asOf: string = NOW,
  scope?: { clauses: string[]; bindings: (string | number)[]; prefilterBindings?: boolean },
  verifySource?: (key: string) => void,
): number {
  const cursor = readExtractCursor(db);
  const split = cursor?.indexOf("\t") ?? -1;
  const bounds = ["events.accepted_at <= ?1"];
  const bindings: (string | number)[] = [asOf];
  if (cursor !== null && split > 0 && split < cursor.length - 1) {
    bounds.push("(events.accepted_at, events.event_id) > (?2, ?3)");
    bindings.push(cursor.slice(0, split), cursor.slice(split + 1));
  }
  const hasBindings = tableExists(db, "source_event_bindings");
  const hasGrants = tableExists(db, "source_grants");
  const enforced = sourcePolicyEpoch(db) > 0;
  if (enforced && (!hasBindings || !hasGrants)) return 0;
  const range = bounds.join(" AND ");
  const clauses = ["events.deleted = 0", range];
  let candidates = "";
  if (enforced && verifySource && scope?.prefilterBindings && limit === EXTRACT_BACKLOG_CAP) {
    // Use the source index only on a long queue with a complete, bounded
    // set of eligible keys. Reuse the numbered time bounds in the probe.
    candidates = `candidates AS NOT MATERIALIZED (
      SELECT b.event_id FROM source_event_bindings b WHERE b.source_key IN (${EXTRACT_SOURCES})
      LIMIT ${EXTRACT_BACKLOG_CAP + 1}
    ), `;
    // This is a prefilter only. Damaged JSON must still reach the ordinary
    // predicates below, which can reject a row or fail the entire read.
    clauses.push(`CASE
      WHEN EXISTS (SELECT 1 FROM events WHERE ${range} LIMIT 1 OFFSET ${MIN_QUEUE_WINDOW - 1})
       AND NOT EXISTS (SELECT 1 FROM source_grants g WHERE g.status='active' AND
         CASE WHEN json_valid(g.policy) THEN json_type(g.policy, '$.purposes') IS NOT 'array'
           OR json_type(g.policy, '$.allowed_fields') IS NOT 'array' ELSE 1 END)
       AND NOT EXISTS (SELECT 1 FROM candidates LIMIT 1 OFFSET ${EXTRACT_BACKLOG_CAP})
      THEN events.event_id IN candidates OR NOT json_valid(events.subjects)
        OR NOT json_valid(events.attachments) OR NOT json_valid(events.metadata)
      ELSE 1 END`);
  }
  if (enforced) {
    clauses.push(`EXISTS (
      SELECT 1 FROM source_event_bindings b
       WHERE b.event_id = events.event_id AND b.source_key IN (${EXTRACT_SOURCES}))`);
  }
  if (scope !== undefined) {
    clauses.push(...scope.clauses);
    bindings.push(...scope.bindings);
  }
  if (enforced && verifySource) {
    // Limit only the admitted rows. An event beyond the health count's
    // own window can still witness backlog and must carry a real receipt.
    // A fixed LIMIT is cheaper on short tails. Only the prefiltered path
    // has a proven internal cap. Other limits stay bound parameters.
    const queueLimit = candidates ? EXTRACT_BACKLOG_CAP : "?";
    if (queueLimit === "?") bindings.push(limit);
    const groups = db.query<{ source_key: string; n: number }, (string | number)[]>(
      `WITH ${candidates}queue AS (SELECT events.event_id FROM events WHERE ${clauses.join(" AND ")} LIMIT ${queueLimit})
       SELECT b.source_key,count(*) AS n FROM queue q JOIN source_event_bindings b ON b.event_id=q.event_id
       GROUP BY b.source_key`,
    ).all(...bindings);
    let count = 0;
    for (const group of groups) {
      verifySource(group.source_key);
      count += group.n;
    }
    return count;
  }
  return db.query<{ n: number }, (string | number)[]>(
    `SELECT count(*) AS n FROM (
       SELECT 1 FROM events WHERE ${clauses.join(" AND ")} LIMIT ?
     )`,
  ).get(...bindings, limit)?.n ?? 0;
}

/** Connections with consent that no run has reached yet, so no checkpoint exists. */
function dueSources(db: Database, limit: number, asOf: string): number {
  if (!tableExists(db, "connections") || !tableExists(db, "checkpoints"))
    return 0;
  const consented =
    sourcePolicyEpoch(db) > 0 && tableExists(db, "source_grants")
      ? "AND EXISTS (SELECT 1 FROM source_grants g WHERE g.source_key = c.source_key AND g.status = 'active')"
      : "";
  return (
    db
      .query<{ n: number }, [string, number]>(
        `SELECT count(*) AS n FROM (
         SELECT 1 FROM connections c
          WHERE c.disconnected_at IS NULL AND c.connected_at <= ? ${consented}
            AND NOT EXISTS (SELECT 1 FROM checkpoints k
                             WHERE k.connector_id = c.connector_id AND k.source_key = c.source_key)
          LIMIT ?)`,
      )
      .get(asOf, limit)?.n ?? 0
  );
}

function retrievalOps(db: Database, limit: number, asOf: string): number {
  if (!tableExists(db, "retrieval_ops")) return 0;
  return (
    db
      .query<{ n: number }, [string, string, number]>(
        `SELECT count(*) AS n FROM (
         SELECT 1 FROM retrieval_ops
          WHERE created_at <= ? AND (state = 'pending' OR (done_at IS NOT NULL AND done_at > ?))
          LIMIT ?)`,
      )
      .get(asOf, asOf, limit)?.n ?? 0
  );
}

/** The creation time of the oldest unwritten live claim, scanned once per doctor pass. */
const oldestUnwritten = new WeakMap<WorkContext, string | null>();

/**
 * Sync work: sources no run has reached, and, with a bound model, the
 * extract backlog and unwritten claims. Counting unwritten claims scans every
 * live claim, so a caller that judges many past instants gets a 0/1 answer
 * from one scan of the oldest unwritten claim instead.
 */
export function syncPendingWork(context: WorkContext, limit: number, asOf: string): PendingWork {
  const { db } = context;
  const parts: [string, number][] = [["due sources", dueSources(db, limit, asOf)]];
  if (context.model_configured) {
    parts.push(["extract backlog", extractBacklog(db, Math.min(limit, EXTRACT_BACKLOG_CAP), asOf)]);
    let unwritten: number;
    if (asOf === NOW) unwritten = countUnwrittenLiveClaims(db, asOf);
    else {
      if (!oldestUnwritten.has(context)) oldestUnwritten.set(context, oldestUnwrittenLiveClaimAt(db));
      const since = oldestUnwritten.get(context) ?? null;
      unwritten = since !== null && since <= asOf ? 1 : 0;
    }
    parts.push(["unwritten claims", unwritten]);
  }
  return summarize(parts);
}

export function retrievalPendingWork(context: WorkContext, limit: number, asOf: string): PendingWork {
  return summarize([["pending retrieval ops", retrievalOps(context.db, limit, asOf)]]);
}

/** The rail reports its own backlog on each receipt; the ledger has none. */
export function embedPendingWork(context: WorkContext): PendingWork | null {
  return context.embedding_configured ? { count: 0, detail: "" } : null;
}

/**
 * Work waiting for a rail at `asOf`, up to `limit`, or null for a rail that
 * runs on a schedule and has no backlog to work down. Such rails (brief,
 * journal-prune, doctor-sweep, purge-sweep, and embed-backfill with no
 * embedding port) are judged by staleness and failure only: a run that changes
 * nothing is their normal outcome.
 */
export function pendingWork(
  context: WorkContext,
  rail: RailId,
  limit: number,
  asOf: string = NOW,
): PendingWork | null {
  const definition = railDefinition(rail);
  return definition?.expects_output === true ? definition.doctor(context, limit, asOf) : null;
}

function summarize(parts: readonly [string, number][]): PendingWork {
  const present = parts.filter(([, count]) => count > 0);
  return {
    count: present.reduce((sum, [, count]) => sum + count, 0),
    detail: present.map(([label, count]) => `${label} ${count}`).join(", "),
  };
}

/**
 * Rails run one at a time, so every rail can wait behind a sync pass. A
 * multi-request pass may take its time budget plus the request in flight; the
 * one-request pass is covered by the ordinary grace period.
 */
export function syncPassWait(extraction: ExtractionConfig): number {
  return extraction.max_calls_per_pass > 1 ? extraction.max_pass_seconds : 0;
}

export function ageSeconds(from: string | null, now: string): number | null {
  if (from === null) return null;
  const start = Date.parse(from);
  const end = Date.parse(now);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, Math.floor((end - start) / 1000));
}

/**
 * A run moved something forward. Extraction that answered but filed nothing new
 * (every draft deduplicated, or records passed over) still shrinks the backlog.
 */
function produced(receipt: RunReceipt): boolean {
  return (
    receipt.events_stored > 0 ||
    receipt.claims_extracted > 0 ||
    receipt.claims_deduped > 0 ||
    (receipt.records_skipped ?? 0) > 0 ||
    receipt.records_prefiltered !== undefined ||
    receipt.claims_written > 0 ||
    receipt.canon_writes > 0 ||
    receipt.retrieval.upserts > 0 ||
    receipt.retrieval.removals > 0
  );
}

/**
 * A degraded run that drained retrieval work is a catch-up pass, not a fault:
 * it applied records or removals, or left fewer pending operations than the
 * run before it. Bounded refresh passes end degraded until the backlog is gone.
 */
function madeProgress(
  receipt: RunReceipt,
  previous: RunReceipt | undefined,
): boolean {
  return (
    receipt.retrieval.upserts > 0 ||
    receipt.retrieval.removals > 0 ||
    (previous !== undefined &&
      receipt.retrieval.pending_ops < previous.retrieval.pending_ops)
  );
}

const cap = (text: string): string =>
  text.length > REASON_CAP ? `${text.slice(0, REASON_CAP)}…` : text;

/** Why a run ended badly, in the words its receipt already carries. */
function runErrors(receipt: RunReceipt): string[] {
  const reasons = [
    // A held-ledger stop carries its holder in its error, so the code alone is not the reason.
    ...(receipt.stopped === null || receipt.stopped === LEDGER_LEASE_HELD_STOP ? [] : [`stopped ${receipt.stopped}`]),
    ...receipt.errors,
    ...receipt.retrieval.degraded,
    ...(receipt.model.diagnostic === undefined
      ? []
      : [formatProducerDiagnostic(receipt.model.diagnostic)]),
  ];
  return [...new Set(reasons)];
}

/** The error most of these runs share; the newest wins a tie. */
function dominantError(runs: readonly RunReceipt[]): string | null {
  const counts = new Map<string, number>();
  for (const run of [...runs].reverse()) {
    for (const reason of runErrors(run))
      counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [reason, count] of counts) {
    if (count > bestCount) {
      best = reason;
      bestCount = count;
    }
  }
  return best;
}

/**
 * One rail's health from its own run receipts (`receipts`, oldest first) and
 * the ledger's pending work. A rail is down when it never ran, went stale,
 * last failed, keeps ending degraded or stopped without making progress, or
 * keeps running with work waiting and produces nothing. A rail with nothing to do is healthy however
 * many runs changed nothing. `doctor-sweep` reports the other checks' failures
 * as its own degradation, so its degraded runs are not a fault of the rail.
 */
export function railDoctor(
  rail: RailId,
  receipts: readonly RunReceipt[],
  period_s: number,
  now: string,
  expectLiveness: boolean,
  wait_s: number,
  context: WorkContext,
  /** The schedule's last run: a coalesced idle run advances it without a receipt. */
  lastRunAt: string | null = null,
): RailDoctor {
  // Manual writer recovery says nothing about capture or extraction liveness.
  receipts = receipts.filter(receipt => receipt.sync_mode === undefined);
  const last = receipts.at(-1) ?? null;
  const lastActiveAt = [last?.finished_at ?? null, lastRunAt].reduce<string | null>(
    (a, b) => (a === null || (b !== null && b > a) ? b : a),
    null,
  );
  const age = ageSeconds(lastActiveAt, now);
  const workNow = pendingWork(context, rail, EXTRACT_BACKLOG_CAP);
  let empty = 0;
  let streakStart: string | null = null;
  if (workNow !== null) {
    // The verdict needs EMPTY_STREAK; twice that reports "at least" without
    // walking a whole window of receipts.
    for (
      let index = receipts.length - 1;
      index >= 0 && empty < 2 * EMPTY_STREAK;
      index -= 1
    ) {
      const receipt = receipts[index];
      if (
        receipt === undefined ||
        produced(receipt) ||
        madeProgress(receipt, receipts[index - 1])
      )
        break;
      // Work that a run saw is work the ledger still shows as of its start,
      // or backlog the run itself reported.
      const hadWork =
        receipt.retrieval.pending_ops > 0 ||
        (pendingWork(context, rail, 1, receipt.started_at)?.count ?? 0) > 0;
      if (!hadWork) break;
      empty += 1;
      streakStart = receipt.finished_at;
    }
    // Coalesced idle runs leave no receipt, so while work still waits the
    // streak is the runs the elapsed time holds.
    if (empty > 0 && streakStart !== null && lastActiveAt !== null && period_s > 0 && workNow.count > 0) {
      const span = Math.max(0, (Date.parse(lastActiveAt) - Date.parse(streakStart)) / 1000);
      empty = Math.max(empty, Math.floor(span / period_s) + 1);
    }
  }
  const badRuns: RunReceipt[] = [];
  for (let index = receipts.length - 1; index >= 0; index -= 1) {
    const receipt = receipts[index];
    if (
      receipt === undefined ||
      (receipt.status !== "degraded" && receipt.status !== "stopped") ||
      madeProgress(receipt, receipts[index - 1])
    )
      break;
    badRuns.push(receipt);
  }
  const grace = period_s + wait_s;
  const stale = age !== null && age > 2 * period_s + grace;
  let status: RailDoctor["status"] = "ok";
  let reason: string | null = null;
  if (last === null && lastActiveAt === null && expectLiveness) {
    status = "down";
    reason = "no receipt";
  } else if (stale && expectLiveness) {
    status = "down";
    reason = `stale ${age}s (period ${period_s}s)`;
  } else if (last?.status === "failed") {
    status = "down";
    const why = runErrors(last)[0];
    reason = cap(`last run failed${why === undefined ? "" : `: ${why}`}`);
  } else if (
    (railDefinition(rail)?.degrades_on_findings !== true || last?.stopped === LEDGER_LEASE_HELD_STOP) &&
    !stale &&
    badRuns.length >= DEGRADED_STREAK
  ) {
    status = "down";
    const kinds = [...new Set(badRuns.map((run) => run.status))].join(" or ");
    const why = dominantError(badRuns);
    reason = cap(
      `last ${badRuns.length} runs ended ${kinds}${why === null ? "" : `: ${why}`}`,
    );
  } else if (empty >= EMPTY_STREAK && expectLiveness) {
    status = "down";
    reason = cap(
      `empty streak ${empty}${empty >= 2 * EMPTY_STREAK ? "+" : ""} with work pending${workNow === null || workNow.detail === "" ? "" : ` (${workNow.detail})`}`,
    );
  } else if (last === null && lastActiveAt === null) {
    status = "idle";
  }
  return {
    rail,
    last_result: last?.status ?? null,
    last_receipt_at: last?.finished_at ?? null,
    age_s: age,
    period_s,
    status,
    reason,
    empty_streak: empty,
    degraded_streak: badRuns.length,
    pending_work: workNow?.count ?? 0,
  };
}
