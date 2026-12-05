import type { EmbeddingSpace, RetrievalDoc, RetrievalQuery, Sensitivity } from "@kizuki/core";
import { PortError } from "@kizuki/core";
import { chunkContentHash } from "../../core/src/retrieval/chunker";
import { canonicalJson } from "../../core/src/retrieval/native-store";
import type {
  NativeCandidateRow,
  NativeCorpusSize,
  NativeHealthCounts,
  NativePendingRow,
  NativeStoredEdge,
  PrecomputedChunk,
} from "../../core/src/retrieval/native-store";
import { chunkDocument } from "./store";
import type { StoredEdge } from "./store";
import { runStoreTransaction } from "./txn";
import {
  openDirectBackend,
  openWorkerBackend,
  type NativeBackend,
  type SqlDatabase,
  type SqlExecutor,
} from "./worker-database";

export interface CandidateRow {
  doc: RetrievalDoc;
  score: number;
  chunk_index?: number;
  body?: string;
  vector?: Float32Array;
}

export interface PendingRow {
  chunk_id: string;
  doc_id: string;
  title: string;
  body: string;
  chunk_index: number;
  revision: string;
  content_hash: string;
}

/** One FIFO serializes complete interactions; model calls never enter it. */
export class SqlStore {
  private tail: Promise<unknown> = Promise.resolve();
  private terminal = false;
  private active = 0;
  private ready: Promise<void> = Promise.resolve();
  readonly db: SqlDatabase;

  private constructor(private readonly backend: NativeBackend) {
    this.db = backend.db;
  }

  static async connect(dataDir: string, background: boolean): Promise<SqlStore> {
    const backend = background ? openWorkerBackend(dataDir) : openDirectBackend(dataDir);
    return new SqlStore(backend);
  }

  static async open(dataDir: string): Promise<SqlStore> {
    const store = await SqlStore.connect(dataDir, false);
    try {
      await store.initialize(dataDir);
      return store;
    } catch (error) {
      await store.close();
      throw error;
    }
  }

  initialize(_dataDir: string, finish?: () => Promise<void>): Promise<void> {
    this.active += 1;
    this.ready = this.backend
      .call<void>("initialize")
      .then(finish)
      .finally(() => {
        this.active -= 1;
      });
    return this.ready;
  }

  run<T>(fn: () => Promise<T>): Promise<T> {
    const pending = this.tail
      .then(async () => {
        await this.ready;
        if (this.terminal) {
          throw new PortError("unavailable", "owned_generation_changed_restart_required", false);
        }
        this.active += 1;
        try {
          return await fn();
        } finally {
          this.active -= 1;
        }
      })
      .catch((error) => {
        if (error instanceof PortError || (error instanceof DOMException && error.name === "AbortError")) {
          throw error;
        }
        throw new PortError("unavailable", "retrieval SQL operation failed", false);
      });
    this.tail = pending.catch(() => {});
    return pending;
  }

  invalidateSpaceCache(): void {
    void this.backend.call<void>("invalidateSpaceCache").catch(() => {});
  }

  transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    return this.db.transaction((tx) => runStoreTransaction(() => fn(tx)));
  }

  /** Stops queued/future callbacks. Already active work is explicitly not contained. */
  abortForErasure(): boolean {
    this.terminal = true;
    return this.active > 0;
  }

  async close(_disposeAssets = true): Promise<void> {
    await this.tail;
    await this.ready.catch(() => {});
    await this.backend.close();
  }

  migratedFromPglite(): Promise<boolean> {
    return this.backend.call<boolean>("migratedFromPglite");
  }

  meta(key: string): Promise<unknown> {
    return this.backend.call<unknown>("meta", key);
  }

  setMeta(key: string, value: unknown, _tx?: SqlExecutor): Promise<void> {
    return this.backend.call<void>("setMeta", key, value);
  }

  deleteMetaKeys(keys: readonly string[]): Promise<void> {
    return this.backend.call<void>("deleteMetaKeys", keys);
  }

  getDoc(docId: string): Promise<RetrievalDoc | null> {
    return this.backend.call<RetrievalDoc | null>("getDoc", docId);
  }

  hasDoc(docId: string): Promise<boolean> {
    return this.backend.call<boolean>("hasDoc", docId);
  }

  listDocsPage(afterDocId: string, limit: number): Promise<RetrievalDoc[]> {
    return this.backend.call<RetrievalDoc[]>("listDocsPage", afterDocId, limit);
  }

  hasAnyDocs(): Promise<boolean> {
    return this.backend.call<boolean>("hasAnyDocs");
  }

  hasAnyEmbeddedChunks(): Promise<boolean> {
    return this.backend.call<boolean>("hasAnyEmbeddedChunks");
  }

  retainedSize(excludeIds: readonly string[] = []): Promise<NativeCorpusSize> {
    return this.backend.call<NativeCorpusSize>("retainedSize", excludeIds);
  }

  healthCounts(): Promise<NativeHealthCounts> {
    return this.backend.call<NativeHealthCounts>("healthCounts");
  }

  private precomputeChunks(
    doc: RetrievalDoc,
    tokens: number,
    overlap: number,
    countTokens?: (text: string) => number,
  ): PrecomputedChunk[] {
    return chunkDocument(doc, tokens, overlap, countTokens).map((chunk) => ({
      chunk_id: chunk.chunk_id,
      index: chunk.index,
      text: chunk.text,
      content_hash: chunkContentHash(chunk.text, doc.title),
    }));
  }

  async writeDoc(
    _tx: SqlExecutor,
    doc: RetrievalDoc,
    tokens: number,
    overlap: number,
    countTokens?: (text: string) => number,
    knownEmpty = false,
    cacheSpace: EmbeddingSpace | null = null,
    now?: string,
  ): Promise<void> {
    const precomputed = this.precomputeChunks(doc, tokens, overlap, countTokens);
    await this.backend.call(
      "writeDoc",
      doc,
      { tokens, overlap, mode: "plain", precomputed },
      {
        knownEmpty,
        cacheSpace,
        ...(now === undefined ? {} : { now }),
      },
    );
  }

  /** Replaces the document's chunks; their vectors are gone until embedded again. */
  async writeChunks(
    _tx: SqlExecutor,
    doc: RetrievalDoc,
    tokens: number,
    overlap: number,
    countTokens?: (text: string) => number,
    knownEmpty = false,
  ): Promise<void> {
    const precomputed = this.precomputeChunks(doc, tokens, overlap, countTokens);
    await this.backend.call(
      "writeChunks",
      doc,
      { tokens, overlap, mode: "plain", precomputed },
      { knownEmpty },
    );
  }

  persistEmbeddings(
    items: readonly {
      readonly chunk_id: string;
      readonly revision: string;
      readonly content_hash: string;
      readonly vector: Float32Array;
    }[],
    space: EmbeddingSpace,
    now: string,
  ): Promise<string[]> {
    return this.backend.call<string[]>("persistEmbeddings", items, space, now);
  }

  lookupCachedVector(spaceId: string, dims: number, contentHash: string): Promise<Float32Array | null> {
    return this.backend.call<Float32Array | null>("lookupCachedVector", spaceId, dims, contentHash);
  }

  lookupCachedVectorsBatch(
    spaceId: string,
    dims: number,
    contentHashes: readonly string[],
  ): Promise<Record<string, Float32Array>> {
    return this.backend.call<Record<string, Float32Array>>(
      "lookupCachedVectorsBatch",
      spaceId,
      dims,
      contentHashes,
    );
  }

  injectPhantom(docId: string, now: string): Promise<void> {
    return this.backend.call<void>("injectPhantom", docId, now);
  }

  clearActiveDocs(): Promise<void> {
    return this.backend.call<void>("clearActiveDocs");
  }

  clearRebuildStaging(): Promise<void> {
    return this.backend.call<void>("clearRebuildStaging");
  }

  prepareIncomingRebuildTable(): Promise<void> {
    return this.backend.call<void>("prepareIncomingRebuildTable");
  }

  dropIncomingRebuildTable(): Promise<void> {
    return this.backend.call<void>("dropIncomingRebuildTable");
  }

  stageIncomingRebuildBatch(
    entries: readonly { readonly doc_id: string; readonly doc: string }[],
  ): Promise<void> {
    return this.backend.call<void>("stageIncomingRebuildBatch", entries);
  }

  computeIncomingRebuildIdentity(
    chunkingId: string,
    snapshotId: string | null,
    space: EmbeddingSpace | null,
  ): Promise<string> {
    return this.backend.call<string>(
      "computeIncomingRebuildIdentity",
      chunkingId,
      snapshotId,
      space,
    );
  }

  commitIncomingRebuildStagingIfChanged(identity: string): Promise<boolean> {
    return this.backend.call<boolean>("commitIncomingRebuildStagingIfChanged", identity);
  }

  listRebuildDocsPage(afterDocId: string, limit: number): Promise<RetrievalDoc[]> {
    return this.backend.call<RetrievalDoc[]>("listRebuildDocsPage", afterDocId, limit);
  }

  getRebuildVectorsForDocs(docIds: readonly string[]): Promise<Map<string, Float32Array>> {
    return this.backend.call<Map<string, Float32Array>>("getRebuildVectorsForDocs", docIds);
  }

  insertRebuildVectors(
    entries: readonly {
      readonly chunk_id: string;
      readonly doc_id: string;
      readonly vector: Float32Array;
    }[],
  ): Promise<void> {
    return this.backend.call<void>("insertRebuildVectors", entries);
  }

  applyRebuildVectorsToChunks(space: EmbeddingSpace, now: string): Promise<void> {
    return this.backend.call<void>("applyRebuildVectorsToChunks", space, now);
  }

  rebuildFtsIndex(): Promise<void> {
    return this.backend.call<void>("rebuildFtsIndex");
  }

  rebuildEntityEdges(): Promise<void> {
    return this.backend.call<void>("rebuildEntityEdges");
  }

  removeByIds(ids: readonly string[]): Promise<void> {
    return this.backend.call<void>("removeByIds", ids);
  }

  removeByProvenanceCore(eventIds: readonly string[]): Promise<void> {
    return this.backend.call<void>("removeByProvenanceCore", eventIds);
  }

  sealErasedEvidence(): Promise<void> {
    return this.backend.call<void>("sealErasedEvidence");
  }

  verifyIdsPresent(ids: readonly string[]): Promise<string[]> {
    return this.backend.call<string[]>("verifyIdsPresent", ids);
  }

  verifyProvenancePresent(eventIds: readonly string[]): Promise<string[]> {
    return this.backend.call<string[]>("verifyProvenancePresent", eventIds);
  }

  async lexical(query: RetrievalQuery): Promise<CandidateRow[]> {
    const rows = await this.backend.call<NativeCandidateRow[]>("lexical", query);
    return rows.map((row) => ({ doc: row.doc, score: row.score }));
  }

  async vector(
    query: RetrievalQuery,
    vector: Float32Array,
    space: EmbeddingSpace,
  ): Promise<CandidateRow[]> {
    const res = await this.backend.call<{
      readonly rows: NativeCandidateRow[];
      readonly evaluated: number;
      readonly usedInt8Prefilter: boolean;
    }>("vector", query, vector, space);
    return res.rows.map((row) => ({
      doc: row.doc,
      score: row.score,
      ...(row.chunk_index === undefined ? {} : { chunk_index: row.chunk_index }),
      ...(row.body === undefined ? {} : { body: row.body }),
      ...(row.vector === undefined ? {} : { vector: row.vector }),
    }));
  }

  spaceMismatch(space: EmbeddingSpace, query?: RetrievalQuery): Promise<boolean> {
    return this.backend.call<boolean>("spaceMismatch", space, query);
  }

  ensureSpace(space: EmbeddingSpace): Promise<void> {
    return this.backend.call<void>("ensureSpace", space);
  }

  pending(limit: number, only?: readonly string[]): Promise<PendingRow[]> {
    return this.backend.call<NativePendingRow[]>("pending", limit, only);
  }

  reuseVectors(
    docId: string,
    title: string,
    chunks: readonly { chunk_id: string; index: number; text: string }[],
  ): Promise<boolean> {
    return this.backend.call<boolean>("reuseVectorsForRebuild", docId, title, chunks);
  }

  pendingCount(query?: RetrievalQuery): Promise<number> {
    return this.backend.call<number>("pendingCount", query);
  }

  hasPending(query?: RetrievalQuery): Promise<boolean> {
    return this.backend.call<boolean>("hasPending", query);
  }

  edges(
    ceiling: Sensitivity,
    query?: RetrievalQuery,
    candidateIds?: readonly string[],
  ): Promise<StoredEdge[]> {
    return this.backend.call<NativeStoredEdge[]>("edges", ceiling, query, candidateIds);
  }

  edgesForVerifiedSources(candidateIds: readonly string[]): Promise<StoredEdge[]> {
    return this.backend.call<NativeStoredEdge[]>("edgesForVerifiedSources", candidateIds);
  }
}

export function formatVector(vector: Float32Array): string {
  return `[${vector.join(",")}]`;
}

export function parseVectorText(raw: string): Float32Array {
  const start = raw.charCodeAt(0) === 91 ? 1 : 0;
  const end = raw.charCodeAt(raw.length - 1) === 93 ? raw.length - 1 : raw.length;
  if (start >= end) return new Float32Array(0);
  let count = 1;
  for (let i = start; i < end; i += 1) {
    if (raw.charCodeAt(i) === 44) count += 1;
  }
  const out = new Float32Array(count);
  let idx = 0;
  let from = start;
  for (let i = start; i <= end; i += 1) {
    if (i === end || raw.charCodeAt(i) === 44) {
      out[idx++] = Number(raw.slice(from, i));
      from = i + 1;
    }
  }
  return out;
}

export function canonical(value: unknown): string {
  return canonicalJson(value);
}
