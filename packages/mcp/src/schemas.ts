import { TOOLS, type Tool } from "../../core/src/agents/types";
import { AUTHORITY_TIERS } from "../../core/src/contracts/proposal";
import { ENVELOPE_SCHEMA, ENVELOPE_V2_SCHEMA } from "../../core/src/serving/types";
import { PACKET_V2_SCHEMA } from "../../core/src/serving/v2/context-packet";
import { PAGE_TAINTS } from "../../core/src/vault/schema";
import { z } from "zod";
import { REDACTED } from "./redaction";
import { MCP_WORLD_OPS } from "./world/ops";
import { SCOPED_INPUT_REF, WIRE_TOKEN, worldCoverage, worldGaps, worldRef, worldRelation } from "./world/ops/shared";
import { buildWorldSurface } from "./world/surface";

const SENSITIVITY = z.enum(["public", "personal", "private"]);
const boundedText = (min: number, max: number) => z.string().refine((v) => v.length >= min && v.length <= max);
const boundedInt = (min: number, max: number) => z.number().refine((v) => Number.isInteger(v) && v >= min && v <= max);
const boundedUnit = () => z.number().refine((v) => Number.isFinite(v) && v >= 0 && v <= 1);
const boundedRegex = (re: RegExp) => z.string().refine((v) => re.test(v));
const boundedStrings = (maxItems: number, maxLen: number) =>
  z.array(z.string()).refine((items) => items.length <= maxItems && items.every((i) => i.length >= 1 && i.length <= maxLen));

const ID = boundedText(1, 64);
const RFC3339 = boundedText(20, 40);
const SHA256_HEX = boundedRegex(/^[0-9a-f]{64}$/);
const AUTHORITY = z.enum(Object.keys(AUTHORITY_TIERS) as [string, ...string[]]);

const SUBJECT_LABEL = z.strictObject({
  subject: z.string(), display_name: z.string().nullable(), handles: z.array(z.string()).max(4),
  evidence: z.array(z.strictObject({ claim_id: z.string(), authority: AUTHORITY, sources: z.array(z.string()).min(1).max(64) })).min(1).max(32),
}).meta({ id: "SubjectLabel" });

const CANON_CHUNK = z.strictObject({
  page_id: z.string(), path: z.string(), title: z.string(), type: z.string(),
  sensitivity: SENSITIVITY, taint: z.enum(PAGE_TAINTS), authority: AUTHORITY.nullable(),
  subjects: z.array(z.string()), sources: z.array(z.string()), excerpt: z.string(),
  truncated: z.boolean(), subject_labels: z.array(SUBJECT_LABEL).max(50).optional(),
});

const QUOTED_CHUNK = z.strictObject({
  event_id: z.string(), connector_id: z.string(), kind: z.string(), occurred_at: z.string(),
  sensitivity: SENSITIVITY, subjects: z.array(z.string()), text: z.string(),
  truncated: z.literal(true).optional(), tainted: z.literal(true),
  subject_labels: z.array(SUBJECT_LABEL).max(50).optional(),
});

const DENIED = z.strictObject({ reason: z.string(), count: z.int() });
const SOURCE_POLICY = z.strictObject({ mode: z.literal("enforced"), epoch: z.int().min(1), legacy_unbound: z.literal("owner_only") });

export const ENVELOPE_SHAPE = z.strictObject({
  schema: z.literal(ENVELOPE_SCHEMA), tool: z.enum(TOOLS), principal: z.string(), at: z.string(),
  canon: z.array(CANON_CHUNK),
  quoted: z.array(z.union([QUOTED_CHUNK, CANON_CHUNK.extend({ taint: z.literal("quoted"), tainted: z.literal(true) })])),
  denied: z.array(DENIED), has_withheld: z.literal(true).optional(),
  source_policy: SOURCE_POLICY.optional(), redacted: REDACTED.optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});

const CARRIES_CANON: readonly Tool[] = ["search", "get_page", "query_entities", "context_packet"];
const CARRIES_QUOTED: readonly Tool[] = ["search", "timeline", "context_packet"];
const NO_CHUNKS = z.array(z.never()).max(0);

export function envelopeFor(tool: Tool) {
  return ENVELOPE_SHAPE.extend({
    tool: z.literal(tool),
    ...(CARRIES_CANON.includes(tool) ? {} : { canon: NO_CHUNKS }),
    ...(CARRIES_QUOTED.includes(tool) ? {} : { quoted: NO_CHUNKS }),
  });
}

