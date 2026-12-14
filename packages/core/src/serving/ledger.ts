import { selectedEvent } from "../query/selection";
import type { Database } from "bun:sqlite";
import { liveEventIds } from "../ledger/ledger";
import {
  SOURCE_FIELDS,
  inspectSourceGrant,
  sourceEventsAllowed,
  sourcePolicyEpoch,
  sourceSensitivity,
  type SourceGrant,
  type SourceGrantLookup,
} from "../ledger/source-grants";
import { tableExists } from "../ledger/schema";
import { raiseSensitivity } from "../contracts/event";
import { currentVersionSql, type VersionScope } from "../search/versions";
import type { ServeContext } from "./types";
import { authorize, denyClassesOf } from "../agents";
import { classesByEvent, classesOfEvents } from "../ledger/event-classes";
import type { AuditDenial, DenyReason, Grant, Sensitivity, Servable } from "../agents";
import { PREVIEW_CODE_POINTS, timeline } from "../query/timeline";
import type { TimelineEntry, TimelineOptions } from "../query/timeline";
import { bareRetrievalId, retrievalDocId } from "../retrieval/ids";
import { placeholders } from "../util/sql";
import { registerServingCacheTrimmer } from "./cache-registry";
import { asSensitivity, ownerDbStamp } from "./canon";
import { redactorOf } from "./redact";
import { boundScrubText } from "../producer/scrub";
import {
  ATTACHMENT_SUMMARY_CODE_POINTS,
  MAX_RAW_ATTACHMENT_SUMMARY_CHARS,
  extractThreadId,
  parseEventAttachments,
  type ExtractedAttachment,
  type ServedAttachment,
} from "../retrieval/attachments";
import type { QuotedChunk } from "./types";

/** Bound on one `IN (...)` list, matching the graph layer's frontier chunk. */
const ID_CHUNK = 500;

/**
 * Maximum candidate identities inspected by one floor scan. Source policy
 * and sensitivity are applied before LIMIT for the answer; the owner may
 * separately inspect a bounded sample of withheld identities.
 */
export const WITHHELD_SCAN_BOUND = 500;

export interface ServableEvent {
  event_id: string;
  kind: string;
  occurred_at: string;
  sensitivity: string;
  subjects: string[];
  /** Content classes stamped on the event; absent until read from the ledger. */
  classes?: readonly string[];
}

export interface QuotedSource extends ServableEvent {
  connector_id: string;
  text: string;
  observed_at?: string;
  source_record_id?: string;
  text_hash?: string;
  accepted_at?: string;
  attachments?: string;
  metadata?: string;
}

interface ServableEventRow {
  event_id: string;
  kind: string;
  occurred_at: string;
  sensitivity: string;
  subjects: string;
}

function chunks(ids: string[]): string[][] {
  const result: string[][] = [];
  for (let index = 0; index < ids.length; index += ID_CHUNK) {
    result.push(ids.slice(index, index + ID_CHUNK));
  }
  return result;
}

function subjectIds(raw: string): string[] {
  return (JSON.parse(raw) as { subject_id: string }[]).map(
    ({ subject_id }) => subject_id,
  );
}

export { liveEventIds };

/** Metadata only: the captured text stays out of authorization decisions. */
export function readServableEvents(
  db: Database,
  ids: string[],
): Map<string, ServableEvent> {
  const live = liveEventIds(db, [
    ...new Set(ids.map((id) => bareRetrievalId(id))),
  ]);
  const facts = new Map<string, ServableEvent>();
  for (const group of chunks([...live])) {
    const classes = classesByEvent(db, group);
    const rows = db
      .query<ServableEventRow, string[]>(
        `SELECT event_id, kind, occurred_at,
                coalesce(sensitivity_hint, 'unlabeled') AS sensitivity, subjects
           FROM events
          WHERE event_id IN (${placeholders(group.length)})`,
      )
      .all(...group);
    for (const row of rows) {
      const event: ServableEvent = {
        event_id: row.event_id,
        kind: row.kind,
        occurred_at: row.occurred_at,
        sensitivity: row.sensitivity,
        subjects: subjectIds(row.subjects),
        classes: classes.get(row.event_id) ?? [],
      };
      facts.set(row.event_id, event);
      facts.set(retrievalDocId("event", row.event_id), event);
    }
  }
  return facts;
}

