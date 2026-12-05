import { pageIndexByPath } from "./store";
import { getCanonReceipt } from "./receipts";
import type { TargetDecision } from "./arbiter";
import { parseFrontmatter } from "../vault/frontmatter";
import { hashBytes, ABSENT_PAGE_HASH } from "../vault/write";
import { isWorldCanonReceipt, type RetainedWorldCanonReceipt } from "./world-receipt";
import type { Database } from "bun:sqlite";
import { OWNER } from "../agents";
import { SENSITIVITY_ORDER, isSensitivity } from "../agents/types";
import { getClaim } from "../claims/store";
import type { ClaimVisibility } from "../claims/visibility";
import { semanticKey } from "../claims/claim-v2-keys";
import { readClaimV2Semantic } from "../claims/claim-v2-commit";
import { rawSubjectNamespace, type ClaimV2Assertion, type RawSubjectRef } from "../contracts/claim-v2";
import { AUTHORITY_TIERS, type AuthorityTier, type Claim } from "../contracts/proposal";
import { activeWorldRegistry } from "../contracts/world-vocabulary";
import type { PageType } from "../vault/schema";
import type { WorldAdmission } from "../contracts/world-admission";
import { canonicalJson, sha256Hex } from "../util/hash";
import { eligibleWorldClaim, type Eligible, type EligibleSupport, type ReadBudget } from "../world/projection";
import { retainedWorldClaimForReceipt } from "../world/pipeline/eligible";
import { authorizedSupportSql } from "../world/policy-sql";
import { heldClaimSql } from "../world/corroboration";
import type { ServeContext } from "../serving/types";
import type { WorldClaimBasis } from "./world-receipt";
import { CanonWriteError } from "./errors";
import { renderWorldAssertion } from "./world-rendering";

const MAX_PAGE_CLAIMS = 64;
/** Groups one scan reads; a queue longer than this is read a window at a time. */
const MAX_PENDING_GROUPS = 32;
/** Above this remaining non-excluded handle count, scan unwritten claims instead of bindings. */
const BINDING_SCAN_THRESHOLD = 2048;

const SUBJECT_NAMESPACE_SQL = `CASE
  WHEN m.subject_kind = 'occurrence' OR json_type(m.payload, '$.subject.namespace') IS NULL THEN ''
  ELSE json_object(
    'connector_id', json_extract(m.payload, '$.subject.namespace.connector_id'),
    'source_key', json_extract(m.payload, '$.subject.namespace.source_key')
  )
END`;

export function worldAdmissionHash(admission: WorldAdmission): string {
  return sha256Hex(`kizuki.world-canon-admission/v1\0${canonicalJson(admission)}`);
}
export function worldCanonPath(handle: string): string {
  if (!/^[0-9a-f]{32}$/.test(handle)) throw new CanonWriteError("target_invalid", "invalid world handle");
  return `auto/world/${handle}.md`;
}
function handleForSemantic(db: Database, semantic: { readonly subject: RawSubjectRef }): string | null {
  return db
    .query<{ handle_id: string }, [string, string, string]>(
      "SELECT handle_id FROM semantic_bindings WHERE raw_kind=? AND raw_namespace=? AND raw_id=?",
    )
    .get(semantic.subject.kind, rawSubjectNamespace(semantic.subject), semantic.subject.id)?.handle_id ?? null;
}
export function worldClaimHandle(db: Database, claimId: string): string | null {
  const semantic = readClaimV2Semantic(db, claimId);
  if (semantic === null || semantic.discriminator !== "assertion") return null;
  return handleForSemantic(db, semantic);
}
export function worldCanonTarget(db: Database, claimId: string): TargetDecision {
  const handle = worldClaimHandle(db, claimId);
  if (handle === null) throw new CanonWriteError("decision_stale", "typed canon handle missing");
  const path = worldCanonPath(handle), indexed = pageIndexByPath(db, path);
  return indexed === null ? { action: "create", rel_path: path } : { action: "edit", page_id: indexed.page_id, rel_path: path, reason: "explicit" };
}

