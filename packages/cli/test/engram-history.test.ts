import { openLedger } from "@kizuki/core/testing";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { defaultMemtRegistryPath, ExperienceBank, openMemtRegistryDb } from "@kizuki/memt";
import { createHelpers } from "./helpers";
import { createAppHost } from "../src/app/host";
import { createHash } from "node:crypto";

const sha256Hex = (value:string) => createHash("sha256").update(value).digest("hex");

const { cleanup, runCli, tempVault } = createHelpers();
afterEach(cleanup);

test("experiment recall and search refuse noncanonical domain aliases", () => {
  const { env, vault } = tempVault();
  for (const domain of ["Harness-Sim", " harness-sim "]) {
    for (const command of [["recall"], ["engram", "search"]]) {
      const reply = runCli(env, "memt", ...command, "needle", "--domain", domain, "--scope-key", "sim-blue", "--json");
      expect(reply.exitCode).toBe(2);
      expect(reply.stdout).toBe("");
    }
  }
  expect(existsSync(defaultMemtRegistryPath(vault))).toBeFalse();
}, 60_000);

test("experiment recall checks custody without creating, repairing or migrating a registry", () => {
  const { env, vault } = tempVault();
  const path = defaultMemtRegistryPath(vault);
  const project = ["--domain", "harness-sim", "--scope-key", "sim-blue"];
  const recall = (...extra: string[]) =>
    runCli(env, "memt", "recall", "needle", ...project, ...extra, "--json");
  const read = (...extra: string[]) => {
    const reply = recall(...extra);
    expect(reply.exitCode, reply.stderr).toBe(0);
    return JSON.parse(reply.stdout).data;
  };
  expect(read().experienceCount).toBe(0);
  expect(existsSync(path)).toBeFalse();
  const bank = new ExperienceBank({ dbPath: path });
  try {
    for (const scope_key of ["sim-blue", "sim-red"]) {
      bank.recordExperience({
        domain: "harness-sim", scope_key, sensitivity: "private",
        condition: "needle", recommendation: "only-" + scope_key,
      });
    }
  } finally { bank.close(); }
  const result = read();
  expect(result.synthesis).toBeNull();
  expect(result.experienceCount).toBe(1);
  expect(result.items[0].experience.recommendation).toBe("only-sim-blue");
  expect(result.items[0].trace).toBeDefined();
  expect(result.items[0].trustTag).toBe("untrusted_captured_text");
  expect(read("--ceiling", "personal").experienceCount).toBe(0);
  chmodSync(path, 0o644);
  const denied = recall();
  expect(statSync(path).mode & 0o777).toBe(0o644);
  expect(denied.exitCode).not.toBe(0);
  expect(denied.stdout + denied.stderr).not.toContain("only-sim-");
  chmodSync(path, 0o600);
  for (const body of ["", "damaged registry"]) {
    writeFileSync(path, body);
    expect(recall().exitCode).not.toBe(0);
    expect(readFileSync(path, "utf8")).toBe(body);
  }
}, 60_000);

