import { isRfc3339 } from "@kizuki/core";
import type { AttachmentRef, CaptureEventInput, SensitivityHint, SubjectRef } from "@kizuki/core";
import type { TelegramDialog, TelegramMessage, TelegramUser } from "./api";

export const TELEGRAM_CONNECTOR_ID = "kizuki.telegram" as const;
export const TELEGRAM_CONNECTOR_VERSION = "0.1.0" as const;

// RFC 0002 §8.2: chat sources default to `private` (including channels the owner reads).
const CHAT_HINT: SensitivityHint = "private";

/** Terminal label for an account: handle first, then name, then bare id. */
export function userDisplay(user: TelegramUser): string {
  if (user.username !== undefined && user.username.length > 0) return `@${user.username}`;
  const name = [user.first_name, user.last_name]
    .filter((part): part is string => part !== undefined && part.length > 0)
    .join(" ")
    .trim();
  return name.length > 0 ? name : `user ${user.id}`;
}

function subjectsFor(
  message: TelegramMessage,
  dialog: TelegramDialog,
  self: TelegramUser,
): SubjectRef[] {
  if (dialog.peer_type === "user") {
    const selfRef = (role: "from" | "to"): SubjectRef => ({
      subject_id: `telegram:user:${self.id}`,
      role,
      display_name: userDisplay(self),
    });
    const peerRef = (role: "from" | "to"): SubjectRef => ({
      subject_id: `telegram:user:${dialog.peer_id}`,
      role,
      display_name: dialog.title,
    });
    return message.out ? [selfRef("from"), peerRef("to")] : [peerRef("from"), selfRef("to")];
  }

  const chatId = `telegram:chat:${dialog.peer_id}`;
  const about: SubjectRef = { subject_id: chatId, role: "about", display_name: dialog.title };
  if (message.from !== undefined) {
    const { id, display, kind } = message.from;
    return [
      {
        subject_id: kind === "user" ? `telegram:user:${id}` : `telegram:chat:${id}`,
        role: "from",
        display_name: display,
      },
      about,
    ];
  }
  const author =
    dialog.peer_type === "channel" && message.post_author !== undefined
      ? message.post_author
      : dialog.title;
  return [{ subject_id: chatId, role: "from", display_name: author }, about];
}

function occurredAt(date: number): string | null {
  if (!Number.isInteger(date)) return null;
  const instant = new Date(date * 1000);
  if (Number.isNaN(instant.getTime())) return null;
  const text = instant.toISOString();
  return isRfc3339(text) ? text : null;
}

/** Returns `null` for service messages or unrepresentable timestamps so one bad record never stalls a batch. */
export function mapMessage(
  message: TelegramMessage,
  dialog: TelegramDialog,
  self: TelegramUser,
  observed_at: string,
): CaptureEventInput | null {
  if (message.service) return null;
  const occurred_at = occurredAt(message.date);
  if (occurred_at === null) return null;

  const attachments: AttachmentRef[] = [];
  if (message.attachment !== undefined) {
    const { attachment_id, media_type, filename, byte_size } = message.attachment;
    attachments.push({
      attachment_id,
      media_type,
      ...(filename === undefined ? {} : { filename }),
      ...(byte_size === undefined ? {} : { byte_size }),
    });
  }

  const forward = message.forward_from;
  return {
    schema: "kizuki.event/v1",
    connector_id: TELEGRAM_CONNECTOR_ID,
    source_record_id: `${message.peer_id}:${message.id}`,
    kind: "message",
    occurred_at,
    observed_at,
    text: message.text,
    subjects: subjectsFor(message, dialog, self),
    sensitivity_hint: CHAT_HINT,
    deleted: false,
    attachments,
    // Omit volatile counters (views/forwards) because metadata is hashed.
    metadata: {
      peer_id: message.peer_id,
      peer_type: dialog.peer_type,
      message_id: message.id,
      out: message.out,
      reply_to: message.reply_to ?? null,
      forward_from:
        forward === undefined
          ? null
          : {
              id: forward.id ?? null,
              name: forward.name ?? null,
              date: forward.date ?? null,
            },
      edit_date: message.edit_date ?? null,
      grouped_id: message.grouped_id ?? null,
      media_kind: message.media_kind ?? null,
      post_author: message.post_author ?? null,
    },
  };
}
