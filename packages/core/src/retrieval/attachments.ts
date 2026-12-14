import type { AttachmentRef } from "../contracts/event";
import { isPlainObject } from "../util/validate";

export const ATTACHMENT_MODALITIES = [
  "image",
  "screenshot",
  "audio",
  "video",
  "pdf",
  "document",
  "other",
] as const;

export type AttachmentModality = (typeof ATTACHMENT_MODALITIES)[number];

/** Maximum Unicode code points retained in an attachment caption/transcript summary. */
export const ATTACHMENT_SUMMARY_CODE_POINTS = 240;
/** Maximum attachment entries embedded into one retrieval document's searchable text. */
export const MAX_INDEXED_ATTACHMENTS = 16;
/** Maximum raw summary code points handed to redaction before final cutting. */
export const MAX_RAW_ATTACHMENT_SUMMARY_CHARS = 4_096;

export interface AttachmentProvenance {
  event_id: string;
  connector_id: string;
  source_record_id?: string;
}

/**
 * Redacted, source-linked attachment metadata exposed in serving search,
 * timeline, and delta drill-down results.
 */
export interface ServedAttachment {
  /** Stable attachment id within the capturing event. */
  attachment_id: string;
  /** Normalized MIME media type (e.g. "image/png", "audio/ogg", "application/pdf"). */
  media_type: string;
  /** Derived multimodal category for direct multimodal agent routing. */
  modality: AttachmentModality;
  /** Original filename when captured. */
  filename?: string;
  /** Size in bytes when captured. */
  byte_size?: number;
  /** Bounded caption, alt-text, OCR, or voice transcript summary when available. */
  summary?: string;
  /** Occurrence timestamp of the capturing event (RFC3339). */
  occurred_at: string;
  /** Direct source custody back to the authoritative ledger event. */
  provenance: AttachmentProvenance;
}

/** Internal extracted attachment before serving-layer redaction. */
export interface ExtractedAttachment extends ServedAttachment {
  /** Explicit metadata caption/transcript before final serving truncation. */
  raw_summary?: string;
  /** True when `summary` was derived from the capturing event's own `text`. */
  summary_from_event_text?: boolean;
}

export interface AttachmentFilter {
  has_attachments?: boolean;
  media_type?: string;
  modality?: AttachmentModality;
}

export interface AttachmentSourceInput {
  event_id: string;
  connector_id: string;
  source_record_id?: string | undefined;
  occurred_at: string;
  text?: string | undefined;
  attachments: readonly AttachmentRef[] | string | undefined;
  metadata?: Record<string, unknown> | string | null | undefined;
}

export interface IndexedAttachmentMarker {
  modality: AttachmentModality;
  media_type: string;
  filename?: string;
}

/** Priority-ordered metadata keys identifying a thread, conversation, or channel. */
export const THREAD_METADATA_KEYS = [
  "thread_id",
  "conversation_id",
  "chat_id",
  "channel_id",
  "room_id",
  "chat",
] as const;

const SUMMARY_KEYS = [
  "transcript_summary",
  "transcript",
  "caption",
  "alt_text",
  "alt",
  "ocr_text",
  "summary",
  "description",
] as const;

const SCREENSHOT_FILENAME = /(?:^|[^a-z0-9])(screen[\s._-]?(?:shot|capture|grab|recording)|snip|截屏|スクリーンショット)(?:[^a-z0-9]|$)/i;
const AUDIO_EXT = /\.(?:ogg|opus|m4a|mp3|wav|aac|amr|caf|flac|oga|weba)$/i;
const VIDEO_EXT = /\.(?:mp4|mov|m4v|webm|mkv|avi|3gp)$/i;
const IMAGE_EXT = /\.(?:png|jpe?g|webp|gif|heic|heif|bmp|tiff?|avif|svg)$/i;
const PDF_EXT = /\.pdf$/i;
const DOCUMENT_EXT = /\.(?:docx?|xlsx?|pptx?|rtf|odt|ods|odp|epub|csv|tsv|md|markdown|txt|html?)$/i;
const PLACEHOLDER_EVENT_TEXT = /^(?:<attached:\s*[^>]+>|<media\s+omitted>|image\s+omitted|audio\s+omitted|video\s+omitted|document\s+omitted|\(file\s+attached\)|\[(?:image|photo|audio|voice|video|file|pdf|attachment|screenshot)\])[\s.]*$/i;
const DOCUMENT_MEDIA_TYPES = new Set([
  "application/rtf",
  "application/msword",
  "application/epub+zip",
  "application/json",
  "application/xml",
  "application/xhtml+xml",
]);

