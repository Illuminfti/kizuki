import { hasSearchDocumentIds } from "../search/schema";
import { resolve } from "node:path";
import type { Database } from "bun:sqlite";
import { authorize, sensitivity, denyClassesOf, type Grant } from "../agents";
import { raiseSensitivity } from "../contracts/event";
import { readDerivedMeta } from "../derived-meta";
import { classesByEvent } from "../ledger/event-classes";
import { sourceEventsAllowed, sourcePolicyEpoch, sourceSensitivity, type SourceGrantLookup, type SourcePurpose } from "../ledger/source-grants";
import { tableExists } from "../ledger/schema";
import { eventIdFromReference } from "../retrieval/ids";
import { hasMissingLedgerIndex } from "../query/timeline";
import type { ServeContext } from "./types";
import type { CanonPage } from "../vault/pages";
import { stringArray } from "../vault/pages";
import { isDeterministicBrief, projectablePageEvidence } from "../vault/provenance";
import { registerServingCacheTrimmer } from "./cache-registry";
import {
  createPageReadAccess,
  eligible,
  getReadOnlyCanonView,
  isUnconstrainedOwnerGrant,
  ownerDbStamp,
  ownerDbStampState,
  pageDecision,
  pageScope,
  type CanonIndex,
  type CanonOverview,
} from "./canon";
import type { CanonAccessPhase } from "./canon-access";
import { principalName } from "./gate";
import { readSourceFloorsBatch } from "./ledger";

export { ownerDbStamp };

const MAX_INDEX_HEALTH_CACHE = 32;
const MAX_SCOPE_CACHE = 16;

let indexDegradedByDb = new WeakMap<Database, Map<string, boolean>>();
let ledgerMissingByDb = new WeakMap<Database, Map<string, boolean>>();
let canonScopeByDb = new WeakMap<Database, Map<string, { canonIds: string[]; canonPaths: string[] }>>();

function dbCache<T>(byDb: WeakMap<Database, Map<string, T>>, db: Database): Map<string, T> {
  let cache = byDb.get(db);
  if (cache === undefined) {
    cache = new Map();
    byDb.set(db, cache);
  }
  return cache;
}

function lruSet<T>(cache: Map<string, T>, key: string, value: T, max: number): void {
  if (cache.has(key)) cache.delete(key);
  else if (cache.size >= max) cache.delete(cache.keys().next().value!);
  cache.set(key, value);
}

registerServingCacheTrimmer(() => {
  indexDegradedByDb = new WeakMap();
  ledgerMissingByDb = new WeakMap();
  canonScopeByDb = new WeakMap();
});

export function grantCacheKey(ctx: ServeContext, grant: Grant): string {
  return JSON.stringify([
    ctx.principal.kind,
    principalName(ctx.principal),
    ctx.sourcePurpose ?? "recall",
    ctx.selection ?? null,
    grant.ceiling,
    grant.types,
    grant.subjects,
    grant.since,
    grant.until,
    denyClassesOf(grant),
    grant.relay_owner_corrections,
  ]);
}

function computePageDigest(permitted: readonly CanonPage[], holds: ReadonlySet<string>): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(`${permitted.length}:${holds.size}\n`);
  for (const page of permitted) {
    hasher.update(`${page.relPath}\0${page.id}\0${page.contentHash}\n`);
  }
  for (const held of holds) hasher.update(`H:${held}\n`);
  return hasher.digest("hex");
}

/**
 * Caller-visible canon stamp: depends strictly on pages, receipts, index rows,
 * source grants, and purges reachable by this caller's grant. Hidden mutations
 * never change this stamp and cannot cause cache-invalidation side channels,
 * while `agent_audit` writes never invalidate consecutive MCP calls.
 */
