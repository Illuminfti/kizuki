import { Database } from "bun:sqlite";
import type { Statement } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { SENSITIVITY_ORDER } from "../agents/types";
import type { Sensitivity } from "../agents/types";
import { PortError } from "../contracts/ports";
import type {
  PortContext,
  PortDescriptor,
  PortHealth,
} from "../contracts/ports";
import { registerPort } from "../contracts/registry";
import {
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
  EntityRef,
  GraphQueryOptions,
  GraphResult,
  ProvenanceAbsenceProof,
  RetrievalAuthority,
  RetrievalDoc,
  RetrievalDocKind,
  RetrievalHit,
  RetrievalMutationReport,
  RetrievalPort,
  RetrievalQuery,
  RetrievalResult,
} from "../contracts/retrieval";
import { ceilingSql, instantBoundPair, instantPairSql } from "../query/sql";
import { toFtsQuery } from "../search/query";
import type { AdvisoryFileLock } from "../util/advisory-file-lock";
import { openOwnedDirectory } from "../util/owned-directory";
import type { OwnedDirectory } from "../util/owned-directory";
import { isRfc3339 } from "../util/time";
import { isPlainObject } from "../util/validate";
import { lockFtsGeneration, removeFtsGeneration, validateFtsGeneration } from "./fts5-owned";
import { parseIndexedAttachmentMarkers, type AttachmentModality } from "./attachments";
import {
  FTS5_RETRIEVAL_ENGINE_REL,
  FTS5_RETRIEVAL_STORE_REL,
  UNLABELED_SENSITIVITY,
  initFts5RetrievalStore,
} from "./schema";

export interface Fts5AttachmentSearchOptions {
  readonly query?: string;
  readonly modality?: AttachmentModality;
  readonly media_type?: string;
  readonly subjects?: readonly string[];
  readonly since?: string;
  readonly until?: string;
  readonly ceiling: Sensitivity;
  readonly limit: number;
  readonly deadline_ms?: number;
}

export const FTS5_RETRIEVAL_ID = "kizuki.retrieval.fts5";

export const FTS5_RETRIEVAL_DESCRIPTOR = {
  id: FTS5_RETRIEVAL_ID,
  kind: "retrieval",
  contract: RETRIEVAL_CONTRACT,
  contract_minor: RETRIEVAL_CONTRACT_MINOR,
  supports: ["lexical", PROVENANCE_ERASURE_CAPABILITY, MUTATION_FENCE_CAPABILITY],
  requires_lease: true,
  optional_package: null,
} as const satisfies PortDescriptor;

const LOOKUP_CHUNK = 500;
const SNIPPET_TOKENS = 24;
const MATCH_ALL_SNIPPET = 160;

interface EngineJson {
  readonly port: string;
  readonly contract: string;
  readonly contract_minor: number;
  readonly space: null;
  readonly created_at: string;
  readonly rebuilt_at: string | null;
}

interface SearchRow {
  doc_id: string;
  score: number;
  snippet: string;
  kind: RetrievalDocKind;
  sensitivity: Sensitivity;
  taint: "clean" | "quoted";
  authority: RetrievalAuthority;
}

interface ExistingDocRow {
  rowid: number;
  kind: string;
  title: string;
  text: string;
  sensitivity: string;
  taint: string;
  authority: string;
  subjects: string;
  provenance: string;
  occurred_at: string;
  updated_at: string;
}

