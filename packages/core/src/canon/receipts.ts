import { isWorldCanonReceipt, parseWorldCanonReceipt, WORLD_CANON_RECEIPT_SCHEMA, type WorldCanonBasis, type WorldClaimBasis, type WorldCanonReceiptRecord, type ErasedWorldCanonReceipt, type RetainedWorldCanonReceipt } from "./world-receipt";
import { completedEventPurgeProofs } from "../ledger/purge";
import { MAX_CANON_IDENTITY_BINDINGS } from "../ledger/canon-recovery-schema";
import { canonicalJson } from "../util/hash";
import { isRfc3339 } from "../util/time";
import { isUlid } from "../util/ulid";
import { isPlainObject } from "../util/validate";
import { ABSENT_PAGE_HASH } from "../vault/write";
import { RECEIPTS_PATH } from "./receipt-path";
import { assertPageRelPath, assertReceiptPaths } from "./paths";
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Sensitivity } from "../agents/types";
import type {
  AuthorityTier,
  CanonicalProducer,
  ClaimTaint,
} from "../contracts/proposal";
import { tableExists } from "../ledger/schema";
import type { Writer } from "../vault/write";

/** Shared with the pre-RFC promotion log so a vault keeps one receipt file. */
export { RECEIPTS_PATH } from "./receipt-path";

export const RECEIPT_KINDS = ["write", "revert", "purge_rewrite"] as const;
export type ReceiptKind = (typeof RECEIPT_KINDS)[number];

export const PAGE_ACTIONS = ["create", "edit", "archive"] as const;
export type PageAction = (typeof PAGE_ACTIONS)[number];

export interface PageCandidate {
  page_id: string;
  rel_path: string;
  /** Authority of the page's most recent receipted write. */
  authority: AuthorityTier;
  /** `at` of the page's first receipt; "" when the page has none. */
  created_at: string;
}

export interface RetrievalOpRef {
  store: string;
  op: "upsert" | "remove";
  doc: string;
}

/** RFC 0002 §4.5. Key order here is the order the JSONL line is written in. */
export interface CanonReceipt {
  receipt_id: string;
  kind: ReceiptKind;
  claim_ids: string[];
  page_path: string;
  page_action: PageAction;
  before_hash: string | null;
  after_hash: string;
  archive_path: string | null;
  writer: Writer;
  producer: CanonicalProducer;
  model_ref: string | null;
  authority: AuthorityTier;
  confidence: number;
  sensitivity: Sensitivity;
  taint: ClaimTaint;
  provenance: string[];
  superseded: { claim_id: string; claim_key: string | null }[];
  candidates: PageCandidate[];
  retrieval_ops: RetrievalOpRef[];
  reverts: string | null;
  reverted_by: string | null;
  at: string;
}

export interface CanonReceiptRow {
  prior_receipt_id?: string | null; record_codec?: string; receipt_state?: string; world_basis?: string | null; own_id_origin?: string | null; purge_receipt_id?: string | null; erased_at?: string | null; erasure_integrity?: string | null;
  receipt_id: string;
  claim_ids: string;
  provenance: string;
  sensitivity: string;
  page_path: string;
  kind: string;
  before_hash: string | null;
  after_hash: string;
  at: string;
  receipt_kind: string;
  page_action: string;
  archive_path: string | null;
  writer: string;
  producer: string;
  model_ref: string | null;
  authority: string;
  confidence: number;
  taint: string;
  candidates: string;
  superseded: string;
  retrieval_ops: string;
  reverts: string | null;
  reverted_by: string | null;
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

const RECEIPT_HASH_RE = /^[0-9a-f]{64}$/;
const WORLD_CANON_PATH_RE = /^auto\/world\/[0-9a-f]{32}\.md$/;
const PRODUCER_AGENT_RE = /^agent:[A-Za-z0-9][A-Za-z0-9._-]*$/;
const VALID_RECEIPT_KINDS = new Set<string>(["write", "revert", "purge_rewrite"]);
const VALID_PAGE_ACTIONS = new Set<string>(["create", "edit", "archive"]);
const VALID_WRITERS = new Set<string>(["loop", "correction", "revert", "import"]);
const VALID_AUTHORITIES = new Set<string>(["owner_correction", "owner_authored", "connector_evidence", "model_inference"]);
const VALID_SENSITIVITIES = new Set<string>(["public", "personal", "private"]);
const VALID_TAINTS = new Set<string>(["clean", "quoted"]);
const VALID_PRODUCERS = new Set<string>(["deterministic", "model", "owner"]);
const WORLD_RECEIPT_DIRECT_MAX_RAW_BYTES = 3 * 1024 * 1024;

function isBoundedText(value: unknown, max = 1024): value is string {
  if (typeof value !== "string" || value.length > max || value.includes("\0")) return false;
  return value.length * 3 <= max || Buffer.byteLength(value, "utf8") <= max;
}

function isNonEmptyId(value: unknown): value is string {
  return isBoundedText(value, 1024) && value.length > 0;
}

function validateUniqueIdList(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length > MAX_CANON_IDENTITY_BINDINGS) return false;
  const len = value.length;
  if (len === 0) return true;
  if (len === 1) return isNonEmptyId(value[0]);
  if (len <= 6) {
    for (let i = 0; i < len; i += 1) {
      const item = value[i];
      if (!isNonEmptyId(item)) return false;
      for (let j = 0; j < i; j += 1) {
        if (value[j] === item) return false;
      }
    }
    return true;
  }
  const seen = new Set<string>();
  for (let i = 0; i < len; i += 1) {
    const item = value[i];
    if (!isNonEmptyId(item) || seen.has(item)) return false;
    seen.add(item);
  }
  return true;
}