export function visibleCanonStamp(
  ctx: ServeContext,
  grant: Grant,
  index: CanonOverview,
  allowReadTransaction = false,
): string | null {
  if (!allowReadTransaction && ctx.db.inTransaction) return null;

  const isOwnerFast = ctx.principal.kind === "owner" && ctx.selection === undefined;
  const unconstrainedOwner = isOwnerFast && isUnconstrainedOwnerGrant(ctx, grant);

  // Owner fast-path: `ownerDbStamp` covers every non-audit SQLite mutation (local or external),
  // avoiding 10 correlated json_each subqueries and megabyte group_concat scans on every read.
  // Scoped agents NEVER consult ownerDbStamp so hidden mutations cannot invalidate their caches.
  if (isOwnerFast) {
    const dbStamp = ownerDbStamp(ctx.db, allowReadTransaction);
    if (dbStamp === null) return null;
    if (unconstrainedOwner) {
      const roView = getReadOnlyCanonView(index);
      if (roView !== null && roView.unconstrainedPageDigest !== undefined) {
        return `owner|${dbStamp}|${roView.unconstrainedPageDigest}`;
      }
      const permitted = index.pages.filter(
        (page) => !index.deniedPaths.has(page.relPath) && eligible(page) && sensitivity(page.data["sensitivity"]) !== null,
      );
      const pageDigest = computePageDigest(permitted, index.holds);
      if (roView !== null) roView.unconstrainedPageDigest = pageDigest;
      return `owner|${dbStamp}|${pageDigest}`;
    }
    const permitted = index.pages.filter(
      (page) => !index.deniedPaths.has(page.relPath) && eligible(page) && authorize(grant, pageScope(ctx, page, grant)).allow,
    );
    return `owner|${dbStamp}|${computePageDigest(permitted, index.holds)}`;
  }

  const permitted = index.pages.filter(
    (page) => !index.deniedPaths.has(page.relPath) && eligible(page) && authorize(grant, pageScope(ctx, page, grant)).allow,
  );
  const pageDigest = computePageDigest(permitted, index.holds);

  let result: string | null;
  if (permitted.length === 0) {
    const hasPurgeBatches = tableExists(ctx.db, "purge_batches");
    const pbN = hasPurgeBatches
      ? (ctx.db.query<{ pb_n: number }, []>("SELECT count(*) AS pb_n FROM purge_batches WHERE state <> 'ready'").get()?.pb_n ?? 0)
      : 0;
    result = `${pageDigest}|empty|pb=${pbN}`;
  } else {
    const paths: string[] = [];
    const docIds: string[] = [];
    const pageIds: string[] = [];
    const sourceIdSet = new Set<string>();
    for (const page of permitted) {
      paths.push(page.relPath);
      docIds.push(`page:${page.id}`);
      pageIds.push(page.id);
      for (const ref of stringArray(page.data["sources"])) {
        sourceIdSet.add(eventIdFromReference(ref));
      }
    }

    const pathsJson = JSON.stringify(paths);
    const docIdsJson = JSON.stringify(docIds);
    const pageIdsJson = JSON.stringify(pageIds);
    const sourcesJson = JSON.stringify([...sourceIdSet]);

    const hasReceipts = tableExists(ctx.db, "canon_receipts");
    const hasLineage = hasReceipts && tableExists(ctx.db, "canon_source_survivor_lineage");
    const hasSearch = tableExists(ctx.db, "search_documents");
    const hasSearchFts = hasSearch && tableExists(ctx.db, "search_docs");
    const hasGrants = tableExists(ctx.db, "source_grants") && tableExists(ctx.db, "source_event_bindings");
    const hasInventory = hasGrants && tableExists(ctx.db, "source_store_inventory");
    const hasPurges = tableExists(ctx.db, "event_purges");
    const hasPurgeBatches = tableExists(ctx.db, "purge_batches");
    const hasEvents = tableExists(ctx.db, "events");
    const hasClasses = tableExists(ctx.db, "event_classes");
    const hasPageClasses = tableExists(ctx.db, "canon_page_classes");
    const hasClaimSupport = tableExists(ctx.db, "claim_v2_support_events");

    const cols: string[] = [];
    const binds: string[] = [];
    if (hasReceipts) {
      cols.push("(SELECT count(*) || ':' || coalesce(max(rowid), 0) || ':' || coalesce(sum(reverted_by IS NOT NULL), 0) || ':' || coalesce(sum(receipt_state = 'erased'), 0) || ':' || coalesce(group_concat(receipt_id || ':' || coalesce(after_hash, '') || ':' || coalesce(reverted_by, '') || ':' || coalesce(receipt_state, '')), '') FROM canon_receipts WHERE page_path IN (SELECT value FROM json_each(?))) AS r_agg");
      binds.push(pathsJson);
    }
    if (hasLineage) {
      cols.push("(SELECT count(*) FROM canon_source_survivor_lineage WHERE child_receipt_id IN (SELECT receipt_id FROM canon_receipts WHERE page_path IN (SELECT value FROM json_each(?)))) AS l_n");
      binds.push(pathsJson);
    }
    if (hasSearchFts) {
      cols.push("(SELECT count(*) || ':' || coalesce(max(sd.rowid), 0) || ':' || coalesce(sum(length(sd.path)), 0) FROM search_documents sd WHERE sd.scope='canon' AND sd.doc_id IN (SELECT value FROM json_each(?)) AND EXISTS (SELECT 1 FROM search_docs f WHERE f.rowid=sd.rowid AND f.doc_id=sd.doc_id)) AS s_agg");
      binds.push(docIdsJson);
    } else if (hasSearch) {
      cols.push("(SELECT count(*) || ':' || coalesce(max(rowid), 0) FROM search_documents WHERE scope='canon' AND doc_id IN (SELECT value FROM json_each(?))) AS s_agg");
      binds.push(docIdsJson);
    }
    if (hasGrants && sourceIdSet.size > 0) {
      cols.push(`(SELECT coalesce(group_concat(g.source_key || ':' || g.revision || ':' || g.status || ':' || g.policy_digest), '')
         FROM source_grants g
         WHERE EXISTS (
           SELECT 1 FROM source_event_bindings b
           WHERE b.source_key = g.source_key AND b.event_id IN (SELECT value FROM json_each(?))
         )) AS g_agg`);
      binds.push(sourcesJson);
    }
    if (hasInventory && sourceIdSet.size > 0) {
      cols.push(`(SELECT coalesce(group_concat(i.source_key || ':' || coalesce(i.erasure_report, '') || ':' || i.payload_complete), '')
         FROM source_store_inventory i
         WHERE EXISTS (
           SELECT 1 FROM source_event_bindings b
           WHERE b.source_key = i.source_key AND b.event_id IN (SELECT value FROM json_each(?))
         )) AS si_agg`);
      binds.push(sourcesJson);
    }
    if (hasPurges && sourceIdSet.size > 0) {
      cols.push("(SELECT count(*) FROM event_purges WHERE event_id IN (SELECT value FROM json_each(?))) AS p_n");
      binds.push(sourcesJson);
    }
    if (hasPurgeBatches) {
      cols.push("(SELECT count(*) FROM purge_batches WHERE state <> 'ready') AS pb_n");
    }
    if (hasEvents && sourceIdSet.size > 0) {
      cols.push("(SELECT count(*) FROM events WHERE deleted = 1 AND event_id IN (SELECT value FROM json_each(?))) AS d_n");
      binds.push(sourcesJson);
    }
    if (hasClasses && sourceIdSet.size > 0) {
      cols.push("(SELECT count(*) FROM event_classes WHERE event_id IN (SELECT value FROM json_each(?))) AS c_n");
      binds.push(sourcesJson);
    }
    if (hasPageClasses) {
      cols.push("(SELECT count(*) || ':' || coalesce(sum(credential), 0) FROM canon_page_classes WHERE page_id IN (SELECT value FROM json_each(?))) AS pc_agg");
      binds.push(pageIdsJson);
    }
    if (hasClaimSupport && sourceIdSet.size > 0) {
      cols.push("(SELECT count(*) FROM claim_v2_support_events WHERE event_id IN (SELECT value FROM json_each(?))) AS cs_n");
      binds.push(sourcesJson);
    }

    const row = cols.length === 0
      ? null
      : ctx.db.query<Record<string, number | string>, string[]>(`SELECT ${cols.join(", ")}`).get(...binds);

    result = `${pageDigest}|r=${row?.r_agg ?? ""}:${row?.l_n ?? 0}|s=${hasSearchFts ? 1 : 0}:${row?.s_agg ?? ""}|g=${row?.g_agg ?? ""}|si=${row?.si_agg ?? ""}|p=${row?.p_n ?? 0}:${row?.pb_n ?? 0}:${row?.d_n ?? 0}:${row?.c_n ?? 0}|pc=${row?.pc_agg ?? ""}|cs=${row?.cs_n ?? 0}`;
  }

  return result;
}

