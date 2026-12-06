import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initAgents, OWNER } from "../../src/agents";
import { auditRowChanges, withCommittedAuditChanges } from "../../src/agents/audit";
import { serveEntities } from "../../src/serving/entities";
import { serveHealth } from "../../src/serving/health";
import { serveWorldView } from "../../src/serving/world-view";
import { collectRetrievalDomain } from "../../src/serving/retrieval-domain";
import { applyCanonWrite } from "../../src/canon/apply";
import { CanonAuthorityResolver } from "../../src/canon/authority";
import { getWorldCanonReceipt, getWorldCanonReceipts } from "../../src/canon/receipts";
import { worldCanonPath, worldClaimHandle } from "../../src/canon/world-materialization";
import { getClaim } from "../../src/claims/store";
import { registerConnection } from "../../src/ledger/connections";
import { accept } from "../../src/ledger/ledger";
import { runPurge } from "../../src/ledger/purge";
import {
  revokeSourceGrant,
  setSourceGrant,
  sourceEventsAllowed,
  sourceSensitivity,
  inspectSourceGrant,
  type SourceGrantPolicy,
  type SourcePurpose,
} from "../../src/ledger/source-grants";
import type { SensitivityHint } from "../../src/contracts/event";
import {
  createPageReadAccess,
  loadCanon,
  pageDecision,
  pageSnapshotDecision,
  type CanonReadAccess,
} from "../../src/serving/canon";
import { ulid } from "../../src/util/ulid";
import { serializePage } from "../../src/vault/frontmatter";
import { listCanonPages, type CanonPage } from "../../src/vault/pages";
import {
  assessLivePageEvidence,
  assessWalkEvidence,
  type PageAssessment,
} from "../../src/vault/provenance";
import { budget, canonFixture, putEvent, storeClaim, write, type CanonFixture } from "../canon/helpers";
import { validEvent } from "../fixtures";
import { worldFixture } from "../serving/world-fixture";

const fixtures: CanonFixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.dispose();
});

function createFixture(): CanonFixture {
  const f = canonFixture();
  fixtures.push(f);
  initAgents(f.db);
  return f;
}

const FULL_POLICY: SourceGrantPolicy = {
  purposes: ["capture", "recall", "derive"],
  allowed_fields: ["text", "subjects", "attachments", "metadata"],
  retention: "persistent_owned_until_revoked",
  egress: "local_only",
  sensitivity_floor: "private",
};

function singlePageAssess(f: CanonFixture, pages: readonly CanonPage[]): Map<string, PageAssessment> {
  const resolver = new CanonAuthorityResolver(
    f.db,
    pages.map((p) => p.relPath),
  );
  const out = new Map<string, PageAssessment>();
  for (const page of pages) {
    const evidence = assessLivePageEvidence(f.db, page, resolver);
    const derivable =
      evidence.admitted &&
      sourceEventsAllowed(f.db, evidence.sourceIds, { owner: true, purpose: "derive" });
    out.set(page.relPath, { evidence, derivable });
  }
  return out;
}

function assertExactWalkParity(f: CanonFixture, pages: readonly CanonPage[]): Map<string, PageAssessment> {
  const bulk = assessWalkEvidence(f.db, pages);
  const single = singlePageAssess(f, pages);
  expect(bulk.size).toBe(single.size);
  for (const page of pages) {
    expect(bulk.get(page.relPath)).toEqual(single.get(page.relPath));
  }
  return bulk;
}

