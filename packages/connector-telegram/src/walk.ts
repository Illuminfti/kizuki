import type { CaptureEventInput, CursorStoreDelta, SyncBatch } from "@kizuki/core";
import { waitSeconds } from "./api";
import type { TelegramApi, TelegramDialog, TelegramMessage, TelegramUser } from "./api";
import { BATCH_LIMIT, EDIT_WINDOW, MAX_DIALOGS, TELEGRAM_CURSOR_SCHEMA, WALK_BUDGET_MS, decodeDialogs, digestDialogs, encodeCursor, encodeDialog, parseCursor } from "./cursor";
import type { DialogCursor, SyncPass, TelegramCursor } from "./cursor";
import { mapMessage } from "./map";
import type { PurgeIndex } from "./plan";

export type WalkMode = "backfill" | "sync";

export interface WalkDeps {
  api: Pick<TelegramApi, "dialogs" | "messages">;
  self: TelegramUser;
  now: () => number;
  plan: PurgeIndex;
  dialogs: TelegramDialog[] | null;
  store: ReadonlyMap<string, string>;
}

export interface DialogListing {
  dialogs: TelegramDialog[];
  limitReached: boolean;
}

export interface WalkResult {
  batch: SyncBatch;
  floodUntil: number | null;
  listing: DialogListing | null;
  read: number;
  settled: boolean;
}

interface Working {
  dialogs: Record<string, DialogCursor>;
  phase: "backfill" | "synced";
  edit_watermark: number;
  pass: SyncPass | null;
}

interface Batch {
  events: CaptureEventInput[];
  observedAt: string;
  watermark: number;
  mode: WalkMode;
  read: number;
}

function fromStored(stored: TelegramCursor, dialogs: Record<string, DialogCursor>): Working {
  return { dialogs, phase: stored.phase, edit_watermark: stored.edit_watermark, pass: stored.pass };
}

/** Seeds watermark at walk start so edits arriving during backfill are caught on the first sync. */
function seedCursor(dialogs: TelegramDialog[], startedAt: number): Working {
  const entries: Record<string, DialogCursor> = {};
  for (const dialog of dialogs) {
    entries[dialog.peer_id] = {
      peer_type: dialog.peer_type,
      last_id: 0,
      exhausted: dialog.top_message_id === 0,
    };
  }
  return { dialogs: entries, phase: "backfill", edit_watermark: startedAt, pass: null };
}

function storeDelta(held: ReadonlyMap<string, string>, dialogs: Record<string, DialogCursor>): CursorStoreDelta | undefined {
  const delta: Record<string, string | null> = {};
  for (const [peer, entry] of Object.entries(dialogs)) {
    const value = encodeDialog(entry);
    if (held.get(peer) !== value) delta[peer] = value;
  }
  for (const peer of held.keys()) {
    if (!Object.hasOwn(dialogs, peer)) delta[peer] = null;
  }
  return Object.keys(delta).length === 0 ? undefined : delta;
}

function finish(
  cursor: Working,
  deps: WalkDeps,
  hasMore: boolean,
  events: CaptureEventInput[],
): { batch: SyncBatch; settled: boolean } {
  const delta = storeDelta(deps.store, cursor.dialogs);
  return {
    batch: {
      events,
      cursor: encodeCursor({
        schema: TELEGRAM_CURSOR_SCHEMA,
        phase: cursor.phase,
        edit_watermark: cursor.edit_watermark,
        pass: cursor.pass,
        map_digest: digestDialogs(cursor.dialogs),
        legacy_dialogs: null,
      }),
      ...(delta === undefined ? {} : { cursor_store: delta }),
      has_more: hasMore,
    },
    settled:
      cursor.phase === "synced" &&
      cursor.pass === null &&
      Object.values(cursor.dialogs).every((entry) => entry.exhausted),
  };
}

