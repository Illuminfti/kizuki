import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync } from "node:fs";
import { join } from "node:path";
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

/**
 * What a walk learned from one file's bytes, remembered against the file's
 * stat signature so an unchanged file is not read and parsed again.
 */
interface ParsedFile {
  signature: string;
  contentHash: string;
  data: Record<string, unknown>;
  body: string;
  /** First schema error, so an unchanged file is not validated again. */
  invalid: string | null;
  /** True when frontmatter status is "archived". */
  archived?: boolean;
  /** False for lightweight archived stubs remembered during live-only walks. */
  full?: boolean;
}

const ARCHIVED_STUB_DATA: Record<string, unknown> = Object.freeze({ status: "archived" });

/** Fast deep clone for YAML frontmatter values (replaces slow structuredClone). */
export function cloneFrontmatter(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key in data) {
    if (Object.prototype.hasOwnProperty.call(data, key)) {
      out[key] = cloneFrontmatterValue(data[key]);
    }
  }
  return out;
}

function cloneFrontmatterValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const copy = new Array(value.length);
    for (let i = 0; i < value.length; i++) copy[i] = cloneFrontmatterValue(value[i]);
    return copy;
  }
  if (value instanceof Date) return new Date(value.getTime());
  const out: Record<string, unknown> = {};
  const rec = value as Record<string, unknown>;
  for (const key in rec) {
    if (Object.prototype.hasOwnProperty.call(rec, key)) {
      out[key] = cloneFrontmatterValue(rec[key]);
    }
  }
  return out;
}

/**
 * A caller-owned memo of parsed pages for one vault. It is a speed-up only:
 * a walk with and without it returns the same report.
 */
export interface CanonPageCache {
  files: Map<string, ParsedFile>;
}

export function createCanonPageCache(): CanonPageCache {
  return { files: new Map() };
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
}

