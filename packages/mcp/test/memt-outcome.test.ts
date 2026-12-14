import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { ServeError, accept, setGrant } from "@kizuki/core";
import { createMemtEngine, defaultMemtRegistryPath, type MemtEngine } from "@kizuki/memt";
import { createMemtBridge } from "../src/memt";
import { mcpFixture, type McpFixture } from "./helpers";

setDefaultTimeout(60_000);

let fixture: McpFixture | null = null;
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
  fixture?.dispose();
  fixture = null;
});

function live(): { running: McpFixture; engine: MemtEngine } {
  fixture = mcpFixture();
  const engine = createMemtEngine(fixture.vaultPath, { env: {} });
  cleanups.push(() => engine.close());
  return { running: fixture, engine };
}

async function expectServeError(run: () => Promise<unknown>, code: ServeError["code"]): Promise<ServeError> {
  try {
    await run();
    throw new Error(`expected ServeError(${code}) but succeeded`);
  } catch (error) {
    expect(error).toBeInstanceOf(ServeError);
    expect((error as ServeError).code).toBe(code);
    return error as ServeError;
  }
}

describe("memt_experience action 'outcome' closed loop over MCP bridge", () => {
  test("records verified_win, regression, user_correction, rejected_draft, idempotent replay, and surfaces outcome_summary on trace", async () => {
    const { running, engine } = live();
    const agentBridge = createMemtBridge(running.agent("reader-personal"), engine);
    cleanups.unshift(() => agentBridge.close());

    const recA = await agentBridge.handleExperience({
      action: "record",
      domain: "deploy",
      scope_key: "canary",
      sensitivity: "personal",
      condition: "canary error rate climbs past 1 percent",
      recommendation: "halt rollout and rollback canary",
      outcome: "observed",
      confidence: 0.6,
    });
    const recB = await agentBridge.handleExperience({
      action: "record",
      domain: "deploy",
      scope_key: "canary",
      sensitivity: "personal",
      condition: "canary pods stall on readiness probe",
      recommendation: "inspect upstream health check latency",
      outcome: "observed",
      confidence: 0.6,
    });
    const idA = (recA["experience"] as { id: string }).id;
    const idB = (recB["experience"] as { id: string }).id;

    // Session 1: verified_win reinforces both, forms co_activated link, not yet promotion-eligible.
    const win1 = await agentBridge.handleExperience({
      action: "outcome",
      outcome: "verified_win",
      recalled_ids: [idA, idB],
      session: "sess-1",
      idempotency_key: "k-win-1",
      summary: "Rollback restored SLO in 90s",
    });
    expect(win1).toMatchObject({
      schema: "kizuki.memt-experience/v1",
      action: "outcome",
      ceiling: "personal",
      outcome: "verified_win",
      idempotent_replay: false,
      reinforced: [idA, idB],
      demoted: [],
      flagged: [],
      already_this_session: [],
      skipped: [],
      unknown: [],
      links_formed: 1,
      questions_queued: 0,
      promotion_eligible: [],
      promoted: [],
    });

    // Idempotent replay produces identical outcome_id with no extra mutations.
    const replay = await agentBridge.handleExperience({
      action: "outcome",
      outcome: "verified_win",
      recalled_ids: [idA, idB],
      session: "sess-1",
      idempotency_key: "k-win-1",
    });
    expect(replay["idempotent_replay"]).toBe(true);
    expect(replay["outcome_id"]).toBe(win1["outcome_id"]);

    // Session 2: second verified_win unlocks promotion_eligible and auto-promotes observed -> verified.
    const win2 = await agentBridge.handleExperience({
      action: "outcome",
      outcome: "verified_win",
      recalled_ids: [idA],
      session: "sess-2",
      auto_promote: true,
    });
    expect(win2["promotion_eligible"]).toEqual([idA]);
    expect(win2["promoted"]).toEqual([idA]);
    expect(engine.experiences.getExperience(idA)?.outcome).toBe("verified");

    // Trace surfaces live outcome_summary alongside trace and links.
    const traceA = await agentBridge.handleExperience({ action: "trace", id: idA });
    expect(traceA["outcome_summary"]).toMatchObject({
      engram_id: idA,
      outcome: "verified",
      verified_wins: 2,
      distinct_win_sessions: 2,
      regressions: 0,
      user_corrections: 0,
      rejected_drafts: 0,
      flagged: false,
      flag_reason: null,
      promotion_eligible: true,
      promotion_blockers: [],
    });

    // Regression on idB demotes, flags, and queues a fact review question.
    const reg = await agentBridge.handleExperience({
      action: "outcome",
      outcome: "regression",
      recalled_ids: [idB],
      session: "sess-3",
      summary: "Probe inspection missed OOMKill root cause",
    });
    expect(reg).toMatchObject({
      demoted: [idB],
      flagged: [idB],
      questions_queued: 1,
      promotion_eligible: [],
    });
    expect(engine.experiences.getExperience(idB)?.outcome).toBe("failed");

    const qs = await agentBridge.handleExperience({ action: "questions", limit: 10 });
    expect((qs["questions"] as { engram_id: string; kind: string }[]).some((q) => q.engram_id === idB && q.kind === "fact")).toBe(true);

    // User correction on idA demotes & flags it, removing promotion eligibility.
    const corr = await agentBridge.handleExperience({
      action: "outcome",
      outcome: "user_correction",
      recalled_ids: [idA],
      session: "sess-4",
      summary: "User corrected rollback threshold to 0.5 percent",
    });
    expect(corr).toMatchObject({
      demoted: [idA],
      flagged: [idA],
      questions_queued: 1,
      promotion_eligible: [],
    });
    const traceAfterCorr = await agentBridge.handleExperience({ action: "trace", id: idA });
    expect(traceAfterCorr["outcome_summary"]).toMatchObject({
      outcome: "failed",
      user_corrections: 1,
      flagged: true,
      flag_reason: "user_correction",
      promotion_eligible: false,
    });

    // Rejected draft soft-flags a fresh engram without immediate failure.
    const recC = await agentBridge.handleExperience({
      action: "record",
      domain: "deploy",
      scope_key: "docs",
      sensitivity: "personal",
      condition: "write postmortem summary",
      recommendation: "lead with timeline before impact",
      outcome: "observed",
      confidence: 0.65,
    });
    const idC = (recC["experience"] as { id: string }).id;
    const rej = await agentBridge.handleExperience({
      action: "outcome",
      outcome: "rejected_draft",
      recalled_ids: [idC],
      session: "sess-5",
    });
    expect(rej).toMatchObject({ demoted: [], flagged: [idC], questions_queued: 0 });
    expect(engine.experiences.getExperience(idC)?.outcome).toBe("observed");
  });

  test("fails closed on missing grants, invalid arguments, sensitivity escalation, and over-ceiling engrams", async () => {
    const { running, engine } = live();
    const ownerBridge = createMemtBridge(running.owner(), engine);
    const personalBridge = createMemtBridge(running.agent("reader-personal"), engine);
    cleanups.unshift(() => ownerBridge.close(), () => personalBridge.close());

    const privId = (
      (await ownerBridge.handleExperience({
        action: "record",
        domain: "sec",
        sensitivity: "private",
        condition: "private secret rotation step",
        recommendation: "never expose to personal agent",
      }))["experience"] as { id: string }
    ).id;
    const persId = (
      (await ownerBridge.handleExperience({
        action: "record",
        domain: "sec",
        sensitivity: "personal",
        condition: "personal rotation reminder",
        recommendation: "rotate personal API key quarterly",
      }))["experience"] as { id: string }
    ).id;

    // 1. Read-only agent (no propose) and propose-only agent (no search/context_packet) both fail closed.
    setGrant(running.db, "search-only", { ceiling: "private", tools: ["search", "context_packet"] });
    const readOnlyBridge = createMemtBridge(running.agent("search-only"), engine);
    cleanups.unshift(() => readOnlyBridge.close());
    await expectServeError(
      () => readOnlyBridge.handleExperience({ action: "outcome", outcome: "verified_win", recalled_ids: [persId] }),
      "tool_not_granted",
    );

    setGrant(running.db, "search-only", { ceiling: "private", tools: ["propose"] });
    await expectServeError(
      () => readOnlyBridge.handleExperience({ action: "outcome", outcome: "verified_win", recalled_ids: [persId] }),
      "tool_not_granted",
    );

    // 2. Invalid arguments fail closed.
    await expectServeError(
      () => personalBridge.handleExperience({ action: "outcome", outcome: "invalid_kind", recalled_ids: [persId] }),
      "invalid_arguments",
    );
    await expectServeError(
      () => personalBridge.handleExperience({ action: "outcome", outcome: "verified_win", recalled_ids: [] }),
      "invalid_arguments",
    );

    // 3. Sensitivity escalation fails closed.
    await expectServeError(
      () =>
        personalBridge.handleExperience({
          action: "outcome",
          outcome: "verified_win",
          recalled_ids: [persId],
          sensitivity: "private",
        }),
      "tool_not_granted",
    );

    // 4. Over-ceiling engram is indistinguishable from missing ID and stays completely untouched.
    const forPrivate = await personalBridge.handleExperience({
      action: "outcome",
      outcome: "regression",
      recalled_ids: [privId],
      session: "probe-1",
    });
    const forMissing = await personalBridge.handleExperience({
      action: "outcome",
      outcome: "regression",
      recalled_ids: ["exp_missing_id"],
      session: "probe-2",
    });
    expect(forPrivate["unknown"]).toEqual([privId]);
    expect(forPrivate["demoted"]).toEqual(forMissing["demoted"]);
    expect(forPrivate["flagged"]).toEqual(forMissing["flagged"]);
    expect(engine.experiences.getExperience(privId)?.outcome).toBe("observed");
    expect(engine.experiences.getExperience(privId)?.use_count).toBe(0);

    // 5. Private-sensitivity owner outcome on personal engram never leaks into personal caller's trace.
    await ownerBridge.handleExperience({
      action: "outcome",
      outcome: "verified_win",
      recalled_ids: [persId],
      sensitivity: "private",
      session: "owner-secret-sess",
    });
    const ownerTrace = await ownerBridge.handleExperience({ action: "trace", id: persId });
    const personalTrace = await personalBridge.handleExperience({ action: "trace", id: persId });
    expect((ownerTrace["outcome_summary"] as { verified_wins: number }).verified_wins).toBe(1);
    expect((personalTrace["outcome_summary"] as { verified_wins: number }).verified_wins).toBe(0);
  });

  test("enforces harness-sim explicit-scope isolation and live event_purges custody over MCP bridge", async () => {
    const running = (fixture = mcpFixture());
    const uninitializedBridge = createMemtBridge(running.agent("reader-private"));
    cleanups.unshift(() => uninitializedBridge.close());

    // Domain alias fails closed BEFORE creating a disk registry.
    await expectServeError(
      () =>
        uninitializedBridge.handleExperience({
          action: "outcome",
          outcome: "verified_win",
          recalled_ids: ["exp_any"],
          domain: "Harness-Sim",
          scope_key: "sim-alpha",
        }),
      "invalid_arguments",
    );
    expect(existsSync(defaultMemtRegistryPath(running.vaultPath))).toBe(false);

    const engine = createMemtEngine(running.vaultPath, { env: {} });
    cleanups.push(() => engine.close());
    const privBridge = createMemtBridge(running.agent("reader-private"), engine);
    cleanups.unshift(() => privBridge.close());

    const simId = engine.experiences.recordExperience({
      domain: "harness-sim",
      scope_key: "sim-alpha",
      sensitivity: "private",
      condition: "alpha trial",
      recommendation: "keep isolated",
      outcome: "observed",
      confidence: 0.6,
    }).experience.id;

    // Unscoped outcome hides harness-sim record.
    const unscoped = await privBridge.handleExperience({
      action: "outcome",
      outcome: "regression",
      recalled_ids: [simId],
      session: "unscoped-1",
    });
    expect(unscoped["unknown"]).toEqual([simId]);
    expect(engine.experiences.getExperience(simId)?.outcome).toBe("observed");

    // Live event_purges withdrawal on outcome evidence_refs and on recalled engrams.
    const outcomeEvent = accept(running.db, {
      schema: "kizuki.event/v1",
      connector_id: "fixture",
      source_record_id: "rec-outcome-ev",
      kind: "message",
      occurred_at: "2026-03-02T10:00:00Z",
      observed_at: "2026-03-02T10:05:00Z",
      text: "outcome verification log",
      subjects: [{ subject_id: "person:ada", role: "from" }],
      sensitivity_hint: "public",
      deleted: false,
      attachments: [],
      metadata: {},
    });
    expect(outcomeEvent.status).toBe("stored");
    const outcomeEventId = outcomeEvent.status === "stored" ? outcomeEvent.event.event_id : "";

    const citedId = engine.experiences.recordExperience({
      domain: "ops",
      scope_key: "general",
      sensitivity: "personal",
      condition: "live cited procedure",
      recommendation: "check live ledger",
      outcome: "observed",
      confidence: 0.65,
      citations: ["event:" + running.eventId],
    }).experience.id;

    // Fabricated/nonexistent event reference fails closed.
    await expectServeError(
      () =>
        privBridge.handleExperience({
          action: "outcome",
          outcome: "verified_win",
          recalled_ids: [citedId],
          session: "cited-bad",
          citations: ["event:ev_does_not_exist"],
        }),
      "tool_not_granted",
    );

    await privBridge.handleExperience({
      action: "outcome",
      outcome: "verified_win",
      recalled_ids: [citedId],
      session: "cited-s1",
      citations: ["event:" + outcomeEventId],
    });
    const beforePurgeTrace = await privBridge.handleExperience({ action: "trace", id: citedId });
    expect((beforePurgeTrace["outcome_summary"] as { verified_wins: number }).verified_wins).toBe(1);

    // Withdraw outcomeEventId in event_purges -> immediately hidden before consolidate runs!
    running.db.query(
      `INSERT INTO event_purges (receipt_id, event_id, connector_id, reason, purged_at)
       VALUES ('rcpt_out_1', ?, 'fixture', 'owner_erasure', '2026-10-05T00:00:00Z')`,
    ).run(outcomeEventId);
    const afterWithdrawTrace = await privBridge.handleExperience({ action: "trace", id: citedId });
    expect((afterWithdrawTrace["outcome_summary"] as { verified_wins: number }).verified_wins).toBe(0);

    // Consolidate physically purges the withdrawn session outcome.
    await privBridge.handleExperience({ action: "consolidate" });
    expect(engine.listSessionOutcomes({ sensitivityCeiling: "private", sessionKey: "reader-private:cited-s1" })).toEqual([]);

    // Trying to record an outcome citing a purged event fails closed.
    await expectServeError(
      () =>
        privBridge.handleExperience({
          action: "outcome",
          outcome: "verified_win",
          recalled_ids: [citedId],
          session: "cited-s2",
          citations: ["event:" + outcomeEventId],
        }),
      "tool_not_granted",
    );

    // Withdrawing the engram's own cited event makes it invisible to action "outcome".
    running.db.query(
      `INSERT INTO event_purges (receipt_id, event_id, connector_id, reason, purged_at)
       VALUES ('rcpt_exp_1', ?, 'fixture', 'owner_erasure', '2026-10-05T00:01:00Z')`,
    ).run(running.eventId);
    const onPurgedExp = await privBridge.handleExperience({
      action: "outcome",
      outcome: "regression",
      recalled_ids: [citedId],
      session: "cited-s3",
    });
    expect(onPurgedExp["unknown"]).toEqual([citedId]);
    expect(engine.experiences.getExperience(citedId)?.outcome).toBe("observed");
  });

  test("Round 2 MCP security regressions: sensitivity clamp, harness-sim non-private skip, idempotency non-oracle & replay equivalence, and multi-engram purge custody", async () => {
    const { running, engine } = live();
    const ownerBridge = createMemtBridge(running.owner(), engine);
    const personalBridge = createMemtBridge(running.agent("reader-personal"), engine);
    cleanups.unshift(() => ownerBridge.close(), () => personalBridge.close());

    const privExp = (
      (await ownerBridge.handleExperience({
        action: "record",
        domain: "sec",
        scope_key: "vault",
        sensitivity: "private",
        condition: "private key rotation procedure",
        recommendation: "rotate key with owner hardware token",
      }))["experience"] as { id: string }
    ).id;
    const pubExp = (
      (await ownerBridge.handleExperience({
        action: "record",
        domain: "sec",
        scope_key: "docs",
        sensitivity: "public",
        condition: "public release note format",
        recommendation: "include migration checklist",
      }))["experience"] as { id: string }
    ).id;
    const persExp = (
      (await personalBridge.handleExperience({
        action: "record",
        domain: "ops",
        scope_key: "deploy",
        sensitivity: "personal",
        condition: "personal deploy precheck",
        recommendation: "verify canary dashboard",
      }))["experience"] as { id: string }
    ).id;
    const simExp = engine.experiences.recordExperience({
      domain: "harness-sim",
      scope_key: "sim-alpha",
      sensitivity: "private",
      condition: "alpha benchmark tuning",
      recommendation: "keep private",
      outcome: "observed",
      confidence: 0.6,
    }).experience.id;

    // Defect 1a (MCP): sensitivity downgrade attempt ("public") with private engram clamps up to "private".
    const clampedByExp = await ownerBridge.handleExperience({
      action: "outcome",
      outcome: "verified_win",
      recalled_ids: [pubExp, privExp],
      sensitivity: "public",
      session: "clamp-exp",
      summary: "used private vault key",
    });
    expect(clampedByExp["sensitivity"]).toBe("private");
    expect(engine.listSessionOutcomes({ sensitivityCeiling: "public", sessionKey: "owner:clamp-exp" })).toEqual([]);
    expect(engine.listSessionOutcomes({ sensitivityCeiling: "personal", sessionKey: "owner:clamp-exp" })).toEqual([]);

    // Defect 1b (MCP): sensitivity downgrade attempt ("public") with a private cited event also clamps up to "private".
    const privEv = accept(running.db, {
      schema: "kizuki.event/v1",
      connector_id: "fixture",
      source_record_id: "rec-priv-ev",
      kind: "message",
      occurred_at: "2026-03-02T11:00:00Z",
      observed_at: "2026-03-02T11:05:00Z",
      text: "private incident debrief",
      subjects: [{ subject_id: "person:ada", role: "from" }],
      sensitivity_hint: "private",
      deleted: false,
      attachments: [],
      metadata: {},
    });
    expect(privEv.status).toBe("stored");
    const privEvId = privEv.status === "stored" ? privEv.event.event_id : "";
    const clampedByEv = await ownerBridge.handleExperience({
      action: "outcome",
      outcome: "verified_win",
      recalled_ids: [pubExp],
      sensitivity: "public",
      citations: ["event:" + privEvId],
      session: "clamp-ev",
    });
    expect(clampedByEv["sensitivity"]).toBe("private");

    // Defect 1c (MCP): harness-sim project scope forces "private" for owner and skips inserting rows for non-private agent or missing scope.
    const simOwner = await ownerBridge.handleExperience({
      action: "outcome",
      outcome: "verified_win",
      recalled_ids: [simExp],
      domain: "harness-sim",
      scope_key: "sim-alpha",
      sensitivity: "public",
      session: "sim-owner",
    });
    expect(simOwner["sensitivity"]).toBe("private");
    expect(simOwner["reinforced"]).toEqual([simExp]);

    const simNonPriv = await personalBridge.handleExperience({
      action: "outcome",
      outcome: "verified_win",
      recalled_ids: [simExp],
      domain: "harness-sim",
      scope_key: "sim-alpha",
      session: "sim-non-priv",
    });
    expect(simNonPriv["outcome_id"]).toBeNull();
    expect(simNonPriv["unknown"]).toEqual([simExp]);
    expect(
      engine.listSessionOutcomes({ sensitivityCeiling: "private", sessionKey: "reader-personal:sim-non-priv" }),
    ).toEqual([]);

    const simNoScope = await ownerBridge.handleExperience({
      action: "outcome",
      outcome: "verified_win",
      recalled_ids: [simExp],
      domain: "harness-sim",
      session: "sim-no-scope",
    });
    expect(simNoScope["outcome_id"]).toBeNull();
    expect(simNoScope["unknown"]).toEqual([simExp]);
    expect(
      engine.listSessionOutcomes({ sensitivityCeiling: "private", sessionKey: "owner:sim-no-scope" }),
    ).toEqual([]);

    // Defect 3 (MCP): grant downgrade from private -> personal cannot observe hidden idempotencyKey as tool_not_granted oracle.
    setGrant(running.db, "reader-private", {
      ceiling: "private",
      tools: ["search", "context_packet", "propose"],
    });
    const downgradeBridge = createMemtBridge(running.agent("reader-private"), engine);
    cleanups.unshift(() => downgradeBridge.close());

    const beforeDowngrade = await downgradeBridge.handleExperience({
      action: "outcome",
      outcome: "verified_win",
      recalled_ids: [privExp],
      session: "dg-sess",
      idempotency_key: "k-dg",
    });
    expect(beforeDowngrade["sensitivity"]).toBe("private");

    // Lower the agent's grant ceiling to personal; reusing (dg-sess, k-dg) MUST succeed cleanly (zero oracle!).
    setGrant(running.db, "reader-private", {
      ceiling: "personal",
      tools: ["search", "context_packet", "propose"],
    });
    const afterDowngrade = await downgradeBridge.handleExperience({
      action: "outcome",
      outcome: "verified_win",
      recalled_ids: [persExp],
      session: "dg-sess",
      idempotency_key: "k-dg",
    });
    expect(afterDowngrade["idempotent_replay"]).toBe(false);
    expect(afterDowngrade["outcome_id"]).not.toBe(beforeDowngrade["outcome_id"]);
    expect(afterDowngrade["reinforced"]).toEqual([persExp]);

    // Defect 3 (MCP): canonical fingerprint mismatch throws invalid_arguments, while already_this_session matches on replay.
    await expectServeError(
      () =>
        downgradeBridge.handleExperience({
          action: "outcome",
          outcome: "verified_win",
          recalled_ids: [pubExp],
          session: "dg-sess",
          idempotency_key: "k-dg",
        }),
      "invalid_arguments",
    );

    const neutralInitial = await downgradeBridge.handleExperience({
      action: "outcome",
      outcome: "verified_win",
      recalled_ids: [persExp, pubExp],
      session: "dg-sess",
      idempotency_key: "k-dg-neutral",
    });
    expect(neutralInitial["already_this_session"]).toEqual([persExp]);
    expect(neutralInitial["reinforced"]).toEqual([pubExp]);

    const neutralReplay = await downgradeBridge.handleExperience({
      action: "outcome",
      outcome: "verified_win",
      recalled_ids: [pubExp, persExp],
      session: "dg-sess",
      idempotency_key: "k-dg-neutral",
    });
    expect(neutralReplay["idempotent_replay"]).toBe(true);
    expect(neutralReplay["outcome_id"]).toBe(neutralInitial["outcome_id"]);
    expect(neutralReplay["already_this_session"]).toEqual([persExp]);
    expect(neutralReplay["reinforced"]).toEqual([pubExp]);

    // Defect 2 (MCP): withdrawn-evidence outcome never blocks same-session recording before consolidate runs.
    const liveEv = accept(running.db, {
      schema: "kizuki.event/v1",
      connector_id: "fixture",
      source_record_id: "rec-live-ev",
      kind: "message",
      occurred_at: "2026-03-02T12:00:00Z",
      observed_at: "2026-03-02T12:05:00Z",
      text: "live deploy verification",
      subjects: [{ subject_id: "person:ada", role: "from" }],
      sensitivity_hint: "public",
      deleted: false,
      attachments: [],
      metadata: {},
    });
    expect(liveEv.status).toBe("stored");
    const liveEvId = liveEv.status === "stored" ? liveEv.event.event_id : "";

    await personalBridge.handleExperience({
      action: "outcome",
      outcome: "verified_win",
      recalled_ids: [persExp],
      session: "withdraw-oracle-sess",
      idempotency_key: "k-withdraw-oracle",
      citations: ["event:" + liveEvId],
    });
    running.db.query(
      `INSERT INTO event_purges (receipt_id, event_id, connector_id, reason, purged_at)
       VALUES ('rcpt_withdraw_oracle', ?, 'fixture', 'owner_erasure', '2026-10-06T00:00:00Z')`,
    ).run(liveEvId);

    // Same session + same idempotency_key MUST succeed (neither blocked by alreadyThisSession nor colliding on idempotency_key).
    const postWithdraw = await personalBridge.handleExperience({
      action: "outcome",
      outcome: "verified_win",
      recalled_ids: [persExp],
      session: "withdraw-oracle-sess",
      idempotency_key: "k-withdraw-oracle",
    });
    expect(postWithdraw["idempotent_replay"]).toBe(false);
    expect(postWithdraw["already_this_session"]).toEqual([]);
    expect(postWithdraw["reinforced"]).toEqual([persExp]);

    // Defect 5 (MCP): consolidate purges multi-engram outcomes tainted by a purged linked engram's citation.
    const taintedExp = engine.experiences.recordExperience({
      domain: "ops",
      scope_key: "deploy",
      sensitivity: "personal",
      condition: "tainted linked engram",
      recommendation: "must purge outcomes referencing this",
      citations: ["event:" + running.eventId],
    }).experience.id;
    await personalBridge.handleExperience({
      action: "outcome",
      outcome: "verified_win",
      recalled_ids: [taintedExp, persExp],
      session: "multi-taint-sess",
      summary: "combined outcome citing taintedExp implicitly",
    });
    running.db.query(
      `INSERT INTO event_purges (receipt_id, event_id, connector_id, reason, purged_at)
       VALUES ('rcpt_multi_taint', ?, 'fixture', 'owner_erasure', '2026-10-06T01:00:00Z')`,
    ).run(running.eventId);
    await ownerBridge.handleExperience({ action: "consolidate" });
    expect(engine.experiences.getExperience(taintedExp)).toBeNull();
    expect(engine.experiences.getExperience(persExp)).not.toBeNull();
    expect(
      engine.listSessionOutcomes({ sensitivityCeiling: "private", sessionKey: "reader-personal:multi-taint-sess" }),
    ).toEqual([]);
  });
});
