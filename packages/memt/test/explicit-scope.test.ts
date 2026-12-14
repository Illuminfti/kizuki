import { expect, test } from "bun:test";
import { ExperienceBank, openMemtRegistryDb } from "../src/index";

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
  const regular = bank.recordExperience({
    domain: "ops", scope_key: "release", sensitivity: "work", condition: query,
    recommendation: "a standard memory", embedding: [0.8, 0, 0.2, 0], outcome: "verified",
  }).experience.id;
  return { bank, a, b, regular };
}

for (const name of ["keywords", "vector", "domain", "scope", "project", "work", "ceiling", "list", "briefing", "snapshot", "linked", "counts"]) {
  test("experiment visibility " + name, () => {
    const { bank, a, b, regular } = setup();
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
          expect(match({ domain, scopeKey: "sim-harnesses", sensitivityCeiling: "work" })).toEqual([]);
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

test("an empty or denied project never ranks the global corpus", () => {
  const db = openMemtRegistryDb(":memory:");
  let scans = 0;
  const observed = new Proxy(db, {
    get(target, prop) {
      if (prop === "query") return (sql: string) => {
        if (sql.includes("experiences_fts MATCH")) ++scans;
        return target.query(sql);
      };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const reader = new ExperienceBank({ db: observed });
  const writer = new ExperienceBank({ db });
  try {
    writer.recordExperience({ domain, scope_key: "sim-elsewhere", sensitivity: "private", condition: query, recommendation: "elsewhere" });
    const read = (scopeKey: string, ceiling: "private" | "work" = "private") =>
      reader.searchExperiences({ query, domain, scopeKey, sensitivityCeiling: ceiling });
    expect(read("sim-one")).toHaveLength(0);
    expect(read("sim-elsewhere", "work")).toHaveLength(0);
    expect(read("")).toHaveLength(0);
    expect(scans).toBe(0);
    writer.recordExperience({ domain, scope_key: "sim-one", sensitivity: "private", condition: query, recommendation: "new" });
    expect(read("sim-one").map(x => x.experience.recommendation)).toEqual(["new"]);
    expect(scans).toBeGreaterThan(0);
  } finally { db.close(); }
});


test("a scoped vector query never materializes the global vector table", () => {
  const db = openMemtRegistryDb(":memory:");
  let globalReads = 0;
  const observed = new Proxy(db,{get(target,key) {
    if (key==="query") return (sql:string) => {
      const stmt = target.query(sql);
      if (!/FROM experiences e.*WHERE e.embedding IS NOT NULL\s*$/s.test(sql)) return stmt;
      return new Proxy(stmt,{get(inner,prop) {
        if (prop==="all") return () => {++globalReads;return inner.all();};
        return Reflect.get(inner,prop,inner);
      }});
    };
    const value = Reflect.get(target,key,target);
    return typeof value === "function" ? value.bind(target) : value;
  }});
  try {
    const bank = new ExperienceBank({db:observed});
    const add = (scope_key:string,condition:string,embedding:number[]) =>
      bank.recordExperience({domain,scope_key,condition,embedding,sensitivity:"private",outcome:"observed",recommendation:condition}).experience.id;
    add("sim-two","outside",[1,0,0,0]);
    const one = add("sim-one","first",[1,0,0,0]);
    const two = add("sim-one","sibling",[0.1,0.9,0,0]);
    add("sim-one","unrelated dimension",[1,0,0]);
    const broken = add("sim-one","damaged",[0,0.1,0,0.9]);
    db.query("UPDATE experiences SET embedding=? WHERE id=?").run(new Uint8Array(new Float32Array([NaN,0,0,1]).buffer),broken);
    const find = (query:string) => bank.searchExperiences({domain,scopeKey:"sim-one",sensitivityCeiling,queryVector,query,limit:10});
    for (const query of ["","first"]) {
      const hits = find(query);
      expect(hits.map(h => h.experience.id)).toEqual([one,two]);
      expect(hits[0]?.cosineSimilarity).toBeCloseTo(1);
    }
    db.query("UPDATE experiences SET outcome='superseded' WHERE id=?").run(one);
    expect(find("").map(h => h.experience.id)).toEqual([two]);
    expect(globalReads).toBe(0);
  } finally {db.close();}
});

test("work lessons need repeat evidence and free text is project-private", () => {
  const db = openMemtRegistryDb(":memory:");
  const bank = new ExperienceBank({db});
  try {
    const draft = {domain, condition:query, recommendation:"a suggested procedure",embedding:queryVector};
    for (const scope_key of ["sim-harnesses","sim-one"]) {
      expect(() => bank.recordExperience({...draft,scope_key,sensitivity:"work"})).toThrow();
    }
    const original = bank.recordExperience({...draft,scope_key:"sim-one",sensitivity:"private"}).experience;
    for (const scopeKey of ["sim-harnesses","sim-one"]) {
      db.query("UPDATE experiences SET scope_key=?,sensitivity='work' WHERE id=?").run(scopeKey,original.id);
      for (const opts of [{query},{query:""},{query:"",queryVector},{query,queryVector}]) {
        expect(bank.searchExperiences({...opts,domain,scopeKey,sensitivityCeiling})).toEqual([]);
      }
      expect(bank.traceWithLinks(original.id,10,{domain,scopeKey,sensitivityCeiling})).toBeNull();
      expect(bank.getExperience(original.id)?.recommendation).toBe(draft.recommendation);
    }
  } finally {db.close();}
});

for (const alias of ["Harness-Sim"," harness-sim ","\tharness-SIM\n","\u00a0Harness-Sim\ufeff"]) {
  test("reserved domain aliases cannot be added: "+JSON.stringify(alias), () => {
    const {bank} = setup();
    try {
      expect(() => bank.recordExperience({domain:alias,scope_key:"sim-one",sensitivity:"private",
        condition:query,recommendation:"ambiguous domain"})).toThrow();
    } finally {bank.close();}
  });

  test("imported domain aliases stay out of general views: "+JSON.stringify(alias), () => {
    const db = openMemtRegistryDb(":memory:");
    const bank = new ExperienceBank({db});
    try {
      const row = bank.recordExperience({ domain, scope_key:"sim-one",sensitivity:"private",
        condition:query,recommendation:"reserved",embedding:queryVector}).experience;
      db.query("UPDATE experiences SET domain=? WHERE id=?").run(alias,row.id);
      for (const opts of [{query},{query:""},{query:"",queryVector},{query,queryVector},{query,domain:alias}]) {
        expect(bank.searchExperiences({...opts,sensitivityCeiling})).toEqual([]);
      }
      expect(bank.listExperiences({sensitivityCeiling})).toEqual([]);
      expect(bank.getUninternalizedExperiences({sensitivityCeiling})).toEqual([]);
      expect(bank.countExperiences({sensitivityCeiling}).total).toBe(0);
      expect(bank.traceWithLinks(row.id,10,{sensitivityCeiling})).toBeNull();
    } finally {db.close();}
  });
}

for (const mode of ["pure","combined","restore","dedup"]) {
  test("a shared handle reusing an id cannot expose a stale "+mode+" hit", () => {
    const db = openMemtRegistryDb(":memory:");
    const a = new ExperienceBank({db}), b = new ExperienceBank({db});
    try {
      const original = {domain:"normal",scope_key:"general",sensitivity:"work" as const,condition:query,
        recommendation:"usual",embedding:queryVector,citations:["event:first"]};
      const id = a.recordExperience(original).experience.id;
      const read = () => a.searchExperiences({query:mode==="combined"?"absentkeyword":"",queryVector,sensitivityCeiling});
      expect(read().map(hit=>hit.experience.id)).toEqual([id]);
      expect(b.purgeBySourceRefs(["event:first"]).purgedCount).toBe(1);
      expect(read().map(hit=>hit.experience.id)).toEqual([]);
      b.recordExperience({...original,id,domain,scope_key:"sim-one",sensitivity:"private",recommendation:"private experiment"});
      if (mode==="dedup") {
        const saved = a.recordExperience(original);
        expect(saved.deduplicated).toBeFalse();
        expect(saved.experience.id).not.toBe(id);
        expect(b.getExperience(id)?.use_count).toBe(0);
      } else if (mode==="restore") {
        db.exec("BEGIN");
        db.query("UPDATE experiences SET domain='normal',scope_key='general',sensitivity='work' WHERE id=?").run(id);
        expect(read().map(hit=>hit.experience.id)).toEqual([id]);
        db.exec("ROLLBACK");
        expect(read()).toEqual([]);
        b.recordExperience({...original,condition:"second",recommendation:"alternate",embedding:[0.9,0.1,0,0]});
        expect(read().map(hit=>hit.experience.recommendation)).toEqual(["alternate"]);
      } else {
        expect(read()).toEqual([]);
      }
      expect(a.searchExperiences({query:"",queryVector,sensitivityCeiling,domain,scopeKey:"sim-one"})
        .map(h=>h.experience.id)).toEqual([id]);
    } finally {db.close();}
  });
}

for (const shadow of ["scope","domain","ceiling"] as const) {
  test("a more recent folded "+shadow+" match cannot hide an eligible older identity after restart", () => {
    const db = openMemtRegistryDb(":memory:");
    try {
      const writer = new ExperienceBank({ db });
      const base = { domain: "operations", scope_key: "north", sensitivity: "work" as const,
        condition:"rebuild stops after commit",recommendation:"verify the durable receipt",dedupSensitivityCeiling:"work" as const };
      const original=writer.recordExperience({...base, now:"2026-01-01T00:00:00.000Z"}).experience;
      const insert = db.query(`INSERT INTO experiences(id,domain,scope_key,sensitivity,condition,recommendation,verification,
        outcome,citations_json,confidence,dedup_key,created_at,updated_at)
        SELECT ?,?,?,?,condition,recommendation,verification,outcome,citations_json,confidence,
        dedup_key,created_at,'2026-02-01T00:00:00.000Z' FROM experiences WHERE id=?`);
      insert.run("exp_shadow",shadow==="domain"?"Operations":base.domain,shadow==="scope"?"North":base.scope_key,
        shadow==="ceiling"?"private":"work",original.id);
      db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<110)
        INSERT INTO experiences(id,domain,scope_key,sensitivity,condition,recommendation,verification,outcome,
          citations_json,confidence,dedup_key,created_at,updated_at)
        SELECT 'exp_filler'||i,'operations','north','work','unrelated '||i,'park item '||i,'','observed',
          '[]',0.6,'filler'||i,'2026-03-01T00:00:00.000Z','2026-03-01T00:00:00.000Z' FROM n`);
      const reader = new ExperienceBank({ db });
      const result = reader.recordExperience(base);
      expect(result.deduplicated).toBe(true);
      expect(result.experience.id).toBe(original.id);
      expect(reader.getExperience("exp_shadow")!.updated_at).toBe("2026-02-01T00:00:00.000Z");
    } finally {db.close();}
  });
}

for (const kind of ["outbound","inbound","interference"] as const) {
  test("a withdrawn "+kind+" neighbor cannot change ranking or decay",()=>{
    const db = openMemtRegistryDb(":memory:");
    try {
      const t=(hour:number)=>new Date(Date.UTC(2026,0,1,hour));
      const bank = new ExperienceBank({db,engramParams:{graceLivedHours:0,decayRate:0.03,accessibilityDecayRate:0.03}});
      const fields = {domain:"routine",scope_key:"general",sensitivity:"work" as const,now:t(0).toISOString()};
      const id=bank.recordExperience({...fields,condition:"amber",recommendation:"save the receipt",embedding:queryVector}).experience.id;
      const cause=bank.recordExperience({...fields,condition:"winter",recommendation:"save the old proof",
        citations:["event:withdrawn"],embedding:[0,1,0,0]}).experience.id;
      bank.recordUse({ids:[id],sessionKey:"before",now:t(1)});
      for(let i=2;i<=30;i++) bank.setStanding(cause,false,t(i));
      const now=t(31);
      const visibility={sensitivityCeiling:"private" as const,allowEvidence:({citations}:{citations:readonly string[]})=>!citations.includes("event:withdrawn")};
      const trace=()=>bank.traceWithLinks(id,20,visibility,now);
      const hits=()=>[
        {query:"amber"}, {query:""}, {query:"",queryVector}, {query:"amber",queryVector},
      ].map(input=>bank.searchExperiences({...input,...visibility,now,limit:1}).map(h=>[h.experience.id,h.trace,h.score]));
      const expected=trace(), before=hits();
      if(kind==="interference"){
        const add=db.query("INSERT INTO engram_interference(experience_id,cause_id,session_key,at) VALUES (?,?,?,?)");
        for (const key of ["x","y"]) add.run(id,cause,key,t(3).toISOString());
      } else {
        const [sourceId,targetId]=kind==="inbound"?[cause,id] as const:[id,cause] as const;
        bank.addLink({sourceId,targetId,relation:"supports",formedBy:"fixture"});
      }
      expect(bank.getTrace(id,now)).not.toEqual(expected?.trace);
      expect(trace()).toEqual(expected);
      expect(hits()).toEqual(before);
      const reopened={sensitivityCeiling:"private" as const,allowEvidence:()=>true};
      expect(bank.traceWithLinks(id,20,reopened,now)?.trace ?? null).toEqual(bank.getTrace(id,now));
    } finally {db.close();}
  });
}

for (const count of [1,20]) {
  test("a private experiment cannot change "+(count===1?"ordinary lexical ranks":"the ordinary OR candidate window"), () => {
    const bank = new ExperienceBank({ dbPath: ":memory:" });
    try {
      const now = new Date("2026-01-01T12:00:00Z");
      const base = { domain: "operations", sensitivity: "work" as const, now: now.toISOString(), recommendation: "save" };
      for (let i=0; i<count; i++) {
        const scope_key = "site"+i;
        bank.recordExperience({...base, scope_key, condition:"amber", verification:"plain"});
        bank.recordExperience({...base, scope_key, condition:"quiet", verification:"navy"});
      }
      const ordinary = () => bank.searchExperiences({ query: "amber navy", sensitivityCeiling: "work", limit: 5, now });
      const before = ordinary();
      expect(before[0]?.experience.condition).toBe("amber");
      const trial = bank.recordExperience({...base, domain, scope_key: "sim-one", sensitivity:"private",
        condition:"amber", verification:"plain"}).experience;
      expect(ordinary()).toEqual(before);
      const scoped = bank.searchExperiences({query:"amber", sensitivityCeiling, domain, scopeKey:"sim-one", now});
      expect(scoped.map(h => h.experience.id)).toEqual([trial.id]);
    } finally { bank.close(); }
  });
}

test("unrelated private text length cannot change single-term ranks or scoped hybrid recall", () => {
  const bank = new ExperienceBank({ dbPath: ":memory:" });
  try {
    const now = new Date("2026-01-01T12:00:00Z");
    const base = {domain, sensitivity:"private" as const, scope_key:"sim-one", now:now.toISOString(), recommendation:"save"};
    bank.recordExperience({...base, condition:"amber", embedding:[1,0,0,0]});
    bank.recordExperience({...base, condition:"amber amber "+ "plain ".repeat(20), embedding:[0,1,0,0]});
    const read = () => bank.searchExperiences({query:"amber", queryVector, domain, scopeKey:"sim-one", sensitivityCeiling, now});
    const before = read();
    expect(before).toHaveLength(2);
    bank.recordExperience({...base, scope_key:"sim-two", condition:"unrelated ".repeat(200)});
    expect(read()).toEqual(before);
  } finally { bank.close(); }
});

test("FTS still matches accented text, underscore phrases and stems at the selected scope", () => {
  const bank = new ExperienceBank({ dbPath: ":memory:" });
  try {
    const row = bank.recordExperience({domain:"ops",scope_key:"site", sensitivity:"work",condition:"café release_note",
      recommendation:"check the deploy logs"}).experience;
    for (const query of ["cafe","release_note","deployed"]) {
      const hits = bank.searchExperiences({query, sensitivityCeiling:"work", domain:"ops", scopeKey:"site"});
      expect(hits.map(h => h.experience.id)).toEqual([row.id]);
    }
    expect(bank.searchExperiences({query:"elease", sensitivityCeiling:"work"})).toEqual([]);
  } finally { bank.close(); }
});

test("the same reader reranks only admitted evidence for each call", () => {
  const bank = new ExperienceBank({ dbPath: ":memory:" });
  try {
    const now = new Date("2026-01-01T12:00:00Z");
    const base = { domain: "operations", scope_key: "site", sensitivity: "work" as const,
      now: now.toISOString(), recommendation: "save" };
    const accepted = bank.recordExperience({...base, condition:"amber", verification:"plain"}).experience;
    bank.recordExperience({...base, condition:"quiet", verification:"navy"});
    const deny = ({ citations }: {citations: readonly string[]}) => !citations.includes("event:withdrawn");
    const request = {query:"amber navy", sensitivityCeiling:"work" as const, now};
    const read = () => bank.searchExperiences({...request,allowEvidence:deny});
    const before = read();
    expect(before[0]?.experience.id).toBe(accepted.id);
    bank.recordExperience({...base, condition:"amber confirmation", citations:["event:withdrawn"]});
    expect(read()).toEqual(before);
    expect(bank.searchExperiences({...request,allowEvidence:()=>true})).toHaveLength(3);
    expect(read()).toEqual(before);
  } finally { bank.close(); }
});

test("a rare word and a literal inflection survive a crowded OR and prefix window", () => {
  const bank = new ExperienceBank({ dbPath: ":memory:" });
  try {
    const base = { domain:"ops", sensitivity:"work" as const, recommendation:"save" };
    for(let i=0;i<30;i++) {
      bank.recordExperience({...base,scope_key:"site"+i,condition:"cache cache cache recover recovery recovery"});
    }
    const target = bank.recordExperience({...base, scope_key:"target",condition:"recovering", verification:"zirconium"}).experience;
    for (const query of ["cache zirconium", "recovering"]) {
      const hits = bank.searchExperiences({query, sensitivityCeiling:"work", limit:1});
      expect(hits.map(hit => hit.experience.id)).toEqual([target.id]);
    }
  } finally { bank.close(); }
});

test("a highlight delimiter or embedded NUL cannot reverse the field weights", () => {
  const bank = new ExperienceBank({ dbPath: ":memory:" });
  try {
    const base = { domain: "ops", scope_key: "site", sensitivity: "work" as const, recommendation: "save" };
    const first = bank.recordExperience({...base, condition: "amber\0end", verification: "plain |"}).experience;
    bank.recordExperience({...base, condition: "quiet now", verification: "amber |"});
    const hits = bank.searchExperiences({query: "amber", sensitivityCeiling: "work"});
    expect(hits[0]?.experience.id).toBe(first.id);
  } finally { bank.close(); }
});

test("the no-math SQLite path keeps visible phrase weights, NUL text and posting ties", () => {
  const db = openMemtRegistryDb(":memory:");
  let probes = 0;
  let counted = 0;
  const noMath = new Proxy(db, {
    get(target, prop) {
      if (prop === "query") return (sql: string) => {
        if (sql.includes("pragma_function_list")) {
          probes++;
          return target.query("SELECT 1 WHERE 0");
        }
        if (/\bln\s*\(/i.test(sql)) throw new Error("no such function: ln");
        if (sql.includes("count(DISTINCT slot)")) {
          expect(target.inTransaction).toBe(true);
          counted++;
        }
        return target.query(sql);
      };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const reader = new ExperienceBank({ db: noMath });
  const reference = new ExperienceBank({ db });
  try {
    const now = new Date("2026-01-01T12:00:00Z");
    const base = { domain: "ops", sensitivity: "work" as const, now: now.toISOString(), recommendation: "save" };
    // Equal length, reverse id order. FTS posting order breaks the tie.
    for (const id of ["z-first", "a-later"]) {
      reference.recordExperience({ ...base, id, scope_key: id, condition: "amber\0tail |" });
    }
    reference.recordExperience({ ...base, scope_key: "rare", condition: "recovering", verification: "navy" });
    const deny = ({ citations }: { citations: readonly string[] }) => !citations.includes("event:withdrawn");
    const options = { now, sensitivityCeiling: "work" as const, limit: 5 };
    const queries = ["amber navy missing", "recovering", "navy amber", "amber"];
    const read = (bank: ExperienceBank, filtered = false) => queries.map(query =>
      bank.searchExperiences({ ...options, query, ...(filtered ? { allowEvidence: deny } : {}) }));
    const expected = read(reference);
    expect(expected[3]!.map(h => h.experience.id)).toEqual(["z-first", "a-later"]);
    expect(read(reader)).toEqual(expected);
    reference.recordExperience({ ...base, scope_key: "denied", condition: "navy ".repeat(120), citations: ["event:withdrawn"] });
    expect(read(reader, true)).toEqual(expected);
    expect(read(reader)).toEqual(read(reference));
    expect(read(reader, true)).toEqual(expected);
    expect(probes).toBe(1);
    expect(counted).toBeGreaterThan(0);
  } finally { db.close(); }
});

test("short names still contribute stem and accent-folded matches at their field weights", () => {
  const bank = new ExperienceBank({ dbPath: ":memory:" });
  try {
    const base = { sensitivity: "work" as const, condition: "quiet", recommendation: "save" };
    const first = bank.recordExperience({ ...base, domain: "run", scope_key: "café", verification: "normal" }).experience;
    bank.recordExperience({ ...base, domain: "ops", scope_key: "site", verification: "run café" });
    for (const query of ["running", "cafe", "running cafe"]) {
      const hits = bank.searchExperiences({ query, sensitivityCeiling: "work" });
      expect(hits.map(hit => hit.bm25Rank)).toContain(1);
      expect(hits.find(hit => hit.bm25Rank === 1)?.experience.id).toBe(first.id);
    }
  } finally { bank.close(); }
});
