import type { OntologyStore } from "./store";
import {
  assertValidSensitivity,
  isPlainRecord,
  normalizeAttributes,
  normalizeOntologySensitivity,
  nowIso,
} from "./types";
import type { OntologyAttribute, OntologyScopeOptions, OntologySensitivity } from "./types";

export const OSSIE_MODEL_VERSION = "ossie/v1" as const;

export interface OssieAttribute {
  name: string;
  kind?: string;
  description?: string;
  values?: string[];
}

export interface OssieConcept {
  id: string;
  name: string;
  normalized_key: string;
  kind: string;
  domain: string;
  description: string;
  synonyms: string[];
  subjects: string[];
  attributes: OssieAttribute[];
  provenance: string[];
  sensitivity: OntologySensitivity;
  evidence_count: number;
  certified: boolean;
  certified_by: string | null;
  certified_at: string | null;
  family_id: string | null;
}

export interface OssieTermFamily {
  id: string;
  prefix: string;
  domain: string;
  members: Record<string, string>;
  twin_count: number;
  mirrored_edge_count: number;
}

export interface OssieRelationship {
  id: string;
  source: string;
  target: string;
  kind: string;
  evidence_count: number;
  confidence: number;
  default_join: boolean;
  support_refs: string[];
  sensitivity: OntologySensitivity;
}

export interface OssieMetric {
  id: string;
  name: string;
  term_id: string | null;
  description: string;
  expression: string;
  grain: string;
  certified: boolean;
  sensitivity: OntologySensitivity;
}

export interface OssieModelDocument {
  version: typeof OSSIE_MODEL_VERSION;
  exported_at: string;
  metadata: Record<string, string>;
  concepts: OssieConcept[];
  term_families: OssieTermFamily[];
  relationships: OssieRelationship[];
  metrics: OssieMetric[];
}

export interface ExportOssieOptions extends OntologyScopeOptions {
  readonly exportedAt?: string | undefined;
  readonly metadata?: Record<string, string> | undefined;
}

export interface ImportOssieOptions {
  readonly replace?: boolean | undefined;
  readonly preserveCertified?: boolean | undefined;
  readonly importedAt?: string | undefined;
}

export interface OssieImportReport {
  readonly conceptsImported: number;
  readonly familiesImported: number;
  readonly relationshipsImported: number;
  readonly metricsImported: number;
  readonly preservedCertified: number;
}

export function exportOssieModel(store: OntologyStore, opts: ExportOssieOptions = {}): OssieModelDocument {
  if (opts.sensitivityCeiling !== undefined) assertValidSensitivity(opts.sensitivityCeiling);
  const snapshot = store.listScopedSnapshot({
    sensitivityCeiling: opts.sensitivityCeiling,
    allowedSubjects: opts.allowedSubjects,
  });

  const terms = [...snapshot.terms].sort((a, b) => a.normalizedKey.localeCompare(b.normalizedKey));
  const termIds = new Set(terms.map((t) => t.termId));
  const relations = [...snapshot.relations].sort((a, b) => a.relationId.localeCompare(b.relationId));
  const metrics = [...snapshot.metrics].sort((a, b) => a.name.localeCompare(b.name));

  const families = store
    .listTermFamilies()
    .map((fam) => {
      const visibleMembers: Record<string, string> = {};
      for (const [tid, base] of Object.entries(fam.members).sort(([a], [b]) => a.localeCompare(b))) {
        if (termIds.has(tid)) visibleMembers[tid] = base;
      }
      return { fam, visibleMembers };
    })
    .filter(({ visibleMembers }) => Object.keys(visibleMembers).length > 0)
    .sort((a, b) => a.fam.familyId.localeCompare(b.fam.familyId));

  const metadata: Record<string, string> = {
    schema_version: store.getMeta("schema_version") ?? "1",
    ...(opts.metadata ?? {}),
  };
  const lastCompiled = store.getMeta("last_compiled_at");
  if (lastCompiled !== null && metadata.last_compiled_at === undefined) metadata.last_compiled_at = lastCompiled;

  return {
    version: OSSIE_MODEL_VERSION,
    exported_at: opts.exportedAt ?? nowIso(),
    metadata,
    concepts: terms.map((term) => ({
      id: term.termId,
      name: term.canonicalName,
      normalized_key: term.normalizedKey,
      kind: term.kind,
      domain: term.domain,
      description: term.description,
      synonyms: [...term.synonyms],
      subjects: [...term.subjects],
      attributes: term.attributes.map((a) => ({
        name: a.name,
        ...(a.kind !== undefined ? { kind: a.kind } : {}),
        ...(a.description !== undefined ? { description: a.description } : {}),
        ...(a.values?.length ? { values: [...a.values] } : {}),
      })),
      provenance: [...term.provenance],
      sensitivity: term.sensitivity,
      evidence_count: term.evidenceCount,
      certified: term.certification === "certified",
      certified_by: term.certifiedBy,
      certified_at: term.certifiedAt,
      family_id: term.familyId,
    })),
    term_families: families.map(({ fam, visibleMembers }) => ({
      id: fam.familyId,
      prefix: fam.prefix,
      domain: fam.domain,
      members: visibleMembers,
      twin_count: fam.twinCount,
      mirrored_edge_count: fam.mirroredEdgeCount,
    })),
    relationships: relations.map((rel) => ({
      id: rel.relationId,
      source: rel.sourceTermId,
      target: rel.targetTermId,
      kind: rel.relationKind,
      evidence_count: rel.evidenceCount,
      confidence: rel.confidence,
      default_join: rel.isDefaultJoin,
      support_refs: [...rel.supportRefs],
      sensitivity: rel.sensitivity,
    })),
    metrics: metrics.map((metric) => ({
      id: metric.metricId,
      name: metric.name,
      term_id: metric.termId,
      description: metric.description,
      expression: metric.expression,
      grain: metric.grain,
      certified: metric.certification === "certified",
      sensitivity: metric.sensitivity,
    })),
  };
}

