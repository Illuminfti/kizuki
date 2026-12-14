import type { ConnectionStateWriter, SignInDisplay, SignInIo } from "@kizuki/core";
import type { IcsFetcher } from "./fetch";
import { sanitize } from "./map";
import { parseIcs } from "./parse";
import { ICS_STATE_SCHEMA, normalizeCalendarUrl, serializeIcsState } from "./state";

export const MAX_DISPLAY_CHARS = 80;

/**
 * URL mode: fetch and parse once to verify, then store as opaque state bytes
 * because a private calendar URL embeds its own capability token.
 */
export async function signInIcs(
  io: SignInIo,
  writer: ConnectionStateWriter,
  fetcher: IcsFetcher,
): Promise<SignInDisplay> {
  const url = normalizeCalendarUrl(await io.prompt("Calendar URL (https:// or webcal://): "));
  const parsed = parseIcs((await fetcher(url, {})).text);
  await writer.write(serializeIcsState({ schema: ICS_STATE_SCHEMA, url }));
  const name = parsed.calendar.name;
  return {
    display: sanitize(name && name.length > 0 ? name : urlLabel(url), MAX_DISPLAY_CHARS),
  };
}

export function urlLabel(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "calendar";
  }
}
