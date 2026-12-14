import { decodeCharset } from "./charset";
import { decodeBase64Text, decodeQuotedPrintableText } from "./transfer";

const ENCODED_WORD = /=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g;

export interface DecodedText {
  text: string;
  fallbacks: string[];
}

/** RFC 2047 encoded words; drops whitespace between adjacent words, preserves malformed runs. */
export function decodeEncodedWords(input: string): DecodedText {
  const fallbacks: string[] = [];
  let out = "";
  let cursor = 0;
  let previousWordEnd = -1;

  ENCODED_WORD.lastIndex = 0;
  for (let match = ENCODED_WORD.exec(input); match !== null; match = ENCODED_WORD.exec(input)) {
    const [whole, charset = "", encoding = "", payload = ""] = match;
    const between = input.slice(cursor, match.index);
    if (!(previousWordEnd === cursor && between.trim().length === 0)) out += between;

    const bytes =
      encoding.toLowerCase() === "b"
        ? decodeBase64Text(payload)
        : decodeQuotedPrintableText(payload.replace(/_/g, " "), false);
    if (bytes === null) {
      out += whole;
    } else {
      const decoded = decodeCharset(bytes, charset);
      out += decoded.text;
      if (decoded.fallback !== undefined && !fallbacks.includes(decoded.fallback)) {
        fallbacks.push(decoded.fallback);
      }
    }
    cursor = match.index + whole.length;
    previousWordEnd = cursor;
  }
  return { text: out + input.slice(cursor), fallbacks };
}