/**
 * `type` carries the event kind, so a `types`-scoped grant restricts ledger
 * events by kind the same way it restricts canon pages by page type.
 */
export function eventServable(facts: ServableEvent): Servable {
  return {
    id: facts.event_id,
    sensitivity: facts.sensitivity,
    type: facts.kind,
    subjects: facts.subjects,
    occurred_at: facts.occurred_at,
    ...(facts.classes === undefined ? {} : { classes: facts.classes }),
  };
}

/** Single-call synchronous memoization of validated source grants. */
export function createSourceGrantLookup(db: Database): SourceGrantLookup {
  const grants = new Map<string, SourceGrant | null>();
  return (sourceKey: string): SourceGrant | null => {
    if (grants.has(sourceKey)) return grants.get(sourceKey)!;
    const loaded = inspectSourceGrant(db, sourceKey);
    // Keep a bounded, rotating working set. A cold prefix must not make
    // a later source pay the validation cost on every single event.
    if (grants.size >= 2_048) grants.delete(grants.keys().next().value!);
    grants.set(sourceKey, loaded);
    return loaded;
  };
}

let ownerNoDeniedEventsCache = new WeakMap<Database, { stamp: string; byPurpose: Map<string, boolean> }>();
registerServingCacheTrimmer(() => {
  ownerNoDeniedEventsCache = new WeakMap();
});

/**
 * Owner-only fast-path check: true only when every live event in the ledger is
 * provably authorized under an unconstrained owner grant, so separate owner
 * withheld scans cannot possibly discover any denied event.
 */
export function ownerCannotHaveDeniedEvents(
  ctx: ServeContext,
  grant: Grant,
  grantOf?: SourceGrantLookup,
): boolean {
  if (ctx.principal.kind !== "owner") return false;
  if (
    grant.ceiling !== "private" ||
    grant.types !== null ||
    grant.subjects !== null ||
    grant.since !== null ||
    grant.until !== null ||
    denyClassesOf(grant).length > 0 ||
    ctx.selection !== undefined
  ) {
    return false;
  }
  const db = ctx.db;
  const purpose = ctx.sourcePurpose ?? "recall";
  const stamp = ownerDbStamp(db);
  if (stamp !== null) {
    const cached = ownerNoDeniedEventsCache.get(db);
    if (cached !== undefined && cached.stamp === stamp) {
      const hit = cached.byPurpose.get(purpose);
      if (hit !== undefined) return hit;
    }
  }
  const record = (value: boolean): boolean => {
    if (stamp !== null) {
      let entry = ownerNoDeniedEventsCache.get(db);
      if (entry === undefined || entry.stamp !== stamp) {
        entry = { stamp, byPurpose: new Map() };
        ownerNoDeniedEventsCache.set(db, entry);
      }
      entry.byPurpose.set(purpose, value);
    }
    return value;
  };
  if (
    db.query(
      "SELECT 1 FROM events WHERE deleted = 0 AND (sensitivity_hint IS NULL OR sensitivity_hint NOT IN ('public', 'personal', 'private')) LIMIT 1",
    ).get() !== null
  ) {
    return record(false);
  }
  if (sourcePolicyEpoch(db) === 0) return record(true);
  if (!tableExists(db, "source_grants") || !tableExists(db, "source_event_bindings")) {
    return record(false);
  }
  const lookup = grantOf ?? createSourceGrantLookup(db);
  const rows = db.query<{ source_key: string }, []>("SELECT source_key FROM source_grants").all();
  for (const row of rows) {
    const loaded = lookup(row.source_key);
    if (
      loaded === null ||
      loaded.status !== "active" ||
      !loaded.policy.purposes.includes(purpose) ||
      !SOURCE_FIELDS.every((field) => loaded.policy.allowed_fields.includes(field))
    ) {
      return record(false);
    }
  }
  if (
    db.query(
      "SELECT 1 FROM source_event_bindings b WHERE NOT EXISTS (SELECT 1 FROM source_grants g WHERE g.source_key = b.source_key) LIMIT 1",
    ).get() !== null
  ) {
    return record(false);
  }
  return record(true);
}

