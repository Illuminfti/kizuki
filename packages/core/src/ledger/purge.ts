import { eraseWorldEventSupports } from "../world/erasure";
import { invalidateLocalSourcePort } from "./source-grants";
import { claimV2TablesPresent } from "./source-erasure";
import { VaultMutationError, type VaultMutationScope } from "../vault/mutation-scope";
import { bindCanonFiles, requireCanonFiles, snapshotCanonIo, withCanonMutationAsync, withCanonMutationSync } from "../canon/io";
import { settleWriteReservations } from "../serve/budget-ledger";
import { purgeExtractInputs } from "../serve/extract";
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { applyPurgeRewrite } from "../canon/apply";
import { eraseCanonStageTraces } from "../canon/stage-recovery";
import { CanonPageUnreadable, type CanonIo } from "../canon";
import { CanonWriteError } from "../canon/errors";
import { getClaim, markClaimsAfterPurge } from "../claims/store";
import { collectLegacyPurgeSubjects, parseLegacyIdentityEvidence, resolveLegacyIdentityRef, scanLegacyIdentityRows } from "../claims/identity";
import { PortError } from "../contracts/ports";
import { EVENT_LIMITS } from "../contracts/event";
import type { Claim } from "../contracts/proposal";
import type { AbsenceProof, ProvenanceAbsenceProof, RetrievalPort } from "../contracts/retrieval";
import { requireProvenanceErasure, validateAbsenceProof, validateProvenanceAbsenceProof, validateRetrievalMutationReport } from "../contracts/retrieval";
import { isPlainObject } from "../util/validate";
import { markDerivedHeld, readDerivedHolds } from "../derived-holds";
import { removeHeldPageEdges } from "../graph/graph";
import { removeSearchForPurge } from "../search/indexer";
// Import modules directly rather than retrieval/index to avoid the fts5 -> purge cycle.
import { FTS5_RETRIEVAL_ID, createFts5RetrievalPort } from "../retrieval/fts5";
import { FTS5_RETRIEVAL_STORE_REL } from "../retrieval/schema";
import { eventIdFromReference } from "../retrieval/ids";
import { withdrawForTombstone } from "../staging/producers";
import { sha256Hex } from "../util/hash";
import { isVisibleIdentifier } from "../util/opaque-identifier";
import { isUlid, ulid } from "../util/ulid";
import { parseFrontmatter } from "../vault/frontmatter";
import { loadCanonLimits } from "../vault/canon-limits";
import { listCanonPagesReport, type CanonPage } from "../vault/pages";
import { eventPurgeProofDigest, initPurgeOps, PURGE_SLA_SECONDS } from "./purge-schema";
import { capturePurgeClaimScope, compactLedger, erasePurgedPayloads, markSupportPurgedClaims, proveLocalStores, truncateLedgerLog, type PurgeErasure, type PurgeStoreProof } from "./purge-stores";
import { tableColumns, tableExists } from "./schema";

export { PURGE_SLA_SECONDS, PURGE_SCHEMA_VERSION, applyPurgeV5 } from "./purge-schema";

export const PURGE_REASON_MAX_BYTES = 240;
export const PURGE_PREVIEW_ID_LIMIT = 32;
export const PURGE_CONNECTOR_ID_MAX = 128;

export const PURGE_ERROR_CODES = [
  "empty_filter",
  "invalid_reason",
  "invalid_filter",
  "no_match",
  "delete_mismatch",
  "absence_failed",
  "canon_changed",
  "canon_scan_truncated",
  "identity_unsupported",
  "subject_namespace_required",
  "subject_source_required",
] as const;
export type PurgeErrorCode = (typeof PURGE_ERROR_CODES)[number];

const CONTROL_CHARS = /[\u0000-\u0008\u000A-\u001F\u007F]/;
const RECORDED_SELECTOR_KINDS = ["event", "connector", "record", "source", "subject", "event+connector"] as const;
const FILTER_DESCRIBE_KEYS = ["event_id", "connector_id", "subject_handle", "source_key", "source_record_id"] as const;
const INSERT_HOLD_SQL = "INSERT OR IGNORE INTO canon_holds (page_path, proposal_id, reason, held_at) VALUES (?, ?, ?, ?)";
type RecordedSelectorKind = (typeof RECORDED_SELECTOR_KINDS)[number];
type SqlParam = string | number | bigint | boolean | Uint8Array | null;

/** Test-only seams for the snapshot/lock window and crash-state fixtures. */
let afterCanonSnapshot: (() => void) | undefined;
let recoveryHook: ((stage: "phase-one-committed" | "discovery-held") => void) | undefined;

export function setPurgeRecoveryHook(hook?: typeof recoveryHook): void {
  recoveryHook = hook;
}

export function setAfterCanonSnapshot(hook?: () => void): void {
  afterCanonSnapshot = hook;
}

export class PurgeError extends Error {
  readonly code: PurgeErrorCode;
  readonly filter: PurgeFilter | undefined;

  constructor(code: PurgeErrorCode, message: string, filter?: PurgeFilter) {
    super(message);
    this.name = "PurgeError";
    this.code = code;
    this.filter = filter;
  }
}

export interface PurgeReceipt {
  receipt_id: string;
  event_id: string;
  connector_id: string;
  reason: string;
  purged_at: string;
}

export interface CanonHold {
  page_path: string;
  proposal_id: string;
  reason: string;
  held_at: string;
}

export interface PurgeOp {
  op_id: string;
  receipt_id: string;
  store: string;
  ids: string[];
  state: "pending" | "done";
  proof: PurgeProof | null;
  created_at: string;
  done_at: string | null;
}

export interface PurgeProof extends AbsenceProof {
  schema: "kizuki.purge-proof/v1";
  provenance: ProvenanceAbsenceProof;
}

export interface PurgeRewriteRef {
  page_path: string;
  receipt_id: string;
}

export type PurgeStorePresence = "configured" | "not_configured" | "unavailable";

export interface PurgeOutcome {
  receipts: PurgeReceipt[];
  withdrawn_proposals: string[];
  canon_holds: { page_path: string; proposal_id: string }[];
  purge_ops: PurgeOp[];
  rewritten: PurgeRewriteRef[];
  uncertain_pages: string[];
  /** What the final erasure step removed. Empty until every held page is rewritten. */
  erased: PurgeErasure;
}

export interface PurgeFilter {
  source_key?: string;
  event_id?: string;
  /** Required with subject_handle; the raw subject's emitting namespace. */
  connector_id?: string;
  /** Exact raw subject_id. Source-bound matches also require source_key. */
  subject_handle?: string;
  source_record_id?: string;
}

export interface PurgePreview {
  filter: PurgeFilter;
  reason: string;
  event_count: number;
  event_ids: string[];
  connector_ids: string[];
  affected_pages: string[];
  uncertain_pages: string[];
  search: "configured" | "not_configured";
  graph: "configured" | "not_configured";
  retrieval: PurgeStorePresence;
}

export interface PurgePhaseOptions {
  include_aliases?: boolean;
  now?: () => string;
  ids?: () => string;
  allow_empty?: boolean;
  /** When set, phase 1 records a purge_op for this store. `null` skips it. */
  retrieval_store?: string | null;
}

export interface PurgeRunOptions extends PurgePhaseOptions {
  retrieval?: RetrievalPort;
  /** Shared by the batches of one recovery sweep so one ledger compaction covers the rest. */
  sweep?: { compacted: boolean };
}

export interface PurgeVerifyReport {
  receipt_id: string;
  batch_id: string | null;
  proofs: PurgeProof[];
  stores: PurgeStoreProof[];
  operations: PurgeOperationResult[];
  pages_rewritten: number;
  hold_lifted: boolean;
  held_pages: string[];
  ok: boolean;
}

export interface PurgeOperationResult {
  op_id: string;
  store: string;
  state: "pending" | "done";
  proof: PurgeProof | null;
}

export interface PurgeHealthFailure {
  kind: "purge_op_stale" | "hold_stale" | "batch_discovery_stale";
  id: string;
  age_s: number;
}

export interface PurgeHealth {
  ok: boolean;
  failures: PurgeHealthFailure[];
}

export interface PendingPurgeReport {
  receipt_id: string;
  ok: boolean;
  error?: string;
}

export interface CompletedEventPurgeProof {
  readonly event_id: string;
  readonly purge_receipt_id: string;
  readonly batch_id: string;
  readonly proof_digest: string;
}

interface PurgeCandidate {
  event_id: string;
  connector_id: string;
  content_hash: string;
  source_record_id: string;
}

interface PurgeOpRow {
  op_id: string;
  receipt_id: string;
  store: string;
  ids: string;
  state: string;
  proof: string | null;
  created_at: string;
  done_at: string | null;
}

interface PageFingerprint {
  relPath: string;
  hash: string;
  page: CanonPage | null;
  sources: string[] | null;
}

interface RetrievalBinding {
  owned?: boolean;
  status: PurgeStorePresence;
  port: RetrievalPort | null;
}

interface PurgeBatch {
  batch_id: string;
  state: "discovering" | "ready" | "legacy_unresolved";
  created_at: string;
}

