import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { initAgents } from "../../src/agents/schema";
import { initGraph } from "../../src/graph/schema";
import {
  DEFAULT_CONNECTION_RUNS_KEEP,
  LedgerError,
  hasSuccessfulSyncRun,
  listConnectionRuns,
  pruneConnectionRuns,
  registerConnection,
} from "../../src/ledger/connections";
import * as connectionStateFiles from "../../src/ledger/connection-state-files";
import { readRegularStateFile } from "../../src/ledger/connection-state-files";
import {
  LEDGER_SCHEMA_VERSION,
  inspectOpenLedgerHealth,
  openLedger,
  openLedgerForServing,
} from "../../src/ledger/db";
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
        expect(db.query<{ cache_size: number }, []>("PRAGMA cache_size").get()?.cache_size).toBe(-16_384);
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
          expect(serving.query<{ cache_size: number }, []>("PRAGMA cache_size").get()?.cache_size).toBe(-8_192);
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

  test("cached :memory: ledger bootstrap preserves complete isolation, health, PRAGMAs, and advancing partition timestamp", async () => {
    const readReservedAt = (db: Database): string => {
      const value = db
        .query<{ reserved_at: string }, []>(
          "SELECT reserved_at FROM world_view_partitions WHERE partition_id = 0 AND principal_id = 'owner'",
        )
        .get()?.reserved_at;
      expect(typeof value).toBe("string");
      expect(Number.isFinite(Date.parse(value ?? ""))).toBe(true);
      return value!;
    };

    const a = openLedger(":memory:");
    let b: Database | undefined;
    let c: Database | undefined;
    try {
      const reservedA = readReservedAt(a);
      await Bun.sleep(5);
      b = openLedger(":memory:");
      const reservedB = readReservedAt(b);

      expect(Date.parse(reservedB)).toBeGreaterThan(Date.parse(reservedA));
      expect(reservedB).not.toBe(reservedA);

      expect(inspectOpenLedgerHealth(a, { full: true }).ok).toBe(true);
      expect(inspectOpenLedgerHealth(b, { full: true }).ok).toBe(true);
      expect(a.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
      expect(b.query<{ cache_size: number }, []>("PRAGMA cache_size").get()?.cache_size).toBe(-16_384);

      // Mutations and DDL in handle `a` must never leak into handle `b` or future handles.
      a.exec("DROP TABLE schedules");
      const source = ulid();
      registerConnection(a, "kizuki.test", source);
      expect(b.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM schedules").get()?.n).toBeGreaterThan(0);
      expect(b.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM connections").get()?.n).toBe(0);

      // Open a third handle `c` AFTER mutating `a` to prove zero future-handle leakage.
      await Bun.sleep(5);
      c = openLedger(":memory:");
      const reservedC = readReservedAt(c);
      expect(Date.parse(reservedC)).toBeGreaterThan(Date.parse(reservedB));
      expect(reservedC).not.toBe(reservedB);
      expect(inspectOpenLedgerHealth(c, { full: true }).ok).toBe(true);
      expect(c.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
      expect(c.query<{ cache_size: number }, []>("PRAGMA cache_size").get()?.cache_size).toBe(-16_384);
      expect(c.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM schedules").get()?.n).toBeGreaterThan(0);
      expect(c.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM connections").get()?.n).toBe(0);
    } finally {
      c?.close();
      b?.close();
      a.close();
    }
  });

  test("readRegularStateFile enforces bounded size, containment, FIFO/symlink refusal, and path redaction", () => {
    expect("assertContainedPath" in connectionStateFiles).toBe(false);
    expect("assertRegularStateFile" in connectionStateFiles).toBe(false);

    const expectLedgerError = (fn: () => unknown): LedgerError => {
      try {
        fn();
      } catch (error) {
        expect(error).toBeInstanceOf(LedgerError);
        return error as LedgerError;
      }
      throw new Error("expected LedgerError to be thrown");
    };

    const dir = tempDir("kizuki-state-read-");
    const outside = tempDir("kizuki-state-outside-");
    try {
      const okFile = join(dir.path, "ok.state");
      writeFileSync(okFile, "payload", { mode: 0o600 });
      expect(new TextDecoder().decode(readRegularStateFile(okFile, dir.path, 64, "too big"))).toBe("payload");
      expect(expectLedgerError(() => readRegularStateFile(okFile, dir.path, 4, "too big")).message).toBe("too big");

      // Symlink leaf refusal.
      const linkFile = join(dir.path, "link.state");
      symlinkSync(okFile, linkFile);
      expect(expectLedgerError(() => readRegularStateFile(linkFile, dir.path, 64, "too big")).message).toBe(
        "connection state is not a regular file",
      );

      // Directory refusal inside store, and valid internal parent traversal.
      const subDir = join(dir.path, "subdir");
      mkdirSync(subDir, { mode: 0o700 });
      expect(expectLedgerError(() => readRegularStateFile(subDir, dir.path, 64, "too big")).message).toBe(
        "connection state is not a regular file",
      );
      expect(
        new TextDecoder().decode(
          readRegularStateFile(`${dir.path}/subdir/../ok.state`, dir.path, 64, "too big"),
        ),
      ).toBe("payload");

      // Escaped direct path, raw "..", symlink + "..", outside directory, and dangling/inaccessible escaping parents.
      const outsideFile = join(outside.path, "secret.state");
      writeFileSync(outsideFile, "outside-secret", { mode: 0o600 });
      const outsideSubDir = join(outside.path, "subdir");
      mkdirSync(outsideSubDir, { mode: 0o700 });

      const directEscapeErr = expectLedgerError(() =>
        readRegularStateFile(outsideFile, dir.path, 64, "too big"),
      );
      expect(directEscapeErr.message).toBe("connection state ref escapes the store");
      expect(directEscapeErr.message).not.toContain(outside.path);

      // Outside directory must fail containment before leaf lstat (never "is not a regular file").
      const outsideDirErr = expectLedgerError(() =>
        readRegularStateFile(outsideSubDir, dir.path, 64, "too big"),
      );
      expect(outsideDirErr.message).toBe("connection state ref escapes the store");
      expect(outsideDirErr.message).not.toContain(outside.path);

      const dotDotEscapeErr = expectLedgerError(() =>
        readRegularStateFile(join(dir.path, "..", basename(outside.path), "secret.state"), dir.path, 64, "too big"),
      );
      expect(dotDotEscapeErr.message).toBe("connection state ref escapes the store");

      // Raw (non-path.join) ".." escape.
      const rawDotDotEscapeErr = expectLedgerError(() =>
        readRegularStateFile(`${dir.path}/../${basename(outside.path)}/secret.state`, dir.path, 64, "too big"),
      );
      expect(rawDotDotEscapeErr.message).toBe("connection state ref escapes the store");
      expect(rawDotDotEscapeErr.message).not.toContain(outside.path);

      // Raw (non-path.join) symlink + ".." escape where link -> outside/sub.
      const outsideSub = join(outside.path, "sub");
      mkdirSync(outsideSub, { mode: 0o700 });
      symlinkSync(outsideSub, join(dir.path, "link"));
      const rawSymlinkDotDotErr = expectLedgerError(() =>
        readRegularStateFile(`${dir.path}/link/../secret.state`, dir.path, 64, "too big"),
      );
      expect(rawSymlinkDotDotErr.message).toBe("connection state ref escapes the store");
      expect(rawSymlinkDotDotErr.message).not.toContain(outside.path);

      const rawSymlinkTrailingDotDotErr = expectLedgerError(() =>
        readRegularStateFile(`${dir.path}/link/..`, dir.path, 64, "too big"),
      );
      expect(rawSymlinkTrailingDotDotErr.message).toBe("connection state ref escapes the store");

      // Relative symlink + ".." escape.
      symlinkSync(`../${basename(outside.path)}/sub`, join(dir.path, "rel-link"));
      const relSymlinkDotDotErr = expectLedgerError(() =>
        readRegularStateFile(`${dir.path}/rel-link/../secret.state`, dir.path, 64, "too big"),
      );
      expect(relSymlinkDotDotErr.message).toBe("connection state ref escapes the store");

      const symlinkedParent = join(dir.path, "escaped-parent");
      symlinkSync(outside.path, symlinkedParent);
      const parentEscapeErr = expectLedgerError(() =>
        readRegularStateFile(join(symlinkedParent, "secret.state"), dir.path, 64, "too big"),
      );
      expect(parentEscapeErr.message).toBe("connection state ref escapes the store");
      expect(parentEscapeErr.message).not.toContain(outside.path);

      const missingUnderEscapedParentErr = expectLedgerError(() =>
        readRegularStateFile(join(symlinkedParent, "absent.state"), dir.path, 64, "too big"),
      );
      expect(missingUnderEscapedParentErr.message).toBe("connection state ref escapes the store");

      // Dangling escaping symlinked parent must be rejected as escaping the store.
      const danglingEscapingParent = join(dir.path, "dangling-escaping-parent");
      symlinkSync(join(outside.path, "nonexistent-sub"), danglingEscapingParent);
      const danglingEscapingErr = expectLedgerError(() =>
        readRegularStateFile(`${danglingEscapingParent}/secret.state`, dir.path, 64, "too big"),
      );
      expect(danglingEscapingErr.message).toBe("connection state ref escapes the store");
      expect(danglingEscapingErr.message).not.toContain(outside.path);

      const danglingEscapingDotDotErr = expectLedgerError(() =>
        readRegularStateFile(`${danglingEscapingParent}/../secret.state`, dir.path, 64, "too big"),
      );
      expect(danglingEscapingDotDotErr.message).toBe("connection state ref escapes the store");

      // Symlink hop-cap refusal: internal loop vs escaping loop.
      const internalLoop = join(dir.path, "loop-self");
      symlinkSync("loop-self", internalLoop);
      expect(
        expectLedgerError(() => readRegularStateFile(`${internalLoop}/ok.state`, dir.path, 64, "too big")).message,
      ).toBe("connection state is not a regular file");

      const outsideLoop = join(outside.path, "loop-out");
      symlinkSync("loop-out", outsideLoop);
      const escapingLoop = join(dir.path, "loop-escape");
      symlinkSync(outsideLoop, escapingLoop);
      expect(
        expectLedgerError(() => readRegularStateFile(`${escapingLoop}/secret.state`, dir.path, 64, "too big")).message,
      ).toBe("connection state ref escapes the store");

      // Missing file throws LedgerError without leaking path.
      const missingFile = join(dir.path, "missing.state");
      const missingErr = expectLedgerError(() =>
        readRegularStateFile(missingFile, dir.path, 64, "too big"),
      );
      expect(missingErr.message).toBe("connection state is missing");
      expect(missingErr.message).not.toContain(dir.path);
      expect(missingErr.message).not.toContain("missing.state");

      // FIFO refusal must fail non-blockingly and immediately.
      if (process.platform !== "win32") {
        const fifoPath = join(dir.path, "pipe.state");
        const mkfifo = spawnSync("mkfifo", [fifoPath]);
        expect(mkfifo.status).toBe(0);
        const started = performance.now();
        const fifoErr = expectLedgerError(() =>
          readRegularStateFile(fifoPath, dir.path, 64, "too big"),
        );
        expect(performance.now() - started).toBeLessThan(1000);
        expect(fifoErr.message).toBe("connection state is not a regular file");
        expect(fifoErr.message).not.toContain(dir.path);
      }

      // Unreadable 0o000 file and inaccessible escaping symlinked parent.
      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        const unreadableFile = join(dir.path, "unreadable.state");
        writeFileSync(unreadableFile, "secret-bytes", { mode: 0o600 });
        chmodSync(unreadableFile, 0o000);
        try {
          const unreadableErr = expectLedgerError(() =>
            readRegularStateFile(unreadableFile, dir.path, 64, "too big"),
          );
          expect(unreadableErr.message).toBe("connection state is unreadable");
          expect(unreadableErr.message).not.toContain(dir.path);
          expect(unreadableErr.message).not.toContain(unreadableFile);
          expect(unreadableErr.message).not.toContain("unreadable.state");
        } finally {
          chmodSync(unreadableFile, 0o600);
        }

        const outsideLocked = join(outside.path, "locked");
        const outsideLockedSub = join(outsideLocked, "sub");
        mkdirSync(outsideLockedSub, { recursive: true, mode: 0o700 });
        writeFileSync(join(outsideLockedSub, "secret.state"), "locked-secret", { mode: 0o600 });
        const inaccessibleEscapingParent = join(dir.path, "inaccessible-escaping-parent");
        symlinkSync(outsideLockedSub, inaccessibleEscapingParent);
        const inaccessibleEscapingDir = join(dir.path, "inaccessible-escaping-dir");
        symlinkSync(outsideLocked, inaccessibleEscapingDir);
        chmodSync(outsideLocked, 0o000);
        try {
          const inaccessibleSubErr = expectLedgerError(() =>
            readRegularStateFile(`${inaccessibleEscapingParent}/secret.state`, dir.path, 64, "too big"),
          );
          expect(inaccessibleSubErr.message).toBe("connection state ref escapes the store");
          expect(inaccessibleSubErr.message).not.toContain(outside.path);

          const inaccessibleDirErr = expectLedgerError(() =>
            readRegularStateFile(`${inaccessibleEscapingDir}/secret.state`, dir.path, 64, "too big"),
          );
          expect(inaccessibleDirErr.message).toBe("connection state ref escapes the store");
          expect(inaccessibleDirErr.message).not.toContain(outside.path);
        } finally {
          chmodSync(outsideLocked, 0o700);
        }

        // Ancestor ping-pong escaping loop, outside bounce-back, and raw .. re-entry must all classify as escapes.
        const ancestorPong = join(dirname(dir.path), `pong-${basename(dir.path)}`);
        const pingLink = join(dir.path, "ping");
        symlinkSync(ancestorPong, pingLink);
        symlinkSync(pingLink, ancestorPong);
        try {
          expect(
            expectLedgerError(() =>
              readRegularStateFile(`${pingLink}/secret.state`, dir.path, 64, "too big"),
            ).message,
          ).toBe("connection state ref escapes the store");
        } finally {
          try { rmSync(ancestorPong, { force: true }); } catch {}
        }

        const outDangling = join(outside.path, "dangling-to-store");
        symlinkSync(join(dir.path, "no-such-dir"), outDangling);
        const escDangling = join(dir.path, "esc-dangling");
        symlinkSync(outDangling, escDangling);
        expect(
          expectLedgerError(() =>
            readRegularStateFile(`${escDangling}/ok.state`, dir.path, 64, "too big"),
          ).message,
        ).toBe("connection state ref escapes the store");

        const outToFile = join(outside.path, "to-store-file");
        symlinkSync(okFile, outToFile);
        const escToFile = join(dir.path, "esc-to-file");
        symlinkSync(outToFile, escToFile);
        expect(
          expectLedgerError(() =>
            readRegularStateFile(`${escToFile}/foo.state`, dir.path, 64, "too big"),
          ).message,
        ).toBe("connection state ref escapes the store");

        const outBack = join(outside.path, "back-to-store");
        symlinkSync(dir.path, outBack);
        const escBounce = join(dir.path, "esc-bounce");
        symlinkSync(outBack, escBounce);
        expect(
          expectLedgerError(() =>
            readRegularStateFile(`${escBounce}/ok.state`, dir.path, 64, "too big"),
          ).message,
        ).toBe("connection state ref escapes the store");

        expect(
          expectLedgerError(() =>
            readRegularStateFile(
              `${dir.path}/../${basename(outside.path)}/../${basename(dir.path)}/ok.state`,
              dir.path,
              64,
              "too big",
            ),
          ).message,
        ).toBe("connection state ref escapes the store");
      }
    } finally {
      dir.dispose();
      outside.dispose();
    }
  });
});
