import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { collectCanonSummaries, createEngramEvidenceAuthorizer } from "@kizuki/core/internal";
import { MemtEngine, buildMinimalSafetensorsBuffer, type MemTClient } from "@kizuki/memt";
import { serveFixture } from "../../core/test/serving/helpers";
import { createServer } from "../src/server";
import { call } from "./client";

const identity = { config_sha256: "a".repeat(64) };
const phrase = "Ada keeps the kettle warm";
const epoch = "synthetic";
function model() {
  let trained = "";
  return {
    async getCapabilities() { return { epoch }; },
    async getIdentity() { return identity; },
    async createSession() {
      const session = crypto.randomUUID();
      return {
        sessionId: session, lease: "fixture", isClosed: false, identity, epoch, capabilities: { epoch },
        async ingestDocument(doc: string) { trained += doc; return { session, epoch, tokensCommitted: 64 }; },
        async saveSnapshot({ path, name }: { path: string; name: string }) {
          writeFileSync(path, buildMinimalSafetensorsBuffer({ identity: identity.config_sha256 }));
          return { session, epoch, snapshotName: name, snapshotPath: path };
        },
        async loadSnapshot({ path, name }: { path: string; name: string }) {
          return { session, epoch, snapshotName: name, snapshotPath: path };
        },
        async query() { return { text: trained }; },
        async close() { this.isClosed = true; },
      };
    },
  } as unknown as MemTClient;
}

