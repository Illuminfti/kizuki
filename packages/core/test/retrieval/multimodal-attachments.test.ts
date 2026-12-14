import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setGrant } from "../../src/agents";
import { accept } from "../../src/ledger/ledger";
import { registerConnection } from "../../src/ledger/connections";
import { setSourceGrant } from "../../src/ledger/source-grants";
import { retrievalDocumentScope } from "../../src/contracts/retrieval";
import {
  FTS5_RETRIEVAL_DESCRIPTOR,
  NativeRetrievalDb,
  createFts5RetrievalPort,
  eventRetrievalDoc,
  eventRetrievalText,
  parseEventAttachments,
  parseIndexedAttachmentMarkers,
  publishLedgerEvent,
} from "../../src/retrieval";
import { readRetrievalDocuments } from "../../src/retrieval/rebuild";
import { loadCanon } from "../../src/serving/canon";
import {
  collectRetrievalDomain,
  currentSemanticNomination,
  filterCurrentSemanticNominations,
} from "../../src/serving/retrieval-domain";
import { ulid } from "../../src/util/ulid";
import { temporaryPortContext } from "../contracts/fixtures";
import { SECRETS } from "../helpers/synthetic-secrets";
import { searchDb, storedEvent } from "../search/helpers";
import { serveFixture } from "../serving/helpers";

const disposers: (() => void)[] = [];

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
});

