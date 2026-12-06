import type { Database } from "bun:sqlite";
import { SENSITIVITY_ORDER } from "../agents/types";
import type { Sensitivity } from "../agents/types";
import { MAX_RETRIEVAL_LIMIT } from "../contracts/retrieval";
import type { RetrievalAuthority } from "../contracts/retrieval";
import { derivedStampChanges, readDerivedMeta, stampDerived } from "../derived-meta";
import type { DerivedStamp } from "../derived-meta";
import { assertDerivedDiscoveryReady, markDerivedHeld, readDerivedHolds } from "../derived-holds";
import { latestLedgerCursor } from "../ledger/ledger";
import { tableExists } from "../ledger/schema";
import { sourceServingSql, sourcePolicyEpoch, type SourceServingScope } from "../ledger/source-grants";
import { bareRetrievalId } from "../retrieval/ids";
import { ulid } from "../util/ulid";
import { compareText } from "../util/order";
import { placeholders } from "../util/sql";
import { canonPagesHash, isLiveCanonPage, listCanonPagesReport, stringArray } from "../vault/pages";
import type { CanonPage, SkippedPage } from "../vault/pages";
import { isDeterministicBrief, projectablePageEvidence, type WalkEvidence } from "../vault/provenance";
import { linkIndexFromTargets, linkKeys, resolveWikilink } from "./resolve";
import type { LinkIndex } from "./resolve";
import { initGraph } from "./schema";

export type GraphEdgeKind = "wikilink" | "subject" | "source";

export interface GraphEdge {
  src: string;
  dst: string;
  kind: GraphEdgeKind;
}

export interface GraphRebuildInput {
  generation: string;
  pages: readonly CanonPage[];
  skipped: readonly SkippedPage[];
  signatures?: ReadonlyMap<string, string>;
  rebuilt_at: string;
  canon_hash: string | null;
}

export interface GraphRebuildResult {
  pages: number;
  edges: number;
  skipped: SkippedPage[];
  rebuilt_at: string;
  generation: string;
  status: "ok" | "degraded";
}

export interface NeighborOptions {
  depth?: 1 | 2;
  kinds?: GraphEdgeKind[];
  limit?: number;
  ceiling?: Sensitivity;
  filter?: (edge: GraphEdge) => boolean;
}

export interface NeighborResult {
  id: string;
  edges: GraphEdge[];
  truncated: boolean;
}

export interface GraphServingScope {
  readablePageIds: readonly string[];
  excludedPageIds: readonly string[];
  source: SourceServingScope;
}

interface StoredEdge {
  src: string;
  dst: string;
  kind: GraphEdgeKind;
  sensitivity: string;
  dest_sensitivity: string | null;
  taint: "clean" | "quoted";
  authority: RetrievalAuthority;
  provenance: string;
}

interface PageRow {
  readonly id: string;
  readonly relPath: string;
  readonly title: string | null;
  readonly active: boolean;
  readonly admitted: boolean;
  readonly sensitivity: string;
  readonly taint: "clean" | "quoted";
  readonly authority: RetrievalAuthority | null;
  readonly provenance: string;
}

interface PageLinks {
  readonly wikilinks: readonly string[];
  readonly subjects: readonly string[];
}

interface GraphState {
  readonly rows: readonly PageRow[];
  readonly held: { readonly paths: Set<string>; readonly pageIds: Set<string> };
  readonly aliases: ReadonlySet<string>;
  readonly complete: boolean;
  readonly withheldCount: number;
  readonly index: LinkIndex;
  readonly projected: ReadonlyMap<string, PageRow>;
}

const FRONTIER_CHUNK = 500;
const NO_LINKS: PageLinks = { wikilinks: [], subjects: [] };
const REGISTRY_TABLES = [
  "graph_links",
  "graph_page_keys",
  "graph_page_sources",
  "graph_pages",
  "graph_files",
  "graph_registry",
] as const;

const normalizeSensitivity = (value: unknown): string =>
  value === "public" || value === "personal" || value === "private" ? value : "unlabeled";
const sourcesOf = (row: PageRow): string[] => stringArray(JSON.parse(row.provenance));
const edgeCount = (db: Database): number =>
  db.query<{ n: number }, []>("SELECT count(*) AS n FROM graph_edges").get()?.n ?? 0;
const ledgerWatermark = (db: Database): string | null => {
  const wm = latestLedgerCursor(db);
  return wm === null ? null : `${wm.accepted_at}\t${wm.event_id}`;
};
const edgeKey = (edge: GraphEdge): string => `${edge.src}\u0000${edge.dst}\u0000${edge.kind}`;

function withoutCodeSpans(body: string): string {
  const runs: { start: number; length: number; next: number }[] = [];
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] !== "`") continue;
    const start = i;
    while (body[i + 1] === "`") i += 1;
    runs.push({ start, length: i - start + 1, next: -1 });
  }
  if (runs.length === 0) return body;
  const nextByLength = new Map<number, number>();
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const run = runs[i]!;
    run.next = nextByLength.get(run.length) ?? -1;
    nextByLength.set(run.length, i);
  }
  const parts: string[] = [];
  let cursor = 0;
  for (let i = 0; i < runs.length;) {
    const run = runs[i]!;
    if (run.next < 0) { i += 1; continue; }
    const closing = runs[run.next]!;
    const end = closing.start + closing.length;
    parts.push(body.slice(cursor, run.start), body.slice(run.start, end).replace(/[^\n]/g, " "));
    cursor = end;
    i = run.next + 1;
  }
  parts.push(body.slice(cursor));
  return parts.join("");
}

