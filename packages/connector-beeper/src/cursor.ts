import { isPlainObject, KizukiError } from "@kizuki/core";

export const BEEPER_CURSOR_SCHEMA = "kizuki.beeper-cursor/v1" as const;
export type BeeperPhase = "backfill" | "sync";
export interface BeeperCursor { schema: typeof BEEPER_CURSOR_SCHEMA; phase: BeeperPhase; before: string | null; after: string | null; }

const KEYS = ["schema", "phase", "before", "after"] as const;
const malformed = (): KizukiError => new KizukiError("parse_error", "kizuki.beeper: malformed cursor");
const validPoint = (v: unknown): v is string => typeof v === "string" && v.length > 0 && Buffer.byteLength(v) <= 8 * 1024;
const optionalPoint = (v: unknown): v is string | null => v === null || validPoint(v);

function validate(phase: unknown, before: unknown, after: unknown): BeeperCursor {
  if ((phase !== "backfill" && phase !== "sync") || !optionalPoint(before) || !optionalPoint(after) || (phase === "sync" && before !== null)) throw malformed();
  return { schema: BEEPER_CURSOR_SCHEMA, phase, before, after };
}

export function parseBeeperCursor(raw: string): BeeperCursor {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw malformed(); }
  if (!isPlainObject(value) || value.schema !== BEEPER_CURSOR_SCHEMA) throw malformed();
  const keys = Object.keys(value);
  if (keys.length === 2 && Object.hasOwn(value, "cursor")) {
    if (!validPoint(value.cursor)) throw malformed();
    return { schema: BEEPER_CURSOR_SCHEMA, phase: "backfill", before: value.cursor, after: null };
  }
  if (keys.length !== KEYS.length || !KEYS.every((k) => Object.hasOwn(value, k))) throw malformed();
  return validate(value.phase, value.before, value.after);
}

export function encodeBeeperCursor(cursor: Omit<BeeperCursor, "schema">): string {
  return JSON.stringify(validate(cursor.phase, cursor.before, cursor.after));
}
