import { denyClassesOf } from "../agents";
import type { AuditDenial, AuditItem, Grant, Sensitivity } from "../agents";
import { compareRfc3339 } from "../agents/time";
import { claimReadSql } from "../claims/read-scope";
import { getClaim } from "../claims/store";
import type { AuthorityTier, Claim } from "../contracts/proposal";
import { LIVE_PREDICATE } from "../ledger/ledger";
import { tableExists } from "../ledger/schema";
import { sourceServingSql, type SourceGrantLookup, type SourceServingScope } from "../ledger/source-grants";
import { selectedEventSql } from "../query/selection";
import { ceilingSql, instantBoundPair, instantNanoSql, instantPairSql, instantSecondSql, requireCeiling } from "../query/sql";
import {
  extractThreadId,
  type AttachmentModality,
  type ServedAttachment,
} from "../retrieval/attachments";
import { placeholders } from "../util/sql";
import { isRfc3339 } from "../util/time";
import { isPlainObject } from "../util/validate";
import { stringArray } from "../vault/pages";
import type { PageTaint } from "../vault/schema";
import {
  enumOf,
  flag,
  idList,
  identifier,
  limit as parseLimit,
  mediaTypeFilter,
  modalityFilter,
  range,
  rfc3339,
  scopedSubjects,
  scopedTypes,
  scopedWindow,
  threadIdentifier,
} from "./arguments";
import {
  addInstantLowerBound,
  addInstantUpperBound,
  needsThreadScrubCheck,
  optionalFlag,
  rowToQuotedSource,
  scanScopedLedgerEvents,
  servedThreadMatches,
  sourceMatchesMultimodalFilters,
  threadMatchSql,
  type EventTimeBasis,
  type LedgerQueryRow,
  type ScopedLedgerScanOptions,
  type SortOrder,
} from "./attachments";
import { isSearchableUnchanged } from "./search-match";
import { canonChunk, createPageReadAccess, eligible, excerptOf, loadCanon, pageDecision } from "./canon";
import { claimReader } from "./claims";
import { auditArguments, gate, type Served } from "./gate";
import {
  authorizeEventsBatch,
  createSourceGrantLookup,
  currentQuotedSource,
  currentQuotedSourcesBatch,
  eventDecision,
  ownerCannotHaveDeniedEvents,
  quotedChunk,
  type QuotedSource,
} from "./ledger";
import { redactorOf } from "./redact";
import { ENVELOPE_SCHEMA, ServeError, type CanonChunk, type Envelope, type QuotedChunk, type ServeContext } from "./types";

export const DELTA_SECTIONS = ["events", "claims", "canon"] as const;
export type DeltaSection = (typeof DELTA_SECTIONS)[number];

export const DELTA_TIME_BASES = ["occurred_at", "observed_at", "accepted_at"] as const;
export type DeltaTimeBasis = (typeof DELTA_TIME_BASES)[number];

const ORDERS = ["asc", "desc"] as const;
const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;
const MAX_SCOPE_IDS = 16;
const DELTA_EXCERPT_CHARS = 600;
const FULL_TEXT_CHARS = 4_096;
const MAX_CLAIMS_PER_DELTA = 100;
const MAX_CANON_PER_DELTA = 100;
const MAX_THREAD_NEIGHBORS = 100;
const DEFAULT_THREAD_NEIGHBORS = 10;
const MAX_FILTER_PAGES = 8;

export interface DeltaCursor {
  /** RFC3339 timestamp under the active time basis. */
  timestamp: string;
  event_id: string;
}

export interface DeltaDrillDownArgs {
  /** Inclusive RFC3339 lower bound ("what changed since T"). */
  since: string;
  /** Optional exclusive RFC3339 upper bound. */
  until?: string;
  /** Which timestamp column the delta tracks (default "occurred_at"). Grant windows ALWAYS enforce `occurred_at`. */
  time_basis?: DeltaTimeBasis;
  /** Convenience single-subject filter (merged with `subjects`). */
  subject?: string;
  /** Subject filter(s). */
  subjects?: string[];
  /** Source/connector filter. */
  connector_id?: string;
  /** Event kind / page type filters. */
  types?: string[];
  /** Convenience single-kind alias (merged with `types`). */
  kind?: string;
  /** Exact thread / conversation / channel filter. */
  thread_id?: string;
  /** Composable attachment recall filters. */
  has_attachments?: boolean;
  media_type?: string;
  modality?: AttachmentModality;
  /** Composable delta slices (default ["events", "claims", "canon"]). */
  include?: DeltaSection[];
  /** Sort order for delta events (default "asc" chronological). */
  order?: SortOrder;
  /** Return up to 4096 code points of scrubbed text instead of 600-point excerpts. */
  full_text?: boolean;
  /** Maximum events to return per page (default 50, max 200). */
  limit?: number;
  /** Keyset cursor from a prior delta call for lossless pagination. */
  after?: DeltaCursor | undefined;
}

export interface DeltaEventEntry {
  event_id: string;
  citation: string;
  connector_id: string;
  source_record_id?: string;
  kind: string;
  occurred_at: string;
  observed_at: string;
  accepted_at: string;
  sensitivity: Sensitivity;
  subjects: string[];
  thread_id?: string;
  /** "revised" only when an earlier version of the same record is also visible under this grant. */
  change_kind: "added" | "revised";
  supersedes_event_id?: string;
  text: string;
  truncated?: true;
  attachments?: ServedAttachment[];
  tainted: true;
}

export interface DeltaClaimEntry {
  claim_id: string;
  citation: string;
  subject: string | null;
  predicate: string | null;
  object: string | null;
  body: string;
  authority: AuthorityTier;
  confidence: number;
  polarity: string;
  sensitivity: Sensitivity;
  taint: "clean" | "quoted";
  asserted_at: string;
  valid_from: string;
  valid_to: string | null;
  /** Citation links (`event:<event_id>`) back to backing raw ledger evidence. */
  citations: string[];
  /** Authorized superseded claim ids when this claim superseded an earlier visible claim. */
  supersedes_claim_ids?: string[];
}

export interface DeltaCanonEntry {
  page_id: string;
  citation: string;
  path: string;
  title: string;
  type: string;
  updated_at: string;
  sensitivity: Sensitivity;
  taint: PageTaint;
  authority: AuthorityTier | null;
  subjects: string[];
  /** Citation links (`event:<event_id>`) back to backing raw ledger evidence. */
  citations: string[];
}

export interface DeltaDrillDownData {
  window: {
    since: string;
    until: string | null;
    time_basis: DeltaTimeBasis;
  };
  filters: {
    subjects?: string[];
    connector_id?: string;
    types?: string[];
    thread_id?: string;
    has_attachments?: boolean;
    media_type?: string;
    modality?: AttachmentModality;
  };
  events: DeltaEventEntry[];
  claims: DeltaClaimEntry[];
  canon_updates: DeltaCanonEntry[];
  summary: {
    events: number;
    claims: number;
    canon: number;
    attachments: number;
    threads: string[];
  };
  cursor: {
    has_more: boolean;
    next_after?: DeltaCursor;
    watermark?: string;
  };
}

