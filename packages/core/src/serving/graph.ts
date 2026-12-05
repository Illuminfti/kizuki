import type { Database } from "bun:sqlite";
import { readScopedGraph } from "./v2/graph";
import { normalizeReadArgs, type GraphArgsV2 } from "./v2/read-input";
import { stringArray } from "../vault/pages";
import { bareRetrievalId } from "../retrieval/ids";
import { visibleIndexDegraded } from "./index-health";
import { authorize } from "../agents";
import { tableExists } from "../ledger/schema";
import { linkIndexFromPages, resolveWikilink } from "../graph/resolve";
import type { AuditDenial, Grant } from "../agents";
import { neighbors, neighborsForServing, wikilinks } from "../graph/graph";
import type { GraphEdge, GraphEdgeKind } from "../graph/graph";
import { enumOf, identifier } from "./arguments";
import { registerServingCacheTrimmer } from "./cache-registry";
import { createPageReadAccess, eligible, loadCanon, ownerDbStamp, pageDecision, pageScope } from "./canon";
import type { CanonIndex, CanonReadAccess } from "./canon";
import { auditArguments, gateAsync } from "./gate";
import type { Served } from "./gate";
import { authorizeEventsBatch, createSourceGrantLookup, eventDecision, readServableEvents } from "./ledger";
import type { EventDecisionResult, ServableEvent } from "./ledger";
import type { SourceGrantLookup } from "../ledger/source-grants";
import { retrievalGraphEdges } from "./retrieval";
import { graphServingScope, requiresClassScopedGraph } from "./graph-scope";
import { ServeError } from "./types";
import type { ServeContext, ResponseContract, ResponseEnvelope } from "./types";
import { ENVELOPE_SCHEMA } from "./types";

const GRAPH_EDGE_KINDS = ["wikilink", "subject", "source"] as const;

const MAX_EDGES = 100;

let ownerNonPrivateEdgesCache = new WeakMap<Database, { stamp: string; hasNonPrivate: boolean }>();
registerServingCacheTrimmer(() => {
  ownerNonPrivateEdgesCache = new WeakMap();
});

/**
 * Owner-only check: false only when every row in `graph_edges` falls within the
 * `"private"` ceiling, so an unfiltered owner audit pass cannot discover extra edges.
 */
function ownerHasNonPrivateGraphEdges(db: Database): boolean {
  const stamp = ownerDbStamp(db);
  if (stamp !== null) {
    const cached = ownerNonPrivateEdgesCache.get(db);
    if (cached !== undefined && cached.stamp === stamp) return cached.hasNonPrivate;
  }
  const hasNonPrivate =
    !tableExists(db, "graph_edges") ||
    db
      .query(
        "SELECT 1 FROM graph_edges WHERE sensitivity NOT IN ('public','personal','private') OR dest_sensitivity NOT IN ('public','personal','private') LIMIT 1",
      )
      .get() !== null;
  if (stamp !== null) ownerNonPrivateEdgesCache.set(db, { stamp, hasNonPrivate });
  return hasNonPrivate;
}

export interface GraphArgs {
  id: string;
  /** A typed caller is held to the bound; `depthOf` re-checks the rest. */
  depth?: 1 | 2;
  kinds?: GraphEdgeKind[];
}

export interface GraphData {
  scoped?: import("../contracts/scoped-tools").GraphDataV2;
  /** Internal typed request anchor, projected explicitly for v2. */
  anchor?: import("../contracts/scoped-tools").GraphAnchorV2;
  id: string;
  edges: GraphEdge[];
  truncated: boolean;
  degraded?: string[];
}

function depthOf(value: unknown): 1 | 2 {
  if (value === undefined) return 1;
  if (value !== 1 && value !== 2) {
    throw new ServeError(
      "invalid_arguments",
      "invalid arguments: depth: must be 1 or 2",
    );
  }
  return value;
}

