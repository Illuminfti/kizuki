import { activeExtractReplay, activeExtractReplayEvent, ExtractReplayError, recordSegmentSettlement, type ActiveExtractReplay, type SegmentSettlement } from "./extract-replay";
import { modelProducerFingerprint, modelProducerInputTokenOverhead } from "../producer/fingerprint";
import { validateWorldGrounding } from "../claims/world-grounding";
import { groundedWorldInput } from "./world-grounding";
import { sourcePolicyEpoch, sourceEventsAllowed, isEpochZeroProducerPort, sourcePortBindingDigest, sourceExtractionDenied } from "../ledger/source-grants";
import { deniedFrontier, queueDeniedFrontier, extractionSourceLookup, type DeniedFrontierProof, type SourceLookup } from "./extract-denied";
import { createHash } from "node:crypto";
import { hasContextPacketMarker } from "../canon/origin";
import { parseExtractResponse } from "../producer/schema";
import { invokeProducer, invokeProducerV2 } from "../producer/result";
import { tableExists } from "../ledger/schema";
import { isRfc3339 } from "../util/time";
import { isUlid } from "../util/ulid";
import type { Database } from "bun:sqlite";
import type { CaptureEvent } from "../contracts/event";
import type { ClaimDraft, ProduceInput, ProducerPort, QuotedEvent } from "../contracts/producer";
import { MAX_V2_QUOTED_UTF16, type DroppedDraftV2, type ExtractResponseV2, type ProduceInputV2, type ProducerV2Port } from "../contracts/producer-v2";
import { predicateIds } from "../claims/predicates";
import { historicalClaimReplaySignature, listClaims, type InsertClaimInput, type InsertClaimResult, type PreparedClaimInsert } from "../claims/store";
import { AdmissionConflictError } from "../claims/errors";
import { assertionEndpoints } from "../world/allocation";
import { compareRfc3339 } from "../agents/time";
import { readRailCursor } from "../ledger/checkpoints";
import { advanceExtractCheckpoint } from "./extract-checkpoint";
import { readEvent, readLiveEvent, readSince, type LedgerCursor } from "../ledger/ledger";
import { validateEventOrigin, requireExternalEvents, SelfOriginError } from "../ledger/event-origin";
import { CHARS_PER_TOKEN, EXTRACT_BATCH, MODEL_PRODUCER_ID, planModelExtraction, planModelExtractionV2 } from "../producer";
import { escapeFenceText } from "../producer/fence";
import { occurrenceClassification, prepareWorldDrafts, type WorldDraftInsert, type WorldDrafts } from "../producer/world-drafts";
import { notePendingClassification, worldAssertionViolation, type PendingClassifications } from "../world/registry-check";
import { canonicalJson } from "../util/hash";
import { isProducerV2, parseDurableWorldDrafts, serializeDurableWorldDrafts, type ExtractionProducerPort, type WorldRequestBudget } from "./extract-v2";
import {
  clearPendingSegments, completeSegment, journalSegment, journaledSegment, listSkippedRecords,
  recordSegmentDecision, recordSkip, releaseSegmenting, requeueSkipped, segmentEnd, segmentStart,
  type RecordSegment, type SkippedRecord,
} from "./extract-oversized";
import { prefilterReason, type PrefilterReason } from "./extract-prefilter";
import { DEFAULT_EXTRACTION_CONFIG, type ExtractionConfig } from "./types";

const EXTRACT_SOURCE_KEY = "extract";
const DEFERRED_SCAN_KEY = "extract-deferred-scan";
const NULL_CURSOR = "";
const CROCKFORD_26 = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const HEX_64 = /^[a-f0-9]{64}$/;

export type ExtractMine =
  | { status: "ok"; count: number }
  | { status: "empty" }
  | { status: "deferred"; count: number }
  | { status: "skipped"; reason: string }
  | { status: "unavailable"; reason: string }
  | { status: "rejected"; reason: string };

export function shouldAdvanceExtractCursor(result: ExtractMine): boolean {
  switch (result.status) {
    case "ok": case "empty": case "deferred": case "skipped": return true;
    case "unavailable": case "rejected": return false;
    default: { const _exhaustive: never = result; return _exhaustive; }
  }
}

export interface MineResult {
  readonly denied_frontier?: DeniedFrontierProof;
  readonly filing_version?: 1 | 2;
  readonly source_epoch?: number;
  readonly mined: ExtractMine;
  readonly drafts: readonly ClaimDraft[];
  readonly world?: { readonly input: ProduceInputV2; readonly response: ExtractResponseV2 };
  readonly previous_cursor: string | null;
  readonly input_ids?: readonly string[];
  readonly mode?: "frontier" | "deferred";
  readonly model_inputs?: readonly DeferredInput[];
  readonly deferred_inputs?: readonly DeferredInput[];
  readonly cursor: LedgerCursor | null;
  readonly segment?: RecordSegment;
  readonly replay?: ActiveExtractReplay;
  readonly empty_segment_settlement?: SegmentSettlement;
  readonly skipped?: SkippedRecord;
  readonly prefiltered?: Readonly<Partial<Record<PrefilterReason, number>>>;
}

export interface DurableExtractBatch {
  readonly filing_version: 1 | 2 | null;
  readonly previous_cursor: string | null;
  readonly cursor: LedgerCursor;
  readonly drafts: readonly (ClaimDraft | WorldDraftInsert)[];
  readonly filing_drafts: readonly (ClaimDraft | WorldDraftInsert)[];
  readonly model_ref: string | null;
  readonly input_ids: readonly string[];
  readonly mode: "frontier" | "deferred";
  readonly model_inputs: readonly DeferredInput[];
  readonly deferred_inputs: readonly DeferredInput[];
  readonly outcome: "ok" | "purged";
  readonly authorization_epoch: number | null;
}

export interface DeferredInput {
  readonly event_id: string;
  readonly source_key: string | null;
  readonly checked_revision: number;
  readonly checked_binding_digest: string;
}

export class DurableExtractAuthorizationError extends Error {
  override name = "DurableExtractAuthorizationError";
  readonly code = "durable_extraction_authorization_pending";
  constructor() { super("durable extraction authorization is pending"); }
}

export class LegacyExtractReconciliationError extends Error {
  override name = "LegacyExtractReconciliationError";
  readonly code = "legacy_extraction_reconciliation_required";
  constructor() {
    super("Legacy extraction needs reconciliation. Preserve this vault and reconcile a separate copy; see docs/extraction-recovery.md.");
  }
}

export function extractBatchFilingVersion(value: string | null): 1 | 2 | null {
  if (value === null || HEX_64.test(value)) return null;
  if (/^atomic-v1:[a-f0-9]{64}$/.test(value)) return 1;
  if (/^atomic-v2:[a-f0-9]{64}$/.test(value)) return 2;
  throw new Error("durable extraction filing version is corrupt or unsupported");
}

