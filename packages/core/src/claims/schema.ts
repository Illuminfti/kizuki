import type { Database } from "bun:sqlite";
import { tableColumns, tableExists } from "../ledger/schema";
import { canonicalizeProducer, isProducer } from "../contracts/proposal";
import { claimKey, contentSignature } from "./hash";
import { applyScopedClaimIdempotency } from "./scoped-idempotency";
import { SCOPED_CLAIM_IDEMPOTENCY_MIGRATION_VERSION } from "../world/tables/versions";

/** RFC 0002 §18.1 — claims-core widens durable state to schema v3. */
export const CLAIMS_SCHEMA_VERSION = 3;

const CLAIMS_TABLE = `
CREATE TABLE IF NOT EXISTS claims (
  claim_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  target TEXT,
  body TEXT NOT NULL,
  frontmatter TEXT NOT NULL,
  provenance TEXT NOT NULL,
  subjects TEXT NOT NULL,
  producer TEXT NOT NULL,
  confidence REAL NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  subject TEXT,
  predicate TEXT,
  object TEXT,
  polarity TEXT NOT NULL DEFAULT 'positive',
  claim_key TEXT,
  authority TEXT NOT NULL DEFAULT 'connector_evidence',
  sensitivity TEXT,
  taint TEXT NOT NULL DEFAULT 'quoted',
  model_ref TEXT,
  valid_from TEXT NOT NULL DEFAULT '',
  valid_to TEXT,
  asserted_at TEXT NOT NULL DEFAULT '',
  retracted_at TEXT,
  superseded_by TEXT,
  receipt_id TEXT,
  corroboration INTEGER NOT NULL DEFAULT 1,
  last_confirmed_at TEXT
) STRICT;
`;

const LEGACY_SOURCE_INDEX = `
CREATE INDEX IF NOT EXISTS claims_legacy_source_event
  ON claims(json_extract(provenance, '$[0]'))
  WHERE claim_key IS NULL AND producer = 'deterministic'
    AND authority = 'connector_evidence' AND kind IN ('entity', 'claim');
`;

const CLAIMS_INDEXES = `
CREATE INDEX IF NOT EXISTS claims_by_key ON claims(claim_key, status, valid_from);
CREATE INDEX IF NOT EXISTS claims_by_status ON claims(status, created_at);
CREATE INDEX IF NOT EXISTS claims_by_subject ON claims(subject, status);
CREATE INDEX IF NOT EXISTS claims_owner_correction_idx ON claims(authority) WHERE authority = 'owner_correction';
${LEGACY_SOURCE_INDEX}
`;

const SUPPORTING_TABLES = `
CREATE TABLE IF NOT EXISTS claim_supersessions (
  winner TEXT NOT NULL,
  loser TEXT NOT NULL,
  rule TEXT NOT NULL,
  prior_valid_to TEXT,
  receipt_id TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (winner, loser)
) STRICT;
CREATE TABLE IF NOT EXISTS claim_bindings (
  claim_key TEXT NOT NULL,
  page_id TEXT NOT NULL,
  bound_at TEXT NOT NULL,
  PRIMARY KEY (claim_key, page_id)
) STRICT;
CREATE TABLE IF NOT EXISTS retrieval_ops (
  op_id TEXT PRIMARY KEY,
  store TEXT NOT NULL,
  op TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  done_at TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS retrieval_ops_pending
  ON retrieval_ops(state, created_at);
CREATE TABLE IF NOT EXISTS identity_links (
  subject_a TEXT NOT NULL,
  subject_b TEXT NOT NULL,
  score REAL NOT NULL,
  evidence TEXT NOT NULL,
  status TEXT NOT NULL,
  decided_by TEXT NOT NULL,
  receipt_id TEXT,
  at TEXT NOT NULL,
  PRIMARY KEY (subject_a, subject_b)
) STRICT;
CREATE INDEX IF NOT EXISTS identity_links_by_b ON identity_links(subject_b);
`;

