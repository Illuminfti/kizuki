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
  livedHoursAt,
  livedHoursBetween,
  openMemtRegistryDb,
  projectTrace,
  replayTrace,
  traceFactor,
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

/** Any MemT write marks its day lived; a throwaway record in another domain is the simplest one. */
function liveDays(bank: ExperienceBank, fromDay: number, toDay: number): void {
  for (let day = fromDay; day <= toDay; day += 1) {
    engram(bank, { domain: "clock", condition: `tick ${day}` }, day);
  }
}

function count(db: Database, sql: string, ...params: string[]): number {
  return db.query<{ n: number }, string[]>(sql).get(...params)?.n ?? 0;
}

describe("lived clock", () => {
  test("counts only lived days and the hours into a lived day", () => {
    const clock = createLivedClock(["2026-01-02", "2026-01-01", "2026-01-05", "not-a-day"]);
    expect(clock.days.length).toBe(3);
    expect(livedHoursAt(clock, at(0, 6).getTime())).toBe(6);
    expect(livedHoursAt(clock, at(1, 6).getTime())).toBe(30);
    expect(livedHoursAt(clock, at(3, 6).getTime())).toBe(48);
    expect(livedHoursAt(clock, at(4, 6).getTime())).toBe(54);
    expect(livedHoursAt(clock, at(400).getTime())).toBe(72);
    expect(livedHoursBetween(clock, at(1, 6).getTime(), at(0, 6).getTime())).toBe(0);
    expect(livedHoursBetween(clock, at(0, 12).getTime(), at(300).getTime())).toBe(60);
  });

  test("a long wall-clock gap with no lived days fades nothing", () => {
    const bank = new ExperienceBank({ dbPath: ":memory:" });
    try {
      const id = engram(bank, { condition: "dormant timer" }, 0);
      liveDays(bank, 1, 5);
      const endOfLastLivedDay = bank.getTrace(id, at(5, 23))!;
      const aYearLater = bank.getTrace(id, at(370))!;
      expect(aYearLater.accessibility).toBe(
        bank.getTrace(id, at(6, 0))!.accessibility,
      );
      expect(aYearLater.accessibility).toBeLessThanOrEqual(endOfLastLivedDay.accessibility);
      expect(aYearLater.accessibility).toBeGreaterThan(DEFAULT_ENGRAM_PARAMS.fadingBelow);
      expect(aYearLater.state).toBe("active");
      expect(aYearLater.strength).toBeGreaterThan(0.45);
    } finally {
      bank.close();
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
        strength: 0.5,
        stability: 0.1,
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
      expect(used.strength).toBeCloseTo(0.55, 2);
      expect(used.accessibility).toBe(0.8);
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

  test("massed same-day uses add little stability next to spaced uses", () => {
    const bank = new ExperienceBank({ dbPath: ":memory:" });
    try {
      const massed = engram(bank, { condition: "massed practice" });
      const spaced = engram(bank, { condition: "spaced practice" });
      for (let i = 0; i < 5; i += 1) {
        bank.recordUse({ ids: [massed], sessionKey: `m${i}`, now: at(0, 13 + i * 0.1) });
      }
      for (let i = 0; i < 5; i += 1) {
        bank.recordUse({ ids: [spaced], sessionKey: `s${i}`, now: at(1 + i * 2) });
      }
      const m = bank.getTrace(massed, at(9))!;
      const s = bank.getTrace(spaced, at(9))!;
      expect(m.useCount).toBe(5);
      expect(s.useCount).toBe(5);
      expect(m.stability - DEFAULT_ENGRAM_PARAMS.initialStability).toBeLessThan(0.005);
      expect(s.stability - DEFAULT_ENGRAM_PARAMS.initialStability).toBeGreaterThan(0.05);
      expect(s.stability).toBeLessThanOrEqual(DEFAULT_ENGRAM_PARAMS.stabilityCap);
    } finally {
      bank.close();
    }
  });

  test("unused engrams fade then go dormant in lived time; grace holds young ones; standing never fades", () => {
    const bank = new ExperienceBank({ dbPath: ":memory:" });
    try {
      const plain = engram(bank, { condition: "plain note", embedding: [1, 0, 0, 0] });
      const kept = engram(bank, { condition: "standing note" });
      expect(bank.setStanding(kept, true, at(0, 13))?.standing).toBe(true);
      expect(bank.setStanding("exp_missing", true, at(0, 13))).toBeNull();

      liveDays(bank, 1, 2);
      const young = bank.getTrace(plain, at(2, 11))!;
      expect(young.accessibility).toBe(DEFAULT_ENGRAM_PARAMS.graceAccessibility);
      expect(young.state).toBe("active");

      liveDays(bank, 3, 8);
      expect(bank.getTrace(plain, at(8))!.state).toBe("fading");
      liveDays(bank, 9, 16);
      const old = bank.getTrace(plain, at(16))!;
      expect(old.state).toBe("dormant");
      expect(old.accessibility).toBeLessThan(DEFAULT_ENGRAM_PARAMS.dormantBelow);

      const standing = bank.getTrace(kept, at(16))!;
      expect(standing.state).toBe("active");
      expect(standing.accessibility).toBeGreaterThanOrEqual(DEFAULT_ENGRAM_PARAMS.fadingBelow);

      bank.setStanding(kept, false, at(16, 13));
      expect(bank.getTrace(kept, at(16, 14))!.state).toBe("dormant");

      const hits = bank.searchExperiences({
        query: "",
        queryVector: [1, 0, 0, 0],
        sensitivityCeiling: "work",
        now: at(16),
      });
      expect(hits.map((h) => h.experience.id)).toEqual([plain]);
      expect(hits[0]!.trace.state).toBe("dormant");
      expect(bank.getExperience(plain)).not.toBeNull();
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
      expect(bank.linksOf(ids[0]!, 1)[0]!.weight).toBeCloseTo(0.3, 10);
      bank.recordUse({ ids: [ids[1]!, ids[0]!], sessionKey: "s2", now: at(0, 15) });
      const links = bank.linksOf(ids[0]!, 3);
      expect(links.length).toBe(3);
      expect(links[0]!.weight).toBeCloseTo(0.4, 10);
      expect(links[0]!.relation).toBe("co_activated");
      expect(links[1]!.weight).toBeCloseTo(0.3, 10);

      const supports = bank.addLink({
        sourceId: ids[16]!,
        targetId: ids[0]!,
        relation: "supports",
        weight: 0.9,
        formedBy: "test",
        now: at(0, 15),
      });
      expect(supports?.created).toBe(true);
      expect(bank.linksOf(ids[0]!, 1)[0]).toMatchObject({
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
      expect(weight(a!, b!)).toBeCloseTo(0.3, 10);
      expect(weight(a!, c!)).toBeCloseTo(0.3, 10);
      expect(weight(b!, c!)).toBeCloseTo(0.3, 10);
      bank.recordUse({ ids: [a!, b!], sessionKey: "s2", now: at(1) });
      bank.recordUse({ ids: [a!, b!], sessionKey: "s2", now: at(1, 1) });
      expect(weight(a!, b!)).toBeCloseTo(0.4, 10);
    } finally {
      bank.close();
    }
  });

  test("the lexical query consumes FTS rank order, so per-row link counts run only for returned rows", () => {
    const db = openMemtRegistryDb(":memory:");
    const bank = new ExperienceBank({ db });
    try {
      engram(bank, { condition: "plan probe" });
      bank.searchExperiences({ query: "plan probe", sensitivityCeiling: "work", domain: "ops", scopeKey: "plan probe" });
      const cached = (bank as unknown as { ftsStmtCache: Map<string, { toString(): string }> }).ftsStmtCache;
      expect(cached.size).toBeGreaterThan(0);
      for (const stmt of cached.values()) {
        const plan = db
          .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${stmt.toString()}`)
          .all()
          .map((r) => r.detail);
        expect(plan.some((d) => d.includes("CORRELATED SCALAR SUBQUERY"))).toBe(true);
        expect(plan.some((d) => d.includes("TEMP B-TREE"))).toBe(false);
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

describe("trace in ranking", () => {
  test("the factor is bounded and neutral at creation defaults", () => {
    const p = DEFAULT_ENGRAM_PARAMS;
    expect(traceFactor(p.initialAccessibility, p.initialStrength, p)).toBe(1);
    for (let a = 0; a <= 1; a += 0.125) {
      for (let s = 0; s <= 1; s += 0.125) {
        const f = traceFactor(a, s, p);
        expect(f).toBeGreaterThanOrEqual(1 - p.traceWeight);
        expect(f).toBeLessThanOrEqual(1 + p.traceWeight);
      }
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
        engramParams: { traceWeight: 0 },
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
      const clock = createLivedClock(
        db.query<{ day: string }, []>("SELECT day FROM engram_lived_days").all().map((r) => r.day),
      );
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

      const lived = count(db, "SELECT count(*) AS n FROM engram_lived_days");
      bank.rebuildTraces();
      expect(count(db, "SELECT count(*) AS n FROM engram_lived_days")).toBe(lived);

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

const STAGE_ONE_ENGRAM_DDL = `
ALTER TABLE experiences ADD COLUMN standing INTEGER NOT NULL DEFAULT 0 CHECK (standing IN (0, 1));
CREATE TABLE IF NOT EXISTS engram_lived_days (
  day TEXT PRIMARY KEY CHECK (length(day) = 10)
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS engram_uses (
  experience_id TEXT NOT NULL REFERENCES experiences(id) ON DELETE CASCADE,
  session_key TEXT NOT NULL,
  used_at TEXT NOT NULL,
  PRIMARY KEY (experience_id, session_key)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_engram_uses_order ON engram_uses(experience_id, used_at);
CREATE TABLE IF NOT EXISTS engram_trace (
  experience_id TEXT PRIMARY KEY REFERENCES experiences(id) ON DELETE CASCADE,
  strength REAL NOT NULL CHECK (strength >= 0.0 AND strength <= 1.0),
  stability REAL NOT NULL CHECK (stability >= 0.0 AND stability <= 1.0),
  accessibility REAL NOT NULL CHECK (accessibility >= 0.0 AND accessibility <= 1.0),
  as_of_lived_hours REAL NOT NULL CHECK (as_of_lived_hours >= 0.0),
  use_count INTEGER NOT NULL CHECK (use_count >= 1),
  last_used_at TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS engram_links (
  source_id TEXT NOT NULL REFERENCES experiences(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES experiences(id) ON DELETE CASCADE,
  relation TEXT NOT NULL CHECK (
    relation IN ('co_activated', 'distilled_into', 'supports', 'contradicts')
  ),
  weight REAL NOT NULL CHECK (weight > 0.0 AND weight <= 1.0),
  formed_at TEXT NOT NULL,
  formed_by TEXT NOT NULL,
  PRIMARY KEY (source_id, target_id, relation),
  CHECK (source_id != target_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_engram_links_target ON engram_links(target_id);
`;

/** A registry as stage 1 (commit d8af86ae4) left it: engram tables and `standing`, no questions, lessons or cursor. */
function createStageOneRegistry(path: string): void {
  createOriginMainRegistry(path);
  const db = new Database(path);
  db.exec(STAGE_ONE_ENGRAM_DDL);
  const created = at(0).toISOString();
  db.query(
    `INSERT INTO experiences (id, domain, scope_key, sensitivity, condition, recommendation,
       verification, outcome, citations_json, confidence, use_count, internalized_in_snapshot,
       embedding, dedup_key, created_at, updated_at, standing)
     VALUES ('exp_partner', 'ops', 'legacy', 'work', 'Partner engram for the pool', 'Watch the pool',
       '', 'observed', '[]', 0.6, 1, NULL, NULL, 'k2', ?, ?, 1)`,
  ).run(created, created);
  db.exec("INSERT INTO engram_lived_days (day) VALUES ('2026-01-01'), ('2026-01-02')");
  db.query("INSERT INTO engram_uses VALUES ('exp_legacy', 's1', ?), ('exp_partner', 's1', ?)").run(
    at(1).toISOString(),
    at(1).toISOString(),
  );
  db.query(
    "INSERT INTO engram_trace VALUES ('exp_legacy', 0.55, 0.11, 0.8, 36, 1, ?), ('exp_partner', 0.55, 0.11, 0.8, 36, 1, ?)",
  ).run(at(1).toISOString(), at(1).toISOString());
  db.query(
    "INSERT INTO engram_links VALUES ('exp_legacy', 'exp_partner', 'co_activated', 0.3, ?, 'used')",
  ).run(at(1).toISOString());
  db.close();
}

describe("schema", () => {
  test("a stage 1 registry upgrades in place, keeps its trace, uses and links, and gains questions and lessons", () => {
    const path = join(tempRoot, "stage-one-upgrade.sqlite");
    createStageOneRegistry(path);
    const before = new Database(path, { readonly: true });
    try {
      expect(hasEngramSchema(before)).toBe(false);
      const bank = new ExperienceBank({ db: before });
      expect(bank.briefing({ sensitivityCeiling: "work" }).text).toBe("");
      expect(bank.openQuestions({ sensitivityCeiling: "work" })).toEqual([]);
    } finally {
      before.close();
    }

    for (let open = 0; open < 2; open += 1) {
      const db = openMemtRegistryDb(path);
      try {
        expect(hasEngramSchema(db)).toBe(true);
        expect(count(db, "SELECT count(*) AS n FROM engram_trace")).toBe(2);
        expect(count(db, "SELECT count(*) AS n FROM engram_uses")).toBe(2);
        expect(count(db, "SELECT count(*) AS n FROM engram_links")).toBe(1);
        expect(count(db, "SELECT count(*) AS n FROM experiences WHERE is_lesson = 0 AND examined_at IS NULL")).toBe(2);
        expect(count(db, "SELECT count(*) AS n FROM sqlite_master WHERE name = 'idx_experiences_examined'")).toBe(1);
      } finally {
        db.close();
      }
    }

    const bank = new ExperienceBank({ dbPath: path });
    try {
      expect(bank.getTrace("exp_legacy", at(1))).toMatchObject({ useCount: 1, linkCount: 1, isLesson: false });
      expect(bank.briefing({ sensitivityCeiling: "work", now: at(1) }).standing.map((e) => e.id)).toEqual(["exp_partner"]);
      expect(bank.consolidate({ now: at(1) }).examined).toBe(2);
    } finally {
      bank.close();
    }
  });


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
      expect(count(db, "SELECT count(*) AS n FROM engram_lived_days")).toBe(1);
      expect(count(db, "SELECT count(*) AS n FROM engram_trace")).toBe(0);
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
});
