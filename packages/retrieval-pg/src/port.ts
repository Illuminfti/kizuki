import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  PortError,
  SENSITIVITY_ORDER,
  openOwnedDirectory,
  validatePortDescriptor,
  validateProvenanceEventIds,
  validateRetrievalDoc,
  validateRetrievalQuery,
  withAbortSignal,
} from "@kizuki/core";
import type {
  AbsenceProof,
  Chunk,
  EmbedProgress,
  EmbeddingPort,
  EmbeddingSpace,
  EntityRef,
  GraphQueryOptions,
  GraphResult,
  OwnedDirectory,
  PortContext,
  PortDescriptor,
  PortHealth,
  ProvenanceAbsenceProof,
  RetrievalDoc,
  RetrievalMutationReport,
  RetrievalPort,
  RetrievalQuery,
  RetrievalResult,
} from "@kizuki/core";
import { sha256Text, writeAtomic } from "./atomic";
import { EMBEDDED_RETRIEVAL_DESCRIPTOR } from "./descriptor";
import { WriterLease } from "./lease";
import type { LeaseReceipt } from "./lease";
import { removeOwnedGeneration, validateOwnedGeneration } from "./owned-generation";
import { MAX_WALK_DEPTH, candidateFromDoc, finalizeRecipe, hitsFromCandidates, walkNeighbors } from "./rank";
import { SqlStore, canonical } from "./sql-store";
import type { CandidateRow, PendingRow } from "./sql-store";
import { ChunkLimitError, chunkDocument, engineMismatch } from "./store";
import type { EmbedCheckpoint, EngineJson } from "./store";
import { assertNoStoreTransaction, runStoreTransaction } from "./txn";
import { RefreshWatcher } from "./watcher";
import type { RefreshWatcherOptions } from "./watcher";

/** Conservative opt-in capacity guard; this is not a measured RSS guarantee. */
export const EMBEDDED_ENGINE_MAX_TEXT_BYTES = 4 * 1024 * 1024;
const CORPUS_LIMITS = {
  text_bytes: EMBEDDED_ENGINE_MAX_TEXT_BYTES,
  payload_bytes: 16 * 1024 * 1024,
  documents: 5_000,
  chunks: 10_000,
  links: 20_000,
};
type CorpusSize = Record<keyof typeof CORPUS_LIMITS, number>;
const CORPUS_RESOURCES = Object.keys(CORPUS_LIMITS) as ReadonlyArray<keyof CorpusSize>;
const MIN_TEXT_BYTES = 1024 * 1024;
const MAX_TEXT_BYTES = 1024 * 1024 * 1024;
const DEFAULT_EMBEDDING_BATCH_SIZE = 2;
const MAX_EMBEDDING_BATCH_SIZE = 32;
const QUERY_VECTOR_CACHE_LIMIT = 256;
const REBUILD_STAGE_BATCH_SIZE = 500;
const REBUILD_DELETE_BATCH_SIZE = 5_000;
const REBUILD_EMBEDDED_CACHE_LIMIT = 8_192;

interface PendingEmbedding {
  readonly key: string;
  readonly chunks: Chunk[];
}

export interface EmbeddedRetrievalOptions {
  readonly max_text_bytes?: number;
  readonly embedding?: EmbeddingPort;
  readonly own_embedding?: boolean;
  readonly acquire_timeout_ms?: number;
  readonly heartbeat_ms?: number;
  readonly chunk_tokens?: number;
  readonly chunk_overlap?: number;
  readonly embedding_batch_size?: number;
  readonly holder_id?: string;
  readonly backgroundStartup?: (ready: Promise<void>) => void;
}

const textBytes = (doc: RetrievalDoc): number => Buffer.byteLength(doc.title) + Buffer.byteLength(doc.text);
const estimateTokens = (text: string): number => (text.trim().length === 0 ? 0 : Math.max(1, Math.ceil(text.trim().length / 4)));

function addCorpusSize(target: CorpusSize, delta: CorpusSize): void {
  target.text_bytes += delta.text_bytes;
  target.payload_bytes += delta.payload_bytes;
  target.documents += delta.documents;
  target.chunks += delta.chunks;
  target.links += delta.links;
}

/** Zero-allocation chunk counter matching chunkDocument() when countTokens is absent. */
function countWhitespaceChunks(text: string, tokens: number, overlap: number, maxChunks: number): number {
  const size = Math.max(1, tokens);
  const len = text.length;
  if (len < size) {
    if (maxChunks < 1) throw new ChunkLimitError(maxChunks);
    return 1;
  }
  let words = 0;
  let inWord = false;
  for (let i = 0; i < len; i += 1) {
    const c = text.charCodeAt(i);
    const ws = c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12 || (c >= 128 && /\s/.test(text[i]!));
    if (ws) inWord = false;
    else if (!inWord) { inWord = true; words += 1; }
  }
  if (words <= size) {
    if (maxChunks < 1) throw new ChunkLimitError(maxChunks);
    return 1;
  }
  const count = 1 + Math.ceil((words - size) / Math.max(1, size - overlap));
  if (count > maxChunks) throw new ChunkLimitError(maxChunks);
  return count;
}

function lruSet<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
  map.delete(key);
  if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function lruGet<V>(map: Map<string, V>, key: string): V | undefined {
  const value = map.get(key);
  if (value === undefined) return undefined;
  map.delete(key);
  map.set(key, value);
  return value;
}

export class EmbeddedRetrievalPort implements RetrievalPort {
  static validateOwnedGeneration(ctx: PortContext): void { validateOwnedGeneration(ctx.vault_path, ctx.data_dir); }
  ownsGeneration(vaultPath: string): boolean {
    return (
      resolve(vaultPath) === resolve(this.ownedVaultPath) &&
      resolve(this.ownedDataDir) === resolve(vaultPath, ".kizuki/retrieval", EMBEDDED_RETRIEVAL_DESCRIPTOR.id)
    );
  }

  readonly descriptor: PortDescriptor;
  private initialized = false;
  private closed = false;
  private readonly ownedDataDir: string;
  private readonly ownedVaultPath: string;
  private closing: Promise<void> | undefined;
  private rebuilding = false;
  private embeddingWork: Promise<EmbedProgress> | undefined;
  private watcher: RefreshWatcher | undefined;
  private selfWrites = new Map<string, string>();
  private checkpoint: EmbedCheckpoint | null = null;
  private readonly queryVectorCache = new Map<string, Float32Array>();
  private queryCacheSpaceId: string | null = null;
  lastRefreshPass = 0;

  constructor(
    private readonly ctx: PortContext,
    private readonly store: SqlStore,
    private readonly lease: WriterLease,
    readonly leaseReceipt: LeaseReceipt,
    private readonly options: EmbeddedRetrievalOptions,
    private readonly ownedRoot: OwnedDirectory | null,
  ) {
    this.ownedDataDir = ctx.data_dir;
    this.ownedVaultPath = ctx.vault_path;
    this.descriptor = validatePortDescriptor({
      ...EMBEDDED_RETRIEVAL_DESCRIPTOR,
      supports: EMBEDDED_RETRIEVAL_DESCRIPTOR.supports.filter((c) => c !== "vector" || options.embedding !== undefined),
    });
  }

