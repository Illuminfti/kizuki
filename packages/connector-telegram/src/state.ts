import { isPlainObject, isRfc3339 } from "@kizuki/core";
import { redactedCause, telegramError } from "./api";
import type { TelegramConnectorError } from "./api";

export const TELEGRAM_STATE_SCHEMA = "kizuki.telegram-state/v1" as const;

export interface TelegramState {
  schema: typeof TELEGRAM_STATE_SCHEMA;
  user_id: string;
  /** Secret session credential; never log or include in cursors or errors. */
  session: string;
  retry_not_before?: string;
}

const REQUIRED_KEYS = ["schema", "user_id", "session"] as const;
const ALLOWED_KEYS = new Set<string>([...REQUIRED_KEYS, "retry_not_before"]);

export function encodeState(state: TelegramState): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(validateState(state)));
}

export function parseState(bytes: Uint8Array | string): TelegramState {
  let parsed: unknown;
  try {
    const text =
      typeof bytes === "string"
        ? bytes
        : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    throw corruptState(error);
  }
  return validateState(parsed);
}

function validateState(value: unknown): TelegramState {
  if (
    !isPlainObject(value) ||
    Object.keys(value).some((key) => !ALLOWED_KEYS.has(key)) ||
    !REQUIRED_KEYS.every((key) => Object.hasOwn(value, key)) ||
    value["schema"] !== TELEGRAM_STATE_SCHEMA ||
    typeof value["user_id"] !== "string" ||
    !/^[0-9]{1,20}$/.test(value["user_id"]) ||
    typeof value["session"] !== "string" ||
    value["session"].length === 0 ||
    (value["retry_not_before"] !== undefined &&
      (!isRfc3339(value["retry_not_before"]) ||
        !Number.isFinite(Date.parse(value["retry_not_before"]))))
  ) {
    throw corruptState();
  }
  const retry = value["retry_not_before"] as string | undefined;
  return {
    schema: TELEGRAM_STATE_SCHEMA,
    user_id: value["user_id"],
    session: value["session"],
    ...(retry === undefined ? {} : { retry_not_before: retry }),
  };
}

function corruptState(cause?: unknown): TelegramConnectorError {
  return telegramError(
    "corrupt_state",
    "stored connection state is unreadable; sign in again",
    cause === undefined ? undefined : { cause: redactedCause(cause) },
  );
}

/** Reauthentication never repoints durable history to another account. */
export function assertSameTelegramIdentity(previous: Uint8Array, candidate: Uint8Array): void {
  if (parseState(previous).user_id !== parseState(candidate).user_id) {
    throw telegramError(
      "identity_mismatch",
      "replacement identity does not match the existing source",
    );
  }
}

export function assertTelegramRetryAllowed(bytes: Uint8Array | string, now = Date.now()): void {
  const retry = parseState(bytes).retry_not_before;
  const until = retry === undefined ? 0 : Date.parse(retry);
  if (until > now) {
    throw telegramError("flood_wait", "wait before retrying this source", {
      retry_after: Math.ceil((until - now) / 1000),
    });
  }
}
