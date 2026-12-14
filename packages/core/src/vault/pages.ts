import { dlopen, FFIType, ptr } from "bun:ffi";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { hashBytes } from "./write";
import { parseFrontmatter } from "./frontmatter";
import { validatePage } from "./schema";
import { canonLimitsFor, DEFAULT_LIVE_PAGE_CEILING, loadCanonLimits, type CanonLimits } from "./canon-limits";
import { beginCapacityInventory, type CapacityInventory } from "./capacity-inventory";

export const MAX_CANON_PAGE_BYTES = 1_048_576;
export const MAX_CANON_DEPTH = 8;
/** Default resource budgets; each vault can configure its own scan limits. */
export const MAX_CANON_PAGES = canonLimitsFor(DEFAULT_LIVE_PAGE_CEILING).walk_files;
export const MAX_CANON_WALK_BYTES = canonLimitsFor(DEFAULT_LIVE_PAGE_CEILING).walk_bytes;

export const SCAN_FAILURE_CODES = [
  "parse",
  "invalid",
  "duplicate",
  "oversize",
  "too_deep",
  "too_many",
  "unreadable",
] as const;
export type ScanFailureCode = (typeof SCAN_FAILURE_CODES)[number];

export interface CanonPage {
  id: string;
  path: string;
  relPath: string;
  data: Record<string, unknown>;
  body: string;
  /** Hash of the exact bytes read for this snapshot; never frontmatter. */
  contentHash: string;
}

export interface SkippedPage {
  relPath: string;
  reason: string;
  code: ScanFailureCode;
}

/** Compact numeric stat identity avoiding BigInt/string allocations on warm cache hits. */
interface StatKey {
  devLo: number;
  devHi: number;
  inoLo: number;
  inoHi: number;
  sizeLo: number;
  sizeHi: number;
  mtimeSecLo: number;
  mtimeSecHi: number;
  mtimeNsec: number;
  ctimeSecLo: number;
  ctimeSecHi: number;
  ctimeNsec: number;
}

const U32_MASK = 0xffff_ffffn;
const NS_PER_SEC = 1_000_000_000n;
const TWO_POW_32 = 4_294_967_296;
const S_IFMT = 0o170000;
const S_IFREG = 0o100000;

function statKeyFromBigInt(stat: BigIntStats): StatKey {
  let mSec = stat.mtimeNs / NS_PER_SEC;
  let mNsec = Number(stat.mtimeNs - mSec * NS_PER_SEC);
  if (mNsec < 0) {
    mSec -= 1n;
    mNsec += 1_000_000_000;
  }
  let cSec = stat.ctimeNs / NS_PER_SEC;
  let cNsec = Number(stat.ctimeNs - cSec * NS_PER_SEC);
  if (cNsec < 0) {
    cSec -= 1n;
    cNsec += 1_000_000_000;
  }
  return {
    devLo: Number(stat.dev & U32_MASK),
    devHi: Number((stat.dev >> 32n) & U32_MASK),
    inoLo: Number(stat.ino & U32_MASK),
    inoHi: Number((stat.ino >> 32n) & U32_MASK),
    sizeLo: Number(stat.size & U32_MASK),
    sizeHi: Number((stat.size >> 32n) & U32_MASK),
    mtimeSecLo: Number(mSec & U32_MASK),
    mtimeSecHi: Number((mSec >> 32n) & U32_MASK),
    mtimeNsec: mNsec >>> 0,
    ctimeSecLo: Number(cSec & U32_MASK),
    ctimeSecHi: Number((cSec >> 32n) & U32_MASK),
    ctimeNsec: cNsec >>> 0,
  };
}

function statKeysEqual(a: StatKey, b: StatKey): boolean {
  return (
    a.devLo === b.devLo &&
    a.devHi === b.devHi &&
    a.inoLo === b.inoLo &&
    a.inoHi === b.inoHi &&
    a.sizeLo === b.sizeLo &&
    a.sizeHi === b.sizeHi &&
    a.mtimeSecLo === b.mtimeSecLo &&
    a.mtimeSecHi === b.mtimeSecHi &&
    a.mtimeNsec === b.mtimeNsec &&
    a.ctimeSecLo === b.ctimeSecLo &&
    a.ctimeSecHi === b.ctimeSecHi &&
    a.ctimeNsec === b.ctimeNsec
  );
}

interface FastLstat {
  readonly call: (pathPtr: ReturnType<typeof ptr>, statPtr: ReturnType<typeof ptr>) => number;
  readonly statBuf: ArrayBuffer;
  readonly u32: Uint32Array;
  readonly i32: Int32Array;
  readonly dv: DataView;
  readonly statPtr: ReturnType<typeof ptr>;
  readonly pathBuf: Buffer;
  readonly pathPtr: ReturnType<typeof ptr>;
}

let fastLstatState: FastLstat | null | undefined;

/**
 * Guarded Linux x64 libc `lstat` fast-path. Self-verifies struct stat field
 * offsets against `lstatSync(..., { bigint: true })` once before activation and
 * falls back cleanly to `lstatSync` on any error, mismatch, or non-Linux-x64 host.
 */
