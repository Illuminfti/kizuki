import { isRfc3339 } from "@kizuki/core";
import type { AttachmentRef, CaptureEventInput } from "@kizuki/core";
import { collectSubjects } from "./addresses";
import { decodeModifiedUtf7 } from "./imap/utf7";
import { headerValue } from "./mime/headers";
import { htmlToText } from "./mime/html";
import { decodeHeaderText, parseMessage, partText } from "./mime/parse";
import type { ContentDisposition, ContentType, MimePart } from "./mime/parse";
import type { StructurePart } from "./mime/structure";
import {
  MAX_FILENAME_CHARS, MAX_FOLDER_NAME_CHARS, MAX_HEADER_VALUE_CHARS, MAX_TEXT_CODE_POINTS, stripControls,
} from "./text";

export const IMAP_CONNECTOR_ID = "kizuki.imap" as const;
export {
  MAX_DISPLAY_NAME_CHARS, MAX_FILENAME_CHARS, MAX_FOLDER_NAME_CHARS,
  MAX_HEADER_VALUE_CHARS, MAX_SUBJECTS, MAX_TEXT_CODE_POINTS, stripControls,
} from "./text";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

export interface MessageEventInput {
  folderWire: string;
  folderDisplay: string;
  uidvalidity: number;
  uid: number;
  internaldate: string;
  size: number;
  raw: Uint8Array;
  section: "" | "HEADER";
  structure?: StructurePart[];
  observedAt: string;
}

interface AttachmentSource {
  path: string;
  contentType: ContentType;
  disposition: ContentDisposition | null;
}

export function folderLabel(wire: string): string {
  return stripControls(decodeModifiedUtf7(wire), MAX_FOLDER_NAME_CHARS);
}

/** Numeric prefix keeps parsing unambiguous even when a mailbox name contains colons. */
export function recordId(folderWire: string, uidvalidity: number, uid: number): string {
  return `${uidvalidity}:${uid}:${folderWire}`;
}

export function parseInternalDate(text: string): string | null {
  const match = /^\s*(\d{1,2})-([A-Za-z]{3})-(\d{4})\s+(\d{2}):(\d{2}):(\d{2})\s*([+-]\d{4})?\s*$/.exec(text);
  if (match === null) return null;
  const month = MONTHS.indexOf((match[2] ?? "").toLowerCase());
  if (month === -1) return null;
  const zone = match[7] ?? "+0000";
  const offset = (zone.startsWith("-") ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(3, 5)));
  const millis =
    Date.UTC(Number(match[3]), month, Number(match[1]), Number(match[4]), Number(match[5]), Number(match[6])) -
    offset * 60_000;
  return Number.isFinite(millis) ? new Date(millis).toISOString() : null;
}

function toRfc3339(value: string | number | null): string | null {
  if (value === null) return null;
  if (typeof value === "number") {
    if (Number.isNaN(value)) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : toRfc3339(date.toISOString());
  }
  return isRfc3339(value) ? value : null;
}

function capHeader(value: string | undefined): string | undefined {
  return value !== undefined && value.length > MAX_HEADER_VALUE_CHARS
    ? value.slice(0, MAX_HEADER_VALUE_CHARS)
    : value;
}

function walkParts(part: MimePart, into: MimePart[] = []): MimePart[] {
  into.push(part);
  for (const child of part.children) walkParts(child, into);
  return into;
}

function isAttachment(part: AttachmentSource): boolean {
  if (part.disposition?.type === "attachment") return true;
  if (part.contentType.type === "message" && part.contentType.subtype === "rfc822") return true;
  const named = part.disposition?.params["filename"] ?? part.contentType.params["name"];
  return named !== undefined && part.contentType.type !== "text";
}

function bodyText(leaves: MimePart[], fallbacks: string[]): { text: string; hasHtml: boolean } {
  const isText = (p: MimePart, sub: string): boolean => p.contentType.type === "text" && p.contentType.subtype === sub;
  const hasHtml = leaves.some((p) => isText(p, "html"));
  const readable = leaves.filter((p) => !isAttachment(p));
  const plain = readable.find((p) => isText(p, "plain"));
  if (plain !== undefined) {
    return { text: partText(plain, fallbacks).replace(/\r\n?/g, "\n").replace(/\s+$/, ""), hasHtml };
  }
  const html = readable.find((p) => isText(p, "html"));
  return html !== undefined ? { text: htmlToText(partText(html, fallbacks)), hasHtml } : { text: "", hasHtml };
}

