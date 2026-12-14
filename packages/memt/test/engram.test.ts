import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ENGRAM_PARAMS,
  ExperienceBank,
  createLivedClock,
  hasEngramSchema,
  hourEpoch,
  initialTrace,
  livedHoursAt,
  livedHoursBetween,
  openMemtRegistryDb,
  projectTrace,
  reinforceTrace,
  replayTrace,
  resolveEngramParams,
  tieBreak,
  useSignal,
  type EngramParams,
  type MemtSensitivity,
  type RecordExperienceInput,
} from "../src/index";

const tempRoot = mkdtempSync(join(tmpdir(), "kizuki-memt-engram-"));
chmodSync(tempRoot, 0o700);
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

const BASE_MS = Date.parse("2026-01-01T00:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function at(day: number, hour = 12): Date {
  return new Date(BASE_MS + day * DAY + hour * HOUR);
}

function engram(
  bank: ExperienceBank,
  overrides: Partial<RecordExperienceInput> & { readonly condition: string },
  day = 0,
): string {
  return bank.recordExperience({
    domain: "ops",
    scope_key: overrides.condition,
    sensitivity: "work",
    recommendation: `Handle ${overrides.condition}`,
    outcome: "observed",
    confidence: 0.7,
    now: at(day).toISOString(),
    ...overrides,
  }).experience.id;
}

/**
 * Lives every hour of the given days in the scopes of `ids`, through a write
 * that changes nothing else: re-setting each engram's own standing.
 */
function liveDays(bank: ExperienceBank, ids: readonly string[], fromDay: number, toDay: number): void {
  for (let day = fromDay; day <= toDay; day += 1) {
    for (let hour = 0; hour < 24; hour += 1) {
      for (const id of ids) bank.setStanding(id, bank.getTrace(id)!.standing, at(day, hour));
    }
  }
}

/** The lived clock of one scope, read straight from the table. */
function scopeClock(db: Database, scopeKey: string) {
  return createLivedClock(
    db
      .query<{ hour: number }, [string]>("SELECT hour FROM engram_lived_hours WHERE scope_key = ?")
      .all(scopeKey)
      .map((r) => r.hour),
  );
}

function count(db: Database, sql: string, ...params: string[]): number {
  return db.query<{ n: number }, string[]>(sql).get(...params)?.n ?? 0;
}

function changes(db: Database): number {
  return count(db, "SELECT total_changes() AS n");
}

describe("lived clock", () => {
  test("counts only lived hours and the fraction of a lived current hour", () => {
    const h = (day: number, hour: number) => hourEpoch(at(day, hour).getTime());
    const clock = createLivedClock([h(0, 9), h(0, 6), h(0, 6), h(2, 10), 1.5]);
    expect(clock.hours).toEqual([h(0, 6), h(0, 9), h(2, 10)]);
    expect(livedHoursAt(clock, at(0, 6.25).getTime())).toBeCloseTo(0.25, 10);
    expect(livedHoursAt(clock, at(0, 7.5).getTime())).toBe(1);
    expect(livedHoursAt(clock, at(0, 9.5).getTime())).toBeCloseTo(1.5, 10);
    expect(livedHoursAt(clock, at(1, 12).getTime())).toBe(2);
    expect(livedHoursAt(clock, at(2, 10.75).getTime())).toBeCloseTo(2.75, 10);
    expect(livedHoursAt(clock, at(400).getTime())).toBe(3);
    expect(livedHoursAt(clock, Number.NaN)).toBe(0);
    expect(livedHoursBetween(clock, at(2, 10.75).getTime(), at(0, 6).getTime())).toBe(0);
    expect(livedHoursBetween(clock, at(0, 6.5).getTime(), at(300).getTime())).toBeCloseTo(2.5, 10);
  });

  test("a long wall-clock gap with no lived hours fades nothing", () => {
    const bank = new ExperienceBank({ dbPath: ":memory:" });
    try {
      const id = engram(bank, { condition: "dormant timer" }, 0);
      bank.recordUse({ ids: [id], sessionKey: "s", now: at(0, 14) });
      liveDays(bank, [id], 1, 2);
      const endOfLastLivedDay = bank.getTrace(id, at(2, 23.99))!;
      const aYearLater = bank.getTrace(id, at(370))!;
      expect(aYearLater).toEqual(bank.getTrace(id, at(3, 0))!);
      expect(aYearLater.accessibility).toBeLessThan(endOfLastLivedDay.accessibility);
      expect(aYearLater.accessibility).toBeGreaterThan(0);
      // The same stretch lived instead of away does fade it.
      liveDays(bank, [id], 3, 3);
      expect(bank.getTrace(id, at(370))!.accessibility).toBeLessThan(aYearLater.accessibility);
    } finally {
      bank.close();
    }
  });

  test("an engram ages on its own scope's clock: a busy scope fades nothing elsewhere", () => {
    const db = openMemtRegistryDb(":memory:");
    const bank = new ExperienceBank({ db });
    try {
      const busy = engram(bank, { scope_key: "bot", condition: "busy bot engram" }, 0);
      const quiet = engram(bank, { scope_key: "project", condition: "quiet project engram" }, 0);
      const before = bank.getTrace(quiet, at(0, 13))!;
      liveDays(bank, [busy], 1, 30);
      expect(bank.getTrace(busy, at(30, 23))!.state).toBe("dormant");
      expect(bank.getTrace(quiet, at(30, 23))).toEqual(before);
      expect(scopeClock(db, "project").hours).toEqual([hourEpoch(at(0).getTime())]);
      expect(scopeClock(db, "bot").hours.length).toBe(1 + 30 * 24);
    } finally {
      bank.close();
      db.close();
    }
  });

  test("a backdated write rebuilds its scope's cached traces in the same transaction", () => {
    const db = openMemtRegistryDb(":memory:");
    const bank = new ExperienceBank({ db });
    try {
      const used = engram(bank, { scope_key: "shared", condition: "used engram" }, 0);
      const other = engram(bank, { scope_key: "elsewhere", condition: "other scope engram" }, 0);
      liveDays(bank, [used, other], 1, 3);
      bank.recordUse({ ids: [used], sessionKey: "s1", now: at(4, 9) });
      bank.recordUse({ ids: [other], sessionKey: "s1", now: at(4, 9) });
      bank.recordUse({ ids: [used], sessionKey: "s2", now: at(6, 9) });
      const snapshot = () => db.query("SELECT * FROM engram_trace ORDER BY experience_id").all();
      const asOf = (id: string) =>
        db.query<{ a: number }, [string]>("SELECT as_of_lived_hours AS a FROM engram_trace WHERE experience_id = ?").get(id)!.a;
      const usedAsOf = asOf(used);
      const otherBefore = db.query("SELECT * FROM engram_trace WHERE experience_id = ?").get(other);

      // A record in the same scope, backdated into an hour that was never lived.
      engram(bank, { scope_key: "shared", condition: "backdated record", now: at(0, 18).toISOString() });
      expect(asOf(used)).toBe(usedAsOf + 1);
      expect(db.query("SELECT * FROM engram_trace WHERE experience_id = ?").get(other)).toEqual(otherBefore);
      const maintained = snapshot();
      bank.rebuildTraces();
      expect(snapshot()).toEqual(maintained);
      const replayed = replayTrace({
        createdAt: bank.getExperience(used)!.created_at,
        uses: [at(4, 9).toISOString(), at(6, 9).toISOString()],
        clock: scopeClock(db, "shared"),
      });
      expect(bank.getTrace(used, at(6, 9))!.strength).toBe(replayed.strength);
    } finally {
      bank.close();
      db.close();
    }
  });
});