test("owner history requires explicit scope and rejects unsupported shared summaries", () => {
  const { env, vault } = tempVault();
  const call = (...args: string[]) => runCli(env, "memt", "engram", "history", ...args, "--json");
  const project = ["--domain", "harness-sim", "--scope-key", "sim-blue"];
  const read = (...args: string[]) => {
    const reply = call(...project, ...args);
    expect(reply.exitCode, reply.stderr).toBe(0);
    return JSON.parse(reply.stdout).data;
  };
  const path = defaultMemtRegistryPath(vault);
  expect(read().registry_present).toBe(false);
  expect(read().history).toEqual({ experiences: [], truncated: false });
  expect(existsSync(path)).toBe(false);
  for (const bad of [[], ["--domain", "harness-sim"], ["--scope-key", "sim-blue"],
    ["--domain", "other", "--scope-key", "sim-blue"], [...project, "--condition", "%"],
    [...project, "extra"], [...project, "--limit", "0"]]) expect(call(...bad).exitCode).toBe(2);

  const db = openMemtRegistryDb(path);
  const bank = new ExperienceBank({db});
  const tag = "simkey" + "2".repeat(24);
  try {
    const condition = `simhistory ${tag} simid${"3".repeat(24)}`;
    for (const scope of ["blue", "blue-copy"]) {
      bank.recordExperience({
        domain: "harness-sim", scope_key: "sim-" + scope, sensitivity: "private",
        condition, recommendation:"Experiment evidence", verification:"only-" + scope,
        outcome: "observed",
      });
    }
    expect(() => bank.recordExperience({domain:"harness-sim",scope_key:"sim-harnesses",condition,
      sensitivity:"work",recommendation:"Experiment evidence",outcome:"verified"})).toThrow("support");
    // Simulate the equivalent unsupported work record left by an older writer.
    db.query(`INSERT INTO experiences(id,domain,scope_key,sensitivity,condition,recommendation,verification,
      outcome,citations_json,confidence,dedup_key,created_at,updated_at)
      VALUES('legacy','harness-sim','sim-harnesses','work',?,'Experiment evidence','',
      'verified','[]',0.9,'fixture',datetime('now'),datetime('now'))`).run(condition);
  } finally { db.close(); }
  const a = read();
  expect(a.registry_present).toBe(true);
  expect(a.subcommand).toBe("experience.history");
  expect(a.history.experiences).toHaveLength(1);
  expect(a.history.experiences[0].verification).toBe("only-blue");
  expect(a.shared).toBeUndefined();
  const pair = read("--with-shared", "--condition", tag);
  expect(pair.history).toEqual(a.history);
  // This unsubstantiated work-level record has neither a receipt nor
  // two passing sources. The end-to-end harness tests a valid pair.
  expect(pair.shared).toEqual({ experiences: [], truncated: false });
  expect(JSON.stringify(pair)).not.toContain("blue-copy");
  expect(read("--ceiling", "personal").history.experiences).toEqual([]);
  expect(read("--with-shared", "--ceiling", "public").shared.experiences).toEqual([]);
  expect(read("--condition", "simkey" + "4".repeat(24)).history.experiences).toEqual([]);
}, 60_000);

test("piped verification is bounded, explicit and limited to evidence writes", () => {
  const { env, vault } = tempVault();
  const pipe = (input: string | Buffer, ...args: string[]) => Bun.spawnSync({
    cmd: [process.execPath, import.meta.dir + "/../src/main.ts", "memt", "engram", ...args,
      "--verification-stdin", "--json", "--vault", vault],
    env: { ...env, PATH: process.env.PATH },
    stdin: typeof input === "string" ? Buffer.from(input) : input, stdout: "pipe", stderr: "pipe", timeout: 90_000,
  });
  const add = ["add", "--domain", "catalog", "--condition", "cold", "--recommendation", "inspect"];
  const note = "synthetic input over a pipe";
  const invalid = Buffer.from([0x41, 0xff, 0x42]);
  for (const [value, args] of [[note, [...add, "--verification", "both"]], ["", add],
      ["x".repeat(32_769), add], [invalid, add], [Buffer.from([0xe2, 0x82]), add], [note, ["list"]]] as const) {
    const bad = pipe(value, ...args);
    expect(bad.exitCode).toBe(2);
    expect(bad.stdout.length).toBe(0);
    expect(bad.stderr.toString()).not.toContain(note);
  }
  expect(existsSync(defaultMemtRegistryPath(vault))).toBe(false);
  const a = pipe(note, ...add);
  expect(a.exitCode, a.stderr.toString()).toBe(0);
  const record = JSON.parse(a.stdout.toString()).data.experience;
  expect(record.verification).toBe(note);
  const bad = pipe(invalid, "verify", record.id, "--outcome", "observed");
  expect(bad.exitCode).toBe(2);
  expect(bad.stdout.length).toBe(0);
  expect(bad.stderr.toString()).not.toContain("A\ufffdB");
  const db = openMemtRegistryDb(defaultMemtRegistryPath(vault));
  try {
    expect(new ExperienceBank({ db }).getExperience(record.id)?.verification).toBe(note);
  } finally { db.close(); }
  const exact = "\ufffd" + "é".repeat(16_382) + "x";
  expect(Buffer.byteLength(exact)).toBe(32_768);
  const v = pipe(exact, "verify", record.id, "--outcome", "observed");
  expect(v.exitCode, v.stderr.toString()).toBe(0);
  expect(JSON.parse(v.stdout.toString()).data.experience.verification).toBe(exact);
}, 60_000);

