import { expect, test } from "bun:test";
import { ExperienceBank, MemtEngine, openMemtRegistryDb } from "../src/index";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sha256Hex } from "../src/db";

const domain = "harness-sim";
const scopeKey = "sim-harnesses";
const sensitivityCeiling = "work";
const tag = (s: string) => sha256Hex(s).slice(0, 24);
const problem = "fixtures";
const pre = "simhistory simkey" + tag(problem) + " simid";
const keys = { domain, scopeKey, sensitivityCeiling } as const;

function fixture(options: { norm?: "mixed" | "equal" | "different" | "invalid" | "legacy-copy"; planChange?: (p: Record<string,unknown>) => void; split?: boolean; same?: boolean; change?: boolean; partial?: boolean; legacy?: boolean; extra?: boolean; privateText?: boolean; hiddenRef?: boolean; context?: string } = {}, path = ":memory:") {
  const db = openMemtRegistryDb(path);
  const bank = new ExperienceBank({ db });
  function add(i: number) {
    const project = i === 2 && options.split ? "other" : "private-project";
    const baseline = { 2: true, 10: true, correct: false, safe: true, verdict: true };
    const plan = { problem, round: i, candidate: "index", diagnosis: "private diagnosis", edit: "use an index",
      why: "fewer calls", files: ["test.rs"], model: "fixture", harness: "fixture",
      benchmark: options.change && i === 2 ? "another" : "same", baseline, predicted: ["correct"] };
    options.planChange?.(plan);
    const initial = { kind: "attempt", plan, verdict: null };
    const results = { 2: true, 10: true, correct: true, safe: !(options.partial && i === 2), verdict: true };
    const receipt = sha256Hex(JSON.stringify(results));
    const verdict = { results, receipt, proof: sha256Hex("fixture-" + (options.same ? 1 : i)), fixed: ["correct"],
      missed: [], regressions: [], passed: 5, total: 5, retained: true };
    const key = tag(`${project}:${problem}:${i}:index`);
    // The Rust writer orders keys lexically, including numeric names.
    const wire = (v: unknown) => JSON.stringify(v).replaceAll('"2":true,"10":true', '"10":true,"2":true');
    const verification = wire({ ...initial, verdict });
    const sha = sha256Hex(verification);
    const start = sha256Hex(wire(initial));
    const norm = !options.norm || ((options.norm === "mixed" || options.norm === "legacy-copy") && i === 1) ? null :
      options.norm === "legacy-copy" ? sha256Hex("fixture-1") :
      options.norm === "invalid" ? "x" : sha256Hex("normalized-" + (options.norm === "equal" ? 1 : i));
    const rec = bank.recordExperience({
      domain, scope_key: "sim-" + project, sensitivity: "private", outcome: "observed",
      condition: pre + key, recommendation: "Experiment evidence",
      verification,
      citations: ["sha256:" + start, "sha256:" + receipt,
        ...(norm !== null ? ["sim-evidence:" + norm] : []),
        ...(options.legacy ? [] : ["sim-plan:" + start, "sim-verdict:" + sha])],
    }).experience;
    return { key, id: rec.id, sha, norm };
  }
  const sources = [add(1), add(2), add(3)];
  function prepared(a: number, b: number) {
    const ids = [sources[a]!.key, sources[b]!.key].sort();
    const lesson = { problem, context: options.privateText ? "Private Project only" : options.context ?? "repeated action",
      guidance: options.hiddenRef ? "verify " + ids[0] : "verify", check: "read the receipt" };
    const body = JSON.stringify({ kind: "shared", lesson, sources: ids, ...(options.extra ? {other:"private diagnosis"} : {}) });
    const pair = ids.map(key => {
      const match = sources.find(row => row.key === key)!;
      return options.norm ? [match.id, match.sha, match.norm] : [match.id, match.sha];
    });
    const seal = "sim-support:" + sha256Hex(JSON.stringify([options.norm ? "sim-support-v2" : "sim-support-v1", sha256Hex(body), pair]));
    const vector = a === 1 ? [0.7,0.7] : b === 2 ? [0.7,-0.7] : [1,0];
    return {
      domain, scope_key: scopeKey, sensitivity: "work" as const, outcome: "verified" as const,
      condition: pre + tag("shared:" + ids.join(":")), recommendation: "Experiment evidence",
      verification: body, citations: ["sha256:" + sha256Hex(body), ...(options.legacy ? [] : [seal])], embedding: vector,
    };
  }
  function publish(a: number, b: number) {
    return bank.recordExperience(prepared(a,b)).experience.id;
  }
  // Imported and malformed historical rows must still be checked on read,
  // even when a current writer would have rejected the initial publication.
  function importHistorical() {
    const row = prepared(0,1), id = "exp_historical", now = new Date().toISOString();
    db.query(`INSERT INTO experiences (id,domain,scope_key,sensitivity,condition,recommendation,verification,
      outcome,citations_json,confidence,dedup_key,created_at,updated_at,embedding)
      VALUES (?,?,?,'work',?,?,?,'verified',?,0.8,?,?,?,?)`)
      .run(id,domain,scopeKey,row.condition,row.recommendation,row.verification,JSON.stringify(row.citations),
        sha256Hex(id),now,now,new Uint8Array(new Float32Array(row.embedding).buffer));
    db.query("INSERT INTO experiences_fts(id,domain,scope_key,condition,recommendation,verification) VALUES(?,?,?,?,?,?)")
      .run(id,domain,scopeKey,row.condition,row.recommendation,row.verification);
    return id;
  }
  const first = Object.keys(options).length ? importHistorical() : publish(0, 1);
  function all() {
    const h = bank.experimentHistory({ scopeKey, sensitivityCeiling }).experiences;
    const search = (query: string, vector = false) => bank.searchExperiences({
      ...keys, query, ...(vector ? { queryVector: [1, 0] } : {}),
    }).map(r => r.experience);
    const result = [h, search(""), search("simhistory"), search("", true), search("simhistory", true)];
    for (const row of result.flat()) {
      expect(row.scope_key).toBe(scopeKey);
      expect(JSON.stringify(row)).not.toContain("private-project");
      expect(JSON.stringify(row)).not.toContain("private diagnosis");
    }
    return result.map(group => group.map(r => r.id));
  }
  function another(i: number) {
    sources.push(add(i));
    return publish(0, sources.length - 1);
  }
  return { db, bank, sources, first, prepared, publish, another, all };
}

