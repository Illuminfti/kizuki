/** The serving layer provides a fresh predicate for one operation. Registry
 * code never decides whether a ledger event or source is still authorized. */
export type EvidenceCheck = (input: { readonly citations: readonly string[] }) => boolean;

// A corrupt citation list must never become an uncited, permitted record.
export function admitsEvidence(allow: EvidenceCheck, raw: string): boolean {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return false; }
  return Array.isArray(value) && value.every(v => typeof v === "string" && v.trim().length > 0) &&
    allow({citations: value});
}