const CANON_CHUNK_V2 = z.strictObject({
  page: worldRef("page"), title: z.string(), type: z.string(), sensitivity: SENSITIVITY,
  taint: z.enum(PAGE_TAINTS), authority: AUTHORITY.nullable(), subjects: z.array(worldRef("raw_subject")),
  sources: z.array(worldRef("event_version")), excerpt: z.string(), truncated: z.boolean(),
});
const QUOTED_CHUNK_V2 = z.strictObject({
  eventVersion: worldRef("event_version"), source: worldRef("source"), kind: z.string(), occurred: worldRelation.shape.valid,
  sensitivity: SENSITIVITY, subjects: z.array(worldRef("raw_subject")), text: z.string(), tainted: z.literal(true),
});
const PROPOSE_DATA_V2 = z.strictObject({ outcome: z.enum(["stored", "duplicate", "skipped", "contested"]), claim: worldRef("claim"), superseded: z.array(worldRef("claim")) });
const CORRECT_DATA_V2 = z.strictObject({
  receipt: worldRef("receipt").nullable(), eventVersion: worldRef("event_version").nullable(), claim: worldRef("claim").nullable(),
  superseded: z.array(worldRef("claim")),
  rewritten: z.array(z.strictObject({ page: worldRef("page"), diff: z.strictObject({ status: z.literal("unavailable") }) })),
  ambiguous: z.array(z.strictObject({ candidate: worldRef("claim_group"), claims: z.array(worldRef("claim")).min(2).max(16) })),
  message: z.enum(["correction_recorded", "ambiguous", "dry_run", "no_change"]),
  refreshedWorld: z.record(z.string(), z.unknown()).nullable(),
});
const GRAPH_DATA_V2 = z.strictObject({
  anchor: z.strictObject({ kind: z.enum(["page", "raw_subject", "event_version"]), token: WIRE_TOKEN }),
  edges: z.array(z.union([
    z.strictObject({ kind: z.literal("wikilink"), from: worldRef("page"), to: z.union([worldRef("page"), z.strictObject({ kind: z.literal("unresolved"), text: z.string(), quoted: z.literal(true) })]) }),
    z.strictObject({ kind: z.literal("subject"), from: worldRef("page"), to: worldRef("raw_subject") }),
    z.strictObject({ kind: z.literal("source"), from: worldRef("page"), to: worldRef("event_version") }),
  ])).max(100),
  truncated: z.boolean(),
});

export const ENVELOPE_V2_SHAPE = z.strictObject({
  schema: z.literal(ENVELOPE_V2_SCHEMA), tool: z.enum(TOOLS), principal: worldRef("principal"), at: z.string(),
  canon: z.array(CANON_CHUNK_V2), quoted: z.array(QUOTED_CHUNK_V2), data: z.record(z.string(), z.unknown()).nullable(),
});

const VIEW_TOKEN = worldRef("view");
const PACKET_CONTENT_V2 = z.strictObject({
  packetMd: z.string(), servedUnits: z.int().min(0), tokens: z.int().min(0), budgetTokens: z.int().min(50).max(2000),
  tokenizer: z.string(), purpose: z.enum(["session", "recall", "correction", "audit"]), coverage: worldCoverage,
});
const PACKET_DATA_V2 = z.strictObject({
  schema: z.literal(PACKET_V2_SCHEMA),
  result: z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("current"), view: VIEW_TOKEN, data: PACKET_CONTENT_V2, validUntil: z.string() }),
    z.strictObject({ status: z.literal("unchanged"), view: VIEW_TOKEN, validUntil: z.string() }),
    z.strictObject({ status: z.literal("incomplete"), data: PACKET_CONTENT_V2, reasons: z.array(worldGaps.or(z.literal("storage"))).max(5) }),
  ]),
});
const LISTED_PACKET_DATA_V2 = z.strictObject({
  schema: z.literal(PACKET_V2_SCHEMA),
  result: z.looseObject({ status: z.enum(["current", "unchanged", "incomplete"]) }),
});
const HEALTH_DATA_V2 = z.strictObject({
  vault_ready: z.boolean(),
  principal: z.strictObject({ kind: z.enum(["owner", "agent"]), ceiling: SENSITIVITY, tools: z.array(z.enum(TOOLS)) }),
  counts: z.strictObject({ servable_pages: z.int().min(0), events: z.int().min(0), live_claims: z.int().min(0), connections: z.int().min(0), counts_capped: z.literal(true).optional() }),
  backlog: z.strictObject({ extract_events: z.int().min(0), pending_retrieval_ops: z.int().min(0) }),
  last_extracted_at: z.string().nullable(),
  rails: z.array(z.strictObject({ rail: z.string(), status: z.enum(["healthy", "running", "stale", "degraded", "idle", "disabled", "unknown"]), enabled: z.boolean(), last_run_at: z.string().nullable(), last_success_at: z.string().nullable(), interval_s: z.int().nullable() })),
  vector_layer: z.strictObject({ enabled: z.boolean(), status: z.enum(["online", "offline", "disabled", "unknown"]), mode: z.enum(["vector", "fts5", "unknown"]) }),
  memt: z.strictObject({ enabled: z.boolean(), mode: z.enum(["native-gpu", "local-hybrid", "disabled", "unavailable"]), status: z.enum(["ready", "degraded", "disabled", "unavailable"]), experience_count: z.int().min(0).optional() }),
  degraded: z.array(z.string()),
});

