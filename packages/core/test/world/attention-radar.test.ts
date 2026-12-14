import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { join } from "node:path";
import {
  addAgent,
  authenticate,
  OWNER,
  OWNER_AGENT_GRANT,
  revokeAgent,
  setGrant,
} from "../../src/agents";
import { applyCanonWrite } from "../../src/canon/apply";
import { worldCanonTarget } from "../../src/canon/world-materialization";
import { getClaim } from "../../src/claims/store";
import { withWorldRegistry } from "../../src/contracts/world-vocabulary";
import { runBackfill } from "../../src/ingest/run";
import { writeRailCursor } from "../../src/ledger/checkpoints";
import { accept } from "../../src/ledger/ledger";
import { purgeEvents } from "../../src/ledger/purge";
import { revokeSourceGrant } from "../../src/ledger/source-grants";
import { serveCorrect } from "../../src/serving/correct";
import { packetTokens } from "../../src/serving/packet-tokenizer";
import { createRedactor } from "../../src/serving/redact";
import { ServeError } from "../../src/serving/types";
import { ulid } from "../../src/util/ulid";
import {
  PROACTIVE_RADAR_SCHEMA,
  activeWorldOps,
  readProactiveRadar,
  readRelationshipBrief,
  readSituationBrief,
  serveWorldView,
  worldRegistryForProfile,
} from "@kizuki/core/world";
import { worldDependencies, worldDependenciesCurrent } from "../../src/world/dependencies";
import { collectReadFrames } from "../../src/world/pipeline/frame";
import { withUnissuedWorldReferences, worldNamespace } from "../../src/world/references";
import { budget } from "../canon/helpers";
import { connector } from "../connections-helpers";
import { validEvent } from "../fixtures";
import { EMPTY_SUMMARY_MODEL, completeEmptyWorldSummaries } from "../helpers/world-consolidation";
import { cardFixture } from "./card-fixture";

setDefaultTimeout(120_000);

const WHEN = { valid: { kind: "all" }, knownAt: { kind: "current" } } as const;
const literal = (value: string) => ({ kind: "literal" as const, value });
const vocabulary = (id: string) => ({ kind: "vocabulary" as const, ref: { kind: "vocabulary" as const, id } });
const subjectRef = (f: Awaited<ReturnType<typeof cardFixture>>, id: string) => ({
  kind: "subject" as const,
  ref: f.ref(id),
});

