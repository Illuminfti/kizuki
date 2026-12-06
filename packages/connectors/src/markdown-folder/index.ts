import { closeSync, constants, fstatSync } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  EVENT_LIMITS, MAX_CURSOR_BYTES, MAX_SYNC_BATCH_BYTES, MAX_SYNC_BATCH_EVENTS,
  SourceReadError, freezeManifest, isPlainObject, massWithdrawalDetail,
  massWithdrawalHeld, openSourceChild, policyForConnector,
} from "@kizuki/core";
import type {
  CaptureEventInput, Connector, Cursor, HealthReport, Manifest,
  PurgePlan, SecretResolver, SubjectRef, SyncBatch,
} from "@kizuki/core";
import type { ScanCoverage } from "@kizuki/core/world";
import { KizukiError, notSupported } from "../errors";
import { importHealthReport, misconfiguredHealth, summarizeImportErrors } from "../import-report";
import type { ImportRecordError } from "../import-report";
import { EpochReader, pairMoves } from "../mirror";
import type { RecordHistoryReader } from "../mirror";
import { readBoundedFd, readReason } from "../read";
import { coverageRules } from "../source-coverage";
import { sha256Hex } from "../source-id";
import {
  compareStrings, errorMessage, isErrno, isNonNegSafeInt, misconfiguredError,
  parseJsonObjectCursor, requireKnownKeys, requirePathConfig, takeSyncPage, utf8Bytes,
} from "../util";
import { assertOutsideVault, refuseVaultSource } from "../vault-boundary";

export const MARKDOWN_FOLDER_CONNECTOR_ID = "kizuki.markdown-folder" as const;
export const MARKDOWN_CURSOR_SCHEMA = "kizuki.markdown-folder.cursor/v1" as const;
export const DEFAULT_PAGE_SIZE = MAX_SYNC_BATCH_EVENTS;
export const MAX_PAGE_SIZE = 10_000;
export const MAX_DEPTH = 16;
export const MAX_FILES = 50_000;
export const MAX_FILE_BYTES = EVENT_LIMITS.textBytes;
export const MAX_SCAN_ENTRIES = 100_000;
export const MAX_PACK_DECODED_BYTES = MAX_FILES * (256 + 182);

const STABLE_READ_ATTEMPTS = 3;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const SKIP_DIRECTORIES = new Set([".git", ".hg", ".svn", ".kizuki", "node_modules", "vendor", "dist"]);
const CONFIG_KEYS = ["path", "page_size", "exclude"];

export interface MarkdownFolderConfig {
  path: string;
  page_size?: number;
  exclude?: string[];
}

export interface MarkdownFileIdentity {
  sha256: string;
  size: number;
  subject_sha256?: string;
}

export interface MarkdownFolderDeps {
  committedFiles?: () =>
    | ReadonlyArray<readonly [string, MarkdownFileIdentity]>
    | Promise<ReadonlyArray<readonly [string, MarkdownFileIdentity]>>;
  recordHistory?: RecordHistoryReader;
  confirmWithdrawals?: number;
}

interface MarkdownFile {
  content: string | null;
  sha256: string;
  size: number;
  relpath: string;
  mtimeMs: number;
}

type LoadedFile = MarkdownFile & { content: string };

interface RootIdentity {
  realpath: string;
  dev: number;
  ino: number;
}

export interface MarkdownCursor {
  schema: typeof MARKDOWN_CURSOR_SCHEMA;
  connector_id: typeof MARKDOWN_FOLDER_CONNECTOR_ID;
  root: { realpath: string };
  options: { page_size: number; exclude: string[] };
  exhausted: boolean;
  phase: "files" | "tombstones";
  after: string | null;
  files: Array<[string, MarkdownFileIdentity]>;
}

interface ScanResult {
  directories: Array<RootIdentity & { mtimeMs: number; ctimeMs: number }>;
  coverage: ScanCoverage;
  files: MarkdownFile[];
  errors: ImportRecordError[];
  truncated: boolean;
}

const MANIFEST: Manifest = freezeManifest({
  schema: "kizuki.connector/v1",
  connector_id: MARKDOWN_FOLDER_CONNECTOR_ID,
  version: "0.2.0",
  contract_minor: 2,
  implementation: "@kizuki/connectors",
  allowed_egress: [],
  cursor_schema: MARKDOWN_CURSOR_SCHEMA,
  kinds: ["file"],
  capabilities: {
    backfill: true, sync: true, tombstones: true, purge: false, fixture: true,
    sync_from_backfill_before_first_success: true, sync_covers_backfill: true,
  },
  required_secrets: [],
  emits_sensitivity_hint: false,
  ...policyForConnector(MARKDOWN_FOLDER_CONNECTOR_ID),
  auth_modes: ["none"],
});

