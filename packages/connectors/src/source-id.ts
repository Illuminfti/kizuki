export const SOURCE_RECORD_ID_VERSION = "v1" as const;

export function encodeSourceRecordId(parts: readonly string[]): string {
  if (parts.length === 0) throw new TypeError("encodeSourceRecordId: at least one part is required");
  return `${SOURCE_RECORD_ID_VERSION}:${parts.length}:${parts.map((part) => `${part.length}:${part}`).join(":")}`;
}

export function sha256Hex(value: string | Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

export function fallbackSourcePart(kind: string, material: readonly string[]): string {
  return `missing:${kind}:${sha256Hex(material.join("\n")).slice(0, 16)}`;
}

export function recordContentHash(material: {
  text: string;
  occurred_at: string;
  deleted: boolean;
  attachments: readonly { attachment_id: string; media_type: string }[];
}): string {
  return sha256Hex(JSON.stringify({
    attachments: material.attachments.map((a) => [a.attachment_id, a.media_type]),
    deleted: material.deleted,
    occurred_at: material.occurred_at,
    text: material.text,
  }));
}
