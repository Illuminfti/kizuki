import type { Database } from "bun:sqlite";
import { denyClassesOf } from "../agents";
import type { AuditDenial, Grant, Sensitivity } from "../agents";
import { compareRfc3339 } from "../agents/time";
import { LIVE_PREDICATE } from "../ledger/ledger";
import { sourceServingSql, type SourceGrantLookup, type SourceServingScope } from "../ledger/source-grants";
import { boundScrubText } from "../producer/scrub";
import { selectedEventSql } from "../query/selection";
import { ceilingSql, instantBoundPair, instantNanoSql, instantPairSql, instantSecondSql, requireCeiling } from "../query/sql";
import { PREVIEW_CODE_POINTS } from "../query/timeline";
import {
  ATTACHMENT_SUMMARY_CODE_POINTS,
  MAX_RAW_ATTACHMENT_SUMMARY_CHARS,
  THREAD_METADATA_KEYS,
  attachmentMatchesFilter,
  eventMatchesThreadId,
  extractThreadCandidates,
  formatAttachmentSearchText,
  parseEventAttachments,
  type AttachmentModality,
  type ServedAttachment,
} from "../retrieval/attachments";
import { currentVersionSql } from "../search/versions";
import { placeholders } from "../util/sql";
import {
  day as parseDay,
  enumOf,
  flag,
  idList,
  identifier,
  limit as parseLimit,
  mediaTypeFilter,
  modalityFilter,
  rfc3339,
  scopedSubjects,
  scopedTypes,
  scopedWindow,
  text as parseText,
  threadIdentifier,
} from "./arguments";
import { auditArguments, gate, type Served } from "./gate";
import {
  authorizeEventsBatch,
  createSourceGrantLookup,
  ownerCannotHaveDeniedEvents,
  projectServedAttachments,
  quotedChunk,
  servedAttachmentsOf,
  servedThreadIdOf,
  type QuotedSource,
} from "./ledger";
import { redactorOf } from "./redact";
import { isSearchableUnchanged, searchableText, servedTextMatcher } from "./search-match";
import { ENVELOPE_SCHEMA, ServeError, type Envelope, type QuotedChunk, type ServeContext } from "./types";

const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;
const MAX_QUERY_CHARS = 512;
const MAX_SCOPE_IDS = 16;
const MAX_SCAN_PAGES = 8;
const ATTACHMENT_SEARCH_SCAN_LIMIT = 100;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const ORDERS = ["asc", "desc"] as const;
export type SortOrder = (typeof ORDERS)[number];
export type EventTimeBasis = "occurred_at" | "observed_at" | "accepted_at";

export interface LedgerQueryRow {
  event_id: string;
  connector_id: string;
  source_record_id: string;
  kind: string;
  occurred_at: string;
  observed_at: string;
  accepted_at: string;
  text: string;
  sensitivity: string;
  subjects: string;
  text_hash: string;
  attachments: string;
  metadata: string;
}

export interface ScopedLedgerScanOptions {
  day?: string;
  since?: string;
  until?: string;
  /** Which timestamp column `since`/`until` and ordering apply to. Grant windows always enforce `occurred_at`. */
  timeBasis?: EventTimeBasis;
  /** Optional grant window enforced strictly on `events.occurred_at`. */
  grantSince?: string;
  grantUntil?: string;
  subjects?: readonly string[];
  kinds?: readonly string[];
  connector_id?: string;
  thread_id?: string;
  has_attachments?: boolean;
  currentVersionsOnly?: boolean;
  order?: SortOrder;
  /** Exclusive keyset cursor for pagination or anchor-relative scanning. */
  cursor?: {
    direction: "after" | "before";
    timestamp: string;
    event_id: string;
  };
  limit: number;
  /** Owner audit scan omits ceiling and source policy so denials can be counted. */
  omitPolicy?: boolean;
}

export interface AttachmentsArgs {
  /** Optional search query over attachment filename, media type, modality, caption/transcript summary, or event text. */
  query?: string;
  /** Exact MIME ("application/pdf") or prefix ("image/", "audio/"). */
  media_type?: string;
  /** Multimodal category ("image" | "screenshot" | "audio" | "video" | "pdf" | "document" | "other"). */
  modality?: AttachmentModality;
  subjects?: string[];
  connector_id?: string;
  kind?: string;
  thread_id?: string;
  since?: string;
  until?: string;
  order?: SortOrder;
  limit?: number;
}

export interface AttachmentRecallItem extends ServedAttachment {
  sensitivity: Sensitivity;
  subjects: string[];
  kind: string;
  thread_id?: string;
  /** Canonical citation handle (`event:<event_id>`). */
  citation: string;
  tainted: true;
}