test("a managed attempt never defaults to work, and knowing its id alone grants no access", () => {
  const { env } = tempVault();
  const call = (...args: string[]) => runCli(env, "memt", "engram", ...args, "--json");
  const project = ["--domain","harness-sim","--scope-key","sim-blue"];
  const tag = "simhistory simkey"+"1".repeat(24)+" simid"+"2".repeat(24);
  const add = ["add",...project,"--condition",tag,"--recommendation","Experiment evidence",
    "--verification",'{"kind":"attempt","plan":{},"verdict":null}'];
  expect(call(...add).exitCode).not.toBe(0);
  const saved = call(...add,"--sensitivity","private");
  expect(saved.exitCode,saved.stderr).toBe(0);
  const id = JSON.parse(saved.stdout).data.experience.id;
  for (const args of [[],["--domain","harness-sim"],[...project.slice(0,3),"sim-red"]]) {
    expect(call("trace","--id",id,...args).exitCode).not.toBe(0);
    expect(call("used","--ids",id,"--session","trial",...args).exitCode).not.toBe(0);
    expect(call("verify",id,"--outcome","superseded",...args).exitCode).not.toBe(0);
  }
  expect(call("trace","--id",id,...project).exitCode).toBe(0);
  expect(call("used","--ids",id,"--session","trial",...project).exitCode).toBe(0);
  expect(call("verify",id,"--outcome","superseded",...project).exitCode).toBe(0);
  expect(call("trace","--id",id,...project).exitCode).not.toBe(0);
}, 60_000);


test("ledger-held evidence is blocked before CLI ranking, reinforcement and verification", () => {
  const {env,vault} = tempVault();
  const project = ["--domain","harness-sim","--scope-key","sim-blue"];
  const path = defaultMemtRegistryPath(vault);
  const bank = new ExperienceBank({dbPath:path});
  const common = {domain:"harness-sim",scope_key:"sim-blue",sensitivity:"private" as const};
  let id: string;
  try {
    id = bank.recordExperience({...common,condition:"needle",recommendation:"old procedure",
      verification:"withheld proof",citations:["evt:gone"],confidence:1}).experience.id;
    bank.recordExperience({...common,condition:"needle independent instructions",recommendation:"valid suggestion",confidence:0.1});
  } finally {bank.close();}
  const db = openLedger(join(vault,".kizuki","kizuki.db"));
  try {
    db.query(`INSERT INTO event_purges (receipt_id,event_id,connector_id,reason,purged_at)
      VALUES ('fixture_receipt','gone','fixture','fixture',datetime('now'))`).run();
  } finally {db.close();}
  const run = (...args:string[])=>runCli(env,"memt","engram",...args,...project,"--json");
  const hit = run("search","needle","--limit","1");
  expect(hit.exitCode,hit.stderr).toBe(0);
  expect(hit.stdout).toContain("valid suggestion");
  for (const result of [run("trace","--id",id),run("verify",id),run("used","--ids",id,"--session","fixture"),
      run("add","--condition","needle","--recommendation","old procedure","--sensitivity","private")]) {
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout+result.stderr).not.toContain("withheld proof");
  }
  const check = new ExperienceBank({dbPath:path});
  try {expect(check.getExperience(id)).toMatchObject({use_count:0,outcome:"observed"});}
  finally {check.close();}
},60_000);

