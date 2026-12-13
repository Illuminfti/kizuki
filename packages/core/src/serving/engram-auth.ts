import { SENSITIVITY_ORDER, isSensitivity } from "../agents";
import type { Principal, Sensitivity } from "../agents";
import { sha256Hex } from "../util/hash";
import { createPageReadAccess, eligible, loadCanon, pageDecision, type CanonIndex } from "./canon";
import { tableExists } from "../ledger/schema";
import { authorizeEventsBatch, createSourceGrantLookup, readServableEvents } from "./ledger";
import type { ServeContext } from "./types";

// An event can stay live while a derived page is withdrawn or corrected.
// Reference the exact image and effective sensitivity alongside its events.
const IMAGE_PREFIX = "canon-image-v1:";
type Page = CanonIndex["pages"][number];
const imageKey = (page: Page) => sha256Hex(JSON.stringify([page.relPath, page.contentHash]));

function currentImages(ctx: ServeContext) {
  const grant = ctx.principal.grant;
  const index = loadCanon(ctx, { read_only: true });
  const access = createPageReadAccess(index, grant);
  const admit = (page: Page) => {
    if (!eligible(page)) return null;
    const decision = pageDecision(index, grant, page, access);
    return decision.allow ? decision : null;
  };
  return { index, admit };
}

/** Opt-in summary training needs both derivation and recall on the same
 * page, with the effective floor applied before spending a summary slot. */
export function collectCanonSummaries(ctx: ServeContext, ceiling: Sensitivity) {
  return ctx.db.transaction(() => {
    const recall = currentImages({ ...ctx, sourcePurpose: "recall" });
    const derive = currentImages({ ...ctx, sourcePurpose: "derive" });
    const summaries: string[] = [];
    const sourceIds = new Set<string>();
    for (const page of recall.index.pages) {
      const current = recall.admit(page);
      if (!current || SENSITIVITY_ORDER[current.sensitivity] > SENSITIVITY_ORDER[ceiling]) continue;
      const image = derive.index.byPath.get(page.relPath);
      if (!image || image.contentHash !== page.contentHash || derive.admit(image)?.sensitivity !== current.sensitivity) continue;
      const title = typeof page.data["title"] === "string" ? page.data["title"] : page.relPath;
      const snippet = page.body.trim().slice(0, 400);
      if (!snippet) continue;
      summaries.push(`[Canon ${page.relPath}] ${title}: ${snippet}`);
      sourceIds.add(`${IMAGE_PREFIX}${current.sensitivity}:${imageKey(page)}`);
      for (const id of current.evidence.sourceIds) sourceIds.add("event:" + id);
      if (summaries.length === 64) break;
    }
    return { summaries, sourceIds: [...sourceIds] };
  }).deferred();
}

function imageAuthorizer(ctx: ServeContext) {
  const { index, admit } = currentImages(ctx);
  const byKey = new Map(index.pages.map(page => [imageKey(page), page]));
  return (ref: string) => {
    const parts = ref.slice(IMAGE_PREFIX.length).split(":");
    const page = parts.length === 2 ? byKey.get(parts[1]!) : undefined;
    return page !== undefined && admit(page)?.sensitivity === parts[0];
  };
}

export interface EngramAuthCandidate {
  readonly citations: readonly string[];
}

type RefVerdict = "event_ok" | "source_ok" | "other_ok" | "deny";

function stripEventPrefix(ref: string): { bare: string; explicit: boolean } {
  if (ref.startsWith("event:")) return { bare: ref.slice("event:".length), explicit: true };
  if (ref.startsWith("evt:")) return { bare: ref.slice("evt:".length), explicit: true };
  return { bare: ref, explicit: false };
}

/**
 * Revalidates an engram's supporting citations against Kizuki's live ledger
 * state and the caller's grant: `event_purges`, soft-deleted events,
 * sensitivity ceiling, subject/type/time/deny-class bounds, and active
 * `source_grants` consent for the serving purpose.
 *
 * Fail-closed contract:
 * - Any purged event citation, revoked/unconsented source citation, or
 *   deleted/unauthorized ledger event denies the engram for every principal.
 * - When an agent holds any scope-narrowing restriction (`subjects`, `types`,
 *   `since`, `until`, or `deny_classes`), the engram must carry at least one
 *   live ledger event verified through Core's canonical `authorizeEventsBatch`,
 *   and every citation must be authorized.
 */
