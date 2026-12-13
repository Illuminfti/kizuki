import { assertPositiveAuthorityMutationAllowed } from "../canon/positive-authority";
import { validateWorldAdmissionProofs } from "./world-grounding";
import { OUTCOME_PREDICATES } from "../contracts/outcome-card";
import { validateArtifactClaim } from "../world/artifact-binding";
import type { ClaimVisibility } from "./visibility";
import { CLAIM_RETRY_FAILURES, CLAIM_RETRY_MS } from "../ledger/canon-claim-retry-schema";
import { UNWRITTEN_CAPTURE_NOTE_WHERE } from "./capture-fanout";
import { pageClaimKey, claimKey, hashBody, normalizeObject, objectsMatch } from "./hash";
import { readCanonWriteIntent } from "../canon/write-intent";
import { recordSourceStoreWrite } from "../ledger/source-stores";
import { historicalSourceWriteAllowed, inspectSourceGrant, sourceEventsAllowed, requireSourceEvents, sourcePolicyEpoch, isLocalSourcePort, sourceSensitivity, type SourceReadScope } from "../ledger/source-grants";
import type { Database } from "bun:sqlite";
import { worldClaimReplaySignature } from "./replay-signature";
import { SelfOriginError, validateEventOrigin, requireExternalEvents } from "../ledger/event-origin";
import { requireSourceTombstoneProposal, requiresSourceTombstoneBinding } from "../canon/source-tombstone";
import { eventFromRow, type EventRow } from "../ledger/event-record";
import { compareRfc3339 } from "../agents/time";
import type { EventClass, Sensitivity } from "../agents/types";
import type { RetrievalDoc, RetrievalPort, RetrievalQuery } from "../contracts/retrieval";
import type { ClaimV2Assertion } from "../contracts/claim-v2";
import { completeWorldAnchors, parseWorldAdmission, type WorldAdmission } from "../contracts/world-admission";
import { bareRetrievalId, retrievalDocId } from "../retrieval/ids";
import { AUTHORITY_TIERS, CLAIM_SCHEMA, canonicalizeProducer, isClaimKind, isProducer, type AuthorityTier, type CanonicalProducer, type Claim, type ClaimKind, type ClaimPolarity, type ClaimStatus, type ClaimTaint, type FrontmatterValue, type Producer } from "../contracts/proposal";
import { tableColumns, tableExists } from "../ledger/schema";
import { labelClaimSensitivity } from "../sensitivity/store";
import { stricter } from "../sensitivity/resolve";
import { isRfc3339 } from "../util/time";
import { canonicalJson } from "../util/hash";
import { placeholders } from "../util/sql";
import { ulid } from "../util/ulid";
import { authorityFor, type EventFacts } from "./authority";
import { claimsConflict, resolveConflict, validityOverlaps, type ConflictClaim, type ConflictRule } from "./conflict";
import { CLAIM_DEDUP_MIN, FIXTURE_EMBEDDING_SPACE, retrievalDedupMode, retrievalIsDegraded, scoreClaimPair, type DedupMode } from "./dedup";
import { ClaimError, type ClaimErrorCode } from "./errors";
import { readClaimV2Semantic, commitClaimV2, validateClaimV2Commit } from "./claim-v2-commit";
import { semanticKey } from "./claim-v2-keys";
import { isRegisteredPredicate } from "./predicates";
import { claimReadSql, type ClaimReadScope } from "./read-scope";
import { initClaims } from "./init";
import { sourceRoots } from "./source-roots";

export const RETRIEVAL_SWEEP_LIMIT = 32;

export interface ClaimsIo {
  readonly beforeCommit?: () => void;
  readonly db: Database;
  readonly deny_classes?: readonly EventClass[];
  readonly retrieval?: RetrievalPort;
  readonly vault_path?: string;
  readonly now?: () => string;
  readonly historical_source_write?: object;
  readonly visibility?: ClaimVisibility;
}

export interface InsertClaimInput {
  kind: ClaimKind; target?: string | null; subject?: string | null; predicate?: string | null;
  object?: string | null; polarity?: ClaimPolarity; body: string; frontmatter?: Record<string, FrontmatterValue>;
  provenance: string[]; subjects?: string[]; producer: Producer; model_ref?: string | null; confidence: number;
  sensitivity?: Sensitivity; taint?: ClaimTaint; valid_from?: string; valid_to?: string | null;
  claim_id?: string; intent?: "propose" | "correct"; page_correction_target?: string;
  relay_ceiling?: AuthorityTier; events?: EventFacts[]; world_admission?: WorldAdmission; semantic?: ClaimV2Assertion;
}

export type InsertClaimResult =
  | { outcome: "stored"; claim: Claim; dedup: DedupMode; superseded: { claim_id: string; rule: ConflictRule }[] }
  | { outcome: "duplicate"; claim: Claim; dedup: DedupMode }
  | { outcome: "skipped"; reason: "below_authority"; claim: Claim; dedup: DedupMode }
  | { outcome: "contested"; incoming: Claim; live: Claim; dedup: DedupMode };

export interface LiveClaimProducers { readonly model: number; readonly deterministic: number; readonly owner: number; readonly agent: number }

export interface PreparedClaimInsert {
  readonly db: Database;
  readonly signature: string;
  validate(): void;
  apply(): InsertClaimResult;
}

interface ClaimRow {
  claim_id: string; kind: string; target: string | null; body: string; frontmatter: string;
  provenance: string; subjects: string; producer: string; confidence: number; status: string;
  created_at: string; body_hash: string; subject: string | null; predicate: string | null;
  object: string | null; polarity: string; claim_key: string | null; authority: string;
  sensitivity: string | null; taint: string; model_ref: string | null; valid_from: string;
  valid_to: string | null; asserted_at: string; retracted_at: string | null;
  superseded_by: string | null; receipt_id: string | null; corroboration: number; last_confirmed_at: string | null;
}

interface LoadedEventFact extends EventFacts { sensitivity_hint: string | null }

const nowOf = (io: ClaimsIo): string => io.now?.() ?? new Date().toISOString();
const higherAuthority = (l: AuthorityTier, r: AuthorityTier): AuthorityTier => (AUTHORITY_TIERS[l] >= AUTHORITY_TIERS[r] ? l : r);

export function historicalClaimReplaySignature(input: InsertClaimInput): string {
  if (input.semantic !== undefined || input.world_admission !== undefined) return worldClaimReplaySignature(input);
  return JSON.stringify([
    input.kind, input.target ?? null, input.subject ?? null, input.predicate ?? null, input.object ?? null,
    input.polarity ?? "positive", input.body, input.frontmatter ?? {}, input.provenance, input.subjects ?? [],
    input.producer, input.model_ref ?? null, input.confidence, input.taint ?? "clean", input.sensitivity ?? null,
    input.valid_from ?? null, input.valid_to ?? null, input.intent ?? null,
  ]);
}

function parseJsonObject(raw: string): Record<string, FrontmatterValue> {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new ClaimError("schema_invalid", "frontmatter: stored value is not an object");
  return parsed as Record<string, FrontmatterValue>;
}

function parseStringArray(raw: string, field: string): string[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) throw new ClaimError("schema_invalid", `${field}: stored value is not a string array`);
  return parsed;
}

const rowToClaim = (r: ClaimRow): Claim => ({
  schema: CLAIM_SCHEMA, claim_id: r.claim_id, kind: r.kind as ClaimKind, target: r.target, body: r.body,
  frontmatter: parseJsonObject(r.frontmatter), provenance: parseStringArray(r.provenance, "provenance"),
  subjects: parseStringArray(r.subjects, "subjects"), producer: r.producer as CanonicalProducer,
  confidence: r.confidence, status: r.status as ClaimStatus, created_at: r.created_at, body_hash: r.body_hash,
  subject: r.subject, predicate: r.predicate, object: r.object, polarity: r.polarity as ClaimPolarity,
  claim_key: r.claim_key, authority: r.authority as AuthorityTier, sensitivity: (r.sensitivity ?? "private") as Sensitivity,
  taint: r.taint as ClaimTaint, model_ref: r.model_ref, valid_from: r.valid_from, valid_to: r.valid_to,
  asserted_at: r.asserted_at, retracted_at: r.retracted_at, superseded_by: r.superseded_by, receipt_id: r.receipt_id,
  corroboration: r.corroboration, last_confirmed_at: r.last_confirmed_at,
});

