import { selectedClaimSql, type EvidenceSelection } from "../query/selection";
import type { Database } from "bun:sqlite";
import { sourceEventsAllowed, sourceSensitivity, sourcePolicyEpoch, type SourceReadScope } from "../ledger/source-grants";
import { OWNER } from "../agents";
import { authorize, denyClassesOf, sensitivity, SENSITIVITY_ORDER } from "../agents";
import type { AuditDenial, AuditItem, Grant, Sensitivity, Servable } from "../agents";
import type { IdentityLink } from "../claims/identity";
import { getClaim, liveClaimFacts, type ClaimReadFacts } from "../claims/store";
import { raiseSensitivity } from "../contracts/event";
import type { SourceGrantLookup } from "../ledger/source-grants";
import type { ServeContext } from "./types";
import { classesOfEvents } from "../ledger/event-classes";
import { claimReadSql } from "../claims/read-scope";
import type { Claim } from "../contracts/proposal";
import { isAuthorityTier } from "../contracts/proposal";
import { isRfc3339 } from "../util/time";
import { asTaint } from "./canon";
import { createSourceGrantLookup, eventDecision, readServableEvents, readSourceFloorsBatch } from "./ledger";
import type { ServableEvent } from "./ledger";

// Match the public proposal evidence budget; imported rows fail closed too.
const MAX_EVIDENCE_IDS = 64;
const MAX_EVIDENCE_ID_CHARS = 128;

function validLifecycle(claim: ClaimReadFacts): boolean {
  if (claim.status === "live") {
    return claim.retracted_at === null && claim.superseded_by === null;
  }
  return claim.status === "superseded" && isRfc3339(claim.retracted_at) &&
    typeof claim.superseded_by === "string" && claim.superseded_by.length > 0 &&
    claim.superseded_by !== claim.claim_id;
}

/** Content and lifecycle used by a read; effective sensitivity is reauthorized separately. */
export function claimPublicationFingerprint(claim: Claim): string {
  const { sensitivity: _sensitivity, ...content } = claim;
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(content)).digest("hex");
}

export interface ClaimPublication { id: string; fingerprint: string; sensitivity: Sensitivity }

// A derived claim may have been explicitly declassified. Check total live
// provenance, not permission to read the underlying source text.
function claimDenial(
  claim: ClaimReadFacts,
  grant: Grant,
  label: Sensitivity | null,
  classes: readonly string[],
  event: (id: string) => ServableEvent | null,
): AuditDenial["reason"] | undefined {
  const type = claim.frontmatter["type"];
  const item: Servable = {
    id: claim.claim_id,
    sensitivity: label,
    ...(typeof type === "string" ? { type } : {}),
    subjects: claim.subject === null ? claim.subjects : [claim.subject],
    occurred_at: claim.valid_from,
    // A claim carries the classes of the events it cites.
    classes,
  };
  const decision = authorize(grant, item);

  let reason = decision.allow ? undefined : decision.reason;
  if (reason === undefined && asTaint(claim.taint) === null) reason = "missing_taint";
  if (reason === undefined && (!isAuthorityTier(claim.authority) ||
      !Number.isFinite(claim.confidence) || !validLifecycle(claim))) reason = "held";
  if (reason === undefined && (claim.provenance.length === 0 || claim.provenance.length > MAX_EVIDENCE_IDS ||
      !claim.provenance.every((id) => {
        if (id.length > MAX_EVIDENCE_ID_CHARS) return false;
        const source = event(id);
        return source !== null && sensitivity(source.sensitivity) !== null;
      }))) reason = "held";
  return reason;
}

/** Count only after SQL scope and the same residual checks as canRead.
 * All memoization is bounded to one batch and one current read transaction.
 * The cap applies to admitted claims, never to the first N candidates. */