test("a shared lesson requires two live, distinct, independently passing records", () => {
  for (const opts of [{ split: true }, { same: true }, { change: true }, { partial: true }]) {
    const f = fixture(opts);
    try { expect(f.all().flat()).toEqual([]); } finally { f.db.close(); }
  }
});

test("reject a reformatted duplicate against an earlier raw-only receipt and refuse downgraded seals", () => {
  const prior = fixture({norm:"legacy-copy"});
  try { expect(prior.all().flat()).toEqual([]); } finally {prior.db.close();}
  const current = fixture();
  try {
    current.db.query("UPDATE experiences SET citations_json=json_remove(citations_json,'$[1]') WHERE id=?").run(current.first);
    expect(current.all().flat()).toEqual([]);
  } finally {current.db.close();}
});

test("recomputed citations cannot qualify an invalid, incomplete or unexpected private plan", () => {
  const edits: ((p: Record<string,unknown>) => void)[] = [
    p => {delete p.predicted;}, p => {delete p.model;}, p => {delete p.why;}, p => {delete p.harness;},
    p => {p.files=["test.rs","test.rs"];}, p => {p.predicted=["safe"];}, p => {p.model="user/machine";},
    p => {p.predicted=[];}, p => {p.why="";}, p => {p.prior="not-a-key";}, p => {p.extra="other";},
    p => {p.diagnosis="a secret value";}, p => {p.round=2**32 + Number(p.round);},
  ];
  for (const planChange of edits) {
    const f = fixture({planChange});
    try { expect(f.all().flat()).toEqual([]); } finally { f.db.close(); }
  }
});

test("normalized evidence must be different and remain bound to the exact support rows", () => {
  for (const norm of ["different", "mixed", "equal", "invalid"] as const) {
    const f = fixture({norm});
    try {
      if (norm === "equal" || norm === "invalid") {
        expect(f.all().flat()).toEqual([]);
        continue;
      }
      expect(f.all().flat()).toEqual(Array(5).fill(f.first));
      const id = f.sources[1]!.id;
      f.db.query("UPDATE experiences SET citations_json = json_replace(citations_json,'$[2]',?) WHERE id = ?")
        .run("sim-evidence:" + sha256Hex("changed"), id);
      expect(f.all().flat()).toEqual([]);
    } finally { f.db.close(); }
  }
});

test("shared dependency filtering checks both exact support keys without revealing the project", () => {
  const f = fixture();
  try {
    const two = f.publish(1, 2);
    const extra = f.publish(0, 2);
    expect(new Set([f.first, two, extra]).size).toBe(3);
    const find = (i: number) => f.bank.experimentHistory({
      scopeKey, sensitivityCeiling, condition: f.sources[i]!.key,
    }).experiences.map(r => r.id).sort();
    expect(find(0)).toEqual([f.first, extra].sort());
    expect(find(1)).toEqual([f.first, two].sort());
    expect(find(2)).toEqual([extra, two].sort());
    expect(() => f.bank.experimentHistory({
      scopeKey: "sim-private-project", sensitivityCeiling, condition: f.sources[0]!.key,
    })).toThrow();
    f.db.query("UPDATE experiences SET outcome = 'superseded' WHERE id = ?").run(f.sources[0]!.id);
    for (const result of f.all()) expect(result).toEqual([two]);
  } finally { f.db.close(); }
});

for (const [label, change] of [
  ["missing", "DELETE FROM experiences WHERE id = ?"],
  ["changed proof", "UPDATE experiences SET verification = json_set(verification,'$.verdict.proof',lower(hex(randomblob(32)))) WHERE id = ?"],
  ["superseded", "UPDATE experiences SET outcome = 'superseded' WHERE id = ?"],
  ["uncited", "UPDATE experiences SET citations_json = '[]' WHERE id = ?"],
  ["empty", "UPDATE experiences SET verification = '{}' WHERE id = ?"],
  ["malformed", "UPDATE experiences SET verification = '{' WHERE id = ?"],
  ["modified", "UPDATE experiences SET verification = replace(verification, 'fewer calls', 'more calls') WHERE id = ?"],
  ["bad outcome", "UPDATE experiences SET outcome = 'failed' WHERE id = ?"],
] as const) {
  test("hide summaries with " + label + " support before ranking, including with a hot vector cache", () => {
    const f = fixture();
    try {
      const expected = f.all();
      for (const result of expected) expect(result).toEqual([f.first]);
      f.db.exec("BEGIN IMMEDIATE");
      f.db.query(change).run(f.sources[0]!.id);
      expect(f.all().flat()).toEqual([]);
      f.db.exec("ROLLBACK");
      expect(f.all()).toEqual(expected);
      f.db.query(change).run(f.sources[1]!.id);
      expect(f.all().flat()).toEqual([]);
    } finally { f.db.close(); }
  });
}


test("reject self-cited public summaries carrying private or unexpected information", () => {
  for (const opts of [{ privateText:true }, { extra:true }, { hiddenRef:true },
    {context:"DB_PASSWORD example"}, {context:"ORG_API_KEY example"}, {context:"PrivateProject only"}]) {
    const f = fixture(opts);
    try { expect(f.all().flat()).toEqual([]); } finally { f.db.close(); }
  }
  for (const change of ["recommendation = 'private diagnosis'",
      "citations_json = json_insert(citations_json,'$[#]', 'private diagnosis')"]) {
    const f = fixture();
    try {
      f.db.query(`UPDATE experiences SET ${change} WHERE id = ?`).run(f.first);
      expect(f.all().flat()).toEqual([]);
    } finally { f.db.close(); }
  }
});

