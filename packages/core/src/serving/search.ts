import { filterCurrentSemanticNominations } from "./retrieval-domain";
import { normalizeReadArgs, type SearchArgsV2 } from "./v2/read-input";
import { searchableText, servedTextMatcher } from "./search-match";
import type { Database } from "bun:sqlite";
import { denyClassesOf } from "../agents";
import { cachedSearchCanonScope, visibleCanonStamp, visibleIndexDegraded, visibleLedgerIndexMissing } from "./index-health";
import type { AuditDenial, AuditItem, Grant, Sensitivity } from "../agents";
import { canonReadGeneration } from "../canon/write-intent";
import { MAX_RETRIEVAL_LIMIT } from "../contracts/retrieval";
import { purgeReadEpoch } from "../derived-holds";
import { tableExists } from "../ledger/schema";
import { sourcePolicyEpoch, type SourceGrantLookup } from "../ledger/source-grants";
import { requireCeiling } from "../query/sql";
import { bareRetrievalId } from "../retrieval/ids";
import { NO_MATCH_LABEL, RELAXED_LABEL, searchAuditCandidates } from "../search/query";
import type { SearchHit, SearchOptions } from "../search/query";
import { stringArray, type CanonPage } from "../vault/pages";
import {
  enumOf,
  flag,
  idList,
  mediaTypeFilter,
  modalityFilter,
  resolvedSubjectIdentifier,
  limit,
  rfc3339,
  scopedSubjects,
  scopedTypes,
  scopedWindow,
  text,
  threadIdentifier,
} from "./arguments";
import {
  findAttachmentSearchMatches,
  optionalFlag,
  searchableAttachmentText,
  sourceMatchesMultimodalFilters,
} from "./attachments";
import type { AttachmentModality } from "../retrieval/attachments";
import { registerServingCacheTrimmer } from "./cache-registry";
import { canonChunk, createPageReadAccess, eligible, excerptOf, ledgerSearchCanon, loadCanon, ownerDbStampState, pageDecision } from "./canon";
import type { CanonIndex, CanonReadAccess } from "./canon";
import { CanonAccessPhase } from "./canon-access";
import { CanonicalQuoteCollector, eventsCitedByPages } from "./dedupe";
import type { QuotedSource } from "./ledger";
import { claimsEpoch } from "./epoch";
import { auditArguments, gateAsync } from "./gate";
import type { Served } from "./gate";
import {
  authorizeEventsBatch,
  createSourceGrantLookup,
  currentQuotedSourcesBatch,
  currentVersionsBatch,
  ownerCannotHaveDeniedEvents,
  quotedChunk,
  readServableEvents,
  WITHHELD_SCAN_BOUND,
} from "./ledger";
import { isQuestionQuery } from "../search/relax";
import { ServeError } from "./types";
import type { CanonChunk, QuotedChunk, ServeContext, ResponseContract, ResponseEnvelope } from "./types";
import { ENVELOPE_SCHEMA, ENVELOPE_V2_SCHEMA } from "./types";
import { retrievalCandidates } from "./retrieval";
import { attachSubjectLabels, canonSubjects, projectSubjectLabels } from "./subject-labels";

const SEARCH_SCOPES = ["canon", "ledger", "all"] as const;

const MAX_QUERY_CHARS = 512;
const MAX_SCOPE_IDS = 16;
const MAX_LIMIT = 50;
const DEFAULT_LIMIT = 20;
/** Code points of captured text a ledger hit carries unless the caller asks for `full_text`. */
const LEDGER_EXCERPT = 600;
/** Identity sample kept while paging; matches the serving audit row bound. */
const SEARCH_WITHHELD_CAP = 200;
/** Mirrors `MAX_SUBJECTS` in `subject-labels.ts` so overflow behavior stays exact. */
const SUBJECT_LABEL_MAX_SUBJECTS = 50;

let ownerIdentityLabelCache = new WeakMap<Database, { stamp: string; hasLabels: boolean }>();
let ownerNonStandardSearchSensCache = new WeakMap<Database, { stamp: string; byScope: Map<string, boolean> }>();
registerServingCacheTrimmer(() => {
  ownerIdentityLabelCache = new WeakMap();
  ownerNonStandardSearchSensCache = new WeakMap();
});

/**
 * Owner-only fast check: false only when `claims` exists and holds zero live
 * `identity.display_name` / `identity.handle_on` claims under the current DB stamp.
 * Never used for scoped agents so hidden mutations cannot affect their work counters.
 */
function ownerHasIdentityLabelClaims(db: Database): boolean {
  const state = ownerDbStampState(db, true);
  const stamp = state.stamp;
  if (stamp !== null) {
    const cached = ownerIdentityLabelCache.get(db);
    if (cached !== undefined && cached.stamp === stamp) return cached.hasLabels;
  }
  let hasLabels = true;
  if (tableExists(db, "claims")) {
    try {
      hasLabels =
        db
          .query(
            "SELECT 1 FROM claims WHERE status = 'live' AND predicate IN ('identity.display_name','identity.handle_on') LIMIT 1",
          )
          .get() !== null;
    } catch {
      hasLabels = true;
    }
  }
  if (stamp !== null && state.cacheable) ownerIdentityLabelCache.set(db, { stamp, hasLabels });
  return hasLabels;
}

