import { targetProblem } from "@kizuki/core";
import type { FrontmatterValue, PageType, SubjectRef } from "@kizuki/core";
import { sanitizeLine, slug, slugName, subjectId, toFrontmatterValue } from "../legacy/coerce";
import { RESERVED_EXTENSIONS } from "./mapping";
import type { LegacyWikiMapping } from "./mapping";
import type { LegacyWikiFieldReport } from "./report";

const MAX_EXTENSIONS = 64;
const MAX_SUBJECTS = 200;
const MAX_SEGMENT_LENGTH = 64;
const MAX_METADATA_FRONTMATTER = 64 * 1024;
const EXTENSION_NAME = /^x-[A-Za-z0-9][A-Za-z0-9_-]*$/;

export interface FieldPlan { extensions: Record<string, FrontmatterValue>; reports: LegacyWikiFieldReport[]; }
export type Vocabulary = { ok: true; value: string } | { ok: false; reason: "absent" | "unusable" };
export interface TargetIndex { taken: Set<string>; next: Map<string, number>; }

export function stem(relpath: string): string {
  const name = relpath.slice(relpath.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

export function vocabulary(raw: unknown): Vocabulary {
  if (raw === undefined || raw === null) return { ok: false, reason: "absent" };
  if (typeof raw === "string") return { ok: true, value: raw };
  if (typeof raw === "number" && Number.isFinite(raw)) return { ok: true, value: String(raw) };
  return { ok: false, reason: "unusable" };
}

export function planTitle(
  data: Record<string, unknown>,
  mapping: LegacyWikiMapping,
  relpath: string,
  body: string,
): { title: string; source: "field" | "heading" | "filename" } {
  const raw = data[mapping.title.field];
  if (typeof raw === "string") {
    const title = sanitizeLine(raw, 200);
    if (title.length > 0) return { title, source: "field" };
  }
  const heading = /^#[ \t]+(.+)$/m.exec(body);
  if (heading !== null) {
    const title = sanitizeLine(heading[1] as string, 200);
    if (title.length > 0) return { title, source: "heading" };
  }
  const name = sanitizeLine(stem(relpath), 200);
  return { title: name.length === 0 ? "page" : name, source: "filename" };
}

export function planSubjects(data: Record<string, unknown>, mapping: LegacyWikiMapping): SubjectRef[] {
  if (mapping.subjects === null) return [];
  const raw = data[mapping.subjects.field];
  const values = typeof raw === "string" ? [raw]
    : Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
  const subjects: SubjectRef[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (subjects.length >= MAX_SUBJECTS) break;
    const id = subjectId(mapping.subjects.namespace, value);
    if (id === null || seen.has(id)) continue;
    seen.add(id);
    subjects.push({ subject_id: id, role: mapping.subjects.role, display_name: sanitizeLine(value, 120) });
  }
  return subjects;
}

export function planFields(
  data: Record<string, unknown>,
  mapping: LegacyWikiMapping,
  slots: Map<string, string>,
): FieldPlan {
  const extensions: Record<string, FrontmatterValue> = {};
  const reports: LegacyWikiFieldReport[] = [];
  const taken = new Set(RESERVED_EXTENSIONS);

  for (const key of Object.keys(data)) {
    const label = sanitizeLine(key, 120);
    const slot = slots.get(key);
    if (slot !== undefined) { reports.push({ key: label, outcome: "mapped", to: slot }); continue; }
    const explicit = Object.prototype.hasOwnProperty.call(mapping.fields, key) ? mapping.fields[key] : undefined;
    if (explicit === null) { reports.push({ key: label, outcome: "dropped", note: "by_mapping" }); continue; }
    if (!/[A-Za-z0-9]/.test(key.normalize("NFKC"))) { reports.push({ key: label, outcome: "dropped", note: "unnameable" }); continue; }
    const name = explicit ?? (EXTENSION_NAME.test(key) ? key : `x-${slugName(key)}`);
    if (taken.has(name)) { reports.push({ key: label, outcome: "dropped", to: name, note: "name_conflict" }); continue; }
    if (taken.size >= MAX_EXTENSIONS) { reports.push({ key: label, outcome: "dropped", to: name, note: "over_limit" }); continue; }
    const coerced = toFrontmatterValue(data[key]);
    if (!coerced.ok) { reports.push({ key: label, outcome: "dropped", to: name, note: coerced.reason }); continue; }
    taken.add(name);
    extensions[name] = coerced.value;
    reports.push(
      coerced.note !== "kept"
        ? { key: label, outcome: "coerced", to: name, note: coerced.note }
        : { key: label, outcome: name === key ? "kept" : "renamed", to: name },
    );
  }
  return { extensions, reports };
}

function collisionLeaf(leaf: string, suffix: number): string {
  const mark = `-${suffix}`;
  return `${leaf.slice(0, MAX_SEGMENT_LENGTH - mark.length).replace(/[-.]+$/, "")}${mark}`;
}

function deriveTarget(relpath: string, type: PageType, mapping: LegacyWikiMapping, notes: string[]): string {
  const directory = mapping.target.directories[type];
  const leaf = slug(stem(relpath));
  const parents = relpath.slice(0, relpath.lastIndexOf("/") + 1);
  let target = `${directory}/${leaf}`;
  if (mapping.target.mode === "mirror" && parents.length > 0) {
    const mirrored = parents.split("/").filter((s) => s.length > 0).map((s) => slug(s));
    const candidate = `${directory}/${mirrored.join("/")}/${leaf}`;
    if (targetProblem(candidate) === null) target = candidate;
    else notes.push("target: flattened");
  }
  if (targetProblem(target) !== null) {
    target = `${directory}/${leaf}`;
    notes.push("target: flattened");
  }
  return target;
}

export function newTargetIndex(pinned: Iterable<string>): TargetIndex {
  return { taken: new Set(pinned), next: new Map() };
}

export function planTarget(
  relpath: string,
  type: PageType,
  mapping: LegacyWikiMapping,
  index: TargetIndex,
  notes: string[],
  pinned: string | undefined,
): string {
  const target = deriveTarget(relpath, type, mapping, notes);
  if (pinned !== undefined) {
    if (pinned !== target) notes.push("target_collision");
    index.taken.add(pinned);
    return pinned;
  }
  const slash = target.lastIndexOf("/") + 1;
  const prefix = target.slice(0, slash);
  const leaf = target.slice(slash);
  let unique = target;
  let suffix = index.next.get(target) ?? 2;
  while (index.taken.has(unique)) {
    unique = `${prefix}${collisionLeaf(leaf, suffix)}`;
    suffix += 1;
  }
  if (unique !== target) {
    notes.push("target_collision");
    index.next.set(target, suffix);
  }
  index.taken.add(unique);
  return unique;
}

export function jsonSafeFrontmatter(
  data: Record<string, unknown>,
): { frontmatter: Record<string, unknown> } | { omitted: "size" } {
  let serialized: string;
  try {
    serialized = JSON.stringify(data);
  } catch {
    return { omitted: "size" };
  }
  if (serialized.length > MAX_METADATA_FRONTMATTER) return { omitted: "size" };
  return { frontmatter: JSON.parse(serialized) as Record<string, unknown> };
}
