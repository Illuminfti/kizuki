import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { OWNER, setGrant } from "../../src/agents";
import { MAX_RETRIEVAL_LIMIT } from "../../src/contracts/retrieval";
import { rebuildDerived } from "../../src/derived";
import { stampDerived } from "../../src/derived-meta";
import { registerConnection } from "../../src/ledger/connections";
import { accept } from "../../src/ledger/ledger";
import { revokeSourceGrant, setSourceGrant } from "../../src/ledger/source-grants";
import { search, searchAuditCandidates } from "../../src/search/query";
import {
  createPageReadAccess,
  loadCanon,
  ownerDbStamp,
  pageDecision,
  trimServingCaches,
} from "../../src/serving/canon";
import { visibleCanonStamp, visibleIndexDegraded } from "../../src/serving/index-health";
import { serveGetPage } from "../../src/serving/page";
import { serveSearch } from "../../src/serving/search";
import type { SearchData } from "../../src/serving/search";
import { ServeError } from "../../src/serving/types";
import type { Envelope } from "../../src/serving/types";
import { ulid } from "../../src/util/ulid";
import { serializePage } from "../../src/vault/frontmatter";
import { validEvent } from "../fixtures";
import { recordedPage } from "../helpers/recorded-page";
import { serveFixture, storeEvent } from "./helpers";
import type { Fixture } from "./helpers";

let fixture: Fixture;

beforeAll(async () => {
  fixture = await serveFixture();
});

afterAll(() => {
  fixture.dispose();
});

function pageIds(envelope: Envelope<SearchData>): string[] {
  return envelope.canon.map((chunk) => chunk.page_id).sort();
}

function eventIds(envelope: Envelope<SearchData>): string[] {
  return envelope.quoted.map((chunk) => chunk.event_id).sort();
}

async function refusal(run: () => unknown): Promise<ServeError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof ServeError) return error;
    throw error;
  }
  throw new Error("expected a ServeError");
}