function getFastLstat(probePath: string): FastLstat | null {
  if (fastLstatState !== undefined) return fastLstatState;
  if (process.platform !== "linux" || process.arch !== "x64") {
    fastLstatState = null;
    return null;
  }
  try {
    let call: (p: ReturnType<typeof ptr>, s: ReturnType<typeof ptr>) => number;
    try {
      const lib = dlopen("libc.so.6", {
        lstat: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      });
      call = (p, s) => lib.symbols.lstat(p, s);
    } catch {
      const lib = dlopen("libc.so.6", {
        __lxstat: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      });
      call = (p, s) => lib.symbols.__lxstat(1, p, s);
    }
    const statBuf = new ArrayBuffer(144);
    const u8 = new Uint8Array(statBuf);
    const u32 = new Uint32Array(statBuf);
    const i32 = new Int32Array(statBuf);
    const dv = new DataView(statBuf);
    const statPtr = ptr(u8);
    const pathBuf = Buffer.allocUnsafe(4096);
    const pathPtr = ptr(pathBuf);

    // Self-verify Linux x86_64 struct stat offsets against lstatSync.
    if (probePath.includes("\0") || Buffer.byteLength(probePath, "utf8") >= 4096) {
      return null;
    }
    const ref = lstatSync(probePath, { bigint: true });
    const written = pathBuf.write(probePath, 0, 4095, "utf8");
    pathBuf[written] = 0;
    const rc = call(pathPtr, statPtr);
    if (rc !== 0) {
      fastLstatState = null;
      return null;
    }
    const dev = dv.getBigUint64(0, true);
    const ino = dv.getBigUint64(8, true);
    const mode = BigInt(dv.getUint32(24, true));
    const size = dv.getBigInt64(48, true);
    const mtimeNs = dv.getBigInt64(88, true) * NS_PER_SEC + dv.getBigInt64(96, true);
    const ctimeNs = dv.getBigInt64(104, true) * NS_PER_SEC + dv.getBigInt64(112, true);
    if (
      dev !== ref.dev ||
      ino !== ref.ino ||
      mode !== ref.mode ||
      size !== ref.size ||
      mtimeNs !== ref.mtimeNs ||
      ctimeNs !== ref.ctimeNs
    ) {
      fastLstatState = null;
      return null;
    }
    fastLstatState = { call, statBuf, u32, i32, dv, statPtr, pathBuf, pathPtr };
    return fastLstatState;
  } catch {
    fastLstatState = null;
    return null;
  }
}

function fastStatMatches(u32: Uint32Array, key: StatKey): boolean {
  return (
    u32[0] === key.devLo &&
    u32[1] === key.devHi &&
    u32[2] === key.inoLo &&
    u32[3] === key.inoHi &&
    u32[12] === key.sizeLo &&
    u32[13] === key.sizeHi &&
    u32[22] === key.mtimeSecLo &&
    u32[23] === key.mtimeSecHi &&
    u32[24] === key.mtimeNsec &&
    u32[26] === key.ctimeSecLo &&
    u32[27] === key.ctimeSecHi &&
    u32[28] === key.ctimeNsec
  );
}

function fastStatKey(u32: Uint32Array): StatKey {
  return {
    devLo: u32[0]!,
    devHi: u32[1]!,
    inoLo: u32[2]!,
    inoHi: u32[3]!,
    sizeLo: u32[12]!,
    sizeHi: u32[13]!,
    mtimeSecLo: u32[22]!,
    mtimeSecHi: u32[23]!,
    mtimeNsec: u32[24]!,
    ctimeSecLo: u32[26]!,
    ctimeSecHi: u32[27]!,
    ctimeNsec: u32[28]!,
  };
}

function fastStatSignature(dv: DataView): string {
  const dev = dv.getBigUint64(0, true);
  const ino = dv.getBigUint64(8, true);
  const size = dv.getBigInt64(48, true);
  const mtimeNs = dv.getBigInt64(88, true) * NS_PER_SEC + dv.getBigInt64(96, true);
  const ctimeNs = dv.getBigInt64(104, true) * NS_PER_SEC + dv.getBigInt64(112, true);
  return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
}

/**
 * What a walk learned from one file's bytes, remembered against the file's
 * stat signature so an unchanged file is not read and parsed again.
 */
interface ParsedFile {
  signature: string;
  statKey?: StatKey | undefined;
  contentHash: string;
  data: Record<string, unknown>;
  body: string;
  /** First schema error, so an unchanged file is not validated again. */
  invalid: string | null;
  /** True when frontmatter status is "archived". */
  archived?: boolean;
  /** False for archived stubs or signatures from the separate admission walk. */
  full?: boolean;
  /** A verification-local token catches repeated entries without a second file map. */
  verifiedBy?: symbol;
}

const ARCHIVED_STUB_DATA: Record<string, unknown> = Object.freeze({ status: "archived" });

/** Fast deep clone for YAML frontmatter values (replaces slow structuredClone). */
export function cloneFrontmatter(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key in data) {
    if (Object.prototype.hasOwnProperty.call(data, key)) {
      const val = data[key];
      out[key] = val !== null && typeof val === "object" ? cloneFrontmatterValue(val) : val;
    }
  }
  return out;
}

function cloneFrontmatterValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const len = value.length;
    const copy = new Array(len);
    for (let i = 0; i < len; i++) {
      const item = value[i];
      copy[i] = item !== null && typeof item === "object" ? cloneFrontmatterValue(item) : item;
    }
    return copy;
  }
  if (value instanceof Date) return new Date(value.getTime());
  const out: Record<string, unknown> = {};
  const rec = value as Record<string, unknown>;
  for (const key in rec) {
    if (Object.prototype.hasOwnProperty.call(rec, key)) {
      const val = rec[key];
      out[key] = val !== null && typeof val === "object" ? cloneFrontmatterValue(val) : val;
    }
  }
  return out;
}

interface LastWalkSnapshot {
  vaultPath: string;
  includeArchived: boolean;
  limitsKey: string;
  excludedKey: string;
  fileCount: number;
  pageCount: number;
  skippedKey: string;
  truncated: boolean;
  /** True when every visited file was a settled cache entry in `cache.files`, enabling unchanged verification. */
  canFastVerify: boolean;
  /** Clean read-only CanonPage records referencing `cache.files` data (cloned before returning to mutable callers). */
  cleanPages: CanonPage[];
  skipped: SkippedPage[];
  scanned_files: number;
  scanned_bytes: number;
}

/**
 * A caller-owned memo of parsed pages for one vault. It is a speed-up only:
 * a walk with and without it returns the same report.
 */