const DEFAULT_PAGE_TYPE: PageType = "topic";
/** A classification claim decides the page type and a label claim its title; the registry knows both. The first kind that leaves the default keeps it. */
function pageTypeOf(semantic: ClaimV2Assertion, current: PageType): PageType {
  if (current !== DEFAULT_PAGE_TYPE || semantic.predicate !== "world.kind" || semantic.object.kind !== "vocabulary") return current;
  return activeWorldRegistry().kindByVocabularyId(semantic.object.ref.id)?.pageType ?? current;
}
function titleOf(semantic: ClaimV2Assertion, current: string): string {
  return activeWorldRegistry().isLabelPredicate(semantic.predicate) && semantic.object.kind === "literal" ? semantic.object.value : current;
}
function context(db: Database): ServeContext { return { db, vaultPath: "", principal: OWNER, sourcePurpose: "derive" }; }
function semanticBody(semantic: ClaimV2Assertion, support: EligibleSupport): string {
  const body = renderWorldAssertion(semantic);
  // A native correction's explicit statement belongs to this current assertion.
  // Connector/model prose may mention unrelated facts and remains evidence only.
  return support.row.support_origin === "native_owner" && support.admission.rendering.body.trim().length > 0
    ? `${body}\nOwner statement: ${support.admission.rendering.body.trim()}` : body;
}
function render(claim: Claim, support: EligibleSupport, semantic: ClaimV2Assertion): Claim {
  return { ...claim, body: semanticBody(semantic, support), frontmatter: {}, taint: support.row.support_origin === "native_owner" ? claim.taint : "quoted", authority: support.admission.authority, confidence: support.admission.confidence, provenance: support.events.map(event => event.event_id) };
}
export interface WorldMaterialization {
  readonly handle: string; readonly claims: readonly Claim[]; readonly basis: readonly WorldClaimBasis[];
  readonly title: string; readonly pageType: PageType;
}
export interface WorldMaterializationScope {
  readonly context: ServeContext;
  readonly claims: ClaimVisibility;
  /** This pass's native statement is caller-owned input, even when recorded private. */
  readonly correction?: { readonly claim_id: string; readonly event_id: string };
}
/** Select one complete admitted support per assertion; never pool partial or denied support. */
export function selectWorldMaterialization(
  db: Database,
  handle: string,
  readScope?: WorldMaterializationScope,
): WorldMaterialization | null {
  if (readScope !== undefined && readScope.context.db !== db)
    throw new CanonWriteError("decision_stale", "typed canon read scope names another ledger");
  const ctx = readScope?.context ?? context(db);
  const visibility = readScope?.claims;
  const permitted = authorizedSupportSql(ctx);
  const held = heldClaimSql("claims", permitted);
  const budget: ReadBudget = { bytes: 0, verifiedClaims: new WeakMap() };
  const candidates = db.query<{ claim_id: string }, (string | number)[]>(`
    SELECT DISTINCT claims.claim_id FROM claims
    JOIN claim_v2_support s USING(claim_id)
    JOIN semantic_allocations a USING(support_key)
    JOIN semantic_bindings b USING(handle_id)
    JOIN claim_v2_semantics m ON m.claim_id=claims.claim_id
      AND m.discriminator='assertion'
      AND m.subject_kind=b.raw_kind AND m.subject_id=b.raw_id
      AND b.raw_namespace=${SUBJECT_NAMESPACE_SQL}
    WHERE claims.is_world_typed=1 AND claims.status='live' AND a.handle_id=?
      AND ${permitted.sql} AND NOT ${held.sql} ${visibility === undefined ? "" : `AND (${visibility.sql})`}
    ORDER BY claims.claim_id LIMIT ?
  `).all(handle, ...permitted.bindings, ...held.bindings, ...(visibility?.bindings ?? []), MAX_PAGE_CLAIMS + 1);
  const correction = readScope?.correction;
  if (correction !== undefined && !candidates.some(candidate => candidate.claim_id === correction.claim_id))
    candidates.push({ claim_id: correction.claim_id });

  const claims: Claim[] = [];
  const basis: WorldClaimBasis[] = [];
  let title = "Knowledge record", pageType: PageType = DEFAULT_PAGE_TYPE;
  for (const candidate of candidates) {
    const own = correction?.claim_id === candidate.claim_id ? correction : undefined;
    // Restrict the exemption to the exact newly recorded native statement, never
    // other support attached to the assertion. All existing evidence uses ctx.
    const supportKeys = own === undefined ? undefined : db.query<{ support_key: string }, [string, string, string]>(`
      SELECT s.support_key FROM claim_v2_support s
      WHERE s.claim_id=? AND s.support_origin='native_owner'
        AND EXISTS(SELECT 1 FROM claim_v2_support_events se WHERE se.support_key=s.support_key AND se.event_id=?)
        AND NOT EXISTS(SELECT 1 FROM claim_v2_support_events se WHERE se.support_key=s.support_key AND se.event_id<>?)
    `).all(candidate.claim_id, own.event_id, own.event_id).map(row => row.support_key);
    const eligible = eligibleWorldClaim(own === undefined ? ctx : context(db), candidate.claim_id,
      { kind: "all" }, budget, supportKeys === undefined ? {} : { supportKeys });
    if (eligible === null) continue;
    if (handleForSemantic(db, eligible.semantic) !== handle) continue;
    const support = eligible.supports[0];
    const claim = getClaim(db, candidate.claim_id);
    if (support === undefined || claim === null ||
      (own === undefined && !(visibility?.canRead(claim) ?? true))) continue;
    if (claims.length === MAX_PAGE_CLAIMS)
      throw new CanonWriteError("batch_too_large", "world page exceeds its bounded materialization");
    const semantic = eligible.semantic;
    pageType = pageTypeOf(semantic, pageType);
    title = titleOf(semantic, title);
    claims.push(render(claim, support, semantic));
    basis.push({ claim_id: claim.claim_id, semantic_key: semanticKey(semantic), rendering: "semantic/v1", supports: [{
      support_key: support.row.support_key, admission_hash: worldAdmissionHash(support.admission),
    }] });
  }
  return claims.length === 0 ? null : { handle, claims, basis, title, pageType };
}

