import { TOOLS, type Tool } from "../../core/src/agents/types";
import { isLedgerBusy } from "../../core/src/ledger/busy";
import { trimServingCaches } from "../../core/src/serving/canon";
import { negotiateServeContract } from "../../core/src/serving/contract";
import { ENVELOPE_SCHEMA, ENVELOPE_V2_SCHEMA, ServeError } from "../../core/src/serving/types";
import type { Envelope, EnvelopeV2, QuotedChunk, QuotedPageChunk, ServeContext } from "../../core/src/serving/types";
import { scopedWriterRefusal } from "../../core/src/serving/v2/writer-refusal";
import type { WorldViewEnvelope } from "../../core/src/serving/world-view";
import { INSTRUCTIONS, emptyMemtHealthSnapshot, peekLightMemtConfig } from "./tool-policy";
import { SERVER_VERSION } from "./version";

const LATEST_PROTOCOL_VERSION = "2025-11-25";
const SUPPORTED_PROTOCOL_VERSIONS: ReadonlySet<string> = new Set([
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
  "2024-10-07",
]);
const BUSY_RETRY_AFTER_SECONDS = 1;
const REPLAY_INIT_ID = "__kizuki_stdio_replay_init__";
const IDLE_TRIM_MS = 60_000;

const FAST_READ_TOOLS: ReadonlySet<string> = new Set([
  "search",
  "get_page",
  "query_entities",
  "timeline",
  "graph_neighbors",
  "system_health",
  "context_packet",
  "world_view",
]);

