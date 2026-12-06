import type { AppCredentials, TelegramDialog, TelegramMessage, TelegramUser } from "./api";

/** Synthetic offline fixture account used by tests and `fixture()`. */
export const FIXTURE_SESSION = "fixture-session-token-not-a-real-credential";
export const FIXTURE_CREDENTIALS: AppCredentials = { api_id: 12345, api_hash: "cafe" };
export const FIXTURE_OBSERVED_AT = "2026-01-01T00:00:00.000Z";

export interface ScriptedSignIn {
  code: string;
  password?: string;
  password_hint?: string;
  flood?: { seconds: number; times: number };
}

export interface ScriptedAccount {
  me: TelegramUser;
  authorized: boolean;
  dialogs: TelegramDialog[];
  messages: Record<string, TelegramMessage[]>;
  flood?: { after_calls: number; seconds: number };
  sign_in?: ScriptedSignIn;
}

const at = (day: number, hour: number, minute: number): number =>
  Math.floor(Date.UTC(2026, 0, day, hour, minute, 0) / 1000);

const msg = (
  peer_id: string,
  id: number,
  date: number,
  text: string,
  extra: Partial<TelegramMessage> = {},
): TelegramMessage => ({ peer_id, id, date, text, out: false, service: false, ...extra });

const GRACE = { id: "1002", display: "grace", kind: "user" } as const;
const LINUS = { id: "1003", display: "linus", kind: "user" } as const;

const PRIVATE_MESSAGES: TelegramMessage[] = [
  msg("1002", 1, at(2, 9, 0), "morning"),
  msg("1002", 2, at(2, 9, 5), "morning back", { out: true }),
  msg("1002", 3, at(2, 9, 10), "", {
    attachment: {
      attachment_id: "5001",
      media_type: "application/pdf",
      filename: "agenda.pdf",
      byte_size: 2048,
    },
  }),
  msg("1002", 4, at(2, 9, 15), "got it", { out: true, reply_to: 3 }),
  msg("1002", 5, at(2, 9, 20), "see you at the standup"),
];

const GROUP_MESSAGES: TelegramMessage[] = [
  msg("-42", 10, at(3, 10, 0), "standup at ten", { from: GRACE }),
  msg("-42", 11, at(3, 10, 2), "on my way", { from: LINUS, edit_date: at(3, 10, 4) }),
  msg("-42", 12, at(3, 10, 5), "", { service: true, from: LINUS }),
  msg("-42", 13, at(3, 10, 8), "sharing the agenda here too", {
    out: true,
    from: { id: "1001", display: "@ada", kind: "user" },
    forward_from: { id: "1002", name: "grace", date: at(2, 9, 10) },
  }),
];

const CHANNEL_MESSAGES: TelegramMessage[] = [
  msg("-100777", 20, at(4, 12, 0), "acme ships the first release", { post_author: "grace" }),
  msg("-100777", 21, at(4, 12, 30), "release notes are attached", {
    attachment: { attachment_id: "7001", media_type: "image/jpeg" },
  }),
  msg("-100777", 22, at(4, 13, 0), "", { media_kind: "MessageMediaPoll" }),
  msg("-100777", 23, at(4, 13, 30), "thanks for reading", { from: GRACE }),
];

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  for (const entry of Object.values(value)) deepFreeze(entry);
  return Object.freeze(value);
}

/** Deep-frozen so exported fixture consumers cannot mutate conformance samples. */
export const FIXTURE_ACCOUNT: ScriptedAccount = deepFreeze({
  me: { id: "1001", username: "ada", first_name: "ada", bot: false },
  authorized: true,
  dialogs: [
    { peer_id: "1002", peer_type: "user", title: "grace", top_message_id: 5 },
    { peer_id: "-42", peer_type: "group", title: "acme planning", top_message_id: 13 },
    { peer_id: "-100777", peer_type: "channel", title: "acme news", top_message_id: 23 },
  ],
  messages: {
    "1002": PRIVATE_MESSAGES,
    "-42": GROUP_MESSAGES,
    "-100777": CHANNEL_MESSAGES,
  },
  sign_in: { code: "22222" },
});

export function fixtureAccount(overrides: Partial<ScriptedAccount> = {}): ScriptedAccount {
  return { ...(structuredClone(FIXTURE_ACCOUNT) as ScriptedAccount), ...overrides };
}
