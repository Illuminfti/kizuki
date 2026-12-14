import type { SessionFlavor } from "./config";

export const FIXTURE_NOW = "2026-01-15T12:00:00.000Z";

const CLAUDE_SESSION = "0a1b2c3d-1111-4222-8333-444455556666";
const CODEX_SESSION = "0b2c3d4e-5555-4666-8777-888899990000";
const claude = { sessionId: CLAUDE_SESSION, cwd: "/work/example-app", gitBranch: "main", entrypoint: "cli", isSidechain: false };

const CLAUDE_LINES = [
  { type: "summary", summary: "Example session", leafUuid: "u-0" },
  { ...claude, type: "user", uuid: "u-1", parentUuid: null, timestamp: "2026-01-15T10:00:00.000Z", message: { role: "user", content: "Let us keep the export format stable and add the importer next." } },
  {
    ...claude, type: "assistant", uuid: "a-1", parentUuid: "u-1", timestamp: "2026-01-15T10:00:05.000Z",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "private reasoning that is never captured" },
        { type: "text", text: "Agreed. I will freeze the format and start on the importer." },
        { type: "tool_use", id: "t-1", name: "Read", input: { file_path: "/work/example-app/notes.md" } },
      ],
    },
  },
  { ...claude, type: "user", uuid: "u-2", parentUuid: "a-1", timestamp: "2026-01-15T10:00:06.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t-1", content: "file contents that are never captured" }] } },
  { ...claude, type: "user", uuid: "u-3", parentUuid: "a-1", isMeta: true, timestamp: "2026-01-15T10:00:07.000Z", message: { role: "user", content: "Caveat: injected by the harness." } },
].map((r) => JSON.stringify(r));

const CODEX_LINES = [
  { timestamp: "2026-01-15T11:00:00.000Z", type: "session_meta", payload: { id: CODEX_SESSION, cwd: "/work/example-service", git: { branch: "trunk" }, originator: "codex_cli" } },
  { timestamp: "2026-01-15T11:00:01.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Switch the queue to at-least-once delivery." }] } },
  { timestamp: "2026-01-15T11:00:02.000Z", type: "response_item", payload: { type: "reasoning", summary: [{ type: "summary_text", text: "never captured" }] } },
  { timestamp: "2026-01-15T11:00:03.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done. Consumers now acknowledge after processing." }] } },
  { timestamp: "2026-01-15T11:00:04.000Z", type: "response_item", payload: { type: "function_call_output", call_id: "c-1", output: "never captured" } },
].map((r) => JSON.stringify(r));

export const FIXTURE_FILES: Readonly<Record<SessionFlavor, Readonly<Record<string, readonly string[]>>>> = {
  "claude-code": { [`example-app/${CLAUDE_SESSION}.jsonl`]: CLAUDE_LINES },
  codex: { [`2026/01/15/rollout-2026-01-15T11-00-00-${CODEX_SESSION}.jsonl`]: CODEX_LINES },
};
