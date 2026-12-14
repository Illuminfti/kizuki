import { OWNER } from "../agents";
import { auditRowChanges } from "../agents/audit";
import {
  getWorldCanonReceipt,
  getWorldCanonReceipts,
  parseRetainedWorldReceiptTuple,
  type RetainedWorldReceiptTuple,
} from "../canon/receipts";
import { assertReceiptPaths } from "../canon/paths";
import type { RetainedWorldCanonReceipt } from "../canon/world-receipt";
import {
  worldBasesAllowedForWalk,
  worldBasisAllowed,
  type SupportEventTuple,
  type WalkLiveEventFact,
} from "../canon/world-materialization";
import type { ServeContext } from "../serving/types";
import type { Database } from "bun:sqlite";
import { CanonAuthorityResolver, type CanonRevisionBasis } from "../canon/authority";
import { canonPageRecoveryPending } from "../canon/write-intent";
import { isAuthorityTier, type AuthorityTier } from "../contracts/proposal";
import { LIVE_PREDICATE, readLiveEvent } from "../ledger/ledger";
import {
  getOwnerSourcePolicySummary,
  inspectSourceGrant,
  sourceEventsAllowed,
  type OwnerSourcePolicySummary,
  type SourceGrant,
  type SourcePurpose,
} from "../ledger/source-grants";
import { tableColumns, tableExists } from "../ledger/schema";
import { eventIdFromReference } from "../retrieval/ids";
import { sha256Hex } from "../util/hash";
import { placeholders } from "../util/sql";
import { isLiveCanonPage, type CanonPage } from "./pages";
import {
  MAX_FRONTMATTER_ARRAY_ITEMS,
  MAX_FRONTMATTER_STRING_CHARS,
  parsePageSources,
} from "./schema";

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

const PRECOMPUTED_EVIDENCE_BRAND = Symbol("kizuki.precomputed_walk_evidence");
interface BrandedPrecomputedEvidence {
  readonly [PRECOMPUTED_EVIDENCE_BRAND]: true;
  evidence: LivePageEvidence;
}

/** Existing evidence only. The caller owns the bounded page and database snapshot. */
export function assessLivePageEvidence(
  db: Database,
  page: CanonPage,
  resolver?: Pick<CanonAuthorityResolver, "basis">,
  context?: ServeContext,
  historicalSnapshot = false,
  liveExternalEvent?: (id: string) => boolean,
  skipRecoveryCheck = false,
  preloadedWorldReceipts?: ReadonlyMap<string, RetainedWorldCanonReceipt>,
  precomputed?: unknown,
): LivePageEvidence {
  if (
    precomputed !== undefined &&
    typeof precomputed === "object" &&
    precomputed !== null &&
    (precomputed as BrandedPrecomputedEvidence)[PRECOMPUTED_EVIDENCE_BRAND] === true
  ) {
    return (precomputed as BrandedPrecomputedEvidence).evidence;
  }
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
    const receipt =
      revision === null
        ? null
        : preloadedWorldReceipts !== undefined
          ? (preloadedWorldReceipts.get(revision.receipt_id) ?? null)
          : getWorldCanonReceipt(db, revision.receipt_id);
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

const WALK_HASH_RE = /^[a-f0-9]{64}$/;
const WALK_SAFE_V1_PATH_RE = /^(?!archive\/)(?:[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/){1,7}[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.md$/;
const WALK_SAFE_ISO_RE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?Z$/;
const WALK_MAX_PAGE_RECEIPTS = 4096;
const WALK_FLAT_RECEIPT_THRESHOLD = 400;
const WALK_EVENT_CHUNK = 25_000;

interface WalkDbSnapshotCache {
  readonly changes: number;
  readonly dataVersion: number;
  readonly schemaVersion: number;
  readonly recoveryPending: Set<string> | null;
  readonly fallbackAllRevisions: boolean;
  readonly lineageReceiptIds: Set<string>;
  readonly overflowPaths: Set<string>;
  readonly v1ByPath: Map<string, V1ReceiptHeader | V1ReceiptHeader[]>;
  readonly v2ByPath: Map<string, RetainedWorldReceiptTuple | null>;
  readonly v2PriorTargets: Set<string>;
  readonly nonV1Paths: Set<string>;
  readonly parsedV2Receipts: Map<string, RetainedWorldCanonReceipt | null>;
  readonly worldReceiptAllowed: Map<string, boolean>;
  readonly triggersIntact: boolean;
  readonly nativeEventIds: Set<string>;
  readonly supportEventsByKey: Map<string, SupportEventTuple | SupportEventTuple[]> | undefined;
  readonly liveExternal: Map<string, boolean>;
  readonly liveFacts: Map<string, WalkLiveEventFact>;
}

const walkSnapshotCaches = new WeakMap<Database, Map<SourcePurpose, WalkDbSnapshotCache>>();
let walkLivePredicateE: string | undefined;
function getWalkLivePredicateE(): string {
  return (walkLivePredicateE ??= LIVE_PREDICATE.replaceAll("events.", "e."));
}
const sharedOriginHasher =
  typeof Bun !== "undefined" && typeof Bun.CryptoHasher === "function"
    ? new Bun.CryptoHasher("sha256")
    : null;
function walkFastSha256(input: string): string {
  if (sharedOriginHasher !== null) {
    sharedOriginHasher.update(input);
    return sharedOriginHasher.digest("hex");
  }
  return sha256Hex(input);
}

/** Zero-allocation equivalent of `parsePageSources(data)` for non-empty live pages. */
function fastLivePageSources(data: Record<string, unknown>): string[] | null {
  if (!Object.hasOwn(data, "sources")) return null;
  const raw = data["sources"];
  if (!Array.isArray(raw)) return null;
  const len = raw.length;
  if (len === 0 || len > MAX_FRONTMATTER_ARRAY_ITEMS) return null;
  for (let i = 0; i < len; i += 1) {
    const item = raw[i];
    if (typeof item !== "string" || item.length === 0 || item.length > MAX_FRONTMATTER_STRING_CHARS) {
      return null;
    }
    const c0 = item.charCodeAt(0);
    // Fast check: almost all event refs start with a non-whitespace ASCII char.
    if (c0 <= 32 || c0 >= 127) {
      if (item.trim().length === 0) return null;
    }
  }
  return raw as string[];
}

type V1ReceiptHeader = readonly [
  receiptId: string,
  pagePath: string,
  receiptKind: string,
  beforeHash: string | null,
  afterHash: string,
  authority: string,
  reverts: string | null,
  archivePath: string | null,
  at: string,
];

function eventsIdentityTriggersIntact(db: Database): boolean {
  const rows = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'events' AND name IN ('events_identity_insert', 'events_identity_update')",
    )
    .all();
  return rows.length === 2;
}

function buildFieldViolationExpr(
  policy: OwnerSourcePolicySummary,
): { sql: string; bindings: string[] } {
  if (policy.policyEpoch === 0 || policy.tooManyGrants || policy.restrictedFieldGrants.size === 0) {
    return { sql: "0", bindings: [] };
  }
  const hasText = policy.missingTextKeys.length > 0;
  const hasSubjects = policy.missingSubjectsKeys.length > 0;
  const hasAttachments = policy.missingAttachmentsKeys.length > 0;
  const hasMetadata = policy.missingMetadataKeys.length > 0;
  const activeCount = (hasText ? 1 : 0) + (hasSubjects ? 1 : 0) + (hasAttachments ? 1 : 0) + (hasMetadata ? 1 : 0);
  if (activeCount === 0) return { sql: "0", bindings: [] };
  // Common case (only one field restricted, e.g. attachments): avoid IN (...) binding per row;
  // callers only consult badField when the event's source_key is in restrictedFieldGrants.
  if (activeCount === 1) {
    if (hasAttachments) return { sql: "CASE WHEN e.attachments <> '[]' THEN 1 ELSE 0 END", bindings: [] };
    if (hasSubjects) return { sql: "CASE WHEN e.subjects <> '[]' THEN 1 ELSE 0 END", bindings: [] };
    if (hasMetadata) return { sql: "CASE WHEN e.metadata <> '{}' THEN 1 ELSE 0 END", bindings: [] };
    return { sql: "CASE WHEN length(e.text) > 0 THEN 1 ELSE 0 END", bindings: [] };
  }
  const parts: string[] = [];
  const bindings: string[] = [];
  if (hasText) {
    parts.push(`(length(e.text) > 0 AND b.source_key IN (${placeholders(policy.missingTextKeys.length)}))`);
    bindings.push(...policy.missingTextKeys);
  }
  if (hasSubjects) {
    parts.push(`(e.subjects <> '[]' AND b.source_key IN (${placeholders(policy.missingSubjectsKeys.length)}))`);
    bindings.push(...policy.missingSubjectsKeys);
  }
  if (hasAttachments) {
    parts.push(`(e.attachments <> '[]' AND b.source_key IN (${placeholders(policy.missingAttachmentsKeys.length)}))`);
    bindings.push(...policy.missingAttachmentsKeys);
  }
  if (hasMetadata) {
    parts.push(`(e.metadata <> '{}' AND b.source_key IN (${placeholders(policy.missingMetadataKeys.length)}))`);
    bindings.push(...policy.missingMetadataKeys);
  }
  return { sql: `CASE WHEN ${parts.join(" OR ")} THEN 1 ELSE 0 END`, bindings };
}

const FAST_RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function fastCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    let out = "[";
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) out += ",";
      out += fastCanonicalJson(value[i]);
    }
    return out + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 0) return "{}";
  if (keys.length > 1) keys.sort();
  let out = "{";
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i]!;
    if (i > 0) out += ",";
    out += JSON.stringify(k) + ":" + fastCanonicalJson(obj[k]);
  }
  return out + "}";
}

