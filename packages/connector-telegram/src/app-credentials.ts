import { TelegramConnectorError } from "./api";
import type { AppCredentials } from "./api";

// Keep as literal top-level member expressions so `Bun.build` `define` substitutes them.
const COMPILED_API_ID: string = process.env.KIZUKI_TELEGRAM_API_ID ?? "0";
const COMPILED_API_HASH: string = process.env.KIZUKI_TELEGRAM_API_HASH ?? "";

export const PLACEHOLDER_CREDENTIALS_MESSAGE =
  "kizuki.telegram: app credentials are not compiled in; build with KIZUKI_TELEGRAM_API_ID and KIZUKI_TELEGRAM_API_HASH set (see packages/connector-telegram/README.md)";

/** Returns `null` when either credential is a placeholder; `source` is for tests. */
export function appCredentials(
  source: { api_id: string; api_hash: string } = {
    api_id: COMPILED_API_ID,
    api_hash: COMPILED_API_HASH,
  },
): AppCredentials | null {
  if (typeof source.api_hash !== "string" || source.api_hash.trim().length === 0) return null;
  if (typeof source.api_id !== "string" || !/^[1-9][0-9]*$/.test(source.api_id)) return null;
  const id = Number(source.api_id);
  return Number.isSafeInteger(id) && id > 0 ? { api_id: id, api_hash: source.api_hash } : null;
}

export function requireAppCredentials(credentials: () => AppCredentials | null): AppCredentials {
  const resolved = credentials();
  if (resolved !== null) return resolved;
  throw new TelegramConnectorError("placeholder_credentials", PLACEHOLDER_CREDENTIALS_MESSAGE);
}