export function exportOssieJson(store: OntologyStore, opts: ExportOssieOptions = {}): string {
  return `${JSON.stringify(exportOssieModel(store, opts), null, 2)}\n`;
}

const SAFE_PLAIN_SCALAR_RE = /^[A-Za-z0-9_./@-][A-Za-z0-9_./@ -]*$/;
const RESERVED_SCALAR_RE = /^(?:true|false|null|~|yes|no|on|off|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)$/i;

function formatYamlScalar(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  const str = String(value);
  return str.length > 0 &&
    SAFE_PLAIN_SCALAR_RE.test(str) &&
    !RESERVED_SCALAR_RE.test(str) &&
    !str.startsWith("-") &&
    !str.endsWith(" ") &&
    !str.includes(": ") &&
    !str.includes(" #")
    ? str
    : JSON.stringify(str);
}

function formatYamlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) && !RESERVED_SCALAR_RE.test(key) ? key : JSON.stringify(key);
}

function definedEntries(obj: Record<string, unknown>): Array<[string, unknown]> {
  return Object.entries(obj).filter(([, v]) => v !== undefined);
}

function serializeMappingEntry(key: string, val: unknown, indent: number, firstPrefix?: string): string[] {
  const head = `${firstPrefix ?? " ".repeat(indent)}${formatYamlKey(key)}:`;
  if (Array.isArray(val)) {
    return val.length === 0 ? [`${head} []`] : [head, ...serializeYamlValue(val, indent + 2)];
  }
  if (isPlainRecord(val)) {
    return definedEntries(val).length === 0 ? [`${head} {}`] : [head, ...serializeYamlValue(val, indent + 2)];
  }
  return [`${head} ${formatYamlScalar(val)}`];
}

function serializeYamlValue(value: unknown, indent: number): string[] {
  const pad = " ".repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${pad}[]`];
    const lines: string[] = [];
    for (const item of value) {
      if (Array.isArray(item)) {
        lines.push(...(item.length === 0 ? [`${pad}- []`] : [`${pad}-`, ...serializeYamlValue(item, indent + 2)]));
      } else if (isPlainRecord(item)) {
        const entries = definedEntries(item);
        if (entries.length === 0) lines.push(`${pad}- {}`);
        else {
          entries.forEach(([k, v], i) => {
            lines.push(...serializeMappingEntry(k, v, indent + 2, i === 0 ? `${pad}- ` : undefined));
          });
        }
      } else {
        lines.push(`${pad}- ${formatYamlScalar(item)}`);
      }
    }
    return lines;
  }
  if (isPlainRecord(value)) {
    const entries = definedEntries(value);
    return entries.length === 0 ? [`${pad}{}`] : entries.flatMap(([k, v]) => serializeMappingEntry(k, v, indent));
  }
  return [`${pad}${formatYamlScalar(value)}`];
}

export function exportOssieYaml(store: OntologyStore, opts: ExportOssieOptions = {}): string {
  return `# Kizuki Semantic Ontology (Apache Ossie compatible ossie/v1)\n${serializeYamlValue(exportOssieModel(store, opts), 0).join("\n")}\n`;
}