const parseErr = (detail: string, cause?: unknown): KizukiError =>
  new KizukiError("parse_error", `${MARKDOWN_FOLDER_CONNECTOR_ID}: ${detail}`, cause === undefined ? undefined : { cause });

const recErr = (location: string, code: string, reason: string): ImportRecordError => ({ location, code, reason });

export class MarkdownFolderConnector implements Connector {
  readonly path: string;
  readonly pageSize: number;
  readonly exclude: readonly string[];
  private readonly committedFiles: MarkdownFolderDeps["committedFiles"];
  private readonly recordHistory: MarkdownFolderDeps["recordHistory"];
  private readonly confirmedWithdrawals: number;
  private continuation: { cursor: Cursor; root: RootIdentity; scan: ScanResult } | null = null;

  constructor(config: MarkdownFolderConfig, deps: MarkdownFolderDeps = {}) {
    this.path = requirePathConfig(config, MARKDOWN_FOLDER_CONNECTOR_ID);
    requireKnownKeys(config, MARKDOWN_FOLDER_CONNECTOR_ID, CONFIG_KEYS);
    this.pageSize = parsePageSize(config.page_size);
    this.exclude = parseExclude(config.exclude);
    this.committedFiles = deps.committedFiles;
    this.recordHistory = deps.recordHistory;
    this.confirmedWithdrawals = deps.confirmWithdrawals ?? 0;
  }

  manifest(): Manifest { return MANIFEST; }

  async health(): Promise<HealthReport> {
    const checked_at = new Date().toISOString();
    try {
      const scan = await scanMarkdownFiles(await rootIdentity(this.path), this.exclude);
      return importHealthReport({ checked_at, events: scan.files.length, errors: scan.errors, truncated: scan.truncated });
    } catch (error) {
      return misconfiguredHealth(checked_at, errorMessage(error));
    }
  }

  async connect(_resolve: SecretResolver): Promise<void> {}
  backfill(cursor: Cursor | null): Promise<SyncBatch> { return this.sweep(cursor); }
  sync(cursor: Cursor | null): Promise<SyncBatch> { return this.sweep(cursor); }
  async revoke(): Promise<void> {}
  async purgeSource(_subject_id: string): Promise<PurgePlan> { return notSupported(MARKDOWN_FOLDER_CONNECTOR_ID, "purge"); }

  async fixture(): Promise<CaptureEventInput[]> {
    return [
      fixtureEvent("journal/2026-01-01.md", "A quiet beginning."),
      fixtureEvent("people/ada.md", "# Ada\n\nMet at the library."),
      fixtureEvent("projects/kizuki.md", "# Kizuki\n\nLocal-first memory."),
    ];
  }