test("old receipts remain readable, while new commitments refuse a replaced source", () => {
  for (const legacy of [false,true]) {
    const f = fixture({legacy});
    try {
      for (const result of f.all()) expect(result).toEqual([f.first]);
      if (legacy) continue;
      const id = f.sources[0]!.id;
      f.db.query("UPDATE experiences SET verification = json_set(verification,'$.verdict.proof',?) WHERE id = ?")
        .run(sha256Hex("replacement-proof"),id);
      const row = f.db.query<{verification:string},[string]>("SELECT verification FROM experiences WHERE id = ?").get(id)!;
      f.db.query("UPDATE experiences SET citations_json = json_set(citations_json,'$[3]',?) WHERE id = ?")
        .run("sim-verdict:" + sha256Hex(row.verification),id);
      expect(f.all().flat()).toEqual([]);
    } finally { f.db.close(); }
  }
});

test("a stale direct seed cannot survive support retraction or a different spread scope", () => {
  const f = fixture();
  try {
    const hits = f.bank.searchExperiences({ ...keys, query: "simhistory" });
    expect(hits).toHaveLength(1);
    expect(f.bank.spreadActivation({ ...keys, hits })).toHaveLength(1);
    expect(f.bank.spreadActivation({ sensitivityCeiling, hits })).toEqual([]);
    f.db.query("UPDATE experiences SET outcome = 'superseded' WHERE id = ?").run(f.sources[0]!.id);
    expect(f.bank.spreadActivation({ ...keys, hits })).toEqual([]);
  } finally { f.db.close(); }
});


test("similarity cannot merge frozen identities, and duplicate or retired keys cannot rewrite history", () => {
  const db = openMemtRegistryDb(":memory:");
  const bank = new ExperienceBank({ db });
  try {
    const input = {
      domain, scope_key:"sim-work", sensitivity:"private" as const, condition:pre+"1".repeat(24),
      recommendation:"Experiment evidence", embedding:[1, 0], outcome:"observed" as const,
      verification:JSON.stringify({kind:"attempt",plan:{},verdict:null}),
    };
    const first = bank.recordExperience(input).experience.id;
    const second = bank.recordExperience({...input, condition:pre+"2".repeat(24)});
    expect(second.deduplicated).toBe(false);
    expect(second.experience.id).not.toBe(first);
    const value = bank.getExperience(first);
    expect(() => bank.recordExperience({...input, verification:"A later claim of a different trial"})).toThrow();
    expect(bank.getExperience(first)).toEqual(value);
    const reopened = new ExperienceBank({db});
    const note = { ...input, condition:"ordinary note", recommendation:"a policy unrelated to the test" };
    expect(reopened.recordExperience(note).deduplicated).toBe(false);
    expect(reopened.recordExperience(note).deduplicated).toBe(true);
    expect(bank.getExperience(first)).toEqual(value);
    for (const replacement of [
      '{"kind":"attempt","plan":{"round":2},"verdict":{"retained":true}}',
      '{"kind":"attempt","plan":{},"verdict":null}',
      '{"kind":"attempt","plan":{},"verdict":{"retained":false}}',
    ]) expect(() => bank.recordOutcome(first, "observed", { verification:replacement })).toThrow();
    expect(bank.getExperience(first)).toEqual(value);
    const result = bank.recordOutcome(first,"observed",{verification:'{"kind":"attempt","plan":{},"verdict":{"retained":true}}'});
    expect(result).not.toBeNull();
    expect(() => bank.recordOutcome(first,"failed",{verification:"replace stored outcome"})).toThrow();
    expect(bank.getExperience(first)).toEqual(result);
    const retired = bank.recordOutcome(first,"superseded");
    expect(() => bank.recordExperience(input)).toThrow();
    expect(() => bank.recordOutcome(first,"observed")).toThrow();
    expect(bank.getExperience(first)).toEqual(retired);
    const normal = {...input, domain:"ops", recommendation:"other", condition:"a normal operational note"};
    expect(bank.recordExperience(normal).deduplicated).toBe(false);
    expect(bank.recordExperience(normal).deduplicated).toBe(true);
  } finally { db.close(); }
});

test("inserting an exact experiment never asks for a candidate corpus", () => {
  const db = openMemtRegistryDb(":memory:");
  let scans = 0;
  const observed = new Proxy(db, {get(target, prop) {
    if (prop === "query") return (sql: string) => {
      const stmt = target.query(sql);
      if (!sql.includes("recommendation, embedding") || !sql.includes("ORDER BY updated_at DESC LIMIT")) return stmt;
      return new Proxy(stmt, {get(inner,key) {
        if (key === "all") return (...params: string[]) => { ++scans; return inner.all(...params); };
        return Reflect.get(inner,key,inner);
      }});
    };
    const value = Reflect.get(target, prop, target);
    return typeof value === "function" ? value.bind(target) : value;
  }});
  const bank = new ExperienceBank({db:observed});
  try {
    const input = { domain, scope_key:"sim-active", sensitivity:"private" as const,
      condition:pre+"0".repeat(24), recommendation:"Experiment evidence" };
    bank.recordExperience(input);
    expect(scans).toBe(0);
    bank.recordExperience({...input, condition:"ordinary note", scope_key:"sim-regular"});
    expect(scans).toBeGreaterThan(0);
  } finally { db.close(); }
});

test("a sealed plan requires a matching immutable completion before the native update commits", () => {
  const db = openMemtRegistryDb(":memory:");
  try {
    const bank = new ExperienceBank({db});
    const start = {kind:"attempt",plan:{round:1},verdict:null};
    const verification = JSON.stringify(start);
    const sha = sha256Hex(verification);
    const original = bank.recordExperience({
      domain, scope_key:"sim-work", sensitivity:"private", condition:pre+"e".repeat(24),
      recommendation:"Experiment evidence", verification, citations:["sha256:"+sha, "sim-plan:"+sha],
    }).experience;
    const receipt = sha256Hex("fixture");
    const final = JSON.stringify({...start,verdict:{retained:true,receipt}});
    const scored = ["sha256:"+receipt,"sim-verdict:"+sha256Hex(final)];
    for (const citations of [[], [scored[0]!], ["sim-verdict:"+sha], [...scored,"sim-verdict:"+sha],
      [...scored,"sim-evidence:"+sha], [...scored,"sim-evidence:x"]]) {
      expect(() => bank.recordOutcome(original.id, "observed", {verification:final,addCitations:citations})).toThrow();
      expect(bank.getExperience(original.id)).toEqual(original);
    }
    const after = bank.recordOutcome(original.id, "observed", {verification:final,addCitations:scored});
    expect(after?.verification).toBe(final);
    expect(bank.recordOutcome(original.id,"superseded")?.outcome).toBe("superseded");
  } finally {db.close();}
});