function kindsOf(
  value: GraphEdgeKind[] | undefined,
): GraphEdgeKind[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw new ServeError(
      "invalid_arguments",
      "invalid arguments: kinds: must be a non-empty array",
    );
  }
  const kinds = value.map((kind) => enumOf("kinds", kind, GRAPH_EDGE_KINDS));
  if (new Set(kinds).size !== kinds.length) {
    throw new ServeError(
      "invalid_arguments",
      "invalid arguments: kinds: must not repeat an entry",
    );
  }
  return kinds;
}

type PageDecision = ReturnType<typeof pageDecision>;

function edgeKey(edge: GraphEdge): string {
  return `${edge.src}\u0000${edge.dst}\u0000${edge.kind}`;
}

function classifyGraph(
  edges: GraphEdge[],
  index: CanonIndex,
  grant: Grant,
  facts: Map<string, ServableEvent>,
  seen: Set<string>,
  collect: boolean,
  decisions: Map<string, PageDecision>,
  allowUnresolvedWikilink: boolean,
  readAccess?: CanonReadAccess,
  grantOf?: SourceGrantLookup,
  eventDecisions?: Map<string, EventDecisionResult>,
): { kept: GraphEdge[]; withheld: AuditDenial[] } {
  const kept: GraphEdge[] = [];
  const withheld: AuditDenial[] = [];
  const decisionFor = (page: CanonIndex["pages"][number]): PageDecision => {
    const cached = decisions.get(page.id);
    if (cached !== undefined) return cached;
    const resolved = pageDecision(index, grant, page, readAccess);
    decisions.set(page.id, resolved);
    return resolved;
  };
  for (const edge of edges) {
    const key = edgeKey(edge);
    if (seen.has(key)) continue;
    seen.add(key);

    const source = index.byId.get(edge.src);
    // A stale edge whose page is gone or retracted is dropped, not counted.
    if (source === undefined || !eligible(source)) continue;
    const sourceDecision = decisionFor(source);
    if (!sourceDecision.allow) {
      withheld.push({ id: source.id, reason: sourceDecision.reason });
      continue;
    }

    switch (edge.kind) {
      case "wikilink": {
        const target = index.byId.get(edge.dst);
        // Raw leftover text is the servable page's own prose. Resolution
        // already happened at index time.
        if (target === undefined) {
          if (collect && allowUnresolvedWikilink) kept.push(edge);
          continue;
        }
        if (!eligible(target)) continue;
        const targetDecision = decisionFor(target);
        if (!targetDecision.allow) {
          withheld.push({ id: target.id, reason: targetDecision.reason });
          continue;
        }
        if (collect) kept.push(edge);
        continue;
      }
      case "subject": {
        if (grant.subjects !== null && !grant.subjects.includes(edge.dst)) {
          withheld.push({ id: edge.dst, reason: "subject_out_of_scope" });
          continue;
        }
        if (collect) kept.push(edge);
        continue;
      }
      case "source": {
        const event = facts.get(edge.dst);
        if (event === undefined) continue;
        const eventAccess =
          eventDecisions?.get(event.event_id) ??
          eventDecision(grant, event, index.sourceContext, grantOf);
        if (!eventAccess.allow) {
          withheld.push({ id: event.event_id, reason: eventAccess.reason });
          continue;
        }
        if (collect) kept.push(edge);
        continue;
      }
      default: {
        const _exhaustive: never = edge.kind;
        throw new Error(`unexpected graph edge kind: ${_exhaustive}`);
      }
    }
  }
  return { kept, withheld };
}

