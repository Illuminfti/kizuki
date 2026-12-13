import { assertPositiveAuthorityMutationAllowed } from "../canon/positive-authority";
import { withControlWait } from "./busy";
import {
  claimV2TablesPresent,
  sourceErasureReport,
  eraseSourcePayload,
  sourceBodyTombstoneHash,
  maintainSourceSqlite,
  sourceClaimIdsQuery,
  type SourceErasureReport,
} from "./source-erasure";
import { withdrawPendingCanonProjections, withdrawPendingCanonWrite } from "../canon/withdrawal";
import { CanonRecoveryError } from "../canon/write-intent";
import {
  bindSourceStoreId,
  sourceStoreStatuses,
  sourceStoresPending,
  eraseOwnedSourceStores,
  invalidateSourceStoreGeneration,
  type OwnedSourceRetrievalInventory,
  type SourceStoreStatus,
} from "./source-stores";
import type { Database } from "bun:sqlite";
import { SENSITIVITY_ORDER, isEventClass } from "../agents/types";
import type { EventClass } from "../agents/types";
import type { CaptureEventInput, SensitivityHint } from "../contracts/event";
import { raiseSensitivity } from "../contracts/event";
import type { RetrievalDoc, RetrievalPort } from "../contracts/retrieval";
import { sha256Hex } from "../util/hash";
import { isUlid, ulid } from "../util/ulid";
import { isRfc3339 } from "../util/time";
import { isPlainObject } from "../util/validate";
import { placeholders } from "../util/sql";
import { isOwnerMappedConnector } from "../sensitivity/policy";
import { SensitivityError } from "../sensitivity/errors";
import { getConnectorSensitivity, setGrantSensitivityDefault } from "../sensitivity/store";
import { backfillCredentialClasses, classDenialSql, classesOfEvents, restampSourceClasses, stampRuleClasses } from "./event-classes";
import type { ClassRule } from "./event-classes";
import { getConnection } from "./connections";
import { tableExists } from "./schema";

export const SOURCE_PURPOSES = [
  "capture",
  "recall",
  "session",
  "correction",
  "audit",
  "derive",
  "extract",
  "export",
] as const;
export type SourcePurpose = (typeof SOURCE_PURPOSES)[number];
export const SOURCE_FIELDS = [
  "text",
  "subjects",
  "attachments",
  "metadata",
] as const;
/**
 * What the owner accepts a model destination to do with the text it receives, from strictest to
 * loosest. `provider_managed` is the pre-classification value: it names no promise, so it accepts
 * any destination and keeps every existing grant valid and its digest unchanged.
 */
export const DECLARED_RETENTION_CLASSES = ["zero_retention", "logged_no_training", "logged_and_trained"] as const;
export const EXTERNAL_RETENTION_CLASSES = [...DECLARED_RETENTION_CLASSES, "provider_managed"] as const;
export type ExternalRetention = (typeof EXTERNAL_RETENTION_CLASSES)[number];
/** What a bound destination declares. An undeclared destination is the loosest promise, never the strictest. */
export type DeclaredRetention = (typeof DECLARED_RETENTION_CLASSES)[number];
/** True when a destination's declared class is within the class the grant accepts. */
export function retentionAccepted(accepted: ExternalRetention, declared: DeclaredRetention | undefined): boolean {
  const acceptedRank = EXTERNAL_RETENTION_CLASSES.indexOf(accepted);
  const declaredRank = DECLARED_RETENTION_CLASSES.indexOf(declared ?? "logged_and_trained");
  return acceptedRank >= 0 && declaredRank >= 0 && declaredRank <= acceptedRank;
}
export interface SourceModelEgress {
  model_endpoint: string;
  model: string;
  external_retention: ExternalRetention;
  /**
   * A second destination the same events may go to, such as a configured System One judge. Both keys
   * are present or both absent, and an absent pair leaves the policy, and so its digest, as it was.
   */
  judge_endpoint?: string;
  judge_model?: string;
}
export interface SourceGrantPolicy {
  purposes: SourcePurpose[];
  allowed_fields: (typeof SOURCE_FIELDS)[number][];
  retention: "persistent_owned_until_revoked";
  egress: "local_only" | SourceModelEgress;
  sensitivity_floor: SensitivityHint;
  /**
   * Owner-mapped importers only: the tier their per-page labels may lower an
   * event to, never below the connector's floor. Absent keeps the connector
   * default, so a regrant that omits it takes the labels away again.
   */
  sensitivity_default?: SensitivityHint;
  /** Owner-declared path globs that stamp a content class on matching events. */
  class_rules?: ClassRule[];
}
export interface SourceGrant {
  source_key: string;
  connector_id: string;
  revision: number;
  status: "active" | "denied" | "purged";
  policy: SourceGrantPolicy;
  policy_digest: string;
  updated_at: string;
  revoke_operation: string | null;
  purge_receipt_id: string | null;
  erasure: SourceErasureReport | null;
  retention_effects: {
    joint_derived_records: "whole_record_erasure";
    disposable_retrieval: "whole_generation_erasure";
  };
  owned_retrieval: SourceStoreStatus[];
  purge_blockers: (
    | "retrieval_pending"
    | "claim_payload_retained"
    | "proposal_payload_retained"
    | "identity_payload_retained"
    | "canon_rewrite_pending"
    | "canon_recovery_pending"
    | "owned_payload_maintenance_pending"
    | "owned_retrieval_pending"
    | "writer_busy"
  )[];
}
export interface SourceGrantRequest {
  source_key: string;
  expected_revision: number;
  operation_id: string;
}
export interface SourceGrantReceipt {
  operation_id: string;
  source_key: string;
  action: "grant" | "revoke" | "purge_complete";
  prior_revision: number;
  revision: number;
  status: SourceGrant["status"];
  at: string;
  policy_digest: string;
}
interface GrantRow extends Omit<
  SourceGrant,
  | "policy"
  | "purge_blockers"
  | "owned_retrieval"
  | "retention_effects"
  | "erasure"
> {
  policy: string;
}
export class SourceGrantError extends Error {
  override name = "SourceGrantError";
  constructor(readonly code: string) {
    super(code);
  }
}
function fail(code: string): never {
  throw new SourceGrantError(code);
}
function label(value: unknown): SensitivityHint {
  if (value !== "public" && value !== "personal" && value !== "private")
    fail("invalid_source_policy");
  return value;
}
function choices<T extends string>(value: unknown, allowed: readonly T[]): T[] {
  if (
    !Array.isArray(value) ||
    value.length > allowed.length ||
    !value.every(
      (item) => typeof item === "string" && allowed.includes(item as T),
    )
  )
    fail("invalid_source_policy");
  if (new Set(value).size !== value.length) fail("invalid_source_policy");
  return [...value].sort() as T[];
}
const MODEL_ENDPOINT_BYTES = 2_048;
const MODEL_NAME_BYTES = 256;
const utf8Bytes = (value: string): number => Buffer.byteLength(value, "utf8");
const hasWhitespaceOrControl = (value: string): boolean => /[\s\p{C}]/u.test(value);
function loopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "::1" || host === "[::1]") return true;
  const parts = host.split(".");
  return parts.length === 4 && parts[0] === "127" && parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}