export interface CanonPageCache {
  files: Map<string, ParsedFile>;
  /** Monotonically incremented whenever a cached walk observes any change. */
  version: number;
  /** True when the most recent walk against this cache observed zero changes. */
  unchanged: boolean;
  /** Internal metadata of the last completed walk for exact unchanged detection. */
  lastWalk?: LastWalkSnapshot | undefined;
  /** A complete admission describes only this bounded map, never a page report. */
  lastAdmission?: {
    vaultPath: string;
    limits: CanonLimits;
    files: ReadonlyMap<string, ParsedFile>;
    fileCount: number;
  } | undefined;
}

export function createCanonPageCache(): CanonPageCache {
  return { files: new Map(), version: 0, unchanged: false };
}

/**
 * A file changed within this window of being read may change again in the
 * same filesystem timestamp tick and keep its size, which its stat signature
 * cannot show. Such a file is read again on the next walk.
 */
const RACY_WINDOW_MS = 2_000;

export interface CanonPageReport {
  pages: CanonPage[];
  skipped: SkippedPage[];
  truncated: boolean;
  /** Stat signature of every markdown file the walk looked at, page or not. */
  signatures: ReadonlyMap<string, string>;
  /** Candidate resource usage; archives count only in maintenance mode. */
  scanned_files: number;
  scanned_bytes: number;
}

export function stringArray(value: unknown): string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? value
    : [];
}

/** Live canon only. Draft and archived pages are absent from derived layers. */
export function isLiveCanonPage(page: CanonPage): boolean {
  return page.data["status"] === "active";
}

function compareName(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function fsCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = error.code;
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]+$/.test(code)) return code;
  }
  return "EIO";
}

function skip(relPath: string, code: ScanFailureCode, reason: string): SkippedPage {
  return { relPath, reason, code };
}

function isCanonPagePath(relPath: string): boolean {
  return relPath.endsWith(".md") && relPath !== "CANON.md" && relPath !== "SCHEMA.md";
}

export interface ListCanonPagesOptions {
  readonly include_archived?: boolean;
  /**
   * When false, skips decoding and retaining markdown bodies (`body: ""`) while
   * still reading exact bytes for `contentHash`, size budgets, and frontmatter.
   * Defaults to true.
   */
  readonly include_body?: boolean;
  /**
   * When false, skips registering process-local inotify watches for write
   * capacity bounds. Defaults to true.
   */
  readonly track_capacity?: boolean;
  /**
   * When false, returns cached frontmatter objects without deep-cloning.
   * Callers must treat returned `page.data` as strictly read-only. Defaults to true.
   */
  readonly clone_frontmatter?: boolean;
  /**
   * When true, omits populating `report.signatures` (returns an empty Map).
   * Defaults to false.
   */
  readonly skip_signatures?: boolean;
}

/**
 * Decodes only the frontmatter prefix of a UTF-8 markdown buffer. Because
 * ASCII `-` (0x2d), `\r` (0x0d), and `\n` (0x0a) cannot appear as multi-byte
 * UTF-8 continuation bytes, slicing through the first closing `\n---` line is
 * guaranteed to contain the first closing delimiter `parseFrontmatter` would
 * match, without decoding or retaining multi-kilobyte markdown bodies.
 */
function parseFrontmatterHeader(bytes: Buffer): Record<string, unknown> {
  let start = -1;
  if (bytes.length >= 4 && bytes[0] === 0x2d && bytes[1] === 0x2d && bytes[2] === 0x2d) {
    if (bytes[3] === 0x0a) start = 4;
    else if (bytes.length >= 5 && bytes[3] === 0x0d && bytes[4] === 0x0a) start = 5;
  }
  if (start < 0) {
    throw new SyntaxError("frontmatter must begin with an exact --- line");
  }
  let lineStart = start;
  while (lineStart <= bytes.length) {
    if (
      lineStart + 3 <= bytes.length &&
      bytes[lineStart] === 0x2d &&
      bytes[lineStart + 1] === 0x2d &&
      bytes[lineStart + 2] === 0x2d
    ) {
      const after = lineStart + 3;
      if (
        after === bytes.length ||
        bytes[after] === 0x0a ||
        (bytes[after] === 0x0d && after + 1 < bytes.length && bytes[after + 1] === 0x0a)
      ) {
        const end = after === bytes.length ? after : bytes[after] === 0x0a ? after + 1 : after + 2;
        return parseFrontmatter(bytes.subarray(0, end).toString("utf8")).data;
      }
    }
    const nl = bytes.indexOf(0x0a, lineStart);
    if (nl < 0) break;
    lineStart = nl + 1;
  }
  return parseFrontmatter(bytes.toString("utf8")).data;
}

interface WalkState {
  capacity: CapacityInventory | null;
  pages: CanonPage[];
  skipped: SkippedPage[];
  /** First path that claimed this frontmatter id, valid or not. */
  seen: Map<string, string>;
  /** Duplicate ids to filter out in a single pass at the end of the walk. */
  duplicateIds: Set<string>;
  files: number;
  bytes: number;
  limits: CanonLimits;
  includeArchived: boolean;
  includeBody: boolean;
  cloneFrontmatter: boolean;
  skipSignatures: boolean;
  truncated: boolean;
  cache: CanonPageCache | null;
  excludedPaths: ReadonlySet<string>;
  /** Files remembered by this walk; replaces the cache when the walk ends. */
  remembered: Map<string, ParsedFile>;
  signatures: Map<string, string>;
  /** Latest status-change time among the files stat'ed. A caller can set a modification time, not this one. */
  newestChangeMs: number;
  /** Stat every file but read none: only `signatures` is meaningful. */
  statOnly: boolean;
  /** Check syntax, path access, uniqueness and budgets without producing a page. */
  admissionOnly: boolean;
  /** Optional Linux x64 libc lstat fast-path. */
  fastLstat: FastLstat | null;
  /** Remains true only while every visited file hits a settled cache entry with an identical stat. */
  allCacheHits: boolean;
  /** Remains true only while every visited file is stored in `state.remembered` (settled, non-error, non-duplicate). */
  allSettledInCache: boolean;
  /** Clean uncloned page snapshots referencing `file.data` for fast reuse on future walks. */
  cleanPages: CanonPage[] | null;
}

