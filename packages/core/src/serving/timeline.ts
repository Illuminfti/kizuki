import { normalizeReadArgs, type TimelineArgsV2 } from "./v2/read-input";
import { timelineAuditCandidates } from "../query/timeline";
import type { TimelineOptions } from "../query/timeline";
import {
  day,
  identifier,
  resolvedSubjectIdentifier,
  limit,
  rfc3339,
  scopedSubjects,
  scopedTypes,
  scopedWindow,
} from "./arguments";
import { auditArguments, gate } from "./gate";
import type { Served } from "./gate";
import { expandTimelineDetail, wantsTimelineExpansion } from "./expand";
import type { TimelineExpandData } from "./expand";
import {
  hasHistoryTreeArguments,
  resolveTimelineView,
  serveHistoryTreeDetail,
} from "./history";
import type { HistoryTreeData, HistoryTreeDataV2, HistoryTreeView } from "./history";
import {
  authorizeEventsBatch,
  collectAuthorizedTimeline,
  createSourceGrantLookup,
  ownerCannotHaveDeniedEvents,
  readServableEvents,
} from "./ledger";
import type { ServeContext, ResponseContract, ResponseEnvelope } from "./types";
import { ENVELOPE_SCHEMA, ENVELOPE_V2_SCHEMA, ServeError } from "./types";

const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;

export interface TimelineArgs {
  day?: string;
  since?: string;
  until?: string;
  subject?: string;
  connector_id?: string;
  kind?: string;
  limit?: number;
  /** Opt-in view selector: "flat" (default) or "tree" (extractive history tree). */
  view?: HistoryTreeView;
  /** Opaque snapshot-bound traversal handle (`ht1:...`) for `view="tree"`. */
  node?: string;
  /** UTF-8 byte budget (128..8192, default 2048) for `view="tree"`. */
  budget_bytes?: number;
  /** Camel-case alias for `budget_bytes`. */
  budgetBytes?: number;
  /** Expand one captured record by its evidence id. Not a list filter. */
  event_id?: string;
  /** Code-point offset into the served captured text. */
  offset?: number;
  /** Code points to return. Defaults to 512, capped at 2000. */
  span?: number;
  /** When set, a mismatch withholds the text and the current digest. */
  integrity?: string;
}

export type { TimelineExpandData } from "./expand";

export function serveTimeline<C extends ResponseContract = typeof ENVELOPE_SCHEMA>(
  ctx: ServeContext,
  args: (TimelineArgs | TimelineArgsV2) & { view: "tree" },
  contract?: C,
): ResponseEnvelope<HistoryTreeData, C, HistoryTreeDataV2>;
export function serveTimeline<C extends ResponseContract = typeof ENVELOPE_SCHEMA>(
  ctx: ServeContext,
  args: (TimelineArgs | TimelineArgsV2) & { view?: "flat" },
  contract?: C,
): ResponseEnvelope<TimelineExpandData | undefined, C, null>;
export function serveTimeline<C extends ResponseContract = typeof ENVELOPE_SCHEMA>(
  ctx: ServeContext,
  args: TimelineArgs | TimelineArgsV2,
  contract?: C,
): ResponseEnvelope<TimelineExpandData | HistoryTreeData | undefined, C, HistoryTreeDataV2 | null>;
export function serveTimeline<C extends ResponseContract = typeof ENVELOPE_SCHEMA>(
  ctx: ServeContext,
  args: TimelineArgs | TimelineArgsV2,
  contract: C = ENVELOPE_SCHEMA as C,
): ResponseEnvelope<TimelineExpandData | HistoryTreeData | undefined, C, HistoryTreeDataV2 | null> {
  return gate(ctx, "timeline", auditArguments(args), ({ ctx }): Served<TimelineExpandData | HistoryTreeData | undefined> => {
    const normalized = normalizeReadArgs(ctx, "timeline", args, contract);
    ctx = normalized.ctx;
    const request = normalized.args as unknown as TimelineArgs;
    if (wantsTimelineExpansion(request)) {
      if (hasHistoryTreeArguments(request) || request.view !== undefined) {
        throw new ServeError(
          "invalid_arguments",
          "invalid arguments: event_id: cannot be combined with history tree options",
        );
      }
      return expandTimelineDetail(ctx, request);
    }
    if (resolveTimelineView(request) === "tree") {
      return serveHistoryTreeDetail(ctx, request, contract);
    }
    const grant = ctx.principal.grant;
    const window = scopedWindow(
      grant,
      request.since === undefined ? undefined : rfc3339("since", request.since),
      request.until === undefined ? undefined : rfc3339("until", request.until),
    );
    const subject =
      request.subject === undefined
        ? undefined
        : (contract === ENVELOPE_V2_SCHEMA ? resolvedSubjectIdentifier : identifier)("subject", request.subject);
    const kind =
      request.kind === undefined ? undefined : identifier("kind", request.kind);
    // `timeline` takes a single subject and kind, so these calls only check
    // membership; a scoped grant with neither argument is enforced in SQL.
    if (subject !== undefined) scopedSubjects(grant, [subject]);
    if (kind !== undefined) scopedTypes(grant, [kind]);

    const rows = limit("limit", request.limit, MAX_LIMIT, DEFAULT_LIMIT);
    const base: Omit<TimelineOptions, "ceiling"> = {
      ...(request.day === undefined ? {} : { day: day("day", request.day) }),
      ...window,
      ...(subject === undefined ? {} : { subject }),
      ...(request.connector_id === undefined
        ? {}
        : { connector_id: identifier("connector_id", request.connector_id) }),
      ...(kind === undefined ? {} : { kind }),
    };

    const { quoted, withheld, seen } = collectAuthorizedTimeline(ctx, base, rows);

    // Privileged denial enumeration belongs to the owner's audit read. A
    // scoped response must never materialize candidates outside its grant.
    if (ctx.principal.kind === "owner") {
      const grantOf = createSourceGrantLookup(ctx.db);
      if (!ownerCannotHaveDeniedEvents(ctx, grant, grantOf)) {
        const auditIds = timelineAuditCandidates(ctx.db, { ...base, limit: rows });
        const unseenIds = auditIds.filter((id) => !seen.has(id));
        if (unseenIds.length > 0) {
          const auditFacts = readServableEvents(ctx.db, unseenIds);
          const unseenEvents = unseenIds
            .map((id) => auditFacts.get(id))
            .filter((facts): facts is NonNullable<typeof facts> => facts !== undefined);
          const decisions = authorizeEventsBatch(ctx, grant, unseenEvents, grantOf);
          for (const id of unseenIds) {
            if (seen.has(id)) continue;
            seen.add(id);
            const decision = decisions.get(id);
            if (decision !== undefined && !decision.allow) withheld.push({ id, reason: decision.reason });
          }
        }
      }
    }

    return { canon: [], quoted, withheld };
  }, contract);
}
