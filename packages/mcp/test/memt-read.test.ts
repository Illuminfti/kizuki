import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { accept, setGrant, revokeAgent } from "@kizuki/core";
import { openLedger } from "@kizuki/core/testing";
import { createMemtBridge } from "../src/memt";
import { ExperienceBank, MemtEngine, defaultMemtRegistryPath, buildMinimalSafetensorsBuffer, type MemTClient } from "@kizuki/memt";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server";
import { call, connectClient, errorOf } from "./client";
import { mcpFixture, type McpFixture } from "./helpers";

let fixture: McpFixture | undefined;
const clients: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of clients.splice(0)) await close();
  fixture?.dispose();
  fixture = undefined;
});

const request = { action: "search", query: "needle", domain: "harness-sim", scope_key: "sim-alpha" };
const recall = { query: request.query, domain: request.domain, scope_key: request.scope_key };
function seed(path: string, marker: string) {
  const bank = new ExperienceBank({ dbPath: path });
  try {
    return bank.recordExperience({
      condition: "needle", recommendation: marker, domain: request.domain,
      scope_key: request.scope_key, sensitivity: "private", outcome: "observed",
    }).experience.id;
  } finally { bank.close(); }
}

test("cold health and context use the same configured read-only registry as search", async () => {
  const f = fixture = mcpFixture();
  const registry = join(f.vaultPath, ".kizuki", "alt", "memory.sqlite");
  const config = join(f.vaultPath, ".kizuki", "serve.toml");
  writeFileSync(config, '[memt]\nenabled = true\nregistry_path = ' + JSON.stringify(registry) + '\n');
  const seed = new MemtEngine({ vaultPath: f.vaultPath, env: {} });
  try {
    expect(seed.config.registryPath).toBe(registry);
    seed.experiences.recordExperience({
      domain: "garden", scope_key: "garden", condition: "daffodil", recommendation: "record daffodil",
      outcome: "verified", confidence: 0.96, sensitivity: "work", citations: ["test:flower"],
    });
  } finally { await seed.close(); }
  const client = await connectClient(f.agent("reader-private"), clients);
  const ask = async (name: string, args: Record<string, unknown> = {}) => {
    const reply = await call(client, name, args);
    return reply.structuredContent ?? JSON.parse(reply.content[0]!.text);
  };
  const writer = new Database(registry, { readwrite: true });
  const results: unknown[] = [];
  try {
    // No writer upgrade, even when the first two requests are health and packet.
    writer.run("BEGIN IMMEDIATE");
    for (let i = 0; i < 2; i++) {
      const health = await ask("system_health");
      const packet = await ask("context_packet", { query: "daffodil", purpose: "session", budget_tokens: 2000 });
      const search = await ask("memt_experience", { action: "search", query: "daffodil" });
      results.push([health.data?.memt?.experience_count, JSON.stringify(packet).includes("record daffodil"), search.hits?.length]);
    }
  } finally {
    if (writer.inTransaction) writer.run("ROLLBACK");
    writer.close();
  }
  expect(results).toEqual([[1, true, 1], [1, true, 1]]);
  expect(existsSync(defaultMemtRegistryPath(f.vaultPath))).toBe(false);
  renameSync(registry, registry + ".retired");
  expect((await ask("system_health")).data.memt.experience_count).toBe(0);
  expect(existsSync(registry)).toBe(false);
}, 30_000);

