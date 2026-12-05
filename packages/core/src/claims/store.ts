import { assertPositiveAuthorityMutationAllowed } from "../canon/positive-authority";
import { validateWorldAdmissionProofs } from "./world-grounding";
import { OUTCOME_PREDICATES } from "../contracts/outcome-card";
import { validateArtifactClaim } from "../world/artifact-binding";
import type { ClaimVisibility } from "./visibility";
import { CLAIM_RETRY_FAILURES, CLAIM_RETRY_MS } from "../ledger/canon-claim-retry-schema";
import { UNWRITTEN_CAPTURE_NOTE_WHERE } from "./capture-fanout";
import { pageClaimKey } from "./hash";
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
import type {
  AuthorityTier,
  CanonicalProducer,
  Claim,
  ClaimKind,
  ClaimPolarity,
  ClaimStatus,
  ClaimTaint,
  FrontmatterValue,
  Producer,
} from "../contracts/proposal";
import { AUTHORITY_TIERS, CLAIM_SCHEMA, canonicalizeProducer, isClaimKind, isProducer } from "../contracts/proposal";
import { tableColumns, tableExists } from "../ledger/schema";
import { labelClaimSensitivity } from "../sensitivity/store";
import { stricter } from "../sensitivity/resolve";
import { isRfc3339 } from "../util/time";
import { canonicalJson } from "../util/hash";
import { ulid } from "../util/ulid";
import {
  authorityFor,
  type EventFacts,
} from "./authority";
import {
  claimsConflict,
  resolveConflict,
  validityOverlaps,
  type ConflictClaim,
  type ConflictRule,
} from "./conflict";
import {
  CLAIM_DEDUP_MIN,
  FIXTURE_EMBEDDING_SPACE,
  retrievalDedupMode,
  retrievalIsDegraded,
  scoreClaimPair,
  type DedupMode,
} from "./dedup";
import { ClaimError } from "./errors";
import { readClaimV2Semantic, commitClaimV2, validateClaimV2Commit } from "./claim-v2-commit";
import { semanticKey } from "./claim-v2-keys";
import { claimKey, hashBody, normalizeObject, objectsMatch } from "./hash";
import { isRegisteredPredicate } from "./predicates";
import { claimReadSql, type ClaimReadScope } from "./read-scope";
import { initClaims } from "./init";
import { sourceRoots } from "./source-roots";

/** One sweep never walks the whole backlog: the next pass takes the rest. */
export const RETRIEVAL_SWEEP_LIMIT = 32;

export interface ClaimsIo {
  /** Internal adapter reference guard, evaluated inside the existing apply transaction. */
  readonly beforeCommit?: () => void;
  readonly db: Database;
  /** Serving principals cannot corroborate or supersede evidence they may not read. */
  readonly deny_classes?: readonly EventClass[];
  readonly retrieval?: RetrievalPort;
  /** Actual opened vault, required only for a current source-deletion control. */
  readonly vault_path?: string;
  readonly now?: () => string;
  /** Internal exact-provenance capability for a pre-policy durable replay. */
  readonly historical_source_write?: object;
  /** Non-owner filing compares and mutates only claims in this live read view. */
  readonly visibility?: ClaimVisibility;
}

export interface InsertClaimInput {
  kind: ClaimKind;
  target?: string | null;
  subject?: string | null;
  predicate?: string | null;
  object?: string | null;
  polarity?: ClaimPolarity;
  body: string;
  frontmatter?: Record<string, FrontmatterValue>;
  provenance: string[];
  subjects?: string[];
  producer: Producer;
  model_ref?: string | null;
  confidence: number;
  sensitivity?: Sensitivity;
  taint?: ClaimTaint;
  valid_from?: string;
  valid_to?: string | null;
  claim_id?: string;
  intent?: "propose" | "correct";
  /** An exact source-page correction inherits only its authorized stored target's key. */
  page_correction_target?: string;
  /** RFC 0002 §6.4: caps the tier a relayed correction is filed at. */
  relay_ceiling?: AuthorityTier;
  events?: EventFacts[];
  /** Closed typed admission; the writer recomputes its authority and confidence. */
  world_admission?: WorldAdmission;
  /** Typed meaning. Generic legacy claim/v2 records omit this field. */
  semantic?: ClaimV2Assertion;
}

/** Exact internal identity of a claim produced by a historical durable decision. */
export function historicalClaimReplaySignature(input: InsertClaimInput): string {
  const world = input as InsertClaimInput & { semantic?: unknown; world_admission?: unknown };
  if (world.semantic !== undefined || world.world_admission !== undefined) {
    return worldClaimReplaySignature(input);
  }
  return JSON.stringify([
    input.kind, input.target ?? null, input.subject ?? null, input.predicate ?? null,
    input.object ?? null, input.polarity ?? "positive", input.body, input.frontmatter ?? {},
    input.provenance, input.subjects ?? [], input.producer, input.model_ref ?? null,
    input.confidence, input.taint ?? "clean", input.sensitivity ?? null,
    input.valid_from ?? null, input.valid_to ?? null, input.intent ?? null,
  ]);
}

export type InsertClaimResult =
  | {
      outcome: "stored";
      claim: Claim;
      dedup: DedupMode;
      superseded: { claim_id: string; rule: ConflictRule }[];
    }
  | {
      outcome: "duplicate";
      claim: Claim;
      dedup: DedupMode;
    }
  | {
      outcome: "skipped";
      reason: "below_authority";
      claim: Claim;
      dedup: DedupMode;
    }
  | {
      outcome: "contested";
      incoming: Claim;
      live: Claim;
      dedup: DedupMode;
    };

interface ClaimRow {
  claim_id: string;
  kind: string;
  target: string | null;
  body: string;
  frontmatter: string;
  provenance: string;
  subjects: string;
  producer: string;
  confidence: number;
  status: string;
  created_at: string;
  body_hash: string;
  subject: string | null;
  predicate: string | null;
  object: string | null;
  polarity: string;
  claim_key: string | null;
  authority: string;
  sensitivity: string | null;
  taint: string;
  model_ref: string | null;
  valid_from: string;
  valid_to: string | null;
  asserted_at: string;
  retracted_at: string | null;
  superseded_by: string | null;
  receipt_id: string | null;
  corroboration: number;
  last_confirmed_at: string | null;
}

function nowOf(io: ClaimsIo): string {
  return io.now?.() ?? new Date().toISOString();
}

function parseJsonObject(raw: string): Record<string, FrontmatterValue> {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ClaimError("schema_invalid", "frontmatter: stored value is not an object");
  }
  return parsed as Record<string, FrontmatterValue>;
}

function parseStringArray(raw: string, field: string): string[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
    throw new ClaimError("schema_invalid", `${field}: stored value is not a string array`);
  }
  return parsed;
}

function rowToClaim(row: ClaimRow): Claim {
  return {
    schema: CLAIM_SCHEMA,
    claim_id: row.claim_id,
    kind: row.kind as ClaimKind,
    target: row.target,
    body: row.body,
    frontmatter: parseJsonObject(row.frontmatter),
    provenance: parseStringArray(row.provenance, "provenance"),
    subjects: parseStringArray(row.subjects, "subjects"),
    producer: row.producer as CanonicalProducer,
    confidence: row.confidence,
    status: row.status as ClaimStatus,
    created_at: row.created_at,
    body_hash: row.body_hash,
    subject: row.subject,
    predicate: row.predicate,
    object: row.object,
    polarity: row.polarity as ClaimPolarity,
    claim_key: row.claim_key,
    authority: row.authority as AuthorityTier,
    sensitivity: (row.sensitivity ?? "private") as Sensitivity,
    taint: row.taint as ClaimTaint,
    model_ref: row.model_ref,
    valid_from: row.valid_from,
    valid_to: row.valid_to,
    asserted_at: row.asserted_at,
    retracted_at: row.retracted_at,
    superseded_by: row.superseded_by,
    receipt_id: row.receipt_id,
    corroboration: row.corroboration,
    last_confirmed_at: row.last_confirmed_at,
  };
}

function toConflict(claim: Claim, purged = false): ConflictClaim {
  return {
    claim_id: claim.claim_id,
    claim_key: claim.claim_key,
    polarity: claim.polarity,
    object: claim.object,
    predicate: claim.predicate,
    authority: claim.authority,
    confidence: claim.confidence,
    valid_from: claim.valid_from,
    valid_to: claim.valid_to,
    status: claim.status,
    provenance: claim.provenance,
    purged,
  };
}

/** Earlier RFC 3339 instant; null/empty is absent. Preserves the earlier original string. */
export function minTimestamp(left: string | null, right: string | null): string | null {
  if (left === null || left === "") return right;
  if (right === null || right === "") return left;
  return compareRfc3339(left, "valid_to", right, "valid_from") <= 0 ? left : right;
}