  private async sweep(cursor: Cursor | null): Promise<SyncBatch> {
    const root = await rootIdentity(this.path);
    const hostBacked = this.committedFiles !== undefined;
    const previous = cursor === null ? undefined : parseCursor(cursor, root, this, hostBacked);
    const previousFiles = await this.snapshotIdentities(previous);
    const pending = this.continuation;
    this.continuation = null;
    const continuing = pending !== null && pending.cursor === cursor &&
      pending.root.realpath === root.realpath && pending.root.dev === root.dev && pending.root.ino === root.ino &&
      await inventoryDirectoriesUnchanged(root, pending.scan);
    const scan = continuing ? pending.scan : await scanMarkdownFiles(root, this.exclude);
    const observedAt = new Date().toISOString();
    const current = new Map(scan.files.map((file) => [file.relpath, file] as const));
    const scanErrors = [...scan.errors];
    const emitPageSize = Math.min(this.pageSize, MAX_SYNC_BATCH_EVENTS);

    const finish = (batch: SyncBatch): SyncBatch => {
      if (batch.has_more === true && batch.cursor !== null) {
        if (!continuing) for (const file of scan.files) file.content = null;
        this.continuation = { cursor: batch.cursor, root, scan };
      }
      return batch;
    };

    const changed = scan.files.filter((file) => {
      const prior = previousFiles.get(file.relpath);
      return !(prior !== undefined && prior.sha256 === file.sha256 && prior.size === file.size);
    });

    const absent = previous !== undefined && !scan.truncated
      ? [...previousFiles.keys()].sort(compareStrings).filter((rel) =>
          !current.has(rel) && !hiddenByScanError(rel, scanErrors.map((e) => e.location)))
      : [];

    const moves = pairMoves(
      changed.filter((f) => !previousFiles.has(f.relpath)).map((f) => ({ relpath: f.relpath, hash: f.sha256, size: f.size })),
      absent.flatMap((relpath) => {
        const id = previousFiles.get(relpath);
        return id === undefined ? [] : [{ relpath, hash: id.sha256 }];
      }),
    );
    const movedAway = new Set(moves.values());
    const withdrawn = absent.filter((relpath) => !movedAway.has(relpath));
    const held = previous !== undefined && massWithdrawalHeld(withdrawn.length, previousFiles.size, this.confirmedWithdrawals);
    const tombstones = held ? [] : withdrawn.map((relpath) => tombstone(relpath, observedAt, previousFiles.get(relpath)?.subject_sha256));

    const coverage = (pendingCount: number): ScanCoverage => ({ ...scan.coverage, failed: scanErrors.length, pending: pendingCount });
    const epochs = new EpochReader(this.recordHistory);
    const changedNames = changed.map((file) => file.relpath);
    const filePage: CaptureEventInput[] = [];
    const emitted = new Map<string, LoadedFile>();
    let encoded = 2;
    let index = 0;

    for (; index < changed.length && filePage.length < emitPageSize; index += 1) {
      const target = changed[index]!;
      const file = await this.loadFile(root, target, scanErrors);
      if (file === null || file.sha256 !== target.sha256 || file.size !== target.size) {
        if (file !== null) scanErrors.push(recErr(file.relpath, "unstable", "file changed during the capture drain"));
        if (continuing) {
          return { events: [], cursor, status: "unavailable", detail: "source_changed_during_pass", coverage: coverage(changed.length) };
        }
        continue;
      }
      const movedFrom = moves.get(file.relpath);
      const prior = previousFiles.get(movedFrom ?? file.relpath);
      const epoch = await epochs.of(changedNames, index, (rel) => previousFiles.has(rel));
      const subject = prior?.subject_sha256 ?? (movedFrom === undefined ? epochs.subjectOf(file.relpath) : sha256Hex(movedFrom));
      const event = fileEvent(file, observedAt, epoch, movedFrom, subject);
      const extra = utf8Bytes(JSON.stringify(event));
      if (extra + 2 > MAX_SYNC_BATCH_BYTES) {
        scanErrors.push(recErr(file.relpath, "too_large", "encoded event exceeds the sync batch bound"));
        continue;
      }
      if (filePage.length > 0 && encoded + extra + 1 > MAX_SYNC_BATCH_BYTES) break;
      filePage.push(event);
      emitted.set(file.relpath, file);
      encoded += extra + (filePage.length === 1 ? 0 : 1);
    }

    const filesDone = index >= changed.length;
    const pendingRefusal = scanErrors.length > 0 || scan.truncated;
    const processed = new Map(previousFiles);
    for (const event of filePage) {
      const file = emitted.get(event.source_record_id);
      if (file !== undefined) {
        const subjectSha = event.metadata["subject_sha256"];
        processed.set(event.source_record_id, {
          sha256: file.sha256,
          size: file.size,
          ...(typeof subjectSha === "string" ? { subject_sha256: subjectSha } : {}),
        });
      }
      const movedFrom = moves.get(event.source_record_id);
      if (movedFrom !== undefined) processed.delete(movedFrom);
    }

    const mint = (exhausted: boolean, phase: "files" | "tombstones", after: string | null): Cursor | undefined => {
      const header = {
        schema: MARKDOWN_CURSOR_SCHEMA,
        connector_id: MARKDOWN_FOLDER_CONNECTOR_ID,
        root: { realpath: root.realpath },
        options: { page_size: this.pageSize, exclude: [...this.exclude] },
        exhausted,
        phase,
        after,
      };
      const next = hostBacked
        ? JSON.stringify({ ...header, committed_identities: true })
        : encodeCursor({ ...header, files: sortedPairs(processed) });
      return utf8Bytes(next) > MAX_CURSOR_BYTES ? undefined : next;
    };

    const partialDetail = (errs: readonly ImportRecordError[]): string =>
      `partial_import: ${summarizeImportErrors(errs)}${scan.truncated ? "; scan truncated" : ""}`;

    const overflow = (): SyncBatch => ({
      coverage: coverage(changed.length + tombstones.length),
      events: [],
      cursor,
      status: "unavailable",
      detail: partialDetail([...scanErrors, recErr(".", "cursor_limit", "snapshot exceeds the resume cursor bound")]),
    });

    if (!filesDone) {
      const next = mint(false, "files", filePage[filePage.length - 1]?.source_record_id ?? null);
      return next === undefined
        ? overflow()
        : finish({ events: filePage, cursor: next, has_more: true, coverage: coverage(changed.length - index + tombstones.length) });
    }

    if (filePage.length > 0) {
      const noTombstones = tombstones.length === 0 && !held;
      const next = mint(noTombstones && !scan.truncated, noTombstones ? "files" : "tombstones", null);
      return next === undefined
        ? overflow()
        : finish({
            events: filePage, cursor: next,
            has_more: !noTombstones || pendingRefusal,
            coverage: coverage(tombstones.length + (held ? withdrawn.length : 0)),
          });
    }

    if (held) {
      return {
        events: [], cursor, status: "unavailable",
        detail: massWithdrawalDetail(withdrawn.length, previousFiles.size),
        coverage: coverage(withdrawn.length),
      };
    }

    if (tombstones.length === 0) {
      if (pendingRefusal) {
        return { events: [], cursor, status: "unavailable", coverage: coverage(0), detail: partialDetail(scanErrors) };
      }
      const next = mint(!scan.truncated, "files", null);
      return next === undefined ? overflow() : { events: [], cursor: next, has_more: false, coverage: coverage(0) };
    }

    const { page: tombstonePage, next: tombstoneNext } = takeSyncPage(tombstones, { maxEvents: emitPageSize });
    const tombstoneRestLen = tombstones.length - tombstoneNext;
    for (const event of tombstonePage) processed.delete(event.source_record_id);
    const exhausted = tombstoneRestLen === 0 && !scan.truncated;
    if (exhausted) {
      for (const file of scan.files) {
        processed.set(file.relpath, { ...processed.get(file.relpath), sha256: file.sha256, size: file.size });
      }
    }
    const next = mint(exhausted, exhausted ? "files" : "tombstones", exhausted ? null : (tombstonePage[tombstonePage.length - 1]?.source_record_id ?? null));
    return next === undefined
      ? overflow()
      : finish({ events: tombstonePage, cursor: next, has_more: !exhausted || pendingRefusal, coverage: coverage(tombstoneRestLen) });
  }

