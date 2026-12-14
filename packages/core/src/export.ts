import { EXTRACT_REPLAY_BACKUPS, extractReplayBackupRows, restoreExtractReplayRow, validateRestoredReplayLink, validateExtractReplayLineage } from "./serve/extract-replay";
import { SOURCE_BACKFILL_BACKUPS, restoreSourceBackfillRow, sourceBackfillBackupRows, validateSourceBackfillBackup } from "./serve/source-backfill-backup";
import { beginForecastRestore } from "./world/tables/forecasts";
import { validateForecastJournal } from "./world/forecast/validate";
import { beginClaimHistoryRestore, prepareClaimHistoryImport, finishClaimHistoryRestore } from "./world/tables/known";
import { applyCanonClaimRetries } from "./ledger/canon-claim-retry-schema";
import { createWorldTables, exportedWorldTables, resetWorldTables } from "./world/tables/registry";
import { assertWorldState } from "./world/integrity";
import { removeObservationsWithoutHistory } from "./world/tables/observations";
import { EXTRACT_REPLAY_SCHEMA_VERSION, OBSERVATION_HISTORY_ERASURE_MIGRATION_VERSION, SOURCE_BACKFILL_SCHEMA_VERSION } from "./world/tables/versions";
import { capturePortableAdapter, capturePortableLocal, hashPortableLocal, readPortableBackup, restorePortableLocal, PORTABLE_LOCAL_STREAM, type PortableLocalAdapter } from "./portable-local";
export type { PortableLocalAdapter } from "./portable-local";
import { assertVaultMutationScope, withVaultMutationSync, type VaultMutationScope, type VaultMutationTarget } from "./vault/mutation-scope";
import { canonReadGeneration, inspectCanonRecovery } from "./canon/write-intent";
import { isRfc3339 } from "./util/time";
import { inspectSourceGrant, rebuildEventClasses, sourcePolicyEpoch, type SourceGrant } from "./ledger/source-grants";
import { Database, constants as SQLITE_CONSTANTS } from "bun:sqlite";
import { dlopen, FFIType } from "bun:ffi";
import { openOwnedDirectory, OwnedDirectoryPublicationError, type OwnedDirectory, type OwnedDirectoryIdentity } from "./util/owned-directory";
import {
  type Stats, chmodSync, closeSync, constants, existsSync, fdatasyncSync, fstatSync, fsyncSync, lstatSync,
  mkdirSync, mkdtempSync, openSync, opendirSync, readFileSync, readSync, readdirSync, realpathSync, rmSync,
  statSync, unlinkSync, writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { rebuildPageIndex } from "./canon";
import { CANON_SCHEMA_VERSION } from "./canon/schema";
import { type CanonReceiptRow, isErasedReceipt, rowToReceiptRecord, worldReceiptChain } from "./canon/receipts";
import { restoreCanonReceipts } from "./canon/restore";
import { rebuildReceiptJournal } from "./canon/receipt-journal";
import { isWorldCanonReceipt } from "./canon/world-receipt";
import { assertWorldCanonPage, assertWorldReceiptBasis } from "./canon/world-materialization";
import { sha256Hex } from "./util/hash";
import { openCanonFiles } from "./vault/canon-files";
import { contentSignature } from "./claims/hash";
import { CLAIMS_SCHEMA_VERSION, syncCompatProposals } from "./claims/schema";
import { canonicalizeProducer, isProducer } from "./contracts/proposal";
import { validateAbsenceProof, validateProvenanceAbsenceProof } from "./contracts/retrieval";
import { isPlainObject } from "./util/validate";
import { LEGACY_IDENTITY_EVIDENCE_MAX_BYTES, LEGACY_IDENTITY_ENDPOINT_MAX_BYTES, LEGACY_IDENTITY_SCAN_MAX_ROWS, scanLegacyIdentityRows } from "./claims/identity";
import { rebuildDerived } from "./derived";
import { EVENT_LIMITS, type CaptureEvent } from "./contracts/event";
import { isUtf16TextBoundary } from "./contracts/producer-v2";
import { isUlid, ulid } from "./util/ulid";
import { writeRailCursor } from "./ledger/checkpoints";
import { NULL_CONNECTION_CONFIG } from "./ledger/connection-state";
import { assertMachineBodyBindings } from "./ledger/machine-body-schema";
import { LEDGER_SCHEMA_VERSION, openLedger } from "./ledger/db";
import {
  LINEAGE_UNAVAILABLE_WARNING,
  MAX_SOURCE_SURVIVOR_LINEAGE_ROW_BYTES,
  MAX_SOURCE_SURVIVOR_LINEAGE_ROWS,
  SOURCE_SURVIVOR_LINEAGE_BACKUP,
  SOURCE_SURVIVOR_LINEAGE_TABLE,
  assertSourceSurvivorLineageGraph,
  parseSourceSurvivorLineage,
  restoreSourceSurvivorLineageRow,
  sourceSurvivorLineageExportRows,
} from "./ledger/canon-source-survivor-lineage";
import { computeOriginBinding } from "./ledger/event-origin-binding";
import { EventRecordError, eventFromRow, parseEventRecord, type EventRow, type LegacyEventRecord } from "./ledger/event-record";
import { bindLegacyEventOrigins, installEventIdentityGuards } from "./ledger/event-identity-schema";
import { readSchemaVersion } from "./ledger/integrity";
import { bindStoredEventPurgeProofs, findMismatchedEventPurgeProof, PURGE_SCHEMA_VERSION } from "./ledger/purge-schema";
import { tableExists } from "./ledger/schema";
import { SENSITIVITY_SCHEMA_VERSION } from "./sensitivity/schema";
import { SERVE_SCHEMA_VERSION } from "./serve/types";
import { extractBatchFilingVersion, validateDurableExtractStorage } from "./serve/extract";
import { ensureVaultId, readVaultId, vaultIdPath } from "./serve/vault-id";
import { doctorVault } from "./vault/doctor";
import { hardenLedgerFile, initVault } from "./vault/init";
import { parseFrontmatter } from "./vault/frontmatter";
import { loadCanonLimits, validateCanonLimits, type CanonLimits } from "./vault/canon-limits";
import { MAX_CANON_DEPTH, MAX_CANON_PAGE_BYTES } from "./vault/pages";
import { validatePage } from "./vault/schema";

export const BACKUP_SCHEMA = "kizuki.backup/v3" as const;
export const V2_BACKUP_SCHEMA = "kizuki.backup/v2" as const;
export const LEGACY_BACKUP_SCHEMA = "kizuki.backup/v1" as const;
type BackupSchema = typeof BACKUP_SCHEMA | typeof V2_BACKUP_SCHEMA | typeof LEGACY_BACKUP_SCHEMA;

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const PAGE = 256;
const CHUNK = 65_536;
const INLINE_JSONL_MAX_BYTES = 4_194_304;
const INVENTORY_CHANGED = "export inventory file changed before copying completed";
const FATAL_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const SHA256_HEX = /^[a-f0-9]{64}$/;
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const STAGING_MARK = ".kizuki-backup-";
const INCOMPLETE = ".kizuki-backup-incomplete";
const CONTROL_DIR = ".kizuki";

const EXTRACT_BATCH_BACKUP = "serve/extract-batches.jsonl";
const OVERSIZED_RECORDS_BACKUP = "serve/extract-oversized-records.jsonl";
const DEFERRED_INPUTS_BACKUP = "serve/extract-deferred-inputs.jsonl";
const RAIL_CURSORS_BACKUP = "rail_cursors.jsonl";
const MACHINE_BYTE_INTENTS_BACKUP = "ledger/canon-machine-byte-intents.jsonl";
const IDENTITY_BACKUP = "claims/identity_links.jsonl";
const CLAIM_V2_SEMANTICS_BACKUP = "claims/claim_v2_semantics.jsonl";
const CLAIM_V2_SUPPORT_BACKUP = "claims/claim_v2_support.jsonl";
const CLAIM_V2_SUPPORT_EVENTS_BACKUP = "claims/claim_v2_support_events.jsonl";
const SOURCE_INVENTORY_BACKUP = "ledger/source_store_inventory.jsonl";
const CANON_LIMITS_BACKUP = "canon/limits.json";
const EXPORT_INVENTORY = "export-inventory.json";

const MAX_EXTRACT_BATCH_BACKUP_BYTES = 2_000_000;
const MAX_EVENT_BACKUP_ROW_BYTES = EVENT_LIMITS.eventBytes + 2_048;
const MAX_MACHINE_BYTE_INTENT_ROW_BYTES = 512;
const MAX_IDENTITY_BACKUP_BYTES = 8_388_608;
const MAX_IDENTITY_BACKUP_ROW_BYTES = 131_072;
const MAX_INVENTORY_ENTRIES = 100_000;
const SOURCE_EXPORT_REFUSALS_SHOWN = 5;
const MAX_ERASURE_REPORT_BYTES = 2_000_000;
const MAX_SOURCE_INVENTORY_ROW_BYTES = 6 * MAX_ERASURE_REPORT_BYTES + 1_024;
const MAX_PURGE_IDS_BYTES = 16_777_216;
const MAX_PURGE_PROOF_BYTES = 65_536;
const MAX_PURGE_OP_ROW_BYTES = 6 * (MAX_PURGE_IDS_BYTES + MAX_PURGE_PROOF_BYTES) + 65_536;

const PURGE_HISTORY_COLUMNS = {
  purge_batches: ["batch_id", "state", "created_at"],
  purge_batch_receipts: ["receipt_id", "batch_id"],
  purge_ops: ["op_id", "receipt_id", "store", "ids", "state", "proof", "created_at", "done_at"],
} as const;
type PurgeHistoryTable = keyof typeof PURGE_HISTORY_COLUMNS;
const PURGE_HISTORY_TABLES = Object.keys(PURGE_HISTORY_COLUMNS) as PurgeHistoryTable[];

const PURGE_HISTORY_RECOVERY_WARNING =
  "backup lacks complete historical purge batch membership or store evidence; unassigned receipts remain unverifiable and no membership was inferred";
const CONNECTION_RECOVERY_WARNING =
  "restored connection history is disconnected and has no connector state; further capture requires supported fresh enrollment with a new source key and fresh consent; retained checkpoints will not resume automatically";
const LEGACY_IDENTITY_ERASURE_RECONCILIATION_REQUIRED = "legacy_identity_erasure_reconciliation_required";

const FORBIDDEN_KEYS = new Set(["resolved_secret", "client_secret", "access_token", "refresh_token", "api_key", "password"]);
const VALID_SELECTOR_KINDS = new Set(["event", "connector", "record", "source", "subject", "event+connector"]);

const EVENT_COLUMN_NAMES = [
  "event_id", "connector_id", "source_record_id", "kind", "occurred_at", "observed_at",
  "text", "subjects", "sensitivity_hint", "deleted", "attachments", "metadata",
  "content_hash", "content_hash_version", "text_hash", "origin", "accepted_at",
  "origin_binding_version", "origin_binding_kind", "origin_binding",
] as const;
const EVENT_COLUMNS = EVENT_COLUMN_NAMES.join(", ");

const CLAIM_COLUMN_NAMES = [
  "claim_id", "kind", "target", "body", "frontmatter", "provenance", "subjects",
  "producer", "confidence", "status", "created_at", "body_hash",
  "subject", "predicate", "object", "polarity", "claim_key", "authority",
  "sensitivity", "taint", "model_ref", "valid_from", "valid_to", "asserted_at",
  "retracted_at", "superseded_by", "receipt_id", "corroboration", "last_confirmed_at",
  "content_hash", "is_world_typed",
] as const;

const DROP_EVENT_IDENTITY_TRIGGERS_SQL =
  "DROP TRIGGER events_identity_insert; DROP TRIGGER events_identity_update; DROP TRIGGER native_owner_hash_insert; DROP TRIGGER native_owner_hash_update;";

const RESTORE_STAGE_DIRS = [
  "entities", "facts", "events", "sources", "dashboards", "archive", CONTROL_DIR,
  join(CONTROL_DIR, "connections"), join(CONTROL_DIR, "receipts"), join(CONTROL_DIR, "models"),
  join(CONTROL_DIR, "exports"), join(CONTROL_DIR, "retrieval"), join(CONTROL_DIR, "retrieval", "kizuki.retrieval.fts5"),
] as const;

const COMPAT_PROPOSAL_INDEXES = [
  "proposals_signature", "proposals_by_content_hash", "claims_by_content_hash",
  "claims_idempotency", "claims_signature_idempotency",
] as const;

const SOURCE_BACKUP_TABLES = [
  "source_grants", "source_event_bindings", "source_grant_receipts",
  "native_owner_evidence", "source_retrieval_stores", "source_store_inventory",
] as const;
type SourceBackupTable = (typeof SOURCE_BACKUP_TABLES)[number];

const SOURCE_COLUMNS: Record<SourceBackupTable, readonly string[]> = {
  source_retrieval_stores: ["source_key", "store_id", "status"],
  source_store_inventory: ["source_key", "checked", "payload_complete", "erasure_report"],
  native_owner_evidence: ["event_id", "origin", "request_digest", "recorded_at", "filing_state", "event_content_hash"],
  source_grants: ["source_key", "connector_id", "revision", "status", "policy", "policy_digest", "updated_at", "revoke_operation", "purge_receipt_id"],
  source_event_bindings: ["event_id", "source_key", "grant_revision", "policy_digest"],
  source_grant_receipts: ["sequence", "operation_id", "request_digest", "receipt", "receipt_digest"],
};

export interface ExportManifestEntry {
  count: number;
  sha256: string;
  size: number;
  mode: number;
}

export interface BackupSchemaVersions {
  ledger: number;
  claims: number;
  canon: number;
  purge: number;
  sensitivity: number;
  serve: number;
}

export interface BackupSnapshot {
  last_event_id: string | null;
  last_accepted_at: string | null;
  event_count: number;
}

export interface ExportManifest {
  schema: BackupSchema;
  vault_id: string | null;
  created_at: string;
  schema_versions: BackupSchemaVersions;
  snapshot: BackupSnapshot;
  complete: boolean;
  files: Record<string, ExportManifestEntry>;
  manifest_sha256: string;
}

export interface ExportOptions {
  portableLocal?: PortableLocalAdapter;
  signal?: AbortSignal;
  /** Synchronous notifications run outside SQLite transactions while the writer remains owned. */
  onProgress?: (label: string) => void;
}

export interface RestoreOptions extends ExportOptions {
  /** Trusted synchronous host projection rebuild in private, unpublished staging. */
  rebuildDerived?: (db: Database, stagingPath: string) => void;
}

/** Publication succeeded even though a later transaction/ownership cleanup failed. */
class ExportPublicationError extends Error {
  readonly publication = "published" as const;
  readonly durability = "synced" as const;
  constructor(cause: unknown) {
    super("export was published and synced; subsequent cleanup failed", { cause });
    this.name = "ExportPublicationError";
  }
}

export interface RestoreReport {
  connection_state: number;
  vault_id: string | null;
  events: number;
  claims: number;
  receipts: number;
  vault_files: number;
  doctor: { total: number; valid: number; invalid: number };
  /** Runtime recovery limits, including disconnected portable connection history. */
  recovery_warnings: readonly string[];
}

interface ExportSource {
  readonly control: OwnedDirectory;
  assertCurrent(): void;
  close(): void;
}

interface InventoryFile {
  path: string;
  kind: "doctrine" | "canon" | "archive";
  sha256: string;
  size: number;
}

interface VaultInventory {
  schema: "kizuki.export-inventory/v1";
  files: InventoryFile[];
  excluded_entries: { hidden: number; links_or_special: number; backup_containers: number; unclassified: number };
  unavailable_archive_references: number;
  recovery_limits: readonly string[];
}

interface SourceGrantCache {
  epoch: number;
  grants: Map<string, SourceGrant | null>;
}

type SourceExportClaimRow = {
  readonly claim_id: string;
  readonly provenance: string;
  readonly body: string;
  readonly frontmatter: string;
  readonly subjects: string;
  readonly producer: string;
  readonly claim_key: string | null;
  readonly object: string | null;
  readonly target: string | null;
  readonly subject: string | null;
  readonly predicate: string | null;
  readonly model_ref: string | null;
};

type SqlParam = string | number | bigint | boolean | Uint8Array | null;
type ColumnSpec = string | readonly [name: string, kind: "str?" | "num"] | readonly [name: string, kind: "str", fallback: string];

const SIGNAL_ABORTED = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!.get!;
const DATABASE_IN_TRANSACTION = Object.getOwnPropertyDescriptor(Database.prototype, "inTransaction")!.get!;
const DATABASE_QUERY = Database.prototype.query;
const DATABASE_FILE_CONTROL = Database.prototype.fileControl;

const compareCodeUnits = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
const isSha256 = (value: unknown): value is string => typeof value === "string" && SHA256_HEX.test(value);
const worldStream = (table: string): string => `world/${table}.jsonl`;
const hasRow = (db: Database, sql: string, ...params: SqlParam[]): boolean => db.query(sql).get(...params) !== null;
const countRows = (db: Database, table: string): number => db.query<{ count: number }, []>(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count ?? 0;
const prepareInsert = (db: Database, table: string, columns: readonly string[]): ReturnType<Database["prepare"]> =>
  db.prepare(`INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`);

function throwIfAborted(signal: AbortSignal | undefined): void {
  // Invoke the native brand-checked getter, never a caller-defined accessor.
  if (signal !== undefined && SIGNAL_ABORTED.call(signal) === true) throw new Error("export cancelled");
}

function assertExportTransactionAvailable(db: Database): void {
  if (!(db instanceof Database)) throw new TypeError("export requires an actual SQLite database");
  if (DATABASE_IN_TRANSACTION.call(db) !== false) throw new Error("export requires a top-level SQLite transaction");
}

function nativeMainFilename(db: Database): string {
  const main = (DATABASE_QUERY.call(db, "PRAGMA database_list").all() as { name: string; file: string }[]).find((row) => row.name === "main");
  if (main === undefined || typeof main.file !== "string") throw new Error("export database affinity unavailable");
  return main.file;
}

/** Validates SQLite's opened main-file inode via fileControl, not db.filename. */
function openExportSource(db: Database, vaultPath: string): ExportSource {
  assertExportTransactionAvailable(db);
  const mainFile = nativeMainFilename(db);
  const expected = join(vaultPath, CONTROL_DIR, "kizuki.db");
  if (mainFile !== "" && resolveExisting(mainFile) !== resolveExisting(expected)) {
    throw new Error("export database does not belong to the selected vault");
  }
  let root: OwnedDirectory | undefined;
  let control: OwnedDirectory | undefined;
  let ledgerFd: number | null = null;
  try {
    root = openOwnedDirectory(vaultPath);
    control = openOwnedDirectory(join(vaultPath, CONTROL_DIR));
    let ledgerIdentity: { dev: number; ino: number } | null = null;
    if (mainFile !== "") {
      ledgerFd = openSync(expected, constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = requireSingleLinkRegularFile(ledgerFd);
      if (!Number.isSafeInteger(stat.dev) || !Number.isSafeInteger(stat.ino)) throw new Error("export database identity unavailable");
      ledgerIdentity = { dev: stat.dev, ino: stat.ino };
    }
    const capturedRoot = root;
    const capturedControl = control;
    const capturedFd = ledgerFd;
    let closed = false;
    const source: ExportSource = {
      control: capturedControl,
      assertCurrent() {
        capturedRoot.assertCurrent();
        capturedControl.assertCurrent();
        if (nativeMainFilename(db) !== mainFile) throw new Error("export database affinity changed");
        if (capturedFd === null || ledgerIdentity === null) return;
        const opened = requireSingleLinkRegularFile(capturedFd);
        const current = capturedControl.inspect(["kizuki.db"]);
        if (
          current === null || !current.isFile() || current.nlink !== 1 ||
          opened.dev !== ledgerIdentity.dev || opened.ino !== ledgerIdentity.ino ||
          current.dev !== ledgerIdentity.dev || current.ino !== ledgerIdentity.ino
        ) {
          throw new Error("export database affinity changed");
        }
        const moved = new Int32Array([-1]);
        if (DATABASE_FILE_CONTROL.call(db, "main", SQLITE_CONSTANTS.SQLITE_FCNTL_HAS_MOVED, moved) !== 0 || moved[0] !== 0) {
          throw new Error("export database affinity unavailable or changed");
        }
      },
      close() {
        if (closed) return;
        closed = true;
        const errors: unknown[] = [];
        for (const close of [() => { if (capturedFd !== null) closeSync(capturedFd); }, () => capturedControl.close(), () => capturedRoot.close()]) {
          try { close(); } catch (error) { errors.push(error); }
        }
        if (errors.length !== 0) throw new AggregateError(errors, "export source descriptor cleanup failed");
      },
    };
    source.assertCurrent();
    return source;
  } catch (error) {
    if (ledgerFd !== null) closeSync(ledgerFd);
    control?.close();
    root?.close();
    throw error;
  }
}

function vaultIdentity(source: ExportSource): { value: string | null; bytes: Uint8Array | null } {
  const bytes = source.control.readFile(["vault-id"], MAX_CANON_PAGE_BYTES);
  const text = bytes === null ? "" : Buffer.from(bytes).toString("utf8").split("\n")[0]?.trim() ?? "";
  return { value: text.length === 0 ? null : text, bytes };
}

function sameBytes(left: Uint8Array | null, right: Uint8Array | null): boolean {
  return left === null ? right === null : right !== null && Buffer.from(left).equals(right);
}

function sqliteSchemaCookie(db: Database): number {
  const row = DATABASE_QUERY.call(db, "PRAGMA main.schema_version").get() as { schema_version: number } | null;
  if (row === null || !Number.isSafeInteger(row.schema_version)) throw new Error("export schema identity unavailable");
  return row.schema_version;
}

const SYNC_FILE_RANGE_WRITE = 2;
const SYNC_FILE_RANGE_WAIT_AFTER = 4;
const linuxSyncFileRange = (() => {
  if (process.platform !== "linux") return null;
  try {
    return dlopen("libc.so.6", {
      sync_file_range: { args: [FFIType.i32, FFIType.i64, FFIType.i64, FFIType.u32], returns: FFIType.i32 },
    }).symbols.sync_file_range;
  } catch {
    return null;
  }
})();

/** Coalesces staging writeback and directory syncs without blocking on unrelated filesystem writes. */
class StagingSyncBatch {
  private readonly dirs = new Set<string>();
  private readonly nonEmptyFiles: string[] = [];

  constructor(rootDir?: string) {
    if (rootDir !== undefined) this.dirs.add(rootDir);
  }

  trackDir(dir: string): void {
    this.dirs.add(dir);
  }

  trackFile(fd: number, path: string, size: number): void {
    this.dirs.add(dirname(path));
    if (size > 0) {
      if (linuxSyncFileRange !== null) linuxSyncFileRange(fd, 0n, 0n, SYNC_FILE_RANGE_WRITE);
      this.nonEmptyFiles.push(path);
    }
  }

  untrackFile(path: string): void {
    const index = this.nonEmptyFiles.indexOf(path);
    if (index !== -1) this.nonEmptyFiles.splice(index, 1);
  }

  flush(): void {
    if (linuxSyncFileRange !== null) {
      for (const path of this.nonEmptyFiles) {
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try { linuxSyncFileRange(fd, 0n, 0n, SYNC_FILE_RANGE_WAIT_AFTER); } finally { closeSync(fd); }
      }
    }
    for (const dir of this.dirs) fsyncDirectory(dir);
    for (const path of this.nonEmptyFiles) {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if (linuxSyncFileRange !== null) fdatasyncSync(fd);
        else fsyncSync(fd);
      } finally { closeSync(fd); }
    }
    this.dirs.clear();
    this.nonEmptyFiles.length = 0;
  }
}

function writeAll(fd: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const written = writeSync(fd, bytes, offset, bytes.byteLength - offset);
    if (written <= 0) throw new Error("backup write made no progress");
    offset += written;
  }
}

function readFdExact(fd: number, size: number, changedError: string, verifyEof = false): Buffer {
  const bytes = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const count = readSync(fd, bytes, offset, size - offset, offset);
    if (count === 0) throw new Error(changedError);
    offset += count;
  }
  if (verifyEof && readSync(fd, Buffer.alloc(1), 0, 1, offset) !== 0) throw new Error(changedError);
  return bytes;
}