describe("serveSearch enforces the grant below the prompt layer", () => {
  test("the sensitivity ceiling decides which canon pages exist", async () => {
    const personal = (await serveSearch(fixture.agent("reader-personal"), {
      query: "kettle",
    }));
    expect(pageIds(personal)).not.toContain("fact:kettle");
    expect(personal.denied).toEqual([]);
    expect("has_withheld" in personal).toBe(false);

    const priv = (await serveSearch(fixture.agent("reader-private"), {
      query: "kettle",
    }));
    expect(pageIds(priv)).toContain("fact:kettle");
    // Unlabeled pages and pages with unavailable evidence cannot be read by
    // this principal, so they do not disclose a vault-wide health flag.
    expect(priv.data).toBeUndefined();
  });

  test("an unlabeled page is withheld from every principal, owner included", async () => {
    for (const ctx of [
      fixture.owner(),
      fixture.agent("reader-private"),
      fixture.agent("reader-public"),
    ]) {
      const envelope = (await serveSearch(ctx, { query: "kettle" }));
      expect(pageIds(envelope)).not.toContain("fact:unlabeled");
      expect(envelope.denied).not.toContainEqual({
        reason: "missing_sensitivity",
        count: 1,
      });
    }
  });

  test("held and archived pages are never served", async () => {
    const envelope = (await serveSearch(fixture.owner(), { query: "kettle" }));
    expect(pageIds(envelope)).not.toContain("fact:archived");
    expect(
      envelope.canon.some((chunk) => chunk.path === fixture.heldPath),
    ).toBe(false);
  });

  test("a withheld page leaks neither its id nor its title", async () => {
    const envelope = (await serveSearch(fixture.agent("reader-personal"), {
      query: "kettle",
    }));
    const json = JSON.stringify(envelope);
    expect(json).not.toContain("fact:kettle");
    expect(json).not.toContain("Kettle protocol");
    expect(envelope.denied).toEqual([]);
  });

  test("ledger hits arrive as quoted capture stamped tainted", async () => {
    const envelope = (await serveSearch(fixture.agent("reader-private"), {
      query: "kettle",
      scope: "ledger",
    }));
    expect(envelope.quoted.length).toBeGreaterThan(0);
    expect(envelope.quoted.every((chunk) => chunk.tainted === true)).toBe(true);
    expect(envelope.canon).toEqual([]);
    expect(eventIds(envelope)).toContain(fixture.events["public"] as string);
  });

  test("a tombstoned record is never quoted", async () => {
    const envelope = (await serveSearch(fixture.owner(), {
      query: "retracted",
      scope: "all",
    }));
    expect(eventIds(envelope)).not.toContain(
      fixture.events["tombstoned"] as string,
    );
  });

  test("an unhinted event is counted as missing_sensitivity", async () => {
    const envelope = (await serveSearch(fixture.agent("reader-private"), {
      query: "unhinted",
      scope: "ledger",
    }));
    expect(envelope.quoted).toEqual([]);
    expect(envelope.denied).toEqual([]);
    expect("has_withheld" in envelope).toBe(false);

    const owner = (await serveSearch(fixture.owner(), {
      query: "unhinted",
      scope: "ledger",
    }));
    expect(owner.has_withheld).toBe(true);
    expect(owner.denied).toEqual([
      { reason: "missing_sensitivity", count: 1 },
    ]);
  });

  test("a types-scoped grant sees only its own page type", async () => {
    const ctx = fixture.agent("typed");
    const envelope = (await serveSearch(ctx, { query: "kettle" }));
    expect(envelope.canon.every((chunk) => chunk.type === "person")).toBe(true);
    expect(
      (await refusal(async () => (await serveSearch(ctx, { query: "kettle", types: ["fact"] }))))
        .code,
    ).toBe("type_out_of_scope");
  });

  test("a subjects-scoped grant only sees pages about its subject", async () => {
    const envelope = (await serveSearch(fixture.agent("subjected"), {
      query: "kettle",
    }));
    expect(
      envelope.canon.every((chunk) => chunk.subjects.includes("person:ada")),
    ).toBe(true);
    expect(pageIds(envelope)).not.toContain("person:grace");
    expect(
      (await refusal(async () =>
        (await serveSearch(fixture.agent("subjected"), {
          query: "kettle",
          subjects: ["person:grace"],
        })),
      )).code,
    ).toBe("subject_out_of_scope");
  });

  test("the served window is the intersection of grant and request", async () => {
    const envelope = (await serveSearch(fixture.agent("windowed"), {
      query: "kettle",
      scope: "ledger",
    }));
    expect(eventIds(envelope)).toEqual(
      [
        fixture.events["personal"] as string,
        fixture.events["private"] as string,
      ].sort(),
    );
  });

  test("out-of-range arguments are refused before any read", async () => {
    const ctx = fixture.agent("reader-private");
    expect(
      (await refusal(async () => (await serveSearch(ctx, { query: "kettle", limit: 51 })))).code,
    ).toBe("invalid_arguments");
    expect(
      (await refusal(async () => (await serveSearch(ctx, { query: "k".repeat(513) })))).code,
    ).toBe("invalid_arguments");
  });

  test("a query with no usable token is an empty answer, not an error", async () => {
    const envelope = (await serveSearch(fixture.agent("reader-private"), {
      query: "***",
    }));
    expect(envelope.canon).toEqual([]);
    expect(envelope.quoted).toEqual([]);
    expect(envelope.denied).toEqual([]);
    expect(envelope.data).toEqual({ degraded: ["query-empty"] });
  });

  test("a degraded search index is named on the envelope", async () => {
    const isolated = await serveFixture();
    try {
      isolated.db.exec("DROP TABLE search_docs");
      stampDerived(isolated.db, {
        layer: "search",
        generation: "schema-v10",
        rebuilt_at: "2026-03-01T00:00:00.000Z",
        doc_count: 0,
        source_count: 0,
        skipped_count: 0,
        status: "degraded",
      });
      const envelope = (await serveSearch(isolated.owner(), { query: "kettle" }));
      expect(envelope.canon).toEqual([]);
      expect(envelope.quoted).toEqual([]);
      expect(envelope.data).toEqual({
        degraded: ["index-degraded"],
      });
    } finally {
      isolated.dispose();
    }
  });

  test("a page carrying capture is served as canon, stamped as capture", async () => {
    const envelope = (await serveSearch(fixture.agent("reader-public"), {
      query: "disregard",
    }));
    // The page is produced canon that quotes a record, so it stays in the
    // canon field; the stamp is what tells a reader the body holds capture.
    expect(pageIds(envelope)).toEqual(["fact:quoted"]);
    expect(envelope.canon[0]?.taint).toBe("quoted");
    expect(envelope.quoted).toEqual([]);

    const prose = (await serveSearch(fixture.agent("reader-public"), {
      query: "kettles",
    }));
    expect(pageIds(prose)).toEqual(["org:acme"]);
    expect(prose.canon[0]?.taint).toBe("clean");
  });

  test("a page with no taint stamp is served to nobody, the owner included", async () => {
    for (const ctx of [fixture.owner(), fixture.agent("reader-private")]) {
      const envelope = (await serveSearch(ctx, { query: "nobody stamped" }));
      expect(pageIds(envelope)).toEqual([]);
      expect(envelope.denied).toEqual([]);
    }
    // Named directly it is absent: the scan withheld it before serving.
    expect(serveGetPage(fixture.owner(), { id: "fact:untainted" }).denied).toEqual(
      [],
    );
    expect(serveGetPage(fixture.owner(), { id: "fact:untainted" }).canon).toEqual(
      [],
    );
  });

  test("a withheld match past the limit stays unnamed on the agent envelope", async () => {
    const isolated = await serveFixture();
    try {
      const source = isolated.events["public"] as string;
      const token = "zzzwalltoken";
      await recordedPage(
        isolated.db,
        isolated.vaultPath,
        "facts/zzza.md",
        {
          sources: [source],
          id: "fact:zzza",
          title: "Aaa zzzwalltoken",
          type: "fact",
          status: "active",
          sensitivity: "public",
          taint: "clean",
          subjects: ["person:ada"],
        },
        token,
      );
      await recordedPage(
        isolated.db,
        isolated.vaultPath,
        "facts/zzzb.md",
        {
          sources: [source],
          id: "fact:zzzb",
          title: "Bbb zzzwalltoken",
          type: "fact",
          status: "active",
          sensitivity: "private",
          taint: "clean",
          subjects: ["person:ada"],
        },
        token,
      );
      await recordedPage(
        isolated.db,
        isolated.vaultPath,
        "facts/zzzc.md",
        {
          sources: [source],
          id: "fact:zzzc",
          title: "Ccc zzzwalltoken",
          type: "fact",
          status: "active",
          sensitivity: "public",
          taint: "clean",
          subjects: ["person:ada"],
        },
        token,
      );
      rebuildDerived(isolated.db, isolated.vaultPath);

      const envelope = await serveSearch(isolated.agent("reader-public"), {
        query: token,
        limit: 1,
      });
      expect(pageIds(envelope)).toEqual(["fact:zzza"]);
      expect(envelope.denied).toEqual([]);
      expect("has_withheld" in envelope).toBe(false);
      expect(JSON.stringify(envelope)).not.toContain("fact:zzzb");
      expect(JSON.stringify(envelope)).not.toContain("Bbb zzzwalltoken");
    } finally {
      isolated.dispose();
    }
  });
});

