import { KizukiError, isPlainObject } from "@kizuki/core";
import { UTF8_ENCODER } from "./text";

export const IMAP_STATE_SCHEMA = "kizuki.imap-state/v1" as const;
export const DEFAULT_MAX_MESSAGE_BYTES = 2_097_152;
export const MAX_HOST_LENGTH = 253;

/** Opaque state stored in `file:connections/<ulid>.state`; SQLite never holds credentials. */
export interface ImapState {
  schema: typeof IMAP_STATE_SCHEMA;
  host: string;
  port: number;
  username: string;
  password: string;
  folders: string[];
  max_message_bytes: number;
  since?: string;
}

const FIELDS = new Set([
  "schema", "host", "port", "username", "password", "folders", "max_message_bytes", "since",
]);
const FATAL_UTF8 = new TextDecoder("utf-8", { fatal: true });

/** Field names only: rejection messages must never echo credential values. */
function refuse(field: string, requirement: string): never {
  throw new KizukiError("misconfigured", `kizuki.imap: connection state field ${field} ${requirement}`);
}

function requireString(raw: Record<string, unknown>, field: string): string {
  const value = raw[field];
  if (typeof value !== "string" || value.length === 0) refuse(field, "must be a non-empty string");
  return value;
}

export function validateHost(host: string): void {
  if (host.length === 0 || host.length > MAX_HOST_LENGTH) {
    refuse("host", `must be 1..${MAX_HOST_LENGTH} characters`);
  }
  if (/\s/.test(host) || host.includes("/")) {
    refuse("host", "must not contain whitespace or a path separator");
  }
}

export function validatePort(port: unknown): number {
  if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) {
    refuse("port", "must be an integer in 1..65535");
  }
  return port as number;
}

export function validateSince(since: string): string {
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(since) ? new Date(`${since}T00:00:00.000Z`) : null;
  if (parsed === null || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== since) {
    refuse("since", "must be a calendar date, YYYY-MM-DD");
  }
  return since;
}

function validateFolders(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) refuse("folders", "must be a non-empty array");
  const folders: string[] = [];
  for (const folder of raw) {
    if (typeof folder !== "string" || folder.length === 0) {
      refuse("folders", "must contain non-empty strings");
    }
    if (folders.includes(folder)) refuse("folders", "must not repeat a mailbox");
    folders.push(folder);
  }
  if ((folders[0] ?? "").toUpperCase() !== "INBOX") refuse("folders", "must list INBOX first");
  return folders;
}

export function parseImapState(text: string): ImapState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    throw new KizukiError("misconfigured", "kizuki.imap: connection state is not readable", { cause: error });
  }
  if (!isPlainObject(parsed)) {
    throw new KizukiError("misconfigured", "kizuki.imap: connection state must be an object");
  }
  for (const key of Object.keys(parsed)) {
    if (!FIELDS.has(key)) {
      throw new KizukiError("misconfigured", "kizuki.imap: connection state has an unknown field");
    }
  }
  if (parsed["schema"] !== IMAP_STATE_SCHEMA) refuse("schema", `must be ${IMAP_STATE_SCHEMA}`);
  const host = requireString(parsed, "host");
  validateHost(host);
  const maxBytes = parsed["max_message_bytes"];
  if (!Number.isInteger(maxBytes) || (maxBytes as number) < 1) {
    refuse("max_message_bytes", "must be a positive integer");
  }
  return {
    schema: IMAP_STATE_SCHEMA,
    host,
    port: validatePort(parsed["port"]),
    username: requireString(parsed, "username"),
    password: requireString(parsed, "password"),
    folders: validateFolders(parsed["folders"]),
    max_message_bytes: maxBytes as number,
    ...(parsed["since"] === undefined
      ? {}
      : { since: validateSince(typeof parsed["since"] === "string" ? parsed["since"] : "") }),
  };
}

export function serializeImapState(state: ImapState): Uint8Array {
  const { schema, host, port, username, password, folders, max_message_bytes, since } = state;
  return UTF8_ENCODER.encode(
    JSON.stringify({
      schema, host, port, username, password, folders, max_message_bytes,
      ...(since === undefined ? {} : { since }),
    }),
  );
}

/** Fixed diagnostic; neither mailbox nor credential can enter its message. */
export class ImapIdentityMismatchError extends KizukiError {
  constructor() {
    super(
      "misconfigured",
      "IMAP mailbox identity does not match the existing connection. Re-enter its server and username.",
    );
  }
}

export function assertSameImapIdentity(previous: Uint8Array, candidate: Uint8Array): void {
  const before = parseImapState(FATAL_UTF8.decode(previous));
  const after = parseImapState(FATAL_UTF8.decode(candidate));
  if (
    before.host.toLowerCase() !== after.host.toLowerCase() ||
    before.port !== after.port ||
    before.username !== after.username
  ) {
    throw new ImapIdentityMismatchError();
  }
}
