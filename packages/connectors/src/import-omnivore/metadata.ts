import { EVENT_LIMITS, isPlainObject, isRfc3339 } from "@kizuki/core";
import { KizukiError } from "../errors";
import { MAX_RECORDS, MAX_RECORD_BYTES, parseJsonArray, utf8Bytes } from "../util";

export interface OmnivoreItem {
  id: string;
  slug: string;
  title: string;
  description: string;
  author: string;
  url: string;
  state: string;
  labels: string[];
  saved_at: string;
  published_at: string | null;
}

export function bounded(text: string, where: string): string {
  if (utf8Bytes(text) > MAX_RECORD_BYTES) throw new KizukiError("parse_error", `${where}: exceeds ${MAX_RECORD_BYTES} bytes`);
  return text;
}

const stringOr = (value: unknown, fallback: string, where: string): string => bounded(typeof value === "string" ? value : fallback, where);

function labelsOf(value: unknown, where: string): string[] {
  if (!Array.isArray(value)) return [];
  const labels: string[] = [];
  let bytes = 0;
  for (const label of value) {
    const name = typeof label === "string" ? label : isPlainObject(label) && typeof label["name"] === "string" ? label["name"] : "";
    if (name.length === 0) continue;
    const size = utf8Bytes(name);
    if (size > EVENT_LIMITS.metadataStringBytes) throw new KizukiError("parse_error", `${where}: exceeds ${EVENT_LIMITS.metadataStringBytes} bytes`);
    if (labels.length >= EVENT_LIMITS.metadataArrayLength) throw new KizukiError("parse_error", `${where}: more than ${EVENT_LIMITS.metadataArrayLength} labels`);
    if ((bytes += size) > MAX_RECORD_BYTES) throw new KizukiError("parse_error", `${where}: exceeds ${MAX_RECORD_BYTES} bytes`);
    labels.push(name);
  }
  return labels;
}

function requiredTimestamp(value: unknown, where: string): string {
  if (typeof value === "string" && isRfc3339(value)) {
    const normalized = new Date(value).toISOString();
    if (isRfc3339(normalized)) return normalized;
  }
  throw new KizukiError("parse_error", `${where}: invalid timestamp`);
}

function optionalTimestamp(value: unknown, where: string): string | null {
  if (value === undefined || value === null) return null;
  try { return requiredTimestamp(value, where); } catch { return null; }
}

export function parseOmnivoreMetadata(text: string, where: string): OmnivoreItem[] {
  const raw = parseJsonArray(text, where);
  if (raw.length > MAX_RECORDS) throw new KizukiError("parse_error", `${where}: more than ${MAX_RECORDS} items`);
  const items: OmnivoreItem[] = [];
  raw.forEach((element, index) => {
    if (!isPlainObject(element)) return;
    const at = `${where}[${index}]`;
    const id = element["id"], slug = element["slug"];
    if (typeof id !== "string" || id.length === 0 || typeof slug !== "string" || slug.length === 0) {
      throw new KizukiError("parse_error", `${at}: id and slug are required`);
    }
    items.push({
      id: bounded(id, `${at}.id`),
      slug: bounded(slug, `${at}.slug`),
      title: stringOr(element["title"], "", `${at}.title`),
      description: stringOr(element["description"], "", `${at}.description`),
      author: stringOr(element["author"], "", `${at}.author`),
      url: stringOr(element["url"], "", `${at}.url`),
      state: stringOr(element["state"], "", `${at}.state`),
      labels: labelsOf(element["labels"], `${at}.labels`),
      saved_at: requiredTimestamp(element["savedAt"], `${at}.savedAt`),
      published_at: optionalTimestamp(element["publishedAt"], `${at}.publishedAt`),
    });
  });
  return items;
}
