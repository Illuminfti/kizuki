import { applyExtractReplay, EXTRACT_REPLAY_SCHEMA_VERSION } from "../serve/extract-replay-schema";
import { applySourceBackfill, SOURCE_BACKFILL_SCHEMA_VERSION } from "../serve/source-backfill-schema";
import { applyTypedRefs } from "../world/tables/refs";
import { applyObservationHistoryErasure } from "../world/tables/observations";
import { OBSERVATION_HISTORY_ERASURE_MIGRATION_VERSION } from "../world/tables/versions";
import { applyForecasts } from "../world/tables/forecasts";
import { applyAttention } from "../world/tables/attention";
import { applyConsolidation } from "../world/tables/consolidation";
import { applyWorldCanonV33 } from "../canon/world-schema";
import { Database } from "bun:sqlite";
import { manageDatabaseLifetime } from "./lifetime";
import { configureLedgerWalLifecycle } from "./wal-lifecycle";
import { applySourceGrantsV11, applyNativeOwnerEvidenceV12, applySourceStoresV13, applySourceErasureV14, applySourceReceiptIntegrityV15 } from "./source-grants-schema";
import { applyAgentsV9, initAgents } from "../agents/schema";
import { initGraph } from "../graph/schema";
import { initSearch } from "../search/schema";
import { applyCanonV4, initCanon } from "../canon/schema";
import { applyClaimsV3, repairClaimsCompatibility } from "../claims/schema";
import { applyDerivedV10 } from "../derived";
import { applyServeV7, initServe } from "../serve/schema";
import { applySensitivityV6 } from "../sensitivity/schema";
import { applyCheckpointBackfillCompleteV23, applyCheckpointModeCursorsV25, applyConnectionsV8 } from "./connections-schema";
import { LedgerStoreError } from "./errors";
import {
  assertLedgerSchema,
  assertServableLedger,
  inspectLedgerHealth,
  readSchemaVersion,
} from "./integrity";
import type { LedgerHealth } from "./integrity";
import { retryWhileBusy } from "./busy";
import { LEDGER_BUSY_TIMEOUT_MAX_MS, LEDGER_BUSY_TIMEOUT_MS } from "./limits";
import { applyPurgeV5, applyEventPurgeIntegrityV22, applyEventPurgeSelectorKindV24, applyEventPurgeSelectorKindV26, applyEventPurgeSelectorKindV27, applyEventPurgeSelectorKindV28, applyEventPurgeSelectorKindV29, applyEventPurgeSelectorKindV30 } from "./purge-schema";
import { applyPurgeBatchesV19 } from "./purge-batch-schema";
import { applyEventIdentityV16 } from "./event-identity-schema";
import { applyAgentEnrollmentV18 } from "../agents/enrollment-schema";
import { applySourceSurvivorLineageV20 } from "./canon-source-survivor-lineage";
import { applyCanonRecoveryV21 } from "./canon-recovery-schema";
import { oneShotAll, oneShotRun, tableColumns, tableExists } from "./schema";
import { applyLedgerV16 } from "./schema-v16";
import { applyWorldTables } from "../world/schema";
import { applyClaimV2TablesV31 } from "./migrations/claim-v2-v31";
import { applyPurgeReingestV34 } from "./migrations/purge-reingest-v34";
import { applyMachineBodies } from "./machine-body-schema";
import { applyCanonClaimRetries } from "./canon-claim-retry-schema";
import { applyCursorStoreV35 } from "./migrations/cursor-store-v35";
import { CANON_CLAIM_RETRY_MIGRATION_VERSION, SCOPED_CLAIM_IDEMPOTENCY_MIGRATION_VERSION, CURSOR_STORE_MIGRATION_VERSION, PURGE_REINGEST_MIGRATION_VERSION, WORLD_MIGRATION_VERSIONS, LEDGER_MIGRATION_VERSIONS } from "../world/tables/versions";
import { applyKnownRefs } from "../world/tables/known-refs";
import { applyClaimHistorySchema } from "../world/tables/known";
import { applyWorldViewTables } from "../world/tables/views";
import { applyEventClassesMigration } from "./migrations/event-classes";
import { applyScopedClaimIdempotency } from "../claims/scoped-idempotency";
import { instantNanoSql, instantSecondSql } from "../query/sql";

interface Migration {
  version: number;
  sql?: string;
  apply?: (db: Database) => void;
}

