import type { Database } from "bun:sqlite";
import { lstatSync } from "node:fs";
import { MAX_PLAN_IDS, PLAN_DEADLINE_MS } from "./cursor";
import { ScreenpipeConnectorError, type ScreenpipeErrorCode } from "./errors";
import { siteHost } from "./map";
import { classifyDatabaseError, inReadTransaction } from "./open";
import { requireRowId, toSafeNumber } from "./read";

export interface PlanScan {
  ids: string[];
  /** Kept for callers of the previous helper surface. */
  truncated: boolean;
  complete: boolean;
  continuation?: string;
}

interface PlanCursor {
  subject_id: string;
  session_nonce: string;
  after_id: number;
}

interface SnapshotState {
  fileKey: string;
  dataVersion: number;
  totalChanges: number;
}

interface ScanContext {
  db: Database;
  deadline: number;
  now: () => number;
  subjectId: string;
}

interface Selector {
  prefix: "frame" | "transcription";
  fetchPage: (after: number) => Array<{ id: unknown; matched: boolean }>;
}

// Small primary-key pages keep synchronous work bounded between deadline checks.
const PLAN_SQL_ROWS = 256;
const scanSessions = new WeakMap<Database, SnapshotState & { nonce: string }>();

/**
 * Lists records only. A continuation belongs to this open Database instance;
 * reopening the source starts a fresh scan rather than resuming an old view.
 */
export function planSourceRecords(
  db: Database,
  subjectId: string,
  now: () => number = Date.now,
  continuation?: string,
): PlanScan {
  const ctx: ScanContext = { db, deadline: now() + PLAN_DEADLINE_MS, now, subjectId };
  const originalTimeout =
    toSafeNumber(db.query<{ timeout: unknown }, []>("PRAGMA busy_timeout").get()?.timeout) ?? 0;
  try {
    boundBusyWait(ctx);
    return inReadSnapshot(ctx, continuation, (cursor, nonce) => {
      const selector = resolveSelector(db, subjectId);
      if (selector === null) return { ids: [], truncated: false, complete: true };
      return scanMatchingIds(ctx, selector, cursor.after_id, nonce);
    });
  } finally {
    db.exec(`PRAGMA busy_timeout = ${originalTimeout}`);
  }
}

function resolveSelector(db: Database, subjectId: string): Selector | null {
  // Predicate is a selected value, not a WHERE filter: the primary-key range
  // bounds work even when matching apps/devices have no secondary index.
  const predicate = (
    table: "frames" | "audio_transcriptions",
    condition: string,
    binding: string | number,
    prefix: "frame" | "transcription",
  ): Selector => ({
    prefix,
    fetchPage: (after) =>
      db
        .query<{ id: unknown; matched: unknown }, Array<string | number>>(
          `SELECT id, (${condition}) AS matched FROM ${table} WHERE id > ? ORDER BY id LIMIT ?`,
        )
        .all(binding, after, PLAN_SQL_ROWS)
        .map((row) => ({ id: row.id, matched: toSafeNumber(row.matched) === 1 })),
  });

  const app = exactSubjectValue(subjectId, "app");
  if (app !== null) return predicate("frames", "app_name = ?", app, "frame");
  const device = exactSubjectValue(subjectId, "audio-device");
  if (device !== null) return predicate("audio_transcriptions", "device = ?", device, "transcription");
  const speaker = subjectId.startsWith("screenpipe:speaker:") ? subjectId.slice(19) : "";
  if (/^[1-9]\d*$/.test(speaker)) {
    return predicate("audio_transcriptions", "speaker_id = ?", Number(speaker), "transcription");
  }
  const site = subjectId.startsWith("screenpipe:site:") ? subjectId.slice(16) : "";
  if (site.length > 0) {
    return {
      prefix: "frame",
      fetchPage: (after) =>
        db
          .query<{ id: unknown; browser_url: unknown }, [number, number]>(
            "SELECT id, browser_url FROM frames WHERE id > ? ORDER BY id LIMIT ?",
          )
          .all(after, PLAN_SQL_ROWS)
          .map((row) => ({
            id: row.id,
            matched: siteHost(typeof row.browser_url === "string" ? row.browser_url : null) === site,
          })),
    };
  }
  if (subjectId.startsWith("screenpipe:app:") || subjectId.startsWith("screenpipe:audio-device:")) {
    fail("not_supported", "legacy slug subject identities are ambiguous; rebackfill to use v2 identities");
  }
  return null;
}

function scanMatchingIds(
  ctx: ScanContext,
  selector: Selector,
  afterId: number,
  sessionNonce: string,
): PlanScan {
  const ids: string[] = [];
  let after = afterId;
  while (ctx.now() < ctx.deadline) {
    boundBusyWait(ctx);
    const rows = selector.fetchPage(after);
    for (const row of rows) {
      const id = requireRowId(row.id);
      if (row.matched) {
        if (ids.length === MAX_PLAN_IDS) return incomplete(ids, after, ctx.subjectId, sessionNonce);
        ids.push(`${selector.prefix}:${id}`);
      }
      after = id;
    }
    if (rows.length < PLAN_SQL_ROWS) return { ids, truncated: false, complete: true };
  }
  return incomplete(ids, after, ctx.subjectId, sessionNonce);
}

