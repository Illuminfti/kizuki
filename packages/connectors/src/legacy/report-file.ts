import { chmodSync, existsSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, parse, resolve, sep } from "node:path";
import { ulid } from "@kizuki/core";
import { errorMessage, misconfiguredError } from "../util";

const MAX_ANCESTORS = 64;

export interface ReportDestination {
  path: string;
  source: string;
  connectorId: string;
}

function canonical(path: string): string {
  const parent = dirname(path);
  if (!existsSync(parent)) return path;
  try {
    return join(realpathSync(parent), basename(path));
  } catch {
    return path;
  }
}

function vaultAbove(path: string): string | null {
  let directory = dirname(path);
  for (let depth = 0; depth < MAX_ANCESTORS; depth += 1) {
    if (existsSync(join(directory, ".kizuki"))) return directory;
    const up = dirname(directory);
    if (up === directory || up === parse(directory).root) return null;
    directory = up;
  }
  return null;
}

function checkedPath(destination: ReportDestination): string {
  const { connectorId } = destination;
  const absolute = canonical(resolve(destination.path));
  const source = canonical(resolve(destination.source));
  if (absolute === source || absolute.startsWith(`${source}${sep}`)) {
    throw misconfiguredError(connectorId, `report path must be outside the source: ${absolute}`);
  }
  if (absolute.split(sep).includes(".kizuki")) {
    throw misconfiguredError(connectorId, `report path must be outside a .kizuki directory: ${absolute}`);
  }
  const vault = vaultAbove(absolute);
  if (vault !== null) {
    throw misconfiguredError(connectorId, `report path must be outside the vault at ${vault}: ${absolute}`);
  }
  return absolute;
}

export function resolveReportPath(
  report: string | undefined,
  sourcePath: string,
  connectorId: string,
): string | null {
  return report === undefined ? null : checkedPath({ path: report, source: sourcePath, connectorId });
}

export function writeReport(destination: ReportDestination, document: unknown, markdown: () => string): void {
  const path = checkedPath(destination);
  const directory = dirname(path);
  if (!existsSync(directory)) {
    throw misconfiguredError(destination.connectorId, `report parent directory does not exist: ${directory}`);
  }
  const contents = path.endsWith(".json") ? `${JSON.stringify(document, null, 2)}\n` : markdown();
  const temporary = `${path}.${ulid()}.tmp`;
  try {
    writeFileSync(temporary, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
    chmodSync(temporary, 0o600);
    renameSync(temporary, path);
  } catch (error) {
    if (existsSync(temporary)) unlinkSync(temporary);
    throw misconfiguredError(destination.connectorId, `cannot write report ${path}: ${errorMessage(error)}`, error);
  }
}
