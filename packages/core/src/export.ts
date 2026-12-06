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
import { sourcePolicyEpoch, inspectSourceGrant, type SourceGrant } from "./ledger/source-grants";
import { Database, constants as SQLITE_CONSTANTS } from "bun:sqlite";
import { dlopen, FFIType } from "bun:ffi";
import { openOwnedDirectory, OwnedDirectoryPublicationError, type OwnedDirectory, type OwnedDirectoryIdentity } from "./util/owned-directory";
import {
  type Stats,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fdatasyncSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  opendirSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { rebuildPageIndex } from "./canon";
import { CANON_SCHEMA_VERSION } from "./canon/schema";
import {
  type CanonReceiptRow,
  isErasedReceipt,
  rowToReceiptRecord,
  worldReceiptChain,
} from "./canon/receipts";
import { restoreCanonReceipts } from "./canon/restore";
import { rebuildReceiptJournal } from "./canon/receipt-journal";
import { isWorldCanonReceipt } from "./canon/world-receipt";
import { assertWorldCanonPage, assertWorldReceiptBasis } from "./canon/world-materialization";
import { canonicalJson } from "./util/hash";
import { openCanonFiles } from "./vault/canon-files";
import { ABSENT_PAGE_HASH, hashBytes } from "./vault/write";
import { contentSignature } from "./claims/hash";
import { CLAIMS_SCHEMA_VERSION, syncCompatProposals } from "./claims/schema";
import { canonicalizeProducer, isProducer } from "./contracts/proposal";
import { validateAbsenceProof, validateProvenanceAbsenceProof } from "./contracts/retrieval";
import { isPlainObject } from "./util/validate";
import {
  LEGACY_IDENTITY_EVIDENCE_MAX_BYTES,
  LEGACY_IDENTITY_ENDPOINT_MAX_BYTES,
  LEGACY_IDENTITY_SCAN_MAX_ROWS,
  scanLegacyIdentityRows,
} from "./claims/identity";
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
import { rebuildEventClasses } from "./ledger/source-grants";
import { computeOriginBinding } from "./ledger/event-origin-binding";
import { EventRecordError, eventFromRow, parseEventRecord, type LegacyEventRecord } from "./ledger/event-record";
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
const INVENTORY_CHANGED = "export inventory file changed before copying completed";
const DIR_MODE = 0o700;
const PAGE = 256;
const CHUNK = 65_536;
const FATAL_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const STAGING_MARK = ".kizuki-backup-";
const INCOMPLETE = ".kizuki-backup-incomplete";
const CONTROL_DIR = ".kizuki";
const EXTRACT_BATCH_BACKUP = "serve/extract-batches.jsonl";
const OVERSIZED_RECORDS_BACKUP = "serve/extract-oversized-records.jsonl";
const RAIL_CURSORS_BACKUP = "rail_cursors.jsonl";
const MACHINE_BYTE_INTENTS_BACKUP = "ledger/canon-machine-byte-intents.jsonl";
const MAX_EXTRACT_BATCH_BACKUP_BYTES = 2_000_000;
const MAX_EVENT_BACKUP_ROW_BYTES = EVENT_LIMITS.eventBytes + 2_048;
const MAX_MACHINE_BYTE_INTENT_ROW_BYTES = 512;
const IDENTITY_BACKUP = "claims/identity_links.jsonl";
const CLAIM_V2_SEMANTICS_BACKUP = "claims/claim_v2_semantics.jsonl";
const CLAIM_V2_SUPPORT_BACKUP = "claims/claim_v2_support.jsonl";
const CLAIM_V2_SUPPORT_EVENTS_BACKUP = "claims/claim_v2_support_events.jsonl";
// Allow worst-case JSON escaping within the scanner's 1 MiB raw-text budget.
const MAX_IDENTITY_BACKUP_BYTES = 8_388_608;
const MAX_IDENTITY_BACKUP_ROW_BYTES = 131_072;
const SOURCE_INVENTORY_BACKUP = "ledger/source_store_inventory.jsonl";
const CANON_LIMITS_BACKUP = "canon/limits.json";
const EXPORT_INVENTORY = "export-inventory.json";
const MAX_INVENTORY_ENTRIES = 100_000;
const SOURCE_EXPORT_REFUSALS_SHOWN = 5;
const MAX_ERASURE_REPORT_BYTES = 2_000_000;
const MAX_SOURCE_INVENTORY_ROW_BYTES = 6 * MAX_ERASURE_REPORT_BYTES + 1_024;
const PURGE_HISTORY_COLUMNS = {
  purge_batches: ["batch_id", "state", "created_at"],
  purge_batch_receipts: ["receipt_id", "batch_id"],
  purge_ops: ["op_id", "receipt_id", "store", "ids", "state", "proof", "created_at", "done_at"],
} as const;
type PurgeHistoryTable = keyof typeof PURGE_HISTORY_COLUMNS;
const PURGE_HISTORY_TABLES = Object.keys(PURGE_HISTORY_COLUMNS) as PurgeHistoryTable[];
const MAX_PURGE_IDS_BYTES = 16_777_216;
const MAX_PURGE_PROOF_BYTES = 65_536;
// Stored JSON is escaped once more in its enclosing JSONL record.
const MAX_PURGE_OP_ROW_BYTES = 6 * (MAX_PURGE_IDS_BYTES + MAX_PURGE_PROOF_BYTES) + 65_536;
const PURGE_HISTORY_RECOVERY_WARNING = "backup lacks complete historical purge batch membership or store evidence; unassigned receipts remain unverifiable and no membership was inferred";
const FORBIDDEN_KEYS = new Set([
  "resolved_secret",
  "client_secret",
  "access_token",
  "refresh_token",
  "api_key",
  "password",
]);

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
  /** Synchronous notifications run outside SQLite transactions while the writer
   * remains owned. Inventory is a pre-copy preview; later phases describe the
   * sealed capture and cannot alter its database cut. */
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

interface EventRow {
  event_id: string;
  connector_id: string;
  source_record_id: string;
  kind: string;
  occurred_at: string;
  observed_at: string;
  text: string;
  subjects: string;
  sensitivity_hint: string | null;
  deleted: number;
  attachments: string;
  metadata: string;
  content_hash: string;
  content_hash_version: 1 | 2;
  text_hash: string;
  origin: "external" | "self";
  origin_binding_version: 1;
  origin_binding_kind: CaptureEvent["origin_binding_kind"];
  origin_binding: string;
  accepted_at: string;
}

interface MachineByteIntentRow {
  receipt_id: string;
  before_hash: string | null;
  after_hash: string;
}

interface PurgeRow {
  receipt_id: string;
  event_id: string;
  connector_id: string;
  reason: string;
  purged_at: string;
  proof_digest: string | null;
}

interface PurgeProofRow {
  receipt_id: string;
  content_hash: string;
  source_record_id: string;
  selector_kind: string | null;
}

interface ClaimRow {
  claim_id: string;
  kind: string;
  target: string | null;
  body: string;
  frontmatter: string;
  provenance: string;
  subjects: string;
  producer: string;
  confidence: number;
  status: string;
  created_at: string;
  body_hash: string;
  subject: string | null;
  predicate: string | null;
  object: string | null;
  polarity: string;
  claim_key: string | null;
  authority: string;
  sensitivity: string | null;
  taint: string;
  model_ref: string | null;
  valid_from: string;
  valid_to: string | null;
  asserted_at: string;
  retracted_at: string | null;
  superseded_by: string | null;
  receipt_id: string | null;
  corroboration: number;
  last_confirmed_at: string | null;
  content_hash: string;
}

interface ConnectionRow {
  connector_id: string;
  source_key: string;
  connected_at: string;
  disconnected_at: string | null;
  implementation_version: string;
  consent_required: number;
}

interface CheckpointRow {
  connector_id: string;
  source_key: string;
  cursor: string | null;
  mode: string;
  updated_at: string;
  last_run_at: string;
  last_result: string;
  backfill_complete: number;
  backfill_cursor: string | null;
  sync_cursor: string | null;
}

interface RailCursorRow {
  rail: string;
  source_key: string;
  cursor: string;
  updated_at: string;
}

interface DeferredInputRow {
  event_id: string;
  source_key: string | null;
  checked_revision: number;
  checked_binding_digest: string;
}

interface OversizedRecordRow {
  replay_operation_id?: string | null;
  event_id: string;
  status: string;
  chars: number;
  done_utf16: number;
  pending_end_utf16: number | null;
  updated_at: string;
}

interface ExtractBatchRow {
  previous_cursor: string;
  cursor: string;
  drafts: string;
  model_ref: string | null;
  created_at: string;
  input_ids: string | null;
  integrity: string | null;
  outcome: string;
  batch_mode: string;
  model_inputs: string | null;
  deferred_inputs: string | null;
}

interface SupersessionRow {
  winner: string;
  loser: string;
  rule: string;
  prior_valid_to: string | null;
  receipt_id: string;
  at: string;
}

interface BindingRow {
  claim_key: string;
  page_id: string;
  bound_at: string;
}

interface ClaimV2SemanticRow {
  claim_id: string;
  semantic_key: string;
  schema: string;
  discriminator: string;
  subject_kind: string | null;
  subject_id: string | null;
  predicate: string | null;
  object_kind: string | null;
  polarity: string | null;
  temporal_basis: string | null;
  valid_from: string | null;
  valid_to: string | null;
  payload: string;
}

interface ClaimV2SupportRow {
  support_key: string;
  claim_id: string;
  anchors: string;
  source_key: string;
  grant_revision: number;
  admission: string;
  admitted_at: string;
}

interface ClaimV2SupportEventRow {
  support_key: string;
  event_id: string;
  event_content_hash: string;
}

interface SensitivityRow {
  connector_id: string;
  source_key: string;
  default_sensitivity: string;
  floor: string;
  set_by: string;
  at: string;
}

const EVENT_COLUMNS = `
  event_id, connector_id, source_record_id, kind, occurred_at, observed_at,
  text, subjects, sensitivity_hint, deleted, attachments, metadata,
  content_hash, content_hash_version, text_hash, origin, accepted_at,
  origin_binding_version, origin_binding_kind, origin_binding
`;

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function posixRel(from: string, to: string): string {
  return relative(from, to).split(sep).join("/");
}

const SIGNAL_ABORTED = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!.get!;
const DATABASE_IN_TRANSACTION = Object.getOwnPropertyDescriptor(Database.prototype, "inTransaction")!.get!;
const DATABASE_QUERY = Database.prototype.query;
const DATABASE_FILE_CONTROL = Database.prototype.fileControl;

function throwIfAborted(signal: AbortSignal | undefined): void {
  // Invoke the native brand-checked getter, never a caller-defined accessor.
  if (signal !== undefined && SIGNAL_ABORTED.call(signal) === true) throw new Error("export cancelled");
}

function assertExportTransactionAvailable(db: Database): void {
  if (!(db instanceof Database)) throw new TypeError("export requires an actual SQLite database");
  if (DATABASE_IN_TRANSACTION.call(db) !== false) throw new Error("export requires a top-level SQLite transaction");
}

function nativeMainFilename(db: Database): string {
  const rows = DATABASE_QUERY.call(db, "PRAGMA database_list").all() as { name: string; file: string }[];
  const main = rows.find(row => row.name === "main");
  if (main === undefined || typeof main.file !== "string") throw new Error("export database affinity unavailable");
  return main.file;
}

interface ExportSource {
  readonly control: OwnedDirectory;
  assertCurrent(): void;
  close(): void;
}

/** The file-control query validates SQLite's opened inode, not db.filename. */
function openExportSource(db: Database, vaultPath: string): ExportSource {
  assertExportTransactionAvailable(db);
  const mainFile = nativeMainFilename(db);
  const expected = join(vaultPath, ".kizuki", "kizuki.db");
  if (mainFile !== "" && resolveExisting(mainFile) !== resolveExisting(expected)) {
    throw new Error("export database does not belong to the selected vault");
  }
  let root: OwnedDirectory | undefined;
  let control: OwnedDirectory | undefined;
  let ledgerFd: number | null = null;
  try {
    root = openOwnedDirectory(vaultPath);
    control = openOwnedDirectory(join(vaultPath, ".kizuki"));
    let ledgerIdentity: { dev: number; ino: number } | null = null;
    if (mainFile !== "") {
      ledgerFd = openSync(expected, constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = requireSingleLinkRegularFile(ledgerFd);
      if (!Number.isSafeInteger(stat.dev) || !Number.isSafeInteger(stat.ino)) throw new Error("export database identity unavailable");
      ledgerIdentity = { dev: stat.dev, ino: stat.ino };
    }
    const capturedRoot = root, capturedControl = control, capturedFd = ledgerFd;
    let closed = false;
    const source: ExportSource = {
      control: capturedControl,
      assertCurrent() {
        capturedRoot.assertCurrent(); capturedControl.assertCurrent();
        if (nativeMainFilename(db) !== mainFile) throw new Error("export database affinity changed");
        // Engine-confirmed unnamed databases have no physical-file affinity.
        if (capturedFd === null || ledgerIdentity === null) return;
        const opened = requireSingleLinkRegularFile(capturedFd);
        const current = capturedControl.inspect(["kizuki.db"]);
        if (current === null || !current.isFile() || current.nlink !== 1 ||
            opened.dev !== ledgerIdentity.dev || opened.ino !== ledgerIdentity.ino ||
            current.dev !== ledgerIdentity.dev || current.ino !== ledgerIdentity.ino) {
          throw new Error("export database affinity changed");
        }
        const moved = new Int32Array([-1]);
        const result = DATABASE_FILE_CONTROL.call(db, "main", SQLITE_CONSTANTS.SQLITE_FCNTL_HAS_MOVED, moved);
        if (result !== 0 /* SQLITE_OK */ || moved[0] !== 0) throw new Error("export database affinity unavailable or changed");
      },
      close() {
        if (closed) return;
        closed = true;
        const errors: unknown[] = [];
        for (const close of [() => { if (capturedFd !== null) closeSync(capturedFd); },
          () => capturedControl.close(), () => capturedRoot.close()]) {
          try { close(); } catch (error) { errors.push(error); }
        }
        if (errors.length !== 0) throw new AggregateError(errors, "export source descriptor cleanup failed");
      },
    };
    source.assertCurrent();
    return source;
  } catch (error) {
    if (ledgerFd !== null) closeSync(ledgerFd);
    control?.close(); root?.close();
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

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const SYNC_FILE_RANGE_WRITE = 2;
const SYNC_FILE_RANGE_WAIT_AFTER = 4;
const linuxSyncFileRange = (() => {
  if (process.platform !== "linux") return null;
  try {
    const lib = dlopen("libc.so.6", {
      sync_file_range: { args: [FFIType.i32, FFIType.i64, FFIType.i64, FFIType.u32], returns: FFIType.i32 },
    });
    return lib.symbols.sync_file_range;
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
      if (linuxSyncFileRange !== null) {
        linuxSyncFileRange(fd, 0n, 0n, SYNC_FILE_RANGE_WRITE);
      }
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
        try {
          linuxSyncFileRange(fd, 0n, 0n, SYNC_FILE_RANGE_WAIT_AFTER);
        } finally {
          closeSync(fd);
        }
      }
    }
    for (const dir of this.dirs) {
      fsyncDirectory(dir);
    }
    for (const path of this.nonEmptyFiles) {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if (linuxSyncFileRange !== null) fdatasyncSync(fd);
        else fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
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

function fsyncDirectory(directory: string): void {
  const fd = openSync(directory, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function mkdirPrivate(path: string, syncBatch?: StagingSyncBatch): void {
  if (existsSync(path)) {
    if (!statSync(path).isDirectory()) {
      throw new Error(`backup path is not a directory: ${path}`);
    }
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
  } finally {
    closeSync(fd);
  }
  chmodSync(path, FILE_MODE);
}

function copyHashed(
  source: string,
  destination: string,
  expected?: { sha256: string; size: number },
  syncTarget?: StagingSyncBatch | false,
  sharedBuf?: Buffer,
): { sha256: string; size: number } {
  if (expected !== undefined && (!Number.isSafeInteger(expected.size) || expected.size < 0)) {
    throw new Error(INVENTORY_CHANGED);
  }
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
    let read = readSync(input, buf);
    while (read > 0) {
      const slice = buf.subarray(0, read);
      if (expected !== undefined && size + read > expected.size) {
        throw new Error(INVENTORY_CHANGED);
      }
      hasher.update(slice);
      writeAll(output, slice);
      size += read;
      read = readSync(input, buf);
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

function requireSingleLinkRegularFile(fd: number): Stats {
  const info = fstatSync(fd);
  if (!info.isFile() || info.nlink !== 1) throw new Error("backup file must be regular and singly linked");
  return info;
}

function hashFile(path: string, sharedBuf?: Buffer): { sha256: string; size: number } {
  const hasher = new Bun.CryptoHasher("sha256");
  const fd = openSync(path, "r");
  let size = 0;
  try {
    const buf = sharedBuf ?? Buffer.alloc(CHUNK);
    let read = readSync(fd, buf);
    while (read > 0) {
      hasher.update(buf.subarray(0, read));
      size += read;
      read = readSync(fd, buf);
    }
  } finally {
    closeSync(fd);
  }
  return { sha256: hasher.digest("hex"), size };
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
  if (key.includes("\0")) {
    throw new Error(`backup file path is invalid: ${key}`);
  }
  const parts = key.split("/");
  if (
    parts.length === 0 ||
    parts.some((part) => part.length === 0 || part === "." || part === "..")
  ) {
    throw new Error(`backup file path is invalid: ${key}`);
  }
  return parts;
}

function pathUnder(root: string, parts: string[]): string {
  const dest = resolve(root, ...parts);
  if (!isInside(dest, resolve(root))) {
    throw new Error(`backup file path is invalid: ${parts.join("/")}`);
  }
  return dest;
}

function assertSeparated(source: string, destination: string): void {
  const from = resolveExisting(source);
  const to = resolveExisting(destination);
  if (isInside(to, from) || isInside(from, to)) {
    throw new Error(
      "export destination must not be inside the vault or contain it",
    );
  }
}

function isEmptyDirectory(path: string): boolean {
  return statSync(path).isDirectory() && readdirSync(path).length === 0;
}

function prepareDestination(outDir: string): void {
  if (!existsSync(outDir)) return;
  const info = lstatSync(outDir);
  if (info.isSymbolicLink()) {
    throw new Error(`export destination is a symlink: ${outDir}`);
  }
  if (!info.isDirectory() || !isEmptyDirectory(outDir)) {
    throw new Error(`export output directory is not empty: ${outDir}`);
  }
  const mode = info.mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new Error(`export destination is not owner-only: ${outDir}`);
  }
}

function installStaging(staging: string, destination: string): void {
  if (existsSync(destination)) {
    prepareDestination(destination);
    rmdirSync(destination);
  }
  renameSync(staging, destination);
}

function isControlDir(name: string): boolean {
  return name.toLowerCase() === CONTROL_DIR;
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
  const SHA256 = /^[a-f0-9]{64}$/;
  function remember(index: Map<string, Set<string>>, key: string, hash: string | null): void {
    if (hash === null || !SHA256.test(hash)) return;
    const hashes = index.get(key) ?? new Set<string>();
    hashes.add(hash);
    index.set(key, hashes);
  }
  function ordinaryPath(path: string): boolean {
    const parts = path.split("/");
    return path.length <= 1024 && parts.length <= MAX_CANON_DEPTH &&
      parts.every(part => part.length > 0 && !part.startsWith(".") && !part.includes("\\") && !part.includes("\0"));
  }
  if (tableExists(db, "canon_receipts")) {
    let receipts = 0;
    for (const stored of db.query<CanonReceiptRow, []>("SELECT * FROM canon_receipts ORDER BY receipt_id").iterate()) {
      if (++receipts > MAX_INVENTORY_ENTRIES) throw new Error("export receipt inventory exceeds its bound");
      const row = rowToReceiptRecord(stored);
      if (isErasedReceipt(row)) continue;
      // Source erasure keeps inert receipt history after clearing its file references.
      if (row.page_path === "" && row.archive_path === null) continue;
      if (!ordinaryPath(row.page_path)) throw new Error("export receipt names an unsupported page path");
      if (row.archive_path !== null) {
        if (!ordinaryPath(row.archive_path) || !row.archive_path.startsWith("archive/")) {
          throw new Error("export receipt names an unsupported archive path");
        }
        // Keep an explicit reference even when a historical row has no usable hash.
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
  function readBounded(path: string): Buffer {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = requireSingleLinkRegularFile(fd);
      if (info.size > MAX_CANON_PAGE_BYTES) throw new Error("export inventory file exceeds its bound");
      inspectedBytes += info.size;
      if (inspectedBytes > limits.walk_bytes) throw new Error("export inventory byte budget exceeded; raise max_scan_bytes under [canon] in .kizuki/serve.toml");
      const bytes = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < bytes.length) {
        const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (read === 0) throw new Error("export inventory file changed while reading");
        offset += read;
      }
      if (readSync(fd, Buffer.alloc(1), 0, 1, offset) !== 0) throw new Error("export inventory file changed while reading");
      requireSingleLinkRegularFile(fd);
      return bytes;
    } finally { closeSync(fd); }
  }
  function classify(path: string, rel: string, archive: boolean): void {
    const name = rel.split("/").at(-1)!;
    const doctrine = rel === "CANON.md" || rel === "SCHEMA.md";
    if (!doctrine && !name.endsWith(".md")) {
      inventory.excluded_entries.unclassified++;
      return;
    }
    const explicitHashes = archiveHashes.get(rel);
    const matchingHashes = archive ? new Set(explicitHashes) : new Set<string>();
    if (archive) {
      for (const separator of ["--", ".prev-"]) {
        const position = name.lastIndexOf(separator);
        if (position < 0) continue;
        const hashes = legacyHashes.get(name.slice(0, position + separator.length));
        if (hashes !== undefined) for (const hash of hashes) matchingHashes.add(hash);
      }
      if (explicitHashes === undefined && matchingHashes.size === 0) {
        inventory.excluded_entries.unclassified++;
        return;
      }
    }
    const bytes = readBounded(path);
    const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    if (archive && !matchingHashes.has(sha256)) {
      inventory.excluded_entries.unclassified++;
      return;
    }
    if (!doctrine) {
      const text = FATAL_UTF8.decode(bytes);
      if (!archive && !text.startsWith("---\n") && !text.startsWith("---\r\n")) {
        inventory.excluded_entries.unclassified++;
        return;
      }
      const parsed = parseFrontmatter(text);
      const errors = validatePage(parsed.data);
      if (errors.length > 0) {
        if (archive || Object.hasOwn(parsed.data, "id")) throw new Error("export canon inventory is incomplete: invalid page");
        inventory.excluded_entries.unclassified++;
        return;
      }
      if (!archive) {
        const id = String(parsed.data["id"]);
        if (ids.has(id)) throw new Error("export canon inventory is incomplete: duplicate page identity");
        ids.add(id);
        if (++canonCount > limits.walk_files) throw new Error("export canon inventory exceeds its page bound; raise max_scan_files under [canon] in .kizuki/serve.toml");
      }
    }
    inventory.files.push({ path: rel, kind: doctrine ? "doctrine" : archive ? "archive" : "canon", sha256, size: bytes.length });
  }
  function walk(directory: string, depth: number, archive = false): void {
    if (depth > MAX_CANON_DEPTH) throw new Error("export inventory depth exceeds its bound");
    const handle = opendirSync(directory);
    const entries = [];
    try {
      for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
        if (++visited > MAX_INVENTORY_ENTRIES) throw new Error("export inventory entry budget exceeded");
        entries.push(entry);
      }
    } finally { handle.closeSync(); }
    if (depth > 0 && entries.some(entry => entry.name === INCOMPLETE)) {
      inventory.excluded_entries.backup_containers++;
      return;
    }
    const manifest = entries.find(entry => entry.name === "manifest.json" && entry.isFile());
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
      const rel = posixRel(root, path);
      if (entry.isDirectory()) walk(path, depth + 1, archive || rel === "archive");
      else {
        if (depth + 1 > MAX_CANON_DEPTH) throw new Error("export inventory depth exceeds its bound");
        classify(path, rel, archive);
      }
    }
  }
  walk(root, 0);
  const doctrine = inventory.files.filter(file => file.kind === "doctrine");
  if (doctrine.length !== 2 || !["CANON.md", "SCHEMA.md"].every(path => doctrine.some(file => file.path === path))) {
    throw new Error("export inventory requires regular root doctrine files CANON.md and SCHEMA.md");
  }
  inventory.files.sort((a, b) => compareCodeUnits(a.path, b.path));
  const selected = new Set(inventory.files.map(file => file.path));
  inventory.unavailable_archive_references = [...archiveHashes.keys()].filter(path => !selected.has(path)).length;
  return inventory;
}

function ledgerSchemaVersion(db: Database): number {
  return readSchemaVersion(db);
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

function backupEventRecord(
  raw: Record<string, unknown>,
  format: "legacy" | "current",
): { event: CaptureEvent | LegacyEventRecord; accepted_at: string } {
  const { accepted_at, ...record } = raw;
  if (typeof accepted_at !== "string" || accepted_at.length > EVENT_LIMITS.timestampBytes || !isRfc3339(accepted_at)) {
    throw new Error("backup event accepted_at is invalid");
  }
  return { event: parseEventRecord(record, format), accepted_at };
}

function claimRecord(row: ClaimRow): Record<string, unknown> {
  return {
    schema: "kizuki.claim/v1",
    claim_id: row.claim_id,
    kind: row.kind,
    target: row.target,
    body: row.body,
    frontmatter: JSON.parse(row.frontmatter) as unknown,
    provenance: JSON.parse(row.provenance) as unknown,
    subjects: JSON.parse(row.subjects) as unknown,
    producer: row.producer,
    confidence: row.confidence,
    status: row.status,
    created_at: row.created_at,
    body_hash: row.body_hash,
    subject: row.subject,
    predicate: row.predicate,
    object: row.object,
    polarity: row.polarity,
    claim_key: row.claim_key,
    authority: row.authority,
    sensitivity: row.sensitivity,
    taint: row.taint,
    model_ref: row.model_ref,
    valid_from: row.valid_from,
    valid_to: row.valid_to,
    asserted_at: row.asserted_at,
    retracted_at: row.retracted_at,
    superseded_by: row.superseded_by,
    receipt_id: row.receipt_id,
    corroboration: row.corroboration,
    last_confirmed_at: row.last_confirmed_at,
    content_hash: row.content_hash,
  };
}

function validatedEventRecord(event: CaptureEvent, acceptedAt: string): Record<string, unknown> {
  return {
    schema: "kizuki.event/v1",
    event_id: event.event_id,
    connector_id: event.connector_id,
    source_record_id: event.source_record_id,
    kind: event.kind,
    occurred_at: event.occurred_at,
    observed_at: event.observed_at,
    text: event.text,
    subjects: event.subjects,
    ...(event.sensitivity_hint === undefined ? {} : { sensitivity_hint: event.sensitivity_hint }),
    deleted: event.deleted,
    attachments: event.attachments,
    metadata: event.metadata,
    content_hash: event.content_hash,
    content_hash_version: event.content_hash_version,
    text_hash: event.text_hash,
    origin: event.origin,
    origin_binding_version: event.origin_binding_version,
    origin_binding_kind: event.origin_binding_kind,
    origin_binding: event.origin_binding,
    accepted_at: acceptedAt,
  };
}

function* pageValidatedEvents(
  db: Database,
  snapshot: BackupSnapshot,
): Generator<Record<string, unknown>> {
  if (snapshot.last_event_id === null || snapshot.last_accepted_at === null) return;
  const rows = db.query<EventRow, [string, string]>(
    `SELECT ${EVENT_COLUMNS} FROM events
     WHERE (accepted_at, event_id) <= (?, ?)
     ORDER BY accepted_at, event_id`,
  ).iterate(snapshot.last_accepted_at, snapshot.last_event_id);
  for (const row of rows) {
    const validated = eventFromRow(row, db);
    yield validatedEventRecord(validated, row.accepted_at);
  }
}

function* pageMachineByteIntents(db: Database): Generator<MachineByteIntentRow> {
  yield* db.query<MachineByteIntentRow, []>(
    "SELECT receipt_id, before_hash, after_hash FROM canon_machine_byte_intents ORDER BY receipt_id",
  ).iterate();
}

function* pagePurges(db: Database): Generator<PurgeRow> {
  yield* db.query<PurgeRow, []>(
    "SELECT receipt_id, event_id, connector_id, reason, purged_at, proof_digest FROM event_purges ORDER BY purged_at, receipt_id",
  ).iterate();
}

function* pagePurgeProofs(db: Database): Generator<PurgeProofRow> {
  if (!tableExists(db, "event_purge_proofs")) return;
  yield* db.query<PurgeProofRow, []>(
    "SELECT receipt_id, content_hash, source_record_id, selector_kind FROM event_purge_proofs ORDER BY receipt_id",
  ).iterate();
}

function* pageClaims(db: Database): Generator<Record<string, unknown>> {
  if (!tableExists(db, "claims")) return;
  for (const row of db.query<ClaimRow & { is_world_typed?: number }, []>("SELECT * FROM claims ORDER BY created_at, claim_id").iterate()) {
    yield { ...claimRecord(row), is_world_typed: row.is_world_typed ?? 0 };
  }
}

function* pageSupersessions(db: Database): Generator<SupersessionRow> {
  if (!tableExists(db, "claim_supersessions")) return;
  yield* db.query<SupersessionRow, []>(
    "SELECT winner, loser, rule, prior_valid_to, receipt_id, at FROM claim_supersessions ORDER BY winner, loser",
  ).iterate();
}

function* pageBindings(db: Database): Generator<BindingRow> {
  if (!tableExists(db, "claim_bindings")) return;
  yield* db.query<BindingRow, []>(
    "SELECT claim_key, page_id, bound_at FROM claim_bindings ORDER BY claim_key, page_id",
  ).iterate();
}

/**
 * RFC 0003 B1d: a v2 claim and its evidence chain travel with the `claims` row
 * they extend. A backup that carried the claim but not its semantics would
 * restore a claim whose v2 discriminator silently downgrades to v1, and one
 * that carried semantics but not support would restore exactly the durable
 * claim with an empty evidence chain the writer refuses to create.
 */
function* pageClaimV2Semantics(db: Database): Generator<ClaimV2SemanticRow> {
  if (!tableExists(db, "claim_v2_semantics")) return;
  yield* db.query<ClaimV2SemanticRow, []>("SELECT * FROM claim_v2_semantics ORDER BY claim_id").iterate();
}

function* pageClaimV2Support(db: Database): Generator<ClaimV2SupportRow> {
  if (!tableExists(db, "claim_v2_support")) return;
  yield* db.query<ClaimV2SupportRow, []>("SELECT * FROM claim_v2_support ORDER BY support_key").iterate();
}

function* pageClaimV2SupportEvents(db: Database): Generator<ClaimV2SupportEventRow> {
  if (!tableExists(db, "claim_v2_support_events")) return;
  yield* db.query<ClaimV2SupportEventRow, []>(
    "SELECT support_key, event_id, event_content_hash FROM claim_v2_support_events ORDER BY support_key, event_id",
  ).iterate();
}

function* pageIdentityLinks(db: Database): Generator<Record<string, unknown>> {
  for (const row of scanLegacyIdentityRows(db)) {
    yield {
      ...row,
      // V3 preserves the exact opaque text; parsing it grants no authority.
      evidence: { encoding: "kizuki.identity-evidence/raw-v1", raw: row.evidence },
    };
  }
}

function* pageConnectorSensitivity(db: Database): Generator<SensitivityRow> {
  if (!tableExists(db, "connector_sensitivity")) return;
  yield* db.query<SensitivityRow, []>(
    "SELECT connector_id, source_key, default_sensitivity, floor, set_by, at FROM connector_sensitivity ORDER BY connector_id, source_key",
  ).iterate();
}

function receiptRecord(row: CanonReceiptRow): Record<string, unknown> {
  const receipt = rowToReceiptRecord(row);
  return isErasedReceipt(receipt) || isWorldCanonReceipt(receipt)
    ? { ...receipt }
    : { ...receipt, claim_kind: row.kind };
}

function* pageReceipts(db: Database): Generator<Record<string, unknown>> {
  if (!tableExists(db, "canon_receipts")) return;
  for (const row of db.query<CanonReceiptRow, []>("SELECT * FROM canon_receipts ORDER BY COALESCE(at,erased_at), receipt_id").iterate()) {
    yield receiptRecord(row);
  }
}

const CONNECTION_RECOVERY_WARNING = "restored connection history is disconnected and has no connector state; further capture requires supported fresh enrollment with a new source key and fresh consent; retained checkpoints will not resume automatically";

function* pageConnections(db: Database, portableKeys: ReadonlySet<string> = new Set()): Generator<Record<string, unknown>> {
  const disconnectedAt = new Date().toISOString();
  const nullConfig = JSON.parse(NULL_CONNECTION_CONFIG) as unknown;
  for (const row of db.query<ConnectionRow, []>(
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
  for (const row of db.query<CheckpointRow, []>("SELECT * FROM checkpoints ORDER BY connector_id, source_key").iterate()) {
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

function* pageRailCursors(db: Database): Generator<RailCursorRow> {
  yield* db.query<RailCursorRow, []>(
    "SELECT rail, source_key, cursor, updated_at FROM rail_cursors ORDER BY rail, source_key",
  ).iterate();
}

function* pageDeferredInputs(db: Database): Generator<DeferredInputRow> {
  if (!tableExists(db, "extract_deferred_inputs")) return;
  yield* db.query<DeferredInputRow, []>(
    "SELECT event_id,source_key,checked_revision,checked_binding_digest FROM extract_deferred_inputs ORDER BY event_id",
  ).iterate();
}

function* pageOversizedRecords(db: Database): Generator<OversizedRecordRow> {
  if (!tableExists(db, "extract_oversized_records")) return;
  const cols = readSchemaVersion(db) >= 48
    ? "event_id,status,chars,done_utf16,pending_end_utf16,updated_at,replay_operation_id"
    : "event_id,status,chars,done_utf16,pending_end_utf16,updated_at";
  yield* db.query<OversizedRecordRow, []>(
    `SELECT ${cols} FROM extract_oversized_records ORDER BY event_id`,
  ).iterate();
}

function* pendingExtractBatch(db: Database): Generator<ExtractBatchRow> {
  validateDurableExtractStorage(db);
  const rows = db.query<ExtractBatchRow, []>(`SELECT previous_cursor,cursor,drafts,model_ref,created_at,input_ids,integrity,outcome,batch_mode,model_inputs,deferred_inputs
    FROM extract_batches ORDER BY created_at,previous_cursor LIMIT 2`).all();
  if (rows.length > 1) throw new Error("durable extraction batch is corrupt");
  for (const row of rows) {
    extractBatchValues({ ...row });
    yield row;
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
  } finally {
    closeSync(fd);
  }
  chmodSync(path, FILE_MODE);
  return { count, sha256: hasher.digest("hex"), size };
}

function refuseSecrets(value: unknown, path: string): void {
  if (typeof value !== "object" || value === null) return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) refuseSecrets(value[i], path);
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const key in obj) {
    if (!Object.hasOwn(obj, key)) continue;
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error(`backup refused a credential field in ${path}`);
    }
    const nested = obj[key];
    if (typeof nested === "object" && nested !== null) refuseSecrets(nested, path);
  }
}

function verifyEmptyStream(path: string, expected: { sha256: string; size: number }): void {
  const input = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = requireSingleLinkRegularFile(input);
    const probe = Buffer.alloc(1);
    const read = readSync(input, probe);
    requireSingleLinkRegularFile(input);
    if (info.size !== 0 || read !== 0 || expected.sha256 !== EMPTY_SHA256) {
      throw new Error(INVENTORY_CHANGED);
    }
  } finally {
    closeSync(input);
  }
}

const INLINE_JSONL_MAX_BYTES = 4_194_304;

function readVerifiedSmallStream(
  path: string,
  expected: { sha256: string; size: number },
): Buffer {
  const input = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  const hasher = new Bun.CryptoHasher("sha256");
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    requireSingleLinkRegularFile(input);
    const buf = Buffer.alloc(CHUNK);
    let read = readSync(input, buf);
    while (read > 0) {
      if (size + read > expected.size) throw new Error(INVENTORY_CHANGED);
      const copy = Buffer.from(buf.subarray(0, read));
      hasher.update(copy);
      chunks.push(copy);
      size += read;
      read = readSync(input, buf);
    }
    requireSingleLinkRegularFile(input);
  } finally {
    closeSync(input);
  }
  if (size !== expected.size || hasher.digest("hex") !== expected.sha256) {
    throw new Error(INVENTORY_CHANGED);
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, size);
}

function forEachBoundLineFromBuffer(
  data: Buffer,
  maxRowBytes: number,
  onRow: (row: unknown) => void,
): void {
  let offset = 0;
  while (offset < data.byteLength) {
    const newline = data.indexOf(0x0a, offset);
    const end = newline === -1 ? data.byteLength : newline;
    const line = data.subarray(offset, end);
    if (line.byteLength > maxRowBytes) throw new Error("backup record exceeds its byte bound");
    if (line.byteLength > 0) onRow(JSON.parse(FATAL_UTF8.decode(line)));
    if (newline === -1) break;
    offset = newline + 1;
  }
}

function forEachBoundLineFromFile(
  path: string,
  maxRowBytes: number,
  onRow: (row: unknown) => void,
): void {
  const input = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    requireSingleLinkRegularFile(input);
    const buf = Buffer.alloc(CHUNK);
    const parts: Buffer[] = [];
    let pending = 0;
    let read = readSync(input, buf);
    while (read > 0) {
      const chunk = buf.subarray(0, read);
      let offset = 0;
      while (offset < chunk.byteLength) {
        const newline = chunk.indexOf(0x0a, offset);
        const piece = chunk.subarray(offset, newline === -1 ? chunk.byteLength : newline);
        if (pending + piece.byteLength > maxRowBytes) throw new Error("backup record exceeds its byte bound");
        if (newline === -1) {
          if (piece.byteLength > 0) {
            parts.push(Buffer.from(piece));
            pending += piece.byteLength;
          }
          break;
        }
        const line = pending === 0 ? piece : Buffer.concat([...parts, piece], pending + piece.byteLength);
        parts.length = 0;
        pending = 0;
        if (line.byteLength > 0) onRow(JSON.parse(FATAL_UTF8.decode(line)));
        offset = newline + 1;
      }
      read = readSync(input, buf);
    }
    requireSingleLinkRegularFile(input);
    if (pending > maxRowBytes) throw new Error("backup record exceeds its byte bound");
    if (pending > 0) onRow(JSON.parse(FATAL_UTF8.decode(Buffer.concat(parts, pending))));
  } finally {
    closeSync(input);
  }
}

function forEachJsonlRow(
  path: string,
  maxRowBytes: number,
  expected: { sha256: string; size: number },
  onRow: (row: unknown) => void,
): void {
  if (expected.size === 0) {
    verifyEmptyStream(path, expected);
    return;
  }
  if (expected.size <= INLINE_JSONL_MAX_BYTES) {
    const verified = readVerifiedSmallStream(path, expected);
    forEachBoundLineFromBuffer(verified, maxRowBytes, onRow);
    return;
  }
  const spoolDir = mkdtempSync(join(tmpdir(), "kizuki-restore-jsonl-"));
  try {
    chmodSync(spoolDir, DIR_MODE);
    const spool = join(spoolDir, "snapshot.jsonl");
    copyHashed(path, spool, expected, false);
    forEachBoundLineFromFile(spool, maxRowBytes, onRow);
  } finally {
    rmSync(spoolDir, { recursive: true, force: true });
  }
}

function* yieldBoundLinesFromBuffer(data: Buffer, maxRowBytes: number): Generator<unknown> {
  let offset = 0;
  while (offset < data.byteLength) {
    const newline = data.indexOf(0x0a, offset);
    const end = newline === -1 ? data.byteLength : newline;
    const line = data.subarray(offset, end);
    if (line.byteLength > maxRowBytes) throw new Error("backup record exceeds its byte bound");
    if (line.byteLength > 0) yield JSON.parse(FATAL_UTF8.decode(line));
    if (newline === -1) break;
    offset = newline + 1;
  }
}

function* readJsonl(
  path: string,
  maxRowBytes: number,
  expected: { sha256: string; size: number },
): Generator<unknown> {
  if (expected.size === 0) {
    verifyEmptyStream(path, expected);
    return;
  }
  if (expected.size <= INLINE_JSONL_MAX_BYTES) {
    // Small streams are digest-verified directly into immutable RAM chunks, avoiding temp spool I/O and TOCTOU.
    const verified = readVerifiedSmallStream(path, expected);
    yield* yieldBoundLinesFromBuffer(verified, maxRowBytes);
    return;
  }
  // Digest-bind larger streams onto a private owner-only scratch spool, then parse only that snapshot.
  const spoolDir = mkdtempSync(join(tmpdir(), "kizuki-restore-jsonl-"));
  try {
    chmodSync(spoolDir, DIR_MODE);
    const spool = join(spoolDir, "snapshot.jsonl");
    copyHashed(path, spool, expected, false);
    yield* readBoundLines(spool, maxRowBytes);
  } finally {
    rmSync(spoolDir, { recursive: true, force: true });
  }
}

function* readBoundLines(path: string, maxRowBytes: number): Generator<unknown> {
  const input = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    requireSingleLinkRegularFile(input);
    const buf = Buffer.alloc(CHUNK);
    const parts: Buffer[] = [];
    let pending = 0;
    let read = readSync(input, buf);
    while (read > 0) {
      const chunk = buf.subarray(0, read);
      let offset = 0;
      while (offset < chunk.byteLength) {
        const newline = chunk.indexOf(0x0a, offset);
        const piece = chunk.subarray(offset, newline === -1 ? chunk.byteLength : newline);
        if (pending + piece.byteLength > maxRowBytes) throw new Error("backup record exceeds its byte bound");
        if (newline === -1) {
          if (piece.byteLength > 0) {
            parts.push(Buffer.from(piece));
            pending += piece.byteLength;
          }
          break;
        }
        const line = pending === 0 ? piece : Buffer.concat([...parts, piece], pending + piece.byteLength);
        parts.length = 0;
        pending = 0;
        if (line.byteLength > 0) yield JSON.parse(FATAL_UTF8.decode(line));
        offset = newline + 1;
      }
      read = readSync(input, buf);
    }
    requireSingleLinkRegularFile(input);
    if (pending > maxRowBytes) throw new Error("backup record exceeds its byte bound");
    if (pending > 0) yield JSON.parse(FATAL_UTF8.decode(Buffer.concat(parts, pending)));
  } finally {
    closeSync(input);
  }
}

function trackFile(
  files: Record<string, ExportManifestEntry>,
  relativePath: string,
  count: number,
  hashed: { sha256: string; size: number },
): void {
  files[relativePath] = {
    count,
    sha256: hashed.sha256,
    size: hashed.size,
    mode: FILE_MODE,
  };
}

function sortedFiles(
  files: Record<string, ExportManifestEntry>,
): Record<string, ExportManifestEntry> {
  const sorted: Record<string, ExportManifestEntry> = {};
  for (const key of Object.keys(files).sort(compareCodeUnits)) {
    const entry = files[key];
    if (entry !== undefined) sorted[key] = entry;
  }
  return sorted;
}

function unsignedManifest(
  manifest: Omit<ExportManifest, "manifest_sha256">,
): Omit<ExportManifest, "manifest_sha256"> {
  return {
    schema: manifest.schema,
    vault_id: manifest.vault_id,
    created_at: manifest.created_at,
    schema_versions: manifest.schema_versions,
    snapshot: manifest.snapshot,
    complete: manifest.complete,
    files: sortedFiles(manifest.files),
  };
}

function manifestBytes(
  manifest: Omit<ExportManifest, "manifest_sha256">,
): Uint8Array {
  return Buffer.from(`${JSON.stringify(unsignedManifest(manifest), null, 2)}\n`);
}

function signManifest(
  manifest: Omit<ExportManifest, "manifest_sha256">,
): ExportManifest {
  const bytes = manifestBytes(manifest);
  return {
    ...unsignedManifest(manifest),
    manifest_sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
  };
}

function snapshotOf(db: Database): BackupSnapshot {
  const last = db
    .query<
      { event_id: string; accepted_at: string },
      []
    >("SELECT event_id, accepted_at FROM events ORDER BY accepted_at DESC, event_id DESC LIMIT 1")
    .get();
  const event_count =
    db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM events").get()
      ?.count ?? 0;
  return {
    last_event_id: last?.event_id ?? null,
    last_accepted_at: last?.accepted_at ?? null,
    event_count,
  };
}

function hashBuffer(bytes: Uint8Array): { sha256: string; size: number } {
  return {
    sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
    size: bytes.byteLength,
  };
}

function writeStream(
  outDir: string,
  relativePath: string,
  rows: Iterable<unknown>,
  files: Record<string, ExportManifestEntry>,
  signal?: AbortSignal,
  syncBatch?: StagingSyncBatch,
): void {
  const path = join(outDir, relativePath);
  const written = writeJsonl(path, rows, signal, syncBatch);
  trackFile(files, relativePath, written.count, written);
}

export function exportVault(
  db: Database,
  vaultPath: string,
  outDir: string,
  options: ExportOptions = {},
): ExportManifest {
  assertExportTransactionAvailable(db);
  const target = Object.freeze({ db, vault_path: resolve(vaultPath) });
  const destination = resolve(outDir);
  const { signal, onProgress } = options;
  const portableLocal = capturePortableAdapter(options.portableLocal);
  if (onProgress !== undefined && typeof onProgress !== "function") throw new TypeError("export progress listener must be a function");
  const captured = Object.freeze({ ...(portableLocal === undefined ? {} : { portableLocal }), ...(signal === undefined ? {} : { signal }), ...(onProgress === undefined ? {} : { onProgress }) });
  throwIfAborted(signal);
  assertExportTransactionAvailable(db);
  // Preserve early recovery refusals before callbacks, path access or staging.
  // Authoritative admission is repeated inside both owned transactions below.
  const sourceGrants: SourceGrantCache = { epoch: 0, grants: new Map() };
  assertSourceExport(db, sourceGrants); assertNoPendingPurgeExport(db);
  assertSeparated(target.vault_path, destination);
  const source = openExportSource(db, target.vault_path);
  const publication: { synced: boolean; error: OwnedDirectoryPublicationError | null } = { synced: false, error: null };
  let result: ExportManifest | undefined;
  let failed = false;
  let failure: unknown;
  try {
    result = withVaultMutationSync(target, scope => {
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
  assertExportTransactionAvailable(db);
  source.assertCurrent();
  throwIfAborted(options.signal);
  prepareDestination(destination);
  const parent = dirname(destination);
  mkdirPrivate(parent);
  const directory = openOwnedDirectory(parent);
  const destinationName = basenameSafe(destination);
  const stagingName = `${destinationName}${STAGING_MARK}${ulid()}.partial`;
  const staging = join(parent, stagingName);
  let stagingIdentity: OwnedDirectoryIdentity | undefined;
  let staged: OwnedDirectory | undefined;
  let published = false;
  let publicationUncertain = false;
  let portable: ReturnType<typeof capturePortableLocal>;
  try {
    const destinationIdentity = directory.childIdentity(destinationName);
    stagingIdentity = directory.createStaging(stagingName);
    staged = openOwnedDirectory(staging);
    const syncBatch = new StagingSyncBatch(staging);
    writePrivateFile(join(staging, INCOMPLETE), Buffer.from("incomplete\n"), syncBatch);
    const marker = staged.inspect([INCOMPLETE]);
    if (marker === null || !Number.isSafeInteger(marker.dev) || !Number.isSafeInteger(marker.ino)) throw new Error("export staging identity unavailable");
    const markerIdentity = { dev: BigInt(marker.dev), ino: BigInt(marker.ino) };

    const notify = (label: string): void => {
      assertExportTransactionAvailable(db);
      options.onProgress?.(label);
      // A listener may leave a transaction open; never inherit it as a savepoint.
      assertExportTransactionAvailable(db);
      assertCanonUnchanged();
      assertSourceExport(db, sourceGrants);
      throwIfAborted(options.signal);
      source.assertCurrent(); staged!.assertCurrent(); directory.assertCurrent();
    };
    notify("staging");
    let preview: { bytes: Buffer; epoch: number } | undefined;
    if (options.onProgress !== undefined) {
      assertExportTransactionAvailable(db);
      preview = db.transaction(() => {
        source.assertCurrent(); assertSourceExport(db, sourceGrants); assertNoPendingPurgeExport(db);
        return { bytes: Buffer.from(`${JSON.stringify(vaultInventory(db, vaultPath), null, 2)}\n`), epoch: sourcePolicyEpoch(db) };
      }).immediate();
      writePrivateFile(join(staging, EXPORT_INVENTORY), preview.bytes, syncBatch);
      notify("inventory");
    }

    assertExportTransactionAvailable(db);
    const capture = db.transaction(() => {
      source.assertCurrent(); staged!.assertCurrent();
      throwIfAborted(options.signal);
      assertSourceExport(db, sourceGrants); assertNoPendingPurgeExport(db);
      portable = capturePortableLocal(db, vaultPath, options.portableLocal);
      const sourceEpoch = sourcePolicyEpoch(db);
      if (preview !== undefined && preview.epoch !== sourceEpoch) throw new Error("source authorization changed during export");
      const identity = vaultIdentity(source);
      const schema = supportedSchemaVersions(ledgerSchemaVersion(db));
      const schemaCookie = sqliteSchemaCookie(db);
      const inventory = vaultInventory(db, vaultPath);
      const inventoryBytes = Buffer.from(`${JSON.stringify(inventory, null, 2)}\n`);
      if (preview !== undefined && !preview.bytes.equals(inventoryBytes)) throw new Error("export inventory file changed before capture");
      const files: Record<string, ExportManifestEntry> = {};
      const canonLimits = loadCanonLimits(vaultPath);
      const canonLimitsBytes = Buffer.from(`${JSON.stringify(canonLimits)}\n`);
      writePrivateFile(join(staging, CANON_LIMITS_BACKUP), canonLimitsBytes, syncBatch);
      trackFile(files, CANON_LIMITS_BACKUP, 1, hashBuffer(canonLimitsBytes));
      if (preview === undefined) writePrivateFile(join(staging, EXPORT_INVENTORY), inventoryBytes, syncBatch);
      trackFile(files, EXPORT_INVENTORY, 1, preview === undefined ? hashBuffer(inventoryBytes) : hashFile(join(staging, EXPORT_INVENTORY)));
      const copyBuf = Buffer.alloc(CHUNK);
      for (const entry of inventory.files) {
        throwIfAborted(options.signal);
        const destFile = join(staging, "vault", entry.path);
        trackFile(files, `vault/${entry.path}`, 1, copyHashed(join(vaultPath, entry.path), destFile, entry, syncBatch, copyBuf));
      }
      const snapshot = snapshotOf(db);
      assertMachineBodyBindings(db);
      const emit = (relativePath: string, rows: Iterable<unknown>): void =>
        writeStream(staging, relativePath, rows, files, options.signal, syncBatch);
      emit("ledger/events.jsonl", pageValidatedEvents(db, snapshot));
      emit("ledger/event_purges.jsonl", pagePurges(db));
      emit("ledger/event_purge_proofs.jsonl", pagePurgeProofs(db));
      for (const table of SOURCE_BACKUP_TABLES) emit(`ledger/${table}.jsonl`, sourcePolicyRows(db, table));
      for (const table of PURGE_HISTORY_TABLES) emit(`ledger/${table}.jsonl`, purgeHistoryRows(db, table));
      emit("claims/claims.jsonl", pageClaims(db));
      emit("claims/supersessions.jsonl", pageSupersessions(db));
      emit("claims/bindings.jsonl", pageBindings(db));
      assertWorldState(db);
      for (const table of exportedWorldTables(schema.ledger)) {
        if (!tableExists(db, table.name)) throw new Error("world storage migration required");
        emit(worldStream(table.name), db.query(`SELECT * FROM ${table.name} ORDER BY ${table.columns.join(",")}`).iterate());
      }
      emit(CLAIM_V2_SEMANTICS_BACKUP, pageClaimV2Semantics(db));
      emit(CLAIM_V2_SUPPORT_BACKUP, pageClaimV2Support(db));
      emit(CLAIM_V2_SUPPORT_EVENTS_BACKUP, pageClaimV2SupportEvents(db));
      emit("claims/identity_links.jsonl", pageIdentityLinks(db));
      emit("ledger/connector_sensitivity.jsonl", pageConnectorSensitivity(db));
      assertTypedCanonReceipts(db, join(staging, "vault"), canonLimits);
      emit("canon/receipts.jsonl", pageReceipts(db));
      if (schema.ledger >= 20) {
        emit(SOURCE_SURVIVOR_LINEAGE_BACKUP, sourceSurvivorLineageExportRows(db));
      }
      emit(MACHINE_BYTE_INTENTS_BACKUP, pageMachineByteIntents(db));
      emit("connections.jsonl", pageConnections(db, new Set(portable?.records.map(row => row.source_key))));
      if (portable !== undefined) emit(PORTABLE_LOCAL_STREAM, portable.records);
      emit("checkpoints.jsonl", pageCheckpoints(db));
      emit(RAIL_CURSORS_BACKUP, pageRailCursors(db));
      emit("serve/extract-deferred-inputs.jsonl", pageDeferredInputs(db));
      emit(EXTRACT_BATCH_BACKUP, pendingExtractBatch(db));
      validateExtractReplayLineage(db);
      validateSourceBackfillBackup(db);
      for (const spec of EXTRACT_REPLAY_BACKUPS) emit(spec.path, extractReplayBackupRows(db, spec));
      for (const spec of SOURCE_BACKFILL_BACKUPS) emit(spec.path, sourceBackfillBackupRows(db, spec));
      emit(OVERSIZED_RECORDS_BACKUP, pageOversizedRecords(db));

      if ((files["ledger/events.jsonl"]?.count ?? 0) !== snapshot.event_count) {
        throw new Error("export event stream drifted from the snapshot");
      }
      source.assertCurrent();
      assertSourceExport(db, sourceGrants); assertNoPendingPurgeExport(db);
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
    // Recheck per-file admission around callbacks when a listener exists.
    // Phase and publication checks still revalidate the sealed capture below.
    if (options.onProgress !== undefined) {
      for (let file = 0; file < capture.vaultFiles; file += 1) notify("vault");
    }
    for (const phase of ["ledger", "claims", "receipts"]) notify(phase);

    assertExportTransactionAvailable(db);
    return db.transaction(() => {
      staged!.assertCurrent(); directory.assertCurrent();
      portable?.check();
      verifyFiles(staging, manifest);
      // Publication must satisfy the same bounded consumer, including the
      // connection/grant streams that accompany the optional local records.
      const stagedPortable = readPortableBackup(staging, manifest, options.portableLocal);
      stagedPortable?.close();
      const stagedManifest = readFileSyncNoFollow(join(staging, "manifest.json"), manifestContent.length);
      if (!manifestContent.equals(stagedManifest)) throw new Error("export staged manifest changed");
      throwIfAborted(options.signal);
      source.assertCurrent();
      assertSourceExport(db, sourceGrants); assertNoPendingPurgeExport(db);
      assertCanonUnchanged();
      if (sourcePolicyEpoch(db) !== capture.sourceEpoch) throw new Error("source authorization changed during export");
      if (ledgerSchemaVersion(db) !== manifest.schema_versions.ledger || sqliteSchemaCookie(db) !== capture.schemaCookie) throw new Error("export schema identity changed");
      if (!sameBytes(vaultIdentity(source).bytes, capture.identity.bytes)) throw new Error("export vault identity changed");
      prepareDestination(destination);
      staged!.removeTree(INCOMPLETE, markerIdentity);
      // No callback separates the fresh admission/identity checks and publication.
      try {
        directory.publishStaging(stagingName, stagingIdentity!, destinationName, destinationIdentity);
        published = true;
        publication.synced = true;
      } catch (error) {
        if (error instanceof OwnedDirectoryPublicationError) {
          published = error.publication === "published";
          publicationUncertain = !error.cleanup_safe;
        } else publicationUncertain = true;
        throw error;
      }
      return manifest;
    }).immediate();
  } catch (error) {
    if (error instanceof OwnedDirectoryPublicationError) publication.error = error;
    if (!published && !publicationUncertain && stagingIdentity !== undefined) {
      try { directory.removeTree(stagingName, stagingIdentity); }
      catch (cleanup) { throw new AggregateError([error, cleanup], "export failed; owned staging cleanup is incomplete"); }
    }
    throw error;
  } finally { try { portable?.close(); } finally { staged?.close(); directory.close(); } }
}

function readFileSyncNoFollow(path: string, maxBytes: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = requireSingleLinkRegularFile(fd);
    if (info.size !== maxBytes || (info.mode & 0o777) !== FILE_MODE) throw new Error("export staged manifest changed");
    const bytes = Buffer.alloc(maxBytes);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) throw new Error("export staged manifest changed");
      offset += count;
    }
    const after = requireSingleLinkRegularFile(fd);
    if (after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) throw new Error("export staged manifest changed");
    return bytes;
  } finally { closeSync(fd); }
}

function basenameSafe(path: string): string {
  const name = path.split(sep).pop();
  return name === undefined || name.length === 0 ? "backup" : name;
}

function verifyFiles(root: string, manifest: ExportManifest): void {
  assertBackupFormat(manifest);
  hasPurgeHistory(manifest);
  const expectedHash = signManifest({
    schema: manifest.schema,
    vault_id: manifest.vault_id,
    created_at: manifest.created_at,
    schema_versions: manifest.schema_versions,
    snapshot: manifest.snapshot,
    complete: manifest.complete,
    files: manifest.files,
  }).manifest_sha256;
  if (manifest.manifest_sha256 !== expectedHash) {
    throw new Error("backup manifest hash does not match");
  }
  if (manifest.schema_versions.serve >= 8) {
    if (manifest.files["serve/extract-deferred-inputs.jsonl"] === undefined) {
      throw new Error("backup deferred extraction stream is missing");
    }
    const batches = manifest.files[EXTRACT_BATCH_BACKUP];
    if (batches === undefined) throw new Error("backup durable extraction stream is missing");
    if (!Number.isSafeInteger(batches.count) || batches.count < 0 || batches.count > 1 ||
        !Number.isSafeInteger(batches.size) || batches.size < 0 || batches.size > MAX_EXTRACT_BATCH_BACKUP_BYTES) {
      throw new Error("backup durable extraction stream exceeds its bound");
    }
  }
  if (manifest.schema_versions.ledger >= EXTRACT_REPLAY_SCHEMA_VERSION && EXTRACT_REPLAY_BACKUPS.some(spec => spec.table !== "run_receipts" && manifest.files[spec.path] === undefined)) {
    throw new Error("backup extraction replay streams are missing");
  }
  if (manifest.schema_versions.ledger >= SOURCE_BACKFILL_SCHEMA_VERSION && SOURCE_BACKFILL_BACKUPS.some(spec => manifest.files[spec.path] === undefined)) {
    throw new Error("backup source backfill streams are missing");
  }
  if (manifest.schema_versions.serve >= 9 && manifest.files[OVERSIZED_RECORDS_BACKUP] === undefined) {
    throw new Error("backup oversized extraction stream is missing");
  }
  const identities = manifest.files[IDENTITY_BACKUP];
  if (manifest.schema === BACKUP_SCHEMA && identities === undefined) {
    throw new Error("backup legacy identity stream is missing");
  }
  if (identities !== undefined &&
      (!Number.isSafeInteger(identities.count) || identities.count < 0 || identities.count > LEGACY_IDENTITY_SCAN_MAX_ROWS ||
       !Number.isSafeInteger(identities.size) || identities.size < 0 || identities.size > MAX_IDENTITY_BACKUP_BYTES)) {
    throw new Error("backup legacy identity stream exceeds its bound");
  }
  const intents = manifest.files[MACHINE_BYTE_INTENTS_BACKUP];
  if (manifest.schema !== LEGACY_BACKUP_SCHEMA && intents === undefined) {
    throw new Error("backup machine-byte intent stream is missing");
  }
  if (manifest.schema === LEGACY_BACKUP_SCHEMA && intents !== undefined) {
    throw new Error("legacy backup must not include machine-byte intents");
  }
  if (manifest.schema !== LEGACY_BACKUP_SCHEMA && manifest.schema_versions.ledger >= 17 &&
      manifest.files[RAIL_CURSORS_BACKUP] === undefined) {
    throw new Error("backup extract rail cursor stream is missing");
  }
  const lineage = manifest.files[SOURCE_SURVIVOR_LINEAGE_BACKUP];
  if (manifest.schema !== BACKUP_SCHEMA && lineage !== undefined) {
    throw new Error("legacy backup must not include source-survivor lineage");
  }
  if (manifest.schema === BACKUP_SCHEMA && manifest.schema_versions.ledger >= 20) {
    if (lineage === undefined) throw new Error("backup source-survivor lineage stream is missing");
    if (!Number.isSafeInteger(lineage.count) || lineage.count < 0 || lineage.count > MAX_SOURCE_SURVIVOR_LINEAGE_ROWS ||
        !Number.isSafeInteger(lineage.size) || lineage.size < 0) {
      throw new Error("backup source-survivor lineage stream exceeds its bound");
    }
  }
  if (manifest.schema === BACKUP_SCHEMA && manifest.schema_versions.ledger < 20 && lineage !== undefined) {
    throw new Error("backup source-survivor lineage stream is incompatible with this ledger version");
  }
  const sharedHashBuf = Buffer.alloc(CHUNK);
  for (const key of Object.keys(manifest.files).sort(compareCodeUnits)) {
    const entry = manifest.files[key];
    if (entry === undefined) continue;
    const parts = splitBackupPath(key);
    if (key === PORTABLE_LOCAL_STREAM) {
      if (entry.mode !== FILE_MODE) throw new Error("portable_local_invalid");
      const hashed = hashPortableLocal(root);
      if (hashed.sha256 !== entry.sha256 || hashed.size !== entry.size) throw new Error(`backup file hash mismatch: ${key}`);
      continue;
    }
    if (parts[0] === "vault" && parts.some(isControlDir)) {
      throw new Error(`backup must not include the control directory: ${key}`);
    }
    const path = pathUnder(root, parts);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info === undefined || info.isSymbolicLink()) {
      throw new Error(`backup file is missing: ${key}`);
    }
    if ((info.mode & 0o777) !== FILE_MODE) {
      throw new Error(`backup file is not owner-only: ${key}`);
    }
    const hashed = hashFile(path, sharedHashBuf);
    if (hashed.sha256 !== entry.sha256 || hashed.size !== entry.size) {
      throw new Error(`backup file hash mismatch: ${key}`);
    }
  }
}

function assertComplete(root: string, manifest: ExportManifest): void {
  if (manifest.complete !== true) {
    throw new Error("backup manifest is not complete");
  }
  if (existsSync(join(root, INCOMPLETE))) {
    throw new Error("backup is marked incomplete");
  }
}

function readTextFile(path: string): string {
  const fd = openSync(path, "r");
  const chunks: Buffer[] = [];
  try {
    const buf = Buffer.alloc(CHUNK);
    let read = readSync(fd, buf);
    while (read > 0) {
      chunks.push(Buffer.from(buf.subarray(0, read)));
      read = readSync(fd, buf);
    }
  } finally {
    closeSync(fd);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function readManifest(backupDir: string): ExportManifest {
  const path = join(backupDir, "manifest.json");
  if (!existsSync(path)) throw new Error("backup manifest is missing");
  const manifest = JSON.parse(readTextFile(path)) as ExportManifest;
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
  // Ledger17 adds explicit rail cursors; ledger16 keeps them in checkpoints.
  // Ledger18 adds local enrollment custody. Ledger19 adds purge batches;
  // their completed history is optional in older v3 backups. Pending work is refused.
  // Ledger20 adds source-survivor lineage. Ledger21 adds nonportable recovery
  // payload and a local read generation: current v3 exports require no pending
  // intent/projection and restore an empty recovery state. No journal is copied.
  // Ledger22 adds event_purge_proofs beside existing event_purges rows.
  // Ledger23 adds sticky checkpoint backfill_complete; omitted rows restore as 0.
  // Ledger24 adds optional event-only selector_kind on proofs; omitted rows restore as NULL.
  // Ledger25 adds independent checkpoint backfill_cursor and sync_cursor; omitted rows restore as NULL.
  // Ledger26 widens selector_kind to event|connector; omitted and compound rows restore as NULL.
  // Ledger27 widens selector_kind to event|connector|record; omitted and compound rows restore as NULL.
  // Ledger28 widens selector_kind to event|connector|record|source; omitted and compound rows restore as NULL.
  // Ledger28 also stores proof_digest on event_purges. Omitted digests bind currently stored
  // proof bytes as a restore baseline, not retroactive authentication. Mismatched explicit
  // digests are refused.
  // Ledger29 widens selector_kind to event|connector|record|source|subject for namespaced
  // subject selectors. Bare subject ids remain refused and unrecorded. Compound rows restore as NULL.
  // Ledger30 records event+connector compound selector_kind. Other compounds restore as NULL.
  // Ledger31 adds the claim/v2 semantic and support tables (RFC 0003 B1b), which
  // `commitClaimV2` fills (B1c). A v3 backup at 31 therefore streams them beside
  // claims/claims.jsonl and restores them in foreign-key order. Backups written
  // before those files existed name none of them and restore empty tables.
  // Ledger32 and later world tables are table-driven (world/tables/registry.ts):
  // authority and bookkeeping tables stream a file when their `since` is at or
  // below the backup's ledger, and derived and cache tables never stream.
  // Ledger21 is the first v3-only version; every version up to the current
  // ledger is accepted, and a newer one is refused.
  if (manifest.schema === BACKUP_SCHEMA && versions.ledger > LEDGER_SCHEMA_VERSION) {
    throw new Error(`backup ledger schema ${versions.ledger} is newer than ${LEDGER_SCHEMA_VERSION}`);
  }
  if ((manifest.schema === BACKUP_SCHEMA || manifest.schema === V2_BACKUP_SCHEMA) &&
      !(versions.ledger >= 16 && versions.ledger <= 20) &&
      !(manifest.schema === BACKUP_SCHEMA && versions.ledger >= 21)) {
    throw new Error("current backup ledger schema is invalid");
  }
  if (manifest.schema === LEGACY_BACKUP_SCHEMA && (versions.ledger < 1 || versions.ledger > 15)) {
    throw new Error("legacy backup ledger schema is invalid");
  }
  // Ledger33/canon5 is the first discriminated retained/erased receipt stream.
  if (!Number.isSafeInteger(versions.canon) || versions.canon < 0 || versions.canon > CANON_SCHEMA_VERSION ||
      (versions.ledger >= 33 ? versions.canon !== 5 : versions.canon >= 5)) {
    throw new Error("backup canon schema is incompatible with its ledger");
  }
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`backup row is not an object in ${path}`);
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`${field}: must be a string`);
  return value;
}

function asStringOrNull(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  return asString(value, field);
}

function asNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${field}: must be a number`);
  }
  return value;
}

const INSERT_EVENT_SQL = `INSERT INTO events (
       event_id, connector_id, source_record_id, kind, occurred_at, observed_at,
       text, subjects, sensitivity_hint, deleted, attachments, metadata,
       content_hash, content_hash_version, text_hash, origin, accepted_at,
       origin_binding_version, origin_binding_kind, origin_binding
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

function insertEvent(
  stmt: ReturnType<Database["prepare"]>,
  raw: Record<string, unknown>,
  format: "legacy" | "current",
  deferredOrigins?: string[],
): void {
  const { event, accepted_at } = backupEventRecord(raw, format);
  if (format === "current" && "origin_binding_kind" in event) {
    if (event.origin_binding_kind === "capture") {
      if (event.origin_binding !== computeOriginBinding(event, accepted_at, "capture", null)) {
        throw new EventRecordError();
      }
    } else if (event.origin_binding_kind === "native") {
      deferredOrigins?.push(event.event_id);
    } else if (event.origin_binding !== computeOriginBinding(event, accepted_at, event.origin_binding_kind, null)) {
      deferredOrigins?.push(event.event_id);
    }
  }
  stmt.run(
    event.event_id,
    event.connector_id,
    event.source_record_id,
    event.kind,
    event.occurred_at,
    event.observed_at,
    event.text,
    JSON.stringify(event.subjects),
    event.sensitivity_hint ?? null,
    event.deleted ? 1 : 0,
    JSON.stringify(event.attachments),
    JSON.stringify(event.metadata),
    event.content_hash,
    event.content_hash_version,
    event.text_hash,
    event.origin,
    accepted_at,
    "origin_binding_version" in event ? event.origin_binding_version : 0,
    "origin_binding_kind" in event ? event.origin_binding_kind : "",
    "origin_binding" in event ? event.origin_binding : "",
  );
}

const CLAIM_CONTENT_HASH = /^[0-9a-f]{64}$/;

function insertPurge(db: Database, raw: Record<string, unknown>): void {
  let digest: string | null = null;
  if (raw.proof_digest !== undefined && raw.proof_digest !== null) {
    digest = asString(raw.proof_digest, "proof_digest");
    if (!CLAIM_CONTENT_HASH.test(digest)) throw new Error("proof_digest: must be a sha256 hex digest");
  }
  db.query(
    `INSERT INTO event_purges
       (receipt_id, event_id, connector_id, reason, purged_at, proof_digest)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    asString(raw.receipt_id, "receipt_id"),
    asString(raw.event_id, "event_id"),
    asString(raw.connector_id, "connector_id"),
    asString(raw.reason, "reason"),
    asString(raw.purged_at, "purged_at"),
    digest,
  );
}

function insertPurgeProof(db: Database, raw: Record<string, unknown>): void {
  const hash = asString(raw.content_hash, "content_hash");
  if (!CLAIM_CONTENT_HASH.test(hash)) throw new Error("content_hash: must be a sha256 hex digest");
  const sourceRecordId = asString(raw.source_record_id, "source_record_id");
  const sourceRecordIdBytes = Buffer.byteLength(sourceRecordId, "utf8");
  if (sourceRecordIdBytes < 1 || sourceRecordIdBytes > EVENT_LIMITS.sourceRecordIdBytes) {
    throw new Error("source_record_id: invalid length");
  }
  const selectorKind = raw.selector_kind;
  if (
    selectorKind !== undefined &&
    selectorKind !== null &&
    selectorKind !== "event" &&
    selectorKind !== "connector" &&
    selectorKind !== "record" &&
    selectorKind !== "source" &&
    selectorKind !== "subject" &&
    selectorKind !== "event+connector"
  ) {
    throw new Error("selector_kind: must be event, connector, record, source, subject, event+connector, or omitted");
  }
  db.query(
    `INSERT INTO event_purge_proofs (receipt_id, content_hash, source_record_id, selector_kind)
     VALUES (?, ?, ?, ?)`,
  ).run(
    asString(raw.receipt_id, "receipt_id"),
    hash,
    sourceRecordId,
    selectorKind === "event" || selectorKind === "connector" || selectorKind === "record" || selectorKind === "source" || selectorKind === "subject" || selectorKind === "event+connector"
      ? selectorKind
      : null,
  );
}

function restoreClaimContentHash(raw: Record<string, unknown>): string {
  if(raw.is_world_typed===1) {
    if(raw.content_hash!=="") throw new Error("typed claim cannot carry a legacy content signature");
    return "";
  }
  const recorded = raw.content_hash;
  if (typeof recorded === "string" && CLAIM_CONTENT_HASH.test(recorded)) {
    return recorded;
  }
  const producer = asString(raw.producer, "producer");
  return contentSignature({
    kind: asString(raw.kind, "kind"),
    target: asStringOrNull(raw.target, "target"),
    body: asString(raw.body, "body"),
    frontmatter: isPlainObject(raw.frontmatter) ? raw.frontmatter : {},
    subjects:
      Array.isArray(raw.subjects) && raw.subjects.every((item) => typeof item === "string")
        ? raw.subjects
        : [],
    producer: isProducer(producer) ? canonicalizeProducer(producer) : producer,
    confidence: asNumber(raw.confidence, "confidence"),
    claim_key: asStringOrNull(raw.claim_key, "claim_key"),
  });
}

const RESTORE_STAGE_DIRS = [
  "entities",
  "facts",
  "events",
  "sources",
  "dashboards",
  "archive",
  CONTROL_DIR,
  join(CONTROL_DIR, "connections"),
  join(CONTROL_DIR, "receipts"),
  join(CONTROL_DIR, "models"),
  join(CONTROL_DIR, "exports"),
  join(CONTROL_DIR, "retrieval"),
  join(CONTROL_DIR, "retrieval", "kizuki.retrieval.fts5"),
] as const;

let cachedEmptyLedgerTemplate: Uint8Array | null = null;

/**
 * Serialized canonical empty ledger image with WAL format header bytes (2, 2).
 * Avoids re-running all schema migrations with ext4 fsyncs on every restore while
 * still opening through canonical `openLedger(dbPath)` and refreshing timestamps.
 */
function getEmptyLedgerTemplate(): Uint8Array {
  if (cachedEmptyLedgerTemplate !== null) return cachedEmptyLedgerTemplate;
  const mem = openLedger(":memory:");
  try {
    const bytes = new Uint8Array(mem.serialize());
    // SQLite header offsets 18 and 19 store file format write/read version (2 = WAL).
    bytes[18] = 2;
    bytes[19] = 2;
    cachedEmptyLedgerTemplate = bytes;
    return bytes;
  } finally {
    mem.close();
  }
}

const COMPAT_PROPOSAL_INDEXES = [
  "proposals_signature",
  "proposals_by_content_hash",
  "claims_by_content_hash",
  "claims_idempotency",
  "claims_signature_idempotency",
] as const;

function hasCompatProposalIndexes(db: Database): boolean {
  if (!tableExists(db, "proposals")) return false;
  const rows = db
    .query<{ name: string }, string[]>(
      `SELECT name FROM sqlite_master WHERE type='index' AND name IN (${COMPAT_PROPOSAL_INDEXES.map(() => "?").join(",")})`,
    )
    .all(...COMPAT_PROPOSAL_INDEXES);
  return rows.length === COMPAT_PROPOSAL_INDEXES.length;
}

/**
 * Fast-path compat proposals projection for clean current backups whose legacy
 * claims already carry distinct 64-hex content signatures. Any omitted hash,
 * active-signature collision, or older backup falls back to full `syncCompatProposals`.
 */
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

const INSERT_CLAIM_SQL = `INSERT INTO claims
       (claim_id, kind, target, body, frontmatter, provenance, subjects,
        producer, confidence, status, created_at, body_hash,
        subject, predicate, object, polarity, claim_key, authority,
        sensitivity, taint, model_ref, valid_from, valid_to, asserted_at,
        retracted_at, superseded_by, receipt_id, corroboration, last_confirmed_at,
        content_hash, is_world_typed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

function insertClaimRow(stmt: ReturnType<Database["prepare"]>, raw: Record<string, unknown>): void {
  stmt.run(
    asString(raw.claim_id, "claim_id"),
    asString(raw.kind, "kind"),
    asStringOrNull(raw.target, "target"),
    asString(raw.body, "body"),
    JSON.stringify(raw.frontmatter ?? {}),
    JSON.stringify(raw.provenance ?? []),
    JSON.stringify(raw.subjects ?? []),
    asString(raw.producer, "producer"),
    asNumber(raw.confidence, "confidence"),
    asString(raw.status, "status"),
    asString(raw.created_at, "created_at"),
    asString(raw.body_hash, "body_hash"),
    asStringOrNull(raw.subject, "subject"),
    asStringOrNull(raw.predicate, "predicate"),
    asStringOrNull(raw.object, "object"),
    asString(raw.polarity ?? "positive", "polarity"),
    asStringOrNull(raw.claim_key, "claim_key"),
    asString(raw.authority ?? "connector_evidence", "authority"),
    asStringOrNull(raw.sensitivity, "sensitivity"),
    asString(raw.taint ?? "quoted", "taint"),
    asStringOrNull(raw.model_ref, "model_ref"),
    asString(raw.valid_from ?? "", "valid_from"),
    asStringOrNull(raw.valid_to, "valid_to"),
    asString(raw.asserted_at ?? "", "asserted_at"),
    asStringOrNull(raw.retracted_at, "retracted_at"),
    asStringOrNull(raw.superseded_by, "superseded_by"),
    asStringOrNull(raw.receipt_id, "receipt_id"),
    asNumber(raw.corroboration ?? 1, "corroboration"),
    asStringOrNull(raw.last_confirmed_at, "last_confirmed_at"),
    restoreClaimContentHash(raw),
    asNumber(raw.is_world_typed ?? 0, "is_world_typed"),
  );
}

function insertSupersession(db: Database, raw: Record<string, unknown>): void {
  db.query(
    `INSERT INTO claim_supersessions
       (winner, loser, rule, prior_valid_to, receipt_id, at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    asString(raw.winner, "winner"),
    asString(raw.loser, "loser"),
    asString(raw.rule, "rule"),
    asStringOrNull(raw.prior_valid_to, "prior_valid_to"),
    asString(raw.receipt_id, "receipt_id"),
    asString(raw.at, "at"),
  );
}

function insertBinding(db: Database, raw: Record<string, unknown>): void {
  db.query(
    `INSERT INTO claim_bindings (claim_key, page_id, bound_at) VALUES (?, ?, ?)`,
  ).run(
    asString(raw.claim_key, "claim_key"),
    asString(raw.page_id, "page_id"),
    asString(raw.bound_at, "bound_at"),
  );
}

function insertClaimV2Semantic(db: Database, raw: Record<string, unknown>): void {
  db.query(
    `INSERT INTO claim_v2_semantics
       (claim_id, semantic_key, schema, discriminator, subject_kind, subject_id,
        predicate, object_kind, polarity, temporal_basis, valid_from, valid_to, payload)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    asString(raw.claim_id, "claim_id"),
    asString(raw.semantic_key, "semantic_key"),
    asString(raw.schema, "schema"),
    asString(raw.discriminator, "discriminator"),
    asStringOrNull(raw.subject_kind, "subject_kind"),
    asStringOrNull(raw.subject_id, "subject_id"),
    asStringOrNull(raw.predicate, "predicate"),
    asStringOrNull(raw.object_kind, "object_kind"),
    asStringOrNull(raw.polarity, "polarity"),
    asStringOrNull(raw.temporal_basis, "temporal_basis"),
    asStringOrNull(raw.valid_from, "valid_from"),
    asStringOrNull(raw.valid_to, "valid_to"),
    asString(raw.payload, "payload"),
  );
}

function insertClaimV2Support(db: Database, raw: Record<string, unknown>): void {
  db.query(
    `INSERT INTO claim_v2_support
       (support_key, claim_id, anchors, source_key, grant_revision, admission, admitted_at, support_origin)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    asString(raw.support_key, "support_key"),
    asString(raw.claim_id, "claim_id"),
    asString(raw.anchors, "anchors"),
    asString(raw.source_key, "source_key"),
    asNumber(raw.grant_revision, "grant_revision"),
    asString(raw.admission, "admission"),
    asString(raw.admitted_at, "admitted_at"),
    asString(raw.support_origin ?? "source", "support_origin"),
  );
}

function insertClaimV2SupportEvent(db: Database, raw: Record<string, unknown>): void {
  db.query(
    `INSERT INTO claim_v2_support_events (support_key, event_id, event_content_hash)
     VALUES (?, ?, ?)`,
  ).run(
    asString(raw.support_key, "support_key"),
    asString(raw.event_id, "event_id"),
    asString(raw.event_content_hash, "event_content_hash"),
  );
}

function identityText(value: unknown, maxBytes: number, field: string): string {
  if (typeof value !== "string" || value.length > maxBytes || Buffer.byteLength(value, "utf8") > maxBytes) {
    throw new Error(`legacy identity ${field} is malformed or oversized`);
  }
  // Bound before allocation. SQLite cannot preserve lone UTF-16 surrogates.
  if (Buffer.from(value, "utf8").toString("utf8") !== value) {
    throw new Error(`legacy identity ${field} encoding is malformed`);
  }
  return value;
}

function insertIdentityLink(db: Database, raw: Record<string, unknown>, schema: BackupSchema): void {
  let evidence: string;
  if (schema === BACKUP_SCHEMA) {
    const tagged = typeof raw.evidence === "object" && raw.evidence !== null && !Array.isArray(raw.evidence)
      ? raw.evidence as Record<string, unknown> : null;
    if (tagged === null || Object.keys(tagged).sort().join(",") !== "encoding,raw" ||
        tagged.encoding !== "kizuki.identity-evidence/raw-v1") {
      throw new Error("legacy identity evidence is invalid");
    }
    evidence = identityText(tagged.raw, LEGACY_IDENTITY_EVIDENCE_MAX_BYTES, "evidence");
  } else {
    // Preserve the supported V1/V2 reader's original JSON-value semantics,
    // including its null/missing default. A wire string stays a JSON string.
    evidence = identityText(JSON.stringify(raw.evidence ?? []), LEGACY_IDENTITY_EVIDENCE_MAX_BYTES, "evidence");
  }
  db.query(
    `INSERT INTO identity_links
       (subject_a, subject_b, score, evidence, status, decided_by, receipt_id, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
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

function insertConnectorSensitivity(db: Database, raw: Record<string, unknown>): void {
  db.query(
    `INSERT INTO connector_sensitivity
       (connector_id, source_key, default_sensitivity, floor, set_by, at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    asString(raw.connector_id, "connector_id"),
    asString(raw.source_key, "source_key"),
    asString(raw.default_sensitivity, "default_sensitivity"),
    asString(raw.floor, "floor"),
    asString(raw.set_by, "set_by"),
    asString(raw.at, "at"),
  );
}

function insertConnectionRow(db: Database, raw: Record<string, unknown>): void {
  const refs = raw.secret_refs;
  if (!Array.isArray(refs) || !refs.every((item) => typeof item === "string")) {
    throw new Error("connection secret_refs must be a string array");
  }
  if (refs.some((ref) => !ref.startsWith("file:") && !ref.startsWith("env:"))) {
    throw new Error("connection secret_refs must be secret references");
  }
  db.query(
    `INSERT INTO connections
       (connector_id, source_key, config, secret_refs, connected_at, disconnected_at,
        implementation_version, consent_required)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    asString(raw.connector_id, "connector_id"),
    asString(raw.source_key, "source_key"),
    NULL_CONNECTION_CONFIG,
    "[]",
    asString(raw.connected_at, "connected_at"),
    asStringOrNull(raw.disconnected_at, "disconnected_at") ?? new Date().toISOString(),
    asString(raw.implementation_version ?? "", "implementation_version"),
    raw.consent_required === undefined ? 0 : raw.consent_required === 0 || raw.consent_required === 1 ? raw.consent_required : (() => { throw new Error("invalid consent requirement"); })(),
  );
}

/** Retained historical undo bases remain exact; source erasure cannot be restored as retained history. */
function assertTypedCanonReceipts(db: Database, vaultPath: string, limits: CanonLimits = loadCanonLimits(vaultPath)): void {
  if (db.query("SELECT 1 FROM canon_receipts WHERE record_codec='kizuki.canon-receipt/v2' LIMIT 1").get() === null) return;
  if (db.query("SELECT 1 FROM canon_receipts WHERE receipt_state='erased' LIMIT 1").get() !== null &&
      findMismatchedEventPurgeProof(db, PAGE) !== null) {
    throw new Error("backup erased canon receipt has invalid purge proof");
  }
  // Erased-only histories carry no page identity, but their opaque operation
  // edges still form closed, bounded chains. Validate those too, without
  // retaining erased source or page metadata to identify the component.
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
        // Purge history is validated before this pass in both capture and restore.
        // A self-consistent terminal hash cannot manufacture that completed act.
        if (db.query(`SELECT 1 FROM event_purges e JOIN purge_batch_receipts m USING(receipt_id)
            JOIN purge_batches b USING(batch_id) WHERE e.receipt_id=? AND e.proof_digest IS NOT NULL AND b.state='ready'`).get(receipt.purge_receipt_id) === null) {
          throw new Error("backup erased canon receipt has no completed purge");
        }
        continue;
      }
      if (!isWorldCanonReceipt(receipt)) throw new Error("backup typed canon receipt is invalid");
      assertWorldReceiptBasis(db, receipt, {proof:"receipt_custody"});
      const before = receipt.archive_path === null ? null : files.read(receipt.archive_path);
      try { assertWorldCanonPage(db, receipt, before?.bytes ?? null, "before", "receipt_custody"); }
      finally { before?.close(); }
      pages.add(receipt.page_path);
      if (pages.size > limits.walk_files) throw new Error("backup typed canon page inventory exceeds its bound; raise max_scan_files under [canon] in .kizuki/serve.toml");
    }
    for (const path of pages) {
      const current = worldReceiptChain(db, path).at(-1);
      if (current === undefined) throw new Error("backup typed canon page has no causal receipt");
      const snapshot = files.read(path);
      try {
        const bytes = snapshot?.bytes ?? null;
        if (isErasedReceipt(current)) {
          if (bytes !== null) throw new Error("backup erased canon head retains a live page");
        } else assertWorldCanonPage(db, current, bytes, "after", "receipt_custody");
      } finally { snapshot?.close(); }
    }
  } finally { files.close(); }
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function insertMachineByteIntent(db: Database, raw: Record<string, unknown>): void {
  if (Object.keys(raw).sort(compareCodeUnits).join(",") !== "after_hash,before_hash,receipt_id") {
    throw new Error("invalid machine-byte intent backup row");
  }
  const receiptId = raw.receipt_id;
  const beforeHash = raw.before_hash;
  const afterHash = raw.after_hash;
  if (!isUlid(receiptId) || (beforeHash !== null && !isSha256(beforeHash)) || !isSha256(afterHash)) {
    throw new Error("invalid machine-byte intent backup row");
  }
  if (db.query("SELECT 1 FROM canon_receipts WHERE receipt_id = ?").get(receiptId) !== null) {
    throw new Error("machine-byte intent conflicts with receipt");
  }
  db.query(
    `INSERT INTO canon_machine_byte_intents (receipt_id, before_hash, after_hash)
     VALUES (?, ?, ?)`,
  ).run(receiptId, beforeHash, afterHash);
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

function insertCheckpointRow(db: Database, raw: Record<string, unknown>): void {
  const connectorId = asString(raw.connector_id, "connector_id");
  const sourceKey = asString(raw.source_key, "source_key");
  const cursor = asStringOrNull(raw.cursor, "cursor");
  if (
    connectorId === "kizuki.producer.model" &&
    (sourceKey === "extract" || sourceKey === "extract-deferred-scan")
  ) {
    if (cursor !== null) writeRailCursor(db, connectorId, sourceKey, cursor);
    return;
  }
  const complete = raw.backfill_complete;
  if (complete !== undefined && complete !== 0 && complete !== 1) {
    throw new Error("backfill_complete must be 0 or 1");
  }
  const backfillCursor = asStringOrNull(raw.backfill_cursor, "backfill_cursor");
  const syncCursor = asStringOrNull(raw.sync_cursor, "sync_cursor");
  db.query(
    `INSERT INTO checkpoints
       (connector_id, source_key, cursor, mode, updated_at, last_run_at, last_result, backfill_complete, backfill_cursor, sync_cursor)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    connectorId,
    sourceKey,
    cursor,
    asString(raw.mode, "mode"),
    asString(raw.updated_at, "updated_at"),
    asString(raw.last_run_at, "last_run_at"),
    JSON.stringify(raw.last_result ?? {}),
    complete === 1 ? 1 : 0,
    backfillCursor,
    syncCursor,
  );
}

function insertDeferredInput(db: Database, raw: Record<string, unknown>): void {
  const expected = "checked_binding_digest,checked_revision,event_id,source_key";
  if (Object.keys(raw).sort().join(",") !== expected) throw new Error("invalid deferred extraction backup row");
  const eventId = asString(raw.event_id, "event_id");
  const sourceKey = asStringOrNull(raw.source_key, "source_key");
  const revision = asNumber(raw.checked_revision, "checked_revision");
  const digest = asString(raw.checked_binding_digest, "checked_binding_digest");
  if (!isUlid(eventId) || (sourceKey !== null && !isUlid(sourceKey)) || !Number.isSafeInteger(revision) || revision < 0 || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new Error("invalid deferred extraction backup value");
  }
  const binding = db.query<{ source_key: string }, [string]>("SELECT source_key FROM source_event_bindings WHERE event_id=?").get(eventId)?.source_key ?? null;
  if (binding !== sourceKey || db.query("SELECT 1 FROM events WHERE event_id=?").get(eventId) === null) {
    throw new Error("deferred extraction backup source binding mismatch");
  }
  db.query(`INSERT INTO extract_deferred_inputs
    (event_id,source_key,checked_revision,checked_binding_digest) VALUES (?,?,?,?)`).run(eventId, sourceKey, revision, digest);
}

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
  const expected = "batch_mode,created_at,cursor,deferred_inputs,drafts,input_ids,integrity,model_inputs,model_ref,outcome,previous_cursor";
  if (Object.keys(raw).sort().join(",") !== expected) throw new Error("invalid durable extraction backup row");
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
  if (!isRfc3339(createdAt) ||
      !["ok", "purged"].includes(outcome) || !["frontier", "deferred"].includes(mode)) {
    throw new Error("invalid durable extraction backup value");
  }
  return [previous, cursor, drafts, modelRef, createdAt, inputIds, digest, outcome, mode, modelInputs, deferredInputs];
}

/** Segment progress and skip receipts carry offsets and sizes only, checked against the restored event. */
function insertOversizedRecord(db: Database, raw: Record<string, unknown>, replayRequired: boolean): void {
  const expected = replayRequired ? "chars,done_utf16,event_id,pending_end_utf16,replay_operation_id,status,updated_at" : "chars,done_utf16,event_id,pending_end_utf16,status,updated_at";
  if (Object.keys(raw).sort().join(",") !== expected) {
    throw new Error("invalid oversized extraction backup row");
  }
  const eventId = asString(raw.event_id, "event_id");
  const status = asString(raw.status, "status");
  const chars = asNumber(raw.chars, "chars");
  const done = asNumber(raw.done_utf16, "done_utf16");
  const pending = raw.pending_end_utf16 === null ? null : asNumber(raw.pending_end_utf16, "pending_end_utf16");
  const updatedAt = asString(raw.updated_at, "updated_at");
  const text = db.query<{ text: string }, [string]>("SELECT text FROM events WHERE event_id=?").get(eventId)?.text;
  if (!isUlid(eventId) || text === undefined || text.length !== chars || !isRfc3339(updatedAt) ||
      (status !== "segmenting" && status !== "skipped") || !Number.isSafeInteger(done) || done < 0 || done >= chars ||
      (pending !== null && (status !== "segmenting" || !Number.isSafeInteger(pending) || pending <= done || pending > chars)) ||
      // Segments start and end on character boundaries; an offset inside a surrogate pair is not one the loop wrote.
      !isUtf16TextBoundary(text, done) || (pending !== null && !isUtf16TextBoundary(text, pending))) {
    throw new Error("invalid oversized extraction backup value");
  }
  const replayId = replayRequired ? raw.replay_operation_id : null;
  if (replayId !== null) {
    if (typeof replayId !== "string" || status !== "segmenting") throw new Error("invalid oversized replay linkage");
    validateRestoredReplayLink(db, eventId, replayId, done, chars, pending);
  }
  db.query(`INSERT INTO extract_oversized_records (event_id,status,chars,done_utf16,pending_end_utf16,updated_at,replay_operation_id)
    VALUES (?,?,?,?,?,?,?)`).run(eventId, status, chars, done, pending, updatedAt, replayId);
}

function insertExtractBatch(db: Database, raw: Record<string, unknown>): void {
  const values = extractBatchValues(raw);
  db.query(`INSERT INTO extract_batches
    (previous_cursor,cursor,drafts,model_ref,created_at,input_ids,integrity,outcome,batch_mode,model_inputs,deferred_inputs)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(...values);
}

function backupStreamMaxRowBytes(relativePath: string): number {
  return relativePath === "ledger/events.jsonl" ? MAX_EVENT_BACKUP_ROW_BYTES
    : relativePath === MACHINE_BYTE_INTENTS_BACKUP ? MAX_MACHINE_BYTE_INTENT_ROW_BYTES
    : relativePath === IDENTITY_BACKUP ? MAX_IDENTITY_BACKUP_ROW_BYTES
    : relativePath === "serve/extract-replay-runs.jsonl" ? 6_400_000
    : EXTRACT_REPLAY_BACKUPS.some(spec => spec.path === relativePath) ? 131_072
    : SOURCE_BACKFILL_BACKUPS.some(spec => spec.path === relativePath) ? 131_072
    : relativePath === SOURCE_INVENTORY_BACKUP ? MAX_SOURCE_INVENTORY_ROW_BYTES
    : relativePath === "ledger/purge_ops.jsonl" ? MAX_PURGE_OP_ROW_BYTES
    : relativePath === "ledger/purge_batches.jsonl" || relativePath === "ledger/purge_batch_receipts.jsonl" ? 16_384
    : relativePath === SOURCE_SURVIVOR_LINEAGE_BACKUP ? MAX_SOURCE_SURVIVOR_LINEAGE_ROW_BYTES : Infinity;
}

function forEachBackupRow(
  backupDir: string,
  manifest: ExportManifest,
  relativePath: string,
  required: boolean,
  onRow: (row: Record<string, unknown>) => void,
): void {
  const entry = Object.hasOwn(manifest.files, relativePath) ? manifest.files[relativePath] : undefined;
  if (entry === undefined) {
    if (required) throw new Error(`backup manifest is missing ${relativePath}`);
    return;
  }
  const path = join(backupDir, relativePath);
  if (!existsSync(path)) {
    throw new Error(`backup is missing ${relativePath}`);
  }
  const maxRowBytes = backupStreamMaxRowBytes(relativePath);
  let rows = 0;
  forEachJsonlRow(path, maxRowBytes, { sha256: entry.sha256, size: entry.size }, (row) => {
    if (relativePath === IDENTITY_BACKUP && ++rows > LEGACY_IDENTITY_SCAN_MAX_ROWS) {
      throw new Error("backup legacy identity row limit exceeded");
    }
    refuseSecrets(row, relativePath);
    onRow(asRecord(row, relativePath));
  });
}

function* streamRows(
  backupDir: string,
  manifest: ExportManifest,
  relativePath: string,
  required: boolean,
): Generator<Record<string, unknown>> {
  const entry = Object.hasOwn(manifest.files, relativePath) ? manifest.files[relativePath] : undefined;
  if (entry === undefined) {
    if (required) throw new Error(`backup manifest is missing ${relativePath}`);
    return;
  }
  const path = join(backupDir, relativePath);
  if (!existsSync(path)) {
    throw new Error(`backup is missing ${relativePath}`);
  }
  const maxRowBytes = backupStreamMaxRowBytes(relativePath);
  let rows = 0;
  for (const row of readJsonl(path, maxRowBytes, { sha256: entry.sha256, size: entry.size })) {
    if (relativePath === IDENTITY_BACKUP && ++rows > LEGACY_IDENTITY_SCAN_MAX_ROWS) {
      throw new Error("backup legacy identity row limit exceeded");
    }
    refuseSecrets(row, relativePath);
    yield asRecord(row, relativePath);
  }
}

export function verifyBackup(backupDir: string, options: Pick<ExportOptions, "portableLocal"> = {}): ExportManifest {
  const adapter = capturePortableAdapter(options.portableLocal);
  const root = resolve(backupDir);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`backup directory is missing: ${backupDir}`);
  }
  const manifest = readManifest(root);
  verifyFiles(root, manifest);
  assertComplete(root, manifest);
  const portable = readPortableBackup(root, manifest, adapter);
  portable?.close();
  return manifest;
}

const worldStream = (table: string): string => `world/${table}.jsonl`;

/**
 * Authority and bookkeeping tables import from their streams in registry order.
 * Derived and cache tables never stream: restore only initialises them. A
 * stream no registered table names is refused, never dropped. A stream of a
 * registered table whose `since` is above the archive's ledger is ignored:
 * archives relabelled to an older ledger keep the streams they were cut with.
 */
function restoreWorldTables(db: Database, backup: string, manifest: ExportManifest): void {
  const tables = exportedWorldTables(manifest.schema_versions.ledger);
  const named = new Set(exportedWorldTables(LEDGER_SCHEMA_VERSION).map((table) => worldStream(table.name)));
  for (const key of Object.keys(manifest.files)) {
    if (key.startsWith("world/") && !named.has(key)) throw new Error(`backup carries ${key}, which no registered world table accepts`);
  }
  createWorldTables(db, LEDGER_SCHEMA_VERSION);
  prepareClaimHistoryImport(db, manifest.schema_versions.ledger);
  for (const { name, columns } of tables) {
    const insert = db.prepare(`INSERT INTO ${name}(${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`);
    const values = new Array<string | number | null>(columns.length);
    forEachBackupRow(backup, manifest, worldStream(name), true, (row) => {
      let ownKeys = 0;
      for (const key in row) if (Object.hasOwn(row, key)) ownKeys += 1;
      if (ownKeys !== columns.length) throw new Error("world backup row has unexpected fields");
      for (let i = 0; i < columns.length; i++) {
        const key = columns[i]!;
        if (!Object.hasOwn(row, key)) throw new Error("world backup row has unexpected fields");
        const value = row[key];
        if (value !== null && typeof value !== "string" && typeof value !== "number") throw new Error("world backup value invalid");
        values[i] = value;
      }
      insert.run(...values);
    });
  }
  resetWorldTables(db, LEDGER_SCHEMA_VERSION);
}

export function restoreVault(
  backupDir: string,
  targetDir: string,
  options: RestoreOptions = {},
): RestoreReport {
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
  prepareDestination(destination);
  const parent = dirname(destination);
  mkdirPrivate(parent);

  const staging = join(
    parent,
    `${basenameSafe(destination)}${STAGING_MARK}${ulid()}.partial`,
  );

  let portable: ReturnType<typeof readPortableBackup>;
  let parentDirectory: OwnedDirectory | undefined;
  let stagingIdentity: OwnedDirectoryIdentity | undefined;
  let staged: OwnedDirectory | undefined;
  let published = false, publicationUncertain = false;
  let restoredState: ReturnType<typeof restorePortableLocal>;
  try {
    portable = readPortableBackup(source, manifest, adapter);
    parentDirectory = openOwnedDirectory(parent);
    const destinationIdentity = parentDirectory.childIdentity(basenameSafe(destination));
    stagingIdentity = parentDirectory.createStaging(basenameSafe(staging));
    staged = openOwnedDirectory(staging);
    const syncBatch = new StagingSyncBatch(staging);
    const incompletePath = join(staging, INCOMPLETE);
    writePrivateFile(incompletePath, Buffer.from("incomplete\n"), syncBatch);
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
      copyHashed(
        pathUnder(source, parts),
        pathUnder(staging, parts.slice(1)),
        { sha256: entry.sha256, size: entry.size },
        syncBatch,
        copyBuf,
      );
    }
    // Pre-seed layout directories and static ignore files so canonical initVault
    // avoids extra ext4 fsync cycles while still enforcing git/doctrine/journal rules.
    for (const rel of RESTORE_STAGE_DIRS) mkdirPrivate(join(staging, rel), syncBatch);
    const rootGitIgnore = join(staging, ".gitignore");
    if (!existsSync(rootGitIgnore)) writePrivateFile(rootGitIgnore, Buffer.from("/.kizuki/\n"), syncBatch);
    const controlGitIgnore = join(staging, CONTROL_DIR, ".gitignore");
    if (!existsSync(controlGitIgnore)) writePrivateFile(controlGitIgnore, Buffer.from("*\n!.gitignore\n"), syncBatch);
    initVault(staging);
    // Install canon-only limits before typed validation and mandatory rebuild.
    // Older backups retain the bounded defaults; no runtime config is copied.
    const limitEntry = manifest.files[CANON_LIMITS_BACKUP];
    if (limitEntry !== undefined) {
      if (limitEntry.size > 1024 || limitEntry.count !== 1) throw new Error("backup canon limits exceed their bound");
      const limitBytes = readFileSyncNoFollow(join(source, CANON_LIMITS_BACKUP), limitEntry.size);
      let limitValue: unknown;
      try { limitValue = JSON.parse(limitBytes.toString("utf8")); }
      catch { throw new Error("backup canon limits are invalid"); }
      const limits = validateCanonLimits(limitValue);
      writePrivateFile(join(staging, CONTROL_DIR, "serve.toml"), Buffer.from(
        `[canon]\nmax_live_pages = ${limits.live_pages}\nmax_scan_files = ${limits.walk_files}\nmax_scan_bytes = ${limits.walk_bytes}\n`), syncBatch);
    }
    if (manifest.vault_id !== null) {
      const idPath = vaultIdPath(staging);
      if (!existsSync(idPath)) {
        writePrivateFile(idPath, Buffer.from(`${manifest.vault_id}\n`), syncBatch);
      }
    }
    // Restore is the explicit adoption boundary. Keep the manifest identity and
    // bind this machine before publication; later inspection must never repair it.
    ensureVaultId(staging);

    const dbPath = join(staging, CONTROL_DIR, "kizuki.db");
    writePrivateFile(dbPath, getEmptyLedgerTemplate(), syncBatch);
    const db = openLedger(dbPath);
    try {
      // Unpublished staging holds INCOMPLETE; defer full sync until pre-publication checkpoint.
      db.exec("PRAGMA synchronous = OFF; PRAGMA wal_autocheckpoint = 0; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16384;");
      db.query("UPDATE world_view_partitions SET reserved_at = ? WHERE partition_id = 0").run(new Date().toISOString());
      options.onProgress?.("ledger");
      const deferredOrigins: string[] = [];
      db.transaction(() => {
        beginClaimHistoryRestore(db);
        beginForecastRestore(db);
        if (eventFormat === "legacy") {
          // This database is private restore staging. No readers or file publication
          // exist until legacy validation, backfill and guard restoration commit.
          db.exec(`DROP TRIGGER events_identity_insert; DROP TRIGGER events_identity_update;
            DROP TRIGGER native_owner_hash_insert; DROP TRIGGER native_owner_hash_update;`);
        }
        const deferBulkEventStructures =
          eventFormat === "current" && manifest.snapshot.event_count >= 64;
        const deferredEventIndexes = deferBulkEventStructures
          ? db
              .query<{ name: string; sql: string }, []>(
                "SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='events' AND sql IS NOT NULL",
              )
              .all()
          : [];
        if (deferBulkEventStructures) {
          // Current-format rows are validated by parseEventRecord before insert; drop
          // redundant per-row trigger checks and rebuild secondary indexes in bulk.
          db.exec(`DROP TRIGGER events_identity_insert; DROP TRIGGER events_identity_update;
            DROP TRIGGER native_owner_hash_insert; DROP TRIGGER native_owner_hash_update;`);
          for (const idx of deferredEventIndexes) db.exec(`DROP INDEX "${idx.name}"`);
        }
        const eventInsert = db.prepare(INSERT_EVENT_SQL);
        forEachBackupRow(source, manifest, "ledger/events.jsonl", true, (row) => {
          throwIfAborted(options.signal);
          insertEvent(eventInsert, row, eventFormat, deferredOrigins);
        });
        if (deferBulkEventStructures) {
          for (const idx of deferredEventIndexes) db.exec(idx.sql);
          installEventIdentityGuards(db);
        }
        forEachBackupRow(source, manifest, "ledger/event_purges.jsonl", true, (row) => {
          insertPurge(db, row);
        });
        forEachBackupRow(source, manifest, "ledger/event_purge_proofs.jsonl", false, (row) => {
          insertPurgeProof(db, row);
        });
        bindStoredEventPurgeProofs(db);
        if (findMismatchedEventPurgeProof(db, PAGE) !== null) {
          throw new Error("event purge proof does not match receipt proof_digest");
        }
        const claimInsert = db.prepare(INSERT_CLAIM_SQL);
        let needsFullCompatSync =
          manifest.schema !== BACKUP_SCHEMA || manifest.schema_versions.ledger < LEDGER_SCHEMA_VERSION;
        const activeClaimSignatures = new Set<string>();
        forEachBackupRow(source, manifest, "claims/claims.jsonl", false, (row) => {
          insertClaimRow(claimInsert, row);
          if (!needsFullCompatSync && (row.is_world_typed ?? 0) === 0) {
            const hash = row.content_hash;
            if (typeof hash !== "string" || !CLAIM_CONTENT_HASH.test(hash)) {
              needsFullCompatSync = true;
            } else {
              const status = row.status;
              const isPending =
                status === "skipped" &&
                (row.retracted_at === null || row.retracted_at === undefined);
              const isLive = status === "live" && row.kind !== "purge_review";
              if (isPending || isLive) {
                if (activeClaimSignatures.has(hash)) needsFullCompatSync = true;
                else activeClaimSignatures.add(hash);
              }
            }
          }
        });
        restoreCompatProposals(db, needsFullCompatSync);
        forEachBackupRow(source, manifest, "claims/supersessions.jsonl", false, (row) => {
          insertSupersession(db, row);
        });
        forEachBackupRow(source, manifest, "claims/bindings.jsonl", false, (row) => {
          insertBinding(db, row);
        });
        // Order is a foreign-key order: the `claims` rows above, then their
        // semantics, then support, then the event links whose targets the
        // events stream already restored. Backups written before ledger31 name
        // none of these files and stream nothing.
        forEachBackupRow(source, manifest, CLAIM_V2_SEMANTICS_BACKUP, false, (row) => {
          insertClaimV2Semantic(db, row);
        });
        forEachBackupRow(source, manifest, CLAIM_V2_SUPPORT_BACKUP, false, (row) => {
          insertClaimV2Support(db, row);
        });
        forEachBackupRow(source, manifest, CLAIM_V2_SUPPORT_EVENTS_BACKUP, false, (row) => {
          insertClaimV2SupportEvent(db, row);
        });
        restoreWorldTables(db, source, manifest);
        let identityCount = 0;
        for (const row of streamRows(source, manifest, IDENTITY_BACKUP, manifest.schema === BACKUP_SCHEMA)) {
          insertIdentityLink(db, row, manifest.schema);
          identityCount += 1;
        }
        if (manifest.files[IDENTITY_BACKUP] !== undefined && identityCount !== manifest.files[IDENTITY_BACKUP]!.count) {
          throw new Error("backup legacy identity count mismatch");
        }
        // The same raw-byte and aggregate-reference budget governs export,
        // restore and purge. Opaque malformed support remains inert history.
        scanLegacyIdentityRows(db);
        restoreCanonReceipts(db, streamRows(source, manifest, "canon/receipts.jsonl", true), manifest.schema_versions);
        restoreSourceSurvivorLineage(db, source, manifest);
        for (const row of portable?.connections ?? streamRows(source, manifest, "connections.jsonl", true)) {
          insertConnectionRow(db, row);
        }
        for (const row of streamRows(source, manifest, "checkpoints.jsonl", true)) {
          insertCheckpointRow(db, row);
        }
        const railsRequired = manifest.schema !== LEGACY_BACKUP_SCHEMA && manifest.schema_versions.ledger >= 17;
        let railCount = 0;
        for (const row of streamRows(source, manifest, RAIL_CURSORS_BACKUP, railsRequired)) {
          writeRailCursor(
            db,
            asString(row.rail, "rail"),
            asString(row.source_key, "source_key"),
            asString(row.cursor, "cursor"),
          );
          railCount += 1;
        }
        const railEntry = manifest.files[RAIL_CURSORS_BACKUP];
        if (railEntry !== undefined && railCount !== railEntry.count) {
          throw new Error("backup extract rail cursor count mismatch");
        }
        // Old archives import cursors after the fresh target has already migrated.
        applyCanonClaimRetries(db);
        for (const row of streamRows(source, manifest, "ledger/connector_sensitivity.jsonl", false)) {
          insertConnectorSensitivity(db, row);
        }
        restoreSourcePolicy(db, source, manifest, portable?.grants);
        for (const spec of SOURCE_BACKFILL_BACKUPS) {
          let count = 0;
          for (const row of streamRows(source, manifest, spec.path, manifest.schema_versions.ledger >= SOURCE_BACKFILL_SCHEMA_VERSION)) {
            restoreSourceBackfillRow(db, spec, row); count++;
          }
          if (manifest.files[spec.path] !== undefined && count !== manifest.files[spec.path]!.count) throw new Error("backup source backfill count mismatch");
        }
        // Content classes are derived, so a restore recomputes them from the
        // restored events and source rules rather than trusting a carried copy.
        rebuildEventClasses(db);
        restorePurgeHistory(db, source, manifest);
        let intentCount = 0;
        for (const row of streamRows(
          source,
          manifest,
          MACHINE_BYTE_INTENTS_BACKUP,
          eventFormat === "current",
        )) {
          insertMachineByteIntent(db, row);
          intentCount += 1;
        }
        if (eventFormat === "current" && intentCount !== manifest.files[MACHINE_BYTE_INTENTS_BACKUP]!.count) {
          throw new Error("backup machine-byte intent count mismatch");
        }
        assertMachineBodyBindings(db);
        const deferredPath = "serve/extract-deferred-inputs.jsonl";
        const deferredRequired = manifest.schema_versions.serve >= 8;
        let deferredCount = 0;
        for (const row of streamRows(source, manifest, deferredPath, deferredRequired)) {
          insertDeferredInput(db, row);
          deferredCount += 1;
        }
        if (deferredRequired && deferredCount !== manifest.files[deferredPath]!.count) {
          throw new Error("backup deferred extraction count mismatch");
        }
        let batchCount = 0;
        for (const row of streamRows(source, manifest, EXTRACT_BATCH_BACKUP, deferredRequired)) {
          insertExtractBatch(db, row);
          batchCount += 1;
        }
        if (deferredRequired && batchCount !== manifest.files[EXTRACT_BATCH_BACKUP]!.count) {
          throw new Error("backup durable extraction count mismatch");
        }
        for (const spec of EXTRACT_REPLAY_BACKUPS) {
          let count = 0;
          for (const row of streamRows(source, manifest, spec.path, spec.table !== "run_receipts" && manifest.schema_versions.ledger >= EXTRACT_REPLAY_SCHEMA_VERSION)) {
            restoreExtractReplayRow(db, spec, row); count++;
          }
          if (manifest.files[spec.path] !== undefined && count !== manifest.files[spec.path]!.count) throw new Error("backup extraction replay count mismatch");
        }
        const oversizedRequired = manifest.schema_versions.serve >= 9;
        let oversizedCount = 0;
        for (const row of streamRows(source, manifest, OVERSIZED_RECORDS_BACKUP, oversizedRequired)) {
          insertOversizedRecord(db, row, manifest.schema_versions.ledger >= EXTRACT_REPLAY_SCHEMA_VERSION);
          oversizedCount += 1;
        }
        if (oversizedRequired && oversizedCount !== manifest.files[OVERSIZED_RECORDS_BACKUP]!.count) {
          throw new Error("backup oversized extraction count mismatch");
        }
        if (eventFormat === "legacy") {
          bindLegacyEventOrigins(db);
          installEventIdentityGuards(db);
          validateRestoredEventOrigins(db);
        } else {
          validateDeferredAndNativeEventOrigins(db, deferredOrigins);
        }
        // Older ledgers could retain an observation after a legitimate history
        // coverage reset. Migrations ran before import, so reconcile that legacy
        // dependency here; current archives must satisfy integrity unchanged.
        if (manifest.schema_versions.ledger < OBSERVATION_HISTORY_ERASURE_MIGRATION_VERSION)
          removeObservationsWithoutHistory(db);
        if (manifest.schema_versions.ledger >= 32) {
          // Agent enrollment is local and nonportable; its old namespaces cannot
          // survive without the matching current identity/grant after restore.
          db.exec(`DELETE FROM world_authorization_namespaces WHERE principal_id<>'owner' AND NOT EXISTS(
            SELECT 1 FROM agents a JOIN agent_grants g USING(agent_id) WHERE a.agent_id=principal_id AND a.revoked_at IS NULL AND a.quarantined_at IS NULL)`);
          assertWorldState(db);
        }
        assertTypedCanonReceipts(db, staging);
        validateDurableExtractStorage(db);
        validateExtractReplayLineage(db);
        validateSourceBackfillBackup(db);
        finishClaimHistoryRestore(db, manifest.schema_versions.ledger);
        validateForecastJournal(db);
      }).immediate();

      const events =
        db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM events").get()
          ?.count ?? 0;
      if (events !== manifest.snapshot.event_count) {
        throw new Error("restored event count does not match the snapshot");
      }
      restoredState = restorePortableLocal(db, staging, portable?.records ?? [], adapter);
      rebuildDerived(db, staging);
      rebuildPageIndex({ db, vault_path: staging });
      rebuildReceiptJournal(db, staging);
      const rebuildResult: unknown = rebuildHost?.(db, staging);
      if (rebuildResult instanceof Promise) throw new Error("restore rebuild must be synchronous");
      if (db.inTransaction) throw new Error("restore rebuild left a transaction open");
      portable?.check(); restoredState?.check(); staged.assertCurrent(); parentDirectory.assertCurrent();
      hardenLedgerFile(join(staging, CONTROL_DIR, "kizuki.db"));
      const doctor = doctorVault(staging);
      const report: RestoreReport = {
        connection_state: restoredState?.count ?? 0,
        vault_id: readVaultId(staging),
        events,
        claims:
          db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM claims").get()
            ?.count ?? 0,
        receipts:
          db
            .query<{ count: number }, []>(
              "SELECT COUNT(*) AS count FROM canon_receipts",
            )
            .get()?.count ?? 0,
        vault_files: Object.keys(manifest.files).filter((key) =>
          key.startsWith("vault/"),
        ).length,
        doctor: doctor.counts,
        recovery_warnings: [
          ...(!hasPurgeHistory(manifest) || hasUnassignedPurgeReceipts(db)
            ? [PURGE_HISTORY_RECOVERY_WARNING]
            : []),
          ...(!hasSourceSurvivorLineage(manifest)
            ? [LINEAGE_UNAVAILABLE_WARNING]
            : []),
          ...(manifest.schema_versions.serve < 8
            ? ["backup predates durable extraction recovery; an interrupted model decision was not preserved"]
            : []),
          ...(db.query("SELECT 1 FROM connections WHERE disconnected_at IS NOT NULL LIMIT 1").get() !== null
            ? [CONNECTION_RECOVERY_WARNING]
            : []),
        ],
      };
      db.exec("PRAGMA synchronous = FULL; PRAGMA wal_autocheckpoint = 1000;");
      const ckpt = db
        .query<{ busy: number; log: number; checkpointed: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)")
        .get();
      db.close();
      if (ckpt !== null && ckpt.busy === 0 && ckpt.checkpointed > 0) {
        syncBatch.untrackFile(dbPath);
      }
      syncBatch.untrackFile(incompletePath);
      syncBatch.flush();
      unlinkSync(incompletePath);
      fsyncDirectory(staging);
      portable?.check(); restoredState?.check(); staged.assertCurrent(); parentDirectory.assertCurrent();
      verifyFiles(source, manifest);
      prepareDestination(destination);
      try {
        parentDirectory.publishStaging(basenameSafe(staging), stagingIdentity, basenameSafe(destination), destinationIdentity);
        published = true;
      } catch (error) {
        if (error instanceof OwnedDirectoryPublicationError) { published = error.publication === "published"; publicationUncertain = !error.cleanup_safe; }
        else publicationUncertain = true;
        throw error;
      }
      return report;
    } catch (error) {
      db.close();
      throw error;
    }
  } catch (error) {
    if (!published && !publicationUncertain && stagingIdentity !== undefined) parentDirectory!.removeTree(basenameSafe(staging), stagingIdentity);
    throw error;
  } finally { try { restoredState?.close(); } finally { try { portable?.close(); } finally { staged?.close(); parentDirectory?.close(); } } }
}

const SOURCE_BACKUP_TABLES = ["source_grants", "source_event_bindings", "source_grant_receipts", "native_owner_evidence", "source_retrieval_stores", "source_store_inventory"] as const;
type SourceBackupTable = typeof SOURCE_BACKUP_TABLES[number];
const SOURCE_COLUMNS: Record<SourceBackupTable, readonly string[]> = {
  source_retrieval_stores: ["source_key", "store_id", "status"],
  source_store_inventory: ["source_key", "checked", "payload_complete", "erasure_report"],
  native_owner_evidence: ["event_id", "origin", "request_digest", "recorded_at", "filing_state", "event_content_hash"],
  source_grants: ["source_key", "connector_id", "revision", "status", "policy", "policy_digest", "updated_at", "revoke_operation", "purge_receipt_id"],
  source_event_bindings: ["event_id", "source_key", "grant_revision", "policy_digest"],
  source_grant_receipts: ["sequence", "operation_id", "request_digest", "receipt", "receipt_digest"],
};
function* sourcePolicyRows(db: Database, table: SourceBackupTable): Generator<Record<string, unknown>> {
  if (table === "source_store_inventory") {
    yield* boundedSourceInventoryRows(db);
    return;
  }
  // Fixed identifiers only; SQLite's iterator keeps the backup memory bounded.
  for (const row of db.query<Record<string, unknown>, []>(`SELECT * FROM ${table} ORDER BY ${SOURCE_COLUMNS[table][0]}`).iterate()) yield row;
}
const LEGACY_IDENTITY_ERASURE_RECONCILIATION_REQUIRED = "legacy_identity_erasure_reconciliation_required";

function reconcileIdentityErasureReport(
  value: unknown,
  schema: BackupSchema,
): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || value.length > MAX_ERASURE_REPORT_BYTES ||
      Buffer.byteLength(value, "utf8") > MAX_ERASURE_REPORT_BYTES) {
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
    if (Buffer.byteLength(normalized, "utf8") > MAX_ERASURE_REPORT_BYTES) {
      throw new Error(LEGACY_IDENTITY_ERASURE_RECONCILIATION_REQUIRED);
    }
    return normalized;
  }
  if (!Array.isArray(report.affected_identity_hashes) || report.affected_identity_hashes.length !== 0) {
    throw new Error(LEGACY_IDENTITY_ERASURE_RECONCILIATION_REQUIRED);
  }
  return value;
}

function* boundedSourceInventoryRows(db: Database): Generator<Record<string, unknown>> {
  const invalid = `erasure_report IS NOT NULL AND (typeof(erasure_report)!='text'
    OR length(CAST(erasure_report AS BLOB))>${MAX_ERASURE_REPORT_BYTES})`;
  for (const row of db.query<{
    source_key: string; checked: number; payload_complete: number;
    report_bytes: Uint8Array | null; invalid_report: number;
  }, []>(`SELECT source_key,checked,payload_complete,(${invalid}) AS invalid_report,
    CASE WHEN (${invalid}) THEN NULL ELSE CAST(erasure_report AS BLOB) END AS report_bytes
    FROM source_store_inventory ORDER BY source_key`).iterate()) {
    if (row.invalid_report !== 0) throw new Error(LEGACY_IDENTITY_ERASURE_RECONCILIATION_REQUIRED);
    let report: string | null;
    try { report = row.report_bytes === null ? null : FATAL_UTF8.decode(row.report_bytes); }
    catch { throw new Error(LEGACY_IDENTITY_ERASURE_RECONCILIATION_REQUIRED); }
    // Validate the exact snapshot row before serialization, not just the live DB
    // before/after callbacks. Forbidden bytes never enter a new backup stream.
    yield {
      source_key: row.source_key, checked: row.checked, payload_complete: row.payload_complete,
      erasure_report: reconcileIdentityErasureReport(report, BACKUP_SCHEMA),
    };
  }
}

function assertSourceInventoryIdentityErasure(db: Database): void {
  for (const _row of boundedSourceInventoryRows(db)) { /* validate every bounded row */ }
}

function hasPurgeHistory(manifest: ExportManifest): boolean {
  const entries = PURGE_HISTORY_TABLES.map(table => manifest.files[`ledger/${table}.jsonl`]);
  const present = entries.filter(entry => entry !== undefined).length;
  if (present === 0) return false;
  if (present !== entries.length || manifest.schema !== BACKUP_SCHEMA ||
      (manifest.schema_versions.ledger < 19 || manifest.schema_versions.ledger > LEDGER_SCHEMA_VERSION) ||
      entries.some(entry => entry === undefined || !Number.isSafeInteger(entry.count) || entry.count < 0 ||
        !Number.isSafeInteger(entry.size) || entry.size < 0)) {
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
  for (const row of streamRows(backup, manifest, path, true)) {
    const lineage = parseSourceSurvivorLineage(row);
    if (seen.has(lineage.child_receipt_id)) throw new Error("backup source-survivor lineage duplicate");
    seen.add(lineage.child_receipt_id);
    restoreSourceSurvivorLineageRow(db, row);
    count += 1;
    if (count > MAX_SOURCE_SURVIVOR_LINEAGE_ROWS) throw new Error("backup source-survivor lineage exceeds its bound");
  }
  const stored = db.query<{ n: number }, []>(
    `SELECT COUNT(*) AS n FROM ${SOURCE_SURVIVOR_LINEAGE_TABLE}`,
  ).get()?.n ?? 0;
  if (count !== manifest.files[path]!.count || count !== seen.size || count !== stored) {
    throw new Error("backup source-survivor lineage count mismatch");
  }
  assertSourceSurvivorLineageGraph(db);
}

function purgeColumnLimit(column: string): number {
  if (column === "ids") return MAX_PURGE_IDS_BYTES;
  if (column === "proof") return MAX_PURGE_PROOF_BYTES;
  if (column === "store") return 4_096;
  if (column === "state") return 16;
  if (column === "created_at" || column === "done_at") return 64;
  return 1_024;
}

function purgeHistoryValues(table: PurgeHistoryTable, row: Record<string, unknown>): string[] {
  const columns = PURGE_HISTORY_COLUMNS[table];
  if (Object.keys(row).sort().join() !== [...columns].sort().join()) {
    throw new Error("invalid completed purge history row");
  }
  return columns.map(column => {
    const value = row[column];
    if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value, "utf8") > purgeColumnLimit(column) ||
        ((column === "created_at" || column === "done_at") && !isRfc3339(value)) ||
        (column === "state" && value !== (table === "purge_batches" ? "ready" : "done"))) {
      throw new Error("invalid completed purge history value");
    }
    return value;
  });
}

function* purgeHistoryRows(db: Database, table: PurgeHistoryTable): Generator<Record<string, unknown>> {
  // Fixed table/column identifiers only. Refuse oversized stored text before it
  // crosses into JavaScript, including JSON which must still be parsed below.
  const fields = PURGE_HISTORY_COLUMNS[table].map(column =>
    `CASE WHEN typeof(${column})='text' AND length(CAST(${column} AS BLOB))<=${purgeColumnLimit(column)} THEN CAST(${column} AS BLOB) ELSE NULL END AS ${column}`);
  const order = table === "purge_batches" ? "created_at,batch_id"
    : table === "purge_batch_receipts" ? "batch_id,receipt_id" : "created_at,op_id";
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
    if (row.event_id === null || row.event_id.length === 0 ||
        (bytes += Buffer.byteLength(row.event_id, "utf8") + 4) > MAX_PURGE_IDS_BYTES) {
      throw new Error("completed purge provenance inventory exceeds its bound");
    }
    ids.push(row.event_id);
  }
  return ids;
}

function validateCompletedPurgeOp(db: Database, row: Record<string, unknown>): void {
  let ids: unknown;
  let raw: unknown;
  try { ids = JSON.parse(row.ids as string); raw = JSON.parse(row.proof as string); }
  catch { throw new Error("invalid completed purge operation JSON"); }
  if (!Array.isArray(ids) || !ids.every(id => typeof id === "string" && id.length > 0 && id.length <= 4_096) ||
      !isPlainObject(raw) || Object.keys(raw).sort().join() !== "at,checked,found,method,provenance,schema,store" ||
      raw["schema"] !== "kizuki.purge-proof/v1" || !isPlainObject(raw["provenance"]) ||
      Object.keys(raw["provenance"]).sort().join() !== "at,checked,found,method,scope,store") {
    throw new Error("invalid completed purge operation proof");
  }
  const proof = validateAbsenceProof(raw, ids);
  const provenance = validateProvenanceAbsenceProof(raw["provenance"], purgeHistoryEventIds(db, row.receipt_id as string));
  if (proof.store !== row.store || provenance.store !== row.store || proof.found.length !== 0 || provenance.found.length !== 0) {
    throw new Error("completed purge operation proof does not match its scope");
  }
}

function assertCompletedPurgeHistory(db: Database): void {
  if (db.query(`SELECT 1 FROM purge_batch_receipts m
      LEFT JOIN event_purges e USING(receipt_id) LEFT JOIN purge_batches b USING(batch_id)
      WHERE e.receipt_id IS NULL OR b.batch_id IS NULL LIMIT 1`).get() !== null ||
      db.query(`SELECT 1 FROM purge_batches b WHERE
        NOT EXISTS (SELECT 1 FROM purge_batch_receipts m WHERE m.receipt_id=b.batch_id AND m.batch_id=b.batch_id)
        AND NOT EXISTS (SELECT 1 FROM source_grants g WHERE g.purge_receipt_id=b.batch_id AND g.status='purged') LIMIT 1`).get() !== null ||
      db.query(`SELECT 1 FROM purge_batch_receipts m JOIN purge_batches b ON b.batch_id=m.receipt_id
        WHERE m.batch_id!=b.batch_id LIMIT 1`).get() !== null ||
      db.query(`SELECT 1 FROM purge_ops o LEFT JOIN purge_batches b ON b.batch_id=o.receipt_id
        WHERE b.batch_id IS NULL LIMIT 1`).get() !== null) {
    throw new Error("completed purge history has unresolved references");
  }
  for (const table of PURGE_HISTORY_TABLES) {
    for (const _row of purgeHistoryRows(db, table)) { /* validate the current database cut */ }
  }
}

function hasUnassignedPurgeReceipts(db: Database): boolean {
  return db.query(`SELECT 1 FROM event_purges e WHERE NOT EXISTS
    (SELECT 1 FROM purge_batch_receipts m WHERE m.receipt_id=e.receipt_id) LIMIT 1`).get() !== null;
}

function restorePurgeHistory(db: Database, backup: string, manifest: ExportManifest): void {
  if (!hasPurgeHistory(manifest)) return;
  for (const table of PURGE_HISTORY_TABLES) {
    const columns = PURGE_HISTORY_COLUMNS[table];
    const insert = db.query(`INSERT INTO ${table} (${columns.join()}) VALUES (${columns.map(() => "?").join()})`);
    let count = 0;
    const path = `ledger/${table}.jsonl`;
    for (const row of streamRows(backup, manifest, path, true)) {
      insert.run(...purgeHistoryValues(table, row));
      count += 1;
    }
    if (count !== manifest.files[path]!.count) throw new Error("backup completed purge history count mismatch");
  }
  assertCompletedPurgeHistory(db);
}

function assertNoPendingPurgeExport(db: Database): void {
  if (db.query("SELECT 1 FROM canon_holds LIMIT 1").get() !== null ||
      (tableExists(db, "purge_ops") && db.query("SELECT 1 FROM purge_ops WHERE state!='done' LIMIT 1").get() !== null) ||
      db.query("SELECT 1 FROM purge_batches WHERE state!='ready' LIMIT 1").get() !== null) {
    throw new Error("purge_recovery_pending");
  }
  assertCompletedPurgeHistory(db);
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

/** A source-erased historical row retains only opaque identity and relation state. */
function sourceErasedClaimRow(db: Database, row: SourceExportClaimRow, managed: readonly string[]): boolean {
  return row.body === "" && row.frontmatter === "{}" && row.subjects === "[]" && row.producer === "deterministic" &&
    row.claim_key === null && row.object === null && row.target === null &&
    row.subject === null && row.predicate === null && row.model_ref === null &&
    (!tableExists(db, "claim_v2_semantics") || db.query("SELECT 1 FROM claim_v2_semantics WHERE claim_id=?").get(row.claim_id) === null) &&
    (!tableExists(db, "claim_v2_support") || db.query("SELECT 1 FROM claim_v2_support WHERE claim_id=?").get(row.claim_id) === null) &&
    managed.length > 0 && tableExists(db, "event_purges") &&
    managed.every((eventId) =>
      db.query("SELECT 1 FROM events WHERE event_id=?").get(eventId) === null &&
      db.query("SELECT 1 FROM event_purges WHERE event_id=?").get(eventId) !== null,
    );
}

/** A disconnected source whose events are not in the ledger has nothing to export, so its grant cannot block a backup. */
function sourceHoldsNoExportableEvent(db: Database, sourceKey: string): boolean {
  return db.query("SELECT 1 FROM connections WHERE source_key=? LIMIT 1").get(sourceKey) !== null &&
    db.query("SELECT 1 FROM connections WHERE source_key=? AND disconnected_at IS NULL LIMIT 1").get(sourceKey) === null &&
    db.query("SELECT 1 FROM source_event_bindings b JOIN events e ON e.event_id=b.event_id WHERE b.source_key=? LIMIT 1").get(sourceKey) === null;
}

/** Grant inspections for one export; every grant change advances the policy epoch, which drops them. */
interface SourceGrantCache { epoch: number; grants: Map<string, SourceGrant | null> }

function assertSourceExport(db: Database, cache: SourceGrantCache = { epoch: 0, grants: new Map() }): void {
  const recovery = inspectCanonRecovery(db);
  if (recovery.pending || recovery.projection_pending > 0) throw new Error("canon_recovery_pending");
  assertSourceInventoryIdentityErasure(db);
  if (db.query("SELECT 1 FROM canon_source_erasure_intents LIMIT 1").get() !== null) throw new Error("source_erasure_recovery_pending");
  const epoch = sourcePolicyEpoch(db);
  if (epoch === 0) return;
  // One inspection per source key: the grant report walks erasure and store state, so it must not run per claim or event.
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
  // A native correction can supersede a source claim that later gets erased.
  // The historical row keeps its relationship status and opaque identifier,
  // but only a complete source-erasure tombstone is safe to export without
  // reauthorizing its now-missing source event. Every other claim must still
  // have its source events; whether each event may be exported is decided once,
  // in the event pass below.
  const orphanedBindings = db
    .query<{ event_id: string }, []>(
      "SELECT DISTINCT b.event_id FROM source_event_bindings b LEFT JOIN events e ON e.event_id = b.event_id WHERE e.event_id IS NULL",
    )
    .all();
  if (orphanedBindings.length > 0) {
    const orphanSet = new Set(orphanedBindings.map((row) => row.event_id));
    const hasBinding = db.prepare("SELECT 1 FROM source_event_bindings WHERE event_id=?");
    for (const row of db.query<SourceExportClaimRow, []>("SELECT claim_id,provenance,body,frontmatter,subjects,producer,claim_key,object,target,subject,predicate,model_ref FROM claims").iterate()) {
      const ids = JSON.parse(row.provenance) as string[];
      if (!ids.some((id) => orphanSet.has(id))) continue;
      const managed = ids.filter((id) => hasBinding.get(id) !== null);
      if (sourceErasedClaimRow(db, row, managed)) continue;
      throw new Error("source_export_denied");
    }
  }
  const boundSources = db
    .query<{ source_key: string }, []>(
      "SELECT DISTINCT b.source_key FROM source_event_bindings b JOIN events e ON e.event_id = b.event_id",
    )
    .all();
  for (const { source_key } of boundSources) {
    const grant = grantOf(source_key);
    if (grant === null || grant.status !== "active" || !grant.policy.purposes.includes("export")) {
      throw new Error("source_export_denied");
    }
    const allowed = grant.policy.allowed_fields;
    if (!allowed.includes("text")) {
      const hasText = db
        .query("SELECT 1 FROM source_event_bindings b JOIN events e ON e.event_id = b.event_id WHERE b.source_key = ? AND length(e.text) > 0 LIMIT 1")
        .get(source_key);
      if (hasText !== null) throw new Error("source_export_denied");
    }
    for (const field of ["subjects", "attachments", "metadata"] as const) {
      if (allowed.includes(field)) continue;
      for (const row of db
        .query<{ raw: string }, [string]>(
          `SELECT e.${field} AS raw FROM source_event_bindings b JOIN events e ON e.event_id = b.event_id WHERE b.source_key = ? AND e.${field} NOT IN ('[]', '{}')`,
        )
        .iterate(source_key)) {
        if (Object.keys(JSON.parse(row.raw) as object).length > 0) {
          throw new Error("source_export_denied");
        }
      }
    }
  }
}
function restoreSourcePolicy(db: Database, backup: string, manifest: ExportManifest, capturedGrants?: readonly Record<string, unknown>[]): void {
  for (const table of SOURCE_BACKUP_TABLES) {
    const required = manifest.schema_versions.ledger >= (table === "native_owner_evidence" ? 12 : table === "source_store_inventory" ? 14 : table === "source_retrieval_stores" ? 13 : 11);
    const path = `ledger/${table}.jsonl`;
    if (required && manifest.files[path] === undefined) throw new Error("backup source policy stream missing");
    const columns = SOURCE_COLUMNS[table];
    const insert = db.prepare(`INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`);
    const values = new Array<string | number | null>(columns.length);
    const handleRow = (row: Record<string, unknown>): void => {
      if (table === "native_owner_evidence" && manifest.schema === LEGACY_BACKUP_SCHEMA) {
        if (Object.hasOwn(row, "event_content_hash")) throw new Error("legacy native owner proof contains a current field");
        row["event_content_hash"] = db.query<{ content_hash: string }, [string]>("SELECT content_hash FROM events WHERE event_id=?")
          .get(asString(row["event_id"], "event_id"))?.content_hash ?? null;
      }
      if (table === "source_grant_receipts" && manifest.schema_versions.ledger < 15 && row["receipt_digest"] === undefined) row["receipt_digest"] = null;
      if (table === "source_store_inventory" && manifest.schema_versions.ledger < 14 && row["erasure_report"] === undefined) row["erasure_report"] = null;
      if (table === "source_store_inventory") row["erasure_report"] = reconcileIdentityErasureReport(row["erasure_report"], manifest.schema);
      let ownKeys = 0;
      for (const key in row) if (Object.hasOwn(row, key)) ownKeys += 1;
      if (ownKeys !== columns.length) throw new Error("invalid source policy backup row");
      for (let i = 0; i < columns.length; i++) {
        const column = columns[i]!;
        if (!Object.hasOwn(row, column)) throw new Error("invalid source policy backup row");
        const value = row[column];
        if (value !== null && typeof value !== "string" && !(typeof value === "number" && Number.isSafeInteger(value))) throw new Error("invalid source policy backup value");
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
  for(const row of db.query<{receipt:string;receipt_digest:string|null},[]>("SELECT receipt,receipt_digest FROM source_grant_receipts").iterate()) {if(row.receipt_digest!==null && row.receipt_digest!==new Bun.CryptoHasher("sha256").update(row.receipt).digest("hex"))throw new Error("backup source receipt integrity mismatch");}
  for (const row of db.query<{ event_id:string; origin:string; request_digest:string; recorded_at:string; filing_state:string }, []>("SELECT * FROM native_owner_evidence").iterate()) {
    if (row.origin !== "correction" || !/^[a-f0-9]{64}$/.test(row.request_digest) || !isRfc3339(row.recorded_at) || !["recorded","filed","failed"].includes(row.filing_state) || db.query("SELECT 1 FROM source_event_bindings WHERE event_id=?").get(row.event_id) !== null || db.query("SELECT 1 FROM events WHERE event_id=?").get(row.event_id) === null) throw new Error("invalid native owner evidence backup");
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
    if (receipt.revision !== grant.revision || receipt.status !== grant.status || receipt.policy_digest !== grant.policy_digest) throw new Error("backup source receipt mismatch");
  }
  for (const row of db.query<{ event_id: string; connector_id: string; source_key: string; grant_revision: number }, []>("SELECT b.*,e.connector_id FROM source_event_bindings b LEFT JOIN events e ON e.event_id=b.event_id").iterate()) {
    let grant = grantsByKey.get(row.source_key);
    if (grant === undefined) {
      grant = inspectSourceGrant(db, row.source_key);
      grantsByKey.set(row.source_key, grant);
    }
    if (grant === null || row.grant_revision < 1 || row.grant_revision > grant.revision || (row.connector_id !== null && row.connector_id !== grant.connector_id)) throw new Error("backup source binding mismatch");
  }
}

// Building blocks the owner-local snapshot in ./snapshot shares with export, so both use one copy of the
// hashed-copy, destination and inventory rules.
export { assertNoPendingPurgeExport, assertSeparated, assertTypedCanonReceipts, sourceHoldsNoExportableEvent, validateRestoredEventOrigins, copyHashed, fsyncDirectory, hashFile, mkdirPrivate, pathUnder, prepareDestination, splitBackupPath, vaultInventory, writePrivateFile };
