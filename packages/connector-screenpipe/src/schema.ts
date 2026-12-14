import type { Database } from "bun:sqlite";
import { ScreenpipeConnectorError } from "./errors";
import { toSafeNumber } from "./read";

export const SCREENPIPE_SCHEMA_FLOOR = 20260613130000;
export const SCREENPIPE_SCHEMA_VERIFIED = 20260828143000;

export type ColumnAffinity = "INTEGER" | "TEXT" | "REAL" | "NUMERIC";

export interface ColumnContract {
  name: string;
  affinity: ColumnAffinity;
  /** `pk` accepts SQLite's INTEGER PRIMARY KEY notnull=0 quirk. */
  notnull: boolean | "pk";
}

const col = (name: string, affinity: ColumnAffinity, notnull: boolean | "pk" = false): ColumnContract => ({
  name,
  affinity,
  notnull,
});

export const REQUIRED_COLUMN_CONTRACTS = {
  frames: [
    col("id", "INTEGER", "pk"), col("timestamp", "NUMERIC", true),
    col("app_name", "TEXT"), col("window_name", "TEXT"),
    col("browser_url", "TEXT"), col("device_name", "TEXT", true),
    col("focused", "NUMERIC"), col("full_text", "TEXT"),
    col("text_source", "TEXT"), col("capture_trigger", "TEXT"),
    col("snapshot_path", "TEXT"), col("document_path", "TEXT"),
    col("video_chunk_id", "INTEGER"), col("offset_index", "INTEGER", true),
  ],
  audio_transcriptions: [
    col("id", "INTEGER", "pk"), col("audio_chunk_id", "INTEGER", true),
    col("offset_index", "INTEGER", true), col("timestamp", "NUMERIC", true),
    col("transcription", "TEXT", true), col("device", "TEXT", true),
    col("is_input_device", "NUMERIC", true), col("speaker_id", "INTEGER"),
    col("transcription_engine", "TEXT", true), col("start_time", "REAL"),
    col("end_time", "REAL"),
  ],
  audio_chunks: [
    col("id", "INTEGER", "pk"), col("file_path", "TEXT", true), col("timestamp", "NUMERIC"),
  ],
  speakers: [col("id", "INTEGER", "pk"), col("name", "TEXT")],
} as const satisfies Record<string, readonly ColumnContract[]>;

const columnNames = (cols: readonly ColumnContract[]): readonly string[] => cols.map((c) => c.name);

export const REQUIRED_COLUMNS: {
  [K in keyof typeof REQUIRED_COLUMN_CONTRACTS]: readonly string[];
} = {
  frames: columnNames(REQUIRED_COLUMN_CONTRACTS.frames),
  audio_transcriptions: columnNames(REQUIRED_COLUMN_CONTRACTS.audio_transcriptions),
  audio_chunks: columnNames(REQUIRED_COLUMN_CONTRACTS.audio_chunks),
  speakers: columnNames(REQUIRED_COLUMN_CONTRACTS.speakers),
};

export const REQUIRED_INDEXES = [
  { table: "frames", columns: ["timestamp"] },
  { table: "audio_transcriptions", columns: ["timestamp"] },
] as const;

export interface SchemaReport {
  ok: boolean;
  migrations_table: boolean;
  floor_applied: boolean;
  max_migration: number | null;
  newer_than_verified: boolean;
  missing: string[];
  incompatible: string[];
  missing_indexes: string[];
  detail: string;
}

type PragmaColumn = { name: unknown; type: unknown; notnull: unknown; pk: unknown };

export function inspectSchema(db: Database): SchemaReport {
  const migrationsTable =
    db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_sqlx_migrations'").get() !== null;

  let floorApplied = false;
  let maxMigration: number | null = null;
  let invalidMaxMigration = false;
  if (migrationsTable) {
    const floor = db
      .query<{ value: unknown }, [number]>(
        "SELECT COUNT(*) AS value FROM _sqlx_migrations WHERE version = ? AND success = 1",
      )
      .get(SCREENPIPE_SCHEMA_FLOOR);
    floorApplied = numericValue(floor?.value ?? null) > 0;
    const rawMax =
      db.query<{ value: unknown }, []>("SELECT MAX(version) AS value FROM _sqlx_migrations WHERE success = 1").get()
        ?.value ?? null;
    maxMigration = toSafeNumber(rawMax);
    invalidMaxMigration = rawMax !== null && maxMigration === null;
  }

  const missing: string[] = [];
  const incompatible: string[] = [];
  const tableInfos = new Map<string, PragmaColumn[]>();
  for (const [table, required] of Object.entries(REQUIRED_COLUMN_CONTRACTS)) {
    const rows = db.query<PragmaColumn, []>(`PRAGMA table_info(${table})`).all();
    tableInfos.set(table, rows);
    const actual = new Map<string, PragmaColumn>();
    for (const row of rows) if (typeof row.name === "string") actual.set(row.name, row);
    for (const column of required) {
      const found = actual.get(column.name);
      if (found === undefined) missing.push(`${table}.${column.name}`);
      else {
        const mismatch = columnMismatch(table, column, found);
        if (mismatch !== null) incompatible.push(mismatch);
      }
    }
  }
  missing.sort();
  incompatible.sort();

  const missingIndexes = REQUIRED_INDEXES.filter(
    ({ table, columns }) => !hasCoveringIndex(db, table, columns, tableInfos.get(table) ?? []),
  ).map(({ table, columns }) => `${table}(${columns.join(",")})`);

  const newerThanVerified = maxMigration !== null && maxMigration > SCREENPIPE_SCHEMA_VERIFIED;
  const report = {
    ok:
      migrationsTable &&
      floorApplied &&
      !invalidMaxMigration &&
      !newerThanVerified &&
      missing.length === 0 &&
      incompatible.length === 0 &&
      missingIndexes.length === 0,
    migrations_table: migrationsTable,
    floor_applied: floorApplied,
    max_migration: maxMigration,
    newer_than_verified: newerThanVerified,
    missing,
    incompatible,
    missing_indexes: missingIndexes,
  };
  return { ...report, detail: schemaDetail(report, invalidMaxMigration) };
}

