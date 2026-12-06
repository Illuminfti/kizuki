import { UTF8_DECODER, UTF8_ENCODER, concatBytes, quoteImap } from "../text";
import { ascii, bodyStructure, headerBytes, joined, parseRanges, tokenize } from "./fake-wire";

export interface FakeMessage {
  uid: number;
  internaldate: string;
  raw: Uint8Array;
  reportedSize?: number;
}

export interface FakeFolder {
  wire: string;
  attributes: string[];
  uidvalidity: number;
  uidnext: number;
  messages: FakeMessage[];
}

export interface FakeImapOptions {
  username?: string;
  password?: string;
  loginFailureCode?: string | null;
  echoCredentialsOnFailure?: boolean;
  preauth?: boolean;
  delimiter?: string;
  decorateBodySection?: boolean;
  fetchIgnoresRange?: boolean;
}

const bodyKey = (wire: string, uid: number): string => `${wire}\u0001${uid}`;

/** In-process read-only IMAP4rev1 fake; explicitly refuses mutating commands. */
export class FakeImapServer {
  readonly received: string[] = [];
  readonly folders: FakeFolder[];
  private readonly options: Required<FakeImapOptions>;
  private buffer: Uint8Array = new Uint8Array(0);
  private awaitingLiteral = 0;
  private partial = "";
  private authenticated: boolean;
  private selected: FakeFolder | null = null;
  private pendingDelayMs = 0;
  private pendingOversizedLiteral = false;
  private pendingBye = false;
  private readonly withheld = new Set<string>();
  private readonly nilBodies = new Set<string>();

  constructor(folders: FakeFolder[], options: FakeImapOptions = {}) {
    this.folders = folders;
    this.options = {
      username: options.username ?? "ada@acme.example",
      password: options.password ?? "app-password",
      loginFailureCode: options.loginFailureCode ?? null,
      echoCredentialsOnFailure: options.echoCredentialsOnFailure ?? false,
      preauth: options.preauth ?? false,
      delimiter: options.delimiter ?? "/",
      decorateBodySection: options.decorateBodySection ?? false,
      fetchIgnoresRange: options.fetchIgnoresRange ?? false,
    };
    this.authenticated = this.options.preauth;
  }

  greeting(): Uint8Array {
    return ascii(this.options.preauth ? "* PREAUTH ready\r\n" : "* OK fake service ready\r\n");
  }

  delayNext(ms: number): void { this.pendingDelayMs = ms; }
  oversizedLiteralNext(): void { this.pendingOversizedLiteral = true; }
  byeNext(): void { this.pendingBye = true; }

  takeDelay(): number {
    const delay = this.pendingDelayMs;
    this.pendingDelayMs = 0;
    return delay;
  }

  folder(wire: string): FakeFolder {
    const found = this.folders.find((entry) => entry.wire === wire);
    if (found === undefined) throw new Error(`no such fake folder: ${wire}`);
    return found;
  }

  expunge(wire: string, uid: number): void {
    const folder = this.folder(wire);
    folder.messages = folder.messages.filter((m) => m.uid !== uid);
  }

  append(wire: string, raw: string, internaldate = "01-Mar-2026 09:00:00 +0000"): number {
    const folder = this.folder(wire);
    const uid = folder.uidnext++;
    folder.messages.push({ uid, internaldate, raw: UTF8_ENCODER.encode(raw) });
    return uid;
  }

  withholdBody(wire: string, uid: number): void { this.withheld.add(bodyKey(wire, uid)); }
  nilBody(wire: string, uid: number): void { this.nilBodies.add(bodyKey(wire, uid)); }

  restoreBody(wire: string, uid: number): void {
    const key = bodyKey(wire, uid);
    this.withheld.delete(key);
    this.nilBodies.delete(key);
  }

  resetUidValidity(wire: string): void {
    const folder = this.folder(wire);
    folder.uidvalidity += 1;
    folder.messages = folder.messages.map((m, i) => ({ ...m, uid: i + 1 }));
    folder.uidnext = folder.messages.length + 1;
  }