export function requireAtomicExtractReplay(db: Database): void {
  if (!tableExists(db, "extract_batches")) return;
  const rows = storedExtractRows(db);
  if (rows.length > 1) throw new Error("durable extraction batch is corrupt");
  for (const row of rows) {
    if (extractBatchFilingVersion(row.integrity) === null) throw new LegacyExtractReconciliationError();
    parseStoredExtractBatch(row);
  }
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const encodeCursor = (cursor: LedgerCursor): string => `${cursor.accepted_at}\t${cursor.event_id}`;
const isWorldDraft = (draft: ClaimDraft | WorldDraftInsert): draft is WorldDraftInsert => "world_admission" in draft;
const draftDirectEventIds = (draft: ClaimDraft | WorldDraftInsert): readonly string[] => (isWorldDraft(draft) ? draft.provenance : draft.event_ids);
const draftTuple = (d: ClaimDraft | WorldDraftInsert) => {
  const draft = d as ClaimDraft;
  return [
    draft.kind, draft.subject, draft.predicate, draft.object, draft.polarity, draft.body,
    draft.valid_from, draft.valid_to, draft.confidence, draft.sensitivity, draft.event_ids,
  ];
};
const eventAcceptedAt = (db: Database, eventId: string): string | null =>
  db.query<{ accepted_at: string }, [string]>("SELECT accepted_at FROM events WHERE event_id = ?").get(eventId)?.accepted_at ?? null;
const hasDeferredInput = (db: Database, eventId: string): boolean =>
  db.query("SELECT 1 FROM extract_deferred_inputs WHERE event_id = ?").get(eventId) !== null;
const sourceKey = (db: Database, eventId: string): string | null =>
  db.query<{ source_key: string }, [string]>("SELECT source_key FROM source_event_bindings WHERE event_id = ?").get(eventId)?.source_key ?? null;
const worldInput = (db: Database, events: readonly CaptureEvent[], budget: WorldRequestBudget, producer?: ProducerV2Port): ProduceInputV2 =>
  groundedWorldInput(db, events, budget, producer).input;
const segmentEvent = (event: CaptureEvent, start: number, end: number): CaptureEvent => ({ ...event, text: event.text.slice(start, end) });
const historicalEligible = (event: CaptureEvent): boolean => !event.deleted && !hasContextPacketMarker(event.text);
const extractEligible = (db: Database, event: CaptureEvent): boolean => !event.deleted && validateEventOrigin(db, event).origin === "external";

function assertSourceEpoch(db: Database, epoch: number | undefined): void {
  if (epoch !== undefined && epoch !== sourcePolicyEpoch(db)) throw new Error("source authorization changed during extraction");
}

function cursorForEvent(db: Database, eventId: string, missingMessage: string): LedgerCursor {
  const accepted_at = eventAcceptedAt(db, eventId);
  if (accepted_at === null) throw new Error(missingMessage);
  return { event_id: eventId, accepted_at };
}

function isExternalStoredEvent(db: Database, eventId: string): boolean {
  const event = readEvent(db, eventId);
  if (event === null) throw new Error("durable extraction input is missing");
  return validateEventOrigin(db, event).origin === "external";
}

function replayOperationId(db: Database, eventId: string): string | null {
  if (!tableExists(db, "extract_replay_receipts")) return null;
  return db.query<{ replay_operation_id: string | null }, [string]>("SELECT replay_operation_id FROM extract_oversized_records WHERE event_id=?").get(eventId)?.replay_operation_id ?? null;
}

function worldGroundingEventIds(draft: WorldDraftInsert): string[] {
  return draft.world_admission.schema === "kizuki.world-admission/v2"
    ? draft.world_admission.grounding.flatMap((g) => [...g.classification.events, ...g.label.events].map((e) => e.event_id))
    : [];
}

function draftEventIds(draft: ClaimDraft | WorldDraftInsert): readonly string[] {
  if (!isWorldDraft(draft)) return draft.event_ids;
  const grounding = worldGroundingEventIds(draft);
  return grounding.length === 0 ? draft.provenance : [...new Set([...draft.provenance, ...grounding])];
}

function integrity(batch: DurableExtractBatch): string {
  if (batch.filing_version === 2) {
    const digest = createHash("sha256")
      .update("kizuki.extract-filing/atomic-v2\0")
      .update(canonicalJson({
        decision_schema: "kizuki.extract-decision/v2",
        producer_contract: "kizuki.producer/v2",
        draft_schema: "kizuki.claim/v2",
        integrity_schema: "kizuki.extract-integrity/v2",
        previous_cursor: batch.previous_cursor,
        cursor: encodeCursor(batch.cursor),
        model_ref: batch.model_ref,
        input_ids: batch.input_ids,
        mode: batch.mode,
        model_inputs: batch.model_inputs,
        deferred_inputs: batch.deferred_inputs,
        outcome: batch.outcome,
        drafts: batch.drafts,
      }))
      .digest("hex");
    return `atomic-v2:${digest}`;
  }
  const hash = createHash("sha256");
  if (batch.filing_version === 1) hash.update("kizuki.extract-filing/atomic-v1\0");
  const digest = hash
    .update(JSON.stringify([
      batch.previous_cursor, encodeCursor(batch.cursor), batch.model_ref, batch.input_ids,
      batch.mode, batch.model_inputs, batch.deferred_inputs, batch.outcome, batch.drafts.map(draftTuple),
    ]))
    .digest("hex");
  return batch.filing_version === 1 ? `atomic-v1:${digest}` : digest;
}

function legacyIntegrity(batch: DurableExtractBatch): string {
  return createHash("sha256")
    .update(JSON.stringify([batch.previous_cursor, encodeCursor(batch.cursor), batch.model_ref, batch.input_ids, batch.outcome, batch.drafts.map(draftTuple)]))
    .digest("hex");
}

function observedStart(db: Database, eventIds: readonly string[]): string {
  let latest: string | undefined;
  const stmt = db.query<{ observed_at: string }, [string]>("SELECT observed_at FROM events WHERE event_id=?");
  for (const id of eventIds) {
    const event = stmt.get(id);
    if (event === null) throw new Error("produced claim source observation is unavailable");
    const observed = event.observed_at;
    const compared = compareRfc3339(observed, "source observed_at", latest ?? observed, "source observed_at");
    if (latest === undefined || compared > 0 || (compared === 0 && observed < latest)) latest = observed;
  }
  if (latest === undefined) throw new Error("produced claim source observation is unavailable");
  return latest;
}

export function producedClaimInput(
  db: Database,
  draft: ClaimDraft | WorldDraftInsert,
  producer: InsertClaimInput["producer"],
  modelRef: string | null,
): InsertClaimInput {
  if ("world_admission" in draft) return draft;
  return {
    kind: draft.kind, subject: draft.subject, predicate: draft.predicate, object: draft.object,
    polarity: draft.polarity, body: draft.body, provenance: [...draft.event_ids], subjects: [draft.subject],
    producer, model_ref: modelRef, confidence: draft.confidence, taint: "quoted", sensitivity: draft.sensitivity,
    valid_from: draft.valid_from ?? observedStart(db, draft.event_ids),
    ...(draft.valid_to === null ? {} : { valid_to: draft.valid_to }),
  };
}

function historicalClaimSignatures(db: Database, drafts: readonly (ClaimDraft | WorldDraftInsert)[], modelRef: string | null): string[] {
  return drafts.map((draft) => historicalClaimReplaySignature(isWorldDraft(draft) ? draft : producedClaimInput(db, draft, "model", modelRef)));
}

function interval(db: Database, previous: string | null, boundary: LedgerCursor): CaptureEvent[] {
  const events = readSince(db, parseCursor(previous), EXTRACT_BATCH).events;
  const index = events.findIndex((event) => event.event_id === boundary.event_id);
  if (index < 0 || eventAcceptedAt(db, boundary.event_id) !== boundary.accepted_at) throw new Error("durable extraction boundary is invalid");
  return events.slice(0, index + 1);
}

function batchEvents(
  db: Database,
  mode: DurableExtractBatch["mode"],
  previousCursor: string | null,
  cursor: LedgerCursor,
  modelInputs: readonly DeferredInput[],
  missingMessage?: string,
): CaptureEvent[] {
  if (mode === "frontier") return interval(db, previousCursor, cursor);
  const events: CaptureEvent[] = [];
  for (const input of modelInputs) {
    const event = readEvent(db, input.event_id);
    if (event === null) {
      if (missingMessage !== undefined) throw new Error(missingMessage);
      continue;
    }
    events.push(event);
  }
  return events;
}

function sourceInput(db: Database, event: CaptureEvent, producer: ExtractionProducerPort | undefined): DeferredInput {
  const key = sourceKey(db, event.event_id);
  const revision = key === null ? 0 : (db.query<{ revision: number }, [string]>("SELECT revision FROM source_grants WHERE source_key=?").get(key)?.revision ?? 0);
  return { event_id: event.event_id, source_key: key, checked_revision: revision, checked_binding_digest: sourcePortBindingDigest(producer) };
}

function filingDrafts<T extends ClaimDraft | WorldDraftInsert>(db: Database, drafts: readonly T[]): T[] {
  return drafts.filter((draft) => draftEventIds(draft).every((id) => isExternalStoredEvent(db, id)));
}

function orderedSubset(ids: readonly string[], order: ReadonlyMap<string, number>): boolean {
  let previous = -1;
  for (const id of ids) {
    const position = order.get(id);
    if (position === undefined || position <= previous) return false;
    previous = position;
  }
  return true;
}

function validateInputPartition(
  db: Database,
  mode: DurableExtractBatch["mode"],
  cursor: LedgerCursor,
  events: readonly CaptureEvent[],
  modelInputs: readonly DeferredInput[],
  deferredInputs: readonly DeferredInput[],
): void {
  const modelIds = modelInputs.map((input) => input.event_id);
  const deferredIds = deferredInputs.map((input) => input.event_id);
  if ([...modelInputs, ...deferredInputs].some((input) => sourceKey(db, input.event_id) !== input.source_key)) {
    throw new Error("durable extraction source identity is corrupt");
  }
  if (mode === "deferred") {
    const last = events.at(-1);
    if (
      deferredInputs.length > 0 || !sameJson(modelIds, events.map((e) => e.event_id)) ||
      last === undefined || last.event_id !== cursor.event_id ||
      eventAcceptedAt(db, last.event_id) !== cursor.accepted_at ||
      modelInputs.some((input) => !hasDeferredInput(db, input.event_id))
    ) {
      throw new Error("durable extraction input partition is corrupt");
    }
    return;
  }
  const eligible = events.filter((event) => !event.deleted);
  const order = new Map(eligible.map((event, index) => [event.event_id, index]));
  const union = new Set([...modelIds, ...deferredIds]);
  if (
    union.size !== modelIds.length + deferredIds.length ||
    eligible.some((event) => !union.has(event.event_id) && prefilterReason(event) === null && validateEventOrigin(db, event).origin !== "self") ||
    !orderedSubset(modelIds, order) || !orderedSubset(deferredIds, order)
  ) {
    throw new Error("durable extraction input partition is corrupt");
  }
}

function validateLegacyInputPartition(db: Database, events: readonly CaptureEvent[], drafts: readonly ClaimDraft[]): void {
  const eligibleIds = events.filter(historicalEligible).map((event) => event.event_id);
  const eligible = new Set(eligibleIds);
  const boundStmt = db.query("SELECT 1 FROM source_event_bindings WHERE event_id=?");
  const nativeStmt = db.query("SELECT 1 FROM native_owner_evidence WHERE event_id=?");
  for (const id of eligibleIds) {
    if (boundStmt.get(id) !== null || nativeStmt.get(id) !== null) throw new Error("durable extraction legacy input authority is corrupt");
  }
  if (drafts.some((draft) => draft.event_ids.some((id) => !eligible.has(id)))) throw new Error("durable extraction provenance is invalid");
}

function validInput(value: unknown): value is DeferredInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    Object.keys(row).sort().join(",") === "checked_binding_digest,checked_revision,event_id,source_key" &&
    typeof row.event_id === "string" && CROCKFORD_26.test(row.event_id) &&
    (row.source_key === null || (typeof row.source_key === "string" && CROCKFORD_26.test(row.source_key))) &&
    typeof row.checked_revision === "number" && Number.isSafeInteger(row.checked_revision) && row.checked_revision >= 0 &&
    typeof row.checked_binding_digest === "string" && HEX_64.test(row.checked_binding_digest)
  );
}