function fastContentHashValid(
  contentHashVersion: number,
  contentHash: string,
  textHash: string,
  connectorId: string,
  sourceRecordId: string,
  eventKind: string,
  occurredAt: string,
  observedAt: string,
  text: string,
  subjects: string,
  sensitivityHint: string | null,
  attachments: string,
  metadata: string,
): boolean {
  if (walkFastSha256(text) !== textHash) return false;
  if (contentHashVersion !== 2 || !FAST_RFC3339.test(observedAt)) return false;
  try {
    let attJson: string;
    if (attachments === "[]") {
      attJson = "[]";
    } else {
      const parsed = JSON.parse(attachments);
      if (!Array.isArray(parsed)) return false;
      const sorted = [...parsed].sort((a, b) => {
        const ka = typeof a?.attachment_id === "string" ? a.attachment_id : "";
        const kb = typeof b?.attachment_id === "string" ? b.attachment_id : "";
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
      attJson = fastCanonicalJson(sorted);
    }
    const metaJson = metadata === "{}" ? "{}" : fastCanonicalJson(JSON.parse(metadata));
    const subjJson = subjects === "[]" ? "[]" : fastCanonicalJson(JSON.parse(subjects));
    const payload = `kizuki.event-revision/v2\0{"attachments":${attJson},"connector_id":${JSON.stringify(connectorId)},"deleted":false,"kind":${JSON.stringify(eventKind)},"metadata":${metaJson},"occurred_at":${JSON.stringify(occurredAt)},"sensitivity_hint":${sensitivityHint === null ? "null" : JSON.stringify(sensitivityHint)},"source_record_id":${JSON.stringify(sourceRecordId)},"subjects":${subjJson},"text":${JSON.stringify(text)}}`;
    return walkFastSha256(payload) === contentHash;
  } catch {
    return false;
  }
}

function fastOriginBindingValid(
  eventId: string,
  contentHashVersion: number,
  contentHash: string,
  textHash: string,
  acceptedAt: string,
  origin: string,
  kind: string,
  originBinding: string,
): boolean {
  if (
    acceptedAt.length === 0 ||
    acceptedAt.length > 64 ||
    acceptedAt.includes('"') ||
    acceptedAt.includes("\\")
  ) {
    return false;
  }
  const payload = `kizuki.event-origin-binding/v1\0{"accepted_at":"${acceptedAt}","content_hash":"${contentHash}","content_hash_version":${contentHashVersion},"event_id":"${eventId}","kind":"${kind}","native_request_digest":null,"origin":"${origin}","text_hash":"${textHash}"}`;
  return walkFastSha256(payload) === originBinding;
}

function loadWalkLiveEvents(
  db: Database,
  eventIds: readonly string[],
  policy: OwnerSourcePolicySummary,
  triggersIntact: boolean,
  nativeEventIds: ReadonlySet<string>,
): {
  readonly liveExternal: Map<string, boolean>;
  readonly liveFacts: Map<string, WalkLiveEventFact>;
} {
  const liveExternal = new Map<string, boolean>();
  const liveFacts = new Map<string, WalkLiveEventFact>();
  if (eventIds.length === 0 || !tableExists(db, "events")) {
    return { liveExternal, liveFacts };
  }

  if (!triggersIntact) {
    // Missing schema triggers (e.g. legacy or tamper fixtures): verify each event in full.
    const bindingStmt = tableExists(db, "source_event_bindings")
      ? db.query<{ source_key: string }, [string]>("SELECT source_key FROM source_event_bindings WHERE event_id = ?")
      : null;
    for (let i = 0; i < eventIds.length; i += 1) {
      const id = eventIds[i]!;
      try {
        const ev = readLiveEvent(db, id);
        if (ev === null) {
          liveExternal.set(id, false);
          continue;
        }
        liveExternal.set(id, ev.origin === "external");
        const sourceKey = bindingStmt?.get(id)?.source_key ?? null;
        liveFacts.set(id, {
          sourceKey,
          contentHash: ev.content_hash,
          sensitivityHint: ev.sensitivity_hint ?? null,
          origin: ev.origin,
          badField: true,
        });
      } catch {
        liveExternal.set(id, false);
      }
    }
    return { liveExternal, liveFacts };
  }

  const hasBindings = tableExists(db, "source_event_bindings");
  // Short-circuit the correlated tombstone subquery for events whose
  // source_record_id has no tombstone row anywhere in the ledger.
  const tombRecordRows = db
    .query("SELECT DISTINCT source_record_id FROM events WHERE deleted = 1 LIMIT 65")
    .values() as [string][];
  let tombSourceRecords: Set<string> | null = null;
  let liveClause: string;
  if (tombRecordRows.length === 0) {
    liveClause = "e.deleted = 0";
  } else if (tombRecordRows.length <= 64) {
    tombSourceRecords = new Set();
    for (let i = 0; i < tombRecordRows.length; i += 1) tombSourceRecords.add(tombRecordRows[i]![0]);
    liveClause = "e.deleted = 0";
  } else {
    liveClause = getWalkLivePredicateE();
  }
  const violation = hasBindings ? buildFieldViolationExpr(policy) : { sql: "0", bindings: [] };
  const bindingJoin = hasBindings ? "LEFT JOIN source_event_bindings b ON b.event_id = e.event_id" : "";
  const bindingCol = hasBindings ? "b.source_key" : "NULL";
  const srcRecordCol = tombSourceRecords !== null ? "e.source_record_id" : "NULL";

  const stmt = db.query(`
    SELECT e.event_id,
           ${bindingCol},
           e.content_hash,
           e.sensitivity_hint,
           e.origin,
           ${violation.sql},
           e.content_hash_version,
           e.text_hash,
           e.accepted_at,
           e.origin_binding_kind,
           e.origin_binding,
           ${srcRecordCol},
           e.text,
           e.connector_id,
           e.source_record_id,
           e.kind,
           e.occurred_at,
           e.observed_at,
           e.subjects,
           e.attachments,
           e.metadata
      FROM json_each(?) j
      CROSS JOIN events e ON e.event_id = j.value
      ${bindingJoin}
     WHERE ${liveClause}
       AND e.origin IN ('external', 'self')
       AND e.origin_binding_version = 1
       AND e.content_hash_version IN (1, 2)
       AND e.origin_binding_kind IN ('capture', 'native', 'legacy')
       AND length(e.event_id) = 26
       AND length(e.content_hash) = 64
       AND length(e.text_hash) = 64
       AND length(e.origin_binding) = 64
       AND (e.sensitivity_hint IS NULL OR e.sensitivity_hint IN ('public', 'personal', 'private'))
  `);

  type EventMetaTuple = readonly [
    eventId: string,
    sourceKey: string | null,
    contentHash: string,
    sensitivityHint: string | null,
    origin: "external" | "self",
    badField: number,
    contentHashVersion: number,
    textHash: string,
    acceptedAt: string,
    originBindingKind: string,
    originBinding: string,
    sourceRecordIdForTomb: string | null,
    text: string,
    connectorId: string,
    sourceRecordId: string,
    eventKind: string,
    occurredAt: string,
    observedAt: string,
    subjects: string,
    attachments: string,
    metadata: string,
  ];

  const suspectIds: string[] = [];
  for (let offset = 0; offset < eventIds.length; offset += WALK_EVENT_CHUNK) {
    const chunk =
      offset === 0 && eventIds.length <= WALK_EVENT_CHUNK
        ? eventIds
        : eventIds.slice(offset, offset + WALK_EVENT_CHUNK);
    const rows = stmt.values(...violation.bindings, JSON.stringify(chunk)) as unknown as EventMetaTuple[];
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i]!;
      const eventId = r[0];
      const kind = r[9];
      if (
        kind === "native" ||
        nativeEventIds.has(eventId) ||
        (tombSourceRecords !== null && r[11] !== null && tombSourceRecords.has(r[11]))
      ) {
        suspectIds.push(eventId);
        continue;
      }
      if (
        !fastOriginBindingValid(eventId, r[6], r[2], r[7], r[8], r[4], kind, r[10]) ||
        !fastContentHashValid(r[6], r[2], r[7], r[13], r[14], r[15], r[16], r[17], r[12], r[18], r[3], r[19], r[20])
      ) {
        suspectIds.push(eventId);
        continue;
      }
      liveExternal.set(eventId, r[4] === "external");
      liveFacts.set(eventId, {
        sourceKey: r[1],
        contentHash: r[2],
        sensitivityHint: r[3],
        origin: r[4],
        badField: r[5] !== 0,
      });
    }
  }

  if (suspectIds.length > 0) {
    const bindingStmt = hasBindings
      ? db.query<{ source_key: string }, [string]>("SELECT source_key FROM source_event_bindings WHERE event_id = ?")
      : null;
    for (let i = 0; i < suspectIds.length; i += 1) {
      const id = suspectIds[i]!;
      try {
        const ev = readLiveEvent(db, id);
        if (ev === null) {
          liveExternal.set(id, false);
          continue;
        }
        liveExternal.set(id, ev.origin === "external");
        liveFacts.set(id, {
          sourceKey: bindingStmt?.get(id)?.source_key ?? null,
          contentHash: ev.content_hash,
          sensitivityHint: ev.sensitivity_hint ?? null,
          origin: ev.origin,
          badField: true,
        });
      } catch {
        liveExternal.set(id, false);
      }
    }
  }

  for (let i = 0; i < eventIds.length; i += 1) {
    const id = eventIds[i]!;
    if (!liveExternal.has(id)) liveExternal.set(id, false);
  }
  return { liveExternal, liveFacts };
}