test("receipt-shaped citations are withheld when a live purge has the very same key", () => {
  const { env, vault } = tempVault();
  const reg = defaultMemtRegistryPath(vault);
  const receipts = ["sha256","sim-plan","sim-verdict","sim-evidence","sim-support"]
    .map((prefix,i) => prefix+":"+String(i).repeat(64));
  const bank = new ExperienceBank({dbPath:reg});
  try {
    for (const [i,ref] of receipts.entries()) bank.recordExperience({
      condition:"simhistory simkey"+"1".repeat(24)+" simid"+String(i).repeat(24),
      domain:"harness-sim",scope_key:"sim-blue",sensitivity:"private",
      recommendation:"Experiment evidence",verification:"opaque-"+i,citations:[ref],
    });
  } finally {bank.close();}
  function history() {
    const reply = runCli(env,"memt","engram","history","--domain","harness-sim","--scope-key","sim-blue","--json");
    expect(reply.exitCode,reply.stderr).toBe(0);
    return JSON.parse(reply.stdout).data.history.experiences;
  }
  expect(history()).toHaveLength(receipts.length);
  const db = openLedger(join(vault,".kizuki","kizuki.db"));
  try {
    const remove=db.query("INSERT INTO event_purges (receipt_id,event_id,connector_id,reason,purged_at) VALUES (?,?,'f','withdraw',datetime('now'))");
    for (const [i,key] of receipts.entries()) remove.run("fixture-"+i,key);
  } finally {db.close();}
  expect(history()).toEqual([]);
  const after = openMemtRegistryDb(reg);
  try { expect(after.query("SELECT count(*) AS n FROM experiences").get()).toEqual({n:5}); }
  finally { after.close(); }
},60_000);

test("withdrawn prompts cannot hide a valid first result, surface, or turn into lessons",()=>{
  const {env,vault}=tempVault();
  const path=defaultMemtRegistryPath(vault);
  const registry=openMemtRegistryDb(path);
  const bank = new ExperienceBank({db:registry});
  try {
    for(const flag of [0,1]) {
      const row=bank.recordExperience({domain:"work",scope_key:"general",sensitivity:"private",
        condition:flag?"visible question":"held question",recommendation:"read this source",
        citations:flag?[]:["event:gone"]}).experience;
      registry.query("INSERT INTO engram_questions(id,experience_id,kind,status,asked_at) VALUES (?,?,'lesson','open',?)")
        .run("eq_prompt"+flag,row.id,"2026-03-01T00:00:0"+flag+"Z");
    }
  } finally {registry.close();}
  const ledger=openLedger(join(vault,".kizuki","kizuki.db"));
  try {
    ledger.query("INSERT INTO event_purges(receipt_id,event_id,connector_id,reason,purged_at) VALUES ('q-gone','gone','fixture','held',datetime('now'))").run();
  } finally {ledger.close();}
  const prompts=runCli(env,"memt","questions","--limit","1","--json");
  expect(prompts.exitCode,prompts.stderr).toBe(0);
  expect(JSON.parse(prompts.stdout).data.shown.condition).toBe("visible question");
  const answer=runCli(env,"memt","answer","--question","eq_prompt0","--text","No new lesson may be created from this prompt.","--session","fixture","--json");
  expect(answer.exitCode).not.toBe(0);
  expect(answer.stdout+answer.stderr).not.toContain("held question");
  const after=openMemtRegistryDb(path);
  try {
    expect(after.query("SELECT surfaced_count,status FROM engram_questions WHERE id='eq_prompt0'").get()).toEqual({surfaced_count:0,status:"open"});
    expect(after.query("SELECT count(*) AS n FROM experiences").get()).toEqual({n:2});
  } finally {after.close();}
},60_000);