function withholdDuplicate(
  state: WalkState,
  id: string,
  firstPath: string,
  relPath: string,
): void {
  state.allSettledInCache = false;
  state.duplicateIds.add(id);
  state.skipped = state.skipped.filter(
    (entry) => !(entry.relPath === firstPath && entry.code === "invalid"),
  );
  if (!state.skipped.some((entry) => entry.relPath === firstPath && entry.code === "duplicate")) {
    state.skipped.push(
      skip(firstPath, "duplicate", `duplicate id "${id}"; also at ${relPath}`),
    );
  }
  state.skipped.push(
    skip(relPath, "duplicate", `duplicate id "${id}"; first seen at ${firstPath}`),
  );
}

function reserveFile(state: WalkState): boolean {
  if (state.files >= state.limits.walk_files) {
    state.truncated = true;
    state.skipped.push(
      skip(".", "too_many", `vault exceeds ${state.limits.walk_files} markdown files; raise max_scan_files under [canon] in .kizuki/serve.toml`),
    );
    return false;
  }
  state.files += 1;

  return true;
}

/** Classify an oversized archived body without allocating or reading that body. */
function hasArchivedHeader(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!fstatSync(fd).isFile()) return false;
    const bytes = Buffer.alloc(MAX_CANON_PAGE_BYTES);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    return parseFrontmatter(bytes.subarray(0, offset).toString("utf8")).data["status"] === "archived";
  } catch {
    // A header that cannot be classified stays withheld as an oversized file.
    return false;
  } finally { if (fd !== undefined) closeSync(fd); }
}

