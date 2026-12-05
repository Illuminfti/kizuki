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
// Import the modules, not the retrieval index: the index registers the FTS5
// port on load and would run inside the fts5 -> purge import cycle.
import { FTS5_RETRIEVAL_ID, createFts5RetrievalPort } from "../retrieval/fts5";
import { FTS5_RETRIEVAL_STORE_REL } from "../retrieval/schema";
import { eventIdFromReference } from "../retrieval/ids";
import { withdrawForTombstone } from "../staging/producers";
import { sha256Hex } from "../util/hash";
import { isVisibleIdentifier } from "../util/opaque-identifier";
import { isUlid, ulid } from "../util/ulid";
import { parseFrontmatter } from "../vault/frontmatter";
import { loadCanonLimits } from "../vault/canon-limits";
import { listCanonPagesReport } from "../vault/pages";
import type { CanonPage } from "../vault/pages";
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

/** Test-only seam for the snapshot/lock window. Not a product option. */
let afterCanonSnapshot: (() => void) | undefined;
let recoveryHook: ((stage: "phase-one-committed" | "discovery-held") => void) | undefined;

/** Fixed-code crash-state fixture seam; never grants writer ownership. */
export function setPurgeRecoveryHook(hook?: typeof recoveryHook): void { recoveryHook = hook; }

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
  /**
   * Shared by the batches of one recovery sweep. A ledger rewrite drops every
   * page freed before it ran, so the first batch's compaction covers the rest.
   */
  sweep?: { compacted: boolean };
}

