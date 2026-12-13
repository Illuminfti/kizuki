import type { Database } from "bun:sqlite";
import type { NativeCorpusSize, NativeHealthCounts } from "./native-store";

// A shape check applies only to actual embeddings. Keep a single predicate
// for the full check, the scoped fallback and contradiction invalidation.
export function incompatibleEmbedding(source: "NEW" | "c"): string {
  const id = source === "NEW" ? "space" : "?";
  const dims = source === "NEW" ? "dims" : "?";
  return `(${source}.space IS NOT ${id} OR ${source}.dims IS NOT ${dims} OR ${source}.embedded_at IS NULL
           OR typeof(${source}.embedding) != 'blob' OR length(${source}.embedding) != 4 * ${source}.dims)`;
}

// Keep only aggregate integers and the current shape in temporary tables.
// The main schema and erasure path stay unchanged. SQLite rolls every delta
// back with its associated row, including
// foreign-key cascades. Another writer or a reopened connection requires a
// fresh aggregate before use.
const TEMP_SQL = `
  CREATE TEMP TABLE IF NOT EXISTS capacity_space (
    id INTEGER PRIMARY KEY CHECK(id = 1), data_version INTEGER NOT NULL,
    space TEXT NOT NULL, dims INTEGER NOT NULL
  ) STRICT;
  CREATE TEMP TABLE IF NOT EXISTS capacity_totals (
    id INTEGER PRIMARY KEY CHECK(id = 1), data_version INTEGER NOT NULL,
    documents INTEGER NOT NULL,
    text_bytes INTEGER NOT NULL,
    payload_bytes INTEGER NOT NULL,
    chunks INTEGER NOT NULL,
    links INTEGER NOT NULL,
    backlog_depth INTEGER NOT NULL,
    phantoms INTEGER NOT NULL
  ) STRICT;
  CREATE TEMP TRIGGER IF NOT EXISTS capacity_doc_insert AFTER INSERT ON main.retrieval_docs BEGIN
    UPDATE capacity_totals SET documents = documents + 1,
      text_bytes = text_bytes + length(CAST(NEW.title AS BLOB)) + length(CAST(NEW.body AS BLOB)),
      payload_bytes = payload_bytes + 2 * length(CAST(NEW.doc AS BLOB));
  END;
  CREATE TEMP TRIGGER IF NOT EXISTS capacity_doc_update AFTER UPDATE OF title, body, doc ON main.retrieval_docs BEGIN
    UPDATE capacity_totals SET
      text_bytes = text_bytes + length(CAST(NEW.title AS BLOB)) + length(CAST(NEW.body AS BLOB))
                              - length(CAST(OLD.title AS BLOB)) - length(CAST(OLD.body AS BLOB)),
      payload_bytes = payload_bytes + 2 * (length(CAST(NEW.doc AS BLOB)) - length(CAST(OLD.doc AS BLOB)));
  END;
  CREATE TEMP TRIGGER IF NOT EXISTS capacity_doc_delete AFTER DELETE ON main.retrieval_docs BEGIN
    UPDATE capacity_totals SET documents = documents - 1,
      text_bytes = text_bytes - length(CAST(OLD.title AS BLOB)) - length(CAST(OLD.body AS BLOB)),
      payload_bytes = payload_bytes - 2 * length(CAST(OLD.doc AS BLOB));
  END;
  CREATE TEMP TRIGGER IF NOT EXISTS capacity_link_insert AFTER INSERT ON main.retrieval_doc_subjects BEGIN
    UPDATE capacity_totals SET links = links + 1;
  END;
  CREATE TEMP TRIGGER IF NOT EXISTS capacity_link_delete AFTER DELETE ON main.retrieval_doc_subjects BEGIN
    UPDATE capacity_totals SET links = links - 1;
  END;
  CREATE TEMP TRIGGER IF NOT EXISTS capacity_chunk_insert AFTER INSERT ON main.retrieval_chunks BEGIN
    DELETE FROM capacity_space WHERE NEW.embedding IS NOT NULL AND ${incompatibleEmbedding("NEW")};
    UPDATE capacity_totals SET chunks = chunks + 1, backlog_depth = backlog_depth + (NEW.embedding IS NULL),
      phantoms = phantoms + (NEW.embedding IS NULL AND NEW.embedded_at IS NOT NULL);
  END;
  CREATE TEMP TRIGGER IF NOT EXISTS capacity_chunk_update AFTER UPDATE OF embedding, embedded_at, space, dims ON main.retrieval_chunks BEGIN
    DELETE FROM capacity_space WHERE NEW.embedding IS NOT NULL AND ${incompatibleEmbedding("NEW")};
    UPDATE capacity_totals SET backlog_depth = backlog_depth + (NEW.embedding IS NULL) - (OLD.embedding IS NULL),
      phantoms = phantoms + (NEW.embedding IS NULL AND NEW.embedded_at IS NOT NULL)
                          - (OLD.embedding IS NULL AND OLD.embedded_at IS NOT NULL);
  END;
  CREATE TEMP TRIGGER IF NOT EXISTS capacity_chunk_delete AFTER DELETE ON main.retrieval_chunks BEGIN
    UPDATE capacity_totals SET chunks = chunks - 1, backlog_depth = backlog_depth - (OLD.embedding IS NULL),
      phantoms = phantoms - (OLD.embedding IS NULL AND OLD.embedded_at IS NOT NULL);
  END;
`;

