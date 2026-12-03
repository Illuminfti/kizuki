import { AUTHORITY_TIERS, ENVELOPE_SCHEMA, PAGE_TAINTS, TOOLS } from "@kizuki/core";
import { ENVELOPE_V2_SCHEMA, PACKET_V2_SCHEMA } from "@kizuki/core/world";
import type { Tool } from "@kizuki/core";
import { z } from "zod";
import { REDACTED } from "./redaction";
import { MCP_WORLD_OPS } from "./world/ops";
import { SCOPED_INPUT_REF, WIRE_TOKEN, worldGaps, worldRef, worldCoverage, worldRelation } from "./world/ops/shared";
import { buildWorldSurface } from "./world/surface";

/**
 * The advertised bounds mirror the engine's own validators. They are a
 * convenience for the client, never the enforcement point: core re-checks
 * everything that reaches it.
 */
const SENSITIVITY = z.enum(["public", "personal", "private"]);
const boundedText = (min: number, max: number) =>
  z.string().refine((value) => value.length >= min && value.length <= max);
const boundedInt = (min: number, max: number) =>
  z.number().refine((value) => Number.isInteger(value) && value >= min && value <= max);
const boundedRegex = (re: RegExp) => z.string().refine((value) => re.test(value));
const ID = boundedText(1, 64);
const RFC3339 = boundedText(20, 40);
const AUTHORITY = z.enum(Object.keys(AUTHORITY_TIERS) as [string, ...string[]]);
// Named, so `tools/list` states it once per tool rather than once per chunk kind.
const SUBJECT_LABEL = z.strictObject({
  subject: z.string(),
  display_name: z.string().nullable(),
  handles: z.array(z.string()).max(4),
  evidence: z.array(z.strictObject({
    claim_id: z.string(),
    authority: AUTHORITY,
    sources: z.array(z.string()).min(1).max(64),
  })).min(1).max(32),
}).meta({ id: "SubjectLabel" });

/**
 * Every field the engine puts on a chunk is described here. The objects are
 * closed, so a field the engine sends and this shape omits makes a client
 * that listed the tools first reject the whole answer.
 */
const CANON_CHUNK = z.strictObject({
  page_id: z.string(),
  path: z.string(),
  title: z.string(),
  type: z.string(),
  sensitivity: SENSITIVITY,
  taint: z.enum(PAGE_TAINTS),
  authority: AUTHORITY.nullable(),
  subjects: z.array(z.string()),
  sources: z.array(z.string()),
  excerpt: z.string(),
  truncated: z.boolean(),
  subject_labels: z.array(SUBJECT_LABEL).max(50).optional(),
});

const QUOTED_CHUNK = z.strictObject({
  event_id: z.string(),
  connector_id: z.string(),
  kind: z.string(),
  occurred_at: z.string(),
  sensitivity: SENSITIVITY,
  subjects: z.array(z.string()),
  text: z.string(),
  truncated: z.literal(true).optional(),
  tainted: z.literal(true),
  subject_labels: z.array(SUBJECT_LABEL).max(50).optional(),
});

const DENIED = z.strictObject({ reason: z.string(), count: z.int() });

/** Exact object core emits once the source-policy epoch is positive; omitted at epoch 0. */
const SOURCE_POLICY = z.strictObject({
  mode: z.literal("enforced"),
  epoch: z.int().min(1),
  legacy_unbound: z.literal("owner_only"),
});

export const ENVELOPE_SHAPE = z.strictObject({
  schema: z.literal(ENVELOPE_SCHEMA),
  tool: z.enum(TOOLS),
  principal: z.string(),
  at: z.string(),
  canon: z.array(CANON_CHUNK),
  quoted: z.array(z.union([QUOTED_CHUNK, CANON_CHUNK.extend({ taint: z.literal("quoted"), tainted: z.literal(true) })])),
  denied: z.array(DENIED),
  /** Owner envelopes only; omitted when nothing was withheld. */
  has_withheld: z.literal(true).optional(),
  source_policy: SOURCE_POLICY.optional(),
  redacted: REDACTED.optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});