function validateWorldBasisClaims(
  input: unknown,
  skipSupportHexRegex = false,
): input is WorldClaimBasis[] | null {
  if (input === null) return true;
  if (!Array.isArray(input) || input.length === 0 || input.length > 256) return false;
  let last = "";
  for (let i = 0; i < input.length; i += 1) {
    const claim = input[i] as Record<string, unknown> | null;
    if (claim === null || typeof claim !== "object" || Array.isArray(claim)) return false;
    const claimId = claim["claim_id"];
    const semanticKeyVal = claim["semantic_key"];
    const supports = claim["supports"];
    const rendering = claim["rendering"];
    const expectedKeys = rendering !== undefined ? 4 : 3;
    if (
      typeof claimId !== "string" ||
      !isUlid(claimId) ||
      claimId <= last ||
      typeof semanticKeyVal !== "string" ||
      !RECEIPT_HASH_RE.test(semanticKeyVal) ||
      !Array.isArray(supports) ||
      supports.length === 0 ||
      supports.length > 32 ||
      (rendering !== undefined && rendering !== "semantic/v1") ||
      Object.keys(claim).length !== expectedKeys
    ) {
      return false;
    }
    let prior = "";
    for (let j = 0; j < supports.length; j += 1) {
      const support = supports[j] as Record<string, unknown> | null;
      if (support === null || typeof support !== "object" || Array.isArray(support)) return false;
      const supportKeyVal = support["support_key"];
      const admissionHashVal = support["admission_hash"];
      if (
        typeof supportKeyVal !== "string" ||
        (skipSupportHexRegex ? supportKeyVal.length !== 64 : !RECEIPT_HASH_RE.test(supportKeyVal)) ||
        supportKeyVal <= prior ||
        typeof admissionHashVal !== "string" ||
        (skipSupportHexRegex ? admissionHashVal.length !== 64 : !RECEIPT_HASH_RE.test(admissionHashVal)) ||
        Object.keys(support).length !== 2
      ) {
        return false;
      }
      prior = supportKeyVal;
    }
    last = claimId;
  }
  return true;
}

/**
 * Direct strict validator for retained `kizuki.canon-receipt/v2` SQLite rows.
 * Enforces every structural, path, bound, ordering, and claim-membership rule
 * of `parseWorldCanonReceipt` + `validateRetainedReceipt` without redundant
 * double deep-cloning (`cloneExactJson` + `structuredClone`).
 */
