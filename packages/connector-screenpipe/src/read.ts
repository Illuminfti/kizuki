import type { Database } from "bun:sqlite";
import { PLAN_PAGE } from "./cursor";
import { ScreenpipeConnectorError } from "./errors";
import { resolveTimestamp } from "./time";

export interface FrameRow {
  id: number;
  timestamp: string;
  app_name: string | null;
  window_name: string | null;
  browser_url: string | null;
  device_name: string;
  focused: boolean | null;
  full_text: string | null;
  text_source: string | null;
  capture_trigger: string | null;
  snapshot_path: string | null;
  document_path: string | null;
  video_chunk_id: number | null;
  offset_index: number;
}

export interface TranscriptionRow {
  id: number;
  audio_chunk_id: number;
  offset_index: number;
  timestamp: string;
  transcription: string;
  device: string;
  is_input_device: boolean;
  speaker_id: number | null;
  speaker_name: string | null;
  transcription_engine: string;
  start_time: number | null;
  end_time: number | null;
}

type RawRow<T> = Record<keyof T, unknown>;

const FRAMES_SELECT = `SELECT id, timestamp, app_name, window_name, browser_url, device_name,
  focused, full_text, text_source, capture_trigger, snapshot_path,
  document_path, video_chunk_id, offset_index
  FROM frames`;

const TRANSCRIPTIONS_SELECT = `SELECT t.id, t.audio_chunk_id, t.offset_index, t.timestamp,
  t.transcription, t.device, t.is_input_device, t.speaker_id,
  s.name AS speaker_name, t.transcription_engine, t.start_time, t.end_time
  FROM audio_transcriptions t
  LEFT JOIN speakers s ON s.id = t.speaker_id`;

export function toSafeNumber(value: unknown): number | null {
  if (typeof value === "bigint") {
    const converted = Number(value);
    return Number.isSafeInteger(converted) ? converted : null;
  }
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

export function requireRowId(value: unknown, allowZero = false): number {
  const id = toSafeNumber(value);
  if (id === null || (allowZero ? id < 0 : id <= 0)) {
    throw new ScreenpipeConnectorError("parse_error", "kizuki.screenpipe: row id is not a safe integer");
  }
  return id;
}

export function readFrames(db: Database, afterId: number, limit: number, throughId?: number): FrameRow[] {
  return readRange(db, FRAMES_SELECT, "id", afterId, limit, throughId, mapFrameRow);
}

export function readTranscriptions(
  db: Database,
  afterId: number,
  limit: number,
  throughId?: number,
): TranscriptionRow[] {
  return readRange(db, TRANSCRIPTIONS_SELECT, "t.id", afterId, limit, throughId, mapTranscriptionRow);
}

export function seedAfterIds(
  db: Database,
  since: string,
  timeZone: string | null,
): { frame: number; transcription: number } {
  const normalized = new Date(since).toISOString();
  return {
    frame: maxIdBefore(db, "frames", normalized, timeZone),
    transcription: maxIdBefore(db, "audio_transcriptions", normalized, timeZone),
  };
}

function readRange<T>(
  db: Database,
  selectFrom: string,
  idColumn: string,
  afterId: number,
  limit: number,
  throughId: number | undefined,
  map: (row: RawRow<T>) => T,
): T[] {
  const upper = throughId === undefined ? "" : ` AND ${idColumn} <= ?`;
  const args = throughId === undefined ? [afterId, limit] : [afterId, throughId, limit];
  return db
    .query<RawRow<T>, number[]>(`${selectFrom} WHERE ${idColumn} > ?${upper} ORDER BY ${idColumn} LIMIT ?`)
    .all(...args)
    .map(map);
}

const nullableText = (v: unknown): string | null => (typeof v === "string" ? v : null);
const nullableBool = (v: unknown): boolean | null =>
  v === 0 || v === 0n ? false : v === 1 || v === 1n ? true : null;
const nullableFinite = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : typeof v === "bigint" ? toSafeNumber(v) : null;

function mapFrameRow(row: RawRow<FrameRow>): FrameRow {
  return {
    id: requireRowId(row.id),
    timestamp: requireText(row.timestamp, "frames.timestamp"),
    app_name: nullableText(row.app_name),
    window_name: nullableText(row.window_name),
    browser_url: nullableText(row.browser_url),
    device_name: requireText(row.device_name, "frames.device_name"),
    focused: nullableBool(row.focused),
    full_text: nullableText(row.full_text),
    text_source: nullableText(row.text_source),
    capture_trigger: nullableText(row.capture_trigger),
    snapshot_path: nullableText(row.snapshot_path),
    document_path: nullableText(row.document_path),
    video_chunk_id: row.video_chunk_id === null ? null : requireInt(row.video_chunk_id, "frames.video_chunk_id", 1),
    offset_index: requireInt(row.offset_index, "frames.offset_index", 0),
  };
}

function mapTranscriptionRow(row: RawRow<TranscriptionRow>): TranscriptionRow {
  const speakerName = nullableText(row.speaker_name);
  return {
    id: requireRowId(row.id),
    audio_chunk_id: requireInt(row.audio_chunk_id, "audio_transcriptions.audio_chunk_id", 1),
    offset_index: requireInt(row.offset_index, "audio_transcriptions.offset_index", 0),
    timestamp: requireText(row.timestamp, "audio_transcriptions.timestamp"),
    transcription: requireText(row.transcription, "audio_transcriptions.transcription"),
    device: requireText(row.device, "audio_transcriptions.device"),
    is_input_device: requireBool(row.is_input_device, "audio_transcriptions.is_input_device"),
    speaker_id: row.speaker_id === null ? null : requireInt(row.speaker_id, "audio_transcriptions.speaker_id", 1),
    speaker_name: speakerName || null,
    transcription_engine: requireText(row.transcription_engine, "audio_transcriptions.transcription_engine"),
    start_time: row.start_time === null ? null : requireFinite(row.start_time, "audio_transcriptions.start_time"),
    end_time: nullableFinite(row.end_time),
  };
}

function maxIdBefore(
  db: Database,
  table: "frames" | "audio_transcriptions",
  since: string,
  timeZone: string | null,
): number {
  let afterId = 0;
  let maxId = 0;
  while (true) {
    const rows = db
      .query<{ id: unknown; timestamp: unknown }, [number, number]>(
        `SELECT id, timestamp FROM ${table} WHERE id > ? ORDER BY id LIMIT ?`,
      )
      .all(afterId, PLAN_PAGE);
    if (rows.length === 0) break;
    for (const row of rows) {
      const id = requireRowId(row.id, true);
      afterId = id;
      const resolved = resolveTimestamp(row.timestamp, timeZone);
      if (!("iso" in resolved) || resolved.iso >= since) return maxId;
      maxId = id;
    }
    if (rows.length < PLAN_PAGE) break;
  }
  return maxId;
}

function requireInt(value: unknown, column: string, min: number): number {
  const converted = toSafeNumber(value);
  if (converted === null || converted < min) invalidColumn(column);
  return converted;
}

function requireText(value: unknown, column: string): string {
  if (typeof value !== "string") invalidColumn(column);
  return value;
}

function requireBool(value: unknown, column: string): boolean {
  const decoded = nullableBool(value);
  if (decoded === null) invalidColumn(column);
  return decoded;
}

function requireFinite(value: unknown, column: string): number {
  const converted = nullableFinite(value);
  if (converted === null) invalidColumn(column);
  return converted;
}

function invalidColumn(column: string): never {
  throw new ScreenpipeConnectorError("parse_error", `kizuki.screenpipe: ${column} has an invalid value`);
}