/** Cacheable permitted canon IDs/paths for search under one caller-visible snapshot. */
export function cachedSearchCanonScope(
  index: CanonIndex,
  grant: Grant,
  access: CanonAccessPhase,
): { canonIds: string[]; canonPaths: string[]; stamp: string | null } {
  const ctx = index.sourceContext;
  const stamp = visibleCanonStamp(ctx, grant, index);
  const key = stamp === null
    ? null
    : `${resolve(ctx.vaultPath)}|${stamp}|${grantCacheKey(ctx, grant)}`;
  const scopeCache = key === null ? null : dbCache(canonScopeByDb, ctx.db);
  if (key !== null && scopeCache !== null) {
    const cached = scopeCache.get(key);
    if (cached !== undefined) {
      return { canonIds: [...cached.canonIds], canonPaths: [...cached.canonPaths], stamp };
    }
  }
  const canonIds = access.runBatch(() =>
    index.pages
      .filter((page) => eligible(page) && access.decision(page).allow)
      .map((page) => `page:${page.id}`),
  );
  const canonPaths = index.pages
    .filter((page) => authorize(grant, pageScope(ctx, page, grant)).allow)
    .map((page) => page.relPath);
  if (key !== null && scopeCache !== null) {
    lruSet(scopeCache, key, { canonIds: [...canonIds], canonPaths: [...canonPaths] }, MAX_SCOPE_CACHE);
  }
  return { canonIds, canonPaths, stamp };
}

