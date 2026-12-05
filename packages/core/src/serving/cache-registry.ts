/**
 * Leaf registry for process-level serving cache trimmers.
 * Kept import-free so circular serving modules (`canon`, `ledger`, `index-health`,
 * `candidates`) can register trimmers at module evaluation time without ESM TDZ errors.
 */
const servingCacheTrimmers: (() => void)[] = [];

export function registerServingCacheTrimmer(trimmer: () => void): void {
  servingCacheTrimmers.push(trimmer);
}

export function runServingCacheTrimmers(): void {
  for (const trimmer of servingCacheTrimmers) trimmer();
}
