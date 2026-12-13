import type { Database } from "bun:sqlite";
import type { EngramAuthCandidate } from "./engram-auth";
import { OWNER } from "../agents/types";
import { guardLedgerRead } from "./audit-capability";

type EvidenceCheck = (input: EngramAuthCandidate) => boolean;
const RECEIPT = /^(?:sha256|sim-(?:plan|verdict|support|evidence)):[0-9a-f]{64}$/;

// The range check is deliberately conservative. There is no reserved
// namespace in the ledger. Even a single overlap requires the live
// authorizer. event_purges can lack an event_id index, so visit it once.
function disjoint(db: Database): boolean {
  const overlap = (column:string) =>
    `(${column} >= 'sha256:' AND ${column} < 'sha256;') OR (${column} >= 'sim-' AND ${column} < 'sim.')`;
  return db.query(`SELECT 1 WHERE
    EXISTS (SELECT 1 FROM events WHERE ${overlap("event_id")}) OR
    EXISTS (SELECT 1 FROM source_grants WHERE ${overlap("source_key")}) OR
    EXISTS (SELECT 1 FROM event_purges WHERE ${overlap("event_id")})`).get() === null;
}

/** Owner history alone can consist entirely of opaque, non-ledger
 * receipts. Prove that for this read inside the ledger snapshot. Any
 * other reference discards the entire projection and reruns the reader
 * with the same full Core checks as recall, including event aliases.
 * Both callbacks are synchronous and their predicates expire on return. */
export async function readOwnerReceiptHistory<T>(
  db: Database,
  vaultPath: string,
  read: (allow: EvidenceCheck) => T,
): Promise<T> {
  const project = (allow: EvidenceCheck): T => {
    let active = true;
    try {
      return read(candidate => active && allow(candidate));
    } finally { active = false; }
  };
  const checkLedger = guardLedgerRead(db);
  const partial = db.transaction(() => {
    let clean: boolean | undefined;
    let fallback = false;
    const value = project(({citations}) => {
      if (fallback) return false;
      if (citations.length === 0) return true;
      if (citations.every(c => RECEIPT.test(c)) && (clean ??= disjoint(db))) return true;
      fallback = true;
      return false;
    });
    return fallback ? null : { value };
  }).deferred();
  if (partial !== null) {
    checkLedger();
    return partial.value;
  }
  const {createEngramEvidenceAuthorizer} = await import("./engram-auth");
  const result = db.transaction(() => project(createEngramEvidenceAuthorizer({
    db, vaultPath, principal: OWNER, sourcePurpose: "recall",
  }))).deferred();
  checkLedger();
  return result;
}
