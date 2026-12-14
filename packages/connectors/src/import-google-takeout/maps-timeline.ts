import { compareRfc3339, isPlainObject, isRfc3339, validateEventInput } from "@kizuki/core";
import type { CaptureEventInput, SubjectRef } from "@kizuki/core";
import type { ImportRecordError } from "../import-report";
import { encodeSourceRecordId, sha256Hex } from "../source-id";
import { compareStrings, subjectName, subjectSlug } from "../util";
import {
  GOOGLE_TAKEOUT_CONNECTOR_ID,
  boundedText,
  finishTakeout,
  prepareTakeoutJson,
  readConsentedTakeoutFile,
  refuseTakeout,
  truncateUtf8,
} from "./guard";
import type { GoogleTakeoutParseOptions, GoogleTakeoutParseResult } from "./guard";

const MAPS_DATASET = "google_maps_timeline" as const;
const MAPS_METADATA_SCHEMA = "kizuki.google-takeout-maps/v1" as const;
const PLACE_ID_PATTERN = /^[A-Za-z0-9_-]{4,256}$/;
const MAX_ACTIVITIES = 16;
const MIN_EPOCH_MS = Date.UTC(1970, 0, 1);
const MAX_EPOCH_MS = Date.UTC(2200, 0, 1);

interface Coordinates {
  latitude: number;
  longitude: number;
}

interface ParsedDuration {
  startTimestamp: string;
  startCanonicalUtc: string;
  startMs: number;
  endTimestamp?: string;
  endCanonicalUtc?: string;
  durationSeconds?: number;
}

function roundCoord(value: number): number {
  return Math.round(value * 1e7) / 1e7;
}

function parseCoordinatePair(
  rawLat: unknown,
  rawLng: unknown,
  scale: number,
): Coordinates | "absent" | "invalid" {
  if (rawLat === undefined && rawLng === undefined) return "absent";
  if (typeof rawLat !== "number" || typeof rawLng !== "number" || !Number.isFinite(rawLat) || !Number.isFinite(rawLng)) {
    return "invalid";
  }
  const latitude = roundCoord(rawLat / scale);
  const longitude = roundCoord(rawLng / scale);
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    return "invalid";
  }
  return { latitude, longitude };
}

function extractCoordinates(
  location: Record<string, unknown> | undefined,
  fallback?: Record<string, unknown>,
): Coordinates | "absent" | "invalid" {
  if (location !== undefined) {
    const e7 = parseCoordinatePair(location["latitudeE7"], location["longitudeE7"], 1e7);
    if (e7 !== "absent") return e7;
    const dec = parseCoordinatePair(location["latitude"], location["longitude"], 1);
    if (dec !== "absent") return dec;
    const short = parseCoordinatePair(location["lat"], location["lng"], 1);
    if (short !== "absent") return short;
  }
  if (fallback !== undefined) {
    const center = parseCoordinatePair(fallback["centerLatE7"], fallback["centerLngE7"], 1e7);
    if (center !== "absent") return center;
  }
  return "absent";
}

function parseTimestampField(
  rawIso: unknown,
  rawMs: unknown,
): { timestamp: string; canonicalUtc: string; epochMs: number } | "absent" | "invalid" {
  if (rawIso !== undefined) {
    if (!isRfc3339(rawIso)) return "invalid";
    const epochMs = Date.parse(rawIso);
    if (!Number.isFinite(epochMs)) return "invalid";
    return {
      timestamp: rawIso,
      canonicalUtc: new Date(epochMs).toISOString(),
      epochMs,
    };
  }
  if (rawMs !== undefined) {
    const num =
      typeof rawMs === "string" && /^-?\d{1,16}$/.test(rawMs)
        ? Number(rawMs)
        : typeof rawMs === "number" && Number.isFinite(rawMs)
          ? rawMs
          : NaN;
    if (!Number.isSafeInteger(num) || num < MIN_EPOCH_MS || num >= MAX_EPOCH_MS) return "invalid";
    const iso = new Date(num).toISOString();
    return { timestamp: iso, canonicalUtc: iso, epochMs: num };
  }
  return "absent";
}