export interface PurgeVerifyReport {
  receipt_id: string;
  batch_id: string | null;
  proofs: PurgeProof[];
  /** One proof per store: events, claims, proposals, search, graph, canon, archive, receipt images, database. */
  stores: PurgeStoreProof[];
  operations: PurgeOperationResult[];
  pages_rewritten: number;
  hold_lifted: boolean;
  /** Page paths this verification observed still held for this batch. Empty
   * when the hold was lifted, and when no ready batch could be read at all. */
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

interface PurgeCandidate {
  event_id: string;
  connector_id: string;
  content_hash: string;
  source_record_id: string;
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

function nowIso(now?: () => string): string {
  return now?.() ?? new Date().toISOString();
}

function mint(ids?: () => string): string {
  return ids?.() ?? ulid();
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function describeFilter(filter: PurgeFilter): string {
  const parts: string[] = [];
  if (filter.event_id !== undefined) parts.push(`event_id=${filter.event_id}`);
  if (filter.connector_id !== undefined) {
    parts.push(`connector_id=${filter.connector_id}`);
  }
  if (filter.subject_handle !== undefined) {
    parts.push(`subject_handle=${filter.subject_handle}`);
  }
  if (filter.source_key !== undefined) parts.push(`source_key=${filter.source_key}`);
  if (filter.source_record_id !== undefined) {
    parts.push(`source_record_id=${filter.source_record_id}`);
  }
  return parts.join(" ");
}

export function normalizePurgeReason(reason: string): string {
  if (typeof reason !== "string") {
    throw new PurgeError("invalid_reason", "purge reason must be a string");
  }
  const trimmed = reason.trim();
  if (trimmed.length === 0) {
    throw new PurgeError("invalid_reason", "purge reason must be non-empty");
  }
  if (CONTROL_CHARS.test(trimmed)) {
    throw new PurgeError(
      "invalid_reason",
      "purge reason must not contain control characters",
    );
  }
  if (utf8Bytes(trimmed) > PURGE_REASON_MAX_BYTES) {
    throw new PurgeError(
      "invalid_reason",
      `purge reason must be at most ${PURGE_REASON_MAX_BYTES} UTF-8 bytes`,
    );
  }
  return trimmed;
}

export function listHistoricalConnectorIds(db: Database): string[] {
  const ids = new Set<string>();
  if (tableExists(db, "events")) {
    for (const row of db
      .query<{ connector_id: string }, []>(
        "SELECT DISTINCT connector_id FROM events ORDER BY connector_id",
      )
      .all()) {
      ids.add(row.connector_id);
    }
  }
  if (tableExists(db, "event_purges")) {
    for (const row of db
      .query<{ connector_id: string }, []>(
        "SELECT DISTINCT connector_id FROM event_purges ORDER BY connector_id",
      )
      .all()) {
      ids.add(row.connector_id);
    }
  }
  return [...ids].sort();
}

export function resolvePurgeConnectorId(db: Database, input: string): string {
  if (typeof input !== "string") {
    throw new PurgeError("invalid_filter", "purge connector id must be a string");
  }
  const trimmed = input.trim();
  if (trimmed.length === 0 || utf8Bytes(trimmed) > PURGE_CONNECTOR_ID_MAX) {
    throw new PurgeError(
      "invalid_filter",
      "purge connector id is empty or too long",
    );
  }
  if (CONTROL_CHARS.test(trimmed)) {
    throw new PurgeError(
      "invalid_filter",
      "purge connector id must not contain control characters",
    );
  }
  const known = new Set(listHistoricalConnectorIds(db));
  if (known.has(trimmed)) return trimmed;
  const prefixed = trimmed.includes(".") ? trimmed : `kizuki.${trimmed}`;
  if (known.has(prefixed)) return prefixed;
  return prefixed;
}

function parseJsonStrings(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
      return [];
    }
    return parsed;
  } catch {
    return [];
  }
}

function parseProof(raw: string | null): PurgeProof | null {
  if (raw === null || raw.length === 0) return null;
  try {
    return JSON.parse(raw) as PurgeProof;
  } catch {
    return null;
  }
}

function emptyErasure(): PurgeErasure {
  return { archive_copies: [], claims: 0, proposals: 0, database_sealed: false };
}

function emptyOutcome(): PurgeOutcome {
  return {
    receipts: [],
    withdrawn_proposals: [],
    canon_holds: [],
    purge_ops: [],
    rewritten: [],
    uncertain_pages: [],
    erased: emptyErasure(),
  };
}

/** Freed pages keep their bytes unless secure_delete is on while the delete runs. */
function enableSecureDelete(db: Database): () => void {
  const prior = db.query<{ secure_delete: number }, []>("PRAGMA secure_delete").get()?.secure_delete ?? 0;
  db.exec("PRAGMA secure_delete=ON");
  return () => db.exec(`PRAGMA secure_delete=${prior}`);
}

const RECORDED_SELECTOR_KINDS = ["event", "connector", "record", "source", "subject", "event+connector"] as const;
type RecordedSelectorKind = (typeof RECORDED_SELECTOR_KINDS)[number];

function recordedSelectorKind(filter: PurgeFilter): RecordedSelectorKind | null {
  const event = filter.event_id !== undefined;
  const source = filter.source_key !== undefined;
  const connector = filter.connector_id !== undefined;
  const subject = filter.subject_handle !== undefined;
  const record = filter.source_record_id !== undefined;
  if (subject) {
    if (event || record || !connector) return null;
    return "subject";
  }
  const n = Number(event) + Number(source) + Number(connector) + Number(record);
  if (n === 1) {
    if (event) return "event";
    if (connector) return "connector";
    if (record) return "record";
    if (source) return "source";
    return null;
  }
  if (n === 2 && event && connector) return "event+connector";
  return null;
}

function assertAliasExpansionUnavailable(filter: PurgeFilter, includeAliases: boolean): void {
  if (includeAliases && filter.subject_handle !== undefined) {
    throw new PurgeError(
      "identity_unsupported",
      "identity authority unavailable",
      filter,
    );
  }
}

function selector(
  db: Database,
  filter: PurgeFilter,
  includeAliases: boolean,
): { where: string; bindings: string[] } {
  if (filter.subject_handle !== undefined) {
    if (
      typeof filter.subject_handle !== "string" ||
      filter.subject_handle.length === 0 ||
      utf8Bytes(filter.subject_handle) > EVENT_LIMITS.subjectIdBytes ||
      !isVisibleIdentifier(filter.subject_handle)
    ) {
      throw new PurgeError("invalid_filter", "purge subject must be an exact valid raw subject id", filter);
    }
    if (filter.connector_id === undefined) {
      throw new PurgeError(
        "subject_namespace_required",
        "subject purge requires connector_id (--connector ID); a bare subject id has no namespace",
        filter,
      );
    }
    if (
      typeof filter.connector_id !== "string" ||
      filter.connector_id.length === 0 ||
      utf8Bytes(filter.connector_id) > PURGE_CONNECTOR_ID_MAX ||
      !isVisibleIdentifier(filter.connector_id) ||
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
  if (filter.event_id !== undefined) {
    conditions.push("events.event_id = ?");
    bindings.push(filter.event_id);
  }
  if (filter.connector_id !== undefined) {
    conditions.push("events.connector_id = ?");
    bindings.push(filter.connector_id);
  }
  if (filter.source_record_id !== undefined) {
    conditions.push("events.source_record_id = ?");
    bindings.push(filter.source_record_id);
  }
  if (filter.subject_handle !== undefined) {
    conditions.push(`
      EXISTS (
        SELECT 1
          FROM json_each(events.subjects) AS subject
         WHERE json_extract(subject.value, '$.subject_id') = ?
      )`);
    bindings.push(filter.subject_handle);
  }
  if (conditions.length === 0) {
    throw new PurgeError(
      "empty_filter",
      "purgeEvents requires a non-empty filter",
      filter,
    );
  }
  const where = conditions.join(" AND ");
  if (
    filter.subject_handle !== undefined &&
    filter.source_key === undefined &&
    tableExists(db, "source_event_bindings") &&
    db.query(
      `SELECT 1 FROM events
        JOIN source_event_bindings subject_source ON subject_source.event_id=events.event_id
        WHERE ${where} LIMIT 1`,
    ).get(...bindings) !== null
  ) {
    // This checks the complete candidate set, before preview truncation, and
    // runs again when loadCandidates selects inside the deletion transaction.
    throw new PurgeError(
      "subject_source_required",
      "subject purge requires source_key (--source KEY) for source-bound evidence",
      filter,
    );
  }
  return { where, bindings };
}

function pageSources(raw: unknown): string[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || !raw.every((source) => typeof source === "string")) {
    return null;
  }
  return raw.map(eventIdFromReference);
}

function fileHash(path: string): string {
  return sha256Hex(readFileSync(path));
}

function retrievalDataDir(vaultPath: string): string | null {
  if (vaultPath === ":memory:" || vaultPath.length === 0) return null;
  return join(resolve(vaultPath), ".kizuki", "retrieval", FTS5_RETRIEVAL_ID);
}

function retrievalPresence(vaultPath: string): Exclude<PurgeStorePresence, "unavailable"> {
  const dir = retrievalDataDir(vaultPath);
  if (dir === null) return "not_configured";
  return existsSync(join(dir, FTS5_RETRIEVAL_STORE_REL))
    ? "configured"
    : "not_configured";
}

/**
 * Every canon page as it stands right now. A truncated walk cannot enumerate
 * the pages that cite a purged event, so purge refuses rather than proving
 * totality over a partial scan. The walk-level truncation marker names the
 * vault root, not a page, and is never opened.
 */
function collectCanonSnapshot(vaultPath: string): PageFingerprint[] {
  if (vaultPath === ":memory:" || vaultPath.length === 0) return [];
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
    rows.push({
      relPath: page.relPath,
      // `listCanonPagesReport` already computed SHA-256 over the exact file bytes.
      hash: page.contentHash,
      page,
      sources: pageSources(page.data["sources"]),
    });
  }
  for (const skipped of report.skipped) {
    rows.push({
      relPath: skipped.relPath,
      hash: fileHash(join(vaultPath, skipped.relPath)),
      page: null,
      sources: null,
    });
  }
  return rows;
}

function snapshotsMatch(a: readonly PageFingerprint[], b: readonly PageFingerprint[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (left.relPath !== right.relPath || left.hash !== right.hash) return false;
  }
  return true;
}

function matchPages(
  snapshot: readonly PageFingerprint[],
  purgedIds: ReadonlySet<string>,
): { affected: CanonPage[]; uncertain: string[] } {
  const affected: CanonPage[] = [];
  const uncertain: string[] = [];
  for (const row of snapshot) {
    if (row.page === null || row.sources === null) {
      uncertain.push(row.relPath);
      continue;
    }
    if (row.sources.some((source) => purgedIds.has(source))) {
      affected.push(row.page);
    }
  }
  return { affected, uncertain };
}

function assertSnapshotStillHolds(
  vaultPath: string,
  snapshot: readonly PageFingerprint[],
  holdPaths: ReadonlySet<string>,
): void {
  if (vaultPath === ":memory:" || vaultPath.length === 0) return;
  for (const row of snapshot) {
    if (!holdPaths.has(row.relPath)) continue;
    const path = row.page?.path ?? join(vaultPath, row.relPath);
    if (fileHash(path) !== row.hash) {
      throw new PurgeError(
        "canon_changed",
        `purge refused: canon page changed during purge (${row.relPath})`,
      );
    }
  }
}

function loadCandidates(
  db: Database,
  filter: PurgeFilter,
  includeAliases: boolean,
): PurgeCandidate[] {
  const { where, bindings } = selector(db, filter, includeAliases);
  return db
    .query<PurgeCandidate, string[]>(
      `SELECT events.event_id, events.connector_id, events.content_hash, events.source_record_id
         FROM events
        WHERE ${where}
        ORDER BY events.accepted_at, events.event_id`,
    )
    .all(...bindings);
}

function boundIds(ids: readonly string[]): string[] {
  return ids.slice(0, PURGE_PREVIEW_ID_LIMIT);
}

function storePresence(db: Database, table: string): "configured" | "not_configured" {
  return tableExists(db, table) ? "configured" : "not_configured";
}

export function previewPurge(
  db: Database,
  vaultPath: string,
  filter: PurgeFilter,
  reason: string,
  options: PurgePhaseOptions = {},
): PurgePreview {
  const normalized = normalizePurgeReason(reason);
  const includeAliases = options.include_aliases === true;
  assertAliasExpansionUnavailable(filter, includeAliases);
  const candidates = loadCandidates(db, filter, includeAliases);
  const connectors = [...new Set(candidates.map((row) => row.connector_id))].sort();
  const matched =
    candidates.length === 0
      ? { affected: [] as CanonPage[], uncertain: [] as string[] }
      : matchPages(
          collectCanonSnapshot(vaultPath),
          new Set(candidates.map((row) => row.event_id)),
        );
  return {
    filter,
    reason: normalized,
    event_count: candidates.length,
    event_ids: boundIds(candidates.map((row) => row.event_id)),
    connector_ids: connectors,
    affected_pages: matched.affected.map((page) => page.relPath),
    uncertain_pages: matched.uncertain,
    search: storePresence(db, "search_docs"),
    graph: storePresence(db, "graph_edges"),
    retrieval: retrievalPresence(vaultPath),
  };
}

function retrievalIds(
  purgedIds: readonly string[],
  pageIds: readonly string[],
  claimIds: readonly string[],
): string[] {
  return [
    ...purgedIds.map((id) => `event:${id}`),
    ...pageIds.map((id) => `page:${id}`),
    ...claimIds.map((id) => `claim:${id}`),
  ];
}

function claimsCiting(
  db: Database,
  eventIds: readonly string[],
): Claim[] {
  if (!tableExists(db, "claims") || eventIds.length === 0) return [];
  // Filter in SQL via json_each instead of deserializing every claim row in JS.
  const rows = db
    .query<{ claim_id: string }, [string]>(
      `SELECT claim_id FROM claims
        WHERE EXISTS (
          SELECT 1 FROM json_each(claims.provenance) p
           WHERE p.value IN (SELECT value FROM json_each(?))
        )
        ORDER BY created_at ASC, claim_id ASC`,
    )
    .all(JSON.stringify(eventIds));
  const out: Claim[] = [];
  for (const row of rows) {
    const claim = getClaim(db, row.claim_id);
    if (claim !== null) out.push(claim);
  }
  return out;
}

/** Remove rebuildable local ontology cache files so purged data cannot be served. */
function invalidateDerivedOntologyForPurge(vaultPath: string): void {
  if (vaultPath === ":memory:" || vaultPath.length === 0) return;
  const base = join(resolve(vaultPath), ".kizuki", "ontology.sqlite");
  for (const candidate of [base, `${base}-wal`, `${base}-shm`]) {
    try {
      rmSync(candidate, { force: true });
    } catch {
      // Ignore ENOENT or already-removed derived cache files.
    }
  }
}

/** Remove every local projection supported by erased evidence before rewriting. */
function removeDerivedForPurge(
  db: Database,
  eventIds: readonly string[],
  pageIds: readonly string[],
  pages: readonly CanonPage[],
): string[] {
  const events = JSON.stringify(eventIds);
  const removed = new Set(removeSearchForPurge(db, eventIds, pageIds));
  if (tableExists(db, "graph_edges")) {
    db.query<never, [string, string, string]>(
      `WITH erased(id) AS (SELECT value FROM json_each(?))
       DELETE FROM graph_edges
        WHERE src IN (SELECT id FROM erased UNION ALL SELECT 'event:' || id FROM erased)
           OR dst IN (SELECT id FROM erased UNION ALL SELECT 'event:' || id FROM erased)
           OR src IN (SELECT value FROM json_each(?))
           OR dst IN (SELECT value FROM json_each(?))
           OR EXISTS (
             SELECT 1 FROM json_each(graph_edges.provenance) AS p
             JOIN erased AS e ON p.value = e.id OR p.value = 'event:' || e.id
           )`,
    ).run(events, JSON.stringify(pageIds), JSON.stringify(pageIds));
    removeHeldPageEdges(db, pages);
  }
  markDerivedHeld(db, "search", readDerivedHolds(db).paths.size);
  return [...removed];
}

function rowToOp(row: {
  op_id: string;
  receipt_id: string;
  store: string;
  ids: string;
  state: string;
  proof: string | null;
  created_at: string;
  done_at: string | null;
}): PurgeOp {
  return {
    op_id: row.op_id,
    receipt_id: row.receipt_id,
    store: row.store,
    ids: parseJsonStrings(row.ids),
    state: row.state === "done" ? "done" : "pending",
    proof: parseProof(row.proof),
    created_at: row.created_at,
    done_at: row.done_at,
  };
}

function listOps(db: Database, receiptId?: string): PurgeOp[] {
  if (!tableExists(db, "purge_ops")) return [];
  if (receiptId === undefined) {
    return db
      .query<
        {
          op_id: string;
          receipt_id: string;
          store: string;
          ids: string;
          state: string;
          proof: string | null;
          created_at: string;
          done_at: string | null;
        },
        []
      >(
        `SELECT op_id, receipt_id, store, ids, state, proof, created_at, done_at
           FROM purge_ops
          ORDER BY created_at, op_id`,
      )
      .all()
      .map(rowToOp);
  }
  return db
    .query<
      {
        op_id: string;
        receipt_id: string;
        store: string;
        ids: string;
        state: string;
        proof: string | null;
        created_at: string;
        done_at: string | null;
      },
      [string]
    >(
      `SELECT op_id, receipt_id, store, ids, state, proof, created_at, done_at
         FROM purge_ops
        WHERE receipt_id = ?
        ORDER BY created_at, op_id`,
    )
    .all(receiptId)
    .map(rowToOp);
}

export function readHolds(db: Database): CanonHold[] {
  if (!tableExists(db, "canon_holds")) return [];
  return db
    .query<CanonHold, []>(
      `SELECT page_path, proposal_id, reason, held_at
         FROM canon_holds
        ORDER BY page_path, proposal_id`,
    )
    .all();
}

export function isHeld(db: Database, page_path: string): boolean {
  if (!tableExists(db, "canon_holds")) return false;
  return (
    db
      .query<{ held: number }, [string]>(
        "SELECT 1 AS held FROM canon_holds WHERE page_path = ? LIMIT 1",
      )
      .get(page_path) !== null
  );
}

function ageSeconds(from: string, to: string): number {
  const start = Date.parse(from);
  const end = Date.parse(to);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0;
  return Math.floor((end - start) / 1000);
}

export function inspectPurgeHealth(
  db: Database,
  now: string = new Date().toISOString(),
): PurgeHealth {
  const failures: PurgeHealthFailure[] = [];
  for (const op of listOps(db)) {
    if (op.state !== "pending") continue;
    const age = ageSeconds(op.created_at, now);
    if (age > PURGE_SLA_SECONDS) {
      failures.push({ kind: "purge_op_stale", id: op.op_id, age_s: age });
    }
  }
  for (const hold of readHolds(db)) {
    const age = ageSeconds(hold.held_at, now);
    if (age > PURGE_SLA_SECONDS) {
      failures.push({
        kind: "hold_stale",
        id: `${hold.page_path}:${hold.proposal_id}`,
        age_s: age,
      });
    }
  }
  if (tableExists(db, "purge_batches")) {
    for (const batch of db.query<{ batch_id: string; created_at: string }, []>(
      "SELECT batch_id,created_at FROM purge_batches WHERE state!='ready'",
    ).all()) {
      const age = ageSeconds(batch.created_at, now);
      if (age > PURGE_SLA_SECONDS) failures.push({ kind: "batch_discovery_stale", id: batch.batch_id, age_s: age });
    }
  }
  return { ok: failures.length === 0, failures };
}

export function createVaultFts5Port(
  vaultPath: string,
  clock: () => string = () => new Date().toISOString(),
): RetrievalPort {
  const vault = resolve(vaultPath);
  return createFts5RetrievalPort({
    vault_path: vault,
    data_dir: join(vault, ".kizuki", "retrieval", FTS5_RETRIEVAL_ID),
    config: Object.freeze({}),
    secrets: async () => {
      throw new PortError("unavailable", "purge does not resolve secrets", false);
    },
    clock,
    logger: () => {},
  });
}

function bindRetrieval(
  vaultPath: string,
  provided: RetrievalPort | undefined,
  clock: () => string,
): RetrievalBinding {
  if (provided !== undefined) return { status: "configured", port: provided };
  if (retrievalPresence(vaultPath) === "not_configured") {
    return { status: "not_configured", port: null };
  }
  try {
    return { status: "configured", port: createVaultFts5Port(vaultPath, clock), owned: true };
  } catch {
    return { status: "unavailable", port: null };
  }
}

function resolveRetrievalStore(
  vaultPath: string,
  options: PurgePhaseOptions,
): string | null {
  if (options.retrieval_store !== undefined) return options.retrieval_store;
  return retrievalPresence(vaultPath) === "configured" ? FTS5_RETRIEVAL_ID : null;
}

function assertDeleted(changes: number, eventId: string): void {
  if (changes !== 1) {
    throw new PurgeError(
      "delete_mismatch",
      `purge deleted ${changes} rows for ${eventId}; expected 1`,
    );
  }
}

function assertAbsent(db: Database, eventIds: readonly string[]): void {
  if (eventIds.length === 0) return;
  const leftover = db
    .query<{ event_id: string }, string[]>(
      `SELECT event_id FROM events
        WHERE event_id IN (${eventIds.map(() => "?").join(", ")})
        ORDER BY event_id`,
    )
    .all(...eventIds);
  if (leftover.length > 0) {
    throw new PurgeError(
      "absence_failed",
      `purge receipt claimed deletion but ${leftover.length} event(s) remain`,
    );
  }
}

function eraseLegacyIdentityLinks(
  db: Database,
  eventIds: ReadonlySet<string>,
  claimIds: ReadonlySet<string>,
  subjectRefs: ReadonlySet<string>,
): void {
  if (!tableExists(db, "identity_links")) return;
  let rows;
  try { rows = scanLegacyIdentityRows(db); } catch { throw new PurgeError("absence_failed", "identity link verification exceeded its bounded limit"); }
  const remove = db.query<never, [string, string]>(
    "DELETE FROM identity_links WHERE subject_a = ? AND subject_b = ?",
  );
  for (const row of rows) {
    const endpointErased = subjectRefs.has(row.subject_a) || subjectRefs.has(row.subject_b);
    const parsed = parseLegacyIdentityEvidence(row.evidence);
    const supportErased = parsed.ok && parsed.refs.some((ref) => resolveLegacyIdentityRef(db, ref, eventIds, claimIds) === "erased");
    if (endpointErased || supportErased) remove.run(row.subject_a, row.subject_b);
  }
}

function assertLegacyIdentityAbsent(
  db: Database,
  eventIds: ReadonlySet<string>,
  claimIds: ReadonlySet<string>,
  subjectRefs: ReadonlySet<string>,
): void {
  if (!tableExists(db, "identity_links")) return;
  let rows;
  try { rows = scanLegacyIdentityRows(db); } catch { throw new PurgeError("absence_failed", "identity link verification exceeded its bounded limit"); }
  for (const row of rows) {
    if (subjectRefs.has(row.subject_a) || subjectRefs.has(row.subject_b)) {
      throw new PurgeError("absence_failed", "purge retained an erased identity endpoint");
    }
    const parsed = parseLegacyIdentityEvidence(row.evidence);
    if (!parsed.ok) {
      throw new PurgeError("absence_failed", "identity link evidence is malformed or unresolved");
    }
    if (parsed.refs.some((ref) => resolveLegacyIdentityRef(db, ref, eventIds, claimIds) !== "current")) {
      throw new PurgeError("absence_failed", "purge retained erased identity support");
    }
  }
}

function legacyIdentityAbsenceProvable(db: Database): boolean {
  return !tableExists(db, "identity_links") || db.query("SELECT 1 FROM identity_links LIMIT 1").get() === null;
}

interface PurgeBatch { batch_id: string; state: "discovering" | "ready" | "legacy_unresolved"; created_at: string }

function readBatch(db: Database, receiptId: string): PurgeBatch | null {
  return db.query<PurgeBatch, [string, string]>(
    `SELECT batch_id,state,created_at FROM purge_batches
      WHERE batch_id=(SELECT batch_id FROM purge_batch_receipts WHERE receipt_id=?) OR batch_id=? LIMIT 1`,
  ).get(receiptId, receiptId);
}

/** Pending store work and discovery/holds share one canonical recovery entry. */
export function listPurgeRecoveryReceipts(db: Database): string[] {
  const receipts = new Set<string>();
  if (tableExists(db, "purge_batches")) {
    for (const row of db.query<{ batch_id: string }, []>(
      "SELECT batch_id FROM purge_batches WHERE state!='ready'",
    ).all()) receipts.add(row.batch_id);
  }
  for (const op of listOps(db)) {
    if (op.state === "pending") receipts.add(readBatch(db, op.receipt_id)?.batch_id ?? op.receipt_id);
  }
  for (const hold of readHolds(db)) receipts.add(readBatch(db, hold.proposal_id)?.batch_id ?? hold.proposal_id);
  // A batch whose last step never ran still holds claim text and archive copies.
  if (tableExists(db, "purge_batches") && tableExists(db, "purge_erasures")) {
    for (const row of db.query<{ batch_id: string }, []>(
      "SELECT batch_id FROM purge_batches WHERE state='ready' AND batch_id NOT IN (SELECT batch_id FROM purge_erasures WHERE sealed = 1)",
    ).all()) receipts.add(row.batch_id);
  }
  return [...receipts].sort();
}

/** True while a purge still owes work: held pages, pending store operations or an unsealed erasure. */
export function purgeNeedsCompletion(db: Database, receiptId: string): boolean {
  const batch = readBatch(db, receiptId);
  return listPurgeRecoveryReceipts(db).includes(batch?.batch_id ?? receiptId);
}

export interface PendingPurgeReport {
  receipt_id: string;
  ok: boolean;
  /** Why this batch could not be finished, when it threw. Never the purged text. */
  error?: string;
}

/**
 * Finish every purge that stopped part way. The daemon sweep and `recover`
 * share this entry. One batch failing does not stop the others.
 */
export async function resumePendingPurges(
  db: Database,
  vaultPath: string,
  options: PurgeRunOptions = {},
): Promise<PendingPurgeReport[]> {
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
  ).all(batchId, batchId).map(row => row.event_id);
}