function fsyncDirectory(directory: string): void {
  const fd = openSync(directory, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function mkdirPrivate(path: string, syncBatch?: StagingSyncBatch): void {
  if (existsSync(path)) {
    if (!statSync(path).isDirectory()) throw new Error(`backup path is not a directory: ${path}`);
    return;
  }
  const parent = dirname(path);
  if (parent !== path && !existsSync(parent)) mkdirPrivate(parent, syncBatch);
  mkdirSync(path, { mode: DIR_MODE });
  chmodSync(path, DIR_MODE);
  if (parent !== path) syncBatch?.trackDir(parent);
  syncBatch?.trackDir(path);
}

function writePrivateFile(path: string, bytes: Uint8Array, syncBatch?: StagingSyncBatch): void {
  mkdirPrivate(dirname(path), syncBatch);
  const fd = openSync(path, "wx", FILE_MODE);
  try {
    writeAll(fd, bytes);
    if (syncBatch !== undefined) syncBatch.trackFile(fd, path, bytes.byteLength);
    else fsyncSync(fd);
  } finally { closeSync(fd); }
  chmodSync(path, FILE_MODE);
}

function requireSingleLinkRegularFile(fd: number): Stats {
  const info = fstatSync(fd);
  if (!info.isFile() || info.nlink !== 1) throw new Error("backup file must be regular and singly linked");
  return info;
}

function copyHashed(
  source: string,
  destination: string,
  expected?: { sha256: string; size: number },
  syncTarget?: StagingSyncBatch | false,
  sharedBuf?: Buffer,
): { sha256: string; size: number } {
  if (expected !== undefined && (!Number.isSafeInteger(expected.size) || expected.size < 0)) throw new Error(INVENTORY_CHANGED);
  const batch = syncTarget instanceof StagingSyncBatch ? syncTarget : undefined;
  mkdirPrivate(dirname(destination), batch);
  const hasher = new Bun.CryptoHasher("sha256");
  const input = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  let output: number | undefined;
  let size = 0;
  try {
    requireSingleLinkRegularFile(input);
    output = openSync(destination, "wx", FILE_MODE);
    const buf = sharedBuf ?? Buffer.alloc(CHUNK);
    for (let read = readSync(input, buf); read > 0; read = readSync(input, buf)) {
      if (expected !== undefined && size + read > expected.size) throw new Error(INVENTORY_CHANGED);
      const slice = buf.subarray(0, read);
      hasher.update(slice);
      writeAll(output, slice);
      size += read;
    }
    requireSingleLinkRegularFile(input);
    if (batch !== undefined) batch.trackFile(output, destination, size);
    else if (syncTarget !== false) fsyncSync(output);
  } finally {
    closeSync(input);
    if (output !== undefined) closeSync(output);
  }
  chmodSync(destination, FILE_MODE);
  const result = { sha256: hasher.digest("hex"), size };
  if (expected !== undefined && (result.sha256 !== expected.sha256 || result.size !== expected.size)) {
    throw new Error(INVENTORY_CHANGED);
  }
  return result;
}

function hashFile(path: string, sharedBuf?: Buffer): { sha256: string; size: number } {
  const hasher = new Bun.CryptoHasher("sha256");
  const fd = openSync(path, "r");
  let size = 0;
  try {
    const buf = sharedBuf ?? Buffer.alloc(CHUNK);
    for (let read = readSync(fd, buf); read > 0; read = readSync(fd, buf)) {
      hasher.update(buf.subarray(0, read));
      size += read;
    }
  } finally { closeSync(fd); }
  return { sha256: hasher.digest("hex"), size };
}

function readFileSyncNoFollow(path: string, maxBytes: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = requireSingleLinkRegularFile(fd);
    if (info.size !== maxBytes || (info.mode & 0o777) !== FILE_MODE) throw new Error("export staged manifest changed");
    const bytes = readFdExact(fd, maxBytes, "export staged manifest changed");
    const after = requireSingleLinkRegularFile(fd);
    if (after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) {
      throw new Error("export staged manifest changed");
    }
    return bytes;
  } finally { closeSync(fd); }
}

function resolveExisting(path: string): string {
  const absolute = resolve(path);
  if (existsSync(absolute)) return realpathSync(absolute);
  let current = dirname(absolute);
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return absolute;
    current = parent;
  }
  return resolve(realpathSync(current), relative(current, absolute));
}

function isInside(inner: string, outer: string): boolean {
  if (inner === outer) return true;
  const prefix = outer.endsWith(sep) ? outer : `${outer}${sep}`;
  return inner.startsWith(prefix);
}

function splitBackupPath(key: string): string[] {
  if (key.includes("\0")) throw new Error(`backup file path is invalid: ${key}`);
  const parts = key.split("/");
  if (parts.length === 0 || parts.some((part) => part.length === 0 || part === "." || part === "..")) {
    throw new Error(`backup file path is invalid: ${key}`);
  }
  return parts;
}

function pathUnder(root: string, parts: string[]): string {
  const dest = resolve(root, ...parts);
  if (!isInside(dest, resolve(root))) throw new Error(`backup file path is invalid: ${parts.join("/")}`);
  return dest;
}

function assertSeparated(source: string, destination: string): void {
  const from = resolveExisting(source);
  const to = resolveExisting(destination);
  if (isInside(to, from) || isInside(from, to)) {
    throw new Error("export destination must not be inside the vault or contain it");
  }
}

function prepareDestination(outDir: string): void {
  if (!existsSync(outDir)) return;
  const info = lstatSync(outDir);
  if (info.isSymbolicLink()) throw new Error(`export destination is a symlink: ${outDir}`);
  if (!info.isDirectory() || readdirSync(outDir).length !== 0) throw new Error(`export output directory is not empty: ${outDir}`);
  if (((info.mode & 0o777) & 0o077) !== 0) throw new Error(`export destination is not owner-only: ${outDir}`);
}

function basenameSafe(path: string): string {
  const name = path.split(sep).pop();
  return name === undefined || name.length === 0 ? "backup" : name;
}

/** Classify bounded exact bytes before copying; directory membership alone grants no inclusion. */
function vaultInventory(db: Database, root: string): VaultInventory {
  const inventory: VaultInventory = {
    schema: "kizuki.export-inventory/v1",
    files: [],
    excluded_entries: { hidden: 0, links_or_special: 0, backup_containers: 0, unclassified: 0 },
    unavailable_archive_references: 0,
    recovery_limits: [
      "The v3 streams exclude credentials, opaque connection state and agent enrollment authority.",
      "The v3 streams preserve completed purge batches and store obligations; pending purge work is refused. Other journals, holds and run or audit history are not preserved.",
      ...(hasUnassignedPurgeReceipts(db) ? [PURGE_HISTORY_RECOVERY_WARNING] : []),
      "Selected files and database streams share one SQLite capture and the cooperating writer fence; manual edits and complete runtime recovery remain outside this guarantee.",
      "A complete manifest verifies this artifact's listed bytes; it does not assert complete runtime recovery.",
    ],
  };
  const limits = loadCanonLimits(root);
  let visited = 0;
  let inspectedBytes = 0;
  let canonCount = 0;
  const ids = new Set<string>();
  const archiveHashes = new Map<string, Set<string>>();
  const legacyHashes = new Map<string, Set<string>>();

  const remember = (index: Map<string, Set<string>>, key: string, hash: string | null): void => {
    if (!isSha256(hash)) return;
    let hashes = index.get(key);
    if (hashes === undefined) { hashes = new Set(); index.set(key, hashes); }
    hashes.add(hash);
  };
  const ordinaryPath = (path: string): boolean => {
    const parts = path.split("/");
    return path.length <= 1024 && parts.length <= MAX_CANON_DEPTH &&
      parts.every((part) => part.length > 0 && !part.startsWith(".") && !part.includes("\\") && !part.includes("\0"));
  };

  if (tableExists(db, "canon_receipts")) {
    let receipts = 0;
    for (const stored of db.query<CanonReceiptRow, []>("SELECT * FROM canon_receipts ORDER BY receipt_id").iterate()) {
      if (++receipts > MAX_INVENTORY_ENTRIES) throw new Error("export receipt inventory exceeds its bound");
      const row = rowToReceiptRecord(stored);
      if (isErasedReceipt(row) || (row.page_path === "" && row.archive_path === null)) continue;
      if (!ordinaryPath(row.page_path)) throw new Error("export receipt names an unsupported page path");
      if (row.archive_path !== null) {
        if (!ordinaryPath(row.archive_path) || !row.archive_path.startsWith("archive/")) {
          throw new Error("export receipt names an unsupported archive path");
        }
        if (!archiveHashes.has(row.archive_path)) archiveHashes.set(row.archive_path, new Set());
        remember(archiveHashes, row.archive_path, row.before_hash);
      }
      if (row.page_path.startsWith("archive/")) {
        remember(archiveHashes, row.page_path, row.after_hash);
      } else {
        const base = row.page_path.split("/").at(-1)!.replace(/\.md$/, "");
        for (const prefix of [`${row.page_path.replaceAll("/", "__")}--`, `${base}.prev-`]) {
          remember(legacyHashes, prefix, row.before_hash);
          remember(legacyHashes, prefix, row.after_hash);
        }
      }
    }
  }

  const readBounded = (path: string): Buffer => {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = requireSingleLinkRegularFile(fd);
      if (info.size > MAX_CANON_PAGE_BYTES) throw new Error("export inventory file exceeds its bound");
      inspectedBytes += info.size;
      if (inspectedBytes > limits.walk_bytes) {
        throw new Error("export inventory byte budget exceeded; raise max_scan_bytes under [canon] in .kizuki/serve.toml");
      }
      const bytes = readFdExact(fd, info.size, "export inventory file changed while reading", true);
      requireSingleLinkRegularFile(fd);
      return bytes;
    } finally { closeSync(fd); }
  };

  const classify = (path: string, rel: string, archive: boolean): void => {
    const name = rel.split("/").at(-1)!;
    const doctrine = rel === "CANON.md" || rel === "SCHEMA.md";
    if (!doctrine && !name.endsWith(".md")) { inventory.excluded_entries.unclassified++; return; }
    const explicitHashes = archiveHashes.get(rel);
    const matchingHashes = archive ? new Set(explicitHashes) : new Set<string>();
    if (archive) {
      for (const separator of ["--", ".prev-"]) {
        const pos = name.lastIndexOf(separator);
        if (pos < 0) continue;
        const hashes = legacyHashes.get(name.slice(0, pos + separator.length));
        if (hashes !== undefined) for (const hash of hashes) matchingHashes.add(hash);
      }
      if (explicitHashes === undefined && matchingHashes.size === 0) { inventory.excluded_entries.unclassified++; return; }
    }
    const bytes = readBounded(path);
    const sha256 = sha256Hex(bytes);
    if (archive && !matchingHashes.has(sha256)) { inventory.excluded_entries.unclassified++; return; }
    if (!doctrine) {
      const text = FATAL_UTF8.decode(bytes);
      if (!archive && !text.startsWith("---\n") && !text.startsWith("---\r\n")) { inventory.excluded_entries.unclassified++; return; }
      const parsed = parseFrontmatter(text);
      if (validatePage(parsed.data).length > 0) {
        if (archive || Object.hasOwn(parsed.data, "id")) throw new Error("export canon inventory is incomplete: invalid page");
        inventory.excluded_entries.unclassified++;
        return;
      }
      if (!archive) {
        const id = String(parsed.data["id"]);
        if (ids.has(id)) throw new Error("export canon inventory is incomplete: duplicate page identity");
        ids.add(id);
        if (++canonCount > limits.walk_files) {
          throw new Error("export canon inventory exceeds its page bound; raise max_scan_files under [canon] in .kizuki/serve.toml");
        }
      }
    }
    inventory.files.push({ path: rel, kind: doctrine ? "doctrine" : archive ? "archive" : "canon", sha256, size: bytes.length });
  };

  const walk = (directory: string, depth: number, archive = false): void => {
    if (depth > MAX_CANON_DEPTH) throw new Error("export inventory depth exceeds its bound");
    const handle = opendirSync(directory);
    const entries = [];
    try {
      for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
        if (++visited > MAX_INVENTORY_ENTRIES) throw new Error("export inventory entry budget exceeded");
        entries.push(entry);
      }
    } finally { handle.closeSync(); }
    if (depth > 0 && entries.some((entry) => entry.name === INCOMPLETE)) {
      inventory.excluded_entries.backup_containers++;
      return;
    }
    const manifest = entries.find((entry) => entry.name === "manifest.json" && entry.isFile());
    if (manifest !== undefined && depth > 0) {
      let value: unknown;
      try { value = JSON.parse(FATAL_UTF8.decode(readBounded(join(directory, manifest.name)))); }
      catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      if (isPlainObject(value) && typeof value["schema"] === "string" && value["schema"].startsWith("kizuki.backup/")) {
        inventory.excluded_entries.backup_containers++;
        return;
      }
    }
    for (const entry of entries.sort((a, b) => compareCodeUnits(a.name, b.name))) {
      if (entry.name.startsWith(".")) { inventory.excluded_entries.hidden++; continue; }
      if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) {
        inventory.excluded_entries.links_or_special++;
        continue;
      }
      const path = join(directory, entry.name);
      const rel = relative(root, path).split(sep).join("/");
      if (entry.isDirectory()) walk(path, depth + 1, archive || rel === "archive");
      else {
        if (depth + 1 > MAX_CANON_DEPTH) throw new Error("export inventory depth exceeds its bound");
        classify(path, rel, archive);
      }
    }
  };

  walk(root, 0);
  const doctrine = inventory.files.filter((file) => file.kind === "doctrine");
  if (doctrine.length !== 2 || !["CANON.md", "SCHEMA.md"].every((path) => doctrine.some((file) => file.path === path))) {
    throw new Error("export inventory requires regular root doctrine files CANON.md and SCHEMA.md");
  }
  inventory.files.sort((a, b) => compareCodeUnits(a.path, b.path));
  const selected = new Set(inventory.files.map((file) => file.path));
  inventory.unavailable_archive_references = [...archiveHashes.keys()].filter((path) => !selected.has(path)).length;
  return inventory;
}

