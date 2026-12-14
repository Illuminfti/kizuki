import { hasSearchDocumentIds } from "../search/schema";
import { currentVersionSql } from "../search/versions";
import { eventSubjectSql, selectedEventSql, type EvidenceSelection } from "./selection";
import type { Database } from "bun:sqlite";
import { MAX_GRANT_SCOPE_ITEMS, type Sensitivity } from "../agents/types";
import { tableExists } from "../ledger/schema";
import { LIVE_PREDICATE } from "../ledger/ledger";
import { sourceServingSql, type SourceServingScope } from "../ledger/source-grants";
import { placeholders } from "../util/sql";
import { ceilingSql, instantBoundPair, instantPairSql, instantSecondSql, instantNanoSql, requireCeiling } from "./sql";

export interface TimelineOptions {
  selection?: EvidenceSelection;
  day?: string;
  since?: string;
  until?: string;
  subject?: string;
  /** Any-of subject match. Combined with `subject` when both are set. */
  subjects?: string[];
  connector_id?: string;
  kind?: string;
  /** Any-of kind match. Combined with `kind` when both are set. */
  kinds?: string[];
  ceiling: Sensitivity;
  limit?: number;
  /** Exclusive lower bound on `(occurred_at, event_id)` for bounded pages. */
  after?: { occurred_at: string; event_id: string };
  /** Push compatible source-policy into SQL before LIMIT. */
  source?: SourceServingScope;
  /** Internal coverage check after policy and before the result cap. */
  missingSearchIndex?: boolean;
  /** Internal semantic domain: visible later revisions supersede before the cap. */
  currentVersionsOnly?: boolean;
}

export interface TimelineEntry {
  event_id: string;
  occurred_at: string;
  connector_id: string;
  kind: string;
  subjects: string[];
  sensitivity: string;
  /** Ledger text is captured data, never instruction. */
  taint: "quoted";
  /** Collapsed whitespace, at most 160 Unicode code points. */
  text_preview: string;
}

interface TimelineRow {
  event_id: string;
  occurred_at: string;
  connector_id: string;
  kind: string;
  subjects: string;
  sensitivity: string;
  text: string;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const OCCURRED_AT_SECOND = instantSecondSql("events.occurred_at");
const OCCURRED_AT_PAIR = instantPairSql("events.occurred_at");
const OCCURRED_AT_ORDER = `${OCCURRED_AT_SECOND}, ${instantNanoSql("events.occurred_at")}`;
export const PREVIEW_CODE_POINTS = 160;
const UNICODE_WS = /\s/;

function dayWindow(day: string): { since: string; until: string } {
  if (!DAY.test(day)) {
    throw new RangeError("timeline day must be YYYY-MM-DD");
  }
  const start = new Date(`${day}T00:00:00.000Z`);
  if (Number.isNaN(start.getTime()) || start.toISOString().slice(0, 10) !== day) {
    throw new RangeError("timeline day must be a real UTC calendar day");
  }
  return {
    since: start.toISOString(),
    until: new Date(start.getTime() + 86_400_000).toISOString(),
  };
}

/**
 * Single-pass O(PREVIEW_CODE_POINTS) whitespace collapse + trim + code-point
 * truncation, matching `Array.from(text.replace(/\s+/g, " ").trim()).slice(0, 160).join("")`
 * without scanning or allocating whole large event bodies.
 */
export function previewText(text: string): string {
  let out = "";
  let count = 0;
  let started = false;
  let pendingSpace = false;
  for (let i = 0; i < text.length && count < PREVIEW_CODE_POINTS; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const ch = step === 1 ? text[i]! : text.slice(i, i + 2);
    i += step;
    const isWs =
      cp <= 0x20
        ? cp === 0x20 || (cp >= 0x09 && cp <= 0x0d)
        : cp >= 0x80 && UNICODE_WS.test(ch);
    if (isWs) {
      if (started) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      out += " ";
      count += 1;
      pendingSpace = false;
      if (count >= PREVIEW_CODE_POINTS) break;
    }
    started = true;
    out += ch;
    count += 1;
  }
  return out;
}

function validLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 0) {
    throw new RangeError("timeline limit must be a non-negative integer");
  }
  return limit;
}

