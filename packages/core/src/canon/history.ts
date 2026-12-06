import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import type { RetrievalPort } from "../contracts/retrieval";
import { tableExists } from "../ledger/schema";
import { sha256Hex } from "../util/hash";
import { isRfc3339 } from "../util/time";
import { ulid } from "../util/ulid";
import { ABSENT_PAGE_HASH, containedVaultFile, hashBytes, hashFile } from "../vault/write";
import type { BudgetTracker } from "./budget";
import { canonFilesFor, snapshotCanonIo, withCanonMutationAsync } from "./io";
import { assertPageRelPath } from "./paths";
import {
  getCanonReceipt,
  getCanonReceiptRecord,
  isErasedReceipt,
  laterReceiptsForPage,
  type CanonReceipt,
  type PageAction,
  type ReceiptKind,
} from "./receipts";
import { UndoError } from "./errors";
import { undoReceiptOwned, type UndoReceiptResult } from "./undo";

const MEMORY_SNAPSHOTS_DDL = `
CREATE TABLE IF NOT EXISTS memory_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  name TEXT UNIQUE,
  message TEXT,
  branch TEXT NOT NULL DEFAULT 'main',
  parent_snapshot_id TEXT REFERENCES memory_snapshots(snapshot_id),
  receipt_watermark TEXT,
  receipt_rowid INTEGER NOT NULL,
  claim_watermark TEXT,
  claim_rowid INTEGER NOT NULL,
  event_watermark TEXT,
  event_rowid INTEGER NOT NULL,
  canon_digest TEXT NOT NULL,
  page_count INTEGER NOT NULL,
  claim_count INTEGER NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS memory_snapshots_branch_created
  ON memory_snapshots(branch, created_at, snapshot_id);
`;

const SAFE_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;
const SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const RESERVED_REFS = new Set(["HEAD", "current"]);

export type MemoryHistoryErrorCode =
  | "invalid_ref"
  | "duplicate_name"
  | "ref_not_found"
  | "receipt_unknown"
  | "erased"
  | "already_reverted"
  | "purge_protected"
  | "later_receipt_missing"
  | "page_changed"
  | "archive_missing"
  | "writer_busy";

export class MemoryHistoryError extends Error {
  readonly code: MemoryHistoryErrorCode;

  constructor(code: MemoryHistoryErrorCode, message: string) {
    super(message);
    this.name = "MemoryHistoryError";
    this.code = code;
  }
}

export interface MemorySnapshot {
  readonly snapshot_id: string;
  readonly name: string | null;
  readonly message: string | null;
  readonly branch: string;
  readonly parent_snapshot_id: string | null;
  readonly receipt_watermark: string | null;
  readonly receipt_rowid: number;
  readonly claim_watermark: string | null;
  readonly claim_rowid: number;
  readonly event_watermark: string | null;
  readonly event_rowid: number;
  readonly canon_digest: string;
  readonly page_count: number;
  readonly claim_count: number;
  readonly created_at: string;
}

export interface CreateMemorySnapshotOptions {
  readonly name?: string;
  readonly message?: string;
  readonly branch?: string;
  readonly now?: () => string;
  readonly ids?: () => string;
}

export interface ListMemoryHistoryOptions {
  readonly limit?: number;
  readonly branch?: string;
  readonly since?: string;
  readonly until?: string;
  readonly include_receipts?: boolean;
}

export type MemoryHistoryEntry =
  | {
      readonly kind: "snapshot";
      readonly id: string;
      readonly at: string;
      readonly branch: string;
      readonly name: string | null;
      readonly message: string | null;
      readonly parent_snapshot_id: string | null;
      readonly canon_digest: string;
      readonly page_count: number;
      readonly claim_count: number;
      readonly receipt_watermark: string | null;
    }
  | {
      readonly kind: "receipt";
      readonly id: string;
      readonly at: string;
      readonly receipt_kind: ReceiptKind;
      readonly page_path: string;
      readonly page_action: PageAction;
      readonly writer: string;
      readonly reverts: string | null;
      readonly reverted_by: string | null;
      readonly claim_count: number;
      readonly erased: boolean;
    };

export interface ResolvedMemoryRef {
  readonly ref: string;
  readonly kind: "head" | "snapshot" | "receipt" | "timestamp";
  readonly snapshot_id: string | null;
  readonly receipt_id: string | null;
  readonly receipt_rowid: number;
  readonly claim_rowid: number;
  readonly at: string;
}