function parseRetainedWorldReceiptRow(row: CanonReceiptRow): RetainedWorldCanonReceipt {
  const fastWorldPath =
    row.archive_path === null &&
    typeof row.page_path === "string" &&
    WORLD_CANON_PATH_RE.test(row.page_path);
  if (!fastWorldPath) assertReceiptPaths(row);
  if (
    row.record_codec !== WORLD_CANON_RECEIPT_SCHEMA ||
    row.receipt_state !== "retained" ||
    row.own_id_origin !== "core" ||
    row.world_basis === null ||
    row.world_basis === undefined
  ) {
    throw new Error("canon_receipt_invalid");
  }
  // Delegate oversized rows to the full byte-budgeting parser.
  const rawEstimate =
    row.world_basis.length +
    row.claim_ids.length +
    row.provenance.length +
    row.superseded.length +
    row.candidates.length +
    row.retrieval_ops.length;
  if (rawEstimate > WORLD_RECEIPT_DIRECT_MAX_RAW_BYTES) {
    return parseRetainedWorldReceiptRowSlow(row);
  }

  if (
    !isUlid(row.receipt_id) ||
    (row.prior_receipt_id !== null &&
      row.prior_receipt_id !== undefined &&
      (typeof row.prior_receipt_id !== "string" ||
        !isUlid(row.prior_receipt_id) ||
        row.prior_receipt_id === row.receipt_id)) ||
    row.prior_receipt_id === undefined ||
    !VALID_RECEIPT_KINDS.has(row.receipt_kind) ||
    !VALID_PAGE_ACTIONS.has(row.page_action) ||
    (!fastWorldPath && !isNonEmptyId(row.page_path)) ||
    (row.before_hash !== null &&
      (typeof row.before_hash !== "string" || !RECEIPT_HASH_RE.test(row.before_hash))) ||
    typeof row.after_hash !== "string" ||
    !RECEIPT_HASH_RE.test(row.after_hash) ||
    (row.archive_path !== null && !isNonEmptyId(row.archive_path)) ||
    !VALID_WRITERS.has(row.writer) ||
    typeof row.producer !== "string" ||
    (!VALID_PRODUCERS.has(row.producer) && !PRODUCER_AGENT_RE.test(row.producer)) ||
    row.producer.length > 4096 ||
    (row.model_ref !== null && !isNonEmptyId(row.model_ref)) ||
    !VALID_AUTHORITIES.has(row.authority) ||
    typeof row.confidence !== "number" ||
    !Number.isFinite(row.confidence) ||
    row.confidence < 0 ||
    row.confidence > 1 ||
    !VALID_SENSITIVITIES.has(row.sensitivity) ||
    !VALID_TAINTS.has(row.taint) ||
    (row.reverts !== null && !isNonEmptyId(row.reverts)) ||
    (row.reverted_by !== null && (typeof row.reverted_by !== "string" || !isUlid(row.reverted_by))) ||
    typeof row.at !== "string" ||
    !isRfc3339(row.at)
  ) {
    throw new Error("canon_receipt_invalid");
  }
  if (!fastWorldPath) {
    try {
      assertPageRelPath(row.page_path);
    } catch {
      throw new Error("canon_receipt_invalid");
    }
  }

  let basisRaw: unknown;
  try {
    basisRaw = JSON.parse(row.world_basis);
  } catch {
    throw new Error("canon_receipt_invalid");
  }
  if (
    !isPlainObject(basisRaw) ||
    Object.keys(basisRaw).length !== 3 ||
    basisRaw["schema"] !== "kizuki.world-canon-basis/v1" ||
    !Object.hasOwn(basisRaw, "before") ||
    !Object.hasOwn(basisRaw, "after") ||
    !validateWorldBasisClaims(basisRaw["before"]) ||
    !validateWorldBasisClaims(basisRaw["after"]) ||
    (basisRaw["before"] === null && basisRaw["after"] === null)
  ) {
    throw new Error("canon_receipt_invalid");
  }
  const basis = basisRaw as unknown as WorldCanonBasis;

  const claimIds = row.claim_ids === "[]" ? [] : parseJson<unknown>(row.claim_ids, []);
  const provenance = row.provenance === "[]" ? [] : parseJson<unknown>(row.provenance, []);
  const superseded = row.superseded === "[]" ? [] : parseJson<unknown>(row.superseded, []);
  const candidates = row.candidates === "[]" ? [] : parseJson<unknown>(row.candidates, []);
  const retrievalOps = row.retrieval_ops === "[]" ? [] : parseJson<unknown>(row.retrieval_ops, []);

  if (!validateUniqueIdList(claimIds) || !validateUniqueIdList(provenance)) {
    throw new Error("canon_receipt_invalid");
  }
  if (!Array.isArray(superseded) || superseded.length > MAX_CANON_IDENTITY_BINDINGS) {
    throw new Error("canon_receipt_invalid");
  }
  for (let i = 0; i < superseded.length; i += 1) {
    const item = superseded[i];
    if (
      !isPlainObject(item) ||
      Object.keys(item).length !== 2 ||
      !isNonEmptyId(item["claim_id"]) ||
      (item["claim_key"] !== null && !isNonEmptyId(item["claim_key"]))
    ) {
      throw new Error("canon_receipt_invalid");
    }
  }
  if (!Array.isArray(candidates) || candidates.length > 512) {
    throw new Error("canon_receipt_invalid");
  }
  for (let i = 0; i < candidates.length; i += 1) {
    const item = candidates[i];
    if (
      !isPlainObject(item) ||
      Object.keys(item).length !== 4 ||
      !isNonEmptyId(item["page_id"]) ||
      !isNonEmptyId(item["rel_path"]) ||
      typeof item["authority"] !== "string" ||
      !VALID_AUTHORITIES.has(item["authority"]) ||
      !isBoundedText(item["created_at"], 64)
    ) {
      throw new Error("canon_receipt_invalid");
    }
    try {
      assertPageRelPath(item["rel_path"]);
    } catch {
      throw new Error("canon_receipt_invalid");
    }
  }
  if (!Array.isArray(retrievalOps) || retrievalOps.length > 512) {
    throw new Error("canon_receipt_invalid");
  }
  for (let i = 0; i < retrievalOps.length; i += 1) {
    const item = retrievalOps[i];
    if (
      !isPlainObject(item) ||
      Object.keys(item).length !== 3 ||
      !isNonEmptyId(item["store"]) ||
      (item["op"] !== "upsert" && item["op"] !== "remove") ||
      !isNonEmptyId(item["doc"]) ||
      !item["doc"].startsWith("page:")
    ) {
      throw new Error("canon_receipt_invalid");
    }
  }

  if (claimIds.length > 0) {
    const before = basis.before;
    const after = basis.after;
    const totalBasis = (before?.length ?? 0) + (after?.length ?? 0);
    if (totalBasis <= 8) {
      for (let i = 0; i < claimIds.length; i += 1) {
        const cid = claimIds[i]!;
        let found = false;
        if (before !== null) {
          for (let j = 0; j < before.length; j += 1) {
            if (before[j]!.claim_id === cid) { found = true; break; }
          }
        }
        if (!found && after !== null) {
          for (let j = 0; j < after.length; j += 1) {
            if (after[j]!.claim_id === cid) { found = true; break; }
          }
        }
        if (!found) throw new Error("canon_receipt_invalid");
      }
    } else {
      const basisIds = new Set<string>();
      if (before !== null) {
        for (let i = 0; i < before.length; i += 1) basisIds.add(before[i]!.claim_id);
      }
      if (after !== null) {
        for (let i = 0; i < after.length; i += 1) basisIds.add(after[i]!.claim_id);
      }
      for (let i = 0; i < claimIds.length; i += 1) {
        if (!basisIds.has(claimIds[i]!)) throw new Error("canon_receipt_invalid");
      }
    }
  }

  return {
    receipt_id: row.receipt_id,
    kind: row.receipt_kind as ReceiptKind,
    claim_ids: claimIds,
    page_path: row.page_path,
    page_action: row.page_action as PageAction,
    before_hash: row.before_hash,
    after_hash: row.after_hash,
    archive_path: row.archive_path,
    writer: row.writer as Writer,
    producer: row.producer as CanonicalProducer,
    model_ref: row.model_ref,
    authority: row.authority as AuthorityTier,
    confidence: row.confidence,
    sensitivity: row.sensitivity as Sensitivity,
    taint: row.taint as ClaimTaint,
    provenance,
    superseded: superseded as CanonReceipt["superseded"],
    candidates: candidates as PageCandidate[],
    retrieval_ops: retrievalOps as RetrievalOpRef[],
    reverts: row.reverts,
    reverted_by: row.reverted_by,
    at: row.at,
    schema: WORLD_CANON_RECEIPT_SCHEMA,
    state: "retained",
    own_id_origin: "core",
    prior_receipt_id: row.prior_receipt_id,
    basis,
  };
}

