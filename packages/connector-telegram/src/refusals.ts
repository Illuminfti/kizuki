import { redactedCause, telegramError } from "./api";
import type { TelegramConnectorError } from "./api";

/** Fail-closed local refusals raised before touching Telegram. */
export const notSignedIn = (cause?: unknown): TelegramConnectorError =>
  telegramError(
    "missing_session",
    "not signed in; run: kizuki connect telegram",
    cause === undefined ? undefined : { cause: redactedCause(cause) },
  );

export const revoked = (): TelegramConnectorError =>
  telegramError("unauthenticated", "access was revoked; sign in again");

export const notConnected = (): TelegramConnectorError =>
  telegramError("missing_session", "connect() has not been called");

export const noCursorStore = (): TelegramConnectorError =>
  telegramError("missing_cursor_store", "the host did not lend its cursor store");