/** The tools whose `canon` and `quoted` lists can hold chunks. Every other tool always answers []. */
const CARRIES_CANON: readonly Tool[] = ["search", "get_page", "query_entities", "context_packet"];
const CARRIES_QUOTED: readonly Tool[] = ["search", "timeline", "context_packet"];
const NO_CHUNKS = z.array(z.never()).max(0);

/**
 * What one tool advertises. Stating the tool and the lists it can fill, rather
 * than the union over all ten, is most of what keeps `tools/list` small.
 */
export function envelopeFor(tool: Tool) {
  return ENVELOPE_SHAPE.extend({
    tool: z.literal(tool),
    ...(CARRIES_CANON.includes(tool) ? {} : { canon: NO_CHUNKS }),
    ...(CARRIES_QUOTED.includes(tool) ? {} : { quoted: NO_CHUNKS }),
  });
}

/**
 * The scoped envelope a token principal is served: exactly these seven fields.
 * It has no `denied`, no `source_policy` and no epoch, so a field the engine
 * adds to v1 cannot reach a scoped client by way of this shape.
 */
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
const CORRECT_DATA_V2 = z.strictObject({ receipt: worldRef("receipt").nullable(), eventVersion: worldRef("event_version").nullable(), claim: worldRef("claim").nullable(), superseded: z.array(worldRef("claim")),
  rewritten: z.array(z.strictObject({ page: worldRef("page"), diff: z.strictObject({ status: z.literal("unavailable") }) })),
  ambiguous: z.array(z.strictObject({ candidate: worldRef("claim_group"), claims: z.array(worldRef("claim")).min(2).max(16) })),
  message: z.enum(["correction_recorded", "ambiguous", "dry_run", "no_change"]), refreshedWorld: z.record(z.string(), z.unknown()).nullable(),
});
const scopedRefs = <K extends string>(kinds: [K, ...K[]]) => z.strictObject({ kind: z.enum(kinds), token: WIRE_TOKEN });
const GRAPH_ANCHOR_V2 = scopedRefs(["page", "raw_subject", "event_version"]);
const GRAPH_DATA_V2 = z.strictObject({ anchor: GRAPH_ANCHOR_V2, edges: z.array(z.union([
  z.strictObject({ kind: z.literal("wikilink"), from: worldRef("page"), to: z.union([worldRef("page"), z.strictObject({ kind: z.literal("unresolved"), text: z.string(), quoted: z.literal(true) })]) }),
  z.strictObject({ kind: z.literal("subject"), from: worldRef("page"), to: worldRef("raw_subject") }),
  z.strictObject({ kind: z.literal("source"), from: worldRef("page"), to: worldRef("event_version") }),
])).max(100), truncated: z.boolean() });
export const ENVELOPE_V2_SHAPE = z.strictObject({
  schema: z.literal(ENVELOPE_V2_SCHEMA),
  tool: z.enum(TOOLS),
  principal: worldRef("principal"),
  at: z.string(),
  canon: z.array(CANON_CHUNK_V2),
  quoted: z.array(QUOTED_CHUNK_V2),
  data: z.record(z.string(), z.unknown()).nullable(),
});

const VIEW_TOKEN = z.strictObject({ kind: z.literal("view"), token: WIRE_TOKEN });

const PACKET_CONTENT_V2 = z.strictObject({
  packetMd: z.string(),
  servedUnits: z.int().min(0),
  tokens: z.int().min(0),
  budgetTokens: z.int().min(50).max(2000),
  tokenizer: z.string(),
  purpose: z.enum(["session", "recall", "correction", "audit"]),
  coverage: worldCoverage,
});