async function setup(owner = false, reader = "reader-private") {
  const f = await serveFixture({ held: false });
  const page = join(f.vaultPath, "entities/person-ada.md");
  const original = readFileSync(page, "utf8");
  const edit = () => writeFileSync(page, original + "\nManual edit.\n");
  const engine = new MemtEngine({ vaultPath: f.vaultPath, env: {}, client: model() });
  const server = createServer(owner ? f.owner() : f.agent(reader), { memtEngine: engine });
  const client = new Client({ name: "publication", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const close = async () => {
    try { await client.close(); await server.close(); }
    finally { await engine.close(); f.dispose(); }
  };
  const ask = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await call(client, name, args);
    return result.structuredContent ?? JSON.parse(result.content[0]!.text);
  };
  const recall = (name = "review") => ask("memt_recall", {
    query: "violet", partition_key: name, scope: "ledger", include_synthesis: true,
  });
  const atReturn = (change: () => void) => {
    const run = engine.recall.bind(engine);
    engine.recall = async input => {
      const result = await run(input);
      engine.recall = run;
      change();
      return result;
    };
  };
  try {
    await Promise.all([client.connect(a), server.connect(b)]);
    await client.listTools();
    const canon = collectCanonSummaries(f.owner(), "private");
    expect(canon.summaries.some(s => s.includes(phrase))).toBe(true);
    const save = async () => {
      const result = await engine.internalizePartition({
        partitionKey: "review", domain: "review", sensitivityCeiling: "private", sourceIds: canon.sourceIds, summaryTexts: canon.summaries,
        refreshEvidence: () => createEngramEvidenceAuthorizer({ ...f.owner(), sourcePurpose: "recall" }),
      });
      expect(result.internalized).toBe(true);
      return result.snapshotPath!;
    };
    const record = () => engine.experiences.recordExperience({
      domain: "plain", scope_key: "plain", sensitivity: "private", outcome: "observed",
      condition: "violet", recommendation: "old violet procedure", citations: canon.sourceIds,
    });
    return { ask, close, recall, atReturn, edit, record, save, f, engine };
  } catch (error) { await close(); throw error; }
}

for (const owner of [false, true]) {
  test(`a page withdrawn before recall publication cannot supply an excerpt, owner = ${owner}`, async () => {
    const s = await setup(owner);
    try {
      const read = () => s.ask("memt_recall", { query: "kettle", scope: "canon", include_synthesis: false });
      expect(JSON.stringify(await read())).toContain(phrase);
      s.atReturn(s.edit);
      const during = await read();
      expect(JSON.stringify(during)).not.toContain(phrase);
      expect(during.error).toBeDefined();
      expect(JSON.stringify(await read())).not.toContain(phrase);
    } finally { await s.close(); }
  });
}

for (const field of ["page", "file"] as const) {
  test(`native synthesis requires the same ${field} through publication`, async () => {
    const s = await setup();
    try {
      const path = await s.save();
      const before = await s.recall();
      expect(before.synthesis?.source).toBe("memt-native-gpu");
      expect(before.synthesis?.text).toContain(phrase);
      s.atReturn(field === "page" ? s.edit : () => writeFileSync(path, "retired"));
      const during = await s.recall();
      expect(JSON.stringify(during)).not.toContain(phrase);
      expect(during.error).toBeDefined();
      expect(JSON.stringify(await s.recall())).not.toContain(phrase);
    } finally { await s.close(); }
  });
}

test("local procedure and synthesis expire with their page after the engine returns", async () => {
  const s = await setup();
  try {
    s.record();
    expect((await s.recall("local")).synthesis.text).toContain("old violet procedure");
    s.atReturn(s.edit);
    const during = await s.recall("local");
    expect(JSON.stringify(during)).not.toContain("old violet procedure");
    expect(during.error).toBeDefined();
    expect(JSON.stringify(await s.recall("local"))).not.toContain("old violet procedure");
  } finally { await s.close(); }
});

test("health and status count only experiences currently admitted for this reader", async () => {
  const s = await setup();
  try {
    s.record();
    const counts = async () => [
      (await s.ask("memt_experience", { action: "search", query: "violet" })).hits.length,
      (await s.ask("system_health")).data.memt.experience_count,
      (await s.ask("memt_status")).experience_stats.total,
    ];
    expect(await counts()).toEqual([1, 1, 1]);
    s.edit();
    expect(await counts()).toEqual([0, 0, 0]);
  } finally { await s.close(); }
});

test("status checks a changed grant after awaiting a probe", async () => {
  const s = await setup();
  try {
    const status = s.engine.status.bind(s.engine);
    const { setGrant } = await import("@kizuki/core");
    s.engine.status = async opts => {
      const result = await status(opts);
      setGrant(s.f.db, "reader-private", { tools: ["search"] });
      return result;
    };
    const reply = await s.ask("memt_status", { probe: true });
    expect(reply.error).toBeDefined();
    expect(reply.experience_stats).toBeUndefined();
  } finally { await s.close(); }
});

test("native attribution comes only from trained members even when a newer hit outranks them", async () => {
  const s = await setup(true);
  try {
    const add = (condition: string, citation: string) => s.engine.experiences.recordExperience({
      domain: "review", scope_key: "notes", sensitivity: "private", outcome: "observed",
      condition, recommendation: "Use the " + condition + " route", citations: [citation],
    });
    add("seed", "test:training");
    const trained = await s.engine.internalizePartition({
      partitionKey: "review", domain: "review", sensitivityCeiling: "private", refreshEvidence: () => () => true,
    });
    expect(trained.internalized).toBe(true);
    add("violet", "test:untrained");
    const reply = await s.recall();
    expect(reply.synthesis?.source).toBe("memt-native-gpu");
    expect(reply.synthesis?.text).toContain("seed");
    expect(reply.synthesis?.text).not.toContain("violet");
    expect(reply.synthesis?.citations).toEqual(["test:training"]);
    expect(JSON.stringify(reply.items)).toContain("test:untrained");
  } finally { await s.close(); }
});

test("an open session adopts a new ceiling but refuses a change while recall is pending", async () => {
  const who = "reader-public";
  const s = await setup(false, who);
  try {
    const { setGrant } = await import("@kizuki/core");
    const query = { query: "kettle", scope: "canon", limit: 10 };
    const read = () => s.ask("memt_recall", { ...query, include_synthesis: false });
    const text = "private kettle protocol";
    const baseline = await read();
    expect(baseline.ceiling).toBe("public");
    expect(JSON.stringify(baseline)).not.toContain(text);
    setGrant(s.f.db, who, { ceiling: "private" });
    const pages = await s.ask("search", query);
    expect(JSON.stringify(pages)).toContain(text);
    for (let i = 0; i < 2; i++) {
      const current = await read();
      expect(current.error).toBeUndefined();
      expect(current.ceiling).toBe("private");
      expect(current.items.length).toBe(pages.canon.length);
      expect(JSON.stringify(current)).toContain(text);
    }
    s.atReturn(() => { setGrant(s.f.db, who, { ceiling: "public" }); });
    const refused = await read();
    expect(refused.error).toBeDefined();
    expect(JSON.stringify(refused)).not.toContain(text);
    const after = await read();
    expect(after.ceiling).toBe("public");
    expect(after.items.length).toBe(baseline.items.length);
    expect(JSON.stringify(after)).not.toContain(text);
  } finally { await s.close(); }
});

test("status hides withdrawn partitions and superseded procedures in the same session", async () => {
  const s = await setup();
  try {
    const status = () => s.ask("memt_status");
    const { experience: note } = s.record();
    await s.save();
    const before = await status();
    expect(before.experience_stats.total).toBe(1);
    expect(before.active_partitions.length).toBe(1);
    expect(s.engine.experiences.recordOutcome(note.id, "superseded")).not.toBeNull();
    expect((await status()).experience_stats.total).toBe(0);
    expect((await s.ask("system_health")).data.memt.experience_count).toBe(0);
    s.edit();
    const after = await status();
    expect(after.active_partitions).toEqual([]);
    expect(after.purge_custody.clean).toBe(0);
  } finally { await s.close(); }
});

test("MCP domain export never appends an unrelated generation under a shared alias", async () => {
  const s = await setup(true);
  try {
    const add = (domain: string, word: string) => s.engine.experiences.recordExperience({
      domain, scope_key: "notes", sensitivity: "private", outcome: "observed",
      condition: word, recommendation: "Use the " + word + " route", citations: ["test:" + word],
    }).experience.id;
    const run = (domain: string) => s.ask("memt_snapshot", { action: "export", domain, partition_key: "team" });
    add("archive", "first");
    const first = await run("archive");
    expect(first.internalized).toBe(true);
    expect(first.snapshot_path).toBeDefined();
    const before = s.engine.snapshots.getSnapshot("team");
    const id = add("other", "second");
    const wrong = await run("other");
    expect(wrong.internalized).not.toBe(true);
    expect(wrong.snapshot_path).toBeUndefined();
    expect(s.engine.snapshots.getSnapshot("team")).toEqual(before);
    expect(s.engine.experiences.getExperience(id)?.internalized_in_snapshot).toBeNull();
    add("archive", "third");
    const valid = await run("archive");
    expect(valid.internalized).toBe(true);
    expect(valid.experience_count).toBe(1);
    expect((await run("archive")).internalized).toBe(false);
  } finally { await s.close(); }
});

test("inspect and check cannot identify revoked partitions or report their files", async () => {
  const s = await setup();
  try {
    await s.save();
    const inspect = () => s.ask("memt_snapshot", { action: "inspect" });
    const check = (args = {}) => s.ask("memt_snapshot", { action: "check", ...args });
    expect((await inspect()).snapshots).toHaveLength(1);
    expect((await check()).checks).toHaveLength(1);
    expect((await check({ partition_key: "review" })).loadable).toBe(true);
    s.edit();
    expect((await inspect()).snapshots).toEqual([]);
    expect((await check()).checks).toEqual([]);
    const gone = await check({ partition_key: "review" });
    const absent = await check({ partition_key: "missing" });
    expect(gone).toEqual({ ...absent, partition_key: "review" });
    expect(gone.file_present).toBeUndefined();
  } finally { await s.close(); }
});

test("a snapshot removed after the write cannot be published as a clean export", async () => {
  const s = await setup(true);
  try {
    s.record();
    const create = s.engine.internalizePartition.bind(s.engine);
    s.engine.internalizePartition = async input => {
      const result = await create(input);
      if (result.snapshotPath) writeFileSync(result.snapshotPath, "retired");
      return result;
    };
    const after = await s.ask("memt_snapshot", { action: "export", domain: "plain" });
    expect(after.snapshot_path).toBeUndefined();
    expect(after.error).toBeDefined();
  } finally { await s.close(); }
});
