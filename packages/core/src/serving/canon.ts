import { selectedPage } from "../query/selection";
import { boundScrubText } from "../producer/scrub";
import { resolve } from "node:path";
import type { Database } from "bun:sqlite";
import { inspectSourceGrant, sourceEventsAllowed, sourceSensitivity, sourceServingSql, type SourceGrant, type SourceGrantLookup, type SourcePurpose } from "../ledger/source-grants";
import { readLiveEvent } from "../ledger/ledger";
import { CanonAuthorityResolver, canonAuthorities } from "../canon/authority";
import { classesOfEvents } from "../ledger/event-classes";
import { classesOfPage } from "../canon/page-classes";
import { compareRfc3339 } from "../agents/time";
import { placeholders } from "../util/sql";
import { canonPageRecoveryPending, canonReadGeneration } from "../canon/write-intent";
import { ceilingSql, requireCeiling, instantPairSql, instantBoundPair } from "../query/sql";
import { authorize, sensitivity, denyClassesOf } from "../agents";
import { auditRowChanges } from "../agents/audit";
import type { DenyReason, Grant, Sensitivity, Servable } from "../agents";
import type { AuthorityTier } from "../contracts/proposal";
import { raiseSensitivity } from "../contracts/event";
import { getWorldCanonReceipt } from "../canon/receipts";
import { purgeDiscoveryPending } from "../derived-holds";
import { eventIdFromReference } from "../retrieval/ids";
import { isHeld } from "../ledger/purge";
import { tableExists } from "../ledger/schema";
import {
  canonAdmissionFailures,
  createCanonPageCache,
  isLiveCanonPage,
  listCanonPagesReport,
  splitServingSkips,
  stringArray,
} from "../vault/pages";
import type { CanonPageCache } from "../vault/pages";
import type { CanonPage, SkippedPage } from "../vault/pages";
import { assessLivePageEvidence, type LivePageEvidence, type PageEvidenceReader } from "../vault/provenance";
import { PAGE_TAINTS } from "../vault/schema";
import type { PageTaint } from "../vault/schema";
import { registerServingCacheTrimmer, runServingCacheTrimmers } from "./cache-registry";
import { redactorOf } from "./redact";
import { ServeError } from "./types";
import type { CanonChunk, ServeContext } from "./types";

export interface CanonIndex {
  sourceContext: ServeContext;
  generation: number;
  pages: CanonPage[];
  byId: Map<string, CanonPage>;
  /** Vault-relative path with forward slashes, as the walk produced it. */
  byPath: Map<string, CanonPage>;
  holds: Set<string>;
  /** Durable permission denials survive malformed or relabeled page bytes. */
  deniedPaths: Set<string>;
  /** Hash-bound effective authority of the current page bytes. */
  authority: Map<string, AuthorityTier>;
  /** Single page files the walk could not use: named, and served to no one. */
  withheld: SkippedPage[];
}

/** Membership and durable holds only. No authority tier is exposed by this view. */
export type CanonOverview = Omit<CanonIndex, "authority" | "byId" | "byPath">;

export { sensitivity as asSensitivity };

/** A frontmatter value only when it is a string; every other shape is absent. */
export function stringField(page: CanonPage, key: string): string | null {
  const value = page.data[key];
  return typeof value === "string" ? value : null;
}

/** RFC 0002 `10.5: a page carries `clean` produced prose or `quoted` capture. */
export function asTaint(value: unknown): PageTaint | null {
  return typeof value === "string" &&
    (PAGE_TAINTS as readonly string[]).includes(value)
    ? (value as PageTaint)
    : null;
}

/**
 * The vault walk reports what it could not use instead of throwing, so the
 * refusal carries that report: the caller-facing message names nothing, and
 * the owner's own tooling reads the paths and reasons off the cause.
 */
export class CanonUnreadableError extends Error {
  override name = "CanonUnreadableError";
  readonly skipped: SkippedPage[];

  constructor(skipped: SkippedPage[]) {
    super(`canon is not fully readable: ${skipped.length} page(s)`);
    this.skipped = skipped;
  }
}

/**
 * What one adapter process remembers about one vault between served calls: the
 * parsed pages, and the authority each page's bytes resolved to under one
 * state of the receipt history. Both are validated on every call, so a canon
 * write, an edit on disk or a purge is visible to the next call.
 */
interface AuthorityMemo {
  authorityStamp: string;
  authority: Map<string, { contentHash: string; tier: AuthorityTier }>;
}
interface VaultMemo {
  pages: CanonPageCache;
  admission: CanonPageCache;
  authorities: Map<string, AuthorityMemo>;
}

/** A process serves one vault; a few more cover tests and multi-vault hosts. */
const MEMO_VAULTS = 4;
const MEMO_SCOPES = 8;
const MAX_MEMO_PAGES = 32_768;
const MAX_MEMO_ARCHIVED = 100_000;
const MAX_MEMO_BODY_BYTES = 48 * 1024 * 1024;
const MAX_SINGLE_CACHED_BODY_BYTES = 1_048_576;
const MEMO_IDLE_TTL_MS = 120_000;
const MAX_OWNER_DECISION_CACHE = 2_048;
const MAX_OWNER_ASSEMBLY_SCOPES = 8;
const MAX_OWNER_LIVE_EVENTS = 32_768;
const MAX_LAZY_OWNER_RESOLVERS = 64;
const memos = new Map<string, VaultMemo>();
let ownerDecisionByDb = new WeakMap<Database, Map<string, ReturnType<typeof pageSnapshotDecision>>>();
let ownerStampStmtByDb = new WeakMap<Database, ReturnType<Database["query"]>>();
let ownerCleanTxBaseline = new WeakMap<Database, { sv: number; netTc: number }>();
interface OwnerCanonDbCache {
  stamp: string;
  generation: number;
  purgePending: boolean;
  activeHolds: Set<string>;
  /** Exact purged event IDs when event_purges has <= 1024 rows; null falls back to SQL. */
  purgedEventIds: Set<string> | null;
  deniedByScope: Map<string, Set<string>>;
}
export interface ReadOnlyCanonView {
  pages: CanonPage[];
  byId: Map<string, CanonPage>;
  byPath: Map<string, CanonPage>;
  unconstrainedPageDigest?: string;
}
interface CachedCanonAssembly {
  pageVersion: number;
  ownerStamp: string;
  generation: number;
  deniedPaths: Set<string>;
  holds: Set<string>;
  authority: Map<string, AuthorityTier>;
  withheld: SkippedPage[];
  readOnlyView?: ReadOnlyCanonView;
}
let ownerCanonDbCache = new WeakMap<Database, OwnerCanonDbCache>();
let ownerCanonAssemblyByDb = new WeakMap<Database, Map<string, CachedCanonAssembly>>();
let ownerLiveEventsByDb = new WeakMap<Database, { stamp: string; events: Map<string, boolean> }>();
const readOnlyAssemblyByIndex = new WeakMap<CanonOverview, CachedCanonAssembly>();
let memoIdleTimer: ReturnType<typeof setTimeout> | null = null;

export interface OwnerDbStampState {
  stamp: string | null;
  /**
   * True when it is safe to store cross-call cache entries under `stamp`.
   * Inside a dirty transaction (uncommitted local writes), `stamp` reflects the
   * new `total_changes()` so stale caches miss, while `cacheable` is false so a
   * later `ROLLBACK` or `ROLLBACK TO SAVEPOINT` can never read uncommitted state.
   */
  cacheable: boolean;
}

export function isUnconstrainedOwnerGrant(ctx: ServeContext, grant: Grant): boolean {
  return (
    ctx.principal.kind === "owner" &&
    grant.ceiling === "private" &&
    grant.types === null &&
    grant.subjects === null &&
    grant.since === null &&
    grant.until === null &&
    denyClassesOf(grant).length === 0
  );
}

