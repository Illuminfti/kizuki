import { KizukiError } from "../errors";
import { MAX_RECORDS, MAX_RECORD_BYTES, utf8Bytes } from "../util";

export interface CsvOptions { maxFieldBytes?: number; maxRows?: number; }
export interface CsvRow { cells: string[]; line: number; }

export function parseCsvRows(text: string, where: string, opts: CsvOptions = {}): CsvRow[] {
  const maxFieldBytes = opts.maxFieldBytes ?? MAX_RECORD_BYTES;
  const maxRows = opts.maxRows ?? MAX_RECORDS;
  const source = text.replace(/\r\n?/g, "\n");
  const rows: CsvRow[] = [];
  let cells: string[] = [];
  let field = "";
  let inQuotes = false;
  let quoteClosed = false;
  let fieldStarted = false;
  let rowStarted = false;
  let line = 1;
  let rowLine = 1;

  const fail = (detail: string): never => {
    throw new KizukiError("parse_error", `${where} row ${rowLine}: ${detail}`);
  };
  const startRow = (): void => {
    if (!rowStarted) rowLine = line;
    rowStarted = true;
  };
  const append = (ch: string): void => {
    field += ch;
    if (field.length > maxFieldBytes) fail(`field exceeds ${maxFieldBytes} bytes`);
  };
  const endField = (): void => {
    if (utf8Bytes(field) > maxFieldBytes) fail(`field exceeds ${maxFieldBytes} bytes`);
    cells.push(field);
    field = "";
    fieldStarted = false;
    quoteClosed = false;
  };
  const endRow = (): void => {
    endField();
    if (rowStarted) {
      if (rows.length >= maxRows) throw new KizukiError("parse_error", `${where}: more than ${maxRows} rows`);
      rows.push({ cells, line: rowLine });
    }
    cells = [];
    rowStarted = false;
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i] ?? "";
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          append('"');
          i += 1;
          continue;
        }
        inQuotes = false;
        quoteClosed = true;
        continue;
      }
      if (ch === "\n") line += 1;
      append(ch);
      continue;
    }
    if (quoteClosed && ch !== "," && ch !== "\n") fail("unexpected text after a closing quote");
    if (ch === '"') {
      if (fieldStarted) fail("unexpected quote inside an unquoted field");
      inQuotes = true;
      fieldStarted = true;
      startRow();
    } else if (ch === ",") {
      endField();
      startRow();
    } else if (ch === "\n") {
      endRow();
      line += 1;
    } else {
      append(ch);
      fieldStarted = true;
      startRow();
    }
  }
  if (inQuotes) fail("unterminated quote");
  if (rowStarted) endRow();
  return rows;
}

export function parseCsv(text: string, where: string, opts: CsvOptions = {}): string[][] {
  return parseCsvRows(text, where, opts).map((row) => row.cells);
}
