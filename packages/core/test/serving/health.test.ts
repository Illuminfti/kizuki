import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { OWNER, getAgent, initAgents } from "../../src/agents";
import { openLedger } from "../../src/ledger/db";
import { acceptInBatch, createAcceptBatchContext } from "../../src/ledger/ledger";
import { readSqliteRuntime } from "../../src/ledger/runtime";
import { bindSourceEvent, setSourceGrant, sourceCaptureAdmission } from "../../src/ledger/source-grants";
import { extractionDoctor } from "../../src/serve/doctor-extraction";
import { advanceExtractCheckpoint } from "../../src/serve/extract-checkpoint";
import { EXTRACT_BACKLOG_CAP } from "../../src/serve/types";
import { serveHealth, type HealthV2Data } from "../../src/serving/health";
import type { ServeContext } from "../../src/serving/types";
import { servePropose } from "../../src/serving/propose";
import { validEvent } from "../fixtures";
import { serveFixture, storeEvent } from "./helpers";
import type { Fixture } from "./helpers";

function healthV2(ctx: ServeContext): HealthV2Data {
  return serveHealth(ctx, "kizuki.envelope/v2").data as unknown as HealthV2Data;
}

let fixture: Fixture;

beforeAll(async () => {
  fixture = await serveFixture();
});

afterAll(() => {
  fixture.dispose();
});