function parseRetainedWorldReceiptRowSlow(row: CanonReceiptRow): RetainedWorldCanonReceipt {
  assertReceiptPaths(row);
  const receipt: CanonReceipt = {
    receipt_id: row.receipt_id,
    kind: row.receipt_kind as ReceiptKind,
    claim_ids: parseJson<string[]>(row.claim_ids, []),
    page_path: row.page_path,
    page_action: row.page_action as PageAction,
    before_hash: row.before_hash,
    after_hash: row.after_hash,
    archive_path: row.archive_path,
    writer: row.writer as Writer,
    producer: row.producer as CanonicalProducer,
    model_ref: row.model_ref,
    authority: row.authority as AuthorityTier,
    confidence: row.confidence,
    sensitivity: row.sensitivity as Sensitivity,
    taint: row.taint as ClaimTaint,
    provenance: parseJson<string[]>(row.provenance, []),
    superseded: parseJson<CanonReceipt["superseded"]>(row.superseded, []),
    candidates: parseJson<PageCandidate[]>(row.candidates, []),
    retrieval_ops: parseJson<RetrievalOpRef[]>(row.retrieval_ops, []),
    reverts: row.reverts,
    reverted_by: row.reverted_by,
    at: row.at,
  };
  const typed = parseWorldCanonReceipt({
    ...receipt,
    schema: row.record_codec,
    state: row.receipt_state,
    own_id_origin: row.own_id_origin,
    prior_receipt_id: row.prior_receipt_id,
    basis: parseJson(row.world_basis ?? "", null),
  });
  if (typed === null || typed.state !== "retained") throw new Error("canon_receipt_invalid");
  return typed;
}

export function rowToReceipt(row: CanonReceiptRow): CanonReceipt {
  if (row.receipt_state === "erased") throw new Error("canon_receipt_erased");
  if (row.record_codec === "kizuki.canon-receipt/v2") {
    return parseRetainedWorldReceiptRow(row);
  }
  assertReceiptPaths(row);
  const receipt: CanonReceipt = {
    receipt_id: row.receipt_id,
    kind: row.receipt_kind as ReceiptKind,
    claim_ids: parseJson<string[]>(row.claim_ids, []),
    page_path: row.page_path,
    page_action: row.page_action as PageAction,
    before_hash: row.before_hash,
    after_hash: row.after_hash,
    archive_path: row.archive_path,
    writer: row.writer as Writer,
    producer: row.producer as CanonicalProducer,
    model_ref: row.model_ref,
    authority: row.authority as AuthorityTier,
    confidence: row.confidence,
    sensitivity: row.sensitivity as Sensitivity,
    taint: row.taint as ClaimTaint,
    provenance: parseJson<string[]>(row.provenance, []),
    superseded: parseJson<CanonReceipt["superseded"]>(row.superseded, []),
    candidates: parseJson<PageCandidate[]>(row.candidates, []),
    retrieval_ops: parseJson<RetrievalOpRef[]>(row.retrieval_ops, []),
    reverts: row.reverts,
    reverted_by: row.reverted_by,
    at: row.at,
  };
  if (row.record_codec !== undefined && row.record_codec !== "v1") throw new Error("canon_receipt_invalid");
  return receipt;
}

export type CanonReceiptRecord = CanonReceipt | WorldCanonReceiptRecord;
export function rowToReceiptRecord(row: CanonReceiptRow): CanonReceiptRecord {
  if (row.receipt_state !== "erased") return rowToReceipt(row);
  const typed = parseWorldCanonReceipt({schema:row.record_codec,state:row.receipt_state,receipt_id:row.receipt_id,prior_receipt_id:row.prior_receipt_id,purge_receipt_id:row.purge_receipt_id,own_id_origin:row.own_id_origin,erased_at:row.erased_at,sensitivity:row.sensitivity,integrity:row.erasure_integrity});
  if (typed === null || typed.state !== "erased") throw new Error("canon_receipt_invalid");
  return typed;
}
export function isErasedReceipt(record: CanonReceiptRecord): record is ErasedWorldCanonReceipt {
  return "state" in record && record.state === "erased";
}

interface LegacyLine {
  receipt_id: string;
  proposal_id: string;
  provenance: string[];
  sensitivity: Sensitivity;
  page_path: string;
  kind: string;
  before_hash: string | null;
  after_hash: string;
  at: string;
}

/** Same mapping the v4 migration applies to a `promotions` row (§18.1). */
function fromLegacyLine(line: LegacyLine): CanonReceipt {
  assertReceiptPaths({ page_path: line.page_path, archive_path: null });
  return {
    receipt_id: line.receipt_id,
    kind: "write",
    claim_ids: [line.proposal_id],
    page_path: line.page_path,
    page_action:
      line.before_hash === null
        ? "create"
        : line.kind === "deletion"
          ? "archive"
          : "edit",
    before_hash: line.before_hash,
    after_hash: line.after_hash,
    archive_path: null,
    writer: "import",
    producer: "deterministic",
    model_ref: null,
    authority: "connector_evidence",
    confidence: 1,
    sensitivity: line.sensitivity,
    taint: "quoted",
    provenance: line.provenance,
    superseded: [],
    candidates: [],
    retrieval_ops: [],
    reverts: null,
    reverted_by: null,
    at: line.at,
  };
}

export function parseReceiptRecordLine(line: string): CanonReceiptRecord {
  const parsed = JSON.parse(line) as Record<string, unknown>;
  if (typeof parsed["proposal_id"] === "string" && !("claim_ids" in parsed)) {
    return fromLegacyLine(parsed as unknown as LegacyLine);
  }
  if ("schema" in parsed) {
    const typed = parseWorldCanonReceipt(parsed);
    if (typed === null) throw new Error("canon_receipt_invalid");
    return typed;
  }
  const receipt = parsed as unknown as CanonReceipt;
  assertReceiptPaths(receipt);
  return receipt;
}

