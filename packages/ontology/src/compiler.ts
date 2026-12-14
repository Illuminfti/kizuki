import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { detectTermFamiliesFromOntology } from "./term-families";
import type { OntologyStore } from "./store";
import {
  asNumber,
  asString,
  dedupeStrings,
  getOrInit,
  isNamespacedSubjectId,
  maxOntologySensitivity,
  normalizeOntologySensitivity,
  normalizeTermKey,
  nowIso,
} from "./types";
import type {
  OntologyAttribute,
  OntologyMetric,
  OntologyRelation,
  OntologySensitivity,
  OntologyTerm,
} from "./types";

export interface CompilerEntityInput {
  readonly id?: string | undefined;
  readonly name: string;
  readonly kind?: string | undefined;
  readonly domain?: string | undefined;
  readonly description?: string | undefined;
  readonly synonyms?: readonly string[] | undefined;
  readonly subjects?: readonly string[] | undefined;
  readonly attributes?: readonly (string | OntologyAttribute)[] | undefined;
  readonly provenance?: readonly string[] | undefined;
  readonly sensitivity?: OntologySensitivity | string | undefined;
  readonly evidenceCount?: number | undefined;
}

export interface CompilerPageInput {
  readonly id?: string | undefined;
  readonly title: string;
  readonly path?: string | undefined;
  readonly domain?: string | undefined;
  readonly kind?: string | undefined;
  readonly body?: string | undefined;
  readonly synonyms?: readonly string[] | undefined;
  readonly subjects?: readonly string[] | undefined;
  readonly provenance?: readonly string[] | undefined;
  readonly sensitivity?: OntologySensitivity | string | undefined;
}

export interface CompilerClaimInput {
  readonly claimId: string;
  readonly kind?: string | undefined;
  readonly subject?: string | null | undefined;
  readonly predicate?: string | null | undefined;
  readonly object?: string | null | undefined;
  readonly body?: string | undefined;
  readonly status?: string | undefined;
  readonly polarity?: string | undefined;
  readonly confidence?: number | undefined;
  readonly corroboration?: number | undefined;
  readonly sensitivity?: OntologySensitivity | string | undefined;
  readonly subjects?: readonly string[] | undefined;
  readonly provenance?: readonly string[] | undefined;
}

export interface CompilerEventInput {
  readonly eventId: string;
  readonly connectorId?: string | undefined;
  readonly kind?: string | undefined;
  readonly text?: string | undefined;
  readonly subjects?: readonly string[] | undefined;
  readonly sensitivity?: OntologySensitivity | string | undefined;
  readonly deleted?: boolean | undefined;
}

export interface CompilerLinkInput {
  readonly source: string;
  readonly target: string;
  readonly relationKind: string;
  readonly confidence?: number | undefined;
  readonly evidenceCount?: number | undefined;
  readonly supportRefs?: readonly string[] | undefined;
  readonly sensitivity?: OntologySensitivity | string | undefined;
}

export interface CompilerIdentityAliasInput {
  readonly subjectA: string;
  readonly subjectB: string;
  readonly score?: number | undefined;
  readonly status?: string | undefined;
}

export interface CompilerInputs {
  readonly entities?: readonly CompilerEntityInput[] | undefined;
  readonly pages?: readonly CompilerPageInput[] | undefined;
  readonly claims?: readonly CompilerClaimInput[] | undefined;
  readonly events?: readonly CompilerEventInput[] | undefined;
  readonly links?: readonly CompilerLinkInput[] | undefined;
  readonly identityAliases?: readonly CompilerIdentityAliasInput[] | undefined;
  readonly sourceTables?: readonly string[] | undefined;
}

export interface CompileOptions {
  readonly compiledAt?: string | undefined;
  readonly defaultDomain?: string | undefined;
  readonly includeBuiltInMetrics?: boolean | undefined;
  readonly minFamilyPairEvidence?: number | undefined;
  readonly vaultFingerprint?: string | undefined;
}

export interface OntologyCompileReport {
  readonly compiledAt: string;
  readonly termsCompiled: number;
  readonly termsCreated: number;
  readonly termsUpdated: number;
  readonly termsRemoved: number;
  readonly preservedCertified: number;
  readonly familiesDetected: number;
  readonly relationsCompiled: number;
  readonly relationsRemoved: number;
  readonly defaultJoinsSelected: number;
  readonly metricsCompiled: number;
  readonly sourceTables: string[];
}

interface AttributeAccumulator {
  name: string;
  kind?: string | undefined;
  description?: string | undefined;
  values: Set<string>;
}

interface TermAccumulator {
  termId: string;
  canonicalName: string;
  normalizedKey: string;
  kind: string;
  domain: string;
  description: string;
  synonyms: Set<string>;
  subjects: Set<string>;
  attributes: Map<string, AttributeAccumulator>;
  provenance: Set<string>;
  sensitivity: OntologySensitivity;
  evidenceCount: number;
}

interface RelationAccumulator {
  sourceTermId: string;
  targetTermId: string;
  relationKind: string;
  evidenceCount: number;
  confidenceSum: number;
  confidenceCount: number;
  maxConfidence: number;
  supportRefs: Set<string>;
  sensitivity: OntologySensitivity;
}

function mergeAttributesInto(
  target: Map<string, AttributeAccumulator>,
  input: readonly (string | OntologyAttribute)[] | undefined,
): void {
  if (!input || input.length === 0) return;
  for (const item of input) {
    const trimmed = (typeof item === "string" ? item : item.name).trim();
    if (trimmed.length === 0) continue;
    const key = trimmed.toLowerCase();
    const acc = getOrInit<string, AttributeAccumulator>(target, key, () => ({ name: trimmed, values: new Set<string>() }));
    if (typeof item === "string") continue;
    const kind = (item.kind ?? acc.kind)?.trim();
    acc.kind = kind || undefined;
    const desc = (item.description ?? acc.description)?.trim();
    acc.description = desc || undefined;
    for (const rawVal of item.values ?? []) {
      const cleanVal = rawVal.trim();
      if (cleanVal.length > 0) acc.values.add(cleanVal);
    }
  }
}