const hasPhysicalVault = (vaultPath: string): boolean => vaultPath !== ":memory:" && vaultPath.length > 0;
const utf8Bytes = (value: string): number => Buffer.byteLength(value, "utf8");
const hasRow = (db: Database, sql: string, ...params: SqlParam[]): boolean => db.query(sql).get(...params) !== null;
const emptyErasure = (): PurgeErasure => ({ archive_copies: [], claims: 0, proposals: 0, database_sealed: false });
const emptyOutcome = (): PurgeOutcome => ({
  receipts: [], withdrawn_proposals: [], canon_holds: [], purge_ops: [],
  rewritten: [], uncertain_pages: [], erased: emptyErasure(),
});
const proofIsEmpty = (proof: PurgeProof): boolean => proof.found.length === 0 && proof.provenance.found.length === 0;
const hasTypedCanonCodec = (db: Database): boolean =>
  tableExists(db, "canon_receipts") && tableColumns(db, "canon_receipts").includes("record_codec");

function describeFilter(filter: PurgeFilter): string {
  const parts: string[] = [];
  for (const key of FILTER_DESCRIBE_KEYS) {
    if (filter[key] !== undefined) parts.push(`${key}=${filter[key]}`);
  }
  return parts.join(" ");
}

export function normalizePurgeReason(reason: string): string {
  if (typeof reason !== "string") throw new PurgeError("invalid_reason", "purge reason must be a string");
  const trimmed = reason.trim();
  if (trimmed.length === 0) throw new PurgeError("invalid_reason", "purge reason must be non-empty");
  if (CONTROL_CHARS.test(trimmed)) throw new PurgeError("invalid_reason", "purge reason must not contain control characters");
  if (utf8Bytes(trimmed) > PURGE_REASON_MAX_BYTES) {
    throw new PurgeError("invalid_reason", `purge reason must be at most ${PURGE_REASON_MAX_BYTES} UTF-8 bytes`);
  }
  return trimmed;
}

export function listHistoricalConnectorIds(db: Database): string[] {
  const ids = new Set<string>();
  for (const table of ["events", "event_purges"] as const) {
    if (!tableExists(db, table)) continue;
    for (const row of db.query<{ connector_id: string }, []>(`SELECT DISTINCT connector_id FROM ${table} ORDER BY connector_id`).all()) {
      ids.add(row.connector_id);
    }
  }
  return [...ids].sort();
}

export function resolvePurgeConnectorId(db: Database, input: string): string {
  if (typeof input !== "string") throw new PurgeError("invalid_filter", "purge connector id must be a string");
  const trimmed = input.trim();
  if (trimmed.length === 0 || utf8Bytes(trimmed) > PURGE_CONNECTOR_ID_MAX) {
    throw new PurgeError("invalid_filter", "purge connector id is empty or too long");
  }
  if (CONTROL_CHARS.test(trimmed)) throw new PurgeError("invalid_filter", "purge connector id must not contain control characters");
  const known = new Set(listHistoricalConnectorIds(db));
  if (known.has(trimmed)) return trimmed;
  return trimmed.includes(".") ? trimmed : `kizuki.${trimmed}`;
}

function parseJsonStrings(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.every((item) => typeof item === "string") ? parsed : [];
  } catch { return []; }
}

/** Freed pages keep their bytes unless secure_delete is on while the delete runs. */
function enableSecureDelete(db: Database): () => void {
  const prior = db.query<{ secure_delete: number }, []>("PRAGMA secure_delete").get()?.secure_delete ?? 0;
  db.exec("PRAGMA secure_delete=ON");
  return () => db.exec(`PRAGMA secure_delete=${prior}`);
}

function remapBusyError(error: unknown, filter?: PurgeFilter): never {
  if (error instanceof VaultMutationError && error.code === "writer_busy") {
    throw new PurgeError("canon_changed", "canon writer is busy; retry purge", filter);
  }
  throw error;
}

function recordedSelectorKind(filter: PurgeFilter): RecordedSelectorKind | null {
  const event = filter.event_id !== undefined;
  const source = filter.source_key !== undefined;
  const connector = filter.connector_id !== undefined;
  const subject = filter.subject_handle !== undefined;
  const record = filter.source_record_id !== undefined;
  if (subject) return event || record || !connector ? null : "subject";
  const count = Number(event) + Number(source) + Number(connector) + Number(record);
  if (count === 1) return event ? "event" : connector ? "connector" : record ? "record" : source ? "source" : null;
  return count === 2 && event && connector ? "event+connector" : null;
}

function assertAliasExpansionUnavailable(filter: PurgeFilter, includeAliases: boolean): void {
  if (includeAliases && filter.subject_handle !== undefined) {
    throw new PurgeError("identity_unsupported", "identity authority unavailable", filter);
  }
}

function selector(db: Database, filter: PurgeFilter): { where: string; bindings: string[] } {
  if (filter.subject_handle !== undefined) {
    if (
      typeof filter.subject_handle !== "string" || filter.subject_handle.length === 0 ||
      utf8Bytes(filter.subject_handle) > EVENT_LIMITS.subjectIdBytes || !isVisibleIdentifier(filter.subject_handle)
    ) {
      throw new PurgeError("invalid_filter", "purge subject must be an exact valid raw subject id", filter);
    }
    if (filter.connector_id === undefined) {
      throw new PurgeError("subject_namespace_required", "subject purge requires connector_id (--connector ID); a bare subject id has no namespace", filter);
    }
    if (
      typeof filter.connector_id !== "string" || filter.connector_id.length === 0 ||
      utf8Bytes(filter.connector_id) > PURGE_CONNECTOR_ID_MAX || !isVisibleIdentifier(filter.connector_id) ||
      (filter.source_key !== undefined && !isUlid(filter.source_key))
    ) {
      throw new PurgeError("invalid_filter", "purge subject namespace or source key is invalid", filter);
    }
  }
  const conditions: string[] = [];
  const bindings: string[] = [];
  if (filter.source_key !== undefined) {
    conditions.push("EXISTS (SELECT 1 FROM source_event_bindings b WHERE b.event_id=events.event_id AND b.source_key=?)");
    bindings.push(filter.source_key);
  }
  if (filter.event_id !== undefined) { conditions.push("events.event_id = ?"); bindings.push(filter.event_id); }
  if (filter.connector_id !== undefined) { conditions.push("events.connector_id = ?"); bindings.push(filter.connector_id); }
  if (filter.source_record_id !== undefined) { conditions.push("events.source_record_id = ?"); bindings.push(filter.source_record_id); }
  if (filter.subject_handle !== undefined) {
    conditions.push("EXISTS (SELECT 1 FROM json_each(events.subjects) AS subject WHERE json_extract(subject.value, '$.subject_id') = ?)");
    bindings.push(filter.subject_handle);
  }
  if (conditions.length === 0) throw new PurgeError("empty_filter", "purgeEvents requires a non-empty filter", filter);
  const where = conditions.join(" AND ");
  if (
    filter.subject_handle !== undefined && filter.source_key === undefined &&
    tableExists(db, "source_event_bindings") &&
    hasRow(db, `SELECT 1 FROM events JOIN source_event_bindings subject_source ON subject_source.event_id=events.event_id WHERE ${where} LIMIT 1`, ...bindings)
  ) {
    throw new PurgeError("subject_source_required", "subject purge requires source_key (--source KEY) for source-bound evidence", filter);
  }
  return { where, bindings };
}

function loadCandidates(db: Database, filter: PurgeFilter): PurgeCandidate[] {
  const { where, bindings } = selector(db, filter);
  return db.query<PurgeCandidate, string[]>(
    `SELECT events.event_id, events.connector_id, events.content_hash, events.source_record_id
       FROM events WHERE ${where} ORDER BY events.accepted_at, events.event_id`,
  ).all(...bindings);
}

function pageSources(raw: unknown): string[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || !raw.every((source) => typeof source === "string")) return null;
  return raw.map(eventIdFromReference);
}

function retrievalPresence(vaultPath: string): Exclude<PurgeStorePresence, "unavailable"> {
  if (!hasPhysicalVault(vaultPath)) return "not_configured";
  const path = join(resolve(vaultPath), ".kizuki", "retrieval", FTS5_RETRIEVAL_ID, FTS5_RETRIEVAL_STORE_REL);
  return existsSync(path) ? "configured" : "not_configured";
}

/** Snapshot every canon page; refuse on truncated walk rather than proving totality over a partial scan. */
function collectCanonSnapshot(vaultPath: string): PageFingerprint[] {
  if (!hasPhysicalVault(vaultPath)) return [];
  const report = listCanonPagesReport(vaultPath);
  if (report.truncated) {
    const limits = loadCanonLimits(vaultPath);
    throw new PurgeError(
      "canon_scan_truncated",
      `purge refused: canon scan stopped at its bound (${limits.walk_files} files or ${limits.walk_bytes} bytes); the affected pages cannot be enumerated; raise max_scan_files or max_scan_bytes under [canon] in .kizuki/serve.toml`,
    );
  }
  const rows: PageFingerprint[] = [];
  for (const page of report.pages) {
    rows.push({ relPath: page.relPath, hash: page.contentHash, page, sources: pageSources(page.data["sources"]) });
  }
  for (const skipped of report.skipped) {
    rows.push({ relPath: skipped.relPath, hash: sha256Hex(readFileSync(join(vaultPath, skipped.relPath))), page: null, sources: null });
  }
  return rows;
}