  private get embedding(): EmbeddingPort | undefined { return this.options.embedding; }
  private get tokens(): number { return this.options.chunk_tokens ?? this.embedding?.space().chunk.tokens ?? 800; }
  private get overlap(): number { return this.options.chunk_overlap ?? this.embedding?.space().chunk.overlap ?? 120; }
  private get countTokens(): ((text: string) => number) | undefined { return this.embedding?.countTokens?.bind(this.embedding); }
  private get textBudget(): number { return this.options.max_text_bytes ?? EMBEDDED_ENGINE_MAX_TEXT_BYTES; }
  private chunkingId(): string { return `${this.embedding?.space().tokenizer_id ?? "whitespace"}:${this.tokens}:${this.overlap}`; }

  private effectiveSpace(): EmbeddingSpace {
    if (this.embedding === undefined) throw new PortError("unavailable", "embedding port is not configured", false);
    return { ...this.embedding.space(), chunk: { tokens: this.tokens, overlap: this.overlap } };
  }

  private embeddingBatchSize(): number {
    const candidate =
      this.options.embedding_batch_size ??
      (this.embedding as (EmbeddingPort & { readonly batch_size?: unknown }) | undefined)?.batch_size;
    return typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= 1
      ? Math.min(candidate, MAX_EMBEDDING_BATCH_SIZE)
      : DEFAULT_EMBEDDING_BATCH_SIZE;
  }

  private ensureQueryCacheSpace(spaceId: string): void {
    if (this.queryCacheSpaceId !== spaceId) { this.queryVectorCache.clear(); this.queryCacheSpaceId = spaceId; }
  }
  private cachedQueryVector(spaceId: string, text: string): Float32Array | null {
    this.ensureQueryCacheSpace(spaceId);
    return lruGet(this.queryVectorCache, `${spaceId}\0${text}`) ?? null;
  }
  private cacheQueryVector(spaceId: string, text: string, vector: Float32Array): void {
    this.ensureQueryCacheSpace(spaceId);
    lruSet(this.queryVectorCache, `${spaceId}\0${text}`, vector, QUERY_VECTOR_CACHE_LIMIT);
  }
  private clearQueryVectorCache(): void { this.queryVectorCache.clear(); this.queryCacheSpaceId = null; }
  private sealLocalState(): void { this.closed = true; this.clearQueryVectorCache(); this.watcher?.close(); }

  private assertOpen(): void { if (this.closed) throw new PortError("unavailable", "retrieval port is closed", false); }
  private assertReadable(): void { this.assertOpen(); if (!this.initialized) throw new PortError("unavailable", "retrieval engine is starting", true); }
  private assertMutable(): void {
    this.assertOpen();
    if (this.rebuilding) throw new PortError("unavailable", "retrieval rebuild is in progress; retry mutation", true);
  }
  private async assertAvailable(): Promise<void> {
    if ((await this.store.meta("migration_required")) === true) {
      throw new PortError("unavailable", "legacy retrieval requires authoritative rebuild", false);
    }
  }

  async initialize(): Promise<void> {
    this.checkpoint = (await this.store.meta("checkpoint")) as EmbedCheckpoint | null;
    await this.syncEngineMetadata();
    this.initialized = true;
  }

  private corpusLimit(resource: keyof CorpusSize): number {
    if (resource === "text_bytes") return this.textBudget;
    return CORPUS_LIMITS[resource] * Math.max(1, Math.ceil(this.textBudget / EMBEDDED_ENGINE_MAX_TEXT_BYTES));
  }
  private corpusLimits(): CorpusSize {
    const scale = Math.max(1, Math.ceil(this.textBudget / EMBEDDED_ENGINE_MAX_TEXT_BYTES));
    return {
      text_bytes: this.textBudget,
      payload_bytes: CORPUS_LIMITS.payload_bytes * scale,
      documents: CORPUS_LIMITS.documents * scale,
      chunks: CORPUS_LIMITS.chunks * scale,
      links: CORPUS_LIMITS.links * scale,
    };
  }

  private async checkCapacity(size: CorpusSize): Promise<void> {
    for (const resource of CORPUS_RESOURCES) {
      const limit = this.corpusLimit(resource);
      if (size[resource] <= limit) continue;
      await this.store.setMeta("refusal", {
        resource, requested: size[resource], limit,
        corpus_bytes: size.text_bytes, limit_bytes: this.textBudget, at: this.ctx.clock(),
      });
      await this.syncEngineMetadata();
      throw new PortError(
        "budget_exhausted",
        `embedded retrieval ${resource} exceeds the configured capacity (${size[resource]} > ${limit}); use the lexical floor`,
        false,
      );
    }
  }

  private countDocChunks(doc: RetrievalDoc, maxChunks: number): number {
    try {
      const counter = this.countTokens;
      return counter === undefined
        ? countWhitespaceChunks(doc.text, this.tokens, this.overlap, maxChunks)
        : chunkDocument(doc, this.tokens, this.overlap, counter, maxChunks).length;
    } catch (error) {
      if (!(error instanceof ChunkLimitError)) throw error;
      return error.limit + 1;
    }
  }

  private documentSize(doc: RetrievalDoc, serializedBytes?: number, docTextBytes?: number): CorpusSize {
    return {
      text_bytes: docTextBytes ?? textBytes(doc),
      payload_bytes: (serializedBytes ?? Buffer.byteLength(JSON.stringify(doc))) * 2,
      documents: 1,
      chunks: this.countDocChunks(doc, this.corpusLimit("chunks")),
      links: doc.subjects.length,
    };
  }

  async upsert(docs: readonly RetrievalDoc[]): Promise<RetrievalMutationReport> {
    this.assertMutable();
    const validated = [...new Map(docs.map((raw) => { const doc = validateRetrievalDoc(raw); return [doc.doc_id, doc] as const; })).values()];
    await this.store.run(async () => {
      this.assertMutable();
      await this.assertAvailable();
      const sizes = await this.store.retainedSize(validated.map((doc) => doc.doc_id));
      for (const doc of validated) {
        const bytes = textBytes(doc);
        await this.checkCapacity({ ...sizes, text_bytes: sizes.text_bytes + bytes });
        const serializedBytes = Buffer.byteLength(JSON.stringify(doc));
        await this.checkCapacity({ ...sizes, text_bytes: sizes.text_bytes + bytes, payload_bytes: sizes.payload_bytes + serializedBytes * 2 });
        addCorpusSize(sizes, this.documentSize(doc, serializedBytes, bytes));
        await this.checkCapacity(sizes);
      }
      const empty = !(await this.store.hasAnyDocs());
      await this.store.transaction(async (tx) => {
        if (validated.length > 0) await this.store.clearRebuildStaging();
        for (const doc of validated) await this.store.writeDoc(tx, doc, this.tokens, this.overlap, this.countTokens);
        if (this.embedding !== undefined && empty) await this.store.setMeta("chunking", this.chunkingId(), tx);
      });
    });
    if (this.embedding !== undefined) await this.runEmbedding(undefined, validated.map((doc) => doc.doc_id));
    return { processed: docs.length };
  }

