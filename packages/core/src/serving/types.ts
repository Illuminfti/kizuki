import type { CanonChunkV2, QuotedChunkV2 } from "../contracts/scoped-tools";
import type { Database } from "bun:sqlite";
import type { AuditDenial, DenyReason, Principal, Sensitivity, Tool } from "../agents";
import type { AuthorityTier } from "../contracts/proposal";
import type { RetrievalPort } from "../contracts/retrieval";
import type { PageTaint } from "../vault/schema";
import type {
  AttachmentModality,
  AttachmentProvenance,
  ServedAttachment,
} from "../retrieval/attachments";
import type { RedactionCounts, Redactor } from "./redact";
import type { WireRef } from "../world/references";

export type { AttachmentModality, AttachmentProvenance, ServedAttachment };

/** Compare full, freshly decoded authority across a suspension. A repair or
 * an older writer can change the stored grant without updating its epoch. */
export function sameServingAuthority(before: Principal, now: Principal): boolean {
  if (before.kind !== now.kind) return false;
  if (before.kind === "owner" || now.kind === "owner") return true;
  return before.grant_epoch === now.grant_epoch &&
    before.agent.agent_id === now.agent.agent_id && before.agent.name === now.agent.name &&
    JSON.stringify(before.grant) === JSON.stringify(now.grant);
}

export const ENVELOPE_SCHEMA = "kizuki.envelope/v1" as const;
export const ENVELOPE_V2_SCHEMA = "kizuki.envelope/v2" as const;

export type ResponseContract = typeof ENVELOPE_SCHEMA | typeof ENVELOPE_V2_SCHEMA;
export type ResponseEnvelope<T, C extends ResponseContract, V = T | null, Q extends readonly unknown[] = readonly QuotedChunkV2[]> = C extends typeof ENVELOPE_V2_SCHEMA
  ? EnvelopeV2<V, Tool, readonly CanonChunkV2[], Q> : Envelope<T>;

export interface MemtHealthSnapshot {
  enabled: boolean;
  mode: "native-gpu" | "local-hybrid" | "disabled" | "unavailable";
  status: "ready" | "degraded" | "disabled" | "unavailable";
  experience_count?: number;
}

export interface ServeContext {
  /**
   * Authoritative ledger and agent schemas are already initialized. Missing
   * optional indexes are degradation, never repaired by reads. Rate and audit
   * key on agent_audit; query-only contexts have a separate bound audit capability.
   */
  db: Database;
  vaultPath: string;
  principal: Principal;
  /** Internal resolved filter; it never widens source or agent authority. */
  /** Internal response projection selected by Core; never an authority signal. */
  scopedResponse?: true;
  scopedMutationCurrent?: () => void;
  selection?: import("../query/selection").EvidenceSelection;
  /** Internal shared byte budget for one composed world read; never a wire argument. */
  worldReadBudget?: import("../world/pipeline/frame").ReadBudget;
  sourcePurpose?: import("../ledger/source-grants").SourcePurpose;
  /** One host-owned engine nominates IDs; core rechecks current evidence and grants. */
  retrieval?: RetrievalPort;
  /** A configured optional engine could not bind; reads use the deterministic floor. */
  retrievalUnavailable?: true | "configured-engine-unavailable";
  /** Set by the gate for each call; text is served through it (see `redact.ts`). */
  redactor?: Redactor;
  /** Daemon-owned credentials, never serialized or persisted. */
  servingSecrets?: readonly string[];
  /** Internal per-call memoized canon index map; never a caller-supplied argument. */
  requestCanon?: Map<string, import("./canon").CanonIndex>;
  /** Host-supplied MemT-1.0 operational status hook for scoped/owner health checks. */
  memtHealth?: (ctx: ServeContext) => MemtHealthSnapshot;
  /** A read-only, repeatable hook that depends on ledger evidence. Run it
   * inside each health read snapshot. Other host hooks run once beforehand. */
  memtHealthInSnapshot?: true;
  /**
   * Host-supplied engram briefing for session packets: read-only text of at
   * most `maxChars` under the caller's ceiling, empty when one exists but
   * cannot fit, or null when there is none.
   */
  memtBriefing?: (ctx: ServeContext, input: { readonly maxChars: number }) => string | null;
}