type BasisProof = "current" | "historical" | "receipt_custody";

interface BasisCaches {
  readonly budget: ReadBudget;
  readonly eligible: Map<string, Eligible | null>;
  readonly handles: Map<string, string | null>;
  readonly claims: Map<string, Claim | null>;
}

function createBasisCaches(): BasisCaches {
  return {
    budget: { bytes: 0, verifiedClaims: new WeakMap() },
    eligible: new Map(),
    handles: new Map(),
    claims: new Map(),
  };
}

function basisClaimRaw(db: Database, item: WorldClaimBasis, budget: ReadBudget, proof: BasisProof): Eligible | null {
  const supportKeys = item.supports.map(support => support.support_key);
  return proof === "receipt_custody"
    ? retainedWorldClaimForReceipt(db, item.claim_id, budget, supportKeys)
    : eligibleWorldClaim(context(db), item.claim_id, { kind: "all" }, budget, { ...(proof === "historical" ? { historical: true as const } : {}), supportKeys });
}

function basisItemMatches(eligible: Eligible | null, item: WorldClaimBasis): eligible is Eligible {
  return eligible !== null
    && semanticKey(eligible.semantic) === item.semantic_key
    && item.supports.every(expected =>
      eligible.supports.some(actual => actual.row.support_key === expected.support_key && worldAdmissionHash(actual.admission) === expected.admission_hash));
}

function lookupBasisClaim(db: Database, item: WorldClaimBasis, proof: BasisProof, caches: BasisCaches): Eligible | null {
  const itemKey = `${item.claim_id}\0${item.supports.map(s => s.support_key).join(",")}`;
  const exactKey = `${proof}\0${itemKey}`;
  if (caches.eligible.has(exactKey)) return caches.eligible.get(exactKey)!;
  // Stronger proofs strictly imply weaker ones when non-null: current => historical => receipt_custody.
  if (proof !== "current") {
    const current = caches.eligible.get(`current\0${itemKey}`);
    if (current !== undefined && current !== null) return current;
    if (proof === "receipt_custody") {
      const historical = caches.eligible.get(`historical\0${itemKey}`);
      if (historical !== undefined && historical !== null) return historical;
    }
  }
  const result = basisClaimRaw(db, item, caches.budget, proof);
  caches.eligible.set(exactKey, result);
  return result;
}

