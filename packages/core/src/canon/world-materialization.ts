import { pageIndexByPath } from "./store";
import { getCanonReceipt } from "./receipts";
import type { TargetDecision } from "./arbiter";
import { parseFrontmatter } from "../vault/frontmatter";
import { hashBytes, ABSENT_PAGE_HASH } from "../vault/write";
import { isWorldCanonReceipt, type RetainedWorldCanonReceipt } from "./world-receipt";
import type { Database } from "bun:sqlite";
import { denyClassesOf, OWNER } from "../agents";
import { SENSITIVITY_ORDER, isSensitivity } from "../agents/types";
import { getClaim } from "../claims/store";
import type { ClaimVisibility } from "../claims/visibility";
import { semanticKey } from "../claims/claim-v2-keys";
import { readClaimV2Semantic } from "../claims/claim-v2-commit";
import { isRegisteredPredicate } from "../claims/predicates";
import { rawSubjectNamespace, type ClaimV2Assertion, type RawSubjectRef } from "../contracts/claim-v2";
import { AUTHORITY_TIERS, type AuthorityTier, type Claim } from "../contracts/proposal";
import { activeWorldRegistry, getWorldVocabularySpec } from "../contracts/world-vocabulary";
import type { PageType } from "../vault/schema";
import type { WorldAdmission } from "../contracts/world-admission";
import { getOwnerSourcePolicySummary, type OwnerSourcePolicySummary } from "../ledger/source-grants";
import { tableExists } from "../ledger/schema";
import { canonicalJson, sha256Hex } from "../util/hash";
import { assertionEndpoints } from "../world/allocation";
import { eligibleWorldClaim, type Eligible, type EligibleSupport, type ReadBudget } from "../world/projection";
import { receiptContentKey, retainedWorldClaimForReceipt } from "../world/pipeline/eligible";
import { charge } from "../world/pipeline/frame";
import { authorizedSupportSql } from "../world/policy-sql";
import { hasAuthorityTerm, heldClaimSql, IDENTITY_PREDICATES } from "../world/corroboration";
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
// A scoped batch may carry proof of exact v1 source bytes across snapshots.
// Never keep an admission, grant, event, page decision or negative result.
const receiptContentProofs = new WeakMap<Database, Set<string>>();
const MAX_RECEIPT_CONTENT_PROOFS = 65_536;
const chargedContent = new WeakMap<ReadBudget, Set<string>>();

function currentBasisMatches(ctx: ServeContext, item: WorldClaimBasis, budget: ReadBudget): boolean {
  const input = receiptContentKey(ctx, item, budget);
  let proved = receiptContentProofs.get(ctx.db);
  let charged = chargedContent.get(budget);
  if (input && proved?.has(input.digest)) {
    if (!charged?.has(input.digest)) {
      charge(budget, input.admission);
      if (!charged) chargedContent.set(budget, charged = new Set());
      charged.add(input.digest);
    }
    return true;
  }
  const eligible = eligibleWorldClaim(ctx, item.claim_id, { kind: "all" }, budget,
    { supportKeys: item.supports.map(support => support.support_key) });
  if (!basisItemMatches(eligible, item)) return false;
  // Grounding can depend on additional live pins outside the selected support.
  // Its reads and byte charges stay entirely on the authoritative path.
  if (input && eligible.supports.length === 1 &&
      eligible.supports[0]!.admission.schema === "kizuki.world-admission/v1") {
    if (!proved) receiptContentProofs.set(ctx.db, proved = new Set());
    if (proved.size >= MAX_RECEIPT_CONTENT_PROOFS) proved.clear();
    proved.add(input.digest);
    if (!charged) chargedContent.set(budget, charged = new Set());
    charged.add(input.digest);
  }
  return true;
}

/** Exact selected historical support remains valid after supersession, but never after source loss. */
export function worldBasisAllowed(ctx: ServeContext, basis: readonly WorldClaimBasis[] | null, historical = false, sharedBudget?: ReadBudget): boolean {
  if (basis === null) return true;
  try {
    const budget: ReadBudget = sharedBudget ?? { bytes: 0, verifiedClaims: new WeakMap() };
    return basis.every(item => {
      if (!historical && ctx.worldReadBudget === budget) return currentBasisMatches(ctx, item, budget);
      const eligible = eligibleWorldClaim(ctx, item.claim_id, { kind: "all" }, budget, { ...(historical ? { historical: true as const } : {}), supportKeys: item.supports.map(support => support.support_key) });
      return basisItemMatches(eligible, item);
    });
  } catch { return false; }
}

const WALK_WORLD_BYTE_LIMIT = 2 * 1024 * 1024;
const WALK_ADMISSION_MAX_BYTES = 524_288;
const WALK_MAX_SUPPORTS = 32;
const WALK_FLAT_SCAN_CLAIM_THRESHOLD = 1_000;
let identityPredicateSet: Set<string> | undefined;
function getIdentityPredicateSet(): Set<string> {
  return (identityPredicateSet ??= new Set<string>(IDENTITY_PREDICATES));
}
const AUTHORITY_TERM_RE = /owner|agent|assistant|grant|permission|authoriz|authoris|access|polic|admin|credential|audit|revok/i;
const ASCII_ONLY_RE = /^[\x00-\x7f]*$/;
const RENDERING_BODY_PREFIX = '"rendering":{"body":"';
const RENDERING_BODY_SUFFIX = '","frontmatter":';
const WORLD_ADMISSION_HASH_PREFIX = "kizuki.world-canon-admission/v1\0";

