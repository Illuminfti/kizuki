const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+,";

function decodeChunk(chunk: string): string | null {
  let bits = 0;
  let acc = 0;
  const units: number[] = [];
  for (const ch of chunk) {
    const value = BASE64.indexOf(ch);
    if (value === -1) return null;
    acc = (acc << 6) | value;
    bits += 6;
    if (bits >= 16) {
      bits -= 16;
      units.push((acc >> bits) & 0xffff);
    }
  }
  if (bits >= 6 || (acc & ((1 << bits) - 1)) !== 0) return null;
  // Validate UTF-16 surrogate pairs so malformed runs stay verbatim instead of U+FFFD.
  for (let i = 0; i < units.length; i += 1) {
    const unit = units[i]!;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = units[++i];
      if (next === undefined || next < 0xdc00 || next > 0xdfff) return null;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return null;
    }
  }
  return String.fromCharCode(...units);
}

/** RFC 3501 modified UTF-7; malformed runs stay verbatim. */
export function decodeModifiedUtf7(wire: string): string {
  let out = "";
  let index = 0;
  while (index < wire.length) {
    const start = wire.indexOf("&", index);
    if (start === -1) return out + wire.slice(index);
    out += wire.slice(index, start);
    const end = wire.indexOf("-", start + 1);
    if (end === -1) return out + wire.slice(start);
    const chunk = wire.slice(start + 1, end);
    out += chunk.length === 0 ? "&" : (decodeChunk(chunk) ?? wire.slice(start, end + 1));
    index = end + 1;
  }
  return out;
}
