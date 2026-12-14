import { resolve } from "node:path";
import { authorize, countAgents, SENSITIVITY_ORDER } from "../agents";
import { claimReadSql } from "../claims/read-scope";
import { tableExists, withTableSnapshot } from "../ledger/schema";
import { sourcePolicyEpoch, type SourceGrantLookup } from "../ledger/source-grants";
import { CanonAuthorityResolver, type CanonRevisionBasis } from "../canon/authority";
import { getWorldCanonReceipts } from "../canon/receipts";
import type { CanonPage } from "../vault/pages";
import { prefetchWorldReceiptClaims, ReceiptPairCursor } from "../world/pipeline/eligible";
import type { Sensitivity, Tool } from "../agents";
import { countClaims, countPendingRetrievalOps } from "../claims/store";
import { readDerivedMeta } from "../derived-meta";
import { getCheckpoint, listConnections } from "../ledger/connections";
import { count, isLiveExternalEvent } from "../ledger/ledger";
import { readSqliteRuntime } from "../ledger/runtime";
import type { SqliteRuntime } from "../ledger/runtime";
import { assessLivePageEvidence, assessWalkEvidence, hasAnyCanonRecoveryPending } from "../vault/provenance";
import { countReadableLiveClaims } from "./claims";
import { asSensitivity, asTaint, createPageReadAccess, eligible, loadHealthCanon, ownerDbStampState, pageDecision, pageScope, withHealthPageFacts, registerServingCacheTrimmer, type CanonReadAccess } from "./canon";
import { auditArguments, gate, principalName } from "./gate";
import type { ServeCall, Served } from "./gate";
import { buildHealthV2, type HealthV2Data, type HealthV2Rail } from "./health-v2";
import { grantCacheKey } from "./index-health";
import { authorizeEventsBatch, createSourceGrantLookup, readServableEvents } from "./ledger";
import { authorizedEventSql } from "../world/policy-sql";
import type { ServeContext, ResponseContract, ResponseEnvelope } from "./types";
import { ENVELOPE_SCHEMA, ENVELOPE_V2_SCHEMA } from "./types";

export type { HealthV2Data, HealthV2Rail };

/**
 * The owner sees the vault. An agent sees only counts over what its grant can
 * read, and only the connections that contribute to that view; the fields
 * marked owner-only are absent from its answer.
 */
export interface HealthData {
  /** Owner only. */
  runtime?: SqliteRuntime;
  principal: {
    kind: "owner" | "agent";
    name: string;
    ceiling: Sensitivity;
    tools: Tool[];
  };
  pages: {
    /** Pages this principal may read. */
    servable: number;
    /** The following diagnostics are owner only. */
    total?: number;
    active?: number;
    labeled?: number;
    /** Pages carrying a taint stamp: an unstamped page is served to nobody. */
    stamped?: number;
    held?: number;
    /** Page files the walk could not read or parse; none of them is served. */
    withheld?: number;
  };
  /** Unreadable paths and problems are owner only. */
  withheld_pages?: { path: string; problem: string }[];
  /** Events this principal may read. */
  events: number;
  /**
   * Claims the writer can act on that this principal may read. There is no
   * queue and no `pending`: a filed claim is live until something of higher
   * authority retires it.
   */
  live_claims: number;
  /**
   * Retrieval refreshes a write enqueued and the port has not taken yet
   * (RFC 0002 `4.6). A number above zero means the index is behind the
   * store, not that a write was lost. Owner only.
   */
  pending_retrieval_ops?: number;
  /** Owner only. */
  derived?: { search: string | null; graph: string | null };
  /** An agent gets `connector_id` and `source_key` of the connections it reads from, nothing else. */
  connections: {
    connector_id: string;
    source_key: string;
    connected_at?: string;
    last_run_at?: string | null;
    last_result?: {
      stored: number;
      duplicates: number;
      errors: number;
      proposals_created: number;
      withdrawn: number;
      retractions_filed: number;
    } | null;
  }[];
  /** Present for an agent when `events` or `live_claims` stopped at the bound one call counts to. */
  counts_capped?: true;
  /** Owner only. */
  agents?: { total: number; revoked: number; quarantined: number };
}