function parseJsonRecord(raw: Record<string, unknown> | string | null | undefined): Record<string, unknown> | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") return isPlainObject(raw) ? raw : null;
  if (raw.length === 0 || raw === "{}") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseAttachmentRefs(raw: readonly AttachmentRef[] | string | undefined): readonly AttachmentRef[] {
  if (raw === undefined) return [];
  if (typeof raw !== "string") return Array.isArray(raw) ? raw : [];
  if (raw.length === 0 || raw === "[]") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as AttachmentRef[]) : [];
  } catch {
    return [];
  }
}

function normalizeMime(mediaType: string): string {
  const base = mediaType.split(";", 1)[0] ?? mediaType;
  return base.trim().toLowerCase();
}

function isScreenshotMetadata(meta: Record<string, unknown> | null): boolean {
  if (meta === null) return false;
  if (meta["is_screenshot"] === true || meta["screenshot"] === true) return true;
  for (const key of ["media", "kind", "media_kind", "attachment_kind", "category"] as const) {
    const value = meta[key];
    if (typeof value === "string" && value.trim().toLowerCase() === "screenshot") return true;
  }
  return false;
}

function isVoiceMetadata(meta: Record<string, unknown> | null): boolean {
  if (meta === null) return false;
  if (meta["is_voice_note"] === true || meta["voice_note"] === true || meta["ptt"] === true) return true;
  for (const key of ["media", "kind", "media_kind", "attachment_kind", "category"] as const) {
    const value = meta[key];
    if (typeof value === "string") {
      const lower = value.trim().toLowerCase();
      if (lower === "voice" || lower === "voice_note" || lower === "voice_memo" || lower === "audio" || lower === "ptt") {
        return true;
      }
    }
  }
  return false;
}

/** Deterministic multimodal classification from MIME type, filename, and metadata hints. */
export function classifyAttachmentModality(
  mediaType: string,
  filename?: string,
  metadata?: Record<string, unknown> | null,
): AttachmentModality {
  const mime = normalizeMime(mediaType);
  const meta = metadata ?? null;

  if (mime === "application/pdf" || (filename !== undefined && PDF_EXT.test(filename))) {
    return "pdf";
  }
  if (mime.startsWith("image/") || (mime === "application/octet-stream" && filename !== undefined && IMAGE_EXT.test(filename))) {
    if ((filename !== undefined && SCREENSHOT_FILENAME.test(filename)) || isScreenshotMetadata(meta)) {
      return "screenshot";
    }
    return "image";
  }
  if (
    mime.startsWith("audio/") ||
    isVoiceMetadata(meta) ||
    (mime === "application/octet-stream" && filename !== undefined && AUDIO_EXT.test(filename))
  ) {
    return "audio";
  }
  if (mime.startsWith("video/") || (mime === "application/octet-stream" && filename !== undefined && VIDEO_EXT.test(filename))) {
    return "video";
  }
  if (
    mime.startsWith("text/") ||
    DOCUMENT_MEDIA_TYPES.has(mime) ||
    mime.startsWith("application/vnd.openxmlformats-") ||
    mime.startsWith("application/vnd.oasis.opendocument.") ||
    mime.startsWith("application/vnd.ms-") ||
    (filename !== undefined && DOCUMENT_EXT.test(filename))
  ) {
    return "document";
  }
  return "other";
}

/** Matches an attachment against exact or prefix MIME filters and multimodal categories. */
export function attachmentMatchesFilter(
  attachment: Pick<ServedAttachment, "media_type" | "modality">,
  filter: Pick<AttachmentFilter, "media_type" | "modality">,
): boolean {
  if (filter.media_type !== undefined) {
    const wanted = filter.media_type.trim().toLowerCase();
    const actual = normalizeMime(attachment.media_type);
    if (wanted.endsWith("/*")) {
      const prefix = wanted.slice(0, -1);
      if (!actual.startsWith(prefix)) return false;
    } else if (wanted.endsWith("/")) {
      if (!actual.startsWith(wanted)) return false;
    } else if (actual !== wanted) {
      return false;
    }
  }
  if (filter.modality !== undefined) {
    if (filter.modality === "image") {
      if (attachment.modality !== "image" && attachment.modality !== "screenshot") return false;
    } else if (attachment.modality !== filter.modality) {
      return false;
    }
  }
  return true;
}

function firstNonBlankString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

