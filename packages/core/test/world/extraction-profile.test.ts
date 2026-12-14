import { expect, setDefaultTimeout, test } from "bun:test";
import { OWNER } from "../../src/agents";
import { insertClaim } from "../../src/claims/store";
import {
  EXTRACT_RESPONSE_V2_SCHEMA,
  type ProduceInputV2,
  type RichClaimDraft,
} from "../../src/contracts/producer-v2";
import {
  WORLD_REGISTRY,
  activeWorldRegistry,
  withWorldRegistry,
} from "../../src/contracts/world-vocabulary";
import { openLedger } from "../../src/ledger/db";
import { accept } from "../../src/ledger/ledger";
import { modelProducerFingerprint } from "../../src/producer/fingerprint";
import { CHARS_PER_TOKEN } from "../../src/producer/model";
import {
  createModelProducerV2Port,
  MODEL_PRODUCER_V2_DESCRIPTOR,
  planModelExtractionV2,
} from "../../src/producer/model-v2";
import { extractionV2SystemContent } from "../../src/producer/prompt-v2";
import { prepareWorldDrafts } from "../../src/producer/world-drafts";
import { worldProduceInput } from "../../src/serve/extract-v2";
import { DEFAULT_EXTRACTION_CONFIG } from "../../src/serve/types";
import type { ServeContext } from "../../src/serving/types";
import { ulid } from "../../src/util/ulid";
import * as worldPublic from "@kizuki/core/world";
import {
  DEFAULT_EXTRACTION_PROFILE,
  EXTRACTION_PROFILES,
  EXTRACTION_PROFILE_ENV,
  EXTRACTION_PROFILE_SPECS,
  FRONTIER_EXTRACTION_KINDS,
  FRONTIER_WORLD_REGISTRY,
  QUALIFIED_EXTRACTION_KINDS,
  WORLD_KINDS,
  activeExtractionProfile,
  extractionProfileModules,
  extractionProfileSummary,
  inspectWorldKindCoverage,
  isExtractionProfile,
  isKindOfferedInProfile,
  parseExtractionProfile,
  readWorldKindCoverage,
  resolveExtractionProfile,
  serveWorldView,
  worldKindState,
  worldKindsForProfile,
  worldRegistryForProfile,
} from "@kizuki/core/world";
import * as extractionProfileModule from "../../src/world/extraction-profile";
import { newReadFrame } from "../../src/world/pipeline/frame";
import { readWorldMatches } from "../../src/world/pipeline/read";
import { worldNamespace } from "../../src/world/references";
import { validEvent } from "../fixtures";
import { enrollSource, worldSeed } from "../helpers/world-seed";
import { scriptedLlm, temporaryProducerContext } from "../producer/helpers";

setDefaultTimeout(120_000);

const WHEN = { valid: { kind: "all" }, knownAt: { kind: "current" } } as const;
const ownerCtx = (db: ReturnType<typeof openLedger>): ServeContext => ({
  db,
  vaultPath: "/tmp/world-extraction-profile",
  principal: OWNER,
});