function finalizeAttributes(map: ReadonlyMap<string, AttributeAccumulator>): OntologyAttribute[] {
  return [...map.values()]
    .map((acc) => ({
      name: acc.name,
      ...(acc.kind !== undefined ? { kind: acc.kind } : {}),
      ...(acc.description !== undefined ? { description: acc.description } : {}),
      ...(acc.values.size > 0 ? { values: [...acc.values].sort() } : {}),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function parseJsonStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((item): item is string => typeof item === "string");
  if (typeof raw !== "string" || raw.trim().length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => {
        if (typeof item === "string") return item;
        if (typeof item === "object" && item !== null) {
          const rec = item as Record<string, unknown>;
          return firstString(rec, "subject_id", "id", "name", "subject") ?? "";
        }
        return "";
      })
      .filter(Boolean);
  } catch {
    return raw.split(",").map((p) => p.trim()).filter(Boolean);
  }
}

function parseJsonAttributes(raw: unknown): (string | OntologyAttribute)[] {
  if (Array.isArray(raw)) return raw as (string | OntologyAttribute)[];
  if (typeof raw !== "string" || raw.trim().length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is string | OntologyAttribute =>
        typeof item === "string" ||
        (typeof item === "object" && item !== null && typeof (item as Record<string, unknown>).name === "string"),
    );
  } catch {
    return raw.split(",").map((s) => s.trim()).filter(Boolean);
  }
}

function firstString(row: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = asString(row[key]);
    if (val !== undefined) return val;
  }
  return undefined;
}

function inferDomainFromSubject(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0 && colonIdx < trimmed.length - 1) {
    const prefix = trimmed.slice(0, colonIdx).toLowerCase();
    if (/^[a-z][a-z0-9_-]*$/.test(prefix)) return prefix;
  }
  return fallback;
}

function inferDomainFromPath(path: string | undefined, fallback: string): string {
  if (!path?.trim()) return fallback;
  const parts = path.trim().replace(/^\/+/, "").split("/").filter(Boolean);
  return parts.length > 1 ? normalizeTermKey(parts[0]!) || fallback : fallback;
}

function humanizeSubjectName(raw: string): string {
  const trimmed = raw.trim();
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0 && colonIdx < trimmed.length - 1) {
    const after = trimmed.slice(colonIdx + 1).trim();
    if (after.length > 0) return after;
  }
  return trimmed;
}

function summarizeBody(body: string | undefined, maxLen = 220): string {
  if (body === undefined) return "";
  const compact = body.replace(/\s+/g, " ").trim();
  return compact.length <= maxLen ? compact : `${compact.slice(0, maxLen - 3).trimEnd()}...`;
}

function listTables(db: Database): Set<string> {
  return new Set(
    db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all().map((r) => r.name),
  );
}

function tableColumns(db: Database, tableName: string): Set<string> {
  return new Set(
    db.query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)").all(tableName).map((r) => r.name),
  );
}

function subjectNamespaceOf(value: string): string | null {
  const trimmed = value.trim();
  if (!isNamespacedSubjectId(trimmed)) return null;
  const colonIdx = trimmed.indexOf(":");
  return colonIdx > 0 ? trimmed.slice(0, colonIdx).toLowerCase() : null;
}

function explicitNamespaceOf(id: string | undefined, subjects: Iterable<string> | undefined): string | null {
  if (id !== undefined) {
    const ns = subjectNamespaceOf(id);
    if (ns !== null) return ns;
  }
  if (subjects !== undefined) {
    const namespaces = new Set<string>();
    for (const s of subjects) {
      const ns = subjectNamespaceOf(s);
      if (ns !== null) namespaces.add(ns);
    }
    if (namespaces.size === 1) return [...namespaces][0] ?? null;
  }
  return null;
}

const FINGERPRINT_ROW_LIMIT = 5_000;

const FINGERPRINT_TABLES: ReadonlyArray<{ readonly name: string; readonly preferredColumns: readonly string[] }> = [
  { name: "purge_batches", preferredColumns: ["batch_id", "state", "created_at"] },
  { name: "event_purges", preferredColumns: ["receipt_id", "event_id", "purged_at"] },
  { name: "source_grant_receipts", preferredColumns: ["sequence", "source_key", "action"] },
  { name: "canon_read_generation", preferredColumns: ["singleton", "generation"] },
  {
    name: "entities",
    preferredColumns: [
      "entity_id", "id", "canonical_name", "name", "title", "kind", "type", "domain", "description", "summary",
      "synonyms", "synonyms_json", "aliases", "subjects", "subjects_json", "attributes", "attributes_json",
      "provenance", "provenance_json", "sensitivity", "evidence_count",
    ],
  },
  {
    name: "canon_pages",
    preferredColumns: [
      "page_id", "id", "title", "name", "subject_key", "path", "rel_path", "domain", "page_type", "kind",
      "body", "summary", "content", "aliases", "synonyms", "subjects", "provenance", "sensitivity",
    ],
  },
  { name: "graph_pages", preferredColumns: ["page_id", "rel_path", "title", "active", "admitted", "sensitivity", "provenance"] },
  { name: "search_documents", preferredColumns: ["doc_id", "scope", "title", "path", "page_type", "sensitivity", "subjects", "provenance", "body"] },
  { name: "page_index", preferredColumns: ["page_id", "rel_path", "subject_key"] },
  {
    name: "claims",
    preferredColumns: [
      "claim_id", "id", "kind", "subject", "predicate", "object", "body", "body_hash", "status", "polarity",
      "confidence", "corroboration", "sensitivity", "subjects", "provenance", "retracted_at", "superseded_by",
    ],
  },
  { name: "events", preferredColumns: ["event_id", "id", "connector_id", "kind", "subjects", "sensitivity", "sensitivity_hint", "deleted", "content_hash"] },
  {
    name: "claim_links",
    preferredColumns: [
      "source_id", "source_term", "from_id", "src", "target_id", "target_term", "to_id", "dst",
      "relation_kind", "relation", "predicate", "kind", "confidence", "evidence_count", "support_refs", "provenance", "sensitivity",
    ],
  },
  { name: "graph_edges", preferredColumns: ["src", "dst", "kind", "sensitivity", "dest_sensitivity", "provenance"] },
  { name: "identity_links", preferredColumns: ["subject_a", "subject_b", "score", "status"] },
];