const PACKET_DATA_V2 = z.strictObject({
  schema: z.literal(PACKET_V2_SCHEMA),
  result: z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("current"), view: VIEW_TOKEN, data: PACKET_CONTENT_V2, validUntil: z.string() }),
    z.strictObject({ status: z.literal("unchanged"), view: VIEW_TOKEN, validUntil: z.string() }),
    z.strictObject({ status: z.literal("incomplete"), data: PACKET_CONTENT_V2, reasons: z.array(worldGaps.or(z.literal("storage"))).max(5) }),
  ]),
});

// Like world cards, the listing names the result grammar; the server validates
// every nested field against the complete contract above.
const LISTED_PACKET_DATA_V2 = z.strictObject({
  schema: z.literal(PACKET_V2_SCHEMA),
  result: z.looseObject({ status: z.enum(["current", "unchanged", "incomplete"]) }),
});

const HEALTH_DATA_V2 = z.strictObject({
  vault_ready: z.boolean(),
  principal: z.strictObject({
    kind: z.enum(["owner", "agent"]),
    ceiling: SENSITIVITY,
    tools: z.array(z.enum(TOOLS)),
  }),
  counts: z.strictObject({
    servable_pages: z.int().min(0),
    events: z.int().min(0),
    live_claims: z.int().min(0),
    connections: z.int().min(0),
    counts_capped: z.literal(true).optional(),
  }),
  backlog: z.strictObject({
    extract_events: z.int().min(0),
    pending_retrieval_ops: z.int().min(0),
  }),
  last_extracted_at: z.string().nullable(),
  rails: z.array(z.strictObject({
    rail: z.string(),
    status: z.enum(["healthy", "running", "stale", "degraded", "idle", "disabled", "unknown"]),
    enabled: z.boolean(),
    last_run_at: z.string().nullable(),
    last_success_at: z.string().nullable(),
    interval_s: z.int().nullable(),
  })),
  vector_layer: z.strictObject({
    enabled: z.boolean(),
    status: z.enum(["online", "offline", "disabled", "unknown"]),
    mode: z.enum(["vector", "fts5", "unknown"]),
  }),
  memt: z.strictObject({
    enabled: z.boolean(),
    mode: z.enum(["native-gpu", "local-hybrid", "disabled", "unavailable"]),
    status: z.enum(["ready", "degraded", "disabled", "unavailable"]),
    experience_count: z.int().min(0).optional(),
  }),
  degraded: z.array(z.string()),
});

const HISTORY_TREE_CHILD_V2 = z.strictObject({
  handle: z.string(),
  kind: z.enum(["internal", "leaf"]),
  from: z.string(),
  to: z.string(),
  count: z.int().min(1),
  summary: z.string(),
  eventVersion: worldRef("event_version").optional(),
});

const HISTORY_TREE_LEAF_V2 = z.strictObject({
  eventVersion: worldRef("event_version"),
  source: worldRef("source"),
  integrity: z.string(),
  occurred_at: z.string(),
  kind: z.string(),
  sensitivity: SENSITIVITY,
  subjects: z.array(worldRef("raw_subject")),
  preview: z.string(),
});

const HISTORY_TREE_NODE_V2 = z.strictObject({
  handle: z.string(),
  kind: z.enum(["empty", "leaf", "internal"]),
  depth: z.int().min(0),
  from: z.string().nullable(),
  to: z.string().nullable(),
  count: z.int().min(0),
  summary: z.string(),
  left: HISTORY_TREE_CHILD_V2.nullable(),
  right: HISTORY_TREE_CHILD_V2.nullable(),
  leaf: HISTORY_TREE_LEAF_V2.nullable(),
});

const HISTORY_TREE_DATA_V2 = z.strictObject({
  schema: z.literal("kizuki.history-tree/v1"),
  view: z.literal("tree"),
  budget_bytes: z.int().min(128).max(8192),
  used_bytes: z.int().min(0).max(8192),
  text: z.string(),
  root: z.string(),
  node: HISTORY_TREE_NODE_V2,
  coverage: z.strictObject({
    scanned: z.int().min(0),
    complete: z.boolean(),
    truncated: z.boolean(),
  }),
});

