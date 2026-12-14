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
import { SqlStore, canonical, checkChunkLayout, chunkContentHash, chunkLayoutDigest, type IncomingDocument } from "./sql-store";
import type { CandidateRow, PendingRow } from "./sql-store";
import type { SqlExecutor } from "./worker-database";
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
class CapacityExceeded extends Error {
  constructor(readonly actual: CorpusSize) { super("retrieval capacity exceeded"); }
}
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

type StagedVector = { chunk_id: string; doc_id: string; vector: Float32Array };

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

// Proofs live for one successful generation on one FIFO/SQLite connection.
// Digest order includes every authoritative byte plus the measured layout.
// This never carries caller permissions, model output or document bodies.
type ReplayStamp = {
  generation: number;
  schema_version: number;
  changes: number;
  staging: string | null;
  unsafe: number;
  documents: number;
};

type BatchProof = { digest: string; chunks: number };

type PublishedReplay = {
  stamp: ReplayStamp;
  recipe: string;
  digests: readonly BatchProof[];
};

async function replayStamp(tx: SqlExecutor, final = false): Promise<ReplayStamp> {
  const { rows } = await tx.query<ReplayStamp>(`SELECT
    (SELECT data_version FROM pragma_data_version) AS generation,
    (SELECT schema_version FROM pragma_schema_version) AS schema_version,
    (SELECT value FROM retrieval_meta WHERE key = 'rebuild_identity') AS staging,
    -- First-time reads can populate these two connection-local singletons.
    -- Each new row consumes a real change. Replacements still invalidate.
    total_changes() - (SELECT count(*) FROM temp.capacity_space)
                    - (SELECT count(*) FROM temp.capacity_totals) AS changes,
    EXISTS(SELECT 1 FROM main.sqlite_schema WHERE type='trigger') AS unsafe,
    ${final ? "(SELECT count(*) FROM temp.incoming_rebuild_docs)" : "0"} AS documents`);
  return rows[0]!;
}

function sameGeneration(a: ReplayStamp, b: ReplayStamp): boolean {
  return a.unsafe === 0 && b.unsafe === 0 && Number.isSafeInteger(a.generation) &&
    Number.isSafeInteger(a.schema_version) && Number.isSafeInteger(a.changes) && Number.isSafeInteger(b.changes) &&
    a.generation === b.generation && a.schema_version === b.schema_version;
}

class ReplayAttempt {
  private digests: BatchProof[] | null = [];
  private prior?: readonly BatchProof[];
  private omitted = 0;
  private hits = 0;
  private expectedChanges: number | undefined;
  private staging: string | undefined;

  constructor(
    private readonly opening: ReplayStamp, private readonly recipe: string,
    readonly deterministic: boolean, previous: PublishedReplay | undefined,
  ) {
    if (previous?.recipe === recipe && sameGeneration(previous.stamp, opening) &&
        previous.stamp.changes === opening.changes) this.prior = previous.digests;
  }

  // A prior publication proved all active postings. The generation and
  // same-handle write count are rechecked under the writer lock.
  hasProvenIndex(): boolean {
    return this.prior !== undefined;
  }

  canDefer(): boolean {
    return this.deterministic && this.digests !== null && this.digests.length < Math.min(4096, this.prior?.length ?? 0);
  }

  inspect(entries: readonly IncomingDocument[]): { digest: string; prior?: BatchProof } {
    if (this.digests === null || this.digests.length >= 4096) {
      this.digests = null;
      return { digest: "" };
    }
    const hash = new Bun.CryptoHasher("sha256");
    for (const entry of entries) {
      // The serialized document includes its id. Raw newlines are not
      // legal in JSON strings. A custom counter must also re-prove layout.
      hash.update(entry.doc).update("\n");
      if (!this.deterministic) hash.update(JSON.stringify([entry.chunkCount,entry.layout])).update("\n");
    }
    const digest = hash.digest("hex");
    const prior = this.prior?.[this.digests.length];
    if (prior?.digest !== digest) return {digest};
    this.hits++;
    return {digest,prior};
  }

