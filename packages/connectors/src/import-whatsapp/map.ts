import type { AttachmentRef, CaptureEventInput } from "@kizuki/core";
import { resolveSensitivity } from "../sensitivity";
import type { SensitivityPolicy } from "../sensitivity";
import { sha256Hex } from "../source-id";
import { mediaTypeFor, subjectName, subjectSlug } from "../util";
import { localToUtc } from "./dates";
import type { DateOrder } from "./dates";
import { splitWhatsAppMessages } from "./grammar";
import { detectMedia } from "./media";
import type { MediaLookup } from "./media";

export const WHATSAPP_IMPORT_CONNECTOR_ID = "kizuki.import-whatsapp" as const;
export const WHATSAPP_SENSITIVITY: SensitivityPolicy = { default_sensitivity: "private", sensitivity_floor: "personal" };

export interface WhatsAppParseOptions {
  date_order?: DateOrder;
  timezone: string;
  self?: string;
  chat: string;
  observed_at: string;
  media: MediaLookup;
}

const subjectIdFor = (namespace: string, name: string): string => `${namespace}:${subjectSlug(name)}`;

function senderSubjectId(sender: string, self: string | undefined): string {
  if (self !== undefined && sender === self) return "whatsapp:self";
  if (subjectSlug(sender) !== "self") return subjectIdFor("whatsapp", sender);
  return `whatsapp:participant:${sha256Hex(subjectName(sender)).slice(0, 16)}`;
}

async function attachmentFor(filename: string, media: MediaLookup): Promise<AttachmentRef[]> {
  const found = await media(filename);
  return found === null ? [] : [{ attachment_id: filename, media_type: mediaTypeFor(filename), filename, byte_size: found.byte_size }];
}

export async function parseWhatsAppExport(text: string, opts: WhatsAppParseOptions): Promise<CaptureEventInput[]> {
  const { messages } = splitWhatsAppMessages(text, opts.date_order);
  const chat = subjectName(opts.chat);
  const selfName = opts.self === undefined ? "" : subjectName(opts.self);
  const self = selfName.length > 0 ? selfName : undefined;
  const seen = new Map<string, number>();
  const sensitivity_hint = resolveSensitivity(WHATSAPP_SENSITIVITY);
  const events: CaptureEventInput[] = [];

  for (const message of messages) {
    const key = `${message.local_timestamp}\n${message.sender}\n${message.text}`;
    const occurrence = (seen.get(key) ?? 0) + 1;
    seen.set(key, occurrence);

    const media = detectMedia(message.text);
    const filename = media?.filename ?? null;
    const attachments = media?.kind === "file" && filename !== null ? await attachmentFor(filename, opts.media) : [];

    events.push({
      schema: "kizuki.event/v1",
      connector_id: WHATSAPP_IMPORT_CONNECTOR_ID,
      source_record_id: `${message.local_timestamp}/${sha256Hex(`${message.sender}\n${message.text}`).slice(0, 16)}/${occurrence}`,
      kind: "message",
      occurred_at: localToUtc(message.local_timestamp, opts.timezone),
      observed_at: opts.observed_at,
      text: message.text,
      subjects: [
        { subject_id: senderSubjectId(message.sender, self), role: "from", display_name: message.sender },
        { subject_id: subjectIdFor("whatsapp:chat", chat), role: "about", display_name: chat },
      ],
      sensitivity_hint,
      deleted: false,
      attachments,
      metadata: {
        chat, sender: message.sender, local_timestamp: message.local_timestamp,
        timezone: opts.timezone, media: media?.kind ?? null, filename,
      },
    });
  }
  return events;
}
