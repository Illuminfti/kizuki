/**
 * Native zero-WASM SQLite storage engine for hybrid retrieval.
 *
 * Combines:
 * - Pure bun:sqlite (WAL, foreign_keys=ON, secure_delete=ON, statement cache)
 * - Rowid-aligned FTS5 inverted index + B-tree title trigram index (pg_trgm parity)
 * - Pre-computed document-scope/v1 SHA-256 and canonical metadata hashes
 * - Contiguous in-memory NormalizedVectorSlab (Float32Array + Int8 > 10k pre-filter)
 * - Content-addressed chunk_embedding_cache keyed by (space, sha256([title, chunk]))
 * - Cached row-stochastic CSR SparseTransition graph for sub-ms PPR expansion
 */

import { Database } from "bun:sqlite";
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
  ChunkEmbeddingCache,
  chunkContentHash,
  chunkDocumentDeterministic,
  decodeFloat32Blob,
  encodeFloat32Blob,
} from "./chunker";
import type { ChunkMode, DeterministicChunk } from "./chunker";
import { compareDocIdAsc } from "./fusion";
import { buildSparseTransition } from "./ppr";
import type { PprEdge, SparseTransition } from "./ppr";
import { KIND_BIT, NormalizedVectorSlab } from "./vector-index";
import type { VectorSearchFilter, VectorSlabEntry } from "./vector-index";

