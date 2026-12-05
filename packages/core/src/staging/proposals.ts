import { Database } from "bun:sqlite";
import { assertPositiveAuthorityMutationAllowed } from "../canon/positive-authority";
import type { Sensitivity } from "../agents/types";
import { contentSignature, pageClaimKey } from "../claims/hash";
import { initClaims } from "../claims/init";
import { claimsCompatibilityReady } from "../claims/schema";
import { supersedePageRevisions } from "../claims/store";
import { openLedger } from "../ledger/db";
import { LEDGER_SCHEMA_VERSION } from "../ledger/serve-open";
import { tableColumns, tableExists } from "../ledger/schema";
import {
  canonicalizeProducer,
  isAuthorityTier,
  isProducer,
  PROPOSAL_KINDS,
} from "../contracts/proposal";
import type {
  AuthorityTier,
  ClaimTaint,
  FrontmatterValue,
  Producer,
  ProposalKind,
} from "../contracts/proposal";
import { requireExternalEvents } from "../ledger/event-origin";
import { requiresSourceTombstoneBinding, requireSourceTombstoneProposal } from "../canon/source-tombstone";
import type { SourceTombstoneContext } from "../canon/source-tombstone";
import { labelClaimSensitivity } from "../sensitivity/store";
import { stricter } from "../sensitivity/resolve";
import { cloneExactJson, isNonEmptyString, isPlainObject } from "../util/validate";
import { ulid } from "../util/ulid";
import { sourceRoots } from "../claims/source-roots";
import { NAMESPACED_SUBJECT_MAX } from "./subjects";

/**
 * Compatibility seam over the claims table (RFC 0002 §4.3). New callers
 * should use `insertClaim`. Identical content still dedupes; there is no
 * owner review queue and no rejection-suppression poison.
 */

export const STAGING_STATUSES = [
  "pending",
  "promoted",
  "rejected",
  "withdrawn",
] as const;
export type StagingStatus = (typeof STAGING_STATUSES)[number];

export type { FrontmatterScalar, FrontmatterValue } from "../contracts/proposal";

/** The longest proposal body staging files; a longer one is refused. */
export const MAX_PROPOSAL_BODY_CHARS = 64_000;
const MAX_FRONTMATTER_KEYS = 64;
const MAX_SUBJECTS = 64;
const MAX_PROVENANCE = 64;
const FRONTMATTER_OWNED = new Set(["type", "title"]);

export interface ProposalInput {
  kind: ProposalKind;
  /** Canon page this targets; null means the writer arbitrates. */
  target?: string | null;
  body: string;
  frontmatter: Record<string, FrontmatterValue>;
  provenance: string[];
  subjects?: string[];
  producer: Producer;
  confidence: number;
  sensitivity?: Sensitivity;
  taint?: ClaimTaint;
  authority?: AuthorityTier;
  /**
   * The conflict key of a page whose later revisions replace this one. Absent
   * for every proposal that adds to a page rather than replacing it.
   */
  claim_key?: string | null;
}

export interface StagedProposal {
  proposal_id: string;
  kind: ProposalKind;
  target: string | null;
  body: string;
  frontmatter: Record<string, FrontmatterValue>;
  provenance: string[];
  subjects: string[];
  producer: Producer;
  confidence: number;
  status: StagingStatus;
  created_at: string;
  body_hash: string;
  content_hash: string;
  sensitivity: Sensitivity;
  taint: ClaimTaint;
  authority: AuthorityTier;
}

export type FileProposalResult =
  | { outcome: "stored"; proposal: StagedProposal }
  | { outcome: "duplicate"; proposal: StagedProposal };

export class StagingError extends Error {
  override name = "StagingError";
}

interface ProposalRow {
  proposal_id: string;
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
  content_hash: string;
}

interface JoinedProposalRow extends ProposalRow {
  claim_present: string | null;
  claim_status: string | null;
  claim_key: string | null;
  claim_sensitivity: string | null;
  claim_taint: string | null;
  claim_authority: string | null;
  claim_provenance: string | null;
  claim_corroboration: number | null;
}

