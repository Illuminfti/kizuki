import { ErasurePendingError } from "../canon/positive-authority";
import { identityCorrectionAllowed } from "../world/identity";
import { OWNER, getAgent } from "../agents";
import { principalForAgentId } from "../agents/identity";
import type { ClaimVisibility } from "../claims/visibility";
import { correctionVisibility } from "./visibility";
import { assertSituationAcyclic } from "../world/situation-cycle";
import { loadCanon, pageDecision } from "../serving/canon";
import type { ServeContext } from "../serving/types";
import { worldClaimHandle, worldCanonPath, worldCanonTarget } from "../canon/world-materialization";
import { semanticKey } from "../claims/claim-v2-keys";
import { unsupportedCorrectionReason, UNSUPPORTED_ASSERTION_REASONS, type UnsupportedAssertionReason } from "../world/correction-support";
import type { Database } from "bun:sqlite";
import { assertStoredPageRelPath } from "../canon/paths";
import { extendOwnedCanonIo, readOwnedCanonPage, requireCanonFiles, snapshotCanonIo, withCanonMutationAsync } from "../canon/io";
import { VaultMutationError, type VaultMutationScope } from "../vault/mutation-scope";
import { toolAllowed } from "../agents/authorization";
import { compareRfc3339 } from "../agents/time";
import { applyCanonWriteOwned } from "../canon/apply";
import { resolveTarget } from "../canon/arbiter";
import { BudgetExhausted, createBudgetTracker } from "../canon/budget";
import { CanonWriteError } from "../canon/errors";
import type { CanonIo } from "../canon";
import { getCanonReceipt } from "../canon/receipts";
import { getClaim, isSourcePageClaim, insertClaim, prepareClaimInsert, retryRetrievalOps, listClaims, supersedeLiveGroup, supersedeExactClaim, supersedeExactKeyedClaim, supersedeExactWorldClaim } from "../claims/store";
import { getPredicate } from "../claims/predicates";
import { readClaimV2Semantic } from "../claims/claim-v2-commit";
import { CLAIM_MEANING_SCHEMA, type ClaimMeaning } from "../contracts/claim-v2";
import type { Claim, FrontmatterValue, Producer } from "../contracts/proposal";
import { recordNativeCorrection } from "./evidence";
import { requireSourceEvents, sourcePolicyEpoch } from "../ledger/source-grants";
import type { CaptureEventInput, SubjectRef } from "../contracts/event";
import { tableExists } from "../ledger/schema";
import { isRfc3339 } from "../util/time";
import { ulid } from "../util/ulid";
import { unifiedDiff } from "./diff";
import { bumpClaimsEpoch, initClaimsEpoch } from "./epoch";
import { ClaimError } from "../claims/errors";
import { CorrectError } from "./errors";
import { correctionRecoveryPending } from "./recovery";
import { describeAssertion, planWorldCorrection, type WorldPlan } from "./world-successor";
import { CanonRecoveryError, inspectCanonRecovery } from "../canon/write-intent";
import { hasExactTarget, objectFromStatement, sourceRecordId } from "./parse";
import { CORRECTION_MAX_PAGES, OWNER_CONNECTOR_ID, type CorrectInput, type CorrectIo, type CorrectResult, type CorrectTarget } from "./types";

const STATEMENT_MAX = 2000;
const TARGET_REQUIRED_HINT = 'kizuki tell "…" --claim <id>  (see kizuki doctor).';

interface VaultPageBytes { content: string; hash: string; data: Record<string, unknown> }
interface PageIndexRow { page_id: string; rel_path: string }
interface AffectedPage { page_id: string; rel_path: string; relevance: number }
interface ScopedCorrectIo extends CorrectIo {
  readonly readScope?: { readonly context: ServeContext; readonly claims: ClaimVisibility; readonly page: (path: string) => boolean };
}

const nowOf = (io: ScopedCorrectIo): string => io.now?.() ?? new Date().toISOString();
const mintId = (io: ScopedCorrectIo): string => io.ids?.() ?? ulid();
const pageReadable = (io: ScopedCorrectIo, path: string): boolean => io.readScope?.page(path) ?? true;
const isIdentityMode = <T extends { mode?: string }>(world?: T): world is Extract<T, { mode: "merge_identity" | "separate_identity" }> =>
  world?.mode === "merge_identity" || world?.mode === "separate_identity";
const isWorldTyped = (db: Database, claimId: string): boolean => db.query("SELECT 1 FROM claims WHERE claim_id=? AND is_world_typed=1").get(claimId) !== null;
const visibilityOpt = (io: ScopedCorrectIo) => (io.readScope === undefined ? {} : { visibility: io.readScope.claims });
const correctionSourceScope = (io: ScopedCorrectIo) => ({ owner: !(io.producer ?? "owner").startsWith("agent:"), purpose: "correction" as const });
const ownerEventFact = (eventId: string, statement: string) => [{ event_id: eventId, connector_id: OWNER_CONNECTOR_ID, taint: "owner" as const, origin: "external" as const, text: statement }];

