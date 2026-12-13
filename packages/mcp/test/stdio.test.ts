import { afterEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openEmbeddedRetrievalPort } from "@kizuki/retrieval-pg";
import type { CanonChunk } from "@kizuki/core";
import { readSqliteRuntime } from "@kizuki/core/internal";
import { recordedPage } from "../../core/test/helpers/recorded-page";
import { holdWriteLock, mcpFixture } from "./helpers";
import type { McpFixture } from "./helpers";

// These tests spawn real CLI processes; bound them for a loaded host.
setDefaultTimeout(30_000);

const BIN = join(import.meta.dir, "..", "src", "bin.ts");

let fixture: McpFixture | null = null;

afterEach(() => {
  fixture?.dispose();
  fixture = null;
});

function live(): McpFixture {
  fixture = mcpFixture();
  return fixture;
}

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

async function run(
  args: string[],
  input: string | null,
  env: Record<string, string> = {},
): Promise<Run> {
  const child = Bun.spawn([process.execPath, BIN, ...args], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  if (input !== null) child.stdin.write(input);
  child.stdin.end();
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code: await child.exited, stdout, stderr };
}

const HANDSHAKE = [
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}',
  '{"jsonrpc":"2.0","method":"notifications/initialized"}',
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}',
  "",
].join("\n");