for (const tool of ["context_packet", "memt_experience"] as const) {
  for (const change of ["configuration", "withdrawal", "retirement"] as const) {
    test(tool + " rechecks a cold projection after " + change, async () => {
      const f = fixture = mcpFixture();
      const writer = openLedger(join(f.vaultPath, ".kizuki/kizuki.db"));
      const select = (name: string) => writeFileSync(join(f.vaultPath, ".kizuki/serve.toml"),
        '[memt]\nenabled = true\nregistry_path = ' + JSON.stringify(join(f.vaultPath, ".kizuki", name, "registry.sqlite")) + '\n');
      const original = ExperienceBank.prototype.searchExperiences;
      try {
        select("replacement");
        await new MemtEngine({ vaultPath: f.vaultPath, env: {} }).close();
        select("garden");
        const seed = new MemtEngine({ vaultPath: f.vaultPath, env: {} });
        try {
          seed.experiences.recordExperience({
            domain: "garden", scope_key: "garden", condition: "daffodil", recommendation: "record daffodil",
            outcome: "verified", confidence: 0.96, sensitivity: "work", citations: ["event:" + f.eventId],
          });
        } finally { await seed.close(); }
        const client = await connectClient(f.agent("reader-private"), clients);
        const ask = () => call(client, tool, tool === "context_packet"
          ? { query: "daffodil", purpose: "session", budget_tokens: 2000 } : { action: "search", query: "daffodil" });
        expect(JSON.stringify(await ask())).toContain("record daffodil");
        let ran = false;
        ExperienceBank.prototype.searchExperiences = function(...args) {
          const hits = original.apply(this, args);
          if (!ran) {
            if (change === "configuration") select("replacement");
            else if (change === "retirement") {
              const db = new Database(join(f.vaultPath, ".kizuki/garden/registry.sqlite"), { readwrite: true });
              try {
                const result = db.query("UPDATE experiences SET outcome = 'superseded' WHERE domain = 'garden'").run();
                if (result.changes !== 1) throw new Error("failed to retire fixture");
              } finally { db.close(); }
            } else if (accept(writer, {
              schema: "kizuki.event/v1", connector_id: "fixture", source_record_id: "rec-public", kind: "message",
              occurred_at: "2026-02-28T10:00:00Z", observed_at: "2026-03-01T00:00:00Z", text: "the public kettle is on",
              subjects: [{ subject_id: "person:ada", role: "from" }], sensitivity_hint: "public", deleted: true,
              attachments: [], metadata: {},
            }).status !== "stored") throw new Error("failed to withdraw fixture");
            ran = true;
          }
          return hits;
        };
        const during = await ask();
        expect(ran).toBe(true);
        expect(JSON.stringify(during)).not.toContain("record daffodil");
        expect(JSON.stringify(await ask())).not.toContain("record daffodil");
        expect(existsSync(defaultMemtRegistryPath(f.vaultPath))).toBe(false);
      } finally {
        ExperienceBank.prototype.searchExperiences = original;
        writer.close();
      }
    }, 30_000);
  }
}

for (const owner of [false, true]) {
  test("health counts only experiences supported in its ledger snapshot, owner=" + owner, async () => {
    const f = fixture = mcpFixture();
    const writer = openLedger(join(f.vaultPath, ".kizuki/kizuki.db"));
    const engine = new MemtEngine({ vaultPath: f.vaultPath, dbPath: ":memory:", env: {} });
    const server = createServer(owner ? f.owner() : f.agent("reader-private"), { memtEngine: engine });
    const client = new Client({ name: "memt-health", version: "0" });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([client.connect(local), server.connect(remote)]);
      await client.listTools();
      engine.experiences.recordExperience({
        domain: "garden", scope_key: "garden", condition: "violet", recommendation: "old violet procedure",
        sensitivity: "private", outcome: "observed", citations: ["event:" + f.eventId],
      });
      const read = async () => {
        const reply = await call(client, "system_health", owner ? { response_contract: "kizuki.envelope/v2" } : {});
        expect(reply.isError).toBeUndefined();
        expect(JSON.stringify(reply)).not.toContain("old violet procedure");
        const { data } = reply.structuredContent ?? JSON.parse(reply.content[0]!.text);
        return { events: data.counts.events as number, count: data.memt.experience_count as number, status: data.memt.status as string };
      };
      const before = await read();
      expect(before.count).toBe(1);
      const bank = engine.experiences;
      const count = bank.countExperiences.bind(bank);
      let committed = false;
      writer.exec("PRAGMA busy_timeout=0");
      bank.countExperiences = (opts) => {
        bank.countExperiences = count;
        const result = count(opts);
        // Same event, now tombstoned, after the memory projection has read it.
        committed = accept(writer, {
          schema: "kizuki.event/v1", connector_id: "fixture", source_record_id: "rec-public", kind: "message",
          occurred_at: "2026-02-28T10:00:00Z", observed_at: "2026-03-01T00:00:00Z", text: "the public kettle is on",
          subjects: [{ subject_id: "person:ada", role: "from" }], sensitivity_hint: "public", deleted: true,
          attachments: [], metadata: {},
        }).status === "stored";
        return result;
      };
      const during = await read();
      const after = await read();
      expect(committed).toBe(true);
      expect(after).toEqual({ events: before.events + (owner ? 1 : -1), count: 0, status: "ready" });
      expect(during).toEqual(after);
      const audits = f.db.query("SELECT COUNT(*) AS n, sum(served='[ ]') AS pending FROM agent_audit WHERE tool='system_health'").get();
      expect(audits).toEqual({ n: 3, pending: 0 });
    } finally {
      await client.close();
      await server.close();
      await engine.close();
      writer.close();
    }
  }, 30_000);
}

