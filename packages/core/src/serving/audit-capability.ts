import type { Database } from "bun:sqlite";
import { ServeError } from "./types";
import { ledgerCursorsSettled } from "../ledger/lifetime";
import { recordImmediateAudit, reserveAudit, updateAudit } from "../agents/audit";

import type { AuditDenial, AuditItem, Principal, Tool } from "../agents/types";

export type FinishAudit = (args: Record<string, unknown>, served: AuditItem[], denied: AuditDenial[]) => void;
type Reservation =
  | { allow: true; finish: FinishAudit }
  | { allow: false; retry_after_seconds: number };

/** A reservation belongs to its original admission, even when a fresh
 * projection must use a later grant. Only this call receives its finalizer.
 * No per-reader collection of previous audit IDs is needed. */
function reserveOn(
  db: Database,
  assertCurrent: (() => void) | undefined,
  principal: Principal,
  tool: Tool,
  args: Record<string, unknown>,
  at: string,
): Reservation {
  assertCurrent?.();
  const result = reserveAudit(db, principal, tool, args, at);
  assertCurrent?.();
  if (!result.allow) return { allow: false, retry_after_seconds: result.retry_after_seconds };
  const expected = { principal, tool, at };
  return {
    allow: true,
    finish(query, served, denied) {
      const write = () => updateAudit(db, result.audit_id, query, served, denied, expected);
      // During publication the private writer already owns the transaction
      // and the enclosing custody checks. A refusal outside it needs both.
      if (assertCurrent === undefined || db.inTransaction) return write();
      assertCurrent();
      db.transaction(() => {
        write();
        assertCurrent();
      }).immediate();
    },
  };
}

interface AuditCapability {
  publishRead<T>(publish: () => T): T;
  reserve(principal: Principal, tool: Tool, args: Record<string, unknown>, at: string): Reservation;
  record: (...args: Tail<Parameters<typeof recordImmediateAudit>>) => string;
}
type Tail<T extends unknown[]> = T extends [unknown, ...infer R] ? R : never;
const bound = new WeakMap<Database, AuditCapability>();

/** Autocommit alone cannot rule out a SELECT pinning an old WAL snapshot. */
export function assertSettledRead(db: Database): void {
  if (!ledgerCursorsSettled(db) || db.inTransaction) throw new ServeError("held", "ledger read is not settled");
}

export interface LedgerChangeToken {
  readonly dv: number;
  readonly sv: number;
  readonly tc: number;
}

export function ledgerChangeToken(db: Database): LedgerChangeToken | null {
  return db.query<LedgerChangeToken, []>(
    "SELECT (SELECT data_version FROM pragma_data_version) AS dv, (SELECT schema_version FROM pragma_schema_version) AS sv, total_changes() AS tc",
  ).get();
}

export function ledgerUnchanged(db: Database, prior?: LedgerChangeToken): boolean {
  if (prior === undefined) return false;
  const now = ledgerChangeToken(db);
  return now !== null && now.dv === prior.dv && now.sv === prior.sv && now.tc === prior.tc;
}

/** A result must not cross a model await or a projection on another
 * database after a ledger change. Check on the same connection at both
 * boundaries, without holding a writer or trusting audit-only deltas. */
export function guardLedgerRead(db: Database): () => void {
  assertSettledRead(db);
  const token = ledgerChangeToken(db);
  if (!token) throw new ServeError("held", "ledger read is not settled");
  return () => {
    assertSettledRead(db);
    if (!ledgerUnchanged(db, token)) {
      throw new ServeError("held", "ledger changed during recall. Retry the request");
    }
  };
}

/** Internal composition seam: the reader and writer are admitted by one ledger opener. */
export function bindServingAudit(reader: Database, writer: Database, assertCurrent: () => void): void {
  if (bound.has(reader)) throw new Error("serving audit is already bound");
  bound.set(reader, {
    publishRead(publish) {
      // Pin the reader only AFTER excluding concurrent commits on the same
      // inode. Never promote a query-only reader, or expose the writer.
      assertSettledRead(reader);
      if (writer.inTransaction) throw new Error("read publication cannot nest");
      return writer.transaction(() => {
        assertCurrent();
        if (reader.query<{ query_only: number }, []>("PRAGMA query_only").get()?.query_only !== 1) {
          throw new Error("ledger reader is not query-only");
        }
        // The separate handle may finalize the audit and nothing else.
        // A v2 reader can use an existing matching principal reference,
        // but only an ordinary publisher can issue or rotate one.
        const result = reader.transaction(publish).deferred();
        // Sealing can itself touch the reader. Refuse before committing
        // the tentative success if it left another statement stepped.
        assertSettledRead(reader);
        assertCurrent();
        return result;
      }).immediate();
    },
    reserve(principal, tool, args, at) {
      return reserveOn(writer, assertCurrent, principal, tool, args, at);
    },
    record(principal, tool, args, served, denied, at, options) {
      assertCurrent();
      const id = recordImmediateAudit(writer, principal, tool, args, served, denied, at, {
        ...options,
        beforeCommit: () => {
          options?.beforeCommit?.();
          assertCurrent();
        },
      });
      assertCurrent();
      return id;
    },
  });
}

export function withReadPublication<T>(db: Database, publish: () => T): T {
  const capability = bound.get(db);
  return capability === undefined ? db.transaction(publish).immediate() : capability.publishRead(publish);
}

export function hasBoundServingAudit(db: Database): boolean {
  return bound.has(db);
}

export function reserveServingAudit(
  db: Database, principal: Principal, tool: Tool, args: Record<string, unknown>, at: string,
): Reservation {
  return bound.get(db)?.reserve(principal, tool, args, at) ?? reserveOn(db, undefined, principal, tool, args, at);
}

export function recordServingAudit(db: Database, ...args: Tail<Parameters<typeof recordImmediateAudit>>): string {
  return bound.get(db)?.record(...args) ?? recordImmediateAudit(db, ...args);
}
