import { sha256Hex } from "../util/hash";
import {
  isSensitivity,
} from "../agents/types";
import type { Sensitivity } from "../agents/types";
import { isRfc3339 } from "../util/time";
import { isPlainObject } from "../util/validate";
import {
  PortError,
  requirePortCapability,
} from "./ports";
import type {
  Port,
  PortDescriptor,
} from "./ports";

export const RETRIEVAL_CONTRACT = "kizuki.retrieval/v1" as const;
export const RETRIEVAL_CONTRACT_MINOR = 0;
export const MAX_RETRIEVAL_LIMIT = 100;
/** Additive, opt-in erasure contract. Existing exact-ID methods keep v1 semantics. */
export const PROVENANCE_ERASURE_CAPABILITY = "provenance-erasure/v1" as const;
export const DOCUMENT_SCOPE_CAPABILITY = "document-scope/v1" as const;
export const MAX_RETRIEVAL_DOCUMENT_SCOPE = 5_000;
export const MUTATION_FENCE_CAPABILITY = "mutation-fence/v1" as const;
export const RETRIEVAL_CAPABILITIES = [
  "lexical",
  "vector",
  "hybrid",
  "graph",
  PROVENANCE_ERASURE_CAPABILITY,
  MUTATION_FENCE_CAPABILITY,
  DOCUMENT_SCOPE_CAPABILITY,
] as const;
export type RetrievalCapability =
  (typeof RETRIEVAL_CAPABILITIES)[number];

export const RETRIEVAL_DOC_KINDS = [
  "page",
  "event",
  "claim",
] as const;
export type RetrievalDocKind = (typeof RETRIEVAL_DOC_KINDS)[number];

export type RetrievalAuthority =
  | "owner_correction"
  | "owner_authored"
  | "connector_evidence"
  | "model_inference";

export interface RetrievalDoc {
  readonly doc_id: string;
  readonly kind: RetrievalDocKind;
  readonly title: string;
  readonly text: string;
  /** Null is outside the sensitivity lattice and must never be served. */
  readonly sensitivity: Sensitivity | null;
  readonly taint: "clean" | "quoted";
  readonly authority: RetrievalAuthority;
  readonly subjects: readonly string[];
  readonly provenance: readonly string[];
  readonly occurred_at: string | null;
  /** Null means the authoritative source does not establish an update instant. */
  readonly updated_at: string | null;
}

/** Exact current content and metadata admitted by Core before any engine ranking. */
export interface RetrievalDocumentScope {
  readonly doc_id: string;
  readonly title_sha256: string;
  readonly text_sha256: string;
  readonly metadata: Omit<RetrievalDoc, "title" | "text">;
}

export function retrievalDocumentScope(doc: RetrievalDoc): RetrievalDocumentScope {
  const { doc_id, kind, sensitivity, taint, authority, subjects, provenance, occurred_at, updated_at } = doc;
  return { doc_id, title_sha256: sha256Hex(doc.title), text_sha256: sha256Hex(doc.text),
    metadata: { doc_id, kind, sensitivity, taint, authority, subjects, provenance, occurred_at, updated_at } };
}

export interface RetrievalScope {
  /** Only document-scope/v1 ports may receive this exact authorized domain. Empty means no documents. */
  readonly documents?: readonly RetrievalDocumentScope[];
  readonly kinds?: readonly RetrievalDocKind[];
  readonly subjects?: readonly string[];
  readonly since?: string;
  readonly until?: string;
}

export interface RetrievalQuery {
  readonly text: string;
  readonly mode: "lexical" | "vector" | "hybrid";
  readonly scope: RetrievalScope;
  readonly ceiling: Sensitivity;
  readonly limit: number;
  readonly deadline_ms: number;
}

export interface RetrievalHit {
  readonly doc_id: string;
  readonly score: number;
  readonly snippet: string;
  readonly kind: RetrievalDocKind;
  readonly sensitivity: Sensitivity;
  readonly taint: "clean" | "quoted";
  readonly authority: RetrievalAuthority;
  readonly lane_scores?: Readonly<Record<string, number>>;
}

export interface RetrievalResult {
  readonly hits: RetrievalHit[];
  readonly degraded: string[];
  readonly timings_ms: Record<string, number>;
  readonly space: string | null;
  readonly candidates_seen?: number;
  readonly dropped?: number;
  readonly tokens_used?: number;
}