const toConflict = (c: Claim, purged = false): ConflictClaim => ({
  claim_id: c.claim_id, claim_key: c.claim_key, polarity: c.polarity, object: c.object, predicate: c.predicate,
  authority: c.authority, confidence: c.confidence, valid_from: c.valid_from, valid_to: c.valid_to,
  status: c.status, provenance: c.provenance, purged,
});

export function minTimestamp(left: string | null, right: string | null): string | null {
  if (left === null || left === "") return right;
  if (right === null || right === "") return left;
  return compareRfc3339(left, "valid_to", right, "valid_from") <= 0 ? left : right;
}

const isNativeCorrectionEvent = (db: Database, eventId: string): boolean =>
  db.query("SELECT 1 FROM native_owner_evidence WHERE event_id = ? AND origin = 'correction'").get(eventId) !== null;

const countStoredEvents = (db: Database, ids: readonly string[]): number =>
  ids.length === 0 ? 0 : (db.query<{ n: number }, string[]>(`SELECT count(*) AS n FROM events WHERE event_id IN (${placeholders(ids.length)})`).get(...ids)?.n ?? 0);

function resolveProvenance(db: Database, ids: readonly string[]): void {
  if (!tableExists(db, "events")) throw new ClaimError("provenance_unresolved", "events table is missing");
  if (countStoredEvents(db, ids) !== ids.length) throw new ClaimError("provenance_unresolved", "one or more event_ids do not resolve in the ledger");
}

function claimSourceScope(input: InsertClaimInput, denyClasses?: readonly EventClass[]) {
  const canonical = canonicalizeProducer(input.producer);
  return {
    owner: canonical !== "model" && !input.producer.startsWith("agent:"),
    model: canonical === "model",
    purpose: input.intent === "correct" ? ("correction" as const) : ("derive" as const),
    ...(denyClasses === undefined ? {} : { deny_classes: denyClasses }),
  };
}

function checkClaim(cond: boolean, message: string, code: ClaimErrorCode = "schema_invalid"): void {
  if (!cond) throw new ClaimError(code, message);
}

function assertInput(input: InsertClaimInput): void {
  checkClaim(isClaimKind(input.kind), "kind is not a claim kind");
  checkClaim(input.kind !== "purge_review", "purge_review is retained for historical compatibility only");
  checkClaim(typeof input.body === "string", "body must be a string");
  checkClaim(Array.isArray(input.provenance) && input.provenance.length > 0, "provenance must name at least one event_id");
  checkClaim(input.provenance.every((id) => typeof id === "string" && id.length > 0), "provenance entries must be non-empty strings");
  checkClaim(isProducer(input.producer), "producer is invalid");
  checkClaim(typeof input.confidence === "number" && Number.isFinite(input.confidence) && input.confidence >= 0 && input.confidence <= 1, "confidence must be in [0, 1]");
  if (input.predicate !== undefined && input.predicate !== null) {
    checkClaim(isRegisteredPredicate(input.predicate), `predicate ${input.predicate} is not in the registry`, "unknown_predicate");
  }
  checkClaim(input.valid_from === undefined || isRfc3339(input.valid_from), "valid_from must be RFC3339");
  checkClaim(input.valid_to === undefined || input.valid_to === null || isRfc3339(input.valid_to), "valid_to must be RFC3339 or null");
  if (input.world_admission !== undefined || input.semantic !== undefined) {
    const admission = parseWorldAdmission(input.world_admission);
    checkClaim(admission !== null && input.semantic !== undefined && canonicalJson(admission.semantic) === canonicalJson(input.semantic), "world admission needs its matching typed semantic");
  }
}

function preparedWorldCommit(db: Database, input: InsertClaimInput, scope: SourceReadScope, at: string) {
  if (input.world_admission === undefined || input.semantic === undefined) return null;
  validateArtifactClaim(db, input);
  const admission = parseWorldAdmission(input.world_admission);
  checkClaim(admission !== null && canonicalJson(admission.semantic) === canonicalJson(input.semantic), "world admission needs its matching typed semantic");
  const anchors = completeWorldAnchors(input.semantic);
  checkClaim(anchors.length > 0, "world admission needs complete semantic anchors", "provenance_unresolved");
  const supportEventIds = [...new Set(anchors.map((a) => a.event_id))];
  const native = input.intent === "correct" && input.provenance.length === 1 && isNativeCorrectionEvent(db, input.provenance[0]!);
  checkClaim(!native || (supportEventIds.length === 1 && supportEventIds[0] === input.provenance[0]), "native correction support must anchor its correction event", "provenance_unresolved");
  const bindingStmt = db.query<{ source_key: string; content_hash: string }, [string]>(
    "SELECT b.source_key, e.content_hash FROM source_event_bindings b JOIN events e ON e.event_id=b.event_id WHERE b.event_id=?",
  );
  const bindings = supportEventIds.map((id) => bindingStmt.get(id));
  checkClaim(native || !bindings.some((b) => b === null), "world admission needs source-bound provenance", "provenance_unresolved");
  const sourceKey = native ? "native-owner" : bindings[0]!.source_key;
  checkClaim(native || bindings.every((b) => b!.source_key === sourceKey), "world admission support must come from one source");
  const grant = native ? null : inspectSourceGrant(db, sourceKey);
  checkClaim(native || (grant !== null && grant.status === "active"), "world admission source grant is not active", "provenance_unresolved");
  const grounding = admission!.schema === "kizuki.world-admission/v2" ? validateWorldAdmissionProofs(db, admission!, sourceKey, { scope }) : [];
  const hashStmt = native ? db.query<{ content_hash: string }, [string]>("SELECT content_hash FROM events WHERE event_id=?") : null;
  return {
    semantic: input.semantic,
    support: {
      origin: native ? ("native_owner" as const) : ("source" as const),
      source_key: sourceKey, grant_revision: native ? 0 : grant!.revision,
      events: supportEventIds.map((eventId, i) => ({
        event_id: eventId,
        event_content_hash: native ? (hashStmt!.get(eventId)?.content_hash ?? "") : bindings[i]!.content_hash,
      })).concat(grounding),
      anchors,
      admission: { schema: admission!.schema, rendering: admission!.rendering, epistemicKind: admission!.epistemicKind },
      admitted_at: at,
    },
    scope,
    world_admission: admission!,
  };
}

function assignClaimAuthority(input: InsertClaimInput, events: readonly EventFacts[], key: string | null, hasCorroboration: boolean) {
  const authorityBody = input.world_admission?.rendering.body ?? input.body;
  const producer = canonicalizeProducer(input.producer);
  const ownerAttested = events.some((e) => e.taint === "owner" && e.text === authorityBody);
  const intentPart = input.intent === undefined || (input.intent === "correct" && !ownerAttested) ? {} : { intent: input.intent };
  const taint = input.taint ?? "clean";
  return authorityFor(
    { producer: producer === "owner" && !ownerAttested ? "deterministic" : producer, taint, body: authorityBody, provenance: input.provenance, confidence: input.confidence, ...intentPart, claim_key: key },
    events.map((e) => ({ ...e, taint: ownerAttested ? e.taint : ("untrusted" as const) })),
    { producer: input.producer === "owner" && !ownerAttested ? "deterministic" : input.producer, taint, body: authorityBody, provenance: input.provenance, ...intentPart, ...(input.relay_ceiling === undefined ? {} : { relayCeiling: input.relay_ceiling }), hasCorroboration },
  );
}

function acceptedWorldValues(input: InsertClaimInput, events: readonly EventFacts[]) {
  const assigned = assignClaimAuthority(input, events, null, false);
  return {
    authority: assigned.authority, confidence: assigned.confidence,
    epistemicKind: assigned.authority === "model_inference" ? ("model_inference" as const)
      : assigned.authority === "owner_correction" || assigned.authority === "owner_authored" ? ("owner_assertion" as const) : ("observed" as const),
  };
}

const storedTaint = (input: InsertClaimInput, events: readonly EventFacts[]): ClaimTaint =>
  input.world_admission !== undefined && !events.every((e) => e.taint === "owner") ? "quoted" : (input.taint ?? "clean");