function modelName(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || utf8Bytes(value) > MODEL_NAME_BYTES || hasWhitespaceOrControl(value)) {
    fail("invalid_source_policy");
  }
  return value;
}
function modelEndpoint(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || utf8Bytes(value) > MODEL_ENDPOINT_BYTES || hasWhitespaceOrControl(value)) {
    fail("invalid_source_policy");
  }
  let url: URL;
  try { url = new URL(value); } catch { fail("invalid_source_policy"); }
  if (url.username.length > 0 || url.password.length > 0 || url.search.length > 0 || url.hash.length > 0) {
    fail("invalid_source_policy");
  }
  let decodedPath: string;
  try { decodedPath = decodeURIComponent(url.pathname); } catch { fail("invalid_source_policy"); }
  if (hasWhitespaceOrControl(decodedPath)) fail("invalid_source_policy");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopbackHost(url.hostname))) {
    fail("unsupported_egress");
  }
  const canonical = url.href;
  if (utf8Bytes(canonical) > MODEL_ENDPOINT_BYTES) fail("invalid_source_policy");
  return canonical;
}
export { modelEndpoint as normalizeSourceModelEndpoint, modelName as normalizeSourceModelName };
function egress(value: unknown): SourceGrantPolicy["egress"] {
  if (value === "local_only") return value;
  const keys = isPlainObject(value) ? Object.keys(value).sort().join(",") : "";
  if (!isPlainObject(value) || (keys !== "external_retention,model,model_endpoint" &&
    keys !== "external_retention,judge_endpoint,judge_model,model,model_endpoint")) {
    fail("unsupported_egress");
  }
  const retention = value.external_retention;
  if (typeof retention !== "string" || !(EXTERNAL_RETENTION_CLASSES as readonly string[]).includes(retention)) fail("unsupported_retention");
  return {
    model_endpoint: modelEndpoint(value.model_endpoint),
    model: modelName(value.model),
    external_retention: retention as ExternalRetention,
    ...(Object.hasOwn(value, "judge_endpoint")
      ? { judge_endpoint: modelEndpoint(value.judge_endpoint), judge_model: modelName(value.judge_model) }
      : {}),
  };
}
const MAX_CLASS_RULES = 32;
const MAX_GLOB_CHARS = 256;
function classRules(value: unknown): ClassRule[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CLASS_RULES) fail("invalid_source_policy");
  const seen = new Set<string>();
  return value.map((rule): ClassRule => {
    if (!isPlainObject(rule) || Object.keys(rule).sort().join(",") !== "class,path_glob") fail("invalid_source_policy");
    const glob = rule.path_glob;
    if (typeof glob !== "string" || glob.length === 0 || glob.length > MAX_GLOB_CHARS || /\p{C}/u.test(glob) ||
        glob.startsWith("/") || glob.split("/").includes("..") || !isEventClass(rule.class)) fail("invalid_source_policy");
    try { new Bun.Glob(glob); } catch { fail("invalid_source_policy"); }
    const key = `${rule.class}\0${glob}`;
    if (seen.has(key)) fail("invalid_source_policy");
    seen.add(key);
    return { path_glob: glob, class: rule.class };
  });
}
const OPTIONAL_POLICY_KEYS = ["sensitivity_default", "class_rules"];
function policyOf(value: unknown): SourceGrantPolicy {
  if (
    !isPlainObject(value) ||
    Object.keys(value).filter((key) => !OPTIONAL_POLICY_KEYS.includes(key)).sort().join(",") !==
      "allowed_fields,egress,purposes,retention,sensitivity_floor"
  )
    fail("invalid_source_policy");
  if (value.retention !== "persistent_owned_until_revoked")
    fail("unsupported_retention");
  return {
    purposes: choices(value.purposes, SOURCE_PURPOSES),
    allowed_fields: choices(value.allowed_fields, SOURCE_FIELDS),
    retention: value.retention,
    egress: egress(value.egress),
    sensitivity_floor: label(value.sensitivity_floor),
    ...(value.sensitivity_default === undefined ? {} : { sensitivity_default: label(value.sensitivity_default) }),
    ...(value.class_rules === undefined ? {} : { class_rules: classRules(value.class_rules) }),
  };
}
function requestOf(request: SourceGrantRequest): void {
  if (
    !isUlid(request.source_key) ||
    !Number.isSafeInteger(request.expected_revision) ||
    request.expected_revision < 0 ||
    request.expected_revision > Number.MAX_SAFE_INTEGER - 2 ||
    typeof request.operation_id !== "string" ||
    request.operation_id.startsWith("complete:") ||
    !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(request.operation_id)
  )
    fail("invalid_source_request");
}
export function sourcePolicyEpoch(db: Database): number {
  // A legacy store has no policies or bindings. A missing log must not
  // silently grant legacy access to events still under source control.
  if (!tableExists(db, "source_grant_receipts")) {
    if ((tableExists(db, "source_grants") && db.query("SELECT 1 FROM source_grants LIMIT 1").get()) ||
        (tableExists(db, "source_event_bindings") && db.query("SELECT 1 FROM source_event_bindings LIMIT 1").get())) {
      fail("source_policy_corrupt");
    }
    return 0;
  }
  // The three policy tables are introduced together. Keep the same
  // statement count before and after the first enrollment. Only run
  // the two bounded existence probes for an empty receipt stream.
  const epoch = db.query<{n:number},[]>(
    `SELECT coalesce((SELECT max(sequence) FROM source_grant_receipts),
       CASE WHEN EXISTS (SELECT 1 FROM source_grants) OR EXISTS (SELECT 1 FROM source_event_bindings)
         THEN -1 ELSE 0 END) AS n`,
  ).get()!.n;
  if (epoch < 0) fail("source_policy_corrupt");
  return epoch;
}
interface HistoricalSourceWrite {
  db: Database;
  event_ids: ReadonlySet<string>;
  claim_signatures: ReadonlySet<string>;
  epoch: number;
}
const historicalSourceWrites = new WeakMap<object, HistoricalSourceWrite>();

/** Internal capability for filing an already-sent, pre-source-policy journal. */
export function bindHistoricalSourceWrite(
  db: Database,
  eventIds: readonly string[],
  claimSignatures: readonly string[],
  epoch: number,
): object {
  const capability = Object.freeze({});
  historicalSourceWrites.set(capability, {
    db,
    event_ids: new Set(eventIds),
    claim_signatures: new Set(claimSignatures),
    epoch,
  });
  return capability;
}

/** Revalidate the exact historical provenance at each local filing operation. */
export function historicalSourceWriteAllowed(
  capability: object | undefined,
  db: Database,
  eventIds: readonly string[],
  claimSignature: string,
): boolean {
  if (capability === undefined) return false;
  const authorization = historicalSourceWrites.get(capability);
  if (authorization === undefined || authorization.db !== db || authorization.epoch !== sourcePolicyEpoch(db) ||
      eventIds.length === 0 || eventIds.some(id => !authorization.event_ids.has(id)) ||
      !authorization.claim_signatures.has(claimSignature)) return false;
  return eventIds.every(id =>
    db.query("SELECT 1 FROM events WHERE event_id=?").get(id) !== null &&
    db.query("SELECT 1 FROM source_event_bindings WHERE event_id=?").get(id) === null &&
    db.query("SELECT 1 FROM native_owner_evidence WHERE event_id=?").get(id) === null);
}
// The writer stores the same canonical bytes it hashes. Re-encoding
// alone would let SQLite read the first of two duplicate keys while
// JSON.parse silently chose the last, including the sensitivity floor.
function matchesStoredPolicy(row: GrantRow, policy: SourceGrantPolicy): boolean {
  const serialized = JSON.stringify(policy);
  return row.policy === serialized && sha256Hex(serialized) === row.policy_digest;
}

export function inspectSourceGrant(
  db: Database,
  sourceKey: string,
): SourceGrant | null {
  if (!tableExists(db, "source_grants")) return null;
  const row = db
    .query<GrantRow, [string]>("SELECT * FROM source_grants WHERE source_key=?")
    .get(sourceKey);
  if (row === null) return null;
  if (
    !isUlid(row.source_key) ||
    !Number.isSafeInteger(row.revision) ||
    row.revision < 1 ||
    !isRfc3339(row.updated_at)
  )
    fail("source_policy_corrupt");
  if (
    (row.status === "active" &&
      (row.revoke_operation !== null || row.purge_receipt_id !== null)) ||
    (row.status !== "active" &&
      (row.revoke_operation === null ||
        row.purge_receipt_id === null ||
        !isUlid(row.purge_receipt_id)))
  )
    fail("source_policy_corrupt");
  const policy = policyOf(JSON.parse(row.policy));
  if (
    !matchesStoredPolicy(row, policy) ||
    !["active", "denied", "purged"].includes(row.status)
  )
    fail("source_policy_corrupt");
  return {
    ...row,
    policy,
    erasure: sourceErasureReport(db, row.source_key),
    retention_effects: {
      joint_derived_records: "whole_record_erasure",
      disposable_retrieval: "whole_generation_erasure",
    },
    owned_retrieval: sourceStoreStatuses(db, row.source_key),
    purge_blockers:
      row.status !== "active" ? sourcePurgeBlockers(db, row.source_key) : [],
  };
}
function replay(
  db: Database,
  operation: string,
  digest: string,
  expected: {
    action: "grant" | "revoke";
    source_key: string;
    prior_revision: number;
    policy_digest?: string;
  },
): SourceGrantReceipt | null {
  const row = db
    .query<
      {
        request_digest: string;
        receipt: string;
        receipt_digest: string | null;
      },
      [string]
    >(
      "SELECT request_digest,receipt,receipt_digest FROM source_grant_receipts WHERE operation_id=?",
    )
    .get(operation);
  if (row === null) return null;
  if (row.request_digest !== digest) fail("operation_conflict");
  if (
    row.receipt_digest === null ||
    row.receipt_digest !== sha256Hex(row.receipt)
  )
    fail("source_receipt_corrupt");
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.receipt);
  } catch {
    fail("source_receipt_corrupt");
  }
  if (
    !isPlainObject(parsed) ||
    Object.keys(parsed).sort().join(",") !==
      "action,at,operation_id,policy_digest,prior_revision,revision,source_key,status" ||
    parsed.operation_id !== operation ||
    parsed.action !== expected.action ||
    parsed.source_key !== expected.source_key ||
    parsed.prior_revision !== expected.prior_revision ||
    parsed.revision !== expected.prior_revision + 1 ||
    parsed.status !== (expected.action === "grant" ? "active" : "denied") ||
    typeof parsed.at !== "string" ||
    !isRfc3339(parsed.at) ||
    typeof parsed.policy_digest !== "string" ||
    !/^[a-f0-9]{64}$/.test(parsed.policy_digest) ||
    (expected.policy_digest !== undefined &&
      parsed.policy_digest !== expected.policy_digest)
  )
    fail("source_receipt_corrupt");
  return parsed as unknown as SourceGrantReceipt;
}
function record(
  db: Database,
  digest: string,
  receipt: SourceGrantReceipt,
): SourceGrantReceipt {
  db.query(
    "INSERT INTO source_grant_receipts(operation_id,request_digest,receipt,receipt_digest) VALUES (?,?,?,?)",
  ).run(
    receipt.operation_id,
    digest,
    JSON.stringify(receipt),
    sha256Hex(JSON.stringify(receipt)),
  );
  return receipt;
}
/** Owner-side trusted core administration, like enrollment; never an agent tool. */
export function setSourceGrant(
  db: Database,
  request: SourceGrantRequest & { policy: unknown },
): SourceGrantReceipt {
  requestOf(request);
  const policy = policyOf(request.policy);
  const digest = sha256Hex(
    JSON.stringify([
      "grant",
      request.source_key,
      request.expected_revision,
      policy,
    ]),
  );
  // Consent publication fails closed: a second writer holding the ledger owns
  // this decision, and the caller must hear that rather than queue behind it.
  return withControlWait(db, () => db
    .transaction(() => {
      const prior = replay(db, request.operation_id, digest, {
        action: "grant",
        source_key: request.source_key,
        prior_revision: request.expected_revision,
        policy_digest: sha256Hex(JSON.stringify(policy)),
      });
      if (prior !== null) return prior;
      assertPositiveAuthorityMutationAllowed(db);
      const connection = db
        .query<{ connector_id: string }, [string]>(
          "SELECT connector_id FROM connections WHERE source_key=?",
        )
        .get(request.source_key);
      if (
        connection === null ||
        getConnection(db, connection.connector_id, request.source_key) === null
      )
        fail("source_not_enrolled");
      const current = inspectSourceGrant(db, request.source_key);
      if ((current?.revision ?? 0) !== request.expected_revision)
        fail("source_revision_conflict");
      if (current?.status === "denied") fail("source_purge_pending");
      if (current?.status === "purged")
        invalidateSourceStoreGeneration(db, request.source_key);
      if (policy.sensitivity_default !== undefined && !isOwnerMappedConnector(connection.connector_id))
        fail("invalid_source_policy");
      try {
        setGrantSensitivityDefault(db, { connector_id: connection.connector_id, source_key: request.source_key }, policy.sensitivity_default);
      } catch (error) {
        if (error instanceof SensitivityError) fail("sensitivity_default_below_floor");
        throw error;
      }
      const at = new Date().toISOString();
      const revision = request.expected_revision + 1;
      const policyDigest = sha256Hex(JSON.stringify(policy));
      db.query(
        `INSERT INTO source_grants VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(source_key) DO UPDATE SET revision=excluded.revision,status=excluded.status,policy=excluded.policy,policy_digest=excluded.policy_digest,updated_at=excluded.updated_at,revoke_operation=NULL,purge_receipt_id=NULL`,
      ).run(
        request.source_key,
        connection.connector_id,
        revision,
        "active",
        JSON.stringify(policy),
        policyDigest,
        at,
        null,
        null,
      );
      if (JSON.stringify(current?.policy.class_rules ?? []) !== JSON.stringify(policy.class_rules ?? [])) {
        restampSourceClasses(db, request.source_key, policy.class_rules ?? []);
      }
      return record(db, digest, {
        operation_id: request.operation_id,
        source_key: request.source_key,
        action: "grant",
        prior_revision: request.expected_revision,
        revision,
        status: "active",
        at,
        policy_digest: policyDigest,
      });
    })
    .immediate());
}
/**
 * Classes are derived from events and source policy, so a restore recomputes
 * them instead of carrying them: the content class for every event, then each
 * source's owner-declared rules. The caller owns the transaction.
 */
