import { PAGE_TYPES } from "@kizuki/core";
import type { PageSensitivity, PageType } from "@kizuki/core";
import { markdownCell, sanitizeLine } from "../legacy/coerce";
import type { ScanResult, SkipReason } from "./scan";

export const LEGACY_WIKI_REPORT_SCHEMA = "kizuki.legacy-wiki-report/v1" as const;

export type FieldOutcome = "mapped" | "renamed" | "kept" | "coerced" | "dropped";
export type FieldNote =
  | "array_stringified" | "credential" | "json_stringified" | "truncated"
  | "by_mapping" | "name_conflict" | "unnameable" | "over_limit"
  | "null" | "empty_array" | "unrepresentable" | "unusable";

export interface LegacyWikiFieldReport { key: string; outcome: FieldOutcome; to?: string; note?: FieldNote; }

export interface LegacyWikiPageReport {
  relpath: string;
  outcome: "imported" | "skipped";
  skip_reason?: "type_excluded" | SkipReason;
  target: string | null;
  kind: "entity" | "claim" | null;
  frontmatter: { status: "parsed" | "absent" | "unparsed"; problems: string[] };
  type: { legacy: string | null; mapped: PageType | null; decision: "mapped" | "defaulted" | "unmapped_value" | "excluded" };
  title: { source: "field" | "heading" | "filename" };
  sensitivity: { legacy: string | null; label: PageSensitivity | null; decision: "labeled" | "unlabeled" | "unmapped_value" | "unreadable" };
  occurred_at: "field" | "mtime" | "observed";
  subjects: number;
  fields: LegacyWikiFieldReport[];
  notes: string[];
}

export interface LegacyWikiCounts {
  files: number;
  imported: number;
  skipped: number;
  labeled: number;
  unlabeled: number;
  unmapped_sensitivity: number;
  unreadable_sensitivity: number;
  sensitivity_raised: number;
  types: Record<PageType, number>;
  type_defaulted: number;
  type_unmapped: number;
  fields_renamed: number;
  fields_dropped: number;
  fields_coerced: number;
  frontmatter_unparsed: number;
  scan_truncated: boolean;
}

export interface LegacyWikiReport {
  schema: typeof LEGACY_WIKI_REPORT_SCHEMA;
  generated_at: string;
  mapping_hash: string;
  counts: LegacyWikiCounts;
  pages: LegacyWikiPageReport[];
  notes: string[];
}

export function emptyCounts(): LegacyWikiCounts {
  const types = {} as Record<PageType, number>;
  for (const type of PAGE_TYPES) types[type] = 0;
  return {
    files: 0, imported: 0, skipped: 0, labeled: 0, unlabeled: 0,
    unmapped_sensitivity: 0, unreadable_sensitivity: 0, sensitivity_raised: 0,
    types, type_defaulted: 0, type_unmapped: 0,
    fields_renamed: 0, fields_dropped: 0, fields_coerced: 0,
    frontmatter_unparsed: 0, scan_truncated: false,
  };
}

export function tally(counts: LegacyWikiCounts, page: LegacyWikiPageReport): void {
  counts.files += 1;
  if (page.outcome === "skipped") {
    counts.skipped += 1;
    return;
  }
  counts.imported += 1;
  if (page.type.mapped !== null) counts.types[page.type.mapped] += 1;
  if (page.sensitivity.decision === "labeled") counts.labeled += 1;
  else if (page.sensitivity.decision === "unlabeled") counts.unlabeled += 1;
  else if (page.sensitivity.decision === "unmapped_value") counts.unmapped_sensitivity += 1;
  else if (page.sensitivity.decision === "unreadable") counts.unreadable_sensitivity += 1;
  if (page.notes.includes("sensitivity: raised_to_floor")) counts.sensitivity_raised += 1;
  if (page.type.decision === "defaulted") counts.type_defaulted += 1;
  else if (page.type.decision === "unmapped_value") counts.type_unmapped += 1;
  if (page.frontmatter.status === "unparsed") counts.frontmatter_unparsed += 1;
  for (const field of page.fields) {
    if (field.outcome === "renamed") counts.fields_renamed += 1;
    else if (field.outcome === "coerced") counts.fields_coerced += 1;
    else if (field.outcome === "dropped") counts.fields_dropped += 1;
  }
}