function assertInput(input: InsertClaimInput): void {
  if (!isClaimKind(input.kind)) {
    throw new ClaimError("schema_invalid", "kind is not a claim kind");
  }
  if (input.kind === "purge_review") {
    throw new ClaimError("schema_invalid", "purge_review is retained for historical compatibility only");
  }
  if (typeof input.body !== "string") {
    throw new ClaimError("schema_invalid", "body must be a string");
  }
  if (!Array.isArray(input.provenance) || input.provenance.length === 0) {
    throw new ClaimError("schema_invalid", "provenance must name at least one event_id");
  }
  if (!input.provenance.every((id) => typeof id === "string" && id.length > 0)) {
    throw new ClaimError("schema_invalid", "provenance entries must be non-empty strings");
  }
  if (!isProducer(input.producer)) {
    throw new ClaimError("schema_invalid", "producer is invalid");
  }
  if (
    typeof input.confidence !== "number" ||
    !Number.isFinite(input.confidence) ||
    input.confidence < 0 ||
    input.confidence > 1
  ) {
    throw new ClaimError("schema_invalid", "confidence must be in [0, 1]");
  }
  if (input.predicate !== undefined && input.predicate !== null) {
    if (!isRegisteredPredicate(input.predicate)) {
      throw new ClaimError(
        "unknown_predicate",
        `predicate ${input.predicate} is not in the registry`,
      );
    }
  }
  if (input.valid_from !== undefined && !isRfc3339(input.valid_from)) {
    throw new ClaimError("schema_invalid", "valid_from must be RFC3339");
  }
  if (
    input.valid_to !== undefined &&
    input.valid_to !== null &&
    !isRfc3339(input.valid_to)
  ) {
    throw new ClaimError("schema_invalid", "valid_to must be RFC3339 or null");
  }
  const hasWorld = input.world_admission !== undefined || input.semantic !== undefined;
  if (hasWorld) {
    const admission = parseWorldAdmission(input.world_admission);
    if (admission === null || input.semantic === undefined ||
      canonicalJson(admission.semantic) !== canonicalJson(input.semantic)) {
      throw new ClaimError("schema_invalid", "world admission needs its matching typed semantic");
    }
  }
}

function preparedWorldCommit(
  db: Database,
  input: InsertClaimInput,
  scope: SourceReadScope,
  at: string,
) {
  if (input.world_admission === undefined || input.semantic === undefined) return null;
  validateArtifactClaim(db,input);
  const admission = parseWorldAdmission(input.world_admission);
  if (admission === null || canonicalJson(admission.semantic) !== canonicalJson(input.semantic)) {
    throw new ClaimError("schema_invalid", "world admission needs its matching typed semantic");
  }
  const anchors = completeWorldAnchors(input.semantic);
  if (anchors.length === 0) {
    throw new ClaimError("provenance_unresolved", "world admission needs complete semantic anchors");
  }
  const supportEventIds = [...new Set(anchors.map((anchor) => anchor.event_id))];
  const native = input.intent === "correct" && input.provenance.length === 1 &&
    db.query("SELECT 1 FROM native_owner_evidence WHERE event_id=? AND origin='correction'").get(input.provenance[0]!) !== null;
  if (native && (supportEventIds.length !== 1 || supportEventIds[0] !== input.provenance[0])) {
    throw new ClaimError("provenance_unresolved", "native correction support must anchor its correction event");
  }
  const bindings = supportEventIds.map((eventId) => db.query<{ source_key: string; content_hash: string }, [string]>(
    `SELECT b.source_key, e.content_hash FROM source_event_bindings b
       JOIN events e ON e.event_id=b.event_id WHERE b.event_id=?`,
  ).get(eventId));
  if (!native && bindings.some((binding) => binding === null)) {
    throw new ClaimError("provenance_unresolved", "world admission needs source-bound provenance");
  }
  const sourceKey = native ? "native-owner" : bindings[0]!.source_key;
  if (!native && !bindings.every((binding) => binding!.source_key === sourceKey)) {
    throw new ClaimError("schema_invalid", "world admission support must come from one source");
  }
  const grant = native ? null : inspectSourceGrant(db, sourceKey);
  if (!native && (grant === null || grant.status !== "active")) {
    throw new ClaimError("provenance_unresolved", "world admission source grant is not active");
  }
  const grounding = admission.schema === "kizuki.world-admission/v2"
    ? validateWorldAdmissionProofs(db, admission, sourceKey, { scope }) : [];
  return {
    semantic: input.semantic,
    support: {
      origin: native ? "native_owner" as const : "source" as const,
      source_key: sourceKey,
      grant_revision: native ? 0 : grant!.revision,
      events: supportEventIds.map((eventId, index) => ({ event_id: eventId, event_content_hash: native
        ? db.query<{ content_hash: string }, [string]>("SELECT content_hash FROM events WHERE event_id=?").get(eventId)?.content_hash ?? ""
        : bindings[index]!.content_hash })).concat(grounding),
      anchors,
      admission: { schema: admission.schema, rendering: admission.rendering, epistemicKind: admission.epistemicKind },
      admitted_at: at,
    },
    scope,
    world_admission: admission,
  };
}

function acceptedWorldValues(input: InsertClaimInput, events: EventFacts[]) {
  const authorityBody=input.world_admission?.rendering.body ?? input.body;
  const producer = canonicalizeProducer(input.producer);
  const ownerAttested = events.some((event) => event.taint === "owner" && event.text === authorityBody);
  const assigned = authorityFor(
    {
      producer: producer === "owner" && !ownerAttested ? "deterministic" : producer,
      taint: input.taint ?? "clean",
      body: authorityBody,
      provenance: input.provenance,
      confidence: input.confidence,
      ...(input.intent === "correct" && !ownerAttested ? {} : { intent: input.intent }),
      claim_key: null,
    },
    events.map((event) => ({ ...event, taint: ownerAttested ? event.taint : "untrusted" as const })),
    {
      producer: input.producer === "owner" && !ownerAttested ? "deterministic" : input.producer,
      taint: input.taint ?? "clean",
      body: authorityBody,
      provenance: input.provenance,
      ...(input.intent === "correct" && !ownerAttested ? {} : { intent: input.intent }),
      ...(input.relay_ceiling === undefined ? {} : { relayCeiling: input.relay_ceiling }),
      hasCorroboration: false,
    },
  );
  return {
    authority: assigned.authority,
    confidence: assigned.confidence,
    epistemicKind: assigned.authority === "model_inference"
      ? "model_inference" as const
      : assigned.authority === "owner_correction" || assigned.authority === "owner_authored"
        ? "owner_assertion" as const
        : "observed" as const,
  };
}

/**
 * A model reading captured text can repeat what an attacker wrote there, so
 * its typed claim is quoted unless every cited event is the owner's own native
 * correction. The caller's label cannot lower this; canon renders it as quoted.
 */
function storedTaint(input: InsertClaimInput, events: readonly EventFacts[]): ClaimTaint {
  if (input.world_admission !== undefined && !events.every((event) => event.taint === "owner")) return "quoted";
  return input.taint ?? "clean";
}

function resolveProvenance(db: Database, ids: readonly string[]): void {
  if (!tableExists(db, "events")) {
    throw new ClaimError("provenance_unresolved", "events table is missing");
  }
  const placeholders = ids.map(() => "?").join(", ");
  const row = db
    .query<{ n: number }, string[]>(
      `SELECT count(*) AS n FROM events WHERE event_id IN (${placeholders})`,
    )
    .get(...ids);
  if (row === null || row.n !== ids.length) {
    throw new ClaimError(
      "provenance_unresolved",
      "one or more event_ids do not resolve in the ledger",
    );
  }
}

interface LoadedEventFact extends EventFacts {
  sensitivity_hint: string | null;
}

function loadEventFacts(db: Database, ids: readonly string[]): LoadedEventFact[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => "?").join(", ");
  return db
    .query<EventRow & { is_owner_native: number }, string[]>(
      `SELECT events.*,
              EXISTS (
                SELECT 1 FROM native_owner_evidence n
                 WHERE n.event_id = events.event_id AND n.origin = 'correction'
              ) AS is_owner_native
         FROM events
        WHERE event_id IN (${placeholders})`,
    )
    .all(...ids)
    .map((row) => ({
      event_id: row.event_id,
      connector_id: row.connector_id,
      text: row.text,
      origin: validateEventOrigin(db, eventFromRow(row, db)).origin,
      taint: row.is_owner_native === 1 ? "owner" : "untrusted",
      sensitivity_hint: row.sensitivity_hint,
    }));
}