/** Internal hook for read-only index digest caching (never set on mutable loadCanon indexes). */
export function getReadOnlyCanonView(index: CanonOverview): ReadOnlyCanonView | null {
  return readOnlyAssemblyByIndex.get(index)?.readOnlyView ?? null;
}

/**
 * Owner-only global content version stamp (ignores committed `agent_audit` writes).
 * Uses SQLite's `data_version`, `schema_version`, and `total_changes()` directly so
 * any external commit, DDL, or local DML (including uncommitted writes inside a
 * transaction) changes the stamp in O(1) without scanning `claims`.
 * Never used for scoped agents so hidden mutations cannot invalidate agent caches.
 */
export function ownerDbStampState(db: Database, allowReadTransaction = false): OwnerDbStampState {
  const inTx = db.inTransaction;
  if (!allowReadTransaction && inTx) return { stamp: null, cacheable: false };
  let stmt = ownerStampStmtByDb.get(db);
  if (stmt === undefined) {
    stmt = db.query<{ dv: number; sv: number; tc: number }, []>(
      "SELECT (SELECT data_version FROM pragma_data_version) AS dv, (SELECT schema_version FROM pragma_schema_version) AS sv, total_changes() AS tc",
    );
    ownerStampStmtByDb.set(db, stmt);
  }
  const ver = stmt.get() as { dv: number; sv: number; tc: number } | null;
  if (ver === null) return { stamp: null, cacheable: false };
  const netTc = ver.tc - auditRowChanges(db);
  const stamp = `${ver.dv}:${ver.sv}:${netTc}`;
  if (!inTx) {
    ownerCleanTxBaseline.set(db, { sv: ver.sv, netTc });
    return { stamp, cacheable: true };
  }
  const base = ownerCleanTxBaseline.get(db);
  const cacheable = ver.tc === 0 || (base !== undefined && base.sv === ver.sv && base.netTc === netTc);
  return { stamp, cacheable };
}

export function ownerDbStamp(db: Database, allowReadTransaction = false): string | null {
  return ownerDbStampState(db, allowReadTransaction).stamp;
}

function loadOwnerCanonDbCache(db: Database, stamp: string, cacheable: boolean): OwnerCanonDbCache {
  const existing = ownerCanonDbCache.get(db);
  if (existing !== undefined && existing.stamp === stamp) return existing;
  const generation = canonReadGeneration(db);
  const purgePending = purgeDiscoveryPending(db);
  const activeHolds = new Set<string>();
  if (tableExists(db, "canon_holds")) {
    const rows = db.query<{ page_path: string }, []>(`
      SELECT page_path FROM canon_holds
      UNION SELECT page_path FROM canon_write_intents
      UNION SELECT page_path FROM canon_projection_obligations
    `).all();
    for (const row of rows) activeHolds.add(row.page_path);
  }
  let purgedEventIds: Set<string> | null = new Set<string>();
  if (tableExists(db, "event_purges")) {
    const rows = db.query<{ event_id: string }, []>("SELECT event_id FROM event_purges LIMIT 1025").all();
    if (rows.length <= 1024) {
      for (const row of rows) purgedEventIds.add(row.event_id);
    } else {
      purgedEventIds = null;
    }
  }
  const created: OwnerCanonDbCache = {
    stamp,
    generation,
    purgePending,
    activeHolds,
    purgedEventIds,
    deniedByScope: new Map(),
  };
  if (cacheable) ownerCanonDbCache.set(db, created);
  return created;
}

function ownerCanonAssemblies(db: Database): Map<string, CachedCanonAssembly> {
  let map = ownerCanonAssemblyByDb.get(db);
  if (map === undefined) {
    map = new Map();
    ownerCanonAssemblyByDb.set(db, map);
  }
  return map;
}

function ownerDecisionMap(db: Database): Map<string, ReturnType<typeof pageSnapshotDecision>> {
  let cache = ownerDecisionByDb.get(db);
  if (cache === undefined) {
    cache = new Map();
    ownerDecisionByDb.set(db, cache);
  }
  return cache;
}

export { registerServingCacheTrimmer };

function scheduleMemoIdleTrim(): void {
  if (memoIdleTimer !== null) clearTimeout(memoIdleTimer);
  memoIdleTimer = setTimeout(() => {
    memoIdleTimer = null;
    memos.clear();
    ownerDecisionByDb = new WeakMap();
    ownerCanonDbCache = new WeakMap();
    ownerCanonAssemblyByDb = new WeakMap();
    ownerLiveEventsByDb = new WeakMap();
    ownerCleanTxBaseline = new WeakMap();
    ownerStampStmtByDb = new WeakMap();
    runServingCacheTrimmers();
  }, MEMO_IDLE_TTL_MS);
  memoIdleTimer.unref?.();
}

export function trimServingCaches(): void {
  if (memoIdleTimer !== null) {
    clearTimeout(memoIdleTimer);
    memoIdleTimer = null;
  }
  memos.clear();
  ownerDecisionByDb = new WeakMap();
  ownerCanonDbCache = new WeakMap();
  ownerCanonAssemblyByDb = new WeakMap();
  ownerLiveEventsByDb = new WeakMap();
  ownerCleanTxBaseline = new WeakMap();
  ownerStampStmtByDb = new WeakMap();
  runServingCacheTrimmers();
}

function boundCanonPageCache(cache: CanonPageCache): void {
  let liveCount = 0;
  let archivedCount = 0;
  let totalBytes = 0;
  let evicted = false;
  for (const [relPath, entry] of cache.files) {
    if (entry.archived === true && entry.full === false) {
      archivedCount += 1;
      continue;
    }
    const len = entry.body.length;
    if (len > MAX_SINGLE_CACHED_BODY_BYTES) {
      cache.files.delete(relPath);
      evicted = true;
      continue;
    }
    liveCount += 1;
    totalBytes += len;
  }
  if (liveCount > MAX_MEMO_PAGES || totalBytes > MAX_MEMO_BODY_BYTES) {
    for (const [relPath, entry] of cache.files) {
      if (liveCount <= MAX_MEMO_PAGES && totalBytes <= MAX_MEMO_BODY_BYTES) break;
      if (entry.archived === true && entry.full === false) continue;
      liveCount -= 1;
      totalBytes -= entry.body.length;
      cache.files.delete(relPath);
      evicted = true;
    }
  }
  if (archivedCount > MAX_MEMO_ARCHIVED) {
    for (const [relPath, entry] of cache.files) {
      if (archivedCount <= MAX_MEMO_ARCHIVED) break;
      if (entry.archived !== true || entry.full !== false) continue;
      archivedCount -= 1;
      cache.files.delete(relPath);
      evicted = true;
    }
  }
  if (evicted) {
    cache.lastWalk = undefined;
    cache.lastAdmission = undefined;
  }
}

function vaultMemo(vaultPath: string): VaultMemo {
  scheduleMemoIdleTrim();
  const key = resolve(vaultPath);
  const known = memos.get(key);
  if (known !== undefined) return known;
  if (memos.size >= MEMO_VAULTS) memos.delete(memos.keys().next().value!);
  const created: VaultMemo = { pages: createCanonPageCache(), admission: createCanonPageCache(), authorities: new Map() };
  memos.set(key, created);
  return created;
}

/**
 * The receipt history a page's authority is resolved from. Every canon write,
 * recovery and withdrawal affecting permitted paths changes this stamp.
 * Hidden receipt history cannot invalidate a reader's authority memo.
 */
function receiptStamp(db: Database, pages: readonly CanonPage[]): string {
  const paths = JSON.stringify(pages.map(page => page.relPath));
  const receipts = db.query<{ agg: string }, [string]>(`
    SELECT count(*) || ':' || coalesce(max(rowid), 0) || ':' || coalesce(group_concat(receipt_id || ':' || coalesce(after_hash, '') || ':' || coalesce(reverted_by, '') || ':' || coalesce(receipt_state, '')), '') AS agg
    FROM canon_receipts
    WHERE page_path IN (SELECT value FROM json_each(?))
  `).get(paths)!;
  const lineage = tableExists(db, "canon_source_survivor_lineage")
    ? db.query<{ n: number }, [string]>(`
      SELECT count(*) AS n FROM canon_source_survivor_lineage
      WHERE child_receipt_id IN (SELECT receipt_id FROM canon_receipts WHERE page_path IN (SELECT value FROM json_each(?)))
    `).get(paths)!.n : 0;
  return `${receipts.agg}:${lineage}`;
}