async function setup() {
  const f = fixture = mcpFixture();
  const client = await connectClient(f.agent("reader-private"), clients);
  const search = async () => {
    const reply = await call(client, "memt_experience", request);
    expect(reply.isError).toBeUndefined();
    return JSON.parse(reply.content[0]!.text).hits.map((h: { experience: { recommendation: string } }) =>
      h.experience.recommendation);
  };
  return { f, client, search, path: defaultMemtRegistryPath(f.vaultPath) };
}

test("search of an empty vault neither creates a registry nor caches absence", async () => {
  const { search, path } = await setup();
  expect(existsSync(path)).toBe(false);
  expect(await search()).toEqual([]);
  expect(existsSync(path)).toBe(false);
  seed(path, "newly inserted");
  expect(await search()).toEqual(["newly inserted"]);
});

test("experiment recall and search reject aliases before opening the registry", async () => {
  const { client, path } = await setup();
  for (const domain of ["Harness-Sim", " harness-sim "]) {
    for (const tool of ["memt_recall", "memt_experience"]) {
      const args = tool === "memt_recall" ? recall : request;
      const denied = await call(client, tool, { ...args, domain });
      expect(errorOf(denied).error).toBe("invalid_arguments");
      expect(existsSync(path)).toBeFalse();
    }
  }
});