const PROMOTIONS_V2_COLUMNS = `
  receipt_id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL UNIQUE,
  provenance TEXT NOT NULL,
  sensitivity TEXT NOT NULL,
  page_path TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'claim',
  before_hash TEXT,
  after_hash TEXT NOT NULL,
  at TEXT NOT NULL
`;

/**
 * v1 leftovers have `page_hash`. A leftover v2-shaped table (historical
 * staging-first open) already has `after_hash` and must not be rewritten
 * through `CREATE TABLE IF NOT EXISTS` plus `SELECT page_hash`.
 */
function applyPromotionsV2(db: Database): void {
  if (!tableExists(db, "promotions")) {
    db.exec(`CREATE TABLE promotions (${PROMOTIONS_V2_COLUMNS}) STRICT;`);
    return;
  }
  const columns = tableColumns(db, "promotions");
  if (columns.includes("page_hash") && columns.includes("after_hash")) {
    throw new LedgerStoreError(
      "corrupt",
      "promotions table has both page_hash and after_hash",
    );
  }
  if (columns.includes("after_hash")) return;
  if (!columns.includes("page_hash")) {
    throw new LedgerStoreError(
      "corrupt",
      "promotions table is missing page_hash and after_hash",
    );
  }
  db.exec(`
    CREATE TABLE promotions_v2 (${PROMOTIONS_V2_COLUMNS}) STRICT;
    INSERT INTO promotions_v2 (
      receipt_id, proposal_id, provenance, sensitivity, page_path,
      kind, before_hash, after_hash, at
    )
    SELECT receipt_id, proposal_id, provenance, sensitivity, page_path,
           'claim', NULL, page_hash, at
      FROM promotions;
    DROP TABLE promotions;
    ALTER TABLE promotions_v2 RENAME TO promotions;
  `);
}

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE events (
        event_id TEXT PRIMARY KEY,
        connector_id TEXT NOT NULL,
        source_record_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        text TEXT NOT NULL,
        subjects TEXT NOT NULL,
        sensitivity_hint TEXT,
        deleted INTEGER NOT NULL,
        attachments TEXT NOT NULL,
        metadata TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        accepted_at TEXT NOT NULL,
        UNIQUE(connector_id, source_record_id, content_hash)
      );

      CREATE TABLE event_purges (
        receipt_id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        purged_at TEXT NOT NULL
      );

      CREATE INDEX events_accepted_order_idx
        ON events(accepted_at, event_id);
      CREATE INDEX events_connector_idx ON events(connector_id);
      CREATE INDEX events_kind_idx ON events(kind);
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE connections (
        connector_id TEXT NOT NULL,
        source_key TEXT NOT NULL CHECK (
          length(source_key) = 26
          AND source_key NOT GLOB '*[^0123456789ABCDEFGHJKMNPQRSTVWXYZ]*'
        ),
        config TEXT NOT NULL CHECK (
          config = '{"schema":"kizuki.connection-config/v1","state_ref_index":null}'
          OR config = '{"schema":"kizuki.connection-config/v1","state_ref_index":0}'
        ),
        secret_refs TEXT NOT NULL CHECK (
          (config = '{"schema":"kizuki.connection-config/v1","state_ref_index":null}' AND secret_refs = '[]')
          OR (
            config = '{"schema":"kizuki.connection-config/v1","state_ref_index":0}'
            AND secret_refs = '["file:connections/' || source_key || '.state"]'
          )
        ),
        connected_at TEXT NOT NULL,
        disconnected_at TEXT,
        PRIMARY KEY (connector_id, source_key)
      ) STRICT;

      CREATE TABLE checkpoints (
        connector_id TEXT NOT NULL,
        source_key TEXT NOT NULL,
        cursor TEXT,
        mode TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_run_at TEXT NOT NULL,
        last_result TEXT NOT NULL,
        PRIMARY KEY (connector_id, source_key)
      ) STRICT;

      CREATE TABLE canon_holds (
        page_path TEXT NOT NULL,
        proposal_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        held_at TEXT NOT NULL,
        PRIMARY KEY (page_path, proposal_id)
      ) STRICT;
    `,
    apply: applyPromotionsV2,
  },
  {
    version: 3,
    apply: applyClaimsV3,
  },
  {
    version: 4,
    apply: applyCanonV4,
  },
  {
    version: 5,
    apply: applyPurgeV5,
  },
  {
    version: 6,
    apply: applySensitivityV6,
  },
  {
    version: 7,
    apply: applyServeV7,
  },
  {
    version: 8,
    apply: applyConnectionsV8,
  },
  {
    version: 9,
    apply: applyAgentsV9,
  },
  {
    version: 10,
    apply: applyDerivedV10,
  },
  { version: 11, apply: applySourceGrantsV11 },
  { version: 12, apply: applyNativeOwnerEvidenceV12 },
  { version: 13, apply: applySourceStoresV13 },
  { version: 14, apply: applySourceErasureV14 },
  { version: 15, apply: applySourceReceiptIntegrityV15 },
  { version: 16, apply: applyEventIdentityV16 },
  { version: 17, apply: applyLedgerV16 },
  { version: 18, apply: applyAgentEnrollmentV18 },
  { version: 19, apply: applyPurgeBatchesV19 },
  { version: 20, apply: applySourceSurvivorLineageV20 },
  { version: 21, apply: applyCanonRecoveryV21 },
  { version: 22, apply: applyEventPurgeIntegrityV22 },
  { version: 23, apply: applyCheckpointBackfillCompleteV23 },
  { version: 24, apply: applyEventPurgeSelectorKindV24 },
  { version: 25, apply: applyCheckpointModeCursorsV25 },
  { version: 26, apply: applyEventPurgeSelectorKindV26 },
  { version: 27, apply: applyEventPurgeSelectorKindV27 },
  { version: 28, apply: applyEventPurgeSelectorKindV28 },
  { version: 29, apply: applyEventPurgeSelectorKindV29 },
  { version: 30, apply: applyEventPurgeSelectorKindV30 },
  { version: 31, apply: applyClaimV2TablesV31 },
  { version: 32, apply: applyWorldTables },
  { version: 33, apply: applyWorldCanonV33 },
  { version: PURGE_REINGEST_MIGRATION_VERSION, apply: applyPurgeReingestV34 },
  { version: CURSOR_STORE_MIGRATION_VERSION, apply: applyCursorStoreV35 },
  { version: WORLD_MIGRATION_VERSIONS.machine_images, apply: applyMachineBodies },
  { version: WORLD_MIGRATION_VERSIONS.view, apply: applyWorldViewTables },
  { version: LEDGER_MIGRATION_VERSIONS.eventClasses, apply: applyEventClassesMigration },
  { version: SCOPED_CLAIM_IDEMPOTENCY_MIGRATION_VERSION, apply: applyScopedClaimIdempotency },
  { version: WORLD_MIGRATION_VERSIONS.known, apply: applyClaimHistorySchema },
  { version: WORLD_MIGRATION_VERSIONS.refs, apply: applyKnownRefs },
  { version: WORLD_MIGRATION_VERSIONS.consol, apply: applyConsolidation },
  { version: WORLD_MIGRATION_VERSIONS.attn, apply: applyAttention },
  { version: WORLD_MIGRATION_VERSIONS.fcst, apply: applyForecasts },
  { version: WORLD_MIGRATION_VERSIONS.typed_refs, apply: applyTypedRefs },
  { version: CANON_CLAIM_RETRY_MIGRATION_VERSION, apply: applyCanonClaimRetries },
  { version: OBSERVATION_HISTORY_ERASURE_MIGRATION_VERSION, apply: applyObservationHistoryErasure },
  { version: EXTRACT_REPLAY_SCHEMA_VERSION, apply: applyExtractReplay },
  { version: SOURCE_BACKFILL_SCHEMA_VERSION, apply: applySourceBackfill },
];

export const LEDGER_SCHEMA_VERSION = MIGRATIONS.at(-1)?.version ?? 0;

function schemaVersionHasId(db: Database): boolean {
  return tableColumns(db, "schema_version").includes("id");
}

function insertVersion(db: Database, version: number): void {
  if (schemaVersionHasId(db)) {
    oneShotRun(db, "INSERT INTO schema_version(id, version) VALUES (1, ?)", version);
    return;
  }
  oneShotRun(db, "INSERT INTO schema_version(version) VALUES (?)", version);
}

function repairSchemaVersion(db: Database): void {
  if (!tableExists(db, "schema_version")) {
    db.exec(`
      CREATE TABLE schema_version (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version INTEGER NOT NULL CHECK (version >= 0)
      ) STRICT;
    `);
    insertVersion(db, 0);
    return;
  }

  const rows = oneShotAll<{ version: number }>(db, "SELECT version FROM schema_version");
  if (rows.length === 0) {
    insertVersion(db, 0);
    return;
  }
  const versions = [...new Set(rows.map((row) => row.version))];
  if (versions.length !== 1) {
    throw new LedgerStoreError("corrupt", "schema_version has conflicting values");
  }
  const version = versions[0];
  if (version === undefined || !Number.isInteger(version) || version < 0) {
    throw new LedgerStoreError("corrupt", "schema_version is not an integer");
  }
  if (rows.length > 1) {
    db.exec("DELETE FROM schema_version");
    insertVersion(db, version);
  }
}

function writeSchemaVersion(db: Database, version: number): void {
  oneShotRun(db, "UPDATE schema_version SET version = ?", version);
}

const EVENTS_OCCURRED_INSTANT_INDEX_SQL = `
CREATE INDEX IF NOT EXISTS events_occurred_instant_idx
  ON events(${instantSecondSql("occurred_at")}, ${instantNanoSql("occurred_at")}, event_id);