function snapshotsMatch(a: readonly PageFingerprint[], b: readonly PageFingerprint[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]!.relPath !== b[i]!.relPath || a[i]!.hash !== b[i]!.hash) return false;
  }
  return true;
}

function matchPages(snapshot: readonly PageFingerprint[], purgedIds: ReadonlySet<string>): { affected: CanonPage[]; uncertain: string[] } {
  const affected: CanonPage[] = [];
  const uncertain: string[] = [];
  for (const row of snapshot) {
    if (row.page === null || row.sources === null) uncertain.push(row.relPath);
    else if (row.sources.some((source) => purgedIds.has(source))) affected.push(row.page);
  }
  return { affected, uncertain };
}

function holdPathsFor(snapshot: readonly PageFingerprint[], purgedIds: ReadonlySet<string>) {
  const matched = matchPages(snapshot, purgedIds);
  return {
    matched,
    holdPaths: new Set([...matched.affected.map((page) => page.relPath), ...matched.uncertain]),
  };
}

function assertSnapshotStillHolds(vaultPath: string, snapshot: readonly PageFingerprint[], holdPaths: ReadonlySet<string>): void {
  if (!hasPhysicalVault(vaultPath)) return;
  for (const row of snapshot) {
    if (!holdPaths.has(row.relPath)) continue;
    const path = row.page?.path ?? join(vaultPath, row.relPath);
    if (sha256Hex(readFileSync(path)) !== row.hash) {
      throw new PurgeError("canon_changed", `purge refused: canon page changed during purge (${row.relPath})`);
    }
  }
}

export function previewPurge(
  db: Database,
  vaultPath: string,
  filter: PurgeFilter,
  reason: string,
  options: PurgePhaseOptions = {},
): PurgePreview {
  const normalized = normalizePurgeReason(reason);
  assertAliasExpansionUnavailable(filter, options.include_aliases === true);
  const candidates = loadCandidates(db, filter);
  const matched = candidates.length === 0
    ? { affected: [] as CanonPage[], uncertain: [] as string[] }
    : matchPages(collectCanonSnapshot(vaultPath), new Set(candidates.map((row) => row.event_id)));
  return {
    filter,
    reason: normalized,
    event_count: candidates.length,
    event_ids: candidates.slice(0, PURGE_PREVIEW_ID_LIMIT).map((row) => row.event_id),
    connector_ids: [...new Set(candidates.map((row) => row.connector_id))].sort(),
    affected_pages: matched.affected.map((page) => page.relPath),
    uncertain_pages: matched.uncertain,
    search: tableExists(db, "search_docs") ? "configured" : "not_configured",
    graph: tableExists(db, "graph_edges") ? "configured" : "not_configured",
    retrieval: retrievalPresence(vaultPath),
  };
}

function claimsCiting(db: Database, eventIds: readonly string[]): Claim[] {
  if (!tableExists(db, "claims") || eventIds.length === 0) return [];
  const rows = db.query<{ claim_id: string }, [string]>(
    `SELECT claim_id FROM claims
      WHERE EXISTS (SELECT 1 FROM json_each(claims.provenance) p WHERE p.value IN (SELECT value FROM json_each(?)))
      ORDER BY created_at ASC, claim_id ASC`,
  ).all(JSON.stringify(eventIds));
  const out: Claim[] = [];
  for (const row of rows) {
    const claim = getClaim(db, row.claim_id);
    if (claim !== null) out.push(claim);
  }
  return out;
}

/** Remove rebuildable local ontology cache files so purged data cannot be served. */
function invalidateDerivedOntologyForPurge(vaultPath: string): void {
  if (!hasPhysicalVault(vaultPath)) return;
  const base = join(resolve(vaultPath), ".kizuki", "ontology.sqlite");
  for (const candidate of [base, `${base}-wal`, `${base}-shm`]) {
    try { rmSync(candidate, { force: true }); } catch { /* ignore absent cache files */ }
  }
}

/** Remove every local projection supported by erased evidence before rewriting. */
function removeDerivedForPurge(db: Database, eventIds: readonly string[], pageIds: readonly string[], pages: readonly CanonPage[]): string[] {
  const removed = new Set(removeSearchForPurge(db, eventIds, pageIds));
  if (tableExists(db, "graph_edges")) {
    const pageJson = JSON.stringify(pageIds);
    db.query<never, [string, string, string]>(
      `WITH erased(id) AS (SELECT value FROM json_each(?))
       DELETE FROM graph_edges
        WHERE src IN (SELECT id FROM erased UNION ALL SELECT 'event:' || id FROM erased)
           OR dst IN (SELECT id FROM erased UNION ALL SELECT 'event:' || id FROM erased)
           OR src IN (SELECT value FROM json_each(?))
           OR dst IN (SELECT value FROM json_each(?))
           OR EXISTS (SELECT 1 FROM json_each(graph_edges.provenance) AS p JOIN erased AS e ON p.value = e.id OR p.value = 'event:' || e.id)`,
    ).run(JSON.stringify(eventIds), pageJson, pageJson);
    removeHeldPageEdges(db, pages);
  }
  markDerivedHeld(db, "search", readDerivedHolds(db).paths.size);
  return [...removed];
}

function listOps(db: Database, receiptId?: string): PurgeOp[] {
  if (!tableExists(db, "purge_ops")) return [];
  const cols = "op_id, receipt_id, store, ids, state, proof, created_at, done_at";
  const rows = receiptId === undefined
    ? db.query<PurgeOpRow, []>(`SELECT ${cols} FROM purge_ops ORDER BY created_at, op_id`).all()
    : db.query<PurgeOpRow, [string]>(`SELECT ${cols} FROM purge_ops WHERE receipt_id = ? ORDER BY created_at, op_id`).all(receiptId);
  return rows.map((row) => {
    let proof: PurgeProof | null = null;
    if (row.proof !== null && row.proof.length > 0) {
      try { proof = JSON.parse(row.proof) as PurgeProof; } catch { proof = null; }
    }
    return {
      op_id: row.op_id,
      receipt_id: row.receipt_id,
      store: row.store,
      ids: parseJsonStrings(row.ids),
      state: row.state === "done" ? "done" : "pending",
      proof,
      created_at: row.created_at,
      done_at: row.done_at,
    };
  });
}

export function readHolds(db: Database): CanonHold[] {
  if (!tableExists(db, "canon_holds")) return [];
  return db.query<CanonHold, []>("SELECT page_path, proposal_id, reason, held_at FROM canon_holds ORDER BY page_path, proposal_id").all();
}

export function isHeld(db: Database, page_path: string): boolean {
  return tableExists(db, "canon_holds") && hasRow(db, "SELECT 1 AS held FROM canon_holds WHERE page_path = ? LIMIT 1", page_path);
}

export function inspectPurgeHealth(db: Database, now: string = new Date().toISOString()): PurgeHealth {
  const failures: PurgeHealthFailure[] = [];
  const end = Date.parse(now);
  const checkStale = (kind: PurgeHealthFailure["kind"], id: string, from: string): void => {
    const start = Date.parse(from);
    const age = Number.isFinite(start) && Number.isFinite(end) ? Math.floor((end - start) / 1000) : 0;
    if (age > PURGE_SLA_SECONDS) failures.push({ kind, id, age_s: age });
  };
  for (const op of listOps(db)) if (op.state === "pending") checkStale("purge_op_stale", op.op_id, op.created_at);
  for (const hold of readHolds(db)) checkStale("hold_stale", `${hold.page_path}:${hold.proposal_id}`, hold.held_at);
  if (tableExists(db, "purge_batches")) {
    for (const batch of db.query<{ batch_id: string; created_at: string }, []>("SELECT batch_id,created_at FROM purge_batches WHERE state!='ready'").all()) {
      checkStale("batch_discovery_stale", batch.batch_id, batch.created_at);
    }
  }
  return { ok: failures.length === 0, failures };
}

export function createVaultFts5Port(vaultPath: string, clock: () => string = () => new Date().toISOString()): RetrievalPort {
  const vault = resolve(vaultPath);
  return createFts5RetrievalPort({
    vault_path: vault,
    data_dir: join(vault, ".kizuki", "retrieval", FTS5_RETRIEVAL_ID),
    config: Object.freeze({}),
    secrets: async () => { throw new PortError("unavailable", "purge does not resolve secrets", false); },
    clock,
    logger: () => {},
  });
}

function bindRetrieval(vaultPath: string, provided: RetrievalPort | undefined, clock: () => string): RetrievalBinding {
  if (provided !== undefined) return { status: "configured", port: provided };
  if (retrievalPresence(vaultPath) === "not_configured") return { status: "not_configured", port: null };
  try { return { status: "configured", port: createVaultFts5Port(vaultPath, clock), owned: true }; }
  catch { return { status: "unavailable", port: null }; }
}