  private async loadFile(root: RootIdentity, file: MarkdownFile, errors: ImportRecordError[]): Promise<LoadedFile | null> {
    if (file.content !== null) return { ...file, content: file.content };
    const read = await readMarkdownAt(root, file.relpath);
    if ("error" in read) {
      errors.push(read.error);
      return null;
    }
    return { ...read.file, content: read.file.content ?? "" };
  }

  private async snapshotIdentities(previous: MarkdownCursor | undefined): Promise<Map<string, MarkdownFileIdentity>> {
    if (previous === undefined) return new Map();
    if (this.committedFiles === undefined) return new Map(previous.files);
    return new Map(parseCommittedIdentities(await this.committedFiles()));
  }
}

export function createMarkdownFolderConnector(config: MarkdownFolderConfig, deps: MarkdownFolderDeps = {}): MarkdownFolderConnector {
  return new MarkdownFolderConnector(config, deps);
}

function parsePageSize(value: unknown): number {
  if (value === undefined) return DEFAULT_PAGE_SIZE;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_PAGE_SIZE) {
    throw misconfiguredError(MARKDOWN_FOLDER_CONNECTOR_ID, `page_size must be an integer from 1 to ${MAX_PAGE_SIZE}`);
  }
  return value;
}

function parseExclude(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string" && entry.length > 0)) {
    throw misconfiguredError(MARKDOWN_FOLDER_CONNECTOR_ID, "exclude must be an array of non-empty strings");
  }
  return [...value].sort(compareStrings);
}

async function rootIdentity(root: string): Promise<RootIdentity> {
  let resolved: string;
  try {
    resolved = await realpath(root);
  } catch (error) {
    throw misconfiguredError(MARKDOWN_FOLDER_CONNECTOR_ID, "cannot access configured root", error);
  }
  const info = await lstat(resolved);
  if (!info.isDirectory()) throw misconfiguredError(MARKDOWN_FOLDER_CONNECTOR_ID, "path is not a directory");
  await assertOutsideVault(resolved);
  return { realpath: resolved, dev: info.dev, ino: info.ino };
}