  feed(bytes: Uint8Array): Uint8Array[] {
    this.buffer = concatBytes(this.buffer, bytes);
    const responses: Uint8Array[] = [];
    for (;;) {
      if (this.awaitingLiteral > 0) {
        if (this.buffer.length < this.awaitingLiteral) break;
        const payload = this.buffer.slice(0, this.awaitingLiteral);
        this.buffer = this.buffer.slice(this.awaitingLiteral);
        this.awaitingLiteral = 0;
        const text = UTF8_DECODER.decode(payload);
        this.received.push(text);
        this.partial += quoteImap(text);
        continue;
      }
      const nl = this.buffer.indexOf(0x0a);
      if (nl === -1) break;
      const end = nl > 0 && this.buffer[nl - 1] === 0x0d ? nl - 1 : nl;
      const line = UTF8_DECODER.decode(this.buffer.slice(0, end));
      this.buffer = this.buffer.slice(nl + 1);
      this.received.push(line);

      const marker = /\{(\d+)\+?\}$/.exec(line);
      if (marker !== null) {
        this.partial += line.slice(0, line.length - (marker[0] ?? "").length);
        this.awaitingLiteral = Number(marker[1] ?? "0");
        responses.push(ascii("+ ready\r\n"));
        continue;
      }
      const command = this.partial + line;
      this.partial = "";
      responses.push(...this.dispatch(command));
    }
    return responses;
  }

  private dispatch(command: string): Uint8Array[] {
    if (this.pendingBye) {
      this.pendingBye = false;
      return [ascii("* BYE server going down\r\n")];
    }
    if (this.pendingOversizedLiteral) {
      this.pendingOversizedLiteral = false;
      return [ascii("* OK {9000000}\r\n")];
    }
    const [tag = "", rawVerb = "", ...rest] = tokenize(command);
    const verb = rawVerb.toUpperCase();
    switch (verb) {
      case "CAPABILITY": return [ascii("* CAPABILITY IMAP4rev1\r\n"), ascii(`${tag} OK done\r\n`)];
      case "LOGIN": return this.login(tag, rest);
      case "LIST": return this.list(tag);
      case "EXAMINE": return this.examine(tag, rest[0] ?? "");
      case "UID": return this.uid(tag, rest);
      case "NOOP": return [ascii(`${tag} OK done\r\n`)];
      case "LOGOUT": return [ascii("* BYE logging out\r\n"), ascii(`${tag} OK done\r\n`)];
      case "SELECT":
      case "STORE":
      case "EXPUNGE":
      case "APPEND":
        return [ascii(`${tag} NO read-only fake refuses ${verb}\r\n`)];
      default:
        return [ascii(`${tag} BAD unsupported\r\n`)];
    }
  }

  private login(tag: string, [username, password]: string[]): Uint8Array[] {
    if (username === this.options.username && password === this.options.password) {
      this.authenticated = true;
      return [ascii(`${tag} OK signed in\r\n`)];
    }
    const code = this.options.loginFailureCode === null ? "" : `[${this.options.loginFailureCode}] `;
    const text = this.options.echoCredentialsOnFailure
      ? `rejected ${username ?? ""} ${password ?? ""}`
      : "Invalid credentials";
    return [ascii(`${tag} NO ${code}${text}\r\n`)];
  }

  private list(tag: string): Uint8Array[] {
    if (!this.authenticated) return [ascii(`${tag} NO not authenticated\r\n`)];
    const lines = this.folders.map((f) =>
      ascii(`* LIST (${f.attributes.join(" ")}) "${this.options.delimiter}" "${f.wire}"\r\n`),
    );
    return [...lines, ascii(`${tag} OK done\r\n`)];
  }