describe("engram use log and trace", () => {
  test("a use strengthens once per session, unknown and over-ceiling ids stay untouched", () => {
    const bank = new ExperienceBank({ dbPath: ":memory:" });
    try {
      const id = engram(bank, { condition: "pool exhaustion" });
      const secret = engram(bank, { condition: "secret rotation", sensitivity: "private" });
      const fresh = bank.getTrace(id, at(0))!;
      expect(fresh).toMatchObject({
        strength: DEFAULT_ENGRAM_PARAMS.initialStrength,
        stability: DEFAULT_ENGRAM_PARAMS.initialStability,
        useCount: 0,
        lastUsedAt: null,
        state: "active",
        standing: false,
        linkCount: 0,
      });

      const first = bank.recordUse({
        ids: [id, "exp_missing", secret, id],
        sessionKey: "session-a",
        now: at(0, 14),
        sensitivityCeiling: "work",
      });
      expect(first.reinforced).toEqual([id]);
      expect(first.alreadyThisSession).toEqual([]);
      expect(first.unknown).toEqual(["exp_missing", secret]);
      expect(first.linksFormed).toBe(0);

      const used = bank.getTrace(id, at(0, 14))!;
      expect(used.useCount).toBe(1);
      // One lived hour (12:00) since creation, so the use counts as one hour of spacing.
      const p = DEFAULT_ENGRAM_PARAMS;
      const spacing = Math.min(1, 1 / p.spacingLivedHours);
      const decayed = p.initialStrength *
        Math.exp(-p.decayRate * Math.exp(-p.stabilityProtection * p.initialStability));
      expect(used.spacedUses).toBeCloseTo(spacing, 10);
      expect(used.strength).toBeCloseTo(Math.max(p.initialStrength, decayed + spacing * p.useStrengthGain), 10);
      expect(used.accessibility).toBe(DEFAULT_ENGRAM_PARAMS.useAccessibility);
      expect(used.lastUsedAt).toBe(at(0, 14).toISOString());
      expect(bank.getExperience(id)!.use_count).toBe(1);
      expect(bank.getTrace(secret, at(0, 14))!.useCount).toBe(0);

      const repeat = bank.recordUse({ ids: [id], sessionKey: "session-a", now: at(0, 15) });
      expect(repeat.reinforced).toEqual([]);
      expect(repeat.alreadyThisSession).toEqual([id]);
      expect(bank.getTrace(id, at(0, 15))!.useCount).toBe(1);
      expect(bank.getExperience(id)!.use_count).toBe(1);

      const next = bank.recordUse({ ids: [id], sessionKey: "session-b", now: at(0, 16) });
      expect(next.reinforced).toEqual([id]);
      expect(bank.getTrace(id, at(0, 16))!.useCount).toBe(2);

      expect(() => bank.recordUse({ ids: [id], sessionKey: "  ", now: at(0, 16) })).toThrow();
      expect(() =>
        bank.recordUse({ ids: [id], sessionKey: "s", sensitivityCeiling: "secret" as MemtSensitivity }),
      ).toThrow();
      expect(() =>
        bank.recordUse({ ids: Array.from({ length: 101 }, (_, i) => `exp_${i}`), sessionKey: "s" }),
      ).toThrow();
    } finally {
      bank.close();
    }
  });

  test("massed same-hour reports from many sessions add little strength, stability or use weight", () => {
    const bank = new ExperienceBank({ dbPath: ":memory:" });
    try {
      const p = DEFAULT_ENGRAM_PARAMS;
      const massed = engram(bank, { condition: "massed practice" });
      const spaced = engram(bank, { condition: "spaced practice" });
      liveDays(bank, [massed, spaced], 1, 9);
      for (let i = 0; i < 5; i += 1) {
        bank.recordUse({ ids: [massed], sessionKey: `m${i}`, now: at(10, 13 + i * 0.1) });
      }
      for (let i = 0; i < 5; i += 1) {
        bank.recordUse({ ids: [spaced], sessionKey: `s${i}`, now: at(2 + i * 2, 12.5) });
      }
      const m = bank.getTrace(massed, at(10, 14))!;
      const s = bank.getTrace(spaced, at(10, 14))!;
      expect(m.useCount).toBe(5);
      expect(s.useCount).toBe(5);
      // The first massed use is fully spaced from creation; the other four add a few minutes each.
      expect(m.spacedUses).toBeLessThan(1 + 4 * (0.1 / p.spacingLivedHours) + 1e-9);
      expect(s.spacedUses).toBeCloseTo(5, 10);
      expect(m.stability - p.initialStability).toBeLessThan(1.5 * p.stabilityGainCap);
      expect(s.stability - m.stability).toBeGreaterThan(2 * p.stabilityGainBase);
      expect(s.stability).toBeLessThanOrEqual(p.stabilityCap);
      expect(m.strength).toBeLessThan(s.strength);
      expect(useSignal(m, p)).toBeLessThan(useSignal(s, p));
    } finally {
      bank.close();
    }
  });

  test("ten well-spaced uses lengthen the half-life; the stability gain can make that clearly longer", () => {
    const hours = Array.from({ length: 24 * 40 }, (_, i) => hourEpoch(at(0, 0).getTime()) + i);
    const clock = createLivedClock(hours);
    const uses = Array.from({ length: 10 }, (_, i) => at(1 + 3 * i).toISOString());
    const gain = (p: EngramParams) => {
      const trained = replayTrace({ createdAt: at(0).toISOString(), uses, clock, params: p });
      expect(trained.spacedUses).toBeCloseTo(10, 10);
      // Half-life ratio exp(protection * (s10 - s0)), the decay rate cancels.
      return Math.exp(p.stabilityProtection * (trained.stability - p.initialStability));
    };
    // About 2.9x under the defaults. Round one's climb kept it near 1.7x because a long
    // half-life let a stale, heavily used engram outrank its replacement; with competitor
    // uses demoting the stale one directly, round two's climb chose the longer half-life.
    expect(gain(DEFAULT_ENGRAM_PARAMS)).toBeCloseTo(2.94, 2);
    expect(gain(resolveEngramParams({ stabilityGainBase: 0.03 }))).toBeGreaterThan(4);
  });

  test("unused engrams fade then go dormant on the slow signal; grace holds young ones; standing never fades", () => {
    const bank = new ExperienceBank({ dbPath: ":memory:" });
    try {
      const plain = engram(bank, { condition: "plain note", embedding: [1, 0, 0, 0] });
      const kept = engram(bank, { condition: "standing note" });
      expect(bank.setStanding(kept, true, at(0, 13))?.standing).toBe(true);
      expect(bank.setStanding("exp_missing", true, at(0, 13))).toBeNull();

      const p = DEFAULT_ENGRAM_PARAMS;
      // Every hour from day 1 is lived, so at (day, hour) the engram has aged 1 + 24 * (day - 1) + hour hours.
      const ageAt = (day: number, hour: number) => 1 + 24 * (day - 1) + hour;
      // An unused engram keeps its initial stability, which shields both rates.
      const shield = Math.exp(-p.stabilityProtection * p.initialStability);
      const toFading = Math.log(p.initialStrength / p.fadingBelow) / (p.decayRate * shield);
      const toDormant = Math.log(p.initialStrength / p.dormantBelow) / (p.decayRate * shield);
      // The lifecycle guard of the evaluation: an unused engram fades for at least 72 lived hours of its scope.
      expect(toDormant - toFading).toBeGreaterThanOrEqual(72);
      const dayOf = (age: number) => Math.ceil((age - 1) / 24) + 1;
      liveDays(bank, [plain, kept], 1, dayOf(toDormant) + 1);

      const young = bank.getTrace(plain, at(1, 6))!;
      expect(young.accessibility).toBeCloseTo(
        Math.max(p.initialAccessibility * Math.exp(-p.accessibilityDecayRate * shield * ageAt(1, 6)), p.graceAccessibility),
        10,
      );
      expect(young.state).toBe("active");

      const lastActive = dayOf(toFading) - 1;
      const active = bank.getTrace(plain, at(lastActive, 0))!;
      expect(ageAt(lastActive, 0)).toBeGreaterThan(p.graceLivedHours);
      expect(ageAt(lastActive, 0)).toBeLessThan(toFading);
      expect(active.strength).toBeCloseTo(p.initialStrength * Math.exp(-p.decayRate * shield * ageAt(lastActive, 0)), 10);
      expect(active.accessibility).toBeCloseTo(
        p.initialAccessibility * Math.exp(-p.accessibilityDecayRate * shield * ageAt(lastActive, 0)),
        10,
      );
      expect(active.state).toBe("active");

      const fadingDay = dayOf(toFading) + 1;
      expect(ageAt(fadingDay, 0)).toBeLessThan(toDormant);
      expect(bank.getTrace(plain, at(fadingDay, 0))!.state).toBe("fading");

      const end = dayOf(toDormant) + 1;
      const old = bank.getTrace(plain, at(end, 12))!;
      expect(old.state).toBe("dormant");
      expect(old.strength).toBeLessThan(p.dormantBelow);

      const standing = bank.getTrace(kept, at(end, 12))!;
      expect(standing.state).toBe("active");
      expect(standing.accessibility).toBeGreaterThanOrEqual(p.fadingBelow);
      expect(standing.strength).toBeGreaterThanOrEqual(p.fadingBelow);

      bank.setStanding(kept, false, at(end, 12.5));
      expect(bank.getTrace(kept, at(end, 14))!.state).toBe("dormant");

      const hits = bank.searchExperiences({
        query: "",
        queryVector: [1, 0, 0, 0],
        sensitivityCeiling: "work",
        now: at(end, 12),
      });
      expect(hits.map((h) => h.experience.id)).toEqual([plain]);
      expect(hits[0]!.trace.state).toBe("dormant");
      expect(bank.getExperience(plain)).not.toBeNull();
    } finally {
      bank.close();
    }
  });

  test("ranking forgets a use long before the lifecycle does, and a use revives a dormant engram", () => {
    const bank = new ExperienceBank({ dbPath: ":memory:" });
    try {
      const p = DEFAULT_ENGRAM_PARAMS;
      const id = engram(bank, { condition: "two timescales" });
      bank.recordUse({ ids: [id], sessionKey: "s0", now: at(0, 14) });
      const shield = Math.exp(-p.stabilityProtection * bank.getTrace(id, at(0, 14))!.stability);
      // A quarter of the way to fading, the use term has all but gone.
      const quarter = Math.log(bank.getTrace(id, at(0, 14))!.strength / p.fadingBelow) / (p.decayRate * shield) / 4;
      liveDays(bank, [id], 1, Math.ceil(quarter / 24) + 1);
      const later = bank.getTrace(id, at(Math.ceil(quarter / 24) + 1, 12))!;
      expect(later.state).toBe("active");
      expect(useSignal(later, p)).toBeLessThan(0.05 * useSignal({ spacedUses: later.spacedUses, accessibility: p.useAccessibility }, p));

      const days = Math.ceil(Math.log(p.initialStrength / p.dormantBelow) / (p.decayRate * shield) / 24) + 2;
      liveDays(bank, [id], Math.ceil(quarter / 24) + 2, days);
      expect(bank.getTrace(id, at(days, 12))!.state).toBe("dormant");
      bank.recordUse({ ids: [id], sessionKey: "s1", now: at(days, 12.5) });
      const revived = bank.getTrace(id, at(days, 12.5))!;
      expect(revived.state).toBe("active");
      expect(revived.strength).toBeGreaterThanOrEqual(p.initialStrength);
      expect(revived.accessibility).toBeGreaterThanOrEqual(p.useAccessibility);
    } finally {
      bank.close();
    }
  });

  test("links form among the first co-used engrams, strengthen on repeat, and shield decay", () => {
    const bank = new ExperienceBank({ dbPath: ":memory:" });
    try {
      const ids = Array.from({ length: 17 }, (_, i) => engram(bank, { condition: `linked ${i}` }));
      const result = bank.recordUse({ ids, sessionKey: "s1", now: at(0, 13) });
      expect(result.reinforced.length).toBe(17);
      expect(result.linksFormed).toBe((15 * 14) / 2);
      expect(bank.getTrace(ids[0]!, at(0, 13))!.linkCount).toBe(14);
      expect(bank.getTrace(ids[16]!, at(0, 13))!.linkCount).toBe(0);

      const again = bank.recordUse({ ids: [ids[1]!, ids[0]!], sessionKey: "s1", now: at(0, 14) });
      expect(again.alreadyThisSession).toEqual([ids[1]!, ids[0]!]);
      expect(again.linksFormed).toBe(0);
      const { newLinkWeight, linkReinforcement } = DEFAULT_ENGRAM_PARAMS;
      expect(bank.linksOf(ids[0]!, 1)[0]!.weight).toBeCloseTo(newLinkWeight, 10);
      bank.recordUse({ ids: [ids[1]!, ids[0]!], sessionKey: "s2", now: at(0, 15) });
      const links = bank.linksOf(ids[0]!, 3);
      expect(links.length).toBe(3);
      expect(links[0]!.weight).toBeCloseTo(Math.min(1, newLinkWeight + linkReinforcement), 10);
      expect(links[0]!.relation).toBe("co_activated");
      expect(links[1]!.weight).toBeCloseTo(newLinkWeight, 10);

      const supports = bank.addLink({
        sourceId: ids[16]!,
        targetId: ids[0]!,
        relation: "supports",
        weight: 0.9,
        formedBy: "test",
        now: at(0, 15),
      });
      expect(supports?.created).toBe(true);
      expect(bank.linksOf(ids[0]!, 20).find((l) => l.relation === "supports")).toMatchObject({
        sourceId: ids[16],
        targetId: ids[0],
        relation: "supports",
        weight: 0.9,
      });
      expect(
        bank.addLink({ sourceId: ids[16]!, targetId: ids[0]!, relation: "supports", formedBy: "test" })
          ?.link.weight,
      ).toBe(1);
      expect(bank.addLink({ sourceId: ids[0]!, targetId: "exp_missing", relation: "supports", formedBy: "t" }))
        .toBeNull();
      expect(() =>
        bank.addLink({ sourceId: ids[0]!, targetId: ids[0]!, relation: "supports", formedBy: "t" }),
      ).toThrow();
      expect(() =>
        bank.addLink({ sourceId: ids[0]!, targetId: ids[1]!, relation: "related" as "supports", formedBy: "t" }),
      ).toThrow();
      expect(bank.linksOf(ids[0]!, 500).length).toBe(15);

      const base = { trace: null, createdLivedHours: 0, nowLivedHours: 200, standing: false, params: DEFAULT_ENGRAM_PARAMS };
      expect(projectTrace({ ...base, linkCount: 5 }).accessibility).toBeGreaterThan(
        projectTrace({ ...base, linkCount: 0 }).accessibility,
      );
    } finally {
      bank.close();
    }
  });

  test("repeating a use call inside one session never inflates a co-activation link", () => {
    const bank = new ExperienceBank({ dbPath: ":memory:" });
    try {
      const [a, b, c] = ["inflate a", "inflate b", "inflate c"].map((condition) => engram(bank, { condition }));
      bank.recordUse({ ids: [a!], sessionKey: "s1", now: at(0, 13) });
      expect(bank.recordUse({ ids: [a!, b!], sessionKey: "s1", now: at(0, 14) }).linksFormed).toBe(1);
      for (let i = 0; i < 5; i += 1) {
        bank.recordUse({ ids: [a!, b!], sessionKey: "s1", now: at(0, 15 + i * 0.1) });
        bank.recordUse({ ids: [b!, a!, c!], sessionKey: "s1", now: at(0, 16 + i * 0.1) });
      }
      const weight = (x: string, y: string) =>
        bank.linksOf(x, 10).find((l) => l.sourceId === y || l.targetId === y)!.weight;
      const { newLinkWeight, linkReinforcement } = DEFAULT_ENGRAM_PARAMS;
      expect(weight(a!, b!)).toBeCloseTo(newLinkWeight, 10);
      expect(weight(a!, c!)).toBeCloseTo(newLinkWeight, 10);
      expect(weight(b!, c!)).toBeCloseTo(newLinkWeight, 10);
      bank.recordUse({ ids: [a!, b!], sessionKey: "s2", now: at(1) });
      bank.recordUse({ ids: [a!, b!], sessionKey: "s2", now: at(1, 1) });
      expect(weight(a!, b!)).toBeCloseTo(Math.min(1, newLinkWeight + linkReinforcement), 10);
    } finally {
      bank.close();
    }
  });

  test("lexical ranking limits the keys before fetching traces or counting links", () => {
    const db = openMemtRegistryDb(":memory:");
    const bank = new ExperienceBank({ db });
    try {
      db.transaction(() => {
        for (let i = 0; i < 100; ++i) {
          engram(bank, { condition: "plan probe sample" + i, scope_key: "site", recommendation: "save" });
        }
      })();
      bank.searchExperiences({ query: "plan probe", sensitivityCeiling: "work", domain: "ops", scopeKey: "site", limit: 100 });
      const cached = (bank as unknown as { ftsStmtCache: Map<string, { toString(): string }> }).ftsStmtCache;
      expect([...cached.values()].map(stmt => db.query(stmt.toString()).all().length)).toEqual([80, 48]);
      for (const stmt of cached.values()) {
        const plan = db
          .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${stmt.toString()}`)
          .all()
          .map((r) => r.detail);
        // Sorting is allowed for keys and scores only. The bounded materialized
        // result must drive every graph lookup, with no second metadata sort.
        const materialized = plan.indexOf("MATERIALIZE picked");
        const hydrate = plan.indexOf("SCAN picked");
        expect(materialized).toBeGreaterThanOrEqual(0);
        expect(hydrate).toBeGreaterThan(materialized);
        expect(plan.findIndex(d => d.includes("CORRELATED SCALAR SUBQUERY"))).toBeGreaterThan(hydrate);
        expect(plan.slice(hydrate).some(d => d.includes("TEMP B-TREE"))).toBe(false);
      }
    } finally {
      bank.close();
      db.close();
    }
  });

  test("markVerified and recordOutcome count as uses through the same once-per-session path", () => {
    const bank = new ExperienceBank({ dbPath: ":memory:" });
    try {
      const id = engram(bank, { condition: "verified fix" });
      const first = bank.markVerified(id, { now: at(1, 9).toISOString() });
      expect(first?.use_count).toBe(1);
      expect(first?.outcome).toBe("verified");
      const sameDay = bank.markVerified(id, { now: at(1, 10).toISOString() });
      expect(sameDay?.use_count).toBe(1);
      expect(bank.getTrace(id, at(1, 10))!.useCount).toBe(1);

      const explicit = bank.markVerified(id, { now: at(1, 11).toISOString(), sessionKey: "agent-7" });
      expect(explicit?.use_count).toBe(2);
      const nextDay = bank.recordOutcome(id, "failed", {
        now: at(2).toISOString(),
        incrementUseCount: true,
      });
      expect(nextDay?.use_count).toBe(3);
      const noUse = bank.recordOutcome(id, "observed", { now: at(3).toISOString() });
      expect(noUse?.use_count).toBe(3);
      expect(bank.getTrace(id, at(3))!.useCount).toBe(3);
    } finally {
      bank.close();
    }
  });
});

/** Deterministic PRNG for property tests (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("trace in ranking", () => {
  test("property: an engram outside the margin is never lifted, whatever its use; inside it the lift is bounded", () => {
    const r = rng(20261202);
    for (let i = 0; i < 20_000; i += 1) {
      const params = resolveEngramParams({ tieMargin: 0.005 + r() * 0.995, tieBoostMax: r() });
      const best = 1e-4 + r() * 10;
      const relevance = r() < 0.1 ? best : best * r();
      const trace = {
        spacedUses: r() < 0.2 ? 0 : r() * 1000,
        accessibility: r(),
        strength: r(),
      };
      const use = useSignal(trace, params);
      expect(use).toBeGreaterThanOrEqual(0);
      expect(use).toBeLessThanOrEqual(1);
      const lifted = tieBreak(relevance, best, use, params);
      if ((best - relevance) / best >= params.tieMargin || trace.spacedUses === 0) {
        expect(lifted).toBe(relevance);
      } else {
        expect(lifted).toBeGreaterThanOrEqual(relevance);
        expect(lifted).toBeLessThanOrEqual(relevance + params.tieBoostMax * best * (1 + 1e-12));
      }
      // The best lift a candidate can reach still leaves it below one it trailed by the margin or more.
      const rival = best * (1 - params.tieMargin) * r();
      expect(tieBreak(rival, best, 1, params)).toBe(rival);
    }
    const p = DEFAULT_ENGRAM_PARAMS;
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(useSignal({ spacedUses: 3, accessibility: bad }, p)).toBe(0);
    }
  });

  test("a clearly more relevant engram outranks a heavily used weaker match", () => {
    const bank = new ExperienceBank({ dbPath: ":memory:" });
    try {
      const relevant = engram(bank, {
        condition: "WAL checkpoint stalls behind a long reader",
        recommendation: "Split reads into short snapshots and checkpoint",
        embedding: [1, 0, 0, 0],
      });
      const popular = engram(bank, {
        condition: "Checkpoint the cache warmer nightly",
        recommendation: "Run the warmer before traffic",
        embedding: [0.6, 0.8, 0, 0],
      });
      for (let i = 0; i < 30; i += 1) {
        bank.recordUse({ ids: [popular], sessionKey: `s${i}`, now: at(1 + i) });
      }
      liveDays(bank, [relevant], 1, 30);
      expect(bank.getTrace(relevant, at(31))!.state).toBe("dormant");

      const vector = bank.searchExperiences({
        query: "",
        queryVector: [1, 0, 0, 0],
        sensitivityCeiling: "work",
        now: at(31),
      });
      expect(vector.map((h) => h.experience.id)).toEqual([relevant, popular]);

      const hybrid = bank.searchExperiences({
        query: "WAL checkpoint stalls long reader",
        queryVector: [1, 0, 0, 0],
        sensitivityCeiling: "work",
        now: at(31),
      });
      expect(hybrid[0]!.experience.id).toBe(relevant);
      expect(hybrid.find((h) => h.experience.id === popular)!.trace.useCount).toBe(30);
      const unlifted = bank.searchExperiences({
        query: "",
        queryVector: [1, 0, 0, 0],
        sensitivityCeiling: "work",
        now: at(31),
        engramParams: { tieBoostMax: 0 },
      });
      expect(vector.find((h) => h.experience.id === popular)!.score).toBe(
        unlifted.find((h) => h.experience.id === popular)!.score,
      );
    } finally {
      bank.close();
    }
  });

  test("between near-equal matches the used engram wins, on every search path", () => {
    const bank = new ExperienceBank({ dbPath: ":memory:" });
    try {
      const unused = engram(bank, {
        scope_key: "a",
        condition: "Queue backlog grows after deploy",
        embedding: [0, 0, 1, 0],
      });
      const used = engram(bank, {
        scope_key: "b",
        condition: "Queue backlog grows after deploy",
        embedding: [0, 0, 1, 0],
        now: at(0, 13).toISOString(),
      });
      const search = (query: string, vector?: number[]) =>
        bank
          .searchExperiences({
            query,
            ...(vector !== undefined ? { queryVector: vector } : {}),
            sensitivityCeiling: "work",
            now: at(1),
          })
          .map((h) => h.experience.id);

      expect(search("", [0, 0, 1, 0])[0]).toBe(unused);
      expect(search("queue backlog deploy")[0]).toBe(unused);
      expect(search("queue backlog deploy", [0, 0, 1, 0])[0]).toBe(unused);
      bank.recordUse({ ids: [used], sessionKey: "s1", now: at(1, 9) });
      expect(search("", [0, 0, 1, 0])[0]).toBe(used);
      expect(search("queue backlog deploy")[0]).toBe(used);
      expect(search("queue backlog deploy", [0, 0, 1, 0])[0]).toBe(used);
      expect(search("")[0]).toBe(used);

      const neutral = bank.searchExperiences({
        query: "",
        queryVector: [0, 0, 1, 0],
        sensitivityCeiling: "work",
        now: at(1),
        engramParams: { tieBoostMax: 0 },
      });
      expect(neutral[0]!.experience.id).toBe(unused);
      expect(() =>
        bank.searchExperiences({
          query: "",
          sensitivityCeiling: "work",
          engramParams: { traceWieght: 0 } as never,
        }),
      ).toThrow();
    } finally {
      bank.close();
    }
  });

  test("searchExperiences writes nothing", () => {
    const db = openMemtRegistryDb(":memory:");
    const bank = new ExperienceBank({ db });
    try {
      const id = engram(bank, { condition: "write-free read", embedding: [1, 0, 0, 0] });
      bank.recordUse({ ids: [id], sessionKey: "s", now: at(0, 13) });
      const before = count(db, "SELECT total_changes() AS n");
      bank.searchExperiences({ query: "", queryVector: [1, 0, 0, 0], sensitivityCeiling: "private" });
      bank.searchExperiences({ query: "write free", sensitivityCeiling: "private" });
      bank.searchExperiences({ query: "", sensitivityCeiling: "private" });
      bank.getTrace(id);
      bank.linksOf(id);
      expect(count(db, "SELECT total_changes() AS n")).toBe(before);
    } finally {
      bank.close();
      db.close();
    }
  });
});

describe("trace math", () => {
  const p = DEFAULT_ENGRAM_PARAMS;
  const allLived = createLivedClock(Array.from({ length: 24 * 10 }, (_, i) => hourEpoch(at(0, 0).getTime()) + i));

  test("replay orders uses by time, not by string, and rejects a timestamp it cannot read", () => {
    // 12:00-05:00 is 17:00Z: later in time, earlier as a string.
    const uses = ["2026-01-02T12:00:00.000-05:00", "2026-01-02T13:00:00.000Z"];
    const forward = replayTrace({ createdAt: at(0).toISOString(), uses, clock: allLived });
    const backward = replayTrace({ createdAt: at(0).toISOString(), uses: [...uses].reverse(), clock: allLived });
    expect(backward).toEqual(forward);
    expect(forward.lastUsedAt).toBe(uses[0]!);
    expect(forward.spacedUses).toBeCloseTo(1 + Math.min(1, 4 / p.spacingLivedHours), 10);
    expect(() => replayTrace({ createdAt: at(0).toISOString(), uses: ["not a date"], clock: allLived })).toThrow(RangeError);
    expect(() => replayTrace({ createdAt: "never", uses: [], clock: allLived })).toThrow(RangeError);
  });

  test("a reinforcement never moves lastUsedAt backwards", () => {
    const later = reinforceTrace(initialTrace(0, p), 50, at(2).toISOString(), p);
    const late = reinforceTrace(later, 40, at(1).toISOString(), p);
    expect(late.lastUsedAt).toBe(at(2).toISOString());
    expect(late.asOfLivedHours).toBe(50);
    expect(late.useCount).toBe(2);
  });

  test("grace never applies at a negative age; standing engrams and lessons are floored in accessibility and strength", () => {
    const faint = resolveEngramParams({ initialAccessibility: 0.1, initialStrength: 0.1, graceAccessibility: 0.4 });
    const base = { trace: null, createdLivedHours: 100, linkCount: 0, standing: false, params: faint };
    expect(projectTrace({ ...base, nowLivedHours: 90 }).accessibility).toBe(0.1);
    expect(projectTrace({ ...base, nowLivedHours: 101 }).accessibility).toBe(0.4);
    for (const flags of [{ standing: true }, { isLesson: true }]) {
      const old = projectTrace({ ...base, ...flags, nowLivedHours: 1e6 });
      expect(old.accessibility).toBe(faint.fadingBelow);
      expect(old.strength).toBe(faint.fadingBelow);
      expect(old.state).toBe("active");
    }
    expect(projectTrace({ ...base, nowLivedHours: 1e6 }).strength).toBeLessThan(faint.fadingBelow);
  });

  test("params are validated as a whole", () => {
    const bad: Partial<EngramParams>[] = [
      { decayRate: -0.01 },
      { useCountScale: 0 },
      { spacingLivedHours: 0 },
      { tieMargin: 0 },
      { tieBoostMax: 1.5 },
      { stabilityCap: 0 },
      { stabilityCap: 1.2 },
      { stabilityGainCap: 0 },
      { newLinkWeight: 0 },
      { dormantBelow: 0.2, fadingBelow: 0.1 },
      { fadingBelow: 1.1 },
      { interference: 1.1 },
      { interference: -0.1 },
      { coActivationLimit: 2.5 },
      { decayRate: Number.NaN },
      { tieMargin: Number.POSITIVE_INFINITY },
    ];
    for (const override of bad) expect(() => resolveEngramParams(override)).toThrow(RangeError);
    expect(() => new ExperienceBank({ dbPath: ":memory:", engramParams: { stabilityCap: 2 } })).toThrow(RangeError);
    expect(resolveEngramParams({ dormantBelow: 0.1, fadingBelow: 0.1, tieMargin: 1, stabilityCap: 1 }).tieMargin).toBe(1);
    expect(resolveEngramParams({})).toEqual(p);
  });
});

/** A 16-dimensional vector with the given components set. */
function vec(...components: readonly (readonly [number, number])[]): number[] {
  const v = new Array<number>(16).fill(0);
  for (const [i, x] of components) v[i] = x;
  return v;
}

/**
 * The trace a bank with other dynamics reads from the same registry. A fresh
 * bank each time: banks sharing one connection cannot see each other's
 * commits, so a long-lived second bank would keep stale clocks.
 */
function traceUnder(db: Database, params: Partial<EngramParams>, id: string, now: Date) {
  const reader = new ExperienceBank({ db, engramParams: params });
  try {
    return reader.getTrace(id, now);
  } finally {
    reader.close();
  }
}

/** Distinct competitors logged against `id` after its last use, read straight from the logs. */
function outcompetedCount(db: Database, id: string): number {
  return count(
    db,
    `SELECT count(DISTINCT i.cause_id) AS n FROM engram_interference i JOIN engram_trace t ON t.experience_id = i.experience_id
     WHERE i.experience_id = ? AND i.at > t.last_used_at`,
    id,
  );
}

describe("interference", () => {
  test("a use logs its five closest used competitors, never co-used, standing, lesson, superseded, unused, other-scope or other-sensitivity ones", () => {
    const db = openMemtRegistryDb(":memory:");
    const bank = new ExperienceBank({ db, engramParams: { interference: 0.5, graceLivedHours: 0 } });
    const neutral = { interference: 0, graceLivedHours: 0 };
    try {
      const near = (name: string, dim: number, overrides: Partial<RecordExperienceInput> = {}) =>
        engram(bank, { scope_key: "s", condition: `${name} competitor`, embedding: vec([0, 1], [dim, 0.5]), ...overrides });
      const cause = engram(bank, { scope_key: "s", condition: "chosen procedure", embedding: vec([0, 1]) });
      // Cosine with the cause falls from about 0.86 to 0.76 down the list; every exclusion below is closer, at 0.89.
      const ranked = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"].map((name, k) =>
        engram(bank, { scope_key: "s", condition: `${name} rival`, embedding: vec([0, 1], [k + 1, 0.6 + 0.05 * k]) }),
      );
      const coUsed = near("co-used", 7);
      const standing = near("standing", 8);
      const lesson = near("lesson", 9);
      const superseded = near("superseded", 10);
      const otherScope = near("other scope", 11, { scope_key: "elsewhere" });
      const hidden = near("private", 12, { sensitivity: "private" });
      const unused = near("unused", 13);
      const unlike = engram(bank, { scope_key: "s", condition: "unrelated habit", embedding: vec([14, 1]) });
      const used = [...ranked, standing, lesson, superseded, otherScope, hidden, unlike];
      for (const id of used) bank.recordUse({ ids: [id], sessionKey: `early-${id}`, now: at(0, 13) });
      bank.setStanding(standing, true, at(0, 14));
      db.query("UPDATE experiences SET is_lesson = 1 WHERE id = ?").run(lesson);
      bank.recordOutcome(superseded, "superseded", { now: at(0, 14).toISOString() });

      const result = bank.recordUse({ ids: [coUsed, cause], sessionKey: "cause", now: at(1, 9) });
      expect(result.reinforced).toEqual([coUsed, cause]);
      const victimsOf = (causeId: string) =>
        db
          .query<{ id: string }, [string]>("SELECT experience_id AS id FROM engram_interference WHERE cause_id = ? ORDER BY id")
          .all(causeId)
          .map((r) => r.id);
      expect(victimsOf(cause)).toEqual(ranked.slice(0, 5).sort());
      expect(victimsOf(coUsed)).not.toContain(cause);
      for (const id of [standing, lesson, superseded, otherScope, hidden, unused, unlike]) {
        expect(
          count(db, "SELECT count(*) AS n FROM engram_interference WHERE experience_id = ? AND session_key = 'cause'", id),
        ).toBe(0);
      }
      // Reading a demoted trace, on any path, writes nothing.
      const before = changes(db);

      // Each distinct competitor costs `interference` of accessibility; strength and the lifecycle are untouched.
      const first = ranked[0]!;
      const n = outcompetedCount(db, first);
      expect(n).toBeGreaterThanOrEqual(1);
      const demoted = bank.getTrace(first, at(1, 10))!;
      const undemoted = traceUnder(db, neutral, first, at(1, 10))!;
      expect(demoted.accessibility).toBeCloseTo(undemoted.accessibility * 0.5 ** n, 12);
      expect(demoted.strength).toBe(undemoted.strength);
      expect(demoted.state).toBe(undemoted.state);
      const hit = (b: ExperienceBank) =>
        b.searchExperiences({ query: "", queryVector: vec([0, 1], [1, 0.6]), sensitivityCeiling: "private", now: at(1, 10) })
          .find((h) => h.experience.id === first)!.trace;
      expect(hit(bank)).toEqual(demoted);
      expect(changes(db)).toBe(before);

      // Its own next use restores it.
      bank.recordUse({ ids: [first], sessionKey: "later", now: at(1, 11) });
      expect(outcompetedCount(db, first)).toBe(0);
      expect(bank.getTrace(first, at(1, 12))).toEqual(traceUnder(db, neutral, first, at(1, 12)));
    } finally {
      bank.close();
      db.close();
    }
  });

  test("a competitor made more sensitive by a merge stops counting, and purging it removes its effect and its rows", () => {
    const db = openMemtRegistryDb(":memory:");
    const bank = new ExperienceBank({ db, engramParams: { interference: 0.5, graceLivedHours: 0 } });
    try {
      const victim = engram(bank, { scope_key: "s", condition: "old way to rotate keys", embedding: vec([0, 1], [1, 0.5]) });
      const cause = engram(bank, {
        scope_key: "s",
        condition: "new way to rotate keys",
        embedding: vec([0, 1], [2, 0.5]),
        citations: ["event:new-way"],
      });
      bank.recordUse({ ids: [victim], sessionKey: "s0", now: at(0, 13) });
      bank.recordUse({ ids: [cause], sessionKey: "s1", now: at(1, 9) });
      const plain = traceUnder(db, { interference: 0, graceLivedHours: 0 }, victim, at(1, 10))!;
      const outcompeted = bank.getTrace(victim, at(1, 10))!;
      expect(outcompeted.accessibility).toBeCloseTo(plain.accessibility * 0.5, 12);

      bank.recordExperience({
        domain: "ops",
        scope_key: "s",
        sensitivity: "private",
        condition: "new way to rotate keys",
        recommendation: "Handle new way to rotate keys",
        now: at(1, 9.5).toISOString(),
      });
      expect(bank.getExperience(cause)!.sensitivity).toBe("private");
      expect(bank.getTrace(victim, at(1, 10))).toEqual(plain);

      db.query("UPDATE experiences SET sensitivity = 'work' WHERE id = ?").run(cause);
      expect(bank.getTrace(victim, at(1, 10))).toEqual(outcompeted);
      expect(bank.purgeBySourceRefs(["new-way"]).purgedIds).toEqual([cause]);
      expect(count(db, "SELECT count(*) AS n FROM engram_interference")).toBe(0);
      expect(bank.getTrace(victim, at(1, 10))).toEqual(plain);
    } finally {
      bank.close();
      db.close();
    }
  });
});

describe("link count", () => {
  test("a private neighbour changes neither the visible count nor the ranking for a lower-ceiling caller", () => {
    const db = openMemtRegistryDb(":memory:");
    const bank = new ExperienceBank({ db });
    try {
      const linked = engram(bank, { scope_key: "pair", condition: "Cache stampede after deploy", embedding: [1, 0, 0, 0] });
      const twin = engram(bank, { scope_key: "twin", condition: "Cache stampede after deploy", embedding: [1, 0, 0, 0] });
      const secret = engram(bank, { scope_key: "pair", condition: "Escrow account rotation", sensitivity: "private" });
      const publicNote = engram(bank, { scope_key: "pair", condition: "Public status page", sensitivity: "public" });
      liveDays(bank, [linked, twin], 1, 2);
      bank.recordUse({ ids: [linked], sessionKey: "s1", now: at(3, 9) });
      bank.recordUse({ ids: [twin], sessionKey: "s1", now: at(3, 9) });
      liveDays(bank, [linked, twin], 4, 20);
      const search = () =>
        bank
          .searchExperiences({ query: "cache stampede deploy", queryVector: [1, 0, 0, 0], sensitivityCeiling: "work", now: at(20, 23) })
          .map((h) => [h.experience.id, h.score, h.trace.linkCount, h.trace.accessibility]);
      const before = search();

      bank.addLink({ sourceId: linked, targetId: secret, relation: "supports", weight: 1, formedBy: "test", now: at(20, 22.5) });
      bank.addLink({ sourceId: secret, targetId: linked, relation: "co_activated", weight: 1, formedBy: "test", now: at(20, 22.5) });
      expect(bank.getTrace(linked, at(20, 23))!.linkCount).toBe(0);
      expect(search()).toEqual(before);
      // The private engram itself may count its work neighbour: anyone who sees it may see that one too.
      expect(bank.getTrace(secret, at(20, 23))!.linkCount).toBe(2);

      bank.addLink({ sourceId: publicNote, targetId: linked, relation: "contradicts", weight: 1, formedBy: "test", now: at(20, 22.5) });
      expect(bank.getTrace(linked, at(20, 23))!.linkCount).toBe(0);
      bank.addLink({ sourceId: publicNote, targetId: linked, relation: "supports", weight: 1, formedBy: "test", now: at(20, 22.5) });
      expect(bank.getTrace(linked, at(20, 23))!.linkCount).toBe(1);
      expect(bank.getTrace(publicNote, at(20, 23))!.linkCount).toBe(0);

      // A neighbour that a dedup merge makes more sensitive stops counting, on the cached vector path too.
      const neighbour = engram(bank, { scope_key: "pair", condition: "Warm the cache before deploy", now: at(20, 22.6).toISOString() });
      bank.addLink({ sourceId: linked, targetId: neighbour, relation: "co_activated", weight: 1, formedBy: "test", now: at(20, 22.6) });
      const linkedHit = () =>
        bank
          .searchExperiences({ query: "", queryVector: [1, 0, 0, 0], sensitivityCeiling: "work", now: at(20, 23) })
          .find((h) => h.experience.id === linked)!.trace.linkCount;
      expect(linkedHit()).toBe(2);
      const merged = bank.recordExperience({
        domain: "ops",
        scope_key: "pair",
        sensitivity: "private",
        condition: "Warm the cache before deploy",
        recommendation: "Handle Warm the cache before deploy",
        now: at(20, 22.7).toISOString(),
      });
      expect(merged.mergedIntoId).toBe(neighbour);
      expect(bank.getExperience(neighbour)!.sensitivity).toBe("private");
      expect(linkedHit()).toBe(1);
    } finally {
      bank.close();
      db.close();
    }
  });
});

describe("trace cache", () => {
  test("rebuildTraces reproduces the incrementally maintained cache exactly", () => {
    const db = openMemtRegistryDb(":memory:");
    const bank = new ExperienceBank({ db });
    try {
      const ids = Array.from({ length: 6 }, (_, i) =>
        engram(bank, { condition: `rebuild ${i}`, embedding: [1, i, 0, 0] }, i % 3),
      );
      let session = 0;
      for (let day = 3; day < 20; day += 1) {
        const picked = ids.filter((_, i) => (day + i) % 3 === 0);
        bank.recordUse({ ids: picked, sessionKey: `s${(session += 1)}`, now: at(day, 8 + (day % 5)) });
        if (day % 4 === 0) {
          bank.recordUse({ ids: picked, sessionKey: `s${(session += 1)}`, now: at(day, 20) });
        }
      }
      bank.recordUse({ ids: [ids[0]!], sessionKey: "late-arrival", now: at(10, 3) });
      bank.markVerified(ids[1]!, { now: at(19, 23).toISOString() });

      const snapshot = () =>
        db.query("SELECT * FROM engram_trace ORDER BY experience_id").all();
      const maintained = snapshot();
      expect(maintained.length).toBe(6);
      const result = bank.rebuildTraces();
      expect(result.rebuilt).toBe(6);
      expect(snapshot()).toEqual(maintained);

      const uses = db
        .query<{ used_at: string }, [string]>(
          "SELECT used_at FROM engram_uses WHERE experience_id = ? ORDER BY used_at",
        )
        .all(ids[0]!)
        .map((r) => r.used_at);
      const clock = scopeClock(db, bank.getExperience(ids[0]!)!.scope_key);
      const replayed = replayTrace({
        createdAt: bank.getExperience(ids[0]!)!.created_at,
        uses,
        clock,
      });
      expect(bank.getTrace(ids[0]!, new Date(Date.parse(replayed.lastUsedAt!)))!.strength).toBe(
        replayed.strength,
      );
    } finally {
      bank.close();
      db.close();
    }
  });

  test("a bank with its own dynamics writes the cache that rebuildTraces derives under them", () => {
    const custom = { useStrengthGain: 0.2, decayRate: 0.03, stabilityGainBase: 0.02, useAccessibility: 0.9 };
    const db = openMemtRegistryDb(":memory:");
    const bank = new ExperienceBank({ db, engramParams: custom });
    const plain = new ExperienceBank({ dbPath: ":memory:" });
    try {
      expect(bank.engramParams).toMatchObject(custom);
      expect(() => new ExperienceBank({ dbPath: ":memory:", engramParams: { decayRat: 1 } as never })).toThrow();
      const ids = Array.from({ length: 4 }, (_, i) => engram(bank, { condition: `custom ${i}` }, i));
      const twin = engram(plain, { condition: "custom 0" }, 0);
      for (let day = 4; day < 16; day += 1) {
        bank.recordUse({ ids: ids.filter((_, i) => (day + i) % 2 === 0), sessionKey: `s${day}`, now: at(day) });
        if (day % 2 === 0) plain.recordUse({ ids: [twin], sessionKey: `s${day}`, now: at(day) });
      }
      bank.markVerified(ids[3]!, { now: at(16).toISOString() });
      plain.recordUse({ ids: [twin], sessionKey: "x", now: at(16) });

      const snapshot = () => db.query("SELECT * FROM engram_trace ORDER BY experience_id").all();
      const maintained = snapshot();
      expect(bank.getTrace(ids[0]!, at(16))!.strength).not.toBeCloseTo(plain.getTrace(twin, at(16))!.strength, 3);

      expect(bank.rebuildTraces().rebuilt).toBe(4);
      expect(snapshot()).toEqual(maintained);
      bank.rebuildTraces({ engramParams: DEFAULT_ENGRAM_PARAMS });
      expect(snapshot()).not.toEqual(maintained);
      bank.rebuildTraces();
      expect(snapshot()).toEqual(maintained);

      const lived = count(db, "SELECT count(*) AS n FROM engram_lived_hours");
      bank.rebuildTraces();
      expect(count(db, "SELECT count(*) AS n FROM engram_lived_hours")).toBe(lived);

      const hit = bank.searchExperiences({ query: "custom", sensitivityCeiling: "work", now: at(16) })
        .find((h) => h.experience.id === ids[0]!)!;
      expect(hit.trace).toEqual(bank.getTrace(ids[0]!, at(16))!);
    } finally {
      bank.close();
      plain.close();
      db.close();
    }
  });

  test("purge leaves no rows for the purged engram in any engram table", () => {
    const db = openMemtRegistryDb(":memory:");
    const bank = new ExperienceBank({ db });
    try {
      const doomed = engram(bank, {
        condition: "purged engram",
        citations: ["event:doomed"],
        embedding: [0, 1, 0, 0],
      });
      const neighbour = engram(bank, { condition: "neighbour engram", embedding: [0, 1, 0, 0.1] });
      bank.searchExperiences({ query: "", queryVector: [0, 1, 0, 0], sensitivityCeiling: "work" });
      bank.recordUse({ ids: [doomed, neighbour], sessionKey: "s1", now: at(1) });
      bank.addLink({ sourceId: neighbour, targetId: doomed, relation: "supports", formedBy: "test", now: at(1) });
      bank.setStanding(doomed, true, at(1));
      expect(count(db, "SELECT count(*) AS n FROM engram_uses WHERE experience_id = ?", doomed)).toBe(1);
      expect(count(db, "SELECT count(*) AS n FROM engram_trace WHERE experience_id = ?", doomed)).toBe(1);
      expect(
        count(db, "SELECT count(*) AS n FROM engram_links WHERE source_id = ? OR target_id = ?", doomed, doomed),
      ).toBe(2);
      expect(bank.getTrace(neighbour, at(1))!.linkCount).toBe(2);

      expect(bank.purgeBySourceRefs(["doomed"]).purgedIds).toEqual([doomed]);
      for (const sql of [
        "SELECT count(*) AS n FROM experiences WHERE id = ?1",
        "SELECT count(*) AS n FROM experiences_fts WHERE id = ?1",
        "SELECT count(*) AS n FROM experience_sources WHERE experience_id = ?1",
        "SELECT count(*) AS n FROM engram_uses WHERE experience_id = ?1",
        "SELECT count(*) AS n FROM engram_trace WHERE experience_id = ?1",
        "SELECT count(*) AS n FROM engram_links WHERE source_id = ?1 OR target_id = ?1",
        "SELECT count(*) AS n FROM engram_interference WHERE experience_id = ?1 OR cause_id = ?1",
      ]) {
        expect(count(db, sql, doomed)).toBe(0);
      }
      expect(bank.getTrace(doomed)).toBeNull();
      expect(bank.getTrace(neighbour, at(1))!.linkCount).toBe(0);
      const hits = bank.searchExperiences({ query: "", queryVector: [0, 1, 0, 0], sensitivityCeiling: "work" });
      expect(hits.map((h) => h.experience.id)).toEqual([neighbour]);
      expect(hits[0]!.trace.linkCount).toBe(0);
    } finally {
      bank.close();
      db.close();
    }
  });
});

const ORIGIN_MAIN_EXPERIENCES_DDL = `
CREATE TABLE IF NOT EXISTS experiences (
  id TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  sensitivity TEXT NOT NULL CHECK (
    sensitivity IN ('public', 'work', 'personal', 'private')
  ),
  condition TEXT NOT NULL,
  recommendation TEXT NOT NULL,
  verification TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (
    outcome IN ('verified', 'observed', 'failed', 'superseded')
  ),
  citations_json TEXT NOT NULL,
  confidence REAL NOT NULL CHECK (confidence >= 0.0 AND confidence <= 1.0),
  use_count INTEGER NOT NULL DEFAULT 0 CHECK (use_count >= 0),
  internalized_in_snapshot TEXT,
  embedding BLOB,
  dedup_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_experiences_domain_scope ON experiences(domain, scope_key);
CREATE INDEX IF NOT EXISTS idx_experiences_dedup ON experiences(dedup_key);
CREATE INDEX IF NOT EXISTS idx_experiences_filter ON experiences(sensitivity, outcome, domain);
CREATE INDEX IF NOT EXISTS idx_experiences_uninternalized
  ON experiences(outcome, domain, sensitivity, confidence DESC)
  WHERE internalized_in_snapshot IS NULL;
CREATE TABLE IF NOT EXISTS experience_sources (
  experience_id TEXT NOT NULL REFERENCES experiences(id) ON DELETE CASCADE,
  source_ref TEXT NOT NULL,
  PRIMARY KEY (experience_id, source_ref)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_experience_sources_ref ON experience_sources(source_ref);
CREATE VIRTUAL TABLE IF NOT EXISTS experiences_fts USING fts5(
  id UNINDEXED, domain, scope_key, condition, recommendation, verification,
  tokenize = 'unicode61 remove_diacritics 2'
);
INSERT INTO experiences_fts(experiences_fts, rank)
  VALUES('rank', 'bm25(0.0, 2.5, 2.0, 3.0, 2.5, 1.0)');
`;

function createOriginMainRegistry(path: string): void {
  const db = new Database(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(ORIGIN_MAIN_EXPERIENCES_DDL);
  const created = at(0).toISOString();
  db.query(
    `INSERT INTO experiences (id, domain, scope_key, sensitivity, condition, recommendation,
       verification, outcome, citations_json, confidence, use_count, internalized_in_snapshot,
       embedding, dedup_key, created_at, updated_at)
     VALUES ('exp_legacy', 'ops', 'legacy', 'work', 'Legacy pool exhaustion', 'Cap the pool',
       '', 'verified', '["event:legacy"]', 0.8, 3, NULL, NULL, 'k', ?, ?)`,
  ).run(created, created);
  db.query(
    `INSERT INTO experiences_fts (id, domain, scope_key, condition, recommendation, verification)
     VALUES ('exp_legacy', 'ops', 'legacy', 'Legacy pool exhaustion', 'Cap the pool', '')`,
  ).run();
  db.close();
}

describe("schema", () => {
  test("a read-only handle on an origin/main registry reads traces as creation defaults", () => {
    const path = join(tempRoot, "legacy-readonly.sqlite");
    createOriginMainRegistry(path);
    const db = new Database(path, { readonly: true });
    try {
      expect(hasEngramSchema(db)).toBe(false);
      const bank = new ExperienceBank({ db });
      const hits = bank.searchExperiences({ query: "pool exhaustion", sensitivityCeiling: "work", now: at(30) });
      expect(hits.map((h) => h.experience.id)).toEqual(["exp_legacy"]);
      expect(hits[0]!.experience.use_count).toBe(3);
      expect(hits[0]!.trace).toMatchObject({ useCount: 0, standing: false, linkCount: 0, state: "active" });
      expect(bank.searchExperiences({ query: "", sensitivityCeiling: "work" }).length).toBe(1);
      expect(bank.getTrace("exp_legacy", at(30))!.strength).toBe(DEFAULT_ENGRAM_PARAMS.initialStrength);
      expect(bank.linksOf("exp_legacy")).toEqual([]);
      expect(
        db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE name LIKE 'engram%'").all(),
      ).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("openMemtRegistryDb upgrades an origin/main registry in place and stays idempotent", () => {
    const path = join(tempRoot, "legacy-upgrade.sqlite");
    createOriginMainRegistry(path);
    for (let open = 0; open < 2; open += 1) {
      const db = openMemtRegistryDb(path);
      try {
        expect(hasEngramSchema(db)).toBe(true);
        const standingCols = db
          .query<{ n: number }, []>(
            "SELECT count(*) AS n FROM pragma_table_info('experiences') WHERE name = 'standing'",
          )
          .get();
        expect(standingCols?.n).toBe(1);
        expect(count(db, "SELECT standing AS n FROM experiences WHERE id = 'exp_legacy'")).toBe(0);
        expect(count(db, "SELECT is_lesson AS n FROM experiences WHERE id = 'exp_legacy'")).toBe(0);
        expect(count(db, "SELECT count(*) AS n FROM engram_questions")).toBe(0);
        expect(count(db, "SELECT count(*) AS n FROM engram_interference")).toBe(0);
      } finally {
        db.close();
      }
    }
    const bank = new ExperienceBank({ dbPath: path });
    try {
      expect(bank.getTrace("exp_legacy", at(1))!.useCount).toBe(0);
      expect(bank.recordUse({ ids: ["exp_legacy"], sessionKey: "s", now: at(1) }).reinforced).toEqual([
        "exp_legacy",
      ]);
      expect(bank.getExperience("exp_legacy")!.use_count).toBe(4);
      expect(bank.getTrace("exp_legacy", at(1))!.useCount).toBe(1);
      expect(bank.setStanding("exp_legacy", true, at(1))!.standing).toBe(true);
    } finally {
      bank.close();
    }

    const readonly = new Database(path, { readonly: true });
    try {
      const bank2 = new ExperienceBank({ db: readonly });
      expect(bank2.getTrace("exp_legacy", at(2))).toMatchObject({ useCount: 1, standing: true });
      const hits = bank2.searchExperiences({ query: "legacy pool", sensitivityCeiling: "work", now: at(2) });
      expect(hits[0]!.trace.useCount).toBe(1);
    } finally {
      readonly.close();
    }
  });

  test("a fresh registry carries every engram table and the standing column", () => {
    const db = openMemtRegistryDb(":memory:");
    try {
      expect(hasEngramSchema(db)).toBe(true);
      const bank = new ExperienceBank({ db });
      const id = engram(bank, { condition: "fresh registry" });
      expect(bank.getTrace(id, at(0, 13))).toMatchObject({ useCount: 0, state: "active" });
      expect(count(db, "SELECT count(*) AS n FROM engram_lived_hours")).toBe(1);
      expect(count(db, "SELECT count(*) AS n FROM engram_trace")).toBe(0);
      expect(count(db, "SELECT count(*) AS n FROM engram_interference")).toBe(0);
      expect(count(db, "SELECT count(*) AS n FROM engram_questions")).toBe(0);
      expect(bank.consolidate({ now: at(5) })).toEqual({
        examined: 1,
        linksFormed: 0,
        questionsQueued: 0,
        questionsRetired: 0,
      });
      expect(bank.briefing({ sensitivityCeiling: "work", now: at(5) }).recent.map((e) => e.id)).toEqual([id]);
    } finally {
      db.close();
    }
  });

  test("dedup sensitivity upgrade updates vector-cache visibility and clears cross-ceiling interference", () => {
    const bank = new ExperienceBank({ dbPath: ":memory:" });
    try {
      const target = engram(bank, {
        scope_key: "pool",
        sensitivity: "work",
        condition: "stale pool config",
        recommendation: "old pool knob",
        embedding: [1, 0, 0, 0],
      });
      const competitor = engram(bank, {
        scope_key: "pool",
        sensitivity: "work",
        condition: "stale pool config replacement",
        recommendation: "new pool knob",
        embedding: [0.8, 0.6, 0, 0],
      });
      expect(competitor).not.toBe(target);
      // Use target first so competitor's later use logs competitor interference against target.
      bank.recordUse({ ids: [target], sessionKey: "s0", now: at(0, 13) });
      bank.recordUse({ ids: [competitor], sessionKey: "s1", now: at(0, 14) });

      // Populate vector cache before sensitivity upgrade and record target's demoted accessibility.
      const beforeHits = bank.searchExperiences({
        query: "stale pool",
        queryVector: [1, 0, 0, 0],
        sensitivityCeiling: "work",
        now: at(0, 15),
      });
      expect(beforeHits.map((h) => h.experience.id)).toContain(competitor);
      const beforeTargetAcc = beforeHits.find((h) => h.experience.id === target)!.trace.accessibility;

      // Re-record competitor at private sensitivity (same dedup key upgrades sensitivity).
      const upgraded = bank.recordExperience({
        domain: "ops",
        scope_key: "pool",
        sensitivity: "private",
        condition: "stale pool config replacement",
        recommendation: "new pool knob",
        embedding: [0.8, 0.6, 0, 0],
        now: at(0, 15).toISOString(),
      });
      expect(upgraded.experience.id).toBe(competitor);
      expect(upgraded.experience.sensitivity).toBe("private");

      // Work ceiling vector search must hide the upgraded competitor AND refresh target's cached
      // vector-cache interference count so its accessibility recovers immediately.
      const afterHits = bank.searchExperiences({
        query: "stale pool",
        queryVector: [1, 0, 0, 0],
        sensitivityCeiling: "work",
        now: at(0, 15),
      });
      expect(afterHits.map((h) => h.experience.id)).not.toContain(competitor);
      const afterTargetAcc = afterHits.find((h) => h.experience.id === target)!.trace.accessibility;
      expect(afterTargetAcc).toBeGreaterThan(beforeTargetAcc);
      expect(afterTargetAcc).toBeCloseTo(bank.getTrace(target, at(0, 15))!.accessibility, 10);
    } finally {
      bank.close();
    }
  });
});
