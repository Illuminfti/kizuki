import { normalizeReadArgs, type TimelineArgsV2 } from "./v2/read-input";
import { timelineAuditCandidates } from "../query/timeline";
import type { TimelineOptions } from "../query/timeline";
import {
  day,
  flag,
  identifier,
  mediaTypeFilter,
  modalityFilter,
  resolvedSubjectIdentifier,
  limit,
  rfc3339,
  scopedSubjects,
  scopedTypes,
  scopedWindow,
  threadIdentifier,
} from "./arguments";
import { collectFilteredTimeline, optionalFlag, scanScopedLedgerEvents } from "./attachments";
import type { AttachmentModality } from "../retrieval/attachments";
import { auditArguments, gate } from "./gate";
import type { Served } from "./gate";
import { expandTimelineDetail, wantsTimelineExpansion } from "./expand";
import type { TimelineExpandData } from "./expand";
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
  /** Filter timeline entries to one exact thread, conversation, or channel. */
  thread_id?: string;
  /** Filter timeline entries to events with (`true`) or without (`false`) attachments. */
  has_attachments?: boolean;
  /** Filter timeline entries to events with an attachment matching this MIME type or prefix. */
  media_type?: string;
  /** Filter timeline entries to events with an attachment of this multimodal category. */
  modality?: AttachmentModality;
  /** Return full scrubbed captured text (up to 4096 code points) instead of the 160-point preview. */
  full_text?: boolean;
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
  args: TimelineArgs | TimelineArgsV2,
  contract: C = ENVELOPE_SCHEMA as C,
): ResponseEnvelope<TimelineExpandData | undefined, C, null> {
  return gate(ctx, "timeline", auditArguments(args), ({ ctx }): Served<TimelineExpandData | undefined> => {
    const normalized = normalizeReadArgs(ctx, "timeline", args, contract);
    ctx = normalized.ctx;
    const request = normalized.args as unknown as TimelineArgs;
    if (wantsTimelineExpansion(request)) return expandTimelineDetail(ctx, request);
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
    const threadId =
      request.thread_id === undefined ? undefined : threadIdentifier("thread_id", request.thread_id);
    const hasAttachments = optionalFlag("has_attachments", request.has_attachments);
    const mediaType =
      request.media_type === undefined ? undefined : mediaTypeFilter("media_type", request.media_type);
    const modality =
      request.modality === undefined ? undefined : modalityFilter("modality", request.modality);
    const fullText = flag("full_text", request.full_text);
    if (hasAttachments === false && (mediaType !== undefined || modality !== undefined)) {
      throw new ServeError(
        "invalid_arguments",
        "invalid arguments: has_attachments: false cannot be combined with media_type or modality",
      );
    }

    const base: Omit<TimelineOptions, "ceiling"> = {
      ...(request.day === undefined ? {} : { day: day("day", request.day) }),
      ...window,
      ...(subject === undefined ? {} : { subject }),
      ...(request.connector_id === undefined
        ? {}
        : { connector_id: identifier("connector_id", request.connector_id) }),
      ...(kind === undefined ? {} : { kind }),
    };

    const usesExtendedFilters =
      threadId !== undefined ||
      hasAttachments !== undefined ||
      mediaType !== undefined ||
      modality !== undefined ||
      fullText;

    const { quoted, withheld, seen } = usesExtendedFilters
      ? collectFilteredTimeline(
          ctx,
          {
            ...(base.day === undefined ? {} : { day: base.day }),
            ...(base.since === undefined ? {} : { since: base.since }),
            ...(base.until === undefined ? {} : { until: base.until }),
            ...(base.subject === undefined ? {} : { subject: base.subject }),
            ...(base.connector_id === undefined ? {} : { connector_id: base.connector_id }),
            ...(base.kind === undefined ? {} : { kind: base.kind }),
            ...(threadId === undefined ? {} : { thread_id: threadId }),
            ...(hasAttachments === undefined ? {} : { has_attachments: hasAttachments }),
            ...(mediaType === undefined ? {} : { media_type: mediaType }),
            ...(modality === undefined ? {} : { modality }),
            ...(fullText ? { full_text: true } : {}),
          },
          rows,
        )
      : collectAuthorizedTimeline(ctx, base, rows);

    // Privileged denial enumeration belongs to the owner's audit read. A
    // scoped response must never materialize candidates outside its grant.
    if (ctx.principal.kind === "owner") {
      const grantOf = createSourceGrantLookup(ctx.db);
      if (!ownerCannotHaveDeniedEvents(ctx, grant, grantOf)) {
        if (usesExtendedFilters) {
          const requiresAttachments =
            hasAttachments === true || mediaType !== undefined || modality !== undefined;
          const auditSources = scanScopedLedgerEvents(ctx, grant, {
            ...(base.day === undefined ? {} : { day: base.day }),
            ...(base.since === undefined ? {} : { since: base.since }),
            ...(base.until === undefined ? {} : { until: base.until }),
            ...(base.subject === undefined ? {} : { subjects: [base.subject] }),
            ...(base.connector_id === undefined ? {} : { connector_id: base.connector_id }),
            ...(base.kind === undefined ? {} : { kinds: [base.kind] }),
            ...(threadId === undefined ? {} : { thread_id: threadId }),
            ...(hasAttachments === false
              ? { has_attachments: false }
              : requiresAttachments
                ? { has_attachments: true }
                : {}),
            omitPolicy: true,
            order: "asc",
            limit: rows,
          }).filter((source) => !seen.has(source.event_id));
          if (auditSources.length > 0) {
            const decisions = authorizeEventsBatch(ctx, grant, auditSources, grantOf);
            for (const source of auditSources) {
              seen.add(source.event_id);
              const decision = decisions.get(source.event_id);
              if (decision !== undefined && !decision.allow) {
                withheld.push({ id: source.event_id, reason: decision.reason });
              }
            }
          }
        } else {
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
    }

    return { canon: [], quoted, withheld };
  }, contract);
}