function withholdDuplicate(
  state: WalkState,
  id: string,
  firstPath: string,
  relPath: string,
): void {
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
  let size: number;
  let signature: string;
  let changedMs: number;
  try {
    const stat = observedStat ?? lstatSync(path, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isFile()) {
      if (!state.includeArchived && !reserveFile(state)) return;
      state.skipped.push(skip(relPath, "unreadable", "unreadable: not a regular file"));
      state.signatures.set(relPath, "not-a-file");
      return;
    }
    size = Number(stat.size);
    changedMs = Number((stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs) / 1_000_000n);
    state.newestChangeMs = Math.max(state.newestChangeMs, Number(stat.ctimeNs / 1_000_000n));
    signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (error) {
    if (!state.includeArchived && !reserveFile(state)) return;
    state.skipped.push(skip(relPath, "unreadable", `unreadable: ${fsCode(error)}`));
    state.signatures.set(relPath, "unreadable");
    return;
  }
  state.signatures.set(relPath, signature);
  if (state.statOnly) return;

  const remembered = state.cache?.files.get(path);
  // O(1) stat hit for unchanged archived files (normal or oversized) during live-only walks.
  if (!state.includeArchived && remembered !== undefined && remembered.signature === signature && remembered.archived === true) {
    state.signatures.delete(relPath);
    if (state.cache !== null && state.includeBody) state.remembered.set(path, remembered);
    return;
  }

  if (size > MAX_CANON_PAGE_BYTES) {
    if (!state.includeArchived) {
      const readAtMs = state.cache !== null && state.includeBody ? Date.now() : 0;
      if (hasArchivedHeader(path)) {
        state.signatures.delete(relPath);
        if (state.cache !== null && state.includeBody && changedMs + RACY_WINDOW_MS <= readAtMs) {
          state.remembered.set(path, {
            signature,
            contentHash: "",
            data: ARCHIVED_STUB_DATA,
            body: "",
            invalid: null,
            archived: true,
            full: false,
          });
        }
        return;
      }
    }
    if (!state.includeArchived && !reserveFile(state)) return;
    state.skipped.push(
      skip(relPath, "oversize", `exceeds ${MAX_CANON_PAGE_BYTES} bytes`),
    );
    return;
  }
  if (state.includeArchived && state.bytes + size > state.limits.walk_bytes) {
    state.truncated = true;
    state.skipped.push(
      skip(relPath, "too_many", `vault exceeds ${state.limits.walk_bytes} scanned bytes; raise max_scan_bytes under [canon] in .kizuki/serve.toml`),
    );
    return;
  }

  let file: ParsedFile;
  if (remembered !== undefined && remembered.signature === signature && remembered.full !== false) {
    file = remembered;
    if (state.includeArchived) state.bytes += size;
  } else {
    const readAtMs = state.cache !== null && state.includeBody ? Date.now() : 0;
    try {
      const bytes = readFileSync(path);
      if (state.includeArchived) state.bytes += bytes.byteLength;
      size = bytes.byteLength;
      if (state.includeBody) {
        const parsed = parseFrontmatter(bytes.toString("utf8"));
        const isArchived = parsed.data["status"] === "archived";
        const settledSig = state.cache !== null && changedMs + RACY_WINDOW_MS <= readAtMs ? signature : "";
        if (!state.includeArchived && isArchived) {
          // Classify archived files without hashing bytes or validating live schema,
          // and remember their stat signature so subsequent walks avoid re-reading disk.
          state.signatures.delete(relPath);
          if (state.cache !== null && settledSig !== "") {
            state.remembered.set(path, {
              signature: settledSig,
              contentHash: "",
              data: ARCHIVED_STUB_DATA,
              body: "",
              invalid: null,
              archived: true,
              full: false,
            });
          }
          return;
        }
        file = {
          // An empty signature never matches: see RACY_WINDOW_MS.
          signature: settledSig,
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
        if (!state.includeArchived && isArchived) {
          state.signatures.delete(relPath);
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
    } catch (error) {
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
      state.signatures.delete(relPath);
      if (state.cache !== null && state.includeBody && file.signature !== "") {
        state.remembered.set(path, {
          signature: file.signature,
          contentHash: "",
          data: ARCHIVED_STUB_DATA,
          body: "",
          invalid: null,
          archived: true,
          full: false,
        });
      }
      return;
    }
    if (!reserveFile(state)) return;
    if (state.bytes + size > state.limits.walk_bytes) {
      state.truncated = true;
      state.skipped.push(skip(".", "too_many", `vault exceeds ${state.limits.walk_bytes} scanned bytes; raise max_scan_bytes under [canon] in .kizuki/serve.toml`));
      return;
    }
    state.bytes += size;
  }
  // A remembered file hands out a copy: no caller can change what the next
  // walk is given.
  const parsed = state.cache === null
    ? file
    : { data: cloneFrontmatter(file.data), body: state.includeBody ? file.body : "" };
  if (state.cache !== null && state.includeBody && file.signature !== "") state.remembered.set(path, file);
  const { contentHash } = file;

  const rawId = parsed.data["id"];
  const id = typeof rawId === "string" && rawId.length > 0 ? rawId : null;
  if (id !== null) {
    const firstPath = state.seen.get(id);
    if (firstPath !== undefined) {
      withholdDuplicate(state, id, firstPath, relPath);
      return;
    }
    state.seen.set(id, relPath);
  }

  if (file.invalid !== null) {
    state.skipped.push(skip(relPath, "invalid", file.invalid));
    return;
  }
  if (id === null) {
    state.skipped.push(skip(relPath, "invalid", "id: must be a non-empty string"));
    return;
  }

  state.pages.push({
    id,
    path,
    relPath,
    data: parsed.data,
    body: parsed.body,
    contentHash,
  });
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
    const relPath = relDirectory || ".";
    state.skipped.push(skip(relPath, "unreadable", `unreadable: ${fsCode(error)}`));
    return;
  }

  for (const entry of entries) {
    if (state.truncated) return;
    if (depth === 0 && (entry.name === ".kizuki" || entry.name === "archive")) continue;
    const target = join(directory, entry.name);
    const relPath = relDirectory === "" ? entry.name : `${relDirectory}/${entry.name}`;
    if (state.excludedPaths.has(relPath)) continue;
    if (entry.isSymbolicLink()) {
      if (isCanonPagePath(relPath)) {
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
        state.skipped.push(
          skip(relPath, "too_deep", `exceeds ${MAX_CANON_DEPTH} path segments`),
        );
        continue;
      }
      walk(state, target, relPath, depth + 1);
      continue;
    }
    if (!entry.isFile() || !isCanonPagePath(relPath)) {
      continue;
    }
    if (depth + 1 > MAX_CANON_DEPTH) {
      state.skipped.push(
        skip(relPath, "too_deep", `exceeds ${MAX_CANON_DEPTH} path segments`),
      );
      continue;
    }
    considerFile(state, target, relPath);
  }
}

function newWalkState(vaultPath: string, cache: CanonPageCache | null, statOnly: boolean, excludedPaths: ReadonlySet<string> = new Set(), options: ListCanonPagesOptions = {}): WalkState {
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
    includeBody: options.include_body !== false,
    truncated: false,
    cache,
    excludedPaths,
    remembered: new Map(),
    signatures: new Map(),
    newestChangeMs: 0,
    statOnly,
  };
}

export function listCanonPagesReport(
  vaultPath: string,
  cache?: CanonPageCache,
  excludedPaths: ReadonlySet<string> = new Set(),
  options: ListCanonPagesOptions = {},
): CanonPageReport {
  const state = newWalkState(vaultPath, cache ?? null, false, excludedPaths, options);
  if (excludedPaths.size === 0 && options.include_archived !== false && options.track_capacity !== false) {
    state.capacity = beginCapacityInventory(vaultPath);
  }
  walk(state, vaultPath, "", 0);
  if (state.duplicateIds.size > 0) {
    state.pages = state.pages.filter((entry) => !state.duplicateIds.has(entry.id));
  }
  state.capacity?.finish(!state.truncated && fatalCanonSkips(state.skipped).length === 0);
  if (cache !== undefined && state.includeBody) cache.files = state.remembered;
  state.skipped.sort((left, right) => compareName(left.relPath, right.relPath));
  return { pages: state.pages, skipped: state.skipped, truncated: state.truncated, signatures: state.signatures, scanned_files: state.files, scanned_bytes: state.bytes };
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
