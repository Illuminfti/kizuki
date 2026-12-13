import { isPlainObject, type CaptureEventInput } from "@kizuki/core";
import { finalizeReceiptEvent, parseReceiptJsonObject, refused, verifyReferencedBytes } from "./receipt-envelope";
import { encodeSourceRecordId } from "./source-id";
import { isNonNegSafeInt } from "./util";

export const ALGAL_RUN_RECEIPT_PIN = Object.freeze({
  repository: "hraness/algal",
  commit: "5c976f0cb688fb0e28bc045c2410164867e83b35",
  receiptBlob: "ea26f011f135f25a03c0d93e586dc2c9947869d1",
  contract: "algal.run.v1",
});

export const ALGAL_RECEIPT_CONNECTOR_ID = "kizuki.import-algal-receipt";
export const ALGAL_RECEIPT_CONSENT = "owner-selected-local-file";
export const MAX_ALGAL_RECEIPT_BYTES = 64 * 1024;

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const WAKE_HANDLE = /^cap:[a-z][a-z0-9-]{0,63}:sha256:[0-9a-f]{64}$/;
const OUTCOMES = new Set(["complete", "failed", "stuck", "suspended"]);
const CELL_STATUS = new Set(["committed", "skipped", "failed", "suspended"]);
const EVENT_KINDS = new Set([
  "run.start", "cell.commit", "cell.skip", "cell.fail", "cell.suspend", "effect", "run.end",
]);
const FAILURE_CODES = new Set([
  "PARSE_FAILED", "MANIFEST_INVALID", "GRAPH_CYCLE", "TYPE_MISMATCH", "GUARD_INVALID",
  "SCORER_INVALID", "AXIS_INVALID", "INTERFACE_MISMATCH", "DEPTH_EXCEEDED", "INPUT_MISSING",
  "FN_UNKNOWN", "FN_FAILED", "EXPR_FAILED", "TOOL_UNKNOWN", "TOOL_FAILED", "EFFECT_FAILED",
  "EFFECT_UNPARSEABLE", "EFFECT_UNBOUND", "EFFECT_SUSPENDED", "CAPABILITY_DENIED",
  "MAILBOX_FULL", "BUDGET_EXHAUSTED", "STUCK", "STORE_MISS", "DIGEST_MISMATCH",
  "RECEIPT_MISMATCH", "IO_FAILED", "INTERNAL",
]);
const ROOT_KEYS = [
  "contract", "runtime", "manifestDigest", "manifestKey", "args", "outcome",
  "cells", "effects", "events", "work", "failure", "digest",
];
const CELL_KEYS = [
  "status", "outputs", "failure", "work", "effectDigest", "toolCalls",
  "shadowOut", "rounds", "items", "via", "slot",
];
const EFFECT_KEYS = [
  "requestDigest", "output", "error", "executor", "usage", "cached",
  "retryable", "wake", "configurationDigest",
];

export type AlgalReceiptCode =
  | "ok" | "referenced_bytes_unavailable" | "consent_required" | "invalid_observation"
  | "byte_limit" | "bound_exceeded" | "invalid_json" | "not_object" | "unsupported_contract"
  | "unsupported_field" | "invalid_digest" | "invalid_record" | "unavailable"
  | "digest_mismatch" | "unexpected_reference";

export type AlgalReceiptParse =
  | {
      status: "normalized" | "partial";
      code: "ok" | "referenced_bytes_unavailable";
      event: CaptureEventInput;
      missingDigests: readonly string[];
    }
  | { status: "refused"; code: Exclude<AlgalReceiptCode, "ok" | "referenced_bytes_unavailable">; reason: string };

type Refusal = Extract<AlgalReceiptParse, { status: "refused" }>;

const allowed = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).every((k) => keys.includes(k));
const text = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;
const digest = (value: unknown): string | Refusal =>
  typeof value === "string" && DIGEST.test(value)
    ? value
    : refused("invalid_digest", "content address must be sha256 and 64 lowercase hex digits");