export interface AttachmentsData {
  attachments: AttachmentRecallItem[];
  total_returned: number;
  has_more: boolean;
  filters: {
    query?: string;
    media_type?: string;
    modality?: AttachmentModality;
    thread_id?: string;
    since?: string;
    until?: string;
  };
}

function dayWindow(calendarDay: string): { since: string; until: string } {
  if (!DAY_RE.test(calendarDay)) {
    throw new ServeError("invalid_arguments", "invalid arguments: day: must be a YYYY-MM-DD calendar day");
  }
  const start = new Date(`${calendarDay}T00:00:00.000Z`);
  if (Number.isNaN(start.getTime()) || start.toISOString().slice(0, 10) !== calendarDay) {
    throw new ServeError("invalid_arguments", "invalid arguments: day: must be a real UTC calendar day");
  }
  return {
    since: start.toISOString(),
    until: new Date(start.getTime() + 86_400_000).toISOString(),
  };
}

/** True when filters must verify scrubbed identity equality to avoid secret-confirmation oracles. */
export function needsThreadScrubCheck(ctx: ServeContext): boolean {
  return ctx.principal.kind !== "owner" || (ctx.servingSecrets?.length ?? 0) > 0;
}

/**
 * Verifies that `metadata` has a thread/conversation/channel identifier equal
 * to `target`. For non-owners (and owners when `servingSecrets` is non-empty),
 * the matched candidate must also equal its scrubbed form so `thread_id`
 * filters can never confirm redacted secrets.
 */
export function servedThreadMatches(
  metadata: Record<string, unknown> | string | null | undefined,
  target: string,
  ctx: ServeContext,
): boolean {
  if (!needsThreadScrubCheck(ctx)) {
    return eventMatchesThreadId(metadata, target);
  }
  for (const candidate of extractThreadCandidates(metadata)) {
    if (candidate === target && searchableText(candidate, undefined, ctx.servingSecrets) === target) {
      return true;
    }
  }
  return false;
}

/** SQL predicate matching any canonical thread/conversation/channel key in `events.metadata`. */
export function threadMatchSql(threadId: string): { sql: string; bindings: string[] } {
  const branches = THREAD_METADATA_KEYS.map(
    (key) =>
      `(json_type(events.metadata, '$.${key}') IN ('text', 'integer', 'real') AND CAST(json_extract(events.metadata, '$.${key}') AS TEXT) = ?)`,
  );
  return {
    sql: `(events.metadata <> '{}' AND CASE WHEN json_valid(events.metadata) THEN (${branches.join(" OR ")}) ELSE 0 END)`,
    bindings: THREAD_METADATA_KEYS.map(() => threadId),
  };
}

export function rowToQuotedSource(row: LedgerQueryRow): QuotedSource {
  const subjects =
    row.subjects === "[]"
      ? []
      : (JSON.parse(row.subjects) as { subject_id: string }[]).map(({ subject_id }) => subject_id);
  return {
    event_id: row.event_id,
    connector_id: row.connector_id,
    source_record_id: row.source_record_id,
    kind: row.kind,
    occurred_at: row.occurred_at,
    observed_at: row.observed_at,
    accepted_at: row.accepted_at,
    text: row.text,
    sensitivity: row.sensitivity,
    subjects,
    text_hash: row.text_hash,
    attachments: row.attachments,
    metadata: row.metadata,
  };
}

export function addInstantLowerBound(
  clauses: string[],
  bindings: (string | number)[],
  column: string,
  value: string,
  label: string,
): void {
  const secSql = instantSecondSql(column);
  const pairSql = instantPairSql(column);
  const [startSec, startNano] = instantBoundPair(value, label);
  clauses.push(`${secSql} >= ?`);
  bindings.push(startSec);
  if (startNano > 0) {
    clauses.push(`${pairSql} >= (?, ?)`);
    bindings.push(startSec, startNano);
  }
}

export function addInstantUpperBound(
  clauses: string[],
  bindings: (string | number)[],
  column: string,
  value: string,
  label: string,
): void {
  const secSql = instantSecondSql(column);
  const pairSql = instantPairSql(column);
  const [endSec, endNano] = instantBoundPair(value, label);
  if (endNano === 0) {
    clauses.push(`${secSql} < ?`);
    bindings.push(endSec);
  } else {
    clauses.push(`${secSql} <= ?`, `${pairSql} < (?, ?)`);
    bindings.push(endSec, endSec, endNano);
  }
}

function intersectScopeList(
  grantAllowed: readonly string[] | null,
  requested: readonly string[] | undefined,
): string[] | undefined {
  if (grantAllowed === null) {
    return requested === undefined ? undefined : [...new Set(requested)];
  }
  if (requested === undefined) {
    return [...new Set(grantAllowed)];
  }
  const allowed = new Set(grantAllowed);
  return [...new Set(requested)].filter((item) => allowed.has(item));
}

