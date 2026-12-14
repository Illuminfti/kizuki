import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { validateEventInput } from "@kizuki/core";
import { scanSourceText } from "../../../scripts/verify-network";
import { scanSecretText } from "../../../scripts/verify-secrets";
import { importHealthReport } from "../src/import-report";
import {
  GOOGLE_TAKEOUT_CONNECTOR_ID,
  GOOGLE_TAKEOUT_CONSENT,
  importGoogleMapsTimelineFile,
  importYouTubeWatchHistoryFile,
  parseGoogleMapsTimeline,
  parseYouTubeWatchHistory,
  validateLocalExportPath,
} from "../src/import-google-takeout";

const OBSERVED_AT = "2026-12-14T02:00:00.000Z";
const CONSENT_OPTS = {
  observedAt: OBSERVED_AT,
  consent: GOOGLE_TAKEOUT_CONSENT,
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

describe("Google Maps Semantic Location History importer", () => {
  const sampleTimeline = JSON.stringify({
    timelineObjects: [
      {
        activitySegment: {
          startLocation: { latitudeE7: 377749295, longitudeE7: -1224194155 },
          endLocation: { latitudeE7: 377897000, longitudeE7: -1224014000 },
          duration: {
            startTimestamp: "2026-04-02T16:00:00.000Z",
            endTimestamp: "2026-04-02T16:22:00.000Z",
          },
          distance: 2145,
          activityType: "WALKING",
          confidence: "HIGH",
          activities: [
            { activityType: "WALKING", probability: 93.45 },
            { activityType: "CYCLING", probability: 4.1 },
          ],
          waypointPath: {
            waypoints: [
              { latE7: 377749295, lngE7: -1224194155 },
              { latE7: 377820000, lngE7: -1224100000 },
              { latE7: 377897000, lngE7: -1224014000 },
            ],
          },
        },
      },
      {
        placeVisit: {
          location: {
            latitudeE7: 377749295,
            longitudeE7: -1224194155,
            placeId: "ChIJ_fixture_cafe_001",
            address: "123 Market St, San Francisco, CA 94103, USA",
            name: "Synth Coffee Roasters",
            semanticType: "TYPE_SEARCHED_ADDRESS",
            locationConfidence: 91.5,
          },
          duration: {
            startTimestamp: "2026-04-02T15:10:00.000Z",
            endTimestamp: "2026-04-02T15:55:00.000Z",
          },
          placeConfidence: "HIGH_CONFIDENCE",
          visitConfidence: 88,
          editConfirmationStatus: "CONFIRMED",
          placeVisitImportance: "MAIN",
        },
      },
    ],
  });

  test("parses placeVisit and activitySegment into validated private CaptureEventInput records", () => {
    const result = parseGoogleMapsTimeline(sampleTimeline, CONSENT_OPTS);
    expect(result.status).toBe("ok");
    expect(result.code).toBe("ok");
    expect(result.errors).toEqual([]);
    expect(result.events).toHaveLength(2);
    expect(result.receipt.records_seen).toBe(2);
    expect(result.receipt.events_emitted).toBe(2);
    expect(result.receipt.input_sha256).toMatch(/^[0-9a-f]{64}$/);

    // Sorted chronologically: placeVisit (15:10) before activitySegment (16:00)
    const [visit, activity] = result.events;
    expect(visit).toBeDefined();
    expect(activity).toBeDefined();
    if (!visit || !activity) return;

    expect(validateEventInput(visit).ok).toBe(true);
    expect(validateEventInput(activity).ok).toBe(true);

    expect(visit.connector_id).toBe(GOOGLE_TAKEOUT_CONNECTOR_ID);
    expect(visit.kind).toBe("location_visit");
    expect(visit.occurred_at).toBe("2026-04-02T15:10:00.000Z");
    expect(visit.observed_at).toBe(OBSERVED_AT);
    expect(visit.sensitivity_hint).toBe("private");
    expect(visit.deleted).toBe(false);
    expect(visit.text).toContain("Synth Coffee Roasters");
    expect(visit.text).toContain("123 Market St");
    expect(visit.subjects).toEqual([
      { subject_id: "google-takeout:self", role: "from" },
      {
        subject_id: "google-maps:place:ChIJ_fixture_cafe_001",
        role: "about",
        display_name: "Synth Coffee Roasters",
      },
    ]);
    expect(visit.metadata["google_takeout"]).toMatchObject({
      schema: "kizuki.google-takeout-maps/v1",
      record_type: "place_visit",
      name: "Synth Coffee Roasters",
      address: "123 Market St, San Francisco, CA 94103, USA",
      place_id: "ChIJ_fixture_cafe_001",
      latitude: 37.7749295,
      longitude: -122.4194155,
      duration_seconds: 2700,
      place_confidence: "HIGH_CONFIDENCE",
      visit_confidence: 88,
    });

    expect(activity.kind).toBe("location_activity");
    expect(activity.occurred_at).toBe("2026-04-02T16:00:00.000Z");
    expect(activity.sensitivity_hint).toBe("private");
    expect(activity.metadata["google_takeout"]).toMatchObject({
      schema: "kizuki.google-takeout-maps/v1",
      record_type: "activity_segment",
      activity_type: "WALKING",
      distance_meters: 2145,
      duration_seconds: 1320,
      waypoint_count: 3,
      start_location: { latitude: 37.7749295, longitude: -122.4194155 },
      end_location: { latitude: 37.7897, longitude: -122.4014 },
    });

    const health = importHealthReport({
      checked_at: OBSERVED_AT,
      events: result.events.length,
      errors: result.errors,
    });
    expect(health.state).toBe("ok");
  });

  test("supports legacy timestampMs, centerLatE7/centerLngE7, and deterministic timezone-invariant IDs", () => {
    const legacy = JSON.stringify({
      timelineObjects: [
        {
          placeVisit: {
            location: { name: "Observatory Park" },
            centerLatE7: 356894875,
            centerLngE7: 1396917064,
            duration: {
              startTimestampMs: String(Date.parse("2026-04-02T15:10:00.000Z")),
              endTimestampMs: String(Date.parse("2026-04-02T15:40:00.000Z")),
            },
          },
        },
      ],
    });
    const offset = JSON.stringify({
      timelineObjects: [
        {
          placeVisit: {
            location: { name: "Observatory Park", latitude: 35.6894875, longitude: 139.6917064 },
            duration: {
              startTimestamp: "2026-04-03T00:10:00.000+09:00",
              endTimestamp: "2026-04-03T00:40:00.000+09:00",
            },
          },
        },
      ],
    });
    const first = parseGoogleMapsTimeline(legacy, CONSENT_OPTS);
    const second = parseGoogleMapsTimeline(offset, CONSENT_OPTS);
    expect(first.status).toBe("ok");
    expect(second.status).toBe("ok");
    expect(first.events[0]?.source_record_id).toBe(second.events[0]?.source_record_id);
    expect(second.events[0]?.occurred_at).toBe("2026-04-03T00:10:00.000+09:00");
  });

  test("records per-entry errors without aborting valid entries", () => {
    const mixed = JSON.stringify({
      timelineObjects: [
        {
          placeVisit: {
            location: { name: "Valid Place", latitudeE7: 515073509, longitudeE7: -1277583 },
            duration: {
              startTimestamp: "2026-05-01T10:00:00Z",
              endTimestamp: "2026-05-01T10:30:00Z",
            },
          },
        },
        // Identical duplicate
        {
          placeVisit: {
            location: { name: "Valid Place", latitudeE7: 515073509, longitudeE7: -1277583 },
            duration: {
              startTimestamp: "2026-05-01T10:00:00Z",
              endTimestamp: "2026-05-01T10:30:00Z",
            },
          },
        },
        // Out-of-range coordinates
        {
          placeVisit: {
            location: { name: "Impossible Lat", latitudeE7: 950000000, longitudeE7: 0 },
            duration: { startTimestamp: "2026-05-01T11:00:00Z" },
          },
        },
        // End before start
        {
          activitySegment: {
            activityType: "WALKING",
            duration: {
              startTimestamp: "2026-05-01T12:00:00Z",
              endTimestamp: "2026-05-01T11:55:00Z",
            },
          },
        },
        // Negative distance
        {
          activitySegment: {
            activityType: "CYCLING",
            distance: -10,
            duration: { startTimestamp: "2026-05-01T13:00:00Z" },
          },
        },
        // Unsupported object
        { somethingElse: {} },
      ],
    });

    const result = parseGoogleMapsTimeline(mixed, CONSENT_OPTS);
    expect(result.status).toBe("partial");
    expect(result.events).toHaveLength(1);
    expect(result.errors.map((e) => e.code)).toEqual([
      "duplicate_id",
      "invalid_coordinates",
      "invalid_duration",
      "invalid_distance",
      "unsupported_timeline_object",
    ]);
  });
});

describe("YouTube Watch History importer", () => {
  const sampleWatchHistory = JSON.stringify([
    {
      header: "YouTube",
      title: "Watched Understanding B-Trees and LSM Trees",
      titleUrl: "https://www.youtube.com/watch?v=abcDEF12345",
      subtitles: [
        {
          name: "Systems Craft",
          url: "https://www.youtube.com/channel/UC1234567890abcdef",
        },
      ],
      time: "2026-06-10T20:15:30.250Z",
      products: ["YouTube"],
      activityControls: ["YouTube watch history"],
    },
    {
      header: "YouTube",
      title: "Watched Quick Shader Breakdown",
      titleUrl: "https://www.youtube.com/shorts/shortID9876",
      subtitles: [
        {
          name: "Graphics Lab",
          url: "https://www.youtube.com/@GraphicsLab",
        },
      ],
      time: "2026-06-10T19:00:00.000Z",
      products: ["YouTube"],
      details: [{ name: "From Google Ads" }],
    },
    {
      header: "YouTube",
      title: "Watched a video that has been removed",
      time: "2026-06-10T18:00:00.000Z",
      products: ["YouTube"],
    },
  ]);

  test("parses watch-history.json into private attention/interest graph events", () => {
    const result = parseYouTubeWatchHistory(sampleWatchHistory, CONSENT_OPTS);
    expect(result.status).toBe("ok");
    expect(result.errors).toEqual([]);
    expect(result.events).toHaveLength(3);

    for (const event of result.events) {
      expect(validateEventInput(event).ok).toBe(true);
      expect(event.sensitivity_hint).toBe("private");
      expect(event.kind).toBe("media_watch");
      expect(event.connector_id).toBe(GOOGLE_TAKEOUT_CONNECTOR_ID);
    }

    const [removed, shortsAd, btree] = result.events;
    expect(removed?.metadata["google_takeout"]).toMatchObject({
      removed_video: true,
      is_ad: false,
    });
    expect(shortsAd?.metadata["google_takeout"]).toMatchObject({
      video_id: "shortID9876",
      channel_name: "Graphics Lab",
      channel_id: "@graphicslab",
      is_ad: true,
    });
    expect(btree?.occurred_at).toBe("2026-06-10T20:15:30.250Z");
    expect(btree?.subjects).toEqual([
      { subject_id: "google-takeout:self", role: "from" },
      {
        subject_id: "youtube:channel:UC1234567890abcdef",
        role: "about",
        display_name: "Systems Craft",
      },
    ]);
    expect(btree?.metadata["google_takeout"]).toMatchObject({
      schema: "kizuki.google-takeout-youtube/v1",
      title: "Understanding B-Trees and LSM Trees",
      raw_title: "Watched Understanding B-Trees and LSM Trees",
      video_id: "abcDEF12345",
      channel_name: "Systems Craft",
      channel_id: "UC1234567890abcdef",
    });

    // Re-running produces identical source_record_ids
    const replay = parseYouTubeWatchHistory(sampleWatchHistory, CONSENT_OPTS);
    expect(replay.events.map((e) => e.source_record_id)).toEqual(result.events.map((e) => e.source_record_id));
  });

  test("rejects credentialed and non-HTTP URLs per record", () => {
    const hostile = JSON.stringify([
      {
        title: "Watched Safe Video",
        titleUrl: "https://youtu.be/safeVid1234",
        time: "2026-06-10T21:00:00Z",
      },
      {
        title: "Watched Bad Scheme",
        titleUrl: "javascript:alert(1)",
        time: "2026-06-10T21:01:00Z",
      },
      {
        title: "Watched Cred URL",
        titleUrl: "https://user:pass@youtube.com/watch?v=abcDEF12345",
        time: "2026-06-10T21:02:00Z",
      },
    ]);
    const result = parseYouTubeWatchHistory(hostile, CONSENT_OPTS);
    expect(result.status).toBe("partial");
    expect(result.events).toHaveLength(1);
    expect(result.errors.map((e) => e.code)).toEqual(["invalid_url", "invalid_url"]);
  });
});

describe("Google Takeout consent, bounds, path, prototype pollution, and zero-network guards", () => {
  test("refuses missing or wrong consent and invalid observedAt", () => {
    const valid = JSON.stringify({ timelineObjects: [] });
    expect(parseGoogleMapsTimeline(valid, { observedAt: OBSERVED_AT }).code).toBe("consent_required");
    expect(parseGoogleMapsTimeline(valid, { observedAt: OBSERVED_AT, consent: "implicit" }).code).toBe(
      "consent_required",
    );
    expect(
      parseYouTubeWatchHistory("[]", { observedAt: "2026-02-30T00:00:00Z", consent: GOOGLE_TAKEOUT_CONSENT }).code,
    ).toBe("invalid_observation");
  });

  test("enforces path safety and vault boundaries", () => {
    expect(validateLocalExportPath("/exports/takeout/watch-history.json").ok).toBe(true);
    expect(validateLocalExportPath("../escape/watch-history.json")).toMatchObject({ ok: false, code: "invalid_path" });
    expect(validateLocalExportPath("/home/user/.kizuki/canon/export.json")).toMatchObject({
      ok: false,
      code: "vault_boundary_violation",
    });
    expect(validateLocalExportPath("/exports/takeout.zip")).toMatchObject({ ok: false, code: "invalid_path" });
    expect(validateLocalExportPath("bad\u0000path.json")).toMatchObject({ ok: false, code: "invalid_path" });
    expect(
      parseYouTubeWatchHistory("[]", {
        ...CONSENT_OPTS,
        sourcePath: "/tmp/../etc/passwd",
      }).code,
    ).toBe("invalid_path");
  });

  test("enforces byte, depth, record, UTF-8, and prototype-pollution guards", () => {
    // Byte limit
    expect(parseYouTubeWatchHistory("[]", { ...CONSENT_OPTS, maxBytes: 1 }).code).toBe("byte_limit");

    // Depth limit
    const deep = "[".repeat(70) + "]".repeat(70);
    expect(parseYouTubeWatchHistory(deep, CONSENT_OPTS).code).toBe("depth_limit");

    // Record limit
    const many = JSON.stringify([
      { title: "Watched One", time: "2026-06-10T10:00:00Z" },
      { title: "Watched Two", time: "2026-06-10T10:01:00Z" },
    ]);
    expect(parseYouTubeWatchHistory(many, { ...CONSENT_OPTS, maxRecords: 1 }).code).toBe("record_limit");

    // Malformed JSON never echoes private text
    const bad = '{"timelineObjects": "PRIVATE_SENTINEL_999"';
    const badRes = parseGoogleMapsTimeline(bad, CONSENT_OPTS);
    expect(badRes.code).toBe("invalid_json");
    expect(badRes.reason).not.toContain("PRIVATE_SENTINEL_999");

    // Lone surrogate rejected
    const loneSurrogate = '[{"title":"bad\\uD800","time":"2026-06-10T10:00:00Z"}]';
    expect(parseYouTubeWatchHistory(loneSurrogate, CONSENT_OPTS).code).toBe("invalid_input");

    // Prototype pollution payloads rejected at root and nested levels
    const protoRoot = '{"__proto__":{"polluted":true},"timelineObjects":[]}';
    expect(parseGoogleMapsTimeline(protoRoot, CONSENT_OPTS).code).toBe("prototype_pollution");

    const protoNested =
      '[{"title":"Watched X","time":"2026-06-10T10:00:00Z","subtitles":[{"name":"Chan","constructor":{"prototype":{"pwn":1}}}]}]';
    expect(parseYouTubeWatchHistory(protoNested, CONSENT_OPTS).code).toBe("prototype_pollution");

    const protoDirect = '[{"title":"Watched Y","time":"2026-06-10T10:00:00Z","prototype":{"a":1}}]';
    expect(parseYouTubeWatchHistory(protoDirect, CONSENT_OPTS).code).toBe("prototype_pollution");

    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    expect(({} as Record<string, unknown>)["pwn"]).toBeUndefined();
  });

  test("imports local files safely and refuses vault interiors and symlinks using a 0700 home tmpdir", async () => {
    await withPrivateHomeTempDir("google-takeout-", async (root) => {
      const mapsFile = path.join(root, "2026_APRIL.json");
      await writeFile(
        mapsFile,
        JSON.stringify({
          timelineObjects: [
            {
              placeVisit: {
                location: { name: "Local Library", latitudeE7: 407531823, longitudeE7: -739822534 },
                duration: { startTimestamp: "2026-04-10T09:00:00Z", endTimestamp: "2026-04-10T11:00:00Z" },
              },
            },
          ],
        }),
        "utf8",
      );

      const imported = await importGoogleMapsTimelineFile(mapsFile, CONSENT_OPTS);
      expect(imported.status).toBe("ok");
      expect(imported.events).toHaveLength(1);
      expect(imported.events[0]?.text).toContain("Local Library");

      // Symlink refused by O_NOFOLLOW
      const linkPath = path.join(root, "link.json");
      await symlink(mapsFile, linkPath);
      const fromLink = await importGoogleMapsTimelineFile(linkPath, CONSENT_OPTS);
      expect(fromLink.status).toBe("refused");
      expect(fromLink.code).toBe("read_error");

      // Vault interior refused by assertFileOutsideVault
      const vaultRoot = path.join(root, "vault-home");
      await mkdir(path.join(vaultRoot, ".kizuki"), { recursive: true, mode: 0o700 });
      const insideVault = path.join(vaultRoot, "watch-history.json");
      await writeFile(insideVault, "[]", "utf8");
      const fromVault = await importYouTubeWatchHistoryFile(insideVault, CONSENT_OPTS);
      expect(fromVault.status).toBe("refused");
      expect(fromVault.code).toBe("vault_boundary_violation");

      // Consent check happens before reading missing file
      const noConsent = await importYouTubeWatchHistoryFile(path.join(root, "does-not-exist.json"), {
        observedAt: OBSERVED_AT,
      });
      expect(noConsent.code).toBe("consent_required");
    });
  });

  test("source files contain zero network calls, dynamic code, or secret patterns", async () => {
    const dir = path.join(import.meta.dir, "..", "src", "import-google-takeout");
    for (const file of ["guard.ts", "maps-timeline.ts", "youtube-history.ts", "index.ts"]) {
      const fullPath = path.join(dir, file);
      const text = await readFile(fullPath, "utf8");
      expect(scanSourceText(fullPath, text)).toEqual([]);
      expect(scanSecretText(fullPath, text)).toEqual([]);
    }
  });
});