/**
 * Owner-only fast check: true if `search_documents` may contain rows in `scope`
 * excluded by a `"private"` ceiling (`sensitivity NOT IN ('public', 'personal', 'private')`).
 * Never used for scoped agents.
 */
function ownerHasNonStandardSearchSensitivity(db: Database, scope: (typeof SEARCH_SCOPES)[number]): boolean {
  const state = ownerDbStampState(db, true);
  const stamp = state.stamp;
  if (stamp !== null) {
    const cached = ownerNonStandardSearchSensCache.get(db);
    if (cached !== undefined && cached.stamp === stamp) {
      const hit = cached.byScope.get(scope);
      if (hit !== undefined) return hit;
    }
  }
  let hasNonStandard = true;
  if (tableExists(db, "search_documents")) {
    try {
      const sql =
        scope === "all"
          ? "SELECT 1 FROM search_documents WHERE sensitivity NOT IN ('public', 'personal', 'private') LIMIT 1"
          : "SELECT 1 FROM search_documents WHERE scope = ? AND sensitivity NOT IN ('public', 'personal', 'private') LIMIT 1";
      hasNonStandard = (scope === "all" ? db.query(sql).get() : db.query(sql).get(scope)) !== null;
    } catch {
      hasNonStandard = true;
    }
  }
  if (stamp !== null && state.cacheable) {
    let entry = ownerNonStandardSearchSensCache.get(db);
    if (entry === undefined || entry.stamp !== stamp) {
      entry = { stamp, byScope: new Map() };
      ownerNonStandardSearchSensCache.set(db, entry);
    }
    entry.byScope.set(scope, hasNonStandard);
  }
  return hasNonStandard;
}

function batchedCanonSubjects(
  index: CanonIndex,
  canon: readonly CanonChunk[],
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (canon.length === 0) return out;
  const subjectByPageId = new Map<string, { rel_path: string; last_hash: string; subject_key: string | null }>();
  if (tableExists(index.sourceContext.db, "page_index")) {
    const ids = canon.map((chunk) => chunk.page_id);
    const rows = index.sourceContext.db
      .query<{ page_id: string; rel_path: string; last_hash: string; subject_key: string | null }, [string]>(
        "SELECT page_id, rel_path, last_hash, subject_key FROM page_index WHERE page_id IN (SELECT value FROM json_each(?))",
      )
      .all(JSON.stringify(ids));
    for (const row of rows) subjectByPageId.set(row.page_id, row);
  }
  for (const chunk of canon) {
    const page = index.byId.get(chunk.page_id)!;
    const row = subjectByPageId.get(page.id);
    const matchedSubject =
      row !== undefined && row.rel_path === page.relPath && row.last_hash === page.contentHash && row.subject_key
        ? row.subject_key
        : null;
    const base = stringArray(page.data["subjects"]);
    out.set(chunk.page_id, matchedSubject === null ? [...new Set(base)] : [...new Set([...base, matchedSubject])]);
  }
  return out;
}

export interface SearchArgs {
  query: string;
  scope?: (typeof SEARCH_SCOPES)[number];
  limit?: number;
  types?: string[];
  subjects?: string[];
  since?: string;
  until?: string;
  /** Return whole captured records instead of a bounded excerpt. */
  full_text?: boolean;
  /** Restrict ledger results to events with (`true`) or without (`false`) attachments. */
  has_attachments?: boolean;
  /** Restrict ledger results to events carrying an attachment matching this MIME type or prefix (e.g. `image/`, `application/pdf`). */
  media_type?: string;
  /** Restrict ledger results to events carrying an attachment of this multimodal category. */
  modality?: AttachmentModality;
  /** Restrict ledger results to events inside this exact thread/conversation/channel. */
  thread_id?: string;
}

interface SearchMultimodalFilter {
  has_attachments?: boolean;
  media_type?: string;
  modality?: AttachmentModality;
  thread_id?: string;
}

type AdmittedCanon = {
  page: CanonPage;
  decision: Extract<ReturnType<typeof pageDecision>, { allow: true }>;
};

type AdmittedQuote = {
  event_id: string;
  source: QuotedSource;
  sensitivity: Sensitivity;
};

interface Classification {
  canon: AdmittedCanon[];
  quoted: AdmittedQuote[];
  withheld: AuditDenial[];
}

/**
 * Classifies one pass of identities using batched ledger authorization and
 * shared page-read access. Candidate text is never redacted or chunked until
 * final limit selection, so discarded candidates neither spend redaction CPU
 * nor charge redaction counts to the response.
 */
