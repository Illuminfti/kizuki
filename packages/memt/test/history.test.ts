import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRegistryHistory } from "../src/registry-reader";
import { ExperienceBank, openMemtRegistryDb } from "../src/index";

const scopeKey = "sim-blue";
const sensitivityCeiling = "private";
const key = "simkey" + "e".repeat(24);
const other = "simkey" + "d".repeat(24);

function fixture(path = ":memory:") {
  const db = openMemtRegistryDb(path);
  const bank = new ExperienceBank({ db });
  // No FTS row. History is an exact, active project projection, not a relevance search.
  const insert = db.query(`INSERT INTO experiences (
    id, domain, scope_key, sensitivity, condition, recommendation, verification, outcome,
    citations_json, confidence, dedup_key, created_at, updated_at
  ) VALUES (?, 'harness-sim', ?, ?, ?, 'test', ?, ?, '[]', 1, ?, ?, ?)`);
  function add(i: number, tag = key, state: "win" | "partial" | "pending" | "loss" | "retired" = "win", scope = scopeKey) {
    const id = "exp_" + i;
    const time = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    const verification = JSON.stringify({
      kind: "attempt", verdict: state === "pending" ? null : { passed: state === "win" ? 2 : 1, total: 2 },
    });
    insert.run(id, scope, "private", `simhistory ${tag} simid${String(i).padStart(24, "0")}`, verification,
      state === "retired" ? "superseded" : state === "loss" ? "failed" : "observed", id, time, time);
  }
  return { db, bank, add };
}

test("a newer partial win cannot erase a rejection behind a thousand wins", () => {
  const { db, bank, add } = fixture();
  try {
    db.transaction(() => {
      add(1,key,"loss");
      add(2,key,"partial");
      for (let n=3; n<=1002; ++n) add(n);
      add(1003,key,"pending");
    })();
    for (const limit of [3,4,100]) {
      const w = bank.experimentHistory({scopeKey,sensitivityCeiling,condition:key,limit});
      expect(w.truncated).toBe(true);
      expect(w.experiences).toHaveLength(limit);
      const ids = w.experiences.map(e => e.id);
      for (const id of ["exp_1","exp_2","exp_1002"]) expect(ids).toContain(id);
      expect(ids.includes("exp_1003")).toBe(limit>3);
    }
  } finally { db.close(); }
});

test("a thousand retries cannot hide a prior miss or a different diagnosis", () => {
  const { db, bank, add } = fixture();
  try {
    db.transaction(() => {
      add(1, other);
      add(2, key, "loss");
      for (let i = 3; i <= 1002; ++i) add(i);
      add(1003, key, "pending");
      add(1004, key, "retired");
      add(1005, key, "loss", "sim-foreign");
    })();
    const read = (condition?: string) => bank.experimentHistory({
      scopeKey, sensitivityCeiling, ...(condition === undefined ? {} : { condition }),
    });
    const first = read();
    expect(first.truncated).toBe(true);
    expect(first.experiences).toHaveLength(100);
    const ids = first.experiences.map((e) => e.id);
    expect(new Set(ids).size).toBe(100);
    for (const id of ["exp_1", "exp_2", "exp_1002", "exp_1003"]) expect(ids).toContain(id);
    expect(ids).not.toContain("exp_1004");
    expect(ids).not.toContain("exp_1005");
    expect(read()).toEqual(first);
    const focused = read(key).experiences.map((e) => e.id);
    expect(focused).toContain("exp_2");
    expect(focused).not.toContain("exp_1");
    db.run("UPDATE experiences SET outcome = 'superseded' WHERE id = 'exp_2'");
    expect(read(key).experiences.map((e) => e.id)).not.toContain("exp_2");
    expect(read(other).experiences.map((e) => e.id)).toEqual(["exp_1"]);
    expect(read(other).truncated).toBe(false);
  } finally { db.close(); }
});

test("partial improvements with missed checks also count as counterexamples", () => {
  const { db, bank, add } = fixture();
  try {
    add(1, key, "partial");
    for (let i = 2; i <= 100; ++i) add(i);
    const history = () => bank.experimentHistory({ scopeKey, sensitivityCeiling });
    expect(history().truncated).toBe(false);
    add(101);
    expect(history().truncated).toBe(true);
    expect(history().experiences.some((e) => e.id === "exp_1")).toBe(true);
  } finally { db.close(); }
});

