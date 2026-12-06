import type { AuditReceipt } from "@kizuki/core";
import type { Key } from "./keys";

/** The only write effect is `undo`; it goes through the core receipt reverser, never a canon writer. */

export const MAX_FILTER_NEEDLE = 80;
export const EVIDENCE_CAP = 16;

export interface AuditItem { receipt: AuditReceipt; title: string; priorBody: string | null; currentBody: string | null; loadError: string | null; }
export interface Group { writer: string; label: string; start: number; count: number; }
export type Mode = { name: "list" } | { name: "help" } | { name: "filter"; text: string } | { name: "confirm"; receiptId: string; afterHash: string; pagePath: string; text: string };
export interface Notice { text: string; tone: "ok" | "warn" | "error"; }
export interface AuditState {
  vaultName: string; today: string; all: AuditItem[]; items: AuditItem[]; groups: Group[];
  cursor: number; listScroll: number; detailScroll: number; focus: "list" | "detail"; showDetails: boolean;
  mode: Mode; notice: Notice | null; health: Notice | null; commandFilter: string; filter: string;
  pageOffset: number; pageSize: number; pageTruncated: boolean; session: { undone: number };
}
export type Effect =
  | { type: "undo"; receiptId: string; afterHash: string; pagePath: string }
  | { type: "open"; path: string }
  | { type: "filter"; text: string }
  | { type: "page"; offset: number }
  | { type: "quit" };
export interface Viewport { listRows: number; detailRows: number; }
export interface Step { state: AuditState; effects: Effect[]; }
export interface InitialStateInput {
  vaultName: string; today: string; items: AuditItem[]; health?: Notice | null;
  commandFilter?: string; pageOffset?: number; pageSize?: number; pageTruncated?: boolean;
}

function matches(item: AuditItem, needle: string): boolean {
  if (needle.length === 0) return true;
  const r = item.receipt;
  const hay = [item.title, r.page_path, r.receipt_id, r.writer, r.producer, r.page_action, r.authority, r.model_ref ?? "", r.before_hash ?? "", r.after_hash].join("\n");
  return hay.toLocaleLowerCase().includes(needle.slice(0, MAX_FILTER_NEEDLE).toLocaleLowerCase());
}

function arrange(all: AuditItem[], filter: string): { items: AuditItem[]; groups: Group[] } {
  const items = all.filter((item) => matches(item, filter)).sort((a, b) =>
    a.receipt.at !== b.receipt.at ? (a.receipt.at < b.receipt.at ? 1 : -1) : (a.receipt.receipt_id < b.receipt.receipt_id ? 1 : -1));
  const groups: Group[] = [];
  items.forEach((item, index) => {
    const last = groups.at(-1);
    if (last !== undefined && last.writer === item.receipt.writer) { last.count += 1; return; }
    groups.push({ writer: item.receipt.writer, label: item.receipt.writer, start: index, count: 1 });
  });
  return { items, groups };
}

export function initialState(input: InitialStateInput): AuditState {
  const { items, groups } = arrange(input.items, "");
  return {
    vaultName: input.vaultName, today: input.today, all: input.items, items, groups,
    cursor: 0, listScroll: 0, detailScroll: 0, focus: "list", showDetails: false,
    mode: { name: "list" }, notice: null, health: input.health ?? null,
    commandFilter: input.commandFilter ?? "", filter: "",
    pageOffset: input.pageOffset ?? 0, pageSize: input.pageSize ?? input.items.length,
    pageTruncated: input.pageTruncated ?? false, session: { undone: 0 },
  };
}

export const currentItem = (state: AuditState): AuditItem | null => state.items[state.cursor] ?? null;
export const cursorRow = (state: AuditState): number => state.cursor + state.groups.filter((g) => g.start <= state.cursor).length;
export const withNotice = (state: AuditState, notice: Notice | null): AuditState => ({ ...state, notice });

const clampCursor = (state: AuditState, cursor: number): number =>
  state.items.length === 0 ? 0 : Math.min(Math.max(0, cursor), state.items.length - 1);