const V2_DATA_BY_TOOL: Partial<Record<Tool, z.ZodType>> = {
  context_packet: PACKET_DATA_V2, get_page: z.null(), query_entities: z.null(), timeline: z.null(),
  search: z.strictObject({ gaps: z.array(z.enum(["retrieval_unavailable", "coverage", "budget"])) }),
  graph_neighbors: GRAPH_DATA_V2, system_health: HEALTH_DATA_V2, propose: PROPOSE_DATA_V2, correct: CORRECT_DATA_V2,
};

export function envelopeV2For(tool: Tool) {
  return ENVELOPE_V2_SHAPE.extend({
    tool: z.literal(tool),
    ...(CARRIES_CANON.includes(tool) ? {} : { canon: NO_CHUNKS }),
    ...(CARRIES_QUOTED.includes(tool) ? {} : { quoted: NO_CHUNKS }),
    ...(V2_DATA_BY_TOOL[tool] !== undefined ? { data: V2_DATA_BY_TOOL[tool] } : {}),
  });
}

const listedRef = <K extends string>(kind: K) => z.strictObject({ kind: z.literal(kind), token: z.string() });
const LISTED_CANON_CHUNK = CANON_CHUNK.extend({ subject_labels: z.array(z.record(z.string(), z.unknown())).max(50).optional() });
const LISTED_CANON_CHUNK_V2 = CANON_CHUNK_V2.extend({ page: listedRef("page"), subjects: z.array(listedRef("raw_subject")), sources: z.array(listedRef("event_version")) });

export function negotiatedEnvelopeFor(tool: Tool) {
  const v1 = envelopeFor(tool), v2 = envelopeV2For(tool);
  const alternatives = [
    { properties: { schema: { const: ENVELOPE_SCHEMA }, principal: { type: "string" }, data: { type: "object" } }, required: ["denied"] },
    {
      properties: {
        schema: { const: ENVELOPE_V2_SCHEMA }, principal: { type: "object" },
        denied: false, has_withheld: false, source_policy: false, redacted: false,
        ...(tool === "context_packet" ? { data: z.toJSONSchema(LISTED_PACKET_DATA_V2, { target: "draft-7" }) } : {}),
      },
      required: ["data"],
    },
  ];
  return v1.extend({
    schema: z.enum([ENVELOPE_SCHEMA, ENVELOPE_V2_SCHEMA]),
    principal: z.union([z.string(), z.record(z.string(), z.unknown())]),
    denied: (tool === "get_page" ? z.array(DENIED) : z.array(z.unknown())).optional(),
    ...(tool === "get_page" ? {} : { source_policy: z.record(z.string(), z.unknown()).optional(), redacted: z.record(z.string(), z.unknown()).optional() }),
    ...(tool === "get_page" ? { canon: z.array(z.union([LISTED_CANON_CHUNK, LISTED_CANON_CHUNK_V2])), quoted: NO_CHUNKS } : { canon: z.array(z.unknown()), quoted: z.array(z.unknown()) }),
    data: z.record(z.string(), z.unknown()).nullable().optional(),
  }).superRefine((value, ctx) => {
    if (!(value.schema === ENVELOPE_SCHEMA ? v1 : v2).safeParse(value).success) ctx.addIssue({ code: "custom", message: "invalid negotiated envelope" });
  }).meta({ anyOf: alternatives });
}

