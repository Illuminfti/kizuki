import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import type { RetrievalPort } from "../contracts/retrieval";
import { tableExists } from "../ledger/schema";
import { sha256Hex } from "../util/hash";
import { isRfc3339 } from "../util/time";
import { ulid } from "../util/ulid";
import { ABSENT_PAGE_HASH, containedVaultFile, hashBytes, hashFile } from "../vault/write";
import type { BudgetTracker } from "./budget";
import { UndoError } from "./errors";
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
import { undoReceiptOwned, type UndoReceiptResult } from "./undo";

const MEMORY_SNAPSHOTS_DDL = `
CREATE TABLE IF NOT EXISTS memory_snapshots (
  snapshot_id TEXT PRIMARY KEY, name TEXT UNIQUE, message TEXT,
  branch TEXT NOT NULL DEFAULT 'main',
  parent_snapshot_id TEXT REFERENCES memory_snapshots(snapshot_id),
  receipt_watermark TEXT, receipt_rowid INTEGER NOT NULL,
  claim_watermark TEXT, claim_rowid INTEGER NOT NULL,
  event_watermark TEXT, event_rowid INTEGER NOT NULL,
  canon_digest TEXT NOT NULL, page_count INTEGER NOT NULL,
  claim_count INTEGER NOT NULL, created_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS memory_snapshots_branch_created
  ON memory_snapshots(branch, created_at, snapshot_id);
`;

const SAFE_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;
const SAFE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const RESERVED_REFS = new Set(["HEAD", "current"]);
const CLAIM_DIFF_COLS = "claim_id, kind, subject, predicate, status, receipt_id, superseded_by, created_at";
const UNDO_ERROR_CODE_MAP: Readonly<Record<string, MemoryHistoryErrorCode>> = {
  unknown_receipt: "receipt_unknown",
  already_reverted: "already_reverted",
  later_receipt: "later_receipt_missing",
  page_changed: "page_changed",
  archive_missing: "archive_missing",
  purge_protected: "purge_protected",
  erased: "erased",
};

export type MemoryHistoryErrorCode =
  | "invalid_ref" | "duplicate_name" | "ref_not_found" | "receipt_unknown"
  | "erased" | "already_reverted" | "purge_protected" | "later_receipt_missing"
  | "page_changed" | "archive_missing" | "writer_busy";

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

function canonReceiptSchema(db: Database): { atExpr: string; stateCol: string } {
  const cols = new Set(db.query<{ name: string }, []>("PRAGMA table_info(canon_receipts)").all().map((c) => c.name));
  return {
    atExpr: cols.has("erased_at") ? "COALESCE(at, erased_at, '')" : "COALESCE(at, '')",
    stateCol: cols.has("receipt_state") ? "receipt_state" : "'retained' AS receipt_state",
  };
}

function latestWatermark(db: Database, table: "canon_receipts" | "claims" | "events", idCol: string): { rowid: number; id: string } | null {
  if (!tableExists(db, table)) return null;
  return db.query<{ rowid: number; id: string }, []>(`SELECT rowid, ${idCol} AS id FROM ${table} ORDER BY rowid DESC LIMIT 1`).get();
}

function computeCanonDigestAndCount(db: Database): { canon_digest: string; page_count: number } {
  if (!tableExists(db, "page_index")) return { canon_digest: sha256Hex(""), page_count: 0 };
  const rows = db
    .query<{ page_id: string; rel_path: string; last_receipt: string | null; last_hash: string | null }, []>(
      "SELECT page_id, rel_path, last_receipt, last_hash FROM page_index ORDER BY rel_path, page_id",
    )
    .all();
  const hasher = new Bun.CryptoHasher("sha256");
  for (const r of rows) hasher.update(`${r.rel_path}\0${r.page_id}\0${r.last_receipt ?? ""}\0${r.last_hash ?? ""}\n`);
  return { canon_digest: hasher.digest("hex"), page_count: rows.length };
}