async function completeBackfill(f: Awaited<ReturnType<typeof cardFixture>>): Promise<void> {
  const capture = connector(async () => ({ display: "radar-fixture" }));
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

test("proactive radar surfaces overdue/unfollowed commitments, conflicting decisions, and compact briefs with full provenance", async () => {
  setSystemTime(new Date("2030-01-10T12:00:00.000Z"));
  const f = await cardFixture(undefined, { model: EMPTY_SUMMARY_MODEL });
  try {
    // Seed authorized people Ada and Ben with roles and relationship.
    await f.write("world.kind", vocabulary("world/person"), { subject: "person:ada" });
    await f.write("person.label", literal("Ada Lovelace"), { subject: "person:ada" });
    await f.write("person.role", literal("Principal Engineer"), { subject: "person:ada" });
    await f.write("world.kind", vocabulary("world/person"), { subject: "person:ben" });
    await f.write("person.label", literal("Ben Rivera"), { subject: "person:ben" });
    await f.write("person.role", literal("Release Lead"), { subject: "person:ben" });
    await f.write("relationship.with", subjectRef(f, "person:ben"), { subject: "person:ada" });

    // Seed Situation with explicit objective, blocker, participants, and diverse commitments + decisions.
    await f.write("world.kind", vocabulary("world/situation"), { subject: "situation:launch" });
    await f.write("situation.label", literal("Q1 Launch Readiness"), { subject: "situation:launch" });
    await f.write("situation.objective", literal("Ship verified Q1 release"), { subject: "situation:launch" });
    await f.write("situation.blocker", literal("Pending final security sign-off"), { subject: "situation:launch" });
    await f.write("situation.participant", subjectRef(f, "person:ada"), { subject: "situation:launch" });
    await f.write("situation.participant", subjectRef(f, "person:ben"), { subject: "situation:launch" });
    await f.write("situation.commitment", literal("Send external release notes"), {
      subject: "situation:launch",
      from: "2029-12-20T00:00:00Z",
    });

    // Commitments:
    // 1. Overdue open commitment (Ada -> Ben)
    await f.write("world.kind", vocabulary("world/commitment"), { subject: "commitment:checklist" });
    await f.write("commitment.label", literal("Finish release checklist"), { subject: "commitment:checklist" });
    await f.write("commitment.debtor", subjectRef(f, "person:ada"), { subject: "commitment:checklist" });
    await f.write("commitment.creditor", subjectRef(f, "person:ben"), { subject: "commitment:checklist" });
    await f.write("commitment.due", literal("2030-01-05"), { subject: "commitment:checklist" });
    await f.write("commitment.status", vocabulary("commitment/open"), { subject: "commitment:checklist" });
    await f.write("situation.has_commitment", subjectRef(f, "commitment:checklist"), { subject: "situation:launch" });

    // 2. Non-overdue self-reported done -> unverified_completion
    await f.write("world.kind", vocabulary("world/commitment"), { subject: "commitment:docs" });
    await f.write("commitment.label", literal("Publish migration guide"), { subject: "commitment:docs" });
    await f.write("commitment.debtor", subjectRef(f, "person:ben"), { subject: "commitment:docs" });
    await f.write("commitment.due", literal("2030-01-20"), { subject: "commitment:docs" });
    await f.write("commitment.status", vocabulary("commitment/done"), { subject: "commitment:docs" });
    await f.write("situation.has_commitment", subjectRef(f, "commitment:docs"), { subject: "situation:launch" });

    // 3. Due soon (2 days away)
    await f.write("world.kind", vocabulary("world/commitment"), { subject: "commitment:bench" });
    await f.write("commitment.label", literal("Run latency benchmarks"), { subject: "commitment:bench" });
    await f.write("commitment.due", literal("2030-01-12"), { subject: "commitment:bench" });
    await f.write("commitment.status", vocabulary("commitment/open"), { subject: "commitment:bench" });
    await f.write("situation.has_commitment", subjectRef(f, "commitment:bench"), { subject: "situation:launch" });

    // 4. Far-future scheduled open (should stay out of openLoops by default, remain in SituationBrief)
    await f.write("world.kind", vocabulary("world/commitment"), { subject: "commitment:q2" });
    await f.write("commitment.label", literal("Draft Q2 roadmap"), { subject: "commitment:q2" });
    await f.write("commitment.due", literal("2030-02-20"), { subject: "commitment:q2" });
    await f.write("commitment.status", vocabulary("commitment/open"), { subject: "commitment:q2" });
    await f.write("situation.has_commitment", subjectRef(f, "commitment:q2"), { subject: "situation:launch" });

    // 5. Conflicting due dates (overdue must stay "unknown" AND contradiction emitted)
    await f.write("world.kind", vocabulary("world/commitment"), { subject: "commitment:dates" });
    await f.write("commitment.label", literal("Finalize pricing sheet"), { subject: "commitment:dates" });
    await f.write("commitment.due", literal("2030-01-04"), { subject: "commitment:dates", holder: "person:ada" });
    await f.write("commitment.due", literal("2030-01-08"), { subject: "commitment:dates", holder: "person:ben" });
    await f.write("commitment.status", vocabulary("commitment/open"), { subject: "commitment:dates" });
    await f.write("situation.has_commitment", subjectRef(f, "commitment:dates"), { subject: "situation:launch" });

    // 6. Dropped commitment (excluded from openLoops)
    await f.write("world.kind", vocabulary("world/commitment"), { subject: "commitment:dropped" });
    await f.write("commitment.label", literal("Legacy export shim"), { subject: "commitment:dropped" });
    await f.write("commitment.due", literal("2030-01-01"), { subject: "commitment:dropped" });
    await f.write("commitment.status", vocabulary("commitment/dropped"), { subject: "commitment:dropped" });
    await f.write("situation.has_commitment", subjectRef(f, "commitment:dropped"), { subject: "situation:launch" });

    // Decisions:
    // 1. Conflicting active decision (overlapping decided vs reversed)
    await f.write("world.kind", vocabulary("world/decision"), { subject: "decision:storage" });
    await f.write("decision.label", literal("Adopt columnar storage"), { subject: "decision:storage" });
    await f.write("decision.status", vocabulary("decision/decided"), { subject: "decision:storage" });
    await f.write("decision.status", vocabulary("decision/reversed"), { subject: "decision:storage" });
    await f.write("situation.has_decision", subjectRef(f, "decision:storage"), { subject: "situation:launch" });

    // 2. Clean non-overlapping historical decision (open -> decided): MUST NOT conflict!
    await f.write("world.kind", vocabulary("world/decision"), { subject: "decision:history" });
    await f.write("decision.label", literal("Use strict CI checks"), { subject: "decision:history" });
    await f.write("decision.status", vocabulary("decision/open"), {
      subject: "decision:history",
      from: "2029-01-01T00:00:00Z",
      until: "2029-06-01T00:00:00Z",
    });
    await f.write("decision.status", vocabulary("decision/decided"), {
      subject: "decision:history",
      from: "2029-06-01T00:00:00Z",
      until: null,
    });
    await f.write("situation.has_decision", subjectRef(f, "decision:history"), { subject: "situation:launch" });

    // 3. Reversed decision required by situation -> decision_dependency_conflict
    await f.write("world.kind", vocabulary("world/decision"), { subject: "decision:api-freeze" });
    await f.write("decision.label", literal("Freeze v1 API"), { subject: "decision:api-freeze" });
    await f.write("decision.status", vocabulary("decision/reversed"), { subject: "decision:api-freeze" });
    await f.write("situation.has_decision", subjectRef(f, "decision:api-freeze"), { subject: "situation:launch" });
    await f.write("situation.requires", subjectRef(f, "decision:api-freeze"), { subject: "situation:launch" });

    // Separate speaker attributions on Ada (never invented as agreedDeadline).
    await f.write("situation.commitment", literal("Friday release"), {
      subject: "situation:launch",
      speaker: "person:ada",
      mode: "quoted",
      context: ["person:ada"],
    });
    await f.write("situation.commitment", literal("Thursday release"), {
      subject: "situation:launch",
      speaker: "person:ben",
      mode: "quoted",
      context: ["person:ada"],
    });

    await completeBackfill(f);

    const report = withWorldRegistry(worldRegistryForProfile("frontier"), () =>
      f.db.transaction(() => {
        const ns = worldNamespace(f.db, OWNER);
        return readProactiveRadar(
          { ctx: f.ctx, ns, registry: activeWorldOps() },
          { kind: "all" },
          { now: "2030-01-10T12:00:00.000Z", budgetTokens: 12000 },
        );
      }).immediate(),
    );

    expect(report.schema).toBe(PROACTIVE_RADAR_SCHEMA);
    expect(report.profile).toBe("frontier");
    expect(report.truncated).toBe(false);
    expect(report.tokens).toBeLessThanOrEqual(report.budgetTokens);

    // Open loops: overdue, unverified_completion, due_soon, conflicting-due unfollowed, stale stated commitment.
    const byLabel = new Map(report.openLoops.map((item) => [item.label, item]));
    expect(byLabel.get("Finish release checklist")).toMatchObject({
      kind: "overdue_commitment",
      urgency: "high",
      overdue: true,
      dueState: "exact_overdue",
      hasExplicitObjective: true,
    });
    expect(byLabel.get("Finish release checklist")!.debtors.map((p) => p.label)).toEqual(["Ada Lovelace"]);
    expect(byLabel.get("Finish release checklist")!.creditors.map((p) => p.label)).toEqual(["Ben Rivera"]);
    expect(byLabel.get("Publish migration guide")).toMatchObject({
      kind: "unverified_completion",
      status: "claimed_done",
      urgency: "medium",
    });
    expect(byLabel.get("Run latency benchmarks")).toMatchObject({
      kind: "due_soon_commitment",
      overdue: false,
      dueState: "exact_due_soon",
      daysUntilDue: 2,
    });
    expect(byLabel.get("Finalize pricing sheet")).toMatchObject({
      kind: "unfollowed_commitment",
      overdue: "unknown",
      dueState: "conflicting",
      dueValues: ["2030-01-04", "2030-01-08"],
    });
    expect(byLabel.get("Send external release notes")).toMatchObject({
      kind: "unfollowed_commitment",
      origin: "stated_commitment",
      stale: true,
      overdue: "unknown",
    });
    // Far-future scheduled and dropped commitments are excluded from default openLoops.
    expect(byLabel.has("Draft Q2 roadmap")).toBe(false);
    expect(byLabel.has("Legacy export shim")).toBe(false);
    expect(report.openLoops[0]!.label).toBe("Finish release checklist");

    // Contradictions: conflicting decision status, required reversed decision, conflicting commitment due dates.
    // Clean historical decision ("Use strict CI checks") must NOT appear as a contradiction.
    expect(report.contradictions.some((c) => c.subjectLabel === "Use strict CI checks")).toBe(false);
    expect(
      report.contradictions.find((c) => c.kind === "decision_status_conflict" && c.subjectLabel === "Adopt columnar storage"),
    ).toMatchObject({
      severity: "high",
      conflictingValues: ["decided", "reversed"],
    });
    expect(
      report.contradictions.find((c) => c.kind === "decision_dependency_conflict" && c.subjectLabel === "Freeze v1 API"),
    ).toMatchObject({
      severity: "high",
      conflictingValues: ["situation.requires", "decision/reversed"],
    });
    expect(
      report.contradictions.find((c) => c.kind === "commitment_due_conflict" && c.subjectLabel === "Finalize pricing sheet"),
    ).toMatchObject({
      severity: "medium",
      conflictingValues: ["2030-01-04", "2030-01-08"],
    });

    // Situation brief captures objective, blocker, participants, open commitments (including future Q2), and active decisions.
    expect(report.situationBriefs).toHaveLength(1);
    const sitBrief = report.situationBriefs[0]!;
    expect(sitBrief.label).toBe("Q1 Launch Readiness");
    expect(sitBrief.objective?.text).toBe("Ship verified Q1 release");
    expect(sitBrief.blocker?.text).toBe("Pending final security sign-off");
    expect(sitBrief.participants.map((p) => p.label)).toEqual(["Ada Lovelace", "Ben Rivera"]);
    expect(sitBrief.openCommitments.some((c) => c.label === "Draft Q2 roadmap")).toBe(true);
    expect(sitBrief.activeDecisions.some((d) => d.label === "Use strict CI checks" && d.status === "decided" && !d.conflicted)).toBe(true);
    expect(sitBrief.activeDecisions.some((d) => d.label === "Adopt columnar storage" && d.conflicted)).toBe(true);

    // Relationship briefs link roles, relationships, active commitments, shared situations, and preserve agreedDeadline: null.
    const adaBrief = report.relationshipBriefs.find((b) => b.label === "Ada Lovelace")!;
    expect(adaBrief.roles.map((r) => r.text)).toEqual(["Principal Engineer"]);
    expect(adaBrief.relationships.map((r) => ({ targetLabel: r.targetLabel, polarity: r.polarity }))).toEqual([
      { targetLabel: "Ben Rivera", polarity: "positive" },
    ]);
    expect(adaBrief.activeCommitments).toMatchObject([
      { role: "debtor", label: "Finish release checklist", overdue: true },
    ]);
    expect(adaBrief.sharedSituations.map((s) => s.label)).toEqual(["Q1 Launch Readiness"]);
    expect(adaBrief.agreedDeadline).toBeNull();
    expect(adaBrief.openLoopCount).toBe(1);

    const benBrief = report.relationshipBriefs.find((b) => b.label === "Ben Rivera")!;
    expect(benBrief.relationships.map((r) => ({
      targetToken: r.targetRef.token,
      targetLabel: r.targetLabel,
      polarity: r.polarity,
    }))).toEqual([
      { targetToken: adaBrief.personRef.token, targetLabel: "Ada Lovelace", polarity: "positive" },
    ]);
    expect(benBrief.activeCommitments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "creditor", label: "Finish release checklist" }),
        expect.objectContaining({ role: "debtor", label: "Publish migration guide" }),
      ]),
    );

    // Every surfaced item carries non-empty provenance citations that round-trip through `evidence` op!
    for (const item of [...report.openLoops, ...report.contradictions, ...report.situationBriefs, ...report.relationshipBriefs]) {
      expect(item.provenance.length).toBeGreaterThan(0);
    }
    const sampleEvidence = report.openLoops[0]!.provenance[0]!;
    const quoted = serveWorldView(f.ctx, { operation: "evidence", evidence: sampleEvidence, ...WHEN });
    expect(quoted.data).toMatchObject({ result: { status: "current", data: { schema: "kizuki.world-evidence/v1" } } });
    expect(quoted.quoted.length).toBeGreaterThan(0);

    // Summary counts match included items exactly.
    expect(report.summary).toEqual({
      overdueCount: 1,
      unverifiedCompletionCount: 1,
      dueSoonCount: 1,
      unfollowedCount: 2,
      contradictionCount: 3,
      highSeverityContradictionCount: 2,
      situationBriefCount: 1,
      relationshipBriefCount: 2,
    });

    // Focused helpers readSituationBrief & readRelationshipBrief match.
    const focused = f.db.transaction(() => {
      const ns = worldNamespace(f.db, OWNER);
      const frame = { ctx: f.ctx, ns, registry: activeWorldOps() };
      return {
        sit: readSituationBrief(frame, sitBrief.situationRef, { kind: "all" }, { now: "2030-01-10T12:00:00.000Z" }),
        ada: readRelationshipBrief(frame, adaBrief.personRef, { kind: "all" }, { now: "2030-01-10T12:00:00.000Z" }),
      };
    }).immediate();
    expect(focused.sit?.brief.label).toBe("Q1 Launch Readiness");
    expect(focused.sit?.openLoops.length).toBe(5);
    expect(focused.ada?.brief.label).toBe("Ada Lovelace");
    expect(focused.ada?.brief.activeCommitments).toHaveLength(1);

    // Owner confirms overdue commitment done -> immediately clears from openLoops.
    const checklistClaims = f.db
      .query<{ claim_id: string }, []>("SELECT claim_id FROM claim_v2_semantics WHERE subject_id='commitment:checklist'")
      .all()
      .map((row) => getClaim(f.db, row.claim_id)!);
    applyCanonWrite({ db: f.db, vault_path: f.ctx.vaultPath }, checklistClaims, worldCanonTarget(f.db, checklistClaims[0]!.claim_id), {
      writer: "loop",
      budget: budget(),
    });
    const checklistOpenLoop = byLabel.get("Finish release checklist")!;
    const statusClaim = checklistOpenLoop.claims.find((claimRef) => {
      const found = serveWorldView(f.ctx, {
        operation: "situation",
        situation: sitBrief.situationRef,
        card: "kizuki.situation-card/v2",
        ...WHEN,
      }).data;
      if (!("result" in found) || !("data" in found.result) || found.result.data.schema !== "kizuki.situation-card/v2") return false;
      const entry = found.result.data.commitments.find((c) => c.commitment.token === checklistOpenLoop.commitmentRef.token);
      return entry?.statusBasis.some((ref) => ref.token === claimRef.token) ?? false;
    })!;
    await serveCorrect(f.ctx, {
      statement: "The checklist is complete.",
      target: { world_claim: statusClaim },
      mode: "replace_object",
      object: { kind: "vocabulary", id: "commitment/done" },
    });
    await completeEmptyWorldSummaries(f.db, f.ctx.vaultPath);

    const afterDone = f.db.transaction(() => {
      const ns = worldNamespace(f.db, OWNER);
      return readProactiveRadar(
        { ctx: f.ctx, ns, registry: activeWorldOps() },
        { kind: "all" },
        { now: "2030-01-10T12:00:00.000Z", budgetTokens: 12000 },
      );
    }).immediate();
    expect(afterDone.openLoops.some((item) => item.label === "Finish release checklist")).toBe(false);
    expect(afterDone.summary.overdueCount).toBe(0);
  } finally {
    f.dispose();
    setSystemTime();
  }
});