export function selectableInput<T extends z.ZodObject>(input: T) {
  return input.extend({ response_contract: z.unknown().optional().describe("kizuki.envelope/v1 or kizuki.envelope/v2; token sessions default to v2.") });
}

export const SEARCH_INPUT = z.strictObject({
  query: boundedText(1, 512), scope: z.enum(["canon", "ledger", "all"]).optional(), limit: boundedInt(1, 50).optional(),
  types: z.array(ID).max(16).optional(), subjects: z.array(z.union([ID, SCOPED_INPUT_REF])).max(16).optional(),
  since: RFC3339.optional(), until: RFC3339.optional(), full_text: z.boolean().optional(),
});

export const GET_PAGE_INPUT = z.strictObject({
  page: SCOPED_INPUT_REF.optional(), id: boundedText(1, 256).optional(), path: boundedText(4, 256).optional(),
});

export const ENTITIES_INPUT = z.strictObject({
  type: z.enum(["person", "org", "project", "place", "topic"]).optional(), name: boundedText(1, 128).optional(), limit: boundedInt(1, 50).optional(),
});

export const TIMELINE_INPUT = z.strictObject({
  source: SCOPED_INPUT_REF.optional(), eventVersion: SCOPED_INPUT_REF.optional(),
  day: boundedRegex(/^\d{4}-\d{2}-\d{2}$/).optional(), since: RFC3339.optional(), until: RFC3339.optional(),
  subject: z.union([ID, SCOPED_INPUT_REF]).optional(), connector_id: ID.optional(), kind: ID.optional(),
  limit: boundedInt(1, 200).optional(), event_id: ID.optional(), offset: boundedInt(0, 100_000).optional(),
  span: boundedInt(1, 2_000).optional(), integrity: SHA256_HEX.optional(),
});

export const GRAPH_INPUT = z.strictObject({
  id: ID.optional(), anchor: SCOPED_INPUT_REF.optional(), depth: boundedInt(1, 2).optional(),
  kinds: z.array(z.enum(["wikilink", "subject", "source"])).max(3).optional(),
});

export const HEALTH_INPUT = z.strictObject({});

export const PACKET_INPUT = z.strictObject({
  taskEventVersion: SCOPED_INPUT_REF.optional(), query: boundedText(1, 512).optional(),
  subjects: z.array(z.union([ID, SCOPED_INPUT_REF])).max(16).optional(), since: RFC3339.optional(), until: RFC3339.optional(),
  budget_tokens: boundedInt(50, 2000).optional(), include: z.array(z.enum(["canon", "graph", "timeline", "claims"])).max(4).optional(),
  purpose: z.enum(["session", "recall", "correction", "audit"]).optional(), capabilities: z.array(z.enum(["delta"])).max(1).optional(),
  hooks: z.array(z.enum(["session_start", "turn", "pre_compaction", "post_compaction", "session_end"])).max(5).optional(),
  retain_prefix: z.boolean().optional(), prior_hash: SHA256_HEX.optional(), epoch: boundedInt(0, Number.MAX_SAFE_INTEGER).optional(),
  task_event_id: ID.optional(), task_integrity: SHA256_HEX.optional(),
});

export const PACKET_INPUT_V2 = PACKET_INPUT.omit({ capabilities: true, retain_prefix: true, prior_hash: true, epoch: true }).extend({ priorView: VIEW_TOKEN.optional() });

const FRONTMATTER_VALUE = z.union([
  boundedText(0, 4096), z.number(), z.boolean(),
  z.array(boundedText(0, 4096)).refine((items) => items.length <= 32),
]);

function frontmatterChars(bag: Record<string, unknown>): number {
  let total = 0;
  for (const [key, value] of Object.entries(bag)) {
    total += key.length;
    if (typeof value === "string") total += value.length;
    else if (Array.isArray(value)) for (const entry of value) if (typeof entry === "string") total += entry.length;
  }
  return total;
}

const CORRECT_OBJECT_REF = worldRef("object");

