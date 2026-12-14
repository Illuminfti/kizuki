import { HealthReport, MAX_SYNC_BATCH_BYTES, MAX_SYNC_BATCH_EVENTS, freezeManifest, policyForConnector } from "@kizuki/core";
import type { CaptureEventInput, Connector, Cursor, Manifest, PurgePlan, SecretResolver, SyncBatch } from "@kizuki/core";
import { KizukiError, notSupported } from "../errors";
import { defaultMappingPath, loadMapping } from "../legacy/mapping-file";
import { resolveReportPath, writeReport } from "../legacy/report-file";
import { misconfiguredError, pathHealth, requirePathConfig, utf8Bytes } from "../util";
import { assertFileOutsideVault } from "../vault-boundary";
import { LEGACY_EVENTS_CURSOR_SCHEMA, decodeCursor, emptyTotals } from "./cursor";
import type { LegacyEventsCursor } from "./cursor";
import { LEGACY_EVENTS_FIXTURE, LEGACY_EVENTS_FIXTURE_OBSERVED_AT, fixtureMappingHash, fixtureRows } from "./fixture";
import { LEGACY_EVENTS_CONNECTOR_ID, consumedColumns, kindsOf, parseLegacyEventsMapping } from "./mapping";
import type { LegacyEventsConfig, LegacyEventsMapping, SourceFormat } from "./mapping";
import { LEGACY_EVENTS_REPORT_SCHEMA, MAX_REPORTED_SKIPS, renderLegacyEventsReport } from "./report";
import type { LegacyEventsReport } from "./report";
import { rowToEvent } from "./rows";
import { BATCH_ROWS, openJsonlSource, openSqliteSource } from "./source";
import type { LegacyRowSource } from "./source";

export const LEGACY_EVENTS_AUTH_MODES = Object.freeze(["none"] as const);

function detectFormat(path: string, declared?: SourceFormat): SourceFormat {
  if (declared !== undefined) return declared;
  if (/\.(?:db|sqlite|sqlite3)$/i.test(path)) return "sqlite";
  if (/\.(?:jsonl|ndjson)$/i.test(path)) return "jsonl";
  throw misconfiguredError(LEGACY_EVENTS_CONNECTOR_ID, `config.format is required for ${path}`);
}

export class LegacyEventsConnector implements Connector {
  readonly path: string;
  readonly format: SourceFormat;
  readonly mapping: LegacyEventsMapping;
  readonly mappingHash: string;
  readonly reportPath: string | null;
  #report: LegacyEventsReport | null = null;
  #skipped = 0;

  constructor(config: LegacyEventsConfig) {
    this.path = requirePathConfig(config, LEGACY_EVENTS_CONNECTOR_ID);
    this.format = detectFormat(this.path, config.format);
    const loaded = loadMapping(config.mapping, defaultMappingPath(this.path, "file"), LEGACY_EVENTS_CONNECTOR_ID);
    this.mapping = parseLegacyEventsMapping(loaded.raw, this.format);
    this.mappingHash = loaded.hash;
    this.reportPath = resolveReportPath(config.report, this.path, LEGACY_EVENTS_CONNECTOR_ID);
  }

  manifest(): Manifest {
    const kinds = new Set([...kindsOf(this.mapping), ...kindsOf(LEGACY_EVENTS_FIXTURE.mapping)]);
    return freezeManifest({
      schema: "kizuki.connector/v1", connector_id: LEGACY_EVENTS_CONNECTOR_ID, version: "0.1.0",
      contract_minor: 1, implementation: "@kizuki/connectors", allowed_egress: [],
      cursor_schema: LEGACY_EVENTS_CURSOR_SCHEMA, kinds: [...kinds].sort(),
      capabilities: { backfill: true, sync: true, tombstones: this.mapping.deleted !== null, purge: false, fixture: true },
      required_secrets: [], emits_sensitivity_hint: true,
      ...policyForConnector(LEGACY_EVENTS_CONNECTOR_ID), auth_modes: [...LEGACY_EVENTS_AUTH_MODES],
    });
  }

