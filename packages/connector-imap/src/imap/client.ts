import { KizukiError } from "@kizuki/core";
import { UTF8_ENCODER, quoteImap } from "../text";
import type { ImapConn } from "../transport";
import { failureFor } from "./codes";
import { ResponseReader } from "./tokenizer";
import type { ImapResponse } from "./tokenizer";

export const COMMAND_TIMEOUT_MS = 60_000;
export const MAX_UNTAGGED = 5_000;
export const MAX_COMMAND_BYTES = 67_108_864;

export type CommandArg = { kind: "atom"; value: string } | { kind: "string"; value: string };

export const atom = (value: string): CommandArg => ({ kind: "atom", value });
export const str = (value: string): CommandArg => ({ kind: "string", value });

export interface CommandResult {
  untagged: ImapResponse[];
  tagged: ImapResponse;
}

export interface ClientOptions {
  commandTimeoutMs?: number;
  commandByteBudget?: number;
  secrets?: readonly string[];
}

type Piece = { text: string } | { literal: Uint8Array };

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

function asciiBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code > 0x7e || (code < 0x20 && code !== 0x0d && code !== 0x0a)) {
      throw new KizukiError("protocol", "kizuki.imap: refusing to send a command line that is not ASCII");
    }
    bytes[i] = code;
  }
  return bytes;
}

function refusal(
  response: ImapResponse,
  options: { login?: boolean },
  secrets: readonly string[],
): KizukiError {
  const status = response.text.split(/\s+/)[0] ?? "";
  return failureFor(response.text.slice(status.length).trim(), {
    login: options.login === true,
    secrets,
  });
}

/** Sequential IMAP command client; never logs command lines so credentials stay off stdout/logs. */
export class ImapClient {
  private readonly reader: ResponseReader;
  private readonly timeoutMs: number;
  private readonly byteBudget: number;
  private readonly secrets: readonly string[];
  private counter = 0;
  private closed = false;
  private commandStartBytes = 0;

  constructor(
    private readonly conn: ImapConn,
    options: ClientOptions = {},
  ) {
    this.reader = new ResponseReader(conn);
    this.timeoutMs = options.commandTimeoutMs ?? COMMAND_TIMEOUT_MS;
    this.byteBudget = options.commandByteBudget ?? MAX_COMMAND_BYTES;
    this.secrets = options.secrets ?? [];
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.conn.close();
  }

  private async read(deadline: number): Promise<ImapResponse> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        this.close();
        reject(new KizukiError("unreachable", "command timed out"));
      }, Math.max(0, deadline - Date.now()));
    });
    try {
      const response = await Promise.race([this.reader.next(), timeout]);
      if (response === null) {
        this.close();
        throw new KizukiError("unreachable", "server closed the connection");
      }
      if (response.tag === "*" && /^BYE\b/i.test(response.text)) {
        this.close();
        throw new KizukiError("unreachable", "server said BYE");
      }
      if (this.reader.bytesRead - this.commandStartBytes > this.byteBudget) {
        this.close();
        throw new KizukiError("protocol", "reply exceeds the command budget");
      }
      return response;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async greeting(): Promise<ImapResponse> {
    this.commandStartBytes = this.reader.bytesRead;
    return this.read(Date.now() + this.timeoutMs);
  }

  private buildPieces(command: string, args: CommandArg[], tag: string): Piece[] {
    const pieces: Piece[] = [];
    let text = `${tag} ${command}`;
    for (const arg of args) {
      if (arg.value.includes("\0")) {
        throw new KizukiError("misconfigured", "kizuki.imap: a command argument contains a NUL byte");
      }
      if (arg.kind === "atom") {
        if (!PRINTABLE_ASCII.test(arg.value)) {
          throw new KizukiError("misconfigured", "kizuki.imap: a command argument is not printable ASCII");
        }
        text += ` ${arg.value}`;
      } else if (PRINTABLE_ASCII.test(arg.value)) {
        text += ` ${quoteImap(arg.value)}`;
      } else {
        const literal = UTF8_ENCODER.encode(arg.value);
        pieces.push({ text: `${text} {${literal.length}}` }, { literal });
        text = "";
      }
    }
    pieces.push({ text });
    return pieces;
  }

  private async awaitContinuation(
    deadline: number,
    untagged: ImapResponse[],
    options: { login?: boolean },
  ): Promise<void> {
    for (;;) {
      const response = await this.read(deadline);
      if (response.tag === "+") return;
      if (response.tag !== "*") throw refusal(response, options, this.secrets);
      this.collect(untagged, response);
    }
  }

  private collect(untagged: ImapResponse[], response: ImapResponse): void {
    if (untagged.length >= MAX_UNTAGGED) {
      this.close();
      throw new KizukiError("protocol", "too many untagged responses");
    }
    untagged.push(response);
  }

  async send(
    command: string,
    args: CommandArg[] = [],
    options: { login?: boolean } = {},
  ): Promise<CommandResult> {
    this.counter += 1;
    this.commandStartBytes = this.reader.bytesRead;
    const tag = `A${String(this.counter).padStart(4, "0")}`;
    const pieces = this.buildPieces(command, args, tag);
    const deadline = Date.now() + this.timeoutMs;
    const untagged: ImapResponse[] = [];

    for (let i = 0; i < pieces.length; i += 1) {
      const piece = pieces[i]!;
      if ("literal" in piece) {
        await this.conn.send(piece.literal);
        continue;
      }
      await this.conn.send(asciiBytes(`${piece.text}\r\n`));
      if (i + 1 < pieces.length) await this.awaitContinuation(deadline, untagged, options);
    }

    for (;;) {
      const response = await this.read(deadline);
      if (response.tag !== tag) {
        this.collect(untagged, response);
        continue;
      }
      if (/^OK\b/i.test(response.text)) return { untagged, tagged: response };
      throw refusal(response, options, this.secrets);
    }
  }
}
