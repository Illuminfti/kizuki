import type { Database } from "bun:sqlite";
import { hasContextPacketMarker } from "../canon/origin";
import { stampCredentialClass, stampRuleClasses } from "./event-classes";
import {
  authorizeSourceCapture,
  bindSourceEvent,
  inspectSourceGrant,
  type SourceAdmission,
  type SourceGrant,
} from "./source-grants";
import { raiseSensitivity, validateEventInput } from "../contracts/event";
import type {
  CaptureEvent,
  CaptureEventInput,
} from "../contracts/event";
import { getConnectorSensitivity } from "../sensitivity/store";
import { canonicalSerialize, computeContentHash, computeLegacyContentHash, sha256Hex } from "../util/hash";
import { instantBoundPair, instantNanoSql, instantPairSql, instantSecondSql } from "../query/sql";
import { canonicalizeRfc3339Utc, isRfc3339 } from "../util/time";
import { isUlid, ulid } from "../util/ulid";
import { WORLD_MIGRATION_VERSIONS } from "../world/tables/versions";
import { getConnection } from "./connections";
import { EventRecordError, evidenceEventFromRow, eventFromRow as fromRow, type EventRow } from "./event-record";
import { ABSENT_BYTE_HASH, EventOriginError, classifyNewEventOrigin } from "./event-origin";
import { computeOriginBinding, nativeRequestDigest } from "./event-origin-binding";
import { runImmediate } from "./busy";
import { classifySqliteFailure, LedgerStoreError } from "./errors";
import { readSchemaVersion } from "./integrity";
import { LEDGER_ID_MAX, LEDGER_KIND_MAX, MAX_READ_SINCE, REPLAY_PAGE_SIZE } from "./limits";
import { machineBodyHash, machineImageHashes } from "./machine-image";
import { findPurgeSuppression } from "./purge-suppression";
import { tableExists } from "./schema";
import { placeholders } from "../util/sql";
import { indexEvent } from "../search/indexer";

export type AcceptErrorKind = "validation" | "infrastructure";

export type AcceptResult =
  | { status: "stored"; event: CaptureEvent }
  | { status: "duplicate" }
  /** The source record was purged earlier and the owner has not lifted the refusal. */
  | { status: "suppressed"; receipt_id: string }
  | { status: "error"; error: string; kind: AcceptErrorKind };

export interface AcceptDependencies {
  generateId?: () => string;
  source?: SourceAdmission;
}

export interface LedgerCursor {
  accepted_at: string;
  event_id: string;
}

export interface LedgerPage {
  events: CaptureEvent[];
  /** Last committed token. Null only means beginning-of-stream. */
  cursor: LedgerCursor | null;
  exhausted: boolean;
}

export interface ReplayFilter {
  connector_id?: string;
  kind?: string;
  since?: string;
  until?: string;
}

interface ExistingEventRow {
  event_id: string;
  content_hash: string;
}

const EVENT_COLUMNS = `
  event_id,
  connector_id,
  source_record_id,
  kind,
  occurred_at,
  observed_at,
  text,
  subjects,
  sensitivity_hint,
  deleted,
  attachments,
  metadata,
  content_hash,
  accepted_at,
  content_hash_version,
  text_hash,
  origin,
  origin_binding_version,
  origin_binding_kind,
  origin_binding
`;

const INSERT_EVENT_SQL = `INSERT INTO events (${EVENT_COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;

const FIND_DUPLICATE_OR_LEGACY_SQL = `
  SELECT ${EVENT_COLUMNS}
    FROM events
   WHERE connector_id = ?
     AND source_record_id = ?
     AND (content_hash = ? OR content_hash_version = 1)
`;

const FIND_EVENT_ID_SQL = "SELECT event_id, content_hash FROM events WHERE event_id = ?";

const BIND_SOURCE_EVENT_SQL = "INSERT INTO source_event_bindings VALUES (?,?,?,?)";

const ORIGIN_IMAGE_MATCH_SQL = `
  SELECT 1 AS found FROM canon_receipts WHERE writer='loop' AND before_hash IN (SELECT value FROM json_each(?))
  UNION ALL SELECT 1 AS found FROM canon_receipts WHERE writer='loop' AND after_hash IN (SELECT value FROM json_each(?))
  UNION ALL SELECT 1 AS found FROM canon_machine_byte_intents WHERE before_hash IN (SELECT value FROM json_each(?))
  UNION ALL SELECT 1 AS found FROM canon_machine_byte_intents WHERE after_hash IN (SELECT value FROM json_each(?)) LIMIT 1