function buildTimeFilter(
  atExpr: string,
  options: Pick<ListMemoryHistoryOptions, "since" | "until">,
  extra?: { clause: string; value: string },
): { where: string; bindings: (string | number)[] } {
  const clauses: string[] = [];
  const bindings: (string | number)[] = [];
  if (extra !== undefined) { clauses.push(extra.clause); bindings.push(extra.value); }
  if (options.since !== undefined) { clauses.push(`${atExpr} >= ?`); bindings.push(options.since); }
  if (options.until !== undefined) { clauses.push(`${atExpr} <= ?`); bindings.push(options.until); }
  return { where: clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`, bindings };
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
  const name = options.name ?? null;
  if (name !== null && (!SAFE_NAME_RE.test(name) || RESERVED_REFS.has(name) || isRfc3339(name))) {
    throw new MemoryHistoryError("invalid_ref", `invalid snapshot name: ${JSON.stringify(name)}`);
  }
  const branch = options.branch ?? "main";
  if (!SAFE_BRANCH_RE.test(branch)) {
    throw new MemoryHistoryError("invalid_ref", `invalid snapshot branch: ${JSON.stringify(branch)}`);
  }
  const message = options.message ?? null;
  const now = options.now?.() ?? new Date().toISOString();
  const snapshotId = options.ids?.() ?? ulid();

  return db.transaction(() => {
    db.exec(MEMORY_SNAPSHOTS_DDL);
    if (name !== null && db.query<{ snapshot_id: string }, [string]>("SELECT snapshot_id FROM memory_snapshots WHERE name = ?").get(name) !== null) {
      throw new MemoryHistoryError("duplicate_name", `snapshot name ${JSON.stringify(name)} already exists`);
    }

    const receiptRow = latestWatermark(db, "canon_receipts", "receipt_id");
    const claimRow = latestWatermark(db, "claims", "claim_id");
    const eventRow = latestWatermark(db, "events", "event_id");
    const liveClaims = tableExists(db, "claims")
      ? (db.query<{ n: number }, []>("SELECT count(*) AS n FROM claims WHERE status = 'live'").get()?.n ?? 0)
      : 0;
    const { canon_digest, page_count } = computeCanonDigestAndCount(db);
    const parent = db
      .query<{ snapshot_id: string }, [string]>("SELECT snapshot_id FROM memory_snapshots WHERE branch = ? ORDER BY rowid DESC LIMIT 1")
      .get(branch);

    const snapshot: MemorySnapshot = {
      snapshot_id: snapshotId, name, message, branch,
      parent_snapshot_id: parent?.snapshot_id ?? null,
      receipt_watermark: receiptRow?.id ?? null, receipt_rowid: receiptRow?.rowid ?? 0,
      claim_watermark: claimRow?.id ?? null, claim_rowid: claimRow?.rowid ?? 0,
      event_watermark: eventRow?.id ?? null, event_rowid: eventRow?.rowid ?? 0,
      canon_digest, page_count, claim_count: liveClaims, created_at: now,
    };

    db.query(
      `INSERT INTO memory_snapshots (snapshot_id, name, message, branch, parent_snapshot_id,
         receipt_watermark, receipt_rowid, claim_watermark, claim_rowid,
         event_watermark, event_rowid, canon_digest, page_count, claim_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      snapshot.snapshot_id, snapshot.name, snapshot.message, snapshot.branch, snapshot.parent_snapshot_id,
      snapshot.receipt_watermark, snapshot.receipt_rowid, snapshot.claim_watermark, snapshot.claim_rowid,
      snapshot.event_watermark, snapshot.event_rowid, snapshot.canon_digest, snapshot.page_count,
      snapshot.claim_count, snapshot.created_at,
    );
    return snapshot;
  }).immediate();
}

