import { on } from "node:events";
import { isMainThread, type MessagePort, workerData } from "node:worker_threads";
import { PortError } from "@kizuki/core";
import type { PortErrorCode } from "@kizuki/core";
import type { NativeRetrievalDb } from "./assets";

export type NativeMethodName =
  | "initialize"
  | "queryRows"
  | "execSql"
  | "beginImmediate"
  | "commit"
  | "rollback"
  | "invalidateSpaceCache"
  | "meta"
  | "setMeta"
  | "deleteMetaKeys"
  | "getDoc"
  | "hasDoc"
  | "listDocsPage"
  | "hasAnyDocs"
  | "hasAnyEmbeddedChunks"
  | "retainedSize"
  | "healthCounts"
  | "writeDoc"
  | "writeChunks"
  | "lookupCachedVector"
  | "lookupCachedVectorsBatch"
  | "pruneOrphanedEmbeddingCache"
  | "clearEmbeddingCache"
  | "persistEmbeddings"
  | "injectPhantom"
  | "clearActiveDocs"
  | "lexical"
  | "vector"
  | "spaceMismatch"
  | "ensureSpace"
  | "pending"
  | "pendingCount"
  | "hasPending"
  | "retainedRebuildChunks"
  | "clearRebuildStaging"
  | "prepareIncomingRebuildTable"
  | "dropIncomingRebuildTable"
  | "stageIncomingRebuildBatch"
  | "computeIncomingRebuildIdentity"
  | "commitIncomingRebuildStagingIfChanged"
  | "incomingRebuildPage"
  | "getRebuildVectorsForDocs"
  | "insertRebuildVectors"
  | "applyRebuildVectorsToChunks"
  | "verifyRebuildSearch"
  | "rebuildFtsIndex"
  | "rebuildEntityEdges"
  | "removeByIds"
  | "removeByProvenanceCore"
  | "sealErasedEvidence"
  | "verifyIdsPresent"
  | "verifyProvenancePresent"
  | "edges"
  | "edgesForVerifiedSources"
  | "migratedFromPglite";

export type Request =
  | { readonly method: "call"; readonly op: NativeMethodName; readonly args: readonly unknown[] }
  | { readonly method: "close" };

export type SerializedPortError = {
  readonly code: PortErrorCode;
  readonly message: string;
  readonly retryable: boolean;
};

export type Reply =
  | { readonly id: number; readonly ok: true; readonly result: unknown }
  | { readonly id: number; readonly ok: false; readonly portError?: SerializedPortError };

export const EMBEDDED_SQL_WORKER = "kizuki.embedded-sql/v1";

function invokeNative(db: NativeRetrievalDb, op: NativeMethodName, args: readonly unknown[]): unknown {
  if (op === "migratedFromPglite") return db.migratedFromPglite;
  const fn = db[op] as (...params: unknown[]) => unknown;
  return fn.apply(db, [...args]);
}

async function serveDatabase(dataDir: string, channel: MessagePort): Promise<void> {
  const messages = on(channel, "message");
  const { openNativeDatabase } = await import("./assets");
  const db = openNativeDatabase(dataDir);
  for await (const [message] of messages) {
    const { id, request } = message as { id: number; request: Request };
    try {
      if (request.method === "close") {
        db.close();
        channel.postMessage({ id, ok: true, result: undefined });
        return;
      }
      const result = invokeNative(db, request.op, request.args);
      channel.postMessage({ id, ok: true, result });
    } catch (error) {
      if (error instanceof PortError) {
        channel.postMessage({
          id,
          ok: false,
          portError: { code: error.code, message: error.message, retryable: error.retryable },
        });
      } else {
        // Provider errors can contain captured values. Return only the refusal.
        channel.postMessage({ id, ok: false });
      }
    }
  }
}

// In a compiled executable import.meta.url is the bundled entrypoint. Finish
// the private worker here before the ordinary CLI entrypoint can run.
if (!isMainThread && workerData?.kind === EMBEDDED_SQL_WORKER) {
  try {
    await serveDatabase(workerData.directory, workerData.channel);
    process.exit(0);
  } catch {
    process.exit(1);
  }
}