function parseDuration(raw: unknown): ParsedDuration | { code: string; reason: string } {
  if (!isPlainObject(raw)) {
    return { code: "invalid_timestamp", reason: "duration object is missing or malformed" };
  }
  const start = parseTimestampField(raw["startTimestamp"], raw["startTimestampMs"]);
  if (start === "absent" || start === "invalid") {
    return { code: "invalid_timestamp", reason: "duration startTimestamp is missing or invalid" };
  }
  const end = parseTimestampField(raw["endTimestamp"], raw["endTimestampMs"]);
  if (end === "invalid") {
    return { code: "invalid_timestamp", reason: "duration endTimestamp is invalid" };
  }
  if (end === "absent") {
    return {
      startTimestamp: start.timestamp,
      startCanonicalUtc: start.canonicalUtc,
      startMs: start.epochMs,
    };
  }
  if (end.epochMs < start.epochMs) {
    return { code: "invalid_duration", reason: "duration endTimestamp precedes startTimestamp" };
  }
  return {
    startTimestamp: start.timestamp,
    startCanonicalUtc: start.canonicalUtc,
    startMs: start.epochMs,
    endTimestamp: end.timestamp,
    endCanonicalUtc: end.canonicalUtc,
    durationSeconds: Math.round((end.epochMs - start.epochMs) / 1000),
  };
}

function formatDurationLabel(seconds: number | undefined): string | undefined {
  if (seconds === undefined) return undefined;
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return rem === 0 ? `${hours}h` : `${hours}h ${rem}m`;
}

function optionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parsePlaceVisit(
  visit: Record<string, unknown>,
  observedAt: string,
  ownerSubjectId: string,
): { event: CaptureEventInput; fingerprint: string } | { code: string; reason: string } {
  const duration = parseDuration(visit["duration"]);
  if ("code" in duration) return duration;

  const rawLocation = visit["location"];
  if (rawLocation !== undefined && !isPlainObject(rawLocation)) {
    return { code: "invalid_record", reason: "placeVisit.location must be an object" };
  }
  const location = rawLocation;
  const coords = extractCoordinates(location, visit);
  if (coords === "invalid") {
    return { code: "invalid_coordinates", reason: "placeVisit coordinates are out of range or malformed" };
  }

  const name = location === undefined ? undefined : boundedText(location["name"], 512);
  const address = location === undefined ? undefined : boundedText(location["address"], 1024);
  const placeId = location === undefined ? undefined : boundedText(location["placeId"], 256);
  const semanticType = location === undefined ? undefined : boundedText(location["semanticType"], 128);
  const placeConfidence = boundedText(visit["placeConfidence"], 64);
  const editConfirmationStatus = boundedText(visit["editConfirmationStatus"], 64);
  const placeVisitImportance = boundedText(visit["placeVisitImportance"], 64);
  const placeVisitType = boundedText(visit["placeVisitType"], 64);
  const visitConfidence = optionalFiniteNumber(visit["visitConfidence"]);
  const locationConfidence =
    optionalFiniteNumber(location?.["locationConfidence"]) ?? optionalFiniteNumber(visit["locationConfidence"]);

  if (name === undefined && address === undefined && placeId === undefined && coords === "absent") {
    return { code: "empty_place_visit", reason: "placeVisit has no name, address, placeId, or coordinates" };
  }

  const identityPart =
    placeId !== undefined
      ? `place:${placeId}`
      : `coord:${sha256Hex(JSON.stringify([
          name ?? "",
          address ?? "",
          coords === "absent" ? null : coords.latitude,
          coords === "absent" ? null : coords.longitude,
        ])).slice(0, 16)}`;

  const sourceRecordId = encodeSourceRecordId([
    "google-maps-timeline",
    "place_visit",
    duration.startCanonicalUtc,
    duration.endCanonicalUtc ?? "",
    identityPart,
  ]);

  const subjects: SubjectRef[] = [{ subject_id: ownerSubjectId, role: "from" }];
  if (placeId !== undefined && PLACE_ID_PATTERN.test(placeId)) {
    const display = name !== undefined ? truncateUtf8(subjectName(name), 256) : undefined;
    subjects.push({
      subject_id: `google-maps:place:${placeId}`,
      role: "about",
      ...(display !== undefined && display.length > 0 ? { display_name: display } : {}),
    });
  } else if (name !== undefined) {
    const display = truncateUtf8(subjectName(name), 256);
    subjects.push({
      subject_id: `google-maps:place-slug:${subjectSlug(name)}`,
      role: "about",
      ...(display.length > 0 ? { display_name: display } : {}),
    });
  }

  const heading = name ?? address ?? (placeId !== undefined ? `place ${placeId}` : "location");
  const details: string[] = [];
  if (name !== undefined && address !== undefined) details.push(address);
  if (coords !== "absent") details.push(`${coords.latitude.toFixed(6)}, ${coords.longitude.toFixed(6)}`);
  const durLabel = formatDurationLabel(duration.durationSeconds);
  if (durLabel !== undefined) details.push(`duration ${durLabel}`);
  const text = details.length > 0 ? `Visited ${heading} (${details.join(" | ")})` : `Visited ${heading}`;

  const metadataRecord: Record<string, unknown> = {
    schema: MAPS_METADATA_SCHEMA,
    record_type: "place_visit",
    start_timestamp: duration.startTimestamp,
    ...(duration.endTimestamp !== undefined ? { end_timestamp: duration.endTimestamp } : {}),
    ...(duration.durationSeconds !== undefined ? { duration_seconds: duration.durationSeconds } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(address !== undefined ? { address } : {}),
    ...(placeId !== undefined ? { place_id: placeId } : {}),
    ...(semanticType !== undefined ? { semantic_type: semanticType } : {}),
    ...(coords !== "absent" ? { latitude: coords.latitude, longitude: coords.longitude } : {}),
    ...(placeConfidence !== undefined ? { place_confidence: placeConfidence } : {}),
    ...(visitConfidence !== undefined ? { visit_confidence: visitConfidence } : {}),
    ...(locationConfidence !== undefined ? { location_confidence: locationConfidence } : {}),
    ...(editConfirmationStatus !== undefined ? { edit_confirmation_status: editConfirmationStatus } : {}),
    ...(placeVisitImportance !== undefined ? { place_visit_importance: placeVisitImportance } : {}),
    ...(placeVisitType !== undefined ? { place_visit_type: placeVisitType } : {}),
  };

  const checked = validateEventInput({
    schema: "kizuki.event/v1",
    connector_id: GOOGLE_TAKEOUT_CONNECTOR_ID,
    source_record_id: sourceRecordId,
    kind: "location_visit",
    occurred_at: duration.startTimestamp,
    observed_at: observedAt,
    text,
    subjects,
    sensitivity_hint: "private",
    deleted: false,
    attachments: [],
    metadata: { google_takeout: metadataRecord },
  });
  if (!checked.ok) {
    return { code: "invalid_record", reason: checked.errors[0] ?? "placeVisit failed event validation" };
  }
  return { event: checked.value, fingerprint: JSON.stringify(metadataRecord) };
}

function parseActivitySegment(
  segment: Record<string, unknown>,
  observedAt: string,
  ownerSubjectId: string,
): { event: CaptureEventInput; fingerprint: string } | { code: string; reason: string } {
  const duration = parseDuration(segment["duration"]);
  if ("code" in duration) return duration;

  const rawStartLoc = segment["startLocation"];
  if (rawStartLoc !== undefined && !isPlainObject(rawStartLoc)) {
    return { code: "invalid_record", reason: "activitySegment.startLocation must be an object" };
  }
  const rawEndLoc = segment["endLocation"];
  if (rawEndLoc !== undefined && !isPlainObject(rawEndLoc)) {
    return { code: "invalid_record", reason: "activitySegment.endLocation must be an object" };
  }
  const startCoords = extractCoordinates(rawStartLoc);
  const endCoords = extractCoordinates(rawEndLoc);
  if (startCoords === "invalid" || endCoords === "invalid") {
    return { code: "invalid_coordinates", reason: "activitySegment coordinates are out of range or malformed" };
  }

  const rawDistance = segment["distance"];
  let distanceMeters: number | undefined;
  if (rawDistance !== undefined) {
    if (typeof rawDistance !== "number" || !Number.isFinite(rawDistance) || rawDistance < 0) {
      return { code: "invalid_distance", reason: "activitySegment distance must be a non-negative finite number" };
    }
    distanceMeters = Math.round(rawDistance);
  }

  const activityType = boundedText(segment["activityType"], 128) ?? "UNKNOWN_ACTIVITY_TYPE";
  const confidence = boundedText(segment["confidence"], 64);

  const topActivities: Array<{ activity_type: string; probability: number }> = [];
  const rawActivities = segment["activities"];
  if (Array.isArray(rawActivities)) {
    for (const candidate of rawActivities.slice(0, MAX_ACTIVITIES)) {
      if (!isPlainObject(candidate)) continue;
      const type = boundedText(candidate["activityType"], 128);
      const prob = optionalFiniteNumber(candidate["probability"]);
      if (type !== undefined && prob !== undefined && prob >= 0 && prob <= 100) {
        topActivities.push({ activity_type: type, probability: Math.round(prob * 1000) / 1000 });
      }
    }
  }

  let waypointCount: number | undefined;
  const waypointPath = segment["waypointPath"];
  if (isPlainObject(waypointPath) && Array.isArray(waypointPath["waypoints"])) {
    waypointCount = waypointPath["waypoints"].length;
  }

  const coordFingerprint = sha256Hex(
    JSON.stringify([
      startCoords === "absent" ? null : [startCoords.latitude, startCoords.longitude],
      endCoords === "absent" ? null : [endCoords.latitude, endCoords.longitude],
      distanceMeters ?? null,
    ]),
  ).slice(0, 16);

  const sourceRecordId = encodeSourceRecordId([
    "google-maps-timeline",
    "activity_segment",
    duration.startCanonicalUtc,
    duration.endCanonicalUtc ?? "",
    activityType,
    coordFingerprint,
  ]);

  const details: string[] = [];
  if (distanceMeters !== undefined) details.push(`${distanceMeters}m`);
  const durLabel = formatDurationLabel(duration.durationSeconds);
  if (durLabel !== undefined) details.push(`duration ${durLabel}`);
  if (startCoords !== "absent" && endCoords !== "absent") {
    details.push(
      `${startCoords.latitude.toFixed(5)},${startCoords.longitude.toFixed(5)} -> ${endCoords.latitude.toFixed(5)},${endCoords.longitude.toFixed(5)}`,
    );
  }
  const text = details.length > 0 ? `Activity ${activityType} (${details.join(" | ")})` : `Activity ${activityType}`;

  const metadataRecord: Record<string, unknown> = {
    schema: MAPS_METADATA_SCHEMA,
    record_type: "activity_segment",
    activity_type: activityType,
    start_timestamp: duration.startTimestamp,
    ...(duration.endTimestamp !== undefined ? { end_timestamp: duration.endTimestamp } : {}),
    ...(duration.durationSeconds !== undefined ? { duration_seconds: duration.durationSeconds } : {}),
    ...(distanceMeters !== undefined ? { distance_meters: distanceMeters } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
    ...(startCoords !== "absent" ? { start_location: startCoords } : {}),
    ...(endCoords !== "absent" ? { end_location: endCoords } : {}),
    ...(topActivities.length > 0 ? { top_activities: topActivities } : {}),
    ...(waypointCount !== undefined ? { waypoint_count: waypointCount } : {}),
  };

  const checked = validateEventInput({
    schema: "kizuki.event/v1",
    connector_id: GOOGLE_TAKEOUT_CONNECTOR_ID,
    source_record_id: sourceRecordId,
    kind: "location_activity",
    occurred_at: duration.startTimestamp,
    observed_at: observedAt,
    text,
    subjects: [{ subject_id: ownerSubjectId, role: "from" }],
    sensitivity_hint: "private",
    deleted: false,
    attachments: [],
    metadata: { google_takeout: metadataRecord },
  });
  if (!checked.ok) {
    return { code: "invalid_record", reason: checked.errors[0] ?? "activitySegment failed event validation" };
  }
  return { event: checked.value, fingerprint: JSON.stringify(metadataRecord) };
}

function compareTimelineEvents(left: CaptureEventInput, right: CaptureEventInput): number {
  const byTime = compareRfc3339(left.occurred_at, "occurred_at", right.occurred_at, "occurred_at");
  return byTime !== 0 ? byTime : compareStrings(left.source_record_id, right.source_record_id);
}

export function parseGoogleMapsTimeline(
  jsonText: string,
  options: GoogleTakeoutParseOptions,
): GoogleTakeoutParseResult {
  const prepared = prepareTakeoutJson(jsonText, options, MAPS_DATASET);
  if (!prepared.ok) return prepared.result;
  const { parsed, observedAt, ownerSubjectId, maxRecords, inputSha256, inputBytes } = prepared.value;

  if (!isPlainObject(parsed) || !Array.isArray(parsed["timelineObjects"])) {
    return refuseTakeout(
      MAPS_DATASET,
      "invalid_root",
      "Google Maps Semantic Location History must be a JSON object with a timelineObjects array",
      { inputSha256, inputBytes },
    );
  }

  const items = parsed["timelineObjects"];
  if (items.length > maxRecords) {
    return refuseTakeout(
      MAPS_DATASET,
      "record_limit",
      `timelineObjects exceeds the ${maxRecords} record bound`,
      { inputSha256, inputBytes, recordsSeen: items.length },
    );
  }

  const events: CaptureEventInput[] = [];
  const errors: ImportRecordError[] = [];
  const seen = new Map<string, string>();

  items.forEach((rawItem, index) => {
    const location = `timelineObjects[${index}]`;
    if (!isPlainObject(rawItem)) {
      errors.push({ location, code: "not_object", reason: "timeline entry must be an object" });
      return;
    }
    const rawPlace = rawItem["placeVisit"];
    const rawActivity = rawItem["activitySegment"];
    if (rawPlace !== undefined && rawActivity !== undefined) {
      errors.push({
        location,
        code: "ambiguous_timeline_object",
        reason: "timeline entry cannot contain both placeVisit and activitySegment",
      });
      return;
    }
    let normalized: { event: CaptureEventInput; fingerprint: string } | { code: string; reason: string };
    if (rawPlace !== undefined) {
      if (!isPlainObject(rawPlace)) {
        errors.push({ location, code: "invalid_record", reason: "placeVisit must be an object" });
        return;
      }
      normalized = parsePlaceVisit(rawPlace, observedAt, ownerSubjectId);
    } else if (rawActivity !== undefined) {
      if (!isPlainObject(rawActivity)) {
        errors.push({ location, code: "invalid_record", reason: "activitySegment must be an object" });
        return;
      }
      normalized = parseActivitySegment(rawActivity, observedAt, ownerSubjectId);
    } else {
      errors.push({
        location,
        code: "unsupported_timeline_object",
        reason: "timeline entry contains neither placeVisit nor activitySegment",
      });
      return;
    }

    if ("code" in normalized) {
      errors.push({ location, code: normalized.code, reason: normalized.reason });
      return;
    }

    const id = normalized.event.source_record_id;
    const prior = seen.get(id);
    if (prior !== undefined) {
      errors.push({
        location,
        code: prior === normalized.fingerprint ? "duplicate_id" : "conflicting_id",
        reason:
          prior === normalized.fingerprint
            ? "timeline repeats an identical record"
            : "timeline reuses a record identity for conflicting data",
      });
      return;
    }
    seen.set(id, normalized.fingerprint);
    events.push(normalized.event);
  });

  events.sort(compareTimelineEvents);
  return finishTakeout(MAPS_DATASET, events, errors, {
    inputSha256,
    inputBytes,
    recordsSeen: items.length,
  });
}

export async function importGoogleMapsTimelineFile(
  filePath: string,
  options: GoogleTakeoutParseOptions,
): Promise<GoogleTakeoutParseResult> {
  const file = await readConsentedTakeoutFile(filePath, options, MAPS_DATASET);
  if (!file.ok) return file.result;
  return parseGoogleMapsTimeline(file.text, { ...options, sourcePath: filePath });
}