`;

const ORIGIN_BODY_MATCH_SQL = "SELECT 1 AS found FROM canon_machine_body_images WHERE body_hash = ? LIMIT 1";

interface CachedSourceAdmission {
  readonly source: SourceAdmission;
  readonly grant: SourceGrant;
  readonly connectorFloor: "public" | "personal" | "private";
  readonly allowedFields: ReadonlySet<string>;
  readonly hasClassRules: boolean;
}

/**
 * Transaction-scoped snapshot for batched ingestion inside one BEGIN IMMEDIATE
 * chunk. Must never outlive the write transaction in which it was created.
 */
export interface AcceptBatchContext {
  readonly hasPurgeSuppressions: boolean;
  readonly originChecked: boolean;
  readonly schemaVersion: number;
  readonly hasLoopReceipts: boolean;
  readonly hasByteIntents: boolean;
  readonly hasBodyImages: boolean;
  readonly sourceCache: CachedSourceAdmission | null;
}

/** Snapshot immutable-within-transaction state once per ingest chunk. */
export function createAcceptBatchContext(
  db: Database,
  source?: SourceAdmission,
): AcceptBatchContext {
  const hasPurgeSuppressions =
    !tableExists(db, "event_purges") ||
    db.query<{ found: number }, []>("SELECT 1 AS found FROM event_purges LIMIT 1").get() !== null;

  let originChecked = false;
  let schemaVersion = 0;
  let hasLoopReceipts = true;
  let hasByteIntents = true;
  let hasBodyImages = true;
  try {
    if (
      tableExists(db, "canon_receipts") &&
      tableExists(db, "canon_machine_byte_intents") &&
      tableExists(db, "canon_machine_body_images")
    ) {
      schemaVersion = readSchemaVersion(db);
      hasLoopReceipts =
        db.query<{ found: number }, []>("SELECT 1 AS found FROM canon_receipts WHERE writer = 'loop' LIMIT 1").get() !== null;
      hasByteIntents =
        db.query<{ found: number }, []>("SELECT 1 AS found FROM canon_machine_byte_intents LIMIT 1").get() !== null;
      hasBodyImages =
        db.query<{ found: number }, []>("SELECT 1 AS found FROM canon_machine_body_images LIMIT 1").get() !== null;
      originChecked = true;
    }
  } catch {
    originChecked = false;
  }

  let sourceCache: CachedSourceAdmission | null = null;
  if (source !== undefined) {
    try {
      const grant = inspectSourceGrant(db, source.source_key);
      if (
        grant !== null &&
        grant.status === "active" &&
        grant.revision === source.expected_revision &&
        grant.policy.purposes.includes("capture")
      ) {
        const connection = getConnection(db, grant.connector_id, grant.source_key);
        if (connection !== null && connection.disconnected_at === null) {
          const connectorFloor =
            getConnectorSensitivity(db, grant.connector_id, grant.source_key)?.floor ?? "private";
          sourceCache = {
            source,
            grant,
            connectorFloor,
            allowedFields: new Set(grant.policy.allowed_fields),
            hasClassRules: (grant.policy.class_rules?.length ?? 0) > 0,
          };
        }
      }
    } catch {
      sourceCache = null;
    }
  }

  return {
    hasPurgeSuppressions,
    originChecked,
    schemaVersion,
    hasLoopReceipts,
    hasByteIntents,
    hasBodyImages,
    sourceCache,
  };
}

function classifyOriginFast(
  db: Database,
  text: string,
  textHash: string,
  source: { connector_id: string; source_record_id: string; source_key: string | null },
  batchCtx: AcceptBatchContext | undefined,
): "external" | "self" {
  if (batchCtx === undefined || !batchCtx.originChecked) {
    return classifyNewEventOrigin(db, { text, text_hash: textHash }, source);
  }
  if (!batchCtx.hasLoopReceipts && !batchCtx.hasByteIntents && !batchCtx.hasBodyImages) {
    return hasContextPacketMarker(text) ? "self" : "external";
  }
  if (batchCtx.hasLoopReceipts || batchCtx.hasByteIntents) {
    const candidates = JSON.stringify(
      [...new Set([textHash, ...machineImageHashes(text)])].filter(
        (candidate) => candidate !== ABSENT_BYTE_HASH,
      ),
    );
    const hit = db
      .query<{ found: number }, [string, string, string, string]>(ORIGIN_IMAGE_MATCH_SQL)
      .get(candidates, candidates, candidates, candidates);
    if (hit !== null) {
      return classifyNewEventOrigin(db, { text, text_hash: textHash }, source);
    }
  }
  if (hasContextPacketMarker(text)) return "self";
  if (batchCtx.schemaVersion < WORLD_MIGRATION_VERSIONS.machine_images) return "external";
  if (batchCtx.hasBodyImages) {
    const bodyHash = machineBodyHash(text);
    if (
      bodyHash !== null &&
      db.query<{ found: number }, [string]>(ORIGIN_BODY_MATCH_SQL).get(bodyHash) !== null
    ) {
      return classifyNewEventOrigin(db, { text, text_hash: textHash }, source);
    }
  }
  return "external";
}

function authorizeFast(
  db: Database,
  normalized: CaptureEventInput,
  source: SourceAdmission,
  cached: CachedSourceAdmission | null | undefined,
): CaptureEventInput {
  if (cached === null || cached === undefined || cached.source.source_key !== source.source_key) {
    return authorizeSourceCapture(db, normalized, source);
  }
  const { grant, allowedFields, connectorFloor } = cached;
  if (grant.connector_id !== normalized.connector_id) {
    return authorizeSourceCapture(db, normalized, source);
  }
  if (
    (normalized.text.length > 0 && !allowedFields.has("text")) ||
    (normalized.subjects.length > 0 && !allowedFields.has("subjects")) ||
    (normalized.attachments.length > 0 && !allowedFields.has("attachments")) ||
    (Object.keys(normalized.metadata).length > 0 && !allowedFields.has("metadata"))
  ) {
    return authorizeSourceCapture(db, normalized, source);
  }
  const sensitivity = raiseSensitivity(
    raiseSensitivity(normalized.sensitivity_hint ?? "private", grant.policy.sensitivity_floor),
    connectorFloor,
  );
  if (normalized.sensitivity_hint === sensitivity) return normalized;
  return { ...normalized, sensitivity_hint: sensitivity };
}

function isPrimaryKeyConflict(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = "code" in error ? error.code : undefined;
  return code === "SQLITE_CONSTRAINT_PRIMARYKEY" || code === "SQLITE_CONSTRAINT_UNIQUE";
}

function decodeStored<T = CaptureEvent>(
  row: EventRow, db: Database, decode: (row: EventRow, db: Database) => T,
): T {
  try {
    return decode(row, db);
  } catch (error) {
    if (error instanceof EventRecordError || error instanceof EventOriginError) {
      throw new LedgerStoreError("corrupt", error.message, { cause: error });
    }
    throw error;
  }
}

function acceptInsideTx(
  db: Database,
  initial: CaptureEventInput,
  eventId: string,
  customId: boolean,
  source: SourceAdmission | undefined,
  batchCtx: AcceptBatchContext | undefined,
): AcceptResult {
  const normalized =
    source === undefined
      ? initial
      : authorizeFast(db, initial, source, batchCtx?.sourceCache);
  const contentHash = computeContentHash(normalized);

  if (batchCtx === undefined || batchCtx.hasPurgeSuppressions) {
    const suppressedBy = findPurgeSuppression(
      db,
      normalized.connector_id,
      normalized.source_record_id,
      source?.source_key ?? null,
    );
    if (suppressedBy !== null) return { status: "suppressed", receipt_id: suppressedBy };
  }

  const textHash = sha256Hex(normalized.text);
  const existingRows = db
    .query<EventRow, [string, string, string]>(FIND_DUPLICATE_OR_LEGACY_SQL)
    .all(normalized.connector_id, normalized.source_record_id, contentHash);

  let duplicate: EventRow | null = null;
  if (existingRows.length > 0) {
    const exactHash = existingRows.find((row) => row.content_hash === contentHash) ?? null;
    if (exactHash !== null) {
      if (
        exactHash.content_hash_version !== 2 ||
        canonicalSerialize(fromRow(exactHash, db)) !== canonicalSerialize(normalized)
      ) {
        throw new EventRecordError();
      }
      duplicate = exactHash;
    } else {
      let legacyHash: string | null = null;
      for (const row of existingRows) {
        if (row.content_hash_version !== 1) continue;
        legacyHash ??= computeLegacyContentHash(normalized);
        if (
          row.content_hash === legacyHash &&
          canonicalSerialize(fromRow(row, db)) === canonicalSerialize(normalized)
        ) {
          duplicate = row;
          break;
        }
      }
    }
  }

  if (duplicate !== null) {
    if (source !== undefined) bindSourceEvent(db, duplicate.event_id, source, true);
    fromRow(duplicate, db);
    return { status: "duplicate" };
  }

  if (customId) {
    const idCollision = db
      .query<ExistingEventRow, [string]>(FIND_EVENT_ID_SQL)
      .get(eventId);
    if (idCollision !== null) {
      const detail =
        idCollision.content_hash === contentHash
          ? "already belongs to another source record"
          : "existing row has a different content_hash";
      return {
        status: "error",
        error: `event_id collision for ${eventId}: ${detail}`,
        kind: "validation",
      };
    }
  }

  const origin = classifyOriginFast(
    db,
    normalized.text,
    textHash,
    {
      connector_id: normalized.connector_id,
      source_record_id: normalized.source_record_id,
      source_key: source?.source_key ?? null,
    },
    batchCtx,
  );

  let originBinding: string;
  try {
    originBinding = insertBoundEvent(
      db,
      normalized,
      eventId,
      origin,
      "capture",
      null,
      { contentHash, textHash },
    );
  } catch (error) {
    if (!customId && isPrimaryKeyConflict(error)) {
      const idCollision = db
        .query<ExistingEventRow, [string]>(FIND_EVENT_ID_SQL)
        .get(eventId);
      if (idCollision !== null) {
        const detail =
          idCollision.content_hash === contentHash
            ? "already belongs to another source record"
            : "existing row has a different content_hash";
        return {
          status: "error",
          error: `event_id collision for ${eventId}: ${detail}`,
          kind: "validation",
        };
      }
    }
    throw error;
  }

  if (source !== undefined) {
    const cached = batchCtx?.sourceCache;
    if (cached !== null && cached !== undefined && cached.source.source_key === source.source_key) {
      db.query(BIND_SOURCE_EVENT_SQL).run(
        eventId,
        source.source_key,
        source.expected_revision,
        cached.grant.policy_digest,
      );
      if (cached.hasClassRules) {
        stampRuleClasses(db, eventId, cached.grant.policy.class_rules ?? []);
      }
    } else {
      bindSourceEvent(db, eventId, source);
    }
  }

  const storedEvent: CaptureEvent = {
    ...normalized,
    event_id: eventId,
    content_hash: contentHash,
    content_hash_version: 2,
    text_hash: textHash,
    origin,
    origin_binding_version: 1,
    origin_binding_kind: "capture",
    origin_binding: originBinding,
  };
  return { status: "stored", event: storedEvent };
}

/**
 * Internal batch acceptance helper: caller already holds a write transaction
 * and passes a chunk-scoped `AcceptBatchContext`. When `prevalidated` is true,
 * `input` has already passed `validateEventInput` in the same ingest call.
 */
export function acceptInBatch(
  db: Database,
  input: unknown | CaptureEventInput,
  batchCtx: AcceptBatchContext,
  opts: { source?: SourceAdmission; prevalidated?: boolean } = {},
): AcceptResult {
  let normalized: CaptureEventInput;
  if (opts.prevalidated) {
    normalized = input as CaptureEventInput;
  } else {
    const validation = validateEventInput(input);
    if (!validation.ok) {
      return {
        status: "error",
        error: validation.errors.join("; "),
        kind: "validation",
      };
    }
    normalized = validation.value;
  }

  try {
    const eventId = ulid();
    return acceptInsideTx(db, normalized, eventId, false, opts.source, batchCtx);
  } catch (error) {
    const infra = classifySqliteFailure(error);
    if (infra !== null) throw infra;
    if (error instanceof LedgerStoreError) throw error;
    if (error instanceof EventRecordError || error instanceof EventOriginError) {
      return {
        status: "error",
        error: error.message,
        kind: "infrastructure",
      };
    }
    return {
      status: "error",
      error: error instanceof Error ? error.message : String(error),
      kind: "validation",
    };
  }
}

export function accept(
  db: Database,
  input: unknown | CaptureEventInput,
  deps: AcceptDependencies = {},
): AcceptResult {
  const validation = validateEventInput(input);
  if (!validation.ok) {
    return {
      status: "error",
      error: validation.errors.join("; "),
      kind: "validation",
    };
  }

  try {
    const normalized = validation.value;
    const customId = deps.generateId !== undefined;
    const eventId = customId ? deps.generateId!() : ulid();
    if (!isUlid(eventId)) {
      return {
        status: "error",
        error: "event_id: generated id is not a canonical ULID",
        kind: "validation",
      };
    }

    return runImmediate(db, (): AcceptResult =>
      acceptInsideTx(db, normalized, eventId, customId, deps.source, undefined),
    );
  } catch (error) {
    const infra = classifySqliteFailure(error);
    if (infra !== null) throw infra;
    if (error instanceof LedgerStoreError) throw error;
    if (error instanceof EventRecordError || error instanceof EventOriginError) {
      return {
        status: "error",
        error: error.message,
        kind: "infrastructure",
      };
    }
    return {
      status: "error",
      error: error instanceof Error ? error.message : String(error),
      kind: "validation",
    };
  }
}

/** Private insertion primitive: callers already own the write transaction.
 *  `accepted_at` is wall time after BEGIN IMMEDIATE, so lock wait is not
 *  included. It is not a commit sequence: a backwards clock can invert two
 *  writers, and replay ties break on `event_id`. */
function insertBoundEvent(
  db: Database,
  input: CaptureEventInput,
  eventId: string,
  origin: CaptureEvent["origin"],
  kind: CaptureEvent["origin_binding_kind"],
  requestDigest: string | null,
  precomputed?: { contentHash: string; textHash: string },
): string {
  const acceptedAt = new Date().toISOString();
  const contentHash = precomputed?.contentHash ?? computeContentHash(input);
  const textHash = precomputed?.textHash ?? sha256Hex(input.text);
  const identity = {
    event_id: eventId,
    content_hash_version: 2 as const,
    content_hash: contentHash,
    text_hash: textHash,
    origin,
  };
  const originBinding = computeOriginBinding(identity, acceptedAt, kind, requestDigest);
  const inserted = db
    .query(INSERT_EVENT_SQL)
    .run(
      eventId,
      input.connector_id,
      input.source_record_id,
      input.kind,
      input.occurred_at,
      input.observed_at,
      input.text,
      JSON.stringify(input.subjects),
      input.sensitivity_hint ?? null,
      input.deleted ? 1 : 0,
      JSON.stringify(input.attachments),
      JSON.stringify(input.metadata),
      contentHash,
      acceptedAt,
      2,
      textHash,
      origin,
      1,
      kind,
      originBinding,
    );
  if (inserted.changes !== 1) {
    throw new LedgerStoreError("corrupt", "stored event could not be read back");
  }
  stampCredentialClass(db, eventId, input);
  return originBinding;
}

/** Internal Core native operation. Public capture has no exemption parameter. */
export function recordNativeCorrectionEvent(db: Database, input: CaptureEventInput, requestDigest: string, beforeRecord?: () => void): {
  event_id: string; duplicate: boolean;
} {
  const checked = validateEventInput(input);
  if (!checked.ok || checked.value.connector_id !== "kizuki.owner" || !/^[a-f0-9]{64}$/.test(requestDigest)) {
    throw new Error("invalid native correction recording");
  }
  if (db.inTransaction) throw new Error("native correction recording requires a top-level transaction");
  const event = checked.value;
  return db.transaction(() => {
    const prior = db
      .query<EventRow, [string, string]>(`SELECT * FROM events
        WHERE connector_id=? AND source_record_id=?
        ORDER BY ${instantSecondSql("accepted_at")}, ${instantNanoSql("accepted_at")}, event_id LIMIT 1`)
      .get(event.connector_id, event.source_record_id);
    if (prior !== null) {
      const stored = fromRow(prior, db);
      if (nativeRequestDigest(db, stored.event_id) !== requestDigest) {
        throw new Error("correction recording conflicts with existing evidence");
      }
      indexEvent(db, stored);
      return { event_id: stored.event_id, duplicate: true };
    }
    // Exact replay is read-only. New native evidence shares the caller's
    // current authority check inside this existing capture transaction.
    beforeRecord?.();
    const eventId = ulid();
    const contentHash = computeContentHash(event);
    const textHash = sha256Hex(event.text);
    insertBoundEvent(db, event, eventId, "external", "native", requestDigest, { contentHash, textHash });
    db.query(`INSERT INTO native_owner_evidence
      (event_id,origin,request_digest,recorded_at,filing_state,event_content_hash) VALUES (?,'correction',?,?,'recorded',?)`)
      .run(eventId, requestDigest, event.observed_at, contentHash);
    const stored = readEvent(db, eventId);
    if (stored === null) throw new Error("native correction recording failed");
    // This writer bypasses connector ingestion. Keep its independently readable
    // evidence searchable in the same transaction, even if source-backed canon
    // is later withheld. The ordinary event index preserves quoted authority.
    indexEvent(db, stored);
    return { event_id: stored.event_id, duplicate: false };
  }).immediate();
}

function assertReadLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 0) {
    throw new LedgerStoreError("usage", "readSince limit must be a non-negative integer");
  }
  if (limit > MAX_READ_SINCE) {
    throw new LedgerStoreError(
      "usage",
      `readSince limit must be at most ${MAX_READ_SINCE}`,
    );
  }
}

function pageFromRows(
  rows: EventRow[],
  limit: number,
  previous: LedgerCursor | null,
  db: Database,
): LedgerPage {
  const last = rows.at(-1);
  return {
    events: rows.map((row) => decodeStored(row, db, fromRow)),
    cursor:
      last === undefined
        ? previous
        : { accepted_at: last.accepted_at, event_id: last.event_id },
    exhausted: rows.length < limit,
  };
}

/** Internal authoritative lookup used by bounded deferred extraction replay. */
export function readEvent(db: Database, eventId: string): CaptureEvent | null {
  const row = db.query<EventRow, [string]>(
    `SELECT ${EVENT_COLUMNS} FROM events WHERE event_id = ?`,
  ).get(eventId);
  return row === null ? null : decodeStored(row, db, fromRow);
}

function liveEventRow(db: Database, eventId: string) {
  return db.query<EventRow, [string]>(
    `SELECT ${EVENT_COLUMNS} FROM events WHERE event_id=? AND ${LIVE_PREDICATE}`,
  ).get(eventId);
}

/** Bounded current evidence lookup, sharing replay's source-tombstone ordering. */
export function readLiveEvent(db: Database, eventId: string): CaptureEvent | null {
  const row = liveEventRow(db, eventId);
  return row === null ? null : decodeStored(row, db, fromRow);
}

export function isLiveExternalEvent(db: Database, eventId: string): boolean {
  const row = liveEventRow(db, eventId);
  return row !== null && decodeStored(row, db, evidenceEventFromRow).origin === "external";
}

/** Metadata-only batches use the same accepted-at/event-id order as live replay. */
export function liveEventIds(db: Database, ids: readonly string[]): Set<string> {
  const live = new Set<string>();
  for (let offset = 0; offset < ids.length; offset += 500) {
    const group = ids.slice(offset, offset + 500);
    const rows = db.query<{ event_id: string }, string[]>(
      `SELECT event_id FROM events WHERE event_id IN (${placeholders(group.length)}) AND ${LIVE_PREDICATE}`,
    ).all(...group);
    for (const row of rows) live.add(row.event_id);
  }
  return live;
}

const YEAR_0001_EPOCH_SECOND = -62_135_596_800; // 0001-01-01T00:00:00Z
const ACCEPTED_AT_ORDER = `${instantSecondSql("accepted_at")}, ${instantNanoSql("accepted_at")}`;
const EVENTS_ACCEPTED_AT_ORDER = `${instantSecondSql("events.accepted_at")}, ${instantNanoSql("events.accepted_at")}`;

/**
 * Any valid RFC3339 offset lies within [-23:59, +23:59] (< 86,400s). Subtracting
 * 86,400s produces a fixed-width UTC `YYYY-MM-DDTHH:MM:SS` prefix guaranteed `<=`
 * every valid RFC3339 spelling of any instant `>= epochSecond`, allowing SQLite
 * to narrow scans via `idx_events_accepted` before exact instant comparison.
 */
function minLexicalAcceptedAtForEpochSecond(epochSecond: number): string {
  const floorSecond = epochSecond - 86_400;
  if (floorSecond <= YEAR_0001_EPOCH_SECOND) return "0000-01-01T00:00:00";
  const iso = new Date(floorSecond * 1_000).toISOString();
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(iso) ? iso.slice(0, 19) : "0000-01-01T00:00:00";
}

function cursorInstantBounds(cursor: LedgerCursor): {
  minLexical: string;
  second: number;
  nano: number;
  eventId: string;
} {
  let second: number;
  let nano: number;
  try {
    [second, nano] = instantBoundPair(cursor.accepted_at, "cursor.accepted_at");
  } catch (error) {
    throw new LedgerStoreError(
      "usage",
      error instanceof Error ? error.message : "cursor.accepted_at must be an RFC3339 timestamp",
      { cause: error },
    );
  }
  return {
    minLexical: minLexicalAcceptedAtForEpochSecond(second),
    second,
    nano,
    eventId: cursor.event_id,
  };
}

export function readSince(
  db: Database,
  cursor: LedgerCursor | null,
  limit: number,
): LedgerPage {
  assertReadLimit(limit);
  if (limit === 0) {
    return { events: [], cursor, exhausted: true };
  }

  let rows: EventRow[];
  if (cursor === null) {
    rows = db
      .query<EventRow, [number]>(
        `
          SELECT ${EVENT_COLUMNS}
          FROM events
          ORDER BY ${ACCEPTED_AT_ORDER}, event_id
          LIMIT ?
        `,
      )
      .all(limit);
  } else {
    const bounds = cursorInstantBounds(cursor);
    rows = db
      .query<EventRow, [string, number, number, string, number]>(
        `
          SELECT ${EVENT_COLUMNS}
          FROM events
          WHERE accepted_at >= ?
            AND (${ACCEPTED_AT_ORDER}, event_id) > (?, ?, ?)
          ORDER BY ${ACCEPTED_AT_ORDER}, event_id
          LIMIT ?
        `,
      )
      .all(bounds.minLexical, bounds.second, bounds.nano, bounds.eventId, limit);
  }

  return pageFromRows(rows, limit, cursor, db);
}

function assertIdentifier(value: string, label: string, max: number): string {
  if (value.length === 0 || value.length > max) {
    throw new LedgerStoreError("usage", `${label} length must be 1..${max}`);
  }
  if ([...value].some((ch) => ch.charCodeAt(0) < 32)) {
    throw new LedgerStoreError("usage", `${label} contains a control character`);
  }
  return value;
}

export function normalizeReplayFilter(filter: ReplayFilter): ReplayFilter {
  const out: ReplayFilter = {};
  if (filter.connector_id !== undefined) {
    if (typeof filter.connector_id !== "string") {
      throw new LedgerStoreError("usage", "connector_id must be a string");
    }
    out.connector_id = assertIdentifier(filter.connector_id, "connector_id", LEDGER_ID_MAX);
  }
  if (filter.kind !== undefined) {
    if (typeof filter.kind !== "string") {
      throw new LedgerStoreError("usage", "kind must be a string");
    }
    out.kind = assertIdentifier(filter.kind, "kind", LEDGER_KIND_MAX);
  }
  if (filter.since !== undefined) {
    if (!isRfc3339(filter.since)) {
      throw new LedgerStoreError("usage", "since must be an RFC3339 timestamp");
    }
    const canonical = canonicalizeRfc3339Utc(filter.since);
    if (canonical === null) {
      // Valid RFC3339, but its UTC equivalent leaves years 0001-9999.
      throw new LedgerStoreError("usage", "since has no RFC3339 UTC spelling");
    }
    out.since = canonical;
  }
  if (filter.until !== undefined) {
    if (!isRfc3339(filter.until)) {
      throw new LedgerStoreError("usage", "until must be an RFC3339 timestamp");
    }
    const canonical = canonicalizeRfc3339Utc(filter.until);
    if (canonical === null) {
      throw new LedgerStoreError("usage", "until has no RFC3339 UTC spelling");
    }
    out.until = canonical;
  }
  return out;
}

/** Internal SQL shared by ledger replay and timeline selection, before limits.
 *  Tombstones match connector, source record, and source binding; `IS` keeps
 *  two unbound rows equivalent. */
export const LIVE_PREDICATE = `
  events.deleted = 0
  AND NOT EXISTS (
    SELECT 1 FROM events AS tombstone
     WHERE tombstone.deleted = 1
       AND tombstone.connector_id = events.connector_id
       AND tombstone.source_record_id = events.source_record_id
       AND (
         SELECT source_key FROM source_event_bindings WHERE event_id = tombstone.event_id
       ) IS (
         SELECT source_key FROM source_event_bindings WHERE event_id = events.event_id
       )
       AND (
         ${instantSecondSql("tombstone.accepted_at")},
         ${instantNanoSql("tombstone.accepted_at")},
         tombstone.event_id
       ) > (
         ${instantSecondSql("events.accepted_at")},
         ${instantNanoSql("events.accepted_at")},
         events.event_id
       )
  )