export function parseReceiptLine(line: string): CanonReceipt {
  const receipt = parseReceiptRecordLine(line);
  if (isErasedReceipt(receipt)) throw new Error("canon_receipt_erased");
  return receipt;
}
export function readReceiptRecords(vaultPath: string): CanonReceiptRecord[] {
  const receiptsPath = join(vaultPath, RECEIPTS_PATH);
  if (!existsSync(receiptsPath)) return [];
  return readFileSync(receiptsPath, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map(parseReceiptRecordLine);
}

export function readReceiptsLog(vaultPath: string): CanonReceipt[] {
  return readReceiptRecords(vaultPath).filter((record): record is CanonReceipt => !isErasedReceipt(record));
}
function canonReceiptRow(db: Database, receiptId: string): CanonReceiptRow | null {
  if (!tableExists(db, "canon_receipts")) return null;
  return db
    .query<CanonReceiptRow, [string]>("SELECT * FROM canon_receipts WHERE receipt_id = ?")
    .get(receiptId);
}
export function getCanonReceiptRecord(db: Database, receiptId: string): CanonReceiptRecord | null {
  const row = canonReceiptRow(db, receiptId);
  return row === null ? null : rowToReceiptRecord(row);
}
export function getCanonReceipt(db: Database, receiptId: string): CanonReceipt | null {
  const record = getCanonReceiptRecord(db, receiptId);
  return record === null || isErasedReceipt(record) ? null : record;
}

/** Tuple shape returned by bulk `.values()` queries for retained v2 world receipts. */
export type RetainedWorldReceiptTuple = readonly [
  receiptId: string,
  receiptKind: string,
  pagePath: string | null,
  pageAction: string,
  beforeHash: string | null,
  afterHash: string,
  archivePath: string | null,
  writer: string,
  producer: string,
  modelRef: string | null,
  authority: string,
  confidence: number,
  sensitivity: string,
  taint: string,
  reverts: string | null,
  revertedBy: string | null,
  at: string,
  recordCodec: string,
  receiptState: string,
  ownIdOrigin: string | null,
  priorReceiptId: string | null,
  claimIds: string,
  provenance: string,
  worldBasis: string | null,
  emptyExtras: number,
];

/**
 * Direct strict validator for retained v2 `.values()` tuples where
 * `superseded = '[]'`, `candidates = '[]'`, and `retrieval_ops = '[]'`.
 * Returns `null` when caller should fall back to full row fetch (non-empty extras or oversized raw JSON);
 * throws `"canon_receipt_invalid"` on any validation failure.
 */
export function parseRetainedWorldReceiptTuple(
  tuple: RetainedWorldReceiptTuple,
): RetainedWorldCanonReceipt | null {
  const [
    receiptId,
    receiptKind,
    pagePath,
    pageAction,
    beforeHash,
    afterHash,
    archivePath,
    writer,
    producer,
    modelRef,
    authority,
    confidence,
    sensitivity,
    taint,
    reverts,
    revertedBy,
    at,
    recordCodec,
    receiptState,
    ownIdOrigin,
    priorReceiptId,
    claimIdsRaw,
    provenanceRaw,
    worldBasisRaw,
    emptyExtras,
  ] = tuple;

  if (emptyExtras !== 1) return null;
  if (
    recordCodec !== WORLD_CANON_RECEIPT_SCHEMA ||
    receiptState !== "retained" ||
    ownIdOrigin !== "core" ||
    worldBasisRaw === null ||
    pagePath === null
  ) {
    throw new Error("canon_receipt_invalid");
  }
  if (
    worldBasisRaw.length + claimIdsRaw.length + provenanceRaw.length + 6 >
    WORLD_RECEIPT_DIRECT_MAX_RAW_BYTES
  ) {
    return null;
  }
  const fastWorldPath = archivePath === null && WORLD_CANON_PATH_RE.test(pagePath);
  if (!fastWorldPath) {
    assertReceiptPaths({ page_path: pagePath, archive_path: archivePath });
  }
  if (
    !isUlid(receiptId) ||
    (priorReceiptId !== null &&
      (typeof priorReceiptId !== "string" ||
        !isUlid(priorReceiptId) ||
        priorReceiptId === receiptId)) ||
    !VALID_RECEIPT_KINDS.has(receiptKind) ||
    !VALID_PAGE_ACTIONS.has(pageAction) ||
    (!fastWorldPath && !isNonEmptyId(pagePath)) ||
    (beforeHash !== null && (typeof beforeHash !== "string" || !RECEIPT_HASH_RE.test(beforeHash))) ||
    typeof afterHash !== "string" ||
    !RECEIPT_HASH_RE.test(afterHash) ||
    (archivePath !== null && !isNonEmptyId(archivePath)) ||
    !VALID_WRITERS.has(writer) ||
    typeof producer !== "string" ||
    (!VALID_PRODUCERS.has(producer) && !PRODUCER_AGENT_RE.test(producer)) ||
    producer.length > 4096 ||
    (modelRef !== null && !isNonEmptyId(modelRef)) ||
    !VALID_AUTHORITIES.has(authority) ||
    typeof confidence !== "number" ||
    !Number.isFinite(confidence) ||
    confidence < 0 ||
    confidence > 1 ||
    !VALID_SENSITIVITIES.has(sensitivity) ||
    !VALID_TAINTS.has(taint) ||
    (reverts !== null && !isNonEmptyId(reverts)) ||
    (revertedBy !== null && (typeof revertedBy !== "string" || !isUlid(revertedBy))) ||
    typeof at !== "string" ||
    !isRfc3339(at)
  ) {
    throw new Error("canon_receipt_invalid");
  }
  if (!fastWorldPath) {
    try {
      assertPageRelPath(pagePath);
    } catch {
      throw new Error("canon_receipt_invalid");
    }
  }

  let basisRaw: unknown;
  try {
    basisRaw = JSON.parse(worldBasisRaw);
  } catch {
    throw new Error("canon_receipt_invalid");
  }
  if (
    basisRaw === null ||
    typeof basisRaw !== "object" ||
    Array.isArray(basisRaw) ||
    Object.keys(basisRaw).length !== 3 ||
    (basisRaw as Record<string, unknown>)["schema"] !== "kizuki.world-canon-basis/v1" ||
    !Object.hasOwn(basisRaw, "before") ||
    !Object.hasOwn(basisRaw, "after") ||
    !validateWorldBasisClaims((basisRaw as Record<string, unknown>)["before"], false) ||
    !validateWorldBasisClaims((basisRaw as Record<string, unknown>)["after"], true) ||
    ((basisRaw as Record<string, unknown>)["before"] === null &&
      (basisRaw as Record<string, unknown>)["after"] === null)
  ) {
    throw new Error("canon_receipt_invalid");
  }
  const basis = basisRaw as unknown as WorldCanonBasis;

  const claimIds = claimIdsRaw === "[]" ? [] : parseJson<unknown>(claimIdsRaw, []);
  const provenance = provenanceRaw === "[]" ? [] : parseJson<unknown>(provenanceRaw, []);
  if (!validateUniqueIdList(claimIds) || !validateUniqueIdList(provenance)) {
    throw new Error("canon_receipt_invalid");
  }

  if (claimIds.length > 0) {
    const before = basis.before;
    const after = basis.after;
    const totalBasis = (before?.length ?? 0) + (after?.length ?? 0);
    if (totalBasis <= 8) {
      for (let i = 0; i < claimIds.length; i += 1) {
        const cid = claimIds[i]!;
        let found = false;
        if (before !== null) {
          for (let j = 0; j < before.length; j += 1) {
            if (before[j]!.claim_id === cid) { found = true; break; }
          }
        }
        if (!found && after !== null) {
          for (let j = 0; j < after.length; j += 1) {
            if (after[j]!.claim_id === cid) { found = true; break; }
          }
        }
        if (!found) throw new Error("canon_receipt_invalid");
      }
    } else {
      const basisIds = new Set<string>();
      if (before !== null) {
        for (let i = 0; i < before.length; i += 1) basisIds.add(before[i]!.claim_id);
      }
      if (after !== null) {
        for (let i = 0; i < after.length; i += 1) basisIds.add(after[i]!.claim_id);
      }
      for (let i = 0; i < claimIds.length; i += 1) {
        if (!basisIds.has(claimIds[i]!)) throw new Error("canon_receipt_invalid");
      }
    }
  }

  return {
    receipt_id: receiptId,
    kind: receiptKind as ReceiptKind,
    claim_ids: claimIds,
    page_path: pagePath,
    page_action: pageAction as PageAction,
    before_hash: beforeHash,
    after_hash: afterHash,
    archive_path: archivePath,
    writer: writer as Writer,
    producer: producer as CanonicalProducer,
    model_ref: modelRef,
    authority: authority as AuthorityTier,
    confidence,
    sensitivity: sensitivity as Sensitivity,
    taint: taint as ClaimTaint,
    provenance,
    superseded: [],
    candidates: [],
    retrieval_ops: [],
    reverts,
    reverted_by: revertedBy,
    at,
    schema: WORLD_CANON_RECEIPT_SCHEMA,
    state: "retained",
    own_id_origin: "core",
    prior_receipt_id: priorReceiptId,
    basis,
  };
}

/** Parse one stored row for typed-only callers, preserving every legacy/erased/codec refusal. */
export function worldCanonReceiptFromRow(row: CanonReceiptRow): RetainedWorldCanonReceipt | null {
  if (row.receipt_state !== "erased" && (row.record_codec === undefined || row.record_codec === "v1")) {
    assertReceiptPaths(row);
    return null;
  }
  // Unsupported codecs, malformed typed rows and erased-record integrity keep
  // the existing parser. In particular, an erased v1 row is still invalid.
  const record = rowToReceiptRecord(row);
  return isErasedReceipt(record) || !isWorldCanonReceipt(record) ? null : record;
}

/** Typed-proof callers need no legacy JSON payload, but retain every refusal. */
export function getWorldCanonReceipt(db: Database, receiptId: string): RetainedWorldCanonReceipt | null {
  const row = canonReceiptRow(db, receiptId);
  return row === null ? null : worldCanonReceiptFromRow(row);
}

/** Batched equivalent of `getWorldCanonReceipt` over chunked `json_each(?)` lookups. */
export function getWorldCanonReceipts(
  db: Database,
  receiptIds: readonly string[],
): Map<string, RetainedWorldCanonReceipt> {
  const results = new Map<string, RetainedWorldCanonReceipt>();
  if (receiptIds.length === 0 || !tableExists(db, "canon_receipts")) return results;
  const unique = [...new Set(receiptIds)];
  const stmt = db.query<CanonReceiptRow, [string]>(
    "SELECT * FROM canon_receipts WHERE receipt_id IN (SELECT value FROM json_each(?))",
  );
  for (let offset = 0; offset < unique.length; offset += 1000) {
    const chunk = unique.slice(offset, offset + 1000);
    const rows = stmt.all(JSON.stringify(chunk));
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      const typed = worldCanonReceiptFromRow(row);
      if (typed !== null) results.set(typed.receipt_id, typed);
    }
  }
  return results;
}