function scanLegacyIdentityOrFail(db: Database) {
  try { return scanLegacyIdentityRows(db); }
  catch { throw new PurgeError("absence_failed", "identity link verification exceeded its bounded limit"); }
}

function eraseLegacyIdentityLinks(db: Database, eventIds: ReadonlySet<string>, claimIds: ReadonlySet<string>, subjectRefs: ReadonlySet<string>): void {
  if (!tableExists(db, "identity_links")) return;
  const rows = scanLegacyIdentityOrFail(db);
  const remove = db.query<never, [string, string]>("DELETE FROM identity_links WHERE subject_a = ? AND subject_b = ?");
  for (const row of rows) {
    const endpointErased = subjectRefs.has(row.subject_a) || subjectRefs.has(row.subject_b);
    const parsed = parseLegacyIdentityEvidence(row.evidence);
    const supportErased = parsed.ok && parsed.refs.some((ref) => resolveLegacyIdentityRef(db, ref, eventIds, claimIds) === "erased");
    if (endpointErased || supportErased) remove.run(row.subject_a, row.subject_b);
  }
}

function assertLegacyIdentityAbsent(db: Database, eventIds: ReadonlySet<string>, claimIds: ReadonlySet<string>, subjectRefs: ReadonlySet<string>): void {
  if (!tableExists(db, "identity_links")) return;
  for (const row of scanLegacyIdentityOrFail(db)) {
    if (subjectRefs.has(row.subject_a) || subjectRefs.has(row.subject_b)) {
      throw new PurgeError("absence_failed", "purge retained an erased identity endpoint");
    }
    const parsed = parseLegacyIdentityEvidence(row.evidence);
    if (!parsed.ok) throw new PurgeError("absence_failed", "identity link evidence is malformed or unresolved");
    if (parsed.refs.some((ref) => resolveLegacyIdentityRef(db, ref, eventIds, claimIds) !== "current")) {
      throw new PurgeError("absence_failed", "purge retained erased identity support");
    }
  }
}

function readBatch(db: Database, receiptId: string): PurgeBatch | null {
  return db.query<PurgeBatch, [string, string]>(
    `SELECT batch_id,state,created_at FROM purge_batches
      WHERE batch_id=(SELECT batch_id FROM purge_batch_receipts WHERE receipt_id=?) OR batch_id=? LIMIT 1`,
  ).get(receiptId, receiptId);
}

/** Pending store work, discovery, holds, and unsealed erasures share one canonical recovery entry. */
export function listPurgeRecoveryReceipts(db: Database): string[] {
  const receipts = new Set<string>();
  const hasBatches = tableExists(db, "purge_batches");
  if (hasBatches) {
    for (const row of db.query<{ batch_id: string }, []>("SELECT batch_id FROM purge_batches WHERE state!='ready'").all()) {
      receipts.add(row.batch_id);
    }
  }
  for (const op of listOps(db)) {
    if (op.state === "pending") receipts.add(readBatch(db, op.receipt_id)?.batch_id ?? op.receipt_id);
  }
  for (const hold of readHolds(db)) {
    receipts.add(readBatch(db, hold.proposal_id)?.batch_id ?? hold.proposal_id);
  }
  if (hasBatches && tableExists(db, "purge_erasures")) {
    for (const row of db.query<{ batch_id: string }, []>(
      "SELECT batch_id FROM purge_batches WHERE state='ready' AND batch_id NOT IN (SELECT batch_id FROM purge_erasures WHERE sealed = 1)",
    ).all()) {
      receipts.add(row.batch_id);
    }
  }
  return [...receipts].sort();
}

export function purgeNeedsCompletion(db: Database, receiptId: string): boolean {
  const batch = readBatch(db, receiptId);
  return listPurgeRecoveryReceipts(db).includes(batch?.batch_id ?? receiptId);
}

/** Finish every incomplete purge batch. One batch failing does not stop the others. */
export async function resumePendingPurges(db: Database, vaultPath: string, options: PurgeRunOptions = {}): Promise<PendingPurgeReport[]> {
  const reports: PendingPurgeReport[] = [];
  const sweep = options.sweep ?? { compacted: false };
  for (const receiptId of listPurgeRecoveryReceipts(db)) {
    try {
      reports.push({ receipt_id: receiptId, ok: (await resumePurge(db, vaultPath, receiptId, { ...options, sweep })).ok });
    } catch (error) {
      reports.push({ receipt_id: receiptId, ok: false, error: error instanceof PurgeError ? error.code : "resume_failed" });
    }
  }
  return reports;
}

function batchEventIds(db: Database, batchId: string): string[] {
  return db.query<{ event_id: string }, [string, string]>(
    `SELECT DISTINCT event_id FROM (
       SELECT e.event_id FROM purge_batch_receipts m JOIN event_purges e USING(receipt_id) WHERE m.batch_id=?
       UNION SELECT b.event_id FROM source_event_bindings b JOIN source_grants g USING(source_key) WHERE g.purge_receipt_id=?
     ) ORDER BY event_id`,
  ).all(batchId, batchId).map((row) => row.event_id);
}

function* proofChunks(ids: readonly string[]): Generator<string[]> {
  for (let offset = 0; offset < ids.length; offset += 500) yield ids.slice(offset, offset + 500);
}

function anyPurgedEventPresent(db: Database, eventIds: readonly string[]): boolean {
  if (!tableExists(db, "events")) return false;
  for (const ids of proofChunks(eventIds)) {
    if (hasRow(db, `SELECT 1 FROM events WHERE event_id IN (${ids.map(() => "?").join(",")}) LIMIT 1`, ...ids)) return true;
  }
  return false;
}

function eventPurgeProofSchemaPresent(db: Database): boolean {
  return tableExists(db, "event_purge_proofs") && tableExists(db, "event_purges") && tableColumns(db, "event_purges").includes("proof_digest");
}

function eventPurgeIntegrityOk(db: Database, batchId: string): boolean {
  const hasEventPurges = tableExists(db, "purge_batch_receipts") && tableExists(db, "event_purges") &&
    hasRow(db, "SELECT 1 FROM purge_batch_receipts m JOIN event_purges e USING(receipt_id) WHERE m.batch_id = ? LIMIT 1", batchId);
  if (!eventPurgeProofSchemaPresent(db)) return !hasEventPurges;
  if (!tableExists(db, "purge_batch_receipts")) return true;
  if (hasRow(db, `SELECT 1 FROM purge_batch_receipts m JOIN event_purges e USING(receipt_id)
      LEFT JOIN event_purge_proofs x ON x.receipt_id = m.receipt_id WHERE m.batch_id = ? AND x.receipt_id IS NULL LIMIT 1`, batchId)) {
    return false;
  }
  const selectorSql = RECORDED_SELECTOR_KINDS.map((kind) => `'${kind}'`).join(", ");
  if (hasRow(db, `SELECT 1 FROM purge_batch_receipts m JOIN event_purge_proofs x USING(receipt_id)
      WHERE m.batch_id = ? AND (
        length(x.content_hash) != 64 OR x.content_hash GLOB '*[^0-9a-f]*'
        OR length(CAST(x.source_record_id AS BLOB)) NOT BETWEEN 1 AND ${EVENT_LIMITS.sourceRecordIdBytes}
        OR (x.selector_kind IS NOT NULL AND x.selector_kind NOT IN (${selectorSql}))
      ) LIMIT 1`, batchId)) {
    return false;
  }
  const proofs = db.query<{ proof_digest: string | null; content_hash: string; source_record_id: string; selector_kind: string | null }, [string]>(
    `SELECT e.proof_digest, x.content_hash, x.source_record_id, x.selector_kind
       FROM purge_batch_receipts m JOIN event_purges e USING(receipt_id) JOIN event_purge_proofs x USING(receipt_id)
      WHERE m.batch_id = ?`,
  ).all(batchId);
  for (const proof of proofs) {
    if (proof.proof_digest !== eventPurgeProofDigest(proof.content_hash, proof.source_record_id, proof.selector_kind)) return false;
  }
  return !hasRow(db, `SELECT 1 FROM purge_batch_receipts m JOIN event_purges e USING(receipt_id)
      JOIN event_purge_proofs x USING(receipt_id)
      JOIN events live ON live.connector_id = e.connector_id AND live.source_record_id = x.source_record_id AND live.content_hash = x.content_hash
     WHERE m.batch_id = ? LIMIT 1`, batchId);
}

function eventPurgeProofsCorrupt(db: Database, batchId: string): boolean {
  return eventPurgeProofSchemaPresent(db) && !eventPurgeIntegrityOk(db, batchId);
}

/** Retained typed history remains purge-owned even when undo removed the live page. */
function typedHistoryPaths(db: Database, eventIds: ReadonlySet<string>): string[] {
  if (!hasTypedCanonCodec(db)) return [];
  const rows = db.query<{ page_path: string }, [string]>(
    "SELECT DISTINCT c.page_path FROM canon_receipts c JOIN json_each(c.provenance) p WHERE c.record_codec='kizuki.canon-receipt/v2' AND c.receipt_state='retained' AND p.value IN (SELECT value FROM json_each(?)) ORDER BY c.page_path LIMIT 8193",
  ).all(JSON.stringify([...eventIds]));
  if (rows.length > 8192) throw new PurgeError("absence_failed", "typed canon history exceeds purge bound");
  return rows.map((row) => row.page_path);
}