const SOURCE_STARVE_TOKEN = "sourcewalltoken";
const CANON_STARVE_TOKEN = "canonwalltoken";
const MIXED_STARVE_TOKEN = "mixedwalltoken";

function recallPolicy(purposes: string[]) {
  return {
    purposes,
    allowed_fields: ["text", "subjects", "attachments", "metadata"],
    retention: "persistent_owned_until_revoked" as const,
    egress: "local_only" as const,
    sensitivity_floor: "public" as const,
  };
}

function grantSource(live: Fixture, sourceKey: string, operation: string, purposes: string[]) {
  registerConnection(live.db, "fixture", sourceKey);
  setSourceGrant(live.db, {
    source_key: sourceKey,
    expected_revision: 0,
    operation_id: operation,
    policy: recallPolicy(purposes),
  });
}

async function recordedStarvePage(
  live: Fixture,
  relPath: string,
  id: string,
  title: string,
  sourceId: string,
  token: string,
) {
  await recordedPage(
    live.db,
    live.vaultPath,
    relPath,
    {
      sources: [sourceId],
      id,
      title,
      type: "fact",
      status: "active",
      sensitivity: "public",
      taint: "clean",
      subjects: ["person:ada"],
    },
    token,
  );
}

function boundEvent(
  live: Fixture,
  sourceKey: string,
  sourceRecordId: string,
  occurredAt: string,
) {
  const result = accept(
    live.db,
    {
      ...validEvent(),
      source_record_id: sourceRecordId,
      occurred_at: occurredAt,
      text: SOURCE_STARVE_TOKEN,
      sensitivity_hint: "public",
    },
    { source: { source_key: sourceKey, expected_revision: 1 } },
  );
  if (result.status !== "stored") {
    throw new Error(`expected stored event, got ${result.status}`);
  }
  return result.event.event_id;
}