test("experiment recall and search use an injected memory bank without opening a disk registry", async () => {
  const f = fixture = mcpFixture();
  const memtEngine = new MemtEngine({ vaultPath: f.vaultPath, dbPath: ":memory:", env: {} });
  const server = createServer(f.agent("reader-private"), { memtEngine });
  const client = new Client({ name: "memt-reader-test", version: "0" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  try {
    const id = memtEngine.experiences.recordExperience({
      domain: request.domain, scope_key: request.scope_key, sensitivity: "private",
      condition: request.query, recommendation: "injected evidence",
    }).experience.id;
    await Promise.all([client.connect(local), server.connect(remote)]);
    await client.listTools();
    const direct = await call(client, "memt_experience", request);
    expect(direct.isError).toBeUndefined();
    expect(JSON.parse(direct.content[0]!.text).hits[0].experience.id).toBe(id);
    const hybrid = await call(client, "memt_recall", recall);
    expect(hybrid.isError).toBeUndefined();
    expect(JSON.parse(hybrid.content[0]!.text).items[0].engram_id).toBe(id);
    expect(existsSync(defaultMemtRegistryPath(f.vaultPath))).toBeFalse();
  } finally {
    await client.close();
    await server.close();
    await memtEngine.close();
  }
});

test("experiment recall does not initialize a registry or combine collaboration with project history", async () => {
  const { client, path } = await setup();
  const mixed = await call(client, "memt_recall", { ...recall, person: "person:ada", include_collaboration_slice: true });
  expect(errorOf(mixed).error).toBe("invalid_arguments");
  expect(existsSync(path)).toBeFalse();
  const empty = await call(client, "memt_recall", recall);
  expect(empty.isError).toBeUndefined();
  expect(JSON.parse(empty.content[0]!.text).counts.experience).toBe(0);
  expect(existsSync(path)).toBeFalse();
  seed(path, "late arrival");
  expect(JSON.stringify(await call(client, "memt_recall", recall))).toContain("late arrival");
});

test("experiment recall withholds purged evidence without deleting it on a read", async () => {
  const { client, path, f, search } = await setup();
  const bank = new ExperienceBank({ dbPath: path });
  try {
    const { id } = bank.recordExperience({
      domain: request.domain, scope_key: request.scope_key, sensitivity: "private",
      condition: "needle", recommendation: "withdrawn evidence", citations: ["event:" + f.eventId],
    }).experience;
    expect(await search()).toEqual(["withdrawn evidence"]);
    f.db.query(`INSERT INTO event_purges (receipt_id, event_id, connector_id, reason, purged_at)
      VALUES ('fixture_receipt', ?, 'fixture', 'fixture', datetime('now'))`).run(f.eventId);
    const reply = await call(client, "memt_recall", recall);
    expect(reply.isError).toBeUndefined();
    expect(JSON.stringify(reply)).not.toContain("withdrawn evidence");
    expect(await search()).toEqual([]);
    expect(bank.getExperience(id)).not.toBeNull();
  } finally { bank.close(); }
});

for (const withdraw of [false, true]) test("shared guidance hides keys and respects withdrawn support: " + withdraw, async () => {
  const { client, path, f } = await setup();
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const tag = (s: string) => hash(s).slice(0, 24);
  const problem = "fixtures";
  const condition = (key: string) => "simhistory simkey" + tag(problem) + " simid" + key;
  const domain = request.domain;
  const scope_key = "sim-harnesses";
  const recommendation = "Experiment evidence";
  const bank = new ExperienceBank({ dbPath: path });
  let id: string;
  let sources: string[];
  try {
    const pair = [1, 2].map(round => {
      const key = tag("alpha:" + problem + ":" + round + ":index");
      const plan = {
        problem, round, candidate: "index", diagnosis: "private diagnosis", edit: "add index",
        why: "fewer calls", files: ["sample.rs"], model: "fixture", harness: "fixture",
        benchmark: "same", baseline: { correct: false }, predicted: ["correct"],
      };
      const initial = { kind: "attempt", plan, verdict: null };
      const start = hash(JSON.stringify(initial));
      const results = { correct: true };
      const receipt = hash(JSON.stringify(results));
      const verdict = {
        results, receipt, proof: hash("proof-" + round), fixed: ["correct"],
        missed: [], regressions: [], passed: 1, total: 1, retained: true,
      };
      const verification = JSON.stringify({ ...initial, verdict });
      const digest = hash(verification);
      const source = bank.recordExperience({
        domain, scope_key: "sim-alpha", sensitivity: "private", outcome: "observed",
        condition: condition(key), recommendation, verification,
        citations: ["sha256:" + start, "sha256:" + receipt, "sim-plan:" + start, "sim-verdict:" + digest,
          ...(withdraw && round === 1 ? ["evt:" + f.eventId] : [])],
      });
      return { key, support: [source.experience.id, digest] };
    }).sort((a, b) => a.key.localeCompare(b.key));
    sources = pair.map(row => row.key);
    const lesson = { problem, context: "repeated action", guidance: "verify", check: "read the receipt" };
    const verification = JSON.stringify({ kind: "shared", lesson, sources });
    const digest = hash(verification);
    const seal = hash(JSON.stringify(["sim-support-v1", digest, pair.map(row => row.support)]));
    id = bank.recordExperience({
      domain, scope_key, sensitivity: "work", outcome: "verified", recommendation,
      condition: condition(tag("shared:" + sources.join(":"))), verification,
      citations: ["sha256:" + digest, "sim-support:" + seal],
    }).experience.id;
    const owner = bank.experimentHistory({ scopeKey: scope_key, sensitivityCeiling: "private" });
    expect(owner.experiences[0]?.verification).toBe(verification);
  } finally { bank.close(); }
  const shared = { domain, scope_key, query: "simhistory" };
  const read = () => Promise.all([
    call(client, "memt_experience", { ...shared, action: "search" }),
    call(client, "memt_recall", shared),
  ]);
  const before = await read();
  if (withdraw) {
    for (const reply of before) expect(JSON.stringify(reply)).toContain("repeated action");
    f.db.query(`INSERT INTO event_purges (receipt_id, event_id, connector_id, reason, purged_at)
      VALUES ('fixture_receipt', ?, 'fixture', 'fixture', datetime('now'))`).run(f.eventId);
    for (const ceiling of ["private","personal"] as const) {
      setGrant(f.db, "reader-private", { ceiling, tools: ["search", "context_packet", "propose"] });
      for (const reply of await read()) {
        expect(reply.isError).toBeUndefined();
        expect(JSON.stringify(reply)).not.toContain("repeated action");
      }
      const trace = await call(client, "memt_experience", { action: "trace", domain, scope_key, id });
      expect(errorOf(trace).error).toBe("not_found");
    }
    return;
  }
  const retired = await call(client, "memt_experience", { action: "verify", domain, scope_key, id, outcome: "superseded" });
  for (const reply of [...before, retired]) {
    expect(reply.isError).toBeUndefined();
    const wire = JSON.stringify(reply);
    expect(wire).toContain("repeated action");
    expect(wire).not.toContain("sim-support:");
    for (const key of sources) expect(wire).not.toContain(key);
  }
  for (const reply of await read()) {
    expect(reply.isError).toBeUndefined();
    expect(JSON.stringify(reply)).not.toContain("repeated action");
  }
});

test("experiment recall reopens the current registry, preserving trace, grant and custody", async () => {
  const { client, path, f } = await setup();
  const read = async () => {
    const reply = await call(client, "memt_recall", recall);
    expect(reply.isError).toBeUndefined();
    return JSON.parse(reply.content[0]!.text);
  };
  const id = seed(path, "old marker");
  const result = await read();
  expect(result.synthesis).toBeNull();
  expect(result.items[0].engram_id).toBe(id);
  expect(result.items[0].trace).toBeDefined();
  expect(result.items[0].trust_tag).toBe("untrusted_captured_text");
  renameSync(dirname(path), dirname(path) + ".retired");
  const replacement = seed(path, "replacement marker");
  expect((await read()).items[0].engram_id).toBe(replacement);
  setGrant(f.db, "reader-private", { ceiling: "personal", tools: ["search", "context_packet"] });
  expect((await read()).counts.experience).toBe(0);
  setGrant(f.db, "reader-private", { ceiling: "private", tools: ["search", "context_packet"] });
  chmodSync(path, 0o644);
  const denied = await call(client, "memt_recall", recall);
  expect(denied.isError).toBeTrue();
  expect(JSON.stringify(denied)).not.toContain("replacement marker");
  expect(statSync(path).mode & 0o777).toBe(0o644);
  chmodSync(path, 0o600);
  linkSync(path, path + ".alias");
  expect((await call(client, "memt_recall", recall)).isError).toBeTrue();
  unlinkSync(path + ".alias");
  expect((await read()).items[0].engram_id).toBe(replacement);
  for (const body of ["", "damaged registry"]) {
    writeFileSync(path, body);
    expect((await call(client, "memt_recall", recall)).isError).toBeTrue();
    expect(readFileSync(path, "utf8")).toBe(body);
  }
});

test("first search during a WAL write sees committed state, then sees withdrawal", async () => {
  const { search, path } = await setup();
  const id = seed(path, "visible before withdrawal");
  const writer = new Database(path);
  try {
    const version = () => writer.query("PRAGMA data_version").get();
    const before = version();
    writer.exec("BEGIN IMMEDIATE");
    writer.query("UPDATE experiences SET outcome = 'superseded' WHERE id = ?").run(id);
    expect(await search()).toEqual(["visible before withdrawal"]);
    writer.exec("COMMIT");
    expect(await search()).toEqual([]);
    expect(version()).toEqual(before);
  } finally {
    if (writer.inTransaction) writer.exec("ROLLBACK");
    writer.close();
  }
}, 15_000);

test("search reopens a replaced registry and rechecks the grant on the same connection", async () => {
  const { search, path, f, client } = await setup();
  seed(path, "before");
  expect(await search()).toEqual(["before"]);
  renameSync(dirname(path), dirname(path) + ".retired");
  seed(path, "replacement-private-z9");
  expect(await search()).toEqual(["replacement-private-z9"]);
  setGrant(f.db, "reader-private", { ceiling: "personal", tools: ["search", "context_packet"] });
  expect(await search()).toEqual([]);
  setGrant(f.db, "reader-private", { ceiling: "private", tools: ["search"] });
  const denied = await call(client, "memt_experience", request);
  expect(denied.isError).toBe(true);
  expect(errorOf(denied).error).toBe("tool_not_granted");
  expect(JSON.stringify(denied)).not.toContain("replacement-private-z9");
  revokeAgent(f.db, "reader-private");
  const revoked = await call(client, "memt_experience", request);
  expect(revoked.isError).toBe(true);
  expect(errorOf(revoked).error).toBe("unknown_agent");
});

test("a session with an open mutation engine refuses split reads and writes after replacement", async () => {
  const { client, path } = await setup();
  const id = seed(path, "old-private-name");
  const opened = await call(client, "memt_experience", { action: "trace", id, domain: request.domain, scope_key: request.scope_key });
  expect(opened.isError).toBeUndefined();
  renameSync(dirname(path), dirname(path) + ".retired");
  seed(path, "new-private-name");
  const hybrid = await call(client, "memt_recall", recall);
  expect(errorOf(hybrid).error).toBe("held");
  expect(JSON.stringify(hybrid)).not.toContain("private-name");
  for (const args of [request, { action: "trace", id }, { action: "verify", id, outcome: "verified" }]) {
    const result = await call(client, "memt_experience", args);
    expect(result.isError).toBe(true);
    expect(errorOf(result).error).toBe("held");
    expect(JSON.stringify(result)).not.toContain("private-name");
  }
});

test("each fresh search checks the current file, including mode and aliases", async () => {
  const { client, path, search } = await setup();
  const marker = "protected-registry-sentinel";
  seed(path, marker);
  expect(await search()).toEqual([marker]);
  const refused = async () => {
    const reply = await call(client, "memt_experience", request);
    expect(reply.isError).toBe(true);
    expect(JSON.stringify(reply)).not.toContain(marker);
  };
  chmodSync(path, 0o644);
  await refused();
  chmodSync(path, 0o600);
  linkSync(path, path + ".alias");
  await refused();
  unlinkSync(path + ".alias");
  expect(await search()).toEqual([marker]);
});

test("private IDs need the exact project on traces and usage, and current support every time", async () => {
  const f = fixture = mcpFixture();
  const client = await connectClient(f.owner(), clients);
  const path = defaultMemtRegistryPath(f.vaultPath);
  const id = seed(path, "trace-private");
  const trace = (scope: Record<string,string>) => call(client,"memt_experience",{action:"trace",id,...scope});
  const use = (scope: Record<string,string>) => call(client,"memt_experience",{action:"used",ids:[id],...scope});
  const valid = {domain: request.domain,scope_key: request.scope_key};
  for (const scope of [{},{domain:request.domain},{scope_key:request.scope_key},{...valid,scope_key:"sim-other"}]) {
    expect((await trace(scope)).isError).toBeTrue();
    const used = await use(scope);
    expect(used.isError).toBeUndefined();
    expect(JSON.parse(used.content[0]!.text).unknown).toEqual([id]);
  }
  expect((await trace(valid)).isError).toBeUndefined();
  expect(JSON.parse((await use(valid)).content[0]!.text).reinforced).toEqual([id]);
  const writer = new Database(path);
  try { writer.query("UPDATE experiences SET outcome='superseded' WHERE id=?").run(id); }
  finally { writer.close(); }
  expect((await trace(valid)).isError).toBeTrue();
  expect(JSON.parse((await use(valid)).content[0]!.text).unknown).toEqual([id]);
});


async function withheldPair(experimental = true) {
  const { client, path, f } = await setup();
  const where = experimental ? {domain:request.domain,scope_key:request.scope_key} :
    {domain:"workflows",scope_key:"general"};
  const bank = new ExperienceBank({ dbPath:path });
  try {
    const common = {...where, sensitivity:"private" as const};
    const hidden = bank.recordExperience({...common, condition:"needle", recommendation:"old result",
      confidence:1, verification:"withdrawn evidence", citations:["event:" + f.eventId]}).experience;
    const visible = bank.recordExperience({...common, condition:"needle distant unique condition",
      recommendation:"living seed", confidence:0.1}).experience;
    expect(visible.id).not.toBe(hidden.id);
    bank.addLink({sourceId:visible.id, targetId:hidden.id, relation:"supports", formedBy:"fixture"});
    f.db.query(`INSERT INTO event_purges (receipt_id, event_id, connector_id, reason, purged_at)
      VALUES ('fixture_receipt', ?, 'fixture', 'fixture', datetime('now'))`).run(f.eventId);
    return {f,client,path,where,hidden,visible,
      invoke:(a:Record<string,unknown>)=> call(client,"memt_experience",{...where,...a})};
  } finally { bank.close(); }
}

for (const experimental of [true,false]) {
  for (const query of ["needle",""]) {
    test("withdrawn results never fill a one-row page: " + experimental + "/" + query, async () => {
      const {invoke} = await withheldPair(experimental);
      const answer = await invoke({action:"search",query,limit:1});
      expect(answer.isError).toBeUndefined();
      expect(JSON.stringify(answer)).not.toContain("withdrawn evidence");
      expect(JSON.parse(answer.content[0]!.text).hits[0]?.experience.recommendation).toBe("living seed");
    });
  }
  test("a denied seed cannot suppress or activate recall: " + experimental, async () => {
    const {client,where} = await withheldPair(experimental);
    const answer = await call(client,"memt_recall",{...where,query:"needle",limit:1});
    expect(answer.isError).toBeUndefined();
    expect(JSON.stringify(answer)).toContain("living seed");
    expect(JSON.stringify(answer)).not.toContain("withdrawn evidence");
  });
}

for (const action of ["trace", "used", "verify", "record", "standing", "link"] as const) {
  test("withheld evidence stays outside " + action + " and neither endpoint changes", async () => {
    const {path,invoke,hidden,visible} = await withheldPair();
    const id = hidden.id;
    const extra = action==="record" ? {condition:hidden.condition,recommendation:hidden.recommendation,sensitivity:"private"} :
      action==="used" ? {ids:[id]} : action==="link" ? {source:visible.id,target:id,relation:"contradicts"} :
      action==="standing" ? {id,standing:true} : {id};
    const result = await invoke({action,...extra});
    expect(JSON.stringify(result)).not.toContain(hidden.verification);
    if (action==="used") expect(JSON.parse(result.content[0]!.text).unknown).toEqual([id]);
    else expect(result.isError).toBe(true);
    const trace = await invoke({action:"trace",id:visible.id});
    expect(trace.isError).toBeUndefined();
    expect(JSON.parse(trace.content[0]!.text).links).toHaveLength(0);
    const db = new ExperienceBank({dbPath:path});
    try {
      expect(db.getExperience(id)).toMatchObject({outcome:hidden.outcome,use_count:hidden.use_count,verification:hidden.verification});
    } finally {db.close();}
  });
}

test("a proposal alone cannot read back existing content", async () => {
  const {f,invoke,visible} = await withheldPair();
  setGrant(f.db,"reader-private",{ceiling:"private",tools:["propose"]});
  for (const input of [
    {action:"verify",id:visible.id},
    {action:"record",condition:visible.condition,recommendation:visible.recommendation,sensitivity:"private"},
  ]) expect(errorOf(await invoke(input)).error).toBe("tool_not_granted");
});

test("restricted principals cannot promote uncited material or add withheld references", async () => {
  const {f,invoke,visible} = await withheldPair();
  const update = await invoke({action:"verify",id:visible.id,citations:["evt:"+f.eventId]});
  expect(update.isError).toBeTrue();
  setGrant(f.db,"reader-private",{ceiling:"private",tools:["search","context_packet","propose"],subjects:[]});
  for (const input of [
    {action:"verify",id:visible.id},
    {action:"trace",id:visible.id},
    {action:"record",condition:"new",recommendation:"uncited",sensitivity:"private"},
  ]) expect((await invoke(input)).isError).toBeTrue();
  const result = await invoke({action:"search",query:"needle"});
  expect(JSON.parse(result.content[0]!.text).hits).toEqual([]);
});

test("a cold reader cannot publish across a snapshot directory change", async () => {
  const { f, client, path } = await setup();
  const bank = new ExperienceBank({ dbPath: path });
  try {
    bank.recordExperience({
      domain: "ordinary", scope_key: "ops", sensitivity: "private",
      condition: "needle", recommendation: "withdrawn amber", citations:["receipt:amber"],
    });
  } finally { bank.close(); }
  const ask = () => call(client, "memt_recall", { query: "needle", domain: "ordinary", include_synthesis: false });
  expect(JSON.stringify(await ask())).toContain("withdrawn amber");
  const original = MemtEngine.prototype.recall;
  let changed = false;
  try {
    MemtEngine.prototype.recall = async function(input) {
      const result = await original.call(this, input);
      writeFileSync(join(f.vaultPath, ".kizuki", "serve.toml"),
        "[memt]\nsnapshot_dir = " + JSON.stringify(join(f.vaultPath, "next")) + "\n");
      changed = true;
      return result;
    };
    const response = await ask();
    expect(changed).toBe(true);
    expect(JSON.stringify(response)).not.toContain("withdrawn amber");
    expect(errorOf(response).error).toBe("held");
  } finally { MemtEngine.prototype.recall = original; }
  expect(JSON.stringify(await ask())).toContain("withdrawn amber");
});

for (const action of ["grant", "ledger", "registry"] as const) test("suspended recall rechecks " + action + " before returning", async () => {
  const f = fixture = mcpFixture();
  const memtEngine = new MemtEngine({ vaultPath: f.vaultPath, dbPath: ":memory:", env: {} });
  const server = createServer(f.agent("reader-private"), { memtEngine });
  const client = new Client({ name: "memt-refresh-test", version: "0" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  try {
    memtEngine.experiences.recordExperience({
      domain: "ordinary", scope_key: "ops", sensitivity: "private",
      condition: "needle", recommendation: "withdrawn amber", citations:["receipt:amber"],
    });
    let suspended = false;
    const run = memtEngine.recall.bind(memtEngine);
    memtEngine.recall = async input => {
      const result = await run(input);
      if (suspended) {
        if (action === "grant") setGrant(f.db,"reader-private",{ceiling:"private",tools:["search","context_packet"]});
        else if (action === "ledger") f.db.query(
          "INSERT INTO event_purges(receipt_id,event_id,connector_id,reason,purged_at) VALUES ('q-gone','receipt:amber','fixture','held',datetime('now'))",
        ).run();
        else memtEngine.experiences.purgeBySourceRefs(["receipt:amber"]);
      }
      return result;
    };
    await Promise.all([client.connect(local), server.connect(remote)]);
    await client.listTools();
    const ask = () => call(client, "memt_recall", { query: "needle", domain: "ordinary", include_synthesis: false });
    expect(JSON.stringify(await ask())).toContain("withdrawn amber");
    suspended = true;
    const answer = await ask();
    expect(JSON.stringify(answer)).not.toContain("withdrawn amber");
    expect(errorOf(answer).error).toBe("held");
  } finally {
    await client.close();
    await server.close();
    await memtEngine.close();
  }
});

test("plain MCP recall makes no registry and does not change file permissions", async () => {
  const {client,path} = await setup();
  const ask = () => call(client,"memt_recall",{query:"amethyst",include_synthesis:false});
  expect((await ask()).isError).toBeUndefined();
  expect(existsSync(path)).toBeFalse();
  const owner = new ExperienceBank({dbPath:path});
  owner.recordExperience({domain:"ops",scope_key:"alpha",sensitivity:"work",condition:"amethyst",recommendation:"local result"});
  owner.close();
  const before = readFileSync(path);
  const result = await ask();
  expect(JSON.stringify(result)).toContain("local result");
  expect(readFileSync(path).equals(before)).toBeTrue();
  chmodSync(path,0o644);
  const refused = await ask();
  expect(refused.isError).toBeTrue();
  expect(JSON.stringify(refused)).not.toContain("local result");
  expect(statSync(path).mode & 0o777).toBe(0o644);
});

test("snapshot checks and model inputs honor source withdrawal before maintenance", async () => {
  const f = fixture = mcpFixture();
  const identity = { config_sha256:"a".repeat(64) };
  const presented: string[] = [];
  const client = {
    getCapabilities: async () => ({ epoch:"e" }), getIdentity: async () => identity,
    createSession: async () => ({
      isClosed:false, lease:{}, epoch:"e", identity, capabilities:{epoch:"e"},
      async ingestDocument(doc:string) { presented.push(doc); return {epoch:"e",tokensCommitted:100}; },
      async saveSnapshot({path,name}:{path:string;name:string}) {
        writeFileSync(path,buildMinimalSafetensorsBuffer({identity:identity.config_sha256}));
        return {snapshotName:name,snapshotPath:path};
      },
      async close() { this.isClosed = true; },
    }),
  };
  const engine = new MemtEngine({vaultPath:f.vaultPath,env:{},client:client as unknown as MemTClient});
  const bridge = createMemtBridge(f.agent("reader-private"),engine);
  try {
    const note = {scope_key:"routine",sensitivity:"work" as const,condition:"amethyst",recommendation:"old procedure",citations:["event:"+f.eventId]};
    engine.experiences.recordExperience({...note,domain:"before"});
    engine.experiences.recordExperience({...note,domain:"after"});
    const save = (domain:string) => bridge.handleSnapshot({action:"sync",domain,sensitivity:"work"});
    const check = () => bridge.handleSnapshot({action:"check",partition_key:"before"});
    const original = await save("before");
    expect(original.internalized).toBeTrue();
    expect((await check()).loadable).toBeTrue();
    const path = join(engine.config.snapshotDir,engine.snapshots.getSnapshot("before")!.snapshot_name);
    writeFileSync(path,buildMinimalSafetensorsBuffer({identity:identity.config_sha256, extraMetadata:{changed:"yes"}}));
    expect((await check()).loadable).toBeFalse();
    writeFileSync(path,buildMinimalSafetensorsBuffer({identity:identity.config_sha256}));
    expect((await check()).loadable).toBeTrue();
    expect(presented.join(" ")).toContain("old procedure");
    f.db.query("INSERT INTO event_purges (receipt_id,event_id,connector_id,reason,purged_at) VALUES ('purge',?,'fixture','fixture',datetime('now'))").run(f.eventId);
    expect((await check()).loadable).toBeFalse();
    presented.length = 0;
    expect((await save("after")).internalized).toBeFalse();
    expect(presented).toEqual([]);
  } finally { await bridge.close(); await engine.close(); }
});