export function messageEvent(input: MessageEventInput): CaptureEventInput {
  const fallbacks: string[] = [];
  const parsed = parseMessage(input.raw);
  const fields = parsed.headers;
  const allParts = walkParts(parsed.root);
  const leaves = allParts.filter((part) => part.children.length === 0);

  const subject = decodeHeaderText(headerValue(fields, "subject") ?? "", fallbacks);
  const headerOnly = input.section === "HEADER";
  const body = headerOnly ? { text: "", hasHtml: false } : bodyText(leaves, fallbacks);

  let text = [subject, body.text].filter(Boolean).join("\n\n");
  const codePoints = [...text];
  const truncated = codePoints.length > MAX_TEXT_CODE_POINTS;
  if (truncated) text = codePoints.slice(0, MAX_TEXT_CODE_POINTS).join("");

  const dateHeader = headerValue(fields, "date");
  const cleanedDate = (dateHeader ?? "").replace(/\s*\([^()]*\)\s*$/, "").trim();
  const parsedDate = cleanedDate.length > 0 ? Date.parse(cleanedDate) : Number.NaN;
  const occurredAt =
    toRfc3339(parsedDate) ?? toRfc3339(parseInternalDate(input.internaldate)) ?? input.observedAt;

  const structure = input.structure ?? [];
  const sources: { part: AttachmentSource; bytes: number | null }[] =
    headerOnly && structure.length > 0
      ? structure.map((part) => ({ part, bytes: null }))
      : leaves.map((part) => ({ part, bytes: headerOnly ? null : part.body.byteLength }));

  const attachments: AttachmentRef[] = [];
  for (const { part, bytes } of sources) {
    if (!isAttachment(part)) continue;
    const rawName = part.disposition?.params["filename"] ?? part.contentType.params["name"] ?? "";
    const filename = stripControls(decodeHeaderText(rawName, fallbacks).replace(/[/\\]/g, ""), MAX_FILENAME_CHARS);
    const { type, subtype } = part.contentType;
    attachments.push({
      attachment_id: part.path.length === 0 ? "1" : part.path,
      media_type: type && subtype ? `${type}/${subtype}` : "application/octet-stream",
      ...(filename.length > 0 ? { filename } : {}),
      ...(bytes === null ? {} : { byte_size: bytes }),
    });
  }

  const references = (headerValue(fields, "references") ?? "")
    .split(/\s+/)
    .filter((ref) => ref.startsWith("<") && ref.endsWith(">"));
  const listId = capHeader(headerValue(fields, "list-id"));

  // Collect subjects before metadata so display-name charset fallbacks are included.
  const subjects = collectSubjects(fields, fallbacks);
  const transferFallbacks = [
    ...new Set(allParts.map((p) => p.transferFallback).filter((v): v is string => v !== undefined)),
  ].sort();

  return {
    schema: "kizuki.event/v1",
    connector_id: IMAP_CONNECTOR_ID,
    source_record_id: recordId(input.folderWire, input.uidvalidity, input.uid),
    kind: "email",
    occurred_at: occurredAt,
    observed_at: input.observedAt,
    text,
    subjects,
    sensitivity_hint: "personal",
    deleted: false,
    attachments,
    metadata: {
      folder: input.folderDisplay,
      uid: input.uid,
      uidvalidity: input.uidvalidity,
      message_id: capHeader(headerValue(fields, "message-id")) ?? null,
      in_reply_to: capHeader(headerValue(fields, "in-reply-to")) ?? null,
      references,
      date_header: capHeader(dateHeader) ?? null,
      internaldate: input.internaldate,
      size: input.size,
      has_html: body.hasHtml,
      ...(listId !== undefined ? { list_id: listId } : {}),
      ...(headerOnly ? { body_omitted: "size" } : {}),
      ...(truncated ? { text_truncated: true } : {}),
      ...(fallbacks.length > 0 ? { charset_fallback: [...fallbacks].sort() } : {}),
      ...(transferFallbacks.length > 0 ? { transfer_fallback: transferFallbacks } : {}),
      ...(parsed.headersTruncated ? { header_truncated: true } : {}),
    },
  };
}

export function tombstoneEvent(input: {
  folderWire: string;
  folderDisplay: string;
  uidvalidity: number;
  uid: number;
  observedAt: string;
  uidvalidityReset?: boolean;
}): CaptureEventInput {
  return {
    schema: "kizuki.event/v1",
    connector_id: IMAP_CONNECTOR_ID,
    source_record_id: recordId(input.folderWire, input.uidvalidity, input.uid),
    kind: "email",
    occurred_at: input.observedAt,
    observed_at: input.observedAt,
    text: "",
    subjects: [],
    deleted: true,
    attachments: [],
    metadata: {
      folder: input.folderDisplay,
      uid: input.uid,
      uidvalidity: input.uidvalidity,
      ...(input.uidvalidityReset === true ? { uidvalidity_reset: true } : {}),
    },
  };
}
