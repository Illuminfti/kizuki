import { constants } from "node:fs";
import type { Dirent } from "node:fs";
import { open, readdir, realpath, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { MAX_RELPATH_CHARS } from "./cursor";

const MAX_ENTRIES = 50_000;
const MAX_DEPTH = 4;
export const MAX_FILE_BYTES = 512 * 1024 * 1024;
export const MAX_LINE_BYTES = 4 * 1024 * 1024;
const CHUNK_BYTES = 256 * 1024;
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export interface SessionFile { absolute: string; relpath: string; mtime_ms: number; }
export type Counters = Record<string, number>;
export interface Listing { files: SessionFile[]; skipped: Counters; }
export interface FileLine { offset: number; line: number; bytes: number; text: string | null; }

export function count(counters: Counters, key: string, n = 1): void {
  counters[key] = (counters[key] ?? 0) + n;
}

export async function resolveRoot(configured: string): Promise<string | null> {
  try {
    const root = await realpath(configured);
    return (await stat(root)).isDirectory() ? root : null;
  } catch { return null; }
}

export async function listSessionFiles(root: string, includeSubagents: boolean): Promise<Listing> {
  const files: SessionFile[] = [];
  const skipped: Counters = {};
  let considered = 0;

  const walk = async (directory: string, depth: number): Promise<void> => {
    let entries: Dirent[];
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch { count(skipped, "unreadable"); return; }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (considered >= MAX_ENTRIES) { count(skipped, "too_many_entries"); return; }
      considered += 1;
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) { count(skipped, "symlink"); continue; }
      if (entry.isDirectory()) {
        if (entry.name === "subagents" && !includeSubagents) continue;
        if (depth >= MAX_DEPTH) { count(skipped, "depth"); continue; }
        const inside = await realpath(absolute).catch(() => null);
        if (inside !== null && inside.startsWith(`${root}${path.sep}`)) await walk(inside, depth + 1);
        else count(skipped, "symlink");
        continue;
      }
      if (!entry.name.endsWith(".jsonl")) continue;
      if (!entry.isFile()) { count(skipped, "not_regular"); continue; }
      const relpath = path.relative(root, absolute).split(path.sep).join("/");
      if (relpath.length > MAX_RELPATH_CHARS) { count(skipped, "name_too_long"); continue; }
      try { files.push({ absolute, relpath, mtime_ms: Math.floor((await stat(absolute)).mtimeMs) }); }
      catch { count(skipped, "unreadable"); }
    }
  };

  await walk(root, 0);
  files.sort((a, b) => a.mtime_ms - b.mtime_ms || (a.relpath < b.relpath ? -1 : a.relpath > b.relpath ? 1 : 0));
  return { files, skipped };
}

export async function openSessionFile(absolute: string): Promise<{ handle: FileHandle } | { reason: string }> {
  let handle: FileHandle;
  try { handle = await open(absolute, OPEN_FLAGS); }
  catch (error) { return { reason: (error as { code?: unknown }).code === "ELOOP" ? "symlink" : "unreadable" }; }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("not a regular file");
    if (info.size > MAX_FILE_BYTES) { await handle.close(); return { reason: "too_large" }; }
    return { handle };
  } catch {
    await handle.close();
    return { reason: "not_regular" };
  }
}

/** Yields newline-terminated line 1 and lines after `skipLines`; unterminated final lines wait for the next pass. */
export async function* readLines(
  handle: FileHandle,
  skipLines: number,
  startOffset = 0,
  startLine = 0,
  endOffset = MAX_FILE_BYTES,
  chunkBytes = CHUNK_BYTES,
): AsyncGenerator<FileLine> {
  const chunk = Buffer.allocUnsafe(chunkBytes);
  const limit = Math.min(endOffset, MAX_FILE_BYTES);
  let parts: Buffer[] = [], lineBytes = 0, oversized = false, line = startLine, position = startOffset;
  while (position < limit) {
    const { bytesRead } = await handle.read(chunk, 0, Math.min(chunkBytes, endOffset - position), position);
    if (bytesRead === 0) return;
    position += bytesRead;
    const view = chunk.subarray(0, bytesRead);
    let start = 0;
    while (start < bytesRead) {
      const newline = view.indexOf(0x0a, start);
      const end = newline === -1 ? bytesRead : newline;
      lineBytes += end - start;
      if ((line === 0 || line + 1 > skipLines) && !oversized) {
        if (lineBytes > MAX_LINE_BYTES) { oversized = true; parts = []; }
        else parts.push(Buffer.from(view.subarray(start, end)));
      }
      if (newline === -1) break;
      line += 1;
      if (line === 1 || line > skipLines) {
        yield { line, offset: position - bytesRead + newline + 1, bytes: lineBytes + 1, text: oversized ? null : Buffer.concat(parts).toString("utf8") };
      }
      parts = [];
      lineBytes = 0;
      oversized = false;
      start = newline + 1;
    }
  }
}