  async search(query: RetrievalQuery): Promise<RetrievalResult> {
    this.assertReadable();
    const q = validateRetrievalQuery(query);
    const started = Date.now();
    const degraded: string[] = [];
    let vector: Float32Array | null = null;
    let space: EmbeddingSpace | null = null;

    if (q.mode !== "lexical") {
      if (this.embedding === undefined) {
        if (q.mode === "vector") throw new PortError("unavailable", "vector search requires an embedding port", false);
        degraded.push("vector-skipped");
      } else {
        space = this.effectiveSpace();
        if (await this.store.run(() => this.store.spaceMismatch(space!, q))) {
          if (q.mode === "vector") throw new PortError("space_mismatch", "embedding-space-mismatch; lexical fallback is available", false);
          degraded.push("embedding-space-mismatch");
          space = null;
        } else {
          const cached = this.cachedQueryVector(space.id, q.text);
          if (cached !== null) {
            vector = cached;
          } else {
            assertNoStoreTransaction("embedQuery");
            try {
              const vectors = await withDeadline(
                this.embedding.embedQuery([q.text]),
                Math.max(1, Math.floor((q.deadline_ms * 2) / 3) - (Date.now() - started)),
              );
              vector = vectors[0] ?? null;
              this.validateVector(vector, space);
              if (vector !== null) this.cacheQueryVector(space.id, q.text, vector);
            } catch (error) {
              if (q.mode === "vector" || !(error instanceof PortError)) throw error;
              degraded.push("vector-unavailable");
              vector = null;
              space = null;
            }
          }
        }
      }
    }

    return this.store.run(async () => {
      this.assertOpen();
      await this.assertAvailable();
      const lexical = q.mode === "vector" ? [] : await this.store.lexical(q);
      const vectors = vector !== null && space !== null ? await this.store.vector(q, vector, space) : [];
      const docs = new Map<string, RetrievalDoc>();
      const laneScoresByDoc = new Map<string, Record<string, number>>();
      for (const row of lexical) {
        docs.set(row.doc.doc_id, row.doc);
        const entry = laneScoresByDoc.get(row.doc.doc_id) ?? {};
        entry["lexical"] = row.score;
        laneScoresByDoc.set(row.doc.doc_id, entry);
      }
      for (const row of vectors) {
        docs.set(row.doc.doc_id, row.doc);
        const entry = laneScoresByDoc.get(row.doc.doc_id) ?? {};
        if (entry["vector"] === undefined || row.score > entry["vector"]) entry["vector"] = row.score;
        laneScoresByDoc.set(row.doc.doc_id, entry);
      }
      const edges = await this.store.edgesForVerifiedSources([...docs.keys()]);
      if (edges.length > 10000) degraded.push("graph-window");
      const visible = new Set(edges.flatMap((e) => [e.from, e.to]));
      const final = finalizeRecipe({
        lexical: lexical.map((row: CandidateRow) => candidateFromDoc(row.doc, row.score, { chunk_id: 0, keyword_hit: true, text: row.doc.text, vector: null })),
        vector: vector === null ? null : vectors.map((row: CandidateRow) => candidateFromDoc(row.doc, row.score, {
          chunk_id: row.chunk_index ?? 0, keyword_hit: false, text: row.body ?? row.doc.text,
          vector: row.vector ?? null, cosine: Number.isFinite(row.score) ? row.score : 0,
        })),
        queryVector: vector,
        edges,
        visible: (id) => visible.has(id),
      });
      if (vector !== null && (await this.store.hasPending(q))) degraded.push("vector-backlog");
      if (q.scope.kinds?.length === 0 || q.scope.subjects?.length === 0) degraded.push("scope-empty");
      if (lexical.length === 0 && vectors.length === 0 && q.text.trim() !== "" && q.mode !== "vector") degraded.push("keyword-zero");
      if (Date.now() - started > q.deadline_ms) throw new PortError("timeout", "retrieval search exceeded deadline_ms", true);
      const hits = hitsFromCandidates(final, docs, q.text, q.limit, laneScoresByDoc);
      let tokensUsed = 0;
      for (const hit of hits) tokensUsed += estimateTokens(hit.snippet);
      return {
        hits, degraded, timings_ms: { total: Date.now() - started }, space: space?.id ?? null,
        candidates_seen: final.length, dropped: Math.max(0, final.length - hits.length), tokens_used: tokensUsed,
      };
    });
  }

  remove(ids: readonly string[]): Promise<RetrievalMutationReport> { return this.removeMatching(ids, false); }
  removeByProvenance(eventIds: readonly string[]): Promise<RetrievalMutationReport> {
    validateProvenanceEventIds(eventIds);
    return this.removeMatching(eventIds, true);
  }
  private async removeMatching(ids: readonly string[], byProvenance: boolean): Promise<RetrievalMutationReport> {
    this.assertMutable();
    await this.store.run(async () => {
      this.assertMutable();
      await this.assertAvailable();
      await this.store.transaction(async (tx) => {
        if (byProvenance) await this.store.removeByProvenanceCore(ids);
        else await this.store.removeByIds(ids);
        if (this.checkpoint !== null && !(await this.store.hasDoc(this.checkpoint.doc_id))) {
          this.checkpoint = null;
          await this.store.setMeta("checkpoint", null, tx);
        }
      });
      if (byProvenance) await this.store.sealErasedEvidence();
    });
    this.selfWrites.clear();
    return { processed: ids.length };
  }

  verifyAbsent(ids: readonly string[]): Promise<AbsenceProof> { return this.verifyMatching(ids, false); }
  async verifyProvenanceAbsent(eventIds: readonly string[]): Promise<ProvenanceAbsenceProof> {
    validateProvenanceEventIds(eventIds);
    return { ...(await this.verifyMatching(eventIds, true)), scope: "event-provenance/v1" };
  }
  private async verifyMatching(ids: readonly string[], byProvenance: boolean): Promise<AbsenceProof> {
    this.assertOpen();
    const found = await this.store.run(async () => {
      await this.assertAvailable();
      return byProvenance ? this.store.verifyProvenancePresent(ids) : this.store.verifyIdsPresent(ids);
    });
    return {
      checked: ids.length, found, store: this.descriptor.id,
      method: byProvenance ? "sql-event-provenance" : "sql-exact-documents", at: this.ctx.clock(),
    };
  }