`;

/**
 * `later` is a live capture of the same source record as `earlier` that the
 * ledger accepted after it: the record was edited and `earlier` is a prior
 * version. Both names are `events` aliases. The ledger keeps every version as
 * evidence; readers that want the current text exclude the earlier ones.
 */
export function laterVersionSql(later: string, earlier: string): string {
  const binding = (alias: string): string =>
    `(SELECT source_key FROM source_event_bindings WHERE event_id = ${alias}.event_id)`;
  return `(
    ${later}.deleted = 0
    AND ${later}.connector_id = ${earlier}.connector_id
    AND ${later}.source_record_id = ${earlier}.source_record_id
    AND ${binding(later)} IS ${binding(earlier)}
    AND (
      ${instantSecondSql(`${later}.accepted_at`)},
      ${instantNanoSql(`${later}.accepted_at`)},
      ${later}.event_id
    ) > (
      ${instantSecondSql(`${earlier}.accepted_at`)},
      ${instantNanoSql(`${earlier}.accepted_at`)},
      ${earlier}.event_id
    )
  )`;
}

function replayWhere(
  filter: ReplayFilter,
  cursor: LedgerCursor | null,
  liveOnly: boolean,
): { sql: string; bindings: Array<string | number> } {
  const conditions: string[] = [];
  const bindings: Array<string | number> = [];
  if (filter.connector_id !== undefined) {
    conditions.push("events.connector_id = ?");
    bindings.push(filter.connector_id);
  }
  if (filter.kind !== undefined) {
    conditions.push("events.kind = ?");
    bindings.push(filter.kind);
  }
  if (filter.since !== undefined) {
    conditions.push(`${instantPairSql("events.occurred_at")} >= (?, ?)`);
    bindings.push(...instantBoundPair(filter.since, "since"));
  }
  if (filter.until !== undefined) {
    conditions.push(`${instantPairSql("events.occurred_at")} < (?, ?)`);
    bindings.push(...instantBoundPair(filter.until, "until"));
  }
  if (liveOnly) conditions.push(LIVE_PREDICATE);
  if (cursor !== null) {
    const bounds = cursorInstantBounds(cursor);
    conditions.push(
      "events.accepted_at >= ?",
      `(${EVENTS_ACCEPTED_AT_ORDER}, events.event_id) > (?, ?, ?)`,
    );
    bindings.push(bounds.minLexical, bounds.second, bounds.nano, bounds.eventId);
  }
  return {
    sql: conditions.length === 0 ? "" : `WHERE ${conditions.join(" AND ")}`,
    bindings,
  };
}

function* replayPages(
  db: Database,
  filter: ReplayFilter,
  liveOnly: boolean,
): IterableIterator<CaptureEvent> {
  const normalized = normalizeReplayFilter(filter);
  let cursor: LedgerCursor | null = null;
  for (;;) {
    const where = replayWhere(normalized, cursor, liveOnly);
    const rows = db
      .query<EventRow, Array<string | number>>(
        `
          SELECT ${EVENT_COLUMNS}
          FROM events
          ${where.sql}
          ORDER BY ${EVENTS_ACCEPTED_AT_ORDER}, events.event_id
          LIMIT ?
        `,
      )
      .all(...where.bindings, REPLAY_PAGE_SIZE);
    for (const row of rows) yield decodeStored(row, db, fromRow);
    const last = rows.at(-1);
    if (last === undefined || rows.length < REPLAY_PAGE_SIZE) return;
    cursor = { accepted_at: last.accepted_at, event_id: last.event_id };
  }
}

export function* replay(
  db: Database,
  filter: ReplayFilter,
): IterableIterator<CaptureEvent> {
  yield* replayPages(db, filter, false);
}

/** Live events only: a later tombstone of the same source record is omitted. */
export function* replayLive(
  db: Database,
  filter: ReplayFilter = {},
): IterableIterator<CaptureEvent> {
  yield* replayPages(db, filter, true);
}

export function latestLedgerCursor(db: Database): LedgerCursor | null {
  if (!tableExists(db, "events")) return null;
  const lexicalTail = db
    .query<{ accepted_at: string }, []>(
      "SELECT accepted_at FROM events ORDER BY accepted_at DESC LIMIT 1",
    )
    .get();
  if (lexicalTail === null) return null;
  if (isRfc3339(lexicalTail.accepted_at)) {
    const [second] = instantBoundPair(lexicalTail.accepted_at, "accepted_at");
    const minLexical = minLexicalAcceptedAtForEpochSecond(second);
    return (
      db
        .query<LedgerCursor, [string]>(
          `SELECT accepted_at, event_id
             FROM events
            WHERE accepted_at >= ?
            ORDER BY ${instantSecondSql("accepted_at")} DESC, ${instantNanoSql("accepted_at")} DESC, event_id DESC
            LIMIT 1`,
        )
        .get(minLexical) ?? null
    );
  }
  return (
    db
      .query<LedgerCursor, []>(
        `SELECT accepted_at, event_id
           FROM events
          ORDER BY ${instantSecondSql("accepted_at")} DESC, ${instantNanoSql("accepted_at")} DESC, event_id DESC
          LIMIT 1`,
      )
      .get() ?? null
  );
}

/**
 * Events accepted after `cursor`. A bounded catch-up plans its remaining work
 * from this count instead of walking the pages it has not read yet.
 */
export function countSince(db: Database, cursor: LedgerCursor | null): number {
  if (cursor === null) return count(db);
  const bounds = cursorInstantBounds(cursor);
  return (
    db
      .query<{ count: number }, [string, number, number, string]>(
        `SELECT COUNT(*) AS count FROM events
         WHERE accepted_at >= ?
           AND (${ACCEPTED_AT_ORDER}, event_id) > (?, ?, ?)`,
      )
      .get(bounds.minLexical, bounds.second, bounds.nano, bounds.eventId)?.count ?? 0
  );
}

export function count(db: Database): number {
  return (
    db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM events").get()
      ?.count ?? 0
  );
}