/** Durable receipt labels isolate failures in paths the reader cannot see. */
function deniedCanonPaths(ctx: ServeContext): Set<string> {
  // One aggregate row on every request: hidden receipts cannot change work
  // counters by adding returned rows or per-page authorization queries.
  const grant = ctx.principal.grant;
  const ceiling = requireCeiling(grant.ceiling);
  const denyClasses = denyClassesOf(grant);
  if (
    ctx.principal.kind === "owner" &&
    grant.ceiling === "private" &&
    grant.types === null &&
    grant.subjects === null &&
    grant.since === null &&
    grant.until === null &&
    denyClasses.length === 0
  ) {
    // Unconstrained owner permits every standard sensitivity tier; only malformed/unlabeled latest receipts can deny.
    const row = ctx.db.query<{ paths: string }, []>(`
      SELECT json_group_array(page_path) AS paths FROM canon_receipts r
      WHERE page_path <> ''
        AND r.sensitivity NOT IN ('public', 'personal', 'private')
        AND NOT EXISTS (SELECT 1 FROM canon_receipts newer WHERE newer.page_path=r.page_path
          AND (newer.at, newer.receipt_id) > (r.at, r.receipt_id))
    `).get()!;
    return new Set(JSON.parse(row.paths) as string[]);
  }
  const source = ctx.principal.kind === "owner" ? null : sourceServingSql(ctx.db, { owner: false, bulk: true, purpose: ctx.sourcePurpose ?? "recall", deny_classes: denyClasses }, ceiling);
  const deniedSource = source === null ? "0" : `EXISTS (
    SELECT 1 FROM json_each(r.provenance) p WHERE NOT EXISTS (
      SELECT 1 FROM events WHERE events.event_id=CASE WHEN p.value LIKE 'event:%' THEN substr(p.value,7) ELSE p.value END
      AND ${source.sql}
    )
  )`;
  const scopeDenials: string[] = [];
  const scopeBindings: (string | number)[] = [];
  if (grant.types !== null) {
    // A complete receipt's page-writing claims can deny the old path before
    // parsing changed bytes. Unknown typed frontmatter is not a type proof.
    scopeDenials.push(`(r.receipt_kind='write' AND EXISTS(SELECT 1 FROM json_each(r.claim_ids))
      AND NOT EXISTS(SELECT 1 FROM json_each(r.claim_ids) ids LEFT JOIN claims c ON c.claim_id=ids.value
        WHERE c.claim_id IS NULL OR json_type(c.frontmatter,'$.type') IS NOT 'text'
          OR json_extract(c.frontmatter,'$.type') IN (SELECT value FROM json_each(?))))`);
    scopeBindings.push(JSON.stringify(grant.types));
  }
  if (grant.since !== null || grant.until !== null) {
    const within: string[] = [];
    if (grant.since !== null) { within.push(`${instantPairSql("events.occurred_at")} >= (?,?)`); scopeBindings.push(...instantBoundPair(grant.since, "grant since")); }
    if (grant.until !== null) { within.push(`${instantPairSql("events.occurred_at")} <= (?,?)`); scopeBindings.push(...instantBoundPair(grant.until, "grant until")); }
    scopeDenials.push(`(json_array_length(r.provenance)=0 OR EXISTS(SELECT 1 FROM json_each(r.provenance) p
      WHERE NOT EXISTS(SELECT 1 FROM events WHERE events.event_id=CASE WHEN p.value LIKE 'event:%' THEN substr(p.value,7) ELSE p.value END
        AND ${within.join(" AND ")})))`);
  }
  if (denyClassesOf(grant).includes("credential") && tableExists(ctx.db, "canon_page_classes"))
    scopeDenials.push(`EXISTS(SELECT 1 FROM page_index pi JOIN canon_page_classes pc USING(page_id)
      WHERE pi.rel_path=r.page_path AND pc.content_hash=r.after_hash AND pc.credential=1)`);
  const subjects = grant.subjects === null ? null : JSON.stringify(grant.subjects);
  const row = ctx.db.query<{ paths: string }, (string | number | null)[]>(`
    SELECT json_group_array(page_path) AS paths FROM canon_receipts r
    WHERE page_path <> '' AND (
      NOT (${ceilingSql("r.sensitivity")})
      OR ${deniedSource}
      ${scopeDenials.map(sql => `OR ${sql}`).join("\n")}
      OR (r.receipt_kind='write' AND ? IS NOT NULL AND EXISTS (
        SELECT 1 FROM json_each(r.claim_ids) ids JOIN claims c ON c.claim_id=ids.value
        WHERE json_type(c.frontmatter, '$.subjects')='array'
          AND NOT EXISTS (SELECT 1 FROM json_each(c.frontmatter, '$.subjects') s
            JOIN json_each(?) allowed ON allowed.value=s.value)
      ))
    )
      AND NOT EXISTS (SELECT 1 FROM canon_receipts newer WHERE newer.page_path=r.page_path
        AND (newer.at, newer.receipt_id) > (r.at, r.receipt_id))
  `).get(ceiling, ...(source?.bindings ?? []), ...scopeBindings, subjects, subjects)!;
  return new Set(JSON.parse(row.paths) as string[]);
}

/** Private audit evidence for a selector filtered before file parsing. */
export function deniedPageAudit(index: CanonIndex, selector: { id: string } | { path: string }): { id: string; reason: DenyReason }[] {
  const { db, principal } = index.sourceContext;
  const denied = JSON.stringify(denyClassesOf(principal.grant));
  const pageClass = tableExists(db, "canon_page_classes")
    ? `EXISTS(SELECT 1 FROM canon_page_classes pc WHERE pc.page_id=pi.page_id AND pc.content_hash=pi.last_hash AND pc.credential=1) AND EXISTS(SELECT 1 FROM json_each(?) WHERE value='credential')` : "0";
  const sourceClass = tableExists(db, "event_classes")
    ? `EXISTS(SELECT 1 FROM canon_receipts r, json_each(r.provenance) p JOIN event_classes ec ON ec.event_id=CASE WHEN p.value LIKE 'event:%' THEN substr(p.value,7) ELSE p.value END
        WHERE r.receipt_id=pi.last_receipt AND ec.class IN (SELECT value FROM json_each(?)))` : "0";
  const window: string[] = [];
  const windowBindings: (string | number)[] = [];
  if (principal.grant.since !== null) {
    window.push(`${instantPairSql("events.occurred_at")} >= (?,?)`);
    windowBindings.push(...instantBoundPair(principal.grant.since, "grant since"));
  }
  if (principal.grant.until !== null) {
    window.push(`${instantPairSql("events.occurred_at")} <= (?,?)`);
    windowBindings.push(...instantBoundPair(principal.grant.until, "grant until"));
  }
  const timeDenied = window.length === 0 ? "0" : `EXISTS (
    SELECT 1 FROM canon_receipts r WHERE r.receipt_id=pi.last_receipt AND
      (json_array_length(r.provenance)=0 OR EXISTS (SELECT 1 FROM json_each(r.provenance) p
        WHERE NOT EXISTS (SELECT 1 FROM events
          WHERE events.event_id=CASE WHEN p.value LIKE 'event:%' THEN substr(p.value,7) ELSE p.value END
            AND ${window.join(" AND ")}))))`;
  // Aggregate to one bounded result even for an absent selector. No denied
  // file is read, and these identities never enter an agent's response.
  const row = db.query<{ value: string }, (string | number)[]>(`SELECT json_group_array(json_object('id',pi.page_id,'path',pi.rel_path,
    'classDenied',(${pageClass}) OR (${sourceClass}), 'timeDenied',(${timeDenied}))) AS value FROM page_index pi WHERE ${"id" in selector ? "pi.page_id" : "pi.rel_path"}=?`)
    .get(...(pageClass === "0" ? [] : [denied]), ...(sourceClass === "0" ? [] : [denied]), ...windowBindings, "id" in selector ? selector.id : selector.path)!;
  const entries = JSON.parse(row.value) as { id: string; path: string; classDenied: number; timeDenied: number }[];
  return entries.filter(item => index.deniedPaths.has(item.path)).map(item => ({ id: item.id, reason: item.classDenied ? "class_denied" : item.timeDenied ? "time_out_of_scope" : "held" }));
}