function maxInstant(
  left: string | undefined,
  right: string | undefined,
  label: string,
): string | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return compareRfc3339(left, label, right, label) >= 0 ? left : right;
}

function minInstant(
  left: string | undefined,
  right: string | undefined,
  label: string,
): string | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return compareRfc3339(left, label, right, label) <= 0 ? left : right;
}

/**
 * Policy-scoped SQL scan over live ledger events. Every grant, ceiling, source
 * policy, class denial, subject, kind, window, thread, and attachment predicate
 * runs inside SQL before `LIMIT` so hidden events never enter JS work counters.
 */
export function scanScopedLedgerEvents(
  ctx: ServeContext,
  grant: Grant,
  opts: ScopedLedgerScanOptions,
): QuotedSource[] {
  if (opts.limit <= 0) return [];

  // Derive effective grant boundaries by intersecting `grant` with `opts` so
  // no caller can omit or widen grant scopes in SQL or `currentVersionSql`.
  const effectiveSubjects = intersectScopeList(grant.subjects, opts.subjects);
  const effectiveKinds = intersectScopeList(grant.types, opts.kinds);
  if (effectiveSubjects !== undefined && effectiveSubjects.length === 0) return [];
  if (effectiveKinds !== undefined && effectiveKinds.length === 0) return [];

  const timeBasis: EventTimeBasis = opts.timeBasis ?? "occurred_at";
  const effectiveGrantSince = maxInstant(grant.since ?? undefined, opts.grantSince, "grant since");
  const effectiveGrantUntil = minInstant(grant.until ?? undefined, opts.grantUntil, "grant until");
  if (
    effectiveGrantSince !== undefined &&
    effectiveGrantUntil !== undefined &&
    compareRfc3339(effectiveGrantSince, "grant since", effectiveGrantUntil, "grant until") >= 0
  ) {
    return [];
  }

  let occurredSince = effectiveGrantSince;
  let occurredUntil = effectiveGrantUntil;
  if (opts.day !== undefined) {
    const win = dayWindow(opts.day);
    occurredSince = maxInstant(occurredSince, win.since, "day start");
    occurredUntil = minInstant(occurredUntil, win.until, "day end");
  }
  if (timeBasis === "occurred_at") {
    occurredSince = maxInstant(occurredSince, opts.since, "occurred_at since");
    occurredUntil = minInstant(occurredUntil, opts.until, "occurred_at until");
  }
  if (
    occurredSince !== undefined &&
    occurredUntil !== undefined &&
    compareRfc3339(occurredSince, "since", occurredUntil, "until") >= 0
  ) {
    return [];
  }
  if (
    timeBasis !== "occurred_at" &&
    opts.since !== undefined &&
    opts.until !== undefined &&
    compareRfc3339(opts.since, `${timeBasis} since`, opts.until, `${timeBasis} until`) >= 0
  ) {
    return [];
  }

  const timeCol = `events.${timeBasis}`;
  const order: SortOrder = opts.order ?? "asc";
  const selected = selectedEventSql(ctx.selection);
  const clauses: string[] = [LIVE_PREDICATE, selected.sql];
  const bindings: (string | number)[] = [...selected.bindings];

  if (opts.has_attachments === true) {
    clauses.push("events.attachments <> '[]'");
  } else if (opts.has_attachments === false) {
    clauses.push("events.attachments = '[]'");
  }

  // Grant time windows ALWAYS constrain occurred_at regardless of caller time_basis.
  if (occurredSince !== undefined) {
    addInstantLowerBound(clauses, bindings, "events.occurred_at", occurredSince, "occurred_at since");
  }
  if (occurredUntil !== undefined) {
    addInstantUpperBound(clauses, bindings, "events.occurred_at", occurredUntil, "occurred_at until");
  }

  if (timeBasis !== "occurred_at") {
    if (opts.since !== undefined) {
      addInstantLowerBound(clauses, bindings, timeCol, opts.since, `${timeBasis} since`);
    }
    if (opts.until !== undefined) {
      addInstantUpperBound(clauses, bindings, timeCol, opts.until, `${timeBasis} until`);
    }
  }

  const timeSec = instantSecondSql(timeCol);
  const timeNano = instantNanoSql(timeCol);
  const timeOrder = `${timeSec}, ${timeNano}`;

  if (opts.cursor !== undefined) {
    const [curSec, curNano] = instantBoundPair(opts.cursor.timestamp, "cursor timestamp");
    if (opts.cursor.direction === "after") {
      clauses.push(`${timeSec} >= ?`, `(${timeOrder}, events.event_id) > (?, ?, ?)`);
      bindings.push(curSec, curSec, curNano, opts.cursor.event_id);
    } else {
      clauses.push(`${timeSec} <= ?`, `(${timeOrder}, events.event_id) < (?, ?, ?)`);
      bindings.push(curSec, curSec, curNano, opts.cursor.event_id);
    }
  }

  if (effectiveSubjects !== undefined) {
    clauses.push(`EXISTS (
      SELECT 1
        FROM json_each(CASE WHEN json_valid(events.subjects) THEN events.subjects ELSE '[]' END) AS subject
       WHERE json_extract(subject.value, '$.subject_id') IN (${placeholders(effectiveSubjects.length)})
    )`);
    bindings.push(...effectiveSubjects);
  }
  if (opts.connector_id !== undefined) {
    clauses.push("events.connector_id = ?");
    bindings.push(opts.connector_id);
  }
  if (effectiveKinds !== undefined) {
    clauses.push(`events.kind IN (${placeholders(effectiveKinds.length)})`);
    bindings.push(...effectiveKinds);
  }
  if (opts.thread_id !== undefined) {
    if (needsThreadScrubCheck(ctx) && !isSearchableUnchanged(opts.thread_id, undefined, ctx.servingSecrets)) {
      clauses.push("0");
    } else {
      const thread = threadMatchSql(opts.thread_id);
      clauses.push(thread.sql);
      bindings.push(...thread.bindings);
    }
  }

  const omitPolicy = opts.omitPolicy === true && ctx.principal.kind === "owner";
  const ceiling = omitPolicy ? null : requireCeiling(grant.ceiling);
  const sourceScope: SourceServingScope | undefined = omitPolicy
    ? undefined
    : {
        owner: ctx.principal.kind === "owner",
        purpose: ctx.sourcePurpose ?? "recall",
        deny_classes: denyClassesOf(grant),
      };

  if (ceiling !== null) {
    clauses.push(ceilingSql("events.sensitivity_hint"));
    bindings.push(ceiling);
  }
  if (sourceScope !== undefined) {
    const sourceSql = sourceServingSql(ctx.db, sourceScope, ceiling);
    if (sourceSql !== null) {
      clauses.push(sourceSql.sql);
      bindings.push(...sourceSql.bindings);
    }
  }
  if (opts.currentVersionsOnly) {
    const versionSince = timeBasis === "occurred_at" ? occurredSince : effectiveGrantSince;
    const versionUntil = timeBasis === "occurred_at" ? occurredUntil : effectiveGrantUntil;
    const version = currentVersionSql(ctx.db, {
      ceiling,
      ...(effectiveKinds === undefined ? {} : { types: effectiveKinds }),
      ...(effectiveSubjects === undefined ? {} : { subjects: effectiveSubjects }),
      ...(versionSince === undefined ? {} : { since: versionSince }),
      ...(versionUntil === undefined ? {} : { until: versionUntil }),
      ...(sourceScope === undefined ? {} : { source: sourceScope }),
    });
    clauses.push(version.sql);
    bindings.push(...version.bindings);
  }

  const dir = order === "desc" ? "DESC" : "ASC";
  bindings.push(opts.limit);

  const rows = ctx.db
    .query<LedgerQueryRow, (string | number)[]>(
      `SELECT events.event_id, events.connector_id, events.source_record_id, events.kind,
              events.occurred_at, events.observed_at, events.accepted_at, events.text,
              coalesce(events.sensitivity_hint, 'unlabeled') AS sensitivity,
              events.subjects, events.text_hash, events.attachments, events.metadata
         FROM events
        WHERE ${clauses.join(" AND ")}
        ORDER BY ${timeSec} ${dir}, ${timeNano} ${dir}, events.event_id ${dir}
        LIMIT ?`,
    )
    .all(...bindings);

  return rows.map(rowToQuotedSource);
}

