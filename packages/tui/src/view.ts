import { COLOR, padEnd, sanitize, stringWidth, truncate, wrap, type Paint } from "./ansi";
import { boundedDiff } from "./diff";
import { EVIDENCE_CAP, currentItem, type AuditItem, type AuditState } from "./model";

export interface RenderOptions { cols: number; rows: number; paint: Paint; }
export interface Layout { split: boolean; listWidth: number; detailWidth: number; bodyRows: number; }

const MIN_ROWS = 8, MIN_COLS = 40, SPLIT_AT = 96;
const ACTION_BADGE = { create: "NEW", edit: "EDT", archive: "ARC" } as const;
const HELP = [
  "keys", "",
  "j / k        move           J / K   page",
  "g / G        first / last   tab     switch pane",
  "[ / ]        older / newer receipt page",
  "d            show or hide receipt details",
  "u            undo the selected write (type yes)",
  "o / enter    open the page",
  "/            filter          ?       this help",
  "q            quit", "",
  "Every write is receipted and undoable. Undo restores the prior bytes",
  "from the archive for the exact receipt and after-hash on screen.",
];

export function layout(cols: number, rows: number): Layout {
  const bodyRows = Math.max(1, rows - 4);
  if (cols < SPLIT_AT) return { split: false, listWidth: cols, detailWidth: cols, bodyRows };
  const listWidth = Math.min(60, Math.max(34, Math.floor(cols * 0.42)));
  return { split: true, listWidth, detailWidth: cols - listWidth - 1, bodyRows };
}

const rule = (width: number, p: Paint): string => p.fg(COLOR.rule, "─".repeat(Math.max(0, width)));
const shortHash = (hash: string | null): string => hash === null ? "-" : hash.slice(0, 8);
const metaLine = (label: string, value: string, p: Paint): string => `${p.dim(label)} ${value}`;

function listedLabel(state: AuditState): string {
  const more = state.pageTruncated ? "+" : "";
  const count = state.items.length;
  if (state.filter.length > 0) return `${count}${more} ${count === 1 ? "write" : "writes"} (filter: ${sanitize(state.filter)})`;
  if (count === 0) return "0 writes";
  return `${state.pageOffset + 1}–${state.pageOffset + count}${more} ${count === 1 && !state.pageTruncated ? "write" : "writes"}`;
}

function header(state: AuditState, cols: number, p: Paint): string {
  const counts = state.groups.map((g) => `${g.count} ${g.label}`).join(", ");
  const listed = listedLabel(state);
  const left = [
    p.fgBold(COLOR.accent, "kizuki audit"), sanitize(state.vaultName), state.today, listed,
    ...(state.commandFilter ? [p.dim(`scope ${sanitize(state.commandFilter)}`)] : []),
    ...(counts.length > 0 ? [p.dim(counts)] : []),
  ].join(p.dim(" · "));
  const session = state.session.undone > 0 ? p.dim(`session undo ${state.session.undone}`) : "";
  const gap = cols - stringWidth(left) - stringWidth(session);
  if (gap >= 2) return left + " ".repeat(gap) + session;
  const raw = sanitize(state.commandFilter ? `kizuki audit · scope ${state.commandFilter} · ${listed}` : `kizuki audit · ${state.vaultName} · ${listed}`);
  return state.pageTruncated ? `${truncate(raw, Math.max(0, cols - 1), "…")}+` : truncate(raw, cols);
}

function listLines(state: AuditState, width: number, rows: number, p: Paint): string[] {
  if (state.items.length === 0) {
    return [p.dim(truncate(state.filter ? "no receipts match this filter · / to try another" : "no writes yet · captured evidence has not changed canon", width))];
  }
  const all: string[] = [];
  let index = 0;
  for (const group of state.groups) {
    all.push(p.fg(COLOR.meta, truncate(`${group.label.toUpperCase()} · ${group.count}`, width)));
    for (let i = 0; i < group.count; i += 1, index += 1) {
      const item = state.items[index];
      if (item === undefined) break;
      const selected = index === state.cursor, r = item.receipt, badge = ACTION_BADGE[r.page_action];
      const flags = [item.loadError !== null ? "err" : "", r.reverted_by !== null ? "rev" : "", r.ambiguous ? "amb" : "", r.contested ? "con" : ""].filter(Boolean).join(" ");
      const tag = flags.length > 0 ? flags : shortHash(r.after_hash);
      const titleWidth = Math.max(4, width - 7 - stringWidth(tag));
      const title = padEnd(truncate(sanitize(item.title), titleWidth), titleWidth);
      const marker = selected ? "▸ " : "  ";
      all.push(selected ? p.inverse(padEnd(`${marker}${badge} ${title} ${tag}`, width)) : `${marker}${p.fg(COLOR.edit, badge)} ${title} ${p.dim(tag)}`);
    }
  }
  return all.slice(state.listScroll, state.listScroll + rows);
}

function bodyLines(item: AuditItem, width: number, p: Paint): string[] {
  const before = item.priorBody === null ? "" : sanitize(item.priorBody);
  const after = item.currentBody === null ? "" : sanitize(item.currentBody);
  if (before.length === 0 && after.length === 0) return [p.dim("no page bytes on disk for this receipt")];
  const diff = boundedDiff(before, after);
  const lines: string[] = [];
  for (const d of diff.lines) {
    const prefix = d.op === "add" ? "+" : d.op === "del" ? "-" : " ";
    for (const piece of wrap(d.text, Math.max(1, width - 2))) {
      const text = `${prefix} ${piece}`;
      lines.push(d.op === "add" ? p.fg(COLOR.ok, text) : d.op === "del" ? p.fg(COLOR.danger, text) : p.dim(text));
    }
  }
  if (diff.truncated) {
    lines.push(p.dim(truncate(`diff truncated · ${shortHash(item.receipt.before_hash)} → ${shortHash(item.receipt.after_hash)} · o opens the page`, width)));
  }
  return lines;
}