describe("retrieval multimodal attachment indexing", () => {
  test("eventRetrievalDoc keeps text-only events byte-identical and indexes attachment metadata into Fts5RetrievalPort", async () => {
    const db = searchDb();
    disposers.push(() => db.close());
    const tmp = temporaryPortContext(FTS5_RETRIEVAL_DESCRIPTOR);
    disposers.push(tmp.cleanup);
    const port = createFts5RetrievalPort(tmp.ctx);
    disposers.push(() => {
      void port.close();
    });

    const textOnly = storedEvent(db, "text-only-1", {
      text: "ordinary note with no files",
      sensitivity_hint: "public",
      attachments: [],
    });
    expect(eventRetrievalDoc(textOnly).text).toBe("ordinary note with no files");

    const voice = storedEvent(db, "voice-note-1", {
      text: "<attached: sync-call.ogg>",
      sensitivity_hint: "public",
      attachments: [
        { attachment_id: "v1", media_type: "audio/ogg", filename: "sync-call.ogg", byte_size: 42_000 },
      ],
      metadata: { transcript: "Approve the allocator patch tonight" },
    });
    const screenshot = storedEvent(db, "shot-1", {
      text: "Check metrics",
      sensitivity_hint: "personal",
      attachments: [
        { attachment_id: "s1", media_type: "image/png", filename: "Screenshot-cpu-profile.png", byte_size: 120_000 },
      ],
      metadata: { caption: "Flamegraph showing hot hash loop", is_screenshot: true },
    });
    const privatePdf = storedEvent(db, "pdf-1", {
      text: "Contract draft",
      sensitivity_hint: "private",
      attachments: [
        { attachment_id: "p1", media_type: "application/pdf", filename: "nda-mutual.pdf", byte_size: 88_000 },
      ],
      metadata: { summary: "Mutual confidentiality obligations" },
    });

    await publishLedgerEvent(port, textOnly);
    await publishLedgerEvent(port, voice);
    await publishLedgerEvent(port, screenshot);
    await publishLedgerEvent(port, privatePdf);

    // Standard lexical search finds voice memo via transcript and PDF via filename.
    const byTranscript = await port.search({
      text: "allocator patch",
      mode: "lexical",
      scope: { kinds: ["event"] },
      ceiling: "public",
      limit: 10,
      deadline_ms: 2_000,
    });
    expect(byTranscript.hits.map((h) => h.doc_id)).toEqual([`event:${voice.event_id}`]);

    // Structured attachment search respects modality, prefix media_type, and ceiling.
    const shots = await port.searchAttachments({
      modality: "screenshot",
      ceiling: "personal",
      limit: 10,
    });
    expect(shots.hits.map((h) => h.doc_id)).toEqual([`event:${screenshot.event_id}`]);

    const images = await port.searchAttachments({
      media_type: "image/",
      ceiling: "personal",
      limit: 10,
    });
    expect(images.hits.map((h) => h.doc_id)).toEqual([`event:${screenshot.event_id}`]);

    // Ceiling hides private PDF from personal queries.
    const personalPdfs = await port.searchAttachments({
      modality: "pdf",
      ceiling: "personal",
      limit: 10,
    });
    expect(personalPdfs.hits).toEqual([]);

    const privatePdfs = await port.searchAttachments({
      modality: "pdf",
      ceiling: "private",
      limit: 10,
    });
    expect(privatePdfs.hits.map((h) => h.doc_id)).toEqual([`event:${privatePdf.event_id}`]);

    // Provenance erasure removes companion attachment index rows too.
    await port.removeByProvenance([voice.event_id]);
    const afterErase = await port.searchAttachments({
      modality: "audio",
      ceiling: "private",
      limit: 10,
    });
    expect(afterErase.hits).toEqual([]);
  });

  test("rebuild snapshot, collectRetrievalDomain, and NativeRetrievalDb stay hash-identical under document-scope/v1", async () => {
    const f = await serveFixture({ held: false });
    disposers.push(() => f.dispose());

    const allowedKey = ulid();
    const deniedKey = ulid();
    registerConnection(f.db, "fixture.att", allowedKey);
    registerConnection(f.db, "fixture.att", deniedKey);
    setSourceGrant(f.db, {
      source_key: allowedKey,
      expected_revision: 0,
      operation_id: "att-allow",
      policy: {
        purposes: ["capture", "recall", "derive"],
        allowed_fields: ["text", "subjects", "metadata", "attachments"],
        retention: "persistent_owned_until_revoked",
        egress: "local_only",
        sensitivity_floor: "public",
      },
    });
    setSourceGrant(f.db, {
      source_key: deniedKey,
      expected_revision: 0,
      operation_id: "att-deny",
      policy: {
        purposes: ["capture", "recall", "derive"],
        allowed_fields: ["text", "subjects", "metadata"],
        retention: "persistent_owned_until_revoked",
        egress: "local_only",
        sensitivity_floor: "public",
      },
    });

    const allowed = accept(
      f.db,
      {
        schema: "kizuki.event/v1",
        connector_id: "fixture.att",
        source_record_id: "att-allowed-1",
        kind: "message",
        occurred_at: "2026-12-10T10:00:00Z",
        observed_at: "2026-12-10T10:00:00Z",
        text: "Design notes",
        subjects: [{ subject_id: "person:ada", role: "from" }],
        sensitivity_hint: "public",
        deleted: false,
        attachments: [
          { attachment_id: "doc-1", media_type: "application/pdf", filename: "architecture.pdf", byte_size: 2048 },
        ],
        metadata: { summary: "Zero-copy storage layout" },
      },
      { source: { source_key: allowedKey, expected_revision: 1 } },
    );
    if (allowed.status !== "stored") throw new Error(allowed.status);

    // Denied source omits "attachments" so accept itself must reject OR if present before narrowing, rebuild must skip it.
    // Narrow after storing to test rebuild exclusion of restricted attachments.
    setSourceGrant(f.db, {
      source_key: deniedKey,
      expected_revision: 1,
      operation_id: "att-temp-allow",
      policy: {
        purposes: ["capture", "recall", "derive"],
        allowed_fields: ["text", "subjects", "metadata", "attachments"],
        retention: "persistent_owned_until_revoked",
        egress: "local_only",
        sensitivity_floor: "public",
      },
    });
    const restricted = accept(
      f.db,
      {
        schema: "kizuki.event/v1",
        connector_id: "fixture.att",
        source_record_id: "att-restricted-1",
        kind: "message",
        occurred_at: "2026-12-10T10:05:00Z",
        observed_at: "2026-12-10T10:05:00Z",
        text: "Restricted PDF",
        subjects: [{ subject_id: "person:ada", role: "from" }],
        sensitivity_hint: "public",
        deleted: false,
        attachments: [
          { attachment_id: "doc-2", media_type: "application/pdf", filename: "secret-plan.pdf", byte_size: 4096 },
        ],
        metadata: { summary: "Hidden roadmap" },
      },
      { source: { source_key: deniedKey, expected_revision: 2 } },
    );
    if (restricted.status !== "stored") throw new Error(restricted.status);
    setSourceGrant(f.db, {
      source_key: deniedKey,
      expected_revision: 2,
      operation_id: "att-drop",
      policy: {
        purposes: ["capture", "recall", "derive"],
        allowed_fields: ["text", "subjects", "metadata"],
        retention: "persistent_owned_until_revoked",
        egress: "local_only",
        sensitivity_floor: "public",
      },
    });

    const rebuilt = readRetrievalDocuments(f.db, f.vaultPath);
    const allowedDocId = `event:${allowed.event.event_id}`;
    const restrictedDocId = `event:${restricted.event.event_id}`;
    const rebuiltAllowed = rebuilt.find((d) => d.doc_id === allowedDocId);
    expect(rebuiltAllowed).toBeDefined();
    expect(rebuilt.find((d) => d.doc_id === restrictedDocId)).toBeUndefined();
    expect(rebuiltAllowed!.text).toContain("architecture.pdf");
    expect(rebuiltAllowed!.text).toContain("Zero-copy storage layout");
    expect(parseIndexedAttachmentMarkers(rebuiltAllowed!.text)).toEqual([
      { modality: "pdf", media_type: "application/pdf", filename: "architecture.pdf" },
    ]);

    // collectRetrievalDomain produces the exact same document-scope/v1 hashes as rebuild!
    const domain = collectRetrievalDomain(
      f.owner(),
      { scope: "ledger", ceiling: "private", limit: 20 },
      { canon: 600 },
    );
    const domainScope = domain.documents.find((d) => d.doc_id === allowedDocId);
    expect(domainScope).toEqual(retrievalDocumentScope(rebuiltAllowed!));

    // NativeRetrievalDb indexes the attachment marker and admits the document under document-scope/v1!
    const dir = mkdtempSync(join(tmpdir(), "kizuki-native-att-"));
    disposers.push(() => rmSync(dir, { recursive: true, force: true }));
    const native = new NativeRetrievalDb(dir);
    native.initialize();
    disposers.push(() => native.close());
    native.writeDoc(rebuiltAllowed!, { tokens: 256, overlap: 32 });
    expect([...native.attachmentDocIds({ modality: "pdf" })]).toEqual([allowedDocId]);
    expect([...native.attachmentDocIds({ media_type: "application/pdf" })]).toEqual([allowedDocId]);
    expect([...native.attachmentDocIds({ modality: "audio" })]).toEqual([]);

    const scopedAllowed = native.resolveAllowedDocIds({
      text: "Zero-copy storage",
      mode: "lexical",
      scope: { kinds: ["event"], documents: [domainScope!] },
      ceiling: "private",
      limit: 10,
      deadline_ms: 2_000,
    });
    expect([...(scopedAllowed ?? [])]).toEqual([allowedDocId]);

    // Sanity check helper parity directly.
    const parsed = parseEventAttachments({
      event_id: allowed.event.event_id,
      connector_id: "fixture.att",
      occurred_at: "2026-12-10T10:00:00Z",
      text: "Design notes",
      attachments: allowed.event.attachments,
      metadata: allowed.event.metadata,
    });
    expect(eventRetrievalText("Design notes", parsed)).toBe(rebuiltAllowed!.text);
  });

  test("releasable rejects attachment events whose raw fields or truncation/whitespace/bracket transforms alter redaction", async () => {
    const f = await serveFixture({ held: false });
    disposers.push(() => f.dispose());
    // Opt reader-public out of credential class denial so `releasable()` itself is exercised.
    setGrant(f.db, "reader-public", { deny_classes: [] });

    const addEvent = (
      sourceRecordId: string,
      opts: {
        text?: string;
        mediaType?: string;
        filename?: string;
        caption?: string;
      },
    ): string => {
      const res = accept(f.db, {
        schema: "kizuki.event/v1",
        connector_id: "fixture.releasable",
        source_record_id: sourceRecordId,
        kind: "message",
        occurred_at: "2026-12-10T10:00:00Z",
        observed_at: "2026-12-10T10:00:00Z",
        text: opts.text ?? "Clean body",
        subjects: [{ subject_id: "person:ada", role: "from" }],
        sensitivity_hint: "public",
        deleted: false,
        attachments: [
          {
            attachment_id: `att-${sourceRecordId}`,
            media_type: opts.mediaType ?? "image/png",
            ...(opts.filename === undefined ? {} : { filename: opts.filename }),
            byte_size: 512,
          },
        ],
        metadata: opts.caption === undefined ? {} : { caption: opts.caption },
      });
      if (res.status !== "stored") throw new Error(`store failed for ${sourceRecordId}: ${res.status}`);
      return `event:${res.event.event_id}`;
    };

    const sk = SECRETS["sk"]!.text;
    const wrappedSk = ["sk", "-", "a".repeat(10), "\n", "a".repeat(14)].join("");
    const kwToken = ["tok", "en"].join("");
    const kwPass = ["pass", "word"].join("");

    // 1. Clean attachment event MUST be admitted.
    const cleanDoc = addEvent("clean-1", {
      filename: "diagram-v1.png",
      caption: "Ordinary architecture diagram summary",
    });

    // 2. Credential straddling/past the 240-code-point summary truncation boundary.
    const straddleDoc = addEvent("straddle-240", {
      filename: "chart.png",
      caption: `${"x".repeat(235)} ${sk}`,
    });

    // 3. Wrapped credential split by newline (collapsed to space in `att.summary`).
    const wrappedDoc = addEvent("wrapped-newline", {
      filename: "wrapped.png",
      caption: `Wrapped key ${wrappedSk} note`,
    });

    // 4. Bracket transform in `raw_summary` altering redaction (`my[token]=val` -> `my token =val`).
    const bracketSummaryDoc = addEvent("bracket-summary", {
      filename: "bracket.png",
      caption: `note my[${kwToken}]=syntheticbracketval99`,
    });

    // 5. Bracket transform in `filename` altering redaction.
    const bracketFilenameDoc = addEvent("bracket-filename", {
      filename: `my[${kwToken}]=syntheticfileval99.png`,
      caption: "Clean caption",
    });

    // 6. Secret directly in `filename`.
    const secretFilenameDoc = addEvent("secret-filename", {
      filename: `shot-${sk}.png`,
      caption: "Clean caption",
    });

    // 7. Secret in `media_type`.
    const secretMediaDoc = addEvent("secret-media", {
      mediaType: `application/x-${kwPass}=syntheticmediaval`,
      filename: "file.bin",
    });

    // 8. Oversized `raw_summary` (> 4096 chars) where `boundScrubText` truncates.
    const truncatedRawSummaryDoc = addEvent("truncated-4096", {
      filename: "long.png",
      caption: "word ".repeat(900),
    });

    // 9. Exact `servingSecret` past char 240 for an agent (or owner with `servingSecrets`).
    const servingSecretMarker = "exactboundneedle4411";
    const servingSecretDoc = addEvent("serving-secret-past-240", {
      filename: "notes.png",
      caption: `${"b".repeat(236)} ${servingSecretMarker}`,
    });

    const agentCtx = { ...f.agent("reader-public"), servingSecrets: [servingSecretMarker] };
    const domain = collectRetrievalDomain(
      agentCtx,
      { scope: "ledger", ceiling: "public", limit: 50 },
      { canon: 600, event: 600 },
    );

    const admittedIds = new Set(domain.documents.map((d) => d.doc_id));
    expect(domain.partial).toBe(true);
    expect(admittedIds.has(cleanDoc)).toBe(true);
    for (const rejected of [
      straddleDoc,
      wrappedDoc,
      bracketSummaryDoc,
      bracketFilenameDoc,
      secretFilenameDoc,
      secretMediaDoc,
      truncatedRawSummaryDoc,
      servingSecretDoc,
    ]) {
      expect(admittedIds.has(rejected)).toBe(false);
    }

    // Verify nomination verification helpers agree with `collectRetrievalDomain`.
    const index = loadCanon(agentCtx, { read_only: true });
    const allIds = [
      cleanDoc,
      straddleDoc,
      wrappedDoc,
      bracketSummaryDoc,
      bracketFilenameDoc,
      secretFilenameDoc,
      secretMediaDoc,
      truncatedRawSummaryDoc,
      servingSecretDoc,
    ];
    const verified = filterCurrentSemanticNominations(agentCtx, index, domain, allIds);
    expect([...verified]).toEqual([cleanDoc]);
    expect(currentSemanticNomination(agentCtx, index, domain, cleanDoc)).toBe(true);
    expect(currentSemanticNomination(agentCtx, index, domain, straddleDoc)).toBe(false);

    // Owner with `servingSecrets` also excludes the `servingSecret` attachment event.
    const ownerWithSecret = { ...f.owner(), servingSecrets: [servingSecretMarker] };
    const ownerDomain = collectRetrievalDomain(
      ownerWithSecret,
      { scope: "ledger", ceiling: "private", limit: 50 },
      { canon: 600, event: 600 },
    );
    const ownerAdmitted = new Set(ownerDomain.documents.map((d) => d.doc_id));
    expect(ownerAdmitted.has(cleanDoc)).toBe(true);
    expect(ownerAdmitted.has(servingSecretDoc)).toBe(false);
  });
});