/**
 * Searchable text representation of an event's attachments for lexical matching.
 * Non-owner principals (and owners when `servingSecrets` is non-empty) match
 * strictly over per-field scrubbed, bounded strings so hidden credentials or
 * serving secrets can never confirm a search match across slicing boundaries.
 */
export function searchableAttachmentText(
  source: QuotedSource,
  ctx: ServeContext,
): string {
  if (source.attachments === undefined || source.attachments.length === 0 || source.attachments === "[]") {
    return "";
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
  if (parsed.length === 0) return "";
  if (ctx.principal.kind === "owner" && (ctx.servingSecrets?.length ?? 0) === 0) {
    return formatAttachmentSearchText(parsed, false);
  }
  // Scrub each attachment summary independently at the exact serving bound
  // before slicing/joining, matching what `servedAttachmentsOf` releases.
  const lines: string[] = [];
  for (const att of parsed) {
    const media = searchableText(att.media_type, undefined, ctx.servingSecrets);
    const filename =
      att.filename !== undefined ? searchableText(att.filename, undefined, ctx.servingSecrets) : "";
    const summary =
      att.raw_summary !== undefined
        ? searchableText(
            boundScrubText(att.raw_summary, MAX_RAW_ATTACHMENT_SUMMARY_CHARS).text,
            ATTACHMENT_SUMMARY_CODE_POINTS,
            ctx.servingSecrets,
          )
        : "";
    lines.push(`[attachment ${att.modality} ${media}${filename.length > 0 ? ` ${filename}` : ""}]${summary.length > 0 ? ` ${summary}` : ""}`);
  }
  return lines.join("\n");
}

/** True when `source` satisfies requested attachment and thread filters. */
export function sourceMatchesMultimodalFilters(
  source: QuotedSource,
  filters: {
    has_attachments?: boolean;
    media_type?: string;
    modality?: AttachmentModality;
    thread_id?: string;
  },
  ctx: ServeContext,
): boolean {
  if (filters.thread_id !== undefined && !servedThreadMatches(source.metadata, filters.thread_id, ctx)) {
    return false;
  }
  const hasAny = source.attachments !== undefined && source.attachments.length > 0 && source.attachments !== "[]";
  if (filters.has_attachments === false) return !hasAny;
  if (filters.has_attachments === true && !hasAny) return false;
  if (filters.media_type === undefined && filters.modality === undefined) return true;
  if (!hasAny) return false;
  const parsed = parseEventAttachments({
    event_id: source.event_id,
    connector_id: source.connector_id,
    ...(source.source_record_id === undefined ? {} : { source_record_id: source.source_record_id }),
    occurred_at: source.occurred_at,
    text: source.text,
    attachments: source.attachments,
    metadata: source.metadata,
  });
  const checkMediaScrub = filters.media_type !== undefined && needsThreadScrubCheck(ctx);
  return parsed.some(
    (att) =>
      attachmentMatchesFilter(att, {
        ...(filters.media_type === undefined ? {} : { media_type: filters.media_type }),
        ...(filters.modality === undefined ? {} : { modality: filters.modality }),
      }) &&
      (!checkMediaScrub || isSearchableUnchanged(att.media_type, undefined, ctx.servingSecrets)),
  );
}

/**
 * Finds authorized current-version ledger events whose attachments (filename,
 * media_type, modality, caption/transcript summary) or text match `query` and
 * optional multimodal/thread filters.
 */
export function findAttachmentSearchMatches(
  ctx: ServeContext,
  grant: Grant,
  opts: {
    query: string;
    fullText: boolean;
    excerptChars: number;
    subjects?: readonly string[];
    types?: readonly string[];
    since?: string;
    until?: string;
    media_type?: string;
    modality?: AttachmentModality;
    thread_id?: string;
    limit: number;
    grantOf?: SourceGrantLookup;
  },
): {
  matches: { source: QuotedSource; sensitivity: Sensitivity }[];
  withheld: AuditDenial[];
} {
  const matches: { source: QuotedSource; sensitivity: Sensitivity }[] = [];
  const withheld: AuditDenial[] = [];
  const grantOf = opts.grantOf ?? createSourceGrantLookup(ctx.db);
  const matcher = servedTextMatcher(opts.query);
  const pageSize = Math.min(ATTACHMENT_SEARCH_SCAN_LIMIT, Math.max(opts.limit * 2, 20));
  let cursor: ScopedLedgerScanOptions["cursor"];

  try {
    for (let page = 0; page < MAX_SCAN_PAGES && matches.length < opts.limit; page += 1) {
      const batch = scanScopedLedgerEvents(ctx, grant, {
        has_attachments: true,
        currentVersionsOnly: true,
        order: "desc",
        ...(opts.subjects === undefined ? {} : { subjects: opts.subjects }),
        ...(opts.types === undefined ? {} : { kinds: opts.types }),
        ...(opts.since === undefined ? {} : { since: opts.since }),
        ...(opts.until === undefined ? {} : { until: opts.until }),
        ...(opts.thread_id === undefined ? {} : { thread_id: opts.thread_id }),
        ...(cursor === undefined ? {} : { cursor }),
        limit: pageSize,
      });
      if (batch.length === 0) break;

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
              has_attachments: true,
              ...(opts.media_type === undefined ? {} : { media_type: opts.media_type }),
              ...(opts.modality === undefined ? {} : { modality: opts.modality }),
              ...(opts.thread_id === undefined ? {} : { thread_id: opts.thread_id }),
            },
            ctx,
          )
        ) {
          continue;
        }
        const attText = searchableAttachmentText(source, ctx);
        const bodyText =
          ctx.principal.kind === "owner" && (ctx.servingSecrets?.length ?? 0) === 0
            ? opts.fullText
              ? source.text
              : source.text.slice(0, opts.excerptChars)
            : searchableText(source.text, opts.fullText ? undefined : opts.excerptChars, ctx.servingSecrets);
        if (!matcher.matches(attText, bodyText)) continue;
        matches.push({ source, sensitivity: decision.sensitivity });
        if (matches.length >= opts.limit) break;
      }

      const last = batch[batch.length - 1];
      if (last === undefined || batch.length < pageSize) break;
      cursor = { direction: "before", timestamp: last.occurred_at, event_id: last.event_id };
    }
  } finally {
    matcher.close();
  }

  return { matches, withheld };
}

