import { KizukiError } from "@kizuki/core";
import { folderLabel, parseInternalDate } from "../events";
import { structureParts } from "../mime/structure";
import type { StructurePart } from "../mime/structure";
import type { ImapState } from "../state";
import { UTF8_ENCODER } from "../text";
import type { DialOptions, ImapDialer } from "../transport";
import { ImapClient, atom, str } from "./client";
import type { ClientOptions } from "./client";
import { secretSpellings } from "./codes";
import { tokenText } from "./tokenizer";
import type { ImapResponse, Token } from "./tokenizer";

export const MAX_BODY_FETCH = 20;

export interface MailboxEntry {
  wire: string;
  display: string;
  delimiter: string | null;
  attributes: string[];
}

export interface MailboxStatus {
  uidvalidity: number;
  uidnext: number;
}

export interface MessageSummary {
  uid: number;
  internaldate: string;
  size: number;
}

export interface SessionOptions extends ClientOptions {
  dialTimeoutMs?: number;
  ca?: string;
}

const protocolError = (detail: string): KizukiError => new KizukiError("protocol", detail);

function requiredInteger(fields: Map<string, Token>, key: string, what: string, minimum: number): number {
  const token = fields.get(key);
  if (token === undefined) throw protocolError(`server omitted the ${what}`);
  const text = tokenText(token).trim();
  const value = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < minimum) {
    throw protocolError(`server sent a malformed ${what}`);
  }
  return value;
}

function fetchUidFields(responses: ImapResponse[]): [number, Map<string, Token>][] {
  const out: [number, Map<string, Token>][] = [];
  for (const r of responses) {
    if (r.tag !== "*" || tokenText(r.items[1]).toUpperCase() !== "FETCH") continue;
    const payload = r.items[2];
    if (payload?.kind !== "list") continue;
    const fields = new Map<string, Token>();
    for (let i = 0; i + 1 < payload.items.length; i += 2) {
      const value = payload.items[i + 1];
      if (value !== undefined) fields.set(tokenText(payload.items[i]).toUpperCase(), value);
    }
    if (fields.has("UID")) out.push([requiredInteger(fields, "UID", "uid", 1), fields]);
  }
  return out;
}

/** Matches `BODY[section]` or decorated `BODY[section]<origin>` keys. */
function bodyField(fields: Map<string, Token>, section: "" | "HEADER"): Token | undefined {
  const wanted = `BODY[${section}]`;
  for (const [key, value] of fields) {
    if (key === wanted || key.startsWith(`${wanted}<`)) return value;
  }
  return undefined;
}

function codeNumber(responses: ImapResponse[], name: string): number | null {
  const pattern = new RegExp(`\\[${name}\\s+(\\d+)\\]`, "i");
  for (const r of responses) {
    const match = pattern.exec(r.text);
    if (match !== null) return Number(match[1] ?? "0");
  }
  return null;
}

/** Read-only IMAP4rev1 session (EXAMINE + BODY.PEEK only). */
export class ImapSession {
  private constructor(private readonly client: ImapClient) {}

  static async open(dial: ImapDialer, state: ImapState, options: SessionOptions = {}): Promise<ImapSession> {
    const dialOpts: DialOptions = {
      timeoutMs: options.dialTimeoutMs ?? 15_000,
      ...(options.ca !== undefined ? { ca: options.ca } : {}),
    };
    const conn = await dial(state.host, state.port, dialOpts);
    const client = new ImapClient(conn, {
      ...(options.commandTimeoutMs !== undefined ? { commandTimeoutMs: options.commandTimeoutMs } : {}),
      secrets: [state.username, state.password].flatMap(secretSpellings),
    });
    try {
      const greeting = await client.greeting();
      const status = (greeting.text.split(/\s+/)[0] ?? "").toUpperCase();
      if (status !== "OK" && status !== "PREAUTH") {
        throw new KizukiError("unreachable", "server refused the connection");
      }
      await client.send("CAPABILITY");
      if (status !== "PREAUTH") {
        await client.send("LOGIN", [str(state.username), str(state.password)], { login: true });
      }
    } catch (error) {
      client.close();
      throw error;
    }
    return new ImapSession(client);
  }

  static async withSession<T>(
    dial: ImapDialer,
    state: ImapState,
    options: SessionOptions,
    fn: (session: ImapSession) => Promise<T>,
  ): Promise<T> {
    const session = await ImapSession.open(dial, state, options);
    try {
      const result = await fn(session);
      await session.logout();
      return result;
    } catch (error) {
      session.close();
      throw error;
    }
  }