function typedHistorySources(db: Database, pagePath: string): string[] {
  if (!hasTypedCanonCodec(db)) return [];
  return db.query<{ event_id: string }, [string]>(
    "SELECT DISTINCT p.value AS event_id FROM canon_receipts c JOIN json_each(c.provenance) p WHERE c.page_path=? AND c.record_codec='kizuki.canon-receipt/v2' AND c.receipt_state='retained' ORDER BY p.value LIMIT 32769",
  ).all(pagePath).map((row) => row.event_id);
}

function isOpProofValid(db: Database, op: PurgeOp, eventIds: readonly string[]): boolean {
  if (op.state !== "done") return false;
  try { return proofIsEmpty(checkedPurgeProof(op.proof, op, eventIds)); }
  catch { return false; }
}

/** Exact recorded absence authority reused by typed canon erasure and its recovery. */
export function completedEventPurgeProofs(db: Database, eventIds: readonly string[]): CompletedEventPurgeProof[] | null {
  const ids = [...new Set(eventIds)].sort();
  if (ids.length === 0 || ids.length > 32768 || anyPurgedEventPresent(db, ids)) return null;
  const result: CompletedEventPurgeProof[] = [];
  const checked = new Set<string>();
  const selectProof = db.prepare<CompletedEventPurgeProof, [string]>(
    "SELECT e.event_id,e.receipt_id AS purge_receipt_id,m.batch_id,e.proof_digest FROM event_purges e JOIN purge_batch_receipts m USING(receipt_id) WHERE e.event_id=? ORDER BY e.receipt_id LIMIT 2",
  );
  for (const eventId of ids) {
    const rows = selectProof.all(eventId);
    const row = rows[0];
    if (rows.length !== 1 || row === undefined || typeof row.proof_digest !== "string") return null;
    if (!checked.has(row.batch_id)) {
      if (readBatch(db, row.batch_id)?.state !== "ready" || eventPurgeProofsCorrupt(db, row.batch_id)) return null;
      const batchEvents = batchEventIds(db, row.batch_id);
      if (listOps(db, row.batch_id).some((op) => !isOpProofValid(db, op, batchEvents))) return null;
      checked.add(row.batch_id);
    }
    result.push(row);
  }
  return result;
}

/**
 * Phase 1: short SQLite transaction (RFC 0002 section 13.1). Canon is scanned
 * before the write lock. Holds land before derived stores are touched.
 */
export function purgeEvents(
  db: Database,
  vaultPath: string,
  filter: PurgeFilter,
  reason: string,
  options: PurgePhaseOptions = {},
): PurgeOutcome {
  const io = snapshotCanonIo({ db, vault_path: vaultPath });
  filter = Object.freeze({ ...filter });
  options = Object.freeze({ ...options });
  const restoreSecureDelete = enableSecureDelete(db);
  try {
    return withCanonMutationSync(io, (scope, owned) => {
      if (tableExists(owned.db, "canon_write_reservations")) settleWriteReservations(owned.db, owned.vault_path);
      return purgeEventsOwned(scope, owned, filter, reason, options);
    });
  } catch (error) {
    remapBusyError(error, filter);
  } finally {
    restoreSecureDelete();
  }
}

function purgeEventsOwned(
  scope: VaultMutationScope,
  io: CanonIo,
  filter: PurgeFilter,
  reason: string,
  options: PurgePhaseOptions = {},
): PurgeOutcome {
  requireCanonFiles(scope, io);
  const { db, vault_path: vaultPath } = io;
  initPurgeOps(db);
  const recordedReason = normalizePurgeReason(reason);
  assertAliasExpansionUnavailable(filter, options.include_aliases === true);
  const requireCandidates = (rows: PurgeCandidate[]): PurgeOutcome | null => {
    if (rows.length > 0) return null;
    if (options.allow_empty === true) return emptyOutcome();
    throw new PurgeError("no_match", `purge matched no events for ${describeFilter(filter)}`, filter);
  };
  const emptyBefore = requireCandidates(loadCandidates(db, filter));
  if (emptyBefore !== null) return emptyBefore;

  const snapshot = collectCanonSnapshot(vaultPath);
  afterCanonSnapshot?.();
  const retrievalStore = options.retrieval_store !== undefined
    ? options.retrieval_store
    : retrievalPresence(vaultPath) === "configured" ? FTS5_RETRIEVAL_ID : null;

  let settledInPhaseOne = false;
  const outcome = db.transaction((): PurgeOutcome => {
    settledInPhaseOne = false;
    const candidates = loadCandidates(db, filter);
    const emptyInTx = requireCandidates(candidates);
    if (emptyInTx !== null) return emptyInTx;

    const purgedIds = new Set(candidates.map((row) => row.event_id));
    let subjectRefs: Set<string>;
    try { subjectRefs = collectLegacyPurgeSubjects(db, purgedIds); }
    catch { throw new PurgeError("absence_failed", "purge subject snapshot is malformed or exceeds its bound"); }

    const purgedAt = options.now?.() ?? new Date().toISOString();
    const batchReceipt = options.ids?.() ?? ulid();
    db.query("INSERT INTO purge_batches VALUES(?,'discovering',?)").run(batchReceipt, purgedAt);
    markDerivedHeld(db, "search", 1);
    markDerivedHeld(db, "graph", 1);
    purgeExtractInputs(db, purgedIds, { receipt_id: batchReceipt, created_at: purgedAt });
    const { matched, holdPaths } = holdPathsFor(snapshot, purgedIds);
    assertSnapshotStillHolds(vaultPath, snapshot, holdPaths);
    for (const path of typedHistoryPaths(db, purgedIds)) holdPaths.add(path);

    const insertHoldStmt = db.prepare(INSERT_HOLD_SQL);
    const holds: { page_path: string; proposal_id: string }[] = [];
    for (const relPath of holdPaths) {
      insertHoldStmt.run(relPath, batchReceipt, recordedReason, purgedAt);
      holds.push({ page_path: relPath, proposal_id: batchReceipt });
    }
    holds.sort((left, right) => (left.page_path < right.page_path ? -1 : left.page_path > right.page_path ? 1 : 0));

    const selectorKind = recordedSelectorKind(filter);
    capturePurgeClaimScope(db, batchReceipt, [...purgedIds]);

    const insertReceipt = db.query<never, [string, string, string, string, string, string]>(
      "INSERT INTO event_purges (receipt_id, event_id, connector_id, reason, purged_at, proof_digest) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const insertProof = db.query<never, [string, string, string, string | null]>(
      "INSERT INTO event_purge_proofs (receipt_id, content_hash, source_record_id, selector_kind) VALUES (?, ?, ?, ?)",
    );
    const deleteEvent = db.query<{ event_id: string }, [string]>("DELETE FROM events WHERE event_id = ? RETURNING event_id");
    const deleteSupportEvents = claimV2TablesPresent(db)
      ? db.query<never, [string]>("DELETE FROM claim_v2_support_events WHERE event_id = ?")
      : null;
    const insertSuppressionSource = tableExists(db, "purge_suppression_sources") && tableExists(db, "source_event_bindings")
      ? db.query<never, [string, string]>(
          "INSERT OR IGNORE INTO purge_suppression_sources (receipt_id, source_key) SELECT ?, source_key FROM source_event_bindings WHERE event_id = ?",
        )
      : null;
    const insertBatchReceipt = db.query<never, [string, string]>("INSERT INTO purge_batch_receipts VALUES(?,?)");

    const receipts: PurgeReceipt[] = [];
    for (const candidate of candidates) {
      const receipt: PurgeReceipt = {
        receipt_id: receipts.length === 0 ? batchReceipt : options.ids?.() ?? ulid(),
        event_id: candidate.event_id,
        connector_id: candidate.connector_id,
        reason: recordedReason,
        purged_at: purgedAt,
      };
      insertReceipt.run(
        receipt.receipt_id, receipt.event_id, receipt.connector_id, receipt.reason, receipt.purged_at,
        eventPurgeProofDigest(candidate.content_hash, candidate.source_record_id, selectorKind),
      );
      insertProof.run(receipt.receipt_id, candidate.content_hash, candidate.source_record_id, selectorKind);
      insertSuppressionSource?.run(receipt.receipt_id, candidate.event_id);
      insertBatchReceipt.run(receipt.receipt_id, batchReceipt);
      eraseWorldEventSupports(db, candidate.event_id);
      deleteSupportEvents?.run(candidate.event_id);
      const deleted = deleteEvent.all(candidate.event_id);
      if (deleted.length !== 1) {
        throw new PurgeError("delete_mismatch", `purge deleted ${deleted.length} rows for ${candidate.event_id}; expected 1`);
      }
      receipts.push(receipt);
    }

    const eventIds = candidates.map(({ event_id }) => event_id);
    const pageIds = matched.affected.map((page) => page.id).filter((id) => id.length > 0);
    const derivedDocIds = removeDerivedForPurge(db, eventIds, pageIds, snapshot.flatMap((row) => (row.page === null ? [] : [row.page])));
    invalidateDerivedOntologyForPurge(vaultPath);

    const citing = claimsCiting(db, eventIds);
    const claimIdSet = new Set(citing.map((claim) => claim.claim_id));
    eraseLegacyIdentityLinks(db, purgedIds, claimIdSet, subjectRefs);
    markClaimsAfterPurge(db, purgedAt);
    const supportPurged = markSupportPurgedClaims(db, batchReceipt, purgedAt);
    assertLegacyIdentityAbsent(db, purgedIds, claimIdSet, subjectRefs);

    const withdrawn = new Set<string>();
    if (tableExists(db, "proposals")) {
      for (const eventId of eventIds) {
        for (const proposalId of withdrawForTombstone(db, eventId)) withdrawn.add(proposalId);
      }
    }

    const ops: PurgeOp[] = [];
    if (retrievalStore !== null) {
      const retrievalClaimIds = [...new Set([...claimIdSet, ...supportPurged])];
      const op: PurgeOp = {
        op_id: options.ids?.() ?? ulid(),
        receipt_id: batchReceipt,
        store: retrievalStore,
        ids: [...new Set([
          ...eventIds.map((id) => `event:${id}`),
          ...pageIds.map((id) => `page:${id}`),
          ...retrievalClaimIds.map((id) => `claim:${id}`),
          ...derivedDocIds,
        ])],
        state: "pending",
        proof: null,
        created_at: purgedAt,
        done_at: null,
      };
      db.query(
        "INSERT INTO purge_ops (op_id, receipt_id, store, ids, state, proof, created_at, done_at) VALUES (?, ?, ?, ?, ?, NULL, ?, NULL)",
      ).run(op.op_id, op.receipt_id, op.store, JSON.stringify(op.ids), op.state, op.created_at);
      ops.push(op);
    }

    // Confirm unchanged canon inventory in-tx when no crash/test hook is active to skip a second write transaction.
    if (recoveryHook === undefined && afterCanonSnapshot === undefined && snapshotsMatch(snapshot, collectCanonSnapshot(vaultPath))) {
      db.query("UPDATE purge_batches SET state='ready' WHERE batch_id=?").run(batchReceipt);
      settledInPhaseOne = true;
    }

    return {
      receipts,
      withdrawn_proposals: [...withdrawn].sort(),
      canon_holds: holds,
      purge_ops: ops,
      rewritten: [],
      uncertain_pages: matched.uncertain,
      erased: emptyErasure(),
    };
  }).immediate();

  const erasedIds = outcome.receipts.map((receipt) => receipt.event_id);
  if (erasedIds.length > 0) {
    const leftover = db.query<{ event_id: string }, string[]>(
      `SELECT event_id FROM events WHERE event_id IN (${erasedIds.map(() => "?").join(", ")}) ORDER BY event_id`,
    ).all(...erasedIds);
    if (leftover.length > 0) {
      throw new PurgeError("absence_failed", `purge receipt claimed deletion but ${leftover.length} event(s) remain`);
    }
  }
  recoveryHook?.("phase-one-committed");
  const batchId = outcome.receipts[0]?.receipt_id;
  if (batchId !== undefined && !settledInPhaseOne) {
    const discovered = catchUpHolds(db, vaultPath, batchId);
    outcome.canon_holds = discovered.holds;
    outcome.uncertain_pages = discovered.uncertain;
    outcome.purge_ops = listOps(db, batchId);
  }
  return outcome;
}

