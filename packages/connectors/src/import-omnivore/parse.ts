import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { EVENT_LIMITS, validateEventInput, type CaptureEventInput } from "@kizuki/core";
import { KizukiError } from "../errors";
import { folderSubdirectory, readExportEntries, readFolderFile, readFolderHead, statFolderFile } from "../folder";
import type { ExportFolder } from "../folder";
import { resolveSensitivity } from "../sensitivity";
import type { SensitivityPolicy } from "../sensitivity";
import {
  MAX_EXPORT_BYTES, MAX_RECORDS, MAX_RECORD_BYTES, compareStrings,
  errorMessage, misconfiguredError, numberRepeats, utf8Bytes,
} from "../util";
import { bounded, parseOmnivoreMetadata } from "./metadata";
import type { OmnivoreItem } from "./metadata";

export const OMNIVORE_IMPORT_CONNECTOR_ID = "kizuki.import-omnivore" as const;
export const OMNIVORE_SENSITIVITY: SensitivityPolicy = { default_sensitivity: "personal", sensitivity_floor: "public" };

export { parseOmnivoreMetadata } from "./metadata";
export type { OmnivoreItem } from "./metadata";

export interface OmnivoreFiles {
  metadata: { name: string; text: string }[];
  highlight(slug: string): Promise<string | null>;
  content(slug: string): Promise<{ byte_size: number } | null>;
}

export interface OmnivoreExport { folder: ExportFolder; names: string[]; }

const METADATA_FILE = /^metadata_\d+_to_\d+\.json$/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const OPENING_BYTES = 64;
const JSON_SPACE = new Set([0x20, 0x09, 0x0a, 0x0d]);

const bad = (detail: string) => misconfiguredError(OMNIVORE_IMPORT_CONNECTOR_ID, detail);

async function highlightsOf(files: OmnivoreFiles, slug: string, at: string): Promise<string> {
  try {
    return (await files.highlight(slug))?.trimEnd() ?? "";
  } catch (error) {
    if (!(error instanceof KizukiError)) throw error;
    throw new KizukiError(error.code, `${OMNIVORE_IMPORT_CONNECTOR_ID}: ${at}: ${error.message}`, { cause: error });
  }
}

export async function omnivoreEvents(
  files: OmnivoreFiles,
  observed_at: string,
  maxBytes = MAX_EXPORT_BYTES,
): Promise<CaptureEventInput[]> {
  const items: { item: OmnivoreItem; at: string }[] = [];
  for (const file of files.metadata) {
    let index = 0;
    for (const item of parseOmnivoreMetadata(file.text, file.name)) {
      index += 1;
      if (items.length >= MAX_RECORDS) throw new KizukiError("parse_error", `export holds more than ${MAX_RECORDS} items`);
      items.push({ item, at: `${file.name} item ${index}` });
    }
  }
  const ids = numberRepeats(items.map(({ item }) => item.id));
  const sensitivity_hint = resolveSensitivity(OMNIVORE_SENSITIVITY);
  const events: CaptureEventInput[] = [];
  let textLeft = maxBytes;
  for (const [index, { item, at }] of items.entries()) {
    const highlights = await highlightsOf(files, item.slug, at);
    const content = await files.content(item.slug);
    const text = bounded([item.title, item.url, item.description, highlights].filter((p) => p.length > 0).join("\n\n"), at);
    textLeft -= utf8Bytes(text);
    if (textLeft < 0) throw new KizukiError("parse_error", `export holds more than ${maxBytes} bytes of item text`);
    const event: CaptureEventInput = {
      schema: "kizuki.event/v1", connector_id: OMNIVORE_IMPORT_CONNECTOR_ID,
      source_record_id: ids[index] ?? item.id, kind: "bookmark",
      occurred_at: item.saved_at, observed_at, text,
      subjects: [{ subject_id: "omnivore:self", role: "from" }],
      sensitivity_hint, deleted: false,
      attachments: content === null ? [] : [{ attachment_id: "content", media_type: "text/html", filename: `content/${item.slug}.html`, byte_size: content.byte_size }],
      metadata: {
        title: metadataString(item.title), url: metadataString(item.url),
        author: metadataString(item.author), state: metadataString(item.state),
        labels: item.labels, published_at: item.published_at, has_highlights: highlights.length > 0,
      },
    };
    const validated = validateEventInput(event);
    if (!validated.ok) throw new KizukiError("parse_error", `${at}: ${validated.errors[0] ?? "event is not valid ingress"}`);
    events.push(event);
  }
  return events;
}