function lookupHandle(db: Database, claimId: string, semantic: ClaimV2Assertion | undefined, caches: BasisCaches): string | null {
  if (caches.handles.has(claimId)) return caches.handles.get(claimId)!;
  const handle = semantic === undefined ? worldClaimHandle(db, claimId) : handleForSemantic(db, semantic);
  caches.handles.set(claimId, handle);
  return handle;
}

function lookupClaim(db: Database, claimId: string, caches: BasisCaches): Claim | null {
  if (caches.claims.has(claimId)) return caches.claims.get(claimId)!;
  const claim = getClaim(db, claimId);
  caches.claims.set(claimId, claim);
  return claim;
}

function assertBasisWithCaches(db: Database, basis: readonly WorldClaimBasis[] | null, proof: BasisProof, caches: BasisCaches): Eligible[] {
  const verified: Eligible[] = [];
  for (const item of basis ?? []) {
    const eligible = lookupBasisClaim(db, item, proof, caches);
    if (!basisItemMatches(eligible, item)) {
      throw new CanonWriteError(
        "decision_stale",
        proof === "receipt_custody"
          ? "retained world support changed before canon admission"
          : "world support changed before canon admission",
      );
    }
    verified.push(eligible);
  }
  return verified;
}

/** Retained bytes can prove custody after a tombstone, never permission to serve or undo them. */
export function assertRetainedWorldBasis(db: Database, basis: readonly WorldClaimBasis[] | null): void {
  assertBasisWithCaches(db, basis, "receipt_custody", createBasisCaches());
}
/** Exact selected historical support remains valid after supersession, but never after source loss. */
export function worldBasisAllowed(ctx: ServeContext, basis: readonly WorldClaimBasis[] | null, historical = false, sharedBudget?: ReadBudget): boolean {
  if (basis === null) return true;
  try {
    const budget: ReadBudget = sharedBudget ?? { bytes: 0, verifiedClaims: new WeakMap() };
    return basis.every(item => {
      const eligible = eligibleWorldClaim(ctx, item.claim_id, { kind: "all" }, budget, { ...(historical ? { historical: true as const } : {}), supportKeys: item.supports.map(support => support.support_key) });
      return basisItemMatches(eligible, item);
    });
  } catch { return false; }
}
export function assertWorldBasis(db: Database, basis: readonly WorldClaimBasis[] | null, historical = false): void {
  assertBasisWithCaches(db, basis, historical ? "historical" : "current", createBasisCaches());
}

export interface PendingWorldGroup { readonly handle: string; readonly claims: Claim[]; }
/**
 * Distinct bounded queue: neutral typed parents never enter the legacy
 * materializer. Groups whose handle is in `excluded` are filtered directly in
 * SQL before support/held checks so thousands of quarantined handles do not
 * force repeated full-table rescans or block the write pass.
 */