/** A bound on what one health call counts, so the call stays cheap on a large ledger. */
const AGENT_VIEW_CAP = 100_000;
const AGENT_VIEW_BATCH = 2_000;
const MAX_HEALTH_SNAPSHOT_CACHE = 16;

interface CachedHealthScan {
  active: number;
  labeled: number;
  stamped: number;
  servable: number;
  servablePageIds: string[];
}

// SQLite versions and total_changes() are only comparable on one handle.
let healthScanCaches = new WeakMap<ServeContext["db"], Map<string, CachedHealthScan>>();
registerServingCacheTrimmer(() => {
  healthScanCaches = new WeakMap();
});

interface SourceCount {
  source_key: string | null;
  n: number;
  required_fields: number;
}

/** For unfiltered tiers, the normal SQL already proves liveness, ceilings,
 * inherited classes, and the claim lifecycle. Inspect every reached grant
 * with the authoritative decoder. A source may contribute evidence even
 * when the first citation, which owns the count, belongs to another source.
 * Return null for anything that still needs per-record checks. */
function groupedCounts(
  ctx: ServeContext, where: string, bindings: (string | number)[], grantOf: SourceGrantLookup,
): { events: number | null; claims: number | null } | null {
  const grant = ctx.principal.grant;
  const db = ctx.db;
  if (ctx.selection !== undefined || grant.subjects !== null || grant.types !== null ||
      grant.since !== null || grant.until !== null || !tableExists(db, "claims") ||
      !tableExists(db, "source_event_bindings")) return null;
  const purpose = ctx.sourcePurpose ?? "recall";
  const gated = sourcePolicyEpoch(db) !== 0;
  // Grant lookup already rotates a bounded memo. Stream all proved
  // groups instead of replaying every candidate at group 257.
  const sum = (sql:string, params:(string|number)[]): number | null => {
    // Invalid groups fall back early. A plain Bun query() iterator can
    // retain its snapshot after early return, so own this cursor explicitly.
    using groups = db.prepare<SourceCount, (string|number)[]>(sql);
    let count = 0;
    for (const row of groups.iterate(...params, AGENT_VIEW_CAP)) {
      const mask = row.required_fields;
      if (!Number.isInteger(mask) || mask >= 16) return null;
      if (gated && row.source_key !== null) {
        const source = grantOf(row.source_key);
        if (!source || source.status !== "active" || !source.policy.purposes.includes(purpose) ||
            SENSITIVITY_ORDER[source.policy.sensitivity_floor] > SENSITIVITY_ORDER[grant.ceiling]) return null;
        const fields = source.policy.allowed_fields;
        if (((mask & 1 || purpose==="extract") && !fields.includes("text")) ||
            ((mask & 2) && !fields.includes("subjects")) ||
            ((mask & 4) && !fields.includes("attachments")) ||
            ((mask & 8) && !fields.includes("metadata"))) return null;
      }
      count += row.n;
    }
    return count;
  };
  // Evaluate the minimum required fields before grouping. The sorter
  // contains only source IDs, integer flags and (for claims) a first-ref
  // flag, never event payloads, subjects, metadata or attachment bodies.
  const flags = (e:string) => `(
    CASE WHEN octet_length(${e}.text)>0 THEN 1 ELSE 0 END
    + CASE WHEN ${e}.subjects='[]' THEN 0
           WHEN json_valid(${e}.subjects) THEN CASE
             WHEN json_type(${e}.subjects)<>'array' OR EXISTS (
               SELECT 1 FROM json_each(${e}.subjects) s WHERE s.type='null') THEN 16
             WHEN json_array_length(${e}.subjects)>0 THEN 2 ELSE 0 END
           ELSE 16 END
    + CASE WHEN ${e}.attachments='[]' THEN 0
           WHEN json_valid(${e}.attachments) THEN CASE
             WHEN json_type(${e}.attachments)='array' AND json_array_length(${e}.attachments)=0 THEN 0 ELSE 4 END
           ELSE 4 END
    + CASE WHEN ${e}.metadata='{}' THEN 0 ELSE 8 END
    + CASE WHEN instr(${e}.event_id, ':') = 0 AND octet_length(${e}.event_id) BETWEEN 1 AND 128
              AND instr(${e}.event_id,char(0))=0 THEN 0 ELSE 16 END
  )`;
  const events = sum(`
    WITH admitted AS (
      SELECT event_id,${flags("events")} AS required_fields FROM events
       WHERE (${where}) AND events.event_id > '' ORDER BY events.event_id LIMIT ?
    )
    SELECT b.source_key,count(*) AS n,e.required_fields
      FROM admitted e LEFT JOIN source_event_bindings b ON b.event_id=e.event_id
     GROUP BY b.source_key,required_fields`, bindings);
  const scope = claimReadSql(db, { grant, source:{ owner:false, purpose, grantOf } }, "claims", true);
  const claims = sum(`
    WITH admitted AS (
      SELECT provenance FROM claims WHERE status = 'live' AND (${scope.sql})
       ORDER BY created_at, claim_id LIMIT ?
    )
    -- The LIMIT on the inner projection keeps it a coroutine. Without this
    -- boundary, flattening copies text, subjects, attachments and metadata
    -- into each sorter record to recompute the expression after grouping.
    SELECT b.source_key,sum(b.first_ref) AS n,b.required_fields
      FROM (
        SELECT b.source_key AS source_key,ref.key=0 AS first_ref,${flags("e")} AS required_fields
          FROM admitted c JOIN json_each(c.provenance) ref JOIN events e ON e.event_id=ref.value
          LEFT JOIN source_event_bindings b ON b.event_id=e.event_id
         LIMIT -1 OFFSET 0
      ) b
     GROUP BY b.source_key,required_fields`, scope.bindings);
  return {events,claims};
}