export interface ThreadWindowArgs {
  /** Anchor event id to center the thread window around. At least one of `anchor_event_id` or `thread_id` is required. */
  anchor_event_id?: string;
  /** Exact thread / conversation / channel identifier. */
  thread_id?: string;
  /** Optional connector scope (inferred from anchor when `anchor_event_id` is provided). */
  connector_id?: string;
  /** Preceding thread messages before the anchor (default 10, max 100). Anchor mode only. */
  before?: number;
  /** Following thread messages after the anchor (default 10, max 100). Anchor mode only. */
  after?: number;
  /** Optional inclusive RFC3339 lower bound (intersected with grant window). */
  since?: string;
  /** Optional exclusive RFC3339 upper bound (intersected with grant window). */
  until?: string;
  /** Optional subject filter(s) (checked against grant). */
  subjects?: string[];
  /** Optional event kind filter (checked against grant). */
  kind?: string;
  /** Optional multimodal attachment filters. */
  has_attachments?: boolean;
  media_type?: string;
  modality?: AttachmentModality;
  /** Return full scrubbed text (up to 4096 code points; default true for direct thread drill-down). */
  full_text?: boolean;
  /** Maximum events returned in `thread_id` mode (default 50, max 200). */
  limit?: number;
  /** Optional keyset cursor for pagination in `thread_id` mode. */
  cursor?: DeltaCursor | undefined;
}

export interface ThreadWindowEntry {
  event_id: string;
  citation: string;
  connector_id: string;
  source_record_id?: string;
  kind: string;
  occurred_at: string;
  sensitivity: Sensitivity;
  subjects: string[];
  thread_id?: string;
  position: "before" | "anchor" | "after" | "member";
  text: string;
  truncated?: true;
  attachments?: ServedAttachment[];
  tainted: true;
}

export interface ThreadWindowData {
  mode: "anchor_thread" | "anchor_only" | "thread";
  thread_id: string | null;
  connector_id: string | null;
  anchor_event_id: string | null;
  entries: ThreadWindowEntry[];
  has_more_before: boolean;
  has_more_after: boolean;
  next_after?: DeltaCursor;
  window: {
    since: string | null;
    until: string | null;
  };
}

function parseCursor(field: string, value: unknown): DeltaCursor | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw new ServeError("invalid_arguments", `invalid arguments: ${field}: must be an object with timestamp and event_id`);
  }
  const keys = Object.keys(value);
  if (keys.some((key) => key !== "timestamp" && key !== "event_id")) {
    throw new ServeError("invalid_arguments", `invalid arguments: ${field}: contains unknown keys`);
  }
  return {
    timestamp: rfc3339(`${field}.timestamp`, value["timestamp"]),
    event_id: identifier(`${field}.event_id`, value["event_id"]),
  };
}

function parseInclude(value: unknown): DeltaSection[] {
  if (value === undefined) return [...DELTA_SECTIONS];
  if (!Array.isArray(value)) {
    throw new ServeError("invalid_arguments", "invalid arguments: include: must be an array");
  }
  const parsed = value.map((item) => enumOf("include", item, DELTA_SECTIONS));
  if (new Set(parsed).size !== parsed.length) {
    throw new ServeError("invalid_arguments", "invalid arguments: include: must not repeat an entry");
  }
  return parsed;
}

function mergeScopedIds(
  fieldSingle: string,
  single: unknown,
  fieldMany: string,
  many: unknown,
): string[] | undefined {
  const out: string[] = [];
  const seen = new Set<string>();
  if (single !== undefined) {
    const one = identifier(fieldSingle, single);
    seen.add(one);
    out.push(one);
  }
  if (many !== undefined) {
    for (const item of idList(fieldMany, many, MAX_SCOPE_IDS)) {
      if (seen.has(item)) continue;
      seen.add(item);
      out.push(item);
    }
  }
  if (out.length === 0) return undefined;
  if (out.length > MAX_SCOPE_IDS) {
    throw new ServeError("invalid_arguments", `invalid arguments: ${fieldMany}: must hold at most ${MAX_SCOPE_IDS} entries`);
  }
  return out;
}

function timeValueOf(source: QuotedSource, basis: EventTimeBasis): string {
  if (basis === "observed_at") return source.observed_at ?? source.occurred_at;
  if (basis === "accepted_at") return source.accepted_at ?? source.occurred_at;
  return source.occurred_at;
}

function maxRfc3339(current: string | undefined, candidate: string | null | undefined): string | undefined {
  if (candidate === undefined || candidate === null || !isRfc3339(candidate)) return current;
  if (current === undefined) return candidate;
  return compareRfc3339(candidate, "timestamp", current, "timestamp") > 0 ? candidate : current;
}

interface VisiblePredecessor {
  event_id: string;
  sensitivity: Sensitivity;
}

function recordLineageKey(connectorId: string, sourceRecordId: string, sourceKey: string | null): string {
  return `${connectorId}\0${sourceRecordId}\0${sourceKey === null ? "null" : `key:${sourceKey}`}`;
}

/**
 * Finds the most recent prior authorized live version of each returned event's
 * `(connector_id, source_record_id, source_key)` so revised records link cleanly
 * to their visible predecessor without ever revealing hidden revisions or
 * confusing distinct sources that share a `source_record_id`.
 */
function findVisiblePredecessors(
  ctx: ServeContext,
  grant: Grant,
  events: readonly QuotedSource[],
  grantOf: SourceGrantLookup,
): Map<string, VisiblePredecessor> {
  const predecessors = new Map<string, VisiblePredecessor>();
  const withRecord = events.filter(
    (source) => source.source_record_id !== undefined && source.source_record_id.length > 0,
  );
  if (withRecord.length === 0) return predecessors;

  const selected = selectedEventSql(ctx.selection);
  const ceiling = requireCeiling(grant.ceiling);
  const sourceScope: SourceServingScope = {
    owner: ctx.principal.kind === "owner",
    purpose: ctx.sourcePurpose ?? "recall",
    deny_classes: denyClassesOf(grant),
  };
  const sourceSql = sourceServingSql(ctx.db, sourceScope, ceiling);

  const candidateIds = new Set<string>();
  const byRecord = new Map<string, { event_id: string; accepted_at: string }[]>();
  const sourceKeyByEventId = new Map<string, string | null>();

  const pairClauses: string[] = [];
  const pairBindings: (string | number)[] = [];
  const seenEventIds = new Set<string>();
  for (const source of withRecord) {
    if (seenEventIds.has(source.event_id)) continue;
    seenEventIds.add(source.event_id);
    pairClauses.push(
      `(events.connector_id = ? AND events.source_record_id = ? AND (SELECT source_key FROM source_event_bindings WHERE event_id = events.event_id) IS (SELECT source_key FROM source_event_bindings WHERE event_id = ?))`,
    );
    pairBindings.push(source.connector_id, source.source_record_id!, source.event_id);
  }

  const clauses: string[] = [
    LIVE_PREDICATE,
    selected.sql,
    `(${pairClauses.join(" OR ")})`,
    ceilingSql("events.sensitivity_hint"),
  ];
  const bindings: (string | number)[] = [...selected.bindings, ...pairBindings, ceiling];

  if (grant.subjects !== null) {
    if (grant.subjects.length === 0) return predecessors;
    clauses.push(`EXISTS (
      SELECT 1 FROM json_each(CASE WHEN json_valid(events.subjects) THEN events.subjects ELSE '[]' END) AS subject
      WHERE json_extract(subject.value, '$.subject_id') IN (${placeholders(grant.subjects.length)})
    )`);
    bindings.push(...grant.subjects);
  }
  if (grant.types !== null) {
    if (grant.types.length === 0) return predecessors;
    clauses.push(`events.kind IN (${placeholders(grant.types.length)})`);
    bindings.push(...grant.types);
  }
  if (grant.since !== null) {
    addInstantLowerBound(clauses, bindings, "events.occurred_at", grant.since, "grant since");
  }
  if (grant.until !== null) {
    addInstantUpperBound(clauses, bindings, "events.occurred_at", grant.until, "grant until");
  }
  if (sourceSql !== null) {
    clauses.push(sourceSql.sql);
    bindings.push(...sourceSql.bindings);
  }

  const rows = ctx.db
    .query<
      {
        event_id: string;
        connector_id: string;
        source_record_id: string;
        accepted_at: string;
        source_key: string | null;
      },
      (string | number)[]
    >(
      `SELECT events.event_id, events.connector_id, events.source_record_id, events.accepted_at,
              (SELECT source_key FROM source_event_bindings WHERE event_id = events.event_id) AS source_key
         FROM events
        WHERE ${clauses.join(" AND ")}
        ORDER BY ${instantSecondSql("events.accepted_at")} DESC,
                 ${instantNanoSql("events.accepted_at")} DESC,
                 events.event_id DESC`,
    )
    .all(...bindings);

  for (const row of rows) {
    sourceKeyByEventId.set(row.event_id, row.source_key);
    const key = recordLineageKey(row.connector_id, row.source_record_id, row.source_key);
    const list = byRecord.get(key) ?? [];
    list.push({ event_id: row.event_id, accepted_at: row.accepted_at });
    byRecord.set(key, list);
    candidateIds.add(row.event_id);
  }

  // Verify authorization on candidate predecessors before surfacing any id.
  const currentSet = new Set(withRecord.map((s) => s.event_id));
  const priorCandidateIds = [...candidateIds].filter((id) => !currentSet.has(id));
  if (priorCandidateIds.length === 0) return predecessors;

  const priorSources = currentQuotedSourcesBatch(ctx.db, priorCandidateIds);
  const priorDecisions = authorizeEventsBatch(ctx, grant, [...priorSources.values()], grantOf);

  for (const source of withRecord) {
    if (!sourceKeyByEventId.has(source.event_id)) continue;
    const sourceKey = sourceKeyByEventId.get(source.event_id) ?? null;
    const key = recordLineageKey(source.connector_id, source.source_record_id!, sourceKey);
    const versions = byRecord.get(key);
    if (versions === undefined || versions.length < 2) continue;
    const currentAccepted = source.accepted_at;
    if (currentAccepted === undefined || !isRfc3339(currentAccepted)) continue;
    for (const version of versions) {
      if (version.event_id === source.event_id) continue;
      if (!isRfc3339(version.accepted_at)) continue;
      const cmp = compareRfc3339(version.accepted_at, "accepted_at", currentAccepted, "accepted_at");
      const isEarlier = cmp < 0 || (cmp === 0 && version.event_id < source.event_id);
      if (!isEarlier) continue;
      const decision = priorDecisions.get(version.event_id);
      if (decision?.allow) {
        predecessors.set(source.event_id, {
          event_id: version.event_id,
          sensitivity: decision.sensitivity,
        });
        break;
      }
    }
  }
  return predecessors;
}