/**
 * Loads `(path, doc_id)` pairs whose `search_documents` row has a matching
 * FTS5 `search_docs` row at the same rowid. Prefers direct `search_docs_content`
 * primary-key join (`c.id = sd.rowid AND c.c0 = sd.doc_id`) with fallback to
 * the virtual table predicate if the shadow table is absent.
 */
function loadIndexedCanonSet(
  db: Database,
  ownerFullCorpus: boolean,
  pages: readonly CanonPage[],
): Set<string> {
  const indexedCanon = new Set<string>();
  const hasContentShadow = hasSearchDocumentIds(db);
  if (ownerFullCorpus) {
    let rows: { path: string; doc_id: string }[];
    if (hasContentShadow) {
      try {
        rows = db.query<{ path: string; doc_id: string }, []>(
          "SELECT sd.path, sd.doc_id FROM search_documents sd JOIN main.search_docs_content c ON c.id = sd.rowid WHERE sd.scope='canon' AND c.c0 = sd.doc_id",
        ).all();
      } catch {
        rows = db.query<{ path: string; doc_id: string }, []>(
          "SELECT sd.path, sd.doc_id FROM search_documents sd WHERE sd.scope='canon' AND EXISTS (SELECT 1 FROM search_docs f WHERE f.rowid=sd.rowid AND f.doc_id=sd.doc_id)",
        ).all();
      }
    } else {
      rows = db.query<{ path: string; doc_id: string }, []>(
        "SELECT sd.path, sd.doc_id FROM search_documents sd WHERE sd.scope='canon' AND EXISTS (SELECT 1 FROM search_docs f WHERE f.rowid=sd.rowid AND f.doc_id=sd.doc_id)",
      ).all();
    }
    for (const row of rows) indexedCanon.add(`${row.path}\0${row.doc_id}`);
    return indexedCanon;
  }

  let stmt: ReturnType<Database["query"]>;
  if (hasContentShadow) {
    try {
      stmt = db.query<{ path: string; doc_id: string }, [string]>(
        "SELECT sd.path, sd.doc_id FROM search_documents sd JOIN main.search_docs_content c ON c.id = sd.rowid WHERE sd.scope='canon' AND sd.doc_id IN (SELECT value FROM json_each(?)) AND c.c0 = sd.doc_id",
      );
    } catch {
      stmt = db.query<{ path: string; doc_id: string }, [string]>(
        "SELECT sd.path, sd.doc_id FROM search_documents sd WHERE sd.scope='canon' AND sd.doc_id IN (SELECT value FROM json_each(?)) AND EXISTS (SELECT 1 FROM search_docs f WHERE f.rowid=sd.rowid AND f.doc_id=sd.doc_id)",
      );
    }
  } else {
    stmt = db.query<{ path: string; doc_id: string }, [string]>(
      "SELECT sd.path, sd.doc_id FROM search_documents sd WHERE sd.scope='canon' AND sd.doc_id IN (SELECT value FROM json_each(?)) AND EXISTS (SELECT 1 FROM search_docs f WHERE f.rowid=sd.rowid AND f.doc_id=sd.doc_id)",
    );
  }
  const docIds = pages.map((page) => `page:${page.id}`);
  for (let offset = 0; offset < docIds.length; offset += 500) {
    const rows = stmt.all(JSON.stringify(docIds.slice(offset, offset + 500))) as { path: string; doc_id: string }[];
    for (const row of rows) indexedCanon.add(`${row.path}\0${row.doc_id}`);
  }
  return indexedCanon;
}

