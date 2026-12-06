import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyCanonWrite } from "../../src/canon/apply";
import {
  MemoryHistoryError,
  createMemorySnapshot,
  diffMemoryState,
  listMemoryHistory,
  planMemoryRevert,
  revertMemoryBatch,
} from "../../src/canon/history";
import { resolveTarget } from "../../src/canon/arbiter";
import { getCanonReceipt } from "../../src/canon/receipts";
import { getClaim } from "../../src/claims/store";
import { budget, canonFixture, putEvent, storeClaim } from "./helpers";

describe("native versioned memory (canon/history)", () => {
  test("snapshots capture watermarks, chain parents per branch, and validate names", async () => {
    const f = canonFixture();
    try {
      const s0 = createMemorySnapshot(f.db, f.vault, {
        name: "empty-base",
        message: "initial vault",
        now: () => "2026-04-01T00:00:00.000Z",
      });
      expect(s0.name).toBe("empty-base");
      expect(s0.branch).toBe("main");
      expect(s0.parent_snapshot_id).toBeNull();
      expect(s0.receipt_watermark).toBeNull();
      expect(s0.page_count).toBe(0);
      expect(s0.claim_count).toBe(0);

      const ev1 = putEvent(f.db, { source_record_id: "h-1" });
      const c1 = await storeClaim(f.db, ev1, {
        target: "people/ada",
        subject: "person:ada",
        predicate: "employment.role",
        object: "engineer",
        body: "Ada is a systems engineer.",
        frontmatter: { type: "person", title: "Ada" },
        subjects: ["person:ada"],
      });
      const r1 = applyCanonWrite(f.io, c1, resolveTarget(f.io, c1), { writer: "loop", budget: budget() });

      const s1 = createMemorySnapshot(f.db, f.vault, {
        name: "after-ada",
        message: "wrote Ada",
        now: () => "2026-04-01T01:00:00.000Z",
      });
      expect(s1.parent_snapshot_id).toBe(s0.snapshot_id);
      expect(s1.receipt_watermark).toBe(r1.receipt_id);
      expect(s1.page_count).toBe(1);
      expect(s1.claim_count).toBe(1);
      expect(s1.canon_digest).not.toBe(s0.canon_digest);

      // Separate branch starts its own parent chain.
      const branchSnap = createMemorySnapshot(f.db, f.vault, {
        name: "exp-1",
        branch: "experiment",
        now: () => "2026-04-01T02:00:00.000Z",
      });
      expect(branchSnap.branch).toBe("experiment");
      expect(branchSnap.parent_snapshot_id).toBeNull();

      // Duplicate name and reserved refs are rejected cleanly.
      expect(() => createMemorySnapshot(f.db, f.vault, { name: "after-ada" })).toThrow(MemoryHistoryError);
      expect(() => createMemorySnapshot(f.db, f.vault, { name: "HEAD" })).toThrow(MemoryHistoryError);
      expect(() => createMemorySnapshot(f.db, f.vault, { branch: "bad branch!" })).toThrow(MemoryHistoryError);
    } finally {
      f.dispose();
    }
  });

  test("listMemoryHistory and diffMemoryState track added/modified/reverted pages and claims in < 5ms", async () => {
    const f = canonFixture();
    try {
      const s0 = createMemorySnapshot(f.db, f.vault, {
        name: "v0",
        now: () => "2026-04-01T00:00:00.000Z",
      });

      const ev1 = putEvent(f.db, { source_record_id: "d-1" });
      const c1 = await storeClaim(f.db, ev1, {
        target: "people/grace",
        subject: "person:grace",
        predicate: "employment.works_at",
        object: "Acme",
        body: "Grace works at Acme.",
        frontmatter: { type: "person", title: "Grace" },
        subjects: ["person:grace"],
      });
      const r1 = applyCanonWrite(
        { ...f.io, now: () => "2026-04-01T01:00:00.000Z" },
        c1,
        resolveTarget(f.io, c1),
        { writer: "loop", budget: budget() },
      );

      const s1 = createMemorySnapshot(f.db, f.vault, {
        name: "v1",
        now: () => "2026-04-01T01:30:00.000Z",
      });

      // Second write: create another page + edit Grace's page.
      const ev2 = putEvent(f.db, { source_record_id: "d-2" });
      const c2 = await storeClaim(f.db, ev2, {
        target: "people/linus",
        subject: "person:linus",
        predicate: "employment.works_at",
        object: "Kernel",
        body: "Linus maintains the kernel.",
        frontmatter: { type: "person", title: "Linus" },
        subjects: ["person:linus"],
      });
      const r2 = applyCanonWrite(
        { ...f.io, now: () => "2026-04-01T02:00:00.000Z" },
        c2,
        resolveTarget(f.io, c2),
        { writer: "loop", budget: budget() },
      );

      const ev3 = putEvent(f.db, { source_record_id: "d-3" });
      const c3 = await storeClaim(f.db, ev3, {
        target: "people/grace",
        subject: "person:grace",
        predicate: "employment.role",
        object: "Staff Engineer",
        body: "Grace is a Staff Engineer.",
        frontmatter: { type: "person", title: "Grace" },
        subjects: ["person:grace"],
      });
      const r3 = applyCanonWrite(
        { ...f.io, now: () => "2026-04-01T02:30:00.000Z" },
        c3,
        resolveTarget(f.io, c3),
        { writer: "loop", budget: budget() },
      );

      const s2 = createMemorySnapshot(f.db, f.vault, {
        name: "v2",
        now: () => "2026-04-01T03:00:00.000Z",
      });

      // Chronological log includes snapshots and receipts, newest first.
      const log = listMemoryHistory(f.db, { limit: 20 });
      expect(log.map((e) => e.kind)).toEqual([
        "snapshot",
        "receipt",
        "receipt",
        "snapshot",
        "receipt",
        "snapshot",
      ]);
      expect(log[0]!.id).toBe(s2.snapshot_id);
      expect(log[1]!.id).toBe(r3.receipt_id);
      expect(log[3]!.id).toBe(s1.snapshot_id);

      // Diff by snapshot name, ID, receipt ID, and timestamp, and verify < 5ms.
      const t0 = performance.now();
      const diffV1ToV2 = diffMemoryState(f.db, "v1", "v2");
      const diffMs = performance.now() - t0;
      expect(diffMs).toBeLessThan(5);
      expect(diffV1ToV2.added_pages.map((p) => p.page_path)).toEqual([r2.page_path]);
      expect(diffV1ToV2.modified_pages.map((p) => p.page_path)).toEqual([r3.page_path]);
      expect(diffV1ToV2.reverted_pages).toEqual([]);
      expect(diffV1ToV2.added_claims.map((c) => c.claim_id)).toEqual([c2.claim_id, c3.claim_id]);
      expect(diffV1ToV2.summary).toContain("+1 added page");
      expect(diffV1ToV2.summary).toContain("~1 modified page");

      const diffByReceipt = diffMemoryState(f.db, r1.receipt_id, "HEAD");
      expect(diffByReceipt.added_pages.map((p) => p.page_path)).toEqual([r2.page_path]);
      expect(diffByReceipt.modified_pages.map((p) => p.page_path)).toEqual([r3.page_path]);

      const diffByTime = diffMemoryState(f.db, "2026-04-01T00:00:00.000Z", "2026-04-01T01:30:00.000Z");
      expect(diffByTime.added_pages.map((p) => p.page_path)).toEqual([r1.page_path]);
      expect(diffByTime.modified_pages).toEqual([]);

      const emptyDiff = diffMemoryState(f.db, s0.snapshot_id, "v0");
      expect(emptyDiff.summary).toBe("no changes");
    } finally {
      f.dispose();
    }
  });

  test("revertMemoryBatch rolls back to a snapshot or receipt list in reverse order with full audit trail", async () => {
    const f = canonFixture();
    try {
      const ev1 = putEvent(f.db, { source_record_id: "r-1" });
      const c1 = await storeClaim(f.db, ev1, {
        target: "people/alice",
        subject: "person:alice",
        predicate: "employment.works_at",
        object: "Alpha",
        body: "Alice works at Alpha.",
        frontmatter: { type: "person", title: "Alice" },
        subjects: ["person:alice"],
      });
      const r1 = applyCanonWrite(f.io, c1, resolveTarget(f.io, c1), { writer: "loop", budget: budget() });
      const aliceBefore = readFileSync(join(f.vault, r1.page_path), "utf8");

      const snap = createMemorySnapshot(f.db, f.vault, { name: "before-batch" });

      // Apply 2 writes after the snapshot: edit Alice, and create Bob.
      const ev2 = putEvent(f.db, { source_record_id: "r-2" });
      const c2 = await storeClaim(f.db, ev2, {
        target: "people/alice",
        subject: "person:alice",
        predicate: "employment.role",
        object: "Lead",
        body: "Alice leads engineering.",
        frontmatter: { type: "person", title: "Alice" },
        subjects: ["person:alice"],
      });
      const r2 = applyCanonWrite(f.io, c2, resolveTarget(f.io, c2), { writer: "loop", budget: budget() });

      const ev3 = putEvent(f.db, { source_record_id: "r-3" });
      const c3 = await storeClaim(f.db, ev3, {
        target: "people/bob",
        subject: "person:bob",
        predicate: "employment.works_at",
        object: "Beta",
        body: "Bob works at Beta.",
        frontmatter: { type: "person", title: "Bob" },
        subjects: ["person:bob"],
      });
      const r3 = applyCanonWrite(f.io, c3, resolveTarget(f.io, c3), { writer: "loop", budget: budget() });

      expect(existsSync(join(f.vault, r3.page_path))).toBe(true);
      expect(readFileSync(join(f.vault, r1.page_path), "utf8")).toContain("Alice leads engineering.");

      // Revert back to the named snapshot: Bob is removed, Alice is restored to exact pre-batch bytes.
      const result = await revertMemoryBatch(f.db, f.vault, "before-batch");
      expect(result.target_ref).toBe("before-batch");
      expect(result.count).toBe(2);
      expect(result.reverted.map((r) => r.reverts)).toEqual([r3.receipt_id, r2.receipt_id]);

      expect(existsSync(join(f.vault, r3.page_path))).toBe(false);
      expect(readFileSync(join(f.vault, r1.page_path), "utf8")).toBe(aliceBefore);
      expect(getCanonReceipt(f.db, r2.receipt_id)?.reverted_by).toBe(result.reverted[1]!.receipt_id);
      expect(getCanonReceipt(f.db, r3.receipt_id)?.reverted_by).toBe(result.reverted[0]!.receipt_id);
      expect(getClaim(f.db, c2.claim_id)?.status).toBe("reverted");
      expect(getClaim(f.db, c3.claim_id)?.status).toBe("reverted");

      // Diff after revert clearly shows reverted pages.
      const postDiff = diffMemoryState(f.db, snap.snapshot_id, "HEAD");
      expect(postDiff.reverted_pages.length).toBe(2);

      // Re-reverting to the same snapshot is a clean no-op.
      const second = await revertMemoryBatch(f.db, f.vault, "before-batch");
      expect(second.count).toBe(0);
      expect(second.reverted).toEqual([]);
    } finally {
      f.dispose();
    }
  });

  test("revertMemoryBatch refuses atomically with zero partial mutations when validation fails", async () => {
    const f = canonFixture();
    try {
      const ev1 = putEvent(f.db, { source_record_id: "a-1" });
      const c1 = await storeClaim(f.db, ev1, {
        target: "people/carol",
        subject: "person:carol",
        predicate: "employment.works_at",
        object: "Acme",
        body: "Carol works at Acme.",
        frontmatter: { type: "person", title: "Carol" },
        subjects: ["person:carol"],
      });
      const r1 = applyCanonWrite(f.io, c1, resolveTarget(f.io, c1), { writer: "loop", budget: budget() });

      const ev2 = putEvent(f.db, { source_record_id: "a-2" });
      const c2 = await storeClaim(f.db, ev2, {
        target: "people/dave",
        subject: "person:dave",
        predicate: "employment.works_at",
        object: "Beta",
        body: "Dave works at Beta.",
        frontmatter: { type: "person", title: "Dave" },
        subjects: ["person:dave"],
      });
      const r2 = applyCanonWrite(f.io, c2, resolveTarget(f.io, c2), { writer: "loop", budget: budget() });

      // 1. Unknown receipt in batch aborts BEFORE reverting the valid receipt.
      await expect(revertMemoryBatch(f.db, f.vault, [r1.receipt_id, "missing-receipt"])).rejects.toMatchObject({
        code: "receipt_unknown",
      });
      expect(existsSync(join(f.vault, r1.page_path))).toBe(true);
      expect(getCanonReceipt(f.db, r1.receipt_id)?.reverted_by).toBeNull();

      // 2. External hand-edit on Dave's page aborts the entire batch BEFORE touching Carol's page.
      writeFileSync(join(f.vault, r2.page_path), readFileSync(join(f.vault, r2.page_path), "utf8") + "\nManual edit.\n");
      await expect(revertMemoryBatch(f.db, f.vault, [r1.receipt_id, r2.receipt_id])).rejects.toMatchObject({
        code: "page_changed",
      });
      expect(existsSync(join(f.vault, r1.page_path))).toBe(true);
      expect(getCanonReceipt(f.db, r1.receipt_id)?.reverted_by).toBeNull();

      // 3. Shared planMemoryRevert agrees with revertMemoryBatch on page_changed & missing archives.
      expect(() => planMemoryRevert(f.db, f.vault, [r1.receipt_id, r2.receipt_id])).toThrow(MemoryHistoryError);
    } finally {
      f.dispose();
    }
  });

  test("listMemoryHistory and diffMemoryState handle erased v2 receipts with NULL fields without crashing", async () => {
    const f = canonFixture();
    try {
      f.db.query(
        `INSERT INTO canon_receipts (
           receipt_id, receipt_kind, claim_ids, page_path, page_action, before_hash, after_hash,
           archive_path, writer, producer, model_ref, authority, confidence, sensitivity, taint,
           provenance, superseded, candidates, retrieval_ops, reverts, reverted_by, at, kind,
           record_codec, receipt_state, own_id_origin, purge_receipt_id, erased_at, erasure_integrity
         ) VALUES (
           'erased-rec-1', NULL, NULL, NULL, NULL, NULL, NULL,
           NULL, NULL, NULL, NULL, NULL, NULL, 'private', NULL,
           NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
           'kizuki.canon-receipt/v2', 'erased', 'core', 'purge-1', '2026-04-02T00:00:00.000Z', 'integrity-1'
         )`,
      ).run();
      const entries = listMemoryHistory(f.db, { limit: 10 });
      const erased = entries.find((e) => e.id === "erased-rec-1");
      expect(erased).toBeDefined();
      expect(erased?.kind).toBe("receipt");
      if (erased?.kind === "receipt") {
        expect(erased.erased).toBe(true);
        expect(erased.at).toBe("2026-04-02T00:00:00.000Z");
        expect(erased.writer).toBe("erased");
        expect(erased.page_path).toBe("");
      }
      const diff = diffMemoryState(f.db, "erased-rec-1", "HEAD");
      expect(diff.from.receipt_id).toBe("erased-rec-1");
      expect(diff.from.at).toBe("2026-04-02T00:00:00.000Z");
    } finally {
      f.dispose();
    }
  });
});
