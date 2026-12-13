import { groundingDigest, validateWorldAdmissionProofs, witnessEventIds, type GroundingReadCache } from "../../claims/world-grounding";
import { mintOccurrenceId } from "../../claims/occurrences";
import { authorize, OWNER } from "../../agents";
import { auditRowChanges } from "../../agents/audit";
import type { WorldClaimBasis } from "../../canon/world-receipt";
import type { Database, Statement } from "bun:sqlite";
import { compareRfc3339 } from "../../agents/time";
import { semanticKey, supportKey } from "../../claims/claim-v2-keys";
import { fromClaimV2SemanticRow } from "../../claims/claim-v2-rows";
import { ClaimError } from "../../claims/errors";
import { isRegisteredPredicate } from "../../claims/predicates";
import { rawSubjectNamespace, type ClaimMeaning, type ClaimV2Assertion, type ClaimV2Semantic, type QualifiedSuppliedRef, type RawSubjectRef } from "../../contracts/claim-v2";
import type { ClaimKind } from "../../contracts/proposal";
import { isUtf16TextBoundary } from "../../contracts/producer-v2";
import {
  completeWorldAnchors,
  parseWorldAdmission,
  type WorldAdmission,
} from "../../contracts/world-admission";
import { activeWorldRegistry, getWorldVocabularySpec, WORLD_REGISTRY } from "../../contracts/world-vocabulary";
import { qualifiedPersonInterest } from "../../contracts/world-vocab/person";
import { verifyEvidenceRow, type EvidenceEvent, type EventRow } from "../../ledger/event-record";
import { tableExists } from "../../ledger/schema";
import { inspectSourceGrant, type SourceGrant, type SourceGrantLookup } from "../../ledger/source-grants";
import { authorizeEventsBatch, eventDecision, readServableEvents, type ServableEvent } from "../../serving/ledger";
import type { ServeContext } from "../../serving/types";
import type { WorldValidQuery } from "../../serving/world-view";
import { canonicalJson, sha256Hex } from "../../util/hash";
import { isUlid } from "../../util/ulid";
import { assertionEndpoints } from "../allocation";
import { authorizedClaimSql, authorizedSupportSql } from "../policy-sql";
import { AUTHORITY_CLAIM_MIN_ROOTS, hasAuthorityTerm, heldClaimSql, heldUntilCorroborated, IDENTITY_PREDICATES } from "../corroboration";
import { knownState, knownSupportSql, type KnownCutoff } from "../known/cutoff";
import { charge, chargeBytes, WORLD_CLAIM_VERIFICATION_LIMIT, WorldClaimBudgetError, WorldProjectionBudgetError, type ReadBudget } from "./frame";

const MAX_SUPPORTS = 32;
const MAX_RECEIPT_PAIRS = 256;
const MAX_RECEIPT_BATCH_BYTES = 8 * 1024 * 1024;
const OWNER_CACHE_MAX = 8_192;
const PURE_PARSE_CACHE_MAX = 8_192;
type SqlPredicate = { sql: string; bindings: (string | number)[] };
type CachedEventLookup = {
  readonly content_hash: string;
  readonly source_key: string | null;
  readonly native_valid: number;
  readonly identity: EvidenceEvent | null;
  readonly fingerprint: string | null;
};
type ClaimMetaRow = {
  readonly status: string;
  readonly kind: ClaimKind;
  readonly asserted_at: string;
  readonly is_world_typed: number;
  readonly semantic_payload: string | null;
};
type SupportEventRef = { event_id: string; event_content_hash: string };
type PinnedSupport = { row: Support; held: boolean; permitted: SqlPredicate };
type ReadReuse = {
  readonly grantOf: SourceGrantLookup;
  readonly supportSql: Map<string, SqlPredicate>;
  readonly claims: Map<string, ClaimMetaRow | null>;
  readonly supports: Map<string, Support[]>;
  readonly receiptSupports?: { wire: string; scope: string; exact: ReadonlyMap<string, PinnedSupport> };
  readonly supportEvents: Map<string, SupportEventRef[]>;
  readonly allocations: Map<string, Set<string>>;
  readonly events: Map<string, CachedEventLookup | null>;
  readonly servableEvents: Map<string, ServableEvent | null>;
  readonly eventDecisions: Map<string, boolean>;
  readonly v1EndpointProofs: Map<string, boolean>;
  readonly groundingReads: GroundingReadCache;
  readonly supportCounts: Map<string, number>;
  readonly heldClaims: Map<string, boolean>;
};
const groundingReads = new WeakMap<ReadBudget, GroundingReadCache>();
const txReadReuse = new WeakMap<ReadBudget, WeakMap<Database, ReadReuse>>();
type OwnerCacheEntry = { readonly item: Eligible | null; readonly bytes: number };
type OwnerSnapshotCache = {
  version: number;
  changes: number;
  schemaVersion: number;
  deriveMatchesRecall: boolean;
  entries: Map<string, OwnerCacheEntry>;
  reuse: ReadReuse;
};
const ownerEligibleCaches = new WeakMap<Database, OwnerSnapshotCache>();

type ParsedSemanticEntry = {
  readonly semantic: ClaimV2Semantic | ClaimMeaning;
  readonly semanticKey: string | null;
};

type ParsedAdmissionEntry = {
  readonly admission: WorldAdmission | null;
  readonly semanticKey: string;
  readonly groundingDigest: string | undefined;
  readonly anchors: ReturnType<typeof completeWorldAnchors>;
  readonly anchorsCanonical: string;
  readonly hasBodyTerm: boolean;
};

/**
 * Owner-only pure parse caches keyed by exact immutable JSON strings.
 * Any byte modification in SQL yields a distinct key, so staleness is impossible,
 * and scoped principals never read or populate these caches.
 */
const ownerSemanticParseCache = new Map<string, ParsedSemanticEntry>();
const ownerAdmissionParseCache = new Map<string, ParsedAdmissionEntry>();

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function parseSemanticPayload(
  payload: string,
  ownerFastPath: boolean,
): ParsedSemanticEntry {
  if (ownerFastPath) {
    const hit = ownerSemanticParseCache.get(payload);
    if (hit !== undefined) return hit;
  }
  const parsed = fromClaimV2SemanticRow({ payload });
  if (!parsed.ok) {
    throw new ClaimError("schema_invalid", "invalid claim/v2 payload");
  }
  const entry: ParsedSemanticEntry = {
    semantic: parsed.value,
    semanticKey: parsed.value.discriminator === "assertion" ? semanticKey(parsed.value) : null,
  };
  if (ownerFastPath) {
    lruSet(ownerSemanticParseCache, payload, entry, PURE_PARSE_CACHE_MAX);
  }
  return entry;
}