/**
 * Source policy only. The caller must separately check liveness, class,
 * projection grant and selection. A missing key denies admission. Batched
 * claim reads apply these floors to the derived claim, not to source text.
 */
export function readSourceFloorsBatch(
  ctx: ServeContext,
  pendingIds: string[],
  lookup: SourceGrantLookup,
): Map<string, Sensitivity> {
  const db = ctx.db;
  const floors = new Map<string, Sensitivity>();
  if (pendingIds.length === 0) return floors;
  if (sourcePolicyEpoch(db) === 0) {
    for (const id of pendingIds) floors.set(id, "public");
    return floors;
  }
  const dbOwner = ctx.principal.kind === "owner";
  const purpose = ctx.sourcePurpose ?? "recall";
  interface BindingRow {
    event_id: string;
    has_text: number;
    has_subjects: number;
    has_attachments: number;
    has_metadata: number;
    source_key: string | null;
    is_native: number;
  }
  const hasNative = tableExists(db, "native_owner_evidence");
  const nativeJoin = hasNative
    ? "LEFT JOIN native_owner_evidence n ON n.event_id = e.event_id AND n.origin = 'correction'"
    : "";
  const nativeCol = hasNative ? "CASE WHEN n.event_id IS NOT NULL THEN 1 ELSE 0 END" : "0";
  const rawFields = db.query<{ subjects: string; attachments: string; metadata: string }, [string]>(
    "SELECT subjects, attachments, metadata FROM events WHERE event_id = ?",
  );
  for (const group of chunks(pendingIds)) {
    const rows = db.query<BindingRow, string[]>(
      `SELECT e.event_id, (e.text <> '') AS has_text,
              (e.subjects <> '[]') AS has_subjects, (e.attachments <> '[]') AS has_attachments,
              (e.metadata <> '{}') AS has_metadata,
              b.source_key, ${nativeCol} AS is_native
         FROM events e
         LEFT JOIN source_event_bindings b ON b.event_id = e.event_id
         ${nativeJoin}
        WHERE e.event_id IN (${placeholders(group.length)})`,
    ).all(...group);
    for (const row of rows) {
      if (row.source_key === null) {
        if (dbOwner || row.is_native !== 0) floors.set(row.event_id, "public");
        continue;
      }
      const source = lookup(row.source_key);
      if (source === null || source.status !== "active" || !source.policy.purposes.includes(purpose)) continue;
      const allowed = source.policy.allowed_fields;
      if ((row.has_text !== 0 || purpose === "extract") && !allowed.includes("text")) continue;
      const checkSubjects = row.has_subjects !== 0 && !allowed.includes("subjects");
      const checkAttachments = row.has_attachments !== 0 && !allowed.includes("attachments");
      const checkMetadata = row.has_metadata !== 0 && !allowed.includes("metadata");
      if (checkSubjects || checkAttachments || checkMetadata) {
        const raw = rawFields.get(row.event_id);
        if (raw === null ||
            (checkSubjects && Object.keys(JSON.parse(raw.subjects) as object).length > 0) ||
            (checkAttachments && Object.keys(JSON.parse(raw.attachments) as object).length > 0) ||
            (checkMetadata && Object.keys(JSON.parse(raw.metadata) as object).length > 0)) continue;
      }
      floors.set(row.event_id, source.policy.sensitivity_floor);
    }
  }
  return floors;
}

export type EventDecisionResult = ReturnType<typeof eventDecision>;

/**
 * Batched equivalent of calling `eventDecision(grant, facts, ctx, grantOf)` on
 * every item in `events`. Replaces O(N) per-event source-binding and class
 * queries with chunked bulk SQL lookups while preserving exact decision rules.
 */
