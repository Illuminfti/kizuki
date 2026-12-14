import type { Database, SQLQueryBindings } from "bun:sqlite";
import {
  allowedSensitivitiesForCeiling, clampInt, parseStringArrayJson, requireSensitivity,
  safeSensitivity, sqlPlaceholders, type MemtSensitivity,
} from "./db";
import { admitsEvidence, type EvidenceCheck } from "./evidence";
import type { EngramBriefingInput, ExperienceOutcome, ExperienceRecord } from "./experience";
import {
  experimentWindow, historyPattern, registryStamp, validExperimentQuery,
  type ExperimentQuery, type ExperimentWindow,
} from "./history";
import { supportedLessonIds } from "./lesson-support";

export interface ExperienceMetaRow {
  id: string;
  domain: string;
  scope_key: string;
  sensitivity: string;
  condition: string;
  recommendation: string;
  verification: string;
  outcome: string;
  citations_json: string;
  confidence: number;
  use_count: number;
  internalized_in_snapshot: string | null;
  has_embedding: number;
  created_at: string;
  updated_at: string;
}

export const EXPERIENCE_META_COLS = `e.id, e.domain, e.scope_key, e.sensitivity, e.condition, e.recommendation,
  e.verification, e.outcome, e.citations_json, e.confidence, e.use_count, e.internalized_in_snapshot,
  (e.embedding IS NOT NULL AND length(e.embedding) > 0) AS has_embedding, e.created_at, e.updated_at`;

export const HARNESS_EXPERIMENT_DOMAIN = "harness-sim";

// Match the reserved ASCII name even in pre-validation imports. Keep
// exact equality (and its index) for all deliberate experiment reads.
// The SQL trim set mirrors String.trim(), including nonbreaking spaces.
export function ordinaryDomainSql(alias: string): string {
  // Trimming cannot lengthen a short domain into the reserved ASCII name.
  return `(octet_length(${alias}.domain) < ${HARNESS_EXPERIMENT_DOMAIN.length} OR
    trim(${alias}.domain, char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,
    8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)) COLLATE NOCASE <> '${HARNESS_EXPERIMENT_DOMAIN}')`;
}

/** Project trials and curated summaries require a deliberate, exact lookup.
 * A scope is a recall boundary. Sensitivity checks still apply independently.
 */

export function includeExperiments(domain: string | null, scopeKey: string | null): boolean {
  return domain === HARNESS_EXPERIMENT_DOMAIN && Boolean(scopeKey);
}

