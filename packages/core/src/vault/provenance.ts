import { OWNER } from "../agents";
import { getWorldCanonReceipt } from "../canon/receipts";
import { worldBasisAllowed } from "../canon/world-materialization";
import type { ServeContext } from "../serving/types";
import type { Database } from "bun:sqlite";
import { CanonAuthorityResolver, type CanonRevisionBasis } from "../canon/authority";
import { canonPageRecoveryPending } from "../canon/write-intent";
import { readLiveEvent } from "../ledger/ledger";
import { inspectSourceGrant, sourceEventsAllowed, type SourceGrant } from "../ledger/source-grants";
import { tableExists } from "../ledger/schema";
import { eventIdFromReference } from "../retrieval/ids";
import { isLiveCanonPage, type CanonPage } from "./pages";
import { parsePageSources } from "./schema";

/** Administrative daemon summaries have no event basis and are outside evidence indexes. */
export function isDeterministicBrief(page: CanonPage): boolean {
  return /^dashboards\/brief-\d{4}-\d{2}-\d{2}\.md$/.test(page.relPath)
    && page.id === `rollup:${page.relPath.slice("dashboards/".length, -3)}`
    && page.data["type"] === "rollup"
    && page.data["x-brief-producer"] === "deterministic"
    && Array.isArray(page.data["sources"]) && page.data["sources"].length === 0;
}

export type LivePageEvidence =
  | { admitted: true; sourceIds: string[]; revision: CanonRevisionBasis }
  | { admitted: false; reason: "inactive" | "sources_unavailable" | "revision_unrecorded" | "recovery_pending" };

/** Internal read-phase seam; publication and writer checks use the live reader. */
export type PageEvidenceReader = (page: CanonPage, context: ServeContext, historical: boolean) => LivePageEvidence;

/** True when any write-intent or projection-obligation recovery row exists in the ledger. */
export function hasAnyCanonRecoveryPending(db: Database): boolean {
  const hasIntents = tableExists(db, "canon_write_intents");
  const hasObligations = tableExists(db, "canon_projection_obligations");
  if (hasIntents && db.query("SELECT 1 FROM canon_write_intents LIMIT 1").get() !== null) return true;
  if (hasObligations && db.query("SELECT 1 FROM canon_projection_obligations LIMIT 1").get() !== null) return true;
  return false;
}

/** Existing evidence only. The caller owns the bounded page and database snapshot. */
export function assessLivePageEvidence(
  db: Database,
  page: CanonPage,
  resolver?: CanonAuthorityResolver,
  context?: ServeContext,
  historicalSnapshot = false,
  liveExternalEvent?: (id: string) => boolean,
  skipRecoveryCheck = false,
): LivePageEvidence {
  if (!isLiveCanonPage(page) && !(historicalSnapshot && page.data["status"] === "archived")) return { admitted: false, reason: "inactive" };
  if (!skipRecoveryCheck && canonPageRecoveryPending(db, page.relPath)) return { admitted: false, reason: "recovery_pending" };
  const sources = parsePageSources(page.data);
  if (!sources.ok) return { admitted: false, reason: "sources_unavailable" };
  // Shape-valid but sourceless pages (the deterministic brief rollup) are not
  // evidence. Fail closed rather than admit a page that names no event.
  if (sources.value.length === 0) return { admitted: false, reason: "sources_unavailable" };
  const sourceIds = [...new Set(sources.value.map(eventIdFromReference))];
  try {
    const revision = (resolver ?? new CanonAuthorityResolver(db, [page.relPath])).basis(page.relPath, page.contentHash);
    // An unrecorded revision still reports unavailable sources first, as it did
    // before typed receipts; only a recorded typed revision skips that check.
    const receipt = revision === null ? null : getWorldCanonReceipt(db,revision.receipt_id);
    if (revision !== null && receipt !== null) {
      // A correction diff can include an archived after image, whose retained
      // body belongs to the before basis. Normal serving admits only live after bases.
      const basis = receipt.basis.after ?? (historicalSnapshot ? receipt.basis.before : null);
      const effectiveCtx = context ?? { db, vaultPath: "", principal: OWNER, sourcePurpose: "derive" };
      if (basis === null || !worldBasisAllowed(effectiveCtx, basis, historicalSnapshot, effectiveCtx.worldReadBudget)) return { admitted: false, reason: "sources_unavailable" };
      return { admitted: true, sourceIds, revision };
    }
    for (const id of sourceIds) {
      const valid = liveExternalEvent === undefined
        ? readLiveEvent(db, id)?.origin === "external" : liveExternalEvent(id);
      if (!valid) {
        return { admitted: false, reason: "sources_unavailable" };
      }
    }
    return revision === null
      ? { admitted: false, reason: "revision_unrecorded" }
      : { admitted: true, sourceIds, revision };
  } catch {
    return { admitted: false, reason: "sources_unavailable" };
  }
}