function eventCitation(id: string): string {
  return id.startsWith("event:") ? id : `event:${id}`;
}

function rawEventId(id: string): string {
  return id.startsWith("event:") ? id.slice(6) : id;
}

function toBoundedDeltaChunk(
  source: QuotedSource,
  sensitivity: Sensitivity,
  ctx: ServeContext,
  fullText: boolean,
): QuotedChunk {
  const chunk = quotedChunk(source, sensitivity, ctx, fullText ? FULL_TEXT_CHARS : FULL_TEXT_CHARS);
  if (fullText) return chunk;
  const { excerpt, truncated } = excerptOf(chunk.text, DELTA_EXCERPT_CHARS, ctx);
  return truncated ? { ...chunk, text: excerpt, truncated: true } : chunk;
}

/**
 * Composable Delta Drill-Down ("what changed since timestamp T for subject/source X").
 *
 * Returns citation-linked raw events (with attachments, thread ids, and visible
 * revision lineage), newly asserted live claims, and updated canon pages inside
 * `[since, until)` under strict grants, sensitivity ceilings, source policies,
 * and redaction.
 */
export function serveDeltaDrillDown(
  ctx: ServeContext,
  args: DeltaDrillDownArgs,
): Envelope<DeltaDrillDownData> {
  return gate(ctx, "timeline", auditArguments(args), ({ ctx }): Served<DeltaDrillDownData> => {
    const grant = ctx.principal.grant;
    const requestedSince = rfc3339("since", args.since);
    const requestedUntil = args.until === undefined ? undefined : rfc3339("until", args.until);
    const timeBasis: DeltaTimeBasis =
      args.time_basis === undefined ? "occurred_at" : enumOf("time_basis", args.time_basis, DELTA_TIME_BASES);
    const subjects = scopedSubjects(
      grant,
      mergeScopedIds("subject", args.subject, "subjects", args.subjects),
    );
    const types = scopedTypes(
      grant,
      mergeScopedIds("kind", args.kind, "types", args.types),
    );
    const connectorId =
      args.connector_id === undefined ? undefined : identifier("connector_id", args.connector_id);
    const threadId =
      args.thread_id === undefined ? undefined : threadIdentifier("thread_id", args.thread_id);
    const hasAttachments = optionalFlag("has_attachments", args.has_attachments);
    const mediaType =
      args.media_type === undefined ? undefined : mediaTypeFilter("media_type", args.media_type);
    const modality =
      args.modality === undefined ? undefined : modalityFilter("modality", args.modality);
    if (hasAttachments === false && (mediaType !== undefined || modality !== undefined)) {
      throw new ServeError(
        "invalid_arguments",
        "invalid arguments: has_attachments: false cannot be combined with media_type or modality",
      );
    }
    const include = parseInclude(args.include);
    const order: SortOrder = args.order === undefined ? "asc" : enumOf("order", args.order, ORDERS);
    const fullText = flag("full_text", args.full_text);
    const maxRows = parseLimit("limit", args.limit, MAX_LIMIT, DEFAULT_LIMIT);
    const afterCursor = parseCursor("after", args.after);

    const occurredWindow = scopedWindow(
      grant,
      timeBasis === "occurred_at" ? requestedSince : undefined,
      timeBasis === "occurred_at" ? requestedUntil : undefined,
    );
    const effectiveSince = timeBasis === "occurred_at" ? (occurredWindow.since ?? requestedSince) : requestedSince;
    const effectiveUntil = timeBasis === "occurred_at" ? occurredWindow.until : requestedUntil;
    const emptyWindow =
      effectiveUntil !== undefined &&
      compareRfc3339(effectiveSince, "since", effectiveUntil, "until") >= 0;

    const grantOf = createSourceGrantLookup(ctx.db);
    const redactor = redactorOf(ctx);
    const requiresAttachments =
      hasAttachments === true || mediaType !== undefined || modality !== undefined;
    const effectiveHasAttachments =
      hasAttachments === false ? false : requiresAttachments ? true : undefined;
    const eventOnlyFilter =
      threadId !== undefined || requiresAttachments || hasAttachments === false;

    const quoted: QuotedChunk[] = [];
    const deltaEvents: DeltaEventEntry[] = [];
    const canonChunks: CanonChunk[] = [];
    const deltaCanon: DeltaCanonEntry[] = [];
    const deltaClaims: DeltaClaimEntry[] = [];
    const withheld: AuditDenial[] = [];
    const auditServed: AuditItem[] = [];
    const auditEvents: AuditItem[] = [];
    const eventAuthorizations: { id: string; sensitivity: Sensitivity }[] = [];
    const auditedEventIds = new Set<string>();
    const auditedClaimIds = new Set<string>();
    const claimPublications: import("./claims").ClaimPublication[] = [];
    const pageAuthorizations: { id: string; hash: string; sensitivity: Sensitivity }[] = [];
    const seenEventIds = new Set<string>();
    const touchedThreads = new Set<string>();
    let totalAttachments = 0;
    let hasMoreEvents = false;
    let watermark: string | undefined;

    // 1. Raw events delta slice.
    if (!emptyWindow && include.includes("events")) {
      const admittedEvents: { source: QuotedSource; sensitivity: Sensitivity }[] = [];
      let cursor: ScopedLedgerScanOptions["cursor"] =
        afterCursor === undefined
          ? undefined
          : {
              direction: order === "desc" ? "before" : "after",
              timestamp: afterCursor.timestamp,
              event_id: afterCursor.event_id,
            };
      const fetchSize = Math.min(MAX_LIMIT + 1, maxRows + 1);

      for (let page = 0; page < MAX_FILTER_PAGES && admittedEvents.length <= maxRows; page += 1) {
        const batch = scanScopedLedgerEvents(ctx, grant, {
          timeBasis,
          since: effectiveSince,
          ...(effectiveUntil === undefined ? {} : { until: effectiveUntil }),
          ...(timeBasis !== "occurred_at" && grant.since !== null ? { grantSince: grant.since } : {}),
          ...(timeBasis !== "occurred_at" && grant.until !== null ? { grantUntil: grant.until } : {}),
          ...(subjects === undefined ? {} : { subjects }),
          ...(types === undefined ? {} : { kinds: types }),
          ...(connectorId === undefined ? {} : { connector_id: connectorId }),
          ...(threadId === undefined ? {} : { thread_id: threadId }),
          ...(effectiveHasAttachments === undefined ? {} : { has_attachments: effectiveHasAttachments }),
          currentVersionsOnly: true,
          order,
          ...(cursor === undefined ? {} : { cursor }),
          limit: fetchSize,
        });
        if (batch.length === 0) break;

        for (const source of batch) seenEventIds.add(source.event_id);
        const decisions = authorizeEventsBatch(ctx, grant, batch, grantOf);
        for (const source of batch) {
          const decision = decisions.get(source.event_id);
          if (decision === undefined || !decision.allow) {
            if (decision !== undefined) withheld.push({ id: source.event_id, reason: decision.reason });
            continue;
          }
          if (
            !sourceMatchesMultimodalFilters(
              source,
              {
                ...(effectiveHasAttachments === undefined ? {} : { has_attachments: effectiveHasAttachments }),
                ...(mediaType === undefined ? {} : { media_type: mediaType }),
                ...(modality === undefined ? {} : { modality }),
                ...(threadId === undefined ? {} : { thread_id: threadId }),
              },
              ctx,
            )
          ) {
            continue;
          }
          admittedEvents.push({ source, sensitivity: decision.sensitivity });
          if (admittedEvents.length > maxRows) break;
        }

        const last = batch[batch.length - 1];
        if (last === undefined || batch.length < fetchSize) break;
        cursor = {
          direction: order === "desc" ? "before" : "after",
          timestamp: timeValueOf(last, timeBasis),
          event_id: last.event_id,
        };
      }

      hasMoreEvents = admittedEvents.length > maxRows;
      const selectedEvents = admittedEvents.slice(0, maxRows);
      const predecessors = findVisiblePredecessors(
        ctx,
        grant,
        selectedEvents.map(({ source }) => source),
        grantOf,
      );

      const surfacedPredecessors: VisiblePredecessor[] = [];
      for (const { source, sensitivity } of selectedEvents) {
        const chunk = toBoundedDeltaChunk(source, sensitivity, ctx, fullText);
        quoted.push(chunk);
        if (!auditedEventIds.has(chunk.event_id)) {
          auditedEventIds.add(chunk.event_id);
          eventAuthorizations.push({ id: chunk.event_id, sensitivity: chunk.sensitivity });
        }
        const supersedes = predecessors.get(source.event_id);
        if (supersedes !== undefined) surfacedPredecessors.push(supersedes);
        const redactedSourceRecord =
          source.source_record_id !== undefined && source.source_record_id.length > 0
            ? redactor.text(source.source_record_id)
            : undefined;
        if (chunk.attachments !== undefined) totalAttachments += chunk.attachments.length;
        if (chunk.thread_id !== undefined) touchedThreads.add(chunk.thread_id);
        watermark = maxRfc3339(watermark, timeValueOf(source, timeBasis));

        deltaEvents.push({
          event_id: chunk.event_id,
          citation: eventCitation(chunk.event_id),
          connector_id: chunk.connector_id,
          ...(redactedSourceRecord === undefined ? {} : { source_record_id: redactedSourceRecord }),
          kind: chunk.kind,
          occurred_at: source.occurred_at,
          observed_at: source.observed_at ?? source.occurred_at,
          accepted_at: source.accepted_at ?? source.occurred_at,
          sensitivity: chunk.sensitivity,
          subjects: chunk.subjects,
          ...(chunk.thread_id === undefined ? {} : { thread_id: chunk.thread_id }),
          change_kind: supersedes === undefined ? "added" : "revised",
          ...(supersedes === undefined ? {} : { supersedes_event_id: supersedes.event_id }),
          text: chunk.text,
          ...(chunk.truncated ? { truncated: true as const } : {}),
          ...(chunk.attachments === undefined ? {} : { attachments: chunk.attachments }),
          tainted: true,
        });
      }
      for (const supersedes of surfacedPredecessors) {
        if (auditedEventIds.has(supersedes.event_id)) continue;
        auditedEventIds.add(supersedes.event_id);
        eventAuthorizations.push({ id: supersedes.event_id, sensitivity: supersedes.sensitivity });
        auditEvents.push({
          id: supersedes.event_id,
          sensitivity: supersedes.sensitivity,
          taint: "quoted",
          authority: null,
          provenance_count: 1,
        });
      }

      // Owner-only denial accounting for events in the requested window.
      if (ctx.principal.kind === "owner" && !ownerCannotHaveDeniedEvents(ctx, grant, grantOf)) {
        const auditCandidates = scanScopedLedgerEvents(ctx, grant, {
          timeBasis,
          since: effectiveSince,
          ...(effectiveUntil === undefined ? {} : { until: effectiveUntil }),
          ...(subjects === undefined ? {} : { subjects }),
          ...(types === undefined ? {} : { kinds: types }),
          ...(connectorId === undefined ? {} : { connector_id: connectorId }),
          ...(threadId === undefined ? {} : { thread_id: threadId }),
          ...(effectiveHasAttachments === undefined ? {} : { has_attachments: effectiveHasAttachments }),
          currentVersionsOnly: true,
          order,
          omitPolicy: true,
          limit: maxRows,
        }).filter((source) => !seenEventIds.has(source.event_id));
        if (auditCandidates.length > 0) {
          const decisions = authorizeEventsBatch(ctx, grant, auditCandidates, grantOf);
          for (const source of auditCandidates) {
            const decision = decisions.get(source.event_id);
            if (decision !== undefined && !decision.allow) {
              withheld.push({ id: source.event_id, reason: decision.reason });
            }
          }
        }
      }
    }

    // 2. Claims delta slice (live claims asserted in [since, until)).
    if (!emptyWindow && include.includes("claims") && !eventOnlyFilter && tableExists(ctx.db, "claims")) {
      const narrowedGrant: Grant = {
        ...grant,
        ...(subjects === undefined ? {} : { subjects }),
        ...(types === undefined ? {} : { types }),
      };
      const reader = claimReader(
        ctx.db,
        narrowedGrant,
        {
          owner: ctx.principal.kind === "owner",
          purpose: ctx.sourcePurpose ?? "recall",
          grantOf,
        },
        ctx.selection,
      );
      const permitted = claimReadSql(ctx.db, reader.scope);
      const claimClauses: string[] = [
        "claims.status = 'live'",
        permitted.sql,
      ];
      const claimBindings: (string | number)[] = [...permitted.bindings];

      const [sinceSec, sinceNano] = instantBoundPair(effectiveSince, "delta claims since");
      claimClauses.push(`${instantSecondSql("claims.asserted_at")} >= ?`);
      claimBindings.push(sinceSec);
      if (sinceNano > 0) {
        claimClauses.push(`${instantPairSql("claims.asserted_at")} >= (?, ?)`);
        claimBindings.push(sinceSec, sinceNano);
      }
      if (effectiveUntil !== undefined) {
        const [untilSec, untilNano] = instantBoundPair(effectiveUntil, "delta claims until");
        if (untilNano === 0) {
          claimClauses.push(`${instantSecondSql("claims.asserted_at")} < ?`);
          claimBindings.push(untilSec);
        } else {
          claimClauses.push(`${instantSecondSql("claims.asserted_at")} <= ?`, `${instantPairSql("claims.asserted_at")} < (?, ?)`);
          claimBindings.push(untilSec, untilSec, untilNano);
        }
      }
      if (subjects !== undefined) {
        claimClauses.push(
          `(claims.subject IN (${placeholders(subjects.length)}) OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(claims.subjects) THEN claims.subjects ELSE '[]' END) s WHERE s.value IN (${placeholders(subjects.length)})))`,
        );
        claimBindings.push(...subjects, ...subjects);
      }

      const dir = order === "desc" ? "DESC" : "ASC";
      const claimCap = Math.min(maxRows, MAX_CLAIMS_PER_DELTA);
      const claimRows = ctx.db
        .query<{ claim_id: string }, (string | number)[]>(
          `SELECT claims.claim_id
             FROM claims
            WHERE ${claimClauses.join(" AND ")}
            ORDER BY ${instantSecondSql("claims.asserted_at")} ${dir},
                     ${instantNanoSql("claims.asserted_at")} ${dir},
                     claims.claim_id ${dir}
            LIMIT ?`,
        )
        .all(...claimBindings, claimCap * 2);

      const candidateClaims: Claim[] = [];
      for (const row of claimRows) {
        const claim = getClaim(ctx.db, row.claim_id);
        if (claim === null || !reader.canRead(claim)) continue;
        candidateClaims.push(claim);
        if (candidateClaims.length >= claimCap * 2) break;
      }

      // If connector_id filter is active, keep only claims backed by an authorized event from that connector.
      let allowedConnectorEvents: Set<string> | null = null;
      if (connectorId !== undefined && candidateClaims.length > 0) {
        const provIds = [...new Set(candidateClaims.flatMap((c) => c.provenance.map(rawEventId)))];
        const provSources = currentQuotedSourcesBatch(ctx.db, provIds);
        const provDecisions = authorizeEventsBatch(ctx, grant, [...provSources.values()], grantOf);
        allowedConnectorEvents = new Set<string>();
        for (const [id, src] of provSources) {
          if (src.connector_id === connectorId && provDecisions.get(id)?.allow) {
            allowedConnectorEvents.add(id);
          }
        }
      }

      const hasSupersessions = tableExists(ctx.db, "claim_supersessions");
      const supersessionStmt = hasSupersessions
        ? ctx.db.query<{ loser: string }, (string | number)[]>(
            `SELECT cs.loser
               FROM claim_supersessions AS cs
               JOIN claims ON claims.claim_id = cs.loser
              WHERE cs.winner = ?
                AND ${permitted.sql}
              ORDER BY cs.loser`,
          )
        : null;

      const recordServedClaim = (claimId: string): void => {
        if (auditedClaimIds.has(claimId)) return;
        auditedClaimIds.add(claimId);
        auditServed.push(...reader.auditClaim(claimId));
        claimPublications.push(...reader.publication([claimId]));
      };

      for (const claim of candidateClaims) {
        if (deltaClaims.length >= claimCap) break;
        if (
          allowedConnectorEvents !== null &&
          !claim.provenance.some((id) => allowedConnectorEvents!.has(rawEventId(id)))
        ) {
          continue;
        }
        let supersededVisible: string[] | undefined;
        if (supersessionStmt !== null) {
          const priorRows = supersessionStmt.all(claim.claim_id, ...permitted.bindings);
          const visiblePrior: string[] = [];
          for (const prior of priorRows) {
            const priorClaim = getClaim(ctx.db, prior.loser);
            if (priorClaim !== null && reader.canRead(priorClaim)) {
              visiblePrior.push(priorClaim.claim_id);
              recordServedClaim(priorClaim.claim_id);
            }
          }
          if (visiblePrior.length > 0) supersededVisible = visiblePrior;
        }

        recordServedClaim(claim.claim_id);
        watermark = maxRfc3339(watermark, claim.asserted_at);

        deltaClaims.push({
          claim_id: claim.claim_id,
          citation: `claim:${claim.claim_id}`,
          subject: claim.subject === null ? null : redactor.text(claim.subject),
          predicate: claim.predicate === null ? null : redactor.text(claim.predicate),
          object: claim.object === null ? null : redactor.text(claim.object),
          body: redactor.text(claim.body),
          authority: claim.authority,
          confidence: claim.confidence,
          polarity: claim.polarity,
          sensitivity: claim.sensitivity,
          taint: claim.taint,
          asserted_at: claim.asserted_at,
          valid_from: claim.valid_from,
          valid_to: claim.valid_to,
          citations: claim.provenance.map(eventCitation),
          ...(supersededVisible === undefined ? {} : { supersedes_claim_ids: supersededVisible }),
        });
      }
      if (ctx.principal.kind === "owner") {
        for (const denial of reader.denied.values()) withheld.push(denial);
      }
    }

    // 3. Canon updates delta slice (live pages whose verified revision timestamp falls in [since, until)).
    if (!emptyWindow && include.includes("canon") && !eventOnlyFilter) {
      const narrowedGrant: Grant = {
        ...grant,
        ...(subjects === undefined ? {} : { subjects }),
        ...(types === undefined ? {} : { types }),
      };
      const index = loadCanon(ctx, { read_only: true });
      const readAccess = createPageReadAccess(index, narrowedGrant, grantOf);
      const canonCandidates: {
        page: (typeof index.pages)[number];
        decision: Extract<ReturnType<typeof pageDecision>, { allow: true }>;
        updatedAt: string;
      }[] = [];

      for (const page of index.pages) {
        if (!eligible(page)) continue;
        const decision = pageDecision(index, narrowedGrant, page, readAccess);
        if (!decision.allow) {
          if (ctx.principal.kind === "owner") {
            withheld.push({ id: page.id, reason: decision.reason });
          }
          continue;
        }
        const updatedAt = decision.evidence.revision.at;
        if (!isRfc3339(updatedAt)) continue;
        if (compareRfc3339(updatedAt, "updated_at", effectiveSince, "since") < 0) continue;
        if (effectiveUntil !== undefined && compareRfc3339(updatedAt, "updated_at", effectiveUntil, "until") >= 0) {
          continue;
        }
        canonCandidates.push({ page, decision, updatedAt });
      }

      // If connector_id filter is active, retain only pages backed by an authorized event from that connector.
      let allowedConnectorEvents: Set<string> | null = null;
      if (connectorId !== undefined && canonCandidates.length > 0) {
        const provIds = [...new Set(canonCandidates.flatMap((entry) => entry.decision.evidence.sourceIds.map(rawEventId)))];
        const provSources = currentQuotedSourcesBatch(ctx.db, provIds);
        const provDecisions = authorizeEventsBatch(ctx, grant, [...provSources.values()], grantOf);
        allowedConnectorEvents = new Set<string>();
        for (const [id, src] of provSources) {
          if (src.connector_id === connectorId && provDecisions.get(id)?.allow) {
            allowedConnectorEvents.add(id);
          }
        }
      }

      canonCandidates.sort((a, b) => {
        const cmp = compareRfc3339(a.updatedAt, "updated_at", b.updatedAt, "updated_at");
        if (cmp !== 0) return order === "desc" ? -cmp : cmp;
        return order === "desc"
          ? b.page.id.localeCompare(a.page.id)
          : a.page.id.localeCompare(b.page.id);
      });

      const canonCap = Math.min(maxRows, MAX_CANON_PER_DELTA);
      for (const { page, decision, updatedAt } of canonCandidates) {
        if (canonChunks.length >= canonCap) break;
        if (
          allowedConnectorEvents !== null &&
          !decision.evidence.sourceIds.some((id) => allowedConnectorEvents!.has(rawEventId(id)))
        ) {
          continue;
        }
        const { excerpt, truncated } = excerptOf(page.body, DELTA_EXCERPT_CHARS, index.sourceContext);
        const chunk = canonChunk(index, page, decision, excerpt, truncated, true);
        canonChunks.push(chunk);
        pageAuthorizations.push({ id: chunk.page_id, hash: page.contentHash, sensitivity: chunk.sensitivity });
        watermark = maxRfc3339(watermark, updatedAt);

        deltaCanon.push({
          page_id: chunk.page_id,
          citation: `page:${chunk.page_id}`,
          path: chunk.path,
          title: chunk.title,
          type: chunk.type,
          updated_at: updatedAt,
          sensitivity: chunk.sensitivity,
          taint: chunk.taint,
          authority: chunk.authority,
          subjects: [...new Set([...stringArray(page.data["subjects"]), ...chunk.subjects])],
          citations: decision.evidence.sourceIds.map(eventCitation),
        });
      }
    }

    const lastEvent = deltaEvents[deltaEvents.length - 1];
    const nextAfter: DeltaCursor | undefined =
      lastEvent === undefined
        ? undefined
        : {
            timestamp:
              timeBasis === "observed_at"
                ? lastEvent.observed_at
                : timeBasis === "accepted_at"
                  ? lastEvent.accepted_at
                  : lastEvent.occurred_at,
            event_id: lastEvent.event_id,
          };

    return {
      canon: canonChunks,
      quoted,
      withheld,
      ...(auditServed.length === 0 ? {} : { audit_served: auditServed }),
      ...(auditEvents.length === 0 ? {} : { audit_events: auditEvents }),
      authorization: {
        pages: pageAuthorizations,
        events: eventAuthorizations,
        ...(claimPublications.length === 0 ? {} : { claims: claimPublications }),
      },
      data: {
        window: {
          since: effectiveSince,
          until: effectiveUntil ?? null,
          time_basis: timeBasis,
        },
        filters: {
          ...(subjects === undefined ? {} : { subjects }),
          ...(connectorId === undefined ? {} : { connector_id: connectorId }),
          ...(types === undefined ? {} : { types }),
          ...(threadId === undefined ? {} : { thread_id: threadId }),
          ...(hasAttachments === undefined ? {} : { has_attachments: hasAttachments }),
          ...(mediaType === undefined ? {} : { media_type: mediaType }),
          ...(modality === undefined ? {} : { modality }),
        },
        events: deltaEvents,
        claims: deltaClaims,
        canon_updates: deltaCanon,
        summary: {
          events: deltaEvents.length,
          claims: deltaClaims.length,
          canon: deltaCanon.length,
          attachments: totalAttachments,
          threads: [...touchedThreads].sort(),
        },
        cursor: {
          has_more: hasMoreEvents,
          ...(nextAfter === undefined ? {} : { next_after: nextAfter }),
          ...(watermark === undefined ? {} : { watermark }),
        },
      },
    };
  }, ENVELOPE_SCHEMA);
}