test("retiring a private receipt retires all its active summaries atomically beyond the history bound", () => {
  const f = fixture();
  try {
    const source = f.sources[0]!;
    const independent = f.publish(1,2);
    const dependent = [f.first, ...Array.from({length: 100}, (_,i) => f.another(i + 4))];
    const other = f.bank.recordExperience({
      domain:"normal", scope_key: scopeKey, sensitivity: "work", outcome: "verified",
      condition: "ordinary note", recommendation: "different",
    }).experience.id;
    const history = () => f.bank.experimentHistory({scopeKey, sensitivityCeiling, condition: source.key});
    expect(history().truncated).toBeTrue();
    expect(history().experiences).toHaveLength(100);
    const status = (id: string) => f.bank.getExperience(id)?.outcome;
    const withdraw = () => f.bank.recordOutcome(source.id, "superseded");
    f.db.exec(`CREATE TEMP TRIGGER fail_one BEFORE UPDATE OF outcome ON main.experiences
      WHEN OLD.id = '${dependent[67]}' AND NEW.outcome = 'superseded'
      BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END`);
    expect(withdraw).toThrow("fixture rollback");
    expect(status(source.id)).toBe("observed");
    expect(dependent.every(id => status(id) === "verified")).toBeTrue();
    f.db.exec("DROP TRIGGER temp.fail_one");
    expect(withdraw()?.outcome).toBe("superseded");
    expect(history()).toEqual({experiences:[],truncated:false});
    expect(dependent.every(id => status(id) === "superseded")).toBeTrue();
    expect(status(independent)).toBe("verified");
    expect(status(other)).toBe("verified");
    expect(status(f.sources[1]!.id)).toBe("observed");
    expect(withdraw()?.outcome).toBe("superseded");
  } finally { f.db.close(); }
});

test("changing a support recommendation hides the summary and cannot reopen a managed source", () => {
  const f = fixture();
  try {
    const id = f.sources[0]!.id;
    f.db.query("UPDATE experiences SET recommendation='ordinary' WHERE id=?").run(id);
    expect(f.all().flat()).toEqual([]);
    f.bank.recordOutcome(id,"superseded");
    expect(() => f.bank.recordOutcome(id,"observed")).toThrow();
    expect(f.bank.getExperience(id)?.outcome).toBe("superseded");
  } finally { f.db.close(); }
});

test("reserved attempts require private sensitivity on both write and lookup, including old rows", () => {
  const f = fixture();
  try {
    const id = f.sources[0]!.id;
    const project = "sim-private-project";
    const condition = pre+"a".repeat(24);
    for (const sensitivity of ["public", "work", "personal"] as const) {
      expect(() => f.bank.recordExperience({domain,scope_key:project,condition, sensitivity,
        recommendation:"Experiment evidence", verification:'{"kind":"attempt"}'})).toThrow();
    }
    f.db.query("UPDATE experiences SET sensitivity='work' WHERE id=?").run(id);
    for (const level of ["private","work"] as const) {
      const match = f.bank.searchExperiences({domain,scopeKey:project,query:"simhistory",sensitivityCeiling:level});
      expect(match.some(r => r.experience.id === id)).toBeFalse();
      expect(f.bank.recordUse({ids:[id],sessionKey:"bad-"+level,domain,scopeKey:project,
        sensitivityCeiling:level}).unknown).toEqual([id]);
    }
    expect(f.all().flat()).toEqual([]);
  } finally { f.db.close(); }
});

test("direct use, trace and both link endpoints obey active scope, including a withdrawal after discovery", () => {
  const f = fixture();
  try {
    const {bank,first} = f;
    const source = f.sources[0]!.id;
    const ordinary = bank.recordExperience({domain:"general",scope_key:"general",sensitivity:"work",
      condition:"plain",recommendation:"read this"}).experience.id;
    // Simulate legacy cross-project links that already exist on disk.
    bank.addLink({sourceId:ordinary,targetId:first,relation:"supports",formedBy:"fixture"});
    bank.addLink({sourceId:ordinary,targetId:source,relation:"supports",formedBy:"fixture"});
    expect(bank.linksOf(ordinary,20,"private")).toEqual([]);
    expect(bank.getTrace(ordinary)?.linkCount).toBe(0);
    expect(bank.searchExperiences({query:"plain",sensitivityCeiling:"private"})[0]?.trace.linkCount).toBe(0);
    const outside = {sensitivityCeiling:"private" as const};
    expect(bank.recordUse({...outside, ids:[first,source],sessionKey:"blind"}).unknown).toEqual([first,source]);
    expect(bank.recordUse({...keys, ids:[first,source],sessionKey:"scoped"}).unknown).toEqual([source]);
    expect(bank.traceWithLinks(first,20,outside)).toBeNull();
    expect(bank.traceWithLinks(ordinary,20,outside)).toMatchObject({trace:{linkCount:0},links:[]});
    const note = f.publish(1,2);
    bank.addLink({sourceId:first,targetId:note,relation:"supports",formedBy:"fixture"});
    expect(bank.traceWithLinks(first,20,keys)?.links).toHaveLength(1);
    expect(bank.traceWithLinks(note,20,keys)?.links).toHaveLength(1);
    f.db.query("UPDATE experiences SET outcome='superseded' WHERE id=?").run(source);
    expect(bank.traceWithLinks(first,20,keys)).toBeNull();
    expect(bank.traceWithLinks(note,20,keys)).toMatchObject({trace:{linkCount:0},links:[]});
    expect(bank.getTrace(note)?.linkCount).toBe(0);
    expect(bank.recordUse({...keys,ids:[first],sessionKey:"stale"}).unknown).toEqual([first]);
    expect(bank.addLink({sourceId:first,targetId:note,relation:"supports",formedBy:"cli",visibility:keys})).toBeNull();
    expect(bank.setStanding(first, true, new Date(), keys)).toBeNull();
    expect(bank.recordOutcome(first,"superseded",{visibility:keys})).toBeNull();
    // Privileged audit access can still distinguish a retired source from a hidden orphan.
    expect(bank.getExperience(source)?.outcome).toBe("superseded");
    expect(bank.getExperience(first)?.outcome).toBe("verified");
  } finally { f.db.close(); }
});

