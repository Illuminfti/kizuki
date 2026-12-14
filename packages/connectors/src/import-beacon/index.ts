import {
  compareRfc3339,
  freezeManifest,
  isPlainObject,
  isRfc3339,
  policyForConnector,
  validateEventInput,
} from "@kizuki/core";
import type { CaptureEventInput, Manifest } from "@kizuki/core";
import { KizukiError } from "../errors";
import type { ImportParseResult, ImportRecordError } from "../import-report";
import { IMPORT_SNAPSHOT_CURSOR_SCHEMA, SnapshotImportConnector } from "../import-snapshot";
import { encodeSourceRecordId, sha256Hex } from "../source-id";
import { compareStrings, utf8Bytes } from "../util";
import { BEACON_FIXTURE_EXPORT } from "./fixture";

export { BEACON_FIXTURE_EXPORT } from "./fixture";
export const BEACON_IMPORT_CONNECTOR_ID = "kizuki.import-beacon" as const;
export interface BeaconImportConfig {
  path: string;
}

export const MAX_BEACON_RECORD_BYTES = 64 * 1024;
export const MAX_BEACON_EXPORT_BYTES = 16 * 1024 * 1024;
const MAX_RECORDS = 20_000;
const ACTIONS = new Set([
  "session.started", "session.ended", "session.context", "session.status", "session.summary",
  "prompt.submitted", "agent.message", "agent.reasoning", "tool.invoked", "tool.completed", "tool.failed",
  "command.executed", "file.read", "file.modified", "mcp.tool_invoked", "token.usage",
  "approval.requested", "approval.allowed", "approval.denied", "subagent.started", "subagent.stopped",
]);

const MANIFEST: Manifest = freezeManifest({
  schema: "kizuki.connector/v1",
  connector_id: BEACON_IMPORT_CONNECTOR_ID,
  version: "0.1.0",
  contract_minor: 1,
  implementation: "@kizuki/connectors",
  allowed_egress: [],
  cursor_schema: IMPORT_SNAPSHOT_CURSOR_SCHEMA,
  kinds: ["agent_runtime"],
  capabilities: { backfill: true, sync: true, tombstones: false, purge: false, fixture: true },
  required_secrets: [],
  emits_sensitivity_hint: false,
  auth_modes: ["none"],
  ...policyForConnector(BEACON_IMPORT_CONNECTOR_ID),
});

const SNAPSHOT = {
  connectorId: BEACON_IMPORT_CONNECTOR_ID,
  parse: parseBeaconExport,
  maxBytes: MAX_BEACON_EXPORT_BYTES,
};

export class BeaconImportConnector extends SnapshotImportConnector {
  protected readonly spec = SNAPSHOT;
  protected readonly connectorManifest = MANIFEST;

  constructor(config: BeaconImportConfig) {
    super(config, BEACON_IMPORT_CONNECTOR_ID);
  }

  async fixture(): Promise<CaptureEventInput[]> {
    const source = BEACON_FIXTURE_EXPORT.map((r) => JSON.stringify(r)).join("\n");
    return parseBeaconExport(source, "2026-09-21T13:00:00.000Z").events;
  }
}

export function createBeaconImportConnector(config: BeaconImportConfig): BeaconImportConnector {
  return new BeaconImportConnector(config);
}

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, ordered(value[key])]));
  }
  return value;
}

const nonempty = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const optionalEnum = (value: unknown, allowed: string[]): boolean =>
  value === undefined || value === "" || (typeof value === "string" && allowed.includes(value));

