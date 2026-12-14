import { constants } from "node:fs";
import type { Dirent } from "node:fs";
import { lstat, open, readdir, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { KizukiError } from "./errors";
import {
  boundedFile,
  firstLineOf,
  headOf,
  notARegularFile,
  openFile,
  readReason,
  statRegularFile,
} from "./read";
import type { BoundedFile } from "./read";
import { MAX_EXPORT_BYTES, errorMessage, misconfiguredError, safeFilename } from "./util";

export interface ExportFolder {
  path: string;
  dev: number;
  ino: number;
}

const DESCRIPTOR_DIRECTORY = "/proc/self/fd";
let descriptorPaths: Promise<boolean> | undefined;

function descriptorPathsAvailable(): Promise<boolean> {
  return (descriptorPaths ??= stat(DESCRIPTOR_DIRECTORY).then(() => true, () => false));
}

export async function exportFolder(path: string): Promise<ExportFolder | null> {
  try {
    const info = await lstat(path);
    return info.isDirectory() ? { path, dev: info.dev, ino: info.ino } : null;
  } catch {
    return null;
  }
}

async function openFolder(folder: ExportFolder): Promise<FileHandle> {
  const handle = await open(folder.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const info = await handle.stat().catch(async (error: unknown) => {
    await handle.close();
    throw error;
  });
  if (!info.isDirectory() || info.dev !== folder.dev || info.ino !== folder.ino) {
    await handle.close();
    throw new Error("the export folder was replaced while it was read");
  }
  return handle;
}

async function childPath(folder: ExportFolder, handle: FileHandle, name: string): Promise<string> {
  return (await descriptorPathsAvailable()) ? `${DESCRIPTOR_DIRECTORY}/${handle.fd}/${name}` : join(folder.path, name);
}

async function withOptionalFolder<T>(
  folder: ExportFolder,
  name: string,
  fn: (at: string) => Promise<T | null>,
): Promise<T | null> {
  if (safeFilename(name) === null) return null;
  let handle: FileHandle;
  try {
    handle = await openFolder(folder);
  } catch {
    return null;
  }
  try {
    return await fn(await childPath(folder, handle, name));
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

export async function folderEntries(folder: ExportFolder): Promise<Dirent[]> {
  const handle = await openFolder(folder);
  try {
    const at = (await descriptorPathsAvailable()) ? `${DESCRIPTOR_DIRECTORY}/${handle.fd}` : folder.path;
    return await readdir(at, { withFileTypes: true });
  } finally {
    await handle.close();
  }
}

export async function readExportEntries(folder: ExportFolder, connectorId: string): Promise<Dirent[]> {
  try {
    return await folderEntries(folder);
  } catch (error) {
    throw misconfiguredError(connectorId, `cannot read ${folder.path}: ${errorMessage(error)}`);
  }
}

export async function folderSubdirectory(folder: ExportFolder, name: string): Promise<ExportFolder | null> {
  return withOptionalFolder(folder, name, async (at) => {
    const info = await lstat(at);
    return info.isDirectory() ? { path: join(folder.path, name), dev: info.dev, ino: info.ino } : null;
  });
}

export async function statFolderFile(folder: ExportFolder, name: string): Promise<{ byte_size: number } | null> {
  return withOptionalFolder(folder, name, statRegularFile);
}

async function openFolderFile(
  folder: ExportFolder,
  name: string,
  connectorId: string,
  label: string,
): Promise<FileHandle> {
  if (safeFilename(name) === null) throw notARegularFile(label, connectorId);
  let directory: FileHandle;
  try {
    directory = await openFolder(folder);
  } catch (error) {
    throw new KizukiError("misconfigured", `${connectorId}: cannot read ${label}: ${readReason(error)}`, { cause: error });
  }
  try {
    return await openFile(await childPath(folder, directory, name), connectorId, label);
  } finally {
    await directory.close();
  }
}

export async function readFolderFile(
  folder: ExportFolder,
  name: string,
  connectorId: string,
  maxBytes = MAX_EXPORT_BYTES,
  label = name,
): Promise<BoundedFile> {
  return boundedFile(await openFolderFile(folder, name, connectorId, label), connectorId, maxBytes, label);
}

export async function readFolderFirstLine(
  folder: ExportFolder,
  name: string,
  connectorId: string,
  label = name,
): Promise<string> {
  return firstLineOf(await openFolderFile(folder, name, connectorId, label), connectorId, label);
}

export async function readFolderHead(
  folder: ExportFolder,
  name: string,
  connectorId: string,
  windowBytes: number,
  label = name,
): Promise<Buffer> {
  return headOf(await openFolderFile(folder, name, connectorId, label), connectorId, label, windowBytes);
}
