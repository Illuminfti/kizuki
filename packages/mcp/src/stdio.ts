import { TOOLS, type Tool } from "../../core/src/agents/types";
import { trimServingCaches } from "../../core/src/serving/canon";
import { negotiateServeContract } from "../../core/src/serving/contract";
import { ENVELOPE_SCHEMA, ENVELOPE_V2_SCHEMA } from "../../core/src/serving/types";
import type { ResponseContract, ServeContext } from "../../core/src/serving/types";
import {
  INSTRUCTIONS, emptyMemtHealthSnapshot, peekLightMemtConfig, refusedResult, servedResult,
  type ToolPayload, type ToolResult,
} from "./tool-policy";
import { SERVER_VERSION } from "./version";

const LATEST_PROTOCOL_VERSION = "2025-11-25";
const SUPPORTED_PROTOCOL_VERSIONS: ReadonlySet<string> = new Set(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"]);
const REPLAY_INIT_ID = "__kizuki_stdio_replay_init__";
const IDLE_TRIM_MS = 60_000;

const SHA256_RE = /^[0-9a-f]{64}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const SCOPES = new Set(["canon", "ledger", "all"]);
const ENTITY_TYPES = new Set(["person", "org", "project", "place", "topic"]);
const GRAPH_KINDS = new Set(["wikilink", "subject", "source"]);
const PACKET_INCLUDE = new Set(["canon", "graph", "timeline", "claims"]);
const PACKET_PURPOSE = new Set(["session", "recall", "correction", "audit"]);
const PACKET_HOOKS = new Set(["session_start", "turn", "pre_compaction", "post_compaction", "session_end"]);
const PACKET_CAPS = new Set(["delta"]);

const isPlainRecord = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
const isText = (v: unknown, min: number, max: number): v is string => typeof v === "string" && v.length >= min && v.length <= max;
const optText = (v: unknown, min: number, max: number): boolean => v === undefined || isText(v, min, max);
const optInt = (v: unknown, min: number, max: number): boolean => v === undefined || (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max);
const optBool = (v: unknown): boolean => v === undefined || typeof v === "boolean";
const optSet = (v: unknown, allowed: ReadonlySet<string>): boolean => v === undefined || (typeof v === "string" && allowed.has(v));
const optRe = (v: unknown, re: RegExp): boolean => v === undefined || (typeof v === "string" && re.test(v));
const optIdList = (v: unknown, max: number): boolean => v === undefined || (Array.isArray(v) && v.length <= max && v.every((i) => isText(i, 1, 64)));
const optSetList = (v: unknown, max: number, allowed: ReadonlySet<string>): boolean =>
  v === undefined || (Array.isArray(v) && v.length <= max && v.every((i) => typeof i === "string" && allowed.has(i)));
const onlyKeys = (obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean =>
  Object.keys(obj).every((key) => allowed.has(key));

const KEYS = {
  search: new Set(["query", "scope", "limit", "types", "subjects", "since", "until", "full_text", "response_contract"]),
  get_page: new Set(["id", "path", "response_contract"]),
  query_entities: new Set(["type", "name", "limit", "response_contract"]),
  timeline: new Set(["day", "since", "until", "subject", "connector_id", "kind", "limit", "event_id", "offset", "span", "integrity", "response_contract"]),
  graph_neighbors: new Set(["id", "depth", "kinds", "response_contract"]),
  system_health: new Set(["response_contract"]),
  packet: new Set(["query", "subjects", "since", "until", "budget_tokens", "include", "purpose", "capabilities", "hooks", "retain_prefix", "prior_hash", "epoch", "task_event_id", "task_integrity", "response_contract"]),
  packetV2: new Set(["query", "since", "until", "budget_tokens", "include", "purpose", "response_contract"]),
  worldDiscovery: new Set(["operation", "label", "response_contract"]),
  worldDescribe: new Set(["operation", "response_contract"]),
};

/** Returns true only when args strictly conform to the fast-path subset of the tool's Zod input schema. */
function canFastHandleCall(tool: string, rawArgs: unknown, vaultPath: string, scoped: boolean): boolean {
  const a = rawArgs === undefined ? {} : rawArgs;
  if (!isPlainRecord(a)) return false;
  switch (tool) {
    case "search":
      return onlyKeys(a, KEYS.search) && isText(a["query"], 1, 512) && optSet(a["scope"], SCOPES) && optInt(a["limit"], 1, 50)
        && optIdList(a["types"], 16) && (scoped ? a["subjects"] === undefined : optIdList(a["subjects"], 16))
        && optText(a["since"], 20, 40) && optText(a["until"], 20, 40) && optBool(a["full_text"]);
    case "get_page":
      return !scoped && onlyKeys(a, KEYS.get_page) && optText(a["id"], 1, 256) && optText(a["path"], 4, 256);
    case "query_entities":
      return onlyKeys(a, KEYS.query_entities) && optSet(a["type"], ENTITY_TYPES) && optText(a["name"], 1, 128) && optInt(a["limit"], 1, 50);
    case "timeline":
      return !(scoped && (a["event_id"] !== undefined || a["integrity"] !== undefined)) && onlyKeys(a, KEYS.timeline)
        && optRe(a["day"], DAY_RE) && optText(a["since"], 20, 40) && optText(a["until"], 20, 40)
        && optText(a["subject"], 1, 64) && optText(a["connector_id"], 1, 64) && optText(a["kind"], 1, 64)
        && optInt(a["limit"], 1, 200) && optText(a["event_id"], 1, 64) && optInt(a["offset"], 0, 100_000)
        && optInt(a["span"], 1, 2_000) && optRe(a["integrity"], SHA256_RE);
    case "graph_neighbors":
      return !scoped && onlyKeys(a, KEYS.graph_neighbors) && optText(a["id"], 1, 64) && optInt(a["depth"], 1, 2) && optSetList(a["kinds"], 3, GRAPH_KINDS);
    case "system_health":
      return onlyKeys(a, KEYS.system_health) && !peekLightMemtConfig(vaultPath).hasRegistry;
    case "context_packet":
      return onlyKeys(a, scoped ? KEYS.packetV2 : KEYS.packet) && !peekLightMemtConfig(vaultPath).hasRegistry
        && optText(a["query"], 1, 512) && optIdList(a["subjects"], 16) && optText(a["since"], 20, 40) && optText(a["until"], 20, 40)
        && optInt(a["budget_tokens"], 50, 2_000) && optSetList(a["include"], 4, PACKET_INCLUDE) && optSet(a["purpose"], PACKET_PURPOSE)
        && optSetList(a["capabilities"], 1, PACKET_CAPS) && optSetList(a["hooks"], 5, PACKET_HOOKS) && optBool(a["retain_prefix"])
        && optRe(a["prior_hash"], SHA256_RE) && optInt(a["epoch"], 0, Number.MAX_SAFE_INTEGER)
        && optText(a["task_event_id"], 1, 64) && optRe(a["task_integrity"], SHA256_RE);
    case "world_view": {
      const op = a["operation"];
      if (op === "describe") return onlyKeys(a, KEYS.worldDescribe);
      return (op === "find_concepts" || op === "find_situations") && onlyKeys(a, KEYS.worldDiscovery) && optText(a["label"], 0, 200);
    }
    default:
      return false;
  }
}

// Use the very same serving functions and the contract negotiated below.
// A scoped first read need not load the write and world dispatch graph.
const FAST_READ_HANDLERS: Partial<Record<Tool, (ctx: ServeContext, args: Record<string, unknown>, contract: ResponseContract) => Promise<ToolPayload>>> = {
  search: async (ctx, a, contract) => (await import("../../core/src/serving/search")).serveSearch(ctx, a as never, contract),
  get_page: async (ctx, a, contract) => (await import("../../core/src/serving/page")).serveGetPage(ctx, a as never, contract),
  query_entities: async (ctx, a, contract) => (await import("../../core/src/serving/entities")).serveEntities(ctx, a as never, contract),
  timeline: async (ctx, a, contract) => (await import("../../core/src/serving/timeline")).serveTimeline(ctx, a as never, contract),
  graph_neighbors: async (ctx, a, contract) => (await import("../../core/src/serving/graph")).serveGraph(ctx, a as never, contract),
  system_health: async (ctx, _, contract) => (await import("../../core/src/serving/health")).serveHealth(ctx, contract),
  context_packet: async (ctx, a) => (await import("../../core/src/serving/packet")).serveContextPacket(ctx, a as never),
};

async function dispatchFastRead(ctx: ServeContext, tool: Tool, rawArgs: Record<string, unknown>): Promise<ToolResult> {
  const started = performance.now();
  const { response_contract, ...args } = rawArgs;
  const scoped = ctx.principal.kind === "agent";
  const effectiveContract = response_contract === undefined && scoped ? ENVELOPE_V2_SCHEMA : response_contract;
  const liveCtx: ServeContext = {
    ...ctx,
    memtHealth: (innerCtx) => {
      try { return emptyMemtHealthSnapshot(peekLightMemtConfig(innerCtx.vaultPath)); }
      catch { return { enabled: true, mode: "unavailable", status: "unavailable" }; }
    },
  };
  try {
    const resolvedContract = negotiateServeContract(liveCtx, tool, args, effectiveContract);
    let envelope: ToolPayload;
    if (tool === "world_view") {
      const { serveWorldView } = await import("../../core/src/serving/world-view");
      const worldArgs = args["operation"] === "describe"
        ? { operation: "describe", valid: { kind: "all" }, knownAt: { kind: "current" } }
        : { operation: args["operation"], label: args["label"] ?? "", valid: { kind: "all" }, knownAt: { kind: "current" } };
      envelope = serveWorldView(liveCtx, worldArgs);
    } else if ((tool === "context_packet" && resolvedContract !== ENVELOPE_SCHEMA) || FAST_READ_HANDLERS[tool] === undefined) {
      envelope = await (await import("../../core/src/serving/dispatch")).dispatchServeTool(liveCtx, tool, args, { response_contract: effectiveContract });
    } else {
      envelope = await FAST_READ_HANDLERS[tool]!(liveCtx, args, resolvedContract);
    }
    return servedResult(envelope, performance.now() - started, !scoped && tool !== "system_health");
  } catch (error) {
    return refusedResult(error);
  }
}

const isRequest = (m: Record<string, unknown>): boolean => "method" in m && "id" in m && m["id"] !== undefined;
const isAnswer = (m: object): boolean => "id" in m && (m as { id: unknown }).id !== undefined && !("method" in m);
const requestKey = (id: unknown): string => JSON.stringify(id);

/** stdout is the protocol channel; readiness goes to stderr. */
export async function runStdio(ctx: ServeContext): Promise<void> {
  let idleTrimTimer: ReturnType<typeof setTimeout> | null = null;
  const clearIdleTrim = (): void => { if (idleTrimTimer !== null) { clearTimeout(idleTrimTimer); idleTrimTimer = null; } };
  const scheduleIdleTrim = (): void => {
    clearIdleTrim();
    idleTrimTimer = setTimeout(() => {
      idleTrimTimer = null;
      if (inFlight === 0) {
        trimServingCaches();
        (globalThis as { Bun?: { gc?: (force?: boolean) => void } }).Bun?.gc?.(false);
      }
    }, IDLE_TRIM_MS);
    idleTrimTimer.unref?.();
  };

  let inFlight = 0, ended = false, closing = false;
  const outstanding = new Set<string>();
  const controllers = new Map<string, AbortController>();
  let stdoutBroken = process.stdout.destroyed || process.stdout.writableEnded;
  let closeSession: (() => void) | null = null;
  let signalStdoutClosed: (() => void) | null = null;
  const stdoutClosed = new Promise<void>((resolve) => { if (stdoutBroken) resolve(); else signalStdoutClosed = resolve; });

  const stopIfOpen = (): void => {
    if (closeSession === null) return;
    clearIdleTrim();
    const stop = closeSession;
    closeSession = null;
    stop();
  };
  const settle = (): void => { if (ended && inFlight === 0) stopIfOpen(); };
  const begin = (id: unknown): AbortController | undefined => {
    if (id === undefined) return undefined;
    clearIdleTrim();
    const key = requestKey(id);
    if (outstanding.has(key)) return controllers.get(key);
    outstanding.add(key);
    const controller = new AbortController();
    controllers.set(key, controller);
    inFlight += 1;
    return controller;
  };
  const end = (id: unknown): void => {
    if (id === undefined) return;
    const key = requestKey(id);
    if (!outstanding.delete(key)) return;
    controllers.delete(key);
    inFlight -= 1;
    if (inFlight === 0 && !ended) scheduleIdleTrim();
    settle();
  };
  const markEnded = (): void => {
    if (ended) return;
    const tail = (lineBuffer + decoder.decode()).replace(/\r$/, "");
    lineBuffer = "";
    if (tail.length > 0) {
      try { const parsed: unknown = JSON.parse(tail); if (isPlainRecord(parsed)) handleMessage(parsed); } catch { /* ignore truncated EOF */ }
    }
    ended = true;
    settle();
  };
  const onStdoutBroken = (): void => {
    if (stdoutBroken) return;
    stdoutBroken = true;
    for (const c of controllers.values()) c.abort();
    signalStdoutClosed?.();
    signalStdoutClosed = null;
    ended = true;
    stopIfOpen();
  };

  process.stdout.on("error", onStdoutBroken);
  process.stdout.once("close", onStdoutBroken);

  let writeQueue: Promise<void> = Promise.resolve();
  const isStdoutDead = (): boolean => stdoutBroken || process.stdout.destroyed || process.stdout.writableEnded;
  const writeStdoutLine = (line: string): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (isStdoutDead()) { reject(new Error("stdout closed")); return; }
      void stdoutClosed.then(() => reject(new Error("stdout closed")));
      try { if (process.stdout.write(line)) resolve(); else process.stdout.once("drain", () => resolve()); }
      catch (error) { reject(error); }
    });

  const sendFrame = (message: object): Promise<void> => {
    const step = writeQueue.then(async () => {
      try {
        if (isStdoutDead()) throw new Error("stdout closed");
        await Promise.race([writeStdoutLine(`${JSON.stringify(message)}\n`), stdoutClosed.then(() => { throw new Error("stdout closed"); })]);
      } finally {
        if (isAnswer(message)) end((message as { id: unknown }).id);
      }
    });
    writeQueue = step.catch(() => undefined);
    return step;
  };

  let initMessage: Record<string, unknown> | null = null;
  let initializedMessage: Record<string, unknown> | null = null;
  type FullBridge = { close: () => Promise<void>; dispatch: (msg: unknown) => void };
  let fullBridge: FullBridge | null = null;
  let fullBridgePromise: Promise<FullBridge> | null = null;

  const ensureFullServer = (): Promise<FullBridge> => {
    if (fullBridge !== null) return Promise.resolve(fullBridge);
    if (fullBridgePromise === null) {
      fullBridgePromise = (async (): Promise<FullBridge> => {
        const { createServer } = await import("./server");
        const server = createServer(ctx);
        let resolveReplay: (() => void) | null = null;
        const replayDone = new Promise<void>((resolve) => { resolveReplay = resolve; });
        type Transport = Parameters<typeof server.connect>[0];
        type Message = Parameters<NonNullable<Transport["onmessage"]>>[0];
        const transport: Transport = {
          start: async () => undefined,
          close: async () => undefined,
          send: async (message) => {
            if ("id" in message && (message as { id: unknown }).id === REPLAY_INIT_ID) {
              resolveReplay?.(); resolveReplay = null; return;
            }
            await sendFrame(message);
          },
        };
        await server.connect(transport);
        if (initMessage !== null) { transport.onmessage?.({ ...initMessage, id: REPLAY_INIT_ID } as Message); await replayDone; }
        if (initializedMessage !== null) transport.onmessage?.(initializedMessage as Message);
        fullBridge = { close: () => server.close(), dispatch: (msg) => { transport.onmessage?.(msg as Message); } };
        return fullBridge;
      })();
    }
    return fullBridgePromise;
  };

  const forwardToFullServer = (message: Record<string, unknown>, controller?: AbortController): void => {
    void ensureFullServer()
      .then((bridge) => { if (!closing && !controller?.signal.aborted) bridge.dispatch(message); })
      .catch(() => { if (isRequest(message)) void sendFrame({ jsonrpc: "2.0", id: message["id"], error: { code: -32603, message: "Internal error" } }); });
  };

  const handleMessage = (message: Record<string, unknown>): void => {
    if (closing) return;
    const method = message["method"];
    if (method === "notifications/cancelled") {
      const params = message["params"];
      const targetId = isPlainRecord(params) ? params["requestId"] : undefined;
      if (targetId !== undefined) { controllers.get(requestKey(targetId))?.abort(); end(targetId); }
      if (fullBridge !== null) fullBridge.dispatch(message);
      else if (fullBridgePromise !== null) void fullBridgePromise.then((b) => { if (!closing) b.dispatch(message); }).catch(() => undefined);
      return;
    }

    const request = isRequest(message);
    const controller = request ? begin(message["id"]) : undefined;
    if (fullBridge !== null) { fullBridge.dispatch(message); return; }
    if (fullBridgePromise !== null) { forwardToFullServer(message, controller); return; }

    if (method === "initialize" && request) {
      initMessage = message;
      const requested = isPlainRecord(message["params"]) ? message["params"]["protocolVersion"] : undefined;
      const protocolVersion = typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : LATEST_PROTOCOL_VERSION;
      void sendFrame({
        jsonrpc: "2.0", id: message["id"],
        result: { protocolVersion, capabilities: { tools: { listChanged: true }, resources: { listChanged: true } }, serverInfo: { name: "kizuki", version: SERVER_VERSION }, instructions: INSTRUCTIONS },
      });
      return;
    }
    if (method === "notifications/initialized") { initializedMessage = message; return; }
    if (method === "ping" && request) { void sendFrame({ jsonrpc: "2.0", id: message["id"], result: {} }); return; }

    if (method === "tools/call" && request) {
      const params = isPlainRecord(message["params"]) ? message["params"] : null;
      const toolName = params?.["name"], rawArgs = params?.["arguments"];
      if (typeof toolName === "string" && canFastHandleCall(toolName, rawArgs, ctx.vaultPath, ctx.principal.kind === "agent")) {
        const id = message["id"];
        void dispatchFastRead(ctx, toolName as Tool, (rawArgs ?? {}) as Record<string, unknown>).then((result) => {
          if (!closing && !controller?.signal.aborted) void sendFrame({ jsonrpc: "2.0", id, result });
        });
        return;
      }
    }
    forwardToFullServer(message, controller);
  };

  const decoder = new TextDecoder("utf-8");
  let lineBuffer = "";
  const onStdinData = (chunk: Buffer | string): void => {
    lineBuffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    for (let nl = lineBuffer.indexOf("\n"); nl !== -1; nl = lineBuffer.indexOf("\n")) {
      const rawLine = lineBuffer.slice(0, nl).replace(/\r$/, "");
      lineBuffer = lineBuffer.slice(nl + 1);
      if (rawLine.length === 0) continue;
      try { const parsed: unknown = JSON.parse(rawLine); if (isPlainRecord(parsed)) handleMessage(parsed); } catch { continue; }
    }
  };

  const drained = async (): Promise<void> => {
    await writeQueue;
    if (isStdoutDead()) return;
    await Promise.race([stdoutClosed, new Promise<void>((resolve) => { try { process.stdout.write("", () => resolve()); } catch { resolve(); } })]);
  };

  const name = ctx.principal.kind === "owner" ? "owner" : ctx.principal.agent.name;
  process.stderr.write(`kizuki-mcp ready principal=${name} tools=${TOOLS.length}\n`);

  await new Promise<void>((resolve) => {
    const cleanup = (): void => {
      clearIdleTrim();
      process.stdin.off("data", onStdinData);
      process.stdin.off("end", markEnded);
      process.stdin.off("close", markEnded);
      process.stdout.off("error", onStdoutBroken);
      process.stdout.off("close", onStdoutBroken);
      process.stdin.pause();
    };
    closeSession = () => {
      closing = true;
      clearIdleTrim();
      for (const c of controllers.values()) c.abort();
      void drained()
        .finally(async () => {
          try {
            const bridge = fullBridge ?? (fullBridgePromise !== null ? await fullBridgePromise : null);
            if (bridge !== null) await bridge.close();
          } catch { /* Shutdown never blocks on transport close errors. */ }
        })
        .finally(() => { cleanup(); resolve(); });
    };
    process.stdin.on("data", onStdinData);
    process.stdin.once("end", markEnded);
    process.stdin.once("close", markEnded);
    if (stdoutBroken) stopIfOpen();
    else if (process.stdin.readableEnded || process.stdin.destroyed) markEnded();
    else process.stdin.resume();
  });
}