function inputList(raw: string | null, field: string): DeferredInput[] {
  if (raw === null) return [];
  const fail: () => never = () => { throw new Error(`durable extraction ${field} is corrupt`); };
  if (raw.length > 8_192 || Buffer.byteLength(raw, "utf8") > 8_192) fail();
  let value: unknown;
  try { value = JSON.parse(raw); } catch { fail(); }
  if (!Array.isArray(value) || value.length > EXTRACT_BATCH || !value.every(validInput) || new Set(value.map((item) => item.event_id)).size !== value.length) {
    fail();
  }
  return value;
}

function deleteDeferred(db: Database, ids: readonly string[]): void {
  const remove = db.query("DELETE FROM extract_deferred_inputs WHERE event_id=?");
  for (const id of ids) remove.run(id);
}

function insertDeferred(db: Database, inputs: readonly DeferredInput[]): void {
  const insert = db.query("INSERT OR IGNORE INTO extract_deferred_inputs (event_id,source_key,checked_revision,checked_binding_digest) VALUES (?,?,?,?)");
  for (const input of inputs) {
    const event = readEvent(db, input.event_id);
    if (event === null) throw new Error("deferred extraction input is missing");
    if (validateEventOrigin(db, event).origin === "self") deleteDeferred(db, [input.event_id]);
    else insert.run(input.event_id, input.source_key, input.checked_revision, input.checked_binding_digest);
  }
}

function completeDeferredInputs(db: Database, inputs: readonly DeferredInput[]): void {
  deleteDeferred(db, inputs.map((input) => input.event_id));
  const last = inputs.at(-1);
  if (last !== undefined) advanceExtractCheckpoint(db, DEFERRED_SCAN_KEY, last.event_id);
}

function queuedEvents(db: Database, producer: ExtractionProducerPort, grantOf: SourceLookup): CaptureEvent[] {
  const after = readRailCursor(db, MODEL_PRODUCER_ID, DEFERRED_SCAN_KEY);
  const digest = sourcePortBindingDigest(producer);
  const candidates = `SELECT d.event_id,d.source_key,d.checked_revision,d.checked_binding_digest
    FROM extract_deferred_inputs d LEFT JOIN source_grants g ON g.source_key=d.source_key
    LEFT JOIN events e ON e.event_id=d.event_id LEFT JOIN source_event_bindings b ON b.event_id=d.event_id
    WHERE (${sourcePolicyEpoch(db) === 0 ? "1 OR " : ""}d.checked_revision<>coalesce(g.revision,0) OR d.checked_binding_digest<>?
      OR d.source_key IS NOT b.source_key OR e.event_id IS NULL
      OR d.checked_revision<0 OR d.checked_revision>9007199254740991
      OR length(d.event_id)<>26 OR d.event_id GLOB '*[^0-9A-HJKMNP-TV-Z]*'
      OR (d.source_key IS NOT NULL AND (length(d.source_key)<>26 OR d.source_key GLOB '*[^0-9A-HJKMNP-TV-Z]*'))
      OR length(d.checked_binding_digest)<>64 OR d.checked_binding_digest GLOB '*[^a-f0-9]*')
      AND (d.source_key IS NULL OR d.source_key NOT IN (SELECT value FROM json_each(?)))`;
  const queryAfter = db.query<DeferredInput, [string, string, string, number]>(`${candidates} AND d.event_id>? ORDER BY d.event_id LIMIT ?`);
  const queryFirst = db.query<DeferredInput, [string, string, number]>(`${candidates} ORDER BY d.event_id LIMIT ?`);
  const storedStmt = db.query<{ source_key: string | null }, [string]>("SELECT b.source_key FROM events e LEFT JOIN source_event_bindings b ON b.event_id=e.event_id WHERE e.event_id=?");
  const updateStmt = db.query("UPDATE extract_deferred_inputs SET checked_revision=?,checked_binding_digest=? WHERE event_id=?");
  const deniedSources = new Set<string>();
  for (let page = 0; page < 32; page++) {
    const excluded = JSON.stringify([...deniedSources]);
    let rows = after === null ? queryFirst.all(digest, excluded, EXTRACT_BATCH) : queryAfter.all(digest, excluded, after, EXTRACT_BATCH);
    if (rows.length === 0 && after !== null) rows = queryFirst.all(digest, excluded, EXTRACT_BATCH);
    if (rows.length === 0) return [];
    const selected = rows.flatMap((row) => {
      if (!validInput(row)) throw new Error("deferred extraction metadata is corrupt");
      const stored = storedStmt.get(row.event_id);
      if (stored === null) throw new Error("deferred extraction event is missing");
      if (stored.source_key !== row.source_key) throw new Error("deferred extraction source binding is corrupt");
      const grant = row.source_key === null ? null : grantOf(row.source_key);
      if (grant !== null && sourceExtractionDenied(grant, producer)) {
        deniedSources.add(grant.source_key);
        updateStmt.run(grant.revision, digest, row.event_id);
        return [];
      }
      const event = readEvent(db, row.event_id);
      if (event === null) throw new Error("deferred extraction event is missing");
      return [event];
    });
    if (selected.length > 0) return selected;
    advanceExtractCheckpoint(db, DEFERRED_SCAN_KEY, rows.at(-1)!.event_id);
  }
  return [];
}

function saveBatch(db: Database, batch: DurableExtractBatch, legacyManifest = false): void {
  const serializedDrafts =
    batch.filing_version === 2
      ? serializeDurableWorldDrafts(batch.drafts as readonly WorldDraftInsert[], batch.model_ref)
      : JSON.stringify(batch.drafts);
  db.query(
    `INSERT INTO extract_batches (previous_cursor,cursor,drafts,model_ref,created_at,input_ids,integrity,outcome,batch_mode,model_inputs,deferred_inputs)
     VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(previous_cursor) DO UPDATE SET
     cursor=excluded.cursor,drafts=excluded.drafts,model_ref=excluded.model_ref,input_ids=excluded.input_ids,integrity=excluded.integrity,outcome=excluded.outcome,
     batch_mode=excluded.batch_mode,model_inputs=excluded.model_inputs,deferred_inputs=excluded.deferred_inputs`,
  ).run(
    batch.previous_cursor ?? NULL_CURSOR, encodeCursor(batch.cursor), serializedDrafts, batch.model_ref,
    new Date().toISOString(), JSON.stringify(batch.input_ids), legacyManifest ? legacyIntegrity(batch) : integrity(batch),
    batch.outcome, batch.mode, legacyManifest ? null : JSON.stringify(batch.model_inputs), legacyManifest ? null : JSON.stringify(batch.deferred_inputs),
  );
}

export function journalWorldDrafts(
  db: Database,
  mined: MineResult,
  events: readonly CaptureEvent[],
  modelRef: string | null,
  producer?: ExtractionProducerPort,
): WorldDrafts {
  if (mined.world === undefined) throw new Error("producer v2 decision is incomplete");
  const { segment } = mined;
  const quoted = segment === undefined ? events : events.map((event) => segmentEvent(event, segment.start, segment.end));
  const planned = groundedWorldInput(db, quoted, mined.world.input.budget, segment === undefined && producer && isProducerV2(producer) ? producer : undefined);
  if (canonicalJson(planned.input) !== canonicalJson(mined.world.input)) throw new Error("extraction inputs changed during model call");
  const sentEvidenceWindows = mined.world.input.events.map((event) => ({
    event_id: event.event_id, start_utf16: segment?.start ?? 0, end_utf16: segment?.end ?? event.text.length, text: event.text,
  }));
  const decision = segment === undefined ? { input: planned.input, response: mined.world.response } : recordSegmentDecision(planned.input, mined.world.response, events[0]!, segment);
  const contextEvents = (segment === undefined ? planned.events : events).map((event) => {
    const accepted_at = eventAcceptedAt(db, event.event_id);
    if (accepted_at === null) throw new Error("produced claim source observation is unavailable");
    const source_key = sourceKey(db, event.event_id);
    return {
      ...event, accepted_at, source_key,
      subjects: source_key === null ? [] : event.subjects.map((subject) => ({ kind: "supplied" as const, id: subject.subject_id, namespace: { connector_id: event.connector_id, source_key } })),
    };
  });
  const pending: PendingClassifications = new Map();
  return prepareWorldDrafts(decision.response, decision.input, {
    events: contextEvents, supplied_refs: planned.refs, grounding: planned.grounding,
    witness_event_ids: new Set(events.map((e) => e.event_id)), sent_evidence_windows: sentEvidenceWindows, model_ref: modelRef,
    admits: (semantic) => {
      if (worldAssertionViolation(db, semantic, { pending }) !== null) return false;
      notePendingClassification(pending, semantic);
      return true;
    },
  });
}

export interface JournaledExtractBatch {
  readonly journaled: boolean;
  readonly dropped: readonly DroppedDraftV2[];
  readonly repeated: number;
}