  async neighbors(entity: EntityRef, options: GraphQueryOptions): Promise<GraphResult> {
    this.assertReadable();
    if (
      !(options.ceiling in SENSITIVITY_ORDER) || !Number.isInteger(options.hops) ||
      options.hops < 1 || options.hops > MAX_WALK_DEPTH || !Number.isInteger(options.limit) ||
      options.limit < 1 || options.limit > 100
    ) {
      throw new PortError("config_invalid", "graph query is invalid", false);
    }
    return this.store.run(async () => {
      await this.assertAvailable();
      const edges = await this.store.edges(options.ceiling);
      const visible = new Set(edges.flatMap((e) => [e.from, e.to]));
      const walked = walkNeighbors(entity.entity_id, edges, { hops: options.hops, limit: options.limit, visible: (id) => visible.has(id) });
      return { entity: entity.entity_id, edges: walked.edges, truncated: walked.truncated || edges.length > 10000 };
    });
  }

  async health(): Promise<PortHealth> {
    this.assertOpen();
    if (!this.initialized) return { status: "unavailable", reason: "retrieval engine is starting" };
    return this.store.run(async () => {
      if ((await this.store.meta("migration_required")) === true) {
        return { status: "unavailable", reason: "legacy retrieval requires authoritative rebuild" };
      }
      const counts = await this.store.healthCounts();
      if (counts.phantoms > 0) return { status: "unavailable", reason: "phantom embeddings are present; rebuild --layer vector" };
      const stored = await this.store.meta("space");
      const detail = { ...counts, max_text_bytes: this.textBudget, queue_depth: this.queueDepth(), checkpoint: this.checkpoint };
      if (stored !== null && this.embedding !== undefined && (await this.store.spaceMismatch(this.effectiveSpace()))) {
        return { status: "degraded", degraded: ["embedding-space-mismatch"], detail };
      }
      return { status: "ready", detail };
    });
  }

  async close(): Promise<void> {
    if (this.closing !== undefined) return this.closing;
    this.sealLocalState();
    this.closing = this.store.close()
      .then(() => { this.lease.release(); })
      .finally(() => { this.ownedRoot?.close(); })
      .finally(() => (this.options.own_embedding === true ? this.embedding?.close() : undefined));
    return this.closing;
  }

  async eraseOwnedGeneration(): Promise<void> {
    if (this.closed) return Promise.reject(new PortError("unavailable", "retrieval port is already closing or closed", false));
    const root = this.ownedRoot;
    if (root === null) throw new Error("owned_directory_unsupported");
    try {
      root.assertCurrent();
    } catch {
      const active = this.store.abortForErasure();
      this.sealLocalState();
      this.lease.suspendForErasure();
      root.close();
      const err = new PortError(
        "unavailable",
        active ? "owned_generation_changed_restart_required: active_sql_uncontained" : "owned_generation_changed_restart_required",
        false,
      );
      this.closing = Promise.reject(err);
      void this.closing.catch(() => {});
      return this.closing;
    }
    this.assertReadable();
    validateOwnedGeneration(this.ownedVaultPath, this.ownedDataDir);
    const expectedStore = root.childIdentity("store");
    const releaseNative = this.lease.suspendForErasure();
    this.sealLocalState();
    this.selfWrites.clear();
    this.checkpoint = null;
    this.closing = (async () => {
      try { await this.store.close(false); } catch (error) { root.close(); throw error; }
      try {
        try { root.assertCurrent(); } catch { throw new Error("owned_generation_changed_restart_required: active_sql_uncontained"); }
        removeOwnedGeneration(this.ownedVaultPath, this.ownedDataDir, root, expectedStore);
      } finally { root.close(); releaseNative(); }
    })();
    return this.closing;
  }

  embedCheckpoint(): EmbedCheckpoint | null { return this.checkpoint; }
  queueDepth(): number { return this.lease.inspect().queue_depth; }
  acquireWaiting(holderId: string, timeoutMs: number): Promise<LeaseReceipt> { return this.lease.acquire(holderId, timeoutMs); }

