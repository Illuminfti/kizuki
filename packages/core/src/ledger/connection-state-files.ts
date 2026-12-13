import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
  type BigIntStats,
} from "node:fs";
import { dirname, join, parse, relative, resolve, sep } from "node:path";
import { LedgerError } from "./connections";
import { isUlid, ULID_PATTERN } from "../util/ulid";

export const MAX_CONNECTION_STATE_BYTES = 1024 * 1024;
export const MAX_JOURNAL_BYTES = 16 * 1024;

type ChunkWriter = (
  fd: number,
  bytes: Uint8Array,
  offset: number,
  length: number,
) => number;

const writeChunk: ChunkWriter = (fd, bytes, offset, length) =>
  writeSync(fd, bytes, offset, length);

const STAGING_NAME = new RegExp(
  `^${ULID_PATTERN}\\.state\\.${ULID_PATTERN}\\.tmp$`,
);
const JOURNAL_NAME = new RegExp(
  `^(${ULID_PATTERN})\\.state\\.${ULID_PATTERN}\\.journal$`,
);
/**
 * Conservatively retain recent staging debris. Age never proves that a writer
 * is dead: ConnectionStateStore must hold the operation's kernel lease before
 * invoking this sweep, so an active sign-in is excluded regardless of age.
 */
const ABANDONED_STAGING_MS = 1_800_000;

export function isCoreUlid(value: string): boolean {
  return isUlid(value);
}

/** Source key a swap journal filename locks, or null when it cannot bind one. */
export function journalSourceKey(name: string): string | null {
  return JOURNAL_NAME.exec(name)?.[1] ?? null;
}

/** Journal witnesses for this source in the store or its quarantine. */
export function sourceJournalNames(directory: string, sourceKey: string): string[] {
  const prefix = `${sourceKey}.state.`;
  const match = (name: string): boolean =>
    name.startsWith(prefix) && name.endsWith(".journal");
  const found = readdirSync(directory).filter(match);
  const quarantine = join(directory, "quarantine");
  if (existsSync(quarantine)) {
    found.push(...readdirSync(quarantine).filter(match));
  }
  return found;
}

export function stateRefFor(sourceKey: string): string {
  return `file:connections/${sourceKey}.state`;
}

export function connectionStatePath(directory: string, ref: string): string {
  if (!ref.startsWith("file:connections/") || !ref.endsWith(".state")) {
    throw new LedgerError("connection state ref is invalid");
  }
  const path = resolve(dirname(directory), ref.slice("file:".length));
  if (dirname(path) !== resolve(directory) || relative(directory, path).startsWith("..")) {
    throw new LedgerError("connection state ref escapes the store");
  }
  return path;
}

const NON_REGULAR_STATE_FILE_ERRNOS = new Set([
  "ELOOP",
  "ENXIO",
  "EOPNOTSUPP",
  "EISDIR",
  "ENOTDIR",
]);

function mapStateFileError(error: unknown): LedgerError {
  if (error instanceof LedgerError) {
    return error;
  }
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  if (code !== undefined && NON_REGULAR_STATE_FILE_ERRNOS.has(code)) {
    return new LedgerError("connection state is not a regular file");
  }
  if (code === "ENOENT") {
    return new LedgerError("connection state is missing");
  }
  return new LedgerError("connection state is unreadable");
}

const MAX_SYMLINK_HOPS = 40;

interface RawPathParts {
  root: string;
  segments: string[];
  trailingSep: boolean;
}

interface ParentWalkState {
  hops: number;
  touchedOutsideStore: boolean;
  enteredStore: boolean;
}

function isContainedIn(candidate: string, root: string): boolean {
  if (candidate === root) {
    return true;
  }
  const prefix = root.endsWith(sep) ? root : root + sep;
  return candidate.startsWith(prefix);
}

function joinChild(parent: string, segment: string): string {
  return parent.endsWith(sep) ? `${parent}${segment}` : `${parent}${sep}${segment}`;
}

function splitRawPath(rawPath: string): RawPathParts {
  const isWin32 = sep === "\\";
  const root = isWin32 ? parse(rawPath).root : rawPath.startsWith("/") ? "/" : "";
  const rest = rawPath.slice(root.length);
  const trailingSep =
    rawPath.length > root.length &&
    (rawPath.endsWith("/") || (isWin32 && rawPath.endsWith("\\")));
  const rawSegments = isWin32 ? rest.split(/[\\/]+/) : rest.split("/");
  const segments = rawSegments.filter((segment) => segment.length > 0);
  return { root, segments, trailingSep };
}