function considerFile(state: WalkState, path: string, relPath: string): void {
  if (state.truncated) return;
  const observedStat = state.capacity?.observe(path, false, relPath) ?? null;
  if (state.includeArchived && !reserveFile(state)) return;

  const remembered = state.cache?.files.get(path);
  const remember = state.cache !== null && (state.includeBody || state.admissionOnly);
  let size = 0;
  let changedMs = 0;
  let signature: string | null = null;
  let statKey: StatKey | undefined;
  let matchedRemembered = false;

  const fast = observedStat === null && !state.statOnly ? state.fastLstat : null;
  let usedFast = false;
  if (fast !== null && !path.includes("\0") && (path.length < 1365 || Buffer.byteLength(path, "utf8") < 4096)) {
    const written = fast.pathBuf.write(path, 0, 4095, "utf8");
    fast.pathBuf[written] = 0;
    if (fast.call(fast.pathPtr, fast.statPtr) === 0) {
      usedFast = true;
      const mode = fast.u32[6]!;
      if ((mode & S_IFMT) !== S_IFREG) {
        state.allCacheHits = false;
        state.allSettledInCache = false;
        if (!state.includeArchived && !reserveFile(state)) return;
        state.skipped.push(skip(relPath, "unreadable", "unreadable: not a regular file"));
        if (!state.skipSignatures) state.signatures.set(relPath, "not-a-file");
        return;
      }
      size = fast.i32[13]! * TWO_POW_32 + fast.u32[12]!;
      const cSec = fast.i32[27]! * TWO_POW_32 + fast.u32[26]!;
      const cNsec = fast.u32[28]!;
      const ctimeMs = cSec * 1000 + Math.floor(cNsec / 1_000_000);
      const mSec = fast.i32[23]! * TWO_POW_32 + fast.u32[22]!;
      const mNsec = fast.u32[24]!;
      const mtimeMs = mSec * 1000 + Math.floor(mNsec / 1_000_000);
      changedMs = mtimeMs > ctimeMs ? mtimeMs : ctimeMs;
      if (ctimeMs > state.newestChangeMs) state.newestChangeMs = ctimeMs;

      if (remembered !== undefined && remembered.statKey !== undefined && fastStatMatches(fast.u32, remembered.statKey)) {
        matchedRemembered = true;
        signature = remembered.signature;
        statKey = remembered.statKey;
      } else {
        statKey = fastStatKey(fast.u32);
        signature = fastStatSignature(fast.dv);
        if (remembered !== undefined && remembered.signature === signature) {
          matchedRemembered = true;
          remembered.statKey = statKey;
        }
      }
    }
  }

  if (!usedFast) {
    try {
      const stat = observedStat ?? lstatSync(path, { bigint: true });
      if (stat.isSymbolicLink() || !stat.isFile()) {
        state.allCacheHits = false;
        state.allSettledInCache = false;
        if (!state.includeArchived && !reserveFile(state)) return;
        state.skipped.push(skip(relPath, "unreadable", "unreadable: not a regular file"));
        if (!state.skipSignatures) state.signatures.set(relPath, "not-a-file");
        return;
      }
      size = Number(stat.size);
      changedMs = Number((stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs) / 1_000_000n);
      const ctimeMs = Number(stat.ctimeNs / 1_000_000n);
      if (ctimeMs > state.newestChangeMs) state.newestChangeMs = ctimeMs;
      if (!state.statOnly && remembered !== undefined && remembered.statKey !== undefined) {
        const key = statKeyFromBigInt(stat);
        if (statKeysEqual(key, remembered.statKey)) {
          matchedRemembered = true;
          signature = remembered.signature;
          statKey = remembered.statKey;
        } else {
          statKey = key;
          signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
        }
      } else {
        signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
        if (!state.statOnly) {
          statKey = statKeyFromBigInt(stat);
          if (remembered !== undefined && remembered.signature === signature) {
            matchedRemembered = true;
            remembered.statKey = statKey;
          }
        }
      }
    } catch (error) {
      state.allCacheHits = false;
      state.allSettledInCache = false;
      if (!state.includeArchived && !reserveFile(state)) return;
      state.skipped.push(skip(relPath, "unreadable", `unreadable: ${fsCode(error)}`));
      if (!state.skipSignatures) state.signatures.set(relPath, "unreadable");
      return;
    }
  }

  if (!state.skipSignatures) state.signatures.set(relPath, signature!);
  if (state.statOnly) return;

  // O(1) stat hit for unchanged archived files (normal or oversized) during live-only walks.
  if (!state.includeArchived && matchedRemembered && remembered !== undefined && remembered.archived === true) {
    if (!state.skipSignatures) state.signatures.delete(relPath);
    if (remember) state.remembered.set(path, remembered);
    return;
  }

  if (size > MAX_CANON_PAGE_BYTES) {
    state.allCacheHits = false;
    if (!state.includeArchived) {
      const readAtMs = remember ? Date.now() : 0;
      if (hasArchivedHeader(path)) {
        if (!state.skipSignatures) state.signatures.delete(relPath);
        if (remember && changedMs + RACY_WINDOW_MS <= readAtMs) {
          state.remembered.set(path, {
            signature: signature!,
            statKey,
            contentHash: "",
            data: ARCHIVED_STUB_DATA,
            body: "",
            invalid: null,
            archived: true,
            full: false,
          });
        } else {
          state.allSettledInCache = false;
        }
        return;
      }
    }
    state.allSettledInCache = false;
    if (!state.includeArchived && !reserveFile(state)) return;
    state.skipped.push(
      skip(relPath, "oversize", `exceeds ${MAX_CANON_PAGE_BYTES} bytes`),
    );
    return;
  }
  if (state.includeArchived && state.bytes + size > state.limits.walk_bytes) {
    state.allCacheHits = false;
    state.allSettledInCache = false;
    state.truncated = true;
    state.skipped.push(
      skip(relPath, "too_many", `vault exceeds ${state.limits.walk_bytes} scanned bytes; raise max_scan_bytes under [canon] in .kizuki/serve.toml`),
    );
    return;
  }

  let file: ParsedFile;
  if (matchedRemembered && remembered !== undefined && (state.admissionOnly || remembered.full !== false)) {
    file = remembered;
    if (state.includeArchived) state.bytes += size;
  } else {
    state.allCacheHits = false;
    const readAtMs = remember ? Date.now() : 0;
    try {
      const bytes = readFileSync(path);
      if (state.includeArchived) state.bytes += bytes.byteLength;
      size = bytes.byteLength;
      if (state.includeBody) {
        const parsed = parseFrontmatter(bytes.toString("utf8"));
        const isArchived = parsed.data["status"] === "archived";
        const settledSig = state.cache !== null && changedMs + RACY_WINDOW_MS <= readAtMs ? signature! : "";
        if (!state.includeArchived && isArchived) {
          // Classify archived files without hashing bytes or validating live schema,
          // and remember their stat signature so subsequent walks avoid re-reading disk.
          if (!state.skipSignatures) state.signatures.delete(relPath);
          if (state.cache !== null && settledSig !== "") {
            state.remembered.set(path, {
              signature: settledSig,
              statKey,
              contentHash: "",
              data: ARCHIVED_STUB_DATA,
              body: "",
              invalid: null,
              archived: true,
              full: false,
            });
          } else {
            state.allSettledInCache = false;
          }
          return;
        }
        if (settledSig === "") state.allSettledInCache = false;
        file = {
          // An empty signature never matches: see RACY_WINDOW_MS.
          signature: settledSig,
          statKey: settledSig === "" ? undefined : statKey,
          contentHash: hashBytes(bytes),
          data: parsed.data,
          body: parsed.body,
          invalid: validatePage(parsed.data)[0] ?? null,
          archived: isArchived,
          full: true,
        };
      } else {
        const data = parseFrontmatterHeader(bytes);
        const isArchived = data["status"] === "archived";
        if (state.admissionOnly) {
          // A malformed header still throws. Even a schema-invalid document
          // can reserve an id, so use the same duplicate checks as a full read.
          const id = data["id"];
          const settled = changedMs + RACY_WINDOW_MS <= readAtMs && (typeof id !== "string" || id.length <= 1024);
          file = {
            signature: settled ? signature! : "", statKey, contentHash: "",
            data: isArchived ? ARCHIVED_STUB_DATA : { id: typeof id === "string" ? id : null },
            body: "", invalid: null, archived: isArchived, full: false,
          };
        } else {
          if (!state.includeArchived && isArchived) {
            if (!state.skipSignatures) state.signatures.delete(relPath);
            return;
          }
          file = {
            signature: "",
            contentHash: hashBytes(bytes),
            data,
            body: "",
            invalid: validatePage(data)[0] ?? null,
            archived: isArchived,
            full: true,
          };
        }
      }
    } catch (error) {
      state.allSettledInCache = false;
      if (!state.includeArchived && !reserveFile(state)) return;
      if (error instanceof SyntaxError) {
        state.skipped.push(skip(relPath, "parse", error.message));
        return;
      }
      state.skipped.push(skip(relPath, "unreadable", `unreadable: ${fsCode(error)}`));
      return;
    }
  }
  // Classify archives before they can claim a live identity, budget or error.
  // Each classification is bounded by MAX_CANON_PAGE_BYTES; excluded bytes
  // are never retained in the live memo or reported as live scan work.
  if (!state.includeArchived) {
    if (file.data["status"] === "archived") {
      if (!state.skipSignatures) state.signatures.delete(relPath);
      if (remember && file.signature !== "") {
        state.remembered.set(path, {
          signature: file.signature,
          statKey: file.statKey,
          contentHash: "",
          data: ARCHIVED_STUB_DATA,
          body: "",
          invalid: null,
          archived: true,
          full: false,
        });
      } else {
        state.allSettledInCache = false;
      }
      return;
    }
    if (!reserveFile(state)) {
      state.allCacheHits = false;
      state.allSettledInCache = false;
      return;
    }
    if (state.bytes + size > state.limits.walk_bytes) {
      state.allCacheHits = false;
      state.allSettledInCache = false;
      state.truncated = true;
      state.skipped.push(skip(".", "too_many", `vault exceeds ${state.limits.walk_bytes} scanned bytes; raise max_scan_bytes under [canon] in .kizuki/serve.toml`));
      return;
    }
    state.bytes += size;
  }
  // A remembered file hands out a copy unless the caller explicitly opted into read-only sharing.
  const pageData = state.cache === null || !state.cloneFrontmatter
    ? file.data
    : cloneFrontmatter(file.data);
  const pageBody = state.includeBody ? file.body : "";
  if (remember && file.signature !== "") {
    state.remembered.set(path, file);
  } else {
    state.allSettledInCache = false;
  }
  const { contentHash } = file;

  const rawId = pageData["id"];
  const id = typeof rawId === "string" && rawId.length > 0 ? rawId : null;
  if (id !== null) {
    const firstPath = state.seen.get(id);
    if (firstPath !== undefined) {
      withholdDuplicate(state, id, firstPath, relPath);
      return;
    }
    state.seen.set(id, relPath);
  }

  if (state.admissionOnly) return;
  if (file.invalid !== null) {
    state.skipped.push(skip(relPath, "invalid", file.invalid));
    return;
  }
  if (id === null) {
    state.skipped.push(skip(relPath, "invalid", "id: must be a non-empty string"));
    return;
  }

  const page: CanonPage = {
    id,
    path,
    relPath,
    data: pageData,
    body: pageBody,
    contentHash,
  };
  state.pages.push(page);
  if (state.cleanPages !== null) {
    state.cleanPages.push(
      pageData === file.data
        ? page
        : { id, path, relPath, data: file.data, body: pageBody, contentHash },
    );
  }
}

