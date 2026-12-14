import { selectedEventSql, type EvidenceSelection } from "../query/selection";
import type { Database } from "bun:sqlite";
import type { Sensitivity } from "../agents/types";
import { machineOriginSql } from "../canon/origin";
import { MAX_RETRIEVAL_LIMIT } from "../contracts/retrieval";
import type { RetrievalAuthority } from "../contracts/retrieval";
import { readDerivedHolds } from "../derived-holds";
import { readDerivedMeta } from "../derived-meta";
import { tableExists } from "../ledger/schema";
import { sourceServingSql, type SourceServingScope } from "../ledger/source-grants";
import { ceilingSql, instantBoundPair, instantPairSql, requireCeiling } from "../query/sql";
import { placeholders } from "../util/sql";
import type { DocScope } from "./indexer";
import { isQuestionQuery, RELAX_BELOW_MATCHES, toRelaxedFtsQuery } from "./relax";
import type { RelaxedQuery } from "./relax";
import { currentVersionSql, laterVersionConditions } from "./versions";

export interface SearchOptions {
  selection?: EvidenceSelection;
  scope?: DocScope | "all";
  limit?: number;
  ceiling: Sensitivity;
  types?: string[];
  since?: string;
  until?: string;
  subjects?: string[];
  excludePaths?: string[];
}

export interface SearchHit {
  doc_id: string;
  scope: DocScope;
  title: string;
  path: string;
  page_type: string;
  sensitivity: string;
  taint: "clean" | "quoted";
  authority: RetrievalAuthority;
  occurred_at: string;
  connector_id: string;
  subjects: string[];
  snippet: string;
  rank: number;
  /**
   * Share of the query's content terms this hit contains, in (0, 1]. A
   * literal match is 1. A relaxed match is below 1 when it lacks some terms,
   * so a caller can abstain on a weak answer.
   */
  coverage: number;
}

export interface SearchResult {
  hits: SearchHit[];
  degraded: string[];
}

interface SearchRow extends Omit<SearchHit, "subjects"> {
  subjects: string;
}

/** Labels a relaxed search: it answered, or it tried and found nothing. */
export const RELAXED_LABEL = "query-relaxed";
export const NO_MATCH_LABEL = "query-no-match";

const BOOLEAN_OPERATORS = new Set(["AND", "OR", "NOT", "NEAR"]);
const OCCURRED_AT_PAIR = instantPairSql("search_docs.occurred_at");
const HAS_TOKEN_CHAR = /[\p{L}\p{N}]/u;
const ASCII_ONLY = /^[\x00-\x7f]+$/;
const MAX_QUERY_CHARS = 32_000;
const MAX_FILTER = 1_000;
const MAX_RANK_TERMS = 12;
const BODY_RANK_PREFIX_CHARS = 8_192;
/**
 * Bounded per-tier FTS5 candidate caps for literal queries. Filters run inside
 * every tier before LIMIT, so hidden documents never displace visible ones and
 * corpus-wide statistics never enter scoring.
 */
const CANDIDATE_TITLE_CAP = 500;
const CANDIDATE_CANON_CAP = 2_000;
const CANDIDATE_GENERAL_CAP = 600;
const CANDIDATE_FAST_CAP = 600;
// Count per-document match spans in pure SQL rather than corpus-wide BM25 or
// FTS5 highlight(): adding evidence a reader cannot see never changes ranking,
// and scoring avoids re-tokenizing every matching body in FTS5. Titles count
// four times as much as body matches; length normalization is capped so long
// entity pages are not buried by short digests.
const frequency = (spans: string) => `(1.0 - 1.0 / (1.0 + (${spans})))`;
/**
 * Rank is negative, so scaling toward zero ranks a page lower. Loop-written
 * pages and rollups lose a close call to a page the owner wrote.
 */
const MACHINE_EXHAUST_WEIGHT = 0.5;
const MACHINE_EXHAUST_SQL = `(search_docs.scope = 'canon' AND (${machineOriginSql("search_docs.path")} OR search_docs.page_type = 'rollup'))`;

interface RankSpec {
  sql: string;
  adjustedSql: string;
  bindings: string[];
}