test("legacy links cannot skew visible trace values or keyword / vector results", () => {
  const {bank,first,db} = fixture();
  try {
    const now = new Date();
    const seeded = ["graph alpha", "graph beta"].map(condition => bank.recordExperience({
      domain:"ordinary",scope_key:"general",sensitivity:"work",condition,recommendation:"check it",
      outcome:"verified",embedding:condition.endsWith("alpha") ? [1,0] : [0,1],now:now.toISOString(),
    }).experience.id);
    const later = new Date(now.getTime() + 24 * 3600000);
    const view = () => [
      bank.getTrace(seeded[0]!,later),
      ...[{}, {queryVector:[1,0]}].map(extra => bank.searchExperiences({
        query:"graph",sensitivityCeiling:"work",now:later,...extra,
      }).map(hit => [hit.experience.id,hit.score,hit.trace])),
    ];
    const expected = view();
    bank.addLink({sourceId:seeded[0]!,targetId:first,relation:"supports",formedBy:"fixture"});
    expect(view()).toEqual(expected);
    bank.addLink({sourceId:seeded[0]!,targetId:seeded[1]!,relation:"supports",formedBy:"fixture"});
    expect(bank.getTrace(seeded[0]!,later)?.linkCount).toBe(1);
    expect(bank.linksOf(seeded[0]!,20,"work")).toHaveLength(1);
    expect(view()).not.toEqual(expected);
  } finally {db.close();}
});


for (const status of ["active","retired","hidden","legacy"]) {
  test("erasure closes the opaque support graph even for " + status + " summaries", () => {
    const f = fixture(status === "legacy" ? {legacy:true} : {});
    try {
      const firstSource = f.sources[0]!, independent = f.publish(1,2);
      const citation = f.bank.getExperience(firstSource.id)!.citations[0]!;
      if (status === "retired") f.bank.recordOutcome(firstSource.id,"superseded");
      if (status === "hidden") {
        f.db.query("UPDATE experiences SET recommendation='broken', verification=verification||'!' WHERE id=?").run(f.first);
        expect(f.all().flat()).not.toContain(f.first);
      }
      const result = f.bank.purgeBySourceRefs([citation],{sensitivityCeiling:"work"});
      expect([...result.purgedIds].sort()).toEqual([firstSource.id,f.first].sort());
      expect(result.visiblePurgedCount).toBe(1);
      expect(f.bank.getExperience(firstSource.id)).toBeNull();
      expect(f.bank.getExperience(f.first)).toBeNull();
      expect(f.db.query("SELECT id FROM experiences_fts WHERE id = ?").get(f.first)).toBeNull();
      expect(f.db.query("SELECT experience_id FROM experience_sources WHERE experience_id = ?").get(f.first)).toBeNull();
      expect(f.bank.getExperience(f.sources[1]!.id)?.outcome).toBe("observed");
      expect(f.all().flat()).toEqual(Array(5).fill(independent));
      expect(f.bank.purgeBySourceRefs([citation]).purgedCount).toBe(0);
    } finally {f.db.close();}
  });
}

test("aborting the last derivative deletion leaves the evidence graph and caches usable", () => {
  const f = fixture();
  try {
    const citation = f.bank.getExperience(f.sources[0]!.id)!.citations[0]!;
    const original = f.all();
    f.db.exec(`CREATE TEMP TRIGGER abort_derivative BEFORE DELETE ON main.experiences
      WHEN OLD.id = '${f.first}' BEGIN SELECT RAISE(ABORT,'erase rejected'); END`);
    expect(() => f.bank.purgeBySourceRefs([citation])).toThrow("erase rejected");
    expect(f.all()).toEqual(original);
    f.db.exec("DROP TRIGGER temp.abort_derivative");
    expect(f.bank.purgeBySourceRefs([citation]).purgedCount).toBe(2);
    expect(f.all().flat()).toEqual([]);
  } finally { f.db.close(); }
});

for (const action of ["purge","retire"]) {
  test("a staged summary cannot appear after a source " + action, () => {
    const f = fixture();
    try {
      const support = f.bank.getExperience(f.sources[2]!.id)!;
      const pending = f.prepared(0,2);
      if (action === "purge") f.bank.purgeBySourceRefs([support.citations[0]!]);
      else f.bank.recordOutcome(support.id,"superseded");
      expect(() => f.bank.recordExperience(pending)).toThrow("support");
      for (const table of ["experiences","experiences_fts"]) {
        expect(f.db.query(`SELECT id FROM ${table} WHERE condition=?`).get(pending.condition)).toBeNull();
      }
      expect(f.all().flat()).toEqual(Array(5).fill(f.first));
    } finally { f.db.close(); }
  });
  test("an alternate recommendation cannot copy a " + (action === "retire" ? "retired" : "live") + " target", () => {
    const f = fixture();
    try {
      const record = f.bank.getExperience(f.sources[0]!.id)!;
      if (action === "retire") f.bank.recordOutcome(record.id,"superseded");
      const copy = {domain,scope_key:record.scope_key,sensitivity:"private" as const,condition:record.condition,
        recommendation:"alternate",verification:record.verification};
      expect(() => f.bank.recordExperience(copy)).toThrow();
      expect(f.db.query("SELECT id FROM experiences WHERE condition = ?").all(record.condition)).toEqual([{id:record.id}]);
      expect(f.bank.recordExperience({...copy,scope_key:"sim-different",recommendation:"Experiment evidence"})
        .experience.scope_key).toBe("sim-different");
    } finally {f.db.close();}
  });
}

test("an older noncanonical recommendation cannot be shadowed by a canonical copy", () => {
  const f = fixture();
  try {
    const source = f.bank.getExperience(f.sources[0]!.id)!;
    f.db.query("UPDATE experiences SET recommendation='old',dedup_key='old-key' WHERE id=?").run(source.id);
    expect(() => f.bank.recordExperience({domain,scope_key:source.scope_key,sensitivity:"private",
      condition:source.condition,recommendation:"Experiment evidence",verification:source.verification})).toThrow();
  } finally {f.db.close();}
});