// Column byte lengths are available from the SQLite record header. Casting
// to BLOB first can force a read of every overflow page of a long document.
// The pending index is usually empty. Completed chunks need only a count.
const MEASURE_SQL = `
  SELECT 1 AS id, ? AS data_version, d.documents, d.text_bytes, d.payload_bytes, c.chunks,
         (SELECT count(*) FROM retrieval_doc_subjects) AS links, c.backlog_depth, c.phantoms
    FROM (SELECT count(*) AS documents,
          coalesce(sum(octet_length(title) + octet_length(body)), 0) AS text_bytes,
          coalesce(sum(2 * octet_length(doc)), 0) AS payload_bytes FROM retrieval_docs) d
    CROSS JOIN (SELECT (SELECT count(*) FROM retrieval_chunks) AS chunks,
                count(*) AS backlog_depth, coalesce(sum(embedded_at IS NOT NULL), 0) AS phantoms
                FROM retrieval_chunks WHERE embedding IS NULL) c
`;
const SEED_SQL = `
  INSERT INTO temp.capacity_totals
    (id, data_version, documents, text_bytes, payload_bytes, chunks, links, backlog_depth, phantoms)
  ${MEASURE_SQL}
  WHERE true ON CONFLICT(id) DO UPDATE SET data_version = excluded.data_version,
    documents = excluded.documents, text_bytes = excluded.text_bytes, payload_bytes = excluded.payload_bytes,
    chunks = excluded.chunks, links = excluded.links, backlog_depth = excluded.backlog_depth, phantoms = excluded.phantoms
  RETURNING *
`;

const EXCLUDED_SQL = `
  WITH ids AS MATERIALIZED (SELECT DISTINCT value AS doc_id FROM json_each(?))
  SELECT count(*) AS documents,
         coalesce(sum(octet_length(title) + octet_length(body)), 0) AS text_bytes,
         coalesce(sum(2 * octet_length(doc)), 0) AS payload_bytes,
         (SELECT count(*) FROM retrieval_chunks WHERE doc_id IN (SELECT doc_id FROM ids)) AS chunks,
         (SELECT count(*) FROM retrieval_doc_subjects WHERE doc_id IN (SELECT doc_id FROM ids)) AS links
    FROM retrieval_docs WHERE doc_id IN (SELECT doc_id FROM ids)
`;

type Totals = NativeCorpusSize & NativeHealthCounts;

export function initializeCapacity(db: Database): void {
  // REPLACE must charge the implicit deletion as well as the new row.
  db.exec("PRAGMA recursive_triggers = ON");
  db.exec(TEMP_SQL);
  db.exec("DELETE FROM temp.capacity_space; DELETE FROM temp.capacity_totals");
}

/** Before measuring a rebuild's own writes, make stale summaries absent.
 * A concurrent reader can then seed either singleton without a replacement. */
export function discardStaleCapacity(db: Database, version: number): void {
  db.query("DELETE FROM temp.capacity_space WHERE data_version <> ?").run(version);
  db.query("DELETE FROM temp.capacity_totals WHERE data_version <> ?").run(version);
}

function queryOnly(db: Database): boolean {
  return db.query<{ query_only: number }, []>("PRAGMA query_only").get()!.query_only === 1;
}

/** A deletion never introduces a mismatch. The same TEMP triggers that
 * count inserts and updates remove this proof on any contradictory row.
 * SQLite rolls the proof back with the data, including nested savepoints.
 * Only use it inside the same read snapshot as the stored recipe. */
export function validEmbeddingShape(db: Database, id: string, dims: number, version: number): boolean {
  const known = db.query(
    "SELECT 1 FROM temp.capacity_space WHERE id=1 AND data_version=? AND space=? AND dims=?",
  ).get(version, id, dims);
  if (known !== null) return true;
  if (db.query(`SELECT 1 FROM retrieval_chunks c
      WHERE c.embedding IS NOT NULL AND ${incompatibleEmbedding("c")} LIMIT 1`).get(id, dims) !== null) return false;
  if (!queryOnly(db)) db.query("INSERT OR REPLACE INTO temp.capacity_space VALUES(1,?,?,?)").run(version, id, dims);
  return true;
}

function totals(db: Database): Totals {
  const version = db.query<{ data_version: number }, []>("PRAGMA main.data_version").get()!.data_version;
  // A different connection can insert a row which this connection then
  // deletes before its next read. Until reseeded that signed delta may be
  // negative. Reject stale or inconsistent totals at consumption, never
  // block a deletion on an obsolete projection.
  const known = db.query<Totals, [number]>(
    `SELECT * FROM temp.capacity_totals WHERE id = 1 AND data_version = ?
       AND min(documents, text_bytes, payload_bytes, chunks, links, backlog_depth, phantoms) >= 0
       AND phantoms <= backlog_depth AND backlog_depth <= chunks`,
  ).get(version);
  return known ?? db.query<Totals, [number]>(queryOnly(db) ? MEASURE_SQL : SEED_SQL).get(version)!;
}

export function remainingCapacity(db: Database, exclude: readonly string[]): NativeCorpusSize {
  const read = () => {
    const { documents, text_bytes, payload_bytes, chunks, links } = totals(db);
    if (exclude.length === 0) return { documents, text_bytes, payload_bytes, chunks, links };
    const used = db.query<NativeCorpusSize, [string]>(EXCLUDED_SQL).get(JSON.stringify(exclude))!;
    return {
      documents: documents - used.documents, text_bytes: text_bytes - used.text_bytes,
      payload_bytes: payload_bytes - used.payload_bytes, chunks: chunks - used.chunks, links: links - used.links,
    };
  };
  return db.inTransaction ? read() : db.transaction(read).deferred();
}

export function nativeHealthCounts(db: Database): NativeHealthCounts {
  const read = () => {
    const { documents, text_bytes, backlog_depth, phantoms } = totals(db);
    return { documents, text_bytes, backlog_depth, phantoms };
  };
  return db.inTransaction ? read() : db.transaction(read).deferred();
}