function underPinnedRoot(root: string, resolved: string): boolean {
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return resolved === root || resolved.startsWith(prefix);
}

async function classifyReplacedDirectory(directory: string): Promise<void> {
  try {
    await assertOutsideVault(await realpath(directory));
  } catch (error) {
    if (error instanceof KizukiError) throw error;
  }
}

async function openPinnedDirectory(parent: RootIdentity): Promise<FileHandle> {
  const directory = await open(parent.realpath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = await directory.stat();
    if (!info.isDirectory() || info.dev !== parent.dev || info.ino !== parent.ino) {
      throw Object.assign(new Error("the listed directory was replaced while it was read"), { code: "ELOOP" });
    }
    return directory;
  } catch (error) {
    await directory.close().catch(() => undefined);
    throw error;
  }
}

type DescentResult =
  | { kind: "directory"; realpath: string; dev: number; ino: number; mtimeMs: number; ctimeMs: number }
  | { kind: "symlink" }
  | { kind: "unreadable"; reason: string };

async function pinnedDescent(root: string, directory: string): Promise<DescentResult> {
  let info;
  try {
    info = await lstat(directory);
  } catch (error) {
    return { kind: "unreadable", reason: readReason(error) };
  }
  if (info.isSymbolicLink()) {
    try {
      await assertOutsideVault(await realpath(directory));
    } catch (error) {
      if (error instanceof KizukiError) throw error;
    }
    return { kind: "symlink" };
  }
  if (!info.isDirectory()) return { kind: "unreadable", reason: "path is not a directory" };
  let resolved: string;
  try {
    resolved = await realpath(directory);
  } catch (error) {
    return { kind: "unreadable", reason: readReason(error) };
  }
  if (!underPinnedRoot(root, resolved)) {
    await assertOutsideVault(resolved);
    return { kind: "symlink" };
  }
  return { kind: "directory", realpath: resolved, dev: info.dev, ino: info.ino, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs };
}

const descentError = (location: string, descent: Exclude<DescentResult, { kind: "directory" }>): ImportRecordError =>
  descent.kind === "symlink" ? recErr(location, "symlink", "symlink skipped") : recErr(location, "unreadable", descent.reason);

async function inventoryDirectoriesUnchanged(root: RootIdentity, scan: ScanResult): Promise<boolean> {
  for (const prev of scan.directories) {
    const cur = await pinnedDescent(root.realpath, prev.realpath);
    if (cur.kind !== "directory" || cur.dev !== prev.dev || cur.ino !== prev.ino || cur.mtimeMs !== prev.mtimeMs || cur.ctimeMs !== prev.ctimeMs) {
      return false;
    }
  }
  return true;
}