function supportedSchemaVersions(ledgerVersion = LEDGER_SCHEMA_VERSION): BackupSchemaVersions {
  return {
    ledger: ledgerVersion,
    claims: CLAIMS_SCHEMA_VERSION,
    canon: CANON_SCHEMA_VERSION,
    purge: PURGE_SCHEMA_VERSION,
    sensitivity: SENSITIVITY_SCHEMA_VERSION,
    serve: SERVE_SCHEMA_VERSION,
  };
}

function* streamTable(db: Database, sql: string, optionalTable?: string): Generator<unknown> {
  if (optionalTable !== undefined && !tableExists(db, optionalTable)) return;
  yield* db.query<Record<string, unknown>, []>(sql).iterate();
}

function* pageValidatedEvents(db: Database, snapshot: BackupSnapshot): Generator<Record<string, unknown>> {
  if (snapshot.last_event_id === null || snapshot.last_accepted_at === null) return;
  const rows = db.query<EventRow, [string, string]>(
    `SELECT ${EVENT_COLUMNS} FROM events WHERE (accepted_at, event_id) <= (?, ?) ORDER BY accepted_at, event_id`,
  ).iterate(snapshot.last_accepted_at, snapshot.last_event_id);
  for (const row of rows) {
    yield { ...eventFromRow(row, db), accepted_at: row.accepted_at };
  }
}

function* pageClaims(db: Database): Generator<Record<string, unknown>> {
  if (!tableExists(db, "claims")) return;
  type RawClaim = Record<string, unknown> & { frontmatter: string; provenance: string; subjects: string; is_world_typed?: number };
  for (const row of db.query<RawClaim, []>("SELECT * FROM claims ORDER BY created_at, claim_id").iterate()) {
    yield {
      schema: "kizuki.claim/v1",
      ...row,
      frontmatter: JSON.parse(row.frontmatter) as unknown,
      provenance: JSON.parse(row.provenance) as unknown,
      subjects: JSON.parse(row.subjects) as unknown,
      is_world_typed: row.is_world_typed ?? 0,
    };
  }
}

function* pageIdentityLinks(db: Database): Generator<Record<string, unknown>> {
  for (const row of scanLegacyIdentityRows(db)) {
    yield { ...row, evidence: { encoding: "kizuki.identity-evidence/raw-v1", raw: row.evidence } };
  }
}

function* pageReceipts(db: Database): Generator<Record<string, unknown>> {
  if (!tableExists(db, "canon_receipts")) return;
  for (const row of db.query<CanonReceiptRow, []>("SELECT * FROM canon_receipts ORDER BY COALESCE(at,erased_at), receipt_id").iterate()) {
    const receipt = rowToReceiptRecord(row);
    yield isErasedReceipt(receipt) || isWorldCanonReceipt(receipt) ? { ...receipt } : { ...receipt, claim_kind: row.kind };
  }
}

function* pageConnections(db: Database, portableKeys: ReadonlySet<string> = new Set()): Generator<Record<string, unknown>> {
  const disconnectedAt = new Date().toISOString();
  const nullConfig = JSON.parse(NULL_CONNECTION_CONFIG) as unknown;
  type ConnRow = { connector_id: string; source_key: string; connected_at: string; disconnected_at: string | null; implementation_version: string; consent_required: number };
  for (const row of db.query<ConnRow, []>(
    "SELECT connector_id, source_key, connected_at, disconnected_at, implementation_version, consent_required FROM connections ORDER BY connector_id, source_key",
  ).iterate()) {
    yield {
      connector_id: row.connector_id,
      source_key: row.source_key,
      config: nullConfig,
      secret_refs: [],
      connected_at: row.connected_at,
      disconnected_at: portableKeys.has(row.source_key) ? row.disconnected_at : row.disconnected_at ?? disconnectedAt,
      implementation_version: row.implementation_version,
      consent_required: row.consent_required,
    };
  }
}

function* pageCheckpoints(db: Database): Generator<Record<string, unknown>> {
  type CpRow = {
    connector_id: string; source_key: string; cursor: string | null; mode: string;
    updated_at: string; last_run_at: string; last_result: string;
    backfill_complete: number; backfill_cursor: string | null; sync_cursor: string | null;
  };
  for (const row of db.query<CpRow, []>("SELECT * FROM checkpoints ORDER BY connector_id, source_key").iterate()) {
    yield {
      connector_id: row.connector_id,
      source_key: row.source_key,
      cursor: row.cursor,
      mode: row.mode,
      updated_at: row.updated_at,
      last_run_at: row.last_run_at,
      last_result: JSON.parse(row.last_result) as unknown,
      backfill_complete: row.backfill_complete === 1 ? 1 : 0,
      backfill_cursor: row.backfill_cursor,
      sync_cursor: row.sync_cursor,
    };
  }
}

function* pendingExtractBatch(db: Database): Generator<Record<string, unknown>> {
  validateDurableExtractStorage(db);
  const rows = db.query<Record<string, unknown>, []>(
    `SELECT previous_cursor,cursor,drafts,model_ref,created_at,input_ids,integrity,outcome,batch_mode,model_inputs,deferred_inputs
       FROM extract_batches ORDER BY created_at,previous_cursor LIMIT 2`,
  ).all();
  if (rows.length > 1) throw new Error("durable extraction batch is corrupt");
  for (const row of rows) {
    extractBatchValues({ ...row });
    yield row;
  }
}

function refuseSecrets(value: unknown, path: string): void {
  if (typeof value !== "object" || value === null) return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) refuseSecrets(value[i], path);
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const key in obj) {
    if (!Object.hasOwn(obj, key)) continue;
    if (FORBIDDEN_KEYS.has(key)) throw new Error(`backup refused a credential field in ${path}`);
    const nested = obj[key];
    if (typeof nested === "object" && nested !== null) refuseSecrets(nested, path);
  }
}

function writeJsonl(
  path: string,
  rows: Iterable<unknown>,
  signal?: AbortSignal,
  syncBatch?: StagingSyncBatch,
): { count: number; sha256: string; size: number } {
  mkdirPrivate(dirname(path), syncBatch);
  const fd = openSync(path, "wx", FILE_MODE);
  const hasher = new Bun.CryptoHasher("sha256");
  let count = 0;
  let size = 0;
  const pending: string[] = [];
  let pendingChars = 0;
  const flushBuffer = (): void => {
    if (pending.length === 0) return;
    const chunk = Buffer.from(pending.join(""));
    pending.length = 0;
    pendingChars = 0;
    hasher.update(chunk);
    writeAll(fd, chunk);
    size += chunk.byteLength;
  };
  try {
    for (const row of rows) {
      throwIfAborted(signal);
      refuseSecrets(row, path);
      const line = `${JSON.stringify(row)}\n`;
      pending.push(line);
      pendingChars += line.length;
      count += 1;
      if (pendingChars >= CHUNK) flushBuffer();
    }
    flushBuffer();
    if (syncBatch !== undefined) syncBatch.trackFile(fd, path, size);
    else fsyncSync(fd);
  } finally { closeSync(fd); }
  chmodSync(path, FILE_MODE);
  return { count, sha256: hasher.digest("hex"), size };
}

function verifyEmptyStream(path: string, expected: { sha256: string; size: number }): void {
  const input = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = requireSingleLinkRegularFile(input);
    const read = readSync(input, Buffer.alloc(1));
    requireSingleLinkRegularFile(input);
    if (info.size !== 0 || read !== 0 || expected.sha256 !== EMPTY_SHA256) throw new Error(INVENTORY_CHANGED);
  } finally { closeSync(input); }
}

function readVerifiedSmallStream(path: string, expected: { sha256: string; size: number }): Buffer {
  const input = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  const hasher = new Bun.CryptoHasher("sha256");
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    requireSingleLinkRegularFile(input);
    const buf = Buffer.alloc(CHUNK);
    for (let read = readSync(input, buf); read > 0; read = readSync(input, buf)) {
      if (size + read > expected.size) throw new Error(INVENTORY_CHANGED);
      const copy = Buffer.from(buf.subarray(0, read));
      hasher.update(copy);
      chunks.push(copy);
      size += read;
    }
    requireSingleLinkRegularFile(input);
  } finally { closeSync(input); }
  if (size !== expected.size || hasher.digest("hex") !== expected.sha256) throw new Error(INVENTORY_CHANGED);
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, size);
}

function forEachBufferLine(data: Buffer, maxRowBytes: number, onRow: (row: unknown) => void): void {
  let offset = 0;
  while (offset < data.byteLength) {
    const newline = data.indexOf(0x0a, offset);
    const line = data.subarray(offset, newline === -1 ? data.byteLength : newline);
    if (line.byteLength > maxRowBytes) throw new Error("backup record exceeds its byte bound");
    if (line.byteLength > 0) onRow(JSON.parse(FATAL_UTF8.decode(line)));
    if (newline === -1) break;
    offset = newline + 1;
  }
}

/** Single canonical chunked JSONL scanner shared by callback and generator readers for streams > 4 MiB. */
function* readFileLineBatches(path: string, maxRowBytes: number): Generator<unknown[]> {
  const input = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    requireSingleLinkRegularFile(input);
    const buf = Buffer.alloc(CHUNK);
    const parts: Buffer[] = [];
    let pending = 0;
    for (let read = readSync(input, buf); read > 0; read = readSync(input, buf)) {
      const chunk = buf.subarray(0, read);
      const batch: unknown[] = [];
      let offset = 0;
      while (offset < chunk.byteLength) {
        const newline = chunk.indexOf(0x0a, offset);
        const piece = chunk.subarray(offset, newline === -1 ? chunk.byteLength : newline);
        if (pending + piece.byteLength > maxRowBytes) throw new Error("backup record exceeds its byte bound");
        if (newline === -1) {
          if (piece.byteLength > 0) { parts.push(Buffer.from(piece)); pending += piece.byteLength; }
          break;
        }
        const line = pending === 0 ? piece : Buffer.concat([...parts, piece], pending + piece.byteLength);
        parts.length = 0;
        pending = 0;
        if (line.byteLength > 0) batch.push(JSON.parse(FATAL_UTF8.decode(line)));
        offset = newline + 1;
      }
      if (batch.length > 0) yield batch;
    }
    requireSingleLinkRegularFile(input);
    if (pending > maxRowBytes) throw new Error("backup record exceeds its byte bound");
    if (pending > 0) yield [JSON.parse(FATAL_UTF8.decode(Buffer.concat(parts, pending)))];
  } finally { closeSync(input); }
}

function backupStreamMaxRowBytes(relativePath: string): number {
  if (relativePath === "ledger/events.jsonl") return MAX_EVENT_BACKUP_ROW_BYTES;
  if (relativePath === MACHINE_BYTE_INTENTS_BACKUP) return MAX_MACHINE_BYTE_INTENT_ROW_BYTES;
  if (relativePath === IDENTITY_BACKUP) return MAX_IDENTITY_BACKUP_ROW_BYTES;
  if (relativePath === "serve/extract-replay-runs.jsonl") return 6_400_000;
  if (EXTRACT_REPLAY_BACKUPS.some((spec) => spec.path === relativePath) || SOURCE_BACKFILL_BACKUPS.some((spec) => spec.path === relativePath)) return 131_072;
  if (relativePath === SOURCE_INVENTORY_BACKUP) return MAX_SOURCE_INVENTORY_ROW_BYTES;
  if (relativePath === "ledger/purge_ops.jsonl") return MAX_PURGE_OP_ROW_BYTES;
  if (relativePath === "ledger/purge_batches.jsonl" || relativePath === "ledger/purge_batch_receipts.jsonl") return 16_384;
  if (relativePath === SOURCE_SURVIVOR_LINEAGE_BACKUP) return MAX_SOURCE_SURVIVOR_LINEAGE_ROW_BYTES;
  return Infinity;
}

function resolveBackupStream(backupDir: string, manifest: ExportManifest, relativePath: string, required: boolean) {
  const entry = Object.hasOwn(manifest.files, relativePath) ? manifest.files[relativePath] : undefined;
  if (entry === undefined) {
    if (required) throw new Error(`backup manifest is missing ${relativePath}`);
    return null;
  }
  const path = join(backupDir, relativePath);
  if (!existsSync(path)) throw new Error(`backup is missing ${relativePath}`);
  return { entry, path, maxRowBytes: backupStreamMaxRowBytes(relativePath) };
}

function* readSpooledBatches(path: string, maxRowBytes: number, expected: { sha256: string; size: number }): Generator<unknown[]> {
  const spoolDir = mkdtempSync(join(tmpdir(), "kizuki-restore-jsonl-"));
  try {
    chmodSync(spoolDir, DIR_MODE);
    const spool = join(spoolDir, "snapshot.jsonl");
    copyHashed(path, spool, expected, false);
    yield* readFileLineBatches(spool, maxRowBytes);
  } finally { rmSync(spoolDir, { recursive: true, force: true }); }
}

function forEachBackupRow(
  backupDir: string,
  manifest: ExportManifest,
  relativePath: string,
  required: boolean,
  onRow: (row: Record<string, unknown>) => void,
  countMismatchError?: string,
): number {
  const stream = resolveBackupStream(backupDir, manifest, relativePath, required);
  if (stream === null) return 0;
  const expected = { sha256: stream.entry.sha256, size: stream.entry.size };
  let rows = 0;
  const accept = (raw: unknown): void => {
    rows += 1;
    if (relativePath === IDENTITY_BACKUP && rows > LEGACY_IDENTITY_SCAN_MAX_ROWS) {
      throw new Error("backup legacy identity row limit exceeded");
    }
    refuseSecrets(raw, relativePath);
    onRow(asRecord(raw, relativePath));
  };
  if (expected.size === 0) {
    verifyEmptyStream(stream.path, expected);
  } else if (expected.size <= INLINE_JSONL_MAX_BYTES) {
    forEachBufferLine(readVerifiedSmallStream(stream.path, expected), stream.maxRowBytes, accept);
  } else {
    for (const batch of readSpooledBatches(stream.path, stream.maxRowBytes, expected)) {
      for (const row of batch) accept(row);
    }
  }
  if (countMismatchError !== undefined && rows !== stream.entry.count) throw new Error(countMismatchError);
  return rows;
}

function* streamRows(backupDir: string, manifest: ExportManifest, relativePath: string, required: boolean): Generator<Record<string, unknown>> {
  const stream = resolveBackupStream(backupDir, manifest, relativePath, required);
  if (stream === null) return;
  const expected = { sha256: stream.entry.sha256, size: stream.entry.size };
  if (expected.size === 0) { verifyEmptyStream(stream.path, expected); return; }
  if (expected.size <= INLINE_JSONL_MAX_BYTES) {
    const data = readVerifiedSmallStream(stream.path, expected);
    let offset = 0;
    while (offset < data.byteLength) {
      const newline = data.indexOf(0x0a, offset);
      const line = data.subarray(offset, newline === -1 ? data.byteLength : newline);
      if (line.byteLength > stream.maxRowBytes) throw new Error("backup record exceeds its byte bound");
      if (line.byteLength > 0) {
        const parsed: unknown = JSON.parse(FATAL_UTF8.decode(line));
        refuseSecrets(parsed, relativePath);
        yield asRecord(parsed, relativePath);
      }
      if (newline === -1) break;
      offset = newline + 1;
    }
    return;
  }
  for (const batch of readSpooledBatches(stream.path, stream.maxRowBytes, expected)) {
    for (const row of batch) {
      refuseSecrets(row, relativePath);
      yield asRecord(row, relativePath);
    }
  }
}

function trackFile(files: Record<string, ExportManifestEntry>, relativePath: string, count: number, hashed: { sha256: string; size: number }): void {
  files[relativePath] = { count, sha256: hashed.sha256, size: hashed.size, mode: FILE_MODE };
}

function sortedFiles(files: Record<string, ExportManifestEntry>): Record<string, ExportManifestEntry> {
  const sorted: Record<string, ExportManifestEntry> = {};
  for (const key of Object.keys(files).sort(compareCodeUnits)) {
    const entry = files[key];
    if (entry !== undefined) sorted[key] = entry;
  }
  return sorted;
}