function columnSpanCountSql(
  colSql: string,
  terms: readonly string[],
): { sql: string; bindings: string[] } {
  if (terms.length === 0) return { sql: "0.0", bindings: [] };
  const parts: string[] = [];
  const bindings: string[] = [];
  for (const term of terms) {
    const lower = term.toLowerCase();
    const cpLen = Array.from(lower).length;
    if (cpLen === 0) continue;
    if (ASCII_ONLY.test(term) || term === lower) {
      parts.push(`((length(${colSql}) - length(replace(lower(${colSql}), ?, ''))) / ${cpLen}.0)`);
      bindings.push(lower);
    } else {
      parts.push(
        `((length(${colSql}) - length(replace(replace(lower(${colSql}), ?, ''), ?, ''))) / ${cpLen}.0)`,
      );
      bindings.push(term, lower);
    }
  }
  return parts.length === 0
    ? { sql: "0.0", bindings: [] }
    : { sql: parts.join(" + "), bindings };
}

function buildRankSpec(terms: readonly string[]): RankSpec {
  const titleCount = columnSpanCountSql("search_docs.title", terms);
  const bodySlice = `substr(search_docs.body, 1, ${BODY_RANK_PREFIX_CHARS})`;
  const bodyCount = columnSpanCountSql(bodySlice, terms);
  // Every candidate already matched FTS5; clamping the weighted frequency to
  // 0.5 (= frequency(1)) guarantees diacritic-folded or deep-body matches with
  // 0 ASCII prefix hits keep a strictly negative rank without repeating titleCount.
  const sql = `-max(4.0 * (${frequency(titleCount.sql)}) + (${frequency(bodyCount.sql)}), 0.5) / (1000.0 + min(length(search_docs.body), 1000))`;
  const adjustedSql = `${sql} * CASE WHEN ${MACHINE_EXHAUST_SQL} THEN ${MACHINE_EXHAUST_WEIGHT} ELSE 1.0 END`;
  return {
    sql,
    adjustedSql,
    bindings: [...titleCount.bindings, ...bodyCount.bindings],
  };
}

function literalRankTerms(parsed: readonly { value: string; prefix: boolean }[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const { value } of parsed) {
    const key = value.toLowerCase();
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    out.push(value);
    if (out.length >= MAX_RANK_TERMS) break;
  }
  return out;
}

function relaxedRankTerms(relaxed: RelaxedQuery): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const termExpr of relaxed.terms) {
    const atoms: string[] = [];
    for (const match of termExpr.matchAll(/"((?:[^"]|"")+)"/g)) {
      const atom = match[1]!.replaceAll('""', '"');
      if (atom.length > 0) atoms.push(atom);
    }
    atoms.sort((a, b) => a.length - b.length);
    const minimal: string[] = [];
    for (const atom of atoms) {
      const lower = atom.toLowerCase();
      if (minimal.some((shorter) => lower.startsWith(shorter.toLowerCase()))) continue;
      minimal.push(atom);
    }
    for (const atom of minimal) {
      const key = atom.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(atom);
      if (out.length >= MAX_RANK_TERMS) return out;
    }
  }
  return out;
}

interface SearchPlan {
  /** A WITH clause the relaxed query needs ahead of its SELECT, or empty. */
  head: string;
  /** Bindings for `head`. */
  headBindings: (string | number)[];
  tail: string | null;
  /** Bindings for `tail`. */
  tailBindings: (string | number)[];
  /** Per-document zero-IDF-leak rank expression and its bindings. */
  rankSql: string;
  rankBindings: string[];
  /** FTS5 MATCH query used for snippet generation on the final returned rows. */
  snippetMatch: string;
  /** SQL for the hit's share of the query's terms; null for a literal match, which is 1. */
  coverage: string | null;
  relaxed: boolean;
  degraded: string[];
}

const EMPTY_PLAN = {
  head: "",
  headBindings: [],
  tail: null,
  tailBindings: [],
  rankSql: "0.0",
  rankBindings: [],
  snippetMatch: "",
  coverage: null,
  relaxed: false,
};

/** Names a relaxed search's outcome from the rows it produced. */
function relaxedOutcome(plan: SearchPlan, rows: number, skip: number): string[] {
  if (!plan.relaxed) return [];
  return [RELAXED_LABEL, ...(rows === 0 && skip === 0 ? [NO_MATCH_LABEL] : [])];
}

/**
 * Candidates that contain at least `required` of the query's terms. Each term
 * is matched on its own, so the count is exact rather than a ranking guess.
 */