export function authorizeEventsBatch(
  ctx: ServeContext,
  grant: Grant,
  events: readonly ServableEvent[],
  grantOf?: SourceGrantLookup,
): Map<string, EventDecisionResult> {
  const results = new Map<string, EventDecisionResult>();
  if (events.length === 0) return results;

  const db = ctx.db;
  const lookup = grantOf ?? createSourceGrantLookup(db);
  const deniedClassSet = new Set<string>(denyClassesOf(grant));

  // Pre-filter with in-memory scope check before any SQL lookups.
  const pending: ServableEvent[] = [];
  for (const facts of events) {
    if (results.has(facts.event_id)) continue;
    const scope = authorize(grant, eventServable(facts));
    if (!scope.allow) {
      results.set(facts.event_id, scope);
      continue;
    }
    pending.push(facts);
  }
  if (pending.length === 0) return results;

  const missingClassIds = [...new Set(pending.filter((event) => event.classes === undefined).map((event) => event.event_id))];
  const loadedClasses = missingClassIds.length > 0 ? classesByEvent(db, missingClassIds) : null;

  const admitted = new Set<string>();
  for (const facts of pending) {
    if (results.has(facts.event_id) || admitted.has(facts.event_id)) continue;
    const classes = facts.classes ?? loadedClasses?.get(facts.event_id) ?? [];
    if (deniedClassSet.size > 0 && classes.some((name) => deniedClassSet.has(name))) {
      results.set(facts.event_id, { allow: false, reason: "held" });
    } else {
      admitted.add(facts.event_id);
    }
  }
  const floors = readSourceFloorsBatch(ctx, [...admitted], lookup);

  for (const facts of pending) {
    if (results.has(facts.event_id)) continue;
    const classes = facts.classes ?? loadedClasses?.get(facts.event_id) ?? [];
    const floor = floors.get(facts.event_id);
    if (floor === undefined) {
      results.set(facts.event_id, { allow: false, reason: "held" });
      continue;
    }
    if (ctx.selection !== undefined && !selectedEvent(db, ctx.selection, facts.event_id)) {
      results.set(facts.event_id, { allow: false, reason: "held" });
      continue;
    }
    const original = asSensitivity(facts.sensitivity);
    if (original === null) {
      results.set(facts.event_id, { allow: false, reason: "missing_sensitivity" });
      continue;
    }
    const label = raiseSensitivity(original, floor);
    const known: ServableEvent = facts.classes === undefined ? { ...facts, classes } : facts;
    const decision = authorize(grant, { ...eventServable(known), sensitivity: label });
    results.set(
      facts.event_id,
      decision.allow ? { allow: true, sensitivity: label } : { allow: false, reason: decision.reason },
    );
  }
  return results;
}

/** Batch-check which of `eventIds` are current versions under `scope`. */
export function currentVersionsBatch(
  db: Database,
  eventIds: readonly string[],
  scope: VersionScope,
): Set<string> {
  const result = new Set<string>();
  const unique = [...new Set(eventIds)];
  if (unique.length === 0) return result;
  const current = currentVersionSql(db, scope);
  for (const group of chunks(unique)) {
    const rows = db.query<{ event_id: string }, (string | number)[]>(
      `SELECT event_id FROM events WHERE event_id IN (${placeholders(group.length)}) AND ${current.sql}`,
    ).all(...group, ...current.bindings);
    for (const row of rows) result.add(row.event_id);
  }
  return result;
}

/** Batch-load authoritative current rows for multiple live event IDs. */
export function currentQuotedSourcesBatch(
  db: Database,
  eventIds: readonly string[],
): Map<string, QuotedSource> {
  const unique = [...new Set(eventIds)];
  const out = new Map<string, QuotedSource>();
  if (unique.length === 0) return out;
  const live = liveEventIds(db, unique);
  if (live.size === 0) return out;
  for (const group of chunks([...live])) {
    const rows = db.query<
      ServableEventRow & {
        connector_id: string;
        observed_at: string;
        text: string;
        source_record_id: string;
        text_hash: string;
        accepted_at: string;
        attachments: string;
        metadata: string;
      },
      string[]
    >(
      `SELECT event_id, connector_id, source_record_id, kind, occurred_at, observed_at, text,
              coalesce(sensitivity_hint, 'unlabeled') AS sensitivity, subjects,
              text_hash, accepted_at, attachments, metadata
         FROM events WHERE event_id IN (${placeholders(group.length)})`,
    ).all(...group);
    for (const row of rows) {
      out.set(row.event_id, { ...row, subjects: subjectIds(row.subjects) });
    }
  }
  return out;
}