/**
 * Filtered timeline collection used when `serveTimeline` receives multimodal
 * attachment filters, exact `thread_id`, or `full_text`.
 */
export function collectFilteredTimeline(
  ctx: ServeContext,
  opts: {
    day?: string;
    since?: string;
    until?: string;
    subject?: string;
    connector_id?: string;
    kind?: string;
    thread_id?: string;
    has_attachments?: boolean;
    media_type?: string;
    modality?: AttachmentModality;
    full_text?: boolean;
  },
  maxRows: number,
): { quoted: QuotedChunk[]; withheld: AuditDenial[]; seen: Set<string> } {
  const quoted: QuotedChunk[] = [];
  const withheld: AuditDenial[] = [];
  const seen = new Set<string>();
  if (maxRows === 0) return { quoted, withheld, seen };

  const grant = ctx.principal.grant;
  const subjects =
    opts.subject !== undefined
      ? [opts.subject]
      : grant.subjects === null
        ? undefined
        : [...grant.subjects];
  const kinds =
    opts.kind !== undefined
      ? [opts.kind]
      : grant.types === null
        ? undefined
        : [...grant.types];
  const requiresAttachments =
    opts.has_attachments === true || opts.media_type !== undefined || opts.modality !== undefined;
  const effectiveHasAttachments =
    opts.has_attachments === false ? false : requiresAttachments ? true : undefined;

  const grantOf = createSourceGrantLookup(ctx.db);
  const redactor = redactorOf(ctx);
  let cursor: ScopedLedgerScanOptions["cursor"];

  for (let page = 0; page < MAX_SCAN_PAGES && quoted.length < maxRows; page += 1) {
    const batch = scanScopedLedgerEvents(ctx, grant, {
      ...(opts.day === undefined ? {} : { day: opts.day }),
      ...(opts.since === undefined ? {} : { since: opts.since }),
      ...(opts.until === undefined ? {} : { until: opts.until }),
      ...(subjects === undefined ? {} : { subjects }),
      ...(kinds === undefined ? {} : { kinds }),
      ...(opts.connector_id === undefined ? {} : { connector_id: opts.connector_id }),
      ...(opts.thread_id === undefined ? {} : { thread_id: opts.thread_id }),
      ...(effectiveHasAttachments === undefined ? {} : { has_attachments: effectiveHasAttachments }),
      order: "asc",
      ...(cursor === undefined ? {} : { cursor }),
      limit: maxRows,
    });
    if (batch.length === 0) break;

    for (const source of batch) seen.add(source.event_id);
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
            ...(opts.media_type === undefined ? {} : { media_type: opts.media_type }),
            ...(opts.modality === undefined ? {} : { modality: opts.modality }),
            ...(opts.thread_id === undefined ? {} : { thread_id: opts.thread_id }),
          },
          ctx,
        )
      ) {
        continue;
      }
      if (opts.full_text) {
        quoted.push(quotedChunk(source, decision.sensitivity, ctx, 4096));
      } else {
        const bounded = boundScrubText(source.text, 4096);
        const hasAtt = source.attachments !== undefined && source.attachments.length > 0 && source.attachments !== "[]";
        const redactedFull = hasAtt ? redactor.text(bounded.text) : undefined;
        const preview = redactor.text(redactedFull ?? bounded.text, {
          offset: 0,
          span: PREVIEW_CODE_POINTS,
          inline: true,
        });
        const attachments = hasAtt ? servedAttachmentsOf(source, ctx, redactedFull) : undefined;
        const threadId = servedThreadIdOf(source, ctx);
        quoted.push({
          event_id: source.event_id,
          connector_id: redactor.text(source.connector_id),
          kind: redactor.text(source.kind),
          occurred_at: source.occurred_at,
          sensitivity: decision.sensitivity,
          subjects: source.subjects.map((subject) => redactor.text(subject)),
          text: preview,
          ...(bounded.truncated ? { truncated: true as const } : {}),
          tainted: true,
          ...(attachments !== undefined ? { attachments } : {}),
          ...(threadId !== undefined ? { thread_id: threadId } : {}),
        });
      }
      if (quoted.length >= maxRows) break;
    }

    const last = batch[batch.length - 1];
    if (last === undefined || batch.length < maxRows) break;
    cursor = { direction: "after", timestamp: last.occurred_at, event_id: last.event_id };
  }

  return { quoted, withheld, seen };
}