test("default qualified baseline remains untouched and profile parsing fails closed", () => {
  expect(EXTRACTION_PROFILES).toEqual(["qualified", "frontier"]);
  expect(DEFAULT_EXTRACTION_PROFILE).toBe("qualified");
  expect(activeExtractionProfile()).toBe("qualified");
  expect(activeWorldRegistry()).toBe(WORLD_REGISTRY);
  expect(worldRegistryForProfile("qualified")).toBe(WORLD_REGISTRY);
  expect(worldRegistryForProfile("frontier")).toBe(FRONTIER_WORLD_REGISTRY);
  expect(worldKindsForProfile("qualified")).toBe(WORLD_KINDS);

  expect(isExtractionProfile("qualified")).toBe(true);
  expect(isExtractionProfile("frontier")).toBe(true);
  expect(isExtractionProfile("custom")).toBe(false);
  expect(isExtractionProfile(null)).toBe(false);
  expect(parseExtractionProfile("qualified")).toBe("qualified");
  expect(parseExtractionProfile("frontier")).toBe("frontier");
  expect(() => parseExtractionProfile("experimental")).toThrow(RangeError);
  expect(() => parseExtractionProfile("")).toThrow(RangeError);

  // Explicit opt-in resolution: defaults to qualified, prioritizes explicit arg, fails closed on bad env.
  expect(resolveExtractionProfile()).toBe("qualified");
  expect(resolveExtractionProfile({ env: {} })).toBe("qualified");
  expect(resolveExtractionProfile({ env: { [EXTRACTION_PROFILE_ENV]: "frontier" } })).toBe("frontier");
  expect(
    resolveExtractionProfile({
      profile: "qualified",
      env: { [EXTRACTION_PROFILE_ENV]: "frontier" },
    }),
  ).toBe("qualified");
  expect(() =>
    resolveExtractionProfile({ env: { [EXTRACTION_PROFILE_ENV]: "invalid-profile" } }),
  ).toThrow(RangeError);

  // Qualified summary offers only concept and situation; frontier unlocks exact 7 kinds + Situation v2 links.
  const qualified = extractionProfileSummary("qualified");
  const frontier = extractionProfileSummary("frontier");
  expect(qualified.offeredKinds).toEqual([...QUALIFIED_EXTRACTION_KINDS].sort());
  expect(qualified.situationV2Enabled).toBe(false);
  expect(frontier.offeredKinds).toEqual([...FRONTIER_EXTRACTION_KINDS].sort());
  expect(frontier.darkKinds).toEqual(["framework", "skill"]);
  expect(frontier.situationV2Enabled).toBe(true);
  expect(frontier.fingerprint).not.toBe(qualified.fingerprint);
  expect(EXTRACTION_PROFILE_SPECS.frontier.offeredKinds).toEqual(FRONTIER_EXTRACTION_KINDS);

  for (const kind of FRONTIER_EXTRACTION_KINDS) {
    expect(isKindOfferedInProfile(kind, "frontier")).toBe(true);
  }
  for (const dark of ["skill", "framework", "artifact_version"]) {
    expect(isKindOfferedInProfile(dark, "frontier")).toBe(false);
    expect(isKindOfferedInProfile(dark, "qualified")).toBe(false);
  }

  // worldKindsForProfile("frontier") marks all 7 frontier kinds shipped without mutating WORLD_KINDS.
  const frontierEntries = worldKindsForProfile("frontier");
  for (const kind of FRONTIER_EXTRACTION_KINDS) {
    const entry = frontierEntries.find((item) => item.id === kind);
    expect(entry).toEqual({ id: kind, population: "typed_extraction" });
    expect(worldKindState(entry!.population)).toBe("shipped");
  }
  expect(frontierEntries.find((item) => item.id === "skill")?.population).toBe("extraction_off");
  expect(frontierEntries.find((item) => item.id === "framework")?.population).toBe("extraction_off");
  expect(frontierEntries.find((item) => item.id === "artifact_version")?.population).toBe("connector_metadata");
  expect(WORLD_KINDS.find((item) => item.id === "question")?.population).toBe("extraction_off");
  expect(WORLD_KINDS.find((item) => item.id === "procedure")?.population).toBe("extraction_off");
});

