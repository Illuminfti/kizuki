import { diffLines, type DiffLine } from "@kizuki/core";
export { diffLines, type DiffLine };

export const DIFF_LINE_CAP = 200;
export const DIFF_CHAR_CAP = 16_000;
export interface BoundedDiff { lines: DiffLine[]; truncated: boolean; beforeChars: number; afterChars: number; }

export function boundedDiff(before: string, after: string): BoundedDiff {
  const raw = diffLines(before.slice(0, DIFF_CHAR_CAP), after.slice(0, DIFF_CHAR_CAP));
  return {
    lines: raw.slice(0, DIFF_LINE_CAP),
    truncated: raw.length > DIFF_LINE_CAP || before.length > DIFF_CHAR_CAP || after.length > DIFF_CHAR_CAP,
    beforeChars: before.length,
    afterChars: after.length,
  };
}