async function scanMarkdownFiles(root: RootIdentity, exclude: readonly string[]): Promise<ScanResult> {
  const files: MarkdownFile[] = [];
  const directories: ScanResult["directories"] = [];
  const errors: ImportRecordError[] = [];
  const exclusions: string[] = [];
  let truncated = false;
  let considered = 0;
  let scanned = 0;

  const walk = async (directory: string, depth: number): Promise<void> => {
    if (truncated) return;
    const loc = relpathOf(root.realpath, directory) || ".";
    if (depth > MAX_DEPTH) {
      errors.push(recErr(relpathOf(root.realpath, directory), "depth", "directory exceeds the scan depth limit"));
      return;
    }
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      errors.push(recErr(loc, "unreadable", readReason(error)));
      return;
    }
    if (entries.some((entry) => entry.name === ".kizuki")) refuseVaultSource();
    const descent = await pinnedDescent(root.realpath, directory);
    if (descent.kind !== "directory") {
      errors.push(descentError(loc, descent));
      return;
    }
    if (depth === 0 && (descent.dev !== root.dev || descent.ino !== root.ino)) {
      await classifyReplacedDirectory(descent.realpath);
      errors.push(recErr(".", "unreadable", "root was replaced while it was read"));
      return;
    }
    directories.push(descent);
    let parent: FileHandle;
    try {
      parent = await openPinnedDirectory(descent);
    } catch (error) {
      await classifyReplacedDirectory(descent.realpath);
      errors.push(recErr(loc, "unreadable", readReason(error)));
      return;
    }
    try {
      entries.sort((left, right) => compareStrings(left.name, right.name));
      for (const entry of entries) {
        if (truncated) return;
        if (++considered > MAX_SCAN_ENTRIES) {
          truncated = true;
          errors.push(recErr(relpathOf(root.realpath, descent.realpath) || ".", "scan_limit", "scan exceeded the entry bound"));
          return;
        }
        if (entry.name.startsWith(".") || SKIP_DIRECTORIES.has(entry.name) || exclude.includes(entry.name)) {
          exclusions.push(entry.name.startsWith(".") ? "dot_entries" : SKIP_DIRECTORIES.has(entry.name) ? `default:${entry.name}` : `exclude:${entry.name}`);
          continue;
        }
        const absolute = path.join(descent.realpath, entry.name);
        const relpath = relpathOf(root.realpath, absolute);
        let info;
        try {
          info = await lstat(absolute);
        } catch (error) {
          errors.push(recErr(relpath, "unreadable", readReason(error)));
          continue;
        }
        if (info.isSymbolicLink()) {
          errors.push(recErr(relpath, "symlink", "symlink skipped"));
          continue;
        }
        if (info.isDirectory()) {
          await walk(absolute, depth + 1);
          continue;
        }
        if (!info.isFile() || !/\.(?:md|markdown)$/i.test(entry.name)) continue;
        if (files.length >= MAX_FILES) {
          truncated = true;
          errors.push(recErr(relpath, "file_limit", "scan exceeded the file bound"));
          return;
        }
        scanned += 1;
        const read = await readStableMarkdown(parent.fd, entry.name, relpath);
        if ("error" in read) errors.push(read.error);
        else files.push(read.file);
      }
    } finally {
      await parent.close().catch(() => undefined);
    }
  };

  await walk(root.realpath, 0);
  await assertOutsideVault(root.realpath);
  files.sort((left, right) => compareStrings(left.relpath, right.relpath));
  const excluded = coverageRules(exclusions);
  for (const rule of coverageRules([...exclude.map((n) => `exclude:${n}`), "dot_entries", ...[...SKIP_DIRECTORIES].map((n) => `default:${n}`)])) {
    if (!excluded.some((entry) => entry.rule === rule.rule) && excluded.length < 512) excluded.push({ rule: rule.rule, count: 0 });
  }
  excluded.sort((a, b) => compareStrings(a.rule, b.rule));
  return {
    directories, files, errors, truncated,
    coverage: { scanned, excluded, failed: errors.length, pending: 0, truncated, content_exclusions: ["attachments and non-Markdown content are not captured"] },
  };
}

async function readStableMarkdown(
  parentFd: number,
  name: string,
  relpath: string,
): Promise<{ file: MarkdownFile } | { error: ImportRecordError }> {
  for (let attempt = 0; attempt < STABLE_READ_ATTEMPTS; attempt += 1) {
    let fd: number | undefined;
    try {
      fd = openSourceChild(parentFd, name);
      const before = fstatSync(fd);
      if (!before.isFile()) return { error: recErr(relpath, "not_file", "path is not a regular file") };
      if (before.size > MAX_FILE_BYTES) return { error: recErr(relpath, "too_large", "file exceeds the per-file byte bound") };
      const bytes = readBoundedFd(fd, MAX_FILE_BYTES, MARKDOWN_FOLDER_CONNECTOR_ID, "file", before.size);
      const after = fstatSync(fd);
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ino !== before.ino) continue;
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        return { error: recErr(relpath, "not_utf8", "file is not valid UTF-8") };
      }
      return {
        file: {
          content: text.startsWith("\uFEFF") ? text.slice(1) : text,
          sha256: sha256Hex(bytes),
          size: bytes.byteLength,
          relpath,
          mtimeMs: after.mtimeMs,
        },
      };
    } catch (error) {
      if (error instanceof KizukiError) throw error;
      if ((error instanceof SourceReadError && error.reason === "symlink") || isErrno(error, "ELOOP") || isErrno(error, "ENOTDIR")) {
        return { error: recErr(relpath, "symlink", "symlink skipped") };
      }
      return { error: recErr(relpath, "unreadable", error instanceof SourceReadError ? error.reason : readReason(error)) };
    } finally {
      if (fd !== undefined) try { closeSync(fd); } catch { /* Already closed. */ }
    }
  }
  return { error: recErr(relpath, "unstable", "file changed while it was read") };
}