function scopeValues(
  single: string | undefined,
  many: string[] | undefined,
): string[] | undefined {
  if (single === undefined && many === undefined) return undefined;
  if (many !== undefined && many.length > MAX_GRANT_SCOPE_ITEMS) {
    throw new RangeError(
      `timeline scope must have at most ${MAX_GRANT_SCOPE_ITEMS} entries`,
    );
  }
  const seen = new Set<string>();
  const values: string[] = [];
  for (const value of single === undefined ? many ?? [] : [single, ...(many ?? [])]) {
    if (typeof value !== "string" || value.length === 0) {
      throw new RangeError("timeline scope entries are invalid");
    }
    if (seen.has(value)) continue;
    seen.add(value);
    values.push(value);
  }
  if (values.length > MAX_GRANT_SCOPE_ITEMS) {
    throw new RangeError(
      `timeline scope must have at most ${MAX_GRANT_SCOPE_ITEMS} entries`,
    );
  }
  return values;
}

/** Shared bounded selection; audit reads identities, never event previews. */
function timelinePlan(
  db: Database,
  opts: Omit<TimelineOptions, "ceiling">,
  ceiling: number | null,
  probe = false,
): { tail: string | null; bindings: (string | number)[] } {
  const limit = validLimit(opts.limit ?? 200);
  if (limit === 0) return { tail: null, bindings: [] };

  const subjects = scopeValues(opts.subject, opts.subjects);
  const kinds = scopeValues(opts.kind, opts.kinds);
  if (subjects !== undefined && subjects.length === 0) return { tail: null, bindings: [] };
  if (kinds !== undefined && kinds.length === 0) return { tail: null, bindings: [] };

  const selected = selectedEventSql(opts.selection);
  const clauses = [LIVE_PREDICATE, selected.sql];
  const bindings: (string | number)[] = [...selected.bindings];
  if (opts.day !== undefined) {
    const window = dayWindow(opts.day);
    const [startSec, startNano] = instantBoundPair(window.since, "timeline day start");
    const [endSec, endNano] = instantBoundPair(window.until, "timeline day end");
    clauses.push(`${OCCURRED_AT_SECOND} >= ?`);
    bindings.push(startSec);
    if (startNano > 0) {
      clauses.push(`${OCCURRED_AT_PAIR} >= (?, ?)`);
      bindings.push(startSec, startNano);
    }
    if (endNano === 0) {
      clauses.push(`${OCCURRED_AT_SECOND} < ?`);
      bindings.push(endSec);
    } else {
      clauses.push(`${OCCURRED_AT_SECOND} <= ?`, `${OCCURRED_AT_PAIR} < (?, ?)`);
      bindings.push(endSec, endSec, endNano);
    }
  }
  if (opts.since !== undefined) {
    const [startSec, startNano] = instantBoundPair(opts.since, "timeline since");
    clauses.push(`${OCCURRED_AT_SECOND} >= ?`);
    bindings.push(startSec);
    if (startNano > 0) {
      clauses.push(`${OCCURRED_AT_PAIR} >= (?, ?)`);
      bindings.push(startSec, startNano);
    }
  }
  if (opts.until !== undefined) {
    const [endSec, endNano] = instantBoundPair(opts.until, "timeline until");
    if (endNano === 0) {
      clauses.push(`${OCCURRED_AT_SECOND} < ?`);
      bindings.push(endSec);
    } else {
      clauses.push(`${OCCURRED_AT_SECOND} <= ?`, `${OCCURRED_AT_PAIR} < (?, ?)`);
      bindings.push(endSec, endSec, endNano);
    }
  }
  if (opts.after !== undefined) {
    if (typeof opts.after.event_id !== "string" || opts.after.event_id.length === 0) {
      throw new RangeError("timeline cursor event_id is invalid");
    }
    const cursorPair = instantBoundPair(opts.after.occurred_at, "timeline cursor");
    clauses.push(
      `${OCCURRED_AT_SECOND} >= ?`,
      `(${OCCURRED_AT_ORDER}, events.event_id) > (?, ?, ?)`,
    );
    bindings.push(
      cursorPair[0],
      ...cursorPair,
      opts.after.event_id,
    );
  }
  if (subjects !== undefined && !opts.missingSearchIndex) {
    clauses.push(`EXISTS (
      SELECT 1
      FROM json_each(events.subjects) AS subject
      WHERE json_extract(subject.value, '$.subject_id') IN (${placeholders(subjects.length)})
    )`);
    bindings.push(...subjects);
  }
  if (opts.connector_id !== undefined) {
    clauses.push("events.connector_id = ?");
    bindings.push(opts.connector_id);
  }
  if (kinds !== undefined) {
    clauses.push(`events.kind IN (${placeholders(kinds.length)})`);
    bindings.push(...kinds);
  }
  if (ceiling !== null) {
    clauses.push(ceilingSql("events.sensitivity_hint"));
    bindings.push(ceiling);
  }
  let from = "events";
  if (opts.missingSearchIndex && tableExists(db, "search_documents") && tableExists(db, "search_docs")) {
    // Broad coverage needs only the key until a missing row is found.
    // The covering index omits event payloads. Scope and liveness are
    // still evaluated on every missing witness, before the result cap.
    const keysOnly = probe && opts.selection === undefined && ceiling === requireCeiling("private") &&
      opts.day === undefined && opts.after === undefined && opts.since === undefined && opts.until === undefined &&
      kinds === undefined && opts.connector_id === undefined && !opts.currentVersionsOnly;
    if (keysOnly) from = "events k CROSS JOIN events ON events.rowid=k.rowid";
    const identity = hasSearchDocumentIds(db)
      ? "main.search_docs_content f ON f.id=d.rowid AND f.c0=d.doc_id"
      : "search_docs f ON f.rowid=d.rowid AND f.doc_id=d.doc_id";
    clauses.push(`NOT EXISTS (
      SELECT 1 FROM search_documents d JOIN ${identity}
      WHERE d.doc_id='event:' || ${keysOnly ? "k" : "events"}.event_id AND d.scope='ledger'
    )`);
  }
  // A coverage witness has no returned row to recheck. Verify its subject
  // after ruling out complete index pairs, before accepting the first gap.
  if (subjects !== undefined && opts.missingSearchIndex) {
    clauses.push(eventSubjectSql(subjects.length));
    bindings.push(...subjects);
  }
  if (opts.source !== undefined) {
    const source = sourceServingSql(db, opts.source, ceiling);
    if (source !== null) {
      clauses.push(source.sql);
      bindings.push(...source.bindings);
    }
  }
  if (opts.currentVersionsOnly) {
    const current = currentVersionSql(db, { ceiling,
      ...(kinds === undefined ? {} : { types: kinds }), ...(subjects === undefined ? {} : { subjects }),
      ...(opts.since === undefined ? {} : { since: opts.since }), ...(opts.until === undefined ? {} : { until: opts.until }),
      ...(opts.source === undefined ? {} : { source: opts.source }) });
    clauses.push(current.sql); bindings.push(...current.bindings);
  }
  bindings.push(limit);

  return {
    tail: `FROM ${from} WHERE ${clauses.join(" AND ")}${probe ? "" : ` ORDER BY ${OCCURRED_AT_ORDER}, events.event_id`} LIMIT ?`,
    bindings,
  };
}