export function rebuildEventClasses(db: Database): void {
  db.exec("DELETE FROM event_classes");
  backfillCredentialClasses(db);
  if (!tableExists(db, "source_grants")) return;
  for (const row of db
    .query<{ source_key: string; policy: string }, []>("SELECT source_key, policy FROM source_grants ORDER BY source_key")
    .all()) {
    const rules = policyOf(JSON.parse(row.policy)).class_rules;
    if (rules !== undefined) restampSourceClasses(db, row.source_key, rules);
  }
}
/** Commit denial independently of purge or canon lock acquisition. */
export function revokeSourceGrant(
  db: Database,
  request: SourceGrantRequest,
): SourceGrantReceipt {
  requestOf(request);
  const digest = sha256Hex(
    JSON.stringify(["revoke", request.source_key, request.expected_revision]),
  );
  return withControlWait(db, () => db
    .transaction(() => {
      const prior = replay(db, request.operation_id, digest, {
        action: "revoke",
        source_key: request.source_key,
        prior_revision: request.expected_revision,
      });
      if (prior !== null) return prior;
      const current = inspectSourceGrant(db, request.source_key);
      if (current === null || current.revision !== request.expected_revision)
        fail("source_revision_conflict");
      if (current.status !== "active") fail("source_not_active");
      const at = new Date().toISOString();
      const revision = current.revision + 1;
      db.query(
        "UPDATE source_grants SET status='denied',revision=?,updated_at=?,revoke_operation=?,purge_receipt_id=? WHERE source_key=?",
      ).run(revision, at, request.operation_id, ulid(), request.source_key);
      return record(db, digest, {
        operation_id: request.operation_id,
        source_key: request.source_key,
        action: "revoke",
        prior_revision: current.revision,
        revision,
        status: "denied",
        at,
        policy_digest: current.policy_digest,
      });
    })
    .immediate());
}
/** Retry native purge using the receipt ID reserved durably before the first attempt. */
export async function resumeSourceRevocation(
  db: Database,
  vaultPath: string,
  operationId: string,
  options: {
    retrieval?: RetrievalPort;
    ownedRetrieval?: OwnedSourceRetrievalInventory;
  } = {},
): Promise<SourceGrant> {
  options = Object.freeze({ ...options });
  if (options.retrieval !== undefined && !isLocalSourcePort(options.retrieval))
    fail("source_egress_denied");
  const row = db
    .query<{ source_key: string }, [string]>(
      "SELECT source_key FROM source_grants WHERE revoke_operation=?",
    )
    .get(operationId);
  if (row === null) fail("revocation_not_found");
  let grant = inspectSourceGrant(db, row.source_key)!;
  if (grant.status === "purged" && grant.purge_blockers.length === 0)
    return grant;
  if (
    (grant.status !== "denied" && grant.status !== "purged") ||
    grant.purge_receipt_id === null
  )
    fail("source_not_denied");
  const { runPurge, resumePurge, PurgeError, underPurgeFence } =
    await import("./purge");
  db.exec("PRAGMA secure_delete=ON");
  const receiptId = grant.purge_receipt_id;
  const exists =
    db.query("SELECT 1 FROM event_purges WHERE receipt_id=?").get(receiptId) !==
    null;
  try {
    // Consume ordinary source-associated replay payload before native purge
    // changes its predecessor rows or the shared receipt-stream checkpoint.
    if (tableExists(db, "canon_write_intent_sources") &&
        db.query("SELECT 1 FROM canon_write_intent_sources WHERE source_key=? UNION ALL SELECT 1 FROM canon_projection_sources WHERE source_key=? LIMIT 1").get(grant.source_key, grant.source_key) !== null) {
      try {
        await underPurgeFence(db, vaultPath, options, async (scope, io) => {
          withdrawPendingCanonWrite(scope, io, grant.source_key);
          withdrawPendingCanonProjections(scope, io, grant.source_key);
        });
      } catch (error) {
        if (!(error instanceof CanonRecoveryError)) throw error;
        return inspectSourceGrant(db, row.source_key)!;
      }
    }
    if (!exists) {
      let first = true;
      await runPurge(
        db,
        vaultPath,
        { source_key: grant.source_key },
        "source authorization revoked",
        {
          ...options,
          allow_empty: true,
          ids: () => {
            if (first) {
              first = false;
              return receiptId;
            }
            return ulid();
          },
        },
      );
    }
    await underPurgeFence(db, vaultPath, options, async (scope, io) => {
      eraseSourcePayload(scope, io, grant.source_key);
      await eraseOwnedSourceStores(
        db,
        grant.source_key,
        options.ownedRetrieval,
      );
      maintainSourceSqlite(db, grant.source_key);
    });
    const verified = await resumePurge(db, vaultPath, receiptId, options);
    if (!verified.ok) return inspectSourceGrant(db, row.source_key)!;
  } catch (error) {
    if (error instanceof PurgeError && error.code === "canon_changed")
      return {
        ...inspectSourceGrant(db, row.source_key)!,
        purge_blockers: [
          ...inspectSourceGrant(db, row.source_key)!.purge_blockers,
          "writer_busy",
        ],
      };
    throw error;
  }
  return db
    .transaction(() => {
      grant = inspectSourceGrant(db, row.source_key)!;
      if (grant.status === "purged") return grant;
      const remaining = db
        .query(
          "SELECT 1 FROM events e JOIN source_event_bindings b ON b.event_id=e.event_id WHERE b.source_key=? LIMIT 1",
        )
        .get(grant.source_key);
      if (
        grant.status !== "denied" ||
        grant.revoke_operation !== operationId ||
        remaining !== null
      )
        fail("source_purge_pending");
      if (sourcePurgeBlockers(db, grant.source_key).length > 0) return grant;
      const at = new Date().toISOString();
      db.query(
        "UPDATE source_grants SET status='purged',revision=revision+1,updated_at=? WHERE source_key=?",
      ).run(at, grant.source_key);
      record(db, sha256Hex(JSON.stringify(["purge_complete", operationId])), {
        operation_id: `complete:${sha256Hex(operationId)}`,
        source_key: grant.source_key,
        action: "purge_complete",
        prior_revision: grant.revision,
        revision: grant.revision + 1,
        status: "purged",
        at,
        policy_digest: grant.policy_digest,
      });
      return inspectSourceGrant(db, grant.source_key)!;
    })
    .immediate();
}

