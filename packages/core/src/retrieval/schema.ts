import type { Database } from "bun:sqlite";
import { tableExists } from "../ledger/schema";
import { parseIndexedAttachmentMarkers } from "./attachments";

/**
 * Port-owned FTS5 table. Sensitivity and subjects stay UNINDEXED; unlabeled
 * is stored as the literal `unlabeled` so no ceiling CASE can satisfy it.
 * Identity lives in search_documents so upsert cannot duplicate a doc_id.
 */
export const FTS5_DOCUMENTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS search_documents (
  doc_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  text TEXT NOT NULL,
  sensitivity TEXT NOT NULL,
  taint TEXT NOT NULL,
  authority TEXT NOT NULL,
  subjects TEXT NOT NULL,
  provenance TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
`;

export const FTS5_RETRIEVAL_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS search_docs USING fts5(
  doc_id UNINDEXED,
  kind UNINDEXED,
  title,
  text,
  sensitivity UNINDEXED,
  taint UNINDEXED,
  authority UNINDEXED,
  subjects UNINDEXED,
  provenance UNINDEXED,
  occurred_at UNINDEXED,
  updated_at UNINDEXED,
  tokenize = 'unicode61 remove_diacritics 2'
);
`;

export const FTS5_RETRIEVAL_STORE_REL = "store/retrieval.db";
export const FTS5_RETRIEVAL_ENGINE_REL = "engine.json";
export const UNLABELED_SENSITIVITY = "unlabeled";

const FTS5_META_SCHEMA = `
CREATE TABLE IF NOT EXISTS retrieval_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
`;

const FTS5_COMPANION_INDEXES_SCHEMA = `
CREATE TABLE IF NOT EXISTS search_doc_subjects (
  subject TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  PRIMARY KEY (subject, doc_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS search_doc_subjects_doc_idx
  ON search_doc_subjects(doc_id);
CREATE TABLE IF NOT EXISTS search_doc_provenance (
  prov TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  PRIMARY KEY (prov, doc_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS search_doc_provenance_doc_idx
  ON search_doc_provenance(doc_id);
CREATE INDEX IF NOT EXISTS search_documents_scope_idx
  ON search_documents(sensitivity, kind, authority, doc_id);
CREATE TABLE IF NOT EXISTS search_doc_attachments (
  doc_id TEXT NOT NULL,
  modality TEXT NOT NULL,
  media_type TEXT NOT NULL,
  filename TEXT NOT NULL,
  PRIMARY KEY (doc_id, modality, media_type, filename)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS search_doc_attachments_modality_idx
  ON search_doc_attachments(modality, doc_id);
CREATE INDEX IF NOT EXISTS search_doc_attachments_media_idx
  ON search_doc_attachments(media_type, doc_id);
`;

const FTS5_COLUMNS = `doc_id, kind, title, text, sensitivity, taint, authority,
       subjects, provenance, occurred_at, updated_at`;

function populateCompanionTables(db: Database): void {
  db.exec("DELETE FROM search_doc_subjects; DELETE FROM search_doc_provenance; DELETE FROM search_doc_attachments;");
  const insertSubj = db.query<never, [string, string]>(
    "INSERT OR IGNORE INTO search_doc_subjects(subject, doc_id) VALUES (?, ?)",
  );
  const insertProv = db.query<never, [string, string]>(
    "INSERT OR IGNORE INTO search_doc_provenance(prov, doc_id) VALUES (?, ?)",
  );
  const insertAtt = db.query<never, [string, string, string, string]>(
    "INSERT OR IGNORE INTO search_doc_attachments(doc_id, modality, media_type, filename) VALUES (?, ?, ?, ?)",
  );
  const rows = db
    .query<{ doc_id: string; text: string; subjects: string; provenance: string }, []>(
      "SELECT doc_id, text, subjects, provenance FROM search_documents",
    )
    .all();
  for (const row of rows) {
    for (const subject of JSON.parse(row.subjects) as string[]) {
      insertSubj.run(subject, row.doc_id);
    }
    for (const prov of JSON.parse(row.provenance) as string[]) {
      insertProv.run(prov, row.doc_id);
    }
    for (const marker of parseIndexedAttachmentMarkers(row.text)) {
      insertAtt.run(row.doc_id, marker.modality, marker.media_type, marker.filename ?? "");
    }
  }
}

export function initFts5RetrievalStore(db: Database): void {
  const legacy =
    tableExists(db, "search_docs") && !tableExists(db, "search_documents");
  if (legacy) {
    db.exec(FTS5_DOCUMENTS_SCHEMA);
    db.exec(
      `INSERT INTO search_documents (${FTS5_COLUMNS})
       SELECT ${FTS5_COLUMNS} FROM search_docs`,
    );
    db.exec("DROP TABLE search_docs");
  }
  db.exec(FTS5_DOCUMENTS_SCHEMA);
  db.exec(FTS5_RETRIEVAL_SCHEMA);
  db.exec(FTS5_META_SCHEMA);
  db.exec(FTS5_COMPANION_INDEXES_SCHEMA);

  const aligned =
    db
      .query<{ value: string }, []>(
        "SELECT value FROM retrieval_meta WHERE key = 'fts_rowid_aligned'",
      )
      .get()?.value === "1";

  if (legacy || !aligned) {
    db.transaction(() => {
      db.exec("DELETE FROM search_docs");
      db.exec(
        `INSERT INTO search_docs (rowid, ${FTS5_COLUMNS})
         SELECT rowid, ${FTS5_COLUMNS} FROM search_documents`,
      );
      populateCompanionTables(db);
      db.query("INSERT OR REPLACE INTO retrieval_meta(key, value) VALUES ('fts_rowid_aligned', '1')").run();
    }).immediate();
  }
}
