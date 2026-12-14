import { KizukiError } from "@kizuki/core";
import type { CaptureEventInput } from "@kizuki/core";
import {
  civilLocal, formatLocal, formatLocalDate, intlZones, localToMs, msToLocal,
  occurrenceStamp, parseDateTime, parseLocal, toUtc, utcMsToLocal,
} from "./datetime";
import type { IcsInstant, LocalDateTime, ZoneResolver } from "./datetime";
import {
  emit, instantOf, isCancelled, localOf, parseDuration, single, slugify, synthesizeUid,
} from "./map";
import type { MapOptions } from "./map";
import { allValues, firstValue, unescapeText } from "./parse";
import type { ParsedCalendar, RawVEvent, ZoneInfo } from "./parse";
import { expand, parseRrule } from "./rrule";
import type { RecurrenceRule } from "./rrule";

export const MAX_INSTANCES = 1_000;
export const MAX_STEPS = 100_000;
export const WINDOW_DAYS = 365;
/** Calendar-wide caps preventing many recurring series from amplifying into millions of rows. */
export const MAX_CALENDAR_EVENTS = 20_000;
export const MAX_CALENDAR_STEPS = 1_000_000;
const FALLBACK_SLUG = "unnamed";

export interface CalendarMapping {
  events: CaptureEventInput[];
  skipped: number;
  /** UIDs still on the calendar whose dates failed to parse (must not be tombstoned). */
  unreadableUids: string[];
  /** Oldest kept instance stamp per truncated series (null if none kept). */
  truncatedFrom: Record<string, string | null>;
  budgetSpent: boolean;
}

interface Series {
  master: RawVEvent;
  overrides: RawVEvent[];
}

interface SeriesContext {
  parsed: ParsedCalendar;
  opts: MapOptions;
  calendarSlug: string;
  calendarName: string | null;
  windowEnd: LocalDateTime;
  duplicates: Set<string>;
  truncated: Map<string, string | null>;
  budget: { events: number; steps: number };
}

function dateListLocals(
  event: RawVEvent,
  prop: "EXDATE" | "RDATE",
  series: IcsInstant,
  zones: ZoneResolver,
  file: Map<string, ZoneInfo>,
): LocalDateTime[] {
  const locals: LocalDateTime[] = [];
  for (const line of allValues(event, prop)) {
    const params = single(line.params);
    for (const piece of line.value.split(",")) {
      locals.push(civilLocal(parseDateTime(piece, params), series, zones, file));
    }
  }
  return locals;
}

function expandRuleFor(
  rule: RecurrenceRule,
  start: IcsInstant,
  zones: ZoneResolver,
  file: Map<string, ZoneInfo>,
): RecurrenceRule {
  if (rule.until?.kind !== "utc" || start.kind !== "zoned") return rule;
  return {
    ...rule,
    until: {
      kind: "floating",
      local: formatLocal(utcMsToLocal(Date.parse(rule.until.iso), start.tzid, zones, file)),
    },
  };
}

/** Groups VEVENTs by UID, classifying overrides by RECURRENCE-ID regardless of file order. */
function seriesByUid(parsed: ParsedCalendar, duplicates: Set<string>): Map<string, Series> {
  const buckets = new Map<string, { masters: RawVEvent[]; overrides: RawVEvent[] }>();
  for (const event of parsed.events) {
    const rawUid = firstValue(event, "UID")?.value.trim() ?? "";
    const uid =
      rawUid ||
      synthesizeUid(
        firstValue(event, "DTSTART")?.value ?? "",
        unescapeText(firstValue(event, "SUMMARY")?.value ?? ""),
      );
    const bucket = buckets.get(uid) ?? { masters: [], overrides: [] };
    (firstValue(event, "RECURRENCE-ID") ? bucket.overrides : bucket.masters).push(event);
    buckets.set(uid, bucket);
  }
  const series = new Map<string, Series>();
  for (const [uid, bucket] of buckets) {
    if (bucket.masters.length > 1) duplicates.add(uid);
    const master = bucket.masters.at(-1);
    if (master !== undefined) series.set(uid, { master, overrides: bucket.overrides });
    else if (bucket.overrides[0]) series.set(uid, { master: bucket.overrides[0], overrides: bucket.overrides.slice(1) });
  }
  return series;
}

/** Reads an entry's own DURATION or DTEND gap so overrides keep their own length. */
function durationOf(
  event: RawVEvent,
  start: IcsInstant,
  parsed: ParsedCalendar,
  zones: ZoneResolver,
): number | null {
  const durationLine = firstValue(event, "DURATION");
  if (durationLine !== undefined) return parseDuration(durationLine.value);
  const dtend = instantOf(firstValue(event, "DTEND"));
  if (dtend === null) return null;
  return Math.round(
    (Date.parse(toUtc(dtend, zones, parsed.zones).iso) - Date.parse(toUtc(start, zones, parsed.zones).iso)) / 1_000,
  );
}

