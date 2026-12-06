export const MAX_TEXT_CODE_POINTS = 262_144;
export const MAX_HEADER_VALUE_CHARS = 4_096;
export const MAX_SUBJECTS = 200;
export const MAX_FILENAME_CHARS = 255;
export const MAX_DISPLAY_NAME_CHARS = 120;
export const MAX_FOLDER_NAME_CHARS = 255;
export const UID_MAX = 4_294_967_295;

export const UTF8_ENCODER = new TextEncoder();
export const UTF8_DECODER = new TextDecoder();

export function isUid(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= UID_MAX;
}

/** Strips ASCII controls and caps length in Unicode code points for untrusted text. */
export function stripControls(text: string, limit: number): string {
  return [...text.replace(/[\x00-\x1f\x7f]/g, "").trim()].slice(0, limit).join("");
}

export function bytesToLatin1(bytes: Uint8Array, limit = bytes.length): string {
  let text = "";
  for (let i = 0; i < limit; i += 1) text += String.fromCharCode(bytes[i] ?? 0);
  return text;
}

export function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export function quoteImap(value: string): string {
  return `"${value.replace(/([\\"])/g, "\\$1")}"`;
}
