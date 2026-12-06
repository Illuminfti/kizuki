import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { ServeError, gate, toolAllowed, type AuditItem, type Principal, type ServeContext } from "@kizuki/core";
import { createRedactor } from "@kizuki/core/internal";
import {
  ONTOLOGY_SCHEMA_VERSION, OntologyStore, checkAnswerable, compileOntologyFromVault, computeVaultOntologyFingerprint,
  dedupeStrings, defaultOntologyDbPath, normalizeOntologySensitivity, normalizeTermKey, openOntologyStore,
  retrieveOntology, termMatchesAllowedSubjects, withinOntologySensitivity,
  type JoinPath, type OntologyAttribute, type OntologyCertification, type OntologyCertificationReceipt,
  type OntologyMetric, type OntologyRelation, type OntologyRetrievePurpose, type OntologyScopeOptions,
  type OntologySensitivity, type OntologyTerm,
} from "@kizuki/ontology";
import { ONTOLOGY_TOOL_NAMES, isOntologyToolName, ontologyToolAllowed, type OntologyToolName } from "./tool-policy";
export { ONTOLOGY_TOOL_NAMES, isOntologyToolName, ontologyToolAllowed, type OntologyToolName };

interface TextRedactor { text(value: string): string; }

const hasTable = (db: Database, name: string): boolean =>
  db.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null;

function assertNoActivePurgeDiscovery(db: Database): void {
  if (!hasTable(db, "purge_batches")) return;
  if (db.query<{ batch_id: string }, []>("SELECT batch_id FROM purge_batches WHERE state != 'ready' LIMIT 1").get() !== null) {
    throw new ServeError("held", "canon unavailable during purge recovery");
  }
}

function withReadOnlyDb<T>(dbPath: string, run: (db: Database, tables: Set<string>, meta: (key: string) => string | null) => T): T | null {
  if (!existsSync(dbPath)) return null;
  const db = new Database(dbPath, { readonly: true });
  try {
    const tables = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    const meta = (key: string): string | null =>
      tables.has("ontology_meta") ? (db.query<{ value: string }, [string]>("SELECT value FROM ontology_meta WHERE key = ?").get(key)?.value ?? null) : null;
    return run(db, tables, meta);
  } finally {
    db.close();
  }
}

function readPersistedFingerprint(dbPath: string): string | null {
  try { return withReadOnlyDb(dbPath, (_db, _tables, meta) => meta("vault_fingerprint")); }
  catch { return null; }
}

const scopeForPrincipal = (principal: Principal): { ceiling: OntologySensitivity; allowedSubjects: readonly string[] | null } => ({
  ceiling: principal.grant.ceiling,
  allowedSubjects: principal.kind === "owner" ? null : principal.grant.subjects,
});

const asString = (v: unknown): string | undefined => typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
const boundedInt = (v: unknown, min: number, max: number, fallback: number): number =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : fallback;

function parseJsonStringArray(raw: string): string[] {
  try { const parsed: unknown = JSON.parse(raw); return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : []; }
  catch { return []; }
}

function parseJsonStringMap(raw: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch { return {}; }
}

function redactAttribute(a: OntologyAttribute, r: TextRedactor): OntologyAttribute {
  return {
    name: r.text(a.name),
    ...(a.kind !== undefined ? { kind: r.text(a.kind) } : {}),
    ...(a.description !== undefined ? { description: r.text(a.description) } : {}),
    ...(a.values !== undefined && a.values.length > 0 ? { values: a.values.map((v) => r.text(v)) } : {}),
  };
}

const redactTerm = (t: OntologyTerm, r: TextRedactor): Record<string, unknown> => ({
  term_id: r.text(t.termId), canonical_name: r.text(t.canonicalName), normalized_key: r.text(t.normalizedKey),
  kind: r.text(t.kind), domain: r.text(t.domain), description: r.text(t.description),
  synonyms: t.synonyms.map((s) => r.text(s)), subjects: t.subjects.map((s) => r.text(s)),
  attributes: t.attributes.map((a) => redactAttribute(a, r)), provenance: t.provenance.map((p) => r.text(p)),
  sensitivity: t.sensitivity, evidence_count: t.evidenceCount, certification: t.certification,
  certified_by: t.certifiedBy === null ? null : r.text(t.certifiedBy), certified_at: t.certifiedAt,
  family_id: t.familyId === null ? null : r.text(t.familyId), updated_at: t.updatedAt,
});