test("frontier profile unlocks full 7-kind + situation-v2 producer contract, prompt guardrails, and budget headroom", async () => {
  const frontierModules = extractionProfileModules("frontier");
  expect(frontierModules.length).toBeGreaterThan(0);

  const baselineInput = worldProduceInput([], [], DEFAULT_EXTRACTION_CONFIG);
  const frontierInput = withWorldRegistry(worldRegistryForProfile("frontier"), () => {
    expect(activeExtractionProfile()).toBe("frontier");
    return worldProduceInput([], [], DEFAULT_EXTRACTION_CONFIG);
  });
  expect(activeExtractionProfile()).toBe("qualified");

  // Exact 7 world/* classification vocabulary ids offered under frontier; never skill/framework/artifact.
  const worldKindRefs = frontierInput.vocabulary_refs.filter((id) => id.startsWith("world/"));
  expect(worldKindRefs).toEqual([
    "world/commitment",
    "world/concept",
    "world/decision",
    "world/person",
    "world/procedure",
    "world/question",
    "world/situation",
  ]);
  expect(baselineInput.vocabulary_refs.filter((id) => id.startsWith("world/"))).toEqual([
    "world/concept",
    "world/situation",
  ]);

  // Situation v2 linking predicates are unlocked alongside commitment and decision.
  const predicateIds = new Set(frontierInput.predicates.map((row) => row.id));
  for (const required of [
    "world.kind",
    "concept.label",
    "situation.label",
    "commitment.label",
    "commitment.due",
    "commitment.status",
    "commitment.debtor",
    "commitment.creditor",
    "decision.label",
    "decision.status",
    "person.label",
    "person.role",
    "person.interest",
    "relationship.with",
    "procedure.label",
    "procedure.step",
    "question.text",
    "question.status",
    "situation.has_commitment",
    "situation.has_decision",
    "situation.requires",
    "situation.enables",
    "situation.blocks",
    "situation.invalidated_by",
  ]) {
    expect(predicateIds.has(required), `missing frontier predicate ${required}`).toBe(true);
  }
  for (const excluded of ["skill.label", "framework.label", "artifact.label"]) {
    expect(predicateIds.has(excluded), `unexpected unoffered predicate ${excluded}`).toBe(false);
  }

  // Prompt v2 automatically emits the full 7-kind world contract AND preserves person/interest guardrails.
  const prompt = withWorldRegistry(worldRegistryForProfile("frontier"), () => extractionV2SystemContent(frontierInput));
  const catalogLine = prompt.split("World contract (build-owned; only offered rows): ")[1]!.split("\n")[0]!;
  const catalog = JSON.parse(catalogLine) as { kinds: string[][]; predicates: unknown[][] };
  expect(catalog.kinds.map((row) => row[0]).sort()).toEqual([...FRONTIER_EXTRACTION_KINDS].sort());
  expect(prompt).toContain("Person subjects require direct supplied refs");
  expect(prompt).toContain("person.interest is a source-derived hypothesis");

  // Input budget planning leaves ample record room under the frontier profile.
  withWorldRegistry(worldRegistryForProfile("frontier"), () => {
    const event_id = ulid();
    const planned = planModelExtractionV2(
      worldProduceInput([{ event_id, text: "Frontier extraction sample." } as never], [], DEFAULT_EXTRACTION_CONFIG),
    );
    expect(planned.status).toBe("ready");
    if (planned.status === "ready") {
      const remainingChars = (DEFAULT_EXTRACTION_CONFIG.max_input_tokens - planned.input_tokens) * CHARS_PER_TOKEN;
      expect(remainingChars).toBeGreaterThan(2000);
    }
  });

  // Producer fingerprint distinguishes frontier from qualified deterministically.
  const temp = temporaryProducerContext(MODEL_PRODUCER_V2_DESCRIPTOR);
  const llm = scriptedLlm(() => "{}");
  const producer = createModelProducerV2Port(temp.ctx, { llm });
  try {
    const qualifiedFp = modelProducerFingerprint(producer);
    const frontierFp = withWorldRegistry(worldRegistryForProfile("frontier"), () => modelProducerFingerprint(producer));
    expect(qualifiedFp).not.toBeNull();
    expect(frontierFp).not.toBeNull();
    expect(frontierFp).not.toBe(qualifiedFp);
  } finally {
    await producer.close();
    temp.cleanup();
  }
});