/** One bounded causal history in the existing journal, including erased bridges.
 * Erased records keep only opaque operation edges. Page identity comes from
 * retained records; entirely erased histories with no retained page detach.
 */
export function worldReceiptChain(db: Database, pagePath: string): WorldCanonReceiptRecord[] {
  return receiptJournalShape(db).typed ? typedReceiptChain(db, pagePath) : [];
}

const receiptJournalShapeCache = new WeakMap<Database, { sv: number; shape: { exists: boolean; typed: boolean } }>();

/** One bounded schema probe; per-row readers call it once per receipt, so it is cached by schema_version. */
function receiptJournalShape(db: Database): { exists: boolean; typed: boolean } {
  const sv = db.query<{ schema_version: number }, []>("PRAGMA schema_version").get()?.schema_version ?? -1;
  const cached = receiptJournalShapeCache.get(db);
  if (sv >= 0 && cached !== undefined && cached.sv === sv) return cached.shape;
  const row = db.query<{ columns: number; typed: number | null }, []>(
    "SELECT count(*) AS columns, max(name = 'prior_receipt_id') AS typed FROM pragma_table_info('canon_receipts')",
  ).get();
  const shape = { exists: (row?.columns ?? 0) > 0, typed: row?.typed === 1 };
  if (sv >= 0) receiptJournalShapeCache.set(db, { sv, shape });
  return shape;
}