const SHA256_RE = /^[0-9a-f]{64}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const SCOPES = new Set(["canon", "ledger", "all"]);
const ENTITY_TYPES = new Set(["person", "org", "project", "place", "topic"]);
const GRAPH_KINDS = new Set(["wikilink", "subject", "source"]);
const PACKET_INCLUDE = new Set(["canon", "graph", "timeline", "claims"]);
const PACKET_PURPOSE = new Set(["session", "recall", "correction", "audit"]);
const PACKET_HOOKS = new Set(["session_start", "turn", "pre_compaction", "post_compaction", "session_end"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isBoundedText(value: unknown, min: number, max: number): value is string {
  return typeof value === "string" && value.length >= min && value.length <= max;
}

function isBoundedInt(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function isIdList(value: unknown, maxItems: number): boolean {
  return Array.isArray(value) && value.length <= maxItems && value.every((item) => isBoundedText(item, 1, 64));
}

function onlyKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key in obj) {
    if (Object.hasOwn(obj, key) && !allowed.has(key)) return false;
  }
  return true;
}

const SEARCH_KEYS = new Set(["query", "scope", "limit", "types", "subjects", "since", "until", "full_text", "response_contract"]);
const GET_PAGE_KEYS = new Set(["id", "path", "response_contract"]);
const ENTITIES_KEYS = new Set(["type", "name", "limit", "response_contract"]);
const TIMELINE_KEYS = new Set(["day", "since", "until", "subject", "connector_id", "kind", "limit", "event_id", "offset", "span", "integrity", "response_contract"]);
const GRAPH_KEYS = new Set(["id", "depth", "kinds", "response_contract"]);
const HEALTH_KEYS = new Set(["response_contract"]);
const PACKET_KEYS = new Set([
  "query", "subjects", "since", "until", "budget_tokens", "include", "purpose",
  "capabilities", "hooks", "retain_prefix", "prior_hash", "epoch",
  "task_event_id", "task_integrity", "response_contract",
]);

const PACKET_V2_FAST_KEYS = new Set(["query", "since", "until", "budget_tokens", "include", "purpose", "response_contract"]);
const WORLD_DISCOVERY_KEYS = new Set(["operation", "label", "response_contract"]);
const WORLD_DESCRIBE_KEYS = new Set(["operation", "response_contract"]);

/**
 * Returns true only when args strictly conform to the fast-path subset of the
 * tool's Zod input schema. Any unknown key, scoped reference object, or
 * non-conforming value returns false so the full SDK server handles exact
 * protocol validation errors identically.
 */
function canFastHandleCall(tool: string, rawArgs: unknown, vaultPath: string, scoped: boolean): boolean {
  if (!FAST_READ_TOOLS.has(tool)) return false;
  const args = rawArgs === undefined ? {} : rawArgs;
  if (!isPlainRecord(args)) return false;
  switch (tool) {
    case "search":
      return (
        onlyKeys(args, SEARCH_KEYS) &&
        isBoundedText(args["query"], 1, 512) &&
        (args["scope"] === undefined || (typeof args["scope"] === "string" && SCOPES.has(args["scope"]))) &&
        (args["limit"] === undefined || isBoundedInt(args["limit"], 1, 50)) &&
        (args["types"] === undefined || isIdList(args["types"], 16)) &&
        (scoped ? args["subjects"] === undefined : (args["subjects"] === undefined || isIdList(args["subjects"], 16))) &&
        (args["since"] === undefined || isBoundedText(args["since"], 20, 40)) &&
        (args["until"] === undefined || isBoundedText(args["until"], 20, 40)) &&
        (args["full_text"] === undefined || typeof args["full_text"] === "boolean")
      );
    case "get_page":
      if (scoped) return false;
      return (
        onlyKeys(args, GET_PAGE_KEYS) &&
        (args["id"] === undefined || isBoundedText(args["id"], 1, 256)) &&
        (args["path"] === undefined || isBoundedText(args["path"], 4, 256))
      );
    case "query_entities":
      return (
        onlyKeys(args, ENTITIES_KEYS) &&
        (args["type"] === undefined || (typeof args["type"] === "string" && ENTITY_TYPES.has(args["type"]))) &&
        (args["name"] === undefined || isBoundedText(args["name"], 1, 128)) &&
        (args["limit"] === undefined || isBoundedInt(args["limit"], 1, 50))
      );
    case "timeline":
      if (scoped && (args["event_id"] !== undefined || args["integrity"] !== undefined)) return false;
      return (
        onlyKeys(args, TIMELINE_KEYS) &&
        (args["day"] === undefined || (typeof args["day"] === "string" && DAY_RE.test(args["day"]))) &&
        (args["since"] === undefined || isBoundedText(args["since"], 20, 40)) &&
        (args["until"] === undefined || isBoundedText(args["until"], 20, 40)) &&
        (args["subject"] === undefined || isBoundedText(args["subject"], 1, 64)) &&
        (args["connector_id"] === undefined || isBoundedText(args["connector_id"], 1, 64)) &&
        (args["kind"] === undefined || isBoundedText(args["kind"], 1, 64)) &&
        (args["limit"] === undefined || isBoundedInt(args["limit"], 1, 200)) &&
        (args["event_id"] === undefined || isBoundedText(args["event_id"], 1, 64)) &&
        (args["offset"] === undefined || isBoundedInt(args["offset"], 0, 100_000)) &&
        (args["span"] === undefined || isBoundedInt(args["span"], 1, 2_000)) &&
        (args["integrity"] === undefined || (typeof args["integrity"] === "string" && SHA256_RE.test(args["integrity"])))
      );
    case "graph_neighbors":
      if (scoped) return false;
      return (
        onlyKeys(args, GRAPH_KEYS) &&
        (args["id"] === undefined || isBoundedText(args["id"], 1, 64)) &&
        (args["depth"] === undefined || isBoundedInt(args["depth"], 1, 2)) &&
        (args["kinds"] === undefined ||
          (Array.isArray(args["kinds"]) &&
            args["kinds"].length <= 3 &&
            args["kinds"].every((k) => typeof k === "string" && GRAPH_KINDS.has(k))))
      );
    case "system_health":
      return onlyKeys(args, HEALTH_KEYS) && !peekLightMemtConfig(vaultPath).hasRegistry;
    case "context_packet":
      return (
        onlyKeys(args, scoped ? PACKET_V2_FAST_KEYS : PACKET_KEYS) &&
        !peekLightMemtConfig(vaultPath).hasRegistry &&
        (args["query"] === undefined || isBoundedText(args["query"], 1, 512)) &&
        (args["subjects"] === undefined || isIdList(args["subjects"], 16)) &&
        (args["since"] === undefined || isBoundedText(args["since"], 20, 40)) &&
        (args["until"] === undefined || isBoundedText(args["until"], 20, 40)) &&
        (args["budget_tokens"] === undefined || isBoundedInt(args["budget_tokens"], 50, 2_000)) &&
        (args["include"] === undefined ||
          (Array.isArray(args["include"]) &&
            args["include"].length <= 4 &&
            args["include"].every((v) => typeof v === "string" && PACKET_INCLUDE.has(v)))) &&
        (args["purpose"] === undefined || (typeof args["purpose"] === "string" && PACKET_PURPOSE.has(args["purpose"]))) &&
        (args["capabilities"] === undefined ||
          (Array.isArray(args["capabilities"]) &&
            args["capabilities"].length <= 1 &&
            args["capabilities"].every((v) => v === "delta"))) &&
        (args["hooks"] === undefined ||
          (Array.isArray(args["hooks"]) &&
            args["hooks"].length <= 5 &&
            args["hooks"].every((v) => typeof v === "string" && PACKET_HOOKS.has(v)))) &&
        (args["retain_prefix"] === undefined || typeof args["retain_prefix"] === "boolean") &&
        (args["prior_hash"] === undefined || (typeof args["prior_hash"] === "string" && SHA256_RE.test(args["prior_hash"]))) &&
        (args["epoch"] === undefined || isBoundedInt(args["epoch"], 0, Number.MAX_SAFE_INTEGER)) &&
        (args["task_event_id"] === undefined || isBoundedText(args["task_event_id"], 1, 64)) &&
        (args["task_integrity"] === undefined || (typeof args["task_integrity"] === "string" && SHA256_RE.test(args["task_integrity"])))
      );
    case "world_view": {
      const op = args["operation"];
      if (op === "describe") return onlyKeys(args, WORLD_DESCRIBE_KEYS);
      if (op === "find_concepts" || op === "find_situations") {
        return (
          onlyKeys(args, WORLD_DISCOVERY_KEYS) &&
          (args["label"] === undefined || isBoundedText(args["label"], 0, 200))
        );
      }
      return false;
    }
    default:
      return false;
  }
}

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
};

