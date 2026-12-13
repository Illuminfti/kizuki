import { isPlainObject } from "@kizuki/core";
import type { Cursor } from "@kizuki/core";
import { KizukiError } from "../errors";
import { isNonNegSafeInt, parseJsonObjectCursor } from "../util";
import { KIND, LEGACY_EVENTS_CONNECTOR_ID } from "./mapping";
import { MAX_REPORTED_SKIPS } from "./report";
import type { LegacyEventsReport } from "./report";
import type { RowSkip } from "./rows";

export const LEGACY_EVENTS_CURSOR_SCHEMA = "kizuki.legacy-events-cursor/v1" as const;

export interface RunTotals {
  from_position: string;
  counts: LegacyEventsReport["counts"];
  skipped: RowSkip[];
}

export interface LegacyEventsCursor {
  schema: typeof LEGACY_EVENTS_CURSOR_SCHEMA;
  mapping_hash: string;
  position: string;
  done: boolean;
  run: RunTotals;
}

const POSITION = /^(?:0|[1-9]\d{0,29})$/;
const MAX_TALLIED_KINDS = 256;

const malformed: () => never = () => {
  throw new KizukiError("parse_error", `${LEGACY_EVENTS_CONNECTOR_ID}: malformed cursor`);
};

export function emptyTotals(from: bigint): RunTotals {
  return {
    from_position: from.toString(),
    counts: { rows: 0, events: 0, tombstones: 0, skipped: 0, blobs_dropped: 0, kinds: {} },
    skipped: [],
  };
}

function decodeTotals(raw: unknown, from: bigint): RunTotals {
  if (!isPlainObject(raw)) return emptyTotals(from);
  const counts = raw["counts"];
  const skipped = raw["skipped"];
  if (
    typeof raw["from_position"] !== "string" ||
    !POSITION.test(raw["from_position"]) ||
    !isPlainObject(counts) ||
    !Array.isArray(skipped)
  ) {
    malformed();
  }
  const totals = emptyTotals(BigInt(raw["from_position"]));
  for (const key of ["rows", "events", "tombstones", "skipped", "blobs_dropped"] as const) {
    const value = counts[key];
    if (!isNonNegSafeInt(value)) malformed();
    totals.counts[key] = value;
  }
  const kinds = counts["kinds"];
  if (!isPlainObject(kinds)) malformed();
  const tallied = Object.entries(kinds);
  if (tallied.length > MAX_TALLIED_KINDS) malformed();
  for (const [kind, count] of tallied) {
    if (!KIND.test(kind) || !isNonNegSafeInt(count)) malformed();
    totals.counts.kinds[kind] = count;
  }
  for (const skip of skipped.slice(0, MAX_REPORTED_SKIPS)) {
    if (
      !isPlainObject(skip) ||
      typeof skip["position"] !== "string" ||
      !POSITION.test(skip["position"]) ||
      typeof skip["reason"] !== "string"
    ) {
      malformed();
    }
    totals.skipped.push({ position: skip["position"], reason: skip["reason"] as RowSkip["reason"] });
  }
  return totals;
}

export function decodeCursor(cursor: Cursor): LegacyEventsCursor {
  const parsed = parseJsonObjectCursor(cursor, LEGACY_EVENTS_CONNECTOR_ID);
  if (
    parsed["schema"] !== LEGACY_EVENTS_CURSOR_SCHEMA ||
    typeof parsed["mapping_hash"] !== "string" ||
    typeof parsed["position"] !== "string" ||
    !POSITION.test(parsed["position"]) ||
    typeof parsed["done"] !== "boolean"
  ) {
    malformed();
  }
  const position = parsed["position"];
  return {
    schema: LEGACY_EVENTS_CURSOR_SCHEMA,
    mapping_hash: parsed["mapping_hash"],
    position,
    done: parsed["done"],
    run: decodeTotals(parsed["run"], BigInt(position)),
  };
}