export function wikilinks(body: string): string[] {
  const source = withoutCodeSpans(body);
  if (!source.includes("[[")) return [];
  const targets: string[] = [];
  const closes = new Int32Array(source.length + 2).fill(-1);
  const nested = new Uint8Array(source.length + 2);
  for (let i = source.length - 2; i >= 0; i -= 1) {
    if (source[i] === "]" && source[i + 1] === "]") {
      closes[i] = i;
    } else if (source[i] === "[" && source[i + 1] === "[") {
      const innerEnd = closes[i + 2]!;
      if (innerEnd >= 0) closes[i] = closes[innerEnd + 2]!;
      nested[i] = 1;
    } else {
      closes[i] = closes[i + 1]!;
      nested[i] = nested[i + 1]!;
    }
  }
  for (let i = 0; i < source.length - 1; i += 1) {
    if (source[i] !== "[" || source[i + 1] !== "[") continue;
    const contentStart = i + 2;
    const closing = closes[contentStart]!;
    if (closing < 0) continue;
    if (nested[contentStart] === 0) {
      const content = source.slice(contentStart, closing);
      const separator = content.indexOf("|");
      const target = (separator < 0 ? content : content.slice(0, separator)).trim();
      if (target.length > 0) targets.push(target);
    }
    i = closing + 1;
  }
  return targets;
}

function destSensitivity(
  kind: GraphEdgeKind,
  dst: string,
  projected: ReadonlyMap<string, PageRow>,
  eventHints: ReadonlyMap<string, string>,
): string | null {
  switch (kind) {
    case "wikilink": return projected.get(dst)?.sensitivity ?? null;
    case "subject": return null;
    case "source": return eventHints.get(bareRetrievalId(dst)) ?? "unlabeled";
    default: {
      const _exhaustive: never = kind;
      throw new Error(`unexpected graph edge kind: ${_exhaustive}`);
    }
  }
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size));
  return result;
}

function eventSensitivityHints(db: Database, eventIds: readonly string[]): Map<string, string> {
  const hints = new Map<string, string>();
  if (eventIds.length === 0 || !tableExists(db, "events")) return hints;
  for (const group of chunks(eventIds, FRONTIER_CHUNK)) {
    for (const row of db
      .query<{ event_id: string; sensitivity_hint: string | null }, string[]>(
        `SELECT event_id, sensitivity_hint FROM events WHERE event_id IN (${placeholders(group.length)})`,
      )
      .all(...group)) {
      hints.set(row.event_id, normalizeSensitivity(row.sensitivity_hint));
    }
  }
  return hints;
}

function assessPage(
  page: CanonPage,
  evidence: { readonly revision: { readonly authority: RetrievalAuthority } } | undefined,
): { row: PageRow; links: PageLinks } {
  const active = isLiveCanonPage(page) && !isDeterministicBrief(page);
  const title = page.data["title"];
  return {
    row: {
      id: page.id,
      relPath: page.relPath,
      title: typeof title === "string" ? title : null,
      active,
      admitted: evidence !== undefined,
      sensitivity: normalizeSensitivity(page.data["sensitivity"]),
      taint: page.data["taint"] === "quoted" ? "quoted" : "clean",
      authority: evidence?.revision.authority ?? null,
      provenance: JSON.stringify(stringArray(page.data["sources"])),
    },
    links: active
      ? { wikilinks: [...new Set(wikilinks(page.body))], subjects: [...new Set(stringArray(page.data["subjects"]))] }
      : NO_LINKS,
  };
}