function served(
  envelope: Envelope<unknown, QuotedChunk | QuotedPageChunk> | EnvelopeV2 | WorldViewEnvelope | Record<string, unknown>,
  latencyMs: number,
  includeMeta: boolean,
): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(envelope) }],
    structuredContent: envelope as Record<string, unknown>,
    ...(includeMeta ? { _meta: { latency_ms: Math.round(latencyMs * 100) / 100 } } : {}),
  };
}

function refused(error: unknown): ToolResult {
  const writer = scopedWriterRefusal(error);
  if (writer !== null) return { content: [{ type: "text", text: JSON.stringify(writer) }], isError: true };
  const payload =
    error instanceof ServeError
      ? {
          error: error.code,
          message: error.message,
          retry_after_seconds: error.retry_after_seconds,
        }
      : isLedgerBusy(error)
        ? {
            error: "busy",
            message: "the ledger is busy while another writer holds it; retry this call",
            retry_after_seconds: BUSY_RETRY_AFTER_SECONDS,
          }
        : {
            error: "error",
            message: "serving failed",
            retry_after_seconds: null,
          };
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    isError: true,
  };
}

async function dispatchFastRead(
  ctx: ServeContext,
  tool: Tool,
  rawArgs: Record<string, unknown>,
): Promise<ToolResult> {
  const started = performance.now();
  const { response_contract, ...args } = rawArgs;
  const scoped = ctx.principal.kind === "agent";
  const effectiveContract = response_contract === undefined && scoped ? ENVELOPE_V2_SCHEMA : response_contract;
  const liveCtx: ServeContext = {
    ...ctx,
    memtHealth: (innerCtx) => {
      try {
        return emptyMemtHealthSnapshot(peekLightMemtConfig(innerCtx.vaultPath));
      } catch {
        return { enabled: true, mode: "unavailable", status: "unavailable" };
      }
    },
  };
  try {
    const resolvedContract = negotiateServeContract(liveCtx, tool, args, effectiveContract);
    let envelope: Envelope<unknown, QuotedChunk | QuotedPageChunk> | EnvelopeV2 | WorldViewEnvelope;
    if (tool === "world_view") {
      const { serveWorldView } = await import("../../core/src/serving/world-view");
      const worldArgs = args["operation"] === "describe"
        ? { operation: "describe", valid: { kind: "all" }, knownAt: { kind: "current" } }
        : { operation: args["operation"], label: args["label"] ?? "", valid: { kind: "all" }, knownAt: { kind: "current" } };
      envelope = serveWorldView(liveCtx, worldArgs);
    } else if (resolvedContract !== ENVELOPE_SCHEMA) {
      const { dispatchServeTool } = await import("../../core/src/serving/dispatch");
      envelope = await dispatchServeTool(liveCtx, tool, args, { response_contract: effectiveContract });
    } else {
      switch (tool) {
        case "search": {
          const { serveSearch } = await import("../../core/src/serving/search");
          envelope = await serveSearch(liveCtx, args as Parameters<typeof serveSearch>[1]);
          break;
        }
        case "get_page": {
          const { serveGetPage } = await import("../../core/src/serving/page");
          envelope = serveGetPage(liveCtx, args as Parameters<typeof serveGetPage>[1]);
          break;
        }
        case "query_entities": {
          const { serveEntities } = await import("../../core/src/serving/entities");
          envelope = serveEntities(liveCtx, args as Parameters<typeof serveEntities>[1]);
          break;
        }
        case "timeline": {
          const { serveTimeline } = await import("../../core/src/serving/timeline");
          envelope = serveTimeline(liveCtx, args as Parameters<typeof serveTimeline>[1]);
          break;
        }
        case "graph_neighbors": {
          const { serveGraph } = await import("../../core/src/serving/graph");
          envelope = await serveGraph(liveCtx, args as Parameters<typeof serveGraph>[1]);
          break;
        }
        case "system_health": {
          const { serveHealth } = await import("../../core/src/serving/health");
          envelope = serveHealth(liveCtx);
          break;
        }
        case "context_packet": {
          const { serveContextPacket } = await import("../../core/src/serving/packet");
          envelope = await serveContextPacket(liveCtx, args as Parameters<typeof serveContextPacket>[1]);
          break;
        }
        default: {
          const { dispatchServeTool } = await import("../../core/src/serving/dispatch");
          envelope = await dispatchServeTool(liveCtx, tool, args, { response_contract: effectiveContract });
        }
      }
    }
    return served(envelope, performance.now() - started, !scoped && tool !== "system_health");
  } catch (error) {
    return refused(error);
  }
}