describe("serveSearch authorization starvation", () => {
  test("source-policy is not starved by more than 100 earlier denied ledger hits", async () => {
    const live = await serveFixture();
    try {
      const deniedKey = ulid();
      const allowedKey = ulid();
      grantSource(live, deniedKey, "grant-denied-source", ["capture"]);
      grantSource(live, allowedKey, "grant-allowed-source", [
        "capture",
        "recall",
        "session",
      ]);
      const denied: string[] = [];
      for (let index = 0; index < MAX_RETRIEVAL_LIMIT + 1; index += 1) {
        denied.push(
          boundEvent(
            live,
            deniedKey,
            `rec-denied-${index}`,
            `2026-02-28T${String(7 + Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}:00Z`,
          ),
        );
      }
      const allowed = boundEvent(
        live,
        allowedKey,
        "rec-allowed-later",
        "2026-02-28T16:00:00Z",
      );
      rebuildDerived(live.db, live.vaultPath);

      const prefix = searchAuditCandidates(live.db, SOURCE_STARVE_TOKEN, {
        scope: "ledger",
        limit: MAX_RETRIEVAL_LIMIT,
      });
      expect(prefix.candidates).toHaveLength(MAX_RETRIEVAL_LIMIT);
      expect(
        prefix.candidates.some((hit) => hit.doc_id === `event:${allowed}`),
      ).toBe(false);
      expect(
        search(live.db, SOURCE_STARVE_TOKEN, {
          ceiling: "private",
          scope: "ledger",
          limit: 1,
        })[0]?.doc_id,
      ).not.toBe(`event:${allowed}`);

      const ranked = searchAuditCandidates(live.db, SOURCE_STARVE_TOKEN, {
        scope: "ledger",
        limit: MAX_RETRIEVAL_LIMIT,
        source: { owner: false, purpose: "recall" },
      });
      expect(ranked.candidates.map((hit) => hit.doc_id)).toEqual([
        `event:${allowed}`,
      ]);

      const envelope = await serveSearch(live.agent("reader-private"), {
        query: SOURCE_STARVE_TOKEN,
        scope: "all",
        limit: 1,
      });
      expect(eventIds(envelope)).toEqual([allowed]);
      expect(envelope.canon).toEqual([]);
      expect(envelope.denied).toEqual([]);
      const rendered = JSON.stringify(envelope);
      expect(rendered).toContain(allowed);
      for (const id of denied) {
        expect(rendered).not.toContain(id);
      }
    } finally {
      live.dispose();
    }
  }, 20_000);

  test("source-policy is not starved by exactly 101 earlier denied canon pages", async () => {
    const live = await serveFixture();
    try {
      const deniedKey = ulid();
      const allowedKey = ulid();
      grantSource(live, deniedKey, "grant-denied-canon-source", ["capture", "derive"]);
      grantSource(live, allowedKey, "grant-allowed-canon-source", [
        "capture",
        "recall",
        "session",
        "derive",
      ]);
      const deniedEvent = boundEvent(
        live,
        deniedKey,
        "rec-denied-canon",
        "2026-02-28T07:00:00Z",
      );
      const allowedEvent = boundEvent(
        live,
        allowedKey,
        "rec-allowed-canon",
        "2026-02-28T16:00:00Z",
      );
      const denied: string[] = [];
      for (let index = 0; index < MAX_RETRIEVAL_LIMIT + 1; index += 1) {
        const label = String(index).padStart(3, "0");
        const id = `fact:canonstarve-${label}`;
        denied.push(id);
        await recordedStarvePage(
          live,
          `facts/canonstarve-${label}.md`,
          id,
          `${CANON_STARVE_TOKEN} ${CANON_STARVE_TOKEN} Aaa`,
          deniedEvent,
          CANON_STARVE_TOKEN,
        );
      }
      const allowedId = "fact:canonstarve-allowed";
      await recordedStarvePage(
        live,
        "facts/canonstarve-allowed.md",
        allowedId,
        `${CANON_STARVE_TOKEN} Zzz`,
        allowedEvent,
        CANON_STARVE_TOKEN,
      );
      rebuildDerived(live.db, live.vaultPath);

      const prefix = searchAuditCandidates(live.db, CANON_STARVE_TOKEN, {
        scope: "canon",
        limit: MAX_RETRIEVAL_LIMIT,
      });
      expect(prefix.candidates).toHaveLength(MAX_RETRIEVAL_LIMIT);
      expect(prefix.candidates.some((hit) => hit.doc_id === `page:${allowedId}`)).toBe(false);
      expect(
        search(live.db, CANON_STARVE_TOKEN, {
          ceiling: "private",
          scope: "canon",
          limit: 1,
        })[0]?.doc_id,
      ).not.toBe(`page:${allowedId}`);

      const ranked = searchAuditCandidates(live.db, CANON_STARVE_TOKEN, {
        scope: "canon",
        limit: MAX_RETRIEVAL_LIMIT,
        source: { owner: false, purpose: "recall" },
      });
      expect(ranked.candidates).toHaveLength(MAX_RETRIEVAL_LIMIT);
      expect(ranked.candidates.some((hit) => hit.doc_id === `page:${allowedId}`)).toBe(false);

      const continued = searchAuditCandidates(live.db, CANON_STARVE_TOKEN, {
        scope: "canon",
        limit: MAX_RETRIEVAL_LIMIT,
        offset: MAX_RETRIEVAL_LIMIT,
        source: { owner: false, purpose: "recall" },
      });
      expect(continued.candidates.some((hit) => hit.doc_id === `page:${allowedId}`)).toBe(true);

      const envelope = await serveSearch(live.agent("reader-private"), {
        query: CANON_STARVE_TOKEN,
        scope: "canon",
        limit: 1,
      });
      expect(pageIds(envelope)).toEqual([allowedId]);
      expect(envelope.quoted).toEqual([]);
      expect(envelope.denied).toEqual([]);
      expect("has_withheld" in envelope).toBe(false);
      const rendered = JSON.stringify(envelope);
      expect(rendered).toContain(allowedId);
      expect(rendered).not.toContain(deniedEvent);
      for (const id of denied) {
        expect(rendered).not.toContain(id);
      }

      const owner = await serveSearch(live.owner(), {
        query: CANON_STARVE_TOKEN,
        scope: "canon",
        limit: 1,
      });
      expect(pageIds(owner)).toEqual([allowedId]);
      expect(owner.has_withheld).toBe(true);
      expect(owner.denied).toEqual([{ reason: "held", count: MAX_RETRIEVAL_LIMIT + 1 }]);
      const ownerJson = JSON.stringify(owner);
      expect(ownerJson).not.toContain(deniedEvent);
      for (const id of denied) {
        expect(ownerJson).not.toContain(id);
      }
    } finally {
      live.dispose();
    }
  }, 120_000);

  test("mixed allowed and revoked live provenance never leaks even when FTS looks allowed", async () => {
    const live = await serveFixture();
    try {
      const allowedKey = ulid();
      const revokedKey = ulid();
      grantSource(live, allowedKey, "grant-mixed-allowed", [
        "capture",
        "recall",
        "session",
        "derive",
      ]);
      grantSource(live, revokedKey, "grant-mixed-revoked", [
        "capture",
        "recall",
        "session",
        "derive",
      ]);
      const allowedEvent = boundEvent(
        live,
        allowedKey,
        "rec-mixed-allowed",
        "2026-02-28T07:00:00Z",
      );
      const revokedEvent = boundEvent(
        live,
        revokedKey,
        "rec-mixed-revoked",
        "2026-02-28T08:00:00Z",
      );
      const mixedId = "fact:mixedwall-aaa";
      const allowedId = "fact:mixedwall-zzz";
      await recordedPage(
        live.db,
        live.vaultPath,
        "facts/mixedwall-aaa.md",
        {
          sources: [allowedEvent, revokedEvent],
          id: mixedId,
          title: `${MIXED_STARVE_TOKEN} ${MIXED_STARVE_TOKEN} Aaa`,
          type: "fact",
          status: "active",
          sensitivity: "public",
          taint: "clean",
          subjects: ["person:ada"],
        },
        MIXED_STARVE_TOKEN,
      );
      await recordedStarvePage(
        live,
        "facts/mixedwall-zzz.md",
        allowedId,
        `${MIXED_STARVE_TOKEN} Zzz`,
        allowedEvent,
        MIXED_STARVE_TOKEN,
      );
      rebuildDerived(live.db, live.vaultPath);
      revokeSourceGrant(live.db, {
        source_key: revokedKey,
        expected_revision: 1,
        operation_id: "revoke-mixed-source",
      });
      const mixedDoc = `page:${mixedId}`;
      const stale = JSON.stringify([allowedEvent]);
      const columns = `doc_id, scope, title, body, path, page_type, sensitivity,
       taint, authority, occurred_at, connector_id, subjects, provenance`;
      live.db.query("UPDATE search_documents SET provenance = ? WHERE doc_id = ?").run(stale, mixedDoc);
      live.db.query("DELETE FROM search_docs WHERE doc_id = ?").run(mixedDoc);
      live.db.query(
        `INSERT INTO search_docs (${columns}) SELECT ${columns} FROM search_documents WHERE doc_id = ?`,
      ).run(mixedDoc);

      const ranked = searchAuditCandidates(live.db, MIXED_STARVE_TOKEN, {
        scope: "canon",
        limit: MAX_RETRIEVAL_LIMIT,
        source: { owner: false, purpose: "recall" },
      });
      expect(ranked.candidates.some((hit) => hit.doc_id === mixedDoc)).toBe(true);

      for (const ctx of [live.agent("reader-private"), live.owner()]) {
        const envelope = await serveSearch(ctx, {
          query: MIXED_STARVE_TOKEN,
          scope: "all",
          limit: 2,
        });
        expect(pageIds(envelope)).toEqual([allowedId]);
        expect(envelope.quoted).toEqual([]);
        if (ctx.principal.kind === "agent") {
          expect(envelope.denied).toEqual([]);
          expect("has_withheld" in envelope).toBe(false);
        }
        const rendered = JSON.stringify(envelope);
        expect(rendered).toContain(allowedId);
        expect(rendered).not.toContain(mixedId);
        expect(rendered).not.toContain(revokedEvent);
      }
    } finally {
      live.dispose();
    }
  }, 20_000);
});