for(const mode of ["list","pending","recall"]) test("ordinary "+mode+" hides unavailable sources without changing owner history",()=>{
  const {vault,env}=tempVault();
  const reg=defaultMemtRegistryPath(vault);
  const writer=new ExperienceBank({dbPath:reg});
  const base={domain:"ops",scope_key:"alpha",sensitivity:"work" as const};
  const visible=writer.recordExperience({...base,condition:"apricot",recommendation:"read visible receipt",confidence:0.8}).experience;
  const held=writer.recordExperience({...base,condition:"apple",recommendation:"stale receipt",confidence:1,citations:["evt:gone"]}).experience;
  const exp=writer.recordExperience({...base,domain:"harness-sim",scope_key:"sim-one",sensitivity:"private",
    condition:"old fixture",recommendation:"unrelated experiment",citations:["event:gone"]}).experience;
  writer.close();
  const ledger=openLedger(join(vault,".kizuki","kizuki.db"));
  try {
    ledger.query("INSERT INTO event_purges(receipt_id,event_id,connector_id,reason,purged_at) VALUES ('q-gone','gone','fixture','held',datetime('now'))").run();
  } finally {ledger.close();}
  const args=mode==="recall"?["recall","apricot","--no-synthesis"]:["engram","list",...(mode==="pending"?["--uninternalized"]:[])];
  const result=runCli(env,"memt",...args,"--limit","1","--json");
  expect(result.exitCode,result.stderr).toBe(0);
  expect(result.stdout).toContain(visible.id);
  expect(result.stdout).not.toContain("stale receipt");
  const check=new ExperienceBank({dbPath:reg});
  try {
    expect(check.getExperience(held.id)).not.toBeNull();
    expect(check.getExperience(exp.id)).not.toBeNull();
  } finally {check.close();}
},60_000);

for (const json of [true, false]) test("owner retirement confirms inaccessible notes without echoing them " + json, () => {
  const {vault, env} = tempVault();
  const reg = defaultMemtRegistryPath(vault);
  const writer = new ExperienceBank({dbPath:reg});
  const base = {domain:"ops", scope_key:"alpha", sensitivity:"work" as const};
  const held = writer.recordExperience({...base, condition:"stale receipt", recommendation:"retire only",
    verification:"withheld example", confidence:0.73, citations:["evt:gone"]}).experience;
  const visible = writer.recordExperience({...base, condition:"current receipt", recommendation:"normal view"}).experience;
  writer.close();
  const ledger = openLedger(join(vault,".kizuki","kizuki.db"));
  try {
    ledger.query("INSERT INTO event_purges(receipt_id,event_id,connector_id,reason,purged_at) VALUES ('q-gone','gone','fixture','held',datetime('now'))").run();
  } finally { ledger.close(); }
  const retire = (id:string) => runCli(env,"memt","engram","verify",id,"--outcome","superseded",...(json?["--json"]:[]));
  const result = retire(held.id);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain(held.id);
  expect(result.stdout).toContain("superseded");
  expect(result.stdout + result.stderr).not.toContain("withheld example");
  expect(result.stdout + result.stderr).not.toContain("confidence");
  if (json) expect(JSON.parse(result.stdout).data.experience).toEqual({id:held.id,outcome:"superseded"});
  const confirmation = retire(visible.id);
  expect(confirmation.exitCode,confirmation.stderr).toBe(0);
  expect(confirmation.stdout).toContain("confidence");
  const check = new ExperienceBank({dbPath:reg});
  try { expect(check.getExperience(held.id)?.outcome).toBe("superseded"); }
  finally { check.close(); }
},60_000);

test("ordinary recall reads an admitted registry without changing its mode or contents", () => {
  const {vault, env} = tempVault();
  const reg = defaultMemtRegistryPath(vault);
  const writer = new ExperienceBank({dbPath:reg});
  writer.recordExperience({domain:"ops",scope_key:"alpha",sensitivity:"work",condition:"amethyst",recommendation:"local result"});
  writer.close();
  const run = () => runCli(env,"memt","recall","amethyst","--no-synthesis","--json");
  const before = readFileSync(reg);
  const result = run();
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain("local result");
  expect(readFileSync(reg).equals(before)).toBeTrue();
  chmodSync(reg,0o644);
  const refused = run();
  expect(refused.exitCode).not.toBe(0);
  expect(refused.stderr+refused.stdout).not.toContain("local result");
  expect(statSync(reg).mode & 0o777).toBe(0o644);
},60_000);

