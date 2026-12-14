import type { SensitivityHint } from "@kizuki/core";

export type SovereignTakeoutProviderId = "google" | "x" | "meta" | "spotify" | "apple" | "github";

export type SovereignTakeoutFormat =
  | "json"
  | "ytd-js-or-json"
  | "json-latin1-mojibake"
  | "csv-xml-zip"
  | "json-tar-gz";

export type SovereignImporterStatus = "implemented" | "planned";

export interface SovereignTakeoutDataset {
  readonly dataset_id: string;
  readonly label: string;
  readonly archive_paths: readonly string[];
  readonly format: SovereignTakeoutFormat;
  readonly kizuki_importer: string;
  readonly parser_symbol: string | null;
  readonly event_kinds: readonly string[];
  readonly default_sensitivity: SensitivityHint;
  readonly status: SovereignImporterStatus;
}

export interface SovereignTakeoutProvider {
  readonly provider_id: SovereignTakeoutProviderId;
  readonly name: string;
  readonly request_url: string;
  readonly additional_request_urls: readonly string[];
  readonly docs_url: string;
  readonly delivery_formats: readonly string[];
  readonly local_only: true;
  readonly network_egress_required: false;
  readonly encoding_notes?: string;
  readonly datasets: readonly SovereignTakeoutDataset[];
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

export const SOVEREIGN_TAKEOUT_PROVIDERS: readonly SovereignTakeoutProvider[] = deepFreeze([
  {
    provider_id: "google",
    name: "Google Takeout",
    request_url: "https://takeout.google.com/",
    additional_request_urls: [],
    docs_url: "https://support.google.com/accounts/answer/3024190",
    delivery_formats: ["zip", "tgz"],
    local_only: true,
    network_egress_required: false,
    encoding_notes: "Select JSON format for Location History (Timeline) and YouTube Watch History.",
    datasets: [
      {
        dataset_id: "google_maps_timeline",
        label: "Google Maps Semantic Location History",
        archive_paths: [
          "Takeout/Location History (Timeline)/Semantic Location History/*/*.json",
          "Takeout/Location History/Semantic Location History/*/*.json",
        ],
        format: "json",
        kizuki_importer: "kizuki.import-google-takeout",
        parser_symbol: "parseGoogleMapsTimeline",
        event_kinds: ["location_visit", "location_activity"],
        default_sensitivity: "private",
        status: "implemented",
      },
      {
        dataset_id: "youtube_watch_history",
        label: "YouTube Watch History",
        archive_paths: [
          "Takeout/YouTube and YouTube Music/history/watch-history.json",
        ],
        format: "json",
        kizuki_importer: "kizuki.import-google-takeout",
        parser_symbol: "parseYouTubeWatchHistory",
        event_kinds: ["media_watch"],
        default_sensitivity: "private",
        status: "implemented",
      },
    ],
  },
  {
    provider_id: "x",
    name: "X (Twitter) Data Archive",
    request_url: "https://x.com/settings/download_your_data",
    additional_request_urls: ["https://twitter.com/settings/download_your_data"],
    docs_url: "https://help.x.com/en/managing-your-account/how-to-download-your-x-archive",
    delivery_formats: ["zip"],
    local_only: true,
    network_egress_required: false,
    encoding_notes: "Archive data files use window.YTD.<dataset>.partN = [...] wrappers around UTF-8 JSON arrays.",
    datasets: [
      {
        dataset_id: "x_tweets",
        label: "X Posts / Tweets",
        archive_paths: ["data/tweets.js", "data/tweets-part*.js", "data/tweet.js"],
        format: "ytd-js-or-json",
        kizuki_importer: "kizuki.import-social-archive",
        parser_symbol: "parseXArchiveTweets",
        event_kinds: ["post"],
        default_sensitivity: "private",
        status: "implemented",
      },
      {
        dataset_id: "x_likes",
        label: "X Likes",
        archive_paths: ["data/like.js", "data/likes.js"],
        format: "ytd-js-or-json",
        kizuki_importer: "kizuki.import-social-archive",
        parser_symbol: "parseXArchiveLikes",
        event_kinds: ["like"],
        default_sensitivity: "private",
        status: "implemented",
      },
    ],
  },
  {
    provider_id: "meta",
    name: "Meta Accounts Center (Instagram & Facebook)",
    request_url: "https://accountscenter.meta.com/info_and_permissions/dyi/",
    additional_request_urls: [
      "https://accountscenter.instagram.com/info_and_permissions/dyi/",
      "https://accountscenter.facebook.com/info_and_permissions/dyi/",
    ],
    docs_url: "https://www.facebook.com/help/212802592074644",
    delivery_formats: ["zip"],
    local_only: true,
    network_egress_required: false,
    encoding_notes:
      "Select JSON format (not HTML). Meta exports encode UTF-8 bytes as Latin-1 \\u00XX escapes; parseMetaExportMessages repairs mojibake losslessly.",
    datasets: [
      {
        dataset_id: "instagram_messages",
        label: "Instagram Direct Messages",
        archive_paths: [
          "your_instagram_activity/messages/inbox/*/message_*.json",
          "messages/inbox/*/message_*.json",
        ],
        format: "json-latin1-mojibake",
        kizuki_importer: "kizuki.import-social-archive",
        parser_symbol: "parseMetaExportMessages",
        event_kinds: ["message"],
        default_sensitivity: "private",
        status: "implemented",
      },
      {
        dataset_id: "facebook_messages",
        label: "Facebook Messenger Messages",
        archive_paths: [
          "your_facebook_activity/messages/inbox/*/message_*.json",
          "messages/inbox/*/message_*.json",
        ],
        format: "json-latin1-mojibake",
        kizuki_importer: "kizuki.import-social-archive",
        parser_symbol: "parseMetaExportMessages",
        event_kinds: ["message"],
        default_sensitivity: "private",
        status: "implemented",
      },
    ],
  },
  {
    provider_id: "spotify",
    name: "Spotify Privacy & Extended Streaming History",
    request_url: "https://www.spotify.com/account/privacy/",
    additional_request_urls: [],
    docs_url: "https://support.spotify.com/article/data-rights-and-privacy-settings/",
    delivery_formats: ["zip"],
    local_only: true,
    network_egress_required: false,
    encoding_notes: "Request Extended Streaming History for full lifetime listening records in UTF-8 JSON.",
    datasets: [
      {
        dataset_id: "spotify_streaming_history",
        label: "Spotify Extended Streaming History",
        archive_paths: [
          "Spotify Extended Streaming History/Streaming_History_Audio_*.json",
          "Spotify Account Data/StreamingHistory_music_*.json",
        ],
        format: "json",
        kizuki_importer: "kizuki.import-spotify-takeout",
        parser_symbol: null,
        event_kinds: ["media_listen"],
        default_sensitivity: "private",
        status: "planned",
      },
    ],
  },
  {
    provider_id: "apple",
    name: "Apple Data and Privacy",
    request_url: "https://privacy.apple.com/",
    additional_request_urls: [],
    docs_url: "https://support.apple.com/en-us/102208",
    delivery_formats: ["zip"],
    local_only: true,
    network_egress_required: false,
    encoding_notes: "Apple delivers per-service ZIP bundles containing CSV, JSON, plain text, and Apple Health XML.",
    datasets: [
      {
        dataset_id: "apple_media_and_notes",
        label: "Apple Media Services, iCloud Notes & Health Export",
        archive_paths: [
          "Apple Media Services information/**/*.csv",
          "iCloud Notes/**/*.txt",
          "apple_health_export/export.xml",
        ],
        format: "csv-xml-zip",
        kizuki_importer: "kizuki.import-apple-takeout",
        parser_symbol: null,
        event_kinds: ["media_listen", "note", "health_record"],
        default_sensitivity: "private",
        status: "planned",
      },
    ],
  },
  {
    provider_id: "github",
    name: "GitHub Personal Account Data Export",
    request_url: "https://github.com/settings/admin",
    additional_request_urls: [],
    docs_url:
      "https://docs.github.com/en/account-and-profile/how-tos/setting-up-and-managing-your-personal-account-on-github/managing-personal-account-settings/requesting-an-archive-of-your-personal-account-data",
    delivery_formats: ["tar.gz"],
    local_only: true,
    network_egress_required: false,
    encoding_notes: "Delivered as a compressed tar.gz archive of UTF-8 JSON entity files.",
    datasets: [
      {
        dataset_id: "github_account_archive",
        label: "GitHub Personal Account Archive",
        archive_paths: [
          "issues_*.json",
          "pull_requests_*.json",
          "issue_comments_*.json",
          "repositories_*.json",
        ],
        format: "json-tar-gz",
        kizuki_importer: "kizuki.import-github-takeout",
        parser_symbol: null,
        event_kinds: ["code_activity", "issue", "pull_request"],
        default_sensitivity: "private",
        status: "planned",
      },
    ],
  },
] as const);

export function getSovereignTakeoutProvider(
  providerId: SovereignTakeoutProviderId,
): SovereignTakeoutProvider | undefined {
  return SOVEREIGN_TAKEOUT_PROVIDERS.find((provider) => provider.provider_id === providerId);
}

export function listSovereignTakeoutDatasets(): ReadonlyArray<
  SovereignTakeoutDataset & { readonly provider_id: SovereignTakeoutProviderId; readonly request_url: string }
> {
  return SOVEREIGN_TAKEOUT_PROVIDERS.flatMap((provider) =>
    provider.datasets.map((dataset) => ({
      ...dataset,
      provider_id: provider.provider_id,
      request_url: provider.request_url,
    })),
  );
}
