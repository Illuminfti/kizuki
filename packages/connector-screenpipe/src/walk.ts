import type { Database } from "bun:sqlite";
import type { CaptureEventInput } from "@kizuki/core";
import type { ParsedScreenpipeConfig } from "./config";
import type { ScreenpipeCursor } from "./cursor";
import { ScreenpipeConnectorError } from "./errors";
import { mapFrame, mapTranscription } from "./map";
import { readFrames, readTranscriptions, type FrameRow, type TranscriptionRow } from "./read";
import { offsetSeconds, resolveTimestamp } from "./time";

export type StreamKind = "frame" | "transcription";

const STREAM_PAGE = 64;

export interface PreparedEvent {
  stream: StreamKind;
  id: number;
  occurredAt: string;
  event: CaptureEventInput;
}

export interface StreamWalker {
  peek(): PreparedEvent | null;
  take(): void;
  readonly paused: boolean;
  readonly done: boolean;
}

export function comparePrepared(left: PreparedEvent, right: PreparedEvent): number {
  if (left.occurredAt !== right.occurredAt) return left.occurredAt < right.occurredAt ? -1 : 1;
  if (left.stream !== right.stream) return left.stream < right.stream ? -1 : 1;
  return left.id - right.id;
}

export function createWalkers(
  db: Database,
  cursor: ScreenpipeCursor,
  boundary: string,
  observedAt: string,
  config: ParsedScreenpipeConfig,
): { frames: StreamWalker; transcriptions: StreamWalker } {
  return {
    frames: new RowWalker(
      cursor.last_frame_id,
      cursor.snapshot_frame_max,
      (after, limit, through) => readFrames(db, after, limit, through),
      (row) => prepareFrame(row, boundary, observedAt, config),
      (id) => { cursor.last_frame_id = id; },
    ),
    transcriptions: new RowWalker(
      cursor.last_transcription_id,
      cursor.snapshot_transcription_max,
      (after, limit, through) => readTranscriptions(db, after, limit, through),
      (row) => prepareTranscription(row, boundary, observedAt, config),
      (id) => { cursor.last_transcription_id = id; },
    ),
  };
}

class RowWalker<T extends { id: number }> implements StreamWalker {
  #buffer: T[] = [];
  #index = 0;
  #after: number;
  #pending: PreparedEvent | null | undefined;
  paused = false;
  done = false;

  constructor(
    afterId: number,
    private readonly throughId: number,
    private readonly readPage: (after: number, limit: number, through: number) => T[],
    private readonly prepare: (row: T) => PreparedEvent | null,
    private readonly commitId: (id: number) => void,
  ) {
    this.#after = afterId;
    this.done = this.#after >= throughId;
  }

  peek(): PreparedEvent | null {
    if (this.#pending === undefined) this.#pending = this.#pull();
    return this.#pending;
  }

  take(): void {
    const pending = this.peek();
    if (pending === null) return;
    this.commitId(pending.id);
    this.#after = pending.id;
    this.#pending = undefined;
    if (this.#after >= this.throughId) this.done = true;
  }

  #pull(): PreparedEvent | null {
    if (this.paused || this.done) return null;
    if (this.#index >= this.#buffer.length) {
      if (this.#after >= this.throughId) {
        this.done = true;
        return null;
      }
      this.#buffer = this.readPage(this.#after, STREAM_PAGE, this.throughId);
      this.#index = 0;
    }
    const row = this.#buffer[this.#index++];
    if (row === undefined) {
      this.done = true;
      return null;
    }
    const prepared = this.prepare(row);
    if (prepared === null) this.paused = true;
    return prepared;
  }
}

function prepareFrame(
  row: FrameRow,
  boundary: string,
  observedAt: string,
  config: ParsedScreenpipeConfig,
): PreparedEvent | null {
  const iso = requireRowTimestamp("frame", row.id, row.timestamp, config.timezone);
  if (iso > boundary) return null;
  if (row.full_text === null || row.full_text.trim().length === 0) {
    throw malformedRow("frame", row.id, "text");
  }
  const event = mapFrame(row, observedAt, { occurredAt: iso, retainFullUrls: config.retain_full_urls });
  return { stream: "frame", id: row.id, occurredAt: iso, event };
}

function prepareTranscription(
  row: TranscriptionRow,
  boundary: string,
  observedAt: string,
  config: ParsedScreenpipeConfig,
): PreparedEvent | null {
  const baseIso = requireRowTimestamp("transcription", row.id, row.timestamp, config.timezone);
  const occurredAt = offsetSeconds(baseIso, row.start_time);
  if (occurredAt === null) throw malformedRow("transcription", row.id, "offset");
  if (occurredAt > boundary) return null;
  const event = mapTranscription(row, observedAt, {
    occurredAt: baseIso,
    retainFullUrls: config.retain_full_urls,
  });
  return { stream: "transcription", id: row.id, occurredAt, event };
}

function requireRowTimestamp(kind: StreamKind, id: number, raw: string, timeZone: string | null): string {
  const resolved = resolveTimestamp(raw, timeZone);
  if ("reject" in resolved) throw malformedRow(kind, id, "timestamp");
  return resolved.iso;
}

function malformedRow(kind: StreamKind, id: number, field: string): ScreenpipeConnectorError {
  return new ScreenpipeConnectorError(
    "parse_error",
    `kizuki.screenpipe: malformed ${kind}:${id} ${field}; checkpoint was not advanced`,
  );
}
