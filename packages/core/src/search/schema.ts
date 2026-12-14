import type { Database } from "bun:sqlite";
import { initDerivedMeta } from "../derived-meta";
import { tableExists } from "../ledger/schema";

/**
 * Authoritative document identity. FTS5 cannot enforce a primary key, so
 * upserts go through this table first and the virtual table is kept in step.
 */
export const SEARCH_DOCUMENTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS search_documents (
  doc_id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('canon', 'ledger')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  path TEXT NOT NULL,
  page_type TEXT NOT NULL,
  sensitivity TEXT NOT NULL,
  taint TEXT NOT NULL CHECK (taint IN ('clean', 'quoted')),
  authority TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  connector_id TEXT NOT NULL,
  subjects TEXT NOT NULL,
  provenance TEXT NOT NULL
) STRICT;
`;

const SEARCH_FTS_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS search_docs USING fts5(
  doc_id UNINDEXED,
  scope UNINDEXED,
  title,
  body,
  path UNINDEXED,
  page_type UNINDEXED,
  sensitivity UNINDEXED,
  taint UNINDEXED,
  authority UNINDEXED,
  occurred_at UNINDEXED,
  connector_id UNINDEXED,
  subjects UNINDEXED,
  provenance UNINDEXED,
  tokenize = 'unicode61 remove_diacritics 2'
);
`;

// The bundled FTS5 schema stores doc_id first. Never assume that offset
// for an external-content, contentless or reordered compatible table.
const REGISTERED_FTS = SEARCH_FTS_SCHEMA.trim().replace(" IF NOT EXISTS", "").slice(0, -1);
export function hasSearchDocumentIds(db: Database): boolean {
  return db.query(`SELECT 1 FROM main.sqlite_schema
    WHERE name='search_docs' AND type='table' AND sql=?
      AND EXISTS(SELECT 1 FROM pragma_table_list('search_docs_content')
        WHERE schema='main' AND type='shadow')`).get(REGISTERED_FTS) !== null;
}

const SEARCH_DOCUMENTS_INDEXES = `
CREATE INDEX IF NOT EXISTS search_documents_scope_doc_idx
  ON search_documents(scope, doc_id);
CREATE INDEX IF NOT EXISTS search_documents_canon_path_idx
  ON search_documents(scope, path)
  WHERE scope = 'canon';
`;

export function initSearch(db: Database): void {
  if (tableExists(db, "search_docs") && !tableExists(db, "search_documents")) {
    db.exec("DROP TABLE search_docs");
  }
  db.exec(SEARCH_DOCUMENTS_SCHEMA);
  db.exec(SEARCH_DOCUMENTS_INDEXES);
  db.exec(SEARCH_FTS_SCHEMA);
  initDerivedMeta(db);
}
