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
  safeHttpUrl,
  truncateUtf8,
} from "./guard";
import type { GoogleTakeoutParseOptions, GoogleTakeoutParseResult } from "./guard";

const YOUTUBE_DATASET = "youtube_watch_history" as const;
const YOUTUBE_METADATA_SCHEMA = "kizuki.google-takeout-youtube/v1" as const;
const MAX_SUBTITLES = 32;
const MAX_TAGS = 32;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{6,32}$/;
const CHANNEL_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const HANDLE_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const WATCHED_PREFIX = /^Watched\s+/i;
const REMOVED_VIDEO_TITLE = /^Watched a video that has been removed$/i;

interface YouTubeSubtitle {
  name: string;
  url?: string;
}

function extractYouTubeVideoId(rawUrl: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "youtu.be") {
    const candidate = parsed.pathname.split("/").filter(Boolean)[0];
    return candidate !== undefined && VIDEO_ID_RE.test(candidate) ? candidate : undefined;
  }
  if (host === "youtube.com" || host.endsWith(".youtube.com")) {
    const vParam = parsed.searchParams.get("v");
    if (vParam !== null && VIDEO_ID_RE.test(vParam)) return vParam;
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (
      segments.length >= 2 &&
      (segments[0] === "shorts" || segments[0] === "live" || segments[0] === "embed" || segments[0] === "v")
    ) {
      const candidate = segments[1];
      return candidate !== undefined && VIDEO_ID_RE.test(candidate) ? candidate : undefined;
    }
  }
  return undefined;
}

function extractYouTubeChannelId(rawUrl: string | undefined): string | undefined {
  if (rawUrl === undefined) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "youtube.com" && !host.endsWith(".youtube.com")) return undefined;
  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments[0] === "channel" && segments[1] !== undefined && CHANNEL_ID_RE.test(segments[1])) {
    return segments[1];
  }
  if (segments[0] !== undefined && segments[0].startsWith("@")) {
    const handle = segments[0].slice(1);
    if (HANDLE_RE.test(handle)) return `@${handle.toLowerCase()}`;
  }
  return undefined;
}

function parseStringArray(raw: unknown, maxItems: number, maxItemBytes: number): string[] | "invalid" {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > maxItems) return "invalid";
  const result: string[] = [];
  for (const item of raw) {
    const text = boundedText(item, maxItemBytes);
    if (text === undefined) return "invalid";
    result.push(text);
  }
  return result;
}

function parseSubtitles(raw: unknown): YouTubeSubtitle[] | "invalid" {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_SUBTITLES) return "invalid";
  const result: YouTubeSubtitle[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) return "invalid";
    const name = boundedText(item["name"], 512);
    if (name === undefined) return "invalid";
    const rawUrl = item["url"];
    let url: string | undefined;
    if (rawUrl !== undefined) {
      const validatedUrl = safeHttpUrl(rawUrl);
      if (validatedUrl === undefined) return "invalid";
      url = validatedUrl;
    }
    result.push({ name, ...(url === undefined ? {} : { url }) });
  }
  return result;
}

function parseDetails(raw: unknown): string[] | "invalid" {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_TAGS) return "invalid";
  const out: string[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) return "invalid";
    const name = boundedText(item["name"], 256);
    if (name === undefined) return "invalid";
    out.push(name);
  }
  return out;
}

function compareWatchEvents(left: CaptureEventInput, right: CaptureEventInput): number {
  const byTime = compareRfc3339(left.occurred_at, "occurred_at", right.occurred_at, "occurred_at");
  return byTime !== 0 ? byTime : compareStrings(left.source_record_id, right.source_record_id);
}