  remember(digest: string, chunks: number): void {
    this.digests?.push({digest,chunks});
  }

  omitMatchingRows(count: number): void {
    if (!this.deterministic || !this.complete()) throw new Error("incomplete replay");
    this.omitted = count;
  }

  complete(): boolean {
    return this.hits > 0 && this.digests?.length === this.hits && this.prior?.length === this.hits;
  }

  private async verifiedChanges(tx: SqlExecutor, expected?: number): Promise<number> {
    const now = await replayStamp(tx);
    if (now.generation !== this.opening.generation || now.schema_version !== this.opening.schema_version ||
        (this.staging !== undefined && now.staging !== this.staging) ||
        (expected !== undefined && now.changes !== expected)) {
      throw new PortError("unavailable", "retrieval generation changed during rebuild", true);
    }
    return now.changes;
  }

  async verifyBeforeWrite(tx: SqlExecutor, count: number): Promise<void> {
    // Staging emits one TEMP upsert per input row. Once durable staging
    // begins, only a known number of vector inserts/updates may intervene.
    await this.verifiedChanges(tx, this.expectedChanges ?? this.opening.changes + count - this.omitted);
  }

  async staged(tx: SqlExecutor, identity: string): Promise<void> {
    this.staging = JSON.stringify(identity);
    this.expectedChanges = await this.verifiedChanges(tx);
  }

  vectors(count: number): void {
    this.expectedChanges! += count;
  }

  async publish(tx: SqlExecutor, count: number): Promise<PublishedReplay | undefined> {
    if (!this.digests || count === 0) return;
    // FTS can update shadow rows at COMMIT. Sample afterwards, inside the
    // same FIFO turn. A duplicate means an earlier batch was overwritten.
    const stamp = await replayStamp(tx, true);
    return stamp.documents + this.omitted === count && sameGeneration(this.opening, stamp)
      ? { stamp, recipe: this.recipe, digests: this.digests } : undefined;
  }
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
  private publishedReplay: PublishedReplay | undefined;
  private embeddingWork: Promise<EmbedProgress> | undefined;
  private watcher: RefreshWatcher | undefined;
  private selfWrites = new Map<string, string>();
  private checkpoint: EmbedCheckpoint | null = null;
  private readonly queryVectorCache = new Map<string, Float32Array>();
  private queryCacheRecipe: string | null = null;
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
  private get countTokens(): ((text: string) => number) | undefined {
    const embedding = this.embedding;
    const count = embedding?.countTokens;
    return count === Buffer.byteLength ? count : count?.bind(embedding);
  }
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

  private queryCache(space: EmbeddingSpace): Map<string, Float32Array> {
    const recipe = canonical(space);
    if (this.queryCacheRecipe !== recipe) {
      this.queryVectorCache.clear();
      this.queryCacheRecipe = recipe;
    }
    return this.queryVectorCache;
  }
  private checkQueryRecipe(space: EmbeddingSpace): void {
    if (canonical(space) !== canonical(this.effectiveSpace())) {
      throw new PortError("space_mismatch", "embedding-space-mismatch; lexical fallback is available", false);
    }
  }
  private clearQueryVectorCache(): void { this.queryVectorCache.clear(); this.queryCacheRecipe = null; }
  private sealLocalState(): void { this.closed = true; this.publishedReplay = undefined; this.clearQueryVectorCache(); this.watcher?.close(); }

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

  /** The preflight bounds allocations. A preserved row can have more chunks
   * than a fresh cut under this opener's settings. Check the actual committed
   * shape too, and record a refusal only after rolling all writes back. */
  private async writeWithinCapacity(work: (tx: SqlExecutor) => Promise<void>, beforeCommit?: () => void): Promise<void> {
    try {
      await this.store.transaction(async tx => {
        await work(tx);
        const actual = await this.store.retainedSize();
        if (CORPUS_RESOURCES.some(key => actual[key] > this.corpusLimit(key))) throw new CapacityExceeded(actual);
      }, beforeCommit);
    } catch (error) {
      if (error instanceof CapacityExceeded) await this.checkCapacity(error.actual);
      throw error;
    }
  }