/** The scoped counterpart of `envelopeFor`: the same chunk narrowing, the closed envelope around it. */
export function envelopeV2For(tool: Tool) {
  return ENVELOPE_V2_SHAPE.extend({
    tool: z.literal(tool),
    ...(CARRIES_CANON.includes(tool) ? {} : { canon: NO_CHUNKS }),
    ...(CARRIES_QUOTED.includes(tool) ? {} : { quoted: NO_CHUNKS }),
    ...(tool === "context_packet" ? { data: PACKET_DATA_V2 } : {}),
    ...(["get_page", "query_entities"].includes(tool) ? { data: z.null() } : {}),
    ...(tool === "timeline" ? { data: HISTORY_TREE_DATA_V2.nullable() } : {}),
    ...(tool === "search" ? { data: z.strictObject({ gaps: z.array(z.enum(["retrieval_unavailable", "coverage", "budget"])) }) } : {}),
    ...(tool === "graph_neighbors" ? { data: GRAPH_DATA_V2 } : {}),
    ...(tool === "system_health" ? { data: HEALTH_DATA_V2 } : {}),
    ...(tool === "propose" ? { data: PROPOSE_DATA_V2 } : {}),
    ...(tool === "correct" ? { data: CORRECT_DATA_V2 } : {}),
  });
}

const LISTED_CANON_CHUNK = CANON_CHUNK.extend({
  subject_labels: z.array(z.record(z.string(), z.unknown())).max(50).optional(),
});
const listedRef = <K extends string>(kind: K) => z.strictObject({ kind: z.literal(kind), token: z.string() });
const LISTED_CANON_CHUNK_V2 = CANON_CHUNK_V2.extend({
  page: listedRef("page"),
  subjects: z.array(listedRef("raw_subject")),
  sources: z.array(listedRef("event_version")),
});

/** Both implemented contracts, discriminated by schema, for explicit negotiation. */
export function negotiatedEnvelopeFor(tool: Tool) {
  const v1 = envelopeFor(tool);
  const v2 = envelopeV2For(tool);
  // Keep common chunk constraints at the object root. Repeating both full
  // schemas in anyOf would exceed the existing tools/list size budget.
  const alternatives = [
    {
      properties: { schema: { const: ENVELOPE_SCHEMA }, principal: { type: "string" }, data: { type: "object" } },
      required: ["denied"],
    },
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
    ...(tool === "get_page"
      ? {}
      : {
          source_policy: z.record(z.string(), z.unknown()).optional(),
          redacted: z.record(z.string(), z.unknown()).optional(),
        }),
    // As with card bodies, repeated v1 diagnostics are summarized in discovery;
    // superRefine below checks every returned field against the full grammar.
    // The page reader remains the one full chunk grammar advertisement. The
    // other negotiated tools validate their complete outputs in Core, while
    // this listing stays below the protocol discovery bound.
    ...(tool === "get_page" ? { canon: z.array(z.union([LISTED_CANON_CHUNK, LISTED_CANON_CHUNK_V2])), quoted: NO_CHUNKS } : { canon: z.array(z.unknown()), quoted: z.array(z.unknown()) }),
    data: z.record(z.string(), z.unknown()).nullable().optional(),
  }).superRefine((value, ctx) => {
    const schema = value.schema === ENVELOPE_SCHEMA ? v1 : v2;
    if (!schema.safeParse(value).success) ctx.addIssue({ code: "custom", message: "invalid negotiated envelope" });
  }).meta({ anyOf: alternatives });
}

/** Core judges the separate selector before the SDK parses the tool fields. */
export function selectableInput<T extends z.ZodObject>(input: T) {
  return input.extend({ response_contract: z.unknown().optional().describe(
    "kizuki.envelope/v1 or kizuki.envelope/v2; token sessions default to v2.",
  ) });
}

