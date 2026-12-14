import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { setGrant } from "../../src/agents";
import { accept } from "../../src/ledger/ledger";
import { revokeSourceGrant, setSourceGrant } from "../../src/ledger/source-grants";
import { rebuildDerived } from "../../src/derived";
import { enrollSource } from "../helpers/world-seed";
import { dispatchServeTool } from "../../src/serving/dispatch";
import {
  scanScopedLedgerEvents,
  searchableAttachmentText,
  serveAttachments,
} from "../../src/serving/attachments";
import { currentQuotedSource } from "../../src/serving/ledger";
import { serveSearch } from "../../src/serving/search";
import { serveTimeline } from "../../src/serving/timeline";
import { ENVELOPE_V2_SCHEMA, ServeError } from "../../src/serving/types";
import { SECRETS, TAG_TEXT } from "../helpers/synthetic-secrets";
import { serveFixture, type Fixture } from "./helpers";
import type { AttachmentRef, SensitivityHint } from "../../src/contracts/event";

interface CustomEventInput {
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

function storeCustom(f: Fixture, input: CustomEventInput): string {
  const result = accept(
    f.db,
    {
      schema: "kizuki.event/v1",
      connector_id: input.connector_id ?? "fixture.media",
      source_record_id: input.source_record_id,
      kind: input.kind ?? "message",
      occurred_at: input.occurred_at,
      observed_at: input.observed_at ?? "2026-12-12T00:00:00Z",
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

async function refusalAsync(run: () => Promise<unknown>): Promise<ServeError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof ServeError) return error;
    throw error;
  }
  throw new Error("expected ServeError");
}

describe("Multimodal Attachment Recall", () => {
  let fixture: Fixture;
  let voiceEventId: string;
  let screenshotEventId: string;
  let photoEventId: string;
  let pdfPrivateEventId: string;
  let multiAttEventId: string;
  let fallbackCaptionEventId: string;
  let tombstonedAttEventId: string;
  let unlabeledAttEventId: string;

  beforeAll(async () => {
    fixture = await serveFixture({ held: false });

    voiceEventId = storeCustom(fixture, {
      source_record_id: "voice-1",
      kind: "voice_memo",
      occurred_at: "2026-12-10T09:00:00Z",
      text: "<attached: standup-voice-2026-12-10.ogg>",
      subject_id: "person:ada",
      sensitivity_hint: "public",
      attachments: [
        {
          attachment_id: "att-voice-1",
          media_type: "audio/ogg",
          filename: "standup-voice-2026-12-10.ogg",
          byte_size: 84_210,
        },
      ],
      metadata: {
        transcript: "We agreed to migrate the settlement queue to Rust before Q3",
        thread_id: "tg:team-eng",
      },
    });

    screenshotEventId = storeCustom(fixture, {
      source_record_id: "shot-1",
      occurred_at: "2026-12-10T11:30:00Z",
      text: "Look at this graph",
      subject_id: "person:ada",
      sensitivity_hint: "personal",
      attachments: [
        {
          attachment_id: "att-shot-1",
          media_type: "image/png",
          filename: "Screenshot-2026-12-10-latency-spike.png",
          byte_size: 245_000,
        },
      ],
      metadata: {
        caption: "p99 latency spike on eu-west worker pool",
        is_screenshot: true,
        thread_id: "slack:ops-alerts",
      },
    });

    photoEventId = storeCustom(fixture, {
      source_record_id: "photo-1",
      occurred_at: "2026-12-10T14:00:00Z",
      text: "Whiteboard from today",
      subject_id: "person:ada",
      sensitivity_hint: "public",
      attachments: [
        {
          attachment_id: "att-photo-1",
          media_type: "image/jpeg",
          filename: "whiteboard-ring-schema.jpg",
          byte_size: 180_500,
        },
      ],
      metadata: {
        alt_text: "Sharded ledger ring architecture diagram",
        thread_id: "tg:team-eng",
      },
    });

    pdfPrivateEventId = storeCustom(fixture, {
      source_record_id: "pdf-1",
      occurred_at: "2026-12-10T16:15:00Z",
      text: "Attached final copy",
      subject_id: "person:grace",
      sensitivity_hint: "private",
      attachments: [
        {
          attachment_id: "att-pdf-1",
          media_type: "application/pdf",
          filename: "series-a-term-sheet.pdf",
          byte_size: 512_000,
        },
      ],
      metadata: {
        summary: "Valuation cap and board observer provisions",
        thread_id: "mail:legal-board",
      },
    });

    multiAttEventId = storeCustom(fixture, {
      source_record_id: "multi-1",
      occurred_at: "2026-12-10T17:00:00Z",
      text: "Two artifacts from design review",
      subject_id: "person:ada",
      sensitivity_hint: "public",
      attachments: [
        {
          attachment_id: "att-m-img",
          media_type: "image/webp",
          filename: "hero-mockup.webp",
          byte_size: 92_000,
        },
        {
          attachment_id: "att-m-pdf",
          media_type: "application/pdf",
          filename: "design-tokens-spec.pdf",
          byte_size: 41_200,
        },
      ],
      metadata: {
        attachments: [
          { attachment_id: "att-m-img", caption: "Dark mode landing hero wireframe" },
          { attachment_id: "att-m-pdf", summary: "Typography and spacing scale specification" },
        ],
      },
    });

    fallbackCaptionEventId = storeCustom(fixture, {
      source_record_id: "fallback-1",
      occurred_at: "2026-12-10T18:00:00Z",
      text: "Receipt from Kyoto espresso bar for team offsite",
      subject_id: "person:ada",
      sensitivity_hint: "public",
      attachments: [
        {
          attachment_id: "att-rcpt-1",
          media_type: "image/jpeg",
          filename: "IMG_9921.jpg",
          byte_size: 64_000,
        },
      ],
      metadata: {},
    });

    tombstonedAttEventId = storeCustom(fixture, {
      source_record_id: "tomb-att-1",
      occurred_at: "2026-12-10T19:00:00Z",
      text: "Deleted photo",
      subject_id: "person:ada",
      sensitivity_hint: "public",
      attachments: [
        {
          attachment_id: "att-tomb-1",
          media_type: "image/png",
          filename: "ephemeral-draft-deleted.png",
          byte_size: 12_000,
        },
      ],
      metadata: { caption: "ephemeraldeletedtoken" },
    });
    storeCustom(fixture, {
      source_record_id: "tomb-att-1",
      occurred_at: "2026-12-10T19:01:00Z",
      text: "",
      subject_id: "person:ada",
      sensitivity_hint: "public",
      deleted: true,
      attachments: [],
      metadata: {},
    });

    unlabeledAttEventId = storeCustom(fixture, {
      source_record_id: "unlabeled-att-1",
      occurred_at: "2026-12-10T20:00:00Z",
      text: "Unlabeled voice note",
      subject_id: "person:ada",
      attachments: [
        {
          attachment_id: "att-unlabeled-1",
          media_type: "audio/mp4",
          filename: "unlabeled-memo.m4a",
          byte_size: 33_000,
        },
      ],
      metadata: { transcript: "unlabeledsecretvoicephrase" },
    });

    rebuildDerived(fixture.db, fixture.vaultPath);
  });

  afterAll(() => {
    fixture.dispose();
  });

  test("serveSearch locates voice notes, screenshots, images, and PDFs by attachment metadata and exposes provenance", async () => {
    // Voice note matched purely by transcript (event.text is a bare placeholder).
    const voice = await serveSearch(fixture.owner(), {
      query: "settlement queue Rust",
      scope: "ledger",
    });
    const voiceHit = voice.quoted.find((chunk) => chunk.event_id === voiceEventId);
    expect(voiceHit).toBeDefined();
    expect(voiceHit!.thread_id).toBe("tg:team-eng");
    expect(voiceHit!.attachments).toEqual([
      {
        attachment_id: "att-voice-1",
        media_type: "audio/ogg",
        modality: "audio",
        filename: "standup-voice-2026-12-10.ogg",
        byte_size: 84_210,
        summary: "We agreed to migrate the settlement queue to Rust before Q3",
        occurred_at: "2026-12-10T09:00:00Z",
        provenance: {
          event_id: voiceEventId,
          connector_id: "fixture.media",
          source_record_id: "voice-1",
        },
      },
    ]);

    // Screenshot matched by filename and caption with modality filter.
    const shot = await serveSearch(fixture.owner(), {
      query: "latency spike",
      scope: "all",
      modality: "screenshot",
    });
    expect(shot.canon).toEqual([]);
    expect(shot.quoted.map((q) => q.event_id)).toEqual([screenshotEventId]);
    expect(shot.quoted[0]!.attachments?.[0]?.modality).toBe("screenshot");

    // PDF matched by summary + media_type filter for owner, withheld for reader-public.
    const ownerPdf = await serveSearch(fixture.owner(), {
      query: "valuation cap",
      scope: "ledger",
      media_type: "application/pdf",
    });
    expect(ownerPdf.quoted.map((q) => q.event_id)).toEqual([pdfPrivateEventId]);

    const publicPdf = await serveSearch(fixture.agent("reader-public"), {
      query: "valuation cap",
      scope: "ledger",
      media_type: "application/pdf",
    });
    expect(publicPdf.quoted).toEqual([]);
    expect(publicPdf.denied).toEqual([]);
    expect(JSON.stringify(publicPdf)).not.toContain("series-a-term-sheet.pdf");
    expect(JSON.stringify(publicPdf)).not.toContain(pdfPrivateEventId);

    // has_attachments: false excludes attachment-bearing events.
    const noAtt = await serveSearch(fixture.owner(), {
      query: "Whiteboard",
      scope: "ledger",
      has_attachments: false,
    });
    expect(noAtt.quoted.map((q) => q.event_id)).not.toContain(photoEventId);

    // Invalid filter combination refuses with invalid_arguments.
    expect(
      (
        await refusalAsync(() =>
          serveSearch(fixture.owner(), {
            query: "test",
            scope: "ledger",
            has_attachments: false,
            modality: "pdf",
          }),
        )
      ).code,
    ).toBe("invalid_arguments");
  });

  test("serveTimeline exposes attachment metadata, filters by modality/media_type/thread_id, and preserves custody on expand", () => {
    const allMedia = serveTimeline(fixture.owner(), {
      since: "2026-12-10T00:00:00Z",
      until: "2026-12-11T00:00:00Z",
      has_attachments: true,
    });
    const ids = allMedia.quoted.map((q) => q.event_id);
    expect(ids).toEqual([
      voiceEventId,
      screenshotEventId,
      photoEventId,
      pdfPrivateEventId,
      multiAttEventId,
      fallbackCaptionEventId,
    ]);
    expect(ids).not.toContain(tombstonedAttEventId);
    expect(ids).not.toContain(unlabeledAttEventId);
    expect(allMedia.denied).toContainEqual({ reason: "missing_sensitivity", count: 1 });

    // Multi-attachment event keeps distinct per-attachment summaries.
    const multi = allMedia.quoted.find((q) => q.event_id === multiAttEventId)!;
    expect(multi.attachments).toHaveLength(2);
    expect(multi.attachments?.[0]?.summary).toBe("Dark mode landing hero wireframe");
    expect(multi.attachments?.[1]?.summary).toBe("Typography and spacing scale specification");

    // Fallback caption uses meaningful event text when explicit metadata summary is absent.
    const fallback = allMedia.quoted.find((q) => q.event_id === fallbackCaptionEventId)!;
    expect(fallback.attachments?.[0]?.summary).toBe("Receipt from Kyoto espresso bar for team offsite");

    // Thread filter + modality filter.
    const threadAudio = serveTimeline(fixture.owner(), {
      since: "2026-12-10T00:00:00Z",
      until: "2026-12-11T00:00:00Z",
      thread_id: "tg:team-eng",
      modality: "audio",
    });
    expect(threadAudio.quoted.map((q) => q.event_id)).toEqual([voiceEventId]);

    // Text-only events keep attachments and thread_id omitted.
    const textOnly = serveTimeline(fixture.owner(), { day: "2026-02-28" });
    expect(textOnly.quoted.length).toBeGreaterThan(0);
    for (const chunk of textOnly.quoted) {
      expect(chunk.attachments).toBeUndefined();
      expect(chunk.thread_id).toBeUndefined();
    }

    // Event detail expansion retains attachments and thread_id.
    const expanded = serveTimeline(fixture.owner(), { event_id: screenshotEventId });
    expect(expanded.quoted).toHaveLength(1);
    expect(expanded.quoted[0]!.attachments?.[0]?.filename).toBe("Screenshot-2026-12-10-latency-spike.png");
    expect(expanded.quoted[0]!.thread_id).toBe("slack:ops-alerts");
  });

  test("serveAttachments recalls and filters flattened multimodal attachments strictly under agent grants", () => {
    // Modality "image" includes both regular photos and screenshots; "screenshot" returns only screenshots.
    const ownerImages = serveAttachments(fixture.owner(), {
      modality: "image",
      since: "2026-12-10T00:00:00Z",
      until: "2026-12-11T00:00:00Z",
      order: "asc",
    });
    expect(ownerImages.data?.attachments.map((a) => a.attachment_id)).toEqual([
      "att-shot-1",
      "att-photo-1",
      "att-m-img",
      "att-rcpt-1",
    ]);
    expect(ownerImages.data?.attachments[0]?.citation).toBe(`event:${screenshotEventId}`);

    const onlyShots = serveAttachments(fixture.owner(), {
      modality: "screenshot",
      since: "2026-12-10T00:00:00Z",
      until: "2026-12-11T00:00:00Z",
    });
    expect(onlyShots.data?.attachments.map((a) => a.attachment_id)).toEqual(["att-shot-1"]);

    // Prefix media_type ("audio/*") matches audio/ogg.
    const audio = serveAttachments(fixture.owner(), { media_type: "audio/*" });
    expect(audio.data?.attachments.map((a) => a.attachment_id)).toEqual(["att-voice-1"]);

    // Pagination + has_more.
    const paged = serveAttachments(fixture.owner(), {
      since: "2026-12-10T00:00:00Z",
      until: "2026-12-11T00:00:00Z",
      limit: 2,
    });
    expect(paged.data?.total_returned).toBe(2);
    expect(paged.data?.has_more).toBe(true);

    // Ceiling enforcement: reader-public sees neither personal screenshot nor private PDF.
    const pub = serveAttachments(fixture.agent("reader-public"), {
      since: "2026-12-10T00:00:00Z",
      until: "2026-12-11T00:00:00Z",
    });
    const pubIds = pub.data?.attachments.map((a) => a.attachment_id) ?? [];
    expect(pubIds).not.toContain("att-shot-1");
    expect(pubIds).not.toContain("att-pdf-1");
    expect(pubIds).toContain("att-voice-1");
    expect(pubIds).toContain("att-photo-1");
    expect(pub.denied).toEqual([]);

    // Subject scope refusal.
    expect(
      refusal(() =>
        serveAttachments(fixture.agent("subjected"), { subjects: ["person:grace"] }),
      ).code,
    ).toBe("subject_out_of_scope");

    // Search-only agent can call serveAttachments (gated on "search"), plain agent cannot.
    expect(serveAttachments(fixture.agent("search-only"), { modality: "audio" }).data?.attachments.length).toBe(1);
    expect(refusal(() => serveAttachments(fixture.agent("plain"), {})).code).toBe("tool_not_granted");
  });

  test("source grants omitting attachments, raising sensitivity_floor, or revoked withhold attachment recall", async () => {
    const live = await serveFixture({ held: false });
    try {
      const noAttKey = enrollSource(live.db, "fixture.restricted", "public");
      const attId = storeCustom(live, {
        connector_id: "fixture.restricted",
        source_record_id: "res-att-1",
        occurred_at: "2026-12-11T10:00:00Z",
        text: "Board deck attached",
        sensitivity_hint: "public",
        attachments: [
          {
            attachment_id: "res-pdf-1",
            media_type: "application/pdf",
            filename: "restricted-board-deck.pdf",
            byte_size: 120_000,
          },
        ],
        metadata: { summary: "Confidential roadmap milestones" },
        source: { source_key: noAttKey, expected_revision: 1 },
      });

      // Initially visible to reader-public.
      expect(serveAttachments(live.agent("reader-public"), { modality: "pdf" }).data?.attachments.map((a) => a.provenance.event_id)).toContain(attId);

      // Narrow source grant to omit "attachments": event must be withheld across search, timeline, and serveAttachments.
      setSourceGrant(live.db, {
        source_key: noAttKey,
        expected_revision: 1,
        operation_id: "drop-attachments-field",
        policy: {
          purposes: ["capture", "recall", "derive"],
          allowed_fields: ["text", "subjects", "metadata"],
          retention: "persistent_owned_until_revoked",
          egress: "local_only",
          sensitivity_floor: "public",
        },
      });
      expect(serveAttachments(live.agent("reader-public"), { modality: "pdf" }).data?.attachments).toEqual([]);
      expect((await serveSearch(live.agent("reader-public"), { query: "roadmap milestones", scope: "ledger" })).quoted).toEqual([]);
      expect(serveTimeline(live.agent("reader-public"), { since: "2026-12-11T00:00:00Z", has_attachments: true }).quoted).toEqual([]);

      // Restore attachments but raise sensitivity_floor to "private": hidden from reader-public, visible to reader-private.
      setSourceGrant(live.db, {
        source_key: noAttKey,
        expected_revision: 2,
        operation_id: "raise-floor-private",
        policy: {
          purposes: ["capture", "recall", "derive"],
          allowed_fields: ["text", "subjects", "metadata", "attachments"],
          retention: "persistent_owned_until_revoked",
          egress: "local_only",
          sensitivity_floor: "private",
        },
      });
      expect(serveAttachments(live.agent("reader-public"), { modality: "pdf" }).data?.attachments).toEqual([]);
      const priv = serveAttachments(live.agent("reader-private"), { modality: "pdf" });
      expect(priv.data?.attachments.map((a) => a.provenance.event_id)).toEqual([attId]);
      expect(priv.data?.attachments[0]?.sensitivity).toBe("private");

      // Revoking the source grant hides it even from reader-private.
      revokeSourceGrant(live.db, {
        source_key: noAttKey,
        expected_revision: 3,
        operation_id: "revoke-restricted",
      });
      expect(serveAttachments(live.agent("reader-private"), { modality: "pdf" }).data?.attachments).toEqual([]);
    } finally {
      live.dispose();
    }
  });

  test("scrubbing redacts credentials and hidden controls in attachment filenames, summaries, and thread ids without search oracles", async () => {
    const live = await serveFixture({ held: false });
    try {
      const apiToken = SECRETS["sk"]!;
      const jwt = SECRETS["jwt"]!;
      const secretEventId = storeCustom(live, {
        source_record_id: "secret-att-1",
        occurred_at: "2026-12-11T12:00:00Z",
        text: `Screenshot with <script>alert(1)</script> and ${TAG_TEXT}`,
        sensitivity_hint: "public",
        attachments: [
          {
            attachment_id: "att-secret-1",
            media_type: "image/png",
            filename: `Screenshot-${apiToken.text}.png`,
            byte_size: 40_000,
          },
        ],
        metadata: {
          caption: `Dashboard leak token ${jwt.text} visiblemarker`,
          thread_id: `chan-${apiToken.text}`,
        },
      });

      // By default `reader-public` denies the `credential` class, so a credential-bearing
      // attachment event is withheld outright until the grant explicitly opts in.
      expect(serveAttachments(live.agent("reader-public"), { modality: "screenshot" }).data?.attachments).toEqual([]);

      // After explicit class opt-in, every credential fragment is scrubbed across serveAttachments, serveSearch, and serveTimeline.
      setGrant(live.db, "reader-public", { deny_classes: [] });
      const agentCtx = live.agent("reader-public");
      const attEnv = serveAttachments(agentCtx, { modality: "screenshot" });
      const attWire = JSON.stringify(attEnv);
      expect(attEnv.data?.attachments.map((a) => a.provenance.event_id)).toEqual([secretEventId]);
      expect(attWire).not.toContain(apiToken.marker);
      expect(attWire).not.toContain(jwt.marker);
      expect(attWire).not.toContain("<script>");
      expect(attWire).toContain("[redacted:api_token]");
      expect(attWire).toContain("[redacted:jwt]");
      expect(attEnv.redacted?.api_token).toBeGreaterThan(0);
      expect(attEnv.redacted?.jwt).toBeGreaterThan(0);

      // Searching for the raw secret fragment as a scoped agent must return ZERO matches (no redaction oracle).
      const oracleSearch = await serveSearch(agentCtx, {
        query: jwt.marker,
        scope: "ledger",
      });
      expect(oracleSearch.quoted).toEqual([]);
      expect(serveAttachments(agentCtx, { query: jwt.marker }).data?.attachments).toEqual([]);

      // Searching for the non-secret visible word still recalls the redacted attachment.
      const visibleSearch = await serveSearch(agentCtx, {
        query: "visiblemarker",
        scope: "ledger",
      });
      expect(visibleSearch.quoted.map((q) => q.event_id)).toEqual([secretEventId]);
      expect(JSON.stringify(visibleSearch)).not.toContain(jwt.marker);
      expect(JSON.stringify(visibleSearch)).not.toContain(apiToken.marker);

      // Owner keeps captured credentials raw EXCEPT exact servingSecrets, and angle brackets stay neutralized.
      const ownerWithSecret = serveAttachments(
        { ...live.owner(), servingSecrets: ["visiblemarker"] },
        { modality: "screenshot" },
      );
      const ownerWire = JSON.stringify(ownerWithSecret);
      expect(ownerWire).not.toContain("visiblemarker");
      expect(ownerWire).not.toContain("<script>");

      // Defect 2: Raw unscrubbed `thread_id` filtering must NOT act as a secret-confirmation oracle.
      const rawSecretThread = `chan-${apiToken.text}`;
      expect(serveAttachments(agentCtx, { thread_id: rawSecretThread }).data?.attachments).toEqual([]);
      expect(serveTimeline(agentCtx, { thread_id: rawSecretThread }).quoted).toEqual([]);
      expect(
        (await serveSearch(agentCtx, { query: "visiblemarker", scope: "ledger", thread_id: rawSecretThread })).quoted,
      ).toEqual([]);
      expect(serveAttachments(agentCtx, { thread_id: "chan-[redacted:api_token]" }).data?.attachments).toEqual([]);

      // Owner with `servingSecrets` also rejects raw `thread_id` matches when the thread id contains a servingSecret.
      const ownerThreadNeedle = "ownerthreadsecret8822";
      const ownerSecretThreadId = `room-${ownerThreadNeedle}`;
      const ownerThreadEvId = storeCustom(live, {
        source_record_id: "owner-thread-secret-1",
        occurred_at: "2026-12-11T12:05:00Z",
        text: "Owner thread secret probe body",
        sensitivity_hint: "public",
        attachments: [
          {
            attachment_id: "att-owner-thread-1",
            media_type: "image/png",
            filename: "owner-room.png",
            byte_size: 2048,
          },
        ],
        metadata: {
          caption: "Owner room attachment summary",
          thread_id: ownerSecretThreadId,
        },
      });
      rebuildDerived(live.db, live.vaultPath);

      const ownerWithoutSecrets = live.owner();
      expect(
        serveAttachments(ownerWithoutSecrets, { thread_id: ownerSecretThreadId }).data?.attachments.map(
          (a) => a.provenance.event_id,
        ),
      ).toEqual([ownerThreadEvId]);

      const ownerWithThreadSecret = { ...live.owner(), servingSecrets: [ownerThreadNeedle] };
      expect(serveAttachments(ownerWithThreadSecret, { thread_id: ownerSecretThreadId }).data?.attachments).toEqual([]);
      expect(serveTimeline(ownerWithThreadSecret, { thread_id: ownerSecretThreadId }).quoted).toEqual([]);
      expect(
        (
          await serveSearch(ownerWithThreadSecret, {
            query: "Owner room attachment",
            scope: "ledger",
            thread_id: ownerSecretThreadId,
          })
        ).quoted,
      ).toEqual([]);

      // Defect 1 (part 2): `searchableAttachmentText` scrubs `boundScrubText(att.raw_summary, 4096)`
      // per field BEFORE slicing for owners with `servingSecrets` too (covering 240-char boundary & brackets).
      const boundarySecret = "liveboundarysecret9911";
      const bracketSecret = "[bracketedsecret7744]";
      const boundaryEvId = storeCustom(live, {
        source_record_id: "owner-boundary-secret-1",
        occurred_at: "2026-12-11T12:10:00Z",
        text: "Boundary attachment check",
        sensitivity_hint: "public",
        attachments: [
          {
            attachment_id: "att-boundary-1",
            media_type: "image/png",
            filename: "boundary-check.png",
            byte_size: 4096,
          },
        ],
        metadata: {
          caption: `${"alpha ".repeat(39)}${boundarySecret} trailing`,
        },
      });
      const bracketEvId = storeCustom(live, {
        source_record_id: "owner-bracket-secret-1",
        occurred_at: "2026-12-11T12:11:00Z",
        text: "Bracket attachment check",
        sensitivity_hint: "public",
        attachments: [
          {
            attachment_id: "att-bracket-1",
            media_type: "image/png",
            filename: "bracket-check.png",
            byte_size: 4096,
          },
        ],
        metadata: {
          caption: `Summary carrying ${bracketSecret} visibletag`,
        },
      });
      rebuildDerived(live.db, live.vaultPath);

      const ownerWithFieldSecrets = {
        ...live.owner(),
        servingSecrets: [boundarySecret, bracketSecret],
      };
      const boundarySrc = currentQuotedSource(live.db, boundaryEvId)!;
      const bracketSrc = currentQuotedSource(live.db, bracketEvId)!;
      expect(searchableAttachmentText(boundarySrc, ownerWithFieldSecrets)).not.toContain("liveboundary");
      expect(searchableAttachmentText(bracketSrc, ownerWithFieldSecrets)).not.toContain("bracketedsecret7744");
      expect(serveAttachments(ownerWithFieldSecrets, { query: "liveboundary*" }).data?.attachments).toEqual([]);
      expect(serveAttachments(ownerWithFieldSecrets, { query: "bracketedsecret7744" }).data?.attachments).toEqual([]);
      expect(
        (await serveSearch(ownerWithFieldSecrets, { query: "bracketedsecret7744", scope: "ledger" })).quoted,
      ).toEqual([]);
      expect(
        serveAttachments(ownerWithFieldSecrets, { query: "visibletag" }).data?.attachments.map(
          (a) => a.provenance.event_id,
        ),
      ).toEqual([bracketEvId]);
    } finally {
      live.dispose();
    }
  });

  test("serveAttachments never leaks redaction counts from filtered-out attachments, filtered-out events, or items past maxItems", async () => {
    const live = await serveFixture({ held: false });
    try {
      setGrant(live.db, "reader-public", { deny_classes: [] });
      const apiToken = SECRETS["sk"]!;
      const jwt = SECRETS["jwt"]!;

      // Clean PNG (newest in first window).
      const cleanImgId = storeCustom(live, {
        source_record_id: "rc-clean-img",
        occurred_at: "2026-12-11T14:03:00Z",
        text: "Clean design snapshot",
        sensitivity_hint: "public",
        attachments: [
          {
            attachment_id: "rc-att-clean-img",
            media_type: "image/png",
            filename: "clean-design.png",
            byte_size: 10_000,
          },
        ],
        metadata: { caption: "Clean interface diagram" },
      });

      // Unmatched PDF event containing credentials in text, filename, and summary.
      storeCustom(live, {
        source_record_id: "rc-secret-pdf-only",
        occurred_at: "2026-12-11T14:02:00Z",
        text: `PDF leak ${apiToken.text}`,
        sensitivity_hint: "public",
        attachments: [
          {
            attachment_id: "rc-att-secret-pdf",
            media_type: "application/pdf",
            filename: `leak-${apiToken.text}.pdf`,
            byte_size: 20_000,
          },
        ],
        metadata: { summary: `Secret PDF ${jwt.text}` },
      });

      // Multi-attachment event: clean PNG + excluded secret PDF on clean event text.
      const mixedEventId = storeCustom(live, {
        source_record_id: "rc-mixed-att",
        occurred_at: "2026-12-11T14:01:00Z",
        text: "Mixed attachments event",
        sensitivity_hint: "public",
        attachments: [
          {
            attachment_id: "rc-att-mixed-img",
            media_type: "image/jpeg",
            filename: "clean-photo.jpg",
            byte_size: 12_000,
          },
          {
            attachment_id: "rc-att-mixed-pdf",
            media_type: "application/pdf",
            filename: `hidden-${apiToken.text}.pdf`,
            byte_size: 18_000,
          },
        ],
        metadata: {
          attachments: [
            { attachment_id: "rc-att-mixed-img", caption: "Clean photo caption" },
            { attachment_id: "rc-att-mixed-pdf", summary: `Hidden pdf ${jwt.text}` },
          ],
        },
      });

      // Older matching PNG event containing credentials (falls past limit=1).
      storeCustom(live, {
        source_record_id: "rc-overflow-img",
        occurred_at: "2026-12-11T14:00:00Z",
        text: `Overflow secret ${apiToken.text}`,
        sensitivity_hint: "public",
        attachments: [
          {
            attachment_id: "rc-att-overflow-img",
            media_type: "image/png",
            filename: `overflow-${apiToken.text}.png`,
            byte_size: 15_000,
          },
        ],
        metadata: { caption: `Overflow ${jwt.text}` },
      });

      // Multi-image event where 1st PNG is clean and 2nd PNG (past limit=1) has secrets.
      const multiImgId = storeCustom(live, {
        source_record_id: "rc-multi-img",
        occurred_at: "2026-12-11T14:04:00Z",
        text: "Two images attached",
        sensitivity_hint: "public",
        attachments: [
          {
            attachment_id: "rc-att-first-clean",
            media_type: "image/png",
            filename: "first-clean.png",
            byte_size: 8_000,
          },
          {
            attachment_id: "rc-att-second-secret",
            media_type: "image/png",
            filename: `second-${apiToken.text}.png`,
            byte_size: 8_500,
          },
        ],
        metadata: {
          attachments: [
            { attachment_id: "rc-att-first-clean", caption: "First clean image" },
            { attachment_id: "rc-att-second-secret", caption: `Second secret ${jwt.text}` },
          ],
        },
      });

      const agent = live.agent("reader-public");

      // 1. Unmatched PDF event and unmatched sibling PDF on mixedEventId must add ZERO redactions.
      const filteredImgs = serveAttachments(agent, {
        modality: "image",
        since: "2026-12-11T14:00:30Z",
        until: "2026-12-11T14:03:30Z",
        order: "desc",
      });
      expect(filteredImgs.data?.attachments.map((a) => a.attachment_id)).toEqual([
        "rc-att-clean-img",
        "rc-att-mixed-img",
      ]);
      expect(filteredImgs.quoted.map((q) => q.event_id)).toEqual([cleanImgId, mixedEventId]);
      expect(filteredImgs.redacted).toBeUndefined();

      // 2. Overflow matching event past `limit: 1` must add ZERO redactions.
      const cappedByEvent = serveAttachments(agent, {
        modality: "image",
        since: "2026-12-11T13:59:00Z",
        until: "2026-12-11T14:03:30Z",
        order: "desc",
        limit: 1,
      });
      expect(cappedByEvent.data?.attachments.map((a) => a.attachment_id)).toEqual(["rc-att-clean-img"]);
      expect(cappedByEvent.data?.has_more).toBe(true);
      expect(cappedByEvent.redacted).toBeUndefined();

      // 3. Second matching attachment on the same event past `limit: 1` must add ZERO redactions and stay out of backingQuotes.
      const cappedWithinEvent = serveAttachments(agent, {
        modality: "image",
        since: "2026-12-11T14:03:30Z",
        until: "2026-12-11T14:05:00Z",
        order: "desc",
        limit: 1,
      });
      expect(cappedWithinEvent.data?.attachments.map((a) => a.attachment_id)).toEqual(["rc-att-first-clean"]);
      expect(cappedWithinEvent.data?.has_more).toBe(true);
      expect(cappedWithinEvent.quoted).toHaveLength(1);
      expect(cappedWithinEvent.quoted[0]!.event_id).toBe(multiImgId);
      expect(cappedWithinEvent.quoted[0]!.attachments?.map((a) => a.attachment_id)).toEqual(["rc-att-first-clean"]);
      expect(cappedWithinEvent.redacted).toBeUndefined();
    } finally {
      live.dispose();
    }
  });

  test("scanScopedLedgerEvents intersects grant subjects, kinds, and time window inside SQL and currentVersionSql", async () => {
    const live = await serveFixture({ held: false });
    try {
      // Visible v1 inside grant (person:ada, kind=message, occurred 2026-12-10T10:00:00Z).
      const inGrantV1 = storeCustom(live, {
        source_record_id: "gi-rec-1",
        kind: "message",
        subject_id: "person:ada",
        occurred_at: "2026-12-10T10:00:00Z",
        observed_at: "2026-12-12T10:00:00Z",
        text: "In-grant v1",
        sensitivity_hint: "public",
      });
      // Out-of-grant v2 of the SAME record (different subject + later occurred_at outside grant.until).
      storeCustom(live, {
        source_record_id: "gi-rec-1",
        kind: "message",
        subject_id: "person:grace",
        occurred_at: "2026-12-11T10:00:00Z",
        observed_at: "2026-12-12T10:05:00Z",
        text: "Out-of-grant v2 revision",
        sensitivity_hint: "public",
      });
      // Wrong subject inside time window.
      storeCustom(live, {
        source_record_id: "gi-wrong-subject",
        kind: "message",
        subject_id: "person:grace",
        occurred_at: "2026-12-10T11:00:00Z",
        observed_at: "2026-12-12T10:01:00Z",
        text: "Grace message",
        sensitivity_hint: "public",
      });
      // Wrong kind inside time window.
      storeCustom(live, {
        source_record_id: "gi-wrong-kind",
        kind: "note",
        subject_id: "person:ada",
        occurred_at: "2026-12-10T11:30:00Z",
        observed_at: "2026-12-12T10:02:00Z",
        text: "Ada note",
        sensitivity_hint: "public",
      });
      // Out-of-window occurred_at (even though observed_at is inside opts window).
      storeCustom(live, {
        source_record_id: "gi-wrong-time",
        kind: "message",
        subject_id: "person:ada",
        occurred_at: "2026-12-11T00:00:00Z", // equals grant.until -> excluded!
        observed_at: "2026-12-12T10:03:00Z",
        text: "Exact until boundary",
        sensitivity_hint: "public",
      });

      const agentCtx = live.agent("reader-public");
      const strictGrant = {
        ...agentCtx.principal.grant,
        subjects: ["person:ada"],
        types: ["message"],
        since: "2026-12-10T00:00:00Z",
        until: "2026-12-11T00:00:00Z",
      };

      // 1. Caller omits subjects, kinds, grantSince, grantUntil entirely -> grant boundaries STILL enforced
      // in both SQL and currentVersionSql (so out-of-grant v2 does NOT hide inGrantV1!).
      const omitted = scanScopedLedgerEvents(agentCtx, strictGrant, {
        currentVersionsOnly: true,
        limit: 50,
      });
      expect(omitted.map((r) => r.event_id)).toEqual([inGrantV1]);

      // 2. Caller passes WIDER opts than grant -> intersected down to grant boundaries!
      const widened = scanScopedLedgerEvents(agentCtx, strictGrant, {
        subjects: ["person:ada", "person:grace"],
        kinds: ["message", "note"],
        since: "2020-01-01T00:00:00Z",
        until: "2030-01-01T00:00:00Z",
        currentVersionsOnly: true,
        limit: 50,
      });
      expect(widened.map((r) => r.event_id)).toEqual([inGrantV1]);

      // 3. Under timeBasis: "observed_at", grant.since/grant.until STILL constrain occurred_at even when grantSince/grantUntil omitted.
      const observedScan = scanScopedLedgerEvents(agentCtx, strictGrant, {
        timeBasis: "observed_at",
        since: "2026-12-12T00:00:00Z",
        until: "2026-12-13T00:00:00Z",
        currentVersionsOnly: true,
        limit: 50,
      });
      expect(observedScan.map((r) => r.event_id)).toEqual([inGrantV1]);

      // 4. Disjoint opts vs grant returns empty immediately.
      expect(
        scanScopedLedgerEvents(agentCtx, strictGrant, {
          subjects: ["person:grace"],
          limit: 50,
        }),
      ).toEqual([]);
      expect(
        scanScopedLedgerEvents(agentCtx, strictGrant, {
          kinds: ["note"],
          limit: 50,
        }),
      ).toEqual([]);
      expect(
        scanScopedLedgerEvents(agentCtx, strictGrant, {
          since: "2026-12-12T00:00:00Z",
          limit: 50,
        }),
      ).toEqual([]);
    } finally {
      live.dispose();
    }
  });

  test("v2 search and timeline support multimodal filters while keeping closed DTO envelopes", async () => {
    const v2Search = await dispatchServeTool(
      fixture.agent("reader-private"),
      "search",
      { query: "latency spike", scope: "ledger", modality: "screenshot" },
      { response_contract: ENVELOPE_V2_SCHEMA },
    );
    expect(v2Search.schema).toBe(ENVELOPE_V2_SCHEMA);
    expect(v2Search.quoted).toHaveLength(1);
    expect(JSON.stringify(v2Search)).not.toContain(screenshotEventId);
    expect(JSON.stringify(v2Search)).not.toContain("event_id");

    const v2Timeline = await dispatchServeTool(
      fixture.agent("reader-private"),
      "timeline",
      { since: "2026-12-10T00:00:00Z", until: "2026-12-11T00:00:00Z", modality: "audio" },
      { response_contract: ENVELOPE_V2_SCHEMA },
    );
    expect(v2Timeline.schema).toBe(ENVELOPE_V2_SCHEMA);
    expect(v2Timeline.quoted).toHaveLength(1);
    expect(JSON.stringify(v2Timeline)).not.toContain(voiceEventId);
  });
});
