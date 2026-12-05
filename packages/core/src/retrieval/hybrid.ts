/**
 * Native zero-WASM hybrid RetrievalPort implementation inside @kizuki/core.
 *
 * Combines:
 * - Pure bun:sqlite (WAL + FTS5 + secure_delete=ON + title trigrams)
 * - In-memory NormalizedVectorSlab (Float32Array + Int8 > 10k pre-filter)
 * - Deterministic CSR Personalized PageRank (Haveliwala 2002 + decay-BFS gate)
 * - Convex Min-Max Normalization (Bruch et al. 2023) & Weighted RRF fusion
 * - Content-addressed deterministic chunking & embedding sidecar cache (0 ms no-op)
 * - Full kizuki.retrieval/v1, provenance-erasure/v1, mutation-fence/v1, document-scope/v1
 */

import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { SENSITIVITY_ORDER } from "../agents/types";
import type { Sensitivity } from "../agents/types";
import type { Chunk, EmbeddingPort, EmbeddingSpace } from "../contracts/embedding";
import { PortError, validatePortDescriptor } from "../contracts/ports";
import type { PortContext, PortDescriptor, PortHealth } from "../contracts/ports";
import { registerPort } from "../contracts/registry";
import type { PortRegistry } from "../contracts/registry";
import {
  DOCUMENT_SCOPE_CAPABILITY,
  MUTATION_FENCE_CAPABILITY,
  PROVENANCE_ERASURE_CAPABILITY,
  RETRIEVAL_CONTRACT,
  RETRIEVAL_CONTRACT_MINOR,
  requireRetrievalCapability,
  validateProvenanceEventIds,
  validateRetrievalDoc,
  validateRetrievalQuery,
} from "../contracts/retrieval";
import type {
  AbsenceProof,
  EmbedProgress,
  EntityRef,
  GraphEdge,
  GraphQueryOptions,
  GraphResult,
  ProvenanceAbsenceProof,
  RetrievalAuthority,
  RetrievalDoc,
  RetrievalHit,
  RetrievalMutationFence,
  RetrievalMutationReport,
  RetrievalPort,
  RetrievalQuery,
  RetrievalResult,
} from "../contracts/retrieval";
import { tryAdvisoryFileLock } from "../util/advisory-file-lock";
import type { AdvisoryFileLock } from "../util/advisory-file-lock";
import { openOwnedDirectory } from "../util/owned-directory";
import type { OwnedDirectory, OwnedDirectoryIdentity } from "../util/owned-directory";
import { isRfc3339 } from "../util/time";
import { isPlainObject } from "../util/validate";
import { chunkDocumentDeterministic } from "./chunker";
import type { ChunkMode } from "./chunker";
import { compareDocIdAsc, convexMinMaxFusion, DEFAULT_RRF_K, weightedRrfFusion } from "./fusion";
import type { LaneHit, WeightedLane } from "./fusion";
import {
  NATIVE_RETRIEVAL_STORE_REL,
  NativeRetrievalDb,
  canonicalJson,
} from "./native-store";
import type { NativeStoredEdge } from "./native-store";
import {
  DEFAULT_PPR_DAMPING,
  DEFAULT_PPR_EPS,
  DEFAULT_PPR_MAX_ITER,
  PPR_MAX_NODES,
  decayBfsExpand,
  runPprScoresArray,
} from "./ppr";
import type { PprConfig } from "./ppr";

export const HYBRID_RETRIEVAL_ID = "kizuki.retrieval.hybrid";
export const HYBRID_RETRIEVAL_ENGINE_REL = "engine.json";

export const HYBRID_RETRIEVAL_DESCRIPTOR = {
  id: HYBRID_RETRIEVAL_ID,
  kind: "retrieval",
  contract: RETRIEVAL_CONTRACT,
  contract_minor: RETRIEVAL_CONTRACT_MINOR,
  supports: [
    "lexical",
    "vector",
    "hybrid",
    "graph",
    PROVENANCE_ERASURE_CAPABILITY,
    MUTATION_FENCE_CAPABILITY,
    DOCUMENT_SCOPE_CAPABILITY,
  ],
  requires_lease: true,
  optional_package: null,
} as const satisfies PortDescriptor;

export type HybridFusionMode = "convex" | "rrf";

export interface HybridLaneWeights {
  readonly lexical?: number;
  readonly vector?: number;
  readonly graph?: number;
}

export interface HybridRetrievalOptions {
  readonly embedding?: EmbeddingPort;
  readonly own_embedding?: boolean;
  readonly fusion?: HybridFusionMode;
  readonly rrf_k?: number;
  readonly weights?: HybridLaneWeights;
  readonly ppr?: PprConfig;
  readonly chunk_tokens?: number;
  readonly chunk_overlap?: number;
  readonly chunk_mode?: ChunkMode;
  readonly embedding_batch_size?: number;
  readonly quantize_threshold?: number;
  readonly max_rebuild_docs?: number;
}

const DEFAULT_WEIGHTS = { lexical: 0.45, vector: 0.45, graph: 0.1 } as const;
const MAX_WALK_DEPTH = 2;
const NEIGHBOR_CAP_PER_HOP = 50;
const QUERY_VECTOR_CACHE_LIMIT = 256;
const DEFAULT_EMBED_BATCH = 16;
const MAX_EMBED_BATCH = 64;