test("radar enforces indivisible token budgets, query prioritization, and positive-vs-negative decision conflicts", async () => {
  setSystemTime(new Date("2030-01-10T12:00:00.000Z"));
  const f = await cardFixture(undefined, { model: EMPTY_SUMMARY_MODEL });
  try {
    await f.write("world.kind", vocabulary("world/situation"), { subject: "situation:alpha" });
    await f.write("situation.label", literal("Alpha Migration"), { subject: "situation:alpha" });
    await f.write("situation.objective", literal("Migrate alpha cluster"), { subject: "situation:alpha" });
    await f.write("world.kind", vocabulary("world/decision"), { subject: "decision:alpha" });
    await f.write("decision.label", literal("Cut over alpha traffic"), { subject: "decision:alpha" });
    await f.write("decision.status", vocabulary("decision/decided"), { subject: "decision:alpha" });
    await f.write("decision.status", vocabulary("decision/decided"), { subject: "decision:alpha", polarity: "negative" });
    await f.write("situation.has_decision", subjectRef(f, "decision:alpha"), { subject: "situation:alpha" });

    await f.write("world.kind", vocabulary("world/situation"), { subject: "situation:beta" });
    await f.write("situation.label", literal("Beta Billing"), { subject: "situation:beta" });
    await f.write("situation.objective", literal("Reconcile beta billing"), { subject: "situation:beta" });
    await f.write("world.kind", vocabulary("world/commitment"), { subject: "commitment:beta-due" });
    await f.write("commitment.label", literal("Reconcile beta invoices"), { subject: "commitment:beta-due" });
    await f.write("commitment.due", literal("2030-01-02"), { subject: "commitment:beta-due" });
    await f.write("commitment.status", vocabulary("commitment/open"), { subject: "commitment:beta-due" });
    await f.write("situation.has_commitment", subjectRef(f, "commitment:beta-due"), { subject: "situation:beta" });

    await completeBackfill(f);

    // Full read catches positive-vs-negative decision conflict and query prioritizes Beta.
    const full = f.db.transaction(() => {
      const ns = worldNamespace(f.db, OWNER);
      return readProactiveRadar(
        { ctx: f.ctx, ns, registry: activeWorldOps() },
        { kind: "all" },
        { now: "2030-01-10T12:00:00.000Z", query: "beta billing", budgetTokens: 12000 },
      );
    }).immediate();
    expect(full.contradictions.find((c) => c.subjectLabel === "Cut over alpha traffic")).toMatchObject({
      kind: "decision_status_conflict",
      severity: "high",
      conflictingValues: ["decided", "decided (negated)"],
    });
    expect(full.situationBriefs[0]!.label).toBe("Beta Billing");

    // Tight token budget truncates lower-priority items cleanly while preserving indivisible provenance on included items.
    const tight = f.db.transaction(() => {
      const ns = worldNamespace(f.db, OWNER);
      return readProactiveRadar(
        { ctx: f.ctx, ns, registry: activeWorldOps() },
        { kind: "all" },
        { now: "2030-01-10T12:00:00.000Z", budgetTokens: 350 },
      );
    }).immediate();
    expect(tight.truncated).toBe(true);
    expect(tight.tokens).toBeLessThanOrEqual(350);
    expect(tight.coverage.gaps).toContain("traversal_limit");
    for (const item of [...tight.openLoops, ...tight.contradictions, ...tight.situationBriefs]) {
      expect(item.provenance.length).toBeGreaterThan(0);
    }
    expect(tight.summary.overdueCount).toBe(
      tight.openLoops.filter((i) => i.kind === "overdue_commitment").length,
    );
    expect(tight.summary.contradictionCount).toBe(tight.contradictions.length);
  } finally {
    f.dispose();
    setSystemTime();
  }
});