function graphState(db: Database, rows: readonly PageRow[]): GraphState {
  const held = readDerivedHolds(db, rows);
  const missing = new Set(held.paths);
  const aliases = new Set<string>();
  let withheldCount = held.paths.size;
  for (const row of rows) {
    missing.delete(row.relPath);
    if (!held.paths.has(row.relPath) && (!row.active || row.admitted)) continue;
    if (!held.paths.has(row.relPath) && row.active) withheldCount += 1;
    held.paths.add(row.relPath);
    held.pageIds.add(row.id);
    for (const alias of linkKeys(row)) aliases.add(alias);
  }
  if (held.paths.size > 0 && tableExists(db, "page_index")) {
    for (const row of db
      .query<{ page_id: string }, [string]>("SELECT page_id FROM page_index WHERE rel_path IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify([...held.paths]))) {
      held.pageIds.add(row.page_id);
    }
  }
  return {
    rows,
    held,
    aliases,
    complete: missing.size === 0,
    withheldCount,
    index: linkIndexFromTargets(rows.filter((row) => row.active)),
    projected: new Map(rows.filter((row) => row.active && !held.paths.has(row.relPath)).map((row) => [row.id, row])),
  };
}

const isHeldEdge = (edge: StoredEdge, state: GraphState): boolean =>
  state.held.pageIds.has(edge.dst) || (edge.kind === "wikilink" && state.aliases.has(edge.dst.toLowerCase()));

function readRegistry(db: Database, where = "", bindings: string[] = []): PageRow[] {
  return db
    .query<{
      page_id: string; rel_path: string; title: string | null; active: number; admitted: number;
      sensitivity: string; taint: "clean" | "quoted"; authority: RetrievalAuthority | null; provenance: string;
    }, string[]>(
      `SELECT page_id, rel_path, title, active, admitted, sensitivity, taint, authority, provenance FROM graph_pages ${where}`,
    )
    .all(...bindings)
    .map((row) => ({
      id: row.page_id, relPath: row.rel_path, title: row.title, active: row.active === 1, admitted: row.admitted === 1,
      sensitivity: row.sensitivity, taint: row.taint, authority: row.authority, provenance: row.provenance,
    }));
}

function readLinks(db: Database, ids?: readonly string[]): Map<string, PageLinks> {
  const rows =
    ids === undefined
      ? db.query<{ src: string; kind: string; target: string }, []>("SELECT src, kind, target FROM graph_links").all()
      : db
          .query<{ src: string; kind: string; target: string }, [string]>(
            "SELECT src, kind, target FROM graph_links WHERE src IN (SELECT value FROM json_each(?))",
          )
          .all(JSON.stringify(ids));
  const links = new Map<string, { wikilinks: string[]; subjects: string[] }>();
  for (const { src, kind, target } of rows) {
    const entry = links.get(src) ?? { wikilinks: [], subjects: [] };
    (kind === "wikilink" ? entry.wikilinks : entry.subjects).push(target);
    links.set(src, entry);
  }
  return links;
}

function insertRow(db: Database, row: PageRow, links: PageLinks): void {
  db.query(
    `INSERT OR REPLACE INTO graph_pages
       (page_id, rel_path, title, active, admitted, sensitivity, taint, authority, provenance)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.id, row.relPath, row.title, row.active ? 1 : 0, row.admitted ? 1 : 0, row.sensitivity, row.taint, row.authority, row.provenance);
  const source = db.query("INSERT OR IGNORE INTO graph_page_sources (page_id, event_id) VALUES (?, ?)");
  for (const id of sourcesOf(row)) source.run(row.id, bareRetrievalId(id));
  const key = db.query("INSERT OR IGNORE INTO graph_page_keys (key, page_id) VALUES (?, ?)");
  for (const alias of linkKeys(row)) key.run(alias, row.id);
  const insert = db.query("INSERT OR IGNORE INTO graph_links (src, kind, target, key) VALUES (?, ?, ?, ?)");
  for (const target of links.wikilinks) insert.run(row.id, "wikilink", target, target.toLowerCase());
  for (const target of links.subjects) insert.run(row.id, "subject", target, target.toLowerCase());
}

function removeRow(db: Database, id: string, relPath: string): void {
  const match = "(SELECT page_id FROM graph_pages WHERE page_id = ? OR rel_path = ?)";
  for (const [table, col] of [
    ["graph_page_sources", "page_id"],
    ["graph_page_keys", "page_id"],
    ["graph_links", "src"],
  ] as const) {
    db.query(`DELETE FROM ${table} WHERE ${col} IN ${match}`).run(id, relPath);
  }
  db.query("DELETE FROM graph_pages WHERE page_id = ? OR rel_path = ?").run(id, relPath);
}

const registeredKeys = (db: Database, id: string, relPath: string): string[] =>
  readRegistry(db, "WHERE page_id = ? OR rel_path = ?", [id, relPath]).flatMap(linkKeys);

export function clearGraphRegistry(db: Database): void {
  for (const table of REGISTRY_TABLES) {
    if (tableExists(db, table)) db.exec(`DELETE FROM ${table}`);
  }
}

export function graphRegistryReady(db: Database): boolean {
  return tableExists(db, "graph_registry") && db.query("SELECT 1 FROM graph_registry").get() !== null;
}

export function graphRegistryCurrent(
  db: Database,
  signatures: ReadonlyMap<string, string>,
  page: { readonly id: string; readonly relPath?: string },
): boolean {
  if (!graphRegistryReady(db)) return false;
  const own = new Set(
    db.query<{ rel_path: string }, [string]>("SELECT rel_path FROM graph_pages WHERE page_id = ?")
      .all(page.id)
      .map((row) => row.rel_path),
  );
  if (page.relPath !== undefined) own.add(page.relPath);
  const known = new Map(
    db.query<{ rel_path: string; signature: string }, []>("SELECT rel_path, signature FROM graph_files")
      .all()
      .map((row) => [row.rel_path, row.signature]),
  );
  for (const [relPath, signature] of signatures) {
    if (!own.has(relPath) && known.get(relPath) !== signature) return false;
  }
  for (const relPath of known.keys()) {
    if (!own.has(relPath) && !signatures.has(relPath)) return false;
  }
  return true;
}

export function registeredPagePath(
  db: Database,
  signatures: ReadonlyMap<string, string> | undefined,
  pageId: string,
): string | null | undefined {
  if (!graphRegistryReady(db) || (signatures !== undefined && !graphRegistryCurrent(db, signatures, { id: pageId }))) {
    return undefined;
  }
  return db.query<{ rel_path: string }, [string]>("SELECT rel_path FROM graph_pages WHERE page_id = ?").get(pageId)?.rel_path ?? null;
}

const registrySkipped = (db: Database): number =>
  db.query<{ skipped: number }, []>("SELECT skipped FROM graph_registry").get()?.skipped ?? 0;

const eventRowid = (db: Database): number =>
  db.query<{ n: number }, []>("SELECT coalesce(max(rowid), 0) AS n FROM events").get()!.n;

export function graphEvidenceChanges(db: Database): string[] {
  const prior = db.query<{ event_rowid: number; source_epoch: number }, []>("SELECT event_rowid,source_epoch FROM graph_registry").get();
  if (prior === null) return [];
  const ids = new Set<string>();
  const epoch = sourcePolicyEpoch(db);
  if (epoch !== prior.source_epoch) {
    const changed = db
      .query<{ page_id: string }, [number]>(
        `SELECT DISTINCT p.page_id FROM graph_page_sources p
         LEFT JOIN source_event_bindings b ON b.event_id=p.event_id
         WHERE b.source_key IN (SELECT json_extract(receipt,'$.source_key') FROM source_grant_receipts WHERE sequence>?)
         ${prior.source_epoch === 0 ? "OR b.source_key IS NULL" : ""}`,
      )
      .all(prior.source_epoch);
    for (const row of changed) ids.add(row.page_id);
  }
  const current = eventRowid(db);
  if (current < prior.event_rowid || epoch < prior.source_epoch) return readRegistry(db).map((row) => row.id);
  if (current !== prior.event_rowid) {
    const changed = db
      .query<{ page_id: string }, [number]>(
        `WITH tombstones AS MATERIALIZED (
           SELECT connector_id,source_record_id,event_id,accepted_at FROM events WHERE rowid>? AND deleted=1
         ) SELECT DISTINCT p.page_id FROM tombstones tombstone JOIN events evidence
             ON evidence.connector_id=tombstone.connector_id AND evidence.source_record_id=tombstone.source_record_id
           JOIN graph_page_sources p ON p.event_id=evidence.event_id
           WHERE (SELECT source_key FROM source_event_bindings WHERE event_id=tombstone.event_id)
               IS (SELECT source_key FROM source_event_bindings WHERE event_id=evidence.event_id)
             AND (tombstone.accepted_at>evidence.accepted_at OR
               (tombstone.accepted_at=evidence.accepted_at AND tombstone.event_id>evidence.event_id))`,
      )
      .all(prior.event_rowid);
    for (const row of changed) ids.add(row.page_id);
  }
  return [...ids];
}

export function graphProjectionHolds(db: Database, pages: readonly CanonPage[], skipped: number, assessed: WalkEvidence): boolean {
  if (!graphRegistryReady(db) || registrySkipped(db) !== skipped || graphEvidenceChanges(db).length > 0) return false;
  const filed = (row: PageRow, links: PageLinks = NO_LINKS): string =>
    JSON.stringify([
      row.id, row.relPath, row.title, row.active, row.admitted, row.sensitivity, row.taint, row.authority, row.provenance,
      [...links.wikilinks].sort(), [...links.subjects].sort(),
    ]);
  const links = readLinks(db);
  const held = readRegistry(db).map((row) => filed(row, links.get(row.id))).sort();
  const evidence = projectablePageEvidence(db, pages, assessed);
  const walked = pages.map((page) => assessPage(page, evidence.get(page.relPath)));
  const expected = walked.map((page) => filed(page.row, page.links)).sort();
  if (held.length !== expected.length || held.some((entry, index) => entry !== expected[index])) return false;
  const state = graphState(db, walked.map((page) => page.row));
  if (!state.complete) return false;
  const hints = eventSensitivityHints(db, [...new Set(walked.flatMap((page) => sourcesOf(page.row)).map(bareRetrievalId))]);
  const stored = (edge: StoredEdge): string =>
    JSON.stringify([edge.src, edge.dst, edge.kind, edge.sensitivity, edge.dest_sensitivity, edge.taint, edge.authority, edge.provenance]);
  const projected = new Set<string>();
  const silent = new Set<string>();
  for (const { row, links: own } of walked) {
    if (!state.projected.has(row.id)) { silent.add(row.id); continue; }
    for (const edge of pageEdges(row, own, state, hints)) if (!isHeldEdge(edge, state)) projected.add(stored(edge));
  }
  let found = 0;
  for (const edge of db
    .query<StoredEdge, []>("SELECT src, dst, kind, sensitivity, dest_sensitivity, taint, authority, provenance FROM graph_edges")
    .all()) {
    if (projected.has(stored(edge))) { found += 1; continue; }
    if (skipped === 0 || state.projected.has(edge.src) || silent.has(edge.src) || silent.has(edge.dst) ||
      state.held.pageIds.has(edge.src) || isHeldEdge(edge, state)) {
      return false;
    }
  }
  return found === projected.size;
}

export function checkpointGraphEvidence(db: Database): void {
  db.query("UPDATE graph_registry SET event_rowid=?,source_epoch=?").run(eventRowid(db), sourcePolicyEpoch(db));
}

function syncRegistry(
  db: Database,
  pages: readonly CanonPage[],
  skipped: number,
  signatures: ReadonlyMap<string, string> = new Map(),
  assessed?: WalkEvidence,
): GraphState {
  const evidence = projectablePageEvidence(db, pages, assessed);
  clearGraphRegistry(db);
  const insertFile = db.query("INSERT INTO graph_files (rel_path, signature) VALUES (?, ?)");
  for (const [relPath, signature] of signatures) insertFile.run(relPath, signature);
  const rows = pages.map((page) => {
    const entry = assessPage(page, evidence.get(page.relPath));
    insertRow(db, entry.row, entry.links);
    return entry.row;
  });
  db.query("INSERT INTO graph_registry (singleton, skipped, event_rowid, source_epoch) VALUES (1, ?, ?, ?)")
    .run(skipped, eventRowid(db), sourcePolicyEpoch(db));
  return graphState(db, rows);
}

function pageEdges(row: PageRow, links: PageLinks, state: GraphState, eventHints: ReadonlyMap<string, string>): StoredEdge[] {
  const edges: StoredEdge[] = [];
  const seen = new Set<string>();
  const push = (dst: string, kind: GraphEdgeKind) => {
    const key = `${dst}\u0000${kind}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({
      src: row.id, dst, kind, sensitivity: row.sensitivity,
      dest_sensitivity: destSensitivity(kind, dst, state.projected, eventHints),
      taint: row.taint, authority: row.authority!, provenance: row.provenance,
    });
  };
  for (const target of links.wikilinks) push(resolveWikilink(state.index, target) ?? target, "wikilink");
  for (const subject of links.subjects) push(subject, "subject");
  for (const source of sourcesOf(row)) push(source, "source");
  return edges;
}

function projectPages(db: Database, state: GraphState, ids: readonly string[]): void {
  const rows = ids.flatMap((id) => state.projected.get(id) ?? []);
  const links = readLinks(db, ids);
  const eventHints = eventSensitivityHints(db, [...new Set(rows.flatMap(sourcesOf).map(bareRetrievalId))]);
  const insert = db.query<never, [string, string, GraphEdgeKind, string, string | null, string, string, string]>(
    `INSERT OR IGNORE INTO graph_edges
       (src, dst, kind, sensitivity, dest_sensitivity, taint, authority, provenance)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const row of rows) {
    for (const edge of pageEdges(row, links.get(row.id) ?? NO_LINKS, state, eventHints)) {
      if (!isHeldEdge(edge, state)) {
        insert.run(edge.src, edge.dst, edge.kind, edge.sensitivity, edge.dest_sensitivity, edge.taint, edge.authority, edge.provenance);
      }
    }
  }
}

function projectAll(db: Database, state: GraphState): void {
  db.exec("DELETE FROM graph_edges");
  if (state.complete) projectPages(db, state, [...state.projected.keys()]);
  else clearGraphRegistry(db);
  markDerivedHeld(db, "graph", state.withheldCount);
}

function affectedPages(db: Database, keys: readonly string[], pageId: string): string[] {
  return db
    .query<{ src: string }, [string, string]>(
      `SELECT src FROM graph_links WHERE key IN (SELECT value FROM json_each(?))
       UNION SELECT src FROM graph_edges WHERE dst = ?`,
    )
    .all(JSON.stringify(keys), pageId)
    .map((row) => row.src);
}

function projectAffected(db: Database, state: GraphState, keys: readonly string[], pageId: string): void {
  const ids = [...new Set([pageId, ...affectedPages(db, keys, pageId)])];
  db.query("DELETE FROM graph_edges WHERE src IN (SELECT value FROM json_each(?))").run(JSON.stringify(ids));
  projectPages(db, state, ids);
}

function projectOne(db: Database, state: GraphState, pageId: string): void {
  db.query("DELETE FROM graph_edges WHERE src = ?").run(pageId);
  if (state.projected.has(pageId)) projectPages(db, state, [pageId]);
  else db.query("DELETE FROM graph_edges WHERE dst = ?").run(pageId);
}

function removeHeldEdges(db: Database, state: GraphState): void {
  if (state.held.paths.size === 0) return;
  if (!state.complete) { db.exec("DELETE FROM graph_edges"); return; }
  const ids = JSON.stringify([...state.held.pageIds]);
  db.query(
    `DELETE FROM graph_edges
      WHERE src IN (SELECT value FROM json_each(?))
         OR dst IN (SELECT value FROM json_each(?))
         OR (kind='wikilink' AND lower(dst) IN (SELECT value FROM json_each(?)))`,
  ).run(ids, ids, JSON.stringify([...state.aliases]));
}

export function removeHeldPageEdges(db: Database, pages: readonly CanonPage[]): void {
  const evidence = projectablePageEvidence(db, pages);
  const state = graphState(db, pages.map((page) => assessPage(page, evidence.get(page.relPath)).row));
  removeHeldEdges(db, state);
  markDerivedHeld(db, "graph", state.withheldCount);
  clearGraphRegistry(db);
}

function incompleteGraphStamp(db: Database, skippedCount: number, withheldCount: number): DerivedStamp {
  const existing = readDerivedMeta(db, "graph");
  return {
    layer: "graph",
    generation: existing?.generation ?? ulid(),
    rebuilt_at: new Date().toISOString(),
    doc_count: edgeCount(db),
    source_count: existing?.source_count ?? 0,
    skipped_count: skippedCount + withheldCount,
    status: "degraded",
    ledger_watermark: existing?.ledger_watermark ?? null,
    canon_hash: withheldCount > 0 ? null : (existing?.canon_hash ?? null),
    port_id: existing?.port_id ?? null,
    contract: existing?.contract ?? null,
    space: existing?.space ?? null,
  };
}

function resetIncompleteGraph(db: Database, skippedCount: number, withheldCount: number): void {
  db.exec("DELETE FROM graph_edges");
  clearGraphRegistry(db);
  stampDerived(db, incompleteGraphStamp(db, skippedCount, withheldCount));
}

function restoredGraphStamp(db: Database, state: GraphState): DerivedStamp {
  const live = [...state.projected.values()];
  const previous = readDerivedMeta(db, "graph");
  return stampGraph(
    db,
    {
      generation: previous?.status === "ok" ? previous.generation : ulid(),
      pages: [],
      skipped: [],
      rebuilt_at: new Date().toISOString(),
      canon_hash: canonPagesHash(live),
    },
    live.length,
    edgeCount(db),
    state.withheldCount,
  );
}

function restoreGraphStamp(db: Database, state: GraphState): void {
  const stamp = restoredGraphStamp(db, state);
  if (derivedStampChanges(db, stamp)) stampDerived(db, stamp);
}

export function graphHealthStamp(db: Database, pages: readonly CanonPage[], skipped = 0, assessed?: WalkEvidence): DerivedStamp | null {
  assertDerivedDiscoveryReady(db);
  const evidence = projectablePageEvidence(db, pages, assessed);
  const state = graphState(db, pages.map((page) => assessPage(page, evidence.get(page.relPath)).row));
  const stamp =
    skipped > 0 || !state.complete
      ? incompleteGraphStamp(db, skipped, state.withheldCount)
      : restoredGraphStamp(db, state);
  return derivedStampChanges(db, stamp) ? stamp : null;
}

export function refreshGraphHealth(db: Database, pages: readonly CanonPage[], skipped = 0, assessed?: WalkEvidence): void {
  const stamp = graphHealthStamp(db, pages, skipped, assessed);
  if (stamp !== null) stampDerived(db, stamp);
}

function settleGraph(
  db: Database,
  state: GraphState,
  skipped: number,
  change: { readonly pageId: string; readonly keys: readonly string[] } | null,
): void {
  if (!state.complete) { resetIncompleteGraph(db, skipped, state.withheldCount); return; }
  removeHeldEdges(db, state);
  if (change === null) projectAll(db, state);
  else if (skipped === 0) projectAffected(db, state, change.keys, change.pageId);
  else projectOne(db, state, change.pageId);
  if (skipped === 0) restoreGraphStamp(db, state);
  else stampDerived(db, incompleteGraphStamp(db, skipped, state.withheldCount));
}

export function replacePageEdges(
  db: Database,
  pages: readonly CanonPage[],
  signatures?: ReadonlyMap<string, string>,
  assessed?: WalkEvidence,
): void {
  assertDerivedDiscoveryReady(db);
  projectAll(db, syncRegistry(db, pages, 0, signatures, assessed));
}

export function refreshPageEdges(
  db: Database,
  page: CanonPage,
  pages: readonly CanonPage[],
  skipped: number,
  signatures?: ReadonlyMap<string, string>,
): void {
  refreshPageEdgesBatch(db, [page], pages, skipped, signatures);
}

export function refreshPageEdgesBatch(
  db: Database,
  changed: readonly CanonPage[],
  pages: readonly CanonPage[],
  skipped: number,
  signatures?: ReadonlyMap<string, string>,
  assessed?: WalkEvidence,
): void {
  assertDerivedDiscoveryReady(db);
  const replacements = new Map(changed.map((page) => [page.relPath, page]));
  const snapshot = [...pages.filter((page) => !replacements.has(page.relPath)), ...changed];
  const state = syncRegistry(db, snapshot, skipped, signatures, assessed);
  if (skipped === 0) { settleGraph(db, state, 0, null); return; }
  if (!state.complete) { resetIncompleteGraph(db, skipped, state.withheldCount); return; }
  removeHeldEdges(db, state);
  for (const page of changed) projectOne(db, state, page.id);
  stampDerived(db, incompleteGraphStamp(db, skipped, state.withheldCount));
}

export function removePageEdges(
  db: Database,
  pageId: string,
  pages: readonly CanonPage[],
  skipped: number,
  signatures?: ReadonlyMap<string, string>,
): void {
  assertDerivedDiscoveryReady(db);
  const before = graphRegistryReady(db) ? registeredKeys(db, pageId, "") : [];
  const state = syncRegistry(db, pages, skipped, signatures);
  settleGraph(db, state, skipped, skipped === 0 ? null : { pageId, keys: before });
}

export function refreshRegisteredPage(db: Database, page: CanonPage, signatures?: ReadonlyMap<string, string>): void {
  assertDerivedDiscoveryReady(db);
  const before = registeredKeys(db, page.id, page.relPath);
  const assessed = assessPage(page, projectablePageEvidence(db, [page]).get(page.relPath));
  db.query("DELETE FROM graph_files WHERE rel_path IN (SELECT rel_path FROM graph_pages WHERE page_id = ?)").run(page.id);
  removeRow(db, assessed.row.id, assessed.row.relPath);
  insertRow(db, assessed.row, assessed.links);
  const signature = signatures?.get(page.relPath);
  if (signature !== undefined) db.query("INSERT OR REPLACE INTO graph_files (rel_path, signature) VALUES (?, ?)").run(page.relPath, signature);
  settleRegisteredGraph(db, page.id, [...before, ...linkKeys(assessed.row)]);
}

export function removeRegisteredPage(db: Database, pageId: string): void {
  assertDerivedDiscoveryReady(db);
  const before = registeredKeys(db, pageId, "");
  db.query("DELETE FROM graph_files WHERE rel_path IN (SELECT rel_path FROM graph_pages WHERE page_id = ?)").run(pageId);
  removeRow(db, pageId, "");
  settleRegisteredGraph(db, pageId, before);
}

function settleRegisteredGraph(db: Database, pageId: string, keys: readonly string[]): void {
  const ids = [...new Set([pageId, ...affectedPages(db, keys, pageId)])];
  const targets = [...readLinks(db, ids).values()].flatMap((links) => links.wikilinks.map((t) => t.toLowerCase()));
  const held = readDerivedHolds(db);
  const rows = readRegistry(
    db,
    `WHERE page_id IN (SELECT value FROM json_each(?))
      OR page_id IN (SELECT page_id FROM graph_page_keys WHERE key IN (SELECT value FROM json_each(?)))
      OR rel_path IN (SELECT value FROM json_each(?)) OR (active=1 AND admitted=0)`,
    [JSON.stringify(ids), JSON.stringify(targets), JSON.stringify([...held.paths])],
  );
  const state = graphState(db, rows);
  const skipped = registrySkipped(db);
  if (!state.complete) { resetIncompleteGraph(db, skipped, state.withheldCount); return; }
  removeHeldEdges(db, state);
  db.query("DELETE FROM graph_edges WHERE src IN (SELECT value FROM json_each(?))").run(JSON.stringify(skipped === 0 ? ids : [pageId]));
  if (skipped === 0) projectPages(db, state, ids);
  else projectOne(db, state, pageId);
  const meta = readDerivedMeta(db, "graph");
  if (skipped > 0) stampDerived(db, incompleteGraphStamp(db, skipped, state.withheldCount));
  else if (state.withheldCount > 0) markDerivedHeld(db, "graph", state.withheldCount);
  else if (meta !== null && meta.status !== "ok") restoreGraphStamp(db, graphState(db, readRegistry(db)));
  else if (meta !== null) {
    stampDerived(db, {
      ...meta,
      rebuilt_at: new Date().toISOString(),
      doc_count: edgeCount(db),
      source_count: db.query<{ n: number }, []>("SELECT count(*) AS n FROM graph_pages WHERE active=1 AND admitted=1").get()!.n,
      ledger_watermark: ledgerWatermark(db),
      canon_hash: null,
    });
  }
}

export function deferGraphProjection(db: Database): void {
  assertDerivedDiscoveryReady(db);
  resetIncompleteGraph(db, 1, readDerivedHolds(db).paths.size);
}

function stampGraph(
  db: Database,
  input: GraphRebuildInput,
  pages: number,
  edges: number,
  withheld = readDerivedHolds(db).paths.size,
): DerivedStamp {
  return {
    layer: "graph",
    generation: input.generation,
    rebuilt_at: input.rebuilt_at,
    doc_count: edges,
    source_count: pages,
    skipped_count: input.skipped.length + withheld,
    status: input.skipped.length + withheld > 0 ? "degraded" : "ok",
    ledger_watermark: ledgerWatermark(db),
    canon_hash: withheld > 0 ? null : input.canon_hash,
    port_id: null,
    contract: "kizuki.retrieval/v1",
    space: null,
  };
}

export function rebuildGraphLayer(db: Database, input: GraphRebuildInput): GraphRebuildResult {
  assertDerivedDiscoveryReady(db);
  const state = syncRegistry(db, input.pages, input.skipped.length, input.signatures);
  projectAll(db, state);
  const edges = edgeCount(db);
  stampDerived(db, stampGraph(db, input, state.projected.size, edges, state.withheldCount));
  return {
    pages: state.projected.size,
    edges,
    skipped: [...input.skipped],
    rebuilt_at: input.rebuilt_at,
    generation: input.generation,
    status: input.skipped.length + state.withheldCount > 0 ? "degraded" : "ok",
  };
}

export function rebuildGraph(db: Database, vaultPathOrInput: string | GraphRebuildInput): GraphRebuildResult {
  initGraph(db);
  const input: GraphRebuildInput =
    typeof vaultPathOrInput === "string"
      ? (() => {
          const report = listCanonPagesReport(vaultPathOrInput);
          return {
            generation: ulid(),
            pages: report.pages,
            skipped: report.skipped,
            signatures: report.signatures,
            rebuilt_at: new Date().toISOString(),
            canon_hash: canonPagesHash(report.pages.filter(isLiveCanonPage)),
          };
        })()
      : vaultPathOrInput;
  return db.transaction(() => rebuildGraphLayer(db, input)).immediate();
}

const sensitivityRankSql = (column: string): string =>
  `CASE ${column} WHEN 'public' THEN 0 WHEN 'personal' THEN 1 WHEN 'private' THEN 2 ELSE 99 END`;

function incidentEdges(
  db: Database,
  ids: string[],
  kinds: GraphEdgeKind[] | undefined,
  ceiling: Sensitivity | undefined,
  remaining: number,
  serving?: GraphServingScope,
  filter?: (edge: GraphEdge) => boolean,
): GraphEdge[] {
  if (ids.length === 0 || kinds?.length === 0 || remaining <= 0) return [];
  const collected: GraphEdge[] = [];
  for (const group of chunks(ids, FRONTIER_CHUNK)) {
    if (collected.length >= remaining) break;
    const idSlots = placeholders(group.length);
    const bindings: (string | number)[] = [...group, ...group];
    const extra: string[] = [];
    if (kinds !== undefined) { extra.push(`kind IN (${placeholders(kinds.length)})`); bindings.push(...kinds); }
    if (ceiling !== undefined) {
      extra.push(
        "sensitivity != 'unlabeled'",
        `${sensitivityRankSql("sensitivity")} <= ?`,
        `(dest_sensitivity IS NULL OR (dest_sensitivity != 'unlabeled' AND ${sensitivityRankSql("dest_sensitivity")} <= ?))`,
      );
      bindings.push(SENSITIVITY_ORDER[ceiling], SENSITIVITY_ORDER[ceiling]);
    }
    if (serving !== undefined) {
      extra.push(
        "src IN (SELECT value FROM json_each(?))",
        `(kind != 'wikilink' OR (dst NOT IN (SELECT value FROM json_each(?)) AND (dst IN (SELECT value FROM json_each(?)) OR NOT EXISTS (SELECT 1 FROM page_index WHERE page_id = graph_edges.dst))))`,
      );
      bindings.push(
        JSON.stringify(serving.readablePageIds),
        JSON.stringify(serving.excludedPageIds),
        JSON.stringify(serving.readablePageIds),
      );
      const source = sourceServingSql(db, serving.source, ceiling === undefined ? null : SENSITIVITY_ORDER[ceiling]);
      if (source !== null) {
        extra.push(
          `(kind != 'source' OR EXISTS (SELECT 1 FROM events WHERE events.event_id = CASE WHEN graph_edges.dst LIKE 'event:%' THEN substr(graph_edges.dst, 7) ELSE graph_edges.dst END AND ${source.sql}))`,
        );
        bindings.push(...source.bindings);
      }
    }
    const extraSql = extra.length === 0 ? "" : ` AND ${extra.join(" AND ")}`;
    let after: GraphEdge | undefined;
    for (;;) {
      const rows = db
        .query<GraphEdge, (string | number)[]>(
          `SELECT src, dst, kind FROM graph_edges
            WHERE (src IN (${idSlots}) OR dst IN (${idSlots}))${extraSql}
              ${after === undefined ? "" : "AND (src,dst,kind) > (?,?,?)"}
            ORDER BY src, dst, kind LIMIT ${remaining}`,
        )
        .all(...bindings, ...(after === undefined ? [] : [after.src, after.dst, after.kind]));
      for (const edge of rows) {
        if (filter !== undefined && !filter(edge)) continue;
        collected.push(edge);
        if (collected.length === remaining) return collected;
      }
      if (rows.length < remaining) break;
      after = rows[rows.length - 1]!;
    }
  }
  return collected;
}

export function neighbors(db: Database, id: string, opts: NeighborOptions = {}): NeighborResult {
  return walkNeighbors(db, id, opts);
}

export function neighborsForServing(
  db: Database,
  id: string,
  opts: NeighborOptions,
  serving: GraphServingScope,
): NeighborResult {
  return walkNeighbors(db, id, opts, serving);
}

function walkNeighbors(db: Database, id: string, opts: NeighborOptions, serving?: GraphServingScope): NeighborResult {
  const depth = opts.depth ?? 1;
  if (depth !== 1 && depth !== 2) throw new RangeError("neighbors depth must be 1 or 2");
  const limit = opts.limit ?? MAX_RETRIEVAL_LIMIT;
  if (!Number.isInteger(limit) || limit < 0 || limit > MAX_RETRIEVAL_LIMIT) {
    throw new RangeError(`neighbors limit must be an integer between 0 and ${MAX_RETRIEVAL_LIMIT}`);
  }
  if (limit === 0 || opts.kinds?.length === 0 || !tableExists(db, "graph_edges")) {
    return { id, edges: [], truncated: false };
  }
  const seenNodes = new Set([id]);
  const seenEdges = new Set<string>();
  const result: GraphEdge[] = [];
  let frontier = [id];
  let truncated = false;
  for (let level = 0; level < depth && !truncated; level += 1) {
    const available = incidentEdges(
      db, frontier, opts.kinds, opts.ceiling, limit + 1, serving,
      (edge) => !seenEdges.has(edgeKey(edge)) && (opts.filter?.(edge) ?? true),
    );
    const next: string[] = [];
    const frontierNodes = new Set(frontier);
    for (const edge of available) {
      const key = edgeKey(edge);
      if (seenEdges.has(key)) continue;
      seenEdges.add(key);
      if (result.length === limit) { truncated = true; break; }
      result.push(edge);
      const adjacent = frontierNodes.has(edge.src) ? edge.dst : edge.src;
      if (!seenNodes.has(adjacent)) { seenNodes.add(adjacent); next.push(adjacent); }
    }
    frontier = next;
  }
  result.sort((a, b) => compareText(a.src, b.src) || compareText(a.dst, b.dst) || compareText(a.kind, b.kind));
  return { id, edges: result, truncated };
}
