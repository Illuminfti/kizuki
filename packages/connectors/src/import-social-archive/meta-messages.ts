import { basename } from "node:path";
import { compareRfc3339, isPlainObject, validateEventInput } from "@kizuki/core";
import type { AttachmentRef, CaptureEventInput, SubjectRef } from "@kizuki/core";
import type { ImportRecordError } from "../import-report";
import { encodeSourceRecordId, sha256Hex } from "../source-id";
import { compareStrings, mediaTypeFor, safeFilename, subjectName, subjectSlug, utf8Bytes } from "../util";
import {
  SOCIAL_ARCHIVE_CONNECTOR_ID,
  boundedText,
  finishSocialArchive,
  prepareSocialJson,
  readConsentedArchiveFile,
  refuseSocialArchive,
  safeHttpUrl,
  truncateUtf8,
} from "./guard";
import type { SocialArchiveParseOptions, SocialArchiveParseResult } from "./guard";

const META_DATASET = "meta_messages" as const;
const META_METADATA_SCHEMA = "kizuki.social-archive-meta-messages/v1" as const;
const MAX_MESSAGE_BYTES = 256 * 1024;
const MAX_PARTICIPANTS = 256;
const MAX_REACTIONS = 128;
const MAX_ATTACHMENTS_PER_MESSAGE = 64;
const MIN_EPOCH_MS = Date.UTC(1970, 0, 1);
const MAX_EPOCH_MS = Date.UTC(2200, 0, 1);
const URI_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MEDIA_ARRAY_FIELDS = ["photos", "videos", "audio_files", "files", "gifs"] as const;

const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });

/**
 * Repairs Meta (Facebook/Instagram) JSON export Latin-1 mojibake where UTF-8
 * bytes were emitted as individual `\u00XX` code units. Leaves pure ASCII,
 * already-decoded Unicode (`> 0xFF`), and genuine non-UTF-8 Latin-1 untouched.
 */
export function decodeMetaMojibake(text: string): string {
  let hasHighLatin1 = false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code > 0xff) return text;
    if (code >= 0x80) hasHighLatin1 = true;
  }
  if (!hasHighLatin1) return text;
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    bytes[i] = text.charCodeAt(i);
  }
  try {
    return UTF8_FATAL_DECODER.decode(bytes);
  } catch {
    return text;
  }
}

function decodeField(value: string): { decoded: string; repaired: boolean } {
  const decoded = decodeMetaMojibake(value);
  return { decoded, repaired: decoded !== value };
}

function sanitizeRelativeUri(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length === 0 || utf8Bytes(raw) > 1024) return undefined;
  if (URI_CONTROL_CHARS.test(raw) || raw.startsWith("/") || raw.startsWith("\\") || /^[a-zA-Z]:/.test(raw)) {
    return undefined;
  }
  const normalized = raw.replaceAll("\\", "/");
  const segments = normalized.split("/");
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) return undefined;
  return normalized;
}

function extractAttachments(message: Record<string, unknown>): AttachmentRef[] | "invalid" {
  const attachments: AttachmentRef[] = [];
  const seenIds = new Set<string>();

  const pushUri = (rawUri: unknown): boolean => {
    const uri = sanitizeRelativeUri(rawUri);
    if (uri === undefined) return false;
    if (seenIds.has(uri)) return true;
    if (attachments.length >= MAX_ATTACHMENTS_PER_MESSAGE) return false;
    seenIds.add(uri);
    const leaf = basename(uri);
    const filename = safeFilename(leaf);
    attachments.push({
      attachment_id: uri,
      media_type: mediaTypeFor(leaf),
      ...(filename !== null ? { filename } : {}),
    });
    return true;
  };

  for (const field of MEDIA_ARRAY_FIELDS) {
    const rawList = message[field];
    if (rawList === undefined) continue;
    if (!Array.isArray(rawList) || rawList.length > MAX_ATTACHMENTS_PER_MESSAGE) return "invalid";
    for (const item of rawList) {
      if (!isPlainObject(item) || !pushUri(item["uri"])) return "invalid";
    }
  }

  const sticker = message["sticker"];
  if (sticker !== undefined) {
    if (!isPlainObject(sticker) || !pushUri(sticker["uri"])) return "invalid";
  }

  return attachments;
}

