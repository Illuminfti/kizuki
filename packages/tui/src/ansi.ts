import terminalWidth from "string-width";
import { sanitize, stripAnsi } from "@kizuki/core/internal";
export { sanitize, stripAnsi };

export const ESC = "\x1b";
export const CSI = `${ESC}[`;

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export const graphemes = (text: string): string[] => [...graphemeSegmenter.segment(stripAnsi(text))].map(({ segment }) => segment);
export const charWidth = (ch: string): number => terminalWidth(ch, { ambiguousIsNarrow: false });
export const stringWidth = (text: string): number => terminalWidth(stripAnsi(text), { ambiguousIsNarrow: false });

export function truncate(text: string, width: number, ellipsis = "…"): string {
  if (width <= 0) return "";
  if (stringWidth(text) <= width) return text;
  const tail = stringWidth(ellipsis) <= width ? ellipsis : "";
  const budget = Math.max(0, width - stringWidth(tail));
  let out = "", used = 0;
  for (const ch of graphemes(text)) {
    const w = charWidth(ch);
    if (used + w > budget) break;
    out += ch; used += w;
  }
  return (out.length === 0 && budget > 0 ? "?" : out) + tail;
}

export function padEnd(text: string, width: number): string {
  if (width <= 0) return "";
  const fitted = stringWidth(text) > width ? truncate(stripAnsi(text), width, "") : text;
  return fitted + " ".repeat(Math.max(0, width - stringWidth(fitted)));
}

export function wrap(text: string, width: number): string[] {
  const w = Math.max(1, width), out: string[] = [];
  for (const paragraph of text.split("\n")) {
    if (paragraph.trim().length === 0) { out.push(""); continue; }
    let line = "", lineWidth = 0;
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const wordWidth = stringWidth(word);
      if (wordWidth > w) {
        if (line.length > 0) { out.push(line); line = ""; lineWidth = 0; }
        let chunk = "", chunkWidth = 0;
        for (const ch of graphemes(word)) {
          const cw = charWidth(ch);
          if (cw > w) { if (chunk.length > 0) out.push(chunk); chunk = ""; chunkWidth = 0; out.push("?"); continue; }
          if (chunkWidth + cw > w) { if (chunk.length > 0) out.push(chunk); chunk = ""; chunkWidth = 0; }
          chunk += ch; chunkWidth += cw;
        }
        line = chunk; lineWidth = chunkWidth; continue;
      }
      const sep = line.length > 0 ? 1 : 0;
      if (lineWidth + sep + wordWidth > w) { out.push(line); line = word; lineWidth = wordWidth; }
      else { line = sep ? `${line} ${word}` : word; lineWidth += sep + wordWidth; }
    }
    if (line.length > 0) out.push(line);
  }
  return out;
}

export function colorsEnabled(env: Record<string, string | undefined> = process.env, isTTY = true): boolean {
  return isTTY && !(env["NO_COLOR"] !== undefined && env["NO_COLOR"] !== "") && env["TERM"] !== "dumb";
}

export interface Paint {
  enabled: boolean;
  bold(s: string): string;
  dim(s: string): string;
  inverse(s: string): string;
  fg(color: number, s: string): string;
  fgBold(color: number, s: string): string;
}

const sgr = (codes: string, s: string): string => `${CSI}${codes}m${s}${CSI}0m`;

export function paint(enabled: boolean): Paint {
  if (!enabled) {
    const id = (s: string): string => s;
    return { enabled, bold: id, dim: id, inverse: id, fg: (_c, s) => s, fgBold: (_c, s) => s };
  }
  return {
    enabled, bold: (s) => sgr("1", s), dim: (s) => sgr("2", s), inverse: (s) => sgr("7", s),
    fg: (c, s) => sgr(`38;5;${c}`, s), fgBold: (c, s) => sgr(`1;38;5;${c}`, s),
  };
}

export const COLOR = { accent: 110, ok: 71, warn: 179, danger: 167, entity: 74, capture: 108, edit: 179, merge: 139, deletion: 167, purge: 203, rule: 240, meta: 245 } as const;
