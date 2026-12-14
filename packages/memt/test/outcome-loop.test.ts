import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_OUTCOME_PROMOTION_POLICY,
  ExperienceBank,
  HARNESS_EXPERIMENT_DOMAIN,
  MemtEngine,
  buildMinimalSafetensorsBuffer,
  computeOutcomeTransition,
  createMemtEngine,
  demoteTrace,
  evaluatePromotionEligibility,
  hasSessionOutcomeSchema,
  openMemtRegistryDb,
  resolveOutcomePromotionPolicy,
  type MemTClient,
  type RecordExperienceInput,
  type TraceState,
} from "../src/index";
import { sha256Hex } from "../src/db";

const tempRoot = mkdtempSync(join(tmpdir(), "kizuki-memt-outcome-"));
chmodSync(tempRoot, 0o700);
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

const BASE_MS = Date.parse("2026-06-01T00:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (day: number, hour = 12): Date => new Date(BASE_MS + day * DAY + hour * HOUR);

function seed(
  bank: ExperienceBank,
  overrides: Partial<RecordExperienceInput> & { readonly condition: string },
  day = 0,
): string {
  return bank.recordExperience({
    domain: "ops",
    scope_key: "deploy",
    sensitivity: "work",
    recommendation: `Handle ${overrides.condition}`,
    outcome: "observed",
    confidence: 0.6,
    now: at(day).toISOString(),
    ...overrides,
  }).experience.id;
}

function count(db: Database, sql: string, ...params: string[]): number {
  return db.query<{ n: number }, string[]>(sql).get(...params)?.n ?? 0;
}

describe("pure outcome-loop dynamics", () => {
  test("computeOutcomeTransition handles all four outcome kinds and duplicate sessions deterministically", () => {
    const win = computeOutcomeTransition({
      currentOutcome: "observed",
      currentConfidence: 0.6,
      outcomeKind: "verified_win",
      priorRejectedDrafts: 0,
      priorVerifiedWins: 0,
      alreadyRecordedInSession: false,
    });
    expect(win).toEqual({
      effect: "reinforced",
      nextOutcome: "observed",
      nextConfidence: 0.7,
      shouldReinforceTrace: true,
      shouldDemoteTrace: false,
      shouldQueueReview: false,
      flagged: false,
      demoted: false,
    });

    const dup = computeOutcomeTransition({
      currentOutcome: "observed",
      currentConfidence: 0.7,
      outcomeKind: "verified_win",
      priorRejectedDrafts: 0,
      priorVerifiedWins: 1,
      alreadyRecordedInSession: true,
    });
    expect(dup.effect).toBe("neutral");
    expect(dup.nextConfidence).toBe(0.7);
    expect(dup.shouldReinforceTrace).toBe(false);

    const reg = computeOutcomeTransition({
      currentOutcome: "verified",
      currentConfidence: 0.9,
      outcomeKind: "regression",
      priorRejectedDrafts: 0,
      priorVerifiedWins: 3,
      alreadyRecordedInSession: false,
    });
    expect(reg.effect).toBe("demoted");
    expect(reg.nextOutcome).toBe("failed");
    expect(reg.nextConfidence).toBeCloseTo(0.495, 6);
    expect(reg.flagged).toBe(true);
    expect(reg.demoted).toBe(true);
    expect(reg.shouldDemoteTrace).toBe(true);
    expect(reg.shouldQueueReview).toBe(true);

    const corr = computeOutcomeTransition({
      currentOutcome: "verified",
      currentConfidence: 0.9,
      outcomeKind: "user_correction",
      priorRejectedDrafts: 0,
      priorVerifiedWins: 2,
      alreadyRecordedInSession: false,
    });
    expect(corr.effect).toBe("demoted");
    expect(corr.nextOutcome).toBe("failed");
    expect(corr.nextConfidence).toBeCloseTo(0.63, 6);
    expect(corr.flagged).toBe(true);
    expect(corr.shouldQueueReview).toBe(true);

    const softReject = computeOutcomeTransition({
      currentOutcome: "observed",
      currentConfidence: 0.6,
      outcomeKind: "rejected_draft",
      priorRejectedDrafts: 0,
      priorVerifiedWins: 0,
      alreadyRecordedInSession: false,
    });
    expect(softReject.effect).toBe("flagged");
    expect(softReject.nextOutcome).toBe("observed");
    expect(softReject.nextConfidence).toBeCloseTo(0.51, 6);
    expect(softReject.flagged).toBe(true);
    expect(softReject.demoted).toBe(false);
    expect(softReject.shouldQueueReview).toBe(false);

    const repeatReject = computeOutcomeTransition({
      currentOutcome: "observed",
      currentConfidence: 0.51,
      outcomeKind: "rejected_draft",
      priorRejectedDrafts: 1,
      priorVerifiedWins: 0,
      alreadyRecordedInSession: false,
    });
    expect(repeatReject.effect).toBe("demoted");
    expect(repeatReject.nextOutcome).toBe("failed");
    expect(repeatReject.demoted).toBe(true);
    expect(repeatReject.shouldQueueReview).toBe(true);

    const verifiedReject = computeOutcomeTransition({
      currentOutcome: "verified",
      currentConfidence: 0.85,
      outcomeKind: "rejected_draft",
      priorRejectedDrafts: 0,
      priorVerifiedWins: 2,
      alreadyRecordedInSession: false,
    });
    expect(verifiedReject.effect).toBe("demoted");
    expect(verifiedReject.nextOutcome).toBe("observed");
    expect(verifiedReject.demoted).toBe(true);
  });

  test("demoteTrace attenuates strength/accessibility/stability while keeping trace invariants", () => {
    const base: TraceState = {
      strength: 0.8,
      stability: 0.5,
      accessibility: 0.9,
      asOfLivedHours: 42,
      useCount: 4,
      spacedUses: 3.5,
      lastUsedAt: at(1).toISOString(),
    };
    const reg = demoteTrace(base, "regression");
    const corr = demoteTrace(base, "user_correction");
    const rej = demoteTrace(base, "rejected_draft");

    expect(reg.strength).toBeLessThan(corr.strength);
    expect(corr.strength).toBeLessThan(rej.strength);
    expect(rej.strength).toBeLessThan(base.strength);
    expect(reg.accessibility).toBeLessThan(corr.accessibility);
    expect(corr.accessibility).toBeLessThan(rej.accessibility);
    expect(reg.useCount).toBe(base.useCount);
    expect(reg.asOfLivedHours).toBe(base.asOfLivedHours);
    expect(reg.lastUsedAt).toBe(base.lastUsedAt);
  });

  test("promotion policy validation and eligibility blockers are exact and deterministic", () => {
    expect(resolveOutcomePromotionPolicy()).toEqual(DEFAULT_OUTCOME_PROMOTION_POLICY);
    expect(() => resolveOutcomePromotionPolicy({ minVerifiedWins: 0 })).toThrow(RangeError);
    expect(() => resolveOutcomePromotionPolicy({ minConfidence: 1.5 })).toThrow(RangeError);
    expect(() => resolveOutcomePromotionPolicy({ minWinRate: -0.1 })).toThrow(RangeError);
    expect(() => resolveOutcomePromotionPolicy({ maxRegressions: -1 })).toThrow(RangeError);

    const eligible = evaluatePromotionEligibility({
      experienceId: "exp_1",
      outcome: "observed",
      confidence: 0.8,
      isFrozenExperiment: false,
      verifiedWins: 2,
      distinctWinSessions: 2,
      userCorrections: 0,
      regressions: 0,
      rejectedDrafts: 0,
      lastOutcomeKind: "verified_win",
      lastOutcomeAt: at(2).toISOString(),
    });
    expect(eligible.promotionEligible).toBe(true);
    expect(eligible.promotionBlockers).toEqual([]);

    const blocked = evaluatePromotionEligibility({
      experienceId: "exp_2",
      outcome: "failed",
      confidence: 0.4,
      isFrozenExperiment: true,
      verifiedWins: 1,
      distinctWinSessions: 1,
      userCorrections: 1,
      regressions: 1,
      rejectedDrafts: 0,
      lastOutcomeKind: "regression",
      lastOutcomeAt: at(2).toISOString(),
    });
    expect(blocked.promotionEligible).toBe(false);
    expect(blocked.flagged).toBe(true);
    expect(blocked.flagReason).toBe("regression");
    expect(blocked.promotionBlockers).toEqual([
      "frozen_experiment",
      "failed",
      "has_regression",
      "has_user_correction",
      "flagged",
      "insufficient_wins",
      "low_confidence",
      "low_win_rate",
    ]);
  });
});

describe("ExperienceBank & MemtEngine closed-loop outcome recording", () => {
  test("verified_win reinforces engrams, forms co-activation links, prevents same-session farming, and unlocks promotion eligibility", () => {
    const db = openMemtRegistryDb(":memory:");
    const bank = new ExperienceBank({ db });
    try {
      expect(hasSessionOutcomeSchema(db)).toBe(true);
      const a = seed(bank, { condition: "canary latency spikes on deploy", embedding: [1, 0, 0, 0] });
      const b = seed(bank, { condition: "drain ingress pool before restart", embedding: [0, 1, 0, 0] });

      // Session 1: first verified win reinforces both and links them, not yet promotion-eligible.
      const s1 = bank.recordOutcome({
        sessionKey: "session-1",
        outcome: "verified_win",
        recalledIds: [a, b],
        sensitivityCeiling: "work",
        summary: "Canary rollout passed latency SLO",
        idempotencyKey: "win-1",
        now: at(1),
      });
      expect(s1.idempotentReplay).toBe(false);
      expect(s1.reinforced).toEqual([a, b]);
      expect(s1.demoted).toEqual([]);
      expect(s1.flagged).toEqual([]);
      expect(s1.linksFormed).toBe(1);
      expect(s1.promotionEligible).toEqual([]);
      expect(s1.promoted).toEqual([]);
      expect(bank.getExperience(a)!.confidence).toBeCloseTo(0.7, 6);
      expect(bank.getExperience(a)!.use_count).toBe(1);
      expect(bank.linksOf(a)).toContainEqual(
        expect.objectContaining({ relation: "co_activated", formedBy: "outcome" }),
      );

      // Idempotent replay returns same outcome with zero mutation.
      const replay = bank.recordOutcome({
        sessionKey: "session-1",
        outcome: "verified_win",
        recalledIds: [a, b],
        sensitivityCeiling: "work",
        idempotencyKey: "win-1",
        now: at(1, 13),
      });
      expect(replay.idempotentReplay).toBe(true);
      expect(replay.outcomeRecord.id).toBe(s1.outcomeRecord.id);
      expect(bank.getExperience(a)!.confidence).toBeCloseTo(0.7, 6);
      expect(bank.getExperience(a)!.use_count).toBe(1);

      // Conflicting idempotency key throws RangeError.
      expect(() =>
        bank.recordOutcome({
          sessionKey: "session-1",
          outcome: "regression",
          recalledIds: [a],
          sensitivityCeiling: "work",
          idempotencyKey: "win-1",
          now: at(1, 14),
        }),
      ).toThrow(RangeError);

      // Same-session second call without idempotencyKey cannot farm confidence or win count.
      const farm = bank.recordOutcome({
        sessionKey: "session-1",
        outcome: "verified_win",
        recalledIds: [a],
        sensitivityCeiling: "work",
        now: at(1, 15),
      });
      expect(farm.alreadyThisSession).toEqual([a]);
      expect(farm.reinforced).toEqual([]);
      expect(bank.getExperience(a)!.confidence).toBeCloseTo(0.7, 6);
      expect(bank.getOutcomeSummary(a, { sensitivityCeiling: "work" })?.distinctWinSessions).toBe(1);

      // Explicit prior recordUse in session-2 + verified_win in session-2 does not double-increment use_count.
      bank.recordUse({ ids: [a], sessionKey: "session-2", now: at(2, 10), sensitivityCeiling: "work" });
      expect(bank.getExperience(a)!.use_count).toBe(2);

      const s2 = bank.recordOutcome({
        sessionKey: "session-2",
        outcome: "verified_win",
        recalledIds: [a, b],
        sensitivityCeiling: "work",
        autoPromote: true,
        now: at(2, 12),
      });
      expect(s2.reinforced).toEqual([a, b]);
      expect(s2.promotionEligible).toEqual([a, b]);
      expect(s2.promoted).toEqual([a, b]);
      expect(bank.getExperience(a)!.use_count).toBe(2);
      expect(bank.getExperience(b)!.use_count).toBe(2);
      expect(bank.getExperience(a)!.outcome).toBe("verified");
      expect(bank.getExperience(b)!.outcome).toBe("verified");
      expect(bank.getExperience(a)!.confidence).toBeCloseTo(0.8, 6);

      const eligible = bank.listPromotionEligible({ sensitivityCeiling: "work" });
      expect(eligible.map((e) => e.experienceId).sort()).toEqual([a, b].sort());
      expect(eligible.every((e) => e.promotionEligible && e.distinctWinSessions === 2)).toBe(true);

      // Legacy 3-argument recordOutcome continues working identically.
      const legacy = bank.recordOutcome(a, "verified", { verification: "manual signoff", now: at(2, 14).toISOString() });
      expect(legacy?.verification).toBe("manual signoff");
    } finally {
      db.close();
    }
  });

  test("regression and user_correction demote, flag, sink ranking, and queue/reopen fact review questions", () => {
    const db = openMemtRegistryDb(":memory:");
    const bank = new ExperienceBank({ db });
    try {
      const winner = seed(bank, {
        scope_key: "cold-boot",
        condition: "cache stampede during cold boot",
        recommendation: "enable request coalescing on cold boot",
        outcome: "verified",
        confidence: 0.85,
        embedding: [0.99, 0.14, 0, 0],
      });
      const regressed = seed(bank, {
        scope_key: "warm-restart",
        condition: "cache stampede during warm restart",
        recommendation: "flush all cache shards during warm restart",
        outcome: "verified",
        confidence: 0.9,
        embedding: [1, 0, 0, 0],
      });
      expect(regressed).not.toBe(winner);
      const corrected = seed(bank, {
        condition: "TLS renewal fails on edge node",
        recommendation: "disable OCSP stapling on edge",
        outcome: "verified",
        confidence: 0.88,
      });

      // Populate hot vector cache + traces before demotion.
      bank.recordUse({ ids: [winner, regressed, corrected], sessionKey: "warmup", now: at(1) });
      const beforeRegTrace = bank.getTrace(regressed, at(1, 13))!;
      const beforeHits = bank.searchExperiences({
        query: "",
        queryVector: [1, 0, 0, 0],
        sensitivityCeiling: "work",
        now: at(1, 13),
      });
      expect(beforeHits[0]!.experience.id).toBe(regressed);

      // Record regression against regressed engram.
      const regRes = bank.recordOutcome({
        sessionKey: "session-reg",
        outcome: "regression",
        recalledIds: [regressed],
        sensitivityCeiling: "work",
        summary: "Flushing shards doubled p99 latency",
        now: at(2),
      });
      expect(regRes.demoted).toEqual([regressed]);
      expect(regRes.flagged).toEqual([regressed]);
      expect(regRes.questionsQueued).toBe(1);
      expect(regRes.promotionEligible).toEqual([]);
      expect(bank.getExperience(regressed)!.outcome).toBe("failed");
      expect(bank.getExperience(regressed)!.confidence).toBeCloseTo(0.495, 6);

      const afterRegTrace = bank.getTrace(regressed, at(2, 13))!;
      expect(afterRegTrace.strength).toBeLessThan(beforeRegTrace.strength);
      expect(afterRegTrace.accessibility).toBeLessThan(beforeRegTrace.accessibility);

      // Hot vector cache reflects demotion immediately; winner now outranks regressed.
      const afterHits = bank.searchExperiences({
        query: "",
        queryVector: [1, 0, 0, 0],
        sensitivityCeiling: "work",
        now: at(2, 13),
      });
      expect(afterHits[0]!.experience.id).toBe(winner);
      expect(bank.getUninternalizedExperiences({ sensitivityCeiling: "work" }).map((e) => e.id)).not.toContain(regressed);

      // Open fact question was queued automatically.
      const openQs = bank.openQuestions({ sensitivityCeiling: "work" });
      const regQ = openQs.find((q) => q.experienceId === regressed);
      expect(regQ?.kind).toBe("fact");

      // Answer the question "still_true", then trigger a second regression in another session -> reopens question!
      bank.answerQuestion({
        questionId: regQ!.id,
        verdict: "still_true",
        sessionKey: "review-1",
        sensitivityCeiling: "work",
        now: at(3),
      });
      expect(bank.openQuestions({ sensitivityCeiling: "work" }).find((q) => q.experienceId === regressed)).toBeUndefined();

      const regRes2 = bank.recordOutcome({
        sessionKey: "session-reg-2",
        outcome: "regression",
        recalledIds: [regressed],
        sensitivityCeiling: "work",
        now: at(4),
      });
      expect(regRes2.questionsQueued).toBe(1);
      expect(bank.openQuestions({ sensitivityCeiling: "work" }).find((q) => q.experienceId === regressed)?.status).toBe("open");

      // Record user_correction against corrected engram.
      const corrRes = bank.recordOutcome({
        sessionKey: "session-corr",
        outcome: "user_correction",
        recalledIds: [corrected],
        sensitivityCeiling: "work",
        summary: "User instructed: never disable OCSP stapling",
        now: at(2, 14),
      });
      expect(corrRes.demoted).toEqual([corrected]);
      expect(corrRes.flagged).toEqual([corrected]);
      expect(corrRes.questionsQueued).toBe(1);
      expect(bank.getExperience(corrected)!.outcome).toBe("failed");
      expect(bank.getOutcomeSummary(corrected, { sensitivityCeiling: "work" })).toMatchObject({
        userCorrections: 1,
        flagged: true,
        flagReason: "user_correction",
        promotionEligible: false,
      });
    } finally {
      db.close();
    }
  });

  test("rejected_draft soft-flags with recovery on sustained wins, and demotes on repeated rejections", () => {
    const bank = new ExperienceBank({ dbPath: ":memory:" });
    try {
      const recoverable = seed(bank, { condition: "draft release changelog", confidence: 0.65 });
      const repeated = seed(bank, { condition: "auto-format migration notes", confidence: 0.65 });

      const firstRej = bank.recordOutcome({
        sessionKey: "s1",
        outcome: "rejected_draft",
        recalledIds: [recoverable, repeated],
        sensitivityCeiling: "work",
        now: at(1),
      });
      expect(firstRej.flagged).toEqual([recoverable, repeated]);
      expect(firstRej.demoted).toEqual([]);
      expect(firstRej.questionsQueued).toBe(0);
      expect(bank.getExperience(recoverable)!.outcome).toBe("observed");
      expect(bank.getOutcomeSummary(recoverable, { sensitivityCeiling: "work" })).toMatchObject({
        rejectedDrafts: 1,
        flagged: true,
        flagReason: "rejected_draft",
        promotionEligible: false,
      });

      // Second consecutive rejection demotes `repeated` to failed and queues review.
      const secondRej = bank.recordOutcome({
        sessionKey: "s2",
        outcome: "rejected_draft",
        recalledIds: [repeated],
        sensitivityCeiling: "work",
        now: at(2),
      });
      expect(secondRej.demoted).toEqual([repeated]);
      expect(secondRej.questionsQueued).toBe(1);
      expect(bank.getExperience(repeated)!.outcome).toBe("failed");

      // Three distinct verified wins recover `recoverable` to winRate 0.75 & confidence >= 0.75.
      for (let i = 1; i <= 3; i += 1) {
        bank.recordOutcome({
          sessionKey: `win-${i}`,
          outcome: "verified_win",
          recalledIds: [recoverable],
          sensitivityCeiling: "work",
          now: at(2 + i),
        });
      }
      const recovered = bank.getOutcomeSummary(recoverable, { sensitivityCeiling: "work" })!;
      expect(recovered.verifiedWins).toBe(3);
      expect(recovered.rejectedDrafts).toBe(1);
      expect(recovered.winRate).toBeCloseTo(0.75, 6);
      expect(recovered.flagged).toBe(false);
      expect(recovered.flagReason).toBeNull();
      expect(recovered.promotionEligible).toBe(true);
    } finally {
      bank.close();
    }
  });

  test("preserves 100% harness-sim explicit-scope isolation and frozen experiment seals", () => {
    const db = openMemtRegistryDb(":memory:");
    const bank = new ExperienceBank({ db });
    try {
      const ordinary = seed(bank, { condition: "ordinary ops procedure" });
      const simNote = bank.recordExperience({
        domain: HARNESS_EXPERIMENT_DOMAIN,
        scope_key: "sim-alpha",
        sensitivity: "private",
        condition: "sim-alpha tuning note",
        recommendation: "keep alpha isolated",
        outcome: "observed",
        confidence: 0.6,
        now: at(0).toISOString(),
      }).experience.id;
      const simOther = bank.recordExperience({
        domain: HARNESS_EXPERIMENT_DOMAIN,
        scope_key: "sim-beta",
        sensitivity: "private",
        condition: "sim-beta tuning note",
        recommendation: "keep beta isolated",
        outcome: "observed",
        confidence: 0.6,
        now: at(0).toISOString(),
      }).experience.id;

      // Seed a frozen managed experiment attempt.
      const tag = (s: string) => sha256Hex(s).slice(0, 24);
      const problem = "isolation";
      const key = tag(`alpha:${problem}:1:idx`);
      const plan = {
        problem, round: 1, candidate: "idx", diagnosis: "slow lookup", edit: "add index",
        why: "faster", files: ["lib.rs"], model: "m", harness: "h", benchmark: "b",
        baseline: { ok: false }, predicted: ["ok"],
      };
      const initBody = JSON.stringify({ kind: "attempt", plan, verdict: null });
      const results = { ok: true };
      const receipt = sha256Hex(JSON.stringify(results));
      const fullBody = JSON.stringify({
        kind: "attempt",
        plan,
        verdict: { results, receipt, proof: sha256Hex("proof-1"), fixed: ["ok"], missed: [], regressions: [], passed: 1, total: 1, retained: true },
      });
      const frozen = bank.recordExperience({
        domain: HARNESS_EXPERIMENT_DOMAIN,
        scope_key: "sim-alpha",
        sensitivity: "private",
        outcome: "observed",
        condition: `simhistory simkey${tag(problem)} simid${key}`,
        recommendation: "Experiment evidence",
        verification: fullBody,
        citations: [
          `sha256:${sha256Hex(initBody)}`,
          `sha256:${receipt}`,
          `sim-plan:${sha256Hex(initBody)}`,
          `sim-verdict:${sha256Hex(fullBody)}`,
        ],
        now: at(0).toISOString(),
      }).experience;

      // 1. Domain aliases are rejected immediately.
      for (const alias of ["Harness-Sim", " harness-sim "]) {
        expect(() =>
          bank.recordOutcome({
            sessionKey: "s",
            outcome: "verified_win",
            recalledIds: [simNote],
            domain: alias,
            scopeKey: "sim-alpha",
          }),
        ).toThrow(TypeError);
      }

      // 2. Unscoped call treats harness-sim IDs as unknown (indistinguishable from missing).
      const unscoped = bank.recordOutcome({
        sessionKey: "s-unscoped",
        outcome: "regression",
        recalledIds: [simNote, frozen.id, "exp_missing"],
        sensitivityCeiling: "private",
        now: at(1),
      });
      expect(unscoped.unknown).toEqual([simNote, frozen.id, "exp_missing"]);
      expect(unscoped.demoted).toEqual([]);
      expect(bank.getExperience(simNote)!.outcome).toBe("observed");
      expect(bank.getExperience(frozen.id)).toEqual(frozen);

      // 3. Domain without scopeKey also hides all harness-sim records.
      const domainOnly = bank.recordOutcome({
        sessionKey: "s-domain-only",
        outcome: "regression",
        recalledIds: [simNote],
        domain: HARNESS_EXPERIMENT_DOMAIN,
        sensitivityCeiling: "private",
        now: at(1),
      });
      expect(domainOnly.unknown).toEqual([simNote]);

      // 4. Work ceiling hides private sim-alpha records even with explicit scope.
      const workScoped = bank.recordOutcome({
        sessionKey: "s-work",
        outcome: "verified_win",
        recalledIds: [simNote],
        domain: HARNESS_EXPERIMENT_DOMAIN,
        scopeKey: "sim-alpha",
        sensitivityCeiling: "work",
        now: at(1),
      });
      expect(workScoped.unknown).toEqual([simNote]);

      // 5. Explicit private sim-alpha scope mutates ONLY ordinary sim-alpha notes, skips frozen attempts, and hides sim-beta & ordinary domains.
      const scoped = bank.recordOutcome({
        sessionKey: "s-alpha-1",
        outcome: "verified_win",
        recalledIds: [simNote, frozen.id, simOther, ordinary],
        domain: HARNESS_EXPERIMENT_DOMAIN,
        scopeKey: "sim-alpha",
        sensitivityCeiling: "private",
        now: at(1),
      });
      expect(scoped.reinforced).toEqual([simNote]);
      expect(scoped.skipped).toEqual([frozen.id]);
      expect(scoped.unknown).toEqual([simOther, ordinary]);
      expect(bank.getExperience(frozen.id)).toEqual(frozen);

      bank.recordOutcome({
        sessionKey: "s-alpha-2",
        outcome: "verified_win",
        recalledIds: [simNote],
        domain: HARNESS_EXPERIMENT_DOMAIN,
        scopeKey: "sim-alpha",
        sensitivityCeiling: "private",
        now: at(2),
      });

      // 6. Unscoped queries never see harness-sim outcomes or promotion-eligible items.
      expect(bank.getOutcomeSummary(simNote, { sensitivityCeiling: "private" })).toBeNull();
      expect(bank.listPromotionEligible({ sensitivityCeiling: "private" })).toEqual([]);
      expect(bank.listSessionOutcomes({ sensitivityCeiling: "private" }).every((o) => o.domain !== HARNESS_EXPERIMENT_DOMAIN)).toBe(true);

      // Explicit sim-alpha query sees simNote as promotion-eligible, never frozen.
      const simEligible = bank.listPromotionEligible({
        sensitivityCeiling: "private",
        domain: HARNESS_EXPERIMENT_DOMAIN,
        scopeKey: "sim-alpha",
      });
      expect(simEligible.map((e) => e.experienceId)).toEqual([simNote]);
      expect(
        bank.getOutcomeSummary(frozen.id, {
          sensitivityCeiling: "private",
          domain: HARNESS_EXPERIMENT_DOMAIN,
          scopeKey: "sim-alpha",
        })?.promotionBlockers,
      ).toContain("frozen_experiment");
    } finally {
      db.close();
    }
  });

  test("enforces sensitivity ceilings, live evidence authorization, snapshot staleness, and complete purge custody", async () => {
    const dir = join(tempRoot, "custody-loop");
    const identity = { config_sha256: "b".repeat(64) };
    const client = {
      async getCapabilities() { return { epoch: "e1" }; },
      async getIdentity() { return identity; },
      async createSession() {
        const session = crypto.randomUUID();
        return {
          sessionId: session, epoch: "e1", identity, capabilities: { epoch: "e1" }, lease: "held", isClosed: false,
          async ingestDocument() { return { session, epoch: "e1", tokensCommitted: 12 }; },
          async saveSnapshot({ name, path }: { name: string; path: string }) {
            writeFileSync(path, buildMinimalSafetensorsBuffer({ identity: identity.config_sha256 }));
            return { session, epoch: "e1", snapshotName: name, snapshotPath: path };
          },
          async close() { this.isClosed = true; },
        };
      },
    };
    const engine = createMemtEngine(join(dir, "vault"), {
      dbPath: join(dir, "memt.sqlite"),
      env: {},
      client: client as unknown as MemTClient,
    });
    try {
      const workExp = engine.experiences.recordExperience({
        domain: "alpha",
        scope_key: "general",
        sensitivity: "work",
        condition: "queue backlog climbs",
        recommendation: "raise worker concurrency gradually",
        outcome: "verified",
        confidence: 0.9,
        citations: ["event:ev_work_1"],
        now: at(0).toISOString(),
      }).experience;
      const privateExp = engine.experiences.recordExperience({
        domain: "alpha",
        scope_key: "secret",
        sensitivity: "private",
        condition: "private incident playbook",
        recommendation: "rotate secret vault key",
        outcome: "observed",
        confidence: 0.7,
        citations: ["event:ev_priv_1"],
        now: at(0).toISOString(),
      }).experience;

      // Internalize workExp into a clean snapshot.
      const saved = await engine.internalizePartition({
        partitionKey: "alpha",
        domain: "alpha",
        sensitivityCeiling: "work",
      });
      expect(saved.internalized).toBe(true);
      expect(engine.snapshots.getSnapshot("alpha")?.taint_state).toBe("clean");

      // Work-ceiling caller cannot see or mutate privateExp, and cannot escalate outcome sensitivity.
      expect(() =>
        engine.recordOutcome({
          sessionKey: "s-bad",
          outcome: "verified_win",
          recalledIds: [workExp.id],
          sensitivityCeiling: "work",
          sensitivity: "private",
        }),
      ).toThrow(/exceeds ceiling/);

      const workTry = engine.recordOutcome({
        sessionKey: "s-work-1",
        outcome: "verified_win",
        recalledIds: [workExp.id, privateExp.id],
        sensitivityCeiling: "work",
        now: at(1),
      });
      expect(workTry.reinforced).toEqual([workExp.id]);
      expect(workTry.unknown).toEqual([privateExp.id]);
      expect(engine.experiences.getExperience(privateExp.id)!.use_count).toBe(0);
      // verified -> verified did not change snapshot-hashed fields, so snapshot remains clean.
      expect(engine.snapshots.getSnapshot("alpha")?.taint_state).toBe("clean");

      // Owner records a private-sensitivity outcome referencing workExp -> hidden from work-ceiling summary!
      engine.recordOutcome({
        sessionKey: "s-owner-priv",
        outcome: "verified_win",
        recalledIds: [workExp.id],
        sensitivityCeiling: "private",
        sensitivity: "private",
        evidenceRefs: ["event:ev_outcome_only"],
        now: at(2),
      });
      expect(engine.getOutcomeSummary(workExp.id, { sensitivityCeiling: "private" })?.distinctWinSessions).toBe(2);
      expect(engine.getOutcomeSummary(workExp.id, { sensitivityCeiling: "work" })?.distinctWinSessions).toBe(1);

      // Live allowEvidence hides outcomes citing withdrawn evidence immediately.
      const withoutEv = ({ citations }: { citations: readonly string[] }) => !citations.includes("event:ev_outcome_only");
      expect(
        engine.getOutcomeSummary(workExp.id, { sensitivityCeiling: "private", allowEvidence: withoutEv })?.distinctWinSessions,
      ).toBe(1);

      // Regression on internalized workExp marks snapshot stale immediately.
      const reg = engine.recordOutcome({
        sessionKey: "s-reg",
        outcome: "regression",
        recalledIds: [workExp.id],
        sensitivityCeiling: "work",
        now: at(3),
      });
      expect(reg.demoted).toEqual([workExp.id]);
      expect(engine.snapshots.getSnapshot("alpha")?.taint_state).toBe("stale");

      // Purge custody 1: purging an outcome-only source physically deletes that outcome even if zero experiences match.
      engine.purgeSources(["event:ev_outcome_only"]);
      expect(engine.getOutcomeSummary(workExp.id, { sensitivityCeiling: "private" })?.distinctWinSessions).toBe(1);
      expect(
        engine.listSessionOutcomes({ sensitivityCeiling: "private", sessionKey: "s-owner-priv" }),
      ).toEqual([]);

      // Purge custody 2: purging workExp's source cascades to engram_outcome_links and cleans orphaned session outcomes.
      engine.purgeSources(["event:ev_work_1"]);
      expect(engine.experiences.getExperience(workExp.id)).toBeNull();
      expect(engine.snapshots.getSnapshot("alpha")?.taint_state).toBe("purged_invalidated");
      expect(engine.listSessionOutcomes({ sensitivityCeiling: "private", experienceId: workExp.id })).toEqual([]);
      const verifyDb = new Database(join(dir, "memt.sqlite"), { readonly: true });
      try {
        expect(count(verifyDb, "SELECT count(*) AS n FROM engram_outcome_links WHERE experience_id = ?", workExp.id)).toBe(0);
        expect(count(verifyDb, "SELECT count(*) AS n FROM engram_session_outcomes")).toBe(0);
        expect(count(verifyDb, "SELECT count(*) AS n FROM engram_session_outcome_sources")).toBe(0);
      } finally {
        verifyDb.close();
      }
    } finally {
      await engine.close();
    }
  });

  test("read-only legacy registry without outcome tables degrades gracefully", () => {
    const path = join(tempRoot, "legacy-no-outcomes.sqlite");
    const db = openMemtRegistryDb(path);
    const bank = new ExperienceBank({ db });
    const id = seed(bank, { condition: "legacy engram" });
    db.exec("DROP TABLE engram_session_outcome_sources; DROP TABLE engram_outcome_links; DROP TABLE engram_session_outcomes;");
    db.close();

    const ro = new Database(path, { readonly: true });
    try {
      expect(hasSessionOutcomeSchema(ro)).toBe(false);
      const roBank = new ExperienceBank({ db: ro });
      const summary = roBank.getOutcomeSummary(id, { sensitivityCeiling: "work" });
      expect(summary).toMatchObject({
        experienceId: id,
        verifiedWins: 0,
        totalOutcomes: 0,
        flagged: false,
        promotionEligible: false,
      });
      expect(roBank.listPromotionEligible({ sensitivityCeiling: "work" })).toEqual([]);
      expect(roBank.listSessionOutcomes({ sensitivityCeiling: "work" })).toEqual([]);
      expect(roBank.inspectEngram(id, 10, { sensitivityCeiling: "work" })?.outcomeSummary.totalOutcomes).toBe(0);
    } finally {
      ro.close();
    }
  });
});

describe("Round 2 security & custody hardening regressions", () => {
  test("Defect 1: clamps outcomeSensitivity upward and enforces harness-sim private/sim-harnesses boundaries", () => {
    const db = openMemtRegistryDb(":memory:");
    const bank = new ExperienceBank({ db });
    try {
      const pubExp = seed(bank, { condition: "public deploy tip", sensitivity: "public" });
      const workExp = seed(bank, { condition: "work deploy tip", sensitivity: "work" });
      const privExp = seed(bank, { condition: "private vault rotation", sensitivity: "private" });
      const simNote = bank.recordExperience({
        domain: HARNESS_EXPERIMENT_DOMAIN,
        scope_key: "sim-alpha",
        sensitivity: "private",
        condition: "sim-alpha tuning note",
        recommendation: "keep private",
        outcome: "observed",
        confidence: 0.6,
        now: at(0).toISOString(),
      }).experience.id;

      // 1a. Explicit downgrade attempt ("public") with a private engram clamps up to "private".
      const clamped = bank.recordOutcome({
        sessionKey: "s-clamp",
        outcome: "verified_win",
        recalledIds: [pubExp, privExp],
        sensitivityCeiling: "private",
        sensitivity: "public",
        summary: "contains private context",
        now: at(1),
      });
      expect(clamped.outcomeRecord.sensitivity).toBe("private");
      expect(bank.listSessionOutcomes({ sensitivityCeiling: "public", sessionKey: "s-clamp" })).toEqual([]);
      expect(bank.listSessionOutcomes({ sensitivityCeiling: "work", sessionKey: "s-clamp" })).toEqual([]);
      expect(bank.listSessionOutcomes({ sensitivityCeiling: "private", sessionKey: "s-clamp" })).toHaveLength(1);

      // Explicit sensitivity higher than active engram sensitivity is preserved.
      const raised = bank.recordOutcome({
        sessionKey: "s-raise",
        outcome: "verified_win",
        recalledIds: [workExp],
        sensitivityCeiling: "private",
        sensitivity: "personal",
        now: at(1, 13),
      });
      expect(raised.outcomeRecord.sensitivity).toBe("personal");

      // Empty active with no explicit sensitivity falls back to ceiling; explicit sensitivity is honored for ordinary domains.
      const emptyDefault = bank.recordOutcome({
        sessionKey: "s-empty-default",
        outcome: "verified_win",
        recalledIds: ["exp_missing"],
        sensitivityCeiling: "personal",
        now: at(1, 14),
      });
      expect(emptyDefault.outcomeRecord.sensitivity).toBe("personal");

      const emptyExplicit = bank.recordOutcome({
        sessionKey: "s-empty-explicit",
        outcome: "verified_win",
        recalledIds: ["exp_missing"],
        sensitivityCeiling: "personal",
        sensitivity: "work",
        now: at(1, 15),
      });
      expect(emptyExplicit.outcomeRecord.sensitivity).toBe("work");

      // 1b. harness-sim project scope forces "private" even with explicit "public"/"work" sensitivity and even when active is empty.
      const simClamped = bank.recordOutcome({
        sessionKey: "s-sim-clamp",
        outcome: "verified_win",
        recalledIds: [simNote],
        domain: HARNESS_EXPERIMENT_DOMAIN,
        scopeKey: "sim-alpha",
        sensitivityCeiling: "private",
        sensitivity: "public",
        now: at(2),
      });
      expect(simClamped.outcomeRecord.sensitivity).toBe("private");
      expect(simClamped.reinforced).toEqual([simNote]);

      const simEmptyClamped = bank.recordOutcome({
        sessionKey: "s-sim-empty",
        outcome: "verified_win",
        recalledIds: ["exp_missing"],
        domain: HARNESS_EXPERIMENT_DOMAIN,
        scopeKey: "sim-alpha",
        sensitivityCeiling: "private",
        sensitivity: "work",
        now: at(2, 13),
      });
      expect(simEmptyClamped.outcomeRecord.sensitivity).toBe("private");

      // 1c. Non-private callers or missing/invalid scopeKey skip inserting ANY harness-sim outcome row.
      const beforeRows = count(db, "SELECT count(*) AS n FROM engram_session_outcomes");
      for (const badCall of [
        { sessionKey: "s-bad-1", domain: HARNESS_EXPERIMENT_DOMAIN, sensitivityCeiling: "private" as const },
        { sessionKey: "s-bad-2", domain: HARNESS_EXPERIMENT_DOMAIN, scopeKey: "not-a-sim-scope", sensitivityCeiling: "private" as const },
        { sessionKey: "s-bad-3", domain: HARNESS_EXPERIMENT_DOMAIN, scopeKey: "sim-alpha", sensitivityCeiling: "work" as const },
        { sessionKey: "s-bad-4", domain: HARNESS_EXPERIMENT_DOMAIN, scopeKey: "sim-alpha", sensitivityCeiling: "personal" as const },
        { sessionKey: "s-bad-5", domain: HARNESS_EXPERIMENT_DOMAIN, scopeKey: "sim-harnesses", sensitivityCeiling: "public" as const },
        { sessionKey: "s-bad-6", domain: HARNESS_EXPERIMENT_DOMAIN, scopeKey: "sim-harnesses", sensitivityCeiling: "work" as const },
      ]) {
        const res = bank.recordOutcome({
          ...badCall,
          outcome: "verified_win",
          recalledIds: [simNote],
          now: at(2, 14),
        });
        expect(res.outcomeRecord.id).toBe("");
        expect(res.unknown).toEqual([simNote]);
      }
      expect(count(db, "SELECT count(*) AS n FROM engram_session_outcomes")).toBe(beforeRows);

      // 1d. Tampered non-private harness-sim project row and public sim-harnesses row are rejected by listSessionOutcomes & visibility checks.
      db.query(
        `INSERT INTO engram_session_outcomes
         (id, session_key, idempotency_key, request_fingerprint, outcome_kind, sensitivity, domain, scope_key, summary, evidence_refs_json, recorded_at)
         VALUES (?, ?, ?, ?, 'verified_win', ?, 'harness-sim', ?, 'tampered', '[]', ?)`,
      ).run("eso_tampered_proj", "s-tamper-1", "k-tamper-1", "", "work", "sim-alpha", at(3).toISOString());
      db.query(
        `INSERT INTO engram_outcome_links (outcome_id, experience_id, effect, confidence_before, confidence_after, recorded_at)
         VALUES ('eso_tampered_proj', ?, 'reinforced', 0.6, 0.7, ?)`,
      ).run(simNote, at(3).toISOString());
      db.query(
        `INSERT INTO engram_session_outcomes
         (id, session_key, idempotency_key, request_fingerprint, outcome_kind, sensitivity, domain, scope_key, summary, evidence_refs_json, recorded_at)
         VALUES (?, ?, ?, ?, 'verified_win', ?, 'harness-sim', 'sim-harnesses', 'tampered-pub', '[]', ?)`,
      ).run("eso_tampered_shared_pub", "s-tamper-2", "k-tamper-2", "", "public", at(3).toISOString());
      db.query(
        `INSERT INTO engram_session_outcomes
         (id, session_key, idempotency_key, request_fingerprint, outcome_kind, sensitivity, domain, scope_key, summary, evidence_refs_json, recorded_at)
         VALUES (?, ?, ?, ?, 'verified_win', ?, 'harness-sim', 'sim-harnesses', 'valid-work', '[]', ?)`,
      ).run("eso_valid_shared_work", "s-shared-work", "k-shared-work", "", "work", at(3).toISOString());

      // Project scope rejects tampered work row even for private callers and returns [] for work callers.
      expect(
        bank.listSessionOutcomes({ sensitivityCeiling: "work", domain: HARNESS_EXPERIMENT_DOMAIN, scopeKey: "sim-alpha" }),
      ).toEqual([]);
      expect(
        bank
          .listSessionOutcomes({ sensitivityCeiling: "private", domain: HARNESS_EXPERIMENT_DOMAIN, scopeKey: "sim-alpha" })
          .map((o) => o.id),
      ).not.toContain("eso_tampered_proj");
      // Outcome summary on simNote only sees the real private win, not the tampered work row.
      expect(
        bank.getOutcomeSummary(simNote, { sensitivityCeiling: "private", domain: HARNESS_EXPERIMENT_DOMAIN, scopeKey: "sim-alpha" })
          ?.verifiedWins,
      ).toBe(1);

      // sim-harnesses enforces ceiling !== 'public' and rejects tampered public rows.
      expect(
        bank.listSessionOutcomes({ sensitivityCeiling: "public", domain: HARNESS_EXPERIMENT_DOMAIN, scopeKey: "sim-harnesses" }),
      ).toEqual([]);
      expect(
        bank
          .listSessionOutcomes({ sensitivityCeiling: "work", domain: HARNESS_EXPERIMENT_DOMAIN, scopeKey: "sim-harnesses" })
          .map((o) => o.id),
      ).toEqual(["eso_valid_shared_work"]);
    } finally {
      db.close();
    }
  });

  test("Defect 2: alreadyRecordedInSession enforces visibility ceiling and live allowEvidence without existence oracle", () => {
    const db = openMemtRegistryDb(":memory:");
    const bank = new ExperienceBank({ db });
    try {
      const workExp = seed(bank, { condition: "work cache hint", sensitivity: "work" });

      // Owner records a private-sensitivity verified_win on workExp in session "shared-sess".
      const ownerWin = bank.recordOutcome({
        sessionKey: "shared-sess",
        outcome: "verified_win",
        recalledIds: [workExp],
        sensitivityCeiling: "private",
        sensitivity: "private",
        now: at(1),
      });
      expect(ownerWin.reinforced).toEqual([workExp]);

      // Lower-ceiling ("work") caller in the same session MUST NOT see the private outcome as alreadyThisSession.
      const workWin = bank.recordOutcome({
        sessionKey: "shared-sess",
        outcome: "verified_win",
        recalledIds: [workExp],
        sensitivityCeiling: "work",
        now: at(1, 13),
      });
      expect(workWin.alreadyThisSession).toEqual([]);
      expect(workWin.reinforced).toEqual([workExp]);

      // A second call by the work caller in the SAME session IS caught because the work outcome is visible.
      const workDup = bank.recordOutcome({
        sessionKey: "shared-sess",
        outcome: "verified_win",
        recalledIds: [workExp],
        sensitivityCeiling: "work",
        now: at(1, 14),
      });
      expect(workDup.alreadyThisSession).toEqual([workExp]);
      expect(workDup.reinforced).toEqual([]);

      // Withdrawn-evidence outcome in session "ev-sess" MUST NOT block or leak to live allowEvidence caller.
      const evWin = bank.recordOutcome({
        sessionKey: "ev-sess",
        outcome: "verified_win",
        recalledIds: [workExp],
        sensitivityCeiling: "work",
        evidenceRefs: ["event:ev_withdrawn_oracle"],
        now: at(2),
      });
      expect(evWin.reinforced).toEqual([workExp]);

      const withoutWithdrawn = ({ citations }: { citations: readonly string[] }) =>
        !citations.includes("event:ev_withdrawn_oracle");
      const liveWin = bank.recordOutcome({
        sessionKey: "ev-sess",
        outcome: "verified_win",
        recalledIds: [workExp],
        sensitivityCeiling: "work",
        allowEvidence: withoutWithdrawn,
        now: at(2, 13),
      });
      expect(liveWin.alreadyThisSession).toEqual([]);
      expect(liveWin.reinforced).toEqual([workExp]);
    } finally {
      db.close();
    }
  });

  test("Defect 3: idempotencyKey has zero cross-scope/ceiling/withdrawn oracle, verifies canonical fingerprint, and reconstructs alreadyThisSession on replay", () => {
    const db = openMemtRegistryDb(":memory:");
    const bank = new ExperienceBank({ db });
    try {
      const expOpsA = seed(bank, { domain: "ops", scope_key: "deploy", sensitivity: "work", condition: "canary latency rollback" });
      const expOpsB = seed(bank, { domain: "ops", scope_key: "deploy", sensitivity: "work", condition: "ingress drain restart" });
      expect(expOpsA).not.toBe(expOpsB);
      const expBill = seed(bank, { domain: "billing", scope_key: "deploy", sensitivity: "work", condition: "invoice tax reconciliation" });
      const simA = bank.recordExperience({
        domain: HARNESS_EXPERIMENT_DOMAIN,
        scope_key: "sim-alpha",
        sensitivity: "private",
        condition: "sim-alpha idemp",
        recommendation: "keep isolated",
        outcome: "observed",
        now: at(0).toISOString(),
      }).experience.id;
      const simB = bank.recordExperience({
        domain: HARNESS_EXPERIMENT_DOMAIN,
        scope_key: "sim-beta",
        sensitivity: "private",
        condition: "sim-beta idemp",
        recommendation: "keep isolated",
        outcome: "observed",
        now: at(0).toISOString(),
      }).experience.id;

      // 3a. Over-ceiling hidden outcome never collides or throws "experience unavailable".
      const privRes = bank.recordOutcome({
        sessionKey: "idem-sess",
        idempotencyKey: "k-shared",
        outcome: "verified_win",
        recalledIds: [expOpsA],
        sensitivityCeiling: "private",
        sensitivity: "private",
        now: at(1),
      });
      const workRes = bank.recordOutcome({
        sessionKey: "idem-sess",
        idempotencyKey: "k-shared",
        outcome: "regression",
        recalledIds: [expOpsB],
        sensitivityCeiling: "work",
        now: at(1, 13),
      });
      expect(workRes.idempotentReplay).toBe(false);
      expect(workRes.outcomeRecord.id).not.toBe(privRes.outcomeRecord.id);
      expect(workRes.demoted).toEqual([expOpsB]);

      // Each caller cleanly replays their own outcome.
      const workReplay = bank.recordOutcome({
        sessionKey: "idem-sess",
        idempotencyKey: "k-shared",
        outcome: "regression",
        recalledIds: [expOpsB],
        sensitivityCeiling: "work",
        now: at(1, 14),
      });
      expect(workReplay.idempotentReplay).toBe(true);
      expect(workReplay.outcomeRecord.id).toBe(workRes.outcomeRecord.id);

      const privReplay = bank.recordOutcome({
        sessionKey: "idem-sess",
        idempotencyKey: "k-shared",
        outcome: "verified_win",
        recalledIds: [expOpsA],
        sensitivityCeiling: "private",
        sensitivity: "private",
        now: at(1, 15),
      });
      expect(privReplay.idempotentReplay).toBe(true);
      expect(privReplay.outcomeRecord.id).toBe(privRes.outcomeRecord.id);

      // 3b. Cross-scope (harness-sim vs other harness-sim vs ordinary domains) never collides or leaks.
      const simARes = bank.recordOutcome({
        sessionKey: "scope-sess",
        idempotencyKey: "k-scope",
        outcome: "verified_win",
        recalledIds: [simA],
        domain: HARNESS_EXPERIMENT_DOMAIN,
        scopeKey: "sim-alpha",
        sensitivityCeiling: "private",
        now: at(2),
      });
      const simBRes = bank.recordOutcome({
        sessionKey: "scope-sess",
        idempotencyKey: "k-scope",
        outcome: "verified_win",
        recalledIds: [simB],
        domain: HARNESS_EXPERIMENT_DOMAIN,
        scopeKey: "sim-beta",
        sensitivityCeiling: "private",
        now: at(2, 13),
      });
      const opsRes = bank.recordOutcome({
        sessionKey: "scope-sess",
        idempotencyKey: "k-scope",
        outcome: "verified_win",
        recalledIds: [expOpsA],
        domain: "ops",
        scopeKey: "deploy",
        sensitivityCeiling: "work",
        now: at(2, 14),
      });
      const billRes = bank.recordOutcome({
        sessionKey: "scope-sess",
        idempotencyKey: "k-scope",
        outcome: "verified_win",
        recalledIds: [expBill],
        domain: "billing",
        scopeKey: "deploy",
        sensitivityCeiling: "work",
        now: at(2, 15),
      });
      expect(new Set([simARes.outcomeRecord.id, simBRes.outcomeRecord.id, opsRes.outcomeRecord.id, billRes.outcomeRecord.id]).size).toBe(4);

      // 3c. Withdrawn-evidence outcome never collides or throws "experience unavailable".
      const withdrawnRes = bank.recordOutcome({
        sessionKey: "ev-idem-sess",
        idempotencyKey: "k-ev",
        outcome: "verified_win",
        recalledIds: [expOpsA],
        sensitivityCeiling: "work",
        evidenceRefs: ["event:ev_stale_1"],
        now: at(3),
      });
      const denyStale = ({ citations }: { citations: readonly string[] }) => !citations.includes("event:ev_stale_1");
      const liveRes = bank.recordOutcome({
        sessionKey: "ev-idem-sess",
        idempotencyKey: "k-ev",
        outcome: "verified_win",
        recalledIds: [expOpsA],
        sensitivityCeiling: "work",
        evidenceRefs: ["event:ev_fresh_2"],
        allowEvidence: denyStale,
        now: at(3, 13),
      });
      expect(liveRes.idempotentReplay).toBe(false);
      expect(liveRes.outcomeRecord.id).not.toBe(withdrawnRes.outcomeRecord.id);

      // 3d. Canonical request fingerprint matches reordered recalledIds & evidenceRefs, and rejects every field mismatch with RangeError.
      const fpInitial = bank.recordOutcome({
        sessionKey: "fp-sess",
        idempotencyKey: "k-fp",
        outcome: "verified_win",
        recalledIds: [expOpsB, expOpsA],
        domain: "ops",
        scopeKey: "deploy",
        evidenceRefs: ["event:ev_2", "event:ev_1"],
        sensitivityCeiling: "work",
        now: at(4),
      });
      const fpReordered = bank.recordOutcome({
        sessionKey: "fp-sess",
        idempotencyKey: "k-fp",
        outcome: "verified_win",
        recalledIds: [expOpsA, expOpsB],
        domain: "ops",
        scopeKey: "deploy",
        evidenceRefs: ["evt:ev_1", "event:ev_2"],
        sensitivityCeiling: "work",
        now: at(4, 13),
      });
      expect(fpReordered.idempotentReplay).toBe(true);
      expect(fpReordered.outcomeRecord.id).toBe(fpInitial.outcomeRecord.id);

      // Mismatching recalledIds -> RangeError.
      expect(() =>
        bank.recordOutcome({
          sessionKey: "fp-sess",
          idempotencyKey: "k-fp",
          outcome: "verified_win",
          recalledIds: [expOpsA],
          domain: "ops",
          scopeKey: "deploy",
          evidenceRefs: ["event:ev_1", "event:ev_2"],
          sensitivityCeiling: "work",
          now: at(4, 14),
        }),
      ).toThrow(RangeError);

      // Mismatching outcome -> RangeError.
      expect(() =>
        bank.recordOutcome({
          sessionKey: "fp-sess",
          idempotencyKey: "k-fp",
          outcome: "regression",
          recalledIds: [expOpsA, expOpsB],
          domain: "ops",
          scopeKey: "deploy",
          evidenceRefs: ["event:ev_1", "event:ev_2"],
          sensitivityCeiling: "work",
          now: at(4, 14),
        }),
      ).toThrow(RangeError);

      // Mismatching evidenceRefs -> RangeError.
      expect(() =>
        bank.recordOutcome({
          sessionKey: "fp-sess",
          idempotencyKey: "k-fp",
          outcome: "verified_win",
          recalledIds: [expOpsA, expOpsB],
          domain: "ops",
          scopeKey: "deploy",
          evidenceRefs: ["event:ev_1"],
          sensitivityCeiling: "work",
          now: at(4, 14),
        }),
      ).toThrow(RangeError);

      // Mismatching domain/scopeKey against a visible row (unscoped replaying scoped "ops"/"deploy") -> RangeError.
      expect(() =>
        bank.recordOutcome({
          sessionKey: "fp-sess",
          idempotencyKey: "k-fp",
          outcome: "verified_win",
          recalledIds: [expOpsA, expOpsB],
          evidenceRefs: ["event:ev_1", "event:ev_2"],
          sensitivityCeiling: "work",
          now: at(4, 14),
        }),
      ).toThrow(RangeError);
      expect(() =>
        bank.recordOutcome({
          sessionKey: "fp-sess",
          idempotencyKey: "k-fp",
          outcome: "verified_win",
          recalledIds: [expOpsA, expOpsB],
          domain: "ops",
          evidenceRefs: ["event:ev_1", "event:ev_2"],
          sensitivityCeiling: "work",
          now: at(4, 14),
        }),
      ).toThrow(RangeError);

      // 3e. Reconstructs alreadyThisSession from effect === "neutral" links on replay.
      const freshA = seed(bank, { domain: "ops", scope_key: "replay", sensitivity: "work", condition: "replay circuit breaker trip" });
      const freshB = seed(bank, { domain: "ops", scope_key: "replay", sensitivity: "work", condition: "replay connection pool drain" });
      expect(freshA).not.toBe(freshB);
      bank.recordOutcome({
        sessionKey: "neutral-sess",
        outcome: "verified_win",
        recalledIds: [freshA],
        sensitivityCeiling: "work",
        now: at(5),
      });
      const mixedInitial = bank.recordOutcome({
        sessionKey: "neutral-sess",
        idempotencyKey: "k-neutral-mix",
        outcome: "verified_win",
        recalledIds: [freshA, freshB],
        sensitivityCeiling: "work",
        now: at(5, 13),
      });
      expect(mixedInitial.alreadyThisSession).toEqual([freshA]);
      expect(mixedInitial.reinforced).toEqual([freshB]);

      const mixedReplay = bank.recordOutcome({
        sessionKey: "neutral-sess",
        idempotencyKey: "k-neutral-mix",
        outcome: "verified_win",
        recalledIds: [freshA, freshB],
        sensitivityCeiling: "work",
        now: at(5, 14),
      });
      expect(mixedReplay.idempotentReplay).toBe(true);
      expect(mixedReplay.outcomeRecord.id).toBe(mixedInitial.outcomeRecord.id);
      expect(mixedReplay.alreadyThisSession).toEqual([freshA]);
      expect(mixedReplay.reinforced).toEqual([freshB]);
    } finally {
      db.close();
    }
  });

  test("Defect 3 migration: upgrades Round-1 UNIQUE(session_key, idempotency_key) table cleanly without data loss", () => {
    const dbPath = join(tempRoot, "migrate-r1-outcomes.sqlite");
    const setupDb = openMemtRegistryDb(dbPath);
    const setupBank = new ExperienceBank({ db: setupDb });
    const expId = seed(setupBank, { condition: "pre-migration engram", sensitivity: "work" });
    // Recreate Round-1 schema with UNIQUE(session_key, idempotency_key) and no request_fingerprint column.
    setupDb.exec("PRAGMA foreign_keys = OFF");
    setupDb.exec(`
      DROP TABLE engram_session_outcome_sources;
      DROP TABLE engram_outcome_links;
      DROP TABLE engram_session_outcomes;
      CREATE TABLE engram_session_outcomes (
        id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        idempotency_key TEXT,
        outcome_kind TEXT NOT NULL CHECK (outcome_kind IN ('verified_win', 'user_correction', 'regression', 'rejected_draft')),
        sensitivity TEXT NOT NULL CHECK (sensitivity IN ('public', 'work', 'personal', 'private')),
        domain TEXT NOT NULL DEFAULT '',
        scope_key TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        evidence_refs_json TEXT NOT NULL DEFAULT '[]',
        recorded_at TEXT NOT NULL,
        UNIQUE (session_key, idempotency_key)
      ) STRICT;
      CREATE TABLE engram_outcome_links (
        outcome_id TEXT NOT NULL REFERENCES engram_session_outcomes(id) ON DELETE CASCADE,
        experience_id TEXT NOT NULL REFERENCES experiences(id) ON DELETE CASCADE,
        effect TEXT NOT NULL CHECK (effect IN ('reinforced', 'demoted', 'flagged', 'neutral')),
        confidence_before REAL NOT NULL,
        confidence_after REAL NOT NULL,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (outcome_id, experience_id)
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE engram_session_outcome_sources (
        outcome_id TEXT NOT NULL REFERENCES engram_session_outcomes(id) ON DELETE CASCADE,
        source_ref TEXT NOT NULL,
        PRIMARY KEY (outcome_id, source_ref)
      ) STRICT, WITHOUT ROWID;
    `);
    setupDb.exec("PRAGMA foreign_keys = ON");
    setupDb.query(
      `INSERT INTO engram_session_outcomes
       (id, session_key, idempotency_key, outcome_kind, sensitivity, domain, scope_key, summary, evidence_refs_json, recorded_at)
       VALUES ('eso_legacy_priv', 'mig-sess', 'k-mig', 'verified_win', 'private', '', '', 'secret', '[]', ?)`,
    ).run(at(0).toISOString());
    setupDb.query(
      `INSERT INTO engram_outcome_links (outcome_id, experience_id, effect, confidence_before, confidence_after, recorded_at)
       VALUES ('eso_legacy_priv', ?, 'reinforced', 0.6, 0.7, ?)`,
    ).run(expId, at(0).toISOString());
    setupDb.close();

    const upgradedDb = openMemtRegistryDb(dbPath);
    const bank = new ExperienceBank({ db: upgradedDb });
    try {
      // Legacy private row is preserved.
      expect(
        bank.listSessionOutcomes({ sensitivityCeiling: "private", sessionKey: "mig-sess" }).map((o) => o.id),
      ).toEqual(["eso_legacy_priv"]);
      // Work caller can now reuse (mig-sess, k-mig) without hitting SQLITE_CONSTRAINT_UNIQUE or oracle.
      const workRes = bank.recordOutcome({
        sessionKey: "mig-sess",
        idempotencyKey: "k-mig",
        outcome: "verified_win",
        recalledIds: [expId],
        sensitivityCeiling: "work",
        now: at(1),
      });
      expect(workRes.idempotentReplay).toBe(false);
      expect(workRes.outcomeRecord.id).not.toBe("eso_legacy_priv");
    } finally {
      upgradedDb.close();
    }
  });

  test("Defect 4: listSessionOutcomes returns [] for harness-sim without scopeKey and never leaks empty domain/scope rows", () => {
    const db = openMemtRegistryDb(":memory:");
    const bank = new ExperienceBank({ db });
    try {
      const opsExp = seed(bank, { domain: "ops", scope_key: "deploy", sensitivity: "work", condition: "ops item" });
      const billExp = seed(bank, { domain: "billing", scope_key: "invoice", sensitivity: "work", condition: "billing item" });
      const simNote = bank.recordExperience({
        domain: HARNESS_EXPERIMENT_DOMAIN,
        scope_key: "sim-alpha",
        sensitivity: "private",
        condition: "sim item",
        recommendation: "keep private",
        outcome: "observed",
        now: at(0).toISOString(),
      }).experience.id;

      // Unscoped outcome (domain = '', scope_key = '')
      const unscoped = bank.recordOutcome({
        sessionKey: "s-unscoped",
        outcome: "verified_win",
        recalledIds: [billExp],
        sensitivityCeiling: "work",
        now: at(1),
      });
      // Explicit ops/deploy outcome
      const opsScoped = bank.recordOutcome({
        sessionKey: "s-ops",
        outcome: "verified_win",
        recalledIds: [opsExp],
        domain: "ops",
        scopeKey: "deploy",
        sensitivityCeiling: "work",
        now: at(2),
      });
      // Explicit harness-sim/sim-alpha outcome
      const simScoped = bank.recordOutcome({
        sessionKey: "s-sim",
        outcome: "verified_win",
        recalledIds: [simNote],
        domain: HARNESS_EXPERIMENT_DOMAIN,
        scopeKey: "sim-alpha",
        sensitivityCeiling: "private",
        now: at(3),
      });

      // harness-sim without scopeKey (or whitespace scopeKey) MUST return [].
      expect(bank.listSessionOutcomes({ sensitivityCeiling: "private", domain: HARNESS_EXPERIMENT_DOMAIN })).toEqual([]);
      expect(bank.listSessionOutcomes({ sensitivityCeiling: "private", domain: HARNESS_EXPERIMENT_DOMAIN, scopeKey: "   " })).toEqual([]);

      // Explicit domain="ops" MUST NOT match o.domain='' (unscoped billing outcome!).
      expect(bank.listSessionOutcomes({ sensitivityCeiling: "work", domain: "ops" }).map((o) => o.id)).toEqual([
        opsScoped.outcomeRecord.id,
      ]);

      // Explicit scopeKey="deploy" MUST NOT match o.scope_key=''.
      expect(bank.listSessionOutcomes({ sensitivityCeiling: "work", scopeKey: "deploy" }).map((o) => o.id)).toEqual([
        opsScoped.outcomeRecord.id,
      ]);

      // Unscoped listSessionOutcomes sees both ordinary outcomes, never harness-sim.
      expect(bank.listSessionOutcomes({ sensitivityCeiling: "private" }).map((o) => o.id).sort()).toEqual(
        [unscoped.outcomeRecord.id, opsScoped.outcomeRecord.id].sort(),
      );
      expect(
        bank.listSessionOutcomes({ sensitivityCeiling: "private", domain: HARNESS_EXPERIMENT_DOMAIN, scopeKey: "sim-alpha" }).map((o) => o.id),
      ).toEqual([simScoped.outcomeRecord.id]);
    } finally {
      db.close();
    }
  });

  test("Defect 5: purgeBySourceRefs enforces complete custody across multi-engram taint, neutral remnants, derived lessons, and PRAGMA foreign_keys = OFF", () => {
    const db = openMemtRegistryDb(":memory:");
    const bank = new ExperienceBank({ db });
    try {
      const expPurged = seed(bank, {
        condition: "secret derived memory",
        citations: ["event:ev_taint_1"],
        sensitivity: "work",
      });
      const expSurvivor = seed(bank, {
        condition: "clean surviving memory",
        citations: ["event:ev_clean_1"],
        sensitivity: "work",
      });

      // 5a. Multi-experience outcome with NO direct evidenceRefs is tainted by expPurged's propagated citation.
      const sharedOutcome = bank.recordOutcome({
        sessionKey: "s-shared",
        outcome: "verified_win",
        recalledIds: [expPurged, expSurvivor],
        sensitivityCeiling: "work",
        summary: "summary quoting secret derived memory",
        now: at(1),
      });
      expect(
        count(db, "SELECT count(*) AS n FROM engram_session_outcome_sources WHERE outcome_id = ? AND source_ref = ?", sharedOutcome.outcomeRecord.id, "ev_taint_1"),
      ).toBe(1);

      // 5b. Outcome whose ONLY surviving link would be 'neutral' (simulated legacy row with no propagated source rows).
      const expLegacyPurged = seed(bank, {
        condition: "legacy purged memory",
        citations: ["event:ev_legacy_1"],
        sensitivity: "work",
      });
      db.query(
        `INSERT INTO engram_session_outcomes
         (id, session_key, idempotency_key, request_fingerprint, outcome_kind, sensitivity, domain, scope_key, summary, evidence_refs_json, recorded_at)
         VALUES ('eso_neutral_remnant', 's-neutral-rem', NULL, '', 'verified_win', 'work', '', '', 'tainted remnant', '[]', ?)`,
      ).run(at(1, 13).toISOString());
      db.query(
        `INSERT INTO engram_outcome_links (outcome_id, experience_id, effect, confidence_before, confidence_after, recorded_at)
         VALUES ('eso_neutral_remnant', ?, 'reinforced', 0.6, 0.7, ?), ('eso_neutral_remnant', ?, 'neutral', 0.7, 0.7, ?)`,
      ).run(expLegacyPurged, at(1, 13).toISOString(), expSurvivor, at(1, 13).toISOString());

      // 5c. Dynamically added citation propagates to linked session outcomes.
      const expDynamic = seed(bank, {
        condition: "initially uncited memory",
        citations: [],
        sensitivity: "work",
      });
      const dynOutcome = bank.recordOutcome({
        sessionKey: "s-dyn",
        outcome: "verified_win",
        recalledIds: [expDynamic, expSurvivor],
        sensitivityCeiling: "work",
        now: at(1, 14),
      });
      bank.recordOutcome(expDynamic, "verified", {
        addCitations: ["event:ev_dyn_added"],
        now: at(1, 15).toISOString(),
      });
      expect(
        count(db, "SELECT count(*) AS n FROM engram_session_outcome_sources WHERE outcome_id = ? AND source_ref = ?", dynOutcome.outcomeRecord.id, "ev_dyn_added"),
      ).toBe(1);

      // 5d. Derived lesson (via distilled_into link) with no direct citation to root event.
      const expRoot = seed(bank, {
        condition: "root memory for derived lesson",
        citations: ["event:ev_root_1"],
        sensitivity: "work",
      });
      const expLesson = seed(bank, {
        condition: "lesson distilled from root",
        citations: [],
        sensitivity: "work",
      });
      bank.addLink({ sourceId: expRoot, targetId: expLesson, relation: "distilled_into", formedBy: "test", now: at(1, 16) });
      const lessonOutcome = bank.recordOutcome({
        sessionKey: "s-lesson",
        outcome: "verified_win",
        recalledIds: [expLesson, expSurvivor],
        sensitivityCeiling: "work",
        now: at(1, 17),
      });

      // Keep one clean outcome on expSurvivor alone so we verify unrelated clean outcomes survive.
      const cleanOutcome = bank.recordOutcome({
        sessionKey: "s-clean-only",
        outcome: "verified_win",
        recalledIds: [expSurvivor],
        sensitivityCeiling: "work",
        now: at(1, 18),
      });

      // Disable SQLite FK cascades to prove explicit deletion + custody assertions hold even with foreign_keys = OFF!
      db.exec("PRAGMA foreign_keys = OFF");
      bank.purgeBySourceRefs(["event:ev_taint_1", "event:ev_legacy_1", "event:ev_dyn_added", "event:ev_root_1"]);
      db.exec("PRAGMA foreign_keys = ON");

      // All purged experiences and ALL tainted outcomes are completely gone.
      for (const id of [expPurged, expLegacyPurged, expDynamic, expRoot, expLesson]) {
        expect(bank.getExperience(id)).toBeNull();
        expect(count(db, "SELECT count(*) AS n FROM engram_outcome_links WHERE experience_id = ?", id)).toBe(0);
      }
      for (const oid of [
        sharedOutcome.outcomeRecord.id,
        "eso_neutral_remnant",
        dynOutcome.outcomeRecord.id,
        lessonOutcome.outcomeRecord.id,
      ]) {
        expect(count(db, "SELECT count(*) AS n FROM engram_session_outcomes WHERE id = ?", oid)).toBe(0);
        expect(count(db, "SELECT count(*) AS n FROM engram_outcome_links WHERE outcome_id = ?", oid)).toBe(0);
        expect(count(db, "SELECT count(*) AS n FROM engram_session_outcome_sources WHERE outcome_id = ?", oid)).toBe(0);
      }
      // Clean survivor experience and its untainted outcome remain intact with zero orphans.
      expect(bank.getExperience(expSurvivor)).not.toBeNull();
      expect(bank.listSessionOutcomes({ sensitivityCeiling: "work" }).map((o) => o.id)).toEqual([
        cleanOutcome.outcomeRecord.id,
      ]);
      expect(
        count(
          db,
          "SELECT count(*) AS n FROM engram_outcome_links l WHERE NOT EXISTS (SELECT 1 FROM engram_session_outcomes o WHERE o.id = l.outcome_id) OR NOT EXISTS (SELECT 1 FROM experiences e WHERE e.id = l.experience_id)",
        ),
      ).toBe(0);
      expect(
        count(
          db,
          "SELECT count(*) AS n FROM engram_session_outcome_sources s WHERE NOT EXISTS (SELECT 1 FROM engram_session_outcomes o WHERE o.id = s.outcome_id)",
        ),
      ).toBe(0);
    } finally {
      db.close();
    }
  });
});