function ensureSourceBatch(db: Database, receiptId: string): void {
  if (readBatch(db, receiptId) !== null) return;
  db.query(`INSERT INTO purge_batches(batch_id,state,created_at)
              SELECT purge_receipt_id,'discovering',updated_at FROM source_grants
               WHERE purge_receipt_id=? AND status IN ('denied','purged')`).run(receiptId);
}

function recognizedPurgeReceipt(db: Database, receiptId: string): boolean {
  return readBatch(db, receiptId)?.state === "ready";
}

function anyPurgedEventPresent(db: Database, eventIds: readonly string[]): boolean {
  if (!tableExists(db, "events")) return false;
  for (const ids of proofChunks(eventIds)) {
    if (
      db.query(
        `SELECT 1 FROM events WHERE event_id IN (${ids.map(() => "?").join(",")}) LIMIT 1`,
      ).get(...ids) !== null
    ) return true;
  }
  return false;
}

function batchHasEventPurges(db: Database, batchId: string): boolean {
  return tableExists(db, "purge_batch_receipts") && tableExists(db, "event_purges") &&
    db.query(
      `SELECT 1 FROM purge_batch_receipts m
        JOIN event_purges e USING(receipt_id)
       WHERE m.batch_id = ?
       LIMIT 1`,
    ).get(batchId) !== null;
}