describe("the stdio process entry", () => {
  test("system_health returns the child runtime in its protocol envelope", async () => {
    const running = live();
    const input = HANDSHAKE + JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "system_health", arguments: {} } }) + "\n";
    const result = await run(["--vault", running.vaultPath, "--owner"], input);
    expect(result.code).toBe(0);
    const messages = result.stdout.trim().split("\n").map(line => JSON.parse(line));
    expect(messages.map(message => message.id).sort()).toEqual([1, 2, 3]);
    expect(messages.every(message => message.jsonrpc === "2.0")).toBe(true);
    const health = messages.find(message => message.id === 3)?.result;
    expect(health.isError).toBeUndefined();
    expect(health.content).toHaveLength(1);
    expect(JSON.parse(health.content[0].text)).toEqual(health.structuredContent);
    expect(health.structuredContent.data.runtime).toEqual(readSqliteRuntime(running.db));
    expect(result.stderr.trim()).toBe("kizuki-mcp ready principal=owner tools=10");
  });

  test("an owner session answers a handshake and exits cleanly", async () => {
    const running = live();
    const result = await run(
      ["--vault", running.vaultPath, "--owner"],
      HANDSHAKE,
    );
    expect(result.code).toBe(0);

    const lines = result.stdout.trim().split("\n");
    const parsed = lines.map(
      (line) =>
        JSON.parse(line) as {
          jsonrpc: string;
          id?: number;
          result?: { tools?: { name: string }[] };
        },
    );
    expect(parsed.every((message) => message.jsonrpc === "2.0")).toBe(true);

    const listed = parsed.find((message) => message.id === 2);
    // Spelled out rather than read from the engine's own constant: this is
    // the one assertion that would notice the surface changing under it.
    expect(listed?.result?.tools?.map((tool) => tool.name)).toEqual([
      "search",
      "get_page",
      "query_entities",
      "timeline",
      "context_packet",
      "graph_neighbors",
      "system_health",
      "world_view",
      "propose",
      "correct",
      "memt_status",
      "memt_recall",
      "memt_experience",
      "memt_snapshot",
      "ontology_status",
      "ontology_search",
      "ontology_check_answerable",
      "ontology_certify",
    ]);
    expect(result.stderr.trim()).toBe(
      "kizuki-mcp ready principal=owner tools=10",
    );
  });

  test("a current ledger opens while another process holds the write lock, and the process still exits when stdin closes", async () => {
    const running = live();
    // Opening used to run schema repair, a write that waits its whole budget
    // behind a long writer and then refuses to start.
    const holder = await holdWriteLock(running.vaultPath, 120_000);
    try {
      const result = await run(["--vault", running.vaultPath, "--owner"], HANDSHAKE);
      expect(result.code).toBe(0);
      const answered = result.stdout.trim().split("\n").map((line) => (JSON.parse(line) as { id?: number }).id);
      expect(answered.sort()).toEqual([1, 2]);
      expect(result.stderr.trim()).toBe("kizuki-mcp ready principal=owner tools=10");
    } finally {
      await holder.release();
    }
  });

  test("a configured busy engine keeps the authorized lexical floor while an explicit engine remains required", async () => {
    const running = live();
    const id = "kizuki.retrieval.embedded-pg";
    writeFileSync(join(running.vaultPath, ".kizuki/serve.toml"), `[ports]\nretrieval="${id}"\n`);
    const holder = await openEmbeddedRetrievalPort({
      vault_path: running.vaultPath, data_dir: join(running.vaultPath, ".kizuki/retrieval", id),
      config: {}, secrets: async () => { throw new Error("no secret"); },
      clock: () => new Date().toISOString(), logger: () => {},
    });
    try {
      const input = [
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "offline-proof", version: "0" } } }),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search", arguments: { query: "kettle", scope: "all" } } }),
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "context_packet", arguments: { query: "kettle", purpose: "recall", budget_tokens: 1000 } } }), "",
      ].join("\n");
      const args = ["--vault", running.vaultPath, "--token-env", "KIZUKI_TEST_TOKEN"];
      const env = { KIZUKI_TEST_TOKEN: running.tokens["reader-personal"]! };
      const result = await run(args, input, env);
      expect(result.code).toBe(0);
      const messages = result.stdout.trim().split("\n").map(line => JSON.parse(line));
      const search = messages.find(message => message.id === 2)?.result;
      expect(search?.isError).not.toBe(true);
      expect(search?.structuredContent?.data?.gaps).toContain("retrieval_unavailable");
      expect(JSON.stringify(search)).toContain("public kettle");
      expect(JSON.stringify(search)).not.toContain("private kettle protocol");
      const packet = messages.find(message => message.id === 3)?.result;
      expect(packet?.isError).not.toBe(true);
      expect(packet?.structuredContent?.data?.result).toMatchObject({ status: "incomplete", reasons: ["coverage"], data: { coverage: { status: "partial", gaps: ["coverage"] } } });
      expect(JSON.stringify(packet)).not.toContain("private kettle protocol");
      expect(result.stderr).toContain("retrieval-unavailable; using the lexical floor");
      expect(result.stderr).not.toContain(running.vaultPath);
      const required = await run([...args, "--retrieval", id], HANDSHAKE, env);
      expect(required.code).toBe(1);
      expect(required.stdout).toBe("");
      expect(required.stderr.trim()).toBe("retrieval port could not start");
      expect((await holder.health()).status).toBe("ready");
    } finally { await holder.close(); }
  }, 30_000);

  test("an invalid configured engine refuses instead of silently falling back", async () => {
    const running = live();
    writeFileSync(join(running.vaultPath, ".kizuki/serve.toml"), '[ports]\nretrieval="kizuki.retrieval.missing"\n');
    const result = await run(["--vault", running.vaultPath, "--owner"], HANDSHAKE);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toBe("retrieval port could not start");
  });

  test("an unregistered retrieval port refuses before the server starts", async () => {
    const running = live();
    const result = await run(
      ["--vault", running.vaultPath, "--owner", "--retrieval", "nobody"],
      HANDSHAKE,
    );
    expect(result.code).toBe(1);
    expect(result.stderr.trim()).toBe("retrieval port could not start");
    expect(result.stdout).toBe("");
  });

  test("a client that stops reading does not wedge the process", async () => {
    const running = live();
    await recordedPage(running.db, running.vaultPath, "facts/wide.md", {
      id: "fact:wide", title: "A wide kettle note", type: "fact", status: "active",
      sensitivity: "public", taint: "clean",
    }, "the kettle is on. ".repeat(6_000), [running.eventId]);
    const child = Bun.spawn([process.execPath, BIN, "--vault", running.vaultPath, "--owner"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    child.stdin.write(
      [
        '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}',
        '{"jsonrpc":"2.0","method":"notifications/initialized"}',
        '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_page","arguments":{"id":"fact:wide"}}}',
        "",
      ].join("\n"),
    );
    child.stdin.end();
    // The reader walks away mid-answer. A write that fails still ends the
    // request it was answering, or the shutdown waits on it forever.
    await child.stdout.cancel();
    void new Response(child.stderr).text();

    const exited = await Promise.race([
      child.exited,
      new Promise<"hung">((resolve) => {
        setTimeout(() => resolve("hung"), 8_000);
      }),
    ]);
    if (exited === "hung") child.kill();
    expect(exited).not.toBe("hung");
  }, 20_000);

  test("a request answered as the pipe closes is answered in full", async () => {
    const running = live();
    // Big enough that the answer cannot leave the pipe in one turn: a
    // shutdown that does not wait for the write loses the tail of it.
    const body = "the kettle is on. ".repeat(6_000);
    const recorded = await recordedPage(running.db, running.vaultPath, "facts/long.md", {
      id: "fact:long", title: "A long kettle note", type: "fact", status: "active",
      sensitivity: "public", taint: "clean",
    }, body, [running.eventId]);
    const work = [
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}',
      '{"jsonrpc":"2.0","method":"notifications/initialized"}',
      '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_page","arguments":{"id":"fact:long"}}}',
      "",
    ].join("\n");

    // Written and closed in the same turn, which is what a harness does.
    // Repeated because a shutdown that races the answer loses it only
    // sometimes.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const result = await run(
        ["--vault", running.vaultPath, "--owner"],
        work,
      );
      expect(result.code).toBe(0);
      const answers = result.stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { id?: number; result?: unknown });
      const answered = answers.find((message) => message.id === 2);
      const payload = answered?.result as
        | { structuredContent?: { canon?: CanonChunk[] } }
        | undefined;
      expect(payload?.structuredContent?.canon?.[0]?.excerpt?.length).toBe(
        65_536,
      );
      const chunk = payload?.structuredContent?.canon?.[0];
      expect(chunk?.excerpt).toBe(body.slice(0, 65_536));
      expect(chunk?.sources).toEqual(recorded.sourceIds);
      expect(chunk?.authority).toBe(recorded.receipt.authority);
      expect(chunk?.taint).toBe("clean");
    }
  });

  test("an unset token variable refuses without starting the server", async () => {
    const running = live();
    const result = await run(
      ["--vault", running.vaultPath, "--token-env", "KIZUKI_TEST_MISSING"],
      null,
    );
    expect(result.code).toBe(1);
    expect(result.stderr.trim()).toBe("token variable is not set");
    expect(result.stdout).toBe("");
  });

  test("a revoked token is refused and never echoed", async () => {
    const running = live();
    const token = running.tokens["gone"] as string;
    const result = await run(
      ["--vault", running.vaultPath, "--token-env", "KIZUKI_TEST_TOKEN"],
      null,
      { KIZUKI_TEST_TOKEN: token },
    );
    expect(result.code).toBe(1);
    expect(result.stderr.trim()).toBe("token not recognized");
    expect(result.stderr).not.toContain(token);
    expect(result.stderr).not.toContain("kzk_");
  });

  test("a live token starts a session for its agent", async () => {
    const running = live();
    const result = await run(
      ["--vault", running.vaultPath, "--token-env", "KIZUKI_TEST_TOKEN"],
      HANDSHAKE,
      { KIZUKI_TEST_TOKEN: running.tokens["reader-private"] as string },
    );
    expect(result.code).toBe(0);
    expect(result.stderr.trim()).toBe(
      "kizuki-mcp ready principal=reader-private tools=10",
    );
  });

  test("an uninitialized vault and a missing selector both refuse", async () => {
    const missing = await run(
      ["--vault", "/nonexistent-kizuki", "--owner"],
      null,
    );
    expect(missing.code).toBe(1);
    expect(missing.stderr.trim()).toBe("vault is not initialized");

    const noArgs = await run([], null);
    expect(noArgs.code).toBe(2);
    expect(noArgs.stderr.startsWith("usage:")).toBe(true);

    const running = live();
    const both = await run(
      ["--vault", running.vaultPath, "--owner", "--token-env", "KIZUKI_X"],
      null,
    );
    expect(both.code).toBe(2);
    expect(both.stderr.startsWith("usage:")).toBe(true);
  });

  test("a cancelled in-flight request still lets EOF close the session", async () => {
    const running = live();
    const input = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cancel-audit", version: "0" } } }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2, reason: "synthetic cancellation" } }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2, reason: "repeat" } }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 99, reason: "unknown" } }),
      "",
    ].join("\n");
    const result = await run(["--vault", running.vaultPath, "--owner"], input);
    expect(result.code).toBe(0);
    const ids = result.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line).id as number);
    expect(ids).toContain(1);
    expect(ids.every((id) => id === 1 || id === 2)).toBe(true);
  });

  test("concurrent pipelined tool calls over stdio all answer cleanly with zero stderr warnings", async () => {
    const running = live();
    const calls = Array.from({ length: 12 }, (_, index) => {
      const id = index + 3;
      const tool = index % 3 === 0 ? "search" : index % 3 === 1 ? "system_health" : "timeline";
      const args = tool === "search" ? { query: "kettle" } : tool === "timeline" ? { day: "2026-02-28" } : {};
      return JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: tool, arguments: args } });
    });
    const input = HANDSHAKE + calls.join("\n") + "\n";
    const result = await run(["--vault", running.vaultPath, "--owner"], input);
    expect(result.code).toBe(0);
    const messages = result.stdout.trim().split("\n").map((line) => JSON.parse(line) as { id?: number; jsonrpc: string; result?: { isError?: boolean } });
    expect(messages).toHaveLength(14);
    expect(messages.every((message) => message.jsonrpc === "2.0")).toBe(true);
    expect(messages.map((message) => message.id).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual(
      Array.from({ length: 14 }, (_, i) => i + 1),
    );
    expect(messages.filter((message) => (message.id ?? 0) >= 3).every((message) => message.result?.isError === undefined)).toBe(true);
    expect(result.stderr.trim()).toBe("kizuki-mcp ready principal=owner tools=10");
  });

  test("concurrent burst with mid-flight cancellation including requestId 0 exits cleanly on EOF", async () => {
    const running = live();
    const input = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cancel-zero", version: "0" } } }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/call", params: { name: "search", arguments: { query: "kettle" } } }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 0, reason: "cancel-zero" } }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "system_health", arguments: {} } }),
      "",
    ].join("\n");
    const result = await run(["--vault", running.vaultPath, "--owner"], input);
    expect(result.code).toBe(0);
    const ids = result.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line).id as number);
    expect(ids).toContain(1);
    expect(ids).toContain(2);
    expect(ids.every((id) => id === 0 || id === 1 || id === 2)).toBe(true);
  });

  test("owner stdio fast path emits _meta.latency_ms, upgrades cleanly to tools/list under 38 KB, and scoped agents omit _meta", async () => {
    const running = live();
    const ownerInput = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fast-upgrade", version: "0" } } }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search", arguments: { query: "kettle" } } }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "world_view", arguments: { operation: "find_concepts", label: "" } } }),
      JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "system_health", arguments: {} } }),
      "",
    ].join("\n");
    const ownerResult = await run(["--vault", running.vaultPath, "--owner"], ownerInput);
    expect(ownerResult.code).toBe(0);
    expect(ownerResult.stderr.trim()).toBe("kizuki-mcp ready principal=owner tools=10");
    const ownerMessages = ownerResult.stdout.trim().split("\n").map((line) => JSON.parse(line) as {
      id?: number;
      result?: {
        isError?: boolean;
        content?: { type: string; text: string }[];
        structuredContent?: Record<string, unknown>;
        _meta?: { latency_ms?: unknown };
        tools?: { name: string }[];
      };
    });
    expect(ownerMessages.map((m) => m.id).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([1, 2, 3, 4, 5]);
    for (const id of [2, 3]) {
      const res = ownerMessages.find((m) => m.id === id)?.result;
      expect(res?.isError).toBeUndefined();
      expect(typeof res?._meta?.latency_ms).toBe("number");
      expect((res?._meta?.latency_ms as number) >= 0).toBe(true);
      expect(JSON.parse(res?.content?.[0]?.text ?? "{}")).toEqual(res?.structuredContent);
      expect(res?.structuredContent).not.toHaveProperty("_meta");
    }
    const healthRes = ownerMessages.find((m) => m.id === 5)?.result;
    expect(healthRes?.isError).toBeUndefined();
    expect(healthRes?._meta).toBeUndefined();
    expect(JSON.parse(healthRes?.content?.[0]?.text ?? "{}")).toEqual(healthRes?.structuredContent);
    const listed = ownerMessages.find((m) => m.id === 4)?.result;
    expect(listed?.tools?.length).toBeGreaterThanOrEqual(10);
    expect(Buffer.byteLength(JSON.stringify(listed), "utf8")).toBeLessThanOrEqual(38 * 1024);

    // Scoped agent responses omit _meta so timing metadata never leaks across hidden policy changes.
    const agentInput = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "agent-fast", version: "0" } } }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search", arguments: { query: "kettle" } } }),
      "",
    ].join("\n");
    const agentResult = await run(
      ["--vault", running.vaultPath, "--token-env", "KIZUKI_TEST_TOKEN"],
      agentInput,
      { KIZUKI_TEST_TOKEN: running.tokens["reader-private"] as string },
    );
    expect(agentResult.code).toBe(0);
    const agentSearch = agentResult.stdout.trim().split("\n").map((line) => JSON.parse(line)).find((m) => m.id === 2)?.result;
    expect(agentSearch?.isError).toBeUndefined();
    expect(agentSearch?._meta).toBeUndefined();
  });
});


