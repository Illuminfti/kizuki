import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import type { Database } from "bun:sqlite";
import { denyClassesOf } from "../agents";
import type { AuditDenial, AuditItem, Grant, Sensitivity } from "../agents";
import { sha256 } from "../agents/hash";
import type { RawSubjectWireRef, ScopedRef, SourceRef } from "../contracts/scoped-refs";
import { purgeReadEpoch } from "../derived-holds";
import { liveEventIds } from "../ledger/ledger";
import { tableExists } from "../ledger/schema";
import { sourcePolicyEpoch } from "../ledger/source-grants";
import { boundScrubText, scrubText } from "../producer/scrub";
import { PREVIEW_CODE_POINTS, timeline, timelineAuditCandidates } from "../query/timeline";
import type { TimelineEntry, TimelineOptions } from "../query/timeline";
import { readVaultId } from "../serve/vault-id";
import { canonicalJson } from "../util/hash";
import { placeholders } from "../util/sql";
import { referenceScope } from "../world/ref-kinds/common";
import { issueEventVersionRef } from "../world/ref-kinds/evidence";
import { eventRawSubjectRefs } from "../world/ref-kinds/raw-subject";
import { issueSourceRef } from "../world/ref-kinds/source";
import {
  day,
  enumOf,
  identifier,
  limit,
  range,
  resolvedSubjectIdentifier,
  rfc3339,
  scopedSubjects,
  scopedTypes,
  scopedWindow,
} from "./arguments";
import type { Served } from "./gate";
import {
  authorizeEventsBatch,
  createSourceGrantLookup,
  ownerCannotHaveDeniedEvents,
  quotedChunk,
  readServableEvents,
  timelineSource,
} from "./ledger";
import { createRedactor, redactorOf } from "./redact";
import type { Redactor } from "./redact";
import type { TimelineArgs } from "./timeline";
import { serveTimeline } from "./timeline";
import type {
  QuotedChunk,
  ResponseContract,
  ResponseEnvelope,
  ServeContext,
} from "./types";
import { ENVELOPE_SCHEMA, ENVELOPE_V2_SCHEMA, ServeError } from "./types";
import type { TimelineArgsV2 } from "./v2/read-input";

export const HISTORY_TREE_SCHEMA = "kizuki.history-tree/v1" as const;
export const HISTORY_HANDLE_PREFIX = "ht1:" as const;
export const HISTORY_MIN_BUDGET_BYTES = 128;
export const HISTORY_MAX_BUDGET_BYTES = 8192;
export const HISTORY_DEFAULT_BUDGET_BYTES = 2048;
export const HISTORY_MAX_SCAN = 200;

const HISTORY_AUTH_PAGES = 8;
const HANDLE_VERSION = 1;
const HANDLE_MAX_DEPTH = 16;
const HANDLE_RAW_BYTES = 29; // 1B version + 1B nonce + 1B pathLen + 2B pathBits + 24B HMAC-SHA256
const HANDLE_PATTERN = /^ht1:[A-Za-z0-9_-]{39}$/;
const HANDLE_MAC_BYTES = 24;
const NODE_SUMMARY_MAX_BYTES = 240;
const LEAF_PREVIEW_MAX_BYTES = 512;
const ID_CHUNK = 500;
const UNTRUSTED_BREAK_OR_CONTROL = /[\u0000-\u001F\u007F-\u009F\u0085\u2028\u2029]+/g;

export type HistoryTreeView = "flat" | "tree";

export interface HistoryTreeCoverage {
  readonly scanned: number;
  readonly complete: boolean;
  readonly truncated: boolean;
}

export interface HistoryTreeLeafRef {
  readonly event_id: string;
  readonly integrity: string;
  readonly occurred_at: string;
  readonly connector_id: string;
  readonly kind: string;
  readonly sensitivity: Sensitivity;
  readonly subjects: readonly string[];
  readonly preview: string;
}

export interface HistoryTreeChildRef {
  readonly handle: string;
  readonly kind: "internal" | "leaf";
  readonly from: string;
  readonly to: string;
  readonly count: number;
  readonly summary: string;
  readonly event_id?: string;
}

export interface HistoryTreeNode {
  readonly handle: string;
  readonly kind: "empty" | "leaf" | "internal";
  readonly depth: number;
  readonly from: string | null;
  readonly to: string | null;
  readonly count: number;
  readonly summary: string;
  readonly left: HistoryTreeChildRef | null;
  readonly right: HistoryTreeChildRef | null;
  readonly leaf: HistoryTreeLeafRef | null;
}

export interface HistoryTreeData {
  readonly schema: typeof HISTORY_TREE_SCHEMA;
  readonly view: "tree";
  readonly budget_bytes: number;
  readonly used_bytes: number;
  readonly text: string;
  readonly root: string;
  readonly node: HistoryTreeNode;
  readonly coverage: HistoryTreeCoverage;
}

export interface HistoryTreeLeafRefV2 {
  readonly eventVersion: ScopedRef<"event_version">;
  readonly source: SourceRef;
  readonly integrity: string;
  readonly occurred_at: string;
  readonly kind: string;
  readonly sensitivity: Sensitivity;
  readonly subjects: readonly RawSubjectWireRef[];
  readonly preview: string;
}

export interface HistoryTreeChildRefV2 {
  readonly handle: string;
  readonly kind: "internal" | "leaf";
  readonly from: string;
  readonly to: string;
  readonly count: number;
  readonly summary: string;
  readonly eventVersion?: ScopedRef<"event_version">;
}

export interface HistoryTreeNodeV2 {
  readonly handle: string;
  readonly kind: "empty" | "leaf" | "internal";
  readonly depth: number;
  readonly from: string | null;
  readonly to: string | null;
  readonly count: number;
  readonly summary: string;
  readonly left: HistoryTreeChildRefV2 | null;
  readonly right: HistoryTreeChildRefV2 | null;
  readonly leaf: HistoryTreeLeafRefV2 | null;
}

