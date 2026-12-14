import { MAX_CURSOR_BYTES, isPlainObject } from "@kizuki/core";
import type {
  CaptureEventInput,
  Connector,
  Cursor,
  HealthReport,
  Manifest,
  PurgePlan,
  SecretResolver,
  SyncBatch,
} from "@kizuki/core";
import { KizukiError, notSupported } from "./errors";
import { importHealthReport, misconfiguredHealth, summarizeImportErrors } from "./import-report";
import type { ImportParseResult, ImportRecordError } from "./import-report";
import { readBoundedUtf8File } from "./read";
import { sha256Hex } from "./source-id";
import {
  errorMessage,
  isNonNegSafeInt,
  parseJsonObjectCursor,
  requireKnownKeys,
  requirePathConfig,
  takeSyncPage,
  utf8Bytes,
} from "./util";
import type { ExportSnapshotIdentity } from "./util";

export const IMPORT_SNAPSHOT_CURSOR_SCHEMA = "kizuki.import-snapshot.cursor/v1" as const;

export interface SnapshotParse {
  parse(source: string, observedAt: string): ImportParseResult;
  connectorId: string;
  maxBytes?: number;
}

interface SnapshotResume {
  export: ExportSnapshotIdentity;
  exhausted: boolean;
  offset: number;
}

export abstract class SnapshotImportConnector implements Connector {
  readonly path: string;
  protected abstract readonly spec: SnapshotParse;
  protected abstract readonly connectorManifest: Manifest;

  constructor(config: { path: string }, connectorId: string) {
    this.path = requirePathConfig(config, connectorId);
    requireKnownKeys(config, connectorId, ["path"]);
  }

  manifest(): Manifest { return this.connectorManifest; }
  health(): Promise<HealthReport> { return snapshotHealth(this.path, this.spec); }
  async connect(_resolve: SecretResolver): Promise<void> {}
  backfill(cursor: Cursor | null): Promise<SyncBatch> { return runSnapshot(this.path, cursor, this.spec); }
  sync(cursor: Cursor | null): Promise<SyncBatch> { return this.backfill(cursor); }
  async revoke(): Promise<void> {}
  async purgeSource(_subject_id: string): Promise<PurgePlan> { return notSupported(this.spec.connectorId, "purge"); }
  abstract fixture(): Promise<CaptureEventInput[]>;
}

function parseCursor(cursor: Cursor, connectorId: string): SnapshotResume {
  const mismatch = `${connectorId}: snapshot cursor does not match this source`;
  const parsed = parseJsonObjectCursor(cursor, connectorId, `${connectorId}: malformed snapshot cursor`, mismatch);
  const exported = parsed["export"];
  if (
    parsed["schema"] !== IMPORT_SNAPSHOT_CURSOR_SCHEMA ||
    parsed["connector_id"] !== connectorId ||
    !isPlainObject(exported) ||
    typeof exported["sha256"] !== "string" ||
    !isNonNegSafeInt(exported["size"])
  ) {
    throw new KizukiError("parse_error", mismatch);
  }
  const identity: ExportSnapshotIdentity = { sha256: exported["sha256"], size: exported["size"] };
  const offset = parsed["offset"];
  if (isNonNegSafeInt(offset) && typeof parsed["exhausted"] === "boolean") {
    return { export: identity, exhausted: parsed["exhausted"], offset };
  }
  if (parsed["exhausted"] !== true || !Array.isArray(parsed["records"])) {
    throw new KizukiError("parse_error", mismatch);
  }
  for (const entry of parsed["records"]) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || typeof entry[1] !== "string") {
      throw new KizukiError("parse_error", `${connectorId}: snapshot cursor record is not a pair`);
    }
  }
  return { export: identity, exhausted: true, offset: 0 };
}

function incomplete(cursor: Cursor | null, errors: readonly ImportRecordError[]): SyncBatch {
  return { events: [], cursor, status: "unavailable", detail: `partial_import: ${summarizeImportErrors(errors)}` };
}

function drain(text: string, parsed: ImportParseResult, cursor: Cursor | null, spec: SnapshotParse): SyncBatch {
  const identity: ExportSnapshotIdentity = { sha256: sha256Hex(text), size: utf8Bytes(text) };
  const previous = cursor === null ? undefined : parseCursor(cursor, spec.connectorId);
  const dirty = parsed.errors.some((error) => error.code !== "unsupported_part");
  const matched = previous !== undefined && previous.export.size === identity.size && previous.export.sha256 === identity.sha256;
  if (matched && previous.offset > parsed.events.length) {
    throw new KizukiError("parse_error", "snapshot cursor offset exceeds this export");
  }
  const start = matched ? previous.offset : 0;
  if (cursor !== null && matched && (previous.exhausted || start >= parsed.events.length)) {
    return dirty ? incomplete(cursor, parsed.errors) : { events: [], cursor, has_more: false };
  }

  const { page, next } = takeSyncPage(parsed.events, {
    start,
    singleEventError: "snapshot event exceeds the capture page bound",
  });
  const moreValid = next < parsed.events.length;
  const encoded = JSON.stringify({
    schema: IMPORT_SNAPSHOT_CURSOR_SCHEMA,
    connector_id: spec.connectorId,
    exhausted: !dirty && !moreValid,
    export: identity,
    offset: next,
  });
  if (utf8Bytes(encoded) > MAX_CURSOR_BYTES) {
    return incomplete(cursor, [{ location: ".", code: "cursor_limit", reason: "snapshot exceeds the resume cursor bound" }]);
  }
  if (page.length === 0) return dirty ? incomplete(cursor, parsed.errors) : { events: [], cursor: encoded, has_more: false };
  return { events: page, cursor: encoded, has_more: moreValid || dirty };
}

async function readExport(path: string, observedAt: string, spec: SnapshotParse): Promise<{ text: string; parsed: ImportParseResult }> {
  const file = await readBoundedUtf8File(path, spec.connectorId, spec.maxBytes, "export");
  return { text: file.text, parsed: spec.parse(file.text, observedAt) };
}

export async function runSnapshot(path: string, cursor: Cursor | null, spec: SnapshotParse): Promise<SyncBatch> {
  const { text, parsed } = await readExport(path, new Date().toISOString(), spec);
  return drain(text, parsed, cursor, spec);
}

export async function snapshotHealth(path: string, spec: SnapshotParse): Promise<HealthReport> {
  const checked_at = new Date().toISOString();
  try {
    const { parsed } = await readExport(path, checked_at, spec);
    return importHealthReport({ checked_at, events: parsed.events.length, errors: parsed.errors });
  } catch (error) {
    return misconfiguredHealth(checked_at, errorMessage(error));
  }
}