export function journalExtractBatch(
  db: Database,
  mined: MineResult,
  modelRef: string | null,
  producer?: ExtractionProducerPort,
): JournaledExtractBatch {
  if (mined.mined.status !== "ok" || mined.cursor === null) return { journaled: false, dropped: [], repeated: 0 };
  return db.transaction((): JournaledExtractBatch => {
    requireAtomicExtractReplay(db);
    assertSourceEpoch(db, mined.source_epoch);
    if (readExtractCursor(db) !== mined.previous_cursor) throw new Error("extraction checkpoint changed during model call");
    const mode = mined.mode ?? "frontier";
    const events = batchEvents(db, mode, mined.previous_cursor, mined.cursor!, mined.model_inputs ?? []);
    const eventIds = events.map((event) => event.event_id);
    if (mined.input_ids !== undefined && !sameJson(mined.input_ids, eventIds)) throw new Error("extraction inputs changed during model call");
    const modelInputs = [...(mined.model_inputs ?? events.map((event) => sourceInput(db, event, producer)))];
    if (
      modelInputs.length === 0 || modelInputs.length > EXTRACT_BATCH ||
      modelInputs.some((input) => {
        const event = events.find((candidate) => candidate.event_id === input.event_id);
        return event === undefined || !sameJson(input, sourceInput(db, event, producer));
      })
    ) {
      throw new Error("source authorization changed during extraction");
    }
    if (mode === "deferred" && modelInputs.some((input) => !hasDeferredInput(db, input.event_id))) {
      throw new Error("deferred extraction inputs changed during model call");
    }
    if (db.query("SELECT 1 FROM extract_batches LIMIT 1").get() !== null) throw new Error("extraction decision already pending");
    const filingVersion = mined.filing_version ?? 1;
    const { segment } = mined;
    if (segment !== undefined && (filingVersion !== 2 || modelInputs.length !== 1 || modelInputs[0]!.event_id !== segment.event_id)) {
      throw new Error("extraction inputs changed during model call");
    }
    const sent = new Set(modelInputs.map((input) => input.event_id));
    const world = filingVersion === 2 ? journalWorldDrafts(db, mined, events.filter((event) => sent.has(event.event_id)), modelRef, producer) : null;
    const drafts = world === null ? mined.drafts : world.drafts;
    const dropped = world?.dropped ?? [];
    const repeated = world?.repeated ?? 0;
    if (world !== null && drafts.length === 0) return { journaled: false, dropped, repeated };
    if (drafts.length === 0) throw new Error("durable extraction batch is corrupt");
    if (segment !== undefined) journalSegment(db, segment);
    saveBatch(db, {
      filing_version: filingVersion, previous_cursor: mined.previous_cursor, cursor: mined.cursor!,
      drafts, filing_drafts: drafts, model_ref: modelRef, input_ids: eventIds, mode,
      model_inputs: modelInputs, deferred_inputs: [...(mined.deferred_inputs ?? [])], outcome: "ok", authorization_epoch: null,
    });
    readDurableExtractBatch(db, producer);
    return { journaled: true, dropped, repeated };
  }).immediate();
}

export function readDurableExtractBatch(db: Database, producer?: ExtractionProducerPort): DurableExtractBatch | null {
  return db.transaction(() => readStoredExtractBatch(db, true, producer)).immediate();
}

interface StoredExtractRow {
  previous_cursor: string; cursor: string; drafts: string; model_ref: string | null; created_at: string;
  input_ids: string | null; integrity: string | null; outcome: string; batch_mode: string;
  model_inputs: string | null; deferred_inputs: string | null;
}

const STORED_EXTRACT_FIELDS = [
  ["previous_cursor", 256, false], ["cursor", 256, false], ["drafts", 1_600_000, false],
  ["model_ref", 2_048, true], ["created_at", 64, false], ["input_ids", 4_096, true],
  ["integrity", 74, true], ["outcome", 16, false], ["batch_mode", 16, false],
  ["model_inputs", 8_192, true], ["deferred_inputs", 8_192, true],
] as const;
const STORED_EXTRACT_METADATA = STORED_EXTRACT_FIELDS.map(([f]) => `typeof(${f}) AS ${f}_type,octet_length(${f}) AS ${f}_bytes`).join(",");
const STORED_EXTRACT_BYTES = STORED_EXTRACT_FIELDS.map(([f]) => `CAST(${f} AS BLOB) AS ${f}`).join(",");

function storedExtractRows(db: Database): StoredExtractRow[] {
  return db.transaction(() => {
    const metadata = db.query<Record<string, string | number | null>, []>(`SELECT ${STORED_EXTRACT_METADATA} FROM extract_batches LIMIT 2`).all();
    if (metadata.length > 1) throw new Error("durable extraction batch is corrupt");
    if (metadata.length === 0) return [];
    for (const [field, maxBytes, nullable] of STORED_EXTRACT_FIELDS) {
      const kind = metadata[0]![`${field}_type`];
      const size = metadata[0]![`${field}_bytes`];
      if (kind === "null" && nullable && size === null) continue;
      if (kind !== "text" || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > maxBytes) {
        throw new Error("durable extraction batch is corrupt");
      }
    }
    const rows = db.query<Record<keyof StoredExtractRow, Uint8Array | null>, []>(`SELECT ${STORED_EXTRACT_BYTES} FROM extract_batches LIMIT 2`).all();
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    try {
      return rows.map((row) =>
        Object.fromEntries(STORED_EXTRACT_FIELDS.map(([field]) => [field, row[field] === null ? null : decoder.decode(row[field]!)])) as unknown as StoredExtractRow,
      );
    } catch {
      throw new Error("durable extraction batch is corrupt");
    }
  }).deferred();
}

const boundedStoredText = (value: unknown, maxBytes: number, nullable = false): boolean =>
  (nullable && value === null) || (typeof value === "string" && value.length <= maxBytes && Buffer.byteLength(value, "utf8") <= maxBytes);

function parseStoredExtractBatch(row: StoredExtractRow): DurableExtractBatch {
  const corrupt: () => never = () => { throw new Error("durable extraction batch is corrupt"); };
  if (
    Object.keys(row).sort().join(",") !== "batch_mode,created_at,cursor,deferred_inputs,drafts,input_ids,integrity,model_inputs,model_ref,outcome,previous_cursor" ||
    STORED_EXTRACT_FIELDS.some(([field, maxBytes, nullable]) => !boundedStoredText(row[field], maxBytes, nullable)) ||
    !isRfc3339(row.created_at)
  ) corrupt();
  const filingVersion = extractBatchFilingVersion(row.integrity);
  const cursor = parseCursor(row.cursor);
  const previous = row.previous_cursor === NULL_CURSOR ? null : parseCursor(row.previous_cursor);
  const validCursor = (value: LedgerCursor | null): value is LedgerCursor => value !== null && isUlid(value.event_id) && isRfc3339(value.accepted_at);
  let drafts: readonly (ClaimDraft | WorldDraftInsert)[];
  if (filingVersion === 2) {
    drafts = parseDurableWorldDrafts(row.drafts, row.model_ref);
  } else {
    const parsed = parseExtractResponse(`{"claims":${row.drafts}}`);
    if (!parsed.ok) corrupt();
    drafts = parsed.claims;
  }
  const legacyManifest = row.model_inputs === null && row.deferred_inputs === null;
  if (
    !validCursor(cursor) || (row.previous_cursor !== NULL_CURSOR && !validCursor(previous)) ||
    (row.integrity === null) !== (row.input_ids === null) ||
    ((row.model_inputs === null || row.deferred_inputs === null) && !legacyManifest) ||
    !["ok", "purged"].includes(row.outcome) || !["frontier", "deferred"].includes(row.batch_mode) ||
    (legacyManifest && (row.batch_mode !== "frontier" || filingVersion !== null)) ||
    (row.outcome === "ok" && drafts.length === 0)
  ) corrupt();
  const modelInputs = inputList(row.model_inputs, "model inputs");
  const deferredInputs = inputList(row.deferred_inputs, "deferred inputs");
  if ((!legacyManifest && row.outcome === "ok" && modelInputs.length === 0) || (row.batch_mode === "deferred" && deferredInputs.length > 0)) corrupt();
  let ids: string[] = [];
  if (row.input_ids !== null) {
    let decoded: unknown;
    try { decoded = JSON.parse(row.input_ids); } catch { throw new Error("durable extraction inputs changed"); }
    if (!Array.isArray(decoded) || decoded.length === 0 || decoded.length > EXTRACT_BATCH || !decoded.every(isUlid) ||
        new Set(decoded).size !== decoded.length || row.input_ids !== JSON.stringify(decoded)) {
      throw new Error("durable extraction inputs changed");
    }
    ids = decoded;
  }
  const original: DurableExtractBatch = {
    filing_version: filingVersion, previous_cursor: row.previous_cursor || null, cursor, drafts, filing_drafts: [],
    model_ref: row.model_ref, input_ids: ids, mode: row.batch_mode as DurableExtractBatch["mode"],
    model_inputs: modelInputs, deferred_inputs: deferredInputs, outcome: row.outcome as DurableExtractBatch["outcome"], authorization_epoch: null,
  };
  if (row.integrity !== null && row.integrity !== (legacyManifest ? legacyIntegrity(original) : integrity(original))) {
    throw new Error("durable extraction integrity mismatch");
  }
  if (!legacyManifest) {
    const modelIds = modelInputs.map((input) => input.event_id);
    const deferredIds = deferredInputs.map((input) => input.event_id);
    if (drafts.some((draft) => draftDirectEventIds(draft).some((id) => !modelIds.includes(id)))) {
      throw new Error("durable extraction provenance is invalid");
    }
    const order = new Map(ids.map((id, index) => [id, index]));
    if (
      row.input_ids !== null &&
      (ids.at(-1) !== cursor.event_id ||
        new Set([...modelIds, ...deferredIds]).size !== modelIds.length + deferredIds.length ||
        !orderedSubset(modelIds, order) || !orderedSubset(deferredIds, order) ||
        (row.batch_mode === "deferred" && !sameJson(modelIds, ids)))
    ) {
      throw new Error("durable extraction input partition is corrupt");
    }
  }
  return original;
}

