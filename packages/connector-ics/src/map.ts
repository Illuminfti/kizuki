import type { AttachmentRef, CaptureEventInput, SensitivityHint, SubjectRef } from "@kizuki/core";
import {
  formatLocalDate, instantLocal, intlZones, msToLocal, occurrenceStamp, parseDateTime, toUtc,
} from "./datetime";
import type { IcsInstant, LocalDateTime, ZoneResolver } from "./datetime";
import { allValues, firstValue, unescapeText } from "./parse";
import type { ContentLine, ParsedCalendar, RawVEvent } from "./parse";

export const ICS_CONNECTOR_ID = "kizuki.ics" as const;
export const MAX_TEXT_CODE_POINTS = 262_144;
export const MAX_DISPLAY_NAME_CHARS = 120;
export const MAX_SLUG_CHARS = 64;
/** Caps per-event metadata so hostile repeated values cannot amplify calendar size. */
export const MAX_METADATA_VALUE_CHARS = 1_024;
/** A decade; larger DURATION values are treated as hostile input. */
export const MAX_DURATION_SECONDS = 10 * 365 * 86_400;

export interface MapOptions {
  /** File base name or URL hostname, used only when the calendar has no name. */
  slugSource: string;
  observedAt: string;
  now: Date;
  zones?: ZoneResolver;
}

export interface EmitInput {
  uid: string;
  event: RawVEvent;
  start: IcsInstant;
  parsed: ParsedCalendar;
  opts: MapOptions;
  calendarSlug: string;
  calendarName: string | null;
  duration: number | null;
  recurrence?: Record<string, unknown>;
  /** Slot identity in a recurring series when it differs from the moved start. */
  suffixKey?: string;
  synthesized: boolean;
  duplicate: boolean;
}

const CONTROL_CHARS = /[\x00-\x1f\x7f]/g;
const DURATION = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;

const propText = (event: RawVEvent, name: string): string =>
  unescapeText(firstValue(event, name)?.value ?? "").trim();

const propUpper = (event: RawVEvent, name: string): string =>
  (firstValue(event, name)?.value ?? "").trim().toUpperCase();

export function single(params: Record<string, string[]>): Record<string, string> {
  const flat: Record<string, string> = {};
  for (const [key, values] of Object.entries(params)) {
    if (values[0] !== undefined) flat[key] = values[0];
  }
  return flat;
}

/** Strips ASCII control characters and caps Unicode code-point length. */
export function sanitize(text: string, limit: number): string {
  const cleaned = text.replace(CONTROL_CHARS, "").trim();
  return cleaned.length <= limit ? cleaned : Array.from(cleaned).slice(0, limit).join("");
}

export function slugify(name: string): string {
  return sanitize(name, MAX_SLUG_CHARS)
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "-")
    .slice(0, MAX_SLUG_CHARS);
}

