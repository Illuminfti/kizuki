import type { Database } from "bun:sqlite";

type SqlValue = string | number | boolean | bigint | null;

interface SchemaCache {
  schemaVersion: number;
  tables: Map<string, boolean>;
  columns: Map<string, string[]>;
}

const schemaCaches = new WeakMap<Database, SchemaCache>();

function schemaCacheState(db: Database): { sv: number; cached: SchemaCache | undefined; inTx: boolean } | null {
  if (!("inTransaction" in db)) return null;
  const row = db
    .query<{ schema_version: number }, []>("PRAGMA schema_version")
    .get();
  if (row === null || row === undefined) return null;
  const sv = row.schema_version;
  const inTx = db.inTransaction;
  const existing = schemaCaches.get(db);
  if (existing !== undefined && existing.schemaVersion === sv) {
    return { sv, cached: existing, inTx };
  }
  return { sv, cached: undefined, inTx };
}

function storeSchemaCache(db: Database, sv: number, inTx: boolean): SchemaCache | null {
  if (inTx) return null;
  const fresh: SchemaCache = { schemaVersion: sv, tables: new Map(), columns: new Map() };
  schemaCaches.set(db, fresh);
  return fresh;
}

/**
 * Cached: one SQL string, used on the hot path. Memoized per connection
 * against committed `PRAGMA schema_version` so cross-connection DDL and rolled-
 * back uncommitted DDL are always observed accurately without repeating
 * `pragma_table_list` on every hot-path call.
 */
export function tableExists(db: Database, name: string): boolean {
  const state = schemaCacheState(db);
  if (state !== null && state.cached !== undefined) {
    const hit = state.cached.tables.get(name);
    if (hit !== undefined) return hit;
  }
  const exists = db
    .query<{ name: string }, [string]>(
      "SELECT name FROM pragma_table_list(?1) WHERE schema = 'main' AND name = ?1 AND type <> 'view' AND name <> 'sqlite_schema'",
    )
    .get(name) !== null;
  if (state !== null) {
    const target = state.cached ?? storeSchemaCache(db, state.sv, state.inTx);
    if (target !== null) target.tables.set(name, exists);
  }
  return exists;
}

/** Prepare, read one row, finalize. Migrate/assert SQL must not fill Bun's query cache. */
export function oneShotGet<Row>(
  db: Database,
  sql: string,
  ...params: SqlValue[]
): Row | null {
  const statement = db.prepare(sql);
  try {
    return (statement.get(...params) as Row | null | undefined) ?? null;
  } finally {
    statement.finalize();
  }
}

/** Prepare, read every row, finalize. Same cache rule as `oneShotGet`. */
export function oneShotAll<Row>(
  db: Database,
  sql: string,
  ...params: SqlValue[]
): Row[] {
  const statement = db.prepare(sql);
  try {
    return statement.all(...params) as Row[];
  } finally {
    statement.finalize();
  }
}

/** Prepare, write, finalize. Same cache rule as `oneShotGet`. */
export function oneShotRun(
  db: Database,
  sql: string,
  ...params: SqlValue[]
): void {
  const statement = db.prepare(sql);
  try {
    statement.run(...params);
  } finally {
    statement.finalize();
  }
}

export function tableColumns(db: Database, table: string): string[] {
  const state = schemaCacheState(db);
  if (state !== null && state.cached !== undefined) {
    const hit = state.cached.columns.get(table);
    if (hit !== undefined) return [...hit];
  }
  const cols = oneShotAll<{ name: string }>(
    db,
    "SELECT name FROM pragma_table_info(?) ORDER BY cid",
    table,
  ).map(({ name }) => name);
  if (state !== null) {
    const target = state.cached ?? storeSchemaCache(db, state.sv, state.inTx);
    if (target !== null) target.columns.set(table, cols);
  }
  return [...cols];
}
