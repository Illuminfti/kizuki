import type { Database } from "bun:sqlite";
import { runImmediate } from "./busy";
import { tableColumns, tableExists } from "./schema";

/** Ledger v8: connection identity, unique source keys, append-only run history. */
export function applyConnectionsV8(db: Database): void {
  db.exec(`
    ALTER TABLE connections
      ADD COLUMN implementation_version TEXT NOT NULL DEFAULT '';
    CREATE UNIQUE INDEX IF NOT EXISTS connections_source_key_uidx
      ON connections(source_key);
    CREATE TABLE connection_runs (
      run_id TEXT PRIMARY KEY,
      connector_id TEXT NOT NULL,
      source_key TEXT NOT NULL,
      mode TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT NOT NULL,
      previous_cursor TEXT,
      attempted_cursor TEXT,
      committed_cursor TEXT,
      stored INTEGER NOT NULL,
      duplicates INTEGER NOT NULL,
      errors TEXT NOT NULL,
      status TEXT NOT NULL,
      FOREIGN KEY (connector_id, source_key)
        REFERENCES connections(connector_id, source_key)
    ) STRICT;
    CREATE INDEX connection_runs_source_finished
      ON connection_runs(connector_id, source_key, finished_at);
  `);
}

/** Ledger v23: sticky backfill completion that sync cannot overwrite. */
export function applyCheckpointBackfillCompleteV23(db: Database): void {
  if (tableColumns(db, "checkpoints").includes("backfill_complete")) return;
  db.exec(`
    ALTER TABLE checkpoints
      ADD COLUMN backfill_complete INTEGER NOT NULL DEFAULT 0
      CHECK (backfill_complete IN (0, 1));
  `);
}

/** Ledger v25: independent backfill and sync resume tokens. */
export function applyCheckpointModeCursorsV25(db: Database): void {
  if (tableColumns(db, "checkpoints").includes("backfill_cursor")) return;
  db.exec(`
    ALTER TABLE checkpoints ADD COLUMN backfill_cursor TEXT;
    ALTER TABLE checkpoints ADD COLUMN sync_cursor TEXT;
    UPDATE checkpoints SET
      backfill_cursor = (
        SELECT r.committed_cursor FROM connection_runs r
         WHERE r.connector_id = checkpoints.connector_id
           AND r.source_key = checkpoints.source_key
           AND r.mode = 'backfill' AND r.status = 'ok'
         ORDER BY r.finished_at DESC, r.run_id DESC
         LIMIT 1
      ),
      sync_cursor = (
        SELECT r.committed_cursor FROM connection_runs r
         WHERE r.connector_id = checkpoints.connector_id
           AND r.source_key = checkpoints.source_key
           AND r.mode = 'sync' AND r.status = 'ok'
         ORDER BY r.finished_at DESC, r.run_id DESC
         LIMIT 1
      );
  `);
}

export const DEFAULT_CONNECTION_RUNS_KEEP = 200;

/**
 * Bound `connection_runs` growth per `(connector_id, source_key)` while always
 * preserving the newest `keepPerSource` runs, the latest cursor-bearing run,
 * and the latest successful sync and backfill receipts (keeping first-sync
 * bootstrap detection and mode-cursor history intact).
 */
export function pruneConnectionRuns(
  db: Database,
  keepPerSource: number = DEFAULT_CONNECTION_RUNS_KEEP,
): { deleted: number } {
  if (!Number.isSafeInteger(keepPerSource) || keepPerSource < 0) {
    throw new RangeError("keepPerSource must be a non-negative integer");
  }
  if (!tableExists(db, "connection_runs")) {
    return { deleted: 0 };
  }
  return runImmediate(db, () => {
    const sources = db
      .query<{ connector_id: string; source_key: string }, [number]>(
        `SELECT connector_id, source_key
           FROM connection_runs
          GROUP BY connector_id, source_key
         HAVING count(*) > ?`,
      )
      .all(keepPerSource);
    if (sources.length === 0) return { deleted: 0 };

    const recentStmt = db.query<{ run_id: string }, [string, string, number]>(
      `SELECT run_id FROM connection_runs
        WHERE connector_id = ? AND source_key = ?
        ORDER BY finished_at DESC, run_id DESC
        LIMIT ?`,
    );
    const cursorStmt = db.query<{ run_id: string }, [string, string]>(
      `SELECT run_id FROM connection_runs
        WHERE connector_id = ? AND source_key = ?
          AND committed_cursor IS NOT NULL
        ORDER BY finished_at DESC, run_id DESC
        LIMIT 1`,
    );
    const modeOkStmt = db.query<{ run_id: string }, [string, string, string]>(
      `SELECT run_id FROM connection_runs
        WHERE connector_id = ? AND source_key = ?
          AND mode = ? AND status = 'ok'
        ORDER BY finished_at DESC, run_id DESC
        LIMIT 1`,
    );
    const deleteAllStmt = db.query<never, [string, string]>(
      `DELETE FROM connection_runs
        WHERE connector_id = ? AND source_key = ?`,
    );
    const deleteExceptStmt = db.query<never, [string, string, string]>(
      `DELETE FROM connection_runs
        WHERE connector_id = ? AND source_key = ?
          AND run_id NOT IN (SELECT value FROM json_each(?))`,
    );

    let deleted = 0;
    for (const { connector_id, source_key } of sources) {
      const keep = new Set<string>();
      if (keepPerSource > 0) {
        for (const row of recentStmt.all(connector_id, source_key, keepPerSource)) {
          keep.add(row.run_id);
        }
      }
      const latestCursor = cursorStmt.get(connector_id, source_key);
      if (latestCursor !== null) keep.add(latestCursor.run_id);
      const latestSyncOk = modeOkStmt.get(connector_id, source_key, "sync");
      if (latestSyncOk !== null) keep.add(latestSyncOk.run_id);
      const latestBackfillOk = modeOkStmt.get(connector_id, source_key, "backfill");
      if (latestBackfillOk !== null) keep.add(latestBackfillOk.run_id);

      const res =
        keep.size === 0
          ? deleteAllStmt.run(connector_id, source_key)
          : deleteExceptStmt.run(connector_id, source_key, JSON.stringify([...keep]));
      deleted += res.changes;
    }
    return { deleted };
  });
}