function signManifest(manifest: Omit<ExportManifest, "manifest_sha256">): ExportManifest {
  const unsigned: Omit<ExportManifest, "manifest_sha256"> = {
    schema: manifest.schema,
    vault_id: manifest.vault_id,
    created_at: manifest.created_at,
    schema_versions: manifest.schema_versions,
    snapshot: manifest.snapshot,
    complete: manifest.complete,
    files: sortedFiles(manifest.files),
  };
  return { ...unsigned, manifest_sha256: sha256Hex(Buffer.from(`${JSON.stringify(unsigned, null, 2)}\n`)) };
}

function snapshotOf(db: Database): BackupSnapshot {
  const last = db.query<{ event_id: string; accepted_at: string }, []>(
    "SELECT event_id, accepted_at FROM events ORDER BY accepted_at DESC, event_id DESC LIMIT 1",
  ).get();
  return { last_event_id: last?.event_id ?? null, last_accepted_at: last?.accepted_at ?? null, event_count: countRows(db, "events") };
}

interface StagingHandle {
  readonly parent: OwnedDirectory;
  readonly staged: OwnedDirectory;
  readonly syncBatch: StagingSyncBatch;
  readonly path: string;
  readonly incompletePath: string;
  publish(): void;
  cleanupOnError(error: unknown, wrapCleanupError?: string): void;
  close(): void;
}

function openStaging(destination: string, wrapSetupCleanupError?: string): StagingHandle {
  prepareDestination(destination);
  const parentPath = dirname(destination);
  mkdirPrivate(parentPath);
  const parent = openOwnedDirectory(parentPath);
  const destinationName = basenameSafe(destination);
  const stagingName = `${destinationName}${STAGING_MARK}${ulid()}.partial`;
  const path = join(parentPath, stagingName);
  let stagingIdentity: OwnedDirectoryIdentity | undefined;
  let staged: OwnedDirectory | undefined;
  try {
    const destinationIdentity = parent.childIdentity(destinationName);
    stagingIdentity = parent.createStaging(stagingName);
    staged = openOwnedDirectory(path);
    const syncBatch = new StagingSyncBatch(path);
    const incompletePath = join(path, INCOMPLETE);
    writePrivateFile(incompletePath, Buffer.from("incomplete\n"), syncBatch);
    let published = false;
    let uncertain = false;
    return {
      parent,
      staged,
      syncBatch,
      path,
      incompletePath,
      publish() {
        try {
          parent.publishStaging(stagingName, stagingIdentity!, destinationName, destinationIdentity);
          published = true;
        } catch (error) {
          if (error instanceof OwnedDirectoryPublicationError) {
            published = error.publication === "published";
            uncertain = !error.cleanup_safe;
          } else {
            uncertain = true;
          }
          throw error;
        }
      },
      cleanupOnError(error: unknown, wrapCleanupError?: string) {
        if (published || uncertain || stagingIdentity === undefined) return;
        try { parent.removeTree(stagingName, stagingIdentity); }
        catch (cleanup) {
          if (wrapCleanupError !== undefined) throw new AggregateError([error, cleanup], wrapCleanupError);
          throw cleanup;
        }
      },
      close() {
        try { staged!.close(); } finally { parent.close(); }
      },
    };
  } catch (error) {
    try {
      if (stagingIdentity !== undefined) {
        try { parent.removeTree(stagingName, stagingIdentity); }
        catch (cleanup) {
          if (wrapSetupCleanupError !== undefined) throw new AggregateError([error, cleanup], wrapSetupCleanupError);
          throw cleanup;
        }
      }
      throw error;
    } finally {
      try { staged?.close(); } finally { parent.close(); }
    }
  }
}

export function exportVault(db: Database, vaultPath: string, outDir: string, options: ExportOptions = {}): ExportManifest {
  assertExportTransactionAvailable(db);
  const target = Object.freeze({ db, vault_path: resolve(vaultPath) });
  const destination = resolve(outDir);
  const { signal, onProgress } = options;
  const portableLocal = capturePortableAdapter(options.portableLocal);
  if (onProgress !== undefined && typeof onProgress !== "function") throw new TypeError("export progress listener must be a function");
  const captured = Object.freeze({
    ...(portableLocal === undefined ? {} : { portableLocal }),
    ...(signal === undefined ? {} : { signal }),
    ...(onProgress === undefined ? {} : { onProgress }),
  });
  throwIfAborted(signal);
  assertExportTransactionAvailable(db);
  const sourceGrants: SourceGrantCache = { epoch: 0, grants: new Map() };
  assertSourceExport(db, sourceGrants);
  assertNoPendingPurgeExport(db);
  assertSeparated(target.vault_path, destination);
  const source = openExportSource(db, target.vault_path);
  const publication: { synced: boolean; error: OwnedDirectoryPublicationError | null } = { synced: false, error: null };
  let result: ExportManifest | undefined;
  let failed = false;
  let failure: unknown;
  try {
    result = withVaultMutationSync(target, (scope) => {
      try { return exportVaultOwned(scope, target, destination, captured, source, publication, sourceGrants); }
      finally { source.close(); }
    });
  } catch (error) { failed = true; failure = error; }
  try { source.close(); }
  catch (error) { failure = failed ? new AggregateError([failure, error], "export ownership cleanup failed") : error; failed = true; }
  if (failed) {
    if (publication.synced) throw new ExportPublicationError(failure);
    if (publication.error !== null && failure !== publication.error) {
      const prior = publication.error;
      const error = new OwnedDirectoryPublicationError(prior.reason, {
        publication: prior.publication, durability: prior.durability, cleanup_safe: false, parked: prior.parked,
      });
      Object.defineProperty(error, "cause", { value: new AggregateError([prior, failure], "export ownership cleanup failed") });
      throw error;
    }
    throw failure;
  }
  return result!;
}

function exportVaultOwned(
  scope: VaultMutationScope,
  target: VaultMutationTarget & { readonly db: Database },
  destination: string,
  options: Readonly<ExportOptions>,
  source: ExportSource,
  publication: { synced: boolean; error: OwnedDirectoryPublicationError | null },
  sourceGrants: SourceGrantCache,
): ExportManifest {
  assertVaultMutationScope(scope, target);
  const { db, vault_path: vaultPath } = target;
  const canonGeneration = canonReadGeneration(db);
  const assertCanonUnchanged = (): void => {
    if (canonReadGeneration(db) !== canonGeneration) throw new Error("canon changed during export");
  };
  const assertAdmission = (): void => {
    source.assertCurrent();
    assertSourceExport(db, sourceGrants);
    assertNoPendingPurgeExport(db);
  };
  assertExportTransactionAvailable(db);
  source.assertCurrent();
  throwIfAborted(options.signal);
  const cleanupErrorMsg = "export failed; owned staging cleanup is incomplete";
  const stage = openStaging(destination, cleanupErrorMsg);
  const { path: staging, staged, parent: directory, syncBatch } = stage;
  let portable: ReturnType<typeof capturePortableLocal>;
  try {
    const marker = staged.inspect([INCOMPLETE]);
    if (marker === null || !Number.isSafeInteger(marker.dev) || !Number.isSafeInteger(marker.ino)) {
      throw new Error("export staging identity unavailable");
    }
    const markerIdentity = { dev: BigInt(marker.dev), ino: BigInt(marker.ino) };

    const notify = (label: string): void => {
      assertExportTransactionAvailable(db);
      options.onProgress?.(label);
      assertExportTransactionAvailable(db);
      assertCanonUnchanged();
      assertSourceExport(db, sourceGrants);
      throwIfAborted(options.signal);
      source.assertCurrent();
      staged.assertCurrent();
      directory.assertCurrent();
    };
    notify("staging");

    let preview: { bytes: Buffer; epoch: number } | undefined;
    if (options.onProgress !== undefined) {
      assertExportTransactionAvailable(db);
      preview = db.transaction(() => {
        assertAdmission();
        return { bytes: Buffer.from(`${JSON.stringify(vaultInventory(db, vaultPath), null, 2)}\n`), epoch: sourcePolicyEpoch(db) };
      }).immediate();
      writePrivateFile(join(staging, EXPORT_INVENTORY), preview.bytes, syncBatch);
      notify("inventory");
    }

    assertExportTransactionAvailable(db);
    const capture = db.transaction(() => {
      staged.assertCurrent();
      throwIfAborted(options.signal);
      assertAdmission();
      portable = capturePortableLocal(db, vaultPath, options.portableLocal);
      const sourceEpoch = sourcePolicyEpoch(db);
      if (preview !== undefined && preview.epoch !== sourceEpoch) throw new Error("source authorization changed during export");
      const identity = vaultIdentity(source);
      const schema = supportedSchemaVersions(readSchemaVersion(db));
      const schemaCookie = sqliteSchemaCookie(db);
      const inventory = vaultInventory(db, vaultPath);
      const inventoryBytes = Buffer.from(`${JSON.stringify(inventory, null, 2)}\n`);
      if (preview !== undefined && !preview.bytes.equals(inventoryBytes)) throw new Error("export inventory file changed before capture");

      const files: Record<string, ExportManifestEntry> = {};
      const canonLimits = loadCanonLimits(vaultPath);
      const canonLimitsBytes = Buffer.from(`${JSON.stringify(canonLimits)}\n`);
      writePrivateFile(join(staging, CANON_LIMITS_BACKUP), canonLimitsBytes, syncBatch);
      trackFile(files, CANON_LIMITS_BACKUP, 1, { sha256: sha256Hex(canonLimitsBytes), size: canonLimitsBytes.byteLength });
      if (preview === undefined) writePrivateFile(join(staging, EXPORT_INVENTORY), inventoryBytes, syncBatch);
      trackFile(files, EXPORT_INVENTORY, 1, preview === undefined
        ? { sha256: sha256Hex(inventoryBytes), size: inventoryBytes.byteLength }
        : hashFile(join(staging, EXPORT_INVENTORY)));

      const copyBuf = Buffer.alloc(CHUNK);
      for (const entry of inventory.files) {
        throwIfAborted(options.signal);
        trackFile(files, `vault/${entry.path}`, 1, copyHashed(join(vaultPath, entry.path), join(staging, "vault", entry.path), entry, syncBatch, copyBuf));
      }

      const snapshot = snapshotOf(db);
      assertMachineBodyBindings(db);
      const emit = (relativePath: string, rows: Iterable<unknown>): void => {
        const written = writeJsonl(join(staging, relativePath), rows, options.signal, syncBatch);
        trackFile(files, relativePath, written.count, written);
      };

      emit("ledger/events.jsonl", pageValidatedEvents(db, snapshot));
      emit("ledger/event_purges.jsonl", streamTable(db, "SELECT receipt_id, event_id, connector_id, reason, purged_at, proof_digest FROM event_purges ORDER BY purged_at, receipt_id"));
      emit("ledger/event_purge_proofs.jsonl", streamTable(db, "SELECT receipt_id, content_hash, source_record_id, selector_kind FROM event_purge_proofs ORDER BY receipt_id", "event_purge_proofs"));
      for (const table of SOURCE_BACKUP_TABLES) emit(`ledger/${table}.jsonl`, sourcePolicyRows(db, table));
      for (const table of PURGE_HISTORY_TABLES) emit(`ledger/${table}.jsonl`, purgeHistoryRows(db, table));
      emit("claims/claims.jsonl", pageClaims(db));
      emit("claims/supersessions.jsonl", streamTable(db, "SELECT winner, loser, rule, prior_valid_to, receipt_id, at FROM claim_supersessions ORDER BY winner, loser", "claim_supersessions"));
      emit("claims/bindings.jsonl", streamTable(db, "SELECT claim_key, page_id, bound_at FROM claim_bindings ORDER BY claim_key, page_id", "claim_bindings"));
      assertWorldState(db);
      for (const table of exportedWorldTables(schema.ledger)) {
        if (!tableExists(db, table.name)) throw new Error("world storage migration required");
        emit(worldStream(table.name), streamTable(db, `SELECT * FROM ${table.name} ORDER BY ${table.columns.join(",")}`));
      }
      emit(CLAIM_V2_SEMANTICS_BACKUP, streamTable(db, "SELECT * FROM claim_v2_semantics ORDER BY claim_id", "claim_v2_semantics"));
      emit(CLAIM_V2_SUPPORT_BACKUP, streamTable(db, "SELECT * FROM claim_v2_support ORDER BY support_key", "claim_v2_support"));
      emit(CLAIM_V2_SUPPORT_EVENTS_BACKUP, streamTable(db, "SELECT support_key, event_id, event_content_hash FROM claim_v2_support_events ORDER BY support_key, event_id", "claim_v2_support_events"));
      emit(IDENTITY_BACKUP, pageIdentityLinks(db));
      emit("ledger/connector_sensitivity.jsonl", streamTable(db, "SELECT connector_id, source_key, default_sensitivity, floor, set_by, at FROM connector_sensitivity ORDER BY connector_id, source_key", "connector_sensitivity"));
      assertTypedCanonReceipts(db, join(staging, "vault"), canonLimits);
      emit("canon/receipts.jsonl", pageReceipts(db));
      if (schema.ledger >= 20) emit(SOURCE_SURVIVOR_LINEAGE_BACKUP, sourceSurvivorLineageExportRows(db));
      emit(MACHINE_BYTE_INTENTS_BACKUP, streamTable(db, "SELECT receipt_id, before_hash, after_hash FROM canon_machine_byte_intents ORDER BY receipt_id"));
      emit("connections.jsonl", pageConnections(db, new Set(portable?.records.map((row) => row.source_key))));
      if (portable !== undefined) emit(PORTABLE_LOCAL_STREAM, portable.records);
      emit("checkpoints.jsonl", pageCheckpoints(db));
      emit(RAIL_CURSORS_BACKUP, streamTable(db, "SELECT rail, source_key, cursor, updated_at FROM rail_cursors ORDER BY rail, source_key"));
      emit(DEFERRED_INPUTS_BACKUP, streamTable(db, "SELECT event_id,source_key,checked_revision,checked_binding_digest FROM extract_deferred_inputs ORDER BY event_id", "extract_deferred_inputs"));
      emit(EXTRACT_BATCH_BACKUP, pendingExtractBatch(db));
      validateExtractReplayLineage(db);
      validateSourceBackfillBackup(db);
      for (const spec of EXTRACT_REPLAY_BACKUPS) emit(spec.path, extractReplayBackupRows(db, spec));
      for (const spec of SOURCE_BACKFILL_BACKUPS) emit(spec.path, sourceBackfillBackupRows(db, spec));
      const oversizedCols = readSchemaVersion(db) >= 48 ? OVERSIZED_KEYS_REPLAY : OVERSIZED_KEYS_BASE;
      emit(OVERSIZED_RECORDS_BACKUP, streamTable(db, `SELECT ${oversizedCols.join(",")} FROM extract_oversized_records ORDER BY event_id`, "extract_oversized_records"));

      if ((files["ledger/events.jsonl"]?.count ?? 0) !== snapshot.event_count) {
        throw new Error("export event stream drifted from the snapshot");
      }
      assertAdmission();
      assertCanonUnchanged();
      if (sourcePolicyEpoch(db) !== sourceEpoch) throw new Error("source authorization changed during export");
      const manifest = signManifest({
        schema: BACKUP_SCHEMA, vault_id: identity.value, created_at: new Date().toISOString(),
        schema_versions: schema, snapshot, complete: true, files: sortedFiles(files),
      });
      return { manifest, sourceEpoch, identity, schemaCookie, vaultFiles: inventory.files.length };
    }).immediate();

    const manifest = capture.manifest;
    const manifestContent = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    writePrivateFile(join(staging, "manifest.json"), manifestContent, syncBatch);
    syncBatch.flush();
    if (options.onProgress !== undefined) {
      for (let file = 0; file < capture.vaultFiles; file += 1) notify("vault");
    }
    for (const phase of ["ledger", "claims", "receipts"]) notify(phase);

    assertExportTransactionAvailable(db);
    return db.transaction(() => {
      staged.assertCurrent();
      directory.assertCurrent();
      portable?.check();
      verifyFiles(staging, manifest);
      readPortableBackup(staging, manifest, options.portableLocal)?.close();
      if (!manifestContent.equals(readFileSyncNoFollow(join(staging, "manifest.json"), manifestContent.length))) {
        throw new Error("export staged manifest changed");
      }
      throwIfAborted(options.signal);
      assertAdmission();
      assertCanonUnchanged();
      if (sourcePolicyEpoch(db) !== capture.sourceEpoch) throw new Error("source authorization changed during export");
      if (readSchemaVersion(db) !== manifest.schema_versions.ledger || sqliteSchemaCookie(db) !== capture.schemaCookie) {
        throw new Error("export schema identity changed");
      }
      if (!sameBytes(vaultIdentity(source).bytes, capture.identity.bytes)) throw new Error("export vault identity changed");
      prepareDestination(destination);
      staged.removeTree(INCOMPLETE, markerIdentity);
      stage.publish();
      publication.synced = true;
      return manifest;
    }).immediate();
  } catch (error) {
    if (error instanceof OwnedDirectoryPublicationError) publication.error = error;
    stage.cleanupOnError(error, cleanupErrorMsg);
    throw error;
  } finally {
    try { portable?.close(); } finally { stage.close(); }
  }
}

function isEntryWithin(entry: ExportManifestEntry, maxCount: number, maxSize = Infinity): boolean {
  return Number.isSafeInteger(entry.count) && entry.count >= 0 && entry.count <= maxCount &&
    Number.isSafeInteger(entry.size) && entry.size >= 0 && entry.size <= maxSize;
}