export const CORRECT_INPUT = z.strictObject({
  statement: boundedText(1, 2000),
  target: z.union([
    SCOPED_INPUT_REF,
    z.strictObject({
      claim_id: ID.optional(), claim_key: SHA256_HEX.optional(),
      subject: z.union([ID, SCOPED_INPUT_REF]).optional(), world_claim: worldRef("claim").optional(),
    }).refine((t) => [t.claim_id, t.claim_key, t.subject, t.world_claim].filter((v) => v !== undefined).length <= 1, "target names exactly one selector"),
  ]).optional(),
  object: z.union([
    boundedText(1, 1024),
    z.strictObject({ kind: z.literal("literal"), value: boundedText(1, 400) }),
    z.strictObject({ kind: z.literal("vocabulary"), id: boundedText(1, 128) }),
    z.strictObject({ kind: z.literal("node"), ref: CORRECT_OBJECT_REF }),
  ]).optional(),
  mode: z.enum(["replace_object", "retract", "reclassify_mode", "merge_identity", "separate_identity"]).optional(),
  perspective_mode: z.enum(["suggested", "hypothetical", "questioned"]).optional(),
  refresh_world: z.strictObject({ operation: z.enum(["concept", "situation"]), concept: CORRECT_OBJECT_REF.optional(), situation: CORRECT_OBJECT_REF.optional() }).optional(),
  refreshWorld: z.record(z.string(), z.unknown()).optional(),
  dry_run: z.boolean().optional(),
});

export const PROPOSE_INPUT = z.strictObject({
  kind: z.enum(["entity", "claim", "edit", "merge", "deletion"]),
  target: z.union([boundedText(0, 256), SCOPED_INPUT_REF]).nullable().optional(),
  body: boundedText(1, 65536),
  frontmatter: z.record(boundedText(0, 64), FRONTMATTER_VALUE)
    .refine((bag) => Object.keys(bag).length <= 32, "must hold at most 32 keys")
    .refine((bag) => frontmatterChars(bag) <= 16384, "must hold at most 16384 characters in total")
    .optional(),
  subjects: z.array(z.union([ID, SCOPED_INPUT_REF])).refine((items) => items.length <= 16).optional(),
  subject: z.union([ID, SCOPED_INPUT_REF]).optional(),
  predicate: ID.optional(),
  object: z.union([boundedText(1, 1024), worldRelation.shape.object]).optional(),
  polarity: z.enum(["positive", "negative"]).optional(),
  provenance: z.array(z.union([ID, SCOPED_INPUT_REF])).refine((items) => items.length >= 1 && items.length <= 64),
  confidence: boundedUnit().optional(),
});

export const WORLD = buildWorldSurface(MCP_WORLD_OPS);
export const WORLD_VIEW_INPUT = WORLD.input;
export const WORLD_ENVELOPE_SHAPE = WORLD.envelope;
export const WORLD_ENVELOPE = WORLD.answer;
export const WORLD_ENVELOPE_LISTED = WORLD.listed;

const MEMT_SENSITIVITY = z.enum(["public", "work", "personal", "private"]);
const MEMT_COLLAB_AREA = z.enum(["communication", "work_standards", "collaboration_protocol", "knowledge", "decision_values", "developing_taste"]);
const MEMT_COLLAB_EXCEPTION = z.strictObject({ condition: boundedText(1, 512), note: boundedText(1, 1024) });
const GENERIC_SCHEMA_OUTPUT = z.looseObject({ schema: z.string() });

export const MEMT_STATUS_INPUT = z.strictObject({ probe: z.boolean().optional() });

export const MEMT_RECALL_INPUT = z.strictObject({
  query: boundedText(1, 512), domain: boundedText(1, 128).optional(), scope_key: boundedText(1, 128).optional(),
  partition_key: boundedText(1, 128).optional(), scope: z.enum(["canon", "ledger", "all"]).optional(),
  limit: boundedInt(1, 50).optional(), include_synthesis: z.boolean().optional(), person: boundedText(1, 128).optional(),
  task: boundedText(1, 512).optional(), task_kind: boundedText(1, 128).optional(), areas: z.array(MEMT_COLLAB_AREA).max(6).optional(),
  include_collaboration_slice: z.boolean().optional(), prior_slice_hash: boundedText(1, 128).optional(),
  budget_tokens: boundedInt(100, 4000).optional(), as_of: RFC3339.optional(),
});