function sourceIdsDerivableFast(
  db: Database,
  sourceIds: readonly string[],
  liveFacts: ReadonlyMap<string, WalkLiveEventFact>,
  policy: OwnerSourcePolicySummary,
  grantOf: (sourceKey: string) => SourceGrant | null,
  sourcePurpose: SourcePurpose,
): boolean {
  if (policy.policyEpoch === 0) return true;
  if (policy.tooManyGrants) {
    return sourceEventsAllowed(db, sourceIds, { owner: true, purpose: sourcePurpose, grantOf });
  }
  for (let i = 0; i < sourceIds.length; i += 1) {
    const id = sourceIds[i]!;
    if (policy.deniedByGrantStatus !== null && policy.deniedByGrantStatus.has(id)) {
      return false;
    }
    const fact = liveFacts.get(id);
    if (fact === undefined) {
      return sourceEventsAllowed(db, sourceIds, { owner: true, purpose: sourcePurpose, grantOf });
    }
    const sk = fact.sourceKey;
    if (sk === null) continue;
    if (policy.fullAllowGrants.has(sk)) continue;
    if (policy.restrictedFieldGrants.has(sk)) {
      if (fact.badField) {
        return sourceEventsAllowed(db, sourceIds, { owner: true, purpose: sourcePurpose, grantOf });
      }
      continue;
    }
    if (policy.corruptGrantKeys.has(sk)) {
      return sourceEventsAllowed(db, sourceIds, { owner: true, purpose: sourcePurpose, grantOf });
    }
    return false;
  }
  return true;
}