export const SEARCH_INPUT = z.strictObject({
  query: boundedText(1, 512),
  scope: z.enum(["canon", "ledger", "all"]).optional(),
  limit: boundedInt(1, 50).optional(),
  types: z.array(ID).max(16).optional(),
  subjects: z.array(z.union([ID, SCOPED_INPUT_REF])).max(16).optional(),
  since: RFC3339.optional(),
  until: RFC3339.optional(),
  full_text: z.boolean().optional(),
});

export const GET_PAGE_INPUT = z.strictObject({
  page: SCOPED_INPUT_REF.optional(),
  id: boundedText(1, 256).optional(),
  path: boundedText(4, 256).optional(),
});

export const ENTITIES_INPUT = z.strictObject({
  type: z.enum(["person", "org", "project", "place", "topic"]).optional(),
  name: boundedText(1, 128).optional(),
  limit: boundedInt(1, 50).optional(),
});

export const TIMELINE_INPUT = z.strictObject({
  source: SCOPED_INPUT_REF.optional(), eventVersion: SCOPED_INPUT_REF.optional(),
  day: boundedRegex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  since: RFC3339.optional(),
  until: RFC3339.optional(),
  subject: z.union([ID, SCOPED_INPUT_REF]).optional(),
  connector_id: ID.optional(),
  kind: ID.optional(),
  limit: boundedInt(1, 200).optional(),
  view: z.enum(["flat", "tree"]).optional(),
  node: boundedText(1, 128).optional(),
  budget_bytes: boundedInt(128, 8192).optional(),
  budgetBytes: boundedInt(128, 8192).optional(),
  event_id: ID.optional(),
  offset: boundedInt(0, 100_000).optional(),
  span: boundedInt(1, 2_000).optional(),
  integrity: boundedRegex(/^[0-9a-f]{64}$/).optional(),
});

export const GRAPH_INPUT = z.strictObject({
  id: ID.optional(), anchor: SCOPED_INPUT_REF.optional(),
  depth: boundedInt(1, 2).optional(),
  kinds: z
    .array(z.enum(["wikilink", "subject", "source"]))
    .max(3)
    .optional(),
});

export const HEALTH_INPUT = z.strictObject({});

export const PACKET_INPUT = z.strictObject({
  taskEventVersion: SCOPED_INPUT_REF.optional(),
  query: boundedText(1, 512).optional(),
  subjects: z.array(z.union([ID, SCOPED_INPUT_REF])).max(16).optional(),
  since: RFC3339.optional(),
  until: RFC3339.optional(),
  budget_tokens: boundedInt(50, 2000).optional(),
  include: z
    .array(z.enum(["canon", "graph", "timeline", "claims"]))
    .max(4)
    .optional(),
  purpose: z.enum(["session", "recall", "correction", "audit"]).optional(),
  capabilities: z.array(z.enum(["delta"])).max(1).optional(),
  hooks: z
    .array(z.enum(["session_start", "turn", "pre_compaction", "post_compaction", "session_end"]))
    .max(5)
    .optional(),
  retain_prefix: z.boolean().optional(),
  prior_hash: boundedRegex(/^[0-9a-f]{64}$/).optional(),
  epoch: boundedInt(0, Number.MAX_SAFE_INTEGER).optional(),
  task_event_id: ID.optional(),
  task_integrity: boundedRegex(/^[0-9a-f]{64}$/).optional(),
});

/**
 * The v2 brief takes no epoch, no digest and no delta handshake: its baseline
 * is the view of the brief the caller holds.
 */
export const PACKET_INPUT_V2 = PACKET_INPUT.omit({
  capabilities: true,
  retain_prefix: true,
  prior_hash: true,
  epoch: true,
}).extend({ priorView: VIEW_TOKEN.optional() });

const MAX_FRONTMATTER_STRING = 4096;
const MAX_FRONTMATTER_ITEMS = 32;
const MAX_FRONTMATTER_KEYS = 32;
/** Mirrors the engine's ceiling on the whole bag, not only on each value. */
const MAX_FRONTMATTER_CHARS = 16384;