/**
 * Single policy-scoped SQL anchor resolution for non-owner principals.
 * Missing, deleted, hidden, over-ceiling, class-denied, source-denied,
 * unselected, out-of-window (strictly exclusive `until`), wrong-connector, and
 * wrong-thread anchors all execute the exact same SQL statement and return 0 rows.
 */
function resolveScopedAnchorEvent(
  ctx: ServeContext,
  grant: Grant,
  opts: {
    anchorEventId: string;
    subjects?: readonly string[];
    kinds?: readonly string[];
    since?: string;
    until?: string;
    connectorId?: string;
    threadId?: string;
  },
): QuotedSource | null {
  const selected = selectedEventSql(ctx.selection);
  const ceiling = requireCeiling(grant.ceiling);
  const sourceScope: SourceServingScope = {
    owner: false,
    purpose: ctx.sourcePurpose ?? "recall",
    deny_classes: denyClassesOf(grant),
  };
  const clauses: string[] = [
    "events.event_id = ?",
    LIVE_PREDICATE,
    selected.sql,
    ceilingSql("events.sensitivity_hint"),
  ];
  const bindings: (string | number)[] = [opts.anchorEventId, ...selected.bindings, ceiling];

  const sourceSql = sourceServingSql(ctx.db, sourceScope, ceiling);
  if (sourceSql !== null) {
    clauses.push(sourceSql.sql);
    bindings.push(...sourceSql.bindings);
  }
  if (opts.subjects !== undefined) {
    if (opts.subjects.length === 0) {
      clauses.push("0");
    } else {
      clauses.push(`EXISTS (
        SELECT 1
          FROM json_each(CASE WHEN json_valid(events.subjects) THEN events.subjects ELSE '[]' END) AS subject
         WHERE json_extract(subject.value, '$.subject_id') IN (${placeholders(opts.subjects.length)})
      )`);
      bindings.push(...opts.subjects);
    }
  }
  if (opts.kinds !== undefined) {
    if (opts.kinds.length === 0) {
      clauses.push("0");
    } else {
      clauses.push(`events.kind IN (${placeholders(opts.kinds.length)})`);
      bindings.push(...opts.kinds);
    }
  }
  if (opts.since !== undefined) {
    addInstantLowerBound(clauses, bindings, "events.occurred_at", opts.since, "thread window since");
  }
  if (opts.until !== undefined) {
    addInstantUpperBound(clauses, bindings, "events.occurred_at", opts.until, "thread window until");
  }
  if (opts.connectorId !== undefined) {
    clauses.push("events.connector_id = ?");
    bindings.push(opts.connectorId);
  }
  if (opts.threadId !== undefined) {
    if (needsThreadScrubCheck(ctx) && !isSearchableUnchanged(opts.threadId, undefined, ctx.servingSecrets)) {
      clauses.push("0");
    } else {
      const thread = threadMatchSql(opts.threadId);
      clauses.push(thread.sql);
      bindings.push(...thread.bindings);
    }
  }

  const row = ctx.db
    .query<LedgerQueryRow, (string | number)[]>(
      `SELECT events.event_id, events.connector_id, events.source_record_id, events.kind,
              events.occurred_at, events.observed_at, events.accepted_at, events.text,
              coalesce(events.sensitivity_hint, 'unlabeled') AS sensitivity,
              events.subjects, events.text_hash, events.attachments, events.metadata
         FROM events
        WHERE ${clauses.join(" AND ")}
        LIMIT 1`,
    )
    .get(...bindings);
  return row === null ? null : rowToQuotedSource(row);
}