/** Resolves only the pages whose bytes, or the receipt history, changed since the last call. */
function resolveAuthorities(
  db: Database,
  memo: AuthorityMemo,
  pages: readonly CanonPage[],
  ownerStamp?: string | null,
  cacheable = true,
): Map<string, AuthorityTier> {
  const stamp = ownerStamp !== undefined && ownerStamp !== null
    ? `owner:${ownerStamp}`
    : receiptStamp(db, pages);
  const existing = memo.authorityStamp === stamp ? memo.authority : null;
  const stale = existing === null
    ? pages
    : pages.filter((page) => existing.get(page.relPath)?.contentHash !== page.contentHash);
  const resolved = stale.length === 0 ? new Map<string, AuthorityTier>() : canonAuthorities(db, stale);
  // Rebuilt from the current pages, so a deleted page's entry does not linger.
  const next = cacheable ? new Map<string, { contentHash: string; tier: AuthorityTier }>() : null;
  const tiers = new Map<string, AuthorityTier>();
  for (const page of pages) {
    const tier = resolved.get(page.relPath) ?? existing!.get(page.relPath)!.tier;
    if (next !== null) next.set(page.relPath, { contentHash: page.contentHash, tier });
    tiers.set(page.relPath, tier);
  }
  if (next !== null) {
    memo.authority = next;
    memo.authorityStamp = stamp;
  }
  return tiers;
}

/**
 * One vault walk and one hold read per served call; a file the walk finds
 * unchanged is not read again (see `VaultMemo`). A page that cannot be
 * parsed or uniquely identified, or a walk that cannot finish, makes the whole
 * read refuse: serving a silently short list would under-report canon without
 * anyone noticing. One page file that cannot be read, a symlink included, says
 * nothing about the rest: it is withheld and named on the index, and
 * `system_health` reports it. Schema-invalid and oversized files are withheld
 * and reported by doctor.
 */
export function loadCanon(ctx: ServeContext, options: CanonOptions = {}): CanonIndex {
  return readCanon(ctx, options, true);
}

/**
 * An event-only query never ranks or releases a page. An admitted identity
 * claim can still name one, so keep the complete, hash-bound reader available
 * for that case. Check syntax, duplicate IDs, walk limits and incomplete
 * directories on every request without retaining unrelated page bodies.
 */
export function ledgerSearchCanon(ctx: ServeContext): CanonIndex {
  const generation = canonReadGeneration(ctx.db);
  assertCanonReadAdmission(ctx);
  const { admission } = vaultMemo(ctx.vaultPath);
  const fatal = canonAdmissionFailures(ctx.vaultPath, admission, deniedCanonPaths(ctx));
  if (!admission.unchanged) boundCanonPageCache(admission);
  if (fatal.length > 0) throw new CanonUnreadableError(fatal);
  assertCanonReadAdmission(ctx);
  if (canonReadGeneration(ctx.db) !== generation) throw new ServeError("held", "canon changed during request; retry");
  let snapshot: CanonIndex | undefined;
  const pages = (): CanonIndex => {
    if (snapshot === undefined) {
      const current = loadCanon(ctx, { read_only: true });
      if (current.generation !== generation) throw new ServeError("held", "canon changed during request; retry");
      snapshot = current;
    }
    return snapshot;
  };
  return {
    sourceContext: ctx, generation,
    get pages() { return pages().pages; },
    get byId() { return pages().byId; },
    get byPath() { return pages().byPath; },
    get holds() { return pages().holds; },
    get deniedPaths() { return pages().deniedPaths; },
    get authority() { return pages().authority; },
    get withheld() { return pages().withheld; },
  };
}

interface CanonOptions { readonly include_archived?: boolean; readonly read_only?: boolean }

/** Agent health verifies revision bases in pageDecision. Skip building a
 * second full resolver for projection tiers that the count never reads.
 * Keep the owner's existing cross-call snapshot and its invalidation rules. */
export function loadHealthCanon(ctx: ServeContext): CanonOverview {
  return ctx.principal.kind === "owner"
    ? loadCanon(ctx, { read_only: true, include_archived: true })
    : readCanon(ctx, { read_only: true }, false);
}