function lookupMetaAttachmentEntry(
  meta: Record<string, unknown>,
  ref: AttachmentRef,
  index: number,
): Record<string, unknown> | null {
  const listed = meta["attachments"];
  if (!Array.isArray(listed)) return null;
  for (const item of listed) {
    if (!isPlainObject(item)) continue;
    const id = firstNonBlankString(item, ["attachment_id", "id", "file_id"]);
    if (id !== undefined && id === ref.attachment_id) return item;
    if (ref.filename !== undefined) {
      const name = firstNonBlankString(item, ["filename", "name"]);
      if (name !== undefined && name === ref.filename) return item;
    }
  }
  const positional = listed[index];
  return isPlainObject(positional) ? positional : null;
}

function lookupKeyedSummary(
  meta: Record<string, unknown>,
  ref: AttachmentRef,
): string | undefined {
  for (const mapKey of ["attachment_summaries", "attachment_transcripts", "attachment_captions"] as const) {
    const bag = meta[mapKey];
    if (!isPlainObject(bag)) continue;
    const byId = bag[ref.attachment_id];
    if (typeof byId === "string" && byId.trim().length > 0) return byId.trim();
    if (ref.filename !== undefined) {
      const byName = bag[ref.filename];
      if (typeof byName === "string" && byName.trim().length > 0) return byName.trim();
    }
  }
  return undefined;
}

function collapseBounded(text: string, maxCodePoints: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxCodePoints) return collapsed;
  return Array.from(collapsed).slice(0, maxCodePoints).join("");
}

