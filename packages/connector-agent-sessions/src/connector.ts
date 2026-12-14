import { createHash } from "node:crypto";
import { HealthReport, KizukiError, freezeManifest, policyForConnector } from "@kizuki/core";
import type { CaptureEventInput, Connector, Cursor, Manifest, PurgePlan, RunContext, SecretResolver, SyncBatch } from "@kizuki/core";
import { CLAUDE_CODE_SESSIONS_CONNECTOR_ID, CODEX_SESSIONS_CONNECTOR_ID, parseConfig } from "./config";
import type { AgentSessionsConfig, ParsedAgentSessionsConfig, SessionFlavor, SessionsConnectorId } from "./config";
import { AGENT_SESSIONS_CURSOR_SCHEMA, encodeCursor, initialCursor, parseCursor } from "./cursor";
import type { SessionPosition } from "./cursor";
import { MAX_LINE_BYTES, count, listSessionFiles, openSessionFile, readLines, resolveRoot } from "./files";
import type { Counters, SessionFile } from "./files";
import { FIXTURE_FILES, FIXTURE_NOW } from "./fixture";
import { boundOffsets, encodeOffset, fileKey, matchesOffset, offsetDigest, parseOffset } from "./offsets";
import { SessionReader } from "./session";

export const OVERLAP_MS = 120_000;
export const MAX_BATCH_EVENTS = 500;
export const MAX_BATCH_BYTES = 2 * 1024 * 1024;
export const MAX_SCAN_BYTES = 64 * 1024 * 1024;
const EVENT_OVERHEAD_BYTES = 2048;

const FLAVOR: Readonly<Record<SessionsConnectorId, SessionFlavor>> = {
  [CLAUDE_CODE_SESSIONS_CONNECTOR_ID]: "claude-code",
  [CODEX_SESSIONS_CONNECTOR_ID]: "codex",
};

export interface AgentSessionsDeps { now: () => number; openFile: typeof openSessionFile; }
interface Visit { file: SessionFile; orderMtime: number; skipLines: number; }

export class AgentSessionsConnector implements Connector {
  readonly #id: SessionsConnectorId;
  readonly #flavor: SessionFlavor;
  readonly #config: ParsedAgentSessionsConfig;
  readonly #now: () => number;
  readonly #openFile: typeof openSessionFile;
  readonly #manifest: Manifest;
  readonly #report: Counters = {};
  #revoked = false;

