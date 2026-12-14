import { findHeaderEnd } from "../mime/headers";
import { parseMessage } from "../mime/parse";
import type { MimePart } from "../mime/parse";
import { UTF8_ENCODER, quoteImap } from "../text";

export const ascii = (text: string): Uint8Array => UTF8_ENCODER.encode(text);

export function joined(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export interface Range {
  first: number;
  last: number;
}

export function parseRanges(set: string, uidnext: number): Range[] {
  const parse = (raw: string | undefined): number =>
    raw === "*" ? Math.max(1, uidnext - 1) : Number(raw ?? "0");
  return set.split(",").map((piece) => {
    const bounds = piece.split(":");
    const first = parse(bounds[0]);
    const last = bounds.length === 1 ? first : parse(bounds[1]);
    return { first: Math.min(first, last), last: Math.max(first, last) };
  });
}

export function tokenize(line: string): string[] {
  const args: string[] = [];
  let current = "";
  let quoted = false;
  let depth = 0;
  let started = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? "";
    if (quoted) {
      if (ch === "\\") current += line[++i] ?? "";
      else if (ch === '"') quoted = false;
      else current += ch;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      started = true;
      continue;
    }
    if (ch === "(") depth += 1;
    if (ch === ")") depth -= 1;
    if (ch === " " && depth === 0) {
      if (started || current.length > 0) args.push(current);
      current = "";
      started = false;
      continue;
    }
    current += ch;
  }
  if (started || current.length > 0) args.push(current);
  return args;
}

export function headerBytes(raw: Uint8Array): Uint8Array {
  return raw.slice(0, findHeaderEnd(raw).bodyOffset);
}

function paramList(params: Record<string, string>): string {
  const entries = Object.entries(params);
  return entries.length === 0
    ? "NIL"
    : `(${entries.map(([k, v]) => `${quoteImap(k)} ${quoteImap(v)}`).join(" ")})`;
}

function dispositionText(part: MimePart): string {
  return part.disposition === null
    ? "NIL"
    : `(${quoteImap(part.disposition.type)} ${paramList(part.disposition.params)})`;
}

function renderPart(part: MimePart): string {
  const { type, subtype, params } = part.contentType;
  if (part.children.length > 0) {
    return `(${part.children.map(renderPart).join("")} ${quoteImap(subtype)} ${paramList(params)} ${dispositionText(part)})`;
  }
  const head = `${quoteImap(type)} ${quoteImap(subtype)} ${paramList(params)} NIL NIL "7bit" ${part.body.byteLength}`;
  if (type === "text") return `(${head} 1 NIL ${dispositionText(part)})`;
  if (type === "message" && subtype === "rfc822") return `(${head} NIL NIL 1 NIL ${dispositionText(part)})`;
  return `(${head} NIL ${dispositionText(part)})`;
}

export function bodyStructure(raw: Uint8Array): string {
  return renderPart(parseMessage(raw).root);
}