/**
 * True once the receipt-bound proof schema exists. Before it does, the ledger predates
 * `proof_digest` and the open path binds the digests during migration, so absent proof
 * identity is an unmigrated schema rather than a corrupted receipt. `assertLedgerSchema`
 * already refuses a ledger declaring v28+ without the column, so a dropped column cannot
 * launder corruption past this predicate on a current ledger.
 */
function eventPurgeProofSchemaPresent(db: Database): boolean {
  return tableExists(db, "event_purge_proofs") && tableExists(db, "event_purges") &&
    tableColumns(db, "event_purges").includes("proof_digest");
}

/** A batch whose stored proof rows are absent or fail their bound digest on a migrated ledger. */
function eventPurgeProofsCorrupt(db: Database, batchId: string): boolean {
  return eventPurgeProofSchemaPresent(db) && !eventPurgeIntegrityOk(db, batchId);
}

function eventPurgeIntegrityOk(db: Database, batchId: string): boolean {
  const hasEventPurges = batchHasEventPurges(db, batchId);
  if (!eventPurgeProofSchemaPresent(db)) {
    return !hasEventPurges;
  }
  if (!tableExists(db, "purge_batch_receipts")) return true;
  if (
    db.query(
      `SELECT 1 FROM purge_batch_receipts m
        JOIN event_purges e USING(receipt_id)
        LEFT JOIN event_purge_proofs x ON x.receipt_id = m.receipt_id
       WHERE m.batch_id = ? AND x.receipt_id IS NULL
       LIMIT 1`,
    ).get(batchId) !== null
  ) return false;
  if (
    db.query(
      `SELECT 1 FROM purge_batch_receipts m
        JOIN event_purge_proofs x USING(receipt_id)
       WHERE m.batch_id = ?
         AND (
           length(x.content_hash) != 64 OR x.content_hash GLOB '*[^0-9a-f]*'
           OR length(CAST(x.source_record_id AS BLOB)) NOT BETWEEN 1 AND ${EVENT_LIMITS.sourceRecordIdBytes}
           OR (
             x.selector_kind IS NOT NULL
             AND x.selector_kind NOT IN (${RECORDED_SELECTOR_KINDS.map((kind) => `'${kind}'`).join(", ")})
           )
         )
       LIMIT 1`,
    ).get(batchId) !== null
  ) return false;
  const proofs = db.query<{
    proof_digest: string | null;
    content_hash: string;
    source_record_id: string;
    selector_kind: string | null;
  }, [string]>(
    `SELECT e.proof_digest AS proof_digest, x.content_hash AS content_hash,
            x.source_record_id AS source_record_id, x.selector_kind AS selector_kind
       FROM purge_batch_receipts m
       JOIN event_purges e USING(receipt_id)
       JOIN event_purge_proofs x USING(receipt_id)
      WHERE m.batch_id = ?`,
  ).all(batchId);
  for (const proof of proofs) {
    if (
      proof.proof_digest !==
      eventPurgeProofDigest(proof.content_hash, proof.source_record_id, proof.selector_kind)
    ) {
      return false;
    }
  }
  return db.query(
    `SELECT 1 FROM purge_batch_receipts m
      JOIN event_purges e USING(receipt_id)
      JOIN event_purge_proofs x USING(receipt_id)
      JOIN events live
        ON live.connector_id = e.connector_id
       AND live.source_record_id = x.source_record_id
       AND live.content_hash = x.content_hash
     WHERE m.batch_id = ?
     LIMIT 1`,
  ).get(batchId) === null;
}

