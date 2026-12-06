import { validateEventInput, type CaptureEventInput, type SubjectRef } from "@kizuki/core";
import { MAX_PAGE_POSTS, X_API_CONNECTOR_ID, cmpNumericId, digest, enumValue, failure, id, instant, object, postIdOf, token, unique, type XApiField, type XApiSelection } from "./state";

export const MEDIA_KINDS = ["photo", "video", "animated_gif"] as const;
export const REFERENCE_KINDS = ["retweeted", "quoted", "replied_to"] as const;
export const MAX_POST_TEXT_BYTES = 128 * 1024;
export const MAX_API_BATCH_BYTES = 3 * 1024 * 1024;

interface MediaRef { media_key: string; kind: typeof MEDIA_KINDS[number]; url: string | null; preview_url: string | null; }
export interface XApiPage { events: CaptureEventInput[]; next: string | null; newest: string | null; }

const optionalObject = (value: unknown): Record<string, unknown> | null => (value === undefined ? null : object(value));
const assertNoErrors = (value: Record<string, unknown>): void => {
  if (value.errors !== undefined && (!Array.isArray(value.errors) || value.errors.length !== 0)) throw failure("partial_response");
};
const text = (v: unknown): string => { if (typeof v !== "string" || Buffer.byteLength(v) > MAX_POST_TEXT_BYTES) throw failure(); return v; };
const array = (v: unknown, max: number): unknown[] => { if (!Array.isArray(v) || v.length > max) throw failure(); return v; };
const mediaKey = (v: unknown): string => { if (typeof v !== "string" || !/^[0-9]{1,4}_[0-9]{1,20}$/.test(v)) throw failure(); return v; };
const username = (v: unknown): string => { if (typeof v !== "string" || !/^[A-Za-z0-9_]{1,15}$/.test(v)) throw failure(); return v.toLowerCase(); };
function url(value: unknown): string {
  if (typeof value !== "string" || Buffer.byteLength(value) > 2048 || /[\x00-\x20\x7f]/.test(value)) throw failure();
  try {
    const parsed = new URL(value);
    if (!["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password) throw failure();
  } catch { throw failure(); }
  return value;
}
function aliased<T>(raw: Record<string, unknown>, modern: string, legacy: string, parse: (value: unknown) => T): T | null {
  const a = raw[modern], b = raw[legacy];
  if (a === undefined && b === undefined) return null;
  const parsed = parse(a !== undefined ? a : b);
  if (a !== undefined && b !== undefined && digest(parsed) !== digest(parse(b))) throw failure();
  return parsed;
}
function users(raw: Record<string, unknown>, selected: XApiSelection): Map<string, string> {
  const result = new Map<string, string>();
  if (!selected.fields.includes("relationships")) return result;
  const included = optionalObject(raw.includes), ids = new Set<string>();
  if (Array.isArray(included?.users) && included.users.length > MAX_PAGE_POSTS * 64) throw failure("response_limit");
  for (const item of included?.users === undefined ? [] : array(included.users, MAX_PAGE_POSTS * 64)) {
    const value = object(item), key = username(value.username), native = id(value.id);
    if (result.has(key) || ids.has(native) || value.withheld !== undefined) throw failure("partial_response");
    result.set(key, native); ids.add(native);
  }
  return result;
}
function mention(raw: unknown, userMap: Map<string, string>): string {
  const value = object(raw), native = value.id === undefined ? null : id(value.id);
  const expanded = value.username === undefined ? undefined : userMap.get(username(value.username));
  if (native !== null && expanded !== undefined && native !== expanded) throw failure("identity_mismatch");
  if (native === null && expanded === undefined) throw failure("partial_response");
  return native ?? expanded!;
}
function entities(raw: unknown, selected: XApiSelection, userMap: Map<string, string>): { mentions: string[]; urls: string[] } {
  const value = optionalObject(raw);
  const mentions = selected.fields.includes("relationships") && value?.mentions !== undefined ? array(value.mentions, 64).map((item) => mention(item, userMap)) : [];
  const urls = selected.fields.includes("links") && value?.urls !== undefined ? array(value.urls, 32).map((item) => url(object(item).expanded_url)) : [];
  return { mentions: [...new Set(mentions)], urls: [...new Set(urls)] };
}
function mediaRefs(raw: Record<string, unknown>, selected: XApiSelection): Map<string, MediaRef> {
  const result = new Map<string, MediaRef>();
  if (!selected.fields.includes("media")) return result;
  const included = optionalObject(raw.includes);
  for (const item of included?.media === undefined ? [] : array(included.media, MAX_PAGE_POSTS * 16)) {
    const value = object(item), key = mediaKey(value.media_key), kind = enumValue(value.type, MEDIA_KINDS);
    if (result.has(key)) throw failure();
    result.set(key, { media_key: key, kind, url: value.url === undefined ? null : url(value.url), preview_url: value.preview_image_url === undefined ? null : url(value.preview_image_url) });
  }
  return result;
}
function mapPost(raw: unknown, account: string, selected: XApiSelection, observed: string, media: Map<string, MediaRef>, userMap: Map<string, string>): CaptureEventInput {
  const has = (field: XApiField) => selected.fields.includes(field);
  const value = object(raw), postId = id(value.id);
  if (id(value.author_id) !== account) throw failure("identity_mismatch");
  if (value.withheld !== undefined) throw failure("partial_response");
  const baseText = text(value.text);
  const note = aliased(value, "note_post", "note_tweet", (n) => { const obj = object(n); return { text: text(obj.text), entities: entities(obj.entities ?? value.entities, selected, userMap) }; });
  const relation = has("relationships");
  const refs = relation ? aliased(value, "referenced_posts", "referenced_tweets", (r) =>
    array(r, 3).map((item) => { const ref = object(item); return { id: id(ref.id), type: enumValue(ref.type, REFERENCE_KINDS) }; })) ?? [] : [];
  const edits = aliased(value, "edit_history_post_ids", "edit_history_tweet_ids", (e) => array(e, 16).map(id)) ?? [postId];
  if (!edits.includes(postId) || edits.length === 0 || !unique(edits)) throw failure();
  const parsedEntities = note?.entities ?? entities(value.entities, selected, userMap);
  const reply = relation && value.in_reply_to_user_id !== undefined ? id(value.in_reply_to_user_id) : null;
  const subjects: SubjectRef[] = [
    { subject_id: `x:user:${account}`, role: "from" },
    ...(reply !== null && reply !== account ? [{ subject_id: `x:user:${reply}`, role: "to" as const }] : []),
    ...parsedEntities.mentions.filter((m) => m !== account).map((m) => ({ subject_id: `x:user:${m}`, role: "about" as const })),
  ];
  const attached = has("media") ? optionalObject(value.attachments) : null;
  const keys = attached?.media_keys === undefined ? [] : array(attached.media_keys, 16).map(mediaKey);
  if (!unique(keys) || keys.some((key) => !media.has(key))) throw failure("partial_response");
  const valid = validateEventInput({
    schema: "kizuki.event/v1", connector_id: X_API_CONNECTOR_ID, source_record_id: `post:${postId}`, kind: "post",
    occurred_at: instant(value.created_at), observed_at: instant(observed), text: note?.text ?? baseText,
    subjects, sensitivity_hint: "private", deleted: false,
    attachments: keys.map((key) => ({ attachment_id: key, media_type: "application/octet-stream" })),
    metadata: {
      source: "x_api", wire_profile: selected.wire_profile, account_id: account, post_id: postId, edit_history_ids: edits,
      ...(relation ? { references: refs, in_reply_to_user_id: reply } : {}),
      ...(has("links") ? { urls: parsedEntities.urls } : {}),
      ...(has("media") ? { media_refs: keys.map((key) => ({ ...media.get(key)! })) } : {}),
    },
  });
  if (!valid.ok) throw failure();
  return valid.value;
}
/** Project bounded API-shaped records; no provider error prose or expanded foreign post text escapes. */
export function parsePage(raw: unknown, account: string, selected: XApiSelection, observed: string, mode: "timeline" | "lookup" = "timeline"): XApiPage {
  const value = object(raw); id(account); instant(observed); assertNoErrors(value);
  const rows = value.data === undefined ? [] : array(value.data, MAX_PAGE_POSTS);
  const meta = value.meta === undefined && mode === "lookup" ? { result_count: rows.length } : object(value.meta);
  if (meta.result_count !== rows.length) throw failure("partial_response");
  const media = mediaRefs(value, selected), identities = users(value, selected);
  const events = rows.map((row) => mapPost(row, account, selected, observed, media, identities));
  const ids = events.map(postIdOf);
  if (!unique(ids)) throw failure();
  const sortedIds = [...ids].sort(cmpNumericId), newest = sortedIds.at(-1) ?? null;
  if ((meta.newest_id !== undefined && id(meta.newest_id) !== newest) || (meta.oldest_id !== undefined && id(meta.oldest_id) !== (sortedIds[0] ?? null))) throw failure();
  const next = meta.next_token === undefined ? null : token(meta.next_token);
  if (mode === "lookup" && next !== null) throw failure();
  events.sort((a, b) => cmpNumericId(postIdOf(a), postIdOf(b)));
  if (Buffer.byteLength(JSON.stringify(events)) > MAX_API_BATCH_BYTES) throw failure("batch_limit");
  return { events, next, newest };
}
export function parseAccount(raw: unknown): string { const value = object(raw); assertNoErrors(value); return id(object(value.data).id); }
