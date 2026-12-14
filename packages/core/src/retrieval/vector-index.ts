/**
 * In-memory contiguous normalized Float32Array vector slab with per-vector
 * Int8 scalar-quantized pre-filter for corpora above INT8_PREFILTER_THRESHOLD.
 *
 * Keyed by (spaceId, dims, generation) so repeated queries perform zero index
 * rebuilds and zero SQL vector deserialization. All sensitivity, kind, time,
 * and document-scope filters execute BEFORE scoring so hidden documents never
 * consume top-K slots or leak into candidate counts.
 */

import type { RetrievalDocKind } from "../contracts/retrieval";
import { compareDocIdAsc } from "./fusion";

export const INT8_PREFILTER_THRESHOLD = 10_000;
const INT8_SHORTLIST_MULTIPLIER = 8;
const INT8_SHORTLIST_FLOOR = 512;

export const KIND_BIT: Readonly<Record<RetrievalDocKind, number>> = Object.freeze({
  page: 1,
  event: 2,
  claim: 4,
});

export interface VectorSlabEntry {
  readonly chunk_id: string;
  readonly doc_id: string;
  readonly chunk_index: number;
  /** -1 for null/unlabeled, 0 public, 1 personal, 2 private. */
  readonly sensitivity: number;
  readonly kind: RetrievalDocKind;
  /** Epoch milliseconds, or NaN when occurred_at is null. */
  readonly occurred_at_ms: number;
  readonly vector: Float32Array;
}

export interface VectorSearchFilter {
  readonly ceiling: number;
  readonly kindMask: number;
  readonly sinceMs: number | null;
  readonly untilMs: number | null;
  readonly allowedDocIds: ReadonlySet<string> | null;
}

export interface VectorSearchHit {
  readonly index: number;
  readonly chunk_id: string;
  readonly doc_id: string;
  readonly chunk_index: number;
  readonly score: number;
}

export interface VectorSearchResult {
  readonly hits: VectorSearchHit[];
  readonly evaluated: number;
  readonly usedInt8Prefilter: boolean;
}

export function l2NormalizeInto(
  src: Float32Array,
  dst: Float32Array,
  offset: number,
  dims: number,
): boolean {
  let sumSq = 0;
  for (let i = 0; i < dims; i += 1) {
    const v = src[i]!;
    sumSq += v * v;
  }
  if (!(sumSq > 0) || !Number.isFinite(sumSq)) {
    dst.fill(0, offset, offset + dims);
    return true;
  }
  const invNorm = 1.0 / Math.sqrt(sumSq);
  for (let i = 0; i < dims; i += 1) {
    dst[offset + i] = src[i]! * invNorm;
  }
  return false;
}

function quantizeNormalizedInto(
  src: Float32Array,
  srcOffset: number,
  dst: Int8Array,
  dstOffset: number,
  dims: number,
): number {
  let maxAbs = 0;
  for (let i = 0; i < dims; i += 1) {
    const abs = Math.abs(src[srcOffset + i]!);
    if (abs > maxAbs) maxAbs = abs;
  }
  if (maxAbs === 0) {
    dst.fill(0, dstOffset, dstOffset + dims);
    return 0;
  }
  const invScale = 127.0 / maxAbs;
  for (let i = 0; i < dims; i += 1) {
    dst[dstOffset + i] = Math.round(src[srcOffset + i]! * invScale);
  }
  return maxAbs / 127.0;
}

/** 4-way unrolled dot product over contiguous Float32Arrays. */
function dotFloat32(
  slab: Float32Array,
  offset: number,
  query: Float32Array,
  dims: number,
): number {
  let acc0 = 0;
  let acc1 = 0;
  let acc2 = 0;
  let acc3 = 0;
  let j = 0;
  const limit = dims - 3;
  for (; j < limit; j += 4) {
    const o = offset + j;
    acc0 += slab[o]! * query[j]!;
    acc1 += slab[o + 1]! * query[j + 1]!;
    acc2 += slab[o + 2]! * query[j + 2]!;
    acc3 += slab[o + 3]! * query[j + 3]!;
  }
  let sum = acc0 + acc1 + acc2 + acc3;
  for (; j < dims; j += 1) {
    sum += slab[offset + j]! * query[j]!;
  }
  return sum;
}

