import { describe, expect, test } from "bun:test";
import { CONTEXT_PACKET_MARKERS } from "../src/canon/origin";
import { openLedger } from "../src/ledger/db";
import { registerConnection } from "../src/ledger/connections";
import { accept, readSince } from "../src/ledger/ledger";
import { setSourceGrant, sourceCaptureAdmission } from "../src/ledger/source-grants";
import { seedConnectorSensitivity } from "../src/sensitivity/store";
import { runBatch } from "../src/ingest/run";
import { computeLegacyContentHash, sha256Hex } from "../src/util/hash";
import { computeOriginBinding } from "../src/ledger/event-origin-binding";
import { ulid } from "../src/util/ulid";
import { validEvent } from "./fixtures";

describe("ingest batch fast path parity", () => {
  test("deduplicates both v2 and legacy v1 events without skipping legacy hashes", () => {
    const db = openLedger(":memory:");
    try {
      const legacyInput = {
        ...validEvent(),
        source_record_id: "legacy-rec-1",
        text: "legacy v1 event payload",
        attachments: [],
      };
      const legacyEventId = ulid();
      const legacyHash = computeLegacyContentHash(legacyInput);
      const textHash = sha256Hex(legacyInput.text);
      const acceptedAt = "2026-01-01T00:00:00.000Z";
      const binding = computeOriginBinding(
        {
          event_id: legacyEventId,
          content_hash: legacyHash,
          content_hash_version: 1,
          text_hash: textHash,
          origin: "external",
        },
        acceptedAt,
        "legacy",
        null,
      );
      db.query(
        `INSERT INTO events (
           event_id, connector_id, source_record_id, kind, occurred_at, observed_at,
           text, subjects, sensitivity_hint, deleted, attachments, metadata,
           content_hash, accepted_at, content_hash_version, text_hash, origin,
           origin_binding_version, origin_binding_kind, origin_binding
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '[]', ?, ?, ?, 1, ?, 'external', 1, 'legacy', ?)`,
      ).run(
        legacyEventId,
        legacyInput.connector_id,
        legacyInput.source_record_id,
        legacyInput.kind,
        legacyInput.occurred_at,
        legacyInput.observed_at,
        legacyInput.text,
        JSON.stringify(legacyInput.subjects),
        legacyInput.sensitivity_hint ?? null,
        JSON.stringify(legacyInput.metadata),
        legacyHash,
        acceptedAt,
        textHash,
        binding,
      );

      const batchResult = runBatch(
        db,
        {
          events: [
            legacyInput,
            { ...validEvent(), source_record_id: "fresh-v2", text: "fresh payload" },
            { ...validEvent(), source_record_id: "fresh-v2", text: "fresh payload" },
          ],
          cursor: "c1",
        },
        { page_candidates: false },
      );

      expect(batchResult.errors).toEqual([]);
      expect(batchResult.stored).toBe(1);
      expect(batchResult.duplicates).toBe(2);
      expect(readSince(db, null, 10).events).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  test("enforces source grant field denial, sensitivity floor, class rules, and duplicate binding conflicts in batch mode", () => {
    const db = openLedger(":memory:");
    try {
      const sourceKeyA = ulid();
      const sourceKeyB = ulid();
      registerConnection(db, "fixture", sourceKeyA);
      registerConnection(db, "fixture", sourceKeyB);
      setSourceGrant(db, {
        source_key: sourceKeyA,
        expected_revision: 0,
        operation_id: "grant-a",
        policy: {
          purposes: ["capture", "recall"],
          allowed_fields: ["text"],
          retention: "persistent_owned_until_revoked",
          egress: "local_only",
          sensitivity_floor: "personal",
          class_rules: [{ path_glob: "secrets/*", class: "credential" }],
        },
      });
      setSourceGrant(db, {
        source_key: sourceKeyB,
        expected_revision: 0,
        operation_id: "grant-b",
        policy: {
          purposes: ["capture", "recall"],
          allowed_fields: ["text"],
          retention: "persistent_owned_until_revoked",
          egress: "local_only",
          sensitivity_floor: "personal",
        },
      });
      seedConnectorSensitivity(
        db,
        { connector_id: "fixture", source_key: sourceKeyA },
        { default_sensitivity: "personal", sensitivity_floor: "personal" },
      );
      seedConnectorSensitivity(
        db,
        { connector_id: "fixture", source_key: sourceKeyB },
        { default_sensitivity: "personal", sensitivity_floor: "personal" },
      );
      const admA = sourceCaptureAdmission(db, "fixture", sourceKeyA)!;
      const admB = sourceCaptureAdmission(db, "fixture", sourceKeyB)!;

      const batch = runBatch(
        db,
        {
          events: [
            {
              ...validEvent(),
              source_record_id: "secrets/token.txt",
              subjects: [],
              attachments: [],
              metadata: {},
              sensitivity_hint: "public",
              text: "plain text in secret path",
            },
            {
              ...validEvent(),
              source_record_id: "has-metadata",
              subjects: [],
              attachments: [],
              metadata: { forbidden: true },
              text: "denied field",
            },
          ],
          cursor: "c1",
        },
        { page_candidates: false },
        admA,
      );

      expect(batch.stored).toBe(1);
      expect(batch.errors).toEqual(["source_field_denied"]);

      const [stored] = readSince(db, null, 10).events;
      expect(stored?.sensitivity_hint).toBe("personal");
      const classes = db
        .query<{ class: string }, [string]>("SELECT class FROM event_classes WHERE event_id = ?")
        .all(stored!.event_id)
        .map((r) => r.class);
      expect(classes).toEqual(["credential"]);

      // Re-ingesting the same payload under source B must report source_binding_conflict.
      const conflict = runBatch(
        db,
        {
          events: [
            {
              ...validEvent(),
              source_record_id: "secrets/token.txt",
              subjects: [],
              attachments: [],
              metadata: {},
              sensitivity_hint: "public",
              text: "plain text in secret path",
            },
          ],
          cursor: "c2",
        },
        { page_candidates: false },
        admB,
      );
      expect(conflict.stored).toBe(0);
      expect(conflict.errors).toEqual(["source_binding_conflict"]);
    } finally {
      db.close();
    }
  });

  test("classifies context-packet markers and loop byte intents as self inside batch ingest", () => {
    const db = openLedger(":memory:");
    try {
      const markerText = `${CONTEXT_PACKET_MARKERS.v1}\nechoed packet`;
      const res1 = runBatch(
        db,
        {
          events: [
            { ...validEvent(), source_record_id: "ext-1", subjects: [], text: "normal external note" },
            { ...validEvent(), source_record_id: "self-marker", subjects: [], text: markerText },
          ],
          cursor: "c1",
        },
        { page_candidates: false },
      );
      expect(res1.stored).toBe(2);
      const events1 = readSince(db, null, 10).events;
      expect(events1.find((e) => e.source_record_id === "ext-1")?.origin).toBe("external");
      expect(events1.find((e) => e.source_record_id === "self-marker")?.origin).toBe("self");

      // Now add a loop byte intent and confirm batch fast path still detects self-origin bytes.
      const loopBody = "Loop synthesized summary bytes.";
      const loopHash = sha256Hex(loopBody);
      db.query(
        "INSERT INTO canon_machine_byte_intents (receipt_id, before_hash, after_hash) VALUES (?, NULL, ?)",
      ).run(ulid(), loopHash);

      const res2 = runBatch(
        db,
        {
          events: [
            { ...validEvent(), source_record_id: "self-intent", subjects: [], text: loopBody },
            { ...validEvent(), source_record_id: "ext-2", subjects: [], text: "distinct external bytes" },
          ],
          cursor: "c2",
        },
        { page_candidates: false },
      );
      expect(res2.stored).toBe(2);
      const events2 = readSince(db, null, 10).events;
      expect(events2.find((e) => e.source_record_id === "self-intent")?.origin).toBe("self");
      expect(events2.find((e) => e.source_record_id === "ext-2")?.origin).toBe("external");
    } finally {
      db.close();
    }
  });

  test("standalone accept and batch runBatch produce events that pass full eventFromRow validation", () => {
    const db = openLedger(":memory:");
    try {
      const single = accept(db, { ...validEvent(), source_record_id: "single-1", subjects: [] });
      expect(single.status).toBe("stored");

      const events = Array.from({ length: 200 }, (_, i) => ({
        ...validEvent(),
        source_record_id: `batch-${i}`,
        subjects: [],
        text: `Batch payload ${i}`,
      }));
      const batch = runBatch(db, { events, cursor: "c-200" }, { page_candidates: false });
      expect(batch.stored).toBe(200);
      expect(batch.errors).toEqual([]);

      // readSince runs decodeStored -> eventFromRow -> full hash & origin_binding verification.
      const readBack = readSince(db, null, 250).events;
      expect(readBack).toHaveLength(201);
      expect(readBack[0]).toEqual(single.status === "stored" ? single.event : undefined);
    } finally {
      db.close();
    }
  });
});
