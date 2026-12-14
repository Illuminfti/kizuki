import { compareRfc3339, isPlainObject, isRfc3339, validateEventInput } from "@kizuki/core";
import type { CaptureEventInput, SubjectRef } from "@kizuki/core";
import type { ImportRecordError } from "../import-report";
import { encodeSourceRecordId } from "../source-id";
import { compareStrings, utf8Bytes } from "../util";
import {
  DEFAULT_X_OWNER_SUBJECT_ID,
  SOCIAL_ARCHIVE_CONNECTOR_ID,
  boundedText,
  finishSocialArchive,
  prepareSocialJson,
  readConsentedArchiveFile,
  refuseSocialArchive,
  safeHttpUrl,
} from "./guard";
import type { SocialArchiveParseOptions, SocialArchiveParseResult } from "./guard";

const X_TWEETS_DATASET = "x_tweets" as const;
const X_LIKES_DATASET = "x_likes" as const;
const X_TWEET_SCHEMA = "kizuki.social-archive-x-tweet/v1" as const;
const X_LIKE_SCHEMA = "kizuki.social-archive-x-like/v1" as const;

const NATIVE_ID_RE = /^[0-9]{1,20}$/;
const USERNAME_RE = /^[A-Za-z0-9_]{1,64}$/;
const ARCHIVE_DATE_RE =
  /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([0-9]{2}) ([0-9]{2}):([0-9]{2}):([0-9]{2}) ([+-])([0-9]{2})([0-9]{2}) ([0-9]{4})$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const MAX_TEXT_BYTES = 256 * 1024;
const MAX_URLS = 128;
const MAX_HASHTAGS = 128;
const MAX_MENTIONS = 128;
const TWITTER_SNOWFLAKE_EPOCH_MS = 1_288_834_974_657n;
const MIN_SNOWFLAKE_ID = 1n << 22n;
const MAX_SNOWFLAKE_TIME_MS = BigInt(Date.UTC(2200, 0, 1));

export function parseXArchiveTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (isRfc3339(value)) return value;
  const match = ARCHIVE_DATE_RE.exec(value);
  if (match === null) return undefined;
  const [, weekday, monthName, d, h, m, s, sign, oh, om, y] = match;
  const month = MONTHS.indexOf(monthName!);
  const [day, hour, minute, second, offsetHour, offsetMinute, year] = [d, h, m, s, oh, om, y].map(Number) as number[];
  if (
    month < 0 ||
    year! < 2006 ||
    hour! > 23 ||
    minute! > 59 ||
    second! > 59 ||
    offsetHour! > 14 ||
    offsetMinute! > 59 ||
    (offsetHour === 14 && offsetMinute !== 0) ||
    (sign === "-" && offsetHour === 0 && offsetMinute === 0)
  ) {
    return undefined;
  }
  const local = new Date(Date.UTC(year!, month, day!, hour!, minute!, second!));
  if (
    local.getUTCFullYear() !== year ||
    local.getUTCMonth() !== month ||
    local.getUTCDate() !== day ||
    local.getUTCHours() !== hour ||
    local.getUTCMinutes() !== minute ||
    local.getUTCSeconds() !== second ||
    WEEKDAYS[local.getUTCDay()] !== weekday
  ) {
    return undefined;
  }
  const offsetMs = (offsetHour! * 60 + offsetMinute!) * (sign === "+" ? 1 : -1) * 60_000;
  const result = new Date(local.getTime() - offsetMs);
  if (!Number.isFinite(result.getTime()) || result.getUTCFullYear() < 2006 || result.getUTCFullYear() > 9999) {
    return undefined;
  }
  return result.toISOString();
}

