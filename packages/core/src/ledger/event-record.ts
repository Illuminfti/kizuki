import type { Database } from "bun:sqlite";
import { EVENT_LIMITS, EVENT_SCHEMA, validateEventInput, type CaptureEvent } from "../contracts/event";
import { computeOriginBinding, nativeRequestDigest } from "./event-origin-binding";
import { isRfc3339 } from "../util/time";
import { computeContentHash, computeLegacyContentHash, sha256Hex } from "../util/hash";
import { isUlid } from "../util/ulid";
import { snapshotDataRecord, utf8ByteLength } from "../util/validate";

export class EventRecordError extends Error {
  readonly code = "event_record_invalid";
  constructor() { super("event record is invalid"); }
}

export type LegacyEventRecord = Omit<CaptureEvent, "origin_binding_version" | "origin_binding_kind" | "origin_binding">;

/** Shape/hash parsing for unpublished restore staging, not admission validation. */
export function parseEventRecord(raw: unknown, format: "legacy"): LegacyEventRecord;
export function parseEventRecord(raw: unknown, format: "current"): CaptureEvent;
export function parseEventRecord(raw: unknown, format: "legacy" | "current"): LegacyEventRecord | CaptureEvent;
export function parseEventRecord(raw: unknown, format: "legacy" | "current"): LegacyEventRecord | CaptureEvent {
  const errors: string[] = [];
  const data = snapshotDataRecord(raw, "event", errors, 21);
  if (data === undefined || errors.length > 0) throw new EventRecordError();
  const { event_id, content_hash, ...rest } = data;
  if (typeof event_id !== "string" || !isUlid(event_id) ||
      typeof content_hash !== "string" || !/^[a-f0-9]{64}$/.test(content_hash)) throw new EventRecordError();
  let input: Record<string, unknown> = rest;
  let version: 1 | 2 = 1;
  let origin: "external" | "self" = "external";
  if (format === "current") {
    const { content_hash_version, text_hash, origin: storedOrigin,
      origin_binding_version, origin_binding_kind, origin_binding, ...envelope } = rest;
    if ((content_hash_version !== 1 && content_hash_version !== 2) ||
        typeof text_hash !== "string" || !/^[a-f0-9]{64}$/.test(text_hash) ||
        (storedOrigin !== "external" && storedOrigin !== "self") || origin_binding_version !== 1 ||
        !["capture", "native", "legacy"].includes(origin_binding_kind as string) ||
        typeof origin_binding !== "string" || !/^[a-f0-9]{64}$/.test(origin_binding)) throw new EventRecordError();
    input = envelope;
    version = content_hash_version;
    origin = storedOrigin;
  }
  const checked = validateEventInput(input);
  if (!checked.ok) throw new EventRecordError();
  const expected = version === 1 ? computeLegacyContentHash(checked.value) : computeContentHash(checked.value);
  const textHash = sha256Hex(checked.value.text);
  if (content_hash !== expected || (format === "current" && rest["text_hash"] !== textHash)) throw new EventRecordError();
  const event: LegacyEventRecord = { ...checked.value, event_id, content_hash, content_hash_version: version, text_hash: textHash, origin };
  return format === "legacy" ? event : { ...event, origin_binding_version: 1,
    origin_binding_kind: rest["origin_binding_kind"] as CaptureEvent["origin_binding_kind"],
    origin_binding: rest["origin_binding"] as string };
}

export function validateEventRecord(raw: unknown, context: {
  accepted_at: string; native_request_digest: string | null;
}): CaptureEvent {
  const event = parseEventRecord(raw, "current");
  const proof = context.native_request_digest;
  if (!isRfc3339(context.accepted_at) || context.accepted_at.length > EVENT_LIMITS.timestampBytes ||
      (proof !== null && !/^[a-f0-9]{64}$/.test(proof)) ||
      (event.origin_binding_kind === "capture" && proof !== null) ||
      (event.origin_binding_kind === "native" && proof === null) ||
      (proof !== null && (event.origin !== "external" || event.connector_id !== "kizuki.owner")) ||
      event.origin_binding !== computeOriginBinding(event, context.accepted_at, event.origin_binding_kind, proof)) {
    throw new EventRecordError();
  }
  return event;
}

export interface EventRow {
  event_id: string;
  connector_id: string;
  source_record_id: string;
  kind: string;
  occurred_at: string;
  observed_at: string;
  text: string;
  subjects: string;
  sensitivity_hint: string | null;
  deleted: number;
  attachments: string;
  metadata: string;
  content_hash: string;
  accepted_at: string;
  content_hash_version: 1 | 2;
  text_hash: string;
  origin: "external" | "self";
  origin_binding_version: 1;
  origin_binding_kind: CaptureEvent["origin_binding_kind"];
  origin_binding: string;
}