const FRONTMATTER_VALUE = z.union([
  boundedText(0, MAX_FRONTMATTER_STRING),
  z.number(),
  z.boolean(),
  z.array(boundedText(0, MAX_FRONTMATTER_STRING)).refine((items) => items.length <= MAX_FRONTMATTER_ITEMS),
]);

function frontmatterChars(bag: Record<string, unknown>): number {
  let total = 0;
  for (const [key, value] of Object.entries(bag)) {
    total += key.length;
    if (typeof value === "string") total += value.length;
    else if (Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry === "string") total += entry.length;
      }
    }
  }
  return total;
}

const CORRECT_TOKEN = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
const CORRECT_OBJECT_REF = z.strictObject({ kind: z.literal("object"), token: CORRECT_TOKEN });

/**
 * A bare string is the legacy replacement object. The typed forms are for a
 * world claim: a literal, a registered vocabulary value, or a node named by an
 * object token from `world_view`. Which mode takes which argument is the
 * engine's judgement, made on every call, so a mismatch is refused and audited.
 */
export const CORRECT_INPUT = z.strictObject({
  statement: boundedText(1, 2000),
  target: z.union([SCOPED_INPUT_REF, z
    .strictObject({
      claim_id: ID.optional(),
      claim_key: boundedRegex(/^[0-9a-f]{64}$/).optional(),
      subject: z.union([ID, SCOPED_INPUT_REF]).optional(),
      world_claim: z.strictObject({ kind: z.literal("claim"), token: CORRECT_TOKEN }).optional(),
    }).refine((target) => [target.claim_id, target.claim_key, target.subject, target.world_claim].filter((value) => value !== undefined).length <= 1, "target names exactly one selector")]).optional(),
  object: z
    .union([
      boundedText(1, 1024),
      z.strictObject({ kind: z.literal("literal"), value: boundedText(1, 400) }),
      z.strictObject({ kind: z.literal("vocabulary"), id: boundedText(1, 128) }),
      z.strictObject({ kind: z.literal("node"), ref: CORRECT_OBJECT_REF }),
    ])
    .optional(),
  mode: z.enum(["replace_object", "retract", "reclassify_mode", "merge_identity", "separate_identity"]).optional(),
  perspective_mode: z.enum(["suggested", "hypothetical", "questioned"]).optional(),
  refresh_world: z
    .strictObject({
      operation: z.enum(["concept", "situation"]),
      concept: CORRECT_OBJECT_REF.optional(),
      situation: CORRECT_OBJECT_REF.optional(),
    })
    .optional(),
  refreshWorld: z.record(z.string(), z.unknown()).optional(),
  dry_run: z.boolean().optional(),
});

export const PROPOSE_INPUT = z.strictObject({
  kind: z.enum(["entity", "claim", "edit", "merge", "deletion"]),
  target: z.union([boundedText(0, 256), SCOPED_INPUT_REF]).nullable().optional(),
  body: boundedText(1, 65536),
  frontmatter: z
    .record(boundedText(0, 64), FRONTMATTER_VALUE)
    .refine(
      (bag) => Object.keys(bag).length <= MAX_FRONTMATTER_KEYS,
      `must hold at most ${MAX_FRONTMATTER_KEYS} keys`,
    )
    .refine(
      (bag) => frontmatterChars(bag) <= MAX_FRONTMATTER_CHARS,
      `must hold at most ${MAX_FRONTMATTER_CHARS} characters in total`,
    )
    .optional(),
  subjects: z.array(z.union([ID, SCOPED_INPUT_REF])).refine((items) => items.length <= 16).optional(),
  subject: z.union([ID, SCOPED_INPUT_REF]).optional(),
  predicate: ID.optional(),
  object: z.union([boundedText(1, 1024), worldRelation.shape.object]).optional(),
  polarity: z.enum(["positive", "negative"]).optional(),
  provenance: z.array(z.union([ID, SCOPED_INPUT_REF])).refine((items) => items.length >= 1 && items.length <= 64),
  confidence: z.number().refine((v) => Number.isFinite(v) && v >= 0 && v <= 1).optional(),
});