export interface SourceAdmission {
  source_key: string;
  expected_revision: number;
}
/** Check consent before a host opens provider transport; capture rechecks it. */
export function sourceCaptureAdmission(
  db: Database,
  connectorId: string,
  sourceKey: string,
): SourceAdmission | null {
  const connection = getConnection(db, connectorId, sourceKey);
  if (connection === null || connection.disconnected_at !== null) fail("source_capture_denied");
  const grant = inspectSourceGrant(db, sourceKey);
  const managed = sourcePolicyEpoch(db) > 0 || db.query<{ consent_required: number }, [string]>(
    "SELECT consent_required FROM connections WHERE source_key=?",
  ).get(sourceKey)?.consent_required === 1;
  if (grant === null) {
    if (managed) fail("source_capture_denied");
    return null; // Explicitly grandfathered, pre-policy owner connection.
  }
  if (grant.status !== "active" || grant.connector_id !== connectorId || !grant.policy.purposes.includes("capture")) {
    fail("source_capture_denied");
  }
  return { source_key: sourceKey, expected_revision: grant.revision };
}
export function authorizeSourceCapture(
  db: Database,
  event: CaptureEventInput,
  admission: SourceAdmission,
): CaptureEventInput {
  const grant = inspectSourceGrant(db, admission.source_key);
  if (
    grant === null ||
    grant.status !== "active" ||
    grant.revision !== admission.expected_revision ||
    grant.connector_id !== event.connector_id ||
    !grant.policy.purposes.includes("capture")
  )
    fail("source_capture_denied");
  const connection = getConnection(db, grant.connector_id, grant.source_key);
  if (connection === null || connection.disconnected_at !== null)
    fail("source_capture_denied");
  const populated = [
    event.text.length > 0 && "text",
    event.subjects.length > 0 && "subjects",
    event.attachments.length > 0 && "attachments",
    Object.keys(event.metadata).length > 0 && "metadata",
  ].filter(Boolean);
  if (
    populated.some(
      (field) =>
        !grant.policy.allowed_fields.includes(
          field as (typeof SOURCE_FIELDS)[number],
        ),
    )
  )
    fail("source_field_denied");
  return {
    ...event,
    sensitivity_hint: raiseSensitivity(
      raiseSensitivity(
        event.sensitivity_hint ?? "private",
        grant.policy.sensitivity_floor,
      ),
      getConnectorSensitivity(db, grant.connector_id, grant.source_key)
        ?.floor ?? "private",
    ),
  };
}
export function bindSourceEvent(
  db: Database,
  eventId: string,
  source: SourceAdmission,
  existing = false,
): void {
  const prior = db
    .query<{ source_key: string }, [string]>(
      "SELECT source_key FROM source_event_bindings WHERE event_id=?",
    )
    .get(eventId);
  if (prior !== null) {
    if (prior.source_key !== source.source_key) fail("source_binding_conflict");
    return;
  }
  if (existing) fail("source_binding_conflict");
  const grant = inspectSourceGrant(db, source.source_key)!;
  db.query("INSERT INTO source_event_bindings VALUES (?,?,?,?)").run(
    eventId,
    source.source_key,
    source.expected_revision,
    grant.policy_digest,
  );
  stampRuleClasses(db, eventId, grant.policy.class_rules ?? []);
}

const localPorts = new WeakSet<object>();
type ModelDestination = Readonly<Pick<SourceModelEgress, "model_endpoint" | "model"> & { retention?: DeclaredRetention }>;
const modelPorts = new WeakMap<object, ModelDestination>();
/** A second destination a producer sends the same events to, such as a configured System One judge. */
const judgePorts = new WeakMap<object, ModelDestination>();
/** A runtime that was selected only because the ledger was still epoch zero. */
const epochZeroProducerPorts = new WeakSet<object>();
/** Trusted host composition capability, not an event/config assertion or agent API. */
export function bindLocalSourcePort<T extends object>(
  port: T,
  options?: { store_id: string },
): T {
  if (options !== undefined) bindSourceStoreId(port, options.store_id);
  localPorts.add(port);
  return port;
}
export function isLocalSourcePort(port: object | undefined): boolean {
  return port !== undefined && localPorts.has(port);
}
/** Content-free scheduling identity for deferred source authorization checks. */
export function sourcePortBindingDigest(port: object | undefined): string {
  if (port !== undefined && localPorts.has(port)) return sha256Hex("kizuki.source-port/v1\0local");
  const model = port === undefined ? undefined : modelPorts.get(port);
  return sha256Hex(model === undefined
    ? "kizuki.source-port/v1\0unbound"
    : `kizuki.source-port/v1\0model\0${destinationKey(model)}${judgeKey(port)}`);
}
const destinationKey = (to: ModelDestination): string => `${to.model_endpoint}\0${to.model}${to.retention === undefined ? "" : `\0${to.retention}`}`;
const judgeKey = (port: object | undefined): string => {
  const judge = port === undefined ? undefined : judgePorts.get(port);
  return judge === undefined ? "" : `\0judge\0${destinationKey(judge)}`;
};
function destinationOf(binding: { model_endpoint: string; model: string; retention?: DeclaredRetention }): ModelDestination {
  if (binding.retention !== undefined && !(DECLARED_RETENTION_CLASSES as readonly string[]).includes(binding.retention)) fail("unsupported_retention");
  return Object.freeze({
    model_endpoint: modelEndpoint(binding.model_endpoint),
    model: modelName(binding.model),
    ...(binding.retention === undefined ? {} : { retention: binding.retention }),
  });
}
const sameDestination = (a: ModelDestination, b: ModelDestination): boolean =>
  a.model_endpoint === b.model_endpoint && a.model === b.model && a.retention === b.retention;
/** Trusted host capability for one concrete model transport destination. */
export function bindSourceModelPort<T extends object>(
  port: T,
  binding: { model_endpoint: string; model: string; retention?: DeclaredRetention },
): T {
  const normalized = destinationOf(binding);
  const prior = modelPorts.get(port);
  if (prior !== undefined && !sameDestination(prior, normalized)) fail("source_model_binding_conflict");
  modelPorts.set(port, prior ?? normalized);
  return port;
}
/**
 * Trusted host capability: the producer also sends the events it extracts from to this second
 * destination. Source consent must then cover that destination too, or the events are not sent at all.
 */
export function bindSourceJudgePort<T extends object>(
  port: T,
  binding: { model_endpoint: string; model: string; retention?: DeclaredRetention },
): T {
  const normalized = destinationOf(binding);
  const prior = judgePorts.get(port);
  if (prior !== undefined && !sameDestination(prior, normalized)) fail("source_model_binding_conflict");
  judgePorts.set(port, prior ?? normalized);
  return port;
}
/** Prevent a CLI runtime selected for a historical journal from crossing into a managed epoch. */
export function bindEpochZeroProducerPort<T extends object>(port: T): T {
  epochZeroProducerPorts.add(port);
  return port;
}
export function isEpochZeroProducerPort(port: object | undefined): boolean {
  return port !== undefined && epochZeroProducerPorts.has(port);
}
/** Preserve host-minted trust when metrics wrap a producer for one write pass. */
export function inheritSourcePortBindings<T extends object>(source: object, target: T): T {
  if (localPorts.has(source)) localPorts.add(target);
  if (epochZeroProducerPorts.has(source)) epochZeroProducerPorts.add(target);
  const model = modelPorts.get(source);
  if (model !== undefined) modelPorts.set(target, model);
  const judge = judgePorts.get(source);
  if (judge !== undefined) judgePorts.set(target, judge);
  return target;
}
function consentsTo(egress: SourceGrantPolicy["egress"], to: ModelDestination): boolean {
  return egress !== "local_only" && egress.model_endpoint === to.model_endpoint && egress.model === to.model &&
    retentionAccepted(egress.external_retention, to.retention);
}
/**
 * True when a grant consents to a judge destination: it names the judge as its own pair, or the
 * judge is served from the very destination the grant already names for the model. Either way the
 * judge's declared class must sit within the class the grant accepts.
 */
export function consentsToJudge(
  egress: SourceGrantPolicy["egress"],
  judge: Readonly<{ model_endpoint: string; model: string; retention?: DeclaredRetention }>,
): boolean {
  if (egress === "local_only") return false;
  if (consentsTo(egress, judge)) return true;
  return egress.judge_endpoint === judge.model_endpoint && egress.judge_model === judge.model &&
    retentionAccepted(egress.external_retention, judge.retention);
}
export type SourceGrantLookup = (sourceKey: string) => SourceGrant | null;
export interface SourceReadScope {
  owner: boolean;
  deny_classes?: readonly EventClass[];
  purpose?: SourcePurpose;
  port?: object;
  model?: boolean;
  /** Resolves a source grant; a bulk caller passes a memoized lookup so each source is inspected once. */
  grantOf?: SourceGrantLookup;
}

const OWNER_DENIED_EVENTS_CAP = 8_192;
const OWNER_EVENT_META_CAP = 65_536;

interface ValidatedGrantSummary {
  readonly sourceKey: string;
  readonly status: "active" | "denied" | "purged";
  readonly purposes: ReadonlySet<SourcePurpose>;
  readonly allowedFields: ReadonlySet<(typeof SOURCE_FIELDS)[number]>;
  readonly missingFields: readonly (typeof SOURCE_FIELDS)[number][];
  readonly sensitivityFloor: SensitivityHint;
  readonly corrupt: boolean;
}

