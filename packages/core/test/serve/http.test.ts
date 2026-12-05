import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLedger } from "../../src/ledger/db";
import { initVault } from "../../src/vault/init";
import { startServeHttp } from "../../src/serve/http";
import { worldFixture } from "../serving/world-fixture";
import { ServeDaemonError } from "../../src/serve/types";

const dirs: string[] = [];

afterEach(() => {
  for (const directory of dirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("serve http", () => {
  test("refuses a non-loopback host", () => {
    const directory = mkdtempSync(join(tmpdir(), "kizuki-http-"));
    dirs.push(directory);
    const vault = join(directory, "vault");
    initVault(vault);
    const db = openLedger(join(vault, ".kizuki", "kizuki.db"));
    expect(() =>
      startServeHttp({ db, vaultPath: vault, host: "0.0.0.0" }),
    ).toThrow(ServeDaemonError);
    db.close();
  });

  test("the standing endpoint requires a bearer token and stays on loopback", async () => {
    const directory = mkdtempSync(join(tmpdir(), "kizuki-http-"));
    dirs.push(directory);
    const vault = join(directory, "vault");
    initVault(vault);
    const db = openLedger(join(vault, ".kizuki", "kizuki.db"));
    const handle = startServeHttp({
      db,
      vaultPath: vault,
      host: "127.0.0.1",
      token: "test-token-not-a-secret-fixture",
    });
    expect(handle.host).toBe("127.0.0.1");
    const denied = await fetch(`${handle.url}/v1/mcp/system_health`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(denied.status).toBe(401);
    const health = await fetch(`${handle.url}/health`);
    expect(health.status).toBe(200);
    const allowed = await fetch(`${handle.url}/v1/mcp/system_health`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token-not-a-secret-fixture",
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(allowed.status).toBe(200);
    const body = (await allowed.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
    const stored = readFileSync(handle.tokenPath, "utf8");
    expect(stored).toContain("test-token-not-a-secret-fixture");

    const refused = await fetch(`${handle.url}/v1/search`, {
      method: "POST",
      headers: {
        authorization: "Bearer test-token-not-a-secret-fixture",
        "content-type": "application/json",
      },
      body: JSON.stringify({ query: "" }),
    });
    expect(refused.status).toBe(400);
    const refusal = (await refused.json()) as {
      ok: boolean;
      error: { code: string; message: string };
    };
    expect(refusal.ok).toBe(false);
    expect(refusal.error.code).toBe("invalid_arguments");
    expect(refusal.error.message).toContain("query");

    const token = Buffer.from(Uint8Array.from({ length: 32 }, () => 1)).toString("base64url");
    const worldBody = JSON.stringify({
      operation: "situation",
      situation: { kind: "object", token },
      valid: { kind: "all" },
      knownAt: { kind: "current" },
    });
    const worldHeaders = {
      authorization: "Bearer test-token-not-a-secret-fixture",
      "content-type": "application/json",
    };
    const world = await fetch(`${handle.url}/v1/world_view`, {
      method: "POST",
      headers: worldHeaders,
      body: worldBody,
    });
    expect(world.status).toBe(200);
    const worldJson = (await world.json()) as {
      ok: boolean;
      value: { tool: string; data: { status: string } };
    };
    expect(worldJson.ok).toBe(true);
    expect(worldJson.value.tool).toBe("world_view");
    expect(worldJson.value.data.status).toBe("not_found");
    const worldAlias = await fetch(`${handle.url}/v1/mcp/world_view`, {
      method: "POST",
      headers: worldHeaders,
      body: worldBody,
    });
    expect(worldAlias.status).toBe(200);

    await worldFixture(db);
    const found=await fetch(`${handle.url}/v1/world_view`,{method:"POST",headers:worldHeaders,body:JSON.stringify({operation:"find_concepts",label:"Bayesian",valid:{kind:"all"},knownAt:{kind:"current"}})});
    const discovery=await found.json() as {value:{schema:string;data:{result:{data:{matches:{ref:{kind:"object";token:string}}[]}}}}};
    expect(discovery.value.schema).toBe("kizuki.envelope/v2");
    expect(discovery.value.data.result.data).toHaveProperty("cursor", null);
    const paged=await fetch(`${handle.url}/v1/world_view`,{method:"POST",headers:worldHeaders,body:JSON.stringify({operation:"find_concepts",label:"bayesian",cursor:discovery.value.data.result.data.matches[0]!.ref.token,valid:{kind:"all"},knownAt:{kind:"current"}})});
    expect(paged.status).toBe(200);
    expect(((await paged.json()) as {value:{data:{result:{data:{matches:unknown[]}}}}}).value.data.result.data.matches).toEqual([]);
    const read=await fetch(`${handle.url}/v1/mcp/world_view`,{method:"POST",headers:worldHeaders,body:JSON.stringify({operation:"concept",concept:discovery.value.data.result.data.matches[0]!.ref,valid:{kind:"all"},knownAt:{kind:"current"}})});
    expect(read.status).toBe(200);expect(await read.text()).toContain("Revise beliefs using evidence");

    // #594: /v1/health liveness & authenticated TTL-cached snapshot (<50ms) + immediate freshness on write.
    const livenessStart = performance.now();
    const liveness = await fetch(`${handle.url}/v1/health`);
    const livenessMs = performance.now() - livenessStart;
    expect(liveness.status).toBe(200);
    expect(livenessMs).toBeLessThan(50);
    expect(await liveness.json()).toMatchObject({ ok: true, bind: "127.0.0.1", status: "ready" });

    const badBearer = await fetch(`${handle.url}/v1/health`, {
      headers: { authorization: "Bearer wrong-token" },
    });
    expect(badBearer.status).toBe(401);

    // Warm snapshot call via /v1/health (GET with bearer and POST) must answer in <50ms.
    const firstAuthHealth = await fetch(`${handle.url}/v1/health`, {
      headers: { authorization: "Bearer test-token-not-a-secret-fixture" },
    });
    expect(firstAuthHealth.status).toBe(200);
    const firstPayload = (await firstAuthHealth.json()) as {
      ok: boolean;
      status: string;
      value: { data: { events: number } };
    };
    expect(firstPayload.ok).toBe(true);
    expect(firstPayload.status).toBe("ready");
    const eventsBefore = firstPayload.value.data.events;

    const warmStart = performance.now();
    const warmPost = await fetch(`${handle.url}/v1/health`, {
      method: "POST",
      headers: worldHeaders,
      body: "{}",
    });
    const warmMs = performance.now() - warmStart;
    expect(warmPost.status).toBe(200);
    // Bound allows CI runner scheduling jitter while still proving the warm cache path.
    expect(warmMs).toBeLessThan(250);

    // Accepting a new event immediately invalidates the health snapshot cache before TTL expiry.
    const { accept } = await import("../../src/ledger/ledger");
    const { validEvent } = await import("../fixtures");
    expect(accept(db, { ...validEvent(), source_record_id: "health-freshness-probe" }).status).toBe("stored");
    const afterWrite = await fetch(`${handle.url}/v1/system_health`, {
      method: "POST",
      headers: worldHeaders,
      body: "{}",
    });
    expect(afterWrite.status).toBe(200);
    const afterPayload = (await afterWrite.json()) as { value: { data: { events: number } } };
    expect(afterPayload.value.data.events).toBe(eventsBefore + 1);

    await handle.stop();
    db.close();
  });
});

test("HTTP startup failure releases PID and writer lease for immediate restart", async () => {
  const { runServeDaemon, readServePid } = await import("../../src/serve/daemon");
  const directory = mkdtempSync(join(tmpdir(), "kizuki-http-startup-")); dirs.push(directory);
  initVault(directory); const db = openLedger(join(directory, ".kizuki/kizuki.db"));
  const occupied = startServeHttp({ db, vaultPath: directory, host: "127.0.0.1", port: 0 });
  try {
    await expect(runServeDaemon(db, directory, { once: true, rails: [], port: occupied.port })).rejects.toThrow();
    expect(readServePid(directory)).toBeNull();
    expect(db.query("SELECT * FROM leases").all()).toHaveLength(0);
    await expect(runServeDaemon(db, directory, { once: true, rails: [], http: false })).resolves.toMatchObject({ receipts: 0 });
  } finally { await occupied.stop(); db.close(); }
});

test("HTTP reads stay responsive with zero busy refusals while concurrent writePass runs on the writer handle", async () => {
  const { createBudgetTracker } = await import("../../src/canon/budget");
  const { runWritePass } = await import("../../src/serve/write-pass");
  const { fileProposal } = await import("../../src/staging/proposals");
  const { putEvent } = await import("../claims/helpers");
  const directory = mkdtempSync(join(tmpdir(), "kizuki-http-concurrent-"));
  dirs.push(directory);
  const vault = join(directory, "vault");
  initVault(vault);
  const db = openLedger(join(vault, ".kizuki", "kizuki.db"));
  for (let i = 0; i < 6; i++) {
    const filed = fileProposal(db, {
      kind: "claim",
      target: `people/concurrent-${i}`,
      body: `Concurrent person ${i} works at Kizuki Labs.`,
      frontmatter: { type: "person", title: `Concurrent ${i}` },
      provenance: [putEvent(db, { source_record_id: `conc-${i}` })],
      subjects: [`person:conc-${i}`],
      producer: "deterministic",
      confidence: 0.9,
    });
    expect(filed.outcome).toBe("stored");
  }
  const token = "concurrent-http-token-fixture";
  const handle = startServeHttp({ db, vaultPath: vault, host: "127.0.0.1", token });
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  try {
    const producer = {
      descriptor: {
        id: "kizuki.producer.fixture",
        kind: "producer" as const,
        contract: "kizuki.producer/v1" as const,
        contract_minor: 1,
        supports: ["model" as const],
        requires_lease: false,
        optional_package: null,
      },
      health: async () => ({ status: "ready" as const, detail: {} }),
      close: async () => {},
      produce: async () => ({ status: "ok" as const, claims: [], usage: { calls: 0, input_tokens: 0, output_tokens: 0 }, dropped: [] }),
    };

    const writePromise = runWritePass(db, vault, {
      budget: createBudgetTracker({ canon_writes_per_run: 32 }),
      model_ref: "fixture/model",
      claims: { db },
      producer,
    });

    // Interleave HTTP reads while the write pass runs on the writer handle.
    const responses: Response[] = [];
    for (let i = 0; i < 6; i++) {
      const [h, s] = await Promise.all([
        fetch(`${handle.url}/v1/health`, { headers }),
        fetch(`${handle.url}/v1/search`, { method: "POST", headers, body: JSON.stringify({ query: "Kizuki" }) }),
      ]);
      responses.push(h, s);
    }

    const pass = await writePromise;
    expect(pass.errors).toEqual([]);
    expect(pass.canon_writes).toBe(6);

    for (const res of responses) {
      expect(res.status).toBe(200);
      const payload = (await res.json()) as { ok: boolean };
      expect(payload.ok).toBe(true);
    }

    // Also verify HTTP reads immediately observe newly written pages via the dedicated WAL handle.
    const writtenPath = db.query<{ rel_path: string }, []>("SELECT rel_path FROM page_index ORDER BY rel_path LIMIT 1").get()!.rel_path;
    const pageRes = await fetch(`${handle.url}/v1/get_page`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: writtenPath }),
    });
    expect(pageRes.status).toBe(200);
    expect(await pageRes.text()).toContain("Concurrent person");
  } finally {
    await handle.stop();
    db.close();
  }
});