describe("serveHealth", () => {
  test("the counts describe the vault and the ledger behind it", () => {
    const data = serveHealth(fixture.owner()).data;
    expect(data?.principal).toEqual({
      kind: "owner",
      name: "owner",
      ceiling: "private",
      tools: [...OWNER.grant.tools],
    });
    expect(data?.pages).toEqual({
      total: 9,
      active: 8,
      labeled: 9,
      stamped: 9,
      servable: 6,
      held: 1,
      withheld: 0,
    });
    expect(data?.withheld_pages).toEqual([]);
    expect(data?.events).toBe(6);
    // Seven recorded page claims remain; the held page claim was purged.
    expect(data?.live_claims).toBe(7);
    // Nothing bound a retrieval port, so nothing is waiting on one.
    expect(data?.pending_retrieval_ops).toBe(0);
    expect(data?.derived?.search).not.toBeNull();
    expect(data?.derived?.graph).not.toBeNull();
    expect(data?.agents).toEqual({ total: 11, revoked: 1, quarantined: 0 });
    expect(data?.runtime).toEqual(readSqliteRuntime(fixture.db));
  });

  test("a filed claim shows up as one the writer can act on", async () => {
    await servePropose(fixture.agent("reader-private"), {
      kind: "claim",
      target: "facts:health-candidate",
      body: "The kettle counts as one claim.",
      subjects: ["person:ada"],
      provenance: [fixture.events["public"] as string],
    });
    expect(serveHealth(fixture.owner()).data?.live_claims).toBe(8);
  });

  test("an agent sees its own grant and its own servable count", () => {
    // A source listing requires an exact evidence binding, even in legacy mode.
    setSourceGrant(fixture.db, {
      source_key: fixture.sourceKey, expected_revision: 0, operation_id: "health-fixture-source",
      policy: { purposes: ["capture", "recall", "derive", "session", "correction", "export"],
        allowed_fields: ["text", "subjects", "attachments", "metadata"],
        retention: "persistent_owned_until_revoked", egress: "local_only", sensitivity_floor: "public" },
    });
    bindSourceEvent(fixture.db, fixture.events["public"]!, sourceCaptureAdmission(fixture.db, "fixture", fixture.sourceKey)!);
    expect(healthV2(fixture.owner()).backlog.extract_events).toBe(0);
    expect(healthV2(fixture.agent("reader-public")).backlog.extract_events).toBe(0);
    const data = serveHealth(fixture.agent("reader-public")).data;
    expect(data?.principal.kind).toBe("agent");
    expect(data?.principal.name).toBe("reader-public");
    expect(data?.principal.ceiling).toBe("public");
    expect(data?.pages.servable).toBeLessThan(7);
    // Vault-wide state is the owner's: an agent sees counts over its own view.
    for (const owned of ["agents", "runtime", "derived", "pending_retrieval_ops"]) expect(data).not.toHaveProperty(owned);
    expect(data?.pages).toEqual({ servable: data?.pages.servable ?? -1 });
    expect(data?.connections).toEqual([{ connector_id: "fixture", source_key: fixture.sourceKey }]);
    expect(data?.events).toBeLessThan(6);
    expect(data?.events).toBeGreaterThan(0);
  });

  test("connections report checkpoint counts, never error strings", () => {
    const connections = serveHealth(fixture.owner()).data?.connections ?? [];
    expect(connections).toHaveLength(1);
    expect(connections[0]?.connector_id).toBe("fixture");
    expect(connections[0]?.source_key).toBe(fixture.sourceKey);
    expect(connections[0]?.last_result).toEqual({
      stored: 6,
      duplicates: 0,
      errors: 0,
      proposals_created: 0,
      withdrawn: 0,
      retractions_filed: 0,
    });
  });

  test("the report carries no path, token or secret reference", () => {
    const data = serveHealth(fixture.owner()).data;
    const json = JSON.stringify(data);
    expect(json).not.toContain(fixture.vaultPath);
    expect(json).not.toContain("kzk_");
    expect(json).not.toContain("file:");
    expect(json).not.toContain("env:");
    expect(data?.runtime?.schema).toBe("kizuki.sqlite-runtime/v1");
    expect(JSON.stringify({ ...data, runtime: { ...data?.runtime, schema: undefined } })).not.toContain("/");
  });

  test("a corrupt grant still counts and is named once found", async () => {
    const live = await serveFixture();
    const agentId = getAgent(live.db, "search-only")?.agent_id;
    if (agentId === undefined) throw new Error("search-only fixture is missing");
    live.db
      .query("UPDATE agent_grants SET tools = ? WHERE agent_id = ?")
      .run('["not-a-tool"]', agentId);

    expect(serveHealth(live.owner()).data?.agents).toEqual({
      total: 11,
      revoked: 1,
      quarantined: 1,
    });
    live.dispose();
  });

  test("a database without a claim store reports no claims", () => {
    const db = openLedger(":memory:");
    initAgents(db);
    const data = serveHealth({
      db,
      vaultPath: fixture.vaultPath,
      principal: OWNER,
    }).data;
    expect(data?.live_claims).toBe(0);
    expect(data?.derived).toEqual({ search: null, graph: null });
    expect(data?.connections).toEqual([]);
    db.close();
  });

  test("v2 follows the extract cursor even with no extraction receipts or staged batches", async () => {
    const f = await serveFixture();
    try {
      const event = f.db.query<{ accepted_at: string; event_id: string }, [string]>(
        "SELECT accepted_at, event_id FROM events WHERE event_id = ?",
      ).get(f.events["public"]!)!;
      const reader = f.agent("reader-public");
      const advance = (id: string) => f.db.transaction(() =>
        advanceExtractCheckpoint(f.db, "extract", `${event.accepted_at}\t${id}`),
      ).immediate();

      // A purged predecessor can leave a cursor at the same instant, just before this event.
      advance("0".repeat(26));
      expect(healthV2(reader).backlog.extract_events).toBe(1);
      advance(event.event_id);
      expect(healthV2(reader).backlog.extract_events).toBe(0);
      const doctor = extractionDoctor(f.db, [], true);
      expect(doctor.last_extracted_at).not.toBeNull();
      const owner = healthV2(f.owner());
      expect(owner.backlog.extract_events).toBe(doctor.backlog_events);
      expect(owner.last_extracted_at).toBe(doctor.last_extracted_at);
      expect(healthV2(reader).last_extracted_at).toBeNull();
    } finally {
      f.dispose();
    }
  });

  test("v2 intersects extraction consent with the caller's readable events", async () => {
    const f = await serveFixture();
    try {
      setSourceGrant(f.db, {
        source_key: f.sourceKey, expected_revision: 0, operation_id: "health-extract",
        policy: {
          purposes: ["capture", "recall", "extract"],
          allowed_fields: ["text", "subjects", "attachments", "metadata"],
          retention: "persistent_owned_until_revoked", sensitivity_floor: "public",
          egress: { model_endpoint: "https://fixture.invalid/v1", model: "fixture", external_retention: "provider_managed" },
        },
      });
      const admission = sourceCaptureAdmission(f.db, "fixture", f.sourceKey)!;
      bindSourceEvent(f.db, f.events["public"]!, admission);
      const reader = f.agent("reader-public");
      const visible = healthV2(reader);
      expect(visible.backlog.extract_events).toBe(1);
      for (const name of ["personal", "private", "unhinted"]) {
        bindSourceEvent(f.db, f.events[name]!, admission);
      }
      expect(healthV2(reader)).toEqual(visible);
      expect(healthV2(f.owner()).backlog.extract_events).toBe(4);
      expect(healthV2(f.agent("reader-private")).backlog.extract_events).toBe(3);
      expect(healthV2(f.agent("subjected")).backlog.extract_events).toBe(2);
      expect(healthV2(f.agent("windowed")).backlog.extract_events).toBe(2);
      expect(healthV2(f.agent("typed")).backlog.extract_events).toBe(0);
      const selection = { source: { sourceKey: null, captureEventId: f.events["private"]! } };
      expect(healthV2({ ...reader, selection }).backlog.extract_events).toBe(0);
      expect(healthV2({ ...f.owner(), selection }).backlog.extract_events).toBe(1);
    } finally {
      f.dispose();
    }
  });

  test("hidden events consume neither the v2 backlog cap nor its degradation threshold", async () => {
    const f = await serveFixture();
    try {
      const { db } = f;
      db.transaction(() => {
        const batch = createAcceptBatchContext(db);
        const input = { ...validEvent(), sensitivity_hint: "private" as const };
        for (let i = 0; i < EXTRACT_BACKLOG_CAP; i++) {
          const result = acceptInBatch(db, { ...input, source_record_id: `health-${i}` }, batch);
          if (result.status !== "stored") throw new Error("failed to seed health backlog");
        }
      }).immediate();
      storeEvent(db, "after-cap", "2026-03-01T00:00:00Z", "after cap", "person:ada", "public");
      const owner = healthV2(f.owner());
      expect(owner.backlog.extract_events).toBe(EXTRACT_BACKLOG_CAP);
      expect(owner.counts.counts_capped).toBe(true);
      expect(owner.degraded).toContain("extraction_backlog_high");
      const reader = healthV2(f.agent("reader-public"));
      expect(reader.backlog.extract_events).toBe(2);
      expect(reader.counts.counts_capped).toBeUndefined();
      expect(reader.degraded).not.toContain("extraction_backlog_high");
      expect(reader.degraded).not.toContain("counts_capped");
    } finally {
      f.dispose();
    }
  }, 60_000);

  test("v2 system_health returns a redacted operational summary for scoped agents", () => {
    const envelope = serveHealth(fixture.agent("reader-personal"), "kizuki.envelope/v2");
    expect(envelope.schema).toBe("kizuki.envelope/v2");
    expect(envelope.canon).toEqual([]);
    expect(envelope.quoted).toEqual([]);
    const json = JSON.stringify(envelope.data);
    expect(json).not.toContain(fixture.vaultPath);
    expect(json).not.toContain("kzk_");
    expect(json).not.toContain("/");
    const data = envelope.data as unknown as import("../../src/serving/health").HealthV2Data;
    expect(data.vault_ready).toBe(true);
    expect(data.principal.kind).toBe("agent");
    expect(data.principal.ceiling).toBe("personal");
    expect(data.counts.events).toBeGreaterThanOrEqual(0);
    expect(data.counts.connections).toBeGreaterThanOrEqual(0);
    expect(data.vector_layer.mode).toBe("fts5");
    expect(data.memt.mode).toBe("unavailable");
  });
});