/** Retained typed history remains purge-owned even when undo removed the live page. */
function typedHistoryPaths(db:Database,eventIds:ReadonlySet<string>):string[] {
  if(!tableExists(db,"canon_receipts")||!tableColumns(db,"canon_receipts").includes("record_codec"))return [];
  const rows=db.query<{page_path:string},[string]>("SELECT DISTINCT c.page_path FROM canon_receipts c JOIN json_each(c.provenance) p WHERE c.record_codec='kizuki.canon-receipt/v2' AND c.receipt_state='retained' AND p.value IN (SELECT value FROM json_each(?)) ORDER BY c.page_path LIMIT 8193").all(JSON.stringify([...eventIds]));
  if(rows.length>8192)throw new PurgeError("absence_failed","typed canon history exceeds purge bound");
  return rows.map(row=>row.page_path);
}
function typedHistorySources(db:Database,pagePath:string):string[] {
  if(!tableExists(db,"canon_receipts")||!tableColumns(db,"canon_receipts").includes("record_codec"))return [];
  return db.query<{event_id:string},[string]>("SELECT DISTINCT p.value AS event_id FROM canon_receipts c JOIN json_each(c.provenance) p WHERE c.page_path=? AND c.record_codec='kizuki.canon-receipt/v2' AND c.receipt_state='retained' ORDER BY p.value LIMIT 32769").all(pagePath).map(row=>row.event_id);
}

export interface CompletedEventPurgeProof {
  readonly event_id:string;
  readonly purge_receipt_id:string;
  readonly batch_id:string;
  readonly proof_digest:string;
}
/** Exact recorded absence authority reused by typed canon erasure and its recovery. */
export function completedEventPurgeProofs(db:Database,eventIds:readonly string[]):CompletedEventPurgeProof[]|null {
  const ids=[...new Set(eventIds)].sort();
  if(ids.length===0||ids.length>32768||anyPurgedEventPresent(db,ids))return null;
  const result:CompletedEventPurgeProof[]=[],checked=new Set<string>();
  for(const eventId of ids) {
    const rows=db.query<CompletedEventPurgeProof,[string]>(`SELECT e.event_id,e.receipt_id AS purge_receipt_id,m.batch_id,e.proof_digest FROM event_purges e JOIN purge_batch_receipts m USING(receipt_id) WHERE e.event_id=? ORDER BY e.receipt_id LIMIT 2`).all(eventId);
    const row=rows[0];if(rows.length!==1||row===undefined||typeof row.proof_digest!=="string")return null;
    if(!checked.has(row.batch_id)) {
      if(readBatch(db,row.batch_id)?.state!=="ready"||eventPurgeProofsCorrupt(db,row.batch_id))return null;
      for(const op of listOps(db,row.batch_id)) {
        try {if(op.state!=="done"||!proofIsEmpty(checkedPurgeProof(op.proof,op,batchEventIds(db,row.batch_id))))return null;}catch{return null;}
      }
      checked.add(row.batch_id);
    }
    result.push(row);
  }
  return result;
}

