import { bytesToLatin1 } from "../text";

export const MAX_HEADER_BYTES = 65_536;
export const MAX_HEADER_FIELDS = 200;

export interface HeaderField {
  name: string;
  value: string;
}

export interface ParsedHeaders {
  fields: HeaderField[];
  truncated: boolean;
  bodyOffset: number;
}

export function findHeaderEnd(bytes: Uint8Array): { end: number; bodyOffset: number } {
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] !== 0x0a) continue;
    const cr = i > 0 && bytes[i - 1] === 0x0d;
    const blank = i === 0 || (cr ? i === 1 || bytes[i - 2] === 0x0a : bytes[i - 1] === 0x0a);
    if (blank) {
      const end = cr ? i - 1 : i;
      return { end: Math.max(0, end - 1), bodyOffset: i + 1 };
    }
  }
  return { end: bytes.length, bodyOffset: bytes.length };
}

export function parseHeaders(bytes: Uint8Array): ParsedHeaders {
  const { end, bodyOffset } = findHeaderEnd(bytes);
  const text = bytesToLatin1(bytes, Math.min(end, MAX_HEADER_BYTES));
  let truncated = end > MAX_HEADER_BYTES;

  const unfolded: string[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) continue;
    if ((line.startsWith(" ") || line.startsWith("\t")) && unfolded.length > 0) {
      unfolded[unfolded.length - 1] += ` ${line.trim()}`;
    } else {
      unfolded.push(line);
    }
  }

  const fields: HeaderField[] = [];
  for (const line of unfolded) {
    const sep = line.indexOf(":");
    if (sep <= 0) continue;
    if (fields.length >= MAX_HEADER_FIELDS) {
      truncated = true;
      break;
    }
    fields.push({ name: line.slice(0, sep).trim().toLowerCase(), value: line.slice(sep + 1).trim() });
  }
  return { fields, truncated, bodyOffset };
}

export function headerValue(fields: HeaderField[], name: string): string | undefined {
  return fields.find((field) => field.name === name)?.value;
}

export function headerValues(fields: HeaderField[], name: string): string[] {
  return fields.filter((field) => field.name === name).map((field) => field.value);
}