function coverageCte(relaxed: RelaxedQuery): { sql: string; bindings: string[] } {
  const terms = relaxed.terms
    .map(() => "SELECT rowid AS id FROM search_docs WHERE search_docs MATCH ?")
    .join(" UNION ALL ");
  return {
    sql: `WITH covered(id, terms) AS (SELECT id, count(*) FROM (${terms}) GROUP BY id HAVING count(*) >= ${relaxed.required}) `,
    bindings: relaxed.terms,
  };
}

function tokens(raw: string): string[] {
  const result: string[] = [];
  let current = "";
  let quoted = false;

  for (let index = 0; index < raw.length; index += 1) {
    const character = raw[index] as string;
    if (character === '"') {
      if (quoted && raw[index + 1] === '"') {
        current += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
      continue;
    }
    if (/\s/.test(character) && !quoted) {
      if (current.length > 0) result.push(current);
      current = "";
    } else {
      current += character;
    }
  }
  if (current.length > 0) result.push(current);
  return result;
}

function sanitizeToken(raw: string): { value: string; prefix: boolean } | null {
  let value = raw.replace(/[\u0000-\u001f\u007f]/g, "");
  if (BOOLEAN_OPERATORS.has(value.toUpperCase())) return null;

  const prefix =
    value.length > 1 &&
    value.endsWith("*") &&
    value.indexOf("*") === value.length - 1;
  value = value.replace(/\*/g, "");
  if (!HAS_TOKEN_CHAR.test(value)) return null;
  return { value, prefix };
}

function parseTokens(raw: string): { value: string; prefix: boolean }[] {
  return tokens(raw)
    .map(sanitizeToken)
    .filter((token): token is { value: string; prefix: boolean } => token !== null);
}

function formatFtsToken({ value, prefix }: { value: string; prefix: boolean }): string {
  return `"${value.replaceAll('"', '""')}"${prefix ? "*" : ""}`;
}

export function toFtsQuery(raw: string): string {
  return parseTokens(raw).map(formatFtsToken).join(" ");
}

function validLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 0 || limit > MAX_RETRIEVAL_LIMIT) {
    throw new RangeError(
      `search limit must be an integer between 0 and ${MAX_RETRIEVAL_LIMIT}`,
    );
  }
  return limit;
}

/** Internal ranked-window skip. Not a public search cursor. */
function validOffset(offset: number | undefined): number {
  if (offset === undefined) return 0;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new RangeError("search offset must be a non-negative integer");
  }
  return offset;
}

function validQueryText(query: string): string {
  if (query.length > MAX_QUERY_CHARS) {
    throw new RangeError(
      `search query must be at most ${MAX_QUERY_CHARS} characters`,
    );
  }
  return query;
}

function validFilters(values: string[] | undefined, field: string): string[] | undefined {
  if (values === undefined) return undefined;
  if (values.length > MAX_FILTER) {
    throw new RangeError(`search ${field} must have at most ${MAX_FILTER} entries`);
  }
  if (
    values.some(
      (value) => value.length === 0 || value.length > 4_096,
    )
  ) {
    throw new RangeError(`search ${field} entries are invalid`);
  }
  return values;
}