function ownedErasureProof(db: Database, receiptId: string, op: PurgeOp, at: string): PurgeProof | null {
  if (!tableExists(db, "source_retrieval_stores")) return null;
  if (!hasRow(db, "SELECT 1 FROM source_grants g JOIN source_retrieval_stores s ON s.source_key=g.source_key WHERE g.purge_receipt_id=? AND s.store_id=? AND s.status IN ('maintained','absent')", receiptId, `local:${op.store}`)) {
    return null;
  }
  return {
    schema: "kizuki.purge-proof/v1",
    checked: op.ids.length,
    found: [],
    store: op.store,
    method: "owned-generation-erasure",
    at,
    provenance: { scope: "event-provenance/v1", checked: batchEventIds(db, receiptId).length, found: [], store: op.store, method: "owned-generation-erasure", at },
  };
}

function checkedPurgeProof(value: unknown, op: PurgeOp, eventIds: readonly string[]): PurgeProof {
  const proof = validateAbsenceProof(value, op.ids);
  if (!isPlainObject(value) || value["schema"] !== "kizuki.purge-proof/v1") {
    throw new PurgeError("absence_failed", "purge proof has no versioned provenance scope");
  }
  const provenance = validateProvenanceAbsenceProof(value["provenance"], eventIds);
  if (proof.store !== op.store || provenance.store !== op.store) {
    throw new PurgeError("absence_failed", "purge proof names a different store");
  }
  return { ...proof, schema: "kizuki.purge-proof/v1", provenance };
}

function assertStoreMatches(port: RetrievalPort, op: PurgeOp): void {
  if (port.descriptor.id !== op.store) throw new PurgeError("absence_failed", "purge retrieval binding names a different store");
}

function markOpDone(db: Database, op: PurgeOp, proof: PurgeProof, doneAt: string, errorMessage: string): void {
  const completed = db.query("UPDATE purge_ops SET state = 'done', proof = ?, done_at = ? WHERE op_id = ? AND ids = ?")
    .run(JSON.stringify(proof), doneAt, op.op_id, JSON.stringify(op.ids));
  if (completed.changes !== 1) throw new PurgeError("absence_failed", errorMessage);
}

async function proveOperation(port: RetrievalPort, op: PurgeOp, eventIds: readonly string[], clock: () => string, remove: boolean): Promise<PurgeProof> {
  assertStoreMatches(port, op);
  requireProvenanceErasure(port);
  const removeAll = async (ids: readonly string[], fn: (batch: string[]) => Promise<unknown>, errorMessage: string): Promise<void> => {
    for (const batch of proofChunks(ids)) {
      if (validateRetrievalMutationReport(await fn(batch)).processed !== batch.length) throw new PurgeError("absence_failed", errorMessage);
    }
  };
  if (remove) {
    await removeAll(op.ids, (batch) => port.remove(batch), "purge removal count is incomplete");
    await removeAll(eventIds, (batch) => port.removeByProvenance(batch), "purge provenance removal count is incomplete");
  }
  const verifyAll = async <T extends { store: string; found: string[] }>(
    ids: readonly string[],
    fn: (batch: string[]) => Promise<unknown>,
    validate: (raw: unknown, batch: string[]) => T,
    storeError: string,
  ): Promise<string[]> => {
    const found: string[] = [];
    for (const batch of proofChunks(ids)) {
      const proof = validate(await fn(batch), batch);
      if (proof.store !== op.store) throw new PurgeError("absence_failed", storeError);
      found.push(...proof.found);
    }
    return found;
  };
  const found = await verifyAll(op.ids, (batch) => port.verifyAbsent(batch), validateAbsenceProof, "purge proof names a different store");
  const provenanceFound = await verifyAll(eventIds, (batch) => port.verifyProvenanceAbsent(batch), validateProvenanceAbsenceProof, "purge provenance proof names a different store");
  const at = clock();
  return checkedPurgeProof({
    schema: "kizuki.purge-proof/v1",
    checked: op.ids.length,
    found,
    store: op.store,
    method: "bounded-exact-documents",
    at,
    provenance: { scope: "event-provenance/v1", checked: eventIds.length, found: provenanceFound, store: op.store, method: "bounded-event-provenance", at },
  }, op, eventIds);
}

async function reconcileOps(db: Database, receiptId: string, binding: RetrievalBinding, clock: () => string): Promise<PurgeOp[]> {
  const ops = listOps(db, receiptId).filter((op) => op.state === "pending");
  if (binding.port === null) return ops;
  const eventIds = batchEventIds(db, receiptId);
  for (const op of ops) {
    try {
      const proof = await proveOperation(binding.port, op, eventIds, clock, true);
      if (proofIsEmpty(proof)) {
        const doneAt = clock();
        markOpDone(db, op, proof, doneAt, "purge closure changed during reconciliation");
        op.state = "done";
        op.proof = proof;
        op.done_at = doneAt;
      }
    } catch {
      // Stay pending; purge-sweep and --verify retry per RFC section 13.1.
    }
  }
  return listOps(db, receiptId);
}

function readHoldSources(vaultPath: string, relPath: string): string[] | null {
  const path = join(vaultPath, relPath);
  if (!existsSync(path)) return null;
  try {
    return pageSources(parseFrontmatter(readFileSync(path, "utf8")).data["sources"]);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof CanonPageUnreadable) return null;
    if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" && /^[A-Z][A-Z0-9_]+$/.test(error.code)) {
      return null;
    }
    throw error;
  }
}