function meaningfulEventText(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const trimmed = text.trim();
  if (trimmed.length === 0 || PLACEHOLDER_EVENT_TEXT.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Extracts normalized multimodal attachment descriptors from an event's
 * authoritative `attachments`, `metadata`, and `text` columns.
 */
export function parseEventAttachments(input: AttachmentSourceInput): ExtractedAttachment[] {
  const refs = parseAttachmentRefs(input.attachments);
  if (refs.length === 0) return [];
  const meta = parseJsonRecord(input.metadata);
  const eventSummary = meta !== null ? firstNonBlankString(meta, SUMMARY_KEYS) : undefined;
  const fallbackText = meaningfulEventText(input.text);
  const out: ExtractedAttachment[] = [];

  for (let i = 0; i < refs.length; i += 1) {
    const raw = refs[i];
    if (!isPlainObject(raw)) continue;
    const attachmentId = typeof raw["attachment_id"] === "string" ? raw["attachment_id"] : "";
    const mediaTypeRaw = typeof raw["media_type"] === "string" ? raw["media_type"] : "";
    if (attachmentId.length === 0 || mediaTypeRaw.length === 0) continue;
    const mediaType = normalizeMime(mediaTypeRaw);
    const filename = typeof raw["filename"] === "string" && raw["filename"].length > 0 ? raw["filename"] : undefined;
    const byteSize =
      typeof raw["byte_size"] === "number" && Number.isSafeInteger(raw["byte_size"]) && raw["byte_size"] >= 0
        ? raw["byte_size"]
        : undefined;

    const perItemMeta = meta !== null ? lookupMetaAttachmentEntry(meta, raw as AttachmentRef, i) : null;
    const explicitSummary =
      (perItemMeta !== null ? firstNonBlankString(perItemMeta, SUMMARY_KEYS) : undefined) ??
      (meta !== null ? lookupKeyedSummary(meta, raw as AttachmentRef) : undefined) ??
      eventSummary;
    const modality = classifyAttachmentModality(mediaType, filename, perItemMeta ?? meta);

    const summaryText = explicitSummary ?? fallbackText;
    const summaryFromEventText = explicitSummary === undefined && fallbackText !== undefined;

    out.push({
      attachment_id: attachmentId,
      media_type: mediaType,
      modality,
      ...(filename !== undefined ? { filename } : {}),
      ...(byteSize !== undefined ? { byte_size: byteSize } : {}),
      ...(summaryText !== undefined ? { summary: collapseBounded(summaryText, ATTACHMENT_SUMMARY_CODE_POINTS) } : {}),
      ...(explicitSummary !== undefined ? { raw_summary: explicitSummary } : {}),
      ...(summaryFromEventText ? { summary_from_event_text: true } : {}),
      occurred_at: input.occurred_at,
      provenance: {
        event_id: input.event_id,
        connector_id: input.connector_id,
        ...(input.source_record_id !== undefined && input.source_record_id.length > 0
          ? { source_record_id: input.source_record_id }
          : {}),
      },
    });
  }
  return out;
}

function metadataScalarString(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

/**
 * Extracts the primary canonical thread/conversation/channel identifier from an
 * event's metadata JSON object or raw JSON string.
 */
export function extractThreadId(
  metadata: Record<string, unknown> | string | null | undefined,
): string | null {
  const meta = parseJsonRecord(metadata);
  if (meta === null) return null;
  for (const key of THREAD_METADATA_KEYS) {
    const candidate = metadataScalarString(meta[key]);
    if (candidate !== null) return candidate;
  }
  return null;
}

/**
 * Extracts all canonical thread/conversation/channel identifiers present in an
 * event's metadata JSON object or raw JSON string, in priority key order.
 */
export function extractThreadCandidates(
  metadata: Record<string, unknown> | string | null | undefined,
): string[] {
  const meta = parseJsonRecord(metadata);
  if (meta === null) return [];
  const out: string[] = [];
  for (const key of THREAD_METADATA_KEYS) {
    const candidate = metadataScalarString(meta[key]);
    if (candidate !== null) out.push(candidate);
  }
  return out;
}

/** True when any thread/conversation/channel metadata field equals `target`. */
export function eventMatchesThreadId(
  metadata: Record<string, unknown> | string | null | undefined,
  target: string,
): boolean {
  const meta = parseJsonRecord(metadata);
  if (meta === null) return false;
  for (const key of THREAD_METADATA_KEYS) {
    const candidate = metadataScalarString(meta[key]);
    if (candidate !== null && candidate === target) return true;
  }
  return false;
}

export function safeMarkerToken(value: string): string {
  return value.replace(/[\r\n\t\[\]]+/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Deterministic, ASCII-delimiter-safe attachment index text appended to event
 * retrieval documents when attachments exist. Returns `""` when empty.
 */
export function formatAttachmentSearchText(
  attachments: readonly ExtractedAttachment[],
  includeFallbackSummary = false,
): string {
  if (attachments.length === 0) return "";
  const lines: string[] = [];
  const cap = Math.min(attachments.length, MAX_INDEXED_ATTACHMENTS);
  for (let i = 0; i < cap; i += 1) {
    const att = attachments[i]!;
    const media = safeMarkerToken(att.media_type);
    const filename = att.filename !== undefined ? safeMarkerToken(att.filename) : "";
    const header = filename.length > 0
      ? `[attachment ${att.modality} ${media} ${filename}]`
      : `[attachment ${att.modality} ${media}]`;
    const summary =
      att.summary !== undefined && (includeFallbackSummary || !att.summary_from_event_text)
        ? safeMarkerToken(att.summary)
        : "";
    lines.push(summary.length > 0 ? `${header} ${summary}` : header);
  }
  return lines.join("\n");
}

/**
 * Authoritative retrieval-document text for an event. Events with no
 * attachments keep `text` byte-identical to preserve all existing hashes.
 */
export function eventRetrievalText(
  text: string,
  attachments: readonly ExtractedAttachment[],
): string {
  if (attachments.length === 0) return text;
  const attachmentText = formatAttachmentSearchText(attachments, false);
  if (attachmentText.length === 0) return text;
  return text.length === 0 ? attachmentText : `${text}\n${attachmentText}`;
}

const MARKER_LINE = /^\[attachment ([a-z]+) ([^\s\]]+)(?: ([^\]]+))?\]/;
const MODALITY_SET = new Set<string>(ATTACHMENT_MODALITIES);

/**
 * Extracts indexed attachment descriptors from retrieval document text lines
 * emitted by `formatAttachmentSearchText` so retrieval stores can maintain
 * structured attachment indexes without altering the v1 11-field RetrievalDoc shape.
 */
export function parseIndexedAttachmentMarkers(text: string): IndexedAttachmentMarker[] {
  if (!text.includes("[attachment ")) return [];
  const markers: IndexedAttachmentMarker[] = [];
  for (const line of text.split("\n")) {
    const match = MARKER_LINE.exec(line);
    if (match === null) continue;
    const modality = match[1]!;
    const mediaType = match[2]!;
    if (!MODALITY_SET.has(modality) || mediaType.length === 0) continue;
    const filename = match[3]?.trim();
    markers.push({
      modality: modality as AttachmentModality,
      media_type: mediaType.toLowerCase(),
      ...(filename !== undefined && filename.length > 0 ? { filename } : {}),
    });
  }
  return markers;
}
