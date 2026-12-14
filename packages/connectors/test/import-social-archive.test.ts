import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { validateEventInput } from "@kizuki/core";
import { scanSourceText } from "../../../scripts/verify-network";
import { scanSecretText } from "../../../scripts/verify-secrets";
import { importHealthReport } from "../src/import-report";
import {
  SOCIAL_ARCHIVE_CONNECTOR_ID,
  SOCIAL_ARCHIVE_CONSENT,
  SOVEREIGN_TAKEOUT_PROVIDERS,
  decodeMetaMojibake,
  getSovereignTakeoutProvider,
  importMetaExportMessagesFile,
  importXArchiveLikesFile,
  importXArchiveTweetsFile,
  listSovereignTakeoutDatasets,
  parseMetaExportMessages,
  parseXArchiveLikes,
  parseXArchiveTimestamp,
  parseXArchiveTweets,
  validateLocalArchivePath,
} from "../src/import-social-archive";

const OBSERVED_AT = "2026-12-14T02:30:00.000Z";
const CONSENT_OPTS = {
  observedAt: OBSERVED_AT,
  consent: SOCIAL_ARCHIVE_CONSENT,
} as const;

async function withPrivateHomeTempDir<T>(prefix: string, body: (dir: string) => Promise<T>): Promise<T> {
  const base = path.join(os.homedir(), ".cache", "kizuki-test-tmp");
  await mkdir(base, { recursive: true, mode: 0o700 });
  await chmod(base, 0o700);
  const dir = await mkdtemp(path.join(base, prefix));
  await chmod(dir, 0o700);
  try {
    return await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("X/Twitter archive tweets & likes importer", () => {
  const sampleTweetsJs = `window.YTD.tweets.part0 = ${JSON.stringify([
    {
      tweet: {
        id_str: "1889012345678901234",
        full_text: "Local-first memory beats cloud lock-in https://t.co/xyz123 #localfirst @alice",
        created_at: "Tue Feb 11 14:22:05 +0000 2025",
        lang: "en",
        favorite_count: "42",
        retweet_count: "7",
        in_reply_to_status_id_str: "1889000000000000001",
        in_reply_to_user_id_str: "987654321",
        in_reply_to_screen_name: "alice",
        entities: {
          hashtags: [{ text: "localfirst" }],
          urls: [{ url: "https://t.co/xyz123", expanded_url: "https://example.com/local-first" }],
          user_mentions: [{ id_str: "987654321", screen_name: "alice", name: "Alice" }],
        },
      },
    },
    {
      tweet: {
        id_str: "1889012345678901235",
        full_text: "truncated...",
        note_tweet: {
          text: "Full long-form note tweet body preserved verbatim.",
        },
        created_at: "2025-02-11T15:00:00.000Z",
        lang: "en",
      },
    },
  ])};`;

  const sampleLikesJs = `window.YTD.like.part0 = ${JSON.stringify([
    {
      like: {
        tweetId: "1889012345678901234",
        fullText: "Deterministic importers make sovereign backups trustworthy.",
        expandedUrl: "https://x.com/i/web/status/1889012345678901234",
      },
    },
    {
      like: {
        tweetId: "1889012345678909999",
        expandedUrl: "https://x.com/i/web/status/1889012345678909999",
      },
    },
  ])}`;

  test("parses window.YTD.tweets.part0 and raw JSON into deterministic private CaptureEventInput records", () => {
    const result = parseXArchiveTweets(sampleTweetsJs, {
      ...CONSENT_OPTS,
      accountId: "123456789",
      username: "owner_handle",
    });
    expect(result.status).toBe("ok");
    expect(result.errors).toEqual([]);
    expect(result.events).toHaveLength(2);

    const [first, second] = result.events;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    if (!first || !second) return;

    expect(validateEventInput(first).ok).toBe(true);
    expect(validateEventInput(second).ok).toBe(true);
    expect(first.connector_id).toBe(SOCIAL_ARCHIVE_CONNECTOR_ID);
    expect(first.kind).toBe("post");
    expect(first.sensitivity_hint).toBe("private");
    expect(first.occurred_at).toBe("2025-02-11T14:22:05.000Z");
    expect(first.subjects).toEqual([
      { subject_id: "x:user:123456789", role: "from", display_name: "@owner_handle" },
      { subject_id: "x:user:987654321", role: "to", display_name: "@alice" },
      { subject_id: "x:user:987654321", role: "about", display_name: "@alice" },
    ]);
    expect(first.metadata["social_archive"]).toMatchObject({
      schema: "kizuki.social-archive-x-tweet/v1",
      platform: "x",
      dataset: "tweets",
      tweet_id: "1889012345678901234",
      archive_part: 0,
      favorite_count: 42,
      retweet_count: 7,
      hashtags: ["localfirst"],
      urls: ["https://example.com/local-first"],
      is_retweet: false,
    });

    expect(second.text).toBe("Full long-form note tweet body preserved verbatim.");

    // Raw JSON without wrapper produces identical source_record_ids
    const rawJsonOnly = sampleTweetsJs.replace(/^window\.YTD\.tweets\.part0 = /, "").replace(/;$/, "");
    const fromJson = parseXArchiveTweets(rawJsonOnly, {
      ...CONSENT_OPTS,
      accountId: "123456789",
      username: "owner_handle",
    });
    expect(fromJson.status).toBe("ok");
    expect(fromJson.events.map((e) => e.source_record_id)).toEqual(result.events.map((e) => e.source_record_id));
  });

  test("parses window.YTD.like.part0 honestly without fabricating liked_at timestamps", () => {
    const result = parseXArchiveLikes(sampleLikesJs, CONSENT_OPTS);
    expect(result.status).toBe("ok");
    expect(result.errors).toEqual([]);
    expect(result.events).toHaveLength(2);

    const [withText, unavailable] = result.events;
    expect(withText).toBeDefined();
    expect(unavailable).toBeDefined();
    if (!withText || !unavailable) return;

    expect(validateEventInput(withText).ok).toBe(true);
    expect(validateEventInput(unavailable).ok).toBe(true);
    expect(withText.kind).toBe("like");
    expect(withText.sensitivity_hint).toBe("private");
    expect(withText.occurred_at).toBe(OBSERVED_AT);
    expect(withText.text).toContain("Deterministic importers");
    expect(withText.metadata["social_archive"]).toMatchObject({
      schema: "kizuki.social-archive-x-like/v1",
      tweet_id: "1889012345678901234",
      source_clock: "absent",
      text_unavailable: false,
      expanded_url: "https://x.com/i/web/status/1889012345678901234",
    });
    expect(typeof (withText.metadata["social_archive"] as Record<string, unknown>)["tweet_created_at_from_snowflake"]).toBe(
      "string",
    );

    expect(unavailable.text).toContain("text unavailable in archive");
    expect(unavailable.metadata["social_archive"]).toMatchObject({
      text_unavailable: true,
      source_clock: "absent",
    });

    // Explicit likedAt timestamp sets source_clock: "present"
    const withClock = parseXArchiveLikes(
      JSON.stringify([
        {
          like: {
            tweetId: "1889012345678901234",
            fullText: "Explicitly timestamped like",
            likedAt: "2025-02-12T10:00:00.000Z",
          },
        },
      ]),
      CONSENT_OPTS,
    );
    expect(withClock.status).toBe("ok");
    expect(withClock.events[0]?.occurred_at).toBe("2025-02-12T10:00:00.000Z");
    expect(withClock.events[0]?.metadata["social_archive"]).toMatchObject({ source_clock: "present" });
  });

  test("rejects wrong YTD wrapper, arbitrary JS, and rollover calendar dates", () => {
    expect(parseXArchiveTweets("window.YTD.account.part0 = []", CONSENT_OPTS).code).toBe("invalid_wrapper");
    expect(parseXArchiveTweets("window.YTD.tweets.part0 = []; console.log(1);", CONSENT_OPTS).code).toBe(
      "invalid_json",
    );
    expect(parseXArchiveLikes("alert(1)", CONSENT_OPTS).code).toBe("invalid_wrapper");

    // Calendar date rollover and wrong weekday rejected
    expect(parseXArchiveTimestamp("Sun Feb 30 12:00:00 +0000 2025")).toBeUndefined();
    expect(parseXArchiveTimestamp("Mon Feb 11 14:22:05 +0000 2025")).toBeUndefined(); // Feb 11 2025 is Tue
    expect(parseXArchiveTimestamp("Tue Feb 11 14:22:05 +0000 2025")).toBe("2025-02-11T14:22:05.000Z");
  });
});

describe("Meta (Facebook & Instagram) messages importer & mojibake repair", () => {
  test("decodeMetaMojibake repairs Latin-1-encoded UTF-8 losslessly and is idempotent", () => {
    // Classic Meta JSON mojibake (\u00XX per UTF-8 byte)
    expect(decodeMetaMojibake("caf\u00c3\u00a9")).toBe("café");
    expect(decodeMetaMojibake("Let\u00e2\u0080\u0099s build \u00f0\u009f\u009a\u0080")).toBe("Let’s build 🚀");
    expect(decodeMetaMojibake("\u00e6\u009d\u00b1\u00e4\u00ba\u00ac")).toBe("東京");
    expect(decodeMetaMojibake("\u00d0\u009f\u00d1\u0080\u00d0\u00b8\u00d0\u00b2\u00d0\u00b5\u00d1\u0082")).toBe(
      "Привет",
    );
    expect(decodeMetaMojibake("\u00e2\u009d\u00a4\u00ef\u00b8\u008f")).toBe("❤️");

    // Idempotent on already-valid Unicode, genuine Latin-1, and pure ASCII
    expect(decodeMetaMojibake("café")).toBe("café");
    expect(decodeMetaMojibake("naïve résumé")).toBe("naïve résumé");
    expect(decodeMetaMojibake("Let’s build 🚀 東京")).toBe("Let’s build 🚀 東京");
    expect(decodeMetaMojibake("plain ascii 123")).toBe("plain ascii 123");
  });

  test("parses Instagram/Facebook message_1.json with mojibake repair, attachments, reactions, and unsent tombstones", () => {
    const metaJson = JSON.stringify({
      participants: [
        { name: "Chlo\u00c3\u00a9 \u00e2\u009c\u00a8" },
        { name: "Alex" },
      ],
      title: "Chlo\u00c3\u00a9 \u00e2\u009c\u00a8",
      is_still_participant: true,
      thread_path: "inbox/chloe_12345",
      messages: [
        {
          sender_name: "Alex",
          timestamp_ms: 1_760_000_060_000,
          content: "",
          is_unsent: true,
        },
        {
          sender_name: "Chlo\u00c3\u00a9 \u00e2\u009c\u00a8",
          timestamp_ms: 1_760_000_000_500,
          content: "Meet at the caf\u00c3\u00a9 in \u00e6\u009d\u00b1\u00e4\u00ba\u00ac? \u00f0\u009f\u008e\u0089",
          type: "Generic",
          reactions: [{ reaction: "\u00f0\u009f\u0091\u008d", actor: "Alex" }],
          photos: [{ uri: "messages/inbox/chloe_12345/photos/coffee.jpg", creation_timestamp: 1_760_000_000 }],
          share: {
            link: "https://example.com/cafe-map",
            share_text: "Caf\u00c3\u00a9 directions",
          },
        },
      ],
    });

    const result = parseMetaExportMessages(metaJson, {
      ...CONSENT_OPTS,
      platform: "instagram",
    });
    expect(result.status).toBe("ok");
    expect(result.errors).toEqual([]);
    expect(result.events).toHaveLength(2);

    const [first, unsent] = result.events;
    expect(first).toBeDefined();
    expect(unsent).toBeDefined();
    if (!first || !unsent) return;

    expect(validateEventInput(first).ok).toBe(true);
    expect(validateEventInput(unsent).ok).toBe(true);
    expect(first.kind).toBe("message");
    expect(first.sensitivity_hint).toBe("private");
    expect(first.occurred_at).toBe(new Date(1_760_000_000_500).toISOString());
    expect(first.text).toContain("Meet at the café in 東京? 🎉");
    expect(first.text).toContain("Café directions");
    expect(first.text).toContain("https://example.com/cafe-map");
    expect(first.subjects).toEqual([
      { subject_id: "instagram:user:chloé", role: "from", display_name: "Chloé ✨" },
      { subject_id: "instagram:user:alex", role: "to", display_name: "Alex" },
    ]);
    expect(first.attachments).toEqual([
      {
        attachment_id: "messages/inbox/chloe_12345/photos/coffee.jpg",
        media_type: "image/jpeg",
        filename: "coffee.jpg",
      },
    ]);
    expect(first.metadata["social_archive"]).toMatchObject({
      schema: "kizuki.social-archive-meta-messages/v1",
      platform: "instagram",
      thread_path: "inbox/chloe_12345",
      thread_title: "Chloé ✨",
      sender_name: "Chloé ✨",
      mojibake_repaired: true,
      reactions: [{ reaction: "👍", actor: "Alex" }],
      share: {
        link: "https://example.com/cafe-map",
        share_text: "Café directions",
      },
    });

    expect(unsent.deleted).toBe(true);
    expect(unsent.text).toBe("[unsent message]");

    const health = importHealthReport({
      checked_at: OBSERVED_AT,
      events: result.events.length,
      errors: result.errors,
    });
    expect(health.state).toBe("ok");
  });

  test("rejects unsafe traversal attachment URIs per message without losing valid messages", () => {
    const hostile = JSON.stringify({
      participants: [{ name: "Alice" }, { name: "Bob" }],
      messages: [
        {
          sender_name: "Alice",
          timestamp_ms: 1_760_000_100_000,
          content: "Clean message",
        },
        {
          sender_name: "Bob",
          timestamp_ms: 1_760_000_200_000,
          content: "Bad attachment",
          photos: [{ uri: "../../etc/passwd" }],
        },
      ],
    });
    const result = parseMetaExportMessages(hostile, CONSENT_OPTS);
    expect(result.status).toBe("partial");
    expect(result.events).toHaveLength(1);
    expect(result.errors.map((e) => e.code)).toEqual(["invalid_attachment"]);
  });
});

describe("SOVEREIGN_TAKEOUT_PROVIDERS declarative manifest", () => {
  test("declares all 6 official sovereign providers with frozen HTTPS endpoints and honest mappings", () => {
    const ids = SOVEREIGN_TAKEOUT_PROVIDERS.map((p) => p.provider_id);
    expect(ids).toEqual(["google", "x", "meta", "spotify", "apple", "github"]);
    expect(Object.isFrozen(SOVEREIGN_TAKEOUT_PROVIDERS)).toBe(true);

    for (const provider of SOVEREIGN_TAKEOUT_PROVIDERS) {
      expect(Object.isFrozen(provider)).toBe(true);
      expect(Object.isFrozen(provider.datasets)).toBe(true);
      expect(provider.local_only).toBe(true);
      expect(provider.network_egress_required).toBe(false);
      for (const url of [provider.request_url, provider.docs_url, ...provider.additional_request_urls]) {
        const parsed = new URL(url);
        expect(parsed.protocol).toBe("https:");
        expect(parsed.username).toBe("");
        expect(parsed.password).toBe("");
      }
      expect(provider.datasets.length).toBeGreaterThan(0);
    }

    const google = getSovereignTakeoutProvider("google");
    expect(google?.request_url).toBe("https://takeout.google.com/");
    expect(google?.datasets.map((d) => d.parser_symbol)).toEqual([
      "parseGoogleMapsTimeline",
      "parseYouTubeWatchHistory",
    ]);

    const x = getSovereignTakeoutProvider("x");
    expect(x?.request_url).toBe("https://x.com/settings/download_your_data");
    expect(x?.datasets.map((d) => d.parser_symbol)).toEqual(["parseXArchiveTweets", "parseXArchiveLikes"]);

    const meta = getSovereignTakeoutProvider("meta");
    expect(meta?.request_url).toBe("https://accountscenter.meta.com/info_and_permissions/dyi/");
    expect(meta?.datasets.every((d) => d.parser_symbol === "parseMetaExportMessages")).toBe(true);

    for (const plannedId of ["spotify", "apple", "github"] as const) {
      const planned = getSovereignTakeoutProvider(plannedId);
      expect(planned).toBeDefined();
      expect(planned?.datasets.every((d) => d.status === "planned" && d.parser_symbol === null)).toBe(true);
    }

    const allDatasets = listSovereignTakeoutDatasets();
    expect(allDatasets.length).toBe(9);
  });
});

describe("Social Archive consent, bounds, prototype pollution, local file safety, and zero-network guards", () => {
  test("refuses missing consent, prototype pollution, traversal paths, and oversized inputs", () => {
    expect(parseXArchiveTweets("[]", { observedAt: OBSERVED_AT }).code).toBe("consent_required");
    expect(parseMetaExportMessages('{"messages":[]}', { observedAt: OBSERVED_AT, consent: "no" }).code).toBe(
      "consent_required",
    );

    expect(validateLocalArchivePath("../data/tweets.js")).toMatchObject({ ok: false, code: "invalid_path" });
    expect(validateLocalArchivePath("/vault/.kizuki/tweets.js")).toMatchObject({
      ok: false,
      code: "vault_boundary_violation",
    });
    expect(validateLocalArchivePath("/downloads/x-archive.zip")).toMatchObject({ ok: false, code: "invalid_path" });

    // Prototype pollution
    const protoMeta = '{"__proto__":{"evil":true},"messages":[]}';
    expect(parseMetaExportMessages(protoMeta, CONSENT_OPTS).code).toBe("prototype_pollution");
    const protoTweet = 'window.YTD.tweets.part0 = [{"tweet":{"id_str":"1","constructor":{"prototype":{"x":1}}}}]';
    expect(parseXArchiveTweets(protoTweet, CONSENT_OPTS).code).toBe("prototype_pollution");
    expect(({} as Record<string, unknown>)["evil"]).toBeUndefined();
    expect(({} as Record<string, unknown>)["x"]).toBeUndefined();

    // Byte / record / depth limits
    expect(parseXArchiveLikes("[]", { ...CONSENT_OPTS, maxBytes: 1 }).code).toBe("byte_limit");
    expect(parseXArchiveTweets("[".repeat(70) + "]".repeat(70), CONSENT_OPTS).code).toBe("depth_limit");
    expect(
      parseXArchiveLikes(
        JSON.stringify([{ like: { tweetId: "1" } }, { like: { tweetId: "2" } }]),
        { ...CONSENT_OPTS, maxRecords: 1 },
      ).code,
    ).toBe("record_limit");
  });

  test("imports local files safely and enforces vault boundary & symlink refusal using a 0700 home tmpdir", async () => {
    await withPrivateHomeTempDir("social-archive-", async (root) => {
      const tweetsFile = path.join(root, "tweets.js");
      await writeFile(
        tweetsFile,
        `window.YTD.tweets.part0 = ${JSON.stringify([
          { tweet: { id_str: "1889012345678901234", full_text: "hello local", created_at: "Tue Feb 11 14:22:05 +0000 2025" } },
        ])}`,
        "utf8",
      );
      const likesFile = path.join(root, "like.js");
      await writeFile(
        likesFile,
        `window.YTD.like.part0 = ${JSON.stringify([{ like: { tweetId: "1889012345678901234", fullText: "liked" } }])}`,
        "utf8",
      );
      const metaFile = path.join(root, "message_1.json");
      await writeFile(
        metaFile,
        JSON.stringify({
          participants: [{ name: "Sam" }],
          messages: [{ sender_name: "Sam", timestamp_ms: 1_760_000_000_000, content: "Caf\u00c3\u00a9" }],
        }),
        "utf8",
      );

      const tweets = await importXArchiveTweetsFile(tweetsFile, CONSENT_OPTS);
      expect(tweets.status).toBe("ok");
      expect(tweets.events).toHaveLength(1);

      const likes = await importXArchiveLikesFile(likesFile, CONSENT_OPTS);
      expect(likes.status).toBe("ok");
      expect(likes.events).toHaveLength(1);

      const meta = await importMetaExportMessagesFile(metaFile, CONSENT_OPTS);
      expect(meta.status).toBe("ok");
      expect(meta.events[0]?.text).toBe("Café");

      // Symlink refused
      const link = path.join(root, "tweets-link.js");
      await symlink(tweetsFile, link);
      const fromLink = await importXArchiveTweetsFile(link, CONSENT_OPTS);
      expect(fromLink.status).toBe("refused");
      expect(fromLink.code).toBe("read_error");

      // Vault boundary refused
      const vault = path.join(root, "my-vault");
      await mkdir(path.join(vault, ".kizuki"), { recursive: true, mode: 0o700 });
      const insideVault = path.join(vault, "message_1.json");
      await writeFile(insideVault, '{"messages":[]}', "utf8");
      const fromVault = await importMetaExportMessagesFile(insideVault, CONSENT_OPTS);
      expect(fromVault.status).toBe("refused");
      expect(fromVault.code).toBe("vault_boundary_violation");
    });
  });

  test("source files contain zero network calls, dynamic code, or secret patterns", async () => {
    const dir = path.join(import.meta.dir, "..", "src", "import-social-archive");
    for (const file of ["guard.ts", "x-archive.ts", "meta-messages.ts", "providers.ts", "index.ts"]) {
      const fullPath = path.join(dir, file);
      const text = await readFile(fullPath, "utf8");
      expect(scanSourceText(fullPath, text)).toEqual([]);
      expect(scanSecretText(fullPath, text)).toEqual([]);
    }
  });
});
