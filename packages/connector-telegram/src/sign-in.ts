import type { ConnectionStateWriter, SignInDisplay, SignInIo } from "@kizuki/core";
import { safeCause, telegramError, waitSeconds } from "./api";
import type { DataCenter, SignInFlow, TelegramApi, TelegramConnectorError, TelegramUser } from "./api";
import { requireAppCredentials } from "./app-credentials";
import { userDisplay } from "./map";
import { disconnectQuietly } from "./session";
import type { SessionDeps } from "./session";
import { TELEGRAM_STATE_SCHEMA, encodeState } from "./state";

export { waitSeconds };

const MAX_ATTEMPTS = 3;
const MAX_BLANK_ANSWERS = 3;
const MAX_SILENT_WAIT_SECONDS = 60;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/gu;

export const PHONE_FORMAT = /^\+[0-9]{6,15}$/;

/** Strips terminal control sequences from provider-supplied text before printing. */
export function terminalSafe(text: string): string {
  return text.replace(CONTROL, " ").replace(/\s+/gu, " ").trim();
}

export async function runSignIn(
  api: TelegramApi,
  io: SignInIo,
  phone: string,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  let failures = 0;
  let blanks = 0;
  let aborted = false;
  let abandoned: TelegramConnectorError | null = null;

  const ask = async (question: string, opts?: { secret?: boolean }): Promise<string> => {
    for (;;) {
      const value = await io.prompt(question, opts);
      if (value.trim().length > 0) return value;
      io.notify("nothing was entered, try again");
      if (++blanks >= MAX_BLANK_ANSWERS) {
        abandoned = telegramError("sign_in_aborted", "sign-in was abandoned; nothing was entered");
        throw abandoned;
      }
    }
  };

  const flow: SignInFlow = {
    phone,
    code: async () => (await ask("Code Telegram sent you: ")).trim(),
    password: (hint) =>
      ask(
        hint === undefined
          ? "Two-step verification password: "
          : `Two-step verification password (hint: ${terminalSafe(hint)}): `,
        { secret: true },
      ),
    onError: async (name) => {
      io.notify(
        name.startsWith("PASSWORD")
          ? "that password was not accepted, try again"
          : "that code was not accepted, try again",
      );
      aborted = ++failures >= MAX_ATTEMPTS;
      return aborted;
    },
  };

  const assertActive = (error?: unknown): void => {
    // Enforce our abort decision even if the adapter swallows or returns cleanly.
    if (abandoned !== null) throw abandoned;
    if (aborted) {
      throw telegramError("sign_in_aborted", "sign-in was abandoned after repeated rejected attempts", {
        cause: safeCause(error),
      });
    }
  };

  let waited = false;
  for (;;) {
    try {
      await api.start(flow);
    } catch (error) {
      assertActive(error);
      const seconds = waitSeconds(error);
      if (waited || seconds === null || seconds > MAX_SILENT_WAIT_SECONDS) throw error;
      waited = true;
      io.notify(`Telegram asked us to wait ${seconds}s`);
      await sleep(seconds * 1000);
      continue;
    }
    assertActive();
    return;
  }
}

export interface EnrollDeps extends SessionDeps {
  sleep: (ms: number) => Promise<void>;
  dataCenter: () => DataCenter | null;
}

export async function enroll(
  deps: EnrollDeps,
  io: SignInIo,
  state: ConnectionStateWriter,
): Promise<SignInDisplay> {
  const credentials = requireAppCredentials(deps.credentials);
  // Validate test DC override before prompting the owner.
  const dataCenter = deps.dataCenter();
  const phone = (
    await io.prompt("Telegram phone number (international format, e.g. +15551234567): ", { secret: true })
  ).trim();
  if (!PHONE_FORMAT.test(phone)) {
    throw telegramError("invalid_phone", "phone number must be in international format");
  }
  const api = deps.api("", credentials, dataCenter ?? undefined);
  let me: TelegramUser;
  try {
    await api.connect();
    await runSignIn(api, io, phone, deps.sleep);
    me = await api.me();
    await state.write(
      encodeState({ schema: TELEGRAM_STATE_SCHEMA, user_id: me.id, session: api.saveSession() }),
    );
  } finally {
    await disconnectQuietly(api);
  }
  const label = terminalSafe(userDisplay(me));
  return { display: label.length === 0 ? `user ${me.id}` : label };
}