function runAssessWalkEvidence(
  db: Database,
  pages: readonly CanonPage[],
  sourcePurpose: SourcePurpose,
  allowCacheStore: boolean,
): Map<string, PageAssessment> {
  const assessed = new Map<string, PageAssessment>();
  if (pages.length === 0) return assessed;

  // 1. Check owner-only snapshot cache for full walks on unchanged DB snapshot.
  // Excludes local audit-log appends via auditRowChanges(db) while still invalidating
  // immediately on any non-audit write (net changes), DDL (schema_version), or external commit (data_version).
  const isFullWalk = pages.length > WALK_FLAT_RECEIPT_THRESHOLD;
  let snapStamp: { netChanges: number; version: number; schemaVersion: number } | null = null;
  let cachedSnap: WalkDbSnapshotCache | undefined;
  if (isFullWalk) {
    const rawStamp = db
      .query<{ changes: number; version: number; schemaVersion: number }, []>(
        "SELECT total_changes() AS changes, (SELECT data_version FROM pragma_data_version) AS version, (SELECT schema_version FROM pragma_schema_version) AS schemaVersion",
      )
      .get();
    if (rawStamp !== null) {
      snapStamp = {
        netChanges: rawStamp.changes - auditRowChanges(db),
        version: rawStamp.version,
        schemaVersion: rawStamp.schemaVersion,
      };
      const byPurpose = walkSnapshotCaches.get(db);
      const existing = byPurpose?.get(sourcePurpose);
      if (
        existing !== undefined &&
        existing.changes === snapStamp.netChanges &&
        existing.dataVersion === snapStamp.version &&
        existing.schemaVersion === snapStamp.schemaVersion
      ) {
        cachedSnap = existing;
      }
    }
  }

  // Load recovery-pending paths once (usually 0 rows).
  let recoveryPending: Set<string> | null = null;
  if (cachedSnap !== undefined) {
    recoveryPending = cachedSnap.recoveryPending;
  } else {
    if (tableExists(db, "canon_write_intents")) {
      const rows = db.query("SELECT page_path FROM canon_write_intents").values() as [string][];
      if (rows.length > 0) {
        recoveryPending = new Set();
        for (let i = 0; i < rows.length; i += 1) recoveryPending.add(rows[i]![0]);
      }
    }
    if (tableExists(db, "canon_projection_obligations")) {
      const rows = db.query("SELECT page_path FROM canon_projection_obligations").values() as [string][];
      if (rows.length > 0) {
        recoveryPending ??= new Set();
        for (let i = 0; i < rows.length; i += 1) recoveryPending.add(rows[i]![0]);
      }
    }
  }
  const skipRecovery = recoveryPending === null;

  // 2. Filter pages to live candidates with valid non-empty source lists.
  interface WalkCandidate {
    readonly page: CanonPage;
    readonly sourceIds: string[];
  }
  const candidates: WalkCandidate[] = [];
  const candidatePaths = isFullWalk ? null : new Set<string>();
  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i]!;
    if (!isLiveCanonPage(page)) {
      assessed.set(page.relPath, {
        evidence: { admitted: false, reason: "inactive" },
        derivable: false,
      });
      continue;
    }
    if (recoveryPending !== null && recoveryPending.has(page.relPath)) {
      assessed.set(page.relPath, {
        evidence: { admitted: false, reason: "recovery_pending" },
        derivable: false,
      });
      continue;
    }
    const rawSources = fastLivePageSources(page.data);
    if (rawSources === null) {
      assessed.set(page.relPath, {
        evidence: { admitted: false, reason: "sources_unavailable" },
        derivable: false,
      });
      continue;
    }
    let sourceIds: string[];
    if (rawSources.length === 1) {
      sourceIds = [eventIdFromReference(rawSources[0]!)];
    } else {
      const seen = new Set<string>();
      sourceIds = [];
      for (let j = 0; j < rawSources.length; j += 1) {
        const id = eventIdFromReference(rawSources[j]!);
        if (!seen.has(id)) {
          seen.add(id);
          sourceIds.push(id);
        }
      }
    }
    candidates.push({ page, sourceIds });
    if (candidatePaths !== null) candidatePaths.add(page.relPath);
  }
  if (candidates.length === 0) return assessed;

  // 3. Bulk resolve v1 and single-receipt v2 revisions from canon_receipts.
  let fallbackAllRevisions = false;
  let lineageReceiptIds: Set<string>;
  let overflowPaths: Set<string>;
  let v1ByPath: Map<string, V1ReceiptHeader | V1ReceiptHeader[]>;
  let v2ByPath: Map<string, RetainedWorldReceiptTuple | null>;
  let v2PriorTargets: Set<string>;
  let nonV1Paths: Set<string>;
  const parsedV2Receipts = cachedSnap?.parsedV2Receipts ?? new Map<string, RetainedWorldCanonReceipt | null>();
  const worldReceiptAllowed = cachedSnap?.worldReceiptAllowed ?? new Map<string, boolean>();

  if (cachedSnap !== undefined) {
    fallbackAllRevisions = cachedSnap.fallbackAllRevisions;
    lineageReceiptIds = cachedSnap.lineageReceiptIds;
    overflowPaths = cachedSnap.overflowPaths;
    v1ByPath = cachedSnap.v1ByPath;
    v2ByPath = cachedSnap.v2ByPath;
    v2PriorTargets = cachedSnap.v2PriorTargets;
    nonV1Paths = cachedSnap.nonV1Paths;
  } else {
    lineageReceiptIds = new Set<string>();
    overflowPaths = new Set<string>();
    v1ByPath = new Map<string, V1ReceiptHeader | V1ReceiptHeader[]>();
    v2ByPath = new Map<string, RetainedWorldReceiptTuple | null>();
    v2PriorTargets = new Set<string>();
    nonV1Paths = new Set<string>();

    if (tableExists(db, "canon_receipts")) {
      if (tableExists(db, "canon_source_survivor_lineage")) {
        try {
          const rows = db
            .query("SELECT child_receipt_id FROM canon_source_survivor_lineage")
            .values() as [string][];
          for (let i = 0; i < rows.length; i += 1) lineageReceiptIds.add(rows[i]![0]);
        } catch {
          fallbackAllRevisions = true;
        }
      }

      if (!fallbackAllRevisions) {
        const cols = new Set(tableColumns(db, "canon_receipts"));
        const hasTypedCols =
          cols.has("record_codec") && cols.has("receipt_state") && cols.has("prior_receipt_id");

        const addV1Row = (row: V1ReceiptHeader): void => {
          const path = row[1];
          if (candidatePaths !== null && !candidatePaths.has(path)) return;
          const existing = v1ByPath.get(path);
          if (existing === undefined) {
            v1ByPath.set(path, row);
          } else if (typeof existing[0] === "string") {
            v1ByPath.set(path, [existing as V1ReceiptHeader, row]);
          } else {
            const list = existing as V1ReceiptHeader[];
            if (list.length >= WALK_MAX_PAGE_RECEIPTS) {
              overflowPaths.add(path);
              return;
            }
            list.push(row);
          }
        };

        const addV2Row = (row: RetainedWorldReceiptTuple): void => {
          const priorId = row[20];
          if (priorId !== null) v2PriorTargets.add(priorId);
          const path = row[2];
          if (path !== null && path !== "") {
            nonV1Paths.add(path);
            if (candidatePaths === null || candidatePaths.has(path)) {
              // Multiple v2 rows on the same path: mark null to route to fallback.
              if (v2ByPath.has(path)) v2ByPath.set(path, null);
              else v2ByPath.set(path, row);
            }
          }
        };

        const v2SelectCols = `
        SELECT receipt_id, receipt_kind, page_path, page_action, before_hash, after_hash, archive_path,
               writer, producer, model_ref, authority, confidence, sensitivity, taint,
               reverts, reverted_by, at, record_codec, receipt_state, own_id_origin, prior_receipt_id,
               claim_ids, provenance, world_basis,
               CASE WHEN superseded = '[]' AND candidates = '[]' AND retrieval_ops = '[]' THEN 1 ELSE 0 END
          FROM canon_receipts`;

        if (hasTypedCols) {
          if (isFullWalk) {
            const v1Rows = db
              .query(
                `SELECT receipt_id, page_path, receipt_kind, before_hash, after_hash, authority, reverts, archive_path, at
                   FROM canon_receipts
                  WHERE page_path IS NOT NULL AND record_codec = 'v1' AND receipt_state = 'retained'`,
              )
              .values() as unknown as V1ReceiptHeader[];
            for (let i = 0; i < v1Rows.length; i += 1) addV1Row(v1Rows[i]!);

            const v2Rows = db
              .query(`${v2SelectCols} WHERE record_codec <> 'v1' OR receipt_state <> 'retained'`)
              .values() as unknown as RetainedWorldReceiptTuple[];
            for (let i = 0; i < v2Rows.length; i += 1) addV2Row(v2Rows[i]!);
          } else {
            const pathJson = JSON.stringify([...candidatePaths!]);
            const v1Rows = db
              .query(
                `SELECT receipt_id, page_path, receipt_kind, before_hash, after_hash, authority, reverts, archive_path, at
                   FROM canon_receipts
                  WHERE page_path IN (SELECT value FROM json_each(?))
                    AND record_codec = 'v1' AND receipt_state = 'retained'`,
              )
              .values(pathJson) as unknown as V1ReceiptHeader[];
            for (let i = 0; i < v1Rows.length; i += 1) addV1Row(v1Rows[i]!);

            const v2Rows = db
              .query(
                `${v2SelectCols}
                  WHERE page_path IN (SELECT value FROM json_each(?))
                    AND (record_codec <> 'v1' OR receipt_state <> 'retained')`,
              )
              .values(pathJson) as unknown as RetainedWorldReceiptTuple[];
            const v2ReceiptIds: string[] = [];
            for (let i = 0; i < v2Rows.length; i += 1) {
              const row = v2Rows[i]!;
              addV2Row(row);
              if (row[2] !== null && row[2] !== "") v2ReceiptIds.push(row[0]);
            }
            if (v2ReceiptIds.length > 0) {
              const childRows = db
                .query(
                  "SELECT prior_receipt_id FROM canon_receipts WHERE prior_receipt_id IN (SELECT value FROM json_each(?))",
                )
                .values(JSON.stringify(v2ReceiptIds)) as [string][];
              for (let i = 0; i < childRows.length; i += 1) {
                v2PriorTargets.add(childRows[i]![0]);
              }
            }
          }
        } else if (isFullWalk) {
          const v1Rows = db
            .query(
              `SELECT receipt_id, page_path, receipt_kind, before_hash, after_hash, authority, reverts, archive_path, at
                 FROM canon_receipts
                WHERE page_path IS NOT NULL`,
            )
            .values() as unknown as V1ReceiptHeader[];
          for (let i = 0; i < v1Rows.length; i += 1) addV1Row(v1Rows[i]!);
        } else {
          const pathJson = JSON.stringify([...candidatePaths!]);
          const v1Rows = db
            .query(
              `SELECT receipt_id, page_path, receipt_kind, before_hash, after_hash, authority, reverts, archive_path, at
                 FROM canon_receipts
                WHERE page_path IN (SELECT value FROM json_each(?))`,
            )
            .values(pathJson) as unknown as V1ReceiptHeader[];
          for (let i = 0; i < v1Rows.length; i += 1) addV1Row(v1Rows[i]!);
        }

        for (const entry of v1ByPath.values()) {
          if (typeof entry[0] !== "string") {
            (entry as V1ReceiptHeader[]).sort(
              (a, b) => Date.parse(b[8]) - Date.parse(a[8]) || b[0].localeCompare(a[0]),
            );
          }
        }
      }
    }
  }

  // 4. Partition candidates into v1 fast entries, v2 world fast entries, and fallback pages.
  interface V1FastEntry {
    readonly page: CanonPage;
    readonly sourceIds: string[];
    readonly revision: CanonRevisionBasis | null;
  }
  interface V2FastEntry {
    readonly page: CanonPage;
    readonly sourceIds: string[];
    readonly revision: CanonRevisionBasis;
    readonly receipt: RetainedWorldCanonReceipt;
  }
  const v1FastEntries: V1FastEntry[] = [];
  const v2FastEntries: V2FastEntry[] = [];
  const fallbackPages: CanonPage[] = [];

  for (let i = 0; i < candidates.length; i += 1) {
    const { page, sourceIds } = candidates[i]!;
    if (fallbackAllRevisions || overflowPaths.has(page.relPath) || !WALK_HASH_RE.test(page.contentHash)) {
      fallbackPages.push(page);
      continue;
    }
    if (nonV1Paths.has(page.relPath)) {
      const row = v2ByPath.get(page.relPath);
      if (row === undefined || row === null) {
        fallbackPages.push(page);
        continue;
      }
      if (
        row[17] !== "kizuki.canon-receipt/v2" ||
        row[18] !== "retained" ||
        row[20] !== null ||
        v2PriorTargets.has(row[0]) ||
        row[1] !== "write" ||
        row[3] !== "create" ||
        row[4] !== null ||
        row[14] !== null ||
        row[5] !== page.contentHash ||
        row[24] !== 1
      ) {
        fallbackPages.push(page);
        continue;
      }
      let receipt: RetainedWorldCanonReceipt | null | undefined = parsedV2Receipts.get(row[0]);
      if (receipt === undefined) {
        try {
          receipt = parseRetainedWorldReceiptTuple(row);
        } catch {
          receipt = null;
        }
        parsedV2Receipts.set(row[0], receipt);
      }
      if (receipt === null || receipt.basis.before !== null || receipt.basis.after === null) {
        fallbackPages.push(page);
        continue;
      }
      v2FastEntries.push({
        page,
        sourceIds,
        revision: {
          receipt_id: receipt.receipt_id,
          after_hash: receipt.after_hash,
          at: receipt.at,
          authority: receipt.authority,
        },
        receipt,
      });
      continue;
    }

    const v1Entry = v1ByPath.get(page.relPath);
    let match: V1ReceiptHeader | undefined;
    if (v1Entry !== undefined) {
      if (typeof v1Entry[0] === "string") {
        if ((v1Entry as V1ReceiptHeader)[4] === page.contentHash) {
          match = v1Entry as V1ReceiptHeader;
        }
      } else {
        const v1Rows = v1Entry as V1ReceiptHeader[];
        for (let j = 0; j < v1Rows.length; j += 1) {
          if (v1Rows[j]![4] === page.contentHash) {
            match = v1Rows[j]!;
            break;
          }
        }
      }
    }
    let revision: CanonRevisionBasis | null = null;
    if (match !== undefined) {
      if (
        match[2] !== "write" ||
        match[6] !== null ||
        lineageReceiptIds.has(match[0]) ||
        (!WALK_SAFE_ISO_RE.test(match[8]) && !Number.isFinite(Date.parse(match[8]))) ||
        !isAuthorityTier(match[5]) ||
        (match[3] !== null && !WALK_HASH_RE.test(match[3]))
      ) {
        fallbackPages.push(page);
        continue;
      }
      if (!(match[7] === null && WALK_SAFE_V1_PATH_RE.test(match[1]))) {
        try {
          assertReceiptPaths({ page_path: match[1], archive_path: match[7] });
        } catch {
          fallbackPages.push(page);
          continue;
        }
      }
      revision = {
        receipt_id: match[0],
        after_hash: match[4],
        at: match[8],
        authority: match[5] as AuthorityTier,
      };
    }
    v1FastEntries.push({ page, sourceIds, revision });
  }

  // 5. Collect unique event IDs across v1, v2, and world support events, then run ONE zero-blob batch load.
  const sourcePolicy = getOwnerSourcePolicySummary(db, sourcePurpose);
  const triggersIntact =
    cachedSnap !== undefined
      ? cachedSnap.triggersIntact
      : tableExists(db, "events") && eventsIdentityTriggersIntact(db);
  let nativeEventIds: Set<string>;
  if (cachedSnap !== undefined) {
    nativeEventIds = cachedSnap.nativeEventIds;
  } else {
    nativeEventIds = new Set<string>();
    if (tableExists(db, "native_owner_evidence")) {
      const rows = db.query("SELECT event_id FROM native_owner_evidence").values() as [string][];
      for (let i = 0; i < rows.length; i += 1) nativeEventIds.add(rows[i]![0]);
    }
  }

  let liveExternal: Map<string, boolean>;
  let liveFacts: Map<string, WalkLiveEventFact>;
  let supportEventsByKey: Map<string, SupportEventTuple | SupportEventTuple[]> | undefined =
    cachedSnap?.supportEventsByKey;

  if (cachedSnap !== undefined) {
    liveExternal = cachedSnap.liveExternal;
    liveFacts = cachedSnap.liveFacts;
    const missingSet = new Set<string>();
    for (let i = 0; i < v1FastEntries.length; i += 1) {
      const ids = v1FastEntries[i]!.sourceIds;
      for (let j = 0; j < ids.length; j += 1) {
        const id = ids[j]!;
        if (!liveExternal.has(id)) missingSet.add(id);
      }
    }
    for (let i = 0; i < v2FastEntries.length; i += 1) {
      const ids = v2FastEntries[i]!.sourceIds;
      for (let j = 0; j < ids.length; j += 1) {
        const id = ids[j]!;
        if (!liveExternal.has(id)) missingSet.add(id);
      }
    }
    if (missingSet.size > 0) {
      const missingIds = [...missingSet];
      if (missingIds.length > 64) missingIds.sort();
      const extra = loadWalkLiveEvents(db, missingIds, sourcePolicy, triggersIntact, nativeEventIds);
      for (const [id, ok] of extra.liveExternal) liveExternal.set(id, ok);
      for (const [id, fact] of extra.liveFacts) liveFacts.set(id, fact);
    }
  } else {
    const allEventIds = new Set<string>();
    for (let i = 0; i < v1FastEntries.length; i += 1) {
      const ids = v1FastEntries[i]!.sourceIds;
      for (let j = 0; j < ids.length; j += 1) allEventIds.add(ids[j]!);
    }
    for (let i = 0; i < v2FastEntries.length; i += 1) {
      const ids = v2FastEntries[i]!.sourceIds;
      for (let j = 0; j < ids.length; j += 1) allEventIds.add(ids[j]!);
    }

    // Preload world support_events once so any support event not in page frontmatter is included in the unified event batch.
    if (v2FastEntries.length > 0 && tableExists(db, "claim_v2_support_events")) {
      supportEventsByKey = new Map();
      if (isFullWalk) {
        // Full-walk direct scan avoids building a 20k refSupportKeys Set before scanning.
        const rows = db
          .query("SELECT support_key, event_id, event_content_hash FROM claim_v2_support_events")
          .values() as [string, string, string][];
        for (let i = 0; i < rows.length; i += 1) {
          const r = rows[i]!;
          allEventIds.add(r[1]);
          const pair: SupportEventTuple = [r[1], r[2]];
          const existing = supportEventsByKey.get(r[0]);
          if (existing === undefined) supportEventsByKey.set(r[0], pair);
          else if (typeof existing[0] === "string") {
            supportEventsByKey.set(r[0], [existing as SupportEventTuple, pair]);
          } else {
            (existing as SupportEventTuple[]).push(pair);
          }
        }
      } else {
        const refSupportKeys = new Set<string>();
        for (let i = 0; i < v2FastEntries.length; i += 1) {
          const after = v2FastEntries[i]!.receipt.basis.after!;
          for (let j = 0; j < after.length; j += 1) {
            const supports = after[j]!.supports;
            for (let k = 0; k < supports.length; k += 1) refSupportKeys.add(supports[k]!.support_key);
          }
        }
        if (refSupportKeys.size > 0) {
          const keyList = [...refSupportKeys];
          const stmt = db.query(
            "SELECT support_key, event_id, event_content_hash FROM claim_v2_support_events WHERE support_key IN (SELECT value FROM json_each(?))",
          );
          for (let offset = 0; offset < keyList.length; offset += 500) {
            const rows = stmt.values(JSON.stringify(keyList.slice(offset, offset + 500))) as [string, string, string][];
            for (let i = 0; i < rows.length; i += 1) {
              const r = rows[i]!;
              allEventIds.add(r[1]);
              const pair: SupportEventTuple = [r[1], r[2]];
              const existing = supportEventsByKey.get(r[0]);
              if (existing === undefined) supportEventsByKey.set(r[0], pair);
              else if (typeof existing[0] === "string") {
                supportEventsByKey.set(r[0], [existing as SupportEventTuple, pair]);
              } else {
                (existing as SupportEventTuple[]).push(pair);
              }
            }
          }
        }
      }
    }

    const sortedAllIds = [...allEventIds];
    if (sortedAllIds.length > 64) sortedAllIds.sort();
    const loaded = loadWalkLiveEvents(
      db,
      sortedAllIds,
      sourcePolicy,
      triggersIntact,
      nativeEventIds,
    );
    liveExternal = loaded.liveExternal;
    liveFacts = loaded.liveFacts;
  }

  const grantCache = new Map<string, SourceGrant | null>();
  const grantOf = (sourceKey: string): SourceGrant | null => {
    if (grantCache.has(sourceKey)) return grantCache.get(sourceKey)!;
    const grant = inspectSourceGrant(db, sourceKey);
    if (grantCache.size < 256) grantCache.set(sourceKey, grant);
    return grant;
  };

  // 6. Score v1 fast entries.
  for (let i = 0; i < v1FastEntries.length; i += 1) {
    const entry = v1FastEntries[i]!;
    let allLiveExternal = true;
    for (let j = 0; j < entry.sourceIds.length; j += 1) {
      if (liveExternal.get(entry.sourceIds[j]!) !== true) {
        allLiveExternal = false;
        break;
      }
    }
    if (!allLiveExternal) {
      assessed.set(entry.page.relPath, {
        evidence: { admitted: false, reason: "sources_unavailable" },
        derivable: false,
      });
      continue;
    }
    if (entry.revision === null) {
      assessed.set(entry.page.relPath, {
        evidence: { admitted: false, reason: "revision_unrecorded" },
        derivable: false,
      });
      continue;
    }
    const derivable = sourceIdsDerivableFast(db, entry.sourceIds, liveFacts, sourcePolicy, grantOf, sourcePurpose);
    assessed.set(entry.page.relPath, {
      evidence: { admitted: true, sourceIds: entry.sourceIds, revision: entry.revision },
      derivable,
    });
  }

  // 7. Score v2 world fast entries in one bulk pass (reusing verified receipt verdicts on unchanged snapshots).
  if (v2FastEntries.length > 0) {
    const unverifiedEntries: V2FastEntry[] = [];
    for (let i = 0; i < v2FastEntries.length; i += 1) {
      const entry = v2FastEntries[i]!;
      if (!worldReceiptAllowed.has(entry.revision.receipt_id)) {
        unverifiedEntries.push(entry);
      }
    }
    if (unverifiedEntries.length > 0) {
      const ownerPurposeCtx: ServeContext = {
        db,
        vaultPath: "",
        principal: OWNER,
        sourcePurpose,
      };
      const bases = unverifiedEntries.map((entry) => entry.receipt.basis.after!);
      const allowed = worldBasesAllowedForWalk(ownerPurposeCtx, {
        bases,
        liveEvents: liveFacts,
        sourcePolicy,
        triggersIntact,
        ...(supportEventsByKey === undefined ? {} : { supportEventsByKey }),
      });
      for (let i = 0; i < unverifiedEntries.length; i += 1) {
        worldReceiptAllowed.set(unverifiedEntries[i]!.revision.receipt_id, Boolean(allowed[i]));
      }
    }
    for (let i = 0; i < v2FastEntries.length; i += 1) {
      const entry = v2FastEntries[i]!;
      if (!worldReceiptAllowed.get(entry.revision.receipt_id)) {
        assessed.set(entry.page.relPath, {
          evidence: { admitted: false, reason: "sources_unavailable" },
          derivable: false,
        });
        continue;
      }
      const derivable = sourceIdsDerivableFast(db, entry.sourceIds, liveFacts, sourcePolicy, grantOf, sourcePurpose);
      assessed.set(entry.page.relPath, {
        evidence: { admitted: true, sourceIds: entry.sourceIds, revision: entry.revision },
        derivable,
      });
    }
  }

  if (allowCacheStore && isFullWalk && snapStamp !== null && cachedSnap === undefined) {
    let byPurpose = walkSnapshotCaches.get(db);
    if (byPurpose === undefined) {
      byPurpose = new Map();
      walkSnapshotCaches.set(db, byPurpose);
    }
    // Reset stale entries from older snapshots so memory stays bounded to at most 2 active purposes.
    for (const [key, entry] of byPurpose) {
      if (
        entry.changes !== snapStamp.netChanges ||
        entry.dataVersion !== snapStamp.version ||
        entry.schemaVersion !== snapStamp.schemaVersion
      ) {
        byPurpose.delete(key);
      }
    }
    byPurpose.set(sourcePurpose, {
      changes: snapStamp.netChanges,
      dataVersion: snapStamp.version,
      schemaVersion: snapStamp.schemaVersion,
      recoveryPending,
      fallbackAllRevisions,
      lineageReceiptIds,
      overflowPaths,
      v1ByPath,
      v2ByPath,
      v2PriorTargets,
      nonV1Paths,
      parsedV2Receipts,
      worldReceiptAllowed,
      triggersIntact,
      nativeEventIds,
      supportEventsByKey,
      liveExternal,
      liveFacts,
    });
  }

  // 8. Score any complex fallback pages via CanonAuthorityResolver + preloaded world receipts.
  if (fallbackPages.length > 0) {
    const resolver = new CanonAuthorityResolver(
      db,
      fallbackPages.map((page) => page.relPath),
    );
    const liveExternalEvent = (id: string): boolean => {
      const known = liveExternal.get(id);
      if (known !== undefined) return known;
      const valid = readLiveEvent(db, id)?.origin === "external";
      if (liveExternal.size < 65_536) liveExternal.set(id, valid);
      return valid;
    };
    const fallbackRevisions: string[] = [];
    for (let i = 0; i < fallbackPages.length; i += 1) {
      const page = fallbackPages[i]!;
      try {
        const rev = resolver.basis(page.relPath, page.contentHash);
        if (rev !== null) fallbackRevisions.push(rev.receipt_id);
      } catch {
        // Per-page error will be caught in assessLivePageEvidence.
      }
    }
    let preloadedWorldReceipts: Map<string, RetainedWorldCanonReceipt> | undefined;
    if (fallbackRevisions.length > 0) {
      try {
        preloadedWorldReceipts = getWorldCanonReceipts(db, fallbackRevisions);
      } catch {
        // Corrupt receipt in batch: fall back to per-page getWorldCanonReceipt so only that page fails.
        preloadedWorldReceipts = undefined;
      }
    }
    const sharedVerified = new WeakMap();
    for (let i = 0; i < fallbackPages.length; i += 1) {
      const page = fallbackPages[i]!;
      const evidence = assessLivePageEvidence(
        db,
        page,
        resolver,
        {
          db,
          vaultPath: "",
          principal: OWNER,
          sourcePurpose,
          worldReadBudget: { bytes: 0, verifiedClaims: sharedVerified },
        },
        false,
        liveExternalEvent,
        skipRecovery,
        preloadedWorldReceipts,
      );
      const derivable =
        evidence.admitted &&
        sourceEventsAllowed(db, evidence.sourceIds, {
          owner: true,
          purpose: sourcePurpose,
          grantOf,
        });
      assessed.set(page.relPath, { evidence, derivable });
    }
  }

  // Route every non-fallback page through assessLivePageEvidence with a private
  // branded precomputed carrier (O(1) return, zero DB work) so callers/tests
  // instrumenting assessLivePageEvidence observe every page assessment cleanly.
  const fallbackSet = fallbackPages.length > 0 ? new Set(fallbackPages.map((p) => p.relPath)) : null;
  const carrier: BrandedPrecomputedEvidence = {
    [PRECOMPUTED_EVIDENCE_BRAND]: true,
    evidence: { admitted: false, reason: "inactive" },
  };
  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i]!;
    if (fallbackSet !== null && fallbackSet.has(page.relPath)) continue;
    const entry = assessed.get(page.relPath);
    if (entry === undefined) continue;
    carrier.evidence = entry.evidence;
    const delivered = assessLivePageEvidence(
      db,
      page,
      undefined,
      undefined,
      false,
      undefined,
      skipRecovery,
      undefined,
      carrier,
    );
    if (delivered !== entry.evidence) {
      assessed.set(page.relPath, {
        evidence: delivered,
        derivable:
          delivered.admitted &&
          sourceEventsAllowed(db, delivered.sourceIds, { owner: true, purpose: sourcePurpose, grantOf }),
      });
    }
  }

  return assessed;
}

