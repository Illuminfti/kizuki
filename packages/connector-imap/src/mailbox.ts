import { KizukiError, type CaptureEventInput, type Cursor, type SyncBatch } from "@kizuki/core";
import { cursorStoreDelta, loadCursor, wireCursor } from "./cursor";
import type { ImapFolderCursor } from "./cursor";
import { folderLabel, messageEvent, parseInternalDate, tombstoneEvent } from "./events";
import { MAX_COMMAND_BYTES } from "./imap/client";
import { ImapSession } from "./imap/session";
import type { MessageSummary, SessionOptions } from "./imap/session";
import { MAX_LINE_BYTES } from "./imap/tokenizer";
import type { StructurePart } from "./mime/structure";
import type { ImapState } from "./state";
import type { ImapDialer } from "./transport";
import { addUid, addUids, chunk, countUids, formatSet, parseSet, removeUid, uids } from "./uidset";

export const WINDOW = 1000;
export const BATCH = 200;
export const EXPUNGE_CHUNK = 500;
export const BODY_FETCH = 20;
export const MAX_PENDING = 1_000;

/** Scales body-fetch batch size so one command stays within `MAX_COMMAND_BYTES`. */
export function bodyFetchSize(maxMessageBytes: number): number {
  const perMessage = Math.max(1, maxMessageBytes) + MAX_LINE_BYTES;
  return Math.max(1, Math.min(BODY_FETCH, Math.floor(MAX_COMMAND_BYTES / perMessage)));
}

export interface WalkDeps {
  dial: ImapDialer;
  state: ImapState;
  now: () => Date;
  store: ReadonlyMap<string, string>;
  session?: SessionOptions;
}

export interface WalkResult {
  batch: SyncBatch;
  notes: string[];
}

interface FetchedBody {
  raw: Uint8Array;
  section: "" | "HEADER";
  structure?: StructurePart[];
}

interface FolderCtx {
  session: ImapSession;
  wire: string;
  display: string;
  entry: ImapFolderCursor;
  maxBytes: number;
  since: string | undefined;
  observedAt: string;
  remaining: () => number;
  tombstones: CaptureEventInput[];
  messages: CaptureEventInput[];
}

function group<T>(items: T[], size: number): T[][] {
  const groups: T[][] = [];
  for (let i = 0; i < items.length; i += size) groups.push(items.slice(i, i + size));
  return groups;
}

async function fetchBodiesFor(
  session: ImapSession,
  summaries: MessageSummary[],
  maxBytes: number,
): Promise<Map<number, FetchedBody>> {
  const bodies = new Map<number, FetchedBody>();
  const full = summaries.filter((s) => s.size <= maxBytes);
  const headerOnly = summaries.filter((s) => s.size > maxBytes);

  for (const batch of group(full, bodyFetchSize(maxBytes))) {
    const fetched = await session.fetchBodies(batch.map((s) => s.uid), "");
    const expected = new Map(batch.map((s) => [s.uid, s.size]));
    for (const [uid, raw] of fetched) {
      if (raw.byteLength !== expected.get(uid)) {
        throw new KizukiError("protocol", "server sent a body whose size disagreed with RFC822.SIZE");
      }
      bodies.set(uid, { raw, section: "" });
    }
  }
  for (const batch of group(headerOnly, BODY_FETCH)) {
    const ids = batch.map((s) => s.uid);
    const fetched = await session.fetchBodies(ids, "HEADER");
    const structures = await session.fetchStructures(ids);
    for (const [uid, raw] of fetched) {
      bodies.set(uid, { raw, section: "HEADER", structure: structures.get(uid) ?? [] });
    }
  }
  return bodies;
}

function initialEntry(uidvalidity: number, uidnext: number): ImapFolderCursor {
  return { uidvalidity, scan_from: 1, uidnext, known: "", pending: "", done: 1 >= uidnext };
}

function onOrAfter(internaldate: string, since: string | undefined): boolean {
  if (since === undefined) return true;
  const received = parseInternalDate(internaldate);
  return received === null || received >= `${since}T00:00:00.000Z`;
}

function emitMessages(
  ctx: FolderCtx,
  summaries: MessageSummary[],
  bodies: Map<number, FetchedBody>,
  onMissing?: (uid: number) => void,
): number[] {
  const read: number[] = [];
  for (const summary of summaries) {
    const body = bodies.get(summary.uid);
    if (body === undefined) {
      onMissing?.(summary.uid);
      continue;
    }
    ctx.messages.push(
      messageEvent({
        folderWire: ctx.wire,
        folderDisplay: ctx.display,
        uidvalidity: ctx.entry.uidvalidity,
        uid: summary.uid,
        internaldate: summary.internaldate,
        size: summary.size,
        raw: body.raw,
        section: body.section,
        ...(body.structure !== undefined ? { structure: body.structure } : {}),
        observedAt: ctx.observedAt,
      }),
    );
    read.push(summary.uid);
  }
  return read;
}

function emitTombstones(ctx: FolderCtx, candidateUids: Iterable<number>, uidvalidityReset = false): void {
  let known = parseSet(ctx.entry.known);
  for (const uid of candidateUids) {
    if (ctx.remaining() <= 0) break;
    ctx.tombstones.push(
      tombstoneEvent({
        folderWire: ctx.wire,
        folderDisplay: ctx.display,
        uidvalidity: ctx.entry.uidvalidity,
        uid,
        observedAt: ctx.observedAt,
        ...(uidvalidityReset ? { uidvalidityReset: true } : {}),
      }),
    );
    known = removeUid(known, uid);
  }
  ctx.entry.known = formatSet(known);
}