function ledgerSchemaCurrentFast(db: Database): boolean {
  if (!tableExists(db, "schema_version")) return false;
  try {
    const hasId = tableColumns(db, "schema_version").includes("id");
    if (hasId) {
      const rows = db
        .query<{ id: number; version: number }, []>("SELECT id, version FROM schema_version")
        .all();
      return rows.length === 1 && rows[0]!.id === 1 && rows[0]!.version === LEDGER_SCHEMA_VERSION;
    }
    const rows = db
      .query<{ version: number }, []>("SELECT version FROM schema_version")
      .all();
    return rows.length === 1 && rows[0]!.version === LEDGER_SCHEMA_VERSION;
  } catch {
    return false;
  }
}

export function initStaging(db: Database): void {
  if (claimsCompatibilityReady(db) && ledgerSchemaCurrentFast(db)) return;
  initClaims(db);
}

export function openStagingDb(path: string): Database {
  return openLedger(path, { includeStaging: true });
}

export function hashBody(body: string): string {
  return new Bun.CryptoHasher("sha256").update(body).digest("hex");
}

function nowRfc3339(): string {
  return new Date().toISOString();
}

function isFrontmatterValue(value: unknown): value is FrontmatterValue {
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return true;
  }
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        typeof item === "string" ||
        typeof item === "number" ||
        typeof item === "boolean",
    )
  );
}

function parseJsonObject(raw: string): Record<string, FrontmatterValue> {
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainObject(parsed)) {
    throw new StagingError("frontmatter: stored value is not an object");
  }
  return parsed as Record<string, FrontmatterValue>;
}

function parseStringArray(raw: string, field: string): string[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === "string")) {
    throw new StagingError(`${field}: stored value is not a string array`);
  }
  return parsed;
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function claimLabels(
  db: Database,
  proposalId: string,
): {
  sensitivity: Sensitivity;
  taint: ClaimTaint;
  authority: AuthorityTier;
} {
  const defaults = {
    sensitivity: "private" as const,
    taint: "quoted" as const,
    authority: "connector_evidence" as const,
  };
  if (!tableExists(db, "claims")) return defaults;
  const row = db
    .query<
      { sensitivity: string | null; taint: string; authority: string },
      [string]
    >(
      "SELECT sensitivity, taint, authority FROM claims WHERE claim_id = ?",
    )
    .get(proposalId);
  if (row === null) return defaults;
  return {
    sensitivity: (row.sensitivity ?? "private") as Sensitivity,
    taint: row.taint === "clean" ? "clean" : "quoted",
    authority: isAuthorityTier(row.authority)
      ? row.authority
      : "connector_evidence",
  };
}

function rowToProposal(db: Database, row: ProposalRow): StagedProposal {
  return {
    proposal_id: row.proposal_id,
    kind: row.kind as ProposalKind,
    target: row.target,
    body: row.body,
    frontmatter: parseJsonObject(row.frontmatter),
    provenance: parseStringArray(row.provenance, "provenance"),
    subjects: parseStringArray(row.subjects, "subjects"),
    producer: row.producer as Producer,
    confidence: row.confidence,
    status: row.status as StagingStatus,
    created_at: row.created_at,
    body_hash: row.body_hash,
    content_hash: row.content_hash,
    ...claimLabels(db, row.proposal_id),
  };
}