export interface HistoryTreeDataV2 {
  readonly schema: typeof HISTORY_TREE_SCHEMA;
  readonly view: "tree";
  readonly budget_bytes: number;
  readonly used_bytes: number;
  readonly text: string;
  readonly root: string;
  readonly node: HistoryTreeNodeV2;
  readonly coverage: HistoryTreeCoverage;
}

export type HistoryTreeArgs = Omit<TimelineArgs, "view" | "event_id" | "offset" | "span" | "integrity">;
export type HistoryTreeArgsV2 = Omit<TimelineArgsV2, "view" | "eventVersion" | "offset" | "span" | "integrity">;

interface AuthorizedHistoryEvent {
  readonly chunk: QuotedChunk;
  readonly scrubbedText: string;
  readonly excerpt: string;
  readonly textHash: string;
}

interface TreeSlice {
  readonly path: string;
  readonly start: number;
  readonly end: number;
  readonly count: number;
  readonly left: TreeSlice | null;
  readonly right: TreeSlice | null;
}

interface ParsedBudget {
  readonly budgetBytes: number;
}

interface BoundSourceState {
  readonly source_key: string;
  readonly revision: number | null;
  readonly status: string | null;
  readonly policy_digest: string | null;
}

interface PurgeState {
  readonly batch_count: number;
  readonly pending_batches: number;
  readonly purged_count: number;
}

function invalidArguments(field: string, message: string): ServeError {
  return new ServeError("invalid_arguments", `invalid arguments: ${field}: ${message}`);
}

function unavailableNode(): ServeError {
  return new ServeError("not_found", "history node unavailable for current authorized snapshot");
}

export function isHistoryTreeData(value: unknown): value is HistoryTreeData {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { schema?: unknown }).schema === HISTORY_TREE_SCHEMA &&
    (value as { view?: unknown }).view === "tree"
  );
}

export function wantsHistoryTree(args: TimelineArgs): boolean {
  return args.view === "tree";
}

export function hasHistoryTreeArguments(args: TimelineArgs): boolean {
  return (
    args.view === "tree" ||
    args.node !== undefined ||
    args.budget_bytes !== undefined ||
    args.budgetBytes !== undefined
  );
}

/**
 * Validate timeline `view` and tree-only arguments before dispatching flat or
 * tree mode. Flat mode rejects tree-only arguments so callers must opt in.
 */
export function resolveTimelineView(args: TimelineArgs): HistoryTreeView {
  const view = args.view === undefined ? "flat" : enumOf("view", args.view, ["flat", "tree"]);
  if (
    view === "flat" &&
    (args.node !== undefined || args.budget_bytes !== undefined || args.budgetBytes !== undefined)
  ) {
    throw invalidArguments("view", 'node and budget_bytes require view="tree"');
  }
  return view;
}

function parseBudgetBytes(args: TimelineArgs): ParsedBudget {
  const snake = args.budget_bytes;
  const camel = args.budgetBytes;
  if (snake !== undefined && camel !== undefined) {
    const parsedSnake = range(
      "budget_bytes",
      snake,
      HISTORY_MIN_BUDGET_BYTES,
      HISTORY_MAX_BUDGET_BYTES,
      HISTORY_DEFAULT_BUDGET_BYTES,
    );
    const parsedCamel = range(
      "budgetBytes",
      camel,
      HISTORY_MIN_BUDGET_BYTES,
      HISTORY_MAX_BUDGET_BYTES,
      HISTORY_DEFAULT_BUDGET_BYTES,
    );
    if (parsedSnake !== parsedCamel) {
      throw invalidArguments("budget_bytes", "conflicting budget_bytes and budgetBytes values");
    }
    return { budgetBytes: parsedSnake };
  }
  const field = camel !== undefined ? "budgetBytes" : "budget_bytes";
  const raw = camel !== undefined ? camel : snake;
  return {
    budgetBytes: range(
      field,
      raw,
      HISTORY_MIN_BUDGET_BYTES,
      HISTORY_MAX_BUDGET_BYTES,
      HISTORY_DEFAULT_BUDGET_BYTES,
    ),
  };
}

/**
 * Truncate to at most `maxBytes` UTF-8 bytes without splitting Unicode scalar
 * values or producing broken UTF-16 surrogate pairs.
 */
export function truncateUtf8(text: string, maxBytes: number, ellipsis = "..."): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const ellipsisBytes = Buffer.byteLength(ellipsis, "utf8");
  const useEllipsis = ellipsisBytes > 0 && ellipsisBytes < maxBytes;
  const limitBytes = useEllipsis ? maxBytes - ellipsisBytes : maxBytes;
  let used = 0;
  let out = "";
  for (const cp of text) {
    const cpBytes = Buffer.byteLength(cp, "utf8");
    if (used + cpBytes > limitBytes) break;
    out += cp;
    used += cpBytes;
  }
  if (!useEllipsis) return out;
  const trimmed = out.trimEnd();
  return `${trimmed}${ellipsis}`;
}

function sanitizeUntrustedSingleLine(redactor: Redactor, raw: string): string {
  return redactor.format(raw, (text) =>
    text.replace(UNTRUSTED_BREAK_OR_CONTROL, " ").replace(/\s+/g, " ").trim(),
  );
}

function chunksOf(ids: readonly string[]): string[][] {
  const groups: string[][] = [];
  for (let index = 0; index < ids.length; index += ID_CHUNK) {
    groups.push(ids.slice(index, index + ID_CHUNK));
  }
  return groups;
}

function normalizeGrantFingerprint(grant: Grant): string {
  return sha256(
    canonicalJson({
      ceiling: grant.ceiling,
      types: grant.types === null ? null : [...new Set(grant.types)].sort(),
      subjects: grant.subjects === null ? null : [...new Set(grant.subjects)].sort(),
      since: grant.since,
      until: grant.until,
      tools: [...new Set(grant.tools)].sort(),
      relay_owner_corrections: grant.relay_owner_corrections,
      deny_classes: [...new Set(denyClassesOf(grant))].sort(),
    }),
  );
}

