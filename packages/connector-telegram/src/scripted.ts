import { telegramError } from "./api";
import type { MessagesQuery, SignInFlow, TelegramApi, TelegramConnectorError, TelegramDialog, TelegramMessage, TelegramUser } from "./api";
import type { TelegramDeps } from "./connector";
import { FIXTURE_CREDENTIALS, FIXTURE_OBSERVED_AT, FIXTURE_SESSION, fixtureAccount } from "./fixture";
import type { ScriptedAccount, ScriptedSignIn } from "./fixture";

export class ScriptedTelegramApi implements TelegramApi {
  readonly calls: { method: keyof TelegramApi; args: unknown[] }[] = [];
  readonly answers: string[] = [];
  readonly #account: ScriptedAccount;
  readonly #session: string;
  readonly #hidden: TelegramDialog[] = [];
  #authorized: boolean;
  #reachable = true;
  #messageCalls = 0;
  #floodFired = false;
  #signInFloods = 0;
  #listingFlood: number | null = null;
  #probeFlood: number | null = null;
  #latency: { ms: number; wait: (ms: number) => Promise<void> } | null = null;

  constructor(account: ScriptedAccount, session: string = FIXTURE_SESSION) {
    this.#account = account;
    this.#session = session;
    this.#authorized = account.authorized;
  }

  async connect(): Promise<void> { this.#enter("connect", []); }
  async disconnect(): Promise<void> { this.calls.push({ method: "disconnect", args: [] }); }

  async isAuthorized(): Promise<boolean> {
    this.#enter("isAuthorized", []);
    if (this.#probeFlood !== null) {
      const seconds = this.#probeFlood;
      this.#probeFlood = null;
      throw waitError(seconds);
    }
    return this.#authorized;
  }

  async start(flow: SignInFlow): Promise<void> {
    this.#enter("start", [flow.phone]);
    const script = this.#account.sign_in;
    if (script === undefined) {
      throw telegramError("unauthenticated", "the scripted account refuses interactive sign-in");
    }
    if (script.flood !== undefined && this.#signInFloods < script.flood.times) {
      this.#signInFloods += 1;
      throw waitError(script.flood.seconds);
    }
    await this.#collect(flow, script, "code");
    if (script.password !== undefined) await this.#collect(flow, script, "password");
    this.#authorized = true;
  }

  async me(): Promise<TelegramUser> {
    this.#enter("me", [], true);
    return this.#account.me;
  }

  saveSession(): string {
    this.calls.push({ method: "saveSession", args: [] });
    return this.#session;
  }

  async *dialogs(limit: number): AsyncGenerator<TelegramDialog> {
    this.#enter("dialogs", [limit], true);
    await this.#latency?.wait(this.#latency.ms);
    if (this.#listingFlood !== null) {
      const seconds = this.#listingFlood;
      this.#listingFlood = null;
      throw waitError(seconds);
    }
    yield* this.#account.dialogs.slice(0, limit);
  }

  async *messages(peer_id: string, query: MessagesQuery): AsyncGenerator<TelegramMessage> {
    this.#enter("messages", [peer_id, query], true);
    await this.#latency?.wait(this.#latency.ms);
    this.#messageCalls += 1;
    const flood = this.#account.flood;
    const floods = flood !== undefined && !this.#floodFired && this.#messageCalls > flood.after_calls;
    let yielded = 0;
    for (const message of this.#account.messages[peer_id] ?? []) {
      if (message.id <= query.min_id) continue;
      if (query.max_id !== undefined && message.id >= query.max_id) continue;
      if (yielded >= query.limit) return;
      // Trigger mid-dialog wait after one message so resume semantics are exercised.
      if (floods && yielded === 1) break;
      yield message;
      yielded += 1;
    }
    if (floods) {
      this.#floodFired = true;
      throw waitError(flood.seconds);
    }
  }

  async logOut(): Promise<void> {
    this.#enter("logOut", [], true);
    this.#authorized = false;
  }

  edit(peer_id: string, id: number, text: string, edit_date: number): void {
    const message = (this.#account.messages[peer_id] ?? []).find((c) => c.id === id);
    if (message === undefined) {
      throw telegramError("parse_error", "the scripted account has no such message");
    }
    message.text = text;
    message.edit_date = edit_date;
  }

  append(peer_id: string, message: TelegramMessage): void { (this.#account.messages[peer_id] ??= []).push(message); }

  addDialog(dialog: TelegramDialog, messages: TelegramMessage[] = []): void {
    this.#account.dialogs.push(dialog);
    this.#account.messages[dialog.peer_id] = messages;
  }

  hideDialog(peer_id: string): void {
    const kept: TelegramDialog[] = [];
    for (const dialog of this.#account.dialogs) {
      (dialog.peer_id === peer_id ? this.#hidden : kept).push(dialog);
    }
    this.#account.dialogs = kept;
  }

  showDialogs(): void { this.#account.dialogs.push(...this.#hidden.splice(0)); }
  latency(ms: number, wait: (ms: number) => Promise<void>): void { this.#latency = { ms, wait }; }
  floodProbe(seconds: number): void { this.#probeFlood = seconds; }
  floodListing(seconds: number): void { this.#listingFlood = seconds; }
  revoke(): void { this.#authorized = false; }
  disconnectNetwork(): void { this.#reachable = false; }
  reconnectNetwork(): void { this.#reachable = true; }

  floodAfter(calls: number, seconds: number): void {
    this.#account.flood = { after_calls: this.#messageCalls + calls, seconds };
    this.#floodFired = false;
  }

  async #collect(flow: SignInFlow, script: ScriptedSignIn, field: "code" | "password"): Promise<void> {
    const expected = field === "code" ? script.code : script.password;
    const name = field === "code" ? "PHONE_CODE_INVALID" : "PASSWORD_HASH_INVALID";
    for (;;) {
      const supplied = field === "code" ? await flow.code() : await flow.password(script.password_hint);
      this.answers.push(supplied);
      if (supplied === expected) return;
      if (await flow.onError(name)) {
        throw telegramError("parse_error", `telegram rejected the sign-in attempt (${name})`);
      }
    }
  }

  #enter(method: keyof TelegramApi, args: unknown[], requireAuth = false): void {
    this.calls.push({ method, args });
    if (!this.#reachable) throw telegramError("unreachable", "telegram is unreachable");
    if (requireAuth && !this.#authorized) {
      throw telegramError("unauthenticated", "this session is no longer authorized");
    }
  }
}

export function scriptedDeps(
  account: ScriptedAccount = fixtureAccount(),
  session: string = FIXTURE_SESSION,
): Partial<TelegramDeps> {
  const api = new ScriptedTelegramApi(account, session);
  return {
    api: () => api,
    credentials: () => FIXTURE_CREDENTIALS,
    now: () => Date.parse(FIXTURE_OBSERVED_AT),
    sleep: async () => {},
  };
}

function waitError(seconds: number): TelegramConnectorError {
  return telegramError("flood_wait", `telegram asked us to wait ${seconds}s`, { retry_after: seconds });
}
