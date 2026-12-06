import { constants, Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

/** Extends Kizuki's lattice (`public < personal < private`) with `work` between `public` and `personal`. */
export const MEMT_SENSITIVITY_ORDER = { public: 0, work: 1, personal: 2, private: 3 } as const;
export type MemtSensitivity = keyof typeof MEMT_SENSITIVITY_ORDER;
export const MEMT_SENSITIVITIES = ["public", "work", "personal", "private"] as const;

export function isMemtSensitivity(value: unknown): value is MemtSensitivity {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(MEMT_SENSITIVITY_ORDER, value);
}

export function compareSensitivity(left: MemtSensitivity, right: MemtSensitivity): number {
  return MEMT_SENSITIVITY_ORDER[left] - MEMT_SENSITIVITY_ORDER[right];
}

export function maxSensitivity(left: MemtSensitivity, right: MemtSensitivity): MemtSensitivity {
  return MEMT_SENSITIVITY_ORDER[left] >= MEMT_SENSITIVITY_ORDER[right] ? left : right;
}

export function withinSensitivityCeiling(item: MemtSensitivity, ceiling: MemtSensitivity): boolean {
  return MEMT_SENSITIVITY_ORDER[item] <= MEMT_SENSITIVITY_ORDER[ceiling];
}

export function allowedSensitivitiesForCeiling(ceiling: MemtSensitivity): MemtSensitivity[] {
  const maxRank = MEMT_SENSITIVITY_ORDER[ceiling];
  return MEMT_SENSITIVITIES.filter((level) => MEMT_SENSITIVITY_ORDER[level] <= maxRank);
}

export function defaultMemtRegistryPath(vaultPath: string): string {
  return join(vaultPath, ".kizuki", "memt", "registry.sqlite");
}

export function defaultMemtSnapshotDir(vaultPath: string): string {
  return join(vaultPath, ".kizuki", "memt", "snapshots");
}

export function canonicalSourceRef(ref: string): string {
  const trimmed = ref.trim();
  if (trimmed.length === 0) return "";
  if (trimmed.startsWith("event:")) {
    const raw = trimmed.slice("event:".length);
    if (raw.length > 0) return raw;
  }
  return trimmed;
}

export function normalizeSourceRefVariants(ref: string): string[] {
  const trimmed = ref.trim();
  if (trimmed.length === 0) return [];
  const variants = new Set<string>([trimmed]);
  if (trimmed.startsWith("event:")) {
    const raw = trimmed.slice("event:".length);
    if (raw.length > 0) variants.add(raw);
  } else if (!trimmed.includes(":")) {
    variants.add(`event:${trimmed}`);
  }
  return [...variants];
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function sha256Hex(input: string | Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(input).digest("hex");
}

export function mergeUniqueStrings(existing: readonly string[], incoming: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of [existing, incoming]) {
    for (const raw of list) {
      const trimmed = raw.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

export function parseStringArrayJson(raw: string, requireNonEmpty = false): string[] {
  if (raw === "[]" || raw.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (v): v is string => typeof v === "string" && (!requireNonEmpty || v.trim().length > 0),
      );
    }
  } catch {
    // ignore malformed JSON
  }
  return [];
}

// Internal shared helpers across packages/memt/src

export function isStringIn<T extends string>(value: unknown, list: readonly T[]): value is T {
  return typeof value === "string" && (list as readonly string[]).includes(value);
}

export function requireNonEmpty(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new Error(`${label} must be non-empty`);
  return trimmed;
}

export function requireSensitivity(value: unknown, label = "sensitivityCeiling"): MemtSensitivity {
  if (!isMemtSensitivity(value)) throw new Error(`invalid ${label}: ${String(value)}`);
  return value;
}

export function safeSensitivity(raw: string): MemtSensitivity {
  return isMemtSensitivity(raw) ? raw : "private";
}

export function isRowWithinCeiling(rawSensitivity: string, ceiling: MemtSensitivity): boolean {
  return isMemtSensitivity(rawSensitivity) && withinSensitivityCeiling(rawSensitivity, ceiling);
}

export function clampUnit(value: number, fallback = 0): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : fallback;
}

export function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const raw = value ?? fallback;
  return Math.max(min, Math.min(max, Number.isFinite(raw) ? Math.floor(raw) : fallback));
}

