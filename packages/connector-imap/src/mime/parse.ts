import { UTF8_ENCODER } from "../text";
import { decodeCharset } from "./charset";
import { headerValue, parseHeaders } from "./headers";
import type { HeaderField, ParsedHeaders } from "./headers";
import { decodeEncodedWords } from "./rfc2047";
import { decodeTransfer } from "./transfer";

export const MAX_MIME_DEPTH = 10;
export const MAX_MIME_PARTS = 200;

export interface ContentType {
  type: string;
  subtype: string;
  params: Record<string, string>;
}

export interface ContentDisposition {
  type: string;
  params: Record<string, string>;
}

export interface MimePart {
  path: string;
  headers: HeaderField[];
  contentType: ContentType;
  disposition: ContentDisposition | null;
  body: Uint8Array;
  transferFallback?: string;
  children: MimePart[];
}

export interface ParsedMessage {
  root: MimePart;
  headers: HeaderField[];
  headersTruncated: boolean;
}

function splitParams(value: string): { head: string; params: Record<string, string> } {
  const pieces: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i] ?? "";
    if (quoted && ch === "\\" && i + 1 < value.length) {
      current += ch + value[++i];
      continue;
    }
    if (ch === '"') quoted = !quoted;
    if (ch === ";" && !quoted) {
      pieces.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  pieces.push(current);

  const head = (pieces.shift() ?? "").trim();
  const params: Record<string, string> = {};
  for (const piece of pieces) {
    const sep = piece.indexOf("=");
    if (sep === -1) continue;
    const name = piece.slice(0, sep).trim().toLowerCase();
    let text = piece.slice(sep + 1).trim();
    if (text.startsWith('"')) {
      text = text.slice(1, text.endsWith('"') ? -1 : undefined).replace(/\\(.)/g, "$1");
    }
    if (name.length > 0) params[name] = text;
  }
  return { head, params };
}

/** RFC 2231: reassembles continued segments before decoding with the first encoded charset. */
function decodeContinued(pieces: { index: number; value: string; extended: boolean }[]): string {
  pieces.sort((a, b) => a.index - b.index);
  if (!pieces.some((p) => p.extended)) return pieces.map((p) => p.value).join("");

  let charset = "";
  let seenExtended = false;
  const bytes: number[] = [];
  for (const piece of pieces) {
    if (!piece.extended) {
      for (let i = 0; i < piece.value.length; i += 1) bytes.push(piece.value.charCodeAt(i) & 0xff);
      continue;
    }
    let payload = piece.value;
    if (!seenExtended) {
      const parts = piece.value.split("'");
      if (parts.length >= 3) {
        charset = parts[0] ?? "";
        payload = parts.slice(2).join("'");
      }
      seenExtended = true;
    }
    for (let i = 0; i < payload.length; i += 1) {
      if (payload[i] === "%" && i + 2 < payload.length) {
        const pair = payload.slice(i + 1, i + 3);
        if (/^[0-9a-f]{2}$/i.test(pair)) {
          bytes.push(Number.parseInt(pair, 16));
          i += 2;
          continue;
        }
      }
      bytes.push(payload.charCodeAt(i) & 0xff);
    }
  }
  return decodeCharset(Uint8Array.from(bytes), charset).text;
}

/** Reassembles RFC 2231 `name*0*=...` continuations and percent-decodes extended params. */
export function normalizeParams(raw: Record<string, string>): Record<string, string> {
  const continuations = new Map<string, { index: number; value: string; extended: boolean }[]>();
  const params: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const match = /^([^*]+)\*(\d+)(\*)?$/.exec(key);
    if (match !== null) {
      const base = match[1] ?? "";
      const list = continuations.get(base) ?? [];
      list.push({ index: Number(match[2] ?? "0"), value, extended: match[3] === "*" });
      continuations.set(base, list);
    } else if (key.endsWith("*")) {
      params[key.slice(0, -1)] = decodeContinued([{ index: 0, value, extended: true }]);
    } else {
      params[key] = value;
    }
  }
  for (const [base, pieces] of continuations) params[base] = decodeContinued(pieces);
  return params;
}

export function parseContentType(value: string | undefined): ContentType {
  if (value === undefined || value.trim().length === 0) {
    return { type: "text", subtype: "plain", params: {} };
  }
  const { head, params } = splitParams(value);
  const slash = head.indexOf("/");
  const normalized = normalizeParams(params);
  if (slash <= 0) return { type: "text", subtype: "plain", params: normalized };
  return {
    type: head.slice(0, slash).trim().toLowerCase(),
    subtype: head.slice(slash + 1).trim().toLowerCase(),
    params: normalized,
  };
}