describe("serveSearch bounds captured text to an excerpt", () => {
  const TOKEN = "excerptboundtoken";

  async function withLongRecord(
    run: (live: Fixture, longId: string, shortId: string) => Promise<void>,
  ): Promise<void> {
    const live = await serveFixture();
    try {
      // 700 astral characters so a cut by UTF-16 unit would split a pair.
      const long = `${TOKEN} ${"\u{1F600}".repeat(700)}`;
      const longId = storeEvent(live.db, "rec-long", "2026-02-28T12:00:00Z", long, "person:ada", "public");
      const shortId = storeEvent(live.db, "rec-short", "2026-02-28T12:01:00Z", `${TOKEN} short`, "person:ada", "public");
      rebuildDerived(live.db, live.vaultPath);
      await run(live, longId, shortId);
    } finally {
      live.dispose();
    }
  }

  test("a long ledger record is cut to 600 characters and marked truncated", async () => {
    await withLongRecord(async (live, longId, shortId) => {
      const envelope = await serveSearch(live.owner(), { query: TOKEN, scope: "ledger" });
      const long = envelope.quoted.find((chunk) => chunk.event_id === longId);
      const short = envelope.quoted.find((chunk) => chunk.event_id === shortId);
      expect(Array.from(long?.text ?? "")).toHaveLength(600);
      expect(long?.text.startsWith(TOKEN)).toBe(true);
      expect(long?.truncated).toBe(true);
      expect(() => new TextEncoder().encode(long?.text ?? "")).not.toThrow();
      expect(long?.text).not.toContain("\uFFFD");
      expect(short?.text).toBe(`${TOKEN} short`);
      expect("truncated" in (short ?? {})).toBe(false);
    });
  });

  test("full_text returns the whole record and no truncation mark", async () => {
    await withLongRecord(async (live, longId) => {
      const envelope = await serveSearch(live.owner(), { query: TOKEN, scope: "ledger", full_text: true });
      const long = envelope.quoted.find((chunk) => chunk.event_id === longId);
      expect(Array.from(long?.text ?? "")).toHaveLength(TOKEN.length + 1 + 700);
      expect("truncated" in (long ?? {})).toBe(false);
    });
  });

  test("full_text must be a boolean", async () => {
    await withLongRecord(async (live) => {
      const error = await refusal(() =>
        serveSearch(live.owner(), { query: TOKEN, scope: "ledger", full_text: "yes" as unknown as boolean }),
      );
      expect(error.code).toBe("invalid_arguments");
    });
  });

  test("agent excerpts redact a token across the cut and full_text keeps redaction", async () => {
    const live = await serveFixture();
    try {
      setGrant(live.db, "reader-public", { deny_classes: [] });
      const token = `sk-${"Q".repeat(48)}`;
      const text = `${TOKEN} ${".".repeat(580 - TOKEN.length - 1)}${token}${".".repeat(200)}`;
      const id = storeEvent(live.db, "rec-secret-boundary", "2026-02-28T12:00:00Z", text, "person:ada", "public");
      rebuildDerived(live.db, live.vaultPath);

      for (const full_text of [false, true]) {
        const envelope = await serveSearch(live.agent("reader-public"), { query: TOKEN, scope: "ledger", full_text });
        const hit = envelope.quoted.find(chunk => chunk.event_id === id);
        expect(hit?.text).toContain("[redacted:api_token]");
        expect(hit?.text).not.toContain("sk-QQ");
        if (full_text) {
          expect(Array.from(hit?.text ?? "").length).toBeGreaterThan(600);
          expect("truncated" in (hit ?? {})).toBe(false);
        } else {
          expect(Array.from(hit?.text ?? "")).toHaveLength(600);
          expect(hit?.truncated).toBe(true);
        }
      }
      const owner = await serveSearch(live.owner(), { query: TOKEN, scope: "ledger", full_text: true });
      expect(owner.quoted.find(chunk => chunk.event_id === id)?.text).toBe(text);
    } finally {
      live.dispose();
    }
  });

  test("duplicate captured messages fold before limit so distinct hits are not crowded out", async () => {
    const live = await serveFixture();
    try {
      const storeCustom = (
        sourceRecordId: string,
        occurredAt: string,
        text: string,
        metadata: Record<string, unknown> = {},
        connectorId = "fixture",
      ) => {
        const res = accept(live.db, {
          schema: "kizuki.event/v1",
          connector_id: connectorId,
          source_record_id: sourceRecordId,
          kind: "message",
          occurred_at: occurredAt,
          observed_at: "2026-03-01T00:00:00Z",
          text,
          subjects: [{ subject_id: "person:ada", role: "from" }],
          sensitivity_hint: "public",
          deleted: false,
          attachments: [],
          metadata,
        });
        if (res.status !== "stored") throw new Error(`store failed: ${res.status}`);
        return res.event.event_id;
      };
      // Two copies of the same captured message across connectors (shared external_id + text_hash)
      const alpha1 = storeCustom("dup-alpha-1", "2026-03-02T10:00:00Z", "dedupprobe alpha common message", { external_id: "ext-msg-alpha" }, "fixture-a");
      const alpha2 = storeCustom("dup-alpha-2", "2026-03-02T10:00:00Z", "dedupprobe alpha common message", { external_id: "ext-msg-alpha" }, "fixture-b");
      // Two versions sharing metadata.message_id within a channel
      const gamma1 = storeCustom("dup-gamma-1", "2026-03-02T10:05:00Z", "dedupprobe gamma draft message", { message_id: "ext-msg-gamma", channel_id: "chan-1" });
      const gamma2 = storeCustom("dup-gamma-2", "2026-03-02T10:06:00Z", "dedupprobe gamma updated message", { message_id: "ext-msg-gamma", channel_id: "chan-1" });
      // A distinct message that would have been crowded out under limit=3 without folding
      const beta = storeCustom("distinct-beta", "2026-03-02T10:10:00Z", "dedupprobe beta distinct message");
      rebuildDerived(live.db, live.vaultPath);

      const res = await serveSearch(live.owner(), { query: "dedupprobe", scope: "ledger", limit: 3 });
      const ids = res.quoted.map((chunk) => chunk.event_id);
      expect(ids).toHaveLength(3);
      expect(ids.filter((id) => id === alpha1 || id === alpha2)).toHaveLength(1);
      expect(ids.filter((id) => id === gamma1 || id === gamma2)).toHaveLength(1);
      expect(ids).toContain(beta);

      // Distinct source_record_ids without a shared external message id must not collapse.
      const distinct1 = storeCustom("distinct-same-1", "2026-03-02T11:00:00Z", "nodupprobe identical body");
      const distinct2 = storeCustom("distinct-same-2", "2026-03-02T11:00:00Z", "nodupprobe identical body");
      rebuildDerived(live.db, live.vaultPath);
      const distinctRes = await serveSearch(live.owner(), { query: "nodupprobe", scope: "ledger", limit: 5 });
      expect(eventIds(distinctRes)).toEqual([distinct1, distinct2].sort());
    } finally {
      live.dispose();
    }
  });
});