function readStoredExtractBatch(db: Database, enforceConsent: boolean, producer?: ExtractionProducerPort): DurableExtractBatch | null {
  const rows = storedExtractRows(db);
  if (rows.length === 0) return null;
  if (rows.length !== 1) throw new Error("durable extraction batch is corrupt");
  const row = rows[0]!;
  if (enforceConsent && extractBatchFilingVersion(row.integrity) === null) throw new LegacyExtractReconciliationError();
  const stored = parseStoredExtractBatch(row);
  if (row.previous_cursor !== (readExtractCursor(db) ?? NULL_CURSOR)) throw new Error("durable extraction batch is corrupt");
  const { mode, cursor, model_inputs: modelInputs, deferred_inputs: deferredInputs } = stored;
  const legacyManifest = row.model_inputs === null && row.deferred_inputs === null;
  const events = batchEvents(db, mode, stored.previous_cursor, cursor, modelInputs, "durable extraction input is missing");
  const ids = events.map((event) => event.event_id);
  if (row.input_ids !== null && row.input_ids !== JSON.stringify(ids)) throw new Error("durable extraction inputs changed");
  if (legacyManifest) validateLegacyInputPartition(db, events, stored.drafts as readonly ClaimDraft[]);
  else validateInputPartition(db, mode, cursor, events, modelInputs, deferredInputs);
  const sent = modelInputs.length === 0 ? [...new Set(stored.drafts.flatMap((draft) => [...draftEventIds(draft)]))] : modelInputs.map((input) => input.event_id);
  if (stored.drafts.some((draft) => draftDirectEventIds(draft).some((id) => !sent.includes(id)))) {
    throw new Error("durable extraction provenance is invalid");
  }
  const view = filingDrafts(db, stored.drafts);
  const worldDrafts = stored.drafts.filter(isWorldDraft);
  for (const draft of worldDrafts) {
    if (draft.world_admission.schema === "kizuki.world-admission/v2") validateWorldGrounding(db, draft.world_admission.grounding, { restore: true });
  }
  const externalSent = [...new Set([...sent, ...worldDrafts.flatMap(worldGroundingEventIds)])].filter((id) => isExternalStoredEvent(db, id));
  const authorizationEpoch = enforceConsent ? sourcePolicyEpoch(db) : null;
  if (enforceConsent) {
    const bindingDigest = sourcePortBindingDigest(producer);
    if (
      (!legacyManifest &&
        (!sourceEventsAllowed(db, externalSent, { owner: false, purpose: "extract", model: true, ...(producer === undefined ? {} : { port: producer }) }) ||
          modelInputs.some((input) => externalSent.includes(input.event_id) && input.checked_binding_digest !== bindingDigest))) ||
      authorizationEpoch !== sourcePolicyEpoch(db)
    ) {
      throw new DurableExtractAuthorizationError();
    }
  }
  return { ...stored, input_ids: ids, filing_drafts: view, authorization_epoch: authorizationEpoch };
}

export function validateDurableExtractStorage(db: Database): void {
  readStoredExtractBatch(db, false);
}

function matchingDurableBatch(
  db: Database,
  batch: DurableExtractBatch,
  producer?: ExtractionProducerPort,
  checkReplayClaims = true,
): DurableExtractBatch | null {
  requireAtomicExtractReplay(db);
  if (batch.filing_version === null) throw new LegacyExtractReconciliationError();
  if (batch.authorization_epoch === null || batch.authorization_epoch !== sourcePolicyEpoch(db)) throw new DurableExtractAuthorizationError();
  if (producer !== undefined) for (const input of batch.model_inputs) activeExtractReplay(db, input.event_id, producer, checkReplayClaims);
  const current = readDurableExtractBatch(db, producer);
  return current !== null && integrity(current) === integrity(batch) && sameJson(current.filing_drafts, batch.filing_drafts) ? current : null;
}

function passedOver(mode: DurableExtractBatch["mode"], inputIds: readonly string[], modelInputs: readonly DeferredInput[], deferredInputs: readonly DeferredInput[]): string[] {
  if (mode === "deferred") return modelInputs.map((input) => input.event_id);
  const deferred = new Set(deferredInputs.map((input) => input.event_id));
  return inputIds.filter((id) => !deferred.has(id));
}

function finishDurableBatch(db: Database, batch: DurableExtractBatch, producer?: ExtractionProducerPort, runId?: string): void {
  const segment = journaledSegment(db, batch.model_inputs.map((input) => input.event_id));
  if (segment !== null && replayOperationId(db, segment.event_id) !== null) {
    if (producer === undefined || runId === undefined) throw new ExtractReplayError("unsettled_work");
    const replay = activeExtractReplay(db, segment.event_id, producer, false);
    const event = readLiveEvent(db, segment.event_id);
    const fingerprint = modelProducerFingerprint(producer);
    if (replay === null || event === null || fingerprint === null) throw new ExtractReplayError("replay_conflict");
    recordSegmentSettlement(
      db,
      { ...segment, content_hash: event.content_hash, producer_fingerprint: fingerprint, model_binding_digest: sourcePortBindingDigest(producer), replay_operation_id: replay.operation_id },
      runId,
      "nonempty",
    );
  }
  if (segment === null || !completeSegment(db, segment)) {
    insertDeferred(db, batch.deferred_inputs);
    if (batch.mode === "frontier") advanceExtractCheckpoint(db, EXTRACT_SOURCE_KEY, encodeCursor(batch.cursor));
    else completeDeferredInputs(db, batch.model_inputs);
    releaseSegmenting(db, passedOver(batch.mode, batch.input_ids, batch.model_inputs, batch.deferred_inputs));
  }
  db.query("DELETE FROM extract_batches WHERE previous_cursor = ?").run(batch.previous_cursor ?? NULL_CURSOR);
}

export function completeDurableExtractBatch(db: Database, batch: DurableExtractBatch, producer?: ExtractionProducerPort, runId?: string): boolean {
  return db.transaction(() => {
    const current = matchingDurableBatch(db, batch, producer);
    if (current === null) return false;
    finishDurableBatch(db, current, producer, runId);
    return true;
  }).immediate();
}

export type RefusedExtractDraft =
  | { readonly reason: "support_admission_conflict"; readonly support_key: string; readonly fields: readonly string[] }
  | { readonly reason: "subject_classified_twice"; readonly subject_id: string };

export interface FiledExtractBatch {
  readonly results: InsertClaimResult[];
  readonly refused: readonly RefusedExtractDraft[];
}

function classifiedTwice(): (draft: WorldDraftInsert) => string | null {
  const classified = new Set<string>();
  const twice = new Set<string>();
  return (draft) => {
    const classification = occurrenceClassification(draft);
    if (classification !== null) {
      if (classified.has(classification)) twice.add(draft.semantic.subject.id);
      classified.add(classification);
    }
    return assertionEndpoints(draft.semantic).find((ref) => ref.kind === "occurrence" && twice.has(ref.id))?.id ?? null;
  };
}

export function fileAndCompleteDurableExtractBatch(
  db: Database,
  batch: DurableExtractBatch,
  producer: ExtractionProducerPort,
  prepared: readonly PreparedClaimInsert[],
  runId?: string,
  refusing?: (refused: readonly RefusedExtractDraft[]) => void,
): FiledExtractBatch | null {
  if (db.inTransaction) throw new Error("extraction filing requires a top-level transaction");
  return db.transaction(() => {
    const current = matchingDurableBatch(db, batch, producer);
    if (current === null) return null;
    const signatures = historicalClaimSignatures(db, current.filing_drafts, current.model_ref);
    if (prepared.length !== signatures.length || prepared.some((op, index) => op.db !== db || op.signature !== signatures[index])) {
      throw new Error("prepared extraction drafts do not match the durable decision");
    }
    const results: InsertClaimResult[] = [];
    const refused: RefusedExtractDraft[] = [];
    const secondMention = classifiedTwice();
    for (const [index, operation] of prepared.entries()) {
      const draft = current.filing_drafts[index]!;
      const subject = isWorldDraft(draft) ? secondMention(draft) : null;
      if (subject !== null) { refused.push({ reason: "subject_classified_twice", subject_id: subject }); continue; }
      try {
        results.push(db.transaction(() => operation.apply())());
      } catch (error) {
        if (!(error instanceof AdmissionConflictError)) throw error;
        refused.push({ reason: "support_admission_conflict", support_key: error.support_key, fields: error.fields });
      }
    }
    if (matchingDurableBatch(db, current, producer, false) === null) throw new Error("extract decision changed during filing");
    finishDurableBatch(db, current, producer, runId);
    refusing?.(refused);
    return { results, refused };
  }).immediate();
}