function buildThreadEntry(
  source: QuotedSource,
  sensitivity: Sensitivity,
  position: ThreadWindowEntry["position"],
  ctx: ServeContext,
  fullText: boolean,
): { chunk: QuotedChunk; entry: ThreadWindowEntry } {
  const redactor = redactorOf(ctx);
  const chunk = toBoundedDeltaChunk(source, sensitivity, ctx, fullText);
  const redactedSourceRecord =
    source.source_record_id !== undefined && source.source_record_id.length > 0
      ? redactor.text(source.source_record_id)
      : undefined;
  return {
    chunk,
    entry: {
      event_id: chunk.event_id,
      citation: eventCitation(chunk.event_id),
      connector_id: chunk.connector_id,
      ...(redactedSourceRecord === undefined ? {} : { source_record_id: redactedSourceRecord }),
      kind: chunk.kind,
      occurred_at: source.occurred_at,
      sensitivity: chunk.sensitivity,
      subjects: chunk.subjects,
      ...(chunk.thread_id === undefined ? {} : { thread_id: chunk.thread_id }),
      position,
      text: chunk.text,
      ...(chunk.truncated ? { truncated: true as const } : {}),
      ...(chunk.attachments === undefined ? {} : { attachments: chunk.attachments }),
      tainted: true,
    },
  };
}

