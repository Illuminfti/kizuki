import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { listAudit, setGrant } from "../../src/agents";
import { accept } from "../../src/ledger/ledger";
import { computeOriginBinding } from "../../src/ledger/event-origin-binding";
import { manageDatabaseLifetime } from "../../src/ledger/lifetime";
import { inspectSourceGrant, revokeSourceGrant } from "../../src/ledger/source-grants";
import { insertClaim } from "../../src/claims/store";
import { enrollSource } from "../helpers/world-seed";
import { rebuildDerived } from "../../src/derived";
import { bindServingAudit } from "../../src/serving/audit-capability";
import { serveDeltaDrillDown, serveThreadWindow } from "../../src/serving/delta";
import { serveAttachments } from "../../src/serving/attachments";
import { ServeError } from "../../src/serving/types";
import { computeContentHash, sha256Hex } from "../../src/util/hash";
import { ulid } from "../../src/util/ulid";
import { claimInput } from "../claims/helpers";
import { checkNoninterference, observe } from "../helpers/noninterference";
import { SECRETS } from "../helpers/synthetic-secrets";
import { recordedPage, serveFixture, type Fixture } from "./helpers";
import type { AttachmentRef, SensitivityHint } from "../../src/contracts/event";

interface SeedEvent {
  connector_id?: string;
  source_record_id: string;
  kind?: string;
  occurred_at: string;
  observed_at?: string;
  text: string;
  subject_id?: string;
  sensitivity_hint?: SensitivityHint;
  deleted?: boolean;
  attachments?: AttachmentRef[];
  metadata?: Record<string, unknown>;
  source?: { source_key: string; expected_revision: number };
}

function store(f: Fixture, input: SeedEvent): string {
  const result = accept(
    f.db,
    {
      schema: "kizuki.event/v1",
      connector_id: input.connector_id ?? "fixture.chat",
      source_record_id: input.source_record_id,
      kind: input.kind ?? "message",
      occurred_at: input.occurred_at,
      observed_at: input.observed_at ?? input.occurred_at,
      text: input.text,
      subjects: [{ subject_id: input.subject_id ?? "person:ada", role: "from" }],
      ...(input.sensitivity_hint === undefined ? {} : { sensitivity_hint: input.sensitivity_hint }),
      deleted: input.deleted ?? false,
      attachments: input.attachments ?? [],
      metadata: input.metadata ?? {},
    },
    input.source === undefined ? undefined : { source: input.source },
  );
  if (result.status !== "stored") {
    throw new Error(`expected stored event for ${input.source_record_id}, got ${result.status}`);
  }
  return result.event.event_id;
}

function refusal(run: () => unknown): ServeError {
  try {
    run();
  } catch (error) {
    if (error instanceof ServeError) return error;
    throw error;
  }
  throw new Error("expected ServeError");
}

