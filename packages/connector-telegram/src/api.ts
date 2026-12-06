/** Plain records for connector logic so provider types stay inside `client.ts`. */
export type PeerType = "user" | "group" | "channel";

export const PEER_TYPES: readonly PeerType[] = ["user", "group", "channel"];

export interface AppCredentials {
  api_id: number;
  api_hash: string;
}

export interface TelegramUser {
  id: string;
  username?: string;
  first_name?: string;
  last_name?: string;
  bot: boolean;
}

export interface TelegramDialog {
  peer_id: string;
  peer_type: PeerType;
  title: string;
  top_message_id: number;
}

export interface TelegramAttachment {
  attachment_id: string;
  media_type: string;
  filename?: string;
  byte_size?: number;
}

export interface TelegramMessage {
  peer_id: string;
  id: number;
  date: number;
  text: string;
  out: boolean;
  from?: { id: string; display: string; kind: "user" | "chat" };
  post_author?: string;
  reply_to?: number;
  forward_from?: { id?: string; name?: string; date?: number };
  edit_date?: number;
  grouped_id?: string;
  service: boolean;
  attachment?: TelegramAttachment;
  media_kind?: string;
}

export interface SignInFlow {
  phone: string;
  code(): Promise<string>;
  password(hint?: string): Promise<string>;
  /** Return true to abort; called with the provider error name only. */
  onError(errorName: string): Promise<boolean>;
}

export interface MessagesQuery {
  min_id: number;
  max_id?: number;
  limit: number;
}

export interface TelegramApi {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  isAuthorized(): Promise<boolean>;
  start(flow: SignInFlow): Promise<void>;
  me(): Promise<TelegramUser>;
  saveSession(): string;
  dialogs(limit: number): AsyncIterable<TelegramDialog>;
  /** Oldest to newest, ids strictly ascending, never more than `limit` items. */
  messages(peer_id: string, query: MessagesQuery): AsyncIterable<TelegramMessage>;
  logOut(): Promise<void>;
}

export interface DataCenter {
  id: 1 | 2 | 3;
  address: string;
  port: number;
}

export type TelegramApiFactory = (
  session: string,
  credentials: AppCredentials,
  dataCenter?: DataCenter,
) => TelegramApi;

export type TelegramErrorCode =
  | "closed"
  | "state_persistence_failed"
  | "placeholder_credentials"
  | "invalid_test_dc"
  | "missing_session"
  | "missing_cursor_store"
  | "corrupt_state"
  | "invalid_phone"
  | "sign_in_aborted"
  | "identity_mismatch"
  | "unauthenticated"
  | "flood_wait"
  | "unreachable"
  | "parse_error";

/** Strips message, name, and cause chain so credential or provider text never leaks. */
export function redactedCause(error: unknown): Error {
  const shape = error instanceof Error ? "Error" : typeof error;
  return new Error(`kizuki.telegram: ${shape} (details withheld)`);
}

export function safeCause(error: unknown): Error {
  return error instanceof TelegramConnectorError ? error : redactedCause(error);
}

/** Local error class to avoid a cycle with `@kizuki/connectors`. Never embed secrets or user text. */
export class TelegramConnectorError extends Error {
  readonly code: TelegramErrorCode;
  readonly retry_after: number | undefined;

  constructor(
    code: TelegramErrorCode,
    message: string,
    options?: { retry_after?: number; cause?: unknown },
  ) {
    super(message, options);
    this.name = "TelegramConnectorError";
    this.code = code;
    this.retry_after = options?.retry_after;
  }
}

export function telegramError(
  code: TelegramErrorCode,
  detail: string,
  options?: { retry_after?: number; cause?: unknown },
): TelegramConnectorError {
  return new TelegramConnectorError(code, `kizuki.telegram: ${detail}`, options);
}

export function waitSeconds(error: unknown): number | null {
  return error instanceof TelegramConnectorError &&
    error.code === "flood_wait" &&
    error.retry_after !== undefined &&
    Number.isSafeInteger(error.retry_after) &&
    error.retry_after > 0
    ? error.retry_after
    : null;
}
