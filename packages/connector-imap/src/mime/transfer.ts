import { bytesToLatin1 } from "../text";

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function hexValue(ch: string): number {
  const code = ch.charCodeAt(0);
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x37;
  if (code >= 0x61 && code <= 0x66) return code - 0x57;
  return -1;
}

/** Returns null on malformed input so encoded words stay verbatim. */
export function decodeBase64Text(text: string): Uint8Array | null {
  const payload = text.replace(/[\r\n\t ]/g, "").replace(/=+$/, "");
  // A dangling single char carries 6 bits (no full byte); reject rather than dropping the word.
  if (payload.length % 4 === 1) return null;
  const out: number[] = [];
  let bits = 0;
  let acc = 0;
  for (const ch of payload) {
    const value = BASE64_ALPHABET.indexOf(ch);
    if (value === -1) return null;
    acc = (acc << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

/** `softBreaks=false` for RFC 2047 Q-encoding where malformed escapes fail instead of passing through. */
export function decodeQuotedPrintableText(text: string, softBreaks = true): Uint8Array | null {
  const out: number[] = [];
  const lines = softBreaks ? text.split("\n") : [text];
  for (let li = 0; li < lines.length; li += 1) {
    let line = lines[li] ?? "";
    if (line.endsWith("\r")) line = line.slice(0, -1);
    let soft = false;
    if (softBreaks) {
      line = line.replace(/[\t ]+$/, "");
      if (line.endsWith("=")) {
        soft = true;
        line = line.slice(0, -1);
      }
    }
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i] ?? "";
      if (ch !== "=") {
        out.push(ch.charCodeAt(0) & 0xff);
        continue;
      }
      const hi = hexValue(line[i + 1] ?? "");
      const lo = hexValue(line[i + 2] ?? "");
      if (hi === -1 || lo === -1) {
        if (!softBreaks) return null;
        out.push(0x3d);
        continue;
      }
      out.push(hi * 16 + lo);
      i += 2;
    }
    if (!soft && li < lines.length - 1) out.push(0x0d, 0x0a);
  }
  return Uint8Array.from(out);
}

export interface DecodedBody {
  bytes: Uint8Array;
  fallback?: string;
}

export function decodeTransfer(encoding: string | undefined, body: Uint8Array): DecodedBody {
  const name = (encoding ?? "7bit").trim().toLowerCase();
  if (name === "base64") {
    const text = bytesToLatin1(body);
    const strict = decodeBase64Text(text);
    if (strict !== null) return { bytes: strict };
    // RFC 2045 §6.8 lenient fallback; keep raw bytes if nothing decoded.
    const lenient = decodeBase64Text(text.replace(/[^A-Za-z0-9+/]/g, "")) ?? new Uint8Array();
    return { bytes: lenient.byteLength > 0 ? lenient : body, fallback: "base64" };
  }
  if (name === "quoted-printable") {
    return { bytes: decodeQuotedPrintableText(bytesToLatin1(body)) ?? body };
  }
  return { bytes: body };
}
