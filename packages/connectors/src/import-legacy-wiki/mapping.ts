import { PAGE_SENSITIVITIES, PAGE_TYPES, SUBJECT_ROLES } from "@kizuki/core";
import type { PageSensitivity, PageType, SubjectRole } from "@kizuki/core";
import { TIMESTAMP_FORMATS, vocabularyMap } from "../legacy/coerce";
import type { TimestampFormat } from "../legacy/coerce";
import { mappingRules } from "../legacy/mapping-parse";
import type { MappingRules } from "../legacy/mapping-parse";

export const LEGACY_WIKI_CONNECTOR_ID = "kizuki.import-legacy-wiki" as const;
export const LEGACY_WIKI_MAPPING_SCHEMA = "kizuki.legacy-wiki-mapping/v1" as const;

const EXTENSION_NAME = /^x-[A-Za-z0-9][A-Za-z0-9_-]*$/;
const NAMESPACE = /^[a-z][a-z0-9-]{0,31}$/;
const DIRECTORY_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_DIRECTORY_SEGMENTS = 7;
const MAX_FIELD_NAME = 200;

export interface LegacyWikiConfig {
  path: string;
  mapping?: string | LegacyWikiMapping;
  report?: string;
}

export interface LegacyWikiMapping {
  schema: typeof LEGACY_WIKI_MAPPING_SCHEMA;
  title: { field: string };
  type: { field: string; values: Record<string, PageType | null>; default: PageType };
  sensitivity: { field: string; values: Record<string, PageSensitivity>; default: PageSensitivity };
  occurred_at: { field: string; format: TimestampFormat } | null;
  fields: Record<string, string | null>;
  subjects: { field: string; role: SubjectRole; namespace: string } | null;
  target: { mode: "flat" | "mirror"; directories: Record<PageType, string> };
  ignore: string[];
}

export const DEFAULT_DIRECTORIES: Record<PageType, string> = {
  person: "entities", org: "entities", project: "entities", place: "entities",
  topic: "entities", fact: "facts", event: "events", source: "sources", rollup: "dashboards",
};

export const RESERVED_EXTENSIONS: readonly string[] = [
  "x-legacy-path", "x-legacy-sensitivity", "x-legacy-title-source", "x-legacy-type",
  "x-connector", "x-capture-kind", "x-source-record-id",
];

const rules = mappingRules(LEGACY_WIKI_CONNECTOR_ID);
const fail: MappingRules["fail"] = rules.fail;
const objectAt: MappingRules["objectAt"] = rules.objectAt;
const enumValue: MappingRules["enumValue"] = rules.enumValue;
const stringMap: MappingRules["stringMap"] = rules.stringMap;

function fieldName(raw: unknown, path: string): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_FIELD_NAME) {
    fail(path, `must be a field name of 1..${MAX_FIELD_NAME} characters`);
  }
  return raw;
}

function parseType(raw: unknown): LegacyWikiMapping["type"] {
  const source = objectAt(raw ?? {}, "mapping.type", ["field", "values", "default"]);
  const values = vocabularyMap<PageType | null>();
  for (const [legacy, mapped] of Object.entries(stringMap(source["values"], "mapping.type.values"))) {
    values[legacy] = mapped === null ? null : enumValue(mapped, `mapping.type.values.${legacy}`, PAGE_TYPES);
  }
  return {
    field: fieldName(source["field"] ?? "type", "mapping.type.field"),
    values,
    default: enumValue(source["default"], "mapping.type.default", PAGE_TYPES),
  };
}

function parseSensitivity(raw: unknown): LegacyWikiMapping["sensitivity"] {
  const source = objectAt(raw ?? {}, "mapping.sensitivity", ["field", "values", "default"]);
  const values = vocabularyMap<PageSensitivity>();
  for (const [legacy, mapped] of Object.entries(stringMap(source["values"], "mapping.sensitivity.values"))) {
    values[legacy] = enumValue(mapped, `mapping.sensitivity.values.${legacy}`, PAGE_SENSITIVITIES);
  }
  return {
    field: fieldName(source["field"] ?? "sensitivity", "mapping.sensitivity.field"),
    values,
    default: enumValue(source["default"] ?? "private", "mapping.sensitivity.default", PAGE_SENSITIVITIES),
  };
}

