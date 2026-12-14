import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { openLedger } from "../../core/src/ledger/db";
import { initSearch } from "../../core/src/search/schema";

/** Writer bootstrap. Keep migrations off read-only command paths. */
export function openVaultDb(vaultPath: string): Database {
  const db = openLedger(join(vaultPath, ".kizuki", "kizuki.db"));
  initSearch(db);
  return db;
}