function countEventRows(
  ctx: ServeContext, where: string, bindings: (string | number)[], grantOf: SourceGrantLookup,
): number {
  const grant = ctx.principal.grant;
  let events = 0;
  let scanned = 0;
  let afterId = "";
  const pageStmt = ctx.db.query<{ event_id: string }, (string | number)[]>(
    `SELECT events.event_id FROM events WHERE (${where}) AND events.event_id > ? ORDER BY events.event_id LIMIT ?`,
  );
  while (scanned < AGENT_VIEW_CAP) {
    const take = Math.min(AGENT_VIEW_BATCH, AGENT_VIEW_CAP - scanned);
    const batch = pageStmt.all(...bindings, afterId, take);
    if (batch.length === 0) break;
    scanned += batch.length;
    afterId = batch[batch.length - 1]!.event_id;
    const facts = readServableEvents(ctx.db, batch.map(row => row.event_id));
    // The fact map contains both bare and typed aliases for each event.
    // Preserve the ordered SQL candidates, counting each at most once.
    const candidates = batch.flatMap(row => {
      const fact = facts.get(row.event_id);
      return fact === undefined || fact.event_id !== row.event_id ? [] : [fact];
    });
    const decisions = authorizeEventsBatch(ctx, grant, candidates, grantOf);
    for (const fact of candidates) if (decisions.get(fact.event_id)?.allow) events += 1;
    if (batch.length < take) break;
  }
  return events;
}

