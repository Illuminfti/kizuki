import { lstat } from "node:fs/promises";
import { basename, join } from "node:path";
import { freezeManifest, validateEventInput } from "@kizuki/core";
import type { CaptureEventInput, Connector, Cursor, HealthReport, Manifest, PurgePlan, SecretResolver, SyncBatch } from "@kizuki/core";
import { KizukiError } from "../errors";
import { readExportEntries, readFolderFile, readFolderFirstLine } from "../folder";
import type { ExportFolder } from "../folder";
import { readBoundedUtf8File, readFirstLine } from "../read";
import { resolveSensitivity } from "../sensitivity";
import type { SensitivityPolicy } from "../sensitivity";
import { sha256Hex } from "../source-id";
import {
  FIXTURE_OBSERVED_AT, MAX_EXPORT_BYTES, MAX_RECORDS, compareStrings, errorMessage,
  misconfiguredError, numberRepeats, pageExportSnapshot, planUnreachablePurge,
  probeHealth, requireKnownKeys, requirePathConfig, unixSecondsToIso, utf8Bytes,
} from "../util";
import { parsePocketCsv, pocketHeaderLine } from "./rows";
import type { PocketRow } from "./rows";

export { parseCsv } from "./csv";
export type { CsvOptions } from "./csv";
export { parsePocketCsv, pocketHeaderLine } from "./rows";
export type { PocketRow } from "./rows";

export const POCKET_IMPORT_CONNECTOR_ID = "kizuki.import-pocket" as const;
export const POCKET_CURSOR_SCHEMA = "kizuki.import-pocket.cursor/v1" as const;

const POCKET_SENSITIVITY: SensitivityPolicy = { default_sensitivity: "personal", sensitivity_floor: "public" };
const PART_FILE = /^part_\d+\.csv$/;

export interface PocketImportConfig { path: string; }
export interface PocketReadLimits { maxBytes?: number; maxRows?: number; }
export interface PocketSources { folder: ExportFolder | null; names: string[]; }

export const POCKET_FIXTURE_EXPORT = `${[
  "title,url,time_added,tags,status",
  '"Local-first software, explained",https://example.com/local-first,1767225600,software|reading,unread',
  "Quartz heron field notes,https://example.com/heron,1767312000,,archive",
  '"A ""quoted"" title",https://example.com/quoted,1767398400,notes,unread',
  "Quartz heron field notes,https://example.com/heron,1767484800,birds,unread",
].join("\n")}\n`;

const MANIFEST: Manifest = freezeManifest({
  schema: "kizuki.connector/v1", connector_id: POCKET_IMPORT_CONNECTOR_ID, version: "0.1.0",
  contract_minor: 1, implementation: "@kizuki/connectors", allowed_egress: [],
  cursor_schema: POCKET_CURSOR_SCHEMA, kinds: ["bookmark"],
  capabilities: { backfill: true, sync: true, tombstones: false, purge: true, fixture: true },
  required_secrets: [], emits_sensitivity_hint: true, ...POCKET_SENSITIVITY, auth_modes: ["none"],
});

export function pocketEvents(rows: readonly PocketRow[], observed_at: string): CaptureEventInput[] {
  const ids = numberRepeats(rows.map((row) => row.url));
  const sensitivity_hint = resolveSensitivity(POCKET_SENSITIVITY);
  return rows.map((row, index) => {
    const at = `row ${index + 1}`;
    const validated = validateEventInput({
      schema: "kizuki.event/v1", connector_id: POCKET_IMPORT_CONNECTOR_ID,
      source_record_id: ids[index] ?? row.url, kind: "bookmark",
      occurred_at: unixSecondsToIso(row.time_added, at), observed_at,
      text: row.title.length > 0 ? `${row.title}\n${row.url}` : row.url,
      subjects: [{ subject_id: "pocket:self", role: "from" }],
      sensitivity_hint, deleted: false, attachments: [],
      metadata: { title: row.title, url: row.url, tags: row.tags, status: row.status },
    });
    if (!validated.ok) throw new KizukiError("parse_error", `${at}: ${validated.errors[0] ?? "invalid event"}`);
    return validated.value;
  });
}

