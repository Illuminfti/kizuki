import {
  ENTITY_PAGE_TYPES, MAX_PROPOSAL_BODY_CHARS, PAGE_CANDIDATE_KEY,
  PAGE_CANDIDATE_SCHEMA, PAGE_SENSITIVITIES, isPlainObject, validatePageCandidate,
} from "@kizuki/core";
import type { CaptureEventInput, FrontmatterValue, PageSensitivity, PageType } from "@kizuki/core";
import { mappedValue, parseLegacyTimestamp, rfc3339From, sanitizeLine, truncateCodePoints } from "../legacy/coerce";
import { withoutCredentials } from "../legacy/credentials";
import { atLegacyFloor } from "../legacy/sensitivity";
import { sha256Hex } from "../source-id";
import { compareStrings } from "../util";
import { jsonSafeFrontmatter, newTargetIndex, planFields, planSubjects, planTarget, planTitle, vocabulary } from "./decide";
import type { TargetIndex } from "./decide";
import { parseLegacyFrontmatter } from "./frontmatter";
import { LEGACY_WIKI_CONNECTOR_ID } from "./mapping";
import type { LegacyWikiMapping } from "./mapping";
import { LEGACY_WIKI_REPORT_SCHEMA, emptyCounts, skippedPage, tally } from "./report";
import type { LegacyWikiPageReport, LegacyWikiReport } from "./report";
import type { ScanResult } from "./scan";

export const MAX_TEXT_LENGTH = 262_144;
const MAX_VOCABULARY = 64;

export interface PlanOptions {
  observedAt: string;
  mappingHash: string;
  pinned?: Record<string, string>;
  movedFrom?: Record<string, string>;
}

function planDigest(event: CaptureEventInput): string {
  const { mapping_hash: _m, plan_sha256: _p, revision_epoch: _e, moved_from: _mv, ...decided } = event.metadata;
  const migration = event.metadata["migration"];
  const fromField = isPlainObject(migration) && migration["occurred_at"] === "field";
  return sha256Hex(JSON.stringify([
    event.source_record_id, event.kind, event.text, event.subjects,
    event.sensitivity_hint ?? null, fromField ? event.occurred_at : null, decided,
  ]));
}