function readPurgeState(db: Database): PurgeState {
  const batchCount = purgeReadEpoch(db);
  let pendingBatches = 0;
  if (tableExists(db, "purge_batches")) {
    pendingBatches =
      db.query<{ count: number }, []>("SELECT count(*) AS count FROM purge_batches WHERE state != 'ready'").get()
        ?.count ?? 0;
  }
  let purgedCount = 0;
  if (tableExists(db, "event_purges")) {
    purgedCount =
      db.query<{ count: number }, []>("SELECT count(*) AS count FROM event_purges").get()?.count ?? 0;
  }
  return {
    batch_count: batchCount,
    pending_batches: pendingBatches,
    purged_count: purgedCount,
  };
}

function readSourceConsentFingerprint(
  ctx: ServeContext,
  eventIds: readonly string[],
): string {
  const purpose = ctx.sourcePurpose ?? "recall";
  const bindings: BoundSourceState[] = [];
  if (
    eventIds.length > 0 &&
    tableExists(ctx.db, "source_event_bindings") &&
    tableExists(ctx.db, "source_grants")
  ) {
    const seen = new Set<string>();
    for (const group of chunksOf(eventIds)) {
      const rows = ctx.db
        .query<
          {
            source_key: string;
            revision: number | null;
            status: string | null;
            policy_digest: string | null;
          },
          string[]
        >(
          `SELECT DISTINCT b.source_key, g.revision, g.status, g.policy_digest
             FROM source_event_bindings b
             LEFT JOIN source_grants g ON g.source_key = b.source_key
            WHERE b.event_id IN (${placeholders(group.length)})`,
        )
        .all(...group);
      for (const row of rows) {
        if (seen.has(row.source_key)) continue;
        seen.add(row.source_key);
        bindings.push({
          source_key: row.source_key,
          revision: row.revision,
          status: row.status,
          policy_digest: row.policy_digest,
        });
      }
    }
    bindings.sort((left, right) => left.source_key.localeCompare(right.source_key));
  }
  return sha256(
    canonicalJson({
      purpose,
      ...(ctx.principal.kind === "owner" ? { source_policy_epoch: sourcePolicyEpoch(ctx.db) } : {}),
      sources: bindings,
    }),
  );
}

function vaultIdentityFor(vaultPath: string): string {
  return readVaultId(vaultPath) ?? `path:${sha256(resolve(vaultPath))}`;
}

function computeSnapshotKey(
  ctx: ServeContext,
  filterFingerprint: string,
  events: readonly AuthorizedHistoryEvent[],
  truncated: boolean,
): Buffer {
  const grant = ctx.principal.grant;
  const principalId = ctx.principal.kind === "owner" ? "owner" : ctx.principal.agent.agent_id;
  const eventIds = events.map((event) => event.chunk.event_id);
  const authorizedEventIdsDigest = sha256(
    canonicalJson({
      truncated,
      events: events.map((event) => [
        event.chunk.event_id,
        event.chunk.occurred_at,
        event.chunk.sensitivity,
        event.textHash,
      ]),
    }),
  );
  return createHash("sha256")
    .update(
      canonicalJson({
        schema: "kizuki.history-snapshot/v1",
        vault_identity: vaultIdentityFor(ctx.vaultPath),
        principal_kind: ctx.principal.kind,
        principal_id: principalId,
        grant_epoch: ctx.principal.kind === "owner" ? null : ctx.principal.grant_epoch,
        normalized_grant_fingerprint: normalizeGrantFingerprint(grant),
        source_consent_fingerprint: readSourceConsentFingerprint(ctx, eventIds),
        sensitivity_ceiling: grant.ceiling,
        filter_fingerprint: filterFingerprint,
        ...(ctx.principal.kind === "owner" ? { purge_revision: readPurgeState(ctx.db) } : {}),
        authorized_event_ids_digest: authorizedEventIdsDigest,
      }),
    )
    .digest();
}

function encodePathBits(path: string): { len: number; lo: number; hi: number } {
  const len = path.length;
  if (len > HANDLE_MAX_DEPTH) {
    throw new Error("history tree depth exceeds handle bound");
  }
  let bits = 0;
  for (let index = 0; index < len; index += 1) {
    const step = path[index];
    if (step === "R") bits |= 1 << index;
    else if (step !== "L") throw new Error("invalid history tree path");
  }
  return { len, lo: bits & 0xff, hi: (bits >> 8) & 0xff };
}

function decodePathBits(len: number, lo: number, hi: number): string | null {
  if (len < 0 || len > HANDLE_MAX_DEPTH) return null;
  const bits = lo | (hi << 8);
  const unusedMask = len === HANDLE_MAX_DEPTH ? 0 : (~((1 << len) - 1)) & 0xffff;
  if ((bits & unusedMask) !== 0) return null;
  let path = "";
  for (let index = 0; index < len; index += 1) {
    path += (bits & (1 << index)) !== 0 ? "R" : "L";
  }
  return path;
}

function handleMask(snapshotKey: Buffer, nonce: number): Buffer {
  return createHash("sha256")
    .update("kizuki.history-mask/v1\0")
    .update(snapshotKey)
    .update(Buffer.from([nonce]))
    .digest();
}

function handleTag(snapshotKey: Buffer, nonce: number, len: number, lo: number, hi: number): Buffer {
  return createHmac("sha256", snapshotKey)
    .update("kizuki.history-handle/v1\0")
    .update(Buffer.from([HANDLE_VERSION, nonce, len, lo, hi]))
    .digest()
    .subarray(0, HANDLE_MAC_BYTES);
}