/** 4-way unrolled integer dot product over contiguous Int8Arrays. */
function dotInt8(
  slab: Int8Array,
  offset: number,
  query: Int8Array,
  dims: number,
): number {
  let acc0 = 0;
  let acc1 = 0;
  let acc2 = 0;
  let acc3 = 0;
  let j = 0;
  const limit = dims - 3;
  for (; j < limit; j += 4) {
    const o = offset + j;
    acc0 += slab[o]! * query[j]!;
    acc1 += slab[o + 1]! * query[j + 1]!;
    acc2 += slab[o + 2]! * query[j + 2]!;
    acc3 += slab[o + 3]! * query[j + 3]!;
  }
  let sum = acc0 + acc1 + acc2 + acc3;
  for (; j < dims; j += 1) {
    sum += slab[offset + j]! * query[j]!;
  }
  return sum;
}

/**
 * Min-heap of size <= k storing (index, score). The root is the WORST entry
 * in the current top-k set so worse candidates are rejected in O(1).
 */
class TopKHeap {
  readonly indices: Int32Array;
  readonly scores: Float64Array;
  size = 0;

  constructor(private readonly capacity: number) {
    this.indices = new Int32Array(capacity);
    this.scores = new Float64Array(capacity);
  }

  push(index: number, score: number, docIds: readonly string[], chunkIndices: Int32Array): void {
    if (this.capacity === 0) return;
    if (this.size < this.capacity) {
      let pos = this.size++;
      this.indices[pos] = index;
      this.scores[pos] = score;
      this.siftUp(pos, docIds, chunkIndices);
      return;
    }
    if (!this.isBetter(index, score, this.indices[0]!, this.scores[0]!, docIds, chunkIndices)) {
      return;
    }
    this.indices[0] = index;
    this.scores[0] = score;
    this.siftDown(0, docIds, chunkIndices);
  }

  /** Returns true iff candidate A should rank ABOVE candidate B. */
  private isBetter(
    idxA: number,
    scoreA: number,
    idxB: number,
    scoreB: number,
    docIds: readonly string[],
    chunkIndices: Int32Array,
  ): boolean {
    if (scoreA !== scoreB) return scoreA > scoreB;
    const cmp = compareDocIdAsc(docIds[idxA]!, docIds[idxB]!);
    if (cmp !== 0) return cmp < 0;
    return chunkIndices[idxA]! < chunkIndices[idxB]!;
  }

  private siftUp(pos: number, docIds: readonly string[], chunkIndices: Int32Array): void {
    while (pos > 0) {
      const parent = (pos - 1) >> 1;
      // Min-heap stores the WORST element at root: parent must be worse than child.
      if (this.isBetter(this.indices[parent]!, this.scores[parent]!, this.indices[pos]!, this.scores[pos]!, docIds, chunkIndices)) {
        const tmpIdx = this.indices[parent]!;
        const tmpScore = this.scores[parent]!;
        this.indices[parent] = this.indices[pos]!;
        this.scores[parent] = this.scores[pos]!;
        this.indices[pos] = tmpIdx;
        this.scores[pos] = tmpScore;
        pos = parent;
      } else {
        break;
      }
    }
  }

  private siftDown(pos: number, docIds: readonly string[], chunkIndices: Int32Array): void {
    const n = this.size;
    for (;;) {
      let worst = pos;
      const left = (pos << 1) + 1;
      const right = left + 1;
      if (
        left < n &&
        this.isBetter(this.indices[worst]!, this.scores[worst]!, this.indices[left]!, this.scores[left]!, docIds, chunkIndices)
      ) {
        worst = left;
      }
      if (
        right < n &&
        this.isBetter(this.indices[worst]!, this.scores[worst]!, this.indices[right]!, this.scores[right]!, docIds, chunkIndices)
      ) {
        worst = right;
      }
      if (worst === pos) break;
      const tmpIdx = this.indices[pos]!;
      const tmpScore = this.scores[pos]!;
      this.indices[pos] = this.indices[worst]!;
      this.scores[pos] = this.scores[worst]!;
      this.indices[worst] = tmpIdx;
      this.scores[worst] = tmpScore;
      pos = worst;
    }
  }
}

