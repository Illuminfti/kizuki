import { KizukiError } from "../errors";
import { unixSecondsToIso } from "../util";
import { parseCsv, parseCsvRows } from "./csv";
import type { CsvOptions } from "./csv";

export interface PocketRow {
  title: string;
  url: string;
  time_added: string;
  tags: string[];
  status: string;
}

const REQUIRED_COLUMNS = ["url", "time_added"];
const MAX_URL_LENGTH = 4096;

const notPocketExport = (where: string, cause?: unknown): KizukiError =>
  new KizukiError("parse_error", `${where}: not a Pocket CSV export`, cause === undefined ? undefined : { cause });

const stripBom = (text: string): string => (text.startsWith("\uFEFF") ? text.slice(1) : text);

function pocketColumns(header: readonly string[], where: string): string[] {
  const columns = header.map((name) => name.trim().toLowerCase());
  if (new Set(columns).size !== columns.length || !REQUIRED_COLUMNS.every((name) => columns.includes(name))) {
    throw notPocketExport(where);
  }
  return columns;
}

export function pocketHeaderLine(line: string, where: string): string[] {
  let header: string[];
  try {
    header = parseCsv(stripBom(line), where)[0] ?? [];
  } catch (error) {
    throw notPocketExport(where, error);
  }
  return pocketColumns(header, where);
}

export function parsePocketCsv(text: string, where: string, opts: CsvOptions = {}): PocketRow[] {
  const rows = parseCsvRows(stripBom(text), where, opts);
  const columns = pocketColumns(rows[0]?.cells ?? [], where);
  const cellOf = (cells: string[], name: string): string => {
    const at = columns.indexOf(name);
    return at === -1 ? "" : (cells[at] ?? "");
  };
  return rows.slice(1).map(({ cells, line }) => {
    const at = `${where} row ${line}`;
    if (cells.length !== columns.length) {
      throw new KizukiError("parse_error", `${at}: expected ${columns.length} columns, found ${cells.length}`);
    }
    const url = cellOf(cells, "url").trim();
    if (url.length === 0) throw new KizukiError("parse_error", `${at}: url is required`);
    if (url.length > MAX_URL_LENGTH) throw new KizukiError("parse_error", `${at}: url exceeds ${MAX_URL_LENGTH} characters`);
    const time_added = cellOf(cells, "time_added").trim();
    unixSecondsToIso(time_added, at);
    return {
      title: cellOf(cells, "title").trim(),
      url,
      time_added,
      tags: cellOf(cells, "tags").split("|").map((t) => t.trim()).filter((t) => t.length > 0),
      status: cellOf(cells, "status"),
    };
  });
}
