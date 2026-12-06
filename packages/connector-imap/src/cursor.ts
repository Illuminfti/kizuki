import { KizukiError, isPlainObject, sha256Hex } from "@kizuki/core";
import type { Cursor, CursorStoreDelta } from "@kizuki/core";
import { isUid } from "./text";
import { formatSet, parseSet } from "./uidset";

export const IMAP_CURSOR_SCHEMA = "kizuki.imap-cursor/v2" as const;
const LEGACY_CURSOR_SCHEMA = "kizuki.imap-cursor/v1" as const;
const FOLDER_KEY = "folder:";
const FOLDER_FIELDS = new Set(["uidvalidity", "scan_from", "uidnext", "known", "pending", "done"]);

export interface ImapFolderCursor {
  uidvalidity: number;
  scan_from: number;
  uidnext: number;
  known: string;
  pending: string;
  done: boolean;
}

export interface ImapCursor {
  schema: typeof IMAP_CURSOR_SCHEMA;
  folders: Record<string, ImapFolderCursor>;
}

function invalid(what: string): never {
  throw new KizukiError("parse_error", `kizuki.imap: invalid cursor ${what}`);
}

function positiveInteger(raw: unknown, what: string): number {
  if (!isUid(raw)) invalid(what);
  return raw;
}

export function emptyCursor(): ImapCursor {
  // Null-prototype map: mailbox names are literal keys (e.g. "constructor").
  return { schema: IMAP_CURSOR_SCHEMA, folders: Object.create(null) };
}

function decodeFolder(value: unknown): ImapFolderCursor {
  if (!isPlainObject(value)) invalid("folder entry");
  for (const key of Object.keys(value)) {
    if (!FOLDER_FIELDS.has(key)) invalid("folder field");
  }
  if (typeof value["done"] !== "boolean") invalid("done");
  if (typeof value["known"] !== "string") invalid("known");
  if (typeof value["pending"] !== "string") invalid("pending");
  return {
    uidvalidity: positiveInteger(value["uidvalidity"], "uidvalidity"),
    scan_from: positiveInteger(value["scan_from"], "scan_from"),
    uidnext: positiveInteger(value["uidnext"], "uidnext"),
    known: formatSet(parseSet(value["known"])),
    pending: formatSet(parseSet(value["pending"])),
    done: value["done"],
  };
}

export function encodeFolder(entry: ImapFolderCursor): string {
  const { uidvalidity, scan_from, uidnext, known, pending, done } = entry;
  return JSON.stringify({ uidvalidity, scan_from, uidnext, known, pending, done });
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Omit parser error text: stored entries derive from untrusted mailbox names.
    throw new KizukiError("parse_error", `kizuki.imap: malformed ${what}`);
  }
}

export function loadCursor(raw: Cursor | null, store: ReadonlyMap<string, string>): ImapCursor {
  const cursor = emptyCursor();
  if (raw === null) return cursor;
  const parsed = parseJson(raw, "cursor");
  if (!isPlainObject(parsed)) invalid("schema");

  if (parsed["schema"] === LEGACY_CURSOR_SCHEMA) {
    const folders = parsed["folders"];
    if (!isPlainObject(folders)) invalid("folders");
    for (const [folder, value] of Object.entries(folders)) {
      cursor.folders[folder] = decodeFolder(value);
    }
    return cursor;
  }

  if (
    parsed["schema"] !== IMAP_CURSOR_SCHEMA ||
    Object.keys(parsed).length !== 2 ||
    typeof parsed["digest"] !== "string" ||
    !/^[0-9a-f]{64}$/.test(parsed["digest"])
  ) {
    invalid("schema");
  }
  for (const [key, value] of store) {
    if (!key.startsWith(FOLDER_KEY)) invalid("store key");
    cursor.folders[key.slice(FOLDER_KEY.length)] = decodeFolder(parseJson(value, "folder entry"));
  }
  return cursor;
}

function storeEntries(cursor: ImapCursor): Map<string, string> {
  const entries = new Map<string, string>();
  for (const [folder, entry] of Object.entries(cursor.folders)) {
    entries.set(`${FOLDER_KEY}${folder}`, encodeFolder(entry));
  }
  return entries;
}

export function wireCursor(cursor: ImapCursor): Cursor {
  const lines = [...storeEntries(cursor)]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`);
  return JSON.stringify({ schema: IMAP_CURSOR_SCHEMA, digest: sha256Hex(lines.join("\n")) });
}

export function cursorStoreDelta(
  held: ReadonlyMap<string, string>,
  cursor: ImapCursor,
): CursorStoreDelta | undefined {
  const wanted = storeEntries(cursor);
  const delta: Record<string, string | null> = {};
  for (const [key, value] of wanted) {
    if (held.get(key) !== value) delta[key] = value;
  }
  for (const key of held.keys()) {
    if (!wanted.has(key)) delta[key] = null;
  }
  return Object.keys(delta).length === 0 ? undefined : delta;
}