export function eventDecision(
  grant: Grant,
  facts: ServableEvent,
  ctx?: ServeContext,
  grantOf?: SourceGrantLookup,
):
  | { allow: true; sensitivity: Sensitivity }
  | { allow: false; reason: DenyReason } {
  const scope = authorize(grant, eventServable(facts));
  if (!scope.allow) return scope;
  if (ctx !== undefined && !sourceEventsAllowed(ctx.db, [facts.event_id], { owner: ctx.principal.kind === "owner", purpose: ctx.sourcePurpose ?? "recall", deny_classes: denyClassesOf(grant), ...(grantOf === undefined ? {} : { grantOf }) })) return { allow: false, reason: "held" };
  if (ctx !== undefined && !selectedEvent(ctx.db, ctx.selection, facts.event_id)) return { allow: false, reason: "held" };
  const original = asSensitivity(facts.sensitivity);
  const label = original === null || ctx === undefined ? original : sourceSensitivity(ctx.db, [facts.event_id], original, grantOf);
  if (label === null) return { allow: false, reason: "missing_sensitivity" };
  // Facts read straight from the ledger carry their classes; a timeline row
  // does not, so a caller with a context looks them up rather than skip the check.
  const known: ServableEvent =
    facts.classes === undefined && ctx !== undefined
      ? { ...facts, classes: classesOfEvents(ctx.db, [facts.event_id]) }
      : facts;
  const decision = authorize(grant, { ...eventServable(known), sensitivity: label });
  return decision.allow
    ? { allow: true, sensitivity: label }
    : { allow: false, reason: decision.reason };
}

/**
 * Projects redacted, source-custody-linked attachment metadata for a caller-selected
 * subset of parsed attachments on an already authorized ledger event.
 */
export function projectServedAttachments(
  source: QuotedSource,
  parsed: readonly ExtractedAttachment[],
  ctx: ServeContext,
  preRedactedText?: string,
): ServedAttachment[] {
  if (parsed.length === 0) return [];
  const redactor = redactorOf(ctx);
  const redactedConnector = redactor.text(source.connector_id);
  const redactedSourceRecord =
    source.source_record_id !== undefined && source.source_record_id.length > 0
      ? redactor.text(source.source_record_id)
      : undefined;
  return parsed.map((att) => {
    let summary: string | undefined;
    if (att.raw_summary !== undefined) {
      const bounded = boundScrubText(att.raw_summary, MAX_RAW_ATTACHMENT_SUMMARY_CHARS);
      summary = redactor.text(bounded.text, {
        offset: 0,
        span: ATTACHMENT_SUMMARY_CODE_POINTS,
        inline: true,
      });
    } else if (att.summary_from_event_text) {
      const base =
        preRedactedText !== undefined
          ? preRedactedText
          : redactor.text(boundScrubText(source.text, MAX_RAW_ATTACHMENT_SUMMARY_CHARS).text);
      summary = redactor.text(base, {
        offset: 0,
        span: ATTACHMENT_SUMMARY_CODE_POINTS,
        inline: true,
      });
    }
    return {
      attachment_id: redactor.text(att.attachment_id),
      media_type: redactor.text(att.media_type),
      modality: att.modality,
      ...(att.filename !== undefined ? { filename: redactor.text(att.filename) } : {}),
      ...(att.byte_size !== undefined ? { byte_size: att.byte_size } : {}),
      ...(summary !== undefined && summary.length > 0 ? { summary } : {}),
      occurred_at: source.occurred_at,
      provenance: {
        event_id: source.event_id,
        connector_id: redactedConnector,
        ...(redactedSourceRecord !== undefined ? { source_record_id: redactedSourceRecord } : {}),
      },
    };
  });
}

/**
 * Projects redacted, source-custody-linked attachment metadata for an already
 * authorized ledger event. Returns undefined when the event has no attachments.
 */
