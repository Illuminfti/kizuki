import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { KizukiError } from "../errors";
import { sha256Hex } from "../source-id";
import { errorMessage, misconfiguredError } from "../util";

const MAX_MAPPING_BYTES = 1024 * 1024;
export const MAPPING_FILE_NAME = "kizuki-mapping.json";

export interface LoadedMapping {
  raw: unknown;
  hash: string;
  source: "file" | "inline";
}

export function defaultMappingPath(sourcePath: string, kind: "directory" | "file"): string {
  return kind === "directory" ? join(sourcePath, MAPPING_FILE_NAME) : `${sourcePath}.${MAPPING_FILE_NAME}`;
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (typeof value === "object" && value !== null) {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) sorted[key] = sortDeep(source[key]);
    return sorted;
  }
  return value;
}

export function mappingHash(raw: unknown): string {
  return sha256Hex(JSON.stringify(sortDeep(raw)) ?? "null");
}

function readMappingFile(path: string, connectorId: string): unknown {
  if (!existsSync(path)) {
    throw misconfiguredError(connectorId, `mapping file not found: ${path}; see docs/legacy-import.md`);
  }
  let source: string;
  try {
    if (statSync(path).size > MAX_MAPPING_BYTES) {
      throw misconfiguredError(connectorId, `mapping file exceeds ${MAX_MAPPING_BYTES} bytes: ${path}`);
    }
    source = readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof KizukiError) throw error;
    throw misconfiguredError(connectorId, `cannot read mapping file ${path}: ${errorMessage(error)}`, error);
  }
  try {
    return JSON.parse(source) as unknown;
  } catch (error) {
    throw new KizukiError("parse_error", `${connectorId}: mapping file is not valid JSON: ${path}`, { cause: error });
  }
}

export function loadMapping(
  mapping: string | object | undefined,
  fallbackPath: string,
  connectorId: string,
): LoadedMapping {
  if (typeof mapping === "object" && mapping !== null) {
    return { raw: mapping, hash: mappingHash(mapping), source: "inline" };
  }
  const raw = readMappingFile(typeof mapping === "string" ? mapping : fallbackPath, connectorId);
  return { raw, hash: mappingHash(raw), source: "file" };
}