function parseFields(raw: unknown, consumed: Map<string, string>): Record<string, string | null> {
  const fields = vocabularyMap<string | null>();
  const taken = new Set<string>();
  for (const [legacy, mapped] of Object.entries(stringMap(raw, "mapping.fields"))) {
    const owner = consumed.get(legacy);
    if (owner !== undefined) fail(`mapping.fields.${legacy}`, `already consumed by ${owner}`);
    if (mapped === null) {
      fields[legacy] = null;
      continue;
    }
    if (typeof mapped !== "string" || !EXTENSION_NAME.test(mapped)) fail(`mapping.fields.${legacy}`, "must be an x-* name or null");
    if (RESERVED_EXTENSIONS.includes(mapped)) fail(`mapping.fields.${legacy}`, `already consumed by the importer, which sets ${mapped} itself`);
    if (taken.has(mapped)) fail(`mapping.fields.${legacy}`, `must be distinct; ${mapped} is taken`);
    taken.add(mapped);
    fields[legacy] = mapped;
  }
  return fields;
}

function parseTarget(raw: unknown): LegacyWikiMapping["target"] {
  const source = objectAt(raw ?? {}, "mapping.target", ["mode", "directories"]);
  const directories: Record<PageType, string> = { ...DEFAULT_DIRECTORIES };
  for (const [type, directory] of Object.entries(stringMap(source["directories"], "mapping.target.directories"))) {
    const path = `mapping.target.directories.${type}`;
    if (!(PAGE_TYPES as readonly string[]).includes(type)) fail("mapping.target.directories", `unknown key ${type}`);
    if (typeof directory !== "string") fail(path, "must be a string");
    const segments = directory.split("/");
    if (segments.length < 1 || segments.length > MAX_DIRECTORY_SEGMENTS || !segments.every((s) => s.length <= 64 && DIRECTORY_SEGMENT.test(s))) {
      fail(path, `must be 1..${MAX_DIRECTORY_SEGMENTS} usable path segments`);
    }
    directories[type as PageType] = directory;
  }
  return { mode: enumValue(source["mode"] ?? "flat", "mapping.target.mode", ["flat", "mirror"] as const), directories };
}

export function parseLegacyWikiMapping(raw: unknown): LegacyWikiMapping {
  const source = objectAt(raw, "mapping", ["schema", "title", "type", "sensitivity", "occurred_at", "fields", "subjects", "target", "ignore"]);
  if (source["schema"] !== LEGACY_WIKI_MAPPING_SCHEMA) fail("mapping.schema", `must be "${LEGACY_WIKI_MAPPING_SCHEMA}"`);

  const title = source["title"] === undefined
    ? { field: "title" }
    : { field: fieldName(objectAt(source["title"], "mapping.title", ["field"])["field"] ?? "title", "mapping.title.field") };
  const type = parseType(source["type"]);
  const sensitivity = parseSensitivity(source["sensitivity"]);

  const rawOcc = source["occurred_at"];
  const occurredAt = rawOcc === undefined || rawOcc === null ? null : (() => {
    const s = objectAt(rawOcc, "mapping.occurred_at", ["field", "format"]);
    return { field: fieldName(s["field"], "mapping.occurred_at.field"), format: enumValue(s["format"], "mapping.occurred_at.format", TIMESTAMP_FORMATS) };
  })();

  const rawSub = source["subjects"];
  const subjects = rawSub === undefined || rawSub === null ? null : (() => {
    const s = objectAt(rawSub, "mapping.subjects", ["field", "role", "namespace"]);
    const ns = s["namespace"];
    if (typeof ns !== "string" || !NAMESPACE.test(ns)) fail("mapping.subjects.namespace", `must match ${NAMESPACE.toString()}`);
    return { field: fieldName(s["field"], "mapping.subjects.field"), role: enumValue(s["role"], "mapping.subjects.role", SUBJECT_ROLES), namespace: ns };
  })();

  const consumed = new Map<string, string>([
    [title.field, "mapping.title.field"], [type.field, "mapping.type.field"], [sensitivity.field, "mapping.sensitivity.field"],
  ]);
  if (occurredAt !== null) consumed.set(occurredAt.field, "mapping.occurred_at.field");
  if (subjects !== null) consumed.set(subjects.field, "mapping.subjects.field");

  const rawIgnore = source["ignore"];
  if (rawIgnore !== undefined && (!Array.isArray(rawIgnore) || rawIgnore.some((i) => typeof i !== "string"))) {
    fail("mapping.ignore", "must be an array of glob strings");
  }

  return {
    schema: LEGACY_WIKI_MAPPING_SCHEMA,
    title, type, sensitivity, occurred_at: occurredAt,
    fields: parseFields(source["fields"], consumed),
    subjects,
    target: parseTarget(source["target"]),
    ignore: rawIgnore === undefined ? [] : [...(rawIgnore as string[])],
  };
}
