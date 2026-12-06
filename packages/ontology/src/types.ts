export const ONTOLOGY_SENSITIVITY_ORDER = { public: 0, personal: 1, private: 2 } as const;

export type OntologySensitivity = keyof typeof ONTOLOGY_SENSITIVITY_ORDER;
export const ONTOLOGY_SENSITIVITIES = ["public", "personal", "private"] as const;
export type OntologyCertification = "draft" | "certified";
export type OntologyTargetKind = "term" | "metric";
export type OntologyCertificationAction = "certify" | "uncertify" | "undo";

export function isOntologySensitivity(value: unknown): value is OntologySensitivity {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(ONTOLOGY_SENSITIVITY_ORDER, value);
}

export function compareOntologySensitivity(left: OntologySensitivity, right: OntologySensitivity): number {
  return ONTOLOGY_SENSITIVITY_ORDER[left] - ONTOLOGY_SENSITIVITY_ORDER[right];
}

export function maxOntologySensitivity(left: OntologySensitivity, right: OntologySensitivity): OntologySensitivity {
  return ONTOLOGY_SENSITIVITY_ORDER[left] >= ONTOLOGY_SENSITIVITY_ORDER[right] ? left : right;
}

export function normalizeOntologySensitivity(
  value: unknown,
  fallback: OntologySensitivity = "private",
): OntologySensitivity {
  if (isOntologySensitivity(value)) return value;
  if (typeof value === "string") {
    const lowered = value.trim().toLowerCase();
    if (isOntologySensitivity(lowered)) return lowered;
  }
  return fallback;
}

export function withinOntologySensitivity(
  itemSens: OntologySensitivity | string,
  ceiling: OntologySensitivity | string,
): boolean {
  return (
    isOntologySensitivity(itemSens) &&
    isOntologySensitivity(ceiling) &&
    ONTOLOGY_SENSITIVITY_ORDER[itemSens] <= ONTOLOGY_SENSITIVITY_ORDER[ceiling]
  );
}

export function allowedOntologySensitivities(ceiling: OntologySensitivity): OntologySensitivity[] {
  const rank = ONTOLOGY_SENSITIVITY_ORDER[ceiling];
  return ONTOLOGY_SENSITIVITIES.filter((level) => ONTOLOGY_SENSITIVITY_ORDER[level] <= rank);
}

export interface OntologyAttribute {
  name: string;
  kind?: string;
  description?: string;
  values?: string[];
}

export interface OntologyTerm {
  termId: string;
  canonicalName: string;
  normalizedKey: string;
  kind: string;
  domain: string;
  description: string;
  synonyms: string[];
  subjects: string[];
  attributes: OntologyAttribute[];
  provenance: string[];
  sensitivity: OntologySensitivity;
  evidenceCount: number;
  certification: OntologyCertification;
  certifiedBy: string | null;
  certifiedAt: string | null;
  familyId: string | null;
  updatedAt: string;
}

export interface OntologyTermFamily {
  familyId: string;
  prefix: string;
  domain: string;
  members: Record<string, string>;
  twinCount: number;
  mirroredEdgeCount: number;
  updatedAt: string;
}

export interface OntologyRelation {
  relationId: string;
  sourceTermId: string;
  targetTermId: string;
  relationKind: string;
  evidenceCount: number;
  confidence: number;
  isDefaultJoin: boolean;
  supportRefs: string[];
  sensitivity: OntologySensitivity;
  updatedAt: string;
}

export interface OntologyMetric {
  metricId: string;
  name: string;
  termId: string | null;
  description: string;
  expression: string;
  grain: string;
  certification: OntologyCertification;
  sensitivity: OntologySensitivity;
  updatedAt: string;
}

export interface OntologyCertificationReceipt {
  receiptId: string;
  targetKind: OntologyTargetKind;
  targetId: string;
  action: OntologyCertificationAction;
  actor: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  createdAt: string;
}

export interface OntologyStatus {
  dbPath: string;
  termCount: number;
  certifiedTermCount: number;
  draftTermCount: number;
  familyCount: number;
  relationCount: number;
  defaultJoinCount: number;
  metricCount: number;
  certifiedMetricCount: number;
  certificationReceiptCount: number;
  lastCompiledAt: string | null;
  schemaVersion: string;
}

export interface OntologyScopeOptions {
  readonly sensitivityCeiling?: OntologySensitivity | undefined;
  readonly allowedSubjects?: readonly string[] | null | undefined;
}

export function normalizeTermKey(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

const NAMESPACED_SUBJECT_RE = /^[a-z][a-z0-9_-]*:.+/;

export function isNamespacedSubjectId(value: string): boolean {
  const trimmed = value.trim();
  return NAMESPACED_SUBJECT_RE.test(trimmed) && !/^term:/i.test(trimmed);
}

export function termMatchesAllowedSubjects(
  term: Pick<OntologyTerm, "subjects">,
  allowedSubjects: readonly string[] | null | undefined,
): boolean {
  if (allowedSubjects === undefined || allowedSubjects === null) return true;
  if (allowedSubjects.length === 0 || term.subjects.length === 0) return false;
  const allowedSet = new Set(allowedSubjects);
  return term.subjects.some((subject) => allowedSet.has(subject));
}

export function normalizeAttributes(
  input: readonly (string | OntologyAttribute)[] | undefined,
): OntologyAttribute[] {
  if (!input || input.length === 0) return [];
  const byName = new Map<string, OntologyAttribute>();
  for (const item of input) {
    const rawName = typeof item === "string" ? item : item.name;
    const trimmed = rawName.trim();
    if (trimmed.length === 0) continue;
    const key = trimmed.toLowerCase();
    const existing = byName.get(key);
    if (typeof item === "string") {
      if (!existing) byName.set(key, { name: trimmed });
      continue;
    }
    const mergedValues = new Set<string>([
      ...(existing?.values ?? []),
      ...(item.values ?? []).map((v) => v.trim()).filter(Boolean),
    ]);
    const attr: OntologyAttribute = { name: existing?.name ?? trimmed };
    const kind = (item.kind ?? existing?.kind)?.trim();
    if (kind) attr.kind = kind;
    const description = (item.description ?? existing?.description)?.trim();
    if (description) attr.description = description;
    if (mergedValues.size > 0) attr.values = [...mergedValues].sort();
    byName.set(key, attr);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function dedupeStrings(values: readonly string[] | undefined): string[] {
  if (!values || values.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

// Internal package helpers (not re-exported from src/index.ts)
export const nowIso = (): string => new Date().toISOString();

export function assertValidSensitivity(value: unknown, label = "sensitivityCeiling"): OntologySensitivity {
  if (!isOntologySensitivity(value)) throw new Error(`Invalid ${label}: ${String(value)}`);
  return value;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function getOrInit<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  let value = map.get(key);
  if (value === undefined) {
    value = create();
    map.set(key, value);
  }
  return value;
}

export function parseJsonArray<T>(raw: string): T[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function parseJsonObject<T extends Record<string, unknown>>(raw: string): T {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainRecord(parsed) ? (parsed as T) : ({} as T);
  } catch {
    return {} as T;
  }
}

export function tokenizeLower(text: string, minLen = 1): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= minLen);
}