function snowflakeCreatedAt(tweetId: string): string | undefined {
  if (!NATIVE_ID_RE.test(tweetId)) return undefined;
  let numeric: bigint;
  try {
    numeric = BigInt(tweetId);
  } catch {
    return undefined;
  }
  if (numeric < MIN_SNOWFLAKE_ID) return undefined;
  const epochMs = (numeric >> 22n) + TWITTER_SNOWFLAKE_EPOCH_MS;
  if (epochMs < TWITTER_SNOWFLAKE_EPOCH_MS || epochMs >= MAX_SNOWFLAKE_TIME_MS) return undefined;
  return new Date(Number(epochMs)).toISOString();
}

function parseNativeId(value: unknown): string | undefined {
  if (typeof value === "string" && NATIVE_ID_RE.test(value)) return value;
  return undefined;
}

function parseOptionalCount(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^[0-9]{1,15}$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

function extractBodyAndEntities(
  tweet: Record<string, unknown>,
): { text: string; entities: Record<string, unknown> | undefined } | undefined {
  const note = tweet["note_tweet"];
  if (isPlainObject(note) && typeof note["text"] === "string") {
    const text = note["text"];
    if (utf8Bytes(text) > MAX_TEXT_BYTES) return undefined;
    const entities = isPlainObject(note["entities"])
      ? note["entities"]
      : isPlainObject(tweet["entities"])
        ? tweet["entities"]
        : undefined;
    return { text, entities };
  }
  const extended = tweet["extended_tweet"];
  if (isPlainObject(extended) && typeof extended["full_text"] === "string") {
    const text = extended["full_text"];
    if (utf8Bytes(text) > MAX_TEXT_BYTES) return undefined;
    const entities = isPlainObject(extended["entities"])
      ? extended["entities"]
      : isPlainObject(tweet["entities"])
        ? tweet["entities"]
        : undefined;
    return { text, entities };
  }
  const rawText = tweet["full_text"] ?? tweet["text"];
  if (typeof rawText !== "string" || utf8Bytes(rawText) > MAX_TEXT_BYTES) return undefined;
  return {
    text: rawText,
    entities: isPlainObject(tweet["entities"]) ? tweet["entities"] : undefined,
  };
}

function extractUrls(entities: Record<string, unknown> | undefined): string[] | "invalid" {
  const raw = entities?.["urls"];
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_URLS) return "invalid";
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isPlainObject(item)) return "invalid";
    const candidate = item["expanded_url"] ?? item["url"];
    if (candidate === undefined) continue;
    const valid = safeHttpUrl(candidate);
    if (valid === undefined) return "invalid";
    if (!seen.has(valid)) {
      seen.add(valid);
      urls.push(valid);
    }
  }
  return urls;
}

function extractHashtags(entities: Record<string, unknown> | undefined): string[] | "invalid" {
  const raw = entities?.["hashtags"];
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_HASHTAGS) return "invalid";
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isPlainObject(item)) return "invalid";
    const text = boundedText(item["text"] ?? item["tag"], 256);
    if (text === undefined) return "invalid";
    if (!seen.has(text)) {
      seen.add(text);
      tags.push(text);
    }
  }
  return tags;
}

function extractMentions(
  entities: Record<string, unknown> | undefined,
  selfSubjectId: string,
): SubjectRef[] | "invalid" {
  const raw = entities?.["user_mentions"] ?? entities?.["mentions"];
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_MENTIONS) return "invalid";
  const refs: SubjectRef[] = [];
  const seen = new Set<string>([selfSubjectId]);
  for (const item of raw) {
    if (!isPlainObject(item)) return "invalid";
    const id = parseNativeId(item["id_str"] ?? item["id"]);
    const rawHandle = item["screen_name"] ?? item["username"];
    let handle: string | undefined;
    if (rawHandle !== undefined && rawHandle !== null) {
      if (typeof rawHandle !== "string" || !USERNAME_RE.test(rawHandle)) return "invalid";
      handle = rawHandle;
    }
    if (id === undefined && handle === undefined) return "invalid";
    const subjectId = id !== undefined ? `x:user:${id}` : `x:handle:${handle!.toLowerCase()}`;
    if (seen.has(subjectId)) continue;
    seen.add(subjectId);
    refs.push({
      subject_id: subjectId,
      role: "about",
      ...(handle !== undefined ? { display_name: `@${handle}` } : {}),
    });
  }
  return refs;
}