export function purgeExtractInputs(db: Database, eventIds: ReadonlySet<string>, purge: { receipt_id: string; created_at: string }): void {
  if (tableExists(db, "extract_deferred_inputs")) deleteDeferred(db, [...eventIds]);
  if (!tableExists(db, "extract_batches")) return;
  let batch: DurableExtractBatch | null;
  let legacyManifest = false;
  let unhashedLegacy = false;
  try {
    const stored = db
      .query<{ legacy_manifest: number; unhashed: number }, []>(
        "SELECT model_inputs IS NULL AND deferred_inputs IS NULL AS legacy_manifest,integrity IS NULL AS unhashed FROM extract_batches LIMIT 1",
      )
      .get();
    legacyManifest = stored?.legacy_manifest === 1;
    unhashedLegacy = stored?.unhashed === 1;
    batch = readStoredExtractBatch(db, false);
  } catch {
    db.query("DELETE FROM extract_batches").run();
    clearPendingSegments(db);
    db.query("INSERT INTO extract_invalidations(purge_receipt_id,reason,created_at) VALUES (?, 'invalid_derived_journal', ?)").run(purge.receipt_id, purge.created_at);
    batch = null;
  }
  const previous = readExtractCursor(db);
  const previousBoundary = parseCursor(previous);
  let nextPrevious = previous;
  if (previousBoundary !== null && eventIds.has(previousBoundary.event_id)) {
    const surviving = db
      .query<{ event_id: string; accepted_at: string }, [string, string, string]>(
        "SELECT event_id,accepted_at FROM events WHERE accepted_at < ? OR (accepted_at = ? AND event_id <= ?) ORDER BY accepted_at DESC,event_id DESC",
      )
      .all(previousBoundary.accepted_at, previousBoundary.accepted_at, previousBoundary.event_id)
      .find((row) => !eventIds.has(row.event_id));
    nextPrevious = surviving === undefined ? null : encodeCursor(surviving);
    if (nextPrevious === null) db.query("DELETE FROM rail_cursors WHERE rail=? AND source_key=?").run(MODEL_PRODUCER_ID, EXTRACT_SOURCE_KEY);
    else advanceExtractCheckpoint(db, EXTRACT_SOURCE_KEY, nextPrevious);
  }
  if (
    batch === null ||
    (!batch.input_ids.some((id) => eventIds.has(id)) &&
      !batch.deferred_inputs.some((input) => eventIds.has(input.event_id)) &&
      !batch.drafts.some((d) => draftEventIds(d).some((id) => eventIds.has(id))) &&
      nextPrevious === previous)
  ) return;
  const remaining = batch.input_ids.filter((id) => !eventIds.has(id));
  db.query("DELETE FROM extract_batches").run();
  if (remaining.length === 0) { clearPendingSegments(db); return; }
  const last = remaining.at(-1)!;
  saveBatch(db, {
    ...batch, previous_cursor: nextPrevious, input_ids: remaining,
    cursor: { event_id: last, accepted_at: eventAcceptedAt(db, last)! },
    model_inputs: batch.model_inputs.filter((input) => !eventIds.has(input.event_id)),
    deferred_inputs: batch.deferred_inputs.filter((input) => !eventIds.has(input.event_id)),
    drafts: batch.drafts.filter((draft) => !draftEventIds(draft).some((id) => eventIds.has(id))),
    filing_drafts: [], outcome: "purged", authorization_epoch: null,
  }, legacyManifest);
  if (unhashedLegacy) db.query("UPDATE extract_batches SET input_ids=NULL,integrity=NULL WHERE previous_cursor=?").run(nextPrevious ?? NULL_CURSOR);
}

function parseCursor(raw: string | null): LedgerCursor | null {
  if (raw === null || raw.length === 0) return null;
  const split = raw.indexOf("\t");
  return split <= 0 || split === raw.length - 1 ? null : { accepted_at: raw.slice(0, split), event_id: raw.slice(split + 1) };
}

const quoted = (event: CaptureEvent): QuotedEvent => ({
  event_id: event.event_id, connector_id: event.connector_id, occurred_at: event.occurred_at,
  observed_at: event.observed_at, text: event.text, subjects: event.subjects, taint: "untrusted",
});

export function readExtractCursor(db: Database): string | null {
  return readRailCursor(db, MODEL_PRODUCER_ID, EXTRACT_SOURCE_KEY);
}

export function commitExtractCursor(db: Database, mined: MineResult, runId?: string, producer?: ExtractionProducerPort): boolean {
  if (!shouldAdvanceExtractCursor(mined.mined) || mined.cursor === null) return false;
  const boundary = mined.cursor;
  return db.transaction(() => {
    requireAtomicExtractReplay(db);
    assertSourceEpoch(db, mined.source_epoch);
    if (readExtractCursor(db) !== mined.previous_cursor) return false;
    const mode = mined.mode ?? "frontier";
    if (mined.denied_frontier !== undefined) {
      const proof = mined.denied_frontier;
      const inputs = mined.deferred_inputs ?? [];
      if (
        mode !== "frontier" || mined.mined.status !== "deferred" || mined.drafts.length !== 0 || mined.world !== undefined ||
        mined.segment !== undefined || mined.skipped !== undefined || (mined.model_inputs?.length ?? 0) !== 0 ||
        proof.binding_digest !== sourcePortBindingDigest(proof.producer) || inputs.length === 0
      ) return false;
      const current = deniedFrontier(db, parseCursor(mined.previous_cursor), proof.producer, undefined, inputs.length);
      if (
        current === null || encodeCursor(current.cursor) !== encodeCursor(boundary) ||
        !sameJson(current.inputs, inputs) || !sameJson(mined.input_ids, inputs.map((input) => input.event_id))
      ) return false;
      queueDeniedFrontier(db, inputs);
      advanceExtractCheckpoint(db, EXTRACT_SOURCE_KEY, encodeCursor(boundary));
      return true;
    }
    const events = batchEvents(db, mode, mined.previous_cursor, boundary, mined.model_inputs ?? [], "deferred extraction input is missing");
    const eventIds = events.map((event) => event.event_id);
    if (mined.input_ids !== undefined && !sameJson(mined.input_ids, eventIds)) return false;
    const inputs = mined.model_inputs ?? [];
    if (mode === "deferred" && inputs.some((input) => !hasDeferredInput(db, input.event_id))) return false;
    const { segment } = mined;
    if (mined.replay !== undefined || (segment !== undefined && replayOperationId(db, segment.event_id) !== null)) {
      const settlement = mined.empty_segment_settlement;
      if (producer === undefined || runId === undefined || segment === undefined || settlement === undefined || mined.mined.status !== "empty") {
        throw new ExtractReplayError("segment_changed");
      }
      const replay = activeExtractReplay(db, segment.event_id, producer);
      const event = readLiveEvent(db, segment.event_id);
      if (
        replay === null || replay.operation_id !== mined.replay?.operation_id || segment.end > replay.end_utf16 ||
        settlement.replay_operation_id !== replay.operation_id || settlement.event_id !== segment.event_id ||
        settlement.start !== segment.start || settlement.end !== segment.end || settlement.chars !== segment.chars ||
        settlement.content_hash !== event?.content_hash || settlement.producer_fingerprint !== modelProducerFingerprint(producer) ||
        settlement.model_binding_digest !== sourcePortBindingDigest(producer)
      ) {
        throw new ExtractReplayError("segment_changed");
      }
    }
    if (segment !== undefined) {
      if (segmentStart(db, segment.event_id) !== segment.start) return false;
      if (runId !== undefined && mined.empty_segment_settlement !== undefined) recordSegmentSettlement(db, mined.empty_segment_settlement, runId, "empty");
      if (completeSegment(db, segment)) return true;
    }
    if (mode === "deferred") completeDeferredInputs(db, inputs);
    else {
      insertDeferred(db, mined.deferred_inputs ?? []);
      advanceExtractCheckpoint(db, EXTRACT_SOURCE_KEY, encodeCursor(boundary));
    }
    if (mined.skipped !== undefined) recordSkip(db, mined.skipped);
    releaseSegmenting(db, passedOver(mode, eventIds, inputs, mined.deferred_inputs ?? []));
    return true;
  }).immediate();
}

export function extractDecisionCurrent(db: Database, mined: MineResult): boolean {
  if (readExtractCursor(db) !== mined.previous_cursor) return false;
  if (mined.source_epoch !== undefined && mined.source_epoch !== sourcePolicyEpoch(db)) return false;
  const stored = db.query("SELECT 1 FROM events WHERE event_id=?");
  if (!(mined.input_ids ?? []).every((id) => stored.get(id) !== null)) return false;
  if (mined.segment !== undefined && segmentStart(db, mined.segment.event_id) !== mined.segment.start) return false;
  return mined.mode !== "deferred" || (mined.model_inputs ?? []).every((input) => hasDeferredInput(db, input.event_id));
}

function requeueIfEligible(db: Database, eventId: string): boolean {
  const event = readEvent(db, eventId);
  if (event === null || !extractEligible(db, event)) return false;
  insertDeferred(db, [sourceInput(db, event, undefined)]);
  return true;
}

export function retrySkippedRecords(db: Database): number {
  return db.transaction(() => {
    let requeued = 0;
    for (const skipped of listSkippedRecords(db)) {
      const eligible = requeueIfEligible(db, skipped.event_id);
      if (eligible) requeued += 1;
      requeueSkipped(db, skipped.event_id, eligible);
    }
    return requeued;
  }).immediate();
}

export function requeuePassedOverRecords(db: Database, eventIds: readonly string[]): number {
  if (!db.inTransaction) throw new Error("requeuing passed-over records requires a transaction");
  return eventIds.reduce((queued, id) => queued + (requeueIfEligible(db, id) ? 1 : 0), 0);
}

export type WorldRequestLimits = Pick<ExtractionConfig, "records_per_request"> & WorldRequestBudget;