export interface OwnerSourcePolicySummary {
  readonly policyEpoch: number;
  readonly tooManyGrants: boolean;
  readonly hasCorruptGrant: boolean;
  readonly corruptGrantKeys: ReadonlySet<string>;
  readonly fullAllowGrants: ReadonlySet<string>;
  readonly restrictedFieldGrants: ReadonlyMap<string, readonly (typeof SOURCE_FIELDS)[number][]>;
  readonly deniedGrantKeys: ReadonlySet<string>;
  readonly deniedByGrantStatus: ReadonlySet<string> | null;
  readonly missingTextKeys: readonly string[];
  readonly missingSubjectsKeys: readonly string[];
  readonly missingAttachmentsKeys: readonly string[];
  readonly missingMetadataKeys: readonly string[];
  readonly sensitivityFloors: ReadonlyMap<string, SensitivityHint>;
}

interface OwnerEventMetaEntry {
  readonly exists: boolean;
  readonly sourceKey: string | null;
  readonly hasText: boolean;
  readonly hasSubjects: boolean;
  readonly hasAttachments: boolean;
  readonly hasMetadata: boolean;
}

interface OwnerSourceSnapshotCache {
  readonly changes: number;
  readonly dataVersion: number;
  readonly policyEpoch: number;
  readonly tooManyGrants: boolean;
  readonly grants: ReadonlyMap<string, ValidatedGrantSummary>;
  readonly byPurpose: Map<SourcePurpose, OwnerSourcePolicySummary>;
  readonly eventMeta: Map<string, OwnerEventMetaEntry>;
}

const ownerSourceCaches = new WeakMap<Database, OwnerSourceSnapshotCache>();

function validateGrantRowSummary(row: GrantRow): ValidatedGrantSummary {
  try {
    if (
      !isUlid(row.source_key) ||
      !Number.isSafeInteger(row.revision) ||
      row.revision < 1 ||
      !isRfc3339(row.updated_at)
    ) {
      throw new Error("corrupt");
    }
    if (
      (row.status === "active" &&
        (row.revoke_operation !== null || row.purge_receipt_id !== null)) ||
      (row.status !== "active" &&
        (row.revoke_operation === null ||
          row.purge_receipt_id === null ||
          !isUlid(row.purge_receipt_id)))
    ) {
      throw new Error("corrupt");
    }
    const policy = policyOf(JSON.parse(row.policy));
    if (
      !matchesStoredPolicy(row, policy) ||
      (row.status !== "active" && row.status !== "denied" && row.status !== "purged")
    ) {
      throw new Error("corrupt");
    }
    const allowedFields = new Set(policy.allowed_fields);
    const missingFields = SOURCE_FIELDS.filter((field) => !allowedFields.has(field));
    return {
      sourceKey: row.source_key,
      status: row.status,
      purposes: new Set(policy.purposes),
      allowedFields,
      missingFields,
      sensitivityFloor: policy.sensitivity_floor,
      corrupt: false,
    };
  } catch {
    return {
      sourceKey: row.source_key,
      status: "denied",
      purposes: new Set(),
      allowedFields: new Set(),
      missingFields: SOURCE_FIELDS,
      sensitivityFloor: "private",
      corrupt: true,
    };
  }
}

function getOwnerSourceSnapshot(db: Database): OwnerSourceSnapshotCache {
  const snap = db
    .query<{ changes: number; version: number }, []>(
      "SELECT total_changes() AS changes, (SELECT data_version FROM pragma_data_version) AS version",
    )
    .get()!;
  const existing = ownerSourceCaches.get(db);
  if (
    existing !== undefined &&
    existing.changes === snap.changes &&
    existing.dataVersion === snap.version
  ) {
    return existing;
  }
  const policyEpoch = sourcePolicyEpoch(db);
  const grants = new Map<string, ValidatedGrantSummary>();
  let tooManyGrants = false;
  if (policyEpoch > 0 && tableExists(db, "source_grants")) {
    const rows = db.query<GrantRow, []>("SELECT * FROM source_grants LIMIT 257").all();
    if (rows.length > 256) {
      tooManyGrants = true;
    } else {
      for (const row of rows) {
        grants.set(row.source_key, validateGrantRowSummary(row));
      }
    }
  }
  const fresh: OwnerSourceSnapshotCache = {
    changes: snap.changes,
    dataVersion: snap.version,
    policyEpoch,
    tooManyGrants,
    grants,
    byPurpose: new Map(),
    eventMeta: new Map(),
  };
  ownerSourceCaches.set(db, fresh);
  return fresh;
}

/**
 * Owner-only snapshot-cached summary of current source grants for one purpose.
 * Invalidated on any SQLite write (local `total_changes()` or external `data_version`).
 * Never call for scoped (non-owner) readers.
 */
export function getOwnerSourcePolicySummary(
  db: Database,
  purpose: SourcePurpose = "recall",
): OwnerSourcePolicySummary {
  const snapshot = getOwnerSourceSnapshot(db);
  const cached = snapshot.byPurpose.get(purpose);
  if (cached !== undefined) return cached;

  const corruptGrantKeys = new Set<string>();
  const fullAllowGrants = new Set<string>();
  const restrictedFieldGrants = new Map<string, readonly (typeof SOURCE_FIELDS)[number][]>();
  const deniedGrantKeys = new Set<string>();
  const missingTextKeys: string[] = [];
  const missingSubjectsKeys: string[] = [];
  const missingAttachmentsKeys: string[] = [];
  const missingMetadataKeys: string[] = [];
  const sensitivityFloors = new Map<string, SensitivityHint>();

  if (snapshot.policyEpoch > 0 && !snapshot.tooManyGrants) {
    for (const [sourceKey, grant] of snapshot.grants) {
      if (grant.corrupt) {
        corruptGrantKeys.add(sourceKey);
        deniedGrantKeys.add(sourceKey);
        continue;
      }
      sensitivityFloors.set(sourceKey, grant.sensitivityFloor);
      const allowsPurpose =
        grant.status === "active" &&
        grant.purposes.has(purpose) &&
        (purpose !== "extract" || grant.allowedFields.has("text"));
      if (!allowsPurpose) {
        deniedGrantKeys.add(sourceKey);
        continue;
      }
      if (grant.missingFields.length === 0) {
        fullAllowGrants.add(sourceKey);
      } else {
        restrictedFieldGrants.set(sourceKey, grant.missingFields);
        if (!grant.allowedFields.has("text")) missingTextKeys.push(sourceKey);
        if (!grant.allowedFields.has("subjects")) missingSubjectsKeys.push(sourceKey);
        if (!grant.allowedFields.has("attachments")) missingAttachmentsKeys.push(sourceKey);
        if (!grant.allowedFields.has("metadata")) missingMetadataKeys.push(sourceKey);
      }
    }
  }

  let deniedByGrantStatus: Set<string> | null = null;
  if (
    snapshot.policyEpoch > 0 &&
    !snapshot.tooManyGrants &&
    corruptGrantKeys.size === 0 &&
    tableExists(db, "source_event_bindings")
  ) {
    if (deniedGrantKeys.size === 0) {
      deniedByGrantStatus = new Set();
    } else {
      const deniedKeys = [...deniedGrantKeys];
      const rows = db
        .query<{ event_id: string }, (string | number)[]>(
          `SELECT event_id FROM source_event_bindings WHERE source_key IN (${placeholders(deniedKeys.length)}) LIMIT ?`,
        )
        .all(...deniedKeys, OWNER_DENIED_EVENTS_CAP + 1);
      if (rows.length <= OWNER_DENIED_EVENTS_CAP) {
        deniedByGrantStatus = new Set();
        for (const row of rows) deniedByGrantStatus.add(row.event_id);
      }
    }
  }

  const summary: OwnerSourcePolicySummary = {
    policyEpoch: snapshot.policyEpoch,
    tooManyGrants: snapshot.tooManyGrants,
    hasCorruptGrant: corruptGrantKeys.size > 0,
    corruptGrantKeys,
    fullAllowGrants,
    restrictedFieldGrants,
    deniedGrantKeys,
    deniedByGrantStatus,
    missingTextKeys,
    missingSubjectsKeys,
    missingAttachmentsKeys,
    missingMetadataKeys,
    sensitivityFloors,
  };
  snapshot.byPurpose.set(purpose, summary);
  return summary;
}

interface SourceEventMeta {
  source_key: string | null;
  has_text: number;
  has_subjects: number;
  has_attachments: number;
  has_metadata: number;
}

const EVENT_META_BATCH = 500;
const EVENT_META_SQL = `b.source_key,
       CASE WHEN e.text <> '' THEN 1 ELSE 0 END AS has_text,
       CASE WHEN e.subjects <> '[]' THEN 1 ELSE 0 END AS has_subjects,
       CASE WHEN e.attachments <> '[]' THEN 1 ELSE 0 END AS has_attachments,
       CASE WHEN e.metadata <> '{}' THEN 1 ELSE 0 END AS has_metadata
  FROM events e
  LEFT JOIN source_event_bindings b ON b.event_id = e.event_id
 WHERE e.event_id`;

function readEventMetaBatch(db: Database, ids: readonly string[]) {
  return db.query<SourceEventMeta & { event_id: string }, [string]>(
    `SELECT e.event_id, ${EVENT_META_SQL} IN (SELECT value FROM json_each(?))`,
  ).all(JSON.stringify(ids));
}