function escapesViaRemainingSegments(
  start: string,
  remaining: readonly string[],
  realDir: string,
): boolean {
  let cursor = start;
  for (const segment of remaining) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      cursor = dirname(cursor);
      if (!isContainedIn(cursor, realDir)) {
        return true;
      }
      continue;
    }
    cursor = joinChild(cursor, segment);
  }
  return !isContainedIn(cursor, realDir);
}

function resolveDirectoryLeftToRight(
  startDir: string,
  segments: readonly string[],
  realDir: string,
  state: ParentWalkState,
  fromStoreSymlink: boolean,
  outerRemaining: readonly string[],
): string {
  let current = startDir;
  if (isContainedIn(current, realDir)) {
    state.enteredStore = true;
  }
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      current = dirname(current);
      if (state.enteredStore && !isContainedIn(current, realDir)) {
        throw new LedgerError("connection state ref escapes the store");
      }
      continue;
    }
    const next = joinChild(current, segment);
    const remaining =
      i + 1 < segments.length
        ? [...segments.slice(i + 1), ...outerRemaining]
        : outerRemaining;
    let stats: BigIntStats;
    try {
      stats = lstatSync(next, { bigint: true });
    } catch (error) {
      if (
        state.touchedOutsideStore ||
        !isContainedIn(next, realDir) ||
        escapesViaRemainingSegments(next, remaining, realDir)
      ) {
        throw new LedgerError("connection state ref escapes the store");
      }
      throw mapStateFileError(error);
    }
    if (stats.isSymbolicLink()) {
      const linkInsideStore = isContainedIn(next, realDir);
      const prevTouchedOutside = state.touchedOutsideStore;
      if (fromStoreSymlink && !linkInsideStore) {
        state.touchedOutsideStore = true;
      }
      state.hops += 1;
      if (state.hops > MAX_SYMLINK_HOPS) {
        if (!linkInsideStore || state.touchedOutsideStore) {
          throw new LedgerError("connection state ref escapes the store");
        }
        throw new LedgerError("connection state is not a regular file");
      }
      let linkTarget: string;
      try {
        linkTarget = readlinkSync(next);
      } catch (error) {
        if (
          state.touchedOutsideStore ||
          !linkInsideStore ||
          escapesViaRemainingSegments(next, remaining, realDir)
        ) {
          throw new LedgerError("connection state ref escapes the store");
        }
        throw mapStateFileError(error);
      }
      if (linkTarget.length === 0) {
        if (state.touchedOutsideStore || !linkInsideStore) {
          throw new LedgerError("connection state ref escapes the store");
        }
        throw new LedgerError("connection state is not a regular file");
      }
      const targetParts = splitRawPath(linkTarget);
      const targetStart = targetParts.root !== "" ? targetParts.root : current;
      const resolvedTarget = resolveDirectoryLeftToRight(
        targetStart,
        targetParts.segments,
        realDir,
        state,
        fromStoreSymlink || linkInsideStore,
        remaining,
      );
      if (
        fromStoreSymlink &&
        !linkInsideStore &&
        resolvedTarget !== realDir &&
        isContainedIn(realDir, resolvedTarget)
      ) {
        state.touchedOutsideStore = prevTouchedOutside;
      }
      if (
        linkInsideStore &&
        (state.touchedOutsideStore || !isContainedIn(resolvedTarget, realDir))
      ) {
        throw new LedgerError("connection state ref escapes the store");
      }
      current = resolvedTarget;
      if (isContainedIn(current, realDir)) {
        state.enteredStore = true;
      }
      continue;
    }
    if (!stats.isDirectory()) {
      if (
        state.touchedOutsideStore ||
        !isContainedIn(next, realDir) ||
        escapesViaRemainingSegments(next, remaining, realDir)
      ) {
        throw new LedgerError("connection state ref escapes the store");
      }
      throw new LedgerError("connection state is not a regular file");
    }
    if (
      fromStoreSymlink &&
      !isContainedIn(next, realDir) &&
      !isContainedIn(realDir, next)
    ) {
      state.touchedOutsideStore = true;
    }
    current = next;
    if (isContainedIn(current, realDir)) {
      state.enteredStore = true;
    }
  }
  return current;
}