export function createEngramEvidenceAuthorizer(
  ctx: ServeContext,
  principal: Principal = ctx.principal,
): (candidate: EngramAuthCandidate) => boolean {
  const db = ctx.db;
  const grant = principal.grant;
  const owner = principal.kind === "owner";
  const purpose = ctx.sourcePurpose ?? "session";

  const emptyScope =
    !owner &&
    ((grant.subjects !== null && grant.subjects.length === 0) ||
      (grant.types !== null && grant.types.length === 0));
  if (emptyScope) return () => false;

  const scopedRestricted =
    !owner &&
    (grant.subjects !== null ||
      grant.types !== null ||
      grant.since !== null ||
      grant.until !== null);

  const hasEvents = tableExists(db, "events");
  const hasPurges = tableExists(db, "event_purges");
  const hasSourceGrants = tableExists(db, "source_grants");
  const grantOf = hasSourceGrants ? createSourceGrantLookup(db) : null;
  const authCtx: ServeContext = { ...ctx, principal, sourcePurpose: purpose };
  const ceilingRank = SENSITIVITY_ORDER[grant.ceiling];

  const isSourceKeyAuthorized = (sourceKey: string): "ok" | "missing" | "deny" => {
    if (grantOf === null) return "missing";
    try {
      const loaded = grantOf(sourceKey);
      if (loaded === null) return "missing";
      if (loaded.status !== "active") return "deny";
      if (!loaded.policy.purposes.includes(purpose)) return "deny";
      if (!owner) {
        const floor = loaded.policy.sensitivity_floor;
        if (!isSensitivity(floor) || SENSITIVITY_ORDER[floor] > ceilingRank) {
          return "deny";
        }
      }
      return "ok";
    } catch {
      return "deny";
    }
  };

  let imageAllowed: ReturnType<typeof imageAuthorizer> | undefined;
  const refCache = new Map<string, RefVerdict>();
  const classifyRef = (rawRef: string): RefVerdict => {
    const ref = rawRef.trim();
    if (ref.length === 0) return "deny";
    const cached = refCache.get(ref);
    if (cached !== undefined) return cached;

    if (ref.startsWith(IMAGE_PREFIX)) {
      try {
        imageAllowed ??= imageAuthorizer(authCtx);
        if (!imageAllowed(ref)) return "deny";
      } catch { return "deny"; }
    }
    const { bare: bareEventId, explicit: explicitEvent } = stripEventPrefix(ref);
    const explicitSource = ref.startsWith("source:");
    const bareSourceKey = explicitSource ? ref.slice("source:".length) : ref;

    // 1. Purged event citations fail closed immediately for every principal.
    if (hasPurges) {
      try {
        const purged = db
          .query<{ ok: number }, [string, string]>(
            "SELECT 1 AS ok FROM event_purges WHERE event_id = ? OR event_id = ? LIMIT 1",
          )
          .get(ref, bareEventId);
        if (purged !== null) {
          refCache.set(ref, "deny");
          return "deny";
        }
      } catch {
        refCache.set(ref, "deny");
        return "deny";
      }
    }

    // 2. Direct source_key citation against active source_grants policy.
    let sourceMatchedOk = false;
    if (hasSourceGrants) {
      const direct = isSourceKeyAuthorized(ref);
      if (direct === "deny") {
        refCache.set(ref, "deny");
        return "deny";
      }
      if (direct === "ok") sourceMatchedOk = true;
      if (bareSourceKey !== ref) {
        const stripped = isSourceKeyAuthorized(bareSourceKey);
        if (stripped === "deny") {
          refCache.set(ref, "deny");
          return "deny";
        }
        if (stripped === "ok") sourceMatchedOk = true;
      }
      if (explicitSource && !sourceMatchedOk) {
        refCache.set(ref, "deny");
        return "deny";
      }
    } else if (explicitSource) {
      refCache.set(ref, "deny");
      return "deny";
    }

    // 3. Live ledger event citation authorized through Core's canonical batch check.
    if (hasEvents) {
      try {
        const row = db
          .query<{ event_id: string; deleted: number }, [string, string]>(
            "SELECT event_id, deleted FROM events WHERE event_id = ? OR event_id = ? LIMIT 1",
          )
          .get(ref, bareEventId);
        if (row !== null) {
          if (row.deleted !== 0) {
            refCache.set(ref, "deny");
            return "deny";
          }
          const facts = readServableEvents(db, [row.event_id]).get(row.event_id);
          if (facts === undefined) {
            refCache.set(ref, "deny");
            return "deny";
          }
          const decision = authorizeEventsBatch(authCtx, grant, [facts], grantOf ?? undefined).get(row.event_id);
          if (decision === undefined || !decision.allow) {
            refCache.set(ref, "deny");
            return "deny";
          }
          refCache.set(ref, "event_ok");
          return "event_ok";
        }
        if (explicitEvent) {
          refCache.set(ref, "deny");
          return "deny";
        }
      } catch {
        refCache.set(ref, "deny");
        return "deny";
      }
    } else if (explicitEvent) {
      refCache.set(ref, "deny");
      return "deny";
    }

    const verdict: RefVerdict = sourceMatchedOk ? "source_ok" : "other_ok";
    refCache.set(ref, verdict);
    return verdict;
  };

  return (candidate: EngramAuthCandidate): boolean => {
    const citations = candidate.citations;
    if (citations.length === 0) {
      return !scopedRestricted;
    }
    let verifiedEvents = 0;
    for (const rawRef of citations) {
      const verdict = classifyRef(rawRef);
      if (verdict === "deny") return false;
      if (verdict === "event_ok") {
        verifiedEvents += 1;
      } else if (scopedRestricted && verdict === "other_ok") {
        return false;
      }
    }
    return scopedRestricted ? verifiedEvents > 0 : true;
  };
}