function loadEventFacts(db: Database, ids: readonly string[]): LoadedEventFact[] {
  if (ids.length === 0) return [];
  return db.query<EventRow & { is_owner_native: number }, string[]>(
    `SELECT events.*, EXISTS (SELECT 1 FROM native_owner_evidence n WHERE n.event_id = events.event_id AND n.origin = 'correction') AS is_owner_native
       FROM events WHERE event_id IN (${placeholders(ids.length)})`,
  ).all(...ids).map((row) => ({
    event_id: row.event_id, connector_id: row.connector_id, text: row.text,
    origin: validateEventOrigin(db, eventFromRow(row, db)).origin,
    taint: row.is_owner_native === 1 ? "owner" : "untrusted", sensitivity_hint: row.sensitivity_hint,
  }));
}

function insertRow(db: Database, c: Claim, worldTyped = false): void {
  db.query(
    `INSERT INTO claims (claim_id, kind, target, body, frontmatter, provenance, subjects, producer, confidence, status, created_at, body_hash,
      subject, predicate, object, polarity, claim_key, authority, sensitivity, taint, model_ref, valid_from, valid_to, asserted_at,
      retracted_at, superseded_by, receipt_id, corroboration, last_confirmed_at, is_world_typed) VALUES (${placeholders(30)})`,
  ).run(
    c.claim_id, c.kind, c.target, c.body, JSON.stringify(c.frontmatter), JSON.stringify(c.provenance), JSON.stringify(c.subjects),
    c.producer, c.confidence, c.status, c.created_at, c.body_hash, c.subject, c.predicate, c.object, c.polarity, c.claim_key,
    c.authority, c.sensitivity, c.taint, c.model_ref, c.valid_from, c.valid_to, c.asserted_at, c.retracted_at, c.superseded_by,
    c.receipt_id, c.corroboration, c.last_confirmed_at, worldTyped ? 1 : 0,
  );
}

function persistClaim(db: Database, c: Claim): void {
  db.query(
    "UPDATE claims SET confidence = ?, status = ?, retracted_at = ?, superseded_by = ?, valid_to = ?, corroboration = ?, last_confirmed_at = ?, authority = ?, frontmatter = ? WHERE claim_id = ?",
  ).run(c.confidence, c.status, c.retracted_at, c.superseded_by, c.valid_to, c.corroboration, c.last_confirmed_at, c.authority, JSON.stringify(c.frontmatter), c.claim_id);
}

function writeSupersession(db: Database, winner: string, loser: string, rule: ConflictRule, priorValidTo: string | null, at: string): void {
  db.query("INSERT OR REPLACE INTO claim_supersessions (winner, loser, rule, prior_valid_to, receipt_id, at) VALUES (?, ?, ?, ?, ?, ?)").run(winner, loser, rule, priorValidTo, winner, at);
}

function retireClaim(db: Database, loser: Claim, winner: Claim, rule: ConflictRule, at: string): Claim {
  const superseded: Claim = { ...loser, status: "superseded", superseded_by: winner.claim_id, retracted_at: at, valid_to: minTimestamp(loser.valid_to, winner.valid_from) };
  persistClaim(db, superseded);
  writeSupersession(db, winner.claim_id, loser.claim_id, rule, loser.valid_to, at);
  return superseded;
}

function findExact(db: Database, kind: ClaimKind, target: string | null, bodyHash: string, visibility?: ClaimVisibility, outcomeIdentity?: Claim): Claim | null {
  const matchesRow = (row: ClaimRow): Claim | null => {
    const claim = rowToClaim(row);
    if (
      outcomeIdentity !== undefined &&
      (claim.subject !== outcomeIdentity.subject || claim.predicate !== outcomeIdentity.predicate || claim.object !== outcomeIdentity.object ||
        claim.producer !== outcomeIdentity.producer || claim.polarity !== outcomeIdentity.polarity ||
        JSON.stringify([...claim.provenance].sort()) !== JSON.stringify([...outcomeIdentity.provenance].sort()))
    ) return null;
    return (visibility?.canRead(claim) ?? true) ? claim : null;
  };
  const sql = `SELECT * FROM claims WHERE kind = ? AND coalesce(target, '') = ? AND body_hash = ? ${visibility === undefined ? "" : `AND (${visibility.sql})`} ORDER BY created_at, claim_id`;
  const args: (string | number)[] = [kind, target ?? "", bodyHash, ...(visibility?.bindings ?? [])];
  if (visibility === undefined) {
    for (const row of db.query<ClaimRow, (string | number)[]>(sql).all(...args)) { const c = matchesRow(row); if (c !== null) return c; }
    return null;
  }
  const stmt = db.prepare<ClaimRow, (string | number)[]>(sql);
  try {
    for (const row of stmt.iterate(...args)) { const c = matchesRow(row); if (c !== null) return c; }
    return null;
  } finally { stmt.finalize(); }
}

function liveByKey(db: Database, key: string, visibility?: ClaimVisibility): Claim[] {
  return db
    .query<ClaimRow, (string | number)[]>(`SELECT * FROM claims WHERE claim_key = ? AND status = 'live' ${visibility === undefined ? "" : `AND (${visibility.sql})`}`)
    .all(key, ...(visibility?.bindings ?? []))
    .map(rowToClaim)
    .filter((c) => visibility?.canRead(c) ?? true);
}

const structuralMatch = (incoming: Claim, live: Claim): boolean =>
  incoming.claim_key !== null && incoming.claim_key === live.claim_key && incoming.polarity === live.polarity &&
  objectsMatch(incoming.object, live.object) && validityOverlaps(incoming, live);

function corroborate(db: Database, live: Claim, incoming: Claim, at: string): Claim {
  const sensitivity: Sensitivity = stricter(live.sensitivity, incoming.sensitivity);
  const existingEvidence = new Set(live.provenance);
  const previousCount = existingEvidence.size;
  for (const id of incoming.provenance) existingEvidence.add(id);
  if (existingEvidence.size === previousCount) {
    if (sensitivity === live.sensitivity) return live;
    db.query("UPDATE claims SET sensitivity = ? WHERE claim_id = ?").run(sensitivity, live.claim_id);
    return { ...live, sensitivity };
  }
  const known = sourceRoots(db, live.provenance);
  const independent = [...sourceRoots(db, incoming.provenance)].some((root) => !known.has(root));
  const next: Claim = {
    ...live, confidence: Math.max(live.confidence, incoming.confidence), corroboration: live.corroboration + (independent ? 1 : 0),
    authority: higherAuthority(incoming.authority, live.authority), last_confirmed_at: at, sensitivity, provenance: [...existingEvidence],
  };
  persistClaim(db, next);
  db.query("UPDATE claims SET provenance = ?, sensitivity = ? WHERE claim_id = ?").run(JSON.stringify(next.provenance), next.sensitivity, next.claim_id);
  return getClaim(db, live.claim_id) ?? next;
}

const remainingProvenanceCount = (db: Database, claim: Claim): number =>
  !tableExists(db, "events") || claim.provenance.length === 0 ? 0 : countStoredEvents(db, claim.provenance);
const provenanceGone = (db: Database, claim: Claim): boolean => remainingProvenanceCount(db, claim) === 0;

function externalEvidence(db: Database, provenance: readonly string[]): boolean {
  try { requireExternalEvents(db, provenance); return true; }
  catch (error) { if (!(error instanceof SelfOriginError)) throw error; return false; }
}

async function nominateSemantic(io: ClaimsIo, incoming: Pick<Claim, "body" | "subject" | "provenance">, mode: DedupMode): Promise<{ claims: Claim[]; mode: DedupMode }> {
  if (mode !== "full" || io.retrieval === undefined || (await retrievalIsDegraded(io.retrieval))) return { claims: [], mode: "structural-only" };
  requireSourceEvents(io.db, incoming.provenance, { owner: true, purpose: "derive", port: io.retrieval });
  const query: RetrievalQuery = {
    text: incoming.body, mode: "vector", ceiling: "private", limit: 20, deadline_ms: 5_000,
    scope: { kinds: ["claim"], ...(incoming.subject !== null ? { subjects: [incoming.subject] } : {}) },
  };
  const result = await io.retrieval.search(query);
  if (result.space !== FIXTURE_EMBEDDING_SPACE || result.degraded.length > 0) return { claims: [], mode: "structural-only" };
  const nominated: Claim[] = [];
  for (const hit of result.hits) {
    if (hit.kind !== "claim" || hit.score < CLAIM_DEDUP_MIN) continue;
    const candidate = getClaim(io.db, bareRetrievalId(hit.doc_id));
    if (candidate !== null && scoreClaimPair(incoming.body, candidate.body, result.space) >= CLAIM_DEDUP_MIN) nominated.push(candidate);
  }
  return { claims: nominated, mode: "full" };
}

