import { constants } from "node:fs";
import type { Dirent } from "node:fs";
import { open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { KizukiError } from "../errors";
import { matchesGlob } from "../legacy/coerce";
import { MAPPING_FILE_NAME } from "../legacy/mapping-file";
import { compareStrings, errorMessage, isErrno, misconfiguredError } from "../util";
import { assertOutsideVault, refuseVaultSource } from "../vault-boundary";
import { LEGACY_WIKI_CONNECTOR_ID } from "./mapping";

const MAX_FILES = 50_000;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_DEPTH = 16;
const MARKDOWN = /\.(?:md|markdown)$/i;
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export type SkipReason = "symlink" | "not_utf8" | "too_large" | "unreadable" | "ignored" | "depth";
export interface LegacyWikiFile { relpath: string; content: string; mtimeMs: number; size: number; }
export interface Skipped { relpath: string; reason: SkipReason; kind: "file" | "directory"; }
export interface ScanResult {
  files: LegacyWikiFile[];
  skipped: Skipped[];
  truncated: boolean;
  omitted?: { dot_entries: number; mapping_file: number };
}
export type FileRead = { file: Omit<LegacyWikiFile, "relpath"> } | { reason: SkipReason };

interface Walk {
  root: string;
  ignore: string[];
  files: LegacyWikiFile[];
  skipped: Skipped[];
  considered: number;
  hidden: number;
  maxHidden: number;
  truncated: boolean;
  omitted: { dot_entries: number; mapping_file: number };
}

const relative = (root: string, absolute: string): string => path.relative(root, absolute).split(path.sep).join("/");

export async function readWikiFile(absolute: string): Promise<FileRead> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(absolute, OPEN_FLAGS);
  } catch (error) {
    return { reason: isErrno(error, "ELOOP") ? "symlink" : "unreadable" };
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return { reason: "unreadable" };
    if (info.size > MAX_FILE_BYTES) return { reason: "too_large" };
    const buffer = Buffer.alloc(info.size + 1);
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    if (filled > MAX_FILE_BYTES) return { reason: "too_large" };
    if (filled > info.size) return { reason: "unreadable" };
    let content: string;
    try {
      content = utf8.decode(buffer.subarray(0, filled));
    } catch {
      return { reason: "not_utf8" };
    }
    return { file: { content, mtimeMs: info.mtimeMs, size: filled } };
  } catch {
    return { reason: "unreadable" };
  } finally {
    await handle.close();
  }
}

export async function confinedDirectory(root: string, absolute: string): Promise<string | null> {
  try {
    const resolved = await realpath(absolute);
    return resolved === root || resolved.startsWith(`${root}${path.sep}`) ? resolved : null;
  } catch {
    return null;
  }
}

async function walkDirectory(walk: Walk, directory: string, depth: number, collect = true): Promise<void> {
  if (walk.truncated) return;
  if (depth > MAX_DEPTH) {
    if (collect) walk.skipped.push({ relpath: relative(walk.root, directory), reason: "depth", kind: "directory" });
    return;
  }
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (depth === 0) throw error;
    if (collect) walk.skipped.push({ relpath: relative(walk.root, directory), reason: "unreadable", kind: "directory" });
    return;
  }
  if (entries.some((e) => e.name === ".kizuki")) refuseVaultSource();
  entries.sort((a, b) => compareStrings(a.name, b.name));
  for (const entry of entries) {
    if (walk.truncated) return;
    if (entry.name.startsWith(".")) {
      walk.omitted.dot_entries += 1;
      continue;
    }
    if (entry.name === MAPPING_FILE_NAME) {
      walk.omitted.mapping_file += 1;
      continue;
    }
    if (!collect) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (walk.hidden >= walk.maxHidden) {
        throw new KizukiError("misconfigured", "source_path_depth: ignored folders exceed the verification bound");
      }
      walk.hidden += 1;
    } else if (walk.considered >= MAX_FILES) {
      walk.truncated = true;
      return;
    } else {
      walk.considered += 1;
    }
    const absolute = path.join(directory, entry.name);
    const relpath = relative(walk.root, absolute);
    if (entry.isSymbolicLink()) {
      if (collect) walk.skipped.push({ relpath, reason: "symlink", kind: "file" });
      continue;
    }
    if (entry.isDirectory()) {
      const ignored = !collect || walk.ignore.some((p) => matchesGlob(relpath, p));
      if (ignored && collect) walk.skipped.push({ relpath, reason: "ignored", kind: "directory" });
      const inside = await confinedDirectory(walk.root, absolute);
      if (inside === null) {
        if (collect && !ignored) walk.skipped.push({ relpath, reason: "symlink", kind: "directory" });
        continue;
      }
      await walkDirectory(walk, inside, depth + 1, !ignored);
      continue;
    }
    if (!collect || !entry.isFile() || !MARKDOWN.test(entry.name)) continue;
    if (walk.ignore.some((p) => matchesGlob(relpath, p))) {
      walk.skipped.push({ relpath, reason: "ignored", kind: "file" });
      continue;
    }
    const result = await readWikiFile(absolute);
    if ("reason" in result) walk.skipped.push({ relpath, reason: result.reason, kind: "file" });
    else walk.files.push({ relpath, ...result.file });
  }
}

export async function scanLegacyWiki(root: string, ignore: string[], maxHidden = MAX_FILES): Promise<ScanResult> {
  const walk: Walk = {
    root, ignore, files: [], skipped: [], considered: 0, hidden: 0, maxHidden,
    truncated: false, omitted: { dot_entries: 0, mapping_file: 0 },
  };
  try {
    const info = await stat(root);
    if (!info.isDirectory()) throw misconfiguredError(LEGACY_WIKI_CONNECTOR_ID, `path is not a directory: ${root}`);
    walk.root = await realpath(root);
    await assertOutsideVault(walk.root);
    await walkDirectory(walk, walk.root, 0);
  } catch (error) {
    if (error instanceof KizukiError) throw error;
    throw misconfiguredError(LEGACY_WIKI_CONNECTOR_ID, `cannot read ${root}: ${errorMessage(error)}`, error);
  }
  walk.files.sort((a, b) => compareStrings(a.relpath, b.relpath));
  walk.skipped.sort((a, b) => compareStrings(a.relpath, b.relpath));
  return { files: walk.files, skipped: walk.skipped, truncated: walk.truncated, omitted: walk.omitted };
}