const redactRelation = (rel: OntologyRelation, r: TextRedactor): Record<string, unknown> => ({
  relation_id: r.text(rel.relationId), source_term_id: r.text(rel.sourceTermId), target_term_id: r.text(rel.targetTermId),
  relation_kind: r.text(rel.relationKind), evidence_count: rel.evidenceCount, confidence: rel.confidence,
  is_default_join: rel.isDefaultJoin, support_refs: rel.supportRefs.map((s) => r.text(s)),
  sensitivity: rel.sensitivity, updated_at: rel.updatedAt,
});

const redactJoinPath = (p: JoinPath, r: TextRedactor): Record<string, unknown> => ({
  from_term_id: r.text(p.fromTermId), to_term_id: r.text(p.toTermId), hops: p.hops,
  node_ids: p.nodeIds.map((id) => r.text(id)), path_string: r.text(p.pathString),
  total_evidence: p.totalEvidence, all_default_joins: p.allDefaultJoins, max_sensitivity: p.maxSensitivity,
  edges: p.edges.map((e) => ({
    relation_id: r.text(e.relationId), from_term_id: r.text(e.fromTermId), to_term_id: r.text(e.toTermId),
    relation_kind: r.text(e.relationKind), direction: e.direction, evidence_count: e.evidenceCount,
    confidence: e.confidence, is_default_join: e.isDefaultJoin, sensitivity: e.sensitivity,
  })),
});

const redactMetric = (m: OntologyMetric, r: TextRedactor): Record<string, unknown> => ({
  metric_id: r.text(m.metricId), name: r.text(m.name), term_id: m.termId === null ? null : r.text(m.termId),
  description: r.text(m.description), expression: r.text(m.expression), grain: r.text(m.grain),
  certification: m.certification, sensitivity: m.sensitivity, updated_at: m.updatedAt,
});

const redactReceipt = (rc: OntologyCertificationReceipt, r: TextRedactor): Record<string, unknown> => ({
  receipt_id: r.text(rc.receiptId), target_kind: rc.targetKind, target_id: r.text(rc.targetId),
  action: rc.action, actor: r.text(rc.actor), created_at: rc.createdAt,
});

interface StatusCounts {
  compiled: boolean; termCount: number; certifiedTermCount: number; familyCount: number;
  relationCount: number; defaultJoinCount: number; metricCount: number; certifiedMetricCount: number;
  certificationReceiptCount: number; lastCompiledAt: string | null; schemaVersion: number | string;
}

function buildStatusPayload(principal: Principal, dbPath: string, ceiling: OntologySensitivity, c: StatusCounts): Record<string, unknown> {
  return {
    schema: "kizuki.ontology-status/v1", compiled: c.compiled, ceiling,
    ...(principal.kind === "owner" ? { db_path: dbPath } : {}),
    term_count: c.termCount, certified_term_count: c.certifiedTermCount, draft_term_count: c.termCount - c.certifiedTermCount,
    family_count: c.familyCount, relation_count: c.relationCount, default_join_count: c.defaultJoinCount,
    metric_count: c.metricCount, certified_metric_count: c.certifiedMetricCount,
    certification_receipt_count: c.certificationReceiptCount, last_compiled_at: c.lastCompiledAt, schema_version: c.schemaVersion,
  };
}

function inspectStatusFromStore(
  store: OntologyStore, dbPath: string, principal: Principal, ceiling: OntologySensitivity,
  allowedSubjects: readonly string[] | null, compiled: boolean,
): Record<string, unknown> {
  const scope: OntologyScopeOptions = { sensitivityCeiling: ceiling, allowedSubjects };
  const terms = store.listTerms(scope), termIds = new Set(terms.map((t) => t.termId));
  const relations = store.listRelations(scope), metrics = store.listMetrics(scope);
  const metricIds = new Set(metrics.map((m) => m.metricId));
  const owner = principal.kind === "owner";
  return buildStatusPayload(principal, dbPath, ceiling, {
    compiled, termCount: terms.length,
    certifiedTermCount: terms.filter((t) => t.certification === "certified").length,
    familyCount: store.listTermFamilies().filter((f) => owner || Object.keys(f.members).some((id) => termIds.has(id))).length,
    relationCount: relations.length, defaultJoinCount: relations.filter((r) => r.isDefaultJoin).length,
    metricCount: metrics.length, certifiedMetricCount: metrics.filter((m) => m.certification === "certified").length,
    certificationReceiptCount: store.listCertifications().filter((rc) =>
      owner || (rc.targetKind === "term" && termIds.has(rc.targetId)) || (rc.targetKind === "metric" && metricIds.has(rc.targetId))).length,
    lastCompiledAt: compiled ? store.getMeta("last_compiled_at") : null,
    schemaVersion: store.getMeta("schema_version") ?? ONTOLOGY_SCHEMA_VERSION,
  });
}