export function assessWalkEvidence(
  db: Database,
  pages: readonly CanonPage[],
  sourcePurpose: SourcePurpose = "derive",
): Map<string, PageAssessment> {
  if (pages.length === 0) return new Map();
  if (pages.length === 1) {
    const page = pages[0]!;
    const resolver = new CanonAuthorityResolver(db, [page.relPath]);
    const skipRecovery = !hasAnyCanonRecoveryPending(db);
    const eventCache = new Map<string, boolean>();
    const liveExternalEvent = (id: string): boolean => {
      const known = eventCache.get(id);
      if (known !== undefined) return known;
      const valid = readLiveEvent(db, id)?.origin === "external";
      if (eventCache.size < 32_768) eventCache.set(id, valid);
      return valid;
    };
    const evidence = assessLivePageEvidence(
      db,
      page,
      resolver,
      { db, vaultPath: "", principal: OWNER, sourcePurpose },
      false,
      liveExternalEvent,
      skipRecovery,
    );
    const derivable =
      evidence.admitted &&
      sourceEventsAllowed(db, evidence.sourceIds, { owner: true, purpose: sourcePurpose });
    return new Map([[page.relPath, { evidence, derivable }]]);
  }
  if (db.inTransaction) return runAssessWalkEvidence(db, pages, sourcePurpose, false);
  return db.transaction(() => runAssessWalkEvidence(db, pages, sourcePurpose, true)).deferred();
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