for (const token of [true,false]) {
  test("first stdio ledger and health reads negotiate before dispatch, token=" + token, async () => {
    const running=live();
    const lines=HANDSHAKE.split("\n").slice(0,2);
    const search={query:"kettle",scope:"ledger",limit:10,full_text:true};
    const msg=(id:number,name:string,args:object)=>JSON.stringify({jsonrpc:"2.0",id,method:"tools/call",params:{name,arguments:args}});
    lines.push(msg(10,"search",search),msg(11,"system_health",{}),
      msg(12,"search",{...search,response_contract:"kizuki.envelope/v2"}),
      msg(13,"search",{...search,response_contract:"unsupported"}),HANDSHAKE.split("\n")[2]!,
      msg(14,"search",search),"");
    const result=await run(["--vault",running.vaultPath,...(token ? ["--token-env","KIZUKI_TEST_TOKEN"] : ["--owner"])],
      lines.join("\n"),token?{KIZUKI_TEST_TOKEN:running.tokens["reader-personal"]!}:{});
    expect(result.code).toBe(0);
    const rows=result.stdout.trim().split("\n").map(line=>JSON.parse(line));
    const reply=(id:number)=>rows.find(row=>row.id===id)?.result;
    const standard="kizuki.envelope/"+(token?"v2":"v1");
    for (const id of [10,11,12,14]) {
      const r=reply(id);
      expect(r?.isError).not.toBe(true);
      expect(r?.structuredContent?.schema).toBe(id===12?"kizuki.envelope/v2":standard);
      if (id!==11) expect(JSON.stringify(r)).toContain("public kettle");
      if (token) expect(JSON.stringify(r)).not.toContain("private kettle protocol");
    }
    expect(reply(13)?.isError).toBe(true);
    expect(JSON.stringify(reply(13))).toContain("unsupported_contract");
    expect(reply(2)?.tools?.length).toBeGreaterThan(0);
    const calls=running.db.query<{tool:string;n:number},[]>(
      "SELECT tool,count(*) n FROM agent_audit WHERE tool IN ('search','system_health') GROUP BY tool",
    ).all();
    expect(calls.find(c=>c.tool==="search")?.n).toBe(4);
    expect(calls.find(c=>c.tool==="system_health")?.n).toBe(1);
  });
}
