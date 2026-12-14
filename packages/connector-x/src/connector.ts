import { HealthReport, KizukiError, MAX_CURSOR_BYTES, freezeManifest, isPlainObject } from "@kizuki/core";
import type { Connector, Cursor, Manifest, PurgePlan, SecretResolver, SyncBatch } from "@kizuki/core";
import { assertMediaStable, assertSnapshotStable, coverageDetail, readTweetPart, scanArchive, type XArchiveSnapshot } from "./archive";
import { fixtureEvents } from "./fixture";
import { mapPost, type MappedPost } from "./map";
import { archiveError, errorDetail, nativeId } from "./ytd";

export const X_ARCHIVE_CONNECTOR_ID = "kizuki.import-x-archive" as const;
export const X_ARCHIVE_CURSOR_SCHEMA = "kizuki.import-x-archive.cursor/v1" as const;
export const BATCH_LIMIT = 500;
export const MAX_BATCH_BYTES = 3 * 1024 * 1024;
export interface XArchiveConnectorConfig { path: string; }
export interface XArchiveConnectorDeps { now?: () => Date; }
export type XArchiveImportConfig = XArchiveConnectorConfig;
export interface XArchiveCursor {
  schema: typeof X_ARCHIVE_CURSOR_SCHEMA; account_id: string; snapshot_sha256: string;
  next_part: number | null; next_record: number | null; seen_records: number;
}

const HASH = /^[0-9a-f]{64}$/;
const CURSOR_KEYS = "account_id,next_part,next_record,schema,seen_records,snapshot_sha256";
const isNonNegInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
export function encodeCursor(cursor: XArchiveCursor): string { return JSON.stringify(cursor); }

export function parseCursor(value: string): XArchiveCursor {
  const bad = () => archiveError("parse_error", "cursor is malformed");
  if (Buffer.byteLength(value, "utf8") > MAX_CURSOR_BYTES) throw bad();
  let parsed: unknown;
  try { parsed = JSON.parse(value) as unknown; } catch { throw bad(); }
  if (!isPlainObject(parsed) || Object.keys(parsed).sort().join(",") !== CURSOR_KEYS) throw bad();
  const nextPart = parsed["next_part"], nextRecord = parsed["next_record"], seen = parsed["seen_records"], sha = parsed["snapshot_sha256"];
  if (parsed["schema"] !== X_ARCHIVE_CURSOR_SCHEMA || typeof sha !== "string" || !HASH.test(sha) || !isNonNegInt(seen) ||
    !((nextPart === null && nextRecord === null) || (isNonNegInt(nextPart) && isNonNegInt(nextRecord)))) throw bad();
  return { schema: X_ARCHIVE_CURSOR_SCHEMA, account_id: nativeId(parsed["account_id"], "cursor account id"), snapshot_sha256: sha, next_part: nextPart, next_record: nextRecord, seen_records: seen };
}

const MANIFEST: Manifest = freezeManifest({
  schema: "kizuki.connector/v1", connector_id: X_ARCHIVE_CONNECTOR_ID, version: "0.1.0", contract_minor: 1,
  implementation: "@kizuki/connector-x", allowed_egress: [], cursor_schema: X_ARCHIVE_CURSOR_SCHEMA, kinds: ["post"],
  capabilities: { backfill: true, sync: true, tombstones: false, purge: false, fixture: true },
  required_secrets: [], emits_sensitivity_hint: true, default_sensitivity: "personal", sensitivity_floor: "personal", auth_modes: ["none"],
});

function configPath(config: XArchiveConnectorConfig): string {
  if (!isPlainObject(config) || typeof config["path"] !== "string" ||
    config["path"].length === 0 || Buffer.byteLength(config["path"], "utf8") > 4096 || config["path"].includes("\0")) {
    throw archiveError("misconfigured", "path must name an unzipped X archive directory");
  }
  return config["path"];
}

function positionFor(snapshot: XArchiveSnapshot, cursor: XArchiveCursor | null): { part: number | null; record: number | null; seen: number } {
  if (cursor === null || cursor.snapshot_sha256 !== snapshot.sha256) {
    return snapshot.parts.length === 0 ? { part: null, record: null, seen: 0 } : { part: 0, record: 0, seen: 0 };
  }
  if (cursor.next_part === null) {
    if (cursor.seen_records !== snapshot.total_posts) throw archiveError("parse_error", "terminal cursor does not match this archive snapshot");
    return { part: null, record: null, seen: cursor.seen_records };
  }
  const descriptor = snapshot.parts[cursor.next_part];
  if (descriptor === undefined || cursor.next_record === null || cursor.next_record > descriptor.records) {
    throw archiveError("parse_error", "cursor points outside this archive snapshot");
  }
  const expected = snapshot.parts.slice(0, cursor.next_part).reduce((sum, part) => sum + part.records, 0) + cursor.next_record;
  if (expected !== cursor.seen_records) throw archiveError("parse_error", "cursor record count does not match this archive snapshot");
  return { part: cursor.next_part, record: cursor.next_record, seen: cursor.seen_records };
}

const buildCursor = (snapshot: XArchiveSnapshot, nextPart: number | null, nextRecord: number | null, seen: number): string =>
  encodeCursor({ schema: X_ARCHIVE_CURSOR_SCHEMA, account_id: snapshot.identity.account_id, snapshot_sha256: snapshot.sha256, next_part: nextPart, next_record: nextRecord, seen_records: seen });

