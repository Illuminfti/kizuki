import { realpath, stat } from "node:fs/promises";
import {
  HealthReport, MAX_CURSOR_BYTES, MAX_SYNC_BATCH_EVENTS, PAGE_CANDIDATE_KEY,
  freezeManifest, isPlainObject, massWithdrawalDetail, massWithdrawalHeld,
  policyForConnector, targetProblem,
} from "@kizuki/core";
import type { CaptureEventInput, Connector, Cursor, Manifest, PurgePlan, SecretResolver, SyncBatch } from "@kizuki/core";
import { KizukiError, notSupported } from "../errors";
import { defaultMappingPath, loadMapping } from "../legacy/mapping-file";
import { resolveReportPath, writeReport } from "../legacy/report-file";
import { EpochReader, pairMoves } from "../mirror";
import type { RecordHistoryReader } from "../mirror";
import { wikiCoverage } from "../source-coverage";
import { sha256Hex } from "../source-id";
import {
  compareStrings, misconfiguredError, parseJsonObjectCursor, pathHealth,
  requirePathConfig, takeSyncPage, utf8Bytes,
} from "../util";
import { LEGACY_WIKI_FIXTURE, LEGACY_WIKI_FIXTURE_OBSERVED_AT, fixtureMappingHash, fixtureScan } from "./fixture";
import { LEGACY_WIKI_CONNECTOR_ID, parseLegacyWikiMapping } from "./mapping";
import type { LegacyWikiConfig, LegacyWikiMapping } from "./mapping";
import { planLegacyWiki } from "./plan";
import { renderLegacyWikiReport } from "./report";
import type { LegacyWikiReport } from "./report";
import { scanLegacyWiki } from "./scan";
import type { ScanResult } from "./scan";

export const LEGACY_WIKI_CURSOR_SCHEMA = "kizuki.legacy-wiki-cursor/v1" as const;
export const LEGACY_WIKI_AUTH_MODES = Object.freeze(["none"] as const);

const MANIFEST: Manifest = freezeManifest({
  schema: "kizuki.connector/v1", connector_id: LEGACY_WIKI_CONNECTOR_ID, version: "0.1.0",
  contract_minor: 1, implementation: "@kizuki/connectors", allowed_egress: [],
  cursor_schema: LEGACY_WIKI_CURSOR_SCHEMA, kinds: ["page"],
  capabilities: { backfill: true, sync: true, sync_covers_backfill: true, tombstones: true, purge: false, fixture: true, page_candidates: true },
  required_secrets: [], emits_sensitivity_hint: true,
  ...policyForConnector(LEGACY_WIKI_CONNECTOR_ID), auth_modes: [...LEGACY_WIKI_AUTH_MODES],
});

export interface LegacyWikiIdentity { hash: string; target: string; plan?: string; }

export interface LegacyWikiDeps {
  committedFiles?: () =>
    | ReadonlyArray<readonly [string, LegacyWikiIdentity]>
    | Promise<ReadonlyArray<readonly [string, LegacyWikiIdentity]>>;
  recordHistory?: RecordHistoryReader;
  confirmWithdrawals?: number;
}

interface LegacyWikiCursor {
  schema: typeof LEGACY_WIKI_CURSOR_SCHEMA;
  mapping_hash: string;
  after: string | null;
  exhausted: boolean;
  files: Record<string, LegacyWikiIdentity>;
}

export type Withdrawal = { relpath: string; reason: "absent" | "excluded" };
export interface SnapshotReconciliation { withdrawn: Withdrawal[]; carried: string[]; }

function targetOf(event: CaptureEventInput): string | null {
  const candidate = event.metadata[PAGE_CANDIDATE_KEY];
  return isPlainObject(candidate) && typeof candidate["target"] === "string" ? candidate["target"] : null;
}