async function readMarkdownAt(root: RootIdentity, relpath: string): Promise<{ file: MarkdownFile } | { error: ImportRecordError }> {
  const absolute = path.join(root.realpath, ...relpath.split("/"));
  const descent = await pinnedDescent(root.realpath, path.dirname(absolute));
  if (descent.kind !== "directory") return { error: descentError(relpath, descent) };
  let parent: FileHandle;
  try {
    parent = await openPinnedDirectory(descent);
  } catch (error) {
    await classifyReplacedDirectory(descent.realpath);
    return { error: recErr(relpath, "unreadable", readReason(error)) };
  }
  try {
    return await readStableMarkdown(parent.fd, path.basename(absolute), relpath);
  } finally {
    await parent.close().catch(() => undefined);
  }
}

const relpathOf = (root: string, absolute: string): string => path.relative(root, absolute).split(path.sep).join("/");

function hiddenByScanError(relpath: string, failed: readonly string[]): boolean {
  return failed.some((loc) => loc === "." || loc === relpath || (loc.length > 0 && relpath.startsWith(`${loc}/`)));
}

function documentSubject(relpath: string, digest = sha256Hex(relpath)): SubjectRef {
  return { subject_id: `markdown-folder:${digest}`, role: "about", display_name: path.basename(relpath) };
}

function fileEvent(
  file: LoadedFile,
  observedAt: string,
  epoch: number,
  movedFrom?: string,
  subjectSha256?: string,
): CaptureEventInput {
  const doc = documentSubject(file.relpath, subjectSha256);
  return {
    schema: "kizuki.event/v1",
    connector_id: MARKDOWN_FOLDER_CONNECTOR_ID,
    source_record_id: file.relpath,
    kind: "file",
    occurred_at: new Date(file.mtimeMs).toISOString(),
    observed_at: observedAt,
    text: file.content,
    subjects: [doc, { subject_id: `artifact:sha256:${file.sha256}`, role: "about" }],
    deleted: false,
    attachments: [],
    metadata: {
      relpath: file.relpath,
      size: file.size,
      sha256: file.sha256,
      artifact: { sha256: file.sha256, mediaType: "text/markdown", byteLength: file.size, versionOf: doc.subject_id, original: "external" },
      ...(epoch > 0 ? { revision_epoch: epoch } : {}),
      ...(movedFrom === undefined ? {} : { moved_from: movedFrom }),
      ...(subjectSha256 === undefined ? {} : { subject_sha256: subjectSha256 }),
    },
  };
}

function tombstone(relpath: string, observedAt: string, subjectSha256?: string): CaptureEventInput {
  return {
    schema: "kizuki.event/v1",
    connector_id: MARKDOWN_FOLDER_CONNECTOR_ID,
    source_record_id: relpath,
    kind: "file",
    occurred_at: observedAt,
    observed_at: observedAt,
    text: "",
    subjects: [documentSubject(relpath, subjectSha256)],
    deleted: true,
    attachments: [],
    metadata: { relpath, snapshot: "absent" },
  };
}

function fixtureEvent(relpath: string, text: string): CaptureEventInput {
  return fileEvent(
    { relpath, content: text, sha256: sha256Hex(text), size: Buffer.byteLength(text), mtimeMs: Date.parse("2026-01-01T00:00:00.000Z") },
    "2026-01-01T00:00:00.000Z",
    0,
  );
}

function encodeCursor(cursor: MarkdownCursor): Cursor {
  const plain = JSON.stringify(cursor);
  if (utf8Bytes(plain) <= MAX_CURSOR_BYTES) return plain;
  const { files, ...header } = cursor;
  const identityJson = Buffer.from(JSON.stringify(files));
  if (identityJson.byteLength > MAX_PACK_DECODED_BYTES) return plain;
  return JSON.stringify({ ...header, pack: Buffer.from(gzipSync(identityJson)).toString("base64") });
}