async function retryPending(ctx: FolderCtx): Promise<void> {
  const holes = parseSet(ctx.entry.pending);
  if (holes.length === 0) return;
  let pending = holes;
  for (const piece of chunk(holes, BODY_FETCH)) {
    if (ctx.remaining() <= 0) break;
    const requested = new Set(uids(parseSet(piece)));
    const summaries = (await ctx.session.fetchSummaries(piece)).filter((s) => requested.has(s.uid));
    const present = new Set(summaries.map((s) => s.uid));
    for (const uid of requested) {
      if (!present.has(uid)) pending = removeUid(pending, uid);
    }
    const selected = summaries.slice(0, ctx.remaining());
    const bodies = await fetchBodiesFor(ctx.session, selected, ctx.maxBytes);
    const read = emitMessages(ctx, selected, bodies);
    for (const uid of read) pending = removeUid(pending, uid);
    ctx.entry.known = formatSet(addUids(parseSet(ctx.entry.known), read));
  }
  ctx.entry.pending = formatSet(pending);
}

async function pageFolder(ctx: FolderCtx): Promise<void> {
  const { entry } = ctx;
  while (!entry.done && ctx.remaining() > 0) {
    const windowEnd = Math.min(entry.scan_from + WINDOW - 1, entry.uidnext - 1);
    // Bounded UID window only (never `n:*`, which echoes the last UID past the end).
    const summaries = (await ctx.session.fetchSummaries(`${entry.scan_from}:${windowEnd}`)).filter(
      (s) => s.uid >= entry.scan_from && s.uid <= windowEnd && onOrAfter(s.internaldate, ctx.since),
    );
    const selected = summaries.slice(0, ctx.remaining());
    const truncated = selected.length < summaries.length;
    const bodies = await fetchBodiesFor(ctx.session, selected, ctx.maxBytes);

    let pending = parseSet(entry.pending);
    const read = emitMessages(ctx, selected, bodies, (uid) => {
      if (countUids(pending) < MAX_PENDING) pending = addUid(pending, uid);
    });
    entry.pending = formatSet(pending);
    entry.known = formatSet(addUids(parseSet(entry.known), read));

    const lastSelected = selected[selected.length - 1];
    entry.scan_from = truncated && lastSelected !== undefined ? lastSelected.uid + 1 : windowEnd + 1;
    entry.done = entry.scan_from >= entry.uidnext;
    if (truncated) return;
  }
}

async function detectExpunges(ctx: FolderCtx): Promise<void> {
  for (const piece of chunk(parseSet(ctx.entry.known), EXPUNGE_CHUNK)) {
    if (ctx.remaining() <= 0) break;
    const present = new Set((await ctx.session.fetchSummaries(piece)).map((s) => s.uid));
    emitTombstones(ctx, [...uids(parseSet(piece))].filter((uid) => !present.has(uid)));
  }
}

export async function walkMailboxes(
  deps: WalkDeps,
  rawCursor: Cursor | null,
  mode: "backfill" | "sync",
): Promise<WalkResult> {
  const cursor = loadCursor(rawCursor, deps.store);
  const observedAt = deps.now().toISOString();
  const events: CaptureEventInput[] = [];
  const notes: string[] = [];
  let more = false;

  await ImapSession.withSession(deps.dial, deps.state, deps.session ?? {}, async (session) => {
    for (const wire of deps.state.folders) {
      const display = folderLabel(wire);
      const status = await session.examine(wire);
      const stored = cursor.folders[wire];
      const tombstones: CaptureEventInput[] = [];
      const messages: CaptureEventInput[] = [];
      const ctx: FolderCtx = {
        session,
        wire,
        display,
        entry: stored ?? initialEntry(status.uidvalidity, status.uidnext),
        maxBytes: deps.state.max_message_bytes,
        since: deps.state.since,
        observedAt,
        remaining: () => BATCH - (events.length + tombstones.length + messages.length),
        tombstones,
        messages,
      };

      const renumbered = stored !== undefined && stored.uidvalidity !== status.uidvalidity;
      if (renumbered) {
        emitTombstones(ctx, uids(parseSet(ctx.entry.known)), true);
        if (parseSet(ctx.entry.known).length > 0) {
          cursor.folders[wire] = ctx.entry;
          events.push(...tombstones);
          more = true;
          continue;
        }
        ctx.entry = initialEntry(status.uidvalidity, status.uidnext);
        notes.push(`uidvalidity changed: ${display}`);
      }

      const wasDone = ctx.entry.done && ctx.entry.scan_from >= status.uidnext;
      ctx.entry.uidnext = status.uidnext;
      ctx.entry.done = ctx.entry.scan_from >= status.uidnext;

      await retryPending(ctx);
      if (mode === "sync" && !renumbered) await detectExpunges(ctx);
      if (mode === "backfill" || !wasDone || renumbered) await pageFolder(ctx);

      const holes = countUids(parseSet(ctx.entry.pending));
      if (holes > 0) {
        notes.push(`message bodies not returned: ${display} (${holes})`);
        more = true;
      }
      if (!ctx.entry.done) more = true;

      cursor.folders[wire] = ctx.entry;
      events.push(...tombstones, ...messages);
    }
  });

  const delta = cursorStoreDelta(deps.store, cursor);
  return {
    batch: {
      events,
      cursor: wireCursor(cursor),
      ...(delta === undefined ? {} : { cursor_store: delta }),
      has_more: more || events.length >= BATCH,
    },
    notes,
  };
}