function validateInput(input: ProposalInput): void {
  if (input.kind === "purge_review") {
    throw new StagingError("kind: purge_review is retained for historical compatibility only");
  }
  if (!(PROPOSAL_KINDS as readonly string[]).includes(input.kind)) {
    throw new StagingError(
      `kind: must be one of ${PROPOSAL_KINDS.join(" | ")}`,
    );
  }
  if (typeof input.body !== "string") {
    throw new StagingError("body: must be a string");
  }
  if (input.body.length > MAX_PROPOSAL_BODY_CHARS) {
    throw new StagingError(`body: must be at most ${MAX_PROPOSAL_BODY_CHARS} characters`);
  }
  if (!Array.isArray(input.provenance) || input.provenance.length === 0) {
    throw new StagingError("provenance: must name at least one event_id");
  }
  if (input.provenance.length > MAX_PROVENANCE) {
    throw new StagingError(
      `provenance: must name at most ${MAX_PROVENANCE} event_ids`,
    );
  }
  if (!input.provenance.every(isNonEmptyString)) {
    throw new StagingError(
      "provenance: every entry must be a non-empty string",
    );
  }
  if (!isProducer(input.producer)) {
    throw new StagingError(
      'producer: must be "deterministic", "llm", "model", "owner", or "agent:<id>"',
    );
  }
  if (
    typeof input.confidence !== "number" ||
    !Number.isFinite(input.confidence) ||
    input.confidence < 0 ||
    input.confidence > 1
  ) {
    throw new StagingError("confidence: must be a number in [0, 1]");
  }
  if (input.target !== undefined && input.target !== null) {
    if (typeof input.target !== "string" || input.target.length === 0) {
      throw new StagingError("target: must be null or a non-empty string");
    }
    if (input.target.length > NAMESPACED_SUBJECT_MAX) {
      throw new StagingError(
        `target: must be at most ${NAMESPACED_SUBJECT_MAX} characters`,
      );
    }
  }
  if (!isPlainObject(input.frontmatter)) {
    throw new StagingError("frontmatter: must be a plain object");
  }
  const keys = Object.keys(input.frontmatter);
  if (keys.length > MAX_FRONTMATTER_KEYS) {
    throw new StagingError(
      `frontmatter: must have at most ${MAX_FRONTMATTER_KEYS} keys`,
    );
  }
  for (const key of keys) {
    if (!FRONTMATTER_OWNED.has(key) && !key.startsWith("x-")) {
      throw new StagingError(
        `frontmatter: ${key} is unknown; extensions must start with "x-"`,
      );
    }
    if (!isFrontmatterValue(input.frontmatter[key])) {
      throw new StagingError(
        "frontmatter: values must be scalars or scalar arrays",
      );
    }
  }
  const subjects = input.subjects ?? [];
  if (!Array.isArray(subjects) || !subjects.every((item) => typeof item === "string")) {
    throw new StagingError("subjects: must be a string array");
  }
  if (subjects.length > MAX_SUBJECTS) {
    throw new StagingError(`subjects: must name at most ${MAX_SUBJECTS} ids`);
  }
  if (!subjects.every((id) => isNonEmptyString(id) && id.length <= NAMESPACED_SUBJECT_MAX)) {
    throw new StagingError(
      `subjects: every entry must be a non-empty string of at most ${NAMESPACED_SUBJECT_MAX} characters`,
    );
  }
  if (input.taint !== undefined && input.taint !== "clean" && input.taint !== "quoted") {
    throw new StagingError('taint: must be "clean" or "quoted"');
  }
  if (input.authority !== undefined && !isAuthorityTier(input.authority)) {
    throw new StagingError("authority: must be a known authority tier");
  }
  if (input.claim_key != null && !/^[0-9a-f]{64}$/.test(input.claim_key)) {
    throw new StagingError("claim_key: must be 64 lowercase hex characters");
  }
}

function resolveAndLoadEventFacts(
  db: Database,
  ids: readonly string[],
): { events: { event_id: string; connector_id: string }[]; hints: unknown[] } {
  if (!tableExists(db, "events")) {
    throw new StagingError("provenance: events table is missing");
  }
  const lookup = db.query<
    { connector_id: string; sensitivity_hint: string | null },
    [string]
  >("SELECT connector_id, sensitivity_hint FROM events WHERE event_id = ?");
  const events: { event_id: string; connector_id: string }[] = [];
  const hints: unknown[] = [];
  for (const id of ids) {
    const row = lookup.get(id);
    if (row === null) {
      throw new StagingError(
        "provenance: one or more event_ids do not resolve in the ledger",
      );
    }
    hints.push(row.sensitivity_hint);
    events.push({ event_id: id, connector_id: row.connector_id });
  }
  return { events, hints };
}

function resolveLabelsFromFacts(
  db: Database,
  input: ProposalInput,
  facts: { events: { event_id: string; connector_id: string }[]; hints: unknown[] },
): {
  sensitivity: Sensitivity;
  taint: ClaimTaint;
  authority: AuthorityTier;
} {
  const sensitivity = labelClaimSensitivity(db, {
    events: facts.events,
    event_hints: facts.hints,
    ...(input.sensitivity === undefined
      ? {}
      : { model_label: input.sensitivity }),
  }).sensitivity;
  return {
    sensitivity,
    taint: input.taint ?? "quoted",
    authority: input.authority ?? "connector_evidence",
  };
}