function parseAdmissionString(
  raw: string,
  ownerFastPath: boolean,
): ParsedAdmissionEntry | null {
  if (ownerFastPath) {
    const hit = ownerAdmissionParseCache.get(raw);
    if (hit !== undefined) return hit;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  let hasBodyTerm = false;
  if (parsed !== null && typeof parsed === "object" && "rendering" in parsed) {
    const rendering = (parsed as { rendering?: { body?: unknown } }).rendering;
    if (typeof rendering?.body === "string" && hasAuthorityTerm(rendering.body)) {
      hasBodyTerm = true;
    }
  }
  const admission = parseWorldAdmission(parsed);
  if (admission === null) {
    const empty: ParsedAdmissionEntry = {
      admission: null,
      semanticKey: "",
      groundingDigest: undefined,
      anchors: [],
      anchorsCanonical: "",
      hasBodyTerm,
    };
    if (ownerFastPath) {
      lruSet(ownerAdmissionParseCache, raw, empty, PURE_PARSE_CACHE_MAX);
    }
    return empty;
  }
  const anchors = completeWorldAnchors(admission.semantic);
  const entry: ParsedAdmissionEntry = {
    admission,
    semanticKey: semanticKey(admission.semantic),
    groundingDigest: groundingDigest(admission),
    anchors,
    anchorsCanonical: anchors.length === 0 ? "" : canonicalJson(anchors),
    hasBodyTerm,
  };
  if (ownerFastPath) {
    lruSet(ownerAdmissionParseCache, raw, entry, PURE_PARSE_CACHE_MAX);
  }
  return entry;
}

function activeGrantsMatchDeriveRecall(db: Database): boolean {
  if (!tableExists(db, "source_grants")) return true;
  return (
    db
      .query<{ diff: number }, []>(
        `SELECT EXISTS (
           SELECT 1 FROM source_grants
           WHERE status = 'active'
             AND (NOT json_valid(policy)
               OR EXISTS (SELECT 1 FROM json_each(json_extract(policy, '$.purposes')) WHERE value = 'derive')
               <> EXISTS (SELECT 1 FROM json_each(json_extract(policy, '$.purposes')) WHERE value = 'recall'))
         ) AS diff`,
      )
      .get()!.diff === 0
  );
}

function createReadReuse(db: Database): ReadReuse {
  const grants = new Map<string, SourceGrant | null>();
  return {
    grantOf: (sourceKey) => {
      if (grants.has(sourceKey)) return grants.get(sourceKey)!;
      const grant = inspectSourceGrant(db, sourceKey);
      grants.set(sourceKey, grant);
      return grant;
    },
    supportSql: new Map(),
    claims: new Map(),
    supports: new Map(),
    supportEvents: new Map(),
    allocations: new Map(),
    events: new Map(),
    servableEvents: new Map(),
    eventDecisions: new Map(),
    v1EndpointProofs: new Map(),
    groundingReads: new Map(),
    supportCounts: new Map(),
    heldClaims: new Map(),
  };
}

// These are the current, parsed grant and caller filters. Order differences
// can only force a scalar proof. The canonical namespace is made once at
// batch construction, and raw bytes are held only for this read transaction.
function receiptWire(ctx: ServeContext): string {
  return JSON.stringify([ctx.principal, ctx.sourcePurpose ?? "recall", ctx.selection ?? null]);
}

function getOrCreateTxReuse(budget: ReadBudget, ctx: ServeContext): ReadReuse {
  const db = ctx.db;
  let byDb = txReadReuse.get(budget);
  if (byDb === undefined) {
    byDb = new WeakMap();
    txReadReuse.set(budget, byDb);
  }
  let reuse = byDb.get(db);
  // A different consumer must not inherit the original batch's event
  // decisions, even if its agent id and grant epoch happen to be equal.
  if (reuse?.receiptSupports && reuse.receiptSupports.wire !== receiptWire(ctx)) return createReadReuse(db);
  if (reuse === undefined) {
    reuse = createReadReuse(db);
    byDb.set(db, reuse);
  }
  return reuse;
}

function supportScopeKey(ctx: ServeContext, cutoff: KnownCutoff | undefined): string {
  if (ctx.principal.kind === "owner" && ctx.selection === undefined && cutoff === undefined) {
    return `owner|${ctx.sourcePurpose ?? "recall"}`;
  }
  return canonicalJson([ctx.principal, ctx.sourcePurpose ?? "recall", ctx.selection ?? null, cutoff ?? null]);
}

/**
 * Transaction-scoped batched prefetch of claim metadata, permitted supports,
 * support events, allocations, and cited event rows for a bounded set of
 * already SQL-admitted candidate claim IDs. Never charges work budgets or
 * crosses transaction boundaries.
 */
export function prefetchWorldClaims(
  ctx: ServeContext,
  claimIds: readonly string[],
  budget: ReadBudget,
): void {
  if (!ctx.db.inTransaction || budget.verifiedClaims === undefined || claimIds.length <= 1) {
    return;
  }
  const remaining =
    budget.claimVerifications === undefined
      ? claimIds.length
      : Math.max(0, WORLD_CLAIM_VERIFICATION_LIMIT - budget.claimVerifications);
  if (remaining <= 1) return;

  const reuse = getOrCreateTxReuse(budget, ctx);
  const scopeKey = supportScopeKey(ctx, undefined);
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const id of claimIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (!reuse.claims.has(id) || !reuse.supports.has(`${scopeKey}\0${id}`)) {
      uniqueIds.push(id);
      if (uniqueIds.length >= remaining) break;
    }
  }
  if (uniqueIds.length <= 1) return;

  const missingClaims = uniqueIds.filter((id) => !reuse.claims.has(id));
  if (missingClaims.length > 0) {
    for (const id of missingClaims) reuse.claims.set(id, null);
    const rows = ctx.db
      .query<ClaimMetaRow & { claim_id: string }, [string]>(
        `SELECT c.claim_id, c.status, c.kind, c.asserted_at, c.is_world_typed, s.payload AS semantic_payload
           FROM json_each(?) j
           CROSS JOIN claims c ON c.claim_id = j.value
           LEFT JOIN claim_v2_semantics s ON s.claim_id = c.claim_id`,
      )
      .all(JSON.stringify(missingClaims));
    for (const row of rows) {
      reuse.claims.set(row.claim_id, row);
    }
  }

  const missingSupportClaims = uniqueIds.filter((id) => !reuse.supports.has(`${scopeKey}\0${id}`));
  const fetchedSupportKeys: string[] = [];
  if (missingSupportClaims.length > 0) {
    for (const id of missingSupportClaims) reuse.supports.set(`${scopeKey}\0${id}`, []);
    const permitted = cachedKnownSupportSql(ctx, undefined, reuse);
    const rows = ctx.db
      .query<Support & { claim_id: string }, (string | number)[]>(
        `SELECT claim_id, support_origin, support_key, source_key, grant_revision, anchors, admission, admitted_at
           FROM (
             SELECT s.claim_id, s.support_origin, s.support_key, s.source_key, s.grant_revision,
                    s.anchors, s.admission, s.admitted_at,
                    ROW_NUMBER() OVER (PARTITION BY s.claim_id ORDER BY s.support_key) AS rn
               FROM json_each(?) j
               CROSS JOIN claim_v2_support s ON s.claim_id = j.value
              WHERE ${permitted.sql}
           )
          WHERE rn <= ${MAX_SUPPORTS + 1}`,
      )
      .all(JSON.stringify(missingSupportClaims), ...permitted.bindings);
    for (const row of rows) {
      reuse.supports.get(`${scopeKey}\0${row.claim_id}`)?.push(row);
      if (!reuse.supportEvents.has(row.support_key)) {
        fetchedSupportKeys.push(row.support_key);
      }
    }
  }

  prefetchSupportFacts(ctx, reuse, fetchedSupportKeys);
}