export function mineLiveDrafts(db: Database, producer: ProducerPort, limits?: WorldRequestLimits): Promise<MineResult>;
export function mineLiveDrafts(db: Database, producer: ProducerV2Port, limits?: WorldRequestLimits): Promise<MineResult>;
export async function mineLiveDrafts(
  db: Database,
  producer: ExtractionProducerPort,
  limits: WorldRequestLimits = DEFAULT_EXTRACTION_CONFIG,
): Promise<MineResult> {
  const prefiltered = new Map<string, PrefilterReason>();
  const mined = await mineBatch(db, producer, limits, prefiltered);
  if (prefiltered.size === 0 || mined.cursor === null || (mined.segment !== undefined && mined.segment.end < mined.segment.chars)) {
    return mined;
  }
  const counts: Partial<Record<PrefilterReason, number>> = {};
  for (const id of mined.input_ids ?? []) {
    const reason = prefiltered.get(id);
    if (reason !== undefined) counts[reason] = (counts[reason] ?? 0) + 1;
  }
  return Object.keys(counts).length === 0 ? mined : { ...mined, prefiltered: counts };
}

export function replayedPrefilterCounts(
  db: Database,
  batch: DurableExtractBatch,
  producer: ExtractionProducerPort,
): Readonly<Partial<Record<PrefilterReason, number>>> | undefined {
  if (batch.filing_version === null || batch.mode !== "frontier" || readExtractCursor(db) === batch.previous_cursor) return undefined;
  const requested = new Set([...batch.model_inputs, ...batch.deferred_inputs].map((input) => input.event_id));
  const counts: Partial<Record<PrefilterReason, number>> = {};
  for (const id of batch.input_ids) {
    if (requested.has(id) || !sourceEventsAllowed(db, [id], { owner: false, purpose: "extract", model: true, port: producer })) continue;
    const event = readEvent(db, id);
    if (event === null || !extractEligible(db, event)) continue;
    const reason = prefilterReason(event);
    if (reason !== null) counts[reason] = (counts[reason] ?? 0) + 1;
  }
  return Object.keys(counts).length === 0 ? undefined : counts;
}

async function mineBatch(
  db: Database,
  producer: ExtractionProducerPort,
  limits: WorldRequestLimits,
  prefiltered: Map<string, PrefilterReason>,
): Promise<MineResult> {
  requireAtomicExtractReplay(db);
  const replayEvent = activeExtractReplayEvent(db, producer);
  const previous_cursor = readExtractCursor(db);
  const source_epoch = sourcePolicyEpoch(db);
  const reply = (mined: ExtractMine, extra: Partial<MineResult> = {}): MineResult => ({ drafts: [], previous_cursor, cursor: null, ...extra, mined });
  const denied = (): MineResult => reply({ status: "unavailable", reason: "source authorization unavailable" });
  const v2 = isProducerV2(producer);
  if ((source_epoch > 0 && isEpochZeroProducerPort(producer)) || !sourceEventsAllowed(db, [], { owner: false, purpose: "extract", model: true, port: producer })) {
    return denied();
  }
  const grantOf = extractionSourceLookup(db);
  const scope = { owner: false, purpose: "extract" as const, model: true, port: producer, grantOf };
  const loadReplayEvent = (eventId: string): CaptureEvent => {
    const event = readLiveEvent(db, eventId);
    if (event === null || !extractEligible(db, event) || !sourceEventsAllowed(db, [eventId], scope)) throw new ExtractReplayError("segment_changed");
    return event;
  };
  let mode: "frontier" | "deferred" = "frontier";
  let cursor: LedgerCursor | null = null;
  let inputIds: string[] = [];
  let modelInputs: DeferredInput[] = [];
  let deferredInputs: DeferredInput[] = [];
  let usable: CaptureEvent[] = [];
  let frontierEvents: readonly CaptureEvent[] = [];

  const queued = db.transaction(() => {
    if (replayEvent !== null) {
      const input = db.query<DeferredInput, [string]>("SELECT * FROM extract_deferred_inputs WHERE event_id=?").get(replayEvent);
      if (input === null) return [];
      if (!validInput(input) || input.source_key !== sourceKey(db, replayEvent)) throw new ExtractReplayError("segment_changed");
      return [loadReplayEvent(replayEvent)];
    }
    const eligible: CaptureEvent[] = [];
    for (const event of queuedEvents(db, producer, grantOf)) {
      if (extractEligible(db, event)) eligible.push(event);
      else deleteDeferred(db, [event.event_id]);
    }
    return eligible;
  }).immediate();

  if (queued.length > 0) {
    usable = queued.filter((event) => sourceEventsAllowed(db, [event.event_id], scope));
    if (replayEvent !== null && usable[0]?.event_id !== replayEvent) throw new ExtractReplayError("segment_changed");
    const usableIds = new Set(usable.map((e) => e.event_id));
    if (replayEvent === null) {
      db.transaction(() => {
        assertSourceEpoch(db, source_epoch);
        const update = db.query("UPDATE extract_deferred_inputs SET source_key=?,checked_revision=?,checked_binding_digest=? WHERE event_id=?");
        for (const event of queued) {
          if (usableIds.has(event.event_id)) continue;
          const input = sourceInput(db, event, producer);
          update.run(input.source_key, input.checked_revision, input.checked_binding_digest, input.event_id);
        }
        if (usable.length === 0) advanceExtractCheckpoint(db, DEFERRED_SCAN_KEY, queued.at(-1)!.event_id);
      }).immediate();
    }
    if (usable.length > 0) {
      const firstSkipped = usable.findIndex((event) => prefilterReason(event) !== null);
      const skipping = firstSkipped === 0;
      const boundary = skipping ? usable.findIndex((event) => prefilterReason(event) === null) : firstSkipped;
      if (boundary > 0) usable = usable.slice(0, boundary);
      mode = "deferred";
      inputIds = usable.map((event) => event.event_id);
      modelInputs = usable.map((event) => sourceInput(db, event, producer));
      cursor = cursorForEvent(db, usable.at(-1)!.event_id, "deferred extraction input is missing");
      if (skipping) {
        if (replayEvent !== null) throw new ExtractReplayError("segment_changed");
        for (const event of usable) prefiltered.set(event.event_id, prefilterReason(event)!);
        return reply({ status: "empty" }, { source_epoch, cursor, input_ids: inputIds, mode, model_inputs: modelInputs, deferred_inputs: [] });
      }
    }
  }

  if (usable.length === 0) {
    const deniedPage = source_epoch === 0 || replayEvent !== null ? null : deniedFrontier(db, parseCursor(previous_cursor), producer, grantOf);
    if (deniedPage !== null && deniedPage.inputs.length >= EXTRACT_BATCH) {
      return reply(
        { status: "deferred", count: deniedPage.inputs.length },
        {
          source_epoch, cursor: deniedPage.cursor, mode: "frontier",
          input_ids: deniedPage.inputs.map((input) => input.event_id), model_inputs: [], deferred_inputs: deniedPage.inputs,
          denied_frontier: { producer, binding_digest: sourcePortBindingDigest(producer) },
        },
      );
    }
    const batch =
      replayEvent === null
        ? readSince(db, parseCursor(previous_cursor), EXTRACT_BATCH)
        : (() => {
            const event = loadReplayEvent(replayEvent);
            const accepted_at = eventAcceptedAt(db, replayEvent);
            if (accepted_at === null) throw new ExtractReplayError("segment_changed");
            const previous = parseCursor(previous_cursor);
            const earlier = db
              .query(
                `SELECT 1 FROM events
                  WHERE (accepted_at < ? OR (accepted_at = ? AND event_id < ?))
                    AND (? IS NULL OR accepted_at > ? OR (accepted_at = ? AND event_id > ?)) LIMIT 1`,
              )
              .get(accepted_at, accepted_at, replayEvent, previous?.accepted_at ?? null, previous?.accepted_at ?? null, previous?.accepted_at ?? null, previous?.event_id ?? null);
            if (earlier !== null || (previous !== null && (accepted_at < previous.accepted_at || (accepted_at === previous.accepted_at && replayEvent <= previous.event_id)))) {
              throw new ExtractReplayError("segment_changed");
            }
            return { events: [event], cursor: { event_id: replayEvent, accepted_at } };
          })();
    if (batch.events.length === 0 || batch.cursor === null) {
      if (replayEvent !== null) throw new ExtractReplayError("segment_changed");
      return reply({ status: "empty" });
    }
    cursor = batch.cursor;
    frontierEvents = batch.events;
    inputIds = batch.events.map((event) => event.event_id);
    const eligible = db.transaction(() => batch.events.filter((event) => extractEligible(db, event))).immediate();
    const authorized = eligible.filter((event) => sourceEventsAllowed(db, [event.event_id], scope));
    usable = authorized.filter((event) => {
      const reason = prefilterReason(event);
      if (reason !== null) prefiltered.set(event.event_id, reason);
      return reason === null;
    });
    modelInputs = usable.map((event) => sourceInput(db, event, producer));
    const authorizedIds = new Set(authorized.map((event) => event.event_id));
    deferredInputs = source_epoch === 0 ? [] : eligible.filter((event) => !authorizedIds.has(event.event_id)).map((event) => sourceInput(db, event, producer));
    if (usable.length === 0) {
      if (source_epoch > 0) {
        if (replayEvent !== null) throw new ExtractReplayError("segment_changed");
        return reply({ status: "deferred", count: deferredInputs.length }, { source_epoch, cursor, input_ids: inputIds, mode, model_inputs: [], deferred_inputs: deferredInputs });
      }
      return reply({ status: "empty" }, { source_epoch, cursor, input_ids: inputIds, mode, model_inputs: [], deferred_inputs: [] });
    }
  }

  if (replayEvent !== null && usable[0]?.event_id !== replayEvent) throw new ExtractReplayError("segment_changed");

  const knownBySubject = new Map<string, ReturnType<typeof listClaims>>();
  const inputFor = (events: readonly CaptureEvent[]): ProduceInput => {
    const subjects = new Set(events.flatMap((event) => event.subjects.map((subject) => subject.subject_id)));
    const known = [...subjects]
      .sort()
      .flatMap((subject) => {
        let claims = knownBySubject.get(subject);
        if (claims === undefined) {
          claims = listClaims(db, {
            status: "live", keyed: true, subject, limit: 32,
            filter: (claim) => {
              if (!sourceEventsAllowed(db, claim.provenance, scope)) return false;
              try { requireExternalEvents(db, claim.provenance); return true; }
              catch (error) { if (!(error instanceof SelfOriginError)) throw error; return false; }
            },
          });
          knownBySubject.set(subject, claims);
        }
        return claims;
      })
      .slice(0, 32);
    return {
      events: events.map(quoted),
      context: {
        subjects: events.flatMap((event) => event.subjects),
        known_claims: known.map((c) => ({ claim_id: c.claim_id, subject: c.subject, predicate: c.predicate, object: c.object, polarity: c.polarity, confidence: c.confidence })),
        predicates: [...predicateIds()],
      },
      budget: { max_calls: 2, max_input_tokens: 8_000, max_output_tokens: 2_000 },
    };
  };

  let selectedCount = v2 ? 0 : 1;
  let selectedInput: ProduceInput | ProduceInputV2 = v2 ? worldInput(db, usable.slice(0, 1), limits, producer) : inputFor(usable.slice(0, 1));
  let oversized = false;
  if (v2) {
    const resuming = usable.findIndex((event) => event.event_id === replayEvent || segmentStart(db, event.event_id) > 0);
    const whole = Math.min(resuming < 0 ? usable.length : resuming, limits.records_per_request);
    for (let count = 1; count <= whole; count++) {
      try {
        const plan = planModelExtractionV2(worldInput(db, usable.slice(0, count), limits, producer), modelProducerInputTokenOverhead(producer));
        if (plan.status === "ready") { selectedCount = count; selectedInput = plan.input; }
      } catch {
        // Structural bounds are host-side refusal.
      }
    }
    oversized = selectedCount === 0;
    if (oversized) selectedCount = 1;
  } else {
    for (let count = 1; count <= usable.length; count++) {
      const candidate = count === 1 ? (selectedInput as ProduceInput) : inputFor(usable.slice(0, count));
      const plan = planModelExtraction(candidate, modelProducerInputTokenOverhead(producer));
      if (plan.status === "ready" && plan.calls.length === 1) { selectedCount = count; selectedInput = candidate; }
    }
  }
  if (selectedCount < usable.length) {
    usable = usable.slice(0, selectedCount);
    modelInputs = modelInputs.slice(0, selectedCount);
    const last = usable.at(-1)!;
    cursor = cursorForEvent(db, last.event_id, "extraction prefix input is missing");
    inputIds =
      mode === "frontier"
        ? frontierEvents.slice(0, frontierEvents.findIndex((event) => event.event_id === last.event_id) + 1).map((event) => event.event_id)
        : usable.map((event) => event.event_id);
    const included = new Set(inputIds);
    deferredInputs = deferredInputs.filter((input) => included.has(input.event_id));
  }
  if (db.transaction(() => usable.filter((event) => extractEligible(db, event))).immediate().length !== usable.length) {
    return reply({ status: "unavailable", reason: "event origin changed before extraction" });
  }
  const baseResult: SegmentMineBase = {
    ...(v2 ? { filing_version: 2 as const } : {}),
    source_epoch, previous_cursor, cursor, input_ids: inputIds, mode, model_inputs: modelInputs, deferred_inputs: deferredInputs,
  };
  if (oversized) {
    if (source_epoch !== sourcePolicyEpoch(db)) return denied();
    return mineRecordSegment(db, producer as ProducerV2Port, usable[0]!, limits, denied, baseResult);
  }
  selectedInput = v2 ? worldInput(db, usable, limits, producer) : inputFor(usable);
  const selectedIds = new Set(usable.map((event) => event.event_id));
  if (source_epoch !== sourcePolicyEpoch(db)) return denied();
  const produced = isProducerV2(producer)
    ? (await invokeProducerV2(producer, selectedInput as ProduceInputV2)).result
    : (await invokeProducer(producer, selectedInput as ProduceInput)).result;
  if (source_epoch !== sourcePolicyEpoch(db)) return denied();
  usable = db.transaction(() => usable.filter((event) => extractEligible(db, event))).immediate();
  if (usable.length === 0) return { ...baseResult, mined: { status: "empty" }, drafts: [] };
  if (v2 && usable.length !== selectedIds.size) return denied();
  if (!v2 && produced.status === "ok" && "claims" in produced && produced.claims.some((draft) => draft.event_ids.some((id) => !selectedIds.has(id)))) {
    return denied();
  }
  if (produced.status !== "ok") return { ...baseResult, mined: { status: produced.status, reason: produced.reason }, drafts: [] };
  if ("response" in produced) {
    const count = produced.response.claims.length;
    return {
      ...baseResult,
      mined: count === 0 ? { status: "empty" } : { status: "ok", count },
      drafts: [],
      ...(count > 0 ? { world: { input: selectedInput as ProduceInputV2, response: produced.response } } : {}),
    };
  }
  const usableSet = new Set(usable.map((e) => e.event_id));
  const drafts = produced.claims.filter((draft) => draft.event_ids.every((id) => usableSet.has(id)));
  return { ...baseResult, mined: drafts.length === 0 ? { status: "empty" } : { status: "ok", count: drafts.length }, drafts };
}