const sharedWalkSha256 =
  typeof Bun !== "undefined" && typeof Bun.CryptoHasher === "function"
    ? new Bun.CryptoHasher("sha256")
    : null;

function fastSha256(input: string): string {
  if (sharedWalkSha256 !== null) {
    sharedWalkSha256.update(input);
    return sharedWalkSha256.digest("hex");
  }
  return sha256Hex(input);
}

function fastSha256Two(prefix: string, body: string): string {
  if (sharedWalkSha256 !== null) {
    sharedWalkSha256.update(prefix);
    sharedWalkSha256.update(body);
    return sharedWalkSha256.digest("hex");
  }
  return sha256Hex(prefix + body);
}

export interface WalkLiveEventFact {
  readonly sourceKey: string | null;
  readonly contentHash: string;
  readonly sensitivityHint: string | null;
  readonly origin: "external" | "self";
  readonly badField: boolean;
}

export interface WorldWalkBasesInput {
  readonly bases: readonly (readonly WorldClaimBasis[])[];
  readonly liveEvents: ReadonlyMap<string, WalkLiveEventFact>;
  readonly sourcePolicy?: OwnerSourcePolicySummary;
  readonly triggersIntact?: boolean;
  /** Pre-fetched support events keyed by support_key (optional; loaded if omitted). */
  readonly supportEventsByKey?: ReadonlyMap<string, SupportEventTuple | SupportEventTuple[]>;
}

export type SupportEventTuple = readonly [eventId: string, contentHash: string];

