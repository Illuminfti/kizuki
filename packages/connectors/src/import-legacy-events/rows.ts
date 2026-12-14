import { PAGE_CANDIDATE_KEY } from "@kizuki/core";
import type { CaptureEventInput, PageSensitivity, SubjectRef } from "@kizuki/core";
import { mappedValue, parseLegacyTimestamp, sanitizeLine, subjectId, truncateCodePoints } from "../legacy/coerce";
import { isCredentialName } from "../legacy/credentials";
import { LEGACY_DEFAULT_SENSITIVITY, atLegacyFloor } from "../legacy/sensitivity";
import { sha256Hex } from "../source-id";
import { LEGACY_EVENTS_CONNECTOR_ID, ROWID_ALIAS, consumedColumns } from "./mapping";
import type { LegacyEventsMapping } from "./mapping";
import type { LegacyRow } from "./source";

export const MAX_TEXT_LENGTH = 262_144;
const MAX_SOURCE_RECORD_ID = 512;
const MAX_METADATA_STRING = 16_384;
const MAX_SUBJECTS = 200;

export type RowSkipReason =
  | "malformed_json" | "not_an_object" | "line_too_long"
  | "source_record_id_missing" | "occurred_at_invalid" | "observed_at_invalid" | "kind_unmapped";

export interface RowSkip { position: string; reason: RowSkipReason; }
export type RowResult = { event: CaptureEventInput } | { skipped: RowSkip };
export interface RowOptions { observedAt: string; mappingHash: string; }

const RESERVED_METADATA: ReadonlySet<string> = new Set([
  ROWID_ALIAS, PAGE_CANDIDATE_KEY, "mapping_hash", "legacy_deleted", "text_truncated",
  "__blobs", "__truncated", "__credential_columns", "__reserved_columns", "__source_record_id_hashed", "__proto__",
]);

function scalarText(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return typeof value === "bigint" ? value.toString() : null;
}

function recordId(raw: unknown): { id: string; hashed: boolean } | null {
  const text = scalarText(raw);
  if (text === null || text.length === 0) return null;
  return text.length <= MAX_SOURCE_RECORD_ID ? { id: text, hashed: false } : { id: sha256Hex(text), hashed: true };
}

function rowKind(values: Record<string, unknown>, mapping: LegacyEventsMapping): string | null {
  if ("const" in mapping.kind) return mapping.kind.const;
  const raw = scalarText(values[mapping.kind.column]);
  return raw === null ? mapping.kind.default : (mappedValue(mapping.kind.values, raw) ?? mapping.kind.default);
}

function rowText(values: Record<string, unknown>, mapping: LegacyEventsMapping): string {
  if ("column" in mapping.text) return scalarText(values[mapping.text.column]) ?? "";
  return mapping.text.columns.map((c) => scalarText(values[c])).filter((p): p is string => p !== null && p.length > 0).join(mapping.text.join);
}

function subjectValues(raw: unknown, split: string | null): string[] {
  if (Array.isArray(raw)) return raw.filter((item): item is string => typeof item === "string");
  const text = scalarText(raw);
  if (text === null) return [];
  if (text.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === "string");
    } catch { /* Fall through to split rule. */ }
  }
  return split === null ? [text] : text.split(split);
}