export function generatePrefixedId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36).padStart(9, "0")}_${randomBytes(6).toString("hex")}`;
}

export function sqlPlaceholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

export function* chunked<T>(items: readonly T[], size = 200): Generator<T[]> {
  for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size);
}

export function expandSourceRefTargets(sourceRefs: readonly string[], includeCanonical = false): string[] {
  const targets = new Set<string>();
  for (const ref of sourceRefs) {
    if (includeCanonical) {
      const canon = canonicalSourceRef(ref);
      if (canon.length > 0) targets.add(canon);
    }
    for (const variant of normalizeSourceRefVariants(ref)) targets.add(variant);
  }
  return [...targets];
}

export function evictOldestIfFull<K, V>(
  map: Map<K, V>,
  max: number,
  onEvict?: (key: K, value: V) => void,
): void {
  if (map.size < max) return;
  const oldest = map.keys().next().value;
  if (oldest === undefined) return;
  if (onEvict !== undefined) onEvict(oldest, map.get(oldest)!);
  map.delete(oldest);
}

type DefinedProps<T extends object> = {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};

export function omitUndefined<T extends object>(obj: T): DefinedProps<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out as DefinedProps<T>;
}

export function resolveRegistryDb(options: {
  readonly db?: Database;
  readonly dbPath?: string;
  readonly vaultPath?: string;
}): { db: Database; ownsDb: boolean } {
  if (options.db !== undefined) return { db: options.db, ownsDb: false };
  const dbPath =
    options.dbPath ?? (options.vaultPath !== undefined ? defaultMemtRegistryPath(options.vaultPath) : ":memory:");
  return { db: openMemtRegistryDb(dbPath), ownsDb: true };
}

const SENS_LIST = "'public', 'work', 'personal', 'private'";
const AREA_LIST =
  "'communication', 'work_standards', 'collaboration_protocol', 'knowledge', 'decision_values', 'developing_taste'";

const REGISTRY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS memt_snapshots (
  partition_key TEXT PRIMARY KEY,
  sensitivity_ceiling TEXT NOT NULL CHECK (sensitivity_ceiling IN (${SENS_LIST})),
  source_ids_json TEXT NOT NULL,
  snapshot_name TEXT NOT NULL,
  identity_sha256 TEXT NOT NULL,
  event_watermark TEXT NOT NULL,
  taint_state TEXT NOT NULL CHECK (taint_state IN ('clean', 'stale', 'purged_invalidated')),
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_memt_snapshots_name ON memt_snapshots(snapshot_name);
CREATE INDEX IF NOT EXISTS idx_memt_snapshots_taint ON memt_snapshots(taint_state);

CREATE TABLE IF NOT EXISTS memt_snapshot_sources (
  partition_key TEXT NOT NULL REFERENCES memt_snapshots(partition_key) ON DELETE CASCADE,
  source_id TEXT NOT NULL,
  PRIMARY KEY (partition_key, source_id)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_memt_snapshot_sources_source ON memt_snapshot_sources(source_id);

CREATE TABLE IF NOT EXISTS experiences (
  id TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  sensitivity TEXT NOT NULL CHECK (sensitivity IN (${SENS_LIST})),
  condition TEXT NOT NULL,
  recommendation TEXT NOT NULL,
  verification TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('verified', 'observed', 'failed', 'superseded')),
  citations_json TEXT NOT NULL,
  confidence REAL NOT NULL CHECK (confidence >= 0.0 AND confidence <= 1.0),
  use_count INTEGER NOT NULL DEFAULT 0 CHECK (use_count >= 0),
  internalized_in_snapshot TEXT,
  embedding BLOB,
  dedup_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_experiences_domain_scope ON experiences(domain, scope_key);
CREATE INDEX IF NOT EXISTS idx_experiences_domain_scope_updated ON experiences(domain, scope_key, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_experiences_scope_key ON experiences(scope_key);
CREATE INDEX IF NOT EXISTS idx_experiences_updated ON experiences(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_experiences_dedup ON experiences(dedup_key);
CREATE INDEX IF NOT EXISTS idx_experiences_filter ON experiences(sensitivity, outcome, domain);
CREATE INDEX IF NOT EXISTS idx_experiences_uninternalized
  ON experiences(outcome, domain, sensitivity, confidence DESC) WHERE internalized_in_snapshot IS NULL;
CREATE INDEX IF NOT EXISTS idx_experiences_created ON experiences(created_at);

CREATE TABLE IF NOT EXISTS experience_sources (
  experience_id TEXT NOT NULL REFERENCES experiences(id) ON DELETE CASCADE,
  source_ref TEXT NOT NULL,
  PRIMARY KEY (experience_id, source_ref)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_experience_sources_ref ON experience_sources(source_ref);

CREATE VIRTUAL TABLE IF NOT EXISTS experiences_fts USING fts5(
  id UNINDEXED, domain, scope_key, condition, recommendation, verification,
  tokenize = 'unicode61 remove_diacritics 2'
);
INSERT INTO experiences_fts(experiences_fts, rank)
  VALUES('rank', 'bm25(0.0, 2.5, 2.0, 3.0, 2.5, 1.0)');

CREATE TABLE IF NOT EXISTS engram_lived_hours (
  scope_key TEXT NOT NULL,
  hour INTEGER NOT NULL CHECK (hour >= 0),
  PRIMARY KEY (scope_key, hour)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS engram_uses (
  experience_id TEXT NOT NULL REFERENCES experiences(id) ON DELETE CASCADE,
  session_key TEXT NOT NULL,
  used_at TEXT NOT NULL,
  PRIMARY KEY (experience_id, session_key)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_engram_uses_order ON engram_uses(experience_id, used_at);

CREATE TABLE IF NOT EXISTS engram_trace (
  experience_id TEXT PRIMARY KEY REFERENCES experiences(id) ON DELETE CASCADE,
  strength REAL NOT NULL CHECK (strength >= 0.0 AND strength <= 1.0),
  stability REAL NOT NULL CHECK (stability >= 0.0 AND stability <= 1.0),
  accessibility REAL NOT NULL CHECK (accessibility >= 0.0 AND accessibility <= 1.0),
  as_of_lived_hours REAL NOT NULL CHECK (as_of_lived_hours >= 0.0),
  use_count INTEGER NOT NULL CHECK (use_count >= 1),
  spaced_uses REAL NOT NULL CHECK (spaced_uses >= 0.0),
  last_used_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_engram_trace_last_used ON engram_trace(last_used_at);

CREATE TABLE IF NOT EXISTS engram_links (
  source_id TEXT NOT NULL REFERENCES experiences(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES experiences(id) ON DELETE CASCADE,
  relation TEXT NOT NULL CHECK (relation IN ('co_activated', 'distilled_into', 'supports', 'contradicts')),
  weight REAL NOT NULL CHECK (weight > 0.0 AND weight <= 1.0),
  formed_at TEXT NOT NULL,
  formed_by TEXT NOT NULL,
  PRIMARY KEY (source_id, target_id, relation),
  CHECK (source_id != target_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_engram_links_target ON engram_links(target_id);

CREATE TABLE IF NOT EXISTS engram_interference (
  experience_id TEXT NOT NULL REFERENCES experiences(id) ON DELETE CASCADE,
  cause_id TEXT NOT NULL REFERENCES experiences(id) ON DELETE CASCADE,
  session_key TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (experience_id, cause_id, session_key),
  CHECK (experience_id != cause_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_engram_interference_since ON engram_interference(experience_id, at);
CREATE INDEX IF NOT EXISTS idx_engram_interference_cause ON engram_interference(cause_id);

CREATE TABLE IF NOT EXISTS engram_questions (
  id TEXT PRIMARY KEY,
  experience_id TEXT NOT NULL REFERENCES experiences(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('lesson', 'fact')),
  status TEXT NOT NULL CHECK (status IN ('open', 'answered', 'retired', 'skipped')),
  asked_at TEXT NOT NULL,
  surfaced_count INTEGER NOT NULL DEFAULT 0 CHECK (surfaced_count >= 0),
  answered_at TEXT,
  verdict TEXT CHECK (verdict IS NULL OR verdict IN ('still_true', 'changed', 'no_longer_true', 'unsure', 'skip')),
  UNIQUE (experience_id, kind)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_engram_questions_open ON engram_questions(status, asked_at, id);

CREATE TABLE IF NOT EXISTS collaboration_records (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL,
  partition_key TEXT NOT NULL,
  area TEXT NOT NULL CHECK (area IN (${AREA_LIST})),
  kind TEXT NOT NULL CHECK (kind IN ('rule', 'example_positive', 'example_negative', 'criterion')),
  condition TEXT NOT NULL,
  guidance TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  verification TEXT NOT NULL DEFAULT '',
  scope_json TEXT NOT NULL,
  exceptions_json TEXT NOT NULL,
  evidence_refs_json TEXT NOT NULL,
  source_roots_json TEXT NOT NULL,
  sensitivity TEXT NOT NULL CHECK (sensitivity IN (${SENS_LIST})),
  taint TEXT NOT NULL CHECK (taint IN ('clean', 'quoted')),
  authority_level TEXT NOT NULL CHECK (authority_level IN ('inferred_taste', 'observed_preference', 'owner_instruction')),
  epistemic_status TEXT NOT NULL CHECK (epistemic_status IN ('hypothesis', 'corroborated', 'owner_instruction', 'contested', 'retracted')),
  confidence REAL NOT NULL CHECK (confidence >= 0.0 AND confidence <= 1.0),
  uncertainty REAL NOT NULL CHECK (uncertainty >= 0.0 AND uncertainty <= 1.0),
  valid_from TEXT,
  valid_until TEXT,
  conflict_group TEXT,
  superseded_by TEXT,
  dedup_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_collab_records_lookup
  ON collaboration_records(person_id, partition_key, sensitivity, area, epistemic_status);
CREATE INDEX IF NOT EXISTS idx_collab_records_dedup
  ON collaboration_records(person_id, partition_key, dedup_key);
CREATE INDEX IF NOT EXISTS idx_collab_records_superseded_by
  ON collaboration_records(superseded_by) WHERE superseded_by IS NOT NULL;

CREATE TABLE IF NOT EXISTS collaboration_record_sources (
  record_id TEXT NOT NULL REFERENCES collaboration_records(id) ON DELETE CASCADE,
  source_ref TEXT NOT NULL,
  PRIMARY KEY (record_id, source_ref)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_collab_record_sources_ref ON collaboration_record_sources(source_ref);

CREATE TABLE IF NOT EXISTS collaboration_handoffs (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL,
  person_id TEXT NOT NULL,
  partition_key TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  served_slice_hash TEXT NOT NULL,
  task TEXT NOT NULL,
  area TEXT NOT NULL CHECK (area IN (${AREA_LIST})),
  kind TEXT NOT NULL CHECK (kind IN ('agent_claim', 'owner_edit', 'owner_correction', 'observed_outcome')),
  outcome_status TEXT NOT NULL CHECK (outcome_status IN ('unverified_agent_claim', 'observed_pass', 'observed_fail', 'owner_corrected')),
  work_summary TEXT NOT NULL,
  artifact_ref TEXT NOT NULL DEFAULT '',
  correction_text TEXT NOT NULL DEFAULT '',
  supersedes_record_id TEXT,
  created_record_id TEXT,
  evidence_refs_json TEXT NOT NULL,
  sensitivity TEXT NOT NULL CHECK (sensitivity IN (${SENS_LIST})),
  reverted_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (person_id, partition_key, idempotency_key)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_collab_handoffs_lookup
  ON collaboration_handoffs(person_id, partition_key, sensitivity, created_at DESC);

CREATE TABLE IF NOT EXISTS collaboration_handoff_sources (
  handoff_id TEXT NOT NULL REFERENCES collaboration_handoffs(id) ON DELETE CASCADE,
  source_ref TEXT NOT NULL,
  PRIMARY KEY (handoff_id, source_ref)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_collab_handoff_sources_ref ON collaboration_handoff_sources(source_ref);

CREATE TABLE IF NOT EXISTS collaboration_progress (
  person_id TEXT NOT NULL,
  partition_key TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('connecting', 'partial_backfill', 'complete')),
  historical_complete INTEGER NOT NULL CHECK (historical_complete IN (0, 1)),
  resume_cursor TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (person_id, partition_key)
) STRICT;
`;

