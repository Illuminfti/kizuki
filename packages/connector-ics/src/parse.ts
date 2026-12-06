import { KizukiError } from "@kizuki/core";
import { unfold } from "./unfold";

export const MAX_COMPONENTS = 20_000;
export const MAX_NESTING = 8;

export interface ContentLine {
  name: string;
  params: Record<string, string[]>;
  /** Raw value; TEXT properties pass through `unescapeText`. */
  value: string;
}

export interface ZoneInfo {
  tzid: string;
  standardOffsetMinutes: number | null;
}

export interface RawVEvent {
  lines: ContentLine[];
}

export interface ParsedCalendar {
  calendar: { name: string | null; prodid: string | null };
  zones: Map<string, ZoneInfo>;
  events: RawVEvent[];
}

const EVENT_PROPERTIES = new Set([
  "UID", "DTSTART", "DTEND", "DURATION", "SUMMARY", "DESCRIPTION", "LOCATION",
  "ORGANIZER", "ATTENDEE", "STATUS", "CLASS", "SEQUENCE", "CREATED",
  "LAST-MODIFIED", "URL", "RRULE", "RDATE", "EXDATE", "RECURRENCE-ID", "ATTACH",
]);

function parseError(detail: string): never {
  throw new KizukiError("parse_error", `kizuki.ics: ${detail}`);
}

export function unescapeText(value: string): string {
  return value.replace(/\\([\s\S]?)/g, (_m, ch: string) =>
    ch === "n" || ch === "N" ? "\n" : ch,
  );
}

function splitUnquoted(input: string, delimiter: string, stripQuotes: boolean): string[] {
  const out: string[] = [];
  let current = "";
  let quoted = false;
  for (const ch of input) {
    if (ch === '"') {
      quoted = !quoted;
      if (!stripQuotes) current += ch;
    } else if (ch === delimiter && !quoted) {
      out.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  out.push(current);
  return out;
}

function splitParams(head: string): { name: string; params: Record<string, string[]> } {
  const [rawName = "", ...pieces] = splitUnquoted(head, ";", false);
  const params: Record<string, string[]> = {};
  for (const piece of pieces) {
    const sep = piece.indexOf("=");
    if (sep === -1) continue;
    const key = piece.slice(0, sep).trim().toUpperCase();
    if (key.length > 0) params[key] = splitUnquoted(piece.slice(sep + 1), ",", true);
  }
  return { name: rawName.trim().toUpperCase(), params };
}

export function parseContentLine(line: string): ContentLine | null {
  let colon = -1;
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') quoted = !quoted;
    else if (ch === ":" && !quoted) {
      colon = i;
      break;
    }
  }
  if (colon <= 0) return null;
  const { name, params } = splitParams(line.slice(0, colon));
  return name.length === 0 ? null : { name, params, value: line.slice(colon + 1) };
}

export function firstValue(event: RawVEvent, name: string): ContentLine | undefined {
  return event.lines.find((line) => line.name === name);
}

export function allValues(event: RawVEvent, name: string): ContentLine[] {
  return event.lines.filter((line) => line.name === name);
}

function offsetMinutes(value: string): number | null {
  const match = /^([+-])(\d{2})(\d{2})(\d{2})?$/.exec(value.trim());
  if (match === null) return null;
  return (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]));
}

/** Reads VCALENDAR, VTIMEZONE and VEVENT; ignores VTODO/VJOURNAL/VFREEBUSY/VALARM. */
export function parseIcs(text: string): ParsedCalendar {
  const stack: Array<{ name: string; lines: ContentLine[] }> = [];
  const events: RawVEvent[] = [];
  const zones = new Map<string, ZoneInfo>();
  const calendar: ParsedCalendar["calendar"] = { name: null, prodid: null };
  let components = 0;
  let sawCalendar = false;
  let zone: ZoneInfo | null = null;
  let zoneSection: "STANDARD" | "DAYLIGHT" | null = null;

  for (const raw of unfold(text)) {
    const line = parseContentLine(raw);
    if (line === null) continue;

    if (line.name === "BEGIN") {
      const component = line.value.trim().toUpperCase();
      if (++components > MAX_COMPONENTS) parseError("calendar has too many components");
      if (stack.length === 0 && component !== "VCALENDAR") {
        parseError("no VCALENDAR component around the calendar content");
      }
      if (stack.length === 0 && sawCalendar) parseError("more than one VCALENDAR component");
      stack.push({ name: component, lines: [] });
      if (stack.length > MAX_NESTING) parseError("calendar components nest too deeply");
      if (component === "VCALENDAR") sawCalendar = true;
      else if (component === "VTIMEZONE") zone = { tzid: "", standardOffsetMinutes: null };
      else if (component === "STANDARD" || component === "DAYLIGHT") zoneSection = component;
      continue;
    }

    if (line.name === "END") {
      const component = line.value.trim().toUpperCase();
      const frame = stack.pop();
      if (frame === undefined || frame.name !== component) {
        parseError("calendar components are not balanced");
      }
      if (component === "VEVENT") events.push({ lines: frame.lines });
      else if (component === "VTIMEZONE" && zone !== null) {
        if (zone.tzid.length > 0) zones.set(zone.tzid, zone);
        zone = null;
      } else if (component === "STANDARD" || component === "DAYLIGHT") {
        zoneSection = null;
      }
      continue;
    }

    const frame = stack[stack.length - 1];
    if (frame === undefined) continue;
    if (frame.name === "VCALENDAR") {
      if (line.name === "X-WR-CALNAME") calendar.name = unescapeText(line.value);
      else if (line.name === "PRODID") calendar.prodid = unescapeText(line.value);
    } else if (zone !== null) {
      if (line.name === "TZID" && frame.name === "VTIMEZONE") zone.tzid = line.value.trim();
      // Fixed-offset fallback uses STANDARD only; DST transitions are not modeled as fixed offsets.
      else if (line.name === "TZOFFSETTO" && zoneSection === "STANDARD") {
        zone.standardOffsetMinutes = offsetMinutes(line.value);
      }
    } else if (frame.name === "VEVENT" && EVENT_PROPERTIES.has(line.name)) {
      frame.lines.push(line);
    }
  }

  if (!sawCalendar) parseError("no VCALENDAR component");
  // Reject half-downloaded feeds so truncated snapshots never tombstone cut-off events.
  if (stack.length > 0) parseError("calendar ends inside a component");
  return { calendar, zones, events };
}