/**
 * Bulk owner-only equivalent of `sourceEventsAllowed(db, sources, { owner: true, purpose, grantOf })`
 * when `deny_classes` is empty, avoiding O(N) per-page SQL statement preparation and lookups.
 */
function bulkOwnerEventsAllowed(
  db: Database,
  uniqueEventIds: readonly string[],
  purpose: SourcePurpose,
  grantOf: SourceGrantLookup,
): Map<string, boolean> {
  const allowedById = new Map<string, boolean>();
  if (uniqueEventIds.length === 0) return allowedById;
  if (sourcePolicyEpoch(db) === 0) {
    for (const id of uniqueEventIds) allowedById.set(id, true);
    return allowedById;
  }
  const metaStmt = db.query<
    {
      event_id: string;
      source_key: string | null;
      has_text: number;
      has_subjects: number;
      has_attachments: number;
      has_metadata: number;
    },
    [string]
  >(
    `SELECT e.event_id, b.source_key,
            CASE WHEN length(e.text) > 0 THEN 1 ELSE 0 END AS has_text,
            CASE WHEN e.subjects <> '[]' THEN 1 ELSE 0 END AS has_subjects,
            CASE WHEN e.attachments <> '[]' THEN 1 ELSE 0 END AS has_attachments,
            CASE WHEN e.metadata <> '{}' THEN 1 ELSE 0 END AS has_metadata
       FROM json_each(?) j
       JOIN events e ON e.event_id = j.value
       LEFT JOIN source_event_bindings b ON b.event_id = e.event_id`,
  );
  let rawFieldsStmt: ReturnType<Database["query"]> | undefined;
  for (let offset = 0; offset < uniqueEventIds.length; offset += 1000) {
    const chunk = uniqueEventIds.slice(offset, offset + 1000);
    const rows = metaStmt.all(JSON.stringify(chunk));
    for (const row of rows) {
      if (row.source_key === null) {
        allowedById.set(row.event_id, true);
        continue;
      }
      const sourceGrant = grantOf(row.source_key);
      if (
        sourceGrant === null ||
        sourceGrant.status !== "active" ||
        !sourceGrant.policy.purposes.includes(purpose)
      ) {
        allowedById.set(row.event_id, false);
        continue;
      }
      const allowedFields = sourceGrant.policy.allowed_fields;
      if (row.has_text !== 0 && !allowedFields.includes("text")) {
        allowedById.set(row.event_id, false);
        continue;
      }
      const checkSubjects = row.has_subjects !== 0 && !allowedFields.includes("subjects");
      const checkAttachments = row.has_attachments !== 0 && !allowedFields.includes("attachments");
      const checkMetadata = row.has_metadata !== 0 && !allowedFields.includes("metadata");
      if (checkSubjects || checkAttachments || checkMetadata) {
        rawFieldsStmt ??= db.query<{ subjects: string; attachments: string; metadata: string }, [string]>(
          "SELECT subjects, attachments, metadata FROM events WHERE event_id = ?",
        );
        const raw = rawFieldsStmt.get(row.event_id) as { subjects: string; attachments: string; metadata: string } | null;
        if (
          raw === null ||
          (checkSubjects && Object.keys(JSON.parse(raw.subjects) as object).length > 0) ||
          (checkAttachments && Object.keys(JSON.parse(raw.attachments) as object).length > 0) ||
          (checkMetadata && Object.keys(JSON.parse(raw.metadata) as object).length > 0)
        ) {
          allowedById.set(row.event_id, false);
          continue;
        }
      }
      allowedById.set(row.event_id, true);
    }
  }
  return allowedById;
}