CREATE INDEX IF NOT EXISTS events_deleted_idx
  ON events(connector_id, source_record_id, accepted_at, event_id)
  WHERE deleted = 1;
`;

const CLAIMS_WORLD_PENDING_INDEX_SQL = `
CREATE INDEX IF NOT EXISTS claims_world_pending_idx
  ON claims(is_world_typed, status, receipt_id, claim_id);
`;

const SEARCH_DOCUMENTS_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS search_documents_scope_doc_idx
  ON search_documents(scope, doc_id);
CREATE INDEX IF NOT EXISTS search_documents_canon_path_idx
  ON search_documents(scope, path)
  WHERE scope = 'canon';
`;

/**
 * Idempotent composite and expression indexes that accelerate serving, timeline
 * ordering, world materialization, and search counts without changing schema_version.
 */
function ensurePerformanceIndexes(db: Database): void {
  if (tableExists(db, "events")) {
    db.exec(EVENTS_OCCURRED_INSTANT_INDEX_SQL);
  }
  if (tableExists(db, "claims") && tableColumns(db, "claims").includes("is_world_typed")) {
    db.exec(CLAIMS_WORLD_PENDING_INDEX_SQL);
  }
  if (tableExists(db, "search_documents")) {
    db.exec(SEARCH_DOCUMENTS_INDEXES_SQL);
  }
}