export interface RetrievalMutationReport {
  /** Inputs processed, including already-current idempotent inputs. */
  readonly processed: number;
}

export interface AbsenceProof {
  readonly checked: number;
  readonly found: string[];
  readonly store: string;
  readonly method: string;
  readonly at: string;
}

export interface ProvenanceAbsenceProof extends AbsenceProof {
  readonly scope: "event-provenance/v1";
}

export interface EntityRef {
  readonly entity_id: string;
}

export interface GraphEdge {
  readonly from: string;
  readonly to: string;
  readonly type: string;
  readonly weight: number;
  readonly provenance: readonly string[];
}

export interface GraphResult {
  readonly entity: string;
  readonly edges: GraphEdge[];
  readonly truncated: boolean;
}

export interface GraphQueryOptions {
  readonly hops: number;
  readonly limit: number;
  readonly ceiling: Sensitivity;
}

/** Retained ownership proof; consumers recheck it synchronously at acknowledgment. */
export interface RetrievalMutationFence {
  readonly store: string;
  /** Throw if ownership or generation changed. Must complete synchronously. */
  assertCurrent(): void;
}

/** One bounded embedding pass: chunks embedded, distinct documents they belong to, chunks still without a vector. */
export interface EmbedProgress {
  readonly chunks: number;
  readonly documents: number;
  readonly remaining: number;
}

export interface RetrievalPort extends Port {
  /**
   * Requires mutation-fence/v1. Resolve only while exclusively
   * owning the current store generation, after every earlier mutation has
   * stopped and cannot publish later. Ownership must last until close. A
   * reacquired caller lease or a timeout alone is not a fence. Refuse if this
   * cannot be proved, including pending asynchronous work or changed custody.
   */
  fenceMutations?(): Promise<RetrievalMutationFence>;
  /**
   * Stage before atomic replacement. Cancellation retains the active generation.
   * snapshot_id identifies the caller's authoritative revisions and policy epoch.
   * Private resumable staging participates in document/provenance erasure and absence proofs.
   * Call assertCurrent immediately before activation and before committing it when supplied;
   * a thrown error must leave the prior generation active. Core also revalidates after settlement.
   */
  rebuildFromDocuments?(docs: AsyncIterable<RetrievalDoc> | Iterable<RetrievalDoc>, options?: { signal?: AbortSignal; snapshot_id?: string; assertCurrent?: () => void }): Promise<void>;
  upsert(docs: readonly RetrievalDoc[]): Promise<RetrievalMutationReport>;
  /**
   * Embed up to `limit` chunks that have no vector yet and report what is left.
   * Absent when the port has no embedding provider bound.
   */
  embedPending?(options?: { limit?: number }): Promise<EmbedProgress>;
  search(query: RetrievalQuery): Promise<RetrievalResult>;
  /** Remove only the requested document identities and their owned projections. */
  remove(ids: readonly string[]): Promise<RetrievalMutationReport>;
  /** Check only the requested document identities. This is not a provenance proof. */
  verifyAbsent(ids: readonly string[]): Promise<AbsenceProof>;
  /**
   * Requires provenance-erasure/v1. Raw event IDs match both raw and event:
   * provenance. Remove every supported document and its owned projections;
   * document names themselves are not event IDs. Each request is <= 500 IDs.
   */
  removeByProvenance?(eventIds: readonly string[]): Promise<RetrievalMutationReport>;
  /** Findings name requested raw event IDs whose derived support still exists. */
  verifyProvenanceAbsent?(eventIds: readonly string[]): Promise<ProvenanceAbsenceProof>;
  neighbors(
    entity: EntityRef,
    options: GraphQueryOptions,
  ): Promise<GraphResult>;
}

function invalid(field: string): never {
  throw new PortError(
    "config_invalid",
    `retrieval ${field} is invalid`,
    false,
  );
}

function validStrings(
  value: unknown,
  opts: { nonEmpty?: boolean; max?: number } = {},
  owned?: string[],
): value is string[] {
  if (!Array.isArray(value)) return false;
  const length = value.length;
  if (length > (opts.max ?? 1_000) || (opts.nonEmpty === true && !length)) return false;
  if (owned && typeof Reflect.get(value, "toJSON") === "function") return false;
  for (let i = 0; i < length; i++) {
    // Array.every skips holes. Persisted JSON would replace them with null.
    if (!Object.hasOwn(value, i)) return false;
    const item: unknown = value[i];
    if (typeof item !== "string" || item.length === 0 || item.length > 4_096) return false;
    owned?.push(item);
  }
  return true;
}