describe("assessWalkEvidence bulk parity and fast-path invalidation", () => {
  test("matches single-page assessment across admitted, purged, deleted, self-origin, unrecorded, inactive, and grant-restricted pages", async () => {
    const f = createFixture();

    // 1. Active full-policy grant with an admitted v1 page.
    const activeKey = ulid();
    registerConnection(f.db, "fixture", activeKey);
    setSourceGrant(f.db, {
      source_key: activeKey,
      expected_revision: 0,
      operation_id: "walk-active-init",
      policy: FULL_POLICY,
    });
    const activeCap = accept(
      f.db,
      { ...validEvent(), connector_id: "fixture", source_record_id: "rec-active", text: "Active admitted record." },
      { source: { source_key: activeKey, expected_revision: 1 } },
    );
    if (activeCap.status !== "stored") throw new Error("active event not stored");
    const activeReceipt = write(
      f.io,
      await storeClaim(f.db, activeCap.event.event_id, {
        target: "facts/active-page",
        subject: "topic:active-page",
        predicate: null,
        object: null,
        body: "Active admitted record.",
        frontmatter: { type: "fact", title: "Active Page" },
        producer: "model",
        model_ref: "fixture:synthetic",
      }),
    );

    // 2. Deleted / later-tombstoned event page.
    const deletedCap = accept(
      f.db,
      { ...validEvent(), connector_id: "fixture", source_record_id: "rec-tomb", text: "Will be tombstoned." },
      { source: { source_key: activeKey, expected_revision: 1 } },
    );
    if (deletedCap.status !== "stored") throw new Error("deleted event not stored");
    const deletedReceipt = write(
      f.io,
      await storeClaim(f.db, deletedCap.event.event_id, {
        target: "facts/tombstoned-page",
        subject: "topic:tombstoned-page",
        predicate: null,
        object: null,
        body: "Will be tombstoned.",
        frontmatter: { type: "fact", title: "Tombstoned Page" },
        producer: "model",
        model_ref: "fixture:synthetic",
      }),
    );
    const tombCap = accept(
      f.db,
      {
        ...validEvent(),
        connector_id: "fixture",
        source_record_id: "rec-tomb",
        text: "",
        deleted: true,
        occurred_at: "2026-04-01T10:05:00Z",
        observed_at: "2026-04-01T10:05:01Z",
      },
      { source: { source_key: activeKey, expected_revision: 1 } },
    );
    expect(tombCap.status).toBe("stored");

    // 3. Purged event page (keep original bytes on disk to test stale page referencing purged event).
    const purgedCap = accept(
      f.db,
      { ...validEvent(), connector_id: "fixture", source_record_id: "rec-purge", text: "To be purged." },
      { source: { source_key: activeKey, expected_revision: 1 } },
    );
    if (purgedCap.status !== "stored") throw new Error("purged event not stored");
    const purgedReceipt = write(
      f.io,
      await storeClaim(f.db, purgedCap.event.event_id, {
        target: "facts/purged-page",
        subject: "topic:purged-page",
        predicate: null,
        object: null,
        body: "To be purged.",
        frontmatter: { type: "fact", title: "Purged Page" },
        producer: "model",
        model_ref: "fixture:synthetic",
      }),
    );
    const purgedDiskCopy = readFileSync(join(f.vault, purgedReceipt.page_path), "utf8");
    await runPurge(f.db, f.vault, { event_id: purgedCap.event.event_id }, "purge test");
    // Write back the pre-purge snapshot to verify bulk assess detects missing purged event.
    writeFileSync(join(f.vault, purgedReceipt.page_path), purgedDiskCopy);

    // 4. Non-external (origin === "self") event page.
    // Record a self-origin event by matching an existing assistant output via raw self capture.
    const selfCap = accept(
      f.db,
      { ...validEvent(), connector_id: "fixture", source_record_id: "rec-self", text: "Self origin synthetic text." },
      { source: { source_key: activeKey, expected_revision: 1 } },
    );
    if (selfCap.status !== "stored") throw new Error("self event not stored");
    const selfReceipt = write(
      f.io,
      await storeClaim(f.db, selfCap.event.event_id, {
        target: "facts/self-origin-page",
        subject: "topic:self-origin-page",
        predicate: null,
        object: null,
        body: "Self origin synthetic text.",
        frontmatter: { type: "fact", title: "Self Origin Page" },
        producer: "model",
        model_ref: "fixture:synthetic",
      }),
    );
    // Re-bind the event as origin='self' by recreating with a valid self origin_binding.
    f.db.query("DROP TRIGGER events_identity_update").run();
    const selfRow = f.db
      .query<
        {
          event_id: string;
          content_hash_version: number;
          content_hash: string;
          text_hash: string;
          accepted_at: string;
          origin_binding_kind: string;
        },
        [string]
      >(
        "SELECT event_id, content_hash_version, content_hash, text_hash, accepted_at, origin_binding_kind FROM events WHERE event_id = ?",
      )
      .get(selfCap.event.event_id)!;
    const selfBinding = new Bun.CryptoHasher("sha256")
      .update(
        `kizuki.event-origin-binding/v1\0{"accepted_at":"${selfRow.accepted_at}","content_hash":"${selfRow.content_hash}","content_hash_version":${selfRow.content_hash_version},"event_id":"${selfRow.event_id}","kind":"${selfRow.origin_binding_kind}","native_request_digest":null,"origin":"self","text_hash":"${selfRow.text_hash}"}`,
      )
      .digest("hex");
    f.db
      .query("UPDATE events SET origin = 'self', origin_binding = ? WHERE event_id = ?")
      .run(selfBinding, selfCap.event.event_id);
    // Restore the update immutability trigger so the fast path runs with intact triggers.
    f.db
      .query(
        `CREATE TRIGGER events_identity_update BEFORE UPDATE ON events WHEN
          NEW.origin IS NOT OLD.origin OR NEW.origin_binding_version IS NOT OLD.origin_binding_version
          OR NEW.origin_binding_kind IS NOT OLD.origin_binding_kind OR NEW.origin_binding IS NOT OLD.origin_binding
          OR NEW.accepted_at IS NOT OLD.accepted_at OR NEW.event_id IS NOT OLD.event_id
          OR NEW.content_hash IS NOT OLD.content_hash OR NEW.content_hash_version IS NOT OLD.content_hash_version
          OR NEW.text_hash IS NOT OLD.text_hash
          BEGIN SELECT RAISE(ABORT,'event origin binding is immutable'); END`,
      )
      .run();

    // 5. Unrecorded revision (owner edits recorded page on disk).
    const unrecCap = accept(
      f.db,
      { ...validEvent(), connector_id: "fixture", source_record_id: "rec-unrec", text: "Will be edited." },
      { source: { source_key: activeKey, expected_revision: 1 } },
    );
    if (unrecCap.status !== "stored") throw new Error("unrec event not stored");
    const unrecReceipt = write(
      f.io,
      await storeClaim(f.db, unrecCap.event.event_id, {
        target: "facts/unrecorded-page",
        subject: "topic:unrecorded-page",
        predicate: null,
        object: null,
        body: "Will be edited.",
        frontmatter: { type: "fact", title: "Unrecorded Page" },
        producer: "model",
        model_ref: "fixture:synthetic",
      }),
    );
    const unrecPath = join(f.vault, unrecReceipt.page_path);
    writeFileSync(unrecPath, readFileSync(unrecPath, "utf8") + "\nUnrecorded manual edit.\n");

    // 6. Paused/narrowed grant (derive purpose removed after capture).
    const pausedKey = ulid();
    registerConnection(f.db, "fixture", pausedKey);
    setSourceGrant(f.db, {
      source_key: pausedKey,
      expected_revision: 0,
      operation_id: "walk-paused-init",
      policy: FULL_POLICY,
    });
    const pausedCap = accept(
      f.db,
      { ...validEvent(), connector_id: "fixture", source_record_id: "rec-paused", text: "Paused grant fact." },
      { source: { source_key: pausedKey, expected_revision: 1 } },
    );
    if (pausedCap.status !== "stored") throw new Error("paused event not stored");
    const pausedReceipt = write(
      f.io,
      await storeClaim(f.db, pausedCap.event.event_id, {
        target: "facts/paused-grant-page",
        subject: "topic:paused-grant-page",
        predicate: null,
        object: null,
        body: "Paused grant fact.",
        frontmatter: { type: "fact", title: "Paused Grant Page" },
        producer: "model",
        model_ref: "fixture:synthetic",
      }),
    );
    setSourceGrant(f.db, {
      source_key: pausedKey,
      expected_revision: 1,
      operation_id: "walk-paused-narrow",
      policy: { ...FULL_POLICY, purposes: ["capture", "recall"] },
    });

    // 7. Revoked grant (denied status).
    const revokedKey = ulid();
    registerConnection(f.db, "fixture", revokedKey);
    setSourceGrant(f.db, {
      source_key: revokedKey,
      expected_revision: 0,
      operation_id: "walk-revoked-init",
      policy: FULL_POLICY,
    });
    const revokedCap = accept(
      f.db,
      { ...validEvent(), connector_id: "fixture", source_record_id: "rec-revoked", text: "Revoked grant fact." },
      { source: { source_key: revokedKey, expected_revision: 1 } },
    );
    if (revokedCap.status !== "stored") throw new Error("revoked event not stored");
    const revokedReceipt = write(
      f.io,
      await storeClaim(f.db, revokedCap.event.event_id, {
        target: "facts/revoked-grant-page",
        subject: "topic:revoked-grant-page",
        predicate: null,
        object: null,
        body: "Revoked grant fact.",
        frontmatter: { type: "fact", title: "Revoked Grant Page" },
        producer: "model",
        model_ref: "fixture:synthetic",
      }),
    );
    revokeSourceGrant(f.db, {
      source_key: revokedKey,
      expected_revision: 1,
      operation_id: "walk-revoked-deny",
    });

    // 8. Attachment-restricted grant: two events (one without attachments, one with an attachment).
    const attKey = ulid();
    registerConnection(f.db, "fixture", attKey);
    setSourceGrant(f.db, {
      source_key: attKey,
      expected_revision: 0,
      operation_id: "walk-att-init",
      policy: FULL_POLICY,
    });
    const noAttCap = accept(
      f.db,
      { ...validEvent(), connector_id: "fixture", source_record_id: "rec-no-att", text: "Plain text only.", attachments: [] },
      { source: { source_key: attKey, expected_revision: 1 } },
    );
    const withAttCap = accept(
      f.db,
      {
        ...validEvent(),
        connector_id: "fixture",
        source_record_id: "rec-with-att",
        text: "Includes attachment.",
        attachments: [{ attachment_id: "att-pdf", media_type: "application/pdf", byte_size: 42 }],
      },
      { source: { source_key: attKey, expected_revision: 1 } },
    );
    if (noAttCap.status !== "stored" || withAttCap.status !== "stored") {
      throw new Error("attachment test events not stored");
    }
    const noAttReceipt = write(
      f.io,
      await storeClaim(f.db, noAttCap.event.event_id, {
        target: "facts/att-clean-page",
        subject: "topic:att-clean-page",
        predicate: null,
        object: null,
        body: "Plain text only.",
        frontmatter: { type: "fact", title: "Att Clean Page" },
        producer: "model",
        model_ref: "fixture:synthetic",
      }),
    );
    const withAttReceipt = write(
      f.io,
      await storeClaim(f.db, withAttCap.event.event_id, {
        target: "facts/att-blocked-page",
        subject: "topic:att-blocked-page",
        predicate: null,
        object: null,
        body: "Includes attachment.",
        frontmatter: { type: "fact", title: "Att Blocked Page" },
        producer: "model",
        model_ref: "fixture:synthetic",
      }),
    );
    setSourceGrant(f.db, {
      source_key: attKey,
      expected_revision: 1,
      operation_id: "walk-att-restrict",
      policy: { ...FULL_POLICY, allowed_fields: ["text", "subjects", "metadata"] },
    });

    // 9. World canon v2 page.
    const world = await worldFixture(f.db, { floor: "private" });
    const worldClaims = world.claims.map((id) => getClaim(f.db, id)!);
    const worldPath = worldCanonPath(worldClaimHandle(f.db, worldClaims[0]!.claim_id)!);
    const worldReceipt = applyCanonWrite(
      f.io,
      worldClaims,
      { action: "create", rel_path: worldPath },
      { writer: "loop", budget: budget() },
    );

    // 10. Inactive (draft) page.
    writeFileSync(
      join(f.vault, "facts", "draft-page.md"),
      serializePage({
        data: {
          id: "fact:draft-page",
          title: "Draft Page",
          type: "fact",
          status: "draft",
          sensitivity: "private",
          taint: "quoted",
          sources: [activeCap.event.event_id],
        },
        body: "Draft body.",
      }),
    );

    const pages = listCanonPages(f.vault);
    const bulk = assertExactWalkParity(f, pages);

    // Check every expected outcome explicitly.
    expect(bulk.get(activeReceipt.page_path)).toMatchObject({ evidence: { admitted: true }, derivable: true });
    expect(bulk.get(deletedReceipt.page_path)).toEqual({
      evidence: { admitted: false, reason: "sources_unavailable" },
      derivable: false,
    });
    expect(bulk.get(purgedReceipt.page_path)).toEqual({
      evidence: { admitted: false, reason: "sources_unavailable" },
      derivable: false,
    });
    expect(bulk.get(selfReceipt.page_path)).toEqual({
      evidence: { admitted: false, reason: "sources_unavailable" },
      derivable: false,
    });
    expect(bulk.get(unrecReceipt.page_path)).toEqual({
      evidence: { admitted: false, reason: "revision_unrecorded" },
      derivable: false,
    });
    expect(bulk.get(pausedReceipt.page_path)).toMatchObject({ evidence: { admitted: true }, derivable: false });
    expect(bulk.get(revokedReceipt.page_path)).toMatchObject({ evidence: { admitted: true }, derivable: false });
    expect(bulk.get(noAttReceipt.page_path)).toMatchObject({ evidence: { admitted: true }, derivable: true });
    expect(bulk.get(withAttReceipt.page_path)).toMatchObject({ evidence: { admitted: true }, derivable: false });
    expect(bulk.get(worldPath)).toMatchObject({ evidence: { admitted: true }, derivable: true });
    expect(bulk.get("facts/draft-page.md")).toEqual({
      evidence: { admitted: false, reason: "inactive" },
      derivable: false,
    });

    // Verify getWorldCanonReceipts bulk parity against getWorldCanonReceipt.
    const bulkReceipts = getWorldCanonReceipts(f.db, [
      worldReceipt.receipt_id,
      activeReceipt.receipt_id,
      "01NONEXISTENTRECEIPTID0000",
    ]);
    expect(bulkReceipts.size).toBe(1);
    expect(bulkReceipts.get(worldReceipt.receipt_id)).toEqual(
      getWorldCanonReceipt(f.db, worldReceipt.receipt_id)!,
    );

    // Now revoke the world page's source grant and verify parity flips world page to unadmitted.
    revokeSourceGrant(f.db, {
      source_key: world.sourceKey,
      expected_revision: 1,
      operation_id: "walk-world-revoke",
    });
    const afterRevoke = assertExactWalkParity(f, pages);
    expect(afterRevoke.get(worldPath)).toEqual({
      evidence: { admitted: false, reason: "sources_unavailable" },
      derivable: false,
    });
  });

  test("sourceEventsAllowed owner fast-path invalidates immediately on pause, revoke, and resume", () => {
    const f = createFixture();
    const sourceKey = ulid();
    registerConnection(f.db, "fixture", sourceKey);
    setSourceGrant(f.db, {
      source_key: sourceKey,
      expected_revision: 0,
      operation_id: "fast-init",
      policy: FULL_POLICY,
    });
    const capPlain = accept(
      f.db,
      { ...validEvent(), connector_id: "fixture", source_record_id: "fp-plain", text: "Plain text.", attachments: [] },
      { source: { source_key: sourceKey, expected_revision: 1 } },
    );
    const capAtt = accept(
      f.db,
      {
        ...validEvent(),
        connector_id: "fixture",
        source_record_id: "fp-att",
        text: "Has attachment.",
        attachments: [{ attachment_id: "att-photo", media_type: "image/png", byte_size: 128 }],
      },
      { source: { source_key: sourceKey, expected_revision: 1 } },
    );
    if (capPlain.status !== "stored" || capAtt.status !== "stored") {
      throw new Error("events not stored");
    }
    const plainId = capPlain.event.event_id;
    const attId = capAtt.event.event_id;

    // Warm owner fast-path cache.
    expect(sourceEventsAllowed(f.db, [plainId, attId], { owner: true, purpose: "derive" })).toBe(true);
    expect(sourceEventsAllowed(f.db, [plainId], { owner: true, purpose: "recall" })).toBe(true);
    expect(sourceEventsAllowed(f.db, ["01MISSINGEVENTID0000000000"], { owner: true, purpose: "derive" })).toBe(false);

    // Pause derive purpose: cache must invalidate immediately.
    setSourceGrant(f.db, {
      source_key: sourceKey,
      expected_revision: 1,
      operation_id: "fast-pause-derive",
      policy: { ...FULL_POLICY, purposes: ["capture", "recall"] },
    });
    expect(sourceEventsAllowed(f.db, [plainId], { owner: true, purpose: "derive" })).toBe(false);
    expect(sourceEventsAllowed(f.db, [plainId], { owner: true, purpose: "recall" })).toBe(true);

    // Resume derive but restrict attachments field.
    setSourceGrant(f.db, {
      source_key: sourceKey,
      expected_revision: 2,
      operation_id: "fast-restrict-att",
      policy: { ...FULL_POLICY, allowed_fields: ["text", "subjects", "metadata"] },
    });
    expect(sourceEventsAllowed(f.db, [plainId], { owner: true, purpose: "derive" })).toBe(true);
    expect(sourceEventsAllowed(f.db, [attId], { owner: true, purpose: "derive" })).toBe(false);
    expect(sourceEventsAllowed(f.db, [plainId, attId], { owner: true, purpose: "derive" })).toBe(false);

    // Restore attachments field.
    setSourceGrant(f.db, {
      source_key: sourceKey,
      expected_revision: 3,
      operation_id: "fast-restore-all",
      policy: FULL_POLICY,
    });
    expect(sourceEventsAllowed(f.db, [plainId, attId], { owner: true, purpose: "derive" })).toBe(true);

    // Revoke grant completely: both recall and derive must deny.
    revokeSourceGrant(f.db, {
      source_key: sourceKey,
      expected_revision: 4,
      operation_id: "fast-revoke",
    });
    expect(sourceEventsAllowed(f.db, [plainId], { owner: true, purpose: "derive" })).toBe(false);
    expect(sourceEventsAllowed(f.db, [plainId], { owner: true, purpose: "recall" })).toBe(false);
  });

  test("full-walk snapshot cache (>400 pages) matches single-page and invalidates on write", async () => {
    const f = createFixture();
    const sourceKey = ulid();
    registerConnection(f.db, "fixture", sourceKey);
    setSourceGrant(f.db, {
      source_key: sourceKey,
      expected_revision: 0,
      operation_id: "full-walk-init",
      policy: FULL_POLICY,
    });
    const cap = accept(
      f.db,
      { ...validEvent(), connector_id: "fixture", source_record_id: "fw-1", text: "Shared walk source." },
      { source: { source_key: sourceKey, expected_revision: 1 } },
    );
    if (cap.status !== "stored") throw new Error("event not stored");
    const rec = write(
      f.io,
      await storeClaim(f.db, cap.event.event_id, {
        target: "facts/fw-primary",
        subject: "topic:fw-primary",
        predicate: null,
        object: null,
        body: "Shared walk source.",
        frontmatter: { type: "fact", title: "FW Primary" },
        producer: "model",
        model_ref: "fixture:synthetic",
      }),
    );
    const world = await worldFixture(f.db, { floor: "private" });
    const worldClaims = world.claims.map((id) => getClaim(f.db, id)!);
    const worldPath = worldCanonPath(worldClaimHandle(f.db, worldClaims[0]!.claim_id)!);
    applyCanonWrite(
      f.io,
      worldClaims,
      { action: "create", rel_path: worldPath },
      { writer: "loop", budget: budget() },
    );

    const realPages = listCanonPages(f.vault);
    // Pad walk above WALK_FLAT_RECEIPT_THRESHOLD (400) with synthetic unrecorded pages to exercise full-walk flat scans + snapshot cache.
    const syntheticPages: CanonPage[] = [];
    for (let i = 0; i < 410; i += 1) {
      syntheticPages.push({
        id: `fact:synth-${i}`,
        path: join(f.vault, `facts/synth-${i}.md`),
        relPath: `facts/synth-${i}.md`,
        data: {
          id: `fact:synth-${i}`,
          title: `Synth ${i}`,
          type: "fact",
          status: "active",
          sensitivity: "private",
          taint: "quoted",
          sources: [cap.event.event_id],
        },
        body: `Synthetic ${i}`,
        contentHash: "a".repeat(64),
      });
    }
    const walkPages = [...realPages, ...syntheticPages];

    // First call (cold full-walk) and second call (warm snapshot cache) must agree identically.
    const cold = assessWalkEvidence(f.db, walkPages);
    const warm = assessWalkEvidence(f.db, walkPages);
    expect(cold.get(rec.page_path)).toMatchObject({ evidence: { admitted: true }, derivable: true });
    expect(cold.get(worldPath)).toMatchObject({ evidence: { admitted: true }, derivable: true });
    expect(cold.get("facts/synth-0.md")).toEqual({
      evidence: { admitted: false, reason: "revision_unrecorded" },
      derivable: false,
    });
    expect(warm.get(rec.page_path)).toEqual(cold.get(rec.page_path));
    expect(warm.get(worldPath)).toEqual(cold.get(worldPath));
    expect(warm.get("facts/synth-0.md")).toEqual(cold.get("facts/synth-0.md"));

    // Mutate DB (pause derive on v1 grant + supersede one world claim) and verify snapshot cache invalidates.
    setSourceGrant(f.db, {
      source_key: sourceKey,
      expected_revision: 1,
      operation_id: "full-walk-pause",
      policy: { ...FULL_POLICY, purposes: ["capture", "recall"] },
    });
    f.db.query("UPDATE claims SET status = 'superseded' WHERE claim_id = ?").run(world.claims[0]!);

    const afterMutation = assessWalkEvidence(f.db, walkPages);
    expect(afterMutation.get(rec.page_path)).toMatchObject({ evidence: { admitted: true }, derivable: false });
    expect(afterMutation.get(worldPath)).toEqual({
      evidence: { admitted: false, reason: "sources_unavailable" },
      derivable: false,
    });
    // Verify exact parity with single-page checks on real pages.
    assertExactWalkParity(f, realPages);
  });

  test("unmanaged epoch-zero vault admits recorded v1 pages with bulk parity", async () => {
    const f = createFixture();
    const evId = putEvent(f.db, { text: "Epoch zero record." });
    const rec = write(
      f.io,
      await storeClaim(f.db, evId, {
        target: "facts/epoch-zero",
        subject: "topic:epoch-zero",
        predicate: null,
        object: null,
        body: "Epoch zero record.",
        frontmatter: { type: "fact", title: "Epoch Zero" },
        producer: "model",
        model_ref: "fixture:synthetic",
      }),
    );
    const pages = listCanonPages(f.vault);
    const bulk = assertExactWalkParity(f, pages);
    expect(bulk.get(rec.page_path)).toMatchObject({ evidence: { admitted: true }, derivable: true });
  });

  test("purpose-aware assessWalkEvidence distinguishes recall-only grants from derive and keeps owner caches fresh", async () => {
    const f = createFixture();
    const sourceKey = ulid();
    registerConnection(f.db, "fixture", sourceKey);
    setSourceGrant(f.db, {
      source_key: sourceKey,
      expected_revision: 0,
      operation_id: "recall-only-setup",
      policy: FULL_POLICY,
    });
    const cap = accept(
      f.db,
      { ...validEvent(), connector_id: "fixture", source_record_id: "ro-1", text: "Recall-only evidence." },
      { source: { source_key: sourceKey, expected_revision: 1 } },
    );
    expect(cap.status).toBe("stored");
    if (cap.status !== "stored") throw new Error("expected stored");
    const rec = write(
      f.io,
      await storeClaim(f.db, cap.event.event_id, {
        target: "facts/recall-only",
        subject: "topic:recall-only",
        predicate: null,
        object: null,
        body: "Recall-only evidence.",
        frontmatter: { type: "fact", title: "Recall Only" },
        producer: "model",
        model_ref: "fixture:synthetic",
      }),
    );
    // Narrow grant to recall-only (drop derive).
    setSourceGrant(f.db, {
      source_key: sourceKey,
      expected_revision: 1,
      operation_id: "recall-only-narrow",
      policy: { ...FULL_POLICY, purposes: ["capture", "recall"] },
    });

    const pages = listCanonPages(f.vault);
    const deriveWalk = assessWalkEvidence(f.db, pages, "derive");
    const recallWalk = assessWalkEvidence(f.db, pages, "recall");
    expect(deriveWalk.get(rec.page_path)).toMatchObject({ evidence: { admitted: true }, derivable: false });
    expect(recallWalk.get(rec.page_path)).toMatchObject({ evidence: { admitted: true }, derivable: true });

    const ctx = { db: f.db, vaultPath: f.vault, principal: OWNER };
    const h1 = serveHealth(ctx);
    expect(h1.data?.pages.servable).toBe(1);
    const dom1 = collectRetrievalDomain(ctx, { scope: "canon", ceiling: "private" }, { canon: 4096 });
    expect(dom1.unavailable).toBe(false);
    expect(dom1.documents.map((d) => d.doc_id)).toEqual([`page:${pages[0]!.id}`]);

    // Revoke the source grant and verify both owner health and owner retrieval-domain caches invalidate immediately.
    revokeSourceGrant(f.db, {
      source_key: sourceKey,
      expected_revision: 2,
      operation_id: "recall-only-revoke",
    });
    const h2 = serveHealth(ctx);
    expect(h2.data?.pages.servable).toBe(0);
    const dom2 = collectRetrievalDomain(ctx, { scope: "canon", ceiling: "private" }, { canon: 4096 });
    expect(dom2.documents).toEqual([]);
  });

  test("serveEntities owner batch path (>64 entity pages) preserves limit, order, and withheld counts", async () => {
    const f = createFixture();
    const evId = putEvent(f.db, { text: "Entity roster source." });
    for (let i = 0; i < 68; i += 1) {
      const tag = String(i).padStart(3, "0");
      write(
        f.io,
        await storeClaim(f.db, evId, {
          target: `people/member-${tag}`,
          subject: `person:member-${tag}`,
          predicate: null,
          object: null,
          body: `Member ${tag} profile.`,
          frontmatter: { type: "person", title: `Member ${tag}` },
          producer: "model",
          model_ref: "fixture:synthetic",
        }),
      );
    }
    // Add one unrecorded person page on disk to verify withheld accounting in owner batch mode.
    const unrecordedPath = join(f.vault, "people/unrecorded-member.md");
    writeFileSync(
      unrecordedPath,
      serializePage({
        data: {
          id: "person:unrecorded",
          title: "Member 999 Unrecorded",
          type: "person",
          status: "active",
          sensitivity: "private",
          taint: "quoted",
          sources: [evId],
        },
        body: "Unrecorded body.\n",
      }),
    );

    const ctx = { db: f.db, vaultPath: f.vault, principal: OWNER };
    const result = serveEntities(ctx, { type: "person", limit: 50 });
    expect(result.canon).toHaveLength(50);
    expect(result.canon[0]?.title).toBe("Member 000");
    expect(result.canon[49]?.title).toBe("Member 049");
    expect(result.denied).toEqual([{ reason: "held", count: 1 }]);
    const health = serveHealth(ctx);
    expect(health.data?.pages.servable).toBe(68);
  });

  test("sourceSensitivity short-circuit preserves full lattice parity and skips lookups once private", () => {
    const f = createFixture();
    const floors: readonly SensitivityHint[] = ["public", "personal", "private"];
    const eventByFloor = new Map<SensitivityHint, string>();

    for (const floor of floors) {
      const key = ulid();
      registerConnection(f.db, "fixture", key);
      setSourceGrant(f.db, {
        source_key: key,
        expected_revision: 0,
        operation_id: `sens-init-${floor}`,
        policy: { ...FULL_POLICY, sensitivity_floor: floor },
      });
      const cap = accept(
        f.db,
        {
          ...validEvent(),
          connector_id: "fixture",
          source_record_id: `sens-rec-${floor}`,
          text: `Record at ${floor}.`,
          sensitivity_hint: floor,
        },
        { source: { source_key: key, expected_revision: 1 } },
      );
      if (cap.status !== "stored") throw new Error(`event not stored for ${floor}`);
      eventByFloor.set(floor, cap.event.event_id);
    }

    const rank: Record<SensitivityHint, number> = { public: 0, personal: 1, private: 2 };
    const maxHint = (a: SensitivityHint, b: SensitivityHint): SensitivityHint =>
      rank[a] >= rank[b] ? a : b;

    // All 3x3 single-source combinations preserve the exact lattice.
    for (const pageSens of floors) {
      for (const grantFloor of floors) {
        let lookups = 0;
        const grantOf = (sourceKey: string) => {
          lookups += 1;
          return inspectSourceGrant(f.db, sourceKey);
        };
        const actual = sourceSensitivity(f.db, [eventByFloor.get(grantFloor)!], pageSens, grantOf);
        expect(actual).toBe(maxHint(pageSens, grantFloor));
        expect(lookups).toBe(pageSens === "private" ? 0 : 1);
      }
    }

    // Multi-source short-circuit stops as soon as floor reaches "private".
    const evPub = eventByFloor.get("public")!;
    const evPer = eventByFloor.get("personal")!;
    const evPriv = eventByFloor.get("private")!;

    let earlyStopLookups = 0;
    const earlyStop = sourceSensitivity(f.db, [evPriv, evPub, evPer], "public", (sourceKey) => {
      earlyStopLookups += 1;
      return inspectSourceGrant(f.db, sourceKey);
    });
    expect(earlyStop).toBe("private");
    expect(earlyStopLookups).toBe(1);

    let fullScanLookups = 0;
    const mixedPersonal = sourceSensitivity(f.db, [evPub, evPer], "public", (sourceKey) => {
      fullScanLookups += 1;
      return inspectSourceGrant(f.db, sourceKey);
    });
    expect(mixedPersonal).toBe("personal");
    expect(fullScanLookups).toBe(2);

    let privateEntryLookups = 0;
    const privateEntry = sourceSensitivity(f.db, [evPub, evPer, evPriv], "private", (sourceKey) => {
      privateEntryLookups += 1;
      return inspectSourceGrant(f.db, sourceKey);
    });
    expect(privateEntry).toBe("private");
    expect(privateEntryLookups).toBe(0);
  });

  test("pageDecision preserves recordedTaint quoted parity and world model_inference tightening with walk batch options", async () => {
    const f = createFixture();
    const sourceKey = ulid();
    registerConnection(f.db, "fixture", sourceKey);
    setSourceGrant(f.db, {
      source_key: sourceKey,
      expected_revision: 0,
      operation_id: "taint-parity-init",
      policy: FULL_POLICY,
    });
    const cap = accept(
      f.db,
      { ...validEvent(), connector_id: "fixture", source_record_id: "taint-v1", text: "Model inference quoted text." },
      { source: { source_key: sourceKey, expected_revision: 1 } },
    );
    if (cap.status !== "stored") throw new Error("v1 event not stored");
    const v1QuotedReceipt = write(
      f.io,
      await storeClaim(f.db, cap.event.event_id, {
        target: "topics/model-quoted",
        subject: "topic:model-quoted",
        predicate: null,
        object: null,
        body: "Model inference quoted text.",
        frontmatter: { type: "topic", title: "Model Quoted" },
        taint: "quoted",
        producer: "model",
        model_ref: "fixture:synthetic",
      }),
    );
    const v1CleanReceipt = write(
      f.io,
      await storeClaim(f.db, cap.event.event_id, {
        target: "topics/model-clean",
        subject: "topic:model-clean",
        predicate: null,
        object: null,
        body: "Model inference clean summary.",
        frontmatter: { type: "topic", title: "Model Clean" },
        taint: "clean",
        producer: "model",
        model_ref: "fixture:synthetic",
      }),
    );

    const world = await worldFixture(f.db, { floor: "private" });
    const worldClaims = world.claims.map((id) => getClaim(f.db, id)!);
    const worldPath = worldCanonPath(worldClaimHandle(f.db, worldClaims[0]!.claim_id)!);
    applyCanonWrite(
      f.io,
      worldClaims,
      { action: "create", rel_path: worldPath },
      { writer: "loop", budget: budget() },
    );

    const ctx = { db: f.db, vaultPath: f.vault, principal: OWNER };
    const index = loadCanon(ctx, { read_only: true });
    const v1QuotedPage = index.byPath.get(v1QuotedReceipt.page_path)!;
    const v1CleanPage = index.byPath.get(v1CleanReceipt.page_path)!;
    const worldPage = index.byPath.get(worldPath)!;
    expect(v1QuotedPage.data["taint"]).toBe("quoted");
    expect(v1CleanPage.data["taint"]).toBe("clean");

    const walk = assessWalkEvidence(f.db, [v1QuotedPage, v1CleanPage, worldPage], "recall");
    const baseAccess = createPageReadAccess(index, OWNER.grant);
    const batchAccess: CanonReadAccess = {
      ...baseAccess,
      skipDecisionCache: true,
      evidence: (page, context, historical = false) =>
        !historical ? (walk.get(page.relPath)?.evidence ?? baseAccess.evidence(page, context, historical)) : baseAccess.evidence(page, context, historical),
      preverifiedSourcesAllowed: (page: CanonPage, requestedPurpose: SourcePurpose, historical: boolean) =>
        historical || requestedPurpose !== "recall" ? undefined : walk.get(page.relPath)?.derivable,
    };

    // Default decision and walk-accelerated decision must match identically across quoted v1, clean v1, and world pages.
    for (const page of [v1QuotedPage, v1CleanPage, worldPage]) {
      const baseline = pageDecision(index, OWNER.grant, page);
      const accelerated = pageDecision(index, OWNER.grant, page, batchAccess);
      expect(accelerated).toEqual(baseline);
      expect(accelerated.allow).toBe(true);
    }
    const v1QuotedDecision = pageDecision(index, OWNER.grant, v1QuotedPage, batchAccess);
    const v1CleanDecision = pageDecision(index, OWNER.grant, v1CleanPage, batchAccess);
    expect(v1QuotedDecision.allow && v1QuotedDecision.taint).toBe("quoted");
    expect(v1CleanDecision.allow && v1CleanDecision.taint).toBe("clean");

    // Even if an earlier typed world model_inference page carried a "clean" stamp in frontmatter,
    // pageSnapshotDecision still tightens served taint to "quoted".
    const syntheticCleanWorldPage: CanonPage = {
      ...worldPage,
      data: { ...worldPage.data, taint: "clean" },
    };
    const tightened = pageSnapshotDecision(ctx, OWNER.grant, syntheticCleanWorldPage, false, batchAccess);
    expect(tightened.allow).toBe(true);
    if (tightened.allow) {
      expect(tightened.taint).toBe("quoted");
    }

    // Revoking the v1 grant denies the page immediately under both baseline and walk-accelerated paths.
    revokeSourceGrant(f.db, {
      source_key: sourceKey,
      expected_revision: 1,
      operation_id: "taint-parity-revoke",
    });
    const walkAfterRevoke = assessWalkEvidence(f.db, [v1QuotedPage], "recall");
    const batchAfterRevoke: CanonReadAccess = {
      ...createPageReadAccess(index, OWNER.grant),
      skipDecisionCache: true,
      evidence: (page, context, historical = false) =>
        !historical ? (walkAfterRevoke.get(page.relPath)?.evidence ?? baseAccess.evidence(page, context, historical)) : baseAccess.evidence(page, context, historical),
      preverifiedSourcesAllowed: (page: CanonPage, requestedPurpose: SourcePurpose, historical: boolean) =>
        historical || requestedPurpose !== "recall" ? undefined : walkAfterRevoke.get(page.relPath)?.derivable,
    };
    expect(pageDecision(index, OWNER.grant, v1QuotedPage, batchAfterRevoke)).toEqual(
      pageDecision(index, OWNER.grant, v1QuotedPage),
    );
    expect(pageDecision(index, OWNER.grant, v1QuotedPage, batchAfterRevoke)).toEqual({
      allow: false,
      reason: "held",
    });
  });

  test("batched assessWalkEvidence catches post-write text and metadata tampering with triggers intact", async () => {
    const f = createFixture();
    const key = ulid();
    registerConnection(f.db, "fixture", key);
    setSourceGrant(f.db, {
      source_key: key,
      expected_revision: 0,
      operation_id: "tamper-init",
      policy: FULL_POLICY,
    });
    const capText = accept(
      f.db,
      { ...validEvent(), connector_id: "fixture", source_record_id: "rec-tamper-text", text: "Original verified text." },
      { source: { source_key: key, expected_revision: 1 } },
    );
    const capMeta = accept(
      f.db,
      {
        ...validEvent(),
        connector_id: "fixture",
        source_record_id: "rec-tamper-meta",
        text: "Original metadata text.",
        metadata: { tag: "clean" },
      },
      { source: { source_key: key, expected_revision: 1 } },
    );
    const capClean = accept(
      f.db,
      { ...validEvent(), connector_id: "fixture", source_record_id: "rec-tamper-clean", text: "Untouched clean fact." },
      { source: { source_key: key, expected_revision: 1 } },
    );
    if (capText.status !== "stored" || capMeta.status !== "stored" || capClean.status !== "stored") {
      throw new Error("events not stored");
    }
    const rText = write(
      f.io,
      await storeClaim(f.db, capText.event.event_id, {
        target: "facts/tamper-text",
        subject: "topic:tamper-text",
        predicate: null,
        object: null,
        body: "Original verified text.",
        frontmatter: { type: "fact", title: "Tamper Text" },
        producer: "model",
        model_ref: "fixture:synthetic",
      }),
    );
    const rMeta = write(
      f.io,
      await storeClaim(f.db, capMeta.event.event_id, {
        target: "facts/tamper-meta",
        subject: "topic:tamper-meta",
        predicate: null,
        object: null,
        body: "Original metadata text.",
        frontmatter: { type: "fact", title: "Tamper Meta" },
        producer: "model",
        model_ref: "fixture:synthetic",
      }),
    );
    const rClean = write(
      f.io,
      await storeClaim(f.db, capClean.event.event_id, {
        target: "facts/tamper-clean",
        subject: "topic:tamper-clean",
        predicate: null,
        object: null,
        body: "Untouched clean fact.",
        frontmatter: { type: "fact", title: "Tamper Clean" },
        producer: "model",
        model_ref: "fixture:synthetic",
      }),
    );

    const pages = listCanonPages(f.vault);
    // Warm cache before tamper: all 3 pages are admitted.
    const before = assessWalkEvidence(f.db, pages, "derive");
    expect(before.get(rText.page_path)?.evidence.admitted).toBe(true);
    expect(before.get(rMeta.page_path)?.evidence.admitted).toBe(true);
    expect(before.get(rClean.page_path)?.evidence.admitted).toBe(true);

    // Mutate mutable columns directly in SQLite (events_identity_update trigger remains intact).
    f.db.query("UPDATE events SET text = 'tampered' WHERE event_id = ?").run(capText.event.event_id);
    f.db.query("UPDATE events SET metadata = '{\"tag\":\"tampered\"}' WHERE event_id = ?").run(capMeta.event.event_id);

    const after = assessWalkEvidence(f.db, pages, "derive");
    expect(after.get(rText.page_path)?.evidence).toEqual({ admitted: false, reason: "sources_unavailable" });
    expect(after.get(rMeta.page_path)?.evidence).toEqual({ admitted: false, reason: "sources_unavailable" });
    expect(after.get(rClean.page_path)?.evidence.admitted).toBe(true);
  });

  test("owner world_view read credits transactional audit writes without invalidating snapshot caches or masking rollbacks", async () => {
    const f = createFixture();
    await worldFixture(f.db, { floor: "private" });
    const ctx = { db: f.db, vaultPath: f.vault, principal: OWNER };
    const netChanges = () =>
      (f.db.query<{ tc: number }, []>("SELECT total_changes() AS tc").get()!.tc) - auditRowChanges(f.db);

    const auditBefore = auditRowChanges(f.db);
    // Warm up namespace and wire refs on the first discovery call.
    const res1 = serveWorldView(ctx, {
      operation: "find_concepts",
      label: "",
      valid: { kind: "all" },
      knownAt: { kind: "current" },
    });
    expect(res1.data && "result" in res1.data && (res1.data.result.status === "current" || res1.data.result.status === "incomplete")).toBe(true);
    expect(auditRowChanges(f.db)).toBeGreaterThan(auditBefore);

    // A pure read-only world_view operation (describe) credits its transactional audit row so netChanges stays flat.
    const netBeforeDescribe = netChanges();
    const auditBeforeDescribe = auditRowChanges(f.db);
    const desc = serveWorldView(ctx, { operation: "describe" });
    expect(desc.data && "result" in desc.data && desc.data.result.status === "current").toBe(true);
    expect(auditRowChanges(f.db)).toBe(auditBeforeDescribe + 1);
    expect(netChanges()).toBe(netBeforeDescribe);

    // Rolled-back transactions never credit auditRowChanges.
    const auditBeforeRollback = auditRowChanges(f.db);
    expect(() =>
      withCommittedAuditChanges(f.db, () =>
        f.db.transaction(() => {
          f.db.query("INSERT INTO agent_audit (audit_id, agent_id, tool, query_shape, served, denied, served_count, denied_count, grant_epoch, at) VALUES (?, 'owner', 'search', '{}', '[]', '[]', 0, 0, NULL, '2026-10-01T00:00:00.000Z')").run(ulid());
          throw new Error("force rollback");
        }).immediate(),
      ),
    ).toThrow("force rollback");
    expect(auditRowChanges(f.db)).toBe(auditBeforeRollback);
  });
});
