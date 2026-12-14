import { tokenText } from "../imap/tokenizer";
import type { Token } from "../imap/tokenizer";
import { MAX_MIME_DEPTH, MAX_MIME_PARTS } from "./parse";
import type { ContentDisposition, ContentType } from "./parse";

/** Leaf of a `BODYSTRUCTURE` reply used to preserve attachment refs on header-only captures. */
export interface StructurePart {
  path: string;
  contentType: ContentType;
  disposition: ContentDisposition | null;
}

function pairs(token: Token | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (token?.kind !== "list") return out;
  for (let i = 0; i + 1 < token.items.length; i += 2) {
    const key = tokenText(token.items[i]).toLowerCase();
    if (key.length > 0) out[key] = tokenText(token.items[i + 1]);
  }
  return out;
}

function dispositionOf(token: Token | undefined): ContentDisposition | null {
  if (token?.kind !== "list") return null;
  const type = tokenText(token.items[0]).toLowerCase();
  return type.length === 0 ? null : { type, params: pairs(token.items[1]) };
}

function walk(token: Token, path: string, depth: number, into: StructurePart[]): void {
  if (token.kind !== "list" || depth > MAX_MIME_DEPTH || into.length >= MAX_MIME_PARTS) return;
  const { items } = token;
  if (items[0]?.kind === "list") {
    for (let i = 0; items[i]?.kind === "list"; i += 1) {
      walk(items[i]!, path.length === 0 ? String(i + 1) : `${path}.${i + 1}`, depth + 1, into);
    }
    return;
  }
  const type = tokenText(items[0]).toLowerCase();
  const subtype = tokenText(items[1]).toLowerCase();
  // RFC 3501 §7.4.2 extension offset for disposition differs by part shape.
  const dispIndex = type === "message" && subtype === "rfc822" ? 11 : type === "text" ? 9 : 8;
  into.push({
    path: path.length === 0 ? "1" : path,
    contentType: { type, subtype, params: pairs(items[2]) },
    disposition: dispositionOf(items[dispIndex]),
  });
}

export function structureParts(token: Token): StructurePart[] {
  const parts: StructurePart[] = [];
  walk(token, "", 0, parts);
  return parts;
}