/** One owned snapshot supplies the identity, memberships, capacity and wire
 * image. Capture fields once in input order so old serialized rows compare
 * exactly, including callers that supply additional JSON metadata. */
export function validateRetrievalDoc(input: unknown): RetrievalDoc {
  if (!isPlainObject(input)) invalid("document");
  const value = { ...input };
  if (typeof value["toJSON"] === "function") invalid("document");
  if (
    typeof value["kind"] !== "string" ||
    !(RETRIEVAL_DOC_KINDS as readonly string[]).includes(value["kind"])
  ) {
    invalid("document.kind");
  }
  if (
    typeof value["doc_id"] !== "string" ||
    value["doc_id"].length === 0 ||
    value["doc_id"].length > 1_024 ||
    !value["doc_id"].startsWith(`${value["kind"]}:`) ||
    value["doc_id"].length <= value["kind"].length + 1
  ) {
    invalid("document.doc_id");
  }
  for (const field of ["title", "text"] as const) {
    if (typeof value[field] !== "string") {
      invalid(`document.${field}`);
    }
  }
  if (value["sensitivity"] !== null && !isSensitivity(value["sensitivity"])) {
    invalid("document.sensitivity");
  }
  if (value["taint"] !== "clean" && value["taint"] !== "quoted") {
    invalid("document.taint");
  }
  if (
    value["authority"] !== "owner_correction" &&
    value["authority"] !== "owner_authored" &&
    value["authority"] !== "connector_evidence" &&
    value["authority"] !== "model_inference"
  ) {
    invalid("document.authority");
  }
  const subjects: string[] = [], provenance: string[] = [];
  if (!validStrings(value["subjects"], { max: 1_000 }, subjects)) {
    invalid("document.subjects");
  }
  if (!validStrings(value["provenance"], { max: 10_000 }, provenance)) {
    invalid("document.provenance");
  }
  if (
    value["occurred_at"] !== null &&
    !isRfc3339(value["occurred_at"])
  ) {
    invalid("document.occurred_at");
  }
  if (value["updated_at"] !== null && !isRfc3339(value["updated_at"])) {
    invalid("document.updated_at");
  }
  value["subjects"] = subjects;
  value["provenance"] = provenance;
  // The eleven contract fields now contain only owned arrays and scalars.
  // Preserve the serialized meaning of extensions without keeping references.
  if (Object.keys(value).length > 11) {
    try { return JSON.parse(JSON.stringify(value)) as RetrievalDoc; }
    catch { invalid("document"); }
  }
  return value as unknown as RetrievalDoc;
}

export function validateRetrievalQuery(value: unknown): RetrievalQuery {
  if (!isPlainObject(value)) invalid("query");
  if (
    typeof value["text"] !== "string" ||
    value["text"].length > 32_000
  ) {
    invalid("query.text");
  }
  if (
    value["mode"] !== "lexical" &&
    value["mode"] !== "vector" &&
    value["mode"] !== "hybrid"
  ) {
    invalid("query.mode");
  }
  if (!isPlainObject(value["scope"])) invalid("query.scope");
  const scope = value["scope"] as Record<string, unknown>;
  if (
    scope["kinds"] !== undefined &&
    (!Array.isArray(scope["kinds"]) ||
      scope["kinds"].length > 3 ||
      !scope["kinds"].every(
        (kind) =>
          typeof kind === "string" &&
          (RETRIEVAL_DOC_KINDS as readonly string[]).includes(kind),
      ))
  ) {
    invalid("query.scope.kinds");
  }
  if (
    scope["subjects"] !== undefined &&
    !validStrings(scope["subjects"], { max: 1_000 })
  ) {
    invalid("query.scope.subjects");
  }
  if (scope["documents"] !== undefined) {
    const documents = scope["documents"];
    if (!Array.isArray(documents) || documents.length > MAX_RETRIEVAL_DOCUMENT_SCOPE) invalid("query.scope.documents");
    if (Buffer.byteLength(JSON.stringify(documents)) > 4 * 1024 * 1024) invalid("query.scope.documents");
    for (const entry of documents) {
      if (!isPlainObject(entry) || typeof entry["doc_id"] !== "string" ||
          !/^[a-f0-9]{64}$/.test(String(entry["title_sha256"])) || !/^[a-f0-9]{64}$/.test(String(entry["text_sha256"])) ||
          !isPlainObject(entry["metadata"]) || entry["metadata"]["doc_id"] !== entry["doc_id"]) invalid("query.scope.documents");
      validateRetrievalDoc({ ...entry["metadata"], title: "", text: "" });
    }
  }
  if (scope["since"] !== undefined && !isRfc3339(scope["since"])) {
    invalid("query.scope.since");
  }
  if (scope["until"] !== undefined && !isRfc3339(scope["until"])) {
    invalid("query.scope.until");
  }
  if (!isSensitivity(value["ceiling"])) {
    invalid("query.ceiling");
  }
  if (
    typeof value["limit"] !== "number" ||
    !Number.isSafeInteger(value["limit"]) ||
    value["limit"] < 1 ||
    value["limit"] > MAX_RETRIEVAL_LIMIT
  ) {
    invalid("query.limit");
  }
  if (
    typeof value["deadline_ms"] !== "number" ||
    !Number.isSafeInteger(value["deadline_ms"]) ||
    value["deadline_ms"] < 1 ||
    value["deadline_ms"] > 300_000
  ) {
    invalid("query.deadline_ms");
  }
  return value as unknown as RetrievalQuery;
}