function extractReactions(
  rawReactions: unknown,
): { reactions: Array<{ reaction: string; actor: string }>; repaired: boolean } | "invalid" {
  if (rawReactions === undefined) return { reactions: [], repaired: false };
  if (!Array.isArray(rawReactions) || rawReactions.length > MAX_REACTIONS) return "invalid";
  const reactions: Array<{ reaction: string; actor: string }> = [];
  let repaired = false;
  for (const entry of rawReactions) {
    if (!isPlainObject(entry)) return "invalid";
    if (typeof entry["reaction"] !== "string" || typeof entry["actor"] !== "string") return "invalid";
    const r = decodeField(entry["reaction"]);
    const a = decodeField(entry["actor"]);
    const reaction = boundedText(r.decoded, 128);
    const actor = boundedText(a.decoded, 256);
    if (reaction === undefined || actor === undefined) return "invalid";
    if (r.repaired || a.repaired) repaired = true;
    reactions.push({ reaction, actor });
  }
  return { reactions, repaired };
}

function extractShare(
  rawShare: unknown,
): { share: { link?: string; share_text?: string } | undefined; repaired: boolean } | "invalid" {
  if (rawShare === undefined) return { share: undefined, repaired: false };
  if (!isPlainObject(rawShare)) return "invalid";
  let link: string | undefined;
  if (rawShare["link"] !== undefined && rawShare["link"] !== "") {
    const valid = safeHttpUrl(rawShare["link"]);
    if (valid === undefined) return "invalid";
    link = valid;
  }
  let shareText: string | undefined;
  let repaired = false;
  if (rawShare["share_text"] !== undefined && rawShare["share_text"] !== "") {
    if (typeof rawShare["share_text"] !== "string") return "invalid";
    const decoded = decodeField(rawShare["share_text"]);
    repaired = decoded.repaired;
    const bounded = boundedText(decoded.decoded, 16_384);
    if (bounded === undefined) return "invalid";
    shareText = bounded;
  }
  if (link === undefined && shareText === undefined) return { share: undefined, repaired };
  return {
    share: {
      ...(link !== undefined ? { link } : {}),
      ...(shareText !== undefined ? { share_text: shareText } : {}),
    },
    repaired,
  };
}

function compareMetaEvents(left: CaptureEventInput, right: CaptureEventInput): number {
  const byTime = compareRfc3339(left.occurred_at, "occurred_at", right.occurred_at, "occurred_at");
  return byTime !== 0 ? byTime : compareStrings(left.source_record_id, right.source_record_id);
}