/**
 * Phase 1 — short SQLite transaction (RFC 0002 §13.1). Canon is scanned
 * before the write lock. Holds land before derived stores are touched.
 * Retrieval ops are recorded only for a store that already exists.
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
    if (error instanceof VaultMutationError && error.code === "writer_busy") {
      throw new PurgeError("canon_changed", "canon writer is busy; retry purge", filter);
    }
    throw error;
  } finally { restoreSecureDelete(); }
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
  const includeAliases = options.include_aliases === true;
  assertAliasExpansionUnavailable(filter, includeAliases);
  const existing = loadCandidates(db, filter, includeAliases);
  if (existing.length === 0) {
    if (options.allow_empty === true) return emptyOutcome();
    throw new PurgeError(
      "no_match",
      `purge matched no events for ${describeFilter(filter)}`,
      filter,
    );
  }
  const snapshot = collectCanonSnapshot(vaultPath);
  afterCanonSnapshot?.();
  const retrievalStore = resolveRetrievalStore(vaultPath, options);

  let settledInPhaseOne = false;
  const outcome = db.transaction((): PurgeOutcome => {
    settledInPhaseOne = false;
    const candidates = loadCandidates(db, filter, includeAliases);
    if (candidates.length === 0) {
      if (options.allow_empty === true) return emptyOutcome();
      throw new PurgeError(
        "no_match",
        `purge matched no events for ${describeFilter(filter)}`,
        filter,
      );
    }

    const purgedIds = new Set(candidates.map((row) => row.event_id));
    let subjectRefs: Set<string>;
    try { subjectRefs = collectLegacyPurgeSubjects(db, purgedIds); } catch { throw new PurgeError("absence_failed", "purge subject snapshot is malformed or exceeds its bound"); }
    const purgedAt = nowIso(options.now);
    const batchReceipt = mint(options.ids);
    db.query("INSERT INTO purge_batches VALUES(?,'discovering',?)").run(batchReceipt, purgedAt);
    markDerivedHeld(db, "search", 1);
    markDerivedHeld(db, "graph", 1);
    purgeExtractInputs(db, purgedIds, { receipt_id: batchReceipt, created_at: purgedAt });
    const { matched, holdPaths } = holdPathsFor(snapshot, purgedIds);
    assertSnapshotStillHolds(vaultPath, snapshot, holdPaths);
    for(const path of typedHistoryPaths(db,purgedIds))holdPaths.add(path);

    const receipts: PurgeReceipt[] = [];
    const insertReceipt = db.query<
      never,
      [string, string, string, string, string, string]
    >(
      `INSERT INTO event_purges
         (receipt_id, event_id, connector_id, reason, purged_at, proof_digest)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const insertProof = db.query<never, [string, string, string, string | null]>(
      `INSERT INTO event_purge_proofs (receipt_id, content_hash, source_record_id, selector_kind)
       VALUES (?, ?, ?, ?)`,
    );
    const deleteEvent = db.query<{ event_id: string }, [string]>(
      "DELETE FROM events WHERE event_id = ? RETURNING event_id",
    );
    // Remove legacy support-event links as part of the same purge transaction.
    // The surviving support row is derived and rebuildable (RFC 0002 invariant 4).
    const deleteSupportEvents = claimV2TablesPresent(db)
      ? db.query<never, [string]>(
          "DELETE FROM claim_v2_support_events WHERE event_id = ?",
        )
      : null;

    const holds: { page_path: string; proposal_id: string }[] = [];
    const holdReason = recordedReason;

    for (const relPath of holdPaths) {
      insertHold(db, relPath, batchReceipt, holdReason, purgedAt);
      holds.push({ page_path: relPath, proposal_id: batchReceipt });
    }
    holds.sort((left, right) =>
      left.page_path < right.page_path ? -1 : left.page_path > right.page_path ? 1 : 0,
    );

    const selectorKind = recordedSelectorKind(filter);
    // The evidence links of typed claims go with the events; name those claims first.
    capturePurgeClaimScope(db, batchReceipt, [...purgedIds]);
    const insertSuppressionSource = tableExists(db, "purge_suppression_sources") && tableExists(db, "source_event_bindings")
      ? db.query<never, [string, string]>(
          "INSERT OR IGNORE INTO purge_suppression_sources (receipt_id, source_key) SELECT ?, source_key FROM source_event_bindings WHERE event_id = ?")
      : null;
    const insertBatchReceipt = db.query<never, [string, string]>(
      "INSERT INTO purge_batch_receipts VALUES(?,?)",
    );
    for (const candidate of candidates) {
      const receipt: PurgeReceipt = {
        receipt_id: receipts.length === 0 ? batchReceipt : mint(options.ids),
        event_id: candidate.event_id,
        connector_id: candidate.connector_id,
        reason: holdReason,
        purged_at: purgedAt,
      };
      insertReceipt.run(
        receipt.receipt_id,
        receipt.event_id,
        receipt.connector_id,
        receipt.reason,
        receipt.purged_at,
        eventPurgeProofDigest(candidate.content_hash, candidate.source_record_id, selectorKind),
      );
      insertProof.run(receipt.receipt_id, candidate.content_hash, candidate.source_record_id, selectorKind);
      insertSuppressionSource?.run(receipt.receipt_id, candidate.event_id);
      insertBatchReceipt.run(receipt.receipt_id, batchReceipt);
      eraseWorldEventSupports(db,candidate.event_id);
      deleteSupportEvents?.run(candidate.event_id);
      // Bun's run().changes includes FK cascades such as occurrence snapshots.
      // RETURNING counts only the exact event rows this receipt certifies.
      const deleted = deleteEvent.all(candidate.event_id);
      assertDeleted(deleted.length, candidate.event_id);
      receipts.push(receipt);
    }

    const eventIds = candidates.map(({ event_id }) => event_id);
    const pageIds = matched.affected
      .map((page) => page.id)
      .filter((id) => id.length > 0);
    const derivedDocIds = removeDerivedForPurge(db, eventIds, pageIds, snapshot.flatMap(row => row.page === null ? [] : [row.page]));
    invalidateDerivedOntologyForPurge(vaultPath);

    const citing = claimsCiting(db, eventIds);
    const claimIds = [...new Set(citing.map((claim) => claim.claim_id))].sort();
    eraseLegacyIdentityLinks(
      db,
      purgedIds,
      new Set(claimIds),
      subjectRefs,
    );
    markClaimsAfterPurge(db, purgedAt);
    const supportPurged = markSupportPurgedClaims(db, batchReceipt, purgedAt);
    assertLegacyIdentityAbsent(
      db,
      purgedIds,
      new Set(claimIds),
      subjectRefs,
    );

    const withdrawn = new Set<string>();
    if (tableExists(db, "proposals")) {
      for (const eventId of eventIds) {
        for (const proposalId of withdrawForTombstone(db, eventId)) {
          withdrawn.add(proposalId);
        }
      }
    }

    const retrievalClaimIds = [...new Set([...citing.map((claim) => claim.claim_id), ...supportPurged])];
    const ops: PurgeOp[] = [];
    if (retrievalStore !== null) {
      const op: PurgeOp = {
        op_id: mint(options.ids),
        receipt_id: batchReceipt,
        store: retrievalStore,
        ids: [...new Set([...retrievalIds(eventIds, pageIds, retrievalClaimIds), ...derivedDocIds])],
        state: "pending",
        proof: null,
        created_at: purgedAt,
        done_at: null,
      };
      db.query(
        `INSERT INTO purge_ops
           (op_id, receipt_id, store, ids, state, proof, created_at, done_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, NULL)`,
      ).run(op.op_id, op.receipt_id, op.store, JSON.stringify(op.ids), op.state, op.created_at);
      ops.push(op);
    }

    // Under normal non-interrupted runs with no late vault mutation between
    // snapshot capture and the exclusive phase-1 transaction, confirm the
    // canon inventory is unchanged and finalize batch discovery in the same
    // transaction instead of paying a second write transaction and derived scan.
    if (recoveryHook === undefined && afterCanonSnapshot === undefined) {
      const postSnapshot = collectCanonSnapshot(vaultPath);
      if (snapshotsMatch(snapshot, postSnapshot)) {
        db.query("UPDATE purge_batches SET state='ready' WHERE batch_id=?").run(batchReceipt);
        settledInPhaseOne = true;
      }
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

  assertAbsent(
    db,
    outcome.receipts.map((receipt) => receipt.event_id),
  );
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

function ownedErasureProof(db:Database, receiptId:string, op:PurgeOp, at:string):PurgeProof|null {
  if(!tableExists(db,"source_retrieval_stores")) return null;
  const proved=db.query("SELECT 1 FROM source_grants g JOIN source_retrieval_stores s ON s.source_key=g.source_key WHERE g.purge_receipt_id=? AND s.store_id=? AND s.status IN ('maintained','absent')").get(receiptId,`local:${op.store}`);
  return proved===null ? null : {
    schema: "kizuki.purge-proof/v1", checked:op.ids.length,found:[],store:op.store,method:"owned-generation-erasure",at,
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

function requirePurgeStore(port: RetrievalPort, op: PurgeOp): void {
  if (port.descriptor.id !== op.store) {
    throw new PurgeError("absence_failed", "purge retrieval binding names a different store");
  }
}

function* proofChunks(ids: readonly string[]): Generator<string[]> {
  for (let offset = 0; offset < ids.length; offset += 500) yield ids.slice(offset, offset + 500);
}

async function proveOperation(
  port: RetrievalPort, op: PurgeOp, eventIds: readonly string[], clock: () => string, remove: boolean,
): Promise<PurgeProof> {
  requirePurgeStore(port, op);
  requireProvenanceErasure(port);
  if (remove) {
    for (const ids of proofChunks(op.ids)) {
      if (validateRetrievalMutationReport(await port.remove(ids)).processed !== ids.length) throw new PurgeError("absence_failed", "purge removal count is incomplete");
    }
    for (const ids of proofChunks(eventIds)) {
      if (validateRetrievalMutationReport(await port.removeByProvenance(ids)).processed !== ids.length) throw new PurgeError("absence_failed", "purge provenance removal count is incomplete");
    }
  }
  const found: string[] = [];
  const provenanceFound: string[] = [];
  for (const ids of proofChunks(op.ids)) {
    const proof = validateAbsenceProof(await port.verifyAbsent(ids), ids);
    if (proof.store !== op.store) throw new PurgeError("absence_failed", "purge proof names a different store");
    found.push(...proof.found);
  }
  for (const ids of proofChunks(eventIds)) {
    const proof = validateProvenanceAbsenceProof(await port.verifyProvenanceAbsent(ids), ids);
    if (proof.store !== op.store) throw new PurgeError("absence_failed", "purge provenance proof names a different store");
    provenanceFound.push(...proof.found);
  }
  const at = clock();
  return checkedPurgeProof({
    schema: "kizuki.purge-proof/v1", checked: op.ids.length, found, store: op.store, method: "bounded-exact-documents", at,
    provenance: { scope: "event-provenance/v1", checked: eventIds.length, found: provenanceFound, store: op.store, method: "bounded-event-provenance", at },
  }, op, eventIds);
}

function proofIsEmpty(proof: PurgeProof): boolean {
  return proof.found.length === 0 && proof.provenance.found.length === 0;
}

async function reconcileOps(
  db: Database,
  receiptId: string,
  binding: RetrievalBinding,
  clock: () => string,
): Promise<PurgeOp[]> {
  const ops = listOps(db, receiptId).filter((op) => op.state === "pending");
  if (binding.port === null) return ops;
  const eventIds = batchEventIds(db, receiptId);
  for (const op of ops) {
    try {
      const proof = await proveOperation(binding.port, op, eventIds, clock, true);
      if (proofIsEmpty(proof)) {
        const doneAt = clock();
        const completed = db.query(
          `UPDATE purge_ops
              SET state = 'done', proof = ?, done_at = ?
            WHERE op_id = ? AND ids = ?`,
        ).run(JSON.stringify(proof), doneAt, op.op_id, JSON.stringify(op.ids));
        if (completed.changes !== 1) throw new PurgeError("absence_failed", "purge closure changed during reconciliation");
        op.state = "done";
        op.proof = proof;
        op.done_at = doneAt;
      }
    } catch {
      // Stay pending; purge-sweep / --verify retry. RFC §13.1.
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
    if (error instanceof SyntaxError) return null;
    if (error instanceof CanonPageUnreadable) return null;
    if (typeof error === "object" && error !== null && "code" in error) {
      const code = error.code;
      if (typeof code === "string" && /^[A-Z][A-Z0-9_]+$/.test(code)) return null;
    }
    throw error;
  }
}

function matchablePagePaths(vaultPath: string): Set<string> {
  return new Set(
    collectCanonSnapshot(vaultPath)
      .filter((row) => row.page !== null && row.sources !== null)
      .map((row) => row.relPath),
  );
}

function purgedCitations(db: Database, sources: readonly string[]): string[] {
  if (!tableExists(db, "event_purges") || sources.length === 0) return [];
  return db
    .query<{ event_id: string }, string[]>(
      `SELECT event_id FROM event_purges
        WHERE event_id IN (${sources.map(() => "?").join(", ")})
        ORDER BY event_id`,
    )
    .all(...sources)
    .map((row) => row.event_id);
}

function liftHold(db: Database, pagePath: string): void {
  if (!tableExists(db, "canon_holds")) return;
  db.query("DELETE FROM canon_holds WHERE page_path = ?").run(pagePath);
}

function insertHold(
  db: Database,
  pagePath: string,
  proposalId: string,
  reason: string,
  heldAt: string,
): void {
  db.query(
    `INSERT OR IGNORE INTO canon_holds
       (page_path, proposal_id, reason, held_at)
     VALUES (?, ?, ?, ?)`,
  ).run(pagePath, proposalId, reason, heldAt);
}

function holdPathsFor(
  snapshot: readonly PageFingerprint[],
  purgedIds: ReadonlySet<string>,
): { matched: { affected: CanonPage[]; uncertain: string[] }; holdPaths: Set<string> } {
  const matched = matchPages(snapshot, purgedIds);
  return {
    matched,
    holdPaths: new Set([
      ...matched.affected.map((page) => page.relPath),
      ...matched.uncertain,
    ]),
  };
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
    for(const path of typedHistoryPaths(db,new Set(eventIds)))holdPaths.add(path);
    const priorHolds = new Set(readHolds(db).filter(hold => hold.proposal_id === batchId).map(hold => hold.page_path));
    let expanded = false;
    for (const relPath of holdPaths) {
      insertHold(db, relPath, batchId, "purge recovery", batch.created_at);
      if (!priorHolds.has(relPath)) expanded = true;
    }
    recoveryHook?.("discovery-held");
    const latePages = matched.affected.filter(page => page.id.length > 0).map(page => `page:${page.id}`);
    const derivedDocIds = removeDerivedForPurge(
      db, eventIds, matched.affected.map(page => page.id),
      snapshot.flatMap(row => row.page === null ? [] : [row.page]),
    );
    invalidateDerivedOntologyForPurge(vaultPath);
    for (const op of listOps(db, batchId)) {
      const known = new Set(op.ids);
      const extra = [...new Set([...latePages, ...derivedDocIds])].filter(id => !known.has(id));
      if (extra.length === 0 && !expanded) continue;
      db.query("UPDATE purge_ops SET ids=?,state='pending',proof=NULL,done_at=NULL WHERE op_id=?").run(JSON.stringify([...op.ids, ...extra]), op.op_id);
    }
    db.query("UPDATE purge_batches SET state='ready' WHERE batch_id=?").run(batchId);
    return {
      holds: readHolds(db).filter(hold => hold.proposal_id === batchId).map(hold => ({ page_path: hold.page_path, proposal_id: batchId })),
      uncertain: matched.uncertain,
    };
  }).immediate();
}

function rewriteHolds(
  scope: VaultMutationScope,
  ownerIo: CanonIo,
  options: PurgeRunOptions,
): PurgeRewriteRef[] {
  const files = requireCanonFiles(scope, ownerIo);
  const { db, vault_path: vaultPath } = ownerIo;
  const rewritten: PurgeRewriteRef[] = [];
  const holds = readHolds(db);
  const unprovedReceipts = new Set(holds.filter(hold =>
    readBatch(db, hold.proposal_id)?.state !== "ready" ||
    eventPurgeProofsCorrupt(db, hold.proposal_id),
  ).map(hold => hold.proposal_id));
  for (const op of listOps(db)) {
    try {
      if (op.state !== "done" || !proofIsEmpty(checkedPurgeProof(op.proof, op, batchEventIds(db, op.receipt_id)))) unprovedReceipts.add(op.receipt_id);
    } catch { unprovedReceipts.add(op.receipt_id); }
  }
  const unprovedPages = new Set(holds.filter(hold => unprovedReceipts.has(hold.proposal_id)).map(hold => hold.page_path));
  if (holds.length === 0) return rewritten;
  let matchable: Set<string> | null = null;
  const deniedSourceBindingStmt = tableExists(db, "source_event_bindings")
    ? db.query<unknown, [string]>(
        "SELECT 1 FROM source_event_bindings b JOIN source_grants g ON g.source_key=b.source_key WHERE b.event_id=? AND g.status!='active'",
      )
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
    // A held page cannot be republished until the complete store closure has
    // an exact, validated absence proof. Legacy malformed receipts stay held.
    if (unprovedPages.has(hold.page_path)) continue;
    const pageSources = readHoldSources(vaultPath, hold.page_path);
    const historySources=typedHistorySources(db,hold.page_path);
    if(historySources.length>32768)continue;
    const sources=[...new Set([...(pageSources??[]),...historySources])];
    if(pageSources===null&&historySources.length===0)continue;
    const toRemove = purgedCitations(db, sources);
    if (toRemove.length === 0) {
      matchable ??= matchablePagePaths(vaultPath);
      if (matchable.has(hold.page_path)) liftHold(db, hold.page_path);
      continue;
    }
    // Removing only the citation would discard the authorization link while
    // retaining mixed or unmatched prose. Keep the hold until source erasure
    // can prove that every retained payload is independent of the denied source.
    if (deniedSourceBindingStmt !== null && toRemove.some(id => deniedSourceBindingStmt.get(id) !== null)) continue;
    const purged = new Set(toRemove);
    const matchingClaims = claimsCiting(db, toRemove).filter((claim) => {
      if (claim.target !== null && hold.page_path.startsWith(claim.target)) {
        return true;
      }
      return claim.provenance.some((id) => purged.has(id));
    });
    const purgedClaims = matchingClaims.filter((claim) => claim.status === "purged");
    let receipt;
    try {
      receipt = applyPurgeRewrite(scope, io, {
        rel_path: hold.page_path,
        purged_event_ids: toRemove,
        purged_claim_ids: purgedClaims.map((claim) => claim.claim_id),
        purged_claim_bodies: purgedClaims.map((claim) => claim.body),
      });
    } catch (error) {
      if (error instanceof SyntaxError) continue;
      if (error instanceof CanonPageUnreadable) continue;
      if (error instanceof CanonWriteError && error.code === "decision_stale") {
        continue;
      }
      throw error;
    }
    rewritten.push({ page_path: hold.page_path, receipt_id: receipt.receipt_id });
  }
  return rewritten;
}

/**
 * Phase 3 and 4: rewrite held pages, then erase what only those rewrites still
 * needed (claim text, archive copies). A batch that still holds a page keeps
 * its claim text, so nothing is erased early.
 */