function purgedCitations(db: Database, sources: readonly string[]): string[] {
  if (!tableExists(db, "event_purges") || sources.length === 0) return [];
  return db.query<{ event_id: string }, string[]>(
    `SELECT event_id FROM event_purges WHERE event_id IN (${sources.map(() => "?").join(", ")}) ORDER BY event_id`,
  ).all(...sources).map((row) => row.event_id);
}

/** Under the writer fence, atomically extend holds and the persisted store closure. */
function catchUpHolds(db: Database, vaultPath: string, batchId: string): {
  holds: { page_path: string; proposal_id: string }[];
  uncertain: string[];
} {
  const batch = readBatch(db, batchId);
  if (batch === null || batch.state === "legacy_unresolved") throw new PurgeError("absence_failed", "purge batch membership is unresolved");
  const eventIds = batchEventIds(db, batchId);
  const snapshot = collectCanonSnapshot(vaultPath);
  const { matched, holdPaths } = holdPathsFor(snapshot, new Set(eventIds));
  return db.transaction(() => {
    assertSnapshotStillHolds(vaultPath, snapshot, holdPaths);
    for (const path of typedHistoryPaths(db, new Set(eventIds))) holdPaths.add(path);
    const priorHolds = new Set(readHolds(db).filter((hold) => hold.proposal_id === batchId).map((hold) => hold.page_path));
    const insertHoldStmt = db.prepare(INSERT_HOLD_SQL);
    let expanded = false;
    for (const relPath of holdPaths) {
      insertHoldStmt.run(relPath, batchId, "purge recovery", batch.created_at);
      if (!priorHolds.has(relPath)) expanded = true;
    }
    recoveryHook?.("discovery-held");
    const latePages = matched.affected.filter((page) => page.id.length > 0).map((page) => `page:${page.id}`);
    const derivedDocIds = removeDerivedForPurge(
      db, eventIds, matched.affected.map((page) => page.id),
      snapshot.flatMap((row) => (row.page === null ? [] : [row.page])),
    );
    invalidateDerivedOntologyForPurge(vaultPath);
    for (const op of listOps(db, batchId)) {
      const known = new Set(op.ids);
      const extra = [...new Set([...latePages, ...derivedDocIds])].filter((id) => !known.has(id));
      if (extra.length === 0 && !expanded) continue;
      db.query("UPDATE purge_ops SET ids=?,state='pending',proof=NULL,done_at=NULL WHERE op_id=?").run(JSON.stringify([...op.ids, ...extra]), op.op_id);
    }
    db.query("UPDATE purge_batches SET state='ready' WHERE batch_id=?").run(batchId);
    return {
      holds: readHolds(db).filter((hold) => hold.proposal_id === batchId).map((hold) => ({ page_path: hold.page_path, proposal_id: batchId })),
      uncertain: matched.uncertain,
    };
  }).immediate();
}

function rewriteHolds(scope: VaultMutationScope, ownerIo: CanonIo, options: PurgeRunOptions): PurgeRewriteRef[] {
  const files = requireCanonFiles(scope, ownerIo);
  const { db, vault_path: vaultPath } = ownerIo;
  const rewritten: PurgeRewriteRef[] = [];
  const holds = readHolds(db);
  if (holds.length === 0) return rewritten;
  const unprovedReceipts = new Set(holds.filter((hold) =>
    readBatch(db, hold.proposal_id)?.state !== "ready" || eventPurgeProofsCorrupt(db, hold.proposal_id),
  ).map((hold) => hold.proposal_id));
  for (const op of listOps(db)) {
    if (!isOpProofValid(db, op, batchEventIds(db, op.receipt_id))) unprovedReceipts.add(op.receipt_id);
  }
  const unprovedPages = new Set(holds.filter((hold) => unprovedReceipts.has(hold.proposal_id)).map((hold) => hold.page_path));
  let matchable: Set<string> | null = null;
  const deniedSourceBindingStmt = tableExists(db, "source_event_bindings")
    ? db.query<unknown, [string]>("SELECT 1 FROM source_event_bindings b JOIN source_grants g ON g.source_key=b.source_key WHERE b.event_id=? AND g.status!='active'")
    : null;
  const io = bindCanonFiles(scope, snapshotCanonIo({
    db,
    vault_path: vaultPath,
    retrieval_store: FTS5_RETRIEVAL_ID,
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.ids !== undefined ? { ids: options.ids } : {}),
    ...(options.retrieval !== undefined ? { retrieval: options.retrieval } : {}),
  }), files);

  for (const hold of holds) {
    if (unprovedPages.has(hold.page_path)) continue;
    const pageSrc = readHoldSources(vaultPath, hold.page_path);
    const historySrc = typedHistorySources(db, hold.page_path);
    if (historySrc.length > 32768 || (pageSrc === null && historySrc.length === 0)) continue;
    const toRemove = purgedCitations(db, [...new Set([...(pageSrc ?? []), ...historySrc])]);
    if (toRemove.length === 0) {
      matchable ??= new Set(collectCanonSnapshot(vaultPath).filter((row) => row.page !== null && row.sources !== null).map((row) => row.relPath));
      if (matchable.has(hold.page_path) && tableExists(db, "canon_holds")) {
        db.query("DELETE FROM canon_holds WHERE page_path = ?").run(hold.page_path);
      }
      continue;
    }
    // Keep held until source erasure proves retained payloads are independent of any denied source.
    if (deniedSourceBindingStmt !== null && toRemove.some((id) => deniedSourceBindingStmt.get(id) !== null)) continue;
    const purged = new Set(toRemove);
    const purgedClaims = claimsCiting(db, toRemove).filter((claim) =>
      claim.status === "purged" && ((claim.target !== null && hold.page_path.startsWith(claim.target)) || claim.provenance.some((id) => purged.has(id))),
    );
    try {
      const receipt = applyPurgeRewrite(scope, io, {
        rel_path: hold.page_path,
        purged_event_ids: toRemove,
        purged_claim_ids: purgedClaims.map((claim) => claim.claim_id),
        purged_claim_bodies: purgedClaims.map((claim) => claim.body),
      });
      rewritten.push({ page_path: hold.page_path, receipt_id: receipt.receipt_id });
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof CanonPageUnreadable || (error instanceof CanonWriteError && error.code === "decision_stale")) continue;
      throw error;
    }
  }
  return rewritten;
}

/** Phases 3 and 4: rewrite held pages, then physically erase payloads, compact, and seal WAL. */
function settleBatch(scope: VaultMutationScope, io: CanonIo, options: PurgeRunOptions, batchId: string): {
  rewritten: PurgeRewriteRef[];
  erased: PurgeErasure;
} {
  const { db, vault_path: vaultPath } = io;
  const files = requireCanonFiles(scope, io);
  const rewritten = rewriteHolds(scope, io, options);
  eraseCanonStageTraces(files, db, vaultPath);
  const finished = readBatch(db, batchId)?.state === "ready" && !readHolds(db).some((hold) => hold.proposal_id === batchId);
  if (!finished) return { rewritten, erased: emptyErasure() };
  const owned = tableExists(db, "source_grants") && hasRow(db, "SELECT 1 FROM source_grants WHERE purge_receipt_id = ?", batchId);
  const payloads = owned ? emptyErasure() : erasePurgedPayloads(db, files, vaultPath, batchId, batchEventIds(db, batchId));
  const compacted = owned || options.sweep?.compacted === true || compactLedger(db);
  if (compacted && options.sweep !== undefined) options.sweep.compacted = true;
  // Record purge_erasures before the single final WAL truncate so VACUUM and receipt flush together.
  const erasureAt = options.now?.() ?? new Date().toISOString();
  const erased: PurgeErasure = { ...payloads, database_sealed: compacted };
  recordErasure(db, batchId, erasureAt, erased);
  if (!(compacted && (owned || truncateLedgerLog(db))) && erased.database_sealed) {
    erased.database_sealed = false;
    recordErasure(db, batchId, erasureAt, erased);
  }
  return { rewritten, erased };
}

function recordErasure(db: Database, batchId: string, at: string, erased: PurgeErasure): void {
  const prior = db.query<{ archive_paths: string; claims: number; proposals: number }, [string]>(
    "SELECT archive_paths, claims, proposals FROM purge_erasures WHERE batch_id = ?",
  ).get(batchId);
  const paths = [...new Set([...(prior === null ? [] : (JSON.parse(prior.archive_paths) as string[])), ...erased.archive_copies])].sort();
  db.query(
    `INSERT INTO purge_erasures (batch_id, erased_at, sealed, archive_paths, claims, proposals)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(batch_id) DO UPDATE SET erased_at = excluded.erased_at, sealed = excluded.sealed,
       archive_paths = excluded.archive_paths, claims = excluded.claims, proposals = excluded.proposals`,
  ).run(batchId, at, erased.database_sealed ? 1 : 0, JSON.stringify(paths), Math.max(erased.claims, prior?.claims ?? 0), Math.max(erased.proposals, prior?.proposals ?? 0));
}