function walk(state: WalkState, directory: string, relDirectory: string, depth: number): void {
  if (state.truncated) return;
  state.capacity?.observe(directory, true, relDirectory);
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      compareName(a.name, b.name),
    );
  } catch (error) {
    state.allCacheHits = false;
    state.allSettledInCache = false;
    const relPath = relDirectory || ".";
    state.skipped.push(skip(relPath, "unreadable", `unreadable: ${fsCode(error)}`));
    return;
  }

  const dirPrefix = directory.endsWith("/") ? directory : `${directory}/`;
  const relPrefix = relDirectory === "" ? "" : `${relDirectory}/`;
  for (let i = 0; i < entries.length; i++) {
    if (state.truncated) return;
    const entry = entries[i]!;
    const name = entry.name;
    if (depth === 0 && (name === ".kizuki" || name === "archive")) continue;
    const relPath = relPrefix === "" ? name : `${relPrefix}${name}`;
    if (state.excludedPaths.has(relPath)) continue;
    const target = `${dirPrefix}${name}`;
    if (state.allSettledInCache && name.includes("\ufffd")) state.allSettledInCache = false;
    if (entry.isSymbolicLink()) {
      state.allSettledInCache = false;
      if (isCanonPagePath(relPath)) {
        state.allCacheHits = false;
        if (depth + 1 > MAX_CANON_DEPTH) {
          state.skipped.push(
            skip(relPath, "too_deep", `exceeds ${MAX_CANON_DEPTH} path segments`),
          );
        } else {
          considerFile(state, target, relPath);
        }
      }
      continue;
    }
    if (entry.isDirectory()) {
      if (depth >= MAX_CANON_DEPTH) {
        state.allCacheHits = false;
        state.allSettledInCache = false;
        state.skipped.push(
          skip(relPath, "too_deep", `exceeds ${MAX_CANON_DEPTH} path segments`),
        );
        continue;
      }
      walk(state, target, relPath, depth + 1);
      continue;
    }
    if (!entry.isFile()) {
      state.allSettledInCache = false;
      continue;
    }
    if (!isCanonPagePath(relPath)) continue;
    if (depth + 1 > MAX_CANON_DEPTH) {
      state.allCacheHits = false;
      state.allSettledInCache = false;
      state.skipped.push(
        skip(relPath, "too_deep", `exceeds ${MAX_CANON_DEPTH} path segments`),
      );
      continue;
    }
    considerFile(state, target, relPath);
  }
}

/**
 * Reapply current exclusions. Match each settled file exactly once so a
 * repeated name cannot compensate for a missing file.
 * Aborts immediately on any mismatch, symlink, unreadable dir, or new file so
 * the caller falls back to the full walk.
 */
function verifyUnchangedFast(
  vaultPath: string,
  files: ReadonlyMap<string, ParsedFile>,
  excludedPaths: ReadonlySet<string>,
  fastLstat: FastLstat | null,
  signaturesOut: Map<string, string> | null,
  includeArchived: boolean,
): boolean {
  const token = Symbol();
  let matched = 0;

  const hasExclusions = excludedPaths.size > 0;
  const needRelPath = hasExclusions || signaturesOut !== null;

  const visit = (directory: string, relDirectory: string, depth: number): boolean => {
    let entries;
    try {
      if (depth === 0 && !lstatSync(directory).isDirectory()) return false;
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return false;
    }
    const dirPrefix = directory.endsWith("/") ? directory : `${directory}/`;
    const relPrefix = !needRelPath || relDirectory === "" ? "" : `${relDirectory}/`;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      const name = entry.name;
      if (depth === 0 && (name === ".kizuki" || name === "archive")) continue;
      // Invalid filename bytes can decode to the same replacement character.
      if (name.includes("\ufffd")) return false;
      if (entry.isDirectory()) {
        const relPath = needRelPath ? (relPrefix === "" ? name : `${relPrefix}${name}`) : "";
        if (hasExclusions && excludedPaths.has(relPath)) continue;
        if (depth >= MAX_CANON_DEPTH) return false;
        if (!visit(`${dirPrefix}${name}`, relPath, depth + 1)) return false;
        continue;
      }
      if (!entry.isFile()) {
        const relPath = needRelPath ? (relPrefix === "" ? name : `${relPrefix}${name}`) : "";
        if (hasExclusions && excludedPaths.has(relPath)) continue;
        return false;
      }
      if (!name.endsWith(".md")) continue;
      if (depth === 0 && (name === "CANON.md" || name === "SCHEMA.md")) continue;
      if (depth + 1 > MAX_CANON_DEPTH) return false;
      const relPath = needRelPath ? (relPrefix === "" ? name : `${relPrefix}${name}`) : "";
      if (hasExclusions && excludedPaths.has(relPath)) continue;
      const target = `${dirPrefix}${name}`;
      const rem = files.get(target);
      if (rem === undefined || rem.statKey === undefined || rem.verifiedBy === token) return false;
      if (fastLstat !== null && !target.includes("\0") && (target.length < 1365 || Buffer.byteLength(target, "utf8") < 4096)) {
        const written = fastLstat.pathBuf.write(target, 0, 4095, "utf8");
        fastLstat.pathBuf[written] = 0;
        if (fastLstat.call(fastLstat.pathPtr, fastLstat.statPtr) !== 0) return false;
        if ((fastLstat.u32[6]! & S_IFMT) !== S_IFREG) return false;
        if (!fastStatMatches(fastLstat.u32, rem.statKey)) return false;
      } else {
        let stat: BigIntStats;
        try {
          stat = lstatSync(target, { bigint: true });
        } catch {
          return false;
        }
        if (stat.isSymbolicLink() || !stat.isFile()) return false;
        if (!statKeysEqual(statKeyFromBigInt(stat), rem.statKey)) return false;
      }
      if (signaturesOut !== null && (includeArchived || rem.archived !== true)) {
        signaturesOut.set(relPath, rem.signature);
      }
      rem.verifiedBy = token;
      matched += 1;
    }
    return true;
  };

  return visit(vaultPath, "", 0) && matched === files.size;
}