export const claimRetrievalDoc = (c: Claim): RetrievalDoc => ({
  doc_id: retrievalDocId("claim", c.claim_id), kind: "claim", title: c.predicate ?? c.kind, text: c.body,
  sensitivity: c.sensitivity, taint: c.taint, authority: c.authority,
  subjects: c.subject !== null ? [c.subject, ...c.subjects] : c.subjects,
  provenance: c.provenance, occurred_at: c.valid_from, updated_at: c.created_at,
});

export function enqueueClaimRetrieval(db: Database, store: string | undefined, claim: Claim, at: string): string | null {
  if (store === undefined || !tableExists(db, "retrieval_ops")) return null;
  const opId = ulid();
  db.query<never, [string, string, string, string]>("INSERT INTO retrieval_ops (op_id, store, op, doc_id, state, created_at) VALUES (?, ?, 'upsert', ?, 'pending', ?)").run(opId, store, claim.claim_id, at);
  return opId;
}

export function pendingRetrievalOps(db: Database, limit = RETRIEVAL_SWEEP_LIMIT, store?: string, visibility?: ClaimVisibility): { op_id: string; doc_id: string }[] {
  if (!tableExists(db, "retrieval_ops") || limit === 0) return [];
  const storeArg = store ?? null;
  if (visibility !== undefined) {
    const selected: { op_id: string; doc_id: string }[] = [];
    const stmt = db.prepare<{ op_id: string; doc_id: string }, (string | number | null)[]>(
      `SELECT op_id, doc_id FROM retrieval_ops JOIN claims ON claims.claim_id=retrieval_ops.doc_id
        WHERE state='pending' AND (? IS NULL OR store=?) AND (${visibility.sql}) ORDER BY retrieval_ops.created_at, op_id`,
    );
    try {
      for (const op of stmt.iterate(storeArg, storeArg, ...visibility.bindings)) {
        const claim = getClaim(db, op.doc_id);
        if (claim === null || !visibility.canRead(claim)) continue;
        selected.push(op);
        if (limit > 0 && selected.length >= limit) break;
      }
      return selected;
    } finally { stmt.finalize(); }
  }
  return db.query<{ op_id: string; doc_id: string }, [string | null, string | null, number]>(
    "SELECT op_id, doc_id FROM retrieval_ops WHERE state = 'pending' AND (? IS NULL OR store=?) ORDER BY created_at, op_id LIMIT ?",
  ).all(storeArg, storeArg, limit);
}

export function countPendingRetrievalOps(db: Database, store?: string): number {
  if (!tableExists(db, "retrieval_ops")) return 0;
  const s = store ?? null;
  return db.query<{ n: number }, [string | null, string | null]>("SELECT COUNT(*) AS n FROM retrieval_ops WHERE state = 'pending' AND (? IS NULL OR store=?)").get(s, s)?.n ?? 0;
}

const retrievalClaimAllowed = (io: ClaimsIo, claim: Claim): boolean =>
  claim.status === "live" && (io.visibility?.canRead(claim) ?? true) &&
  sourceEventsAllowed(io.db, claim.provenance, { owner: true, purpose: "derive", ...(io.retrieval === undefined ? {} : { port: io.retrieval }) }) &&
  externalEvidence(io.db, claim.provenance);

async function cancelRetrievalOp(io: ClaimsIo, op: { op_id: string; doc_id: string }): Promise<void> {
  if (io.retrieval === undefined) return;
  await io.retrieval.remove([retrievalDocId("claim", op.doc_id)]);
  io.db.query("UPDATE retrieval_ops SET state='cancelled',done_at=? WHERE op_id=?").run(nowOf(io), op.op_id);
}

export async function retryRetrievalOps(io: ClaimsIo, limit = RETRIEVAL_SWEEP_LIMIT): Promise<{ retried: number; pending: number }> {
  if (io.db.inTransaction) throw new Error("retrieval publication requires committed claims");
  if (io.retrieval === undefined || (sourcePolicyEpoch(io.db) > 0 && !isLocalSourcePort(io.retrieval))) {
    return { retried: 0, pending: pendingRetrievalOps(io.db, limit, undefined, io.visibility).length };
  }
  let retried = 0;
  for (const op of pendingRetrievalOps(io.db, limit, io.retrieval.descriptor.id, io.visibility)) {
    try {
      const claim = getClaim(io.db, op.doc_id);
      if (claim === null || !retrievalClaimAllowed(io, claim)) {
        await cancelRetrievalOp(io, op);
      } else {
        recordSourceStoreWrite(io.db, io.retrieval, claim.provenance);
        await io.retrieval.upsert([{ ...claimRetrievalDoc(claim), sensitivity: sourceSensitivity(io.db, claim.provenance, claim.sensitivity) }]);
        const current = getClaim(io.db, op.doc_id);
        if (current === null || !retrievalClaimAllowed(io, current)) await cancelRetrievalOp(io, op);
        else io.db.query("UPDATE retrieval_ops SET state = 'done', done_at = ? WHERE op_id = ?").run(nowOf(io), op.op_id);
      }
      retried += 1;
    } catch { break; }
  }
  return { retried, pending: pendingRetrievalOps(io.db, limit, io.retrieval.descriptor.id, io.visibility).length };
}