export async function readPocketRows(sources: PocketSources, limits: PocketReadLimits = {}): Promise<PocketRow[]> {
  let bytesLeft = limits.maxBytes ?? MAX_EXPORT_BYTES;
  const maxRows = limits.maxRows ?? MAX_RECORDS;
  let rowsLeft = maxRows;
  const rows: PocketRow[] = [];
  for (const source of sources.names) {
    const file = sources.folder === null
      ? await readBoundedUtf8File(source, POCKET_IMPORT_CONNECTOR_ID, bytesLeft)
      : await readFolderFile(sources.folder, source, POCKET_IMPORT_CONNECTOR_ID, bytesLeft, join(sources.folder.path, source));
    bytesLeft -= file.byte_size;
    const parsed = parsePocketCsv(file.text, basename(source), { maxRows: rowsLeft + 2 });
    if (parsed.length > rowsLeft) throw new KizukiError("parse_error", `export holds more than ${maxRows} rows`);
    rowsLeft -= parsed.length;
    for (const row of parsed) rows.push(row);
  }
  return rows;
}

async function resolveSources(path: string): Promise<PocketSources> {
  const bad = (detail: string) => misconfiguredError(POCKET_IMPORT_CONNECTOR_ID, detail);
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    throw bad(`cannot access ${path}: ${errorMessage(error)}`);
  }
  if (path.toLowerCase().endsWith(".zip")) throw bad(`unzip the export first: ${path}`);
  if (info.isFile()) {
    if (!path.toLowerCase().endsWith(".csv")) throw bad(`not a .csv export: ${path}`);
    return { folder: null, names: [path] };
  }
  if (!info.isDirectory()) throw bad(`not an export directory or file: ${path}`);
  const folder: ExportFolder = { path, dev: info.dev, ino: info.ino };
  const files = (await readExportEntries(folder, POCKET_IMPORT_CONNECTOR_ID))
    .filter((entry) => entry.isFile() && PART_FILE.test(entry.name))
    .map((entry) => entry.name)
    .sort(compareStrings);
  if (files.length === 0) throw bad(`no part_*.csv export in ${path}; pass the .csv file path`);
  return { folder, names: files };
}

export class PocketImportConnector implements Connector {
  readonly path: string;

  constructor(config: PocketImportConfig) {
    this.path = requirePathConfig(config, POCKET_IMPORT_CONNECTOR_ID);
    requireKnownKeys(config, POCKET_IMPORT_CONNECTOR_ID, ["path"]);
  }

  manifest(): Manifest { return MANIFEST; }

  health(): Promise<HealthReport> {
    return probeHealth(async () => {
      const sources = await resolveSources(this.path);
      const first = sources.names[0];
      if (first === undefined) return;
      const header = sources.folder === null
        ? await readFirstLine(first, POCKET_IMPORT_CONNECTOR_ID)
        : await readFolderFirstLine(sources.folder, first, POCKET_IMPORT_CONNECTOR_ID, join(sources.folder.path, first));
      pocketHeaderLine(header, basename(first));
    });
  }

  async connect(_resolve: SecretResolver): Promise<void> {}

  async backfill(cursor: Cursor | null): Promise<SyncBatch> {
    const rows = await readPocketRows(await resolveSources(this.path));
    const canonical = JSON.stringify(rows.map((r) => [r.title, r.url, r.time_added, r.tags, r.status]));
    return pageExportSnapshot(
      pocketEvents(rows, new Date().toISOString()),
      { sha256: sha256Hex(canonical), size: utf8Bytes(canonical) },
      cursor,
      { schema: POCKET_CURSOR_SCHEMA, connectorId: POCKET_IMPORT_CONNECTOR_ID },
    );
  }

  sync(cursor: Cursor | null): Promise<SyncBatch> { return this.backfill(cursor); }
  async revoke(): Promise<void> {}

  async purgeSource(subject_id: string): Promise<PurgePlan> {
    const rows = await readPocketRows(await resolveSources(this.path));
    return planUnreachablePurge(subject_id, pocketEvents(rows, new Date().toISOString()));
  }

  async fixture(): Promise<CaptureEventInput[]> {
    return pocketEvents(parsePocketCsv(POCKET_FIXTURE_EXPORT, "fixture"), FIXTURE_OBSERVED_AT);
  }
}

export function createPocketImportConnector(config: PocketImportConfig): PocketImportConnector {
  return new PocketImportConnector(config);
}