test("radar enforces strict grant/ceiling noninterference, serving secret redaction, read-only safety, revocation, and purge", async () => {
  setSystemTime(new Date("2030-01-10T12:00:00.000Z"));
  const f = await cardFixture(undefined, { model: EMPTY_SUMMARY_MODEL });
  try {
    // Public visible records for scoped reader.
    await f.write("world.kind", vocabulary("world/person"), { subject: "person:ada", floor: "public" });
    await f.write("person.label", literal("Ada Public"), { subject: "person:ada", floor: "public" });
    await f.write("world.kind", vocabulary("world/situation"), { subject: "situation:public", floor: "public" });
    await f.write("situation.label", literal("Public Ops"), { subject: "situation:public", floor: "public" });
    await f.write("situation.objective", literal("Maintain public uptime"), { subject: "situation:public", floor: "public" });
    await f.write("world.kind", vocabulary("world/commitment"), { subject: "commitment:public", floor: "public" });
    await f.write("commitment.label", literal("Check public status"), { subject: "commitment:public", floor: "public" });
    await f.write("commitment.debtor", subjectRef(f, "person:ada"), { subject: "commitment:public", floor: "public" });
    await f.write("commitment.due", literal("2030-01-05"), { subject: "commitment:public", floor: "public" });
    await f.write("commitment.status", vocabulary("commitment/open"), { subject: "commitment:public", floor: "public" });
    await f.write("situation.has_commitment", subjectRef(f, "commitment:public"), { subject: "situation:public", floor: "public" });
    await f.write("world.kind", vocabulary("world/decision"), { subject: "decision:public", floor: "public" });
    await f.write("decision.label", literal("Keep public docs"), { subject: "decision:public", floor: "public" });
    await f.write("decision.status", vocabulary("decision/decided"), { subject: "decision:public", floor: "public" });
    await f.write("situation.has_decision", subjectRef(f, "decision:public"), { subject: "situation:public", floor: "public" });

    await completeBackfill(f);

    const agent = addAgent(f.db, "radar-scoped", {
      ...OWNER_AGENT_GRANT,
      ceiling: "public",
      subjects: ["person:ada", "situation:public", "commitment:public", "decision:public"],
    });
    const scopedCtx = {
      ...f.ctx,
      principal: authenticate(f.db, agent.token)!,
      servingSecrets: ["ULTRA-LIVE-SECRET"],
    };

    const observeScoped = () =>
      collectReadFrames(() =>
        f.db.transaction(() => {
          const ns = worldNamespace(f.db, scopedCtx.principal);
          const { dependencies: _deps, ...wire } = readProactiveRadar(
            { ctx: scopedCtx, ns, registry: activeWorldOps() },
            { kind: "all" },
            { now: "2030-01-10T12:00:00.000Z" },
          );
          return wire;
        }).immediate(),
      );

    const before = observeScoped();
    expect(before.result.openLoops).toHaveLength(1);
    expect(before.result.contradictions).toHaveLength(0);
    expect(before.result.relationshipBriefs.map((b) => b.label)).toEqual(["Ada Public"]);

    // Now inject PRIVATE situation, overdue commitment, conflicting decision, private person Ben,
    // and a PRIVATE conflicting decision.status on the PUBLIC decision.
    await f.write("world.kind", vocabulary("world/person"), { subject: "person:ben-secret", floor: "private" });
    await f.write("person.label", literal("Ben Confidential"), { subject: "person:ben-secret", floor: "private" });
    await f.write("relationship.with", subjectRef(f, "person:ben-secret"), { subject: "person:ada", floor: "private" });
    await f.write("world.kind", vocabulary("world/situation"), { subject: "situation:secret", floor: "private" });
    await f.write("situation.label", literal("Secret Merger"), { subject: "situation:secret", floor: "private" });
    await f.write("situation.objective", literal("Close secret merger"), { subject: "situation:secret", floor: "private" });
    await f.write("world.kind", vocabulary("world/commitment"), { subject: "commitment:secret", floor: "private" });
    await f.write("commitment.label", literal("Wire secret funds"), { subject: "commitment:secret", floor: "private" });
    await f.write("commitment.due", literal("2030-01-01"), { subject: "commitment:secret", floor: "private" });
    await f.write("commitment.status", vocabulary("commitment/open"), { subject: "commitment:secret", floor: "private" });
    await f.write("situation.has_commitment", subjectRef(f, "commitment:secret"), { subject: "situation:secret", floor: "private" });
    await f.write("decision.status", vocabulary("decision/reversed"), { subject: "decision:public", floor: "private" });
    await completeEmptyWorldSummaries(f.db, f.ctx.vaultPath);

    const after = observeScoped();
    // Exact byte-for-byte noninterference AND identical work counters!
    expect(after.result).toEqual(before.result);
    expect(after.frames.map((frame) => frame.stats)).toEqual(before.frames.map((frame) => frame.stats));
    const json = JSON.stringify(after.result);
    expect(json).not.toContain("Secret Merger");
    expect(json).not.toContain("Ben Confidential");
    expect(json).not.toContain("Wire secret funds");

    // Owner sees the private records and the decision conflict; cross-principal refs return null for scoped reader.
    const ownerReport = f.db.transaction(() => {
      const ns = worldNamespace(f.db, OWNER);
      return readProactiveRadar(
        { ctx: f.ctx, ns, registry: activeWorldOps() },
        { kind: "all" },
        { now: "2030-01-10T12:00:00.000Z" },
      );
    }).immediate();
    expect(ownerReport.openLoops).toHaveLength(2);
    expect(ownerReport.contradictions).toHaveLength(1);
    expect(ownerReport.contradictions[0]!.subjectLabel).toBe("Keep public docs");
    expect(ownerReport.openLoops[0]!.id).not.toBe(before.result.openLoops[0]!.id);

    const secretSitRef = ownerReport.situationBriefs.find((s) => s.label === "Secret Merger")!.situationRef;
    const secretPersonRef = ownerReport.relationshipBriefs.find((p) => p.label === "Ben Confidential")!.personRef;
    const scopedHidden = f.db.transaction(() => {
      const ns = worldNamespace(f.db, scopedCtx.principal);
      const frame = { ctx: scopedCtx, ns, registry: activeWorldOps() };
      return {
        sit: readSituationBrief(frame, secretSitRef),
        person: readRelationshipBrief(frame, secretPersonRef),
        unknown: readSituationBrief(frame, { kind: "object", token: "A".repeat(43) }),
      };
    }).immediate();
    expect(scopedHidden.sit).toBeNull();
    expect(scopedHidden.person).toBeNull();
    expect(scopedHidden.sit).toEqual(scopedHidden.unknown);

    // Serving secret redaction scrubs live secret tokens from agent radar text.
    await f.write("situation.change", literal("Rotate ULTRA-LIVE-SECRET immediately"), {
      subject: "situation:public",
      floor: "public",
    });
    await completeEmptyWorldSummaries(f.db, f.ctx.vaultPath);
    const redacted = observeScoped();
    expect(JSON.stringify(redacted.result)).not.toContain("ULTRA-LIVE-SECRET");

    // Read-only safety: works on readonly DB with unissued references and writes zero bookkeeping rows.
    const beforeAttentionRows = f.db.query<{ n: number }, []>("SELECT count(*) n FROM world_attention_state").get()!.n;
    const beforeCanonRows = f.db.query<{ n: number }, []>("SELECT count(*) n FROM canon_receipts").get()!.n;
    const readonlyDb = new Database(join(f.ctx.vaultPath, ".kizuki/kizuki.db"), { readonly: true });
    try {
      const roReport = withUnissuedWorldReferences(readonlyDb, () =>
        readonlyDb.transaction(() => {
          const roCtx = { db: readonlyDb, vaultPath: f.ctx.vaultPath, principal: OWNER };
          const ns = worldNamespace(readonlyDb, OWNER);
          return readProactiveRadar(
            { ctx: roCtx, ns, registry: activeWorldOps() },
            { kind: "all" },
            { now: "2030-01-10T12:00:00.000Z" },
          );
        }).deferred(),
      );
      expect(roReport.openLoops).toHaveLength(2);
    } finally {
      readonlyDb.close();
    }
    expect(f.db.query<{ n: number }, []>("SELECT count(*) n FROM world_attention_state").get()!.n).toBe(beforeAttentionRows);
    expect(f.db.query<{ n: number }, []>("SELECT count(*) n FROM canon_receipts").get()!.n).toBe(beforeCanonRows);

    // Dependency tracking invalidates on revocation and purge, and revoked/purged data disappears.
    expect(f.db.transaction(() => worldDependenciesCurrent(f.ctx, ownerReport.dependencies)).immediate()).toBe(true);
    revokeSourceGrant(f.db, {
      source_key: f.sourceKey,
      expected_revision: 1,
      operation_id: "radar-revoke",
    });
    expect(f.db.transaction(() => worldDependenciesCurrent(f.ctx, ownerReport.dependencies)).immediate()).toBe(false);
    const afterRevoke = f.db.transaction(() => {
      const ns = worldNamespace(f.db, OWNER);
      return readProactiveRadar(
        { ctx: f.ctx, ns, registry: activeWorldOps() },
        { kind: "all" },
        { now: "2030-01-10T12:00:00.000Z" },
      );
    }).immediate();
    expect(afterRevoke.openLoops).toEqual([]);
    expect(afterRevoke.contradictions).toEqual([]);
    expect(afterRevoke.situationBriefs).toEqual([]);
    expect(afterRevoke.relationshipBriefs).toEqual([]);
  } finally {
    f.dispose();
    setSystemTime();
  }
});

