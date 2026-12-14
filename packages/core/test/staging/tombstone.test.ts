import { describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type {
  CaptureEvent,
  CaptureEventInput,
} from "../../src/contracts/event";
import { accept } from "../../src/ledger/ledger";
import { openLedger } from "../../src/ledger/db";
import {
  cascadeTombstone,
  proposalsForEvent,
} from "../../src/staging/producers";
import { getClaim } from "../../src/claims/store";
import {
  fileProposal,
  initStaging,
  listProposals,
} from "../../src/staging/proposals";
import { documentEvent } from "../fixtures";

function vaultDb(): Database {
  const db = openLedger(":memory:");
  initStaging(db);
  return db;
}

function stored(db: Database, input: CaptureEventInput): CaptureEvent {
  const result = accept(db, input);
  if (result.status !== "stored") {
    throw new Error(`expected stored, got ${result.status}`);
  }
  return result.event;
}

function tombstoneInput(): CaptureEventInput {
  return {
    ...documentEvent(),
    text: "",
    subjects: [],
    attachments: [],
    metadata: {},
    deleted: true,
    occurred_at: "2026-03-02T00:00:00Z",
  };
}

describe("cascadeTombstone", () => {
  test("withdraws pending proposals keyed by the source record, not the tombstone id", () => {
    const db = vaultDb();
    const original = stored(db, documentEvent());
    for (const input of proposalsForEvent(original)) fileProposal(db, input);
    expect(listProposals(db, { status: "pending" })).toHaveLength(2);

    const tombstone = stored(db, tombstoneInput());
    // Proposals cite the original event id; the tombstone's id is fresh.
    expect(tombstone.event_id).not.toBe(original.event_id);

    const cascade = cascadeTombstone(db, tombstone);
    expect(cascade.withdrawn).toHaveLength(2);
    expect(cascade.retractions_filed).toHaveLength(0);
    expect(listProposals(db, { status: "pending" })).toHaveLength(0);
    expect(listProposals(db, { status: "withdrawn" })).toHaveLength(2);
    for (const id of cascade.withdrawn) {
      expect(getClaim(db, id)?.status).toBe("skipped");
      expect(getClaim(db, id)?.retracted_at).not.toBeNull();
    }
    db.close();
  });

  test("handles multi-provenance withdrawal and avoids Cartesian canon_receipts x proposals scans", () => {
    const db = vaultDb();
    const original = stored(db, documentEvent());
    const other = stored(db, {
      ...documentEvent(),
      source_record_id: "doc-other",
      text: "Unrelated note",
    });

    // Seed single-element and multi-element pending proposals citing original.
    const singlePending = fileProposal(db, {
      kind: "claim",
      target: "entities/single-pending",
      body: "single pending body",
      frontmatter: { type: "claim" },
      provenance: [original.event_id],
      subjects: ["entities/single-pending"],
      producer: "deterministic",
      confidence: 0.9,
    });
    const multiPending = fileProposal(db, {
      kind: "claim",
      target: "entities/multi-pending",
      body: "multi pending body",
      frontmatter: { type: "claim" },
      provenance: [other.event_id, original.event_id],
      subjects: ["entities/multi-pending"],
      producer: "deterministic",
      confidence: 0.9,
    });
    expect(singlePending.outcome).toBe("stored");
    expect(multiPending.outcome).toBe("stored");

    // Seed 400 unrelated promoted proposals + 400 canon_receipts (a Cartesian join would inspect 160,000 pairs).
    const insertProposal = db.prepare(
      `INSERT INTO proposals (proposal_id, kind, target, body, frontmatter, provenance, subjects, producer, confidence, status, created_at, body_hash, content_hash)
       VALUES (?, 'claim', ?, 'body', '{}', ?, '[]', 'deterministic', 0.9, 'promoted', '2026-03-01T00:00:00Z', ?, ?)`,
    );
    const insertReceipt = db.prepare(
      `INSERT INTO canon_receipts (receipt_id, claim_ids, provenance, sensitivity, page_path, after_hash, at)
       VALUES (?, ?, ?, 'private', ?, 'sha256:0', '2026-03-01T00:00:00Z')`,
    );
    db.transaction(() => {
      for (let i = 0; i < 400; i++) {
        const pid = `01M2PROMO${String(i).padStart(17, "0")}`;
        const rid = `01M2RCPT0${String(i).padStart(17, "0")}`;
        insertProposal.run(
          pid,
          `entities/p-${i}`,
          JSON.stringify([other.event_id]),
          `hash-${i}`,
          `chash-${i}`,
        );
        insertReceipt.run(
          rid,
          JSON.stringify([pid]),
          JSON.stringify([other.event_id]),
          `entities/p-${i}.md`,
        );
      }
    })();

    // Verify partial provenance indexes exist and are chosen by SQLite planner.
    const plan = db
      .query<{ detail: string }, [string, string]>(
        `EXPLAIN QUERY PLAN
         SELECT p.proposal_id FROM proposals p
          WHERE p.status = 'promoted' AND p.kind NOT IN ('deletion', 'purge_review')
            AND json_array_length(p.provenance) = 1
            AND json_extract(p.provenance, '$[0]') IN (SELECT value FROM json_each(?))
         UNION
         SELECT p.proposal_id FROM proposals p
          WHERE p.status = 'promoted' AND p.kind NOT IN ('deletion', 'purge_review')
            AND json_array_length(p.provenance) > 1
            AND EXISTS (SELECT 1 FROM json_each(p.provenance) j WHERE j.value IN (SELECT value FROM json_each(?)))`,
      )
      .all(JSON.stringify([original.event_id]), JSON.stringify([original.event_id]))
      .map((row) => row.detail)
      .join("\n");
    expect(plan).toContain("proposals_single_provenance_idx");
    expect(plan).toContain("proposals_multi_provenance_idx");

    const tombstone = stored(db, tombstoneInput());
    const t0 = performance.now();
    const cascade = cascadeTombstone(db, tombstone);
    const elapsedMs = performance.now() - t0;

    expect(cascade.withdrawn.sort()).toEqual(
      [singlePending.proposal.proposal_id, multiPending.proposal.proposal_id].sort(),
    );
    expect(cascade.retractions_filed).toEqual([]);
    expect(elapsedMs).toBeLessThan(200);
    db.close();
  });
});