function classify(
  db: Database,
  index: CanonIndex,
  grant: Grant,
  hits: Pick<SearchHit, "doc_id" | "scope">[],
  seen: Set<string>,
  fullText: boolean,
  readAccess: CanonReadAccess,
  grantOf: SourceGrantLookup,
  matches?: ReturnType<typeof servedTextMatcher>["matches"],
  verifiedSemantic?: ReadonlySet<string>,
  withheldOnly = false,
  multimodal?: SearchMultimodalFilter,
): Classification {
  const result: Classification = { canon: [], quoted: [], withheld: [] };
  const pageSeen = new Set<string>();
  const unseenHits: Pick<SearchHit, "doc_id" | "scope">[] = [];
  const ledgerBareIds: string[] = [];
  const canonPathsToPrefetch: string[] = [];

  for (const hit of hits) {
    if (seen.has(hit.doc_id) || pageSeen.has(hit.doc_id)) continue;
    pageSeen.add(hit.doc_id);
    unseenHits.push(hit);
    if (hit.scope === "canon") {
      if (readAccess.prefetchPaths !== undefined) {
        const page = index.byId.get(bareRetrievalId(hit.doc_id));
        if (page !== undefined && eligible(page)) canonPathsToPrefetch.push(page.relPath);
      }
    } else {
      ledgerBareIds.push(bareRetrievalId(hit.doc_id));
    }
  }
  if (canonPathsToPrefetch.length > 0) {
    readAccess.prefetchPaths!(canonPathsToPrefetch);
  }

  const versionScope = {
    ceiling: requireCeiling(grant.ceiling),
    ...(grant.types === null ? {} : { types: grant.types }),
    ...(grant.subjects === null ? {} : { subjects: grant.subjects }),
    ...(grant.since === null ? {} : { since: grant.since }),
    ...(grant.until === null ? {} : { until: grant.until }),
    source: {
      owner: index.sourceContext.principal.kind === "owner",
      purpose: index.sourceContext.sourcePurpose ?? "recall",
      deny_classes: denyClassesOf(grant),
    },
  };

  if (withheldOnly) {
    // Only denied events matter in withheld-only scans; avoid fetching event
    // text and only check `currentVersionsBatch` on events that are actually denied.
    const metadataMap = ledgerBareIds.length > 0 ? readServableEvents(db, ledgerBareIds) : new Map();
    const metadataList = [...new Set(ledgerBareIds)]
      .map((id) => metadataMap.get(id))
      .filter((item): item is NonNullable<typeof item> => item !== undefined);
    const decisions = authorizeEventsBatch(index.sourceContext, grant, metadataList, grantOf);
    const deniedLedgerIds: string[] = [];
    for (const id of ledgerBareIds) {
      const decision = decisions.get(id);
      if (decision !== undefined && !decision.allow) deniedLedgerIds.push(id);
    }
    const deniedCurrent = deniedLedgerIds.length > 0
      ? currentVersionsBatch(db, deniedLedgerIds, versionScope)
      : new Set<string>();

    for (const hit of unseenHits) {
      if (hit.scope === "canon") {
        const page = index.byId.get(bareRetrievalId(hit.doc_id));
        if (page === undefined || !eligible(page)) continue;
        const decision = pageDecision(index, grant, page, readAccess);
        if (!decision.allow) {
          result.withheld.push({ id: page.id, reason: decision.reason });
        } else {
          seen.add(hit.doc_id);
        }
        continue;
      }
      const bareId = bareRetrievalId(hit.doc_id);
      const decision = decisions.get(bareId);
      if (decision === undefined) continue;
      if (!decision.allow) {
        if (deniedCurrent.has(bareId)) {
          result.withheld.push({ id: bareId, reason: decision.reason });
        }
      } else {
        seen.add(hit.doc_id);
      }
    }
    return result;
  }

  const currentSet = ledgerBareIds.length > 0 ? currentVersionsBatch(db, ledgerBareIds, versionScope) : new Set<string>();
  const currentIds = ledgerBareIds.filter((id) => currentSet.has(id));
  const sources = currentIds.length > 0 ? currentQuotedSourcesBatch(db, currentIds) : new Map<string, QuotedSource>();
  const decisions = sources.size > 0
    ? authorizeEventsBatch(index.sourceContext, grant, [...sources.values()], grantOf)
    : new Map();

  for (const hit of unseenHits) {
    if (hit.scope === "canon") {
      const page = index.byId.get(bareRetrievalId(hit.doc_id));
      // A stale index row is not a denial: the page is simply gone.
      if (page === undefined || !eligible(page)) continue;
      const decision = pageDecision(index, grant, page, readAccess);
      if (!decision.allow) {
        result.withheld.push({ id: page.id, reason: decision.reason });
        continue;
      }
      if (matches !== undefined && verifiedSemantic?.has(hit.doc_id) !== true && !matches(
        searchableText(typeof page.data["title"] === "string" ? page.data["title"] : "", undefined, index.sourceContext.servingSecrets),
        searchableText(page.body, LEDGER_EXCERPT, index.sourceContext.servingSecrets),
      )) continue;
      seen.add(hit.doc_id);
      result.canon.push({ page, decision });
      continue;
    }

    // An earlier version of an edited record is evidence, not a current answer.
    const bareId = bareRetrievalId(hit.doc_id);
    if (!currentSet.has(bareId)) continue;
    const quoted = sources.get(bareId);
    if (quoted === undefined) continue;
    const decision = decisions.get(bareId);
    if (decision === undefined || !decision.allow) {
      if (decision !== undefined) result.withheld.push({ id: quoted.event_id, reason: decision.reason });
      continue;
    }
    if (multimodal !== undefined && !sourceMatchesMultimodalFilters(quoted, multimodal, index.sourceContext)) continue;
    if (
      matches !== undefined &&
      verifiedSemantic?.has(hit.doc_id) !== true &&
      !matches(
        searchableAttachmentText(quoted, index.sourceContext),
        searchableText(quoted.text, fullText ? undefined : LEDGER_EXCERPT, index.sourceContext.servingSecrets),
      )
    ) continue;
    seen.add(hit.doc_id);
    result.quoted.push({ event_id: quoted.event_id, source: quoted, sensitivity: decision.sensitivity });
  }

  return result;
}