function encodeCursor(
  mappingHash: string,
  files: Record<string, LegacyWikiIdentity>,
  after: string | null,
  exhausted: boolean,
): Cursor {
  const sorted: Record<string, LegacyWikiIdentity> = {};
  for (const relpath of Object.keys(files).sort(compareStrings)) {
    const entry = files[relpath];
    if (entry !== undefined) sorted[relpath] = entry;
  }
  const body = { schema: LEGACY_WIKI_CURSOR_SCHEMA, mapping_hash: mappingHash, after, exhausted, files: sorted };
  const withFiles = JSON.stringify(body);
  if (utf8Bytes(withFiles) <= MAX_CURSOR_BYTES) return withFiles;
  const { files: _files, ...compact } = body;
  return JSON.stringify(compact);
}

const takeWikiPage = (events: readonly CaptureEventInput[]) => {
  const { page, next } = takeSyncPage(events, { singleEventError: `${LEGACY_WIKI_CONNECTOR_ID}: event exceeds the capture page bound` });
  return { page, rest: events.slice(next) };
};

export function reconcileSnapshot(
  previous: Record<string, LegacyWikiIdentity>,
  scan: ScanResult,
  emitted: ReadonlySet<string>,
): SnapshotReconciliation {
  const present = new Set<string>(scan.files.map((f) => f.relpath));
  const unreadable = new Set<string>();
  const unentered: string[] = [];
  const excludedTrees: string[] = [];
  for (const entry of scan.skipped) {
    if (entry.reason === "ignored") {
      if (entry.kind === "directory") excludedTrees.push(`${entry.relpath}/`);
      else present.add(entry.relpath);
    } else if (entry.kind === "directory") {
      unentered.push(`${entry.relpath}/`);
    } else {
      unreadable.add(entry.relpath);
    }
  }
  const beneath = (relpath: string, prefixes: string[]): boolean => prefixes.some((p) => relpath.startsWith(p));
  const withdrawn: Withdrawal[] = [];
  const carried: string[] = [];
  for (const relpath of Object.keys(previous).sort(compareStrings)) {
    if (emitted.has(relpath)) continue;
    if (scan.truncated || unreadable.has(relpath) || beneath(relpath, unentered)) {
      carried.push(relpath);
      continue;
    }
    withdrawn.push({ relpath, reason: present.has(relpath) || beneath(relpath, excludedTrees) ? "excluded" : "absent" });
  }
  return { withdrawn, carried };
}

function isLegacyWikiIdentity(raw: unknown): raw is LegacyWikiIdentity {
  return (
    isPlainObject(raw) &&
    typeof raw["hash"] === "string" &&
    typeof raw["target"] === "string" &&
    targetProblem(raw["target"]) === null &&
    (raw["plan"] === undefined || typeof raw["plan"] === "string")
  );
}

function decodeCursor(cursor: Cursor): LegacyWikiCursor {
  const parsed = parseJsonObjectCursor(cursor, LEGACY_WIKI_CONNECTOR_ID);
  const bad = () => { throw new KizukiError("parse_error", `${LEGACY_WIKI_CONNECTOR_ID}: malformed cursor`); };
  if (parsed["schema"] !== LEGACY_WIKI_CURSOR_SCHEMA || typeof parsed["mapping_hash"] !== "string") bad();
  const hasFiles = Object.hasOwn(parsed, "files");
  const filesRaw = parsed["files"];
  if (hasFiles && (!isPlainObject(filesRaw) || !Object.values(filesRaw).every(isLegacyWikiIdentity))) bad();
  const hasAfter = Object.hasOwn(parsed, "after");
  const afterRaw = parsed["after"];
  if (hasAfter && afterRaw !== null && typeof afterRaw !== "string") bad();
  const hasExhausted = Object.hasOwn(parsed, "exhausted");
  const exhaustedRaw = parsed["exhausted"];
  if (hasExhausted && typeof exhaustedRaw !== "boolean") bad();
  return {
    schema: LEGACY_WIKI_CURSOR_SCHEMA,
    mapping_hash: parsed["mapping_hash"] as string,
    after: typeof afterRaw === "string" ? afterRaw : null,
    exhausted: hasExhausted ? exhaustedRaw === true : !hasAfter,
    files: hasFiles ? (filesRaw as Record<string, LegacyWikiIdentity>) : {},
  };
}

