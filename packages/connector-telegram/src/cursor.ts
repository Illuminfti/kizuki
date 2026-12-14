import { isPlainObject, sha256Hex } from "@kizuki/core";
import { PEER_TYPES, redactedCause, telegramError } from "./api";
import type { PeerType, TelegramConnectorError } from "./api";

export const TELEGRAM_CURSOR_SCHEMA = "kizuki.telegram-cursor/v2" as const;
const LEGACY_CURSOR_SCHEMA = "kizuki.telegram-cursor/v1" as const;

export const BATCH_LIMIT = 500;
export const MAX_DIALOGS = 5000;
export const EDIT_WINDOW = 200;
/** Wall-clock batch budget so walks yield cleanly inside the host per-call deadline. */
export const WALK_BUDGET_MS = 40_000;

export interface DialogCursor {
  peer_type: PeerType;
  last_id: number;
  exhausted: boolean;
}

export interface SyncPass {
  started_at: number;
  next_peer: string | null;
}

export interface TelegramCursor {
  schema: typeof TELEGRAM_CURSOR_SCHEMA;
  phase: "backfill" | "synced";
  edit_watermark: number;
  pass: SyncPass | null;
  map_digest: string;
  /** Populated only when migrating a v1 cursor; never encoded. */
  legacy_dialogs: Record<string, DialogCursor> | null;
}

const TOP_KEYS = ["schema", "phase", "edit_watermark", "pass", "map_digest"] as const;
const LEGACY_KEYS = ["schema", "dialogs", "phase", "edit_watermark", "pass"] as const;
const DIALOG_KEYS = ["peer_type", "last_id", "exhausted"] as const;
const PASS_KEYS = ["started_at", "next_peer"] as const;
const DIGEST = /^[0-9a-f]{64}$/;
const PEER = /^-?[0-9]{1,20}$/;
const DIALOG_ENTRY = /^([a-z]+):([0-9]{1,15}):([01])$/;

export function encodeDialog(dialog: DialogCursor): string {
  return `${dialog.peer_type}:${dialog.last_id}:${dialog.exhausted ? 1 : 0}`;
}

export function decodeDialogs(store: ReadonlyMap<string, string>): Record<string, DialogCursor> {
  if (store.size > MAX_DIALOGS) throw malformed();
  const dialogs: Record<string, DialogCursor> = {};
  for (const [peer, value] of store) {
    const match = PEER.test(peer) ? DIALOG_ENTRY.exec(value) : null;
    const lastId = Number(match?.[2]);
    if (match === null || !isPeerType(match[1]) || !isCount(lastId)) throw malformed();
    dialogs[peer] = { peer_type: match[1], last_id: lastId, exhausted: match[3] === "1" };
  }
  return dialogs;
}

export function digestDialogs(dialogs: Record<string, DialogCursor>): string {
  return sha256Hex(
    Object.keys(dialogs)
      .sort()
      .map((peer) => `${peer}=${encodeDialog(dialogs[peer]!)}`)
      .join("\n"),
  );
}

export function parseCursor(cursor: string): TelegramCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(cursor) as unknown;
  } catch (error) {
    throw malformed(error);
  }
  if (!isPlainObject(parsed)) throw malformed();
  const legacy = parsed["schema"] === LEGACY_CURSOR_SCHEMA;
  const phase = parsed["phase"];
  if (
    !hasExactKeys(parsed, legacy ? LEGACY_KEYS : TOP_KEYS) ||
    (!legacy && parsed["schema"] !== TELEGRAM_CURSOR_SCHEMA) ||
    (phase !== "backfill" && phase !== "synced") ||
    !isCount(parsed["edit_watermark"])
  ) {
    throw malformed();
  }
  const digest = legacy ? "" : parsed["map_digest"];
  if (!legacy && (typeof digest !== "string" || !DIGEST.test(digest))) throw malformed();

  const rawPass = parsed["pass"];
  let pass: SyncPass | null = null;
  if (rawPass !== null) {
    if (
      !isPlainObject(rawPass) ||
      !hasExactKeys(rawPass, PASS_KEYS) ||
      !isCount(rawPass["started_at"]) ||
      !(rawPass["next_peer"] === null || typeof rawPass["next_peer"] === "string")
    ) {
      throw malformed();
    }
    pass = { started_at: rawPass["started_at"], next_peer: rawPass["next_peer"] };
  }

  return {
    schema: TELEGRAM_CURSOR_SCHEMA,
    phase,
    edit_watermark: parsed["edit_watermark"],
    pass,
    map_digest: digest as string,
    legacy_dialogs: legacy ? parseLegacyDialogs(parsed["dialogs"]) : null,
  };
}

function parseLegacyDialogs(value: unknown): Record<string, DialogCursor> {
  if (!isPlainObject(value)) throw malformed();
  const entries = Object.entries(value);
  if (entries.length > MAX_DIALOGS) throw malformed();
  const dialogs: Record<string, DialogCursor> = {};
  for (const [peer, raw] of entries) {
    if (
      !PEER.test(peer) ||
      !isPlainObject(raw) ||
      !hasExactKeys(raw, DIALOG_KEYS) ||
      !isPeerType(raw["peer_type"]) ||
      !isCount(raw["last_id"]) ||
      typeof raw["exhausted"] !== "boolean"
    ) {
      throw malformed();
    }
    dialogs[peer] = { peer_type: raw["peer_type"], last_id: raw["last_id"], exhausted: raw["exhausted"] };
  }
  return dialogs;
}

export function encodeCursor(cursor: TelegramCursor): string {
  const { schema, phase, edit_watermark, pass, map_digest } = cursor;
  const text = JSON.stringify({ schema, phase, edit_watermark, pass, map_digest });
  parseCursor(text);
  return text;
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isPeerType = (v: unknown): v is PeerType => typeof v === "string" && PEER_TYPES.includes(v as PeerType);
const hasExactKeys = (v: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(v).length === keys.length && keys.every((key) => Object.hasOwn(v, key));

function malformed(cause?: unknown): TelegramConnectorError {
  return telegramError(
    "parse_error",
    "malformed cursor",
    cause === undefined ? undefined : { cause: redactedCause(cause) },
  );
}