function idLines(label: string, ids: readonly string[], width: number, p: Paint): string[] {
  if (ids.length === 0) return [];
  const shown = ids.slice(0, EVIDENCE_CAP), extra = ids.length - shown.length;
  return [
    metaLine(label, extra > 0 ? `${shown.length} of ${ids.length}` : `${ids.length}`, p),
    ...shown.map((id) => p.dim(truncate(sanitize(id), width))),
    ...(extra > 0 ? [p.dim(truncate(`… ${extra} more`, width))] : []),
  ];
}

function receiptDetails(item: AuditItem, width: number, p: Paint): string[] {
  const r = item.receipt;
  const lines = [
    p.dim(truncate(`${r.writer} · ${r.producer} · ${r.at.slice(0, 16).replace("T", " ")}`, width)),
    metaLine("receipt", truncate(sanitize(r.receipt_id), width - 8), p),
    metaLine("page", truncate(sanitize(r.page_path), width - 5), p),
    ...wrap(`before ${r.before_hash ?? "-"}`, width).map((l) => p.dim(l)),
    ...wrap(`after  ${r.after_hash}`, width).map((l) => p.dim(l)),
    metaLine("authority", truncate(sanitize(r.authority), width - 10), p),
    metaLine("model", truncate(sanitize(r.model_ref ?? "none"), width - 6), p),
    ...(item.loadError !== null ? [p.fg(COLOR.danger, truncate(`load error: ${sanitize(item.loadError)}`, width))] : []),
    ...(r.reverted_by !== null ? [metaLine("reverted", truncate(sanitize(r.reverted_by), width - 9), p)] : []),
    ...(r.reverts !== null ? [metaLine("reverts", truncate(sanitize(r.reverts), width - 8), p)] : []),
    ...idLines("events", r.provenance, width, p),
    ...idLines("claims", r.claim_ids, width, p),
    ...(r.superseded.length > 0 ? idLines("superseded", r.superseded.map((row) => row.claim_id), width, p) : []),
  ];
  return lines;
}

function detailLines(state: AuditState, width: number, p: Paint): string[] {
  const item = currentItem(state);
  if (item === null) return [p.dim(state.filter ? "no receipts match this filter · / to try another" : "no writes yet")];
  const r = item.receipt;
  const trust = [r.page_action, r.sensitivity, r.taint, `confidence ${r.confidence}`, r.ambiguous ? "ambiguous" : "", r.contested ? "contested" : "", r.reverted_by === null ? "undoable" : "reverted"].filter(Boolean).join(" · ");
  return [
    p.bold(truncate(sanitize(item.title), width)),
    p.dim(truncate(trust, width)),
    ...(state.showDetails ? [...receiptDetails(item, width, p), rule(width, p)] : []),
    ...bodyLines(item, width, p),
    ...(!state.showDetails ? [p.dim(truncate("d details: receipt, hashes, provenance", width))] : []),
  ];
}

function footer(state: AuditState, cols: number, p: Paint): string {
  const m = state.mode, cursor = p.dim("▏");
  if (m.name === "filter") return truncate(`filter: ${sanitize(m.text)}`, cols - 1) + cursor;
  if (m.name === "confirm") return truncate(`undo ${m.receiptId} ${shortHash(m.afterHash)}: type yes then enter: ${sanitize(m.text)}`, cols - 1) + cursor;
  if (m.name === "help") return truncate("any key closes help", cols);
  return p.dim(truncate("j/k move  d details  u undo  o open  / filter  ? help  q quit", cols));
}

function noticeLine(state: AuditState, cols: number, p: Paint): string {
  const n = state.notice ?? state.health;
  if (n === null) return "";
  const text = truncate(sanitize(n.text), cols);
  return p.fg(n.tone === "ok" ? COLOR.ok : n.tone === "warn" ? COLOR.warn : COLOR.danger, text);
}

function fit(lines: string[], rows: number, width: number): string[] {
  const out = lines.slice(0, rows).map((line) => padEnd(line, width));
  while (out.length < rows) out.push(" ".repeat(width));
  return out;
}

export function render(state: AuditState, opts: RenderOptions): string[] {
  const { cols, rows, paint: p } = opts;
  if (rows < MIN_ROWS || cols < MIN_COLS) return fit([truncate(`kizuki audit needs at least ${MIN_COLS}×${MIN_ROWS}`, cols)], rows, cols);
  const l = layout(cols, rows);
  const detailContent = state.mode.name === "help"
    ? HELP.map((line) => (line === "keys" ? p.bold(line) : line))
    : detailLines(state, l.detailWidth, p).slice(state.detailScroll);
  const body = l.split
    ? fit(listLines(state, l.listWidth, l.bodyRows, p), l.bodyRows, l.listWidth)
        .map((line, i) => `${line}${p.fg(COLOR.rule, "│")}${fit(detailContent, l.bodyRows, l.detailWidth)[i] ?? ""}`)
    : fit(detailContent, l.bodyRows, cols);
  const cursorHint = l.split ? "" : state.showDetails ? " details" : " change";
  return fit([
    padEnd(header(state, cols, p), cols),
    padEnd(rule(cols - stringWidth(cursorHint), p) + p.dim(cursorHint), cols),
    ...body,
    padEnd(noticeLine(state, cols, p), cols),
    padEnd(footer(state, cols, p), cols),
  ], rows, cols);
}

export function viewportFor(cols: number, rows: number): { listRows: number; detailRows: number } {
  const { bodyRows } = layout(cols, rows);
  return { listRows: bodyRows, detailRows: bodyRows };
}
