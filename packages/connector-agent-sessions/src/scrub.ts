import { boundScrubText, sanitizeCapturedText, scrubText, tallyRedactions } from "@kizuki/core/internal";

export const MAX_TEXT_BYTES = 32 * 1024;
export const MAX_SCAN_CHARS = 128 * 1024;

const LONE_SURROGATE = new RegExp(String.raw`[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]`, "g");
const ANY_SURROGATE = new RegExp(String.raw`[\ud800-\udfff]`);

export interface Sanitized { text: string; changed: boolean; }
export type Redactions = Record<string, number>;

export function wellFormed(text: string): string {
  return ANY_SURROGATE.test(text) ? text.replace(LONE_SURROGATE, "\ufffd") : text;
}

export function sanitize(input: string): Sanitized {
  const text = wellFormed(sanitizeCapturedText(input));
  return { text, changed: text !== input };
}

export function boundScan(input: string): { text: string; truncated: boolean } {
  const bounded = boundScrubText(input, MAX_SCAN_CHARS);
  return { ...bounded, text: wellFormed(bounded.text) };
}

export function redact(input: string): { text: string; redactions: Redactions } {
  const redactions: Redactions = {};
  const scrubbed = scrubText(boundScan(input).text);
  tallyRedactions(redactions, scrubbed.redactions);
  return { text: scrubbed.text, redactions };
}

export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.byteLength <= maxBytes) return { text, truncated: false };
  return { text: bytes.subarray(0, maxBytes).toString("utf8").replace(/\ufffd+$/u, ""), truncated: true };
}