/** Phases 1-4 in one pass: hold, reconcile stores, rewrite canon, erase payloads. */
export async function runPurge(
  db: Database,
  vaultPath: string,
  filter: PurgeFilter,
  reason: string,
  options: PurgeRunOptions = {},
): Promise<PurgeOutcome> {
  vaultPath = resolve(vaultPath);
  filter = Object.freeze({ ...filter });
  options = Object.freeze({ ...options });
  return underPurgeFence(db, vaultPath, options, async (scope, io) => {
    if (tableExists(io.db, "canon_write_reservations")) settleWriteReservations(io.db, io.vault_path);
    const clock = options.now ?? (() => new Date().toISOString());
    const binding = bindRetrieval(vaultPath, options.retrieval, clock);
    try {
      const retrievalStore = binding.status === "not_configured" ? null : binding.port?.descriptor.id ?? FTS5_RETRIEVAL_ID;
      const phase1 = purgeEventsOwned(scope, io, filter, reason, { ...options, retrieval_store: retrievalStore });
      const receiptId = phase1.receipts[0]?.receipt_id;
      if (receiptId !== undefined) {
        phase1.purge_ops = await reconcileOps(db, receiptId, binding, clock);
        Object.assign(phase1, settleBatch(scope, io, options, receiptId));
      }
      return phase1;
    } finally {
      if (binding.owned) await binding.port?.close();
    }
  }, filter);
}

export async function verifyPurge(
  db: Database,
  vaultPath: string,
  receiptId: string,
  options: { retrieval?: RetrievalPort; now?: () => string } = {},
): Promise<PurgeVerifyReport> {
  options = Object.freeze({ ...options });
  return underPurgeFence(db, vaultPath, options, (scope, io) => verifyPurgeOwned(scope, io, receiptId, options));
}

function emptyVerifyReport(receiptId: string, batchId: string | null = null): PurgeVerifyReport {
  return { receipt_id: receiptId, batch_id: batchId, proofs: [], stores: [], operations: [], pages_rewritten: 0, hold_lifted: false, held_pages: [], ok: false };
}

async function verifyPurgeOwned(
  scope: VaultMutationScope,
  io: CanonIo,
  receiptId: string,
  options: { retrieval?: RetrievalPort; now?: () => string; local_proofs?: boolean },
): Promise<PurgeVerifyReport> {
  const files = requireCanonFiles(scope, io);
  const { db, vault_path: vaultPath } = io;
  initPurgeOps(db);
  const clock = options.now ?? (() => new Date().toISOString());
  const batch = readBatch(db, receiptId);
  if (batch === null || batch.state !== "ready") return emptyVerifyReport(receiptId, batch?.batch_id ?? null);
  const batchId = batch.batch_id;
  const eventIds = batchEventIds(db, batchId);
  const binding = bindRetrieval(vaultPath, options.retrieval, clock);
  let closePending = binding.owned;
  try {
    const ops = listOps(db, batchId);
    const attempted = new Map<string, PurgeProof>();
    let ok = true;
    for (const op of ops) {
      try {
        const owned = ownedErasureProof(db, batchId, op, clock());
        if (owned === null) {
          if (binding.port === null) throw new PurgeError("absence_failed", "purge retrieval store is unavailable");
          assertStoreMatches(binding.port, op);
        }
        const proof = checkedPurgeProof(owned ?? await proveOperation(binding.port!, op, eventIds, clock, false), op, eventIds);
        attempted.set(op.op_id, proof);
        if (!proofIsEmpty(proof)) throw new PurgeError("absence_failed", "purge retrieval documents remain");
        markOpDone(db, op, proof, clock(), "purge closure changed during verification");
      } catch {
        ok = false;
        db.query("UPDATE purge_ops SET state='pending', proof=NULL, done_at=NULL WHERE op_id=?").run(op.op_id);
      }
    }
    const pagesRewritten = db.query<{ n: number }, [string]>(
      `SELECT count(*) AS n FROM canon_receipts
        WHERE receipt_kind = 'purge_rewrite'
          AND EXISTS (
            SELECT 1 FROM json_each(canon_receipts.provenance) AS p
             WHERE p.value IN (SELECT e.event_id FROM event_purges e JOIN purge_batch_receipts m USING(receipt_id) WHERE m.batch_id = ?)
          )`,
    ).get(batchId)?.n ?? 0;
    if (closePending) {
      closePending = false;
      await binding.port?.close();
    }
    // Recheck after external verification and owned close settle; legacy identity absence requires an empty table.
    const heldPages = readHolds(db).filter((hold) => hold.proposal_id === batchId).map((hold) => hold.page_path);
    const holdLifted = heldPages.length === 0;
    const finalOps = listOps(db, batchId);
    const stores = options.local_proofs === false ? [] : proveLocalStores(db, files, vaultPath, batchId, eventIds, clock(), truncateLedgerLog(db));
    const legacyIdentityEmpty = !tableExists(db, "identity_links") || !hasRow(db, "SELECT 1 FROM identity_links LIMIT 1");
    if (
      stores.some((store) => store.found.length > 0 || store.unverifiable.length > 0) ||
      !holdLifted || readBatch(db, receiptId)?.state !== "ready" || !legacyIdentityEmpty ||
      !eventPurgeIntegrityOk(db, batchId) || anyPurgedEventPresent(db, eventIds) ||
      JSON.stringify(batchEventIds(db, batchId)) !== JSON.stringify(eventIds) ||
      finalOps.length !== ops.length ||
      finalOps.some((op) => {
        const prior = ops.find((candidate) => candidate.op_id === op.op_id);
        return op.state !== "done" || prior === undefined || JSON.stringify(prior.ids) !== JSON.stringify(op.ids);
      })
    ) {
      ok = false;
    }
    const operations: PurgeOperationResult[] = finalOps.map((op) => ({
      op_id: op.op_id,
      store: op.store,
      state: op.state,
      proof: op.state === "done" ? op.proof : attempted.get(op.op_id) ?? op.proof,
    }));
    return {
      receipt_id: receiptId,
      batch_id: batchId,
      proofs: operations.flatMap((op) => (op.state === "done" && op.proof !== null ? [op.proof] : [])),
      stores,
      operations,
      pages_rewritten: pagesRewritten,
      hold_lifted: holdLifted,
      held_pages: heldPages,
      ok,
    };
  } finally {
    if (closePending) await binding.port?.close();
  }
}

/** Resume existing persisted purge work without creating another deletion path. */
export async function resumePurge(db: Database, vaultPath: string, receiptId: string, options: PurgeRunOptions = {}): Promise<PurgeVerifyReport> {
  vaultPath = resolve(vaultPath);
  options = Object.freeze({ ...options });
  return underPurgeFence(db, vaultPath, options, async (scope, io) => {
    const clock = options.now ?? (() => new Date().toISOString());
    if (readBatch(db, receiptId) === null) {
      db.query(
        "INSERT INTO purge_batches(batch_id,state,created_at) SELECT purge_receipt_id,'discovering',updated_at FROM source_grants WHERE purge_receipt_id=? AND status IN ('denied','purged')",
      ).run(receiptId);
    }
    const batch = readBatch(db, receiptId);
    if (batch === null || batch.state === "legacy_unresolved") return emptyVerifyReport(receiptId, batch?.batch_id ?? null);
    catchUpHolds(db, vaultPath, batch.batch_id);
    const binding = bindRetrieval(vaultPath, options.retrieval, clock);
    try {
      await reconcileOps(db, batch.batch_id, binding, clock);
      const verifyOpts = { ...options, ...(binding.port === null ? {} : { retrieval: binding.port }) };
      await verifyPurgeOwned(scope, io, receiptId, { ...verifyOpts, local_proofs: false });
      settleBatch(scope, io, options, batch.batch_id);
      return await verifyPurgeOwned(scope, io, receiptId, verifyOpts);
    } finally {
      if (binding.owned) await binding.port?.close();
    }
  });
}

/** Distinct event ids recorded in `event_purges`, empty on ledgers without that table. */
export function listPurgedEventIds(db: Database): string[] {
  if (!tableExists(db, "event_purges")) return [];
  return db.query<{ event_id: string }, []>("SELECT DISTINCT event_id FROM event_purges").all().map((row) => row.event_id);
}

/** A timeout bounds the caller, not ownership of an unsettled external operation. */
export async function underPurgeFence<T>(
  db: Database,
  vaultPath: string,
  options: PurgeRunOptions,
  work: (scope: VaultMutationScope, io: CanonIo) => Promise<T>,
  filter?: PurgeFilter,
): Promise<T> {
  const io = snapshotCanonIo({ db, vault_path: vaultPath });
  options = Object.freeze({ ...options });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const restoreSecureDelete = enableSecureDelete(db);
  const operation = withCanonMutationAsync(io, work)
    .catch((error) => remapBusyError(error, filter))
    .finally(() => {
      if (timer !== undefined) clearTimeout(timer);
      restoreSecureDelete();
    });
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      if (options.retrieval !== undefined) invalidateLocalSourcePort(options.retrieval);
      reject(new PurgeError("absence_failed", "purge timed out; writer remains fenced until settlement", filter));
    }, 30_000);
  });
  return Promise.race([operation, timeout]);
}