function insertRow(db: Database, claim: Claim, worldTyped = false): void {
  db.query(
    `INSERT INTO claims
       (claim_id, kind, target, body, frontmatter, provenance, subjects,
        producer, confidence, status, created_at, body_hash,
        subject, predicate, object, polarity, claim_key, authority,
        sensitivity, taint, model_ref, valid_from, valid_to, asserted_at,
        retracted_at, superseded_by, receipt_id, corroboration, last_confirmed_at, is_world_typed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    claim.claim_id,
    claim.kind,
    claim.target,
    claim.body,
    JSON.stringify(claim.frontmatter),
    JSON.stringify(claim.provenance),
    JSON.stringify(claim.subjects),
    claim.producer,
    claim.confidence,
    claim.status,
    claim.created_at,
    claim.body_hash,
    claim.subject,
    claim.predicate,
    claim.object,
    claim.polarity,
    claim.claim_key,
    claim.authority,
    claim.sensitivity,
    claim.taint,
    claim.model_ref,
    claim.valid_from,
    claim.valid_to,
    claim.asserted_at,
    claim.retracted_at,
    claim.superseded_by,
    claim.receipt_id,
    claim.corroboration,
    claim.last_confirmed_at,
    worldTyped ? 1 : 0,
  );
}

function higherAuthority(left: AuthorityTier, right: AuthorityTier): AuthorityTier {
  return AUTHORITY_TIERS[left] >= AUTHORITY_TIERS[right] ? left : right;
}

function persistClaim(db: Database, claim: Claim): void {
  db.query(
    `UPDATE claims SET
       confidence = ?, status = ?, retracted_at = ?, superseded_by = ?,
       valid_to = ?, corroboration = ?, last_confirmed_at = ?,
       authority = ?, frontmatter = ?
     WHERE claim_id = ?`,
  ).run(
    claim.confidence,
    claim.status,
    claim.retracted_at,
    claim.superseded_by,
    claim.valid_to,
    claim.corroboration,
    claim.last_confirmed_at,
    claim.authority,
    JSON.stringify(claim.frontmatter),
    claim.claim_id,
  );
}

function writeSupersession(
  db: Database,
  winner: string,
  loser: string,
  rule: ConflictRule,
  priorValidTo: string | null,
  at: string,
): void {
  db.query(
    `INSERT OR REPLACE INTO claim_supersessions
       (winner, loser, rule, prior_valid_to, receipt_id, at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(winner, loser, rule, priorValidTo, winner, at);
}

function findExact(
  db: Database,
  kind: ClaimKind,
  target: string | null,
  bodyHash: string,
  visibility?: ClaimVisibility,
  outcomeIdentity?: Claim,
): Claim | null {
  const matchesRow = (row: ClaimRow): Claim | null => {
    const claim = rowToClaim(row);
    if (outcomeIdentity !== undefined && (claim.subject !== outcomeIdentity.subject || claim.predicate !== outcomeIdentity.predicate ||
        claim.object !== outcomeIdentity.object || claim.producer !== outcomeIdentity.producer || claim.polarity !== outcomeIdentity.polarity ||
        JSON.stringify([...claim.provenance].sort()) !== JSON.stringify([...outcomeIdentity.provenance].sort()))) return null;
    return (visibility?.canRead(claim) ?? true) ? claim : null;
  };
  if (visibility === undefined) {
    const rows = db
      .query<ClaimRow, [string, string, string]>(
        `SELECT * FROM claims
          WHERE kind = ? AND coalesce(target, '') = ? AND body_hash = ?
          ORDER BY created_at, claim_id`,
      )
      .all(kind, target ?? "", bodyHash);
    for (const row of rows) {
      const claim = matchesRow(row);
      if (claim !== null) return claim;
    }
    return null;
  }
  const statement = db.prepare<ClaimRow, (string | number)[]>(
    `SELECT * FROM claims
      WHERE kind = ? AND coalesce(target, '') = ? AND body_hash = ?
        AND (${visibility.sql})
      ORDER BY created_at, claim_id`,
  );
  try {
    for (const row of statement.iterate(kind, target ?? "", bodyHash, ...visibility.bindings)) {
      const claim = matchesRow(row);
      if (claim !== null) return claim;
    }
    return null;
  } finally {
    statement.finalize();
  }
}

function liveByKey(db: Database, key: string, visibility?: ClaimVisibility): Claim[] {
  return db
    .query<ClaimRow, (string | number)[]>(
      `SELECT * FROM claims WHERE claim_key = ? AND status = 'live'
        ${visibility === undefined ? "" : `AND (${visibility.sql})`}`,
    )
    .all(key, ...(visibility?.bindings ?? []))
    .map(rowToClaim)
    .filter(claim => visibility?.canRead(claim) ?? true);
}

function structuralMatch(incoming: Claim, live: Claim): boolean {
  if (incoming.claim_key === null || incoming.claim_key !== live.claim_key) {
    return false;
  }
  if (incoming.polarity !== live.polarity) return false;
  if (!objectsMatch(incoming.object, live.object)) return false;
  // RFC 0002 §5.2: a claim about a different period is a separate claim.
  return validityOverlaps(incoming, live);
}

function corroborate(db: Database, live: Claim, incoming: Claim, at: string): Claim {
  // Same monotonic label rule as the exact-replay path above.
  const sensitivity: Sensitivity = stricter(live.sensitivity, incoming.sensitivity);
  // Merge support once; only new citations can confirm evidence.
  const existingEvidence = new Set(live.provenance);
  const previousSupportCount = existingEvidence.size;
  for (const eventId of incoming.provenance) existingEvidence.add(eventId);
  // Rephrasing already-cited evidence may tighten policy, not confirm evidence.
  if (existingEvidence.size === previousSupportCount) {
    if (sensitivity === live.sensitivity) return live;
    db.query("UPDATE claims SET sensitivity = ? WHERE claim_id = ?")
      .run(sensitivity, live.claim_id);
    return { ...live, sensitivity };
  }
  // Every new citation is merged as evidence, but only a source record the
  // claim did not already rest on is a further witness.
  const known = sourceRoots(db, live.provenance);
  const independent = [...sourceRoots(db, incoming.provenance)].some(root => !known.has(root));
  const next: Claim = {
    ...live,
    confidence: Math.max(live.confidence, incoming.confidence),
    corroboration: live.corroboration + (independent ? 1 : 0),
    authority: higherAuthority(incoming.authority, live.authority),
    last_confirmed_at: at,
    sensitivity,
    provenance: [...existingEvidence],
  };
  persistClaim(db, next);
  // persistClaim owns neither column, so the merged support and label are written here.
  db.query("UPDATE claims SET provenance = ?, sensitivity = ? WHERE claim_id = ?")
    .run(JSON.stringify(next.provenance), next.sensitivity, next.claim_id);
  return getClaim(db, live.claim_id) ?? next;
}

function provenanceGone(db: Database, claim: Claim): boolean {
  if (!tableExists(db, "events") || claim.provenance.length === 0) return true;
  const placeholders = claim.provenance.map(() => "?").join(", ");
  const row = db
    .query<{ n: number }, string[]>(
      `SELECT count(*) AS n FROM events WHERE event_id IN (${placeholders})`,
    )
    .get(...claim.provenance);
  return row === null || row.n === 0;
}

function externalEvidence(db: Database, provenance: readonly string[]): boolean {
  try { requireExternalEvents(db, provenance); return true; }
  catch (error) { if (!(error instanceof SelfOriginError)) throw error; return false; }
}

async function nominateSemantic(
  io: ClaimsIo,
  incoming: Pick<Claim, "body" | "subject" | "provenance">,
  mode: DedupMode,
): Promise<{ claims: Claim[]; mode: DedupMode }> {
  if (mode !== "full" || io.retrieval === undefined) return { claims: [], mode: "structural-only" };
  if (await retrievalIsDegraded(io.retrieval)) return { claims: [], mode: "structural-only" };
  requireSourceEvents(io.db, incoming.provenance, { owner: true, purpose: "derive", port: io.retrieval });
  const query: RetrievalQuery = {
    text: incoming.body,
    mode: "vector",
    scope: {
      kinds: ["claim"],
      ...(incoming.subject !== null ? { subjects: [incoming.subject] } : {}),
    },
    ceiling: "private",
    limit: 20,
    deadline_ms: 5_000,
  };
  const result = await io.retrieval.search(query);
  // The threshold is calibrated only for the named fixture space. A real
  // embedding can nominate search hits without authorizing claim equivalence.
  if (result.space !== FIXTURE_EMBEDDING_SPACE || result.degraded.length > 0) {
    return { claims: [], mode: "structural-only" };
  }
  const space = result.space;
  const nominated: Claim[] = [];
  for (const hit of result.hits) {
    if (hit.kind !== "claim") continue;
    if (hit.score < CLAIM_DEDUP_MIN) continue;
    const candidate = getClaim(io.db, bareRetrievalId(hit.doc_id));
    if (candidate === null) continue;
    const pair = scoreClaimPair(incoming.body, candidate.body, space);
    if (pair < CLAIM_DEDUP_MIN) continue;
    nominated.push(candidate);
  }
  return { claims: nominated, mode: "full" };
}

export function claimRetrievalDoc(claim: Claim): RetrievalDoc {
  return {
    doc_id: retrievalDocId("claim", claim.claim_id),
    kind: "claim",
    title: claim.predicate ?? claim.kind,
    text: claim.body,
    sensitivity: claim.sensitivity,
    taint: claim.taint,
    authority: claim.authority,
    subjects: claim.subject !== null ? [claim.subject, ...claim.subjects] : claim.subjects,
    provenance: claim.provenance,
    occurred_at: claim.valid_from,
    updated_at: claim.created_at,
  };
}

/**
 * RFC 0002 §4.6. The operation is enqueued inside the transaction that makes
 * the claim durable, so a refresh that fails leaves a pending row the next
 * pass retries rather than an authoritative claim the index never learns
 * about. It cannot roll the claim back: canon and the ledger are the record,
 * and a derived index is disposable.
 */
export function enqueueClaimRetrieval(db: Database, store: string | undefined, claim: Claim, at: string): string | null {
  if (store === undefined || !tableExists(db, "retrieval_ops")) return null;
  const opId = ulid();
  db.query<never, [string, string, string, string]>(
    `INSERT INTO retrieval_ops (op_id, store, op, doc_id, state, created_at)
     VALUES (?, ?, 'upsert', ?, 'pending', ?)`,
  ).run(opId, store, claim.claim_id, at);
  return opId;
}

function finishOp(db: Database, opId: string, at: string): void {
  db.query<never, [string, string]>(
    "UPDATE retrieval_ops SET state = 'done', done_at = ? WHERE op_id = ?",
  ).run(at, opId);
}

/** Operations the refresh has not landed yet, oldest first. */
export function pendingRetrievalOps(
  db: Database,
  limit = RETRIEVAL_SWEEP_LIMIT,
  store?: string,
  visibility?: ClaimVisibility,
): { op_id: string; doc_id: string }[] {
  if (!tableExists(db, "retrieval_ops")) return [];
  if (limit === 0) return [];
  if (visibility !== undefined) {
    const selected: { op_id: string; doc_id: string }[] = [];
    const statement = db.prepare<{ op_id: string; doc_id: string }, (string | number | null)[]>(
      `SELECT op_id, doc_id FROM retrieval_ops JOIN claims ON claims.claim_id=retrieval_ops.doc_id
       WHERE state='pending' AND (? IS NULL OR store=?) AND (${visibility.sql})
       ORDER BY retrieval_ops.created_at, op_id`,
    );
    try {
      for (const op of statement.iterate(store ?? null, store ?? null, ...visibility.bindings)) {
        const claim = getClaim(db, op.doc_id);
        if (claim === null || !visibility.canRead(claim)) continue;
        selected.push(op);
        if (limit > 0 && selected.length >= limit) break;
      }
      return selected;
    } finally { statement.finalize(); }
  }
  return db
    .query<{ op_id: string; doc_id: string }, [string | null, string | null, number]>(
      `SELECT op_id, doc_id FROM retrieval_ops
        WHERE state = 'pending' AND (? IS NULL OR store=?) ORDER BY created_at, op_id LIMIT ?`,
    )
    .all(store ?? null, store ?? null, limit);
}

/** Honest pending count. Listing helpers stay bounded for sweep work. */
export function countPendingRetrievalOps(db: Database, store?: string): number {
  if (!tableExists(db, "retrieval_ops")) return 0;
  return (
    db
      .query<{ n: number }, [string | null, string | null]>(
        `SELECT COUNT(*) AS n FROM retrieval_ops
          WHERE state = 'pending' AND (? IS NULL OR store=?)`,
      )
      .get(store ?? null, store ?? null)?.n ?? 0
  );
}

/**
 * Retries what the last pass could not land. Upsert is idempotent, so a
 * replay of an operation that in fact succeeded costs one write and changes
 * nothing; that is cheaper than a doc the index never learns about.
 */
function retrievalClaimAllowed(io: ClaimsIo, claim: Claim): boolean {
  return claim.status === "live" &&
    (io.visibility?.canRead(claim) ?? true) &&
    sourceEventsAllowed(io.db, claim.provenance, { owner: true, purpose: "derive", ...(io.retrieval === undefined ? {} : { port: io.retrieval }) }) &&
    externalEvidence(io.db, claim.provenance);
}

async function cancelRetrievalOp(io: ClaimsIo, op: { op_id: string; doc_id: string }): Promise<void> {
  if (io.retrieval === undefined) return;
  await io.retrieval.remove([retrievalDocId("claim", op.doc_id)]);
  io.db.query("UPDATE retrieval_ops SET state='cancelled',done_at=? WHERE op_id=?").run(nowOf(io), op.op_id);
}

export async function retryRetrievalOps(
  io: ClaimsIo,
  limit = RETRIEVAL_SWEEP_LIMIT,
): Promise<{ retried: number; pending: number }> {
  if (io.db.inTransaction) throw new Error("retrieval publication requires committed claims");
  if (io.retrieval === undefined || (sourcePolicyEpoch(io.db) > 0 && !isLocalSourcePort(io.retrieval))) {
    return { retried: 0, pending: pendingRetrievalOps(io.db, limit, undefined, io.visibility).length };
  }
  let retried = 0;
  for (const op of pendingRetrievalOps(io.db, limit, io.retrieval.descriptor.id, io.visibility)) {
    try {
      const claim = getClaim(io.db, op.doc_id);
      if (claim === null || !retrievalClaimAllowed(io, claim)) await cancelRetrievalOp(io, op);
      else {
        recordSourceStoreWrite(io.db, io.retrieval, claim.provenance);
        await io.retrieval.upsert([{ ...claimRetrievalDoc(claim), sensitivity: sourceSensitivity(io.db, claim.provenance, claim.sensitivity) }]);
        const current = getClaim(io.db, op.doc_id);
        if (current === null || !retrievalClaimAllowed(io, current)) await cancelRetrievalOp(io, op);
        else finishOp(io.db, op.op_id, nowOf(io));
      }
      retried += 1;
    } catch {
      // Removal failures remain pending too: absence has not been established.
      break;
    }
  }
  return { retried, pending: pendingRetrievalOps(io.db, limit, io.retrieval.descriptor.id, io.visibility).length };
}


export function countClaims(
  db: Database,
  opts: { status?: ClaimStatus } = {},
): number {
  if (!tableExists(db, "claims")) return 0;
  if (opts.status === undefined) {
    return (
      db.query<{ n: number }, []>("SELECT count(*) AS n FROM claims").get()?.n ??
      0
    );
  }
  return (
    db
      .query<{ n: number }, [string]>(
        "SELECT count(*) AS n FROM claims WHERE status = ?",
      )
      .get(opts.status)?.n ?? 0
  );
}

export interface LiveClaimProducers {
  /** Claims a model extracted from event text. */
  readonly model: number;
  /** Claims the deterministic floor staged without a model: page mirrors, capture notes and entity stubs. */
  readonly deterministic: number;
  readonly owner: number;
  readonly agent: number;
}

/** Live claims by who produced them, so floor output is never counted as model-extracted memory. */
export function countLiveClaimsByProducer(db: Database): LiveClaimProducers {
  const counts = { model: 0, deterministic: 0, owner: 0, agent: 0 };
  if (!tableExists(db, "claims")) return counts;
  for (const row of db.query<{ producer: string; n: number }, []>(
    "SELECT producer, count(*) AS n FROM claims WHERE status = 'live' GROUP BY producer",
  ).all()) {
    if (row.producer === "model" || row.producer === "deterministic" || row.producer === "owner") counts[row.producer] += row.n;
    else if (row.producer.startsWith("agent:")) counts.agent += row.n;
  }
  return counts;
}

/**
 * Live writable claims the receipted writer has not yet materialized. `asOf`
 * counts only claims created by then, so a past run can be judged against the
 * work it could have seen.
 */
export function countUnwrittenLiveClaims(db: Database, asOf?: string): number {
  if (!tableExists(db, "claims")) return 0;
  return (
    db
      .query<{ n: number }, [string]>(
        `SELECT count(*) AS n FROM claims
          WHERE ${unwrittenLiveWhere(db)} AND created_at <= ?`,
      )
      .get(asOf ?? "9999-12-31T23:59:59.999Z")?.n ?? 0
  );
}

/**
 * When the oldest live claim the writer has not written was created, or null
 * when there is none. One scan answers "was any unwritten claim there at time
 * T" for every T, which a per-time count would have to repeat.
 */
export function oldestUnwrittenLiveClaimAt(db: Database): string | null {
  if (!tableExists(db, "claims")) return null;
  return (
    db
      .query<{ at: string | null }, []>(
        `SELECT min(created_at) AS at FROM claims WHERE ${unwrittenLiveWhere(db)}`,
      )
      .get()?.at ?? null
  );
}

function unwrittenLiveWhere(db: Database): string {
  const typed = tableExists(db, "claim_v2_semantics")
    ? "AND NOT EXISTS (SELECT 1 FROM claim_v2_semantics v2 WHERE v2.claim_id=claims.claim_id)"
    : "";
  return `status = 'live' AND receipt_id IS NULL AND kind <> 'purge_review' AND NOT COALESCE((${UNWRITTEN_CAPTURE_NOTE_WHERE}), 0) ${typed}`;
}

/** Live claims bound to a canon receipt. */
export function countWrittenLiveClaims(db: Database): number {
  if (!tableExists(db, "claims")) return 0;
  return (
    db
      .query<{ n: number }, []>(
        `SELECT count(*) AS n FROM claims
          WHERE status = 'live' AND receipt_id IS NOT NULL`,
      )
      .get()?.n ?? 0
  );
}

/**
 * Oldest-first live claims with no receipt. One pass never walks the whole
 * backlog: the next run resumes after what the budget absorbed.
 */
export function listUnwrittenLiveClaims(
  db: Database,
  limit = 32,
  prioritizeExisting = false,
  retry: { readonly excluded?: readonly string[]; readonly now?: string } = {},
): Claim[] {
  if (!tableExists(db, "claims")) return [];
  const bound = Number.isSafeInteger(limit) && limit > 0 ? limit : 32;
  const at = Date.parse(retry.now ?? new Date().toISOString());
  const held = tableExists(db, "canon_claim_retries") && Number.isFinite(at);
  const holdClause = held ? `AND NOT EXISTS (SELECT 1 FROM canon_claim_retries r WHERE r.claim_id=claims.claim_id
    AND r.attempts>=${CLAIM_RETRY_FAILURES} AND r.last_at_ms<=? AND r.last_at_ms>?)` : "";
  // Scheduling hints only: the arbiter still validates the actual bytes and
  // resolves bindings. Existing mutations must not sit behind held creates.
  const priority = prioritizeExisting && tableExists(db, "page_index") ? `
    CASE WHEN EXISTS (SELECT 1 FROM page_index p WHERE
      p.page_id=claims.target OR p.rel_path=replace(claims.target, ':', '/')||'.md' OR
      p.rel_path='auto/'||replace(claims.target, ':', '/')||'.md' OR
      p.subject_key=claims.subject OR p.page_id IN
        (SELECT page_id FROM claim_bindings WHERE claim_key=claims.claim_key))
      OR EXISTS (SELECT 1 FROM claim_supersessions s JOIN claims loser ON loser.claim_id=s.loser
        WHERE s.winner=claims.claim_id AND loser.receipt_id IS NOT NULL)
    THEN 0 ELSE 1 END,` : "";
  return db
    .query<ClaimRow, (string | number)[]>(
      `SELECT * FROM claims
        WHERE ${unwrittenLiveWhere(db)}
          AND claim_id NOT IN (SELECT value FROM json_each(?))
          ${holdClause}
        ORDER BY ${priority} created_at, claim_id
        LIMIT ?`,
    )
    .all(JSON.stringify(retry.excluded ?? []), ...(held ? [at, at - CLAIM_RETRY_MS] : []), bound)
    .map(rowToClaim);
}

export function reviveUncontestedSkipped(db: Database): number {
  return db.transaction(() => {
    assertPositiveAuthorityMutationAllowed(db);
    initClaims(db);
    const rows = db
      .query<{ claim_id: string }, []>(
        `UPDATE claims SET status = 'live'
          WHERE status = 'skipped'
            AND retracted_at IS NULL
            AND superseded_by IS NULL
            AND (
              claim_key IS NULL
              OR claim_key NOT IN (
                SELECT claim_key FROM claims
                 WHERE status = 'live' AND claim_key IS NOT NULL
              )
            ) RETURNING claim_id`,
      )
      .all();
    return rows.length;
  }).immediate();
}

export function getClaim(db: Database, claimId: string): Claim | null {
  if (!tableExists(db, "claims")) return null;
  const row = db
    .query<ClaimRow, [string]>("SELECT * FROM claims WHERE claim_id = ?")
    .get(claimId);
  return row === null ? null : rowToClaim(row);
}

export function listClaims(
  db: Database,
  opts: {
    status?: ClaimStatus;
    claim_key?: string;
    /** Narrowed in SQL: filtering a default page in memory misses rows. */
    subject?: string;
    /** Only claims that carry a conflict key, which is what a correction retires. */
    keyed?: boolean;
    limit?: number;
    /** Applied before the result limit; matching rows are streamed in query order. */
    filter?: (claim: Claim) => boolean;
    /** Current read scope pushed below materialization and the result cap. */
    visibility?: ClaimVisibility;
    /** Policy applied in SQL before rows are materialized or counted. */
    scope?: ClaimReadScope;
  } = {},
): Claim[] {
  if (!tableExists(db, "claims")) return [];
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (opts.status !== undefined) {
    clauses.push("status = ?");
    params.push(opts.status);
  }
  if (opts.claim_key !== undefined) {
    clauses.push("claim_key = ?");
    params.push(opts.claim_key);
  }
  if (opts.subject !== undefined) {
    clauses.push("subject = ?");
    params.push(opts.subject);
  }
  if (opts.keyed === true) clauses.push("claim_key IS NOT NULL");
  if (opts.visibility !== undefined) {
    clauses.push(`(${opts.visibility.sql})`);
    params.push(...opts.visibility.bindings);
  }
  const visibility = opts.visibility;
  const filter = visibility === undefined ? opts.filter
    : (claim: Claim) => visibility.canRead(claim) && (opts.filter?.(claim) ?? true);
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
    // The predicate may need database reads. Own this uncached statement and
    // release it on exhaustion, an accepted-result limit, or a thrown filter.
    const statement = db.prepare<ClaimRow, (string | number)[]>(
      `SELECT * FROM claims${where} ORDER BY created_at, claim_id`,
    );
    try {
      for (const row of statement.iterate(...params)) {
        const claim = rowToClaim(row);
        if (!filter(claim)) continue;
        selected.push(claim);
        if (limit > 0 && selected.length >= limit) break;
      }
      return selected;
    } finally {
      statement.finalize();
    }
  }
  return db
    .query<ClaimRow, (string | number)[]>(
      `SELECT * FROM claims${where} ORDER BY created_at, claim_id LIMIT ?`,
    )
    .all(...params, limit)
    .map(rowToClaim);
}

export function listSupersessions(
  db: Database,
): { winner: string; loser: string; rule: string }[] {
  if (!tableExists(db, "claim_supersessions")) return [];
  return db
    .query<{ winner: string; loser: string; rule: string }, []>(
      "SELECT winner, loser, rule FROM claim_supersessions ORDER BY at, winner, loser",
    )
    .all();
}

export function supersessionsForReceipt(
  db: Database,
  receiptId: string,
): { winner: string; loser: string; prior_valid_to: string | null; rule: string }[] {
  if (!tableExists(db, "claim_supersessions")) return [];
  return db
    .query<{ winner: string; loser: string; prior_valid_to: string | null; rule: string }, [string]>(
      `SELECT winner, loser, prior_valid_to, rule FROM claim_supersessions
        WHERE receipt_id = ? ORDER BY at, loser`,
    )
    .all(receiptId);
}

/**
 * Ends a live, unwritten claim the writer will never be able to apply. The
 * retraction stamp keeps `reviveUncontestedSkipped` from lifting it again.
 */
export function skipUnwrittenClaim(db: Database, claimId: string, at: string): boolean {
  return db.transaction(() => {
    assertPositiveAuthorityMutationAllowed(db);
    const skipped = db.query<{ claim_id: string }, [string, string]>(
      `UPDATE claims SET status = 'skipped', retracted_at = ?
        WHERE claim_id = ? AND status = 'live' AND receipt_id IS NULL RETURNING claim_id`,
    ).get(at, claimId) !== null;
    if (skipped) db.query("UPDATE proposals SET status = 'withdrawn' WHERE proposal_id = ? AND status = 'pending'").run(claimId);
    return skipped;
  }).immediate();
}

/** Undo of a write: the claim this receipt materialized is no longer live. */
export function markClaimReverted(db: Database, claimId: string, at: string): void {
  return db.transaction(() => {
    assertPositiveAuthorityMutationAllowed(db);
    const claim = getClaim(db, claimId);
    if (claim === null) return;
    persistClaim(db, { ...claim, status: "reverted", retracted_at: at });
  }).immediate();
}

/** Undo of a write: a claim this receipt superseded is live again. */
export function reinstateClaim(
  db: Database,
  claimId: string,
  priorValidTo: string | null,
): void {
  return db.transaction(() => {
    assertPositiveAuthorityMutationAllowed(db);
    const claim = getClaim(db, claimId);
    if (claim === null) return;
    persistClaim(db, {
      ...claim,
      status: "live",
      superseded_by: null,
      retracted_at: null,
      valid_to: priorValidTo,
    });
  }).immediate();
}

/** Undo of a revert: put a previously-reinstated loser back to superseded. */
export function resupersedeClaim(
  db: Database,
  claimId: string,
  winnerId: string,
  at: string,
  validTo: string | null,
): void {
  return db.transaction(() => {
    assertPositiveAuthorityMutationAllowed(db);
    const claim = getClaim(db, claimId);
    if (claim === null) return;
    persistClaim(db, {
      ...claim,
      status: "superseded",
      superseded_by: winnerId,
      retracted_at: at,
      valid_to: validTo,
    });
  }).immediate();
}

/**
 * RFC 0002 §6.3 step 4: every remaining live claim in the winner's
 * `claim_key` group is superseded with R5, including those that would not
 * have conflicted under §5.2.
 */
export function supersedeLiveGroup(
  db: Database,
  winner: Claim,
  at: string,
  visibility?: ClaimVisibility,
  pageTarget?: Claim,
): { claim_id: string; claim_key: string; rule: "R5" }[] {
  return db.transaction(() => {
    assertPositiveAuthorityMutationAllowed(db);
    if (winner.claim_key === null) return [];
    const candidates = liveByKey(db, winner.claim_key, visibility);
    if (pageTarget !== undefined && isSourcePageClaim(db, pageTarget)) {
      const connector = pageTarget.frontmatter["x-connector"] as string;
      const record = pageTarget.frontmatter["x-source-record-id"] as string;
      // Pre-enrollment-key rows retain their stored identity. A correction
      // journals their retirement while inheriting the enrollment-scoped key.
      candidates.push(...liveByKey(db, pageClaimKey(connector, record), visibility).filter(claim =>
        pageSource(db, claim) === pageSource(db, pageTarget)));
    }
    const live = [...new Map(candidates.map(claim => [claim.claim_id, claim])).values()].filter(
      (claim) => claim.claim_id !== winner.claim_id,
    );
    if (pageTarget !== undefined && live.some(claim => AUTHORITY_TIERS[claim.authority] > AUTHORITY_TIERS[winner.authority])) {
      throw new ClaimError("schema_invalid", "source page correction is below stored authority");
    }
    const out: { claim_id: string; claim_key: string; rule: "R5" }[] = [];
    for (const loser of live) {
      const prior = loser.valid_to;
      persistClaim(db, {
        ...loser,
        status: "superseded",
        superseded_by: winner.claim_id,
        retracted_at: at,
        valid_to: minTimestamp(loser.valid_to, winner.valid_from),
      });
      writeSupersession(db, winner.claim_id, loser.claim_id, "R5", prior, at);
      out.push({ claim_id: loser.claim_id, claim_key: loser.claim_key ?? winner.claim_key, rule: "R5" });
    }
    return out;
  }).immediate();
}

/** Trusted enrollment identity comes from ledger bindings, never captured frontmatter. */
function pageSource(db: Database, claim: Claim): string | null | undefined {
  const sources = claim.provenance.filter(id => db.query(
    "SELECT 1 FROM native_owner_evidence WHERE event_id = ? AND origin = 'correction'",
  ).get(id) === null).map(id => db.query<{ source_key: string }, [string]>(
    "SELECT source_key FROM source_event_bindings WHERE event_id = ?",
  ).get(id)?.source_key ?? null);
  return sources.length > 0 && new Set(sources).size === 1 ? sources[0] : undefined;
}

export function isSourcePageClaim(db: Database, claim: Claim): boolean {
  const connector = claim.frontmatter["x-connector"];
  const record = claim.frontmatter["x-source-record-id"];
  if (claim.claim_key === null || typeof connector !== "string" || typeof record !== "string" ||
      !((claim.producer === "deterministic" && claim.authority === "connector_evidence") ||
        claim.authority === "owner_correction" ||
        (claim.authority === "owner_authored" && claim.provenance.some(id => db.query(
          "SELECT 1 FROM native_owner_evidence WHERE event_id = ? AND origin = 'correction'",
        ).get(id) !== null)))) return false;
  const source = pageSource(db, claim);
  return source !== undefined &&
    (claim.claim_key === pageClaimKey(connector, record, source ?? undefined) ||
     claim.claim_key === pageClaimKey(connector, record));
}

/** Source page revisions replace one another; legacy keys remain null. Runs inside filing's transaction. */
export function supersedePageRevisions(db: Database, winnerId: string, at: string): void {
  if (!db.inTransaction) throw new Error("page supersession requires the claim transaction");
  assertPositiveAuthorityMutationAllowed(db);
  const winner = getClaim(db, winnerId);
  if (winner === null || winner.status !== "live" || winner.authority !== "connector_evidence" || !isSourcePageClaim(db, winner)) return;
  // Only the unfinished write's guarded claims await writer completion.
  // Later revisions can retire one another without changing those guards.
  const pending = tableExists(db, "canon_write_intents") ? readCanonWriteIntent(db) : null;
  const guarded = new Set(pending?.admission.claims.map(claim => claim.id));
  if (guarded.has(winnerId)) return;
  if (!sourceEventsAllowed(db, winner.provenance, { owner: true, purpose: "derive" })) return;
  const connector = winner.frontmatter["x-connector"] as string;
  const record = winner.frontmatter["x-source-record-id"] as string;
  const source = pageSource(db, winner);
  const eligibleOlder = `(status = 'live' OR
    (status = 'skipped' AND claim_key IS NULL AND retracted_at IS NULL AND superseded_by IS NULL))
    AND claim_id <> ? AND kind IN ('entity', 'claim')
    AND (authority <> 'connector_evidence' OR rowid < (SELECT rowid FROM claims WHERE claim_id = ?))`;
  const keyed = db.query<ClaimRow, [string, string, string, string]>(
    `SELECT * FROM claims WHERE ${eligibleOlder} AND claim_key IN (?, ?)`,
  ).all(winner.claim_id, winner.claim_id, winner.claim_key!, pageClaimKey(connector, record));
  // Legacy source claims have no key. Resolve their first admitted event through
  // the source-record index and the disposable claim index, then verify all
  // provenance. A new record must not scan every earlier capture in the vault.
  // Unary + keeps event IDs unchanged but removes TEXT affinity so SQLite can
  // seek the json_extract expression index instead of scanning keyless claims.
  const legacy = db.query<ClaimRow, Array<string | number>>(
    `SELECT * FROM claims INDEXED BY claims_legacy_source_event WHERE ${eligibleOlder}
      AND claim_key IS NULL AND producer = 'deterministic' AND authority = 'connector_evidence'
      AND json_extract(provenance, '$[0]') IN (
        SELECT +event_id FROM events WHERE connector_id = ? AND source_record_id = ?
      )
      AND json_extract(frontmatter, '$."x-connector"') = ?
      AND (json_extract(frontmatter, '$."x-source-record-id"') = ?
        OR (? = 1 AND kind = 'claim'
          AND json_extract(frontmatter, '$."x-source-record-id"') IS NULL
          AND json_extract(frontmatter, '$."x-capture-kind"') = 'file'))
      AND NOT EXISTS (
        SELECT 1 FROM json_each(claims.provenance) p
        LEFT JOIN events e ON e.event_id = p.value
        WHERE e.event_id IS NULL OR e.connector_id <> ? OR e.source_record_id <> ?
      )`,
  ).all(winner.claim_id, winner.claim_id, connector, record, connector, record,
    winner.frontmatter["x-capture-kind"] === "file" ? 1 : 0, connector, record);
  const older = [...keyed, ...legacy].map(rowToClaim).filter(loser => pageSource(db, loser) === source);
  if (older.some(loser => AUTHORITY_TIERS[loser.authority] > AUTHORITY_TIERS[winner.authority])) {
    skipUnwrittenClaim(db, winner.claim_id, at);
    return;
  }
  for (const loser of older) {
    if (guarded.has(loser.claim_id)) continue;
    // Carry the materialized predecessor across any number of queued edits.
    // Intermediate revisions stay superseded and are not revived by undo.
    if (loser.receipt_id === null) {
      for (const predecessor of db.query<{ loser: string; prior_valid_to: string | null }, [string]>(
        "SELECT loser, prior_valid_to FROM claim_supersessions WHERE winner = ?",
      ).all(loser.claim_id)) {
        const prior = getClaim(db, predecessor.loser);
        if (prior === null || guarded.has(prior.claim_id) || prior.receipt_id === null || prior.status !== "superseded" ||
            prior.superseded_by !== loser.claim_id) continue;
        persistClaim(db, { ...prior, superseded_by: winner.claim_id });
        writeSupersession(db, winner.claim_id, prior.claim_id, "R3", predecessor.prior_valid_to, at);
      }
    }
    persistClaim(db, { ...loser, status: "superseded", superseded_by: winner.claim_id,
      retracted_at: at, valid_to: minTimestamp(loser.valid_to, winner.valid_from) });
    // Written proposals remain discoverable by source deletion.
    db.query("UPDATE proposals SET status = 'withdrawn' WHERE proposal_id = ? AND status = 'pending'").run(loser.claim_id);
    writeSupersession(db, winner.claim_id, loser.claim_id, "R3", loser.valid_to, at);
  }
}

/**
 * A legacy claim without a key retires by exact identity.  It shares the
 * supersession journal and retrieval outbox transaction with keyed and typed
 * corrections, while ensuring a correction cannot broaden to a sibling.
 */
export function supersedeExactClaim(
  io: Pick<ClaimsIo, "db" | "retrieval">,
  winner: Claim,
  loserId: string,
  at: string,
): void {
  supersedeExactLegacyClaim(io, winner, loserId, null, at);
}

/** An explicit keyed replacement retires one value without its siblings. */
export function supersedeExactKeyedClaim(
  io: Pick<ClaimsIo, "db" | "retrieval">,
  winner: Claim,
  loserId: string,
  expectedKey: string,
  at: string,
): void {
  supersedeExactLegacyClaim(io, winner, loserId, expectedKey, at);
}

function supersedeExactLegacyClaim(
  io: Pick<ClaimsIo, "db" | "retrieval">,
  winner: Claim,
  loserId: string,
  expectedKey: string | null,
  at: string,
): void {
  const { db } = io;
  if (!db.inTransaction)
    throw new ClaimError("schema_invalid", "exact supersession requires the claim transaction");
  assertPositiveAuthorityMutationAllowed(db);
  const loser = getClaim(db, loserId);
  if (
    loser === null ||
    loser.status !== "live" ||
    loser.claim_key !== expectedKey ||
    (expectedKey !== null && (loser.subject !== winner.subject || loser.predicate !== winner.predicate ||
      AUTHORITY_TIERS[winner.authority] < AUTHORITY_TIERS[loser.authority])) ||
    winner.status !== "live" ||
    winner.claim_id === loserId
  )
    throw new ClaimError("schema_invalid", "exact correction target changed");
  const superseded = {
    ...loser,
    status: "superseded" as const,
    superseded_by: winner.claim_id,
    retracted_at: at,
    valid_to: minTimestamp(loser.valid_to, winner.valid_from),
  };
  persistClaim(db, superseded);
  writeSupersession(db, winner.claim_id, loser.claim_id, "R5", loser.valid_to, at);
  const retrieval = io.retrieval;
  const retrievalAllowed =
    sourcePolicyEpoch(db) === 0 ||
    (retrieval !== undefined &&
      isLocalSourcePort(retrieval) &&
      sourceEventsAllowed(db, superseded.provenance, {
        owner: true,
        purpose: "correction",
        port: retrieval,
      }));
  enqueueClaimRetrieval(db, retrievalAllowed ? io.retrieval?.descriptor.id : undefined, superseded, at);
}

/** Typed targeted correction shares the existing supersession journal and retrieval outbox transaction. */
export function supersedeExactWorldClaim(
  io: Pick<ClaimsIo, "db" | "retrieval">,
  winner: Claim,
  loserId: string,
  at: string,
): void {
  const { db } = io;
  if (!db.inTransaction)
    throw new ClaimError(
      "schema_invalid",
      "typed supersession requires the claim transaction",
    );
  assertPositiveAuthorityMutationAllowed(db);
  const loser = getClaim(db, loserId);
  const prior = readClaimV2Semantic(db, loserId);
  const next = readClaimV2Semantic(db, winner.claim_id);
  if (
    loser === null ||
    loser.status !== "live" ||
    winner.status !== "live" ||
    winner.authority !== "owner_correction" ||
    prior === null ||
    next === null ||
    prior.schema !== "kizuki.claim-meaning/v1" ||
    next.schema !== "kizuki.claim-meaning/v1" ||
    prior.discriminator !== "assertion" ||
    next.discriminator !== "assertion" ||
    prior.predicate !== next.predicate ||
    canonicalJson(prior.subject) !== canonicalJson(next.subject) ||
    winner.claim_id === loserId
  )
    throw new ClaimError("schema_invalid", "typed correction target changed");
  const priorValidTo = loser.valid_to;
  const superseded = {
    ...loser,
    status: "superseded" as const,
    superseded_by: winner.claim_id,
    retracted_at: at,
    valid_to: minTimestamp(loser.valid_to, winner.valid_from),
  };
  persistClaim(db, superseded);
  writeSupersession(db, winner.claim_id, loser.claim_id, "R5", priorValidTo, at);
  const retrieval = io.retrieval;
  const retrievalAllowed =
    sourcePolicyEpoch(db) === 0 ||
    (retrieval !== undefined &&
      isLocalSourcePort(retrieval) &&
      sourceEventsAllowed(db, superseded.provenance, {
        owner: true,
        purpose: "correction",
        port: retrieval,
      }));
  enqueueClaimRetrieval(db, retrievalAllowed ? io.retrieval?.descriptor.id : undefined, superseded, at);
}

function remainingProvenanceCount(db: Database, claim: Claim): number {
  if (!tableExists(db, "events") || claim.provenance.length === 0) return 0;
  const placeholders = claim.provenance.map(() => "?").join(", ");
  const row = db
    .query<{ n: number }, string[]>(
      `SELECT count(*) AS n FROM events WHERE event_id IN (${placeholders})`,
    )
    .get(...claim.provenance);
  return row?.n ?? 0;
}

export function markClaimsPurged(db: Database): string[] {
  if (!tableExists(db, "claims")) return [];
  const live = listClaims(db, { status: "live" });
  const purged: string[] = [];
  const at = new Date().toISOString();
  for (const claim of live) {
    if (!provenanceGone(db, claim)) continue;
    const next: Claim = { ...claim, status: "purged", retracted_at: at };
    persistClaim(db, next);
    purged.push(claim.claim_id);
  }
  return purged;
}

/** RFC 0002 §13.1: fully purged vs partially reduced provenance. */
export function markClaimsAfterPurge(
  db: Database,
  at: string,
): { purged: string[]; reduced: string[] } {
  if (!tableExists(db, "claims")) return { purged: [], reduced: [] };
  const purged: string[] = [];
  const reduced: string[] = [];
  let after: string | null = null;
  // Status changes while walking. Advance by immutable identity, never by an
  // offset into the shrinking live set, and finish only after an empty batch.
  for (;;) {
    const rows: ClaimRow[] = db.query<ClaimRow, string[]>(
      `SELECT * FROM claims
        WHERE status IN ('live', 'provenance_reduced')
          ${after === null ? "" : "AND claim_id > ?"}
        ORDER BY claim_id LIMIT 500`,
    ).all(...(after === null ? [] : [after]));
    if (rows.length === 0) break;
    after = rows[rows.length - 1]!.claim_id;
    for (const row of rows) {
      const claim = rowToClaim(row);
      const remaining = remainingProvenanceCount(db, claim);
      if (remaining === 0) {
        persistClaim(db, { ...claim, status: "purged", retracted_at: at });
        purged.push(claim.claim_id);
        continue;
      }
      if (remaining < claim.provenance.length && claim.status === "live") {
        persistClaim(db, { ...claim, status: "provenance_reduced" });
        reduced.push(claim.claim_id);
      }
    }
  }
  return { purged, reduced };
}

/** Internal prepared operation; source and claim facts are reloaded when applied. */
export interface PreparedClaimInsert {
  readonly db: Database;
  readonly signature: string;
  /** Revalidate without attaching support or renewing an existing semantic identity. */
  validate(): void;
  apply(): InsertClaimResult;
}

/** Exact deletion controls use current page authority; ordinary evidence stays external. */
function requireIncomingClaimOrigin(io: ClaimsIo, input: InsertClaimInput): boolean {
  const proposal = { ...input, frontmatter: input.frontmatter ?? {} };
  if (requiresSourceTombstoneBinding(io.db, proposal)) {
    requireSourceTombstoneProposal(io.db, proposal,
      io.vault_path === undefined ? undefined : { vault_path: io.vault_path });
    return true;
  }
  requireExternalEvents(io.db, input.provenance);
  return false;
}

/** Preparation may consult retrieval; application requires its caller's SQLite transaction. */
export async function prepareClaimInsert(
  io: ClaimsIo,
  input: InsertClaimInput,
): Promise<PreparedClaimInsert> {
  // A caller cannot alter the prepared draft while the semantic lookup waits.
  input = structuredClone(input);
  assertInput(input);
  if (input.world_admission !== undefined) {
    const admission = parseWorldAdmission(input.world_admission);
    if (admission === null) throw new ClaimError("schema_invalid", "world admission is invalid");
    if (!tableColumns(io.db, "claims").includes("is_world_typed")) throw new ClaimError("migration_required", "world admission requires ledger migration 32");
    // World meaning is not a second v1 claim shape. Keep legacy presentation
    // neutral: source-specific rendering belongs only in immutable support.
    input = {
      ...input,
      body: "",
      frontmatter: {},
      subject: null,
      predicate: null,
      object: null,
      subjects: [],
    };
  }
  io = { ...io };
  const scope = { owner: canonicalizeProducer(input.producer) !== "model" && !input.producer.startsWith("agent:"),
    model: canonicalizeProducer(input.producer) === "model",
    purpose: input.intent === "correct" ? "correction" as const : "derive" as const };
  const historical = historicalSourceWriteAllowed(io.historical_source_write, io.db, input.provenance, historicalClaimReplaySignature(input));
  if (!historical) requireSourceEvents(io.db, input.provenance, scope);
  resolveProvenance(io.db, input.provenance);
  requireIncomingClaimOrigin(io, input);
  if (sourcePolicyEpoch(io.db) > 0 && (!isLocalSourcePort(io.retrieval) ||
      !sourceEventsAllowed(io.db, input.provenance, { ...scope, ...(io.retrieval === undefined ? {} : { port: io.retrieval }) }))) {
    const { retrieval: _retrieval, ...local } = io;
    io = local;
  }
  // The v1 vector window cannot express the complete read grant: hidden
  // nominations would consume its cap before Core can filter them.
  let mode = io.visibility === undefined && input.world_admission === undefined ? retrievalDedupMode(io.retrieval) : "structural-only" as const;
  if (mode === "full" && await retrievalIsDegraded(io.retrieval)) mode = "structural-only";
  const nomination = await nominateSemantic(io, {
    body: input.body, subject: input.subject ?? input.subjects?.[0] ?? null, provenance: input.provenance,
  }, mode);
  mode = nomination.mode;
  const nomineeIds = nomination.claims.map(claim => claim.claim_id);
  return {
    db: io.db,
    signature: historicalClaimReplaySignature(input),
    validate() {
      if (!io.db.inTransaction) throw new Error("prepared claim requires a transaction");
      assertPositiveAuthorityMutationAllowed(io.db);
      if (!historical) requireSourceEvents(io.db, input.provenance, scope);
      resolveProvenance(io.db, input.provenance);
      requireIncomingClaimOrigin(io, input);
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
      const at = nowOf(io);
      const world = preparedWorldCommit(io.db, input, scope, at);
      const existing = world === null ? null : io.db.query<{ claim_id: string }, [string]>(
          "SELECT claim_id FROM claim_v2_semantics WHERE semantic_key=?",
        ).get(semanticKey(world.semantic));
      const existingClaim = existing === null ? null : getClaim(io.db, existing.claim_id);
      if (existing !== null && existingClaim === null) throw new ClaimError("schema_invalid", "world semantic parent is missing");
      const loadedOut: { events?: LoadedEventFact[] } = {};
      const result = applyClaimInsert(io, input, mode, nomineeIds, existingClaim, loadedOut);
      if (world !== null && (result.outcome === "stored" || result.outcome === "contested")) {
        commitClaimV2(io.db, result.outcome === "stored" ? result.claim.claim_id : result.incoming.claim_id, {
          ...world,
          scope: { ...world.scope, ...(io.deny_classes === undefined ? {} : { deny_classes: io.deny_classes }) },
          ...(io.visibility === undefined ? {} : { visibility: io.visibility }),
          accepted_world: acceptedWorldValues(input, loadedOut.events ?? loadEventFacts(io.db, input.provenance)),
        });
      } else if (world !== null && result.outcome === "duplicate") {
        commitClaimV2(io.db, result.claim.claim_id, {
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

/** One synchronous authority path shared by ordinary insertion and atomic extraction. */
function applyClaimInsert(
  io: ClaimsIo,
  input: InsertClaimInput,
  mode: DedupMode,
  semanticNomineeIds: readonly string[],
  worldSemanticMatch: Claim | null = null,
  loadedOut?: { events?: LoadedEventFact[] },
): InsertClaimResult {
  const at = nowOf(io);
  const sourceScope = { owner: canonicalizeProducer(input.producer) !== "model" && !input.producer.startsWith("agent:"), model: canonicalizeProducer(input.producer) === "model", purpose: input.intent === "correct" ? "correction" as const : "derive" as const,
    ...(io.deny_classes === undefined ? {} : { deny_classes: io.deny_classes }),
  };
  const historicalSignature = historicalClaimReplaySignature(input);
  const historicalInputAllowed = (): boolean => historicalSourceWriteAllowed(
    io.historical_source_write,
    io.db,
    input.provenance,
    historicalSignature,
  );
  if (!historicalInputAllowed() && !sourceEventsAllowed(io.db, input.provenance, sourceScope)) {
    requireSourceEvents(io.db, input.provenance, sourceScope);
  }
  resolveProvenance(io.db, input.provenance);

  const authorityBody=input.world_admission?.rendering.body ?? input.body;
  const producer = canonicalizeProducer(input.producer);
  const sourceControl = requireIncomingClaimOrigin(io, input);
  const subject = input.subject ?? input.subjects?.[0] ?? null;
  const predicate = input.predicate ?? null;
  const object = input.object ?? null;
  const polarity = input.polarity ?? "positive";
  let key = subject !== null && predicate !== null ? claimKey(subject, predicate) : null;
  if (input.page_correction_target !== undefined) {
    const target = getClaim(io.db, input.page_correction_target);
    if (input.intent !== "correct" || target === null || target.status !== "live" || !isSourcePageClaim(io.db, target) ||
        !target.provenance.every(id => input.provenance.includes(id))) {
      throw new ClaimError("schema_invalid", "source page correction target changed");
    }
    requireSourceEvents(io.db, target.provenance, sourceScope);
    key = pageClaimKey(target.frontmatter["x-connector"] as string,
      target.frontmatter["x-source-record-id"] as string, pageSource(io.db, target) ?? undefined);
  }
  const events = loadEventFacts(io.db, input.provenance);
  if (loadedOut !== undefined) loadedOut.events = events;
  const ownerAttested = events.some(event => event.taint === "owner" && event.text === authorityBody);
  const authorityProducer = producer === "owner" && !ownerAttested ? "deterministic" : producer;
  const authorityIntent = input.intent === "correct" && !ownerAttested ? undefined : input.intent;
  const authorityEvents = events.map(event => ({...event, taint: ownerAttested ? event.taint : "untrusted" as const}));
  const incomingConnectors = new Set(events.map((event) => event.connector_id));
  const incomingWindow = { valid_from: input.valid_from ?? at, valid_to: input.valid_to ?? null };
  const liveForKey = key === null ? [] : liveByKey(io.db, key, io.visibility);
  const hasCorroboration =
    key !== null &&
    liveForKey.some(
      (live) =>
        sourceEventsAllowed(io.db, live.provenance, sourceScope) &&
        externalEvidence(io.db, live.provenance) &&
        live.polarity === polarity &&
        objectsMatch(live.object, object) &&
        validityOverlaps(incomingWindow, live) &&
        loadEventFacts(io.db, live.provenance).some(
          (fact) => !incomingConnectors.has(fact.connector_id),
        ),
    );

  const assigned = sourceControl
    ? { authority: "connector_evidence" as const, confidence: 1, relayed_by: null }
    : authorityFor(
    {
      producer: authorityProducer,
      taint: input.taint ?? "clean",
      body: authorityBody,
      provenance: input.provenance,
      confidence: input.confidence,
      ...(authorityIntent === undefined ? {} : { intent: authorityIntent }),
      claim_key: key,
    },
    authorityEvents,
    {
      producer: input.producer === "owner" && !ownerAttested ? "deterministic" : input.producer,
      taint: input.taint ?? "clean",
      body: authorityBody,
      provenance: input.provenance,
      ...(authorityIntent === undefined ? {} : { intent: authorityIntent }),
      ...(input.relay_ceiling === undefined
        ? {}
        : { relayCeiling: input.relay_ceiling }),
      hasCorroboration,
    },
  );

  const frontmatter: Record<string, FrontmatterValue> = {
    ...(input.frontmatter ?? {}),
  };
  if (assigned.relayed_by !== null) {
    frontmatter["x-relayed-by"] = assigned.relayed_by;
  }

  const claim: Claim = {
    schema: CLAIM_SCHEMA,
    claim_id: input.claim_id ?? ulid(),
    kind: input.kind,
    target: input.target ?? null,
    subject,
    predicate,
    object,
    polarity,
    claim_key: key,
    body: input.body,
    frontmatter,
    provenance: [...input.provenance],
    subjects: [...(input.subjects ?? (subject !== null ? [subject] : []))],
    producer,
    model_ref: input.model_ref ?? null,
    authority: assigned.authority,
    confidence: assigned.confidence,
    sensitivity: labelClaimSensitivity(io.db, {
      events,
      event_hints: events.map((event) => event.sensitivity_hint),
      ...(input.sensitivity === undefined
        ? {}
        : input.intent === "correct"
          ? { owner_label: input.sensitivity, owner_override: true }
          : { model_label: input.sensitivity }),
    }).sensitivity,
    taint: storedTaint(input, events),
    valid_from: input.valid_from ?? at,
    valid_to: input.valid_to ?? null,
    asserted_at: at,
    retracted_at: null,
    status: "live",
    superseded_by: null,
    receipt_id: null,
    body_hash: hashBody(input.body),
    created_at: at,
    corroboration: 1,
    last_confirmed_at: at,
  };

  claim.sensitivity = sourceSensitivity(io.db, claim.provenance, claim.sensitivity);
  if (worldSemanticMatch !== null) {
    return { outcome: "duplicate", claim: worldSemanticMatch, dedup: mode };
  }
  // Outcome observations preserve the observer and immutable evidence basis.
  // Coalescing different observers would erase the independence we must prove.
  const outcomeEvidence = OUTCOME_PREDICATES.includes(claim.predicate as typeof OUTCOME_PREDICATES[number]);
  const exact = input.world_admission === undefined
    ? findExact(io.db, claim.kind, claim.target, claim.body_hash, io.visibility, outcomeEvidence ? claim : undefined)
    : null;
  if (exact !== null && sourceControl) {
    requireSourceTombstoneProposal(io.db, exact,
      io.vault_path === undefined ? undefined : { vault_path: io.vault_path });
    return { outcome: "duplicate", claim: exact, dedup: mode };
  }
  if (exact !== null && (input.page_correction_target === undefined ||
      (exact.status === "live" && exact.claim_key === key && exact.authority === "owner_correction")) &&
      externalEvidence(io.db, exact.provenance) && (sourceEventsAllowed(io.db, exact.provenance, sourceScope) ||
      (historicalInputAllowed() && exact.model_ref === (input.model_ref ?? null) &&
       JSON.stringify(exact.provenance) === JSON.stringify(input.provenance)))) {
    // A stricter label is not new evidence and must not renew confirmation.
    const sensitivity = stricter(exact.sensitivity, claim.sensitivity);
    if (sensitivity !== exact.sensitivity) {
      io.db.query("UPDATE claims SET sensitivity = ? WHERE claim_id = ?")
        .run(sensitivity, exact.claim_id);
      const relabeled = { ...exact, sensitivity };
      enqueueClaimRetrieval(io.db, io.retrieval?.descriptor.id, relabeled, at);
      return { outcome: "duplicate", claim: relabeled, dedup: mode };
    }
    return { outcome: "duplicate", claim: exact, dedup: mode };
  }

  const structuralCandidates = [
    ...liveForKey,
    ...semanticNomineeIds.map(id => getClaim(io.db, id)).filter((candidate): candidate is Claim => candidate !== null && candidate.status === "live" && (io.visibility?.canRead(candidate) ?? true)),
  ];
  const structural = structuralCandidates.find((live) =>
    // A source-page correction replaces complete prose, not just its parsed object.
    !outcomeEvidence && input.page_correction_target === undefined &&
    sourceEventsAllowed(io.db, live.provenance, sourceScope) && externalEvidence(io.db, live.provenance) && structuralMatch(claim, live),
  );
  // Same key + polarity + object is corroboration, including a second
  // owner denial of the same reading. `intent: "correct"` still reaches
  // conflict/R5 when the object or polarity differs (RFC 0002 §5.2, §6.3).
  if (structural !== undefined) {
    const confirmed = corroborate(io.db, structural, claim, at);
    if (confirmed !== structural) enqueueClaimRetrieval(io.db, io.retrieval?.descriptor.id, confirmed, at);
    return { outcome: "duplicate", claim: confirmed, dedup: mode };
  }

  const conflicts = liveForKey.filter((live) =>
    sourceEventsAllowed(io.db, live.provenance, sourceScope) && externalEvidence(io.db, live.provenance) && claimsConflict(toConflict(claim), toConflict(live, provenanceGone(io.db, live))),
  );

  // Admission must succeed against every live conflict before changing any of them.
  const resolutions = conflicts.map((live) => {
    const purged = provenanceGone(io.db, live);
    const resolution = resolveConflict(
      toConflict(claim),
      toConflict(purged ? { ...live, status: "purged" } : live, purged),
    );
    return { live, purged, resolution };
  });
  const incomingStatus: ClaimStatus = resolutions.some(({ resolution }) =>
    resolution.action === "skip" ||
    (resolution.action === "supersede" && resolution.winner === "live"),
  ) ? "skipped" : "live";
  const superseded: { claim_id: string; rule: ConflictRule }[] = [];
  let contestedAgainst: Claim | null = null;

  if (incomingStatus === "live") {
    for (const { live, purged, resolution } of resolutions) {
      if (purged && live.status !== "purged") {
        persistClaim(io.db, { ...live, status: "purged", retracted_at: at });
      }
      if (resolution.action === "contested") {
        contestedAgainst = live;
        continue;
      }
      if (resolution.action === "supersede" && resolution.winner === "incoming") {
        const prior = live.valid_to;
        persistClaim(io.db, {
          ...live,
          status: "superseded",
          superseded_by: claim.claim_id,
          retracted_at: at,
          valid_to: minTimestamp(live.valid_to, claim.valid_from),
        });
        writeSupersession(io.db, claim.claim_id, live.claim_id, resolution.rule, prior, at);
        enqueueClaimRetrieval(io.db, io.retrieval?.descriptor.id, live, at);
        superseded.push({ claim_id: live.claim_id, rule: resolution.rule });
      }
    }
  }

  const stored: Claim = { ...claim, status: incomingStatus };
  insertRow(io.db, stored, input.world_admission !== undefined);
  if (incomingStatus !== "skipped") {
    enqueueClaimRetrieval(io.db, io.retrieval?.descriptor.id, stored, at);
  }

  if (incomingStatus === "skipped") {
    return {
      outcome: "skipped",
      reason: "below_authority",
      claim: stored,
      dedup: mode,
    };
  }
  if (contestedAgainst !== null) {
    return {
      outcome: "contested",
      incoming: stored,
      live: contestedAgainst,
      dedup: mode,
    };
  }
  return { outcome: "stored", claim: stored, dedup: mode, superseded };
}

export async function insertClaim(
  io: ClaimsIo,
  input: InsertClaimInput,
): Promise<InsertClaimResult> {
  if (io.db.inTransaction) throw new Error("claim insertion requires a top-level transaction");
  initClaims(io.db);
  const prepared = await prepareClaimInsert(io, input);
  if (io.db.inTransaction) throw new Error("claim insertion requires a top-level transaction");
  const result = io.db.transaction(() => prepared.apply()).immediate();
  await retryRetrievalOps(io);
  return result;
}

export async function semanticDuplicates(
  io: ClaimsIo,
  incoming: Claim,
): Promise<Claim[]> {
  if (sourcePolicyEpoch(io.db) > 0 && !isLocalSourcePort(io.retrieval)) return [];
  requireSourceEvents(io.db, incoming.provenance, { owner: true, purpose: "derive", ...(io.retrieval === undefined ? {} : { port: io.retrieval }) });
  const mode = retrievalDedupMode(io.retrieval);
  const nominated = await nominateSemantic(io, incoming, mode);
  return nominated.claims.filter((candidate) => {
    if (!sourceEventsAllowed(io.db, candidate.provenance, { owner: true, purpose: "derive" }) || !externalEvidence(io.db, candidate.provenance) || incoming.claim_key === null) return false;
    return candidate.claim_key === incoming.claim_key;
  });
}

export { normalizeObject };
