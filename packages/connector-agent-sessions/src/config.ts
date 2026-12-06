import path from "node:path";
import { KizukiError, isPlainObject } from "@kizuki/core";

export const CLAUDE_CODE_SESSIONS_CONNECTOR_ID = "kizuki.claude-code-sessions" as const;
export const CODEX_SESSIONS_CONNECTOR_ID = "kizuki.codex-sessions" as const;

export type SessionFlavor = "claude-code" | "codex";
export type SessionsConnectorId = typeof CLAUDE_CODE_SESSIONS_CONNECTOR_ID | typeof CODEX_SESSIONS_CONNECTOR_ID;

export interface AgentSessionsConfig {
  path: string;
  include_subagents?: boolean;
  include_headless?: boolean;
  exclude_cwd?: readonly string[];
}

export interface ParsedAgentSessionsConfig {
  path: string;
  include_subagents: boolean;
  include_headless: boolean;
  exclude_cwd: readonly string[];
}

const KEYS = new Set(["path", "include_subagents", "include_headless", "exclude_cwd"]);

export function parseConfig(id: SessionsConnectorId, config: unknown): ParsedAgentSessionsConfig {
  const fail = (detail: string): never => { throw new KizukiError("misconfigured", `${id}: ${detail}`); };
  if (!isPlainObject(config)) return fail("config must be an object");
  if (Object.keys(config).some((k) => !KEYS.has(k))) return fail("config contains an unknown key");
  const { path: configured, include_subagents: subagents, include_headless: headless, exclude_cwd: excluded } = config;
  if (typeof configured !== "string" || configured.length === 0) return fail("config.path must be a non-empty string");
  if (subagents !== undefined && typeof subagents !== "boolean") return fail("config.include_subagents must be a boolean");
  if (headless !== undefined && typeof headless !== "boolean") return fail("config.include_headless must be a boolean");
  if (excluded !== undefined && (!Array.isArray(excluded) || excluded.length > 64 || !excluded.every((e) => typeof e === "string" && path.isAbsolute(e)))) {
    return fail("config.exclude_cwd must be at most 64 absolute paths");
  }
  return {
    path: path.resolve(configured),
    include_subagents: subagents === true,
    include_headless: headless !== false,
    exclude_cwd: ((excluded ?? []) as string[]).map((e) => path.resolve(e)),
  };
}