/**
 * Dedicated Multimodal Attachment Recall primitive.
 *
 * Locates and inspects voice notes, screenshots, images, PDFs, videos, and
 * documents directly across the ledger under full grant, sensitivity ceiling,
 * source-policy `allowed_fields`, current-version, and scrubbing enforcement.
 */
export function serveAttachments(
  ctx: ServeContext,
  args: AttachmentsArgs = {},
): Envelope<AttachmentsData> {
  return gate(ctx, "search", auditArguments(args), ({ ctx }): Served<AttachmentsData> => {
    const grant = ctx.principal.grant;
    const query = args.query === undefined ? undefined : parseText("query", args.query, MAX_QUERY_CHARS);
    const mediaType = args.media_type === undefined ? undefined : mediaTypeFilter("media_type", args.media_type);
    const modality = args.modality === undefined ? undefined : modalityFilter("modality", args.modality);
    const subjects = scopedSubjects(
      grant,
      args.subjects === undefined ? undefined : idList("subjects", args.subjects, MAX_SCOPE_IDS),
    );
    const connectorId =
      args.connector_id === undefined ? undefined : identifier("connector_id", args.connector_id);
    const kind = args.kind === undefined ? undefined : identifier("kind", args.kind);
    if (kind !== undefined) scopedTypes(grant, [kind]);
    const kinds =
      kind !== undefined ? [kind] : grant.types === null ? undefined : [...grant.types];
    const threadId = args.thread_id === undefined ? undefined : threadIdentifier("thread_id", args.thread_id);
    const window = scopedWindow(
      grant,
      args.since === undefined ? undefined : rfc3339("since", args.since),
      args.until === undefined ? undefined : rfc3339("until", args.until),
    );
    const order: SortOrder = args.order === undefined ? "desc" : enumOf("order", args.order, ORDERS);
    const maxItems = parseLimit("limit", args.limit, MAX_LIMIT, DEFAULT_LIMIT);

    const grantOf = createSourceGrantLookup(ctx.db);
    const redactor = redactorOf(ctx);
    const matcher = query === undefined ? undefined : servedTextMatcher(query);

    const items: AttachmentRecallItem[] = [];
    const backingQuotes: QuotedChunk[] = [];
    const seenEvents = new Set<string>();
    const withheld: AuditDenial[] = [];
    let hasMore = false;
    let cursor: ScopedLedgerScanOptions["cursor"];
    const scanPage = Math.min(MAX_LIMIT, Math.max(maxItems * 2, 25));

    try {
      for (let page = 0; page < MAX_SCAN_PAGES && !hasMore; page += 1) {
        const batch = scanScopedLedgerEvents(ctx, grant, {
          has_attachments: true,
          currentVersionsOnly: true,
          order,
          ...(subjects === undefined ? {} : { subjects }),
          ...(kinds === undefined ? {} : { kinds }),
          ...(connectorId === undefined ? {} : { connector_id: connectorId }),
          ...(threadId === undefined ? {} : { thread_id: threadId }),
          ...(window.since === undefined ? {} : { since: window.since }),
          ...(window.until === undefined ? {} : { until: window.until }),
          ...(cursor === undefined ? {} : { cursor }),
          limit: scanPage,
        });
        if (batch.length === 0) break;

        for (const source of batch) seenEvents.add(source.event_id);
        const decisions = authorizeEventsBatch(ctx, grant, batch, grantOf);

        for (const source of batch) {
          const decision = decisions.get(source.event_id);
          if (decision === undefined || !decision.allow) {
            if (decision !== undefined) withheld.push({ id: source.event_id, reason: decision.reason });
            continue;
          }
          if (threadId !== undefined && !servedThreadMatches(source.metadata, threadId, ctx)) continue;

          // Filter parsed attachments by media_type/modality and enforce maxItems
          // BEFORE invoking `redactor.text` so excluded attachments/events never
          // contribute to response redaction counts.
          const parsedAtts = parseEventAttachments({
            event_id: source.event_id,
            connector_id: source.connector_id,
            ...(source.source_record_id === undefined ? {} : { source_record_id: source.source_record_id }),
            occurred_at: source.occurred_at,
            text: source.text,
            attachments: source.attachments,
            metadata: source.metadata,
          });
          const checkMediaScrub = mediaType !== undefined && needsThreadScrubCheck(ctx);
          const matchingParsed = parsedAtts.filter(
            (att) =>
              attachmentMatchesFilter(att, {
                ...(mediaType === undefined ? {} : { media_type: mediaType }),
                ...(modality === undefined ? {} : { modality }),
              }) &&
              (!checkMediaScrub || isSearchableUnchanged(att.media_type, undefined, ctx.servingSecrets)),
          );
          if (matchingParsed.length === 0) continue;

          if (matcher !== undefined) {
            const attText = searchableAttachmentText(source, ctx);
            const bodyText =
              ctx.principal.kind === "owner" && (ctx.servingSecrets?.length ?? 0) === 0
                ? source.text.slice(0, 4096)
                : searchableText(source.text, 4096, ctx.servingSecrets);
            if (!matcher.matches(attText, bodyText)) continue;
          }

          const remaining = maxItems - items.length;
          if (remaining <= 0) {
            hasMore = true;
            break;
          }
          const toServe = matchingParsed.slice(0, remaining);
          if (matchingParsed.length > remaining) {
            hasMore = true;
          }

          const bounded = boundScrubText(source.text, 4096);
          const needsRedactedFull = toServe.some((att) => att.summary_from_event_text === true);
          const redactedFull = needsRedactedFull ? redactor.text(bounded.text) : undefined;
          const servedAtts = projectServedAttachments(source, toServe, ctx, redactedFull);
          const previewText = redactor.text(redactedFull ?? bounded.text, {
            offset: 0,
            span: PREVIEW_CODE_POINTS,
            inline: true,
          });
          const chunkThread = servedThreadIdOf(source, ctx);
          const redactedSubjects = source.subjects.map((subject) => redactor.text(subject));
          const redactedKind = redactor.text(source.kind);
          for (const att of servedAtts) {
            items.push({
              ...att,
              sensitivity: decision.sensitivity,
              subjects: redactedSubjects,
              kind: redactedKind,
              ...(chunkThread === undefined ? {} : { thread_id: chunkThread }),
              citation: `event:${source.event_id}`,
              tainted: true,
            });
          }
          backingQuotes.push({
            event_id: source.event_id,
            connector_id: redactor.text(source.connector_id),
            kind: redactedKind,
            occurred_at: source.occurred_at,
            sensitivity: decision.sensitivity,
            subjects: redactedSubjects,
            text: previewText,
            ...(bounded.truncated ? { truncated: true as const } : {}),
            tainted: true,
            attachments: servedAtts,
            ...(chunkThread === undefined ? {} : { thread_id: chunkThread }),
          });
          if (hasMore) break;
        }

        const last = batch[batch.length - 1];
        if (last === undefined || batch.length < scanPage) break;
        cursor = {
          direction: order === "desc" ? "before" : "after",
          timestamp: last.occurred_at,
          event_id: last.event_id,
        };
      }
    } finally {
      matcher?.close();
    }

    // Owner audit denial accounting for withheld attachment events in scope.
    if (ctx.principal.kind === "owner" && !ownerCannotHaveDeniedEvents(ctx, grant, grantOf)) {
      const auditCandidates = scanScopedLedgerEvents(ctx, grant, {
        has_attachments: true,
        currentVersionsOnly: true,
        order,
        omitPolicy: true,
        ...(subjects === undefined ? {} : { subjects }),
        ...(kinds === undefined ? {} : { kinds }),
        ...(connectorId === undefined ? {} : { connector_id: connectorId }),
        ...(threadId === undefined ? {} : { thread_id: threadId }),
        ...(window.since === undefined ? {} : { since: window.since }),
        ...(window.until === undefined ? {} : { until: window.until }),
        limit: scanPage,
      });
      const unseen = auditCandidates.filter((source) => !seenEvents.has(source.event_id));
      if (unseen.length > 0) {
        const decisions = authorizeEventsBatch(ctx, grant, unseen, grantOf);
        for (const source of unseen) {
          const decision = decisions.get(source.event_id);
          if (decision !== undefined && !decision.allow) {
            withheld.push({ id: source.event_id, reason: decision.reason });
          }
        }
      }
    }

    return {
      canon: [],
      quoted: backingQuotes,
      withheld,
      authorization: {
        pages: [],
        events: backingQuotes.map((chunk) => ({ id: chunk.event_id, sensitivity: chunk.sensitivity })),
      },
      data: {
        attachments: items,
        total_returned: items.length,
        has_more: hasMore,
        filters: {
          ...(query === undefined ? {} : { query }),
          ...(mediaType === undefined ? {} : { media_type: mediaType }),
          ...(modality === undefined ? {} : { modality }),
          ...(threadId === undefined ? {} : { thread_id: threadId }),
          ...(window.since === undefined ? {} : { since: window.since }),
          ...(window.until === undefined ? {} : { until: window.until }),
        },
      },
    };
  }, ENVELOPE_SCHEMA);
}

/** Optional boolean argument validator that preserves `undefined` vs `true` vs `false`. */
export function optionalFlag(field: string, value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  return flag(field, value);
}