export function pendingWorldCanonClaims(
  db: Database,
  limit = 32,
  excluded: ReadonlySet<string> = new Set(),
  existingOnly = false,
): PendingWorldGroup[] {
  if (limit <= 0) return [];
  const totalBindings = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM semantic_bindings").get()?.n ?? 0;
  if (totalBindings === 0) return [];

  const ctx = context(db);
  const permitted = authorizedSupportSql(ctx);
  const held = heldClaimSql("c", permitted);
  const window = MAX_PENDING_GROUPS * MAX_PAGE_CLAIMS;

  const seenExcluded = new Set<string>(excluded);
  const selectedHandles: string[] = [];

  for (const priority of (existingOnly ? [1] : [1, 0])) {
    if (selectedHandles.length >= limit) break;
    let after = "";
    while (selectedHandles.length < limit) {
      const remaining = limit - selectedHandles.length;
      const batchLimit = remaining === 1 ? 1 : Math.min(remaining * 8, window);
      const hasExcluded = seenExcluded.size > 0;
      const excludedJson = hasExcluded ? JSON.stringify([...seenExcluded]) : "";
      const useBindingFirst = hasExcluded && totalBindings - seenExcluded.size <= BINDING_SCAN_THRESHOLD;

      let rows: { claim_id: string; handle_id: string }[];
      if (useBindingFirst) {
        rows = db.query<{ claim_id: string; handle_id: string }, (string | number)[]>(`
          SELECT c.claim_id, b.handle_id
          FROM semantic_bindings b
          CROSS JOIN claim_v2_semantics m
          CROSS JOIN claims c
          LEFT JOIN page_index p ON p.rel_path = 'auto/world/' || b.handle_id || '.md'
          WHERE b.handle_id NOT IN (SELECT value FROM json_each(?))
            AND m.subject_kind = b.raw_kind
            AND m.subject_id = b.raw_id
            AND m.discriminator = 'assertion'
            AND b.raw_namespace = ${SUBJECT_NAMESPACE_SQL}
            AND c.claim_id = m.claim_id
            AND c.is_world_typed = 1
            AND c.status = 'live'
            AND c.receipt_id IS NULL
            AND c.claim_id > ?
            AND CASE
              WHEN (p.rel_path IS NOT NULL) = ?
                THEN (EXISTS(SELECT 1 FROM claim_v2_support s WHERE s.claim_id = c.claim_id AND ${permitted.sql}) AND NOT ${held.sql})
              ELSE 0
            END = 1
          ORDER BY c.claim_id
          LIMIT ?
        `).all(excludedJson, after, priority, ...permitted.bindings, ...held.bindings, batchLimit);
      } else {
        const excludedPredicate = hasExcluded ? "AND b.handle_id NOT IN (SELECT value FROM json_each(?))" : "";
        const bindings: (string | number)[] = [after];
        if (hasExcluded) bindings.push(excludedJson);
        bindings.push(priority, ...permitted.bindings, ...held.bindings, batchLimit);
        rows = db.query<{ claim_id: string; handle_id: string }, (string | number)[]>(`
          SELECT c.claim_id, b.handle_id
          FROM claims c
          CROSS JOIN claim_v2_semantics m
          CROSS JOIN semantic_bindings b
          LEFT JOIN page_index p ON p.rel_path = 'auto/world/' || b.handle_id || '.md'
          WHERE c.is_world_typed = 1
            AND c.status = 'live'
            AND c.receipt_id IS NULL
            AND c.claim_id > ?
            AND m.claim_id = c.claim_id
            AND m.discriminator = 'assertion'
            AND b.raw_kind = m.subject_kind
            AND b.raw_namespace = ${SUBJECT_NAMESPACE_SQL}
            AND b.raw_id = m.subject_id
            ${excludedPredicate}
            AND CASE
              WHEN (p.rel_path IS NOT NULL) = ?
                THEN (EXISTS(SELECT 1 FROM claim_v2_support s WHERE s.claim_id = c.claim_id AND ${permitted.sql}) AND NOT ${held.sql})
              ELSE 0
            END = 1
          ORDER BY c.claim_id
          LIMIT ?
        `).all(...bindings);
      }

      if (rows.length === 0) break;
      for (const row of rows) {
        if (seenExcluded.has(row.handle_id)) continue;
        seenExcluded.add(row.handle_id);
        selectedHandles.push(row.handle_id);
        if (selectedHandles.length >= limit) break;
      }
      if (rows.length < batchLimit) break;
      after = rows[rows.length - 1]!.claim_id;
    }
  }

  if (selectedHandles.length === 0) return [];
  const perHandleStmt = db.query<{ claim_id: string }, (string | number)[]>(`
    SELECT c.claim_id
    FROM semantic_bindings b
    CROSS JOIN claim_v2_semantics m
    CROSS JOIN claims c
    WHERE b.handle_id = ?
      AND m.subject_kind = b.raw_kind
      AND m.subject_id = b.raw_id
      AND m.discriminator = 'assertion'
      AND b.raw_namespace = ${SUBJECT_NAMESPACE_SQL}
      AND c.claim_id = m.claim_id
      AND c.is_world_typed = 1
      AND c.status = 'live'
      AND c.receipt_id IS NULL
      AND EXISTS(SELECT 1 FROM claim_v2_support s WHERE s.claim_id = c.claim_id AND ${permitted.sql})
      AND NOT ${held.sql}
    ORDER BY c.claim_id
    LIMIT ?
  `);

  const groups: PendingWorldGroup[] = [];
  for (const handle of selectedHandles) {
    const claimIds = perHandleStmt.all(handle, ...permitted.bindings, ...held.bindings, MAX_PAGE_CLAIMS);
    const claims: Claim[] = [];
    for (const { claim_id } of claimIds) {
      const claim = getClaim(db, claim_id);
      if (claim !== null) claims.push(claim);
    }
    if (claims.length > 0) groups.push({ handle, claims });
  }
  return groups;
}