/** What the principal reads, counted and listed only after SQL authorization. */
function readableView(ctx: ServeContext, grantOf: SourceGrantLookup): { events: number; connections: { connector_id: string; source_key: string }[]; claims: number; capped: boolean } {
  const permitted = authorizedEventSql(ctx, true);
  const where = permitted.clauses.join(" AND ");
  const grouped = groupedCounts(ctx, where, permitted.bindings, grantOf);
  // One exceptional reference must not force a second unrelated scan.
  const events = grouped?.events ?? countEventRows(ctx, where, permitted.bindings, grantOf);
  const claims = grouped?.claims ?? countReadableLiveClaims(ctx, AGENT_VIEW_CAP, grantOf);
  // A connector may have many accounts. Only an exact source binding proves
  // which connection contributed readable evidence; legacy guesses fail closed.
  const connections = ctx.db.query<{ connector_id: string; source_key: string }, (string | number)[]>(`
    SELECT connections.connector_id, connections.source_key FROM connections
    WHERE connections.disconnected_at IS NULL AND EXISTS (
      SELECT 1 FROM source_event_bindings binding JOIN events ON events.event_id=binding.event_id
      WHERE binding.source_key=connections.source_key AND events.connector_id=connections.connector_id AND ${where}
    ) ORDER BY connections.connector_id, connections.source_key
  `).all(...permitted.bindings);
  if (sourcePolicyEpoch(ctx.db)>0) {
    for (const connection of connections) {
      if (grantOf(connection.source_key)?.status!=="active") throw new Error("invalid connection source");
    }
  }
  return { events, connections, claims, capped: events >= AGENT_VIEW_CAP || claims >= AGENT_VIEW_CAP };
}

function visibleHealthStamp(
  ctx: ServeContext,
  index: ReturnType<typeof loadHealthCanon>,
  includeArchived: boolean,
): string | null {
  // Page authority can change when a fresh tombstone matches a cited
  // record, even if the page, its receipts and the grant set are identical.
  // Never reuse scoped decisions or expose global invalidation to a reader.
  if (ctx.selection !== undefined || ctx.principal.kind !== "owner") return null;
  const { stamp: ownerStamp, cacheable } = ownerDbStampState(ctx.db, true);
  if (ownerStamp === null || !cacheable) return null;
  const hasher = new Bun.CryptoHasher("sha256");
  for (const p of index.pages) hasher.update(`${p.relPath}\0${p.id}\0${p.contentHash}\n`);
  return `${resolve(ctx.vaultPath)}|owner|${includeArchived ? "1" : "0"}|${ownerStamp}|${hasher.digest("hex")}|${grantCacheKey(ctx, ctx.principal.grant)}`;
}

// A batch lives only for this synchronous projection. Use the same path and
// content-hash proof as the scalar check, including the entire receipt chain.
const RECEIPT_PAGE_BATCH = 32;
function scopedReceiptBatch(
  ctx: ServeContext, pages: readonly CanonPage[], resolver: CanonAuthorityResolver, cursor: ReceiptPairCursor,
) {
  const revisions = new Map<string, CanonRevisionBasis>();
  try {
    for (const page of pages) {
      const revision = resolver.basis(page.relPath, page.contentHash);
      if (revision !== null) revisions.set(page.relPath, revision);
    }
    const receipts = getWorldCanonReceipts(ctx.db, Array.from(revisions.values(), r => r.receipt_id));
    const pageBudget = prefetchWorldReceiptClaims(ctx, Array.from(receipts.values(), r => r.basis.after ?? []), cursor);
    const authority = {
      basis(path: string, hash: string) {
        const revision = revisions.get(path);
        return revision?.after_hash === hash ? revision : null;
      },
    };
    return { authority, receipts, pageBudget };
  } catch {
    // One corrupt record must still fail closed for its own page only.
    return undefined;
  }
}