function parseCursor(
  cursor: Cursor,
  root: RootIdentity,
  connector: MarkdownFolderConnector,
  committedReader: boolean,
): MarkdownCursor {
  const parsed = parseJsonObjectCursor(
    cursor,
    MARKDOWN_FOLDER_CONNECTOR_ID,
    `${MARKDOWN_FOLDER_CONNECTOR_ID}: malformed cursor`,
    `${MARKDOWN_FOLDER_CONNECTOR_ID}: invalid cursor snapshot`,
  );
  if (
    parsed["schema"] !== MARKDOWN_CURSOR_SCHEMA ||
    parsed["connector_id"] !== MARKDOWN_FOLDER_CONNECTOR_ID ||
    typeof parsed["exhausted"] !== "boolean" ||
    (parsed["phase"] !== "files" && parsed["phase"] !== "tombstones") ||
    !(parsed["after"] === null || typeof parsed["after"] === "string") ||
    !isPlainObject(parsed["root"]) ||
    typeof parsed["root"]["realpath"] !== "string" ||
    !isPlainObject(parsed["options"]) ||
    typeof parsed["options"]["page_size"] !== "number" ||
    !Array.isArray(parsed["options"]["exclude"])
  ) {
    throw parseErr("invalid cursor snapshot");
  }
  const packed = parsed["pack"];
  const hasPack = typeof packed === "string";
  const hasFiles = Array.isArray(parsed["files"]);
  const committed = parsed["committed_identities"] === true;
  if (Object.hasOwn(parsed, "committed_identities") && !committed) throw parseErr("invalid cursor snapshot");
  if (committed) {
    if (hasPack || hasFiles || Object.hasOwn(parsed, "files") || Object.hasOwn(parsed, "pack")) {
      throw parseErr("invalid cursor snapshot");
    }
    if (!committedReader) throw parseErr("committed identities required");
  } else if (hasPack === hasFiles) {
    throw parseErr("invalid cursor snapshot");
  }
  if (!committed && parsed["root"]["realpath"] !== root.realpath) {
    throw parseErr("cursor does not belong to this root");
  }
  if (JSON.stringify(parsed["options"]["exclude"]) !== JSON.stringify([...connector.exclude])) {
    throw parseErr("cursor does not match this configuration");
  }
  return {
    schema: MARKDOWN_CURSOR_SCHEMA,
    connector_id: MARKDOWN_FOLDER_CONNECTOR_ID,
    root: { realpath: parsed["root"]["realpath"] },
    options: { page_size: parsed["options"]["page_size"], exclude: parsed["options"]["exclude"].map(String) },
    exhausted: parsed["exhausted"],
    phase: parsed["phase"],
    after: parsed["after"],
    files: committed ? [] : typeof packed === "string" ? parsePackedFiles(packed) : parseFilePairs(parsed["files"]),
  };
}

const sortedPairs = (files: Map<string, MarkdownFileIdentity>): Array<[string, MarkdownFileIdentity]> =>
  [...files.entries()].sort(([a], [b]) => compareStrings(a, b));

function parseCommittedIdentities(value: unknown): Array<[string, MarkdownFileIdentity]> {
  try {
    return parseFilePairs(value);
  } catch (error) {
    if (error instanceof KizukiError) throw parseErr("invalid committed identities", error);
    throw error;
  }
}

function parsePackedFiles(pack: string): Array<[string, MarkdownFileIdentity]> {
  let unpacked: unknown;
  try {
    unpacked = JSON.parse(Buffer.from(gunzipSync(Buffer.from(pack, "base64"), { maxOutputLength: MAX_PACK_DECODED_BYTES })).toString("utf8")) as unknown;
  } catch (error) {
    throw parseErr("malformed cursor pack", error);
  }
  return parseFilePairs(unpacked);
}

function parseFilePairs(value: unknown): Array<[string, MarkdownFileIdentity]> {
  if (!Array.isArray(value) || value.length > MAX_FILES) throw parseErr("invalid cursor file identity");
  const files: Array<[string, MarkdownFileIdentity]> = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2 || !isPlainObject(entry[1])) throw parseErr("invalid cursor file identity");
    const [relpath, meta] = entry;
    const sha256 = meta["sha256"];
    const size = meta["size"];
    const subject = meta["subject_sha256"];
    if (
      typeof relpath !== "string" || relpath.length === 0 ||
      utf8Bytes(relpath) > EVENT_LIMITS.sourceRecordIdBytes || seen.has(relpath) ||
      typeof sha256 !== "string" || !SHA256_HEX.test(sha256) ||
      !isNonNegSafeInt(size) || size > MAX_FILE_BYTES ||
      (subject !== undefined && (typeof subject !== "string" || !SHA256_HEX.test(subject)))
    ) {
      throw parseErr("invalid cursor file identity");
    }
    seen.add(relpath);
    files.push([relpath, { sha256, size, ...(typeof subject === "string" ? { subject_sha256: subject } : {}) }]);
  }
  return files;
}
