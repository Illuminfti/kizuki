/**
 * Native SQLite+Vector+PPR store opener for @kizuki/retrieval-pg.
 * Zero WASM, zero PGlite runtime dependency.
 */

import { NativeRetrievalDb } from "../../core/src/retrieval/native-store";

export type { NativeRetrievalDb };

/** Legacy PGlite extension hashes retained only for owned-generation cleanup validation. */
export const EXTENSION_HASHES = {
  vector: "881caf1c550dc4ecde6bfae95018d90684c6a61189273f13e0071595819513a2",
  trgm: "4e76ac1614c092647846eecdbb1f7e8453113d5b326c3113984155b4f780e534",
} as const;

export function openNativeDatabase(dataDir: string): NativeRetrievalDb {
  return new NativeRetrievalDb(dataDir);
}
