import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimsCompatibilityReady } from "../../src/claims/schema";
import { registerConnection } from "../../src/ledger/connections";
import { openLedger } from "../../src/ledger/db";
import { accept } from "../../src/ledger/ledger";
import { setSourceGrant, sourceCaptureAdmission } from "../../src/ledger/source-grants";
import { seedConnectorSensitivity } from "../../src/sensitivity/store";
import { fileProposal, initStaging } from "../../src/staging/proposals";
import { ulid } from "../../src/util/ulid";
import { validEvent } from "../fixtures";

function tempDir(prefix: string): { path: string; dispose: () => void } {
  const path = mkdtempSync(join(tmpdir(), prefix));
  return { path, dispose: () => rmSync(path, { recursive: true, force: true }) };
}

describe("claimsCompatibilityReady cache invalidation", () => {
  test("detects intra-transaction DDL, rolled-back DDL ABA, cross-connection DDL, and blank content_hash updates", () => {
    const dir = tempDir("kizuki-claims-ready-");
    const dbPath = join(dir.path, "kizuki.db");
    try {
      const db = openLedger(dbPath, { includeStaging: true });
      const peer = new Database(dbPath);
      try {
        expect(claimsCompatibilityReady(db)).toBe(true);
        // Repeated calls inside a transaction reuse the cached schema state cleanly.
        db.transaction(() => {
          expect(claimsCompatibilityReady(db)).toBe(true);
          expect(claimsCompatibilityReady(db)).toBe(true);
        }).immediate();

        // Intra-transaction DROP INDEX is immediately observed, and ROLLBACK restores true without ABA poisoning.
        db.exec("BEGIN IMMEDIATE");
        try {
          db.exec("DROP INDEX claims_legacy_source_event");
          expect(claimsCompatibilityReady(db)).toBe(false);
        } finally {
          db.exec("ROLLBACK");
        }
        expect(claimsCompatibilityReady(db)).toBe(true);

        // Cross-connection DROP INDEX invalidates the committed cache immediately.
        peer.exec("DROP INDEX proposals_by_content_hash");
        expect(claimsCompatibilityReady(db)).toBe(false);
        initStaging(db);
        expect(claimsCompatibilityReady(db)).toBe(true);

        // Raw data-only blank content_hash update is detected without schema_version changing.
        const ev = accept(db, { ...validEvent(), source_record_id: "ready-rec-1", text: "blank hash test" });
        if (ev.status !== "stored") throw new Error("event not stored");
        const filed = fileProposal(db, {
          kind: "entity",
          target: "fixture/subj-1",
          body: "Referenced in a captured source.",
          frontmatter: { type: "topic", title: "subj-1" },
          provenance: [ev.event.event_id],
          subjects: ["fixture/subj-1"],
          producer: "deterministic",
          confidence: 0.5,
        });
        expect(filed.outcome).toBe("stored");
        expect(claimsCompatibilityReady(db)).toBe(true);

        db.query("UPDATE proposals SET content_hash = '' WHERE proposal_id = ?").run(
          filed.proposal.proposal_id,
        );
        expect(claimsCompatibilityReady(db)).toBe(false);
        initStaging(db);
        expect(claimsCompatibilityReady(db)).toBe(true);
      } finally {
        peer.close();
        db.close();
      }
    } finally {
      dir.dispose();
    }
  });
});

describe("staging fast duplicate corroboration witness counting", () => {
  test("counts distinct source records and distinct enrolled sources accurately without O(N^2) scans", () => {
    const db = openLedger(":memory:");
    try {
      const sourceA = ulid();
      const sourceB = ulid();
      registerConnection(db, "fixture", sourceA);
      registerConnection(db, "fixture", sourceB);
      for (const [idx, sourceKey] of [sourceA, sourceB].entries()) {
        seedConnectorSensitivity(
          db,
          { connector_id: "fixture", source_key: sourceKey },
          { default_sensitivity: "personal", sensitivity_floor: "personal" },
        );
        setSourceGrant(db, {
          source_key: sourceKey,
          expected_revision: 0,
          operation_id: `grant-${idx}`,
          policy: {
            purposes: ["capture", "recall"],
            allowed_fields: ["text", "subjects", "attachments", "metadata"],
            retention: "persistent_owned_until_revoked",
            egress: "local_only",
            sensitivity_floor: "personal",
          },
        });
      }
      const admA = sourceCaptureAdmission(db, "fixture", sourceA)!;
      const admB = sourceCaptureAdmission(db, "fixture", sourceB)!;

      // 1) Initial record from sourceA
      const e1 = accept(
        db,
        { ...validEvent(), source_record_id: "shared-rec", text: "version 1 from A" },
        { source: admA },
      );
      // 2) Re-sync of SAME record from sourceA (same witness, should NOT bump corroboration)
      const e2 = accept(
        db,
        { ...validEvent(), source_record_id: "shared-rec", text: "version 2 from A" },
        { source: admA },
      );
      // 3) Same record id from DIFFERENT sourceB (independent witness, MUST bump corroboration)
      const e3 = accept(
        db,
        { ...validEvent(), source_record_id: "shared-rec", text: "version 1 from B" },
        { source: admB },
      );
      // 4) Different record id from sourceA (independent witness, MUST bump corroboration)
      const e4 = accept(
        db,
        { ...validEvent(), source_record_id: "second-rec", text: "second record from A" },
        { source: admA },
      );
      const ids = [e1, e2, e3, e4].map((r) => {
        if (r.status !== "stored") throw new Error("expected stored event");
        return r.event.event_id;
      });

      const makeInput = (eventId: string) => ({
        kind: "entity" as const,
        target: "fixture/shared-topic",
        body: "Referenced in a captured source.",
        frontmatter: { type: "topic", title: "shared-topic" },
        provenance: [eventId],
        subjects: ["fixture/shared-topic"],
        producer: "deterministic" as const,
        confidence: 0.5,
      });

      const r1 = fileProposal(db, makeInput(ids[0]!));
      expect(r1.outcome).toBe("stored");
      const getCorroboration = () =>
        db
          .query<{ corroboration: number }, [string]>(
            "SELECT corroboration FROM claims WHERE claim_id = ?",
          )
          .get(r1.proposal.proposal_id)!.corroboration;
      expect(getCorroboration()).toBe(1);

      const r2 = fileProposal(db, makeInput(ids[1]!));
      expect(r2.outcome).toBe("duplicate");
      expect(r2.proposal.provenance).toEqual([ids[0]!, ids[1]!]);
      expect(getCorroboration()).toBe(1);

      const r3 = fileProposal(db, makeInput(ids[2]!));
      expect(r3.outcome).toBe("duplicate");
      expect(r3.proposal.provenance).toEqual([ids[0]!, ids[1]!, ids[2]!]);
      expect(getCorroboration()).toBe(2);

      const r4 = fileProposal(db, makeInput(ids[3]!));
      expect(r4.outcome).toBe("duplicate");
      expect(r4.proposal.provenance).toEqual(ids);
      expect(getCorroboration()).toBe(3);
    } finally {
      db.close();
    }
  });
});
