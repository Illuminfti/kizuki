import { Database } from "bun:sqlite";
import {
  CANON_CLAIM_RETRY_MIGRATION_VERSION,
  CURSOR_STORE_MIGRATION_VERSION,
  EXTRACT_REPLAY_SCHEMA_VERSION,
  LEDGER_MIGRATION_VERSIONS,
  OBSERVATION_HISTORY_ERASURE_MIGRATION_VERSION,
  PURGE_REINGEST_MIGRATION_VERSION,
  SCOPED_CLAIM_IDEMPOTENCY_MIGRATION_VERSION,
  SOURCE_BACKFILL_SCHEMA_VERSION,
  WORLD_MIGRATION_VERSIONS,
} from "../world/tables/versions";
import { instantNanoSql, instantSecondSql } from "../query/sql";
import { retryWhileBusy } from "./busy";
import { LedgerStoreError } from "./errors";
import {
  assertLedgerSchema,
  inspectLedgerHealth,
  readSchemaVersion,
} from "./integrity";
import type { LedgerHealth } from "./integrity";
import { manageDatabaseLifetime } from "./lifetime";
import { oneShotAll, oneShotRun, tableColumns, tableExists } from "./schema";
import {
  configureLedgerBusyTimeout,
  configureLedgerPragmas,
  LEDGER_SCHEMA_VERSION,
  openLedgerForServing,
  validatedBusyTimeout,
} from "./serve-open";
import { configureLedgerWalLifecycle } from "./wal-lifecycle";

export { LEDGER_SCHEMA_VERSION, openLedgerForServing };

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

let cachedMigrations: readonly Migration[] | null = null;

/**
 * Load historical migration modules on demand so read paths and current-schema
 * opens do not pay cold-import overhead for 40+ migration files. Every require
 * uses a static literal so compiled binaries bundle all migration modules.
 */
