import { TelegramConnectorError, redactedCause, telegramError } from "./api";

const DEAD_SESSION = new Set([
  "AUTH_KEY_UNREGISTERED",
  "AUTH_KEY_INVALID",
  "AUTH_KEY_DUPLICATED",
  "SESSION_REVOKED",
  "SESSION_EXPIRED",
  "USER_DEACTIVATED",
  "USER_DEACTIVATED_BAN",
]);

const REFUSED_CREDENTIAL = new Set([
  "PHONE_CODE_INVALID",
  "PHONE_CODE_EMPTY",
  "PHONE_CODE_EXPIRED",
  "PHONE_CODE_HASH_EMPTY",
  "PASSWORD_HASH_INVALID",
]);

export function isRefusedCredential(name: string): boolean {
  return REFUSED_CREDENTIAL.has(name);
}

export interface ProviderErrors {
  isFloodWait(error: unknown): error is { seconds: number };
  isRpcError(error: unknown): error is { errorMessage: string };
}

/** Classifies provider failures into local vocabulary without repeating provider text. */
export function classify(error: unknown, errors: ProviderErrors): TelegramConnectorError {
  if (error instanceof TelegramConnectorError) return error;
  const cause = redactedCause(error);
  if (errors.isFloodWait(error)) {
    const s = error.seconds;
    const valid = typeof s === "number" && Number.isSafeInteger(s) && s >= 0;
    return valid
      ? telegramError("flood_wait", `telegram asked us to wait ${s}s`, { retry_after: s, cause })
      : telegramError("flood_wait", "telegram asked us to wait, without saying how long", { cause });
  }
  if (!errors.isRpcError(error)) {
    return telegramError("unreachable", "telegram is unreachable", { cause });
  }
  const raw = error.errorMessage;
  if (DEAD_SESSION.has(raw)) {
    return telegramError("unauthenticated", "the stored session is no longer authorized; sign in again", { cause });
  }
  if (raw === "PHONE_NUMBER_INVALID") {
    return telegramError("invalid_phone", "telegram rejected the phone number", { cause });
  }
  return telegramError("parse_error", "telegram refused the request", { cause });
}

/** Wraps an async provider stream and mapper so every thrown error is classified. */
export async function* guarded<T, U>(
  open: () => AsyncIterable<T>,
  map: (item: T) => U | null,
  errors: ProviderErrors,
): AsyncGenerator<U> {
  try {
    for await (const item of open()) {
      const mapped = map(item);
      if (mapped !== null) yield mapped;
    }
  } catch (error) {
    throw classify(error, errors);
  }
}