/** Generated from the registered operations' fragments; see `world/surface.ts`. */
export const WORLD = buildWorldSurface(MCP_WORLD_OPS);
export const WORLD_VIEW_INPUT = WORLD.input;
export const WORLD_ENVELOPE_SHAPE = WORLD.envelope;

/**
 * The whole envelope grammar. Written out, its cards run to about 140 KB of
 * JSON Schema, which every client would download on every `tools/list`; so the
 * server holds each world_view answer to this before it leaves, and
 * advertises the smaller shape below.
 */
export const WORLD_ENVELOPE = WORLD.answer;

/** The card grammar is named by `schema` and left to `kizuki.concept-card/v1` and its siblings. */
export const WORLD_ENVELOPE_LISTED = WORLD.listed;

const memtText = (min: number, max: number) =>
  z.string().refine((value) => value.length >= min && value.length <= max);
const memtInt = (min: number, max: number) =>
  z.number().refine((value) => Number.isInteger(value) && value >= min && value <= max);
const memtUnit = () =>
  z.number().refine((value) => Number.isFinite(value) && value >= 0 && value <= 1);
const memtStrings = (maxItems: number, maxLen: number) =>
  z.array(z.string()).refine(
    (items) => items.length <= maxItems && items.every((item) => item.length >= 1 && item.length <= maxLen),
  );
const MEMT_SENSITIVITY = z.enum(["public", "work", "personal", "private"]);
const MEMT_COLLAB_AREA = z.enum([
  "communication",
  "work_standards",
  "collaboration_protocol",
  "knowledge",
  "decision_values",
  "developing_taste",
]);
const MEMT_COLLAB_EXCEPTION = z.strictObject({
  condition: memtText(1, 512),
  note: memtText(1, 1024),
});

export const MEMT_STATUS_INPUT = z.strictObject({
  probe: z.boolean().optional(),
});

export const MEMT_RECALL_INPUT = z.strictObject({
  query: memtText(1, 512),
  domain: memtText(1, 128).optional(),
  scope_key: memtText(1, 128).optional(),
  partition_key: memtText(1, 128).optional(),
  scope: z.enum(["canon", "ledger", "all"]).optional(),
  limit: memtInt(1, 50).optional(),
  include_synthesis: z.boolean().optional(),
  person: memtText(1, 128).optional(),
  task: memtText(1, 512).optional(),
  task_kind: memtText(1, 128).optional(),
  areas: z.array(MEMT_COLLAB_AREA).max(6).optional(),
  include_collaboration_slice: z.boolean().optional(),
  prior_slice_hash: memtText(1, 128).optional(),
  budget_tokens: memtInt(100, 4000).optional(),
  as_of: memtText(20, 40).optional(),
});