const COMPAT_PROPOSALS = `
CREATE TABLE IF NOT EXISTS proposals (
  proposal_id TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  target      TEXT,
  body        TEXT NOT NULL,
  frontmatter TEXT NOT NULL,
  provenance  TEXT NOT NULL,
  subjects    TEXT NOT NULL,
  producer    TEXT NOT NULL,
  confidence  REAL NOT NULL,
  status      TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  body_hash   TEXT NOT NULL,
  content_hash TEXT NOT NULL DEFAULT ''
) STRICT;
DROP INDEX IF EXISTS proposals_idempotency;
CREATE INDEX IF NOT EXISTS proposals_by_status
  ON proposals (status, created_at);
CREATE INDEX IF NOT EXISTS proposals_single_provenance_idx
  ON proposals (status, json_extract(provenance, '$[0]'))
  WHERE json_array_length(provenance) = 1;
CREATE INDEX IF NOT EXISTS proposals_multi_provenance_idx
  ON proposals (status)
  WHERE json_array_length(provenance) > 1;
`;

function columnNames(db: Database, table: string): Set<string> {
  return new Set(tableColumns(db, table));
}

function addColumn(db: Database, table: string, ddl: string): void {
  const name = ddl.split(/\s+/)[0];
  if (name === undefined) return;
  if (columnNames(db, table).has(name)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}

function rewriteClaimStatuses(db: Database): void {
  db.exec(`
    UPDATE claims SET status = CASE status
      WHEN 'pending' THEN 'skipped'
      WHEN 'promoted' THEN 'live'
      WHEN 'rejected' THEN 'superseded'
      WHEN 'withdrawn' THEN 'skipped'
      ELSE status
    END
    WHERE status IN ('pending', 'promoted', 'rejected', 'withdrawn');
  `);
}

function backfillTemporal(db: Database): void {
  db.exec(`
    UPDATE claims SET valid_from = created_at
     WHERE valid_from IS NULL OR valid_from = '';
    UPDATE claims SET asserted_at = created_at
     WHERE asserted_at IS NULL OR asserted_at = '';
    UPDATE claims SET sensitivity = 'private'
     WHERE sensitivity IS NULL OR sensitivity = '';
    UPDATE claims SET last_confirmed_at = created_at
     WHERE last_confirmed_at IS NULL;
  `);
}

function convertRejections(db: Database): void {
  if (!tableExists(db, "rejections")) return;
  const rows = db
    .query<
      {
        body_hash: string;
        reason: string;
        proposal_id: string;
        at: string;
      },
      []
    >("SELECT body_hash, reason, proposal_id, at FROM rejections")
    .all();

  const insert = db.query(
    `INSERT INTO claims
       (claim_id, kind, target, body, frontmatter, provenance, subjects,
        producer, confidence, status, created_at, body_hash,
        subject, predicate, object, polarity, claim_key, authority,
        sensitivity, taint, model_ref, valid_from, valid_to, asserted_at,
        retracted_at, superseded_by, receipt_id, corroboration, last_confirmed_at)
     VALUES (?, 'claim', NULL, ?, ?, ?, '[]', 'owner', 1, ?, ?, ?,
             ?, ?, NULL, 'negative', ?, 'owner_correction',
             'private', 'clean', NULL, ?, NULL, ?, NULL, NULL, NULL, 1, ?)`,
  );

  type RejectedSource = { subjects: string; body: string; body_hash: string };
  const byId = db.query<RejectedSource, [string]>(
    "SELECT subjects, body, body_hash FROM claims WHERE claim_id = ?",
  );
  const byBody = db.query<RejectedSource, [string]>(
    "SELECT subjects, body, body_hash FROM claims WHERE body_hash = ? LIMIT 2",
  );
  for (const row of rows) {
    const exact = byId.get(row.proposal_id);
    // Infer a subject only from the named unchanged proposal, or one unique
    // body match when the named proposal is missing. Ambiguity stays skipped.
    let source = exact;
    if (exact === null) {
      const matches = byBody.all(row.body_hash);
      source = matches.length === 1 ? matches[0] ?? null : null;
    } else if (exact.body_hash !== row.body_hash) {
      source = null;
    }
    const subjectsRaw = source?.subjects ?? "[]";
    let subject: string | null = null;
    try {
      const parsed: unknown = JSON.parse(subjectsRaw);
      if (Array.isArray(parsed) && typeof parsed[0] === "string") {
        subject = parsed[0];
      }
    } catch {
      subject = null;
    }
    const inferable = subject !== null;
    const key = subject !== null ? claimKey(subject, "decision.rejected") : null;
    const status = inferable ? "live" : "skipped";
    const frontmatter = JSON.stringify({
      "x-rejection-reason": row.reason,
      "x-migrated-from": "rejections",
    });
    const convertedHash = new Bun.CryptoHasher("sha256")
      .update(`rejection:${row.body_hash}:${row.proposal_id}`)
      .digest("hex");
    insert.run(
      `rej-${convertedHash}`,
      source?.body ?? row.reason,
      frontmatter,
      JSON.stringify(["migrated-rejection"]),
      status,
      row.at,
      convertedHash,
      subject,
      inferable ? "decision.rejected" : null,
      key,
      row.at,
      row.at,
      row.at,
    );
  }

  db.exec("DROP TABLE rejections");
}

/** Staging still reads `proposals`; keep it a projection of `claims`. */
export function syncCompatProposals(db: Database): void {
  if (!tableExists(db, "proposals")) {
    db.exec(COMPAT_PROPOSALS);
  }
  if (tableExists(db, "claims")) {
    addColumn(db, "claims", "content_hash TEXT NOT NULL DEFAULT ''");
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
    FROM claims ${columnNames(db,"claims").has("is_world_typed") ? "WHERE is_world_typed=0" : ""};
  `);
  applyLegacyStagingIdempotency(db);
}

function widenClaims(db: Database): void {
  addColumn(db, "claims", "subject TEXT");
  addColumn(db, "claims", "predicate TEXT");
  addColumn(db, "claims", "object TEXT");
  addColumn(db, "claims", "polarity TEXT NOT NULL DEFAULT 'positive'");
  addColumn(db, "claims", "claim_key TEXT");
  addColumn(db, "claims", "authority TEXT NOT NULL DEFAULT 'connector_evidence'");
  addColumn(db, "claims", "sensitivity TEXT");
  addColumn(db, "claims", "taint TEXT NOT NULL DEFAULT 'quoted'");
  addColumn(db, "claims", "model_ref TEXT");
  addColumn(db, "claims", "valid_from TEXT NOT NULL DEFAULT ''");
  addColumn(db, "claims", "valid_to TEXT");
  addColumn(db, "claims", "asserted_at TEXT NOT NULL DEFAULT ''");
  addColumn(db, "claims", "retracted_at TEXT");
  addColumn(db, "claims", "superseded_by TEXT");
  addColumn(db, "claims", "receipt_id TEXT");
  addColumn(db, "claims", "corroboration INTEGER NOT NULL DEFAULT 1");
  addColumn(db, "claims", "last_confirmed_at TEXT");
}

/**
 * RFC 0002 §18.1 v3. Idempotent: safe on a fresh database and on a v2
 * database that already has a `proposals` table.
 */
export function applyClaimsV3(db: Database): void {
  if (tableExists(db, "proposals") && !tableExists(db, "claims")) {
    db.exec("ALTER TABLE proposals RENAME TO claims");
    db.exec("DROP INDEX IF EXISTS proposals_idempotency");
    db.exec("DROP INDEX IF EXISTS proposals_by_status");
    if (columnNames(db, "claims").has("proposal_id")) {
      db.exec("ALTER TABLE claims RENAME COLUMN proposal_id TO claim_id");
    }
  }

  db.exec(CLAIMS_TABLE);
  if (tableExists(db, "claims")) {
    widenClaims(db);
    backfillTemporal(db);
    rewriteClaimStatuses(db);
  }
  db.exec(CLAIMS_INDEXES);
  db.exec(SUPPORTING_TABLES);
  convertRejections(db);
  syncCompatProposals(db);
}

function claimsSurfaceReady(db: Database): boolean {
  if (!tableExists(db, "claims")) return false;
  const claims = columnNames(db, "claims");
  if (!claims.has("claim_id") || !claims.has("claim_key") || !claims.has("authority")) {
    return false;
  }
  return (
    tableExists(db, "claim_supersessions") &&
    tableExists(db, "claim_bindings") &&
    tableExists(db, "retrieval_ops") &&
    tableExists(db, "identity_links") &&
    tableExists(db, "proposals")
  );
}

interface ClaimsSchemaEntry {
  schemaVersion: number;
  surfaceReady: boolean;
  stagingIndexesReady: boolean;
  legacySourceIndexReady: boolean;
  hasClaimsContentHash: boolean;
}

interface ClaimsSchemaSlot {
  committed?: ClaimsSchemaEntry | undefined;
  tx?: ClaimsSchemaEntry | undefined;
}

const claimsSchemaCaches = new WeakMap<Database, ClaimsSchemaSlot>();

function readSqliteSchemaVersion(db: Database): { sv: number; inTx: boolean } | null {
  if (!("inTransaction" in db)) return null;
  const row = db
    .query<{ schema_version: number }, []>("PRAGMA schema_version")
    .get();
  if (row === null || row === undefined) return null;
  return { sv: row.schema_version, inTx: db.inTransaction };
}

function indexSql(db: Database, name: string): string | null {
  const statement = db.prepare<{ sql: string | null }, [string]>(
    "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?",
  );
  try {
    return statement.get(name)?.sql ?? null;
  } finally {
    statement.finalize();
  }
}

function computeClaimsSchemaState(db: Database): Omit<ClaimsSchemaEntry, "schemaVersion"> {
  const surfaceReady = claimsSurfaceReady(db);
  const hasClaims = tableExists(db, "claims");
  const hasClaimsContentHash = hasClaims && columnNames(db, "claims").has("content_hash");
  let stagingIndexesReady = false;
  if (
    tableExists(db, "proposals") &&
    columnNames(db, "proposals").has("content_hash") &&
    (!hasClaims || hasClaimsContentHash)
  ) {
    const hasProposalsByHash = indexSql(db, "proposals_by_content_hash") !== null;
    const hasClaimsByHash = !hasClaims || indexSql(db, "claims_by_content_hash") !== null;
    if (hasProposalsByHash && hasClaimsByHash) {
      const proposalsSql = indexSql(db, "proposals_signature") ?? "";
      const claimsSql = indexSql(db, "claims_idempotency") ?? "";
      const signatureSql = indexSql(db, "claims_signature_idempotency") ?? "";
      stagingIndexesReady =
        proposalsSql.includes("content_hash") &&
        proposalsSql.includes("pending") &&
        claimsSql.includes("content_hash") &&
        signatureSql.includes("content_hash");
    }
  }
  const legacySourceIndexReady = indexSql(db, "claims_legacy_source_event") !== null;
  return {
    surfaceReady,
    stagingIndexesReady,
    legacySourceIndexReady,
    hasClaimsContentHash,
  };
}

function cachedClaimsSchemaState(db: Database): Omit<ClaimsSchemaEntry, "schemaVersion"> {
  const ver = readSqliteSchemaVersion(db);
  if (ver !== null) {
    let slot = claimsSchemaCaches.get(db);
    if (ver.inTx) {
      if (slot?.tx !== undefined && slot.tx.schemaVersion === ver.sv) {
        return slot.tx;
      }
      if (slot?.committed !== undefined && slot.committed.schemaVersion === ver.sv) {
        return slot.committed;
      }
      const computed = computeClaimsSchemaState(db);
      if (slot === undefined) {
        slot = {};
        claimsSchemaCaches.set(db, slot);
      }
      slot.tx = { schemaVersion: ver.sv, ...computed };
      return computed;
    }
    if (slot !== undefined && slot.tx !== undefined) {
      slot.tx = undefined;
    }
    if (slot?.committed !== undefined && slot.committed.schemaVersion === ver.sv) {
      return slot.committed;
    }
    const computed = computeClaimsSchemaState(db);
    if (slot === undefined) {
      slot = {};
      claimsSchemaCaches.set(db, slot);
    }
    slot.committed = { schemaVersion: ver.sv, ...computed };
    return computed;
  }
  return computeClaimsSchemaState(db);
}

function backfillProposalContentHash(db: Database): void {
  type ProposalHashRow = {
    proposal_id: string;
    kind: string;
    target: string | null;
    body: string;
    frontmatter: string;
    subjects: string;
    producer: string;
    confidence: number;
    content_hash: string;
    claim_key: string | null;
  };
  const keySql = tableExists(db, "claims") && columnNames(db, "claims").has("claim_key")
    ? "(SELECT claim_key FROM claims WHERE claims.claim_id = proposals.proposal_id)"
    : "NULL";
  const select = db.prepare<ProposalHashRow, []>(
    `SELECT proposal_id, kind, target, body, frontmatter, subjects,
            producer, confidence, content_hash, ${keySql} AS claim_key
       FROM proposals`,
  );
  const update = db.prepare(
    "UPDATE proposals SET content_hash = ? WHERE proposal_id = ?",
  );
  try {
    for (const row of select.all()) {
      let frontmatter: Record<string, unknown> = {};
      let subjects: string[] = [];
      try {
        const parsed: unknown = JSON.parse(row.frontmatter);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          frontmatter = parsed as Record<string, unknown>;
        }
      } catch {
        frontmatter = {};
      }
      try {
        const parsed: unknown = JSON.parse(row.subjects);
        if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
          subjects = parsed;
        }
      } catch {
        subjects = [];
      }
      update.run(
        contentSignature({
          kind: row.kind,
          target: row.target,
          body: row.body,
          frontmatter,
          subjects,
          producer: isProducer(row.producer)
            ? canonicalizeProducer(row.producer)
            : row.producer,
          confidence: row.confidence,
          claim_key: row.claim_key,
        }),
        row.proposal_id,
      );
    }
  } finally {
    select.finalize();
    update.finalize();
  }
}

/**
 * One occupant per signature, matching lookup: pending first, then
 * oldest promoted. The same id stays pending/promoted and live.
 */
function keepSignatureOccupant(db: Database): void {
  db.exec(`
    CREATE TEMP TABLE signature_keepers (
      content_hash TEXT PRIMARY KEY,
      keeper_id TEXT NOT NULL
    );
  `);
  try {
    db.exec(`
      INSERT INTO signature_keepers
      SELECT content_hash, proposal_id FROM (
        SELECT content_hash, proposal_id,
               ROW_NUMBER() OVER (
                 PARTITION BY content_hash
                 ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'promoted' THEN 1 ELSE 2 END,
                          created_at, proposal_id
               ) AS rn
          FROM proposals
         WHERE content_hash <> '' AND status IN ('pending', 'promoted')
      )
      WHERE rn = 1;
    `);
    db.exec(`
      UPDATE proposals
         SET status = 'withdrawn'
       WHERE status = 'pending'
         AND content_hash <> ''
         AND proposal_id NOT IN (SELECT keeper_id FROM signature_keepers);
    `);
    if (tableExists(db, "claims")) {
      db.exec(`
        INSERT OR IGNORE INTO signature_keepers
        SELECT content_hash, claim_id FROM (
          SELECT content_hash, claim_id,
                 ROW_NUMBER() OVER (
                   PARTITION BY content_hash
                   ORDER BY created_at, claim_id
                 ) AS rn
            FROM claims
           WHERE status = 'live'
             AND kind <> 'purge_review'
             AND content_hash <> ''
        )
        WHERE rn = 1;
      `);
      db.exec(`
        UPDATE claims
           SET status = 'skipped',
               retracted_at = COALESCE(retracted_at, created_at)
         WHERE status = 'live'
           AND kind <> 'purge_review'
           AND content_hash <> ''
           AND claim_id NOT IN (SELECT keeper_id FROM signature_keepers);
      `);
    }
  } finally {
    db.exec("DROP TABLE signature_keepers");
  }
}

/**
 * Pending-only content-signature idempotency for the legacy proposals
 * projection, and the versioned live-only claims lookup so a withdrawn row
 * cannot occupy the slot of later evidence. Indexes are dropped before
 * hashes are rewritten so a remigration collapse cannot abort init.
 */
export function applyLegacyStagingIdempotency(db: Database): void {
  if (!tableExists(db, "proposals")) return;
  addColumn(db, "proposals", "content_hash TEXT NOT NULL DEFAULT ''");
  db.exec("DROP INDEX IF EXISTS proposals_idempotency");
  db.exec("DROP INDEX IF EXISTS proposals_signature");
  backfillProposalContentHash(db);
  if (tableExists(db, "claims")) {
    addColumn(db, "claims", "content_hash TEXT NOT NULL DEFAULT ''");
    db.exec("DROP INDEX IF EXISTS claims_idempotency");
    db.exec("DROP INDEX IF EXISTS claims_signature_idempotency");
    db.exec(
      `UPDATE claims
          SET content_hash = (
            SELECT p.content_hash FROM proposals p
             WHERE p.proposal_id = claims.claim_id
          )
        WHERE ${columnNames(db,"claims").has("is_world_typed") ? "is_world_typed=0 AND" : ""} EXISTS (
            SELECT 1 FROM proposals p
             WHERE p.proposal_id = claims.claim_id AND p.content_hash <> ''
          )`,
    );
  }
  keepSignatureOccupant(db);
  db.exec(
    `CREATE UNIQUE INDEX proposals_signature
       ON proposals (content_hash)
       WHERE status = 'pending'`,
  );
  // Filing looks a signature up among pending and promoted rows, and every
  // filing re-checks that no live claim lacks one. The partial indexes serve
  // neither `IN (...)`, a promoted row nor a blank hash, so without these each
  // proposal filed reads a whole table and a backfill is quadratic.
  db.exec(
    "CREATE INDEX IF NOT EXISTS proposals_by_content_hash ON proposals (content_hash)",
  );
  if (!tableExists(db, "claims")) return;
  db.exec(
    "CREATE INDEX IF NOT EXISTS claims_by_content_hash ON claims (content_hash)",
  );
  const version = tableExists(db, "schema_version")
    ? db.query<{ version: number }, []>("SELECT version FROM schema_version").get()?.version ?? 0
    : 0;
  if (version >= SCOPED_CLAIM_IDEMPOTENCY_MIGRATION_VERSION) {
    applyScopedClaimIdempotency(db);
  } else db.exec(
    `CREATE UNIQUE INDEX claims_idempotency
       ON claims (kind, coalesce(target, ''), body_hash)
       WHERE status = 'live' AND kind <> 'purge_review'
         AND (content_hash IS NULL OR content_hash = '') ${columnNames(db,"claims").has("is_world_typed") ? "AND is_world_typed=0" : ""}`,
  );
  // Typed World rows sit outside both legacy idempotency rules.
  db.exec(
    `CREATE UNIQUE INDEX claims_signature_idempotency
       ON claims (content_hash)
       WHERE status = 'live' AND kind <> 'purge_review' AND content_hash <> '' ${columnNames(db,"claims").has("is_world_typed") ? "AND is_world_typed=0" : ""}`,
  );
  claimsSchemaCaches.delete(db);
}

const EMPTY_PROPOSAL_SIGNATURE_SQL = `
  SELECT 1 AS ok FROM proposals
   WHERE content_hash = '' AND status IN ('pending', 'promoted')
   LIMIT 1
`;

const EMPTY_LIVE_SIGNATURE_COMBINED_SQL = `
  SELECT (
    EXISTS (
      SELECT 1 FROM proposals
       WHERE content_hash = '' AND status IN ('pending', 'promoted')
    )
    OR EXISTS (
      SELECT 1 FROM claims INDEXED BY claims_by_content_hash
       WHERE content_hash = ''
         AND status = 'live'
         AND kind <> 'purge_review'
         AND EXISTS (SELECT 1 FROM proposals p WHERE p.proposal_id = claims.claim_id)
    )
  ) AS has_empty
`;

function stagingIdempotencyReady(db: Database): boolean {
  const state = cachedClaimsSchemaState(db);
  if (!state.stagingIndexesReady) return false;
  return !emptyLiveSignature(db, state.hasClaimsContentHash);
}

function emptyLiveSignature(db: Database, hasClaimsContentHash?: boolean): boolean {
  const checkClaims =
    hasClaimsContentHash ??
    (tableExists(db, "claims") && columnNames(db, "claims").has("content_hash"));
  if (checkClaims) {
    const row = db
      .query<{ has_empty: number }, []>(EMPTY_LIVE_SIGNATURE_COMBINED_SQL)
      .get();
    return row !== null && row.has_empty === 1;
  }
  return db.query<{ ok: number }, []>(EMPTY_PROPOSAL_SIGNATURE_SQL).get() !== null;
}

/**
 * Low-level claims compatibility repairs. The ledger migrator is the only
 * schema owner; callers must not call these directly. Staging repair is
 * opt-in because it widens historical claim rows with staging-only columns.
 */
export function repairClaimsCompatibility(
  db: Database,
  options: { includeStaging?: boolean } = {},
): void {
  if (!claimsSurfaceReady(db)) {
    applyClaimsV3(db);
    claimsSchemaCaches.delete(db);
  }
  if (indexSql(db, "claims_legacy_source_event") === null) {
    db.exec(LEGACY_SOURCE_INDEX);
    claimsSchemaCaches.delete(db);
  }
  if (options.includeStaging && !stagingIdempotencyReady(db)) {
    applyLegacyStagingIdempotency(db);
  }
}

export function claimsCompatibilityReady(db: Database): boolean {
  const state = cachedClaimsSchemaState(db);
  if (!state.surfaceReady || !state.stagingIndexesReady || !state.legacySourceIndexReady) {
    return false;
  }
  return !emptyLiveSignature(db, state.hasClaimsContentHash);
}