export function validateRetrievalMutationReport(
  value: unknown,
): RetrievalMutationReport {
  if (
    !isPlainObject(value) ||
    typeof value["processed"] !== "number" ||
    !Number.isSafeInteger(value["processed"]) ||
    value["processed"] < 0
  ) {
    invalid("mutation report");
  }
  return { processed: value["processed"] as number };
}

export function validateRetrievalResult(
  value: unknown,
  limit: number,
): RetrievalResult {
  if (
    !isPlainObject(value) ||
    !Array.isArray(value["hits"]) ||
    value["hits"].length > limit ||
    !Array.isArray(value["degraded"]) ||
    value["degraded"].length > 100 ||
    !value["degraded"].every(
      (item) => typeof item === "string" && item.length <= 256,
    ) ||
    !isPlainObject(value["timings_ms"]) ||
    (value["space"] !== null && typeof value["space"] !== "string")
  ) {
    invalid("result");
  }
  const timings = value["timings_ms"] as Record<string, unknown>;
  if (
    Object.keys(timings).length > 100 ||
    Object.values(timings).some(
      (timing) =>
        typeof timing !== "number" ||
        !Number.isFinite(timing) ||
        timing < 0,
    )
  ) {
    invalid("result.timings_ms");
  }

  const hits = value["hits"].map((hit, index) => {
    if (
      !isPlainObject(hit) ||
      typeof hit["doc_id"] !== "string" ||
      hit["doc_id"].length === 0 ||
      typeof hit["score"] !== "number" ||
      !Number.isFinite(hit["score"]) ||
      typeof hit["snippet"] !== "string" ||
      typeof hit["kind"] !== "string" ||
      !(RETRIEVAL_DOC_KINDS as readonly string[]).includes(hit["kind"]) ||
      !isSensitivity(hit["sensitivity"]) ||
      (hit["taint"] !== "clean" && hit["taint"] !== "quoted") ||
      (hit["authority"] !== "owner_correction" &&
        hit["authority"] !== "owner_authored" &&
        hit["authority"] !== "connector_evidence" &&
        hit["authority"] !== "model_inference")
    ) {
      invalid(`result.hits[${index}]`);
    }
    let laneScores: Record<string, number> | undefined;
    if (hit["lane_scores"] !== undefined) {
      if (!isPlainObject(hit["lane_scores"])) {
        invalid(`result.hits[${index}].lane_scores`);
      }
      const rawLane = hit["lane_scores"] as Record<string, unknown>;
      const entries = Object.entries(rawLane);
      if (
        entries.length > 32 ||
        entries.some(
          ([k, v]) =>
            k.length === 0 ||
            k.length > 64 ||
            typeof v !== "number" ||
            !Number.isFinite(v),
        )
      ) {
        invalid(`result.hits[${index}].lane_scores`);
      }
      laneScores = Object.fromEntries(entries) as Record<string, number>;
    }
    return {
      doc_id: hit["doc_id"],
      score: hit["score"],
      snippet: hit["snippet"],
      kind: hit["kind"],
      sensitivity: hit["sensitivity"],
      taint: hit["taint"],
      authority: hit["authority"],
      ...(laneScores === undefined ? {} : { lane_scores: laneScores }),
    } as RetrievalHit;
  });
  const optionalCounters: {
    candidates_seen?: number;
    dropped?: number;
    tokens_used?: number;
  } = {};
  for (const key of ["candidates_seen", "dropped", "tokens_used"] as const) {
    const raw = value[key];
    if (raw !== undefined) {
      if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
        invalid(`result.${key}`);
      }
      optionalCounters[key] = raw;
    }
  }
  return {
    hits,
    degraded: [...(value["degraded"] as string[])],
    timings_ms: timings as Record<string, number>,
    space: value["space"] as string | null,
    ...optionalCounters,
  };
}

