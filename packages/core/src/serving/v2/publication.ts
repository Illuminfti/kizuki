import { retrievalDomainCurrent } from "../retrieval-domain";
import { worldDependenciesCurrent } from "../../world/dependencies";
import type { Tool } from "../../agents";
import { sensitivity, SENSITIVITY_ORDER } from "../../agents";
import { CanonAuthorityResolver } from "../../canon/authority";
import { getClaim } from "../../claims/store";
import { withTableSnapshot } from "../../ledger/schema";
import type { CanonPage } from "../../vault/pages";
import { assessLivePageEvidence } from "../../vault/provenance";
import { eligible, loadCanon, pageDecision, type CanonReadAccess } from "../canon";
import { claimReader, claimPublicationFingerprint } from "../claims";
import type { Served } from "../gate";
import {
  authorizeEventsBatch,
  createSourceGrantLookup,
  currentQuotedSourcesBatch,
  readServableEvents,
} from "../ledger";
import { ServeError } from "../types";
import type { ServeContext } from "../types";

/**
 * Revalidate only evidence actually published. A vault-wide fence cannot
 * decide whether a scoped answer is current: unrelated writes are invisible.
 * The gate calls this and seals the answer in one immediate transaction.
 */
export function validatePublication(ctx: ServeContext, tool: Tool, served: Served<unknown>): void {
  if (tool === "propose" || tool === "correct") return;
  if (served.authorization?.purpose !== undefined) ctx = { ...ctx, sourcePurpose: served.authorization.purpose };
  function refuse(): never { throw new ServeError("error", "authorized evidence changed during request; retry"); }

  withTableSnapshot(ctx.db, () => {
    for (const domain of served.authorization?.retrieval ?? []) if (!retrievalDomainCurrent(ctx, domain)) refuse();
    for (const deps of served.authorization?.world ?? []) if (!worldDependenciesCurrent(ctx, deps)) refuse();
    const grantOf = createSourceGrantLookup(ctx.db);
    const eventIds = new Set(served.quoted.map((chunk) => chunk.event_id));
    const eventLabels = new Map(served.quoted.map((chunk) => [chunk.event_id, chunk.sensitivity]));
    // Attached identity evidence can raise a chunk's label above its source.
    // Reauthorization must never publish under a label below the current floor.
    const underLabeled = (label: import("../../agents").Sensitivity | undefined, current: import("../../agents").Sensitivity): boolean =>
      label !== undefined && SENSITIVITY_ORDER[label] < SENSITIVITY_ORDER[current];
    const pageIds = new Set(served.canon.map((chunk) => chunk.page_id));
    const pageLabels = new Map(served.canon.map((chunk) => [chunk.page_id, chunk.sensitivity]));
    for (const event of served.authorization?.events ?? []) {
      eventIds.add(event.id);
      if (event.sensitivity !== undefined) eventLabels.set(event.id, event.sensitivity);
    }
    const pageHashes = new Map((served.authorization?.pages ?? []).map((page) => [page.id, page.hash]));
    for (const page of served.authorization?.pages ?? []) if (page.sensitivity !== undefined) pageLabels.set(page.id, page.sensitivity);
    for (const id of pageHashes.keys()) pageIds.add(id);
    if (eventIds.size > 0) {
      const ids = [...eventIds];
      const sources = currentQuotedSourcesBatch(ctx.db, ids);
      if (sources.size !== ids.length) refuse();
      const decisions = authorizeEventsBatch(ctx, ctx.principal.grant, [...sources.values()], grantOf);
      for (const id of ids) {
        const decision = decisions.get(id);
        if (decision === undefined || !decision.allow || underLabeled(eventLabels.get(id), decision.sensitivity)) refuse();
      }
    }
    if (pageIds.size > 0) {
      const index = loadCanon(ctx);
      const pages: CanonPage[] = [];
      for (const id of pageIds) {
        const page = index.byId.get(id);
        if (page === undefined || !eligible(page) || (pageHashes.has(id) && pageHashes.get(id) !== page.contentHash)) refuse();
        pages.push(page);
      }
      // Fresh per-publication resolver scoped strictly to published pages; never
      // consult cross-call owner decision caches during publication revalidation.
      const resolver = new CanonAuthorityResolver(ctx.db, pages.map((page) => page.relPath));
      const readAccess: CanonReadAccess = {
        grantOf,
        skipDecisionCache: true,
        evidence: (page, context, historical = false) =>
          assessLivePageEvidence(ctx.db, page, resolver, context, historical),
      };
      for (const page of pages) {
        const decision = pageDecision(index, ctx.principal.grant, page, readAccess);
        if (!decision.allow || underLabeled(pageLabels.get(page.id), decision.sensitivity)) refuse();
      }
    }
    // Reflex publishes event metadata, even for oversized evidence. Reuse
    // its bounded fact lookup. An event ID is never a claim identifier.
    if (served.audit_events?.length) {
      const facts = readServableEvents(ctx.db, served.audit_events.map(item => item.id));
      const present = [];
      for (const item of served.audit_events) {
        const current = facts.get(item.id);
        if (!current) refuse();
        present.push(current);
      }
      const decisions = authorizeEventsBatch(ctx, ctx.principal.grant, present, grantOf);
      for (const item of served.audit_events) {
        const current = facts.get(item.id)!;
        const decision = decisions.get(current.event_id);
        if (!decision || !decision.allow || item.sensitivity !== decision.sensitivity) refuse();
      }
    }
    const claims = served.audit_served ?? [];
    const stamps = new Map((served.authorization?.claims ?? []).map((item) => [item.id, item]));
    for (const item of claims) if (!stamps.has(item.id)) {
      const label = sensitivity(item.sensitivity);
      if (label === null) refuse();
      stamps.set(item.id, { id: item.id, fingerprint: "", sensitivity: label });
    }
    if (stamps.size > 0) {
      const reader = claimReader(ctx.db, ctx.principal.grant, {
        owner: ctx.principal.kind === "owner",
        purpose: ctx.sourcePurpose ?? "recall",
        grantOf,
      });
      for (const [id, stamp] of stamps) {
        const claim = getClaim(ctx.db, id);
        if (claim === null || (stamp.fingerprint === "" ? claim.status !== "live" : claimPublicationFingerprint(claim) !== stamp.fingerprint) || !reader.canRead(claim) || claim.sensitivity !== stamp.sensitivity) refuse();
      }
    }
  });
}
