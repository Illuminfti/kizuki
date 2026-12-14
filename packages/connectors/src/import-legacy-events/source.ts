import { Database } from "bun:sqlite";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { KizukiError } from "../errors";
import { errorMessage, misconfiguredError } from "../util";
import { IDENTIFIER, LEGACY_EVENTS_CONNECTOR_ID, ROWID_ALIAS } from "./mapping";

export const BATCH_ROWS = 1000;
export const MAX_LINE_BYTES = 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: false });

export type RowProblem = "malformed_json" | "not_an_object" | "line_too_long";
export interface LegacyRow { position: bigint; values: Record<string, unknown> | null; problem?: RowProblem; }
export interface LegacyRowSource {
  kind: "sqlite" | "jsonl";
  columns: string[] | null;
  read(after: bigint, limit: number): LegacyRow[];
  size(): bigint;
  close(): void;
}

const bad = (rule: string, cause?: unknown): KizukiError => misconfiguredError(LEGACY_EVENTS_CONNECTOR_ID, rule, cause);

function quoted(identifier: string): string {
  if (!IDENTIFIER.test(identifier)) throw bad(`unusable identifier: ${identifier}`);
  return `"${identifier.replace(/"/g, '""')}"`;
}

function requestSafeIntegers(statement: object): void {
  if ("safeIntegers" in statement && typeof (statement as { safeIntegers: unknown }).safeIntegers === "function") {
    (statement as { safeIntegers(enabled: boolean): unknown }).safeIntegers(true);
  }
}

function cellValue(value: unknown): unknown {
  if (typeof value !== "bigint") return value;
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
}

export function openSqliteSource(path: string, table: string): LegacyRowSource {
  const name = quoted(table);
  let db: Database;
  try {
    db = new Database(path, { readonly: true });
  } catch (error) {
    throw bad(`cannot open ${path}: ${errorMessage(error)}`, error);
  }
  try {
    const columns = db.query(`PRAGMA table_info(${name})`).all() as { name: string }[];
    if (columns.length === 0) throw bad(`table not found: ${table}`);
    try {
      db.query(`SELECT rowid FROM ${name} LIMIT 0`).all();
    } catch (error) {
      throw bad(`table has no rowid; export it to JSONL: ${table}`, error);
    }
    const names = columns.map((c) => c.name);
    if (names.includes(ROWID_ALIAS)) throw bad(`table declares the reserved column ${ROWID_ALIAS}; export it to JSONL: ${table}`);
    const read = db.query(`SELECT rowid AS ${ROWID_ALIAS}, * FROM ${name} WHERE rowid > ? ORDER BY rowid LIMIT ?`);
    requestSafeIntegers(read);
    const max = db.query(`SELECT max(rowid) AS top FROM ${name}`);
    requestSafeIntegers(max);
    return {
      kind: "sqlite",
      columns: names,
      read(after: bigint, limit: number): LegacyRow[] {
        return (read.all(after, limit) as Record<string, unknown>[]).map((row) => {
          const values: Record<string, unknown> = {};
          for (const col of names) values[col] = cellValue(row[col]);
          return { position: BigInt(row[ROWID_ALIAS] as bigint | number), values };
        });
      },
      size(): bigint {
        const top = (max.get() as { top: bigint | number | null } | null)?.top;
        return top === null || top === undefined ? 0n : BigInt(top);
      },
      close(): void { db.close(); },
    };
  } catch (error) {
    db.close();
    if (error instanceof KizukiError) throw error;
    throw bad(`cannot read ${table}: ${errorMessage(error)}`, error);
  }
}

function decodeLine(line: Uint8Array, position: bigint): LegacyRow {
  const text = utf8.decode(line).replace(/\r$/, "");
  if (text.trim().length === 0) return { position, values: null, problem: "not_an_object" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { position, values: null, problem: "malformed_json" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { position, values: null, problem: "not_an_object" };
  }
  return { position, values: parsed as Record<string, unknown> };
}

export function openJsonlSource(path: string): LegacyRowSource {
  let handle: number;
  try {
    handle = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    throw bad("cannot open regular JSONL source", error);
  }
  let total: number;
  try {
    const info = fstatSync(handle);
    if (!info.isFile() || !Number.isSafeInteger(info.size)) throw bad("JSONL source must be a regular file");
    total = info.size;
  } catch (error) {
    closeSync(handle);
    if (error instanceof KizukiError) throw error;
    throw bad("cannot inspect JSONL source", error);
  }

  let closed = false;
  return {
    kind: "jsonl",
    columns: null,
    read(after: bigint, limit: number): LegacyRow[] {
      if (after < 0n || !Number.isSafeInteger(Number(after))) {
        throw bad("JSONL read offset is out of range");
      }
      const rows: LegacyRow[] = [];
      const buffer = Buffer.alloc(CHUNK_BYTES);
      let offset = Number(after);
      let pending: Uint8Array = new Uint8Array(0);
      let overlong = false;

      const append = (slice: Uint8Array): void => {
        if (overlong) return;
        if (pending.byteLength + slice.byteLength > MAX_LINE_BYTES) {
          overlong = true;
          pending = new Uint8Array(0);
          return;
        }
        const merged = new Uint8Array(pending.byteLength + slice.byteLength);
        merged.set(pending, 0);
        merged.set(slice, pending.byteLength);
        pending = merged;
      };
      const flush = (position: bigint): void => {
        rows.push(overlong ? { position, values: null, problem: "line_too_long" } : decodeLine(pending, position));
        pending = new Uint8Array(0);
        overlong = false;
      };

      while (rows.length < limit && offset < total) {
        const read = readSync(handle, buffer, 0, CHUNK_BYTES, offset);
        if (read === 0) break;
        const chunk = buffer.subarray(0, read);
        let cursor = 0;
        while (cursor < read) {
          const newline = chunk.indexOf(0x0a, cursor);
          if (newline === -1) {
            append(chunk.subarray(cursor));
            cursor = read;
            break;
          }
          append(chunk.subarray(cursor, newline));
          flush(BigInt(offset + newline + 1));
          cursor = newline + 1;
          if (rows.length >= limit) break;
        }
        offset += cursor;
      }
      if (rows.length < limit && (pending.byteLength > 0 || overlong)) flush(BigInt(offset));
      return rows;
    },
    size(): bigint { return BigInt(total); },
    close(): void {
      if (closed) return;
      closed = true;
      closeSync(handle);
    },
  };
}