export const MEMT_EXPERIENCE_INPUT = z.strictObject({
  action: z.enum(["record", "search", "verify", "record_facet", "handoff", "undo_handoff", "progress", "used", "standing", "questions", "answer", "link", "consolidate", "trace"]),
  id: boundedText(1, 128).optional(), ids: boundedStrings(100, 128).optional(), session: boundedText(1, 128).optional(),
  standing: z.boolean().optional(), answer: boundedText(10, 2000).optional(),
  verdict: z.enum(["still_true", "changed", "no_longer_true", "unsure", "skip"]).optional(),
  source: boundedText(1, 128).optional(), target: boundedText(1, 128).optional(), relation: z.enum(["supports", "contradicts"]).optional(),
  domain: boundedText(1, 128).optional(), scope_key: boundedText(1, 128).optional(), partition_key: boundedText(1, 128).optional(),
  sensitivity: MEMT_SENSITIVITY.optional(), condition: boundedText(1, 2048).optional(), recommendation: boundedText(1, 2048).optional(),
  guidance: boundedText(1, 2048).optional(), reason: boundedText(0, 1024).optional(), verification: boundedText(0, 1024).optional(),
  outcome: z.enum(["verified", "observed", "failed", "superseded"]).optional(), citations: boundedStrings(32, 256).optional(),
  confidence: boundedUnit().optional(), query: boundedText(0, 512).optional(), limit: boundedInt(1, 50).optional(),
  person: boundedText(1, 128).optional(), area: MEMT_COLLAB_AREA.optional(),
  kind: z.enum(["rule", "example_positive", "example_negative", "criterion", "agent_claim", "owner_edit", "owner_correction", "observed_outcome"]).optional(),
  scope: boundedStrings(16, 128).optional(), exceptions: z.array(MEMT_COLLAB_EXCEPTION).max(16).optional(),
  source_roots: boundedStrings(32, 256).optional(), authority_level: z.enum(["inferred_taste", "observed_preference", "owner_instruction"]).optional(),
  valid_from: RFC3339.optional(), valid_until: RFC3339.optional(), conflict_group: boundedText(1, 128).optional(),
  idempotency_key: boundedText(1, 256).optional(), served_slice_hash: boundedText(1, 128).optional(),
  task: boundedText(1, 512).optional(), work_summary: boundedText(1, 2048).optional(), artifact_ref: boundedText(1, 256).optional(),
  correction_text: boundedText(1, 2048).optional(), supersedes_record_id: boundedText(1, 128).optional(),
  observed_passed: z.boolean().optional(), agent_id: boundedText(1, 128).optional(),
  stage: z.enum(["connecting", "partial_backfill", "complete"]).optional(),
  historical_complete: z.boolean().optional(), resume_cursor: boundedText(0, 256).optional(),
});

export const MEMT_SNAPSHOT_INPUT = z.strictObject({
  action: z.enum(["inspect", "check", "export", "sync"]).optional(),
  partition_key: boundedText(1, 128).optional(), domain: boundedText(1, 128).optional(),
  sensitivity: SENSITIVITY.optional(), summary_texts: boundedStrings(16, 4096).optional(),
  source_ids: boundedStrings(64, 256).optional(), min_confidence: boundedUnit().optional(),
});

export const MEMT_GENERIC_OUTPUT = GENERIC_SCHEMA_OUTPUT;
export const ONTOLOGY_STATUS_INPUT = z.strictObject({});
export const ONTOLOGY_SEARCH_INPUT = z.strictObject({
  query: boundedText(1, 512), purpose: z.enum(["information", "relations", "metrics", "all"]).optional(),
  max_chars: boundedInt(64, 16000).optional(), limit: boundedInt(1, 50).optional(),
  full_hits: boundedInt(0, 10).optional(), max_join_hops: boundedInt(1, 12).optional(),
});
export const ONTOLOGY_CHECK_ANSWERABLE_INPUT = z.strictObject({
  question: boundedText(1, 1024), max_join_hops: boundedInt(1, 12).optional(), min_token_overlap: boundedUnit().optional(),
});
export const ONTOLOGY_CERTIFY_INPUT = z.strictObject({
  term_id: boundedText(1, 256).optional(), normalized_key: boundedText(1, 256).optional(),
  canonical_name: boundedText(1, 256).optional(), description: boundedText(0, 2048).optional(),
  synonyms: boundedStrings(32, 256).optional(), domain: boundedText(1, 128).optional(),
  kind: boundedText(1, 128).optional(), certification: z.enum(["certified", "draft"]).optional(),
});
export const ONTOLOGY_GENERIC_OUTPUT = GENERIC_SCHEMA_OUTPUT;