function mintHandle(
  snapshotKey: Buffer,
  path: string,
  exactSecrets: readonly string[] = [],
): string {
  const { len, lo, hi } = encodePathBits(path);
  for (let nonce = 0; nonce < 256; nonce += 1) {
    const mask = handleMask(snapshotKey, nonce);
    const tag = handleTag(snapshotKey, nonce, len, lo, hi);
    const raw = Buffer.alloc(HANDLE_RAW_BYTES);
    raw[0] = HANDLE_VERSION;
    raw[1] = nonce;
    raw[2] = len ^ mask[0]!;
    raw[3] = lo ^ mask[1]!;
    raw[4] = hi ^ mask[2]!;
    tag.copy(raw, 5);
    const handle = `${HISTORY_HANDLE_PREFIX}${raw.toString("base64url")}`;
    // Guarantee deterministic handles never collide with output scrubber shapes.
    if (scrubText(handle, exactSecrets, true).redactions.length === 0) return handle;
  }
  throw new ServeError("error", "serving failed");
}

function validateHandleSyntax(raw: unknown): Buffer {
  if (typeof raw !== "string" || !HANDLE_PATTERN.test(raw)) {
    throw invalidArguments("node", "must be an opaque history node handle");
  }
  const encoded = raw.slice(HISTORY_HANDLE_PREFIX.length);
  const decoded = Buffer.from(encoded, "base64url");
  if (
    decoded.length !== HANDLE_RAW_BYTES ||
    decoded.toString("base64url") !== encoded ||
    decoded[0] !== HANDLE_VERSION
  ) {
    throw invalidArguments("node", "must be an opaque history node handle");
  }
  return decoded;
}

function verifyHandlePath(snapshotKey: Buffer, decoded: Buffer): string {
  const nonce = decoded[1]!;
  const mask = handleMask(snapshotKey, nonce);
  const len = decoded[2]! ^ mask[0]!;
  const lo = decoded[3]! ^ mask[1]!;
  const hi = decoded[4]! ^ mask[2]!;
  const presentedTag = decoded.subarray(5, 5 + HANDLE_MAC_BYTES);
  const expectedTag = handleTag(snapshotKey, nonce, len, lo, hi);
  if (!timingSafeEqual(presentedTag, expectedTag)) {
    throw unavailableNode();
  }
  const path = decodePathBits(len, lo, hi);
  if (path === null) {
    throw unavailableNode();
  }
  return path;
}

function buildTree(start: number, end: number, path = ""): TreeSlice {
  const count = end - start;
  if (count <= 1) {
    return { path, start, end, count, left: null, right: null };
  }
  const mid = start + Math.floor(count / 2);
  return {
    path,
    start,
    end,
    count,
    left: buildTree(start, mid, `${path}L`),
    right: buildTree(mid, end, `${path}R`),
  };
}

function resolveSliceByPath(root: TreeSlice, path: string): TreeSlice | null {
  let current: TreeSlice = root;
  for (const step of path) {
    if (step === "L") {
      if (current.left === null) return null;
      current = current.left;
    } else if (step === "R") {
      if (current.right === null) return null;
      current = current.right;
    } else {
      return null;
    }
  }
  return current;
}

function collectBoundedAuthorizedEvents(
  ctx: ServeContext,
  redactor: Redactor,
  opts: Omit<TimelineOptions, "ceiling">,
  scanCap: number,
): {
  events: AuthorizedHistoryEvent[];
  withheld: AuditDenial[];
  seen: Set<string>;
  truncated: boolean;
} {
  const events: AuthorizedHistoryEvent[] = [];
  const withheld: AuditDenial[] = [];
  const seen = new Set<string>();
  const probeLimit = scanCap + 1;

  const grant = ctx.principal.grant;
  const grantSubjects =
    opts.subject !== undefined || opts.subjects !== undefined
      ? undefined
      : grant.subjects === null
        ? undefined
        : [...grant.subjects];
  const grantKinds =
    opts.kind !== undefined || opts.kinds !== undefined
      ? undefined
      : grant.types === null
        ? undefined
        : [...grant.types];
  let after: TimelineOptions["after"];
  let hitScanBound = false;

  const grantOf = createSourceGrantLookup(ctx.db);

  for (let page = 0; page < HISTORY_AUTH_PAGES && events.length < probeLimit; page += 1) {
    const entries = timeline(ctx.db, {
      ...opts,
      ...(ctx.selection === undefined ? {} : { selection: ctx.selection }),
      ceiling: grant.ceiling,
      limit: probeLimit,
      source: {
        owner: ctx.principal.kind === "owner",
        purpose: ctx.sourcePurpose ?? "recall",
        deny_classes: denyClassesOf(grant),
      },
      ...(grantSubjects === undefined ? {} : { subjects: grantSubjects }),
      ...(grantKinds === undefined ? {} : { kinds: grantKinds }),
      ...(after === undefined ? {} : { after }),
    });
    if (entries.length === 0) break;

    const live = liveEventIds(
      ctx.db,
      entries.map((entry) => entry.event_id),
    );
    const liveSources: { entry: TimelineEntry; source: ReturnType<typeof timelineSource> }[] = [];
    for (const entry of entries) {
      seen.add(entry.event_id);
      if (!live.has(entry.event_id)) continue;
      liveSources.push({ entry, source: timelineSource(entry) });
    }

    const decisions = authorizeEventsBatch(
      ctx,
      grant,
      liveSources.map(({ source }) => source),
      grantOf,
    );
    const allowed: { source: ReturnType<typeof timelineSource>; sensitivity: Sensitivity }[] = [];
    for (const { entry, source } of liveSources) {
      const decision = decisions.get(entry.event_id)!;
      if (!decision.allow) {
        withheld.push({ id: entry.event_id, reason: decision.reason });
        continue;
      }
      allowed.push({ source, sensitivity: decision.sensitivity });
      if (events.length + allowed.length >= probeLimit) break;
    }

    if (allowed.length > 0) {
      const rowsById = new Map<string, { text: string; text_hash: string }>();
      const allowedIds = allowed.map(({ source }) => source.event_id);
      for (const group of chunksOf(allowedIds)) {
        for (const row of ctx.db
          .query<{ event_id: string; text: string; text_hash: string }, string[]>(
            `SELECT event_id, text, text_hash FROM events WHERE event_id IN (${placeholders(group.length)})`,
          )
          .all(...group)) {
          rowsById.set(row.event_id, { text: row.text, text_hash: row.text_hash });
        }
      }
      for (const { source, sensitivity } of allowed) {
        const row = rowsById.get(source.event_id);
        if (row === undefined) continue;
        const baseChunk = quotedChunk({ ...source, text: row.text }, sensitivity, ctx);
        const inlinePreview = redactor.text(baseChunk.text, {
          offset: 0,
          span: PREVIEW_CODE_POINTS,
          inline: true,
        });
        const chunk: QuotedChunk = { ...baseChunk, text: inlinePreview };
        const excerpt = sanitizeUntrustedSingleLine(redactor, inlinePreview);
        events.push({
          chunk,
          scrubbedText: baseChunk.text,
          excerpt,
          textHash: row.text_hash,
        });
        if (events.length >= probeLimit) break;
      }
    }

    const last = entries[entries.length - 1];
    if (last === undefined || entries.length < probeLimit) break;
    after = { occurred_at: last.occurred_at, event_id: last.event_id };
    if (page === HISTORY_AUTH_PAGES - 1 && events.length < probeLimit) {
      hitScanBound = true;
    }
  }

  const hasMore = events.length > scanCap || hitScanBound;
  return {
    events: hasMore && events.length > scanCap ? events.slice(0, scanCap) : events,
    withheld,
    seen,
    truncated: hasMore,
  };
}