function parseField(raw: string): unknown {
  if (typeof raw !== "string" || raw.length > EVENT_LIMITS.eventBytes ||
      utf8ByteLength(raw) > EVENT_LIMITS.eventBytes) throw new EventRecordError();
  try { return JSON.parse(raw); } catch { throw new EventRecordError(); }
}

function eventFields(row: EventRow, format: "legacy" | "current") {
  return {
    schema: EVENT_SCHEMA, event_id: row.event_id, connector_id: row.connector_id,
    source_record_id: row.source_record_id, kind: row.kind,
    occurred_at: row.occurred_at, observed_at: row.observed_at, text: row.text,
    subjects: parseField(row.subjects),
    ...(row.sensitivity_hint === null ? {} : { sensitivity_hint: row.sensitivity_hint }),
    deleted: row.deleted === 1, attachments: parseField(row.attachments), metadata: parseField(row.metadata),
    content_hash: row.content_hash,
    ...(format === "legacy" ? {} : {
      content_hash_version: row.content_hash_version, text_hash: row.text_hash, origin: row.origin,
      origin_binding_version: row.origin_binding_version, origin_binding_kind: row.origin_binding_kind,
      origin_binding: row.origin_binding,
    }),
  };
}

/** Check serialized field bounds before parsing historical or duplicate rows. */
export function eventFromRow(row: EventRow, db: Database, format: "legacy"): LegacyEventRecord;
export function eventFromRow(row: EventRow, db: Database, format?: "current"): CaptureEvent;
export function eventFromRow(row: EventRow, db: Database, format: "legacy" | "current" = "current"): LegacyEventRecord | CaptureEvent {
  if ((row.deleted !== 0 && row.deleted !== 1) || !isRfc3339(row.accepted_at) || row.accepted_at.length > EVENT_LIMITS.timestampBytes) throw new EventRecordError();
  if (format === "legacy") return parseEventRecord(eventFields(row, format), format);
  try {
    const digest = nativeRequestDigest(db, row.event_id);
    const memo = validatedRowsOf(db);
    const known = memo.rows.get(row.event_id);
    if (known !== undefined && known.digest === digest && EVENT_ROW_FIELDS.every(field => known.row[field] === row[field])) return { ...known.event };
    // The current native referent and every serialized column matched on
    // a hit. Parse JSON only when a new validation is required.
    const event = validateEventRecord(eventFields(row, format), { accepted_at: row.accepted_at, native_request_digest: digest });
    rememberValidated(memo, row, digest, event);
    return event;
  } catch { throw new EventRecordError(); }
}

/**
 * Validating a stored row is a pure function of every one of its columns and
 * its native request digest: equal inputs give an equal event. A connection
 * remembers the event for each row it validated and hands back a copy only
 * when every column and the digest compare equal, so any change to the row
 * is validated again. The nested values of an event are frozen; the copy
 * keeps the outer object as fresh as a new validation would.
 *
 * The rows are kept only while the connection sees no write: any commit, a
 * purge included, or a served call's own audit row starts an empty set. So
 * reuse stays within one read, memory stays bounded by one read, and nothing
 * a purge erased outlives it in memory.
 */
const EVENT_ROW_FIELDS = [
  "event_id", "connector_id", "source_record_id", "kind", "occurred_at", "observed_at", "text", "subjects",
  "sensitivity_hint", "deleted", "attachments", "metadata", "content_hash", "accepted_at", "content_hash_version",
  "text_hash", "origin", "origin_binding_version", "origin_binding_kind", "origin_binding",
] as const satisfies readonly (keyof EventRow)[];
// Proof consumers need the identity, text and subject IDs, never a copy of
// the complete attachment list or metadata. A hit certifies only the pure
// record validation. It cannot certify liveness, source bindings or access.
export type EvidenceEvent = Pick<CaptureEvent,
  "event_id" | "connector_id" | "source_record_id" | "kind" | "occurred_at" |
  "text" | "sensitivity_hint" | "deleted" | "content_hash" | "content_hash_version" |
  "text_hash" | "origin" | "origin_binding"
> & { readonly subjects: readonly { readonly subject_id: string }[] };

const positiveRows = new WeakMap<Database, Set<string>>();
const MAX_POSITIVE_ROWS = 32_768;