const str = (v: unknown, fallback = ""): string => String(v ?? fallback);
const optStr = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown, fallback: number): number => (typeof v === "number" ? v : fallback);
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

function mapRecords<T>(raw: unknown, label: string, mapper: (entry: Record<string, unknown>) => T): T[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry, idx) => {
    if (!isPlainRecord(entry)) throw new Error(`Invalid Ossie ${label} at index ${idx}`);
    return mapper(entry);
  });
}

function validateOssieDocument(raw: unknown): OssieModelDocument {
  if (!isPlainRecord(raw)) throw new Error("Invalid Ossie document: expected top-level mapping");
  if (raw.version !== OSSIE_MODEL_VERSION) {
    throw new Error(`Unsupported Ossie version: ${String(raw.version)} (expected ${OSSIE_MODEL_VERSION})`);
  }

  const metadata: Record<string, string> = {};
  if (isPlainRecord(raw.metadata)) {
    for (const [k, v] of Object.entries(raw.metadata)) {
      if (v !== null && v !== undefined) metadata[k] = String(v);
    }
  }

  const concepts = mapRecords(raw.concepts, "concept", (entry): OssieConcept => ({
    id: str(entry.id),
    name: str(entry.name),
    normalized_key: str(entry.normalized_key),
    kind: str(entry.kind, "concept"),
    domain: str(entry.domain, "general"),
    description: str(entry.description),
    synonyms: strList(entry.synonyms),
    subjects: strList(entry.subjects),
    attributes: normalizeAttributes(
      (Array.isArray(entry.attributes) ? entry.attributes : []).map((a): string | OntologyAttribute => {
        if (typeof a === "string") return a;
        if (!isPlainRecord(a)) return "";
        return {
          name: str(a.name),
          ...(typeof a.kind === "string" ? { kind: a.kind } : {}),
          ...(typeof a.description === "string" ? { description: a.description } : {}),
          ...(Array.isArray(a.values) ? { values: a.values.map(String) } : {}),
        };
      }),
    ),
    provenance: strList(entry.provenance),
    sensitivity: normalizeOntologySensitivity(entry.sensitivity, "private"),
    evidence_count: num(entry.evidence_count, 0),
    certified: entry.certified === true,
    certified_by: optStr(entry.certified_by),
    certified_at: optStr(entry.certified_at),
    family_id: optStr(entry.family_id),
  }));

  const term_families = mapRecords(raw.term_families, "term family", (entry): OssieTermFamily => {
    const members: Record<string, string> = {};
    if (isPlainRecord(entry.members)) {
      for (const [k, v] of Object.entries(entry.members)) {
        if (typeof v === "string") members[k] = v;
      }
    }
    return {
      id: str(entry.id),
      prefix: str(entry.prefix),
      domain: str(entry.domain, "general"),
      members,
      twin_count: num(entry.twin_count, 0),
      mirrored_edge_count: num(entry.mirrored_edge_count, 0),
    };
  });

  const relationships = mapRecords(raw.relationships, "relationship", (entry): OssieRelationship => ({
    id: str(entry.id),
    source: str(entry.source),
    target: str(entry.target),
    kind: str(entry.kind, "related_to"),
    evidence_count: num(entry.evidence_count, 1),
    confidence: num(entry.confidence, 0.5),
    default_join: entry.default_join === true,
    support_refs: strList(entry.support_refs),
    sensitivity: normalizeOntologySensitivity(entry.sensitivity, "private"),
  }));

  const metrics = mapRecords(raw.metrics, "metric", (entry): OssieMetric => ({
    id: str(entry.id),
    name: str(entry.name),
    term_id: optStr(entry.term_id),
    description: str(entry.description),
    expression: str(entry.expression),
    grain: str(entry.grain, "vault"),
    certified: entry.certified === true,
    sensitivity: normalizeOntologySensitivity(entry.sensitivity, "private"),
  }));

  return {
    version: OSSIE_MODEL_VERSION,
    exported_at: typeof raw.exported_at === "string" ? raw.exported_at : nowIso(),
    metadata,
    concepts,
    term_families,
    relationships,
    metrics,
  };
}