  constructor(id: SessionsConnectorId, config: AgentSessionsConfig, deps: Partial<AgentSessionsDeps> = {}) {
    this.#id = id;
    this.#flavor = FLAVOR[id];
    this.#config = parseConfig(id, config);
    this.#now = deps.now ?? Date.now;
    this.#openFile = deps.openFile ?? openSessionFile;
    this.#manifest = freezeManifest({
      schema: "kizuki.connector/v1", connector_id: id, version: "0.1.0", contract_minor: 1,
      implementation: "@kizuki/connector-agent-sessions", allowed_egress: [],
      cursor_schema: AGENT_SESSIONS_CURSOR_SCHEMA, kinds: ["message"],
      capabilities: { backfill: true, sync: true, tombstones: false, purge: false, fixture: true, cursor_store: "host", sync_from_backfill_before_first_success: true },
      required_secrets: [], emits_sensitivity_hint: false, ...policyForConnector(id), auth_modes: ["none"],
    });
  }

  manifest(): Manifest { return this.#manifest; }
  backfill(cursor: Cursor | null, context?: RunContext): Promise<SyncBatch> { return this.#pass(cursor, context); }
  sync(cursor: Cursor | null, context?: RunContext): Promise<SyncBatch> { return this.#pass(cursor, context); }
  async revoke(): Promise<void> { this.#revoked = true; }

  async health(): Promise<HealthReport> {
    const checked_at = new Date(this.#now()).toISOString();
    if (this.#revoked) return new HealthReport({ state: "disabled", checked_at, detail: "revoked" });
    const root = await resolveRoot(this.#config.path);
    if (root === null) return new HealthReport({ state: "misconfigured", checked_at, detail: "source directory is not readable" });
    const { skipped } = await listSessionFiles(root, this.#config.include_subagents);
    const detail = Object.entries({ ...this.#report, ...skipped })
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${k}=${v}`)
      .join(" ");
    return new HealthReport({ state: Object.keys(skipped).length > 0 ? "degraded" : "ok", checked_at, ...(detail === "" ? {} : { detail: detail.slice(0, 256) }) });
  }

  async connect(_resolve: SecretResolver): Promise<void> {
    this.#assertActive();
    if ((await resolveRoot(this.#config.path)) === null) this.#fail("misconfigured", "source is not a readable directory");
  }

  async purgeSource(_subjectId: string): Promise<PurgePlan> {
    this.#fail("not_supported", "transcripts are never deleted at the source; use ledger purge for captured evidence");
  }

  async fixture(): Promise<CaptureEventInput[]> {
    const events: CaptureEventInput[] = [];
    for (const [relpath, lines] of Object.entries(FIXTURE_FILES[this.#flavor])) {
      const reader = this.#reader(relpath, new Date(FIXTURE_NOW).toISOString());
      lines.forEach((line, index) => {
        const outcome = reader.read(index + 1, line, true);
        if (outcome !== null && "event" in outcome) events.push(outcome.event);
      });
    }
    return events;
  }

  async #pass(cursor: Cursor | null, context?: RunContext): Promise<SyncBatch> {
    this.#assertActive();
    const root = await resolveRoot(this.#config.path);
    if (root === null) this.#fail("unavailable", "source directory is not readable");
    const rootSha256 = createHash("sha256").update(root).digest("hex");
    const state = cursor === null ? initialCursor(rootSha256) : parseCursor(cursor);
    if (state.root_sha256 !== rootSha256) this.#fail("misconfigured", "cursor belongs to a different source directory");

    const listing = await listSessionFiles(root, this.#config.include_subagents);
    const visits = plan(listing.files, state.watermark_ms === 0 ? -1 : state.watermark_ms - OVERLAP_MS, state.after);
    const committed = context?.cursor_store ?? new Map<string, string>();
    const offsets = new Map(cursor === null ? [] : committed);
    const finishStore = (watermark: number, keep: string | null): Pick<SyncBatch, "cursor_store"> => {
      if (context === undefined) return {};
      boundOffsets(offsets, listing.files.filter((f) => f.mtime_ms > watermark - OVERLAP_MS), keep);
      const delta: Record<string, string | null> = {};
      for (const key of committed.keys()) if (!offsets.has(key)) delta[key] = null;
      for (const [key, value] of offsets) if (committed.get(key) !== value) delta[key] = value;
      state.store_sha256 = offsetDigest(offsets);
      return { cursor_store: delta };
    };

    const events: CaptureEventInput[] = [];
    const observedAt = new Date(this.#now()).toISOString();
    let eventBytes = 0, scanned = 0, position: SessionPosition | null = state.after, newest = state.after?.mtime_ms ?? 0;
    const full = (): boolean => events.length >= MAX_BATCH_EVENTS || eventBytes >= MAX_BATCH_BYTES || scanned >= MAX_SCAN_BYTES;

    for (const visit of visits) {
      if (full()) break;
      const { file, orderMtime } = visit;
      let skipLines = visit.skipLines;
      newest = Math.max(newest, file.mtime_ms);
      position = { mtime_ms: orderMtime, relpath: file.relpath, line: skipLines };
      const opened = await this.#openFile(file.absolute);
      if ("reason" in opened) { count(this.#report, opened.reason); continue; }
      count(this.#report, "files");
      try {
        const info = await opened.handle.stat();
        const key = fileKey(file.relpath);
        const saved = parseOffset(offsets.get(key));
        let offset = 0, line = 0, headless = false;
        if (saved !== null && await matchesOffset(opened.handle, info, saved)) {
          offset = saved[3]; line = saved[4]; skipLines = line; headless = saved[7];
        } else if (saved !== null || context !== undefined) {
          skipLines = 0;
        }
        const reader = this.#reader(file.relpath, observedAt, headless);
        if (offset > 0 && this.#flavor === "codex") {
          for await (const first of readLines(opened.handle, 0, 0, 0, Math.min(info.size, MAX_LINE_BYTES + 1), 4096)) {
            if (first.text !== null) reader.read(first.line, first.text, false);
            break;
          }
        }
        for await (const entry of readLines(opened.handle, context === undefined && !this.#config.include_headless ? 0 : skipLines, offset, line, info.size)) {
          const emit = entry.line > skipLines;
          if (entry.text === null) {
            if (emit) count(this.#report, "oversized_line");
          } else {
            const outcome = reader.read(entry.line, entry.text, emit);
            if (outcome !== null && "skip" in outcome) count(this.#report, outcome.skip);
            else if (outcome !== null) {
              events.push(outcome.event);
              eventBytes += Buffer.byteLength(outcome.event.text) + EVENT_OVERHEAD_BYTES;
              count(this.#report, "events");
              if (outcome.redactions > 0) count(this.#report, "redactions", outcome.redactions);
            }
          }
          offset = entry.offset;
          line = entry.line;
          if (!emit) continue;
          position = { mtime_ms: orderMtime, relpath: file.relpath, line: entry.line };
          scanned += entry.bytes;
          if (full()) break;
        }
        if (context !== undefined) offsets.set(key, await encodeOffset(opened.handle, info, offset, line, reader.headless));
      } finally {
        await opened.handle.close();
      }
    }

    const paused = full() && position !== null;
    const watermark_ms = paused ? state.watermark_ms : Math.max(state.watermark_ms, Math.min(newest, this.#now()));
    const store = finishStore(watermark_ms, paused ? fileKey(position!.relpath) : null);
    return {
      events,
      ...store,
      cursor: encodeCursor({ ...state, watermark_ms, after: paused ? position : null, exhausted: !paused }),
      has_more: paused,
    };
  }

  #reader(relpath: string, observedAt: string, initialHeadless = false): SessionReader {
    return new SessionReader({
      flavor: this.#flavor, connectorId: this.#id, relpath,
      includeSubagents: this.#config.include_subagents, includeHeadless: this.#config.include_headless,
      initialHeadless, excludeCwd: this.#config.exclude_cwd, observedAt,
    });
  }

  #fail(code: ConstructorParameters<typeof KizukiError>[0], detail: string): never {
    throw new KizukiError(code, `${this.#id}: ${detail}`);
  }

  #assertActive(): void {
    if (this.#revoked) this.#fail("unavailable", "connector was revoked");
  }
}

function plan(files: readonly SessionFile[], floor: number, after: SessionPosition | null): Visit[] {
  const touched = files.filter((f) => f.mtime_ms > floor);
  if (after === null) return touched.map((file) => ({ file, orderMtime: file.mtime_ms, skipLines: 0 }));
  const resumed = touched.find((f) => f.relpath === after.relpath);
  const rest = touched.filter((f) => f.relpath !== after.relpath && (f.mtime_ms > after.mtime_ms || (f.mtime_ms === after.mtime_ms && f.relpath > after.relpath)));
  return [
    ...(resumed === undefined ? [] : [{ file: resumed, orderMtime: after.mtime_ms, skipLines: after.line }]),
    ...rest.map((file) => ({ file, orderMtime: file.mtime_ms, skipLines: 0 })),
  ];
}

export const createClaudeCodeSessionsConnector = (config: AgentSessionsConfig, deps?: Partial<AgentSessionsDeps>): AgentSessionsConnector =>
  new AgentSessionsConnector(CLAUDE_CODE_SESSIONS_CONNECTOR_ID, config, deps);

export const createCodexSessionsConnector = (config: AgentSessionsConfig, deps?: Partial<AgentSessionsDeps>): AgentSessionsConnector =>
  new AgentSessionsConnector(CODEX_SESSIONS_CONNECTOR_ID, config, deps);