function eventFingerprint(row: EventRow, request: string | null): string | null {
  const values: (string | number | null)[] = [request];
  let size = 0;
  for (const key of EVENT_ROW_FIELDS) {
    const value = row[key];
    // JSON collapses NaN, infinities and undefined to null in an array.
    // Unknown SQLite storage classes must take the complete parser.
    if (typeof value === "string") size += value.length;
    else if (value !== null && !Number.isSafeInteger(value)) return null;
    values.push(value);
  }
  if (size > EVENT_LIMITS.eventBytes * 2) return null;
  return sha256Hex(JSON.stringify(values));
}

/** Read the native referent on both paths. Store only fixed-size digests
 * across calls. Derive every exposed field from the caller's current row. */
export function evidenceEventFromRow(input: EventRow, db: Database): EvidenceEvent {
  return verifyEvidenceRow(input, db).identity;
}

/** The fingerprint covers the complete stored record and its current native
 * referent. It is valid only for this freshly loaded, successfully checked row. */
export function verifyEvidenceRow(input: EventRow, db: Database): {
  identity: EvidenceEvent; fingerprint: string | null;
} {
  const row = { ...input };
  if (row.deleted !== 0 && row.deleted !== 1) throw new EventRecordError();
  try {
    const request = nativeRequestDigest(db, row.event_id);
    const digest = eventFingerprint(row, request);
    let known = positiveRows.get(db);
    let subjects: CaptureEvent["subjects"];
    if (digest !== null && known?.has(digest)) {
      subjects = parseField(row.subjects) as CaptureEvent["subjects"];
    } else {
      const current = validateEventRecord(eventFields(row, "current"), {
        accepted_at: row.accepted_at, native_request_digest: request,
      });
      subjects = current.subjects;
      if (digest !== null) {
        if (!known) positiveRows.set(db, known = new Set());
        if (known.size >= MAX_POSITIVE_ROWS) known.delete(known.values().next().value!);
        known.add(digest);
      }
    }
    const identity: EvidenceEvent = {
      event_id: row.event_id, connector_id: row.connector_id, source_record_id: row.source_record_id,
      kind: row.kind, occurred_at: row.occurred_at, text: row.text,
      subjects: subjects.map(({ subject_id }) => ({ subject_id })),
      ...(row.sensitivity_hint === null ? {} : {
        // Both paths have validated these exact fields with validateEventRecord.
        sensitivity_hint: row.sensitivity_hint as NonNullable<CaptureEvent["sensitivity_hint"]>,
      }),
      deleted: row.deleted === 1, content_hash: row.content_hash, content_hash_version: row.content_hash_version,
      text_hash: row.text_hash, origin: row.origin, origin_binding: row.origin_binding,
    };
    return { identity, fingerprint: digest };
  } catch { throw new EventRecordError(); }
}

/** Holds one served call's source events on a large vault; the row's text is shared with the event, not copied. */
const MAX_VALIDATED_CHARS = 64 * 1024 * 1024;
interface ValidatedRows {
  stamp: string;
  rows: Map<string, { row: EventRow; digest: string | null; event: CaptureEvent; chars: number }>;
  chars: number;
}
const validated = new WeakMap<Database, ValidatedRows>();

function validatedRowsOf(db: Database): ValidatedRows {
  const state = db.query<{ changes: number; version: number }, []>(
    "SELECT total_changes() AS changes, (SELECT data_version FROM pragma_data_version) AS version",
  ).get()!;
  const stamp = `${state.changes}:${state.version}`;
  const known = validated.get(db);
  if (known?.stamp === stamp) return known;
  const fresh: ValidatedRows = { stamp, rows: new Map(), chars: 0 };
  validated.set(db, fresh);
  return fresh;
}

function rememberValidated(memo: ValidatedRows, row: EventRow, digest: string | null, event: CaptureEvent): void {
  const chars = row.text.length + row.subjects.length + row.attachments.length + row.metadata.length;
  if (chars > MAX_VALIDATED_CHARS) return;
  const replaced = memo.rows.get(row.event_id);
  if (replaced !== undefined) { memo.rows.delete(row.event_id); memo.chars -= replaced.chars; }
  for (const [id, oldest] of memo.rows) {
    if (memo.chars + chars <= MAX_VALIDATED_CHARS) break;
    memo.rows.delete(id); memo.chars -= oldest.chars;
  }
  const kept: Record<string, unknown> = {};
  for (const field of EVENT_ROW_FIELDS) kept[field] = row[field];
  memo.rows.set(row.event_id, { row: kept as unknown as EventRow, digest, event: { ...event }, chars });
  memo.chars += chars;
}
