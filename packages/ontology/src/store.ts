import { constants, Database } from "bun:sqlite";
import type { Statement } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  allowedOntologySensitivities,
  assertValidSensitivity,
  dedupeStrings,
  isNamespacedSubjectId,
  normalizeAttributes,
  normalizeOntologySensitivity,
  normalizeTermKey,
  nowIso,
  parseJsonArray,
  parseJsonObject,
  termMatchesAllowedSubjects,
  withinOntologySensitivity,
} from "./types";
import type {
  OntologyAttribute,
  OntologyCertification,
  OntologyCertificationAction,
  OntologyCertificationReceipt,
  OntologyMetric,
  OntologyRelation,
  OntologyScopeOptions,
  OntologySensitivity,
  OntologyStatus,
  OntologyTargetKind,
  OntologyTerm,
  OntologyTermFamily,
} from "./types";

export const ONTOLOGY_SCHEMA_VERSION = "1";

export function defaultOntologyDbPath(vaultPath: string): string {
  return join(vaultPath, ".kizuki", "ontology.sqlite");
}

const ONTOLOGY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS ontology_terms (
  term_id TEXT PRIMARY KEY,
  canonical_name TEXT NOT NULL,
  normalized_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  domain TEXT NOT NULL,
  description TEXT NOT NULL,
  synonyms_json TEXT NOT NULL,
  subjects_json TEXT NOT NULL DEFAULT '[]',
  attributes_json TEXT NOT NULL,
  provenance_json TEXT NOT NULL,
  sensitivity TEXT NOT NULL CHECK(sensitivity IN ('public', 'personal', 'private')),
  evidence_count INTEGER NOT NULL CHECK(evidence_count >= 0),
  certification TEXT NOT NULL CHECK(certification IN ('draft', 'certified')),
  certified_by TEXT,
  certified_at TEXT,
  family_id TEXT,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_ontology_terms_domain ON ontology_terms(domain);
CREATE INDEX IF NOT EXISTS idx_ontology_terms_family ON ontology_terms(family_id);
CREATE INDEX IF NOT EXISTS idx_ontology_terms_cert_sens ON ontology_terms(certification, sensitivity);

CREATE TABLE IF NOT EXISTS ontology_term_families (
  family_id TEXT PRIMARY KEY,
  prefix TEXT NOT NULL,
  domain TEXT NOT NULL,
  members_json TEXT NOT NULL,
  twin_count INTEGER NOT NULL CHECK(twin_count >= 0),
  mirrored_edge_count INTEGER NOT NULL CHECK(mirrored_edge_count >= 0),
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_ontology_term_families_domain ON ontology_term_families(domain, prefix);

CREATE TABLE IF NOT EXISTS ontology_relations (
  relation_id TEXT PRIMARY KEY,
  source_term_id TEXT NOT NULL,
  target_term_id TEXT NOT NULL,
  relation_kind TEXT NOT NULL,
  evidence_count INTEGER NOT NULL CHECK(evidence_count >= 0),
  confidence REAL NOT NULL CHECK(confidence >= 0.0 AND confidence <= 1.0),
  is_default_join INTEGER NOT NULL CHECK(is_default_join IN (0, 1)),
  support_refs_json TEXT NOT NULL,
  sensitivity TEXT NOT NULL CHECK(sensitivity IN ('public', 'personal', 'private')),
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_ontology_relations_src ON ontology_relations(source_term_id);
CREATE INDEX IF NOT EXISTS idx_ontology_relations_dst ON ontology_relations(target_term_id);
CREATE INDEX IF NOT EXISTS idx_ontology_relations_pair ON ontology_relations(source_term_id, target_term_id, is_default_join DESC);

CREATE TABLE IF NOT EXISTS ontology_metrics (
  metric_id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  term_id TEXT,
  description TEXT NOT NULL,
  expression TEXT NOT NULL,
  grain TEXT NOT NULL,
  certification TEXT NOT NULL CHECK(certification IN ('draft', 'certified')),
  sensitivity TEXT NOT NULL CHECK(sensitivity IN ('public', 'personal', 'private')),
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_ontology_metrics_term ON ontology_metrics(term_id);

CREATE TABLE IF NOT EXISTS ontology_certifications (
  receipt_id TEXT PRIMARY KEY,
  target_kind TEXT NOT NULL CHECK(target_kind IN ('term', 'metric')),
  target_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('certify', 'uncertify', 'undo')),
  actor TEXT NOT NULL,
  before_json TEXT NOT NULL,
  after_json TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_ontology_certifications_target ON ontology_certifications(target_kind, target_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ontology_certifications_target_id ON ontology_certifications(target_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ontology_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
`;

function enforceFileMode0600(filePath: string): void {
  if (filePath === ":memory:" || filePath === "") return;
  for (const candidate of [filePath, `${filePath}-wal`, `${filePath}-shm`]) {
    if (!existsSync(candidate)) continue;
    try { chmodSync(candidate, 0o600); } catch { /* Best-effort on filesystems that disallow chmod. */ }
  }
}

function upsertSql(table: string, pk: string, cols: readonly string[]): string {
  const placeholders = cols.map(() => "?").join(", ");
  const updates = cols.filter((c) => c !== pk).map((c) => `${c} = excluded.${c}`).join(", ");
  return `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${placeholders}) ON CONFLICT(${pk}) DO UPDATE SET ${updates}`;
}

function buildWhere(
  sensitivityCeiling: OntologySensitivity | undefined,
  exacts: ReadonlyArray<readonly [string, string | undefined]>,
  extraClauses: readonly string[] = [],
): { whereSql: string; params: string[] } {
  const clauses: string[] = [...extraClauses];
  const params: string[] = [];
  if (sensitivityCeiling !== undefined) {
    const allowed = allowedOntologySensitivities(assertValidSensitivity(sensitivityCeiling));
    clauses.push(`sensitivity IN (${allowed.map(() => "?").join(", ")})`);
    params.push(...allowed);
  }
  for (const [col, val] of exacts) {
    if (val !== undefined) {
      clauses.push(`${col} = ?`);
      params.push(val);
    }
  }
  return { whereSql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "", params };
}

interface TermRow {
  term_id: string; canonical_name: string; normalized_key: string; kind: string; domain: string;
  description: string; synonyms_json: string; subjects_json?: string | undefined;
  attributes_json: string; provenance_json: string; sensitivity: string; evidence_count: number;
  certification: string; certified_by: string | null; certified_at: string | null;
  family_id: string | null; updated_at: string;
}

interface FamilyRow {
  family_id: string; prefix: string; domain: string; members_json: string;
  twin_count: number; mirrored_edge_count: number; updated_at: string;
}

interface RelationRow {
  relation_id: string; source_term_id: string; target_term_id: string; relation_kind: string;
  evidence_count: number; confidence: number; is_default_join: number;
  support_refs_json: string; sensitivity: string; updated_at: string;
}

interface MetricRow {
  metric_id: string; name: string; term_id: string | null; description: string;
  expression: string; grain: string; certification: string; sensitivity: string; updated_at: string;
}

interface CertificationRow {
  receipt_id: string; target_kind: string; target_id: string; action: string;
  actor: string; before_json: string; after_json: string; created_at: string;
}

const rowToTerm = (r: TermRow): OntologyTerm => ({
  termId: r.term_id,
  canonicalName: r.canonical_name,
  normalizedKey: r.normalized_key,
  kind: r.kind,
  domain: r.domain,
  description: r.description,
  synonyms: parseJsonArray<string>(r.synonyms_json),
  subjects: r.subjects_json !== undefined ? parseJsonArray<string>(r.subjects_json) : [],
  attributes: normalizeAttributes(parseJsonArray<string | OntologyAttribute>(r.attributes_json)),
  provenance: parseJsonArray<string>(r.provenance_json),
  sensitivity: normalizeOntologySensitivity(r.sensitivity, "private"),
  evidenceCount: r.evidence_count,
  certification: r.certification === "certified" ? "certified" : "draft",
  certifiedBy: r.certified_by,
  certifiedAt: r.certified_at,
  familyId: r.family_id,
  updatedAt: r.updated_at,
});

function rowToFamily(r: FamilyRow): OntologyTermFamily {
  const members: Record<string, string> = {};
  for (const [k, v] of Object.entries(parseJsonObject<Record<string, unknown>>(r.members_json))) {
    if (typeof v === "string") members[k] = v;
  }
  return {
    familyId: r.family_id,
    prefix: r.prefix,
    domain: r.domain,
    members,
    twinCount: r.twin_count,
    mirroredEdgeCount: r.mirrored_edge_count,
    updatedAt: r.updated_at,
  };
}

const rowToRelation = (r: RelationRow): OntologyRelation => ({
  relationId: r.relation_id,
  sourceTermId: r.source_term_id,
  targetTermId: r.target_term_id,
  relationKind: r.relation_kind,
  evidenceCount: r.evidence_count,
  confidence: r.confidence,
  isDefaultJoin: r.is_default_join === 1,
  supportRefs: parseJsonArray<string>(r.support_refs_json),
  sensitivity: normalizeOntologySensitivity(r.sensitivity, "private"),
  updatedAt: r.updated_at,
});

const rowToMetric = (r: MetricRow): OntologyMetric => ({
  metricId: r.metric_id,
  name: r.name,
  termId: r.term_id,
  description: r.description,
  expression: r.expression,
  grain: r.grain,
  certification: r.certification === "certified" ? "certified" : "draft",
  sensitivity: normalizeOntologySensitivity(r.sensitivity, "private"),
  updatedAt: r.updated_at,
});

const rowToCertification = (r: CertificationRow): OntologyCertificationReceipt => ({
  receiptId: r.receipt_id,
  targetKind: r.target_kind === "metric" ? "metric" : "term",
  targetId: r.target_id,
  action: r.action === "undo" ? "undo" : r.action === "uncertify" ? "uncertify" : "certify",
  actor: r.actor,
  before: parseJsonObject<Record<string, unknown>>(r.before_json),
  after: parseJsonObject<Record<string, unknown>>(r.after_json),
  createdAt: r.created_at,
});

export interface OpenOntologyStoreOptions {
  readonly busyTimeoutMs?: number | undefined;
}

export interface UpsertTermInput {
  readonly termId?: string | undefined;
  readonly canonicalName: string;
  readonly normalizedKey?: string | undefined;
  readonly kind?: string | undefined;
  readonly domain?: string | undefined;
  readonly description?: string | undefined;
  readonly synonyms?: readonly string[] | undefined;
  readonly subjects?: readonly string[] | undefined;
  readonly attributes?: readonly (string | OntologyAttribute)[] | undefined;
  readonly provenance?: readonly string[] | undefined;
  readonly sensitivity?: OntologySensitivity | undefined;
  readonly evidenceCount?: number | undefined;
  readonly certification?: OntologyCertification | undefined;
  readonly certifiedBy?: string | null | undefined;
  readonly certifiedAt?: string | null | undefined;
  readonly familyId?: string | null | undefined;
  readonly updatedAt?: string | undefined;
}

export interface UpsertTermFamilyInput {
  readonly familyId: string;
  readonly prefix: string;
  readonly domain: string;
  readonly members: Record<string, string>;
  readonly twinCount: number;
  readonly mirroredEdgeCount: number;
  readonly updatedAt?: string | undefined;
}

export interface UpsertRelationInput {
  readonly relationId?: string | undefined;
  readonly sourceTermId: string;
  readonly targetTermId: string;
  readonly relationKind: string;
  readonly evidenceCount?: number | undefined;
  readonly confidence?: number | undefined;
  readonly isDefaultJoin?: boolean | undefined;
  readonly supportRefs?: readonly string[] | undefined;
  readonly sensitivity?: OntologySensitivity | undefined;
  readonly updatedAt?: string | undefined;
}

export interface UpsertMetricInput {
  readonly metricId?: string | undefined;
  readonly name: string;
  readonly termId?: string | null | undefined;
  readonly description: string;
  readonly expression: string;
  readonly grain?: string | undefined;
  readonly certification?: OntologyCertification | undefined;
  readonly sensitivity?: OntologySensitivity | undefined;
  readonly updatedAt?: string | undefined;
}

export interface ListTermsFilter extends OntologyScopeOptions {
  readonly domain?: string | undefined;
  readonly kind?: string | undefined;
  readonly certification?: OntologyCertification | undefined;
  readonly familyId?: string | undefined;
}

export interface ListRelationsFilter extends OntologyScopeOptions {
  readonly sourceTermId?: string | undefined;
  readonly targetTermId?: string | undefined;
  readonly relationKind?: string | undefined;
  readonly defaultJoinsOnly?: boolean | undefined;
}

export interface ListMetricsFilter extends OntologyScopeOptions {
  readonly termId?: string | undefined;
  readonly certification?: OntologyCertification | undefined;
}

export interface CertifyTermInput {
  readonly termId?: string | undefined;
  readonly normalizedKey?: string | undefined;
  readonly actor: string;
  readonly canonicalName?: string | undefined;
  readonly description?: string | undefined;
  readonly synonyms?: readonly string[] | undefined;
  readonly domain?: string | undefined;
  readonly kind?: string | undefined;
  readonly certification?: OntologyCertification | undefined;
  readonly at?: string | undefined;
}

export interface CertifyMetricInput {
  readonly metricId?: string | undefined;
  readonly name?: string | undefined;
  readonly actor: string;
  readonly description?: string | undefined;
  readonly expression?: string | undefined;
  readonly grain?: string | undefined;
  readonly certification?: OntologyCertification | undefined;
  readonly at?: string | undefined;
}

export interface CertifyTermResult {
  readonly term: OntologyTerm;
  readonly receipt: OntologyCertificationReceipt;
}

export interface CertifyMetricResult {
  readonly metric: OntologyMetric;
  readonly receipt: OntologyCertificationReceipt;
}

export interface UndoCertificationResult {
  readonly targetKind: OntologyTargetKind;
  readonly restored: OntologyTerm | OntologyMetric;
  readonly undoReceipt: OntologyCertificationReceipt;
}

export class OntologyStore {
  public readonly dbPath: string;
  public readonly db: Database;

  private readonly stmtGetMeta: Statement<{ value: string }, [string]>;
  private readonly stmtSetMeta: Statement<unknown, [string, string]>;
  private readonly stmtGetTermById: Statement<TermRow, [string]>;
  private readonly stmtGetTermByKey: Statement<TermRow, [string]>;
  private readonly stmtUpsertTerm: Statement<unknown, (string | number | null)[]>;
  private readonly stmtDeleteTerm: Statement<unknown, [string]>;
  private readonly stmtGetFamily: Statement<FamilyRow, [string]>;
  private readonly stmtUpsertFamily: Statement<unknown, (string | number)[]>;
  private readonly stmtGetRelation: Statement<RelationRow, [string]>;
  private readonly stmtUpsertRelation: Statement<unknown, (string | number)[]>;
  private readonly stmtDeleteRelation: Statement<unknown, [string]>;
  private readonly stmtGetMetricById: Statement<MetricRow, [string]>;
  private readonly stmtGetMetricByName: Statement<MetricRow, [string]>;
  private readonly stmtUpsertMetric: Statement<unknown, (string | null)[]>;
  private readonly stmtDeleteMetric: Statement<unknown, [string]>;
  private readonly stmtGetCert: Statement<CertificationRow, [string]>;
  private readonly stmtInsertCert: Statement<unknown, string[]>;

  constructor(dbPath: string, options: OpenOntologyStoreOptions = {}) {
    const busyTimeoutMs = options.busyTimeoutMs ?? 5_000;
    if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 60_000) {
      throw new RangeError("busyTimeoutMs must be an integer between 0 and 60000");
    }
    if (dbPath !== ":memory:" && dbPath !== "") {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    }

    const db = new Database(dbPath);
    try {
      if (process.platform === "darwin" && dbPath !== ":memory:" && dbPath !== "") {
        db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 0);
      }
      db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;`);
      db.exec(ONTOLOGY_SCHEMA_SQL);
      const termCols = new Set(
        db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('ontology_terms')").all().map((c) => c.name),
      );
      if (!termCols.has("subjects_json")) {
        db.exec("ALTER TABLE ontology_terms ADD COLUMN subjects_json TEXT NOT NULL DEFAULT '[]'");
      }
      db.query("INSERT OR IGNORE INTO ontology_meta (key, value) VALUES ('schema_version', ?)").run(ONTOLOGY_SCHEMA_VERSION);
      enforceFileMode0600(dbPath);
    } catch (error) {
      db.close();
      throw error;
    }

    this.dbPath = dbPath;
    this.db = db;
    this.stmtGetMeta = db.query("SELECT value FROM ontology_meta WHERE key = ?");
    this.stmtSetMeta = db.query(upsertSql("ontology_meta", "key", ["key", "value"]));
    this.stmtGetTermById = db.query("SELECT * FROM ontology_terms WHERE term_id = ?");
    this.stmtGetTermByKey = db.query("SELECT * FROM ontology_terms WHERE normalized_key = ?");
    this.stmtUpsertTerm = db.query(upsertSql("ontology_terms", "term_id", [
      "term_id", "canonical_name", "normalized_key", "kind", "domain", "description",
      "synonyms_json", "subjects_json", "attributes_json", "provenance_json", "sensitivity",
      "evidence_count", "certification", "certified_by", "certified_at", "family_id", "updated_at",
    ]));
    this.stmtDeleteTerm = db.query("DELETE FROM ontology_terms WHERE term_id = ?");
    this.stmtGetFamily = db.query("SELECT * FROM ontology_term_families WHERE family_id = ?");
    this.stmtUpsertFamily = db.query(upsertSql("ontology_term_families", "family_id", [
      "family_id", "prefix", "domain", "members_json", "twin_count", "mirrored_edge_count", "updated_at",
    ]));
    this.stmtGetRelation = db.query("SELECT * FROM ontology_relations WHERE relation_id = ?");
    this.stmtUpsertRelation = db.query(upsertSql("ontology_relations", "relation_id", [
      "relation_id", "source_term_id", "target_term_id", "relation_kind",
      "evidence_count", "confidence", "is_default_join", "support_refs_json", "sensitivity", "updated_at",
    ]));
    this.stmtDeleteRelation = db.query("DELETE FROM ontology_relations WHERE relation_id = ?");
    this.stmtGetMetricById = db.query("SELECT * FROM ontology_metrics WHERE metric_id = ?");
    this.stmtGetMetricByName = db.query("SELECT * FROM ontology_metrics WHERE name = ?");
    this.stmtUpsertMetric = db.query(upsertSql("ontology_metrics", "metric_id", [
      "metric_id", "name", "term_id", "description", "expression", "grain", "certification", "sensitivity", "updated_at",
    ]));
    this.stmtDeleteMetric = db.query("DELETE FROM ontology_metrics WHERE metric_id = ?");
    this.stmtGetCert = db.query("SELECT * FROM ontology_certifications WHERE receipt_id = ?");
    this.stmtInsertCert = db.query(
      "INSERT INTO ontology_certifications (receipt_id, target_kind, target_id, action, actor, before_json, after_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
  }

  public static openInMemory(): OntologyStore {
    return new OntologyStore(":memory:");
  }

  public close(): void { this.db.close(); }
  public transaction<T>(fn: () => T): T { return this.db.transaction(fn)(); }
  public getMeta(key: string): string | null { return this.stmtGetMeta.get(key)?.value ?? null; }
  public setMeta(key: string, value: string): void { this.stmtSetMeta.run(key, value); }

  public upsertTerm(input: UpsertTermInput): OntologyTerm {
    const canonicalName = input.canonicalName.trim();
    if (canonicalName.length === 0) throw new Error("canonicalName must not be empty");
    let normalizedKey =
      input.normalizedKey?.trim() ? normalizeTermKey(input.normalizedKey) : normalizeTermKey(canonicalName);
    if (normalizedKey.length === 0) throw new Error(`Unable to derive normalizedKey from "${canonicalName}"`);

    const existingById = input.termId !== undefined ? this.stmtGetTermById.get(input.termId) : null;
    let existingByKey = this.stmtGetTermByKey.get(normalizedKey);
    const termId = input.termId ?? existingByKey?.term_id ?? `term:${normalizedKey}`;
    if (input.termId !== undefined && input.normalizedKey === undefined && existingByKey !== null && existingByKey.term_id !== termId) {
      const baseCandidate = existingById?.normalized_key ?? normalizeTermKey(termId);
      if (baseCandidate.length > 0 && baseCandidate !== normalizedKey) {
        normalizedKey = baseCandidate;
        existingByKey = this.stmtGetTermByKey.get(normalizedKey);
      }
      for (let suffix = 2; existingByKey !== null && existingByKey.term_id !== termId; suffix += 1) {
        normalizedKey = `${baseCandidate || normalizeTermKey(canonicalName)}_${suffix}`;
        existingByKey = this.stmtGetTermByKey.get(normalizedKey);
      }
    }

    const term: OntologyTerm = {
      termId,
      canonicalName,
      normalizedKey,
      kind: (input.kind ?? "concept").trim() || "concept",
      domain: (input.domain ?? "general").trim() || "general",
      description: (input.description ?? "").trim(),
      synonyms: dedupeStrings(input.synonyms),
      subjects:
        input.subjects !== undefined
          ? dedupeStrings(input.subjects)
          : input.termId !== undefined && isNamespacedSubjectId(input.termId)
            ? [input.termId.trim()]
            : [],
      attributes: normalizeAttributes(input.attributes),
      provenance: dedupeStrings(input.provenance),
      sensitivity: input.sensitivity !== undefined ? assertValidSensitivity(input.sensitivity, "term sensitivity") : "private",
      evidenceCount: Math.max(0, Math.floor(input.evidenceCount ?? 0)),
      certification: input.certification ?? "draft",
      certifiedBy: input.certifiedBy ?? null,
      certifiedAt: input.certifiedAt ?? null,
      familyId: input.familyId ?? null,
      updatedAt: input.updatedAt ?? nowIso(),
    };

    this.stmtUpsertTerm.run(
      term.termId, term.canonicalName, term.normalizedKey, term.kind, term.domain, term.description,
      JSON.stringify(term.synonyms), JSON.stringify(term.subjects), JSON.stringify(term.attributes),
      JSON.stringify(term.provenance), term.sensitivity, term.evidenceCount, term.certification,
      term.certifiedBy, term.certifiedAt, term.familyId, term.updatedAt,
    );
    return term;
  }

  private visibleTerm(row: TermRow | null, scope?: OntologyScopeOptions): OntologyTerm | null {
    if (row === null) return null;
    const term = rowToTerm(row);
    return this.termVisibleUnderScope(term, scope) ? term : null;
  }

  public getTerm(termId: string, scope?: OntologyScopeOptions): OntologyTerm | null {
    return this.visibleTerm(this.stmtGetTermById.get(termId), scope);
  }

  public getTermByKey(key: string, scope?: OntologyScopeOptions): OntologyTerm | null {
    const normalizedKey = normalizeTermKey(key);
    return normalizedKey.length === 0 ? null : this.visibleTerm(this.stmtGetTermByKey.get(normalizedKey), scope);
  }

  public listTerms(filter: ListTermsFilter = {}): OntologyTerm[] {
    const { whereSql, params } = buildWhere(filter.sensitivityCeiling, [
      ["domain", filter.domain],
      ["kind", filter.kind],
      ["certification", filter.certification],
      ["family_id", filter.familyId],
    ]);
    return this.db
      .query<TermRow, string[]>(
        `SELECT * FROM ontology_terms ${whereSql}
         ORDER BY CASE certification WHEN 'certified' THEN 0 ELSE 1 END, evidence_count DESC, normalized_key ASC`,
      )
      .all(...params)
      .map(rowToTerm)
      .filter((term) => this.termVisibleUnderScope(term, filter));
  }

  public deleteTerm(termId: string): boolean {
    return this.stmtDeleteTerm.run(termId).changes > 0;
  }

  public upsertTermFamily(input: UpsertTermFamilyInput): OntologyTermFamily {
    const members: Record<string, string> = {};
    for (const key of Object.keys(input.members).sort()) {
      const val = input.members[key];
      if (val !== undefined) members[key] = val;
    }
    const family: OntologyTermFamily = {
      familyId: input.familyId,
      prefix: input.prefix,
      domain: input.domain,
      members,
      twinCount: Math.max(0, Math.floor(input.twinCount)),
      mirroredEdgeCount: Math.max(0, Math.floor(input.mirroredEdgeCount)),
      updatedAt: input.updatedAt ?? nowIso(),
    };
    this.stmtUpsertFamily.run(
      family.familyId, family.prefix, family.domain, JSON.stringify(family.members),
      family.twinCount, family.mirroredEdgeCount, family.updatedAt,
    );
    return family;
  }

  public getTermFamily(familyId: string): OntologyTermFamily | null {
    const row = this.stmtGetFamily.get(familyId);
    return row === null ? null : rowToFamily(row);
  }

  public listTermFamilies(domain?: string): OntologyTermFamily[] {
    const { whereSql, params } = buildWhere(undefined, [["domain", domain]]);
    return this.db
      .query<FamilyRow, string[]>(`SELECT * FROM ontology_term_families ${whereSql} ORDER BY domain ASC, prefix ASC`)
      .all(...params)
      .map(rowToFamily);
  }

  public clearTermFamilies(): void {
    this.transaction(() => {
      this.db.exec("UPDATE ontology_terms SET family_id = NULL; DELETE FROM ontology_term_families;");
    });
  }

  public upsertRelation(input: UpsertRelationInput): OntologyRelation {
    const relationKind = input.relationKind.trim();
    if (relationKind.length === 0) throw new Error("relationKind must not be empty");
    const rel: OntologyRelation = {
      relationId:
        input.relationId ??
        `rel:${normalizeTermKey(input.sourceTermId)}:${normalizeTermKey(relationKind)}:${normalizeTermKey(input.targetTermId)}`,
      sourceTermId: input.sourceTermId,
      targetTermId: input.targetTermId,
      relationKind,
      evidenceCount: Math.max(0, Math.floor(input.evidenceCount ?? 1)),
      confidence: Math.max(0, Math.min(1, input.confidence ?? 0.5)),
      isDefaultJoin: input.isDefaultJoin === true,
      supportRefs: dedupeStrings(input.supportRefs),
      sensitivity: input.sensitivity !== undefined ? assertValidSensitivity(input.sensitivity, "relation sensitivity") : "private",
      updatedAt: input.updatedAt ?? nowIso(),
    };
    this.stmtUpsertRelation.run(
      rel.relationId, rel.sourceTermId, rel.targetTermId, rel.relationKind,
      rel.evidenceCount, rel.confidence, rel.isDefaultJoin ? 1 : 0, JSON.stringify(rel.supportRefs),
      rel.sensitivity, rel.updatedAt,
    );
    return rel;
  }

  public getRelation(relationId: string, scope?: OntologyScopeOptions): OntologyRelation | null {
    const row = this.stmtGetRelation.get(relationId);
    if (row === null) return null;
    const rel = rowToRelation(row);
    if (scope?.sensitivityCeiling !== undefined && !withinOntologySensitivity(rel.sensitivity, scope.sensitivityCeiling)) {
      return null;
    }
    return rel;
  }

  private queryRelationsWithVisibleTerms(
    filter: ListRelationsFilter,
    visibleTermIds: ReadonlySet<string> | null,
  ): OntologyRelation[] {
    const { whereSql, params } = buildWhere(
      filter.sensitivityCeiling,
      [
        ["source_term_id", filter.sourceTermId],
        ["target_term_id", filter.targetTermId],
        ["relation_kind", filter.relationKind],
      ],
      filter.defaultJoinsOnly === true ? ["is_default_join = 1"] : [],
    );
    return this.db
      .query<RelationRow, string[]>(
        `SELECT * FROM ontology_relations ${whereSql}
         ORDER BY is_default_join DESC, evidence_count DESC, confidence DESC, relation_id ASC`,
      )
      .all(...params)
      .map(rowToRelation)
      .filter((rel) => {
        if (filter.sensitivityCeiling !== undefined && !withinOntologySensitivity(rel.sensitivity, filter.sensitivityCeiling)) {
          return false;
        }
        return visibleTermIds === null || (visibleTermIds.has(rel.sourceTermId) && visibleTermIds.has(rel.targetTermId));
      });
  }

  public listRelations(filter: ListRelationsFilter = {}): OntologyRelation[] {
    const needsTermCheck = filter.sensitivityCeiling !== undefined || filter.allowedSubjects !== undefined;
    const visibleTermIds = needsTermCheck
      ? new Set(this.listTerms({ sensitivityCeiling: filter.sensitivityCeiling, allowedSubjects: filter.allowedSubjects }).map((t) => t.termId))
      : null;
    return this.queryRelationsWithVisibleTerms(filter, visibleTermIds);
  }

  public deleteRelation(relationId: string): boolean {
    return this.stmtDeleteRelation.run(relationId).changes > 0;
  }

  public upsertMetric(input: UpsertMetricInput): OntologyMetric {
    const name = input.name.trim();
    if (name.length === 0) throw new Error("metric name must not be empty");
    const metric: OntologyMetric = {
      metricId: input.metricId ?? this.stmtGetMetricByName.get(name)?.metric_id ?? `metric:${normalizeTermKey(name)}`,
      name,
      termId: input.termId ?? null,
      description: input.description.trim(),
      expression: input.expression.trim(),
      grain: (input.grain ?? "vault").trim() || "vault",
      certification: input.certification ?? "draft",
      sensitivity: input.sensitivity !== undefined ? assertValidSensitivity(input.sensitivity, "metric sensitivity") : "private",
      updatedAt: input.updatedAt ?? nowIso(),
    };
    this.stmtUpsertMetric.run(
      metric.metricId, metric.name, metric.termId, metric.description, metric.expression,
      metric.grain, metric.certification, metric.sensitivity, metric.updatedAt,
    );
    return metric;
  }

  private visibleMetric(row: MetricRow | null, scope?: OntologyScopeOptions): OntologyMetric | null {
    if (row === null) return null;
    const metric = rowToMetric(row);
    if (scope?.sensitivityCeiling !== undefined && !withinOntologySensitivity(metric.sensitivity, scope.sensitivityCeiling)) {
      return null;
    }
    return metric;
  }

  public getMetric(metricId: string, scope?: OntologyScopeOptions): OntologyMetric | null {
    return this.visibleMetric(this.stmtGetMetricById.get(metricId), scope);
  }

  public getMetricByName(name: string, scope?: OntologyScopeOptions): OntologyMetric | null {
    return this.visibleMetric(this.stmtGetMetricByName.get(name.trim()), scope);
  }

  private queryMetricsWithVisibleTerms(
    filter: ListMetricsFilter,
    visibleTermIds: ReadonlySet<string> | null,
  ): OntologyMetric[] {
    const { whereSql, params } = buildWhere(filter.sensitivityCeiling, [
      ["term_id", filter.termId],
      ["certification", filter.certification],
    ]);
    const allowedSubjects = filter.allowedSubjects;
    return this.db
      .query<MetricRow, string[]>(
        `SELECT * FROM ontology_metrics ${whereSql}
         ORDER BY CASE certification WHEN 'certified' THEN 0 ELSE 1 END, name ASC`,
      )
      .all(...params)
      .map(rowToMetric)
      .filter((metric) => {
        if (filter.sensitivityCeiling !== undefined && !withinOntologySensitivity(metric.sensitivity, filter.sensitivityCeiling)) {
          return false;
        }
        if (visibleTermIds !== null) {
          if (metric.termId !== null) return visibleTermIds.has(metric.termId);
          return allowedSubjects !== null && allowedSubjects !== undefined && allowedSubjects.length > 0;
        }
        return true;
      });
  }

  public listMetrics(filter: ListMetricsFilter = {}): OntologyMetric[] {
    const visibleTermIds =
      filter.allowedSubjects !== undefined && filter.allowedSubjects !== null
        ? new Set(this.listTerms({ sensitivityCeiling: filter.sensitivityCeiling, allowedSubjects: filter.allowedSubjects }).map((t) => t.termId))
        : null;
    return this.queryMetricsWithVisibleTerms(filter, visibleTermIds);
  }

  public listScopedSnapshot(scope: OntologyScopeOptions = {}): {
    terms: OntologyTerm[];
    relations: OntologyRelation[];
    metrics: OntologyMetric[];
  } {
    const terms = this.listTerms(scope);
    const visibleTermIds = new Set(terms.map((t) => t.termId));
    const needsRelTermCheck = scope.sensitivityCeiling !== undefined || scope.allowedSubjects !== undefined;
    const needsMetricTermCheck = scope.allowedSubjects !== undefined && scope.allowedSubjects !== null;
    return {
      terms,
      relations: this.queryRelationsWithVisibleTerms(scope, needsRelTermCheck ? visibleTermIds : null),
      metrics: this.queryMetricsWithVisibleTerms(scope, needsMetricTermCheck ? visibleTermIds : null),
    };
  }

  public deleteMetric(metricId: string): boolean {
    return this.stmtDeleteMetric.run(metricId).changes > 0;
  }

  public certifyTerm(input: CertifyTermInput): CertifyTermResult {
    const actor = input.actor.trim();
    if (actor.length === 0) throw new Error("actor must not be empty");
    const at = input.at ?? nowIso();
    return this.transaction(() => {
      const before =
        input.termId !== undefined
          ? this.getTerm(input.termId)
          : input.normalizedKey !== undefined
            ? this.getTermByKey(input.normalizedKey)
            : null;
      if (before === null) {
        throw new Error(`Term not found for certification: ${input.termId ?? input.normalizedKey ?? "(missing id)"}`);
      }
      const nextCert: OntologyCertification = input.certification ?? "certified";
      const updated = this.upsertTerm({
        ...before,
        canonicalName: input.canonicalName?.trim() || before.canonicalName,
        kind: input.kind?.trim() || before.kind,
        domain: input.domain?.trim() || before.domain,
        description: input.description !== undefined ? input.description.trim() : before.description,
        synonyms: input.synonyms !== undefined ? dedupeStrings(input.synonyms) : before.synonyms,
        certification: nextCert,
        certifiedBy: nextCert === "certified" ? actor : null,
        certifiedAt: nextCert === "certified" ? at : null,
        updatedAt: at,
      });
      const receipt = this.insertCertificationReceipt(
        "term", before.termId, nextCert === "certified" ? "certify" : "uncertify", actor,
        before as unknown as Record<string, unknown>, updated as unknown as Record<string, unknown>, at,
      );
      return { term: updated, receipt };
    });
  }

  public certifyMetric(input: CertifyMetricInput): CertifyMetricResult {
    const actor = input.actor.trim();
    if (actor.length === 0) throw new Error("actor must not be empty");
    const at = input.at ?? nowIso();
    return this.transaction(() => {
      const before =
        input.metricId !== undefined
          ? this.getMetric(input.metricId)
          : input.name !== undefined
            ? this.getMetricByName(input.name)
            : null;
      if (before === null) {
        throw new Error(`Metric not found for certification: ${input.metricId ?? input.name ?? "(missing id)"}`);
      }
      const nextCert: OntologyCertification = input.certification ?? "certified";
      const updated = this.upsertMetric({
        ...before,
        description: input.description !== undefined ? input.description.trim() : before.description,
        expression: input.expression !== undefined ? input.expression.trim() : before.expression,
        grain: input.grain?.trim() || before.grain,
        certification: nextCert,
        updatedAt: at,
      });
      const receipt = this.insertCertificationReceipt(
        "metric", before.metricId, nextCert === "certified" ? "certify" : "uncertify", actor,
        before as unknown as Record<string, unknown>, updated as unknown as Record<string, unknown>, at,
      );
      return { metric: updated, receipt };
    });
  }

  public undoCertification(receiptId: string, actor = "owner"): UndoCertificationResult {
    const at = nowIso();
    return this.transaction(() => {
      const row = this.stmtGetCert.get(receiptId);
      if (row === null) throw new Error(`Certification receipt not found: ${receiptId}`);
      const receipt = rowToCertification(row);
      const isTerm = receipt.targetKind === "term";
      const current = isTerm ? this.getTerm(receipt.targetId) : this.getMetric(receipt.targetId);
      const restored = isTerm
        ? this.upsertTerm({
            ...(receipt.before as unknown as OntologyTerm),
            subjects: Array.isArray((receipt.before as { subjects?: unknown }).subjects)
              ? ((receipt.before as { subjects: string[] }).subjects)
              : [],
            updatedAt: at,
          })
        : this.upsertMetric({ ...(receipt.before as unknown as OntologyMetric), updatedAt: at });
      const targetId = isTerm ? (restored as OntologyTerm).termId : (restored as OntologyMetric).metricId;
      const undoReceipt = this.insertCertificationReceipt(
        receipt.targetKind, targetId, "undo", actor,
        (current ?? {}) as Record<string, unknown>, restored as unknown as Record<string, unknown>, at,
      );
      return { targetKind: receipt.targetKind, restored, undoReceipt };
    });
  }

  public listCertifications(targetId?: string): OntologyCertificationReceipt[] {
    const { whereSql, params } = buildWhere(undefined, [["target_id", targetId]]);
    return this.db
      .query<CertificationRow, string[]>(
        `SELECT * FROM ontology_certifications ${whereSql} ORDER BY created_at DESC, receipt_id DESC`,
      )
      .all(...params)
      .map(rowToCertification);
  }

  public getStatus(scope?: OntologyScopeOptions): OntologyStatus {
    const { terms, relations, metrics } = this.listScopedSnapshot(scope);
    const countTable = (table: string): number =>
      this.db.query<{ count: number }, []>(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count ?? 0;
    const certifiedTermCount = terms.filter((t) => t.certification === "certified").length;
    const certifiedMetricCount = metrics.filter((m) => m.certification === "certified").length;
    const defaultJoinCount = relations.filter((r) => r.isDefaultJoin).length;

    return {
      dbPath: this.dbPath,
      termCount: terms.length,
      certifiedTermCount,
      draftTermCount: terms.length - certifiedTermCount,
      familyCount: countTable("ontology_term_families"),
      relationCount: relations.length,
      defaultJoinCount,
      metricCount: metrics.length,
      certifiedMetricCount,
      certificationReceiptCount: countTable("ontology_certifications"),
      lastCompiledAt: this.getMeta("last_compiled_at"),
      schemaVersion: this.getMeta("schema_version") ?? ONTOLOGY_SCHEMA_VERSION,
    };
  }

  private termVisibleUnderScope(term: OntologyTerm, scope?: OntologyScopeOptions): boolean {
    if (scope?.sensitivityCeiling !== undefined && !withinOntologySensitivity(term.sensitivity, scope.sensitivityCeiling)) {
      return false;
    }
    return termMatchesAllowedSubjects(term, scope?.allowedSubjects);
  }

  private insertCertificationReceipt(
    targetKind: OntologyTargetKind,
    targetId: string,
    action: OntologyCertificationAction,
    actor: string,
    before: Record<string, unknown>,
    after: Record<string, unknown>,
    createdAt: string,
  ): OntologyCertificationReceipt {
    const receiptId = `cert_${randomUUID()}`;
    this.stmtInsertCert.run(
      receiptId, targetKind, targetId, action, actor,
      JSON.stringify(before), JSON.stringify(after), createdAt,
    );
    return { receiptId, targetKind, targetId, action, actor, before, after, createdAt };
  }
}

export function openOntologyStore(dbPath: string, options?: OpenOntologyStoreOptions): OntologyStore {
  return new OntologyStore(dbPath, options);
}