function verifyFiles(root: string, manifest: ExportManifest): void {
  assertBackupFormat(manifest);
  hasPurgeHistory(manifest);
  const { manifest_sha256: actualHash, ...unsigned } = manifest;
  if (actualHash !== signManifest(unsigned).manifest_sha256) throw new Error("backup manifest hash does not match");

  const { files, schema, schema_versions: sv } = manifest;
  if (sv.serve >= 8) {
    if (files[DEFERRED_INPUTS_BACKUP] === undefined) throw new Error("backup deferred extraction stream is missing");
    const batches = files[EXTRACT_BATCH_BACKUP];
    if (batches === undefined) throw new Error("backup durable extraction stream is missing");
    if (!isEntryWithin(batches, 1, MAX_EXTRACT_BATCH_BACKUP_BYTES)) throw new Error("backup durable extraction stream exceeds its bound");
  }
  if (sv.ledger >= EXTRACT_REPLAY_SCHEMA_VERSION && EXTRACT_REPLAY_BACKUPS.some((spec) => spec.table !== "run_receipts" && files[spec.path] === undefined)) {
    throw new Error("backup extraction replay streams are missing");
  }
  if (sv.ledger >= SOURCE_BACKFILL_SCHEMA_VERSION && SOURCE_BACKFILL_BACKUPS.some((spec) => files[spec.path] === undefined)) {
    throw new Error("backup source backfill streams are missing");
  }
  if (sv.serve >= 9 && files[OVERSIZED_RECORDS_BACKUP] === undefined) throw new Error("backup oversized extraction stream is missing");

  const identities = files[IDENTITY_BACKUP];
  if (schema === BACKUP_SCHEMA && identities === undefined) throw new Error("backup legacy identity stream is missing");
  if (identities !== undefined && !isEntryWithin(identities, LEGACY_IDENTITY_SCAN_MAX_ROWS, MAX_IDENTITY_BACKUP_BYTES)) {
    throw new Error("backup legacy identity stream exceeds its bound");
  }
  const intents = files[MACHINE_BYTE_INTENTS_BACKUP];
  if (schema !== LEGACY_BACKUP_SCHEMA && intents === undefined) throw new Error("backup machine-byte intent stream is missing");
  if (schema === LEGACY_BACKUP_SCHEMA && intents !== undefined) throw new Error("legacy backup must not include machine-byte intents");
  if (schema !== LEGACY_BACKUP_SCHEMA && sv.ledger >= 17 && files[RAIL_CURSORS_BACKUP] === undefined) {
    throw new Error("backup extract rail cursor stream is missing");
  }

  const lineage = files[SOURCE_SURVIVOR_LINEAGE_BACKUP];
  if (schema !== BACKUP_SCHEMA && lineage !== undefined) throw new Error("legacy backup must not include source-survivor lineage");
  if (schema === BACKUP_SCHEMA && sv.ledger >= 20) {
    if (lineage === undefined) throw new Error("backup source-survivor lineage stream is missing");
    if (!isEntryWithin(lineage, MAX_SOURCE_SURVIVOR_LINEAGE_ROWS)) throw new Error("backup source-survivor lineage stream exceeds its bound");
  }
  if (schema === BACKUP_SCHEMA && sv.ledger < 20 && lineage !== undefined) {
    throw new Error("backup source-survivor lineage stream is incompatible with this ledger version");
  }

  const sharedHashBuf = Buffer.alloc(CHUNK);
  for (const key of Object.keys(files).sort(compareCodeUnits)) {
    const entry = files[key];
    if (entry === undefined) continue;
    const parts = splitBackupPath(key);
    if (key === PORTABLE_LOCAL_STREAM) {
      if (entry.mode !== FILE_MODE) throw new Error("portable_local_invalid");
      const hashed = hashPortableLocal(root);
      if (hashed.sha256 !== entry.sha256 || hashed.size !== entry.size) throw new Error(`backup file hash mismatch: ${key}`);
      continue;
    }
    if (parts[0] === "vault" && parts.some((part) => part.toLowerCase() === CONTROL_DIR)) {
      throw new Error(`backup must not include the control directory: ${key}`);
    }
    const path = pathUnder(root, parts);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info === undefined || info.isSymbolicLink()) throw new Error(`backup file is missing: ${key}`);
    if ((info.mode & 0o777) !== FILE_MODE) throw new Error(`backup file is not owner-only: ${key}`);
    const hashed = hashFile(path, sharedHashBuf);
    if (hashed.sha256 !== entry.sha256 || hashed.size !== entry.size) throw new Error(`backup file hash mismatch: ${key}`);
  }
}

function readManifest(backupDir: string): ExportManifest {
  const path = join(backupDir, "manifest.json");
  if (!existsSync(path)) throw new Error("backup manifest is missing");
  const manifest = JSON.parse(readFileSync(path, "utf8")) as ExportManifest;
  assertBackupFormat(manifest);
  return manifest;
}

function assertBackupFormat(manifest: ExportManifest): void {
  if (manifest.schema !== BACKUP_SCHEMA && manifest.schema !== V2_BACKUP_SCHEMA && manifest.schema !== LEGACY_BACKUP_SCHEMA) {
    throw new Error("backup schema is unsupported");
  }
  const versions = manifest.schema_versions;
  if (typeof versions !== "object" || versions === null || !Number.isSafeInteger(versions.ledger)) {
    throw new Error("backup schema versions are invalid");
  }
  // v1 covers ledger 1..15; v2 covers 16..20; v3 covers 16..LEDGER_SCHEMA_VERSION.
  if (manifest.schema === BACKUP_SCHEMA && versions.ledger > LEDGER_SCHEMA_VERSION) {
    throw new Error(`backup ledger schema ${versions.ledger} is newer than ${LEDGER_SCHEMA_VERSION}`);
  }
  if (
    (manifest.schema === BACKUP_SCHEMA || manifest.schema === V2_BACKUP_SCHEMA) &&
    !(versions.ledger >= 16 && versions.ledger <= 20) &&
    !(manifest.schema === BACKUP_SCHEMA && versions.ledger >= 21)
  ) {
    throw new Error("current backup ledger schema is invalid");
  }
  if (manifest.schema === LEGACY_BACKUP_SCHEMA && (versions.ledger < 1 || versions.ledger > 15)) {
    throw new Error("legacy backup ledger schema is invalid");
  }
  // Ledger 33 / canon 5 is the first discriminated retained/erased receipt stream.
  if (!Number.isSafeInteger(versions.canon) || versions.canon < 0 || versions.canon > CANON_SCHEMA_VERSION ||
      (versions.ledger >= 33 ? versions.canon !== 5 : versions.canon >= 5)) {
    throw new Error("backup canon schema is incompatible with its ledger");
  }
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`backup row is not an object in ${path}`);
  return value as Record<string, unknown>;
}

function asString(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`${field}: must be a string`);
  return value;
}

function asStringOrNull(value: unknown, field: string): string | null {
  return value === null || value === undefined ? null : asString(value, field);
}

function asNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${field}: must be a number`);
  return value;
}

function assertExactKeys(row: Record<string, unknown>, keys: readonly string[], message: string): void {
  let own = 0;
  for (const key in row) if (Object.hasOwn(row, key)) own += 1;
  if (own !== keys.length) throw new Error(message);
  for (let i = 0; i < keys.length; i += 1) {
    if (!Object.hasOwn(row, keys[i]!)) throw new Error(message);
  }
}

function importSimpleTable(
  db: Database,
  source: string,
  manifest: ExportManifest,
  relativePath: string,
  table: string,
  specs: readonly ColumnSpec[],
  required = false,
): void {
  if (!Object.hasOwn(manifest.files, relativePath)) {
    if (required) throw new Error(`backup manifest is missing ${relativePath}`);
    return;
  }
  const insert = prepareInsert(db, table, specs.map((spec) => (typeof spec === "string" ? spec : spec[0])));
  const values = new Array<string | number | null>(specs.length);
  forEachBackupRow(source, manifest, relativePath, required, (raw) => {
    for (let i = 0; i < specs.length; i += 1) {
      const spec = specs[i]!;
      if (typeof spec === "string") values[i] = asString(raw[spec], spec);
      else if (spec[1] === "str?") values[i] = asStringOrNull(raw[spec[0]], spec[0]);
      else if (spec[1] === "num") values[i] = asNumber(raw[spec[0]], spec[0]);
      else values[i] = asString(raw[spec[0]] ?? spec[2], spec[0]);
    }
    insert.run(...values);
  });
}

function insertEvent(
  stmt: ReturnType<Database["prepare"]>,
  raw: Record<string, unknown>,
  format: "legacy" | "current",
  deferredOrigins?: string[],
): void {
  const { accepted_at, ...record } = raw;
  if (typeof accepted_at !== "string" || accepted_at.length > EVENT_LIMITS.timestampBytes || !isRfc3339(accepted_at)) {
    throw new Error("backup event accepted_at is invalid");
  }
  const event: CaptureEvent | LegacyEventRecord = parseEventRecord(record, format);
  if (format === "current" && "origin_binding_kind" in event) {
    if (event.origin_binding_kind === "capture") {
      if (event.origin_binding !== computeOriginBinding(event, accepted_at, "capture", null)) throw new EventRecordError();
    } else if (
      event.origin_binding_kind === "native" ||
      event.origin_binding !== computeOriginBinding(event, accepted_at, event.origin_binding_kind, null)
    ) {
      deferredOrigins?.push(event.event_id);
    }
  }
  stmt.run(
    event.event_id, event.connector_id, event.source_record_id, event.kind, event.occurred_at, event.observed_at,
    event.text, JSON.stringify(event.subjects), event.sensitivity_hint ?? null, event.deleted ? 1 : 0,
    JSON.stringify(event.attachments), JSON.stringify(event.metadata), event.content_hash, event.content_hash_version,
    event.text_hash, event.origin, accepted_at,
    "origin_binding_version" in event ? event.origin_binding_version : 0,
    "origin_binding_kind" in event ? event.origin_binding_kind : "",
    "origin_binding" in event ? event.origin_binding : "",
  );
}

function insertPurge(stmt: ReturnType<Database["prepare"]>, raw: Record<string, unknown>): void {
  let digest: string | null = null;
  if (raw.proof_digest !== undefined && raw.proof_digest !== null) {
    digest = asString(raw.proof_digest, "proof_digest");
    if (!isSha256(digest)) throw new Error("proof_digest: must be a sha256 hex digest");
  }
  stmt.run(
    asString(raw.receipt_id, "receipt_id"), asString(raw.event_id, "event_id"),
    asString(raw.connector_id, "connector_id"), asString(raw.reason, "reason"),
    asString(raw.purged_at, "purged_at"), digest,
  );
}

function insertPurgeProof(stmt: ReturnType<Database["prepare"]>, raw: Record<string, unknown>): void {
  const hash = asString(raw.content_hash, "content_hash");
  if (!isSha256(hash)) throw new Error("content_hash: must be a sha256 hex digest");
  const sourceRecordId = asString(raw.source_record_id, "source_record_id");
  const bytes = Buffer.byteLength(sourceRecordId, "utf8");
  if (bytes < 1 || bytes > EVENT_LIMITS.sourceRecordIdBytes) throw new Error("source_record_id: invalid length");
  const selectorKind = raw.selector_kind;
  if (selectorKind !== undefined && selectorKind !== null && (typeof selectorKind !== "string" || !VALID_SELECTOR_KINDS.has(selectorKind))) {
    throw new Error("selector_kind: must be event, connector, record, source, subject, event+connector, or omitted");
  }
  stmt.run(asString(raw.receipt_id, "receipt_id"), hash, sourceRecordId, typeof selectorKind === "string" ? selectorKind : null);
}

function restoreClaimContentHash(raw: Record<string, unknown>): string {
  if (raw.is_world_typed === 1) {
    if (raw.content_hash !== "") throw new Error("typed claim cannot carry a legacy content signature");
    return "";
  }
  if (isSha256(raw.content_hash)) return raw.content_hash;
  const producer = asString(raw.producer, "producer");
  return contentSignature({
    kind: asString(raw.kind, "kind"),
    target: asStringOrNull(raw.target, "target"),
    body: asString(raw.body, "body"),
    frontmatter: isPlainObject(raw.frontmatter) ? raw.frontmatter : {},
    subjects: Array.isArray(raw.subjects) && raw.subjects.every((item) => typeof item === "string") ? raw.subjects : [],
    producer: isProducer(producer) ? canonicalizeProducer(producer) : producer,
    confidence: asNumber(raw.confidence, "confidence"),
    claim_key: asStringOrNull(raw.claim_key, "claim_key"),
  });
}

let cachedEmptyLedgerTemplate: Uint8Array | null = null;

/** Cached canonical empty WAL ledger image to avoid repeating migrations + ext4 fsyncs on restore. */
function getEmptyLedgerTemplate(): Uint8Array {
  if (cachedEmptyLedgerTemplate !== null) return cachedEmptyLedgerTemplate;
  const mem = openLedger(":memory:");
  try {
    const bytes = new Uint8Array(mem.serialize());
    bytes[18] = 2;
    bytes[19] = 2;
    cachedEmptyLedgerTemplate = bytes;
    return bytes;
  } finally { mem.close(); }
}

function hasCompatProposalIndexes(db: Database): boolean {
  if (!tableExists(db, "proposals")) return false;
  const rows = db.query<{ name: string }, string[]>(
    `SELECT name FROM sqlite_master WHERE type='index' AND name IN (${COMPAT_PROPOSAL_INDEXES.map(() => "?").join(",")})`,
  ).all(...COMPAT_PROPOSAL_INDEXES);
  return rows.length === COMPAT_PROPOSAL_INDEXES.length;
}

/** Fast-path SQL projection for clean current backups; falls back to full syncCompatProposals on collision or older schema. */
function restoreCompatProposals(db: Database, needsFullSync: boolean): void {
  if (needsFullSync || !hasCompatProposalIndexes(db)) {
    syncCompatProposals(db);
    return;
  }
  db.exec(`
    INSERT OR IGNORE INTO proposals
      (proposal_id, kind, target, body, frontmatter, provenance, subjects,
       producer, confidence, status, created_at, body_hash, content_hash)
    SELECT
      claim_id, kind, target, body, frontmatter, provenance, subjects,
      CASE producer WHEN 'model' THEN 'llm' ELSE producer END,
      confidence,
      CASE status
        WHEN 'live' THEN 'promoted'
        WHEN 'superseded' THEN 'rejected'
        WHEN 'skipped' THEN CASE WHEN retracted_at IS NOT NULL THEN 'withdrawn' ELSE 'pending' END
        WHEN 'purged' THEN 'withdrawn'
        WHEN 'provenance_reduced' THEN 'promoted'
        WHEN 'reverted' THEN 'withdrawn'
        ELSE status
      END,
      created_at, body_hash, content_hash
    FROM claims WHERE is_world_typed=0;
  `);
}

function insertClaimRow(stmt: ReturnType<Database["prepare"]>, raw: Record<string, unknown>): void {
  stmt.run(
    asString(raw.claim_id, "claim_id"), asString(raw.kind, "kind"), asStringOrNull(raw.target, "target"),
    asString(raw.body, "body"), JSON.stringify(raw.frontmatter ?? {}), JSON.stringify(raw.provenance ?? []),
    JSON.stringify(raw.subjects ?? []), asString(raw.producer, "producer"), asNumber(raw.confidence, "confidence"),
    asString(raw.status, "status"), asString(raw.created_at, "created_at"), asString(raw.body_hash, "body_hash"),
    asStringOrNull(raw.subject, "subject"), asStringOrNull(raw.predicate, "predicate"), asStringOrNull(raw.object, "object"),
    asString(raw.polarity ?? "positive", "polarity"), asStringOrNull(raw.claim_key, "claim_key"),
    asString(raw.authority ?? "connector_evidence", "authority"), asStringOrNull(raw.sensitivity, "sensitivity"),
    asString(raw.taint ?? "quoted", "taint"), asStringOrNull(raw.model_ref, "model_ref"),
    asString(raw.valid_from ?? "", "valid_from"), asStringOrNull(raw.valid_to, "valid_to"),
    asString(raw.asserted_at ?? "", "asserted_at"), asStringOrNull(raw.retracted_at, "retracted_at"),
    asStringOrNull(raw.superseded_by, "superseded_by"), asStringOrNull(raw.receipt_id, "receipt_id"),
    asNumber(raw.corroboration ?? 1, "corroboration"), asStringOrNull(raw.last_confirmed_at, "last_confirmed_at"),
    restoreClaimContentHash(raw), asNumber(raw.is_world_typed ?? 0, "is_world_typed"),
  );
}

function identityText(value: unknown, maxBytes: number, field: string): string {
  if (typeof value !== "string" || value.length > maxBytes || Buffer.byteLength(value, "utf8") > maxBytes) {
    throw new Error(`legacy identity ${field} is malformed or oversized`);
  }
  if (Buffer.from(value, "utf8").toString("utf8") !== value) {
    throw new Error(`legacy identity ${field} encoding is malformed`);
  }
  return value;
}

function insertIdentityLink(stmt: ReturnType<Database["prepare"]>, raw: Record<string, unknown>, schema: BackupSchema): void {
  let evidence: string;
  if (schema === BACKUP_SCHEMA) {
    if (typeof raw.evidence !== "object" || raw.evidence === null || Array.isArray(raw.evidence)) {
      throw new Error("legacy identity evidence is invalid");
    }
    const tagged = raw.evidence as Record<string, unknown>;
    assertExactKeys(tagged, ["encoding", "raw"], "legacy identity evidence is invalid");
    if (tagged.encoding !== "kizuki.identity-evidence/raw-v1") throw new Error("legacy identity evidence is invalid");
    evidence = identityText(tagged.raw, LEGACY_IDENTITY_EVIDENCE_MAX_BYTES, "evidence");
  } else {
    evidence = identityText(JSON.stringify(raw.evidence ?? []), LEGACY_IDENTITY_EVIDENCE_MAX_BYTES, "evidence");
  }
  stmt.run(
    identityText(raw.subject_a, LEGACY_IDENTITY_ENDPOINT_MAX_BYTES, "subject_a"),
    identityText(raw.subject_b, LEGACY_IDENTITY_ENDPOINT_MAX_BYTES, "subject_b"),
    asNumber(raw.score, "score"),
    evidence,
    identityText(raw.status, 32, "status"),
    identityText(raw.decided_by, 1024, "decided_by"),
    raw.receipt_id === null || raw.receipt_id === undefined ? null : identityText(raw.receipt_id, 256, "receipt_id"),
    identityText(raw.at, 64, "at"),
  );
}

function insertConnectionRow(stmt: ReturnType<Database["prepare"]>, raw: Record<string, unknown>): void {
  const refs = raw.secret_refs;
  if (!Array.isArray(refs) || !refs.every((item) => typeof item === "string")) {
    throw new Error("connection secret_refs must be a string array");
  }
  if (refs.some((ref) => !ref.startsWith("file:") && !ref.startsWith("env:"))) {
    throw new Error("connection secret_refs must be secret references");
  }
  const consent = raw.consent_required;
  if (consent !== undefined && consent !== 0 && consent !== 1) throw new Error("invalid consent requirement");
  stmt.run(
    asString(raw.connector_id, "connector_id"), asString(raw.source_key, "source_key"),
    NULL_CONNECTION_CONFIG, "[]", asString(raw.connected_at, "connected_at"),
    asStringOrNull(raw.disconnected_at, "disconnected_at") ?? new Date().toISOString(),
    asString(raw.implementation_version ?? "", "implementation_version"), consent ?? 0,
  );
}

/** Retained historical undo bases remain exact; source erasure cannot be restored as retained history. */
function assertTypedCanonReceipts(db: Database, vaultPath: string, limits: CanonLimits = loadCanonLimits(vaultPath)): void {
  if (!hasRow(db, "SELECT 1 FROM canon_receipts WHERE record_codec='kizuki.canon-receipt/v2' LIMIT 1")) return;
  if (hasRow(db, "SELECT 1 FROM canon_receipts WHERE receipt_state='erased' LIMIT 1") && findMismatchedEventPurgeProof(db, PAGE) !== null) {
    throw new Error("backup erased canon receipt has invalid purge proof");
  }
  const topology = db.query<{ total: number; reached: number }, []>(`
    WITH RECURSIVE history(receipt_id, depth) AS (
      SELECT receipt_id, 1 FROM canon_receipts
        WHERE record_codec='kizuki.canon-receipt/v2' AND prior_receipt_id IS NULL
      UNION ALL
      SELECT child.receipt_id, parent.depth+1 FROM canon_receipts child
        JOIN history parent ON child.prior_receipt_id=parent.receipt_id
        WHERE child.record_codec='kizuki.canon-receipt/v2' AND parent.depth<4096
    )
    SELECT (SELECT count(*) FROM canon_receipts WHERE record_codec='kizuki.canon-receipt/v2') AS total,
           (SELECT count(*) FROM history) AS reached
  `).get()!;
  if (topology.total !== topology.reached) throw new Error("backup typed canon receipt lineage invalid");
  const files = openCanonFiles(vaultPath);
  const pages = new Set<string>();
  try {
    for (const row of db.query<CanonReceiptRow, []>("SELECT * FROM canon_receipts WHERE record_codec='kizuki.canon-receipt/v2'").iterate()) {
      const receipt = rowToReceiptRecord(row);
      if (isErasedReceipt(receipt)) {
        if (!hasRow(db, `SELECT 1 FROM event_purges e JOIN purge_batch_receipts m USING(receipt_id)
            JOIN purge_batches b USING(batch_id) WHERE e.receipt_id=? AND e.proof_digest IS NOT NULL AND b.state='ready'`, receipt.purge_receipt_id)) {
          throw new Error("backup erased canon receipt has no completed purge");
        }
        continue;
      }
      if (!isWorldCanonReceipt(receipt)) throw new Error("backup typed canon receipt is invalid");
      assertWorldReceiptBasis(db, receipt, { proof: "receipt_custody" });
      const before = receipt.archive_path === null ? null : files.read(receipt.archive_path);
      try { assertWorldCanonPage(db, receipt, before?.bytes ?? null, "before", "receipt_custody"); }
      finally { before?.close(); }
      pages.add(receipt.page_path);
      if (pages.size > limits.walk_files) {
        throw new Error("backup typed canon page inventory exceeds its bound; raise max_scan_files under [canon] in .kizuki/serve.toml");
      }
    }
    for (const path of pages) {
      const current = worldReceiptChain(db, path).at(-1);
      if (current === undefined) throw new Error("backup typed canon page has no causal receipt");
      const snapshot = files.read(path);
      try {
        const bytes = snapshot?.bytes ?? null;
        if (isErasedReceipt(current)) {
          if (bytes !== null) throw new Error("backup erased canon head retains a live page");
        } else {
          assertWorldCanonPage(db, current, bytes, "after", "receipt_custody");
        }
      } finally { snapshot?.close(); }
    }
  } finally { files.close(); }
}

const MACHINE_BYTE_INTENT_KEYS = ["receipt_id", "before_hash", "after_hash"] as const;

function insertMachineByteIntent(db: Database, stmt: ReturnType<Database["prepare"]>, raw: Record<string, unknown>): void {
  assertExactKeys(raw, MACHINE_BYTE_INTENT_KEYS, "invalid machine-byte intent backup row");
  const { receipt_id: receiptId, before_hash: beforeHash, after_hash: afterHash } = raw;
  if (!isUlid(receiptId) || (beforeHash !== null && !isSha256(beforeHash)) || !isSha256(afterHash)) {
    throw new Error("invalid machine-byte intent backup row");
  }
  if (hasRow(db, "SELECT 1 FROM canon_receipts WHERE receipt_id = ?", receiptId)) {
    throw new Error("machine-byte intent conflicts with receipt");
  }
  stmt.run(receiptId, beforeHash, afterHash);
}

function validateRestoredEventOrigins(db: Database): void {
  for (const row of db.query<EventRow, []>(`SELECT ${EVENT_COLUMNS} FROM events ORDER BY event_id`).iterate()) {
    eventFromRow(row, db);
  }
}

function validateDeferredAndNativeEventOrigins(db: Database, deferredIds: readonly string[]): void {
  const checked = new Set<string>();
  const selectEvent = db.prepare<EventRow, [string]>(`SELECT ${EVENT_COLUMNS} FROM events WHERE event_id=?`);
  const checkId = (eventId: string): void => {
    if (checked.has(eventId)) return;
    checked.add(eventId);
    const row = selectEvent.get(eventId);
    if (row !== null) eventFromRow(row, db);
  };
  for (const eventId of deferredIds) checkId(eventId);
  if (tableExists(db, "native_owner_evidence")) {
    for (const row of db.query<{ event_id: string }, []>("SELECT event_id FROM native_owner_evidence").iterate()) {
      checkId(row.event_id);
    }
  }
}

function insertCheckpointRow(db: Database, stmt: ReturnType<Database["prepare"]>, raw: Record<string, unknown>): void {
  const connectorId = asString(raw.connector_id, "connector_id");
  const sourceKey = asString(raw.source_key, "source_key");
  const cursor = asStringOrNull(raw.cursor, "cursor");
  if (connectorId === "kizuki.producer.model" && (sourceKey === "extract" || sourceKey === "extract-deferred-scan")) {
    if (cursor !== null) writeRailCursor(db, connectorId, sourceKey, cursor);
    return;
  }
  const complete = raw.backfill_complete;
  if (complete !== undefined && complete !== 0 && complete !== 1) throw new Error("backfill_complete must be 0 or 1");
  stmt.run(
    connectorId, sourceKey, cursor, asString(raw.mode, "mode"),
    asString(raw.updated_at, "updated_at"), asString(raw.last_run_at, "last_run_at"),
    JSON.stringify(raw.last_result ?? {}), complete === 1 ? 1 : 0,
    asStringOrNull(raw.backfill_cursor, "backfill_cursor"), asStringOrNull(raw.sync_cursor, "sync_cursor"),
  );
}

const DEFERRED_INPUT_KEYS = ["event_id", "source_key", "checked_revision", "checked_binding_digest"] as const;

function insertDeferredInput(db: Database, stmt: ReturnType<Database["prepare"]>, raw: Record<string, unknown>): void {
  assertExactKeys(raw, DEFERRED_INPUT_KEYS, "invalid deferred extraction backup row");
  const eventId = asString(raw.event_id, "event_id");
  const sourceKey = asStringOrNull(raw.source_key, "source_key");
  const revision = asNumber(raw.checked_revision, "checked_revision");
  const digest = asString(raw.checked_binding_digest, "checked_binding_digest");
  if (!isUlid(eventId) || (sourceKey !== null && !isUlid(sourceKey)) || !Number.isSafeInteger(revision) || revision < 0 || !isSha256(digest)) {
    throw new Error("invalid deferred extraction backup value");
  }
  const binding = db.query<{ source_key: string }, [string]>("SELECT source_key FROM source_event_bindings WHERE event_id=?").get(eventId)?.source_key ?? null;
  if (binding !== sourceKey || !hasRow(db, "SELECT 1 FROM events WHERE event_id=?", eventId)) {
    throw new Error("deferred extraction backup source binding mismatch");
  }
  stmt.run(eventId, sourceKey, revision, digest);
}

const EXTRACT_BATCH_KEYS = [
  "previous_cursor", "cursor", "drafts", "model_ref", "created_at", "input_ids",
  "integrity", "outcome", "batch_mode", "model_inputs", "deferred_inputs",
] as const;

function boundedStoredString(value: unknown, field: string, maxBytes: number, nullable = false): string | null {
  if (value === null && nullable) return null;
  if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > maxBytes) {
    throw new Error(`invalid durable extraction backup ${field}`);
  }
  return value;
}

function extractBatchValues(raw: Record<string, unknown>): readonly [
  string, string, string, string | null, string, string | null, string | null,
  string, string, string | null, string | null,
] {
  assertExactKeys(raw, EXTRACT_BATCH_KEYS, "invalid durable extraction backup row");
  const previous = boundedStoredString(raw.previous_cursor, "previous_cursor", 256)!;
  const cursor = boundedStoredString(raw.cursor, "cursor", 256)!;
  const drafts = boundedStoredString(raw.drafts, "drafts", 1_600_000)!;
  const modelRef = boundedStoredString(raw.model_ref, "model_ref", 2_048, true);
  const createdAt = boundedStoredString(raw.created_at, "created_at", 64)!;
  const inputIds = boundedStoredString(raw.input_ids, "input_ids", 4_096, true);
  const digest = boundedStoredString(raw.integrity, "integrity", 74, true);
  const outcome = boundedStoredString(raw.outcome, "outcome", 16)!;
  const mode = boundedStoredString(raw.batch_mode, "batch_mode", 16)!;
  const modelInputs = boundedStoredString(raw.model_inputs, "model_inputs", 8_192, true);
  const deferredInputs = boundedStoredString(raw.deferred_inputs, "deferred_inputs", 8_192, true);
  extractBatchFilingVersion(digest);
  if (!isRfc3339(createdAt) || !["ok", "purged"].includes(outcome) || !["frontier", "deferred"].includes(mode)) {
    throw new Error("invalid durable extraction backup value");
  }
  return [previous, cursor, drafts, modelRef, createdAt, inputIds, digest, outcome, mode, modelInputs, deferredInputs];
}

const OVERSIZED_KEYS_BASE = ["event_id", "status", "chars", "done_utf16", "pending_end_utf16", "updated_at"] as const;
const OVERSIZED_KEYS_REPLAY = [...OVERSIZED_KEYS_BASE, "replay_operation_id"] as const;

function insertOversizedRecord(db: Database, stmt: ReturnType<Database["prepare"]>, raw: Record<string, unknown>, replayRequired: boolean): void {
  assertExactKeys(raw, replayRequired ? OVERSIZED_KEYS_REPLAY : OVERSIZED_KEYS_BASE, "invalid oversized extraction backup row");
  const eventId = asString(raw.event_id, "event_id");
  const status = asString(raw.status, "status");
  const chars = asNumber(raw.chars, "chars");
  const done = asNumber(raw.done_utf16, "done_utf16");
  const pending = raw.pending_end_utf16 === null ? null : asNumber(raw.pending_end_utf16, "pending_end_utf16");
  const updatedAt = asString(raw.updated_at, "updated_at");
  const text = db.query<{ text: string }, [string]>("SELECT text FROM events WHERE event_id=?").get(eventId)?.text;
  if (
    !isUlid(eventId) || text === undefined || text.length !== chars || !isRfc3339(updatedAt) ||
    (status !== "segmenting" && status !== "skipped") || !Number.isSafeInteger(done) || done < 0 || done >= chars ||
    (pending !== null && (status !== "segmenting" || !Number.isSafeInteger(pending) || pending <= done || pending > chars)) ||
    !isUtf16TextBoundary(text, done) || (pending !== null && !isUtf16TextBoundary(text, pending))
  ) {
    throw new Error("invalid oversized extraction backup value");
  }
  const replayId = replayRequired ? raw.replay_operation_id : null;
  if (replayId !== null) {
    if (typeof replayId !== "string" || status !== "segmenting") throw new Error("invalid oversized replay linkage");
    validateRestoredReplayLink(db, eventId, replayId, done, chars, pending);
  }
  stmt.run(eventId, status, chars, done, pending, updatedAt, replayId);
}

export function verifyBackup(backupDir: string, options: Pick<ExportOptions, "portableLocal"> = {}): ExportManifest {
  const adapter = capturePortableAdapter(options.portableLocal);
  const root = resolve(backupDir);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`backup directory is missing: ${backupDir}`);
  const manifest = readManifest(root);
  verifyFiles(root, manifest);
  if (manifest.complete !== true) throw new Error("backup manifest is not complete");
  if (existsSync(join(root, INCOMPLETE))) throw new Error("backup is marked incomplete");
  readPortableBackup(root, manifest, adapter)?.close();
  return manifest;
}

/** Import authority/bookkeeping world tables in registry order; refuse unregistered world streams. */
function restoreWorldTables(db: Database, backup: string, manifest: ExportManifest): void {
  const tables = exportedWorldTables(manifest.schema_versions.ledger);
  const named = new Set(exportedWorldTables(LEDGER_SCHEMA_VERSION).map((table) => worldStream(table.name)));
  for (const key of Object.keys(manifest.files)) {
    if (key.startsWith("world/") && !named.has(key)) throw new Error(`backup carries ${key}, which no registered world table accepts`);
  }
  createWorldTables(db, LEDGER_SCHEMA_VERSION);
  prepareClaimHistoryImport(db, manifest.schema_versions.ledger);
  for (const { name, columns } of tables) {
    const insert = prepareInsert(db, name, columns);
    const values = new Array<string | number | null>(columns.length);
    forEachBackupRow(backup, manifest, worldStream(name), true, (row) => {
      assertExactKeys(row, columns, "world backup row has unexpected fields");
      for (let i = 0; i < columns.length; i += 1) {
        const value = row[columns[i]!];
        if (value !== null && typeof value !== "string" && typeof value !== "number") throw new Error("world backup value invalid");
        values[i] = value;
      }
      insert.run(...values);
    });
  }
  resetWorldTables(db, LEDGER_SCHEMA_VERSION);
}

const SIMPLE_CLAIM_IMPORTS: readonly (readonly [path: string, table: string, specs: readonly ColumnSpec[]])[] = [
  ["claims/supersessions.jsonl", "claim_supersessions", ["winner", "loser", "rule", ["prior_valid_to", "str?"], "receipt_id", "at"]],
  ["claims/bindings.jsonl", "claim_bindings", ["claim_key", "page_id", "bound_at"]],
  [CLAIM_V2_SEMANTICS_BACKUP, "claim_v2_semantics", [
    "claim_id", "semantic_key", "schema", "discriminator",
    ["subject_kind", "str?"], ["subject_id", "str?"], ["predicate", "str?"], ["object_kind", "str?"],
    ["polarity", "str?"], ["temporal_basis", "str?"], ["valid_from", "str?"], ["valid_to", "str?"], "payload",
  ]],
  [CLAIM_V2_SUPPORT_BACKUP, "claim_v2_support", [
    "support_key", "claim_id", "anchors", "source_key", ["grant_revision", "num"], "admission", "admitted_at", ["support_origin", "str", "source"],
  ]],
  [CLAIM_V2_SUPPORT_EVENTS_BACKUP, "claim_v2_support_events", ["support_key", "event_id", "event_content_hash"]],
];

export function restoreVault(backupDir: string, targetDir: string, options: RestoreOptions = {}): RestoreReport {
  const adapter = capturePortableAdapter(options.portableLocal);
  const { rebuildDerived: rebuildHost } = options;
  if (rebuildHost !== undefined && typeof rebuildHost !== "function") throw new TypeError("restore rebuild listener must be a function");
  throwIfAborted(options.signal);
  const source = resolve(backupDir);
  const destination = resolve(targetDir);
  assertSeparated(source, destination);
  const manifest = verifyBackup(source, adapter === undefined ? {} : { portableLocal: adapter });
  const supported = supportedSchemaVersions();
  if (manifest.schema_versions.serve > supported.serve) {
    throw new Error(`backup serve schema ${manifest.schema_versions.serve} is newer than ${supported.serve}`);
  }
  const eventFormat = manifest.schema === LEGACY_BACKUP_SCHEMA ? "legacy" : "current";

  let portable: ReturnType<typeof readPortableBackup>;
  let stage: StagingHandle | undefined;
  let restoredState: ReturnType<typeof restorePortableLocal>;
  try {
    portable = readPortableBackup(source, manifest, adapter);
    stage = openStaging(destination);
    const { path: staging, staged, parent: parentDirectory, syncBatch, incompletePath } = stage;
    const assertOwnership = (): void => {
      portable?.check();
      restoredState?.check();
      staged.assertCurrent();
      parentDirectory.assertCurrent();
    };
    options.onProgress?.("staging");

    const copyBuf = Buffer.alloc(CHUNK);
    for (const key of Object.keys(manifest.files).sort(compareCodeUnits)) {
      if (!key.startsWith("vault/")) continue;
      throwIfAborted(options.signal);
      options.onProgress?.("vault");
      const parts = splitBackupPath(key);
      if (parts[0] !== "vault") continue;
      const entry = manifest.files[key];
      if (entry === undefined) throw new Error(`backup manifest is missing ${key}`);
      copyHashed(pathUnder(source, parts), pathUnder(staging, parts.slice(1)), { sha256: entry.sha256, size: entry.size }, syncBatch, copyBuf);
    }
    for (const rel of RESTORE_STAGE_DIRS) mkdirPrivate(join(staging, rel), syncBatch);
    const rootGitIgnore = join(staging, ".gitignore");
    if (!existsSync(rootGitIgnore)) writePrivateFile(rootGitIgnore, Buffer.from("/.kizuki/\n"), syncBatch);
    const controlGitIgnore = join(staging, CONTROL_DIR, ".gitignore");
    if (!existsSync(controlGitIgnore)) writePrivateFile(controlGitIgnore, Buffer.from("*\n!.gitignore\n"), syncBatch);
    initVault(staging);

    const limitEntry = manifest.files[CANON_LIMITS_BACKUP];
    if (limitEntry !== undefined) {
      if (limitEntry.size > 1024 || limitEntry.count !== 1) throw new Error("backup canon limits exceed their bound");
      const limitBytes = readFileSyncNoFollow(join(source, CANON_LIMITS_BACKUP), limitEntry.size);
      let limitValue: unknown;
      try { limitValue = JSON.parse(limitBytes.toString("utf8")); }
      catch { throw new Error("backup canon limits are invalid"); }
      const limits = validateCanonLimits(limitValue);
      writePrivateFile(
        join(staging, CONTROL_DIR, "serve.toml"),
        Buffer.from(`[canon]\nmax_live_pages = ${limits.live_pages}\nmax_scan_files = ${limits.walk_files}\nmax_scan_bytes = ${limits.walk_bytes}\n`),
        syncBatch,
      );
    }
    if (manifest.vault_id !== null && !existsSync(vaultIdPath(staging))) {
      writePrivateFile(vaultIdPath(staging), Buffer.from(`${manifest.vault_id}\n`), syncBatch);
    }
    ensureVaultId(staging);

    const dbPath = join(staging, CONTROL_DIR, "kizuki.db");
    writePrivateFile(dbPath, getEmptyLedgerTemplate(), syncBatch);
    const db = openLedger(dbPath);
    try {
      db.exec("PRAGMA synchronous = OFF; PRAGMA wal_autocheckpoint = 0; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16384;");
      db.query("UPDATE world_view_partitions SET reserved_at = ? WHERE partition_id = 0").run(new Date().toISOString());
      options.onProgress?.("ledger");
      const deferredOrigins: string[] = [];
      const ledgerVersion = manifest.schema_versions.ledger;

      db.transaction(() => {
        beginClaimHistoryRestore(db);
        beginForecastRestore(db);
        if (eventFormat === "legacy") db.exec(DROP_EVENT_IDENTITY_TRIGGERS_SQL);
        const deferBulkEventStructures = eventFormat === "current" && manifest.snapshot.event_count >= 64;
        const deferredEventIndexes = deferBulkEventStructures
          ? db.query<{ name: string; sql: string }, []>("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='events' AND sql IS NOT NULL").all()
          : [];
        if (deferBulkEventStructures) {
          db.exec(DROP_EVENT_IDENTITY_TRIGGERS_SQL);
          for (const idx of deferredEventIndexes) db.exec(`DROP INDEX "${idx.name}"`);
        }
        const eventInsert = prepareInsert(db, "events", EVENT_COLUMN_NAMES);
        forEachBackupRow(source, manifest, "ledger/events.jsonl", true, (row) => {
          throwIfAborted(options.signal);
          insertEvent(eventInsert, row, eventFormat, deferredOrigins);
        });
        if (deferBulkEventStructures) {
          for (const idx of deferredEventIndexes) db.exec(idx.sql);
          installEventIdentityGuards(db);
        }

        const purgeInsert = prepareInsert(db, "event_purges", ["receipt_id", "event_id", "connector_id", "reason", "purged_at", "proof_digest"]);
        forEachBackupRow(source, manifest, "ledger/event_purges.jsonl", true, (row) => insertPurge(purgeInsert, row));
        const purgeProofInsert = prepareInsert(db, "event_purge_proofs", ["receipt_id", "content_hash", "source_record_id", "selector_kind"]);
        forEachBackupRow(source, manifest, "ledger/event_purge_proofs.jsonl", false, (row) => insertPurgeProof(purgeProofInsert, row));
        bindStoredEventPurgeProofs(db);
        if (findMismatchedEventPurgeProof(db, PAGE) !== null) throw new Error("event purge proof does not match receipt proof_digest");

        const claimInsert = prepareInsert(db, "claims", CLAIM_COLUMN_NAMES);
        let needsFullCompatSync = manifest.schema !== BACKUP_SCHEMA || ledgerVersion < LEDGER_SCHEMA_VERSION;
        const activeClaimSignatures = new Set<string>();
        forEachBackupRow(source, manifest, "claims/claims.jsonl", false, (row) => {
          insertClaimRow(claimInsert, row);
          if (!needsFullCompatSync && (row.is_world_typed ?? 0) === 0) {
            const hash = row.content_hash;
            if (!isSha256(hash)) {
              needsFullCompatSync = true;
            } else {
              const isPending = row.status === "skipped" && (row.retracted_at === null || row.retracted_at === undefined);
              const isLive = row.status === "live" && row.kind !== "purge_review";
              if (isPending || isLive) {
                if (activeClaimSignatures.has(hash)) needsFullCompatSync = true;
                else activeClaimSignatures.add(hash);
              }
            }
          }
        });
        restoreCompatProposals(db, needsFullCompatSync);

        for (const [path, table, specs] of SIMPLE_CLAIM_IMPORTS) importSimpleTable(db, source, manifest, path, table, specs);
        restoreWorldTables(db, source, manifest);

        const identityInsert = prepareInsert(db, "identity_links", ["subject_a", "subject_b", "score", "evidence", "status", "decided_by", "receipt_id", "at"]);
        forEachBackupRow(source, manifest, IDENTITY_BACKUP, manifest.schema === BACKUP_SCHEMA, (row) => insertIdentityLink(identityInsert, row, manifest.schema), "backup legacy identity count mismatch");
        scanLegacyIdentityRows(db);

        restoreCanonReceipts(db, streamRows(source, manifest, "canon/receipts.jsonl", true), manifest.schema_versions);
        restoreSourceSurvivorLineage(db, source, manifest);

        const connectionInsert = prepareInsert(db, "connections", ["connector_id", "source_key", "config", "secret_refs", "connected_at", "disconnected_at", "implementation_version", "consent_required"]);
        if (portable !== undefined) {
          for (const row of portable.connections) insertConnectionRow(connectionInsert, row);
        } else {
          forEachBackupRow(source, manifest, "connections.jsonl", true, (row) => insertConnectionRow(connectionInsert, row));
        }

        const checkpointInsert = db.prepare(
          "INSERT INTO checkpoints (connector_id, source_key, cursor, mode, updated_at, last_run_at, last_result, backfill_complete, backfill_cursor, sync_cursor) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        );
        forEachBackupRow(source, manifest, "checkpoints.jsonl", true, (row) => insertCheckpointRow(db, checkpointInsert, row));

        const railsRequired = manifest.schema !== LEGACY_BACKUP_SCHEMA && ledgerVersion >= 17;
        forEachBackupRow(source, manifest, RAIL_CURSORS_BACKUP, railsRequired, (row) => {
          writeRailCursor(db, asString(row.rail, "rail"), asString(row.source_key, "source_key"), asString(row.cursor, "cursor"));
        }, "backup extract rail cursor count mismatch");
        applyCanonClaimRetries(db);

        importSimpleTable(db, source, manifest, "ledger/connector_sensitivity.jsonl", "connector_sensitivity", [
          "connector_id", "source_key", "default_sensitivity", "floor", "set_by", "at",
        ]);
        restoreSourcePolicy(db, source, manifest, portable?.grants);
        for (const spec of SOURCE_BACKFILL_BACKUPS) {
          forEachBackupRow(source, manifest, spec.path, ledgerVersion >= SOURCE_BACKFILL_SCHEMA_VERSION, (row) => restoreSourceBackfillRow(db, spec, row), "backup source backfill count mismatch");
        }
        rebuildEventClasses(db);
        restorePurgeHistory(db, source, manifest);

        const intentInsert = prepareInsert(db, "canon_machine_byte_intents", MACHINE_BYTE_INTENT_KEYS);
        forEachBackupRow(source, manifest, MACHINE_BYTE_INTENTS_BACKUP, eventFormat === "current", (row) => insertMachineByteIntent(db, intentInsert, row), eventFormat === "current" ? "backup machine-byte intent count mismatch" : undefined);
        assertMachineBodyBindings(db);

        const deferredRequired = manifest.schema_versions.serve >= 8;
        const deferredInsert = prepareInsert(db, "extract_deferred_inputs", DEFERRED_INPUT_KEYS);
        forEachBackupRow(source, manifest, DEFERRED_INPUTS_BACKUP, deferredRequired, (row) => insertDeferredInput(db, deferredInsert, row), deferredRequired ? "backup deferred extraction count mismatch" : undefined);

        const batchInsert = prepareInsert(db, "extract_batches", EXTRACT_BATCH_KEYS);
        forEachBackupRow(source, manifest, EXTRACT_BATCH_BACKUP, deferredRequired, (row) => batchInsert.run(...extractBatchValues(row)), deferredRequired ? "backup durable extraction count mismatch" : undefined);

        for (const spec of EXTRACT_REPLAY_BACKUPS) {
          forEachBackupRow(source, manifest, spec.path, spec.table !== "run_receipts" && ledgerVersion >= EXTRACT_REPLAY_SCHEMA_VERSION, (row) => restoreExtractReplayRow(db, spec, row), "backup extraction replay count mismatch");
        }

        const oversizedRequired = manifest.schema_versions.serve >= 9;
        const oversizedInsert = prepareInsert(db, "extract_oversized_records", OVERSIZED_KEYS_REPLAY);
        forEachBackupRow(source, manifest, OVERSIZED_RECORDS_BACKUP, oversizedRequired, (row) => insertOversizedRecord(db, oversizedInsert, row, ledgerVersion >= EXTRACT_REPLAY_SCHEMA_VERSION), oversizedRequired ? "backup oversized extraction count mismatch" : undefined);

        if (eventFormat === "legacy") {
          bindLegacyEventOrigins(db);
          installEventIdentityGuards(db);
          validateRestoredEventOrigins(db);
        } else {
          validateDeferredAndNativeEventOrigins(db, deferredOrigins);
        }
        if (ledgerVersion < OBSERVATION_HISTORY_ERASURE_MIGRATION_VERSION) removeObservationsWithoutHistory(db);
        if (ledgerVersion >= 32) {
          db.exec(`DELETE FROM world_authorization_namespaces WHERE principal_id<>'owner' AND NOT EXISTS(
            SELECT 1 FROM agents a JOIN agent_grants g USING(agent_id) WHERE a.agent_id=principal_id AND a.revoked_at IS NULL AND a.quarantined_at IS NULL)`);
          assertWorldState(db);
        }
        assertTypedCanonReceipts(db, staging);
        validateDurableExtractStorage(db);
        validateExtractReplayLineage(db);
        validateSourceBackfillBackup(db);
        finishClaimHistoryRestore(db, ledgerVersion);
        validateForecastJournal(db);
      }).immediate();

      const events = countRows(db, "events");
      if (events !== manifest.snapshot.event_count) throw new Error("restored event count does not match the snapshot");
      restoredState = restorePortableLocal(db, staging, portable?.records ?? [], adapter);
      rebuildDerived(db, staging);
      rebuildPageIndex({ db, vault_path: staging });
      rebuildReceiptJournal(db, staging);
      const rebuildResult: unknown = rebuildHost?.(db, staging);
      if (rebuildResult instanceof Promise) throw new Error("restore rebuild must be synchronous");
      if (db.inTransaction) throw new Error("restore rebuild left a transaction open");
      assertOwnership();
      hardenLedgerFile(dbPath);
      const doctor = doctorVault(staging);
      const report: RestoreReport = {
        connection_state: restoredState?.count ?? 0,
        vault_id: readVaultId(staging),
        events,
        claims: countRows(db, "claims"),
        receipts: countRows(db, "canon_receipts"),
        vault_files: Object.keys(manifest.files).filter((key) => key.startsWith("vault/")).length,
        doctor: doctor.counts,
        recovery_warnings: [
          ...(!hasPurgeHistory(manifest) || hasUnassignedPurgeReceipts(db) ? [PURGE_HISTORY_RECOVERY_WARNING] : []),
          ...(!hasSourceSurvivorLineage(manifest) ? [LINEAGE_UNAVAILABLE_WARNING] : []),
          ...(manifest.schema_versions.serve < 8 ? ["backup predates durable extraction recovery; an interrupted model decision was not preserved"] : []),
          ...(hasRow(db, "SELECT 1 FROM connections WHERE disconnected_at IS NOT NULL LIMIT 1") ? [CONNECTION_RECOVERY_WARNING] : []),
        ],
      };
      db.exec("PRAGMA synchronous = FULL; PRAGMA wal_autocheckpoint = 1000;");
      const ckpt = db.query<{ busy: number; log: number; checkpointed: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get();
      db.close();
      if (ckpt !== null && ckpt.busy === 0 && ckpt.checkpointed > 0) syncBatch.untrackFile(dbPath);
      syncBatch.untrackFile(incompletePath);
      syncBatch.flush();
      unlinkSync(incompletePath);
      fsyncDirectory(staging);
      assertOwnership();
      verifyFiles(source, manifest);
      prepareDestination(destination);
      stage.publish();
      return report;
    } catch (error) {
      db.close();
      throw error;
    }
  } catch (error) {
    stage?.cleanupOnError(error);
    throw error;
  } finally {
    try { restoredState?.close(); } finally { try { portable?.close(); } finally { stage?.close(); } }
  }
}

function* sourcePolicyRows(db: Database, table: SourceBackupTable): Generator<Record<string, unknown>> {
  if (table === "source_store_inventory") { yield* boundedSourceInventoryRows(db); return; }
  yield* db.query<Record<string, unknown>, []>(`SELECT * FROM ${table} ORDER BY ${SOURCE_COLUMNS[table][0]}`).iterate();
}

function reconcileIdentityErasureReport(value: unknown, schema: BackupSchema): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || value.length > MAX_ERASURE_REPORT_BYTES || Buffer.byteLength(value, "utf8") > MAX_ERASURE_REPORT_BYTES) {
    throw new Error(LEGACY_IDENTITY_ERASURE_RECONCILIATION_REQUIRED);
  }
  let report: Record<string, unknown>;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
    report = parsed as Record<string, unknown>;
  } catch {
    throw new Error(LEGACY_IDENTITY_ERASURE_RECONCILIATION_REQUIRED);
  }
  if (!Object.hasOwn(report, "affected_identity_hashes")) {
    if (schema === BACKUP_SCHEMA) throw new Error(LEGACY_IDENTITY_ERASURE_RECONCILIATION_REQUIRED);
    report.affected_identity_hashes = [];
    const normalized = JSON.stringify(report);
    if (Buffer.byteLength(normalized, "utf8") > MAX_ERASURE_REPORT_BYTES) throw new Error(LEGACY_IDENTITY_ERASURE_RECONCILIATION_REQUIRED);
    return normalized;
  }
  if (!Array.isArray(report.affected_identity_hashes) || report.affected_identity_hashes.length !== 0) {
    throw new Error(LEGACY_IDENTITY_ERASURE_RECONCILIATION_REQUIRED);
  }
  return value;
}

function* boundedSourceInventoryRows(db: Database): Generator<Record<string, unknown>> {
  const invalid = `erasure_report IS NOT NULL AND (typeof(erasure_report)!='text' OR length(CAST(erasure_report AS BLOB))>${MAX_ERASURE_REPORT_BYTES})`;
  type InvRow = { source_key: string; checked: number; payload_complete: number; report_bytes: Uint8Array | null; invalid_report: number };
  for (const row of db.query<InvRow, []>(
    `SELECT source_key,checked,payload_complete,(${invalid}) AS invalid_report,
      CASE WHEN (${invalid}) THEN NULL ELSE CAST(erasure_report AS BLOB) END AS report_bytes
      FROM source_store_inventory ORDER BY source_key`,
  ).iterate()) {
    if (row.invalid_report !== 0) throw new Error(LEGACY_IDENTITY_ERASURE_RECONCILIATION_REQUIRED);
    let report: string | null;
    try { report = row.report_bytes === null ? null : FATAL_UTF8.decode(row.report_bytes); }
    catch { throw new Error(LEGACY_IDENTITY_ERASURE_RECONCILIATION_REQUIRED); }
    yield {
      source_key: row.source_key,
      checked: row.checked,
      payload_complete: row.payload_complete,
      erasure_report: reconcileIdentityErasureReport(report, BACKUP_SCHEMA),
    };
  }
}

function assertSourceInventoryIdentityErasure(db: Database): void {
  for (const _row of boundedSourceInventoryRows(db)) { /* validate every bounded row */ }
}

function hasPurgeHistory(manifest: ExportManifest): boolean {
  const entries = PURGE_HISTORY_TABLES.map((table) => manifest.files[`ledger/${table}.jsonl`]);
  const present = entries.filter((entry) => entry !== undefined).length;
  if (present === 0) return false;
  if (
    present !== entries.length || manifest.schema !== BACKUP_SCHEMA ||
    manifest.schema_versions.ledger < 19 || manifest.schema_versions.ledger > LEDGER_SCHEMA_VERSION ||
    entries.some((entry) => entry === undefined || !isEntryWithin(entry, Number.MAX_SAFE_INTEGER))
  ) {
    throw new Error("backup completed purge history streams are incomplete or incompatible");
  }
  return true;
}

function hasSourceSurvivorLineage(manifest: ExportManifest): boolean {
  return manifest.schema === BACKUP_SCHEMA && manifest.schema_versions.ledger >= 20 &&
    manifest.files[SOURCE_SURVIVOR_LINEAGE_BACKUP] !== undefined;
}

function restoreSourceSurvivorLineage(db: Database, backup: string, manifest: ExportManifest): void {
  if (!hasSourceSurvivorLineage(manifest)) return;
  const path = SOURCE_SURVIVOR_LINEAGE_BACKUP;
  const seen = new Set<string>();
  let count = 0;
  forEachBackupRow(backup, manifest, path, true, (row) => {
    const lineage = parseSourceSurvivorLineage(row);
    if (seen.has(lineage.child_receipt_id)) throw new Error("backup source-survivor lineage duplicate");
    seen.add(lineage.child_receipt_id);
    restoreSourceSurvivorLineageRow(db, row);
    if (++count > MAX_SOURCE_SURVIVOR_LINEAGE_ROWS) throw new Error("backup source-survivor lineage exceeds its bound");
  });
  if (count !== manifest.files[path]!.count || count !== seen.size || count !== countRows(db, SOURCE_SURVIVOR_LINEAGE_TABLE)) {
    throw new Error("backup source-survivor lineage count mismatch");
  }
  assertSourceSurvivorLineageGraph(db);
}

const PURGE_COLUMN_LIMITS: Record<string, number> = {
  ids: MAX_PURGE_IDS_BYTES,
  proof: MAX_PURGE_PROOF_BYTES,
  store: 4_096,
  state: 16,
  created_at: 64,
  done_at: 64,
};
const purgeColumnLimit = (column: string): number => PURGE_COLUMN_LIMITS[column] ?? 1_024;

function purgeHistoryValues(table: PurgeHistoryTable, row: Record<string, unknown>): string[] {
  const columns = PURGE_HISTORY_COLUMNS[table];
  assertExactKeys(row, columns, "invalid completed purge history row");
  return columns.map((column) => {
    const value = row[column];
    if (
      typeof value !== "string" || value.length === 0 || Buffer.byteLength(value, "utf8") > purgeColumnLimit(column) ||
      ((column === "created_at" || column === "done_at") && !isRfc3339(value)) ||
      (column === "state" && value !== (table === "purge_batches" ? "ready" : "done"))
    ) {
      throw new Error("invalid completed purge history value");
    }
    return value;
  });
}

function* purgeHistoryRows(db: Database, table: PurgeHistoryTable): Generator<Record<string, unknown>> {
  const fields = PURGE_HISTORY_COLUMNS[table].map((column) =>
    `CASE WHEN typeof(${column})='text' AND length(CAST(${column} AS BLOB))<=${purgeColumnLimit(column)} THEN CAST(${column} AS BLOB) ELSE NULL END AS ${column}`);
  const order = table === "purge_batches" ? "created_at,batch_id" : table === "purge_batch_receipts" ? "batch_id,receipt_id" : "created_at,op_id";
  for (const stored of db.query<Record<string, Uint8Array | null>, []>(`SELECT ${fields.join()} FROM ${table} ORDER BY ${order}`).iterate()) {
    const row: Record<string, unknown> = {};
    for (const column of PURGE_HISTORY_COLUMNS[table]) {
      const bytes = stored[column];
      if (bytes === null || bytes === undefined) throw new Error("invalid completed purge history value");
      try { row[column] = FATAL_UTF8.decode(bytes); }
      catch { throw new Error("invalid completed purge history UTF-8"); }
    }
    purgeHistoryValues(table, row);
    if (table === "purge_ops") validateCompletedPurgeOp(db, row);
    yield row;
  }
}

function purgeHistoryEventIds(db: Database, batchId: string): string[] {
  const ids: string[] = [];
  let bytes = 0;
  for (const row of db.query<{ event_id: string | null }, [string, string]>(
    `SELECT CASE WHEN length(CAST(event_id AS BLOB))<=1024 THEN event_id ELSE NULL END AS event_id FROM (
       SELECT e.event_id FROM purge_batch_receipts m JOIN event_purges e USING(receipt_id) WHERE m.batch_id=?
       UNION SELECT b.event_id FROM source_event_bindings b JOIN source_grants g USING(source_key) WHERE g.purge_receipt_id=?
     ) ORDER BY event_id`,
  ).iterate(batchId, batchId)) {
    if (row.event_id === null || row.event_id.length === 0 || (bytes += Buffer.byteLength(row.event_id, "utf8") + 4) > MAX_PURGE_IDS_BYTES) {
      throw new Error("completed purge provenance inventory exceeds its bound");
    }
    ids.push(row.event_id);
  }
  return ids;
}

const PURGE_PROOF_KEYS = ["at", "checked", "found", "method", "provenance", "schema", "store"] as const;
const PURGE_PROVENANCE_KEYS = ["at", "checked", "found", "method", "scope", "store"] as const;

function validateCompletedPurgeOp(db: Database, row: Record<string, unknown>): void {
  let ids: unknown;
  let raw: unknown;
  try { ids = JSON.parse(row.ids as string); raw = JSON.parse(row.proof as string); }
  catch { throw new Error("invalid completed purge operation JSON"); }
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= 4_096) ||
      !isPlainObject(raw) || raw["schema"] !== "kizuki.purge-proof/v1" || !isPlainObject(raw["provenance"])) {
    throw new Error("invalid completed purge operation proof");
  }
  assertExactKeys(raw, PURGE_PROOF_KEYS, "invalid completed purge operation proof");
  assertExactKeys(raw["provenance"] as Record<string, unknown>, PURGE_PROVENANCE_KEYS, "invalid completed purge operation proof");
  const proof = validateAbsenceProof(raw, ids);
  const provenance = validateProvenanceAbsenceProof(raw["provenance"], purgeHistoryEventIds(db, row.receipt_id as string));
  if (proof.store !== row.store || provenance.store !== row.store || proof.found.length !== 0 || provenance.found.length !== 0) {
    throw new Error("completed purge operation proof does not match its scope");
  }
}

function assertCompletedPurgeHistory(db: Database): void {
  if (
    hasRow(db, "SELECT 1 FROM purge_batch_receipts m LEFT JOIN event_purges e USING(receipt_id) LEFT JOIN purge_batches b USING(batch_id) WHERE e.receipt_id IS NULL OR b.batch_id IS NULL LIMIT 1") ||
    hasRow(db, "SELECT 1 FROM purge_batches b WHERE NOT EXISTS (SELECT 1 FROM purge_batch_receipts m WHERE m.receipt_id=b.batch_id AND m.batch_id=b.batch_id) AND NOT EXISTS (SELECT 1 FROM source_grants g WHERE g.purge_receipt_id=b.batch_id AND g.status='purged') LIMIT 1") ||
    hasRow(db, "SELECT 1 FROM purge_batch_receipts m JOIN purge_batches b ON b.batch_id=m.receipt_id WHERE m.batch_id!=b.batch_id LIMIT 1") ||
    hasRow(db, "SELECT 1 FROM purge_ops o LEFT JOIN purge_batches b ON b.batch_id=o.receipt_id WHERE b.batch_id IS NULL LIMIT 1")
  ) {
    throw new Error("completed purge history has unresolved references");
  }
  for (const table of PURGE_HISTORY_TABLES) {
    for (const _row of purgeHistoryRows(db, table)) { /* validate current database cut */ }
  }
}

function hasUnassignedPurgeReceipts(db: Database): boolean {
  return hasRow(db, "SELECT 1 FROM event_purges e WHERE NOT EXISTS (SELECT 1 FROM purge_batch_receipts m WHERE m.receipt_id=e.receipt_id) LIMIT 1");
}

function restorePurgeHistory(db: Database, backup: string, manifest: ExportManifest): void {
  if (!hasPurgeHistory(manifest)) return;
  for (const table of PURGE_HISTORY_TABLES) {
    const insert = prepareInsert(db, table, PURGE_HISTORY_COLUMNS[table]);
    forEachBackupRow(backup, manifest, `ledger/${table}.jsonl`, true, (row) => insert.run(...purgeHistoryValues(table, row)), "backup completed purge history count mismatch");
  }
  assertCompletedPurgeHistory(db);
}

function assertNoPendingPurgeExport(db: Database): void {
  if (
    hasRow(db, "SELECT 1 FROM canon_holds LIMIT 1") ||
    (tableExists(db, "purge_ops") && hasRow(db, "SELECT 1 FROM purge_ops WHERE state!='done' LIMIT 1")) ||
    hasRow(db, "SELECT 1 FROM purge_batches WHERE state!='ready' LIMIT 1")
  ) {
    throw new Error("purge_recovery_pending");
  }
  assertCompletedPurgeHistory(db);
}

function sourceErasedClaimRow(db: Database, row: SourceExportClaimRow, managed: readonly string[]): boolean {
  return row.body === "" && row.frontmatter === "{}" && row.subjects === "[]" && row.producer === "deterministic" &&
    row.claim_key === null && row.object === null && row.target === null &&
    row.subject === null && row.predicate === null && row.model_ref === null &&
    (!tableExists(db, "claim_v2_semantics") || !hasRow(db, "SELECT 1 FROM claim_v2_semantics WHERE claim_id=?", row.claim_id)) &&
    (!tableExists(db, "claim_v2_support") || !hasRow(db, "SELECT 1 FROM claim_v2_support WHERE claim_id=?", row.claim_id)) &&
    managed.length > 0 && tableExists(db, "event_purges") &&
    managed.every((eventId) => !hasRow(db, "SELECT 1 FROM events WHERE event_id=?", eventId) && hasRow(db, "SELECT 1 FROM event_purges WHERE event_id=?", eventId));
}

function sourceHoldsNoExportableEvent(db: Database, sourceKey: string): boolean {
  return hasRow(db, "SELECT 1 FROM connections WHERE source_key=? LIMIT 1", sourceKey) &&
    !hasRow(db, "SELECT 1 FROM connections WHERE source_key=? AND disconnected_at IS NULL LIMIT 1", sourceKey) &&
    !hasRow(db, "SELECT 1 FROM source_event_bindings b JOIN events e ON e.event_id=b.event_id WHERE b.source_key=? LIMIT 1", sourceKey);
}

function assertSourceExport(db: Database, cache: SourceGrantCache = { epoch: 0, grants: new Map() }): void {
  const recovery = inspectCanonRecovery(db);
  if (recovery.pending || recovery.projection_pending > 0) throw new Error("canon_recovery_pending");
  assertSourceInventoryIdentityErasure(db);
  if (hasRow(db, "SELECT 1 FROM canon_source_erasure_intents LIMIT 1")) throw new Error("source_erasure_recovery_pending");
  const epoch = sourcePolicyEpoch(db);
  if (epoch === 0) return;
  if (cache.epoch !== epoch) { cache.epoch = epoch; cache.grants.clear(); }
  const grantOf = (sourceKey: string): SourceGrant | null => {
    if (!cache.grants.has(sourceKey)) cache.grants.set(sourceKey, inspectSourceGrant(db, sourceKey));
    return cache.grants.get(sourceKey)!;
  };
  const refusals: string[] = [];
  for (const row of db.query<{ source_key: string }, []>("SELECT source_key FROM source_grants").iterate()) {
    if (sourceHoldsNoExportableEvent(db, row.source_key)) continue;
    const grant = grantOf(row.source_key)!;
    if (grant.status === "denied") {
      refusals.push(`source ${grant.source_key} is revoked and its purge is pending; finish it with kizuki connect resume-revocation --source ${grant.source_key} --operation-id ${grant.revoke_operation ?? "REVOKE_OPERATION"}`);
    } else if (grant.status === "active" && !grant.policy.purposes.includes("export")) {
      refusals.push(`source ${grant.source_key} does not grant the export purpose; add "export" to its policy purposes and run kizuki connect grant --source ${grant.source_key} --policy POLICY.json --expected-revision ${grant.revision} --operation-id OPERATION`);
    }
  }
  if (refusals.length > 0) {
    const shown = refusals.slice(0, SOURCE_EXPORT_REFUSALS_SHOWN);
    const more = refusals.length - shown.length;
    throw new Error(`source_export_denied: ${shown.join("; ")}${more > 0 ? `; and ${more} more` : ""}`);
  }
  const orphanedBindings = db.query<{ event_id: string }, []>(
    "SELECT DISTINCT b.event_id FROM source_event_bindings b LEFT JOIN events e ON e.event_id = b.event_id WHERE e.event_id IS NULL",
  ).all();
  if (orphanedBindings.length > 0) {
    const orphanSet = new Set(orphanedBindings.map((row) => row.event_id));
    const hasBinding = db.prepare("SELECT 1 FROM source_event_bindings WHERE event_id=?");
    for (const row of db.query<SourceExportClaimRow, []>("SELECT claim_id,provenance,body,frontmatter,subjects,producer,claim_key,object,target,subject,predicate,model_ref FROM claims").iterate()) {
      const ids = JSON.parse(row.provenance) as string[];
      if (!ids.some((id) => orphanSet.has(id))) continue;
      const managed = ids.filter((id) => hasBinding.get(id) !== null);
      if (!sourceErasedClaimRow(db, row, managed)) throw new Error("source_export_denied");
    }
  }
  for (const { source_key } of db.query<{ source_key: string }, []>("SELECT DISTINCT b.source_key FROM source_event_bindings b JOIN events e ON e.event_id = b.event_id").all()) {
    const grant = grantOf(source_key);
    if (grant === null || grant.status !== "active" || !grant.policy.purposes.includes("export")) throw new Error("source_export_denied");
    const allowed = grant.policy.allowed_fields;
    if (!allowed.includes("text") && hasRow(db, "SELECT 1 FROM source_event_bindings b JOIN events e ON e.event_id = b.event_id WHERE b.source_key = ? AND length(e.text) > 0 LIMIT 1", source_key)) {
      throw new Error("source_export_denied");
    }
    for (const field of ["subjects", "attachments", "metadata"] as const) {
      if (allowed.includes(field)) continue;
      for (const row of db.query<{ raw: string }, [string]>(
        `SELECT e.${field} AS raw FROM source_event_bindings b JOIN events e ON e.event_id = b.event_id WHERE b.source_key = ? AND e.${field} NOT IN ('[]', '{}')`,
      ).iterate(source_key)) {
        if (Object.keys(JSON.parse(row.raw) as object).length > 0) throw new Error("source_export_denied");
      }
    }
  }
}

function restoreSourcePolicy(db: Database, backup: string, manifest: ExportManifest, capturedGrants?: readonly Record<string, unknown>[]): void {
  const ledger = manifest.schema_versions.ledger;
  for (const table of SOURCE_BACKUP_TABLES) {
    const required = ledger >= (table === "native_owner_evidence" ? 12 : table === "source_store_inventory" ? 14 : table === "source_retrieval_stores" ? 13 : 11);
    const path = `ledger/${table}.jsonl`;
    if (required && manifest.files[path] === undefined) throw new Error("backup source policy stream missing");
    const columns = SOURCE_COLUMNS[table];
    const insert = prepareInsert(db, table, columns);
    const values = new Array<string | number | null>(columns.length);
    const handleRow = (row: Record<string, unknown>): void => {
      if (table === "native_owner_evidence" && manifest.schema === LEGACY_BACKUP_SCHEMA) {
        if (Object.hasOwn(row, "event_content_hash")) throw new Error("legacy native owner proof contains a current field");
        row["event_content_hash"] = db.query<{ content_hash: string }, [string]>("SELECT content_hash FROM events WHERE event_id=?")
          .get(asString(row["event_id"], "event_id"))?.content_hash ?? null;
      }
      if (table === "source_grant_receipts" && ledger < 15 && row["receipt_digest"] === undefined) row["receipt_digest"] = null;
      if (table === "source_store_inventory" && ledger < 14 && row["erasure_report"] === undefined) row["erasure_report"] = null;
      if (table === "source_store_inventory") row["erasure_report"] = reconcileIdentityErasureReport(row["erasure_report"], manifest.schema);
      assertExactKeys(row, columns, "invalid source policy backup row");
      for (let i = 0; i < columns.length; i += 1) {
        const value = row[columns[i]!];
        if (value !== null && typeof value !== "string" && !(typeof value === "number" && Number.isSafeInteger(value))) {
          throw new Error("invalid source policy backup value");
        }
        values[i] = value as string | number | null;
      }
      insert.run(...values);
    };
    if (table === "source_grants" && capturedGrants !== undefined) {
      for (const row of capturedGrants) handleRow(row);
    } else {
      forEachBackupRow(backup, manifest, path, required, handleRow);
    }
  }
  assertSourceInventoryIdentityErasure(db);
  for (const row of db.query<{ receipt: string; receipt_digest: string | null }, []>("SELECT receipt,receipt_digest FROM source_grant_receipts").iterate()) {
    if (row.receipt_digest !== null && row.receipt_digest !== sha256Hex(row.receipt)) {
      throw new Error("backup source receipt integrity mismatch");
    }
  }
  for (const row of db.query<{ event_id: string; origin: string; request_digest: string; recorded_at: string; filing_state: string }, []>("SELECT * FROM native_owner_evidence").iterate()) {
    if (
      row.origin !== "correction" || !isSha256(row.request_digest) || !isRfc3339(row.recorded_at) ||
      !["recorded", "filed", "failed"].includes(row.filing_state) ||
      hasRow(db, "SELECT 1 FROM source_event_bindings WHERE event_id=?", row.event_id) ||
      !hasRow(db, "SELECT 1 FROM events WHERE event_id=?", row.event_id)
    ) {
      throw new Error("invalid native owner evidence backup");
    }
  }
  const grantsByKey = new Map<string, SourceGrant | null>();
  for (const row of db.query<{ source_key: string }, []>("SELECT source_key FROM source_grants").iterate()) {
    const grant = inspectSourceGrant(db, row.source_key)!;
    grantsByKey.set(row.source_key, grant);
    const connection = db.query<{ connector_id: string }, [string]>("SELECT connector_id FROM connections WHERE source_key=?").get(grant.source_key);
    if (connection?.connector_id !== grant.connector_id) throw new Error("backup source enrollment mismatch");
    const latest = db.query<{ receipt: string }, [string]>("SELECT receipt FROM source_grant_receipts WHERE json_extract(receipt,'$.source_key')=? ORDER BY sequence DESC LIMIT 1").get(grant.source_key);
    if (latest === null) throw new Error("backup source receipt missing");
    const receipt = JSON.parse(latest.receipt) as Record<string, unknown>;
    if (receipt.revision !== grant.revision || receipt.status !== grant.status || receipt.policy_digest !== grant.policy_digest) {
      throw new Error("backup source receipt mismatch");
    }
  }
  for (const row of db.query<{ event_id: string; connector_id: string | null; source_key: string; grant_revision: number }, []>(
    "SELECT b.*,e.connector_id FROM source_event_bindings b LEFT JOIN events e ON e.event_id=b.event_id",
  ).iterate()) {
    let grant = grantsByKey.get(row.source_key);
    if (grant === undefined) { grant = inspectSourceGrant(db, row.source_key); grantsByKey.set(row.source_key, grant); }
    if (grant === null || row.grant_revision < 1 || row.grant_revision > grant.revision || (row.connector_id !== null && row.connector_id !== grant.connector_id)) {
      throw new Error("backup source binding mismatch");
    }
  }
}

export {
  assertNoPendingPurgeExport,
  assertSeparated,
  assertTypedCanonReceipts,
  copyHashed,
  fsyncDirectory,
  hashFile,
  mkdirPrivate,
  pathUnder,
  prepareDestination,
  sourceHoldsNoExportableEvent,
  splitBackupPath,
  validateRestoredEventOrigins,
  vaultInventory,
  writePrivateFile,
};