describe("owner serving fast-path caches preserve freshness and exact decisions", () => {
  test("ownerDbStamp(db, true) invalidates immediately on uncommitted writes inside a transaction and never caches rolled-back state", async () => {
    const live = await serveFixture();
    try {
      const owner = live.owner();
      const before = ownerDbStamp(live.db, true);
      expect(before).not.toBeNull();
      // Warm caches outside tx first.
      const warmIdx = loadCanon(owner, { read_only: true });
      const kettlePath = warmIdx.byId.get("fact:kettle")!.relPath;
      expect(warmIdx.holds.has(kettlePath)).toBe(false);

      live.db.exec("BEGIN DEFERRED");
      try {
        expect(ownerDbStamp(live.db, false)).toBeNull();
        expect(ownerDbStamp(live.db, true)).toBe(before);

        live.db.exec("SAVEPOINT sp_hold");
        live.db.query("INSERT INTO canon_holds(page_path, proposal_id, reason, held_at) VALUES (?, ?, ?, ?)").run(
          kettlePath,
          "prop-tx-hold",
          "test_tx_hold",
          "2026-03-02T12:00:00Z",
        );
        const afterUncommitted = ownerDbStamp(live.db, true);
        expect(afterUncommitted).not.toBeNull();
        expect(afterUncommitted).not.toBe(before);

        // Uncommitted hold is visible immediately inside the transaction.
        const heldIdx = loadCanon(owner, { read_only: true });
        expect(heldIdx.holds.has(kettlePath)).toBe(true);
        const heldPage = heldIdx.byPath.get(kettlePath)!;
        expect(pageDecision(heldIdx, OWNER.grant, heldPage, createPageReadAccess(heldIdx, OWNER.grant)).allow).toBe(false);

        // Savepoint rollback must not serve the rolled-back uncommitted hold from any cache.
        live.db.exec("ROLLBACK TO sp_hold");
        live.db.exec("RELEASE sp_hold");
        const restoredIdx = loadCanon(owner, { read_only: true });
        expect(restoredIdx.holds.has(kettlePath)).toBe(false);
        const restoredPage = restoredIdx.byPath.get(kettlePath)!;
        expect(pageDecision(restoredIdx, OWNER.grant, restoredPage, createPageReadAccess(restoredIdx, OWNER.grant)).allow).toBe(true);
      } finally {
        live.db.exec("ROLLBACK");
      }
    } finally {
      live.dispose();
    }
  });

  test("warm cached loadCanon reflects file edits on disk and DB hold or receipt writes cleanly", async () => {
    const live = await serveFixture();
    try {
      trimServingCaches();
      const owner = live.owner();
      const source = live.events["public"] as string;
      const relPath = "facts/freshness-probe.md";
      await recordedPage(
        live.db,
        live.vaultPath,
        relPath,
        {
          sources: [source],
          id: "fact:freshness-probe",
          title: "Freshness initial",
          type: "fact",
          status: "active",
          sensitivity: "public",
          taint: "clean",
          subjects: ["person:ada"],
        },
        "Initial body wording",
      );

      // Warm both read-only and mutable loadCanon paths.
      const ro1 = loadCanon(owner, { read_only: true });
      const ro2 = loadCanon(owner, { read_only: true });
      expect(ro1.byPath.get(relPath)?.body.trim()).toBe("Initial body wording");
      expect(ro2.byPath.get(relPath)?.body.trim()).toBe("Initial body wording");

      // Mutating a default loadCanon copy must never poison read-only cached views.
      const mutable = loadCanon(owner);
      mutable.byPath.get(relPath)!.data["title"] = "mutated-by-caller";
      expect(loadCanon(owner, { read_only: true }).byPath.get(relPath)?.data["title"]).toBe("Freshness initial");
      expect(loadCanon(owner).byPath.get(relPath)?.data["title"]).toBe("Freshness initial");

      // Update through receipted writer -> DB receipt + file update immediately visible.
      await recordedPage(
        live.db,
        live.vaultPath,
        relPath,
        {
          sources: [source],
          id: "fact:freshness-probe",
          title: "Freshness rerecorded",
          type: "fact",
          status: "active",
          sensitivity: "public",
          taint: "clean",
          subjects: ["person:ada"],
        },
        "Rerecorded body wording",
      );
      const afterReceipt = loadCanon(owner, { read_only: true });
      expect(afterReceipt.byPath.get(relPath)?.body.trim()).toBe("Rerecorded body wording");
      expect(pageDecision(afterReceipt, OWNER.grant, afterReceipt.byPath.get(relPath)!).allow).toBe(true);

      // Edit file directly on disk (unrecorded edit -> new body seen, receipt hash mismatch rejects decision).
      writeFileSync(
        join(live.vaultPath, relPath),
        serializePage({
          data: {
            sources: [source],
            id: "fact:freshness-probe",
            title: "Freshness edited on disk",
            type: "fact",
            status: "active",
            sensitivity: "public",
            taint: "clean",
            subjects: ["person:ada"],
          },
          body: "Edited on disk wording\n",
        }),
        "utf8",
      );
      const afterDiskEdit = loadCanon(owner, { read_only: true });
      expect(afterDiskEdit.byPath.get(relPath)?.body.trim()).toBe("Edited on disk wording");
      expect(afterDiskEdit.byPath.get(relPath)?.data["title"]).toBe("Freshness edited on disk");
      expect(pageDecision(afterDiskEdit, OWNER.grant, afterDiskEdit.byPath.get(relPath)!).allow).toBe(false);

      // Insert a DB hold -> immediately visible on next warm loadCanon (both no-tx and in read tx).
      live.db.query("INSERT INTO canon_holds(page_path, proposal_id, reason, held_at) VALUES (?, ?, ?, ?)").run(
        relPath,
        "prop-fresh-hold",
        "test_fresh_hold",
        "2026-03-02T12:05:00Z",
      );
      expect(loadCanon(owner, { read_only: true }).holds.has(relPath)).toBe(true);
      live.db.exec("BEGIN DEFERRED");
      try {
        expect(loadCanon(owner, { read_only: true }).holds.has(relPath)).toBe(true);
      } finally {
        live.db.exec("ROLLBACK");
      }
    } finally {
      live.dispose();
    }
  });

  test("lazy owner CanonAuthorityResolver matches full resolver on admitted, denied, and unrecorded pages", async () => {
    const live = await serveFixture();
    try {
      const source = live.events["public"] as string;
      const admittedPath = "facts/lazy-admitted.md";
      const unrecordedPath = "facts/lazy-unrecorded.md";
      const deniedPath = "facts/lazy-denied.md";

      await recordedPage(
        live.db,
        live.vaultPath,
        admittedPath,
        {
          sources: [source],
          id: "fact:lazy-admitted",
          title: "Lazy Admitted",
          type: "fact",
          status: "active",
          sensitivity: "public",
          taint: "clean",
          subjects: ["person:ada"],
        },
        "Admitted body",
      );
      writeFileSync(
        join(live.vaultPath, unrecordedPath),
        serializePage({
          data: {
            sources: [source],
            id: "fact:lazy-unrecorded",
            title: "Lazy Unrecorded",
            type: "fact",
            status: "active",
            sensitivity: "public",
            taint: "clean",
            subjects: ["person:ada"],
          },
          body: "Unrecorded body\n",
        }),
        "utf8",
      );
      await recordedPage(
        live.db,
        live.vaultPath,
        deniedPath,
        {
          sources: [source],
          id: "fact:lazy-denied",
          title: "Lazy Denied",
          type: "fact",
          status: "active",
          sensitivity: "public",
          taint: "clean",
          subjects: ["person:ada"],
        },
        "Denied body",
      );
      live.db.query("INSERT INTO canon_holds(page_path, proposal_id, reason, held_at) VALUES (?, ?, ?, ?)").run(
        deniedPath,
        "prop-lazy-deny",
        "test_lazy_deny",
        "2026-03-02T12:10:00Z",
      );

      const owner = live.owner();
      const index = loadCanon(owner);
      const lazyAccess = createPageReadAccess(index, OWNER.grant);
      const prefetchedAccess = createPageReadAccess(index, OWNER.grant);
      prefetchedAccess.prefetchPaths?.([admittedPath, unrecordedPath, deniedPath]);

      for (const path of [admittedPath, unrecordedPath, deniedPath]) {
        const page = index.byPath.get(path)!;
        expect(page).toBeDefined();
        const direct = pageDecision(index, OWNER.grant, page);
        const lazy = pageDecision(index, OWNER.grant, page, lazyAccess);
        const batched = pageDecision(index, OWNER.grant, page, prefetchedAccess);
        expect(lazy).toEqual(direct);
        expect(batched).toEqual(direct);
      }
      expect(pageDecision(index, OWNER.grant, index.byPath.get(admittedPath)!, lazyAccess).allow).toBe(true);
      expect(pageDecision(index, OWNER.grant, index.byPath.get(unrecordedPath)!, lazyAccess)).toEqual({
        allow: false,
        reason: "held",
      });
      expect(pageDecision(index, OWNER.grant, index.byPath.get(deniedPath)!, lazyAccess)).toEqual({
        allow: false,
        reason: "held",
      });
    } finally {
      live.dispose();
    }
  });

  test("visibleIndexDegraded detects missing or corrupted FTS rows via search_docs_content and stays cache-safe in transactions", async () => {
    const live = await serveFixture();
    try {
      const owner = live.owner();
      const source = live.events["public"] as string;
      const probePath = "facts/fts-health-probe.md";
      await recordedPage(
        live.db,
        live.vaultPath,
        probePath,
        {
          sources: [source],
          id: "fact:fts-health-probe",
          title: "FTS Health Probe",
          type: "fact",
          status: "active",
          sensitivity: "public",
          taint: "clean",
          subjects: ["person:ada"],
        },
        "Healthy indexed body",
      );
      rebuildDerived(live.db, live.vaultPath);

      const idx = loadCanon(owner, { read_only: true });
      const probePage = idx.byPath.get(probePath)!;
      expect(visibleIndexDegraded(idx, OWNER.grant, "search", [probePage])).toBe(false);

      // Delete the single FTS row while keeping search_documents intact: must report degraded.
      live.db.query("DELETE FROM search_docs WHERE doc_id = ?").run("page:fact:fts-health-probe");
      expect(visibleIndexDegraded(idx, OWNER.grant, "search", [probePage])).toBe(true);

      // Re-index via rebuildDerived: clean again, including inside a read transaction.
      rebuildDerived(live.db, live.vaultPath);
      const freshIdx = loadCanon(owner, { read_only: true });
      const stamp = visibleCanonStamp(owner, OWNER.grant, freshIdx, true);
      expect(stamp).not.toBeNull();
      live.db.exec("BEGIN DEFERRED");
      try {
        const txStamp = visibleCanonStamp(owner, OWNER.grant, freshIdx, true);
        expect(txStamp).toBe(stamp);
        expect(visibleIndexDegraded(freshIdx, OWNER.grant, "search", [freshIdx.byPath.get(probePath)!])).toBe(false);
      } finally {
        live.db.exec("ROLLBACK");
      }
    } finally {
      live.dispose();
    }
  });
});