  private examine(tag: string, wire: string): Uint8Array[] {
    if (!this.authenticated) return [ascii(`${tag} NO not authenticated\r\n`)];
    const folder = this.folders.find((entry) => entry.wire === wire);
    if (folder === undefined) return [ascii(`${tag} NO [TRYCREATE] no such mailbox\r\n`)];
    if (folder.attributes.some((flag) => flag.toLowerCase() === "\\noselect")) {
      return [ascii(`${tag} NO mailbox is not selectable\r\n`)];
    }
    this.selected = folder;
    return [
      ascii(`* ${folder.messages.length} EXISTS\r\n`),
      ascii(`* OK [UIDVALIDITY ${folder.uidvalidity}] validity\r\n`),
      ascii(`* OK [UIDNEXT ${folder.uidnext}] predicted\r\n`),
      ascii(`${tag} OK [READ-ONLY] examined\r\n`),
    ];
  }

  private uid(tag: string, args: string[]): Uint8Array[] {
    const verb = (args[0] ?? "").toUpperCase();
    const folder = this.selected;
    if (folder === null) return [ascii(`${tag} BAD no mailbox examined\r\n`)];
    if (verb === "SEARCH") return this.search(tag, folder, args.slice(1));
    if (verb !== "FETCH") return [ascii(`${tag} BAD unsupported uid command\r\n`)];

    const ranges = parseRanges(args[1] ?? "", folder.uidnext);
    const items = (args[2] ?? "").toUpperCase();
    const selected = folder.messages
      .filter((m) => this.options.fetchIgnoresRange || ranges.some((r) => m.uid >= r.first && m.uid <= r.last))
      .sort((a, b) => a.uid - b.uid);

    const decoration = this.options.decorateBodySection ? "<0>" : "";
    const literal = (seq: number, uid: number, section: string, payload: Uint8Array): Uint8Array =>
      joined([
        ascii(`* ${seq} FETCH (UID ${uid} BODY[${section}]${decoration} {${payload.length}}\r\n`),
        payload,
        ascii(")\r\n"),
      ]);

    const lines = selected.map((m, idx): Uint8Array => {
      const seq = idx + 1;
      const key = bodyKey(folder.wire, m.uid);
      const wantHeader = items.includes("BODY.PEEK[HEADER]");
      const wantBody = wantHeader || items.includes("BODY.PEEK[]");
      if (wantBody && this.withheld.has(key)) return ascii(`* ${seq} FETCH (UID ${m.uid})\r\n`);
      if (wantBody && this.nilBodies.has(key)) {
        return ascii(`* ${seq} FETCH (UID ${m.uid} BODY[${wantHeader ? "HEADER" : ""}] NIL)\r\n`);
      }
      if (items.includes("BODYSTRUCTURE")) {
        return ascii(`* ${seq} FETCH (UID ${m.uid} BODYSTRUCTURE ${bodyStructure(m.raw)})\r\n`);
      }
      if (wantHeader) return literal(seq, m.uid, "HEADER", headerBytes(m.raw));
      if (items.includes("BODY.PEEK[]")) return literal(seq, m.uid, "", m.raw);
      return ascii(
        `* ${seq} FETCH (UID ${m.uid} INTERNALDATE "${m.internaldate}" RFC822.SIZE ${m.reportedSize ?? m.raw.length})\r\n`,
      );
    });
    return [...lines, ascii(`${tag} OK done\r\n`)];
  }

  private search(tag: string, folder: FakeFolder, args: string[]): Uint8Array[] {
    const needles = args
      .join(" ")
      .split(/\s+/)
      .filter((piece) => piece.includes("@"))
      .map((piece) => piece.replace(/"/g, "").toLowerCase());
    const matches = folder.messages.filter((m) => {
      const text = UTF8_DECODER.decode(m.raw).toLowerCase();
      return needles.some((needle) => text.includes(needle));
    });
    return [
      ascii(`* SEARCH ${matches.map((m) => m.uid).join(" ")}\r\n`),
      ascii(`${tag} OK done\r\n`),
    ];
  }
}