function rowSubjects(values: Record<string, unknown>, mapping: LegacyEventsMapping): SubjectRef[] {
  const subjects: SubjectRef[] = [];
  const seen = new Set<string>();
  for (const rule of mapping.subjects) {
    for (const value of subjectValues(values[rule.column], rule.split)) {
      if (subjects.length >= MAX_SUBJECTS) return subjects;
      const id = subjectId(rule.namespace, value);
      if (id === null) continue;
      const key = `${id}\u0000${rule.role}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const display = sanitizeLine(value, 120);
      const local = id.slice(id.indexOf(":") + 1);
      subjects.push({ subject_id: id, role: rule.role, ...(display === local ? {} : { display_name: display }) });
    }
  }
  return subjects;
}

function rowHint(values: Record<string, unknown>, mapping: LegacyEventsMapping): PageSensitivity {
  const rule = mapping.sensitivity_hint;
  let mapped: PageSensitivity | null = null;
  if (rule !== null) {
    if ("const" in rule) mapped = rule.const;
    else {
      const raw = scalarText(values[rule.column]);
      mapped = raw === null ? null : (mappedValue(rule.values, raw) ?? null);
    }
  }
  return atLegacyFloor(mapped ?? LEGACY_DEFAULT_SENSITIVITY);
}

function isDeleted(values: Record<string, unknown>, mapping: LegacyEventsMapping): boolean {
  if (mapping.deleted === null) return false;
  const value = values[mapping.deleted.column];
  return value !== undefined && value !== null && mapping.deleted.true_values.some((c) => c === value || String(c) === String(value));
}

function rowMetadata(values: Record<string, unknown>, mapping: LegacyEventsMapping) {
  const columns: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const blobs: string[] = [];
  const truncated: string[] = [];
  const credentials: string[] = [];
  const reserved: string[] = [];
  const consumed = consumedColumns(mapping);
  const wanted = mapping.metadata.columns === "rest" ? Object.keys(values).filter((c) => !consumed.has(c)) : mapping.metadata.columns;
  for (const col of wanted) {
    if (RESERVED_METADATA.has(col)) {
      if (!reserved.includes(col)) reserved.push(col);
      continue;
    }
    if (isCredentialName(col)) {
      if (!credentials.includes(col)) credentials.push(col);
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(values, col)) continue;
    const value = values[col];
    if (value === null || value === undefined) continue;
    if (value instanceof Uint8Array) {
      blobs.push(col);
      continue;
    }
    if (typeof value === "string" && value.length > MAX_METADATA_STRING) {
      columns[col] = value.slice(0, MAX_METADATA_STRING);
      truncated.push(col);
      continue;
    }
    columns[col] = value;
  }
  return { columns, blobs, truncated, credentials, reserved };
}

export function rowToEvent(row: LegacyRow, mapping: LegacyEventsMapping, opts: RowOptions): RowResult {
  const pos = row.position.toString();
  const skip = (reason: RowSkipReason): RowResult => ({ skipped: { position: pos, reason } });
  if (row.values === null) return skip(row.problem ?? "not_an_object");
  const values = row.values;
  const id = recordId(values[mapping.source_record_id.column]);
  if (id === null) return skip("source_record_id_missing");
  const kind = rowKind(values, mapping);
  if (kind === null) return skip("kind_unmapped");
  const occurredAt = parseLegacyTimestamp(values[mapping.occurred_at.column], mapping.occurred_at.format);
  if (occurredAt === null) return skip("occurred_at_invalid");
  let observedAt = opts.observedAt;
  if (mapping.observed_at !== null) {
    const mapped = parseLegacyTimestamp(values[mapping.observed_at.column], mapping.observed_at.format);
    if (mapped === null) return skip("observed_at_invalid");
    observedAt = mapped;
  }

  const base = {
    schema: "kizuki.event/v1", connector_id: LEGACY_EVENTS_CONNECTOR_ID,
    source_record_id: id.id, kind, occurred_at: occurredAt, observed_at: observedAt,
  } as const;

  if (isDeleted(values, mapping)) {
    return {
      event: {
        ...base, text: "", subjects: [], deleted: true, attachments: [],
        metadata: { legacy_deleted: true, mapping_hash: opts.mappingHash, ...(id.hashed ? { __source_record_id_hashed: true } : {}) },
      },
    };
  }

  const text = truncateCodePoints(rowText(values, mapping), MAX_TEXT_LENGTH);
  const source = rowMetadata(values, mapping);
  return {
    event: {
      ...base, text: text.value, subjects: rowSubjects(values, mapping),
      sensitivity_hint: rowHint(values, mapping), deleted: false, attachments: [],
      metadata: {
        ...source.columns,
        mapping_hash: opts.mappingHash,
        ...(source.blobs.length > 0 ? { __blobs: source.blobs } : {}),
        ...(source.truncated.length > 0 ? { __truncated: source.truncated } : {}),
        ...(source.credentials.length > 0 ? { __credential_columns: source.credentials } : {}),
        ...(source.reserved.length > 0 ? { __reserved_columns: source.reserved } : {}),
        ...(text.truncated ? { text_truncated: true } : {}),
        ...(id.hashed ? { __source_record_id_hashed: true } : {}),
      },
    },
  };
}
