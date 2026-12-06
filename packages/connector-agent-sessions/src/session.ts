import { createHash } from "node:crypto";
import { EVENT_SCHEMA, isPlainObject } from "@kizuki/core";
import type { CaptureEventInput } from "@kizuki/core";
import { boundScrubText } from "@kizuki/core/internal";
import type { SessionFlavor, SessionsConnectorId } from "./config";
import { MAX_TEXT_BYTES, boundScan, redact, sanitize, truncateUtf8, wellFormed } from "./scrub";
import { dropScaffolding } from "./scaffolding";

const SELF_CONTEXT_MARKERS = ["KIZUKI CONTEXT v1", "KIZUKI CONTEXT v2"] as const;
const OWN_TOOL_PREFIX = "mcp__kizuki__";
const HARNESS_TEXT = ["# AGENTS.md instructions"];
const HEADLESS_ENTRYPOINTS = new Set(["print", "sdk", "sdk-cli", "sdk-ts", "sdk-py"]);
const IDENTIFIER = /^[A-Za-z0-9._:-]{1,128}$/;
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T/;
const MAX_TOOL_NAMES = 16;
const MAX_LABEL_CHARS = 256;
const MAX_LABEL_SCAN = 2048;

export interface SessionOptions {
  flavor: SessionFlavor;
  connectorId: SessionsConnectorId;
  relpath: string;
  includeSubagents: boolean;
  includeHeadless?: boolean;
  initialHeadless?: boolean;
  excludeCwd: readonly string[];
  observedAt: string;
}

export type LineOutcome = { event: CaptureEventInput; redactions: number } | { skip: string };

interface Turn {
  role: "user" | "assistant";
  sessionId: string;
  recordId: string;
  parentId: string | null;
  occurredAt: string;
  text: string;
  cwd: string | null;
  gitBranch: string | null;
  entrypoint: string | null;
  sidechain: boolean;
  toolNames: string[];
}

interface RawTurn {
  role: "user" | "assistant";
  sessionId: unknown;
  recordId: unknown;
  parentId?: unknown;
  timestamp: unknown;
  content: unknown;
  textTypes: readonly string[];
  cwd: unknown;
  gitBranch: unknown;
  entrypoint?: unknown;
  sidechain?: boolean;
}

export class SessionReader {
  readonly #options: SessionOptions;
  #headless: boolean;
  #meta = { sessionId: null as string | null, cwd: null as string | null, gitBranch: null as string | null };

  constructor(options: SessionOptions) {
    this.#options = options;
    this.#headless = options.initialHeadless ?? false;
  }

  get headless(): boolean { return this.#headless; }

  read(line: number, text: string, emit: boolean): LineOutcome | null {
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { return { skip: "not_json" }; }
    if (!isPlainObject(raw)) return { skip: "not_json" };
    const turn = this.#options.flavor === "claude-code" ? this.#claudeTurn(raw) : this.#codexTurn(raw, line);
    if (turn === null || !emit) return null;
    return "skip" in turn ? turn : this.#event(turn, line);
  }

  #claudeTurn(raw: Record<string, unknown>): Turn | { skip: string } {
    if (typeof raw["entrypoint"] === "string") this.#headless = HEADLESS_ENTRYPOINTS.has(raw["entrypoint"]);
    if (this.#headless && this.#options.includeHeadless === false) return { skip: "headless" };
    const type = raw["type"];
    if (type !== "user" && type !== "assistant") return { skip: "ignored_type" };
    if (raw["isMeta"] === true) return { skip: "meta" };
    if (raw["isCompactSummary"] === true) return { skip: "compact_summary" };
    const sidechain = raw["isSidechain"] === true;
    if (sidechain && !this.#options.includeSubagents) return { skip: "sidechain" };
    if (!isPlainObject(raw["message"])) return { skip: "no_text" };
    return this.#finish({
      role: type, sessionId: raw["sessionId"], recordId: raw["uuid"], parentId: raw["parentUuid"],
      timestamp: raw["timestamp"], content: raw["message"]["content"], textTypes: ["text"],
      cwd: raw["cwd"], gitBranch: raw["gitBranch"], entrypoint: raw["entrypoint"], sidechain,
    });
  }

