import { utf8Bytes } from "../util";
import {
  KEY, MAX_FRONTMATTER_DEPTH, Unparsable, blockHeader, indentOf, insertKey,
  parseScalar, peek, readBlockScalar, refuseSpecial, stripComment,
} from "./yaml-subset";
import type { Reader } from "./yaml-subset";

export interface LegacyFrontmatter {
  status: "parsed" | "absent" | "unparsed";
  data: Record<string, unknown>;
  body: string;
  problems: string[];
}

export const MAX_FRONTMATTER_BYTES = 64 * 1024;
export { MAX_FRONTMATTER_DEPTH, MAX_FRONTMATTER_KEYS } from "./yaml-subset";

const OPEN_FENCE = /^---[ \t]*(?:\r?\n|$)/;
const CLOSE_FENCE = /^(---|\.\.\.)[ \t]*\r?(?:\n|$)/m;
const SECOND_DOCUMENT = /^\s*---[ \t]*\r?(?:\n|$)/;
const startsSequence = (content: string): boolean => content === "-" || content.startsWith("- ");

function parseMapping(
  reader: Reader,
  indent: number,
  depth: number,
  data: Record<string, unknown> = {},
): Record<string, unknown> {
  if (depth > MAX_FRONTMATTER_DEPTH) throw new Unparsable(`nesting deeper than ${MAX_FRONTMATTER_DEPTH}`);
  for (;;) {
    const at = peek(reader);
    if (at === -1) break;
    const line = reader.lines[at] as string;
    const lineIndent = indentOf(line);
    if (lineIndent < indent) break;
    if (lineIndent > indent) throw new Unparsable("unexpected indentation");
    const content = line.slice(lineIndent);
    if (startsSequence(content)) break;
    refuseSpecial(content);
    const sep = stripComment(content).indexOf(":");
    if (sep <= 0) throw new Unparsable("expected a key: value line");
    const key = content.slice(0, sep).trim();
    if (!KEY.test(key)) throw new Unparsable("unusable key");
    reader.index = at + 1;
    insertKey(data, key, parseValue(reader, content.slice(sep + 1), indent, depth), reader);
  }
  return data;
}

function parseSequence(reader: Reader, indent: number, depth: number): unknown[] {
  if (depth > MAX_FRONTMATTER_DEPTH) throw new Unparsable(`nesting deeper than ${MAX_FRONTMATTER_DEPTH}`);
  const items: unknown[] = [];
  for (;;) {
    const at = peek(reader);
    if (at === -1) break;
    const line = reader.lines[at] as string;
    const lineIndent = indentOf(line);
    if (lineIndent < indent) break;
    if (lineIndent > indent) throw new Unparsable("unexpected indentation");
    const content = line.slice(lineIndent);
    if (!startsSequence(content)) break;
    reader.index = at + 1;
    const rest = content === "-" ? "" : content.slice(2);
    if (rest.trim().length === 0) {
      items.push(parseNested(reader, indent, depth));
      continue;
    }
    refuseSpecial(rest.trim());
    const sep = stripComment(rest).indexOf(":");
    if (sep > 0 && KEY.test(rest.slice(0, sep).trim())) {
      const itemIndent = indent + 2;
      const item: Record<string, unknown> = {};
      insertKey(item, rest.slice(0, sep).trim(), parseValue(reader, rest.slice(sep + 1), itemIndent, depth), reader);
      items.push(parseMapping(reader, itemIndent, depth + 1, item));
      continue;
    }
    items.push(parseScalar(rest, reader));
  }
  return items;
}

function parseNested(reader: Reader, indent: number, depth: number): unknown {
  const at = peek(reader);
  if (at === -1) return null;
  const line = reader.lines[at] as string;
  const lineIndent = indentOf(line);
  const content = line.slice(lineIndent);
  if (lineIndent > indent) {
    return startsSequence(content) ? parseSequence(reader, lineIndent, depth + 1) : parseMapping(reader, lineIndent, depth + 1);
  }
  return lineIndent === indent && startsSequence(content) ? parseSequence(reader, indent, depth + 1) : null;
}

function parseValue(reader: Reader, rawValue: string, indent: number, depth: number): unknown {
  const value = stripComment(rawValue).trim();
  const header = blockHeader(value);
  if (header !== null) return readBlockScalar(reader, indent, header);
  return value.length === 0 ? parseNested(reader, indent, depth) : parseScalar(value, reader);
}

const unparsed = (rule: string, body: string): LegacyFrontmatter => ({ status: "unparsed", data: {}, body, problems: [rule] });

export function parseLegacyFrontmatter(markdown: string): LegacyFrontmatter {
  const text = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown;
  const opening = OPEN_FENCE.exec(text);
  if (opening === null) return { status: "absent", data: {}, body: text, problems: [] };
  const remainder = text.slice(opening[0].length);
  const fence = CLOSE_FENCE.exec(remainder);
  if (fence === null) return unparsed("no closing fence", text);
  const blockText = remainder.slice(0, fence.index);
  const body = remainder.slice(fence.index + fence[0].length);
  if (utf8Bytes(blockText) > MAX_FRONTMATTER_BYTES) return unparsed("frontmatter exceeds 64 KiB", body);
  if (fence[1] === "..." && SECOND_DOCUMENT.test(body)) return unparsed("a second document", body);

  const lines = blockText.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const reader: Reader = { lines, index: 0, keys: 0, problems: [] };
  try {
    const data = parseMapping(reader, 0, 1);
    if (peek(reader) !== -1) throw new Unparsable("unexpected content");
    return { status: "parsed", data, body, problems: reader.problems };
  } catch (error) {
    return unparsed(error instanceof Unparsable ? error.message : "unreadable frontmatter", body);
  }
}
