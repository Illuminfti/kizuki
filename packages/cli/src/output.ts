import { writeSync } from "node:fs";
import { sanitize } from "../../core/src/terminal-text";
import type { RunResult } from "../../core/src/ingest/run";

export type CliJsonStatus = "ok" | "degraded" | "error";

export interface CliJsonError {
  code: string;
  message: string;
}

export interface CliJsonEnvelope<T> {
  schema: string;
  status: CliJsonStatus;
  data: T;
  degraded: string[];
  warnings: string[];
  error?: CliJsonError;
}

/**
 * Write every byte of `text` to a descriptor before returning. `process.stdout`
 * is asynchronous on a pipe and the CLI ends with `process.exit`, which cut a
 * large `--json` document off at the pipe buffer. A reader that has gone away
 * (EPIPE) ends the output quietly, as it does for any Unix tool.
 */
export function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text);
  let offset = 0;
  while (offset < bytes.length) {
    try {
      offset += writeSync(fd, bytes, offset);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPIPE") return;
      if (code !== "EAGAIN") throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    }
  }
}

export function clean(text: string): string {
  return sanitize(text).replace(/\s+/g, " ").trim();
}

export function jsonEnvelope<T>(
  command: string,
  status: CliJsonStatus,
  data: T,
  extras: {
    degraded?: string[];
    warnings?: string[];
    error?: CliJsonError;
  } = {},
): string {
  const body: CliJsonEnvelope<T> = {
    schema: `kizuki.cli.${command}/v1`,
    status,
    data,
    degraded: extras.degraded ?? [],
    warnings: extras.warnings ?? [],
  };
  if (extras.error !== undefined) body.error = extras.error;
  return JSON.stringify(body);
}

export function table(rows: string[][]): string[] {
  if (rows.length === 0) return [];
  const widths: number[] = [];
  for (const row of rows) {
    for (let column = 0; column < row.length; column += 1) {
      const width = row[column]?.length ?? 0;
      widths[column] = Math.max(widths[column] ?? 0, width);
    }
  }
  return rows.map((row) =>
    row
      .map((value, column) =>
        column < row.length - 1
          ? value.padEnd(widths[column] ?? value.length)
          : value,
      )
      .join("  ")
      .trimEnd(),
  );
}

export function formatRunCounts(result: RunResult): string {
  return [
    `events_stored=${result.stored}`,
    `duplicates=${result.duplicates}`,
    ...(result.suppressed === undefined ? [] : [`suppressed=${result.suppressed}`]),
    `proposals_created=${result.proposals_created}`,
    `withdrawn=${result.withdrawn}`,
    `retractions_filed=${result.retractions_filed}`,
    `errors=${result.errors.length}`,
  ].join(" ");
}

export function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message === "app_browser_unavailable") {
    const desktop = process.platform === "linux"
      ? "Use a graphical Linux desktop with a default web browser and /usr/bin/xdg-open (usually supplied by xdg-utils)."
      : process.platform === "darwin"
        ? "Use your macOS desktop with a default web browser and /usr/bin/open available."
        : "The local app requires a supported Linux desktop or macOS with a default web browser.";
    return `${message}: ${desktop} Check the default browser, then retry the app command. --no-open is diagnostic; its printed address does not sign you in.`;
  }
  if (message === "canon_files_unsafe") {
    return `${message}: the workspace or a folder above it is a symlink, is not owned by you, or is writable by another user or group. Make each folder yours and not group- or world-writable (for example chmod go-w FOLDER), then run the same command again.`;
  }
  return message;
}
