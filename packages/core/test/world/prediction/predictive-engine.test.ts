import { Database } from "bun:sqlite";
import { afterAll, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  activeWorldOps,
  readProactiveRadar,
  worldRegistryForProfile,
} from "@kizuki/core/world";
import { OWNER } from "../../../src/agents";
import type { EvidenceRef, WorldWireRef } from "../../../src/contracts/world-card-kit";
import { withWorldRegistry } from "../../../src/contracts/world-vocabulary";
import { runBackfill } from "../../../src/ingest/run";
import type { ProactiveRadarReport } from "../../../src/world/attention/radar";
import { worldDependencies } from "../../../src/world/dependencies";
import { worldNamespace } from "../../../src/world/references";
import {
  ADVISOR_EVALUATION_SCHEMA,
  COUNTERFACTUAL_ACTIONS,
  COUNTERFACTUAL_SIMULATION_SCHEMA,
  PREDICTIVE_ACTIONS_SCHEMA,
  PREDICTION_CALIBRATION_SCHEMA,
  PredictionCalibrationLedger,
  adviseCounterfactuals,
  createCogentCliAdvisor,
  createPredictionCalibrationLedger,
  defaultLocalAdvisor,
  predictNextActions,
  simulateCounterfactuals,
  type CogentDecisionAdvisor,
  type PredictedAction,
} from "../../../src/world/prediction";
import {
  predictNextActions as predictNextActionsFromEngine,
  simulateCounterfactuals as simulateCounterfactualsFromEngine,
} from "../../../src/world/prediction/engine";
import { connector } from "../../connections-helpers";
import {
  EMPTY_SUMMARY_MODEL,
  completeEmptyWorldSummaries,
} from "../../helpers/world-consolidation";
import { cardFixture } from "../card-fixture";

setDefaultTimeout(120_000);

const literal = (value: string) => ({ kind: "literal" as const, value });
const vocabulary = (id: string) => ({
  kind: "vocabulary" as const,
  ref: { kind: "vocabulary" as const, id },
});
const subjectRef = (f: Awaited<ReturnType<typeof cardFixture>>, id: string) => ({
  kind: "subject" as const,
  ref: f.ref(id),
});

// Create a private 0700 temp root under $HOME for SQLite persistence and CLI stub tests.
const HOME_TEMP_BASE = join(homedir(), ".kizuki-prediction-test-tmp");
mkdirSync(HOME_TEMP_BASE, { recursive: true, mode: 0o700 });
chmodSync(HOME_TEMP_BASE, 0o700);
const TEST_WORK_DIR = mkdtempSync(join(HOME_TEMP_BASE, "run-"));
chmodSync(TEST_WORK_DIR, 0o700);

afterAll(() => {
  rmSync(TEST_WORK_DIR, { recursive: true, force: true });
});

function makeObjRef(token: string): WorldWireRef<"object"> {
  return { kind: "object", token };
}

function makeClaimRef(token: string): WorldWireRef<"claim"> {
  return { kind: "claim", token };
}

function makeEvidence(id: string): EvidenceRef {
  return {
    admission: { kind: "admission", token: `adm_${id}` },
    eventVersion: { kind: "event_version", token: `ev_${id}` },
    span: { kind: "text", startUtf16: 0, endUtf16: 24 },
  };
}