function typedReceiptChain(db: Database, pagePath: string): WorldCanonReceiptRecord[] {
  const anchors = db.query<CanonReceiptRow, [string]>(
    "SELECT * FROM canon_receipts WHERE page_path=? AND record_codec='kizuki.canon-receipt/v2' LIMIT 4097",
  ).all(pagePath);
  if (anchors.length === 0) return [];
  const fail = (): never => { throw new Error("typed canon receipt lineage invalid"); };
  if (anchors.length > 4096) fail();
  const anchorById = new Map<string, CanonReceiptRow>();
  for (let i = 0; i < anchors.length; i += 1) {
    anchorById.set(anchors[i]!.receipt_id, anchors[i]!);
  }
  const cache = new Map<string, WorldCanonReceiptRecord>();
  const read = (id: string): WorldCanonReceiptRecord => {
    const cached = cache.get(id); if (cached !== undefined) return cached;
    if (cache.size >= 4096) fail();
    const anchorRow = anchorById.get(id);
    const record = anchorRow !== undefined ? rowToReceiptRecord(anchorRow) : getCanonReceiptRecord(db, id);
    if (record === null || (!isErasedReceipt(record) && !isWorldCanonReceipt(record))) return fail();
    if (isErasedReceipt(record)) {
      const event = db.query<{ event_id: string }, [string]>(
        "SELECT event_id FROM event_purges WHERE receipt_id=?",
      ).get(record.purge_receipt_id);
      const proof = event === null ? null : completedEventPurgeProofs(db, [event.event_id]);
      if (proof?.[0]?.purge_receipt_id !== record.purge_receipt_id) fail();
    } else if (record.page_path !== pagePath) fail();
    cache.set(id, record);
    return record;
  };
  const ancestry = new Set<string>();
  let root = read(anchors[0]!.receipt_id);
  while (root.prior_receipt_id !== null) {
    if (ancestry.has(root.receipt_id)) fail();
    ancestry.add(root.receipt_id);
    root = read(root.prior_receipt_id);
  }
  // A retained root must prove an initial creation. A purge rewrite or revert
  // cannot turn into one merely by dropping its edge to erased history.
  if (!isErasedReceipt(root) && (root.kind !== "write" || root.page_action !== "create" ||
      root.before_hash !== null || root.basis.before !== null || root.reverts !== null)) fail();
  const result: WorldCanonReceiptRecord[] = [], seen = new Set<string>();
  let current = root;
  while (true) {
    if (seen.has(current.receipt_id)) fail();
    seen.add(current.receipt_id); result.push(current);
    const children = db.query<{ receipt_id: string }, [string]>(
      "SELECT receipt_id FROM canon_receipts WHERE prior_receipt_id=? LIMIT 2",
    ).all(current.receipt_id);
    if (children.length === 0) break;
    if (children.length !== 1) fail();
    const child = read(children[0]!.receipt_id);
    if (!isErasedReceipt(current) && !isErasedReceipt(child) &&
      ((child.before_hash ?? ABSENT_PAGE_HASH) !== current.after_hash ||
       canonicalJson(child.basis.before) !== canonicalJson(current.basis.after))) fail();
    current = child;
  }
  if (anchors.some(anchor => !seen.has(anchor.receipt_id))) fail();
  return result;
}

export function latestWorldReceiptRecord(db: Database, pagePath: string): WorldCanonReceiptRecord | null {
  return worldReceiptChain(db, pagePath).at(-1) ?? null;
}

/**
 * Canon receipts recorded after `afterReceiptId`, or all of them when null.
 * Freshness checks run on every read, so they count rows instead of
 * materializing and parsing every receipt.
 */
export function countCanonReceipts(
  db: Database,
  afterReceiptId: string | null = null,
): number {
  if (!tableExists(db, "canon_receipts")) return 0;
  if (afterReceiptId === null) {
    return db.query<{ count: number }, []>(
      "SELECT COUNT(*) AS count FROM canon_receipts",
    ).get()?.count ?? 0;
  }
  return db.query<{ count: number }, [string]>(
    "SELECT COUNT(*) AS count FROM canon_receipts WHERE receipt_id > ?",
  ).get(afterReceiptId)?.count ?? 0;
}

export interface ListCanonReceiptsOptions {
  page_path?: string;
  writer?: string;
  since?: string;
  newest_first?: boolean;
  include_reverted?: boolean;
  only_reverted?: boolean;
  only_ambiguous?: boolean;
  only_contested?: boolean;
  limit?: number;
  offset?: number;
}

