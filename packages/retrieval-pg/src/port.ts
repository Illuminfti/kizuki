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
import {
  MAX_WALK_DEPTH,
  candidateFromDoc,
  finalizeRecipe,
  hitsFromCandidates,
  walkNeighbors,
} from "./rank";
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
const MIN_TEXT_BYTES = 1024 * 1024;
const MAX_TEXT_BYTES = 1024 * 1024 * 1024;
/** Fallback batch size when the embedding port does not declare its batch_size. */
const DEFAULT_EMBEDDING_BATCH_SIZE = 2;
/** Cap adaptive batching so every model call completes well within its deadline. */
const MAX_EMBEDDING_BATCH_SIZE = 32;
/** Bounded LRU cache for query vectors keyed by embedding space + query text. */
const QUERY_VECTOR_CACHE_LIMIT = 256;
/** Batch size for bulk SQL staging inserts during rebuild. */
const REBUILD_STAGE_BATCH_SIZE = 100;

interface PendingEmbedding {
  readonly key: string;
  readonly chunks: Chunk[];
}

export interface EmbeddedRetrievalOptions {
  /** Overrides `max_text_bytes` from the port configuration. */
  readonly max_text_bytes?: number;
  readonly embedding?: EmbeddingPort;
  /** The engine closes `embedding` with itself. Otherwise the caller that opened it closes it. */
  readonly own_embedding?: boolean;
  readonly acquire_timeout_ms?: number;
  readonly heartbeat_ms?: number;
  readonly chunk_tokens?: number;
  readonly chunk_overlap?: number;
  readonly embedding_batch_size?: number;
  readonly holder_id?: string;
  /** Daemon startup owns the lease immediately and observes hydration separately. */
  readonly backgroundStartup?: (ready: Promise<void>) => void;
}

function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

