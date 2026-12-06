import { isPlainObject } from "@kizuki/core";
import { ScreenpipeConnectorError } from "./errors";
import type { DatabaseIdentity } from "./identity";

export const SCREENPIPE_CURSOR_SCHEMA = "kizuki.screenpipe-cursor/v2" as const;

export const CURSOR_PHASES = ["continue", "caught_up", "exhausted"] as const;
export type CursorPhase = (typeof CURSOR_PHASES)[number];

export interface SkippedCounters {
  frames_without_text: number;
  frames_bad_timestamp: number;
  frames_offset_unknown: number;
  transcriptions_bad_timestamp: number;
  transcriptions_bad_offset: number;
  transcriptions_offset_unknown: number;
}

export interface ScreenpipeCursor {
  schema: typeof SCREENPIPE_CURSOR_SCHEMA;
  last_frame_id: number;
  last_transcription_id: number;
  skipped: SkippedCounters;
  db_path: string;
  db_fingerprint: string;
  high_water_frame: number;
  high_water_transcription: number;
  snapshot_frame_max: number;
  snapshot_transcription_max: number;
  oldest_skipped_frame_id: number;
  oldest_skipped_transcription_id: number;
  phase: CursorPhase;
}

export const BATCH_LIMIT = 500;
export const MAX_TEXT_CHARS = 65_536;
export const DEFAULT_SETTLE_SECONDS = 300;
export const MAX_PLAN_IDS = 10_000;
export const PLAN_PAGE = 5_000;
export const DISTINCT_SCAN_CAP = 1_000;
export const PLAN_DEADLINE_MS = 2_000;
export const SKIP_DEGRADE_THRESHOLD = 1;

const COUNTER_KEYS = [
  "last_frame_id", "last_transcription_id", "high_water_frame", "high_water_transcription",
  "snapshot_frame_max", "snapshot_transcription_max", "oldest_skipped_frame_id", "oldest_skipped_transcription_id",
] as const;

const TOP_LEVEL_KEYS = ["schema", "skipped", "db_path", "db_fingerprint", "phase", ...COUNTER_KEYS] as const;

export const SKIPPED_KEYS = [
  "frames_without_text", "frames_bad_timestamp", "frames_offset_unknown",
  "transcriptions_bad_timestamp", "transcriptions_bad_offset", "transcriptions_offset_unknown",
] as const;

export function emptySkipped(): SkippedCounters {
  return Object.fromEntries(SKIPPED_KEYS.map((key) => [key, 0])) as unknown as SkippedCounters;
}

export function parseSkipTotal(skipped: SkippedCounters): number {
  return SKIPPED_KEYS.reduce((sum, key) => (key === "frames_without_text" ? sum : sum + skipped[key]), 0);
}

export function initialCursor(
  identity: DatabaseIdentity,
  afterIds?: { frame: number; transcription: number },
): ScreenpipeCursor {
  const frame = afterIds?.frame ?? 0;
  const transcription = afterIds?.transcription ?? 0;
  if (!isCounter(frame) || !isCounter(transcription)) malformedCursor();
  return canonicalCursor({
    schema: SCREENPIPE_CURSOR_SCHEMA,
    last_frame_id: frame,
    last_transcription_id: transcription,
    skipped: emptySkipped(),
    db_path: identity.path,
    db_fingerprint: identity.fingerprint,
    high_water_frame: identity.max_frame_id,
    high_water_transcription: identity.max_transcription_id,
    snapshot_frame_max: identity.max_frame_id,
    snapshot_transcription_max: identity.max_transcription_id,
    oldest_skipped_frame_id: 0,
    oldest_skipped_transcription_id: 0,
    phase: "continue",
  });
}

export function parseCursor(cursor: string): ScreenpipeCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(cursor) as unknown;
  } catch (error) {
    throw new ScreenpipeConnectorError("parse_error", "kizuki.screenpipe: malformed cursor", { cause: error });
  }
  return validateCursor(parsed);
}

export function encodeCursor(cursor: ScreenpipeCursor): string {
  return JSON.stringify(validateCursor(canonicalCursor(cursor)));
}

export function replayFrom(
  cursor: ScreenpipeCursor,
  from: { frame?: number; transcription?: number },
): ScreenpipeCursor {
  const frame = from.frame ?? cursor.last_frame_id;
  const transcription = from.transcription ?? cursor.last_transcription_id;
  if (!isCounter(frame) || !isCounter(transcription)) {
    throw new ScreenpipeConnectorError(
      "misconfigured",
      "kizuki.screenpipe: replay ids must be safe non-negative integers",
    );
  }
  return canonicalCursor({ ...cursor, last_frame_id: frame, last_transcription_id: transcription, phase: "continue" });
}

export function assertCompatibleIdentity(cursor: ScreenpipeCursor, identity: DatabaseIdentity): void {
  if (
    cursor.db_path !== identity.path ||
    cursor.db_fingerprint !== identity.fingerprint ||
    identity.max_frame_id < cursor.last_frame_id ||
    identity.max_transcription_id < cursor.last_transcription_id ||
    identity.max_frame_id < cursor.high_water_frame ||
    identity.max_transcription_id < cursor.high_water_transcription
  ) {
    throw new ScreenpipeConnectorError(
      "reset_detected",
      "kizuki.screenpipe: source database was replaced, rewound, or rebound; enroll a new connection and rebackfill",
    );
  }
}

export function canonicalCursor(cursor: ScreenpipeCursor): ScreenpipeCursor {
  return {
    schema: SCREENPIPE_CURSOR_SCHEMA,
    last_frame_id: cursor.last_frame_id,
    last_transcription_id: cursor.last_transcription_id,
    skipped: { ...cursor.skipped },
    db_path: cursor.db_path,
    db_fingerprint: cursor.db_fingerprint,
    high_water_frame: cursor.high_water_frame,
    high_water_transcription: cursor.high_water_transcription,
    snapshot_frame_max: cursor.snapshot_frame_max,
    snapshot_transcription_max: cursor.snapshot_transcription_max,
    oldest_skipped_frame_id: cursor.oldest_skipped_frame_id,
    oldest_skipped_transcription_id: cursor.oldest_skipped_transcription_id,
    phase: cursor.phase,
  };
}

function validateCursor(parsed: unknown): ScreenpipeCursor {
  if (
    !isPlainObject(parsed) ||
    !hasExactKeys(parsed, TOP_LEVEL_KEYS) ||
    parsed["schema"] !== SCREENPIPE_CURSOR_SCHEMA ||
    typeof parsed["db_path"] !== "string" ||
    parsed["db_path"].length === 0 ||
    typeof parsed["db_fingerprint"] !== "string" ||
    !/^[0-9a-f]{64}$/.test(parsed["db_fingerprint"]) ||
    typeof parsed["phase"] !== "string" ||
    !(CURSOR_PHASES as readonly string[]).includes(parsed["phase"]) ||
    !COUNTER_KEYS.every((key) => isCounter(parsed[key]))
  ) {
    malformedCursor();
  }
  const skipped = parsed["skipped"];
  if (!isPlainObject(skipped) || !hasExactKeys(skipped, SKIPPED_KEYS)) malformedCursor();
  const counters = emptySkipped();
  for (const key of SKIPPED_KEYS) {
    const count = skipped[key];
    if (!isCounter(count)) malformedCursor();
    counters[key] = count;
  }
  return canonicalCursor({ ...(parsed as unknown as ScreenpipeCursor), skipped: counters });
}

function isCounter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function malformedCursor(): never {
  throw new ScreenpipeConnectorError("parse_error", "kizuki.screenpipe: malformed cursor");
}