test("production world surface never exposes global-mutation withExtractionProfile", async () => {
  expect(Object.hasOwn(worldPublic, "withExtractionProfile")).toBe(false);
  expect(Object.hasOwn(extractionProfileModule, "withExtractionProfile")).toBe(false);

  // Explicit registry selection never mutates the global activeWorldRegistry.
  const frontierRegistry = worldRegistryForProfile("frontier");
  expect(frontierRegistry).toBe(FRONTIER_WORLD_REGISTRY);
  expect(activeExtractionProfile()).toBe("qualified");
  expect(activeWorldRegistry()).toBe(WORLD_REGISTRY);

  // Test-only withWorldRegistry restores default qualified registry on sync throws and async rejections.
  expect(() =>
    withWorldRegistry(worldRegistryForProfile("frontier"), () => {
      expect(activeExtractionProfile()).toBe("frontier");
      throw new Error("sync boom");
    }),
  ).toThrow("sync boom");
  expect(activeExtractionProfile()).toBe("qualified");
  expect(activeWorldRegistry()).toBe(WORLD_REGISTRY);

  await expect(
    withWorldRegistry(worldRegistryForProfile("frontier"), async () => {
      expect(activeExtractionProfile()).toBe("frontier");
      throw new Error("async boom");
    }),
  ).rejects.toThrow("async boom");
  expect(activeExtractionProfile()).toBe("qualified");
  expect(activeWorldRegistry()).toBe(WORLD_REGISTRY);
});