export class EmbeddedRetrievalPort implements RetrievalPort {
  static validateOwnedGeneration(ctx: PortContext): void {
    validateOwnedGeneration(ctx.vault_path, ctx.data_dir);
  }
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
      supports: EMBEDDED_RETRIEVAL_DESCRIPTOR.supports.filter(
        (capability) => capability !== "vector" || options.embedding !== undefined,
      ),
    });
  }

  private effectiveSpace(): EmbeddingSpace {
    if (this.embedding === undefined) {
      throw new PortError("unavailable", "embedding port is not configured", false);
    }
    return { ...this.embedding.space(), chunk: { tokens: this.tokens, overlap: this.overlap } };
  }
  private get embedding(): EmbeddingPort | undefined {
    return this.options.embedding;
  }
  private get tokens(): number {
    return this.options.chunk_tokens ?? this.embedding?.space().chunk.tokens ?? 800;
  }
  private get overlap(): number {
    return this.options.chunk_overlap ?? this.embedding?.space().chunk.overlap ?? 120;
  }
  private get countTokens(): ((text: string) => number) | undefined {
    return this.embedding?.countTokens?.bind(this.embedding);
  }
  private chunkingId(): string {
    return `${this.embedding?.space().tokenizer_id ?? "whitespace"}:${this.tokens}:${this.overlap}`;
  }
  private embeddingBatchSize(): number {
    const candidate =
      this.options.embedding_batch_size ??
      (this.embedding as (EmbeddingPort & { readonly batch_size?: unknown }) | undefined)?.batch_size;
    if (typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= 1) {
      return Math.min(candidate, MAX_EMBEDDING_BATCH_SIZE);
    }
    return DEFAULT_EMBEDDING_BATCH_SIZE;
  }

  private cachedQueryVector(spaceId: string, text: string): Float32Array | null {
    if (this.queryCacheSpaceId !== spaceId) {
      this.queryVectorCache.clear();
      this.queryCacheSpaceId = spaceId;
      return null;
    }
    const key = `${spaceId}\0${text}`;
    const cached = this.queryVectorCache.get(key);
    if (cached === undefined) return null;
    this.queryVectorCache.delete(key);
    this.queryVectorCache.set(key, cached);
    return cached;
  }
  private cacheQueryVector(spaceId: string, text: string, vector: Float32Array): void {
    if (this.queryCacheSpaceId !== spaceId) {
      this.queryVectorCache.clear();
      this.queryCacheSpaceId = spaceId;
    }
    const key = `${spaceId}\0${text}`;
    this.queryVectorCache.delete(key);
    if (this.queryVectorCache.size >= QUERY_VECTOR_CACHE_LIMIT) {
      const oldest = this.queryVectorCache.keys().next().value;
      if (oldest !== undefined) this.queryVectorCache.delete(oldest);
    }
    this.queryVectorCache.set(key, vector);
  }
  private clearQueryVectorCache(): void {
    this.queryVectorCache.clear();
    this.queryCacheSpaceId = null;
  }

  private exceedsCapacity(size: CorpusSize): boolean {
    for (const resource of Object.keys(CORPUS_LIMITS) as Array<keyof CorpusSize>) {
      if (size[resource] > this.corpusLimit(resource)) return true;
    }
    return false;
  }
  private assertOpen(): void {
    if (this.closed) {
      throw new PortError("unavailable", "retrieval port is closed", false);
    }
  }
  private assertReadable(): void {
    this.assertOpen();
    if (!this.initialized) throw new PortError("unavailable", "retrieval engine is starting", true);
  }
  private assertMutable(): void {
    this.assertOpen();
    if (this.rebuilding) {
      throw new PortError("unavailable", "retrieval rebuild is in progress; retry mutation", true);
    }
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

  private get textBudget(): number {
    return this.options.max_text_bytes ?? EMBEDDED_ENGINE_MAX_TEXT_BYTES;
  }
  private corpusLimit(resource: keyof CorpusSize): number {
    if (resource === "text_bytes") return this.textBudget;
    const scale = Math.max(1, Math.ceil(this.textBudget / EMBEDDED_ENGINE_MAX_TEXT_BYTES));
    return CORPUS_LIMITS[resource] * scale;
  }

  private async checkCapacity(size: CorpusSize): Promise<void> {
    for (const resource of Object.keys(CORPUS_LIMITS) as Array<keyof CorpusSize>) {
      const limit = this.corpusLimit(resource);
      if (size[resource] <= limit) continue;
      const refusal = {
        resource,
        requested: size[resource],
        limit,
        corpus_bytes: size.text_bytes,
        limit_bytes: this.textBudget,
        at: this.ctx.clock(),
      };
      await this.store.setMeta("refusal", refusal);
      await this.syncEngineMetadata();
      throw new PortError(
        "budget_exhausted",
        `embedded retrieval ${resource} exceeds the configured capacity (${size[resource]} > ${limit}); use the lexical floor`,
        false,
      );
    }
  }

  private documentSize(doc: RetrievalDoc, serializedBytes?: number): CorpusSize {
    let chunks: number;
    try {
      chunks = chunkDocument(doc, this.tokens, this.overlap, this.countTokens, this.corpusLimit("chunks")).length;
    } catch (error) {
      if (!(error instanceof ChunkLimitError)) throw error;
      chunks = error.limit + 1;
    }
    const payload = (serializedBytes ?? Buffer.byteLength(JSON.stringify(doc))) * 2;
    return {
      text_bytes: textBytes(doc),
      payload_bytes: payload,
      documents: 1,
      chunks,
      links: doc.subjects.length,
    };
  }

  async upsert(docs: readonly RetrievalDoc[]): Promise<RetrievalMutationReport> {
    this.assertMutable();
    const validated = [
      ...new Map(
        docs.map((raw) => {
          const doc = validateRetrievalDoc(raw);
          return [doc.doc_id, doc] as const;
        }),
      ).values(),
    ];
    await this.store.run(async () => {
      this.assertMutable();
      await this.assertAvailable();
      const ids = validated.map((doc) => doc.doc_id);
      const sizes = await this.store.retainedSize(ids);
      for (const doc of validated) {
        const bytes = textBytes(doc);
        await this.checkCapacity({ ...sizes, text_bytes: sizes.text_bytes + bytes });
        const payload = Buffer.byteLength(JSON.stringify(doc)) * 2;
        await this.checkCapacity({
          ...sizes,
          text_bytes: sizes.text_bytes + bytes,
          payload_bytes: sizes.payload_bytes + payload,
        });
        const added = this.documentSize(doc);
        for (const key of Object.keys(sizes) as Array<keyof CorpusSize>) sizes[key] += added[key];
        await this.checkCapacity(sizes);
      }
      const empty = !(await this.store.hasAnyDocs());
      await this.store.transaction(async (tx) => {
        if (validated.length > 0) await this.store.clearRebuildStaging();
        for (const doc of validated) {
          await this.store.writeDoc(tx, doc, this.tokens, this.overlap, this.countTokens);
        }
        if (this.embedding !== undefined && empty) {
          await this.store.setMeta("chunking", this.chunkingId(), tx);
        }
      });
    });
    if (this.embedding !== undefined) {
      await this.runEmbedding(undefined, validated.map((doc) => doc.doc_id));
    }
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
        if (q.mode === "vector") {
          throw new PortError("unavailable", "vector search requires an embedding port", false);
        }
        degraded.push("vector-skipped");
      } else {
        space = this.effectiveSpace();
        const mismatch = await this.store.run(() => this.store.spaceMismatch(space!, q));
        if (mismatch) {
          if (q.mode === "vector") {
            throw new PortError(
              "space_mismatch",
              "embedding-space-mismatch; lexical fallback is available",
              false,
            );
          }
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
      const candidateIds = [...new Set([...lexical, ...vectors].map((row) => row.doc.doc_id))];
      const edges = await this.store.edgesForVerifiedSources(candidateIds);
      if (edges.length > 10000) {
        degraded.push("graph-window");
      }
      const docs = new Map([...lexical, ...vectors].map((row) => [row.doc.doc_id, row.doc]));
      const visible = new Set(edges.flatMap((edge) => [edge.from, edge.to]));
      const laneScoresByDoc = new Map<string, Record<string, number>>();
      for (const row of lexical) {
        const entry = laneScoresByDoc.get(row.doc.doc_id) ?? {};
        entry["lexical"] = row.score;
        laneScoresByDoc.set(row.doc.doc_id, entry);
      }
      for (const row of vectors) {
        const entry = laneScoresByDoc.get(row.doc.doc_id) ?? {};
        const prior = entry["vector"];
        if (prior === undefined || row.score > prior) entry["vector"] = row.score;
        laneScoresByDoc.set(row.doc.doc_id, entry);
      }
      const asLexicalCandidate = (row: CandidateRow) =>
        candidateFromDoc(row.doc, row.score, {
          chunk_id: 0,
          keyword_hit: true,
          text: row.doc.text,
          vector: null,
        });
      const asVectorCandidate = (row: CandidateRow) =>
        candidateFromDoc(row.doc, row.score, {
          chunk_id: row.chunk_index ?? 0,
          keyword_hit: false,
          text: row.body ?? row.doc.text,
          vector: row.vector ?? null,
          cosine: Number.isFinite(row.score) ? row.score : 0,
        });
      const final = finalizeRecipe({
        lexical: lexical.map(asLexicalCandidate),
        vector: vector === null ? null : vectors.map(asVectorCandidate),
        queryVector: vector,
        edges,
        visible: (id) => visible.has(id),
      });
      if (vector !== null && (await this.store.hasPending(q))) {
        degraded.push("vector-backlog");
      }
      if (q.scope.kinds?.length === 0 || q.scope.subjects?.length === 0) {
        degraded.push("scope-empty");
      }
      if (lexical.length === 0 && vectors.length === 0 && q.text.trim() !== "" && q.mode !== "vector") {
        degraded.push("keyword-zero");
      }
      if (Date.now() - started > q.deadline_ms) {
        throw new PortError("timeout", "retrieval search exceeded deadline_ms", true);
      }
      const hits = hitsFromCandidates(final, docs, q.text, q.limit, laneScoresByDoc);
      const candidatesSeen = final.length;
      const dropped = Math.max(0, candidatesSeen - hits.length);
      let tokensUsed = 0;
      for (const hit of hits) tokensUsed += estimateTokens(hit.snippet);
      return {
        hits,
        degraded,
        timings_ms: { total: Date.now() - started },
        space: space?.id ?? null,
        candidates_seen: candidatesSeen,
        dropped,
        tokens_used: tokensUsed,
      };
    });
  }

  async remove(ids: readonly string[]): Promise<RetrievalMutationReport> {
    return this.removeMatching(ids, false);
  }
  async removeByProvenance(eventIds: readonly string[]): Promise<RetrievalMutationReport> {
    validateProvenanceEventIds(eventIds);
    return this.removeMatching(eventIds, true);
  }
  private async removeMatching(
    ids: readonly string[],
    byProvenance: boolean,
  ): Promise<RetrievalMutationReport> {
    this.assertMutable();
    await this.store.run(async () => {
      this.assertMutable();
      await this.assertAvailable();
      await this.store.transaction(async (tx) => {
        if (byProvenance) {
          await this.store.removeByProvenanceCore(ids);
        } else {
          await this.store.removeByIds(ids);
        }
        if (this.checkpoint !== null && !(await this.store.hasDoc(this.checkpoint.doc_id))) {
          this.checkpoint = null;
          await this.store.setMeta("checkpoint", null, tx);
        }
      });
      if (byProvenance) {
        await this.store.sealErasedEvidence();
      }
    });
    this.selfWrites.clear();
    return { processed: ids.length };
  }

  async verifyAbsent(ids: readonly string[]): Promise<AbsenceProof> {
    return this.verifyMatching(ids, false);
  }
  async verifyProvenanceAbsent(eventIds: readonly string[]): Promise<ProvenanceAbsenceProof> {
    validateProvenanceEventIds(eventIds);
    return { ...(await this.verifyMatching(eventIds, true)), scope: "event-provenance/v1" };
  }
  private async verifyMatching(ids: readonly string[], byProvenance: boolean): Promise<AbsenceProof> {
    this.assertOpen();
    const found = await this.store.run(async () => {
      await this.assertAvailable();
      return byProvenance
        ? this.store.verifyProvenancePresent(ids)
        : this.store.verifyIdsPresent(ids);
    });
    return {
      checked: ids.length,
      found,
      store: this.descriptor.id,
      method: byProvenance ? "sql-event-provenance" : "sql-exact-documents",
      at: this.ctx.clock(),
    };
  }

  async neighbors(entity: EntityRef, options: GraphQueryOptions): Promise<GraphResult> {
    this.assertReadable();
    if (
      !(options.ceiling in SENSITIVITY_ORDER) ||
      !Number.isInteger(options.hops) ||
      options.hops < 1 ||
      options.hops > MAX_WALK_DEPTH ||
      !Number.isInteger(options.limit) ||
      options.limit < 1 ||
      options.limit > 100
    ) {
      throw new PortError("config_invalid", "graph query is invalid", false);
    }
    return this.store.run(async () => {
      await this.assertAvailable();
      const edges = await this.store.edges(options.ceiling);
      const visible = new Set(edges.flatMap((edge) => [edge.from, edge.to]));
      const walked = walkNeighbors(entity.entity_id, edges, {
        hops: options.hops,
        limit: options.limit,
        visible: (id) => visible.has(id),
      });
      return {
        entity: entity.entity_id,
        edges: walked.edges,
        truncated: walked.truncated || edges.length > 10000,
      };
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
      if (counts.phantoms > 0) {
        return { status: "unavailable", reason: "phantom embeddings are present; rebuild --layer vector" };
      }
      const stored = await this.store.meta("space");
      const detail = {
        ...counts,
        max_text_bytes: this.textBudget,
        queue_depth: this.queueDepth(),
        checkpoint: this.checkpoint,
      };
      if (stored !== null && this.embedding !== undefined && (await this.store.spaceMismatch(this.effectiveSpace()))) {
        return { status: "degraded", degraded: ["embedding-space-mismatch"], detail };
      }
      return { status: "ready", detail };
    });
  }

  async close(): Promise<void> {
    if (this.closing !== undefined) return this.closing;
    this.closed = true;
    this.clearQueryVectorCache();
    this.watcher?.close();
    this.closing = this.store
      .close()
      .then(() => {
        this.lease.release();
      })
      .finally(() => {
        this.ownedRoot?.close();
      })
      .finally(() => (this.options.own_embedding === true ? this.embedding?.close() : undefined));
    return this.closing;
  }

  async eraseOwnedGeneration(): Promise<void> {
    if (this.closed) {
      return Promise.reject(new PortError("unavailable", "retrieval port is already closing or closed", false));
    }
    const root = this.ownedRoot;
    if (root === null) throw new Error("owned_directory_unsupported");
    try {
      root.assertCurrent();
    } catch {
      const active = this.store.abortForErasure();
      this.closed = true;
      this.clearQueryVectorCache();
      this.watcher?.close();
      this.lease.suspendForErasure();
      root.close();
      const error = new PortError(
        "unavailable",
        active
          ? "owned_generation_changed_restart_required: active_sql_uncontained"
          : "owned_generation_changed_restart_required",
        false,
      );
      this.closing = Promise.reject(error);
      void this.closing.catch(() => {});
      return this.closing;
    }
    this.assertReadable();
    validateOwnedGeneration(this.ownedVaultPath, this.ownedDataDir);
    const expectedStore = root.childIdentity("store");
    const releaseNative = this.lease.suspendForErasure();
    this.closed = true;
    this.clearQueryVectorCache();
    this.watcher?.close();
    this.selfWrites.clear();
    this.checkpoint = null;
    this.closing = (async () => {
      try {
        await this.store.close(false);
      } catch (error) {
        root.close();
        throw error;
      }
      try {
        try {
          root.assertCurrent();
        } catch {
          throw new Error("owned_generation_changed_restart_required: active_sql_uncontained");
        }
        removeOwnedGeneration(this.ownedVaultPath, this.ownedDataDir, root, expectedStore);
      } finally {
        root.close();
        releaseNative();
      }
    })();
    return this.closing;
  }

  embedCheckpoint(): EmbedCheckpoint | null {
    return this.checkpoint;
  }
  queueDepth(): number {
    return this.lease.inspect().queue_depth;
  }
  acquireWaiting(holderId: string, timeoutMs: number): Promise<LeaseReceipt> {
    return this.lease.acquire(holderId, timeoutMs);
  }

  embedPending(options: { limit?: number } = {}): Promise<EmbedProgress> {
    this.assertMutable();
    assertNoStoreTransaction("embedPending");
    if (
      options.limit !== undefined &&
      (!Number.isSafeInteger(options.limit) ||
        options.limit < 1 ||
        options.limit > this.corpusLimit("chunks"))
    ) {
      throw new PortError("config_invalid", "invalid embedding pass limit", false);
    }
    return this.runEmbedding(options.limit);
  }

  private runEmbedding(limit: number | undefined, documents?: readonly string[]): Promise<EmbedProgress> {
    this.assertMutable();
    const work: Promise<EmbedProgress> = (this.embeddingWork ?? Promise.resolve())
      .then(() => undefined, () => undefined)
      .then(() => this.drainEmbeddings(limit, documents))
      .finally(() => {
        if (this.embeddingWork === work) this.embeddingWork = undefined;
      });
    this.embeddingWork = work;
    return work;
  }

  private async drainEmbeddings(
    limit: number | undefined,
    only?: readonly string[],
  ): Promise<EmbedProgress> {
    const embedding = this.embedding;
    if (embedding === undefined) {
      throw new PortError("unavailable", "embedding port is not configured", false);
    }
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

      // Hydrate any chunk whose (space, content_hash) already lives in the cache.
      const cachedMap = await this.store.run(() =>
        this.store.lookupCachedVectorsBatch(
          space.id,
          space.dims,
          pending.map((item) => item.content_hash),
        ),
      );
      const cachedItems: PendingRow[] = [];
      const cachedVectors: Float32Array[] = [];
      const toEmbed: PendingRow[] = [];
      for (const item of pending) {
        const hit = cachedMap[item.content_hash];
        if (hit !== undefined) {
          cachedItems.push(item);
          cachedVectors.push(hit);
        } else {
          toEmbed.push(item);
        }
      }
      if (cachedItems.length > 0) {
        chunks += await this.persistEmbeddingBatch(cachedItems, cachedVectors, space, documents);
      }
      if (toEmbed.length === 0 || this.closed) continue;

      assertNoStoreTransaction("embedDocs");
      let vectors: Float32Array[];
      try {
        vectors = await embedding.embedDocs(
          toEmbed.map((chunk) => ({
            chunk_id: chunk.chunk_id,
            doc_id: chunk.doc_id,
            title: chunk.title,
            text: chunk.body,
            index: chunk.chunk_index,
          })),
        );
      } catch (error) {
        if (!(error instanceof PortError) || error.code !== "budget_exhausted") throw error;
        if (toEmbed.length > 1) {
          for (const item of toEmbed) {
            chunks += await this.drainEmbeddingBatch([item], space, embedding, recut, documents);
          }
          continue;
        }
        const item = toEmbed[0]!;
        if (recut.has(item.doc_id)) throw error;
        recut.add(item.doc_id);
        await this.store.run(async () => {
          const doc = await this.store.getDoc(item.doc_id);
          if (doc !== null) {
            const size = await this.store.retainedSize([doc.doc_id]);
            const added = this.documentSize(doc);
            for (const key of Object.keys(size) as Array<keyof CorpusSize>) size[key] += added[key];
            await this.checkCapacity(size);
            await this.store.transaction((tx) =>
              this.store.writeChunks(tx, doc, this.tokens, this.overlap, this.countTokens),
            );
          }
        });
        continue;
      }
      chunks += await this.persistEmbeddingBatch(toEmbed, vectors, space, documents);
    }
    return {
      chunks,
      documents: documents.size,
      remaining: this.closed ? 0 : await this.store.run(() => this.store.pendingCount()),
    };
  }

  private async drainEmbeddingBatch(
    pending: readonly PendingRow[],
    space: EmbeddingSpace,
    embedding: EmbeddingPort,
    recut: Set<string>,
    documents: Set<string>,
  ): Promise<number> {
    const item = pending[0]!;
    try {
      const vectors = await embedding.embedDocs([
        {
          chunk_id: item.chunk_id,
          doc_id: item.doc_id,
          title: item.title,
          text: item.body,
          index: item.chunk_index,
        },
      ]);
      return this.persistEmbeddingBatch(pending, vectors, space, documents);
    } catch (error) {
      if (!(error instanceof PortError) || error.code !== "budget_exhausted" || recut.has(item.doc_id)) {
        throw error;
      }
      recut.add(item.doc_id);
      await this.store.run(async () => {
        const doc = await this.store.getDoc(item.doc_id);
        if (doc !== null) {
          const size = await this.store.retainedSize([doc.doc_id]);
          const added = this.documentSize(doc);
          for (const key of Object.keys(size) as Array<keyof CorpusSize>) size[key] += added[key];
          await this.checkCapacity(size);
          await this.store.transaction((tx) =>
            this.store.writeChunks(tx, doc, this.tokens, this.overlap, this.countTokens),
          );
        }
      });
      return 0;
    }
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
      chunk_id: item.chunk_id,
      revision: item.revision,
      content_hash: item.content_hash,
      vector: vectors[idx]!,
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
    let last = "";
    for (;;) {
      const docs = await this.store.listDocsPage(last, 100);
      if (docs.length === 0) break;
      for (const doc of docs) {
        const added = this.documentSize(doc);
        for (const key of Object.keys(size) as Array<keyof CorpusSize>) size[key] += added[key];
        await this.checkCapacity(size);
      }
      last = docs[docs.length - 1]!.doc_id;
    }
    last = "";
    for (;;) {
      const docs = await this.store.listDocsPage(last, 100);
      if (docs.length === 0) break;
      await this.store.transaction(async (tx) => {
        for (const doc of docs) {
          await this.store.writeChunks(tx, doc, this.tokens, this.overlap, this.countTokens);
        }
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
    const guarded = () => {
      assertNoStoreTransaction("embedDocs");
      return Promise.resolve([] as Float32Array[]);
    };
    return runStoreTransaction(guarded);
  }

  async injectPhantom(docId: string): Promise<void> {
    this.assertOpen();
    await this.store.run(async () => {
      await this.store.injectPhantom(docId, this.ctx.clock());
    });
  }

  async rebuildLayer(layer: "search" | "vector" | "graph" | "entities" | "all"): Promise<void> {
    this.assertMutable();
    if (this.embeddingWork !== undefined) {
      throw new PortError("unavailable", "embedding work is active; retry rebuild", true);
    }
    if (layer === "all") {
      throw new PortError(
        "config_invalid",
        "all-layer rebuild requires authoritative documents via rebuildFromDocuments",
        false,
      );
    }
    if (layer === "vector") {
      if (this.embedding === undefined) {
        throw new PortError("unavailable", "vector rebuild requires an embedding port", false);
      }
      const store = this.store;
      await this.rebuildDocuments(
        (async function* () {
          let last = "";
          for (;;) {
            const docs = await store.run(() => store.listDocsPage(last, 100));
            if (docs.length === 0) break;
            for (const doc of docs) {
              last = doc.doc_id;
              yield doc;
            }
          }
        })(),
        false,
      );
    } else {
      await this.store.run(() =>
        this.store.transaction(async (tx) => {
          if (layer === "search") {
            await this.store.rebuildFtsIndex();
          } else {
            await this.store.rebuildEntityEdges();
          }
          await this.store.setMeta("rebuilt", this.ctx.clock(), tx);
        }),
      );
      await this.store.run(() => this.syncEngineMetadata());
    }
  }

  rebuildFromDocuments(
    docs: AsyncIterable<RetrievalDoc> | Iterable<RetrievalDoc>,
    options: { signal?: AbortSignal; snapshot_id?: string; assertCurrent?: () => void } = {},
  ): Promise<void> {
    return this.rebuildDocuments(docs, true, options);
  }

  private async rebuildDocuments(
    docs: AsyncIterable<RetrievalDoc> | Iterable<RetrievalDoc>,
    reuseVectors: boolean,
    options: { signal?: AbortSignal; snapshot_id?: string; assertCurrent?: () => void } = {},
  ): Promise<void> {
    const check = (): void => {
      options.signal?.throwIfAborted();
      this.assertOpen();
    };
    check();
    this.assertMutable();
    if (this.embeddingWork !== undefined) {
      throw new PortError("unavailable", "embedding work is active; retry rebuild", true);
    }
    const space = this.embedding === undefined ? null : this.effectiveSpace();
    this.rebuilding = true;
    try {
      const requiresEmbedding =
        space === null && (await this.store.run(() => this.store.meta("space"))) !== null;
      if (space !== null && (!Number.isInteger(space.dims) || space.dims < 1 || space.dims > 2000)) {
        throw new PortError("config_invalid", "embedding dimensions must be 1..2000", false);
      }
      await this.store.run(() => this.store.prepareIncomingRebuildTable());
      const size: CorpusSize = { text_bytes: 0, payload_bytes: 0, documents: 0, chunks: 0, links: 0 };
      const stagedBatch: Array<{ doc_id: string; doc: string }> = [];
      const flushStagedDocs = async (): Promise<void> => {
        if (stagedBatch.length === 0) return;
        const batch = stagedBatch.splice(0);
        await this.store.run(() => this.store.stageIncomingRebuildBatch(batch));
      };
      for await (const raw of docs) {
        check();
        if (requiresEmbedding) {
          throw new PortError("unavailable", "rebuilding an embedded index requires its embedding port", false);
        }
        const doc = validateRetrievalDoc(raw);
        const bytes = textBytes(doc);
        const textCheck = { ...size, text_bytes: size.text_bytes + bytes };
        if (this.exceedsCapacity(textCheck)) await this.store.run(() => this.checkCapacity(textCheck));
        const serialized = JSON.stringify(doc);
        const serializedBytes = Buffer.byteLength(serialized);
        const payload = serializedBytes * 2;
        const payloadCheck = {
          ...size,
          text_bytes: size.text_bytes + bytes,
          payload_bytes: size.payload_bytes + payload,
        };
        if (this.exceedsCapacity(payloadCheck)) {
          await this.store.run(() => this.checkCapacity(payloadCheck));
        }
        const added = this.documentSize(doc, serializedBytes);
        for (const key of Object.keys(size) as Array<keyof CorpusSize>) size[key] += added[key];
        if (this.exceedsCapacity(size)) await this.store.run(() => this.checkCapacity(size));
        stagedBatch.push({ doc_id: doc.doc_id, doc: serialized });
        if (stagedBatch.length >= REBUILD_STAGE_BATCH_SIZE) await flushStagedDocs();
      }
      await flushStagedDocs();

      const identity = await this.store.run(() =>
        this.store.computeIncomingRebuildIdentity(this.chunkingId(), options.snapshot_id ?? null, space),
      );
      await this.store.run(() =>
        this.store.transaction(async () => {
          await this.store.commitIncomingRebuildStagingIfChanged(identity);
        }),
      );

      if (space !== null) {
        const stored = await this.store.run(() => this.store.meta("space"));
        const sameSpace = reuseVectors && stored !== null && canonical(stored) === canonical(space);
        const batchSize = this.embeddingBatchSize();
        let last = "";
        const embedded = new Map<string, Float32Array>();
        let batch: PendingEmbedding[] = [];
        const dupEntries: Array<{ chunk_id: string; doc_id: string; vector: Float32Array }> = [];

        const flushDupVectors = async (): Promise<void> => {
          if (dupEntries.length === 0) return;
          const slice = dupEntries.splice(0);
          await this.store.run(() => this.store.insertRebuildVectors(slice));
        };

        const flush = async (): Promise<void> => {
          await flushDupVectors();
          if (batch.length === 0) return;
          check();
          assertNoStoreTransaction("embedDocs");
          const current = batch;
          batch = [];
          const vectors = await withAbortSignal(
            this.embedding!.embedDocs(current.map((entry) => entry.chunks[0]!)),
            options.signal,
          );
          if (vectors.length !== current.length) {
            throw new PortError("space_mismatch", "embedding server returned an unexpected vector count", false);
          }
          for (const vector of vectors) this.validateVector(vector, space);
          check();
          const toStage: Array<{ chunk_id: string; doc_id: string; vector: Float32Array }> = [];
          for (const [at, entry] of current.entries()) {
            const vec = vectors[at]!;
            for (const chunk of entry.chunks) {
              toStage.push({ chunk_id: chunk.chunk_id, doc_id: chunk.doc_id, vector: vec });
            }
          }
          await this.store.run(() =>
            this.store.transaction(async () => {
              await this.store.insertRebuildVectors(toStage);
            }),
          );
          for (const [at, entry] of current.entries()) embedded.set(entry.key, vectors[at]!);
        };

        for (;;) {
          check();
          const pageDocs = await this.store.run(() => this.store.listRebuildDocsPage(last, 100));
          if (pageDocs.length === 0) break;
          const pageIds = pageDocs.map((doc) => doc.doc_id);
          const completed = await this.store.run(() => this.store.getRebuildVectorsForDocs(pageIds));
          for (const doc of pageDocs) {
            check();
            const chunks = chunkDocument(doc, this.tokens, this.overlap, this.countTokens);
            if (!(sameSpace && (await this.store.run(() => this.store.reuseVectors(doc.doc_id, doc.title, chunks))))) {
              for (const chunk of chunks) {
                check();
                const staged: Chunk = {
                  chunk_id: chunk.chunk_id,
                  doc_id: doc.doc_id,
                  title: doc.title,
                  text: chunk.text,
                  index: chunk.index,
                };
                const key = JSON.stringify([staged.title, staged.text]);
                const saved = completed.get(staged.chunk_id);
                if (saved !== undefined) {
                  this.validateVector(saved, space);
                  embedded.set(key, saved);
                  continue;
                }
                const vector = embedded.get(key);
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

      await this.store.run(async () => {
        check();
        options.assertCurrent?.();
        await this.store.transaction(async (tx) => {
          await this.store.clearActiveDocs();
          let last = "";
          for (;;) {
            const pageDocs = await this.store.listRebuildDocsPage(last, 100);
            if (pageDocs.length === 0) break;
            for (const doc of pageDocs) {
              check();
              await this.store.writeDoc(tx, doc, this.tokens, this.overlap, this.countTokens, true);
              last = doc.doc_id;
            }
          }
          if (space !== null) {
            await this.store.applyRebuildVectorsToChunks(space, this.ctx.clock());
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
    const content =
      JSON.stringify({
        ...metadata,
        ...(refusal === null ? {} : { refusal }),
        engine: "sqlite-hybrid",
        schema: 3,
      }) + "\n";
    if (!existsSync(path) || readFileSync(path, "utf8") !== content) writeAtomic(path, content);
  }

  watch(
    options: Omit<RefreshWatcherOptions, "isSelfWrite" | "refresh"> & {
      refresh?: () => Promise<void>;
    },
  ): RefreshWatcher {
    this.assertOpen();
    this.watcher?.close();
    this.watcher = new RefreshWatcher({
      root: options.root,
      refresh:
        options.refresh ??
        (async () => {
          this.lastRefreshPass += 1;
        }),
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
  isSelfWrite(path: string, digest: string): boolean {
    return this.selfWrites.get(path) === digest;
  }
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
  if (
    !Number.isInteger(tokens) ||
    tokens < 1 ||
    tokens > 100000 ||
    !Number.isInteger(overlap) ||
    overlap < 0 ||
    overlap >= tokens
  ) {
    throw new PortError("config_invalid", "invalid retrieval chunk configuration", false);
  }
  const limit = options.max_text_bytes ?? ctx.config["max_text_bytes"];
  if (
    limit !== undefined &&
    (!Number.isSafeInteger(limit) || (limit as number) < MIN_TEXT_BYTES || (limit as number) > MAX_TEXT_BYTES)
  ) {
    throw new PortError(
      "config_invalid",
      `max_text_bytes must be an integer between ${MIN_TEXT_BYTES} and ${MAX_TEXT_BYTES}`,
      false,
    );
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
    try {
      ownedRoot = openOwnedDirectory(ctx.data_dir);
    } catch (error) {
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
    const existing = existsSync(enginePath)
      ? (JSON.parse(readFileSync(enginePath, "utf8")) as EngineJson)
      : null;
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
    try {
      await store?.close();
    } finally {
      ownedRoot?.close();
    }
    lease.release();
    throw error;
  }
}

/** @deprecated Await openEmbeddedRetrievalPort instead. */
export const createEmbeddedRetrievalPort = openEmbeddedRetrievalPort;

function textBytes(doc: RetrievalDoc): number {
  return Buffer.byteLength(doc.title) + Buffer.byteLength(doc.text);
}

async function withDeadline<T>(work: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new PortError("timeout", "retrieval embedding exceeded deadline_ms", true)),
          milliseconds,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** Retry physical erasure of a partial/broken owned generation without opening SQL. */
export async function eraseOwnedEmbeddedGeneration(ctx: PortContext): Promise<void> {
  const vaultPath = ctx.vault_path;
  const dataDir = ctx.data_dir;
  validateOwnedGeneration(vaultPath, dataDir);
  const root = openOwnedDirectory(dataDir);
  let releaseNative: (() => void) | undefined;
  try {
    const expectedStore = root.childIdentity("store");
    const lease = new WriterLease(dataDir, { clock: ctx.clock });
    releaseNative = lease.acquireMaintenance(root);
    removeOwnedGeneration(vaultPath, dataDir, root, expectedStore);
  } finally {
    root.close();
    releaseNative?.();
  }
}
