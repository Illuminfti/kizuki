import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { listAuditReceipts, listCanonPagesReport, nextReceiptForPage, parseFrontmatter, undoReceipt } from "@kizuki/core";
import type { AuditReceipt, CanonIo } from "@kizuki/core";
import { colorsEnabled, paint, sanitize, truncate } from "./ansi";
import { editInEditor, pickEditor } from "./editor";
import type { Key } from "./keys";
import { applyItems, initialState, reduce, withNotice, type AuditItem, type AuditState, type Effect, type Notice } from "./model";
import { createTerminal, type Terminal } from "./terminal";
import { render, viewportFor } from "./view";

export type AuditFilters = Omit<NonNullable<Parameters<typeof listAuditReceipts>[1]>, "limit" | "offset">;
export interface AuditOptions {
  db: Database; vaultPath: string; terminal?: Terminal; env?: Record<string, string | undefined>;
  now?: () => Date; filters?: AuditFilters; undo?: (receiptId: string) => ReturnType<typeof undoReceipt>;
}
export interface AuditSummary { undone: number; }
export interface LoadPage { items: AuditItem[]; offset: number; truncated: boolean; health: Notice | null; }
export const PAGE_SIZE = 200;

const EMPTY_PAGE_HASH = new Bun.CryptoHasher("sha256").update(new Uint8Array()).digest("hex");
const errorCode = (e: unknown): string | undefined => e instanceof Error && "code" in e ? String((e as NodeJS.ErrnoException).code) : undefined;
const errorText = (e: unknown): string => e instanceof Error ? e.message : String(e);

function readBody(vaultPath: string, relPath: string | null): { body: string | null; error: string | null } {
  if (relPath === null) return { body: null, error: null };
  let raw: string;
  try { raw = readFileSync(join(vaultPath, relPath), "utf8"); }
  catch (error) { return errorCode(error) === "ENOENT" ? { body: null, error: null } : { body: null, error: `unreadable page: ${error instanceof Error ? error.message : "unreadable page"}` }; }
  try { return { body: parseFrontmatter(raw).body, error: null }; }
  catch (error) { return { body: raw, error: `unreadable page: ${error instanceof Error ? error.message : "unreadable page"}` }; }
}

function titleOf(receipt: AuditReceipt, currentBody: string | null): string {
  const first = currentBody === null ? undefined : sanitize(currentBody).split("\n").find((l) => l.trim().length > 0);
  return first !== undefined ? truncate(first.trim(), 80) : sanitize(receipt.page_path);
}