const AUTHORITY_RANK: Readonly<Record<RetrievalAuthority, number>> = Object.freeze({
  owner_correction: 0,
  owner_authored: 1,
  connector_evidence: 2,
  model_inference: 3,
});

const AUTHORITY_MULTIPLIER: Readonly<Record<RetrievalAuthority, number>> = Object.freeze({
  owner_correction: 2.0,
  owner_authored: 1.5,
  connector_evidence: 1.0,
  model_inference: 0.8,
});

function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

function snippetFor(query: string, text: string): string {
  const terms = query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  if (terms.length === 0) {
    return text.length <= 160 ? text : `${text.slice(0, 160)}…`;
  }
  const lower = text.toLowerCase();
  let at = -1;
  for (const term of terms) {
    at = lower.indexOf(term);
    if (at >= 0) break;
  }
  if (at < 0) {
    return text.length <= 160 ? text : `${text.slice(0, 160)}…`;
  }
  const start = Math.max(0, at - 40);
  const end = Math.min(text.length, at + 80);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

function writeAtomicFile(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, contents, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

function refuseOwned(): never {
  throw new PortError("unavailable", "owned hybrid generation is unsafe", false);
}

function listDirBounded(path: string, limit: number): string[] {
  const dir = opendirSync(path);
  const out: string[] = [];
  try {
    for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
      if (out.length >= limit) refuseOwned();
      out.push(entry.name);
    }
    return out;
  } finally {
    dir.closeSync();
  }
}

export function validateHybridGeneration(ctx: Pick<PortContext, "vault_path" | "data_dir">): void {
  if (resolve(ctx.data_dir) !== resolve(ctx.vault_path, ".kizuki/retrieval", HYBRID_RETRIEVAL_ID)) {
    refuseOwned();
  }
  for (let p = resolve(ctx.data_dir), depth = 0; ; p = dirname(p)) {
    if (++depth > 256 || !lstatSync(p).isDirectory()) refuseOwned();
    if (p === dirname(p)) break;
  }
  for (const name of listDirBounded(ctx.data_dir, 6)) {
    const full = join(ctx.data_dir, name);
    const st = lstatSync(full);
    if (name === "store") {
      if (!st.isDirectory()) refuseOwned();
      for (const file of listDirBounded(full, 8)) {
        if (!["retrieval.db", "retrieval.db-wal", "retrieval.db-shm", "retrieval.db-journal"].includes(file)) {
          refuseOwned();
        }
        const entry = lstatSync(join(full, file));
        if (!entry.isFile() || entry.nlink !== 1) refuseOwned();
      }
    } else if (name === "writer.lock") {
      if (!st.isFile() || st.nlink !== 1 || st.size !== 0) refuseOwned();
    } else if (name === "engine.json" || name === "engine.json.tmp") {
      if (!st.isFile() || st.nlink !== 1 || st.size > 16_384) refuseOwned();
      const v = JSON.parse(readFileSync(full, "utf8")) as unknown;
      if (
        !isPlainObject(v) ||
        v["port"] !== HYBRID_RETRIEVAL_ID ||
        v["contract"] !== RETRIEVAL_CONTRACT ||
        v["contract_minor"] !== RETRIEVAL_CONTRACT_MINOR ||
        !isRfc3339(v["created_at"]) ||
        (v["rebuilt_at"] !== null && !isRfc3339(v["rebuilt_at"]))
      ) {
        refuseOwned();
      }
    } else {
      refuseOwned();
    }
  }
}

function lockHybridGeneration(dataDir: string): AdvisoryFileLock {
  const lock = tryAdvisoryFileLock(join(dataDir, "writer.lock"));
  if (lock === null) {
    throw new PortError("unavailable", "owned hybrid generation is busy", true);
  }
  return lock;
}

function removeHybridGeneration(
  ctx: Pick<PortContext, "vault_path" | "data_dir">,
  root: OwnedDirectory,
  expectedStore: OwnedDirectoryIdentity | null,
): void {
  root.assertCurrent();
  validateHybridGeneration(ctx);
  root.removeTree("store", expectedStore);
}

function walkUndirectedNeighbors(
  start: string,
  edges: readonly NativeStoredEdge[],
  hops: number,
  limit: number,
  visible: ReadonlySet<string>,
): { readonly edges: GraphEdge[]; readonly truncated: boolean } {
  const depth = Math.min(Math.max(hops, 0), MAX_WALK_DEPTH);
  if (depth < 1 || limit < 1 || !visible.has(start)) {
    return { edges: [], truncated: false };
  }
  const collected: GraphEdge[] = [];
  const seenEdges = new Set<number>();
  const seenNodes = new Set<string>([start]);
  let frontier = [start];
  let truncated = false;

  for (let hop = 0; hop < depth; hop += 1) {
    const next: string[] = [];
    let hopCount = 0;
    for (const node of frontier) {
      for (let i = 0; i < edges.length; i += 1) {
        if (seenEdges.has(i)) continue;
        const edge = edges[i]!;
        if (edge.from !== node && edge.to !== node) continue;
        const other = edge.from === node ? edge.to : edge.from;
        if (!visible.has(other)) continue;
        if (collected.length >= limit) {
          return { edges: collected, truncated: true };
        }
        seenEdges.add(i);
        collected.push({
          from: edge.from,
          to: edge.to,
          type: edge.type,
          weight: edge.weight,
          provenance: [...edge.provenance],
        });
        if (seenNodes.has(other)) continue;
        if (hopCount < NEIGHBOR_CAP_PER_HOP) {
          seenNodes.add(other);
          next.push(other);
          hopCount += 1;
        } else if (hop + 1 < depth) {
          truncated = true;
        }
      }
    }
    if (next.length === 0) break;
    frontier = next;
  }
  return { edges: collected, truncated };
}

export class HybridRetrievalPort implements RetrievalPort {
  static validateOwnedGeneration(ctx: PortContext): void {
    validateHybridGeneration(ctx);
  }

  ownsGeneration(vaultPath: string): boolean {
    return (
      resolve(vaultPath) === resolve(this.ctx.vault_path) &&
      resolve(this.ctx.data_dir) === resolve(vaultPath, ".kizuki/retrieval", HYBRID_RETRIEVAL_ID)
    );
  }

  readonly descriptor: PortDescriptor;
  private readonly ctx: PortContext;
  private readonly options: HybridRetrievalOptions;
  private readonly store: NativeRetrievalDb;
  private readonly lock: AdvisoryFileLock;
  private readonly ownedRoot: OwnedDirectory | null;
  private readonly storeIdentity: { readonly dev: number; readonly ino: number };
  private readonly databaseIdentity: { readonly dev: number; readonly ino: number };
  private readonly queryVectorCache = new Map<string, Float32Array>();
  private queryCacheSpaceId: string | null = null;
  private closed = false;
  private closingFailure: Error | null = null;
  private rebuilding = false;

  constructor(
    ctx: PortContext,
    options: HybridRetrievalOptions = {},
    descriptor: PortDescriptor = HYBRID_RETRIEVAL_DESCRIPTOR,
  ) {
    this.ctx = { ...ctx };
    this.options = { ...options };
    this.descriptor = validatePortDescriptor({
      ...descriptor,
      supports: descriptor.supports.filter(
        (cap) => cap !== "vector" || options.embedding !== undefined,
      ),
    });

    mkdirSync(join(ctx.data_dir, "store"), { recursive: true, mode: 0o700 });
    let root: OwnedDirectory | null = null;
    try {
      root = openOwnedDirectory(ctx.data_dir);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "owned_directory_unsupported") throw error;
    }
    this.ownedRoot = root;
    try {
      this.lock = lockHybridGeneration(ctx.data_dir);
    } catch (error) {
      root?.close();
      throw error;
    }
    let openedStore: NativeRetrievalDb | undefined;
    try {
      openedStore = new NativeRetrievalDb(ctx.data_dir, {
        ...(options.quantize_threshold === undefined
          ? {}
          : { quantizeThreshold: options.quantize_threshold }),
      });
      this.store = openedStore;
      this.store.initialize();
      const storeStat = lstatSync(join(ctx.data_dir, "store"));
      const dbStat = lstatSync(join(ctx.data_dir, NATIVE_RETRIEVAL_STORE_REL));
      this.storeIdentity = { dev: storeStat.dev, ino: storeStat.ino };
      this.databaseIdentity = { dev: dbStat.dev, ino: dbStat.ino };
      this.ensureEngineJson();
    } catch (error) {
      openedStore?.close();
      this.lock.release();
      this.ownedRoot?.close();
      throw error;
    }
  }

  private get embedding(): EmbeddingPort | undefined {
    return this.options.embedding;
  }

  private get chunkTokens(): number {
    return this.options.chunk_tokens ?? this.embedding?.space().chunk.tokens ?? 800;
  }

  private get chunkOverlap(): number {
    return this.options.chunk_overlap ?? this.embedding?.space().chunk.overlap ?? 120;
  }

  private get chunkMode(): ChunkMode {
    return this.options.chunk_mode ?? "auto";
  }

  private get countTokens(): ((text: string) => number) | undefined {
    return this.embedding?.countTokens?.bind(this.embedding);
  }

  private effectiveSpace(): EmbeddingSpace {
    if (this.embedding === undefined) {
      throw new PortError("unavailable", "embedding port is not configured", false);
    }
    return {
      ...this.embedding.space(),
      chunk: { tokens: this.chunkTokens, overlap: this.chunkOverlap },
    };
  }

  private embeddingBatchSize(): number {
    const candidate =
      this.options.embedding_batch_size ??
      (this.embedding as (EmbeddingPort & { readonly batch_size?: unknown }) | undefined)?.batch_size;
    if (typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= 1) {
      return Math.min(candidate, MAX_EMBED_BATCH);
    }
    return DEFAULT_EMBED_BATCH;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new PortError("unavailable", "retrieval port is closed", false);
    }
  }

  private assertGeneration(): void {
    try {
      this.ownedRoot?.assertCurrent();
      this.lock.assertCurrent();
      const store = lstatSync(join(this.ctx.data_dir, "store"));
      const database = lstatSync(join(this.ctx.data_dir, NATIVE_RETRIEVAL_STORE_REL));
      if (
        !store.isDirectory() ||
        !database.isFile() ||
        database.nlink !== 1 ||
        store.dev !== this.storeIdentity.dev ||
        store.ino !== this.storeIdentity.ino ||
        database.dev !== this.databaseIdentity.dev ||
        database.ino !== this.databaseIdentity.ino
      ) {
        throw new Error("owned generation changed");
      }
    } catch {
      throw new PortError("unavailable", "native mutation fence custody changed", false);
    }
  }

  private assertMutable(): void {
    this.assertOpen();
    if (this.rebuilding) {
      throw new PortError("unavailable", "retrieval rebuild is in progress", true);
    }
    this.assertGeneration();
  }

  private validateVector(vector: Float32Array | null | undefined, space: EmbeddingSpace): Float32Array {
    if (vector === null || vector === undefined || vector.length !== space.dims) {
      throw new PortError("space_mismatch", "embedding-space-mismatch; lexical fallback is available", false);
    }
    for (let i = 0; i < vector.length; i += 1) {
      if (!Number.isFinite(vector[i])) {
        throw new PortError("space_mismatch", "embedding-space-mismatch; lexical fallback is available", false);
      }
    }
    return vector;
  }

  private cachedQueryVector(spaceId: string, text: string): Float32Array | null {
    if (this.queryCacheSpaceId !== spaceId) {
      this.queryVectorCache.clear();
      this.queryCacheSpaceId = spaceId;
      return null;
    }
    const key = `${spaceId}\0${text}`;
    const hit = this.queryVectorCache.get(key);
    if (hit === undefined) return null;
    this.queryVectorCache.delete(key);
    this.queryVectorCache.set(key, hit);
    return hit;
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

  async fenceMutations(): Promise<RetrievalMutationFence> {
    this.assertMutable();
    if (this.ownedRoot === null) {
      throw new PortError("not_supported", "native mutation fencing is unsupported", false);
    }
    this.store.transaction(() => {
      this.assertGeneration();
    });
    return Object.freeze({
      store: this.descriptor.id,
      assertCurrent: () => this.assertMutable(),
    });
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
    const space = this.embedding === undefined ? null : this.effectiveSpace();
    const now = this.ctx.clock();
    const chunking = {
      tokens: this.chunkTokens,
      overlap: this.chunkOverlap,
      mode: this.chunkMode,
      ...(this.countTokens === undefined ? {} : { countTokens: this.countTokens }),
    };

    const touchedIds: string[] = [];
    this.store.transaction(() => {
      this.assertGeneration();
      if (validated.length > 0) this.store.clearRebuildStaging();
      for (const doc of validated) {
        const res = this.store.writeDoc(doc, chunking, {
          cacheSpace: space,
          now,
        });
        if (res.chunksRewritten) touchedIds.push(doc.doc_id);
      }
    });

    if (this.embedding !== undefined && touchedIds.length > 0) {
      await this.drainEmbeddings(undefined, touchedIds);
    }
    return { processed: docs.length };
  }

  async embedPending(options: { limit?: number } = {}): Promise<EmbedProgress> {
    this.assertMutable();
    if (this.embedding === undefined) {
      throw new PortError("unavailable", "embedding port is not configured", false);
    }
    if (
      options.limit !== undefined &&
      (!Number.isSafeInteger(options.limit) || options.limit < 1)
    ) {
      throw new PortError("config_invalid", "invalid embedding pass limit", false);
    }
    return this.drainEmbeddings(options.limit);
  }

  private async drainEmbeddings(limit?: number, only?: readonly string[]): Promise<EmbedProgress> {
    const embedding = this.embedding!;
    const space = this.effectiveSpace();
    this.store.ensureSpace(space);
    this.projectEngineJson();

    const batchSize = this.embeddingBatchSize();
    let chunksEmbedded = 0;
    const documents = new Set<string>();

    while (!this.closed && (limit === undefined || chunksEmbedded < limit)) {
      const remaining = limit === undefined ? batchSize : Math.min(batchSize, limit - chunksEmbedded);
      const pending = this.store.pending(remaining, only);
      if (pending.length === 0 || this.closed) break;

      // Deduplicate identical (title, chunk) inputs inside one batch + cache lookup.
      const now = this.ctx.clock();
      const cacheMatched: Array<{ chunk_id: string; revision: string; content_hash: string; doc_id: string; vector: Float32Array }> = [];
      const toEmbedMap = new Map<string, { sample: Chunk; items: typeof pending }>();

      for (const item of pending) {
        const cached = this.store.lookupCachedVector(space.id, space.dims, item.content_hash);
        if (cached !== null) {
          cacheMatched.push({
            chunk_id: item.chunk_id,
            revision: item.revision,
            content_hash: item.content_hash,
            doc_id: item.doc_id,
            vector: cached,
          });
          continue;
        }
        const existingGroup = toEmbedMap.get(item.content_hash);
        if (existingGroup !== undefined) {
          existingGroup.items.push(item);
        } else {
          toEmbedMap.set(item.content_hash, {
            sample: {
              chunk_id: item.chunk_id,
              doc_id: item.doc_id,
              title: item.title,
              text: item.body,
              index: item.chunk_index,
            },
            items: [item],
          });
        }
      }

      if (cacheMatched.length > 0) {
        const updated = this.store.transaction(() => {
          this.assertGeneration();
          return this.store.persistEmbeddings(cacheMatched, space, now);
        });
        chunksEmbedded += updated.length;
        const updatedSet = new Set(updated);
        for (const item of cacheMatched) {
          if (updatedSet.has(item.chunk_id)) documents.add(item.doc_id);
        }
      }

      if (toEmbedMap.size === 0 || this.closed) continue;
      const groups = [...toEmbedMap.values()];
      const vectors = await embedding.embedDocs(groups.map((g) => g.sample));
      if (vectors.length !== groups.length) {
        throw new PortError("space_mismatch", "embedding server returned an unexpected vector count", false);
      }
      const validatedVecs = vectors.map((vec) => this.validateVector(vec, space));
      if (this.closed) break;

      const persistItems: Array<{ chunk_id: string; revision: string; content_hash: string; doc_id: string; vector: Float32Array }> = [];
      for (let i = 0; i < groups.length; i += 1) {
        const vec = validatedVecs[i]!;
        for (const item of groups[i]!.items) {
          persistItems.push({
            chunk_id: item.chunk_id,
            revision: item.revision,
            content_hash: item.content_hash,
            doc_id: item.doc_id,
            vector: vec,
          });
        }
      }

      const updated = this.store.transaction(() => {
        this.assertGeneration();
        return this.store.persistEmbeddings(persistItems, space, this.ctx.clock());
      });
      chunksEmbedded += updated.length;
      const updatedSet = new Set(updated);
      for (const item of persistItems) {
        if (updatedSet.has(item.chunk_id)) documents.add(item.doc_id);
      }
    }

    return {
      chunks: chunksEmbedded,
      documents: documents.size,
      remaining: this.closed ? 0 : this.store.pendingCount(),
    };
  }

  async rebuildFromDocuments(
    source: AsyncIterable<RetrievalDoc> | Iterable<RetrievalDoc>,
    options: { signal?: AbortSignal; snapshot_id?: string; assertCurrent?: () => void } = {},
  ): Promise<void> {
    options.signal?.throwIfAborted();
    this.assertMutable();
    const maxDocs = this.options.max_rebuild_docs ?? 100_000;
    const space = this.embedding === undefined ? null : this.effectiveSpace();
    this.rebuilding = true;
    try {
      const docs: RetrievalDoc[] = [];
      for await (const raw of source) {
        options.signal?.throwIfAborted();
        if (docs.length >= maxDocs) {
          throw new PortError("config_invalid", `hybrid rebuild exceeds ${maxDocs} documents`, false);
        }
        docs.push(structuredClone(validateRetrievalDoc(raw)));
      }
      this.assertOpen();
      options.signal?.throwIfAborted();
      this.assertGeneration();

      const chunking = {
        tokens: this.chunkTokens,
        overlap: this.chunkOverlap,
        mode: this.chunkMode,
        ...(this.countTokens === undefined ? {} : { countTokens: this.countTokens }),
      };

      // Pre-compute missing embeddings outside the final replacement transaction
      // while reusing cached (space, content_hash) vectors with 0 redundant calls.
      const stagedVectors = new Map<string, Float32Array>();
      if (space !== null && this.embedding !== undefined) {
        const missingGroups = new Map<string, { sample: Chunk; hash: string }>();
        const storedSpace = this.store.meta("space");
        const sameSpace = storedSpace !== null && canonicalJson(storedSpace) === canonicalJson(space);

        for (const doc of docs) {
          options.signal?.throwIfAborted();
          const chunks = chunkDocumentDeterministic(doc, chunking);
          for (const chunk of chunks) {
            if (stagedVectors.has(chunk.content_hash)) continue;
            if (sameSpace) {
              const cached = this.store.lookupCachedVector(space.id, space.dims, chunk.content_hash);
              if (cached !== null) {
                stagedVectors.set(chunk.content_hash, cached);
                continue;
              }
            }
            if (!missingGroups.has(chunk.content_hash)) {
              missingGroups.set(chunk.content_hash, {
                hash: chunk.content_hash,
                sample: {
                  chunk_id: chunk.chunk_id,
                  doc_id: doc.doc_id,
                  title: doc.title,
                  text: chunk.text,
                  index: chunk.index,
                },
              });
            }
          }
        }

        const pendingList = [...missingGroups.values()];
        const batchSize = this.embeddingBatchSize();
        for (let offset = 0; offset < pendingList.length; offset += batchSize) {
          options.signal?.throwIfAborted();
          const slice = pendingList.slice(offset, offset + batchSize);
          const vectors = await this.embedding.embedDocs(slice.map((entry) => entry.sample));
          if (vectors.length !== slice.length) {
            throw new PortError("space_mismatch", "embedding server returned an unexpected vector count", false);
          }
          for (let i = 0; i < slice.length; i += 1) {
            stagedVectors.set(slice[i]!.hash, this.validateVector(vectors[i], space));
          }
        }
      }

      this.assertOpen();
      options.signal?.throwIfAborted();
      this.assertGeneration();
      options.assertCurrent?.();

      const now = this.ctx.clock();
      this.store.transaction(() => {
        this.assertGeneration();
        this.store.clearActiveDocs();
        if (space !== null) {
          for (const [hash, vec] of stagedVectors) {
            this.store.putCachedVector(space.id, hash, vec, now);
          }
        }
        for (const doc of docs) {
          this.store.writeDoc(doc, chunking, {
            knownEmpty: true,
            cacheSpace: space,
            now,
          });
        }
        if (space !== null) {
          this.store.setMeta("space", space);
        }
        this.store.setMeta("rebuilt", now);
        this.store.pruneOrphanedEmbeddingCache();
        options.signal?.throwIfAborted();
        options.assertCurrent?.();
      });

      this.queryVectorCache.clear();
      this.queryCacheSpaceId = null;
      this.projectEngineJson();
    } finally {
      this.rebuilding = false;
    }
  }

  async search(query: RetrievalQuery): Promise<RetrievalResult> {
    this.assertOpen();
    const started = performance.now();
    const validated = validateRetrievalQuery(query);
    const degraded: string[] = [];

    if (
      validated.scope.kinds?.length === 0 ||
      validated.scope.subjects?.length === 0
    ) {
      return {
        hits: [],
        degraded: [
          ...(validated.mode === "hybrid" && this.embedding === undefined ? ["vector-skipped"] : []),
          "scope-empty",
        ],
        timings_ms: { total: 0 },
        space: null,
        candidates_seen: 0,
        dropped: 0,
        tokens_used: 0,
      };
    }

    let queryVector: Float32Array | null = null;
    let space: EmbeddingSpace | null = null;
    const timings: Record<string, number> = {};

    if (validated.mode !== "lexical") {
      if (this.embedding === undefined) {
        if (validated.mode === "vector") {
          requireRetrievalCapability(this.descriptor, "vector");
        }
        degraded.push("vector-skipped");
      } else {
        space = this.effectiveSpace();
        if (this.store.spaceMismatch(space, validated)) {
          if (validated.mode === "vector") {
            throw new PortError(
              "space_mismatch",
              "embedding-space-mismatch; lexical fallback is available",
              false,
            );
          }
          degraded.push("embedding-space-mismatch");
          space = null;
        } else {
          const cached = this.cachedQueryVector(space.id, validated.text);
          if (cached !== null) {
            queryVector = cached;
          } else {
            const embedStart = performance.now();
            try {
              const vectors = await this.embedding.embedQuery([validated.text]);
              queryVector = this.validateVector(vectors[0], space);
              this.cacheQueryVector(space.id, validated.text, queryVector);
            } catch (error) {
              if (validated.mode === "vector" || !(error instanceof PortError)) throw error;
              degraded.push("vector-unavailable");
              queryVector = null;
              space = null;
            } finally {
              timings["embed_query"] = +(performance.now() - embedStart).toFixed(3);
            }
          }
        }
      }
    }

    const allowedDocs = this.store.resolveAllowedDocIds(validated);

    // 1. Lexical lane
    const lexStart = performance.now();
    const lexicalRows =
      validated.mode === "vector" ? [] : this.store.lexical(validated, allowedDocs);
    timings["lexical"] = +(performance.now() - lexStart).toFixed(3);

    // 2. Vector lane (cached Float32Array normalized slab + Int8 pre-filter > 10k)
    const vecStart = performance.now();
    const vectorResult =
      queryVector !== null && space !== null
        ? this.store.vector(validated, queryVector, space, allowedDocs)
        : { rows: [], evaluated: 0, usedInt8Prefilter: false };
    timings["vector"] = +(performance.now() - vecStart).toFixed(3);

    const docMap = new Map<string, RetrievalDoc>();
    const lexicalLane: LaneHit[] = [];
    for (const row of lexicalRows) {
      docMap.set(row.doc.doc_id, row.doc);
      lexicalLane.push({ doc_id: row.doc.doc_id, score: row.score });
    }

    // Collapse multiple chunks per doc to best vector score per document.
    const bestVecByDoc = new Map<string, number>();
    for (const row of vectorResult.rows) {
      docMap.set(row.doc.doc_id, row.doc);
      const prior = bestVecByDoc.get(row.doc.doc_id);
      if (prior === undefined || row.score > prior) {
        bestVecByDoc.set(row.doc.doc_id, row.score);
      }
    }
    const vectorLane: LaneHit[] = [...bestVecByDoc.entries()]
      .map(([doc_id, score]) => ({ doc_id, score }))
      .sort((a, b) => (b.score !== a.score ? b.score - a.score : compareDocIdAsc(a.doc_id, b.doc_id)));

    // 3. Graph lane via deterministic CSR Personalized PageRank (or decay-BFS above PPR_MAX_NODES)
    const graphStart = performance.now();
    const graphLane: LaneHit[] = [];
    const graphWeight = this.options.weights?.graph ?? DEFAULT_WEIGHTS.graph;
    if (graphWeight > 0 && docMap.size > 0) {
      const seeds = new Map<string, number>();
      for (const hit of lexicalLane.slice(0, 16)) {
        seeds.set(hit.doc_id, (seeds.get(hit.doc_id) ?? 0) + Math.max(0.1, hit.score));
      }
      for (const hit of vectorLane.slice(0, 16)) {
        seeds.set(hit.doc_id, (seeds.get(hit.doc_id) ?? 0) + Math.max(0.1, hit.score));
      }
      const { matrix, edgeCount } = this.store.transitionMatrix(validated.ceiling, validated);
      if (edgeCount > 10_000) degraded.push("graph-window");
      if (matrix.nodes.length > 0) {
        const pprCfg = this.options.ppr ?? {};
        const maxNodes = pprCfg.max_nodes ?? PPR_MAX_NODES;
        const usePpr = matrix.nodes.length <= maxNodes || pprCfg.opt_in === true;
        if (usePpr) {
          const scoreVec = runPprScoresArray(matrix, seeds, {
            damping: pprCfg.damping ?? DEFAULT_PPR_DAMPING,
            max_iter: pprCfg.max_iter ?? DEFAULT_PPR_MAX_ITER,
            eps: pprCfg.eps ?? DEFAULT_PPR_EPS,
          }).scores;
          for (const docId of docMap.keys()) {
            const idx = matrix.nodeIndex.get(docId);
            if (idx === undefined) continue;
            const pprScore = scoreVec[idx]!;
            if (pprScore > 0) graphLane.push({ doc_id: docId, score: pprScore });
          }
        } else {
          const edges = this.store.edges(validated.ceiling, validated);
          const scores = decayBfsExpand(edges, seeds, { undirected: true });
          degraded.push("ppr-size-gate-fallback");
          for (const [nodeId, pprScore] of scores) {
            if (pprScore <= 0 || !docMap.has(nodeId)) continue;
            graphLane.push({ doc_id: nodeId, score: pprScore });
          }
        }
        graphLane.sort((a, b) =>
          b.score !== a.score ? b.score - a.score : compareDocIdAsc(a.doc_id, b.doc_id),
        );
      }
    }
    timings["graph"] = +(performance.now() - graphStart).toFixed(3);

    // 4. Multi-lane fusion (Convex Min-Max or Weighted RRF)
    const fuseStart = performance.now();
    const lanes: WeightedLane[] = [];
    const lexWeight = this.options.weights?.lexical ?? DEFAULT_WEIGHTS.lexical;
    const vecWeight = this.options.weights?.vector ?? DEFAULT_WEIGHTS.vector;
    if (lexicalLane.length > 0) {
      lanes.push({ name: "lexical", hits: lexicalLane, weight: lexWeight });
    }
    if (vectorLane.length > 0) {
      lanes.push({ name: "vector", hits: vectorLane, weight: vecWeight });
    }
    if (graphLane.length > 0) {
      lanes.push({ name: "graph", hits: graphLane, weight: graphWeight });
    }

    const fusionMode = this.options.fusion ?? "convex";
    const fused =
      fusionMode === "rrf"
        ? weightedRrfFusion(lanes, this.options.rrf_k ?? DEFAULT_RRF_K)
        : convexMinMaxFusion(lanes);
    timings["fusion"] = +(performance.now() - fuseStart).toFixed(3);

    // 5. Authority weighting + fail-closed sensitivity check + transparency counters
    const allHits: RetrievalHit[] = [];
    for (const item of fused) {
      const doc = docMap.get(item.doc_id);
      if (doc === undefined || doc.sensitivity === null) continue;
      if (SENSITIVITY_ORDER[doc.sensitivity] > SENSITIVITY_ORDER[validated.ceiling]) continue;
      const mult = AUTHORITY_MULTIPLIER[doc.authority];
      allHits.push({
        doc_id: doc.doc_id,
        score: item.score * mult,
        snippet: snippetFor(validated.text, doc.text),
        kind: doc.kind,
        sensitivity: doc.sensitivity,
        taint: doc.taint,
        authority: doc.authority,
        lane_scores: item.lane_scores,
      });
    }

    allHits.sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      const auth = AUTHORITY_RANK[left.authority] - AUTHORITY_RANK[right.authority];
      if (auth !== 0) return auth;
      return compareDocIdAsc(left.doc_id, right.doc_id);
    });

    const candidatesSeen = allHits.length;
    const hits = allHits.slice(0, validated.limit);
    const dropped = Math.max(0, candidatesSeen - hits.length);
    let tokensUsed = 0;
    for (const hit of hits) tokensUsed += estimateTokens(hit.snippet);

    if (queryVector !== null && this.store.hasPending(validated, allowedDocs)) {
      degraded.push("vector-backlog");
    }
    if (
      lexicalRows.length === 0 &&
      vectorResult.rows.length === 0 &&
      validated.text.trim().length > 0 &&
      validated.mode !== "vector"
    ) {
      degraded.push("keyword-zero");
    }

    const elapsedMs = performance.now() - started;
    timings["total"] = +elapsedMs.toFixed(3);
    if (elapsedMs > validated.deadline_ms) {
      throw new PortError("timeout", "retrieval search exceeded deadline_ms", true);
    }

    return {
      hits,
      degraded,
      timings_ms: timings,
      space: space?.id ?? null,
      candidates_seen: candidatesSeen,
      dropped,
      tokens_used: tokensUsed,
    };
  }

  async remove(ids: readonly string[]): Promise<RetrievalMutationReport> {
    this.assertMutable();
    this.store.transaction(() => {
      this.assertGeneration();
      this.store.removeByIds(ids);
    });
    return { processed: ids.length };
  }

  async removeByProvenance(eventIds: readonly string[]): Promise<RetrievalMutationReport> {
    this.assertMutable();
    validateProvenanceEventIds(eventIds);
    this.assertGeneration();
    this.store.removeByProvenance(eventIds);
    return { processed: eventIds.length };
  }

  async verifyAbsent(ids: readonly string[]): Promise<AbsenceProof> {
    this.assertOpen();
    return {
      checked: ids.length,
      found: this.store.verifyIdsPresent(ids),
      store: this.descriptor.id,
      method: "sql-exact-documents",
      at: this.ctx.clock(),
    };
  }

  async verifyProvenanceAbsent(eventIds: readonly string[]): Promise<ProvenanceAbsenceProof> {
    this.assertOpen();
    validateProvenanceEventIds(eventIds);
    return {
      checked: eventIds.length,
      found: this.store.verifyProvenancePresent(eventIds),
      store: this.descriptor.id,
      method: "sql-event-provenance",
      at: this.ctx.clock(),
      scope: "event-provenance/v1",
    };
  }

  async neighbors(entity: EntityRef, options: GraphQueryOptions): Promise<GraphResult> {
    this.assertOpen();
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
    const edges = this.store.edges(options.ceiling);
    const visible = new Set<string>();
    for (const edge of edges) {
      visible.add(edge.from);
      visible.add(edge.to);
    }
    const walked = walkUndirectedNeighbors(entity.entity_id, edges, options.hops, options.limit, visible);
    return {
      entity: entity.entity_id,
      edges: walked.edges,
      truncated: walked.truncated || edges.length > 10_000,
    };
  }

  async health(): Promise<PortHealth> {
    this.assertOpen();
    const counts = this.store.healthCounts();
    if (counts.phantoms > 0) {
      return { status: "unavailable", reason: "phantom embeddings are present; rebuild vector layer" };
    }
    const stored = this.store.meta("space");
    if (stored !== null && this.embedding !== undefined && this.store.spaceMismatch(this.effectiveSpace())) {
      return { status: "degraded", degraded: ["embedding-space-mismatch"], detail: { ...counts } };
    }
    return { status: "ready", detail: { ...counts } };
  }

  async close(): Promise<void> {
    if (this.closingFailure !== null) throw this.closingFailure;
    if (this.closed) return;
    this.closed = true;
    this.queryVectorCache.clear();
    this.queryCacheSpaceId = null;
    try {
      this.store.close();
      this.lock.release();
    } finally {
      this.ownedRoot?.close();
      if (this.options.own_embedding === true && this.embedding !== undefined) {
        await this.embedding.close();
      }
    }
  }

  async eraseOwnedGeneration(): Promise<void> {
    this.assertOpen();
    const root = this.ownedRoot;
    if (root === null) throw new Error("owned_directory_unsupported");
    try {
      root.assertCurrent();
    } catch {
      this.closed = true;
      root.close();
      this.closingFailure = new Error("owned_generation_changed_restart_required");
      throw this.closingFailure;
    }
    validateHybridGeneration(this.ctx);
    const expectedStore = root.childIdentity("store");
    if (this.store.checkpointTruncateBusy()) {
      throw new PortError("unavailable", "owned hybrid generation has active readers", true);
    }
    this.closed = true;
    this.queryVectorCache.clear();
    try {
      this.store.close();
    } catch (error) {
      root.close();
      throw error;
    }
    try {
      removeHybridGeneration(this.ctx, root, expectedStore);
    } finally {
      root.close();
      this.lock.release();
    }
  }

  private ensureEngineJson(): void {
    const path = join(this.ctx.data_dir, HYBRID_RETRIEVAL_ENGINE_REL);
    if (existsSync(path)) {
      const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
      if (
        !isPlainObject(raw) ||
        raw["port"] !== this.descriptor.id ||
        raw["contract"] !== this.descriptor.contract ||
        raw["contract_minor"] !== this.descriptor.contract_minor
      ) {
        throw new PortError("config_invalid", "retrieval engine.json does not match this port", false);
      }
      if (this.store.meta("created_at") === null && isRfc3339(raw["created_at"])) {
        this.store.setMeta("created_at", raw["created_at"]);
      }
    }
    if (this.store.meta("created_at") === null) {
      this.store.setMeta("created_at", this.ctx.clock());
    }
    this.projectEngineJson();
  }

  private projectEngineJson(): void {
    this.assertGeneration();
    const space = this.store.meta("space") as EmbeddingSpace | null;
    const rebuilt = this.store.meta("rebuilt");
    const created = this.store.meta("created_at");
    const payload = {
      port: this.descriptor.id,
      contract: this.descriptor.contract,
      contract_minor: this.descriptor.contract_minor,
      space: space?.id ?? null,
      created_at: typeof created === "string" && isRfc3339(created) ? created : this.ctx.clock(),
      rebuilt_at: typeof rebuilt === "string" && isRfc3339(rebuilt) ? rebuilt : null,
      engine: "sqlite-hybrid",
      schema: 3,
    };
    const path = join(this.ctx.data_dir, HYBRID_RETRIEVAL_ENGINE_REL);
    const content = `${JSON.stringify(payload)}\n`;
    if (!existsSync(path) || readFileSync(path, "utf8") !== content) {
      writeAtomicFile(path, content);
    }
  }
}