test("narrow by project and ceiling before computing any counts or limits", () => {
  const { db, bank, add } = fixture();
  try {
    add(1);
    add(2, other, "pending", "sim-blue-alias");
    const invisible = { experiences: [], truncated: false };
    expect(bank.experimentHistory({ scopeKey, sensitivityCeiling: "personal" })).toEqual(invisible);
    expect(bank.experimentHistory({ scopeKey: "sim-missing", sensitivityCeiling })).toEqual(invisible);
    for (const bad of ["", " ", "blue", "sim-", "sim-blue ", "sim-*", "sim-blue..prod", "sim-blue/one"]) {
      expect(() => bank.experimentHistory({ scopeKey: bad, sensitivityCeiling })).toThrow();
    }
    for (const condition of ["", "%", "simhistory", "simkey", key + "0", "UNION", "SIMKEY" + "F".repeat(24)]) {
      expect(() => bank.experimentHistory({ scopeKey, sensitivityCeiling, condition })).toThrow();
    }
  } finally { db.close(); }
});

test("unrelated notes and a hundred untested diagnoses cannot bury scored work", () => {
  const { db, bank, add } = fixture();
  try {
    add(1, other, "loss");
    add(2);
    for (let i=3; i<=110; ++i) add(i, "simkey" + String(i).padStart(24, "0"), "pending");
    bank.recordExperience({
      condition: "ordinary note", recommendation: "unrelated", domain: "harness-sim",
      scope_key: scopeKey, sensitivity: "private", outcome: "observed",
    });
    const window = bank.experimentHistory({ scopeKey, sensitivityCeiling });
    expect(window.truncated).toBe(true);
    const ids = window.experiences.map((e) => e.id);
    expect(ids).toContain("exp_1");
    expect(ids).toContain("exp_2");
    expect(window.experiences.every((e) => e.condition.startsWith("simhistory "))).toBe(true);
  } finally { db.close(); }
});

test("a withdrawal between the initial limit check and ranking belongs to the next snapshot", () => {
  const root = mkdtempSync(join(tmpdir(), "history-"));
  const path = join(root, "bank.sqlite");
  const { db, add } = fixture(path);
  try {
    add(1, key, "loss");
    add(2);
    add(3);
    const writer = openMemtRegistryDb(path);
    try {
      let withdrew = false;
      const observed = new Proxy(db, { get(target, prop) {
        if (prop === "query") return (sql: string) => {
          if (!withdrew && sql.includes("WITH eligible AS")) {
            writer.run("UPDATE experiences SET outcome = 'superseded' WHERE id = 'exp_1'");
            withdrew = true;
          }
          return target.query(sql);
        };
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      } });
      const bank = new ExperienceBank({ db: observed });
      const read = () => bank.experimentHistory({ scopeKey, sensitivityCeiling, limit: 2 });
      const first = read();
      expect(withdrew).toBe(true);
      expect(first.truncated).toBe(true);
      expect(first.experiences.map(e => e.id)).toEqual(["exp_3", "exp_1"]);
      const next = read();
      expect(next.truncated).toBe(false);
      expect(next.experiences.map(e => e.id)).toEqual(["exp_3", "exp_2"]);
      expect(db.inTransaction).toBe(false);
    } finally { writer.close(); }
  } finally {
    db.close();
    rmSync(root, { force: true, recursive: true });
  }
});

test("opening an exact history reader prepares neither vectors, graphs nor writer statements", () => {
  const {db,add}=fixture();
  try {
    add(1);
    let unrelated = 0;
    const observed = new Proxy(db,{get(target,prop) {
      if (prop==="query") return (sql:string) => {
        if (/\b(?:engram_links|engram_trace|experience_sources|experiences_fts)\b/i.test(sql) ||
            /,\s*(?:e\.)?embedding(?:\s*,|\s+FROM)/i.test(sql)) ++unrelated;
        return target.query(sql);
      };
      const value=Reflect.get(target,prop,target);
      return typeof value==="function" ? value.bind(target) : value;
    }});
    const reader=new ExperienceBank({db:observed});
    const result=reader.experimentHistory({scopeKey,condition:key,sensitivityCeiling});
    expect(result.experiences.map(r=>r.id)).toEqual(["exp_1"]);
    expect(unrelated).toBe(0);
  } finally {db.close();}
});

test("focused overflow matches broad ranking for every single-problem state mix and time tie", () => {
  for (let mask=1;mask<16;mask++) {
    const {db,bank,add}=fixture();
    try {
      const kinds=(["win","partial","pending","loss"] as const).filter((_,i)=>mask & (1<<i));
      db.transaction(()=>{
        for (let i=1;i<=29;i++) add(i,key,kinds[(i*i+i*5+Math.floor(i/4))%kinds.length]!);
        db.run("UPDATE experiences SET created_at='2026-01-01T00:00:20.000Z' WHERE id LIKE 'exp_2%'");
      })();
      for (const limit of [1,2,3,4,8,28,29,30]) {
        const input={scopeKey,sensitivityCeiling,limit} as const;
        expect(bank.experimentHistory({...input,condition:key})).toEqual(bank.experimentHistory(input));
      }
    } finally { db.close(); }
  }
});