function pageHash(path: string): string | null {
  try { return new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex"); }
  catch (error) { return errorCode(error) === "ENOENT" ? EMPTY_PAGE_HASH : null; }
}

function afterBody(vaultPath: string, receipt: AuditReceipt, db?: Database): { body: string | null; error: string | null } {
  if (pageHash(join(vaultPath, receipt.page_path)) === receipt.after_hash) return readBody(vaultPath, receipt.page_path);
  if (db === undefined) return { body: null, error: null };
  const next = nextReceiptForPage(db, receipt.page_path, { at: receipt.at, receipt_id: receipt.receipt_id });
  return next === null || next.archive_path === null ? { body: null, error: null } : readBody(vaultPath, next.archive_path);
}

export function toAuditItem(vaultPath: string, receipt: AuditReceipt, db?: Database): AuditItem {
  const current = afterBody(vaultPath, receipt, db);
  const prior = readBody(vaultPath, receipt.archive_path);
  return { receipt, title: titleOf(receipt, current.body ?? prior.body), priorBody: prior.body, currentBody: current.body, loadError: current.error ?? prior.error };
}

function vaultHealth(vaultPath: string): Notice | null {
  try {
    const report = listCanonPagesReport(vaultPath);
    const first = report.skipped[0];
    if (first === undefined) return null;
    const extra = report.skipped.length - 1;
    const detail = extra > 0 ? `${first.relPath} (+${extra} more)` : first.relPath;
    return { text: `${report.skipped.length} unusable canon page(s) (${first.code}: ${detail}); run kizuki doctor`, tone: "error" };
  } catch (error) {
    return { text: `canon scan failed (${errorText(error)}); run kizuki doctor`, tone: "error" };
  }
}

export function loadItems(db: Database, vaultPath: string, offset = 0, filters: AuditFilters = {}): LoadPage {
  const start = Math.max(0, offset);
  const rows = listAuditReceipts(db, { ...filters, limit: PAGE_SIZE + 1, offset: start });
  const truncated = rows.length > PAGE_SIZE;
  return {
    items: (truncated ? rows.slice(0, PAGE_SIZE) : rows).map((r) => toAuditItem(vaultPath, r, db)),
    offset: start, truncated, health: vaultHealth(vaultPath),
  };
}

function describeFilters(f: AuditFilters | undefined): string {
  if (f === undefined) return "";
  return [
    f.since === undefined ? "" : `since ${f.since}`,
    f.page === undefined ? "" : `page ${f.page}`,
    f.writer === undefined ? "" : `writer ${f.writer}`,
    f.contested ? "contested" : "",
    f.ambiguous ? "ambiguous" : "",
    f.reverted ? "reverted" : "",
  ].filter(Boolean).join(" · ");
}

export async function runAudit(opts: AuditOptions): Promise<AuditSummary> {
  const terminal = opts.terminal ?? createTerminal();
  if (!terminal.isTTY) throw new Error("kizuki audit needs an interactive terminal; use `kizuki audit --json`");
  const env = opts.env ?? process.env;
  const now = opts.now ?? (() => new Date());
  const p = paint(colorsEnabled(env, true));
  const io: CanonIo = { db: opts.db, vault_path: opts.vaultPath };
  const first = loadItems(opts.db, opts.vaultPath, 0, opts.filters);

  let state: AuditState = initialState({
    vaultName: basename(opts.vaultPath), today: now().toISOString().slice(0, 10),
    items: first.items, health: first.health, commandFilter: describeFilters(opts.filters),
    pageOffset: first.offset, pageSize: PAGE_SIZE, pageTruncated: first.truncated,
  });

  const draw = (): void => { const { cols, rows } = terminal.size(); terminal.draw(render(state, { cols, rows, paint: p })); };
  const reload = (offset = state.pageOffset): void => {
    const loaded = loadItems(opts.db, opts.vaultPath, offset, opts.filters);
    state = applyItems(state, loaded.items, { offset: loaded.offset, truncated: loaded.truncated, health: loaded.health });
  };

  const runEffect = async (effect: Effect): Promise<boolean> => {
    switch (effect.type) {
      case "quit": return true;
      case "filter": return false;
      case "page": reload(effect.offset); return false;
      case "open": {
        const editor = pickEditor(env);
        if (editor === null) { state = withNotice(state, { text: "no editor found: set $EDITOR", tone: "error" }); return false; }
        const path = join(opts.vaultPath, effect.path);
        if (!existsSync(path)) { state = withNotice(state, { text: "page is not on disk", tone: "warn" }); return false; }
        try { terminal.suspend(() => editInEditor(editor, readFileSync(path, "utf8"), "audit")); }
        catch (error) { state = withNotice(state, { text: `open aborted: ${errorText(error)}`, tone: "error" }); }
        return false;
      }
      case "undo": {
        if (pageHash(join(opts.vaultPath, effect.pagePath)) !== effect.afterHash) {
          state = withNotice(state, { text: `stale receipt ${effect.receiptId}: page hash no longer matches the screen`, tone: "error" });
          reload();
          return false;
        }
        try {
          const revert = await (opts.undo === undefined ? undoReceipt(io, effect.receiptId) : opts.undo(effect.receiptId));
          state = { ...withNotice(state, { text: `undone ${effect.receiptId} → ${revert.receipt_id}`, tone: "ok" }), session: { undone: state.session.undone + 1 } };
        } catch (error) {
          state = withNotice(state, { text: errorText(error), tone: "error" });
        }
        reload();
        return false;
      }
      default: { const _never: never = effect; return _never; }
    }
  };

  const handleKey = async (key: Key): Promise<boolean> => {
    const { cols, rows } = terminal.size();
    const next = reduce(state, key, viewportFor(cols, rows));
    state = next.state;
    for (const effect of next.effects) if (await runEffect(effect)) return true;
    return false;
  };

  return new Promise<AuditSummary>((resolve, reject) => {
    let finished = false;
    let stopKeys = (): void => {};
    const finish = (error?: unknown): void => {
      if (finished) return;
      finished = true;
      stopKeys(); stopResize(); stopClose();
      try { terminal.leave(); } catch { /* idempotent restore */ }
      if (error !== undefined) reject(error instanceof Error ? error : new Error(errorText(error)));
      else resolve({ ...state.session });
    };
    const safeDraw = (): void => { if (!finished) try { draw(); } catch (error) { finish(error); } };
    const stopResize = terminal.onResize(() => safeDraw());
    const stopClose = terminal.onClose((reason, error) =>
      finish(reason === "uncaughtException" || reason === "unhandledRejection" ? (error ?? new Error(reason)) : undefined));
    try { terminal.enter(); draw(); } catch (error) { finish(error); return; }
    let keyQueue: Promise<void> = Promise.resolve();
    stopKeys = terminal.onKeys((keys) => {
      if (finished) return;
      keyQueue = keyQueue.then(async () => {
        if (finished) return;
        for (const key of keys) if (await handleKey(key)) { finish(); return; }
        safeDraw();
      }).catch(finish);
    });
  });
}