function readCanon(ctx: ServeContext, options: CanonOptions, full: true): CanonIndex;
function readCanon(ctx: ServeContext, options: CanonOptions, full: false): CanonOverview;
function readCanon(ctx: ServeContext, options: CanonOptions, full: boolean): CanonOverview {
  const isOwnerFast = ctx.principal.kind === "owner" && ctx.selection === undefined;
  const ownerStateBefore = isOwnerFast ? ownerDbStampState(ctx.db, true) : null;
  const ownerStampBefore = ownerStateBefore?.stamp ?? null;
  const ownerDb = ownerStampBefore === null
    ? null
    : loadOwnerCanonDbCache(ctx.db, ownerStampBefore, ownerStateBefore!.cacheable);
  const generation = ownerDb !== null ? ownerDb.generation : canonReadGeneration(ctx.db);
  if (ownerDb !== null) {
    if (ownerDb.purgePending) throw new ServeError("held", "canon unavailable during purge recovery");
  } else {
    assertCanonReadAdmission(ctx);
  }
  const grant = ctx.principal.grant;
  const includeArchived = options.include_archived === true;
  const readOnly = options.read_only === true;
  const denyClasses = denyClassesOf(grant);
  const scopeKey = JSON.stringify([ctx.principal.kind, ctx.sourcePurpose ?? "recall", grant.ceiling, grant.types, grant.subjects, grant.since, grant.until, denyClasses]);
  const reqKey = `${includeArchived ? "1" : "0"}:${readOnly ? "1" : "0"}:${scopeKey}`;
  const cachedIndex = ctx.requestCanon?.get(reqKey);
  if (cachedIndex !== undefined && cachedIndex.generation === generation) {
    return cachedIndex;
  }
  const memo = vaultMemo(ctx.vaultPath);
  let denied: Set<string>;
  if (ownerDb !== null) {
    const cachedDenied = ownerDb.deniedByScope.get(scopeKey);
    if (cachedDenied !== undefined) {
      denied = readOnly ? cachedDenied : new Set(cachedDenied);
    } else {
      denied = deniedCanonPaths(ctx);
      if (ownerStateBefore!.cacheable) {
        ownerDb.deniedByScope.set(scopeKey, new Set(denied));
      }
    }
  } else {
    denied = deniedCanonPaths(ctx);
  }
  const report = listCanonPagesReport(ctx.vaultPath, memo.pages, denied, {
    include_archived: includeArchived,
    clone_frontmatter: !readOnly,
    skip_signatures: true,
  });
  const walkUnchanged = memo.pages.unchanged;
  const pageVersion = memo.pages.version;
  if (!walkUnchanged) {
    boundCanonPageCache(memo.pages);
  }
  const { fatal, withheld } = splitServingSkips(report.skipped);
  if (fatal.length > 0) {
    throw new CanonUnreadableError(fatal);
  }

  const ownerStateAfter = isOwnerFast ? ownerDbStampState(ctx.db, true) : null;
  const ownerStampAfter = ownerStateAfter?.stamp ?? null;
  const ownerSnapshotStable = ownerStampBefore !== null && ownerStampAfter === ownerStampBefore;
  if (!ownerSnapshotStable) {
    assertCanonReadAdmission(ctx);
    if (canonReadGeneration(ctx.db) !== generation) throw new ServeError("held", "canon changed during request; retry");
  }

  const assemblyKey = isOwnerFast ? `${resolve(ctx.vaultPath)}:${includeArchived ? "1" : "0"}:${scopeKey}` : null;
  const assemblies = assemblyKey !== null ? ownerCanonAssemblies(ctx.db) : null;
  const cachedAssembly = assemblyKey !== null && assemblies !== null ? assemblies.get(assemblyKey) : undefined;
  if (
    cachedAssembly !== undefined &&
    ownerSnapshotStable &&
    walkUnchanged &&
    cachedAssembly.pageVersion === pageVersion &&
    cachedAssembly.ownerStamp === ownerStampAfter
  ) {
    if (readOnly) {
      let view = cachedAssembly.readOnlyView;
      if (view === undefined) {
        const byId = new Map<string, CanonPage>();
        const byPath = new Map<string, CanonPage>();
        for (const page of report.pages) {
          byId.set(page.id, page);
          byPath.set(page.relPath, page);
        }
        view = { pages: report.pages, byId, byPath };
        if (ownerStateAfter!.cacheable) cachedAssembly.readOnlyView = view;
      }
      const index: CanonIndex = {
        sourceContext: ctx,
        generation: cachedAssembly.generation,
        pages: view.pages,
        byId: view.byId,
        byPath: view.byPath,
        deniedPaths: cachedAssembly.deniedPaths,
        holds: cachedAssembly.holds,
        authority: cachedAssembly.authority,
        withheld: cachedAssembly.withheld,
      };
      readOnlyAssemblyByIndex.set(index, cachedAssembly);
      ctx.requestCanon?.set(reqKey, index);
      return index;
    }
    const byId = new Map<string, CanonPage>();
    const byPath = new Map<string, CanonPage>();
    for (const page of report.pages) {
      byId.set(page.id, page);
      byPath.set(page.relPath, page);
    }
    const index: CanonIndex = {
      sourceContext: ctx,
      generation: cachedAssembly.generation,
      pages: report.pages,
      byId,
      byPath,
      deniedPaths: new Set(cachedAssembly.deniedPaths),
      holds: new Set(cachedAssembly.holds),
      authority: new Map(cachedAssembly.authority),
      withheld: [...cachedAssembly.withheld],
    };
    ctx.requestCanon?.set(reqKey, index);
    return index;
  }

  const unconstrainedOwner = isUnconstrainedOwnerGrant(ctx, grant);
  const permitted = unconstrainedOwner
    ? report.pages.filter((page) => !denied.has(page.relPath) && sensitivity(page.data["sensitivity"]) !== null)
    : report.pages.filter((page) => !denied.has(page.relPath) && authorize(grant, pageScope(ctx, page, grant)).allow);
  let holdsSet: Set<string>;
  if (ownerDb !== null) {
    if (ownerDb.activeHolds.size === 0) {
      holdsSet = new Set();
    } else {
      holdsSet = new Set();
      for (const page of permitted) {
        if (ownerDb.activeHolds.has(page.relPath)) holdsSet.add(page.relPath);
      }
    }
  } else {
    const holds = tableExists(ctx.db, "canon_holds") ? ctx.db.query<{ page_path: string }, [string]>(`
      SELECT page_path FROM (
        SELECT page_path FROM canon_holds UNION SELECT page_path FROM canon_write_intents
        UNION SELECT page_path FROM canon_projection_obligations
      ) WHERE page_path IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify(permitted.map(page => page.relPath))) : [];
    holdsSet = new Set(holds.map(hold => hold.page_path));
  }
  if (!full) {
    // Never publish the partial view into either full-index cache.
    return { sourceContext: ctx, generation, pages: report.pages, deniedPaths: denied, holds: holdsSet, withheld };
  }
  let authorityMemo = memo.authorities.get(scopeKey);
  if (authorityMemo === undefined) {
    if (memo.authorities.size >= MEMO_SCOPES) memo.authorities.delete(memo.authorities.keys().next().value!);
    authorityMemo = { authorityStamp: "", authority: new Map() };
    memo.authorities.set(scopeKey, authorityMemo);
  }
  const byId = new Map<string, CanonPage>();
  const byPath = new Map<string, CanonPage>();
  for (const page of report.pages) {
    byId.set(page.id, page);
    byPath.set(page.relPath, page);
  }
  const authorityCacheable = !isOwnerFast || (ownerStateAfter?.cacheable ?? false);
  const authority = resolveAuthorities(ctx.db, authorityMemo, permitted, ownerStampAfter, authorityCacheable);
  const index: CanonIndex = {
    sourceContext: ctx,
    generation,
    pages: report.pages,
    byId,
    byPath,
    deniedPaths: denied,
    holds: holdsSet,
    authority,
    withheld,
  };
  if (
    assemblyKey !== null &&
    assemblies !== null &&
    ownerSnapshotStable &&
    ownerStateAfter!.cacheable
  ) {
    if (!assemblies.has(assemblyKey) && assemblies.size >= MAX_OWNER_ASSEMBLY_SCOPES) {
      assemblies.delete(assemblies.keys().next().value!);
    }
    const stored: CachedCanonAssembly = {
      pageVersion,
      ownerStamp: ownerStampAfter!,
      generation,
      deniedPaths: readOnly ? denied : new Set(denied),
      holds: readOnly ? holdsSet : new Set(holdsSet),
      authority: readOnly ? authority : new Map(authority),
      withheld: readOnly ? withheld : [...withheld],
      ...(readOnly ? { readOnlyView: { pages: report.pages, byId, byPath } } : {}),
    };
    assemblies.set(assemblyKey, stored);
    if (readOnly) readOnlyAssemblyByIndex.set(index, stored);
  }
  ctx.requestCanon?.set(reqKey, index);
  return index;
}

/** Recheck durable admission even for a canon snapshot loaded before recovery. */
function canonReadHeld(
  ctx: ServeContext,
  page?: CanonPage,
  ownerDb?: OwnerCanonDbCache | null,
  scopedBatch?: ScopedCanonReadBatch,
): boolean {
  if (ownerDb !== undefined && ownerDb !== null) {
    if (ownerDb.purgePending) return true;
    if (page === undefined) return false;
    if (ownerDb.activeHolds.has(page.relPath)) return true;
    if (ownerDb.purgedEventIds !== null && ownerDb.purgedEventIds.size === 0) return false;
    const sources = stringArray(page.data["sources"]).map(eventIdFromReference);
    if (sources.length === 0) return false;
    if (ownerDb.purgedEventIds !== null) {
      for (const id of sources) {
        if (ownerDb.purgedEventIds.has(id)) return true;
      }
      return false;
    }
    return ctx.db.query(
      "SELECT 1 FROM event_purges WHERE event_id IN (SELECT value FROM json_each(?)) LIMIT 1",
    ).get(JSON.stringify(sources)) !== null;
  }
  if (scopedBatch !== undefined) {
    if (scopedBatch.purgePending) return true;
    if (page === undefined) return false;
    if (scopedBatch.checkedPaths.has(page.relPath)) {
      if (scopedBatch.heldPaths.has(page.relPath)) return true;
      const sources = stringArray(page.data["sources"]).map(eventIdFromReference);
      if (sources.length === 0) return false;
      let unchecked: string[] | undefined;
      for (let i = 0; i < sources.length; i += 1) {
        const id = sources[i]!;
        if (scopedBatch.checkedSourceIds.has(id)) {
          if (scopedBatch.purgedEventIds.has(id)) return true;
        } else {
          (unchecked ??= []).push(id);
        }
      }
      if (unchecked === undefined) return false;
      return ctx.db.query(
        "SELECT 1 FROM event_purges WHERE event_id IN (SELECT value FROM json_each(?)) LIMIT 1",
      ).get(JSON.stringify(unchecked)) !== null;
    }
  }
  if (purgeDiscoveryPending(ctx.db)) return true;
  if (page === undefined) return false;
  if (canonPageRecoveryPending(ctx.db, page.relPath)) return true;
  if (isHeld(ctx.db, page.relPath)) return true;
  const sources = stringArray(page.data["sources"]).map(eventIdFromReference);
  // A completed rewrite can lift the current hold while an older in-memory
  // page still carries erased evidence. Such a snapshot must never revive.
  return sources.length > 0 && ctx.db.query(
    "SELECT 1 FROM event_purges WHERE event_id IN (SELECT value FROM json_each(?)) LIMIT 1",
  ).get(JSON.stringify(sources)) !== null;
}

function assertCanonReadAdmission(ctx: ServeContext, page?: CanonPage): void {
  if (canonReadHeld(ctx, page)) throw new ServeError("held", "canon unavailable during purge recovery");
}

/** A retracted page is absent, not a policy denial: `draft` and `archived` never count. */
export function eligible(page: CanonPage): boolean {
  return isLiveCanonPage(page);
}

/** An explicit effective grant omits only dimensions its authorization does not inspect. */
export function pageScope(ctx: ServeContext, page: CanonPage, grant?: Grant): Servable {
  return scopeForSources(ctx, page, stringArray(page.data["sources"]).map(eventIdFromReference), grant);
}

function sourceFacts(ctx: ServeContext, page: CanonPage, ids: readonly string[], grant?: Grant) {
  const span = grant !== undefined && grant.since === null && grant.until === null ? null : sourceSpan(ctx.db, ids);
  const classes = grant !== undefined && denyClassesOf(grant).length === 0
    ? [] : [...new Set([...classesOfPage(ctx.db, page), ...classesOfEvents(ctx.db, ids)])];
  return { span, classes };
}

type PageFacts = {
  ids: readonly string[];
  hash: string;
  facts: ReturnType<typeof sourceFacts>;
};
const healthFacts = new WeakMap<ServeContext, { pages: Map<CanonPage, PageFacts>; remaining: number }>();

/** One synchronous agent projection. Share raw class and occurrence facts,
 * never the decision or a raised label. A retry starts with an empty map. */
export function withHealthPageFacts<T>(ctx: ServeContext, project: () => T): T {
  if (!ctx.db.inTransaction || ctx.principal.kind !== "agent" || ctx.selection !== undefined ||
      ctx.worldReadBudget !== undefined || healthFacts.has(ctx)) return project();
  healthFacts.set(ctx, { pages: new Map(), remaining: 65_536 });
  try { return project(); }
  finally { healthFacts.delete(ctx); }
}

function scopeForSources(ctx: ServeContext, page: CanonPage, ids: readonly string[], grant?: Grant): Servable {
  const type = stringField(page, "type");
  const batch = grant === ctx.principal.grant ? healthFacts.get(ctx) : undefined;
  const prior = batch?.pages.get(page);
  const same = prior !== undefined && prior.hash === page.contentHash &&
    prior.ids.length === ids.length && ids.every((id,i) => prior.ids[i] === id);
  const facts = same ? prior.facts : sourceFacts(ctx, page, ids, grant);
  if (!prior && batch && batch.remaining >= 1 + ids.length) {
    batch.pages.set(page, { ids, hash: page.contentHash, facts });
    batch.remaining -= 1 + ids.length;
  }
  return {
    id: page.id,
    sensitivity: stringField(page, "sensitivity"),
    ...(type === null ? {} : { type }),
    subjects: stringArray(page.data["subjects"]),
    ...(facts.span === null ? {} : { occurred_span: facts.span }),
    classes: facts.classes,
  };
}

/**
 * The earliest and latest occurrence among a page's source events, so a
 * time-scoped grant reads it only when every source falls in the window. A
 * source that cannot be read leaves no span, and the window then denies it.
 */
function sourceSpan(db: Database, ids: readonly string[]): { from: string; to: string } | null {
  if (ids.length === 0) return null;
  const found = new Map(
    db
      .query<{ event_id: string; occurred_at: string }, string[]>(
        `SELECT event_id, occurred_at FROM events WHERE event_id IN (${placeholders(ids.length)})`,
      )
      .all(...ids)
      .map((row) => [row.event_id, row]),
  );
  let from: string | null = null;
  let to: string | null = null;
  try {
    for (const id of ids) {
      const at = found.get(id)?.occurred_at;
      if (at === undefined) return null;
      from = from === null || compareRfc3339(at, "occurred_at", from, "occurred_at") < 0 ? at : from;
      to = to === null || compareRfc3339(at, "occurred_at", to, "occurred_at") > 0 ? at : to;
    }
  } catch {
    return null;
  }
  return from === null || to === null ? null : { from, to };
}

/** Single-transaction caller-scoped batch metadata for non-owner page walks. Never crosses calls. */
export interface ScopedCanonReadBatch {
  readonly generation: number;
  readonly purgePending: boolean;
  readonly checkedPaths: ReadonlySet<string>;
  readonly heldPaths: ReadonlySet<string>;
  readonly checkedSourceIds: ReadonlySet<string>;
  readonly purgedEventIds: ReadonlySet<string>;
  readonly sourceFloors: ReadonlyMap<string, Sensitivity>;
}

/** Internal phase readers; omitted for every final publication/writer check. */
export interface CanonReadAccess {
  evidence: PageEvidenceReader;
  grantOf: SourceGrantLookup;
  /** Optional owner-only DB stamp memoized for one synchronous call. */
  ownerStamp?: () => string | null;
  /** Optional owner-only DB stamp + cacheability memoized for one synchronous call. */
  ownerStampState?: () => OwnerDbStampState;
  /** Optional owner-only cached DB metadata (holds/purges/generation) for one synchronous call. */
  ownerDb?: () => OwnerCanonDbCache | null;
  /** Optional single-transaction caller-scoped preloaded holds, purges, and source floors. */
  readonly scopedBatch?: ScopedCanonReadBatch;
  /** Optional owner-only batch prefetch of authority resolvers for a candidate slice. */
  prefetchPaths?: (paths: readonly string[]) => void;
  /** Opt in to the owner-only cross-call page-decision cache (never set by CanonAccessPhase). */
  allowOwnerDecisionCache?: boolean;
  /** Skip the cross-call owner page-decision cache during full-walk batch loops. */
  readonly skipDecisionCache?: boolean;
  /** Optional owner-only preverified source-policy verdict from `assessWalkEvidence`. */
  readonly preverifiedSourcesAllowed?: (
    page: CanonPage,
    purpose: SourcePurpose,
    historical: boolean,
  ) => boolean | undefined;
}

/**
 * Synchronous single-call read acceleration: shares one authority resolver,
 * live-event check cache, and source-grant lookup across pages without global
 * DB counter queries. Must never outlive a synchronous call phase.
 */
export function createPageReadAccess(
  index: CanonOverview,
  grant: Grant,
  grantOf?: SourceGrantLookup,
): CanonReadAccess {
  const ctx = index.sourceContext;
  const db = ctx.db;
  const isOwner = ctx.principal.kind === "owner";
  let resolver: CanonAuthorityResolver | undefined;
  let resolverPaths: Set<string> | undefined;
  const ownerResolvers = isOwner ? new Map<string, CanonAuthorityResolver>() : undefined;
  let cachedOwnerStampState: OwnerDbStampState | undefined;
  let cachedOwnerDb: OwnerCanonDbCache | null | undefined;
  let ownerLiveCache: Map<string, boolean> | null | undefined;
  let ownerLiveCacheable = false;
  const liveEvents = new Map<string, boolean>();
  const sourceGrants = new Map<string, SourceGrant | null>();
  const lookupGrant: SourceGrantLookup = grantOf ?? ((sourceKey: string): SourceGrant | null => {
    if (sourceGrants.has(sourceKey)) return sourceGrants.get(sourceKey)!;
    const loaded = inspectSourceGrant(db, sourceKey);
    sourceGrants.set(sourceKey, loaded);
    return loaded;
  });
  const getOwnerStampState = (): OwnerDbStampState => {
    if (!isOwner) return { stamp: null, cacheable: false };
    if (cachedOwnerStampState === undefined) {
      cachedOwnerStampState = ownerDbStampState(db, true);
    }
    return cachedOwnerStampState;
  };
  const getOwnerDb = (): OwnerCanonDbCache | null => {
    if (!isOwner || ctx.selection !== undefined) return null;
    if (cachedOwnerDb === undefined) {
      const state = getOwnerStampState();
      cachedOwnerDb = state.stamp === null ? null : loadOwnerCanonDbCache(db, state.stamp, state.cacheable);
    }
    return cachedOwnerDb;
  };
  const liveExternalEvent = (id: string): boolean => {
    const cached = liveEvents.get(id);
    if (cached !== undefined) return cached;
    if (isOwner) {
      if (ownerLiveCache === undefined) {
        const state = getOwnerStampState();
        ownerLiveCacheable = state.cacheable;
        if (state.stamp !== null) {
          const existing = ownerLiveEventsByDb.get(db);
          if (existing !== undefined && existing.stamp === state.stamp) {
            ownerLiveCache = existing.events;
          } else if (state.cacheable) {
            const fresh = new Map<string, boolean>();
            ownerLiveEventsByDb.set(db, { stamp: state.stamp, events: fresh });
            ownerLiveCache = fresh;
          } else {
            ownerLiveCache = null;
          }
        } else {
          ownerLiveCache = null;
        }
      }
      if (ownerLiveCache !== null) {
        const crossHit = ownerLiveCache.get(id);
        if (crossHit !== undefined) {
          if (liveEvents.size < 65_536) liveEvents.set(id, crossHit);
          return crossHit;
        }
      }
    }
    const ok = readLiveEvent(db, id)?.origin === "external";
    if (liveEvents.size < 65_536) liveEvents.set(id, ok);
    if (ownerLiveCache !== null && ownerLiveCache !== undefined && ownerLiveCacheable && ownerLiveCache.size < MAX_OWNER_LIVE_EVENTS) {
      ownerLiveCache.set(id, ok);
    }
    return ok;
  };
  const buildBulkResolver = (): void => {
    if (resolver !== undefined) return;
    const unconstrainedOwner = isUnconstrainedOwnerGrant(ctx, grant);
    const eligiblePaths = unconstrainedOwner
      ? index.pages
        .filter((candidate) => !index.deniedPaths.has(candidate.relPath) && eligible(candidate) && sensitivity(candidate.data["sensitivity"]) !== null)
        .map((candidate) => candidate.relPath)
      : index.pages
        .filter((candidate) => !index.deniedPaths.has(candidate.relPath) && eligible(candidate) && authorize(grant, pageScope(ctx, candidate, grant)).allow)
        .map((candidate) => candidate.relPath);
    resolver = new CanonAuthorityResolver(db, eligiblePaths);
    resolverPaths = new Set(eligiblePaths);
  };
  return {
    grantOf: lookupGrant,
    allowOwnerDecisionCache: true,
    ownerStamp() {
      return getOwnerStampState().stamp;
    },
    ownerStampState: getOwnerStampState,
    ownerDb: getOwnerDb,
    prefetchPaths(paths) {
      if (ownerResolvers === undefined || resolver !== undefined || paths.length === 0) return;
      const missing: string[] = [];
      for (const path of paths) {
        if (path !== "" && !ownerResolvers.has(path)) missing.push(path);
      }
      if (missing.length === 0) return;
      const batch = new CanonAuthorityResolver(db, missing);
      for (const path of missing) ownerResolvers.set(path, batch);
    },
    evidence(page, context, historical) {
      if (ownerResolvers !== undefined) {
        const ownerDb = getOwnerDb();
        const skipRecovery = ownerDb !== null && ownerDb.activeHolds.size === 0;
        let pageResolver: CanonAuthorityResolver | undefined;
        if (resolver !== undefined) {
          pageResolver = resolverPaths!.has(page.relPath) ? resolver : undefined;
        } else {
          pageResolver = ownerResolvers.get(page.relPath);
          if (pageResolver === undefined) {
            if (ownerResolvers.size < MAX_LAZY_OWNER_RESOLVERS) {
              pageResolver = new CanonAuthorityResolver(db, [page.relPath]);
              ownerResolvers.set(page.relPath, pageResolver);
            } else {
              buildBulkResolver();
              pageResolver = resolverPaths!.has(page.relPath) ? resolver : undefined;
            }
          }
        }
        return assessLivePageEvidence(
          db,
          page,
          pageResolver,
          context,
          historical,
          liveExternalEvent,
          skipRecovery,
        );
      }
      if (resolver === undefined) buildBulkResolver();
      return assessLivePageEvidence(
        db,
        page,
        resolverPaths!.has(page.relPath) ? resolver : undefined,
        context,
        historical,
        liveExternalEvent,
      );
    },
  };
}

function ownerDecisionCacheInfo(
  sourceCtx: ServeContext,
  grant: Grant,
  page: CanonPage,
  read?: CanonReadAccess,
): { key: string; cacheable: boolean } | null {
  if (
    read?.allowOwnerDecisionCache !== true ||
    sourceCtx.principal.kind !== "owner" ||
    sourceCtx.selection !== undefined ||
    denyClassesOf(grant).length > 0
  ) {
    return null;
  }
  const state = read?.ownerStampState !== undefined
    ? read.ownerStampState()
    : read?.ownerStamp !== undefined
      ? { stamp: read.ownerStamp(), cacheable: !sourceCtx.db.inTransaction }
      : ownerDbStampState(sourceCtx.db, true);
  if (state.stamp === null) return null;
  const key = JSON.stringify([
    resolve(sourceCtx.vaultPath),
    state.stamp,
    sourceCtx.sourcePurpose ?? "recall",
    grant.ceiling,
    grant.types,
    grant.subjects,
    grant.since,
    grant.until,
    denyClassesOf(grant),
    grant.relay_owner_corrections,
    page.relPath,
    page.id,
    page.contentHash,
    page.data["status"] ?? null,
    page.data["sensitivity"] ?? null,
    page.data["taint"] ?? null,
    page.data["type"] ?? null,
    page.data["subjects"] ?? null,
    page.data["sources"] ?? null,
  ]);
  return { key, cacheable: state.cacheable };
}

function cloneDecision(decision: ReturnType<typeof pageSnapshotDecision>): ReturnType<typeof pageSnapshotDecision> {
  if (!decision.allow) return { allow: false, reason: decision.reason };
  return {
    allow: true,
    sensitivity: decision.sensitivity,
    taint: decision.taint,
    evidence: {
      admitted: true,
      sourceIds: [...decision.evidence.sourceIds],
      revision: { ...decision.evidence.revision },
    },
  };
}

export function pageDecision(
  index: CanonOverview,
  grant: Grant,
  page: CanonPage,
  read?: CanonReadAccess,
): ReturnType<typeof pageSnapshotDecision> {
  if (
    index.sourceContext.selection !== undefined &&
    !selectedPage(index.sourceContext.db, index.sourceContext.selection, stringArray(page.data.sources).map(eventIdFromReference))
  ) return { allow: false, reason: "held" };
  const ownerDb = read?.ownerDb?.() ?? null;
  const currentGeneration =
    ownerDb !== null
      ? ownerDb.generation
      : read?.scopedBatch !== undefined
        ? read.scopedBatch.generation
        : canonReadGeneration(index.sourceContext.db);
  if (index.deniedPaths.has(page.relPath) || index.generation !== currentGeneration || index.holds.has(page.relPath)) return { allow: false, reason: "held" };
  return pageSnapshotDecision(index.sourceContext, grant, page, false, read);
}

/** The writer checks each exact snapshot before disclosing correction content. */
export function pageSnapshotDecision(
  sourceCtx: ServeContext,
  grant: Grant,
  page: CanonPage,
  historicalSnapshot = false,
  read?: CanonReadAccess,
):
  | { allow: true; sensitivity: Sensitivity; taint: PageTaint; evidence: Extract<LivePageEvidence, { admitted: true }> }
  | { allow: false; reason: DenyReason } {
  const cacheInfo =
    historicalSnapshot || read?.skipDecisionCache === true
      ? null
      : ownerDecisionCacheInfo(sourceCtx, grant, page, read);
  const decisionCache = cacheInfo === null ? null : ownerDecisionMap(sourceCtx.db);
  if (cacheInfo !== null && decisionCache !== null) {
    const cached = decisionCache.get(cacheInfo.key);
    if (cached !== undefined) return cloneDecision(cached);
  }
  // Both labels are read first so the served chunk carries narrowed types
  // instead of casts. A page missing either is withheld from everyone, the
  // owner included: an unstamped page may be verbatim capture, and serving
  // it as canon would hand a reader capture dressed as produced prose.
  const store = (result: ReturnType<typeof pageSnapshotDecision>): ReturnType<typeof pageSnapshotDecision> => {
    if (cacheInfo !== null && cacheInfo.cacheable && decisionCache !== null) {
      if (decisionCache.size >= MAX_OWNER_DECISION_CACHE) {
        decisionCache.delete(decisionCache.keys().next().value!);
      }
      decisionCache.set(cacheInfo.key, cloneDecision(result));
    }
    return result;
  };
  const unconstrainedOwner = isUnconstrainedOwnerGrant(sourceCtx, grant);
  if (unconstrainedOwner) {
    if (sensitivity(page.data["sensitivity"]) === null) return store({ allow: false, reason: "missing_sensitivity" });
  } else {
    const scope = authorize(grant, pageScope(sourceCtx, page, grant));
    if (!scope.allow) return store(scope);
  }
  const ownerDb = read?.ownerDb?.() ?? null;
  const scopedBatch = read?.scopedBatch;
  if (canonReadHeld(sourceCtx, page, ownerDb, scopedBatch)) return store({ allow: false, reason: "held" });
  const context = {...sourceCtx,principal:{...sourceCtx.principal,grant}};
  const evidence = read === undefined
    ? assessLivePageEvidence(sourceCtx.db, page, undefined, context, historicalSnapshot)
    : read.evidence(page, context, historicalSnapshot);
  if (!evidence.admitted) return store({ allow: false, reason: "held" });
  const sourcePurpose = sourceCtx.sourcePurpose ?? "recall";
  const batchCoversSources =
    scopedBatch !== undefined &&
    !historicalSnapshot &&
    evidence.sourceIds.every((id) => scopedBatch.checkedSourceIds.has(id));
  let label: Sensitivity | null;
  if (batchCoversSources) {
    for (let i = 0; i < evidence.sourceIds.length; i += 1) {
      if (!scopedBatch!.sourceFloors.has(evidence.sourceIds[i]!)) {
        return store({ allow: false, reason: "held" });
      }
    }
    const original = sensitivity(page.data["sensitivity"]);
    if (original === null) {
      label = null;
    } else {
      let raised: Sensitivity = original;
      for (let i = 0; i < evidence.sourceIds.length; i += 1) {
        raised = raiseSensitivity(raised, scopedBatch!.sourceFloors.get(evidence.sourceIds[i]!)!);
      }
      label = raised;
    }
  } else {
    const preverifiedAllowed =
      sourceCtx.principal.kind === "owner" && sourceCtx.selection === undefined
        ? read?.preverifiedSourcesAllowed?.(page, sourcePurpose, historicalSnapshot)
        : undefined;
    if (
      preverifiedAllowed === false ||
      (preverifiedAllowed === undefined &&
        !sourceEventsAllowed(sourceCtx.db, evidence.sourceIds, {
          owner: sourceCtx.principal.kind === "owner",
          purpose: sourcePurpose,
          ...(read === undefined ? {} : { grantOf: read.grantOf }),
        }))
    ) {
      return store({ allow: false, reason: "held" });
    }
    const original = sensitivity(page.data["sensitivity"]);
    label = original === null ? null : sourceSensitivity(sourceCtx.db, evidence.sourceIds, original, read?.grantOf);
  }
  if (label === null) return store({ allow: false, reason: "missing_sensitivity" });
  const recordedTaint = asTaint(page.data["taint"]);
  if (recordedTaint === null) return store({ allow: false, reason: "missing_taint" });
  // Earlier typed model pages may have a receipted clean stamp. Tighten their
  // served trust class without rewriting the immutable receipt or page image.
  const receipt =
    recordedTaint !== "quoted" && evidence.revision.authority === "model_inference"
      ? getWorldCanonReceipt(sourceCtx.db, evidence.revision.receipt_id)
      : null;
  const taint = receipt !== null ? "quoted" : recordedTaint;
  if (unconstrainedOwner) {
    return store({ allow: true, sensitivity: label, taint, evidence });
  }
  // A page is as old as its evidence and carries the classes of its sources.
  const decision = authorize(grant, {
    ...scopeForSources(sourceCtx, page, evidence.sourceIds, grant),
    sensitivity: label,
  });
  return store(
    decision.allow
      ? { allow: true, sensitivity: label, taint, evidence }
      : { allow: false, reason: decision.reason },
  );
}

export function canonChunk(
  index: CanonIndex,
  page: CanonPage,
  decision: { sensitivity: Sensitivity; taint: PageTaint; evidence?: Extract<LivePageEvidence, { admitted: true }> },
  excerpt: string,
  truncated: boolean,
  preverified = false,
): CanonChunk {
  let evidence: LivePageEvidence;
  if (preverified && decision.evidence !== undefined) {
    evidence = decision.evidence;
  } else {
    assertCanonReadAdmission(index.sourceContext, page);
    if (index.generation !== canonReadGeneration(index.sourceContext.db)) throw new ServeError("held", "canon changed during request; retry");
    evidence = assessLivePageEvidence(index.sourceContext.db, page, undefined, index.sourceContext);
    if (!evidence.admitted || !sourceEventsAllowed(index.sourceContext.db, evidence.sourceIds, {
      owner: index.sourceContext.principal.kind === "owner",
      purpose: index.sourceContext.sourcePurpose ?? "recall",
    })) throw new ServeError("held", "canon evidence unavailable");
  }
  const redactor = redactorOf(index.sourceContext);
  return {
    page_id: redactor.text(page.id),
    path: redactor.text(page.relPath),
    title: redactor.text(stringField(page, "title") ?? ""),
    type: stringField(page, "type") ?? "",
    sensitivity: decision.sensitivity,
    taint: decision.taint,
    authority: evidence.revision.authority,
    subjects: [...stringArray(page.data["subjects"])],
    sources: [...stringArray(page.data["sources"])],
    excerpt,
    truncated,
  };
}

/**
 * Code-point safe, so a surrogate pair at the boundary is never split. The
 * body is redacted before it is cut, so a secret straddling the cut is gone
 * whole rather than left half-visible.
 */
export function excerptOf(
  body: string,
  maxChars: number,
  ctx: ServeContext,
  style: "lines" | "inline" = "lines",
): { excerpt: string; truncated: boolean } {
  const bounded = boundScrubText(body, maxChars * 2 + 4096);
  const redactor = redactorOf(ctx);
  const served = redactor.text(bounded.text, { offset: 0, span: maxChars + 1, inline: style === "inline" });
  return {
    excerpt: redactor.text(served, { offset: 0, span: maxChars }),
    truncated: bounded.truncated || Array.from(served).length > maxChars,
  };
}