export interface MemoryPageDiff {
  readonly page_path: string;
  readonly before_hash: string | null;
  readonly after_hash: string;
  readonly actions: readonly PageAction[];
  readonly receipt_ids: readonly string[];
  readonly reverted: boolean;
}

export interface MemoryClaimDiff {
  readonly claim_id: string;
  readonly kind: string;
  readonly subject: string | null;
  readonly predicate: string | null;
  readonly status: string;
  readonly receipt_id: string | null;
  readonly superseded_by: string | null;
  readonly created_at: string;
}

export interface MemoryStateDiff {
  readonly from: ResolvedMemoryRef;
  readonly to: ResolvedMemoryRef;
  readonly direction: "forward" | "reverse";
  readonly added_pages: readonly MemoryPageDiff[];
  readonly modified_pages: readonly MemoryPageDiff[];
  readonly reverted_pages: readonly MemoryPageDiff[];
  readonly added_claims: readonly MemoryClaimDiff[];
  readonly superseded_claims: readonly MemoryClaimDiff[];
  readonly summary: string;
}

export interface RevertMemoryBatchOptions {
  readonly now?: () => string;
  readonly ids?: () => string;
  readonly retrieval?: RetrievalPort;
  readonly budget?: BudgetTracker;
}

export interface RevertMemoryBatchResult {
  readonly target_ref: string | null;
  readonly count: number;
  readonly reverted: readonly UndoReceiptResult[];
}

function ensureMemorySnapshotsTable(db: Database): void {
  db.exec(MEMORY_SNAPSHOTS_DDL);
}

function computeCanonDigestAndCount(db: Database): { canon_digest: string; page_count: number } {
  if (!tableExists(db, "page_index")) {
    return { canon_digest: sha256Hex(""), page_count: 0 };
  }
  const rows = db
    .query<{ page_id: string; rel_path: string; last_receipt: string | null; last_hash: string | null }, []>(
      "SELECT page_id, rel_path, last_receipt, last_hash FROM page_index ORDER BY rel_path, page_id",
    )
    .all();
  const hasher = new Bun.CryptoHasher("sha256");
  for (const row of rows) {
    hasher.update(`${row.rel_path}\0${row.page_id}\0${row.last_receipt ?? ""}\0${row.last_hash ?? ""}\n`);
  }
  return { canon_digest: hasher.digest("hex"), page_count: rows.length };
}

function validateSnapshotName(name: string | undefined): string | null {
  if (name === undefined) return null;
  if (!SAFE_NAME_RE.test(name) || RESERVED_REFS.has(name) || isRfc3339(name)) {
    throw new MemoryHistoryError("invalid_ref", `invalid snapshot name: ${JSON.stringify(name)}`);
  }
  return name;
}

function validateBranch(branch: string | undefined): string {
  const value = branch ?? "main";
  if (!SAFE_BRANCH_RE.test(value)) {
    throw new MemoryHistoryError("invalid_ref", `invalid snapshot branch: ${JSON.stringify(value)}`);
  }
  return value;
}

/**
 * Records an immutable point-in-time snapshot over SQLite receipt, claim, event,
 * and live page_index watermarks. Zero git subprocesses and zero full-vault disk walks.
 */