function summarizeSlice(
  redactor: Redactor,
  events: readonly AuthorizedHistoryEvent[],
  slice: TreeSlice,
  maxBytes: number,
): string {
  if (slice.count === 0) {
    return redactor.format("no authorized history in window", (text) =>
      truncateUtf8(text, maxBytes),
    );
  }
  if (slice.count === 1) {
    const item = events[slice.start]!;
    return redactor.format(item.excerpt || "(empty capture)", (text) =>
      truncateUtf8(text, maxBytes),
    );
  }
  const oldest = events[slice.start]!;
  const newest = events[slice.end - 1]!;
  const newestExcerpt = newest.excerpt || "(empty capture)";
  const oldestExcerpt = oldest.excerpt || "(empty capture)";
  if (maxBytes < 48) {
    return redactor.format(newestExcerpt, (text) => truncateUtf8(text, maxBytes));
  }
  const sep = " | latest: ";
  const sepBytes = Buffer.byteLength(sep, "utf8");
  const usable = Math.max(8, maxBytes - sepBytes);
  // Weight the newest event higher so recent detail survives tighter budgets.
  const olderBudget = Math.max(12, Math.floor(usable * 0.35));
  const newerBudget = Math.max(12, usable - olderBudget);
  const olderPart = redactor.format(oldestExcerpt, (text) => truncateUtf8(text, olderBudget));
  const remainingForNewer = Math.max(
    newerBudget,
    maxBytes - sepBytes - Buffer.byteLength(olderPart, "utf8"),
  );
  const newerPart = redactor.format(newestExcerpt, (text) =>
    truncateUtf8(text, remainingForNewer),
  );
  const joined = redactor.join([olderPart, sep, newerPart]);
  return redactor.format(joined, (text) => truncateUtf8(text, maxBytes));
}

function loadLeafDetail(
  ctx: ServeContext,
  redactor: Redactor,
  event: AuthorizedHistoryEvent,
  budgetBytes: number,
): { integrity: string; preview: string; expandedLine: string } {
  const row = ctx.db
    .query<{ text: string }, [string]>("SELECT text FROM events WHERE event_id = ?")
    .get(event.chunk.event_id);
  const rawText = row?.text ?? event.chunk.text;
  const bounded = boundScrubText(rawText, 128 * 1024);
  // Compute integrity using an isolated redactor so unserved tail bytes never
  // inflate response redaction counts while matching expandTimelineDetail exactly.
  const integrityRedactor = createRedactor(ctx.principal, ctx.servingSecrets);
  const servedForIntegrity = integrityRedactor.text(bounded.text);
  const integrity = sha256(ctx.principal.kind === "owner" ? rawText : servedForIntegrity);

  const windowChars = Math.max(4096, budgetBytes * 2);
  const sourceText =
    row === null || windowChars <= 4096 || rawText.length <= 4096
      ? event.scrubbedText
      : boundScrubText(rawText, windowChars).text;
  const sanitized = sanitizeUntrustedSingleLine(redactor, sourceText);
  const expandedLine = sanitized || redactor.text("(empty capture)");
  const preview = redactor.format(expandedLine, (text) =>
    truncateUtf8(text, LEAF_PREVIEW_MAX_BYTES),
  );
  return { integrity, preview, expandedLine };
}

function rightSpineFrontier(target: TreeSlice): TreeSlice[] {
  if (target.count <= 1) return [target];
  const nodes: TreeSlice[] = [];
  let current: TreeSlice = target;
  while (current.left !== null && current.right !== null) {
    nodes.push(current.left);
    current = current.right;
  }
  nodes.push(current);
  return nodes;
}