function migrate(db: Database, options: { includeStaging?: boolean } = {}): void {
  repairSchemaVersion(db);
  const current = readSchemaVersion(db);
  const latest = LEDGER_SCHEMA_VERSION;
  if (current > latest) {
    throw new LedgerStoreError(
      "corrupt",
      `ledger schema version ${current} is newer than supported version ${latest}`,
    );
  }

  const pending = MIGRATIONS.filter(({ version }) => version > current);
  if (pending.length === 0) {
    db.transaction(() => {
      applyDerivedV10(db);
      repairClaimsCompatibility(db, options);
      applyScopedClaimIdempotency(db);
      ensurePerformanceIndexes(db);
    }).immediate();
    assertLedgerSchema(db, latest);
    return;
  }

  // SQLite requires FK enforcement disabled outside a table-rebuild transaction.
  // The full FK oracle runs before commit; observers see either complete schema.
  const rebuildReceipts = pending.some(migration => migration.version === 33 || migration.version === WORLD_MIGRATION_VERSIONS.typed_refs);
  if (rebuildReceipts && db.inTransaction) throw new LedgerStoreError("corrupt", "typed canon migration requires an outer transaction");
  if (rebuildReceipts) db.exec("PRAGMA foreign_keys=OFF");
  try {
    db.transaction(() => {
      for (const migration of pending) {
        if (migration.sql !== undefined) db.exec(migration.sql);
        migration.apply?.(db);
        writeSchemaVersion(db, migration.version);
      }
      repairClaimsCompatibility(db, options);
      applyScopedClaimIdempotency(db);
      ensurePerformanceIndexes(db);
      if (rebuildReceipts && db.query("PRAGMA foreign_key_check").get() !== null)
        throw new LedgerStoreError("corrupt", "typed canon migration violated foreign keys");
    }).immediate();
  } finally {
    if (rebuildReceipts) db.exec("PRAGMA foreign_keys=ON");
  }
  assertLedgerSchema(db, latest);
}

