import { KizukiError, isPlainObject } from "@kizuki/core";

export const ICS_STATE_SCHEMA = "kizuki.ics-state/v1" as const;

/** Private calendar URLs carry capability tokens; keep them in opaque state only. */
export interface IcsState {
  schema: typeof ICS_STATE_SCHEMA;
  url: string;
}

function refuse(requirement: string, cause?: unknown): never {
  throw new KizukiError(
    "misconfigured",
    `kizuki.ics: connection state ${requirement}`,
    cause === undefined ? undefined : { cause },
  );
}

export function normalizeCalendarUrl(raw: string): string {
  const trimmed = raw.trim();
  const rewritten = /^webcal:\/\//i.test(trimmed)
    ? `https://${trimmed.slice("webcal://".length)}`
    : trimmed;
  try {
    const parsed = new URL(rewritten);
    if (parsed.protocol === "https:") return parsed.toString();
  } catch {
    // Fall through to the uniform https-only error below.
  }
  throw new KizukiError("misconfigured", "kizuki.ics: only https:// calendar URLs are supported");
}

export function parseIcsState(text: string): IcsState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (cause) {
    refuse("is not readable", cause);
  }
  if (!isPlainObject(parsed)) refuse("must be an object");
  for (const key of Object.keys(parsed)) {
    if (key !== "schema" && key !== "url") refuse("has an unknown field");
  }
  if (parsed["schema"] !== ICS_STATE_SCHEMA) refuse(`schema must be ${ICS_STATE_SCHEMA}`);
  const url = parsed["url"];
  if (typeof url !== "string" || url.length === 0) refuse("field url must be a non-empty string");
  if (!url.startsWith("https://")) refuse("field url must be an https URL");
  return { schema: ICS_STATE_SCHEMA, url };
}

export function serializeIcsState(state: IcsState): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ schema: state.schema, url: state.url }));
}