function lookupSignatureRow(db: Database, contentHash: string): JoinedProposalRow | null {
  return db
    .query<JoinedProposalRow, [string]>(
      `SELECT p.*,
              c.claim_id AS claim_present,
              c.status AS claim_status,
              c.claim_key AS claim_key,
              c.sensitivity AS claim_sensitivity,
              c.taint AS claim_taint,
              c.authority AS claim_authority,
              c.provenance AS claim_provenance,
              c.corroboration AS claim_corroboration
         FROM proposals p LEFT JOIN claims c ON c.claim_id = p.proposal_id
        WHERE p.content_hash = ?
          AND (c.status = 'live' OR (c.claim_id IS NULL AND p.status IN ('pending', 'promoted')))
        ORDER BY CASE p.status WHEN 'pending' THEN 0 ELSE 1 END,
                 p.created_at, p.proposal_id
        LIMIT 1`,
    )
    .get(contentHash);
}

function joinedRowToProposal(row: JoinedProposalRow): StagedProposal {
  const hasClaim = row.claim_present !== null;
  return {
    proposal_id: row.proposal_id,
    kind: row.kind as ProposalKind,
    target: row.target,
    body: row.body,
    frontmatter: parseJsonObject(row.frontmatter),
    provenance: parseStringArray(row.provenance, "provenance"),
    subjects: parseStringArray(row.subjects, "subjects"),
    producer: row.producer as Producer,
    confidence: row.confidence,
    status: row.status as StagingStatus,
    created_at: row.created_at,
    body_hash: row.body_hash,
    content_hash: row.content_hash,
    sensitivity: (hasClaim ? (row.claim_sensitivity ?? "private") : "private") as Sensitivity,
    taint: hasClaim && row.claim_taint === "clean" ? "clean" : "quoted",
    authority:
      hasClaim && row.claim_authority !== null && isAuthorityTier(row.claim_authority)
        ? row.claim_authority
        : "connector_evidence",
  };
}

function hasIndependentSourceRoot(
  db: Database,
  existingIds: readonly string[],
  incomingIds: readonly string[],
): boolean {
  if (incomingIds.length === 0) return false;
  if (existingIds.length === 0) return sourceRoots(db, incomingIds).size > 0;
  const existingSet = new Set(existingIds);
  const lookupEvent = db.query<
    { connector_id: string; source_record_id: string; source_key: string | null },
    [string]
  >(
    `SELECT e.connector_id, e.source_record_id, b.source_key
       FROM events e LEFT JOIN source_event_bindings b ON b.event_id = e.event_id
      WHERE e.event_id = ?`,
  );
  const sameRecord = db.query<
    { event_id: string; source_key: string | null },
    [string, string]
  >(
    `SELECT e.event_id, b.source_key
       FROM events e LEFT JOIN source_event_bindings b ON b.event_id = e.event_id
      WHERE e.connector_id = ? AND e.source_record_id = ?`,
  );
  for (const incomingId of incomingIds) {
    const inc = lookupEvent.get(incomingId);
    if (inc === null) continue;
    const incKey = inc.source_key ?? inc.connector_id;
    let matched = false;
    for (const peer of sameRecord.all(inc.connector_id, inc.source_record_id)) {
      if (existingSet.has(peer.event_id) && (peer.source_key ?? inc.connector_id) === incKey) {
        matched = true;
        break;
      }
    }
    if (!matched) return true;
  }
  return false;
}

function signatureOf(
  input: Pick<
    StagedProposal,
    "kind" | "target" | "body" | "frontmatter" | "subjects" | "producer" | "confidence"
  >,
  claimKey: string | null = null,
): string {
  return contentSignature({
    kind: input.kind,
    target: input.target,
    body: input.body,
    frontmatter: input.frontmatter,
    subjects: input.subjects,
    producer: canonicalizeProducer(input.producer),
    confidence: input.confidence,
    claim_key: claimKey,
  });
}