function scrolled(state: AuditState, listRows: number): AuditState {
  const rows = Math.max(1, listRows), row = cursorRow(state);
  let listScroll = state.listScroll;
  if (row < listScroll) listScroll = row;
  if (row >= listScroll + rows) listScroll = row - rows + 1;
  if (state.groups.some((g) => g.start === state.cursor) && row - 1 < listScroll) listScroll = Math.max(0, row - 1);
  return listScroll === state.listScroll ? state : { ...state, listScroll };
}

function moveTo(state: AuditState, cursor: number, viewport: Viewport): AuditState {
  const next = clampCursor(state, cursor);
  return scrolled(next === state.cursor ? state : { ...state, cursor: next, detailScroll: 0 }, viewport.listRows);
}

export function applyItems(
  state: AuditState, all: AuditItem[],
  page?: { offset: number; truncated: boolean; health?: Notice | null },
): AuditState {
  const { items, groups } = arrange(all, state.filter);
  const currentId = currentItem(state)?.receipt.receipt_id;
  const sameIndex = items.findIndex((i) => i.receipt.receipt_id === currentId);
  const next: AuditState = {
    ...state, all, items, groups, cursor: 0, detailScroll: 0,
    pageOffset: page?.offset ?? state.pageOffset, pageTruncated: page?.truncated ?? state.pageTruncated,
    health: page?.health === undefined ? state.health : page.health,
  };
  next.cursor = clampCursor(next, sameIndex === -1 ? state.cursor : sameIndex);
  if (state.mode.name === "confirm") {
    const mode = state.mode;
    const bound = items.find((item) => item.receipt.receipt_id === mode.receiptId);
    if (bound === undefined || bound.receipt.after_hash !== mode.afterHash || bound.receipt.page_path !== mode.pagePath) {
      next.mode = { name: "list" };
      next.notice = { text: "selection changed; undo confirmation cancelled", tone: "warn" };
    }
  }
  return scrolled(next, Number.MAX_SAFE_INTEGER);
}

const step = (state: AuditState, effects: Effect[] = []): Step => ({ state, effects });
const listMode = (state: AuditState): AuditState => ({ ...state, mode: { name: "list" } });

function reduceText(text: string, key: Key, allowPaste = true): { text: string; submit: boolean; cancel: boolean } {
  if (key.name === "paste" && !allowPaste) return { text, submit: false, cancel: false };
  if (key.name === "char" || key.name === "paste") {
    const addition = key.name === "char"
      ? key.ch
      : [...key.text].filter((ch) => { const cp = ch.codePointAt(0) ?? 0; return cp >= 0x20 && cp !== 0x7f; }).join("");
    const next = text + addition;
    return { text: next.length > MAX_FILTER_NEEDLE ? next.slice(0, MAX_FILTER_NEEDLE) : next, submit: false, cancel: false };
  }
  if (key.name === "backspace") return { text: [...text].slice(0, -1).join(""), submit: false, cancel: false };
  if (key.name === "enter") return { text, submit: true, cancel: false };
  if (key.name === "escape" || key.name === "ctrl-c") return { text, submit: false, cancel: true };
  return { text, submit: false, cancel: false };
}