function loadOwnerEventMetaBatch(
  db: Database,
  snapshot: OwnerSourceSnapshotCache,
  missingIds: readonly string[],
): void {
  if (missingIds.length === 0) return;
  const storeEntry = (id: string, entry: OwnerEventMetaEntry): void => {
    if (snapshot.eventMeta.size >= OWNER_EVENT_META_CAP) {
      const oldest = snapshot.eventMeta.keys().next().value;
      if (oldest !== undefined) snapshot.eventMeta.delete(oldest);
    }
    snapshot.eventMeta.set(id, entry);
  };
  if (missingIds.length === 1) {
    const id = missingIds[0]!;
    const row = db.query<SourceEventMeta, [string]>(`SELECT ${EVENT_META_SQL} = ?`).get(id);
    storeEntry(
      id,
      row === null
        ? { exists: false, sourceKey: null, hasText: false, hasSubjects: false, hasAttachments: false, hasMetadata: false }
        : {
            exists: true,
            sourceKey: row.source_key,
            hasText: row.has_text !== 0,
            hasSubjects: row.has_subjects !== 0,
            hasAttachments: row.has_attachments !== 0,
            hasMetadata: row.has_metadata !== 0,
          },
    );
    return;
  }
  const found = new Map<string, OwnerEventMetaEntry>();
  for (let offset = 0; offset < missingIds.length; offset += EVENT_META_BATCH) {
    const rows = readEventMetaBatch(db, missingIds.slice(offset, offset + EVENT_META_BATCH));
    for (const row of rows) {
      found.set(row.event_id, {
        exists: true,
        sourceKey: row.source_key,
        hasText: row.has_text !== 0,
        hasSubjects: row.has_subjects !== 0,
        hasAttachments: row.has_attachments !== 0,
        hasMetadata: row.has_metadata !== 0,
      });
    }
  }
  for (const id of missingIds) {
    storeEntry(
      id,
      found.get(id) ?? {
        exists: false,
        sourceKey: null,
        hasText: false,
        hasSubjects: false,
        hasAttachments: false,
        hasMetadata: false,
      },
    );
  }
}

/** Necessary source-level permission; record fields are still checked separately. */
function grantAllowsScope(grant: SourceGrant | null, scope: SourceReadScope, model: ModelDestination | undefined): boolean {
  const judge = scope.port === undefined ? undefined : judgePorts.get(scope.port);
  return grant !== null && grant.status === "active" && grant.policy.purposes.includes(scope.purpose ?? "recall")
    && (scope.purpose !== "extract" || grant.policy.allowed_fields.includes("text"))
    && (model === undefined || consentsTo(grant.policy.egress, model))
    && (judge === undefined || consentsToJudge(grant.policy.egress, judge));
}

/** True only when a validated source policy denies every record for this bound extraction port. */
export function sourceExtractionDenied(grant: SourceGrant, port: object): boolean {
  const local = isLocalSourcePort(port), model = modelPorts.get(port);
  // Missing transport authority is not a proof with which to advance a frontier.
  if (!local && model === undefined) return false;
  return !grantAllowsScope(grant, { owner: false, purpose: "extract", model: true, port }, model);
}

export function sourceEventsAllowed(
  db: Database,
  ids: readonly string[],
  scope: SourceReadScope,
): boolean {
  const denied = scope.deny_classes ?? [];
  if (denied.length > 0 && classesOfEvents(db, ids).some(
    (name) => denied.includes(name),
  )) return false;

  // Owner-only snapshot-cached fast-path. Scoped (non-owner) readers never enter
  // so hidden grant changes cannot alter their SQL statement or row footprint.
  if (scope.owner && !scope.model && scope.port === undefined) {
    const snapshot = getOwnerSourceSnapshot(db);
    if (snapshot.policyEpoch === 0) return true;
    if (ids.length === 0) return true;
    const purpose = scope.purpose ?? "recall";
    if (!snapshot.tooManyGrants && (SOURCE_PURPOSES as readonly string[]).includes(purpose)) {
      const summary = getOwnerSourcePolicySummary(db, purpose);
      if (summary.deniedByGrantStatus !== null) {
        for (const id of ids) {
          if (summary.deniedByGrantStatus.has(id)) return false;
        }
      }
      const uncached: string[] = [];
      for (const id of ids) {
        if (!snapshot.eventMeta.has(id)) uncached.push(id);
      }
      if (uncached.length > 0) {
        loadOwnerEventMetaBatch(db, snapshot, uncached);
      }
      let rawFieldsStmt: ReturnType<Database["query"]> | undefined;
      for (const id of ids) {
        const meta = snapshot.eventMeta.get(id);
        if (meta === undefined || !meta.exists) return false;
        if (meta.sourceKey === null) continue;
        if (summary.fullAllowGrants.has(meta.sourceKey)) continue;
        const missing = summary.restrictedFieldGrants.get(meta.sourceKey);
        if (missing === undefined) {
          if (summary.corruptGrantKeys.has(meta.sourceKey)) {
            // Preserve exact SourceGrantError("source_policy_corrupt") throw.
            if (scope.grantOf === undefined) inspectSourceGrant(db, meta.sourceKey);
            else scope.grantOf(meta.sourceKey);
          }
          return false;
        }
        let checkSubjects = false;
        let checkAttachments = false;
        let checkMetadata = false;
        for (const field of missing) {
          if (field === "text") {
            if (meta.hasText) return false;
          } else if (field === "subjects") {
            if (meta.hasSubjects) checkSubjects = true;
          } else if (field === "attachments") {
            if (meta.hasAttachments) checkAttachments = true;
          } else if (field === "metadata") {
            if (meta.hasMetadata) checkMetadata = true;
          }
        }
        if (checkSubjects || checkAttachments || checkMetadata) {
          rawFieldsStmt ??= db.query(
            "SELECT subjects, attachments, metadata FROM events WHERE event_id = ?",
          );
          const raw = rawFieldsStmt.get(id) as
            | { subjects: string; attachments: string; metadata: string }
            | null;
          if (raw === null) return false;
          if (
            (checkSubjects && Object.keys(JSON.parse(raw.subjects) as object).length > 0) ||
            (checkAttachments && Object.keys(JSON.parse(raw.attachments) as object).length > 0) ||
            (checkMetadata && Object.keys(JSON.parse(raw.metadata) as object).length > 0)
          ) {
            return false;
          }
        }
      }
      return true;
    }
  }

  const allows = scopedEventRule(db, scope);
  if (typeof allows === "boolean") return allows;
  const meta = db.query<SourceEventMeta, [string]>(`SELECT ${EVENT_META_SQL} = ?`);
  for (const id of ids) {
    const row = meta.get(id);
    if (row === null || !allows(id, row)) return false;
  }
  return true;
}

/** A decision for the entire scope, or the remaining per-event check for this synchronous read. */
function scopedEventRule(
  db: Database,
  scope: SourceReadScope,
): boolean | ((id: string, row: SourceEventMeta) => boolean) {
  // Historical compatibility supplies no consent for a configured judge.
  if (sourcePolicyEpoch(db) === 0) return scope.port === undefined || !judgePorts.has(scope.port);
  const local = isLocalSourcePort(scope.port);
  const model = scope.port === undefined ? undefined : modelPorts.get(scope.port);
  if (scope.port !== undefined && !local && model === undefined) return false;
  if (model !== undefined && (!scope.model || scope.purpose !== "extract")) return false;
  if (scope.model && scope.purpose === "extract" && !local && model === undefined) return false;
  const rawFieldsStmt = db.query<
    { subjects: string; attachments: string; metadata: string },
    [string]
  >("SELECT subjects, attachments, metadata FROM events WHERE event_id = ?");
  const nativeStmt = db.query<{ ok: number }, [string]>(
    "SELECT 1 AS ok FROM native_owner_evidence WHERE event_id=? AND origin='correction'",
  );
  return (id, row) => {
    if (row.source_key === null) {
      const native = nativeStmt.get(id);
      return !scope.model && ((native !== null && (scope.port === undefined || local)) ||
        (scope.owner && scope.port === undefined));
    }
    const grant = scope.grantOf === undefined ? inspectSourceGrant(db, row.source_key) : scope.grantOf(row.source_key);
    if (!grantAllowsScope(grant, scope, model)) return false;
    if (grant === null) return false;
    const allowed = grant.policy.allowed_fields;
    if (row.has_text !== 0 && !allowed.includes("text")) return false;
    const checkSubjects = row.has_subjects !== 0 && !allowed.includes("subjects");
    const checkAttachments = row.has_attachments !== 0 && !allowed.includes("attachments");
    const checkMetadata = row.has_metadata !== 0 && !allowed.includes("metadata");
    if (checkSubjects || checkAttachments || checkMetadata) {
      const raw = rawFieldsStmt.get(id);
      if (raw === null) return false;
      if (
        (checkSubjects && Object.keys(JSON.parse(raw.subjects) as object).length > 0) ||
        (checkAttachments && Object.keys(JSON.parse(raw.attachments) as object).length > 0) ||
        (checkMetadata && Object.keys(JSON.parse(raw.metadata) as object).length > 0)
      ) {
        return false;
      }
    }
    return true;
  };
}

