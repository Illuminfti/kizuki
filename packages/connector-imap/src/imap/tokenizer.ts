import { KizukiError } from "@kizuki/core";
import { bytesToLatin1, concatBytes } from "../text";
import type { ImapConn } from "../transport";

export const MAX_LINE_BYTES = 65_536;
export const MAX_LITERAL_BYTES = 8_388_608;
export const MAX_LIST_DEPTH = 32;
export const MAX_RESPONSE_BYTES = MAX_LITERAL_BYTES + MAX_LINE_BYTES;

export type Token =
  | { kind: "atom"; value: string }
  | { kind: "quoted"; value: string }
  | { kind: "literal"; bytes: Uint8Array }
  | { kind: "list"; items: Token[] }
  | { kind: "nil" };

export interface ImapResponse {
  tag: string;
  text: string;
  items: Token[];
}

const LITERAL_MARKER = /\{(\d+)\+?\}$/;
const protocolError = (detail: string): KizukiError => new KizukiError("protocol", detail);

/** Reads complete IMAP responses (lines + literals) within strict byte and depth bounds. */
export class ResponseReader {
  private buffer: Uint8Array = new Uint8Array(0);
  private ended = false;
  private consumed = 0;

  constructor(
    private readonly conn: ImapConn,
    private readonly maxLineBytes = MAX_LINE_BYTES,
    private readonly maxLiteralBytes = MAX_LITERAL_BYTES,
    private readonly maxResponseBytes = MAX_RESPONSE_BYTES,
  ) {}

  get bytesRead(): number {
    return this.consumed;
  }

  private async pull(): Promise<boolean> {
    const chunk = await this.conn.receive();
    if (chunk === null) {
      this.ended = true;
      return false;
    }
    this.buffer = concatBytes(this.buffer, chunk);
    return true;
  }

  private async readLine(): Promise<string | null> {
    for (;;) {
      const nl = this.buffer.indexOf(0x0a);
      if ((nl === -1 ? this.buffer.length : nl) > this.maxLineBytes) {
        this.conn.close();
        throw protocolError("response line exceeds bound");
      }
      if (nl !== -1) {
        const end = nl > 0 && this.buffer[nl - 1] === 0x0d ? nl - 1 : nl;
        const line = bytesToLatin1(this.buffer.slice(0, end));
        this.buffer = this.buffer.slice(nl + 1);
        return line;
      }
      if (!(await this.pull())) {
        if (this.buffer.length === 0) return null;
        // Drain partial EOF fragment once so later reads observe EOF instead of repeating it.
        const line = bytesToLatin1(this.buffer);
        this.buffer = new Uint8Array(0);
        return line;
      }
    }
  }

  private async readExact(count: number): Promise<Uint8Array> {
    while (this.buffer.length < count) {
      if (!(await this.pull())) throw protocolError("connection ended inside a literal");
    }
    const bytes = this.buffer.slice(0, count);
    this.buffer = this.buffer.slice(count);
    return bytes;
  }

  async next(): Promise<ImapResponse | null> {
    let segment = await this.readLine();
    if (segment === null) return null;
    const literals: Uint8Array[] = [];
    let line = "";
    let bytes = 0;
    const take = (count: number): void => {
      bytes += count;
      this.consumed += count;
      if (bytes > this.maxResponseBytes) {
        this.conn.close();
        throw protocolError("response exceeds bound");
      }
    };
    take(segment.length);

    for (;;) {
      const marker = LITERAL_MARKER.exec(segment);
      line += segment;
      if (marker === null) break;
      const size = Number(marker[1] ?? "0");
      if (size > this.maxLiteralBytes) {
        this.conn.close();
        throw protocolError("literal exceeds bound");
      }
      take(size);
      literals.push(await this.readExact(size));
      const continuation = await this.readLine();
      if (continuation === null) throw protocolError("connection ended after a literal");
      take(continuation.length);
      segment = continuation;
    }

    return this.ended && line.length === 0 ? null : parseResponse(line, literals);
  }
}

interface Scanner {
  text: string;
  index: number;
  literals: Uint8Array[];
  literalIndex: number;
  depth: number;
}

function skipSpaces(s: Scanner): void {
  while (s.text[s.index] === " ") s.index += 1;
}

function readQuoted(s: Scanner): Token {
  s.index += 1;
  let value = "";
  while (s.index < s.text.length) {
    const ch = s.text[s.index] ?? "";
    if (ch === "\\") {
      value += s.text[s.index + 1] ?? "";
      s.index += 2;
      continue;
    }
    if (ch === '"') {
      s.index += 1;
      return { kind: "quoted", value };
    }
    value += ch;
    s.index += 1;
  }
  throw protocolError("unterminated quoted string");
}

function readAtom(s: Scanner): Token {
  let value = "";
  let brackets = 0;
  while (s.index < s.text.length) {
    const ch = s.text[s.index] ?? "";
    if (ch === "[") brackets += 1;
    else if (ch === "]") brackets -= 1;
    else if (brackets === 0 && (ch === " " || ch === ")")) break;
    value += ch;
    s.index += 1;
  }
  return value.toUpperCase() === "NIL" ? { kind: "nil" } : { kind: "atom", value };
}

function readToken(s: Scanner): Token | null {
  skipSpaces(s);
  if (s.index >= s.text.length) return null;
  const ch = s.text[s.index] ?? "";
  if (ch === ")") return null;
  if (ch === "(") {
    if (s.depth >= MAX_LIST_DEPTH) throw protocolError("list nesting exceeds bound");
    s.index += 1;
    s.depth += 1;
    const items: Token[] = [];
    for (;;) {
      skipSpaces(s);
      if (s.text[s.index] === ")") {
        s.index += 1;
        break;
      }
      const token = readToken(s);
      if (token === null) throw protocolError("unterminated list");
      items.push(token);
    }
    s.depth -= 1;
    return { kind: "list", items };
  }
  if (ch === '"') return readQuoted(s);
  if (ch === "{") {
    const marker = /^\{(\d+)\+?\}/.exec(s.text.slice(s.index));
    if (marker !== null) {
      s.index += (marker[0] ?? "").length;
      return { kind: "literal", bytes: s.literals[s.literalIndex++] ?? new Uint8Array() };
    }
  }
  return readAtom(s);
}

export function parseResponse(line: string, literals: Uint8Array[]): ImapResponse {
  const scanner: Scanner = { text: line, index: 0, literals, literalIndex: 0, depth: 0 };
  const first = readToken(scanner);
  if (first === null) return { tag: "", text: "", items: [] };
  const tag = first.kind === "atom" || first.kind === "quoted" ? first.value : "";
  const text = line.slice(scanner.index).replace(/^\s+/, "");
  const items: Token[] = [];
  for (let token = readToken(scanner); token !== null; token = readToken(scanner)) items.push(token);
  return { tag, text, items };
}

export function tokenText(token: Token | undefined): string {
  if (token === undefined) return "";
  if (token.kind === "atom" || token.kind === "quoted") return token.value;
  return token.kind === "literal" ? bytesToLatin1(token.bytes) : "";
}