export function countReadableLiveClaims(ctx: ServeContext, limit: number, grantOf: SourceGrantLookup): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || !ctx.db.inTransaction) throw new TypeError("expected bounded claim snapshot");
  const grant = ctx.principal.grant;
  const source = { owner: ctx.principal.kind === "owner", purpose: ctx.sourcePurpose ?? "recall", grantOf };
  const scope = { grant, source, ...(ctx.selection === undefined ? {} : { selection: ctx.selection }) };
  let count = 0;
  let references = 0;
  const batch: ClaimReadFacts[] = [];
  function flush() {
    if (batch.length === 0) return;
    const ids = [...new Set(batch.flatMap(claim => claim.provenance))];
    const events = readServableEvents(ctx.db, ids);
    const floors = readSourceFloorsBatch(ctx, ids, grantOf);
    const event = (id: string) => events.get(id) ?? null;
    for (const claim of batch) {
      let label = sensitivity(claim.sensitivity);
      if (label === null) continue;
      const classes: string[] = [];
      for (const id of claim.provenance) {
        const floor = floors.get(id);
        const facts = event(id);
        if (floor === undefined || facts === null || facts.event_id !== id) {
          label = null;
          break;
        }
        label = raiseSensitivity(label, floor);
        if (facts.classes !== undefined) classes.push(...facts.classes);
      }
      if (label === null || claimDenial(claim, grant, label, classes, event) !== undefined) continue;
      if (++count === limit) break;
    }
    batch.length = 0;
    references = 0;
  }
  for (const claim of liveClaimFacts(ctx.db, scope)) {
    batch.push(claim);
    references += claim.provenance.length;
    if (batch.length >= Math.min(256, limit - count) || references >= 2_000) flush();
    if (count === limit) return count;
  }
  flush();
  return count;
}

