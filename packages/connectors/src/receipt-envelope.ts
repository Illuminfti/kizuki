import { isPlainObject, isRfc3339, validateEventInput, type CaptureEventInput } from "@kizuki/core";
import { sha256Hex } from "./source-id";

export type EnvelopeRefusalCode =
  | "consent_required" | "invalid_observation" | "byte_limit"
  | "invalid_json" | "not_object" | "invalid_record"
  | "unexpected_reference" | "digest_mismatch";

export interface ReceiptRefusal<C extends string = EnvelopeRefusalCode> {
  status: "refused";
  code: C;
  reason: string;
}

export function refused<C extends string>(code: C, reason: string): ReceiptRefusal<C> {
  return { status: "refused", code, reason };
}

export function parseReceiptJsonObject(
  source: string,
  input: { observedAt: string; consent?: string },
  opts: { consent: string; maxBytes: number; noun: string },
): { status: "decoded"; raw: Record<string, unknown> } | ReceiptRefusal {
  if (input.consent !== opts.consent) return refused("consent_required", "explicit owner-selected local file consent is required");
  if (!isRfc3339(input.observedAt)) return refused("invalid_observation", "observedAt must be RFC3339");
  if (Buffer.byteLength(source, "utf8") > opts.maxBytes) return refused("byte_limit", `${opts.noun} exceeds the adapter byte limit`);
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    return refused("invalid_json", `${opts.noun} is not one JSON value`);
  }
  if (!isPlainObject(raw)) return refused("not_object", `${opts.noun} must be one JSON object`);
  // A file may itself contain a status field. Keep it separate from parser state.
  return { status: "decoded", raw };
}

export function verifyReferencedBytes(
  supplied: Readonly<Record<string, string>> | undefined,
  refs: readonly string[],
  opts: { digestRe: RegExp; prefix: string; noun: string },
): { missingDigests: string[] } | ReceiptRefusal {
  if (supplied !== undefined && !isPlainObject(supplied)) {
    return refused("invalid_record", "referenced bytes must be a record of digest to text");
  }
  const have = new Set<string>();
  if (supplied !== undefined) {
    for (const [key, bytes] of Object.entries(supplied)) {
      if (!opts.digestRe.test(key) || !refs.includes(key)) {
        return refused("unexpected_reference", `referenced bytes name a digest this ${opts.noun} does not use`);
      }
      if (typeof bytes !== "string") return refused("invalid_record", "referenced bytes must be text");
      if (`${opts.prefix}${sha256Hex(bytes)}` !== key) {
        return refused("digest_mismatch", "supplied bytes do not match the content address");
      }
      have.add(key);
    }
  }
  return { missingDigests: refs.filter((ref) => !have.has(ref)) };
}

export function finalizeReceiptEvent(
  draft: CaptureEventInput,
  missingDigests: readonly string[],
  noun: string,
):
  | {
      status: "normalized" | "partial";
      code: "ok" | "referenced_bytes_unavailable";
      event: CaptureEventInput;
      missingDigests: readonly string[];
    }
  | ReceiptRefusal {
  const event = validateEventInput(draft);
  if (!event.ok) return refused("invalid_record", `${noun} does not fit kizuki.event/v1`);
  return missingDigests.length > 0
    ? { status: "partial", code: "referenced_bytes_unavailable", event: event.value, missingDigests }
    : { status: "normalized", code: "ok", event: event.value, missingDigests };
}