test("sparse history executes the eligible predicate only once, including empty and exactly full pages", () => {
  const {db,add}=fixture();
  try {
    let scans = 0;
    const observed = new Proxy(db,{get(target,prop) {
      if (prop==="query" || prop==="prepare") return (sql:string) => {
        if (sql.includes("e.condition GLOB")) scans++;
        return target[prop](sql);
      };
      const value=Reflect.get(target,prop,target);
      return typeof value==="function" ? value.bind(target) : value;
    }});
    const reader=new ExperienceBank({db:observed});
    add(1,other,"loss");
    for (const n of [0,1,2,3]) {
      if (n>0) add(n+1,key,"win");
      scans=0;
      const window=reader.experimentHistory({scopeKey,condition:key,sensitivityCeiling,limit:3});
      expect(window.truncated).toBe(false);
      expect(window.experiences.map(r=>r.id)).toEqual(Array.from({length:n},(_,i)=>"exp_"+(n+1-i)));
      expect(scans).toBe(1);
      for (const emptyAllowed of [true,false]) {
        scans=0;
        const authorized = reader.experimentHistory({scopeKey,condition:key,sensitivityCeiling,limit:3,
          allowEvidence: () => emptyAllowed});
        expect(authorized.experiences).toEqual(emptyAllowed ? window.experiences : []);
        expect(authorized.truncated).toBe(false);
        expect(scans).toBe(1);
      }
    }
    add(5,key,"loss");
    const large=reader.experimentHistory({scopeKey,condition:key,sensitivityCeiling,limit:3});
    expect(large.truncated).toBe(true);
    expect(large.experiences.map(e=>e.id)).toContain("exp_5");
  } finally {db.close();}
});

test("history checks the live evidence only for records matching the requested tag", () => {
  const { db, bank, add } = fixture();
  try {
    db.transaction(() => {
      for (let i=1;i<=1_005;i++) add(i, i===1 || i===2 ? key : other);
      db.exec("UPDATE experiences SET citations_json = json_array(id)");
    })();
    const seen: string[] = [];
    const read = (condition:string) => bank.experimentHistory({scopeKey, sensitivityCeiling, condition, limit:1,
      allowEvidence: ({citations}) => {
        seen.push(...citations);
        return !citations.includes("exp_2");
      }});
    expect(read("simkey"+"b".repeat(24)).experiences).toEqual([]);
    expect(seen.length).toBe(0);
    expect(read(key).experiences.map(x=>x.id)).toEqual(["exp_1"]);
    expect(seen.sort()).toEqual(["exp_1","exp_2"]);
    seen.length = 0;
    expect(read("simid"+"0".repeat(23)+"2").experiences).toEqual([]);
    expect(seen).toEqual(["exp_2"]);
  } finally {db.close();}
});

test("history completes evidence checks after overflow and refuses changed membership during admission", () => {
  const {db,bank,add}=fixture();
  try {
    add(1,key,"loss");
    for(let i=2;i<=50;i++) add(i,key,i===28 ? "partial" : "win");
    db.exec("UPDATE experiences SET citations_json=json_array(id)");
    const seen=new Set<string>();
    const result=bank.experimentHistory({scopeKey,condition:key,sensitivityCeiling,limit:3,
      allowEvidence: ({citations}) => {
        for(const id of citations) seen.add(id);
        return !citations.includes("exp_50");
      }});
    expect(seen.size).toBe(50);
    expect(result.truncated).toBe(true);
    expect(result.experiences.map(e=>e.id)).toEqual(["exp_49","exp_28","exp_1"]);
    let moved = false;
    expect(()=>bank.experimentHistory({scopeKey,condition:key,sensitivityCeiling,limit:100,
      allowEvidence: ({citations}) => {
        if (citations.length && !moved) {
          moved = true;
          db.exec("UPDATE experiences SET scope_key='sim-foreign' WHERE id='exp_1'");
        }
        return true;
      }})).toThrow(/changed/);
    expect(bank.experimentHistory({scopeKey,sensitivityCeiling}).experiences.length).toBe(50);
  } finally {db.close();}
});

test("a cold registry projection refuses a retirement committed during evidence checks", () => {
  const root = mkdtempSync(join(tmpdir(), "history-"));
  const path = join(root, "bank.sqlite");
  const { db: writer, add } = fixture(path);
  try {
    add(1);
    add(2);
    let retired = false;
    const read = () => readRegistryHistory(path, {
      scopeKey, sensitivityCeiling, limit: 3, allowEvidence: () => {
        if (!retired) {
          writer.run("UPDATE experiences SET outcome = 'superseded' WHERE id = 'exp_1'");
          retired = true;
        }
        return true;
      },
    }, true);
    expect(read).toThrow("registry changed");
    expect(retired).toBe(true);
    const fresh = read();
    expect(fresh.history.experiences.map(e => e.id)).toEqual(["exp_2"]);
    expect(fresh.shared?.experiences).toEqual([]);
  } finally { writer.close(); rmSync(root, { force: true, recursive: true }); }
});