export function listCanonReceipts(
  db: Database,
  opts: ListCanonReceiptsOptions = {},
): CanonReceipt[] {
  if (!tableExists(db, "canon_receipts")) return [];
  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 10_000);
  const offset = Math.max(opts.offset ?? 0, 0);
  const clauses: string[] = ["page_path IS NOT NULL"];
  const params: (string | number)[] = [];
  if (opts.page_path !== undefined) {
    clauses.push("page_path = ?");
    params.push(opts.page_path);
  }
  if (opts.writer !== undefined) {
    clauses.push("writer = ?");
    params.push(opts.writer);
  }
  if (opts.since !== undefined) {
    clauses.push("at >= ?");
    params.push(opts.since);
  }
  if (opts.include_reverted === false) {
    clauses.push("reverted_by IS NULL");
  }
  if (opts.only_reverted === true) clauses.push("reverted_by IS NOT NULL");
  if (opts.only_ambiguous === true) clauses.push("json_array_length(candidates) > 0");
  if (opts.only_contested === true) {
    if (!tableExists(db, "claims")) return [];
    clauses.push(`EXISTS (
      SELECT 1 FROM claims receipt_claim
      JOIN claims sibling_claim
        ON sibling_claim.claim_key = receipt_claim.claim_key
       AND sibling_claim.status = 'live'
      WHERE receipt_claim.receipt_id = canon_receipts.receipt_id
        AND receipt_claim.claim_key IS NOT NULL
        AND receipt_claim.status = 'live'
      GROUP BY receipt_claim.claim_key
      HAVING count(*) > 1
    )`);
  }
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
  const order = opts.newest_first === true ? "at DESC, receipt_id DESC" : "at, receipt_id";
  return db
    .query<CanonReceiptRow, (string | number)[]>(
      `SELECT * FROM canon_receipts${where} ORDER BY ${order} LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset)
    .map(rowToReceipt);
}

/** Later un-reverted receipts on the same page, newest first. */
export function laterReceiptsForPage(
  db: Database,
  pagePath: string,
  after: { at: string; receipt_id: string },
): CanonReceipt[] {
  if (!tableExists(db, "canon_receipts")) return [];
  const chain = worldReceiptChain(db, pagePath);
  if (chain.length > 0) {
    const index = chain.findIndex(record => record.receipt_id === after.receipt_id);
    if (index < 0) throw new Error("typed canon receipt lineage invalid");
    return chain.slice(index + 1).reverse().filter((record): record is import("./world-receipt").RetainedWorldCanonReceipt =>
      !isErasedReceipt(record) && record.reverted_by === null);
  }
  return db
    .query<CanonReceiptRow, [string, string, string, string]>(
      `SELECT * FROM canon_receipts
        WHERE page_path = ?
          AND reverted_by IS NULL
          AND (at > ? OR (at = ? AND receipt_id > ?))
        ORDER BY at DESC, receipt_id DESC`,
    )
    .all(pagePath, after.at, after.at, after.receipt_id)
    .map(rowToReceipt);
}

/** The next receipt on the same page, including reverted writes; one indexed row. */
export function nextReceiptForPage(
  db: Database,
  pagePath: string,
  after: { at: string; receipt_id: string },
): CanonReceipt | null {
  const shape = receiptJournalShape(db);
  if (!shape.exists) return null;
  const chain = shape.typed ? typedReceiptChain(db, pagePath) : [];
  if (chain.length > 0) {
    const index = chain.findIndex(record => record.receipt_id === after.receipt_id);
    if (index < 0) throw new Error("typed canon receipt lineage invalid");
    const next = chain[index + 1];
    return next === undefined || isErasedReceipt(next) ? null : next;
  }
  const row = db
    .query<CanonReceiptRow, [string, string, string, string]>(
      `SELECT * FROM canon_receipts
        WHERE page_path = ?
          AND (at > ? OR (at = ? AND receipt_id > ?))
        ORDER BY at, receipt_id LIMIT 1`,
    )
    .get(pagePath, after.at, after.at, after.receipt_id);
  return row === null ? null : rowToReceipt(row);
}

export function latestReceiptForPage(db: Database, pagePath: string): CanonReceipt | null {
  if (!tableExists(db, "canon_receipts")) return null;
  const typed = latestWorldReceiptRecord(db, pagePath);
  if (typed !== null) return isErasedReceipt(typed) ? null : typed;
  // Receipt timestamps describe the asserted fact and may be backdated. The
  // page index instead records the receipt that produced the bytes on disk.
  if (tableExists(db, "page_index")) {
    const indexed = db
      .query<{ last_receipt: string | null }, [string]>(
        "SELECT last_receipt FROM page_index WHERE rel_path = ? LIMIT 1",
      )
      .get(pagePath);
    if (indexed?.last_receipt !== null && indexed?.last_receipt !== undefined) {
      const current = getCanonReceipt(db, indexed.last_receipt);
      if (current !== null && current.page_path === pagePath) return current;
    }
  }
  const row = db
    .query<CanonReceiptRow, [string]>(
      "SELECT * FROM canon_receipts WHERE page_path = ? ORDER BY at DESC, receipt_id DESC LIMIT 1",
    )
    .get(pagePath);
  return row === null ? null : rowToReceipt(row);
}

export function receiptsForClaim(db: Database, claimId: string): CanonReceipt[] {
  if (!tableExists(db, "canon_receipts")) return [];
  return db
    .query<CanonReceiptRow, [string]>(
      `SELECT r.* FROM canon_receipts r, json_each(r.claim_ids) j
        WHERE j.value = ? ORDER BY r.at, r.receipt_id`,
    )
    .all(claimId)
    .map(rowToReceipt);
}
