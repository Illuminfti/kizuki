import { expect, test } from "bun:test";
import { ExperienceBank } from "../src/index";

const domain = "harness-sim";
const sensitivityCeiling = "private";
const query = "snapshotcheck";
const queryVector = [1, 0, 0, 0];

function setup() {
  const bank = new ExperienceBank({ dbPath: ":memory:" });
  const a = bank.recordExperience({
    domain, scope_key: "sim-one", sensitivity: "private", condition: query,
    recommendation: "isolate the first trial", verification: "synthetic note",
    embedding: queryVector, outcome: "observed", confidence: 0.9,
  }).experience.id;
  const b = bank.recordExperience({
    domain, scope_key: "sim-two", sensitivity: "private", condition: query,
    recommendation: "second trial", embedding: queryVector, outcome: "failed",
  }).experience.id;
  const c = bank.recordExperience({
    domain, scope_key: "sim-harnesses", sensitivity: "work", condition: query,
    recommendation: "repeat-tested advice", embedding: queryVector, outcome: "verified",
  }).experience.id;
  const regular = bank.recordExperience({
    domain: "ops", scope_key: "release", sensitivity: "work", condition: query,
    recommendation: "a standard memory", embedding: [0.8, 0, 0.2, 0], outcome: "verified",
  }).experience.id;
  return { bank, a, b, c, regular };
}

for (const name of ["keywords", "vector", "domain", "scope", "project", "work", "ceiling", "list", "briefing", "snapshot", "linked", "counts"]) {
  test("experiment visibility " + name, () => {
    const { bank, a, b, c, regular } = setup();
    try {
      const match = (options: Partial<Parameters<ExperienceBank["searchExperiences"]>[0]> = {}) =>
        bank.searchExperiences({ query, sensitivityCeiling, ...options }).map((h) => h.experience.id);
      switch (name) {
        case "keywords":
          expect(match()).toEqual([regular]);
          expect(match({query: ""})).toEqual([regular]);
          break;
        case "vector": expect(match({ query: "", queryVector })).toEqual([regular]); break;
        case "domain":
          expect(match({ domain })).toEqual([]);
          expect(match({ domain, scopeKey: "  " })).toEqual([]);
          break;
        case "scope": expect(match({ scopeKey: "sim-one" })).toEqual([]); break;
        case "project":
          expect(match({ domain, scopeKey: "sim-one", queryVector })).toEqual([a]);
          expect(match({ domain, scopeKey: "sim-two" })).toEqual([b]);
          break;
        case "work":
          expect(match({ domain, scopeKey: "sim-harnesses", sensitivityCeiling: "work" })).toEqual([c]);
          break;
        case "ceiling": expect(match({ domain, scopeKey: "sim-one", sensitivityCeiling: "work", queryVector })).toEqual([]); break;
        case "list": expect(bank.listExperiences({sensitivityCeiling}).map((x) => x.id)).toEqual([regular]); break;
        case "counts": expect(bank.countExperiences({sensitivityCeiling}).total).toBe(1); break;
        case "briefing":
          bank.setStanding(a, true);
          expect(bank.briefing({sensitivityCeiling}).standing.map((x) => x.id)).toEqual([]);
          expect(bank.briefing({sensitivityCeiling, domain, scopeKey:"sim-one"}).standing.map((x) => x.id)).toEqual([a]);
          break;
        case "snapshot":
          expect(bank.getUninternalizedExperiences({sensitivityCeiling}).map((x) => x.id)).toEqual([regular]);
          break;
        case "linked": {
          bank.addLink({sourceId: regular, targetId: a, relation: "supports", formedBy: "test", weight: 1});
          const hits = bank.searchExperiences({query, sensitivityCeiling, domain: "ops"});
          expect(bank.spreadActivation({hits, sensitivityCeiling}).map((h) => h.experience.id)).toEqual([regular]);
        }
      }
    } finally { bank.close(); }
  });
}