/** Metadata belongs to the exact selected contributions, not caller-supplied receipt fields. */
export function worldBasisMetadata(db: Database, basis: readonly WorldClaimBasis[] | null, historical = false): { authority: AuthorityTier; confidence: number; provenance: string[] } | null {
  return basisMetadata(db, basis, historical ? "historical" : "current", createBasisCaches());
}
function basisMetadata(
  db: Database,
  basis: readonly WorldClaimBasis[] | null,
  proof: BasisProof,
  caches: BasisCaches,
): { authority: AuthorityTier; confidence: number; provenance: string[] } | null {
  if (basis === null) return null;
  const verified = assertBasisWithCaches(db, basis, proof, caches);
  const provenance: string[] = [];
  const provenanceSet = new Set<string>();
  const confidences: number[] = [];
  let authority: AuthorityTier = "owner_correction";
  for (let i = 0; i < basis.length; i++) {
    const item = basis[i]!;
    if (item.supports.length !== 1) throw new Error("typed canon requires one complete selected support per assertion");
    const eligible = verified[i]!;
    const support = eligible.supports.find(s => s.row.support_key === item.supports[0]!.support_key);
    if (support === undefined) throw new Error("typed canon metadata support missing");
    if (AUTHORITY_TIERS[support.admission.authority] < AUTHORITY_TIERS[authority]) authority = support.admission.authority;
    confidences.push(support.admission.confidence);
    for (const event of support.events) {
      if (!provenanceSet.has(event.event_id)) {
        provenanceSet.add(event.event_id);
        provenance.push(event.event_id);
      }
    }
  }
  return { authority, confidence: Math.round(confidences.reduce((sum, value) => sum + value, 0) / confidences.length * 1e4) / 1e4, provenance };
}
function assertWorldReceiptMetadata(db: Database, receipt: RetainedWorldCanonReceipt, caches: BasisCaches): void {
  const before = basisMetadata(db, receipt.basis.before, "receipt_custody", caches);
  const after = basisMetadata(db, receipt.basis.after, "receipt_custody", caches);
  const metadata = after ?? before;
  if (metadata === null || receipt.authority !== metadata.authority || receipt.confidence !== metadata.confidence || receipt.producer !== "deterministic" || receipt.model_ref !== null)
    throw new Error("typed receipt metadata differs from admitted support");
  const provenance = [...new Set([...(before?.provenance ?? []), ...(after?.provenance ?? [])])].sort();
  if (canonicalJson([...receipt.provenance].sort()) !== canonicalJson(provenance))
    throw new Error("typed receipt provenance differs from admitted support");
}