function reduceList(state: AuditState, key: Key, viewport: Viewport): Step {
  const item = currentItem(state);
  const page = Math.max(1, viewport.listRows - 1);
  const ch = key.name === "char" ? key.ch : null;

  if (key.name === "ctrl-c" || ch === "q") return step(state, [{ type: "quit" }]);
  if (key.name === "tab") return step({ ...state, focus: state.focus === "list" ? "detail" : "list" });
  if (ch === "d") return step({ ...state, showDetails: !state.showDetails, detailScroll: 0 });
  if (ch === "?") return step({ ...state, mode: { name: "help" } });
  if (ch === "/") return step({ ...state, mode: { name: "filter", text: state.filter } });

  if (ch === "]") {
    return state.pageTruncated
      ? step({ ...state, notice: null }, [{ type: "page", offset: state.pageOffset + state.pageSize }])
      : step(withNotice(state, { text: "no later page", tone: "warn" }));
  }
  if (ch === "[") {
    return state.pageOffset > 0
      ? step({ ...state, notice: null }, [{ type: "page", offset: Math.max(0, state.pageOffset - state.pageSize) }])
      : step(withNotice(state, { text: "already on first page", tone: "warn" }));
  }

  if (state.focus === "detail") {
    const detailPage = Math.max(1, viewport.detailRows - 1);
    if (ch === "j" || key.name === "down") return step({ ...state, detailScroll: Math.min(Number.MAX_SAFE_INTEGER, state.detailScroll + 1) });
    if (ch === "k" || key.name === "up") return step({ ...state, detailScroll: Math.max(0, state.detailScroll - 1) });
    if (ch === "J" || key.name === "pagedown") return step({ ...state, detailScroll: state.detailScroll + detailPage });
    if (ch === "K" || key.name === "pageup") return step({ ...state, detailScroll: Math.max(0, state.detailScroll - detailPage) });
    if (ch === "g" || key.name === "home") return step({ ...state, detailScroll: 0 });
  }

  if (ch === "j" || key.name === "down") return step(moveTo(state, state.cursor + 1, viewport));
  if (ch === "k" || key.name === "up") return step(moveTo(state, state.cursor - 1, viewport));
  if (ch === "J" || key.name === "pagedown") return step(moveTo(state, state.cursor + page, viewport));
  if (ch === "K" || key.name === "pageup") return step(moveTo(state, state.cursor - page, viewport));
  if (ch === "g" || key.name === "home") return step(moveTo(state, 0, viewport));
  if (ch === "G" || key.name === "end") return step(moveTo(state, state.items.length - 1, viewport));

  if (ch === "o" || key.name === "enter") {
    return item === null
      ? step(withNotice(state, { text: "nothing to open", tone: "warn" }))
      : step({ ...state, notice: null }, [{ type: "open", path: item.receipt.page_path }]);
  }
  if (ch === "u") {
    if (item === null) return step(withNotice(state, { text: "nothing to undo", tone: "warn" }));
    if (item.receipt.reverted_by !== null) return step(withNotice(state, { text: `already reverted by ${item.receipt.reverted_by}`, tone: "warn" }));
    if (item.loadError !== null) return step(withNotice(state, { text: `cannot undo: ${item.loadError}`, tone: "error" }));
    return step({ ...state, notice: null, mode: { name: "confirm", receiptId: item.receipt.receipt_id, afterHash: item.receipt.after_hash, pagePath: item.receipt.page_path, text: "" } });
  }
  return step(state);
}

export function reduce(state: AuditState, key: Key, viewport: Viewport): Step {
  const mode = state.mode;
  if (mode.name === "help") return step(listMode(state));
  if (mode.name === "filter") {
    const r = reduceText(mode.text, key);
    if (r.cancel || r.submit) {
      const nextFilter = r.cancel ? "" : r.text;
      const { items, groups } = arrange(state.all, nextFilter);
      return step(
        scrolled({ ...listMode(state), filter: nextFilter, items, groups, cursor: 0, detailScroll: 0, ...(r.submit ? { listScroll: 0 } : {}) }, viewport.listRows),
        [{ type: "filter", text: nextFilter }],
      );
    }
    return step({ ...state, mode: { name: "filter", text: r.text } });
  }
  if (mode.name === "confirm") {
    const r = reduceText(mode.text, key, false);
    if (r.cancel) return step(listMode(state));
    if (r.submit) {
      return r.text.trim() !== "yes"
        ? step(withNotice(listMode(state), { text: "type yes and press enter to undo", tone: "warn" }))
        : step(listMode(state), [{ type: "undo", receiptId: mode.receiptId, afterHash: mode.afterHash, pagePath: mode.pagePath }]);
    }
    return step({ ...state, mode: { ...mode, text: r.text } });
  }
  return reduceList(state, key, viewport);
}