const EXPERIENCE_ADDED_COLUMNS = [
  "standing INTEGER NOT NULL DEFAULT 0 CHECK (standing IN (0, 1))",
  "is_lesson INTEGER NOT NULL DEFAULT 0 CHECK (is_lesson IN (0, 1))",
  "examined_at TEXT",
] as const;

const EXPERIENCE_ADDED_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_experiences_examined ON experiences(examined_at, id);
CREATE INDEX IF NOT EXISTS idx_experiences_standing ON experiences(updated_at) WHERE standing = 1;
CREATE INDEX IF NOT EXISTS idx_experiences_lessons ON experiences(created_at) WHERE is_lesson = 1;
`;

function addMissingColumns(db: Database, table: string, ddls: readonly string[]): void {
  const existing = new Set(
    db.query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)").all(table).map((r) => r.name),
  );
  for (const ddl of ddls) {
    const name = ddl.split(/\s+/)[0];
    if (name !== undefined && !existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}

export function hasEngramSchema(db: Database): boolean {
  const tables = db
    .query<{ n: number }, []>(
      `SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'
         AND name IN ('engram_lived_hours', 'engram_uses', 'engram_trace', 'engram_links', 'engram_interference', 'engram_questions')`,
    )
    .get();
  if (tables?.n !== 6) return false;
  const cols = db
    .query<{ n: number }, []>(
      "SELECT count(*) AS n FROM pragma_table_info('experiences') WHERE name IN ('standing', 'is_lesson', 'examined_at')",
    )
    .get();
  return cols?.n === 3;
}

function enforceFileMode0600(filePath: string): void {
  if (filePath === ":memory:" || filePath === "") return;
  for (const candidate of [filePath, `${filePath}-wal`, `${filePath}-shm`]) {
    if (existsSync(candidate)) {
      try {
        chmodSync(candidate, 0o600);
      } catch {
        // Best-effort on filesystems that disallow chmod.
      }
    }
  }
}

function backfillExperienceSourcesIfNeeded(db: Database): void {
  const needsBackfill =
    db
      .query<{ ok: number }, []>(
        `SELECT 1 AS ok FROM experiences
         WHERE citations_json != '[]' AND citations_json != ''
           AND NOT EXISTS (SELECT 1 FROM experience_sources LIMIT 1)
         LIMIT 1`,
      )
      .get() !== null;
  if (!needsBackfill) return;
  const rows = db
    .query<{ id: string; citations_json: string }, []>(
      "SELECT id, citations_json FROM experiences WHERE citations_json != '[]' AND citations_json != ''",
    )
    .all();
  if (rows.length === 0) return;
  const insert = db.query("INSERT OR IGNORE INTO experience_sources (experience_id, source_ref) VALUES (?, ?)");
  db.transaction(() => {
    for (const row of rows) {
      for (const item of parseStringArrayJson(row.citations_json)) {
        const ref = canonicalSourceRef(item);
        if (ref.length > 0) insert.run(row.id, ref);
      }
    }
  })();
}

export interface OpenMemtRegistryOptions {
  readonly busyTimeoutMs?: number;
}

export function openMemtRegistryDb(dbPath: string, options: OpenMemtRegistryOptions = {}): Database {
  const busyTimeoutMs = options.busyTimeoutMs ?? 5_000;
  if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 60_000) {
    throw new RangeError("busyTimeoutMs must be an integer between 0 and 60000");
  }
  const isFile = dbPath !== ":memory:" && dbPath !== "";
  if (isFile) mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });

  const db = new Database(dbPath);
  try {
    if (process.platform === "darwin" && isFile) db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 0);
    db.exec(
      `PRAGMA busy_timeout = ${busyTimeoutMs};
       PRAGMA journal_mode = WAL;
       PRAGMA foreign_keys = ON;
       PRAGMA synchronous = NORMAL;
       PRAGMA temp_store = MEMORY;
       PRAGMA cache_size = -16000;
       PRAGMA wal_autocheckpoint = 2000;
       ${isFile ? "PRAGMA mmap_size = 67108864;" : ""}`,
    );
    db.exec(REGISTRY_SCHEMA_SQL);
    addMissingColumns(db, "experiences", EXPERIENCE_ADDED_COLUMNS);
    db.exec(EXPERIENCE_ADDED_INDEXES_SQL);
    backfillExperienceSourcesIfNeeded(db);
    enforceFileMode0600(dbPath);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
