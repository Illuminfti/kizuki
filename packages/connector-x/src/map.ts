import { validateEventInput, isPlainObject } from "@kizuki/core";
import type { CaptureEventInput, SubjectRef } from "@kizuki/core";
import type { MediaEntry, XArchiveIdentity } from "./archive";
import { ARCHIVE_USERNAME, archiveError, nativeId, parseArchiveDate, postRecordId, requiredObject, userSubjectId } from "./ytd";

const MAX_TEXT_BYTES = 1024 * 1024, MAX_URLS = 128, MAX_URL_BYTES = 8 * 1024, MAX_MENTIONS = 128;
const CTRL = /[\u0000-\u001f\u007f-\u009f]/u;

const byteLength = (value: string): number => Buffer.byteLength(value, "utf8");
const optionalNativeId = (value: unknown, field: string): string | null => (value === undefined || value === null || value === "" ? null : nativeId(value, field));
const optionalIdField = (record: Record<string, unknown>, key: string, field: string): string | null => optionalNativeId(record[`${key}_str`] ?? record[key], field);
const optionalObject = (record: Record<string, unknown>, key: string, field: string): Record<string, unknown> | null =>
  record[key] === undefined || record[key] === null ? null : requiredObject(record[key], field);

function optionalString(value: unknown, field: string, maximum: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || byteLength(value) > maximum || CTRL.test(value)) throw archiveError("parse_error", `${field} is invalid`);
  return value;
}
function requiredText(value: unknown, field: string): string {
  if (typeof value !== "string" || byteLength(value) > MAX_TEXT_BYTES) throw archiveError("parse_error", `${field} is missing or exceeds ${MAX_TEXT_BYTES} bytes`);
  return value;
}
function entitiesOf(primary: Record<string, unknown>, fallback: Record<string, unknown>, where: string): Record<string, unknown> | null {
  const raw = primary["entities"] !== undefined ? primary["entities"] : fallback["entities"];
  if (raw === undefined) return null;
  if (!isPlainObject(raw)) throw archiveError("parse_error", `${where}.entities must be an object`);
  return raw;
}
function postBody(tweet: Record<string, unknown>, where: string): { text: string; entities: Record<string, unknown> | null } {
  const note = optionalObject(tweet, "note_tweet", `${where}.note_tweet`);
  if (note !== null) return { text: requiredText(note["text"], `${where}.note_tweet.text`), entities: entitiesOf(note, tweet, where) };
  const ext = optionalObject(tweet, "extended_tweet", `${where}.extended_tweet`);
  if (ext !== null) return { text: requiredText(ext["full_text"], `${where}.extended_tweet.full_text`), entities: entitiesOf(ext, tweet, where) };
  return { text: requiredText(tweet["full_text"] ?? tweet["text"], `${where} text`), entities: entitiesOf(tweet, tweet, where) };
}
function urlsFrom(entities: Record<string, unknown> | null, where: string): string[] {
  const raw = entities?.["urls"];
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_URLS) throw archiveError("parse_error", `${where}.entities.urls is invalid`);
  const result: string[] = [], seen = new Set<string>();
  raw.forEach((value, index) => {
    const field = `${where}.entities.urls[${index}].expanded_url`;
    const expanded = requiredObject(value, `${where}.entities.urls[${index}]`)["expanded_url"];
    if (typeof expanded !== "string" || expanded.length === 0 || byteLength(expanded) > MAX_URL_BYTES || CTRL.test(expanded)) throw archiveError("parse_error", `${field} is invalid`);
    let parsed: URL;
    try { parsed = new URL(expanded); } catch { throw archiveError("parse_error", `${field} is invalid`); }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw archiveError("parse_error", `${field} uses an unsupported scheme`);
    if (parsed.username !== "" || parsed.password !== "") throw archiveError("parse_error", `${field} contains credentials`);
    if (!seen.has(expanded)) { seen.add(expanded); result.push(expanded); }
  });
  return result;
}
function mentionsFrom(entities: Record<string, unknown> | null, where: string, selfId: string): SubjectRef[] {
  const field = entities?.["user_mentions"] !== undefined ? "user_mentions" : "mentions", raw = entities?.[field];
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_MENTIONS) throw archiveError("parse_error", `${where}.entities.${field} is invalid`);
  const result: SubjectRef[] = [], seen = new Set<string>([selfId]);
  raw.forEach((value, index) => {
    const prefix = `${where}.entities.${field}[${index}]`, item = requiredObject(value, prefix);
    const id = nativeId(item["id_str"] ?? item["id"], `${prefix}.id`);
    const username = optionalString(item["screen_name"] ?? item["username"], `${prefix}.screen_name`, 64);
    if (username !== null && !ARCHIVE_USERNAME.test(username)) throw archiveError("parse_error", `${prefix}.screen_name is invalid`);
    if (seen.has(id)) return;
    seen.add(id);
    result.push({ subject_id: userSubjectId(id), role: "about", ...(username === null ? {} : { display_name: `@${username}` }) });
  });
  return result;
}

