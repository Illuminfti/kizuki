import { markdownCell } from "../legacy/coerce";
import type { SourceFormat } from "./mapping";
import type { RowSkip } from "./rows";

export const LEGACY_EVENTS_REPORT_SCHEMA = "kizuki.legacy-events-report/v1" as const;
export const MAX_REPORTED_SKIPS = 1000;

export interface LegacyEventsReport {
  schema: typeof LEGACY_EVENTS_REPORT_SCHEMA;
  generated_at: string;
  mapping_hash: string;
  format: SourceFormat;
  run: { from_position: string; to_position: string; done: boolean; restarted: "mapping_changed" | "source_shrank" | null };
  counts: { rows: number; events: number; tombstones: number; skipped: number; blobs_dropped: number; kinds: Record<string, number> };
  skipped: RowSkip[];
  columns: { consumed: string[]; metadata: string[] | "rest"; unknown_in_mapping: string[] };
}

export function renderLegacyEventsReport(report: LegacyEventsReport): string {
  const lines = [
    "# Legacy events import report", "",
    `- generated at: ${markdownCell(report.generated_at)}`,
    `- mapping hash: ${markdownCell(report.mapping_hash)}`,
    `- format: ${markdownCell(report.format)}`,
    `- positions: ${report.run.from_position} to ${report.run.to_position}`,
    `- done: ${report.run.done}`,
    `- restarted: ${report.run.restarted ?? "no"}`, "",
    "| measure | count |", "| --- | --- |",
    `| rows | ${report.counts.rows} |`,
    `| events | ${report.counts.events} |`,
    `| tombstones | ${report.counts.tombstones} |`,
    `| skipped | ${report.counts.skipped} |`,
    `| blobs dropped | ${report.counts.blobs_dropped} |`,
    ...Object.entries(report.counts.kinds).map(([kind, count]) => `| kind ${markdownCell(kind)} | ${count} |`),
    "", "## Columns", "",
    `- consumed: ${report.columns.consumed.map(markdownCell).join(", ")}`,
    `- metadata: ${report.columns.metadata === "rest" ? "rest" : report.columns.metadata.map(markdownCell).join(", ")}`,
    `- named in the mapping but absent from the source: ${report.columns.unknown_in_mapping.length === 0 ? "none" : report.columns.unknown_in_mapping.map(markdownCell).join(", ")}`,
    "",
  ];
  if (report.skipped.length > 0) {
    lines.push(
      "## Skipped rows", "", "| position | reason |", "| --- | --- |",
      ...report.skipped.map((s) => `| ${s.position} | ${markdownCell(s.reason)} |`), "",
    );
  }
  return `${lines.join("\n")}\n`;
}