function placeholders(count: number): string {
  return new Array<string>(count).fill("?").join(", ");
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

function writeAtomic(path: string, contents: string): void {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, contents, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

function storedSensitivity(value: Sensitivity | null): string {
  return value ?? UNLABELED_SENSITIVITY;
}

function matchAllSnippet(text: string): string {
  if (text.length <= MATCH_ALL_SNIPPET) return text;
  return `${text.slice(0, MATCH_ALL_SNIPPET)}…`;
}

export class Fts5RetrievalPort implements RetrievalPort {
  static validateOwnedGeneration(ctx: PortContext): void {
    validateFtsGeneration(ctx);
  }
  ownsGeneration(vaultPath: string): boolean {
    return (
      resolve(vaultPath) === resolve(this.ctx.vault_path) &&
      resolve(this.ctx.data_dir) === resolve(vaultPath, ".kizuki/retrieval", FTS5_RETRIEVAL_ID)
    );
  }
  readonly descriptor: PortDescriptor;
  private readonly ctx: PortContext;
  private readonly db: Database;
  private readonly stmts = new Map<string, Statement>();
  private closed = false;
  private closingFailure: Error | null = null;
  private readonly lock: AdvisoryFileLock;
  private readonly ownedRoot: OwnedDirectory | null;
  private rebuilding = false;
  private readonly storeIdentity: { dev: number; ino: number };
  private readonly databaseIdentity: { dev: number; ino: number };

  constructor(
    ctx: PortContext,
    descriptor: PortDescriptor = FTS5_RETRIEVAL_DESCRIPTOR,
  ) {
    this.ctx = { ...ctx };
    this.descriptor = descriptor;
    mkdirSync(join(ctx.data_dir, "store"), { recursive: true, mode: 0o700 });
    const dbPath = join(ctx.data_dir, FTS5_RETRIEVAL_STORE_REL);
    let root: OwnedDirectory | null = null;
    try {
      root = openOwnedDirectory(ctx.data_dir);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "owned_directory_unsupported") throw error;
    }
    this.ownedRoot = root;
    try {
      this.lock = lockFtsGeneration(ctx.data_dir);
    } catch (error) {
      root?.close();
      throw error;
    }
    try {
      this.db = new Database(dbPath);
    } catch (error) {
      this.lock.release();
      this.ownedRoot?.close();
      throw error;
    }
    try {
      this.db.exec("PRAGMA busy_timeout = 0");
      this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec("PRAGMA synchronous = NORMAL");
      // Freed pages must not keep the text of documents purge later removes.
      this.db.exec("PRAGMA secure_delete = ON");
      this.db.exec("PRAGMA temp_store = MEMORY");
      this.db.exec("PRAGMA cache_size = -32768");
      initFts5RetrievalStore(this.db);
      chmodSync(dbPath, 0o600);
      this.storeIdentity = lstatSync(join(ctx.data_dir, "store"));
      this.databaseIdentity = lstatSync(dbPath);
      this.ensureEngineJson();
    } catch (error) {
      this.stmts.clear();
      this.db.close();
      this.lock.release();
      this.ownedRoot?.close();
      throw error;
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

  async fenceMutations(): Promise<{ readonly store: string; assertCurrent(): void }> {
    this.assertMutable();
    if (this.ownedRoot === null) {
      throw new PortError("not_supported", "native mutation fencing is unsupported", false);
    }
    // A replaced lock name must not let a still-running SQL transaction pass
    // the fence. Acquiring SQLite's writer proves that transaction has ended.
    this.db
      .transaction(() => {
        this.assertGeneration();
      })
      .immediate();
    return Object.freeze({ store: this.descriptor.id, assertCurrent: () => this.assertMutable() });
  }

  private assertGeneration(): void {
    try {
      this.ownedRoot?.assertCurrent();
      this.lock.assertCurrent();
      const store = lstatSync(join(this.ctx.data_dir, "store"));
      const database = lstatSync(join(this.ctx.data_dir, FTS5_RETRIEVAL_STORE_REL));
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

  async upsert(docs: readonly RetrievalDoc[]): Promise<RetrievalMutationReport> {
    this.assertMutable();
    return this.writeDocs(docs.map(validateRetrievalDoc));
  }

  private writeDocs(validated: readonly RetrievalDoc[]): RetrievalMutationReport {
    this.db
      .transaction(() => {
        this.assertGeneration();
        this.writeDocsInTx(validated, false);
      })
      .immediate();
    return { processed: validated.length };
  }

  private writeDocsInTx(validated: readonly RetrievalDoc[], knownEmpty: boolean): void {
    const findExisting = this.stmt(
      `SELECT rowid, kind, title, text, sensitivity, taint, authority,
              subjects, provenance, occurred_at, updated_at
       FROM search_documents WHERE doc_id = ?`,
    );
    const deleteFtsByRowid = this.stmt("DELETE FROM search_docs WHERE rowid = ?");
    const updateDoc = this.stmt(
      `UPDATE search_documents
       SET kind = ?, title = ?, text = ?, sensitivity = ?, taint = ?, authority = ?,
           subjects = ?, provenance = ?, occurred_at = ?, updated_at = ?
       WHERE doc_id = ?`,
    );
    const insertDoc = this.stmt(
      `INSERT INTO search_documents (
         doc_id, kind, title, text, sensitivity, taint, authority,
         subjects, provenance, occurred_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const lookupRowid = this.stmt("SELECT rowid FROM search_documents WHERE doc_id = ?");
    const insertFts = this.stmt(
      `INSERT INTO search_docs (
         rowid, doc_id, kind, title, text, sensitivity, taint, authority,
         subjects, provenance, occurred_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const delSubj = this.stmt("DELETE FROM search_doc_subjects WHERE doc_id = ?");
    const insSubj = this.stmt(
      "INSERT OR IGNORE INTO search_doc_subjects(subject, doc_id) VALUES (?, ?)",
    );
    const delProv = this.stmt("DELETE FROM search_doc_provenance WHERE doc_id = ?");
    const insProv = this.stmt(
      "INSERT OR IGNORE INTO search_doc_provenance(prov, doc_id) VALUES (?, ?)",
    );
    const delAtt = this.stmt("DELETE FROM search_doc_attachments WHERE doc_id = ?");
    const insAtt = this.stmt(
      "INSERT OR IGNORE INTO search_doc_attachments(doc_id, modality, media_type, filename) VALUES (?, ?, ?, ?)",
    );

    // Deduplicate repeated doc_ids in one batch (last write wins).
    const deduped =
      validated.length <= 1
        ? validated
        : [...new Map(validated.map((doc) => [doc.doc_id, doc] as const)).values()];

    for (const doc of deduped) {
      const sensitivity = storedSensitivity(doc.sensitivity);
      const subjectsJson = JSON.stringify(doc.subjects);
      const provenanceJson = JSON.stringify(doc.provenance);
      const occurredAt = doc.occurred_at ?? "";
      const updatedAt = doc.updated_at ?? "";

      const existing = knownEmpty
        ? null
        : (findExisting.get(doc.doc_id) as ExistingDocRow | null);

      if (
        existing !== null &&
        existing.kind === doc.kind &&
        existing.title === doc.title &&
        existing.text === doc.text &&
        existing.sensitivity === sensitivity &&
        existing.taint === doc.taint &&
        existing.authority === doc.authority &&
        existing.subjects === subjectsJson &&
        existing.provenance === provenanceJson &&
        existing.occurred_at === occurredAt &&
        existing.updated_at === updatedAt
      ) {
        // Exact idempotent no-op: avoid FTS5 delete+reinsert churn.
        continue;
      }

      let rowid: number;
      if (existing !== null) {
        deleteFtsByRowid.run(existing.rowid);
        updateDoc.run(
          doc.kind,
          doc.title,
          doc.text,
          sensitivity,
          doc.taint,
          doc.authority,
          subjectsJson,
          provenanceJson,
          occurredAt,
          updatedAt,
          doc.doc_id,
        );
        rowid = existing.rowid;
        delSubj.run(doc.doc_id);
        delProv.run(doc.doc_id);
        delAtt.run(doc.doc_id);
      } else {
        insertDoc.run(
          doc.doc_id,
          doc.kind,
          doc.title,
          doc.text,
          sensitivity,
          doc.taint,
          doc.authority,
          subjectsJson,
          provenanceJson,
          occurredAt,
          updatedAt,
        );
        rowid = (lookupRowid.get(doc.doc_id) as { rowid: number }).rowid;
      }

      insertFts.run(
        rowid,
        doc.doc_id,
        doc.kind,
        doc.title,
        doc.text,
        sensitivity,
        doc.taint,
        doc.authority,
        subjectsJson,
        provenanceJson,
        occurredAt,
        updatedAt,
      );

      for (const subject of doc.subjects) insSubj.run(subject, doc.doc_id);
      for (const prov of doc.provenance) insProv.run(prov, doc.doc_id);
      for (const marker of parseIndexedAttachmentMarkers(doc.text)) {
        insAtt.run(doc.doc_id, marker.modality, marker.media_type, marker.filename ?? "");
      }
    }
  }

  async rebuildFromDocuments(
    source: AsyncIterable<RetrievalDoc> | Iterable<RetrievalDoc>,
    options: { signal?: AbortSignal; snapshot_id?: string; assertCurrent?: () => void } = {},
  ): Promise<void> {
    options.signal?.throwIfAborted();
    this.assertMutable();
    this.rebuilding = true;
    try {
      const docs: RetrievalDoc[] = [];
      for await (const doc of source) {
        options.signal?.throwIfAborted();
        if (docs.length >= 10_000) {
          throw new PortError("config_invalid", "FTS rebuild exceeds 10000 documents", false);
        }
        docs.push(validateRetrievalDoc(doc));
      }
      this.assertOpen();
      options.signal?.throwIfAborted();
      this.assertGeneration();
      options.assertCurrent?.();
      this.db
        .transaction(() => {
          this.assertGeneration();
          this.db.exec(
            "DELETE FROM search_docs; DELETE FROM search_documents; DELETE FROM search_doc_subjects; DELETE FROM search_doc_provenance; DELETE FROM search_doc_attachments;",
          );
          this.writeDocsInTx(docs, true);
          this.setMeta("rebuilt_at", this.ctx.clock());
          options.signal?.throwIfAborted();
          options.assertCurrent?.();
        })
        .immediate();
      this.projectEngineJson();
    } finally {
      this.rebuilding = false;
    }
  }

  private assertMutable(): void {
    this.assertOpen();
    if (this.rebuilding) {
      throw new PortError("unavailable", "retrieval rebuild is in progress", true);
    }
    // No retained instance may publish into a replaced lock/store generation.
    this.assertGeneration();
  }

  async search(query: RetrievalQuery): Promise<RetrievalResult> {
    this.assertOpen();
    const started = Date.now();
    const validated = validateRetrievalQuery(query);
    this.assertDeadline(started, validated.deadline_ms);

    const degraded: string[] = [];
    switch (validated.mode) {
      case "lexical":
        break;
      case "hybrid":
        degraded.push("vector-skipped");
        break;
      case "vector":
        requireRetrievalCapability(this.descriptor, "vector");
        break;
      default: {
        const _exhaustive: never = validated.mode;
        throw new PortError(
          "not_supported",
          `retrieval mode ${_exhaustive} is not supported`,
          false,
        );
      }
    }

    if (
      validated.scope.kinds?.length === 0 ||
      validated.scope.subjects?.length === 0
    ) {
      return {
        hits: [],
        degraded: [...degraded, "scope-empty"],
        timings_ms: { lexical: 0 },
        space: null,
      };
    }

    const ftsQuery = toFtsQuery(validated.text);
    const useFts = ftsQuery.length > 0;
    // Empty inventory queries read indexed search_documents instead of scanning FTS5.
    const table = useFts ? "search_docs" : "search_documents";
    const occurredAtPair = instantPairSql(`${table}.occurred_at`);

    const clauses: string[] = [ceilingSql(`${table}.sensitivity`)];
    const bindings: (string | number)[] = [SENSITIVITY_ORDER[validated.ceiling]];

    if (useFts) {
      clauses.push("search_docs MATCH ?");
      bindings.push(ftsQuery);
    }
    if (validated.scope.kinds !== undefined) {
      clauses.push(`${table}.kind IN (${placeholders(validated.scope.kinds.length)})`);
      bindings.push(...validated.scope.kinds);
    }
    if (validated.scope.subjects !== undefined) {
      clauses.push(
        `EXISTS (SELECT 1 FROM search_doc_subjects AS s WHERE s.doc_id = ${table}.doc_id AND s.subject IN (${placeholders(validated.scope.subjects.length)}))`,
      );
      bindings.push(...validated.scope.subjects);
    }
    if (validated.scope.since !== undefined) {
      clauses.push(`(${table}.occurred_at != '' AND ${occurredAtPair} >= (?, ?))`);
      bindings.push(...instantBoundPair(validated.scope.since, "retrieval since"));
    }
    if (validated.scope.until !== undefined) {
      clauses.push(`(${table}.occurred_at != '' AND ${occurredAtPair} < (?, ?))`);
      bindings.push(...instantBoundPair(validated.scope.until, "retrieval until"));
    }
    bindings.push(validated.limit);

    const snippetExpr = useFts
      ? `snippet(search_docs, 3, '[', ']', '…', ${SNIPPET_TOKENS})`
      : `substr(text, 1, ${MATCH_ALL_SNIPPET})`;
    const rankExpr = useFts
      ? "bm25(search_docs, 0, 0, 4.0, 1.0, 0, 0, 0, 0, 0, 0, 0)"
      : "0";

    const sql = `SELECT
       ${table}.doc_id,
       -(${rankExpr}) AS score,
       ${snippetExpr} AS snippet,
       ${table}.kind,
       ${table}.sensitivity,
       ${table}.taint,
       ${table}.authority
     FROM ${table}
     WHERE ${clauses.join(" AND ")}
     ORDER BY score DESC,
       CASE ${table}.authority
         WHEN 'owner_correction' THEN 0
         WHEN 'owner_authored' THEN 1
         WHEN 'connector_evidence' THEN 2
         WHEN 'model_inference' THEN 3
         ELSE 4
       END,
       ${table}.doc_id
     LIMIT ?`;

    const rows = this.stmt(sql).all(...bindings) as SearchRow[];

    this.assertDeadline(started, validated.deadline_ms);

    const hits: RetrievalHit[] = rows.map((row) => ({
      doc_id: row.doc_id,
      score: row.score,
      snippet: !useFts ? matchAllSnippet(row.snippet) : row.snippet,
      kind: row.kind,
      sensitivity: row.sensitivity,
      taint: row.taint,
      authority: row.authority,
    }));

    return {
      hits,
      degraded,
      timings_ms: { lexical: 0 },
      space: null,
    };
  }

  /**
   * Multimodal attachment recall over indexed attachment markers (modality,
   * exact or prefix MIME media_type, optional lexical query, subject/window,
   * and strict sensitivity ceiling).
   */
  async searchAttachments(options: Fts5AttachmentSearchOptions): Promise<RetrievalResult> {
    this.assertOpen();
    const started = Date.now();
    const deadlineMs = options.deadline_ms ?? 3_000;
    const validated = validateRetrievalQuery({
      text: options.query ?? "",
      mode: "lexical",
      scope: {
        kinds: ["event"],
        ...(options.subjects === undefined ? {} : { subjects: [...options.subjects] }),
        ...(options.since === undefined ? {} : { since: options.since }),
        ...(options.until === undefined ? {} : { until: options.until }),
      },
      ceiling: options.ceiling,
      limit: options.limit,
      deadline_ms: deadlineMs,
    });
    this.assertDeadline(started, validated.deadline_ms);

    if (validated.scope.subjects?.length === 0) {
      return { hits: [], degraded: ["scope-empty"], timings_ms: { lexical: 0 }, space: null };
    }

    const ftsQuery = toFtsQuery(validated.text);
    const useFts = ftsQuery.length > 0;
    const table = useFts ? "search_docs" : "search_documents";
    const occurredAtPair = instantPairSql(`${table}.occurred_at`);
    const clauses: string[] = [
      ceilingSql(`${table}.sensitivity`),
      `${table}.kind = 'event'`,
    ];
    const bindings: (string | number)[] = [SENSITIVITY_ORDER[validated.ceiling]];

    if (useFts) {
      clauses.push("search_docs MATCH ?");
      bindings.push(ftsQuery);
    }

    const attClauses: string[] = [`a.doc_id = ${table}.doc_id`];
    const attBindings: (string | number)[] = [];
    if (options.modality !== undefined) {
      if (options.modality === "image") {
        attClauses.push("a.modality IN ('image', 'screenshot')");
      } else {
        attClauses.push("a.modality = ?");
        attBindings.push(options.modality);
      }
    }
    if (options.media_type !== undefined) {
      const wanted = options.media_type.trim().toLowerCase();
      if (wanted.endsWith("/*") || wanted.endsWith("/")) {
        const prefix = wanted.endsWith("/*") ? wanted.slice(0, -1) : wanted;
        attClauses.push("a.media_type >= ? AND a.media_type < ?");
        attBindings.push(prefix, `${prefix}\uffff`);
      } else {
        attClauses.push("a.media_type = ?");
        attBindings.push(wanted);
      }
    }
    clauses.push(`EXISTS (SELECT 1 FROM search_doc_attachments AS a WHERE ${attClauses.join(" AND ")})`);
    bindings.push(...attBindings);

    if (validated.scope.subjects !== undefined) {
      clauses.push(
        `EXISTS (SELECT 1 FROM search_doc_subjects AS s WHERE s.doc_id = ${table}.doc_id AND s.subject IN (${placeholders(validated.scope.subjects.length)}))`,
      );
      bindings.push(...validated.scope.subjects);
    }
    if (validated.scope.since !== undefined) {
      clauses.push(`(${table}.occurred_at != '' AND ${occurredAtPair} >= (?, ?))`);
      bindings.push(...instantBoundPair(validated.scope.since, "retrieval since"));
    }
    if (validated.scope.until !== undefined) {
      clauses.push(`(${table}.occurred_at != '' AND ${occurredAtPair} < (?, ?))`);
      bindings.push(...instantBoundPair(validated.scope.until, "retrieval until"));
    }
    bindings.push(validated.limit);

    const snippetExpr = useFts
      ? `snippet(search_docs, 3, '[', ']', '…', ${SNIPPET_TOKENS})`
      : `substr(text, 1, ${MATCH_ALL_SNIPPET})`;
    const rankExpr = useFts
      ? "bm25(search_docs, 0, 0, 4.0, 1.0, 0, 0, 0, 0, 0, 0, 0)"
      : "0";

    const sql = `SELECT
       ${table}.doc_id,
       -(${rankExpr}) AS score,
       ${snippetExpr} AS snippet,
       ${table}.kind,
       ${table}.sensitivity,
       ${table}.taint,
       ${table}.authority
     FROM ${table}
     WHERE ${clauses.join(" AND ")}
     ORDER BY score DESC, ${table}.occurred_at DESC, ${table}.doc_id ASC
     LIMIT ?`;

    const rows = this.stmt(sql).all(...bindings) as SearchRow[];
    this.assertDeadline(started, validated.deadline_ms);

    return {
      hits: rows.map((row) => ({
        doc_id: row.doc_id,
        score: row.score,
        snippet: !useFts ? matchAllSnippet(row.snippet) : row.snippet,
        kind: row.kind,
        sensitivity: row.sensitivity,
        taint: row.taint,
        authority: row.authority,
      })),
      degraded: [],
      timings_ms: { lexical: 0 },
      space: null,
    };
  }

  async remove(ids: readonly string[]): Promise<RetrievalMutationReport> {
    return this.removeMatching(ids, false);
  }

  async removeByProvenance(eventIds: readonly string[]): Promise<RetrievalMutationReport> {
    validateProvenanceEventIds(eventIds);
    return this.removeMatching(eventIds, true);
  }

  private removeMatching(ids: readonly string[], byProvenance: boolean): RetrievalMutationReport {
    this.assertMutable();
    this.db
      .transaction(() => {
        this.assertGeneration();
        if (ids.length === 0) return;

        const targetDocIds = new Set<string>();
        if (byProvenance) {
          const expanded = [...new Set(ids.flatMap((id) => [id, `event:${id}`]))];
          for (const group of chunks(expanded, LOOKUP_CHUNK)) {
            const ph = placeholders(group.length);
            for (const row of this.db
              .query<{ doc_id: string }, string[]>(
                `SELECT DISTINCT doc_id FROM search_doc_provenance WHERE prov IN (${ph})`,
              )
              .all(...group)) {
              targetDocIds.add(row.doc_id);
            }
          }
        } else {
          for (const id of ids) targetDocIds.add(id);
        }

        if (targetDocIds.size === 0) return;
        const delFts = this.stmt("DELETE FROM search_docs WHERE rowid = ?");
        for (const group of chunks([...targetDocIds], LOOKUP_CHUNK)) {
          const ph = placeholders(group.length);
          const rowids = this.db
            .query<{ rowid: number }, string[]>(
              `SELECT rowid FROM search_documents WHERE doc_id IN (${ph})`,
            )
            .all(...group);
          for (const { rowid } of rowids) delFts.run(rowid);
          this.db.query(`DELETE FROM search_documents WHERE doc_id IN (${ph})`).run(...group);
          this.db.query(`DELETE FROM search_doc_subjects WHERE doc_id IN (${ph})`).run(...group);
          this.db.query(`DELETE FROM search_doc_provenance WHERE doc_id IN (${ph})`).run(...group);
          this.db.query(`DELETE FROM search_doc_attachments WHERE doc_id IN (${ph})`).run(...group);
        }
      })
      .immediate();
    if (byProvenance) this.sealErasedEvidence();
    return { processed: ids.length };
  }

  /**
   * Erasure by provenance is the purge path. Older FTS5 segments and earlier
   * revisions keep the removed tokens until the index is rebuilt and the file
   * compacted, so purge does both before it reports absence.
   */
  private sealErasedEvidence(): void {
    this.db.exec("INSERT INTO search_docs(search_docs) VALUES ('rebuild')");
    const priorTimeout =
      this.db.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()?.timeout ?? 0;
    this.db.exec("PRAGMA busy_timeout=2000");
    try {
      const checkpoint = () =>
        this.db.query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy !== 0;
      if (checkpoint()) throw new Error("retrieval store files are busy; retry");
      this.db.exec("VACUUM");
      if (checkpoint()) throw new Error("retrieval store files are busy; retry");
    } finally {
      this.db.exec(`PRAGMA busy_timeout=${priorTimeout}`);
    }
  }

  async verifyAbsent(ids: readonly string[]): Promise<AbsenceProof> {
    return this.verifyMatching(ids, false);
  }

  async verifyProvenanceAbsent(eventIds: readonly string[]): Promise<ProvenanceAbsenceProof> {
    validateProvenanceEventIds(eventIds);
    return { ...this.verifyMatching(eventIds, true), scope: "event-provenance/v1" };
  }

  private verifyMatching(ids: readonly string[], byProvenance: boolean): AbsenceProof {
    this.assertOpen();
    const found: string[] = [];
    for (const group of chunks(ids, LOOKUP_CHUNK)) {
      if (group.length === 0) continue;
      if (byProvenance) {
        found.push(
          ...(
            this.stmt(
              `WITH requested(id) AS (SELECT value FROM json_each(?))
               SELECT DISTINCT r.id AS doc_id FROM requested AS r
                WHERE EXISTS (
                  SELECT 1 FROM search_doc_provenance AS p
                  WHERE p.prov = r.id OR p.prov = 'event:' || r.id
                ) ORDER BY doc_id`,
            ).all(JSON.stringify(group)) as Array<{ doc_id: string }>
          ).map(({ doc_id }) => doc_id),
        );
      } else {
        const ph = placeholders(group.length);
        found.push(
          ...this.db
            .query<{ doc_id: string }, string[]>(
              `SELECT doc_id FROM search_documents WHERE doc_id IN (${ph}) ORDER BY doc_id`,
            )
            .all(...group)
            .map(({ doc_id }) => doc_id),
        );
      }
    }
    return {
      checked: ids.length,
      found,
      store: this.descriptor.id,
      method: byProvenance ? "sql-event-provenance" : "sql-exact-documents",
      at: this.ctx.clock(),
    };
  }

  async neighbors(
    _entity: EntityRef,
    _options: GraphQueryOptions,
  ): Promise<GraphResult> {
    requireRetrievalCapability(this.descriptor, "graph");
    return { entity: "", edges: [], truncated: false };
  }

  async health(): Promise<PortHealth> {
    this.assertOpen();
    const count =
      (this.stmt("SELECT count(*) AS count FROM search_documents").get() as { count: number } | null)
        ?.count ?? 0;
    return { status: "ready", detail: { documents: count } };
  }

  async close(): Promise<void> {
    if (this.closingFailure !== null) throw this.closingFailure;
    if (this.closed) return;
    this.closed = true;
    this.stmts.clear();
    try {
      this.db.close();
      this.lock.release();
    } finally {
      this.ownedRoot?.close();
    }
  }

  /** Dispose only this separate derived store; the main ledger is never opened here. */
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
    validateFtsGeneration(this.ctx);
    const expectedStore = root.childIdentity("store");
    const checkpoint = this.db.query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get();
    if (checkpoint?.busy !== 0) {
      throw new PortError("unavailable", "owned FTS generation has active readers", true);
    }
    this.closed = true;
    this.stmts.clear();
    try {
      this.db.close();
    } catch (error) {
      root.close();
      throw error;
    }
    try {
      removeFtsGeneration(this.ctx, root, expectedStore);
    } finally {
      root.close();
      this.lock.release();
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new PortError("unavailable", "retrieval port is closed", false);
    }
  }

  private assertDeadline(started: number, deadlineMs: number): void {
    if (Date.now() - started > deadlineMs) {
      throw new PortError("timeout", "retrieval search exceeded deadline_ms", true);
    }
  }

  private meta(key: string): string | null {
    return (
      (this.stmt("SELECT value FROM retrieval_meta WHERE key = ?").get(key) as {
        value: string;
      } | null)?.value ?? null
    );
  }

  private setMeta(key: string, value: string): void {
    this.stmt("INSERT OR REPLACE INTO retrieval_meta(key, value) VALUES (?, ?)").run(key, value);
  }

  private committedEngine(): EngineJson {
    const rebuilt = this.meta("rebuilt_at");
    return {
      port: this.descriptor.id,
      contract: this.descriptor.contract,
      contract_minor: this.descriptor.contract_minor,
      space: null,
      created_at: this.meta("created_at") ?? this.ctx.clock(),
      rebuilt_at: rebuilt !== null && isRfc3339(rebuilt) ? rebuilt : null,
    };
  }

  private projectEngineJson(): void {
    this.assertGeneration();
    const path = join(this.ctx.data_dir, FTS5_RETRIEVAL_ENGINE_REL);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const content = `${JSON.stringify(this.committedEngine())}\n`;
    if (!existsSync(path) || readFileSync(path, "utf8") !== content) {
      writeAtomic(path, content);
    }
  }

  private ensureEngineJson(): void {
    const path = join(this.ctx.data_dir, FTS5_RETRIEVAL_ENGINE_REL);
    if (existsSync(path)) {
      const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
      if (
        !isPlainObject(raw) ||
        raw["port"] !== this.descriptor.id ||
        raw["contract"] !== this.descriptor.contract ||
        raw["contract_minor"] !== this.descriptor.contract_minor ||
        raw["space"] !== null
      ) {
        throw new PortError(
          "config_invalid",
          "retrieval engine.json does not match this port",
          false,
        );
      }
      if (this.meta("created_at") === null && isRfc3339(raw["created_at"])) {
        this.setMeta("created_at", raw["created_at"]);
      }
    }
    if (this.meta("created_at") === null) this.setMeta("created_at", this.ctx.clock());
    this.projectEngineJson();
  }
}

export function createFts5RetrievalPort(
  ctx: PortContext,
  descriptor: PortDescriptor = FTS5_RETRIEVAL_DESCRIPTOR,
): Fts5RetrievalPort {
  return new Fts5RetrievalPort(ctx, descriptor);
}

let registered = false;

export function registerFts5RetrievalPort(): void {
  if (registered) return;
  registerPort(FTS5_RETRIEVAL_DESCRIPTOR, (ctx) => new Fts5RetrievalPort(ctx));
  registered = true;
}

/** Retry disposal of a partial/broken store without opening SQLite. */
export async function eraseOwnedFts5Generation(ctx: PortContext): Promise<void> {
  validateFtsGeneration(ctx);
  const root = openOwnedDirectory(ctx.data_dir);
  let lock: AdvisoryFileLock | undefined;
  try {
    const expectedStore = root.childIdentity("store");
    lock = root.tryLock(["writer.lock"]) ?? undefined;
    if (lock === undefined) {
      throw new PortError("lease_required", "owned FTS generation is busy", true);
    }
    removeFtsGeneration(ctx, root, expectedStore);
  } finally {
    root.close();
    lock?.release();
  }
}