function isCanonicalUintString(s: string): boolean {
  const len = s.length;
  if (len === 0) return false;
  const c0 = s.charCodeAt(0);
  if (len === 1) return c0 >= 48 && c0 <= 57;
  if (c0 < 49 || c0 > 57) return false;
  for (let i = 1; i < len; i += 1) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

/**
 * Zero-regex fast path for canonical sorted anchor JSON arrays (1..N anchors).
 * Returns null if the JSON is non-canonical or unsorted so caller falls back to JSON.parse + sort.
 */
function encodeCanonicalAnchorsFast(anchorsJson: string): string | null {
  const len = anchorsJson.length;
  if (len < 30 || anchorsJson.charCodeAt(0) !== 91 || anchorsJson.charCodeAt(len - 1) !== 93) {
    return null;
  }
  // Fast single-anchor path (no loop, no order tracking).
  if (anchorsJson.charCodeAt(1) !== 123 || anchorsJson.indexOf('{"end_utf16":', 1) !== 1) {
    return null;
  }
  const c1First = anchorsJson.indexOf(',"event_id":"', 14);
  if (c1First <= 14) return null;
  const endStrFirst = anchorsJson.slice(14, c1First);
  if (!isCanonicalUintString(endStrFirst)) return null;
  const idStartFirst = c1First + 13;
  const c2First = anchorsJson.indexOf('","start_utf16":', idStartFirst);
  if (c2First <= idStartFirst) return null;
  const evIdFirst = anchorsJson.slice(idStartFirst, c2First);
  if (evIdFirst.includes('"') || evIdFirst.includes("\\")) return null;
  const stStartFirst = c2First + 16;
  const c3First = anchorsJson.indexOf("}", stStartFirst);
  if (c3First <= stStartFirst) return null;
  const startStrFirst = anchorsJson.slice(stStartFirst, c3First);
  if (!isCanonicalUintString(startStrFirst)) return null;
  let pos = c3First + 1;
  if (pos === len - 1) {
    return `1:1${evIdFirst.length}:${evIdFirst}${startStrFirst.length}:${startStrFirst}${endStrFirst.length}:${endStrFirst}`;
  }
  if (anchorsJson.charCodeAt(pos) !== 44) return null;
  pos += 1;
  let count = 1;
  let body = `${evIdFirst.length}:${evIdFirst}${startStrFirst.length}:${startStrFirst}${endStrFirst.length}:${endStrFirst}`;
  let prevId = evIdFirst;
  let prevStart = +startStrFirst;
  let prevEnd = +endStrFirst;
  while (pos < len - 1) {
    if (
      anchorsJson.charCodeAt(pos) !== 123 ||
      anchorsJson.indexOf('{"end_utf16":', pos) !== pos
    ) {
      return null;
    }
    pos += 13;
    const c1 = anchorsJson.indexOf(',"event_id":"', pos);
    if (c1 <= pos) return null;
    const endStr = anchorsJson.slice(pos, c1);
    if (!isCanonicalUintString(endStr)) return null;
    pos = c1 + 13;
    const c2 = anchorsJson.indexOf('","start_utf16":', pos);
    if (c2 <= pos) return null;
    const evId = anchorsJson.slice(pos, c2);
    if (evId.includes('"') || evId.includes("\\")) return null;
    pos = c2 + 16;
    const c3 = anchorsJson.indexOf("}", pos);
    if (c3 <= pos) return null;
    const startStr = anchorsJson.slice(pos, c3);
    if (!isCanonicalUintString(startStr)) return null;
    pos = c3 + 1;
    const startNum = +startStr;
    const endNum = +endStr;
    if (
      evId < prevId ||
      (evId === prevId && (startNum < prevStart || (startNum === prevStart && endNum < prevEnd)))
    ) {
      return null;
    }
    prevId = evId;
    prevStart = startNum;
    prevEnd = endNum;
    body += `${evId.length}:${evId}${startStr.length}:${startStr}${endStr.length}:${endStr}`;
    count += 1;
    if (pos < len - 1) {
      if (anchorsJson.charCodeAt(pos) !== 44) return null;
      pos += 1;
    }
  }
  const countStr = String(count);
  return `${countStr.length}:${countStr}${body}`;
}

function fastSupportKeyMatches(
  expectedSupportKey: string,
  semanticKeyVal: string,
  sourceKey: string,
  sourceKeyByteLen: number,
  grantRevision: number,
  se: SupportEventTuple | SupportEventTuple[],
  anchorsJson: string,
): boolean {
  const isSingleEvent = typeof se[0] === "string";
  const gr = String(grantRevision);
  const srcLen = sourceKeyByteLen;
  const fastAnchors = encodeCanonicalAnchorsFast(anchorsJson);
  if (fastAnchors !== null) {
    if (isSingleEvent) {
      const evId = (se as SupportEventTuple)[0];
      const evHash = (se as SupportEventTuple)[1];
      const enc = `23:kizuki.claim/v2#support${semanticKeyVal.length}:${semanticKeyVal}${srcLen}:${sourceKey}${gr.length}:${gr}1:1${evId.length}:${evId}${evHash.length}:${evHash}${fastAnchors}`;
      return fastSha256(enc) === expectedSupportKey;
    }
    const evs = se as SupportEventTuple[];
    const sortedEvs =
      evs.length <= 1
        ? evs
        : [...evs].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const evCountStr = String(sortedEvs.length);
    let enc = `23:kizuki.claim/v2#support${semanticKeyVal.length}:${semanticKeyVal}${srcLen}:${sourceKey}${gr.length}:${gr}${evCountStr.length}:${evCountStr}`;
    for (let i = 0; i < sortedEvs.length; i += 1) {
      const ev = sortedEvs[i]!;
      enc += `${ev[0].length}:${ev[0]}${ev[1].length}:${ev[1]}`;
    }
    enc += fastAnchors;
    return fastSha256(enc) === expectedSupportKey;
  }
  let anchors: unknown;
  try {
    anchors = JSON.parse(anchorsJson);
  } catch {
    return false;
  }
  if (!Array.isArray(anchors) || anchors.length === 0) return false;
  const evs: SupportEventTuple[] = isSingleEvent ? [se as SupportEventTuple] : (se as SupportEventTuple[]);
  const sortedEvs =
    evs.length <= 1
      ? evs
      : [...evs].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const sortedAnchors: { event_id: string; start_utf16: number; end_utf16: number }[] = [];
  for (let i = 0; i < anchors.length; i += 1) {
    const a = anchors[i] as { event_id?: unknown; start_utf16?: unknown; end_utf16?: unknown } | null;
    if (
      a === null ||
      typeof a !== "object" ||
      typeof a.event_id !== "string" ||
      typeof a.start_utf16 !== "number" ||
      typeof a.end_utf16 !== "number"
    ) {
      return false;
    }
    sortedAnchors.push({ event_id: a.event_id, start_utf16: a.start_utf16, end_utf16: a.end_utf16 });
  }
  if (sortedAnchors.length > 1) {
    sortedAnchors.sort(
      (a, b) =>
        (a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0) ||
        a.start_utf16 - b.start_utf16 ||
        a.end_utf16 - b.end_utf16,
    );
  }
  const evCountStr = String(sortedEvs.length);
  const ancCountStr = String(sortedAnchors.length);
  let enc = `23:kizuki.claim/v2#support${semanticKeyVal.length}:${semanticKeyVal}${srcLen}:${sourceKey}${gr.length}:${gr}${evCountStr.length}:${evCountStr}`;
  for (let i = 0; i < sortedEvs.length; i += 1) {
    const ev = sortedEvs[i]!;
    enc += `${ev[0].length}:${ev[0]}${ev[1].length}:${ev[1]}`;
  }
  enc += `${ancCountStr.length}:${ancCountStr}`;
  for (let i = 0; i < sortedAnchors.length; i += 1) {
    const a = sortedAnchors[i]!;
    const st = String(a.start_utf16);
    const en = String(a.end_utf16);
    enc += `${a.event_id.length}:${a.event_id}${st.length}:${st}${en.length}:${en}`;
  }
  return fastSha256(enc) === expectedSupportKey;
}

function fastBodyHasAuthorityTerm(admissionStr: string): boolean {
  const start = admissionStr.indexOf(RENDERING_BODY_PREFIX);
  if (start >= 0) {
    const bodyStart = start + RENDERING_BODY_PREFIX.length;
    const end = admissionStr.indexOf(RENDERING_BODY_SUFFIX, bodyStart);
    if (end >= bodyStart) {
      const slice = admissionStr.slice(bodyStart, end);
      // Unescaped body string: direct regex check without JSON.parse.
      if (!slice.includes("\\")) return AUTHORITY_TERM_RE.test(slice);
    }
  }
  if (!AUTHORITY_TERM_RE.test(admissionStr)) return false;
  try {
    const body = (JSON.parse(admissionStr) as { rendering?: { body?: unknown } })?.rendering?.body;
    return typeof body === "string" && hasAuthorityTerm(body);
  } catch {
    return true;
  }
}

/**
 * Batched owner-only equivalent of calling `worldBasisAllowed(ctx, basis, false)`
 * across every v2 world page in a walk. Keeps per-page ReadBudget byte caps,
 * verifies admission hashes, support keys, live event identity, source policy,
 * semantic allocations, and delegates any non-canonical, native, v2-grounded,
 * person.interest, authority-hold, or suspect row to exact `worldBasisAllowed`.
 */
export function worldBasesAllowedForWalk(
  ctx: ServeContext,
  input: WorldWalkBasesInput,
): boolean[] {
  const { bases, liveEvents } = input;
  if (bases.length === 0) return [];
  const fallbackAll = (): boolean[] =>
    bases.map((basis) => worldBasisAllowed(ctx, basis, false));

  // Strict owner-only unconstrained guard: scoped readers never enter.
  if (
    ctx.principal.kind !== "owner" ||
    ctx.selection !== undefined ||
    ctx.principal.grant.ceiling !== "private" ||
    ctx.principal.grant.types !== null ||
    ctx.principal.grant.subjects !== null ||
    ctx.principal.grant.since !== null ||
    ctx.principal.grant.until !== null ||
    denyClassesOf(ctx.principal.grant).length > 0 ||
    input.triggersIntact === false
  ) {
    return fallbackAll();
  }

  const db = ctx.db;
  if (
    !tableExists(db, "claims") ||
    !tableExists(db, "claim_v2_semantics") ||
    !tableExists(db, "claim_v2_support") ||
    !tableExists(db, "claim_v2_support_events") ||
    !tableExists(db, "semantic_allocations") ||
    !tableExists(db, "semantic_bindings")
  ) {
    return fallbackAll();
  }

  const purpose = ctx.sourcePurpose ?? "recall";
  const sourcePolicy = input.sourcePolicy ?? getOwnerSourcePolicySummary(db, purpose);
  if (sourcePolicy.tooManyGrants) return fallbackAll();

  type ClaimSemRow = readonly [
    claimId: string,
    status: string,
    isWorldTyped: number,
    semanticKey: string | null,
    discriminator: string | null,
    predicate: string | null,
    objectKind: string | null,
    subjectKind: string | null,
    subjectId: string | null,
    payloadOk: number,
  ];
  type SupTuple = readonly [
    claimId: string,
    supportKey: string,
    supportOrigin: string,
    sourceKey: string,
    grantRevision: number,
    admission: string,
    anchors: string,
  ];
  type BindingTuple = readonly [
    handleId: string,
    rawKind: string,
    rawNamespace: string,
    rawId: string,
  ];
  interface ClaimWalkSlot {
    live: boolean;
    semKey: string | null;
    discriminator: string | null;
    predicate: string | null;
    objectKind: string | null;
    subjectKind: string | null;
    subjectId: string | null;
    payloadOk: number;
    supCount: number;
    hasNative: boolean;
    firstSrc: string | null;
    hasTwoRoots: boolean;
    hasBodyAuthority: boolean;
    hasAnyAuthorityTerm: boolean;
  }
  interface SupportWalkSlot {
    sup: SupTuple | undefined;
    se: SupportEventTuple | SupportEventTuple[] | undefined;
    allocs: string | string[] | undefined;
  }

  // Pre-allocate exactly two lookup tables (claims + supports) once from `bases`,
  // avoiding repeated hash-table growth across SQL table scans.
  const claimSlots = new Map<string, ClaimWalkSlot>();
  const supportSlots = new Map<string, SupportWalkSlot>();
  for (let i = 0; i < bases.length; i += 1) {
    const basis = bases[i]!;
    for (let j = 0; j < basis.length; j += 1) {
      const item = basis[j]!;
      if (!claimSlots.has(item.claim_id)) {
        claimSlots.set(item.claim_id, {
          live: false,
          semKey: null,
          discriminator: null,
          predicate: null,
          objectKind: null,
          subjectKind: null,
          subjectId: null,
          payloadOk: 0,
          supCount: 0,
          hasNative: false,
          firstSrc: null,
          hasTwoRoots: false,
          hasBodyAuthority: false,
          hasAnyAuthorityTerm: false,
        });
      }
      for (let k = 0; k < item.supports.length; k += 1) {
        const sk = item.supports[k]!.support_key;
        if (!supportSlots.has(sk)) {
          supportSlots.set(sk, { sup: undefined, se: undefined, allocs: undefined });
        }
      }
    }
  }
  if (claimSlots.size === 0) return bases.map(() => true);

  const bindingByHandle = new Map<string, BindingTuple>();
  const recordSupportOnClaim = (slot: ClaimWalkSlot, row: SupTuple): void => {
    slot.supCount += 1;
    if (row[2] === "native_owner") slot.hasNative = true;
    const skey = row[3];
    if (slot.firstSrc === null) slot.firstSrc = skey;
    else if (slot.firstSrc !== skey) slot.hasTwoRoots = true;
    if (!slot.hasBodyAuthority && fastBodyHasAuthorityTerm(row[5])) {
      slot.hasBodyAuthority = true;
      slot.hasAnyAuthorityTerm = true;
    } else if (
      !slot.hasAnyAuthorityTerm &&
      slot.objectKind === "literal" &&
      slot.predicate !== null &&
      slot.predicate.startsWith("decision.") &&
      AUTHORITY_TERM_RE.test(row[5])
    ) {
      slot.hasAnyAuthorityTerm = true;
    }
  };

  const preloadedSupportEvents = input.supportEventsByKey;
  const useFlatScan = claimSlots.size > WALK_FLAT_SCAN_CLAIM_THRESHOLD;
  if (useFlatScan) {
    const sortedClaimIds = [...claimSlots.keys()].sort();
    const claimSemRows = db
      .query(
        `SELECT c.claim_id, c.status, c.is_world_typed,
                m.semantic_key, m.discriminator, m.predicate, m.object_kind, m.subject_kind, m.subject_id,
                CASE WHEN m.payload IS NOT NULL AND length(m.payload) >= 50 AND substr(m.payload, 1, 1) = '{' THEN 1 ELSE 0 END
           FROM json_each(?) j
           CROSS JOIN claims c ON c.claim_id = j.value
           LEFT JOIN claim_v2_semantics m ON m.claim_id = c.claim_id`,
      )
      .values(JSON.stringify(sortedClaimIds)) as unknown as ClaimSemRow[];
    for (let i = 0; i < claimSemRows.length; i += 1) {
      const row = claimSemRows[i]!;
      const slot = claimSlots.get(row[0]);
      if (slot === undefined) continue;
      if (row[1] === "live" && row[2] === 1) slot.live = true;
      if (row[3] !== null && row[4] !== null) {
        slot.semKey = row[3];
        slot.discriminator = row[4];
        slot.predicate = row[5];
        slot.objectKind = row[6];
        slot.subjectKind = row[7];
        slot.subjectId = row[8];
        slot.payloadOk = row[9];
      }
    }
    const supRows = db
      .query(
        "SELECT claim_id, support_key, support_origin, source_key, grant_revision, admission, anchors FROM claim_v2_support",
      )
      .values() as unknown as SupTuple[];
    for (let i = 0; i < supRows.length; i += 1) {
      const row = supRows[i]!;
      const cSlot = claimSlots.get(row[0]);
      if (cSlot !== undefined) recordSupportOnClaim(cSlot, row);
      const sSlot = supportSlots.get(row[1]);
      if (sSlot !== undefined) sSlot.sup = row;
    }
    if (preloadedSupportEvents === undefined) {
      const seRows = db
        .query("SELECT support_key, event_id, event_content_hash FROM claim_v2_support_events")
        .values() as [string, string, string][];
      for (let i = 0; i < seRows.length; i += 1) {
        const r = seRows[i]!;
        const sSlot = supportSlots.get(r[0]);
        if (sSlot === undefined) continue;
        const pair: SupportEventTuple = [r[1], r[2]];
        if (sSlot.se === undefined) sSlot.se = pair;
        else if (typeof sSlot.se[0] === "string") sSlot.se = [sSlot.se as SupportEventTuple, pair];
        else (sSlot.se as SupportEventTuple[]).push(pair);
      }
    }
    const bindRows = db
      .query("SELECT handle_id, raw_kind, raw_namespace, raw_id FROM semantic_bindings")
      .values() as unknown as BindingTuple[];
    for (let i = 0; i < bindRows.length; i += 1) {
      bindingByHandle.set(bindRows[i]![0], bindRows[i]!);
    }
    const allocRows = db
      .query("SELECT support_key, handle_id FROM semantic_allocations")
      .values() as [string, string][];
    for (let i = 0; i < allocRows.length; i += 1) {
      const r = allocRows[i]!;
      const sSlot = supportSlots.get(r[0]);
      if (sSlot === undefined) continue;
      if (sSlot.allocs === undefined) sSlot.allocs = r[1];
      else if (typeof sSlot.allocs === "string") sSlot.allocs = [sSlot.allocs, r[1]];
      else sSlot.allocs.push(r[1]);
    }
  } else {
    type SmallSemTuple = readonly [
      claimId: string,
      semanticKey: string,
      discriminator: string,
      predicate: string | null,
      objectKind: string | null,
      subjectKind: string | null,
      subjectId: string | null,
      payloadOk: number,
    ];
    const claimIdList = [...claimSlots.keys()];
    const claimStmt = db.query(
      "SELECT claim_id FROM claims WHERE claim_id IN (SELECT value FROM json_each(?)) AND status = 'live' AND is_world_typed = 1",
    );
    const semStmt = db.query(
      `SELECT claim_id, semantic_key, discriminator, predicate, object_kind, subject_kind, subject_id,
              CASE WHEN length(payload) >= 50 AND substr(payload, 1, 1) = '{' THEN 1 ELSE 0 END
         FROM claim_v2_semantics
        WHERE claim_id IN (SELECT value FROM json_each(?))`,
    );
    const supStmt = db.query(
      `SELECT claim_id, support_key, support_origin, source_key, grant_revision, admission, anchors
         FROM claim_v2_support
        WHERE claim_id IN (SELECT value FROM json_each(?))`,
    );
    for (let offset = 0; offset < claimIdList.length; offset += 500) {
      const json = JSON.stringify(claimIdList.slice(offset, offset + 500));
      const cRows = claimStmt.values(json) as [string][];
      for (let i = 0; i < cRows.length; i += 1) {
        const slot = claimSlots.get(cRows[i]![0]);
        if (slot !== undefined) slot.live = true;
      }
      const sRows = semStmt.values(json) as unknown as SmallSemTuple[];
      for (let i = 0; i < sRows.length; i += 1) {
        const sr = sRows[i]!;
        const slot = claimSlots.get(sr[0]);
        if (slot !== undefined) {
          slot.semKey = sr[1];
          slot.discriminator = sr[2];
          slot.predicate = sr[3];
          slot.objectKind = sr[4];
          slot.subjectKind = sr[5];
          slot.subjectId = sr[6];
          slot.payloadOk = sr[7];
        }
      }
      const spRows = supStmt.values(json) as unknown as SupTuple[];
      for (let i = 0; i < spRows.length; i += 1) {
        const row = spRows[i]!;
        const cSlot = claimSlots.get(row[0]);
        if (cSlot !== undefined) recordSupportOnClaim(cSlot, row);
        const sSlot = supportSlots.get(row[1]);
        if (sSlot !== undefined) sSlot.sup = row;
      }
    }
    const supportKeyList = [...supportSlots.keys()];
    if (preloadedSupportEvents === undefined) {
      const seStmt = db.query(
        "SELECT support_key, event_id, event_content_hash FROM claim_v2_support_events WHERE support_key IN (SELECT value FROM json_each(?))",
      );
      for (let offset = 0; offset < supportKeyList.length; offset += 500) {
        const rows = seStmt.values(JSON.stringify(supportKeyList.slice(offset, offset + 500))) as [string, string, string][];
        for (let i = 0; i < rows.length; i += 1) {
          const r = rows[i]!;
          const sSlot = supportSlots.get(r[0]);
          if (sSlot === undefined) continue;
          const pair: SupportEventTuple = [r[1], r[2]];
          if (sSlot.se === undefined) sSlot.se = pair;
          else if (typeof sSlot.se[0] === "string") sSlot.se = [sSlot.se as SupportEventTuple, pair];
          else (sSlot.se as SupportEventTuple[]).push(pair);
        }
      }
    }
    const allocStmt = db.query(
      `SELECT a.support_key, b.handle_id, b.raw_kind, b.raw_namespace, b.raw_id
         FROM semantic_allocations a
         JOIN semantic_bindings b ON b.handle_id = a.handle_id
        WHERE a.support_key IN (SELECT value FROM json_each(?))`,
    );
    for (let offset = 0; offset < supportKeyList.length; offset += 500) {
      const rows = allocStmt.values(JSON.stringify(supportKeyList.slice(offset, offset + 500))) as [string, string, string, string, string][];
      for (let i = 0; i < rows.length; i += 1) {
        const r = rows[i]!;
        bindingByHandle.set(r[1], [r[1], r[2], r[3], r[4]]);
        const sSlot = supportSlots.get(r[0]);
        if (sSlot === undefined) continue;
        if (sSlot.allocs === undefined) sSlot.allocs = r[1];
        else if (typeof sSlot.allocs === "string") sSlot.allocs = [sSlot.allocs, r[1]];
        else sSlot.allocs.push(r[1]);
      }
    }
  }

  const predValidCache = new Map<string, boolean>();
  const isPredicateValid = (predicate: string, objectKind: string | null): boolean => {
    const key = `${predicate}\0${objectKind ?? ""}`;
    const cached = predValidCache.get(key);
    if (cached !== undefined) return cached;
    const valid =
      getWorldVocabularySpec(predicate) !== undefined ||
      (isRegisteredPredicate(predicate) && objectKind === "literal");
    predValidCache.set(key, valid);
    return valid;
  };

  const hasAllocation = (
    allocs: string | string[],
    rawKind: string,
    rawNamespace: string,
    rawId: string,
  ): boolean => {
    if (typeof allocs === "string") {
      const b = bindingByHandle.get(allocs);
      return b !== undefined && b[1] === rawKind && b[2] === rawNamespace && b[3] === rawId;
    }
    for (let i = 0; i < allocs.length; i += 1) {
      const b = bindingByHandle.get(allocs[i]!);
      if (b !== undefined && b[1] === rawKind && b[2] === rawNamespace && b[3] === rawId) return true;
    }
    return false;
  };

  const sourceKeyByteLenCache = new Map<string, number>();
  const sourceKeyByteLen = (skey: string): number => {
    const cached = sourceKeyByteLenCache.get(skey);
    if (cached !== undefined) return cached;
    const len = ASCII_ONLY_RE.test(skey) ? skey.length : Buffer.byteLength(skey, "utf8");
    sourceKeyByteLenCache.set(skey, len);
    return len;
  };

  const results = new Array<boolean>(bases.length);
  const fallbackIndices: number[] = [];

  for (let idx = 0; idx < bases.length; idx += 1) {
    const basis = bases[idx]!;
    let pageBytes = 0;
    let status: "ok" | "deny" | "fallback" = "ok";

    for (let j = 0; j < basis.length && status === "ok"; j += 1) {
      const item = basis[j]!;
      if (item.supports.length === 0 || item.supports.length > WALK_MAX_SUPPORTS) {
        status = "deny";
        break;
      }
      const cSlot = claimSlots.get(item.claim_id);
      if (cSlot === undefined || !cSlot.live) {
        status = "deny";
        break;
      }
      if (
        cSlot.semKey === null ||
        cSlot.discriminator !== "assertion" ||
        cSlot.semKey !== item.semantic_key ||
        cSlot.predicate === null ||
        cSlot.subjectKind === null ||
        cSlot.subjectId === null
      ) {
        status = "deny";
        break;
      }
      if (cSlot.payloadOk !== 1) {
        status = "fallback";
        break;
      }
      const predicate = cSlot.predicate;
      const objectKind = cSlot.objectKind;
      const subjectKind = cSlot.subjectKind;
      const subjectId = cSlot.subjectId;
      if (!isPredicateValid(predicate, objectKind)) {
        status = "deny";
        break;
      }
      if (predicate === "person.interest") {
        status = "fallback";
        break;
      }

      for (let k = 0; k < item.supports.length && status === "ok"; k += 1) {
        const expected = item.supports[k]!;
        const sSlot = supportSlots.get(expected.support_key);
        const sup = sSlot?.sup;
        if (sup === undefined || sup[0] !== item.claim_id) {
          status = "deny";
          break;
        }
        if (sup[2] !== "source") {
          status = "fallback";
          break;
        }
        const admissionStr = sup[5];
        const admBytesUpper = admissionStr.length * 3;
        const admBytes =
          admBytesUpper <= WALK_ADMISSION_MAX_BYTES && pageBytes + admBytesUpper <= WALK_WORLD_BYTE_LIMIT
            ? admBytesUpper
            : Buffer.byteLength(admissionStr, "utf8");
        if (admBytes > WALK_ADMISSION_MAX_BYTES) {
          status = "deny";
          break;
        }
        pageBytes += admBytes;
        if (pageBytes > WALK_WORLD_BYTE_LIMIT) {
          // Recompute exact UTF-8 byte count for the page before rejecting.
          let exactBytes = 0;
          for (let bj = 0; bj <= j; bj += 1) {
            const bItem = basis[bj]!;
            const limitK = bj === j ? k + 1 : bItem.supports.length;
            for (let bk = 0; bk < limitK; bk += 1) {
              const sRow = supportSlots.get(bItem.supports[bk]!.support_key)?.sup;
              if (sRow !== undefined) exactBytes += Buffer.byteLength(sRow[5], "utf8");
            }
          }
          pageBytes = exactBytes;
          if (pageBytes > WALK_WORLD_BYTE_LIMIT) {
            status = "deny";
            break;
          }
        }
        if (!admissionStr.includes('"schema":"kizuki.world-admission/v1"')) {
          status = "fallback";
          break;
        }
        if (fastSha256Two(WORLD_ADMISSION_HASH_PREFIX, admissionStr) !== expected.admission_hash) {
          status = "fallback";
          break;
        }

        const se = preloadedSupportEvents !== undefined
          ? preloadedSupportEvents.get(expected.support_key)
          : sSlot!.se;
        if (se === undefined) {
          status = "deny";
          break;
        }
        const isSingleEv = typeof se[0] === "string";
        const evCount = isSingleEv ? 1 : (se as SupportEventTuple[]).length;
        if (evCount === 0 || evCount > 64) {
          status = "deny";
          break;
        }

        if (
          !fastSupportKeyMatches(
            expected.support_key,
            item.semantic_key,
            sup[3],
            sourceKeyByteLen(sup[3]),
            sup[4],
            se,
            sup[6],
          )
        ) {
          status = "fallback";
          break;
        }

        const evList: SupportEventTuple[] = isSingleEv ? [se as SupportEventTuple] : (se as SupportEventTuple[]);
        const supportSourceKey = sup[3];
        if (sourcePolicy.policyEpoch > 0) {
          if (sourcePolicy.corruptGrantKeys.has(supportSourceKey)) {
            status = "fallback";
            break;
          }
          if (
            !sourcePolicy.fullAllowGrants.has(supportSourceKey) &&
            !sourcePolicy.restrictedFieldGrants.has(supportSourceKey)
          ) {
            status = "deny";
            break;
          }
        }
        const isRestrictedGrant =
          sourcePolicy.policyEpoch > 0 && sourcePolicy.restrictedFieldGrants.has(supportSourceKey);

        for (let eIdx = 0; eIdx < evList.length; eIdx += 1) {
          const [evId, evContentHash] = evList[eIdx]!;
          const ev = liveEvents.get(evId);
          if (ev === undefined) {
            status = "deny";
            break;
          }
          if (ev.origin !== "external") {
            status = "fallback";
            break;
          }
          if (ev.contentHash !== evContentHash || ev.sourceKey !== supportSourceKey) {
            status = "deny";
            break;
          }
          if (
            ev.sensitivityHint !== "public" &&
            ev.sensitivityHint !== "personal" &&
            ev.sensitivityHint !== "private"
          ) {
            status = "deny";
            break;
          }
          if (isRestrictedGrant && ev.badField) {
            status = "fallback";
            break;
          }
        }
        if (status !== "ok") break;

        const allocs = sSlot!.allocs;
        if (allocs === undefined) {
          status = "deny";
          break;
        }
        // Fast canonical endpoint verification without full JSON.parse: handles
        // occurrence or supplied subject, non-subject object, empty context,
        // null addressee/speaker, and either null holder or occurrence holder.
        let endpointsHandled = false;
        if (objectKind !== "subject" && (subjectKind === "occurrence" || subjectKind === "supplied")) {
          const semIdx = admissionStr.indexOf('"semantic":{"anchors":[');
          const ctxIdx =
            semIdx >= 0
              ? admissionStr.indexOf(',"context":[],"discriminator":"assertion","object":', semIdx)
              : -1;
          const perspIdx =
            ctxIdx >= 0 ? admissionStr.lastIndexOf(',"perspective":{"addressee":null,"anchors":[') : -1;
          const polIdx = perspIdx > ctxIdx ? admissionStr.indexOf('},"polarity":"', perspIdx) : -1;
          if (polIdx > perspIdx && admissionStr.indexOf('"speaker":null', polIdx - 14) === polIdx - 14) {
            let subjectNamespace: string | null = null;
            if (subjectKind === "occurrence") {
              if (admissionStr.indexOf(`"subject":{"id":"${subjectId}","kind":"occurrence"}`, polIdx) > polIdx) {
                subjectNamespace = "";
              }
            } else {
              const subPrefix = `"subject":{"id":"${subjectId}","kind":"supplied","namespace":{`;
              const subIdx = admissionStr.indexOf(subPrefix, polIdx);
              if (subIdx > polIdx) {
                const nsStart = subIdx + subPrefix.length - 1;
                const tbIdx = admissionStr.indexOf('},"temporal_basis":', nsStart);
                if (tbIdx > nsStart) {
                  const nsSlice = admissionStr.slice(nsStart, tbIdx);
                  if (!nsSlice.includes("\\") && nsSlice.indexOf("}") === nsSlice.length - 1) {
                    subjectNamespace = nsSlice;
                  }
                }
              }
            }
            if (subjectNamespace !== null) {
              const holdNullIdx = admissionStr.indexOf('"holder":null,"interpretation":', perspIdx);
              if (holdNullIdx > perspIdx && holdNullIdx < polIdx) {
                if (hasAllocation(allocs, subjectKind, subjectNamespace, subjectId)) {
                  endpointsHandled = true;
                } else if (subjectKind === "occurrence") {
                  endpointsHandled = true;
                  status = "deny";
                  break;
                }
              } else {
                const holdObjIdx = admissionStr.indexOf('"holder":{"id":"', perspIdx);
                if (holdObjIdx > perspIdx && holdObjIdx < polIdx) {
                  const idStart = holdObjIdx + 16;
                  const idEnd = admissionStr.indexOf('","kind":"occurrence"},"interpretation":', idStart);
                  if (idEnd > idStart && idEnd < polIdx) {
                    const holderId = admissionStr.slice(idStart, idEnd);
                    if (!holderId.includes('"') && !holderId.includes("\\")) {
                      const subOk = hasAllocation(allocs, subjectKind, subjectNamespace, subjectId);
                      const holdOk =
                        (subjectKind === "occurrence" && holderId === subjectId) ||
                        hasAllocation(allocs, "occurrence", "", holderId);
                      if (subOk && holdOk) {
                        endpointsHandled = true;
                      } else if (subjectKind === "occurrence") {
                        endpointsHandled = true;
                        status = "deny";
                        break;
                      }
                    }
                  }
                }
              }
            }
          }
        }
        if (!endpointsHandled) {
          let parsedAdm: { semantic?: ClaimV2Assertion } | null = null;
          try {
            parsedAdm = JSON.parse(admissionStr) as { semantic?: ClaimV2Assertion };
          } catch {
            status = "fallback";
            break;
          }
          if (parsedAdm?.semantic === undefined) {
            status = "fallback";
            break;
          }
          const endpoints = assertionEndpoints(parsedAdm.semantic);
          for (let ep = 0; ep < endpoints.length; ep += 1) {
            const ref = endpoints[ep]!;
            if (!hasAllocation(allocs, ref.kind, rawSubjectNamespace(ref), ref.id)) {
              status = "deny";
              break;
            }
          }
        }
      }
      if (status !== "ok") break;

      // Corroboration hold check: only identity predicates, decision.* literals
      // whose value contains an authority term, or supports whose rendering.body
      // contains an authority term can be held until corroborated.
      if (!cSlot.hasNative) {
        const mayHold =
          getIdentityPredicateSet().has(predicate) ||
          cSlot.hasBodyAuthority ||
          (predicate.startsWith("decision.") && objectKind === "literal" && cSlot.hasAnyAuthorityTerm);
        if (mayHold && (!cSlot.hasTwoRoots || cSlot.supCount > 1)) {
          status = "fallback";
          break;
        }
      }
    }

    if (status === "ok") {
      results[idx] = true;
    } else if (status === "deny") {
      results[idx] = false;
    } else {
      fallbackIndices.push(idx);
    }
  }

  if (fallbackIndices.length > 0) {
    // Share transaction read-reuse across fallback pages while keeping bytes reset per page.
    const sharedVerified = new WeakMap<Database, Map<string, Eligible | null>>();
    for (let i = 0; i < fallbackIndices.length; i += 1) {
      const idx = fallbackIndices[i]!;
      const pageBudget: ReadBudget = { bytes: 0, verifiedClaims: sharedVerified };
      results[idx] = worldBasisAllowed(ctx, bases[idx]!, false, pageBudget);
    }
  }
  return results;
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