/**
 * Rebuild checks current source authority for every original document, including
 * mixed provenance. Keep the epoch, grants and bounded metadata pages in one
 * fresh ledger read. No authority or statement crosses the next port call.
 */
export function deniedRebuildDocuments(
  db: Database,
  docs: readonly RetrievalDoc[],
  port: object,
  grantOf: SourceGrantLookup,
): Set<string> {
  const denied = new Set<string>();
  if (docs.length === 0) return denied;
  return db.transaction(() => {
    const allows = scopedEventRule(db, { owner: true, purpose: "derive", port, grantOf });
    if (typeof allows === "boolean") {
      if (!allows) for (const doc of docs) denied.add(doc.doc_id);
      return denied;
    }
    const ids: string[] = [];
    const owners: string[] = [];
    const flush = (): void => {
      const rows = new Map(readEventMetaBatch(db, ids).map(row => [row.event_id, row]));
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i]!, owner = owners[i]!;
        if (denied.has(owner)) continue;
        const row = rows.get(id);
        if (row === undefined || !allows(id, row)) denied.add(owner);
      }
      ids.length = owners.length = 0;
    };
    for (const doc of docs) {
      for (const id of doc.provenance) {
        ids.push(id);
        owners.push(doc.doc_id);
        if (ids.length === EVENT_META_BATCH) flush();
      }
    }
    if (ids.length > 0) flush();
    return denied;
  }).deferred();
}

/** Model-egress policy before a candidate LIMIT; text is still rechecked by sourceEventsAllowed before sending. */
export function sourceExtractionSql(db: Database, port: object): { sql: string; bindings: (string | number)[] } {
  const base = sourceServingSql(db, { owner: false, purpose: "extract" }, null);
  const clauses = [base?.sql ?? "1"], bindings: (string | number)[] = [...base?.bindings ?? []];
  // Catalog grounding is always source-bound, including historical epoch zero.
  clauses.push(`EXISTS(SELECT 1 FROM source_event_bindings eb JOIN source_grants eg ON eg.source_key=eb.source_key
    WHERE eb.event_id=events.event_id AND eg.status='active'
      AND EXISTS(SELECT 1 FROM json_each(eg.policy,'$.allowed_fields') f WHERE f.value='text')`);
  const model = modelPorts.get(port), judge = judgePorts.get(port);
  if (!localPorts.has(port) && model === undefined) return { sql: "0", bindings: [] };
  const destination = (value: ModelDestination, judgeMode: boolean): void => {
    const primary = `(json_extract(eg.policy,'$.egress.model_endpoint')=? AND json_extract(eg.policy,'$.egress.model')=?)`;
    clauses.push(`AND (${primary}${judgeMode ? " OR (json_extract(eg.policy,'$.egress.judge_endpoint')=? AND json_extract(eg.policy,'$.egress.judge_model')=?)" : ""})
      AND json_extract(eg.policy,'$.egress.external_retention') IN (SELECT value FROM json_each(?))`);
    bindings.push(value.model_endpoint, value.model, ...(judgeMode ? [value.model_endpoint, value.model] : []),
      JSON.stringify(EXTERNAL_RETENTION_CLASSES.filter(retention => retentionAccepted(retention, value.retention))));
  };
  if (model !== undefined) destination(model, false);
  if (judge !== undefined) destination(judge, true);
  clauses.push(")");
  return { sql: `(${clauses[0]} AND ${clauses.slice(1).join(" ")})`, bindings };
}

function allowedFieldSql(field: (typeof SOURCE_FIELDS)[number], required = false): string {
  const empty =
    field === "text"
      ? "events.text = ''"
      : field === "metadata"
        ? "(SELECT count(*) FROM json_each(events.metadata)) = 0"
        : `json_array_length(events.${field}) = 0`;
  return `(${required ? "0" : empty} OR EXISTS (
      SELECT 1 FROM json_each(json_extract(g.policy, '$.allowed_fields')) AS allowed
      WHERE allowed.value = '${field}'
    ))`;
}

export interface SourceServingScope {
  owner: boolean;
  /** Amortize common complete-field proofs over a large scoped scan. */
  bulk?: boolean;
  purpose?: SourcePurpose;
  /** Content classes the reader may not see; withheld in the same SQL as the source policy. */
  deny_classes?: readonly EventClass[];
}
/**
 * Serving-read source policy and class denial as one SQL predicate so LIMIT
 * counts authorized rows. Epoch 0 has no source policy to apply, but a denied
 * class still is. Missing grant tables deny every row.
 */
export function sourceServingSql(
  db: Database,
  scope: SourceServingScope,
  ceiling: number | null,
): { sql: string; bindings: (string | number)[] } | null {
  const policy = sourcePolicyServingSql(db, scope, ceiling);
  const classes = classDenialSql(db, scope.deny_classes ?? []);
  if (classes === null) return policy;
  if (policy === null) return classes;
  return { sql: `(${policy.sql} AND ${classes.sql})`, bindings: [...policy.bindings, ...classes.bindings] };
}
function sourcePolicyServingSql(
  db: Database,
  scope: SourceServingScope,
  ceiling: number | null,
): { sql: string; bindings: (string | number)[] } | null {
  // Construct the same bounded policy proof before and after first enrollment.
  // A hidden first source must not change a caller's statement/row footprint.
  const bindingsPresent = tableExists(db, "source_event_bindings");
  const grantsPresent = tableExists(db, "source_grants");
  const nativePresent = tableExists(db, "native_owner_evidence");
  if (sourcePolicyEpoch(db) === 0) return null;
  if (!bindingsPresent || !grantsPresent) {
    return { sql: "0", bindings: [] };
  }
  const purpose = scope.purpose ?? "recall";
  if (!(SOURCE_PURPOSES as readonly string[]).includes(purpose)) {
    return { sql: "0", bindings: [] };
  }
  // Owner fast-path: inspect the small source_grants table once per query and
  // avoid 6 correlated json_each() scans per candidate row even when active
  // grants omit optional fields such as attachments. Scoped readers never enter
  // this branch so hidden grants cannot alter their statement/row footprint.
  if (scope.owner) {
    const grantRows = db
      .query<{ source_key: string; status: string; policy: string }, []>(
        "SELECT source_key, status, policy FROM source_grants LIMIT 257",
      )
      .all();
    if (grantRows.length <= 256) {
      const fullyAllowedKeys: string[] = [];
      const partialGroups = new Map<string, { missing: (typeof SOURCE_FIELDS)[number][]; keys: string[] }>();
      let fallbackToFullSql = false;
      for (const row of grantRows) {
        if (row.status !== "active") continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.policy);
        } catch {
          fallbackToFullSql = true;
          break;
        }
        if (!isPlainObject(parsed)) {
          fallbackToFullSql = true;
          break;
        }
        const purposes = parsed["purposes"];
        if (!Array.isArray(purposes) || !purposes.includes(purpose)) continue;
        const floorLabel = parsed["sensitivity_floor"];
        const floorOrder =
          floorLabel === "public"
            ? SENSITIVITY_ORDER.public
            : floorLabel === "personal"
              ? SENSITIVITY_ORDER.personal
              : SENSITIVITY_ORDER.private;
        if (ceiling !== null && floorOrder > ceiling) continue;
        const allowedFields = parsed["allowed_fields"];
        if (!Array.isArray(allowedFields)) {
          fallbackToFullSql = true;
          break;
        }
        if (purpose === "extract" && !allowedFields.includes("text")) continue;
        const missing = SOURCE_FIELDS.filter((field) => !allowedFields.includes(field));
        if (missing.length === 0) {
          fullyAllowedKeys.push(row.source_key);
        } else {
          const groupKey = missing.join(",");
          let group = partialGroups.get(groupKey);
          if (group === undefined) {
            group = { missing, keys: [] };
            partialGroups.set(groupKey, group);
          }
          group.keys.push(row.source_key);
        }
      }
      if (!fallbackToFullSql) {
        if (fullyAllowedKeys.length === 0 && partialGroups.size === 0) {
          return {
            sql: "NOT EXISTS (SELECT 1 FROM source_event_bindings AS b WHERE b.event_id = events.event_id)",
            bindings: [],
          };
        }
        if (partialGroups.size === 0) {
          return {
            sql: `NOT EXISTS (SELECT 1 FROM source_event_bindings AS b WHERE b.event_id = events.event_id AND b.source_key NOT IN (${placeholders(fullyAllowedKeys.length)}))`,
            bindings: fullyAllowedKeys,
          };
        }
        const allowedBranches: string[] = [];
        const branchBindings: (string | number)[] = [];
        if (fullyAllowedKeys.length > 0) {
          allowedBranches.push(`b.source_key IN (${placeholders(fullyAllowedKeys.length)})`);
          branchBindings.push(...fullyAllowedKeys);
        }
        for (const group of partialGroups.values()) {
          const emptyChecks = group.missing.map((field) =>
            field === "text"
              ? "events.text = ''"
              : field === "metadata"
                ? "(SELECT count(*) FROM json_each(events.metadata)) = 0"
                : `json_array_length(events.${field}) = 0`,
          );
          allowedBranches.push(
            `(b.source_key IN (${placeholders(group.keys.length)}) AND ${emptyChecks.join(" AND ")})`,
          );
          branchBindings.push(...group.keys);
        }
        return {
          sql: `NOT EXISTS (SELECT 1 FROM source_event_bindings AS b WHERE b.event_id = events.event_id AND NOT (${allowedBranches.join(" OR ")}))`,
          bindings: branchBindings,
        };
      }
    }
  }
  const floor =
    ceiling === null
      ? "1"
      : `CASE json_extract(g.policy, '$.sensitivity_floor')
           WHEN 'public' THEN ${SENSITIVITY_ORDER.public}
           WHEN 'personal' THEN ${SENSITIVITY_ORDER.personal}
           WHEN 'private' THEN ${SENSITIVITY_ORDER.private}
           ELSE ${SENSITIVITY_ORDER.private}
         END <= ?`;
  const native = nativePresent
    ? ` OR EXISTS (
          SELECT 1 FROM native_owner_evidence AS n
          WHERE n.event_id = events.event_id AND n.origin = 'correction'
        )`
    : "";
  const sql = `(
    EXISTS (
      SELECT 1
        FROM source_event_bindings AS b
        JOIN source_grants AS g ON g.source_key = b.source_key
       WHERE b.event_id = events.event_id
         AND g.status = 'active'
         AND EXISTS (
           SELECT 1 FROM json_each(json_extract(g.policy, '$.purposes')) AS purpose
           WHERE purpose.value = ?
         )
         AND ${allowedFieldSql("text", purpose === "extract")}
         AND ${allowedFieldSql("subjects")}
         AND ${allowedFieldSql("attachments")}
         AND ${allowedFieldSql("metadata")}
         AND ${floor}
    )
    OR (
      NOT EXISTS (
        SELECT 1 FROM source_event_bindings AS b
        WHERE b.event_id = events.event_id
      )
      AND (? = 1${native})
    )
  )`;
  const bindings: (string | number)[] = [purpose];
  if (ceiling !== null) bindings.push(ceiling);
  bindings.push(scope.owner ? 1 : 0);
  if (!scope.owner && scope.bulk) {
    // The usual case is a source allowing text, subjects and metadata,
    // with an event that has no attachments. Build the qualifying source
    // set inside this statement once. Never expose the list to the caller.
    // Malformed unrelated grants cannot break this read. Anything outside
    // this sufficient condition retains the exact per-event predicate.
    // Even an all-fields grant must preserve the scalar predicate's
    // JSON failures if damaged rows violate the table constraints.
    const common = `events.attachments = '[]'
      AND (events.subjects = '[]' OR json_valid(events.subjects))
      AND (events.metadata = '{}' OR json_valid(events.metadata))
      AND EXISTS (
      SELECT 1 FROM source_event_bindings b
       WHERE b.event_id = events.event_id AND b.source_key IN (
         SELECT g.source_key FROM source_grants g WHERE g.status = 'active'
           AND CASE WHEN json_valid(g.policy) THEN
             json_type(g.policy, '$.purposes') = 'array'
             AND json_type(g.policy, '$.allowed_fields') = 'array'
             AND EXISTS (SELECT 1 FROM json_each(g.policy, '$.purposes') p WHERE p.value = ?)
             AND (SELECT count(DISTINCT value) FROM json_each(g.policy, '$.allowed_fields')
                    WHERE value IN ('text','subjects','metadata')) = 3
             AND ${floor}
           ELSE 0 END
       )
    )`;
    const commonBindings = ceiling === null ? [purpose] : [purpose, ceiling];
    return { sql: `(CASE WHEN ${common} THEN 1 ELSE ${sql} END)`, bindings: [...commonBindings, ...bindings] };
  }
  return { sql, bindings };
}