export interface MappedPost { event: CaptureEventInput; media: readonly MediaEntry[]; }

export function mapPost(
  raw: unknown, part: number, index: number, self: XArchiveIdentity,
  mediaByPost: ReadonlyMap<string, readonly MediaEntry[]>, observedAt: string | null,
): MappedPost {
  const where = `tweets part ${part} record ${index}`;
  const tweet = requiredObject(requiredObject(raw, where)["tweet"], `${where}.tweet`);
  const id = nativeId(tweet["id_str"] ?? tweet["id"], `${where} post id`);
  const body = postBody(tweet, where), occurredAt = parseArchiveDate(tweet["created_at"]);
  const inReplyToPostId = optionalIdField(tweet, "in_reply_to_status_id", `${where}.in_reply_to_status_id_str`);
  const inReplyToUserId = optionalIdField(tweet, "in_reply_to_user_id", `${where}.in_reply_to_user_id_str`);
  const quotedDirect = optionalIdField(tweet, "quoted_status_id", `${where}.quoted_status_id_str`);
  const quotedNested = optionalObject(tweet, "quoted_status", `${where}.quoted_status`);
  const quotedNestedId = quotedNested === null ? null : optionalIdField(quotedNested, "id", `${where}.quoted_status id`);
  if (quotedDirect !== null && quotedNestedId !== null && quotedDirect !== quotedNestedId) {
    throw archiveError("parse_error", `${where}.quoted_status id conflicts with quoted_status_id_str`);
  }
  const quotedStatusId = quotedDirect ?? quotedNestedId, media = mediaByPost.get(id) ?? [];
  const subjects: SubjectRef[] = [
    { subject_id: userSubjectId(self.account_id), role: "from", ...(self.username === null ? {} : { display_name: `@${self.username}` }) },
    ...(inReplyToUserId === null || inReplyToUserId === self.account_id ? [] : [{ subject_id: userSubjectId(inReplyToUserId), role: "to" as const }]),
    ...mentionsFrom(body.entities, where, self.account_id),
  ];
  const valid = validateEventInput({
    schema: "kizuki.event/v1", connector_id: "kizuki.import-x-archive", source_record_id: postRecordId(id),
    kind: "post", occurred_at: occurredAt, observed_at: observedAt ?? occurredAt,
    text: body.text, subjects, sensitivity_hint: "personal", deleted: false,
    attachments: media.map((item) => ({ attachment_id: item.filename, media_type: item.media_type, filename: item.filename, byte_size: item.byte_size })),
    metadata: {
      source: "x_archive", dataset: "tweets", account_id: self.account_id, post_id: id,
      in_reply_to_post_id: inReplyToPostId, in_reply_to_user_id: inReplyToUserId,
      ...(quotedStatusId === null ? {} : { quoted_status_id: quotedStatusId }),
      lang: optionalString(tweet["lang"], `${where}.lang`, 32), urls: urlsFrom(body.entities, where),
    },
  });
  if (!valid.ok) throw archiveError("parse_error", `${where} cannot be represented by kizuki.event/v1`);
  return { event: valid.value, media };
}
