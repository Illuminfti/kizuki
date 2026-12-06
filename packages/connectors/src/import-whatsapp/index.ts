import { lstat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { freezeManifest } from "@kizuki/core";
import type { CaptureEventInput, Connector, Cursor, HealthReport, Manifest, PurgePlan, SecretResolver, SyncBatch } from "@kizuki/core";
import { readExportEntries, readFolderFile } from "../folder";
import type { ExportFolder } from "../folder";
import { readBoundedUtf8 } from "../read";
import { sha256Hex } from "../source-id";
import {
  FIXTURE_OBSERVED_AT, MAX_EXPORT_BYTES, compareStrings, errorMessage,
  misconfiguredError, pageExportSnapshot, planUnreachablePurge, probeHealth,
  requireKnownKeys, requirePathConfig, safeFilename, subjectName, utf8Bytes,
} from "../util";
import { isDateOrder, resolveTimezone } from "./dates";
import type { DateOrder } from "./dates";
import { WHATSAPP_IMPORT_CONNECTOR_ID, WHATSAPP_SENSITIVITY, parseWhatsAppExport } from "./map";
import { fsMediaLookup, mapMediaLookup } from "./media";

export { WHATSAPP_IMPORT_CONNECTOR_ID, parseWhatsAppExport } from "./map";
export type { WhatsAppParseOptions } from "./map";
export { detectMedia, fsMediaLookup, mapMediaLookup } from "./media";
export type { MediaLookup, MediaRef } from "./media";
export { MESSAGE_START, splitWhatsAppMessages } from "./grammar";
export type { ParsedWhatsAppMessage } from "./grammar";
export { detectDateOrder, localToUtc, resolveTimezone } from "./dates";
export type { DateOrder, RawDate, RawTime } from "./dates";

export interface WhatsAppImportConfig {
  path: string;
  date_order?: DateOrder;
  timezone?: string;
  self?: string;
  chat?: string;
}

const CONFIG_KEYS = ["path", "date_order", "timezone", "self", "chat"];
export const WHATSAPP_FIXTURE_TIMEZONE = "+00:00";
export const WHATSAPP_CURSOR_SCHEMA = "kizuki.import-whatsapp.cursor/v1" as const;

const FIXTURE_CHAT_FILE = "WhatsApp Chat with Acme Planning.txt";
const FIXTURE_CHAT = `${[
  "1/4/26, 9:15 AM - Messages and calls are end-to-end encrypted. No one outside of this chat can read or listen to them.",
  "1/4/26, 9:15 AM - Ada: Morning all. Planning for the acme launch starts today.",
  "1/4/26, 9:16 AM - Grace: Morning! Two things:",
  "- venue",
  "- budget",
  "1/4/26, 9:16 AM - Linus: ok",
  "1/4/26, 9:16 AM - Linus: ok",
  "1/4/26, 9:20 AM - Ada: IMG-20260104-WA0001.jpg (file attached)",
  "1/4/26, 9:21 AM - Grace: <Media omitted>",
  "1/13/26, 6:05\u202FPM - Linus: Venue booked for the 20th. Café Kōan, 18:00.",
  "2/1/26, 12:00 AM - Ada: Reminder: budget review at noon.",
].join("\n")}\n`;

export const WHATSAPP_FIXTURE_FILES: Readonly<Record<string, string>> = Object.freeze({
  [FIXTURE_CHAT_FILE]: FIXTURE_CHAT,
  "IMG-20260104-WA0001.jpg": "fixture-bytes-not-an-image",
});

const MANIFEST: Manifest = freezeManifest({
  schema: "kizuki.connector/v1", connector_id: WHATSAPP_IMPORT_CONNECTOR_ID, version: "0.1.0",
  contract_minor: 1, implementation: "@kizuki/connectors", allowed_egress: [],
  cursor_schema: WHATSAPP_CURSOR_SCHEMA, kinds: ["message"],
  capabilities: { backfill: true, sync: true, tombstones: false, purge: true, fixture: true },
  required_secrets: [], emits_sensitivity_hint: true, ...WHATSAPP_SENSITIVITY, auth_modes: ["none"],
});

const bad = (detail: string) => misconfiguredError(WHATSAPP_IMPORT_CONNECTOR_ID, detail);

interface ResolvedExport { txt: string; folder: ExportFolder | null; name: string; mediaDir: string; }

async function resolveExport(path: string): Promise<ResolvedExport> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    throw bad(`cannot access ${path}: ${errorMessage(error)}`);
  }
  if (path.toLowerCase().endsWith(".zip")) throw bad(`unzip the export first: ${path}`);
  if (info.isFile()) {
    if (!path.toLowerCase().endsWith(".txt")) throw bad(`not a .txt chat export: ${path}`);
    return { txt: path, folder: null, name: basename(path), mediaDir: dirname(path) };
  }
  if (!info.isDirectory()) throw bad(`not a chat export directory or file: ${path}`);
  const folder: ExportFolder = { path, dev: info.dev, ino: info.ino };
  const texts = (await readExportEntries(folder, WHATSAPP_IMPORT_CONNECTOR_ID))
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".txt") && safeFilename(entry.name) !== null)
    .map((entry) => entry.name)
    .sort(compareStrings);
  const only = texts[0];
  if (only === undefined) throw bad(`no .txt chat export in ${path}`);
  if (texts.length > 1) throw bad(`several .txt files in ${path}; pass the chat file path`);
  return { txt: join(path, only), folder, name: only, mediaDir: path };
}

