import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initAgents } from "../../src/agents";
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
  type SourceGrantPolicy,
} from "../../src/ledger/source-grants";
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
});
