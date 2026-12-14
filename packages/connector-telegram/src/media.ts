import type { TelegramAttachment } from "./api";

/** Extracts an attachment reference without downloading media bytes. */
export function describeMedia(media: unknown): {
  attachment: TelegramAttachment | null;
  kind: string | null;
} {
  if (typeof media !== "object" || media === null) return { attachment: null, kind: null };
  const record = media as { className?: unknown; photo?: unknown; document?: unknown };
  const photoId = numericId(record.photo);
  if (photoId !== null) {
    return { attachment: { attachment_id: photoId, media_type: "image/jpeg" }, kind: null };
  }
  const docId = numericId(record.document);
  if (docId !== null) {
    const file = record.document as { mimeType?: unknown; size?: unknown; attributes?: unknown };
    const size = Number(file.size);
    const filename = findFileName(file.attributes);
    return {
      attachment: {
        attachment_id: docId,
        media_type:
          typeof file.mimeType === "string" && file.mimeType.length > 0
            ? file.mimeType
            : "application/octet-stream",
        ...(filename === null ? {} : { filename }),
        ...(Number.isSafeInteger(size) && size >= 0 ? { byte_size: size } : {}),
      },
      kind: null,
    };
  }
  return {
    attachment: null,
    kind: typeof record.className === "string" ? record.className : null,
  };
}

function numericId(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const id = (value as { id?: unknown }).id;
  if (id === undefined || id === null) return null;
  const text = String(id);
  return /^-?[0-9]+$/.test(text) ? text : null;
}

function findFileName(attributes: unknown): string | null {
  if (!Array.isArray(attributes)) return null;
  for (const attr of attributes) {
    if (typeof attr === "object" && attr !== null) {
      const name = (attr as { fileName?: unknown }).fileName;
      if (typeof name === "string" && name.length > 0) return name;
    }
  }
  return null;
}