  embedPending(options: { limit?: number } = {}): Promise<EmbedProgress> {
    this.assertMutable();
    assertNoStoreTransaction("embedPending");
    if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > this.corpusLimit("chunks"))) {
      throw new PortError("config_invalid", "invalid embedding pass limit", false);
    }
    return this.runEmbedding(options.limit);
  }

  private runEmbedding(limit: number | undefined, documents?: readonly string[]): Promise<EmbedProgress> {
    this.assertMutable();
    const work: Promise<EmbedProgress> = (this.embeddingWork ?? Promise.resolve())
      .then(() => undefined, () => undefined)
      .then(() => this.drainEmbeddings(limit, documents))
      .finally(() => { if (this.embeddingWork === work) this.embeddingWork = undefined; });
    this.embeddingWork = work;
    return work;
  }

  private async recutChunkDoc(docId: string): Promise<void> {
    await this.store.run(async () => {
      const doc = await this.store.getDoc(docId);
      if (doc === null) return;
      const size = await this.store.retainedSize([doc.doc_id]);
      addCorpusSize(size, this.documentSize(doc));
      await this.checkCapacity(size);
      await this.store.transaction((tx) => this.store.writeChunks(tx, doc, this.tokens, this.overlap, this.countTokens));
    });
  }

  private toEmbedChunk(c: PendingRow): Chunk {
    return { chunk_id: c.chunk_id, doc_id: c.doc_id, title: c.title, text: c.body, index: c.chunk_index };
  }

  private async drainEmbeddings(limit: number | undefined, only?: readonly string[]): Promise<EmbedProgress> {
    const embedding = this.embedding;
    if (embedding === undefined) throw new PortError("unavailable", "embedding port is not configured", false);
    const space = this.effectiveSpace();
    await this.store.run(async () => {
      await this.store.ensureSpace(space);
      await this.ensureChunking();
      await this.syncEngineMetadata();
    });
    const batchSize = this.embeddingBatchSize();
    let chunks = 0;
    const documents = new Set<string>();
    const recut = new Set<string>();
    while (!this.closed && (limit === undefined || chunks < limit)) {
      const remaining = limit === undefined ? batchSize : Math.min(batchSize, limit - chunks);
      const pending = await this.store.run(() => this.store.pending(remaining, only));
      if (pending.length === 0 || this.closed) break;

      const cachedMap = await this.store.run(() =>
        this.store.lookupCachedVectorsBatch(space.id, space.dims, pending.map((i) => i.content_hash)),
      );
      const cachedItems: PendingRow[] = [];
      const cachedVectors: Float32Array[] = [];
      const toEmbed: PendingRow[] = [];
      for (const item of pending) {
        const hit = cachedMap[item.content_hash];
        if (hit !== undefined) { cachedItems.push(item); cachedVectors.push(hit); }
        else toEmbed.push(item);
      }
      if (cachedItems.length > 0) chunks += await this.persistEmbeddingBatch(cachedItems, cachedVectors, space, documents);
      if (toEmbed.length === 0 || this.closed) continue;

      assertNoStoreTransaction("embedDocs");
      try {
        const vectors = await embedding.embedDocs(toEmbed.map((i) => this.toEmbedChunk(i)));
        chunks += await this.persistEmbeddingBatch(toEmbed, vectors, space, documents);
      } catch (error) {
        if (!(error instanceof PortError) || error.code !== "budget_exhausted") throw error;
        for (const item of toEmbed) {
          if (toEmbed.length === 1) {
            if (recut.has(item.doc_id)) throw error;
            recut.add(item.doc_id);
            await this.recutChunkDoc(item.doc_id);
            break;
          }
          try {
            const vectors = await embedding.embedDocs([this.toEmbedChunk(item)]);
            chunks += await this.persistEmbeddingBatch([item], vectors, space, documents);
          } catch (itemError) {
            if (!(itemError instanceof PortError) || itemError.code !== "budget_exhausted" || recut.has(item.doc_id)) throw itemError;
            recut.add(item.doc_id);
            await this.recutChunkDoc(item.doc_id);
          }
        }
      }
    }
    return { chunks, documents: documents.size, remaining: this.closed ? 0 : await this.store.run(() => this.store.pendingCount()) };
  }

  private async persistEmbeddingBatch(
    pending: readonly PendingRow[],
    vectors: readonly Float32Array[],
    space: EmbeddingSpace,
    documents: Set<string>,
  ): Promise<number> {
    if (vectors.length !== pending.length) {
      throw new PortError("space_mismatch", "embedding server returned an unexpected vector count", false);
    }
    for (const vector of vectors) this.validateVector(vector, space);
    if (this.closed) return 0;
    const now = this.ctx.clock();
    const items = pending.map((item, idx) => ({
      chunk_id: item.chunk_id, revision: item.revision, content_hash: item.content_hash, vector: vectors[idx]!,
    }));
    return this.store.run(() =>
      this.store.transaction(async (tx) => {
        const updated = await this.store.persistEmbeddings(items, space, now);
        if (updated.length === 0) return 0;
        const updatedIds = new Set(updated);
        let written = 0;
        let lastCheckpoint: EmbedCheckpoint | null = null;
        for (const item of pending) {
          if (!updatedIds.has(item.chunk_id)) continue;
          lastCheckpoint = { doc_id: item.doc_id, chunk_index: item.chunk_index + 1, space: space.id };
          written += 1;
          documents.add(item.doc_id);
        }
        if (lastCheckpoint !== null) {
          this.checkpoint = lastCheckpoint;
          await this.store.setMeta("checkpoint", this.checkpoint, tx);
        }
        return written;
      }),
    );
  }

  private async ensureChunking(): Promise<void> {
    const wanted = this.chunkingId();
    if ((await this.store.meta("chunking")) === wanted) return;
    if (await this.store.hasAnyEmbeddedChunks()) {
      throw new PortError("space_mismatch", "chunk configuration changed; rebuild from authoritative documents", false);
    }
    const size: CorpusSize = { text_bytes: 0, payload_bytes: 0, documents: 0, chunks: 0, links: 0 };
    for (let last = ""; ; ) {
      const docs = await this.store.listDocsPage(last, REBUILD_STAGE_BATCH_SIZE);
      if (docs.length === 0) break;
      for (const doc of docs) { addCorpusSize(size, this.documentSize(doc)); await this.checkCapacity(size); }
      last = docs[docs.length - 1]!.doc_id;
    }
    for (let last = ""; ; ) {
      const docs = await this.store.listDocsPage(last, REBUILD_STAGE_BATCH_SIZE);
      if (docs.length === 0) break;
      await this.store.transaction(async (tx) => {
        for (const doc of docs) await this.store.writeChunks(tx, doc, this.tokens, this.overlap, this.countTokens);
      });
      last = docs[docs.length - 1]!.doc_id;
    }
    await this.store.setMeta("chunking", wanted);
  }

  private validateVector(vector: Float32Array | null, space: EmbeddingSpace): void {
    if (vector === null || vector.length !== space.dims) {
      throw new PortError("space_mismatch", "embedding-space-mismatch; lexical fallback is available", false);
    }
    for (let i = 0; i < vector.length; i += 1) {
      if (!Number.isFinite(vector[i])) {
        throw new PortError("space_mismatch", "embedding-space-mismatch; lexical fallback is available", false);
      }
    }
  }

  embedInsideOpenTransaction(): Promise<Float32Array[]> {
    return runStoreTransaction(() => { assertNoStoreTransaction("embedDocs"); return Promise.resolve([] as Float32Array[]); });
  }

  async injectPhantom(docId: string): Promise<void> {
    this.assertOpen();
    await this.store.run(() => this.store.injectPhantom(docId, this.ctx.clock()));
  }

  async rebuildLayer(layer: "search" | "vector" | "graph" | "entities" | "all"): Promise<void> {
    this.assertMutable();
    if (this.embeddingWork !== undefined) throw new PortError("unavailable", "embedding work is active; retry rebuild", true);
    if (layer === "all") {
      throw new PortError("config_invalid", "all-layer rebuild requires authoritative documents via rebuildFromDocuments", false);
    }
    if (layer === "vector") {
      if (this.embedding === undefined) throw new PortError("unavailable", "vector rebuild requires an embedding port", false);
      const store = this.store;
      await this.rebuildDocuments(
        (async function* () {
          for (let last = ""; ; ) {
            const docs = await store.run(() => store.listDocsPage(last, REBUILD_STAGE_BATCH_SIZE));
            if (docs.length === 0) break;
            for (const doc of docs) { last = doc.doc_id; yield doc; }
          }
        })(),
        false,
      );
      return;
    }
    await this.store.run(() =>
      this.store.transaction(async (tx) => {
        if (layer === "search") await this.store.rebuildFtsIndex();
        else await this.store.rebuildEntityEdges();
        await this.store.setMeta("rebuilt", this.ctx.clock(), tx);
      }),
    );
    await this.store.run(() => this.syncEngineMetadata());
  }

  rebuildFromDocuments(
    docs: AsyncIterable<RetrievalDoc> | Iterable<RetrievalDoc>,
    options: { signal?: AbortSignal; snapshot_id?: string; assertCurrent?: () => void } = {},
  ): Promise<void> {
    return this.rebuildDocuments(docs, true, options);
  }

  private async deleteRemovedDocsAgainst(sourceTable: "incoming_rebuild_docs" | "rebuild_docs"): Promise<void> {
    for (let last = ""; ; ) {
      const { rows } = await this.store.db.query<{ doc_id: string }>(
        `SELECT d.doc_id FROM retrieval_docs d
         WHERE d.doc_id > ? AND NOT EXISTS (SELECT 1 FROM ${sourceTable} s WHERE s.doc_id = d.doc_id)
         ORDER BY d.doc_id ASC LIMIT ?`,
        [last, REBUILD_DELETE_BATCH_SIZE],
      );
      if (rows.length === 0) break;
      const ids = rows.map((row) => row.doc_id);
      last = ids[ids.length - 1]!;
      await this.store.removeByIds(ids);
    }
  }

  private async stageIncomingDocs(
    docs: AsyncIterable<RetrievalDoc> | Iterable<RetrievalDoc>,
    requiresEmbedding: boolean,
    check: () => void,
  ): Promise<number> {
    await this.store.run(() => this.store.prepareIncomingRebuildTable());
    const limits = this.corpusLimits();
    const size: CorpusSize = { text_bytes: 0, payload_bytes: 0, documents: 0, chunks: 0, links: 0 };
    const stagedBatch: Array<{ doc_id: string; doc: string }> = [];
    const flushStaged = async (): Promise<void> => {
      if (stagedBatch.length === 0) return;
      const batch = stagedBatch.splice(0);
      await this.store.run(() => this.store.stageIncomingRebuildBatch(batch));
    };

    for await (const raw of docs) {
      check();
      if (requiresEmbedding) throw new PortError("unavailable", "rebuilding an embedded index requires its embedding port", false);
      const doc = validateRetrievalDoc(raw);
      const bytes = textBytes(doc);
      if (size.text_bytes + bytes > limits.text_bytes) {
        await this.store.run(() => this.checkCapacity({ ...size, text_bytes: size.text_bytes + bytes }));
      }
      const serialized = JSON.stringify(doc);
      const payload = Buffer.byteLength(serialized) * 2;
      if (size.payload_bytes + payload > limits.payload_bytes) {
        await this.store.run(() => this.checkCapacity({ ...size, text_bytes: size.text_bytes + bytes, payload_bytes: size.payload_bytes + payload }));
      }
      size.text_bytes += bytes;
      size.payload_bytes += payload;
      size.documents += 1;
      size.chunks += this.countDocChunks(doc, limits.chunks);
      size.links += doc.subjects.length;
      if (
        size.text_bytes > limits.text_bytes || size.payload_bytes > limits.payload_bytes ||
        size.documents > limits.documents || size.chunks > limits.chunks || size.links > limits.links
      ) {
        await this.store.run(() => this.checkCapacity(size));
      }
      stagedBatch.push({ doc_id: doc.doc_id, doc: serialized });
      if (stagedBatch.length >= REBUILD_STAGE_BATCH_SIZE) await flushStaged();
    }
    await flushStaged();
    return size.documents;
  }

  private async embedRebuildStaging(
    space: EmbeddingSpace,
    sameSpace: boolean,
    usingReusedTemp: boolean,
    check: () => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const batchSize = this.embeddingBatchSize();
    const embedded = new Map<string, Float32Array>();
    let batch: PendingEmbedding[] = [];
    const dupEntries: Array<{ chunk_id: string; doc_id: string; vector: Float32Array }> = [];

    const flushDupVectors = async (): Promise<void> => {
      if (dupEntries.length === 0) return;
      const slice = dupEntries.splice(0);
      await this.store.run(() => this.store.transaction(async () => { await this.store.insertRebuildVectors(slice); }));
    };

    const flush = async (): Promise<void> => {
      await flushDupVectors();
      if (batch.length === 0) return;
      check();
      assertNoStoreTransaction("embedDocs");
      const current = batch;
      batch = [];
      const vectors = await withAbortSignal(this.embedding!.embedDocs(current.map((e) => e.chunks[0]!)), signal);
      if (vectors.length !== current.length) {
        throw new PortError("space_mismatch", "embedding server returned an unexpected vector count", false);
      }
      for (const v of vectors) this.validateVector(v, space);
      check();
      const toStage: Array<{ chunk_id: string; doc_id: string; vector: Float32Array }> = [];
      for (const [at, entry] of current.entries()) {
        for (const chunk of entry.chunks) toStage.push({ chunk_id: chunk.chunk_id, doc_id: chunk.doc_id, vector: vectors[at]! });
      }
      await this.store.run(() => this.store.transaction(async () => { await this.store.insertRebuildVectors(toStage); }));
      for (const [at, entry] of current.entries()) lruSet(embedded, entry.key, vectors[at]!, REBUILD_EMBEDDED_CACHE_LIMIT);
    };

    for (let last = ""; ; ) {
      check();
      const pageDocs = usingReusedTemp
        ? await this.store.run(async () => {
            const { rows } = await this.store.db.query<{ doc: string }>(
              `SELECT r.doc FROM rebuild_docs r
               WHERE r.doc_id > ? AND NOT EXISTS (SELECT 1 FROM reused_rebuild_docs u WHERE u.doc_id = r.doc_id)
               ORDER BY r.doc_id ASC LIMIT ?`,
              [last, REBUILD_STAGE_BATCH_SIZE],
            );
            return rows.map((row) => JSON.parse(row.doc) as RetrievalDoc);
          })
        : await this.store.run(() => this.store.listRebuildDocsPage(last, REBUILD_STAGE_BATCH_SIZE));
      if (pageDocs.length === 0) break;

      const completed = await this.store.run(() => this.store.getRebuildVectorsForDocs(pageDocs.map((d) => d.doc_id)));
      const pageChunks = pageDocs.map((doc) => ({ doc, chunks: chunkDocument(doc, this.tokens, this.overlap, this.countTokens) }));

      let reusedIds: Set<string> | null = null;
      if (sameSpace && !usingReusedTemp) {
        reusedIds = await this.store.run(() =>
          this.store.transaction(async () => {
            const matched = new Set<string>();
            for (const { doc, chunks } of pageChunks) {
              if (await this.store.reuseVectors(doc.doc_id, doc.title, chunks)) matched.add(doc.doc_id);
            }
            return matched;
          }),
        );
      }

      for (const { doc, chunks } of pageChunks) {
        check();
        if (!reusedIds?.has(doc.doc_id)) {
          for (const chunk of chunks) {
            check();
            const staged: Chunk = { chunk_id: chunk.chunk_id, doc_id: doc.doc_id, title: doc.title, text: chunk.text, index: chunk.index };
            const key = sha256Text(JSON.stringify([staged.title, staged.text]));
            const saved = completed.get(staged.chunk_id);
            if (saved !== undefined) { this.validateVector(saved, space); lruSet(embedded, key, saved, REBUILD_EMBEDDED_CACHE_LIMIT); continue; }
            const vector = lruGet(embedded, key);
            if (vector !== undefined) {
              dupEntries.push({ chunk_id: staged.chunk_id, doc_id: staged.doc_id, vector });
              if (dupEntries.length >= REBUILD_STAGE_BATCH_SIZE) await flushDupVectors();
              continue;
            }
            const duplicate = batch.find((entry) => entry.key === key);
            if (duplicate !== undefined) duplicate.chunks.push(staged);
            else batch.push({ key, chunks: [staged] });
            if (batch.length === batchSize) await flush();
          }
        }
        last = doc.doc_id;
      }
    }
    await flush();
  }

  private async rebuildDocuments(
    docs: AsyncIterable<RetrievalDoc> | Iterable<RetrievalDoc>,
    reuseVectors: boolean,
    options: { signal?: AbortSignal; snapshot_id?: string; assertCurrent?: () => void } = {},
  ): Promise<void> {
    const check = (): void => { options.signal?.throwIfAborted(); this.assertOpen(); };
    check();
    this.assertMutable();
    if (this.embeddingWork !== undefined) throw new PortError("unavailable", "embedding work is active; retry rebuild", true);
    const space = this.embedding === undefined ? null : this.effectiveSpace();
    this.rebuilding = true;
    try {
      const { storedSpace, storedChunking, hasExisting, migrationRequired } = await this.store.run(async () => ({
        storedSpace: await this.store.meta("space"),
        storedChunking: await this.store.meta("chunking"),
        hasExisting: await this.store.hasAnyDocs(),
        migrationRequired: (await this.store.meta("migration_required")) === true,
      }));
      const requiresEmbedding = space === null && storedSpace !== null;
      if (space !== null && (!Number.isInteger(space.dims) || space.dims < 1 || space.dims > 2000)) {
        throw new PortError("config_invalid", "embedding dimensions must be 1..2000", false);
      }

      const docCount = await this.stageIncomingDocs(docs, requiresEmbedding, check);
      // Release caller-supplied iterable reference immediately so large in-memory
      // snapshots are eligible for GC during embedding and commit.
      docs = [];
      const sameSpace = reuseVectors && space !== null && storedSpace !== null && canonical(storedSpace) === canonical(space);
      const canDifferential =
        hasExisting && !migrationRequired && docCount > 0 &&
        ((space === null && !requiresEmbedding) || (sameSpace && storedChunking === this.chunkingId() && this.countTokens === undefined));

      let commitMode: "zero-embed" | "differential" | "full" = "full";
      if (canDifferential) {
        const needsEmbed =
          space !== null &&
          (await this.store.run(async () => {
            const { rows } = await this.store.db.query<{ needed: number }>(
              `SELECT EXISTS(
                 SELECT 1 FROM incoming_rebuild_docs i LEFT JOIN retrieval_docs d ON d.doc_id = i.doc_id
                 WHERE d.doc_id IS NULL OR d.title != json_extract(i.doc, '$.title') OR d.body != json_extract(i.doc, '$.text')
                    OR NOT EXISTS (SELECT 1 FROM retrieval_chunks c WHERE c.doc_id = d.doc_id)
                    OR EXISTS (SELECT 1 FROM retrieval_chunks c WHERE c.doc_id = d.doc_id
                      AND (c.embedding IS NULL OR c.dims IS NULL OR c.dims != ? OR c.space != ? OR c.embedded_at IS NULL))
               ) AS needed`,
              [space.dims, space.id],
            );
            return rows[0]?.needed === 1;
          }));
        commitMode = needsEmbed ? "differential" : "zero-embed";
      }

      if (commitMode !== "zero-embed") {
        const identity = await this.store.run(() =>
          this.store.computeIncomingRebuildIdentity(this.chunkingId(), options.snapshot_id ?? null, space),
        );
        await this.store.run(() => this.store.transaction(async () => { await this.store.commitIncomingRebuildStagingIfChanged(identity); }));

        if (space !== null) {
          if (commitMode === "differential") {
            await this.store.run(() =>
              this.store.transaction(async (tx) => {
                await tx.exec("CREATE TEMP TABLE IF NOT EXISTS reused_rebuild_docs (doc_id TEXT PRIMARY KEY); DELETE FROM reused_rebuild_docs;");
                await tx.query(
                  `INSERT INTO reused_rebuild_docs(doc_id)
                   SELECT r.doc_id FROM rebuild_docs r JOIN retrieval_docs d ON d.doc_id = r.doc_id
                   WHERE d.title = json_extract(r.doc, '$.title') AND d.body = json_extract(r.doc, '$.text')
                     AND EXISTS (SELECT 1 FROM retrieval_chunks c WHERE c.doc_id = d.doc_id)
                     AND NOT EXISTS (SELECT 1 FROM retrieval_chunks c WHERE c.doc_id = d.doc_id
                       AND (c.embedding IS NULL OR c.dims IS NULL OR c.dims != ? OR c.space != ? OR c.embedded_at IS NULL))`,
                  [space.dims, space.id],
                );
              }),
            );
          }
          await this.embedRebuildStaging(space, sameSpace, commitMode === "differential", check, options.signal);
        }
      }

      await this.store.run(async () => {
        check();
        options.assertCurrent?.();
        await this.store.transaction(async (tx) => {
          if (commitMode === "full") {
            await this.store.clearActiveDocs();
            for (let last = ""; ; ) {
              const pageDocs = await this.store.listRebuildDocsPage(last, REBUILD_STAGE_BATCH_SIZE);
              if (pageDocs.length === 0) break;
              for (const doc of pageDocs) {
                check();
                await this.store.writeDoc(tx, doc, this.tokens, this.overlap, this.countTokens, true);
                last = doc.doc_id;
              }
            }
          } else {
            const source = commitMode === "zero-embed" ? "incoming_rebuild_docs" : "rebuild_docs";
            const extraFilter = commitMode === "differential" ? " OR NOT EXISTS (SELECT 1 FROM reused_rebuild_docs u WHERE u.doc_id = s.doc_id)" : "";
            await this.deleteRemovedDocsAgainst(source);
            for (let last = ""; ; ) {
              const { rows } = await tx.query<{ doc_id: string; doc: string }>(
                `SELECT s.doc_id, s.doc FROM ${source} s LEFT JOIN retrieval_docs d ON d.doc_id = s.doc_id
                 WHERE s.doc_id > ? AND (d.doc_id IS NULL OR d.doc != s.doc${extraFilter})
                 ORDER BY s.doc_id ASC LIMIT ?`,
                [last, REBUILD_STAGE_BATCH_SIZE],
              );
              if (rows.length === 0) break;
              for (const row of rows) {
                check();
                await this.store.writeDoc(tx, JSON.parse(row.doc) as RetrievalDoc, this.tokens, this.overlap, this.countTokens, false);
                last = row.doc_id;
              }
            }
            await this.store.deleteMetaKeys(["checkpoint", "refusal"]);
          }
          if (space !== null) {
            if (commitMode !== "zero-embed") await this.store.applyRebuildVectorsToChunks(space, this.ctx.clock());
            await this.store.setMeta("space", space, tx);
          }
          await this.store.setMeta("chunking", this.chunkingId(), tx);
          await this.store.setMeta("rebuilt", this.ctx.clock(), tx);
          await this.store.setMeta("migration_required", false, tx);
          if (space !== null && (await this.store.hasPending())) {
            throw new PortError("unavailable", "rebuild staging is incomplete", true);
          }
          await this.store.clearRebuildStaging();
          check();
          options.assertCurrent?.();
        });
        this.checkpoint = null;
        this.clearQueryVectorCache();
        await this.syncEngineMetadata();
      });

      for (const name of ["docs.json", "graph.json", "embed-checkpoint.json", "self-writes.json"]) {
        rmSync(join(this.ctx.data_dir, "store", name), { force: true });
      }
    } finally {
      try {
        if (!this.closed) await this.store.run(() => this.store.dropIncomingRebuildTable());
      } finally {
        this.rebuilding = false;
      }
    }
  }

  private async syncEngineMetadata(): Promise<void> {
    const space = (await this.store.meta("space")) as EmbeddingSpace | null;
    const metadata: EngineJson = {
      port: this.descriptor.id,
      contract: this.descriptor.contract,
      contract_minor: this.descriptor.contract_minor,
      space: space?.id ?? null,
      created_at: (await this.store.meta("created_at")) as string,
      rebuilt_at: (await this.store.meta("rebuilt")) as string | null,
    };
    engineMismatch(metadata, metadata);
    const path = join(this.ctx.data_dir, "engine.json");
    const refusal = await this.store.meta("refusal");
    const content = JSON.stringify({ ...metadata, ...(refusal === null ? {} : { refusal }), engine: "sqlite-hybrid", schema: 3 }) + "\n";
    if (!existsSync(path) || readFileSync(path, "utf8") !== content) writeAtomic(path, content);
  }

  watch(options: Omit<RefreshWatcherOptions, "isSelfWrite" | "refresh"> & { refresh?: () => Promise<void> }): RefreshWatcher {
    this.assertOpen();
    this.watcher?.close();
    this.watcher = new RefreshWatcher({
      root: options.root,
      refresh: options.refresh ?? (async () => { this.lastRefreshPass += 1; }),
      isSelfWrite: (path, digest) => this.selfWrites.get(path) === digest,
    });
    this.watcher.start();
    return this.watcher;
  }

  recordSelfWrite(path: string, contents: string): void {
    this.assertOpen();
    this.selfWrites.set(path, sha256Text(contents));
    writeAtomic(path, contents);
  }
  isSelfWrite(path: string, digest: string): boolean { return this.selfWrites.get(path) === digest; }
}