function verifiedLookup(db: Database, row: JoinedEventRow): CachedEventLookup {
  const fields = { content_hash: row.content_hash, source_key: row.binding_source_key, native_valid: row.native_valid };
  try { return { ...fields, ...verifyEvidenceRow(row, db) }; }
  catch { return { ...fields, identity: null, fingerprint: null }; }
}

function prefetchSupportFacts(ctx: ServeContext, reuse: ReadReuse, fetchedSupportKeys: string[]): void {
  if (fetchedSupportKeys.length === 0) return;
  const uniqueSupportKeys = [...new Set(fetchedSupportKeys)];
  const supportKeysJson = JSON.stringify(uniqueSupportKeys);
  for (const key of uniqueSupportKeys) {
    reuse.supportEvents.set(key, []);
    reuse.allocations.set(key, new Set());
  }

  const eventIdsToLoad = new Set<string>();
  const supportEventRows = ctx.db
    .query<{ support_key: string; event_id: string; event_content_hash: string }, [string]>(
      `SELECT se.support_key, se.event_id, se.event_content_hash
         FROM json_each(?) j
         CROSS JOIN claim_v2_support_events se ON se.support_key = j.value
        ORDER BY se.support_key, se.event_id`,
    )
    .all(supportKeysJson);
  for (const row of supportEventRows) {
    reuse.supportEvents.get(row.support_key)?.push({
      event_id: row.event_id,
      event_content_hash: row.event_content_hash,
    });
    eventIdsToLoad.add(row.event_id);
  }

  const allocRows = ctx.db
    .query<{ support_key: string; raw_kind: string; raw_namespace: string; raw_id: string }, [string]>(
      `SELECT a.support_key, b.raw_kind, b.raw_namespace, b.raw_id
         FROM json_each(?) j
         CROSS JOIN semantic_allocations a ON a.support_key = j.value
         JOIN semantic_bindings b USING(handle_id)`,
    )
    .all(supportKeysJson);
  for (const row of allocRows) {
    reuse.allocations.get(row.support_key)?.add(`${row.raw_kind}\0${row.raw_namespace}\0${row.raw_id}`);
  }

  const allEventIds = [...eventIdsToLoad];
  if (allEventIds.length === 0) return;
  const missingEvents = allEventIds.filter((id) => !reuse.events.has(id));
  if (missingEvents.length > 0) {
    for (const id of missingEvents) reuse.events.set(id, null);
    const eventRows = ctx.db
      .query<JoinedEventRow, [string]>(
        `SELECT e.*,
                b.source_key AS binding_source_key,
                EXISTS(
                  SELECT 1 FROM native_owner_evidence n
                   WHERE n.event_id = e.event_id AND n.origin = 'correction'
                     AND n.event_content_hash = e.content_hash
                     AND e.origin_binding_kind = 'native' AND e.connector_id = 'kizuki.owner'
                ) AS native_valid
           FROM json_each(?) j
           CROSS JOIN events e ON e.event_id = j.value
           LEFT JOIN source_event_bindings b ON b.event_id = e.event_id`,
      )
      .all(JSON.stringify(missingEvents));
    for (const row of eventRows) {
      reuse.events.set(row.event_id, verifiedLookup(ctx.db, row));
    }
  }
  lookupServableEvents(ctx.db, allEventIds, reuse);
}

function eventDecisionPrefix(ctx: ServeContext): string {
  const principal = ctx.principal;
  return `${principal.kind === "owner" ? "owner" : `${principal.agent.agent_id}:${principal.grant_epoch}`}|${ctx.sourcePurpose ?? "recall"}|`;
}

type ReceiptRow = Support & ClaimMetaRow & { claim_id: string; held: number };

/** A single health projection owns this cursor. Reuse compiled SQL only.
 * Bind the current authority and requested pairs on every execution. */
export class ReceiptPairCursor {
  private slot?: { db: Database; sql: string; rows: Statement<ReceiptRow, (string | number)[]> };

  prepare(db: Database, sql: string) {
    if (this.slot?.db === db && this.slot.sql === sql) return this.slot.rows;
    this.clear();
    const rows = db.prepare<ReceiptRow, (string | number)[]>(sql);
    this.slot = { db, sql, rows };
    return rows;
  }

  clear() {
    const current = this.slot;
    delete this.slot;
    current?.rows.finalize();
  }

  [Symbol.dispose]() { this.clear(); }
}

/**
 * Inside one scoped health snapshot, load the exact support selected by each
 * receipt, including a key beyond the 33-row discovery window. Corroboration
 * always considers all currently permitted supports, including unselected ones.
 * Missing, complex or oversized candidates retain the ordinary proof path.
 */