function loadMigrations(): readonly Migration[] {
  if (cachedMigrations !== null) return cachedMigrations;
  const { applyExtractReplay } = require("../serve/extract-replay-schema") as typeof import("../serve/extract-replay-schema");
  const { applySourceBackfill } = require("../serve/source-backfill-schema") as typeof import("../serve/source-backfill-schema");
  const { applyTypedRefs } = require("../world/tables/refs") as typeof import("../world/tables/refs");
  const { applyObservationHistoryErasure } = require("../world/tables/observations") as typeof import("../world/tables/observations");
  const { applyForecasts } = require("../world/tables/forecasts") as typeof import("../world/tables/forecasts");
  const { applyAttention } = require("../world/tables/attention") as typeof import("../world/tables/attention");
  const { applyConsolidation } = require("../world/tables/consolidation") as typeof import("../world/tables/consolidation");
  const { applyWorldCanonV33 } = require("../canon/world-schema") as typeof import("../canon/world-schema");
  const {
    applySourceGrantsV11,
    applyNativeOwnerEvidenceV12,
    applySourceStoresV13,
    applySourceErasureV14,
    applySourceReceiptIntegrityV15,
  } = require("./source-grants-schema") as typeof import("./source-grants-schema");
  const { applyAgentsV9 } = require("../agents/schema") as typeof import("../agents/schema");
  const { applyCanonV4 } = require("../canon/schema") as typeof import("../canon/schema");
  const { applyClaimsV3 } = require("../claims/schema") as typeof import("../claims/schema");
  const { applyDerivedV10 } = require("../derived") as typeof import("../derived");
  const { applyServeV7 } = require("../serve/schema") as typeof import("../serve/schema");
  const { applySensitivityV6 } = require("../sensitivity/schema") as typeof import("../sensitivity/schema");
  const {
    applyCheckpointBackfillCompleteV23,
    applyCheckpointModeCursorsV25,
    applyConnectionsV8,
  } = require("./connections-schema") as typeof import("./connections-schema");
  const {
    applyPurgeV5,
    applyEventPurgeIntegrityV22,
    applyEventPurgeSelectorKindV24,
    applyEventPurgeSelectorKindV26,
    applyEventPurgeSelectorKindV27,
    applyEventPurgeSelectorKindV28,
    applyEventPurgeSelectorKindV29,
    applyEventPurgeSelectorKindV30,
  } = require("./purge-schema") as typeof import("./purge-schema");
  const { applyPurgeBatchesV19 } = require("./purge-batch-schema") as typeof import("./purge-batch-schema");
  const { applyEventIdentityV16 } = require("./event-identity-schema") as typeof import("./event-identity-schema");
  const { applyAgentEnrollmentV18 } = require("../agents/enrollment-schema") as typeof import("../agents/enrollment-schema");
  const { applySourceSurvivorLineageV20 } = require("./canon-source-survivor-lineage") as typeof import("./canon-source-survivor-lineage");
  const { applyCanonRecoveryV21 } = require("./canon-recovery-schema") as typeof import("./canon-recovery-schema");
  const { applyLedgerV16 } = require("./schema-v16") as typeof import("./schema-v16");
  const { applyWorldTables } = require("../world/schema") as typeof import("../world/schema");
  const { applyClaimV2TablesV31 } = require("./migrations/claim-v2-v31") as typeof import("./migrations/claim-v2-v31");
  const { applyPurgeReingestV34 } = require("./migrations/purge-reingest-v34") as typeof import("./migrations/purge-reingest-v34");
  const { applyMachineBodies } = require("./machine-body-schema") as typeof import("./machine-body-schema");
  const { applyCanonClaimRetries } = require("./canon-claim-retry-schema") as typeof import("./canon-claim-retry-schema");
  const { applyCursorStoreV35 } = require("./migrations/cursor-store-v35") as typeof import("./migrations/cursor-store-v35");
  const { applyKnownRefs } = require("../world/tables/known-refs") as typeof import("../world/tables/known-refs");
  const { applyClaimHistorySchema } = require("../world/tables/known") as typeof import("../world/tables/known");
  const { applyWorldViewTables } = require("../world/tables/views") as typeof import("../world/tables/views");
  const { applyEventClassesMigration } = require("./migrations/event-classes") as typeof import("./migrations/event-classes");
  const { applyScopedClaimIdempotency } = require("../claims/scoped-idempotency") as typeof import("../claims/scoped-idempotency");

  const migrations: readonly Migration[] = [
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
    { version: 3, apply: applyClaimsV3 },
    { version: 4, apply: applyCanonV4 },
    { version: 5, apply: applyPurgeV5 },
    { version: 6, apply: applySensitivityV6 },
    { version: 7, apply: applyServeV7 },
    { version: 8, apply: applyConnectionsV8 },
    { version: 9, apply: applyAgentsV9 },
    { version: 10, apply: applyDerivedV10 },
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
  if (migrations.at(-1)?.version !== LEDGER_SCHEMA_VERSION) {
    throw new LedgerStoreError(
      "corrupt",
      `LEDGER_SCHEMA_VERSION (${LEDGER_SCHEMA_VERSION}) disagrees with latest migration (${migrations.at(-1)?.version ?? 0})`,
    );
  }
  cachedMigrations = migrations;
  return migrations;
}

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
  ON claims(status, receipt_id, claim_id)
  WHERE status = 'live' AND receipt_id IS NULL;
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
  if (tableExists(db, "claims") && tableColumns(db, "claims").includes("receipt_id")) {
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

  const { repairClaimsCompatibility } = require("../claims/schema") as typeof import("../claims/schema");
  const { applyScopedClaimIdempotency } = require("../claims/scoped-idempotency") as typeof import("../claims/scoped-idempotency");
  if (current === latest) {
    const { applyDerivedV10 } = require("../derived") as typeof import("../derived");
    db.transaction(() => {
      applyDerivedV10(db);
      repairClaimsCompatibility(db, options);
      applyScopedClaimIdempotency(db);
      ensurePerformanceIndexes(db);
    }).immediate();
    assertLedgerSchema(db, latest);
    return;
  }

  const pending = loadMigrations().filter(({ version }) => version > current);
  // SQLite requires FK enforcement disabled outside a table-rebuild transaction.
  // The full FK oracle runs before commit; observers see either complete schema.
  const rebuildReceipts = pending.some(
    (migration) => migration.version === 33 || migration.version === WORLD_MIGRATION_VERSIONS.typed_refs,
  );
  if (rebuildReceipts && db.inTransaction) {
    throw new LedgerStoreError("corrupt", "typed canon migration requires an outer transaction");
  }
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
      if (rebuildReceipts && db.query("PRAGMA foreign_key_check").get() !== null) {
        throw new LedgerStoreError("corrupt", "typed canon migration violated foreign keys");
      }
    }).immediate();
  } finally {
    if (rebuildReceipts) db.exec("PRAGMA foreign_keys=ON");
  }
  assertLedgerSchema(db, latest);
}

const HOT_SCHEMA_TABLES = [
  "schema_version",
  "events",
  "claims",
  "proposals",
  "claim_supersessions",
  "claim_bindings",
  "retrieval_ops",
  "identity_links",
  "canon_write_intents",
  "source_event_bindings",
  "source_grants",
  "connector_sensitivity",
  "native_owner_evidence",
  "event_purges",
  "canon_receipts",
  "canon_machine_byte_intents",
  "canon_machine_body_images",
  "search_docs",
  "search_documents",
] as const;

/**
 * Populate per-connection schema caches after schema commits so subsequent
 * write transactions (e.g. batched ingest) do not re-query pragma_table_list
 * on every event while db.inTransaction is true.
 */
function warmLedgerSchemaCaches(db: Database): void {
  if (db.inTransaction) return;
  for (const table of HOT_SCHEMA_TABLES) {
    tableExists(db, table);
  }
  tableColumns(db, "schema_version");
  tableColumns(db, "claims");
  tableColumns(db, "proposals");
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
  const { initServe } = require("../serve/schema") as typeof import("../serve/schema");
  const { initCanon } = require("../canon/schema") as typeof import("../canon/schema");
  retryWhileBusy(() => {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON");
    migrate(db, options);
    initServe(db);
    initCanon(db);
  });
  warmLedgerSchemaCaches(db);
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