export const NATIVE_RETRIEVAL_STORE_REL = "store/retrieval.db";
export const TRIGRAM_SIMILARITY_THRESHOLD = 0.2;
const LOOKUP_CHUNK = 500;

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
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS retrieval_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS retrieval_docs (
  doc_id TEXT PRIMARY KEY,
  doc TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  title_sha256 TEXT NOT NULL,
  text_sha256 TEXT NOT NULL,
  metadata_canonical TEXT NOT NULL,
  sensitivity INTEGER CHECK(sensitivity IS NULL OR sensitivity BETWEEN 0 AND 2),
  kind TEXT NOT NULL,
  subjects TEXT NOT NULL,
  provenance TEXT NOT NULL,
  occurred_at TEXT,
  occurred_at_ms REAL,
  updated_at TEXT
);
CREATE VIRTUAL TABLE IF NOT EXISTS retrieval_fts USING fts5(
  doc_id UNINDEXED,
  title,
  body,
  tokenize = 'unicode61 remove_diacritics 2'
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
CREATE TABLE IF NOT EXISTS retrieval_chunks (
  chunk_id TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL REFERENCES retrieval_docs(doc_id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  body TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  revision TEXT NOT NULL,
  embedding BLOB,
  dims INTEGER,
  space TEXT,
  embedded_at TEXT,
  UNIQUE(doc_id, chunk_index)
);
CREATE TABLE IF NOT EXISTS chunk_embedding_cache (
  space TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  dims INTEGER NOT NULL,
  embedding BLOB NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (space, content_hash)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS entity_edges (
  source TEXT NOT NULL REFERENCES retrieval_docs(doc_id) ON DELETE CASCADE,
  target TEXT NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (source, target)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS rebuild_docs (
  doc_id TEXT PRIMARY KEY,
  doc TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS rebuild_doc_provenance (
  prov TEXT NOT NULL,
  doc_id TEXT NOT NULL REFERENCES rebuild_docs(doc_id) ON DELETE CASCADE,
  PRIMARY KEY (prov, doc_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS rebuild_vectors (
  chunk_id TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL REFERENCES rebuild_docs(doc_id) ON DELETE CASCADE,
  embedding BLOB NOT NULL,
  dims INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS retrieval_docs_scope
  ON retrieval_docs(sensitivity, kind, occurred_at_ms, updated_at);
CREATE INDEX IF NOT EXISTS retrieval_docs_updated_at
  ON retrieval_docs(updated_at DESC, doc_id);
CREATE INDEX IF NOT EXISTS retrieval_title_trigrams_doc
  ON retrieval_title_trigrams(doc_id);
CREATE INDEX IF NOT EXISTS retrieval_doc_subjects_doc
  ON retrieval_doc_subjects(doc_id);
CREATE INDEX IF NOT EXISTS retrieval_doc_provenance_doc
  ON retrieval_doc_provenance(doc_id);
CREATE INDEX IF NOT EXISTS retrieval_chunks_pending
  ON retrieval_chunks(doc_id, chunk_index) WHERE embedding IS NULL;
CREATE INDEX IF NOT EXISTS retrieval_chunks_space
  ON retrieval_chunks(space, doc_id) WHERE embedding IS NOT NULL;
CREATE INDEX IF NOT EXISTS retrieval_chunks_content_hash
  ON retrieval_chunks(space, content_hash) WHERE embedding IS NOT NULL;
CREATE INDEX IF NOT EXISTS entity_edges_target
  ON entity_edges(target);
CREATE INDEX IF NOT EXISTS rebuild_doc_provenance_doc
  ON rebuild_doc_provenance(doc_id);
CREATE INDEX IF NOT EXISTS rebuild_vectors_doc
  ON rebuild_vectors(doc_id);
`;

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([a], [b]) => compareDocIdAsc(a, b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function docMetadataCanonical(doc: RetrievalDoc): string {
  const { title: _title, text: _text, ...metadata } = doc;
  return canonicalJson(metadata);
}

function parseInstantMs(iso: string | null | undefined): number {
  if (iso === null || iso === undefined || iso.length === 0) return Number.NaN;
  return Date.parse(iso);
}

/** Extract unique pg_trgm-compatible 3-character word-padded trigrams. */
export function extractTrigrams(text: string): string[] {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu);
  if (words === null || words.length === 0) return [];
  const set = new Set<string>();
  for (const word of words) {
    const padded = `  ${word} `;
    for (let i = 0; i <= padded.length - 3; i += 1) {
      set.add(padded.slice(i, i + 3));
    }
  }
  return [...set];
}

export function trigramSimilarity(left: readonly string[], right: readonly string[]): number {
  if (left.length === 0 || right.length === 0) return 0;
  const small = left.length <= right.length ? left : right;
  const large = left.length <= right.length ? right : left;
  const set = new Set(large);
  let shared = 0;
  for (const tri of small) {
    if (set.has(tri)) shared += 1;
  }
  const union = left.length + right.length - shared;
  return union === 0 ? 0 : shared / union;
}

function placeholders(count: number): string {
  return new Array<string>(count).fill("?").join(", ");
}

function chunkSlices<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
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

export class NativeRetrievalDb {
  readonly db: Database;
  readonly dbPath: string;
  readonly migratedFromPglite: boolean;
  private readonly stmts = new Map<string, Statement>();
  private readonly embedCache = new ChunkEmbeddingCache(2_048);
  private closed = false;
  private cleanSpaceKey: string | null = null;
  private vectorGeneration = 1;
  private graphGeneration = 1;
  private vectorSlab: NormalizedVectorSlab | null = null;
  private graphCache = new Map<string, { generation: number; matrix: SparseTransition; edgeCount: number }>();
  private quantizeThreshold: number;

  constructor(
    readonly dataDir: string,
    options: { readonly quantizeThreshold?: number } = {},
  ) {
    this.quantizeThreshold = options.quantizeThreshold ?? 10_000;
    const storeDir = join(dataDir, "store");
    this.dbPath = join(dataDir, NATIVE_RETRIEVAL_STORE_REL);
    const legacyPgData = join(storeDir, "pgdata");

    assertNotSymlink(dataDir);
    assertNotSymlink(storeDir);
    assertNotSymlink(this.dbPath);
    assertNotSymlink(legacyPgData);

    mkdirSync(storeDir, { recursive: true, mode: 0o700 });

    let migrated = false;
    if (existsSync(legacyPgData) && !existsSync(this.dbPath)) {
      const st = lstatSync(legacyPgData);
      if (st.isDirectory()) {
        rmSync(legacyPgData, { recursive: true, force: true });
        migrated = true;
      }
    }
    this.migratedFromPglite = migrated;

    this.db = new Database(this.dbPath);
    try {
      this.db.exec("PRAGMA busy_timeout = 0");
      this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec("PRAGMA synchronous = NORMAL");
      this.db.exec("PRAGMA foreign_keys = ON");
      // Freed pages must never keep text or vectors removed by provenance erasure.
      this.db.exec("PRAGMA secure_delete = ON");
      this.db.exec("PRAGMA temp_store = MEMORY");
      this.db.exec("PRAGMA cache_size = -8192");
      chmodSync(this.dbPath, 0o600);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  initialize(): void {
    const versionTable = this.db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'",
      )
      .get();
    if (versionTable !== null) {
      const versions = this.db
        .query<{ version: number }, []>("SELECT version FROM schema_migrations")
        .all();
      if (versions.some((row) => row.version !== 1 && row.version !== 2 && row.version !== 3)) {
        throw new PortError("config_invalid", "unsupported retrieval SQL schema version", false);
      }
    }
    this.db.exec(SCHEMA_SQL);
    this.db.transaction(() => {
      this.db.exec("INSERT OR IGNORE INTO schema_migrations(version) VALUES (1), (2), (3)");
      this.setMeta("schema", 3);
    }).immediate();

    const legacy = ["docs.json", "graph.json"].some((name) =>
      existsSync(join(this.dataDir, "store", name)),
    );
    if (legacy && this.meta("rebuilt") === null) {
      this.setMeta("migration_required", true);
    }
  }

  private stmt(sql: string): Statement {
    let compiled = this.stmts.get(sql);
    if (compiled === undefined) {
      compiled = this.db.query(sql);
      this.stmts.set(sql, compiled);
    }
    return compiled;
  }

  invalidateSpaceCache(): void {
    this.cleanSpaceKey = null;
  }

  invalidateVectorSlab(): void {
    this.vectorGeneration += 1;
    if (this.vectorSlab !== null) {
      this.vectorSlab.zeroOut();
      this.vectorSlab = null;
    }
  }

  invalidateGraphCache(): void {
    this.graphGeneration += 1;
    this.graphCache.clear();
  }

  /** Run a raw SQL statement returning rows (for diagnostics, migrations, and tests). */
  queryRows<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): SqlQueryRows<T> {
    const trimmed = sql.trimStart();
    const returnsRows = /^(?:SELECT|WITH|PRAGMA|EXPLAIN)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed);
    const statement = this.db.query(sql);
    if (returnsRows) {
      const rows = statement.all(...(params as never[])) as T[];
      return { rows };
    }
    statement.run(...(params as never[]));
    return { rows: [] };
  }

  execSql(sql: string): void {
    this.db.exec(sql);
    this.cleanSpaceKey = null;
    if (/^\s*ROLLBACK\b/i.test(sql)) {
      this.embedCache.clear();
      this.invalidateVectorSlab();
      this.invalidateGraphCache();
    }
  }

  beginImmediate(): void {
    this.cleanSpaceKey = null;
    this.db.exec("BEGIN IMMEDIATE");
  }

  commit(): void {
    this.db.exec("COMMIT");
  }

  rollback(): void {
    try {
      this.db.exec("ROLLBACK");
    } finally {
      this.cleanSpaceKey = null;
      this.embedCache.clear();
      this.invalidateVectorSlab();
      this.invalidateGraphCache();
    }
  }

  transaction<T>(fn: () => T): T {
    this.cleanSpaceKey = null;
    return this.db.transaction(fn).immediate();
  }

  meta(key: string): unknown {
    const row = this.stmt("SELECT value FROM retrieval_meta WHERE key = ?").get(key) as
      | { value: string }
      | null;
    if (row === null) return null;
    return JSON.parse(row.value) as unknown;
  }

  setMeta(key: string, value: unknown): void {
    if (key === "space") {
      this.cleanSpaceKey = null;
      this.invalidateVectorSlab();
    }
    this.stmt(
      "INSERT INTO retrieval_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(key, JSON.stringify(value));
  }

  deleteMetaKeys(keys: readonly string[]): void {
    if (keys.length === 0) return;
    if (keys.includes("space")) {
      this.cleanSpaceKey = null;
      this.invalidateVectorSlab();
    }
    const del = this.stmt("DELETE FROM retrieval_meta WHERE key = ?");
    for (const key of keys) del.run(key);
  }

  getDoc(docId: string): RetrievalDoc | null {
    const row = this.stmt("SELECT doc FROM retrieval_docs WHERE doc_id = ?").get(docId) as
      | { doc: string }
      | null;
    return row === null ? null : (JSON.parse(row.doc) as RetrievalDoc);
  }

  hasDoc(docId: string): boolean {
    return this.stmt("SELECT 1 FROM retrieval_docs WHERE doc_id = ?").get(docId) !== null;
  }

  prepareIncomingRebuildTable(): void {
    this.db.exec(`
      CREATE TEMP TABLE IF NOT EXISTS incoming_rebuild_docs (
        doc_id TEXT PRIMARY KEY,
        doc TEXT NOT NULL
      );
      DELETE FROM incoming_rebuild_docs;
    `);
  }

  dropIncomingRebuildTable(): void {
    this.db.exec("DROP TABLE IF EXISTS incoming_rebuild_docs");
  }

  stageIncomingRebuildBatch(entries: readonly { readonly doc_id: string; readonly doc: string }[]): void {
    if (entries.length === 0) return;
    const stmt = this.stmt(
      "INSERT INTO incoming_rebuild_docs(doc_id, doc) VALUES (?, ?) ON CONFLICT(doc_id) DO UPDATE SET doc = excluded.doc",
    );
    for (const entry of entries) {
      stmt.run(entry.doc_id, entry.doc);
    }
  }

  computeIncomingRebuildIdentity(chunkingId: string, snapshotId: string | null, space: EmbeddingSpace | null): string {
    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update(`{"chunking":${canonicalJson(chunkingId)},"docs":[`);
    let last = "";
    let first = true;
    const pageStmt = this.db.query<{ doc_id: string; doc: string }, [string]>(
      "SELECT doc_id, doc FROM incoming_rebuild_docs WHERE doc_id > ? ORDER BY doc_id ASC LIMIT 200",
    );
    for (;;) {
      const rows = pageStmt.all(last);
      if (rows.length === 0) break;
      for (const row of rows) {
        if (!first) hasher.update(",");
        first = false;
        hasher.update(canonicalJson(JSON.parse(row.doc) as RetrievalDoc));
        last = row.doc_id;
      }
    }
    hasher.update(`],"snapshot_id":${canonicalJson(snapshotId)},"space":${canonicalJson(space)}}`);
    return hasher.digest("hex");
  }

  commitIncomingRebuildStagingIfChanged(identity: string): boolean {
    const prior = this.meta("rebuild_identity");
    if (prior === identity) return false;
    this.db.exec("DELETE FROM rebuild_docs");
    const insertDoc = this.stmt("INSERT INTO rebuild_docs(doc_id, doc) VALUES (?, ?)");
    const insertProv = this.stmt("INSERT OR IGNORE INTO rebuild_doc_provenance(prov, doc_id) VALUES (?, ?)");
    const rows = this.db
      .query<{ doc_id: string; doc: string }, []>("SELECT doc_id, doc FROM incoming_rebuild_docs")
      .all();
    for (const row of rows) {
      insertDoc.run(row.doc_id, row.doc);
      const parsed = JSON.parse(row.doc) as RetrievalDoc;
      for (const prov of new Set(parsed.provenance)) {
        insertProv.run(prov, row.doc_id);
      }
    }
    this.setMeta("rebuild_identity", identity);
    return true;
  }

  listDocsPage(afterDocId: string, limit: number): RetrievalDoc[] {
    const rows = this.stmt(
      "SELECT doc FROM retrieval_docs WHERE doc_id > ? ORDER BY doc_id ASC LIMIT ?",
    ).all(afterDocId, limit) as Array<{ doc: string }>;
    return rows.map((row) => JSON.parse(row.doc) as RetrievalDoc);
  }

  hasAnyDocs(): boolean {
    return this.stmt("SELECT 1 FROM retrieval_docs LIMIT 1").get() !== null;
  }

  hasAnyEmbeddedChunks(): boolean {
    return this.stmt("SELECT 1 FROM retrieval_chunks WHERE embedding IS NOT NULL LIMIT 1").get() !== null;
  }

  retainedSize(excludeIds: readonly string[] = []): NativeCorpusSize {
    if (excludeIds.length === 0) {
      const docRow = this.stmt(
        `SELECT
           coalesce(sum(length(CAST(title AS BLOB)) + length(CAST(body AS BLOB))), 0) AS text_bytes,
           coalesce(sum(length(CAST(doc AS BLOB))), 0) AS payload_bytes,
           count(*) AS documents
         FROM retrieval_docs`,
      ).get() as { text_bytes: number; payload_bytes: number; documents: number };
      const linkRow = this.stmt(
        "SELECT count(*) AS links FROM retrieval_doc_subjects",
      ).get() as { links: number };
      const chunkRow = this.stmt(
        "SELECT count(*) AS chunks FROM retrieval_chunks",
      ).get() as { chunks: number };
      return {
        text_bytes: docRow.text_bytes,
        payload_bytes: docRow.payload_bytes * 2,
        documents: docRow.documents,
        chunks: chunkRow.chunks,
        links: linkRow.links,
      };
    }

    const jsonIds = JSON.stringify(excludeIds);
    const docRow = this.stmt(
      `SELECT
         coalesce(sum(length(CAST(title AS BLOB)) + length(CAST(body AS BLOB))), 0) AS text_bytes,
         coalesce(sum(length(CAST(doc AS BLOB))), 0) AS payload_bytes,
         count(*) AS documents
       FROM retrieval_docs
       WHERE doc_id NOT IN (SELECT value FROM json_each(?))`,
    ).get(jsonIds) as { text_bytes: number; payload_bytes: number; documents: number };
    const linkRow = this.stmt(
      `SELECT count(*) AS links FROM retrieval_doc_subjects
       WHERE doc_id NOT IN (SELECT value FROM json_each(?))`,
    ).get(jsonIds) as { links: number };
    const chunkRow = this.stmt(
      `SELECT count(*) AS chunks FROM retrieval_chunks
       WHERE doc_id NOT IN (SELECT value FROM json_each(?))`,
    ).get(jsonIds) as { chunks: number };
    return {
      text_bytes: docRow.text_bytes,
      payload_bytes: docRow.payload_bytes * 2,
      documents: docRow.documents,
      chunks: chunkRow.chunks,
      links: linkRow.links,
    };
  }

  healthCounts(): NativeHealthCounts {
    const docRow = this.stmt(
      `SELECT
         count(*) AS documents,
         coalesce(sum(length(CAST(title AS BLOB)) + length(CAST(body AS BLOB))), 0) AS text_bytes
       FROM retrieval_docs`,
    ).get() as { documents: number; text_bytes: number };
    const chunkRow = this.stmt(
      `SELECT
         coalesce(sum(CASE WHEN embedding IS NULL THEN 1 ELSE 0 END), 0) AS backlog_depth,
         coalesce(sum(CASE WHEN embedding IS NULL AND embedded_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS phantoms
       FROM retrieval_chunks`,
    ).get() as { backlog_depth: number; phantoms: number };
    return {
      documents: docRow.documents,
      text_bytes: docRow.text_bytes,
      backlog_depth: chunkRow.backlog_depth,
      phantoms: chunkRow.phantoms,
    };
  }

  /**
   * Upsert one document, preserving existing chunks and vectors (0 ms no-op)
   * when title and body are unchanged (metadata/frontmatter-only edits).
   */
  writeDoc(
    doc: RetrievalDoc,
    chunking: NativeChunkingParams,
    options: {
      readonly knownEmpty?: boolean;
      readonly cacheSpace?: EmbeddingSpace | null;
      readonly now?: string;
    } = {},
  ): { readonly chunksRewritten: boolean; readonly cacheHits: number } {
    this.cleanSpaceKey = null;
    const knownEmpty = options.knownEmpty === true;
    const existing = knownEmpty
      ? null
      : (this.stmt(
          "SELECT rowid, title, body, sensitivity, kind, occurred_at_ms FROM retrieval_docs WHERE doc_id = ?",
        ).get(doc.doc_id) as {
          rowid: number;
          title: string;
          body: string;
          sensitivity: number | null;
          kind: string;
          occurred_at_ms: number | null;
        } | null);

    const serialized = JSON.stringify(doc);
    const sensitivityNum = doc.sensitivity === null ? null : SENSITIVITY_ORDER[doc.sensitivity];
    const occurredMs = parseInstantMs(doc.occurred_at);
    const occurredMsSql = Number.isNaN(occurredMs) ? null : occurredMs;
    const subjectsJson = JSON.stringify(doc.subjects);
    const provenanceJson = JSON.stringify(doc.provenance);
    const metaCanonical = docMetadataCanonical(doc);

    const textUnchanged =
      existing !== null && existing.title === doc.title && existing.body === doc.text;

    let chunksRewritten = false;
    let cacheHits = 0;

    if (textUnchanged) {
      // Metadata-only update: keep rowid, FTS5 postings, trigrams, and chunk vectors intact.
      this.stmt(
        `UPDATE retrieval_docs
         SET doc = ?, metadata_canonical = ?, sensitivity = ?, kind = ?,
             subjects = ?, provenance = ?, occurred_at = ?, occurred_at_ms = ?, updated_at = ?
         WHERE doc_id = ?`,
      ).run(
        serialized,
        metaCanonical,
        sensitivityNum,
        doc.kind,
        subjectsJson,
        provenanceJson,
        doc.occurred_at,
        occurredMsSql,
        doc.updated_at,
        doc.doc_id,
      );
      if (
        existing.sensitivity !== sensitivityNum ||
        existing.kind !== doc.kind ||
        existing.occurred_at_ms !== occurredMsSql
      ) {
        this.invalidateVectorSlab();
      }
    } else {
      const titleSha = sha256Hex(doc.title);
      const textSha = sha256Hex(doc.text);
      if (existing !== null) {
        this.stmt("DELETE FROM retrieval_fts WHERE rowid = ?").run(existing.rowid);
        this.stmt("DELETE FROM retrieval_title_trigrams WHERE doc_id = ?").run(doc.doc_id);
        this.stmt(
          `UPDATE retrieval_docs
           SET doc = ?, title = ?, body = ?, title_sha256 = ?, text_sha256 = ?,
               metadata_canonical = ?, sensitivity = ?, kind = ?, subjects = ?,
               provenance = ?, occurred_at = ?, occurred_at_ms = ?, updated_at = ?
           WHERE doc_id = ?`,
        ).run(
          serialized,
          doc.title,
          doc.text,
          titleSha,
          textSha,
          metaCanonical,
          sensitivityNum,
          doc.kind,
          subjectsJson,
          provenanceJson,
          doc.occurred_at,
          occurredMsSql,
          doc.updated_at,
          doc.doc_id,
        );
        this.stmt(
          "INSERT INTO retrieval_fts(rowid, doc_id, title, body) VALUES (?, ?, ?, ?)",
        ).run(existing.rowid, doc.doc_id, doc.title, doc.text);
      } else {
        this.stmt(
          `INSERT INTO retrieval_docs (
             doc_id, doc, title, body, title_sha256, text_sha256, metadata_canonical,
             sensitivity, kind, subjects, provenance, occurred_at, occurred_at_ms, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          doc.doc_id,
          serialized,
          doc.title,
          doc.text,
          titleSha,
          textSha,
          metaCanonical,
          sensitivityNum,
          doc.kind,
          subjectsJson,
          provenanceJson,
          doc.occurred_at,
          occurredMsSql,
          doc.updated_at,
        );
        const rowid = (
          this.stmt("SELECT rowid FROM retrieval_docs WHERE doc_id = ?").get(doc.doc_id) as {
            rowid: number;
          }
        ).rowid;
        this.stmt(
          "INSERT INTO retrieval_fts(rowid, doc_id, title, body) VALUES (?, ?, ?, ?)",
        ).run(rowid, doc.doc_id, doc.title, doc.text);
      }

      const trigrams = extractTrigrams(doc.title);
      if (trigrams.length > 0) {
        const insertTri = this.stmt(
          "INSERT OR IGNORE INTO retrieval_title_trigrams(trigram, doc_id) VALUES (?, ?)",
        );
        for (const tri of trigrams) insertTri.run(tri, doc.doc_id);
      }

      cacheHits = this.writeChunks(doc, chunking, {
        knownEmpty,
        ...(options.cacheSpace === undefined ? {} : { cacheSpace: options.cacheSpace }),
        ...(options.now === undefined ? {} : { now: options.now }),
      });
      chunksRewritten = true;
    }

    // Refresh subject index, provenance index, and entity edges.
    if (!knownEmpty) {
      this.stmt("DELETE FROM retrieval_doc_subjects WHERE doc_id = ?").run(doc.doc_id);
      this.stmt("DELETE FROM retrieval_doc_provenance WHERE doc_id = ?").run(doc.doc_id);
      this.stmt("DELETE FROM entity_edges WHERE source = ?").run(doc.doc_id);
    }

    const uniqueSubjects = [...new Set(doc.subjects)];
    if (uniqueSubjects.length > 0) {
      const insertSubj = this.stmt(
        "INSERT OR IGNORE INTO retrieval_doc_subjects(subject, doc_id) VALUES (?, ?)",
      );
      const insertEdge = this.stmt(
        "INSERT OR REPLACE INTO entity_edges(source, target, payload) VALUES (?, ?, ?)",
      );
      for (const subject of uniqueSubjects) {
        insertSubj.run(subject, doc.doc_id);
        const edge: NativeStoredEdge = {
          from: doc.doc_id,
          to: subject,
          type: "subject",
          weight: 1,
          valid_from: doc.occurred_at,
          valid_to: null,
          provenance: [...doc.provenance],
        };
        insertEdge.run(doc.doc_id, subject, JSON.stringify(edge));
      }
    }

    const uniqueProv = [...new Set(doc.provenance)];
    if (uniqueProv.length > 0) {
      const insertProv = this.stmt(
        "INSERT OR IGNORE INTO retrieval_doc_provenance(prov, doc_id) VALUES (?, ?)",
      );
      for (const prov of uniqueProv) insertProv.run(prov, doc.doc_id);
    }

    this.invalidateGraphCache();
    return { chunksRewritten, cacheHits };
  }

  /**
   * Cut and persist chunks for a document. When cacheSpace is supplied, any
   * chunk whose (space, content_hash) already exists in chunk_embedding_cache
   * is hydrated immediately with zero embedding calls.
   */
  writeChunks(
    doc: RetrievalDoc,
    chunking: NativeChunkingParams,
    options: {
      readonly knownEmpty?: boolean;
      readonly cacheSpace?: EmbeddingSpace | null;
      readonly now?: string;
    } = {},
  ): number {
    this.cleanSpaceKey = null;
    this.invalidateVectorSlab();
    if (options.knownEmpty !== true) {
      this.stmt("DELETE FROM retrieval_chunks WHERE doc_id = ?").run(doc.doc_id);
    }
    const chunks: readonly PrecomputedChunk[] =
      chunking.precomputed ??
      chunkDocumentDeterministic(doc, {
        tokens: chunking.tokens,
        overlap: chunking.overlap,
        mode: chunking.mode ?? "plain",
        ...(chunking.countTokens === undefined ? {} : { countTokens: chunking.countTokens }),
      });

    const space = options.cacheSpace ?? null;
    const now = options.now ?? null;
    const insertChunk = this.stmt(
      `INSERT INTO retrieval_chunks (
         chunk_id, doc_id, chunk_index, body, content_hash, revision, embedding, dims, space, embedded_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    let cacheHits = 0;
    for (const chunk of chunks) {
      let blob: Uint8Array | null = null;
      let dims: number | null = null;
      let chunkSpace: string | null = null;
      let embeddedAt: string | null = null;

      if (space !== null) {
        const cached = this.lookupCachedVector(space.id, space.dims, chunk.content_hash);
        if (cached !== null) {
          blob = encodeFloat32Blob(cached);
          dims = space.dims;
          chunkSpace = space.id;
          embeddedAt = now ?? new Date().toISOString();
          cacheHits += 1;
        }
      }

      insertChunk.run(
        chunk.chunk_id,
        doc.doc_id,
        chunk.index,
        chunk.text,
        chunk.content_hash,
        crypto.randomUUID(),
        blob,
        dims,
        chunkSpace,
        embeddedAt,
      );
    }
    return cacheHits;
  }

  lookupCachedVector(spaceId: string, dims: number, contentHash: string): Float32Array | null {
    const mem = this.embedCache.get(spaceId, contentHash);
    if (mem !== undefined && mem.length === dims) return mem;

    const row = this.stmt(
      "SELECT embedding, dims FROM chunk_embedding_cache WHERE space = ? AND content_hash = ?",
    ).get(spaceId, contentHash) as { embedding: Uint8Array; dims: number } | null;
    if (row === null || row.dims !== dims) return null;
    const vec = decodeFloat32Blob(row.embedding, dims);
    this.embedCache.set(spaceId, contentHash, vec);
    return vec;
  }

  lookupCachedVectorsBatch(
    spaceId: string,
    dims: number,
    contentHashes: readonly string[],
  ): Record<string, Float32Array> {
    const result: Record<string, Float32Array> = {};
    for (const hash of contentHashes) {
      if (hash in result) continue;
      const vec = this.lookupCachedVector(spaceId, dims, hash);
      if (vec !== null) result[hash] = vec;
    }
    return result;
  }

  putCachedVector(spaceId: string, contentHash: string, vector: Float32Array, now: string): void {
    const blob = encodeFloat32Blob(vector);
    this.stmt(
      `INSERT INTO chunk_embedding_cache(space, content_hash, dims, embedding, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(space, content_hash) DO UPDATE SET
         dims = excluded.dims,
         embedding = excluded.embedding,
         created_at = excluded.created_at`,
    ).run(spaceId, contentHash, vector.length, blob, now);
    this.embedCache.set(spaceId, contentHash, vector);
  }

  /** Remove cache entries no longer referenced by any live chunk. */
  pruneOrphanedEmbeddingCache(): void {
    this.db.exec(
      `DELETE FROM chunk_embedding_cache
       WHERE NOT EXISTS (
         SELECT 1 FROM retrieval_chunks c
         WHERE c.space = chunk_embedding_cache.space
           AND c.content_hash = chunk_embedding_cache.content_hash
           AND c.embedding IS NOT NULL
       )`,
    );
    this.embedCache.clear();
  }

  clearEmbeddingCache(): void {
    this.db.exec("DELETE FROM chunk_embedding_cache");
    this.embedCache.clear();
  }

  /** Persist a batch of newly computed embeddings for chunks whose revision is still current. */
  persistEmbeddings(
    items: readonly { readonly chunk_id: string; readonly revision: string; readonly content_hash: string; readonly vector: Float32Array }[],
    space: EmbeddingSpace,
    now: string,
  ): string[] {
    if (items.length === 0) return [];
    const updated: string[] = [];
    const updateStmt = this.stmt(
      `UPDATE retrieval_chunks
       SET embedding = ?, dims = ?, space = ?, embedded_at = ?
       WHERE chunk_id = ? AND revision = ?`,
    );
    for (const item of items) {
      const blob = encodeFloat32Blob(item.vector);
      const res = updateStmt.run(blob, space.dims, space.id, now, item.chunk_id, item.revision);
      if (res.changes > 0) {
        updated.push(item.chunk_id);
        this.putCachedVector(space.id, item.content_hash, item.vector, now);
      }
    }
    if (updated.length > 0) {
      this.cleanSpaceKey = null;
      this.invalidateVectorSlab();
    }
    return updated;
  }

  injectPhantom(docId: string, now: string): void {
    this.cleanSpaceKey = null;
    this.invalidateVectorSlab();
    this.stmt("UPDATE retrieval_chunks SET embedding = NULL, dims = NULL, embedded_at = ? WHERE doc_id = ?").run(
      now,
      docId,
    );
  }

  clearActiveDocs(): void {
    this.cleanSpaceKey = null;
    this.invalidateVectorSlab();
    this.invalidateGraphCache();
    this.db.exec(`
      DELETE FROM retrieval_fts;
      DELETE FROM retrieval_docs;
      DELETE FROM retrieval_meta WHERE key IN ('space', 'checkpoint', 'refusal');
    `);
  }

  /**
   * Resolve exact verified scope doc_id set when document-scope/v1 or subjects
   * filters are active. Returns null when no doc-id allowlist is needed.
   */
  resolveAllowedDocIds(query: RetrievalQuery): Set<string> | null {
    const ceilingNum = SENSITIVITY_ORDER[query.ceiling];
    const kindSet = query.scope.kinds === undefined ? null : new Set(query.scope.kinds);
    const subjectSet = query.scope.subjects === undefined ? null : new Set(query.scope.subjects);
    const sinceMs = query.scope.since === undefined ? null : Date.parse(query.scope.since);
    const untilMs = query.scope.until === undefined ? null : Date.parse(query.scope.until);

    if (query.scope.documents !== undefined) {
      if (query.scope.documents.length === 0) return new Set();
      if (kindSet !== null && kindSet.size === 0) return new Set();
      if (subjectSet !== null && subjectSet.size === 0) return new Set();

      const permittedById = new Map<string, RetrievalDocumentScope>();
      for (const entry of query.scope.documents) {
        permittedById.set(entry.doc_id, entry);
      }
      const allowed = new Set<string>();
      const ids = [...permittedById.keys()];
      for (const group of chunkSlices(ids, LOOKUP_CHUNK)) {
        const rows = this.db
          .query<
            {
              doc_id: string;
              title_sha256: string;
              text_sha256: string;
              metadata_canonical: string;
              sensitivity: number | null;
              kind: RetrievalDocKind;
              subjects: string;
              occurred_at_ms: number | null;
            },
            string[]
          >(
            `SELECT doc_id, title_sha256, text_sha256, metadata_canonical, sensitivity, kind, subjects, occurred_at_ms
             FROM retrieval_docs
             WHERE doc_id IN (${placeholders(group.length)})`,
          )
          .all(...group);
        for (const row of rows) {
          if (row.sensitivity === null || row.sensitivity > ceilingNum) continue;
          if (kindSet !== null && !kindSet.has(row.kind)) continue;
          if (sinceMs !== null && (row.occurred_at_ms === null || row.occurred_at_ms < sinceMs)) continue;
          if (untilMs !== null && (row.occurred_at_ms === null || row.occurred_at_ms >= untilMs)) continue;
          const permitted = permittedById.get(row.doc_id);
          if (permitted === undefined) continue;
          if (
            row.title_sha256 !== permitted.title_sha256 ||
            row.text_sha256 !== permitted.text_sha256 ||
            row.metadata_canonical !== canonicalJson(permitted.metadata)
          ) {
            continue;
          }
          if (subjectSet !== null) {
            const docSubjects = JSON.parse(row.subjects) as string[];
            if (!docSubjects.some((s) => subjectSet.has(s))) continue;
          }
          allowed.add(row.doc_id);
        }
      }
      return allowed;
    }

    if (subjectSet !== null) {
      if (subjectSet.size === 0) return new Set();
      const subjects = [...subjectSet];
      const allowed = new Set<string>();
      for (const group of chunkSlices(subjects, LOOKUP_CHUNK)) {
        const rows = this.db
          .query<{ doc_id: string }, string[]>(
            `SELECT DISTINCT doc_id FROM retrieval_doc_subjects WHERE subject IN (${placeholders(group.length)})`,
          )
          .all(...group);
        for (const row of rows) allowed.add(row.doc_id);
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
    if (query.scope.kinds?.length === 0 || query.scope.subjects?.length === 0) {
      return { sql: "0", bindings: [], empty: true };
    }
    if (allowedDocIds !== null && allowedDocIds.size === 0) {
      return { sql: "0", bindings: [], empty: true };
    }

    const clauses: string[] = [
      `${alias}.sensitivity IS NOT NULL`,
      `${alias}.sensitivity <= ?`,
    ];
    const bindings: (string | number)[] = [SENSITIVITY_ORDER[query.ceiling]];

    if (allowedDocIds !== null) {
      if (allowedDocIds.size <= LOOKUP_CHUNK) {
        clauses.push(`${alias}.doc_id IN (${placeholders(allowedDocIds.size)})`);
        bindings.push(...allowedDocIds);
      } else {
        clauses.push(`${alias}.doc_id IN (SELECT value FROM json_each(?))`);
        bindings.push(JSON.stringify([...allowedDocIds]));
      }
    }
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

  /**
   * Scope-first lexical retrieval combining FTS5 BM25 + indexed title trigram
   * typo rescue (matching pg_trgm similarity >= 0.2).
   */
  lexical(query: RetrievalQuery, precomputedAllowed?: ReadonlySet<string> | null): NativeCandidateRow[] {
    const allowed = precomputedAllowed === undefined ? this.resolveAllowedDocIds(query) : precomputedAllowed;
    const scope = this.buildSqlScope(query, allowed, "d");
    if (scope.empty) return [];

    const windowLimit = Math.min(200, Math.max(50, query.limit * 5));
    const trimmed = query.text.trim();

    if (trimmed.length === 0) {
      const rows = this.db
        .query<{ doc: string }, (string | number)[]>(
          `SELECT d.doc FROM retrieval_docs d
           WHERE ${scope.sql}
           ORDER BY d.doc_id ASC
           LIMIT ?`,
        )
        .all(...scope.bindings, windowLimit);
      return rows.map((row) => ({ doc: JSON.parse(row.doc) as RetrievalDoc, score: 0 }));
    }

    const queryTrigrams = extractTrigrams(trimmed);
    const byDoc = new Map<string, { doc: RetrievalDoc; score: number }>();

    const ftsQuery = toFtsQuery(trimmed);
    if (ftsQuery.length > 0) {
      const ftsRows = this.db
        .query<{ doc_id: string; doc: string; score: number }, (string | number)[]>(
          `SELECT d.doc_id, d.doc, -(bm25(retrieval_fts, 0, 4.0, 1.0)) AS score
           FROM retrieval_fts
           JOIN retrieval_docs d ON d.rowid = retrieval_fts.rowid
           WHERE retrieval_fts MATCH ? AND ${scope.sql}
           ORDER BY score DESC, d.doc_id ASC
           LIMIT ?`,
        )
        .all(ftsQuery, ...scope.bindings, windowLimit);
      for (const row of ftsRows) {
        const doc = JSON.parse(row.doc) as RetrievalDoc;
        const sim =
          queryTrigrams.length > 0
            ? trigramSimilarity(queryTrigrams, extractTrigrams(doc.title))
            : 0;
        const base = Number.isFinite(row.score) ? Math.max(0, row.score) : 0;
        byDoc.set(row.doc_id, { doc, score: base + sim * 0.1 });
      }
    }

    // Indexed title trigram candidate rescue when FTS returned sparse/zero matches (typos).
    if (queryTrigrams.length > 0 && byDoc.size < Math.max(query.limit * 2, 20)) {
      const triCandidates = this.db
        .query<{ doc_id: string; doc: string; shared: number }, (string | number)[]>(
          `SELECT d.doc_id, d.doc, count(*) AS shared
           FROM retrieval_title_trigrams t
           JOIN retrieval_docs d ON d.doc_id = t.doc_id
           WHERE t.trigram IN (SELECT value FROM json_each(?)) AND ${scope.sql}
           GROUP BY d.doc_id
           ORDER BY shared DESC, d.doc_id ASC
           LIMIT ?`,
        )
        .all(JSON.stringify(queryTrigrams), ...scope.bindings, windowLimit);

      for (const row of triCandidates) {
        if (byDoc.has(row.doc_id)) continue;
        const doc = JSON.parse(row.doc) as RetrievalDoc;
        const titleTrigrams = extractTrigrams(doc.title);
        const sim = trigramSimilarity(queryTrigrams, titleTrigrams);
        if (sim >= TRIGRAM_SIMILARITY_THRESHOLD) {
          byDoc.set(row.doc_id, { doc, score: sim * 0.1 });
        }
      }
    }

    const out: NativeCandidateRow[] = [...byDoc.values()].map(({ doc, score }) => ({ doc, score }));
    out.sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return compareDocIdAsc(left.doc.doc_id, right.doc.doc_id);
    });
    return out.slice(0, windowLimit);
  }

  /** Lazily build or return the generation-cached NormalizedVectorSlab. */
  ensureVectorSlab(space: EmbeddingSpace): NormalizedVectorSlab {
    if (
      this.vectorSlab !== null &&
      this.vectorSlab.spaceId === space.id &&
      this.vectorSlab.dims === space.dims &&
      this.vectorSlab.generation === this.vectorGeneration
    ) {
      return this.vectorSlab;
    }

    const rows = this.stmt(
      `SELECT c.chunk_id, c.doc_id, c.chunk_index, c.embedding, c.dims,
              d.sensitivity, d.kind, d.occurred_at_ms
       FROM retrieval_chunks c
       JOIN retrieval_docs d ON d.doc_id = c.doc_id
       WHERE c.space = ? AND c.embedding IS NOT NULL
       ORDER BY c.doc_id ASC, c.chunk_index ASC`,
    ).all(space.id) as Array<{
      chunk_id: string;
      doc_id: string;
      chunk_index: number;
      embedding: Uint8Array;
      dims: number | null;
      sensitivity: number | null;
      kind: RetrievalDocKind;
      occurred_at_ms: number | null;
    }>;

    const entries: VectorSlabEntry[] = [];
    for (const row of rows) {
      if (row.dims !== null && row.dims !== space.dims) continue;
      if (row.embedding.byteLength !== space.dims * 4) continue;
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

    const slab = NormalizedVectorSlab.build(entries, space.id, space.dims, this.vectorGeneration, {
      quantizeThreshold: this.quantizeThreshold,
    });
    this.vectorSlab = slab;
    return slab;
  }

  /**
   * Scope-first vector search over the cached NormalizedVectorSlab.
   * Zero SQL vector deserialization on warm queries.
   */
  vector(
    query: RetrievalQuery,
    queryVector: Float32Array,
    space: EmbeddingSpace,
    precomputedAllowed?: ReadonlySet<string> | null,
    includeVectors = false,
  ): { readonly rows: NativeCandidateRow[]; readonly evaluated: number; readonly usedInt8Prefilter: boolean } {
    if (!Number.isInteger(space.dims) || space.dims < 1 || space.dims > 4096) {
      throw new PortError("config_invalid", "invalid vector dimensions", false);
    }
    if (query.scope.kinds?.length === 0 || query.scope.subjects?.length === 0) {
      return { rows: [], evaluated: 0, usedInt8Prefilter: false };
    }
    const allowed = precomputedAllowed === undefined ? this.resolveAllowedDocIds(query) : precomputedAllowed;
    if (allowed !== null && allowed.size === 0) {
      return { rows: [], evaluated: 0, usedInt8Prefilter: false };
    }

    let kindMask = 0;
    if (query.scope.kinds === undefined) {
      kindMask = KIND_BIT.page | KIND_BIT.event | KIND_BIT.claim;
    } else {
      for (const kind of query.scope.kinds) kindMask |= KIND_BIT[kind];
    }

    const filter: VectorSearchFilter = {
      ceiling: SENSITIVITY_ORDER[query.ceiling],
      kindMask,
      sinceMs: query.scope.since === undefined ? null : Date.parse(query.scope.since),
      untilMs: query.scope.until === undefined ? null : Date.parse(query.scope.until),
      allowedDocIds: allowed,
    };

    const windowLimit = Math.min(200, Math.max(50, query.limit * 5));
    const slab = this.ensureVectorSlab(space);
    const result = slab.search(queryVector, filter, windowLimit);
    if (result.hits.length === 0) {
      return { rows: [], evaluated: result.evaluated, usedInt8Prefilter: result.usedInt8Prefilter };
    }

    const chunkIds = result.hits.map((hit) => hit.chunk_id);
    const docMap = new Map<string, RetrievalDoc>();
    const bodyMap = new Map<string, string>();
    for (const group of chunkSlices(chunkIds, LOOKUP_CHUNK)) {
      const fetched = this.db
        .query<{ chunk_id: string; doc_id: string; body: string; doc: string }, string[]>(
          `SELECT c.chunk_id, c.doc_id, c.body, d.doc
           FROM retrieval_chunks c
           JOIN retrieval_docs d ON d.doc_id = c.doc_id
           WHERE c.chunk_id IN (${placeholders(group.length)})`,
        )
        .all(...group);
      for (const row of fetched) {
        bodyMap.set(row.chunk_id, row.body);
        if (!docMap.has(row.doc_id)) {
          docMap.set(row.doc_id, JSON.parse(row.doc) as RetrievalDoc);
        }
      }
    }

    const rows: NativeCandidateRow[] = [];
    for (const hit of result.hits) {
      const doc = docMap.get(hit.doc_id);
      if (doc === undefined) continue;
      const body = bodyMap.get(hit.chunk_id);
      rows.push({
        doc,
        score: hit.score,
        chunk_index: hit.chunk_index,
        ...(body === undefined ? {} : { body }),
        ...(includeVectors
          ? { vector: slab.vectors.slice(hit.index * slab.dims, (hit.index + 1) * slab.dims) }
          : {}),
      });
    }
    return {
      rows,
      evaluated: result.evaluated,
      usedInt8Prefilter: result.usedInt8Prefilter,
    };
  }

  spaceMismatch(space: EmbeddingSpace, query?: RetrievalQuery): boolean {
    const key = canonicalJson(space);
    if (this.cleanSpaceKey === key) return false;

    const mismatchRow = this.stmt(
      `SELECT EXISTS(
         SELECT 1 FROM retrieval_chunks
         WHERE embedding IS NOT NULL
           AND (space IS NULL OR space != ? OR dims IS NULL OR dims != ? OR embedded_at IS NULL)
       ) AS mismatch`,
    ).get(space.id, space.dims) as { mismatch: number };
    const stored = this.meta("space");
    const storedDiffers = stored !== null && canonicalJson(stored) !== key;

    if (mismatchRow.mismatch === 0 && !storedDiffers) {
      this.cleanSpaceKey = key;
      return false;
    }
    if (query === undefined) return true;

    const allowed = this.resolveAllowedDocIds(query);
    const scope = this.buildSqlScope(query, allowed, "d");
    if (scope.empty) return false;

    const scoped = this.db
      .query<{ vectors: number; mismatch: number }, (string | number)[]>(
        `SELECT
           EXISTS(
             SELECT 1 FROM retrieval_chunks c JOIN retrieval_docs d ON d.doc_id = c.doc_id
             WHERE ${scope.sql} AND c.embedding IS NOT NULL
           ) AS vectors,
           EXISTS(
             SELECT 1 FROM retrieval_chunks c JOIN retrieval_docs d ON d.doc_id = c.doc_id
             WHERE ${scope.sql} AND c.embedding IS NOT NULL
               AND (c.space IS NULL OR c.space != ? OR c.dims IS NULL OR c.dims != ? OR c.embedded_at IS NULL)
           ) AS mismatch`,
      )
      .get(...scope.bindings, ...scope.bindings, space.id, space.dims)!;
    return scoped.mismatch === 1 || (scoped.vectors === 1 && storedDiffers);
  }

  ensureSpace(space: EmbeddingSpace): void {
    if (!Number.isInteger(space.dims) || space.dims < 1 || space.dims > 2000) {
      throw new PortError("config_invalid", "embedding dimensions must be 1..2000", false);
    }
    const stored = this.meta("space");
    if (this.spaceMismatch(space)) {
      throw new PortError("space_mismatch", "embedding-space-mismatch; lexical fallback is available", false);
    }
    if (stored !== null && canonicalJson(stored) !== canonicalJson(space)) {
      throw new PortError("space_mismatch", "embedding-space-mismatch; lexical fallback is available", false);
    }
    if (stored === null) {
      this.setMeta("space", space);
    }
  }

  /** Pending chunks, newest updated_at first, NULL updated_at queued last. */
  pending(limit: number, only?: readonly string[]): NativePendingRow[] {
    if (only !== undefined) {
      if (only.length === 0) return [];
      if (only.length === 1) {
        return this.stmt(
          `SELECT c.chunk_id, c.doc_id, d.title, c.body, c.chunk_index, c.revision, c.content_hash
           FROM retrieval_chunks c
           JOIN retrieval_docs d ON d.doc_id = c.doc_id
           WHERE c.embedding IS NULL AND c.doc_id = ?
           ORDER BY c.chunk_index ASC
           LIMIT ?`,
        ).all(only[0]!, limit) as NativePendingRow[];
      }
      if (only.length <= LOOKUP_CHUNK) {
        return this.db
          .query<NativePendingRow, (string | number)[]>(
            `SELECT c.chunk_id, c.doc_id, d.title, c.body, c.chunk_index, c.revision, c.content_hash
             FROM retrieval_chunks c
             JOIN retrieval_docs d ON d.doc_id = c.doc_id
             WHERE c.embedding IS NULL AND c.doc_id IN (${placeholders(only.length)})
             ORDER BY (d.updated_at IS NULL) ASC, d.updated_at DESC, c.doc_id ASC, c.chunk_index ASC
             LIMIT ?`,
          )
          .all(...only, limit);
      }
      return this.db
        .query<NativePendingRow, (string | number)[]>(
          `SELECT c.chunk_id, c.doc_id, d.title, c.body, c.chunk_index, c.revision, c.content_hash
           FROM retrieval_chunks c
           JOIN retrieval_docs d ON d.doc_id = c.doc_id
           WHERE c.embedding IS NULL AND c.doc_id IN (SELECT value FROM json_each(?))
           ORDER BY (d.updated_at IS NULL) ASC, d.updated_at DESC, c.doc_id ASC, c.chunk_index ASC
           LIMIT ?`,
        )
        .all(JSON.stringify(only), limit);
    }
    return this.stmt(
      `SELECT c.chunk_id, c.doc_id, d.title, c.body, c.chunk_index, c.revision, c.content_hash
       FROM retrieval_chunks c
       JOIN retrieval_docs d ON d.doc_id = c.doc_id
       WHERE c.embedding IS NULL
       ORDER BY (d.updated_at IS NULL) ASC, d.updated_at DESC, c.doc_id ASC, c.chunk_index ASC
       LIMIT ?`,
    ).all(limit) as NativePendingRow[];
  }

  pendingCount(query?: RetrievalQuery): number {
    if (query === undefined) {
      return (
        this.stmt("SELECT count(*) AS pending FROM retrieval_chunks WHERE embedding IS NULL").get() as {
          pending: number;
        }
      ).pending;
    }
    const allowed = this.resolveAllowedDocIds(query);
    const scope = this.buildSqlScope(query, allowed, "d");
    if (scope.empty) return 0;
    return (
      this.db
        .query<{ pending: number }, (string | number)[]>(
          `SELECT count(*) AS pending
           FROM retrieval_chunks c
           JOIN retrieval_docs d ON d.doc_id = c.doc_id
           WHERE c.embedding IS NULL AND ${scope.sql}`,
        )
        .get(...scope.bindings)?.pending ?? 0
    );
  }

  hasPending(query?: RetrievalQuery, precomputedAllowed?: ReadonlySet<string> | null): boolean {
    const anyRow = this.stmt(
      "SELECT EXISTS(SELECT 1 FROM retrieval_chunks WHERE embedding IS NULL) AS pending",
    ).get() as { pending: number };
    if (anyRow.pending === 0 || query === undefined) return anyRow.pending === 1;

    const allowed = precomputedAllowed === undefined ? this.resolveAllowedDocIds(query) : precomputedAllowed;
    const scope = this.buildSqlScope(query, allowed, "d");
    if (scope.empty) return false;
    const scoped = this.db
      .query<{ pending: number }, (string | number)[]>(
        `SELECT EXISTS(
           SELECT 1 FROM retrieval_chunks c
           JOIN retrieval_docs d ON d.doc_id = c.doc_id
           WHERE c.embedding IS NULL AND ${scope.sql}
         ) AS pending`,
      )
      .get(...scope.bindings);
    return scoped?.pending === 1;
  }

  /**
   * Copy existing same-space vectors for unchanged chunks into rebuild_vectors.
   * Returns true iff every chunk of the document was already embedded with the
   * exact same title + chunk text.
   */
  reuseVectorsForRebuild(
    docId: string,
    title: string,
    chunks: readonly { readonly chunk_id: string; readonly index: number; readonly text: string }[],
  ): boolean {
    const existing = this.stmt("SELECT title FROM retrieval_docs WHERE doc_id = ?").get(docId) as
      | { title: string }
      | null;
    if (existing?.title !== title) return false;

    const stored = this.stmt(
      "SELECT chunk_id, chunk_index, body, embedding, dims FROM retrieval_chunks WHERE doc_id = ? ORDER BY chunk_index ASC",
    ).all(docId) as Array<{
      chunk_id: string;
      chunk_index: number;
      body: string;
      embedding: Uint8Array | null;
      dims: number | null;
    }>;
    if (
      stored.length !== chunks.length ||
      stored.some(
        (row, at) =>
          row.embedding === null ||
          row.dims === null ||
          row.chunk_index !== chunks[at]!.index ||
          row.body !== chunks[at]!.text,
      )
    ) {
      return false;
    }

    const insert = this.stmt(
      "INSERT OR IGNORE INTO rebuild_vectors(chunk_id, doc_id, embedding, dims) VALUES (?, ?, ?, ?)",
    );
    for (const row of stored) {
      insert.run(row.chunk_id, docId, row.embedding!, row.dims!);
    }
    return true;
  }

  /** Stage rebuild docs into rebuild_docs + rebuild_doc_provenance. */
  stageRebuildDocs(docs: readonly RetrievalDoc[]): void {
    const insertDoc = this.stmt(
      "INSERT INTO rebuild_docs(doc_id, doc) VALUES (?, ?) ON CONFLICT(doc_id) DO UPDATE SET doc = excluded.doc",
    );
    const clearProv = this.stmt("DELETE FROM rebuild_doc_provenance WHERE doc_id = ?");
    const insertProv = this.stmt(
      "INSERT OR IGNORE INTO rebuild_doc_provenance(prov, doc_id) VALUES (?, ?)",
    );
    for (const doc of docs) {
      insertDoc.run(doc.doc_id, JSON.stringify(doc));
      clearProv.run(doc.doc_id);
      for (const prov of new Set(doc.provenance)) {
        insertProv.run(prov, doc.doc_id);
      }
    }
  }

  clearRebuildStaging(): void {
    this.db.exec("DELETE FROM rebuild_docs; DELETE FROM retrieval_meta WHERE key = 'rebuild_identity'");
  }

  listRebuildDocsPage(afterDocId: string, limit: number): RetrievalDoc[] {
    const rows = this.stmt(
      "SELECT doc FROM rebuild_docs WHERE doc_id > ? ORDER BY doc_id ASC LIMIT ?",
    ).all(afterDocId, limit) as Array<{ doc: string }>;
    return rows.map((row) => JSON.parse(row.doc) as RetrievalDoc);
  }

  getRebuildVectorsForDocs(docIds: readonly string[]): Map<string, Float32Array> {
    const out = new Map<string, Float32Array>();
    if (docIds.length === 0) return out;
    for (const group of chunkSlices(docIds, LOOKUP_CHUNK)) {
      const rows = this.db
        .query<{ chunk_id: string; embedding: Uint8Array; dims: number }, string[]>(
          `SELECT chunk_id, embedding, dims FROM rebuild_vectors WHERE doc_id IN (${placeholders(group.length)})`,
        )
        .all(...group);
      for (const row of rows) {
        out.set(row.chunk_id, decodeFloat32Blob(row.embedding, row.dims));
      }
    }
    return out;
  }

  insertRebuildVectors(
    entries: readonly { readonly chunk_id: string; readonly doc_id: string; readonly vector: Float32Array }[],
  ): void {
    if (entries.length === 0) return;
    const stmt = this.stmt(
      "INSERT OR IGNORE INTO rebuild_vectors(chunk_id, doc_id, embedding, dims) VALUES (?, ?, ?, ?)",
    );
    for (const entry of entries) {
      stmt.run(entry.chunk_id, entry.doc_id, encodeFloat32Blob(entry.vector), entry.vector.length);
    }
  }

  applyRebuildVectorsToChunks(space: EmbeddingSpace, now: string): void {
    this.stmt(
      `UPDATE retrieval_chunks
       SET embedding = (SELECT v.embedding FROM rebuild_vectors v WHERE v.chunk_id = retrieval_chunks.chunk_id),
           dims = (SELECT v.dims FROM rebuild_vectors v WHERE v.chunk_id = retrieval_chunks.chunk_id),
           space = ?,
           embedded_at = ?
       WHERE EXISTS (SELECT 1 FROM rebuild_vectors v WHERE v.chunk_id = retrieval_chunks.chunk_id)`,
    ).run(space.id, now);
    this.stmt(
      `INSERT OR REPLACE INTO chunk_embedding_cache(space, content_hash, dims, embedding, created_at)
       SELECT c.space, c.content_hash, c.dims, c.embedding, c.embedded_at
       FROM retrieval_chunks c
       WHERE c.embedding IS NOT NULL AND c.space = ?`,
    ).run(space.id);
    this.pruneOrphanedEmbeddingCache();
    this.invalidateVectorSlab();
  }

  rebuildFtsIndex(): void {
    this.db.exec(`
      DELETE FROM retrieval_fts;
      INSERT INTO retrieval_fts(rowid, doc_id, title, body)
      SELECT rowid, doc_id, title, body FROM retrieval_docs;
      DELETE FROM retrieval_title_trigrams;
    `);
    const insertTri = this.stmt(
      "INSERT OR IGNORE INTO retrieval_title_trigrams(trigram, doc_id) VALUES (?, ?)",
    );
    const docs = this.stmt("SELECT doc_id, title FROM retrieval_docs").all() as Array<{
      doc_id: string;
      title: string;
    }>;
    for (const row of docs) {
      for (const tri of extractTrigrams(row.title)) {
        insertTri.run(tri, row.doc_id);
      }
    }
  }

  rebuildEntityEdges(): void {
    this.db.exec("DELETE FROM entity_edges");
    const insertEdge = this.stmt(
      "INSERT OR REPLACE INTO entity_edges(source, target, payload) VALUES (?, ?, ?)",
    );
    const rows = this.stmt("SELECT doc FROM retrieval_docs").all() as Array<{ doc: string }>;
    for (const row of rows) {
      const doc = JSON.parse(row.doc) as RetrievalDoc;
      for (const target of new Set(doc.subjects)) {
        const edge: NativeStoredEdge = {
          from: doc.doc_id,
          to: target,
          type: "subject",
          weight: 1,
          valid_from: doc.occurred_at,
          valid_to: null,
          provenance: [...doc.provenance],
        };
        insertEdge.run(doc.doc_id, target, JSON.stringify(edge));
      }
    }
    this.invalidateGraphCache();
  }

  /**
   * Logical exact-ID deletion (does not VACUUM; used by remove()).
   */
  removeByIds(ids: readonly string[]): void {
    if (ids.length === 0) return;
    this.cleanSpaceKey = null;
    this.invalidateVectorSlab();
    this.invalidateGraphCache();

    for (const group of chunkSlices(ids, LOOKUP_CHUNK)) {
      const ph = placeholders(group.length);
      const rowids = this.db
        .query<{ rowid: number }, string[]>(
          `SELECT rowid FROM retrieval_docs WHERE doc_id IN (${ph})`,
        )
        .all(...group);
      const delFts = this.stmt("DELETE FROM retrieval_fts WHERE rowid = ?");
      for (const { rowid } of rowids) delFts.run(rowid);
      this.db.query(`DELETE FROM retrieval_docs WHERE doc_id IN (${ph})`).run(...group);
      this.db.query(`DELETE FROM rebuild_docs WHERE doc_id IN (${ph})`).run(...group);
    }
    this.db.exec("DELETE FROM retrieval_meta WHERE key = 'rebuild_identity'");
    this.pruneOrphanedEmbeddingCache();
  }

  /**
   * Delete provenance-matched docs from live + private rebuild staging inside
   * the caller's active transaction. Call sealErasedEvidence() after commit.
   */
  removeByProvenanceCore(eventIds: readonly string[]): void {
    if (eventIds.length === 0) return;
    this.cleanSpaceKey = null;
    this.invalidateVectorSlab();
    this.invalidateGraphCache();

    const expanded = [...new Set(eventIds.flatMap((id) => [id, `event:${id}`]))];
    const liveIds = new Set<string>();
    const stagedIds = new Set<string>();
    for (const group of chunkSlices(expanded, LOOKUP_CHUNK)) {
      const ph = placeholders(group.length);
      for (const row of this.db
        .query<{ doc_id: string }, string[]>(
          `SELECT DISTINCT doc_id FROM retrieval_doc_provenance WHERE prov IN (${ph})`,
        )
        .all(...group)) {
        liveIds.add(row.doc_id);
      }
      for (const row of this.db
        .query<{ doc_id: string }, string[]>(
          `SELECT DISTINCT doc_id FROM rebuild_doc_provenance WHERE prov IN (${ph})`,
        )
        .all(...group)) {
        stagedIds.add(row.doc_id);
      }
    }

    if (liveIds.size > 0) {
      const list = [...liveIds];
      for (const group of chunkSlices(list, LOOKUP_CHUNK)) {
        const ph = placeholders(group.length);
        const rowids = this.db
          .query<{ rowid: number }, string[]>(
            `SELECT rowid FROM retrieval_docs WHERE doc_id IN (${ph})`,
          )
          .all(...group);
        const delFts = this.stmt("DELETE FROM retrieval_fts WHERE rowid = ?");
        for (const { rowid } of rowids) delFts.run(rowid);
        this.db.query(`DELETE FROM retrieval_docs WHERE doc_id IN (${ph})`).run(...group);
      }
    }

    if (stagedIds.size > 0) {
      const list = [...stagedIds];
      for (const group of chunkSlices(list, LOOKUP_CHUNK)) {
        const ph = placeholders(group.length);
        this.db.query(`DELETE FROM rebuild_docs WHERE doc_id IN (${ph})`).run(...group);
      }
    }

    this.db.exec("DELETE FROM retrieval_meta WHERE key = 'rebuild_identity'");
    this.pruneOrphanedEmbeddingCache();
  }

  /**
   * Provenance erasure covering both live docs and private rebuild staging,
   * followed by physical FTS rebuild, orphaned cache wipe, WAL truncate, and VACUUM.
   */
  removeByProvenance(eventIds: readonly string[]): void {
    if (eventIds.length === 0) return;
    this.transaction(() => {
      this.removeByProvenanceCore(eventIds);
    });
    this.sealErasedEvidence();
  }

  /**
   * Compact FTS5 segments, truncate WAL, and VACUUM with secure_delete=ON so
   * zero erased bytes survive on disk.
   */
  sealErasedEvidence(): void {
    this.db.exec("INSERT INTO retrieval_fts(retrieval_fts) VALUES ('rebuild')");
    const priorTimeout =
      (this.db.query("PRAGMA busy_timeout").get() as { timeout?: number } | null)?.timeout ?? 0;
    this.db.exec("PRAGMA busy_timeout = 2000");
    try {
      const checkpointBusy = () =>
        (this.db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number } | null)?.busy !== 0;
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
          `SELECT doc_id FROM retrieval_docs WHERE doc_id IN (${ph})
           UNION
           SELECT doc_id FROM rebuild_docs WHERE doc_id IN (${ph})`,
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
           WHERE EXISTS (
             SELECT 1 FROM retrieval_doc_provenance p
             WHERE p.prov = r.id OR p.prov = 'event:' || r.id
           ) OR EXISTS (
             SELECT 1 FROM rebuild_doc_provenance p
             WHERE p.prov = r.id OR p.prov = 'event:' || r.id
           )`,
        )
        .all(JSON.stringify(group));
      for (const row of rows) found.add(row.id);
    }
    return [...found].sort(compareDocIdAsc);
  }

  edges(ceiling: Sensitivity, query?: RetrievalQuery, candidateIds?: readonly string[]): NativeStoredEdge[] {
    if (candidateIds !== undefined && candidateIds.length === 0) return [];
    const effectiveQuery: RetrievalQuery = query ?? {
      text: "",
      mode: "lexical",
      scope: {},
      ceiling,
      limit: 100,
      deadline_ms: 1000,
    };
    const allowed = this.resolveAllowedDocIds(effectiveQuery);
    const scope = this.buildSqlScope(effectiveQuery, allowed, "d");
    if (scope.empty) return [];

    const bindings: (string | number)[] = [...scope.bindings];
    let candidateClause = "";
    if (candidateIds !== undefined) {
      if (candidateIds.length <= LOOKUP_CHUNK) {
        candidateClause = ` AND e.source IN (${placeholders(candidateIds.length)})`;
        bindings.push(...candidateIds);
      } else {
        candidateClause = " AND e.source IN (SELECT value FROM json_each(?))";
        bindings.push(JSON.stringify(candidateIds));
      }
    }

    const rows = this.db
      .query<{ payload: string }, (string | number)[]>(
        `SELECT e.payload
         FROM entity_edges e
         JOIN retrieval_docs d ON d.doc_id = e.source
         WHERE ${scope.sql}${candidateClause}
         ORDER BY e.source ASC, e.target ASC
         LIMIT 10001`,
      )
      .all(...bindings);
    return rows.map((row) => JSON.parse(row.payload) as NativeStoredEdge);
  }

  edgesForVerifiedSources(candidateIds: readonly string[]): NativeStoredEdge[] {
    if (candidateIds.length === 0) return [];
    const out: NativeStoredEdge[] = [];
    for (const group of chunkSlices(candidateIds, LOOKUP_CHUNK)) {
      const rows = this.db
        .query<{ payload: string }, string[]>(
          `SELECT payload FROM entity_edges
           WHERE source IN (${placeholders(group.length)})
           ORDER BY source ASC, target ASC
           LIMIT 10001`,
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

  /**
   * Return a cached undirected CSR SparseTransition matrix for all edges
   * visible at the given sensitivity ceiling, rebuilt only when graphGeneration
   * changes. When document-scope/v1 is active, builds directly over the scoped
   * edge set so zero unauthorized edges enter the matrix.
   */
  transitionMatrix(ceiling: Sensitivity, query?: RetrievalQuery): { readonly matrix: SparseTransition; readonly edgeCount: number } {
    const hasCustomScope =
      query !== undefined &&
      (query.scope.documents !== undefined ||
        query.scope.kinds !== undefined ||
        query.scope.subjects !== undefined ||
        query.scope.since !== undefined ||
        query.scope.until !== undefined);

    if (!hasCustomScope) {
      const cached = this.graphCache.get(ceiling);
      if (cached !== undefined && cached.generation === this.graphGeneration) {
        return { matrix: cached.matrix, edgeCount: cached.edgeCount };
      }
    }

    const storedEdges = this.edges(ceiling, query);
    const pprEdges: PprEdge[] = storedEdges.map((edge) => ({
      from: edge.from,
      to: edge.to,
      weight: edge.weight,
    }));
    const matrix = buildSparseTransition(pprEdges, { undirected: true });
    if (!hasCustomScope) {
      this.graphCache.set(ceiling, { generation: this.graphGeneration, matrix, edgeCount: storedEdges.length });
    }
    return { matrix, edgeCount: storedEdges.length };
  }

  checkpointTruncateBusy(): boolean {
    const row = this.db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number } | null;
    return row?.busy !== 0;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.embedCache.clear();
    this.graphCache.clear();
    if (this.vectorSlab !== null) {
      this.vectorSlab.zeroOut();
      this.vectorSlab = null;
    }
    this.stmts.clear();
    this.db.close();
  }
}
