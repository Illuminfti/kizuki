import type { Database } from "bun:sqlite";
import type { CaptureEvent } from "../contracts/event";
import type { RetrievalAuthority } from "../contracts/retrieval";
import { readDerivedMeta, stampDerived } from "../derived-meta";
import type { DerivedStamp } from "../derived-meta";
import { assertDerivedDiscoveryReady, markDerivedHeld, readDerivedHolds } from "../derived-holds";
import { latestLedgerCursor, LIVE_PREDICATE } from "../ledger/ledger";
import { tableExists } from "../ledger/schema";
import { retrievalDocId } from "../retrieval/ids";
import { ulid } from "../util/ulid";
import {
  canonPagesHash,
  isLiveCanonPage,
  listCanonPagesReport,
  stringArray,
} from "../vault/pages";
import type { CanonPage, SkippedPage } from "../vault/pages";
import { isDeterministicBrief, projectablePageEvidence, type WalkEvidence } from "../vault/provenance";
import { hasSearchDocumentIds, initSearch } from "./schema";

export type DocScope = "canon" | "ledger";

export interface SearchDocument {
  docId: string;
  scope: DocScope;
  title: string;
  body: string;
  path: string;
  pageType: string;
  sensitivity: string;
  taint: "clean" | "quoted";
  authority: RetrievalAuthority;
  occurredAt: string;
  connectorId: string;
  subjects: string[];
  provenance: string[];
}

export interface SearchRebuildInput {
  generation: string;
  pages: readonly CanonPage[];
  skipped: readonly SkippedPage[];
  rebuilt_at: string;
  canon_hash: string | null;
}