export function createMemorySnapshot(
  db: Database,
  _vaultPath: string,
  options: CreateMemorySnapshotOptions = {},
): MemorySnapshot {
  const name = validateSnapshotName(options.name);
  const branch = validateBranch(options.branch);
  const message = options.message === undefined ? null : options.message;
  const now = options.now?.() ?? new Date().toISOString();
  const snapshotId = options.ids?.() ?? ulid();

  return db.transaction(() => {
    ensureMemorySnapshotsTable(db);
    if (name !== null) {
      const existing = db
        .query<{ snapshot_id: string }, [string]>("SELECT snapshot_id FROM memory_snapshots WHERE name = ?")
        .get(name);
      if (existing !== null) {
        throw new MemoryHistoryError("duplicate_name", `snapshot name ${JSON.stringify(name)} already exists`);
      }
    }

    const receiptRow = tableExists(db, "canon_receipts")
      ? db.query<{ rowid: number; receipt_id: string }, []>(
          "SELECT rowid, receipt_id FROM canon_receipts ORDER BY rowid DESC LIMIT 1",
        ).get()
      : null;
    const claimRow = tableExists(db, "claims")
      ? db.query<{ rowid: number; claim_id: string }, []>(
          "SELECT rowid, claim_id FROM claims ORDER BY rowid DESC LIMIT 1",
        ).get()
      : null;
    const eventRow = tableExists(db, "events")
      ? db.query<{ rowid: number; event_id: string }, []>(
          "SELECT rowid, event_id FROM events ORDER BY rowid DESC LIMIT 1",
        ).get()
      : null;
    const liveClaims = tableExists(db, "claims")
      ? (db.query<{ n: number }, []>("SELECT count(*) AS n FROM claims WHERE status = 'live'").get()?.n ?? 0)
      : 0;
    const { canon_digest, page_count } = computeCanonDigestAndCount(db);

    const parent = db
      .query<{ snapshot_id: string }, [string]>(
        "SELECT snapshot_id FROM memory_snapshots WHERE branch = ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(branch);

    const snapshot: MemorySnapshot = {
      snapshot_id: snapshotId,
      name,
      message,
      branch,
      parent_snapshot_id: parent?.snapshot_id ?? null,
      receipt_watermark: receiptRow?.receipt_id ?? null,
      receipt_rowid: receiptRow?.rowid ?? 0,
      claim_watermark: claimRow?.claim_id ?? null,
      claim_rowid: claimRow?.rowid ?? 0,
      event_watermark: eventRow?.event_id ?? null,
      event_rowid: eventRow?.rowid ?? 0,
      canon_digest,
      page_count,
      claim_count: liveClaims,
      created_at: now,
    };

    db.query(`
      INSERT INTO memory_snapshots (
        snapshot_id, name, message, branch, parent_snapshot_id,
        receipt_watermark, receipt_rowid, claim_watermark, claim_rowid,
        event_watermark, event_rowid, canon_digest, page_count, claim_count, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      snapshot.snapshot_id,
      snapshot.name,
      snapshot.message,
      snapshot.branch,
      snapshot.parent_snapshot_id,
      snapshot.receipt_watermark,
      snapshot.receipt_rowid,
      snapshot.claim_watermark,
      snapshot.claim_rowid,
      snapshot.event_watermark,
      snapshot.event_rowid,
      snapshot.canon_digest,
      snapshot.page_count,
      snapshot.claim_count,
      snapshot.created_at,
    );

    return snapshot;
  }).immediate();
}

/**
 * Walks recorded snapshots and canon receipts chronologically (newest first),
 * analogous to `git log` / `mnem log`, purely over SQLite.
 */
export function listMemoryHistory(
  db: Database,
  options: ListMemoryHistoryOptions = {},
): MemoryHistoryEntry[] {
  const limit = Math.max(1, Math.min(1_000, Math.floor(options.limit ?? 50)));
  const entries: { entry: MemoryHistoryEntry; sortAt: string; sortSeq: number; sortId: string }[] = [];

  if (tableExists(db, "memory_snapshots")) {
    const clauses: string[] = [];
    const bindings: (string | number)[] = [];
    if (options.branch !== undefined) {
      clauses.push("branch = ?");
      bindings.push(options.branch);
    }
    if (options.since !== undefined) {
      clauses.push("created_at >= ?");
      bindings.push(options.since);
    }
    if (options.until !== undefined) {
      clauses.push("created_at <= ?");
      bindings.push(options.until);
    }
    const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
    const rows = db
      .query<MemorySnapshot & { rowid: number }, (string | number)[]>(
        `SELECT rowid, * FROM memory_snapshots ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...bindings, limit);
    for (const row of rows) {
      entries.push({
        entry: {
          kind: "snapshot",
          id: row.snapshot_id,
          at: row.created_at,
          branch: row.branch,
          name: row.name,
          message: row.message,
          parent_snapshot_id: row.parent_snapshot_id,
          canon_digest: row.canon_digest,
          page_count: row.page_count,
          claim_count: row.claim_count,
          receipt_watermark: row.receipt_watermark,
        },
        sortAt: row.created_at,
        sortSeq: row.rowid,
        sortId: `1:${row.snapshot_id}`,
      });
    }
  }

  if (options.include_receipts !== false && tableExists(db, "canon_receipts")) {
    const receiptCols = new Set(
      db
        .query<{ name: string }, []>("PRAGMA table_info(canon_receipts)")
        .all()
        .map((col) => col.name),
    );
    const hasReceiptState = receiptCols.has("receipt_state");
    const hasErasedAt = receiptCols.has("erased_at");
    const atExpr = hasErasedAt ? "COALESCE(at, erased_at, '')" : "COALESCE(at, '')";
    const clauses: string[] = [];
    const bindings: (string | number)[] = [];
    if (options.since !== undefined) {
      clauses.push(`${atExpr} >= ?`);
      bindings.push(options.since);
    }
    if (options.until !== undefined) {
      clauses.push(`${atExpr} <= ?`);
      bindings.push(options.until);
    }
    const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
    const stateCol = hasReceiptState ? "receipt_state" : "'retained' AS receipt_state";
    const rows = db
      .query<
        {
          rowid: number;
          receipt_id: string;
          receipt_kind: ReceiptKind | null;
          page_path: string | null;
          page_action: PageAction | null;
          writer: string | null;
          reverts: string | null;
          reverted_by: string | null;
          claim_ids: string | null;
          at: string;
          receipt_state: string | null;
        },
        (string | number)[]
      >(
        `SELECT rowid, receipt_id, receipt_kind, page_path, page_action, writer, reverts, reverted_by, claim_ids, ${atExpr} AS at, ${stateCol}
           FROM canon_receipts ${where}
          ORDER BY ${atExpr} DESC, rowid DESC
          LIMIT ?`,
      )
      .all(...bindings, limit);
    for (const row of rows) {
      const erased = row.receipt_state === "erased";
      let claimCount = 0;
      if (!erased && typeof row.claim_ids === "string") {
        try {
          const parsed = JSON.parse(row.claim_ids) as unknown;
          if (Array.isArray(parsed)) claimCount = parsed.length;
        } catch {
          claimCount = 0;
        }
      }
      const effectiveAt = row.at ?? "";
      entries.push({
        entry: {
          kind: "receipt",
          id: row.receipt_id,
          at: effectiveAt,
          receipt_kind: row.receipt_kind ?? "write",
          page_path: erased ? "" : (row.page_path ?? ""),
          page_action: row.page_action ?? "edit",
          writer: erased ? "erased" : (row.writer ?? "unknown"),
          reverts: row.reverts,
          reverted_by: row.reverted_by,
          claim_count: claimCount,
          erased,
        },
        sortAt: effectiveAt,
        sortSeq: row.rowid,
        sortId: `0:${row.receipt_id}`,
      });
    }
  }

  entries.sort((a, b) => {
    const atCmp = b.sortAt.localeCompare(a.sortAt);
    if (atCmp !== 0) return atCmp;
    const idCmp = b.sortId.localeCompare(a.sortId);
    if (idCmp !== 0) return idCmp;
    return b.sortSeq - a.sortSeq;
  });

  return entries.slice(0, limit).map((item) => item.entry);
}

function resolveRef(db: Database, ref: string): ResolvedMemoryRef {
  if (typeof ref !== "string" || ref.trim().length === 0) {
    throw new MemoryHistoryError("invalid_ref", "history reference must be a non-empty string");
  }
  const hasReceipts = tableExists(db, "canon_receipts");
  const hasClaims = tableExists(db, "claims");

  if (ref === "HEAD" || ref === "current") {
    const r = hasReceipts
      ? db.query<{ rowid: number; receipt_id: string; at: string }, []>(
          "SELECT rowid, receipt_id, at FROM canon_receipts ORDER BY rowid DESC LIMIT 1",
        ).get()
      : null;
    const c = hasClaims
      ? db.query<{ rowid: number; created_at: string }, []>(
          "SELECT rowid, created_at FROM claims ORDER BY rowid DESC LIMIT 1",
        ).get()
      : null;
    return {
      ref,
      kind: "head",
      snapshot_id: null,
      receipt_id: r?.receipt_id ?? null,
      receipt_rowid: r?.rowid ?? 0,
      claim_rowid: c?.rowid ?? 0,
      at: r?.at ?? c?.created_at ?? new Date().toISOString(),
    };
  }

  if (tableExists(db, "memory_snapshots")) {
    const snap = db
      .query<MemorySnapshot, [string, string]>(
        "SELECT * FROM memory_snapshots WHERE snapshot_id = ? OR name = ? LIMIT 1",
      )
      .get(ref, ref);
    if (snap !== null) {
      return {
        ref,
        kind: "snapshot",
        snapshot_id: snap.snapshot_id,
        receipt_id: snap.receipt_watermark,
        receipt_rowid: snap.receipt_rowid,
        claim_rowid: snap.claim_rowid,
        at: snap.created_at,
      };
    }
  }

  if (hasReceipts) {
    const hasErasedAt = db
      .query<{ name: string }, []>("PRAGMA table_info(canon_receipts)")
      .all()
      .some((col) => col.name === "erased_at");
    const atExpr = hasErasedAt ? "COALESCE(at, erased_at, '')" : "COALESCE(at, '')";
    const receipt = db
      .query<{ rowid: number; receipt_id: string; at: string }, [string]>(
        `SELECT rowid, receipt_id, ${atExpr} AS at FROM canon_receipts WHERE receipt_id = ? LIMIT 1`,
      )
      .get(ref);
    if (receipt !== null) {
      const effectiveAt = receipt.at ?? "";
      const claimWatermark =
        hasClaims && effectiveAt.length > 0
          ? (db
              .query<{ rowid: number }, [string]>(
                "SELECT max(rowid) AS rowid FROM claims WHERE created_at <= ?",
              )
              .get(effectiveAt)?.rowid ?? 0)
          : 0;
      return {
        ref,
        kind: "receipt",
        snapshot_id: null,
        receipt_id: receipt.receipt_id,
        receipt_rowid: receipt.rowid,
        claim_rowid: claimWatermark,
        at: effectiveAt,
      };
    }
  }

  if (isRfc3339(ref)) {
    const r = hasReceipts
      ? db
          .query<{ rowid: number; receipt_id: string }, [string]>(
            "SELECT rowid, receipt_id FROM canon_receipts WHERE at <= ? ORDER BY rowid DESC LIMIT 1",
          )
          .get(ref)
      : null;
    const c = hasClaims
      ? db
          .query<{ rowid: number }, [string]>(
            "SELECT max(rowid) AS rowid FROM claims WHERE created_at <= ?",
          )
          .get(ref)
      : null;
    return {
      ref,
      kind: "timestamp",
      snapshot_id: null,
      receipt_id: r?.receipt_id ?? null,
      receipt_rowid: r?.rowid ?? 0,
      claim_rowid: c?.rowid ?? 0,
      at: ref,
    };
  }

  throw new MemoryHistoryError("ref_not_found", `memory history ref not found: ${ref}`);
}

/**
 * Diffs memory state between any two snapshot IDs, snapshot names, receipt IDs,
 * RFC3339 timestamps, or `"HEAD"` / `"current"` purely over SQLite indexes.
 */
export function diffMemoryState(db: Database, fromRef: string, toRef: string): MemoryStateDiff {
  const from = resolveRef(db, fromRef);
  const to = resolveRef(db, toRef);
  const forward = from.receipt_rowid <= to.receipt_rowid && from.claim_rowid <= to.claim_rowid;
  const loReceipt = Math.min(from.receipt_rowid, to.receipt_rowid);
  const hiReceipt = Math.max(from.receipt_rowid, to.receipt_rowid);
  const loClaim = Math.min(from.claim_rowid, to.claim_rowid);
  const hiClaim = Math.max(from.claim_rowid, to.claim_rowid);

  const added_pages: MemoryPageDiff[] = [];
  const modified_pages: MemoryPageDiff[] = [];
  const reverted_pages: MemoryPageDiff[] = [];
  const supersededIdsFromReceipts = new Set<string>();

  if (hiReceipt > loReceipt && tableExists(db, "canon_receipts")) {
    const hasReceiptState = db
      .query<{ name: string }, []>("PRAGMA table_info(canon_receipts)")
      .all()
      .some((col) => col.name === "receipt_state");
    const stateCol = hasReceiptState ? "receipt_state" : "'retained' AS receipt_state";
    const rows = db
      .query<
        {
          receipt_id: string;
          receipt_kind: ReceiptKind;
          page_path: string;
          page_action: PageAction;
          before_hash: string | null;
          after_hash: string;
          superseded: string;
          receipt_state: string | null;
        },
        [number, number]
      >(
        `SELECT receipt_id, receipt_kind, page_path, page_action, before_hash, after_hash, superseded, ${stateCol}
           FROM canon_receipts
          WHERE rowid > ? AND rowid <= ?
          ORDER BY rowid ASC`,
      )
      .all(loReceipt, hiReceipt);

    const byPath = new Map<
      string,
      {
        before_hash: string | null;
        after_hash: string;
        actions: PageAction[];
        receipt_ids: string[];
        hasCreate: boolean;
        hasRevert: boolean;
        lastKind: ReceiptKind;
      }
    >();

    for (const row of rows) {
      if (row.receipt_state === "erased" || row.page_path === "") continue;
      try {
        const sup = JSON.parse(row.superseded) as unknown;
        if (Array.isArray(sup)) {
          for (const item of sup) {
            if (typeof item === "object" && item !== null && "claim_id" in item && typeof item.claim_id === "string") {
              supersededIdsFromReceipts.add(item.claim_id);
            }
          }
        }
      } catch {
        // Ignore malformed superseded JSON.
      }
      const existing = byPath.get(row.page_path);
      if (existing === undefined) {
        byPath.set(row.page_path, {
          before_hash: row.before_hash,
          after_hash: row.after_hash,
          actions: [row.page_action],
          receipt_ids: [row.receipt_id],
          hasCreate: row.receipt_kind === "write" && row.page_action === "create" && row.before_hash === null,
          hasRevert: row.receipt_kind === "revert",
          lastKind: row.receipt_kind,
        });
      } else {
        existing.after_hash = row.after_hash;
        existing.actions.push(row.page_action);
        existing.receipt_ids.push(row.receipt_id);
        if (row.receipt_kind === "revert") existing.hasRevert = true;
        existing.lastKind = row.receipt_kind;
      }
    }

    for (const [page_path, agg] of byPath) {
      const entry: MemoryPageDiff = {
        page_path,
        before_hash: agg.before_hash,
        after_hash: agg.after_hash,
        actions: agg.actions,
        receipt_ids: agg.receipt_ids,
        reverted: agg.hasRevert,
      };
      if (agg.lastKind === "revert") {
        reverted_pages.push(entry);
      } else if (agg.hasCreate && agg.before_hash === null) {
        added_pages.push(entry);
      } else {
        modified_pages.push(entry);
      }
    }
  }

  const added_claims: MemoryClaimDiff[] = [];
  const superseded_claims: MemoryClaimDiff[] = [];

  if (tableExists(db, "claims")) {
    const addedIds = new Set<string>();
    if (hiClaim > loClaim) {
      const rows = db
        .query<MemoryClaimDiff, [number, number]>(
          `SELECT claim_id, kind, subject, predicate, status, receipt_id, superseded_by, created_at
             FROM claims
            WHERE rowid > ? AND rowid <= ?
            ORDER BY rowid ASC`,
        )
        .all(loClaim, hiClaim);
      for (const row of rows) {
        added_claims.push(row);
        addedIds.add(row.claim_id);
      }
    }

    const seenSuperseded = new Set<string>();
    if (addedIds.size > 0) {
      const winnerJson = JSON.stringify([...addedIds]);
      const supRows = db
        .query<MemoryClaimDiff, [string]>(
          `SELECT claim_id, kind, subject, predicate, status, receipt_id, superseded_by, created_at
             FROM claims
            WHERE superseded_by IN (SELECT value FROM json_each(?))
            ORDER BY rowid ASC`,
        )
        .all(winnerJson);
      for (const row of supRows) {
        seenSuperseded.add(row.claim_id);
        superseded_claims.push(row);
      }
    }
    const remainingFromReceipts = [...supersededIdsFromReceipts].filter((id) => !seenSuperseded.has(id));
    if (remainingFromReceipts.length > 0) {
      const supRows = db
        .query<MemoryClaimDiff, [string]>(
          `SELECT claim_id, kind, subject, predicate, status, receipt_id, superseded_by, created_at
             FROM claims
            WHERE claim_id IN (SELECT value FROM json_each(?))
            ORDER BY rowid ASC`,
        )
        .all(JSON.stringify(remainingFromReceipts));
      for (const row of supRows) {
        superseded_claims.push(row);
      }
    }
  }

  const parts: string[] = [];
  if (added_pages.length > 0) parts.push(`+${added_pages.length} added page${added_pages.length === 1 ? "" : "s"}`);
  if (modified_pages.length > 0) parts.push(`~${modified_pages.length} modified page${modified_pages.length === 1 ? "" : "s"}`);
  if (reverted_pages.length > 0) parts.push(`${reverted_pages.length} reverted page${reverted_pages.length === 1 ? "" : "s"}`);
  if (added_claims.length > 0) parts.push(`+${added_claims.length} claim${added_claims.length === 1 ? "" : "s"}`);
  if (superseded_claims.length > 0) parts.push(`${superseded_claims.length} superseded claim${superseded_claims.length === 1 ? "" : "s"}`);
  const summary = parts.length === 0 ? "no changes" : parts.join(", ");

  return {
    from,
    to,
    direction: forward ? "forward" : "reverse",
    added_pages,
    modified_pages,
    reverted_pages,
    added_claims,
    superseded_claims,
    summary,
  };
}

function currentFileHash(io: { vault_path: string }, relPath: string): string {
  assertPageRelPath(relPath);
  const files = canonFilesFor(io as never);
  if (files !== undefined) {
    const snapshot = files.read(relPath);
    if (snapshot === null) return ABSENT_PAGE_HASH;
    try {
      return hashBytes(snapshot.bytes);
    } finally {
      snapshot.close();
    }
  }
  const fullPath = containedVaultFile(io.vault_path, relPath);
  if (!existsSync(fullPath)) return ABSENT_PAGE_HASH;
  return hashFile(fullPath);
}

export interface PlannedMemoryRevertItem {
  readonly receipt_id: string;
  readonly page_path: string;
  readonly page_action: PageAction;
  readonly at: string;
}

export interface MemoryRevertPlan {
  readonly target_ref: string | null;
  readonly planned: readonly PlannedMemoryRevertItem[];
}

function validateAndPlanRevert(
  owned: { db: Database; vault_path: string },
  target: string | readonly string[],
): { target_ref: string | null; loaded: { rowid: number; receipt: CanonReceipt }[] } {
  let targetRef: string | null = null;
  let rawReceiptIds: string[];

  if (typeof target === "string") {
    targetRef = target;
    const resolved = resolveRef(owned.db, target);
    if (resolved.kind === "receipt" && resolved.receipt_id !== null) {
      rawReceiptIds = [resolved.receipt_id];
    } else {
      const rows = tableExists(owned.db, "canon_receipts")
        ? owned.db
            .query<{ receipt_id: string }, [number]>(
              `SELECT receipt_id FROM canon_receipts
                WHERE rowid > ?
                  AND receipt_kind = 'write'
                  AND reverted_by IS NULL
                ORDER BY rowid DESC`,
            )
            .all(resolved.receipt_rowid)
        : [];
      rawReceiptIds = rows.map((row) => row.receipt_id);
    }
  } else {
    rawReceiptIds = [...new Set(target)];
  }

  if (rawReceiptIds.length === 0) {
    return { target_ref: targetRef, loaded: [] };
  }

  // Pre-validate EVERY receipt in the batch before mutating any file or DB row.
  const loaded: { rowid: number; receipt: CanonReceipt }[] = [];
  for (const receiptId of rawReceiptIds) {
    const record = getCanonReceiptRecord(owned.db, receiptId);
    if (record !== null && isErasedReceipt(record)) {
      throw new MemoryHistoryError("erased", `cannot revert erased receipt ${receiptId}`);
    }
    const receipt = getCanonReceipt(owned.db, receiptId);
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
      owned.db
        .query<{ rowid: number }, [string]>("SELECT rowid FROM canon_receipts WHERE receipt_id = ?")
        .get(receiptId)?.rowid ?? 0;
    loaded.push({ rowid, receipt });
  }

  // Sort reverse chronologically by (at, receipt_id) matching laterReceiptsForPage / undoReceiptOwned.
  loaded.sort(
    (a, b) =>
      b.receipt.at.localeCompare(a.receipt.at) ||
      b.receipt.receipt_id.localeCompare(a.receipt.receipt_id) ||
      b.rowid - a.rowid,
  );
  const batchSet = new Set(loaded.map((item) => item.receipt.receipt_id));
  const newestByPath = new Map<string, CanonReceipt>();

  for (const { receipt } of loaded) {
    if (!newestByPath.has(receipt.page_path)) {
      newestByPath.set(receipt.page_path, receipt);
    }
    const later = laterReceiptsForPage(owned.db, receipt.page_path, {
      at: receipt.at,
      receipt_id: receipt.receipt_id,
    });
    for (const after of later) {
      if (after.reverted_by === null && after.kind !== "revert" && !batchSet.has(after.receipt_id)) {
        throw new MemoryHistoryError(
          "later_receipt_missing",
          `receipt ${receipt.receipt_id} on ${receipt.page_path} has later unincluded receipt ${after.receipt_id}`,
        );
      }
    }
    if (receipt.archive_path !== null) {
      const files = canonFilesFor(owned as never);
      if (files !== undefined) {
        const snap = files.read(receipt.archive_path);
        if (snap === null) {
          throw new MemoryHistoryError("archive_missing", `archive missing for receipt ${receipt.receipt_id}: ${receipt.archive_path}`);
        }
        snap.close();
      } else if (!existsSync(containedVaultFile(owned.vault_path, receipt.archive_path))) {
        throw new MemoryHistoryError("archive_missing", `archive missing for receipt ${receipt.receipt_id}: ${receipt.archive_path}`);
      }
    }
  }

  // Verify current on-disk bytes match the newest receipt for every touched path.
  for (const [pagePath, newest] of newestByPath) {
    const diskHash = currentFileHash(owned, pagePath);
    if (diskHash !== newest.after_hash) {
      throw new MemoryHistoryError(
        "page_changed",
        `page ${pagePath} on disk changed since receipt ${newest.receipt_id}`,
      );
    }
  }

  return { target_ref: targetRef, loaded };
}

/**
 * Pure read-only pre-validation and unwind plan shared by CLI `--dry-run` and
 * `revertMemoryBatch`, so dry-run never approves a batch that `--apply` rejects.
 */
export function planMemoryRevert(
  db: Database,
  vaultPath: string,
  target: string | readonly string[],
): MemoryRevertPlan {
  const { target_ref, loaded } = validateAndPlanRevert({ db, vault_path: vaultPath }, target);
  return {
    target_ref,
    planned: loaded.map(({ receipt }) => ({
      receipt_id: receipt.receipt_id,
      page_path: receipt.page_path,
      page_action: receipt.page_action,
      at: receipt.at,
    })),
  };
}

/**
 * Atomically pre-validates and reverts a batch of canon receipts (or every
 * active write receipt after a named/ID snapshot) in reverse chronological order
 * through Kizuki's existing `undoReceiptOwned` reverser inside a single vault
 * mutation lock, preserving the full audit trail and physical purge safety.
 */
export async function revertMemoryBatch(
  db: Database,
  vaultPath: string,
  target: string | readonly string[],
  options: RevertMemoryBatchOptions = {},
): Promise<RevertMemoryBatchResult> {
  const io = snapshotCanonIo({
    db,
    vault_path: vaultPath,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.ids === undefined ? {} : { ids: options.ids }),
    ...(options.retrieval === undefined ? {} : { retrieval: options.retrieval }),
  });

  try {
    return await withCanonMutationAsync(io, async (scope, owned) => {
      const { target_ref, loaded } = validateAndPlanRevert(owned, target);
      if (loaded.length === 0) {
        return { target_ref, count: 0, reverted: [] };
      }

      // All pre-checks passed: execute reverts in reverse chronological order inside the single lock.
      const reverted: UndoReceiptResult[] = [];
      for (const { receipt } of loaded) {
        const result = await undoReceiptOwned(scope, owned, receipt.receipt_id, {
          ...(options.budget === undefined ? {} : { budget: options.budget }),
        });
        reverted.push(result);
      }

      return { target_ref, count: reverted.length, reverted };
    });
  } catch (error) {
    if (error instanceof MemoryHistoryError) throw error;
    if (error instanceof UndoError) {
      const codeMap: Partial<Record<string, MemoryHistoryErrorCode>> = {
        unknown_receipt: "receipt_unknown",
        already_reverted: "already_reverted",
        later_receipt: "later_receipt_missing",
        page_changed: "page_changed",
        archive_missing: "archive_missing",
        purge_protected: "purge_protected",
        erased: "erased",
      };
      throw new MemoryHistoryError(codeMap[error.code] ?? "page_changed", error.message);
    }
    if (error instanceof Error && "code" in error && (error as { code?: string }).code === "writer_busy") {
      throw new MemoryHistoryError("writer_busy", "canon writer is busy; retry batch revert");
    }
    throw error;
  }
}