/** Query health is a property of the caller's visible corpus, never a global stamp. */
export function visibleIndexDegraded(
  index: CanonIndex,
  grant: Grant,
  layer: "search" | "graph",
  pages: readonly CanonPage[] = index.pages,
  access?: CanonAccessPhase,
  precomputedStamp?: string | null,
): boolean {
  if (access !== undefined && !access.appliesTo(index, grant)) access = undefined;
  const ctx = index.sourceContext;
  const isOwner = ctx.principal.kind === "owner";
  const isOwnerFast = isOwner && ctx.selection === undefined;
  const ownerState = isOwnerFast ? ownerDbStampState(ctx.db, true) : null;
  const stamp = pages === index.pages
    ? (precomputedStamp !== undefined ? precomputedStamp : visibleCanonStamp(ctx, grant, index, isOwnerFast))
    : null;
  const graphLayerStamp = layer === "graph"
    ? `|ge=${tableExists(ctx.db, "graph_edges") ? 1 : 0}:${readDerivedMeta(ctx.db, "graph")?.rebuilt_at ?? "none"}`
    : "";
  const cacheKey = stamp === null
    ? null
    : `${resolve(ctx.vaultPath)}|${layer}|${stamp}${graphLayerStamp}|${grantCacheKey(ctx, grant)}`;
  const canStoreCache = cacheKey !== null && (!ctx.db.inTransaction || (ownerState?.cacheable ?? false));
  const degradedCache = cacheKey === null ? null : dbCache(indexDegradedByDb, ctx.db);
  if (cacheKey !== null && degradedCache !== null) {
    const cached = degradedCache.get(cacheKey);
    if (cached !== undefined) return cached;
  }

  const readAccess = access === undefined ? createPageReadAccess(index, grant) : undefined;
  const grantOf = access === undefined ? readAccess!.grantOf : access.grantOf;
  const denyClasses = denyClassesOf(grant);
  const purpose = ctx.sourcePurpose ?? "recall";
  const unconstrainedOwner = isUnconstrainedOwnerGrant(ctx, grant);
  const exists = layer === "search"
    ? tableExists(ctx.db, "search_documents") && tableExists(ctx.db, "search_docs")
    : tableExists(ctx.db, "graph_edges");

  const storeResult = (value: boolean): boolean => {
    if (canStoreCache && degradedCache !== null && cacheKey !== null) {
      lruSet(degradedCache, cacheKey, value, MAX_INDEX_HEALTH_CACHE);
    }
    return value;
  };

  // Owner fast-path: pre-filter scope once, skip redundant sourceSensitivity when ceiling is "private",
  // and check missing FTS rows before validating the full 14k+ corpus.
  if (isOwner) {
    type OwnerCandidate = { page: CanonPage; scope?: ReturnType<typeof pageScope>; original: NonNullable<ReturnType<typeof sensitivity>> };
    const candidates: OwnerCandidate[] = [];
    for (const page of pages) {
      if (index.deniedPaths.has(page.relPath) || !eligible(page) || isDeterministicBrief(page)) continue;
      const original = sensitivity(page.data["sensitivity"]);
      if (original === null) continue;
      if (unconstrainedOwner) {
        candidates.push({ page, original });
      } else {
        const scope = pageScope(ctx, page, grant);
        if (!authorize(grant, scope).allow) continue;
        candidates.push({ page, scope, original });
      }
    }
    if (candidates.length === 0) return storeResult(false);

    const candidatePermitted = (candidate: OwnerCandidate): boolean => {
      const sources = stringArray(candidate.page.data["sources"]).map(eventIdFromReference);
      if (!sourceEventsAllowed(ctx.db, sources, { owner: true, purpose, deny_classes: denyClasses, grantOf })) {
        return false;
      }
      if (unconstrainedOwner || grant.ceiling === "private") return true;
      const raised = sourceSensitivity(ctx.db, sources, candidate.original, grantOf);
      return raised === candidate.original || authorize(grant, { ...candidate.scope!, sensitivity: raised }).allow;
    };

    // Owner short-circuit when the derived table is missing: the first permitted page proves degraded.
    if (!exists) {
      for (const candidate of candidates) {
        if (candidatePermitted(candidate)) return storeResult(true);
      }
      return storeResult(false);
    }

    let indexedCanon: Set<string> | null = null;
    if (layer === "search") {
      indexedCanon = loadIndexedCanonSet(ctx.db, pages === index.pages, candidates.map((c) => c.page));
      // Check missing search rows first: if any unindexed candidate is permitted, the owner's
      // search index is unconditionally degraded without scanning every indexed page's sources.
      for (const candidate of candidates) {
        if (!indexedCanon.has(`${candidate.page.relPath}\0page:${candidate.page.id}`)) {
          if (candidatePermitted(candidate)) return storeResult(true);
        }
      }
    }

    // All unindexed candidates (if any) were denied, or layer === "graph".
    // Filter remaining candidates to the permitted set using bulk source checks when possible.
    let permitted: CanonPage[];
    if (denyClasses.length === 0 && (unconstrainedOwner || grant.ceiling === "private")) {
      const uniqueSources = new Set<string>();
      const pageSources: string[][] = new Array(candidates.length);
      for (let i = 0; i < candidates.length; i++) {
        const sources = stringArray(candidates[i]!.page.data["sources"]).map(eventIdFromReference);
        pageSources[i] = sources;
        for (const id of sources) uniqueSources.add(id);
      }
      const allowedById = bulkOwnerEventsAllowed(ctx.db, [...uniqueSources], purpose, grantOf);
      permitted = [];
      for (let i = 0; i < candidates.length; i++) {
        const sources = pageSources[i]!;
        let ok = true;
        for (let j = 0; j < sources.length; j++) {
          if (allowedById.get(sources[j]!) !== true) {
            ok = false;
            break;
          }
        }
        if (ok) permitted.push(candidates[i]!.page);
      }
    } else {
      permitted = [];
      for (const candidate of candidates) {
        if (candidatePermitted(candidate)) permitted.push(candidate.page);
      }
    }

    if (permitted.length === 0) return storeResult(false);

    const pageContext = { ...ctx, principal: { ...ctx.principal, grant } };
    let degraded = false;
    const checkPages = (): void => {
      if (layer === "search") {
        for (const page of permitted) {
          if (!indexedCanon!.has(`${page.relPath}\0page:${page.id}`)) {
            degraded = true;
            return;
          }
        }
      }
      const projectable = access === undefined ? projectablePageEvidence(ctx.db, permitted) : null;
      for (const page of permitted) {
        void (access === undefined ? readAccess!.evidence(page, pageContext, false) : access.evidence(page));
        if (!(access === undefined ? pageDecision(index, grant, page, readAccess) : access.decision(page)).allow) {
          degraded = true;
          break;
        }
        const isProjectable = access === undefined ? projectable!.has(page.relPath) : access.projectable(page);
        if (!isProjectable) {
          degraded = true;
          break;
        }
      }
      if (!degraded && layer === "graph") {
        degraded = !readDerivedMeta(ctx.db, "graph") && permitted.some(page => (access === undefined ? pageDecision(index, grant, page, readAccess) : access.decision(page)).allow);
      }
    };
    if (access !== undefined) access.runBatch(checkPages);
    else checkPages();
    return storeResult(degraded);
  }

  // Scoped agent path: non-interference-preserving single-pass pageScope check
  // with bulk class and source-floor lookups over only the caller-scoped sources.
  interface ScopedCandidate {
    page: CanonPage;
    scope: ReturnType<typeof pageScope>;
    sources: string[];
    original: NonNullable<ReturnType<typeof sensitivity>>;
  }
  const scopedCandidates: ScopedCandidate[] = [];
  const classCheckSourceSet = new Set<string>();
  const denyClassSet = denyClasses.length > 0 ? new Set(denyClasses) : null;
  for (const page of pages) {
    if (index.deniedPaths.has(page.relPath) || !eligible(page) || isDeterministicBrief(page)) continue;
    const scope = pageScope(ctx, page, grant);
    if (!authorize(grant, scope).allow) continue;
    const sources = stringArray(page.data["sources"]).map(eventIdFromReference);
    if (sources.length === 0) continue;
    const original = sensitivity(page.data["sensitivity"]);
    if (original === null) continue;
    scopedCandidates.push({ page, scope, sources, original });
    if (denyClassSet !== null) {
      for (const id of sources) classCheckSourceSet.add(id);
    }
  }
  const loadedClasses = denyClassSet !== null && classCheckSourceSet.size > 0
    ? classesByEvent(ctx.db, [...classCheckSourceSet])
    : null;
  const classAllowed: ScopedCandidate[] = [];
  const floorSourceSet = new Set<string>();
  for (const candidate of scopedCandidates) {
    if (
      denyClassSet !== null &&
      candidate.sources.some((id) => loadedClasses?.get(id)?.some((c) => denyClassSet.has(c)))
    ) {
      continue;
    }
    classAllowed.push(candidate);
    for (const id of candidate.sources) floorSourceSet.add(id);
  }
  const floors = floorSourceSet.size > 0
    ? readSourceFloorsBatch(ctx, [...floorSourceSet], grantOf)
    : new Map<string, ReturnType<typeof raiseSensitivity>>();
  const permitted: CanonPage[] = [];
  for (const candidate of classAllowed) {
    let allowed = true;
    let raised = candidate.original;
    for (const id of candidate.sources) {
      const floor = floors.get(id);
      if (floor === undefined) {
        allowed = false;
        break;
      }
      raised = raiseSensitivity(raised, floor);
    }
    if (!allowed) continue;
    if (raised !== candidate.original && !authorize(grant, { ...candidate.scope, sensitivity: raised }).allow) continue;
    permitted.push(candidate.page);
  }

  let indexedCanon: Set<string> | null = null;
  if (layer === "search" && exists && permitted.length > 0) {
    indexedCanon = loadIndexedCanonSet(ctx.db, false, permitted);
  }

  const pageContext = { ...ctx, principal: { ...ctx.principal, grant } };
  let degraded = false;
  const checkPages = (): void => {
    const projectable = access === undefined ? projectablePageEvidence(ctx.db, permitted) : null;
    for (const page of permitted) {
      const evidence = access === undefined ? readAccess!.evidence(page, pageContext, false) : access.evidence(page);
      if (!evidence.admitted && evidence.reason === "sources_unavailable") continue;
      if (!(access === undefined ? pageDecision(index, grant, page, readAccess) : access.decision(page)).allow) {
        degraded = true;
        break;
      }
      const isProjectable = access === undefined ? projectable!.has(page.relPath) : access.projectable(page);
      if (!isProjectable || !exists) {
        degraded = true;
        break;
      }
      if (layer === "search" && !indexedCanon!.has(`${page.relPath}\0page:${page.id}`)) {
        degraded = true;
        break;
      }
    }
    if (!degraded && layer === "graph") {
      // Graph has no row for an isolated page. A missing generation indicates it was never projected.
      degraded = !readDerivedMeta(ctx.db, "graph") && permitted.some(page => (access === undefined ? pageDecision(index, grant, page, readAccess) : access.decision(page)).allow);
    }
  };
  if (access !== undefined) access.runBatch(checkPages);
  else checkPages();

  return storeResult(degraded);
}