function normalize(raw: unknown, observedAt: string): { event: CaptureEventInput } | { code: string } {
  if (!isPlainObject(raw)) return { code: "not_object" };
  if (raw["vendor"] !== "beacon" || raw["product"] !== "endpoint-agent" || raw["schema_version"] !== "1.0") {
    return { code: "unsupported_schema" };
  }
  const info = raw["event"];
  const harness = raw["harness"];
  const endpoint = raw["endpoint"];
  if (
    !isPlainObject(info) ||
    !isPlainObject(harness) ||
    !isPlainObject(endpoint) ||
    info["kind"] !== "agent_runtime" ||
    !nonempty(endpoint["os"]) ||
    !isRfc3339(raw["timestamp"]) ||
    !nonempty(info["category"]) ||
    !["info", "low", "medium", "high", "critical"].includes(raw["severity"] as string) ||
    !optionalEnum(info["fidelity"], ["observed", "inferred"]) ||
    !optionalEnum(harness["collection_method"], ["hook", "poll", "otlp", "plugin"]) ||
    !optionalEnum(raw["origin"], ["local", "cloud", "ci"]) ||
    (raw["sequence"] !== undefined && (!Number.isSafeInteger(raw["sequence"]) || (raw["sequence"] as number) < 1)) ||
    (info["id"] !== undefined && !nonempty(info["id"]))
  ) {
    return { code: "invalid_record" };
  }
  if (harness["name"] !== "claude_code" && harness["name"] !== "codex") {
    return { code: "unsupported_harness" };
  }
  if (typeof info["action"] !== "string" || !ACTIONS.has(info["action"])) {
    return { code: "unsupported_action" };
  }

  const checked = validateEventInput({
    schema: "kizuki.event/v1",
    connector_id: BEACON_IMPORT_CONNECTOR_ID,
    source_record_id: "pending",
    kind: "agent_runtime",
    occurred_at: raw["timestamp"],
    observed_at: observedAt,
    text: "",
    subjects: [],
    sensitivity_hint: "private",
    deleted: false,
    attachments: [],
    metadata: { beacon: { schema: "kizuki.beacon-import/v1", record: raw } },
  });
  if (!checked.ok) return { code: "invalid_record" };
  const record = ordered(raw) as Record<string, unknown>;
  const id =
    typeof info["id"] === "string"
      ? encodeSourceRecordId(["event", harness["name"], info["id"]])
      : encodeSourceRecordId(["content", harness["name"], `sha256:${sha256Hex(JSON.stringify(record))}`]);
  const textRecord = { ...record };
  if (isPlainObject(record["gen_ai"]) && Object.hasOwn(record["gen_ai"], "system_instructions")) {
    const { system_instructions: _captured, ...evidence } = record["gen_ai"];
    textRecord["gen_ai"] = evidence;
  }
  const result = validateEventInput({
    ...checked.value,
    source_record_id: id,
    text: `Beacon runtime source report (unverified):\n${JSON.stringify(textRecord)}`,
  });
  return result.ok ? { event: result.value } : { code: "invalid_record" };
}

function writerSequence(event: CaptureEventInput): number {
  const beacon = event.metadata["beacon"];
  if (!isPlainObject(beacon) || !isPlainObject(beacon["record"])) return 0;
  const sequence = beacon["record"]["sequence"];
  return typeof sequence === "number" && Number.isSafeInteger(sequence) && sequence >= 1 ? sequence : 0;
}

function compareEvents(left: CaptureEventInput, right: CaptureEventInput): number {
  const timestamp = compareRfc3339(left.occurred_at, "Beacon timestamp", right.occurred_at, "Beacon timestamp");
  if (timestamp !== 0) return timestamp;
  const seqDiff = writerSequence(left) - writerSequence(right);
  return seqDiff !== 0 ? (seqDiff < 0 ? -1 : 1) : compareStrings(left.source_record_id, right.source_record_id);
}

export function parseBeaconExport(source: string, observedAt: string): ImportParseResult {
  if (utf8Bytes(source) > MAX_BEACON_EXPORT_BYTES) {
    throw new KizukiError("parse_error", "Beacon export exceeds the import byte limit");
  }
  const errors: ImportRecordError[] = [];
  const events = new Map<string, CaptureEventInput>();
  const conflicts = new Set<string>();
  let start = 0;
  let lineNumber = 0;
  while (start < source.length) {
    if (++lineNumber > MAX_RECORDS) {
      throw new KizukiError("parse_error", "Beacon export exceeds the import line limit");
    }
    const end = source.indexOf("\n", start);
    const line = source.slice(start, end === -1 ? source.length : end);
    start = end === -1 ? source.length : end + 1;
    if (line.trim() === "") continue;
    const fail = (code: string, reason = "Beacon record was not imported") => {
      errors.push({ location: `line:${lineNumber}`, code, reason });
    };
    if (utf8Bytes(line) > MAX_BEACON_RECORD_BYTES) {
      fail("record_limit");
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      fail("invalid_json");
      continue;
    }
    const normalized = normalize(raw, observedAt);
    if ("code" in normalized) {
      fail(normalized.code);
      continue;
    }
    const event = normalized.event;
    if (conflicts.has(event.source_record_id)) continue;
    const prior = events.get(event.source_record_id);
    if (
      prior !== undefined &&
      JSON.stringify(ordered(prior.metadata)) !== JSON.stringify(ordered(event.metadata))
    ) {
      events.delete(event.source_record_id);
      conflicts.add(event.source_record_id);
      fail("duplicate_id", "conflicting Beacon record identity");
      continue;
    }
    events.set(event.source_record_id, event);
  }
  return { events: [...events.values()].sort(compareEvents), errors };
}
