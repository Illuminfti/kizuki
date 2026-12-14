import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rebuildDerived } from "../../src/derived";
import { openLedger } from "../../src/ledger/db";
import { purgeEvents, runPurge, verifyPurge } from "../../src/ledger/purge";
import { initVault } from "../../src/vault/init";
import { putEvent, storeClaim } from "../canon/helpers";
import { applyCanonWrite } from "../../src/canon/apply";
import { resolveTarget } from "../../src/canon/arbiter";
import { createBudgetTracker } from "../../src/canon/budget";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("runPurge physically erases FTS5 tokens via optimize, seals WAL in one truncate, and passes verifyPurge", async () => {
  const root = mkdtempSync(join(tmpdir(), "kizuki-purge-w2-"));
  roots.push(root);
  const vault = join(root, "vault");
  initVault(vault);
  const dbPath = join(vault, ".kizuki", "ledger.sqlite");
  const db = openLedger(dbPath);
  try {
    const marker = "ZXQ_WAVE2_UNIQUE_PURGE_TOKEN_948271";
    const ev1 = putEvent(db, {
      connector_id: "fixture",
      source_record_id: "rec-purge-1",
      text: `Confidential payload containing ${marker} for erasure.`,
    });
    const ev2 = putEvent(db, {
      connector_id: "fixture",
      source_record_id: "rec-keep-2",
      text: "Surviving independent note.",
    });
    const io = { db, vault_path: vault };
    const claim = await storeClaim(db, ev1, {
      target: "facts/purge-target",
      subject: "topic:purge-target",
      subjects: ["topic:purge-target"],
      body: `Summary citing ${marker}.`,
      frontmatter: { type: "fact", title: "Purge Target" },
    });
    applyCanonWrite(io, claim, resolveTarget(io, claim), {
      writer: "loop",
      budget: createBudgetTracker({ canon_writes_per_run: 8 }),
    });
    rebuildDerived(db, vault);

    const outcome = await runPurge(db, vault, { event_id: ev1 }, "wave2-erasure-check");
    expect(outcome.receipts).toHaveLength(1);
    expect(outcome.rewritten).toHaveLength(1);
    expect(outcome.erased.database_sealed).toBe(true);

    // Raw SQLite database and WAL bytes must hold zero trace of the erased token after FTS5 optimize + VACUUM + truncate.
    const walPath = `${dbPath}-wal`;
    expect(readFileSync(dbPath).includes(marker)).toBe(false);
    if (existsSync(walPath)) {
      expect(readFileSync(walPath).includes(marker)).toBe(false);
    }

    const verified = await verifyPurge(db, vault, outcome.receipts[0]!.receipt_id);
    expect(verified.ok).toBe(true);
    expect(verified.hold_lifted).toBe(true);
    expect(verified.stores.every((store) => store.found.length === 0 && store.unverifiable.length === 0)).toBe(true);

    // Uncited runPurge seals the database and leaves the WAL truncated at 0 bytes in a single checkpoint.
    const uncitedRun = await runPurge(db, vault, { event_id: ev2 }, "wave2-uncited-seal");
    expect(uncitedRun.receipts).toHaveLength(1);
    expect(uncitedRun.erased.database_sealed).toBe(true);
    expect(!existsSync(walPath) || statSync(walPath).size === 0).toBe(true);
    const batch = db
      .query<{ state: string }, [string]>("SELECT state FROM purge_batches WHERE batch_id = ?")
      .get(uncitedRun.receipts[0]!.receipt_id);
    expect(batch?.state).toBe("ready");

    // Phase-1 purgeEvents on an uncited event settles batch state to 'ready' in one transaction.
    const ev3 = putEvent(db, {
      connector_id: "fixture",
      source_record_id: "rec-keep-3",
      text: "Third independent note.",
    });
    const uncitedPhase1 = purgeEvents(db, vault, { event_id: ev3 }, "wave2-uncited-phase1");
    expect(uncitedPhase1.receipts).toHaveLength(1);
    const batch3 = db
      .query<{ state: string }, [string]>("SELECT state FROM purge_batches WHERE batch_id = ?")
      .get(uncitedPhase1.receipts[0]!.receipt_id);
    expect(batch3?.state).toBe("ready");
  } finally {
    db.close();
  }
});