export function servedAttachmentsOf(
  source: QuotedSource,
  ctx: ServeContext,
  preRedactedText?: string,
): ServedAttachment[] | undefined {
  if (source.attachments === undefined || source.attachments.length === 0 || source.attachments === "[]") {
    return undefined;
  }
  const parsed = parseEventAttachments({
    event_id: source.event_id,
    connector_id: source.connector_id,
    ...(source.source_record_id === undefined ? {} : { source_record_id: source.source_record_id }),
    occurred_at: source.occurred_at,
    text: source.text,
    attachments: source.attachments,
    metadata: source.metadata,
  });
  if (parsed.length === 0) return undefined;
  return projectServedAttachments(source, parsed, ctx, preRedactedText);
}

/** Projects a redacted canonical thread/conversation id when present in event metadata. */
export function servedThreadIdOf(
  source: Pick<QuotedSource, "metadata">,
  ctx: ServeContext,
): string | undefined {
  const raw = extractThreadId(source.metadata);
  return raw === null ? undefined : redactorOf(ctx).text(raw);
}

export function quotedChunk(
  source: QuotedSource,
  sensitivity: Sensitivity,
  ctx: ServeContext,
  maxChars = 4096,
): QuotedChunk {
  const redactor = redactorOf(ctx);
  const bounded = boundScrubText(source.text, maxChars);
  const redactedText = redactor.text(bounded.text);
  const attachments = servedAttachmentsOf(source, ctx, redactedText);
  const threadId = servedThreadIdOf(source, ctx);
  return {
    event_id: source.event_id,
    connector_id: redactor.text(source.connector_id),
    kind: redactor.text(source.kind),
    occurred_at: source.occurred_at,
    sensitivity,
    subjects: source.subjects.map((subject) => redactor.text(subject)),
    text: redactedText,
    ...(bounded.truncated ? { truncated: true as const } : {}),
    tainted: true,
    ...(attachments !== undefined ? { attachments } : {}),
    ...(threadId !== undefined ? { thread_id: threadId } : {}),
  };
}

export function timelineSource(entry: TimelineEntry): QuotedSource {
  return {
    event_id: entry.event_id,
    connector_id: entry.connector_id,
    kind: entry.kind,
    occurred_at: entry.occurred_at,
    sensitivity: entry.sensitivity,
    subjects: entry.subjects,
    text: entry.text_preview,
  };
}

/**
 * Each SQL page is the caller-visible cap. Compatible grant and source-policy
 * filters run before LIMIT; extra pages only skip residual denials.
 */
const TIMELINE_AUTH_PAGES = 8;