export function parseMetaExportMessages(
  jsonText: string,
  options: SocialArchiveParseOptions,
): SocialArchiveParseResult {
  const prepared = prepareSocialJson(jsonText, options, META_DATASET);
  if (!prepared.ok) return prepared.result;
  const { parsed, observedAt, platform, maxRecords, inputSha256, inputBytes } = prepared.value;

  if (!isPlainObject(parsed) || !Array.isArray(parsed["messages"])) {
    return refuseSocialArchive(
      META_DATASET,
      "invalid_root",
      "Meta message export must be a JSON object with a messages array",
      { inputSha256, inputBytes },
    );
  }
  const rawMessages = parsed["messages"];
  if (rawMessages.length > maxRecords) {
    return refuseSocialArchive(
      META_DATASET,
      "record_limit",
      `Meta message export exceeds ${maxRecords} record bound`,
      { inputSha256, inputBytes, recordsSeen: rawMessages.length },
    );
  }

  let threadRepaired = false;
  const participants: string[] = [];
  if (parsed["participants"] !== undefined) {
    if (!Array.isArray(parsed["participants"]) || parsed["participants"].length > MAX_PARTICIPANTS) {
      return refuseSocialArchive(META_DATASET, "invalid_root", "Meta export participants field is malformed", {
        inputSha256,
        inputBytes,
      });
    }
    for (const item of parsed["participants"]) {
      if (!isPlainObject(item) || typeof item["name"] !== "string") continue;
      const decoded = decodeField(item["name"]);
      if (decoded.repaired) threadRepaired = true;
      const cleanName = boundedText(decoded.decoded, 256);
      if (cleanName !== undefined && !participants.includes(cleanName)) {
        participants.push(cleanName);
      }
    }
  }

  let threadTitle: string | undefined;
  if (typeof parsed["title"] === "string") {
    const decoded = decodeField(parsed["title"]);
    if (decoded.repaired) threadRepaired = true;
    threadTitle = boundedText(decoded.decoded, 512);
  }

  const rawThreadPath = sanitizeRelativeUri(parsed["thread_path"]);
  const threadId =
    rawThreadPath ??
    `thread:${sha256Hex(JSON.stringify([threadTitle ?? "", [...participants].sort(compareStrings)])).slice(0, 16)}`;
  const isStillParticipant =
    typeof parsed["is_still_participant"] === "boolean" ? parsed["is_still_participant"] : undefined;

  const events: CaptureEventInput[] = [];
  const errors: ImportRecordError[] = [];
  const seen = new Map<string, string>();

  rawMessages.forEach((rawMessage, index) => {
    const location = `messages[${index}]`;
    if (!isPlainObject(rawMessage)) {
      errors.push({ location, code: "not_object", reason: "message entry must be an object" });
      return;
    }

    const timestampMs = rawMessage["timestamp_ms"];
    if (
      typeof timestampMs !== "number" ||
      !Number.isSafeInteger(timestampMs) ||
      timestampMs < MIN_EPOCH_MS ||
      timestampMs >= MAX_EPOCH_MS
    ) {
      errors.push({ location, code: "invalid_timestamp", reason: "message timestamp_ms must be a valid epoch ms integer" });
      return;
    }
    const occurredAt = new Date(timestampMs).toISOString();

    if (typeof rawMessage["sender_name"] !== "string") {
      errors.push({ location, code: "invalid_sender", reason: "message sender_name is missing or invalid" });
      return;
    }
    const decodedSenderField = decodeField(rawMessage["sender_name"]);
    const senderName = boundedText(decodedSenderField.decoded, 256);
    if (senderName === undefined) {
      errors.push({ location, code: "invalid_sender", reason: "message sender_name is empty or exceeds bounds" });
      return;
    }
    let messageRepaired = threadRepaired || decodedSenderField.repaired;

    let content = "";
    if (rawMessage["content"] !== undefined) {
      if (typeof rawMessage["content"] !== "string") {
        errors.push({ location, code: "invalid_content", reason: "message content must be a string when present" });
        return;
      }
      const decodedContent = decodeField(rawMessage["content"]);
      if (decodedContent.repaired) messageRepaired = true;
      if (utf8Bytes(decodedContent.decoded) > MAX_MESSAGE_BYTES) {
        errors.push({ location, code: "invalid_content", reason: "message content exceeds text bound" });
        return;
      }
      content = decodedContent.decoded;
    }

    const attachments = extractAttachments(rawMessage);
    if (attachments === "invalid") {
      errors.push({ location, code: "invalid_attachment", reason: "message contains malformed or unsafe media URI" });
      return;
    }

    const extractedReactions = extractReactions(rawMessage["reactions"]);
    if (extractedReactions === "invalid") {
      errors.push({ location, code: "invalid_reactions", reason: "message reactions array is malformed" });
      return;
    }
    if (extractedReactions.repaired) messageRepaired = true;

    const extractedShare = extractShare(rawMessage["share"]);
    if (extractedShare === "invalid") {
      errors.push({ location, code: "invalid_share", reason: "message share payload is malformed" });
      return;
    }
    if (extractedShare.repaired) messageRepaired = true;

    const rawCallDuration = rawMessage["call_duration"];
    let callDuration: number | undefined;
    if (rawCallDuration !== undefined) {
      if (typeof rawCallDuration !== "number" || !Number.isFinite(rawCallDuration) || rawCallDuration < 0) {
        errors.push({ location, code: "invalid_record", reason: "call_duration must be a non-negative finite number" });
        return;
      }
      callDuration = Math.round(rawCallDuration);
    }

    const deleted = rawMessage["is_unsent"] === true || rawMessage["unsent"] === true;
    const messageType = boundedText(rawMessage["type"], 64) ?? "Generic";

    const textParts: string[] = [];
    if (content.trim().length > 0) textParts.push(content);
    if (extractedShare.share?.share_text !== undefined) textParts.push(extractedShare.share.share_text);
    if (extractedShare.share?.link !== undefined) textParts.push(extractedShare.share.link);
    if (callDuration !== undefined && textParts.length === 0) {
      textParts.push(`Call (${callDuration}s)`);
    }
    if (textParts.length === 0 && attachments.length > 0) {
      textParts.push(`[${attachments.length} attachment${attachments.length === 1 ? "" : "s"}]`);
    }
    if (textParts.length === 0 && deleted) {
      textParts.push("[unsent message]");
    }
    if (textParts.length === 0) {
      errors.push({ location, code: "empty_content", reason: "message has no text, share, call, or attachments" });
      return;
    }
    const text = textParts.join("\n");

    const senderSubjectId = `${platform}:user:${subjectSlug(senderName)}`;
    const senderDisplay = truncateUtf8(subjectName(senderName), 256);
    const subjects: SubjectRef[] = [
      {
        subject_id: senderSubjectId,
        role: "from",
        ...(senderDisplay.length > 0 ? { display_name: senderDisplay } : {}),
      },
    ];
    const seenRecipients = new Set<string>([senderSubjectId]);
    for (const participant of participants) {
      const recipientId = `${platform}:user:${subjectSlug(participant)}`;
      if (seenRecipients.has(recipientId)) continue;
      seenRecipients.add(recipientId);
      const display = truncateUtf8(subjectName(participant), 256);
      subjects.push({
        subject_id: recipientId,
        role: "to",
        ...(display.length > 0 ? { display_name: display } : {}),
      });
    }

    const bodyDigest = sha256Hex(
      `${senderName}\n${text}\n${String(deleted)}\n${attachments.map((a) => a.attachment_id).join(",")}`,
    ).slice(0, 16);
    const sourceRecordId = encodeSourceRecordId([
      "social-archive",
      platform,
      "message",
      threadId,
      String(timestampMs),
      bodyDigest,
    ]);

    const metadataRecord: Record<string, unknown> = {
      schema: META_METADATA_SCHEMA,
      platform,
      dataset: "messages",
      thread_path: threadId,
      ...(threadTitle !== undefined ? { thread_title: threadTitle } : {}),
      participants,
      sender_name: senderName,
      timestamp_ms: timestampMs,
      message_type: messageType,
      mojibake_repaired: messageRepaired,
      ...(extractedReactions.reactions.length > 0 ? { reactions: extractedReactions.reactions } : {}),
      ...(extractedShare.share !== undefined ? { share: extractedShare.share } : {}),
      ...(callDuration !== undefined ? { call_duration_seconds: callDuration } : {}),
      ...(isStillParticipant !== undefined ? { is_still_participant: isStillParticipant } : {}),
    };

    const checked = validateEventInput({
      schema: "kizuki.event/v1",
      connector_id: SOCIAL_ARCHIVE_CONNECTOR_ID,
      source_record_id: sourceRecordId,
      kind: "message",
      occurred_at: occurredAt,
      observed_at: observedAt,
      text,
      subjects,
      sensitivity_hint: "private",
      deleted,
      attachments,
      metadata: { social_archive: metadataRecord },
    });

    if (!checked.ok) {
      errors.push({ location, code: "invalid_record", reason: checked.errors[0] ?? "message failed event validation" });
      return;
    }

    const fingerprint = `${occurredAt}\n${text}\n${JSON.stringify(metadataRecord)}`;
    const prior = seen.get(sourceRecordId);
    if (prior !== undefined) {
      errors.push({
        location,
        code: prior === fingerprint ? "duplicate_id" : "conflicting_id",
        reason:
          prior === fingerprint
            ? "export repeats an identical message record"
            : "export reuses a message identity for conflicting content",
      });
      return;
    }
    seen.set(sourceRecordId, fingerprint);
    events.push(checked.value);
  });

  events.sort(compareMetaEvents);
  return finishSocialArchive(META_DATASET, events, errors, {
    inputSha256,
    inputBytes,
    recordsSeen: rawMessages.length,
  });
}

export async function importMetaExportMessagesFile(
  filePath: string,
  options: SocialArchiveParseOptions,
): Promise<SocialArchiveParseResult> {
  const file = await readConsentedArchiveFile(filePath, options, META_DATASET);
  if (!file.ok) return file.result;
  return parseMetaExportMessages(file.text, { ...options, sourcePath: filePath });
}