export interface SearchRebuildResult {
  pages: number;
  events: number;
  skipped: SkippedPage[];
  rebuilt_at: string;
  generation: string;
  status: "ok" | "degraded";
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function pageSensitivity(value: unknown): string {
  return value === "public" || value === "personal" || value === "private"
    ? value
    : "unlabeled";
}

function pageTaint(value: unknown): "clean" | "quoted" {
  return value === "quoted" ? "quoted" : "clean";
}

function namespaced(scope: DocScope, rawId: string): string {
  return retrievalDocId(scope === "canon" ? "page" : "event", rawId);
}

export function pageDocument(page: CanonPage, authority: RetrievalAuthority): SearchDocument {
  return {
    docId: retrievalDocId("page", page.id),
    scope: "canon",
    title: text(page.data["title"]),
    body: page.body,
    path: page.relPath,
    pageType: text(page.data["type"]),
    sensitivity: pageSensitivity(page.data["sensitivity"]),
    taint: pageTaint(page.data["taint"]),
    authority,
    occurredAt: "",
    connectorId: "",
    subjects: stringArray(page.data["subjects"]),
    provenance: stringArray(page.data["sources"]),
  };
}

export function eventDocument(event: CaptureEvent): SearchDocument {
  const eventId = retrievalDocId("event", event.event_id);
  return {
    docId: eventId,
    scope: "ledger",
    title: `${event.connector_id} ${event.kind}`,
    body: event.text,
    path: "",
    pageType: event.kind,
    sensitivity: event.sensitivity_hint ?? "unlabeled",
    taint: "quoted",
    authority: "connector_evidence",
    occurredAt: event.occurred_at,
    connectorId: event.connector_id,
    subjects: event.subjects.map(({ subject_id }) => subject_id),
    provenance: [eventId],
  };
}

const DOCUMENT_COLUMNS = `doc_id, scope, title, body, path, page_type, sensitivity,
       taint, authority, occurred_at, connector_id, subjects, provenance`;

const INSERT_DOCUMENT_SQL = `INSERT OR REPLACE INTO search_documents (
  ${DOCUMENT_COLUMNS}
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const INSERT_DOCUMENT_RETURNING_SQL = `${INSERT_DOCUMENT_SQL} RETURNING rowid`;

const INSERT_FTS_SQL = `INSERT INTO search_docs (
  rowid, ${DOCUMENT_COLUMNS}
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

type DocumentBindings = [
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
];

function documentBindings(doc: SearchDocument): DocumentBindings {
  return [
    doc.docId,
    doc.scope,
    doc.title,
    doc.body,
    doc.path,
    doc.pageType,
    doc.sensitivity,
    doc.taint,
    doc.authority,
    doc.occurredAt,
    doc.connectorId,
    JSON.stringify(doc.subjects),
    JSON.stringify(doc.provenance),
  ];
}

function insertDocument(db: Database, doc: SearchDocument): void {
  db.query<never, DocumentBindings>(INSERT_DOCUMENT_SQL).run(...documentBindings(doc));
}

/**
 * FTS5 cannot index `doc_id`, so deleting by it scans the whole index and an
 * incremental catch-up costs O(corpus) per record. Every companion row is
 * therefore addressed by its authoritative `search_documents` rowid, which the
 * primary key resolves in log time. The full projection copies rowids too, so
 * the two tables stay addressable by the same key.
 */
function documentRowId(db: Database, docId: string): number | null {
  return (
    db
      .query<{ rowid: number }, [string]>(
        "SELECT rowid FROM search_documents WHERE doc_id = ?",
      )
      .get(docId)?.rowid ?? null
  );
}

function deleteFtsRow(db: Database, rowid: number | null): void {
  if (rowid === null) return;
  db.query<never, [number]>("DELETE FROM search_docs WHERE rowid = ?").run(rowid);
}

/** Insert a document whose prior row (if any) has already been withdrawn. */
function insertFreshDoc(db: Database, doc: SearchDocument): void {
  const bindings = documentBindings(doc);
  const rowid = db
    .query<{ rowid: number }, DocumentBindings>(INSERT_DOCUMENT_RETURNING_SQL)
    .get(...bindings)?.rowid;
  if (rowid !== undefined) {
    db.query<never, [number, ...DocumentBindings]>(INSERT_FTS_SQL).run(rowid, ...bindings);
  }
}

function insertDoc(db: Database, doc: SearchDocument): void {
  // INSERT OR REPLACE gives the row a new rowid, so withdraw the old companion
  // before the authoritative row moves.
  deleteFtsRow(db, documentRowId(db, doc.docId));
  insertFreshDoc(db, doc);
}

export function deleteDoc(db: Database, scope: DocScope, docId: string): void {
  const id = namespaced(scope, docId);
  const rowid = documentRowId(db, id);
  if (rowid === null) return;
  deleteFtsRow(db, rowid);
  db.query<never, [string]>("DELETE FROM search_documents WHERE doc_id = ?").run(
    id,
  );
}

/** Withdraw every canon search row for a vault-relative path, including stale ids. */
export function removeCanonPath(db: Database, path: string, pageId?: string): void {
  initSearch(db);
  if (pageId !== undefined && pageId.length > 0) deleteDoc(db, "canon", pageId);
  db.query(
    `DELETE FROM search_docs WHERE rowid IN (
       SELECT rowid FROM search_documents WHERE scope='canon' AND path=?)`,
  ).run(path);
  db.query("DELETE FROM search_documents WHERE scope='canon' AND path=?").run(path);
}

export function replacePage(db: Database, page: CanonPage, assessed?: WalkEvidence): void {
  assertDerivedDiscoveryReady(db);
  deleteDoc(db, "canon", page.id);
  // A changed frontmatter identity must also withdraw the previous path row.
  removeCanonPath(db, page.relPath);
  const held = readDerivedHolds(db).paths;
  const evidence = projectablePageEvidence(db, [page], assessed).get(page.relPath);
  if (evidence === undefined || held.has(page.relPath)) {
    markDerivedHeld(db, "search", held.size + (isLiveCanonPage(page) && !isDeterministicBrief(page) && evidence === undefined ? 1 : 0));
    return;
  }
  insertFreshDoc(db, pageDocument(page, evidence.revision.authority));
}

function replaceEvent(db: Database, event: CaptureEvent): void {
  deleteDoc(db, "ledger", event.event_id);
  if (event.deleted) {
    // Resolve rowids through search_documents first so FTS5 deletes by rowid
    // in O(k) instead of scanning every row of search_docs by doc_id.
    db.query<never, [string, string]>(
      `DELETE FROM search_docs
       WHERE rowid IN (
         SELECT d.rowid FROM search_documents d
         WHERE d.scope = 'ledger' AND d.doc_id IN (
           SELECT 'event:' || event_id FROM events
           WHERE connector_id = ? AND source_record_id = ?
         )
       )`,
    ).run(event.connector_id, event.source_record_id);
    db.query<never, [string, string]>(
      `DELETE FROM search_documents
       WHERE scope = 'ledger' AND doc_id IN (
         SELECT 'event:' || event_id FROM events
         WHERE connector_id = ? AND source_record_id = ?
       )`,
    ).run(event.connector_id, event.source_record_id);
    return;
  }
  // Keep every live version in the shared projection. Search selects the
  // current version in the reader's scope, so hidden revisions cannot erase
  // answers visible at a lower ceiling.
  insertFreshDoc(db, eventDocument(event));
}

/** Update projection counts without certifying unrelated canon or ledger coverage. */
export function refreshSearchCounts(db: Database): void {
  const previous = readDerivedMeta(db, "search");
  if (previous === null) return;
  const count = db.query<{ n: number }, []>("SELECT count(*) AS n FROM search_documents").get()!.n;
  stampDerived(db, {
    ...previous, rebuilt_at: new Date().toISOString(), doc_count: count,
    source_count: count + previous.skipped_count, canon_hash: null,
  });
}

export function indexPage(db: Database, page: CanonPage): void {
  initSearch(db);
  db.transaction(() => replacePage(db, page)).immediate();
}

/**
 * Index one prepared document. The caller vouches for its stamps; canon pages
 * and ledger events go through `indexPage` and `indexEvents`, which derive them.
 */
export function indexDocument(db: Database, doc: SearchDocument): void {
  initSearch(db);
  db.transaction(() => insertDoc(db, doc)).immediate();
}

export function indexEvent(db: Database, event: CaptureEvent): void {
  indexEvents(db, [event]);
}

/** Durable live coverage, shared by incremental indexing and idle reconciliation. */
export function searchLedgerWatermark(db: Database): string | null {
  // Durable live coverage closes old gaps and repairs stale upgrade stamps.
  // Tombstoned records no longer belong to the served corpus. When no
  // tombstones exist in the ledger, avoid the per-row correlated tombstone check.
  const hasTombstones =
    db.query<{ found: number }, []>("SELECT 1 AS found FROM events WHERE deleted = 1 LIMIT 1").get() !== null;
  const livePredicate = hasTombstones ? LIVE_PREDICATE : "events.deleted = 0";
  const gap = db.query<{ accepted_at: string; event_id: string }, []>(`
    SELECT accepted_at, event_id FROM events
    WHERE NOT EXISTS (
      SELECT 1 FROM search_documents d JOIN search_docs f ON f.rowid=d.rowid AND f.doc_id=d.doc_id
      WHERE d.doc_id='event:' || events.event_id AND d.scope='ledger'
    ) AND ${livePredicate}
    ORDER BY accepted_at, event_id LIMIT 1
  `).get();
  const cursor = gap === null ? latestLedgerCursor(db) : db.query<{ accepted_at: string; event_id: string }, [string, string]>(`
    SELECT accepted_at, event_id FROM events WHERE (accepted_at, event_id) < (?, ?)
    ORDER BY accepted_at DESC, event_id DESC LIMIT 1
  `).get(gap.accepted_at, gap.event_id);
  return cursor === null ? null : `${cursor.accepted_at}\t${cursor.event_id}`;
}

/** Index one bounded batch and its health stamp in the same transaction. */
export function indexEvents(db: Database, events: readonly CaptureEvent[]): void {
  if (events.length === 0) return;
  initSearch(db);
  db.transaction(() => {
    for (const event of events) replaceEvent(db, event);
    const previous = readDerivedMeta(db, "search");
    const watermark = searchLedgerWatermark(db);
    const count = db.query<{ n: number }, []>("SELECT count(*) AS n FROM search_documents").get()!.n;
    stampDerived(db, {
      layer: "search", generation: previous?.generation ?? ulid(), rebuilt_at: new Date().toISOString(),
      doc_count: count, source_count: count + (previous?.skipped_count ?? 0),
      skipped_count: previous?.skipped_count ?? 0, status: previous?.status ?? "ok",
      ledger_watermark: watermark, canon_hash: previous?.canon_hash ?? null,
      port_id: "kizuki.retrieval.fts5", contract: "kizuki.retrieval/v1",
    });
  }).immediate();
}

export function removeDoc(db: Database, scope: DocScope, docId: string): void {
  initSearch(db);
  deleteDoc(db, scope, docId);
}

/** Withdraw every local search copy matching purged evidence. Caller owns the transaction. */
export function removeSearchForPurge(
  db: Database,
  eventIds: readonly string[],
  pageIds: readonly string[],
): string[] {
  const events = JSON.stringify(eventIds);
  const documents = JSON.stringify([
    ...eventIds.map((id) => retrievalDocId("event", id)),
    ...pageIds.map((id) => retrievalDocId("page", id)),
  ]);
  const removed = new Set<string>();
  // Inspect both copies so an interrupted prior projection cannot hide a row.
  for (const table of ["search_documents", "search_docs"] as const) {
    if (!tableExists(db, table)) continue;
    const rows = db.query<{ doc_id: string }, [string, string]>(
      `SELECT doc_id FROM ${table}
        WHERE doc_id IN (SELECT value FROM json_each(?))
           OR (scope='canon' AND path IN (SELECT page_path FROM canon_holds))
           OR EXISTS (
             SELECT 1 FROM json_each(${table}.provenance) AS p
             JOIN json_each(?) AS e
               ON p.value = e.value OR p.value = 'event:' || e.value
           )`,
    ).all(documents, events);
    for (const row of rows) removed.add(row.doc_id);
  }
  const hasDocs = tableExists(db, "search_documents");
  const hasFts = tableExists(db, "search_docs");
  if (hasFts) {
    const deleteByRowid = db.query<never, [number]>("DELETE FROM search_docs WHERE rowid = ?");
    const deleteByDocId = db.query<never, [string]>("DELETE FROM search_docs WHERE doc_id = ?");
    for (const id of removed) {
      const rowid = hasDocs ? documentRowId(db, id) : null;
      if (rowid !== null) deleteByRowid.run(rowid);
      else deleteByDocId.run(id);
    }
  }
  if (hasDocs) {
    const remove = db.query<never, [string]>("DELETE FROM search_documents WHERE doc_id = ?");
    for (const id of removed) remove.run(id);
  }
  return [...removed];
}

function stampSearch(
  db: Database,
  input: SearchRebuildInput,
  pageCount: number,
  eventCount: number,
  withheld: number,
): DerivedStamp {
  const watermark = latestLedgerCursor(db);
  return {
    layer: "search",
    generation: input.generation,
    rebuilt_at: input.rebuilt_at,
    doc_count: pageCount + eventCount,
    source_count: input.pages.filter(page => !isDeterministicBrief(page)).length + eventCount,
    skipped_count: input.skipped.length + withheld,
    status: input.skipped.length + withheld > 0 ? "degraded" : "ok",
    ledger_watermark:
      watermark === null
        ? null
        : `${watermark.accepted_at}\t${watermark.event_id}`,
    canon_hash: withheld > 0 ? null : input.canon_hash,
    port_id: "kizuki.retrieval.fts5",
    contract: "kizuki.retrieval/v1",
    space: null,
  };
}

// A full repair has just regenerated every companion row. Compare every
// field without TEXT affinity (+), including NULLs and non-text FTS values.
// Unique rowids plus equal counts rule out both missing and extra rows.
const EXACT_FTS_CONTENT = `SELECT 1 WHERE
  (SELECT count(*) FROM main.search_docs_content) = (SELECT count(*) FROM search_documents)
  AND NOT EXISTS (
    SELECT 1 FROM search_docs f LEFT JOIN search_documents d ON d.rowid=f.rowid
    WHERE d.rowid IS NULL OR ${DOCUMENT_COLUMNS.split(/,\s*/).map(name => `+f.${name} IS NOT +d.${name}`).join(" OR ")}
  )`;

function projectSearchDocsInternal(
  db: Database,
  pages: readonly CanonPage[],
  assessed: WalkEvidence | undefined,
  clearExistingCanon: boolean,
): { withheld: number; pageCount: number } {
  assertDerivedDiscoveryReady(db);
  const held = readDerivedHolds(db).paths;
  const evidence = projectablePageEvidence(db, pages, assessed);
  const prior = clearExistingCanon
    ? db.query<{ count: number }, []>("SELECT count(*) AS count FROM search_documents WHERE scope='canon'").get()!.count
    : 0;
  if (clearExistingCanon) {
    db.exec("DELETE FROM search_documents WHERE scope='canon'");
  }
  const insert = db.query<never, DocumentBindings>(INSERT_DOCUMENT_SQL);
  let withheld = held.size;
  let pageCount = 0;
  for (const page of pages) {
    if (!isLiveCanonPage(page) || isDeterministicBrief(page) || held.has(page.relPath)) continue;
    const admitted = evidence.get(page.relPath);
    if (admitted === undefined) { withheld += 1; continue; }
    insert.run(...documentBindings(pageDocument(page, admitted.revision.authority)));
    pageCount += 1;
  }
  const fullFtsRepair = !clearExistingCanon && hasSearchDocumentIds(db);
  const reuseContent = fullFtsRepair && db.query(EXACT_FTS_CONTENT).get() !== null;
  if (fullFtsRepair) {
    // DELETE can only see stored rows. Reset postings and sizes first,
    // including any orphans left behind by missing or damaged content.
    db.exec("INSERT INTO search_docs(search_docs) VALUES ('rebuild')");
  }
  if (!reuseContent) {
    db.exec("DELETE FROM search_docs");
    db.exec(
      `INSERT INTO search_docs (rowid, ${DOCUMENT_COLUMNS})
       SELECT rowid, ${DOCUMENT_COLUMNS} FROM search_documents`,
    );
  }
  // A schema-only recovery has no canon snapshot. Preserve ledger search and
  // require a canon rebuild instead of trusting the old companion payload.
  if (clearExistingCanon && pages.length === 0) withheld = Math.max(withheld, prior);
  markDerivedHeld(db, "search", withheld);
  return { withheld, pageCount };
}

/** Canon companion rows need a current page snapshot before FTS restoration. */
export function projectSearchDocs(db: Database, pages: readonly CanonPage[] = [], assessed?: WalkEvidence): number {
  return projectSearchDocsInternal(db, pages, assessed, true).withheld;
}

/** Rebuild the search layer. Caller owns the transaction. */
export function rebuildSearchLayer(
  db: Database,
  input: SearchRebuildInput,
): SearchRebuildResult {
  assertDerivedDiscoveryReady(db);
  db.exec("DELETE FROM search_documents");
  const hasTombstones =
    db.query<{ found: number }, []>("SELECT 1 AS found FROM events WHERE deleted = 1 LIMIT 1").get() !== null;
  const livePredicate = hasTombstones ? LIVE_PREDICATE : "events.deleted = 0";
  const eventCount = db
    .query<never, []>(
      `INSERT INTO search_documents (${DOCUMENT_COLUMNS})
       SELECT
         CASE WHEN events.event_id LIKE 'event:%' THEN events.event_id ELSE 'event:' || events.event_id END,
         'ledger',
         events.connector_id || ' ' || events.kind,
         events.text,
         '',
         events.kind,
         coalesce(events.sensitivity_hint, 'unlabeled'),
         'quoted',
         'connector_evidence',
         events.occurred_at,
         events.connector_id,
         CASE
           WHEN events.subjects = '[]' THEN '[]'
           ELSE coalesce((SELECT json_group_array(json_extract(value, '$.subject_id')) FROM json_each(events.subjects)), '[]')
         END,
         json_array(CASE WHEN events.event_id LIKE 'event:%' THEN events.event_id ELSE 'event:' || events.event_id END)
       FROM events
       WHERE ${livePredicate}`,
    )
    .run().changes;
  const { withheld, pageCount } = projectSearchDocsInternal(db, input.pages, undefined, false);
  stampDerived(db, stampSearch(db, input, pageCount, eventCount, withheld));
  return {
    pages: pageCount,
    events: eventCount,
    skipped: [...input.skipped],
    rebuilt_at: input.rebuilt_at,
    generation: input.generation,
    status: input.skipped.length + withheld > 0 ? "degraded" : "ok",
  };
}

export function rebuildSearch(
  db: Database,
  vaultPathOrInput: string | SearchRebuildInput,
): SearchRebuildResult {
  initSearch(db);
  const input: SearchRebuildInput =
    typeof vaultPathOrInput === "string"
      ? snapshotSearchInput(listCanonPagesReport(vaultPathOrInput))
      : vaultPathOrInput;
  return db.transaction(() => rebuildSearchLayer(db, input)).immediate();
}

function snapshotSearchInput(report: {
  pages: CanonPage[];
  skipped: SkippedPage[];
}): SearchRebuildInput {
  const live = report.pages.filter(isLiveCanonPage);
  return {
    generation: ulid(),
    pages: live,
    skipped: report.skipped,
    rebuilt_at: new Date().toISOString(),
    canon_hash: canonPagesHash(live),
  };
}