test("purge invalidates radar dependencies and erases purged records from subsequent radar briefs", async () => {
  setSystemTime(new Date("2030-01-10T12:00:00.000Z"));
  const f = await cardFixture(undefined, { model: EMPTY_SUMMARY_MODEL });
  try {
    await f.write("world.kind", vocabulary("world/situation"), { subject: "situation:ephemeral" });
    await f.write("situation.label", literal("Ephemeral Plan"), { subject: "situation:ephemeral" });
    await f.write("situation.commitment", literal("Follow up on ephemeral note"), { subject: "situation:ephemeral" });
    await completeBackfill(f);

    const before = f.db.transaction(() => {
      const ns = worldNamespace(f.db, OWNER);
      return readProactiveRadar(
        { ctx: f.ctx, ns, registry: activeWorldOps() },
        { kind: "all" },
        { now: "2030-01-10T12:00:00.000Z" },
      );
    }).immediate();
    expect(before.openLoops).toHaveLength(1);
    expect(f.db.transaction(() => worldDependenciesCurrent(f.ctx, before.dependencies)).immediate()).toBe(true);

    const events = f.db.query<{ event_id: string }, []>("SELECT event_id FROM events").all();
    for (const row of events) {
      purgeEvents(f.db, f.ctx.vaultPath, { event_id: row.event_id }, "radar-purge-test");
    }
    expect(f.db.transaction(() => worldDependenciesCurrent(f.ctx, before.dependencies)).immediate()).toBe(false);

    const after = f.db.transaction(() => {
      const ns = worldNamespace(f.db, OWNER);
      return readProactiveRadar(
        { ctx: f.ctx, ns, registry: activeWorldOps() },
        { kind: "all" },
        { now: "2030-01-10T12:00:00.000Z" },
      );
    }).immediate();
    expect(after.openLoops).toEqual([]);
    expect(after.situationBriefs).toEqual([]);
  } finally {
    f.dispose();
    setSystemTime();
  }
});

test("radar enforces live principal, world_view grant, revocation, ceiling downgrade, and live namespace binding at entry", async () => {
  setSystemTime(new Date("2030-01-10T12:00:00.000Z"));
  const f = await cardFixture(undefined, { model: EMPTY_SUMMARY_MODEL });
  try {
    await f.write("world.kind", vocabulary("world/person"), { subject: "person:ada", floor: "public" });
    await f.write("person.label", literal("Ada Public"), { subject: "person:ada", floor: "public" });
    await f.write("world.kind", vocabulary("world/situation"), { subject: "situation:public", floor: "public" });
    await f.write("situation.label", literal("Public Ops"), { subject: "situation:public", floor: "public" });
    await f.write("world.kind", vocabulary("world/situation"), { subject: "situation:secret", floor: "private" });
    await f.write("situation.label", literal("Private Vault"), { subject: "situation:secret", floor: "private" });
    await f.write("world.kind", vocabulary("world/person"), { subject: "person:secret", floor: "private" });
    await f.write("person.label", literal("Secret Exec"), { subject: "person:secret", floor: "private" });
    await completeBackfill(f);

    const ownerSnapshot = f.db.transaction(() => {
      const ownerNs = worldNamespace(f.db, OWNER);
      const report = readProactiveRadar(
        { ctx: f.ctx, ns: ownerNs, registry: activeWorldOps() },
        { kind: "all" },
        { now: "2030-01-10T12:00:00.000Z" },
      );
      return {
        ownerNs,
        secretSitRef: report.situationBriefs.find((s) => s.label === "Private Vault")!.situationRef,
        secretPersonRef: report.relationshipBriefs.find((p) => p.label === "Secret Exec")!.personRef,
      };
    }).immediate();

    // 1. Agent without `world_view` grant is denied on all 3 entry points with ServeError("tool_not_granted").
    const noWorldView = addAgent(f.db, "no-world-view", {
      ...OWNER_AGENT_GRANT,
      tools: ["search"],
    });
    const noWvPrincipal = authenticate(f.db, noWorldView.token)!;
    const expectServeCode = (fn: () => unknown, code: ServeError["code"]) => {
      let caught: unknown;
      try {
        fn();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ServeError);
      expect((caught as ServeError).code).toBe(code);
    };
    f.db.transaction(() => {
      const frame = {
        ctx: { ...f.ctx, principal: noWvPrincipal },
        ns: ownerSnapshot.ownerNs,
        registry: activeWorldOps(),
      };
      expectServeCode(() => readProactiveRadar(frame), "tool_not_granted");
      expectServeCode(() => readSituationBrief(frame, ownerSnapshot.secretSitRef), "tool_not_granted");
      expectServeCode(() => readRelationshipBrief(frame, ownerSnapshot.secretPersonRef), "tool_not_granted");
    }).immediate();

    // 2. Agent initially granted private + world_view, then downgraded to public ceiling while caller
    //    reuses stale Principal + stale pre-downgrade namespace AND tries smuggling OWNER's namespace.
    const downgraded = addAgent(f.db, "downgraded-agent", {
      ...OWNER_AGENT_GRANT,
      ceiling: "private",
      subjects: null,
    });
    const stalePrincipal = authenticate(f.db, downgraded.token)!;
    const preDowngrade = f.db.transaction(() => {
      const staleNs = worldNamespace(f.db, stalePrincipal);
      const report = readProactiveRadar(
        { ctx: { ...f.ctx, principal: stalePrincipal }, ns: staleNs, registry: activeWorldOps() },
        { kind: "all" },
        { now: "2030-01-10T12:00:00.000Z" },
      );
      return {
        staleNs,
        secretSitRef: report.situationBriefs.find((s) => s.label === "Private Vault")!.situationRef,
        secretPersonRef: report.relationshipBriefs.find((p) => p.label === "Secret Exec")!.personRef,
      };
    }).immediate();

    // Downgrade ceiling to public and restrict subjects.
    setGrant(f.db, "downgraded-agent", {
      ceiling: "public",
      subjects: ["person:ada", "situation:public"],
    });

    const afterDowngrade = f.db.transaction(() => {
      // Stale principal paired with stale namespace AND with forged OWNER namespace.
      const staleFrame = {
        ctx: { ...f.ctx, principal: stalePrincipal },
        ns: preDowngrade.staleNs,
        registry: activeWorldOps(),
      };
      const forgedOwnerNsFrame = {
        ctx: { ...f.ctx, principal: stalePrincipal },
        ns: ownerSnapshot.ownerNs,
        registry: activeWorldOps(),
      };
      return {
        radarStale: readProactiveRadar(staleFrame, { kind: "all" }, { now: "2030-01-10T12:00:00.000Z" }),
        radarForgedNs: readProactiveRadar(forgedOwnerNsFrame, { kind: "all" }, { now: "2030-01-10T12:00:00.000Z" }),
        staleSit: readSituationBrief(staleFrame, preDowngrade.secretSitRef),
        forgedSit: readSituationBrief(forgedOwnerNsFrame, ownerSnapshot.secretSitRef),
        stalePerson: readRelationshipBrief(staleFrame, preDowngrade.secretPersonRef),
        forgedPerson: readRelationshipBrief(forgedOwnerNsFrame, ownerSnapshot.secretPersonRef),
      };
    }).immediate();

    expect(afterDowngrade.radarStale.situationBriefs.map((s) => s.label)).toEqual(["Public Ops"]);
    expect(afterDowngrade.radarStale.relationshipBriefs.map((p) => p.label)).toEqual(["Ada Public"]);
    expect(JSON.stringify(afterDowngrade.radarStale)).not.toContain("Private Vault");
    expect(JSON.stringify(afterDowngrade.radarStale)).not.toContain("Secret Exec");
    expect(afterDowngrade.radarForgedNs.situationBriefs.map((s) => s.label)).toEqual(["Public Ops"]);
    expect(afterDowngrade.staleSit).toBeNull();
    expect(afterDowngrade.forgedSit).toBeNull();
    expect(afterDowngrade.stalePerson).toBeNull();
    expect(afterDowngrade.forgedPerson).toBeNull();

    // 3. Remove `world_view` from live grant while caller still holds stale principal.
    setGrant(f.db, "downgraded-agent", { tools: ["search"] });
    f.db.transaction(() => {
      const staleFrame = {
        ctx: { ...f.ctx, principal: stalePrincipal },
        ns: preDowngrade.staleNs,
        registry: activeWorldOps(),
      };
      expectServeCode(() => readProactiveRadar(staleFrame), "tool_not_granted");
      expectServeCode(() => readSituationBrief(staleFrame, preDowngrade.secretSitRef), "tool_not_granted");
      expectServeCode(() => readRelationshipBrief(staleFrame, preDowngrade.secretPersonRef), "tool_not_granted");
    }).immediate();

    // 4. Revoke agent while caller still holds stale principal -> ServeError("unknown_agent").
    revokeAgent(f.db, "downgraded-agent");
    f.db.transaction(() => {
      const staleFrame = {
        ctx: { ...f.ctx, principal: stalePrincipal },
        ns: preDowngrade.staleNs,
        registry: activeWorldOps(),
      };
      expectServeCode(() => readProactiveRadar(staleFrame), "unknown_agent");
      expectServeCode(() => readSituationBrief(staleFrame, preDowngrade.secretSitRef), "unknown_agent");
      expectServeCode(() => readRelationshipBrief(staleFrame, preDowngrade.secretPersonRef), "unknown_agent");
    }).immediate();
  } finally {
    f.dispose();
    setSystemTime();
  }
});