export interface CanonChunk {
  page_id: string;
  path: string;
  title: string;
  type: string;
  sensitivity: Sensitivity;
  /** `quoted` means the body or attached identity includes quoted capture. */
  taint: PageTaint;
  /** Effective authority of the page snapshot, resolved against its byte hash. */
  authority: AuthorityTier | null;
  subjects: string[];
  sources: string[];
  excerpt: string;
  truncated: boolean;
  subject_labels?: SubjectLabel[];
}

/** Current, separately admitted identity beliefs; never captured display metadata. */
export interface SubjectLabel {
  subject: string;
  display_name: string | null;
  handles: string[];
  evidence: { claim_id: string; authority: AuthorityTier; sources: string[] }[];
}

export type SubjectLabelDegradation = "subject-labels-ambiguous" | "subject-labels-overflow" | "subject-labels-unavailable";

export interface QuotedChunk {
  event_id: string;
  connector_id: string;
  kind: string;
  occurred_at: string;
  sensitivity: Sensitivity;
  subjects: string[];
  text: string;
  /** Present only when `text` is a bounded excerpt of a longer record. */
  truncated?: true;
  tainted: true;
  subject_labels?: SubjectLabel[];
  /** Present only when the capturing event carries attachments permitted by the caller's grant. */
  attachments?: ServedAttachment[];
  /** Present only when the capturing event belongs to an identifiable thread or conversation. */
  thread_id?: string;
}

/** A quoted page keeps its page identity and provenance; it never poses as an event. */
export type QuotedPageChunk = CanonChunk & { taint: "quoted"; tainted: true };

/** Counts per reason on owner envelopes. Agent envelopes omit counts. Ids of withheld items reach only the owner's audit row. */
export interface Denied {
  reason: DenyReason;
  count: number;
}

// `type`, not `interface`: the MCP layer hands the envelope to the SDK as
// `structuredContent: Record<string, unknown>`, which an interface cannot
// satisfy without a cast.
export type Envelope<T = undefined, Q = QuotedChunk> = {
  schema: typeof ENVELOPE_SCHEMA;
  tool: Tool;
  principal: string;
  at: string;
  canon: CanonChunk[];
  quoted: Q[];
  denied: Denied[];
  /** Owner envelopes only. True when at least one match was withheld. */
  has_withheld?: true;
  source_policy?: { mode: "enforced"; epoch: number; legacy_unbound: "owner_only" };
  /** Credential-shaped spans replaced in this response, per kind. Never the values. */
  redacted?: RedactionCounts;
  data?: T;
};

/**
 * The closed scoped envelope. It has no `denied`, no `has_withheld` and no
 * `source_policy`, so nothing global about the vault's policy can ride on it.
 * The type parameters let a tool that never carries chunks say so.
 */
export type EnvelopeV2<
  T = unknown,
  K extends Tool = Tool,
  C extends readonly unknown[] = readonly CanonChunkV2[],
  Q extends readonly unknown[] = readonly QuotedChunkV2[],
> = {
  readonly schema: typeof ENVELOPE_V2_SCHEMA;
  readonly tool: K;
  readonly principal: WireRef<"principal">;
  readonly at: string;
  readonly canon: C;
  readonly quoted: Q;
  readonly data: T;
};

/** How long a caller should wait before retrying a contended ledger. */
export const LEDGER_BUSY_RETRY_AFTER_SECONDS = 1;

/**
 * `message` is stable and generic: no captured text, no path, and no
 * caller-supplied id. The original failure rides on `cause` for the owner's
 * own tooling and is never forwarded to an agent.
 */
export class ServeError extends Error {
  override name = "ServeError";
  readonly code: DenyReason;
  readonly retry_after_seconds: number | null;
  /**
   * What the owner's audit row records beside the code. The caller is never
   * told: a refusal that must answer alike for an absent id and an unreadable
   * one keeps the real reason here.
   */
  readonly denials: AuditDenial[];

  constructor(
    code: DenyReason,
    message: string,
    opts: { retry_after_seconds?: number; cause?: unknown; denials?: AuditDenial[] } = {},
  ) {
    super(message, "cause" in opts ? { cause: opts.cause } : {});
    this.code = code;
    this.retry_after_seconds = opts.retry_after_seconds ?? null;
    this.denials = opts.denials ?? [];
  }
}

/** Same words for every cause, so a refusal reveals nothing about vault state. */
export function unsupportedContract(): ServeError {
  return new ServeError(
    "unsupported_contract",
    "requested contract unavailable",
  );
}
