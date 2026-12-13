import { resolve } from "node:path";
import { authorize, denyClassesOf, type Grant, type Sensitivity } from "../agents";
import { CanonAuthorityResolver } from "../canon/authority";
import { canonReadGeneration } from "../canon/write-intent";
import { MAX_RETRIEVAL_DOCUMENT_SCOPE, retrievalDocumentScope, type RetrievalDoc, type RetrievalDocumentScope } from "../contracts/retrieval";
import { purgeDiscoveryPending } from "../derived-holds";
import { readLiveEvent } from "../ledger/ledger";
import { tableExists, withTableSnapshot } from "../ledger/schema";
import type { SourceGrantLookup } from "../ledger/source-grants";
import { timelineSelection } from "../query/timeline";
import { requireCeiling } from "../query/sql";
import { eventIdFromReference } from "../retrieval/ids";
import { isCurrentVersion } from "../search/versions";
import type { SearchOptions } from "../search/query";
import { isRfc3339 } from "../util/time";
import { stringArray, type CanonPage } from "../vault/pages";
import { assessLivePageEvidence, assessWalkEvidence } from "../vault/provenance";
import { createPageReadAccess, eligible, ledgerSearchCanon, loadCanon, ownerDbStampState, pageDecision, pageScope, registerServingCacheTrimmer, withHealthPageFacts, type CanonIndex, type CanonReadAccess, type ScopedCanonReadBatch } from "./canon";
import { grantCacheKey, visibleCanonStamp } from "./index-health";
import {
  authorizeEventsBatch,
  createSourceGrantLookup,
  currentQuotedSource,
  currentQuotedSourcesBatch,
  currentVersionsBatch,
  eventDecision,
  readSourceFloorsBatch,
  type QuotedSource,
} from "./ledger";
import { isSearchableUnchanged } from "./search-match";
import type { ServeContext } from "./types";

/** Bounded serialized policy domain; it carries hashes and provenance, never text. */
const DOMAIN_BYTES = 4 * 1024 * 1024;
const CONTENT_BYTES = 4 * 1024 * 1024;
const MAX_OWNER_DOMAIN_CACHE = 16;
const OWNER_WALK_BATCH_THRESHOLD = 64;
const EVENT_DOMAIN_CHUNK = 500;

// SQLite data_version is local to one connection. An independent open
// can have the same counters even if the vault's ledger was replaced.
let ownerDomainCaches = new WeakMap<ServeContext["db"], Map<string, RetrievalDomain>>();
const domainDocIndexes = new WeakMap<RetrievalDomain, Map<string, RetrievalDocumentScope>>();
registerServingCacheTrimmer(() => {
  ownerDomainCaches = new WeakMap();
});
export interface RetrievalReleaseBounds { readonly canon: number; readonly event?: number; }
export interface RetrievalDomain {
  readonly documents: readonly RetrievalDocumentScope[];
  readonly options: SearchOptions;
  readonly grant: Grant;
  readonly bounds: RetrievalReleaseBounds;
  readonly partial: boolean;
  readonly unavailable: boolean;
}

type AdmittedPageDecision = Extract<ReturnType<typeof pageDecision>, { allow: true }>;

function runReadSnapshot<T>(db: ServeContext["db"], fn: () => T): T {
  if (db.inTransaction) return withTableSnapshot(db, fn);
  const tx = db.transaction(() => withTableSnapshot(db, fn));
  return typeof tx.deferred === "function" ? tx.deferred() : tx();
}

function sourceScope(ctx: ServeContext, grant: Grant) {
  return { owner: ctx.principal.kind === "owner", purpose: ctx.sourcePurpose ?? "recall", deny_classes: denyClassesOf(grant) };
}

function versionScopeOf(ctx: ServeContext, grant: Grant) {
  return {
    ceiling: requireCeiling(grant.ceiling),
    source: sourceScope(ctx, grant),
    ...(grant.types === null ? {} : { types: grant.types }),
    ...(grant.subjects === null ? {} : { subjects: grant.subjects }),
    ...(grant.since === null ? {} : { since: grant.since }),
    ...(grant.until === null ? {} : { until: grant.until }),
  };
}