function newWalkState(vaultPath: string, cache: CanonPageCache | null, statOnly: boolean, excludedPaths: ReadonlySet<string> = new Set(), options: ListCanonPagesOptions = {}): WalkState {
  const includeBody = options.include_body !== false;
  return {
    capacity: null,
    pages: [],
    skipped: [],
    seen: new Map(),
    duplicateIds: new Set(),
    files: 0,
    bytes: 0,
    limits: loadCanonLimits(vaultPath),
    includeArchived: options.include_archived !== false,
    includeBody,
    cloneFrontmatter: options.clone_frontmatter !== false,
    skipSignatures: options.skip_signatures === true,
    truncated: false,
    cache,
    excludedPaths,
    remembered: new Map(),
    signatures: new Map(),
    newestChangeMs: 0,
    statOnly,
    admissionOnly: false,
    fastLstat: statOnly ? null : getFastLstat(vaultPath),
    allCacheHits: cache !== null,
    allSettledInCache: cache !== null && includeBody,
    cleanPages: cache !== null && includeBody ? [] : null,
  };
}

/**
 * The event-only reader still refuses an ambiguous or incomplete vault.
 * Walk the same tree with the same exclusions, parser and budgets. Only the
 * id and archive bit of a settled file may survive this check. This cache is
 * never used to materialize evidence, hashes or page authority.
 */
export function canonAdmissionFailures(vaultPath: string, cache: CanonPageCache, excluded: ReadonlySet<string>): SkippedPage[] {
  const state = newWalkState(vaultPath, cache, false, excluded, {
    include_archived: false, include_body: false, clone_frontmatter: false, skip_signatures: true,
  });
  const previous = cache.lastAdmission;
  cache.lastWalk = undefined;
  cache.lastAdmission = undefined;
  cache.unchanged = false;
  // Retain no denials. Verify membership under the current exclusions. Even
  // equal-size swaps must fall back to the ordered walk for diagnostics.
  if (previous !== undefined && previous.vaultPath === vaultPath &&
      previous.files === cache.files && previous.fileCount === cache.files.size &&
      previous.limits.walk_files === state.limits.walk_files &&
      previous.limits.walk_bytes === state.limits.walk_bytes &&
      verifyUnchangedFast(vaultPath, cache.files, excluded, state.fastLstat, null, false)) {
    cache.lastAdmission = previous;
    cache.unchanged = true;
    return [];
  }
  state.admissionOnly = true;
  state.allSettledInCache = true;
  walk(state, vaultPath, "", 0);
  cache.files = state.remembered;
  if (state.allSettledInCache && !state.truncated && state.skipped.length === 0) {
    cache.lastAdmission = { vaultPath, limits: state.limits, files: cache.files, fileCount: cache.files.size };
  }
  const { fatal } = splitServingSkips(state.skipped);
  return fatal.sort((left, right) => compareName(left.relPath, right.relPath));
}