function bounded(value: unknown, depth = 0, state = { nodes: 0 }): Refusal | undefined {
  state.nodes += 1;
  if (state.nodes > 1024 || depth > 12) return refused("bound_exceeded", "receipt exceeds the adapter bound");
  if (typeof value === "string") {
    return value.length > 65_536 ? refused("bound_exceeded", "receipt string exceeds the adapter bound") : undefined;
  }
  if (Array.isArray(value)) {
    if (value.length > 1024) return refused("bound_exceeded", "receipt array exceeds the adapter bound");
    for (const item of value) {
      const stop = bounded(item, depth + 1, state);
      if (stop) return stop;
    }
    return undefined;
  }
  if (!isPlainObject(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length > 256) return refused("bound_exceeded", "receipt object exceeds the adapter bound");
  for (const key of keys) {
    if (key.length > 256) return refused("bound_exceeded", "receipt key exceeds the adapter bound");
    const stop = bounded(value[key], depth + 1, state);
    if (stop) return stop;
  }
  return undefined;
}

function validateFailure(value: unknown, mode: "root" | "cell" | "effect"): Refusal | undefined {
  const keys = mode === "root" ? ["code", "message", "path"] : ["code", "message"];
  if (!isPlainObject(value) || !allowed(value, keys)) {
    return refused("invalid_record", "failure record is not the pinned shape");
  }
  const msg = value["message"];
  const validCode = typeof value["code"] === "string" && FAILURE_CODES.has(value["code"]);
  if (mode === "effect") {
    return !validCode || typeof msg !== "string" || msg.length > 2048
      ? refused("invalid_record", "effect error message is not pinned text")
      : undefined;
  }
  if (!validCode || !text(msg, 65_536)) {
    return refused("invalid_record", "failure code or message is not pinned");
  }
  if (value["path"] !== undefined && !text(value["path"], 4096)) {
    return refused("invalid_record", "failure path is not a bounded label");
  }
  return undefined;
}

function validateEffect(effect: unknown, refs: string[]): Refusal | undefined {
  if (!isPlainObject(effect) || !allowed(effect, EFFECT_KEYS)) {
    return refused("unsupported_field", "effect has a field outside the pinned profile");
  }
  const req = digest(effect["requestDigest"]);
  if (typeof req !== "string") return req;
  refs.push(req);
  if ((effect["output"] === undefined) === (effect["error"] === undefined)) {
    return refused("invalid_record", "effect needs exactly one output or error");
  }
  if (effect["error"] !== undefined) {
    const stop = validateFailure(effect["error"], "effect");
    if (stop) return stop;
  }
  if (!text(effect["executor"], 256)) {
    return refused("invalid_record", "effect executor is not a bounded label");
  }
  const usage = effect["usage"];
  if (usage !== undefined) {
    if (!isPlainObject(usage) || !allowed(usage, ["model", "tokensIn", "tokensOut"])) {
      return refused("invalid_record", "effect usage is not the pinned shape");
    }
    if (usage["model"] !== undefined && !text(usage["model"], 128)) {
      return refused("invalid_record", "effect usage model is not a bounded label");
    }
    if (
      (usage["tokensIn"] !== undefined && !isNonNegSafeInt(usage["tokensIn"])) ||
      (usage["tokensOut"] !== undefined && !isNonNegSafeInt(usage["tokensOut"]))
    ) {
      return refused("invalid_record", "effect usage counts must be non-negative safe integers");
    }
  }
  if (effect["cached"] !== undefined && effect["cached"] !== true) {
    return refused("invalid_record", "effect cached flag is not the pinned value");
  }
  if (effect["retryable"] !== undefined && effect["retryable"] !== false) {
    return refused("invalid_record", "effect retryable flag is not the pinned value");
  }
  if (effect["wake"] !== undefined) {
    if (!isPlainObject(effect["error"]) || effect["error"]["code"] !== "EFFECT_SUSPENDED") {
      return refused("invalid_record", "wake requires a suspended effect");
    }
    const wake = effect["wake"];
    if (!Array.isArray(wake) || wake.length < 1 || wake.length > 16) {
      return refused("invalid_record", "wake must contain 1 to 16 handles");
    }
    const seen = new Set<string>();
    for (const handle of wake) {
      if (typeof handle !== "string" || !WAKE_HANDLE.test(handle) || seen.has(handle)) {
        return refused("invalid_record", "wake handle is not a unique pinned capability label");
      }
      seen.add(handle);
    }
  }
  if (effect["configurationDigest"] !== undefined) {
    const ref = digest(effect["configurationDigest"]);
    if (typeof ref !== "string") return ref;
    refs.push(ref);
  }
  return undefined;
}

function validateCell(cell: unknown, refs: string[]): Refusal | undefined {
  if (!isPlainObject(cell) || !allowed(cell, CELL_KEYS)) {
    return refused("unsupported_field", "cell has a field outside the pinned profile");
  }
  if (typeof cell["status"] !== "string" || !CELL_STATUS.has(cell["status"]) || !isNonNegSafeInt(cell["work"])) {
    return refused("invalid_record", "cell status or work is not pinned");
  }
  if (cell["effectDigest"] !== undefined) {
    const ref = digest(cell["effectDigest"]);
    if (typeof ref !== "string") return ref;
    refs.push(ref);
  }
  if (cell["failure"] !== undefined) {
    const stop = validateFailure(cell["failure"], "cell");
    if (stop) return stop;
  }
  if (cell["slot"] !== undefined) {
    const slot = cell["slot"];
    if (!isPlainObject(slot) || !allowed(slot, ["name", "mode"])) {
      return refused("invalid_record", "cell slot is not the pinned shape");
    }
    if (!text(slot["name"], 128) || (slot["mode"] !== "read" && slot["mode"] !== "write")) {
      return refused("invalid_record", "cell slot name or mode is not pinned");
    }
  }
  if (cell["rounds"] !== undefined && !isNonNegSafeInt(cell["rounds"])) {
    return refused("invalid_record", "cell rounds is not a non-negative safe integer");
  }
  if (cell["items"] !== undefined && !isNonNegSafeInt(cell["items"])) {
    return refused("invalid_record", "cell items is not a non-negative safe integer");
  }
  if (cell["outputs"] !== undefined && !isPlainObject(cell["outputs"])) {
    return refused("invalid_record", "cell outputs is not a plain object");
  }
  if (cell["toolCalls"] !== undefined && !Array.isArray(cell["toolCalls"])) {
    return refused("invalid_record", "cell toolCalls is not an array");
  }
  if (cell["via"] !== undefined && !text(cell["via"], 128)) {
    return refused("invalid_record", "cell via is not a bounded label");
  }
  return undefined;
}

function validateReceipt(raw: Record<string, unknown>): { refs: string[] } | Refusal {
  if (!allowed(raw, ROOT_KEYS)) {
    return refused("unsupported_field", "receipt has a field outside the pinned profile");
  }
  if (raw["contract"] !== ALGAL_RUN_RECEIPT_PIN.contract) {
    return refused("unsupported_contract", "only algal.run.v1 is accepted");
  }
  const runtime = raw["runtime"];
  if (
    !isPlainObject(runtime) ||
    !allowed(runtime, ["name", "version"]) ||
    runtime["name"] !== "algal" ||
    !text(runtime["version"], 128)
  ) {
    return refused("invalid_record", "runtime is not the pinned algal runtime");
  }
  if (raw["digest"] === undefined || raw["manifestDigest"] === undefined || raw["manifestKey"] === undefined) {
    return refused("unavailable", "receipt digest, manifest digest, or manifest key is missing");
  }
  const own = digest(raw["digest"]);
  if (typeof own !== "string") return own;
  const manifest = digest(raw["manifestDigest"]);
  if (typeof manifest !== "string") return manifest;
  if (!text(raw["manifestKey"], 256)) {
    return refused("invalid_record", "manifest key is not a bounded label");
  }
  if (!isPlainObject(raw["args"])) {
    return refused("invalid_record", "args must be an object");
  }
  if (Object.values(raw["args"]).some((v) => !isPlainObject(v))) {
    return refused("invalid_record", "each args value must be an object");
  }
  if (typeof raw["outcome"] !== "string" || !OUTCOMES.has(raw["outcome"])) {
    return refused("invalid_record", "outcome is not a pinned run outcome");
  }
  const work = raw["work"];
  if (!isPlainObject(work) || !allowed(work, ["steps", "agentCalls", "units"])) {
    return refused("invalid_record", "work is not the pinned shape");
  }
  if (!isNonNegSafeInt(work["steps"]) || !isNonNegSafeInt(work["agentCalls"]) || !isNonNegSafeInt(work["units"])) {
    return refused("invalid_record", "work counts must be non-negative safe integers");
  }
  if (raw["failure"] !== undefined) {
    const stop = validateFailure(raw["failure"], "root");
    if (stop) return stop;
  }
  const refs = [manifest];
  const cells = raw["cells"];
  if (!isPlainObject(cells)) return refused("unavailable", "cells are missing");
  for (const cell of Object.values(cells)) {
    const stop = validateCell(cell, refs);
    if (stop) return stop;
  }
  if (!Array.isArray(raw["effects"]) || !Array.isArray(raw["events"])) {
    return refused("unavailable", "effects or events are missing");
  }
  for (const effect of raw["effects"]) {
    const stop = validateEffect(effect, refs);
    if (stop) return stop;
  }
  for (const event of raw["events"]) {
    if (!isPlainObject(event) || !allowed(event, ["seq", "kind", "path", "digest", "outcome"])) {
      return refused("unsupported_field", "event has a field outside the pinned profile");
    }
    if (!isNonNegSafeInt(event["seq"]) || typeof event["kind"] !== "string" || !EVENT_KINDS.has(event["kind"])) {
      return refused("invalid_record", "event sequence or kind is not pinned");
    }
    if (event["digest"] !== undefined) {
      const ref = digest(event["digest"]);
      if (typeof ref !== "string") return ref;
      refs.push(ref);
    }
    if (event["path"] !== undefined && (typeof event["path"] !== "string" || event["path"].length > 4096)) {
      return refused("invalid_record", "event path is not pinned text");
    }
    if (event["outcome"] !== undefined && (typeof event["outcome"] !== "string" || event["outcome"].length > 32)) {
      return refused("invalid_record", "event outcome is not pinned text");
    }
  }
  return { refs: [...new Set(refs)] };
}

export function parseAlgalRunReceipt(
  source: string,
  input: { observedAt: string; consent?: string; referencedBytes?: Readonly<Record<string, string>> },
): AlgalReceiptParse {
  const decoded = parseReceiptJsonObject(source, input, {
    consent: ALGAL_RECEIPT_CONSENT,
    maxBytes: MAX_ALGAL_RECEIPT_BYTES,
    noun: "receipt",
  });
  if (decoded.status === "refused") return decoded;
  const { raw } = decoded;
  const boundErr = bounded(raw);
  if (boundErr) return boundErr;
  const checked = validateReceipt(raw);
  if ("status" in checked) return checked;
  const verified = verifyReferencedBytes(input.referencedBytes, checked.refs, {
    digestRe: DIGEST,
    prefix: "sha256:",
    noun: "receipt",
  });
  if ("status" in verified) return verified as Refusal;

  const { missingDigests } = verified;
  const effects = raw["effects"] as Record<string, unknown>[];
  const cells = Object.values(raw["cells"] as Record<string, Record<string, unknown>>);
  const evs = raw["events"] as Record<string, unknown>[];
  const has = (items: Record<string, unknown>[], key: string) => items.some((x) => x[key] !== undefined);
  const label = (present: boolean, yes = "present") => (present ? yes : "absent");

  const usage = has(effects, "usage");
  const flags = effects.some((e) => e["cached"] !== undefined || e["retryable"] !== undefined);
  const wake = has(effects, "wake");
  const slot = has(cells, "slot");
  const via = has(cells, "via");
  const rounds = has(cells, "rounds");
  const items = has(cells, "items");
  const outputs = has(cells, "outputs");
  const toolCalls = has(cells, "toolCalls");
  const shadowOut = has(cells, "shadowOut");
  const eventPath = has(evs, "path");
  const eventOutcome = has(evs, "outcome");
  const effectErrorMsg = effects.some(
    (e) => isPlainObject(e["error"]) && typeof e["error"]["message"] === "string",
  );
  const effectOutput = has(effects, "output");
  const configDigest = has(effects, "configurationDigest");

  const draft: CaptureEventInput = {
    schema: "kizuki.event/v1",
    connector_id: ALGAL_RECEIPT_CONNECTOR_ID,
    source_record_id: encodeSourceRecordId(["algal.run.v1", String(raw["digest"])]),
    kind: "agent_runtime",
    occurred_at: input.observedAt,
    observed_at: input.observedAt,
    text: [
      "ALGAL run receipt (unverified, not executed, bytes not retrieved):",
      `executor-reported outcome ${String(raw["outcome"])}; independent observation absent`,
      `executor-reported usage ${label(usage)}; independent cost observation absent`,
      `executor-reported effect flags ${label(flags, "pinned")}; independent observation absent`,
      `executor-reported wake ${label(wake)}; capability not conferred`,
      `executor-reported slot ${label(slot)}; access not conferred`,
      `executor-reported via ${label(via)}; route not conferred`,
      `executor-reported rounds ${label(rounds)}; measured reuse not conferred`,
      `executor-reported items ${label(items)}; measured reuse not conferred`,
      `executor-reported outputs ${label(outputs)}; execution not conferred`,
      `executor-reported toolCalls ${label(toolCalls)}; execution not conferred`,
      `executor-reported shadowOut ${label(shadowOut)}; decision not conferred`,
      `executor-reported event path ${label(eventPath)}; path not resolved`,
      `executor-reported event outcome ${label(eventOutcome)}; independent observation absent`,
      `executor-reported effect error message ${label(effectErrorMsg)}; message not copied`,
      `executor-reported effect output ${label(effectOutput)}; execution not conferred`,
      `executor-reported configuration digest ${label(configDigest)}; configuration not applied`,
      `manifest ${String(raw["manifestDigest"])}`,
      `receipt ${String(raw["digest"])}`,
      "source clock absent; occurred_at is the observation time",
    ].join("\n"),
    subjects: [],
    sensitivity_hint: "private",
    deleted: false,
    attachments: [],
    metadata: {
      algal: {
        schema: "kizuki.algal-receipt-import/v1",
        pin: ALGAL_RUN_RECEIPT_PIN,
        receipt: raw,
        coverage: {
          receipt_digest: "format_checked_not_replayed",
          referenced_bytes: missingDigests.length > 0 ? "unavailable" : "supplied",
          missing_digests: missingDigests,
          retrieved: false,
          executed: false,
          source_clock: "absent",
          executor_reported_outcome: raw["outcome"],
          executor_reported_usage: label(usage),
          usage_observation: "not_independent",
          executor_reported_effect_flags: label(flags, "pinned"),
          wake: label(wake, "executor_reported"),
          wake_digest: label(wake, "format_checked_not_resolved"),
          capability: "not_conferred",
          executor_reported_slot: label(slot),
          slot_access: "not_conferred",
          executor_reported_via: label(via),
          via_route: "not_conferred",
          executor_reported_rounds: label(rounds),
          executor_reported_items: label(items),
          executor_reported_outputs: label(outputs),
          outputs_execution: "not_conferred",
          executor_reported_tool_calls: label(toolCalls),
          tool_calls_execution: "not_conferred",
          executor_reported_shadow_out: label(shadowOut),
          shadow_out: "not_copied",
          shadow_decision: "not_conferred",
          executor_reported_event_path: label(eventPath),
          event_path_resolution: "not_resolved",
          executor_reported_event_outcome: label(eventOutcome),
          event_outcome_observation: "not_independent",
          executor_reported_effect_error_message: label(effectErrorMsg),
          effect_error_message: "not_copied",
          executor_reported_effect_output: label(effectOutput),
          effect_output: "not_copied",
          effect_output_execution: "not_conferred",
          executor_reported_configuration_digest: label(configDigest),
          configuration_digest: label(configDigest, "format_checked_not_applied"),
          configuration: "not_applied",
          measured_reuse: "not_conferred",
          independent_observation: "absent",
          grant: "not_conferred",
        },
      },
    },
  };
  return finalizeReceiptEvent(draft, missingDigests, "receipt") as AlgalReceiptParse;
}