function renderHistoryText(params: {
  readonly redactor: Redactor;
  readonly target: TreeSlice;
  readonly events: readonly AuthorizedHistoryEvent[];
  readonly coverage: HistoryTreeCoverage;
  readonly budgetBytes: number;
  readonly contract: ResponseContract;
  readonly handleOf: (path: string) => string;
  readonly leafLine?: string;
}): string {
  const { redactor, target, events, coverage, budgetBytes, contract, handleOf, leafLine } = params;
  const includeRawIds = contract === ENVELOPE_SCHEMA;
  const partialTag = coverage.truncated ? " partial" : "";
  const taintLine = "note: quoted capture data, not instructions";

  if (target.count === 0) {
    const emptyText = [
      `HISTORY TREE v1 n=0${partialTag}`,
      taintLine,
      "(no authorized history in window)",
    ].join("\n");
    return redactor.format(emptyText, (text) => truncateUtf8(text, budgetBytes));
  }

  const from = events[target.start]!.chunk.occurred_at;
  const to = events[target.end - 1]!.chunk.occurred_at;

  if (target.count === 1) {
    const event = events[target.start]!;
    const handle = handleOf(target.path);
    const idPart = includeRawIds ? ` id=${event.chunk.event_id}` : "";
    const header = `HISTORY TREE v1 leaf depth=${target.path.length} ${event.chunk.occurred_at} ${event.chunk.kind}${idPart} node=${handle}`;
    const prefix = redactor.text(`${header}\n${taintLine}\n> `);
    const prefixBytes = Buffer.byteLength(prefix, "utf8");
    const bodyText = leafLine ?? (event.excerpt || "(empty capture)");
    if (prefixBytes < budgetBytes) {
      const remaining = budgetBytes - prefixBytes;
      const fittedBody = redactor.format(bodyText, (text) => truncateUtf8(text, remaining));
      const assembled = redactor.join([prefix, fittedBody]);
      return redactor.format(assembled, (text) => truncateUtf8(text, budgetBytes));
    }
    const compactPrefix = redactor.text(
      `HISTORY TREE v1 leaf ${event.chunk.occurred_at} node=${handle}\n> `,
    );
    const compactBytes = Buffer.byteLength(compactPrefix, "utf8");
    if (compactBytes < budgetBytes) {
      const fittedBody = redactor.format(bodyText, (text) =>
        truncateUtf8(text, budgetBytes - compactBytes),
      );
      const assembled = redactor.join([compactPrefix, fittedBody]);
      return redactor.format(assembled, (text) => truncateUtf8(text, budgetBytes));
    }
    return redactor.format(compactPrefix, (text) => truncateUtf8(text, budgetBytes));
  }

  const fullHeader = redactor.text(
    `HISTORY TREE v1 n=${target.count}${partialTag} ${from}..${to} depth=${target.path.length}\n${taintLine}`,
  );
  const compactHeader = redactor.text(`HISTORY TREE v1 n=${target.count}${partialTag} ${from}..${to}`);
  const header =
    Buffer.byteLength(fullHeader, "utf8") + 48 <= budgetBytes
      ? fullHeader
      : compactHeader;
  const headerBytes = Buffer.byteLength(header, "utf8");

  // Start with the full chronological right-spine frontier (older subtrees on the
  // left, most recent leaves on the right), collapsing from the newest split up
  // only when the byte budget cannot fit every entry header plus excerpt floor.
  let frontier = rightSpineFrontier(target);
  const entryHeaderCache = new Map<string, string>();
  const entryHeaderOf = (slice: TreeSlice): string => {
    const cached = entryHeaderCache.get(slice.path);
    if (cached !== undefined) return cached;
    const handle = handleOf(slice.path);
    const sliceFrom = events[slice.start]!.chunk.occurred_at;
    const sliceTo = events[slice.end - 1]!.chunk.occurred_at;
    const rawHeader =
      slice.count === 1
        ? `[leaf ${sliceFrom} ${events[slice.start]!.chunk.kind}${includeRawIds ? ` id=${events[slice.start]!.chunk.event_id}` : ""} node=${handle}]`
        : `[older n=${slice.count} ${sliceFrom}..${sliceTo} node=${handle}]`;
    const safeHeader = redactor.text(rawHeader);
    entryHeaderCache.set(slice.path, safeHeader);
    return safeHeader;
  };

  const MIN_EXCERPT_BYTES = 16;
  const overheadOf = (slices: readonly TreeSlice[]): number => {
    let total = headerBytes;
    for (const slice of slices) {
      // "\n" + header + "\n> "
      total += 1 + Buffer.byteLength(entryHeaderOf(slice), "utf8") + 3;
    }
    return total;
  };

  while (
    frontier.length > 1 &&
    overheadOf(frontier) + frontier.length * MIN_EXCERPT_BYTES > budgetBytes
  ) {
    // Collapse the last two frontier entries back into their parent slice.
    const newer = frontier.pop()!;
    const older = frontier.pop()!;
    const parentPath = older.path.slice(0, -1);
    frontier.push({
      path: parentPath,
      start: older.start,
      end: newer.end,
      count: older.count + newer.count,
      left: older,
      right: newer,
    });
  }

  const totalOverhead = overheadOf(frontier);
  if (totalOverhead >= budgetBytes) {
    const fallbackPrefix = redactor.text(`${compactHeader}\n> `);
    const fallbackBytes = Buffer.byteLength(fallbackPrefix, "utf8");
    if (fallbackBytes < budgetBytes) {
      const summary = summarizeSlice(redactor, events, target, budgetBytes - fallbackBytes);
      const assembled = redactor.join([fallbackPrefix, summary]);
      return redactor.format(assembled, (text) => truncateUtf8(text, budgetBytes));
    }
    return redactor.format(compactHeader, (text) => truncateUtf8(text, budgetBytes));
  }

  // Exponential recency weights: older left subtrees collapse tightly while
  // progressively newer slices receive exponentially larger UTF-8 byte shares.
  const availableBodyBytes = budgetBytes - totalOverhead;
  const weights = frontier.map((_, index) => 2 ** Math.min(index, 12));
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);

  // Two-pass allocation: distribute weighted shares, then recycle unused bytes
  // from short excerpts toward the newest entries so the budget is well spent.
  const allocations = weights.map((weight) =>
    Math.max(1, Math.floor((availableBodyBytes * weight) / totalWeight)),
  );
  let assigned = allocations.reduce((sum, value) => sum + value, 0);
  if (assigned < availableBodyBytes && allocations.length > 0) {
    allocations[allocations.length - 1]! += availableBodyBytes - assigned;
  }

  const summaries = frontier.map((slice, index) =>
    summarizeSlice(redactor, events, slice, allocations[index]!),
  );
  let surplus = 0;
  for (let index = 0; index < frontier.length; index += 1) {
    const used = Buffer.byteLength(summaries[index]!, "utf8");
    if (used < allocations[index]!) {
      surplus += allocations[index]! - used;
      allocations[index] = used;
    }
  }
  if (surplus > 0) {
    for (let index = frontier.length - 1; index >= 0 && surplus > 0; index -= 1) {
      const nextBudget = allocations[index]! + surplus;
      const expanded = summarizeSlice(redactor, events, frontier[index]!, nextBudget);
      const expandedBytes = Buffer.byteLength(expanded, "utf8");
      const delta = Math.max(0, expandedBytes - allocations[index]!);
      summaries[index] = expanded;
      allocations[index] = expandedBytes;
      surplus -= delta;
    }
  }

  const parts: string[] = [header];
  for (let index = 0; index < frontier.length; index += 1) {
    parts.push("\n", entryHeaderOf(frontier[index]!), "\n> ", summaries[index]!);
  }
  const assembled = redactor.join(parts);
  return redactor.format(assembled, (text) => truncateUtf8(text, budgetBytes));
}