export function listCanonPagesReport(
  vaultPath: string,
  cache?: CanonPageCache,
  excludedPaths: ReadonlySet<string> = new Set(),
  options: ListCanonPagesOptions = {},
): CanonPageReport {
  const includeArchived = options.include_archived !== false;
  const includeBody = options.include_body !== false;
  const shouldTrackCapacity = excludedPaths.size === 0 && includeArchived && options.track_capacity !== false;

  if (cache !== undefined) cache.lastAdmission = undefined;
  // Reuse a settled page report only after checking the matching scope.
  if (cache !== undefined && includeBody && !shouldTrackCapacity && cache.lastWalk?.canFastVerify === true) {
    const prev = cache.lastWalk;
    if (
      prev.vaultPath === vaultPath &&
      prev.includeArchived === includeArchived &&
      prev.fileCount === cache.files.size
    ) {
      const limits = loadCanonLimits(vaultPath);
      const limitsKey = `${limits.walk_files}:${limits.walk_bytes}`;
      const excludedKey = excludedPaths.size === 0 ? "" : [...excludedPaths].sort(compareName).join("\0");
      if (prev.limitsKey === limitsKey && prev.excludedKey === excludedKey) {
        const signatures = options.skip_signatures === true ? null : new Map<string, string>();
        if (verifyUnchangedFast(vaultPath, cache.files, excludedPaths, getFastLstat(vaultPath), signatures, includeArchived)) {
          cache.unchanged = true;
          const clone = options.clone_frontmatter !== false;
          const pages = clone
            ? prev.cleanPages.map((p) => ({
                id: p.id,
                path: p.path,
                relPath: p.relPath,
                data: cloneFrontmatter(p.data),
                body: p.body,
                contentHash: p.contentHash,
              }))
            : prev.cleanPages;
          const skipped = clone ? prev.skipped.map((s) => ({ ...s })) : prev.skipped;
          return {
            pages,
            skipped,
            truncated: prev.truncated,
            signatures: signatures ?? new Map(),
            scanned_files: prev.scanned_files,
            scanned_bytes: prev.scanned_bytes,
          };
        }
      }
    }
  }

  const prevCacheSize = cache?.files.size ?? 0;
  const state = newWalkState(vaultPath, cache ?? null, false, excludedPaths, options);
  if (shouldTrackCapacity) {
    state.capacity = beginCapacityInventory(vaultPath);
  }
  walk(state, vaultPath, "", 0);
  if (state.duplicateIds.size > 0) {
    state.pages = state.pages.filter((entry) => !state.duplicateIds.has(entry.id));
    if (state.cleanPages !== null) {
      state.cleanPages = state.cleanPages.filter((entry) => !state.duplicateIds.has(entry.id));
    }
  }
  state.capacity?.finish(!state.truncated && fatalCanonSkips(state.skipped).length === 0);
  state.skipped.sort((left, right) => compareName(left.relPath, right.relPath));

  if (cache !== undefined && state.includeBody) {
    const limitsKey = `${state.limits.walk_files}:${state.limits.walk_bytes}`;
    const excludedKey = excludedPaths.size === 0 ? "" : [...excludedPaths].sort(compareName).join("\0");
    const skippedKey =
      state.skipped.length === 0
        ? ""
        : state.skipped.map((entry) => `${entry.relPath}\0${entry.code}\0${entry.reason}`).join("\n");
    const prev = cache.lastWalk;
    const unchanged =
      prev !== undefined &&
      state.allCacheHits &&
      prev.vaultPath === vaultPath &&
      prev.includeArchived === state.includeArchived &&
      prev.limitsKey === limitsKey &&
      prev.excludedKey === excludedKey &&
      prev.fileCount === prevCacheSize &&
      prev.fileCount === state.remembered.size &&
      prev.pageCount === state.pages.length &&
      prev.skippedKey === skippedKey &&
      prev.truncated === state.truncated;
    cache.unchanged = unchanged;
    if (!unchanged) {
      cache.files = state.remembered;
      cache.version += 1;
      cache.lastWalk = {
        vaultPath,
        includeArchived: state.includeArchived,
        limitsKey,
        excludedKey,
        fileCount: state.remembered.size,
        pageCount: state.pages.length,
        skippedKey,
        truncated: state.truncated,
        canFastVerify: state.allSettledInCache && !state.truncated,
        cleanPages: state.cleanPages ?? state.pages,
        skipped: state.skipped.map((s) => ({ ...s })),
        scanned_files: state.files,
        scanned_bytes: state.bytes,
      };
    }
  } else if (cache !== undefined) {
    cache.unchanged = false;
  }

  return {
    pages: state.pages,
    skipped: state.skipped,
    truncated: state.truncated,
    signatures: state.signatures,
    scanned_files: state.files,
    scanned_bytes: state.bytes,
  };
}

/**
 * What a walk would look at, without reading or parsing any file: the stat
 * signature of every markdown file. Two equal maps mean no page changed.
 */
export function scanCanonSignatures(vaultPath: string): ReadonlyMap<string, string> {
  const state = newWalkState(vaultPath, null, true);
  walk(state, vaultPath, "", 0);
  return state.signatures;
}

/**
 * Everything a walk would look at as one value, without reading any file: the
 * scan limits and every markdown file's stat signature. It is null while a
 * file's status changed within RACY_WINDOW_MS of `now`: such a file may change
 * again in the same timestamp tick and keep its size, so its signature cannot
 * yet vouch that a later equal signature means equal bytes. Equal stamps mean
 * no page was edited, added, removed, renamed or replaced in between.
 */
export function canonFilesStamp(vaultPath: string, now: number = Date.now()): string | null {
  const state = newWalkState(vaultPath, null, true);
  walk(state, vaultPath, "", 0);
  if (state.newestChangeMs + RACY_WINDOW_MS > now) return null;
  return JSON.stringify([state.limits, state.truncated, state.skipped, [...state.signatures]]);
}

export function listCanonPages(vaultPath: string): CanonPage[] {
  return listCanonPagesReport(vaultPath).pages;
}

/**
 * Parse, identity, and I/O failures make a vault walk incomplete.
 * Schema-invalid and oversized files are withheld; they do not abort rebuild.
 */
export function fatalCanonSkips(
  skipped: readonly SkippedPage[],
): SkippedPage[] {
  return skipped.filter(
    (entry) => entry.code !== "invalid" && entry.code !== "oversize",
  );
}

/**
 * Serving splits the fatal skips in two. One page file that cannot be read, a
 * symlink included, is withheld on its own and named, because it says nothing
 * about the rest of the vault. Everything else (a page that will not parse, a
 * directory that cannot be listed, a duplicate id, a truncated walk) may hide
 * pages or their meaning and stays fatal.
 */
export function splitServingSkips(skipped: readonly SkippedPage[]): {
  fatal: SkippedPage[];
  withheld: SkippedPage[];
} {
  const fatal: SkippedPage[] = [];
  const withheld: SkippedPage[] = [];
  for (const entry of fatalCanonSkips(skipped)) {
    const singlePage = entry.code === "unreadable" && isCanonPagePath(entry.relPath);
    (singlePage ? withheld : fatal).push(entry);
  }
  return { fatal, withheld };
}

/** Stable hash of live page identity and path. Shared by search and graph stamps. */
export function canonPagesHash(pages: readonly Pick<CanonPage, "id" | "relPath">[]): string {
  const material = pages
    .map((page) => `${page.id}\t${page.relPath}`)
    .sort()
    .join("\n");
  return new Bun.CryptoHasher("sha256").update(material).digest("hex");
}

export function findPageById(vaultPath: string, id: string): CanonPage | null {
  return listCanonPages(vaultPath).find((page) => page.id === id) ?? null;
}