function metadataString(value: string): string {
  const max = EVENT_LIMITS.metadataStringBytes;
  if (utf8Bytes(value) <= max) return value;
  let bytes = 0, chars = 0;
  for (const ch of value) {
    bytes += utf8Bytes(ch);
    if (bytes > max) break;
    chars += ch.length;
  }
  return value.slice(0, chars);
}

export async function resolveOmnivoreExport(dir: string): Promise<OmnivoreExport> {
  if (dir.toLowerCase().endsWith(".zip")) throw bad(`unzip the export first: ${dir}`);
  let info;
  try {
    info = await lstat(dir);
  } catch (error) {
    throw bad(`cannot access ${dir}: ${errorMessage(error)}`);
  }
  if (!info.isDirectory()) throw bad(`not an export directory: ${dir}`);
  const folder: ExportFolder = { path: dir, dev: info.dev, ino: info.ino };
  const names = (await readExportEntries(folder, OMNIVORE_IMPORT_CONNECTOR_ID))
    .filter((entry) => entry.isFile() && METADATA_FILE.test(entry.name))
    .map((entry) => entry.name)
    .sort(compareStrings);
  if (names.length === 0) throw bad(`no metadata_*.json in ${dir}`);
  return { folder, names };
}

export async function probeOmnivoreExport(dir: string): Promise<void> {
  const { folder, names } = await resolveOmnivoreExport(dir);
  const first = names[0];
  if (first === undefined) return;
  const head = await readFolderHead(folder, first, OMNIVORE_IMPORT_CONNECTOR_ID, OPENING_BYTES, join(dir, first));
  let at = head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf ? 3 : 0;
  while (at < head.length && JSON_SPACE.has(head[at] ?? 0)) at += 1;
  if (head[at] !== 0x5b) throw bad(`${first} does not begin a JSON array`);
}

export async function fsOmnivoreFiles(dir: string, maxBytes = MAX_EXPORT_BYTES): Promise<OmnivoreFiles> {
  const { folder, names } = await resolveOmnivoreExport(dir);
  const highlightsDir = await folderSubdirectory(folder, "highlights");
  const contentDir = await folderSubdirectory(folder, "content");
  const metadata = [];
  let bytesLeft = maxBytes;
  for (const name of names) {
    const file = await readFolderFile(folder, name, OMNIVORE_IMPORT_CONNECTOR_ID, bytesLeft, join(dir, name));
    bytesLeft -= file.byte_size;
    metadata.push({ name, text: file.text });
  }
  const highlights = new Map<string, string | null>();
  const contents = new Map<string, { byte_size: number } | null>();
  return {
    metadata,
    highlight: async (slug) => {
      if (highlightsDir === null || !SLUG.test(slug)) return null;
      const cached = highlights.get(slug);
      if (cached !== undefined) return cached;
      const found = await statFolderFile(highlightsDir, `${slug}.md`);
      if (found === null) {
        highlights.set(slug, null);
        return null;
      }
      const limit = Math.min(MAX_RECORD_BYTES, bytesLeft);
      if (found.byte_size > limit) throw new KizukiError("misconfigured", `highlights file exceeds the ${limit} byte import limit`);
      let file;
      try {
        file = await readFolderFile(highlightsDir, `${slug}.md`, OMNIVORE_IMPORT_CONNECTOR_ID, limit, "highlights file");
      } catch (error) {
        const parse = error instanceof KizukiError && error.code === "parse_error";
        throw new KizukiError(parse ? "parse_error" : "misconfigured", parse ? "highlights file is not valid UTF-8" : "highlights file could not be read", { cause: error });
      }
      bytesLeft -= file.byte_size;
      highlights.set(slug, file.text);
      return file.text;
    },
    content: async (slug) => {
      if (contentDir === null || !SLUG.test(slug)) return null;
      const cached = contents.get(slug);
      if (cached !== undefined) return cached;
      const found = await statFolderFile(contentDir, `${slug}.html`);
      contents.set(slug, found);
      return found;
    },
  };
}

export function mapOmnivoreFiles(files: Readonly<Record<string, string>>): OmnivoreFiles {
  return {
    metadata: Object.keys(files).filter((n) => METADATA_FILE.test(n)).sort(compareStrings).map((name) => ({ name, text: files[name] ?? "" })),
    highlight: async (slug) => (SLUG.test(slug) ? (files[`highlights/${slug}.md`] ?? null) : null),
    content: async (slug) => {
      if (!SLUG.test(slug)) return null;
      const html = files[`content/${slug}.html`];
      return html === undefined ? null : { byte_size: utf8Bytes(html) };
    },
  };
}