/** Claim ownership controls undo, separately from membership in either rendered image. */
function assertWorldReceiptOwnership(db: Database, receipt: RetainedWorldCanonReceipt, caches: BasisCaches): void {
  const fail = (): never => { throw new Error("typed receipt ownership differs from its admitted operation"); };
  const seen = new Set<string>();
  let current = receipt;
  while (true) {
    if (seen.has(current.receipt_id) || seen.size >= 4096) fail();
    seen.add(current.receipt_id);
    if (current.kind === "write") {
      const before = new Set((current.basis.before ?? []).map(item => item.claim_id));
      const after = new Set((current.basis.after ?? []).map(item => item.claim_id));
      const owned = new Set(current.claim_ids);
      if (current.reverts !== null || owned.size !== current.claim_ids.length || current.claim_ids.some(id => !after.has(id) || before.has(id))) fail();
      for (const id of after) {
        const claim = lookupClaim(db, id, caches);
        if (claim === null) fail();
        // An unfinished admission and its committed owner must include every newly
        // acquired assertion. A later purge may transfer an older owner's survivors.
        if ((claim!.receipt_id === null || claim!.receipt_id === current.receipt_id) && !owned.has(id)) fail();
      }
      return;
    }
    if (current.kind !== "revert") return;
    if (current.reverts === null) fail();
    const target = getCanonReceipt(db, current.reverts!);
    const deletesTypedRedo = target !== null && isWorldCanonReceipt(target) && target.kind === "revert" &&
      target.page_action === "create" && target.before_hash === ABSENT_PAGE_HASH && target.basis.before === null;
    if (target === null || !isWorldCanonReceipt(target) || target.page_path !== current.page_path ||
      (target.archive_path === null && !(target.kind === "write" && target.page_action === "create") && !deletesTypedRedo) ||
      canonicalJson(current.claim_ids) !== canonicalJson(target.claim_ids) ||
      canonicalJson(current.superseded) !== canonicalJson(target.superseded) ||
      canonicalJson(current.basis.before) !== canonicalJson(target.basis.after) ||
      canonicalJson(current.basis.after) !== canonicalJson(target.basis.before) ||
      current.before_hash !== target.after_hash || current.after_hash !== (target.before_hash ?? ABSENT_PAGE_HASH)) fail();
    current = target as RetainedWorldCanonReceipt;
  }
}

/** Receipt integrity is distinct from permission to materialize either image. */
export function assertWorldReceiptBasis(db: Database, receipt: RetainedWorldCanonReceipt, options: { historical?: boolean; proof?: "receipt_custody" } = {}): void {
  if (!isWorldCanonReceipt(receipt)) throw new Error("typed receipt required");
  const caches = createBasisCaches();
  const imageProof: BasisProof = options.proof === "receipt_custody" ? "receipt_custody" : options.historical ? "historical" : "current";
  // Verify stronger proof first so receipt_custody metadata checks reuse verified claims in O(1).
  for (const image of [receipt.basis.before, receipt.basis.after]) {
    const verified = assertBasisWithCaches(db, image, imageProof, caches);
    for (let i = 0; i < (image?.length ?? 0); i++) {
      const item = image![i]!;
      const handle = lookupHandle(db, item.claim_id, verified[i]!.semantic, caches);
      if (handle === null || worldCanonPath(handle) !== receipt.page_path) throw new Error("typed receipt handle mismatch");
    }
  }
  assertWorldReceiptMetadata(db, receipt, caches);
  assertWorldReceiptOwnership(db, receipt, caches);
}

