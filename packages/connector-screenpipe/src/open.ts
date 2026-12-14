import { Database } from "bun:sqlite";
import { SCREENPIPE_CONNECTOR_ID } from "./config";
import { ScreenpipeConnectorError } from "./errors";

export const BUSY_TIMEOUT_MS = 5_000;

const LOCKED_RE = /database (?:table )?is locked|sqlite_(?:busy|locked)/i;

export function openReadOnly(path: string): Database {
  let db: Database | null = null;
  try {
    db = new Database(path, { readonly: true, create: false, safeIntegers: true });
    db.exec("PRAGMA query_only = 1");
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.query("SELECT name FROM sqlite_master LIMIT 1").get();
    return db;
  } catch (error) {
    if (db !== null) {
      try {
        db.close();
      } catch {
        // Keep the original open/read failure as the actionable error.
      }
    }
    throw classifyDatabaseError(error, path);
  }
}

export function classifyDatabaseError(error: unknown, path: string): ScreenpipeConnectorError {
  if (error instanceof ScreenpipeConnectorError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (LOCKED_RE.test(message)) {
    return new ScreenpipeConnectorError(
      "locked",
      `${SCREENPIPE_CONNECTOR_ID}: screenpipe database is locked; retry`,
      { cause: error },
    );
  }
  return new ScreenpipeConnectorError(
    "misconfigured",
    `${SCREENPIPE_CONNECTOR_ID}: cannot open ${path}: ${message}`,
    { cause: error },
  );
}

export function inReadTransaction<T>(db: Database, operation: () => T): T {
  db.exec("BEGIN");
  try {
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // BEGIN may have failed or SQLite already closed the transaction.
    }
    throw error;
  }
}