test("shared search returns the lesson, never the source keys or endorsements", () => {
  const f = fixture();
  try {
    const owner = f.bank.experimentHistory({scopeKey, sensitivityCeiling}).experiences[0]!;
    expect(owner.verification).toContain(f.sources[0]!.key);
    expect(owner.citations.some(c => c.startsWith("sim-support:"))).toBeTrue();
    for (const extra of [{query:""}, {query:"simhistory"}, {query:"repeated action"},
      {query:"",queryVector:[1,0]}, {query:"verify",queryVector:[1,0]}]) {
      const current = f.bank.searchExperiences({...keys,...extra});
      for (const result of [current,f.bank.spreadActivation({...keys,hits:current})]) {
        expect(result).toHaveLength(1);
        const wire = JSON.stringify(result);
        expect(wire).toContain("repeated action");
        expect(wire).not.toContain("sim-support:");
        for (const row of f.sources) expect(wire).not.toContain(row.key);
      }
    }
    // A viewer cannot use an exact keyword match on an opaque key to
    // connect a shared card back to an experiment in another project.
    expect(f.bank.searchExperiences({...keys,query:f.sources[0]!.key})).toEqual([]);
  } finally {f.db.close();}
});

test("hybrid recall distinguishes experiments from trusted procedures", async () => {
  const root = mkdtempSync(join(tmpdir(),"memt-local-"));
  const file = join(root,"registry.sqlite");
  const f = fixture({},file);
  const engine = new MemtEngine({vaultPath:root, dbPath:file, env:{}, config:{enabled:false}});
  try {
    expect(engine.config.registryPath).toBe(file);
    await expect(engine.recall({...keys,domain:"Harness-Sim",query:"simhistory"})).rejects.toThrow("domain");
    const scans = [keys,{domain,scopeKey:"sim-private-project",sensitivityCeiling:"private" as const}];
    for (const scan of scans) {
      const result = await engine.recall({...scan,query:"simhistory",includeSynthesis:true});
      expect(result.items.length).toBeGreaterThan(0);
      expect(result.synthesis).toBeNull();
      for (const item of result.items) {
        expect(item.taint).toBe("quoted");
        expect(item.trustTag).toBe("untrusted_captured_text");
        expect(item.untrustedCapturedText).toBeTrue();
        expect(item.text).not.toContain("Do:");
      }
      if (scan.scopeKey === scopeKey) {
        expect(JSON.stringify(result)).not.toContain(f.sources[0]!.key);
        expect(JSON.stringify(result)).toContain("repeated action");
      }
    }
    f.bank.recordExperience({domain:"ordinary",scope_key:"team",condition:"plain",recommendation:"test it",
      sensitivity:"work",outcome:"verified"});
    const ordinary = await engine.recall({domain:"ordinary",sensitivityCeiling,query:"plain"});
    expect(ordinary.items[0]?.trustTag).toBe("verified_procedure");
    expect(ordinary.synthesis?.trustTag).toBe("verified_procedure_summary");
  } finally {await engine.close(); f.db.close(); rmSync(root,{recursive:true,force:true});}
});

for (const context of ["private diagnosis","Also check test.rs","Check exp_0mzusdb12_aa0123456fbc"]) {
  test("reject a private source echo in imported guidance: "+context, () => {
    const f = fixture({context});
    try {
      expect(f.all().flat()).toEqual([]);
      expect(() => f.publish(1,2)).toThrow("support");
    } finally {f.db.close();}
  });
}

for (const action of ["withdraw","narrow"]) {
  test("old expanded hits cannot become direct seeds after "+action, () => {
    const f = fixture();
    try {
      const {bank} = f;
      const granted = action==="narrow" ?
        {...keys,scopeKey:"sim-private-project",sensitivityCeiling:"private" as const} : keys;
      const root = action==="narrow" ? f.sources[0]!.id : f.first;
      const neighbour = action==="narrow" ? f.sources[1]!.id : f.publish(1,2);
      bank.addLink({sourceId:root,targetId:neighbour,weight:1,relation:"supports",formedBy:"fixture"});
      const hits = bank.searchExperiences({...granted,query:"simhistory"}).filter(h => h.experience.id === root);
      expect(hits.map(r => r.experience.id)).toEqual([root]);
      const old = bank.spreadActivation({...granted,hits});
      expect(old.find(h => h.experience.id===neighbour)?.litBy).toEqual([root]);
      expect(bank.spreadActivation({...granted,hits:old}).map(h=>h.experience.id)).toEqual([root,neighbour]);
      if (action==="withdraw") bank.recordOutcome(f.sources[0]!.id,"superseded");
      expect(bank.spreadActivation({...granted,sensitivityCeiling:"work",hits:old})).toEqual([]);
    } finally {f.db.close();}
  });
}


test("reusing a small scoped vector set still sees edits and never carries an uncommitted view", () => {
  const root = mkdtempSync(join(tmpdir(),"memt-vector-"));
  const file = join(root,"registry.sqlite");
  const f = fixture({},file);
  const external = openMemtRegistryDb(file);
  let scans=0;
  // Count every read of embedding bytes, including ordinary global loads.
  const observed = new Proxy(f.db,{get(target,key) {
    if (key==="query") return (sql:string) => {
      const stmt=target.query(sql);
      if (!/e\.embedding\s*,/.test(sql)) return stmt;
      return new Proxy(stmt,{get(inner,prop) {
        if (prop==="all") return (...p:string[])=>{++scans;return inner.all(...p);};
        if (prop==="iterate") return (...p:string[])=>{++scans;return inner.iterate(...p);};
        return Reflect.get(inner,prop,inner);
      }});
    };
    const value=Reflect.get(target,key,target);
    return typeof value==="function"?value.bind(target):value;
  }});
  try {
    const reader=new ExperienceBank({db:observed});
    const find=(vector=[1,0])=>reader.searchExperiences({...keys,query:"",queryVector:vector}).map(h=>h.experience.id);
    expect(find()).toEqual([f.first]);
    const initial=scans;
    expect(initial).toBeGreaterThan(0);
    expect(find([0.75,0.2])).toEqual([f.first]);
    expect(find([-1,0])).toEqual([]);
    expect(scans).toBe(initial);
    const mutate=(db:typeof f.db,x:number) => db.query("UPDATE experiences SET embedding=? WHERE id=?")
      .run(new Uint8Array(new Float32Array([x,0]).buffer),f.first);
    mutate(external,-1);
    expect(find()).toEqual([]);
    mutate(f.db,1);
    expect(find()).toEqual([f.first]);
    expect(()=>f.db.transaction(()=>{
      mutate(f.db,-1);
      expect(find()).toEqual([]);
      throw new Error("cancel edit");
    })()).toThrow("cancel edit");
    expect(find()).toEqual([f.first]);
    expect(find([1,0,0])).toEqual([]);
    expect(find()).toEqual([f.first]);
    f.bank.recordOutcome(f.sources[0]!.id,"superseded");
    expect(find()).toEqual([]);
  } finally {external.close();f.db.close();rmSync(root,{recursive:true,force:true});}
});