/** Coverage is checked inside the permitted live ledger corpus, before LIMIT. */
export function visibleLedgerIndexMissing(ctx: ServeContext, grant: Grant): boolean {
  const ownerState = ctx.principal.kind === "owner" ? ownerDbStampState(ctx.db, true) : null;
  const ownerStamp = ownerState?.stamp ?? null;
  const cacheKey = ownerStamp === null
    ? null
    : `${resolve(ctx.vaultPath)}|ledger|${ownerStamp}|${grantCacheKey(ctx, grant)}`;
  const missingCache = cacheKey === null ? null : dbCache(ledgerMissingByDb, ctx.db);
  if (cacheKey !== null && missingCache !== null) {
    const cached = missingCache.get(cacheKey);
    if (cached !== undefined) return cached;
  }
  const missing = hasMissingLedgerIndex(ctx.db, {
    ...(ctx.selection === undefined ? {} : { selection: ctx.selection }),
    ceiling: grant.ceiling,
    ...(grant.types === null ? {} : { kinds: grant.types }),
    ...(grant.subjects === null ? {} : { subjects: grant.subjects }),
    ...(grant.since === null ? {} : { since: grant.since }),
    ...(grant.until === null ? {} : { until: grant.until }),
    source: { owner: ctx.principal.kind === "owner", purpose: ctx.sourcePurpose ?? "recall", deny_classes: denyClassesOf(grant) },
  });
  if (cacheKey !== null && ownerState?.cacheable === true && missingCache !== null) {
    lruSet(missingCache, cacheKey, missing, MAX_INDEX_HEALTH_CACHE);
  }
  return missing;
}