export function prefetchWorldReceiptClaims(
  ctx: ServeContext, bases: readonly (readonly WorldClaimBasis[])[],
  cursor?: ReceiptPairCursor,
): (() => ReadBudget) | undefined {
  if (ctx.principal.kind !== "agent" || !ctx.db.inTransaction ||
      ctx.selection !== undefined || ctx.worldReadBudget !== undefined) return;
  const pairs: [string, string][] = [];
  for (const basis of bases) for (const item of basis) {
    if (item.supports.length !== 1 || pairs.length >= MAX_RECEIPT_PAIRS) return;
    pairs.push([item.claim_id, item.supports[0]!.support_key]);
  }
  if (pairs.length < 2) return;

  const reuse = createReadReuse(ctx.db);
  const wire = receiptWire(ctx);
  const scope = sha256Hex(supportScopeKey(ctx, undefined));
  const claim = authorizedClaimSql(ctx, "c");
  // Build the ordinary field mask once for the selected batch. An unpinned
  // sibling still uses the scalar predicate, as does each fallback read.
  const selected = authorizedSupportSql(ctx, "s", true);
  const permitted = knownSupportSql(ctx);
  // The outer WHERE proves this exact support key. Recheck the full policy
  // for every other support before counting corroboration or authority terms.
  const held = heldClaimSql("c", {
    ...permitted,
    sql: `(s.support_key=json_extract(j.value,'$[1]') OR (${permitted.sql}))`,
  });
  const exact = new Map<string, PinnedSupport>();
  const supportKeys: string[] = [];
  const owner = cursor ?? new ReceiptPairCursor();
  const rows = owner.prepare(ctx.db, `
    SELECT c.claim_id,c.status,c.kind,c.asserted_at,c.is_world_typed,m.payload AS semantic_payload,
           s.support_origin,s.support_key,s.source_key,s.grant_revision,s.anchors,s.admission,s.admitted_at,
           ${held.sql} AS held
      FROM json_each(?) j
      CROSS JOIN claim_v2_support s ON s.support_key=json_extract(j.value,'$[1]')
      CROSS JOIN claims c ON c.claim_id=s.claim_id
      LEFT JOIN claim_v2_semantics m ON m.claim_id=c.claim_id
     WHERE c.claim_id=json_extract(j.value,'$[0]') AND c.status='live' AND (${claim.sql}) AND (${selected.sql})`);
  let bytes = 0;
  let complete = false;
  try {
    for (const item of rows.iterate(...held.bindings, JSON.stringify(pairs), ...claim.bindings, ...selected.bindings)) {
      const { claim_id, status, kind, asserted_at, is_world_typed, semantic_payload, held: isHeld, ...row } = item;
      bytes += Buffer.byteLength(row.admission) + Buffer.byteLength(row.anchors) + Buffer.byteLength(semantic_payload ?? "");
      if (bytes > MAX_RECEIPT_BATCH_BYTES) return;
      reuse.claims.set(claim_id, { status, kind, asserted_at, is_world_typed, semantic_payload });
      exact.set(`${scope}\0${claim_id}\0${row.support_key}`, { row, held: isHeld !== 0, permitted });
      supportKeys.push(row.support_key);
    }
    complete = true;
  } finally {
    // An abandoned Bun iterator can otherwise retain the read snapshot.
    if (!cursor || !complete) owner.clear();
  }
  if (supportKeys.length === 0) return;
  // Bound event and allocation fanout before the shared bulk loaders allocate.
  const inputs = ctx.db.query<{ refs: number; bytes: number; allocations: number }, [string]>(`
    WITH requested AS (SELECT value AS support_key FROM json_each(?))
    SELECT count(*) AS refs, coalesce(sum(octet_length(e.connector_id)+octet_length(e.source_record_id)+
      octet_length(e.text)+octet_length(e.metadata)+
      octet_length(e.subjects)+octet_length(e.attachments)),0) AS bytes,
      (SELECT count(*) FROM requested r CROSS JOIN semantic_allocations a USING(support_key)) AS allocations
    FROM requested r CROSS JOIN claim_v2_support_events se USING(support_key)
    CROSS JOIN events e ON e.event_id=se.event_id`).get(JSON.stringify(supportKeys))!;
  if (inputs.refs > 512 || inputs.allocations > 1024 || inputs.bytes > MAX_RECEIPT_BATCH_BYTES) return;
  prefetchSupportFacts(ctx, reuse, supportKeys);
  const facts = [...reuse.servableEvents.values()].filter((e): e is ServableEvent => e !== null);
  const prefix = eventDecisionPrefix(ctx);
  for (const [id, decision] of authorizeEventsBatch(ctx, ctx.principal.grant, facts, reuse.grantOf)) {
    reuse.eventDecisions.set(prefix + id, decision.allow);
  }
  return () => {
    // Grounding pins charge on first use, so even their cache is page-local.
    const budget: ReadBudget = { bytes: 0, verifiedClaims: new WeakMap() };
    txReadReuse.set(budget, new WeakMap([[ctx.db, { ...reuse, receiptSupports: { wire, scope, exact }, groundingReads: new Map() }]]));
    return budget;
  };
}

/**
 * Return the exact content inputs for one source-only proof. The batch has
 * already run authorizedClaimSql, knownSupportSql and the full hold aggregate
 * in this read transaction. Recheck the claim grant and each newly loaded
 * event here. A digest hit can replace only immutable validation, never a
 * missing, denied, historical or unverified input.
 */
export function receiptContentKey(
  ctx: ServeContext, item: WorldClaimBasis, budget: ReadBudget,
): { digest: string; admission: string } | undefined {
  if (ctx.principal.kind !== "agent" || !ctx.db.inTransaction || ctx.selection !== undefined ||
      ctx.principal.grant.subjects !== null || item.supports.length !== 1 ||
      budget.claimVerifications !== undefined || activeWorldRegistry() !== WORLD_REGISTRY) return;
  const reuse = txReadReuse.get(budget)?.get(ctx.db);
  if (!reuse?.receiptSupports || reuse.receiptSupports.wire !== receiptWire(ctx)) return;
  const { scope } = reuse.receiptSupports;
  const expected = item.supports[0]!;
  const pinned = reuse.receiptSupports.exact.get(`${scope}\0${item.claim_id}\0${expected.support_key}`);
  const claim = reuse.claims.get(item.claim_id);
  if (!pinned || pinned.held || !claim || claim.status !== "live" || claim.is_world_typed !== 1 ||
      typeof claim.semantic_payload !== "string" || pinned.row.support_origin !== "source" ||
      !Number.isSafeInteger(pinned.row.grant_revision)) return;
  // This specialization excludes subject-constrained grants. Only type and
  // occurrence time can constrain this public claim independently of events.
  if (!authorize({ ...ctx.principal.grant, ceiling: "private" }, {
    id: item.claim_id, sensitivity: "public", type: claim.kind, occurred_at: claim.asserted_at,
  }).allow) return;
  const { row } = pinned;
  const refs = reuse.supportEvents.get(row.support_key);
  const allocations = reuse.allocations.get(row.support_key);
  if (!refs?.length || refs.length > 64 || !allocations?.size) return;
  const prefix = eventDecisionPrefix(ctx);
  const identities: string[] = [];
  for (const ref of refs) {
    const current = reuse.events.get(ref.event_id);
    if (!current?.identity || current.identity.deleted || current.source_key !== row.source_key ||
        current.content_hash !== ref.event_content_hash || !reuse.servableEvents.get(ref.event_id) ||
        reuse.eventDecisions.get(prefix + ref.event_id) !== true) return;
    // Many claims can rely on a very large event. The fresh fingerprint
    // includes every column and native referent, even the full source text.
    if (!current.fingerprint) return;
    identities.push(current.fingerprint);
  }
  // SQL records here are bounded, strict and transaction-private. Include
  // both receipt keys, all evidence bytes read by the endpoint/anchor checks,
  // and every allocation, even when the ledger's revision did not change.
  const digest = sha256Hex(JSON.stringify([
    scope, item.claim_id, item.semantic_key, expected.support_key, expected.admission_hash,
    claim, row, refs, identities, [...allocations],
  ]));
  return { digest, admission: row.admission };
}