/** Escapes `#` (UID/instance separator) and `%` so crafted UIDs cannot collide with instances. */
export function encodeUid(uid: string): string {
  return uid.replace(/[%#]/g, (ch) => (ch === "#" ? "%23" : "%25"));
}

export function decodeUid(value: string): string {
  return value.replace(/%(23|25)/g, (_m, code: string) => (code === "23" ? "#" : "%"));
}

export function synthesizeUid(dtstart: string, summary: string): string {
  return new Bun.CryptoHasher("sha256").update(`${dtstart}\n${summary}`).digest("hex").slice(0, 16);
}

export function parseDuration(value: string): number | null {
  const m = DURATION.exec(value.trim().toUpperCase());
  if (m === null) return null;
  const seconds =
    Number(m[2] ?? 0) * 604_800 +
    Number(m[3] ?? 0) * 86_400 +
    Number(m[4] ?? 0) * 3_600 +
    Number(m[5] ?? 0) * 60 +
    Number(m[6] ?? 0);
  if (!Number.isSafeInteger(seconds) || seconds > MAX_DURATION_SECONDS) return null;
  return (m[1] === "-" ? -1 : 1) * seconds;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function mailtoAddress(value: string): string | null {
  const address = /^mailto:(.+)$/i.exec(value.trim())?.[1]?.trim() ?? "";
  return address.split("@").length === 2 && !/[\s\x00-\x1f\x7f]/.test(address) ? address : null;
}

function personSubject(line: ContentLine, role: "from" | "to"): SubjectRef | null {
  const address = mailtoAddress(line.value);
  if (address === null) return null;
  const name = sanitize(line.params["CN"]?.[0] ?? "", MAX_DISPLAY_NAME_CHARS);
  return { subject_id: `email:${address.toLowerCase()}`, role, ...(name ? { display_name: name } : {}) };
}

/** Deduplicates people by (subject_id, role), preferring the first usable display name. */
function collectSubjects(event: RawVEvent, calendarSlug: string): SubjectRef[] {
  const byKey = new Map<string, SubjectRef>();
  const add = (subject: SubjectRef | null): void => {
    if (subject === null) return;
    const key = `${subject.subject_id}\u0000${subject.role}`;
    const existing = byKey.get(key);
    if (existing === undefined || (existing.display_name === undefined && subject.display_name !== undefined)) {
      byKey.set(key, subject);
    }
  };
  const organizer = firstValue(event, "ORGANIZER");
  if (organizer !== undefined) add(personSubject(organizer, "from"));
  for (const attendee of allValues(event, "ATTENDEE")) add(personSubject(attendee, "to"));
  add({ subject_id: `calendar:${calendarSlug}`, role: "about" });
  return [...byKey.values()];
}

function hintFor(event: RawVEvent): SensitivityHint {
  const klass = propUpper(event, "CLASS");
  return klass === "PUBLIC" ? "public" : klass === "PRIVATE" || klass === "CONFIDENTIAL" ? "private" : "personal";
}

function attachmentsFor(event: RawVEvent): AttachmentRef[] {
  return allValues(event, "ATTACH").map((line, index) => {
    const inline = (line.params["ENCODING"]?.[0] ?? "").toUpperCase() === "BASE64";
    const rawSegment = (line.value.split("?")[0] ?? "").split("/").pop() ?? "";
    const filename = inline ? "" : sanitize(decodeSegment(rawSegment).replace(/[/\\]/g, ""), 255);
    return {
      attachment_id: `attach-${index + 1}`,
      media_type: line.params["FMTTYPE"]?.[0] ?? "application/octet-stream",
      ...(filename ? { filename } : {}),
      // Inline payloads are measured, never stored: the ledger holds refs only.
      ...(inline ? { byte_size: Math.floor((line.value.replace(/=+$/, "").length * 3) / 4) } : {}),
    };
  });
}

export function instantOf(line: ContentLine | undefined): IcsInstant | null {
  return line === undefined ? null : parseDateTime(line.value, single(line.params));
}

export function localOf(instant: IcsInstant): LocalDateTime {
  return instantLocal(instant);
}

export function textFor(event: RawVEvent): string {
  const summary = propText(event, "SUMMARY");
  const description = propText(event, "DESCRIPTION");
  const location = propText(event, "LOCATION");
  const pieces = [summary || "(no title)"];
  if (description) pieces.push(description);
  if (location) pieces.push(`Location: ${location}`);
  const joined = pieces.join("\n\n");
  if (joined.length <= MAX_TEXT_CODE_POINTS) return joined;
  const points = Array.from(joined);
  return points.length > MAX_TEXT_CODE_POINTS ? points.slice(0, MAX_TEXT_CODE_POINTS).join("") : joined;
}

export function emit(input: EmitInput): CaptureEventInput {
  const zones = input.opts.zones ?? intlZones;
  const utc = (inst: IcsInstant) => toUtc(inst, zones, input.parsed.zones);
  const metaText = (raw: string) => sanitize(raw, MAX_METADATA_VALUE_CHARS);

  const converted = utc(input.start);
  const allDay = input.start.kind === "date";
  const endInstant = instantOf(firstValue(input.event, "DTEND"));
  const durationEndMs = input.duration === null ? null : Date.parse(converted.iso) + input.duration * 1_000;
  const endsAt =
    endInstant !== null && input.recurrence === undefined
      ? utc(endInstant).iso
      : durationEndMs !== null && Number.isFinite(new Date(durationEndMs).getTime())
        ? new Date(durationEndMs).toISOString()
        : null;
  // All-day DTEND is exclusive; recurring instances shift that date with duration.
  const endsOn =
    allDay && durationEndMs !== null && Number.isFinite(durationEndMs)
      ? formatLocalDate(msToLocal(durationEndMs))
      : allDay && endInstant?.kind === "date"
        ? endInstant.date
        : undefined;

  const expanded = input.recurrence?.["expanded"] === true;
  const suffix = expanded ? `#${input.suffixKey ?? occurrenceStamp(input.start, localOf(input.start))}` : "";
  const created = instantOf(firstValue(input.event, "CREATED"));
  const lastModified = instantOf(firstValue(input.event, "LAST-MODIFIED"));
  const url = metaText(firstValue(input.event, "URL")?.value ?? "");
  const sequence = Number(firstValue(input.event, "SEQUENCE")?.value ?? "0");
  // Record CLASS in metadata so sensitivity changes trigger content-hash change detection.
  const declaredClass = metaText(firstValue(input.event, "CLASS")?.value ?? "").toUpperCase();
  const calendarName = metaText(input.calendarName ?? "");

  return {
    schema: "kizuki.event/v1",
    connector_id: ICS_CONNECTOR_ID,
    source_record_id: `${encodeUid(input.uid)}${suffix}`,
    kind: "calendar_event",
    occurred_at: converted.iso,
    observed_at: input.opts.observedAt,
    text: textFor(input.event),
    subjects: collectSubjects(input.event, input.calendarSlug),
    sensitivity_hint: hintFor(input.event),
    deleted: false,
    attachments: attachmentsFor(input.event),
    metadata: {
      uid: input.uid,
      sequence: Number.isFinite(sequence) ? sequence : 0,
      status: propUpper(input.event, "STATUS") || null,
      ...(declaredClass ? { class: declaredClass } : {}),
      location: metaText(propText(input.event, "LOCATION")) || null,
      ends_at: endsAt,
      all_day: allDay,
      ...(endsOn !== undefined ? { ends_on: endsOn } : {}),
      ...(input.duration !== null ? { duration: input.duration } : {}),
      tz: {
        ...(input.start.kind === "zoned" ? { tzid: input.start.tzid } : {}),
        approximation: converted.approximation,
      },
      ...(input.recurrence !== undefined ? { recurrence: input.recurrence } : {}),
      ...(created !== null ? { created: utc(created).iso } : {}),
      ...(lastModified !== null ? { last_modified: utc(lastModified).iso } : {}),
      ...(url ? { url } : {}),
      ...(calendarName ? { calendar_name: calendarName } : {}),
      ...(input.synthesized ? { uid_synthesized: true } : {}),
      ...(input.duplicate ? { duplicate_uid: true } : {}),
    },
  };
}

export function isCancelled(event: RawVEvent): boolean {
  return propUpper(event, "STATUS") === "CANCELLED";
}

export function tombstone(
  sourceRecordId: string,
  metadata: Record<string, unknown>,
  observedAt: string,
): CaptureEventInput {
  return {
    schema: "kizuki.event/v1",
    connector_id: ICS_CONNECTOR_ID,
    source_record_id: sourceRecordId,
    kind: "calendar_event",
    occurred_at: observedAt,
    observed_at: observedAt,
    text: "",
    subjects: [],
    deleted: true,
    attachments: [],
    metadata,
  };
}