function tombstone(withdrawal: Withdrawal, observedAt: string): CaptureEventInput {
  return {
    schema: "kizuki.event/v1", connector_id: LEGACY_WIKI_CONNECTOR_ID,
    source_record_id: withdrawal.relpath, kind: "page",
    occurred_at: observedAt, observed_at: observedAt, text: "",
    subjects: [], deleted: true, attachments: [],
    metadata: { relpath: withdrawal.relpath, ...(withdrawal.reason === "excluded" ? { excluded_by_mapping: true } : {}) },
  };
}

export class LegacyWikiConnector implements Connector {
  readonly path: string;
  readonly mapping: LegacyWikiMapping;
  readonly mappingHash: string;
  readonly reportPath: string | null;
  readonly #committedFiles: LegacyWikiDeps["committedFiles"];
  readonly #recordHistory: LegacyWikiDeps["recordHistory"];
  readonly #confirmedWithdrawals: number;
  #report: LegacyWikiReport | null = null;
  #degraded = 0;
  #continuation: {
    cursor: Cursor;
    root: { realpath: string; dev: number; ino: number };
    scan: ScanResult;
    hashes: Map<string, string>;
    planned: CaptureEventInput[];
  } | null = null;

  constructor(config: LegacyWikiConfig, deps: LegacyWikiDeps = {}) {
    this.path = requirePathConfig(config, LEGACY_WIKI_CONNECTOR_ID);
    const loaded = loadMapping(config.mapping, defaultMappingPath(this.path, "directory"), LEGACY_WIKI_CONNECTOR_ID);
    this.mapping = parseLegacyWikiMapping(loaded.raw);
    this.mappingHash = loaded.hash;
    this.reportPath = resolveReportPath(config.report, this.path, LEGACY_WIKI_CONNECTOR_ID);
    this.#committedFiles = deps.committedFiles;
    this.#recordHistory = deps.recordHistory;
    this.#confirmedWithdrawals = deps.confirmWithdrawals ?? 0;
  }

  manifest(): Manifest { return MANIFEST; }

  async health(): Promise<HealthReport> {
    const base = await pathHealth(this.path, "directory");
    if (base.state !== "ok" || this.#degraded === 0) return base;
    return new HealthReport({ state: "degraded", checked_at: base.checked_at, detail: `${this.#degraded} file(s) skipped; see the report` });
  }

  async connect(_resolve: SecretResolver): Promise<void> {}
  backfill(cursor: Cursor | null): Promise<SyncBatch> { return this.#sweep(cursor); }
  sync(cursor: Cursor | null): Promise<SyncBatch> { return this.#sweep(cursor); }
  async revoke(): Promise<void> {}
  async purgeSource(_subject_id: string): Promise<PurgePlan> { return notSupported(LEGACY_WIKI_CONNECTOR_ID, "purge"); }

  async fixture(): Promise<CaptureEventInput[]> {
    return planLegacyWiki(fixtureScan(), LEGACY_WIKI_FIXTURE.mapping, {
      observedAt: LEGACY_WIKI_FIXTURE_OBSERVED_AT, mappingHash: fixtureMappingHash(),
    }).events;
  }

  lastReport(): LegacyWikiReport | null { return this.#report; }

  async #identities(previous: LegacyWikiCursor | null): Promise<Record<string, LegacyWikiIdentity>> {
    if (previous !== null && Object.keys(previous.files).length > 0) return { ...previous.files };
    if (this.#committedFiles === undefined) return previous === null ? {} : { ...previous.files };
    return Object.fromEntries(await this.#committedFiles());
  }

  async #sweep(cursor: Cursor | null): Promise<SyncBatch> {
    const previous = cursor === null ? null : decodeCursor(cursor);
    const identities = await this.#identities(previous);
    const mappingChanged = previous !== null && previous.mapping_hash !== this.mappingHash;
    const pending = this.#continuation;
    this.#continuation = null;
    let root: { realpath: string; dev: number; ino: number };
    try {
      const resolved = await realpath(this.path);
      const info = await stat(resolved);
      if (!info.isDirectory()) throw new Error("not a directory");
      root = { realpath: resolved, dev: info.dev, ino: info.ino };
    } catch (error) {
      throw misconfiguredError(LEGACY_WIKI_CONNECTOR_ID, "cannot access configured root", error);
    }
    const continuing = pending !== null && pending.cursor === cursor && !mappingChanged &&
      pending.root.realpath === root.realpath && pending.root.dev === root.dev && pending.root.ino === root.ino;
    const scan = continuing ? pending.scan : await scanLegacyWiki(this.path, this.mapping.ignore);
    const hashes = continuing ? pending.hashes : new Map(scan.files.map((f) => [f.relpath, sha256Hex(f.content)]));

    const lost = reconcileSnapshot(identities, scan, new Set());
    const moves = pairMoves(
      scan.files.filter((f) => identities[f.relpath] === undefined).map((f) => ({ relpath: f.relpath, hash: hashes.get(f.relpath) ?? "", size: f.size })),
      lost.withdrawn.filter((w) => w.reason === "absent").map(({ relpath }) => ({ relpath, hash: identities[relpath]?.hash ?? "" })),
    );
    const pinned: Record<string, string> = {};
    for (const [relpath, entry] of Object.entries(identities)) pinned[relpath] = entry.target;
    for (const [added, origin] of moves) {
      const target = identities[origin]?.target;
      if (target !== undefined) pinned[added] = target;
    }
    const planned = continuing ? pending.planned : this.#plan(scan, mappingChanged ? ["mapping_changed"] : [], pinned, Object.fromEntries(moves));

    const inventory = wikiCoverage(scan, this.#report!, this.mapping);
    const partial = inventory.failed > 0 || inventory.truncated;
    const plannedIds = new Set(planned.map((e) => e.source_record_id));
    const movedOrigins = new Set([...moves].filter(([added]) => plannedIds.has(added)).map(([, origin]) => origin));

    const after = previous?.after ?? null;
    const paging = previous !== null && !previous.exhausted;
    const candidates = planned
      .filter((event) => !paging || after === null || compareStrings(event.source_record_id, after) > 0)
      .filter((event) => {
        const id = identities[event.source_record_id];
        if (id === undefined || id.hash !== hashes.get(event.source_record_id) || id.target !== targetOf(event)) return true;
        return id.plan !== undefined && id.plan !== "" && id.plan !== event.metadata["plan_sha256"];
      })
      .sort((a, b) => compareStrings(a.source_record_id, b.source_record_id));

    const head = await this.#stamp(candidates.slice(0, MAX_SYNC_BATCH_EVENTS), identities);
    const { page, rest } = takeWikiPage(head);
    const filesDone = rest.length === 0 && candidates.length <= MAX_SYNC_BATCH_EVENTS;
    const nextFiles: Record<string, LegacyWikiIdentity> = { ...identities };

    let events = [...page];
    let withdrawalsRemain = false;
    let withdrawalsPending = 0;
    let held: { withdrawn: number; total: number } | null = null;
    if (filesDone && previous !== null && (previous.exhausted || paging)) {
      const kept = (relpath: string): boolean => plannedIds.has(relpath) || movedOrigins.has(relpath);
      const withdrawn = lost.withdrawn.filter(({ relpath }) => !kept(relpath));
      const total = Object.keys(identities).length;
      if (massWithdrawalHeld(withdrawn.length, total, this.#confirmedWithdrawals)) {
        held = { withdrawn: withdrawn.length, total };
        withdrawalsRemain = true;
        withdrawalsPending = withdrawn.length;
      } else {
        const observedAt = new Date().toISOString();
        const paged = takeWikiPage([...page, ...withdrawn.map((w) => tombstone(w, observedAt))]);
        events = paged.page;
        withdrawalsRemain = paged.rest.length > 0;
        withdrawalsPending = paged.rest.length;
      }
      for (const relpath of lost.carried) {
        if (!kept(relpath) && identities[relpath] !== undefined) nextFiles[relpath] = identities[relpath];
      }
    }
    if (held !== null && events.length === 0) {
      return {
        events: [], cursor, status: "unavailable",
        detail: massWithdrawalDetail(held.withdrawn, held.total),
        coverage: { ...inventory, pending: held.withdrawn },
      };
    }

    for (const event of events) {
      if (event.deleted) {
        delete nextFiles[event.source_record_id];
        continue;
      }
      if (typeof event.metadata["moved_from"] === "string") delete nextFiles[event.metadata["moved_from"]];
      const hash = hashes.get(event.source_record_id);
      const target = targetOf(event);
      if (hash === undefined || target === null) continue;
      const plan = event.metadata["plan_sha256"];
      nextFiles[event.source_record_id] = { hash, target, ...(typeof plan === "string" ? { plan } : {}) };
    }

    if (filesDone && !withdrawalsRemain && events.length === 0 && partial) {
      return { events: [], cursor, status: "unavailable", detail: "partial_import: scan incomplete", coverage: inventory };
    }
    const exhausted = filesDone && !withdrawalsRemain && !partial;
    const nextAfter = exhausted ? null : (events[events.length - 1]?.source_record_id ?? after);
    const next = encodeCursor(this.mappingHash, nextFiles, nextAfter, exhausted);
    if (!filesDone && !scan.truncated && scan.skipped.length === 0) {
      if (!continuing) for (const file of scan.files) file.content = "";
      this.#continuation = { cursor: next, root, scan, hashes, planned };
    }
    return {
      events, cursor: next, has_more: !exhausted,
      coverage: { ...inventory, pending: candidates.length - page.length + withdrawalsPending },
    };
  }

  async #stamp(events: CaptureEventInput[], identities: Record<string, LegacyWikiIdentity>): Promise<CaptureEventInput[]> {
    const epochs = new EpochReader(this.#recordHistory);
    const ids = events.map((e) => e.source_record_id);
    const stamped: CaptureEventInput[] = [];
    for (const [index, event] of events.entries()) {
      const epoch = await epochs.of(ids, index, (id) => identities[id] !== undefined);
      stamped.push(epoch === 0 ? event : { ...event, metadata: { ...event.metadata, revision_epoch: epoch } });
    }
    return stamped;
  }

  #plan(
    scan: ScanResult,
    notes: string[],
    pinned: Record<string, string>,
    movedFrom: Record<string, string>,
  ): CaptureEventInput[] {
    const { events, report } = planLegacyWiki(scan, this.mapping, {
      observedAt: new Date().toISOString(), mappingHash: this.mappingHash, pinned, movedFrom,
    });
    report.notes.push(...notes);
    this.#report = report;
    this.#degraded = scan.skipped.filter((e) => e.reason === "unreadable" || e.reason === "not_utf8").length;
    if (this.reportPath !== null) {
      writeReport({ path: this.reportPath, source: this.path, connectorId: LEGACY_WIKI_CONNECTOR_ID }, report, () => renderLegacyWikiReport(report));
    }
    return events;
  }
}

export function createLegacyWikiConnector(config: LegacyWikiConfig, deps: LegacyWikiDeps = {}): LegacyWikiConnector {
  return new LegacyWikiConnector(config, deps);
}

export { LEGACY_WIKI_CONNECTOR_ID, parseLegacyWikiMapping } from "./mapping";
export type { LegacyWikiConfig, LegacyWikiMapping } from "./mapping";
export { LEGACY_WIKI_FIXTURE } from "./fixture";
export { parseLegacyFrontmatter } from "./frontmatter";
export type { LegacyFrontmatter } from "./frontmatter";
export { planLegacyWiki } from "./plan";
export { LEGACY_WIKI_REPORT_SCHEMA, renderLegacyWikiReport } from "./report";
export type { LegacyWikiFieldReport, LegacyWikiPageReport, LegacyWikiReport } from "./report";
export { scanLegacyWiki } from "./scan";
export type { LegacyWikiFile, ScanResult } from "./scan";