const EVENT_WITH_BINDING_SQL = `
  SELECT e.*,
         b.source_key AS binding_source_key,
         EXISTS(
           SELECT 1 FROM native_owner_evidence n
            WHERE n.event_id = e.event_id AND n.origin = 'correction'
              AND n.event_content_hash = e.content_hash
              AND e.origin_binding_kind = 'native' AND e.connector_id = 'kizuki.owner'
         ) AS native_valid
    FROM events e
    LEFT JOIN source_event_bindings b ON b.event_id = e.event_id
   WHERE e.event_id = ?
`;

type JoinedEventRow = EventRow & {
  binding_source_key: string | null;
  native_valid: number;
};

function lookupEventVerified(
  db: Database,
  eventId: string,
  reuse: ReadReuse | undefined,
): CachedEventLookup | null {
  if (reuse !== undefined && reuse.events.has(eventId)) {
    return reuse.events.get(eventId)!;
  }
  const row = db.query<JoinedEventRow, [string]>(EVENT_WITH_BINDING_SQL).get(eventId);
  if (row === null) {
    reuse?.events.set(eventId, null);
    return null;
  }
  const entry = verifiedLookup(db, row);
  reuse?.events.set(eventId, entry);
  return entry;
}

function lookupServableEvents(
  db: Database,
  eventIds: readonly string[],
  reuse: ReadReuse | undefined,
): Map<string, ServableEvent> {
  if (reuse === undefined) return readServableEvents(db, [...eventIds]);
  const missing: string[] = [];
  for (const id of eventIds) {
    if (!reuse.servableEvents.has(id)) missing.push(id);
  }
  if (missing.length > 0) {
    const loaded = readServableEvents(db, missing);
    for (const id of missing) {
      reuse.servableEvents.set(id, loaded.get(id) ?? null);
    }
  }
  const result = new Map<string, ServableEvent>();
  for (const id of eventIds) {
    const fact = reuse.servableEvents.get(id);
    if (fact !== null && fact !== undefined) result.set(id, fact);
  }
  return result;
}

/** A new projection proves a new snapshot while retaining the request allowance. */
export function beginWorldClaimProjection(budget: ReadBudget): void {
  budget.claimVerifications ??= 0;
  budget.verifiedClaims = new WeakMap();
  groundingReads.delete(budget);
  txReadReuse.delete(budget);
}

type Support = {
  support_origin: "source" | "native_owner";
  support_key: string;
  source_key: string;
  grant_revision: number;
  anchors: string;
  admission: string;
  admitted_at: string;
};
export type EligibleSupport = {
  row: Support;
  admission: WorldAdmission;
  events: readonly { event_id: string; event_content_hash: string }[];
};
export type Eligible = {
  claimId: string;
  semantic: ClaimV2Assertion;
  supports: EligibleSupport[];
  overflow: boolean;
};

function validFor(
  semantic: ClaimV2Assertion | ClaimMeaning,
  valid: WorldValidQuery,
): boolean {
  if (valid.kind === "all") return true;
  if (valid.kind === "unknown_only")
    return semantic.temporal_basis === "unknown";
  if (semantic.temporal_basis === "unknown" || semantic.valid_from === null)
    return false;
  const from = semantic.valid_from,
    until = semantic.valid_to;
  if (valid.kind === "at")
    return (
      compareRfc3339(from, "from", valid.at, "at") <= 0 &&
      (until === null || compareRfc3339(valid.at, "at", until, "until") < 0)
    );
  return (
    compareRfc3339(from, "from", valid.until, "until") < 0 &&
    (until === null || compareRfc3339(until, "until", valid.from, "from") > 0)
  );
}

type EligibilityOptions = { historical?: true; supportKeys?: readonly string[]; cutoff?: KnownCutoff; includeInactive?: true };

/** Receipt integrity only. Never export through the projection/serving facade. */
export function retainedWorldClaimForReceipt(
  db: Database, claimId: string, budget: ReadBudget, supportKeys: readonly string[],
): Eligible | null {
  if (supportKeys.length === 0 || supportKeys.length > MAX_SUPPORTS) return null;
  return readEligibleWorldClaim({ db, vaultPath: "", principal: OWNER, sourcePurpose: "derive" },
    claimId, { kind: "all" }, budget, { historical: true, supportKeys }, "receipt_custody");
}

