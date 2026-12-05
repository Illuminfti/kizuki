import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initAgents } from "../../src/agents/schema";
import { initGraph } from "../../src/graph/schema";
import {
  DEFAULT_CONNECTION_RUNS_KEEP,
  hasSuccessfulSyncRun,
  listConnectionRuns,
  pruneConnectionRuns,
  registerConnection,
} from "../../src/ledger/connections";
import { LEDGER_SCHEMA_VERSION, openLedger, openLedgerForServing } from "../../src/ledger/db";
import {
  LEDGER_SCHEMA_VERSION as SERVE_OPEN_SCHEMA_VERSION,
  openLedgerForServing as directOpenLedgerForServing,
} from "../../src/ledger/serve-open";
import {
  LEDGER_SCHEMA_VERSION as INTERNAL_SCHEMA_VERSION,
  openLedgerForServing as internalOpenLedgerForServing,
} from "../../src/internal";
import { tableColumns, tableExists } from "../../src/ledger/schema";
import { initSearch } from "../../src/search/schema";
import { ulid } from "../../src/util/ulid";
import { removeWorldSchema } from "../helpers/world-schema";

function tempDir(prefix: string): { path: string; dispose: () => void } {
  const path = mkdtempSync(join(tmpdir(), prefix));
  return { path, dispose: () => rmSync(path, { recursive: true, force: true }) };
}

describe("ledger storage PRAGMAs, composite indexes, and schema cache", () => {
  test("openLedger configures safe cache/temp_store/WAL NORMAL PRAGMAs and installs composite indexes", () => {
    const dir = tempDir("kizuki-storage-pragmas-");
    const dbPath = join(dir.path, "kizuki.db");
    try {
      const db = openLedger(dbPath);
      try {
        expect(db.query<{ cache_size: number }, []>("PRAGMA cache_size").get()?.cache_size).toBe(-65_536);
        expect(db.query<{ temp_store: number }, []>("PRAGMA temp_store").get()?.temp_store).toBe(2);
        expect(db.query<{ synchronous: number }, []>("PRAGMA synchronous").get()?.synchronous).toBe(1);
        expect(db.query<{ version: number }, []>("SELECT version FROM schema_version").get()?.version).toBe(
          LEDGER_SCHEMA_VERSION,
        );

        const indexes = new Set(
          db
            .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index'")
            .all()
            .map((r) => r.name),
        );
        expect(indexes.has("events_occurred_instant_idx")).toBe(true);
        expect(indexes.has("events_deleted_idx")).toBe(true);
        expect(indexes.has("claims_world_pending_idx")).toBe(true);

        // Verify pending world canon claim loop uses claims_world_pending_idx without full-table scan.
        const eqp = db.prepare<{ detail: string }, []>(
          `EXPLAIN QUERY PLAN
           SELECT claim_id FROM claims
            WHERE is_world_typed = 1 AND status = 'live' AND receipt_id IS NULL AND claim_id > ''
            ORDER BY claim_id LIMIT 32`,
        );
        const plan = (() => {
          try {
            return eqp.all().map((r) => r.detail).join(" ");
          } finally {
            eqp.finalize();
          }
        })();
        expect(plan).toContain("claims_world_pending_idx");
        expect(plan).not.toContain("USE TEMP B-TREE FOR ORDER BY");

        initSearch(db);
        initGraph(db);
        initAgents(db);
      } finally {
        db.close();
      }

      // Serving open sets serving PRAGMAs without acquiring a write lock.
      const holder = new Database(dbPath);
      holder.exec("BEGIN IMMEDIATE");
      try {
        const serving = openLedgerForServing(dbPath, { busyTimeoutMs: 0 });
        try {
          expect(serving.query<{ cache_size: number }, []>("PRAGMA cache_size").get()?.cache_size).toBe(-32_768);
          expect(serving.query<{ temp_store: number }, []>("PRAGMA temp_store").get()?.temp_store).toBe(2);
          expect(serving.query<{ synchronous: number }, []>("PRAGMA synchronous").get()?.synchronous).toBe(1);
        } finally {
          serving.close();
        }
      } finally {
        holder.exec("ROLLBACK");
        holder.close();
      }
    } finally {
      dir.dispose();
    }
  });

  test("tableExists and tableColumns handle rolled-back DDL ABA transitions and cross-connection DDL", () => {
    const dir = tempDir("kizuki-schema-cache-");
    const dbPath = join(dir.path, "schema.db");
    const reader = new Database(dbPath);
    const writer = new Database(dbPath);
    try {
      writer.exec("CREATE TABLE base (id TEXT)");
      expect(tableExists(reader, "base")).toBe(true);
      expect(tableColumns(reader, "base")).toEqual(["id"]);

      // Cross-connection ALTER TABLE invalidates column cache immediately.
      writer.exec("ALTER TABLE base ADD COLUMN extra INTEGER");
      expect(tableColumns(reader, "base")).toEqual(["id", "extra"]);

      // Transaction rollback ABA test: sv 0 -> 1 (table a) -> rollback -> sv 1 (table b).
      const mem = new Database(":memory:");
      try {
        mem.exec("CREATE TABLE kept (x INTEGER)");
        expect(tableExists(mem, "alpha")).toBe(false);
        expect(tableExists(mem, "beta")).toBe(false);

        mem.exec("BEGIN");
        mem.exec("CREATE TABLE alpha (x INTEGER)");
        expect(tableExists(mem, "alpha")).toBe(true);
        expect(tableColumns(mem, "alpha")).toEqual(["x"]);
        mem.exec("ROLLBACK");

        mem.exec("BEGIN");
        mem.exec("CREATE TABLE beta (y TEXT)");
        expect(tableExists(mem, "alpha")).toBe(false);
        expect(tableExists(mem, "beta")).toBe(true);
        expect(tableColumns(mem, "beta")).toEqual(["y"]);
        mem.exec("ROLLBACK");

        expect(tableExists(mem, "alpha")).toBe(false);
        expect(tableExists(mem, "beta")).toBe(false);
        expect(tableExists(mem, "kept")).toBe(true);
      } finally {
        mem.close();
      }
    } finally {
      reader.close();
      writer.close();
      dir.dispose();
    }
  });
});