test("readSituationBrief and readRelationshipBrief preserve WorldDependencies on null returns for publication-fence revalidation", async () => {
  setSystemTime(new Date("2030-01-10T12:00:00.000Z"));
  const f = await cardFixture(undefined, { model: EMPTY_SUMMARY_MODEL });
  try {
    await f.write("world.kind", vocabulary("world/person"), { subject: "person:ada", floor: "public" });
    await f.write("person.label", literal("Ada"), { subject: "person:ada", floor: "public" });
    await f.write("world.kind", vocabulary("world/situation"), { subject: "situation:pub", floor: "public" });
    await f.write("situation.label", literal("Public Situation"), { subject: "situation:pub", floor: "public" });
    await completeBackfill(f);

    const refs = f.db.transaction(() => {
      const ns = worldNamespace(f.db, OWNER);
      const r = readProactiveRadar(
        { ctx: f.ctx, ns, registry: activeWorldOps() },
        { kind: "all" },
        { now: "2030-01-10T12:00:00.000Z" },
      );
      return {
        sitRef: r.situationBriefs[0]!.situationRef,
        personRef: r.relationshipBriefs[0]!.personRef,
      };
    }).immediate();

    const sitAbsentDeps = worldDependencies();
    const sitWrongKindDeps = worldDependencies();
    const relAbsentDeps = worldDependencies();
    const relWrongKindDeps = worldDependencies();

    const results = f.db.transaction(() => {
      const ns = worldNamespace(f.db, OWNER);
      return {
        sitAbsent: readSituationBrief(
          { ctx: f.ctx, ns, registry: activeWorldOps(), dependencies: sitAbsentDeps },
          { kind: "object", token: "Z".repeat(43) },
        ),
        // Valid handle in namespace, wrong kind -> handle !== null, card === null.
        sitWrongKind: readSituationBrief(
          { ctx: f.ctx, ns, registry: activeWorldOps(), dependencies: sitWrongKindDeps },
          refs.personRef,
        ),
        relAbsent: readRelationshipBrief(
          { ctx: f.ctx, ns, registry: activeWorldOps(), dependencies: relAbsentDeps },
          { kind: "object", token: "Y".repeat(43) },
        ),
        relWrongKind: readRelationshipBrief(
          { ctx: f.ctx, ns, registry: activeWorldOps(), dependencies: relWrongKindDeps },
          refs.sitRef,
        ),
      };
    }).immediate();

    expect(results.sitAbsent).toBeNull();
    expect(results.sitWrongKind).toBeNull();
    expect(results.relAbsent).toBeNull();
    expect(results.relWrongKind).toBeNull();

    for (const parentDeps of [sitAbsentDeps, sitWrongKindDeps, relAbsentDeps, relWrongKindDeps]) {
      expect(parentDeps.children).toHaveLength(1);
      expect(parentDeps.children[0]!.coverage).not.toBeNull();
      expect(parentDeps.children[0]!.coverage!.sources).toContain(f.sourceKey);
      expect(f.db.transaction(() => worldDependenciesCurrent(f.ctx, parentDeps)).immediate()).toBe(true);
    }

    // Revoking the visible source invalidates all 4 null-return dependency closures.
    revokeSourceGrant(f.db, {
      source_key: f.sourceKey,
      expected_revision: 1,
      operation_id: "radar-null-deps-revoke",
    });
    for (const parentDeps of [sitAbsentDeps, sitWrongKindDeps, relAbsentDeps, relWrongKindDeps]) {
      expect(f.db.transaction(() => worldDependenciesCurrent(f.ctx, parentDeps)).immediate()).toBe(false);
    }
  } finally {
    f.dispose();
    setSystemTime();
  }
});

test("radar scrubs split-whitespace serving secrets and never inflates shared ctx.redactor.counts from discarded/truncated items", async () => {
  setSystemTime(new Date("2030-01-10T12:00:00.000Z"));
  const f = await cardFixture(undefined, { model: EMPTY_SUMMARY_MODEL });
  try {
    const splitSecret = "OMEGA PHRASE SECRET";
    const syntheticApiCred = ["sk", "radarTestSyntheticSecret0123456789"].join("-");

    await f.write("world.kind", vocabulary("world/person"), { subject: "person:ada", floor: "public" });
    await f.write("person.label", literal("Ada"), { subject: "person:ada", floor: "public" });
    await f.write("person.role", literal("Lead for OMEGA\nPHRASE\tSECRET ops"), { subject: "person:ada", floor: "public" });

    // High-priority situation with split-newline & tab serving secret + dropped commitment holding another secret.
    await f.write("world.kind", vocabulary("world/situation"), { subject: "situation:main", floor: "public" });
    await f.write("situation.label", literal("Main Plan"), { subject: "situation:main", floor: "public" });
    await f.write("situation.objective", literal("Protect OMEGA\u200b\r\nPHRASE\tSECRET"), { subject: "situation:main", floor: "public" });
    await f.write("world.kind", vocabulary("world/commitment"), { subject: "commitment:dropped-secret", floor: "public" });
    await f.write("commitment.label", literal(`Dropped ${syntheticApiCred} item`), { subject: "commitment:dropped-secret", floor: "public" });
    await f.write("commitment.status", vocabulary("commitment/dropped"), { subject: "commitment:dropped-secret", floor: "public" });
    await f.write("situation.has_commitment", subjectRef(f, "commitment:dropped-secret"), { subject: "situation:main", floor: "public" });

    // Low-priority unrelated situation carrying a credential that gets truncated by a tight budget
    // and is irrelevant to Ada's readRelationshipBrief.
    await f.write("world.kind", vocabulary("world/situation"), { subject: "situation:other", floor: "public" });
    await f.write("situation.label", literal(`Other ${syntheticApiCred} ops`), { subject: "situation:other", floor: "public" });
    await f.write("situation.blocker", literal(`Blocked by ${syntheticApiCred}`), { subject: "situation:other", floor: "public" });

    await completeBackfill(f);

    const agent = addAgent(f.db, "redactor-check", {
      ...OWNER_AGENT_GRANT,
      ceiling: "public",
      subjects: null,
      deny_classes: [],
    });
    const principal = authenticate(f.db, agent.token)!;
    const sharedRedactor = createRedactor(principal, [splitSecret]);
    const agentCtx = {
      ...f.ctx,
      principal,
      servingSecrets: [splitSecret],
      redactor: sharedRedactor,
    };

    const out = f.db.transaction(() => {
      const ns = worldNamespace(f.db, principal);
      const frame = { ctx: agentCtx, ns, registry: activeWorldOps() };
      const full = readProactiveRadar(frame, { kind: "all" }, { now: "2030-01-10T12:00:00.000Z", budgetTokens: 12000 });
      const tight = readProactiveRadar(frame, { kind: "all" }, { now: "2030-01-10T12:00:00.000Z", budgetTokens: 120 });
      const mainSitRef = full.situationBriefs.find((s) => s.label === "Main Plan")!.situationRef;
      const adaRef = full.relationshipBriefs.find((p) => p.label === "Ada")!.personRef;
      const sitBrief = readSituationBrief(frame, mainSitRef, { kind: "all" }, { now: "2030-01-10T12:00:00.000Z" });
      const relBrief = readRelationshipBrief(frame, adaRef, { kind: "all" }, { now: "2030-01-10T12:00:00.000Z" });
      return { full, tight, sitBrief, relBrief };
    }).immediate();

    // Split serving secret across \n/\t/\r\n+invisible char MUST be caught everywhere.
    for (const payload of [out.full, out.tight, out.sitBrief, out.relBrief]) {
      const serialized = JSON.stringify(payload);
      expect(serialized).not.toContain(splitSecret);
      expect(serialized).not.toContain("OMEGA PHRASE");
      expect(serialized).not.toContain(syntheticApiCred);
    }
    expect(out.full.situationBriefs.some((s) => s.label.includes("[redacted:api_token]"))).toBe(true);
    expect(out.tight.truncated).toBe(true);
    expect(out.sitBrief!.brief.objective!.text).toContain("[redacted:api_token]");
    expect(out.relBrief!.brief.roles[0]!.text).toContain("[redacted:api_token]");

    // Shared ctx.redactor.counts MUST remain completely untouched by scanning/discarded/truncated items.
    expect(sharedRedactor.counts).toEqual({});
  } finally {
    f.dispose();
    setSystemTime();
  }
});