export class XArchiveConnector implements Connector {
  readonly #path: string;
  readonly #now: () => Date;
  #snapshot: XArchiveSnapshot | null = null;
  #partCache: { snapshot: string; ordinal: number; records: unknown[] } | null = null;
  #observedAt: string | null = null;
  #lastSuccessAt: string | undefined;

  constructor(config: XArchiveConnectorConfig, deps: XArchiveConnectorDeps = {}) {
    this.#path = configPath(config);
    this.#now = deps.now ?? (() => new Date());
  }
  manifest(): Manifest { return MANIFEST; }
  async #refresh(): Promise<XArchiveSnapshot> {
    const snapshot = await scanArchive(this.#path);
    this.#snapshot = snapshot; this.#partCache = null; this.#observedAt = this.#now().toISOString();
    return snapshot;
  }
  async connect(_resolve: SecretResolver): Promise<void> { await this.#refresh(); }
  async health(): Promise<HealthReport> {
    const checked_at = this.#now().toISOString();
    try {
      const snapshot = await scanArchive(this.#path);
      return new HealthReport({ state: "ok", checked_at, detail: coverageDetail(snapshot.coverage), ...(this.#lastSuccessAt === undefined ? {} : { last_success_at: this.#lastSuccessAt }) });
    } catch (error) {
      const code = error instanceof KizukiError ? error.code : "unavailable";
      return new HealthReport({ state: code === "unavailable" ? "unreachable" : "misconfigured", checked_at, detail: errorDetail(error) });
    }
  }
  async backfill(cursorValue: Cursor | null): Promise<SyncBatch> {
    const cursor = cursorValue === null ? null : parseCursor(cursorValue);
    let snapshot = this.#snapshot;
    if (snapshot === null || cursor === null || cursor.next_part === null) {
      snapshot = await this.#refresh();
    } else {
      try { await assertSnapshotStable(snapshot); }
      catch (error) {
        if (!(error instanceof KizukiError) || error.code !== "unavailable") throw error;
        snapshot = await this.#refresh();
      }
    }
    if (cursor !== null && cursor.account_id !== snapshot.identity.account_id) {
      throw archiveError("misconfigured", "archive account differs from the existing cursor; enroll it as a separate source");
    }
    const start = positionFor(snapshot, cursor);
    if (start.part === null || start.record === null) {
      await assertSnapshotStable(snapshot);
      return { events: [], cursor: buildCursor(snapshot, null, null, snapshot.total_posts) };
    }
    let partOrdinal = start.part, recordIndex = start.record, seen = start.seen, batchBytes = 2;
    const mapped: MappedPost[] = [];
    const observedAt = this.#observedAt ?? (this.#observedAt = this.#now().toISOString());
    while (partOrdinal < snapshot.parts.length && mapped.length === 0) {
      const records = this.#partCache?.snapshot === snapshot.sha256 && this.#partCache.ordinal === partOrdinal
        ? this.#partCache.records
        : (this.#partCache = { snapshot: snapshot.sha256, ordinal: partOrdinal, records: await readTweetPart(snapshot, partOrdinal) }).records;
      while (recordIndex < records.length && mapped.length < BATCH_LIMIT) {
        const next = mapPost(records[recordIndex], snapshot.parts[partOrdinal]?.part ?? partOrdinal, recordIndex, snapshot.identity, snapshot.media, observedAt);
        const candidateBytes = batchBytes + Buffer.byteLength(JSON.stringify(next.event), "utf8") + (mapped.length === 0 ? 0 : 1);
        if (candidateBytes > MAX_BATCH_BYTES) {
          if (mapped.length === 0) throw archiveError("parse_error", "one post exceeds the connector batch byte limit");
          break;
        }
        mapped.push(next); batchBytes = candidateBytes; recordIndex += 1; seen += 1;
      }
      if (mapped.length === 0 && recordIndex >= records.length) { partOrdinal += 1; recordIndex = 0; }
    }
    if (mapped.length > 0 && recordIndex >= (snapshot.parts[partOrdinal]?.records ?? 0)) { partOrdinal += 1; recordIndex = 0; }
    await assertMediaStable(mapped.flatMap((item) => [...item.media]));
    await assertSnapshotStable(snapshot);
    const exhausted = partOrdinal >= snapshot.parts.length;
    this.#lastSuccessAt = this.#now().toISOString();
    return { events: mapped.map((item) => item.event), cursor: buildCursor(snapshot, exhausted ? null : partOrdinal, exhausted ? null : recordIndex, seen) };
  }
  sync(cursor: Cursor | null): Promise<SyncBatch> { return this.backfill(cursor); }
  async revoke(): Promise<void> { this.#snapshot = null; this.#partCache = null; this.#observedAt = null; }
  async purgeSource(_subjectId: string): Promise<PurgePlan> { throw archiveError("not_supported", "source purge is unavailable for local X archives"); }
  async fixture() { return fixtureEvents(); }
}

export function createXArchiveConnector(config: XArchiveConnectorConfig, deps: XArchiveConnectorDeps = {}): XArchiveConnector {
  return new XArchiveConnector(config, deps);
}