/** Shared bounded selection; only the internal audit projection omits a ceiling. */
function searchPlan(
  db: Database,
  query: string,
  opts: Omit<SearchOptions, "ceiling">,
  ceiling: number | null,
  source?: SourceServingScope,
  offset?: number,
  canonIds?: readonly string[],
  canonPaths?: readonly string[],
  windows = 1,
): SearchPlan {
  const parsedTokens = parseTokens(validQueryText(query));
  const ftsQuery = parsedTokens.map(formatFtsToken).join(" ");
  const degraded: string[] = [];
  if (ftsQuery.length === 0) {
    return { ...EMPTY_PLAN, degraded: ["query-empty"] };
  }
  const limit = validLimit(opts.limit ?? 50);
  const skip = validOffset(offset);
  const types = validFilters(opts.types, "types");
  const subjects = validFilters(opts.subjects, "subjects");
  const excludePaths = validFilters(opts.excludePaths, "excludePaths");
  if (limit === 0 || types?.length === 0 || subjects?.length === 0) {
    return { ...EMPTY_PLAN, degraded: [...degraded, "scope-empty"] };
  }

  // A global stamp can appear after indexing only hidden evidence. Scoped
  // readers use visible-corpus health checks, so do not read this owner-only
  // diagnostic even when its value would be omitted from the response.
  const meta = source?.owner === false ? null : readDerivedMeta(db, "search");
  if (meta !== null && meta.status !== "ok") {
    degraded.push(`index-${meta.status}`);
  }
  if (!tableExists(db, "search_docs")) {
    return { ...EMPTY_PLAN, degraded: [...degraded, "index-degraded"] };
  }

  const sharedClauses: string[] = [];
  const sharedBindings: (string | number)[] = [];
  const canonClauses: string[] = [];
  const canonBindings: (string | number)[] = [];
  const ledgerClauses: string[] = [];
  const ledgerBindings: (string | number)[] = [];

  if (opts.selection !== undefined) {
    const selected = selectedEventSql(opts.selection);
    ledgerClauses.push(`(search_docs.scope<>'ledger' OR EXISTS(SELECT 1 FROM events WHERE events.event_id=CASE WHEN search_docs.doc_id LIKE 'event:%' THEN substr(search_docs.doc_id,7) ELSE search_docs.doc_id END AND ${selected.sql}))`);
    ledgerBindings.push(...selected.bindings);
  }
  const heldPaths = canonIds === undefined && canonPaths === undefined ? [...readDerivedHolds(db).paths] : [];
  if (heldPaths.length > 0) {
    canonClauses.push(
      `(search_docs.scope != 'canon' OR path NOT IN (${placeholders(heldPaths.length)}))`,
    );
    canonBindings.push(...heldPaths);
  }
  if (opts.scope !== undefined && opts.scope !== "all") {
    sharedClauses.push("scope = ?");
    sharedBindings.push(opts.scope);
  }
  if (ceiling !== null) {
    sharedClauses.push(ceilingSql("search_docs.sensitivity"));
    sharedBindings.push(ceiling);
  }
  if (canonIds !== undefined) {
    if (canonIds.length === 0) {
      canonClauses.push("search_docs.scope != 'canon'");
    } else if (canonIds.length <= 500) {
      canonClauses.push(`(search_docs.scope != 'canon' OR search_docs.doc_id IN (${placeholders(canonIds.length)}))`);
      canonBindings.push(...canonIds);
    } else {
      canonClauses.push(`(search_docs.scope != 'canon' OR search_docs.doc_id IN (SELECT value FROM json_each(?)))`);
      canonBindings.push(JSON.stringify(canonIds));
    }
  }
  if (types !== undefined) {
    sharedClauses.push(`page_type IN (${placeholders(types.length)})`);
    sharedBindings.push(...types);
  }
  if (opts.since !== undefined || opts.until !== undefined) {
    // Canon pages have no occurrence-time contract; never bypass a time bound.
    sharedClauses.push("search_docs.scope = 'ledger'");
    if (opts.scope !== "ledger") degraded.push("canon-time-scope-unsupported");
  }
  if (opts.since !== undefined) {
    sharedClauses.push(`${OCCURRED_AT_PAIR} >= (?, ?)`);
    sharedBindings.push(...instantBoundPair(opts.since, "search since"));
  }
  if (opts.until !== undefined) {
    sharedClauses.push(`${OCCURRED_AT_PAIR} < (?, ?)`);
    sharedBindings.push(...instantBoundPair(opts.until, "search until"));
  }
  if (subjects !== undefined) {
    sharedClauses.push(`EXISTS (
      SELECT 1 FROM json_each(search_docs.subjects)
      WHERE value IN (${placeholders(subjects.length)})
    )`);
    sharedBindings.push(...subjects);
  }
  if (excludePaths !== undefined && excludePaths.length > 0) {
    sharedClauses.push(`path NOT IN (${placeholders(excludePaths.length)})`);
    sharedBindings.push(...excludePaths);
  }
  if (canonPaths !== undefined) {
    if (canonPaths.length === 0) {
      canonClauses.push("search_docs.scope != 'canon'");
    } else if (canonPaths.length <= 500) {
      canonClauses.push(`(search_docs.scope != 'canon' OR path IN (${placeholders(canonPaths.length)}))`);
      canonBindings.push(...canonPaths);
    } else {
      canonClauses.push("(search_docs.scope != 'canon' OR path IN (SELECT value FROM json_each(?)))");
      canonBindings.push(JSON.stringify(canonPaths));
    }
  }
  const eventIdExpr = `CASE WHEN search_docs.doc_id LIKE 'event:%' THEN substr(search_docs.doc_id, 7) ELSE search_docs.doc_id END`;
  const ledgerSourcePredicate =
    opts.scope !== "canon" && source !== undefined ? sourceServingSql(db, source, ceiling) : null;
  // A standalone floor projection can be queried without a ledger. Serving
  // still requires live ledger evidence; when it is present, choose the
  // reader's current source version before counting or limiting matches.
  const versionScope =
    opts.scope !== "canon" && tableExists(db, "events")
      ? {
          ceiling,
          ...(types === undefined ? {} : { types }),
          ...(subjects === undefined ? {} : { subjects }),
          ...(opts.since === undefined ? {} : { since: opts.since }),
          ...(opts.until === undefined ? {} : { until: opts.until }),
          ...(source === undefined ? {} : { source }),
        }
      : null;

  if (ledgerSourcePredicate !== null && versionScope !== null) {
    const currentVersionPredicate = currentVersionSql(db, versionScope);
    // Combine source authorization and current-version check into one events lookup.
    ledgerClauses.push(`(search_docs.scope != 'ledger' OR EXISTS (
      SELECT 1 FROM events
       WHERE events.event_id = ${eventIdExpr}
         AND ${ledgerSourcePredicate.sql}
         AND ${currentVersionPredicate.sql}
    ))`);
    ledgerBindings.push(...ledgerSourcePredicate.bindings, ...currentVersionPredicate.bindings);
  } else {
    if (ledgerSourcePredicate !== null) {
      // Ledger rows correlate to events so LIMIT counts authorized identities.
      // Canon live provenance is vault-admitted, not an FTS primitive.
      ledgerClauses.push(`(search_docs.scope != 'ledger' OR EXISTS (
        SELECT 1 FROM events
         WHERE events.event_id = ${eventIdExpr}
           AND ${ledgerSourcePredicate.sql}
      ))`);
      ledgerBindings.push(...ledgerSourcePredicate.bindings);
    }
    if (versionScope !== null) {
      const laterCond = laterVersionConditions(db, versionScope);
      ledgerClauses.push(`(search_docs.scope != 'ledger' OR NOT EXISTS (
        SELECT 1 FROM events JOIN events AS later ON ${laterCond.sql}
         WHERE events.event_id = ${eventIdExpr}
      ))`);
      ledgerBindings.push(...laterCond.bindings);
    }
  }
  if (source !== undefined) {
    const denied = source.deny_classes ?? [];
    if (!source.owner && denied.length > 0) {
      // Filter classes before the ranked window, so hidden canon does not
      // consume candidate slots. Snapshot authorization still verifies bytes.
      if (denied.includes("credential") && tableExists(db, "canon_page_classes")) {
        canonClauses.push(`(search_docs.scope != 'canon' OR NOT EXISTS (
          SELECT 1 FROM canon_page_classes pc WHERE pc.credential=1
            AND (search_docs.doc_id=pc.page_id OR search_docs.doc_id='page:' || pc.page_id)
        ))`);
      }
      if (tableExists(db, "event_classes")) {
        canonClauses.push(`(search_docs.scope != 'canon' OR NOT EXISTS (
          SELECT 1 FROM json_each(search_docs.provenance) src JOIN event_classes ec
            ON ec.event_id=CASE WHEN src.value LIKE 'event:%' THEN substr(src.value, 7) ELSE src.value END
           WHERE ec.class IN (${placeholders(denied.length)})
        ))`);
        canonBindings.push(...denied);
      }
    }
  }
  const clauses = [...sharedClauses, ...canonClauses, ...ledgerClauses];
  const bindings = [...sharedBindings, ...canonBindings, ...ledgerBindings];
  const filters = clauses.map((clause) => ` AND ${clause}`).join("");
  const canonOnlyClauses = [...sharedClauses, ...canonClauses];
  const canonOnlyBindings = [...sharedBindings, ...canonBindings];
  const canonOnlyFilters = canonOnlyClauses.map((clause) => ` AND ${clause}`).join("");

  // A question that finds almost nothing literally is retried as its content
  // words; an unanswerable one then matches nothing instead of everything.
  const question = toRelaxedFtsQuery(query);
  const literal = question === null
    ? RELAX_BELOW_MATCHES
    : db
        .query<{ found: number }, (string | number)[]>(
          `SELECT count(*) AS found FROM (
             SELECT 1 FROM search_docs WHERE search_docs MATCH ?${filters} LIMIT ${RELAX_BELOW_MATCHES}
           )`,
        )
        .get(ftsQuery, ...bindings)!.found;
  const relaxed = question !== null && literal < RELAX_BELOW_MATCHES ? question : null;

  // Partial-coverage relaxed matches require per-document coherence (either a
  // title match or proximate co-occurrence of distinct query terms) so long
  // unrelated pages do not pass on coincidental distant words.
  const coherenceFilter =
    relaxed !== null && relaxed.coherence !== null
      ? ` AND (covered.terms = ${relaxed.terms.length} OR search_docs.rowid IN (SELECT rowid FROM search_docs WHERE search_docs MATCH ?))`
      : "";
  const coherenceBindings =
    relaxed !== null && relaxed.coherence !== null ? [relaxed.coherence] : [];

  // An exact title keeps its boost even when a question takes the relaxed path.
  const rank = buildRankSpec(
    relaxed === null ? literalRankTerms(parsedTokens) : relaxedRankTerms(relaxed),
  );
  const order = ["CASE WHEN trim(search_docs.title) = ? COLLATE NOCASE THEN 0 ELSE 1 END"];
  const orderBindings: (string | number)[] = [query.trim()];
  if (relaxed !== null) order.push("covered.terms DESC");
  order.push(rank.adjustedSql, "scope", "doc_id");
  orderBindings.push(...rank.bindings);

  if (relaxed !== null) {
    const covered = coverageCte(relaxed);
    return {
      head: covered.sql,
      headBindings: covered.bindings,
      tail: `FROM search_docs JOIN covered ON covered.id = search_docs.rowid WHERE 1=1${filters}${coherenceFilter} ORDER BY ${order.join(", ")} LIMIT ?${skip === 0 ? "" : " OFFSET ?"}`,
      tailBindings: [
        ...bindings,
        ...coherenceBindings,
        ...orderBindings,
        limit * windows,
        ...(skip === 0 ? [] : [skip]),
      ],
      rankSql: rank.sql,
      rankBindings: rank.bindings,
      snippetMatch: relaxed.fts,
      coverage: `covered.terms * 1.0 / ${relaxed.terms.length}`,
      relaxed: true,
      degraded,
    };
  }

  const need = limit * windows + skip;
  // Tiered rowid bounds consult global search_documents bounds, so only owner/unscoped
  // queries may enter this fast path; scoped readers always use the single exact filtered
  // FTS5 query below so hidden documents never alter their query shape or candidate window.
  if (source?.owner !== false && need <= CANDIDATE_FAST_CAP) {
    const ftsParts = parsedTokens.map(formatFtsToken);
    const titleMatch =
      ftsParts.length === 1
        ? `title : ${ftsParts[0]}`
        : `(${ftsQuery}) AND title : (${ftsParts.join(" OR ")})`;
    const hasTimeBound = opts.since !== undefined || opts.until !== undefined;
    const effectiveScope =
      hasTimeBound || opts.scope === "ledger"
        ? "ledger"
        : opts.scope === "canon"
          ? "canon"
          : "all";
    const hasSearchDocuments = tableExists(db, "search_documents");
    const canonBounds =
      effectiveScope !== "ledger" && hasSearchDocuments
        ? db
            .query<{ lo: number | null; hi: number | null; max_all: number | null }, []>(
              "SELECT min(rowid) AS lo, max(rowid) AS hi, (SELECT max(rowid) FROM search_documents) AS max_all FROM search_documents WHERE scope = 'canon'",
            )
            .get()
        : null;

    const tiers: string[] = [];
    const tierBindings: (string | number)[] = [];
    if (effectiveScope === "canon") {
      tiers.push(
        `SELECT rowid FROM (SELECT rowid FROM search_docs WHERE search_docs MATCH ?${canonOnlyFilters} ORDER BY rowid DESC LIMIT ${CANDIDATE_TITLE_CAP})`,
      );
      tierBindings.push(titleMatch, ...canonOnlyBindings);
      if (canonBounds === null || canonBounds.max_all === null) {
        // Standalone FTS fixture without search_documents rows.
        tiers.push(
          `SELECT rowid FROM (SELECT rowid FROM search_docs WHERE search_docs MATCH ?${canonOnlyFilters} ORDER BY rowid DESC LIMIT ${CANDIDATE_CANON_CAP})`,
        );
        tierBindings.push(ftsQuery, ...canonOnlyBindings);
      } else {
        if (canonBounds.lo !== null && canonBounds.hi !== null) {
          tiers.push(
            `SELECT rowid FROM (SELECT rowid FROM search_docs WHERE search_docs MATCH ? AND search_docs.rowid >= ? AND search_docs.rowid <= ?${canonOnlyFilters} ORDER BY rowid DESC LIMIT ${CANDIDATE_CANON_CAP})`,
          );
          tierBindings.push(ftsQuery, canonBounds.lo, canonBounds.hi, ...canonOnlyBindings);
        }
        // Catch any FTS row whose rowid drifted past search_documents (e.g. partial rebuilds).
        tiers.push(
          `SELECT rowid FROM (SELECT rowid FROM search_docs WHERE search_docs MATCH ? AND search_docs.rowid > ?${canonOnlyFilters} ORDER BY rowid DESC LIMIT ${CANDIDATE_CANON_CAP})`,
        );
        tierBindings.push(ftsQuery, canonBounds.max_all, ...canonOnlyBindings);
      }
    } else if (effectiveScope === "ledger") {
      tiers.push(
        `SELECT rowid FROM (SELECT rowid FROM search_docs WHERE search_docs MATCH ?${filters} ORDER BY rowid DESC LIMIT ${CANDIDATE_TITLE_CAP})`,
        `SELECT rowid FROM (SELECT rowid FROM search_docs WHERE search_docs MATCH ?${filters} ORDER BY rowid DESC LIMIT ${CANDIDATE_GENERAL_CAP})`,
      );
      tierBindings.push(titleMatch, ...bindings, ftsQuery, ...bindings);
    } else {
      tiers.push(
        `SELECT rowid FROM (SELECT rowid FROM search_docs WHERE search_docs MATCH ?${filters} ORDER BY rowid DESC LIMIT ${CANDIDATE_TITLE_CAP})`,
      );
      tierBindings.push(titleMatch, ...bindings);
      if (canonBounds !== null && canonBounds.lo !== null && canonBounds.hi !== null) {
        tiers.push(
          `SELECT rowid FROM (SELECT rowid FROM search_docs WHERE search_docs MATCH ? AND search_docs.rowid >= ? AND search_docs.rowid <= ? AND search_docs.scope = 'canon'${canonOnlyFilters} ORDER BY rowid DESC LIMIT ${CANDIDATE_CANON_CAP})`,
        );
        tierBindings.push(ftsQuery, canonBounds.lo, canonBounds.hi, ...canonOnlyBindings);
      }
      if (canonBounds !== null && canonBounds.max_all !== null) {
        tiers.push(
          `SELECT rowid FROM (SELECT rowid FROM search_docs WHERE search_docs MATCH ? AND search_docs.rowid > ? AND search_docs.scope = 'canon'${canonOnlyFilters} ORDER BY rowid DESC LIMIT ${CANDIDATE_CANON_CAP})`,
        );
        tierBindings.push(ftsQuery, canonBounds.max_all, ...canonOnlyBindings);
      }
      tiers.push(
        `SELECT rowid FROM (SELECT rowid FROM search_docs WHERE search_docs MATCH ?${filters} ORDER BY rowid DESC LIMIT ${CANDIDATE_GENERAL_CAP})`,
      );
      tierBindings.push(ftsQuery, ...bindings);
    }

    return {
      head: "",
      headBindings: [],
      tail: `FROM search_docs WHERE search_docs.rowid IN (${tiers.join(" UNION ")}) ORDER BY ${order.join(", ")} LIMIT ?${skip === 0 ? "" : " OFFSET ?"}`,
      tailBindings: [
        ...tierBindings,
        ...orderBindings,
        limit * windows,
        ...(skip === 0 ? [] : [skip]),
      ],
      rankSql: rank.sql,
      rankBindings: rank.bindings,
      snippetMatch: ftsQuery,
      coverage: null,
      relaxed: false,
      degraded,
    };
  }

  return {
    head: "",
    headBindings: [],
    tail: `FROM search_docs WHERE search_docs MATCH ?${filters} ORDER BY ${order.join(", ")} LIMIT ?${skip === 0 ? "" : " OFFSET ?"}`,
    tailBindings: [
      ftsQuery,
      ...bindings,
      ...orderBindings,
      limit * windows,
      ...(skip === 0 ? [] : [skip]),
    ],
    rankSql: rank.sql,
    rankBindings: rank.bindings,
    snippetMatch: ftsQuery,
    coverage: null,
    relaxed: false,
    degraded,
  };
}

