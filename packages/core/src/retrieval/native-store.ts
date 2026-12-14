/**
 * Native zero-WASM SQLite storage engine for hybrid retrieval.
 *
 * Combines bun:sqlite (WAL, foreign_keys=ON, secure_delete=ON, temp_store=FILE),
 * rowid-aligned FTS5 + B-tree title trigrams, pre-computed document-scope/v1 hashes,
 * NormalizedVectorSlab + streaming CompactInt8Slab for large corpora,
 * indexed active vectors with a displaced-content cache, and cached CSR PPR graph transitions.
 */

import { Database } from "bun:sqlite";
import { manageDatabaseLifetime } from "../ledger/lifetime";
import {
  discardStaleCapacity, incompatibleEmbedding, initializeCapacity, nativeHealthCounts, remainingCapacity, validEmbeddingShape,
} from "./native-capacity";
import type { Statement } from "bun:sqlite";
import { chmodSync, existsSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { SENSITIVITY_ORDER } from "../agents/types";
import type { Sensitivity } from "../agents/types";
import type { EmbeddingSpace } from "../contracts/embedding";
import { PortError } from "../contracts/ports";
import type {
  RetrievalDoc,
  RetrievalDocKind,
  RetrievalDocumentScope,
  RetrievalQuery,
} from "../contracts/retrieval";
import { toFtsQuery } from "../search/query";
import { sha256Hex } from "../util/hash";
import {
  chunkContentHash,
  chunkDocumentDeterministic,
  decodeFloat32Blob,
  encodeFloat32Blob,
} from "./chunker";
import type { ChunkMode } from "./chunker";
import { compareDocIdAsc } from "./fusion";
import { buildSparseTransition } from "./ppr";
import type { SparseTransition } from "./ppr";
import { KIND_BIT, NormalizedVectorSlab, l2NormalizeInto } from "./vector-index";
import type { VectorSearchFilter, VectorSlabEntry } from "./vector-index";
import { parseIndexedAttachmentMarkers, type AttachmentModality } from "./attachments";

export const NATIVE_RETRIEVAL_STORE_REL = "store/retrieval.db";
export const TRIGRAM_SIMILARITY_THRESHOLD = 0.2;
const LOOKUP_CHUNK = 500;
const PAGE_STREAM_SIZE = 1_000;
// A slot keeps at least 128 spills. Rotate only between upsert transactions
// so even an edit larger than a slot can be undone in one subsequent batch.
const UNDO_SPILLS = 128;
type UndoWindow = { slot: 0 | 1; spills: number; space: string };

export const COMPLETED_PREFIX_SQL = `SELECT coalesce(
      (SELECT chunk_index FROM retrieval_chunks INDEXED BY retrieval_chunks_pending
        WHERE doc_id=? AND embedding IS NULL ORDER BY chunk_index LIMIT 1),
      (SELECT chunk_index+1 FROM retrieval_chunks WHERE doc_id=? ORDER BY chunk_index DESC LIMIT 1),
      0) AS prefix`;

/** Above 32 MiB of Float32 vectors (~21.8k chunks at 384d), keep Int8-only slab in RAM and re-rank shortlist from SQLite. */
const DEFAULT_COMPACT_SLAB_BYTES = 32 * 1024 * 1024;
const COMPACT_SHORTLIST_MULTIPLIER = 8;
const COMPACT_SHORTLIST_FLOOR = 512;

export interface NativeCandidateRow {
  readonly doc: RetrievalDoc;
  readonly score: number;
  readonly chunk_index?: number;
  readonly body?: string;
  readonly vector?: Float32Array;
}

export interface NativePendingRow {
  readonly chunk_id: string;
  readonly doc_id: string;
  readonly title: string;
  readonly body: string;
  readonly chunk_index: number;
  readonly revision: string;
  readonly content_hash: string;
}

export interface NativeStoredEdge {
  readonly from: string;
  readonly to: string;
  readonly type: string;
  readonly weight: number;
  readonly valid_from: string | null;
  readonly valid_to: string | null;
  readonly provenance: readonly string[];
}

export interface IncomingPageRow {
  readonly doc_id: string;
  readonly doc: string;
  readonly needs_vectors: number;
  readonly layout: string | null;
}

export interface IncomingDocument {
  readonly chunkCount?: number;
  readonly doc_id: string;
  readonly doc: string;
  readonly layout?: string;
}

/** A custom tokenizer can change behavior without changing its name.
 * Compare the exact ordered text boundaries, not just the chunk count. */
export function chunkLayoutDigest(texts: readonly string[]): string {
  // A long overlap can expand even a small input beyond the runtime's
  // maximum string length. Keep the exact canonical array bytes.
  const hash = new Bun.CryptoHasher("sha256").update("[");
  let first = true;
  for (const text of texts) {
    if (!first) hash.update(",");
    first = false;
    hash.update(JSON.stringify(text));
  }
  return hash.update("]").digest("hex");
}

export interface NativeCorpusSize {
  text_bytes: number;
  payload_bytes: number;
  documents: number;
  chunks: number;
  links: number;
}

export interface NativeHealthCounts {
  readonly documents: number;
  readonly text_bytes: number;
  readonly backlog_depth: number;
  readonly phantoms: number;
}

export interface PrecomputedChunk {
  readonly chunk_id: string;
  readonly index: number;
  readonly text: string;
  readonly content_hash: string;
}

type ChunkPosition = Pick<PrecomputedChunk, "chunk_id" | "index" | "text">;
type ActiveChunk = {
  chunk_id: string; chunk_index: number; body: string; content_hash: string; complete: number | null;
};

function finiteEmbedding(blob: Uint8Array, dims: number): boolean {
  if (blob.byteLength !== dims * Float32Array.BYTES_PER_ELEMENT) return false;
  const values = blob.byteOffset % Float32Array.BYTES_PER_ELEMENT === 0
    ? new Float32Array(blob.buffer, blob.byteOffset, dims) : decodeFloat32Blob(blob, dims);
  for (let i = 0; i < values.length; i++) if (!Number.isFinite(values[i])) return false;
  return true;
}

export interface RebuildChunkSet {
  readonly doc_id: string;
  readonly title: string;
  readonly chunks: readonly ChunkPosition[];
}

export interface NativeChunkingParams {
  readonly tokens: number;
  readonly overlap: number;
  readonly mode?: ChunkMode;
  readonly countTokens?: (text: string) => number;
  readonly precomputed?: readonly PrecomputedChunk[];
}

export interface SqlQueryRows<T = Record<string, unknown>> {
  readonly rows: T[];
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY);
CREATE TABLE IF NOT EXISTS retrieval_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS retrieval_docs (
  doc_id TEXT PRIMARY KEY, doc TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
  title_sha256 TEXT NOT NULL, text_sha256 TEXT NOT NULL, metadata_canonical TEXT NOT NULL,
  sensitivity INTEGER CHECK(sensitivity IS NULL OR sensitivity BETWEEN 0 AND 2),
  kind TEXT NOT NULL, subjects TEXT NOT NULL, provenance TEXT NOT NULL,
  occurred_at TEXT, occurred_at_ms REAL, updated_at TEXT
);
CREATE VIRTUAL TABLE IF NOT EXISTS retrieval_fts USING fts5(
  doc_id UNINDEXED, title, body, tokenize = 'unicode61 remove_diacritics 2'
);
CREATE TABLE IF NOT EXISTS retrieval_title_trigrams (
  trigram TEXT NOT NULL,
  doc_id TEXT NOT NULL REFERENCES retrieval_docs(doc_id) ON DELETE CASCADE,
  PRIMARY KEY (trigram, doc_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS retrieval_doc_subjects (
  subject TEXT NOT NULL,
  doc_id TEXT NOT NULL REFERENCES retrieval_docs(doc_id) ON DELETE CASCADE,
  PRIMARY KEY (subject, doc_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS retrieval_doc_provenance (
  prov TEXT NOT NULL,
  doc_id TEXT NOT NULL REFERENCES retrieval_docs(doc_id) ON DELETE CASCADE,
  PRIMARY KEY (prov, doc_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS retrieval_doc_attachments (
  doc_id TEXT NOT NULL REFERENCES retrieval_docs(doc_id) ON DELETE CASCADE,
  modality TEXT NOT NULL,
  media_type TEXT NOT NULL,
  filename TEXT NOT NULL,
  PRIMARY KEY (doc_id, modality, media_type, filename)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS retrieval_chunks (
  chunk_id TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL REFERENCES retrieval_docs(doc_id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL, body TEXT NOT NULL, content_hash TEXT NOT NULL,
  revision TEXT NOT NULL, embedding BLOB, dims INTEGER, space TEXT, embedded_at TEXT,
  UNIQUE(doc_id, chunk_index)
);
CREATE TABLE IF NOT EXISTS chunk_embedding_cache (
  space TEXT NOT NULL, content_hash TEXT NOT NULL, dims INTEGER NOT NULL,
  embedding BLOB NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (space, content_hash)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS entity_edges (
  source TEXT NOT NULL REFERENCES retrieval_docs(doc_id) ON DELETE CASCADE,
  target TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (source, target)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS rebuild_docs (doc_id TEXT PRIMARY KEY, doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS rebuild_doc_provenance (
  prov TEXT NOT NULL,
  doc_id TEXT NOT NULL REFERENCES rebuild_docs(doc_id) ON DELETE CASCADE,
  PRIMARY KEY (prov, doc_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS rebuild_vectors (
  chunk_id TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL REFERENCES rebuild_docs(doc_id) ON DELETE CASCADE,
  embedding BLOB NOT NULL, dims INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS retrieval_docs_scope ON retrieval_docs(sensitivity, kind, occurred_at_ms, updated_at);
CREATE INDEX IF NOT EXISTS retrieval_docs_updated_at ON retrieval_docs(updated_at DESC, doc_id);
CREATE INDEX IF NOT EXISTS retrieval_title_trigrams_doc ON retrieval_title_trigrams(doc_id);
CREATE INDEX IF NOT EXISTS retrieval_doc_subjects_doc ON retrieval_doc_subjects(doc_id);
CREATE INDEX IF NOT EXISTS retrieval_doc_provenance_doc ON retrieval_doc_provenance(doc_id);
CREATE INDEX IF NOT EXISTS retrieval_doc_attachments_modality ON retrieval_doc_attachments(modality, doc_id);
CREATE INDEX IF NOT EXISTS retrieval_doc_attachments_media ON retrieval_doc_attachments(media_type, doc_id);
CREATE INDEX IF NOT EXISTS retrieval_chunks_pending ON retrieval_chunks(doc_id, chunk_index) WHERE embedding IS NULL;
CREATE INDEX IF NOT EXISTS retrieval_chunks_space ON retrieval_chunks(space, doc_id) WHERE embedding IS NOT NULL;
CREATE INDEX IF NOT EXISTS retrieval_chunks_content_hash ON retrieval_chunks(space, content_hash) WHERE embedding IS NOT NULL;
CREATE INDEX IF NOT EXISTS entity_edges_target ON entity_edges(target);
CREATE INDEX IF NOT EXISTS rebuild_doc_provenance_doc ON rebuild_doc_provenance(doc_id);
CREATE INDEX IF NOT EXISTS rebuild_vectors_doc ON rebuild_vectors(doc_id);
CREATE TEMP TABLE IF NOT EXISTS undo_publication (id INTEGER PRIMARY KEY, version INTEGER NOT NULL);
CREATE TEMP TRIGGER IF NOT EXISTS invalidate_legacy_insert AFTER INSERT ON main.chunk_embedding_cache
WHEN NEW.content_hash NOT GLOB 'u[01]:*' BEGIN
  DELETE FROM undo_publication;
END;
-- Old writers duplicated active vectors under a bare hex hash. Retire
-- those duplicates by key as their active rows leave, including cascades.
CREATE TEMP TRIGGER IF NOT EXISTS retire_legacy_vector AFTER DELETE ON main.retrieval_chunks
WHEN OLD.space IS NOT NULL BEGIN
  DELETE FROM chunk_embedding_cache WHERE space = OLD.space AND content_hash = OLD.content_hash;
END;
`;

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).sort(compareDocIdAsc);
    let out = "{";
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i]!;
      if (i > 0) out += ",";
      out += `${JSON.stringify(k)}:${canonicalJson(rec[k])}`;
    }
    return out + "}";
  }
  return JSON.stringify(value);
}

function isStandardDoc(doc: RetrievalDoc): boolean {
  return (
    Object.keys(doc).length === 11 &&
    doc.authority !== undefined && doc.doc_id !== undefined && doc.kind !== undefined &&
    doc.occurred_at !== undefined && doc.provenance !== undefined && doc.sensitivity !== undefined &&
    doc.subjects !== undefined && doc.taint !== undefined && doc.text !== undefined &&
    doc.title !== undefined && doc.updated_at !== undefined
  );
}

function isStandardDocMetadata(meta: RetrievalDocumentScope["metadata"]): boolean {
  return (
    Object.keys(meta).length === 9 &&
    meta.authority !== undefined && meta.doc_id !== undefined && meta.kind !== undefined &&
    meta.occurred_at !== undefined && meta.provenance !== undefined && meta.sensitivity !== undefined &&
    meta.subjects !== undefined && meta.taint !== undefined && meta.updated_at !== undefined
  );
}

function formatStandardDocMetadata(meta: RetrievalDocumentScope["metadata"]): string {
  return (
    `{"authority":${JSON.stringify(meta.authority)},"doc_id":${JSON.stringify(meta.doc_id)},"kind":${JSON.stringify(meta.kind)},` +
    `"occurred_at":${JSON.stringify(meta.occurred_at)},"provenance":${JSON.stringify(meta.provenance)},` +
    `"sensitivity":${JSON.stringify(meta.sensitivity)},"subjects":${JSON.stringify(meta.subjects)},` +
    `"taint":${JSON.stringify(meta.taint)},"updated_at":${JSON.stringify(meta.updated_at)}}`
  );
}

function docMetadataCanonical(doc: RetrievalDoc): string {
  if (!isStandardDoc(doc)) {
    const { title: _t, text: _b, ...metadata } = doc;
    return canonicalJson(metadata);
  }
  return formatStandardDocMetadata(doc);
}

function scopeMetadataCanonical(meta: RetrievalDocumentScope["metadata"]): string {
  return isStandardDocMetadata(meta) ? formatStandardDocMetadata(meta) : canonicalJson(meta);
}

function canonicalRetrievalDoc(doc: RetrievalDoc): string {
  if (!isStandardDoc(doc)) return canonicalJson(doc);
  return (
    `{"authority":${JSON.stringify(doc.authority)},"doc_id":${JSON.stringify(doc.doc_id)},"kind":${JSON.stringify(doc.kind)},` +
    `"occurred_at":${JSON.stringify(doc.occurred_at)},"provenance":${JSON.stringify(doc.provenance)},` +
    `"sensitivity":${JSON.stringify(doc.sensitivity)},"subjects":${JSON.stringify(doc.subjects)},` +
    `"taint":${JSON.stringify(doc.taint)},"text":${JSON.stringify(doc.text)},"title":${JSON.stringify(doc.title)},` +
    `"updated_at":${JSON.stringify(doc.updated_at)}}`
  );
}

function parseInstantMs(iso: string | null | undefined): number {
  return iso === null || iso === undefined || iso.length === 0 ? Number.NaN : Date.parse(iso);
}

/** Extract unique pg_trgm-compatible 3-character word-padded trigrams. */
export function extractTrigrams(text: string): string[] {
  const len = text.length;
  if (len === 0) return [];
  let asciiOnly = true;
  for (let i = 0; i < len; i += 1) {
    if (text.charCodeAt(i) >= 128) { asciiOnly = false; break; }
  }
  const set = new Set<string>();
  const addWord = (word: string) => {
    const padded = `  ${word} `;
    for (let i = 0; i <= padded.length - 3; i += 1) set.add(padded.slice(i, i + 3));
  };
  if (asciiOnly) {
    const lower = text.toLowerCase();
    let start = -1;
    for (let i = 0; i <= len; i += 1) {
      const c = i < len ? lower.charCodeAt(i) : 0;
      const alnum = (c >= 48 && c <= 57) || (c >= 97 && c <= 122);
      if (alnum) { if (start === -1) start = i; }
      else if (start !== -1) { addWord(lower.slice(start, i)); start = -1; }
    }
    return [...set];
  }
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu);
  if (words !== null) for (const word of words) addWord(word);
  return [...set];
}

export function trigramSimilarity(left: readonly string[], right: readonly string[]): number {
  if (left.length === 0 || right.length === 0) return 0;
  const [small, large] = left.length <= right.length ? [left, right] : [right, left];
  const set = new Set(large);
  let shared = 0;
  for (const tri of small) if (set.has(tri)) shared += 1;
  const union = left.length + right.length - shared;
  return union === 0 ? 0 : shared / union;
}

const placeholders = (n: number): string => new Array<string>(n).fill("?").join(", ");
const uniqueStrings = (items: readonly string[]): readonly string[] => (items.length <= 1 ? items : [...new Set(items)]);

function chunkSlices<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function inListClause(col: string, items: readonly string[], bindings: (string | number)[]): string {
  if (items.length <= LOOKUP_CHUNK) {
    bindings.push(...items);
    return `${col} IN (${placeholders(items.length)})`;
  }
  bindings.push(JSON.stringify(items));
  return `${col} IN (SELECT value FROM json_each(?))`;
}

function makeSubjectEdge(doc: RetrievalDoc, target: string): NativeStoredEdge {
  return {
    from: doc.doc_id, to: target, type: "subject", weight: 1,
    valid_from: doc.occurred_at, valid_to: null, provenance: [...doc.provenance],
  };
}

function assertNotSymlink(path: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) {
      throw new PortError("config_invalid", "retrieval storage directory must not be a symlink", false);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function quantizeNormalizedInto(src: Float32Array, dst: Int8Array, dstOffset: number, dims: number): number {
  let maxAbs = 0;
  for (let i = 0; i < dims; i += 1) {
    const abs = Math.abs(src[i]!);
    if (abs > maxAbs) maxAbs = abs;
  }
  if (maxAbs === 0) { dst.fill(0, dstOffset, dstOffset + dims); return 0; }
  const invScale = 127.0 / maxAbs;
  for (let i = 0; i < dims; i += 1) dst[dstOffset + i] = Math.round(src[i]! * invScale);
  return maxAbs / 127.0;
}

function dotUnrolled(
  slab: Float32Array | Int8Array,
  offset: number,
  query: Float32Array | Int8Array,
  dims: number,
): number {
  let a0 = 0, a1 = 0, a2 = 0, a3 = 0, j = 0;
  const limit = dims - 3;
  for (; j < limit; j += 4) {
    const o = offset + j;
    a0 += slab[o]! * query[j]!;
    a1 += slab[o + 1]! * query[j + 1]!;
    a2 += slab[o + 2]! * query[j + 2]!;
    a3 += slab[o + 3]! * query[j + 3]!;
  }
  let sum = a0 + a1 + a2 + a3;
  for (; j < dims; j += 1) sum += slab[offset + j]! * query[j]!;
  return sum;
}

/**
 * Compact Int8-only vector slab for large corpora (> compactSlabBytes of Float32).
 * Streams SQLite BLOBs directly into Int8Array (4x smaller than Float32, zero
 * double-buffering) and re-ranks only the top-shortlist candidates from SQLite.
 */
class CompactInt8Slab {
  readonly chunkIds: string[];
  readonly docIds: string[];
  readonly chunkIndices: Int32Array;
  readonly sensitivities: Int8Array;
  readonly kindBits: Uint8Array;
  readonly occurredAtMs: Float64Array;
  readonly zeroNorm: Uint8Array;
  readonly quantized: Int8Array;
  readonly scales: Float32Array;
  count = 0;

  constructor(readonly spaceId: string, readonly dims: number, readonly generation: number, capacity: number) {
    this.chunkIds = new Array<string>(capacity);
    this.docIds = new Array<string>(capacity);
    this.chunkIndices = new Int32Array(capacity);
    this.sensitivities = new Int8Array(capacity);
    this.kindBits = new Uint8Array(capacity);
    this.occurredAtMs = new Float64Array(capacity);
    this.zeroNorm = new Uint8Array(capacity);
    this.quantized = new Int8Array(capacity * dims);
    this.scales = new Float32Array(capacity);
  }

  append(row: VectorRow, rawVec: Float32Array, normBuf: Float32Array): void {
    const i = this.count++;
    this.chunkIds[i] = row.chunk_id;
    this.docIds[i] = row.doc_id;
    this.chunkIndices[i] = row.chunk_index;
    this.sensitivities[i] = row.sensitivity === null ? -1 : row.sensitivity;
    this.kindBits[i] = KIND_BIT[row.kind];
    this.occurredAtMs[i] = row.occurred_at_ms === null ? Number.NaN : row.occurred_at_ms;
    const isZero = l2NormalizeInto(rawVec, normBuf, 0, this.dims);
    this.zeroNorm[i] = isZero ? 1 : 0;
    this.scales[i] = isZero ? 0 : quantizeNormalizedInto(normBuf, this.quantized, i * this.dims, this.dims);
  }

  zeroOut(): void {
    this.quantized.fill(0);
    this.scales.fill(0);
  }

  shortlist(
    queryNorm: Float32Array,
    queryIsZero: boolean,
    filter: VectorSearchFilter,
    limit: number,
  ): { readonly indices: number[]; readonly evaluated: number } {
    const n = this.count;
    const dims = this.dims;
    if (n === 0 || limit <= 0) return { indices: [], evaluated: 0 };

    const { ceiling, kindMask, sinceMs, untilMs, allowedDocIds } = filter;
    const hasTime = sinceMs !== null || untilMs !== null;
    const { sensitivities: sens, kindBits: kinds, occurredAtMs: times, docIds: docs, chunkIndices: chunks, zeroNorm: zeros } = this;

    const passes = (i: number): boolean => {
      const s = sens[i]!;
      if (s < 0 || s > ceiling || (kinds[i]! & kindMask) === 0) return false;
      if (hasTime) {
        const t = times[i]!;
        if (Number.isNaN(t) || (sinceMs !== null && t < sinceMs) || (untilMs !== null && t >= untilMs)) return false;
      }
      return allowedDocIds === null || allowedDocIds.has(docs[i]!);
    };

    if (queryIsZero) {
      const indices: number[] = [];
      let evaluated = 0;
      for (let i = 0; i < n; i += 1) {
        if (!passes(i)) continue;
        evaluated += 1;
        if (indices.length < limit) indices.push(i);
      }
      return { indices, evaluated };
    }

    const q8 = new Int8Array(dims);
    const qScale = quantizeNormalizedInto(queryNorm, q8, 0, dims);
    const cap = Math.min(n, Math.max(limit * COMPACT_SHORTLIST_MULTIPLIER, COMPACT_SHORTLIST_FLOOR));
    const heapIdx = new Int32Array(cap);
    const heapScore = new Float64Array(cap);
    let size = 0;

    const better = (iA: number, sA: number, iB: number, sB: number): boolean => {
      if (sA !== sB) return sA > sB;
      const cmp = compareDocIdAsc(docs[iA]!, docs[iB]!);
      return cmp !== 0 ? cmp < 0 : chunks[iA]! < chunks[iB]!;
    };
    const swap = (a: number, b: number) => {
      const ti = heapIdx[a]!, ts = heapScore[a]!;
      heapIdx[a] = heapIdx[b]!; heapScore[a] = heapScore[b]!;
      heapIdx[b] = ti; heapScore[b] = ts;
    };

    let evaluated = 0;
    for (let i = 0; i < n; i += 1) {
      if (!passes(i)) continue;
      evaluated += 1;
      const approx = zeros[i] === 1 ? 0 : dotUnrolled(this.quantized, i * dims, q8, dims) * this.scales[i]! * qScale;
      if (size < cap) {
        let pos = size++;
        heapIdx[pos] = i; heapScore[pos] = approx;
        while (pos > 0) {
          const parent = (pos - 1) >> 1;
          if (!better(heapIdx[parent]!, heapScore[parent]!, heapIdx[pos]!, heapScore[pos]!)) break;
          swap(parent, pos);
          pos = parent;
        }
      } else if (better(i, approx, heapIdx[0]!, heapScore[0]!)) {
        heapIdx[0] = i; heapScore[0] = approx;
        for (let pos = 0; ; ) {
          let worst = pos;
          const left = (pos << 1) + 1;
          const right = left + 1;
          if (left < size && better(heapIdx[worst]!, heapScore[worst]!, heapIdx[left]!, heapScore[left]!)) worst = left;
          if (right < size && better(heapIdx[worst]!, heapScore[worst]!, heapIdx[right]!, heapScore[right]!)) worst = right;
          if (worst === pos) break;
          swap(pos, worst);
          pos = worst;
        }
      }
    }
    return { indices: Array.from(heapIdx.subarray(0, size)), evaluated };
  }
}

type VectorRow = {
  chunk_id: string;
  doc_id: string;
  chunk_index: number;
  embedding: Uint8Array;
  dims: number | null;
  sensitivity: number | null;
  kind: RetrievalDocKind;
  occurred_at_ms: number | null;
};
type DocRow = { doc: string };

export class NativeRetrievalDb {
  readonly db: Database;
  readonly dbPath: string;
  readonly migratedFromPglite: boolean;
  private closed = false;
  private editing: UndoWindow | undefined;
  private snapshotVersion: number | null = null;
  private vectorGeneration = 1;
  private graphGeneration = 1;
  private vectorSlab: NormalizedVectorSlab | null = null;
  private compactSlab: CompactInt8Slab | null = null;
  private graphCache = new Map<string, { generation: number; matrix: SparseTransition; edgeCount: number }>();
  private readonly quantizeThreshold: number;
  private readonly compactSlabBytes: number;

  constructor(
    readonly dataDir: string,
    options: { readonly quantizeThreshold?: number; readonly compactSlabBytes?: number } = {},
  ) {
    this.quantizeThreshold = options.quantizeThreshold ?? 10_000;
    this.compactSlabBytes = options.compactSlabBytes ?? DEFAULT_COMPACT_SLAB_BYTES;
    const storeDir = join(dataDir, "store");
    this.dbPath = join(dataDir, NATIVE_RETRIEVAL_STORE_REL);
    const legacyPgData = join(storeDir, "pgdata");

    assertNotSymlink(dataDir);
    assertNotSymlink(storeDir);
    assertNotSymlink(this.dbPath);
    assertNotSymlink(legacyPgData);

    mkdirSync(storeDir, { recursive: true, mode: 0o700 });

    let migrated = false;
    if (existsSync(legacyPgData) && !existsSync(this.dbPath) && lstatSync(legacyPgData).isDirectory()) {
      rmSync(legacyPgData, { recursive: true, force: true });
      migrated = true;
    }
    this.migratedFromPglite = migrated;

    // The ledger's bounded owner also retires early iterators and finalizes
    // statements outside Bun's query cache before releasing the WAL.
    this.db = manageDatabaseLifetime(new Database(this.dbPath));
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 0;
        PRAGMA journal_mode = WAL;
        PRAGMA journal_size_limit = 8388608;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;
        PRAGMA secure_delete = ON;
        PRAGMA temp_store = FILE;
        PRAGMA cache_size = -16384;
      `);
      chmodSync(this.dbPath, 0o600);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  initialize(): void {
    const versionTable = this.db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
      .get();
    if (versionTable !== null) {
      const versions = this.db.query<{ version: number }, []>("SELECT version FROM schema_migrations").all();
      if (versions.some((row) => row.version !== 1 && row.version !== 2 && row.version !== 3)) {
        throw new PortError("config_invalid", "unsupported retrieval SQL schema version", false);
      }
    }
    this.db.exec(SCHEMA_SQL);
    initializeCapacity(this.db);
    this.db.transaction(() => {
      this.db.exec("INSERT OR IGNORE INTO schema_migrations(version) VALUES (1), (2), (3)");
      this.setMeta("schema", 3);
      // Older writers saved the last success even beyond a missing chunk.
      const saved = this.meta("checkpoint") as { doc_id: string; space: string; chunk_index: number } | null;
      if (saved !== null) {
        const active = this.meta("space") as EmbeddingSpace | null;
        const prefix = typeof saved.doc_id === "string" && active !== null && active.id === saved.space
          ? (this.stmt(COMPLETED_PREFIX_SQL).get(saved.doc_id, saved.doc_id) as { prefix: number }).prefix : 0;
        if (prefix === 0 || prefix !== saved.chunk_index) {
          this.setMeta("checkpoint", prefix ? { doc_id: saved.doc_id, space: saved.space, chunk_index: prefix } : null);
        }
      }
    }).immediate();

    const legacy = ["docs.json", "graph.json"].some((name) => existsSync(join(this.dataDir, "store", name)));
    if (legacy && this.meta("rebuilt") === null) this.setMeta("migration_required", true);
  }

  private stmt(sql: string): Statement { return this.db.query(sql); }

  private disposeSlabs(): void {
    if (this.vectorSlab !== null) { this.vectorSlab.zeroOut(); this.vectorSlab = null; }
    if (this.compactSlab !== null) { this.compactSlab.zeroOut(); this.compactSlab = null; }
  }

  private resetAllCaches(): void {
    this.invalidateVectorSlab();
    this.invalidateGraphCache();
  }

  invalidateSpaceCache(): void { this.db.exec("DELETE FROM temp.capacity_space"); }

  private observeSnapshot(): number {
    const current = this.db.query<{ data_version: number }, []>("PRAGMA main.data_version").get()!.data_version;
    if (this.snapshotVersion !== null && this.snapshotVersion !== current) this.resetAllCaches();
    this.snapshotVersion = current;
    return current;
  }
  invalidateVectorSlab(): void { this.vectorGeneration += 1; this.disposeSlabs(); }
  invalidateGraphCache(): void { this.graphGeneration += 1; if (this.graphCache.size > 0) this.graphCache.clear(); }

  queryRows<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): SqlQueryRows<T> {
    const trimmed = sql.trimStart();
    const returnsRows = /^(?:SELECT|WITH|PRAGMA|EXPLAIN)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed);
    const statement = this.db.query(sql);
    if (returnsRows) return { rows: statement.all(...(params as never[])) as T[] };
    statement.run(...(params as never[]));
    return { rows: [] };
  }

  execSql(sql: string): void {
    this.db.exec(sql);
    if (/^\s*ROLLBACK\b/i.test(sql)) this.resetAllCaches();
  }

  beginImmediate(): void { this.db.exec("BEGIN IMMEDIATE"); this.editing = undefined; }
  commit(): void { this.db.exec("COMMIT"); }
  rollback(): void {
    try { this.db.exec("ROLLBACK"); } finally { this.resetAllCaches(); }
  }
  transaction<T>(fn: () => T): T {
    this.editing = undefined;
    try { return this.db.transaction(fn).immediate(); }
    catch (error) { this.resetAllCaches(); throw error; }
  }

  meta(key: string): unknown {
    const row = this.stmt("SELECT value FROM retrieval_meta WHERE key = ?").get(key) as { value: string } | null;
    return row === null ? null : (JSON.parse(row.value) as unknown);
  }

  setMeta(key: string, value: unknown): void {
    if (key === "space") { this.invalidateVectorSlab(); }
    this.stmt("INSERT INTO retrieval_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, JSON.stringify(value));
  }

  deleteMetaKeys(keys: readonly string[]): void {
    if (keys.length === 0) return;
    if (keys.includes("space")) { this.invalidateVectorSlab(); }
    const del = this.stmt("DELETE FROM retrieval_meta WHERE key = ?");
    for (const key of keys) del.run(key);
  }

  getDoc(docId: string): RetrievalDoc | null {
    const row = this.stmt("SELECT doc FROM retrieval_docs WHERE doc_id = ?").get(docId) as DocRow | null;
    return row === null ? null : (JSON.parse(row.doc) as RetrievalDoc);
  }

  hasDoc(docId: string): boolean {
    return this.stmt("SELECT 1 FROM retrieval_docs WHERE doc_id = ?").get(docId) !== null;
  }

  prepareIncomingRebuildTable(): number {
    this.db.exec(`
      CREATE TEMP TABLE IF NOT EXISTS incoming_rebuild_docs (
        doc_id TEXT PRIMARY KEY, doc TEXT, needs_vectors INTEGER NOT NULL, layout TEXT, chunk_count INTEGER NOT NULL
      ) WITHOUT ROWID
    `);
    this.stmt("DELETE FROM incoming_rebuild_docs").run();
    const version = this.db.query<{ data_version: number }, []>("PRAGMA main.data_version").get()!.data_version;
    discardStaleCapacity(this.db, version);
    return version;
  }

  dropIncomingRebuildTable(): void {
    this.db.exec("DROP TABLE IF EXISTS incoming_rebuild_docs");
  }

  /** These lookups are part of the serving and erasure contracts. Compare
   * membership in both directions. Cardinality alone can miss a replacement. */
  private currentMemberships(doc: RetrievalDoc): boolean {
    const subjects = new Set(doc.subjects);
    const provenance = new Set(doc.provenance);
    const rows = this.stmt(
      "SELECT subject FROM retrieval_doc_subjects WHERE doc_id = ? LIMIT ?",
    ).all(doc.doc_id, subjects.size + 1) as Array<{ subject: string }>;
    if (rows.length !== subjects.size || rows.some(row => !subjects.has(row.subject))) return false;
    const refs = this.stmt(
      "SELECT prov FROM retrieval_doc_provenance WHERE doc_id = ? LIMIT ?",
    ).all(doc.doc_id, provenance.size + 1) as Array<{ prov: string }>;
    if (refs.length !== provenance.size || refs.some(row => !provenance.has(row.prov))) return false;
    const edges = this.stmt(
      "SELECT target, payload FROM entity_edges WHERE source = ? LIMIT ?",
    ).all(doc.doc_id, subjects.size + 1) as Array<{ target: string; payload: string }>;
    return edges.length === subjects.size && edges.every(row =>
      subjects.has(row.target) && row.payload === JSON.stringify(makeSubjectEdge(doc, row.target)));
  }

  private activeChunks(
    docId: string, space: Pick<EmbeddingSpace, "id" | "dims"> | null,
  ): ActiveChunk[] {
    // Lexical chunks must still be ready for a later embedding pass.
    if (space === null) {
      return this.stmt(`SELECT chunk_id, chunk_index, body, content_hash,
          (embedding IS NULL AND embedded_at IS NULL AND dims IS NULL AND space IS NULL) AS complete
          FROM retrieval_chunks WHERE doc_id = ? ORDER BY chunk_index`).all(docId) as ActiveChunk[];
    }
    const query = this.stmt(`SELECT chunk_id, chunk_index, body, content_hash, embedding,
         (dims = ? AND space = ? AND embedded_at IS NOT NULL AND typeof(embedding) = 'blob'
          AND length(embedding) = ?) AS complete
         FROM retrieval_chunks WHERE doc_id = ? ORDER BY chunk_index`);
    const args = [space.dims, space.id, space.dims * 4, docId] as const;
    // Length alone cannot disqualify NaN or infinity. Inspect one BLOB at
    // a time, keeping only the shape and text in the comparison buffer.
    const rows: ActiveChunk[] = [];
    for (const raw of query.iterate(...args)) {
      const { embedding, ...row } = raw as ActiveChunk & { embedding: Uint8Array | null };
      if (row.complete === 1 && (!embedding || !finiteEmbedding(embedding, space.dims))) row.complete = 0;
      rows.push(row);
    }
    return rows;
  }

  /** Used both when deciding what the model should see and when committing
   * the new generation. A different position, title or damaged row is a miss. */
  private stablePositions(rows: readonly ActiveChunk[], title: string, chunks: readonly ChunkPosition[]): Set<string> {
    const stable = new Set<string>();
    for (const row of rows) {
      const current = chunks[row.chunk_index];
      if (row.complete === 1 && current !== undefined && current.index === row.chunk_index &&
          current.chunk_id === row.chunk_id && current.text === row.body &&
          chunkContentHash(row.body, title) === row.content_hash) stable.add(row.chunk_id);
    }
    return stable;
  }

  retainedRebuildChunks(entries: readonly RebuildChunkSet[], space: EmbeddingSpace): Set<string> {
    const retained = new Set<string>();
    if (!this.matchesActiveSpace(space.id, space.dims, space)) return retained;
    const getTitle = this.stmt("SELECT title FROM retrieval_docs WHERE doc_id = ?");
    for (const entry of entries) {
      const prior = getTitle.get(entry.doc_id) as { title: string } | null;
      if (prior?.title !== entry.title) continue;
      const stable = this.stablePositions(this.activeChunks(entry.doc_id, space), entry.title, entry.chunks);
      for (const id of stable) retained.add(id);
    }
    return retained;
  }

  private searchMatches(rowid: number, doc: RetrievalDoc): boolean {
    // Match the exact FTS foreign identity as well as both searchable fields.
    if (this.stmt("SELECT 1 FROM retrieval_fts WHERE rowid=? AND doc_id=? AND title=? AND body=?")
        .get(rowid, doc.doc_id, doc.title, doc.text) === null) return false;
    const expected = new Set(extractTrigrams(doc.title));
    const actual = this.stmt("SELECT trigram FROM retrieval_title_trigrams WHERE doc_id=? LIMIT ?")
      .all(doc.doc_id, expected.size+1) as Array<{trigram:string}>;
    // The pair is a primary key, so exact cardinality and membership suffice.
    return actual.length === expected.size && actual.every(t => expected.has(t.trigram));
  }

  /** A byte match by itself is insufficient. Verify materialized labels and
   * the actual ordered chunks, including a tokenizer's current cuts. Never
   * transfer a vector back to the caller just to prove that it is present. */
  private compareActive(
    entry: IncomingDocument, space: Pick<EmbeddingSpace, "id" | "dims"> | null,
  ): "same" | "metadata" | "rewrite" {
    const row = this.stmt(`SELECT rowid, doc = ? AS exact, title, body, sensitivity, kind, occurred_at_ms,
                                 subjects, provenance, metadata_canonical, title_sha256, text_sha256, occurred_at, updated_at
                            FROM retrieval_docs WHERE doc_id = ?`).get(entry.doc, entry.doc_id) as {
      title_sha256: string; text_sha256: string; occurred_at: string | null; updated_at: string | null;
      rowid: number; exact: number; title: string; body: string; sensitivity: number | null; kind: string; occurred_at_ms: number | null;
      subjects: string; provenance: string; metadata_canonical: string;
    } | null;
    if (row === null) return "rewrite";
    const doc = JSON.parse(entry.doc) as RetrievalDoc;
    if (row.title !== doc.title || row.body !== doc.text) return "rewrite";
    const chunks = this.activeChunks(entry.doc_id, space);
    if (chunks.length === 0 || chunks.length !== entry.chunkCount || chunks.some((chunk, index) =>
      chunk.complete !== 1 || chunk.chunk_index !== index || chunk.chunk_id !== `${entry.doc_id}#${index}` ||
      chunk.content_hash !== chunkContentHash(chunk.body, row.title))) return "rewrite";
    if (entry.layout !== undefined && entry.layout !== chunkLayoutDigest(chunks.map(chunk => chunk.body))) return "rewrite";
    const instant = parseInstantMs(doc.occurred_at);
    if (!row.exact || row.sensitivity !== (doc.sensitivity === null ? null : SENSITIVITY_ORDER[doc.sensitivity]) ||
        row.kind !== doc.kind || row.occurred_at_ms !== (Number.isNaN(instant) ? null : instant) ||
        row.subjects !== JSON.stringify(doc.subjects) || row.provenance !== JSON.stringify(doc.provenance) ||
        row.occurred_at !== doc.occurred_at || row.updated_at !== doc.updated_at ||
        row.title_sha256 !== sha256Hex(doc.title) || row.text_sha256 !== sha256Hex(doc.text) ||
        row.metadata_canonical !== docMetadataCanonical(doc) || !this.currentMemberships(doc) ||
        !this.searchMatches(row.rowid,doc)) return "metadata";
    return "same";
  }

  /** Null doc is an exact, complete active record. It still participates in
   * the deletion set and the snapshot identity. The port owns the writer
   * lease and rechecks the SQLite generation before each publication. */
  stageIncomingRebuildBatch(
    entries: readonly (IncomingDocument | (Omit<IncomingDocument, "doc"> & {doc: null}))[],
    reuseSpace?: Pick<EmbeddingSpace, "id" | "dims"> | null,
  ): void {
    if (entries.length === 0) return;
    const stmt = this.stmt(
      `INSERT INTO incoming_rebuild_docs(doc_id, doc, needs_vectors, layout, chunk_count) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(doc_id) DO UPDATE SET doc = excluded.doc, needs_vectors = excluded.needs_vectors,
       layout = excluded.layout, chunk_count = excluded.chunk_count`,
    );
    const writeAll = () => {
      for (const entry of entries) {
        const action = entry.doc === null ? "same" : reuseSpace === undefined ? "rewrite" : this.compareActive(entry, reuseSpace);
        // A rewrite recuts chunks even when no embedding provider is bound.
        stmt.run(entry.doc_id, action === "same" ? null : entry.doc,
          action === "rewrite" ? 1 : 0, entry.layout ?? null, entry.chunkCount ?? 0);
      }
    };
    if (this.db.inTransaction) writeAll();
    else this.db.transaction(writeAll).deferred();
  }

  computeIncomingRebuildIdentity(chunkingId: string, snapshotId: string | null, space: EmbeddingSpace | null): string {
    const hasher = new Bun.CryptoHasher("sha256");
    // Retained documents never consume a staged vector. Excluding their
    // redundant layout keeps a resumed delta stable after a port restart.
    hasher.update(`{"format":"delta-v2","chunking":${canonicalJson(chunkingId)},"docs":[`);
    let first = true;
    const pageStmt = this.db.prepare<{
      doc_id: string; doc: string | null; retained: number; needs_vectors: number; layout: string | null;
    }, []>(
      `SELECT i.doc_id, CASE WHEN i.doc IS NULL THEN
          (SELECT d.doc FROM retrieval_docs d WHERE d.doc_id = i.doc_id) ELSE i.doc END AS doc,
         i.doc IS NULL AS retained, i.needs_vectors, CASE WHEN i.doc IS NOT NULL THEN i.layout END AS layout
         FROM incoming_rebuild_docs i ORDER BY i.doc_id ASC`,
    );
    try {
      for (const row of pageStmt.iterate()) {
        if (row.doc === null) throw new PortError("unavailable", "retrieval generation changed during rebuild", true);
        if (!first) hasher.update(",");
        first = false;
        // A sparse staging identity still commits to *all* incoming document
        // bytes and to which subset has vectors pending after interruption.
        hasher.update(`[${row.retained},${row.needs_vectors},${JSON.stringify(row.layout)},`);
        hasher.update(canonicalRetrievalDoc(JSON.parse(row.doc) as RetrievalDoc));
        hasher.update("]");
      }
    } finally { pageStmt.finalize(); }
    hasher.update(`],"snapshot_id":${canonicalJson(snapshotId)},"space":${canonicalJson(space)}}`);
    return hasher.digest("hex");
  }

  // A multi-statement exec can hide a non-final SQLite error. Each step
  // must succeed before recording the stage identity or publishing it.
  private resetRebuildRows(): void {
    this.stmt("DELETE FROM rebuild_vectors").run();
    this.stmt("DELETE FROM rebuild_doc_provenance").run();
    this.stmt("DELETE FROM rebuild_docs").run();
  }

  commitIncomingRebuildStagingIfChanged(identity: string): boolean {
    if (this.meta("rebuild_identity") === identity) return false;
    this.resetRebuildRows();
    this.stmt(`INSERT INTO rebuild_docs(doc_id, doc)
      SELECT doc_id, doc FROM incoming_rebuild_docs WHERE doc IS NOT NULL`).run();
    this.stmt(`INSERT OR IGNORE INTO rebuild_doc_provenance(prov, doc_id)
      SELECT j.value, i.doc_id FROM incoming_rebuild_docs i, json_each(i.doc, '$.provenance') j
      WHERE i.doc IS NOT NULL`).run();
    this.setMeta("rebuild_identity", identity);
    return true;
  }

  listDocsPage(afterDocId: string, limit: number): RetrievalDoc[] {
    const rows = this.stmt("SELECT doc FROM retrieval_docs WHERE doc_id > ? ORDER BY doc_id ASC LIMIT ?")
      .all(afterDocId, limit) as DocRow[];
    return rows.map((row) => JSON.parse(row.doc) as RetrievalDoc);
  }

  hasAnyDocs(): boolean { return this.stmt("SELECT 1 FROM retrieval_docs LIMIT 1").get() !== null; }
  hasAnyEmbeddedChunks(): boolean {
    return this.stmt("SELECT 1 FROM retrieval_chunks WHERE embedding IS NOT NULL LIMIT 1").get() !== null;
  }

  retainedSize(excludeIds: readonly string[] = []): NativeCorpusSize {
    return remainingCapacity(this.db, excludeIds);
  }

  healthCounts(): NativeHealthCounts {
    return nativeHealthCounts(this.db);
  }

  private insertTitleTrigrams(docId: string, title: string): void {
    const trigrams = extractTrigrams(title);
    if (trigrams.length === 0) return;
    const insertTri = this.stmt("INSERT OR IGNORE INTO retrieval_title_trigrams(trigram, doc_id) VALUES (?, ?)");
    for (const tri of trigrams) insertTri.run(tri, docId);
  }

  private writeSearch(rowid: number, doc: RetrievalDoc, replace: boolean): void {
    if (replace) {
      this.stmt("DELETE FROM retrieval_fts WHERE rowid = ?").run(rowid);
      this.stmt("DELETE FROM retrieval_title_trigrams WHERE doc_id = ?").run(doc.doc_id);
    }
    this.stmt("INSERT INTO retrieval_fts(rowid, doc_id, title, body) VALUES (?, ?, ?, ?)").run(rowid, doc.doc_id, doc.title, doc.text);
    this.insertTitleTrigrams(doc.doc_id, doc.title);
  }

  /** Metadata-only edits preserve healthy search projections and chunk embeddings. */
  writeDoc(
    doc: RetrievalDoc,
    chunking: NativeChunkingParams,
    options: {
      readonly knownEmpty?: boolean; readonly cacheSpace?: EmbeddingSpace | null; readonly now?: string;
      readonly rewriteChunks?: boolean; readonly preserveSpace?: EmbeddingSpace;
    } = {},
  ): { readonly chunksRewritten: boolean; readonly cacheHits: number } {
    const knownEmpty = options.knownEmpty === true;
    const existing = knownEmpty
      ? null
      : (this.stmt("SELECT rowid, title, body, sensitivity, kind, occurred_at_ms FROM retrieval_docs WHERE doc_id = ?")
          .get(doc.doc_id) as {
          rowid: number; title: string; body: string; sensitivity: number | null; kind: string; occurred_at_ms: number | null;
        } | null);

    const serialized = JSON.stringify(doc);
    const sensitivityNum = doc.sensitivity === null ? null : SENSITIVITY_ORDER[doc.sensitivity];
    const occurredMs = parseInstantMs(doc.occurred_at);
    const occurredMsSql = Number.isNaN(occurredMs) ? null : occurredMs;
    const subjectsJson = JSON.stringify(doc.subjects);
    const provenanceJson = JSON.stringify(doc.provenance);
    const metaCanonical = docMetadataCanonical(doc);
    const textUnchanged = existing !== null && existing.title === doc.title && existing.body === doc.text;

    const writeOptions = {
      knownEmpty: existing === null,
      ...(options.cacheSpace === undefined ? {} : { cacheSpace: options.cacheSpace }),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(existing === null || options.rewriteChunks ? {} : { displacedTitle: existing.title }),
      ...(existing?.title !== doc.title || options.preserveSpace === undefined ? {} : { preserveSpace: options.preserveSpace }),
    };
    let chunksRewritten = false;
    let cacheHits = 0;

    if (textUnchanged) {
      this.stmt(
        `UPDATE retrieval_docs SET doc = ?, metadata_canonical = ?, sensitivity = ?, kind = ?,
         subjects = ?, provenance = ?, occurred_at = ?, occurred_at_ms = ?, updated_at = ?,
         title_sha256 = ?, text_sha256 = ? WHERE doc_id = ?`,
      ).run(serialized, metaCanonical, sensitivityNum, doc.kind, subjectsJson, provenanceJson, doc.occurred_at,
        occurredMsSql, doc.updated_at, sha256Hex(doc.title), sha256Hex(doc.text), doc.doc_id);
      if (!this.searchMatches(existing.rowid, doc)) this.writeSearch(existing.rowid, doc, true);
      if (options.rewriteChunks) {
        cacheHits = this.writeChunks(doc, chunking, writeOptions);
        chunksRewritten = true;
      }
      if (existing.sensitivity !== sensitivityNum || existing.kind !== doc.kind || existing.occurred_at_ms !== occurredMsSql) {
        this.invalidateVectorSlab();
      }
    } else {
      const titleSha = sha256Hex(doc.title);
      const textSha = sha256Hex(doc.text);
      let rowid: number;
      if (existing !== null) {
        this.stmt(
          `UPDATE retrieval_docs SET doc = ?, title = ?, body = ?, title_sha256 = ?, text_sha256 = ?,
           metadata_canonical = ?, sensitivity = ?, kind = ?, subjects = ?, provenance = ?,
           occurred_at = ?, occurred_at_ms = ?, updated_at = ? WHERE doc_id = ?`,
        ).run(serialized, doc.title, doc.text, titleSha, textSha, metaCanonical, sensitivityNum, doc.kind, subjectsJson, provenanceJson, doc.occurred_at, occurredMsSql, doc.updated_at, doc.doc_id);
        rowid = existing.rowid;
      } else {
        const res = this.stmt(
          `INSERT INTO retrieval_docs (doc_id, doc, title, body, title_sha256, text_sha256, metadata_canonical,
           sensitivity, kind, subjects, provenance, occurred_at, occurred_at_ms, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(doc.doc_id, serialized, doc.title, doc.text, titleSha, textSha, metaCanonical, sensitivityNum, doc.kind, subjectsJson, provenanceJson, doc.occurred_at, occurredMsSql, doc.updated_at);
        rowid = Number(res.lastInsertRowid);
      }
      this.writeSearch(rowid, doc, existing !== null);
      cacheHits = this.writeChunks(doc, chunking, writeOptions);
      chunksRewritten = true;
    }

    if (!knownEmpty) {
      this.stmt("DELETE FROM retrieval_doc_subjects WHERE doc_id = ?").run(doc.doc_id);
      this.stmt("DELETE FROM retrieval_doc_provenance WHERE doc_id = ?").run(doc.doc_id);
      this.stmt("DELETE FROM retrieval_doc_attachments WHERE doc_id = ?").run(doc.doc_id);
      this.stmt("DELETE FROM entity_edges WHERE source = ?").run(doc.doc_id);
    }

    const subjects = uniqueStrings(doc.subjects);
    if (subjects.length > 0) {
      const insertSubj = this.stmt("INSERT OR IGNORE INTO retrieval_doc_subjects(subject, doc_id) VALUES (?, ?)");
      const insertEdge = this.stmt("INSERT OR REPLACE INTO entity_edges(source, target, payload) VALUES (?, ?, ?)");
      for (const subject of subjects) {
        insertSubj.run(subject, doc.doc_id);
        insertEdge.run(doc.doc_id, subject, JSON.stringify(makeSubjectEdge(doc, subject)));
      }
    }

    const provs = uniqueStrings(doc.provenance);
    if (provs.length > 0) {
      const insertProv = this.stmt("INSERT OR IGNORE INTO retrieval_doc_provenance(prov, doc_id) VALUES (?, ?)");
      for (const prov of provs) insertProv.run(prov, doc.doc_id);
    }

    const attachmentMarkers = parseIndexedAttachmentMarkers(doc.text);
    if (attachmentMarkers.length > 0) {
      const insertAtt = this.stmt(
        "INSERT OR IGNORE INTO retrieval_doc_attachments(doc_id, modality, media_type, filename) VALUES (?, ?, ?, ?)",
      );
      for (const marker of attachmentMarkers) {
        insertAtt.run(doc.doc_id, marker.modality, marker.media_type, marker.filename ?? "");
      }
    }

    this.invalidateGraphCache();
    return { chunksRewritten, cacheHits };
  }

  writeChunks(
    doc: RetrievalDoc,
    chunking: NativeChunkingParams,
    options: {
      readonly knownEmpty?: boolean; readonly cacheSpace?: EmbeddingSpace | null; readonly now?: string;
      readonly displacedTitle?: string; readonly preserveSpace?: EmbeddingSpace;
    } = {},
  ): number {
    this.invalidateVectorSlab();
    const chunks: readonly PrecomputedChunk[] =
      chunking.precomputed ??
      chunkDocumentDeterministic(doc, {
        tokens: chunking.tokens,
        overlap: chunking.overlap,
        mode: chunking.mode ?? "plain",
        ...(chunking.countTokens === undefined ? {} : { countTokens: chunking.countTokens }),
      });

    let stable: Set<string> | undefined;
    if (options.knownEmpty !== true) {
      const preserve = options.preserveSpace;
      if (preserve && !this.matchesActiveSpace(preserve.id, preserve.dims, preserve)) {
        throw new PortError("space_mismatch", "embedding configuration changed before chunk replacement", false);
      }
      const rows = preserve === undefined ? undefined : this.activeChunks(doc.doc_id, preserve);
      if (rows !== undefined) stable = this.stablePositions(rows, doc.title, chunks);
      if (options.displacedTitle !== undefined) this.spillDisplaced(doc.doc_id, options.displacedTitle, rows, stable);
      if (rows === undefined || !stable?.size) {
        this.stmt("DELETE FROM retrieval_chunks WHERE doc_id = ?").run(doc.doc_id);
      } else {
        const remove = this.stmt("DELETE FROM retrieval_chunks WHERE chunk_id = ? AND doc_id = ?");
        for (const row of rows) if (!stable.has(row.chunk_id)) remove.run(row.chunk_id, doc.doc_id);
      }
    }

    const space = options.cacheSpace ?? null;
    const now = options.now ?? null;
    const insertChunk = this.stmt(
      `INSERT INTO retrieval_chunks (chunk_id, doc_id, chunk_index, body, content_hash, revision, embedding, dims, space, embedded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    let cacheHits = 0;
    for (const chunk of chunks) {
      if (stable?.has(chunk.chunk_id)) continue;
      const cached = space === null ? null : this.lookupCachedVector(space.id, space.dims, chunk.content_hash, space);
      if (cached !== null) cacheHits += 1;
      insertChunk.run(
        chunk.chunk_id, doc.doc_id, chunk.index, chunk.text, chunk.content_hash, crypto.randomUUID(),
        cached === null ? null : encodeFloat32Blob(cached),
        cached === null ? null : space!.dims,
        cached === null ? null : space!.id,
        cached === null ? null : (now ?? new Date().toISOString()),
      );
    }
    return cacheHits;
  }

  private undoWindow(): UndoWindow {
    const saved = this.meta("undo_window") as UndoWindow | null;
    return {
      slot: saved?.slot === 1 ? 1 : 0,
      spills: saved && Number.isSafeInteger(saved.spills) && saved.spills >= 0 ? saved.spills : 0,
      space: typeof saved?.space === "string" ? saved.space : "",
    };
  }

  private reserveUndo(space: string): UndoWindow {
    if (this.db.inTransaction && this.editing?.space === space) return this.editing;
    const window = this.undoWindow();
    if (window.space !== space) {
      // Reset a prior recipe's remaining slots even when an older writer
      // rebound the store between two interactive sessions.
      if (window.space) this.stmt("DELETE FROM chunk_embedding_cache WHERE space = ? AND content_hash >= 'u0:' AND content_hash < 'u2:'")
        .run(window.space);
      window.space = space;
      window.spills = 0;
      window.slot = 0;
    }
    if (window.spills >= UNDO_SPILLS) {
      window.slot = window.slot === 0 ? 1 : 0;
      window.spills = 0;
      this.stmt(`DELETE FROM chunk_embedding_cache WHERE space = ? AND content_hash >= ? AND content_hash < ?`)
        .run(space, `u${window.slot}:`, `u${window.slot + 1}:`);
    }
    this.editing = window;
    return window;
  }

  /** A rollback writer can publish and clear its checkpoint while leaving
   * obsolete bare keys. Prove retirement on this handle, never on disk.
   * The TEMP witness participates in the same commit or rollback. */
  private publishEmbeddingCache(space: string | null): void {
    if (space === null) {
      this.clearEmbeddingCache();
    } else {
      const version = this.observeSnapshot();
      if (this.stmt("SELECT 1 FROM temp.undo_publication WHERE id=1 AND version=?").get(version) === null) {
        this.pruneOrphanedEmbeddingCache();
        this.stmt("INSERT OR REPLACE INTO temp.undo_publication VALUES (1,?)").run(version);
      } else {
        this.stmt("DELETE FROM chunk_embedding_cache WHERE space = ? AND content_hash >= 'u0:' AND content_hash < 'u2:'")
          .run(space);
      }
    }
    this.stmt("DELETE FROM retrieval_meta WHERE key='undo_window'").run();
    this.editing = undefined;
  }

  /** Preserve an incremental undo without doubling the entire active corpus.
   * Rebuild and erasure never put retired evidence into this table. */
  private spillDisplaced(
    docId: string, previousTitle: string, existing?: readonly ActiveChunk[], stable?: ReadonlySet<string>,
  ): void {
    const space = this.meta("space") as EmbeddingSpace | null;
    if (space === null) return;
    const rows = existing ?? this.activeChunks(docId, space);
    if (stable?.size === rows.length) return;
    const move = this.stmt(`INSERT OR REPLACE INTO chunk_embedding_cache(space, content_hash, dims, embedding, created_at)
      SELECT c.space, ? || c.content_hash, c.dims, c.embedding, c.embedded_at FROM retrieval_chunks c
      WHERE c.chunk_id = ? AND NOT EXISTS (
        SELECT 1 FROM retrieval_chunks sibling WHERE sibling.space = c.space
        AND sibling.content_hash = c.content_hash AND sibling.embedding IS NOT NULL AND sibling.doc_id <> c.doc_id
      )`);
    const seen = new Set<string>();
    if (stable?.size) {
      for (const row of rows) if (stable.has(row.chunk_id)) seen.add(row.content_hash);
    }
    const recipe = sha256Hex(canonicalJson(space));
    let window: UndoWindow | undefined;
    for (const row of rows) {
      if (row.complete !== 1 || seen.has(row.content_hash) || row.content_hash !== chunkContentHash(row.body, previousTitle)) continue;
      seen.add(row.content_hash);
      window ??= this.reserveUndo(space.id);
      if (move.run(`u${window.slot}:${recipe}:`, row.chunk_id).changes > 0) window.spills += 1;
    }
    if (window) this.setMeta("undo_window", window);
  }

  private matchesActiveSpace(spaceId: string, dims: number, expected?: EmbeddingSpace): boolean {
    const stored = this.meta("space") as EmbeddingSpace | null;
    return stored !== null && stored.id === spaceId && stored.dims === dims &&
      (expected === undefined || canonicalJson(stored) === canonicalJson(expected));
  }

  /** The partial (space, content_hash) index bounds copies even when a template
   * appears in thousands of documents. Check the original framing before reuse. */
  private findVector(spaceId: string, dims: number, contentHash: string, recipe: string): Float32Array | null {
    const row = this.stmt(`SELECT c.embedding, c.body, d.title FROM retrieval_chunks c
      JOIN retrieval_docs d ON d.doc_id = c.doc_id
      WHERE c.space = ? AND c.content_hash = ? AND c.embedding IS NOT NULL AND c.embedded_at IS NOT NULL
        AND c.dims = ? AND typeof(c.embedding) = 'blob' AND length(c.embedding) = ? LIMIT 1`)
      .get(spaceId, contentHash, dims, dims * 4) as { embedding: Uint8Array; body: string; title: string } | null;
    if (row !== null && contentHash === chunkContentHash(row.body, row.title) && finiteEmbedding(row.embedding, dims)) {
      return decodeFloat32Blob(row.embedding, dims);
    }
    // Bare legacy rows are not evidence of the original model and prompt.
    // A previous release can rebind the same id and width without clearing them.
    const cached = this.stmt(`SELECT embedding FROM chunk_embedding_cache
      WHERE space = ? AND content_hash IN ('u0:' || ?2, 'u1:' || ?2) AND dims = ? AND typeof(embedding) = 'blob' AND length(embedding) = ?`)
      .get(spaceId, recipe + ":" + contentHash, dims, dims * 4) as { embedding: Uint8Array } | null;
    return cached === null || !finiteEmbedding(cached.embedding, dims) ? null : decodeFloat32Blob(cached.embedding, dims);
  }

  lookupCachedVector(spaceId: string, dims: number, hash: string, expected?: EmbeddingSpace): Float32Array | null {
    return this.matchesActiveSpace(spaceId, dims, expected) ? this.findVector(spaceId, dims, hash, sha256Hex(canonicalJson(expected ?? this.meta("space")))) : null;
  }

  lookupCachedVectorsBatch(
    spaceId: string, dims: number, contentHashes: readonly string[], expected?: EmbeddingSpace,
  ): Record<string, Float32Array> {
    const result: Record<string, Float32Array> = {};
    if (!this.matchesActiveSpace(spaceId, dims, expected)) return result;
    const recipe = sha256Hex(canonicalJson(expected ?? this.meta("space")));
    for (const hash of new Set(contentHashes)) {
      const vec = this.findVector(spaceId, dims, hash, recipe);
      if (vec !== null) result[hash] = vec;
    }
    return result;
  }

  pruneOrphanedEmbeddingCache(): void {
    this.db.exec(
      `DELETE FROM chunk_embedding_cache WHERE NOT EXISTS (
         SELECT 1 FROM retrieval_chunks c
         WHERE c.space = chunk_embedding_cache.space AND c.content_hash = chunk_embedding_cache.content_hash AND c.embedding IS NOT NULL
       )`,
    );
  }

  clearEmbeddingCache(): void {
    this.db.exec("DELETE FROM chunk_embedding_cache");
  }

  persistEmbeddings(
    items: readonly { readonly chunk_id: string; readonly revision: string; readonly content_hash: string; readonly vector: Float32Array }[],
    space: EmbeddingSpace,
    now: string,
  ): string[] {
    if (items.length === 0) return [];
    const updated: string[] = [];
    if (!this.matchesActiveSpace(space.id, space.dims, space)) {
      throw new PortError("space_mismatch", "embedding configuration changed before persistence", false);
    }
    const updateStmt = this.stmt(
      `UPDATE retrieval_chunks SET embedding = ?, dims = ?, space = ?, embedded_at = ?
       WHERE chunk_id = ? AND revision = ? AND content_hash = ?`,
    );
    const cached = this.stmt("SELECT 1 FROM chunk_embedding_cache LIMIT 1").get() !== null;
    const prefix = cached ? sha256Hex(canonicalJson(space)) + ":" : "";
    const consume = !cached
      ? null : this.stmt("DELETE FROM chunk_embedding_cache WHERE space = ? AND content_hash IN (?2, 'u0:' || ?3, 'u1:' || ?3)");
    for (const item of items) {
      if (item.vector.length !== space.dims) {
        throw new PortError("space_mismatch", "embedding dimensions do not match active space", false);
      }
      if (updateStmt.run(encodeFloat32Blob(item.vector), space.dims, space.id, now,
        item.chunk_id, item.revision, item.content_hash).changes > 0) {
        updated.push(item.chunk_id);
        consume?.run(space.id, item.content_hash, prefix + item.content_hash);
      }
    }
    if (updated.length > 0) { this.invalidateVectorSlab(); }
    return updated;
  }

  injectPhantom(docId: string, now: string): void {
    this.invalidateVectorSlab();
    this.stmt("UPDATE retrieval_chunks SET embedding = NULL, dims = NULL, embedded_at = ? WHERE doc_id = ?").run(now, docId);
  }

  clearActiveDocs(): void {
    this.invalidateVectorSlab();
    this.invalidateGraphCache();
    this.clearSearchIndex();
    this.stmt("DELETE FROM retrieval_doc_subjects").run();
    this.stmt("DELETE FROM retrieval_doc_provenance").run();
    this.stmt("DELETE FROM retrieval_doc_attachments").run();
    this.stmt("DELETE FROM retrieval_chunks").run();
    this.stmt("DELETE FROM chunk_embedding_cache").run();
    this.stmt("DELETE FROM entity_edges").run();
    this.stmt("DELETE FROM retrieval_docs").run();
    this.stmt("DELETE FROM retrieval_meta WHERE key IN ('space', 'checkpoint', 'refusal')").run();
  }

  resolveAllowedDocIds(query: RetrievalQuery): Set<string> | null {
    const ceilingNum = SENSITIVITY_ORDER[query.ceiling];
    const kindSet = query.scope.kinds === undefined ? null : new Set(query.scope.kinds);
    const subjectSet = query.scope.subjects === undefined ? null : new Set(query.scope.subjects);
    const sinceMs = query.scope.since === undefined ? null : Date.parse(query.scope.since);
    const untilMs = query.scope.until === undefined ? null : Date.parse(query.scope.until);

    if (query.scope.documents !== undefined) {
      if (query.scope.documents.length === 0 || kindSet?.size === 0 || subjectSet?.size === 0) return new Set();
      const permittedById = new Map<string, RetrievalDocumentScope>();
      for (const entry of query.scope.documents) permittedById.set(entry.doc_id, entry);
      const allowed = new Set<string>();
      const lookupStmt = this.db.query<
        { doc_id: string; title_sha256: string; text_sha256: string; metadata_canonical: string; sensitivity: number | null; kind: RetrievalDocKind; subjects: string; occurred_at_ms: number | null },
        [string]
      >(
        `SELECT doc_id, title_sha256, text_sha256, metadata_canonical, sensitivity, kind, subjects, occurred_at_ms
           FROM retrieval_docs
          WHERE doc_id IN (SELECT value FROM json_each(?))`,
      );
      for (const group of chunkSlices([...permittedById.keys()], LOOKUP_CHUNK)) {
        const rows = lookupStmt.all(JSON.stringify(group));
        for (let i = 0; i < rows.length; i += 1) {
          const row = rows[i]!;
          if (row.sensitivity === null || row.sensitivity > ceilingNum) continue;
          if (kindSet !== null && !kindSet.has(row.kind)) continue;
          if (sinceMs !== null && (row.occurred_at_ms === null || row.occurred_at_ms < sinceMs)) continue;
          if (untilMs !== null && (row.occurred_at_ms === null || row.occurred_at_ms >= untilMs)) continue;
          const p = permittedById.get(row.doc_id);
          if (!p || row.title_sha256 !== p.title_sha256 || row.text_sha256 !== p.text_sha256 || row.metadata_canonical !== scopeMetadataCanonical(p.metadata)) continue;
          if (subjectSet !== null) {
            const subjects = Array.isArray(p.metadata.subjects) ? p.metadata.subjects : (JSON.parse(row.subjects) as string[]);
            if (!subjects.some((s) => subjectSet.has(s))) continue;
          }
          allowed.add(row.doc_id);
        }
      }
      return allowed;
    }

    if (subjectSet !== null) {
      if (subjectSet.size === 0) return new Set();
      const allowed = new Set<string>();
      for (const group of chunkSlices([...subjectSet], LOOKUP_CHUNK)) {
        for (const row of this.db
          .query<{ doc_id: string }, string[]>(`SELECT DISTINCT doc_id FROM retrieval_doc_subjects WHERE subject IN (${placeholders(group.length)})`)
          .all(...group)) {
          allowed.add(row.doc_id);
        }
      }
      return allowed;
    }
    return null;
  }

  private buildSqlScope(
    query: RetrievalQuery,
    allowedDocIds: ReadonlySet<string> | null,
    alias = "d",
  ): { readonly sql: string; readonly bindings: (string | number)[]; readonly empty: boolean } {
    if (query.scope.kinds?.length === 0 || query.scope.subjects?.length === 0 || allowedDocIds?.size === 0) {
      return { sql: "0", bindings: [], empty: true };
    }
    const clauses = [`${alias}.sensitivity IS NOT NULL`, `${alias}.sensitivity <= ?`];
    const bindings: (string | number)[] = [SENSITIVITY_ORDER[query.ceiling]];
    if (allowedDocIds !== null) clauses.push(inListClause(`${alias}.doc_id`, [...allowedDocIds], bindings));
    if (query.scope.kinds !== undefined) {
      clauses.push(`${alias}.kind IN (${placeholders(query.scope.kinds.length)})`);
      bindings.push(...query.scope.kinds);
    }
    if (query.scope.since !== undefined) {
      clauses.push(`(${alias}.occurred_at_ms IS NOT NULL AND ${alias}.occurred_at_ms >= ?)`);
      bindings.push(Date.parse(query.scope.since));
    }
    if (query.scope.until !== undefined) {
      clauses.push(`(${alias}.occurred_at_ms IS NOT NULL AND ${alias}.occurred_at_ms < ?)`);
      bindings.push(Date.parse(query.scope.until));
    }
    return { sql: clauses.join(" AND "), bindings, empty: false };
  }

  lexical(query: RetrievalQuery, precomputedAllowed?: ReadonlySet<string> | null): NativeCandidateRow[] {
    const scope = this.buildSqlScope(query, precomputedAllowed === undefined ? this.resolveAllowedDocIds(query) : precomputedAllowed, "d");
    if (scope.empty) return [];

    const windowLimit = Math.min(200, Math.max(50, query.limit * 5));
    const trimmed = query.text.trim();
    if (trimmed.length === 0) {
      return this.db
        .query<DocRow, (string | number)[]>(`SELECT d.doc FROM retrieval_docs d WHERE ${scope.sql} ORDER BY d.doc_id ASC LIMIT ?`)
        .all(...scope.bindings, windowLimit)
        .map((row) => ({ doc: JSON.parse(row.doc) as RetrievalDoc, score: 0 }));
    }

    const queryTrigrams = extractTrigrams(trimmed);
    const byDoc = new Map<string, { doc: RetrievalDoc; score: number }>();
    const ftsQuery = toFtsQuery(trimmed);
    if (ftsQuery.length > 0) {
      const ftsRows = this.db
        .query<{ doc_id: string; doc: string; score: number }, (string | number)[]>(
          `SELECT d.doc_id, d.doc, -(bm25(retrieval_fts, 0, 4.0, 1.0)) AS score
           FROM retrieval_fts JOIN retrieval_docs d ON d.rowid = retrieval_fts.rowid
           WHERE retrieval_fts MATCH ? AND ${scope.sql} ORDER BY score DESC, d.doc_id ASC LIMIT ?`,
        )
        .all(ftsQuery, ...scope.bindings, windowLimit);
      for (const row of ftsRows) {
        const doc = JSON.parse(row.doc) as RetrievalDoc;
        const sim = queryTrigrams.length > 0 ? trigramSimilarity(queryTrigrams, extractTrigrams(doc.title)) : 0;
        byDoc.set(row.doc_id, { doc, score: (Number.isFinite(row.score) ? Math.max(0, row.score) : 0) + sim * 0.1 });
      }
    }

    if (queryTrigrams.length > 0 && byDoc.size < Math.max(query.limit * 2, 20)) {
      const triCandidates = this.db
        .query<{ doc_id: string; doc: string }, (string | number)[]>(
          `SELECT d.doc_id, d.doc FROM retrieval_title_trigrams t JOIN retrieval_docs d ON d.doc_id = t.doc_id
           WHERE t.trigram IN (SELECT value FROM json_each(?)) AND ${scope.sql}
           GROUP BY d.doc_id ORDER BY count(*) DESC, d.doc_id ASC LIMIT ?`,
        )
        .all(JSON.stringify(queryTrigrams), ...scope.bindings, windowLimit);
      for (const row of triCandidates) {
        if (byDoc.has(row.doc_id)) continue;
        const doc = JSON.parse(row.doc) as RetrievalDoc;
        const sim = trigramSimilarity(queryTrigrams, extractTrigrams(doc.title));
        if (sim >= TRIGRAM_SIMILARITY_THRESHOLD) byDoc.set(row.doc_id, { doc, score: sim * 0.1 });
      }
    }

    return [...byDoc.values()]
      .sort((a, b) => b.score - a.score || compareDocIdAsc(a.doc.doc_id, b.doc.doc_id))
      .slice(0, windowLimit);
  }

  /** Fast indexed lookup of document IDs carrying matching attachment markers. */
  attachmentDocIds(filter: { readonly modality?: AttachmentModality; readonly media_type?: string } = {}): Set<string> {
    const clauses: string[] = [];
    const bindings: string[] = [];
    if (filter.modality !== undefined) {
      if (filter.modality === "image") {
        clauses.push("modality IN ('image', 'screenshot')");
      } else {
        clauses.push("modality = ?");
        bindings.push(filter.modality);
      }
    }
    if (filter.media_type !== undefined) {
      const wanted = filter.media_type.trim().toLowerCase();
      if (wanted.endsWith("/*") || wanted.endsWith("/")) {
        const prefix = wanted.endsWith("/*") ? wanted.slice(0, -1) : wanted;
        clauses.push("media_type >= ? AND media_type < ?");
        bindings.push(prefix, `${prefix}\uffff`);
      } else {
        clauses.push("media_type = ?");
        bindings.push(wanted);
      }
    }
    const where = clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`;
    const rows = this.db
      .query<{ doc_id: string }, string[]>(`SELECT DISTINCT doc_id FROM retrieval_doc_attachments${where}`)
      .all(...bindings);
    return new Set(rows.map((row) => row.doc_id));
  }

  private vectorScanStmt(): Statement {
    return this.stmt(
      `SELECT c.chunk_id, c.doc_id, c.chunk_index, c.embedding, c.dims, d.sensitivity, d.kind, d.occurred_at_ms
       FROM retrieval_chunks c JOIN retrieval_docs d ON d.doc_id = c.doc_id
       WHERE c.space = ? AND c.embedding IS NOT NULL ORDER BY c.doc_id ASC, c.chunk_index ASC`,
    );
  }

  private fetchChunkDocs(chunkIds: readonly string[], withEmbedding: boolean): {
    docMap: Map<string, RetrievalDoc>;
    chunkMap: Map<string, { body: string; embedding: Uint8Array | null }>;
  } {
    const docMap = new Map<string, RetrievalDoc>();
    const chunkMap = new Map<string, { body: string; embedding: Uint8Array | null }>();
    const embCol = withEmbedding ? ", c.embedding" : "";
    for (const group of chunkSlices(chunkIds, LOOKUP_CHUNK)) {
      const fetched = this.db
        .query<{ chunk_id: string; doc_id: string; body: string; embedding?: Uint8Array | null; doc: string }, string[]>(
          `SELECT c.chunk_id, c.doc_id, c.body${embCol}, d.doc
           FROM retrieval_chunks c JOIN retrieval_docs d ON d.doc_id = c.doc_id
           WHERE c.chunk_id IN (${placeholders(group.length)})`,
        )
        .all(...group);
      for (const row of fetched) {
        chunkMap.set(row.chunk_id, { body: row.body, embedding: row.embedding ?? null });
        if (!docMap.has(row.doc_id)) docMap.set(row.doc_id, JSON.parse(row.doc) as RetrievalDoc);
      }
    }
    return { docMap, chunkMap };
  }

  ensureVectorSlab(space: EmbeddingSpace): NormalizedVectorSlab {
    if (
      this.vectorSlab !== null &&
      this.vectorSlab.spaceId === space.id &&
      this.vectorSlab.dims === space.dims &&
      this.vectorSlab.generation === this.vectorGeneration
    ) {
      return this.vectorSlab;
    }

    const entries: VectorSlabEntry[] = [];
    const expectedBytes = space.dims * 4;
    for (const row of this.vectorScanStmt().iterate(space.id) as IterableIterator<VectorRow>) {
      if ((row.dims !== null && row.dims !== space.dims) || row.embedding.byteLength !== expectedBytes) continue;
      entries.push({
        chunk_id: row.chunk_id,
        doc_id: row.doc_id,
        chunk_index: row.chunk_index,
        sensitivity: row.sensitivity === null ? -1 : row.sensitivity,
        kind: row.kind,
        occurred_at_ms: row.occurred_at_ms === null ? Number.NaN : row.occurred_at_ms,
        vector: decodeFloat32Blob(row.embedding, space.dims),
      });
    }

    this.disposeSlabs();
    this.vectorSlab = NormalizedVectorSlab.build(entries, space.id, space.dims, this.vectorGeneration, {
      quantizeThreshold: this.quantizeThreshold,
    });
    return this.vectorSlab;
  }

  private ensureCompactSlab(space: EmbeddingSpace, expectedCount: number): CompactInt8Slab {
    if (
      this.compactSlab !== null &&
      this.compactSlab.spaceId === space.id &&
      this.compactSlab.dims === space.dims &&
      this.compactSlab.generation === this.vectorGeneration
    ) {
      return this.compactSlab;
    }
    this.disposeSlabs();
    const expectedBytes = space.dims * 4;
    const rawBuf = new ArrayBuffer(expectedBytes);
    const rawBytes = new Uint8Array(rawBuf);
    const rawFloat = new Float32Array(rawBuf);
    const normFloat = new Float32Array(space.dims);
    const slab = new CompactInt8Slab(space.id, space.dims, this.vectorGeneration, expectedCount);

    for (const row of this.vectorScanStmt().iterate(space.id) as IterableIterator<VectorRow>) {
      if ((row.dims !== null && row.dims !== space.dims) || row.embedding.byteLength !== expectedBytes) continue;
      if (slab.count >= expectedCount) break;
      rawBytes.set(row.embedding);
      slab.append(row, rawFloat, normFloat);
    }
    this.compactSlab = slab;
    return slab;
  }

  vector(
    query: RetrievalQuery,
    queryVector: Float32Array,
    space: EmbeddingSpace,
    precomputedAllowed?: ReadonlySet<string> | null,
    includeVectors = false,
  ): { readonly rows: NativeCandidateRow[]; readonly evaluated: number; readonly usedInt8Prefilter: boolean } {
    // The embedder can yield after the caller's first check. Bind the live
    // recipe, visibility, candidate selection and body fetch to one snapshot.
    if (!this.db.inTransaction) return this.db.transaction(() =>
      this.vector(query, queryVector, space, precomputedAllowed, includeVectors)).deferred();
    if (!Number.isInteger(space.dims) || space.dims < 1 || space.dims > 4096) {
      throw new PortError("config_invalid", "invalid vector dimensions", false);
    }
    if (query.scope.kinds?.length === 0 || query.scope.subjects?.length === 0) {
      return { rows: [], evaluated: 0, usedInt8Prefilter: false };
    }
    if (this.spaceMismatch(space, query)) {
      throw new PortError("space_mismatch", "embedding-space-mismatch; lexical fallback is available", false);
    }
    const allowed = precomputedAllowed === undefined ? this.resolveAllowedDocIds(query) : precomputedAllowed;
    if (allowed !== null && allowed.size === 0) return { rows: [], evaluated: 0, usedInt8Prefilter: false };

    let kindMask = 0;
    if (query.scope.kinds === undefined) kindMask = KIND_BIT.page | KIND_BIT.event | KIND_BIT.claim;
    else for (const kind of query.scope.kinds) kindMask |= KIND_BIT[kind];

    const filter: VectorSearchFilter = {
      ceiling: SENSITIVITY_ORDER[query.ceiling],
      kindMask,
      sinceMs: query.scope.since === undefined ? null : Date.parse(query.scope.since),
      untilMs: query.scope.until === undefined ? null : Date.parse(query.scope.until),
      allowedDocIds: allowed,
    };

    const windowLimit = Math.min(200, Math.max(50, query.limit * 5));
    const matchesSlab = (s: { spaceId: string; dims: number; generation: number } | null): boolean =>
      s !== null && s.spaceId === space.id && s.dims === space.dims && s.generation === this.vectorGeneration;

    let useCompact = matchesSlab(this.compactSlab);
    let totalCount = 0;
    if (!useCompact && !matchesSlab(this.vectorSlab)) {
      totalCount = (
        this.stmt(
          "SELECT count(*) AS n FROM retrieval_chunks WHERE space = ? AND embedding IS NOT NULL AND (dims IS NULL OR dims = ?)",
        ).get(space.id, space.dims) as { n: number }
      ).n;
      useCompact = totalCount * space.dims * 4 > this.compactSlabBytes;
    }

    if (useCompact) {
      if (queryVector.length !== space.dims) return { rows: [], evaluated: 0, usedInt8Prefilter: false };
      const slab = this.ensureCompactSlab(space, totalCount);
      const queryNorm = new Float32Array(space.dims);
      const queryIsZero = l2NormalizeInto(queryVector, queryNorm, 0, space.dims);
      const { indices, evaluated } = slab.shortlist(queryNorm, queryIsZero, filter, windowLimit);
      if (indices.length === 0) return { rows: [], evaluated, usedInt8Prefilter: !queryIsZero && slab.count > 0 };

      const { docMap, chunkMap } = this.fetchChunkDocs(indices.map((i) => slab.chunkIds[i]!), true);
      const rawBuf = new ArrayBuffer(space.dims * 4);
      const rawBytes = new Uint8Array(rawBuf);
      const rawFloat = new Float32Array(rawBuf);
      const normFloat = new Float32Array(space.dims);
      const reranked: Array<NativeCandidateRow & { readonly chunk_index: number }> = [];

      for (const idx of indices) {
        const doc = docMap.get(slab.docIds[idx]!);
        const chunk = chunkMap.get(slab.chunkIds[idx]!);
        if (doc === undefined || chunk === undefined) continue;
        let score = 0;
        let vecCopy: Float32Array | undefined;
        if (chunk.embedding !== null && chunk.embedding.byteLength === space.dims * 4) {
          rawBytes.set(chunk.embedding);
          const isZero = l2NormalizeInto(rawFloat, normFloat, 0, space.dims);
          if (!queryIsZero && !isZero) score = dotUnrolled(normFloat, 0, queryNorm, space.dims);
          if (includeVectors) vecCopy = new Float32Array(normFloat);
        } else if (includeVectors) {
          vecCopy = new Float32Array(space.dims);
        }
        reranked.push({
          doc, score, chunk_index: slab.chunkIndices[idx]!, body: chunk.body,
          ...(vecCopy === undefined ? {} : { vector: vecCopy }),
        });
      }
      reranked.sort((a, b) => b.score - a.score || compareDocIdAsc(a.doc.doc_id, b.doc.doc_id) || a.chunk_index - b.chunk_index);
      return { rows: reranked.slice(0, windowLimit), evaluated, usedInt8Prefilter: !queryIsZero };
    }

    const slab = this.ensureVectorSlab(space);
    const result = slab.search(queryVector, filter, windowLimit);
    if (result.hits.length === 0) {
      return { rows: [], evaluated: result.evaluated, usedInt8Prefilter: result.usedInt8Prefilter };
    }
    const { docMap, chunkMap } = this.fetchChunkDocs(result.hits.map((h) => h.chunk_id), false);
    const rows: NativeCandidateRow[] = [];
    for (const hit of result.hits) {
      const doc = docMap.get(hit.doc_id);
      if (doc === undefined) continue;
      const body = chunkMap.get(hit.chunk_id)?.body;
      rows.push({
        doc, score: hit.score, chunk_index: hit.chunk_index,
        ...(body === undefined ? {} : { body }),
        ...(includeVectors ? { vector: slab.vectors.slice(hit.index * slab.dims, (hit.index + 1) * slab.dims) } : {}),
      });
    }
    return { rows, evaluated: result.evaluated, usedInt8Prefilter: result.usedInt8Prefilter };
  }

  spaceMismatch(space: EmbeddingSpace, query?: RetrievalQuery): boolean {
    if (!this.db.inTransaction) return this.db.transaction(() => this.spaceMismatch(space, query)).deferred();
    const stored = this.meta("space");
    const version = this.observeSnapshot();
    // An unbound store is usable only while there are no active vectors.
    // Always compare the entire recipe, even when id and dimensions match.
    const storedDiffers = stored === null
      ? this.hasAnyEmbeddedChunks()
      : canonicalJson(stored) !== canonicalJson(space);
    if (!storedDiffers && validEmbeddingShape(this.db, space.id, space.dims, version)) return false;
    if (query === undefined) return true;

    const scope = this.buildSqlScope(query, this.resolveAllowedDocIds(query), "d");
    if (scope.empty) return false;
    const scoped = this.db
      .query<{ vectors: number; mismatch: number }, (string | number)[]>(
        `SELECT
           EXISTS(SELECT 1 FROM retrieval_chunks c JOIN retrieval_docs d ON d.doc_id = c.doc_id WHERE ${scope.sql} AND c.embedding IS NOT NULL) AS vectors,
           EXISTS(SELECT 1 FROM retrieval_chunks c JOIN retrieval_docs d ON d.doc_id = c.doc_id WHERE ${scope.sql} AND c.embedding IS NOT NULL
             AND ${incompatibleEmbedding("c")}) AS mismatch`,
      )
      .get(...scope.bindings, ...scope.bindings, space.id, space.dims)!;
    return scoped.mismatch === 1 || (scoped.vectors === 1 && storedDiffers);
  }

  ensureSpace(space: EmbeddingSpace): void {
    if (!Number.isInteger(space.dims) || space.dims < 1 || space.dims > 2000) {
      throw new PortError("config_invalid", "embedding dimensions must be 1..2000", false);
    }
    const stored = this.meta("space");
    if (this.spaceMismatch(space) || (stored !== null && canonicalJson(stored) !== canonicalJson(space))) {
      throw new PortError("space_mismatch", "embedding-space-mismatch; lexical fallback is available", false);
    }
    if (stored === null) {
      // A legacy lexical reset could leave cache bytes with only a short
      // space ID, which cannot vouch for a model, prompt or tokenizer.
      const bind = () => {
        if (this.meta("space") !== null || this.hasAnyEmbeddedChunks()) {
          throw new PortError("space_mismatch", "active vectors require an established recipe", false);
        }
        this.clearEmbeddingCache();
        this.setMeta("space", space);
      };
      if (this.db.inTransaction) bind();
      else this.transaction(bind);
    }
  }

  pending(limit: number, only?: readonly string[]): NativePendingRow[] {
    const base = `SELECT c.chunk_id, c.doc_id, d.title, c.body, c.chunk_index, c.revision, c.content_hash
                  FROM retrieval_chunks c JOIN retrieval_docs d ON d.doc_id = c.doc_id WHERE c.embedding IS NULL`;
    const order = "ORDER BY (d.updated_at IS NULL) ASC, d.updated_at DESC, c.doc_id ASC, c.chunk_index ASC LIMIT ?";
    if (only === undefined) return this.stmt(`${base} ${order}`).all(limit) as NativePendingRow[];
    if (only.length === 0) return [];
    if (only.length === 1) {
      return this.stmt(`${base} AND c.doc_id = ? ORDER BY c.chunk_index ASC LIMIT ?`).all(only[0]!, limit) as NativePendingRow[];
    }
    const bindings: (string | number)[] = [];
    const clause = inListClause("c.doc_id", only, bindings);
    return this.db.query<NativePendingRow, (string | number)[]>(`${base} AND ${clause} ${order}`).all(...bindings, limit);
  }

  pendingCount(query?: RetrievalQuery): number {
    if (query === undefined) {
      return (this.stmt("SELECT count(*) AS n FROM retrieval_chunks WHERE embedding IS NULL").get() as { n: number }).n;
    }
    const scope = this.buildSqlScope(query, this.resolveAllowedDocIds(query), "d");
    if (scope.empty) return 0;
    return (
      this.db
        .query<{ n: number }, (string | number)[]>(
          `SELECT count(*) AS n FROM retrieval_chunks c JOIN retrieval_docs d ON d.doc_id = c.doc_id WHERE c.embedding IS NULL AND ${scope.sql}`,
        )
        .get(...scope.bindings)?.n ?? 0
    );
  }

  hasPending(query?: RetrievalQuery, precomputedAllowed?: ReadonlySet<string> | null): boolean {
    const anyRow = this.stmt("SELECT EXISTS(SELECT 1 FROM retrieval_chunks WHERE embedding IS NULL) AS p").get() as { p: number };
    if (anyRow.p === 0 || query === undefined) return anyRow.p === 1;
    const scope = this.buildSqlScope(query, precomputedAllowed === undefined ? this.resolveAllowedDocIds(query) : precomputedAllowed, "d");
    if (scope.empty) return false;
    return (
      this.db
        .query<{ p: number }, (string | number)[]>(
          `SELECT EXISTS(SELECT 1 FROM retrieval_chunks c JOIN retrieval_docs d ON d.doc_id = c.doc_id WHERE c.embedding IS NULL AND ${scope.sql}) AS p`,
        )
        .get(...scope.bindings)?.p === 1
    );
  }

  clearRebuildStaging(publishedSpace?: string | null): void {
    if (publishedSpace !== undefined) this.publishEmbeddingCache(publishedSpace);
    this.resetRebuildRows();
    this.stmt("DELETE FROM retrieval_meta WHERE key = 'rebuild_identity'").run();
  }

  /** Page by projected work as well as row count. The byte estimate includes
   * serialized input and potential resume vectors. It's a batching rule, not
   * an RSS limit. A single oversized document always makes progress. */
  incomingRebuildPage(after: string, limit: number, vectorDims: number | null | "check"): IncomingPageRow[] {
    const rows: IncomingPageRow[] = [];
    let remaining = 4 * 1024 * 1024;
    const costPerChunk = 128 + (typeof vectorDims === "number" ? vectorDims : 0) * Float32Array.BYTES_PER_ELEMENT;
    // An early break leaves a cached Bun SQLite iterator busy. Own the
    // statement so every partial page releases its cursor immediately.
    const sql = vectorDims === "check"
      ? `SELECT i.doc_id, d.doc, i.needs_vectors, i.layout, i.chunk_count
           FROM incoming_rebuild_docs i LEFT JOIN retrieval_docs d ON d.doc_id = i.doc_id
          WHERE i.doc_id > ? ORDER BY i.doc_id LIMIT ?`
      : `SELECT doc_id, doc, needs_vectors, layout, chunk_count FROM incoming_rebuild_docs
          WHERE doc_id > ? AND doc IS NOT NULL AND needs_vectors >= ${vectorDims === null ? 0 : 1}
          ORDER BY doc_id LIMIT ?`;
    const stmt = this.db.prepare<IncomingPageRow & { chunk_count: number }, [string, number]>(sql);
    try {
      for (const row of stmt.iterate(after, limit)) {
        if (row.doc === null || (vectorDims === "check" && row.layout === null)) {
          throw new PortError("unavailable", "retrieval generation changed during rebuild", true);
        }
        const cost = 2 * Buffer.byteLength(row.doc) + row.chunk_count * costPerChunk;
        if (rows.length > 0 && cost > remaining) break;
        rows.push(row);
        remaining -= cost;
        if (remaining <= 0) break;
      }
    } finally { stmt.finalize(); }
    return rows;
  }

  getRebuildVectorsForDocs(docIds: readonly string[], dims: number): Map<string, Float32Array> {
    const out = new Map<string, Float32Array>();
    for (const group of chunkSlices(docIds, LOOKUP_CHUNK)) {
      const rows = this.db
        .query<{ chunk_id: string; doc_id: string; embedding: Uint8Array; dims: number }, string[]>(
          `SELECT chunk_id, doc_id, embedding, dims FROM rebuild_vectors WHERE doc_id IN (${placeholders(group.length)})`,
        )
        .all(...group);
      for (const row of rows) {
        // An interrupted rebuild may leave valid completed work beside one
        // unreadable value. Only a verified destination can skip embedding.
        if (row.dims === dims && row.embedding instanceof Uint8Array &&
            row.doc_id === row.chunk_id.slice(0,row.chunk_id.lastIndexOf("#")) && finiteEmbedding(row.embedding,dims)) {
          out.set(row.chunk_id, decodeFloat32Blob(row.embedding, dims));
        }
      }
    }
    return out;
  }

  insertRebuildVectors(entries: readonly { readonly chunk_id: string; readonly doc_id: string; readonly vector: Float32Array }[]): void {
    if (entries.length === 0) return;
    const stmt = this.stmt(`INSERT INTO rebuild_vectors(chunk_id, doc_id, embedding, dims) VALUES (?, ?, ?, ?)
      ON CONFLICT(chunk_id) DO UPDATE SET doc_id=excluded.doc_id, embedding=excluded.embedding, dims=excluded.dims`);
    for (const e of entries) stmt.run(e.chunk_id, e.doc_id, encodeFloat32Blob(e.vector), e.vector.length);
  }

  applyRebuildVectorsToChunks(space: EmbeddingSpace, now: string, fresh = false): void {
    const hadCache = this.stmt("SELECT 1 FROM chunk_embedding_cache LIMIT 1").get() !== null;
    // The caller checks every destination before committing. For the first
    // activation, let the next update reuse pages freed by the previous one.
    // The full checkpoint survives rollback. Cache cleanup needs all rows.
    const recycle = fresh && !hadCache && this.db.inTransaction;
    // Keep the cheaper rowid range on fresh files. Stale ANALYZE stats
    // can instead cause a full scan of pending chunks per batch, or a
    // scan of a long document per vector. On analyzed files materialize
    // just the next keys. typeof avoids matching the doc_id partial index.
    const byKey = recycle && this.stmt("SELECT 1 FROM main.sqlite_schema WHERE name='sqlite_stat1' AND type='table'").get() !== null;
    const window = !recycle ? "" : byKey
      ? `AND retrieval_chunks.chunk_id IN (SELECT chunk_id FROM rebuild_vectors ORDER BY rowid LIMIT ${LOOKUP_CHUNK})`
      : "AND v.rowid <= ?";
    const empty = byKey ? "typeof(retrieval_chunks.embedding)='null'" : "retrieval_chunks.embedding IS NULL";
    const update = this.stmt(
      `UPDATE retrieval_chunks SET embedding = v.embedding, dims = v.dims, space = ?, embedded_at = ?
       FROM rebuild_vectors v WHERE v.chunk_id = retrieval_chunks.chunk_id AND v.doc_id = retrieval_chunks.doc_id
         AND ${empty} AND v.dims = ? AND typeof(v.embedding) = 'blob' AND length(v.embedding) = ?
         ${window}`,
    );
    if (recycle) {
      // A reopened stage can have sparse 64-bit rowids. Keep the SQL
      // boundary lossless even when it exceeds Number.MAX_SAFE_INTEGER.
      const bound = this.stmt(`SELECT CAST(max(id) AS TEXT) AS last FROM
        (SELECT rowid AS id FROM rebuild_vectors ORDER BY rowid LIMIT ${LOOKUP_CHUNK})`);
      const release = this.stmt("DELETE FROM rebuild_vectors WHERE rowid <= ?");
      let previous: string | undefined;
      for (;;) {
        const { last } = bound.get() as { last: string | null };
        if (last === null) break;
        if (last === previous) throw new PortError("unavailable", "rebuild staging did not advance", true);
        if (byKey) update.run(space.id, now, space.dims, space.dims * 4);
        else update.run(space.id, now, space.dims, space.dims * 4, last);
        release.run(last);
        previous = last;
      }
    } else {
      update.run(space.id, now, space.dims, space.dims * 4);
    }
    if (hadCache) {
      // Consume matching undo entries and legacy duplicates only for the
      // spans just activated. Keep untouched old stores readable in place.
      this.stmt(`DELETE FROM chunk_embedding_cache WHERE space = ? AND content_hash IN (
        SELECT c.content_hash FROM rebuild_vectors v CROSS JOIN retrieval_chunks c
         WHERE c.chunk_id = v.chunk_id AND c.doc_id = v.doc_id AND c.space = ? AND c.embedding IS NOT NULL
      )`).run(space.id, space.id);
    }
    this.invalidateVectorSlab();
  }

  private checkOrClearPostings(action: "verify" | "clear"): void {
    const statement = this.stmt(action === "verify"
      ? "INSERT INTO retrieval_fts(retrieval_fts,rank) VALUES('integrity-check',1)"
      : "DELETE FROM retrieval_fts");
    try {
      statement.run();
    } catch (error) {
      // A stale docsize can also make DELETE fail. Only retry FTS5's own
      // corruption result, inside the original activation transaction.
      if (!(error instanceof Error) || !("code" in error) || error.code !== "SQLITE_CORRUPT_VTAB" ||
          !this.db.inTransaction) throw error;
      this.stmt("INSERT INTO retrieval_fts(retrieval_fts) VALUES('rebuild')").run();
      statement.run();
    }
  }

  /** FTS content and postings are distinct. A row lookup cannot detect a
   * dropped term or a phantom match. Verify once before trusting an existing
   * generation, inside the same activation transaction as any repairs. */
  verifyRebuildSearch(): void {
    this.checkOrClearPostings("verify");
    // A missing and an extra row can cancel out in a count. An orphan may
    // also occupy the very next rowid the document table will allocate.
    this.stmt("DELETE FROM retrieval_fts WHERE rowid NOT IN (SELECT rowid FROM retrieval_docs)").run();
  }

  private clearSearchIndex(): void {
    this.checkOrClearPostings("clear");
    // A successful DELETE can still leave orphan terms. Rebuild only
    // from the empty content table before reusing the rowids.
    if (this.stmt("SELECT 1 FROM retrieval_fts LIMIT 1").get() !== null) {
      throw new Error("retrieval search index did not clear");
    }
    this.stmt("INSERT INTO retrieval_fts(retrieval_fts) VALUES('rebuild')").run();
    this.stmt("DELETE FROM retrieval_title_trigrams").run();
  }

  rebuildFtsIndex(): void {
    this.clearSearchIndex();
    this.stmt(`INSERT INTO retrieval_fts(rowid, doc_id, title, body)
      SELECT rowid, doc_id, title, body FROM retrieval_docs`).run();
    let last = "";
    const pageStmt = this.stmt("SELECT doc_id, title FROM retrieval_docs WHERE doc_id > ? ORDER BY doc_id ASC LIMIT ?");
    for (;;) {
      const rows = pageStmt.all(last, PAGE_STREAM_SIZE) as Array<{ doc_id: string; title: string }>;
      if (rows.length === 0) break;
      for (const row of rows) { this.insertTitleTrigrams(row.doc_id, row.title); last = row.doc_id; }
    }
  }

  rebuildEntityEdges(): void {
    this.db.exec("DELETE FROM entity_edges");
    const insertEdge = this.stmt("INSERT OR REPLACE INTO entity_edges(source, target, payload) VALUES (?, ?, ?)");
    let last = "";
    const pageStmt = this.stmt("SELECT doc_id, doc FROM retrieval_docs WHERE doc_id > ? ORDER BY doc_id ASC LIMIT ?");
    for (;;) {
      const rows = pageStmt.all(last, PAGE_STREAM_SIZE) as Array<{ doc_id: string; doc: string }>;
      if (rows.length === 0) break;
      for (const row of rows) {
        const doc = JSON.parse(row.doc) as RetrievalDoc;
        for (const target of uniqueStrings(doc.subjects)) insertEdge.run(doc.doc_id, target, JSON.stringify(makeSubjectEdge(doc, target)));
        last = row.doc_id;
      }
    }
    this.invalidateGraphCache();
  }

  private deleteLiveDocs(ids: readonly string[]): void {
    const delFts = this.stmt("DELETE FROM retrieval_fts WHERE rowid = ?");
    for (const group of chunkSlices(ids, LOOKUP_CHUNK)) {
      const ph = placeholders(group.length);
      for (const { rowid } of this.db.query<{ rowid: number }, string[]>(`SELECT rowid FROM retrieval_docs WHERE doc_id IN (${ph})`).all(...group)) {
        delFts.run(rowid);
      }
      this.db.query(`DELETE FROM retrieval_docs WHERE doc_id IN (${ph})`).run(...group);
    }
  }

  removeByIds(ids: readonly string[]): void {
    if (ids.length === 0) return;
    this.invalidateVectorSlab();
    this.invalidateGraphCache();
    this.deleteLiveDocs(ids);
    for (const group of chunkSlices(ids, LOOKUP_CHUNK)) {
      this.db.query(`DELETE FROM rebuild_docs WHERE doc_id IN (${placeholders(group.length)})`).run(...group);
    }
    this.db.exec("DELETE FROM retrieval_meta WHERE key = 'rebuild_identity'");
    this.pruneOrphanedEmbeddingCache();
  }

  removeByProvenanceCore(eventIds: readonly string[]): void {
    if (eventIds.length === 0) return;
    this.invalidateVectorSlab();
    this.invalidateGraphCache();

    const expanded = [...new Set(eventIds.flatMap((id) => [id, `event:${id}`]))];
    const liveIds = new Set<string>();
    const stagedIds = new Set<string>();
    for (const group of chunkSlices(expanded, LOOKUP_CHUNK)) {
      const ph = placeholders(group.length);
      for (const row of this.db.query<{ doc_id: string }, string[]>(`SELECT DISTINCT doc_id FROM retrieval_doc_provenance WHERE prov IN (${ph})`).all(...group)) liveIds.add(row.doc_id);
      for (const row of this.db.query<{ doc_id: string }, string[]>(`SELECT DISTINCT doc_id FROM rebuild_doc_provenance WHERE prov IN (${ph})`).all(...group)) stagedIds.add(row.doc_id);
    }
    if (liveIds.size > 0) this.deleteLiveDocs([...liveIds]);
    for (const group of chunkSlices([...stagedIds], LOOKUP_CHUNK)) {
      this.db.query(`DELETE FROM rebuild_docs WHERE doc_id IN (${placeholders(group.length)})`).run(...group);
    }
    this.db.exec("DELETE FROM retrieval_meta WHERE key = 'rebuild_identity'");
    this.pruneOrphanedEmbeddingCache();
  }

  removeByProvenance(eventIds: readonly string[]): void {
    if (eventIds.length === 0) return;
    this.transaction(() => this.removeByProvenanceCore(eventIds));
    this.sealErasedEvidence();
  }

  sealErasedEvidence(): void {
    this.db.exec("INSERT INTO retrieval_fts(retrieval_fts) VALUES ('rebuild')");
    const priorTimeout = (this.db.query("PRAGMA busy_timeout").get() as { timeout?: number } | null)?.timeout ?? 0;
    this.db.exec("PRAGMA busy_timeout = 2000");
    try {
      const checkpointBusy = () => (this.db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number } | null)?.busy !== 0;
      if (checkpointBusy()) throw new Error("retrieval store files are busy; retry");
      this.db.exec("VACUUM");
      if (checkpointBusy()) throw new Error("retrieval store files are busy; retry");
    } finally {
      this.db.exec(`PRAGMA busy_timeout = ${priorTimeout}`);
    }
  }

  verifyIdsPresent(ids: readonly string[]): string[] {
    if (ids.length === 0) return [];
    const found = new Set<string>();
    for (const group of chunkSlices(ids, LOOKUP_CHUNK)) {
      const ph = placeholders(group.length);
      for (const row of this.db
        .query<{ doc_id: string }, string[]>(
          `SELECT doc_id FROM retrieval_docs WHERE doc_id IN (${ph}) UNION SELECT doc_id FROM rebuild_docs WHERE doc_id IN (${ph})`,
        )
        .all(...group, ...group)) {
        found.add(row.doc_id);
      }
    }
    return [...found].sort(compareDocIdAsc);
  }

  verifyProvenancePresent(eventIds: readonly string[]): string[] {
    if (eventIds.length === 0) return [];
    const found = new Set<string>();
    for (const group of chunkSlices(eventIds, LOOKUP_CHUNK)) {
      const rows = this.db
        .query<{ id: string }, [string]>(
          `WITH requested(id) AS (SELECT value FROM json_each(?))
           SELECT DISTINCT r.id AS id FROM requested r
           WHERE EXISTS (SELECT 1 FROM retrieval_doc_provenance p WHERE p.prov = r.id OR p.prov = 'event:' || r.id)
              OR EXISTS (SELECT 1 FROM rebuild_doc_provenance p WHERE p.prov = r.id OR p.prov = 'event:' || r.id)`,
        )
        .all(JSON.stringify(group));
      for (const row of rows) found.add(row.id);
    }
    return [...found].sort(compareDocIdAsc);
  }

  edges(ceiling: Sensitivity, query?: RetrievalQuery, candidateIds?: readonly string[]): NativeStoredEdge[] {
    if (candidateIds !== undefined && candidateIds.length === 0) return [];
    const effectiveQuery: RetrievalQuery = query ?? { text: "", mode: "lexical", scope: {}, ceiling, limit: 100, deadline_ms: 1000 };
    const scope = this.buildSqlScope(effectiveQuery, this.resolveAllowedDocIds(effectiveQuery), "d");
    if (scope.empty) return [];
    const bindings: (string | number)[] = [...scope.bindings];
    const candidateClause = candidateIds === undefined ? "" : ` AND ${inListClause("e.source", candidateIds, bindings)}`;
    return this.db
      .query<{ payload: string }, (string | number)[]>(
        `SELECT e.payload FROM entity_edges e JOIN retrieval_docs d ON d.doc_id = e.source
         WHERE ${scope.sql}${candidateClause} ORDER BY e.source ASC, e.target ASC LIMIT 10001`,
      )
      .all(...bindings)
      .map((row) => JSON.parse(row.payload) as NativeStoredEdge);
  }

  edgesForVerifiedSources(candidateIds: readonly string[]): NativeStoredEdge[] {
    if (candidateIds.length === 0) return [];
    const out: NativeStoredEdge[] = [];
    for (const group of chunkSlices(candidateIds, LOOKUP_CHUNK)) {
      const rows = this.db
        .query<{ payload: string }, string[]>(
          `SELECT payload FROM entity_edges WHERE source IN (${placeholders(group.length)}) ORDER BY source ASC, target ASC LIMIT 10001`,
        )
        .all(...group);
      for (const row of rows) {
        out.push(JSON.parse(row.payload) as NativeStoredEdge);
        if (out.length >= 10001) return out;
      }
    }
    out.sort((a, b) => compareDocIdAsc(a.from, b.from) || compareDocIdAsc(a.to, b.to));
    return out;
  }

  transitionMatrix(ceiling: Sensitivity, query?: RetrievalQuery): { readonly matrix: SparseTransition; readonly edgeCount: number } {
    this.observeSnapshot();
    const hasCustomScope =
      query !== undefined &&
      (query.scope.documents !== undefined || query.scope.kinds !== undefined || query.scope.subjects !== undefined ||
        query.scope.since !== undefined || query.scope.until !== undefined);
    if (!hasCustomScope) {
      const cached = this.graphCache.get(ceiling);
      if (cached !== undefined && cached.generation === this.graphGeneration) {
        return { matrix: cached.matrix, edgeCount: cached.edgeCount };
      }
    }
    const storedEdges = this.edges(ceiling, query);
    const matrix = buildSparseTransition(storedEdges.map((e) => ({ from: e.from, to: e.to, weight: e.weight })), { undirected: true });
    if (!hasCustomScope) this.graphCache.set(ceiling, { generation: this.graphGeneration, matrix, edgeCount: storedEdges.length });
    return { matrix, edgeCount: storedEdges.length };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.graphCache.clear();
    this.disposeSlabs();
    this.db.close();
  }
}