  async list(): Promise<MailboxEntry[]> {
    const result = await this.client.send("LIST", [str(""), str("*")]);
    const entries: MailboxEntry[] = [];
    for (const r of result.untagged) {
      if (tokenText(r.items[0]).toUpperCase() !== "LIST") continue;
      const attrToken = r.items[1];
      const attributes = attrToken?.kind === "list" ? attrToken.items.map(tokenText) : [];
      if (attributes.some((flag) => flag.toLowerCase() === "\\noselect")) continue;
      const wire = tokenText(r.items[3]);
      if (wire.length === 0) continue;
      const delim = r.items[2];
      entries.push({
        wire,
        display: folderLabel(wire),
        delimiter: delim?.kind === "nil" ? null : tokenText(delim),
        attributes,
      });
    }
    return entries;
  }

  async examine(folder: string): Promise<MailboxStatus> {
    const result = await this.client.send("EXAMINE", [str(folder)]);
    const all = [...result.untagged, result.tagged];
    const uidvalidity = codeNumber(all, "UIDVALIDITY");
    const uidnext = codeNumber(all, "UIDNEXT");
    if (uidvalidity === null || uidnext === null) {
      throw protocolError("mailbox did not report UIDVALIDITY and UIDNEXT");
    }
    return { uidvalidity, uidnext };
  }

  async fetchSummaries(set: string): Promise<MessageSummary[]> {
    if (set.length === 0) return [];
    const result = await this.client.send("UID FETCH", [atom(set), atom("(UID INTERNALDATE RFC822.SIZE)")]);
    const summaries: MessageSummary[] = [];
    const seen = new Set<number>();
    for (const [uid, fields] of fetchUidFields(result.untagged)) {
      if (seen.has(uid)) throw protocolError("server listed a uid twice");
      seen.add(uid);
      const dateToken = fields.get("INTERNALDATE");
      if (dateToken === undefined) throw protocolError("server omitted the internaldate");
      const internaldate = tokenText(dateToken);
      if (parseInternalDate(internaldate) === null) {
        throw protocolError("server sent a malformed internaldate");
      }
      summaries.push({ uid, internaldate, size: requiredInteger(fields, "RFC822.SIZE", "size", 0) });
    }
    return summaries.sort((a, b) => a.uid - b.uid);
  }

  private async fetchByUids<T>(
    uids: number[],
    item: string,
    label: string,
    extract: (fields: Map<string, Token>) => T | undefined,
    rejectDuplicate: boolean,
  ): Promise<Map<number, T>> {
    const out = new Map<number, T>();
    if (uids.length === 0) return out;
    if (uids.length > MAX_BODY_FETCH) throw protocolError(`${label} fetch exceeds the per-command bound`);
    const result = await this.client.send("UID FETCH", [atom(uids.join(",")), atom(item)]);
    const wanted = new Set(uids);
    for (const [uid, fields] of fetchUidFields(result.untagged)) {
      const value = extract(fields);
      if (value === undefined) continue;
      if (!wanted.has(uid)) throw protocolError(`server sent an unrequested ${label}`);
      if (rejectDuplicate && out.has(uid)) throw protocolError(`server sent a ${label} twice`);
      out.set(uid, value);
    }
    return out;
  }

  fetchBodies(uids: number[], section: "" | "HEADER"): Promise<Map<number, Uint8Array>> {
    return this.fetchByUids(
      uids,
      `(BODY.PEEK[${section}])`,
      "body",
      (fields) => {
        const body = bodyField(fields, section);
        if (body === undefined || body.kind === "nil") return undefined;
        return body.kind === "literal" ? body.bytes : UTF8_ENCODER.encode(tokenText(body));
      },
      true,
    );
  }

  fetchStructures(uids: number[]): Promise<Map<number, StructurePart[]>> {
    return this.fetchByUids(
      uids,
      "(BODYSTRUCTURE)",
      "structure",
      (fields) => {
        const token = fields.get("BODYSTRUCTURE");
        return token === undefined ? undefined : structureParts(token);
      },
      false,
    );
  }

  async search(criteria: string): Promise<number[]> {
    const result = await this.client.send("UID SEARCH", [atom(criteria)]);
    const uids: number[] = [];
    for (const r of result.untagged) {
      if (tokenText(r.items[0]).toUpperCase() !== "SEARCH") continue;
      for (const item of r.items.slice(1)) {
        const value = Number(tokenText(item));
        if (Number.isInteger(value) && value > 0) uids.push(value);
      }
    }
    return uids;
  }

  async logout(): Promise<void> {
    try {
      await this.client.send("LOGOUT");
    } catch {
      // Ignore peer disconnect during LOGOUT once results are already collected.
    } finally {
      this.client.close();
    }
  }

  close(): void {
    this.client.close();
  }
}