export function serveHealth<C extends ResponseContract = typeof ENVELOPE_SCHEMA>(ctx: ServeContext, contract: C = ENVELOPE_SCHEMA as C): ResponseEnvelope<HealthData, C> {
  // Establish a clean owner baseline outside the call's read transaction.
  // Never publish (or memoize) an envelope from a caller-owned transaction.
  if (ctx.principal.kind === "owner" && !ctx.db.inTransaction) ownerDbStampState(ctx.db);
  const project = ({ ctx }: ServeCall): Served<HealthData> => {
    const grant = ctx.principal.grant;
    const includeArchived = ctx.principal.kind === "owner";
    const index = loadHealthCanon(ctx);
    const cacheKey = visibleHealthStamp(ctx, index, includeArchived);

    let healthScanCache = healthScanCaches.get(ctx.db);
    let scan = cacheKey === null ? undefined : healthScanCache?.get(cacheKey);
    const grantOf = createSourceGrantLookup(ctx.db);
    if (scan === undefined) {
      using cursor = new ReceiptPairCursor();
      let readAccess: CanonReadAccess;
      if (ctx.principal.kind === "owner" && ctx.selection === undefined) {
        const baseReadAccess = createPageReadAccess(index, grant, grantOf);
        const purpose = ctx.sourcePurpose ?? "recall";
        const eligibleLivePages = index.pages.filter((page) => !index.deniedPaths.has(page.relPath) && eligible(page));
        const walkEvidence = eligibleLivePages.length > 0
          ? assessWalkEvidence(ctx.db, eligibleLivePages, purpose)
          : null;
        readAccess = {
          ...baseReadAccess,
          skipDecisionCache: true,
          evidence: (page, context, historical = false) => {
            if (!historical && walkEvidence !== null) {
              const entry = walkEvidence.get(page.relPath);
              if (entry !== undefined) return entry.evidence;
            }
            return baseReadAccess.evidence(page, context, historical);
          },
          ...(walkEvidence === null
            ? {}
            : {
                preverifiedSourcesAllowed: (page, requestedPurpose, historical) => {
                  if (historical || requestedPurpose !== purpose) return undefined;
                  return walkEvidence.get(page.relPath)?.derivable;
                },
              }),
        };
      } else {
        const skipRecovery = !hasAnyCanonRecoveryPending(ctx.db);
        // Build one shared authority resolver + source grant / live event caches
        // instead of CanonAccessPhase (which self-invalidates inside transactions).
        const prefetch = ctx.principal.kind === "agent" && ctx.selection === undefined &&
          ctx.worldReadBudget === undefined && ctx.db.inTransaction;
        const candidates = index.pages.filter(page => !index.deniedPaths.has(page.relPath) &&
          (!prefetch || !index.holds.has(page.relPath)) && eligible(page) && authorize(grant, pageScope(ctx, page, grant)).allow);
        const resolver = new CanonAuthorityResolver(ctx.db, candidates.map(page => page.relPath));
        const positions = new Map(candidates.map((page, i) => [page.relPath, i]));
        let batch: ReturnType<typeof scopedReceiptBatch>;
        let next = 0;
        const liveEvents = new Map<string, boolean>();
        const liveExternalEvent = (id: string): boolean => {
          const cached = liveEvents.get(id);
          if (cached !== undefined) return cached;
          const ok = isLiveExternalEvent(ctx.db, id);
          if (liveEvents.size < 65_536) liveEvents.set(id, ok);
          return ok;
        };
        readAccess = {
          evidence: (page, context, historical = false) => {
            const position = positions.get(page.relPath);
            if (prefetch && !historical && position !== undefined && position >= next && candidates.length > 1) {
              next = position + RECEIPT_PAGE_BATCH;
              batch = scopedReceiptBatch(ctx, candidates.slice(position, next), resolver, cursor);
            }
            const prepared = !historical && batch?.authority.basis(page.relPath, page.contentHash) ? batch : undefined;
            const budget = prepared?.pageBudget?.();
            return assessLivePageEvidence(
              ctx.db, page, position === undefined ? undefined : prepared?.authority ?? resolver,
              budget === undefined ? context : { ...context, worldReadBudget: budget },
              historical, liveExternalEvent, skipRecovery, prepared?.receipts,
            );
          },
          grantOf,
        };
      }

      let active = 0;
      let labeled = 0;
      let stamped = 0;
      let servable = 0;
      const servablePageIds: string[] = [];
      for (const page of index.pages) {
        const isLabeled = asSensitivity(page.data["sensitivity"]) !== null;
        const isStamped = asTaint(page.data["taint"]) !== null;
        if (isLabeled) labeled += 1;
        if (isStamped) stamped += 1;
        if (!eligible(page)) continue;
        active += 1;
        if (pageDecision(index, grant, page, readAccess).allow) {
          servable += 1;
          if (isLabeled && isStamped) servablePageIds.push(page.id);
        }
      }
      scan = { active, labeled, stamped, servable, servablePageIds };
      if (cacheKey !== null) {
        if (healthScanCache === undefined) {
          healthScanCache = new Map();
          healthScanCaches.set(ctx.db, healthScanCache);
        }
        if (healthScanCache.size >= MAX_HEALTH_SNAPSHOT_CACHE) {
          healthScanCache.delete(healthScanCache.keys().next().value!);
        }
        healthScanCache.set(cacheKey, scan);
      }
    }

    const { active, labeled, stamped, servable, servablePageIds } = scan;
    const view = ctx.principal.kind === "owner" ? null : readableView(ctx,grantOf);

    const principal = {
      kind: ctx.principal.kind,
      name: principalName(ctx.principal),
      ceiling: grant.ceiling,
      tools: [...grant.tools],
    };
    if (contract === ENVELOPE_V2_SCHEMA) {
      return {
        canon: [],
        quoted: [],
        withheld: [],
        data: buildHealthV2(
          ctx,
          view === null
            ? null
            : {
                events: view.events,
                claims: view.claims,
                connections: view.connections.length,
                capped: view.capped,
              },
          index,
          servablePageIds,
          grantOf,
        ) as unknown as HealthData,
      };
    }

    if (ctx.principal.kind !== "owner") {
      const scoped = view!;
      return {
        canon: [],
        quoted: [],
        withheld: [],
        data: {
          principal,
          pages: { servable },
          events: scoped.events,
          live_claims: scoped.claims,
          ...(scoped.capped ? { counts_capped: true as const } : {}),
          connections: scoped.connections,
        },
      };
    }

    const connections = listConnections(ctx.db).map((connection) => {
      const checkpoint = getCheckpoint(
        ctx.db,
        connection.connector_id,
        connection.source_key,
      );
      return {
        connector_id: connection.connector_id,
        source_key: connection.source_key,
        connected_at: connection.connected_at,
        last_run_at: checkpoint?.last_run_at ?? null,
        // `errors` is a count: the strings can carry paths from a connector.
        last_result:
          checkpoint === null
            ? null
            : {
                stored: checkpoint.last_result.stored,
                duplicates: checkpoint.last_result.duplicates,
                errors: checkpoint.last_result.errors.length,
                proposals_created: checkpoint.last_result.proposals_created,
                withdrawn: checkpoint.last_result.withdrawn,
                retractions_filed: checkpoint.last_result.retractions_filed,
              },
      };
    });

    return {
      canon: [],
      quoted: [],
      withheld: [],
      data: {
        runtime: readSqliteRuntime(ctx.db),
        principal,
        pages: {
          total: index.pages.length,
          active,
          labeled,
          stamped,
          servable,
          held: index.pages.filter((page) => index.holds.has(page.relPath))
            .length,
          withheld: index.withheld.length,
        },
        withheld_pages: index.withheld.map((entry) => ({ path: entry.relPath, problem: entry.reason })),
        events: count(ctx.db),
        live_claims: countClaims(ctx.db, { status: "live" }),
        pending_retrieval_ops: countPendingRetrievalOps(ctx.db),
        derived: {
          search: readDerivedMeta(ctx.db, "search")?.rebuilt_at ?? null,
          graph: readDerivedMeta(ctx.db, "graph")?.rebuilt_at ?? null,
        },
        connections,
        agents: countAgents(ctx.db),
      },
    };
  };
  const inspect = (call: ServeCall) => withTableSnapshot(call.ctx.db, () => {
    const shared = call.ctx.worldReadBudget;
    if (shared === undefined) return withHealthPageFacts(call.ctx, () => project(call));
    // Each attempt runs in a new transaction. A caller can share the cost
    // allowance across projections, never the evidence from an older read.
    const local = { ...shared };
    if (shared.verifiedClaims !== undefined) local.verifiedClaims = new WeakMap();
    try {
      return project({ ...call, ctx: { ...call.ctx, worldReadBudget: local } });
    } finally {
      shared.bytes = local.bytes;
      if (local.claimVerifications !== undefined) shared.claimVerifications = local.claimVerifications;
    }
  });
  return gate(ctx, "system_health", auditArguments({}), inspect, contract, inspect);
}