export function parseDisposition(value: string | undefined): ContentDisposition | null {
  if (value === undefined || value.trim().length === 0) return null;
  const { head, params } = splitParams(value);
  return { type: head.toLowerCase(), params: normalizeParams(params) };
}

/** RFC 2046 delimiter end check prevents prefix-extending inner boundaries from splitting early. */
function endsDelimiter(bytes: Uint8Array, index: number): boolean {
  let i = index;
  if (bytes[i] === 0x2d && bytes[i + 1] === 0x2d) i += 2;
  while (bytes[i] === 0x20 || bytes[i] === 0x09) i += 1;
  return i >= bytes.length || bytes[i] === 0x0d || bytes[i] === 0x0a;
}

function splitMultipart(body: Uint8Array, boundary: string): Uint8Array[] {
  const view = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  const marker = UTF8_ENCODER.encode(`--${boundary}`);
  const segments: Uint8Array[] = [];
  let contentStart = -1;
  let cursor = 0;
  while (cursor < body.length) {
    const found = view.indexOf(marker, cursor);
    if (found === -1) break;
    if ((found !== 0 && body[found - 1] !== 0x0a) || !endsDelimiter(body, found + marker.length)) {
      cursor = found + 1;
      continue;
    }
    if (contentStart !== -1) {
      let end = found;
      if (end > 0 && body[end - 1] === 0x0a) end -= 1;
      if (end > 0 && body[end - 1] === 0x0d) end -= 1;
      segments.push(body.slice(contentStart, Math.max(contentStart, end)));
    }
    const afterMarker = found + marker.length;
    if (body[afterMarker] === 0x2d && body[afterMarker + 1] === 0x2d) break;
    let lineEnd = afterMarker;
    while (lineEnd < body.length && body[lineEnd] !== 0x0a) lineEnd += 1;
    contentStart = lineEnd + 1;
    cursor = contentStart;
  }
  return segments;
}

function buildPart(
  bytes: Uint8Array,
  path: string,
  depth: number,
  budget: { parts: number },
  parsed: ParsedHeaders = parseHeaders(bytes),
): MimePart {
  const contentType = parseContentType(headerValue(parsed.fields, "content-type"));
  const disposition = parseDisposition(headerValue(parsed.fields, "content-disposition"));
  const rawBody = bytes.slice(parsed.bodyOffset);
  const part: MimePart = {
    path,
    headers: parsed.fields,
    contentType,
    disposition,
    body: new Uint8Array(),
    children: [],
  };

  const boundary = contentType.params["boundary"];
  if (contentType.type === "multipart" && boundary && depth < MAX_MIME_DEPTH) {
    splitMultipart(rawBody, boundary).forEach((segment, index) => {
      if (budget.parts >= MAX_MIME_PARTS) return;
      budget.parts += 1;
      const childPath = path.length === 0 ? `${index + 1}` : `${path}.${index + 1}`;
      part.children.push(buildPart(segment, childPath, depth + 1, budget));
    });
    return part;
  }

  // `message/rfc822` stays a leaf attachment rather than recursing into enclosed mail.
  const decoded = decodeTransfer(headerValue(parsed.fields, "content-transfer-encoding"), rawBody);
  part.body = decoded.bytes;
  if (decoded.fallback !== undefined) part.transferFallback = decoded.fallback;
  return part;
}

export function parseMessage(bytes: Uint8Array): ParsedMessage {
  const parsed = parseHeaders(bytes);
  return {
    root: buildPart(bytes, "", 0, { parts: 0 }, parsed),
    headers: parsed.fields,
    headersTruncated: parsed.truncated,
  };
}

export function partText(part: MimePart, fallbacks: string[]): string {
  const decoded = decodeCharset(part.body, part.contentType.params["charset"] ?? "utf-8");
  if (decoded.fallback !== undefined && !fallbacks.includes(decoded.fallback)) {
    fallbacks.push(decoded.fallback);
  }
  return decoded.text;
}

export function decodeHeaderText(value: string, fallbacks: string[]): string {
  const decoded = decodeEncodedWords(value);
  for (const fallback of decoded.fallbacks) {
    if (!fallbacks.includes(fallback)) fallbacks.push(fallback);
  }
  return decoded.text;
}
