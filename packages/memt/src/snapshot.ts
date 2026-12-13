import type { Database } from "bun:sqlite";
import { registryStamp } from "./history";
import { chmodSync, copyFileSync, mkdirSync, constants, writeFileSync, closeSync, fstatSync, linkSync, lstatSync, mkdtempSync, openSync, readSync, rmSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { admitsEvidence, type EvidenceCheck } from "./evidence";
import {
  chunked,
  expandSourceRefTargets,
  isPlainObject,
  normalizeSourceRefVariants,
  parseStringArrayJson,
  requireNonEmpty,
  requireSensitivity,
  resolveRegistryDb,
  safeSensitivity,
  sha256Hex,
  sqlPlaceholders,
  withinSensitivityCeiling,
} from "./db";
import type { MemtSensitivity } from "./db";
import { MEMT_SNAPSHOT_FORMAT } from "./protocol";

export const MAX_SAFETENSORS_HEADER_BYTES = 16 * 1024 * 1024;
export type MemtSnapshotTaintState = "clean" | "stale" | "purged_invalidated";

export interface MemtTensorSpec {
  readonly name: string;
  readonly layer: number;
  readonly dtype: "F32";
  readonly shape: readonly [1, number, number, number];
  readonly data_offsets: readonly [number, number];
  readonly byteLength: number;
}

export type MemTSnapshotValidationResult =
  | {
      readonly ok: true;
      readonly format: typeof MEMT_SNAPSHOT_FORMAT;
      readonly identity: string;
      readonly headerBytes: number;
      readonly layers: readonly MemtTensorSpec[];
      readonly metadata: Readonly<Record<string, string>>;
    }
  | { readonly ok: false; readonly errors: readonly string[] };

export type MemTCustodyErrorCode =
  | "not_found" | "purged_invalidated" | "stale"
  | "sensitivity_exceeded" | "identity_mismatch" | "invalid_snapshot_file" | "evidence_withheld";

export class MemTCustodyError extends Error {
  readonly code: MemTCustodyErrorCode;
  readonly partitionKey: string;

  constructor(code: MemTCustodyErrorCode, partitionKey: string, message: string) {
    super(message);
    this.name = "MemTCustodyError";
    this.code = code;
    this.partitionKey = partitionKey;
  }
}

export interface MemtSnapshotRecord {
  readonly partition_key: string;
  readonly sensitivity_ceiling: MemtSensitivity;
  readonly source_ids: readonly string[];
  readonly snapshot_name: string;
  readonly identity_sha256: string;
  readonly event_watermark: string;
  readonly taint_state: MemtSnapshotTaintState;
  readonly updated_at: string;
}

export interface RegisterSnapshotInput {
  readonly partition_key: string;
  readonly sensitivity_ceiling: MemtSensitivity;
  readonly source_ids: readonly string[];
  readonly snapshot_name: string;
  readonly identity_sha256: string;
  readonly event_watermark: string;
  readonly taint_state?: MemtSnapshotTaintState;
  readonly updated_at?: string;
}

export interface AssertLoadableOptions {
  readonly requiredSensitivityCeiling?: MemtSensitivity;
  readonly expectedIdentitySha256?: string;
  readonly filePath?: string;
  readonly allowStale?: boolean;
  readonly allowEvidence?: EvidenceCheck;
}

export interface InvalidateSnapshotsResult {
  readonly invalidatedPartitions: readonly string[];
  readonly checkedSources: number;
}

const MEMORY_LAYER_KEY_PATTERN = /^memory\.([0-9]+)$/;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const isPosInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const isNonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const validationError = (msg: string): MemTSnapshotValidationResult => ({ ok: false, errors: [msg] });

function validateParsedHeaderObject(
  headerObj: unknown,
  headerBytes: number,
  totalFileBytes: bigint,
): MemTSnapshotValidationResult {
  if (!isPlainObject(headerObj)) return validationError("safetensors header must be a JSON object");

  const errors: string[] = [];
  const rawMeta = headerObj["__metadata__"];
  const metadata: Record<string, string> = {};
  if (!isPlainObject(rawMeta)) {
    errors.push("missing '__metadata__' object in safetensors header");
  } else {
    for (const [k, v] of Object.entries(rawMeta)) {
      if (typeof v === "string") metadata[k] = v;
      else errors.push(`__metadata__.${k} must be a string`);
    }
    if (metadata["format"] !== MEMT_SNAPSHOT_FORMAT) {
      errors.push(`unsupported snapshot format '${String(metadata["format"] ?? "")}' (expected '${MEMT_SNAPSHOT_FORMAT}')`);
    }
    if (!metadata["identity"]?.trim()) errors.push("missing or empty '__metadata__.identity'");
  }

  const layers: MemtTensorSpec[] = [];
  const dataSectionBytes = totalFileBytes - 8n - BigInt(headerBytes);

  for (const [key, entry] of Object.entries(headerObj)) {
    if (key === "__metadata__") continue;
    if (key.startsWith("memory.layers.")) {
      errors.push(`legacy incompatible tensor key '${key}': memory.layers.* format is rejected by ${MEMT_SNAPSHOT_FORMAT}`);
      continue;
    }
    const match = MEMORY_LAYER_KEY_PATTERN.exec(key);
    if (match === null) {
      errors.push(`unexpected tensor key '${key}': expected 'memory.<layer>' format`);
      continue;
    }
    const layerIndex = Number(match[1]);
    if (!isNonNegInt(layerIndex)) {
      errors.push(`invalid layer index in tensor key '${key}'`);
      continue;
    }
    if (!isPlainObject(entry)) {
      errors.push(`tensor '${key}' entry must be an object`);
      continue;
    }

    const dtype = entry["dtype"];
    if (dtype !== "F32") errors.push(`tensor '${key}' has unsupported dtype '${String(dtype)}' (expected 'F32')`);

    const shape = entry["shape"];
    let validShape: readonly [1, number, number, number] | null = null;
    if (!Array.isArray(shape) || shape.length !== 4 || !shape.every(isPosInt)) {
      errors.push(`tensor '${key}' must have 4D positive integer shape [1, heads, K, V]`);
    } else if (shape[0] !== 1) {
      errors.push(`tensor '${key}' shape[0] must be 1 (got ${String(shape[0])})`);
    } else {
      validShape = [1, shape[1]!, shape[2]!, shape[3]!];
    }

    const offsets = entry["data_offsets"];
    let validOffsets: readonly [number, number] | null = null;
    if (!Array.isArray(offsets) || offsets.length !== 2 || !isNonNegInt(offsets[0]) || !isNonNegInt(offsets[1]) || offsets[1] < offsets[0]) {
      errors.push(`tensor '${key}' has invalid data_offsets`);
    } else {
      validOffsets = [offsets[0], offsets[1]];
      if (BigInt(offsets[1]) > dataSectionBytes) {
        errors.push(`tensor '${key}' data_offsets end (${offsets[1]}) exceeds file payload size (${dataSectionBytes.toString()})`);
      }
    }

    if (dtype === "F32" && validShape !== null && validOffsets !== null) {
      const expectedBytes =
        BigInt(validShape[0]) * BigInt(validShape[1]) * BigInt(validShape[2]) * BigInt(validShape[3]) * 4n;
      const actualBytes = BigInt(validOffsets[1] - validOffsets[0]);
      if (actualBytes !== expectedBytes) {
        errors.push(`tensor '${key}' byte length ${actualBytes.toString()} does not match F32 shape [${validShape.join(", ")}] (expected ${expectedBytes.toString()})`);
      } else {
        layers.push(
          Object.freeze({
            name: key,
            layer: layerIndex,
            dtype: "F32",
            shape: validShape,
            data_offsets: validOffsets,
            byteLength: Number(actualBytes),
          }),
        );
      }
    }
  }

  if (layers.length === 0 && errors.length === 0) errors.push("snapshot contains no 'memory.<layer>' tensors");
  if (errors.length > 0) return { ok: false, errors: Object.freeze(errors) };

  layers.sort((a, b) => a.layer - b.layer);
  return {
    ok: true,
    format: MEMT_SNAPSHOT_FORMAT,
    identity: metadata["identity"]!.trim(),
    headerBytes,
    layers: Object.freeze(layers),
    metadata: Object.freeze(metadata),
  };
}

function checkHeaderLengthPrefix(
  lenBytes: Uint8Array,
): { readonly ok: true; readonly headerLen: bigint; readonly headerBytes: number } | { readonly ok: false; readonly errors: readonly string[] } {
  const headerLen = new DataView(lenBytes.buffer, lenBytes.byteOffset, 8).getBigUint64(0, true);
  if (headerLen === 0n) return { ok: false, errors: ["safetensors header length is 0"] };
  if (headerLen > BigInt(MAX_SAFETENSORS_HEADER_BYTES)) {
    return {
      ok: false,
      errors: [`safetensors header length ${headerLen.toString()} exceeds safety limit of ${MAX_SAFETENSORS_HEADER_BYTES} bytes`],
    };
  }
  return { ok: true, headerLen, headerBytes: Number(headerLen) };
}

function decodeAndValidateHeader(
  headerBuf: Uint8Array,
  headerBytes: number,
  totalFileBytes: bigint,
): MemTSnapshotValidationResult {
  let headerText: string;
  try {
    headerText = UTF8_DECODER.decode(headerBuf);
  } catch {
    return validationError("safetensors header is not valid UTF-8");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(headerText);
  } catch {
    return validationError("safetensors header is not valid JSON");
  }
  return validateParsedHeaderObject(parsed, headerBytes, totalFileBytes);
}

export function validateMemTSnapshotBytes(
  bytes: Uint8Array,
  totalFileSize: number = bytes.byteLength,
): MemTSnapshotValidationResult {
  if (bytes.byteLength < 8 || totalFileSize < 8) {
    return validationError("safetensors file is smaller than 8-byte header length prefix");
  }
  const lenCheck = checkHeaderLengthPrefix(bytes.subarray(0, 8));
  if (!lenCheck.ok) return lenCheck;
  const { headerLen, headerBytes } = lenCheck;
  if (8 + headerBytes > bytes.byteLength || 8n + headerLen > BigInt(totalFileSize)) {
    return validationError(`safetensors header truncated: requires ${8 + headerBytes} bytes, got ${bytes.byteLength}`);
  }
  return decodeAndValidateHeader(bytes.subarray(8, 8 + headerBytes), headerBytes, BigInt(totalFileSize));
}

export function validateMemTSnapshotFile(filePath: string): MemTSnapshotValidationResult {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch (error) {
    return validationError(`cannot open snapshot file '${filePath}': ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    const totalSize = BigInt(fstatSync(fd).size);
    if (totalSize < 8n) return validationError("safetensors file is smaller than 8-byte header length prefix");
    const lenBuf = new Uint8Array(8);
    if (readSync(fd, lenBuf, 0, 8, 0) !== 8) return validationError("failed to read 8-byte safetensors header length prefix");
    const lenCheck = checkHeaderLengthPrefix(lenBuf);
    if (!lenCheck.ok) return lenCheck;
    const { headerLen, headerBytes } = lenCheck;
    if (8n + headerLen > totalSize) {
      return validationError(`safetensors header length ${headerLen.toString()} exceeds file size ${totalSize.toString()}`);
    }
    const headerBuf = new Uint8Array(headerBytes);
    let offset = 0;
    while (offset < headerBytes) {
      const n = readSync(fd, headerBuf, offset, headerBytes - offset, 8 + offset);
      if (n <= 0) return validationError("unexpected EOF while reading safetensors header");
      offset += n;
    }
    return decodeAndValidateHeader(headerBuf, headerBytes, totalSize);
  } finally {
    closeSync(fd);
  }
}

export interface BuildMinimalSafetensorsOptions {
  readonly identity: string;
  readonly format?: string;
  readonly layers?: readonly {
    readonly name?: string;
    readonly layer: number;
    readonly dtype?: string;
    readonly shape: readonly number[];
  }[];
  readonly extraMetadata?: Readonly<Record<string, string>>;
}

export function buildMinimalSafetensorsBuffer(options: BuildMinimalSafetensorsOptions): Uint8Array {
  const layerSpecs = options.layers ?? [
    { layer: 0, shape: [1, 2, 4, 4], dtype: "F32" },
    { layer: 1, shape: [1, 2, 4, 4], dtype: "F32" },
  ];
  const header: Record<string, unknown> = {
    __metadata__: { format: options.format ?? MEMT_SNAPSHOT_FORMAT, identity: options.identity, ...(options.extraMetadata ?? {}) },
  };
  let dataCursor = 0;
  for (const spec of layerSpecs) {
    const dtype = spec.dtype ?? "F32";
    const elemBytes = dtype === "F16" || dtype === "BF16" ? 2 : 4;
    const byteLen = spec.shape.reduce((acc, dim) => acc * Math.max(1, dim), 1) * elemBytes;
    header[spec.name ?? `memory.${spec.layer}`] = {
      dtype,
      shape: [...spec.shape],
      data_offsets: [dataCursor, dataCursor + byteLen],
    };
    dataCursor += byteLen;
  }
  const headerEncoded = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(8 + headerEncoded.byteLength + dataCursor);
  new DataView(out.buffer).setBigUint64(0, BigInt(headerEncoded.byteLength), true);
  out.set(headerEncoded, 8);
  return out;
}

// An artifact can contain several generations of procedures. The model
// configuration identifies a format, not a particular generation. Bind the
// exact file and all current members to a separate private, fixed-size receipt.
// Receipt bytes contain only a digest. Older readers ignore the companion.
function fileVersion(partitionKey: string, path: string): string {
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!file?.isFile()) throw new MemTCustodyError("invalid_snapshot_file", partitionKey, "Missing snapshot");
  return [file.dev, file.ino, file.size, file.ctimeNs, file.mtimeNs].join(":");
}

function fileDigest(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const hash = new Bun.CryptoHasher("sha256");
    const buffer = Buffer.allocUnsafe(256 * 1024);
    for (;;) {
      const n = readSync(fd, buffer, 0, buffer.length, null);
      if (n === 0) return hash.digest("hex");
      hash.update(buffer.subarray(0, n));
    }
  } finally { closeSync(fd); }
}

// A row digest alone cannot rule out free text in a trained generation.
// Only new chains trained exclusively on these rows assert that fact.
function receiptFor(record: MemtSnapshotRecord, artifact: string, members: string, membersOnly = false) {
  const format = membersOnly ? "memt.snapshot/members-v2" : "memt.snapshot/v1";
  return sha256Hex(JSON.stringify([format, record, artifact, members]));
}

function readReceipt(path: string): string | null {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size !== 64) return null;
      const buffer = Buffer.allocUnsafe(64);
      return readSync(fd, buffer, 0, 64, 0) === 64 ? buffer.toString("utf8") : null;
    } finally { closeSync(fd); }
  } catch { return null; }
}

// The tensor bytes are streamed before taking the writer lock. After linking,
// the inode's ctime changes, so verify again on first use of each generation.
function bindSnapshotFile(partitionKey: string, path: string, identity: string, previous?: { version: string; digest: string }) {
  const version = fileVersion(partitionKey, path);
  const validation = validateMemTSnapshotFile(path);
  if (!validation.ok) throw new MemTCustodyError("invalid_snapshot_file", partitionKey, "Invalid snapshot");
  if (validation.identity.replace(/^sha256:/, "") !== identity) {
    throw new MemTCustodyError("identity_mismatch", partitionKey, "Snapshot identity changed");
  }
  const check = () => {
    if (fileVersion(partitionKey, path) !== version) throw new MemTCustodyError("stale", partitionKey, "Snapshot file changed");
  };
  const digest = previous?.version === version ? previous.digest : fileDigest(path);
  check();
  return { version, digest, check };
}

interface SnapshotRow {
  partition_key: string;
  sensitivity_ceiling: string;
  source_ids_json: string;
  snapshot_name: string;
  identity_sha256: string;
  event_watermark: string;
  taint_state: string;
  updated_at: string;
}

function rowToSnapshotRecord(row: SnapshotRow): MemtSnapshotRecord {
  return Object.freeze({
    partition_key: row.partition_key,
    sensitivity_ceiling: safeSensitivity(row.sensitivity_ceiling),
    source_ids: Object.freeze(parseStringArrayJson(row.source_ids_json)),
    snapshot_name: row.snapshot_name,
    identity_sha256: row.identity_sha256,
    event_watermark: row.event_watermark,
    taint_state: row.taint_state as MemtSnapshotTaintState,
    updated_at: row.updated_at,
  });
}

export interface SnapshotCustodyRegistryOptions {
  readonly db?: Database;
  readonly dbPath?: string;
  readonly vaultPath?: string;
}

export class SnapshotCustodyRegistry {
  private readonly db: Database;
  private readonly ownsDb: boolean;

  constructor(options: SnapshotCustodyRegistryOptions) {
    ({ db: this.db, ownsDb: this.ownsDb } = resolveRegistryDb(options));
  }

  // One file digest, never model bytes, retained only on this registry.
  private lastFile?: { version: string; digest: string };

  /** Only fields actually sent to the model and their provenance count.
   * Using a procedure may change its rank but cannot change its wording. */
  memberDigest(snapshotName: string | null, additional: readonly string[] = []): string {
    return this.members(snapshotName, additional).digest;
  }

  private members(snapshotName: string | null, additional: readonly string[] = []) {
    const hash = new Bun.CryptoHasher("sha256");
    // The partition key is an alias. Only a nonempty, single-domain set
    // of rows in this exact generation can satisfy a domain filter.
    let domain: string | null | undefined;
    const rows = this.db.query<{ domain: string }, [string | null, string]>(
      `SELECT id, domain, scope_key, sensitivity, condition, recommendation, verification,
              outcome, citations_json, created_at
         FROM experiences
        WHERE internalized_in_snapshot = ? OR id IN (SELECT value FROM json_each(?))
        ORDER BY id`,
    );
    for (const row of rows.iterate(snapshotName, JSON.stringify(additional))) {
      if (domain === undefined) domain = row.domain;
      else if (domain !== row.domain) domain = null;
      hash.update(JSON.stringify(row));
      hash.update("\n");
    }
    return { digest: hash.digest("hex"), domain };
  }

  registerSnapshot(input: RegisterSnapshotInput): MemtSnapshotRecord {
    requireNonEmpty(input.partition_key, "partition_key");
    requireSensitivity(input.sensitivity_ceiling, "sensitivity_ceiling");
    requireNonEmpty(input.snapshot_name, "snapshot_name");
    requireNonEmpty(input.identity_sha256, "identity_sha256");

    const dedupedSources = [...new Set(input.source_ids.map((s) => s.trim()).filter((s) => s.length > 0))];
    const taintState: MemtSnapshotTaintState = input.taint_state ?? "clean";
    const updatedAt = input.updated_at ?? new Date().toISOString();

    this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO memt_snapshots (
            partition_key, sensitivity_ceiling, source_ids_json, snapshot_name,
            identity_sha256, event_watermark, taint_state, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(partition_key) DO UPDATE SET
            sensitivity_ceiling = excluded.sensitivity_ceiling,
            source_ids_json = excluded.source_ids_json,
            snapshot_name = excluded.snapshot_name,
            identity_sha256 = excluded.identity_sha256,
            event_watermark = excluded.event_watermark,
            taint_state = excluded.taint_state,
            updated_at = excluded.updated_at`,
        )
        .run(
          input.partition_key, input.sensitivity_ceiling, JSON.stringify(dedupedSources),
          input.snapshot_name, input.identity_sha256, input.event_watermark, taintState, updatedAt,
        );
      this.db.query("DELETE FROM memt_snapshot_sources WHERE partition_key = ?").run(input.partition_key);
      const insertSource = this.db.query(
        "INSERT OR IGNORE INTO memt_snapshot_sources (partition_key, source_id) VALUES (?, ?)",
      );
      for (const sourceId of dedupedSources) {
        for (const variant of normalizeSourceRefVariants(sourceId)) insertSource.run(input.partition_key, variant);
      }
    })();

    return {
      partition_key: input.partition_key,
      sensitivity_ceiling: input.sensitivity_ceiling,
      source_ids: Object.freeze(dedupedSources),
      snapshot_name: input.snapshot_name,
      identity_sha256: input.identity_sha256,
      event_watermark: input.event_watermark,
      taint_state: taintState,
      updated_at: updatedAt,
    };
  }

  private snapshotRow(partitionKey: string): SnapshotRow | null {
    return this.db.query<SnapshotRow, [string]>("SELECT * FROM memt_snapshots WHERE partition_key = ?").get(partitionKey);
  }

  getSnapshot(partitionKey: string): MemtSnapshotRecord | null {
    const row = this.snapshotRow(partitionKey);
    return row === null ? null : rowToSnapshotRecord(row);
  }

  getSnapshotByName(snapshotName: string): MemtSnapshotRecord | null {
    const row = this.db
      .query<SnapshotRow, [string]>("SELECT * FROM memt_snapshots WHERE snapshot_name = ? ORDER BY updated_at DESC LIMIT 1")
      .get(snapshotName);
    return row === null ? null : rowToSnapshotRecord(row);
  }

  listSnapshots(filter: { readonly taintState?: MemtSnapshotTaintState } = {}): MemtSnapshotRecord[] {
    const rows =
      filter.taintState !== undefined
        ? this.db.query<SnapshotRow, [string]>("SELECT * FROM memt_snapshots WHERE taint_state = ? ORDER BY updated_at DESC").all(filter.taintState)
        : this.db.query<SnapshotRow, []>("SELECT * FROM memt_snapshots ORDER BY updated_at DESC").all();
    return rows.map(rowToSnapshotRecord);
  }

  /** Called inside the bank's correction transaction, before changing the row.
   * Keep the old bytes and receipt. Only a verified rows-only generation owned
   * by this domain can safely return its whole batch to the ordinary queue.
   * An alias, a mixed generation or unknown custody keeps its membership. */
  invalidateMember(
    snapshot: string, domain: string, dir: string | undefined, now: string,
    ceiling: MemtSensitivity, allow: EvidenceCheck,
  ): string | null {
    if (!this.db.inTransaction) throw new Error("Member correction requires a transaction");
    const rows = this.db.query<SnapshotRow, [string]>(
      "SELECT * FROM memt_snapshots WHERE snapshot_name = ?",
    ).all(snapshot);
    let release = false;
    if (dir && rows.length === 1 && rows[0]!.partition_key === domain && rows[0]!.taint_state === "clean") {
      try {
        const { record } = this.bindForRecall(domain, dir, ceiling, () => allow, domain);
        // Caller-supplied support can extend the citation union even without
        // a summary. Omit no provenance that the rows cannot reconstruct.
        const unsupported = new Set(record.source_ids);
        const members = this.db.query<{ citations_json: string }, [string]>(
          "SELECT citations_json FROM experiences WHERE internalized_in_snapshot = ?",
        );
        for (const row of members.iterate(snapshot)) {
          for (const source of parseStringArrayJson(row.citations_json)) unsupported.delete(source.trim());
        }
        release = unsupported.size === 0;
      } catch (error) {
        // A missing file, old receipt or denied source must not prevent a
        // local correction. Leave those pointers in custody for inspection.
        if (!(error instanceof MemTCustodyError) && !(error instanceof Error && "path" in error && "errno" in error)) throw error;
      }
    }
    for (const row of rows) {
      if (row.taint_state === "clean" && !this.markStale(row.partition_key, now)) {
        throw new Error("Snapshot invalidation failed");
      }
    }
    if (!release) return snapshot;
    this.db.query("UPDATE experiences SET internalized_in_snapshot = NULL WHERE internalized_in_snapshot = ?").run(snapshot);
    if (this.db.query("SELECT 1 FROM experiences WHERE internalized_in_snapshot = ? LIMIT 1").get(snapshot)) {
      throw new Error("Snapshot membership changed");
    }
    return null;
  }

  markStale(partitionKey: string, now: string = new Date().toISOString()): boolean {
    return (
      this.db
        .query(
          `UPDATE memt_snapshots
           SET taint_state = CASE WHEN taint_state = 'purged_invalidated' THEN 'purged_invalidated' ELSE 'stale' END,
               updated_at = ?
           WHERE partition_key = ?`,
        )
        .run(now, partitionKey).changes > 0
    );
  }

  invalidateForPurgedSources(sourceIds: readonly string[], now: string = new Date().toISOString()): InvalidateSnapshotsResult {
    const targets = expandSourceRefTargets(sourceIds);
    if (targets.length === 0) return { invalidatedPartitions: [], checkedSources: 0 };

    const invalidated = new Set<string>();
    this.db.transaction(() => {
      for (const slice of chunked(targets)) {
        const matched = this.db
          .query<{ partition_key: string }, string[]>(
            `SELECT DISTINCT partition_key FROM memt_snapshot_sources WHERE source_id IN (${sqlPlaceholders(slice.length)})`,
          )
          .all(...slice);
        for (const row of matched) invalidated.add(row.partition_key);
      }
      if (invalidated.size > 0) {
        const update = this.db.query("UPDATE memt_snapshots SET taint_state = 'purged_invalidated', updated_at = ? WHERE partition_key = ?");
        for (const partitionKey of invalidated) update.run(now, partitionKey);
      }
    })();

    return { invalidatedPartitions: [...invalidated].sort(), checkedSources: sourceIds.length };
  }

  assertLoadable(partitionKey: string, options: AssertLoadableOptions = {}): MemtSnapshotRecord {
    function fail(code: MemTCustodyErrorCode, msg: string): never {
      throw new MemTCustodyError(code, partitionKey, msg);
    }
    const row = this.snapshotRow(partitionKey);
    if (row === null) fail("not_found", `MemT snapshot partition '${partitionKey}' is not registered`);
    // A partition only stores a union of citations. It cannot certify that
    // every individual document has its own qualifying live event.
    if (options.allowEvidence && (!options.allowEvidence({ citations: [] }) ||
        !admitsEvidence(options.allowEvidence, row.source_ids_json))) {
      fail("evidence_withheld", "MemT snapshot evidence unavailable");
    }
    const record = rowToSnapshotRecord(row);
    if (record.taint_state === "purged_invalidated") {
      fail("purged_invalidated", `MemT snapshot partition '${partitionKey}' was invalidated by a source purge and cannot be loaded until rebuilt cleanly`);
    }
    if (record.taint_state === "stale" && options.allowStale !== true) {
      fail("stale", `MemT snapshot partition '${partitionKey}' is marked stale`);
    }
    if (options.requiredSensitivityCeiling !== undefined && !withinSensitivityCeiling(record.sensitivity_ceiling, options.requiredSensitivityCeiling)) {
      fail("sensitivity_exceeded", `MemT snapshot partition '${partitionKey}' ceiling '${record.sensitivity_ceiling}' exceeds caller ceiling '${options.requiredSensitivityCeiling}'`);
    }
    if (options.expectedIdentitySha256 !== undefined && record.identity_sha256 !== options.expectedIdentitySha256) {
      fail("identity_mismatch", `MemT snapshot partition '${partitionKey}' identity '${record.identity_sha256}' does not match server identity '${options.expectedIdentitySha256}'`);
    }
    if (options.filePath !== undefined) {
      const validation = validateMemTSnapshotFile(options.filePath);
      if (!validation.ok) {
        fail("invalid_snapshot_file", `MemT snapshot file '${options.filePath}' failed memt-memory-v1 validation: ${validation.errors.join("; ")}`);
      }
    }
    return record;
  }

  /** A snapshot name alone does not pin the file or its provenance. Retain
   * only the binding for this single request, never a permission decision. */
  bindForRecall(partitionKey: string, dir: string, ceiling: MemtSensitivity, fresh: () => EvidenceCheck, requiredDomain?: string) {
    const current = (allowEvidence: EvidenceCheck) => this.assertLoadable(partitionKey, {
      requiredSensitivityCeiling: ceiling, allowEvidence,
    });
    const record = current(fresh());
    const path = join(dir, record.snapshot_name);
    if (basename(path) !== record.snapshot_name) {
      throw new MemTCustodyError("invalid_snapshot_file", partitionKey, "Invalid snapshot name");
    }
    const receiptPath = path + ".proof";
    const receipt = readReceipt(receiptPath);
    const stale = () => new MemTCustodyError("stale", partitionKey, "Snapshot generation cannot be verified");
    if (receipt === null) throw stale();
    const file = bindSnapshotFile(partitionKey, path, record.identity_sha256, this.lastFile);
    this.lastFile = { version: file.version, digest: file.digest };
    const saved = JSON.stringify(record);
    let membersOnly = false;
    let stamp: string | undefined;
    const checkFiles = () => {
      if (readReceipt(receiptPath) !== receipt) throw stale();
      file.check();
    };
    const check = (allowEvidence = fresh()) => {
      const verify = () => {
        if (JSON.stringify(current(allowEvidence)) !== saved) throw stale();
        const now = registryStamp(this.db);
        if (stamp !== now) {
          const members = this.members(record.snapshot_name);
          membersOnly = receipt === receiptFor(record, file.digest, members.digest, true);
          if (!membersOnly && receipt !== receiptFor(record, file.digest, members.digest)) throw stale();
          if (requiredDomain !== undefined && (!membersOnly || members.domain !== requiredDomain)) {
            throw new MemTCustodyError("evidence_withheld", partitionKey, "Snapshot cannot establish the requested domain");
          }
        }
        return now;
      };
      // Never retain proof from a caller-owned transaction that may roll back.
      if (this.db.inTransaction) {
        stamp = undefined;
        verify();
      } else {
        stamp = this.db.transaction(verify).deferred();
      }
      checkFiles();
    };
    check();
    const copyTo = (destination: string) => {
      check();
      if (resolve(destination) === resolve(path)) return;
      const parent = dirname(destination);
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      const tmp = mkdtempSync(join(parent, ".export-"));
      const target = join(tmp, "snapshot");
      try {
        copyFileSync(path, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        chmodSync(target, 0o600);
        if (fileDigest(target) !== file.digest) throw stale();
        check();
        // Destination appears complete or not at all. Never replace a
        // registered generation, a user's file, or another concurrent export.
        linkSync(target, destination);
      } finally { rmSync(tmp, { recursive: true, force: true }); }
    };
    return { record, path, check, checkFiles, copyTo, membersOnly };
  }

  /** The backend never writes a registered path. Each attempt owns a private
   * staging directory, including retries with the same requested filename. */
  stageExport(partitionKey: string, dir: string, name: string) {
    const path = join(dir, name);
    const collision = () => new MemTCustodyError("stale", partitionKey, "Snapshot name is already in use");
    if (!name.trim() || basename(path) !== name) {
      throw new MemTCustodyError("invalid_snapshot_file", partitionKey, "Invalid snapshot name");
    }
    if (this.getSnapshotByName(name) || lstatSync(path, { throwIfNoEntry: false })) throw collision();
    const staging = mkdtempSync(join(dir, ".publish-"));
    const stagedPath = join(staging, name);
    const receiptPath = path + ".proof";
    const stagedProof = stagedPath + ".proof";
    if (lstatSync(receiptPath, { throwIfNoEntry: false })) {
      rmSync(staging, { recursive: true, force: true });
      throw collision();
    }
    const link = (source: string, target: string) => {
      try { linkSync(source, target); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw collision();
        throw error;
      }
    };
    const undoLink = (source: string, target: string) => {
      const file = lstatSync(target, { bigint: true, throwIfNoEntry: false });
      const staged = lstatSync(source, { bigint: true, throwIfNoEntry: false });
      if (file && staged && file.dev === staged.dev && file.ino === staged.ino) unlinkSync(target);
    };
    let linked = false;
    let sealed = false;
    return {
      path, stagedPath,
      validate: (identity: string) => bindSnapshotFile(partitionKey, stagedPath, identity),
      publish: (record: MemtSnapshotRecord, digest: string, members: string, membersOnly = false) => {
        writeFileSync(stagedProof, receiptFor(record, digest, members, membersOnly), { flag: "wx", mode: 0o600 });
        link(stagedPath, path);
        linked = true;
        link(stagedProof, receiptPath);
        sealed = true;
      },
      finish: (committed: boolean) => {
        try {
          if (!committed) {
            if (sealed) undoLink(stagedProof, receiptPath);
            if (linked) undoLink(stagedPath, path);
          }
        } finally { rmSync(staging, { recursive: true, force: true }); }
      },
    };
  }

  deleteSnapshot(partitionKey: string): boolean {
    return this.db.query("DELETE FROM memt_snapshots WHERE partition_key = ?").run(partitionKey).changes > 0;
  }

  countSnapshots(): { total: number; clean: number; stale: number; purgedInvalidated: number } {
    const counts = { clean: 0, stale: 0, purged_invalidated: 0 };
    for (const row of this.db.query<{ taint_state: string; count: number }, []>(
      "SELECT taint_state, COUNT(*) AS count FROM memt_snapshots GROUP BY taint_state",
    ).all()) {
      if (row.taint_state in counts) counts[row.taint_state as keyof typeof counts] = row.count;
    }
    return {
      total: counts.clean + counts.stale + counts.purged_invalidated,
      clean: counts.clean,
      stale: counts.stale,
      purgedInvalidated: counts.purged_invalidated,
    };
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}