  private countDocChunks(doc: RetrievalDoc, maxChunks: number, layout?: (digest: string) => void): number {
    try {
      const counter = this.countTokens;
      if (counter === undefined && layout === undefined) return countWhitespaceChunks(doc.text, this.tokens, this.overlap, maxChunks);
      const chunks = chunkDocument(doc, this.tokens, this.overlap, counter, maxChunks);
      layout?.(chunkLayoutDigest(chunks.map(chunk => chunk.text)));
      return chunks.length;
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

  private async recordProgress(tx: SqlExecutor, docId: string, space: string): Promise<EmbedCheckpoint | null> {
    const prefix = await this.store.completedPrefix(tx, docId);
    if (this.checkpoint?.doc_id === docId && this.checkpoint.space === space && this.checkpoint.chunk_index === prefix) {
      return this.checkpoint;
    }
    const next = prefix > 0 ? {doc_id: docId, space, chunk_index: prefix} : null;
    if (next !== this.checkpoint) await this.store.setMeta("checkpoint", next, tx);
    return next;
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
      let progress = this.checkpoint;
      await this.writeWithinCapacity(async (tx) => {
        if (validated.length > 0) await this.store.clearRebuildStaging();
        const requested = this.embedding === undefined || empty ? null : this.effectiveSpace();
        const reuse = requested !== null && (await this.store.meta("chunking")) === this.chunkingId() &&
          canonical(await this.store.meta("space")) === canonical(requested) ? { preserveSpace: requested } : {};
        for (const doc of validated) await this.store.writeDoc(tx, doc, this.tokens, this.overlap, this.countTokens, reuse);
        if (progress && validated.some(doc => doc.doc_id === progress?.doc_id)) {
          progress = await this.recordProgress(tx, progress.doc_id, progress.space);
        }
        if (this.embedding !== undefined && empty) await this.store.setMeta("chunking", this.chunkingId(), tx);
      });
      this.checkpoint = progress;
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
          const cached = lruGet(this.queryCache(space), q.text);
          if (cached !== undefined) {
            vector = cached;
          } else {
            assertNoStoreTransaction("embedQuery");
            try {
              const vectors = await withDeadline(
                this.embedding.embedQuery([q.text]),
                Math.max(1, Math.floor((q.deadline_ms * 2) / 3) - (Date.now() - started)),
              );
              this.assertOpen();
              vector = this.ownVector(vectors[0], space);
              this.validateVector(vector, space);
              this.checkQueryRecipe(space);
              if (vector !== null) lruSet(this.queryCache(space), q.text, vector, QUERY_VECTOR_CACHE_LIMIT);
            } catch (error) {
              if (q.mode === "vector" || !(error instanceof PortError)) throw error;
              degraded.push(error.code === "space_mismatch" ? "embedding-space-mismatch" : "vector-unavailable");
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
      let vectors: CandidateRow[] = [];
      if (vector !== null && space !== null) {
        try {
          this.checkQueryRecipe(space);
          vectors = await this.store.vector(q, vector, space);
        } catch (error) {
          if (q.mode === "vector" || !(error instanceof PortError) || error.code !== "space_mismatch") throw error;
          vector = null;
          space = null;
          degraded.push("embedding-space-mismatch");
        }
      }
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
      this.checkpoint = await this.store.transaction(async (tx) => {
        if (byProvenance) await this.store.removeByProvenanceCore(ids);
        else await this.store.removeByIds(ids);
        if (this.checkpoint !== null && !(await this.store.hasDoc(this.checkpoint.doc_id))) {
          await this.store.setMeta("checkpoint", null, tx);
          return null;
        }
        return this.checkpoint;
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
      const detail = { ...counts, max_text_bytes: this.textBudget, queue_depth: this.queueDepth(), checkpoint: this.checkpoint };
      if (this.embedding !== undefined && (await this.store.spaceMismatch(this.effectiveSpace()))) {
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

  private async recutChunkDoc(docId: string, space: EmbeddingSpace): Promise<void> {
    await this.store.run(async () => {
      const doc = await this.store.getDoc(docId);
      if (doc === null) return;
      const size = await this.store.retainedSize([doc.doc_id]);
      addCorpusSize(size, this.documentSize(doc));
      await this.checkCapacity(size);
      let progress = this.checkpoint;
      await this.writeWithinCapacity(async tx => {
        if (canonical(space) !== canonical(this.effectiveSpace()) ||
            (await this.store.meta("chunking")) !== this.chunkingId()) {
          throw new PortError("space_mismatch", "embedding recipe changed before retry", false);
        }
        await this.store.writeChunks(tx, doc, this.tokens, this.overlap, this.countTokens, space);
        if (progress?.doc_id === docId) progress = await this.recordProgress(tx, docId, space.id);
      });
      this.checkpoint = progress;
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

      if (pending.some(item => item.content_hash !== chunkContentHash(item.body, item.title))) {
        throw new PortError("unavailable", "pending chunk digest changed; rebuild from authoritative documents", false);
      }
      const cachedMap = await this.store.run(() =>
        this.store.lookupCachedVectorsBatch(space.id, space.dims, pending.map((i) => i.content_hash), space),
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

      // Only a tagged title and body determine a document embedding. Preserve
      // the original per-chunk revisions when fanning verified results back out.
      const groups = new Map<string, PendingRow[]>();
      for (const row of toEmbed) {
        const entries = groups.get(row.content_hash);
        if (entries) entries.push(row);
        else groups.set(row.content_hash, [row]);
      }
      const unique = [...groups.values()];
      const processBatch = async (batch: PendingRow[][]): Promise<number> => {
        assertNoStoreTransaction("embedDocs");
        const vectors = await embedding.embedDocs(batch.map(rows => this.toEmbedChunk(rows[0]!)));
        if (vectors.length !== batch.length) {
          throw new PortError("space_mismatch", "embedding server returned an unexpected vector count", false);
        }
        // Persist in cursor order, even for interleaved duplicate inputs.
        const byHash = new Map(batch.map((rows,i) => [rows[0]!.content_hash, this.ownVector(vectors[i], space)]));
        const items = batch === unique ? toEmbed : toEmbed.filter(row => byHash.has(row.content_hash));
        return this.persistEmbeddingBatch(items, items.map(item => byHash.get(item.content_hash)!), space, documents);
      };
      try {
        chunks += await processBatch(unique);
      } catch (error) {
        if (!(error instanceof PortError) || error.code !== "budget_exhausted") throw error;
        for (const rows of unique) {
          if (unique.length !== 1) {
            try { chunks += await processBatch([rows]); continue; }
            catch (itemError) {
              if (!(itemError instanceof PortError) || itemError.code !== "budget_exhausted") throw itemError;
            }
          }
          for (const id of new Set(rows.map(item => item.doc_id))) {
            if (recut.has(id)) throw error;
            recut.add(id);
            await this.recutChunkDoc(id, space);
          }
          // Recutting replaces pending revisions. Load a fresh batch.
          break;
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
    return this.store.run(async () => {
      const result = await this.store.transaction(async (tx) => {
        if (canonical(space) !== canonical(this.effectiveSpace())) {
          throw new PortError("space_mismatch", "embedding configuration changed during indexing", false);
        }
        const updated = await this.store.persistEmbeddings(items, space, now);
        if (!updated.length) return null;
        const updatedIds = new Set(updated);
        const written = pending.filter(item => updatedIds.has(item.chunk_id));
        const last = written.at(-1);
        if (!last) return null;
        const progress = await this.recordProgress(tx, last.doc_id, space.id);
        return { written, progress };
      });
      if (!result) return 0;
      this.checkpoint = result.progress;
      for (const item of result.written) documents.add(item.doc_id);
      return result.written.length;
    });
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

  // A provider can recycle its buffers as soon as the caller yields.
  // Validate and queue only the same owned bytes, also on the query path.
  private ownVector(vector: Float32Array | undefined, space: EmbeddingSpace): Float32Array {
    if (!(vector instanceof Float32Array) || vector.length !== space.dims) {
      throw new PortError("space_mismatch", "embedding-space-mismatch; lexical fallback is available", false);
    }
    return new Float32Array(vector);
  }

  private validateVector(vector: Float32Array | null, space: EmbeddingSpace): void {
    if (!(vector instanceof Float32Array) || vector.length !== space.dims) {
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
    this.assertMutable();
    await this.store.run(() => {
      this.assertMutable();
      return this.store.injectPhantom(docId, this.ctx.clock());
    });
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

  private async deleteRemovedDocs(): Promise<void> {
    for (let last = ""; ; ) {
      const { rows } = await this.store.db.query<{ doc_id: string }>(
        `SELECT d.doc_id FROM retrieval_docs d
         WHERE d.doc_id > ? AND NOT EXISTS (SELECT 1 FROM incoming_rebuild_docs s WHERE s.doc_id = d.doc_id)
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
    replay: ReplayAttempt,
    reuseSpace?: Pick<EmbeddingSpace, "id" | "dims"> | null,
  ): Promise<number> {
    const limits = this.corpusLimits();
    const size: CorpusSize = { text_bytes: 0, payload_bytes: 0, documents: 0, chunks: 0, links: 0 };
    const stagedBatch: IncomingDocument[] = [];
    let batchBytes = 0;
    let deferred = replay.canDefer();
    // A replay of already-published, distinct ids needs no TEMP rows.
    // Buffer a bounded prefix of just ids until we see a mismatch or EOF.
    const pending: {doc_id:string}[] = [];
    let pendingBytes = 0;
    const flushPending = async (): Promise<void> => {
      if (!pending.length) return;
      await this.store.run(() => this.store.stageRetainedRebuildBatch(pending));
      pending.length = 0;
      pendingBytes = 0;
    };
    const counted = (doc: RetrievalDoc, serialized: string): IncomingDocument => {
      let layout: string | undefined;
      const chunkCount = this.countDocChunks(doc,limits.chunks,digest => { layout = digest; });
      size.chunks += chunkCount;
      return {doc_id:doc.doc_id,doc:serialized,chunkCount,...(layout === undefined ? {} : {layout})};
    };
    const flushStaged = async (): Promise<void> => {
      if (stagedBatch.length === 0) return;
      const batch = stagedBatch.splice(0);
      batchBytes = 0;
      const { digest, prior } = replay.inspect(batch);
      if (deferred && prior) {
        size.chunks += prior.chunks;
        if (size.chunks > limits.chunks) await this.store.run(() => this.checkCapacity(size));
        for (const {doc_id} of batch) {
          pending.push({doc_id});
          pendingBytes += 48 + 2 * doc_id.length;
        }
        if (pendingBytes >= 2 * 1024 * 1024) await flushPending();
        replay.remember(digest,prior.chunks);
      } else {
        // Materialize a previously matched prefix before the first change.
        // On a miss use owned bytes, never references retained across yield.
        await flushPending();
        if (deferred) {
          for (let i=0; i<batch.length; i++) {
            const bytes=batch[i]!.doc;
            batch[i]=counted(JSON.parse(bytes) as RetrievalDoc,bytes);
            if (size.chunks > limits.chunks) await this.store.run(() => this.checkCapacity(size));
          }
        }
        replay.remember(digest,batch.reduce((n,row) => n+(row.chunkCount ?? 0),0));
        await this.store.run(() => prior ? this.store.stageRetainedRebuildBatch(batch) :
          this.store.stageIncomingRebuildBatch(batch, reuseSpace));
      }
      deferred = replay.canDefer();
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
      const entry = deferred ? {doc_id:doc.doc_id,doc:serialized} : counted(doc,serialized);
      size.links += doc.subjects.length;
      if (
        size.text_bytes > limits.text_bytes || size.payload_bytes > limits.payload_bytes ||
        size.documents > limits.documents || size.chunks > limits.chunks || size.links > limits.links
      ) {
        await this.store.run(() => this.checkCapacity(size));
      }
      stagedBatch.push(entry);
      batchBytes += payload;
      if (stagedBatch.length >= REBUILD_STAGE_BATCH_SIZE || batchBytes >= 4 * 1024 * 1024) await flushStaged();
    }
    await flushStaged();
    if (pending.length && replay.complete()) replay.omitMatchingRows(pending.length);
    else await flushPending();
    return size.documents;
  }

  private async embedRebuildStaging(
    space: EmbeddingSpace,
    differential: boolean,
    check: () => void,
    stage: (entries: StagedVector[]) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    const batchSize = this.embeddingBatchSize();
    const embedded = new Map<string, Float32Array>();
    let batch: PendingEmbedding[] = [];
    let pendingDestinations = 0;
    const dupEntries: StagedVector[] = [];

    const flushDupVectors = async (): Promise<void> => {
      if (dupEntries.length === 0) return;
      await stage(dupEntries.splice(0));
    };

    const flush = async (): Promise<void> => {
      await flushDupVectors();
      if (batch.length === 0) return;
      check();
      assertNoStoreTransaction("embedDocs");
      const current = batch;
      batch = [];
      pendingDestinations = 0;
      // A prefix insertion shifts positions while preserving exact model
      // inputs. Resolve at most one batch against the still-active recipe.
      const reusable = differential ? await this.store.run(() =>
        this.store.lookupCachedVectorsBatch(space.id, space.dims, current.map(e => e.key), space),
      ) : null;
      const missing = reusable ? current.filter(e => reusable[e.key] === undefined) : current;
      check();
      const generated = missing.length ? await withAbortSignal(
        this.embedding!.embedDocs(missing.map(e => e.chunks[0]!)), signal,
      ) : [];
      if (generated.length !== missing.length) {
        throw new PortError("space_mismatch", "embedding server returned an unexpected vector count", false);
      }
      let next = 0;
      const vectors = current.map(e => reusable?.[e.key] ?? this.ownVector(generated[next++], space));
      for (const v of vectors) this.validateVector(v, space);
      check();
      const toStage: StagedVector[] = [];
      for (const [at, entry] of current.entries()) {
        for (const chunk of entry.chunks) toStage.push({ chunk_id: chunk.chunk_id, doc_id: chunk.doc_id, vector: vectors[at]! });
      }
      await stage(toStage);
      for (const [at, entry] of current.entries()) lruSet(embedded, entry.key, vectors[at]!, REBUILD_EMBEDDED_CACHE_LIMIT);
    };

    for (let last = ""; ; ) {
      check();
      const page = await this.store.run(() =>
        this.store.incomingRebuildPage(last, REBUILD_STAGE_BATCH_SIZE, space.dims));
      if (page.length === 0) break;
      const pageChunks = page.map(({ doc: bytes, layout }) => {
        const doc = JSON.parse(bytes) as RetrievalDoc;
        const chunks = chunkDocument(doc, this.tokens, this.overlap, this.countTokens);
        checkChunkLayout(chunks, layout);
        return { doc, chunks };
      });
      const completed = await this.store.run(() => this.store.getRebuildVectorsForDocs(pageChunks.map(({ doc }) => doc.doc_id), space.dims));

      const retained = differential ? await this.store.run(() =>
        this.store.retainedRebuildChunks(pageChunks.map(({ doc, chunks }) => ({
          doc_id: doc.doc_id, title: doc.title, chunks,
        })), space),
      ) : null;
      for (const { doc, chunks } of pageChunks) {
        check();
        for (const chunk of chunks) {
          if (retained?.has(chunk.chunk_id)) continue;
          check();
          const staged: Chunk = { chunk_id: chunk.chunk_id, doc_id: doc.doc_id, title: doc.title, text: chunk.text, index: chunk.index };
          const key = chunkContentHash(staged.text, doc.title);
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
          // A corpus of identical chunks never fills a distinct-input batch.
          pendingDestinations++;
          if (batch.length === batchSize || pendingDestinations >= REBUILD_STAGE_BATCH_SIZE) await flush();
        }
        last = doc.doc_id;
      }
    }
    await flush();
  }

  /** A provider may mutate its counting rules when it embeds another
   * document. Check every retained and newly written layout against the
   * last counter, without loading the complete store into the host. */
  private async checkPublishedLayouts(check: () => void): Promise<void> {
    for (let last = ""; ; ) {
      const rows = await this.store.incomingRebuildPage(last, REBUILD_STAGE_BATCH_SIZE, "check");
      if (rows.length === 0) break;
      for (const row of rows) {
        check();
        const doc = JSON.parse(row.doc) as RetrievalDoc;
        const chunks = chunkDocument(doc, this.tokens, this.overlap, this.countTokens, this.corpusLimit("chunks"));
        checkChunkLayout(chunks, row.layout);
        last = row.doc_id;
      }
    }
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
    const recipe = canonical(space);
    const chunking = this.chunkingId();
    const counter = this.embedding?.countTokens;
    // effectiveSpace owns a fresh, two-number chunk object. For the other
    // scalar fields, exact own-key equality proves the same recipe without
    // sorting and serializing it for every chunk. Extensions with nested
    // values still need to match the original immutable bytes.
    const fields = space === null ? [] : Object.keys(space) as (keyof EmbeddingSpace)[];
    const scalar = space !== null && Number.isSafeInteger(space.chunk.tokens) && Number.isSafeInteger(space.chunk.overlap) &&
      fields.every(key => key === "chunk" || typeof space[key] === "string" || typeof space[key] === "number");
    const recipeMatches = (): boolean => {
      const current = this.embedding === undefined ? null : this.effectiveSpace();
      if (scalar && space && current && current.chunk.tokens === space.chunk.tokens &&
          current.chunk.overlap === space.chunk.overlap && Object.keys(current).length === fields.length &&
          fields.every(key => key === "chunk" || (Object.hasOwn(current, key) && current[key] === space[key]))) return true;
      return recipe === canonical(current);
    };
    const assertRecipe = (): void => {
      if (counter !== this.embedding?.countTokens || chunking !== this.chunkingId() || !recipeMatches()) {
        throw new PortError("space_mismatch", "embedding configuration changed during rebuild", false);
      }
    };
    this.rebuilding = true;
    const previous = this.publishedReplay;
    this.publishedReplay = undefined;
    let published: PublishedReplay | undefined;
    try {
      // Capture the generation before reading the active recipe and metadata.
      const { generation, opening, storedSpace, storedChunking, hasExisting, migrationRequired } = await this.store.run(async () => ({
        generation: await this.store.prepareIncomingRebuildTable(),
        opening: await replayStamp(this.store.db),
        storedSpace: await this.store.meta("space"),
        storedChunking: await this.store.meta("chunking"),
        hasExisting: await this.store.hasAnyDocs(),
        migrationRequired: (await this.store.meta("migration_required")) === true,
      }));
      const requiresEmbedding = space === null && storedSpace !== null;
      if (space !== null && (!Number.isInteger(space.dims) || space.dims < 1 || space.dims > 2000)) {
        throw new PortError("config_invalid", "embedding dimensions must be 1..2000", false);
      }

      const sameSpace = reuseVectors && space !== null && storedSpace !== null && canonical(storedSpace) === canonical(space);
      const canDifferential = hasExisting && !migrationRequired && storedChunking === this.chunkingId() &&
        ((space === null && !requiresEmbedding) || sameSpace);
      const reuseSpace = !canDifferential ? undefined : space === null ? null : { id: space.id, dims: space.dims };
      const kind = counter === undefined ? "words" : counter === Buffer.byteLength ? "bytes" : "custom";
      const replay = new ReplayAttempt(opening, JSON.stringify([recipe, chunking, kind, options.snapshot_id ?? null]), kind !== "custom",
        canDifferential && reuseVectors && opening.generation === generation ? previous : undefined);
      const count = await this.stageIncomingDocs(docs, requiresEmbedding, check, replay, reuseSpace);
      const complete = replay.complete();
      assertRecipe();
      docs = [];
      const differential = canDifferential && count > 0;
      // The writer lease excludes other port writers. Also detect an out-of-band
      // SQLite commit after staging began, before trusting any retained bytes.
      const current = async (tx: SqlExecutor) => {
        assertRecipe();
        if (!Number.isSafeInteger(generation) || opening.generation !== generation) {
          throw new PortError("unavailable", "retrieval generation changed during rebuild", true);
        }
        await replay.verifyBeforeWrite(tx, count);
      };
      const needsStaging = !differential || (!complete && space !== null && await this.store.run(async () => {
        const { rows } = await this.store.db.query(
          "SELECT 1 FROM incoming_rebuild_docs WHERE needs_vectors = 1 LIMIT 1",
        );
        return rows.length !== 0;
      }));
      if (needsStaging) {
        const identity = await this.store.run(() =>
          this.store.computeIncomingRebuildIdentity(chunking, options.snapshot_id ?? null, space),
        );
        await this.store.run(() => this.store.transaction(async tx => {
          await current(tx);
          await this.store.commitIncomingRebuildStagingIfChanged(identity);
          await replay.staged(tx, identity);
        }));
        if (space !== null) {
          // A replacement stage may reuse the same chunk IDs. Guard each
          // batch under the write lock so a rejected attempt cannot poison a retry.
          const stage = async (entries: StagedVector[]) => {
            await this.store.run(() => this.store.transaction(async tx => {
              await current(tx);
              await this.store.insertRebuildVectors(entries);
            }));
            replay.vectors(entries.length);
          };
          await this.embedRebuildStaging(space, differential, () => { check(); assertRecipe(); }, stage, options.signal);
        }
      }

      await this.store.run(async () => {
        check();
        options.assertCurrent?.();
        await this.writeWithinCapacity(async (tx) => {
          await current(tx);
          if (!differential) {
            await this.store.clearActiveDocs();
          } else {
            if (!replay.hasProvenIndex()) await this.store.verifyRebuildSearch();
            if (!complete) await this.deleteRemovedDocs();
          }
          for (let last = ""; !complete; ) {
            const rows = await this.store.incomingRebuildPage(last, REBUILD_STAGE_BATCH_SIZE, null);
            if (rows.length === 0) break;
            for (const row of rows) {
              check();
              await this.store.writeDoc(tx, JSON.parse(row.doc) as RetrievalDoc,
                this.tokens, this.overlap, this.countTokens, {
                  knownEmpty: !differential, rewriteChunks: row.needs_vectors === 1, layout: row.layout,
                  ...(differential && space !== null ? { preserveSpace: space } : {}),
                });
              last = row.doc_id;
            }
          }
          if (differential) await this.store.deleteMetaKeys(["checkpoint", "refusal"]);
          if (space !== null) {
            if (needsStaging) {
              const fresh = !hasExisting && storedSpace === null && storedChunking === null &&
                !migrationRequired && opening.unsafe === 0;
              await this.store.applyRebuildVectorsToChunks(space, this.ctx.clock(), fresh);
            }
            if (!differential) await this.store.setMeta("space", space, tx);
          }
          await this.store.setMeta("chunking", chunking, tx);
          await this.store.setMeta("rebuilt", this.ctx.clock(), tx);
          await this.store.setMeta("migration_required", false, tx);
          if (space !== null && (await this.store.hasPending())) {
            throw new PortError("unavailable", "rebuild staging is incomplete", true);
          }
          await this.store.clearRebuildStaging(space?.id ?? null);
          check();
          if (counter !== undefined && counter !== Buffer.byteLength) {
            // Validate before invoking a custom tokenizer again. Built-in
            // layouts have no callbacks between activation and capacity.
            options.assertCurrent?.();
            assertRecipe();
            await this.checkPublishedLayouts(check);
          }
        }, () => {
          // No asynchronous validation between the final check and the SQL
          // commit (or the worker commit message). The writer is still held.
          check();
          options.assertCurrent?.();
          check();
          assertRecipe();
        });
        this.checkpoint = null;
        this.clearQueryVectorCache();
        await this.syncEngineMetadata();
        if (reuseVectors && generation === opening.generation) published = await replay.publish(this.store.db, count);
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
    if (!this.closed) this.publishedReplay = published;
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