describe("Composable Delta Drill-Down & Exact-Thread Window", () => {
  let fixture: Fixture;
  let threadEvents: string[];
  let privateMiddleEventId: string;
  let otherThreadEventId: string;
  let sameThreadOtherConnectorId: string;
  let numericChatEventIds: string[];
  let orphanEventId: string;
  let revisedV1Id: string;
  let revisedV2Id: string;
  let hiddenPriorV1Id: string;
  let publicRevV2Id: string;
  let backfillEventId: string;
  let deltaClaimId: string;
  let updatedPageId: string;

  beforeAll(async () => {
    fixture = await serveFixture({ held: false });

    // 5-message exact thread ("thread-alpha") with a private message interspersed at index 2.
    const t0 = store(fixture, {
      source_record_id: "alpha-0",
      occurred_at: "2026-12-10T10:00:00Z",
      text: "Kickoff: let's lock the v2 schema",
      sensitivity_hint: "public",
      metadata: { thread_id: "thread-alpha" },
    });
    const t1 = store(fixture, {
      source_record_id: "alpha-1",
      occurred_at: "2026-12-10T10:05:00Z",
      text: "Uploaded the benchmark chart",
      sensitivity_hint: "public",
      attachments: [
        {
          attachment_id: "bench-png",
          media_type: "image/png",
          filename: "Screenshot-bench-v2.png",
          byte_size: 98_000,
        },
      ],
      metadata: { thread_id: "thread-alpha", caption: "Throughput comparison chart" },
    });
    privateMiddleEventId = store(fixture, {
      source_record_id: "alpha-2-private",
      occurred_at: "2026-12-10T10:07:00Z",
      text: "Private compensation note inside alpha thread",
      sensitivity_hint: "private",
      metadata: { thread_id: "thread-alpha" },
    });
    const t3 = store(fixture, {
      source_record_id: "alpha-3",
      occurred_at: "2026-12-10T10:10:00Z",
      text: "Anchor decision: ship Rust parser by Friday",
      sensitivity_hint: "public",
      metadata: { thread_id: "thread-alpha" },
    });
    const t4 = store(fixture, {
      source_record_id: "alpha-4",
      occurred_at: "2026-12-10T10:15:00Z",
      text: "Follow-up: CI benchmarks are green",
      sensitivity_hint: "public",
      metadata: { thread_id: "thread-alpha" },
    });
    const t5 = store(fixture, {
      source_record_id: "alpha-5",
      occurred_at: "2026-12-10T10:20:00Z",
      text: "Closing thread: release tagged",
      sensitivity_hint: "public",
      metadata: { thread_id: "thread-alpha" },
    });
    threadEvents = [t0, t1, privateMiddleEventId, t3, t4, t5];

    // Noise in another thread in the same connector, plus same thread_id in a different connector.
    otherThreadEventId = store(fixture, {
      source_record_id: "beta-1",
      occurred_at: "2026-12-10T10:09:00Z",
      text: "Unrelated beta thread chatter",
      sensitivity_hint: "public",
      metadata: { thread_id: "thread-beta" },
    });
    sameThreadOtherConnectorId = store(fixture, {
      connector_id: "fixture.other",
      source_record_id: "other-conn-1",
      occurred_at: "2026-12-10T10:11:00Z",
      text: "Same thread name in a different connector",
      sensitivity_hint: "public",
      metadata: { thread_id: "thread-alpha" },
    });

    // Numeric chat_id thread (e.g. Telegram group chat).
    numericChatEventIds = [
      store(fixture, {
        connector_id: "fixture.telegram",
        source_record_id: "tg-1",
        occurred_at: "2026-12-10T11:00:00Z",
        text: "First Telegram message",
        sensitivity_hint: "public",
        metadata: { chat_id: -1001987654321 },
      }),
      store(fixture, {
        connector_id: "fixture.telegram",
        source_record_id: "tg-2",
        occurred_at: "2026-12-10T11:01:00Z",
        text: "Second Telegram message",
        sensitivity_hint: "public",
        metadata: { chat_id: -1001987654321 },
      }),
    ];

    // Standalone event with no thread metadata.
    orphanEventId = store(fixture, {
      source_record_id: "orphan-1",
      occurred_at: "2026-12-10T12:00:00Z",
      text: "Standalone note without thread metadata",
      sensitivity_hint: "public",
      metadata: {},
    });

    // Public-to-public revision: visible predecessor should link cleanly.
    revisedV1Id = store(fixture, {
      source_record_id: "doc-rev-1",
      occurred_at: "2026-12-11T09:00:00Z",
      text: "Draft budget: $10k",
      sensitivity_hint: "public",
      metadata: { conversation_id: "conv-budget" },
    });
    revisedV2Id = store(fixture, {
      source_record_id: "doc-rev-1",
      occurred_at: "2026-12-11T09:05:00Z",
      text: "Final budget: $12k",
      sensitivity_hint: "public",
      metadata: { conversation_id: "conv-budget" },
    });

    // Private-to-public revision: reader-public must NOT see supersedes_event_id of hidden private v1.
    hiddenPriorV1Id = store(fixture, {
      source_record_id: "doc-hidden-prior",
      occurred_at: "2026-12-11T09:10:00Z",
      text: "Private draft with salary numbers",
      sensitivity_hint: "private",
      metadata: { conversation_id: "conv-budget" },
    });
    publicRevV2Id = store(fixture, {
      source_record_id: "doc-hidden-prior",
      occurred_at: "2026-12-11T09:15:00Z",
      text: "Public sanitized summary",
      sensitivity_hint: "public",
      metadata: { conversation_id: "conv-budget" },
    });

    // Historical event backfilled later (occurred_at in 2026-02-28, observed_at in 2026-12-12).
    backfillEventId = store(fixture, {
      connector_id: "fixture.backfill",
      source_record_id: "backfill-old-1",
      occurred_at: "2026-02-28T11:30:00Z",
      observed_at: "2026-12-12T08:00:00Z",
      text: "Backfilled archive email from February",
      sensitivity_hint: "public",
      metadata: { thread_id: "mail:archive-feb" },
    });

    // Live claim asserted in the delta window citing t3.
    const storedClaim = await insertClaim(
      { db: fixture.db },
      claimInput(t3, {
        subject: "person:ada",
        subjects: ["person:ada"],
        predicate: "preference.prefers",
        object: "ship Rust parser by Friday",
        body: "Ada decided to ship the Rust parser by Friday.",
        sensitivity: "public",
        valid_from: "2026-12-10T10:10:00Z",
      }),
    );
    if (storedClaim.outcome !== "stored") throw new Error(`claim failed: ${storedClaim.outcome}`);
    deltaClaimId = storedClaim.claim.claim_id;
    fixture.db
      .query("UPDATE claims SET asserted_at = ? WHERE claim_id = ?")
      .run("2026-12-10T10:12:00Z", deltaClaimId);

    // Updated canon page recorded during the delta window.
    updatedPageId = "fact:rust-parser-plan";
    await recordedPage(
      fixture.db,
      fixture.vaultPath,
      "facts/rust-parser-plan.md",
      {
        id: updatedPageId,
        title: "Rust parser rollout plan",
        type: "fact",
        status: "active",
        sensitivity: "public",
        taint: "clean",
        subjects: ["person:ada"],
        sources: [t3],
      },
      "Ship the Rust parser by Friday with full benchmark parity.",
      [t3],
    );

    rebuildDerived(fixture.db, fixture.vaultPath);
  });

  afterAll(() => {
    fixture.dispose();
  });

  test("serveDeltaDrillDown returns citation-linked events, claims, and canon updates with revision lineage", () => {
    const delta = serveDeltaDrillDown(fixture.owner(), {
      since: "2026-12-10T09:59:00Z",
      until: "2026-12-11T10:00:00Z",
      subject: "person:ada",
      connector_id: "fixture.chat",
    });

    expect(delta.data).toBeDefined();
    const eventIds = delta.data!.events.map((e) => e.event_id);
    // Superseded v1s are excluded; current revisions are surfaced.
    expect(eventIds).not.toContain(revisedV1Id);
    expect(eventIds).not.toContain(hiddenPriorV1Id);
    expect(eventIds).toContain(revisedV2Id);
    expect(eventIds).toContain(publicRevV2Id);
    expect(eventIds).toContain(threadEvents[3]!);
    expect(eventIds).not.toContain(sameThreadOtherConnectorId);

    // Owner sees revision lineage for both revised records.
    const revPublic = delta.data!.events.find((e) => e.event_id === revisedV2Id)!;
    expect(revPublic.change_kind).toBe("revised");
    expect(revPublic.supersedes_event_id).toBe(revisedV1Id);
    expect(revPublic.citation).toBe(`event:${revisedV2Id}`);

    const revHiddenPriorOwner = delta.data!.events.find((e) => e.event_id === publicRevV2Id)!;
    expect(revHiddenPriorOwner.change_kind).toBe("revised");
    expect(revHiddenPriorOwner.supersedes_event_id).toBe(hiddenPriorV1Id);

    // Scoped reader-public sees public revision lineage, NEVER hidden private predecessor!
    const publicDelta = serveDeltaDrillDown(fixture.agent("reader-public"), {
      since: "2026-12-11T08:00:00Z",
      until: "2026-12-11T10:00:00Z",
      connector_id: "fixture.chat",
    });
    const revPublicForAgent = publicDelta.data!.events.find((e) => e.event_id === revisedV2Id)!;
    expect(revPublicForAgent.change_kind).toBe("revised");
    expect(revPublicForAgent.supersedes_event_id).toBe(revisedV1Id);

    const revSanitizedForAgent = publicDelta.data!.events.find((e) => e.event_id === publicRevV2Id)!;
    expect(revSanitizedForAgent.change_kind).toBe("added");
    expect(revSanitizedForAgent.supersedes_event_id).toBeUndefined();
    expect(JSON.stringify(publicDelta)).not.toContain(hiddenPriorV1Id);

    // Claims slice includes the newly asserted claim with citation back to t3.
    expect(delta.data!.claims.map((c) => c.claim_id)).toContain(deltaClaimId);
    const claimEntry = delta.data!.claims.find((c) => c.claim_id === deltaClaimId)!;
    expect(claimEntry.citation).toBe(`claim:${deltaClaimId}`);
    expect(claimEntry.citations).toEqual([`event:${threadEvents[3]!}`]);

    // Summary reports attachments and threads touched in this delta.
    expect(delta.data!.summary.attachments).toBe(1);
    expect(delta.data!.summary.threads).toContain("thread-alpha");
    expect(delta.data!.summary.threads).toContain("conv-budget");
    expect(delta.data!.cursor.watermark).toBeDefined();

    // Canon slice surfaces the recently recorded page when its revision timestamp falls in window.
    const wideDelta = serveDeltaDrillDown(fixture.owner(), {
      since: "2026-01-01T00:00:00Z",
      subject: "person:ada",
      include: ["canon"],
    });
    const pageEntry = wideDelta.data!.canon_updates.find((p) => p.page_id === updatedPageId);
    expect(pageEntry).toBeDefined();
    expect(pageEntry!.citation).toBe(`page:${updatedPageId}`);
    expect(pageEntry!.citations).toEqual([`event:${threadEvents[3]!}`]);
  });

  test("serveDeltaDrillDown supports lossless cursor paging, composable attachment filters, and observed_at backfill tracking", () => {
    // Keyset pagination across thread-alpha.
    const page1 = serveDeltaDrillDown(fixture.owner(), {
      since: "2026-12-10T10:00:00Z",
      until: "2026-12-10T11:00:00Z",
      thread_id: "thread-alpha",
      connector_id: "fixture.chat",
      include: ["events"],
      limit: 3,
    });
    expect(page1.data!.events.map((e) => e.event_id)).toEqual(threadEvents.slice(0, 3));
    expect(page1.data!.cursor.has_more).toBe(true);
    expect(page1.data!.cursor.next_after).toBeDefined();

    const page2 = serveDeltaDrillDown(fixture.owner(), {
      since: "2026-12-10T10:00:00Z",
      until: "2026-12-10T11:00:00Z",
      thread_id: "thread-alpha",
      connector_id: "fixture.chat",
      include: ["events"],
      limit: 3,
      after: page1.data!.cursor.next_after,
    });
    expect(page2.data!.events.map((e) => e.event_id)).toEqual(threadEvents.slice(3, 6));
    expect(page2.data!.cursor.has_more).toBe(false);

    // Composable delta + modality filter.
    const shotsOnly = serveDeltaDrillDown(fixture.owner(), {
      since: "2026-12-10T00:00:00Z",
      until: "2026-12-11T00:00:00Z",
      modality: "screenshot",
      include: ["events"],
    });
    expect(shotsOnly.data!.events.map((e) => e.event_id)).toEqual([threadEvents[1]!]);
    expect(shotsOnly.data!.events[0]!.attachments?.[0]?.filename).toBe("Screenshot-bench-v2.png");

    // Backfill tracking via time_basis: "observed_at" discovers historical Feb event ingested on Dec 12.
    const backfill = serveDeltaDrillDown(fixture.owner(), {
      since: "2026-12-12T00:00:00Z",
      time_basis: "observed_at",
      connector_id: "fixture.backfill",
      include: ["events"],
    });
    expect(backfill.data!.events.map((e) => e.event_id)).toEqual([backfillEventId]);

    // Time-scoped agent ("windowed": 2026-02-28T10:30..13:30) STILL enforces grant window on occurred_at:
    // backfillEventId occurred at 2026-02-28T11:30:00Z (inside grant), while threadEvents occurred in Dec (outside grant)!
    const windowedBackfill = serveDeltaDrillDown(fixture.agent("windowed"), {
      since: "2026-12-10T00:00:00Z",
      time_basis: "observed_at",
      include: ["events"],
    });
    expect(windowedBackfill.data!.events.map((e) => e.event_id)).toEqual([backfillEventId]);
  });

  test("serveThreadWindow centers exact-thread context around an anchor event and isolates other threads/connectors", () => {
    const anchorId = threadEvents[3]!; // alpha-3 (10:10)

    // Owner with before=2, after=2 sees [t1, privateMiddle, anchor(t3), t4, t5] and has_more_before=true (t0).
    const ownerWin = serveThreadWindow(fixture.owner(), {
      anchor_event_id: anchorId,
      before: 2,
      after: 2,
    });
    expect(ownerWin.data?.mode).toBe("anchor_thread");
    expect(ownerWin.data?.thread_id).toBe("thread-alpha");
    expect(ownerWin.data?.connector_id).toBe("fixture.chat");
    expect(ownerWin.data?.has_more_before).toBe(true);
    expect(ownerWin.data?.has_more_after).toBe(false);
    expect(ownerWin.data?.entries.map((e) => [e.event_id, e.position])).toEqual([
      [threadEvents[1]!, "before"],
      [privateMiddleEventId, "before"],
      [anchorId, "anchor"],
      [threadEvents[4]!, "after"],
      [threadEvents[5]!, "after"],
    ]);
    // Unrelated thread-beta and same-name thread in fixture.other are excluded.
    const wire = JSON.stringify(ownerWin);
    expect(wire).not.toContain(otherThreadEventId);
    expect(wire).not.toContain(sameThreadOtherConnectorId);

    // Scoped reader-public with before=2, after=1 skips privateMiddle cleanly and backfills t0 without leaking!
    const publicWin = serveThreadWindow(fixture.agent("reader-public"), {
      anchor_event_id: anchorId,
      before: 2,
      after: 1,
    });
    expect(publicWin.data?.entries.map((e) => [e.event_id, e.position])).toEqual([
      [threadEvents[0]!, "before"],
      [threadEvents[1]!, "before"],
      [anchorId, "anchor"],
      [threadEvents[4]!, "after"],
    ]);
    expect(publicWin.data?.has_more_before).toBe(false);
    expect(publicWin.data?.has_more_after).toBe(true);
    expect(JSON.stringify(publicWin)).not.toContain(privateMiddleEventId);
    expect(JSON.stringify(publicWin)).not.toContain("compensation");

    // Unauthorized anchor fails closed identically to a missing anchor.
    const deniedAnchor = serveThreadWindow(fixture.agent("reader-public"), {
      anchor_event_id: privateMiddleEventId,
      before: 2,
      after: 2,
    });
    expect(deniedAnchor.quoted).toEqual([]);
    expect(deniedAnchor.data).toBeUndefined();
    expect(deniedAnchor.denied).toEqual([]);

    const missingAnchor = serveThreadWindow(fixture.agent("reader-public"), {
      anchor_event_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      before: 2,
      after: 2,
    });
    expect(missingAnchor.quoted).toEqual([]);
    expect(missingAnchor.data).toBeUndefined();

    // Anchor with no thread metadata returns mode="anchor_only".
    const orphanWin = serveThreadWindow(fixture.owner(), {
      anchor_event_id: orphanEventId,
      before: 5,
      after: 5,
    });
    expect(orphanWin.data?.mode).toBe("anchor_only");
    expect(orphanWin.data?.thread_id).toBeNull();
    expect(orphanWin.data?.entries.map((e) => e.event_id)).toEqual([orphanEventId]);
  });

  test("serveThreadWindow named thread_id mode supports numeric chat_id, cursor paging, scrubbing, and refusal guards", async () => {
    // Numeric chat_id lookup ("-1001987654321").
    const tg = serveThreadWindow(fixture.owner(), {
      thread_id: "-1001987654321",
      connector_id: "fixture.telegram",
    });
    expect(tg.data?.mode).toBe("thread");
    expect(tg.data?.entries.map((e) => e.event_id)).toEqual(numericChatEventIds);

    // Paging in thread mode.
    const p1 = serveThreadWindow(fixture.owner(), {
      thread_id: "thread-alpha",
      connector_id: "fixture.chat",
      limit: 2,
    });
    expect(p1.data?.entries.map((e) => e.event_id)).toEqual(threadEvents.slice(0, 2));
    expect(p1.data?.has_more_after).toBe(true);

    const p2 = serveThreadWindow(fixture.owner(), {
      thread_id: "thread-alpha",
      connector_id: "fixture.chat",
      limit: 2,
      cursor: p1.data?.next_after,
    });
    expect(p2.data?.entries.map((e) => e.event_id)).toEqual(threadEvents.slice(2, 4));

    // Refusal guards.
    expect(refusal(() => serveThreadWindow(fixture.owner(), {})).code).toBe("invalid_arguments");
    expect(refusal(() => serveThreadWindow(fixture.owner(), { thread_id: "thread-alpha", before: 2 })).code).toBe("invalid_arguments");
    expect(refusal(() => serveThreadWindow(fixture.owner(), { anchor_event_id: orphanEventId, limit: 5 })).code).toBe("invalid_arguments");
    expect(refusal(() => serveThreadWindow(fixture.agent("search-only"), { thread_id: "thread-alpha" })).code).toBe("tool_not_granted");
    expect(refusal(() => serveDeltaDrillDown(fixture.agent("search-only"), { since: "2026-12-10T00:00:00Z" })).code).toBe("tool_not_granted");

    // Scrubbing & source-grant revocation on delta + thread window.
    const live = await serveFixture({ held: false });
    try {
      const sk = enrollSource(live.db, "fixture.sec", "public");
      const secret = SECRETS["ghp"]!;
      const evId = store(live, {
        connector_id: "fixture.sec",
        source_record_id: "sec-1",
        occurred_at: "2026-12-12T10:00:00Z",
        text: `Token in thread: ${secret.text}`,
        sensitivity_hint: "public",
        metadata: { thread_id: "sec-thread" },
        source: { source_key: sk, expected_revision: 1 },
      });

      // Default deny_classes=["credential"] withholds credential-stamped events outright.
      expect(
        serveDeltaDrillDown(live.agent("reader-public"), {
          since: "2026-12-12T00:00:00Z",
          thread_id: "sec-thread",
        }).data!.events,
      ).toEqual([]);

      // After explicit class opt-in, delta and thread window scrub the credential.
      setGrant(live.db, "reader-public", { deny_classes: [] });

      const deltaAgent = serveDeltaDrillDown(live.agent("reader-public"), {
        since: "2026-12-12T00:00:00Z",
        thread_id: "sec-thread",
      });
      expect(deltaAgent.data!.events.map((e) => e.event_id)).toEqual([evId]);
      expect(JSON.stringify(deltaAgent)).not.toContain(secret.marker);
      expect(deltaAgent.redacted?.api_token).toBeGreaterThan(0);

      const threadAgent = serveThreadWindow(live.agent("reader-public"), {
        anchor_event_id: evId,
      });
      expect(threadAgent.data?.entries.map((e) => e.event_id)).toEqual([evId]);
      expect(JSON.stringify(threadAgent)).not.toContain(secret.marker);

      // Revoking the source grant immediately blocks both drill-downs.
      revokeSourceGrant(live.db, {
        source_key: sk,
        expected_revision: 1,
        operation_id: "sec-revoke",
      });
      expect(serveDeltaDrillDown(live.agent("reader-public"), { since: "2026-12-12T00:00:00Z", thread_id: "sec-thread" }).data!.events).toEqual([]);
      expect(serveThreadWindow(live.agent("reader-public"), { anchor_event_id: evId }).quoted).toEqual([]);
    } finally {
      live.dispose();
    }
  });

  test("raw unscrubbed thread_id filtering oracle is blocked across serveDeltaDrillDown and serveThreadWindow", async () => {
    const live = await serveFixture({ held: false });
    try {
      setGrant(live.db, "reader-public", { deny_classes: [] });
      const secret = SECRETS["ghp"]!;
      const rawSecretThread = `chan-${secret.text}`;
      const agentEvId = store(live, {
        source_record_id: "sec-thread-oracle-1",
        occurred_at: "2026-12-12T10:00:00Z",
        text: "Visible body in secret-named thread",
        sensitivity_hint: "public",
        metadata: { thread_id: rawSecretThread },
      });

      const agent = live.agent("reader-public");
      expect(
        serveDeltaDrillDown(agent, { since: "2026-12-12T00:00:00Z", thread_id: rawSecretThread }).data!.events,
      ).toEqual([]);
      expect(serveThreadWindow(agent, { thread_id: rawSecretThread }).data!.entries).toEqual([]);
      const anchorProbe = serveThreadWindow(agent, {
        anchor_event_id: agentEvId,
        thread_id: rawSecretThread,
      });
      expect(anchorProbe.quoted).toEqual([]);
      expect(anchorProbe.data).toBeUndefined();

      // Owner with active servingSecrets also rejects raw matching on secret-bearing thread_id.
      const ownerNeedle = "ownerdeltatok5511";
      const ownerSecretThread = `chan-${ownerNeedle}`;
      const ownerEvId = store(live, {
        source_record_id: "owner-thread-oracle-1",
        occurred_at: "2026-12-12T10:05:00Z",
        text: "Owner secret thread note",
        sensitivity_hint: "public",
        metadata: { thread_id: ownerSecretThread },
      });

      const ownerClean = live.owner();
      expect(
        serveDeltaDrillDown(ownerClean, { since: "2026-12-12T00:00:00Z", thread_id: ownerSecretThread }).data!.events.map(
          (e) => e.event_id,
        ),
      ).toEqual([ownerEvId]);

      const ownerWithSecret = { ...live.owner(), servingSecrets: [ownerNeedle] };
      expect(
        serveDeltaDrillDown(ownerWithSecret, { since: "2026-12-12T00:00:00Z", thread_id: ownerSecretThread }).data!
          .events,
      ).toEqual([]);
      expect(serveThreadWindow(ownerWithSecret, { thread_id: ownerSecretThread }).data!.entries).toEqual([]);
      const ownerAnchorProbe = serveThreadWindow(ownerWithSecret, {
        anchor_event_id: ownerEvId,
        thread_id: ownerSecretThread,
      });
      expect(ownerAnchorProbe.quoted).toEqual([]);
      expect(ownerAnchorProbe.data).toBeUndefined();
    } finally {
      live.dispose();
    }
  });

  test("serveThreadWindow anchor resolution has zero existence oracle across hidden/over-ceiling/denied anchors and aligns until exclusivity", async () => {
    const live = await serveFixture({ held: false });
    try {
      const publicSource = enrollSource(live.db, "fixture.win", "public");
      const revokedSource = enrollSource(live.db, "fixture.win.revoked", "public");

      const visibleAnchorId = store(live, {
        connector_id: "fixture.win",
        source_record_id: "win-vis-1",
        occurred_at: "2026-12-10T10:00:00Z",
        text: "Visible anchor message",
        sensitivity_hint: "public",
        metadata: { thread_id: "win-thread" },
        source: { source_key: publicSource, expected_revision: 1 },
      });
      const privateAnchorId = store(live, {
        connector_id: "fixture.win",
        source_record_id: "win-priv-1",
        occurred_at: "2026-12-10T10:01:00Z",
        text: "Private anchor message",
        sensitivity_hint: "private",
        metadata: { thread_id: "win-thread" },
        source: { source_key: publicSource, expected_revision: 1 },
      });
      const credAnchorId = store(live, {
        connector_id: "fixture.win",
        source_record_id: "win-cred-1",
        occurred_at: "2026-12-10T10:02:00Z",
        text: `Anchor with ${SECRETS["sk"]!.text}`,
        sensitivity_hint: "public",
        metadata: { thread_id: "win-thread" },
        source: { source_key: publicSource, expected_revision: 1 },
      });
      const revokedAnchorId = store(live, {
        connector_id: "fixture.win.revoked",
        source_record_id: "win-rev-1",
        occurred_at: "2026-12-10T10:03:00Z",
        text: "Revoked source anchor",
        sensitivity_hint: "public",
        metadata: { thread_id: "win-thread" },
        source: { source_key: revokedSource, expected_revision: 1 },
      });
      revokeSourceGrant(live.db, {
        source_key: revokedSource,
        expected_revision: 1,
        operation_id: "win-revoke-anchor",
      });
      const graceAnchorId = store(live, {
        connector_id: "fixture.win",
        source_record_id: "win-grace-1",
        occurred_at: "2026-12-10T10:04:00Z",
        text: "Grace subject anchor",
        subject_id: "person:grace",
        sensitivity_hint: "public",
        metadata: { thread_id: "win-thread" },
        source: { source_key: publicSource, expected_revision: 1 },
      });

      const missingId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
      const pubCtx = live.agent("reader-public");

      // Warm once so prepared statements / table checks are steady.
      await observe(pubCtx, {
        name: "warm",
        run: (ctx) => serveThreadWindow(ctx, { anchor_event_id: missingId }),
      });

      const missingObs = await observe(pubCtx, {
        name: "missing",
        run: (ctx) => serveThreadWindow(ctx, { anchor_event_id: missingId }),
      });
      for (const [label, hiddenId] of [
        ["over-ceiling private", privateAnchorId],
        ["class-denied credential", credAnchorId],
        ["revoked source", revokedAnchorId],
      ] as const) {
        const obs = await observe(pubCtx, {
          name: label,
          run: (ctx) => serveThreadWindow(ctx, { anchor_event_id: hiddenId }),
        });
        expect(obs.bytes).toBe(missingObs.bytes);
        expect(obs.error).toEqual(missingObs.error);
        expect(obs.stats).toEqual(missingObs.stats);
      }

      // Subject-scoped grant: wrong-subject anchor executes identical statements and returns 0 rows vs missing.
      const subCtx = live.agent("subjected");
      await observe(subCtx, {
        name: "warm-sub",
        run: (ctx) => serveThreadWindow(ctx, { anchor_event_id: missingId }),
      });
      const subMissing = await observe(subCtx, {
        name: "sub-missing",
        run: (ctx) => serveThreadWindow(ctx, { anchor_event_id: missingId }),
      });
      const subHidden = await observe(subCtx, {
        name: "sub-grace",
        run: (ctx) => serveThreadWindow(ctx, { anchor_event_id: graceAnchorId }),
      });
      expect(subHidden.bytes).toBe(subMissing.bytes);
      expect(subHidden.stats).toEqual(subMissing.stats);

      // Exclusive `until`: anchor with `occurred_at === until` is excluded for BOTH owner and non-owner,
      // and non-owner work counters match a missing anchor!
      const ownerAtUntil = serveThreadWindow(live.owner(), {
        anchor_event_id: visibleAnchorId,
        until: "2026-12-10T10:00:00Z",
      });
      expect(ownerAtUntil.quoted).toEqual([]);
      expect(ownerAtUntil.data).toBeUndefined();

      const missingWithUntil = await observe(pubCtx, {
        name: "missing-until",
        run: (ctx) =>
          serveThreadWindow(ctx, {
            anchor_event_id: missingId,
            until: "2026-12-10T10:00:00Z",
          }),
      });
      const visibleAtUntil = await observe(pubCtx, {
        name: "visible-at-until",
        run: (ctx) =>
          serveThreadWindow(ctx, {
            anchor_event_id: visibleAnchorId,
            until: "2026-12-10T10:00:00Z",
          }),
      });
      expect(visibleAtUntil.bytes).toBe(missingWithUntil.bytes);
      expect(visibleAtUntil.stats).toEqual(missingWithUntil.stats);

      // Selection predicate: unselected anchor is indistinguishable from missing anchor.
      const selCtx = {
        ...pubCtx,
        selection: { source: { sourceKey: null, captureEventId: missingId } },
      };
      const selMissing = await observe(selCtx, {
        name: "sel-missing",
        run: (ctx) => serveThreadWindow(ctx, { anchor_event_id: missingId }),
      });
      const selUnselected = await observe(selCtx, {
        name: "sel-unselected",
        run: (ctx) => serveThreadWindow(ctx, { anchor_event_id: visibleAnchorId }),
      });
      expect(selUnselected.bytes).toBe(selMissing.bytes);
      expect(selUnselected.stats).toEqual(selMissing.stats);
    } finally {
      live.dispose();
    }
  });

  test("serveDeltaDrillDown closes hidden claim lineage oracle, cross-source lineage confusion, instant-pair ordering, lineage auditing/revalidation, and malformed claims.subjects", async () => {
    const live = await serveFixture({ held: false });
    try {
      // 1. Cross-source lineage isolation: two distinct enrolled sources sharing connector_id + source_record_id.
      const skA = enrollSource(live.db, "fixture.shared", "public");
      const skB = enrollSource(live.db, "fixture.shared", "public");
      const evSourceA = store(live, {
        connector_id: "fixture.shared",
        source_record_id: "shared-rec-1",
        occurred_at: "2026-12-11T09:00:00Z",
        text: "Source A initial record",
        sensitivity_hint: "public",
        source: { source_key: skA, expected_revision: 1 },
      });
      const evSourceB1 = store(live, {
        connector_id: "fixture.shared",
        source_record_id: "shared-rec-1",
        occurred_at: "2026-12-11T09:05:00Z",
        text: "Source B initial record",
        sensitivity_hint: "public",
        source: { source_key: skB, expected_revision: 1 },
      });

      const beforeBEdit = serveDeltaDrillDown(live.agent("reader-public"), {
        since: "2026-12-11T08:00:00Z",
        connector_id: "fixture.shared",
        include: ["events"],
      });
      const entryA = beforeBEdit.data!.events.find((e) => e.event_id === evSourceA)!;
      const entryB1 = beforeBEdit.data!.events.find((e) => e.event_id === evSourceB1)!;
      expect(entryA.change_kind).toBe("added");
      expect(entryB1.change_kind).toBe("added");
      expect(entryB1.supersedes_event_id).toBeUndefined();

      // Now edit source B's record -> supersedes evSourceB1 (never evSourceA).
      const evSourceB2 = store(live, {
        connector_id: "fixture.shared",
        source_record_id: "shared-rec-1",
        occurred_at: "2026-12-11T09:10:00Z",
        text: "Source B revised record",
        sensitivity_hint: "public",
        source: { source_key: skB, expected_revision: 1 },
      });
      const afterBEdit = serveDeltaDrillDown(live.agent("reader-public"), {
        since: "2026-12-11T08:00:00Z",
        connector_id: "fixture.shared",
        include: ["events"],
      });
      const entryB2 = afterBEdit.data!.events.find((e) => e.event_id === evSourceB2)!;
      expect(entryB2.change_kind).toBe("revised");
      expect(entryB2.supersedes_event_id).toBe(evSourceB1);

      // 2. Instant-pair ordering in `findVisiblePredecessors` with offset timestamps where lexical order disagrees.
      const tzSource = enrollSource(live.db, "fixture.tz", "public");
      const tzGrant = inspectSourceGrant(live.db, tzSource)!;
      const insertWithAcceptedAt = (text: string, occurredAt: string, acceptedAt: string): string => {
        const eventId = ulid();
        const input = {
          schema: "kizuki.event/v1" as const,
          connector_id: "fixture.tz",
          source_record_id: "tz-rec-1",
          kind: "message",
          occurred_at: occurredAt,
          observed_at: occurredAt,
          text,
          subjects: [{ subject_id: "person:ada", role: "from" as const }],
          sensitivity_hint: "public" as const,
          deleted: false,
          attachments: [],
          metadata: {},
        };
        const contentHash = computeContentHash(input);
        const textHash = sha256Hex(input.text);
        const originBinding = computeOriginBinding(
          { event_id: eventId, content_hash_version: 2, content_hash: contentHash, text_hash: textHash, origin: "external" },
          acceptedAt,
          "capture",
          null,
        );
        live.db
          .query(
            `INSERT INTO events (
              event_id, connector_id, source_record_id, kind, occurred_at, observed_at,
              text, subjects, sensitivity_hint, deleted, attachments, metadata,
              content_hash, accepted_at, content_hash_version, text_hash,
              origin, origin_binding_version, origin_binding_kind, origin_binding
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            eventId,
            input.connector_id,
            input.source_record_id,
            input.kind,
            input.occurred_at,
            input.observed_at,
            input.text,
            JSON.stringify(input.subjects),
            input.sensitivity_hint,
            0,
            "[]",
            "{}",
            contentHash,
            acceptedAt,
            2,
            textHash,
            "external",
            1,
            "capture",
            originBinding,
          );
        live.db
          .query("INSERT INTO source_event_bindings VALUES (?,?,?,?)")
          .run(eventId, tzSource, tzGrant.revision, tzGrant.policy_digest);
        return eventId;
      };
      // 11:00+02:00 == 09:00Z (earlier) lexically sorts AFTER 09:30Z (later).
      const tzEarlier = insertWithAcceptedAt("Earlier instant stored with +02:00", "2026-12-11T10:00:00Z", "2026-12-11T11:00:00+02:00");
      const tzLater = insertWithAcceptedAt("Later instant stored with Z", "2026-12-11T10:05:00Z", "2026-12-11T09:30:00Z");

      const tzDelta = serveDeltaDrillDown(live.agent("reader-public"), {
        since: "2026-12-11T09:59:00Z",
        connector_id: "fixture.tz",
        include: ["events"],
      });
      expect(tzDelta.data!.events.map((e) => e.event_id)).toEqual([tzLater]);
      expect(tzDelta.data!.events[0]!.change_kind).toBe("revised");
      expect(tzDelta.data!.events[0]!.supersedes_event_id).toBe(tzEarlier);

      // 3. `selectedEventSql(ctx.selection)` in `findVisiblePredecessors` excludes unselected predecessors.
      const selDelta = serveDeltaDrillDown(
        { ...live.agent("reader-public"), selection: { source: { sourceKey: null, captureEventId: tzLater } } },
        { since: "2026-12-11T09:59:00Z", connector_id: "fixture.tz", include: ["events"] },
      );
      expect(selDelta.data!.events.map((e) => e.event_id)).toEqual([tzLater]);
      expect(selDelta.data!.events[0]!.change_kind).toBe("added");
      expect(selDelta.data!.events[0]!.supersedes_event_id).toBeUndefined();

      // 4. Hidden claim lineage oracle: adding a hidden superseded loser for a visible winner leaves bytes + work counters unchanged.
      const claimSource = enrollSource(live.db, "fixture.claimlin", "public");
      const pubEv = store(live, {
        connector_id: "fixture.claimlin",
        source_record_id: "cl-pub-1",
        occurred_at: "2026-12-11T12:00:00Z",
        text: "Ada uses Rust",
        sensitivity_hint: "public",
        source: { source_key: claimSource, expected_revision: 1 },
      });
      const privEv = store(live, {
        connector_id: "fixture.claimlin",
        source_record_id: "cl-priv-1",
        occurred_at: "2026-12-11T11:55:00Z",
        text: "Private prior preference",
        sensitivity_hint: "private",
        source: { source_key: claimSource, expected_revision: 1 },
      });
      const winRes = await insertClaim(
        { db: live.db },
        claimInput(pubEv, {
          subject: "person:ada",
          subjects: ["person:ada"],
          predicate: "preference.prefers",
          object: "Rust",
          body: "Ada prefers Rust.",
          sensitivity: "public",
          valid_from: "2026-12-11T12:00:00Z",
        }),
      );
      if (winRes.outcome !== "stored") throw new Error(winRes.outcome);
      const winnerId = winRes.claim.claim_id;
      live.db.query("UPDATE claims SET asserted_at = ? WHERE claim_id = ?").run("2026-12-11T12:01:00Z", winnerId);

      const pubCtx = live.agent("reader-public");
      const claimReadCase = {
        name: "delta-claims",
        run: (ctx: typeof pubCtx) =>
          serveDeltaDrillDown(ctx, {
            since: "2026-12-11T11:59:00Z",
            until: "2026-12-11T13:00:00Z",
            subjects: ["person:ada"],
            include: ["claims"],
          }),
      };
      await observe(pubCtx, claimReadCase);
      const beforeHiddenLoser = await observe(pubCtx, claimReadCase);

      // Insert a hidden private claim and link it as a superseded loser of `winnerId`.
      const hiddenLoserRes = await insertClaim(
        { db: live.db },
        claimInput(privEv, {
          subject: "person:ada",
          subjects: ["person:ada"],
          predicate: "employment.works_at",
          object: "LegacyCorp",
          body: "Private superseded employment.",
          sensitivity: "private",
          valid_from: "2026-12-11T11:55:00Z",
        }),
      );
      if (hiddenLoserRes.outcome !== "stored") throw new Error(hiddenLoserRes.outcome);
      const hiddenLoserId = hiddenLoserRes.claim.claim_id;
      live.db
        .query("UPDATE claims SET status = 'superseded', retracted_at = ?, superseded_by = ? WHERE claim_id = ?")
        .run("2026-12-11T12:01:00Z", winnerId, hiddenLoserId);
      live.db
        .query("INSERT INTO claim_supersessions(winner, loser, rule, prior_valid_to, receipt_id, at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(winnerId, hiddenLoserId, "superseded", null, ulid(), "2026-12-11T12:01:00Z");

      const afterHiddenLoser = await observe(pubCtx, claimReadCase);
      expect(afterHiddenLoser.bytes).toBe(beforeHiddenLoser.bytes);
      expect(afterHiddenLoser.error).toEqual(beforeHiddenLoser.error);
      expect(afterHiddenLoser.stats).toEqual(beforeHiddenLoser.stats);
      expect(afterHiddenLoser.bytes).not.toContain(hiddenLoserId);

      // 5. Malformed `claims.subjects` on a hidden row must not crash subject-filtered claim queries.
      const corruptLoserRes = await insertClaim(
        { db: live.db },
        claimInput(privEv, {
          subject: "person:grace",
          subjects: ["person:grace"],
          predicate: "location.based_in",
          object: "CorruptCity",
          body: "Corrupt JSON row.",
          sensitivity: "private",
          valid_from: "2026-12-11T12:02:00Z",
        }),
      );
      if (corruptLoserRes.outcome !== "stored") throw new Error(corruptLoserRes.outcome);
      live.db
        .query("UPDATE claims SET subjects = '{malformed', asserted_at = ? WHERE claim_id = ?")
        .run("2026-12-11T12:02:00Z", corruptLoserRes.claim.claim_id);
      const afterMalformed = serveDeltaDrillDown(pubCtx, {
        since: "2026-12-11T11:59:00Z",
        until: "2026-12-11T13:00:00Z",
        subjects: ["person:ada"],
        include: ["claims"],
      });
      expect(afterMalformed.data!.claims.map((c) => c.claim_id)).toEqual([winnerId]);

      // 6. Surfaced visible predecessor event and claim IDs enter `audit_served`/`audit_events` and publication revalidation!
      const visLoserRes = await insertClaim(
        { db: live.db },
        claimInput(pubEv, {
          subject: "person:ada",
          subjects: ["person:ada"],
          predicate: "location.based_in",
          object: "Lisbon",
          body: "Ada previously lived in Lisbon.",
          sensitivity: "public",
          valid_from: "2026-12-11T11:50:00Z",
        }),
      );
      if (visLoserRes.outcome !== "stored") throw new Error(visLoserRes.outcome);
      const visLoserId = visLoserRes.claim.claim_id;
      live.db
        .query("UPDATE claims SET status = 'superseded', retracted_at = ?, superseded_by = ? WHERE claim_id = ?")
        .run("2026-12-11T12:01:00Z", winnerId, visLoserId);
      live.db
        .query("INSERT INTO claim_supersessions(winner, loser, rule, prior_valid_to, receipt_id, at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(winnerId, visLoserId, "superseded", null, ulid(), "2026-12-11T12:01:00Z");

      const priorAuditIds = new Set(
        listAudit(live.db, "reader-public", { kind: "access", limit: 50 }).map((row) => row.audit_id),
      );
      const audited = serveDeltaDrillDown(pubCtx, {
        since: "2026-12-11T08:00:00Z",
        until: "2026-12-11T13:00:00Z",
        include: ["events", "claims"],
      });
      const claimRow = audited.data!.claims.find((c) => c.claim_id === winnerId)!;
      expect(claimRow.supersedes_claim_ids).toEqual([visLoserId]);
      const auditEntry = listAudit(live.db, "reader-public", { kind: "access", limit: 50 }).find(
        (row) => !priorAuditIds.has(row.audit_id),
      )!;
      expect(auditEntry).toBeDefined();
      const auditedIds = new Set(auditEntry.served.map((item) => item.id));
      expect(auditedIds.has(sha256Hex(evSourceB2))).toBe(true);
      expect(auditedIds.has(sha256Hex(evSourceB1))).toBe(true); // surfaced supersedes_event_id audited via audit_events
      expect(auditedIds.has(sha256Hex(winnerId))).toBe(true);
      expect(auditedIds.has(sha256Hex(visLoserId))).toBe(true); // surfaced supersedes_claim_ids audited via audit_served

      // Publication revalidation on a bound reader must reject if a surfaced predecessor event or claim becomes invalid mid-flight!
      const readerDb = manageDatabaseLifetime(new Database(join(live.vaultPath, ".kizuki", "kizuki.db")));
      readerDb.exec("PRAGMA query_only = 1");
      bindServingAudit(readerDb, live.db, () => {});
      const origQuery = readerDb.query.bind(readerDb);
      try {
        const boundCtx = { ...pubCtx, db: readerDb };
        const boundOk = serveDeltaDrillDown(boundCtx, {
          since: "2026-12-11T08:00:00Z",
          until: "2026-12-11T13:00:00Z",
          include: ["events", "claims"],
        });
        expect(boundOk.data!.claims.find((c) => c.claim_id === winnerId)?.supersedes_claim_ids).toEqual([visLoserId]);

        // Mutate `visLoserId` on the writer right AFTER `reader.canRead(visLoser)` reads its
        // stored sensitivity (so `serveDeltaDrillDown` admits `visLoserId` into `supersedes_claim_ids`),
        // forcing `publishV1 -> recheck -> validatePublication` to revalidate `authorization.claims`.
        let mutatedClaim = false;
        readerDb.query = ((sql: string) => {
          const stmt = origQuery(sql) as unknown as {
            get: (...args: unknown[]) => unknown;
            all: (...args: unknown[]) => unknown;
          };
          if (!mutatedClaim && sql.includes("SELECT sensitivity FROM claims WHERE claim_id = ?")) {
            const origGet = stmt.get.bind(stmt);
            stmt.get = (...args: unknown[]) => {
              const res = origGet(...args);
              if (!mutatedClaim && args[0] === visLoserId) {
                mutatedClaim = true;
                live.db
                  .query("UPDATE claims SET sensitivity = 'private' WHERE claim_id = ?")
                  .run(visLoserId);
              }
              return res;
            };
          }
          return stmt;
        }) as unknown as typeof readerDb.query;
        const err = refusal(() =>
          serveDeltaDrillDown(boundCtx, {
            since: "2026-12-11T11:59:00Z",
            until: "2026-12-11T13:00:00Z",
            include: ["claims"],
          }),
        );
        expect(mutatedClaim).toBe(true);
        expect(err.code).toBe("error");
        expect(err.message).toContain("authorized evidence changed");

        // Restore `visLoserId` and test mid-flight mutation on surfaced `supersedes_event_id` (`evSourceB1`)
        // right AFTER `findVisiblePredecessors` finishes authorizing `evSourceB1`.
        live.db.query("UPDATE claims SET sensitivity = 'public' WHERE claim_id = ?").run(visLoserId);
        let sawPredecessorQuery = false;
        let mutatedEvent = false;
        readerDb.query = ((sql: string) => {
          const stmt = origQuery(sql) as unknown as {
            get: (...args: unknown[]) => unknown;
            all: (...args: unknown[]) => unknown;
          };
          if (sql.includes("source_event_bindings WHERE event_id = events.event_id) AS source_key")) {
            sawPredecessorQuery = true;
          }
          if (sawPredecessorQuery && !mutatedEvent && sql.includes("LEFT JOIN source_event_bindings b ON b.event_id = e.event_id")) {
            const origAll = stmt.all.bind(stmt);
            stmt.all = (...args: unknown[]) => {
              const res = origAll(...args);
              if (!mutatedEvent && args.includes(evSourceB1)) {
                mutatedEvent = true;
                live.db
                  .query("UPDATE events SET sensitivity_hint = 'private' WHERE event_id = ?")
                  .run(evSourceB1);
              }
              return res;
            };
          }
          return stmt;
        }) as unknown as typeof readerDb.query;
        const evErr = refusal(() =>
          serveDeltaDrillDown(boundCtx, {
            since: "2026-12-11T08:00:00Z",
            until: "2026-12-11T10:00:00Z",
            connector_id: "fixture.shared",
            include: ["events"],
          }),
        );
        expect(mutatedEvent).toBe(true);
        expect(evErr.code).toBe("error");
        expect(evErr.message).toContain("authorized evidence changed");
      } finally {
        readerDb.query = origQuery;
        readerDb.close();
      }
    } finally {
      live.dispose();
    }
  });

  test("hidden mutations leave serveAttachments, serveDeltaDrillDown, and serveThreadWindow bytes and work counters unchanged", async () => {
    const stripLegacyPolicyEpoch = (envelope: unknown): unknown => {
      const copy = JSON.parse(JSON.stringify(envelope));
      if (copy.source_policy) delete copy.source_policy.epoch;
      return copy;
    };
    const leaks = await checkNoninterference({
      cases: () => [
        {
          name: "attachments",
          run: (ctx) => stripLegacyPolicyEpoch(serveAttachments(ctx, { since: "2020-01-01T00:00:00Z", until: "2030-01-01T00:00:00Z" })),
        },
        {
          name: "delta_events_claims",
          run: (ctx) =>
            stripLegacyPolicyEpoch(
              serveDeltaDrillDown(ctx, {
                since: "2020-01-01T00:00:00Z",
                until: "2030-01-01T00:00:00Z",
                include: ["events", "claims"],
              }),
            ),
        },
        {
          name: "thread_window",
          run: (ctx) => stripLegacyPolicyEpoch(serveThreadWindow(ctx, { thread_id: "thread-nonexistent" })),
        },
      ],
    });
    expect(leaks).toEqual([]);
  }, 120_000);
});