function settleBatch(
  scope: VaultMutationScope,
  io: CanonIo,
  options: PurgeRunOptions,
  batchId: string,
): { rewritten: PurgeRewriteRef[]; erased: PurgeErasure } {
  const { db, vault_path: vaultPath } = io;
  const files = requireCanonFiles(scope, io);
  const rewritten = rewriteHolds(scope, io, options);
  eraseCanonStageTraces(files, db, vaultPath);
  const finished = readBatch(db, batchId)?.state === "ready" && !readHolds(db).some(hold => hold.proposal_id === batchId);
  if (!finished) return { rewritten, erased: emptyErasure() };
  // A source authorization purge erases claim text, archive copies and the ledger
  // file through source erasure, which still needs that text to redact its pages.
  const owned = tableExists(db, "source_grants") && db.query("SELECT 1 FROM source_grants WHERE purge_receipt_id = ?").get(batchId) !== null;
  const payloads = owned ? emptyErasure() : erasePurgedPayloads(db, files, vaultPath, batchId, batchEventIds(db, batchId));
  // A batch is finished only once its freed pages and log frames are gone too;
  // otherwise recover retries it. The first compaction of a sweep covers the rest.
  const compacted = owned || options.sweep?.compacted === true || compactLedger(db);
  if (compacted && options.sweep !== undefined) options.sweep.compacted = true;
  // Record the erasure row before the single final WAL truncate so both VACUUM
  // and `purge_erasures` flush together in one checkpoint (zero leftover WAL frames).
  const erasureAt = nowIso(options.now);
  const erased: PurgeErasure = { ...payloads, database_sealed: compacted };
  recordErasure(db, batchId, erasureAt, erased);
  const sealed = compacted && (owned || truncateLedgerLog(db));
  if (!sealed && erased.database_sealed) {
    erased.database_sealed = false;
    recordErasure(db, batchId, erasureAt, erased);
  }
  return { rewritten, erased };
}