export async function openEmbeddedRetrievalPort(
  ctx: PortContext,
  options: EmbeddedRetrievalOptions = {},
): Promise<EmbeddedRetrievalPort> {
  if (existsSync(ctx.data_dir) && lstatSync(ctx.data_dir).isSymbolicLink()) {
    throw new PortError("config_invalid", "retrieval storage directory must not be a symlink", false);
  }
  const tokens = options.chunk_tokens ?? options.embedding?.space().chunk.tokens ?? 800;
  const overlap = options.chunk_overlap ?? options.embedding?.space().chunk.overlap ?? 120;
  if (!Number.isInteger(tokens) || tokens < 1 || tokens > 100000 || !Number.isInteger(overlap) || overlap < 0 || overlap >= tokens) {
    throw new PortError("config_invalid", "invalid retrieval chunk configuration", false);
  }
  const limit = options.max_text_bytes ?? ctx.config["max_text_bytes"];
  if (limit !== undefined && (!Number.isSafeInteger(limit) || (limit as number) < MIN_TEXT_BYTES || (limit as number) > MAX_TEXT_BYTES)) {
    throw new PortError("config_invalid", `max_text_bytes must be an integer between ${MIN_TEXT_BYTES} and ${MAX_TEXT_BYTES}`, false);
  }
  if (limit !== undefined) options = { ...options, max_text_bytes: limit as number };

  const lease = new WriterLease(ctx.data_dir, {
    ...(options.heartbeat_ms === undefined ? {} : { heartbeat_ms: options.heartbeat_ms }),
    clock: ctx.clock,
  });
  const receipt =
    options.acquire_timeout_ms === undefined
      ? lease.tryAcquire(options.holder_id ?? `pid:${process.pid}`)
      : await lease.acquire(options.holder_id ?? `pid:${process.pid}`, options.acquire_timeout_ms);

  let store: SqlStore | undefined;
  let ownedRoot: OwnedDirectory | null = null;
  try {
    try { ownedRoot = openOwnedDirectory(ctx.data_dir); } catch (error) {
      if (!(error instanceof Error) || error.message !== "owned_directory_unsupported") throw error;
    }
    const enginePath = join(ctx.data_dir, "engine.json");
    const expected: EngineJson = {
      port: EMBEDDED_RETRIEVAL_DESCRIPTOR.id,
      contract: EMBEDDED_RETRIEVAL_DESCRIPTOR.contract,
      contract_minor: EMBEDDED_RETRIEVAL_DESCRIPTOR.contract_minor,
      space: null,
      created_at: ctx.clock(),
      rebuilt_at: null,
    };
    const existing = existsSync(enginePath) ? (JSON.parse(readFileSync(enginePath, "utf8")) as EngineJson) : null;
    engineMismatch(existing, expected);

    const connected = await SqlStore.connect(ctx.data_dir, options.backgroundStartup !== undefined);
    store = connected;
    const port = new EmbeddedRetrievalPort(ctx, connected, lease, receipt, options, ownedRoot);
    const ready = connected.initialize(ctx.data_dir, async () => {
      if ((await connected.meta("created_at")) === null) {
        await connected.setMeta("created_at", existing?.created_at ?? expected.created_at);
      }
      await port.initialize();
    });
    if (options.backgroundStartup) options.backgroundStartup(ready);
    else await ready;
    return port;
  } catch (error) {
    try { await store?.close(); } finally { ownedRoot?.close(); }
    lease.release();
    throw error;
  }
}

/** @deprecated Await openEmbeddedRetrievalPort instead. */
export const createEmbeddedRetrievalPort = openEmbeddedRetrievalPort;

async function withDeadline<T>(work: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new PortError("timeout", "retrieval embedding exceeded deadline_ms", true)), milliseconds);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Retry physical erasure of a partial/broken owned generation without opening SQL. */
export async function eraseOwnedEmbeddedGeneration(ctx: PortContext): Promise<void> {
  validateOwnedGeneration(ctx.vault_path, ctx.data_dir);
  const root = openOwnedDirectory(ctx.data_dir);
  let releaseNative: (() => void) | undefined;
  try {
    const expectedStore = root.childIdentity("store");
    releaseNative = new WriterLease(ctx.data_dir, { clock: ctx.clock }).acquireMaintenance(root);
    removeOwnedGeneration(ctx.vault_path, ctx.data_dir, root, expectedStore);
  } finally {
    root.close();
    releaseNative?.();
  }
}