function pageToRetrievalDoc(page: CanonPage, decision: AdmittedPageDecision): RetrievalDoc {
  return {
    doc_id: `page:${page.id}`,
    kind: "page",
    title: typeof page.data["title"] === "string" ? page.data["title"] : page.id,
    text: page.body,
    sensitivity: decision.sensitivity,
    taint: decision.taint,
    authority: decision.evidence.revision.authority,
    subjects: [...new Set([...stringArray(page.data["subjects"]), ...(typeof page.data["x-subject-id"] === "string" ? [page.data["x-subject-id"]] : [])])],
    provenance: decision.evidence.sourceIds,
    occurred_at: null,
    updated_at: isRfc3339(decision.evidence.revision.at) ? decision.evidence.revision.at : null,
  };
}

function eventToRetrievalDoc(source: QuotedSource, sensitivity: Sensitivity, observedAt: string): RetrievalDoc {
  return {
    doc_id: `event:${source.event_id}`,
    kind: "event",
    title: source.connector_id,
    text: source.text,
    sensitivity,
    taint: "quoted",
    authority: "connector_evidence",
    subjects: source.subjects,
    provenance: [source.event_id],
    occurred_at: source.occurred_at,
    updated_at: observedAt,
  };
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameDocumentScope(a: RetrievalDocumentScope, b: RetrievalDocumentScope): boolean {
  if (a.doc_id !== b.doc_id || a.title_sha256 !== b.title_sha256 || a.text_sha256 !== b.text_sha256) return false;
  const am = a.metadata;
  const bm = b.metadata;
  return (
    am.doc_id === bm.doc_id &&
    am.kind === bm.kind &&
    am.sensitivity === bm.sensitivity &&
    am.taint === bm.taint &&
    am.authority === bm.authority &&
    am.occurred_at === bm.occurred_at &&
    am.updated_at === bm.updated_at &&
    sameStringArray(am.subjects, bm.subjects) &&
    sameStringArray(am.provenance, bm.provenance)
  );
}

function expectedDocumentScope(domain: RetrievalDomain, id: string): RetrievalDocumentScope | undefined {
  let byId = domainDocIndexes.get(domain);
  if (byId === undefined) {
    byId = new Map<string, RetrievalDocumentScope>();
    for (let i = 0; i < domain.documents.length; i += 1) {
      const row = domain.documents[i]!;
      byId.set(row.doc_id, row);
    }
    domainDocIndexes.set(domain, byId);
  }
  return byId.get(id);
}

function currentDocument(
  ctx: ServeContext,
  index: CanonIndex,
  grant: Grant,
  id: string,
  readAccess?: CanonReadAccess,
  grantOf?: SourceGrantLookup,
): RetrievalDoc | null {
  if (id.startsWith("page:")) {
    const page = index.byId.get(id.slice(5));
    if (!page || !eligible(page)) return null;
    const decision = pageDecision(index, grant, page, readAccess);
    if (!decision.allow) return null;
    return pageToRetrievalDoc(page, decision);
  }
  if (!id.startsWith("event:")) return null;
  const eventId = id.slice(6);
  if (!isCurrentVersion(ctx.db, eventId, versionScopeOf(ctx, grant))) return null;
  const source = currentQuotedSource(ctx.db, eventId);
  if (!source || source.observed_at === undefined) return null;
  const decision = eventDecision(grant, source, ctx, grantOf);
  if (!decision.allow) return null;
  return eventToRetrievalDoc(source, decision.sensitivity, source.observed_at);
}

function releasable(
  ctx: ServeContext,
  doc: RetrievalDoc,
  bounds: RetrievalReleaseBounds,
  titleCache?: Map<string, boolean>,
): boolean {
  if (ctx.principal.kind === "owner") return true;
  let titleOk = titleCache?.get(doc.title);
  if (titleOk === undefined) {
    titleOk = isSearchableUnchanged(doc.title, undefined, ctx.servingSecrets);
    if (titleCache !== undefined && titleCache.size < 4_096) titleCache.set(doc.title, titleOk);
  }
  if (!titleOk) return false;
  return isSearchableUnchanged(doc.text, doc.kind === "page" ? bounds.canon : bounds.event, ctx.servingSecrets);
}

function buildScopedCanonReadAccess(
  scoped: ServeContext,
  scopeAllowedPages: readonly CanonPage[],
  grantOf: SourceGrantLookup,
): CanonReadAccess {
  const db = scoped.db;
  const checkedPaths = new Set<string>();
  const checkedSourceIds = new Set<string>();
  for (let i = 0; i < scopeAllowedPages.length; i += 1) {
    const page = scopeAllowedPages[i]!;
    checkedPaths.add(page.relPath);
    for (const ref of stringArray(page.data["sources"])) {
      checkedSourceIds.add(eventIdFromReference(ref));
    }
  }
  const generation = canonReadGeneration(db);
  const purgePending = purgeDiscoveryPending(db);
  const heldPaths = new Set<string>();
  const pathList = [...checkedPaths];
  if (pathList.length > 0 && !purgePending) {
    const hasHolds = tableExists(db, "canon_holds");
    const hasIntents = tableExists(db, "canon_write_intents");
    const hasObligations = tableExists(db, "canon_projection_obligations");
    const unions: string[] = [];
    const binds: string[] = [];
    const pathsJson = JSON.stringify(pathList);
    if (hasHolds) {
      unions.push("SELECT page_path FROM canon_holds WHERE page_path IN (SELECT value FROM json_each(?))");
      binds.push(pathsJson);
    }
    if (hasIntents) {
      unions.push("SELECT page_path FROM canon_write_intents WHERE page_path IN (SELECT value FROM json_each(?))");
      binds.push(pathsJson);
    }
    if (hasObligations) {
      unions.push("SELECT page_path FROM canon_projection_obligations WHERE page_path IN (SELECT value FROM json_each(?))");
      binds.push(pathsJson);
    }
    if (unions.length > 0) {
      for (const row of db.query<{ page_path: string }, string[]>(unions.join(" UNION ")).all(...binds)) {
        heldPaths.add(row.page_path);
      }
    }
  }
  const purgedEventIds = new Set<string>();
  const sourceList = [...checkedSourceIds];
  if (sourceList.length > 0 && !purgePending && tableExists(db, "event_purges")) {
    for (let offset = 0; offset < sourceList.length; offset += EVENT_DOMAIN_CHUNK) {
      const slice = sourceList.slice(offset, offset + EVENT_DOMAIN_CHUNK);
      for (const row of db
        .query<{ event_id: string }, [string]>(
          "SELECT event_id FROM event_purges WHERE event_id IN (SELECT value FROM json_each(?))",
        )
        .all(JSON.stringify(slice))) {
        purgedEventIds.add(row.event_id);
      }
    }
  }
  const sourceFloors = sourceList.length > 0 && !purgePending
    ? readSourceFloorsBatch(scoped, sourceList, grantOf)
    : new Map<string, Sensitivity>();
  const scopedBatch: ScopedCanonReadBatch = {
    generation,
    purgePending,
    checkedPaths,
    heldPaths,
    checkedSourceIds,
    purgedEventIds,
    sourceFloors,
  };
  const resolver = !purgePending && pathList.length > 0 ? new CanonAuthorityResolver(db, pathList) : undefined;
  const liveEvents = new Map<string, boolean>();
  const liveExternalEvent = (id: string): boolean => {
    const cached = liveEvents.get(id);
    if (cached !== undefined) return cached;
    const ok = readLiveEvent(db, id)?.origin === "external";
    if (liveEvents.size < 65_536) liveEvents.set(id, ok);
    return ok;
  };
  return {
    grantOf,
    scopedBatch,
    evidence: (page, context, historical = false) =>
      assessLivePageEvidence(
        db,
        page,
        resolver !== undefined && checkedPaths.has(page.relPath) ? resolver : undefined,
        context,
        historical,
        liveExternalEvent,
        !historical && checkedPaths.has(page.relPath) && !heldPaths.has(page.relPath),
      ),
  };
}

/** Source/class/time/type policy selects identities before the finite candidate cap. */
export function collectRetrievalDomain(ctx: ServeContext, options: SearchOptions, bounds: RetrievalReleaseBounds): RetrievalDomain {
  const grant: Grant = { ...ctx.principal.grant, ceiling: options.ceiling,
    ...(options.types === undefined ? {} : { types: options.types }), ...(options.subjects === undefined ? {} : { subjects: options.subjects }),
    ...(options.since === undefined ? {} : { since: options.since }), ...(options.until === undefined ? {} : { until: options.until }) };
  const scoped = { ...ctx, principal: { ...ctx.principal, grant } };
  const index = options.scope === "ledger" ? ledgerSearchCanon(scoped) : loadCanon(scoped, { read_only: true });
  const isOwnerFast = ctx.principal.kind === "owner" && ctx.selection === undefined;
  let ownerDomainCache: Map<string, RetrievalDomain> | undefined;
  let ownerCacheKey: string | null = null;
  if (isOwnerFast) {
    const dbState = ownerDbStampState(ctx.db, true);
    const canonStamp = dbState.stamp === null || options.scope === "ledger"
      ? dbState.stamp
      : visibleCanonStamp(scoped, grant, index, true);
    if (dbState.cacheable && dbState.stamp !== null && canonStamp !== null) {
      ownerDomainCache = ownerDomainCaches.get(ctx.db);
      if (ownerDomainCache === undefined) {
        ownerDomainCache = new Map();
        ownerDomainCaches.set(ctx.db, ownerDomainCache);
      }
      ownerCacheKey = `${resolve(ctx.vaultPath)}|${options.scope ?? "both"}|${ctx.sourcePurpose ?? "recall"}|${bounds.canon}|${bounds.event ?? ""}|${grantCacheKey(scoped, grant)}|${canonStamp}`;
      const hit = ownerDomainCache.get(ownerCacheKey);
      if (hit !== undefined) {
        return { ...hit, options: { ...options }, grant, bounds };
      }
    }
  }
  const finish = (result: RetrievalDomain): RetrievalDomain => {
    if (ownerDomainCache !== undefined && ownerCacheKey !== null) {
      if (ownerDomainCache.size >= MAX_OWNER_DOMAIN_CACHE) {
        ownerDomainCache.delete(ownerDomainCache.keys().next().value!);
      }
      ownerDomainCache.set(ownerCacheKey, result);
    }
    return result;
  };
  const unavailable = (): RetrievalDomain => finish({ documents: [], options: { ...options }, grant, bounds, partial: true, unavailable: true });

  return runReadSnapshot(ctx.db, () => withHealthPageFacts(scoped, () => {
    const grantOf = createSourceGrantLookup(ctx.db);
    const titleReleasableCache = ctx.principal.kind === "owner" ? undefined : new Map<string, boolean>();
    const baseReadAccess = createPageReadAccess(index, grant, grantOf);
    let readAccess: CanonReadAccess = baseReadAccess;
    const admittedPages: { page: CanonPage; decision: AdmittedPageDecision }[] = [];
    if (options.scope !== "ledger") {
      if (isOwnerFast && index.pages.length > OWNER_WALK_BATCH_THRESHOLD) {
        const eligiblePages: CanonPage[] = [];
        for (let i = 0; i < index.pages.length; i += 1) {
          const page = index.pages[i]!;
          if (!index.deniedPaths.has(page.relPath) && eligible(page)) eligiblePages.push(page);
        }
        const purpose = ctx.sourcePurpose ?? "recall";
        const walkEvidence = eligiblePages.length > 0 ? assessWalkEvidence(ctx.db, eligiblePages, purpose) : null;
        if (walkEvidence !== null) {
          readAccess = {
            ...baseReadAccess,
            evidence: (page, context, historical = false) => {
              if (!historical) {
                const assessed = walkEvidence.get(page.relPath);
                if (assessed !== undefined) return assessed.evidence;
              }
              return baseReadAccess.evidence(page, context, historical);
            },
          };
        }
        for (let i = 0; i < eligiblePages.length; i += 1) {
          const page = eligiblePages[i]!;
          const decision = pageDecision(index, grant, page, readAccess);
          if (decision.allow) {
            admittedPages.push({ page, decision });
            if (admittedPages.length > MAX_RETRIEVAL_DOCUMENT_SCOPE) return unavailable();
          }
        }
      } else if (!isOwnerFast) {
        const scopeAllowedPages: CanonPage[] = [];
        for (let i = 0; i < index.pages.length; i += 1) {
          const page = index.pages[i]!;
          if (index.deniedPaths.has(page.relPath) || !eligible(page)) continue;
          if (authorize(grant, pageScope(scoped, page, grant)).allow) {
            scopeAllowedPages.push(page);
          }
        }
        if (scopeAllowedPages.length > 0) {
          readAccess = buildScopedCanonReadAccess(scoped, scopeAllowedPages, grantOf);
          for (let i = 0; i < scopeAllowedPages.length; i += 1) {
            const page = scopeAllowedPages[i]!;
            const decision = pageDecision(index, grant, page, readAccess);
            if (decision.allow) {
              admittedPages.push({ page, decision });
              if (admittedPages.length > MAX_RETRIEVAL_DOCUMENT_SCOPE) return unavailable();
            }
          }
        }
      } else {
        for (let i = 0; i < index.pages.length; i += 1) {
          const page = index.pages[i]!;
          if (!eligible(page)) continue;
          const decision = pageDecision(index, grant, page, readAccess);
          if (decision.allow) {
            admittedPages.push({ page, decision });
            if (admittedPages.length > MAX_RETRIEVAL_DOCUMENT_SCOPE) return unavailable();
          }
        }
      }
    }

    let selectedEventIds: string[] = [];
    if (options.scope !== "canon" && admittedPages.length <= MAX_RETRIEVAL_DOCUMENT_SCOPE) {
      const selected = timelineSelection(ctx.db, {
        ceiling: grant.ceiling,
        limit: MAX_RETRIEVAL_DOCUMENT_SCOPE + 1 - admittedPages.length,
        ...(ctx.selection === undefined ? {} : { selection: ctx.selection }),
        source: sourceScope(ctx, grant),
        currentVersionsOnly: true,
        ...(grant.types === null ? {} : { kinds: grant.types }),
        ...(grant.subjects === null ? {} : { subjects: grant.subjects }),
        ...(grant.since === null ? {} : { since: grant.since }),
        ...(grant.until === null ? {} : { until: grant.until }),
      });
      selectedEventIds = selected.map((row) => row.event_id);
    }
    if (admittedPages.length + selectedEventIds.length > MAX_RETRIEVAL_DOCUMENT_SCOPE) return unavailable();

    const documents: RetrievalDocumentScope[] = [];
    let bytes = 0;
    let content = 0;
    let partial = false;
    const appendDoc = (doc: RetrievalDoc): boolean => {
      if (!releasable(ctx, doc, bounds, titleReleasableCache)) {
        partial = true;
        return true;
      }
      content += Buffer.byteLength(doc.title) + Buffer.byteLength(doc.text);
      if (content > CONTENT_BYTES) return false;
      const entry = retrievalDocumentScope(doc);
      bytes += Buffer.byteLength(JSON.stringify(entry));
      if (bytes > DOMAIN_BYTES) return false;
      documents.push(entry);
      return true;
    };

    for (let i = 0; i < admittedPages.length; i += 1) {
      const { page, decision } = admittedPages[i]!;
      if (!appendDoc(pageToRetrievalDoc(page, decision))) return unavailable();
    }

    for (let offset = 0; offset < selectedEventIds.length; offset += EVENT_DOMAIN_CHUNK) {
      const chunkIds = selectedEventIds.slice(offset, offset + EVENT_DOMAIN_CHUNK);
      // `timelineSelection` with `currentVersionsOnly: true` already verified
      // LIVE_PREDICATE and currentVersionSql in this same pinned read snapshot.
      const sources = currentQuotedSourcesBatch(ctx.db, chunkIds);
      if (sources.size === 0) continue;
      const chunkSources: QuotedSource[] = [];
      for (let i = 0; i < chunkIds.length; i += 1) {
        const source = sources.get(chunkIds[i]!);
        if (source !== undefined && source.observed_at !== undefined) chunkSources.push(source);
      }
      if (chunkSources.length === 0) continue;
      const decisions = authorizeEventsBatch(scoped, grant, chunkSources, grantOf);
      for (let i = 0; i < chunkSources.length; i += 1) {
        const source = chunkSources[i]!;
        const decision = decisions.get(source.event_id);
        if (decision === undefined || !decision.allow) continue;
        if (!appendDoc(eventToRetrievalDoc(source, decision.sensitivity, source.observed_at!))) {
          return unavailable();
        }
      }
    }

    return finish({ documents, options: { ...options }, grant, bounds, partial, unavailable: false });
  }));
}

/** Batch-verify nominated semantic identities against the pre-await authorized domain. */
export function filterCurrentSemanticNominations(
  ctx: ServeContext,
  index: CanonIndex,
  domain: RetrievalDomain | undefined,
  ids: readonly string[],
  readAccess?: CanonReadAccess,
  grantOf?: SourceGrantLookup,
): Set<string> {
  const verified = new Set<string>();
  if (domain === undefined || ids.length === 0) return verified;

  const pageCandidates: { id: string; page: CanonPage; expected: RetrievalDocumentScope }[] = [];
  const eventCandidates: { id: string; eventId: string; expected: RetrievalDocumentScope }[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < ids.length; i += 1) {
    const id = ids[i]!;
    if (seen.has(id)) continue;
    seen.add(id);
    const expected = expectedDocumentScope(domain, id);
    if (expected === undefined) continue;
    if (id.startsWith("page:")) {
      const page = index.byId.get(id.slice(5));
      if (page !== undefined && eligible(page)) pageCandidates.push({ id, page, expected });
    } else if (id.startsWith("event:")) {
      eventCandidates.push({ id, eventId: id.slice(6), expected });
    }
  }

  if (pageCandidates.length > 0 && readAccess?.prefetchPaths !== undefined) {
    readAccess.prefetchPaths(pageCandidates.map((entry) => entry.page.relPath));
  }
  for (let i = 0; i < pageCandidates.length; i += 1) {
    const { id, page, expected } = pageCandidates[i]!;
    const decision = pageDecision(index, domain.grant, page, readAccess);
    if (!decision.allow) continue;
    const doc = pageToRetrievalDoc(page, decision);
    if (releasable(ctx, doc, domain.bounds) && sameDocumentScope(retrievalDocumentScope(doc), expected)) {
      verified.add(id);
    }
  }

  if (eventCandidates.length > 0) {
    const lookup = grantOf ?? createSourceGrantLookup(ctx.db);
    const bareIds = eventCandidates.map((entry) => entry.eventId);
    const currentSet = currentVersionsBatch(ctx.db, bareIds, versionScopeOf(ctx, domain.grant));
    const currentIds = bareIds.filter((eventId) => currentSet.has(eventId));
    if (currentIds.length > 0) {
      const sources = currentQuotedSourcesBatch(ctx.db, currentIds);
      const decisions = sources.size > 0
        ? authorizeEventsBatch(ctx, domain.grant, [...sources.values()], lookup)
        : new Map();
      for (let i = 0; i < eventCandidates.length; i += 1) {
        const { id, eventId, expected } = eventCandidates[i]!;
        if (!currentSet.has(eventId)) continue;
        const source = sources.get(eventId);
        if (source === undefined || source.observed_at === undefined) continue;
        const decision = decisions.get(eventId);
        if (decision === undefined || !decision.allow) continue;
        const doc = eventToRetrievalDoc(source, decision.sensitivity, source.observed_at);
        if (releasable(ctx, doc, domain.bounds) && sameDocumentScope(retrievalDocumentScope(doc), expected)) {
          verified.add(id);
        }
      }
    }
  }

  return verified;
}

/** The pre-await semantic permission never transfers to changed current bytes. */
export function currentSemanticNomination(
  ctx: ServeContext,
  index: CanonIndex,
  domain: RetrievalDomain | undefined,
  id: string,
  readAccess?: CanonReadAccess,
  grantOf?: SourceGrantLookup,
): boolean {
  if (!domain) return false;
  const expected = expectedDocumentScope(domain, id);
  if (!expected) return false;
  const doc = currentDocument(ctx, index, domain.grant, id, readAccess, grantOf);
  return doc !== null && releasable(ctx, doc, domain.bounds) && sameDocumentScope(retrievalDocumentScope(doc), expected);
}

/** Rank and diagnostics depend on the complete authorized candidate domain. */
export function retrievalDomainCurrent(ctx: ServeContext, domain: RetrievalDomain): boolean {
  const current = collectRetrievalDomain(ctx, domain.options, domain.bounds);
  if (current.partial !== domain.partial || current.unavailable !== domain.unavailable) return false;
  if (current.documents.length !== domain.documents.length) return false;
  for (let i = 0; i < current.documents.length; i += 1) {
    if (!sameDocumentScope(current.documents[i]!, domain.documents[i]!)) return false;
  }
  return true;
}