function assertWorldCanonPageImage(
  db: Database,
  receipt: RetainedWorldCanonReceipt,
  bytes: Uint8Array | null,
  image: "before" | "after",
  proof: "historical" | "receipt_custody",
  caches: BasisCaches,
): void {
  const basis = receipt.basis[image], expected = image === "before" ? receipt.before_hash : receipt.after_hash;
  if (bytes === null) {
    if (basis !== null || (image === "before" && receipt.kind !== "revert" ? null : ABSENT_PAGE_HASH) !== expected)
      throw new Error("typed canon image missing");
    return;
  }
  if (basis === null || hashBytes(bytes) !== expected) throw new Error("typed canon image differs from receipt");
  const verified = assertBasisWithCaches(db, basis, proof, caches);
  const bodies: string[] = [], sources: string[] = [], sourceSet = new Set<string>();
  let title = "Knowledge record", type: PageType = DEFAULT_PAGE_TYPE, minimumSensitivity = 0, quoted = false;
  for (let i = 0; i < basis.length; i++) {
    const item = basis[i]!;
    const eligible = verified[i]!;
    const handle = lookupHandle(db, item.claim_id, eligible.semantic, caches);
    if (handle === null || worldCanonPath(handle) !== receipt.page_path) throw new Error("typed receipt handle mismatch");
    const support = eligible.supports.find(s => s.row.support_key === item.supports[0]!.support_key)!;
    const claim = lookupClaim(db, item.claim_id, caches)!;
    minimumSensitivity = Math.max(minimumSensitivity, SENSITIVITY_ORDER[claim.sensitivity]);
    quoted ||= claim.taint === "quoted";
    const body = (item.rendering === "semantic/v1" ? semanticBody(eligible.semantic, support) : support.admission.rendering.body).trim();
    if (body.length) bodies.push(body);
    for (const event of support.events) {
      if (!sourceSet.has(event.event_id)) {
        sourceSet.add(event.event_id);
        sources.push(event.event_id);
      }
    }
    const semantic = eligible.semantic;
    type = pageTypeOf(semantic, type);
    title = titleOf(semantic, title);
  }
  const page = parseFrontmatter(Buffer.from(bytes).toString("utf8"));
  const body = `${bodies.join(bodies.some(b => b.includes("\n")) ? "\n\n" : " ")}\n`;
  if (page.body !== body || page.data["title"] !== title || page.data["type"] !== type || page.data["status"] !== "active" || canonicalJson(page.data["sources"]) !== canonicalJson(sources) || Object.keys(page.data).sort().join(",") !== "id,sensitivity,sources,status,taint,title,type")
    throw new Error("typed canon image is not the admitted rendering");
  if (!isSensitivity(page.data["sensitivity"]) || SENSITIVITY_ORDER[page.data["sensitivity"]] < minimumSensitivity || (quoted && page.data["taint"] !== "quoted"))
    throw new Error("typed canon image classification below admitted basis");
  if (image === "after" && (page.data["sensitivity"] !== receipt.sensitivity || page.data["taint"] !== receipt.taint))
    throw new Error("typed canon image classification differs from receipt");
}

/** Reconstruct the exact receipt-versioned text; rehashed backup prose is not evidence. */
export function assertWorldCanonPage(
  db: Database,
  receipt: RetainedWorldCanonReceipt,
  bytes: Uint8Array | null,
  image: "before" | "after",
  proof: "historical" | "receipt_custody" = "historical",
): void {
  const caches = createBasisCaches();
  // Verify target image first when proof is historical so metadata check reuses verified claims.
  if (proof === "historical" && bytes !== null && receipt.basis[image] !== null) {
    assertBasisWithCaches(db, receipt.basis[image], "historical", caches);
  }
  assertWorldReceiptMetadata(db, receipt, caches);
  assertWorldCanonPageImage(db, receipt, bytes, image, proof, caches);
  assertWorldReceiptOwnership(db, receipt, caches);
}

/** Single-pass admission proof for typed canon intents (basis + metadata + both images + ownership). */
export function assertWorldCanonAdmission(
  db: Database,
  receipt: RetainedWorldCanonReceipt,
  beforeBytes: Uint8Array | null,
  afterBytes: Uint8Array | null,
  options: { readonly revert: boolean; readonly verifyBefore: boolean; readonly verifyPages: boolean },
): void {
  const caches = createBasisCaches();
  // Verify stronger `after` proof first so every shared claim in `before`/metadata reuses it in O(1).
  assertBasisWithCaches(db, receipt.basis.after, options.revert ? "historical" : "current", caches);
  if (options.verifyBefore) assertBasisWithCaches(db, receipt.basis.before, "receipt_custody", caches);
  if (options.verifyPages) {
    assertWorldReceiptMetadata(db, receipt, caches);
    assertWorldCanonPageImage(db, receipt, beforeBytes, "before", "receipt_custody", caches);
    assertWorldCanonPageImage(db, receipt, afterBytes, "after", "historical", caches);
    assertWorldReceiptOwnership(db, receipt, caches);
  }
}