export async function serveGraph<C extends ResponseContract = typeof ENVELOPE_SCHEMA>(
  ctx: ServeContext,
  args: GraphArgs | GraphArgsV2,
  contract: C = ENVELOPE_SCHEMA as C,
): Promise<ResponseEnvelope<GraphData, C, import("../contracts/scoped-tools").GraphDataV2>> {
  return gateAsync(
    ctx,
    "graph_neighbors",
    auditArguments(args),
    async ({ ctx }): Promise<Served<GraphData>> => {
    const normalized = normalizeReadArgs(ctx, "graph_neighbors", args, contract);
    ctx = normalized.ctx;
    const request = normalized.args as unknown as GraphArgs;
      const grant: Grant = ctx.principal.grant;
      const depth = depthOf(request.depth);
      const kinds = kindsOf(request.kinds);
      if (normalized.anchor !== undefined) return readScopedGraph(ctx, normalized.anchor, depth, kinds);
      const id = identifier("id", request.id);

      const walked =
        kinds === undefined && !requiresClassScopedGraph(ctx)
          ? await retrievalGraphEdges(ctx, id, {
              hops: depth,
              limit: MAX_EDGES,
              ceiling: grant.ceiling,
            })
          : { ok: false as const, edges: [], truncated: false, degraded: [] };
      // Re-read current canon only after the engine finishes.
      const index = loadCanon(ctx);
      const grantOf = createSourceGrantLookup(ctx.db);
      const readAccess = createPageReadAccess(index, grant, grantOf);
      const decisions = new Map<string, PageDecision>();
      const root = index.byId.get(id);
      if (root !== undefined) {
        if (!eligible(root)) {
          return {
            canon: [],
            quoted: [],
            withheld: [],
            data: { ...(normalized.anchor === undefined ? {} : { anchor: normalized.anchor }), id, edges: [], truncated: false },
          };
        }
        const decision = pageDecision(index, grant, root, readAccess);
        decisions.set(root.id, decision);
        if (!decision.allow) {
          return {
            canon: [],
            quoted: [],
            withheld: [{ id: root.id, reason: decision.reason }],
            data: { ...(normalized.anchor === undefined ? {} : { anchor: normalized.anchor }), id, edges: [], truncated: false,
              ...(visibleIndexDegraded(index, grant, "graph", [root]) ? { degraded: ["index-degraded"] } : {}),
            },
          };
        }
      }

      const query = {
        depth,
        limit: MAX_EDGES,
        ...(kinds === undefined ? {} : { kinds }),
      };
      const authorizedDenials: AuditDenial[] = [];
      let scopedTruncated = false;
      let scopedFloor: (() => ReturnType<typeof neighborsForServing>) | undefined;
      if (ctx.principal.kind !== "owner") {
        const authorizedDecisions = new Map<string, PageDecision>(decisions);
        const accept = (edge: GraphEdge): boolean => {
          const facts = edge.kind === "source" ? readServableEvents(ctx.db, [edge.dst]) : new Map<string, ServableEvent>();
          const classified = classifyGraph([edge], index, grant, facts, new Set(), true, authorizedDecisions, true, readAccess, grantOf);
          const allow = classified.kept.length > 0;
          if (authorizedDenials.length < MAX_EDGES) authorizedDenials.push(...classified.withheld);
          return allow;
        };
        scopedFloor = () => {
          const result = neighborsForServing(ctx.db, id, { ...query, ceiling: grant.ceiling, filter: accept }, graphServingScope(index, grant, page => {
            const cached = authorizedDecisions.get(page.id);
            if (cached !== undefined) return cached;
            const resolved = pageDecision(index, grant, page, readAccess);
            authorizedDecisions.set(page.id, resolved);
            return resolved;
          }));
          scopedTruncated ||= result.truncated;
          return result;
        };
      }
      const found = walked.ok
        ? {
            id,
            edges: walked.edges,
            truncated: walked.truncated,
          }
        : ctx.principal.kind === "owner"
          ? neighbors(ctx.db, id, { ...query, ceiling: grant.ceiling })
          : scopedFloor!();
      // Ceiling shapes the served cap on the local floor. A configured
      // engine already applied the requested ceiling; core still authorizes.
      let auditEdges: GraphEdge[] = [];
      if (
        ctx.principal.kind === "owner" &&
        !walked.ok &&
        grant.ceiling !== undefined &&
        (grant.ceiling !== "private" || ownerHasNonPrivateGraphEdges(ctx.db))
      ) {
        const foundKeys = new Set(found.edges.map(edgeKey));
        auditEdges = neighbors(ctx.db, id, query).edges.filter(
          (edge) => !foundKeys.has(edgeKey(edge)),
        );
      }
      const sourceEdgeIds: string[] = [];
      for (const edge of found.edges) if (edge.kind === "source") sourceEdgeIds.push(edge.dst);
      for (const edge of auditEdges) if (edge.kind === "source") sourceEdgeIds.push(edge.dst);
      let facts: Map<string, ServableEvent>;
      let eventDecisions: Map<string, EventDecisionResult>;
      if (sourceEdgeIds.length === 0) {
        facts = new Map();
        eventDecisions = new Map();
      } else {
        facts = readServableEvents(ctx.db, sourceEdgeIds);
        const uniqueEvents: ServableEvent[] = [];
        const seenEventIds = new Set<string>();
        for (const dst of sourceEdgeIds) {
          const ev = facts.get(dst);
          if (ev !== undefined && !seenEventIds.has(ev.event_id)) {
            seenEventIds.add(ev.event_id);
            uniqueEvents.push(ev);
          }
        }
        eventDecisions = authorizeEventsBatch(index.sourceContext, grant, uniqueEvents, grantOf);
      }
      const seen = new Set<string>();
      const served = classifyGraph(
        found.edges,
        index,
        grant,
        facts,
        seen,
        true,
        decisions,
        !walked.ok,
        readAccess,
        grantOf,
        eventDecisions,
      );
      // Supplement every agent traversal, independently of the provider's raw
      // overflow flag. Only the scoped floor can prove authorized overflow.
      if (walked.ok && ctx.principal.kind !== "owner") {
        const floor = scopedFloor!();
        const extraSourceIds = floor.edges.filter(edge => edge.kind === "source").map(edge => edge.dst);
        const extraFacts = extraSourceIds.length === 0 ? new Map<string, ServableEvent>() : readServableEvents(ctx.db, extraSourceIds);
        const extra = classifyGraph(floor.edges, index, grant, extraFacts, seen, true, decisions, true, readAccess, grantOf);
        served.kept.push(...extra.kept);
        served.withheld.push(...extra.withheld);
      }
      const hidden = auditEdges.length === 0
        ? { kept: [] as GraphEdge[], withheld: [] as AuditDenial[] }
        : classifyGraph(
            auditEdges,
            index,
            grant,
            facts,
            seen,
            false,
            decisions,
            !walked.ok,
            readAccess,
            grantOf,
            eventDecisions,
          );

      // Empty replies can still omit authorized subject, source or prose links.
      // When root is present, `index.pages` is equivalent to `permitted` inside
      // `visibleIndexDegraded` and hits the caller-visible index health cache.
      let related: readonly CanonIndex["pages"][number][] = index.pages;
      if (root === undefined) {
        const permitted = index.pages.filter(page => authorize(grant, pageScope(index.sourceContext, page, grant)).allow);
        const links = linkIndexFromPages(permitted);
        related = permitted.filter(page =>
          ((kinds === undefined || kinds.includes("subject"))
            && (grant.subjects === null || grant.subjects.includes(id)) && stringArray(page.data["subjects"]).includes(id))
          || ((kinds === undefined || kinds.includes("source"))
            && stringArray(page.data["sources"]).some(source => bareRetrievalId(source) === bareRetrievalId(id)))
          || ((kinds === undefined || kinds.includes("wikilink"))
            && wikilinks(page.body).some(target => (resolveWikilink(links, target) ?? target) === id)));
      }
      return {
        canon: [],
        quoted: [],
        withheld: [...served.withheld, ...hidden.withheld, ...authorizedDenials],
        authorization: {
          pages: [...new Set(served.kept.flatMap((edge) => [edge.src, ...(edge.kind === "wikilink" && index.byId.has(edge.dst) ? [edge.dst] : [])]))]
            .map((id) => ({ id, hash: index.byId.get(id)!.contentHash })),
          events: served.kept.filter((edge) => edge.kind === "source").map((edge) => ({ id: edge.dst })),
        },
        data: {
          ...(normalized.anchor === undefined ? {} : { anchor: normalized.anchor }),
          id,
          edges: served.kept.slice(0, MAX_EDGES),
          truncated: (ctx.principal.kind === "owner" ? found.truncated : scopedTruncated) || served.kept.length > MAX_EDGES,
          ...(visibleIndexDegraded(index, grant, "graph", related) ? { degraded: ["index-degraded"] } : {}),
        },
      };
    },
    contract,
  );
}