test("owner retirement preserves malformed citations, withholding from acknowledgement and app list", async () => {
  const {vault, env} = tempVault();
  const host = createAppHost({env, vaultOverride:vault, stdinIsTTY:false,stdoutIsTTY:false,stderrIsTTY:false,out(){},err(){},prompt:async()=>""});
  const read = async () => {
    const result = await host.handle(new Request("http://127.0.0.1/app/v1/memt_experiences", {method:"POST",body:"{}"}));
    expect(result.status).toBe(200);
    return (await result.json() as {data:{experiences:unknown[]}}).data.experiences;
  };
  const path = defaultMemtRegistryPath(vault);
  const db = openMemtRegistryDb(path);
  try {
    const bank = new ExperienceBank({db});
    const note = bank.recordExperience({domain:"ops",scope_key:"alpha",sensitivity:"work",condition:"amethyst",recommendation:"withheld example"}).experience;
    db.query("UPDATE experiences SET citations_json = '[42]' WHERE id = ?").run(note.id);
    expect(await read()).toHaveLength(0);
    const retire = runCli(env,"memt","engram","verify",note.id,"--outcome","superseded","--json");
    expect(retire.exitCode,retire.stderr).toBe(0);
    const ack = JSON.parse(retire.stdout).data.experience;
    const listed = await read();
    const stored = db.query<{citations_json:string},[string]>("SELECT citations_json FROM experiences WHERE id=?").get(note.id);
    expect(ack).toEqual({id:note.id,outcome:"superseded"});
    expect(stored?.citations_json).toBe("[42]");
    expect(listed).toHaveLength(0);
  } finally {db.close();await host.close();}
},60_000);

test("inaccessible support permits shared lesson retirement with ID and outcome only", () => {
  const {vault,env} = tempVault();
  const db = openMemtRegistryDb(defaultMemtRegistryPath(vault));
  const bank = new ExperienceBank({db});
  const domain="harness-sim",scopeKey="sim-harnesses",project="alpha",problem="catalog";
  const tag=(s:string)=>sha256Hex(s).slice(0,24);
  const pre="simhistory simkey"+tag(problem)+" simid";
  try {
    const ids = [1,2].map(round => {
      const plan={problem,round,candidate:"index",diagnosis:"One catalog is missing the entry",edit:"Create a single entry",
        why:"All clients can read the central entry",files:["skills.json"],model:"v1",harness:"local",benchmark:"native-v1",baseline:{bounded:true,visible:false},predicted:["visible"]};
      const initial={kind:"attempt",plan,verdict:null};
      const key=tag([project,problem,round,plan.candidate].join(":"));
      const results={bounded:true,visible:true};
      const receipt=sha256Hex(JSON.stringify(results));
      const verdict={results,receipt,proof:sha256Hex("fixture-"+round),fixed:["visible"],missed:[],regressions:[],passed:2,total:2,retained:true};
      bank.recordExperience({domain,scope_key:"sim-"+project,sensitivity:"private",outcome:"observed",condition:pre+key,recommendation:"Experiment evidence",
        verification:JSON.stringify({...initial,verdict}),citations:["sha256:"+sha256Hex(JSON.stringify(initial)),"sha256:"+receipt,...(round===1?["event:missing"]:[])]});
      return key;
    }).sort();
    const lesson={problem,context:"When several tools share skills",guidance:"Try one catalog entry",check:"Read the entry from each client"};
    const body=JSON.stringify({kind:"shared",lesson,sources:ids});
    const summary=bank.recordExperience({domain,scope_key:scopeKey,sensitivity:"work",outcome:"verified",condition:pre+tag("shared:"+ids.join(":")),
      recommendation:"Experiment evidence",verification:body,citations:["sha256:"+sha256Hex(body)]}).experience;
    expect(bank.experimentHistory({scopeKey,sensitivityCeiling:"work"}).experiences.length).toBe(1);
    const scope=["--domain",domain,"--scope-key",scopeKey,"--ceiling","work","--json"];
    const read=runCli(env,"memt","engram","history",...scope);
    expect(read.exitCode,read.stderr).toBe(0);
    expect(JSON.parse(read.stdout).data.history.experiences).toHaveLength(0);
    const retire = runCli(env,"memt","engram","verify",summary.id,"--outcome","superseded",...scope);
    expect(retire.exitCode,retire.stderr).toBe(0);
    const ack=JSON.parse(retire.stdout).data.experience;

    expect(ack).toEqual({id:summary.id,outcome:"superseded"});
  } finally {db.close();}
},60_000);