export function createHybridRetrievalPort(
  ctx: PortContext,
  options: HybridRetrievalOptions = {},
  descriptor: PortDescriptor = HYBRID_RETRIEVAL_DESCRIPTOR,
): HybridRetrievalPort {
  return new HybridRetrievalPort(ctx, options, descriptor);
}

let registered = false;

export function registerHybridRetrievalPort(registry?: PortRegistry): void {
  if (registry !== undefined) {
    registry.registerPort<RetrievalPort>(HYBRID_RETRIEVAL_DESCRIPTOR, (ctx) =>
      createHybridRetrievalPort(ctx),
    );
    return;
  }
  if (registered) return;
  registerPort<RetrievalPort>(HYBRID_RETRIEVAL_DESCRIPTOR, (ctx) =>
    createHybridRetrievalPort(ctx),
  );
  registered = true;
}

export async function eraseOwnedHybridGeneration(ctx: PortContext): Promise<void> {
  validateHybridGeneration(ctx);
  const root = openOwnedDirectory(ctx.data_dir);
  let lock: AdvisoryFileLock | undefined;
  try {
    const expectedStore = root.childIdentity("store");
    lock = root.tryLock(["writer.lock"]) ?? undefined;
    if (lock === undefined) {
      throw new PortError("lease_required", "owned hybrid generation is busy", true);
    }
    removeHybridGeneration(ctx, root, expectedStore);
  } finally {
    root.close();
    lock?.release();
  }
}