export function computeVaultOntologyFingerprint(vaultDb: Database): string {
  const hash = createHash("sha256");
  const tables = listTables(vaultDb);

  for (const spec of FINGERPRINT_TABLES) {
    if (!tables.has(spec.name)) {
      hash.update(`${spec.name}:absent\n`);
      continue;
    }
    const cols = tableColumns(vaultDb, spec.name);
    const selected = spec.preferredColumns.filter((c) => cols.has(c));
    const count = vaultDb.query<{ count: number }, []>(`SELECT COUNT(*) AS count FROM "${spec.name}"`).get()?.count ?? 0;
    hash.update(`${spec.name}:count=${count}:cols=${selected.join(",")}\n`);
    if (count === 0 || selected.length === 0) continue;

    if (count <= FINGERPRINT_ROW_LIMIT) {
      const colList = selected.map((c) => `"${c}"`).join(", ");
      const stmt = vaultDb.query<Record<string, unknown>, []>(`SELECT ${colList} FROM "${spec.name}" ORDER BY "${selected[0]}" ASC`);
      for (const row of stmt.iterate()) {
        for (const col of selected) {
          const val = row[col];
          hash.update(val === null || val === undefined ? "\u0000" : String(val));
          hash.update("\u001f");
        }
        hash.update("\n");
      }
    } else {
      const aggExprs = ["COUNT(*) AS c"];
      if (cols.has("status")) {
        aggExprs.push(
          "SUM(CASE WHEN status = 'live' THEN 1 ELSE 0 END) AS s_live",
          "SUM(CASE WHEN status IN ('retracted','superseded','purged') THEN 1 ELSE 0 END) AS s_dead",
        );
      }
      if (cols.has("deleted")) aggExprs.push("SUM(CASE WHEN deleted = 1 THEN 1 ELSE 0 END) AS s_del");
      if (cols.has("active")) aggExprs.push("SUM(CASE WHEN active = 1 THEN 1 ELSE 0 END) AS s_act");
      aggExprs.push(`COALESCE(MIN("${selected[0]}"), '') AS min_k`, `COALESCE(MAX("${selected[0]}"), '') AS max_k`);
      for (const lenCol of ["subjects", "sensitivity", "sensitivity_hint", "body_hash", "content_hash", "provenance"]) {
        if (cols.has(lenCol)) aggExprs.push(`COALESCE(SUM(length("${lenCol}")), 0) AS len_${lenCol}`);
      }
      const summary = vaultDb.query<Record<string, unknown>, []>(`SELECT ${aggExprs.join(", ")} FROM "${spec.name}"`).get();
      hash.update(`${JSON.stringify(summary ?? {})}\n`);
    }
  }
  return hash.digest("hex");
}

function extractInputsFromVault(vaultDb: Database): CompilerInputs {
  const tables = listTables(vaultDb);
  const sourceTables: string[] = [];
  const entities: CompilerEntityInput[] = [];
  const pages: CompilerPageInput[] = [];
  const claims: CompilerClaimInput[] = [];
  const events: CompilerEventInput[] = [];
  const links: CompilerLinkInput[] = [];
  const identityAliases: CompilerIdentityAliasInput[] = [];

  const scanTable = (name: string, sql: string, onRow: (row: Record<string, unknown>, cols: Set<string>) => void): void => {
    if (!tables.has(name)) return;
    sourceTables.push(name);
    const cols = tableColumns(vaultDb, name);
    for (const row of vaultDb.query<Record<string, unknown>, []>(sql).all()) onRow(row, cols);
  };

  scanTable("entities", "SELECT * FROM entities", (row, cols) => {
    const name = firstString(row, "canonical_name", "name", "title", "entity_id", "id");
    if (name === undefined) return;
    entities.push({
      id: firstString(row, "entity_id", "id"),
      name,
      kind: firstString(row, "kind", "type") ?? "entity",
      domain: asString(row.domain),
      description: firstString(row, "description", "summary"),
      synonyms: parseJsonStringArray(cols.has("synonyms") ? row.synonyms : cols.has("synonyms_json") ? row.synonyms_json : row.aliases),
      subjects: parseJsonStringArray(cols.has("subjects") ? row.subjects : cols.has("subjects_json") ? row.subjects_json : undefined),
      attributes: parseJsonAttributes(cols.has("attributes") ? row.attributes : row.attributes_json),
      provenance: parseJsonStringArray(cols.has("provenance") ? row.provenance : row.provenance_json),
      sensitivity: asString(row.sensitivity),
      evidenceCount: asNumber(row.evidence_count),
    });
  });

  scanTable("canon_pages", "SELECT * FROM canon_pages", (row) => {
    const title = firstString(row, "title", "name", "subject_key", "path", "rel_path");
    if (title === undefined) return;
    pages.push({
      id: firstString(row, "page_id", "id"),
      title,
      path: firstString(row, "path", "rel_path"),
      domain: firstString(row, "domain", "page_type"),
      kind: firstString(row, "kind", "page_type") ?? "page",
      body: firstString(row, "body", "summary", "content"),
      synonyms: parseJsonStringArray(row.aliases ?? row.synonyms),
      subjects: parseJsonStringArray(row.subjects),
      provenance: parseJsonStringArray(row.provenance),
      sensitivity: asString(row.sensitivity),
    });
  });

  scanTable("graph_pages", "SELECT * FROM graph_pages WHERE active = 1", (row) => {
    const title = firstString(row, "title", "rel_path", "page_id");
    if (title === undefined) return;
    pages.push({
      id: asString(row.page_id),
      title,
      path: asString(row.rel_path),
      kind: "page",
      provenance: parseJsonStringArray(row.provenance),
      sensitivity: asString(row.sensitivity),
    });
  });

  if (tables.has("search_documents")) {
    const cols = tableColumns(vaultDb, "search_documents");
    scanTable(
      "search_documents",
      cols.has("scope") ? "SELECT * FROM search_documents WHERE scope = 'canon'" : "SELECT * FROM search_documents",
      (row) => {
        const title = firstString(row, "title", "path", "doc_id");
        if (title === undefined) return;
        pages.push({
          id: asString(row.doc_id),
          title,
          path: asString(row.path),
          domain: asString(row.page_type),
          kind: asString(row.page_type) ?? "page",
          body: asString(row.body),
          subjects: parseJsonStringArray(row.subjects),
          provenance: parseJsonStringArray(row.provenance),
          sensitivity: asString(row.sensitivity),
        });
      },
    );
  }

  if (!tables.has("graph_pages") && !tables.has("canon_pages")) {
    scanTable("page_index", "SELECT * FROM page_index", (row) => {
      const title = firstString(row, "subject_key", "rel_path", "page_id");
      if (title === undefined) return;
      pages.push({ id: asString(row.page_id), title, path: asString(row.rel_path), kind: "page" });
    });
  }

  scanTable("claims", "SELECT * FROM claims", (row) => {
    const claimId = firstString(row, "claim_id", "id");
    if (claimId === undefined) return;
    claims.push({
      claimId,
      kind: asString(row.kind),
      subject: asString(row.subject) ?? null,
      predicate: asString(row.predicate) ?? null,
      object: asString(row.object) ?? null,
      body: asString(row.body),
      status: asString(row.status) ?? "live",
      polarity: asString(row.polarity) ?? "positive",
      confidence: asNumber(row.confidence),
      corroboration: asNumber(row.corroboration),
      sensitivity: asString(row.sensitivity),
      subjects: parseJsonStringArray(row.subjects),
      provenance: parseJsonStringArray(row.provenance),
    });
  });

  if (tables.has("events")) {
    sourceTables.push("events");
    const cols = tableColumns(vaultDb, "events");
    const needed = ["event_id", "id", "connector_id", "kind", "subjects", "sensitivity", "sensitivity_hint", "deleted"].filter((c) => cols.has(c));
    if (needed.length > 0 && cols.has("subjects")) {
      const whereParts = ["subjects IS NOT NULL", "subjects != ''", "subjects != '[]'", ...(cols.has("deleted") ? ["deleted = 0"] : [])];
      const sql = `SELECT ${needed.map((c) => `"${c}"`).join(", ")} FROM events WHERE ${whereParts.join(" AND ")}`;
      for (const row of vaultDb.query<Record<string, unknown>, []>(sql).all()) {
        const eventId = firstString(row, "event_id", "id");
        if (eventId === undefined) continue;
        events.push({
          eventId,
          connectorId: asString(row.connector_id),
          kind: asString(row.kind),
          subjects: parseJsonStringArray(row.subjects),
          sensitivity: firstString(row, "sensitivity", "sensitivity_hint") ?? "private",
          deleted: row.deleted === 1 || row.deleted === true,
        });
      }
    }
  }

  scanTable("claim_links", "SELECT * FROM claim_links", (row) => {
    const source = firstString(row, "source_id", "source_term", "from_id", "src");
    const target = firstString(row, "target_id", "target_term", "to_id", "dst");
    if (source === undefined || target === undefined) return;
    links.push({
      source,
      target,
      relationKind: firstString(row, "relation_kind", "relation", "predicate", "kind") ?? "related_to",
      confidence: asNumber(row.confidence),
      evidenceCount: asNumber(row.evidence_count),
      supportRefs: parseJsonStringArray(row.support_refs ?? row.provenance),
      sensitivity: asString(row.sensitivity),
    });
  });

  scanTable("graph_edges", "SELECT * FROM graph_edges", (row) => {
    const src = asString(row.src);
    const dst = asString(row.dst);
    if (src === undefined || dst === undefined) return;
    const srcSens = normalizeOntologySensitivity(row.sensitivity, "private");
    const dstSens = row.dest_sensitivity != null ? normalizeOntologySensitivity(row.dest_sensitivity, "private") : srcSens;
    links.push({
      source: src,
      target: dst,
      relationKind: asString(row.kind) ?? "links_to",
      confidence: 0.9,
      evidenceCount: 1,
      supportRefs: parseJsonStringArray(row.provenance),
      sensitivity: maxOntologySensitivity(srcSens, dstSens),
    });
  });

  scanTable("identity_links", "SELECT * FROM identity_links", (row) => {
    const subjectA = asString(row.subject_a);
    const subjectB = asString(row.subject_b);
    if (subjectA === undefined || subjectB === undefined) return;
    identityAliases.push({ subjectA, subjectB, score: asNumber(row.score), status: asString(row.status) });
  });

  return { entities, pages, claims, events, links, identityAliases, sourceTables };
}