export class NormalizedVectorSlab {
  readonly count: number;
  readonly dims: number;
  readonly spaceId: string;
  readonly generation: number;
  readonly chunkIds: readonly string[];
  readonly docIds: readonly string[];
  readonly chunkIndices: Int32Array;
  readonly sensitivities: Int8Array;
  readonly kindBits: Uint8Array;
  readonly occurredAtMs: Float64Array;
  readonly vectors: Float32Array;
  readonly zeroNorm: Uint8Array;
  readonly quantized: Int8Array | null;
  readonly quantizedScales: Float32Array | null;
  private readonly quantizeThreshold: number;

  private constructor(init: {
    count: number;
    dims: number;
    spaceId: string;
    generation: number;
    chunkIds: string[];
    docIds: string[];
    chunkIndices: Int32Array;
    sensitivities: Int8Array;
    kindBits: Uint8Array;
    occurredAtMs: Float64Array;
    vectors: Float32Array;
    zeroNorm: Uint8Array;
    quantized: Int8Array | null;
    quantizedScales: Float32Array | null;
    quantizeThreshold: number;
  }) {
    this.count = init.count;
    this.dims = init.dims;
    this.spaceId = init.spaceId;
    this.generation = init.generation;
    this.chunkIds = init.chunkIds;
    this.docIds = init.docIds;
    this.chunkIndices = init.chunkIndices;
    this.sensitivities = init.sensitivities;
    this.kindBits = init.kindBits;
    this.occurredAtMs = init.occurredAtMs;
    this.vectors = init.vectors;
    this.zeroNorm = init.zeroNorm;
    this.quantized = init.quantized;
    this.quantizedScales = init.quantizedScales;
    this.quantizeThreshold = init.quantizeThreshold;
  }

  static build(
    entries: readonly VectorSlabEntry[],
    spaceId: string,
    dims: number,
    generation: number,
    options: { readonly quantizeThreshold?: number } = {},
  ): NormalizedVectorSlab {
    const count = entries.length;
    const quantizeThreshold = options.quantizeThreshold ?? INT8_PREFILTER_THRESHOLD;
    const chunkIds = new Array<string>(count);
    const docIds = new Array<string>(count);
    const chunkIndices = new Int32Array(count);
    const sensitivities = new Int8Array(count);
    const kindBits = new Uint8Array(count);
    const occurredAtMs = new Float64Array(count);
    const vectors = new Float32Array(count * dims);
    const zeroNorm = new Uint8Array(count);
    const useQuantized = count > quantizeThreshold;
    const quantized = useQuantized ? new Int8Array(count * dims) : null;
    const quantizedScales = useQuantized ? new Float32Array(count) : null;

    for (let i = 0; i < count; i += 1) {
      const entry = entries[i]!;
      chunkIds[i] = entry.chunk_id;
      docIds[i] = entry.doc_id;
      chunkIndices[i] = entry.chunk_index;
      sensitivities[i] = entry.sensitivity;
      kindBits[i] = KIND_BIT[entry.kind];
      occurredAtMs[i] = entry.occurred_at_ms;
      const offset = i * dims;
      const isZero = l2NormalizeInto(entry.vector, vectors, offset, dims);
      zeroNorm[i] = isZero ? 1 : 0;
      if (quantized !== null && quantizedScales !== null) {
        quantizedScales[i] = isZero ? 0 : quantizeNormalizedInto(vectors, offset, quantized, offset, dims);
      }
    }

    return new NormalizedVectorSlab({
      count,
      dims,
      spaceId,
      generation,
      chunkIds,
      docIds,
      chunkIndices,
      sensitivities,
      kindBits,
      occurredAtMs,
      vectors,
      zeroNorm,
      quantized,
      quantizedScales,
      quantizeThreshold,
    });
  }

  /** Zero sensitive floats on disposal/purge so erased vectors do not linger in RAM. */
  zeroOut(): void {
    this.vectors.fill(0);
    this.quantized?.fill(0);
    this.quantizedScales?.fill(0);
  }