/** One call's policy snapshot. Neither source text nor denied names escape. */
export function claimReader(db: Database, grant: Grant, sourceScope: SourceReadScope = { owner: grant === OWNER.grant, purpose: "recall" }, selection?: EvidenceSelection) {
  const decisions = new Map<string, boolean>();
  const events = new Map<string, ServableEvent | null>();
  const denied = new Map<string, AuditDenial>();
  const readableClaims = new Map<string, Claim>();
  const aliases = new Map<string, AuditItem>();

  function aliasId(left: string, right: string): string {
    return `identity:${new Bun.CryptoHasher("sha256")
      .update(JSON.stringify([left, right].sort())).digest("hex")}`;
  }

  function event(id: string): ServableEvent | null {
    if (id.length > MAX_EVIDENCE_ID_CHARS) return null;
    if (!events.has(id)) events.set(id, readServableEvents(db, [id]).get(id) ?? null);
    return events.get(id) ?? null;
  }

  function preloadEvents(ids: readonly string[]): void {
    const missing: string[] = [];
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i]!;
      if (id.length <= MAX_EVIDENCE_ID_CHARS && !events.has(id)) missing.push(id);
    }
    if (missing.length === 0) return;
    const loaded = readServableEvents(db, missing);
    for (let i = 0; i < missing.length; i += 1) {
      const id = missing[i]!;
      events.set(id, loaded.get(id) ?? null);
    }
  }

  let decisionEpoch = sourcePolicyEpoch(db);
  let grantOf = sourceScope.grantOf ?? createSourceGrantLookup(db);
  let scopedSource: SourceReadScope = { ...sourceScope, grantOf };
  const denyClasses = denyClassesOf(grant);

  function refreshEpoch(): void {
    const currentEpoch = sourcePolicyEpoch(db);
    if (decisionEpoch !== currentEpoch) {
      decisions.clear();
      readableClaims.clear();
      events.clear();
      grantOf = createSourceGrantLookup(db);
      scopedSource = { ...sourceScope, grantOf };
      decisionEpoch = currentEpoch;
    }
  }

  function canRead(claim: Claim): boolean {
    if (selection !== undefined) {
      const selected = selectedClaimSql(selection);
      if (db.query(`SELECT 1 FROM claims WHERE claim_id=? AND ${selected.sql}`).get(claim.claim_id, ...selected.bindings) === null) return false;
    }
    refreshEpoch();
    if (!sourceEventsAllowed(db, claim.provenance, scopedSource)) return false;
    const cached = decisions.get(claim.claim_id);
    if (cached !== undefined) return cached;
    const raw = db.query<{ sensitivity: string | null }, [string]>(
      "SELECT sensitivity FROM claims WHERE claim_id = ?",
    ).get(claim.claim_id);
    // Storage's legacy null-to-private decode is not permission to serve an
    // unstamped row, even to the owner.
    const stored = sensitivity(raw?.sensitivity);
    const label = stored === null ? null : sourceSensitivity(db, claim.provenance, stored, grantOf);
    if (label !== null) claim.sensitivity = label;
    let classes: readonly string[];
    if (claim.provenance.length <= MAX_EVIDENCE_IDS) {
      preloadEvents(claim.provenance);
      let allLive = true;
      const merged: string[] = [];
      for (let i = 0; i < claim.provenance.length; i += 1) {
        const ev = event(claim.provenance[i]!);
        if (ev === null || ev.classes === undefined) {
          allLive = false;
          break;
        }
        for (let j = 0; j < ev.classes.length; j += 1) merged.push(ev.classes[j]!);
      }
      classes = allLive || denyClasses.length === 0 ? merged : classesOfEvents(db, claim.provenance);
    } else {
      classes = denyClasses.length === 0 ? [] : classesOfEvents(db, claim.provenance);
    }
    const reason = claimDenial(claim, grant, label, classes, event);
    if (reason !== undefined) denied.set(claim.claim_id, { id: claim.claim_id, reason });
    decisions.set(claim.claim_id, reason === undefined);
    if (reason === undefined) readableClaims.set(claim.claim_id, claim);
    return reason === undefined;
  }

  function auditClaim(id: string): AuditItem[] {
    const claim = readableClaims.get(id);
    return claim === undefined ? [] : [{
      id, sensitivity: claim.sensitivity, taint: claim.taint,
      authority: claim.authority, provenance_count: claim.provenance.length,
    }];
  }

  function auditGroup(key: string): AuditItem[] {
    return [...readableClaims.values()].filter((claim) => claim.claim_key === key)
      .flatMap((claim) => auditClaim(claim.claim_id));
  }

  function publication(ids: readonly string[]): ClaimPublication[] {
    return ids.flatMap((id) => {
      const claim = readableClaims.get(id);
      return claim === undefined ? [] : [{ id, fingerprint: claimPublicationFingerprint(claim), sensitivity: claim.sensitivity }];
    });
  }

  function canReadAlias(link: IdentityLink): boolean {
    const id = aliasId(link.subject_a, link.subject_b);
    const deny = (reason: AuditDenial["reason"]): false => {
      denied.set(id, { id, reason });
      return false;
    };
    if (link.evidence.length === 0 || link.evidence.length > MAX_EVIDENCE_IDS) return deny("held");
    refreshEpoch();
    let label: Sensitivity = "public";
    for (const id of link.evidence) {
      if (id.length > MAX_EVIDENCE_ID_CHARS) return deny("held");
      const source = id.startsWith("claim:") ? null : event(id);
      const claim = id.startsWith("event:") ? null : getClaim(db, id.replace(/^claim:/, ""));
      // Legacy bare ids must resolve unambiguously. Typed references select
      // one namespace; unknown/deleted evidence never contributes a label.
      if ((source === null) === (claim === null)) return deny("held");
      const originalLabel = sensitivity(source?.sensitivity ?? claim?.sensitivity);
      const evidenceLabel = originalLabel === null ? null : sourceSensitivity(db, source !== null ? [source.event_id] : claim!.provenance, originalLabel, grantOf);
      if (evidenceLabel === null) return deny("missing_sensitivity");
      if (source !== null) {
        if (!sourceEventsAllowed(db, [source.event_id], scopedSource)) return deny("held");
        const decision = eventDecision(grant, source);
        if (!decision.allow) return deny(decision.reason);
      }
      if (claim !== null) {
        if (claim.status !== "live") return deny("held");
        if (!canRead(claim)) return deny(denied.get(claim.claim_id)?.reason ?? "held");
      }
      if (SENSITIVITY_ORDER[evidenceLabel] > SENSITIVITY_ORDER[label]) label = evidenceLabel;
    }
    // An alias reveals BOTH identities, not just the matching endpoint.
    for (const subject of [link.subject_a, link.subject_b]) {
      const decision = authorize(grant, {
        id, sensitivity: label, subjects: [subject], occurred_at: link.at,
        // An identity link has no page type. Type-scoped grants fail closed.
      });
      if (!decision.allow) return deny(decision.reason);
    }
    aliases.set(id, { id, sensitivity: label, taint: "clean", authority: null,
      provenance_count: link.evidence.length });
    return true;
  }

  function invalidAlias(left: string, right: string): void {
    const id = aliasId(left, right);
    denied.set(id, { id, reason: "held" });
  }

  function auditAlias(left: string, right: string): AuditItem[] {
    const item = aliases.get(aliasId(left, right));
    return item === undefined ? [] : [item];
  }

  const scope = { grant, source: sourceScope, ...(selection === undefined ? {} : { selection }) };
  return { scope, publication, canRead, canReadAlias, invalidAlias, denied, auditClaim, auditGroup, auditAlias,
    visibility: { ...claimReadSql(db, scope), canRead } };
}