function resolveContainedStateTarget(path: string, directory: string): string {
  let realDir: string;
  try {
    realDir = realpathSync(directory);
  } catch (error) {
    throw mapStateFileError(error);
  }
  if (path.length === 0) {
    throw new LedgerError("connection state is missing");
  }
  if (path.includes("\0")) {
    throw new LedgerError("connection state is unreadable");
  }
  const parts = splitRawPath(path);
  let startDir: string;
  if (parts.root !== "") {
    startDir = parts.root;
  } else {
    try {
      startDir = realpathSync(process.cwd());
    } catch (error) {
      throw mapStateFileError(error);
    }
  }
  const state: ParentWalkState = {
    hops: 0,
    touchedOutsideStore: false,
    enteredStore: false,
  };
  const lastSegment = parts.segments[parts.segments.length - 1];
  const hasDirectoryOnlyTarget =
    parts.trailingSep ||
    lastSegment === undefined ||
    lastSegment === "." ||
    lastSegment === "..";
  if (hasDirectoryOnlyTarget) {
    const resolvedDir = resolveDirectoryLeftToRight(
      startDir,
      parts.segments,
      realDir,
      state,
      false,
      [],
    );
    if (!isContainedIn(resolvedDir, realDir)) {
      throw new LedgerError("connection state ref escapes the store");
    }
    throw new LedgerError("connection state is not a regular file");
  }
  const parentSegments = parts.segments.slice(0, -1);
  const realParent = resolveDirectoryLeftToRight(
    startDir,
    parentSegments,
    realDir,
    state,
    false,
    [],
  );
  const target = join(realParent, lastSegment);
  if (!isContainedIn(realParent, realDir)) {
    if (target === realDir) {
      throw new LedgerError("connection state is not a regular file");
    }
    throw new LedgerError("connection state ref escapes the store");
  }
  return target;
}

function assertRegularStateFile(
  path: string,
  directory: string,
): { target: string; stats: BigIntStats } {
  const target = resolveContainedStateTarget(path, directory);
  let stats: BigIntStats;
  try {
    stats = lstatSync(target, { bigint: true });
  } catch (error) {
    throw mapStateFileError(error);
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new LedgerError("connection state is not a regular file");
  }
  return { target, stats };
}

/**
 * Bounded, symlink-refusing, inode-verified read of a regular file inside the
 * connection-state directory. Closes TOCTOU windows between stat and read.
 */
export function readRegularStateFile(
  path: string,
  directory: string,
  maxBytes: number,
  exceedsMessage: string,
): Uint8Array {
  const { target, stats: expected } = assertRegularStateFile(path, directory);
  const maxSize = BigInt(maxBytes);
  if (expected.size > maxSize) {
    throw new LedgerError(exceedsMessage);
  }
  let fd: number;
  try {
    fd = openSync(
      target,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    throw mapStateFileError(error);
  }
  try {
    const actual = fstatSync(fd, { bigint: true });
    if (
      !actual.isFile() ||
      actual.dev !== expected.dev ||
      actual.ino !== expected.ino
    ) {
      throw new LedgerError("connection state is not a regular file");
    }
    if (actual.size > maxSize) {
      throw new LedgerError(exceedsMessage);
    }
    const limit = maxBytes + 1;
    const chunks: Uint8Array[] = [];
    let total = 0;
    const chunkSize = Math.min(Math.max(Number(actual.size), 4096), limit);
    const scratch = new Uint8Array(chunkSize);
    while (total < limit) {
      const read = readSync(
        fd,
        scratch,
        0,
        Math.min(scratch.byteLength, limit - total),
        total,
      );
      if (read <= 0) break;
      chunks.push(scratch.slice(0, read));
      total += read;
    }
    if (total > maxBytes) {
      throw new LedgerError(exceedsMessage);
    }
    const after = fstatSync(fd, { bigint: true });
    if (
      after.size !== actual.size ||
      after.size !== BigInt(total) ||
      after.mtimeNs !== actual.mtimeNs ||
      after.ctimeNs !== actual.ctimeNs
    ) {
      throw new LedgerError("connection state changed while reading");
    }
    if (chunks.length === 0) return new Uint8Array(0);
    if (chunks.length === 1) return chunks[0]!;
    const combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return combined;
  } catch (error) {
    throw mapStateFileError(error);
  } finally {
    closeSync(fd);
  }
}

/** Internal test seam; this module is not re-exported from the public package. */
export function writeAll(
  fd: number,
  bytes: Uint8Array,
  writer: ChunkWriter = writeChunk,
): void {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const written = writer(fd, bytes, offset, bytes.byteLength - offset);
    if (written <= 0) {
      throw new LedgerError("connection state write made no progress");
    }
    offset += written;
  }
}