/** One bounded pass over dialogs; returned cursor never runs ahead of emitted events. */
export async function walk(cursorText: string | null, mode: WalkMode, deps: WalkDeps): Promise<WalkResult> {
  const began = deps.now();
  const stored = cursorText === null ? null : parseCursor(cursorText);
  const held = stored === null ? {} : (stored.legacy_dialogs ?? decodeDialogs(deps.store));
  if (mode === "backfill" && stored?.phase === "synced") {
    return { ...finish(fromStored(stored, held), deps, false, []), floodUntil: null, listing: null, read: 0 };
  }

  const lost = stored?.phase === "backfill" && Object.keys(held).length === 0;
  const starting = stored === null || lost || (mode === "sync" && stored.pass === null);
  let dialogs = starting ? null : deps.dialogs;
  let limitReached: boolean | null = null;
  if (dialogs === null) {
    try {
      dialogs = [];
      for await (const dialog of deps.api.dialogs(MAX_DIALOGS)) {
        dialogs.push(dialog);
        if (dialogs.length >= MAX_DIALOGS) break;
      }
      limitReached = dialogs.length >= MAX_DIALOGS;
    } catch (error) {
      const seconds = waitSeconds(error);
      if (seconds === null) throw error;
      return {
        batch: { events: [], cursor: cursorText, has_more: true },
        floodUntil: deps.now() + seconds * 1000,
        listing: null,
        read: 0,
        settled: false,
      };
    }
  }

  const cursor =
    stored === null || lost ? seedCursor(dialogs, Math.floor(deps.now() / 1000)) : fromStored(stored, held);
  const byPeer = new Map(dialogs.map((dialog) => [dialog.peer_id, dialog] as const));
  if (mode === "sync" && cursor.pass === null) {
    for (const dialog of dialogs) {
      cursor.dialogs[dialog.peer_id] ??= { peer_type: dialog.peer_type, last_id: 0, exhausted: false };
    }
    boundDialogs(cursor, byPeer);
    cursor.pass = { started_at: Math.floor(deps.now() / 1000), next_peer: null };
  }

  const batch: Batch = {
    events: [],
    observedAt: new Date(deps.now()).toISOString(),
    watermark: cursor.edit_watermark,
    mode,
    read: 0,
  };
  const resuming = stored?.pass?.next_peer != null;
  const keys = Object.keys(cursor.dialogs).sort();
  const resume = mode === "sync" ? (cursor.pass?.next_peer ?? null) : null;
  let stoppedAt: string | null = null;
  let floodUntil: number | null = null;
  let worked = 0;

  for (let i = resume === null ? 0 : Math.max(0, keys.indexOf(resume)); i < keys.length; i += 1) {
    const peer = keys[i]!;
    const dialogCursor = cursor.dialogs[peer];
    const dialog = byPeer.get(peer);
    if (dialogCursor === undefined || dialog === undefined || (mode === "backfill" && dialogCursor.exhausted)) {
      continue;
    }
    // Stop on a dialog boundary after >=1 dialog once batch wall budget is spent.
    if (worked > 0 && deps.now() - began >= WALK_BUDGET_MS) {
      stoppedAt = peer;
      break;
    }
    worked += 1;
    let partial: boolean;
    try {
      partial = await readDialog(deps, dialog, dialogCursor, batch);
    } catch (error) {
      const seconds = waitSeconds(error);
      if (seconds === null) throw error;
      floodUntil = deps.now() + seconds * 1000;
      stoppedAt = peer;
      break;
    }
    if (partial) {
      stoppedAt = peer;
      break;
    }
    stoppedAt = keys[i + 1] ?? null;
  }

  if (mode === "sync" && cursor.pass !== null) {
    if (stoppedAt === null) {
      // Keep watermark stable on no-op passes so idle syncs do not churn cursors.
      if (resuming || batch.read > 0 || batch.events.length > 0) cursor.edit_watermark = cursor.pass.started_at;
      cursor.pass = null;
    } else {
      cursor.pass = { ...cursor.pass, next_peer: stoppedAt };
    }
  }
  if (mode === "backfill" && Object.values(cursor.dialogs).every((entry) => entry.exhausted)) {
    cursor.phase = "synced";
  }

  const hasMore =
    floodUntil !== null ||
    cursor.pass !== null ||
    Object.entries(cursor.dialogs).some(([peer, entry]) => byPeer.has(peer) && !entry.exhausted);
  return {
    ...finish(cursor, deps, hasMore, batch.events),
    floodUntil,
    listing: limitReached === null ? null : { dialogs, limitReached },
    read: batch.read,
  };
}

/** Evicts unlisted dialogs (exhausted first) so stored cursors stay within MAX_DIALOGS. */
function boundDialogs(cursor: Working, listed: ReadonlyMap<string, TelegramDialog>): void {
  let overflow = Object.keys(cursor.dialogs).length - MAX_DIALOGS;
  if (overflow <= 0) return;
  const rank = (peer: string): number => (cursor.dialogs[peer]?.exhausted ? 0 : 1);
  const evictable = Object.keys(cursor.dialogs)
    .filter((peer) => !listed.has(peer))
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  for (const peer of evictable) {
    if (overflow <= 0) return;
    delete cursor.dialogs[peer];
    overflow -= 1;
  }
}

/** Returns true when the batch filled before finishing this dialog. */
async function readDialog(
  deps: WalkDeps,
  dialog: TelegramDialog,
  dialogCursor: DialogCursor,
  batch: Batch,
): Promise<boolean> {
  const collect = (message: TelegramMessage): void => {
    const event = mapMessage(message, dialog, deps.self, batch.observedAt);
    if (event === null) return;
    batch.events.push(event);
    deps.plan.record(event);
  };

  // Scan edits before advancing `last_id` so interrupted scans re-read the same window.
  if (batch.mode === "sync" && dialogCursor.last_id > 0) {
    const known = dialogCursor.last_id;
    for await (const message of deps.api.messages(dialog.peer_id, {
      min_id: Math.max(0, known - EDIT_WINDOW),
      max_id: known + 1,
      limit: EDIT_WINDOW,
    })) {
      if (message.edit_date !== undefined && message.edit_date > batch.watermark) {
        collect(message);
        if (batch.events.length >= BATCH_LIMIT) return true;
      }
    }
  }

  for (;;) {
    const from = dialogCursor.last_id;
    const want = BATCH_LIMIT - batch.events.length;
    let seen = 0;
    for await (const message of deps.api.messages(dialog.peer_id, { min_id: from, limit: want })) {
      seen += 1;
      batch.read += 1;
      collect(message);
      dialogCursor.last_id = Math.max(dialogCursor.last_id, message.id);
      if (batch.events.length >= BATCH_LIMIT) return true;
    }
    if (seen < want) {
      dialogCursor.exhausted = true;
      return false;
    }
    // Keep paging through skipped-only pages so an empty batch never masquerades as drained.
    if (batch.events.length > 0 || dialogCursor.last_id <= from) return false;
  }
}