function noStart(): never {
  throw new KizukiError("parse_error", "kizuki.ics: calendar entry has no start");
}

/** Maps a parsed calendar into sorted ledger events under per-series and calendar-wide bounds. */
export function calendarEvents(parsed: ParsedCalendar, opts: MapOptions): CalendarMapping {
  const duplicates = new Set<string>();
  const series = seriesByUid(parsed, duplicates);
  const calendarName = parsed.calendar.name;
  const context: SeriesContext = {
    parsed,
    opts,
    calendarSlug: slugify(calendarName ?? "") || slugify(opts.slugSource) || FALLBACK_SLUG,
    calendarName,
    windowEnd: msToLocal(opts.now.getTime() + WINDOW_DAYS * 86_400_000),
    duplicates,
    truncated: new Map(),
    budget: { events: MAX_CALENDAR_EVENTS, steps: MAX_CALENDAR_STEPS },
  };
  const events: CaptureEventInput[] = [];
  const unreadableUids: string[] = [];

  for (const [uid, entry] of series) {
    try {
      const produced = seriesEvents(uid, entry, context);
      context.budget.events -= produced.length;
      events.push(...produced);
    } catch (error) {
      // One entry with malformed dates must only skip itself, not abort the calendar.
      if (!(error instanceof KizukiError) || error.code !== "parse_error") throw error;
      unreadableUids.push(uid);
    }
  }

  events.sort((a, b) =>
    a.source_record_id < b.source_record_id ? -1 : a.source_record_id > b.source_record_id ? 1 : 0,
  );
  return {
    events,
    skipped: unreadableUids.length,
    unreadableUids,
    truncatedFrom: Object.fromEntries(context.truncated),
    budgetSpent: context.budget.events <= 0 || context.budget.steps <= 0,
  };
}