export function chatNameFromFile(txtPath: string): string {
  const stem = basename(txtPath).replace(/\.txt$/i, "");
  const prefix = "WhatsApp Chat with ";
  if (stem.startsWith(prefix)) return stem.slice(prefix.length);
  return stem === "_chat" ? basename(dirname(txtPath)) : stem;
}

export class WhatsAppImportConnector implements Connector {
  readonly path: string;
  private readonly dateOrder: DateOrder | undefined;
  private readonly timezone: string;
  private readonly self: string | undefined;
  private readonly chat: string | undefined;

  constructor(config: WhatsAppImportConfig) {
    this.path = requirePathConfig(config, WHATSAPP_IMPORT_CONNECTOR_ID);
    requireKnownKeys(config, WHATSAPP_IMPORT_CONNECTOR_ID, CONFIG_KEYS);
    if (config.date_order !== undefined && !isDateOrder(config.date_order)) {
      throw bad("date_order must be dmy, mdy or ymd");
    }
    this.dateOrder = config.date_order;
    this.timezone = resolveTimezone(config.timezone);
    for (const [key, value] of [["self", config.self], ["chat", config.chat]] as const) {
      if (value !== undefined && (typeof value !== "string" || subjectName(value).length === 0)) {
        throw bad(`${key} must be a non-empty string`);
      }
    }
    this.self = config.self === undefined ? undefined : subjectName(config.self);
    this.chat = config.chat === undefined ? undefined : subjectName(config.chat);
  }

  manifest(): Manifest { return MANIFEST; }
  health(): Promise<HealthReport> { return probeHealth(async () => { await resolveExport(this.path); }); }
  async connect(_resolve: SecretResolver): Promise<void> {}

  async backfill(cursor: Cursor | null): Promise<SyncBatch> {
    const events = await this.read();
    const canonical = JSON.stringify(events.map(({ observed_at: _o, ...event }) => event));
    return pageExportSnapshot(events, { sha256: sha256Hex(canonical), size: utf8Bytes(canonical) }, cursor, {
      schema: WHATSAPP_CURSOR_SCHEMA,
      connectorId: WHATSAPP_IMPORT_CONNECTOR_ID,
      rejectTerminalCursor: true,
      singleEventError: `${WHATSAPP_IMPORT_CONNECTOR_ID}: event exceeds the capture page bound`,
    });
  }

  sync(cursor: Cursor | null): Promise<SyncBatch> { return this.backfill(cursor); }
  async revoke(): Promise<void> {}
  async purgeSource(subject_id: string): Promise<PurgePlan> { return planUnreachablePurge(subject_id, await this.read()); }

  async fixture(): Promise<CaptureEventInput[]> {
    return parseWhatsAppExport(FIXTURE_CHAT, {
      timezone: WHATSAPP_FIXTURE_TIMEZONE, chat: "Acme Planning",
      observed_at: FIXTURE_OBSERVED_AT, media: mapMediaLookup(WHATSAPP_FIXTURE_FILES),
    });
  }

  private async read(): Promise<CaptureEventInput[]> {
    const resolved = await resolveExport(this.path);
    const label = resolved.folder === null ? this.path : `the chat file in ${this.path}`;
    const text = resolved.folder === null
      ? await readBoundedUtf8(resolved.txt, WHATSAPP_IMPORT_CONNECTOR_ID, MAX_EXPORT_BYTES, label)
      : (await readFolderFile(resolved.folder, resolved.name, WHATSAPP_IMPORT_CONNECTOR_ID, MAX_EXPORT_BYTES, label)).text;
    return parseWhatsAppExport(text, {
      ...(this.dateOrder !== undefined ? { date_order: this.dateOrder } : {}),
      timezone: this.timezone,
      ...(this.self !== undefined ? { self: this.self } : {}),
      chat: this.chat ?? chatNameFromFile(resolved.txt),
      observed_at: new Date().toISOString(),
      media: fsMediaLookup(resolved.mediaDir),
    });
  }
}

export function createWhatsAppImportConnector(config: WhatsAppImportConfig): WhatsAppImportConnector {
  return new WhatsAppImportConnector(config);
}
