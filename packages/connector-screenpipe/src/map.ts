import path from "node:path";
import type { CaptureEventInput, SubjectRef } from "@kizuki/core";
import { SCREENPIPE_CONNECTOR_ID } from "./config";
import { MAX_TEXT_CHARS } from "./cursor";
import { ScreenpipeConnectorError } from "./errors";
import type { FrameRow, TranscriptionRow } from "./read";
import { offsetSeconds, resolveTimestamp } from "./time";

export interface MapOptions {
  occurredAt?: string;
  timeZone?: string | null;
  retainFullUrls?: boolean;
}

const SECRET_SEGMENT = /^(?:[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]+)$/;

export function slug(name: string): string {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

/** A reversible, exact source identity. Slugs are display-only. */
export function sourceIdentity(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

export function subjectId(kind: "app" | "audio-device", value: string): string {
  return `screenpipe:${kind}:v2:${sourceIdentity(value)}`;
}

export function siteHost(browserUrl: string | null): string | null {
  const parsed = parseHttpUrl(browserUrl);
  if (parsed === null) return null;
  return parsed.hostname.toLowerCase().replace(/\.+$/, "") || null;
}

export function redactBrowserUrl(browserUrl: string | null, retainFull: boolean): string | null {
  const parsed = parseHttpUrl(browserUrl);
  if (parsed === null) return null;
  if (retainFull) return parsed.toString();
  const pathname = parsed.pathname
    .split("/")
    .map((segment) => (SECRET_SEGMENT.test(segment) ? "[redacted]" : segment))
    .join("/");
  return `${parsed.origin}${pathname === "" ? "/" : pathname}`;
}

export function mapFrame(
  row: FrameRow,
  observedAt: string,
  options: MapOptions = {},
): CaptureEventInput {
  const occurredAt =
    options.occurredAt ?? requiredTimestamp(row.timestamp, "frame", options.timeZone ?? null);
  if (row.full_text === null) {
    throw new ScreenpipeConnectorError("parse_error", "kizuki.screenpipe: frame text is unavailable");
  }
  const browserUrl = redactBrowserUrl(row.browser_url, options.retainFullUrls === true);
  const subjects: SubjectRef[] = [];
  if (row.app_name) {
    subjects.push({ subject_id: subjectId("app", row.app_name), role: "about", display_name: row.app_name });
  }
  const host = siteHost(browserUrl ?? row.browser_url);
  if (host !== null) {
    subjects.push({ subject_id: `screenpipe:site:${host}`, role: "about", display_name: host });
  }
  const attachments =
    row.snapshot_path !== null && row.snapshot_path.length > 0
      ? [{ attachment_id: "snapshot", media_type: "image/jpeg", filename: path.basename(row.snapshot_path) }]
      : [];

  return buildEvent(`frame:${row.id}`, "screen_text", occurredAt, observedAt, row.full_text, subjects, attachments, {
    frame_id: row.id,
    device_name: row.device_name,
    app_name: row.app_name,
    window_name: row.window_name,
    browser_url: browserUrl,
    document_path: row.document_path,
    focused: row.focused,
    capture_trigger: row.capture_trigger,
    text_source: row.text_source,
    video_chunk_id: row.video_chunk_id,
    offset_index: row.offset_index,
  });
}

export function mapTranscription(
  row: TranscriptionRow,
  observedAt: string,
  options: MapOptions = {},
): CaptureEventInput {
  const base =
    options.occurredAt ?? requiredTimestamp(row.timestamp, "transcription", options.timeZone ?? null);
  const occurredAt = offsetSeconds(base, row.start_time);
  if (occurredAt === null) {
    throw new ScreenpipeConnectorError("parse_error", "kizuki.screenpipe: transcription offset is invalid");
  }
  const subjects: SubjectRef[] = [];
  if (row.speaker_id !== null) {
    subjects.push({
      subject_id: `screenpipe:speaker:${row.speaker_id}`,
      role: "from",
      ...(row.speaker_name !== null ? { display_name: row.speaker_name } : {}),
    });
  }
  if (row.device.length > 0) {
    subjects.push({ subject_id: subjectId("audio-device", row.device), role: "about", display_name: row.device });
  }

  return buildEvent(
    `transcription:${row.id}`,
    "audio_transcription",
    occurredAt,
    observedAt,
    row.transcription,
    subjects,
    [],
    {
      transcription_id: row.id,
      audio_chunk_id: row.audio_chunk_id,
      offset_index: row.offset_index,
      device: row.device,
      is_input_device: row.is_input_device,
      transcription_engine: row.transcription_engine,
      start_time: row.start_time,
      end_time: row.end_time,
      speaker_id: row.speaker_id,
    },
  );
}

function buildEvent(
  source_record_id: string,
  kind: CaptureEventInput["kind"],
  occurred_at: string,
  observed_at: string,
  rawText: string,
  subjects: SubjectRef[],
  attachments: CaptureEventInput["attachments"],
  metadata: Record<string, unknown>,
): CaptureEventInput {
  return {
    schema: "kizuki.event/v1",
    connector_id: SCREENPIPE_CONNECTOR_ID,
    source_record_id,
    kind,
    occurred_at,
    observed_at,
    text: truncateText(rawText),
    subjects,
    sensitivity_hint: "private",
    deleted: false,
    attachments,
    metadata: { ...metadata, text_truncated: rawText.length > MAX_TEXT_CHARS },
  };
}

function parseHttpUrl(raw: string | null): URL | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
  } catch {
    return null;
  }
}

function truncateText(text: string): string {
  if (text.length <= MAX_TEXT_CHARS) return text;
  const cut = text.slice(0, MAX_TEXT_CHARS);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

function requiredTimestamp(raw: string, rowKind: string, timeZone: string | null): string {
  const resolved = resolveTimestamp(raw, timeZone);
  if ("reject" in resolved) {
    throw new ScreenpipeConnectorError(
      "parse_error",
      `kizuki.screenpipe: ${rowKind} timestamp is ${resolved.reject === "offset_unknown" ? "offset-unknown" : "invalid"}`,
    );
  }
  return resolved.iso;
}