function authorizedCount(result: Classification): number {
  return result.canon.length + result.quoted.length;
}

function absorbClassification(
  into: Classification,
  from: Classification,
  collector: CanonicalQuoteCollector<AdmittedQuote>,
): void {
  for (const entry of from.canon) {
    if (authorizedCount(into) >= MAX_RETRIEVAL_LIMIT) break;
    into.canon.push(entry);
  }
  for (const entry of from.quoted) {
    collector.admit(
      entry.source,
      entry,
      into.quoted,
      Math.max(0, MAX_RETRIEVAL_LIMIT - into.canon.length),
    );
  }
  const room = SEARCH_WITHHELD_CAP - into.withheld.length;
  if (room > 0) into.withheld.push(...from.withheld.slice(0, room));
}

function boundedQuote(chunk: QuotedChunk, fullText: boolean, ctx: ServeContext): QuotedChunk {
  if (fullText) return chunk;
  const { excerpt, truncated } = excerptOf(chunk.text, LEDGER_EXCERPT, ctx);
  return truncated ? { ...chunk, text: excerpt, truncated: true } : chunk;
}

interface SearchReadSnapshot {
  generation: number;
  sourceEpoch: number;
  purgeEpoch: number;
  memoryEpoch: number;
}

function snapshotSearchRead(ctx: ServeContext, generation: number): SearchReadSnapshot {
  return {
    generation,
    sourceEpoch: sourcePolicyEpoch(ctx.db),
    purgeEpoch: purgeReadEpoch(ctx.db),
    memoryEpoch: claimsEpoch(ctx.db),
  };
}

function assertSearchRead(ctx: ServeContext, snapshot: SearchReadSnapshot): void {
  if (canonReadGeneration(ctx.db) !== snapshot.generation) {
    throw new ServeError("held", "canon changed during request; retry");
  }
  if (purgeReadEpoch(ctx.db) !== snapshot.purgeEpoch) {
    throw new ServeError("held", "canon unavailable during purge recovery");
  }
  if (sourcePolicyEpoch(ctx.db) !== snapshot.sourceEpoch) {
    throw new ServeError("error", "source authorization changed during request; retry");
  }
  if (claimsEpoch(ctx.db) !== snapshot.memoryEpoch) {
    throw new ServeError("error", "memory changed during request; retry");
  }
}

export interface SearchData {
  degraded: string[];
  /**
   * Present when the query was relaxed: the share of its content words each
   * served page or capture holds, keyed by page id or event id. A caller that
   * wants a stricter answer than the built-in floor thresholds it.
   */
  coverage?: Record<string, number>;
}

// A composed recall can await a model after search has sealed its own
// envelope. Carry the exact page images in-process, before the V2 wire
// projection replaces page IDs with opaque references.
const recallImages = Symbol("recall pages");
type RecallContext = ServeContext & { [recallImages]?: Map<string, string> };

export function observeRecallSearch(ctx: ServeContext): {
  context: ServeContext;
  check: (count: number, remote?: readonly CanonChunk[]) => void;
} {
  const images = new Map<string, string>();
  const context: RecallContext = { ...ctx, [recallImages]: images };
  const changed = () => new ServeError("held", "canon changed during recall. Retry the request");
  return {
    context,
    check(count, remote) {
      if (count === 0) return;
      if (remote ? ctx.principal.kind !== "owner" || remote.length !== count : images.size !== count) throw changed();
      const index = loadCanon({ ...ctx, requestCanon: new Map() }, { read_only: true });
      const grant = ctx.principal.grant;
      const access = createPageReadAccess(index, grant);
      const current = (path: string) => {
        const page = index.byPath.get(path);
        if (!page || !eligible(page)) throw changed();
        const decision = pageDecision(index, grant, page, access);
        if (!decision.allow) throw changed();
        return { page, decision };
      };
      if (remote) {
        // The running daemon supplies V1 owner chunks, with no private
        // image witness. Reproduce the fields used for recall locally.
        for (const prior of remote) {
          const { page, decision } = current(prior.path);
          const { excerpt, truncated } = excerptOf(page.body, LEDGER_EXCERPT, index.sourceContext);
          const now = canonChunk(index, page, decision, excerpt, truncated, true);
          if (now.page_id !== prior.page_id || now.title !== prior.title || now.excerpt !== prior.excerpt ||
              now.sensitivity !== prior.sensitivity || now.taint !== prior.taint || now.authority !== prior.authority ||
              JSON.stringify(now.sources) !== JSON.stringify(prior.sources)) throw changed();
        }
      } else {
        for (const [path, hash] of images) if (current(path).page.contentHash !== hash) throw changed();
      }
    },
  };
}