/** Every candidate support proves its own complete rendering, events and endpoint memberships. */
export function eligibleWorldClaim(
  ctx: ServeContext,
  claimId: string,
  valid: WorldValidQuery,
  budget: ReadBudget,
  options: EligibilityOptions = {},
): Eligible | null {
  // A composed child can reuse proof only inside the same database transaction,
  // with identical authority, filters and time. The caller records its own
  // dependency closure even when proof is reused.
  const caches = ctx.db.inTransaction ? budget.verifiedClaims : undefined;
  let cache = caches?.get(ctx.db);
  if (caches !== undefined && cache === undefined) {
    cache = new Map(); caches.set(ctx.db, cache);
  }
  const reuse = cache !== undefined ? getOrCreateTxReuse(budget, ctx) : undefined;
  const key = cache === undefined ? "" : (() => {
    if (reuse?.receiptSupports) return JSON.stringify([claimId, reuse.receiptSupports.scope, valid, options]);
    const fastOwnerSimple =
      ctx.principal.kind === "owner" &&
      ctx.selection === undefined &&
      options.cutoff === undefined &&
      options.historical === undefined &&
      options.supportKeys === undefined &&
      options.includeInactive === undefined &&
      valid.kind === "all";
    if (fastOwnerSimple) {
      return `owner|${ctx.sourcePurpose ?? "recall"}|all|${claimId}`;
    }
    return canonicalJson([claimId, ctx.principal, ctx.sourcePurpose ?? "recall", ctx.selection ?? null, valid, options]);
  })();
  if (cache?.has(key)) return cache.get(key)!;
  if (budget.claimVerifications !== undefined) {
    if (budget.claimVerifications >= WORLD_CLAIM_VERIFICATION_LIMIT) throw new WorldClaimBudgetError();
    budget.claimVerifications += 1;
  }
  // Owner-only snapshot cache for repeated non-transactional canon evidence checks
  // (e.g. visibleIndexDegraded). Invalidated on any local or external SQLite write.
  if (
    cache === undefined &&
    ctx.principal.kind === "owner" &&
    budget.claimVerifications === undefined &&
    options.cutoff === undefined &&
    ctx.selection === undefined
  ) {
    const snap = ctx.db
      .query<{ changes: number; version: number; schemaVersion: number }, []>(
        "SELECT total_changes() AS changes, (SELECT data_version FROM pragma_data_version) AS version, (SELECT schema_version FROM pragma_schema_version) AS schemaVersion",
      )
      .get()!;
    const netChanges = snap.changes - auditRowChanges(ctx.db);
    let ownerCache = ownerEligibleCaches.get(ctx.db);
    if (
      ownerCache === undefined ||
      ownerCache.version !== snap.version ||
      ownerCache.changes !== netChanges ||
      ownerCache.schemaVersion !== snap.schemaVersion
    ) {
      ownerCache = {
        version: snap.version,
        changes: netChanges,
        schemaVersion: snap.schemaVersion,
        deriveMatchesRecall: activeGrantsMatchDeriveRecall(ctx.db),
        entries: new Map(),
        reuse: createReadReuse(ctx.db),
      };
      ownerEligibleCaches.set(ctx.db, ownerCache);
    }
    const rawPurpose = ctx.sourcePurpose ?? "recall";
    const cachePurpose = ownerCache.deriveMatchesRecall && rawPurpose === "derive" ? "recall" : rawPurpose;
    const ownerKey =
      ctx.principal.grant === OWNER.grant &&
      valid.kind === "all" &&
      options.includeInactive === undefined
        ? `owner|${cachePurpose}|${options.historical ? 1 : 0}|${claimId}|${options.supportKeys === undefined ? "*" : options.supportKeys.join(",")}`
        : canonicalJson([claimId, ctx.principal.grant, cachePurpose, valid, options]);
    const hit = ownerCache.entries.get(ownerKey);
    if (hit !== undefined) {
      chargeBytes(budget, hit.bytes);
      return hit.item === null ? null : { ...hit.item, supports: [...hit.item.supports] };
    }
    const bytesBefore = budget.bytes;
    const item = readEligibleWorldClaim(ctx, claimId, valid, budget, options, undefined, ownerCache.reuse);
    if (ownerCache.entries.size >= OWNER_CACHE_MAX) {
      ownerCache.entries.delete(ownerCache.entries.keys().next().value!);
    }
    ownerCache.entries.set(ownerKey, { item, bytes: budget.bytes - bytesBefore });
    return item;
  }
  const item = readEligibleWorldClaim(ctx, claimId, valid, budget, options, undefined, reuse);
  // An exhausted budget never becomes a cached proof or a false absence.
  cache?.set(key, item);
  return item;
}

function isQualifiedSuppliedRef(ref: RawSubjectRef): ref is QualifiedSuppliedRef {
  if (
    typeof ref !== "object" ||
    ref === null ||
    Object.keys(ref).length !== 3 ||
    ref.kind !== "supplied" ||
    !Object.hasOwn(ref, "namespace") ||
    typeof ref.id !== "string" ||
    ref.id.length === 0
  ) {
    return false;
  }
  const namespace = (ref as QualifiedSuppliedRef).namespace;
  return (
    typeof namespace === "object" &&
    namespace !== null &&
    Object.keys(namespace).length === 2 &&
    typeof namespace.connector_id === "string" &&
    namespace.connector_id.length > 0 &&
    typeof namespace.source_key === "string" &&
    isUlid(namespace.source_key)
  );
}

/**
 * Exact reuse-backed equivalent of `validateWorldEndpointProofs` for v1 source
 * admissions: avoids re-querying `events` and `source_event_bindings` or
 * re-running `verifyEvidenceRow` when `reuse` already holds verified events.
 */
function validateV1SourceEndpointsWithReuse(
  db: Database,
  semantic: ClaimV2Assertion,
  endpoints: readonly RawSubjectRef[],
  sourceKey: string,
  reuse: ReadReuse,
): boolean {
  const allAnchors = [...semantic.anchors, ...semantic.perspective.anchors];
  const cited: { anchor: (typeof allAnchors)[number]; event: EvidenceEvent; sourceKey: string | null }[] = [];
  for (let i = 0; i < allAnchors.length; i += 1) {
    const anchor = allAnchors[i]!;
    const stored = lookupEventVerified(db, anchor.event_id, reuse);
    if (stored === null || stored.identity === null) return false;
    cited.push({ anchor, event: stored.identity, sourceKey: stored.source_key });
  }
  for (let i = 0; i < endpoints.length; i += 1) {
    const ref = endpoints[i]!;
    if (ref.kind === "supplied") {
      if (!isQualifiedSuppliedRef(ref)) return false;
      const found = cited.some(
        ({ event, sourceKey: evSourceKey }) =>
          ref.namespace.source_key === sourceKey &&
          event.connector_id === ref.namespace.connector_id &&
          evSourceKey === ref.namespace.source_key &&
          event.subjects.some((subject) => subject.subject_id === ref.id),
      );
      if (!found) return false;
      continue;
    }
    const matched = cited.some(
      ({ anchor, event }) =>
        mintOccurrenceId(
          {
            connector_id: event.connector_id,
            source_record_id: event.source_record_id,
            event_id: event.event_id,
            content_hash_version: event.content_hash_version,
            content_hash: event.content_hash,
            text_hash: event.text_hash,
            origin_binding: event.origin_binding,
            accepted_at: "",
          },
          sourceKey,
          anchor,
        ) === ref.id,
    );
    if (!matched) return false;
  }
  return true;
}

function cachedKnownSupportSql(ctx: ServeContext, cutoff: KnownCutoff | undefined, reuse: ReadReuse | undefined): SqlPredicate {
  if (reuse === undefined) return knownSupportSql(ctx, cutoff);
  const key = supportScopeKey(ctx, cutoff);
  let cached = reuse.supportSql.get(key);
  if (cached === undefined) {
    cached = knownSupportSql(ctx, cutoff);
    reuse.supportSql.set(key, cached);
  }
  return cached;
}

