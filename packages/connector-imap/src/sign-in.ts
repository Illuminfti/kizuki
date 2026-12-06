import { KizukiError } from "@kizuki/core";
import type { ConnectionStateWriter, SignInDisplay, SignInIo } from "@kizuki/core";
import { sanitizeDetail, secretSpellings } from "./imap/codes";
import { ImapSession } from "./imap/session";
import type { MailboxEntry, SessionOptions } from "./imap/session";
import {
  DEFAULT_MAX_MESSAGE_BYTES,
  serializeImapState,
  validateHost,
  validatePort,
  validateSince,
} from "./state";
import type { ImapState } from "./state";
import type { ImapDialer } from "./transport";

export const DEFAULT_PORT = 993;
export const MAX_LISTED_FOLDERS = 40;

export interface SignInDeps {
  dial: ImapDialer;
  session?: SessionOptions;
}

/** Fixed-text rejection safe to show in the CLI (never echoes provider replies or inputs). */
export class ImapSignInInputError extends KizukiError {}

function checkedInput<T>(check: () => T): T {
  try {
    return check();
  } catch (error) {
    if (error instanceof KizukiError && error.code === "misconfigured") {
      throw new ImapSignInInputError(error.code, error.message);
    }
    throw error;
  }
}

function folderSummary(entries: MailboxEntry[], secrets: readonly string[]): string {
  const names = entries.map((entry) => sanitizeDetail(entry.display, secrets) || "[redacted]");
  const shown = names.slice(0, MAX_LISTED_FOLDERS).join(", ");
  const extra = names.length - MAX_LISTED_FOLDERS;
  return extra > 0 ? `${shown}, +${extra} more` : shown;
}

function matches(entry: MailboxEntry, wanted: string): boolean {
  // RFC 3501: only INBOX is case-insensitive.
  return wanted.toUpperCase() === "INBOX"
    ? entry.display.toUpperCase() === "INBOX"
    : entry.display === wanted;
}

export async function signInImap(
  io: SignInIo,
  writer: ConnectionStateWriter,
  deps: SignInDeps,
): Promise<SignInDisplay> {
  const host = (await io.prompt("IMAP server host: ")).trim();
  checkedInput(() => validateHost(host));
  const rawPort = (await io.prompt("IMAP port [993]: ")).trim();
  const port =
    rawPort.length === 0
      ? DEFAULT_PORT
      : checkedInput(() => validatePort(/^\d+$/.test(rawPort) ? Number(rawPort) : rawPort));
  const username = (await io.prompt("Username (usually your email address): ")).trim();
  const password = await io.prompt("App password: ", { secret: true });
  if (username.length === 0 || password.length === 0) {
    throw new ImapSignInInputError("misconfigured", "kizuki.imap: username and app password are required");
  }

  const probe: ImapState = {
    schema: "kizuki.imap-state/v1",
    host,
    port,
    username,
    password,
    folders: ["INBOX"],
    max_message_bytes: DEFAULT_MAX_MESSAGE_BYTES,
  };

  const folders = await ImapSession.withSession(deps.dial, probe, deps.session ?? {}, async (session) => {
    const entries = await session.list();
    // Redact password spellings in server-controlled LIST names before printing.
    io.notify(`Folders on the server: ${folderSummary(entries, secretSpellings(password))}`);
    const answer = (await io.prompt("Folders to sync [INBOX]: ")).trim();
    const wanted =
      answer.length === 0
        ? ["INBOX"]
        : answer.split(",").map((p) => p.trim()).filter(Boolean);

    const inbox = entries.find((candidate) => matches(candidate, "INBOX"));
    if (inbox === undefined) {
      throw new ImapSignInInputError("misconfigured", "kizuki.imap: the server lists no INBOX");
    }
    const wire: string[] = [inbox.wire];
    for (const name of wanted) {
      const entry = entries.find((candidate) => matches(candidate, name));
      if (entry === undefined) {
        throw new ImapSignInInputError("misconfigured", "kizuki.imap: one or more selected folders are unavailable");
      }
      if (!wire.includes(entry.wire)) wire.push(entry.wire);
    }
    for (const name of wire) await session.examine(name);
    return wire;
  });

  const rawSince = (await io.prompt("Only mail since (YYYY-MM-DD) [all]: ")).trim();
  const since = rawSince.length === 0 ? undefined : checkedInput(() => validateSince(rawSince));
  await writer.write(serializeImapState({ ...probe, folders, ...(since === undefined ? {} : { since }) }));
  return { display: username };
}