export function writeDurableFile(path: string, bytes: Uint8Array): void {
  // Cleanup belongs to this call only after exclusive creation succeeds.
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      writeAll(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  }
}

export function fsyncDirectory(directory: string): void {
  const fd = openSync(directory, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Staging files hold the same plaintext the durable file does. A writer that
 * was killed between its write and its swap leaves one behind, and nothing
 * else in the tree ever removes it. `owned` is the set the calling store is
 * still writing, so recovery never takes a file out from under itself.
 */
export function sweepAbandonedStaging(
  directory: string,
  owned: ReadonlySet<string>,
  options: { abandonAfterMs?: number } = {},
): void {
  const now = Date.now();
  const abandonAfterMs = options.abandonAfterMs ?? ABANDONED_STAGING_MS;
  let removed = false;
  for (const name of readdirSync(directory)) {
    if (!STAGING_NAME.test(name) && !name.endsWith(".rollback")) continue;
    if (name === "quarantine") continue;
    const path = join(directory, name);
    if (owned.has(path)) continue;
    let age: number;
    try {
      const stats = lstatSync(path);
      if (stats.isSymbolicLink() || (!stats.isFile() && !stats.isDirectory())) {
        rmSync(path, { force: true });
        removed = true;
        continue;
      }
      if (!stats.isFile()) continue;
      age = now - stats.mtimeMs;
    } catch {
      // Swapped or swept by another writer between the listing and this stat.
      continue;
    }
    if (age < abandonAfterMs) continue;
    rmSync(path, { force: true });
    removed = true;
  }
  if (removed) fsyncDirectory(directory);
}

export interface StagedSwap {
  /** Where the durable bytes must end up. */
  finalPath: string;
  /** The 0600 sibling holding the bytes that are replacing them. */
  stagingPath: string;
  /** Where the bytes being replaced wait until the row commits. */
  backupPath: string | null;
}

/**
 * The caller owns a durable journal before entering this swap. Flush its
 * directory entry before moving bytes so recovery can identify an interrupted
 * swap even when the first rename fails. The caller records the completed
 * swap before flushing the renamed directory entries.
 */
export function swapStateFile(directory: string, swap: StagedSwap): void {
  fsyncDirectory(directory);
  if (swap.backupPath !== null) renameSync(swap.finalPath, swap.backupPath);
  try {
    renameSync(swap.stagingPath, swap.finalPath);
  } catch (error) {
    // A recovery sweep in another process can remove a staging file this one
    // still owns. The raw failure names the control directory, and a caller of
    // this store never receives a filesystem path.
    throw new LedgerError("connection state staging is missing", {
      cause: error,
    });
  }
}

/** Puts back whatever a swap moved, however far through it got. */
export function restoreStateFile(
  directory: string,
  paths: {
    finalPath: string;
    stagingPath: string | null;
    backupPath: string | null;
    journalPath: string | null;
    swapped: boolean;
  },
): void {
  if (paths.swapped) rmSync(paths.finalPath, { force: true });
  if (paths.backupPath !== null && existsSync(paths.backupPath)) {
    renameSync(paths.backupPath, paths.finalPath);
  }
  if (paths.stagingPath !== null) rmSync(paths.stagingPath, { force: true });
  if (paths.journalPath !== null) rmSync(paths.journalPath, { force: true });
  fsyncDirectory(directory);
}

/**
 * Drops the rollback copy and the journal a committed swap no longer needs.
 * The row and the durable file are both committed by the time this runs, so
 * nothing here may throw: a file it cannot remove is debris the next
 * `recover()` clears from the journal, while raising would report failure for
 * a swap that landed and leave the caller holding a connection the store has
 * already moved past.
 */
export function clearSwapDebris(
  directory: string,
  paths: { backupPath: string | null; journalPath: string | null },
): void {
  let removed = false;
  for (const path of [paths.backupPath, paths.journalPath]) {
    if (path === null) continue;
    try {
      rmSync(path, { force: true });
      removed = true;
    } catch {
      // Left for recovery; the swap it belonged to is already durable.
    }
  }
  if (!removed) return;
  try {
    fsyncDirectory(directory);
  } catch {
    // Same: the removals are visible to this process either way, and the
    // journal is what makes an unflushed directory entry recoverable.
  }
}