function seriesEvents(uid: string, entry: Series, context: SeriesContext): CaptureEventInput[] {
  const { parsed, opts, calendarSlug, calendarName, windowEnd, duplicates } = context;
  const events: CaptureEventInput[] = [];
  const master = entry.master;
  if (isCancelled(master) && entry.overrides.length === 0) return events;
  if (context.budget.events <= 0 || context.budget.steps <= 0) {
    context.truncated.set(uid, null);
    return events;
  }
  // Throw parse_error rather than returning empty so sync does not tombstone an entry missing DTSTART.
  const start = instantOf(firstValue(master, "DTSTART")) ?? noStart();

  const zones = opts.zones ?? intlZones;
  const duration = durationOf(master, start, parsed, zones);
  const common = {
    uid, parsed, opts, calendarSlug, calendarName, duration,
    synthesized: (firstValue(master, "UID")?.value.trim() ?? "").length === 0,
    duplicate: duplicates.has(uid),
  };

  const rruleValue = firstValue(master, "RRULE")?.value ?? null;
  const rdates = dateListLocals(master, "RDATE", start, zones, parsed.zones);

  const pushExpanded = (
    source: RawVEvent,
    instStart: IcsInstant,
    meta: {
      isOverride: boolean;
      recurrenceId?: string | undefined;
      suffixKey?: string | undefined;
      truncated?: boolean;
    },
  ): void => {
    events.push(
      emit({
        ...common,
        duration: meta.isOverride ? (durationOf(source, instStart, parsed, zones) ?? duration) : duration,
        event: source,
        start: instStart,
        ...(meta.suffixKey !== undefined ? { suffixKey: meta.suffixKey } : {}),
        recurrence: {
          rrule: rruleValue,
          instance_of: uid,
          ...(meta.recurrenceId !== undefined ? { recurrence_id: meta.recurrenceId } : {}),
          expanded: true,
          ...(meta.truncated ? { truncated: true } : {}),
        },
      }),
    );
  };

  if (rruleValue === null && rdates.length === 0) {
    if (!isCancelled(master)) events.push(emit({ ...common, event: master, start }));
    for (const override of entry.overrides) {
      if (isCancelled(override)) continue;
      const overrideStart = instantOf(firstValue(override, "DTSTART")) ?? noStart();
      const recId = instantOf(firstValue(override, "RECURRENCE-ID"));
      const recurrenceId =
        recId === null ? undefined : occurrenceStamp(start, civilLocal(recId, start, zones, parsed.zones));
      pushExpanded(override, overrideStart, { isOverride: true, recurrenceId });
    }
    return events;
  }

  const parsedRule = rruleValue === null ? null : parseRrule(rruleValue);
  // RANGE=THISANDFUTURE rewrites the series tail; emit unexpanded rather than mis-expanding.
  const rewritesTheTail = entry.overrides.some(
    (override) =>
      (firstValue(override, "RECURRENCE-ID")?.params["RANGE"]?.[0] ?? "").trim().toUpperCase() === "THISANDFUTURE",
  );
  if ((parsedRule !== null && "unsupported" in parsedRule) || rewritesTheTail) {
    events.push(emit({ ...common, event: master, start, recurrence: { rrule: rruleValue, instance_of: uid, expanded: false } }));
    return events;
  }

  const dtstartLocal = localOf(start);
  // Always extend the window to cover at least the series' own first instance.
  const seriesWindowEnd = localToMs(dtstartLocal) > localToMs(windowEnd) ? dtstartLocal : windowEnd;
  const maxInstances = Math.max(1, Math.min(MAX_INSTANCES, context.budget.events));
  const exdates = new Set(dateListLocals(master, "EXDATE", start, zones, parsed.zones).map(formatLocal));
  const expansion =
    parsedRule === null
      ? // RFC 5545 §3.8.5.2: RDATE adds to the recurrence set, which always contains DTSTART.
        withStart(dtstartLocal, rdates, exdates, seriesWindowEnd, maxInstances)
      : expand(expandRuleFor(parsedRule.rule, start, zones, parsed.zones), dtstartLocal, {
          windowEnd: seriesWindowEnd,
          maxInstances,
          exdates,
          rdates,
          maxSteps: Math.max(1, Math.min(MAX_STEPS, context.budget.steps)),
        });
  context.budget.steps -= expansion.steps;

  if (expansion.truncated) {
    const oldest = expansion.instances[0];
    context.truncated.set(uid, oldest === undefined ? null : occurrenceStamp(start, oldest));
  }

  const overrideByStart = new Map<string, RawVEvent>();
  for (const override of entry.overrides) {
    const recId = instantOf(firstValue(override, "RECURRENCE-ID"));
    if (recId !== null) {
      overrideByStart.set(formatLocal(civilLocal(recId, start, zones, parsed.zones)), override);
    }
  }

  const emittedKeys = new Set<string>();
  for (const instance of expansion.instances) {
    const key = formatLocal(instance);
    emittedKeys.add(key);
    const override = overrideByStart.get(key);
    const source = override ?? master;
    if (isCancelled(source)) continue;
    // Moved overrides keep their slot stamp as suffixKey so edits stay on the same record id.
    const instStart = (override ? instantOf(firstValue(override, "DTSTART")) : null) ?? instanceStart(start, instance);
    const stamp = occurrenceStamp(start, instance);
    pushExpanded(source, instStart, {
      isOverride: override !== undefined,
      recurrenceId: override !== undefined ? stamp : undefined,
      suffixKey: stamp,
      truncated: expansion.truncated,
    });
  }
  for (const [key, override] of overrideByStart) {
    if (emittedKeys.has(key) || isCancelled(override)) continue;
    pushExpanded(override, instantOf(firstValue(override, "DTSTART")) ?? start, {
      isOverride: true,
      recurrenceId: occurrenceStamp(start, parseLocal(key)),
      truncated: expansion.truncated,
    });
  }
  return events;
}

/** Bounds an RDATE-only recurrence set to the same window and instance cap as RRULE series. */
function withStart(
  dtstart: LocalDateTime,
  rdates: LocalDateTime[],
  exdates: Set<string>,
  windowEnd: LocalDateTime,
  maxInstances: number,
): { instances: LocalDateTime[]; truncated: boolean; steps: number } {
  const limitMs = localToMs(windowEnd);
  const byKey = new Map<string, LocalDateTime>();
  for (const local of [dtstart, ...rdates]) {
    const key = formatLocal(local);
    if (!exdates.has(key) && localToMs(local) <= limitMs && !byKey.has(key)) byKey.set(key, local);
  }
  const sorted = [...byKey.values()].sort((a, b) => localToMs(a) - localToMs(b));
  const steps = rdates.length + 1;
  return sorted.length > maxInstances
    ? { instances: sorted.slice(-maxInstances), truncated: true, steps }
    : { instances: sorted, truncated: false, steps };
}

function instanceStart(master: IcsInstant, local: LocalDateTime): IcsInstant {
  if (master.kind === "date") return { kind: "date", date: formatLocalDate(local) };
  if (master.kind === "zoned") return { kind: "zoned", local: formatLocal(local), tzid: master.tzid };
  if (master.kind === "floating") return { kind: "floating", local: formatLocal(local) };
  return { kind: "utc", iso: new Date(localToMs(local)).toISOString() };
}