export const MEMT_EXPERIENCE_INPUT = z.strictObject({
  action: z.enum([
    "record",
    "search",
    "verify",
    "record_facet",
    "handoff",
    "undo_handoff",
    "progress",
    "used",
    "standing",
    "questions",
    "answer",
    "link",
    "consolidate",
    "trace",
  ]),
  id: memtText(1, 128).optional(),
  ids: memtStrings(100, 128).optional(),
  session: memtText(1, 128).optional(),
  standing: z.boolean().optional(),
  answer: memtText(10, 2000).optional(),
  verdict: z.enum(["still_true", "changed", "no_longer_true", "unsure", "skip"]).optional(),
  source: memtText(1, 128).optional(),
  target: memtText(1, 128).optional(),
  relation: z.enum(["supports", "contradicts"]).optional(),
  domain: memtText(1, 128).optional(),
  scope_key: memtText(1, 128).optional(),
  partition_key: memtText(1, 128).optional(),
  sensitivity: MEMT_SENSITIVITY.optional(),
  condition: memtText(1, 2048).optional(),
  recommendation: memtText(1, 2048).optional(),
  guidance: memtText(1, 2048).optional(),
  reason: memtText(0, 1024).optional(),
  verification: memtText(0, 1024).optional(),
  outcome: z.enum(["verified", "observed", "failed", "superseded"]).optional(),
  citations: memtStrings(32, 256).optional(),
  confidence: memtUnit().optional(),
  query: memtText(0, 512).optional(),
  limit: memtInt(1, 50).optional(),
  person: memtText(1, 128).optional(),
  area: MEMT_COLLAB_AREA.optional(),
  kind: z
    .enum([
      "rule",
      "example_positive",
      "example_negative",
      "criterion",
      "agent_claim",
      "owner_edit",
      "owner_correction",
      "observed_outcome",
    ])
    .optional(),
  scope: memtStrings(16, 128).optional(),
  exceptions: z.array(MEMT_COLLAB_EXCEPTION).max(16).optional(),
  source_roots: memtStrings(32, 256).optional(),
  authority_level: z
    .enum(["inferred_taste", "observed_preference", "owner_instruction"])
    .optional(),
  valid_from: memtText(20, 40).optional(),
  valid_until: memtText(20, 40).optional(),
  conflict_group: memtText(1, 128).optional(),
  idempotency_key: memtText(1, 256).optional(),
  served_slice_hash: memtText(1, 128).optional(),
  task: memtText(1, 512).optional(),
  work_summary: memtText(1, 2048).optional(),
  artifact_ref: memtText(1, 256).optional(),
  correction_text: memtText(1, 2048).optional(),
  supersedes_record_id: memtText(1, 128).optional(),
  observed_passed: z.boolean().optional(),
  agent_id: memtText(1, 128).optional(),
  stage: z.enum(["connecting", "partial_backfill", "complete"]).optional(),
  historical_complete: z.boolean().optional(),
  resume_cursor: memtText(0, 256).optional(),
});

export const MEMT_SNAPSHOT_INPUT = z.strictObject({
  action: z.enum(["inspect", "check", "export", "sync"]).optional(),
  partition_key: memtText(1, 128).optional(),
  domain: memtText(1, 128).optional(),
  sensitivity: SENSITIVITY.optional(),
  summary_texts: memtStrings(16, 4096).optional(),
  source_ids: memtStrings(64, 256).optional(),
  min_confidence: memtUnit().optional(),
});

export const MEMT_GENERIC_OUTPUT = z.looseObject({
  schema: z.string(),
});

export const ONTOLOGY_STATUS_INPUT = z.strictObject({});

export const ONTOLOGY_SEARCH_INPUT = z.strictObject({
  query: memtText(1, 512),
  purpose: z.enum(["information", "relations", "metrics", "all"]).optional(),
  max_chars: memtInt(64, 16000).optional(),
  limit: memtInt(1, 50).optional(),
  full_hits: memtInt(0, 10).optional(),
  max_join_hops: memtInt(1, 12).optional(),
});

export const ONTOLOGY_CHECK_ANSWERABLE_INPUT = z.strictObject({
  question: memtText(1, 1024),
  max_join_hops: memtInt(1, 12).optional(),
  min_token_overlap: memtUnit().optional(),
});

export const ONTOLOGY_CERTIFY_INPUT = z.strictObject({
  term_id: memtText(1, 256).optional(),
  normalized_key: memtText(1, 256).optional(),
  canonical_name: memtText(1, 256).optional(),
  description: memtText(0, 2048).optional(),
  synonyms: memtStrings(32, 256).optional(),
  domain: memtText(1, 128).optional(),
  kind: memtText(1, 128).optional(),
  certification: z.enum(["certified", "draft"]).optional(),
});

export const ONTOLOGY_GENERIC_OUTPUT = z.looseObject({
  schema: z.string(),
});