export function compileOntologyFromInputs(
  inputs: CompilerInputs,
  store: OntologyStore,
  opts: CompileOptions = {},
): OntologyCompileReport {
  const compiledAt = opts.compiledAt ?? nowIso();
  const defaultDomain = opts.defaultDomain ?? "general";
  const includeBuiltInMetrics = opts.includeBuiltInMetrics ?? true;

  const existingTermsByKey = new Map<string, OntologyTerm>();
  const existingTermsById = new Map<string, OntologyTerm>();
  for (const term of store.listTerms()) {
    existingTermsByKey.set(term.normalizedKey, term);
    existingTermsById.set(term.termId, term);
  }
  const existingMetricsByName = new Map(store.listMetrics().map((m) => [m.name, m]));

  const termsByKey = new Map<string, TermAccumulator>();
  const aliasToKey = new Map<string, string>();

  const registerAlias = (raw: string | undefined, key: string, overwrite = false): void => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    const lower = trimmed.toLowerCase();
    if (overwrite || !aliasToKey.has(lower)) aliasToKey.set(lower, key);
    if (!isNamespacedSubjectId(trimmed)) {
      const norm = normalizeTermKey(trimmed);
      if (norm.length > 0 && (overwrite || !aliasToKey.has(norm))) aliasToKey.set(norm, key);
    }
  };

  const registerSubjects = (subjects: readonly string[], termId: string, normKey: string, target?: Set<string>): void => {
    const termIdLower = termId.toLowerCase();
    for (const subj of subjects) {
      target?.add(subj);
      const lowerSubj = subj.toLowerCase();
      if (!aliasToKey.has(lowerSubj) || lowerSubj === termIdLower) aliasToKey.set(lowerSubj, normKey);
    }
  };

  const ensureTerm = (seed: {
    id?: string | undefined;
    name: string;
    kind?: string | undefined;
    domain?: string | undefined;
    description?: string | undefined;
    synonyms?: readonly string[] | undefined;
    subjects?: readonly string[] | undefined;
    attributes?: readonly (string | OntologyAttribute)[] | undefined;
    provenance?: readonly string[] | undefined;
    sensitivity?: OntologySensitivity | string | undefined;
    evidenceDelta?: number | undefined;
  }): TermAccumulator | null => {
    const cleanName = seed.name.trim();
    const baseNormKey = normalizeTermKey(cleanName);
    if (baseNormKey.length === 0) return null;

    const seedId = asString(seed.id);
    const explicitSubjects = dedupeStrings([
      ...(seed.subjects ?? []),
      ...(seedId !== undefined && isNamespacedSubjectId(seedId) ? [seedId] : []),
    ]);
    const seedNs = explicitNamespaceOf(seedId, explicitSubjects);
    const sens = normalizeOntologySensitivity(seed.sensitivity, "private");

    let existing: TermAccumulator | undefined;
    if (seedId !== undefined) {
      const byIdKey = aliasToKey.get(seedId.toLowerCase());
      const candidate = byIdKey !== undefined ? termsByKey.get(byIdKey) : undefined;
      if (candidate !== undefined) {
        const candNs = explicitNamespaceOf(candidate.termId, candidate.subjects);
        if (candidate.termId.toLowerCase() === seedId.toLowerCase() || seedNs === null || candNs === null || candNs === seedNs) {
          existing = candidate;
        }
      }
    }

    let normKey = existing?.normalizedKey ?? baseNormKey;
    if (existing === undefined) {
      const candidateAtBase = termsByKey.get(baseNormKey);
      if (candidateAtBase !== undefined) {
        const candNs = explicitNamespaceOf(candidateAtBase.termId, candidateAtBase.subjects);
        if (seedNs !== null && candNs !== null && seedNs !== candNs) {
          const disambiguatedBase = seedId !== undefined ? normalizeTermKey(seedId) : `${seedNs}_${baseNormKey}`;
          let candidateKey = disambiguatedBase && disambiguatedBase !== baseNormKey ? disambiguatedBase : `${seedNs}_${baseNormKey}`;
          for (let suffix = 2; ; suffix += 1) {
            const slot = termsByKey.get(candidateKey);
            if (slot === undefined) { normKey = candidateKey; break; }
            if (explicitNamespaceOf(slot.termId, slot.subjects) === seedNs) { existing = slot; normKey = candidateKey; break; }
            candidateKey = `${disambiguatedBase}_${suffix}`;
          }
        } else {
          existing = candidateAtBase;
        }
      } else if (seedId !== undefined) {
        const priorById = existingTermsById.get(seedId);
        if (priorById !== undefined && !termsByKey.has(priorById.normalizedKey)) normKey = priorById.normalizedKey;
      }
    }

    if (existing === undefined) {
      let existingStored = seedId !== undefined ? existingTermsById.get(seedId) : undefined;
      if (existingStored === undefined) {
        const storedByKey = existingTermsByKey.get(normKey);
        if (storedByKey !== undefined) {
          const storedNs = explicitNamespaceOf(storedByKey.termId, storedByKey.subjects);
          if (seedNs === null || storedNs === null || seedNs === storedNs) existingStored = storedByKey;
        }
      }
      const termId = existingStored?.termId ?? seedId ?? `term:${normKey}`;
      const attrMap = new Map<string, AttributeAccumulator>();
      mergeAttributesInto(attrMap, seed.attributes);
      const acc: TermAccumulator = {
        termId,
        canonicalName: cleanName,
        normalizedKey: normKey,
        kind: (seed.kind ?? "concept").trim() || "concept",
        domain: (seed.domain ?? defaultDomain).trim() || defaultDomain,
        description: (seed.description ?? "").trim(),
        synonyms: new Set(dedupeStrings(seed.synonyms)),
        subjects: new Set(explicitSubjects),
        attributes: attrMap,
        provenance: new Set(dedupeStrings(seed.provenance)),
        sensitivity: sens,
        evidenceCount: Math.max(0, Math.floor(seed.evidenceDelta ?? 1)),
      };
      termsByKey.set(normKey, acc);
      registerAlias(termId, normKey, true);
      registerAlias(normKey, normKey, true);
      registerAlias(cleanName, normKey, false);
      for (const syn of acc.synonyms) registerAlias(syn, normKey, false);
      registerSubjects(explicitSubjects, termId, normKey);
      return acc;
    }

    if (existing.description.length === 0 && seed.description?.trim()) existing.description = seed.description.trim();
    if (existing.domain === defaultDomain && seed.domain?.trim()) existing.domain = seed.domain.trim();
    if (existing.kind === "concept" && seed.kind?.trim()) existing.kind = seed.kind.trim();
    for (const syn of dedupeStrings(seed.synonyms)) {
      if (normalizeTermKey(syn) !== existing.normalizedKey) existing.synonyms.add(syn);
      registerAlias(syn, existing.normalizedKey, false);
    }
    registerSubjects(explicitSubjects, existing.termId, existing.normalizedKey, existing.subjects);
    mergeAttributesInto(existing.attributes, seed.attributes);
    for (const ref of dedupeStrings(seed.provenance)) existing.provenance.add(ref);
    if (seedId !== undefined) registerAlias(seedId, existing.normalizedKey, false);
    existing.sensitivity = maxOntologySensitivity(existing.sensitivity, sens);
    existing.evidenceCount += Math.max(0, Math.floor(seed.evidenceDelta ?? 1));
    return existing;
  };

  const ensureSubjectTerm = (
    rawSubj: string,
    fallbackDomain: string,
    provenance: readonly string[],
    sensitivity: OntologySensitivity | string | undefined,
    opts?: { readonly includeRawSubject?: boolean; readonly registerRawAlias?: boolean; readonly skipIfSameKey?: string },
  ): TermAccumulator | null => {
    const cleanSubj = humanizeSubjectName(rawSubj);
    if (cleanSubj.length === 0) return null;
    if (
      opts?.skipIfSameKey !== undefined &&
      (aliasToKey.get(rawSubj.toLowerCase()) === opts.skipIfSameKey || normalizeTermKey(cleanSubj) === opts.skipIfSameKey)
    ) {
      return null;
    }
    const isNs = isNamespacedSubjectId(rawSubj);
    const term = ensureTerm({
      id: isNs ? rawSubj : undefined,
      name: cleanSubj,
      kind: "entity",
      domain: inferDomainFromSubject(rawSubj, fallbackDomain),
      synonyms: rawSubj !== cleanSubj ? [rawSubj] : [],
      subjects: opts?.includeRawSubject === false ? (isNs ? [rawSubj] : []) : [rawSubj],
      provenance,
      sensitivity,
      evidenceDelta: 1,
    });
    if (term !== null && opts?.registerRawAlias !== false) registerAlias(rawSubj, term.normalizedKey, false);
    return term;
  };

  for (const ent of inputs.entities ?? []) {
    ensureTerm({
      id: ent.id,
      name: ent.name,
      kind: ent.kind ?? "entity",
      domain: ent.domain ?? defaultDomain,
      description: ent.description,
      synonyms: ent.synonyms,
      subjects: ent.subjects,
      attributes: ent.attributes,
      provenance: ent.provenance ?? (ent.id !== undefined ? [`entity:${ent.id}`] : []),
      sensitivity: ent.sensitivity,
      evidenceDelta: ent.evidenceCount ?? 1,
    });
  }

  for (const page of inputs.pages ?? []) {
    const domain = page.domain ?? inferDomainFromPath(page.path, defaultDomain);
    const prov = dedupeStrings([
      ...(page.provenance ?? []),
      ...(page.path !== undefined ? [`page:${page.path}`] : []),
      ...(page.id !== undefined ? [`page_id:${page.id}`] : []),
    ]);
    const term = ensureTerm({
      id: page.id,
      name: page.title,
      kind: page.kind ?? "page",
      domain,
      description: summarizeBody(page.body),
      synonyms: page.synonyms,
      subjects: page.subjects,
      provenance: prov,
      sensitivity: page.sensitivity,
      evidenceDelta: 1,
    });
    if (term !== null && page.path !== undefined) registerAlias(page.path, term.normalizedKey, false);
    if (term !== null) {
      for (const subj of page.subjects ?? []) {
        ensureSubjectTerm(subj, domain, prov, page.sensitivity, { registerRawAlias: false, skipIfSameKey: term.normalizedKey });
      }
    }
  }

  const rawLinks: CompilerLinkInput[] = [...(inputs.links ?? [])];
  let activeCommitmentCount = 0;
  let openConflictCount = 0;
  const conflictBuckets = new Map<string, Set<string>>();
  let commitmentSensitivity: OntologySensitivity = "public";
  let conflictSensitivity: OntologySensitivity = "public";

  for (const claim of inputs.claims ?? []) {
    const status = (claim.status ?? "live").toLowerCase();
    if (status === "superseded" || status === "retracted" || status === "purged") continue;
    const sens = normalizeOntologySensitivity(claim.sensitivity, "private");
    const prov = dedupeStrings([...(claim.provenance ?? []), `claim:${claim.claimId}`]);
    const evidenceDelta = Math.max(1, Math.floor(claim.corroboration ?? 1));
    const claimKind = (claim.kind ?? "claim").toLowerCase();
    const predTrim = asString(claim.predicate);
    const predLower = (predTrim ?? "").toLowerCase();

    if (claimKind === "commitment" || predLower.includes("commit") || predLower === "promised" || predLower === "owns_deliverable") {
      activeCommitmentCount += 1;
      commitmentSensitivity = maxOntologySensitivity(commitmentSensitivity, sens);
    }

    const subjRaw = asString(claim.subject);
    if (subjRaw !== undefined) {
      const subjName = humanizeSubjectName(subjRaw);
      const subjDomain = inferDomainFromSubject(subjRaw, defaultDomain);
      const objTrim = asString(claim.object);
      const attrs: OntologyAttribute[] =
        predTrim !== undefined
          ? [{ name: predTrim, kind: "predicate", ...(objTrim !== undefined ? { values: [objTrim] } : {}) }]
          : [];
      const subjIsNs = isNamespacedSubjectId(subjRaw);
      const subjTerm = ensureTerm({
        id: subjIsNs ? subjRaw : undefined,
        name: subjName,
        kind: "entity",
        domain: subjDomain,
        description: summarizeBody(claim.body),
        synonyms: subjRaw !== subjName ? [subjRaw] : [],
        subjects: subjIsNs ? [subjRaw] : claim.subjects?.length === 1 ? [...claim.subjects] : [],
        attributes: attrs,
        provenance: prov,
        sensitivity: sens,
        evidenceDelta,
      });
      if (subjTerm !== null) registerAlias(subjRaw, subjTerm.normalizedKey, false);

      if (predTrim !== undefined) {
        const bucketKey = `${normalizeTermKey(subjName)}::${normalizeTermKey(predTrim)}`;
        const polarity = (claim.polarity ?? "positive").toLowerCase();
        getOrInit(conflictBuckets, bucketKey, () => new Set()).add(`${polarity}:${(claim.object ?? claim.body ?? "").trim().toLowerCase()}`);
        if (polarity === "negative" || status === "contested" || status === "conflict") {
          openConflictCount += 1;
          conflictSensitivity = maxOntologySensitivity(conflictSensitivity, sens);
        }

        if (objTrim !== undefined) {
          const objName = humanizeSubjectName(objTrim);
          const existingObj = termsByKey.has(normalizeTermKey(objName)) || aliasToKey.has(objTrim.toLowerCase()) || objTrim.includes(":");
          if (existingObj || /^[A-Z][A-Za-z0-9 _-]+$/.test(objName)) {
            const objTerm = ensureSubjectTerm(objTrim, subjDomain, prov, sens, { includeRawSubject: false });
            if (objTerm !== null && subjTerm !== null) {
              rawLinks.push({
                source: subjTerm.termId,
                target: objTerm.termId,
                relationKind: predTrim,
                confidence: claim.confidence ?? 0.8,
                evidenceCount: evidenceDelta,
                supportRefs: prov,
                sensitivity: sens,
              });
            }
          }
        }
      }
    }

    for (const subj of claim.subjects ?? []) ensureSubjectTerm(subj, defaultDomain, prov, sens);
  }
  for (const vals of conflictBuckets.values()) if (vals.size > 1) openConflictCount += 1;

  for (const ev of inputs.events ?? []) {
    if (ev.deleted === true) continue;
    const sens = normalizeOntologySensitivity(ev.sensitivity, "private");
    const prov = [`event:${ev.eventId}`];
    for (const subj of ev.subjects ?? []) ensureSubjectTerm(subj, ev.connectorId ?? defaultDomain, prov, sens);
  }

  for (const alias of inputs.identityAliases ?? []) {
    if ((alias.status ?? "accepted").toLowerCase() === "rejected") continue;
    if (alias.score !== undefined && alias.score < 0.7) continue;
    const keyA =
      aliasToKey.get(alias.subjectA.toLowerCase()) ??
      (isNamespacedSubjectId(alias.subjectA) ? undefined : normalizeTermKey(humanizeSubjectName(alias.subjectA)));
    const termA = keyA !== undefined ? termsByKey.get(keyA) : undefined;
    if (termA !== undefined) {
      const syn = humanizeSubjectName(alias.subjectB);
      if (syn.length > 0 && normalizeTermKey(syn) !== termA.normalizedKey) {
        termA.synonyms.add(syn);
        registerAlias(alias.subjectB, termA.normalizedKey, false);
      }
    }
  }

  const resolveEndpointKey = (raw: string): string | null => {
    const lower = raw.trim().toLowerCase();
    if (aliasToKey.has(lower)) return aliasToKey.get(lower) ?? null;
    if (isNamespacedSubjectId(raw)) return null;
    const norm = normalizeTermKey(humanizeSubjectName(raw));
    if (aliasToKey.has(norm)) return aliasToKey.get(norm) ?? null;
    return termsByKey.has(norm) ? norm : null;
  };

  const relationsByKey = new Map<string, RelationAccumulator>();
  for (const link of rawLinks) {
    const srcKey = resolveEndpointKey(link.source);
    const dstKey = resolveEndpointKey(link.target);
    if (srcKey === null || dstKey === null || srcKey === dstKey) continue;
    const srcTerm = termsByKey.get(srcKey);
    const dstTerm = termsByKey.get(dstKey);
    const relationKind = link.relationKind.trim();
    if (!srcTerm || !dstTerm || relationKind.length === 0) continue;

    const relKey = `${srcTerm.termId}\u0000${relationKind.toLowerCase()}\u0000${dstTerm.termId}`;
    const linkSens = maxOntologySensitivity(
      normalizeOntologySensitivity(link.sensitivity, "private"),
      maxOntologySensitivity(srcTerm.sensitivity, dstTerm.sensitivity),
    );
    const evCount = Math.max(1, Math.floor(link.evidenceCount ?? 1));
    const conf = Math.max(0, Math.min(1, link.confidence ?? 0.75));
    const existing = relationsByKey.get(relKey);
    if (existing === undefined) {
      relationsByKey.set(relKey, {
        sourceTermId: srcTerm.termId,
        targetTermId: dstTerm.termId,
        relationKind,
        evidenceCount: evCount,
        confidenceSum: conf,
        confidenceCount: 1,
        maxConfidence: conf,
        supportRefs: new Set(dedupeStrings(link.supportRefs)),
        sensitivity: linkSens,
      });
    } else {
      existing.evidenceCount += evCount;
      existing.confidenceSum += conf;
      existing.confidenceCount += 1;
      existing.maxConfidence = Math.max(existing.maxConfidence, conf);
      for (const ref of dedupeStrings(link.supportRefs)) existing.supportRefs.add(ref);
      existing.sensitivity = maxOntologySensitivity(existing.sensitivity, linkSens);
    }
  }

  const relationsByPair = new Map<string, RelationAccumulator[]>();
  for (const rel of relationsByKey.values()) {
    getOrInit(relationsByPair, `${rel.sourceTermId}\u0000${rel.targetTermId}`, () => []).push(rel);
  }
  const defaultJoinKeys = new Set<string>();
  for (const group of relationsByPair.values()) {
    group.sort((a, b) => b.evidenceCount - a.evidenceCount || b.maxConfidence - a.maxConfidence || a.relationKind.localeCompare(b.relationKind));
    const winner = group[0];
    if (winner) defaultJoinKeys.add(`${winner.sourceTermId}\u0000${winner.relationKind.toLowerCase()}\u0000${winner.targetTermId}`);
  }

  let termsCreated = 0;
  let termsUpdated = 0;
  let termsRemoved = 0;
  let preservedCertified = 0;
  let familiesDetected = 0;
  let relationsCompiled = 0;
  let relationsRemoved = 0;
  let defaultJoinsSelected = 0;
  let metricsCompiled = 0;

  const existingRelationIds = new Set(
    store.db.query<{ relation_id: string }, []>("SELECT relation_id FROM ontology_relations").all().map((r) => r.relation_id),
  );

  store.transaction(() => {
    const plannedTermIds = new Set<string>();
    const priorByAcc = new Map<TermAccumulator, OntologyTerm | undefined>();
    for (const acc of termsByKey.values()) {
      const prior = existingTermsById.get(acc.termId) ?? existingTermsByKey.get(acc.normalizedKey);
      priorByAcc.set(acc, prior);
      plannedTermIds.add(prior?.certification === "certified" ? prior.termId : acc.termId);
    }

    for (const existingTermId of existingTermsById.keys()) {
      if (!plannedTermIds.has(existingTermId) && store.deleteTerm(existingTermId)) termsRemoved += 1;
    }

    const supportedTermIds = new Set<string>();
    const termIdRemap = new Map<string, string>();
    const savedTerms: OntologyTerm[] = [];

    for (const acc of termsByKey.values()) {
      const prior = priorByAcc.get(acc);
      const isCertified = prior?.certification === "certified";
      const liveAttributes = finalizeAttributes(acc.attributes);
      const saved = store.upsertTerm(
        isCertified
          ? {
              ...prior,
              subjects: [...acc.subjects],
              attributes: liveAttributes,
              provenance: [...acc.provenance],
              sensitivity: maxOntologySensitivity(prior.sensitivity, acc.sensitivity),
              evidenceCount: acc.evidenceCount,
              certification: "certified",
              updatedAt: compiledAt,
            }
          : {
              termId: acc.termId,
              canonicalName: acc.canonicalName,
              normalizedKey: acc.normalizedKey,
              kind: acc.kind,
              domain: acc.domain,
              description: acc.description,
              synonyms: [...acc.synonyms],
              subjects: [...acc.subjects],
              attributes: liveAttributes,
              provenance: [...acc.provenance],
              sensitivity: acc.sensitivity,
              evidenceCount: acc.evidenceCount,
              certification: "draft",
              certifiedBy: null,
              certifiedAt: null,
              familyId: null,
              updatedAt: compiledAt,
            },
      );
      savedTerms.push(saved);
      supportedTermIds.add(saved.termId);
      termIdRemap.set(acc.termId, saved.termId);
      if (isCertified) { preservedCertified += 1; termsUpdated += 1; }
      else if (prior === undefined) termsCreated += 1;
      else termsUpdated += 1;
    }

    store.db.exec("DELETE FROM ontology_relations");
    const supportedRelationIds = new Set<string>();
    const savedRelations: OntologyRelation[] = [];
    for (const [relKey, rel] of relationsByKey.entries()) {
      const srcId = termIdRemap.get(rel.sourceTermId) ?? rel.sourceTermId;
      const dstId = termIdRemap.get(rel.targetTermId) ?? rel.targetTermId;
      if (!supportedTermIds.has(srcId) || !supportedTermIds.has(dstId)) continue;
      const isDefaultJoin = defaultJoinKeys.has(relKey);
      const avgConf = rel.confidenceCount > 0 ? rel.confidenceSum / rel.confidenceCount : 0.5;
      const saved = store.upsertRelation({
        sourceTermId: srcId,
        targetTermId: dstId,
        relationKind: rel.relationKind,
        evidenceCount: rel.evidenceCount,
        confidence: Number(avgConf.toFixed(4)),
        isDefaultJoin,
        supportRefs: [...rel.supportRefs],
        sensitivity: rel.sensitivity,
        updatedAt: compiledAt,
      });
      savedRelations.push(saved);
      supportedRelationIds.add(saved.relationId);
      relationsCompiled += 1;
      if (isDefaultJoin) defaultJoinsSelected += 1;
    }
    for (const priorRelId of existingRelationIds) if (!supportedRelationIds.has(priorRelId)) relationsRemoved += 1;

    for (const row of store.db.query<{ metric_id: string; term_id: string }, []>("SELECT metric_id, term_id FROM ontology_metrics WHERE term_id IS NOT NULL").all()) {
      if (!supportedTermIds.has(row.term_id)) store.deleteMetric(row.metric_id);
    }

    const detectedFamilies = detectTermFamiliesFromOntology(
      savedTerms,
      savedRelations,
      opts.minFamilyPairEvidence !== undefined ? { minPairEvidence: opts.minFamilyPairEvidence } : {},
    );
    store.clearTermFamilies();
    const termFamilyAssignment = new Map<string, string>();
    for (const fam of detectedFamilies) {
      store.upsertTermFamily({
        familyId: fam.familyId,
        prefix: fam.prefix,
        domain: fam.domain,
        members: fam.members,
        twinCount: fam.twins,
        mirroredEdgeCount: fam.mirroredEdges,
        updatedAt: compiledAt,
      });
      for (const termId of Object.keys(fam.members)) termFamilyAssignment.set(termId, fam.familyId);
    }
    familiesDetected = detectedFamilies.length;

    if (termFamilyAssignment.size > 0) {
      const updateFamily = store.db.query("UPDATE ontology_terms SET family_id = ?, updated_at = ? WHERE term_id = ?");
      for (const [termId, familyId] of termFamilyAssignment.entries()) updateFamily.run(familyId, compiledAt, termId);
    }

    if (includeBuiltInMetrics) {
      const totalTerms = savedTerms.length;
      const certifiedCount = savedTerms.filter((t) => t.certification === "certified").length;
      const distinctDomains = new Set(savedTerms.map((t) => t.domain));
      const certifiedPct = totalTerms > 0 ? ((certifiedCount / totalTerms) * 100).toFixed(1) : "0.0";

      const builtInSpecs: Array<{ name: string; description: string; expression: string; grain: string; sensitivity: OntologySensitivity }> = [
        {
          name: "active_commitments",
          description: `Count of live commitment claims currently tracked in the vault (observed: ${activeCommitmentCount}).`,
          expression: "COUNT(claims WHERE status = 'live' AND (kind = 'commitment' OR predicate LIKE '%commit%'))",
          grain: "vault",
          sensitivity: commitmentSensitivity,
        },
        {
          name: "open_conflicts",
          description: `Count of contested or multi-valued conflicting claim groups awaiting resolution (observed: ${openConflictCount}).`,
          expression: "COUNT(claims_groups WHERE status = 'contested' OR distinct_live_values > 1)",
          grain: "vault",
          sensitivity: conflictSensitivity,
        },
        {
          name: "domain_coverage",
          description: `Number of distinct semantic domains represented across compiled ontology terms (observed: ${distinctDomains.size} domains across ${totalTerms} terms).`,
          expression: "COUNT(DISTINCT ontology_terms.domain) / NULLIF(COUNT(ontology_terms.term_id), 0)",
          grain: "domain",
          sensitivity: "public",
        },
        {
          name: "certified_ratio",
          description: `Share of compiled ontology terms verified and certified by the owner (observed: ${certifiedCount}/${totalTerms} = ${certifiedPct}%).`,
          expression: "CAST(COUNT(ontology_terms WHERE certification = 'certified') AS REAL) / NULLIF(COUNT(ontology_terms.term_id), 0)",
          grain: "vault",
          sensitivity: "public",
        },
      ];

      for (const spec of builtInSpecs) {
        const priorMetric = existingMetricsByName.get(spec.name);
        if (priorMetric?.certification === "certified") {
          store.upsertMetric({ ...priorMetric, certification: "certified", updatedAt: compiledAt });
          preservedCertified += 1;
        } else {
          store.upsertMetric({ ...spec, termId: null, certification: "draft", updatedAt: compiledAt });
        }
        metricsCompiled += 1;
      }
    }

    const survivingMetricIds = new Set(
      store.db.query<{ metric_id: string }, []>("SELECT metric_id FROM ontology_metrics").all().map((r) => r.metric_id),
    );
    const deleteCert = store.db.query("DELETE FROM ontology_certifications WHERE receipt_id = ?");
    for (const row of store.db.query<{ receipt_id: string; target_kind: string; target_id: string }, []>("SELECT receipt_id, target_kind, target_id FROM ontology_certifications").all()) {
      if (
        (row.target_kind === "term" && !supportedTermIds.has(row.target_id)) ||
        (row.target_kind === "metric" && !survivingMetricIds.has(row.target_id))
      ) {
        deleteCert.run(row.receipt_id);
      }
    }

    store.setMeta("last_compiled_at", compiledAt);
    if (opts.vaultFingerprint !== undefined) store.setMeta("vault_fingerprint", opts.vaultFingerprint);
  });

  return {
    compiledAt,
    termsCompiled: termsByKey.size,
    termsCreated,
    termsUpdated,
    termsRemoved,
    preservedCertified,
    familiesDetected,
    relationsCompiled,
    relationsRemoved,
    defaultJoinsSelected,
    metricsCompiled,
    sourceTables: [...(inputs.sourceTables ?? [])],
  };
}

export function compileOntologyFromVault(
  vaultDb: Database,
  store: OntologyStore,
  opts: CompileOptions = {},
): OntologyCompileReport {
  const vaultFingerprint = opts.vaultFingerprint ?? computeVaultOntologyFingerprint(vaultDb);
  return compileOntologyFromInputs(extractInputsFromVault(vaultDb), store, { ...opts, vaultFingerprint });
}