type SegmentMineBase = Omit<MineResult, "mined" | "drafts">;

async function mineRecordSegment(
  db: Database,
  producer: ProducerV2Port,
  record: CaptureEvent,
  limits: WorldRequestLimits,
  denied: () => MineResult,
  base: SegmentMineBase,
): Promise<MineResult> {
  const start = segmentStart(db, record.event_id);
  const chars = record.text.length;
  const reply = (mined: ExtractMine, extra?: Partial<MineResult>): MineResult => ({ ...base, mined, drafts: [], ...extra });
  if (chars === 0) return reply({ status: "empty" });
  const replay = activeExtractReplay(db, record.event_id, producer);
  const fingerprint = modelProducerFingerprint(producer);
  const overhead = modelProducerInputTokenOverhead(producer);
  if (overhead > 0) {
    const end = Math.min(chars, start + ((record.text.codePointAt(start) ?? 0) > 0xffff ? 2 : 1));
    if (planModelExtractionV2(worldInput(db, [segmentEvent(record, start, end)], limits), overhead).status === "rejected") {
      return reply({ status: "rejected", reason: "budget_exhausted" });
    }
  }
  const planned = planRecordSegment(db, record, start, limits, replay?.end_utf16, overhead);
  if (replay !== null) base = { ...base, replay };
  if (planned === "unfit" && overhead > 0) return reply({ status: "rejected", reason: "budget_exhausted" });
  if (planned === "unsplittable" || planned === "unfit") {
    if (replay !== null) return reply({ status: "unavailable", reason: "approved replay segment does not fit the request budget" });
    return reply(
      { status: "skipped", reason: planned === "unsplittable" ? "no safe split fits one request" : "no request fits a segment" },
      { skipped: { event_id: record.event_id, chars, done: start } },
    );
  }
  const segment: RecordSegment = { event_id: record.event_id, start, end: planned.end, chars };
  const produced = (await invokeProducerV2(producer, planned.input)).result;
  if (base.source_epoch !== sourcePolicyEpoch(db)) return denied();
  if (!db.transaction(() => extractEligible(db, record)).immediate()) return reply({ status: "empty" });
  if (produced.status !== "ok") return reply({ status: produced.status, reason: produced.reason }, { segment });
  if (replay !== null) activeExtractReplay(db, record.event_id, producer);
  if (produced.response.claims.length === 0) {
    return reply({ status: "empty" }, {
      segment,
      ...(fingerprint === null || (produced.dropped?.length ?? 0) !== 0 ? {} : {
        empty_segment_settlement: {
          ...segment, content_hash: record.content_hash, producer_fingerprint: fingerprint,
          model_binding_digest: sourcePortBindingDigest(producer), replay_operation_id: replay?.operation_id ?? null,
        },
      }),
    });
  }
  return reply({ status: "ok", count: produced.response.claims.length }, { segment, world: { input: planned.input, response: produced.response } });
}

function planRecordSegment(
  db: Database,
  record: CaptureEvent,
  start: number,
  limits: WorldRequestLimits,
  replayEnd?: number,
  inputTokenOverhead = 0,
): { readonly input: ProduceInputV2; readonly end: number } | "unsplittable" | "unfit" {
  let limit = MAX_V2_QUOTED_UTF16;
  for (let attempt = 0; attempt < 8 && limit > 0; attempt++) {
    const naturalEnd = segmentEnd(record.text, start, limit);
    const end = naturalEnd === null ? null : Math.min(naturalEnd, replayEnd ?? naturalEnd);
    if (end === null) return "unsplittable";
    let plan: ReturnType<typeof planModelExtractionV2>;
    try { plan = planModelExtractionV2(worldInput(db, [segmentEvent(record, start, end)], limits), inputTokenOverhead); }
    catch { return "unfit"; }
    if (plan.status === "ready") return { input: plan.input, end };
    if (plan.diagnostic.rule !== "max_input_tokens") return "unfit";
    limit = escapeFenceText(record.text.slice(start, end)).length - (plan.diagnostic.requested - plan.diagnostic.limit) * CHARS_PER_TOKEN;
  }
  return "unfit";
}