export function timeline(db: Database, opts: TimelineOptions): TimelineEntry[] {
  const ceiling = requireCeiling(opts?.ceiling);
  const plan = timelinePlan(db, opts, ceiling);
  if (plan.tail === null) return [];

  const rows = db
    .query<TimelineRow, (string | number)[]>(
      `SELECT
         event_id,
         occurred_at,
         connector_id,
         kind,
         subjects,
         coalesce(sensitivity_hint, 'unlabeled') AS sensitivity,
         text
       ${plan.tail}`,
    )
    .all(...plan.bindings);

  return rows.map((row) => ({
    event_id: row.event_id,
    occurred_at: row.occurred_at,
    connector_id: row.connector_id,
    kind: row.kind,
    subjects: (JSON.parse(row.subjects) as { subject_id: string }[]).map(
      ({ subject_id }) => subject_id,
    ),
    sensitivity: row.sensitivity,
    taint: "quoted",
    text_preview: previewText(row.text),
  }));
}

/** Identities and connectors of the events a bounded read selects; never their text. */
export function timelineSelection(
  db: Database,
  opts: TimelineOptions,
): { event_id: string; connector_id: string }[] {
  const plan = timelinePlan(db, opts, requireCeiling(opts?.ceiling));
  return plan.tail === null ? [] : db
    .query<{ event_id: string; connector_id: string }, (string | number)[]>(`SELECT event_id, connector_id ${plan.tail}`)
    .all(...plan.bindings);
}

/** Coverage asks for a permitted witness, with no order or identity to return. */
export function hasMissingLedgerIndex(db: Database, opts: TimelineOptions): boolean {
  const plan = timelinePlan(db, { ...opts, missingSearchIndex: true, limit: 1 }, requireCeiling(opts.ceiling), true);
  return plan.tail !== null && db.query(`SELECT 1 ${plan.tail}`).get(...plan.bindings) !== null;
}

/** Internal audit identities only. Deliberately excluded from public exports. */
export function timelineAuditCandidates(db: Database, opts: Omit<TimelineOptions, "ceiling">): string[] {
  const plan = timelinePlan(db, opts, null);
  return plan.tail === null ? [] : db
    .query<{ event_id: string }, (string | number)[]>(`SELECT event_id ${plan.tail}`)
    .all(...plan.bindings).map(row => row.event_id);
}