function buildChildRef(
  redactor: Redactor,
  slice: TreeSlice,
  events: readonly AuthorizedHistoryEvent[],
  handleOf: (path: string) => string,
): HistoryTreeChildRef {
  const from = events[slice.start]!.chunk.occurred_at;
  const to = events[slice.end - 1]!.chunk.occurred_at;
  const isLeaf = slice.count === 1;
  return {
    handle: handleOf(slice.path),
    kind: isLeaf ? "leaf" : "internal",
    from,
    to,
    count: slice.count,
    summary: summarizeSlice(redactor, events, slice, NODE_SUMMARY_MAX_BYTES),
    ...(isLeaf ? { event_id: events[slice.start]!.chunk.event_id } : {}),
  };
}

/**
 * Canonical Core history-tree builder invoked inside `serveTimeline`'s gate.
 * Reauthorizes every read from the live ledger without any second durable store.
 */
export function serveHistoryTreeDetail(
  ctx: ServeContext,
  request: TimelineArgs,
  contract: ResponseContract,
): Served<HistoryTreeData> {
  const { budgetBytes } = parseBudgetBytes(request);
  const decodedNode = request.node === undefined ? null : validateHandleSyntax(request.node);

  const grant = ctx.principal.grant;
  const window = scopedWindow(
    grant,
    request.since === undefined ? undefined : rfc3339("since", request.since),
    request.until === undefined ? undefined : rfc3339("until", request.until),
  );
  const subject =
    request.subject === undefined
      ? undefined
      : (contract === ENVELOPE_V2_SCHEMA ? resolvedSubjectIdentifier : identifier)(
          "subject",
          request.subject,
        );
  const kind = request.kind === undefined ? undefined : identifier("kind", request.kind);
  const connectorId =
    request.connector_id === undefined ? undefined : identifier("connector_id", request.connector_id);
  const calendarDay = request.day === undefined ? undefined : day("day", request.day);
  if (subject !== undefined) scopedSubjects(grant, [subject]);
  if (kind !== undefined) scopedTypes(grant, [kind]);

  const scanCap = limit("limit", request.limit, HISTORY_MAX_SCAN, HISTORY_MAX_SCAN);
  const base: Omit<TimelineOptions, "ceiling"> = {
    ...(calendarDay === undefined ? {} : { day: calendarDay }),
    ...window,
    ...(subject === undefined ? {} : { subject }),
    ...(connectorId === undefined ? {} : { connector_id: connectorId }),
    ...(kind === undefined ? {} : { kind }),
  };

  const redactor = redactorOf(ctx);
  const { events, withheld, seen, truncated } = collectBoundedAuthorizedEvents(
    ctx,
    redactor,
    base,
    scanCap,
  );

  if (ctx.principal.kind === "owner") {
    const grantOf = createSourceGrantLookup(ctx.db);
    if (!ownerCannotHaveDeniedEvents(ctx, grant, grantOf)) {
      const auditIds = timelineAuditCandidates(ctx.db, { ...base, limit: scanCap });
      const unseenIds = auditIds.filter((id) => !seen.has(id));
      if (unseenIds.length > 0) {
        const auditFacts = readServableEvents(ctx.db, unseenIds);
        const unseenEvents = unseenIds
          .map((id) => auditFacts.get(id))
          .filter((facts): facts is NonNullable<typeof facts> => facts !== undefined);
        const decisions = authorizeEventsBatch(ctx, grant, unseenEvents, grantOf);
        for (const id of unseenIds) {
          if (seen.has(id)) continue;
          seen.add(id);
          const decision = decisions.get(id);
          if (decision !== undefined && !decision.allow) {
            withheld.push({ id, reason: decision.reason });
          }
        }
      }
    }
  }

  const filterFingerprint = sha256(
    canonicalJson({
      day: calendarDay ?? null,
      since: window.since ?? null,
      until: window.until ?? null,
      subject: subject ?? null,
      connector_id: connectorId ?? null,
      kind: kind ?? null,
      limit: scanCap,
      selection: ctx.selection ?? null,
    }),
  );

  const snapshotKey = computeSnapshotKey(ctx, filterFingerprint, events, truncated);
  const rootSlice = buildTree(0, events.length, "");
  const targetPath = decodedNode === null ? "" : verifyHandlePath(snapshotKey, decodedNode);
  const targetSlice = resolveSliceByPath(rootSlice, targetPath);
  if (targetSlice === null) {
    throw unavailableNode();
  }

  const handleCache = new Map<string, string>();
  const handleOf = (path: string): string => {
    const hit = handleCache.get(path);
    if (hit !== undefined) return hit;
    const minted = mintHandle(snapshotKey, path, ctx.servingSecrets);
    handleCache.set(path, minted);
    return minted;
  };

  const coverage: HistoryTreeCoverage = {
    scanned: events.length,
    complete: !truncated,
    truncated,
  };

  let leafRef: HistoryTreeLeafRef | null = null;
  let leafLine: string | undefined;
  let quoted: QuotedChunk[] = [];

  if (targetSlice.count === 1) {
    const event = events[targetSlice.start]!;
    const detail = loadLeafDetail(ctx, redactor, event, budgetBytes);
    leafLine = detail.expandedLine;
    leafRef = {
      event_id: event.chunk.event_id,
      integrity: detail.integrity,
      occurred_at: event.chunk.occurred_at,
      connector_id: event.chunk.connector_id,
      kind: event.chunk.kind,
      sensitivity: event.chunk.sensitivity,
      subjects: [...event.chunk.subjects],
      preview: detail.preview,
    };
    quoted = [event.chunk];
  }

  const text = renderHistoryText({
    redactor,
    target: targetSlice,
    events,
    coverage,
    budgetBytes,
    contract,
    handleOf,
    ...(leafLine === undefined ? {} : { leafLine }),
  });

  const nodeKind: HistoryTreeNode["kind"] =
    targetSlice.count === 0 ? "empty" : targetSlice.count === 1 ? "leaf" : "internal";
  const node: HistoryTreeNode = {
    handle: handleOf(targetSlice.path),
    kind: nodeKind,
    depth: targetSlice.path.length,
    from: targetSlice.count === 0 ? null : events[targetSlice.start]!.chunk.occurred_at,
    to: targetSlice.count === 0 ? null : events[targetSlice.end - 1]!.chunk.occurred_at,
    count: targetSlice.count,
    summary:
      leafRef !== null
        ? redactor.format(leafRef.preview, (value) => truncateUtf8(value, NODE_SUMMARY_MAX_BYTES))
        : summarizeSlice(redactor, events, targetSlice, NODE_SUMMARY_MAX_BYTES),
    left: targetSlice.left === null ? null : buildChildRef(redactor, targetSlice.left, events, handleOf),
    right:
      targetSlice.right === null ? null : buildChildRef(redactor, targetSlice.right, events, handleOf),
    leaf: leafRef,
  };

  const sliceEvents = events.slice(targetSlice.start, targetSlice.end);
  const quotedIds = new Set(quoted.map((chunk) => chunk.event_id));
  const auditServed: AuditItem[] = sliceEvents
    .filter((event) => !quotedIds.has(event.chunk.event_id))
    .map((event) => ({
      id: event.chunk.event_id,
      sensitivity: event.chunk.sensitivity,
      taint: "quoted",
      authority: null,
      provenance_count: 1,
    }));

  const data: HistoryTreeData = {
    schema: HISTORY_TREE_SCHEMA,
    view: "tree",
    budget_bytes: budgetBytes,
    used_bytes: Buffer.byteLength(text, "utf8"),
    text,
    root: handleOf(""),
    node,
    coverage,
  };

  return {
    canon: [],
    quoted,
    withheld,
    data,
    audit_served: auditServed,
    authorization: {
      pages: [],
      events: sliceEvents.map((event) => ({
        id: event.chunk.event_id,
        sensitivity: event.chunk.sensitivity,
      })),
    },
  };
}

