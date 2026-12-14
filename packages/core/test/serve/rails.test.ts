import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLedger } from "../../src/ledger/db";
import { doctorVault } from "../../src/vault/doctor";
import { parseFrontmatter } from "../../src/vault/frontmatter";
import { initVault } from "../../src/vault/init";
import { validatePage } from "../../src/vault/schema";
import { dueRails, runRail, runServeOnce } from "../../src/serve/rails";
import { listSchedules } from "../../src/serve/schema";
import { listRunReceipts } from "../../src/serve/receipts";

const dirs: string[] = [];

afterEach(() => {
  for (const directory of dirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("rails", () => {
  test("fresh schedules are due and --once writes a receipt for every rail", async () => {
    const directory = mkdtempSync(join(tmpdir(), "kizuki-rails-"));
    dirs.push(directory);
    const vault = join(directory, "vault");
    initVault(vault);
    const db = openLedger(join(vault, ".kizuki", "kizuki.db"));
    expect(listSchedules(db).map((row) => row.rail)).toEqual([
      "backup",
      "brief",
      "doctor-sweep",
      "embed-backfill",
      "journal-prune",
      "purge-sweep",
      "retrieval-sweep",
      "sync",
      "verify-world",
    ]);
    expect(dueRails(db, "2026-09-03T00:00:00Z").length).toBeGreaterThan(0);
    const receipts = await runServeOnce(db, vault, {
      now: () => "2026-09-03T00:00:00Z",
    });
    expect(receipts.map((item) => item.rail).sort()).toEqual([
      "backup",
      "brief",
      "doctor-sweep",
      "embed-backfill",
      "journal-prune",
      "purge-sweep",
      "retrieval-sweep",
      "sync",
      "verify-world",
    ]);
    expect(listRunReceipts(db)).toHaveLength(9);
    expect(existsSync(join(vault, "dashboards", "brief-2026-09-03.md"))).toBe(true);
    const brief = readFileSync(join(vault, "dashboards", "brief-2026-09-03.md"), "utf8");
    expect(brief.startsWith("---\n")).toBe(true);
    const parsed = parseFrontmatter(brief);
    expect(validatePage(parsed.data)).toEqual([]);
    // The rollup is a deterministic notification, not evidence-backed canon:
    // it names no events, and it stays live and queryable rather than archived.
    expect(parsed.data["sources"]).toEqual([]);
    expect(parsed.data["status"]).toBe("active");
    const vaultDoctor = doctorVault(vault, db);
    const briefPage = vaultDoctor.pages.find(
      (page) => page.page === "dashboards/brief-2026-09-03.md",
    );
    expect(briefPage?.errors ?? ["missing brief page"]).toEqual([]);
    expect(vaultDoctor.counts.invalid).toBe(0);
    expect(brief).toContain("There is no review queue");
    expect(brief).toContain("kizuki tell");
    expect(brief).not.toContain("kizuki review");
    db.close();
  });

  test("the sync rail records the hook and never opens a canon page itself", async () => {
    const directory = mkdtempSync(join(tmpdir(), "kizuki-rails-"));
    dirs.push(directory);
    const vault = join(directory, "vault");
    initVault(vault);
    const db = openLedger(join(vault, ".kizuki", "kizuki.db"));
    const receipt = await runRail(db, vault, "sync", {
      hooks: {
        sync: async () => ({
          events_synced: 2,
          events_stored: 1,
          events_duplicate: 1,
          events_self_skipped: 0,
          errors: [],
        }),
      },
    });
    expect(receipt.events_stored).toBe(1);
    expect(receipt.canon_writes).toBe(0);
    db.close();
  });

  test("a retrieval sweep behind the index records progress instead of an empty pass", async () => {
    const directory = mkdtempSync(join(tmpdir(), "kizuki-rails-"));
    dirs.push(directory);
    const vault = join(directory, "vault");
    initVault(vault);
    const db = openLedger(join(vault, ".kizuki", "kizuki.db"));
    const behind = await runRail(db, vault, "retrieval-sweep", {
      hooks: {
        claims: { db },
        refresh: async () => ({ indexed: 500, remaining: 1_200, degraded: [] }),
      },
    });
    expect(behind.status).toBe("degraded");
    expect(behind.retrieval.upserts).toBe(500);
    expect(behind.retrieval.pending_ops).toBe(1_200);
    expect(behind.retrieval.degraded).toEqual(["derived-index-behind"]);

    const current = await runRail(db, vault, "retrieval-sweep", {
      hooks: {
        claims: { db },
        refresh: async () => ({ indexed: 0, remaining: 0, degraded: [] }),
      },
    });
    expect(current.status).toBe("ok");
    expect(current.retrieval.pending_ops).toBe(0);
    expect(current.retrieval.degraded).toEqual([]);
    db.close();
  });

  test("a sweep without a claims port still catches the derived index up", async () => {
    const directory = mkdtempSync(join(tmpdir(), "kizuki-rails-"));
    dirs.push(directory);
    const vault = join(directory, "vault");
    initVault(vault);
    const db = openLedger(join(vault, ".kizuki", "kizuki.db"));
    const receipt = await runRail(db, vault, "retrieval-sweep", {
      hooks: { refresh: async () => ({ indexed: 12, remaining: 0, degraded: [] }) },
    });
    expect(receipt.status).toBe("ok");
    expect(receipt.retrieval.upserts).toBe(12);
    expect(receipt.retrieval.pending_ops).toBe(0);
    db.close();
  });

  test("a refresh that throws is recorded as outstanding work, not an empty pass", async () => {
    const directory = mkdtempSync(join(tmpdir(), "kizuki-rails-"));
    dirs.push(directory);
    const vault = join(directory, "vault");
    initVault(vault);
    const db = openLedger(join(vault, ".kizuki", "kizuki.db"));
    const receipt = await runRail(db, vault, "retrieval-sweep", {
      hooks: {
        claims: { db },
        refresh: async () => { throw new Error("synthetic derived failure"); },
      },
    });
    expect(receipt.status).toBe("degraded");
    expect(receipt.retrieval.pending_ops).toBe(1);
    expect(receipt.retrieval.degraded).toContain("derived-index-behind");
    db.close();
  });

  test("journal-prune delegates connection_runs pruning to ledger/connections when available", async () => {
    const connections = await import("../../src/ledger/connections");
    const directory = mkdtempSync(join(tmpdir(), "kizuki-rails-prune-"));
    dirs.push(directory);
    const vault = join(directory, "vault");
    initVault(vault);
    const db = openLedger(join(vault, ".kizuki", "kizuki.db"));
    connections.registerConnection(db, "imap", "01ARZ3NDEKTSV4RRFFQ69G5FAV", { implementation_version: "1.0.0" });

    const insertRun = db.query(`
      INSERT INTO connection_runs (
        run_id, connector_id, source_key, mode, started_at, finished_at,
        previous_cursor, attempted_cursor, committed_cursor, stored, duplicates, errors, status
      ) VALUES (?, 'imap', '01ARZ3NDEKTSV4RRFFQ69G5FAV', ?, ?, ?, NULL, NULL, ?, 0, 0, '[]', ?)
    `);
    db.transaction(() => {
      insertRun.run("run-0000", "sync", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:01.000Z", null, "ok");
      insertRun.run("run-0001", "backfill", "2026-01-01T00:01:00.000Z", "2026-01-01T00:01:01.000Z", "cursor-v1", "ok");
      for (let i = 2; i < 252; i++) {
        const ts = new Date(Date.parse("2026-01-02T00:00:00.000Z") + i * 1_000).toISOString();
        insertRun.run(`run-${String(i).padStart(4, "0")}`, "sync", ts, ts, null, "error");
      }
    })();

    expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM connection_runs").get()!.n).toBe(252);
    const receipt = await runRail(db, vault, "journal-prune", { now: () => "2026-09-03T00:00:00Z" });
    expect(receipt.status).toBe("ok");

    if (typeof (connections as { pruneConnectionRuns?: unknown }).pruneConnectionRuns === "function") {
      const remaining = db
        .query<{ run_id: string }, []>("SELECT run_id FROM connection_runs ORDER BY run_id")
        .all()
        .map((row) => row.run_id);
      expect(remaining.length).toBeLessThanOrEqual(202);
      expect(remaining).toContain("run-0000");
      expect(remaining).toContain("run-0001");
      expect(remaining).toContain("run-0251");
    }
    expect(connections.hasSuccessfulSyncRun(db, "imap", "01ARZ3NDEKTSV4RRFFQ69G5FAV")).toBe(true);
    db.close();
  });
});