/** One page's evidence, and whether its sources may currently be derived from. */
export interface PageAssessment {
  readonly evidence: LivePageEvidence;
  readonly derivable: boolean;
}

/**
 * Every page of one walk, assessed against one ledger state and keyed by its
 * vault-relative path. The search, graph and health projections of a walk all
 * ask these two questions of each page; a caller that assessed the walk once
 * hands the answers to each of them instead of having each rebuild them. They
 * hold only for those page bytes and that ledger state.
 */
export type WalkEvidence = ReadonlyMap<string, PageAssessment>;

export function assessWalkEvidence(db: Database, pages: readonly CanonPage[]): Map<string, PageAssessment> {
  const resolver = new CanonAuthorityResolver(db, pages.map(page => page.relPath));
  const assessed = new Map<string, PageAssessment>();
  if (pages.length === 0) return assessed;
  const skipRecovery = !hasAnyCanonRecoveryPending(db);
  const eventCache = new Map<string, boolean>();
  const liveExternalEvent = (id: string): boolean => {
    const known = eventCache.get(id);
    if (known !== undefined) return known;
    const valid = readLiveEvent(db, id)?.origin === "external";
    if (eventCache.size < 32_768) eventCache.set(id, valid);
    return valid;
  };
  const grantCache = new Map<string, SourceGrant | null>();
  const grantOf = (sourceKey: string): SourceGrant | null => {
    if (grantCache.has(sourceKey)) return grantCache.get(sourceKey)!;
    const grant = inspectSourceGrant(db, sourceKey);
    if (grantCache.size < 256) grantCache.set(sourceKey, grant);
    return grant;
  };
  for (const page of pages) {
    const evidence = assessLivePageEvidence(db, page, resolver, undefined, false, liveExternalEvent, skipRecovery);
    const derivable = evidence.admitted && sourceEventsAllowed(db, evidence.sourceIds, { owner: true, purpose: "derive", grantOf });
    assessed.set(page.relPath, { evidence, derivable });
  }
  return assessed;
}

/** Local positive projections additionally require current derivation permission. */
export function projectablePageEvidence(
  db: Database,
  pages: readonly CanonPage[],
  assessed: WalkEvidence = assessWalkEvidence(db, pages),
): Map<string, Extract<LivePageEvidence, { admitted: true }>> {
  const admitted = new Map<string, Extract<LivePageEvidence, { admitted: true }>>();
  for (const page of pages) {
    // A page the walk did not assess has no evidence, so it does not project.
    const assessment = assessed.get(page.relPath);
    if (assessment?.evidence.admitted && assessment.derivable) admitted.set(page.relPath, assessment.evidence);
  }
  return admitted;
}

/**
 * Owner diagnostics, independent of source consent. The caller owns the read
 * transaction; archived history may name evidence erased by a receipted purge.
 * No source IDs, body text, or underlying database errors enter the diagnostic.
 */
export function pageProvenanceErrors(db: Database, data: Record<string, unknown>): string[] {
  const sources = parsePageSources(data);
  if (!sources.ok) return sources.errors;
  if (data["status"] === "archived") return [];
  try {
    using event = db.prepare<{ event_id: string }, [string]>(
      "SELECT event_id FROM events WHERE event_id=?",
    );
    if (sources.value.some((id) => event.get(id) === null)) {
      return ["sources: one or more event IDs do not resolve in the ledger"];
    }
    return [];
  } catch {
    return ["sources: ledger provenance could not be checked"];
  }
}