export function buildExperienceFilter(
  db: Database,
  alias: string,
  opts: {
    readonly sensitivityCeiling?: MemtSensitivity;
    readonly outcomes?: readonly ExperienceOutcome[];
    readonly excludeSuperseded?: boolean;
    readonly domain?: string | null;
    readonly scopeKey?: string | null;
    readonly history?: { readonly tag?: string; readonly limit: number };
    readonly allowSupport?: EngramBriefingInput["allow"];
    readonly onlyIds?: readonly string[];
    readonly allowEvidence?: EvidenceCheck | undefined;
  },
): { clauses: string[]; params: SQLQueryBindings[]; historyKeys: string[] | undefined } {
  let historyKeys: string[] | undefined;
  const clauses: string[] = [];
  const params: SQLQueryBindings[] = [];
  if (opts.sensitivityCeiling !== undefined) {
    const allowed = allowedSensitivitiesForCeiling(opts.sensitivityCeiling);
    clauses.push(`${alias}.sensitivity IN (${sqlPlaceholders(allowed.length)})`);
    params.push(...allowed);
  }
  if (opts.outcomes !== undefined) {
    clauses.push(`${alias}.outcome IN (${sqlPlaceholders(opts.outcomes.length)})`);
    params.push(...opts.outcomes);
  } else if (opts.excludeSuperseded === true) {
    clauses.push(`${alias}.outcome != 'superseded'`);
  }
  const domain = opts.domain?.trim() ?? "";
  if (domain.length > 0) {
    clauses.push(`${alias}.domain = ?`);
    params.push(domain);
  }
  const scopeKey = opts.scopeKey?.trim() ?? "";
  if (!includeExperiments(domain, scopeKey)) {
    clauses.push(ordinaryDomainSql(alias));
  }
  if (scopeKey.length > 0) {
    clauses.push(`${alias}.scope_key = ?`);
    params.push(scopeKey);
  }
  if (includeExperiments(domain, scopeKey)) {
    // All project evidence is private, including ordinary notes and
    // malformed historical imports. Only attested lessons are shareable.
    clauses.push(`${alias}.outcome <> 'superseded'`);
    if (!validExperimentQuery(scopeKey)) clauses.push("0");
    else if (scopeKey !== "sim-harnesses") clauses.push(`${alias}.sensitivity = 'private'`);
    else {
      const ids = opts.sensitivityCeiling === "public" ? [] :
        supportedLessonIds(db, {
          allowEvidence: opts.allowEvidence, ...opts.history,
          allowSupport: opts.allowSupport === undefined ? undefined : row =>
            admitsEvidence(({citations}) => opts.allowSupport!({
              citations, id: row.id, domain, scopeKey: row.scope_key, sensitivity: "private", createdAt: row.created_at,
            }), row.citations_json),
        });
      clauses.push(`${alias}.id IN (SELECT value FROM json_each(?))`);
      params.push(JSON.stringify(ids));
    }
  }
  if (opts.history) {
    // Preselect the exact active trials before consulting the live ledger.
    // Shared source selectors are also checked on both supporting slots.
    clauses.push(`${alias}.condition GLOB ?`, `octet_length(${alias}.condition)=71`);
    params.push(historyPattern(opts.history.tag));
  }
  if (opts.onlyIds) {
    clauses.push(`${alias}.id IN (SELECT value FROM json_each(?))`);
    params.push(JSON.stringify(opts.onlyIds));
  }
  if (opts.allowEvidence && !(domain === HARNESS_EXPERIMENT_DOMAIN && scopeKey === "sim-harnesses")) {
    // Resolve only in-scope citations. Suppress denied candidates before
    // ranking, graph expansion, traversal caps, and mutations, all within
    // this same registry snapshot. Never retain a ledger decision here.
    // The private history window needs only limit+1 admitted keys to decide
    // whether to rank. Collect them on this same walk. Still check every
    // later citation so a denied row cannot win overflow ranking.
    const limit = opts.history?.limit;
    const before = limit === undefined ? undefined : registryStamp(db);
    if (limit !== undefined) historyKeys = [];
    const emptyAllowed = opts.allowEvidence({citations: []});
    if (!emptyAllowed) clauses.push(`${alias}.citations_json <> '[]'`);
    const denied: string[] = [];
    using rows = db.prepare<{id:string;citations_json:string}, SQLQueryBindings[]>(`
      SELECT ${alias}.id, ${alias}.citations_json FROM experiences ${alias}
       WHERE ${clauses.join(" AND ")} ${emptyAllowed && limit === undefined ? "AND "+alias+".citations_json <> '[]'" : ""}`);
    for (const row of rows.iterate(...params)) {
      if (!(emptyAllowed && row.citations_json === "[]") && !admitsEvidence(opts.allowEvidence,row.citations_json)) {
        denied.push(row.id);
      } else if (historyKeys && limit !== undefined && historyKeys.length <= limit) {
        historyKeys.push(row.id);
      }
    }
    if (before !== undefined && (!db.inTransaction || registryStamp(db) !== before)) {
      throw new Error("experiment registry changed during evidence checks");
    }
    if (denied.length > 0) {
      clauses.push(`${alias}.id NOT IN (SELECT value FROM json_each(?))`);
      params.push(JSON.stringify(denied));
    }
  }
  return { clauses, params, historyKeys };
}

export const makeExperienceRecord = (fields: ExperienceRecord): ExperienceRecord =>
  Object.freeze({ ...fields, citations: Object.freeze(fields.citations) });

export function metaRowToExperience(row: ExperienceMetaRow): ExperienceRecord {
  return makeExperienceRecord({
    id: row.id,
    domain: row.domain,
    scope_key: row.scope_key,
    sensitivity: safeSensitivity(row.sensitivity),
    condition: row.condition,
    recommendation: row.recommendation,
    verification: row.verification,
    outcome: row.outcome as ExperienceOutcome,
    citations: parseStringArrayJson(row.citations_json),
    confidence: row.confidence,
    use_count: row.use_count,
    internalized_in_snapshot: row.internalized_in_snapshot,
    has_embedding: row.has_embedding !== 0,
    created_at: row.created_at,
    updated_at: row.updated_at,
  });
}

/** Exact active trials. Diagnosis and attempt tags are fixed-width.
 * No vector cache, trace, link expansion or unrelated FTS postings. */
export function experimentHistory(db: Database, input: ExperimentQuery): ExperimentWindow {
  // Overflow ranking and the initial limit check must see a single
  // snapshot even for direct callers outside withReadOnlyBank.
  if (!db.inTransaction) {
    return db.transaction(() => experimentHistory(db, input)).deferred();
  }
  const { scopeKey, condition } = input;
  if (!validExperimentQuery(scopeKey, condition)) throw new TypeError("invalid experiment scope or condition");
  const shared = scopeKey === "sim-harnesses";
  const limit = clampInt(input.limit, 100, 1, 100);
  const { clauses, params, historyKeys } = buildExperienceFilter(db, "e", {
    sensitivityCeiling: requireSensitivity(input.sensitivityCeiling),
    outcomes: shared ? ["verified"] : ["failed", "observed"],
    domain: HARNESS_EXPERIMENT_DOMAIN, scopeKey, allowEvidence: input.allowEvidence,
    history: condition === undefined ? {limit} : {limit,tag:condition},
  });
  const { rows, truncated } = experimentWindow<ExperienceMetaRow>(
    db, EXPERIENCE_META_COLS, clauses.join(" AND "), params, limit,
    condition?.startsWith("simkey") ?? false, historyKeys,
  );
  return { experiences: rows.map(metaRowToExperience), truncated };
}
