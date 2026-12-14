import { sanitizeLine } from "../legacy/coerce";

const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
export const KEY = /^[^\s:#][^:]*$/;
export const MAX_FRONTMATTER_KEYS = 500;
export const MAX_FRONTMATTER_DEPTH = 8;

export interface Reader { lines: string[]; index: number; keys: number; problems: string[]; }
export type Chomp = "clip" | "strip" | "keep";

export class Unparsable extends Error {
  constructor(rule: string) {
    super(rule);
    this.name = "Unparsable";
  }
}

export function insertKey(data: Record<string, unknown>, rawKey: string, value: unknown, reader: Reader | null): void {
  const key = rawKey.trim();
  if (!KEY.test(key)) throw new Unparsable("unusable key");
  if (reader !== null && ++reader.keys > MAX_FRONTMATTER_KEYS) {
    throw new Unparsable(`more than ${MAX_FRONTMATTER_KEYS} keys`);
  }
  if (Object.prototype.hasOwnProperty.call(data, key)) {
    reader?.problems.push(`duplicate key ${JSON.stringify(sanitizeLine(key, 120))}`);
    return;
  }
  Object.defineProperty(data, key, { value, enumerable: true, configurable: true, writable: true });
}

export function indentOf(line: string): number {
  let indent = 0;
  while (indent < line.length) {
    const ch = line[indent];
    if (ch === " ") indent += 1;
    else if (ch === "\t") throw new Unparsable("tab in indentation");
    else break;
  }
  return indent;
}

export function peek(reader: Reader): number {
  let index = reader.index;
  while (index < reader.lines.length) {
    const trimmed = (reader.lines[index] as string).trim();
    if (trimmed.length > 0 && !trimmed.startsWith("#")) return index;
    index += 1;
  }
  return -1;
}

function scanUnquoted(raw: string, onChar: (ch: string, index: number) => boolean): void {
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = undefined;
    } else if (quote === "'") {
      if (ch === "'") quote = undefined;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (onChar(ch, i)) {
      return;
    }
  }
}

export function stripComment(raw: string): string {
  let cut = raw.length;
  scanUnquoted(raw, (ch, i) => {
    if (ch === "#" && i > 0 && /\s/.test(raw[i - 1] as string)) {
      cut = i;
      return true;
    }
    return false;
  });
  return cut === raw.length ? raw : raw.slice(0, cut);
}

export function refuseSpecial(content: string): void {
  if (content.startsWith("&")) throw new Unparsable("anchors are not supported");
  if (content.startsWith("*")) throw new Unparsable("aliases are not supported");
  if (content.startsWith("!")) throw new Unparsable("tags are not supported");
  if (content.startsWith("%")) throw new Unparsable("directives are not supported");
  if (content === "?" || content.startsWith("? ")) throw new Unparsable("complex keys are not supported");
}

function splitFlow(inner: string): string[] {
  const parts: string[] = [];
  let start = 0;
  scanUnquoted(inner, (ch, i) => {
    if (ch === "[" || ch === "{") throw new Unparsable("nested flow collections are not supported");
    if (ch === ",") {
      parts.push(inner.slice(start, i));
      start = i + 1;
    }
    return false;
  });
  parts.push(inner.slice(start));
  return parts;
}

function parseQuoted(value: string): string | undefined {
  if (value.startsWith('"')) {
    if (!value.endsWith('"') || value.length < 2) return undefined;
    try {
      const parsed: unknown = JSON.parse(value);
      return typeof parsed === "string" ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  if (!value.endsWith("'") || value.length < 2) return undefined;
  const inner = value.slice(1, -1);
  let parsed = "";
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === "'") {
      if (inner[i + 1] !== "'") return undefined;
      i += 1;
    }
    parsed += inner[i];
  }
  return parsed;
}

export function parseScalar(raw: string, reader: Reader | null = null): unknown {
  const value = raw.trim();
  const lower = value.toLowerCase();
  if (value.length === 0 || value === "~" || lower === "null") return null;
  refuseSpecial(value);
  if (value.startsWith('"') || value.startsWith("'")) return parseQuoted(value) ?? value;
  if (value.startsWith("[")) {
    if (!value.endsWith("]")) throw new Unparsable("multi-line flow is not supported");
    const inner = value.slice(1, -1).trim();
    return inner.length === 0 ? [] : splitFlow(inner).map((item) => parseScalar(item, reader));
  }
  if (value.startsWith("{")) {
    if (!value.endsWith("}")) throw new Unparsable("multi-line flow is not supported");
    const inner = value.slice(1, -1).trim();
    const mapping: Record<string, unknown> = {};
    if (inner.length === 0) return mapping;
    for (const pair of splitFlow(inner)) {
      const sep = pair.indexOf(":");
      if (sep <= 0) throw new Unparsable("flow mapping needs key: value pairs");
      insertKey(mapping, pair.slice(0, sep), parseScalar(pair.slice(sep + 1), reader), reader);
    }
    return mapping;
  }
  if (lower === "true") return true;
  if (lower === "false") return false;
  return NUMBER.test(value) ? Number(value) : value;
}

export function blockHeader(value: string): { style: "literal" | "folded"; chomp: Chomp } | null {
  const style = value[0] === "|" ? "literal" : value[0] === ">" ? "folded" : null;
  if (style === null || value.length > 2) return null;
  const chomp = value[1] === undefined ? "clip" : value[1] === "-" ? "strip" : value[1] === "+" ? "keep" : null;
  return chomp === null ? null : { style, chomp };
}

function fold(lines: string[]): string {
  let folded = "";
  let breaks = 0;
  for (const line of lines) {
    if (line.length === 0) {
      breaks += 1;
      continue;
    }
    if (folded.length > 0) folded += breaks === 0 ? " " : "\n".repeat(breaks);
    folded += line;
    breaks = 0;
  }
  return folded;
}

export function readBlockScalar(
  reader: Reader,
  parentIndent: number,
  header: { style: "literal" | "folded"; chomp: Chomp },
): string {
  const raw: string[] = [];
  while (reader.index < reader.lines.length) {
    const line = reader.lines[reader.index] as string;
    if (line.trim().length > 0 && indentOf(line) <= parentIndent) break;
    raw.push(line);
    reader.index += 1;
  }
  const first = raw.find((l) => l.trim().length > 0);
  if (first === undefined) return header.chomp === "keep" ? "\n".repeat(raw.length) : "";
  const contentIndent = indentOf(first);
  const dedented = raw.map((l) => (l.trim().length === 0 ? "" : l.slice(contentIndent)));
  let end = dedented.length;
  while (end > 0 && dedented[end - 1] === "") end -= 1;
  const core = header.style === "literal" ? dedented.slice(0, end).join("\n") : fold(dedented.slice(0, end));
  if (header.chomp === "strip") return core;
  return header.chomp === "keep" ? core + "\n".repeat(dedented.length - end + 1) : `${core}\n`;
}
