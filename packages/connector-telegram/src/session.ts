import type { SecretResolver } from "@kizuki/core";
import { telegramError, waitSeconds } from "./api";
import type { AppCredentials, TelegramApi, TelegramApiFactory, TelegramUser } from "./api";
import { requireAppCredentials } from "./app-credentials";
import { notSignedIn } from "./refusals";
import { assertTelegramRetryAllowed, parseState } from "./state";
import type { TelegramState } from "./state";

export interface SessionDeps {
  api: TelegramApiFactory;
  credentials: () => AppCredentials | null;
}

export async function disconnectQuietly(api: TelegramApi): Promise<void> {
  try {
    await api.disconnect();
  } catch {
    return;
  }
}

/** Resolves a stored session ref into an authorized, identity-verified client. */
export async function openSession(
  deps: SessionDeps,
  ref: string,
  resolve: SecretResolver,
  options: {
    now?: () => number;
    onState?: (state: TelegramState) => void;
    onFlood?: (seconds: number) => Promise<void>;
  } = {},
): Promise<{ api: TelegramApi; self: TelegramUser }> {
  let text: string;
  try {
    text = await resolve(ref);
  } catch (error) {
    throw notSignedIn(error);
  }
  const state = parseState(text);
  options.onState?.(state);
  assertTelegramRetryAllowed(text, options.now?.() ?? Date.now());
  const api = deps.api(state.session, requireAppCredentials(deps.credentials));
  try {
    await api.connect();
    if (!(await api.isAuthorized())) {
      throw telegramError("unauthenticated", "the stored session is no longer authorized; sign in again");
    }
    const self = await api.me();
    if (self.id !== state.user_id) {
      throw telegramError("identity_mismatch", "signed-in account does not match the stored connection");
    }
    return { api, self };
  } catch (error) {
    const seconds = waitSeconds(error);
    try {
      if (seconds !== null) await options.onFlood?.(seconds);
    } finally {
      await disconnectQuietly(api);
    }
    throw error;
  }
}