interface RankedSearchRow extends Omit<SearchRow, "snippet" | "rank"> {
  rowid: number;
}

interface SnippetAndRankRow {
  rowid: number;
  snippet: string;
  rank: number;
}

export function searchResult(
  db: Database,
  query: string,
  opts: SearchOptions,
): SearchResult {
  const ceiling = requireCeiling(opts?.ceiling);
  const plan = searchPlan(db, query, opts, ceiling);
  if (plan.tail === null) return { hits: [], degraded: plan.degraded };

  const rows = db
    .query<RankedSearchRow, (string | number)[]>(
      `${plan.head}SELECT
         search_docs.rowid AS rowid,
         doc_id,
         scope,
         title,
         path,
         page_type,
         sensitivity,
         taint,
         authority,
         occurred_at,
         connector_id,
         subjects,
         ${plan.coverage ?? "1.0"} AS coverage
       ${plan.tail}`,
    )
    .all(...plan.headBindings, ...plan.tailBindings);

  const metaByRowid = new Map<number, SnippetAndRankRow>();
  if (rows.length > 0) {
    const rowids = rows.map((row) => row.rowid);
    const details = db
      .query<SnippetAndRankRow, (string | number)[]>(
        `SELECT rowid,
                snippet(search_docs, 3, '[', ']', '…', 24) AS snippet,
                ${plan.rankSql} AS rank
           FROM search_docs
          WHERE search_docs MATCH ? AND rowid IN (${placeholders(rowids.length)})`,
      )
      .all(...plan.rankBindings, plan.snippetMatch, ...rowids);
    for (const detail of details) metaByRowid.set(detail.rowid, detail);
  }

  return {
    hits: rows.map(({ rowid, subjects, ...rest }) => {
      const detail = metaByRowid.get(rowid);
      return {
        ...rest,
        snippet: detail?.snippet ?? "",
        rank: detail?.rank ?? 0,
        subjects: JSON.parse(subjects) as string[],
      };
    }),
    degraded: [...new Set([...plan.degraded, ...relaxedOutcome(plan, rows.length, 0), ...(rows.length === 0 && isQuestionQuery(query) ? [NO_MATCH_LABEL] : [])])],
  };
}