export function countClaims(db: Database, opts: { status?: ClaimStatus } = {}): number {
  if (!tableExists(db, "claims")) return 0;
  return opts.status === undefined
    ? (db.query<{ n: number }, []>("SELECT count(*) AS n FROM claims").get()?.n ?? 0)
    : (db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM claims WHERE status = ?").get(opts.status)?.n ?? 0);
}

export function countLiveClaimsByProducer(db: Database): LiveClaimProducers {
  const counts = { model: 0, deterministic: 0, owner: 0, agent: 0 };
  if (!tableExists(db, "claims")) return counts;
  for (const row of db.query<{ producer: string; n: number }, []>("SELECT producer, count(*) AS n FROM claims WHERE status = 'live' GROUP BY producer").all()) {
    if (row.producer === "model" || row.producer === "deterministic" || row.producer === "owner") counts[row.producer] += row.n;
    else if (row.producer.startsWith("agent:")) counts.agent += row.n;
  }
  return counts;
}

const unwrittenLiveWhere = (db: Database): string =>
  `status = 'live' AND receipt_id IS NULL AND kind <> 'purge_review' AND NOT COALESCE((${UNWRITTEN_CAPTURE_NOTE_WHERE}), 0) ${tableExists(db, "claim_v2_semantics") ? "AND NOT EXISTS (SELECT 1 FROM claim_v2_semantics v2 WHERE v2.claim_id=claims.claim_id)" : ""}`;

export function countUnwrittenLiveClaims(db: Database, asOf?: string): number {
  if (!tableExists(db, "claims")) return 0;
  return db.query<{ n: number }, [string]>(`SELECT count(*) AS n FROM claims WHERE ${unwrittenLiveWhere(db)} AND created_at <= ?`).get(asOf ?? "9999-12-31T23:59:59.999Z")?.n ?? 0;
}

export function oldestUnwrittenLiveClaimAt(db: Database): string | null {
  if (!tableExists(db, "claims")) return null;
  return db.query<{ at: string | null }, []>(`SELECT min(created_at) AS at FROM claims WHERE ${unwrittenLiveWhere(db)}`).get()?.at ?? null;
}

export function countWrittenLiveClaims(db: Database): number {
  if (!tableExists(db, "claims")) return 0;
  return db.query<{ n: number }, []>("SELECT count(*) AS n FROM claims WHERE status = 'live' AND receipt_id IS NOT NULL").get()?.n ?? 0;
}

export function listUnwrittenLiveClaims(db: Database, limit = 32, prioritizeExisting = false, retry: { readonly excluded?: readonly string[]; readonly now?: string } = {}): Claim[] {
  if (!tableExists(db, "claims")) return [];
  const bound = Number.isSafeInteger(limit) && limit > 0 ? limit : 32;
  const at = Date.parse(retry.now ?? new Date().toISOString());
  const held = tableExists(db, "canon_claim_retries") && Number.isFinite(at);
  const holdClause = held ? `AND NOT EXISTS (SELECT 1 FROM canon_claim_retries r WHERE r.claim_id=claims.claim_id AND r.attempts>=${CLAIM_RETRY_FAILURES} AND r.last_at_ms<=? AND r.last_at_ms>?)` : "";
  const priority =
    prioritizeExisting && tableExists(db, "page_index")
      ? `CASE WHEN EXISTS (SELECT 1 FROM page_index p WHERE
          p.page_id=claims.target OR p.rel_path=replace(claims.target, ':', '/')||'.md' OR p.rel_path='auto/'||replace(claims.target, ':', '/')||'.md' OR
          p.subject_key=claims.subject OR p.page_id IN (SELECT page_id FROM claim_bindings WHERE claim_key=claims.claim_key))
          OR EXISTS (SELECT 1 FROM claim_supersessions s JOIN claims loser ON loser.claim_id=s.loser WHERE s.winner=claims.claim_id AND loser.receipt_id IS NOT NULL)
        THEN 0 ELSE 1 END,`
      : "";
  return db
    .query<ClaimRow, (string | number)[]>(
      `SELECT * FROM claims WHERE ${unwrittenLiveWhere(db)} AND claim_id NOT IN (SELECT value FROM json_each(?)) ${holdClause} ORDER BY ${priority} created_at, claim_id LIMIT ?`,
    )
    .all(JSON.stringify(retry.excluded ?? []), ...(held ? [at, at - CLAIM_RETRY_MS] : []), bound)
    .map(rowToClaim);
}

export function reviveUncontestedSkipped(db: Database): number {
  return db.transaction(() => {
    assertPositiveAuthorityMutationAllowed(db);
    initClaims(db);
    return db.query<{ claim_id: string }, []>(
      `UPDATE claims SET status = 'live' WHERE status = 'skipped' AND retracted_at IS NULL AND superseded_by IS NULL
        AND (claim_key IS NULL OR claim_key NOT IN (SELECT claim_key FROM claims WHERE status = 'live' AND claim_key IS NOT NULL)) RETURNING claim_id`,
    ).all().length;
  }).immediate();
}

export function getClaim(db: Database, claimId: string): Claim | null {
  if (!tableExists(db, "claims")) return null;
  const row = db.query<ClaimRow, [string]>("SELECT * FROM claims WHERE claim_id = ?").get(claimId);
  return row === null ? null : rowToClaim(row);
}

/** The serving checks need neither bodies nor object values to count claims.
 * Preserve SQL scope before materialization, raw labels and all residual checks.
 * These records cannot be published or used as full claims. */
export type ClaimReadFacts = Pick<Claim, "claim_id" | "frontmatter" | "subjects" | "subject" |
  "valid_from" | "taint" | "authority" | "status" | "confidence" | "provenance" |
  "retracted_at" | "superseded_by"> & { sensitivity: string | null };

export function* liveClaimFacts(db: Database, scope: ClaimReadScope): Generator<ClaimReadFacts> {
  if (!tableExists(db, "claims")) return;
  const permitted = claimReadSql(db, scope, "claims", true);
  const statement = db.prepare<Pick<ClaimRow, keyof ClaimReadFacts>, (string | number)[]>(
    `SELECT claim_id, frontmatter, subjects, subject, valid_from, taint, authority,
            status, confidence, provenance, retracted_at, superseded_by, sensitivity
       FROM claims WHERE status = 'live' AND (${permitted.sql})
       ORDER BY created_at, claim_id`,
  );
  try {
    for (const row of statement.iterate(...permitted.bindings)) {
      yield {
        ...row,
        status: row.status as ClaimStatus,
        authority: row.authority as AuthorityTier,
        taint: row.taint as ClaimTaint,
        frontmatter: parseJsonObject(row.frontmatter),
        subjects: parseStringArray(row.subjects, "subjects"),
        provenance: parseStringArray(row.provenance, "provenance"),
      };
    }
  } finally { statement.finalize(); }
}

export function listClaims(
  db: Database,
  opts: { status?: ClaimStatus; claim_key?: string; subject?: string; keyed?: boolean; limit?: number; filter?: (claim: Claim) => boolean; visibility?: ClaimVisibility; scope?: ClaimReadScope } = {},
): Claim[] {
  if (!tableExists(db, "claims")) return [];
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (opts.status !== undefined) { clauses.push("status = ?"); params.push(opts.status); }
  if (opts.claim_key !== undefined) { clauses.push("claim_key = ?"); params.push(opts.claim_key); }
  if (opts.subject !== undefined) { clauses.push("subject = ?"); params.push(opts.subject); }
  if (opts.keyed === true) clauses.push("claim_key IS NOT NULL");
  if (opts.visibility !== undefined) { clauses.push(`(${opts.visibility.sql})`); params.push(...opts.visibility.bindings); }
  const filter = opts.visibility === undefined ? opts.filter : (claim: Claim) => opts.visibility!.canRead(claim) && (opts.filter?.(claim) ?? true);
  if (opts.scope !== undefined) {
    const permitted = claimReadSql(db, opts.scope);
    clauses.push(permitted.sql);
    params.push(...permitted.bindings);
  }
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
  const limit = opts.limit ?? 200;
  if (filter !== undefined) {
    if (!Number.isSafeInteger(limit)) throw new TypeError("claim limit must be a safe integer");
    if (limit === 0) return [];
    const selected: Claim[] = [];
    const stmt = db.prepare<ClaimRow, (string | number)[]>(`SELECT * FROM claims${where} ORDER BY created_at, claim_id`);
    try {
      for (const row of stmt.iterate(...params)) {
        const claim = rowToClaim(row);
        if (!filter(claim)) continue;
        selected.push(claim);
        if (limit > 0 && selected.length >= limit) break;
      }
      return selected;
    } finally { stmt.finalize(); }
  }
  return db.query<ClaimRow, (string | number)[]>(`SELECT * FROM claims${where} ORDER BY created_at, claim_id LIMIT ?`).all(...params, limit).map(rowToClaim);
}

export const listSupersessions = (db: Database): { winner: string; loser: string; rule: string }[] =>
  tableExists(db, "claim_supersessions")
    ? db.query<{ winner: string; loser: string; rule: string }, []>("SELECT winner, loser, rule FROM claim_supersessions ORDER BY at, winner, loser").all()
    : [];

export const supersessionsForReceipt = (db: Database, receiptId: string): { winner: string; loser: string; prior_valid_to: string | null; rule: string }[] =>
  tableExists(db, "claim_supersessions")
    ? db.query<{ winner: string; loser: string; prior_valid_to: string | null; rule: string }, [string]>("SELECT winner, loser, prior_valid_to, rule FROM claim_supersessions WHERE receipt_id = ? ORDER BY at, loser").all(receiptId)
    : [];

export function skipUnwrittenClaim(db: Database, claimId: string, at: string): boolean {
  return db.transaction(() => {
    assertPositiveAuthorityMutationAllowed(db);
    const skipped = db.query<{ claim_id: string }, [string, string]>("UPDATE claims SET status = 'skipped', retracted_at = ? WHERE claim_id = ? AND status = 'live' AND receipt_id IS NULL RETURNING claim_id").get(at, claimId) !== null;
    if (skipped) db.query("UPDATE proposals SET status = 'withdrawn' WHERE proposal_id = ? AND status = 'pending'").run(claimId);
    return skipped;
  }).immediate();
}

function mutateClaim(db: Database, claimId: string, patch: Partial<Claim>): void {
  db.transaction(() => {
    assertPositiveAuthorityMutationAllowed(db);
    const claim = getClaim(db, claimId);
    if (claim !== null) persistClaim(db, { ...claim, ...patch });
  }).immediate();
}

export const markClaimReverted = (db: Database, claimId: string, at: string): void =>
  mutateClaim(db, claimId, { status: "reverted", retracted_at: at });
export const reinstateClaim = (db: Database, claimId: string, priorValidTo: string | null): void =>
  mutateClaim(db, claimId, { status: "live", superseded_by: null, retracted_at: null, valid_to: priorValidTo });
export const resupersedeClaim = (db: Database, claimId: string, winnerId: string, at: string, validTo: string | null): void =>
  mutateClaim(db, claimId, { status: "superseded", superseded_by: winnerId, retracted_at: at, valid_to: validTo });

export function supersedeLiveGroup(db: Database, winner: Claim, at: string, visibility?: ClaimVisibility, pageTarget?: Claim): { claim_id: string; claim_key: string; rule: "R5" }[] {
  return db.transaction(() => {
    assertPositiveAuthorityMutationAllowed(db);
    if (winner.claim_key === null) return [];
    const candidates = liveByKey(db, winner.claim_key, visibility);
    if (pageTarget !== undefined && isSourcePageClaim(db, pageTarget)) {
      const targetSource = pageSource(db, pageTarget);
      candidates.push(
        ...liveByKey(db, pageClaimKey(pageTarget.frontmatter["x-connector"] as string, pageTarget.frontmatter["x-source-record-id"] as string), visibility).filter(
          (c) => pageSource(db, c) === targetSource,
        ),
      );
    }
    const live = [...new Map(candidates.map((c) => [c.claim_id, c])).values()].filter((c) => c.claim_id !== winner.claim_id);
    if (pageTarget !== undefined && live.some((c) => AUTHORITY_TIERS[c.authority] > AUTHORITY_TIERS[winner.authority])) {
      throw new ClaimError("schema_invalid", "source page correction is below stored authority");
    }
    return live.map((loser) => {
      retireClaim(db, loser, winner, "R5", at);
      return { claim_id: loser.claim_id, claim_key: loser.claim_key ?? winner.claim_key!, rule: "R5" as const };
    });
  }).immediate();
}

function pageSource(db: Database, claim: Claim): string | null | undefined {
  const sourceStmt = db.query<{ source_key: string }, [string]>("SELECT source_key FROM source_event_bindings WHERE event_id = ?");
  const sources = claim.provenance.filter((id) => !isNativeCorrectionEvent(db, id)).map((id) => sourceStmt.get(id)?.source_key ?? null);
  return sources.length > 0 && new Set(sources).size === 1 ? sources[0] : undefined;
}

export function isSourcePageClaim(db: Database, claim: Claim): boolean {
  const connector = claim.frontmatter["x-connector"];
  const record = claim.frontmatter["x-source-record-id"];
  if (
    claim.claim_key === null || typeof connector !== "string" || typeof record !== "string" ||
    !((claim.producer === "deterministic" && claim.authority === "connector_evidence") || claim.authority === "owner_correction" ||
      (claim.authority === "owner_authored" && claim.provenance.some((id) => isNativeCorrectionEvent(db, id))))
  ) return false;
  const source = pageSource(db, claim);
  return source !== undefined && (claim.claim_key === pageClaimKey(connector, record, source ?? undefined) || claim.claim_key === pageClaimKey(connector, record));
}

export function supersedePageRevisions(db: Database, winnerId: string, at: string): void {
  if (!db.inTransaction) throw new Error("page supersession requires the claim transaction");
  assertPositiveAuthorityMutationAllowed(db);
  const winner = getClaim(db, winnerId);
  if (winner === null || winner.status !== "live" || winner.authority !== "connector_evidence" || !isSourcePageClaim(db, winner)) return;
  const pending = tableExists(db, "canon_write_intents") ? readCanonWriteIntent(db) : null;
  const guarded = new Set(pending?.admission.claims.map((c) => c.id));
  if (guarded.has(winnerId) || !sourceEventsAllowed(db, winner.provenance, { owner: true, purpose: "derive" })) return;
  const connector = winner.frontmatter["x-connector"] as string;
  const record = winner.frontmatter["x-source-record-id"] as string;
  const source = pageSource(db, winner);
  const eligibleOlder = `(status = 'live' OR (status = 'skipped' AND claim_key IS NULL AND retracted_at IS NULL AND superseded_by IS NULL))
    AND claim_id <> ? AND kind IN ('entity', 'claim') AND (authority <> 'connector_evidence' OR rowid < (SELECT rowid FROM claims WHERE claim_id = ?))`;
  const keyed = db.query<ClaimRow, [string, string, string, string]>(`SELECT * FROM claims WHERE ${eligibleOlder} AND claim_key IN (?, ?)`).all(winner.claim_id, winner.claim_id, winner.claim_key!, pageClaimKey(connector, record));
  // Unary + removes TEXT affinity so SQLite seeks claims_legacy_source_event.
  const legacy = db.query<ClaimRow, Array<string | number>>(
    `SELECT * FROM claims INDEXED BY claims_legacy_source_event WHERE ${eligibleOlder}
      AND claim_key IS NULL AND producer = 'deterministic' AND authority = 'connector_evidence'
      AND json_extract(provenance, '$[0]') IN (SELECT +event_id FROM events WHERE connector_id = ? AND source_record_id = ?)
      AND json_extract(frontmatter, '$."x-connector"') = ?
      AND (json_extract(frontmatter, '$."x-source-record-id"') = ?
        OR (? = 1 AND kind = 'claim' AND json_extract(frontmatter, '$."x-source-record-id"') IS NULL AND json_extract(frontmatter, '$."x-capture-kind"') = 'file'))
      AND NOT EXISTS (SELECT 1 FROM json_each(claims.provenance) p LEFT JOIN events e ON e.event_id = p.value WHERE e.event_id IS NULL OR e.connector_id <> ? OR e.source_record_id <> ?)`,
  ).all(winner.claim_id, winner.claim_id, connector, record, connector, record, winner.frontmatter["x-capture-kind"] === "file" ? 1 : 0, connector, record);
  const older = [...keyed, ...legacy].map(rowToClaim).filter((loser) => pageSource(db, loser) === source);
  if (older.some((loser) => AUTHORITY_TIERS[loser.authority] > AUTHORITY_TIERS[winner.authority])) { skipUnwrittenClaim(db, winner.claim_id, at); return; }
  const predStmt = db.query<{ loser: string; prior_valid_to: string | null }, [string]>("SELECT loser, prior_valid_to FROM claim_supersessions WHERE winner = ?");
  const withdrawProposal = db.query("UPDATE proposals SET status = 'withdrawn' WHERE proposal_id = ? AND status = 'pending'");
  for (const loser of older) {
    if (guarded.has(loser.claim_id)) continue;
    if (loser.receipt_id === null) {
      for (const pred of predStmt.all(loser.claim_id)) {
        const prior = getClaim(db, pred.loser);
        if (prior === null || guarded.has(prior.claim_id) || prior.receipt_id === null || prior.status !== "superseded" || prior.superseded_by !== loser.claim_id) continue;
        persistClaim(db, { ...prior, superseded_by: winner.claim_id });
        writeSupersession(db, winner.claim_id, prior.claim_id, "R3", pred.prior_valid_to, at);
      }
    }
    retireClaim(db, loser, winner, "R3", at);
    withdrawProposal.run(loser.claim_id);
  }
}

function finalizeExactSupersession(io: Pick<ClaimsIo, "db" | "retrieval">, winner: Claim, loser: Claim, at: string): void {
  const superseded = retireClaim(io.db, loser, winner, "R5", at);
  const { retrieval } = io;
  const allowed = sourcePolicyEpoch(io.db) === 0 || (retrieval !== undefined && isLocalSourcePort(retrieval) && sourceEventsAllowed(io.db, superseded.provenance, { owner: true, purpose: "correction", port: retrieval }));
  enqueueClaimRetrieval(io.db, allowed ? retrieval?.descriptor.id : undefined, superseded, at);
}

export const supersedeExactClaim = (io: Pick<ClaimsIo, "db" | "retrieval">, winner: Claim, loserId: string, at: string): void =>
  supersedeExactLegacyClaim(io, winner, loserId, null, at);
export const supersedeExactKeyedClaim = (io: Pick<ClaimsIo, "db" | "retrieval">, winner: Claim, loserId: string, expectedKey: string, at: string): void =>
  supersedeExactLegacyClaim(io, winner, loserId, expectedKey, at);

function supersedeExactLegacyClaim(io: Pick<ClaimsIo, "db" | "retrieval">, winner: Claim, loserId: string, expectedKey: string | null, at: string): void {
  const { db } = io;
  checkClaim(db.inTransaction, "exact supersession requires the claim transaction");
  assertPositiveAuthorityMutationAllowed(db);
  const loser = getClaim(db, loserId);
  checkClaim(
    loser !== null && loser.status === "live" && loser.claim_key === expectedKey &&
      (expectedKey === null || (loser.subject === winner.subject && loser.predicate === winner.predicate && AUTHORITY_TIERS[winner.authority] >= AUTHORITY_TIERS[loser.authority])) &&
      winner.status === "live" && winner.claim_id !== loserId,
    "exact correction target changed",
  );
  finalizeExactSupersession(io, winner, loser!, at);
}

export function supersedeExactWorldClaim(io: Pick<ClaimsIo, "db" | "retrieval">, winner: Claim, loserId: string, at: string): void {
  const { db } = io;
  checkClaim(db.inTransaction, "typed supersession requires the claim transaction");
  assertPositiveAuthorityMutationAllowed(db);
  const loser = getClaim(db, loserId);
  const prior = readClaimV2Semantic(db, loserId);
  const next = readClaimV2Semantic(db, winner.claim_id);
  checkClaim(
    loser !== null && loser.status === "live" && winner.status === "live" && winner.authority === "owner_correction" &&
      prior !== null && next !== null && prior.schema === "kizuki.claim-meaning/v1" && next.schema === "kizuki.claim-meaning/v1" &&
      prior.discriminator === "assertion" && next.discriminator === "assertion" && prior.predicate === next.predicate &&
      canonicalJson(prior.subject) === canonicalJson(next.subject) && winner.claim_id !== loserId,
    "typed correction target changed",
  );
  finalizeExactSupersession(io, winner, loser!, at);
}

export function markClaimsPurged(db: Database): string[] {
  if (!tableExists(db, "claims")) return [];
  const purged: string[] = [];
  const at = new Date().toISOString();
  for (const claim of listClaims(db, { status: "live" })) {
    if (!provenanceGone(db, claim)) continue;
    persistClaim(db, { ...claim, status: "purged", retracted_at: at });
    purged.push(claim.claim_id);
  }
  return purged;
}

export function markClaimsAfterPurge(db: Database, at: string): { purged: string[]; reduced: string[] } {
  if (!tableExists(db, "claims")) return { purged: [], reduced: [] };
  const purged: string[] = [];
  const reduced: string[] = [];
  let after: string | null = null;
  for (;;) {
    const rows = db.query<ClaimRow, string[]>(
      `SELECT * FROM claims WHERE status IN ('live', 'provenance_reduced') ${after === null ? "" : "AND claim_id > ?"} ORDER BY claim_id LIMIT 500`,
    ).all(...(after === null ? [] : [after]));
    if (rows.length === 0) break;
    after = rows[rows.length - 1]!.claim_id;
    for (const row of rows) {
      const claim = rowToClaim(row);
      const remaining = remainingProvenanceCount(db, claim);
      if (remaining === 0) { persistClaim(db, { ...claim, status: "purged", retracted_at: at }); purged.push(claim.claim_id); }
      else if (remaining < claim.provenance.length && claim.status === "live") { persistClaim(db, { ...claim, status: "provenance_reduced" }); reduced.push(claim.claim_id); }
    }
  }
  return { purged, reduced };
}

function requireIncomingClaimOrigin(io: ClaimsIo, input: InsertClaimInput): boolean {
  const proposal = { ...input, frontmatter: input.frontmatter ?? {} };
  if (requiresSourceTombstoneBinding(io.db, proposal)) {
    requireSourceTombstoneProposal(io.db, proposal, io.vault_path === undefined ? undefined : { vault_path: io.vault_path });
    return true;
  }
  requireExternalEvents(io.db, input.provenance);
  return false;
}

function checkClaimPreconditions(io: ClaimsIo, input: InsertClaimInput, scope: SourceReadScope, historical: boolean): void {
  if (!historical) requireSourceEvents(io.db, input.provenance, scope);
  resolveProvenance(io.db, input.provenance);
  requireIncomingClaimOrigin(io, input);
}

export async function prepareClaimInsert(io: ClaimsIo, input: InsertClaimInput): Promise<PreparedClaimInsert> {
  input = structuredClone(input);
  assertInput(input);
  if (input.world_admission !== undefined) {
    checkClaim(parseWorldAdmission(input.world_admission) !== null, "world admission is invalid");
    checkClaim(tableColumns(io.db, "claims").includes("is_world_typed"), "world admission requires ledger migration 32", "migration_required");
    input = { ...input, body: "", frontmatter: {}, subject: null, predicate: null, object: null, subjects: [] };
  }
  io = { ...io };
  const scope = claimSourceScope(input);
  const signature = historicalClaimReplaySignature(input);
  const historical = historicalSourceWriteAllowed(io.historical_source_write, io.db, input.provenance, signature);
  checkClaimPreconditions(io, input, scope, historical);
  if (sourcePolicyEpoch(io.db) > 0 && (!isLocalSourcePort(io.retrieval) || !sourceEventsAllowed(io.db, input.provenance, { ...scope, ...(io.retrieval === undefined ? {} : { port: io.retrieval }) }))) {
    const { retrieval: _retrieval, ...local } = io;
    io = local;
  }
  let mode: DedupMode = io.visibility === undefined && input.world_admission === undefined ? retrievalDedupMode(io.retrieval) : "structural-only";
  if (mode === "full" && (await retrievalIsDegraded(io.retrieval))) mode = "structural-only";
  const nomination = await nominateSemantic(io, { body: input.body, subject: input.subject ?? input.subjects?.[0] ?? null, provenance: input.provenance }, mode);
  mode = nomination.mode;
  const nomineeIds = nomination.claims.map((c) => c.claim_id);
  return {
    db: io.db,
    signature,
    validate() {
      if (!io.db.inTransaction) throw new Error("prepared claim requires a transaction");
      assertPositiveAuthorityMutationAllowed(io.db);
      checkClaimPreconditions(io, input, scope, historical);
      const world = preparedWorldCommit(io.db, input, scope, nowOf(io));
      if (world !== null) {
        const accepted = acceptedWorldValues(input, loadEventFacts(io.db, input.provenance));
        validateClaimV2Commit(io.db, "validation-only", accepted, { ...world, accepted_world: accepted });
      }
    },
    apply() {
      if (!io.db.inTransaction) throw new Error("prepared claim requires a transaction");
      io.beforeCommit?.();
      assertPositiveAuthorityMutationAllowed(io.db);
      const world = preparedWorldCommit(io.db, input, scope, nowOf(io));
      const existing = world === null ? null : io.db.query<{ claim_id: string }, [string]>("SELECT claim_id FROM claim_v2_semantics WHERE semantic_key=?").get(semanticKey(world.semantic));
      const existingClaim = existing === null ? null : getClaim(io.db, existing.claim_id);
      checkClaim(existing === null || existingClaim !== null, "world semantic parent is missing");
      const loadedOut: { events?: LoadedEventFact[] } = {};
      const result = applyClaimInsert(io, input, mode, nomineeIds, existingClaim, loadedOut);
      if (world !== null && result.outcome !== "skipped") {
        commitClaimV2(io.db, result.outcome === "contested" ? result.incoming.claim_id : result.claim.claim_id, {
          ...world,
          scope: { ...world.scope, ...(io.deny_classes === undefined ? {} : { deny_classes: io.deny_classes }) },
          ...(io.visibility === undefined ? {} : { visibility: io.visibility }),
          accepted_world: acceptedWorldValues(input, loadedOut.events ?? loadEventFacts(io.db, input.provenance)),
        });
      }
      return result;
    },
  };
}

function applyClaimInsert(
  io: ClaimsIo,
  input: InsertClaimInput,
  mode: DedupMode,
  semanticNomineeIds: readonly string[],
  worldSemanticMatch: Claim | null = null,
  loadedOut?: { events?: LoadedEventFact[] },
): InsertClaimResult {
  const at = nowOf(io);
  const sourceScope = claimSourceScope(input, io.deny_classes);
  const historicalSignature = historicalClaimReplaySignature(input);
  const historicalInputAllowed = (): boolean => historicalSourceWriteAllowed(io.historical_source_write, io.db, input.provenance, historicalSignature);
  if (!historicalInputAllowed() && !sourceEventsAllowed(io.db, input.provenance, sourceScope)) requireSourceEvents(io.db, input.provenance, sourceScope);
  resolveProvenance(io.db, input.provenance);
  const producer = canonicalizeProducer(input.producer);
  const sourceControl = requireIncomingClaimOrigin(io, input);
  const subject = input.subject ?? input.subjects?.[0] ?? null;
  const predicate = input.predicate ?? null;
  const object = input.object ?? null;
  const polarity = input.polarity ?? "positive";
  let key = subject !== null && predicate !== null ? claimKey(subject, predicate) : null;
  if (input.page_correction_target !== undefined) {
    const target = getClaim(io.db, input.page_correction_target);
    checkClaim(
      input.intent === "correct" && target !== null && target.status === "live" && isSourcePageClaim(io.db, target) && target.provenance.every((id) => input.provenance.includes(id)),
      "source page correction target changed",
    );
    requireSourceEvents(io.db, target!.provenance, sourceScope);
    key = pageClaimKey(target!.frontmatter["x-connector"] as string, target!.frontmatter["x-source-record-id"] as string, pageSource(io.db, target!) ?? undefined);
  }
  const events = loadEventFacts(io.db, input.provenance);
  if (loadedOut !== undefined) loadedOut.events = events;
  const incomingConnectors = new Set(events.map((e) => e.connector_id));
  const incomingWindow = { valid_from: input.valid_from ?? at, valid_to: input.valid_to ?? null };
  const liveForKey = key === null ? [] : liveByKey(io.db, key, io.visibility);
  const readableLive = (live: Claim): boolean => sourceEventsAllowed(io.db, live.provenance, sourceScope) && externalEvidence(io.db, live.provenance);
  const hasCorroboration =
    key !== null &&
    liveForKey.some((live) => readableLive(live) && live.polarity === polarity && objectsMatch(live.object, object) && validityOverlaps(incomingWindow, live) && loadEventFacts(io.db, live.provenance).some((f) => !incomingConnectors.has(f.connector_id)));
  const assigned = sourceControl ? { authority: "connector_evidence" as const, confidence: 1, relayed_by: null } : assignClaimAuthority(input, events, key, hasCorroboration);
  const claim: Claim = {
    schema: CLAIM_SCHEMA, claim_id: input.claim_id ?? ulid(), kind: input.kind, target: input.target ?? null,
    subject, predicate, object, polarity, claim_key: key, body: input.body,
    frontmatter: { ...(input.frontmatter ?? {}), ...(assigned.relayed_by === null ? {} : { "x-relayed-by": assigned.relayed_by }) },
    provenance: [...input.provenance], subjects: [...(input.subjects ?? (subject !== null ? [subject] : []))],
    producer, model_ref: input.model_ref ?? null, authority: assigned.authority, confidence: assigned.confidence,
    sensitivity: labelClaimSensitivity(io.db, {
      events, event_hints: events.map((e) => e.sensitivity_hint),
      ...(input.sensitivity === undefined ? {} : input.intent === "correct" ? { owner_label: input.sensitivity, owner_override: true } : { model_label: input.sensitivity }),
    }).sensitivity,
    taint: storedTaint(input, events), valid_from: input.valid_from ?? at, valid_to: input.valid_to ?? null,
    asserted_at: at, retracted_at: null, status: "live", superseded_by: null, receipt_id: null,
    body_hash: hashBody(input.body), created_at: at, corroboration: 1, last_confirmed_at: at,
  };
  claim.sensitivity = sourceSensitivity(io.db, claim.provenance, claim.sensitivity);
  if (worldSemanticMatch !== null) return { outcome: "duplicate", claim: worldSemanticMatch, dedup: mode };

  const outcomeEvidence = OUTCOME_PREDICATES.includes(claim.predicate as (typeof OUTCOME_PREDICATES)[number]);
  const exact = input.world_admission === undefined ? findExact(io.db, claim.kind, claim.target, claim.body_hash, io.visibility, outcomeEvidence ? claim : undefined) : null;
  if (exact !== null && sourceControl) {
    requireSourceTombstoneProposal(io.db, exact, io.vault_path === undefined ? undefined : { vault_path: io.vault_path });
    return { outcome: "duplicate", claim: exact, dedup: mode };
  }
  if (
    exact !== null &&
    (input.page_correction_target === undefined || (exact.status === "live" && exact.claim_key === key && exact.authority === "owner_correction")) &&
    externalEvidence(io.db, exact.provenance) &&
    (sourceEventsAllowed(io.db, exact.provenance, sourceScope) || (historicalInputAllowed() && exact.model_ref === (input.model_ref ?? null) && JSON.stringify(exact.provenance) === JSON.stringify(input.provenance)))
  ) {
    const sensitivity = stricter(exact.sensitivity, claim.sensitivity);
    if (sensitivity !== exact.sensitivity) {
      io.db.query("UPDATE claims SET sensitivity = ? WHERE claim_id = ?").run(sensitivity, exact.claim_id);
      const relabeled = { ...exact, sensitivity };
      enqueueClaimRetrieval(io.db, io.retrieval?.descriptor.id, relabeled, at);
      return { outcome: "duplicate", claim: relabeled, dedup: mode };
    }
    return { outcome: "duplicate", claim: exact, dedup: mode };
  }

  const structuralCandidates = [
    ...liveForKey,
    ...semanticNomineeIds.map((id) => getClaim(io.db, id)).filter((c): c is Claim => c !== null && c.status === "live" && (io.visibility?.canRead(c) ?? true)),
  ];
  const structural = structuralCandidates.find((live) => !outcomeEvidence && input.page_correction_target === undefined && readableLive(live) && structuralMatch(claim, live));
  if (structural !== undefined) {
    const confirmed = corroborate(io.db, structural, claim, at);
    if (confirmed !== structural) enqueueClaimRetrieval(io.db, io.retrieval?.descriptor.id, confirmed, at);
    return { outcome: "duplicate", claim: confirmed, dedup: mode };
  }

  const resolutions = liveForKey
    .filter((live) => readableLive(live) && claimsConflict(toConflict(claim), toConflict(live, provenanceGone(io.db, live))))
    .map((live) => {
      const purged = provenanceGone(io.db, live);
      return { live, purged, resolution: resolveConflict(toConflict(claim), toConflict(purged ? { ...live, status: "purged" } : live, purged)) };
    });
  const incomingStatus: ClaimStatus = resolutions.some(({ resolution }) => resolution.action === "skip" || (resolution.action === "supersede" && resolution.winner === "live")) ? "skipped" : "live";
  const superseded: { claim_id: string; rule: ConflictRule }[] = [];
  let contestedAgainst: Claim | null = null;
  if (incomingStatus === "live") {
    for (const { live, purged, resolution } of resolutions) {
      if (purged && live.status !== "purged") persistClaim(io.db, { ...live, status: "purged", retracted_at: at });
      if (resolution.action === "contested") { contestedAgainst = live; continue; }
      if (resolution.action === "supersede" && resolution.winner === "incoming") {
        retireClaim(io.db, live, claim, resolution.rule, at);
        enqueueClaimRetrieval(io.db, io.retrieval?.descriptor.id, live, at);
        superseded.push({ claim_id: live.claim_id, rule: resolution.rule });
      }
    }
  }
  const stored: Claim = { ...claim, status: incomingStatus };
  insertRow(io.db, stored, input.world_admission !== undefined);
  if (incomingStatus === "skipped") return { outcome: "skipped", reason: "below_authority", claim: stored, dedup: mode };
  enqueueClaimRetrieval(io.db, io.retrieval?.descriptor.id, stored, at);
  if (contestedAgainst !== null) return { outcome: "contested", incoming: stored, live: contestedAgainst, dedup: mode };
  return { outcome: "stored", claim: stored, dedup: mode, superseded };
}

export async function insertClaim(io: ClaimsIo, input: InsertClaimInput): Promise<InsertClaimResult> {
  if (io.db.inTransaction) throw new Error("claim insertion requires a top-level transaction");
  initClaims(io.db);
  const prepared = await prepareClaimInsert(io, input);
  if (io.db.inTransaction) throw new Error("claim insertion requires a top-level transaction");
  const result = io.db.transaction(() => prepared.apply()).immediate();
  await retryRetrievalOps(io);
  return result;
}

export async function semanticDuplicates(io: ClaimsIo, incoming: Claim): Promise<Claim[]> {
  if (sourcePolicyEpoch(io.db) > 0 && !isLocalSourcePort(io.retrieval)) return [];
  requireSourceEvents(io.db, incoming.provenance, { owner: true, purpose: "derive", ...(io.retrieval === undefined ? {} : { port: io.retrieval }) });
  const nominated = await nominateSemantic(io, incoming, retrievalDedupMode(io.retrieval));
  return nominated.claims.filter(
    (c) => incoming.claim_key !== null && c.claim_key === incoming.claim_key && sourceEventsAllowed(io.db, c.provenance, { owner: true, purpose: "derive" }) && externalEvidence(io.db, c.provenance),
  );
}

export { normalizeObject };