export function assertSchema(db: Database): SchemaReport {
  const report = inspectSchema(db);
  if (!report.ok) throw new ScreenpipeConnectorError("schema_mismatch", report.detail);
  return report;
}

export function sqliteAffinity(declaredType: unknown): string | null {
  if (typeof declaredType !== "string") return null;
  const type = declaredType.toUpperCase();
  if (type.includes("INT")) return "INTEGER";
  if (type.includes("CHAR") || type.includes("CLOB") || type.includes("TEXT")) return "TEXT";
  if (type.includes("BLOB")) return "BLOB";
  if (type.includes("REAL") || type.includes("FLOA") || type.includes("DOUB")) return "REAL";
  return "NUMERIC";
}

function columnMismatch(table: string, expected: ColumnContract, actual: PragmaColumn): string | null {
  if (sqliteAffinity(actual.type) !== expected.affinity) {
    return `${table}.${expected.name} expected ${expected.affinity} affinity`;
  }
  const pk = numericValue(actual.pk) > 0;
  const notnull = numericValue(actual.notnull) > 0;
  if (expected.notnull === "pk") return pk ? null : `${table}.${expected.name} expected primary key`;
  if (expected.notnull && !notnull && !pk) return `${table}.${expected.name} expected NOT NULL`;
  if (!expected.notnull && notnull) return `${table}.${expected.name} expected nullable`;
  return null;
}

function hasCoveringIndex(
  db: Database,
  table: string,
  columns: readonly string[],
  tableInfo: PragmaColumn[],
): boolean {
  const stringNames = (rows: Array<{ name: unknown }>) =>
    rows.map((r) => r.name).filter((name): name is string => typeof name === "string");
  const covers = (actual: readonly string[]) =>
    actual.length >= columns.length && columns.every((c, i) => actual[i] === c);

  for (const index of db.query<{ name: unknown }, []>(`PRAGMA index_list(${table})`).all()) {
    if (typeof index.name !== "string") continue;
    if (covers(stringNames(db.query<{ name: unknown }, []>(`PRAGMA index_info(${index.name})`).all()))) {
      return true;
    }
  }
  const pkRows = tableInfo
    .filter((row) => numericValue(row.pk) > 0)
    .sort((left, right) => numericValue(left.pk) - numericValue(right.pk));
  return covers(stringNames(pkRows));
}

function schemaDetail(state: Omit<SchemaReport, "detail">, invalidMaxMigration: boolean): string {
  if (!state.migrations_table) return "not a screenpipe database (no _sqlx_migrations table)";
  if (invalidMaxMigration) return "screenpipe schema mismatch: invalid migration version";
  if (!state.floor_applied) {
    return `screenpipe schema older than supported: migration ${SCREENPIPE_SCHEMA_FLOOR} not applied (max ${state.max_migration ?? "none"}); update screenpipe`;
  }
  if (state.missing.length > 0) return `screenpipe schema mismatch: missing ${state.missing.join(", ")}`;
  if (state.incompatible.length > 0) return `screenpipe schema mismatch: ${state.incompatible.join(", ")}`;
  if (state.missing_indexes.length > 0) {
    return `screenpipe schema mismatch: missing index ${state.missing_indexes.join(", ")}`;
  }
  if (state.newer_than_verified) {
    return `screenpipe schema too new: max migration ${state.max_migration} > ${SCREENPIPE_SCHEMA_VERIFIED}; update kizuki before reading this database`;
  }
  return `screenpipe schema verified (max migration ${state.max_migration})`;
}

function numericValue(value: unknown): number {
  return typeof value === "bigint" ? Number(value) : typeof value === "number" ? value : 0;
}