function snapshotCorrectIo(io: CorrectIo): CorrectIo {
  const { budget, producer, relay_owner_corrections, grant, scoped } = io;
  return Object.freeze({
    ...snapshotCanonIo(io),
    ...(budget === undefined ? {} : { budget }),
    ...(producer === undefined ? {} : { producer }),
    ...(relay_owner_corrections === undefined ? {} : { relay_owner_corrections }),
    ...(grant === undefined ? {} : { grant }),
    ...(scoped === undefined ? {} : { scoped }),
  });
}

function activePagePath(relPath: string): string | null {
  if (relPath === "") return null;
  assertStoredPageRelPath(relPath);
  return relPath.startsWith("archive/") ? null : relPath;
}

function readVaultPage(io: CanonIo, relPath: string): VaultPageBytes | null {
  if (activePagePath(relPath) === null) return null;
  const page = readOwnedCanonPage(io, relPath);
  return page === null ? null : { content: page.content, hash: page.hash, data: page.page.data };
}

const pageIndexById = (db: Database, pageId: string): PageIndexRow | null =>
  tableExists(db, "page_index") ? (db.query<PageIndexRow, [string]>("SELECT page_id, rel_path FROM page_index WHERE page_id = ?").get(pageId) ?? null) : null;

const pagesForSubject = (db: Database, subjectKey: string): PageIndexRow[] =>
  tableExists(db, "page_index") ? db.query<PageIndexRow, [string]>("SELECT page_id, rel_path FROM page_index WHERE subject_key = ? ORDER BY page_id LIMIT 64").all(subjectKey) : [];

function assertInputs(io: ScopedCorrectIo, input: CorrectInput): void {
  if (typeof input.statement !== "string" || input.statement.trim().length === 0 || input.statement.length > STATEMENT_MAX) {
    throw new CorrectError("statement_invalid", "statement must be 1..2000 characters");
  }
  if (input.scope?.since !== undefined && !isRfc3339(input.scope.since)) throw new CorrectError("statement_invalid", "scope.since must be RFC3339");
  if (input.scope?.until !== undefined && !isRfc3339(input.scope.until)) throw new CorrectError("statement_invalid", "scope.until must be RFC3339");
  if (io.grant !== undefined && !toolAllowed(io.grant, "correct")) throw new CorrectError("tool_not_granted", "grant.tools does not include correct");
}

function inScope(claim: Claim, scope: CorrectInput["scope"]): boolean {
  if (scope === undefined) return true;
  if (scope.since !== undefined && compareRfc3339(claim.valid_from, "valid_from", scope.since, "since") < 0) return false;
  if (scope.until !== undefined && compareRfc3339(claim.valid_from, "valid_from", scope.until, "until") > 0) return false;
  return true;
}