function compatStatusToClaim(status: StagingStatus): string {
  switch (status) {
    case "pending":
      // A filed claim is live. There is no review queue and no pending
      // holding pen: the receipted writer acts on live rows (RFC 0002 §4.3).
      return "live";
    case "promoted":
      return "live";
    case "rejected":
      return "superseded";
    case "withdrawn":
      return "skipped";
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

function insertCompatClaim(
  db: Database,
  proposal: StagedProposal,
  status: StagingStatus,
  claimKey: string | null,
  serialized?: { frontmatter: string; provenance: string; subjects: string },
): void {
  if (!tableExists(db, "claims")) return;
  const subject = proposal.subjects[0] ?? null;
  const producer = canonicalizeProducer(proposal.producer);
  const inserted = db.query(
    `INSERT OR IGNORE INTO claims
       (claim_id, kind, target, body, frontmatter, provenance, subjects,
        producer, confidence, status, created_at, body_hash, content_hash,
        subject, predicate, object, polarity, claim_key, authority,
        sensitivity, taint, model_ref, valid_from, valid_to, asserted_at,
        retracted_at, superseded_by, receipt_id, corroboration, last_confirmed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'positive', ?,
             ?, ?, ?, NULL, ?, NULL, ?,
             ?, NULL, NULL, 1, ?)`,
  ).run(
    proposal.proposal_id,
    proposal.kind,
    proposal.target,
    proposal.body,
    serialized?.frontmatter ?? JSON.stringify(proposal.frontmatter),
    serialized?.provenance ?? JSON.stringify(proposal.provenance),
    serialized?.subjects ?? JSON.stringify(proposal.subjects),
    producer,
    proposal.confidence,
    compatStatusToClaim(status),
    proposal.created_at,
    proposal.body_hash,
    proposal.content_hash,
    subject,
    claimKey,
    proposal.authority,
    proposal.sensitivity,
    proposal.taint,
    proposal.created_at,
    proposal.created_at,
    status === "withdrawn" ? proposal.created_at : null,
    proposal.created_at,
  );
  if (inserted.changes !== 1) {
    throw new StagingError(
      "claim: content signature already occupies a live row",
    );
  }
}

function corroborateCompatClaim(
  db: Database,
  proposal: StagedProposal,
  provenance: readonly string[],
  at: string,
  bump: boolean,
  liveRow?: { claim_id: string; provenance: string; corroboration: number; sensitivity: string | null } | null,
): void {
  if (!tableExists(db, "claims")) return;
  const live = liveRow !== undefined
    ? liveRow
    : db
        .query<
          { claim_id: string; provenance: string; corroboration: number; sensitivity: string | null },
          [string]
        >(
          `SELECT claim_id, provenance, corroboration, sensitivity
             FROM claims WHERE claim_id = ? AND status = 'live'`,
        )
        .get(proposal.proposal_id);
  if (live === null) return;
  const current = parseStringArray(live.provenance, "provenance");
  const merged = uniqueStrings([...current, ...provenance]);
  const sensitivity = stricter(
    (live.sensitivity ?? "private") as Sensitivity,
    proposal.sensitivity,
  );
  // Every new citation is kept as evidence; only a source record the claim did
  // not already rest on is a further witness.
  const confirmed = bump && hasIndependentSourceRoot(db, current, provenance);
  db.query(
    `UPDATE claims
        SET provenance = ?, corroboration = ?,
            last_confirmed_at = CASE WHEN ? THEN ? ELSE last_confirmed_at END,
            sensitivity = ?
      WHERE claim_id = ?`,
  ).run(
    JSON.stringify(merged),
    confirmed ? live.corroboration + 1 : live.corroboration,
    bump ? 1 : 0,
    at,
    sensitivity,
    live.claim_id,
  );
}

function vacateSignature(
  db: Database,
  proposalId: string,
  contentHash: string,
): void {
  db.query("UPDATE proposals SET content_hash = ? WHERE proposal_id = ?").run(
    contentHash,
    proposalId,
  );
  if (!tableExists(db, "claims")) return;
  db.query("UPDATE claims SET content_hash = ? WHERE claim_id = ?").run(
    contentHash,
    proposalId,
  );
}

function updateCompatClaim(
  db: Database,
  proposalId: string,
  status: StagingStatus,
): void {
  if (!tableExists(db, "claims")) return;
  const retracted = status === "withdrawn" || status === "rejected"
    ? nowRfc3339()
    : null;
  db.query(
    "UPDATE claims SET status = ?, retracted_at = ? WHERE claim_id = ?",
  ).run(compatStatusToClaim(status), retracted, proposalId);
}

export { isSourceTombstoneProposal } from "../canon/source-tombstone";

/**
 * Idempotent file. Semantic fields form the content signature. A later
 * sighting with new provenance corroborates the live row. A withdrawn or
 * rejected historical row does not block improved evidence.
 */
export function fileProposal(
  db: Database,
  input: ProposalInput,
  context?: SourceTombstoneContext,
): FileProposalResult {
  const errors: string[] = [];
  const snapshot = cloneExactJson(input, "proposal", {
    maxDepth: 32, maxKeysPerObject: 512, maxArrayLength: 4096,
    maxStringBytes: 4_194_304, maxKeyBytes: 2048, maxTotalBytes: 8_388_608,
  }, errors);
  if (snapshot === undefined || snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    throw new StagingError("proposal: bounded exact JSON data is required");
  }
  input = snapshot as unknown as ProposalInput;
  validateInput(input);
  initStaging(db);

  const bodyHash = hashBody(input.body);
  const target = input.target ?? null;
  const provenance = uniqueStrings(input.provenance);
  const eventFacts = resolveAndLoadEventFacts(db, provenance);
  const subjects = [...(input.subjects ?? [])];
  const labels = resolveLabelsFromFacts(db, input, eventFacts);
  let claimKey = input.claim_key ?? null;
  const connector = input.frontmatter["x-connector"];
  const record = input.frontmatter["x-source-record-id"];
  if (typeof connector === "string" && typeof record === "string" &&
      claimKey === pageClaimKey(connector, record)) {
    const bindings = provenance.map(id => db.query<{ source_key: string }, [string]>(
      "SELECT source_key FROM source_event_bindings WHERE event_id = ?",
    ).get(id)?.source_key ?? null);
    if (new Set(bindings).size !== 1) throw new StagingError("page provenance must belong to one source");
    claimKey = pageClaimKey(connector, record, bindings[0] ?? undefined);
  }
  const contentHash = signatureOf({
    kind: input.kind,
    target,
    body: input.body,
    frontmatter: input.frontmatter,
    subjects,
    producer: input.producer,
    confidence: input.confidence,
  }, claimKey);

  const file = db.transaction((): FileProposalResult => {
    const sourceDeletion = requiresSourceTombstoneBinding(db, input);
    if (sourceDeletion) requireSourceTombstoneProposal(db, input, context);
    else requireExternalEvents(db, provenance);
    const existing = lookupSignatureRow(db, contentHash);
    if (existing !== null) {
      const current = joinedRowToProposal(existing);
      const storedKey = existing.claim_key ?? null;
      if (signatureOf(current, storedKey) === contentHash) {
        // An identical page delivery is still captured in the ledger, but
        // cannot amend a claim guarded by an unfinished receipted write.
        if (claimKey !== null && tableExists(db, "canon_write_intents") &&
            db.query("SELECT 1 FROM canon_write_intents LIMIT 1").get() !== null) {
          return { outcome: "duplicate", proposal: current };
        }
        if (sourceDeletion) requireSourceTombstoneProposal(db, current, context);
        const merged = uniqueStrings([...current.provenance, ...provenance]);
        const grew = merged.length !== current.provenance.length;
        const sensitivity = stricter(current.sensitivity, labels.sensitivity);
        if (grew || sensitivity !== current.sensitivity) assertPositiveAuthorityMutationAllowed(db);
        if (grew) {
          db.query(
            "UPDATE proposals SET provenance = ? WHERE proposal_id = ?",
          ).run(JSON.stringify(merged), current.proposal_id);
        }
        if (grew || sensitivity !== current.sensitivity) {
          const liveRow =
            existing.claim_present !== null && existing.claim_status === "live"
              ? {
                  claim_id: existing.claim_present,
                  provenance: existing.claim_provenance ?? "[]",
                  corroboration: existing.claim_corroboration ?? 1,
                  sensitivity: existing.claim_sensitivity,
                }
              : null;
          corroborateCompatClaim(
            db,
            { ...current, provenance: merged, sensitivity },
            provenance,
            nowRfc3339(),
            grew,
            liveRow,
          );
        }
        return {
          outcome: "duplicate",
          proposal: {
            ...current,
            provenance: merged,
            sensitivity:
              existing.claim_present !== null && existing.claim_status === "live"
                ? sensitivity
                : current.sensitivity,
          },
        };
      }
      // The unique slot is the live signature. A pending row whose stored
      // fields no longer hash to this content_hash does not occupy it.
      assertPositiveAuthorityMutationAllowed(db);
      vacateSignature(db, current.proposal_id, signatureOf(current, storedKey));
    }

    assertPositiveAuthorityMutationAllowed(db);
    const proposal: StagedProposal = {
      proposal_id: ulid(),
      kind: input.kind,
      target,
      body: input.body,
      frontmatter: input.frontmatter,
      provenance,
      subjects,
      producer: input.producer,
      confidence: input.confidence,
      status: "pending",
      created_at: nowRfc3339(),
      body_hash: bodyHash,
      content_hash: contentHash,
      ...labels,
    };

    const frontmatterJson = JSON.stringify(proposal.frontmatter);
    const provenanceJson = JSON.stringify(proposal.provenance);
    const subjectsJson = JSON.stringify(proposal.subjects);

    db.query(
      `INSERT INTO proposals
         (proposal_id, kind, target, body, frontmatter, provenance, subjects,
          producer, confidence, status, created_at, body_hash, content_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      proposal.proposal_id,
      proposal.kind,
      proposal.target,
      proposal.body,
      frontmatterJson,
      provenanceJson,
      subjectsJson,
      proposal.producer,
      proposal.confidence,
      proposal.status,
      proposal.created_at,
      proposal.body_hash,
      proposal.content_hash,
    );
    insertCompatClaim(db, proposal, "pending", claimKey, {
      frontmatter: frontmatterJson,
      provenance: provenanceJson,
      subjects: subjectsJson,
    });
    if (claimKey !== null) supersedePageRevisions(db, proposal.proposal_id, proposal.created_at);

    return { outcome: "stored", proposal };
  });

  return file.immediate();
}

export function getProposal(
  db: Database,
  proposalId: string,
): StagedProposal | null {
  const row = db
    .query("SELECT * FROM proposals WHERE proposal_id = ?")
    .get(proposalId) as ProposalRow | null;
  return row === null ? null : rowToProposal(db, row);
}

export interface ListProposalsOptions {
  status?: StagingStatus;
  kind?: ProposalKind;
  limit?: number;
}

export function listProposals(
  db: Database,
  opts: ListProposalsOptions = {},
): StagedProposal[] {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (opts.status !== undefined) {
    clauses.push("status = ?");
    params.push(opts.status);
  }
  if (opts.kind !== undefined) {
    clauses.push("kind = ?");
    params.push(opts.kind);
  }
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
  const limit = opts.limit ?? 200;
  const rows = db
    .query(
      `SELECT * FROM proposals${where} ORDER BY created_at, proposal_id LIMIT ?`,
    )
    .all(...params, limit) as ProposalRow[];
  return rows.map((row) => rowToProposal(db, row));
}

export function setProposalStatus(
  db: Database,
  proposalId: string,
  status: StagingStatus,
  _reason?: string,
): StagedProposal {
  if (!(STAGING_STATUSES as readonly string[]).includes(status)) {
    throw new StagingError(
      `status: must be one of ${STAGING_STATUSES.join(" | ")}`,
    );
  }
  if (status !== "withdrawn") {
    throw new StagingError(
      "status: legacy writes only withdraw pending rows; claim transitions are receipt-driven",
    );
  }

  const apply = db.transaction((): StagedProposal => {
    const existing = getProposal(db, proposalId);
    if (existing === null) {
      throw new StagingError(`proposal ${proposalId} does not exist`);
    }
    if (existing.status !== "pending") {
      throw new StagingError(
        `status: cannot withdraw a ${existing.status} proposal`,
      );
    }
    assertPositiveAuthorityMutationAllowed(db);
    db.query("UPDATE proposals SET status = ? WHERE proposal_id = ?").run(
      status,
      proposalId,
    );
    updateCompatClaim(db, proposalId, status);
    return { ...existing, status };
  });

  return apply.immediate();
}