export function skippedPage(entry: ScanResult["skipped"][number]): LegacyWikiPageReport {
  return {
    relpath: sanitizeLine(entry.relpath, 200), outcome: "skipped", skip_reason: entry.reason,
    target: null, kind: null, frontmatter: { status: "absent", problems: [] },
    type: { legacy: null, mapped: null, decision: "excluded" }, title: { source: "filename" },
    sensitivity: { legacy: null, label: null, decision: "unlabeled" },
    occurred_at: "mtime", subjects: 0, fields: [], notes: [],
  };
}

function countsTable(c: LegacyWikiCounts): string[] {
  const rows: [string, string][] = [
    ["files", String(c.files)], ["imported", String(c.imported)], ["skipped", String(c.skipped)],
    ["labeled", String(c.labeled)], ["unlabeled", String(c.unlabeled)],
    ["unmapped sensitivity", String(c.unmapped_sensitivity)], ["unreadable sensitivity", String(c.unreadable_sensitivity)],
    ["sensitivity raised to floor", String(c.sensitivity_raised)],
    ["type defaulted", String(c.type_defaulted)], ["type unmapped", String(c.type_unmapped)],
    ["fields renamed", String(c.fields_renamed)], ["fields coerced", String(c.fields_coerced)], ["fields dropped", String(c.fields_dropped)],
    ["frontmatter unparsed", String(c.frontmatter_unparsed)], ["scan truncated", String(c.scan_truncated)],
    ...Object.entries(c.types).filter(([, n]) => n > 0).map(([type, n]): [string, string] => [`type ${type}`, String(n)]),
  ];
  return ["| measure | count |", "| --- | --- |", ...rows.map(([k, v]) => `| ${markdownCell(k)} | ${markdownCell(v)} |`)];
}

function pageSection(p: LegacyWikiPageReport): string[] {
  const lines = [
    `## ${markdownCell(p.relpath)}`, "",
    `- outcome: ${markdownCell(p.outcome)}${p.skip_reason === undefined ? "" : ` (${markdownCell(p.skip_reason)})`}`,
    `- target: ${p.target === null ? "none" : markdownCell(p.target)}`,
    `- kind: ${p.kind === null ? "none" : markdownCell(p.kind)}`,
    `- type: ${p.type.mapped ?? "none"} (${markdownCell(p.type.decision)}${p.type.legacy === null ? "" : `, legacy ${markdownCell(p.type.legacy)}`})`,
    `- sensitivity: ${p.sensitivity.label ?? "unlabeled"} (${markdownCell(p.sensitivity.decision)}${p.sensitivity.legacy === null ? "" : `, legacy ${markdownCell(p.sensitivity.legacy)}`})`,
    `- title from: ${markdownCell(p.title.source)}`,
    `- occurred_at from: ${markdownCell(p.occurred_at)}`,
    `- subjects: ${p.subjects}`,
    `- frontmatter: ${markdownCell(p.frontmatter.status)}`,
    ...p.frontmatter.problems.map((prob) => `- frontmatter problem: ${markdownCell(prob)}`),
    ...p.notes.map((note) => `- note: ${markdownCell(note)}`),
  ];
  if (p.fields.length > 0) {
    lines.push(
      "", "| legacy field | outcome | to | note |", "| --- | --- | --- | --- |",
      ...p.fields.map((f) => `| ${markdownCell(f.key)} | ${markdownCell(f.outcome)} | ${markdownCell(f.to ?? "")} | ${markdownCell(f.note ?? "")} |`),
    );
  }
  lines.push("");
  return lines;
}

export function renderLegacyWikiReport(report: LegacyWikiReport): string {
  return `${[
    "# Legacy wiki import report", "",
    `- generated at: ${markdownCell(report.generated_at)}`,
    `- mapping hash: ${markdownCell(report.mapping_hash)}`,
    ...report.notes.map((note) => `- note: ${markdownCell(note)}`), "",
    ...countsTable(report.counts), "",
    ...report.pages.flatMap(pageSection),
  ].join("\n")}\n`;
}