function portableFrontmatter(live: Claim): Record<string, FrontmatterValue> {
  const out: Record<string, FrontmatterValue> = {};
  for (const key of ["type", "title", "x-subject-id", "x-connector", "x-source-record-id"] as const) {
    const value = live.frontmatter[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function scopeCorrection(scope: VaultMutationScope, io: CorrectIo): ScopedCorrectIo {
  const producer = io.producer ?? "owner";
  if (!producer.startsWith("agent:") && io.scoped?.selection === undefined) return io;
  const identity = producer.slice("agent:".length);
  const agent = getAgent(io.db, identity);
  const resolved = producer === "owner" ? OWNER : (principalForAgentId(io.db, identity) ?? (agent === null ? null : principalForAgentId(io.db, agent.agent_id)));
  if (resolved === null) throw new CorrectError("tool_not_granted", "correction principal is unavailable");
  const ctx: ServeContext = { db: io.db, vaultPath: io.vault_path, principal: resolved, ...(io.scoped?.selection === undefined ? {} : { selection: io.scoped.selection }) };
  const visibility = correctionVisibility({ ...ctx, sourcePurpose: "recall" });
  const pages = new Map<string, { hash: string; generation: number; epoch: number; allow: boolean }>();
  return extendOwnedCanonIo(scope, io, {
    grant: ctx.principal.grant,
    relay_owner_corrections: ctx.principal.grant.relay_owner_corrections,
    readScope: {
      context: ctx, claims: visibility,
      page(path: string) {
        const index = loadCanon({ ...ctx, sourcePurpose: "recall" });
        const page = index.byPath.get(path);
        if (page === undefined) return false;
        const epoch = sourcePolicyEpoch(io.db);
        const prior = pages.get(path);
        if (prior?.hash === page.contentHash && prior.generation === index.generation && prior.epoch === epoch) return prior.allow;
        const allow = pageDecision(index, ctx.principal.grant, page).allow;
        pages.set(path, { hash: page.contentHash, generation: index.generation, epoch, allow });
        return allow;
      },
    },
  });
}

function pagePathForClaim(db: Database, claim: Claim): string | null {
  if (isWorldTyped(db, claim.claim_id)) {
    const handle = worldClaimHandle(db, claim.claim_id);
    if (handle === null) return null;
    const path = worldCanonPath(handle);
    return db.query("SELECT 1 FROM page_index WHERE rel_path=?").get(path) === null ? null : path;
  }
  if (claim.receipt_id === null || !tableExists(db, "canon_receipts")) return null;
  const path = db.query<{ page_path: string }, [string]>("SELECT page_path FROM canon_receipts WHERE receipt_id = ?").get(claim.receipt_id)?.page_path ?? null;
  return path === null ? null : activePagePath(path);
}

function readableClaimPage(io: ScopedCorrectIo, claim: Claim): string | null {
  const path = pagePathForClaim(io.db, claim);
  return path === null || !pageReadable(io, path) ? null : path;
}

const findOwnerEvent = (db: Database, sourceId: string): string | null =>
  tableExists(db, "events")
    ? (db.query<{ event_id: string }, [string, string]>(
        "SELECT event_id FROM events WHERE connector_id = ? AND source_record_id = ? ORDER BY accepted_at, event_id LIMIT 1",
      ).get(OWNER_CONNECTOR_ID, sourceId)?.event_id ?? null)
    : null;

const ownerSubjects = (target: CorrectTarget | undefined, live: Claim): SubjectRef[] => {
  const subject = target?.subject ?? live.subject;
  return typeof subject === "string" && subject.length > 0 ? [{ subject_id: subject, role: "about" }] : [];
};

function loadExactGroup(io: ScopedCorrectIo, target: CorrectTarget, scope: CorrectInput["scope"]): Claim[] {
  if (typeof target.claim_id === "string" && target.claim_id.length > 0) {
    const named = getClaim(io.db, target.claim_id);
    if (named === null || !(io.readScope?.claims.canRead(named) ?? true)) throw new CorrectError("claim_unknown", "target claim is not in the claims table");
    if (named.status !== "live") throw new CorrectError("claim_not_live", `target claim is ${named.status}`);
    if (named.claim_key === null || isSourcePageClaim(io.db, named) || (named.predicate !== null && getPredicate(named.predicate)?.cardinality === "multi")) {
      return inScope(named, scope) ? [named] : [];
    }
    return listClaims(io.db, { status: "live", claim_key: named.claim_key, ...visibilityOpt(io) }).filter((c) => inScope(c, scope));
  }
  if (typeof target.claim_key === "string" && target.claim_key.length > 0) {
    const group = listClaims(io.db, { status: "live", claim_key: target.claim_key, ...visibilityOpt(io) }).filter((c) => inScope(c, scope));
    if (group.length === 0) throw new CorrectError("claim_unknown", "target claim_key has no live claims");
    return group;
  }
  throw new CorrectError("target_required", TARGET_REQUIRED_HINT);
}

function seedClaim(group: Claim[], target: CorrectTarget): Claim {
  if (typeof target.claim_id === "string" && target.claim_id.length > 0) {
    const named = group.find((c) => c.claim_id === target.claim_id);
    if (named !== undefined) return named;
  }
  const first = group[0];
  if (first === undefined) throw new CorrectError("claim_unknown", "target claim_key has no live claims");
  return first;
}

function recordedOwnerEvent(db: Database, sourceId: string): string | null {
  if (!tableExists(db, "events") || !tableExists(db, "native_owner_evidence")) return null;
  return (
    db.query<{ event_id: string }, [string, string]>(
      `SELECT e.event_id FROM events e JOIN native_owner_evidence n ON n.event_id = e.event_id
        WHERE e.connector_id = ? AND e.source_record_id = ? ORDER BY e.accepted_at, e.event_id LIMIT 1`,
    ).get(OWNER_CONNECTOR_ID, sourceId)?.event_id ?? null
  );
}

function recordedCorrection(db: Database, eventId: string): Claim | null {
  if (!tableExists(db, "claims")) return null;
  const row = db.query<{ claim_id: string }, [string]>("SELECT claim_id FROM claims WHERE json_extract(provenance, '$[0]') = ? ORDER BY created_at, claim_id LIMIT 1").get(eventId);
  return row === null ? null : getClaim(db, row.claim_id);
}

function loadSuperseded(io: ScopedCorrectIo, winnerId: string, fallbackKey = ""): CorrectResult["superseded"] {
  return io.db.query<{ loser: string }, [string]>("SELECT loser FROM claim_supersessions WHERE winner = ? ORDER BY at, loser").all(winnerId).flatMap((row) => {
    const claim = getClaim(io.db, row.loser);
    if (claim === null || !(io.readScope?.claims.canRead(claim) ?? true)) return [];
    return [{ claim_id: claim.claim_id, claim_key: claim.claim_key ?? fallbackKey, was: answerTerms(io.db, claim).value, page_path: readableClaimPage(io, claim) }];
  });
}

function reconstruct(io: ScopedCorrectIo, eventId: string, winner: Claim): CorrectResult {
  const superseded = loadSuperseded(io, winner.claim_id);
  const receipt = winner.receipt_id === null ? null : getCanonReceipt(io.db, winner.receipt_id);
  const rewritten =
    receipt !== null && activePagePath(receipt.page_path) !== null && pageReadable(io, receipt.page_path)
      ? (() => {
          const page = readVaultPage(io, receipt.page_path);
          return [{
            page_path: receipt.page_path, before_hash: receipt.before_hash ?? "", after_hash: receipt.after_hash,
            receipt_id: receipt.receipt_id, diff: page === null ? "" : unifiedDiff("", page.content, receipt.page_path),
          }];
        })()
      : [];
  const pending = correctionRecoveryPending(io.db, winner.claim_id).filter((item) => pageReadable(io, item.page_path));
  for (const path of [...new Set(superseded.flatMap((row) => (row.page_path === null ? [] : [row.page_path])))].slice(0, CORRECTION_MAX_PAGES)) {
    for (const item of correctionRecoveryPending(io.db, winner.claim_id, path)) {
      if (!pending.some((prior) => prior.receipt_id === item.receipt_id)) pending.push(item);
    }
  }
  const terms = answerTerms(io.db, winner);
  return {
    ...(pending.length === 0 ? {} : { recovery_pending: pending }),
    receipt_id: io.readScope === undefined ? winner.receipt_id : (rewritten[0]?.receipt_id ?? null),
    event_id: eventId, claim_ids: [winner.claim_id], superseded, rewritten, ambiguous: [],
    answer: formatAnswer({ label: terms.label, now: terms.value }, superseded, rewritten, rewritten.length === 0 ? null : winner.receipt_id, 0, pending.length === 0 ? undefined : pending),
  };
}

export function getRecordedCorrection(db: Database, input: Pick<CorrectInput, "statement" | "target" | "world">): { event_id: string; claim: Claim } | null {
  const eventId = recordedOwnerEvent(db, sourceRecordId(input.statement, input.target, input.world));
  if (eventId === null) return null;
  const prior = recordedCorrection(db, eventId);
  return prior === null ? null : { event_id: eventId, claim: prior };
}

function replayRecordedCorrection(io: ScopedCorrectIo, input: CorrectInput): CorrectResult | null {
  const recorded = getRecordedCorrection(io.db, input);
  if (recorded === null) return null;
  const { event_id: eventId, claim: prior } = recorded;
  if (!(io.readScope?.claims.canRead(prior) ?? true)) return null;
  if (prior.status === "skipped") throw new CorrectError("below_authority", "correction was below the live claim's authority");
  requireSourceEvents(io.db, prior.provenance, correctionSourceScope(io));
  const replay = reconstruct(io, eventId, prior);
  const recovery = inspectCanonRecovery(io.db);
  if ((recovery.pending || recovery.projection_pending > 0) && replay.recovery_pending === undefined) return { ...replay, recovery_pending: [] };
  if (isIdentityMode(input.world) && prior.receipt_id === null && replay.recovery_pending === undefined) return null;
  return replay;
}

function answerTerms(db: Database, claim: Claim): { readonly label: string; readonly value: string } {
  const semantic = readClaimV2Semantic(db, claim.claim_id);
  if (semantic !== null && semantic.discriminator === "assertion") return describeAssertion(semantic);
  return { label: `${claim.subject ?? "subject"} ${claim.predicate ?? "claim"}`, value: claim.object ?? claim.body };
}

function formatAnswer(
  terms: { readonly label: string; readonly now: string },
  superseded: CorrectResult["superseded"],
  rewritten: CorrectResult["rewritten"],
  receiptId: string | null,
  remainder: number,
  pending?: CorrectResult["recovery_pending"],
  preview = false,
): string {
  const was = superseded[0]?.was;
  const head = `${preview ? "Would correct" : "Corrected"}: ${terms.label} is ${terms.now}${was === undefined ? "" : ` (was: ${was})`}.`;
  const pages = rewritten.map((row) => row.page_path).join(", ");
  const undoIds = [...new Set([receiptId, ...rewritten.map((r) => r.receipt_id)].filter((id): id is string => typeof id === "string" && id.length > 0))];
  const claims = `${superseded.length} claim${superseded.length === 1 ? "" : "s"}`;
  const pageLine =
    pages.length > 0 ? `${preview ? "Would rewrite" : "Rewrote"} ${pages}.`
    : pending !== undefined ? "Canon completion is unconfirmed."
    : preview ? "No canon pages would be rewritten." : "No canon pages rewritten.";
  return [head, preview ? `Would supersede ${claims}.` : `Superseded ${claims}.`, pageLine]
    .join("\n")
    .concat(
      remainder > 0 ? `\n${remainder} more page(s) not rewritten in this pass.` : "",
      pending !== undefined ? "\nCanon recovery is pending. Run kizuki recover --json; unknown external operations require inspection before another change." : "",
      undoIds.length === 0 ? "" : `\nUndo: ${undoIds.map((id) => `kizuki undo ${id}`).join("; ")}`,
    );
}

function correctionMeaning(io: ScopedCorrectIo, live: Claim, identity = false): ClaimMeaning | null {
  const prior = readClaimV2Semantic(io.db, live.claim_id);
  if (prior === null) return null;
  const unsupported = (reason: UnsupportedAssertionReason) => new CorrectError("unsupported_assertion", `${reason}: ${UNSUPPORTED_ASSERTION_REASONS[reason]}`);
  if (prior.schema !== CLAIM_MEANING_SCHEMA) throw unsupported("not_an_assertion");
  const reason = unsupportedCorrectionReason(prior);
  if (reason !== null && !(identity && reason === "classification_claim")) throw unsupported(reason);
  if (io.relay_owner_corrections === false) throw new CorrectError("below_authority", "a typed correction is filed at the owner's authority, which this grant may not relay");
  return prior;
}

function planCorrection(io: ScopedCorrectIo, input: CorrectInput, live: Claim, at: string): WorldPlan | null {
  const prior = correctionMeaning(io, live, isIdentityMode(input.world));
  if (prior === null) {
    if (isSourcePageClaim(io.db, live) && io.relay_owner_corrections === false && live.authority === "owner_correction") {
      throw new CorrectError("below_authority", "this grant cannot overturn an owner correction");
    }
    if (input.world !== undefined) throw new CorrectError("correction_refused", "modes apply to typed world claims");
    return null;
  }
  const plan = planWorldCorrection(io.db, prior, input.world ?? { mode: "replace_object" }, input.statement, at);
  try {
    assertSituationAcyclic(io.db, plan.draft, { owner: io.readScope === undefined, purpose: "correction" }, io.readScope?.claims);
  } catch (error) {
    if (error instanceof ClaimError) throw new CorrectError("correction_refused", error.message, { cause: error });
    throw error;
  }
  if (isIdentityMode(plan.world)) {
    const ctx: ServeContext = { ...(io.readScope?.context ?? { db: io.db, vaultPath: io.vault_path, principal: { ...OWNER, grant: io.grant ?? OWNER.grant } }), sourcePurpose: "correction" };
    if (!identityCorrectionAllowed(ctx, prior.subject, plan.world.object.ref)) {
      throw new CorrectError("correction_refused", "identity endpoints are unavailable or the component exceeds traversal bounds");
    }
  }
  return plan;
}

function acceptOwnerEvent(io: ScopedCorrectIo, input: CorrectInput, live: Claim, at: string, plan: WorldPlan | null): { event_id: string; duplicate: boolean } {
  const sourceId = sourceRecordId(input.statement, input.target, input.world);
  const existing = findOwnerEvent(io.db, sourceId);
  const event: CaptureEventInput = {
    schema: "kizuki.event/v1", connector_id: OWNER_CONNECTOR_ID, source_record_id: sourceId, kind: "note",
    occurred_at: at, observed_at: at, text: input.statement,
    subjects: plan === null ? ownerSubjects(input.target, live) : [{ subject_id: plan.prior.subject.id, role: "about" }],
    sensitivity_hint: "private", deleted: false, attachments: [],
    metadata: {
      taint: "owner", origin: "external", target: input.target ?? {},
      ...(plan === null ? {} : {
        world_target: {
          claim_id: live.claim_id, semantic_key: semanticKey(plan.prior), subject: plan.prior.subject, predicate: plan.prior.predicate,
          ...(isIdentityMode(plan.world) ? { identity_mode: plan.world.mode } : {}),
          ...(plan.endpoints.length === 0 ? {} : { endpoints: plan.endpoints }),
        },
      }),
    },
  };
  if (input.dry_run === true) return { event_id: existing ?? mintId(io), duplicate: existing !== null };
  try { return recordNativeCorrection(io.db, event, sourceId, io.scoped?.assertCurrent); }
  catch (error) {
    if (io.scoped !== undefined || error instanceof ErasurePendingError) throw error;
    throw new CorrectError("ledger_rejected", "owner correction conflicts with existing evidence or could not be recorded");
  }
}

async function insertCorrection(io: ScopedCorrectIo, input: CorrectInput, live: Claim, eventId: string, at: string, provenance: readonly string[], plan: WorldPlan | null): Promise<Claim> {
  const parsed = plan === null ? objectFromStatement(input.statement, live) : null;
  const producer: Producer = io.producer ?? "owner";
  const relay = io.relay_owner_corrections !== false;
  const pageCorrection = isSourcePageClaim(io.db, live);
  const typedSemantic = plan?.build(eventId);
  const prepared = await prepareClaimInsert(
    { db: io.db, now: () => at, ...(io.retrieval === undefined ? {} : { retrieval: io.retrieval }), ...visibilityOpt(io) },
    {
      kind: live.kind === "entity" ? "entity" : "claim", target: live.target, subject: live.subject, predicate: live.predicate,
      ...(pageCorrection ? { page_correction_target: live.claim_id, ...(!relay ? { relay_ceiling: "owner_authored" as const } : {}) } : {}),
      ...(parsed === null ? {} : { object: parsed.object, polarity: parsed.polarity }),
      body: input.statement, frontmatter: portableFrontmatter(live),
      provenance: typedSemantic === undefined ? [...new Set([eventId, ...provenance])] : [eventId],
      subjects: typedSemantic === undefined && live.subject !== null ? [live.subject] : [],
      producer, confidence: 1, sensitivity: live.sensitivity, taint: "clean", valid_from: at,
      intent: relay || pageCorrection ? "correct" : "propose", events: ownerEventFact(eventId, input.statement),
      ...(typedSemantic === undefined ? {} : {
        semantic: typedSemantic,
        world_admission: {
          schema: "kizuki.world-admission/v1" as const, semantic: typedSemantic,
          rendering: { body: input.statement, frontmatter: portableFrontmatter(live) },
          authority: "owner_correction" as const, confidence: 1, epistemicKind: "owner_assertion" as const,
        },
      }),
    },
  );
  let result;
  try {
    result = io.db.transaction(() => {
      io.scoped?.assertCurrent();
      const inserted = prepared.apply();
      const active = inserted.outcome === "stored" || inserted.outcome === "duplicate";
      if (isSourcePageClaim(io.db, live) && active) supersedeLiveGroup(io.db, inserted.claim, at, io.readScope?.claims, live);
      if (typedSemantic !== undefined && !isIdentityMode(plan?.world) && active) supersedeExactWorldClaim(io, inserted.claim, live.claim_id, at);
      if (typedSemantic === undefined && live.claim_key === null && inserted.outcome === "stored") supersedeExactClaim(io, inserted.claim, live.claim_id, at);
      if (active) {
        const exactMulti = typedSemantic === undefined && !pageCorrection && input.target?.claim_id === live.claim_id &&
          live.claim_key !== null && live.predicate !== null && getPredicate(live.predicate)?.cardinality === "multi";
        if (exactMulti) {
          if (getClaim(io.db, live.claim_id)?.superseded_by !== inserted.claim.claim_id) supersedeExactKeyedClaim(io, inserted.claim, live.claim_id, live.claim_key!, at);
        } else {
          supersedeLiveGroup(io.db, inserted.claim, at, io.readScope?.claims);
        }
      }
      return inserted;
    }).immediate();
  } catch (error) {
    if (error instanceof ClaimError && error.code.startsWith("world_")) throw new CorrectError("correction_refused", error.message, { cause: error });
    throw error;
  }
  await retryRetrievalOps({ db: io.db, ...(io.retrieval === undefined ? {} : { retrieval: io.retrieval }), ...visibilityOpt(io) });
  if (result.outcome === "skipped" || (result.outcome === "duplicate" && result.claim.status === "skipped")) {
    throw new CorrectError("below_authority", "correction was below the live claim's authority");
  }
  return result.outcome === "contested" ? result.incoming : result.claim;
}

function pageEntryIfReadable(io: ScopedCorrectIo, path: string | null, relevance: number): AffectedPage | null {
  if (path === null || !pageReadable(io, path)) return null;
  const id = readVaultPage(io, path)?.data["id"];
  return typeof id === "string" ? { page_id: id, rel_path: path, relevance } : null;
}

function affectedPages(io: ScopedCorrectIo, group: Claim[], winner: Claim): AffectedPage[] {
  if (group.length === 1 && group[0]?.claim_key === null) {
    const entry = pageEntryIfReadable(io, pagePathForClaim(io.db, group[0]), 1);
    return entry === null ? [] : [entry];
  }
  if (isWorldTyped(io.db, winner.claim_id)) {
    const entry = pageEntryIfReadable(io, pagePathForClaim(io.db, winner), 1);
    return entry === null ? [] : [entry];
  }
  const seen = new Map<string, AffectedPage>();
  const add = (pageId: string, relPath: string, relevance: number): void => {
    if (activePagePath(relPath) === null || !pageReadable(io, relPath)) return;
    const current = seen.get(relPath);
    if (current === undefined || relevance > current.relevance) seen.set(relPath, { page_id: pageId, rel_path: relPath, relevance });
  };
  const keys = new Set<string>();
  if (winner.claim_key !== null) keys.add(winner.claim_key);
  for (const claim of group) {
    if (claim.claim_key !== null) keys.add(claim.claim_key);
    const entry = pageEntryIfReadable(io, pagePathForClaim(io.db, claim), 1);
    if (entry !== null) add(entry.page_id, entry.rel_path, 1);
  }
  if (tableExists(io.db, "claim_bindings")) {
    const bindStmt = io.db.query<{ page_id: string }, [string]>("SELECT page_id FROM claim_bindings WHERE claim_key = ? ORDER BY bound_at DESC, page_id");
    for (const key of keys) for (const row of bindStmt.all(key)) {
      const indexed = pageIndexById(io.db, row.page_id);
      if (indexed !== null) add(indexed.page_id, indexed.rel_path, 1);
    }
  }
  const provenance = new Set(group.flatMap((c) => c.provenance));
  provenance.add(winner.provenance[0] ?? "");
  if (tableExists(io.db, "canon_receipts")) {
    for (const row of io.db.query<{ page_path: string; provenance: string }, []>("SELECT page_path, provenance FROM canon_receipts").all()) {
      let sources: unknown;
      try { sources = JSON.parse(row.provenance); } catch { continue; }
      if (!Array.isArray(sources) || !sources.some((id) => typeof id === "string" && provenance.has(id))) continue;
      const id = readVaultPage(io, row.page_path)?.data["id"];
      if (typeof id === "string") add(id, row.page_path, 0.8);
    }
  }
  if (winner.subject !== null) for (const entry of pagesForSubject(io.db, winner.subject)) add(entry.page_id, entry.rel_path, 0.6);
  if (typeof winner.target === "string" && winner.target.length > 0) {
    const byId = pageIndexById(io.db, winner.target);
    if (byId !== null) add(byId.page_id, byId.rel_path, 0.9);
  }
  return [...seen.values()].sort((l, r) => (l.relevance !== r.relevance ? r.relevance - l.relevance : l.rel_path < r.rel_path ? -1 : l.rel_path > r.rel_path ? 1 : 0));
}

export async function correct(io: CorrectIo, input: CorrectInput): Promise<CorrectResult> {
  io = snapshotCorrectIo(io);
  input = captureCorrectInput(input);
  try {
    return await withCanonMutationAsync(io, (owner, owned) => correctOwned(owner, owned, input));
  } catch (error) {
    if (error instanceof VaultMutationError && error.code === "writer_busy") throw new CorrectError("writer_busy", "canon writer is busy; retry the correction");
    throw error;
  }
}

export async function correctWithinMutation(scope: VaultMutationScope, io: CorrectIo, input: CorrectInput): Promise<CorrectResult> {
  return correctOwned(scope, io, captureCorrectInput(input));
}

function captureCorrectInput(input: CorrectInput): CorrectInput {
  const { statement, target, scope, dry_run, world } = input;
  return Object.freeze({
    statement,
    ...(target === undefined ? {} : { target: Object.freeze({ ...target }) }),
    ...(scope === undefined ? {} : { scope: Object.freeze({ ...scope }) }),
    ...(dry_run === undefined ? {} : { dry_run }),
    ...(world === undefined ? {} : { world: structuredClone(world) }),
  });
}

async function correctOwned(scope: VaultMutationScope, io: ScopedCorrectIo, input: CorrectInput): Promise<CorrectResult> {
  requireCanonFiles(scope, io);
  io = scopeCorrection(scope, io);
  assertInputs(io, input);
  initClaimsEpoch(io.db);
  if (!hasExactTarget(input.target)) throw new CorrectError("target_required", TARGET_REQUIRED_HINT);
  if (input.dry_run !== true) {
    const recorded = replayRecordedCorrection(io, input);
    if (recorded !== null) return recorded;
  }
  if (io.scoped !== undefined) io.db.transaction(io.scoped.assertCurrent).immediate();
  const group = loadExactGroup(io, input.target as CorrectTarget, input.scope);
  if (group.length === 0) throw new CorrectError("claim_unknown", "no live claims matched the target and scope");
  if (io.relay_owner_corrections === false && group.some((c) => c.authority === "owner_correction" && c.predicate !== null && getPredicate(c.predicate)?.cardinality === "multi")) {
    throw new CorrectError("below_authority", "this grant cannot overturn an owner correction");
  }
  const provenance = [...new Set(group.flatMap((c) => c.provenance))];
  requireSourceEvents(io.db, provenance, correctionSourceScope(io));
  const seed = seedClaim(group, input.target as CorrectTarget);
  const retryIdentity = isIdentityMode(input.world) ? getRecordedCorrection(io.db, input) : null;
  const at = retryIdentity?.claim.asserted_at ?? nowOf(io);
  const plan = planCorrection(io, input, seed, at);
  const exactLegacy = plan === null && seed.claim_key === null;
  if (io.readScope !== undefined) affectedPages(io, group, seed);
  const budget = io.budget ?? createBudgetTracker({ canon_writes_per_run: CORRECTION_MAX_PAGES });
  const canon = snapshotCanonIo(io);
  if (input.dry_run !== true && isIdentityMode(plan?.world)) {
    const initial = worldCanonTarget(io.db, seed.claim_id);
    if (initial.action === "create") {
      try {
        applyCanonWriteOwned(scope, canon, seed, initial, { writer: "correction", budget, ...(io.readScope === undefined ? {} : { readScope: io.readScope }) });
      } catch (error) {
        if (error instanceof BudgetExhausted) throw new CorrectError("budget_exhausted", error.stopped, { cause: error });
        throw error;
      }
    }
  }
  const accepted = acceptOwnerEvent(io, input, seed, at, plan);

  if (input.dry_run === true) {
    const said = plan === null ? { label: answerTerms(io.db, seed).label, value: objectFromStatement(input.statement, seed).object } : describeAssertion(plan.build(accepted.event_id));
    const superseded = (isIdentityMode(plan?.world) ? [] : group).map((c) => ({
      claim_id: c.claim_id, claim_key: c.claim_key ?? "", was: answerTerms(io.db, c).value, page_path: readableClaimPage(io, c),
    }));
    const allPreviewPages = affectedPages(io, group, seed);
    const rewritten = allPreviewPages.slice(0, CORRECTION_MAX_PAGES).flatMap((page) => {
      const existing = readVaultPage(io, page.rel_path);
      if (existing === null) return [];
      if (plan !== null) return [{ page_path: page.rel_path, before_hash: existing.hash, after_hash: "", receipt_id: null, diff: "" }];
      const after = existing.content.replace(seed.body, input.statement);
      return [{ page_path: page.rel_path, before_hash: existing.hash, after_hash: new Bun.CryptoHasher("sha256").update(after).digest("hex"), receipt_id: null, diff: unifiedDiff(existing.content, after, page.rel_path) }];
    });
    return {
      receipt_id: null, event_id: accepted.event_id, claim_ids: [], superseded, rewritten, ambiguous: [],
      answer: formatAnswer({ label: said.label, now: said.value }, superseded, rewritten, null, Math.max(0, allPreviewPages.length - CORRECTION_MAX_PAGES), undefined, true),
    };
  }

  const winner = await insertCorrection(io, input, seed, accepted.event_id, at, provenance, plan);
  const superseded = loadSuperseded(io, winner.claim_id, winner.claim_key ?? "");
  let pages = affectedPages(io, group, winner);
  if (pages.length === 0 && exactLegacy) {
    const decision = resolveTarget(canon, winner);
    if (decision.action === "edit" || decision.action === "supersede") pages = [{ page_id: decision.page_id, rel_path: decision.rel_path, relevance: 1 }];
  }
  const remainder = Math.max(0, pages.length - CORRECTION_MAX_PAGES);
  const rewritten: CorrectResult["rewritten"] = [];
  const claimIds = [winner.claim_id];
  let recoveryPending: CorrectResult["recovery_pending"];
  let receiptId: string | null = null;

  for (const [index, page] of pages.slice(0, CORRECTION_MAX_PAGES).entries()) {
    const held = correctionRecoveryPending(io.db, winner.claim_id, page.rel_path);
    if (held.length > 0) { recoveryPending = [...(recoveryPending ?? []), ...held]; continue; }
    const existing = readVaultPage(io, page.rel_path);
    if (existing === null || !pageReadable(io, page.rel_path)) continue;
    const before = existing.content;
    let claim = winner;
    if (index > 0) {
      const extra = await insertClaim(
        { db: io.db, now: () => at, ...visibilityOpt(io) },
        {
          kind: "claim", target: page.page_id, subject: winner.subject, predicate: null, object: null,
          body: input.statement, frontmatter: portableFrontmatter(winner), provenance: winner.provenance,
          subjects: winner.subjects, producer: winner.producer, confidence: 1, sensitivity: winner.sensitivity,
          taint: "clean", intent: io.relay_owner_corrections === false ? "propose" : "correct",
          events: ownerEventFact(accepted.event_id, input.statement),
        },
      );
      if (extra.outcome === "stored" || extra.outcome === "contested") {
        claim = extra.outcome === "stored" ? extra.claim : extra.incoming;
        claimIds.push(claim.claim_id);
      } else { continue; }
    }
    const stored = getClaim(io.db, claim.claim_id);
    if (stored === null || stored.receipt_id !== null) continue;
    const typed = isWorldTyped(io.db, stored.claim_id);
    const decision = typed ? worldCanonTarget(io.db, stored.claim_id) : resolveTarget(canon, stored);
    if (decision.action === "skip") continue;
    const writeDecision = typed || decision.action === "create"
      ? decision
      : { action: "supersede" as const, page_id: page.page_id, rel_path: page.rel_path, superseded: superseded.map((r) => r.claim_id) };
    let receipt: ReturnType<typeof applyCanonWriteOwned>;
    try {
      receipt = applyCanonWriteOwned(scope, canon, stored, writeDecision, {
        writer: "correction", budget,
        ...(io.readScope === undefined ? {} : { readScope: { ...io.readScope, correction: { claim_id: stored.claim_id, event_id: accepted.event_id } } }),
      });
    } catch (error) {
      const pending = correctionRecoveryPending(io.db, stored.claim_id);
      if (pending.length > 0 || error instanceof CanonRecoveryError) { recoveryPending = pending; break; }
      if (error instanceof BudgetExhausted) throw new CorrectError("budget_exhausted", error.stopped, { cause: error });
      if (error instanceof CanonWriteError) continue;
      throw error;
    }
    if (receiptId === null) receiptId = receipt.receipt_id;
    const pending = correctionRecoveryPending(io.db, stored.claim_id, receipt.page_path);
    if (pending.length > 0) recoveryPending = [...(recoveryPending ?? []), ...pending];
    const after = readVaultPage(io, receipt.page_path);
    rewritten.push({
      page_path: receipt.page_path, before_hash: receipt.before_hash ?? "", after_hash: receipt.after_hash,
      receipt_id: receipt.receipt_id, diff: unifiedDiff(before, after?.content ?? before, receipt.page_path),
    });
  }

  bumpClaimsEpoch(io.db);
  if (recoveryPending === undefined) io.db.query("UPDATE native_owner_evidence SET filing_state='filed' WHERE event_id=?").run(accepted.event_id);
  const terms = answerTerms(io.db, winner);
  return {
    receipt_id: receiptId, event_id: accepted.event_id, claim_ids: claimIds, superseded, rewritten, ambiguous: [],
    ...(recoveryPending === undefined ? {} : { recovery_pending: recoveryPending }),
    answer: formatAnswer({ label: terms.label, now: terms.value }, superseded, rewritten, receiptId, remainder, recoveryPending),
  };
}