function compareSocialEvents(left: CaptureEventInput, right: CaptureEventInput): number {
  const byTime = compareRfc3339(left.occurred_at, "occurred_at", right.occurred_at, "occurred_at");
  return byTime !== 0 ? byTime : compareStrings(left.source_record_id, right.source_record_id);
}

function resolveXOwnerSubject(opts: { ownerSubjectId?: string; accountId?: string; username?: string }): SubjectRef {
  const subjectId =
    opts.ownerSubjectId ??
    (opts.accountId !== undefined ? `x:user:${opts.accountId}` : DEFAULT_X_OWNER_SUBJECT_ID);
  return {
    subject_id: subjectId,
    role: "from",
    ...(opts.username !== undefined ? { display_name: `@${opts.username}` } : {}),
  };
}

export function parseXArchiveTweets(
  jsOrJsonText: string,
  options: SocialArchiveParseOptions,
): SocialArchiveParseResult {
  const prepared = prepareSocialJson(jsOrJsonText, options, X_TWEETS_DATASET, ["tweets", "tweet"]);
  if (!prepared.ok) return prepared.result;
  const { parsed, observedAt, ownerSubjectId, accountId, username, maxRecords, inputSha256, inputBytes, archivePart } =
    prepared.value;

  if (!Array.isArray(parsed)) {
    return refuseSocialArchive(X_TWEETS_DATASET, "invalid_root", "X tweets export must decode to a JSON array", {
      inputSha256,
      inputBytes,
    });
  }
  if (parsed.length > maxRecords) {
    return refuseSocialArchive(X_TWEETS_DATASET, "record_limit", `X tweets export exceeds ${maxRecords} record bound`, {
      inputSha256,
      inputBytes,
      recordsSeen: parsed.length,
    });
  }

  const ownerSubject = resolveXOwnerSubject({
    ...(ownerSubjectId !== undefined ? { ownerSubjectId } : {}),
    ...(accountId !== undefined ? { accountId } : {}),
    ...(username !== undefined ? { username } : {}),
  });
  const events: CaptureEventInput[] = [];
  const errors: ImportRecordError[] = [];
  const seen = new Map<string, string>();

  parsed.forEach((rawEntry, index) => {
    const location = `tweets[${index}]`;
    if (!isPlainObject(rawEntry)) {
      errors.push({ location, code: "not_object", reason: "tweet entry must be an object" });
      return;
    }
    const unwrapped = rawEntry["tweet"] !== undefined ? rawEntry["tweet"] : rawEntry;
    if (!isPlainObject(unwrapped)) {
      errors.push({ location, code: "invalid_record", reason: "tweet payload must be an object" });
      return;
    }

    const tweetId = parseNativeId(unwrapped["id_str"] ?? unwrapped["id"]);
    if (tweetId === undefined) {
      errors.push({ location, code: "invalid_id", reason: "tweet id_str/id must be a numeric X identifier" });
      return;
    }

    const occurredAt = parseXArchiveTimestamp(unwrapped["created_at"]);
    if (occurredAt === undefined) {
      errors.push({ location, code: "invalid_timestamp", reason: "tweet created_at is missing or invalid" });
      return;
    }

    const body = extractBodyAndEntities(unwrapped);
    if (body === undefined) {
      errors.push({ location, code: "invalid_text", reason: "tweet full_text/text is missing or exceeds bounds" });
      return;
    }

    const urls = extractUrls(body.entities);
    if (urls === "invalid") {
      errors.push({ location, code: "invalid_url", reason: "tweet entities.urls contains an invalid URL" });
      return;
    }
    const hashtags = extractHashtags(body.entities);
    if (hashtags === "invalid") {
      errors.push({ location, code: "invalid_hashtags", reason: "tweet entities.hashtags is malformed" });
      return;
    }
    const mentions = extractMentions(body.entities, ownerSubject.subject_id);
    if (mentions === "invalid") {
      errors.push({ location, code: "invalid_mentions", reason: "tweet entities.user_mentions is malformed" });
      return;
    }

    const inReplyToStatusId = parseNativeId(unwrapped["in_reply_to_status_id_str"] ?? unwrapped["in_reply_to_status_id"]);
    const inReplyToUserId = parseNativeId(unwrapped["in_reply_to_user_id_str"] ?? unwrapped["in_reply_to_user_id"]);
    const rawReplyScreen = unwrapped["in_reply_to_screen_name"];
    const inReplyToScreenName =
      typeof rawReplyScreen === "string" && USERNAME_RE.test(rawReplyScreen) ? rawReplyScreen : undefined;
    const quotedStatusId = parseNativeId(unwrapped["quoted_status_id_str"] ?? unwrapped["quoted_status_id"]);
    const lang = boundedText(unwrapped["lang"], 32);
    const favoriteCount = parseOptionalCount(unwrapped["favorite_count"]);
    const retweetCount = parseOptionalCount(unwrapped["retweet_count"]);

    const subjects: SubjectRef[] = [ownerSubject];
    if (inReplyToUserId !== undefined) {
      const replySubjectId = `x:user:${inReplyToUserId}`;
      if (replySubjectId !== ownerSubject.subject_id) {
        subjects.push({
          subject_id: replySubjectId,
          role: "to",
          ...(inReplyToScreenName !== undefined ? { display_name: `@${inReplyToScreenName}` } : {}),
        });
      }
    } else if (
      inReplyToScreenName !== undefined &&
      (username === undefined || inReplyToScreenName.toLowerCase() !== username.toLowerCase())
    ) {
      subjects.push({
        subject_id: `x:handle:${inReplyToScreenName.toLowerCase()}`,
        role: "to",
        display_name: `@${inReplyToScreenName}`,
      });
    }
    subjects.push(...mentions);

    const sourceRecordId = encodeSourceRecordId(["social-archive", "x", "tweet", tweetId]);
    const metadataRecord: Record<string, unknown> = {
      schema: X_TWEET_SCHEMA,
      platform: "x",
      dataset: "tweets",
      tweet_id: tweetId,
      ...(archivePart !== undefined ? { archive_part: archivePart } : {}),
      ...(accountId !== undefined ? { account_id: accountId } : {}),
      ...(inReplyToStatusId !== undefined ? { in_reply_to_status_id: inReplyToStatusId } : {}),
      ...(inReplyToUserId !== undefined ? { in_reply_to_user_id: inReplyToUserId } : {}),
      ...(inReplyToScreenName !== undefined ? { in_reply_to_screen_name: inReplyToScreenName } : {}),
      ...(quotedStatusId !== undefined ? { quoted_status_id: quotedStatusId } : {}),
      ...(lang !== undefined ? { lang } : {}),
      ...(favoriteCount !== undefined ? { favorite_count: favoriteCount } : {}),
      ...(retweetCount !== undefined ? { retweet_count: retweetCount } : {}),
      hashtags,
      urls,
      is_retweet: body.text.startsWith("RT @"),
    };

    const checked = validateEventInput({
      schema: "kizuki.event/v1",
      connector_id: SOCIAL_ARCHIVE_CONNECTOR_ID,
      source_record_id: sourceRecordId,
      kind: "post",
      occurred_at: occurredAt,
      observed_at: observedAt,
      text: body.text,
      subjects,
      sensitivity_hint: "private",
      deleted: false,
      attachments: [],
      metadata: { social_archive: metadataRecord },
    });

    if (!checked.ok) {
      errors.push({ location, code: "invalid_record", reason: checked.errors[0] ?? "tweet failed event validation" });
      return;
    }

    const fingerprint = `${occurredAt}\n${body.text}\n${JSON.stringify(metadataRecord)}`;
    const prior = seen.get(sourceRecordId);
    if (prior !== undefined) {
      errors.push({
        location,
        code: prior === fingerprint ? "duplicate_id" : "conflicting_id",
        reason:
          prior === fingerprint
            ? "export repeats an identical tweet record"
            : "export reuses a tweet id for conflicting content",
      });
      return;
    }
    seen.set(sourceRecordId, fingerprint);
    events.push(checked.value);
  });

  events.sort(compareSocialEvents);
  return finishSocialArchive(X_TWEETS_DATASET, events, errors, {
    inputSha256,
    inputBytes,
    recordsSeen: parsed.length,
  });
}