describe("pruneConnectionRuns", () => {
  function insertRun(
    db: Database,
    connectorId: string,
    sourceKey: string,
    opts: {
      runId: string;
      mode: "backfill" | "sync";
      finishedAt: string;
      committedCursor: string | null;
      status: "ok" | "failed" | "unavailable" | "refused";
    },
  ): void {
    db.query(
      `INSERT INTO connection_runs (
         run_id, connector_id, source_key, mode, started_at, finished_at,
         previous_cursor, attempted_cursor, committed_cursor,
         stored, duplicates, errors, status
       ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, 0, '[]', ?)`,
    ).run(
      opts.runId,
      connectorId,
      sourceKey,
      opts.mode,
      opts.finishedAt,
      opts.finishedAt,
      opts.committedCursor,
      opts.committedCursor,
      opts.status,
    );
  }

  test("keeps last N runs per source plus latest cursor-bearing, sync-ok, and backfill-ok runs", () => {
    const db = openLedger(":memory:");
    try {
      const sourceA = ulid();
      const sourceB = ulid();
      registerConnection(db, "mail", sourceA);
      registerConnection(db, "notes", sourceB);

      // Source A:
      // - run 0: old backfill ok with cursor "bf-1"
      // - run 1: old sync ok with cursor "sync-cursor-latest" (latest cursor-bearing + latest sync ok!)
      // - runs 2..14: 13 failed sync runs with null committed_cursor
      insertRun(db, "mail", sourceA, {
        runId: "01RUN000000000000000000000",
        mode: "backfill",
        finishedAt: "2026-01-01T00:00:00.000Z",
        committedCursor: "bf-1",
        status: "ok",
      });
      insertRun(db, "mail", sourceA, {
        runId: "01RUN000000000000000000001",
        mode: "sync",
        finishedAt: "2026-01-01T00:01:00.000Z",
        committedCursor: "sync-cursor-latest",
        status: "ok",
      });
      for (let i = 2; i < 15; i += 1) {
        insertRun(db, "mail", sourceA, {
          runId: `01RUN${String(i).padStart(21, "0")}`,
          mode: "sync",
          finishedAt: `2026-01-01T00:${String(i).padStart(2, "0")}:00.000Z`,
          committedCursor: null,
          status: "failed",
        });
      }

      // Source B has only 3 runs (below keepPerSource=5), so none should be deleted.
      for (let i = 0; i < 3; i += 1) {
        insertRun(db, "notes", sourceB, {
          runId: `01NRN${String(i).padStart(21, "0")}`,
          mode: "sync",
          finishedAt: `2026-01-02T00:0${i}:00.000Z`,
          committedCursor: `c-${i}`,
          status: "ok",
        });
      }

      const pruned = pruneConnectionRuns(db, 5);
      // Source A had 15 rows: kept 5 newest (10..14) + backfill ok (0) + sync ok & cursor (1) = 7 kept, 8 deleted.
      expect(pruned).toEqual({ deleted: 8 });

      const remainingA = listConnectionRuns(db, "mail", sourceA);
      expect(remainingA.map((r) => r.run_id)).toEqual([
        "01RUN000000000000000000000",
        "01RUN000000000000000000001",
        "01RUN000000000000000000010",
        "01RUN000000000000000000011",
        "01RUN000000000000000000012",
        "01RUN000000000000000000013",
        "01RUN000000000000000000014",
      ]);
      expect(hasSuccessfulSyncRun(db, "mail", sourceA)).toBe(true);
      expect(listConnectionRuns(db, "notes", sourceB)).toHaveLength(3);

      // Idempotent second call deletes 0.
      expect(pruneConnectionRuns(db, 5)).toEqual({ deleted: 0 });
      expect(DEFAULT_CONNECTION_RUNS_KEEP).toBe(200);
    } finally {
      db.close();
    }
  });

  test("validates keepPerSource and tolerates keepPerSource = 0 or missing table", () => {
    const bare = new Database(":memory:");
    try {
      expect(pruneConnectionRuns(bare, 10)).toEqual({ deleted: 0 });
      expect(() => pruneConnectionRuns(bare, -1)).toThrow(RangeError);
      expect(() => pruneConnectionRuns(bare, 1.5)).toThrow(RangeError);
    } finally {
      bare.close();
    }

    const db = openLedger(":memory:");
    try {
      const source = ulid();
      registerConnection(db, "mail", source);
      insertRun(db, "mail", source, {
        runId: "01ZERO00000000000000000001",
        mode: "sync",
        finishedAt: "2026-01-01T00:00:00.000Z",
        committedCursor: "keep-me",
        status: "ok",
      });
      insertRun(db, "mail", source, {
        runId: "01ZERO00000000000000000002",
        mode: "sync",
        finishedAt: "2026-01-01T00:01:00.000Z",
        committedCursor: null,
        status: "failed",
      });
      expect(pruneConnectionRuns(db, 0)).toEqual({ deleted: 1 });
      expect(listConnectionRuns(db, "mail", source).map((r) => r.run_id)).toEqual([
        "01ZERO00000000000000000001",
      ]);
      expect(hasSuccessfulSyncRun(db, "mail", source)).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe("serve-open split and claims_world_pending_idx drop compatibility", () => {
  test("serve-open exports match db/internal, migrate an uninitialized ledger on fallback, and do not block dropping is_world_typed", () => {
    expect(SERVE_OPEN_SCHEMA_VERSION).toBe(LEDGER_SCHEMA_VERSION);
    expect(INTERNAL_SCHEMA_VERSION).toBe(LEDGER_SCHEMA_VERSION);
    expect(directOpenLedgerForServing).toBe(openLedgerForServing);
    expect(internalOpenLedgerForServing).toBe(openLedgerForServing);

    const dir = tempDir("kizuki-serve-open-fallback-");
    const dbPath = join(dir.path, "fresh.db");
    try {
      // Uninitialized path triggers the lazy migration fallback cleanly.
      const db = directOpenLedgerForServing(dbPath);
      try {
        expect(db.query<{ version: number }, []>("SELECT version FROM schema_version").get()?.version).toBe(
          LEDGER_SCHEMA_VERSION,
        );
        expect(db.query<{ synchronous: number }, []>("PRAGMA synchronous").get()?.synchronous).toBe(1);
        expect(db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
      } finally {
        db.close();
      }

      // Partial claims_world_pending_idx does not reference is_world_typed, so removeWorldSchema drops it cleanly.
      const mem = openLedger(":memory:");
      try {
        expect(() => removeWorldSchema(mem)).not.toThrow();
        expect(tableColumns(mem, "claims").includes("is_world_typed")).toBe(false);
      } finally {
        mem.close();
      }
    } finally {
      dir.dispose();
    }
  });
});
