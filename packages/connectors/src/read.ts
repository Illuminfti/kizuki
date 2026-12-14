import { constants, readSync } from "node:fs";
import { lstat, open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { KizukiError } from "./errors";
import { MAX_EXPORT_BYTES, errorMessage, isErrno } from "./util";

const MAX_HEADER_BYTES = 64 * 1024;
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

export interface BoundedFile {
  text: string;
  byte_size: number;
}

export function notARegularFile(label: string, connectorId: string): KizukiError {
  return new KizukiError("misconfigured", `${connectorId}: not a regular file: ${label}`);
}

export function readReason(error: unknown): string {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : errorMessage(error);
}

function overLimit(label: string, connectorId: string, maxBytes: number): KizukiError {
  return new KizukiError("misconfigured", `${connectorId}: ${label} exceeds the ${maxBytes} byte import limit`);
}

function growBuffer(bytes: Buffer, capacity: number): Buffer {
  const grown = Buffer.alloc(capacity);
  bytes.copy(grown);
  return grown;
}

function decodeStrictUtf8(bytes: Uint8Array, connectorId: string, label: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    throw new KizukiError("parse_error", `${connectorId}: ${label} is not valid UTF-8`, { cause: error });
  }
}

async function fill(handle: FileHandle, bytes: Buffer, from: number, through: number): Promise<number> {
  let at = from;
  while (at < through) {
    const { bytesRead } = await handle.read(bytes, at, through - at, at);
    if (bytesRead === 0) return at;
    at += bytesRead;
  }
  return at;
}

export async function readBoundedBytes(
  handle: FileHandle,
  maxBytes: number,
  connectorId: string,
  label: string,
  expected = 0,
): Promise<Buffer> {
  const limit = maxBytes + 1;
  let capacity = Math.min(Math.max(expected, 0) + 1, limit);
  let bytes: Buffer = Buffer.alloc(capacity);
  let total = 0;
  for (;;) {
    if (total === capacity) {
      if (capacity === limit) break;
      capacity = Math.min(capacity * 2, limit);
      bytes = growBuffer(bytes, capacity);
    }
    const read = await fill(handle, bytes, total, capacity);
    if (read === total) break;
    total = read;
  }
  if (total > maxBytes) throw overLimit(label, connectorId, maxBytes);
  return bytes.subarray(0, total);
}

export function readBoundedFd(
  fd: number,
  maxBytes: number,
  connectorId: string,
  label: string,
  expected = 0,
): Buffer {
  const limit = maxBytes + 1;
  let capacity = Math.min(Math.max(expected, 0) + 1, limit);
  let bytes: Buffer = Buffer.alloc(capacity);
  let total = 0;
  for (;;) {
    if (total === capacity) {
      if (capacity === limit) break;
      capacity = Math.min(capacity * 2, limit);
      bytes = growBuffer(bytes, capacity);
    }
    const bytesRead = readSync(fd, bytes, total, capacity - total, total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  if (total > maxBytes) throw overLimit(label, connectorId, maxBytes);
  return bytes.subarray(0, total);
}

export async function openFile(path: string, connectorId: string, label: string): Promise<FileHandle> {
  try {
    return await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (isErrno(error, "ELOOP")) throw notARegularFile(label, connectorId);
    throw new KizukiError("misconfigured", `${connectorId}: cannot read ${label}: ${readReason(error)}`, { cause: error });
  }
}

export async function boundedFile(
  handle: FileHandle,
  connectorId: string,
  maxBytes: number,
  label: string,
): Promise<BoundedFile> {
  let bytes: Buffer;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw notARegularFile(label, connectorId);
    if (info.size > maxBytes) throw overLimit(label, connectorId, maxBytes);
    bytes = await readBoundedBytes(handle, maxBytes, connectorId, label, info.size);
  } finally {
    await handle.close();
  }
  const text = decodeStrictUtf8(bytes, connectorId, label);
  const withoutBom = text.startsWith("\uFEFF") ? text.slice(1) : text;
  return { text: withoutBom.replace(/\r\n?/g, "\n"), byte_size: bytes.byteLength };
}

export async function readBoundedUtf8File(
  path: string,
  connectorId: string,
  maxBytes = MAX_EXPORT_BYTES,
  label = path,
): Promise<BoundedFile> {
  return boundedFile(await openFile(path, connectorId, label), connectorId, maxBytes, label);
}

export async function readBoundedUtf8(
  path: string,
  connectorId: string,
  maxBytes = MAX_EXPORT_BYTES,
  label = path,
): Promise<string> {
  return (await readBoundedUtf8File(path, connectorId, maxBytes, label)).text;
}

export async function readFirstLine(
  path: string,
  connectorId: string,
  windowBytes = MAX_HEADER_BYTES,
): Promise<string> {
  return firstLineOf(await openFile(path, connectorId, path), connectorId, path, windowBytes);
}

export async function headOf(
  handle: FileHandle,
  connectorId: string,
  label: string,
  windowBytes: number,
): Promise<Buffer> {
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw notARegularFile(label, connectorId);
    const buffer = Buffer.alloc(windowBytes);
    return buffer.subarray(0, await fill(handle, buffer, 0, windowBytes));
  } finally {
    await handle.close();
  }
}

export async function firstLineOf(
  handle: FileHandle,
  connectorId: string,
  label: string,
  windowBytes = MAX_HEADER_BYTES,
): Promise<string> {
  const window = await headOf(handle, connectorId, label, windowBytes);
  const complete = window.length < windowBytes;
  let start = window.subarray(0, 3).equals(UTF8_BOM) ? 3 : 0;
  while (window[start] === 0x0a || window[start] === 0x0d) start += 1;
  const cut = window.indexOf(0x0a, start);
  if (cut === -1 && !complete) {
    throw new KizukiError("parse_error", `${connectorId}: ${label} has no line break in its first ${windowBytes} bytes`);
  }
  return decodeStrictUtf8(window.subarray(start, cut === -1 ? window.length : cut), connectorId, label).replace(/\r$/, "");
}

export async function statRegularFile(path: string): Promise<{ byte_size: number } | null> {
  try {
    const info = await lstat(path);
    return info.isFile() ? { byte_size: info.size } : null;
  } catch {
    return null;
  }
}