/** Receipt what was erased, keeping what earlier unsealed attempts already removed. */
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

/** Phases 1–4 in one pass: hold, reconcile stores, rewrite canon, erase payloads. */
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
  const retrievalStore =
    binding.status === "not_configured" ? null : binding.port?.descriptor.id ?? FTS5_RETRIEVAL_ID;
  const phase1 = purgeEventsOwned(scope, io, filter, reason, {
    ...options,
    retrieval_store: retrievalStore,
  });
  if (phase1.receipts.length === 0) return phase1;
  const receiptId = phase1.receipts[0]?.receipt_id;
  if (receiptId !== undefined) {
    phase1.purge_ops = await reconcileOps(db, receiptId, binding, clock);
  }
  if (receiptId !== undefined) {
    Object.assign(phase1, settleBatch(scope, io, options, receiptId));
  }
  return phase1;
  } finally { if (binding.owned) await binding.port?.close(); }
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
  return {
    receipt_id: receiptId,
    batch_id: batchId,
    proofs: [],
    stores: [],
    operations: [],
    pages_rewritten: 0,
    hold_lifted: false,
    held_pages: [],
    ok: false,
  };
}

function operationsFromOps(ops: readonly PurgeOp[], attempted?: ReadonlyMap<string, PurgeProof>): PurgeOperationResult[] {
  return ops.map((op) => ({
    op_id: op.op_id,
    store: op.store,
    state: op.state,
    proof: op.state === "done" ? op.proof : attempted?.get(op.op_id) ?? op.proof,
  }));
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
  if (batch === null || batch.state !== "ready") {
    return emptyVerifyReport(receiptId, batch?.batch_id ?? null);
  }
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
        requirePurgeStore(binding.port, op);
      }
      const proof = checkedPurgeProof(owned ?? await proveOperation(binding.port!, op, eventIds, clock, false), op, eventIds);
      attempted.set(op.op_id, proof);
      if (!proofIsEmpty(proof)) throw new PurgeError("absence_failed", "purge retrieval documents remain");
      const completed = db.query(
        `UPDATE purge_ops
            SET state = 'done', proof = ?, done_at = ?
          WHERE op_id = ? AND ids = ?`,
      ).run(JSON.stringify(proof), clock(), op.op_id, JSON.stringify(op.ids));
      if (completed.changes !== 1) throw new PurgeError("absence_failed", "purge closure changed during verification");
    } catch {
      ok = false;
      db.query("UPDATE purge_ops SET state='pending', proof=NULL, done_at=NULL WHERE op_id=?").run(op.op_id);
    }
  }
  const pagesRewritten = db
    .query<{ n: number }, [string]>(
      `SELECT count(*) AS n FROM canon_receipts
        WHERE receipt_kind = 'purge_rewrite'
          AND EXISTS (
            SELECT 1 FROM json_each(canon_receipts.provenance) AS p
             WHERE p.value IN (
               SELECT e.event_id FROM event_purges e JOIN purge_batch_receipts m USING(receipt_id) WHERE m.batch_id = ?
             )
          )`,
    )
    .get(batchId)?.n ?? 0;
  if (closePending) {
    closePending = false;
    await binding.port?.close();
  }
  // Recheck after every external verification and owned close have settled. No erased subject
  // dictionary is retained, so legacy identity absence requires an empty table.
  const heldPages = readHolds(db).filter(hold => hold.proposal_id === batchId).map(hold => hold.page_path);
  const holdLifted = heldPages.length === 0;
  const finalOps = listOps(db, batchId);
  const stores = options.local_proofs === false ? [] : proveLocalStores(db, files, vaultPath, batchId, eventIds, clock(), truncateLedgerLog(db));
  if (stores.some(store => store.found.length > 0 || store.unverifiable.length > 0)) ok = false;
  if (!holdLifted || !recognizedPurgeReceipt(db, receiptId) || !legacyIdentityAbsenceProvable(db) ||
      !eventPurgeIntegrityOk(db, batchId) || anyPurgedEventPresent(db, eventIds) ||
      JSON.stringify(batchEventIds(db, batchId)) !== JSON.stringify(eventIds) ||
      finalOps.length !== ops.length || finalOps.some(op => {
        const proved = ops.find(prior => prior.op_id === op.op_id);
        return op.state !== "done" || proved === undefined || JSON.stringify(proved.ids) !== JSON.stringify(op.ids);
      })) ok = false;
  const operations = operationsFromOps(finalOps, attempted);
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
  } finally { if (closePending) await binding.port?.close(); }
}

/** Resume existing persisted purge work without creating another deletion path. */
export async function resumePurge(db: Database, vaultPath: string, receiptId: string, options: PurgeRunOptions = {}): Promise<PurgeVerifyReport> {
  vaultPath = resolve(vaultPath);
  options = Object.freeze({ ...options });
  return underPurgeFence(db, vaultPath, options, async (scope, io) => {
  const clock = options.now ?? (() => new Date().toISOString());
  ensureSourceBatch(db, receiptId);
  const batch = readBatch(db, receiptId);
  if (batch === null || batch.state === "legacy_unresolved") {
    return emptyVerifyReport(receiptId, batch?.batch_id ?? null);
  }
  catchUpHolds(db, vaultPath, batch.batch_id);
  const binding = bindRetrieval(vaultPath, options.retrieval, clock);
  try {
    await reconcileOps(db, batch.batch_id, binding, clock);
    // Revalidate old done rows before a resumed rewrite can lift their holds.
    await verifyPurgeOwned(scope, io, receiptId, {...options,...(binding.port === null ? {} : {retrieval:binding.port}), local_proofs: false});
    // Recovery records and quarantined stage bytes follow their purged receipts.
    settleBatch(scope, io, options, batch.batch_id);
    return await verifyPurgeOwned(scope, io, receiptId, {...options,...(binding.port === null ? {} : {retrieval:binding.port})});
  } finally { if (binding.owned) await binding.port?.close(); }
  });
}

/** Distinct event ids recorded in `event_purges`, empty on ledgers without that table. */
export function listPurgedEventIds(db: Database): string[] {
  if (!tableExists(db, "event_purges")) return [];
  return db
    .query<{ event_id: string }, []>("SELECT DISTINCT event_id FROM event_purges")
    .all()
    .map((row) => row.event_id);
}

/** A timeout bounds the caller, not ownership of an unsettled external operation. */
export async function underPurgeFence<T>(db: Database, vaultPath: string, options: PurgeRunOptions, work: (scope: VaultMutationScope, io: CanonIo) => Promise<T>, filter?: PurgeFilter): Promise<T> {
  const io = snapshotCanonIo({ db, vault_path: vaultPath });
  options = Object.freeze({ ...options });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const restoreSecureDelete = enableSecureDelete(db);
  const operation = withCanonMutationAsync(io, work).catch(error => {
    if (error instanceof VaultMutationError && error.code === "writer_busy") {
      throw new PurgeError("canon_changed", "canon writer is busy; retry purge", filter);
    }
    throw error;
  }).finally(() => { if (timer !== undefined) clearTimeout(timer); restoreSecureDelete(); });
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      if (options.retrieval !== undefined) invalidateLocalSourcePort(options.retrieval);
      reject(new PurgeError("absence_failed", "purge timed out; writer remains fenced until settlement", filter));
    }, 30_000);
  });
  return Promise.race([operation, timeout]);
}