export function parseOssieYaml(yaml: string): OssieModelDocument {
  const trimmed = yaml.trim();
  if (trimmed.length === 0) throw new Error("Empty Ossie YAML input");
  if (trimmed.startsWith("{")) return validateOssieDocument(JSON.parse(trimmed));
  if (!trimmed.split(/\r?\n/).some((line) => { const c = line.trim(); return c.length > 0 && !c.startsWith("#"); })) {
    throw new Error("Empty Ossie YAML input");
  }
  return validateOssieDocument(Bun.YAML.parse(trimmed));
}

export function importOssieModel(
  store: OntologyStore,
  input: OssieModelDocument | string,
  opts: ImportOssieOptions = {},
): OssieImportReport {
  const model = typeof input === "string" ? parseOssieYaml(input) : validateOssieDocument(input);
  const preserveCertified = opts.preserveCertified ?? true;
  const importedAt = opts.importedAt ?? nowIso();
  let preservedCertified = 0;

  store.transaction(() => {
    if (opts.replace === true) {
      store.db.exec("DELETE FROM ontology_relations");
      store.db.exec("DELETE FROM ontology_term_families");
      const certClause = preserveCertified ? " WHERE certification != 'certified'" : "";
      store.db.exec(`DELETE FROM ontology_terms${certClause}`);
      store.db.exec(`DELETE FROM ontology_metrics${certClause}`);
    }

    for (const c of model.concepts) {
      const existing = store.getTerm(c.id) ?? store.getTermByKey(c.normalized_key || c.name);
      if (preserveCertified && existing?.certification === "certified" && !c.certified) {
        store.upsertTerm({
          ...existing,
          subjects: c.subjects.length > 0 ? c.subjects : existing.subjects,
          attributes: normalizeAttributes([...existing.attributes, ...c.attributes]),
          provenance: [...existing.provenance, ...c.provenance],
          evidenceCount: c.evidence_count,
          certification: "certified",
          familyId: c.family_id ?? existing.familyId,
          updatedAt: importedAt,
        });
        preservedCertified += 1;
      } else {
        store.upsertTerm({
          termId: c.id || undefined,
          canonicalName: c.name,
          normalizedKey: c.normalized_key || undefined,
          kind: c.kind,
          domain: c.domain,
          description: c.description,
          synonyms: c.synonyms,
          subjects: c.subjects,
          attributes: c.attributes,
          provenance: c.provenance,
          sensitivity: c.sensitivity,
          evidenceCount: c.evidence_count,
          certification: c.certified ? "certified" : "draft",
          certifiedBy: c.certified_by,
          certifiedAt: c.certified_at,
          familyId: c.family_id,
          updatedAt: importedAt,
        });
      }
    }

    for (const fam of model.term_families) {
      store.upsertTermFamily({
        familyId: fam.id,
        prefix: fam.prefix,
        domain: fam.domain,
        members: fam.members,
        twinCount: fam.twin_count,
        mirroredEdgeCount: fam.mirrored_edge_count,
        updatedAt: importedAt,
      });
    }

    for (const rel of model.relationships) {
      store.upsertRelation({
        relationId: rel.id || undefined,
        sourceTermId: rel.source,
        targetTermId: rel.target,
        relationKind: rel.kind,
        evidenceCount: rel.evidence_count,
        confidence: rel.confidence,
        isDefaultJoin: rel.default_join,
        supportRefs: rel.support_refs,
        sensitivity: rel.sensitivity,
        updatedAt: importedAt,
      });
    }

    for (const m of model.metrics) {
      const existing = store.getMetric(m.id) ?? store.getMetricByName(m.name);
      if (preserveCertified && existing?.certification === "certified" && !m.certified) {
        preservedCertified += 1;
      } else {
        store.upsertMetric({
          metricId: m.id || undefined,
          name: m.name,
          termId: m.term_id,
          description: m.description,
          expression: m.expression,
          grain: m.grain,
          certification: m.certified ? "certified" : "draft",
          sensitivity: m.sensitivity,
          updatedAt: importedAt,
        });
      }
    }

    for (const [k, v] of Object.entries(model.metadata)) {
      if (k !== "schema_version") store.setMeta(k, v);
    }
  });

  return {
    conceptsImported: model.concepts.length,
    familiesImported: model.term_families.length,
    relationshipsImported: model.relationships.length,
    metricsImported: model.metrics.length,
    preservedCertified,
  };
}