function isRequest(message: Record<string, unknown>): boolean {
  return "method" in message && "id" in message && message["id"] !== undefined;
}

function isAnswer(message: object): boolean {
  return "id" in message && (message as { id: unknown }).id !== undefined && !("method" in message);
}

function cancelledRequestId(message: Record<string, unknown>): unknown {
  const params = message["params"];
  if (typeof params !== "object" || params === null || !("requestId" in params)) return undefined;
  return (params as { requestId: unknown }).requestId;
}

function requestKey(id: unknown): string {
  return JSON.stringify(id);
}

/**
 * stdout is the protocol channel and nothing else writes to it. The one
 * readiness line goes to stderr, where a harness can see it without
 * corrupting the stream.
 */
export async function runStdio(ctx: ServeContext): Promise<void> {
  let idleTrimTimer: ReturnType<typeof setTimeout> | null = null;
  const clearIdleTrim = (): void => {
    if (idleTrimTimer !== null) {
      clearTimeout(idleTrimTimer);
      idleTrimTimer = null;
    }
  };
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

  let inFlight = 0;
  const outstanding = new Set<string>();
  const controllers = new Map<string, AbortController>();
  let ended = false;
  let closing = false;
  let stdoutBroken = process.stdout.destroyed || process.stdout.writableEnded;
  let closeSession: (() => void) | null = null;
  let signalStdoutClosed: (() => void) | null = null;
  const stdoutClosed = new Promise<void>((resolve) => {
    if (stdoutBroken) {
      resolve();
      return;
    }
    signalStdoutClosed = resolve;
  });

  const settle = (): void => {
    if (!ended || inFlight > 0 || closeSession === null) return;
    clearIdleTrim();
    const stop = closeSession;
    closeSession = null;
    stop();
  };
  const forceClose = (): void => {
    if (closeSession === null) return;
    clearIdleTrim();
    const stop = closeSession;
    closeSession = null;
    stop();
  };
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
    if (!outstanding.has(key)) return;
    outstanding.delete(key);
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
      try {
        const parsed: unknown = JSON.parse(tail);
        if (isPlainRecord(parsed)) handleMessage(parsed);
      } catch {
        // Ignore truncated trailing bytes on EOF.
      }
    }
    ended = true;
    settle();
  };
  const onStdoutBroken = (): void => {
    if (stdoutBroken) return;
    stdoutBroken = true;
    for (const controller of controllers.values()) controller.abort();
    signalStdoutClosed?.();
    signalStdoutClosed = null;
    ended = true;
    forceClose();
  };

  process.stdout.on("error", onStdoutBroken);
  process.stdout.once("close", onStdoutBroken);

  // Serialize stdout frame emission so concurrent tool calls execute in
  // parallel without interleaving writes or dropping tails on pipe close.
  let writeQueue: Promise<void> = Promise.resolve();
  const writeStdoutLine = (line: string): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (stdoutBroken || process.stdout.destroyed || process.stdout.writableEnded) {
        reject(new Error("stdout closed"));
        return;
      }
      const onBroken = (): void => reject(new Error("stdout closed"));
      void stdoutClosed.then(onBroken);
      try {
        const flushed = process.stdout.write(line);
        if (flushed) resolve();
        else process.stdout.once("drain", () => resolve());
      } catch (error) {
        reject(error);
      }
    });

  const sendFrame = (message: object): Promise<void> => {
    const step = writeQueue.then(async () => {
      try {
        if (stdoutBroken || process.stdout.destroyed || process.stdout.writableEnded) {
          throw new Error("stdout closed");
        }
        await Promise.race([
          writeStdoutLine(`${JSON.stringify(message)}\n`),
          stdoutClosed.then(() => {
            throw new Error("stdout closed");
          }),
        ]);
      } finally {
        if (isAnswer(message)) end((message as { id: unknown }).id);
      }
    });
    writeQueue = step.catch(() => undefined);
    return step;
  };

  // Lazy full-server bridge: only instantiated if a request requires tools/list,
  // world_view, write tools, MemT/Ontology tools, or full SDK/Zod error reporting.
  let initMessage: Record<string, unknown> | null = null;
  let initializedMessage: Record<string, unknown> | null = null;
  type FullBridge = {
    close: () => Promise<void>;
    dispatch: (msg: unknown) => void;
  };
  let fullBridge: FullBridge | null = null;
  let fullBridgePromise: Promise<FullBridge> | null = null;

  const ensureFullServer = (): Promise<FullBridge> => {
    if (fullBridge !== null) return Promise.resolve(fullBridge);
    if (fullBridgePromise === null) {
      fullBridgePromise = (async (): Promise<FullBridge> => {
        const { createServer } = await import("./server");
        const server = createServer(ctx);
        let resolveReplay: (() => void) | null = null;
        const replayDone = new Promise<void>((resolve) => {
          resolveReplay = resolve;
        });
        type Transport = Parameters<typeof server.connect>[0];
        type Message = Parameters<NonNullable<Transport["onmessage"]>>[0];
        const transport: Transport = {
          start: async () => undefined,
          close: async () => undefined,
          send: async (message) => {
            if ("id" in message && (message as { id: unknown }).id === REPLAY_INIT_ID) {
              resolveReplay?.();
              resolveReplay = null;
              return;
            }
            await sendFrame(message);
          },
        };
        await server.connect(transport);
        if (initMessage !== null) {
          transport.onmessage?.({ ...initMessage, id: REPLAY_INIT_ID } as Message);
          await replayDone;
        }
        if (initializedMessage !== null) {
          transport.onmessage?.(initializedMessage as Message);
        }
        fullBridge = {
          close: () => server.close(),
          dispatch: (msg) => {
            transport.onmessage?.(msg as Message);
          },
        };
        return fullBridge;
      })();
    }
    return fullBridgePromise;
  };

  const forwardToFullServer = (message: Record<string, unknown>, controller?: AbortController): void => {
    void ensureFullServer()
      .then((bridge) => {
        if (closing || controller?.signal.aborted) return;
        bridge.dispatch(message);
      })
      .catch(() => {
        if (isRequest(message)) {
          void sendFrame({
            jsonrpc: "2.0",
            id: message["id"],
            error: { code: -32603, message: "Internal error" },
          });
        }
      });
  };

  const handleMessage = (message: Record<string, unknown>): void => {
    if (closing) return;
    const method = message["method"];
    if (method === "notifications/cancelled") {
      const targetId = cancelledRequestId(message);
      if (targetId !== undefined) {
        const key = requestKey(targetId);
        controllers.get(key)?.abort();
        end(targetId);
      }
      if (fullBridge !== null) fullBridge.dispatch(message);
      else if (fullBridgePromise !== null) {
        void fullBridgePromise.then((bridge) => {
          if (!closing) bridge.dispatch(message);
        }).catch(() => undefined);
      }
      return;
    }

    const request = isRequest(message);
    const controller = request ? begin(message["id"]) : undefined;

    if (fullBridge !== null) {
      fullBridge.dispatch(message);
      return;
    }
    if (fullBridgePromise !== null) {
      forwardToFullServer(message, controller);
      return;
    }

    if (method === "initialize" && request) {
      initMessage = message;
      const params = isPlainRecord(message["params"]) ? message["params"] : {};
      const requested = params["protocolVersion"];
      const protocolVersion =
        typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.has(requested)
          ? requested
          : LATEST_PROTOCOL_VERSION;
      void sendFrame({
        jsonrpc: "2.0",
        id: message["id"],
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: true }, resources: { listChanged: true } },
          serverInfo: { name: "kizuki", version: SERVER_VERSION },
          instructions: INSTRUCTIONS,
        },
      });
      return;
    }

    if (method === "notifications/initialized") {
      initializedMessage = message;
      return;
    }

    if (method === "ping" && request) {
      void sendFrame({ jsonrpc: "2.0", id: message["id"], result: {} });
      return;
    }

    if (method === "tools/call" && request) {
      const params = isPlainRecord(message["params"]) ? message["params"] : null;
      const toolName = params?.["name"];
      const rawArgs = params?.["arguments"];
      if (typeof toolName === "string" && canFastHandleCall(toolName, rawArgs, ctx.vaultPath, ctx.principal.kind === "agent")) {
        const id = message["id"];
        const args = (rawArgs ?? {}) as Record<string, unknown>;
        void dispatchFastRead(ctx, toolName as Tool, args).then((result) => {
          if (closing || controller?.signal.aborted) return;
          void sendFrame({ jsonrpc: "2.0", id, result });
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
    for (;;) {
      const newline = lineBuffer.indexOf("\n");
      if (newline === -1) break;
      const rawLine = lineBuffer.slice(0, newline).replace(/\r$/, "");
      lineBuffer = lineBuffer.slice(newline + 1);
      if (rawLine.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawLine);
      } catch {
        continue;
      }
      if (isPlainRecord(parsed)) handleMessage(parsed);
    }
  };

  const drained = async (): Promise<void> => {
    await writeQueue;
    if (stdoutBroken || process.stdout.destroyed || process.stdout.writableEnded) return;
    await Promise.race([
      stdoutClosed,
      new Promise<void>((resolve) => {
        try {
          process.stdout.write("", () => resolve());
        } catch {
          resolve();
        }
      }),
    ]);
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
      for (const controller of controllers.values()) controller.abort();
      void drained()
        .finally(async () => {
          try {
            if (fullBridge !== null) await fullBridge.close();
            else if (fullBridgePromise !== null) await (await fullBridgePromise).close();
          } catch {
            // Shutdown never blocks on transport close errors.
          }
        })
        .finally(() => {
          cleanup();
          resolve();
        });
    };
    process.stdin.on("data", onStdinData);
    process.stdin.once("end", markEnded);
    process.stdin.once("close", markEnded);
    if (stdoutBroken) {
      forceClose();
    } else if (process.stdin.readableEnded || process.stdin.destroyed) {
      markEnded();
    } else {
      process.stdin.resume();
    }
  });
}