export async function serveSearch<C extends ResponseContract = typeof ENVELOPE_SCHEMA>(
  ctx: ServeContext,
  args: SearchArgs | SearchArgsV2,
  contract: C = ENVELOPE_SCHEMA as C,
): Promise<ResponseEnvelope<SearchData, C, { gaps: readonly import("../contracts/scoped-tools").ReadGap[] }>> {
  return gateAsync(ctx, "search", auditArguments(args), async ({ ctx, at }): Promise<Served<SearchData>> => {
    const normalized = normalizeReadArgs(ctx, "search", args, contract);
    ctx = normalized.ctx;
    const request = normalized.args as unknown as SearchArgs;
    const grant = ctx.principal.grant;
    const query = text("query", request.query, MAX_QUERY_CHARS);
    const scope =
      request.scope === undefined
        ? "canon"
        : enumOf("scope", request.scope, SEARCH_SCOPES);
    const rows = limit("limit", request.limit, MAX_LIMIT, DEFAULT_LIMIT);
    const fullText = flag("full_text", request.full_text);
    const hasAttachments = optionalFlag("has_attachments", request.has_attachments);
    const mediaType = request.media_type === undefined ? undefined : mediaTypeFilter("media_type", request.media_type);
    const modality = request.modality === undefined ? undefined : modalityFilter("modality", request.modality);
    const threadId = request.thread_id === undefined ? undefined : threadIdentifier("thread_id", request.thread_id);
    if (hasAttachments === false && (mediaType !== undefined || modality !== undefined)) {
      throw new ServeError(
        "invalid_arguments",
        "invalid arguments: has_attachments: false cannot be combined with media_type or modality",
      );
    }
    const ledgerOnlyFilter =
      hasAttachments === true ||
      mediaType !== undefined ||
      modality !== undefined ||
      threadId !== undefined;
    const multimodalFilter: SearchMultimodalFilter | undefined =
      hasAttachments !== undefined || mediaType !== undefined || modality !== undefined || threadId !== undefined
        ? {
            ...(hasAttachments === undefined ? {} : { has_attachments: hasAttachments }),
            ...(mediaType === undefined ? {} : { media_type: mediaType }),
            ...(modality === undefined ? {} : { modality }),
            ...(threadId === undefined ? {} : { thread_id: threadId }),
          }
        : undefined;
    const types = scopedTypes(
      grant,
      request.types === undefined
        ? undefined
        : idList("types", request.types, MAX_SCOPE_IDS),
    );
    const subjects = scopedSubjects(
      grant,
      request.subjects === undefined
        ? undefined
        : idList("subjects", request.subjects, MAX_SCOPE_IDS, contract === ENVELOPE_V2_SCHEMA ? resolvedSubjectIdentifier : undefined),
    );
    const window = scopedWindow(
      grant,
      request.since === undefined ? undefined : rfc3339("since", request.since),
      request.until === undefined ? undefined : rfc3339("until", request.until),
    );

    if (ledgerOnlyFilter && scope === "canon") {
      return {
        canon: [],
        quoted: [],
        withheld: [],
        authorization: { pages: [], events: [] },
      };
    }
    const effectiveScope = ledgerOnlyFilter ? "ledger" : scope;

    const base: Omit<SearchOptions, "ceiling"> = {
      ...(ctx.selection === undefined ? {} : { selection: ctx.selection }),
      scope: effectiveScope,
      limit: rows,
      ...(types === undefined ? {} : { types }),
      ...(subjects === undefined ? {} : { subjects }),
      ...window,
    };

    const matcher =
      ctx.principal.kind === "owner" && (ctx.servingSecrets?.length ?? 0) === 0
        ? undefined
        : servedTextMatcher(query);
    try {
      const nominated = await retrievalCandidates(ctx, query, { ...base, ceiling: grant.ceiling }, { canon: LEDGER_EXCERPT, ...(fullText ? {} : { event: LEDGER_EXCERPT }) });
      // Re-read current canon and evidence only after the engine finishes.
      const deferOwnerScope = ctx.principal.kind === "owner" && ctx.selection === undefined;
      const index = effectiveScope === "ledger" ? ledgerSearchCanon(ctx) : loadCanon(ctx, deferOwnerScope ? { read_only: true } : {});
      // Ledger documents have an empty path. Only pages can be held by path.
      if (effectiveScope !== "ledger") base.excludePaths = [...index.holds];
      const seen = new Set<string>();
      const narrowed = { ...grant, ...(types === undefined ? {} : { types }), ...(subjects === undefined ? {} : { subjects }), ...(window.since === undefined ? {} : { since: window.since }), ...(window.until === undefined ? {} : { until: window.until }) };
      const access = new CanonAccessPhase(index, narrowed);
      const grantOf = createSourceGrantLookup(ctx.db);
      const readAccess = createPageReadAccess(index, narrowed, grantOf);
      const classified: Classification = { canon: [], quoted: [], withheld: [] };
      const quoteCollector = new CanonicalQuoteCollector<AdmittedQuote>();
      // Owner fast-path: skip pre-validating every canon page in the vault before FTS5
      // ranking. Every returned hit still runs full cryptographic `classify`/`pageDecision`,
      // and question queries that hit only denied candidates fall back to the scoped pass
      // so query-relaxation semantics stay identical. Scoped agents always pre-filter canon
      // scope for non-interference.
      let canonIds: string[] | undefined;
      let canonPaths: string[] | undefined;
      let canonStamp: string | null;
      if (effectiveScope === "ledger") {
        // Do not turn an event lookup into an authorization pass over every
        // page. The lexical floor and provider kinds are restricted to events.
        if (!deferOwnerScope) {
          canonIds = [];
          canonPaths = [];
        }
        canonStamp = null;
      } else if (deferOwnerScope) {
        canonIds = undefined;
        canonPaths = undefined;
        canonStamp = visibleCanonStamp(ctx, narrowed, index, true);
      } else {
        const scopedCanon = cachedSearchCanonScope(index, narrowed, access);
        canonIds = scopedCanon.canonIds;
        canonPaths = scopedCanon.canonPaths;
        canonStamp = scopedCanon.stamp;
      }
      const makeRankedOpts = (ids?: string[], paths?: string[]) => ({
        ...(ids === undefined ? {} : { canonIds: ids }),
        ...(paths === undefined ? {} : { canonPaths: paths }),
        ...base,
        limit: MAX_RETRIEVAL_LIMIT,
        ceiling: grant.ceiling,
        source: {
          owner: ctx.principal.kind === "owner",
          purpose: ctx.sourcePurpose ?? "recall",
          deny_classes: denyClassesOf(grant),
        },
      });
      let rankedOpts = makeRankedOpts(canonIds, canonPaths);
      const degraded = new Set<string>();
      const coverage = new Map<string, number>();
      let read: SearchReadSnapshot | null = null;
      const rankedSeen = new Set<string>();
      let rankedExhausted = false;
      const runRankedLoop = (): void => {
        rankedSeen.clear();
        rankedExhausted = false;
        let offset = 0;
        let previousPage = "";
        // Page the same rank order until MAX_RETRIEVAL_LIMIT authorized hits or the
        // real end. FTS provenance is not an authorization predicate.
        while (true) {
          if (read !== null && offset > 0) assertSearchRead(ctx, read);
          const ranked = searchAuditCandidates(ctx.db, query, {
            ...rankedOpts,
            ...(offset === 0 ? {} : { offset }),
          });
          for (const reason of ranked.degraded) if (!reason.startsWith("index-")) degraded.add(reason);
          for (const candidate of ranked.candidates) if (candidate.coverage !== undefined) coverage.set(bareRetrievalId(candidate.doc_id), candidate.coverage);
          if (ranked.candidates.length === 0) {
            rankedExhausted = true;
            break;
          }
          const pageKey = ranked.candidates.map((hit) => hit.doc_id).join("\0");
          if (pageKey === previousPage) break;
          previousPage = pageKey;
          for (const candidate of ranked.candidates) rankedSeen.add(candidate.doc_id);
          absorbClassification(
            classified,
            classify(ctx.db, index, narrowed, ranked.candidates, seen, fullText, readAccess, grantOf, matcher?.matches, undefined, false, multimodalFilter),
            quoteCollector,
          );
          if (ranked.candidates.length < MAX_RETRIEVAL_LIMIT) {
            rankedExhausted = true;
            break;
          }
          if (authorizedCount(classified) >= MAX_RETRIEVAL_LIMIT) {
            break;
          }
          if (offset === 0 && contract !== ENVELOPE_V2_SCHEMA) {
            read = snapshotSearchRead(ctx, index.generation);
          }
          offset += ranked.candidates.length;
        }
      };
      runRankedLoop();
      const question = isQuestionQuery(query);
      if (effectiveScope !== "ledger" && deferOwnerScope && question && authorizedCount(classified) === 0 && classified.withheld.length > 0) {
        const scopedCanon = cachedSearchCanonScope(index, narrowed, access);
        canonIds = scopedCanon.canonIds;
        canonPaths = scopedCanon.canonPaths;
        canonStamp = scopedCanon.stamp;
        rankedOpts = makeRankedOpts(canonIds, canonPaths);
        seen.clear();
        degraded.clear();
        coverage.clear();
        runRankedLoop();
      }
      if (!question) {
      const verifiedSemantic = nominated.semantic === undefined
        ? undefined
        : filterCurrentSemanticNominations(ctx, index, nominated.semantic, nominated.ids, readAccess, grantOf);
      absorbClassification(
        classified,
        classify(
          ctx.db,
          index,
          narrowed,
          (verifiedSemantic === undefined ? nominated.ids : nominated.ids.filter(id => verifiedSemantic.has(id))).map((doc_id) => ({
            doc_id,
            scope: doc_id.startsWith("page:") ? "canon" : "ledger",
          } as const)),
          seen,
          fullText,
          readAccess,
          grantOf,
          matcher?.matches,
          verifiedSemantic,
          false,
          multimodalFilter,
        ),
        quoteCollector,
      );
      // Preserve nomination deduplication, including denied nominations. Ranked
      // pages retain only admitted identities; an arbitrary denied prefix must
      // not accumulate in the cross-page set. Each page has its own bounded set.
      for (const id of nominated.ids) seen.add(id);
      }
      if (effectiveScope !== "canon" && hasAttachments !== false && authorizedCount(classified) < MAX_RETRIEVAL_LIMIT) {
        const attachmentRecall = findAttachmentSearchMatches(ctx, narrowed, {
          query,
          fullText,
          excerptChars: LEDGER_EXCERPT,
          ...(subjects === undefined ? {} : { subjects }),
          ...(types === undefined ? {} : { types }),
          ...(window.since === undefined ? {} : { since: window.since }),
          ...(window.until === undefined ? {} : { until: window.until }),
          ...(mediaType === undefined ? {} : { media_type: mediaType }),
          ...(modality === undefined ? {} : { modality }),
          ...(threadId === undefined ? {} : { thread_id: threadId }),
          limit: Math.max(rows, MAX_RETRIEVAL_LIMIT - authorizedCount(classified)),
          grantOf,
        });
        const freshQuoted: AdmittedQuote[] = [];
        for (const hit of attachmentRecall.matches) {
          const docId = `event:${hit.source.event_id}`;
          if (seen.has(docId)) continue;
          seen.add(docId);
          freshQuoted.push({ event_id: hit.source.event_id, source: hit.source, sensitivity: hit.sensitivity });
        }
        if (freshQuoted.length > 0 || attachmentRecall.withheld.length > 0) {
          absorbClassification(
            classified,
            { canon: [], quoted: freshQuoted, withheld: attachmentRecall.withheld },
            quoteCollector,
          );
        }
      }
      // Permission denials remain owner audit data, outside the visible rank window.
      if (ctx.principal.kind === "owner") {
        let skipWithheldScan = false;
        if (classified.withheld.length === 0) {
          if (canonIds !== undefined) {
            const allEligibleCanonAdmitted =
              effectiveScope === "ledger" ||
              (() => {
                const canonIdSet = new Set(canonIds);
                return index.pages.every((page) => !eligible(page) || canonIdSet.has(`page:${page.id}`));
              })();
            skipWithheldScan =
              allEligibleCanonAdmitted &&
              (effectiveScope === "canon" || ownerCannotHaveDeniedEvents(ctx, narrowed, grantOf));
          } else if (
            deferOwnerScope &&
            rankedExhausted &&
            narrowed.ceiling === "private" &&
            !ownerHasNonStandardSearchSensitivity(ctx.db, effectiveScope)
          ) {
            // `runRankedLoop` already exhausted the entire ranked result set under the same
            // filters except `ceiling: "private"`, and no indexed row in `scope` can be excluded
            // by that ceiling (plus no ledger event can be denied when ledger is in scope).
            skipWithheldScan =
              effectiveScope === "canon" || ownerCannotHaveDeniedEvents(ctx, narrowed, grantOf);
          }
        }
        if (!skipWithheldScan) {
          // One statement ranks every window of the bounded scan. Exclude doc_ids
          // already classified by `runRankedLoop` so deferred owner scope never
          // double-counts denials while still catching unhinted rows excluded by ceiling.
          const scanned = searchAuditCandidates(ctx.db, query, { ...base, limit: MAX_RETRIEVAL_LIMIT, source: rankedOpts.source, windows: WITHHELD_SCAN_BOUND / MAX_RETRIEVAL_LIMIT }).candidates;
          if (readAccess.prefetchPaths !== undefined) {
            const unseenCanonPaths: string[] = [];
            for (const hit of scanned) {
              if (hit.scope !== "canon") continue;
              if (deferOwnerScope && canonIds === undefined && rankedSeen.has(hit.doc_id)) continue;
              if (seen.has(hit.doc_id)) continue;
              const page = index.byId.get(bareRetrievalId(hit.doc_id));
              if (page !== undefined && eligible(page)) unseenCanonPaths.push(page.relPath);
            }
            if (unseenCanonPaths.length > 0) readAccess.prefetchPaths(unseenCanonPaths);
          }
          for (let skipped = 0; skipped < WITHHELD_SCAN_BOUND; skipped += MAX_RETRIEVAL_LIMIT) {
            const sample = scanned.slice(skipped, skipped + MAX_RETRIEVAL_LIMIT);
            const unseen = deferOwnerScope && canonIds === undefined
              ? sample.filter((hit) => !rankedSeen.has(hit.doc_id))
              : sample;
            const denied = unseen.length === 0
              ? []
              : classify(ctx.db, index, narrowed, unseen, seen, fullText, readAccess, grantOf, matcher?.matches, undefined, true).withheld;
            const room = SEARCH_WITHHELD_CAP - classified.withheld.length;
            if (room > 0) classified.withheld.push(...denied.slice(0, room));
            if (sample.length < MAX_RETRIEVAL_LIMIT) break;
            if (skipped + sample.length >= WITHHELD_SCAN_BOUND && classified.withheld.length > 0) degraded.add("scan-bound");
          }
        }
      }
      const images = (ctx as RecallContext)[recallImages];
      images?.clear();
      const canon = classified.canon.slice(0, rows).map(({ page, decision }) => {
        images?.set(page.relPath, page.contentHash);
        const { excerpt, truncated } = excerptOf(page.body, LEDGER_EXCERPT, index.sourceContext);
        return canonChunk(index, page, decision, excerpt, truncated, true);
      });
      const cited = classified.quoted.length === 0
        ? new Set<string>()
        : eventsCitedByPages(canon.flatMap(chunk => index.byId.get(chunk.page_id) ?? []), classified.quoted.map(entry => entry.event_id));
      const selectedQuotes = classified.quoted.length === 0
        ? []
        : classified.quoted.filter(entry => !cited.has(entry.event_id)).slice(0, Math.max(0, rows - canon.length));
      const quoted = selectedQuotes.map(({ source, sensitivity }) =>
        boundedQuote(quotedChunk(source, sensitivity, index.sourceContext, fullText ? source.text.length : 4096), fullText, index.sourceContext),
      );
      if (canon.length + quoted.length > 0) degraded.delete(NO_MATCH_LABEL);
      else if (question) degraded.add(NO_MATCH_LABEL);
      if ((effectiveScope !== "ledger" && visibleIndexDegraded(index, narrowed, "search", index.pages, access, canonStamp)) || (effectiveScope !== "canon" && visibleLedgerIndexMissing(ctx, narrowed))) degraded.add("index-degraded");
      const audit = new Map<string, AuditItem>();
      if (ctx.principal.kind === "owner" && ctx.selection === undefined && !ownerHasIdentityLabelClaims(ctx.db)) {
        // Each canon page can contribute at most 1 extra `subject_key` from `page_index`.
        // When the upper bound on unique subjects cannot exceed `SUBJECT_LABEL_MAX_SUBJECTS`,
        // we can skip both the `page_index` query and `projectSubjectLabels` completely.
        const rawSubjects = new Set<string>();
        for (const chunk of canon) {
          const page = index.byId.get(chunk.page_id)!;
          for (const s of stringArray(page.data["subjects"])) rawSubjects.add(s);
        }
        for (const chunk of quoted) {
          for (const s of chunk.subjects) rawSubjects.add(s);
        }
        if (rawSubjects.size + canon.length > SUBJECT_LABEL_MAX_SUBJECTS) {
          const canonicalSubjects = batchedCanonSubjects(index, canon);
          const allSubjects = new Set<string>(rawSubjects);
          for (const subjects of canonicalSubjects.values()) for (const s of subjects) allSubjects.add(s);
          if (allSubjects.size > SUBJECT_LABEL_MAX_SUBJECTS) {
            const projection = projectSubjectLabels(index, narrowed, at, [...allSubjects], canon.length + quoted.length);
            for (const chunk of [...canon, ...quoted]) {
              const subjects = "page_id" in chunk ? canonicalSubjects.get(chunk.page_id)! : chunk.subjects;
              for (const item of attachSubjectLabels(projection, chunk, subjects)) audit.set(item.id, item);
            }
            for (const reason of projection.degraded) degraded.add(reason);
          }
        }
      } else {
        const canonicalSubjects = new Map(canon.map(chunk => [chunk.page_id, canonSubjects(index, index.byId.get(chunk.page_id)!)]));
        const projection = projectSubjectLabels(index, narrowed, at, [...canonicalSubjects.values()].flat().concat(quoted.flatMap(chunk => chunk.subjects)), canon.length + quoted.length);
        for (const chunk of [...canon, ...quoted]) {
          const subjects = "page_id" in chunk ? canonicalSubjects.get(chunk.page_id)! : chunk.subjects;
          for (const item of attachSubjectLabels(projection, chunk, subjects)) audit.set(item.id, item);
        }
        for (const reason of projection.degraded) degraded.add(reason);
      }
      for (const reason of nominated.degraded) degraded.add(reason);

      // Coverage is evidence about released words, not the raw index's secrets.
      if (matcher !== undefined) {
        for (const chunk of canon) {
          const page = index.byId.get(chunk.page_id)!;
          coverage.set(chunk.page_id, matcher.coverage(searchableText(String(page.data["title"] ?? ""), undefined, ctx.servingSecrets), searchableText(page.body, LEDGER_EXCERPT, ctx.servingSecrets)));
        }
        for (const { source } of selectedQuotes) {
          coverage.set(source.event_id, matcher.coverage(searchableAttachmentText(source, ctx), searchableText(source.text, fullText ? undefined : LEDGER_EXCERPT, ctx.servingSecrets)));
        }
      }
      const scores = degraded.has(RELAXED_LABEL) ? Object.fromEntries([...canon.map(chunk => chunk.page_id), ...quoted.map(chunk => chunk.event_id)].flatMap(id => { const share = coverage.get(id); return share === undefined ? [] : [[id, share] as const]; })) : undefined;
      return {
        canon, quoted, audit_served: [...audit.values()],
        authorization: {
          ...(nominated.semantic === undefined ? {} : { retrieval: [nominated.semantic] }),
          pages: canon.map((chunk) => ({ id: chunk.page_id, hash: index.byId.get(chunk.page_id)!.contentHash, sensitivity: chunk.sensitivity })),
          events: quoted.map((chunk) => ({ id: chunk.event_id, sensitivity: chunk.sensitivity })),
        },
        withheld: classified.withheld,
        ...(degraded.size === 0 ? {} : { data: { degraded: [...degraded], ...(scores === undefined ? {} : { coverage: scores }) } }),
      };
    } finally {
      matcher?.close();
    }
  }, contract);
}