/** Walks recorded snapshots and canon receipts chronologically (newest first) purely over SQLite. */
export function listMemoryHistory(db: Database, options: ListMemoryHistoryOptions = {}): MemoryHistoryEntry[] {
  const limit = Math.max(1, Math.min(1_000, Math.floor(options.limit ?? 50)));
  const entries: { entry: MemoryHistoryEntry; sortAt: string; sortSeq: number; sortId: string }[] = [];

  if (tableExists(db, "memory_snapshots")) {
    const filter = buildTimeFilter("created_at", options, options.branch === undefined ? undefined : { clause: "branch = ?", value: options.branch });
    const rows = db
      .query<MemorySnapshot & { rowid: number }, (string | number)[]>(
        `SELECT rowid, * FROM memory_snapshots ${filter.where} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...filter.bindings, limit);
    for (const row of rows) {
      entries.push({
        entry: {
          kind: "snapshot", id: row.snapshot_id, at: row.created_at, branch: row.branch,
          name: row.name, message: row.message, parent_snapshot_id: row.parent_snapshot_id,
          canon_digest: row.canon_digest, page_count: row.page_count, claim_count: row.claim_count,
          receipt_watermark: row.receipt_watermark,
        },
        sortAt: row.created_at, sortSeq: row.rowid, sortId: `1:${row.snapshot_id}`,
      });
    }
  }

  if (options.include_receipts !== false && tableExists(db, "canon_receipts")) {
    const { atExpr, stateCol } = canonReceiptSchema(db);
    const filter = buildTimeFilter(atExpr, options);
    const rows = db
      .query<
        {
          rowid: number; receipt_id: string; receipt_kind: ReceiptKind | null; page_path: string | null;
          page_action: PageAction | null; writer: string | null; reverts: string | null;
          reverted_by: string | null; claim_ids: string | null; at: string; receipt_state: string | null;
        },
        (string | number)[]
      >(
        `SELECT rowid, receipt_id, receipt_kind, page_path, page_action, writer, reverts, reverted_by, claim_ids, ${atExpr} AS at, ${stateCol}
         FROM canon_receipts ${filter.where} ORDER BY ${atExpr} DESC, rowid DESC LIMIT ?`,
      )
      .all(...filter.bindings, limit);
    for (const row of rows) {
      const erased = row.receipt_state === "erased";
      let claimCount = 0;
      if (!erased && typeof row.claim_ids === "string") {
        try {
          const parsed = JSON.parse(row.claim_ids) as unknown;
          if (Array.isArray(parsed)) claimCount = parsed.length;
        } catch { claimCount = 0; }
      }
      const effectiveAt = row.at ?? "";
      entries.push({
        entry: {
          kind: "receipt", id: row.receipt_id, at: effectiveAt,
          receipt_kind: row.receipt_kind ?? "write",
          page_path: erased ? "" : (row.page_path ?? ""),
          page_action: row.page_action ?? "edit",
          writer: erased ? "erased" : (row.writer ?? "unknown"),
          reverts: row.reverts, reverted_by: row.reverted_by, claim_count: claimCount, erased,
        },
        sortAt: effectiveAt, sortSeq: row.rowid, sortId: `0:${row.receipt_id}`,
      });
    }
  }

  entries.sort((a, b) => b.sortAt.localeCompare(a.sortAt) || b.sortId.localeCompare(a.sortId) || b.sortSeq - a.sortSeq);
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
      ? db.query<{ rowid: number; receipt_id: string; at: string | null }, []>("SELECT rowid, receipt_id, at FROM canon_receipts ORDER BY rowid DESC LIMIT 1").get()
      : null;
    const c = hasClaims
      ? db.query<{ rowid: number; created_at: string }, []>("SELECT rowid, created_at FROM claims ORDER BY rowid DESC LIMIT 1").get()
      : null;
    return {
      ref, kind: "head", snapshot_id: null, receipt_id: r?.receipt_id ?? null,
      receipt_rowid: r?.rowid ?? 0, claim_rowid: c?.rowid ?? 0, at: r?.at ?? c?.created_at ?? new Date().toISOString(),
    };
  }

  if (tableExists(db, "memory_snapshots")) {
    const snap = db.query<MemorySnapshot, [string, string]>("SELECT * FROM memory_snapshots WHERE snapshot_id = ? OR name = ? LIMIT 1").get(ref, ref);
    if (snap !== null) {
      return {
        ref, kind: "snapshot", snapshot_id: snap.snapshot_id, receipt_id: snap.receipt_watermark,
        receipt_rowid: snap.receipt_rowid, claim_rowid: snap.claim_rowid, at: snap.created_at,
      };
    }
  }

  if (hasReceipts) {
    const { atExpr } = canonReceiptSchema(db);
    const receipt = db
      .query<{ rowid: number; receipt_id: string; at: string }, [string]>(
        `SELECT rowid, receipt_id, ${atExpr} AS at FROM canon_receipts WHERE receipt_id = ? LIMIT 1`,
      )
      .get(ref);
    if (receipt !== null) {
      const effectiveAt = receipt.at ?? "";
      const claimRowid =
        hasClaims && effectiveAt.length > 0
          ? (db.query<{ rowid: number }, [string]>("SELECT max(rowid) AS rowid FROM claims WHERE created_at <= ?").get(effectiveAt)?.rowid ?? 0)
          : 0;
      return {
        ref, kind: "receipt", snapshot_id: null, receipt_id: receipt.receipt_id,
        receipt_rowid: receipt.rowid, claim_rowid: claimRowid, at: effectiveAt,
      };
    }
  }

  if (isRfc3339(ref)) {
    const r = hasReceipts
      ? db.query<{ rowid: number; receipt_id: string }, [string]>("SELECT rowid, receipt_id FROM canon_receipts WHERE at <= ? ORDER BY rowid DESC LIMIT 1").get(ref)
      : null;
    const c = hasClaims
      ? db.query<{ rowid: number }, [string]>("SELECT max(rowid) AS rowid FROM claims WHERE created_at <= ?").get(ref)
      : null;
    return { ref, kind: "timestamp", snapshot_id: null, receipt_id: r?.receipt_id ?? null, receipt_rowid: r?.rowid ?? 0, claim_rowid: c?.rowid ?? 0, at: ref };
  }

  throw new MemoryHistoryError("ref_not_found", `memory history ref not found: ${ref}`);
}

/** Diffs memory state between any two snapshot IDs, names, receipt IDs, RFC3339 timestamps, or HEAD/current. */
export function diffMemoryState(db: Database, fromRef: string, toRef: string): MemoryStateDiff {
  const from = resolveRef(db, fromRef);
  const to = resolveRef(db, toRef);
  const forward = from.receipt_rowid <= to.receipt_rowid && from.claim_rowid <= to.claim_rowid;
  const [loReceipt, hiReceipt] = [Math.min(from.receipt_rowid, to.receipt_rowid), Math.max(from.receipt_rowid, to.receipt_rowid)];
  const [loClaim, hiClaim] = [Math.min(from.claim_rowid, to.claim_rowid), Math.max(from.claim_rowid, to.claim_rowid)];

  const added_pages: MemoryPageDiff[] = [];
  const modified_pages: MemoryPageDiff[] = [];
  const reverted_pages: MemoryPageDiff[] = [];
  const supersededIdsFromReceipts = new Set<string>();

  if (hiReceipt > loReceipt && tableExists(db, "canon_receipts")) {
    const { stateCol } = canonReceiptSchema(db);
    const rows = db
      .query<
        { receipt_id: string; receipt_kind: ReceiptKind; page_path: string; page_action: PageAction; before_hash: string | null; after_hash: string; superseded: string; receipt_state: string | null },
        [number, number]
      >(
        `SELECT receipt_id, receipt_kind, page_path, page_action, before_hash, after_hash, superseded, ${stateCol}
         FROM canon_receipts WHERE rowid > ? AND rowid <= ? ORDER BY rowid ASC`,
      )
      .all(loReceipt, hiReceipt);

    const byPath = new Map<
      string,
      { before_hash: string | null; after_hash: string; actions: PageAction[]; receipt_ids: string[]; hasCreate: boolean; hasRevert: boolean; lastKind: ReceiptKind }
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
      } catch { /* ignore malformed superseded JSON */ }

      const existing = byPath.get(row.page_path);
      if (existing === undefined) {
        byPath.set(row.page_path, {
          before_hash: row.before_hash, after_hash: row.after_hash,
          actions: [row.page_action], receipt_ids: [row.receipt_id],
          hasCreate: row.receipt_kind === "write" && row.page_action === "create" && row.before_hash === null,
          hasRevert: row.receipt_kind === "revert", lastKind: row.receipt_kind,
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
        page_path, before_hash: agg.before_hash, after_hash: agg.after_hash,
        actions: agg.actions, receipt_ids: agg.receipt_ids, reverted: agg.hasRevert,
      };
      if (agg.lastKind === "revert") reverted_pages.push(entry);
      else if (agg.hasCreate && agg.before_hash === null) added_pages.push(entry);
      else modified_pages.push(entry);
    }
  }

  const added_claims: MemoryClaimDiff[] = [];
  const superseded_claims: MemoryClaimDiff[] = [];
  if (tableExists(db, "claims")) {
    const addedIds: string[] = [];
    if (hiClaim > loClaim) {
      for (const row of db.query<MemoryClaimDiff, [number, number]>(`SELECT ${CLAIM_DIFF_COLS} FROM claims WHERE rowid > ? AND rowid <= ? ORDER BY rowid ASC`).all(loClaim, hiClaim)) {
        added_claims.push(row);
        addedIds.push(row.claim_id);
      }
    }
    if (addedIds.length > 0 || supersededIdsFromReceipts.size > 0) {
      superseded_claims.push(
        ...db
          .query<MemoryClaimDiff, [string, string]>(
            `SELECT ${CLAIM_DIFF_COLS} FROM claims
             WHERE superseded_by IN (SELECT value FROM json_each(?)) OR claim_id IN (SELECT value FROM json_each(?))
             ORDER BY rowid ASC`,
          )
          .all(JSON.stringify(addedIds), JSON.stringify([...supersededIdsFromReceipts])),
      );
    }
  }

  const parts: string[] = [];
  const addPart = (prefix: string, n: number, noun: string) => { if (n > 0) parts.push(`${prefix}${n} ${noun}${n === 1 ? "" : "s"}`); };
  addPart("+", added_pages.length, "added page");
  addPart("~", modified_pages.length, "modified page");
  addPart("", reverted_pages.length, "reverted page");
  addPart("+", added_claims.length, "claim");
  addPart("", superseded_claims.length, "superseded claim");

  return {
    from, to, direction: forward ? "forward" : "reverse",
    added_pages, modified_pages, reverted_pages, added_claims, superseded_claims,
    summary: parts.length === 0 ? "no changes" : parts.join(", "),
  };
}

function currentFileHash(io: { vault_path: string }, relPath: string): string {
  assertPageRelPath(relPath);
  const files = canonFilesFor(io as never);
  if (files !== undefined) {
    const snap = files.read(relPath);
    if (snap === null) return ABSENT_PAGE_HASH;
    try { return hashBytes(snap.bytes); } finally { snap.close(); }
  }
  const fullPath = containedVaultFile(io.vault_path, relPath);
  return existsSync(fullPath) ? hashFile(fullPath) : ABSENT_PAGE_HASH;
}

function vaultFileExists(io: { vault_path: string }, relPath: string): boolean {
  const files = canonFilesFor(io as never);
  if (files !== undefined) {
    const snap = files.read(relPath);
    if (snap === null) return false;
    snap.close();
    return true;
  }
  return existsSync(containedVaultFile(io.vault_path, relPath));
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
      rawReceiptIds = tableExists(owned.db, "canon_receipts")
        ? owned.db
            .query<{ receipt_id: string }, [number]>(
              "SELECT receipt_id FROM canon_receipts WHERE rowid > ? AND receipt_kind = 'write' AND reverted_by IS NULL ORDER BY rowid DESC",
            )
            .all(resolved.receipt_rowid)
            .map((r) => r.receipt_id)
        : [];
    }
  } else {
    rawReceiptIds = [...new Set(target)];
  }
  if (rawReceiptIds.length === 0) return { target_ref: targetRef, loaded: [] };

  const rowidStmt = owned.db.query<{ rowid: number }, [string]>("SELECT rowid FROM canon_receipts WHERE receipt_id = ?");
  const loaded: { rowid: number; receipt: CanonReceipt }[] = [];
  for (const receiptId of rawReceiptIds) {
    const record = getCanonReceiptRecord(owned.db, receiptId);
    if (record !== null && isErasedReceipt(record)) throw new MemoryHistoryError("erased", `cannot revert erased receipt ${receiptId}`);
    const receipt = getCanonReceipt(owned.db, receiptId);
    if (receipt === null) throw new MemoryHistoryError("receipt_unknown", `unknown receipt ${receiptId}`);
    if (receipt.kind === "purge_rewrite") throw new MemoryHistoryError("purge_protected", `cannot revert purge rewrite receipt ${receiptId}`);
    if (receipt.reverted_by !== null) throw new MemoryHistoryError("already_reverted", `receipt ${receiptId} was already reverted by ${receipt.reverted_by}`);
    loaded.push({ rowid: rowidStmt.get(receiptId)?.rowid ?? 0, receipt });
  }

  loaded.sort((a, b) => b.receipt.at.localeCompare(a.receipt.at) || b.receipt.receipt_id.localeCompare(a.receipt.receipt_id) || b.rowid - a.rowid);
  const batchSet = new Set(loaded.map((i) => i.receipt.receipt_id));
  const newestByPath = new Map<string, CanonReceipt>();

  for (const { receipt } of loaded) {
    if (!newestByPath.has(receipt.page_path)) newestByPath.set(receipt.page_path, receipt);
    for (const after of laterReceiptsForPage(owned.db, receipt.page_path, { at: receipt.at, receipt_id: receipt.receipt_id })) {
      if (after.reverted_by === null && after.kind !== "revert" && !batchSet.has(after.receipt_id)) {
        throw new MemoryHistoryError("later_receipt_missing", `receipt ${receipt.receipt_id} on ${receipt.page_path} has later unincluded receipt ${after.receipt_id}`);
      }
    }
    if (receipt.archive_path !== null && !vaultFileExists(owned, receipt.archive_path)) {
      throw new MemoryHistoryError("archive_missing", `archive missing for receipt ${receipt.receipt_id}: ${receipt.archive_path}`);
    }
  }

  for (const [pagePath, newest] of newestByPath) {
    if (currentFileHash(owned, pagePath) !== newest.after_hash) {
      throw new MemoryHistoryError("page_changed", `page ${pagePath} on disk changed since receipt ${newest.receipt_id}`);
    }
  }
  return { target_ref: targetRef, loaded };
}

/** Pure read-only pre-validation and unwind plan shared by CLI --dry-run and revertMemoryBatch. */
export function planMemoryRevert(db: Database, vaultPath: string, target: string | readonly string[]): MemoryRevertPlan {
  const { target_ref, loaded } = validateAndPlanRevert({ db, vault_path: vaultPath }, target);
  return {
    target_ref,
    planned: loaded.map(({ receipt }) => ({
      receipt_id: receipt.receipt_id, page_path: receipt.page_path, page_action: receipt.page_action, at: receipt.at,
    })),
  };
}

/**
 * Atomically pre-validates and reverts a batch of canon receipts (or every
 * active write receipt after a snapshot) in reverse chronological order
 * through Kizuki's undoReceiptOwned reverser inside a single vault mutation lock.
 */
export async function revertMemoryBatch(
  db: Database,
  vaultPath: string,
  target: string | readonly string[],
  options: RevertMemoryBatchOptions = {},
): Promise<RevertMemoryBatchResult> {
  const io = snapshotCanonIo({
    db, vault_path: vaultPath,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.ids === undefined ? {} : { ids: options.ids }),
    ...(options.retrieval === undefined ? {} : { retrieval: options.retrieval }),
  });

  try {
    return await withCanonMutationAsync(io, async (scope, owned) => {
      const { target_ref, loaded } = validateAndPlanRevert(owned, target);
      if (loaded.length === 0) return { target_ref, count: 0, reverted: [] };
      const reverted: UndoReceiptResult[] = [];
      for (const { receipt } of loaded) {
        reverted.push(await undoReceiptOwned(scope, owned, receipt.receipt_id, options.budget === undefined ? {} : { budget: options.budget }));
      }
      return { target_ref, count: reverted.length, reverted };
    });
  } catch (error) {
    if (error instanceof MemoryHistoryError) throw error;
    if (error instanceof UndoError) throw new MemoryHistoryError(UNDO_ERROR_CODE_MAP[error.code] ?? "page_changed", error.message);
    if (error instanceof Error && "code" in error && (error as { code?: string }).code === "writer_busy") {
      throw new MemoryHistoryError("writer_busy", "canon writer is busy; retry batch revert");
    }
    throw error;
  }
}
