import type { Database } from "bun:sqlite";

type SqlValue = string | number | boolean | bigint | null;

interface SchemaCache {
  schemaVersion: number;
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
  const fresh: SchemaCache = { schemaVersion: sv, columns: new Map() };
  schemaCaches.set(db, fresh);
  return fresh;
}

// Health traverses the same source, class and support tables for every
// admitted page. This only wraps pure synchronous reads in an already
// pinned transaction. Never publish an inventory to another call, a
// writer, a retry, or even a later projection on the same connection.
const projections = new WeakMap<Database, Map<string, boolean>>();

export function withTableSnapshot<T>(db: Database, project: () => T): T {
  if (!db.inTransaction || projections.has(db)) return project();
  projections.set(db, new Map());
  try {
    return project();
  } finally {
    projections.delete(db);
  }
}

/**
 * Cached prepared lookup: one SQL string, used on the hot path. Runs directly
 * against SQLite's in-memory schema table (no connection-level `schema_version`
 * cache) so an overlapping hidden DDL change can never cause an observable
 * cache-miss query-count delta for a scoped reader.
 */
export function tableExists(db: Database, name: string): boolean {
  const snapshot = projections.get(db);
  const known = snapshot?.get(name);
  if (known !== undefined) return known;
  const found = (
    db
      .query<{ name: string }, [string]>(
        "SELECT name FROM pragma_table_list(?1) WHERE schema = 'main' AND name = ?1 AND type <> 'view' AND name <> 'sqlite_schema'",
      )
      .get(name) !== null
  );
  snapshot?.set(name, found);
  return found;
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