test("radar fixes extraction-backlog overdue safety, incoming/negated/self-loop relationships, non-finite scanLimit & ref caps, and truncation budget ceiling", async () => {
  setSystemTime(new Date("2030-01-10T12:00:00.000Z"));
  const f = await cardFixture(undefined, { model: EMPTY_SUMMARY_MODEL });
  try {
    // People + relationships: positive Ada->Ben, negated Ada->Carol, explicit self-loop Ada->Ada, plus Dave.
    for (const [id, name] of [
      ["person:ada", "Ada Lovelace"],
      ["person:ben", "Ben Rivera"],
      ["person:carol", "Carol Chen"],
      ["person:dave", "Dave Patel"],
    ] as const) {
      await f.write("world.kind", vocabulary("world/person"), { subject: id });
      await f.write("person.label", literal(name), { subject: id });
    }
    await f.write("relationship.with", subjectRef(f, "person:ben"), { subject: "person:ada" });
    await f.write("relationship.with", subjectRef(f, "person:carol"), { subject: "person:ada", polarity: "negative" });
    await f.write("relationship.with", subjectRef(f, "person:ada"), { subject: "person:ada" });

    // Situations (4 situations to test ref caps & budget boundary sweeps).
    for (const [idx, id, label, due] of [
      [1, "situation:s1", "Alpha Launch", "2030-01-05"],
      [2, "situation:s2", "Beta Rollout", "2030-01-04"],
      [3, "situation:s3", "Gamma Audit", "2030-01-03"],
      [4, "situation:s4", "Delta Cleanup", "2030-01-02"],
    ] as const) {
      await f.write("world.kind", vocabulary("world/situation"), { subject: id });
      await f.write("situation.label", literal(label), { subject: id });
      await f.write("situation.objective", literal(`Complete ${label}`), { subject: id });
      await f.write("world.kind", vocabulary("world/commitment"), { subject: `commitment:c${idx}` });
      await f.write("commitment.label", literal(`Task ${label}`), { subject: `commitment:c${idx}` });
      await f.write("commitment.due", literal(due), { subject: `commitment:c${idx}` });
      await f.write("commitment.status", vocabulary("commitment/open"), { subject: `commitment:c${idx}` });
      await f.write("situation.has_commitment", subjectRef(f, `commitment:c${idx}`), { subject: id });
    }

    // Complete backfill WITHOUT advancing extract cursor or building summaries first -> extraction backlog active!
    const capture = connector(async () => ({ display: "radar-backlog-fixture" }));
    const manifest = capture.manifest();
    capture.manifest = () => ({
      ...manifest,
      connector_id: "card.fixture",
      capabilities: { ...manifest.capabilities, backfill: true },
    });
    capture.backfill = async () => ({ events: [], cursor: "complete", has_more: false });
    expect((await runBackfill(f.db, capture, "card.fixture", f.sourceKey)).errors).toEqual([]);

    // 5.1a: Source extraction backlog (`sourceCoverage` emits `pending_consolidation`) MUST keep overdue "unknown".
    const duringBacklog = f.db.transaction(() => {
      const ns = worldNamespace(f.db, OWNER);
      const report = readProactiveRadar(
        { ctx: f.ctx, ns, registry: activeWorldOps() },
        { kind: "all" },
        { now: "2030-01-10T12:00:00.000Z", budgetTokens: 12000 },
      );
      const sit = readSituationBrief(
        { ctx: f.ctx, ns, registry: activeWorldOps() },
        report.situationBriefs[0]!.situationRef,
        { kind: "all" },
        { now: "2030-01-10T12:00:00.000Z" },
      )!;
      return { report, sit };
    }).immediate();

    expect(duringBacklog.report.coverage.gaps).toContain("pending_consolidation");
    expect(duringBacklog.report.summary.overdueCount).toBe(0);
    for (const loop of duringBacklog.report.openLoops) {
      expect(loop.overdue).toBe("unknown");
      expect(loop.dueState).toBe("uncertain");
      expect(loop.kind).toBe("unfollowed_commitment");
    }
    expect(duringBacklog.sit.openLoops[0]!.overdue).toBe("unknown");

    // 5.1b: Advance extract cursor to latest event WITHOUT building optional summaries:
    //       sourceCoverage is now complete while card summary still has `pending_consolidation`.
    //       Overdue MUST now resolve cleanly to `true` / `exact_overdue`.
    const lastEvent = f.db
      .query<{ accepted_at: string; event_id: string }, []>(
        "SELECT accepted_at,event_id FROM events ORDER BY accepted_at DESC,event_id DESC LIMIT 1",
      )
      .get()!;
    writeRailCursor(f.db, "kizuki.producer.model", "extract", `${lastEvent.accepted_at}\t${lastEvent.event_id}`);

    const summaryOnlyPending = f.db.transaction(() => {
      const ns = worldNamespace(f.db, OWNER);
      return readProactiveRadar(
        { ctx: f.ctx, ns, registry: activeWorldOps() },
        { kind: "all" },
        { now: "2030-01-10T12:00:00.000Z", budgetTokens: 12000 },
      );
    }).immediate();
    expect(summaryOnlyPending.summary.overdueCount).toBe(4);
    expect(summaryOnlyPending.openLoops.every((l) => l.overdue === true && l.dueState === "exact_overdue")).toBe(true);

    // Now build empty summaries so baseline coverage is completely clean (`gaps: []`).
    await completeEmptyWorldSummaries(f.db, f.ctx.vaultPath);

    // 5.2: Incoming `relationship.with` edges avoid self-loops, skip explicit self-loops, and preserve polarity.
    const full = f.db.transaction(() => {
      const ns = worldNamespace(f.db, OWNER);
      return readProactiveRadar(
        { ctx: f.ctx, ns, registry: activeWorldOps() },
        { kind: "all" },
        { now: "2030-01-10T12:00:00.000Z", budgetTokens: 20000 },
      );
    }).immediate();

    const byName = new Map(full.relationshipBriefs.map((b) => [b.label, b]));
    const ada = byName.get("Ada Lovelace")!;
    const ben = byName.get("Ben Rivera")!;
    const carol = byName.get("Carol Chen")!;
    const dave = byName.get("Dave Patel")!;

    expect(ada.relationships.map((e) => ({ target: e.targetLabel, polarity: e.polarity }))).toEqual([
      { target: "Ben Rivera", polarity: "positive" },
      { target: "Carol Chen", polarity: "negative" },
    ]);
    // Self-loop Ada->Ada MUST NOT be emitted!
    expect(ada.relationships.some((e) => e.targetRef.token === ada.personRef.token)).toBe(false);

    // Incoming edges on Ben & Carol point back to Ada (NEVER self-loops) and preserve polarity!
    expect(ben.relationships.map((e) => ({ target: e.targetLabel, targetToken: e.targetRef.token, polarity: e.polarity }))).toEqual([
      { target: "Ada Lovelace", targetToken: ada.personRef.token, polarity: "positive" },
    ]);
    expect(carol.relationships.map((e) => ({ target: e.targetLabel, targetToken: e.targetRef.token, polarity: e.polarity }))).toEqual([
      { target: "Ada Lovelace", targetToken: ada.personRef.token, polarity: "negative" },
    ]);

    // Focused readRelationshipBrief matches on incoming + negated edges.
    const focusedRel = f.db.transaction(() => {
      const ns = worldNamespace(f.db, OWNER);
      const frame = { ctx: f.ctx, ns, registry: activeWorldOps() };
      return {
        ben: readRelationshipBrief(frame, ben.personRef, { kind: "all" }, { now: "2030-01-10T12:00:00.000Z" })!,
        carol: readRelationshipBrief(frame, carol.personRef, { kind: "all" }, { now: "2030-01-10T12:00:00.000Z" })!,
      };
    }).immediate();
    expect(focusedRel.ben.brief.relationships.map((e) => ({ target: e.targetLabel, polarity: e.polarity }))).toEqual([
      { target: "Ada Lovelace", polarity: "positive" },
    ]);
    expect(focusedRel.carol.brief.relationships.map((e) => ({ target: e.targetLabel, polarity: e.polarity }))).toEqual([
      { target: "Ada Lovelace", polarity: "negative" },
    ]);

    // 5.3: Guard `scanLimit` (and other numeric options) against NaN/Infinity AND cap `personRefs` / `situationRefs`.
    const allPersonRefs = [ada.personRef, ben.personRef, carol.personRef, dave.personRef];
    const allSitRefs = full.situationBriefs.map((s) => s.situationRef);
    const guarded = f.db.transaction(() => {
      const ns = worldNamespace(f.db, OWNER);
      const frame = { ctx: f.ctx, ns, registry: activeWorldOps() };
      return {
        nonFiniteBudgetRadar: readProactiveRadar(frame, { kind: "all" }, {
          now: "2030-01-10T12:00:00.000Z",
          scanLimit: Number.POSITIVE_INFINITY,
          budgetTokens: Number.POSITIVE_INFINITY,
          dueSoonDays: Number.NaN,
          staleAfterDays: Number.NEGATIVE_INFINITY,
        }),
        nanScanRadar: readProactiveRadar(frame, { kind: "all" }, {
          now: "2030-01-10T12:00:00.000Z",
          scanLimit: Number.NaN,
          budgetTokens: 20000,
          dueSoonDays: Number.NaN,
          staleAfterDays: Number.POSITIVE_INFINITY,
        }),
        infScanRel: readRelationshipBrief(frame, ada.personRef, { kind: "all" }, {
          now: "2030-01-10T12:00:00.000Z",
          scanLimit: Number.NaN,
          dueSoonDays: Number.POSITIVE_INFINITY,
          staleAfterDays: Number.NaN,
        }),
        cappedRefs: readProactiveRadar(frame, { kind: "all" }, {
          now: "2030-01-10T12:00:00.000Z",
          scanLimit: 2,
          personRefs: allPersonRefs,
          situationRefs: allSitRefs,
          budgetTokens: 20000,
        }),
        dupStormRefs: readProactiveRadar(frame, { kind: "all" }, {
          now: "2030-01-10T12:00:00.000Z",
          scanLimit: 2,
          personRefs: Array.from({ length: 200 }, () => ada.personRef),
          situationRefs: Array.from({ length: 200 }, () => allSitRefs[0]!),
          budgetTokens: 20000,
        }),
      };
    }).immediate();

    expect(guarded.nonFiniteBudgetRadar.budgetTokens).toBe(4096);
    expect(guarded.nonFiniteBudgetRadar.tokens).toBeLessThanOrEqual(4096);
    expect(guarded.nanScanRadar.situationBriefs).toHaveLength(4);
    expect(guarded.nanScanRadar.relationshipBriefs).toHaveLength(4);
    expect(guarded.infScanRel?.brief.label).toBe("Ada Lovelace");

    expect(guarded.cappedRefs.relationshipBriefs).toHaveLength(2);
    expect(guarded.cappedRefs.situationBriefs).toHaveLength(2);
    expect(guarded.cappedRefs.coverage.gaps).toContain("traversal_limit");
    expect(guarded.cappedRefs.relationshipBriefs.every((b) => b.coverage.gaps.includes("traversal_limit"))).toBe(true);

    expect(guarded.dupStormRefs.relationshipBriefs).toHaveLength(1);
    expect(guarded.dupStormRefs.situationBriefs).toHaveLength(1);
    expect(guarded.dupStormRefs.coverage.gaps).toContain("traversal_limit");

    // 5.4: Flipping `truncated = true` + adding `"traversal_limit"` MUST NEVER exceed `budgetTokens`.
    // Sweep every integer budget across the 1-item and full-payload transition boundaries!
    const oneLoopOnlyPayload = {
      schema: full.schema,
      evaluatedAt: full.evaluatedAt,
      profile: full.profile,
      openLoops: [full.openLoops[0]!],
      contradictions: [],
      situationBriefs: [],
      relationshipBriefs: [],
      summary: {
        overdueCount: 1,
        unverifiedCompletionCount: 0,
        dueSoonCount: 0,
        unfollowedCount: 0,
        contradictionCount: 0,
        highSeverityContradictionCount: 0,
        situationBriefCount: 0,
        relationshipBriefCount: 0,
      },
      budgetTokens: 999,
      truncated: false,
      coverage: { status: "complete_for_query", gaps: [] },
    };
    const exactBoundary = packetTokens(JSON.stringify(oneLoopOnlyPayload));

    // Also test with an existing non-traversal gap (pending_consolidation) where adding "traversal_limit"
    // adds +4 tokens because `status` is already "partial".
    const sweepBudgets = [
      ...Array.from({ length: 26 }, (_, i) => exactBoundary - 10 + i),
      ...Array.from({ length: 16 }, (_, i) => full.tokens - 10 + i),
    ];
    for (const budgetTok of sweepBudgets) {
      const res = f.db.transaction(() => {
        const ns = worldNamespace(f.db, OWNER);
        return readProactiveRadar(
          { ctx: f.ctx, ns, registry: activeWorldOps() },
          { kind: "all" },
          { now: "2030-01-10T12:00:00.000Z", budgetTokens: budgetTok },
        );
      }).immediate();
      expect(res.tokens, `budgetTokens=${budgetTok} overflowed (tokens=${res.tokens}, truncated=${res.truncated})`).toBeLessThanOrEqual(
        res.budgetTokens,
      );
      if (res.truncated) {
        expect(res.coverage.gaps).toContain("traversal_limit");
      }
      const { tokens: _t, dependencies: _d, ...wire } = res;
      expect(packetTokens(JSON.stringify(wire))).toBe(res.tokens);
    }

    // Inject an unextracted event so `gaps` already has `"pending_consolidation"` (status already `"partial"`),
    // and repeat the boundary sweep where adding `,"traversal_limit"` adds maximum bytes!
    accept(
      f.db,
      {
        ...validEvent(),
        connector_id: "card.fixture",
        source_record_id: ulid(),
        kind: "note",
        text: "Unextracted event to trigger existing pending_consolidation gap.",
        sensitivity_hint: "public",
        subjects: [{ subject_id: "situation:s1", role: "about" }],
      },
      { source: { source_key: f.sourceKey, expected_revision: 1 } },
    );
    const fullWithGap = f.db.transaction(() => {
      const ns = worldNamespace(f.db, OWNER);
      return readProactiveRadar(
        { ctx: f.ctx, ns, registry: activeWorldOps() },
        { kind: "all" },
        { now: "2030-01-10T12:00:00.000Z", budgetTokens: 20000 },
      );
    }).immediate();
    expect(fullWithGap.coverage.gaps).toContain("pending_consolidation");
    const gapBoundary = packetTokens(
      JSON.stringify({
        ...oneLoopOnlyPayload,
        openLoops: [fullWithGap.openLoops[0]!],
        summary: { ...oneLoopOnlyPayload.summary, overdueCount: 0, unfollowedCount: 1 },
        coverage: { status: "partial", gaps: ["pending_consolidation"] },
      }),
    );
    for (let budgetTok = gapBoundary - 8; budgetTok <= gapBoundary + 12; budgetTok += 1) {
      const res = f.db.transaction(() => {
        const ns = worldNamespace(f.db, OWNER);
        return readProactiveRadar(
          { ctx: f.ctx, ns, registry: activeWorldOps() },
          { kind: "all" },
          { now: "2030-01-10T12:00:00.000Z", budgetTokens: budgetTok },
        );
      }).immediate();
      expect(res.tokens, `gap budgetTokens=${budgetTok} overflowed (tokens=${res.tokens})`).toBeLessThanOrEqual(
        res.budgetTokens,
      );
      if (res.truncated) {
        expect(res.coverage.gaps).toContain("traversal_limit");
      }
    }
  } finally {
    f.dispose();
    setSystemTime();
  }
});