  #codexTurn(raw: Record<string, unknown>, line: number): Turn | { skip: string } | null {
    const payload = raw["payload"];
    if (raw["type"] === "session_meta" && isPlainObject(payload)) {
      this.#headless = payload["source"] === "exec" || payload["originator"] === "codex_exec";
      this.#meta = {
        sessionId: str(payload["id"]),
        cwd: str(payload["cwd"]),
        gitBranch: isPlainObject(payload["git"]) ? str(payload["git"]["branch"]) : null,
      };
      return null;
    }
    if (raw["type"] !== "response_item" || !isPlainObject(payload) || payload["type"] !== "message") return { skip: "ignored_type" };
    if (this.#headless && this.#options.includeHeadless === false) return { skip: "headless" };
    const role = payload["role"];
    if (role !== "user" && role !== "assistant") return { skip: "other_role" };
    return this.#finish({
      role,
      sessionId: this.#meta.sessionId ?? this.#options.relpath.split("/").pop()!.replace(/\.jsonl$/, ""),
      recordId: `L${line}`, timestamp: raw["timestamp"], content: payload["content"],
      textTypes: ["input_text", "output_text"], cwd: this.#meta.cwd, gitBranch: this.#meta.gitBranch,
    });
  }

  #finish(raw: RawTurn): Turn | { skip: string } {
    const texts: string[] = [];
    const toolNames: string[] = [];
    const blocks = typeof raw.content === "string" ? [{ type: raw.textTypes[0], text: raw.content }] : raw.content;
    for (const block of Array.isArray(blocks) ? blocks : []) {
      if (!isPlainObject(block)) continue;
      const { type: kind, text, name } = block;
      if (typeof kind === "string" && raw.textTypes.includes(kind) && typeof text === "string") {
        if (!HARNESS_TEXT.some((prefix) => text.trimStart().startsWith(prefix))) texts.push(text);
      } else if (
        kind === "tool_use" && typeof name === "string" && TOOL_NAME.test(name) &&
        !name.startsWith(OWN_TOOL_PREFIX) && !toolNames.includes(name) && toolNames.length < MAX_TOOL_NAMES
      ) {
        toolNames.push(name);
      }
    }
    const text = texts.join("\n\n");
    if (text.trim() === "") return { skip: "no_text" };
    const cwd = str(raw.cwd);
    if (cwd !== null && this.#options.excludeCwd.some((p) => cwd === p || cwd.startsWith(p.endsWith("/") ? p : `${p}/`))) {
      return { skip: "excluded_cwd" };
    }
    const sessionId = str(raw.sessionId), recordId = str(raw.recordId);
    if (sessionId === null || !IDENTIFIER.test(sessionId) || recordId === null || !IDENTIFIER.test(recordId)) {
      return { skip: "bad_identity" };
    }
    const occurredAt = timestamp(raw.timestamp);
    if (occurredAt === null) return { skip: "bad_timestamp" };
    const parentId = str(raw.parentId);
    return {
      role: raw.role, sessionId, recordId,
      parentId: parentId !== null && IDENTIFIER.test(parentId) ? parentId : null,
      occurredAt, text, cwd, gitBranch: str(raw.gitBranch), entrypoint: str(raw.entrypoint),
      sidechain: raw.sidechain === true, toolNames,
    };
  }

  #event(turn: Turn, line: number): LineOutcome {
    const bounded = boundScan(turn.text);
    const sanitized = sanitize(bounded.text);
    const spoken = dropScaffolding(sanitized.text);
    if (SELF_CONTEXT_MARKERS.some((marker) => spoken.includes(marker))) return { skip: "self_context" };
    const scrubbed = redact(spoken);
    if (scrubbed.text.trim() === "") return { skip: "no_text" };
    const cut = truncateUtf8(scrubbed.text, MAX_TEXT_BYTES);
    const redactions = Object.values(scrubbed.redactions).reduce((total, n) => total + n, 0);
    const subjects: CaptureEventInput["subjects"] = [{ subject_id: `session-role:${turn.role}`, role: "from" }];
    const metadata: Record<string, unknown> = {
      session_id: turn.sessionId,
      is_sidechain: turn.sidechain,
      source_file: label(basename(this.#options.relpath), 256),
      line,
      tool_names: turn.toolNames,
    };
    if (this.#options.flavor === "claude-code") {
      metadata["uuid"] = turn.recordId;
      if (turn.parentId !== null) metadata["parent_uuid"] = turn.parentId;
    }
    if (turn.cwd !== null) {
      const project = label(basename(turn.cwd));
      subjects.push({ subject_id: `project:${createHash("sha256").update(turn.cwd).digest("hex").slice(0, 12)}`, role: "about", display_name: project });
      metadata["cwd_basename"] = project;
    }
    if (turn.gitBranch !== null) metadata["git_branch"] = label(turn.gitBranch);
    if (turn.entrypoint !== null) metadata["entrypoint"] = label(turn.entrypoint);
    if (redactions > 0) metadata["redactions"] = scrubbed.redactions;
    if (cut.truncated || bounded.truncated) metadata["text_truncated"] = true;
    if (sanitized.changed) metadata["text_sanitized"] = true;
    return {
      event: {
        schema: EVENT_SCHEMA, connector_id: this.#options.connectorId,
        source_record_id: `${turn.sessionId}/${turn.recordId}`, kind: "message",
        occurred_at: turn.occurredAt, observed_at: this.#options.observedAt,
        text: cut.text, subjects, deleted: false, attachments: [], metadata,
      },
      redactions,
    };
  }
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const basename = (cwd: string): string => cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd;
const label = (v: string, max = MAX_LABEL_CHARS): string =>
  wellFormed(redact(sanitize(boundScrubText(v, MAX_LABEL_SCAN).text).text).text.slice(0, max));

function timestamp(value: unknown): string | null {
  if (typeof value !== "string" || !TIMESTAMP.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}