export function parseYouTubeWatchHistory(
  jsonText: string,
  options: GoogleTakeoutParseOptions,
): GoogleTakeoutParseResult {
  const prepared = prepareTakeoutJson(jsonText, options, YOUTUBE_DATASET);
  if (!prepared.ok) return prepared.result;
  const { parsed, observedAt, ownerSubjectId, maxRecords, inputSha256, inputBytes } = prepared.value;

  if (!Array.isArray(parsed)) {
    return refuseTakeout(
      YOUTUBE_DATASET,
      "invalid_root",
      "YouTube watch-history.json must be a JSON array",
      { inputSha256, inputBytes },
    );
  }
  if (parsed.length > maxRecords) {
    return refuseTakeout(
      YOUTUBE_DATASET,
      "record_limit",
      `watch-history exceeds the ${maxRecords} record bound`,
      { inputSha256, inputBytes, recordsSeen: parsed.length },
    );
  }

  const events: CaptureEventInput[] = [];
  const errors: ImportRecordError[] = [];
  const seen = new Map<string, string>();

  parsed.forEach((rawItem, index) => {
    const location = `watchHistory[${index}]`;
    if (!isPlainObject(rawItem)) {
      errors.push({ location, code: "not_object", reason: "watch history entry must be an object" });
      return;
    }

    const time = rawItem["time"];
    if (!isRfc3339(time)) {
      errors.push({ location, code: "invalid_timestamp", reason: "watch history time must be RFC3339" });
      return;
    }
    const epochMs = Date.parse(time);
    if (!Number.isFinite(epochMs)) {
      errors.push({ location, code: "invalid_timestamp", reason: "watch history time is out of range" });
      return;
    }
    const canonicalTimeUtc = new Date(epochMs).toISOString();

    const rawTitle = boundedText(rawItem["title"], 4096);
    if (rawTitle === undefined) {
      errors.push({ location, code: "invalid_title", reason: "watch history title is missing or exceeds bounds" });
      return;
    }

    const strippedTitle = rawTitle.replace(WATCHED_PREFIX, "").trim();
    const videoTitle = strippedTitle.length > 0 ? strippedTitle : rawTitle;
    const removedVideo = REMOVED_VIDEO_TITLE.test(rawTitle);

    let titleUrl: string | undefined;
    if (rawItem["titleUrl"] !== undefined) {
      const checkedUrl = safeHttpUrl(rawItem["titleUrl"]);
      if (checkedUrl === undefined) {
        errors.push({ location, code: "invalid_url", reason: "watch history titleUrl is invalid or unsupported" });
        return;
      }
      titleUrl = checkedUrl;
    }

    const subtitles = parseSubtitles(rawItem["subtitles"]);
    if (subtitles === "invalid") {
      errors.push({ location, code: "invalid_subtitles", reason: "watch history subtitles are malformed" });
      return;
    }

    const products = parseStringArray(rawItem["products"], MAX_TAGS, 128);
    if (products === "invalid") {
      errors.push({ location, code: "invalid_products", reason: "watch history products list is malformed" });
      return;
    }

    const activityControls = parseStringArray(rawItem["activityControls"], MAX_TAGS, 256);
    if (activityControls === "invalid") {
      errors.push({
        location,
        code: "invalid_activity_controls",
        reason: "watch history activityControls list is malformed",
      });
      return;
    }

    const details = parseDetails(rawItem["details"]);
    if (details === "invalid") {
      errors.push({ location, code: "invalid_details", reason: "watch history details list is malformed" });
      return;
    }

    const header = boundedText(rawItem["header"], 128) ?? "YouTube";
    const videoId = titleUrl === undefined ? undefined : extractYouTubeVideoId(titleUrl);
    const primaryChannel = subtitles[0];
    const channelName = primaryChannel?.name;
    const channelUrl = primaryChannel?.url;
    const channelId = extractYouTubeChannelId(channelUrl);
    const isAd = details.some((detail) => /from google ads/i.test(detail));

    const itemIdentity =
      videoId !== undefined
        ? `video:${videoId}`
        : `hash:${sha256Hex(`${rawTitle}\n${titleUrl ?? ""}\n${channelName ?? ""}`).slice(0, 16)}`;

    const sourceRecordId = encodeSourceRecordId([
      "google-takeout-youtube",
      "watch",
      canonicalTimeUtc,
      itemIdentity,
    ]);

    const subjects: SubjectRef[] = [{ subject_id: ownerSubjectId, role: "from" }];
    if (channelName !== undefined) {
      const display = truncateUtf8(subjectName(channelName), 256);
      const subjectId =
        channelId !== undefined
          ? `youtube:channel:${channelId}`
          : `youtube:channel-slug:${subjectSlug(channelName)}`;
      subjects.push({
        subject_id: subjectId,
        role: "about",
        ...(display.length > 0 ? { display_name: display } : {}),
      });
    }

    const textLines = [
      channelName !== undefined ? `Watched "${videoTitle}" by ${channelName}` : `Watched "${videoTitle}"`,
      ...(titleUrl !== undefined ? [titleUrl] : []),
    ];

    const metadataRecord: Record<string, unknown> = {
      schema: YOUTUBE_METADATA_SCHEMA,
      header,
      title: videoTitle,
      raw_title: rawTitle,
      watched_at: time,
      ...(titleUrl !== undefined ? { url: titleUrl } : {}),
      ...(videoId !== undefined ? { video_id: videoId } : {}),
      ...(channelName !== undefined ? { channel_name: channelName } : {}),
      ...(channelUrl !== undefined ? { channel_url: channelUrl } : {}),
      ...(channelId !== undefined ? { channel_id: channelId } : {}),
      subtitles,
      products,
      activity_controls: activityControls,
      ...(details.length > 0 ? { details } : {}),
      is_ad: isAd,
      removed_video: removedVideo,
    };

    const checked = validateEventInput({
      schema: "kizuki.event/v1",
      connector_id: GOOGLE_TAKEOUT_CONNECTOR_ID,
      source_record_id: sourceRecordId,
      kind: "media_watch",
      occurred_at: time,
      observed_at: observedAt,
      text: textLines.join("\n"),
      subjects,
      sensitivity_hint: "private",
      deleted: false,
      attachments: [],
      metadata: { google_takeout: metadataRecord },
    });

    if (!checked.ok) {
      errors.push({
        location,
        code: "invalid_record",
        reason: checked.errors[0] ?? "watch history entry failed event validation",
      });
      return;
    }

    const fingerprint = JSON.stringify(metadataRecord);
    const prior = seen.get(sourceRecordId);
    if (prior !== undefined) {
      errors.push({
        location,
        code: prior === fingerprint ? "duplicate_id" : "conflicting_id",
        reason:
          prior === fingerprint
            ? "watch history repeats an identical record"
            : "watch history reuses a record identity for conflicting data",
      });
      return;
    }
    seen.set(sourceRecordId, fingerprint);
    events.push(checked.value);
  });

  events.sort(compareWatchEvents);
  return finishTakeout(YOUTUBE_DATASET, events, errors, {
    inputSha256,
    inputBytes,
    recordsSeen: parsed.length,
  });
}

export async function importYouTubeWatchHistoryFile(
  filePath: string,
  options: GoogleTakeoutParseOptions,
): Promise<GoogleTakeoutParseResult> {
  const file = await readConsentedTakeoutFile(filePath, options, YOUTUBE_DATASET);
  if (!file.ok) return file.result;
  return parseYouTubeWatchHistory(file.text, { ...options, sourcePath: filePath });
}