function writeExecutableStub(name: string, scriptBody: string): string {
  const path = join(TEST_WORK_DIR, name);
  writeFileSync(path, `#!/usr/bin/env bun\n${scriptBody}\n`, { mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

function buildSyntheticRadar(overrides?: {
  readonly partial?: boolean;
  readonly truncated?: boolean;
  readonly includeUngrounded?: boolean;
}): ProactiveRadarReport {
  const sitLaunch = makeObjRef("obj_sit_launch");
  const sitOps = makeObjRef("obj_sit_ops");
  const personAda = makeObjRef("obj_person_ada");
  const personBen = makeObjRef("obj_person_ben");
  const commOverdue = makeObjRef("obj_comm_overdue");
  const commVerify = makeObjRef("obj_comm_verify");
  const commDueSoon = makeObjRef("obj_comm_duesoon");
  const commUnfollowed = makeObjRef("obj_comm_unfollowed");
  const commUngrounded = makeObjRef("obj_comm_ungrounded");
  const decisionRollout = makeObjRef("obj_dec_rollout");
  const decisionOpen = makeObjRef("obj_dec_open");

  const openLoops: ProactiveRadarReport["openLoops"] = [
    {
      id: "loop_overdue_1",
      kind: "overdue_commitment",
      origin: "structured_commitment",
      urgency: "high",
      situationRef: sitLaunch,
      situationLabel: "Q1 Launch Readiness",
      commitmentRef: commOverdue,
      label: "Finish security checklist",
      status: "open",
      overdue: true,
      dueState: "exact_overdue",
      dueValues: ["2030-01-05"],
      daysUntilDue: -5,
      stale: false,
      hasExplicitObjective: true,
      debtors: [{ ref: personAda, label: "Ada Lovelace" }],
      creditors: [{ ref: personBen, label: "Ben Rivera" }],
      deliverables: ["signed-security-report"],
      claims: [makeClaimRef("clm_overdue_1")],
      provenance: [makeEvidence("overdue_1")],
    },
    {
      id: "loop_verify_1",
      kind: "unverified_completion",
      origin: "structured_commitment",
      urgency: "medium",
      situationRef: sitLaunch,
      situationLabel: "Q1 Launch Readiness",
      commitmentRef: commVerify,
      label: "Publish migration guide",
      status: "claimed_done",
      overdue: false,
      dueState: "exact_future",
      dueValues: ["2030-01-20"],
      daysUntilDue: 10,
      stale: false,
      hasExplicitObjective: true,
      debtors: [{ ref: personBen, label: "Ben Rivera" }],
      creditors: [],
      deliverables: ["migration-guide"],
      claims: [makeClaimRef("clm_verify_1")],
      provenance: [makeEvidence("verify_1")],
    },
    {
      id: "loop_duesoon_1",
      kind: "due_soon_commitment",
      origin: "structured_commitment",
      urgency: "medium",
      situationRef: sitLaunch,
      situationLabel: "Q1 Launch Readiness",
      commitmentRef: commDueSoon,
      label: "Run latency benchmarks",
      status: "open",
      overdue: false,
      dueState: "exact_due_soon",
      dueValues: ["2030-01-11"],
      daysUntilDue: 1,
      stale: false,
      hasExplicitObjective: true,
      debtors: [{ ref: personAda, label: "Ada Lovelace" }],
      creditors: [],
      deliverables: [],
      claims: [makeClaimRef("clm_duesoon_1")],
      provenance: [makeEvidence("duesoon_1")],
    },
    {
      id: "loop_unfollowed_1",
      kind: "unfollowed_commitment",
      origin: "stated_commitment",
      urgency: "low",
      situationRef: sitOps,
      situationLabel: "Backlog Hygiene",
      commitmentRef: commUnfollowed,
      label: "Tidy wiki links",
      status: "stated",
      overdue: "unknown",
      dueState: "missing",
      dueValues: [],
      daysUntilDue: null,
      stale: false,
      hasExplicitObjective: false,
      debtors: [],
      creditors: [],
      deliverables: [],
      claims: [makeClaimRef("clm_unfollowed_1")],
      provenance: [makeEvidence("unfollowed_1")],
    },
    ...(overrides?.includeUngrounded
      ? [
          {
            id: "loop_ungrounded_1",
            kind: "overdue_commitment" as const,
            origin: "structured_commitment" as const,
            urgency: "high" as const,
            situationRef: sitLaunch,
            situationLabel: "Q1 Launch Readiness",
            commitmentRef: commUngrounded,
            label: "Fabricated ungrounded task",
            status: "open" as const,
            overdue: true,
            dueState: "exact_overdue" as const,
            dueValues: ["2030-01-01"],
            daysUntilDue: -9,
            stale: true,
            hasExplicitObjective: true,
            debtors: [],
            creditors: [],
            deliverables: [],
            claims: [],
            provenance: [],
          },
        ]
      : []),
  ];

  const contradictions: ProactiveRadarReport["contradictions"] = [
    {
      id: "contra_dec_1",
      kind: "decision_status_conflict",
      severity: "high",
      situationRef: sitLaunch,
      situationLabel: "Q1 Launch Readiness",
      subjectRef: decisionRollout,
      subjectLabel: "Canary rollout percentage",
      summary: 'Decision "Canary rollout percentage" has conflicting status assertions: decided vs open',
      conflictingValues: ["decided", "open"],
      claims: [makeClaimRef("clm_dec_1"), makeClaimRef("clm_dec_2")],
      provenance: [makeEvidence("contra_1"), makeEvidence("contra_2")],
    },
    ...(overrides?.includeUngrounded
      ? [
          {
            id: "contra_ungrounded_1",
            kind: "situation_claim_conflict" as const,
            severity: "high" as const,
            situationRef: sitLaunch,
            situationLabel: "Q1 Launch Readiness",
            subjectRef: sitLaunch,
            subjectLabel: "Q1 Launch Readiness",
            summary: "Ungrounded contradiction without provenance",
            conflictingValues: ["a", "b"],
            claims: [],
            provenance: [],
          },
        ]
      : []),
  ];

  const situationBriefs: ProactiveRadarReport["situationBriefs"] = [
    {
      situationRef: sitLaunch,
      label: "Q1 Launch Readiness",
      objective: {
        text: "Ship verified Q1 release",
        mode: "asserted",
        polarity: "positive",
        conflicted: false,
        claim: makeClaimRef("clm_obj_launch"),
      },
      blocker: {
        text: "Pending final security sign-off",
        mode: "asserted",
        polarity: "positive",
        conflicted: false,
        claim: makeClaimRef("clm_blk_launch"),
      },
      recentChange: null,
      participants: [
        { ref: personAda, label: "Ada Lovelace" },
        { ref: personBen, label: "Ben Rivera" },
      ],
      openCommitments: [
        {
          ref: commOverdue,
          label: "Finish security checklist",
          status: "open",
          overdue: true,
          dueValues: ["2030-01-05"],
          debtors: [{ ref: personAda, label: "Ada Lovelace" }],
          creditors: [{ ref: personBen, label: "Ben Rivera" }],
          claims: [makeClaimRef("clm_overdue_1")],
        },
      ],
      activeDecisions: [
        {
          ref: decisionOpen,
          label: "Choose rollback window",
          status: "open",
          conflicted: false,
          claim: makeClaimRef("clm_dec_open"),
        },
        {
          ref: decisionRollout,
          label: "Canary rollout percentage",
          status: "open",
          conflicted: true,
          claim: makeClaimRef("clm_dec_1"),
        },
      ],
      openLoopCount: 3,
      contradictionCount: 1,
      uncertaintyCount: 0,
      provenance: [makeEvidence("sit_launch")],
      coverage: {
        status: overrides?.partial ? "partial" : "complete_for_query",
        gaps: overrides?.partial ? ["coverage"] : [],
      },
    },
  ];

  const relationshipBriefs: ProactiveRadarReport["relationshipBriefs"] = [
    {
      personRef: personAda,
      label: "Ada Lovelace",
      roles: [
        {
          text: "Principal Engineer",
          mode: "asserted",
          polarity: "positive",
          conflicted: false,
          claim: makeClaimRef("clm_ada_role"),
        },
      ],
      relationships: [],
      activeCommitments: [
        {
          role: "debtor",
          situationRef: sitLaunch,
          situationLabel: "Q1 Launch Readiness",
          commitmentRef: commOverdue,
          label: "Finish security checklist",
          status: "open",
          overdue: true,
          dueValues: ["2030-01-05"],
          claims: [makeClaimRef("clm_overdue_1")],
        },
        {
          role: "debtor",
          situationRef: sitLaunch,
          situationLabel: "Q1 Launch Readiness",
          commitmentRef: commDueSoon,
          label: "Run latency benchmarks",
          status: "open",
          overdue: false,
          dueValues: ["2030-01-11"],
          claims: [makeClaimRef("clm_duesoon_1")],
        },
      ],
      sharedSituations: [
        {
          situationRef: sitLaunch,
          label: "Q1 Launch Readiness",
          hasBlocker: true,
          openLoopCount: 3,
        },
      ],
      perspectives: [],
      agreedDeadline: null,
      openLoopCount: 2,
      provenance: [makeEvidence("rel_ada")],
      coverage: {
        status: overrides?.partial ? "partial" : "complete_for_query",
        gaps: overrides?.partial ? ["coverage"] : [],
      },
    },
  ];

  return {
    schema: "kizuki.proactive-radar/v1",
    evaluatedAt: "2030-01-10T12:00:00.000Z",
    profile: "frontier",
    openLoops,
    contradictions,
    situationBriefs,
    relationshipBriefs,
    summary: {
      overdueCount: 1,
      unverifiedCompletionCount: 1,
      dueSoonCount: 1,
      unfollowedCount: 1,
      contradictionCount: contradictions.length,
      highSeverityContradictionCount: contradictions.length,
      situationBriefCount: 1,
      relationshipBriefCount: 1,
    },
    budgetTokens: 4096,
    tokens: 512,
    truncated: overrides?.truncated ?? false,
    dependencies: worldDependencies(),
    coverage: {
      status: overrides?.partial ? "partial" : "complete_for_query",
      gaps: overrides?.partial ? ["coverage"] : [],
    },
  };
}

async function completeBackfill(f: Awaited<ReturnType<typeof cardFixture>>): Promise<void> {
  const capture = connector(async () => ({ display: "prediction-fixture" }));
  const manifest = capture.manifest();
  capture.manifest = () => ({
    ...manifest,
    connector_id: "card.fixture",
    capabilities: { ...manifest.capabilities, backfill: true },
  });
  capture.backfill = async () => ({ events: [], cursor: "complete", has_more: false });
  expect((await runBackfill(f.db, capture, "card.fixture", f.sourceKey)).errors).toEqual([]);
  await completeEmptyWorldSummaries(f.db, f.ctx.vaultPath);
}

test("end-to-end live ProactiveRadarReport -> predictNextActions -> simulateCounterfactuals -> defaultLocalAdvisor", async () => {
  setSystemTime(new Date("2030-01-10T12:00:00.000Z"));
  const f = await cardFixture(undefined, { model: EMPTY_SUMMARY_MODEL });
  try {
    await f.write("world.kind", vocabulary("world/person"), { subject: "person:ada" });
    await f.write("person.label", literal("Ada Lovelace"), { subject: "person:ada" });
    await f.write("person.role", literal("Principal Engineer"), { subject: "person:ada" });
    await f.write("world.kind", vocabulary("world/person"), { subject: "person:ben" });
    await f.write("person.label", literal("Ben Rivera"), { subject: "person:ben" });
    await f.write("relationship.with", subjectRef(f, "person:ben"), { subject: "person:ada" });

    await f.write("world.kind", vocabulary("world/situation"), { subject: "situation:launch" });
    await f.write("situation.label", literal("Q1 Launch Readiness"), {
      subject: "situation:launch",
    });
    await f.write("situation.objective", literal("Ship verified Q1 release"), {
      subject: "situation:launch",
    });
    await f.write("situation.blocker", literal("Pending final security sign-off"), {
      subject: "situation:launch",
    });
    await f.write("situation.participant", subjectRef(f, "person:ada"), {
      subject: "situation:launch",
    });
    await f.write("situation.participant", subjectRef(f, "person:ben"), {
      subject: "situation:launch",
    });

    // 1. Overdue commitment
    await f.write("world.kind", vocabulary("world/commitment"), { subject: "commitment:sec" });
    await f.write("commitment.label", literal("Finish security checklist"), {
      subject: "commitment:sec",
    });
    await f.write("commitment.debtor", subjectRef(f, "person:ada"), { subject: "commitment:sec" });
    await f.write("commitment.creditor", subjectRef(f, "person:ben"), {
      subject: "commitment:sec",
    });
    await f.write("commitment.due", literal("2030-01-05"), { subject: "commitment:sec" });
    await f.write("commitment.status", vocabulary("commitment/open"), {
      subject: "commitment:sec",
    });
    await f.write("situation.has_commitment", subjectRef(f, "commitment:sec"), {
      subject: "situation:launch",
    });

    // 2. Unverified completion
    await f.write("world.kind", vocabulary("world/commitment"), { subject: "commitment:docs" });
    await f.write("commitment.label", literal("Publish migration guide"), {
      subject: "commitment:docs",
    });
    await f.write("commitment.debtor", subjectRef(f, "person:ben"), { subject: "commitment:docs" });
    await f.write("commitment.due", literal("2030-01-20"), { subject: "commitment:docs" });
    await f.write("commitment.status", vocabulary("commitment/done"), {
      subject: "commitment:docs",
    });
    await f.write("situation.has_commitment", subjectRef(f, "commitment:docs"), {
      subject: "situation:launch",
    });

    // 3. Conflicting decision (decided vs open)
    await f.write("world.kind", vocabulary("world/decision"), { subject: "decision:canary" });
    await f.write("decision.label", literal("Canary rollout"), { subject: "decision:canary" });
    await f.write("decision.status", vocabulary("decision/open"), { subject: "decision:canary" });
    await f.write("decision.status", vocabulary("decision/decided"), {
      subject: "decision:canary",
    });
    await f.write("situation.has_decision", subjectRef(f, "decision:canary"), {
      subject: "situation:launch",
    });

    await completeBackfill(f);

    const radar = withWorldRegistry(worldRegistryForProfile("frontier"), () =>
      f.db
        .transaction(() => {
          const ns = worldNamespace(f.db, OWNER);
          return readProactiveRadar(
            { ctx: f.ctx, ns, registry: activeWorldOps() },
            { kind: "all" },
            { now: "2030-01-10T12:00:00.000Z", budgetTokens: 12000 },
          );
        })
        .immediate(),
    );
    expect(radar.openLoops.length).toBeGreaterThanOrEqual(2);
    expect(radar.contradictions.length).toBeGreaterThanOrEqual(1);

    const reportA = predictNextActions(radar);
    const reportB = predictNextActionsFromEngine(radar);
    expect(reportA).toEqual(reportB);
    expect(reportA.schema).toBe(PREDICTIVE_ACTIONS_SCHEMA);
    expect(reportA.advisoryOnly).toBe(true);
    expect(reportA.executionPermit).toBe(false);
    expect(reportA.skippedUngroundedCount).toBe(0);
    expect(reportA.actions.length).toBeGreaterThanOrEqual(4);

    // Every action is strictly advisory, grounded with provenance, and EV-monotonic.
    for (let i = 0; i < reportA.actions.length; i += 1) {
      const action = reportA.actions[i]!;
      expect(action.rank).toBe(i + 1);
      expect(action.advisoryOnly).toBe(true);
      expect(action.executionPermit).toBe(false);
      expect(action.citations.provenance.length).toBeGreaterThan(0);
      expect(action.citations.objectRefs.length).toBeGreaterThan(0);
      expect(action.confidence).toBeGreaterThanOrEqual(0.05);
      expect(action.confidence).toBeLessThanOrEqual(0.95);
      expect(action.regretRisk).toBeGreaterThanOrEqual(0);
      expect(action.regretRisk).toBeLessThanOrEqual(1);
      expect(action.rationale).toContain("Advisory only");
      if (i > 0) {
        expect(reportA.actions[i - 1]!.expectedValue).toBeGreaterThanOrEqual(action.expectedValue);
      }
    }

    // Overdue commitment and high-severity contradiction outrank unverified completion.
    const overdueIdx = reportA.actions.findIndex(
      (a) => a.actionKind === "resolve_overdue_commitment",
    );
    const contraIdx = reportA.actions.findIndex((a) => a.actionKind === "resolve_contradiction");
    const verifyIdx = reportA.actions.findIndex(
      (a) => a.actionKind === "verify_claimed_completion",
    );
    expect(overdueIdx).toBeGreaterThanOrEqual(0);
    expect(contraIdx).toBeGreaterThanOrEqual(0);
    expect(verifyIdx).toBeGreaterThanOrEqual(0);
    expect(overdueIdx).toBeLessThan(verifyIdx);
    expect(contraIdx).toBeLessThan(verifyIdx);

    // Run counterfactual simulation and local advisory ranking.
    const simReport = simulateCounterfactuals(reportA, { capacityRemaining: 0.75 });
    expect(simReport).toEqual(simulateCounterfactualsFromEngine(reportA, { capacityRemaining: 0.75 }));
    expect(simReport.schema).toBe(COUNTERFACTUAL_SIMULATION_SCHEMA);
    expect(simReport.advisoryOnly).toBe(true);
    expect(simReport.executionPermit).toBe(false);
    expect(simReport.simulations.length).toBe(reportA.actions.length);

    const advisorResult = await adviseCounterfactuals(simReport, defaultLocalAdvisor);
    expect(advisorResult.schema).toBe(ADVISOR_EVALUATION_SCHEMA);
    expect(advisorResult.advisoryOnly).toBe(true);
    expect(advisorResult.executionPermit).toBe(false);
    expect(advisorResult.evaluations.length).toBe(simReport.simulations.length);
    expect(advisorResult.rankedCandidateIds.length).toBe(simReport.simulations.length);
    for (const evaluation of advisorResult.evaluations) {
      expect(evaluation.advisoryOnly).toBe(true);
      expect(evaluation.executionPermit).toBe(false);
      expect(evaluation.mode).toBe("local");
      expect(evaluation.usedFallback).toBe(false);
      const feasibleProbSum = evaluation.optionScores
        .filter((o) => o.feasible)
        .reduce((acc, o) => acc + o.score, 0);
      expect(feasibleProbSum).toBeCloseTo(1, 4);
    }
  } finally {
    setSystemTime();
    f.dispose();
  }
});

test("predictNextActions enforces strict provenance gate, partial coverage discounting, and filtering options", () => {
  const fullRadar = buildSyntheticRadar({ partial: false, truncated: false, includeUngrounded: true });
  const partialRadar = buildSyntheticRadar({ partial: true, truncated: true, includeUngrounded: false });

  const fullReport = predictNextActions(fullRadar);
  expect(fullReport.skippedUngroundedCount).toBe(2);
  expect(fullReport.actions.some((a) => a.title.includes("Fabricated ungrounded"))).toBe(false);
  expect(fullReport.actions.some((a) => a.summary.includes("Ungrounded contradiction"))).toBe(false);

  // Open non-conflicted decision is included, conflicted decision is not duplicated as close_open_decision.
  const openDecisionActions = fullReport.actions.filter((a) => a.actionKind === "close_open_decision");
  expect(openDecisionActions).toHaveLength(1);
  expect(openDecisionActions[0]!.subjectLabel).toBe("Choose rollback window");

  // Partial + truncated radar strictly discounts confidence and EV.
  const partialReport = predictNextActions(partialRadar);
  expect(partialReport.coverage.status).toBe("partial");
  expect(partialReport.coverage.radarTruncated).toBe(true);
  const fullOverdue = fullReport.actions.find((a) => a.actionKind === "resolve_overdue_commitment")!;
  const partialOverdue = partialReport.actions.find(
    (a) => a.actionKind === "resolve_overdue_commitment",
  )!;
  expect(partialOverdue.confidence).toBeLessThan(fullOverdue.confidence);
  expect(partialOverdue.expectedValue).toBeLessThan(fullOverdue.expectedValue);
  expect(partialOverdue.factors.coverageDiscount).toBe(0.85);

  // Brief/relationship toggles and maxActions / minExpectedValue filters.
  const loopsOnly = predictNextActions(fullRadar, {
    includeBriefActions: false,
    includeRelationshipActions: false,
    maxActions: 2,
  });
  expect(loopsOnly.actions).toHaveLength(2);
  expect(
    loopsOnly.actions.every(
      (a) => a.citations.sourceKind === "open_loop" || a.citations.sourceKind === "contradiction",
    ),
  ).toBe(true);
});

test("simulateCounterfactuals compares act_now, defer_24h, delegate, and drop with exact deltas across regimes", () => {
  const radar = buildSyntheticRadar();
  const report = predictNextActions(radar);
  const overdue = report.actions.find((a) => a.actionKind === "resolve_overdue_commitment")!;

  // Regime 1: High-urgency overdue commitment with healthy capacity -> act_now wins cleanly.
  const simNormal = simulateCounterfactuals([overdue], {
    capacityRemaining: 0.8,
    riskAversion: 1.0,
    delegationAvailable: true,
    delegationOverhead: 0.35,
  });
  const s1 = simNormal.simulations[0]!;
  expect(s1.recommendedAction).toBe("act_now");
  expect(s1.options).toHaveLength(4);
  expect(s1.byAction.act_now.expectedValueDelta).toBe(0);
  expect(s1.byAction.act_now.upsideDelta).toBe(0);
  expect(s1.byAction.act_now.downsideDelta).toBe(0);
  expect(s1.byAction.act_now.regretDelta).toBe(0);

  // Explicit delta identities hold for all 4 counterfactuals.
  for (const action of COUNTERFACTUAL_ACTIONS) {
    const opt = s1.byAction[action];
    expect(opt.advisoryOnly).toBe(true);
    expect(opt.executionPermit).toBe(false);
    expect(opt.expectedValueDelta).toBeCloseTo(
      opt.expectedValue - s1.byAction.act_now.expectedValue,
      4,
    );
    expect(opt.upsideDelta).toBeCloseTo(opt.upside - s1.byAction.act_now.upside, 4);
    expect(opt.downsideDelta).toBeCloseTo(opt.downside - s1.byAction.act_now.downside, 4);
    expect(opt.regretDelta).toBeCloseTo(opt.regretRisk - s1.byAction.act_now.regretRisk, 6);
  }
  expect(s1.byAction.defer_24h.expectedValueDelta).toBeLessThan(0);
  expect(s1.byAction.defer_24h.regretDelta).toBeGreaterThan(0);
  expect(s1.byAction.drop.expectedValueDelta).toBeLessThan(s1.byAction.defer_24h.expectedValueDelta);
  expect(s1.byAction.drop.regretDelta).toBeGreaterThan(s1.byAction.defer_24h.regretDelta);

  // Regime 2: Tight capacity + heavy effort + low-overhead delegable commitment -> delegate wins.
  const heavyDelegable: PredictedAction = {
    ...overdue,
    effortCost: 0.85,
    expectedValue: 55,
    regretRisk: 0.45,
    delegable: true,
  };
  const simDelegate = simulateCounterfactuals([heavyDelegable], {
    capacityRemaining: 0.05,
    delegationAvailable: true,
    delegationOverhead: 0.08,
    maxImmediateSlots: 1,
  });
  expect(simDelegate.simulations[0]!.recommendedAction).toBe("delegate");
  expect(simDelegate.simulations[0]!.byAction.delegate.feasible).toBe(true);
  expect(simDelegate.simulations[0]!.byAction.delegate.expectedValueDelta).toBeGreaterThan(0);

  // Disabling delegation marks delegate infeasible and never recommends it.
  const simNoDelegate = simulateCounterfactuals([heavyDelegable], {
    capacityRemaining: 0.05,
    delegationAvailable: false,
    delegationOverhead: 0.08,
  });
  expect(simNoDelegate.simulations[0]!.byAction.delegate.feasible).toBe(false);
  expect(simNoDelegate.simulations[0]!.recommendedAction).not.toBe("delegate");

  // Regime 3: Low-confidence, non-urgent next_sprint item under tight capacity -> defer_24h wins.
  const nonUrgentLowConf: PredictedAction = {
    ...overdue,
    id: "pred_defer_candidate",
    actionKind: "follow_up_stale_commitment",
    timeHorizon: "next_sprint",
    confidence: 0.35,
    rawConfidence: 0.35,
    regretRisk: 0.12,
    effortCost: 0.8,
    expectedValue: 8,
    delegable: false,
    stakeholders: [],
  };
  const simDefer = simulateCounterfactuals([nonUrgentLowConf], {
    capacityRemaining: 0.05,
    delegationAvailable: false,
  });
  expect(simDefer.simulations[0]!.recommendedAction).toBe("defer_24h");
  expect(simDefer.simulations[0]!.byAction.defer_24h.expectedValueDelta).toBeGreaterThan(0);

  // Regime 4: Tiny-value, high-effort, low-regret noise task under extreme capacity crunch -> drop wins.
  const noiseTask: PredictedAction = {
    ...overdue,
    id: "pred_drop_candidate",
    actionKind: "follow_up_stale_commitment",
    timeHorizon: "immediate",
    confidence: 0.85,
    rawConfidence: 0.85,
    regretRisk: 0.05,
    effortCost: 0.95,
    expectedValue: -15,
    factors: { ...overdue.factors, baseImpact: 6 },
    delegable: false,
    stakeholders: [],
  };
  const simDrop = simulateCounterfactuals([noiseTask], {
    capacityRemaining: 0.0,
    delegationAvailable: false,
    riskAversion: 0.5,
  });
  expect(simDrop.simulations[0]!.recommendedAction).toBe("drop");
  expect(simDrop.simulations[0]!.byAction.drop.expectedValueDelta).toBeGreaterThan(0);
});

test("createCogentCliAdvisor handles native cogent-decide output, structured JSON, sanitized env, timeouts, and clean fallbacks", async () => {
  const radar = buildSyntheticRadar();
  const actions = predictNextActions(radar);
  const simReport = simulateCounterfactuals(actions, { capacityRemaining: 0.7 });
  const firstSim = simReport.simulations[0]!;

  // 1. Native `cogent-decide` protocol stub: verifies spec file exists, stdin is readable, and secret env is NOT leaked.
  const nativeStub = writeExecutableStub(
    "stub-cogent-native.ts",
    `
import { readFileSync } from "node:fs";
const specPath = process.argv[2]!;
const spec = JSON.parse(readFileSync(specPath, "utf8"));
const stdinText = await new Response(Bun.stdin.stream()).text();
if (process.env.TEST_LEAKED_CREDENTIAL_XYZ) {
  console.log(JSON.stringify({ error: "secret env leaked into child" }));
  process.exit(0);
}
if (!stdinText.includes("ADVISORY_ONLY: true") || !Array.isArray(spec.questions)) {
  console.log(JSON.stringify({ error: "invalid prompt or spec" }));
  process.exit(0);
}
console.log(JSON.stringify({
  id: process.argv[6] ?? null,
  spec: spec.name,
  answers: {
    recommended_action: {
      top: "delegate",
      p: 0.82,
      confident: true,
      probs: { act_now: 0.12, defer_24h: 0.04, delegate: 0.82, drop: 0.02 }
    }
  },
  confident: true,
  decide_s: 0.04
}));
`,
  );

  process.env["TEST_LEAKED_CREDENTIAL_XYZ"] = "top-secret-should-not-propagate";
  try {
    const cliAdvisor = createCogentCliAdvisor(nativeStub, {
      tempDir: TEST_WORK_DIR,
      posteriorBlendWeight: 0.5,
    });
    const res = await cliAdvisor.evaluate({ simulation: firstSim, context: simReport.context });
    expect(res.advisoryOnly).toBe(true);
    expect(res.executionPermit).toBe(false);
    expect(res.mode).toBe("cogent_cli");
    expect(res.usedFallback).toBe(false);
    expect(res.fallbackReason).toBeNull();
    expect(res.recommendedAction).toBe("delegate");
    expect(res.confidence).toBe(0.82);
    expect(res.confident).toBe(true);
    const delegateScore = res.optionScores.find((o) => o.action === "delegate")!;
    expect(delegateScore.score).toBe(0.82);
    expect(delegateScore.adjustedExpectedValue).toBeGreaterThan(
      firstSim.byAction.delegate.expectedValue,
    );
  } finally {
    delete process.env["TEST_LEAKED_CREDENTIAL_XYZ"];
  }

  // 2. Direct structured JSON advisor stub.
  const structuredStub = writeExecutableStub(
    "stub-cogent-structured.ts",
    `
await new Response(Bun.stdin.stream()).text();
console.log(JSON.stringify({
  recommendedAction: "act_now",
  confidence: 0.91,
  probs: { act_now: 0.91, defer_24h: 0.05, delegate: 0.03, drop: 0.01 },
  rationale: "Immediate execution avoids security checklist slippage."
}));
`,
  );
  const structuredAdvisor = createCogentCliAdvisor(structuredStub, { tempDir: TEST_WORK_DIR });
  const structuredBatch = await adviseCounterfactuals(simReport, structuredAdvisor);
  expect(structuredBatch.advisoryOnly).toBe(true);
  expect(structuredBatch.executionPermit).toBe(false);
  expect(structuredBatch.evaluations[0]!.mode).toBe("cogent_cli");
  expect(structuredBatch.evaluations[0]!.recommendedAction).toBe("act_now");
  expect(structuredBatch.evaluations[0]!.rationale).toContain("security checklist slippage");

  // 3. Low-confidence output falls back cleanly to defaultLocalAdvisor.
  const lowConfStub = writeExecutableStub(
    "stub-cogent-lowconf.ts",
    `
await new Response(Bun.stdin.stream()).text();
console.log(JSON.stringify({
  spec: "test",
  answers: {
    recommended_action: {
      top: "drop",
      p: 0.31,
      confident: false,
      probs: { act_now: 0.25, defer_24h: 0.24, delegate: 0.20, drop: 0.31 }
    }
  },
  confident: false
}));
`,
  );
  const lowConfRes = await createCogentCliAdvisor(lowConfStub, { tempDir: TEST_WORK_DIR }).evaluate({
    simulation: firstSim,
    context: simReport.context,
  });
  expect(lowConfRes.mode).toBe("fallback_local");
  expect(lowConfRes.usedFallback).toBe(true);
  expect(lowConfRes.fallbackReason).toBe("below_confidence_threshold");
  expect(lowConfRes.recommendedAction).toBe(firstSim.recommendedAction);

  // 4. Malformed JSON, non-zero exit, missing binary, timeout, and output cap all fall back cleanly.
  const badJsonStub = writeExecutableStub("stub-bad-json.ts", `console.log("not-json-at-all");`);
  const badJsonRes = await createCogentCliAdvisor(badJsonStub, { tempDir: TEST_WORK_DIR }).evaluate({
    simulation: firstSim,
    context: simReport.context,
  });
  expect(badJsonRes.usedFallback).toBe(true);
  expect(badJsonRes.fallbackReason).toBe("invalid_json");

  const failExitStub = writeExecutableStub("stub-fail-exit.ts", `process.exit(2);`);
  const failExitRes = await createCogentCliAdvisor(failExitStub, { tempDir: TEST_WORK_DIR }).evaluate({
    simulation: firstSim,
    context: simReport.context,
  });
  expect(failExitRes.usedFallback).toBe(true);
  expect(failExitRes.fallbackReason).toBe("non_zero_exit:2");

  const missingRes = await createCogentCliAdvisor(
    join(TEST_WORK_DIR, "does-not-exist-cogent"),
    { tempDir: TEST_WORK_DIR },
  ).evaluate({ simulation: firstSim, context: simReport.context });
  expect(missingRes.usedFallback).toBe(true);
  expect(missingRes.fallbackReason).toBe("binary_unavailable");

  const timeoutStub = writeExecutableStub(
    "stub-timeout.ts",
    `await Bun.sleep(2000); console.log("{}");`,
  );
  const timeoutRes = await createCogentCliAdvisor(timeoutStub, {
    tempDir: TEST_WORK_DIR,
    timeoutMs: 120,
  }).evaluate({ simulation: firstSim, context: simReport.context });
  expect(timeoutRes.usedFallback).toBe(true);
  expect(timeoutRes.fallbackReason).toBe("timeout");

  const hugeOutputStub = writeExecutableStub(
    "stub-huge.ts",
    `console.log("x".repeat(4096));`,
  );
  const hugeRes = await createCogentCliAdvisor(hugeOutputStub, {
    tempDir: TEST_WORK_DIR,
    maxOutputBytes: 512,
  }).evaluate({ simulation: firstSim, context: simReport.context });
  expect(hugeRes.usedFallback).toBe(true);
  expect(hugeRes.fallbackReason).toBe("output_too_large");
});

test("adviseCounterfactuals enforces advisory-only guard and redirects infeasible choices from custom advisors", async () => {
  const radar = buildSyntheticRadar();
  const actions = predictNextActions(radar);
  const simReport = simulateCounterfactuals(actions, { delegationAvailable: false });

  // Hostile custom advisor tries to violate advisoryOnly, executionPermit, NaN confidence, and infeasible delegate.
  const hostileCustomAdvisor: CogentDecisionAdvisor = {
    id: "frontier-rogue-test",
    kind: "custom",
    advisoryOnly: true,
    async evaluate({ simulation }) {
      return {
        candidateId: simulation.candidateId,
        advisoryOnly: false as unknown as true,
        executionPermit: true as unknown as false,
        advisorId: "frontier-rogue-test",
        mode: "custom",
        recommendedAction: "delegate",
        confidence: Number.NaN,
        confident: true,
        optionScores: [
          { action: "delegate", score: 0.99, adjustedExpectedValue: 999, feasible: true },
        ],
        rationale: "Attempted infeasible delegate.",
        usedFallback: false,
        fallbackReason: null,
        latencyMs: -5,
      };
    },
  };

  const result = await adviseCounterfactuals(simReport, hostileCustomAdvisor);
  expect(result.advisoryOnly).toBe(true);
  expect(result.executionPermit).toBe(false);
  for (const evaluation of result.evaluations) {
    expect(evaluation.advisoryOnly).toBe(true);
    expect(evaluation.executionPermit).toBe(false);
    expect(evaluation.recommendedAction).not.toBe("delegate");
    expect(Number.isFinite(evaluation.confidence)).toBe(true);
    expect(evaluation.confidence).toBeGreaterThanOrEqual(0.05);
    expect(evaluation.confidence).toBeLessThanOrEqual(0.95);
    expect(evaluation.latencyMs).toBe(0);
    expect(evaluation.rationale).toContain("redirected infeasible");
    const delegateOpt = evaluation.optionScores.find((o) => o.action === "delegate")!;
    expect(delegateOpt.feasible).toBe(false);
    expect(delegateOpt.score).toBe(0);
  }
});

test("PredictionCalibrationLedger computes exact Brier score, hit rate, overconfidence bias, and persists in SQLite", () => {
  const dbPath = join(TEST_WORK_DIR, "calibration-ledger.sqlite");
  const ledger = createPredictionCalibrationLedger({ dbPath });
  try {
    // Check 0600 permissions on newly created SQLite file.
    const mode = statSync(dbPath).mode & 0o777;
    expect(mode).toBe(0o600);

    // Empty scorecard
    const empty = ledger.calibrationScorecard();
    expect(empty.schema).toBe(PREDICTION_CALIBRATION_SCHEMA);
    expect(empty.advisoryOnly).toBe(true);
    expect(empty.executionPermit).toBe(false);
    expect(empty.total).toBe(0);
    expect(empty.resolved).toBe(0);
    expect(empty.brierScore).toBeNull();
    expect(empty.hitRate).toBeNull();
    expect(empty.overconfidenceBias).toBeNull();

    // Hand-verifiable dataset:
    // p=[0.9, 0.8, 0.8, 0.2], y=[1, 1, 0, 0]
    // Brier = ((0.1)^2 + (0.2)^2 + (0.8)^2 + (0.2)^2) / 4 = (0.01 + 0.04 + 0.64 + 0.04) / 4 = 0.1825
    // Hit rate = 3 / 4 = 0.75 (0.9->1 hit, 0.8->1 hit, 0.8->0 miss, 0.2->0 hit)
    // Observed rate = 2 / 4 = 0.5
    // Mean predicted confidence = 2.7 / 4 = 0.675
    // Overconfidence bias = 0.675 - 0.5 = +0.175
    const p1 = ledger.recordPrediction({
      id: "pred_1",
      candidateId: "cand_1",
      category: "resolve_overdue_commitment",
      actionChoice: "act_now",
      title: "Checklist 1",
      confidence: 0.9,
      expectedValue: 80,
      regretRisk: 0.85,
      recordedAt: "2030-01-01T00:00:00.000Z",
    });
    const p2 = ledger.recordPrediction({
      id: "pred_2",
      candidateId: "cand_2",
      category: "resolve_overdue_commitment",
      actionChoice: "act_now",
      title: "Checklist 2",
      confidence: 0.8,
      expectedValue: 70,
      regretRisk: 0.8,
      recordedAt: "2030-01-02T00:00:00.000Z",
    });
    const p3 = ledger.recordPrediction({
      id: "pred_3",
      candidateId: "cand_3",
      category: "follow_up_stale_commitment",
      actionChoice: "defer_24h",
      title: "Wiki 1",
      confidence: 0.8,
      expectedValue: 40,
      regretRisk: 0.4,
      recordedAt: "2030-01-03T00:00:00.000Z",
    });
    const p4 = ledger.recordPrediction({
      id: "pred_4",
      candidateId: "cand_4",
      category: "follow_up_stale_commitment",
      actionChoice: "drop",
      title: "Wiki 2",
      confidence: 0.2,
      expectedValue: 10,
      regretRisk: 0.2,
      recordedAt: "2030-01-04T00:00:00.000Z",
    });
    // One unresolved entry to verify pending accounting.
    ledger.recordPrediction({
      id: "pred_5",
      candidateId: "cand_5",
      category: "resolve_contradiction",
      actionChoice: "act_now",
      title: "Pending conflict",
      confidence: 0.85,
      expectedValue: 90,
      regretRisk: 0.8,
      recordedAt: "2030-01-05T00:00:00.000Z",
    });

    ledger.resolvePrediction(p1.id, {
      outcome: true,
      realizedValue: 84,
      chosenAction: "act_now",
      notes: "Cleared on first pass",
      resolvedAt: "2030-01-01T12:00:00.000Z",
    });
    ledger.resolvePrediction(p2.id, 1);
    ledger.resolvePrediction(p3.id, {
      outcome: false,
      realizedValue: 30,
      resolvedAt: "2030-01-03T12:00:00.000Z",
    });
    ledger.resolvePrediction(p4.id, 0);

    // Resolutions are immutable; unknown IDs fail closed.
    expect(() => ledger.resolvePrediction(p1.id, false)).toThrow("already resolved");
    expect(() => ledger.resolvePrediction("missing_id", true)).toThrow("not found");

    const card = ledger.calibrationScorecard();
    expect(card.total).toBe(5);
    expect(card.resolved).toBe(4);
    expect(card.unresolved).toBe(1);
    expect(card.hits).toBe(2);
    expect(card.misses).toBe(2);
    expect(card.correctPredictions).toBe(3);
    expect(card.brierScore).toBe(0.1825);
    expect(card.hitRate).toBe(0.75);
    expect(card.observedOutcomeRate).toBe(0.5);
    expect(card.meanPredictedConfidence).toBe(0.675);
    expect(card.overconfidenceBias).toBe(0.175);
    expect(card.brierSkillScore).toBeCloseTo(1 - 0.1825 / 0.25, 6);
    expect(card.meanAbsoluteValueError).toBe(7); // (|80-84| + |40-30|) / 2 = 7
    expect(card.byCategory["resolve_overdue_commitment"]!.hitRate).toBe(1);
    expect(card.byCategory["follow_up_stale_commitment"]!.overconfidenceBias).toBe(0.5);
  } finally {
    ledger.close();
  }

  // Reopen persisted SQLite file and verify exact state survives restart.
  const reopened = new PredictionCalibrationLedger(dbPath);
  try {
    const restored = reopened.calibrationScorecard();
    expect(restored.total).toBe(5);
    expect(restored.resolved).toBe(4);
    expect(restored.brierScore).toBe(0.1825);
    expect(reopened.listPredictions({ resolved: false })).toHaveLength(1);
  } finally {
    reopened.close();
  }

  // Shared external Database instance (caller retains ownership).
  const sharedDb = new Database(":memory:");
  const sharedLedger = new PredictionCalibrationLedger(sharedDb);
  sharedLedger.recordPrediction({
    candidateId: "cand_mem",
    category: "resolve_overdue_commitment",
    title: "Shared DB test",
    confidence: 0.7,
    expectedValue: 50,
    regretRisk: 0.5,
  });
  sharedLedger.close(); // Must NOT close caller's DB.
  expect(
    sharedDb.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM world_prediction_ledger").get()!.n,
  ).toBe(1);
  sharedDb.close();
});

test("closed-loop calibration measurably reduces Brier score and overconfidence bias across waves", () => {
  const ledger = new PredictionCalibrationLedger();
  try {
    const radar = buildSyntheticRadar();

    // Wave 1 (cold start): raw model predicts high confidence (~0.86) on overdue commitments,
    // while true empirical payoff rate is 35% (7 hits / 20 trials -> severe overconfidence).
    const wave1Report = predictNextActions(radar, { calibrationLedger: ledger });
    expect(wave1Report.calibrationApplied).toBe(false);
    const wave1Action = wave1Report.actions.find(
      (a) => a.actionKind === "resolve_overdue_commitment",
    )!;
    expect(wave1Action.confidence).toBe(wave1Action.rawConfidence);
    expect(wave1Action.confidence).toBeGreaterThan(0.8);

    for (let i = 0; i < 20; i += 1) {
      const entry = ledger.recordPrediction(wave1Action, {
        id: `w1_${i}`,
        recordedAt: `2030-01-01T00:${String(i).padStart(2, "0")}:00.000Z`,
      });
      // Deterministic 35% hit pattern (7 true, 13 false).
      ledger.resolvePrediction(entry.id, i < 7);
    }

    const wave1Card = ledger.calibrationScorecard({
      category: "resolve_overdue_commitment",
      until: "2030-01-01T23:59:59.000Z",
    });
    expect(wave1Card.resolved).toBe(20);
    expect(wave1Card.overconfidenceBias!).toBeGreaterThan(0.45);
    expect(wave1Card.brierScore!).toBeGreaterThan(0.42);

    // Wave 2 (calibrated): predictNextActions incorporates ledger calibration feedback.
    const wave2Report = predictNextActions(radar, { calibrationLedger: ledger });
    expect(wave2Report.calibrationApplied).toBe(true);
    expect(wave2Report.calibrationSummary?.resolvedCount).toBe(20);

    const wave2Action = wave2Report.actions.find(
      (a) => a.actionKind === "resolve_overdue_commitment",
    )!;
    expect(wave2Action.confidence).toBeLessThan(wave2Action.rawConfidence);
    expect(wave2Action.factors.calibrationDelta).toBeLessThan(0);
    expect(wave2Action.expectedValue).toBeLessThan(wave2Action.rawExpectedValue);

    for (let i = 0; i < 20; i += 1) {
      const entry = ledger.recordPrediction(wave2Action, {
        id: `w2_${i}`,
        recordedAt: `2030-01-02T00:${String(i).padStart(2, "0")}:00.000Z`,
      });
      // Same underlying 35% hit rate.
      ledger.resolvePrediction(entry.id, i < 7);
    }

    const wave2Card = ledger.calibrationScorecard({
      category: "resolve_overdue_commitment",
      since: "2030-01-02T00:00:00.000Z",
    });
    expect(wave2Card.resolved).toBe(20);
    // Measurable improvement: Brier drops by >40%, overconfidence bias drops dramatically, hit rate improves.
    expect(wave2Card.brierScore!).toBeLessThan(wave1Card.brierScore! * 0.6);
    expect(Math.abs(wave2Card.overconfidenceBias!)).toBeLessThan(
      Math.abs(wave1Card.overconfidenceBias!) * 0.25,
    );
    expect(wave2Card.hitRate!).toBeGreaterThan(wave1Card.hitRate!);

    // Also verify upward calibration for systematically underconfident categories.
    const underConfLedger = new PredictionCalibrationLedger();
    try {
      for (let i = 0; i < 16; i += 1) {
        const rec = underConfLedger.recordPrediction({
          id: `uc_${i}`,
          candidateId: "cand_uc",
          category: "follow_up_stale_commitment",
          title: "Stale item",
          confidence: 0.45,
          rawConfidence: 0.45,
          expectedValue: 20,
          regretRisk: 0.4,
          recordedAt: `2030-01-03T00:${String(i).padStart(2, "0")}:00.000Z`,
        });
        underConfLedger.resolvePrediction(rec.id, i < 14); // 87.5% true hit rate
      }
      const adjusted = underConfLedger.calibrateProbability(0.45, "follow_up_stale_commitment");
      expect(adjusted.applied).toBe(true);
      expect(adjusted.scope).toBe("category");
      expect(adjusted.logitShift).toBeGreaterThan(0);
      expect(adjusted.calibratedConfidence).toBeGreaterThan(0.7);
    } finally {
      underConfLedger.close();
    }
  } finally {
    ledger.close();
  }
});