  /**
   * Search the normalized vector slab with pre-scoring scope filtering.
   * Uses Int8 quantized pre-filtering automatically when count > quantizeThreshold.
   */
  search(
    rawQuery: Float32Array,
    filter: VectorSearchFilter,
    limit: number,
  ): VectorSearchResult {
    const n = this.count;
    const dims = this.dims;
    if (n === 0 || limit <= 0 || rawQuery.length !== dims) {
      return { hits: [], evaluated: 0, usedInt8Prefilter: false };
    }

    const queryNorm = new Float32Array(dims);
    const queryIsZero = l2NormalizeInto(rawQuery, queryNorm, 0, dims);

    const { ceiling, kindMask, sinceMs, untilMs, allowedDocIds } = filter;
    const hasSince = sinceMs !== null;
    const hasUntil = untilMs !== null;
    const hasAllowed = allowedDocIds !== null;
    const sens = this.sensitivities;
    const kinds = this.kindBits;
    const times = this.occurredAtMs;
    const docs = this.docIds;
    const chunks = this.chunkIndices;
    const zeros = this.zeroNorm;
    const vecs = this.vectors;

    const usePrefilter =
      !queryIsZero &&
      this.quantized !== null &&
      this.quantizedScales !== null &&
      n > this.quantizeThreshold;

    let evaluated = 0;

    if (usePrefilter) {
      const q8 = new Int8Array(dims);
      const qScale = quantizeNormalizedInto(queryNorm, 0, q8, 0, dims);
      const shortlistCap = Math.min(n, Math.max(limit * INT8_SHORTLIST_MULTIPLIER, INT8_SHORTLIST_FLOOR));
      const shortlist = new TopKHeap(shortlistCap);
      const qSlab = this.quantized!;
      const qScales = this.quantizedScales!;

      for (let i = 0; i < n; i += 1) {
        const s = sens[i]!;
        if (s < 0 || s > ceiling) continue;
        if ((kinds[i]! & kindMask) === 0) continue;
        if (hasSince || hasUntil) {
          const t = times[i]!;
          if (Number.isNaN(t)) continue;
          if (hasSince && t < sinceMs) continue;
          if (hasUntil && t >= untilMs) continue;
        }
        if (hasAllowed && !allowedDocIds.has(docs[i]!)) continue;
        evaluated += 1;
        const approx = zeros[i] === 1 ? 0 : dotInt8(qSlab, i * dims, q8, dims) * qScales[i]! * qScale;
        shortlist.push(i, approx, docs, chunks);
      }

      const exactHeap = new TopKHeap(Math.min(limit, shortlist.size));
      for (let k = 0; k < shortlist.size; k += 1) {
        const i = shortlist.indices[k]!;
        const score = zeros[i] === 1 ? 0 : dotFloat32(vecs, i * dims, queryNorm, dims);
        exactHeap.push(i, score, docs, chunks);
      }
      return {
        hits: this.drainSorted(exactHeap),
        evaluated,
        usedInt8Prefilter: true,
      };
    }

    const heap = new TopKHeap(Math.min(limit, n));
    for (let i = 0; i < n; i += 1) {
      const s = sens[i]!;
      if (s < 0 || s > ceiling) continue;
      if ((kinds[i]! & kindMask) === 0) continue;
      if (hasSince || hasUntil) {
        const t = times[i]!;
        if (Number.isNaN(t)) continue;
        if (hasSince && t < sinceMs) continue;
        if (hasUntil && t >= untilMs) continue;
      }
      if (hasAllowed && !allowedDocIds.has(docs[i]!)) continue;
      evaluated += 1;
      const score = queryIsZero || zeros[i] === 1 ? 0 : dotFloat32(vecs, i * dims, queryNorm, dims);
      heap.push(i, score, docs, chunks);
    }

    return {
      hits: this.drainSorted(heap),
      evaluated,
      usedInt8Prefilter: false,
    };
  }

  private drainSorted(heap: TopKHeap): VectorSearchHit[] {
    const out = new Array<VectorSearchHit>(heap.size);
    for (let i = 0; i < heap.size; i += 1) {
      const idx = heap.indices[i]!;
      out[i] = {
        index: idx,
        chunk_id: this.chunkIds[idx]!,
        doc_id: this.docIds[idx]!,
        chunk_index: this.chunkIndices[idx]!,
        score: heap.scores[i]!,
      };
    }
    out.sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      const cmp = compareDocIdAsc(left.doc_id, right.doc_id);
      if (cmp !== 0) return cmp;
      return left.chunk_index - right.chunk_index;
    });
    return out;
  }
}