/**
 * Exact-Thread Window Drill-Down.
 *
 * Either centers a bounded `[before, anchor, after]` raw-evidence window around
 * a cited `anchor_event_id` within its exact thread/conversation, or reads a
 * bounded `[since, until)` slice of a named `thread_id`. Strictly enforces
 * grants, sensitivity ceilings, source policies, and scrubbing; missing or
 * unauthorized anchors fail closed identically to omitted expansion.
 */
export function serveThreadWindow(
  ctx: ServeContext,
  args: ThreadWindowArgs,
): Envelope<ThreadWindowData | undefined> {
  return gate(ctx, "timeline", auditArguments(args), ({ ctx }): Served<ThreadWindowData | undefined> => {
    const grant = ctx.principal.grant;
    const anchorEventId =
      args.anchor_event_id === undefined ? undefined : identifier("anchor_event_id", args.anchor_event_id);
    const requestedThreadId =
      args.thread_id === undefined ? undefined : threadIdentifier("thread_id", args.thread_id);
    if (anchorEventId === undefined && requestedThreadId === undefined) {
      throw new ServeError(
        "invalid_arguments",
        "invalid arguments: anchor_event_id or thread_id is required",
      );
    }
    if (anchorEventId === undefined && (args.before !== undefined || args.after !== undefined)) {
      throw new ServeError(
        "invalid_arguments",
        "invalid arguments: before and after require anchor_event_id",
      );
    }
    if (anchorEventId !== undefined && (args.limit !== undefined || args.cursor !== undefined)) {
      throw new ServeError(
        "invalid_arguments",
        "invalid arguments: limit and cursor cannot be combined with anchor_event_id",
      );
    }

    const connectorId =
      args.connector_id === undefined ? undefined : identifier("connector_id", args.connector_id);
    const beforeCount = range("before", args.before, 0, MAX_THREAD_NEIGHBORS, DEFAULT_THREAD_NEIGHBORS);
    const afterCount = range("after", args.after, 0, MAX_THREAD_NEIGHBORS, DEFAULT_THREAD_NEIGHBORS);
    const maxRows = parseLimit("limit", args.limit, MAX_LIMIT, DEFAULT_LIMIT);
    const window = scopedWindow(
      grant,
      args.since === undefined ? undefined : rfc3339("since", args.since),
      args.until === undefined ? undefined : rfc3339("until", args.until),
    );
    const subjects = scopedSubjects(
      grant,
      args.subjects === undefined ? undefined : idList("subjects", args.subjects, MAX_SCOPE_IDS),
    );
    const kind = args.kind === undefined ? undefined : identifier("kind", args.kind);
    if (kind !== undefined) scopedTypes(grant, [kind]);
    const kinds = kind !== undefined ? [kind] : grant.types === null ? undefined : [...grant.types];
    const hasAttachments = optionalFlag("has_attachments", args.has_attachments);
    const mediaType =
      args.media_type === undefined ? undefined : mediaTypeFilter("media_type", args.media_type);
    const modality =
      args.modality === undefined ? undefined : modalityFilter("modality", args.modality);
    if (hasAttachments === false && (mediaType !== undefined || modality !== undefined)) {
      throw new ServeError(
        "invalid_arguments",
        "invalid arguments: has_attachments: false cannot be combined with media_type or modality",
      );
    }
    const fullText = args.full_text === undefined ? true : flag("full_text", args.full_text);
    const pageCursor = parseCursor("cursor", args.cursor);

    const requiresAttachments =
      hasAttachments === true || mediaType !== undefined || modality !== undefined;
    const effectiveHasAttachments =
      hasAttachments === false ? false : requiresAttachments ? true : undefined;
    const grantOf = createSourceGrantLookup(ctx.db);
    const redactor = redactorOf(ctx);
    const narrowedGrant: Grant = {
      ...grant,
      ...(subjects === undefined ? {} : { subjects }),
      ...(kinds === undefined ? {} : { types: kinds }),
      ...(window.since === undefined ? {} : { since: window.since }),
      ...(window.until === undefined ? {} : { until: window.until }),
    };

    // Mode 1: Anchor-centered thread window.
    if (anchorEventId !== undefined) {
      const anchor =
        ctx.principal.kind === "owner"
          ? currentQuotedSource(ctx.db, anchorEventId)
          : resolveScopedAnchorEvent(ctx, grant, {
              anchorEventId,
              ...(subjects === undefined ? {} : { subjects }),
              ...(kinds === undefined ? {} : { kinds }),
              ...(window.since === undefined ? {} : { since: window.since }),
              ...(window.until === undefined ? {} : { until: window.until }),
              ...(connectorId === undefined ? {} : { connectorId }),
              ...(requestedThreadId === undefined ? {} : { threadId: requestedThreadId }),
            });
      if (anchor === null) return { canon: [], quoted: [], withheld: [] };
      const decision = eventDecision(narrowedGrant, anchor, ctx, grantOf);
      if (!decision.allow) {
        return {
          canon: [],
          quoted: [],
          withheld: ctx.principal.kind === "owner" ? [{ id: anchorEventId, reason: decision.reason }] : [],
        };
      }
      if (
        window.until !== undefined &&
        compareRfc3339(anchor.occurred_at, "occurred_at", window.until, "until") >= 0
      ) {
        return { canon: [], quoted: [], withheld: [] };
      }
      if (connectorId !== undefined && anchor.connector_id !== connectorId) {
        return { canon: [], quoted: [], withheld: [] };
      }
      if (requestedThreadId !== undefined && !servedThreadMatches(anchor.metadata, requestedThreadId, ctx)) {
        return { canon: [], quoted: [], withheld: [] };
      }

      const resolvedThread = requestedThreadId ?? extractThreadId(anchor.metadata);
      const anchorBuilt = buildThreadEntry(anchor, decision.sensitivity, "anchor", ctx, fullText);

      if (resolvedThread === null) {
        return {
          canon: [],
          quoted: [anchorBuilt.chunk],
          withheld: [],
          authorization: {
            pages: [],
            events: [{ id: anchor.event_id, sensitivity: decision.sensitivity }],
          },
          data: {
            mode: "anchor_only",
            thread_id: null,
            connector_id: redactor.text(anchor.connector_id),
            anchor_event_id: anchor.event_id,
            entries: [anchorBuilt.entry],
            has_more_before: false,
            has_more_after: false,
            window: { since: window.since ?? null, until: window.until ?? null },
          },
        };
      }

      const scanDirection = (
        direction: "before" | "after",
        want: number,
      ): { items: { source: QuotedSource; sensitivity: Sensitivity }[]; hasMore: boolean } => {
        if (want === 0) return { items: [], hasMore: false };
        const collected: { source: QuotedSource; sensitivity: Sensitivity }[] = [];
        let cursor: ScopedLedgerScanOptions["cursor"] = {
          direction,
          timestamp: anchor.occurred_at,
          event_id: anchor.event_id,
        };
        const pageSize = Math.min(MAX_THREAD_NEIGHBORS + 1, want + 1);
        for (let page = 0; page < MAX_FILTER_PAGES && collected.length <= want; page += 1) {
          const batch = scanScopedLedgerEvents(ctx, narrowedGrant, {
            connector_id: anchor.connector_id,
            thread_id: resolvedThread,
            ...(subjects === undefined ? {} : { subjects }),
            ...(kinds === undefined ? {} : { kinds }),
            ...(window.since === undefined ? {} : { since: window.since }),
            ...(window.until === undefined ? {} : { until: window.until }),
            ...(effectiveHasAttachments === undefined ? {} : { has_attachments: effectiveHasAttachments }),
            currentVersionsOnly: true,
            order: direction === "before" ? "desc" : "asc",
            cursor,
            limit: pageSize,
          });
          if (batch.length === 0) break;
          const decisions = authorizeEventsBatch(ctx, narrowedGrant, batch, grantOf);
          for (const source of batch) {
            if (source.event_id === anchor.event_id) continue;
            const dec = decisions.get(source.event_id);
            if (dec === undefined || !dec.allow) continue;
            if (
              !sourceMatchesMultimodalFilters(
                source,
                {
                  ...(effectiveHasAttachments === undefined ? {} : { has_attachments: effectiveHasAttachments }),
                  ...(mediaType === undefined ? {} : { media_type: mediaType }),
                  ...(modality === undefined ? {} : { modality }),
                  thread_id: resolvedThread,
                },
                ctx,
              )
            ) {
              continue;
            }
            collected.push({ source, sensitivity: dec.sensitivity });
            if (collected.length > want) break;
          }
          const last = batch[batch.length - 1];
          if (last === undefined || batch.length < pageSize) break;
          cursor = { direction, timestamp: last.occurred_at, event_id: last.event_id };
        }
        const hasMore = collected.length > want;
        const trimmed = collected.slice(0, want);
        if (direction === "before") trimmed.reverse();
        return { items: trimmed, hasMore };
      };

      const beforeSlice = scanDirection("before", beforeCount);
      const afterSlice = scanDirection("after", afterCount);

      const quoted: QuotedChunk[] = [];
      const entries: ThreadWindowEntry[] = [];
      for (const item of beforeSlice.items) {
        const built = buildThreadEntry(item.source, item.sensitivity, "before", ctx, fullText);
        quoted.push(built.chunk);
        entries.push(built.entry);
      }
      quoted.push(anchorBuilt.chunk);
      entries.push(anchorBuilt.entry);
      for (const item of afterSlice.items) {
        const built = buildThreadEntry(item.source, item.sensitivity, "after", ctx, fullText);
        quoted.push(built.chunk);
        entries.push(built.entry);
      }

      const lastEntry = entries[entries.length - 1];
      return {
        canon: [],
        quoted,
        withheld: [],
        authorization: {
          pages: [],
          events: quoted.map((chunk) => ({ id: chunk.event_id, sensitivity: chunk.sensitivity })),
        },
        data: {
          mode: "anchor_thread",
          thread_id: redactor.text(resolvedThread),
          connector_id: redactor.text(anchor.connector_id),
          anchor_event_id: anchor.event_id,
          entries,
          has_more_before: beforeSlice.hasMore,
          has_more_after: afterSlice.hasMore,
          ...(lastEntry === undefined
            ? {}
            : { next_after: { timestamp: lastEntry.occurred_at, event_id: lastEntry.event_id } }),
          window: { since: window.since ?? null, until: window.until ?? null },
        },
      };
    }

    // Mode 2: Named thread_id window.
    const threadId = requestedThreadId!;
    const collected: { source: QuotedSource; sensitivity: Sensitivity }[] = [];
    const seen = new Set<string>();
    const withheld: AuditDenial[] = [];
    let cursor: ScopedLedgerScanOptions["cursor"] =
      pageCursor === undefined
        ? undefined
        : { direction: "after", timestamp: pageCursor.timestamp, event_id: pageCursor.event_id };
    const fetchSize = Math.min(MAX_LIMIT + 1, maxRows + 1);

    for (let page = 0; page < MAX_FILTER_PAGES && collected.length <= maxRows; page += 1) {
      const batch = scanScopedLedgerEvents(ctx, narrowedGrant, {
        thread_id: threadId,
        ...(connectorId === undefined ? {} : { connector_id: connectorId }),
        ...(subjects === undefined ? {} : { subjects }),
        ...(kinds === undefined ? {} : { kinds }),
        ...(window.since === undefined ? {} : { since: window.since }),
        ...(window.until === undefined ? {} : { until: window.until }),
        ...(effectiveHasAttachments === undefined ? {} : { has_attachments: effectiveHasAttachments }),
        currentVersionsOnly: true,
        order: "asc",
        ...(cursor === undefined ? {} : { cursor }),
        limit: fetchSize,
      });
      if (batch.length === 0) break;
      for (const source of batch) seen.add(source.event_id);
      const decisions = authorizeEventsBatch(ctx, narrowedGrant, batch, grantOf);
      for (const source of batch) {
        const decision = decisions.get(source.event_id);
        if (decision === undefined || !decision.allow) {
          if (decision !== undefined) withheld.push({ id: source.event_id, reason: decision.reason });
          continue;
        }
        if (
          !sourceMatchesMultimodalFilters(
            source,
            {
              ...(effectiveHasAttachments === undefined ? {} : { has_attachments: effectiveHasAttachments }),
              ...(mediaType === undefined ? {} : { media_type: mediaType }),
              ...(modality === undefined ? {} : { modality }),
              thread_id: threadId,
            },
            ctx,
          )
        ) {
          continue;
        }
        collected.push({ source, sensitivity: decision.sensitivity });
        if (collected.length > maxRows) break;
      }
      const last = batch[batch.length - 1];
      if (last === undefined || batch.length < fetchSize) break;
      cursor = { direction: "after", timestamp: last.occurred_at, event_id: last.event_id };
    }

    if (ctx.principal.kind === "owner" && !ownerCannotHaveDeniedEvents(ctx, grant, grantOf)) {
      const auditCandidates = scanScopedLedgerEvents(ctx, grant, {
        thread_id: threadId,
        ...(connectorId === undefined ? {} : { connector_id: connectorId }),
        ...(subjects === undefined ? {} : { subjects }),
        ...(kinds === undefined ? {} : { kinds }),
        ...(window.since === undefined ? {} : { since: window.since }),
        ...(window.until === undefined ? {} : { until: window.until }),
        ...(effectiveHasAttachments === undefined ? {} : { has_attachments: effectiveHasAttachments }),
        currentVersionsOnly: true,
        order: "asc",
        omitPolicy: true,
        limit: maxRows,
      }).filter((source) => !seen.has(source.event_id));
      if (auditCandidates.length > 0) {
        const decisions = authorizeEventsBatch(ctx, grant, auditCandidates, grantOf);
        for (const source of auditCandidates) {
          const decision = decisions.get(source.event_id);
          if (decision !== undefined && !decision.allow) {
            withheld.push({ id: source.event_id, reason: decision.reason });
          }
        }
      }
    }

    const hasMore = collected.length > maxRows;
    const selected = collected.slice(0, maxRows);
    const quoted: QuotedChunk[] = [];
    const entries: ThreadWindowEntry[] = [];
    for (const item of selected) {
      const built = buildThreadEntry(item.source, item.sensitivity, "member", ctx, fullText);
      quoted.push(built.chunk);
      entries.push(built.entry);
    }
    const lastEntry = entries[entries.length - 1];

    return {
      canon: [],
      quoted,
      withheld,
      authorization: {
        pages: [],
        events: quoted.map((chunk) => ({ id: chunk.event_id, sensitivity: chunk.sensitivity })),
      },
      data: {
        mode: "thread",
        thread_id: redactor.text(threadId),
        connector_id: connectorId === undefined ? null : redactor.text(connectorId),
        anchor_event_id: null,
        entries,
        has_more_before: false,
        has_more_after: hasMore,
        ...(lastEntry === undefined
          ? {}
          : { next_after: { timestamp: lastEntry.occurred_at, event_id: lastEntry.event_id } }),
        window: { since: window.since ?? null, until: window.until ?? null },
      },
    };
  }, ENVELOPE_SCHEMA);
}
