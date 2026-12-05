import { Database } from "bun:sqlite";
import { SOURCE_BACKFILL_SCHEMA_VERSION } from "../world/tables/versions";
import { assertServableLedger } from "./integrity";
import { manageDatabaseLifetime } from "./lifetime";
import { LEDGER_BUSY_TIMEOUT_MAX_MS, LEDGER_BUSY_TIMEOUT_MS } from "./limits";
import { configureLedgerWalLifecycle } from "./wal-lifecycle";

export const LEDGER_SCHEMA_VERSION = SOURCE_BACKFILL_SCHEMA_VERSION;

const WRITER_CACHE_SIZE_KIB = -65_536;
const SERVING_CACHE_SIZE_KIB = -32_768;

export function validatedBusyTimeout(value: number | undefined): number {
  const timeout = value ?? LEDGER_BUSY_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout < 0 || timeout > LEDGER_BUSY_TIMEOUT_MAX_MS) {
    throw new TypeError("invalid ledger busy timeout");
  }
  return timeout;
}

export function configureLedgerBusyTimeout(db: Database, timeout: number): void {
  db.exec(`PRAGMA busy_timeout = ${timeout}`);
}

/**
 * Connection-local SQLite performance PRAGMAs for WAL databases.
 * `synchronous = NORMAL` is crash-safe in WAL mode and avoids per-commit fsync
 * stalls on ext4; `agents/enrollment.ts` sets `PRAGMA synchronous = FULL` on
 * its own connection. None of these PRAGMAs acquire a write lock.
 */
export function configureLedgerPragmas(db: Database, mode: "writer" | "serving"): void {
  const cacheSize = mode === "writer" ? WRITER_CACHE_SIZE_KIB : SERVING_CACHE_SIZE_KIB;
  db.exec(`PRAGMA cache_size = ${cacheSize}`);
  db.exec("PRAGMA temp_store = MEMORY");
  db.exec("PRAGMA synchronous = NORMAL");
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
 * Lightweight opener for serving adapters and CLI/MCP read paths. When the
 * ledger is already current and servable (the common path), returns without
 * loading migration or schema-initialization modules. Only falls back to the
 * full migrator on an uninitialized or behind-version database.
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
    const { ensureLedgerSchema } = require("./db") as typeof import("./db");
    const { initSearch } = require("../search/schema") as typeof import("../search/schema");
    const { initGraph } = require("../graph/schema") as typeof import("../graph/schema");
    const { initAgents } = require("../agents/schema") as typeof import("../agents/schema");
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