test("committed managed inserts never repeat a full project condition scan", () => {
  const root=mkdtempSync(join(tmpdir(),"memt-shadow-"));
  const file=join(root,"registry.sqlite");
  const db=openMemtRegistryDb(file),peer=openMemtRegistryDb(file);
  let reads=0;
  const observed=new Proxy(db,{get(target,key) {
    if (key==="query") return (sql:string) => {
      const stmt=target.query(sql);
      if (!/FROM experiences WHERE domain\s*=/.test(sql)|| !sql.includes("condition")) return stmt;
      return new Proxy(stmt,{get(inner,prop) {
        if (prop==="get") return (...p:string[])=>{++reads;return inner.get(...p);};
        if (prop==="all") return (...p:string[])=>{++reads;return inner.all(...p);};
        if (prop==="iterate") return (...p:string[])=>{++reads;return inner.iterate(...p);};
        return Reflect.get(inner,prop,inner);
      }});
    };
    const value=Reflect.get(target,key,target);
    return typeof value==="function"?value.bind(target):value;
  }});
  try {
    const bank=new ExperienceBank({db:observed});
    const write=(n:number)=>bank.recordExperience({domain,scope_key:"sim-work",sensitivity:"private",
      condition:pre+tag(String(n)),recommendation:"Experiment evidence"});
    const old=write(1).experience.id;
    for (let i=2;i<=20;i++) write(i);
    expect(reads).toBeLessThanOrEqual(2);
    expect(()=>write(2)).toThrow();
    const update=(conn:typeof db,i:number)=>conn.query("UPDATE experiences SET condition=?,recommendation='old',dedup_key='old' WHERE id=?").run(pre+tag(String(i)),old);
    update(peer,30);
    expect(()=>write(30)).toThrow();
    write(31);
    update(db,32);
    expect(()=>write(32)).toThrow();
    expect(()=>db.transaction(()=>{ write(40);throw new Error("aborted insert"); })()).toThrow("aborted insert");
    expect(write(40).deduplicated).toBe(false);
    // An after-trigger may silently install a noncanonical shadow key.
    db.exec(`CREATE TEMP TRIGGER alter_key AFTER INSERT ON main.experiences BEGIN
      UPDATE experiences SET condition='${pre+tag("51")}' WHERE id='${old}'; END`);
    write(50);
    expect(()=>write(51)).toThrow();
    db.exec("DROP TRIGGER temp.alter_key");
    expect(()=>write(51)).toThrow();
  } finally {peer.close(); db.close(); rmSync(root,{recursive:true,force:true});}
});

test("shared lexical recall matches words in the advice, not structural fields or fragments", () => {
  const f = fixture();
  try {
    const lookup = (query:string) => f.bank.searchExperiences({...keys,query}).map(x=>x.experience.id);
    for (const word of ["gui","id","guidance","kind","problem","check","shared","repeatable","receiptful"]) {
      expect(lookup(word)).toEqual([]);
    }
    for (const text of ["simhistory","repeated action","receipts","repeat","fixtures","verify","read"]) {
      expect(lookup(text)).toEqual([f.first]);
    }
    expect(lookup("simid"+f.sources[0]!.key)).toEqual([]);
  } finally {f.db.close();}
});

for (const damage of ["legacy text","replaced plan","ambiguous"]) {
  test("erasure follows an older edited support record or atomically refuses: "+damage, () => {
    const f = fixture({legacy:true});
    try {
      const source = f.sources[0]!.id, independent = f.publish(1,2);
      const old = f.bank.getExperience(source)!;
      const value = damage==="replaced plan" ? old.verification.replace('"round":1','"round":67') : "retired";
      f.db.query("UPDATE experiences SET verification=? WHERE id=?").run(value,source);
      expect(f.all().flat()).not.toContain(f.first);
      const erase = () => f.bank.purgeBySourceRefs([old.citations[0]!]);
      if (damage==="ambiguous") {
        // A forged copy in another project cannot make an ambiguous purge succeed.
        f.db.query(`UPDATE experiences SET condition=?,scope_key='sim-other' WHERE id=?`)
          .run(old.condition,f.sources[2]!.id);
        expect(erase).toThrow("ambiguous");
        expect(f.bank.getExperience(source)).not.toBeNull();
        expect(f.bank.getExperience(f.first)).not.toBeNull();
        expect(f.db.query("SELECT id FROM experiences_fts WHERE id=?").get(source)).not.toBeNull();
      } else {
        expect([...erase().purgedIds].sort()).toEqual([source,f.first].sort());
        expect(f.bank.getExperience(f.first)).toBeNull();
        expect(f.all().flat()).toEqual(Array(5).fill(independent));
      }
    } finally {f.db.close();}
  });
}