/** Strictly read-only, scope-enforced inspection of an existing `ontology.sqlite`. Returns `null` if stale. */
function inspectStatusReadOnly(
  dbPath: string, principal: Principal, ceiling: OntologySensitivity,
  allowedSubjects: readonly string[] | null, liveFingerprint: string,
): Record<string, unknown> | null {
  if (!existsSync(dbPath)) {
    return buildStatusPayload(principal, dbPath, ceiling, {
      compiled: false, termCount: 0, certifiedTermCount: 0, familyCount: 0, relationCount: 0,
      defaultJoinCount: 0, metricCount: 0, certifiedMetricCount: 0, certificationReceiptCount: 0,
      lastCompiledAt: null, schemaVersion: ONTOLOGY_SCHEMA_VERSION,
    });
  }
  return withReadOnlyDb(dbPath, (db, tables, meta) => {
    if (meta("vault_fingerprint") !== liveFingerprint) return null;
    const owner = principal.kind === "owner";
    const termIds = new Set<string>();
    let certifiedTermCount = 0;
    if (tables.has("ontology_terms")) {
      const hasSubjects = db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('ontology_terms')").all().some((c) => c.name === "subjects_json");
      const sql = hasSubjects
        ? "SELECT term_id, subjects_json, sensitivity, certification FROM ontology_terms"
        : "SELECT term_id, '[]' AS subjects_json, sensitivity, certification FROM ontology_terms";
      for (const row of db.query<{ term_id: string; subjects_json: string; sensitivity: string; certification: string }, []>(sql).all()) {
        if (!withinOntologySensitivity(normalizeOntologySensitivity(row.sensitivity, "private"), ceiling)) continue;
        if (!termMatchesAllowedSubjects({ subjects: parseJsonStringArray(row.subjects_json) }, allowedSubjects)) continue;
        termIds.add(row.term_id);
        if (row.certification === "certified") certifiedTermCount += 1;
      }
    }
    let relationCount = 0, defaultJoinCount = 0;
    if (tables.has("ontology_relations")) {
      for (const row of db.query<{ source_term_id: string; target_term_id: string; is_default_join: number; sensitivity: string }, []>(
        "SELECT source_term_id, target_term_id, is_default_join, sensitivity FROM ontology_relations").all()) {
        if (!withinOntologySensitivity(normalizeOntologySensitivity(row.sensitivity, "private"), ceiling)) continue;
        if (!termIds.has(row.source_term_id) || !termIds.has(row.target_term_id)) continue;
        relationCount += 1;
        if (row.is_default_join === 1) defaultJoinCount += 1;
      }
    }
    const metricIds = new Set<string>();
    let certifiedMetricCount = 0;
    if (tables.has("ontology_metrics")) {
      for (const row of db.query<{ metric_id: string; term_id: string | null; certification: string; sensitivity: string }, []>(
        "SELECT metric_id, term_id, certification, sensitivity FROM ontology_metrics").all()) {
        if (!withinOntologySensitivity(normalizeOntologySensitivity(row.sensitivity, "private"), ceiling)) continue;
        if (allowedSubjects !== null && (row.term_id !== null ? !termIds.has(row.term_id) : allowedSubjects.length === 0)) continue;
        metricIds.add(row.metric_id);
        if (row.certification === "certified") certifiedMetricCount += 1;
      }
    }
    let familyCount = 0;
    if (tables.has("ontology_term_families")) {
      for (const row of db.query<{ members_json: string }, []>("SELECT members_json FROM ontology_term_families").all()) {
        if (owner || Object.keys(parseJsonStringMap(row.members_json)).some((id) => termIds.has(id))) familyCount += 1;
      }
    }
    let certificationReceiptCount = 0;
    if (tables.has("ontology_certifications")) {
      certificationReceiptCount = owner
        ? (db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM ontology_certifications").get()?.count ?? 0)
        : db.query<{ target_kind: string; target_id: string }, []>("SELECT target_kind, target_id FROM ontology_certifications").all()
            .filter((r) => (r.target_kind === "term" && termIds.has(r.target_id)) || (r.target_kind === "metric" && metricIds.has(r.target_id))).length;
    }
    const lastCompiledAt = meta("last_compiled_at");
    return buildStatusPayload(principal, dbPath, ceiling, {
      compiled: lastCompiledAt !== null || termIds.size > 0 || metricIds.size > 0,
      termCount: termIds.size, certifiedTermCount, familyCount, relationCount, defaultJoinCount,
      metricCount: metricIds.size, certifiedMetricCount, certificationReceiptCount,
      lastCompiledAt, schemaVersion: meta("schema_version") ?? ONTOLOGY_SCHEMA_VERSION,
    });
  });
}

function findScopedTerm(store: OntologyStore, scope: OntologyScopeOptions, termIdArg?: string, normalizedKeyArg?: string): OntologyTerm | null {
  if (termIdArg !== undefined) {
    const direct = store.getTerm(termIdArg, scope) ?? store.getTermByKey(termIdArg, scope);
    if (direct !== null) return direct;
  }
  if (normalizedKeyArg !== undefined) {
    const byKey = store.getTermByKey(normalizedKeyArg, scope);
    if (byKey !== null) return byKey;
  }
  const lookup = (termIdArg ?? normalizedKeyArg ?? "").toLowerCase();
  const lookupNorm = normalizeTermKey(lookup);
  return store.listTerms(scope).find((c) =>
    c.canonicalName.toLowerCase() === lookup ||
    c.synonyms.some((s) => s.toLowerCase() === lookup || normalizeTermKey(s) === lookupNorm),
  ) ?? null;
}

export interface OntologyBridge {
  handleStatus: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  handleSearch: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  handleCheckAnswerable: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  handleCertify: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  close: () => void;
}

export function createOntologyBridge(ctx: ServeContext): OntologyBridge {
  const dbPath = defaultOntologyDbPath(ctx.vaultPath);
  let ownedStore: OntologyStore | null = null;
  let ownedStoreIno: number | null = null;

  const currentIno = (): number | null => {
    if (!existsSync(dbPath)) return null;
    try { return statSync(dbPath).ino; } catch { return null; }
  };
  const resetOwnedStore = (): void => {
    if (ownedStore !== null) { ownedStore.close(); ownedStore = null; }
    ownedStoreIno = null;
  };
  const syncOwnedStoreHandle = (): void => {
    if (ownedStore === null) return;
    const ino = currentIno();
    if (ino === null || ino !== ownedStoreIno) resetOwnedStore();
  };

  const getFreshOnDiskStore = (liveFingerprint: string): OntologyStore | null => {
    syncOwnedStoreHandle();
    if (!existsSync(dbPath)) return null;
    if (ownedStore !== null) return ownedStore.getMeta("vault_fingerprint") === liveFingerprint ? ownedStore : null;
    if (readPersistedFingerprint(dbPath) !== liveFingerprint) return null;
    ownedStore = openOntologyStore(dbPath);
    ownedStoreIno = currentIno();
    return ownedStore;
  };

  const getWritableFreshStore = (liveDb: Database): OntologyStore => {
    syncOwnedStoreHandle();
    const liveFingerprint = computeVaultOntologyFingerprint(liveDb);
    if (ownedStore === null) { ownedStore = openOntologyStore(dbPath); ownedStoreIno = currentIno(); }
    if (ownedStore.getMeta("vault_fingerprint") !== liveFingerprint ||
      (ownedStore.getMeta("last_compiled_at") === null && ownedStore.listTerms().length === 0)) {
      compileOntologyFromVault(liveDb, ownedStore, { vaultFingerprint: liveFingerprint });
    }
    return ownedStore;
  };

  const withReadableStore = <T>(liveDb: Database, run: (store: OntologyStore, compiledOnDisk: boolean) => T): T => {
    const liveFingerprint = computeVaultOntologyFingerprint(liveDb);
    const existing = getFreshOnDiskStore(liveFingerprint);
    if (existing !== null) return run(existing, true);
    const memStore = OntologyStore.openInMemory();
    try {
      compileOntologyFromVault(liveDb, memStore, { vaultFingerprint: liveFingerprint });
      return run(memStore, false);
    } finally {
      memStore.close();
    }
  };

  const runSearchGate = (
    ontologyTool: "ontology_search" | "ontology_check_answerable",
    args: Record<string, unknown>,
    fn: (live: ServeContext, ceiling: OntologySensitivity, allowedSubjects: readonly string[] | null, redactor: TextRedactor) => {
      audit_served: AuditItem[]; data: Record<string, unknown>;
    },
  ): Record<string, unknown> =>
    gate(ctx, "search", { ontology_tool: ontologyTool, ...args }, ({ ctx: live }) => {
      if (live.principal.kind !== "owner" && !toolAllowed(live.principal.grant, "context_packet")) {
        throw new ServeError("tool_not_granted", "tool not granted");
      }
      assertNoActivePurgeDiscovery(live.db);
      const { ceiling, allowedSubjects } = scopeForPrincipal(live.principal);
      const redactor = live.redactor ?? createRedactor(live.principal, live.servingSecrets);
      return { canon: [], quoted: [], withheld: [], ...fn(live, ceiling, allowedSubjects, redactor) };
    }).data!;

  const handleStatus = async (args: Record<string, unknown>): Promise<Record<string, unknown>> =>
    gate(ctx, "system_health", { ontology_tool: "ontology_status", ...args }, ({ ctx: live }) => {
      assertNoActivePurgeDiscovery(live.db);
      syncOwnedStoreHandle();
      const { ceiling, allowedSubjects } = scopeForPrincipal(live.principal);
      const liveFingerprint = computeVaultOntologyFingerprint(live.db);
      const diskStatus = inspectStatusReadOnly(dbPath, live.principal, ceiling, allowedSubjects, liveFingerprint);
      if (diskStatus !== null) return { canon: [], quoted: [], withheld: [], data: diskStatus };
      const memStore = OntologyStore.openInMemory();
      try {
        compileOntologyFromVault(live.db, memStore, { vaultFingerprint: liveFingerprint });
        return { canon: [], quoted: [], withheld: [], data: inspectStatusFromStore(memStore, dbPath, live.principal, ceiling, allowedSubjects, false) };
      } finally {
        memStore.close();
      }
    }).data!;

  const handleSearch = async (args: Record<string, unknown>): Promise<Record<string, unknown>> =>
    runSearchGate("ontology_search", args, (live, ceiling, allowedSubjects, redactor) => {
      const query = asString(args["query"]);
      if (query === undefined || query.length > 512) throw new ServeError("invalid_arguments", "invalid arguments: query");
      const rawPurpose = args["purpose"];
      const purpose: OntologyRetrievePurpose = rawPurpose === "information" || rawPurpose === "relations" || rawPurpose === "metrics" || rawPurpose === "all" ? rawPurpose : "all";
      return withReadableStore(live.db, (store, compiledOnDisk) => {
        const result = retrieveOntology(store, query, {
          purpose, maxChars: boundedInt(args["max_chars"], 64, 16_000, 4000),
          limit: boundedInt(args["limit"], 1, 50, 20), fullHits: boundedInt(args["full_hits"], 0, 10, 2),
          maxJoinHops: boundedInt(args["max_join_hops"], 1, 12, 6), sensitivityCeiling: ceiling, allowedSubjects,
        });
        const rendered = redactor.text(result.rendered);
        return {
          audit_served: result.terms.map((e) => ({ id: e.term.termId, sensitivity: e.term.sensitivity, taint: null, authority: e.term.certification, provenance_count: e.term.provenance.length })),
          data: {
            schema: "kizuki.ontology-search/v1", compiled: compiledOnDisk, ceiling,
            query: redactor.text(result.query), purpose: result.purpose,
            terms: result.terms.map((e) => ({ term: redactTerm(e.term, redactor), score: e.score, tier: e.tier })),
            relations: result.relations.map((rel) => redactRelation(rel, redactor)),
            join_paths: result.joinPaths.map((jp) => redactJoinPath(jp, redactor)),
            metrics: result.metrics.map((m) => redactMetric(m, redactor)),
            rendered, truncated: result.truncated, total_chars: rendered.length,
          },
        };
      });
    });

  const handleCheckAnswerable = async (args: Record<string, unknown>): Promise<Record<string, unknown>> =>
    runSearchGate("ontology_check_answerable", args, (live, ceiling, allowedSubjects, redactor) => {
      const question = asString(args["question"]);
      if (question === undefined || question.length > 1024) throw new ServeError("invalid_arguments", "invalid arguments: question");
      const rawOverlap = args["min_token_overlap"];
      const minTokenOverlap = typeof rawOverlap === "number" && Number.isFinite(rawOverlap) && rawOverlap >= 0 && rawOverlap <= 1 ? rawOverlap : undefined;
      return withReadableStore(live.db, (store, compiledOnDisk) => {
        const report = checkAnswerable(store, question, {
          sensitivityCeiling: ceiling, allowedSubjects,
          maxJoinHops: boundedInt(args["max_join_hops"], 1, 12, 6),
          ...(minTokenOverlap !== undefined ? { minTokenOverlap } : {}),
        });
        return {
          audit_served: report.resolved.map((e) => ({ id: e.termId, sensitivity: e.sensitivity, taint: null, authority: e.certification, provenance_count: 0 })),
          data: {
            schema: "kizuki.ontology-check-answerable/v1", compiled: compiledOnDisk, ceiling,
            question: redactor.text(report.question), candidates: report.candidates.map((c) => redactor.text(c)),
            coverage: report.coverage, verdict: report.verdict,
            resolved: report.resolved.map((e) => ({
              query_concept: redactor.text(e.queryConcept), term_id: redactor.text(e.termId), canonical_name: redactor.text(e.canonicalName),
              matched_by: e.matchedBy, certification: e.certification, score: e.score, domain: redactor.text(e.domain), sensitivity: e.sensitivity,
            })),
            missing: report.missing.map((m) => redactor.text(m)),
            join_paths: report.joinPaths.map((jp) => redactJoinPath(jp, redactor)),
            suggested_metrics: report.suggestedMetrics.map((m) => redactMetric(m, redactor)),
            clarification: report.clarification === null ? null : redactor.text(report.clarification),
          },
        };
      });
    });

  const handleCertify = async (args: Record<string, unknown>): Promise<Record<string, unknown>> =>
    gate(ctx, "propose", { ontology_tool: "ontology_certify", ...args }, ({ ctx: live }) => {
      assertNoActivePurgeDiscovery(live.db);
      const { ceiling, allowedSubjects } = scopeForPrincipal(live.principal);
      const redactor = live.redactor ?? createRedactor(live.principal, live.servingSecrets);
      const termIdArg = asString(args["term_id"]), normalizedKeyArg = asString(args["normalized_key"]);
      if (termIdArg === undefined && normalizedKeyArg === undefined) {
        throw new ServeError("invalid_arguments", "invalid arguments: term_id or normalized_key is required");
      }
      const canonicalName = asString(args["canonical_name"]);
      const description = typeof args["description"] === "string" ? args["description"] : undefined;
      const synonyms = Array.isArray(args["synonyms"]) ? dedupeStrings(args["synonyms"].filter((s): s is string => typeof s === "string")) : undefined;
      const domain = asString(args["domain"]), kind = asString(args["kind"]);
      const certification: OntologyCertification = args["certification"] === "draft" ? "draft" : "certified";
      const store = getWritableFreshStore(live.db);
      const target = findScopedTerm(store, { sensitivityCeiling: ceiling, allowedSubjects }, termIdArg, normalizedKeyArg);
      if (target === null) throw new ServeError("not_found", "term not found");
      const actor = live.principal.kind === "owner" ? "owner" : `agent:${live.principal.agent.name}`;
      const result = store.certifyTerm({
        termId: target.termId, actor, certification,
        ...(canonicalName !== undefined ? { canonicalName } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(synonyms !== undefined ? { synonyms } : {}),
        ...(domain !== undefined ? { domain } : {}),
        ...(kind !== undefined ? { kind } : {}),
      });
      return {
        canon: [], quoted: [], withheld: [],
        audit_served: [{ id: result.term.termId, sensitivity: result.term.sensitivity, taint: null, authority: result.term.certification, provenance_count: result.term.provenance.length }],
        audit_ids: { ontology_receipt_id: [result.receipt.receiptId] },
        data: { schema: "kizuki.ontology-certify/v1", ceiling, term: redactTerm(result.term, redactor), receipt: redactReceipt(result.receipt, redactor) },
      };
    }).data!;

  return { handleStatus, handleSearch, handleCheckAnswerable, handleCertify, close: resetOwnedStore };
}