function readEligibleWorldClaim(
  ctx: ServeContext,
  claimId: string,
  valid: WorldValidQuery,
  budget: ReadBudget,
  options: EligibilityOptions,
  proof?: "receipt_custody",
  reuse?: ReadReuse,
): Eligible | null {
  const ownerFastPath = ctx.principal.kind === "owner";
  const claim =
    reuse !== undefined && reuse.claims.has(claimId)
      ? reuse.claims.get(claimId)!
      : ctx.db
          .query<ClaimMetaRow, [string]>(
            `SELECT c.status, c.kind, c.asserted_at, c.is_world_typed, s.payload AS semantic_payload
               FROM claims c
               LEFT JOIN claim_v2_semantics s ON s.claim_id = c.claim_id
              WHERE c.claim_id = ?`,
          )
          .get(claimId);
  if (
    claim === null ||
    claim.is_world_typed !== 1 ||
    (options.cutoff !== undefined
      ? claim.status === "purged"
      : options.historical
        ? !["live", "superseded", "reverted"].includes(claim.status)
        : claim.status !== "live")
  )
    return null;
  const parsedSemantic =
    claim.semantic_payload === null
      ? null
      : parseSemanticPayload(claim.semantic_payload, ownerFastPath);
  const semantic = parsedSemantic?.semantic ?? null;
  const state = options.cutoff === undefined ? null : knownState(ctx.db, claimId, options.cutoff);
  if (options.cutoff !== undefined && (state === null || (!options.includeInactive && state.after_status !== "live"))) return null;
  if (
    semantic === null ||
    semantic.discriminator !== "assertion" ||
    !validFor(state === null ? semantic : { ...semantic, valid_to: state.valid_to }, valid)
  )
    return null;
  // Existing registry predicates retain their declared literal shape in v2.
  // An otherwise valid assertion token is not a supported domain predicate.
  if (getWorldVocabularySpec(semantic.predicate) === undefined &&
      !(isRegisteredPredicate(semantic.predicate) && semantic.object.kind === "literal")) return null;
  const endpoints = assertionEndpoints(semantic);
  if (
    ctx.principal.grant.subjects !== null &&
    !endpoints.every((ref) => ctx.principal.grant.subjects!.includes(ref.id))
  )
    return null;
  if (
    !authorize(
      { ...ctx.principal.grant, ceiling: "private" },
      {
        id: claimId,
        sensitivity: "public",
        type: claim.kind,
        subjects: endpoints.map((ref) => ref.id),
        occurred_at: claim.asserted_at,
      },
    ).allow
  )
    return null;
  const supports: EligibleSupport[] = [];
  let overflow = false;
  const targetSemanticKey = parsedSemantic!.semanticKey ?? semanticKey(semantic);
  const isAuthoritySemantic =
    (IDENTITY_PREDICATES as readonly string[]).includes(semantic.predicate) ||
    (semantic.predicate.startsWith("decision.") &&
      semantic.object.kind === "literal" &&
      hasAuthorityTerm(semantic.object.value));
  let rawHasNative = false;
  let rawHasBodyTerm = false;
  const rawSourceKeys = new Set<string>();
  // Custody selects only the receipt's exact bounded keys. The full admission,
  // immutable event identity and CURRENT source policy are still proved below.
  const pinned = reuse?.receiptSupports && proof === undefined && !options.historical &&
      options.cutoff === undefined && options.supportKeys?.length === 1
    ? reuse.receiptSupports.exact.get(`${reuse.receiptSupports.scope}\0${claimId}\0${options.supportKeys[0]}`)
    : undefined;
  const permitted = proof === "receipt_custody"
    ? { sql: "length(s.admission)<=524288", bindings: [] }
    : pinned?.permitted ?? cachedKnownSupportSql(ctx, options.cutoff, reuse);
  const grantOf = reuse?.grantOf ?? createReadReuse(ctx.db).grantOf;
  const prefetchedSupportsKey =
    reuse !== undefined && proof !== "receipt_custody" && options.cutoff === undefined && options.supportKeys === undefined
      ? `${supportScopeKey(ctx, undefined)}\0${claimId}`
      : null;
  const prepared = pinned ? [pinned.row] : prefetchedSupportsKey === null ? undefined : reuse?.supports.get(prefetchedSupportsKey);
  const supportRows = prepared ?? ctx.db.query<Support, (string | number)[]>(
    `SELECT s.* FROM claim_v2_support s WHERE claim_id=? AND ${permitted.sql}${options.supportKeys === undefined ? "" : " AND support_key IN (SELECT value FROM json_each(?))"} ORDER BY support_key LIMIT ${MAX_SUPPORTS + 1}`,
  ).all(claimId, ...permitted.bindings, ...(options.supportKeys === undefined ? [] : [JSON.stringify(options.supportKeys)]));
  const decisionPrefix = reuse === undefined ? "" : eventDecisionPrefix(ctx);
  for (const row of supportRows) {
    if (row.support_origin === "native_owner") rawHasNative = true;
    rawSourceKeys.add(row.source_key);
    charge(budget, row.admission);
    const parsedEntry = parseAdmissionString(row.admission, ownerFastPath);
    if (parsedEntry === null) continue;
    if (!rawHasBodyTerm && parsedEntry.hasBodyTerm) rawHasBodyTerm = true;
    const admission = parsedEntry.admission;
    if (
      admission === null ||
      parsedEntry.semanticKey !== targetSemanticKey
    )
      continue;
    // Registration must not turn an older, unqualified admission into a fact
    // about a person. Native owner evidence is verified by the normal path below.
    if (semantic.predicate === "person.interest" && !qualifiedPersonInterest(admission.semantic, row.support_origin === "native_owner")) continue;
    let cache = reuse !== undefined ? reuse.groundingReads : groundingReads.get(budget);
    if (cache === undefined) { cache = new Map(); groundingReads.set(budget, cache); }
    let grounding: readonly { event_id: string; event_content_hash: string }[];
    const sourceKeyForProof = row.support_origin === "native_owner" ? null : row.source_key;
    const v1ProofKey =
      reuse !== undefined &&
      sourceKeyForProof !== null &&
      admission.schema !== "kizuki.world-admission/v2"
        ? canonicalJson([
            endpoints,
            admission.semantic.anchors,
            admission.semantic.perspective.anchors,
            sourceKeyForProof,
          ])
        : null;
    if (v1ProofKey !== null && reuse!.v1EndpointProofs.has(v1ProofKey)) {
      if (!reuse!.v1EndpointProofs.get(v1ProofKey)) continue;
      grounding = [];
    } else if (v1ProofKey !== null && reuse !== undefined) {
      const ok = validateV1SourceEndpointsWithReuse(
        ctx.db,
        admission.semantic,
        endpoints,
        sourceKeyForProof!,
        reuse,
      );
      reuse.v1EndpointProofs.set(v1ProofKey, ok);
      if (!ok) continue;
      grounding = [];
    } else {
      try {
        grounding = validateWorldAdmissionProofs(
          ctx.db,
          admission,
          sourceKeyForProof,
          { restore: true, charge: value => charge(budget, value), cache },
        );
        if (v1ProofKey !== null) reuse!.v1EndpointProofs.set(v1ProofKey, true);
      } catch (error) {
        if (error instanceof WorldProjectionBudgetError) throw error;
        if (v1ProofKey !== null) reuse!.v1EndpointProofs.set(v1ProofKey, false);
        continue;
      }
    }
    const events =
      reuse !== undefined && reuse.supportEvents.has(row.support_key)
        ? reuse.supportEvents.get(row.support_key)!
        : ctx.db
            .query<
              SupportEventRef,
              [string]
            >("SELECT event_id,event_content_hash FROM claim_v2_support_events WHERE support_key=? ORDER BY event_id")
            .all(row.support_key);
    if (events.length === 0 || events.length > 64) continue;
    if (admission.schema === "kizuki.world-admission/v2") {
      const expected = new Set([...witnessEventIds(admission), ...grounding.map(e => e.event_id)]);
      if (row.support_origin !== "source" || expected.size !== events.length || events.some(e => !expected.has(e.event_id))) continue;
    }
    const facts = proof === "receipt_custody"
      ? undefined
      : lookupServableEvents(ctx.db, events.map((e) => e.event_id), reuse);
    const eventTexts = new Map<string, string>();
    if (
      !events.every((event) => {
        const stored = lookupEventVerified(ctx.db, event.event_id, reuse);
        const eventIdentity = stored?.identity ?? null;
        if (stored === null || eventIdentity === null || eventIdentity.deleted) return false;
        eventTexts.set(event.event_id, eventIdentity.text);
        const fact = facts?.get(event.event_id) ?? (proof === "receipt_custody" ? {
          event_id: eventIdentity.event_id, kind: eventIdentity.kind,
          occurred_at: eventIdentity.occurred_at,
          sensitivity: eventIdentity.sensitivity_hint ?? "unlabeled",
          subjects: eventIdentity.subjects.map(subject => subject.subject_id),
        } : undefined);
        if (
          row.support_origin === "native_owner" &&
          ctx.principal.kind !== "owner" &&
          !ctx.principal.grant.relay_owner_corrections
        )
          return false;
        if (
          fact === undefined ||
          stored.content_hash !== event.event_content_hash ||
          !(row.support_origin === "native_owner"
            ? stored.source_key === null &&
              stored.native_valid === 1 &&
              row.source_key === "native-owner" &&
              row.grant_revision === 0
            : stored.source_key === row.source_key || grounding.some(e => e.event_id === event.event_id && e.event_content_hash === event.event_content_hash))
        ) {
          return false;
        }
        if (reuse !== undefined && proof !== "receipt_custody") {
          const decKey = `${decisionPrefix}${event.event_id}`;
          const cachedAllow = reuse.eventDecisions.get(decKey);
          if (cachedAllow !== undefined) return cachedAllow;
          const allow = eventDecision(ctx.principal.grant, fact, ctx, grantOf).allow;
          reuse.eventDecisions.set(decKey, allow);
          return allow;
        }
        return eventDecision(ctx.principal.grant, fact, ctx, grantOf).allow;
      })
    )
      continue;
    const anchors = parsedEntry.anchors;
    if (
      anchors.length === 0 ||
      !anchors.every((anchor) => {
        const text = eventTexts.get(anchor.event_id);
        return (
          text !== undefined &&
          isUtf16TextBoundary(text, anchor.start_utf16) &&
          isUtf16TextBoundary(text, anchor.end_utf16)
        );
      })
    )
      continue;
    const anchorsCanonical = parsedEntry.anchorsCanonical;
    if (row.anchors !== anchorsCanonical) {
      let storedAnchors: unknown;
      try {
        storedAnchors = JSON.parse(row.anchors);
      } catch {
        continue;
      }
      if (canonicalJson(storedAnchors) !== anchorsCanonical) continue;
    }
    if (
      supportKey({
        support_origin: row.support_origin,
        grounding_digest: parsedEntry.groundingDigest,
        semantic_key: targetSemanticKey,
        source_key: row.source_key,
        grant_revision: row.grant_revision,
        events,
        anchors,
      }) !== row.support_key
    )
      continue;
    const prefetchedAlloc = reuse?.allocations.get(row.support_key);
    if (
      !endpoints.every((ref) =>
        prefetchedAlloc !== undefined
          ? prefetchedAlloc.has(`${ref.kind}\0${rawSubjectNamespace(ref)}\0${ref.id}`)
          : ctx.db
              .query(
                "SELECT 1 FROM semantic_bindings b JOIN semantic_allocations a USING(handle_id) WHERE b.raw_kind=? AND b.raw_namespace=? AND b.raw_id=? AND a.support_key=?",
              )
              .get(ref.kind, rawSubjectNamespace(ref), ref.id, row.support_key) !== null,
      )
    )
      continue;
    if (supports.length === MAX_SUPPORTS) {
      overflow = true;
      break;
    }
    supports.push({ row, admission, events });
  }
  // Current reads hold model authority claims until their permitted support
  // corroborates them. Historical validation still verifies the recorded basis.
  if (!options.historical && supports.length > 0) {
    if (options.supportKeys === undefined && options.cutoff === undefined && supportRows.length <= MAX_SUPPORTS) {
      if (!rawHasNative && rawSourceKeys.size < AUTHORITY_CLAIM_MIN_ROOTS && (rawHasBodyTerm || isAuthoritySemantic)) return null;
    } else if (options.cutoff !== undefined) {
      if (heldUntilCorroborated(ctx.db, claimId, permitted) || heldUntilCorroborated(ctx.db, claimId, cachedKnownSupportSql(ctx, undefined, reuse))) return null;
    } else if (!rawHasNative && rawSourceKeys.size < AUTHORITY_CLAIM_MIN_ROOTS) {
      if (ownerFastPath && reuse !== undefined) {
        const heldKey = `${supportScopeKey(ctx, undefined)}\0${claimId}`;
        const cachedHeld = reuse.heldClaims.get(heldKey);
        if (cachedHeld !== undefined) {
          if (cachedHeld) return null;
        } else {
          let totalSupports = reuse.supportCounts.get(claimId);
          if (totalSupports === undefined) {
            totalSupports =
              ctx.db
                .query<{ n: number }, [string]>(
                  "SELECT count(*) AS n FROM claim_v2_support WHERE claim_id = ?",
                )
                .get(claimId)?.n ?? 0;
            reuse.supportCounts.set(claimId, totalSupports);
          }
          const held =
            !rawHasBodyTerm && !isAuthoritySemantic && totalSupports <= supportRows.length
              ? false
              : heldUntilCorroborated(ctx.db, claimId, permitted);
          reuse.heldClaims.set(heldKey, held);
          if (held) return null;
        }
      } else if (pinned?.held ?? heldUntilCorroborated(ctx.db, claimId, permitted)) {
        return null;
      }
    }
  }
  return supports.length === 0
    ? null
    : {
        claimId,
        semantic: state === null ? supports[0]!.admission.semantic : { ...supports[0]!.admission.semantic, valid_to: state.valid_to },
        supports,
        overflow,
      };
}