function boundBusyWait({ db, deadline, now }: ScanContext): void {
  db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(Math.min(PLAN_DEADLINE_MS, deadline - now())))}`);
}

function incomplete(ids: string[], afterId: number, subjectId: string, sessionNonce: string): PlanScan {
  const continuation = Buffer.from(
    JSON.stringify({ subject_id: subjectId, session_nonce: sessionNonce, after_id: afterId }),
    "utf8",
  ).toString("base64url");
  return { ids, truncated: true, complete: false, continuation };
}

function exactSubjectValue(subjectId: string, kind: "app" | "audio-device"): string | null {
  const prefix = `screenpipe:${kind}:v2:`;
  if (!subjectId.startsWith(prefix)) return null;
  const encoded = subjectId.slice(prefix.length);
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error();
    const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      Buffer.from(encoded, "base64url"),
    );
    if (Buffer.from(value, "utf8").toString("base64url") !== encoded) throw new Error();
    return value;
  } catch {
    fail("parse_error", "malformed v2 subject identity");
  }
}

function parseContinuation(value: string | undefined, subjectId: string, nonce: string): PlanCursor {
  if (value === undefined) return { subject_id: subjectId, session_nonce: nonce, after_id: 0 };
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Partial<PlanCursor>;
    const afterId = parsed.after_id;
    if (
      parsed.subject_id !== subjectId ||
      parsed.session_nonce !== nonce ||
      typeof afterId !== "number" ||
      !Number.isSafeInteger(afterId) ||
      afterId < 0
    ) {
      throw new Error();
    }
    return { subject_id: subjectId, session_nonce: nonce, after_id: afterId };
  } catch {
    fail("parse_error", "purge continuation does not match this subject and database");
  }
}

function inReadSnapshot(
  ctx: ScanContext,
  continuation: string | undefined,
  page: (cursor: PlanCursor, nonce: string) => PlanScan,
): PlanScan {
  try {
    let before!: SnapshotState;
    const result = inReadTransaction(ctx.db, () => {
      before = sourceState(ctx);
      const session =
        continuation === undefined ? { nonce: crypto.randomUUID(), ...before } : scanSessions.get(ctx.db);
      if (session === undefined || !sameSnapshot(session, before)) resetContinuation();
      if (continuation === undefined) scanSessions.set(ctx.db, session);
      const cursor = parseContinuation(continuation, ctx.subjectId, session.nonce);
      const pageResult =
        ctx.now() >= ctx.deadline
          ? incomplete([], cursor.after_id, ctx.subjectId, session.nonce)
          : page(cursor, session.nonce);
      if (!sameSnapshot(before, sourceState(ctx))) resetContinuation();
      return pageResult;
    });
    if (!sameSnapshot(before, sourceState(ctx))) resetContinuation();
    return result;
  } catch (error) {
    const classified = classifyDatabaseError(error, "source");
    if (classified.code === "locked") throw classified;
    if (error instanceof Error) throw error;
    fail("reset_detected", "purge scan could not establish a stable source snapshot");
  }
}

function sourceState(ctx: ScanContext): SnapshotState {
  boundBusyWait(ctx);
  const main = ctx.db
    .query<{ name: unknown; file: unknown }, []>("PRAGMA database_list")
    .all()
    .find((row) => row.name === "main");
  if (typeof main?.file !== "string" || main.file.length === 0) {
    fail("misconfigured", "purge source database identity is unavailable");
  }
  try {
    const stat = lstatSync(main.file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error();
    const dataVersion = toSafeNumber(
      ctx.db.query<{ data_version: unknown }, []>("PRAGMA data_version").get()?.data_version,
    );
    const totalChanges = toSafeNumber(
      ctx.db.query<{ n: unknown }, []>("SELECT total_changes() AS n").get()?.n,
    );
    if (dataVersion === null || totalChanges === null) throw new Error();
    const fileKey = `${main.file}\0${stat.dev}\0${stat.ino}\0${stat.size}\0${stat.ctimeNs}\0${stat.mtimeNs}\0${stat.birthtimeNs}`;
    return { fileKey, dataVersion, totalChanges };
  } catch (error) {
    if (error instanceof ScreenpipeConnectorError) throw error;
    const classified = classifyDatabaseError(error, "source");
    if (classified.code === "locked") throw classified;
    fail("misconfigured", "purge source database identity is unavailable", error);
  }
}

function sameSnapshot(left: SnapshotState, right: SnapshotState): boolean {
  return (
    left.fileKey === right.fileKey &&
    left.dataVersion === right.dataVersion &&
    left.totalChanges === right.totalChanges
  );
}

function resetContinuation(): never {
  fail("reset_detected", "purge continuation source changed or session was reopened; restart enumeration");
}

function fail(code: ScreenpipeErrorCode, detail: string, cause?: unknown): never {
  throw new ScreenpipeConnectorError(code, `kizuki.screenpipe: ${detail}`, cause ? { cause } : undefined);
}