  async health(): Promise<HealthReport> {
    const base = await pathHealth(this.path, "file");
    if (base.state !== "ok" || this.#skipped === 0) return base;
    return new HealthReport({ state: "degraded", checked_at: base.checked_at, detail: `${this.#skipped} row(s) skipped; see the report` });
  }

  async connect(_resolve: SecretResolver): Promise<void> {}

  async backfill(cursor: Cursor | null): Promise<SyncBatch> {
    const previous = cursor === null ? null : decodeCursor(cursor);
    await assertFileOutsideVault(this.path);
    const source = this.format === "sqlite" ? openSqliteSource(this.path, this.mapping.table as string) : openJsonlSource(this.path);
    try {
      return this.#page(source, previous);
    } finally {
      source.close();
    }
  }

  sync(cursor: Cursor | null): Promise<SyncBatch> { return this.backfill(cursor); }
  async revoke(): Promise<void> {}
  async purgeSource(_subject_id: string): Promise<PurgePlan> { return notSupported(LEGACY_EVENTS_CONNECTOR_ID, "purge"); }

  async fixture(): Promise<CaptureEventInput[]> {
    const opts = { observedAt: LEGACY_EVENTS_FIXTURE_OBSERVED_AT, mappingHash: fixtureMappingHash() };
    return fixtureRows().flatMap((row) => {
      const result = rowToEvent(row, LEGACY_EVENTS_FIXTURE.mapping, opts);
      return "event" in result ? [result.event] : [];
    });
  }

  lastReport(): LegacyEventsReport | null { return this.#report; }

  #page(source: LegacyRowSource, previous: LegacyEventsCursor | null): SyncBatch {
    const missing = this.#unknownColumns(source);
    if (missing.length > 0) {
      throw misconfiguredError(LEGACY_EVENTS_CONNECTOR_ID, `mapping names columns the source does not have: ${missing.join(", ")}`);
    }
    let restarted: LegacyEventsReport["run"]["restarted"] = null;
    let from = previous === null ? 0n : BigInt(previous.position);
    if (previous !== null) {
      if (previous.mapping_hash !== this.mappingHash) {
        restarted = "mapping_changed";
        from = 0n;
      } else if (from > source.size()) {
        restarted = "source_shrank";
        from = 0n;
      }
    }

    const rows = source.read(from, BATCH_ROWS);
    const events: CaptureEventInput[] = [];
    const totals = previous === null || restarted !== null ? emptyTotals(from) : previous.run;
    let encoded = 2;
    let lastConsumed = from;
    let stoppedEarly = false;

    for (const row of rows) {
      const result = rowToEvent(row, this.mapping, { observedAt: new Date().toISOString(), mappingHash: this.mappingHash });
      if (!("skipped" in result)) {
        const extra = utf8Bytes(JSON.stringify(result.event)) + (events.length === 0 ? 0 : 1);
        if (events.length === 0 && encoded + extra > MAX_SYNC_BATCH_BYTES) {
          throw new KizukiError("parse_error", `${LEGACY_EVENTS_CONNECTOR_ID}: event exceeds the capture page bound`);
        }
        if (events.length > 0 && (events.length >= MAX_SYNC_BATCH_EVENTS || encoded + extra > MAX_SYNC_BATCH_BYTES)) {
          stoppedEarly = true;
          break;
        }
        events.push(result.event);
        encoded += extra;
        totals.counts.events += 1;
        const kindCount = Object.hasOwn(totals.counts.kinds, result.event.kind) ? totals.counts.kinds[result.event.kind]! : 0;
        totals.counts.kinds[result.event.kind] = kindCount + 1;
        if (result.event.deleted) totals.counts.tombstones += 1;
        const dropped = result.event.metadata["__blobs"];
        if (Array.isArray(dropped)) totals.counts.blobs_dropped += dropped.length;
      } else {
        totals.counts.skipped += 1;
        if (totals.skipped.length < MAX_REPORTED_SKIPS) totals.skipped.push(result.skipped);
      }
      totals.counts.rows += 1;
      lastConsumed = row.position;
    }

    const done = !stoppedEarly && rows.length < BATCH_ROWS;
    const to = lastConsumed.toString();
    const cursor: LegacyEventsCursor = { schema: LEGACY_EVENTS_CURSOR_SCHEMA, mapping_hash: this.mappingHash, position: to, done, run: totals };
    this.#skipped = totals.counts.skipped;
    this.#report = {
      schema: LEGACY_EVENTS_REPORT_SCHEMA, generated_at: new Date().toISOString(), mapping_hash: this.mappingHash,
      format: this.format, run: { from_position: totals.from_position, to_position: to, done, restarted },
      counts: totals.counts, skipped: totals.skipped,
      columns: { consumed: [...consumedColumns(this.mapping)].sort(), metadata: this.mapping.metadata.columns, unknown_in_mapping: missing },
    };
    if (this.reportPath !== null) {
      const report = this.#report;
      writeReport({ path: this.reportPath, source: this.path, connectorId: LEGACY_EVENTS_CONNECTOR_ID }, report, () => renderLegacyEventsReport(report));
    }
    return { events, cursor: JSON.stringify(cursor), has_more: !done };
  }

  #unknownColumns(source: LegacyRowSource): string[] {
    if (source.columns === null) return [];
    const present = new Set(source.columns);
    const named = new Set(consumedColumns(this.mapping));
    if (this.mapping.metadata.columns !== "rest") for (const col of this.mapping.metadata.columns) named.add(col);
    return [...named].filter((col) => !present.has(col)).sort();
  }
}

export function createLegacyEventsConnector(config: LegacyEventsConfig): LegacyEventsConnector {
  return new LegacyEventsConnector(config);
}

export { IDENTIFIER, KIND, LEGACY_EVENTS_CONNECTOR_ID, LEGACY_EVENTS_MAPPING_SCHEMA, consumedColumns, kindsOf, parseLegacyEventsMapping } from "./mapping";
export type { LegacyEventsConfig, LegacyEventsMapping, SourceFormat } from "./mapping";
export { LEGACY_EVENTS_FIXTURE, fixtureRows } from "./fixture";
export { LEGACY_EVENTS_REPORT_SCHEMA, renderLegacyEventsReport } from "./report";
export type { LegacyEventsReport } from "./report";
export { rowToEvent } from "./rows";
export type { RowSkip, RowSkipReason } from "./rows";
export { BATCH_ROWS, openJsonlSource, openSqliteSource } from "./source";
export { LEGACY_EVENTS_CURSOR_SCHEMA } from "./cursor";
export type { LegacyRow, LegacyRowSource } from "./source";