function planPage(
  file: ScanResult["files"][number],
  mapping: LegacyWikiMapping,
  opts: PlanOptions,
  targets: TargetIndex,
): { report: LegacyWikiPageReport; event: CaptureEventInput | null } {
  const pinned = opts.pinned?.[file.relpath];
  const relpath = sanitizeLine(file.relpath, 200);
  const parsed = parseLegacyFrontmatter(file.content);
  const { data, redacted } = withoutCredentials(parsed.data);
  const notes: string[] = [];

  const slots = new Map<string, string>([
    [mapping.title.field, "title"],
    [mapping.type.field, "type"],
    [mapping.sensitivity.field, "sensitivity"],
  ]);
  if (mapping.occurred_at !== null) slots.set(mapping.occurred_at.field, "occurred_at");
  if (mapping.subjects !== null) slots.set(mapping.subjects.field, "subjects");

  const rawType = vocabulary(data[mapping.type.field]);
  const unusableType = !rawType.ok && rawType.reason === "unusable";
  const legacyType = rawType.ok ? rawType.value : null;
  let type: PageType | null = mapping.type.default;
  let typeDecision: LegacyWikiPageReport["type"]["decision"] = "defaulted";
  let confidence = 0.75;
  if (legacyType !== null) {
    if (Object.prototype.hasOwnProperty.call(mapping.type.values, legacyType)) {
      type = mapping.type.values[legacyType] ?? null;
      typeDecision = type === null ? "excluded" : "mapped";
      confidence = 1;
    } else {
      typeDecision = "unmapped_value";
      confidence = 0.5;
    }
  }

  const title = planTitle(data, mapping, relpath, parsed.body);

  const rawSensitivity = vocabulary(data[mapping.sensitivity.field]);
  const unusableSensitivity = !rawSensitivity.ok && rawSensitivity.reason === "unusable";
  const legacySensitivity = rawSensitivity.ok ? rawSensitivity.value : null;
  const read = legacySensitivity === null ? null
    : (mappedValue(mapping.sensitivity.values, legacySensitivity) ??
      ((PAGE_SENSITIVITIES as readonly string[]).includes(legacySensitivity) ? (legacySensitivity as PageSensitivity) : null));
  const sensitivityDecision: LegacyWikiPageReport["sensitivity"]["decision"] =
    read !== null ? "labeled"
    : legacySensitivity !== null ? "unmapped_value"
    : parsed.status === "unparsed" || unusableSensitivity ? "unreadable"
    : "unlabeled";
  const resolved: PageSensitivity = read ?? (sensitivityDecision === "unlabeled" ? mapping.sensitivity.default : "private");
  const label = atLegacyFloor(resolved);
  if (label !== resolved) notes.push("sensitivity: raised_to_floor");

  const occurredAt = mapping.occurred_at === null ? null : parseLegacyTimestamp(data[mapping.occurred_at.field], mapping.occurred_at.format);
  const mtime = rfc3339From(new Date(file.mtimeMs));
  if (occurredAt === null && mtime === null) notes.push("occurred_at: unusable_mtime");
  const revisedAt = pinned !== undefined
    ? new Date(Math.min(Date.parse(mtime ?? opts.observedAt), Date.parse(opts.observedAt))).toISOString()
    : null;
  const occurredSource: LegacyWikiPageReport["occurred_at"] =
    revisedAt !== null ? (mtime === null ? "observed" : "mtime") : occurredAt !== null ? "field" : mtime !== null ? "mtime" : "observed";
  const occurred = revisedAt ?? occurredAt ?? mtime ?? opts.observedAt;

  const subjects = planSubjects(data, mapping);
  const fields = planFields(data, mapping, slots);
  for (const key of redacted) fields.reports.push({ key: sanitizeLine(key, 120), outcome: "dropped", note: "credential" });
  if (unusableType) fields.reports.push({ key: sanitizeLine(mapping.type.field, 120), outcome: "dropped", to: "type", note: "unusable" });
  if (unusableSensitivity) fields.reports.push({ key: sanitizeLine(mapping.sensitivity.field, 120), outcome: "dropped", to: "sensitivity", note: "unusable" });

  const base: LegacyWikiPageReport = {
    relpath, outcome: "imported", target: null, kind: null,
    frontmatter: { status: parsed.status, problems: parsed.problems },
    type: { legacy: legacyType === null ? null : sanitizeLine(legacyType, MAX_VOCABULARY), mapped: type, decision: typeDecision },
    title: { source: title.source },
    sensitivity: { legacy: legacySensitivity === null ? null : sanitizeLine(legacySensitivity, MAX_VOCABULARY), label, decision: sensitivityDecision },
    occurred_at: occurredSource, subjects: subjects.length, fields: fields.reports, notes,
  };

  if (type === null) return { report: { ...base, outcome: "skipped", skip_reason: "type_excluded" }, event: null };

  const target = planTarget(relpath, type, mapping, targets, notes, pinned);
  const { value: text, truncated } = truncateCodePoints(parsed.body, MAX_TEXT_LENGTH);
  if (truncated) notes.push("text_truncated");

  const extensions: Record<string, FrontmatterValue> = {
    ...fields.extensions,
    "x-legacy-path": relpath,
    "x-legacy-title-source": title.source,
    ...(legacyType !== null ? { "x-legacy-type": sanitizeLine(legacyType, MAX_VOCABULARY) } : {}),
    ...(read !== null ? { "x-legacy-sensitivity": read } : {}),
  };

  const candidate = { schema: PAGE_CANDIDATE_SCHEMA, type, title: title.title, target, extensions, confidence };
  const checked = validatePageCandidate({ [PAGE_CANDIDATE_KEY]: candidate });
  const usable = checked !== null && checked.ok;
  if (!usable) notes.push("candidate_rejected");
  const bodyTruncated = usable && text.length > MAX_PROPOSAL_BODY_CHARS;
  if (bodyTruncated) notes.push("body_truncated");

  const report: LegacyWikiPageReport = {
    ...base,
    target: usable ? target : null,
    kind: !usable ? null : (ENTITY_PAGE_TYPES as readonly string[]).includes(type) ? "entity" : "claim",
    notes,
  };
  const { relpath: _relpath, ...migration } = report;
  const frontmatter = jsonSafeFrontmatter(data);

  const event: CaptureEventInput = {
    schema: "kizuki.event/v1", connector_id: LEGACY_WIKI_CONNECTOR_ID,
    source_record_id: file.relpath, kind: "page",
    occurred_at: occurred, observed_at: opts.observedAt,
    text, subjects, sensitivity_hint: label, deleted: false, attachments: [],
    metadata: {
      relpath, size: file.size, sha256: sha256Hex(file.content),
      mapping_hash: opts.mappingHash, frontmatter_status: parsed.status,
      ...("frontmatter" in frontmatter ? { frontmatter: frontmatter.frontmatter } : { frontmatter_omitted: frontmatter.omitted }),
      ...(truncated ? { text_truncated: true } : {}),
      ...(bodyTruncated ? { body_truncated: true } : {}),
      ...(usable ? { [PAGE_CANDIDATE_KEY]: candidate } : {}),
      ...(opts.movedFrom?.[file.relpath] === undefined ? {} : { moved_from: opts.movedFrom[file.relpath] }),
      migration,
    },
  };
  return { report, event: { ...event, metadata: { ...event.metadata, plan_sha256: planDigest(event) } } };
}

export function planLegacyWiki(
  scan: ScanResult,
  mapping: LegacyWikiMapping,
  opts: PlanOptions,
): { events: CaptureEventInput[]; report: LegacyWikiReport } {
  const events: CaptureEventInput[] = [];
  const pages: LegacyWikiPageReport[] = [];
  const targets = newTargetIndex(Object.values(opts.pinned ?? {}));
  for (const file of [...scan.files].sort((a, b) => compareStrings(a.relpath, b.relpath))) {
    const draft = planPage(file, mapping, opts, targets);
    pages.push(draft.report);
    if (draft.event !== null) events.push(draft.event);
  }
  for (const entry of scan.skipped) pages.push(skippedPage(entry));
  pages.sort((a, b) => compareStrings(a.relpath, b.relpath));
  const counts = emptyCounts();
  for (const page of pages) tally(counts, page);
  counts.scan_truncated = scan.truncated;
  return {
    events,
    report: { schema: LEGACY_WIKI_REPORT_SCHEMA, generated_at: opts.observedAt, mapping_hash: opts.mappingHash, counts, pages, notes: [] },
  };
}