function validatedBusyTimeout(value: number | undefined): number {
  const timeout = value ?? LEDGER_BUSY_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout < 0 || timeout > LEDGER_BUSY_TIMEOUT_MAX_MS) {
    throw new TypeError("invalid ledger busy timeout");
  }
  return timeout;
}

const WRITER_CACHE_SIZE_KIB = -65_536;
const SERVING_CACHE_SIZE_KIB = -32_768;

function configureLedgerBusyTimeout(db: Database, timeout: number): void {
  db.exec(`PRAGMA busy_timeout = ${timeout}`);
}

/**
 * Connection-local SQLite performance PRAGMAs. Never touch `synchronous` (enrollment
 * requires FULL >= 2) and never acquire a write lock, so serving opens stay read-only.
 */
function configureLedgerPragmas(db: Database, mode: "writer" | "serving"): void {
  const cacheSize = mode === "writer" ? WRITER_CACHE_SIZE_KIB : SERVING_CACHE_SIZE_KIB;
  db.exec(`PRAGMA cache_size = ${cacheSize}`);
  db.exec("PRAGMA temp_store = MEMORY");
}

/**
 * Repair to the current schema. Every step is a write and every step is
 * idempotent, so one bounded retry around the whole of it is the budget: a
 * live daemon rail must not turn opening a vault into a raw lock failure.
 */
export function ensureLedgerSchema(
  db: Database,
  options: { includeStaging?: boolean } = {},
): void {
  retryWhileBusy(() => {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON");
    migrate(db, options);
    initServe(db);
    initCanon(db);
  });
}

export function openLedger(
  dbPath: string,
  options: { busyTimeoutMs?: number; includeStaging?: boolean } = {},
): Database {
  const timeout = validatedBusyTimeout(options.busyTimeoutMs);
  const db = manageDatabaseLifetime(new Database(dbPath));
  try {
    // Apple's SQLite persists WAL/SHM after close by default. Match the normal
    // last-writer cleanup before using a file-backed connection; SQLite owns
    // checkpointing and removal. Immutable previews must never repair journals.
    configureLedgerWalLifecycle(db, dbPath);
    // Apply before migrations: concurrent process startup is a writer too.
    configureLedgerBusyTimeout(db, timeout);
    configureLedgerPragmas(db, "writer");
    ensureLedgerSchema(db, options);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Every surface an adapter serves from, including the derived layers. Reads only. */
function servableAsOpened(db: Database): boolean {
  try {
    if (db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode !== "wal") return false;
    assertServableLedger(db, LEDGER_SCHEMA_VERSION);
    for (const query of [
      "SELECT * FROM search_documents LIMIT 0",
      "SELECT * FROM search_docs LIMIT 0",
      "SELECT sensitivity, dest_sensitivity FROM graph_edges LIMIT 0",
      "SELECT status FROM derived_meta LIMIT 0",
    ]) db.query(query).all();
    return true;
  } catch {
    return false;
  }
}

/**
 * The opener for a long-lived serving adapter. A ledger that is already
 * current is used as it stands: repairing it is a write, and the write lock
 * can be held by another process for as long as a rebuild takes. A ledger
 * that is not current takes the same repair path as `openLedger`.
 */
export function openLedgerForServing(
  dbPath: string,
  options: { busyTimeoutMs?: number } = {},
): Database {
  const timeout = validatedBusyTimeout(options.busyTimeoutMs);
  const db = manageDatabaseLifetime(new Database(dbPath));
  try {
    configureLedgerWalLifecycle(db, dbPath);
    configureLedgerBusyTimeout(db, timeout);
    configureLedgerPragmas(db, "serving");
    if (servableAsOpened(db)) {
      db.exec("PRAGMA foreign_keys = ON");
      return db;
    }
    ensureLedgerSchema(db);
    initSearch(db);
    initGraph(db);
    initAgents(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Run SQLite's bounded planner-statistics optimization on a writable handle. */
export function optimizeLedger(db: Database): void {
  retryWhileBusy(() => {
    db.exec("PRAGMA optimize");
  });
}

export function inspectOpenLedgerHealth(
  db: Database,
  opts: { full?: boolean } = {},
): LedgerHealth {
  return inspectLedgerHealth(db, {
    ...(opts.full === undefined ? {} : { full: opts.full }),
    expectedVersion: LEDGER_SCHEMA_VERSION,
  });
}