/** An identity, plus the share of the query's terms it holds when the query was relaxed. */
export type AuditCandidate = Pick<SearchHit, "doc_id" | "scope"> & { coverage?: number };

/** Bounds one audit statement to the owner's withheld scan: five windows of the retrieval limit. */
const MAX_AUDIT_WINDOWS = 5;

/** Internal audit identities only. Deliberately excluded from public exports. */
export function searchAuditCandidates(
  db: Database,
  query: string,
  opts: Omit<SearchOptions, "ceiling"> & {
    /** Scoped readers cannot enumerate candidates above their ceiling. */
    ceiling?: Sensitivity;
    source?: SourceServingScope;
    /** Canon paths admitted before indexing work or result caps. */
    canonPaths?: readonly string[];
    /** Ranked-window skip for serving. Absent from SearchOptions and public search(). */
    offset?: number;
    /** Serving admits live provenance before matching, limiting and ranking. */
    canonIds?: readonly string[];
    /**
     * Consecutive ranked windows of `limit` read in one statement, as the
     * windows `offset` would page through, so one snapshot ranks them all.
     */
    windows?: number;
  },
): { candidates: AuditCandidate[]; degraded: string[] } {
  const { source, offset, canonIds, canonPaths, ceiling, windows, ...rest } = opts;
  if (windows !== undefined && (!Number.isInteger(windows) || windows < 1 || windows > MAX_AUDIT_WINDOWS)) {
    throw new RangeError(`search windows must be an integer between 1 and ${MAX_AUDIT_WINDOWS}`);
  }
  const plan = searchPlan(
    db,
    query,
    rest,
    ceiling === undefined ? null : requireCeiling(ceiling),
    source,
    offset,
    canonIds,
    canonPaths,
    windows,
  );
  const candidates = plan.tail === null ? [] : db
    .query<AuditCandidate, (string | number)[]>(
      `${plan.head}SELECT doc_id, scope${plan.coverage === null ? "" : `, ${plan.coverage} AS coverage`} ${plan.tail}`,
    )
    .all(...plan.headBindings, ...plan.tailBindings);
  return {
    candidates,
    degraded: [...plan.degraded, ...relaxedOutcome(plan, candidates.length, offset ?? 0)],
  };
}

export function search(
  db: Database,
  query: string,
  opts: SearchOptions,
): SearchHit[] {
  return searchResult(db, query, opts).hits;
}