export function requireSourceEvents(
  db: Database,
  ids: readonly string[],
  scope: SourceReadScope,
): void {
  if (!sourceEventsAllowed(db, ids, scope)) fail("source_access_denied");
}

/** Current source floor applies to old projections as well as newly captured rows. */
export function sourceSensitivity(
  db: Database,
  ids: readonly string[],
  current: SensitivityHint,
  grantOf?: SourceGrantLookup,
): SensitivityHint {
  let floor = current;
  if (floor === "private") return floor;
  if (sourcePolicyEpoch(db) === 0) return floor;
  const stmt = db.query<{ source_key: string }, [string]>(
    "SELECT source_key FROM source_event_bindings WHERE event_id=?",
  );
  for (const id of ids) {
    const row = stmt.get(id);
    if (row !== null) {
      floor = raiseSensitivity(
        floor,
        (grantOf === undefined ? inspectSourceGrant(db, row.source_key) : grantOf(row.source_key))?.policy.sensitivity_floor ??
          "private",
      );
      if (floor === "private") return floor;
    }
  }
  return floor;
}

/** Native purge has not yet erased retained inference payload; never call that complete. */
function sourcePurgeBlockers(
  db: Database,
  sourceKey: string,
): SourceGrant["purge_blockers"] {
  const blockers: SourceGrant["purge_blockers"] = [];
  if (tableExists(db, "canon_write_intent_sources") && db.query("SELECT 1 FROM canon_write_intent_sources WHERE source_key=? UNION ALL SELECT 1 FROM canon_projection_sources WHERE source_key=? LIMIT 1").get(sourceKey, sourceKey) !== null) {
    blockers.push("canon_recovery_pending");
  }
  if (sourceStoresPending(db, sourceKey))
    blockers.push("owned_retrieval_pending");
  if (
    db
      .query("SELECT 1 FROM source_event_bindings WHERE source_key=? LIMIT 1")
      .get(sourceKey) !== null &&
    db
      .query(
        "SELECT 1 FROM source_store_inventory WHERE source_key=? AND payload_complete=1",
      )
      .get(sourceKey) === null
  )
    blockers.push("owned_payload_maintenance_pending");
  const claimSet = sourceClaimIdsQuery(db, sourceKey);
  if (
    db
      .query(
        `SELECT 1 FROM retrieval_ops WHERE state='pending' AND doc_id IN (${claimSet.sql}) LIMIT 1`,
      )
      .get(...claimSet.binds) !== null
  )
    blockers.push("retrieval_pending");
  const retainedClaims = db.query<{ claim_id: string; body_hash: string; payload: number }, string[]>(
    `SELECT claim_id,body_hash,(length(body)>0 OR claim_key IS NOT NULL OR object IS NOT NULL OR target IS NOT NULL OR subject IS NOT NULL OR predicate IS NOT NULL OR model_ref IS NOT NULL OR subjects!='[]' OR frontmatter!='{}' OR producer NOT IN ('deterministic','model','llm','owner')) AS payload FROM claims WHERE claim_id IN (${claimSet.sql}) LIMIT 10001`,
  ).all(...claimSet.binds);
  // The v2 children are payload too: the semantic row repeats subject,
  // predicate and the whole canonical object, and support rows keep the
  // anchors and the admission record. A tombstoned `claims` row proves nothing
  // while either survives, so purge stays blocked until the sweep clears them.
  const retainedClaimV2 = claimV2TablesPresent(db) && db.query(
    `SELECT 1 FROM claim_v2_semantics WHERE claim_id IN (${claimSet.sql}) UNION ALL SELECT 1 FROM claim_v2_support WHERE source_key=? LIMIT 1`,
  ).get(...claimSet.binds, sourceKey) !== null;
  if (retainedClaimV2 || retainedClaims.length > 10000 || retainedClaims.some(row => row.payload !== 0 || row.body_hash !== sourceBodyTombstoneHash("claims", row.claim_id)))
    blockers.push("claim_payload_retained");
  const retainedProposals = db.query<{ proposal_id: string; body_hash: string; payload: number }, [string]>(
    "SELECT DISTINCT p.proposal_id,p.body_hash,(length(p.body)>0 OR p.target IS NOT NULL OR p.frontmatter!='{}' OR p.subjects!='[]' OR p.producer!='deterministic') AS payload FROM proposals p JOIN json_each(p.provenance) e JOIN source_event_bindings b ON b.event_id=e.value WHERE b.source_key=? LIMIT 10001",
  ).all(sourceKey);
  if (retainedProposals.length > 10000 || retainedProposals.some(row => row.payload !== 0 || row.body_hash !== sourceBodyTombstoneHash("proposals", row.proposal_id)))
    blockers.push("proposal_payload_retained");
  // An empty table proves absence without retaining erased endpoint labels.
  // Old erasure reports may still contain guessable endpoint hashes; resume
  // their existing erasure operation before certifying completion again.
  const legacyRows = tableExists(db, "identity_links") && db.query("SELECT 1 FROM identity_links LIMIT 1").get() !== null;
  const legacyHashes = db.query(`SELECT 1 FROM source_store_inventory WHERE source_key=? AND erasure_report IS NOT NULL
    AND CASE WHEN json_valid(erasure_report) THEN (json_type(erasure_report,'$.affected_identity_hashes') IS NOT 'array' OR json_array_length(erasure_report,'$.affected_identity_hashes')>0) ELSE 1 END LIMIT 1`).get(sourceKey) !== null;
  if (legacyRows || legacyHashes) blockers.push("identity_payload_retained");
  if (
    db
      .query(
        "SELECT 1 FROM canon_holds WHERE proposal_id=(SELECT purge_receipt_id FROM source_grants WHERE source_key=?) LIMIT 1",
      )
      .get(sourceKey) !== null
  )
    blockers.push("canon_rewrite_pending");
  return blockers;
}

/** Timeout poisons only this host-bound port instance; a fresh composition must requalify locality. */
export function invalidateLocalSourcePort(port: object): void {
  localPorts.delete(port);
}