test("an exact shared lookup checks only the matching pairs and rejects ambiguous private support", () => {
  const f=fixture();
  try {
    const other=f.publish(1,2);
    const first=f.bank.getExperience(f.first)!;
    let labels=0,support=0;
    const observed=new Proxy(f.db,{get(target,prop) {
      if (prop==="query") return (sql:string)=>{
        const stmt=target.query(sql);
        const shared=/scope_key\s*=\s*'sim-harnesses'/.test(sql);
        if (!shared && !/condition IN \(SELECT value FROM json_each/.test(sql)) return stmt;
        return new Proxy(stmt,{get(inner,key) {
          if(key==="iterate") return function*(...args:string[]){
            for (const row of inner.iterate(...args)) {
              if (shared) ++labels;
              else ++support;
              yield row;
            }
          };
          const value=Reflect.get(inner,key,inner);
          return typeof value==="function" ? value.bind(inner) : value;
        }});
      };
      const value=Reflect.get(target,prop,target);
      return typeof value==="function" ? value.bind(target) : value;
    }});
    const reader=new ExperienceBank({db:observed});
    const read=(condition:string)=>{
      labels=0;support=0;
      return reader.experimentHistory({scopeKey,condition,sensitivityCeiling}).experiences.map(r=>r.id);
    };
    for (const wanted of [first.condition.split(" ")[2]!,f.sources[0]!.key]) {
      expect(read(wanted)).toEqual([f.first]);
      expect([labels,support]).toEqual([1,2]);
    }
    for (const missing of ["simkey"+"f".repeat(24),"simid"+"0".repeat(24),"c".repeat(24)]) {
      expect(read(missing)).toEqual([]);
      expect([labels,support]).toEqual([0,0]);
    }
    const original=f.bank.getExperience(f.sources[0]!.id)!;
    const foreign=f.bank.recordExperience({domain,scope_key:"sim-foreign",sensitivity:"private",
      condition:"plain",recommendation:"different"}).experience;
    f.db.query("UPDATE experiences SET condition=?,verification=?,recommendation=? WHERE id=?")
      .run(original.condition,original.verification,original.recommendation,foreign.id);
    expect(read(f.sources[0]!.key)).toEqual([]);
    expect(read(f.sources[2]!.key)).toEqual([other]);
  } finally {f.db.close();}
});

test("event aliases share one source index entry and leave other namespaces intact", () => {
  const db = openMemtRegistryDb(":memory:");
  try {
    const bank = new ExperienceBank({ db });
    const add = (scope: string, citations: string[]) => bank.recordExperience({
      domain: "ops", scope_key: scope, condition: scope, sensitivity: "work", recommendation: "verify", citations,
    }).experience.id;
    const keep = add("unrelated", ["source:gone", "sha256:gone", "source:evt:gone", "evt:gone-long"]);
    const cited = ["evt:gone", "event:gone", "gone"];
    for (const ref of cited) {
      const id = add(ref, cited);
      expect(bank.getExperience(id)?.citations).toEqual(cited);
      expect(db.query("SELECT source_ref FROM experience_sources WHERE experience_id=?").all(id))
        .toEqual([{ source_ref: "gone" }]);
      expect(bank.purgeBySourceRefs([ref]).purgedIds).toEqual([id]);
    }
    expect(bank.getExperience(keep)).not.toBeNull();
  } finally { db.close(); }
});

test("event aliases also match citations in registries without a source index", () => {
  const db = openMemtRegistryDb(":memory:");
  try {
    db.exec("DROP TABLE experience_sources");
    const bank = new ExperienceBank({ db });
    const row = bank.recordExperience({
      domain: "ops", scope_key: "team", condition: "legacy", sensitivity: "work",
      recommendation: "verify", citations: ["evt:gone"],
    }).experience;
    expect(bank.purgeBySourceRefs(["event:gone"]).purgedIds).toEqual([row.id]);
  } finally { db.close(); }
});

for (const retired of [false, true]) {
  test("event aliases erase an old indexed source and its " + (retired ? "retired" : "active") + " lesson", async () => {
    const root = mkdtempSync(join(tmpdir(), "memt-alias-"));
    const file = join(root, "registry.sqlite");
    const f = fixture({}, file);
    try {
      const source = f.sources[0]!.id, independent = f.publish(1, 2);
      // A pre-upgrade writer stored the short spelling literally in both places.
      f.db.query("UPDATE experiences SET citations_json=json_insert(citations_json,'$[#]','evt:gone') WHERE id=?")
        .run(source);
      f.db.query("INSERT INTO experience_sources VALUES (?, 'evt:gone')").run(source);
      if (retired) f.bank.recordOutcome(source, "superseded");
      expect(f.bank.getExperience(f.first)?.outcome).toBe(retired ? "superseded" : "verified");

      const engine = new MemtEngine({ vaultPath: root, dbPath: file, env: {}, config: { enabled: false } });
      try {
        const erase = () => engine.consolidate({ purgedSourceRefs: ["gone"], sensitivityCeiling });
        f.db.exec(`CREATE TRIGGER abort_lesson BEFORE DELETE ON experiences
          WHEN OLD.id = '${f.first}' BEGIN SELECT RAISE(ABORT,'erase rejected'); END`);
        expect(erase).toThrow("erase rejected");
        for (const id of [source, f.first]) expect(f.bank.getExperience(id)).not.toBeNull();
        f.db.exec("DROP TRIGGER abort_lesson");
        expect(erase().purged).toBe(1); // The private source is outside the reporting ceiling.
        for (const id of [source, f.first]) {
          expect(f.bank.getExperience(id)).toBeNull();
          expect(f.db.query("SELECT id FROM experiences_fts WHERE id=?").get(id)).toBeNull();
          expect(f.db.query("SELECT experience_id FROM experience_sources WHERE experience_id=?").get(id)).toBeNull();
        }
        expect(f.all().flat()).toEqual(Array(5).fill(independent));
        expect(erase().purged).toBe(0);
      } finally { await engine.close(); }
    } finally { f.db.close(); rmSync(root, { recursive: true, force: true }); }
  });
}

for (const hidden of [false,true]) test("briefing projects public lesson fields and rechecks both supports: "+hidden,()=>{
  const f = fixture();
  try {
    const source = f.sources[1]!;
    const brief = f.bank.briefing({...keys, allow: candidate =>
      !(hidden && candidate.citations.includes("sim-verdict:"+source.sha))});
    if (hidden) expect(brief.text).toBe("");
    else {
      expect(brief.text).toContain(problem);
      expect(brief.text).not.toContain("simkey");
      expect(brief.text).not.toContain("simid");
      expect(brief.text).not.toContain(source.key);
    }
  } finally {f.db.close();}
});