export function parseXArchiveLikes(
  jsOrJsonText: string,
  options: SocialArchiveParseOptions,
): SocialArchiveParseResult {
  const prepared = prepareSocialJson(jsOrJsonText, options, X_LIKES_DATASET, ["like", "likes"]);
  if (!prepared.ok) return prepared.result;
  const { parsed, observedAt, ownerSubjectId, accountId, username, maxRecords, inputSha256, inputBytes, archivePart } =
    prepared.value;

  if (!Array.isArray(parsed)) {
    return refuseSocialArchive(X_LIKES_DATASET, "invalid_root", "X likes export must decode to a JSON array", {
      inputSha256,
      inputBytes,
    });
  }
  if (parsed.length > maxRecords) {
    return refuseSocialArchive(X_LIKES_DATASET, "record_limit", `X likes export exceeds ${maxRecords} record bound`, {
      inputSha256,
      inputBytes,
      recordsSeen: parsed.length,
    });
  }

  const ownerSubject = resolveXOwnerSubject({
    ...(ownerSubjectId !== undefined ? { ownerSubjectId } : {}),
    ...(accountId !== undefined ? { accountId } : {}),
    ...(username !== undefined ? { username } : {}),
  });
  const events: CaptureEventInput[] = [];
  const errors: ImportRecordError[] = [];
  const seen = new Map<string, string>();

  parsed.forEach((rawEntry, index) => {
    const location = `likes[${index}]`;
    if (!isPlainObject(rawEntry)) {
      errors.push({ location, code: "not_object", reason: "like entry must be an object" });
      return;
    }
    const unwrapped = rawEntry["like"] !== undefined ? rawEntry["like"] : rawEntry;
    if (!isPlainObject(unwrapped)) {
      errors.push({ location, code: "invalid_record", reason: "like payload must be an object" });
      return;
    }

    const tweetId = parseNativeId(unwrapped["tweetId"] ?? unwrapped["tweet_id"] ?? unwrapped["id_str"] ?? unwrapped["id"]);
    if (tweetId === undefined) {
      errors.push({ location, code: "invalid_id", reason: "like tweetId must be a numeric X identifier" });
      return;
    }

    let expandedUrl: string | undefined;
    const rawUrl = unwrapped["expandedUrl"] ?? unwrapped["expanded_url"];
    if (rawUrl !== undefined && rawUrl !== "") {
      const checkedUrl = safeHttpUrl(rawUrl);
      if (checkedUrl === undefined) {
        errors.push({ location, code: "invalid_url", reason: "like expandedUrl is invalid or unsupported" });
        return;
      }
      expandedUrl = checkedUrl;
    }

    const rawText = unwrapped["fullText"] ?? unwrapped["full_text"];
    if (rawText !== undefined && typeof rawText !== "string") {
      errors.push({ location, code: "invalid_text", reason: "like fullText must be a string when present" });
      return;
    }
    if (typeof rawText === "string" && utf8Bytes(rawText) > MAX_TEXT_BYTES) {
      errors.push({ location, code: "invalid_text", reason: "like fullText exceeds text bound" });
      return;
    }
    const cleanedText = typeof rawText === "string" ? rawText.trim() : "";
    const textUnavailable = cleanedText.length === 0;
    const text = textUnavailable
      ? `Liked X post ${tweetId} (text unavailable in archive)`
      : expandedUrl !== undefined
        ? `${cleanedText}\n${expandedUrl}`
        : cleanedText;

    const rawExplicitTime =
      unwrapped["likedAt"] ?? unwrapped["liked_at"] ?? unwrapped["createdAt"] ?? unwrapped["created_at"] ?? unwrapped["timestamp"];
    let occurredAt = observedAt;
    let sourceClock: "present" | "absent" = "absent";
    if (rawExplicitTime !== undefined) {
      const parsedTime = parseXArchiveTimestamp(rawExplicitTime);
      if (parsedTime === undefined) {
        errors.push({ location, code: "invalid_timestamp", reason: "like timestamp is invalid" });
        return;
      }
      occurredAt = parsedTime;
      sourceClock = "present";
    }

    const tweetSnowflakeCreatedAt = snowflakeCreatedAt(tweetId);
    const sourceRecordId = encodeSourceRecordId(["social-archive", "x", "like", tweetId]);
    const metadataRecord: Record<string, unknown> = {
      schema: X_LIKE_SCHEMA,
      platform: "x",
      dataset: "likes",
      tweet_id: tweetId,
      source_clock: sourceClock,
      text_unavailable: textUnavailable,
      ...(archivePart !== undefined ? { archive_part: archivePart } : {}),
      ...(accountId !== undefined ? { account_id: accountId } : {}),
      ...(expandedUrl !== undefined ? { expanded_url: expandedUrl } : {}),
      ...(tweetSnowflakeCreatedAt !== undefined ? { tweet_created_at_from_snowflake: tweetSnowflakeCreatedAt } : {}),
    };

    const checked = validateEventInput({
      schema: "kizuki.event/v1",
      connector_id: SOCIAL_ARCHIVE_CONNECTOR_ID,
      source_record_id: sourceRecordId,
      kind: "like",
      occurred_at: occurredAt,
      observed_at: observedAt,
      text,
      subjects: [ownerSubject],
      sensitivity_hint: "private",
      deleted: false,
      attachments: [],
      metadata: { social_archive: metadataRecord },
    });

    if (!checked.ok) {
      errors.push({ location, code: "invalid_record", reason: checked.errors[0] ?? "like failed event validation" });
      return;
    }

    const fingerprint = `${occurredAt}\n${text}\n${JSON.stringify(metadataRecord)}`;
    const prior = seen.get(sourceRecordId);
    if (prior !== undefined) {
      errors.push({
        location,
        code: prior === fingerprint ? "duplicate_id" : "conflicting_id",
        reason:
          prior === fingerprint
            ? "export repeats an identical like record"
            : "export reuses a liked tweet id for conflicting content",
      });
      return;
    }
    seen.set(sourceRecordId, fingerprint);
    events.push(checked.value);
  });

  events.sort(compareSocialEvents);
  return finishSocialArchive(X_LIKES_DATASET, events, errors, {
    inputSha256,
    inputBytes,
    recordsSeen: parsed.length,
  });
}

export async function importXArchiveTweetsFile(
  filePath: string,
  options: SocialArchiveParseOptions,
): Promise<SocialArchiveParseResult> {
  const file = await readConsentedArchiveFile(filePath, options, X_TWEETS_DATASET);
  if (!file.ok) return file.result;
  return parseXArchiveTweets(file.text, { ...options, sourcePath: filePath });
}

export async function importXArchiveLikesFile(
  filePath: string,
  options: SocialArchiveParseOptions,
): Promise<SocialArchiveParseResult> {
  const file = await readConsentedArchiveFile(filePath, options, X_LIKES_DATASET);
  if (!file.ok) return file.result;
  return parseXArchiveLikes(file.text, { ...options, sourcePath: filePath });
}