test("frontier profile updates kind coverage & discovery completeness without breaking qualified defaults or write guards", async () => {
  const db = openLedger(":memory:");
  try {
    // Baseline qualified coverage: only concept & situation offered (active_kinds = 3 including artifact_version).
    const qualifiedCoverage = inspectWorldKindCoverage(db);
    expect(qualifiedCoverage.offered_kinds).toBe(2);
    expect(qualifiedCoverage.active_kinds).toBe(3);

    // Pure option-based frontier coverage inspection without global swap.
    const frontierCoverageOption = readWorldKindCoverage(ownerCtx(db), { profile: "frontier" });
    expect(frontierCoverageOption.offered_kinds).toBe(7);
    expect(frontierCoverageOption.active_kinds).toBe(8);
    for (const kind of FRONTIER_EXTRACTION_KINDS) {
      const entry = frontierCoverageOption.kinds.find((item) => item.kind === kind)!;
      expect(entry.offered_to_producer).toBe(true);
      expect(entry.population_enabled).toBe(true);
      expect(entry.state).toBe("active");
      expect(entry.gaps).toEqual([]);
    }
    for (const dark of ["skill", "framework"]) {
      const entry = frontierCoverageOption.kinds.find((item) => item.kind === dark)!;
      expect(entry.offered_to_producer).toBe(false);
      expect(entry.state).toBe("dark");
      expect(entry.gaps).toEqual(["coverage"]);
    }

    // Discovery on empty frontier kinds reports complete_for_query under frontier, partial/coverage under qualified.
    const ctx = ownerCtx(db);
    const qualifiedPeople = serveWorldView(ctx, { operation: "find_people", ...WHEN }).data;
    expect(qualifiedPeople).toMatchObject({
      result: { status: "incomplete", data: { matches: [], coverage: { status: "partial", gaps: ["coverage"] } } },
    });

    const frontierPeople = withWorldRegistry(worldRegistryForProfile("frontier"), () =>
      serveWorldView(ctx, { operation: "find_people", ...WHEN }).data,
    );
    expect(frontierPeople).toMatchObject({
      result: { status: "current", data: { matches: [], coverage: { status: "complete_for_query", gaps: [] } } },
    });

    // End-to-end prepareWorldDrafts -> insertClaim under frontier unlocks all 7 kinds + situation.has_commitment.
    const sourceKey = enrollSource(db, "frontier.fixture", "public");
    const text = "Launch plan: Ada Lovelace owes release checklist due 2030-02-01. Architecture choice decided. Runbook step: verify checks. Open question: cache TTL? Core concept: calibration.";
    const stored = accept(
      db,
      {
        ...validEvent(),
        connector_id: "frontier.fixture",
        source_record_id: ulid(),
        text,
        sensitivity_hint: "public",
        subjects: [
          { subject_id: "situation:launch", role: "about" },
          { subject_id: "person:ada", role: "about" },
          { subject_id: "commitment:checklist", role: "about" },
          { subject_id: "decision:arch", role: "about" },
          { subject_id: "procedure:verify", role: "about" },
          { subject_id: "question:ttl", role: "about" },
          { subject_id: "concept:calibration", role: "about" },
        ],
      },
      { source: { source_key: sourceKey, expected_revision: 1 } },
    );
    if (stored.status !== "stored") throw new Error("event store failed");
    const event = stored.event;
    const acceptedAt = db
      .query<{ accepted_at: string }, [string]>("SELECT accepted_at FROM events WHERE event_id=?")
      .get(event.event_id)!.accepted_at;

    const spanOf = (needle: string) => {
      const start = text.indexOf(needle);
      if (start < 0) throw new Error(`missing span ${needle}`);
      return { event_id: event.event_id, start_utf16: start, end_utf16: start + needle.length };
    };
    const nsRef = (id: string) => ({
      kind: "supplied" as const,
      id,
      namespace: { connector_id: "frontier.fixture", source_key: sourceKey },
    });
    const suppliedPairs = [
      ["s-sit", "situation:launch", spanOf("Launch plan")],
      ["s-ada", "person:ada", spanOf("Ada Lovelace")],
      ["s-com", "commitment:checklist", spanOf("release checklist")],
      ["s-dec", "decision:arch", spanOf("Architecture choice")],
      ["s-proc", "procedure:verify", spanOf("Runbook step")],
      ["s-q", "question:ttl", spanOf("cache TTL?")],
      ["s-con", "concept:calibration", spanOf("calibration")],
    ] as const;

    const produceInput: ProduceInputV2 = withWorldRegistry(worldRegistryForProfile("frontier"), () =>
      worldProduceInput(
        [event],
        suppliedPairs.map(([id, , anchor]) => ({ id, anchors: [anchor] })),
      ),
    );
    const makeClaim = (
      id: string,
      subjectId: string,
      predicate: string,
      object: RichClaimDraft["object"],
      body: string,
      anchors: { event_id: string; start_utf16: number; end_utf16: number }[],
    ): RichClaimDraft => ({
      id,
      subject: { kind: "supplied", id: subjectId },
      predicate,
      object,
      perspective: { holder: null, speaker: null, addressee: null, mode: "asserted", interpretation: "explicit", anchors: [] },
      context: [],
      polarity: "positive",
      body,
      valid_from: null,
      valid_to: null,
      temporal_basis: "unknown",
      confidence: 0.9,
      sensitivity: "public",
      anchors,
    });
    const voc = (id: string) => ({ kind: "vocabulary" as const, ref: { kind: "vocabulary" as const, id } });
    const lit = (value: string) => ({ kind: "literal" as const, value });
    const sub = (id: string) => ({ kind: "subject" as const, ref: { kind: "supplied" as const, id } });

    const claims: RichClaimDraft[] = [
      makeClaim("c1", "s-sit", "world.kind", voc("world/situation"), "Launch plan is a situation", [spanOf("Launch plan")]),
      makeClaim("c2", "s-sit", "situation.label", lit("Launch plan"), "Launch plan", [spanOf("Launch plan")]),
      makeClaim("c3", "s-ada", "world.kind", voc("world/person"), "Ada Lovelace is a person", [spanOf("Ada Lovelace")]),
      makeClaim("c4", "s-ada", "person.label", lit("Ada Lovelace"), "Ada Lovelace", [spanOf("Ada Lovelace")]),
      makeClaim("c5", "s-com", "world.kind", voc("world/commitment"), "release checklist is a commitment", [spanOf("release checklist")]),
      makeClaim("c6", "s-com", "commitment.label", lit("release checklist"), "release checklist", [spanOf("release checklist")]),
      makeClaim("c7", "s-com", "commitment.due", lit("2030-02-01"), "due 2030-02-01", [spanOf("release checklist"), spanOf("2030-02-01")]),
      makeClaim("c8", "s-com", "commitment.debtor", sub("s-ada"), "Ada owes release checklist", [spanOf("release checklist"), spanOf("Ada Lovelace")]),
      makeClaim("c9", "s-sit", "situation.has_commitment", sub("s-com"), "Launch plan has release checklist", [spanOf("Launch plan"), spanOf("release checklist")]),
      makeClaim("c10", "s-dec", "world.kind", voc("world/decision"), "Architecture choice is a decision", [spanOf("Architecture choice")]),
      makeClaim("c11", "s-dec", "decision.label", lit("Architecture choice"), "Architecture choice", [spanOf("Architecture choice")]),
      makeClaim("c12", "s-dec", "decision.status", voc("decision/decided"), "Architecture choice decided", [spanOf("Architecture choice"), spanOf("decided")]),
      makeClaim("c13", "s-sit", "situation.has_decision", sub("s-dec"), "Launch plan has decision", [spanOf("Launch plan"), spanOf("Architecture choice")]),
      makeClaim("c14", "s-proc", "world.kind", voc("world/procedure"), "Runbook step is a procedure", [spanOf("Runbook step")]),
      makeClaim("c15", "s-proc", "procedure.label", lit("Runbook step"), "Runbook step", [spanOf("Runbook step")]),
      makeClaim("c16", "s-q", "world.kind", voc("world/question"), "cache TTL is a question", [spanOf("cache TTL?")]),
      makeClaim("c17", "s-q", "question.text", lit("cache TTL?"), "cache TTL?", [spanOf("cache TTL?")]),
      makeClaim("c18", "s-con", "world.kind", voc("world/concept"), "calibration is a concept", [spanOf("calibration")]),
      makeClaim("c19", "s-con", "concept.label", lit("calibration"), "calibration", [spanOf("calibration")]),
    ];

    await withWorldRegistry(worldRegistryForProfile("frontier"), async () => {
      const prepared = prepareWorldDrafts(
        { schema: EXTRACT_RESPONSE_V2_SCHEMA, mentions: [], claims },
        produceInput,
        {
          events: [{ ...event, accepted_at: acceptedAt, source_key: sourceKey, subjects: suppliedPairs.map(([, raw]) => nsRef(raw)) }],
          supplied_refs: new Map(suppliedPairs.map(([id, raw]) => [id, nsRef(raw)])),
          model_ref: "frontier-test-model",
        },
      );
      expect(prepared.dropped).toEqual([]);
      expect(prepared.drafts).toHaveLength(claims.length);
      for (const draft of prepared.drafts) {
        const res = await insertClaim({ db }, draft);
        expect(["stored", "duplicate"]).toContain(res.outcome);
      }

      // Grounding invariants remain strictly enforced under frontier: text-only occurrence cannot create a Person.
      const failure = await worldSeed(db, {
        kind: "person",
        subject: "person:ungrounded-mention",
        label: "Ghost Mention",
        occurrence: true,
        discover: false,
      }).catch((err) => err);
      expect(failure.cause?.code).toBe("world_endpoint_kind");
    });

    // All 7 frontier kinds are now populated and discoverable.
    const afterCoverage = inspectWorldKindCoverage(db, { profile: "frontier" });
    expect(afterCoverage.populated_kinds).toBe(7);
    db.transaction(() => {
      const ns = worldNamespace(db, OWNER);
      for (const kind of FRONTIER_EXTRACTION_KINDS) {
        const page = readWorldMatches(newReadFrame(ctx, ns, { kind: "all" }), kind, "", null, 32);
        expect(page.matches).toHaveLength(1);
      }
    }).immediate();
  } finally {
    db.close();
  }
});