export function validateAbsenceProof(
  value: unknown,
  requestedIds?: readonly string[],
): AbsenceProof {
  if (
    !isPlainObject(value) ||
    typeof value["checked"] !== "number" ||
    !Number.isSafeInteger(value["checked"]) ||
    value["checked"] < 0 ||
    // A scoped response is bounded by the finite request already held by the
    // caller. Unscoped responses retain the standalone contract ceiling.
    !validStrings(value["found"], { max: requestedIds?.length ?? 10_000 }) ||
    typeof value["store"] !== "string" ||
    value["store"].length === 0 ||
    typeof value["method"] !== "string" ||
    value["method"].length === 0 ||
    !isRfc3339(value["at"])
  ) {
    invalid("absence proof");
  }
  const found = value["found"] as string[];
  const requested = requestedIds === undefined ? undefined : new Set(requestedIds);
  if (
    requestedIds !== undefined &&
    (value["checked"] !== requestedIds.length ||
      found.some((id) => !requested!.has(id)))
  ) {
    invalid("absence proof scope");
  }
  return {
    checked: value["checked"] as number,
    found: [...found],
    store: value["store"] as string,
    method: value["method"] as string,
    at: value["at"] as string,
  };
}

export function validateProvenanceEventIds(eventIds: readonly string[]): void {
  if (!validStrings(eventIds, { max: 500 }) || eventIds.some(id => id.length > 1_024 || id.startsWith("event:"))) {
    invalid("provenance event IDs");
  }
}

export function validateProvenanceAbsenceProof(value: unknown, eventIds: readonly string[]): ProvenanceAbsenceProof {
  const proof = validateAbsenceProof(value, eventIds);
  if (!isPlainObject(value) || value["scope"] !== "event-provenance/v1") invalid("provenance proof scope");
  return { ...proof, scope: "event-provenance/v1" };
}

export function requireProvenanceErasure(port: RetrievalPort): asserts port is RetrievalPort & Required<Pick<RetrievalPort, "removeByProvenance" | "verifyProvenanceAbsent">> {
  requirePortCapability(port.descriptor, PROVENANCE_ERASURE_CAPABILITY);
  if (typeof port.removeByProvenance !== "function" || typeof port.verifyProvenanceAbsent !== "function") {
    throw new PortError("not_supported", "retrieval provenance erasure methods are unavailable", false);
  }
}

export function validateGraphResult(value: unknown): GraphResult {
  if (
    !isPlainObject(value) ||
    typeof value["entity"] !== "string" ||
    !Array.isArray(value["edges"]) ||
    value["edges"].length > 10_000 ||
    typeof value["truncated"] !== "boolean"
  ) {
    invalid("graph result");
  }
  const edges = value["edges"].map((edge, index) => {
    if (
      !isPlainObject(edge) ||
      typeof edge["from"] !== "string" ||
      typeof edge["to"] !== "string" ||
      typeof edge["type"] !== "string" ||
      typeof edge["weight"] !== "number" ||
      !Number.isFinite(edge["weight"]) ||
      !validStrings(edge["provenance"], { max: 10_000 })
    ) {
      invalid(`graph result.edges[${index}]`);
    }
    return {
      from: edge["from"],
      to: edge["to"],
      type: edge["type"],
      weight: edge["weight"],
      provenance: [...(edge["provenance"] as string[])],
    } as GraphEdge;
  });
  return {
    entity: value["entity"] as string,
    edges,
    truncated: value["truncated"] as boolean,
  };
}

export function requireRetrievalCapability(
  descriptor: PortDescriptor,
  capability: RetrievalCapability,
): void {
  if (
    !(RETRIEVAL_CAPABILITIES as readonly string[]).includes(capability)
  ) {
    throw new PortError(
      "not_supported",
      `unknown retrieval capability ${capability}`,
      false,
    );
  }
  requirePortCapability(descriptor, capability);
}