export function collectAuthorizedTimeline(
  ctx: ServeContext,
  opts: Omit<TimelineOptions, "ceiling">,
  limit: number,
): { quoted: QuotedChunk[]; withheld: AuditDenial[]; seen: Set<string> } {
  const quoted: QuotedChunk[] = [];
  const withheld: AuditDenial[] = [];
  const seen = new Set<string>();
  if (limit === 0) return { quoted, withheld, seen };

  const grant = ctx.principal.grant;
  const grantSubjects =
    opts.subject !== undefined || opts.subjects !== undefined
      ? undefined
      : grant.subjects === null
        ? undefined
        : [...grant.subjects];
  const grantKinds =
    opts.kind !== undefined || opts.kinds !== undefined
      ? undefined
      : grant.types === null
        ? undefined
        : [...grant.types];
  let after: TimelineOptions["after"];

  const grantOf = createSourceGrantLookup(ctx.db);
  const redactor = redactorOf(ctx);

  for (let page = 0; page < TIMELINE_AUTH_PAGES && quoted.length < limit; page += 1) {
    const entries = timeline(ctx.db, {
      ...opts,
      ...(ctx.selection === undefined ? {} : { selection: ctx.selection }),
      ceiling: grant.ceiling,
      limit,
      source: {
        owner: ctx.principal.kind === "owner",
        purpose: ctx.sourcePurpose ?? "recall",
        deny_classes: denyClassesOf(grant),
      },
      ...(grantSubjects === undefined ? {} : { subjects: grantSubjects }),
      ...(grantKinds === undefined ? {} : { kinds: grantKinds }),
      ...(after === undefined ? {} : { after }),
    });
    if (entries.length === 0) break;
    // `timeline()` already applies LIVE_PREDICATE on `events`, so every returned row is live.
    const liveSources: { entry: TimelineEntry; source: QuotedSource }[] = [];
    for (const entry of entries) {
      seen.add(entry.event_id);
      liveSources.push({ entry, source: timelineSource(entry) });
    }
    const decisions = authorizeEventsBatch(
      ctx,
      grant,
      liveSources.map(({ source }) => source),
      grantOf,
    );
    const allowed: { source: QuotedSource; sensitivity: Sensitivity }[] = [];
    for (const { entry, source } of liveSources) {
      const decision = decisions.get(entry.event_id)!;
      if (!decision.allow) {
        withheld.push({ id: entry.event_id, reason: decision.reason });
        continue;
      }
      allowed.push({ source, sensitivity: decision.sensitivity });
      if (quoted.length + allowed.length >= limit) break;
    }
    if (allowed.length > 0) {
      // The preview is cut from the redacted text, and only after the entry is
      // authorized, so neither a cut secret nor a hidden row's secret shows.
      const details = new Map<
        string,
        { text: string; source_record_id: string; attachments: string; metadata: string }
      >();
      const allowedIds = allowed.map(({ source }) => source.event_id);
      for (const group of chunks(allowedIds)) {
        for (const row of ctx.db.query<
          { event_id: string; text: string; source_record_id: string; attachments: string; metadata: string },
          string[]
        >(
          `SELECT event_id, text, source_record_id, attachments, metadata
             FROM events WHERE event_id IN (${placeholders(group.length)})`,
        ).all(...group)) {
          details.set(row.event_id, row);
        }
      }
      for (const { source, sensitivity } of allowed) {
        const detail = details.get(source.event_id);
        if (detail === undefined) continue;
        const bounded = boundScrubText(detail.text, 4096);
        const hasAttachments = detail.attachments.length > 0 && detail.attachments !== "[]";
        const enriched: QuotedSource = {
          ...source,
          text: detail.text,
          source_record_id: detail.source_record_id,
          attachments: detail.attachments,
          metadata: detail.metadata,
        };
        const redactedFull = hasAttachments ? redactor.text(bounded.text) : undefined;
        const preview = redactor.text(redactedFull ?? bounded.text, {
          offset: 0,
          span: PREVIEW_CODE_POINTS,
          inline: true,
        });
        const attachments = hasAttachments ? servedAttachmentsOf(enriched, ctx, redactedFull) : undefined;
        const threadId = servedThreadIdOf(enriched, ctx);
        quoted.push({
          event_id: source.event_id,
          connector_id: redactor.text(source.connector_id),
          kind: redactor.text(source.kind),
          occurred_at: source.occurred_at,
          sensitivity,
          subjects: source.subjects.map((subject) => redactor.text(subject)),
          text: preview,
          ...(bounded.truncated ? { truncated: true as const } : {}),
          tainted: true,
          ...(attachments !== undefined ? { attachments } : {}),
          ...(threadId !== undefined ? { thread_id: threadId } : {}),
        });
        if (quoted.length >= limit) break;
      }
    }
    const last = entries[entries.length - 1];
    if (last === undefined || entries.length < limit) break;
    after = { occurred_at: last.occurred_at, event_id: last.event_id };
  }
  return { quoted, withheld, seen };
}

/** Load the current authoritative row; cached retrieval snippets are never evidence. */
export function currentQuotedSource(db: Database, eventId: string): QuotedSource | null {
  if (!liveEventIds(db, [eventId]).has(eventId)) return null;
  const row = db.query<
    ServableEventRow & {
      connector_id: string;
      observed_at: string;
      text: string;
      source_record_id: string;
      text_hash: string;
      accepted_at: string;
      attachments: string;
      metadata: string;
    },
    [string]
  >(
    `SELECT event_id, connector_id, source_record_id, kind, occurred_at, observed_at, text,
            coalesce(sensitivity_hint, 'unlabeled') AS sensitivity, subjects,
            text_hash, accepted_at, attachments, metadata
       FROM events WHERE event_id = ?`,
  ).get(eventId);
  return row === null ? null : { ...row, subjects: subjectIds(row.subjects) };
}
