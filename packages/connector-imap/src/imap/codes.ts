import { KizukiError } from "@kizuki/core";
import type { KizukiErrorCode } from "@kizuki/core";
import { UTF8_ENCODER, bytesToLatin1, stripControls } from "../text";

const MAX_DETAIL_CHARS = 200;
const MAX_SCAN_CHARS = 4_096;
const REDACTED = "[redacted]";
const MIN_REDACTABLE_CHARS = 3;

const CODE_MAP: Record<string, KizukiErrorCode> = {
  AUTHENTICATIONFAILED: "unauthenticated",
  AUTHORIZATIONFAILED: "unauthenticated",
  EXPIRED: "unauthenticated",
  PRIVACYREQUIRED: "unauthenticated",
  LIMIT: "rate_limited",
  INUSE: "rate_limited",
  UNAVAILABLE: "unreachable",
};

export function redactSecrets(text: string, secrets: readonly string[]): string {
  const usable = [...new Set(secrets)]
    .filter((secret) => secret.length >= MIN_REDACTABLE_CHARS)
    .sort((a, b) => b.length - a.length);
  if (usable.length === 0) return text;
  const pattern = new RegExp(usable.map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "gi");
  return text.replace(pattern, REDACTED);
}

/** Display spellings (NFC/NFD + latin-1 wire echo) a server could reflect for a credential. */
export function secretSpellings(secret: string): string[] {
  const canonical = [...new Set([secret, secret.normalize("NFC"), secret.normalize("NFD")])];
  return [
    ...new Set(
      canonical.flatMap((value) => {
        const latin = bytesToLatin1(UTF8_ENCODER.encode(value));
        return latin === value ? [value] : [value, latin];
      }),
    ),
  ];
}

function leaks(text: string, secrets: readonly string[]): boolean {
  const squashed = text.toLowerCase().replace(/\s+/g, "");
  return secrets.some((secret) => {
    const needle = secret.toLowerCase().replace(/\s+/g, "");
    return needle.length > 0 && squashed.includes(needle);
  });
}

/** Strips controls, redacts credentials, caps length, and drops text if any secret still leaks. */
export function sanitizeDetail(text: string, secrets: readonly string[] = []): string {
  const cleaned = redactSecrets(stripControls(text, MAX_SCAN_CHARS), secrets);
  const capped = [...cleaned].slice(0, MAX_DETAIL_CHARS).join("");
  return leaks(capped, secrets) ? "" : capped;
}

export function responseCode(text: string): string | null {
  const match = /^\[([A-Za-z0-9-]+)(?:\s[^\]]*)?\]/.exec(text.trim());
  return match === null ? null : (match[1] ?? "").toUpperCase();
}

export function failureFor(
  text: string,
  options: { login: boolean; secrets?: readonly string[] },
): KizukiError {
  const code = responseCode(text);
  const mapped = code === null ? undefined : CODE_MAP[code];
  // Only an uncoded LOGIN refusal implies bad credentials; coded faults remain protocol errors.
  const fallback: KizukiErrorCode = code === null && options.login ? "unauthenticated" : "protocol";
  const detail = sanitizeDetail(text, options.secrets ?? []);
  return new KizukiError(mapped ?? fallback, detail.length > 0 ? detail : "server refused the command");
}