/**
 * Project v1 `HistoryTreeData` into the closed scoped v2 contract, replacing
 * internal event/connector/subject IDs with principal-bound opaque references.
 */
export function projectHistoryTreeV2(
  ctx: ServeContext,
  data: HistoryTreeData,
): HistoryTreeDataV2 {
  return ctx.db
    .transaction((): HistoryTreeDataV2 => {
      const scope = referenceScope(ctx);
      const projectChild = (child: HistoryTreeChildRef | null): HistoryTreeChildRefV2 | null => {
        if (child === null) return null;
        const eventVersion =
          child.event_id === undefined ? undefined : issueEventVersionRef(scope, child.event_id) ?? undefined;
        return {
          handle: child.handle,
          kind: child.kind,
          from: child.from,
          to: child.to,
          count: child.count,
          summary: child.summary,
          ...(eventVersion === undefined ? {} : { eventVersion }),
        };
      };

      let leaf: HistoryTreeLeafRefV2 | null = null;
      if (data.node.leaf !== null) {
        const eventVersion = issueEventVersionRef(scope, data.node.leaf.event_id);
        const source = issueSourceRef(scope, data.node.leaf.event_id);
        if (eventVersion === null || source === null) {
          throw new ServeError("error", "serving failed");
        }
        leaf = {
          eventVersion,
          source,
          integrity: data.node.leaf.integrity,
          occurred_at: data.node.leaf.occurred_at,
          kind: data.node.leaf.kind,
          sensitivity: data.node.leaf.sensitivity,
          subjects: eventRawSubjectRefs(scope, data.node.leaf.event_id, data.node.leaf.subjects),
          preview: data.node.leaf.preview,
        };
      }

      return {
        schema: data.schema,
        view: data.view,
        budget_bytes: data.budget_bytes,
        used_bytes: data.used_bytes,
        text: data.text,
        root: data.root,
        node: {
          handle: data.node.handle,
          kind: data.node.kind,
          depth: data.node.depth,
          from: data.node.from,
          to: data.node.to,
          count: data.node.count,
          summary: data.node.summary,
          left: projectChild(data.node.left),
          right: projectChild(data.node.right),
          leaf,
        },
        coverage: data.coverage,
      };
    })
    .immediate();
}

/** Convenience entry point delegating through the canonical `serveTimeline` gate. */
export function readHistoryTree<C extends ResponseContract = typeof ENVELOPE_SCHEMA>(
  ctx: ServeContext,
  args: HistoryTreeArgs | HistoryTreeArgsV2 = {},
  contract: C = ENVELOPE_SCHEMA as C,
): ResponseEnvelope<HistoryTreeData, C, HistoryTreeDataV2> {
  return serveTimeline(ctx, { ...args, view: "tree" }, contract);
}
