import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { KizukiError } from "./errors";
import { isErrno } from "./util";

const VAULT_MARKER = ".kizuki";
const MAX_ANCESTORS = 256;

export function refuseVaultSource(): never {
  throw new KizukiError("misconfigured", "source_contains_kizuki_vault: choose an independent source folder outside Kizuki canon, archives and control data");
}

async function hasVaultMarker(directory: string): Promise<boolean> {
  try {
    await lstat(path.join(directory, VAULT_MARKER));
    return true;
  } catch (error) {
    if (isErrno(error, "ENOENT")) return false;
    throw error;
  }
}

export async function assertOutsideVault(directory: string): Promise<void> {
  let current = directory;
  for (let depth = 0; depth < MAX_ANCESTORS; depth++) {
    if (await hasVaultMarker(current)) refuseVaultSource();
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
  throw new KizukiError("misconfigured", "source_path_depth: source ancestry exceeds the verification bound");
}

export async function assertFileOutsideVault(file: string): Promise<void> {
  let resolved: string;
  try {
    resolved = await realpath(file);
  } catch {
    return;
  }
  await assertOutsideVault(path.dirname(resolved));
}
