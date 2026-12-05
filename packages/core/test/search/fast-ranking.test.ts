import { describe, expect, test } from "bun:test";
import { registerConnection } from "../../src/ledger/connections";
import { setSourceGrant, sourceServingSql } from "../../src/ledger/source-grants";
import { indexDocument, indexEvent, removeSearchForPurge } from "../../src/search/indexer";
import { search, searchAuditCandidates, searchResult } from "../../src/search/query";
import { isCurrentVersion } from "../../src/search/versions";
import { searchDb, storedEvent } from "./helpers";

function insertRawSearchRow(
  db: ReturnType<typeof searchDb>,
  rowid: number,
  docId: string,
  scope: "canon" | "ledger",
  title: string,
  body: string,
  sensitivity: "public" | "personal" | "private",
  path = "",
): void {
  const args = [
    docId,
    scope,
    title,
    body,
    path,
    scope === "canon" ? "topic" : "message",
    sensitivity,
    scope === "canon" ? "clean" : "quoted",
    scope === "canon" ? "owner_authored" : "connector_evidence",
    scope === "ledger" ? "2026-03-01T00:00:00.000Z" : "",
    scope === "ledger" ? "bench" : "",
    "[]",
    "[]",
  ] as const;
  db.query(
    `INSERT INTO search_documents (
       rowid, doc_id, scope, title, body, path, page_type, sensitivity,
       taint, authority, occurred_at, connector_id, subjects, provenance
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(rowid, ...args);
  db.query(
    `INSERT INTO search_docs (
       rowid, doc_id, scope, title, body, path, page_type, sensitivity,
       taint, authority, occurred_at, connector_id, subjects, provenance
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(rowid, ...args);
}

describe("fast zero-IDF-leak FTS5 ranking", () => {
  test("hidden private documents never reorder visible hits or displace visible candidate slots", () => {
    const db = searchDb();
    try {
      insertRawSearchRow(db, 1, "page:vis-1", "canon", "Quarterly notes", "quartz quartz slate", "public", "notes/v1.md");
      insertRawSearchRow(db, 2, "page:vis-2", "canon", "Quarterly notes", "quartz slate slate", "public", "notes/v2.md");
      insertRawSearchRow(db, 3, "page:vis-3", "canon", "Quartz", "slate overview", "public", "notes/v3.md");

      const beforeResult = searchResult(db, "quartz slate", { ceiling: "public", limit: 10 });
      const beforeAudit = searchAuditCandidates(db, "quartz slate", { ceiling: "public", limit: 10 });
      expect(beforeResult.hits.map((h) => h.doc_id)).toEqual(["page:vis-3", "page:vis-2", "page:vis-1"]);

      // Flood with 2,500 hidden private rows containing both terms (exceeding tier caps).
      db.transaction(() => {
        for (let i = 0; i < 2_500; i += 1) {
          insertRawSearchRow(
            db,
            100 + i,
            `page:hidden-${i}`,
            "canon",
            i % 10 === 0 ? "Quartz Slate Secret" : "Private log",
            "quartz ".repeat(15) + "slate secret",
            "private",
            `private/h-${i}.md`,
          );
        }
      }).immediate();

      const afterResult = searchResult(db, "quartz slate", { ceiling: "public", limit: 10 });
      const afterAudit = searchAuditCandidates(db, "quartz slate", { ceiling: "public", limit: 10 });

      expect(afterResult).toEqual(beforeResult);
      expect(afterAudit).toEqual(beforeAudit);
    } finally {
      db.close();
    }
  });

  test("bounded candidate tiers preserve early title matches, canon matches, and drifted FTS rowids", () => {
    const db = searchDb();
    try {
      // Early title match at rowid 1, buried behind 2,000 newer body-only ledger rows.
      insertRawSearchRow(db, 1, "page:early-title", "canon", "Aurora Roadmap", "Overview of milestones.", "public", "notes/aurora.md");
      insertRawSearchRow(db, 2, "page:early-canon", "canon", "General Plan", "aurora aurora aurora milestones.", "public", "notes/plan.md");

      db.transaction(() => {
        for (let i = 0; i < 2_000; i += 1) {
          insertRawSearchRow(
            db,
            10 + i,
            `event:01${String(i).padStart(24, "0")}`,
            "ledger",
            "bench message",
            `Daily log ${i} mentioning aurora once in passing.`,
            "public",
          );
        }
      }).immediate();

      const hits = search(db, "aurora", { ceiling: "public", scope: "all", limit: 5 });
      expect(hits[0]?.doc_id).toBe("page:early-title");
      expect(hits.some((h) => h.doc_id === "page:early-canon")).toBe(true);

      // Simulate an FTS row whose rowid drifted past max(search_documents.rowid).
      db.query(
        `INSERT INTO search_docs (
           rowid, doc_id, scope, title, body, path, page_type, sensitivity,
           taint, authority, occurred_at, connector_id, subjects, provenance
         ) VALUES (?, 'page:drifted-canon', 'canon', 'Drifted Note', 'aurora drifted body',
           'notes/drifted.md', 'topic', 'public', 'clean', 'owner_authored', '', '', '[]', '[]')`,
      ).run(50_000);

      const canonOnly = searchAuditCandidates(db, "aurora", { ceiling: "public", scope: "canon", limit: 20 });
      expect(canonOnly.candidates.map((c) => c.doc_id)).toContain("page:drifted-canon");
    } finally {
      db.close();
    }
  });

  test("diacritic-folded and deep-body matches retain strictly negative rank", () => {
    const db = searchDb();
    try {
      indexDocument(db, {
        docId: "page:cafe",
        scope: "canon",
        title: "Morning spot",
        body: "The café opens early.",
        path: "notes/cafe.md",
        pageType: "fact",
        sensitivity: "public",
        taint: "clean",
        authority: "owner_authored",
        occurredAt: "",
        connectorId: "",
        subjects: [],
        provenance: [],
      });
      indexDocument(db, {
        docId: "page:deep",
        scope: "canon",
        title: "Long archive",
        body: `${"unrelated filler words here. ".repeat(400)}deepneedle token at the tail.`,
        path: "notes/deep.md",
        pageType: "fact",
        sensitivity: "public",
        taint: "clean",
        authority: "owner_authored",
        occurredAt: "",
        connectorId: "",
        subjects: [],
        provenance: [],
      });

      const cafeHits = searchResult(db, "cafe", { ceiling: "public" }).hits;
      expect(cafeHits).toHaveLength(1);
      expect(cafeHits[0]!.rank).toBeLessThan(0);

      const deepHits = searchResult(db, "deepneedle", { ceiling: "public" }).hits;
      expect(deepHits).toHaveLength(1);
      expect(deepHits[0]!.rank).toBeLessThan(0);
    } finally {
      db.close();
    }
  });

  test("search_documents scope indexes serve canon and ledger counts via covering indexes", () => {
    const db = searchDb();
    try {
      const canonPlan = db
        .query<{ detail: string }, []>(
          "EXPLAIN QUERY PLAN SELECT count(*) AS n FROM search_documents WHERE scope = 'canon'",
        )
        .all()
        .map((r) => r.detail)
        .join(" ");
      expect(canonPlan).toContain("COVERING INDEX");

      const ledgerPlan = db
        .query<{ detail: string }, []>(
          "EXPLAIN QUERY PLAN SELECT count(*) AS n FROM search_documents WHERE scope = 'ledger'",
        )
        .all()
        .map((r) => r.detail)
        .join(" ");
      expect(ledgerPlan).toContain("COVERING INDEX search_documents_scope_doc_idx");
    } finally {
      db.close();
    }
  });

  test("tombstone indexing and purge removal withdraw FTS rows cleanly via rowid", () => {
    const db = searchDb();
    try {
      const first = storedEvent(db, "rec-tomb", { text: "ephemeral alpha token" });
      const second = storedEvent(db, "rec-purge", { text: "ephemeral beta token" });
      indexEvent(db, first);
      indexEvent(db, second);
      expect(search(db, "ephemeral", { ceiling: "private" })).toHaveLength(2);

      const tombstone = storedEvent(db, "rec-tomb", { text: "", deleted: true });
      indexEvent(db, tombstone);
      expect(search(db, "alpha", { ceiling: "private" })).toEqual([]);
      expect(search(db, "beta", { ceiling: "private" })).toHaveLength(1);

      const removed = removeSearchForPurge(db, [second.event_id], []);
      expect(removed).toEqual([`event:${second.event_id}`]);
      expect(search(db, "beta", { ceiling: "private" })).toEqual([]);
      expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM search_docs").get()?.n).toBe(0);
    } finally {
      db.close();
    }
  });

  test("owner sourcePolicyServingSql fast-path matches full policy semantics and invalidates isCurrentVersion on grant updates", () => {
    const db = searchDb();
    try {
      const allowedKey = "01ARZ3NDEKTSV4RRFFQ69G5FA1";
      const restrictedKey = "01ARZ3NDEKTSV4RRFFQ69G5FA2";
      const partialKey = "01ARZ3NDEKTSV4RRFFQ69G5FA3";
      const basePolicy = {
        purposes: ["capture", "recall"],
        allowed_fields: ["text", "subjects", "attachments", "metadata"],
        retention: "persistent_owned_until_revoked",
        egress: "local_only",
        sensitivity_floor: "personal",
      } as const;

      registerConnection(db, "fixture", allowedKey);
      registerConnection(db, "fixture", restrictedKey);
      registerConnection(db, "fixture", partialKey);
      setSourceGrant(db, {
        source_key: allowedKey,
        expected_revision: 0,
        operation_id: "op-allow-1",
        policy: basePolicy,
      });
      setSourceGrant(db, {
        source_key: restrictedKey,
        expected_revision: 0,
        operation_id: "op-restrict-1",
        policy: { ...basePolicy, sensitivity_floor: "private" },
      });

      const evAllowed = storedEvent(db, "rec-allow", { text: "alpha beacon" });
      const evRestricted = storedEvent(db, "rec-restrict", { text: "alpha beacon" });
      const evUnbound = storedEvent(db, "rec-unbound", { text: "alpha beacon" });
      db.query("INSERT INTO source_event_bindings (event_id, source_key, grant_revision, policy_digest) VALUES (?, ?, 1, 'd')").run(evAllowed.event_id, allowedKey);
      db.query("INSERT INTO source_event_bindings (event_id, source_key, grant_revision, policy_digest) VALUES (?, ?, 1, 'd')").run(evRestricted.event_id, restrictedKey);
      indexEvent(db, evAllowed);
      indexEvent(db, evRestricted);
      indexEvent(db, evUnbound);

      // Owner fast-path skips json_each when all active eligible grants allow all fields.
      const ownerFast = sourceServingSql(db, { owner: true, purpose: "recall" }, 1);
      expect(ownerFast).not.toBeNull();
      expect(ownerFast!.sql).not.toContain("json_each");
      expect(ownerFast!.bindings).toEqual([allowedKey]);

      // Under ceiling=personal (1), evAllowed + evUnbound are admitted; evRestricted (floor=private) is excluded.
      const personalHits = searchAuditCandidates(db, "beacon", {
        scope: "ledger",
        ceiling: "personal",
        source: { owner: true, purpose: "recall" },
      }).candidates.map((c) => c.doc_id);
      expect(personalHits).toContain(`event:${evAllowed.event_id}`);
      expect(personalHits).toContain(`event:${evUnbound.event_id}`);
      expect(personalHits).not.toContain(`event:${evRestricted.event_id}`);

      // Scoped callers never use the owner fast-path (preserves noninterference SQL footprint).
      const scopedSql = sourceServingSql(db, { owner: false, purpose: "recall" }, 1);
      expect(scopedSql!.sql).toContain("json_each");

      // isCurrentVersion caches owner predicates but invalidates when a grant is updated.
      const v1 = storedEvent(db, "rec-ver", { text: "version one", sensitivity_hint: "personal" });
      const v2 = storedEvent(db, "rec-ver", { text: "version two", sensitivity_hint: "personal" });
      db.query("INSERT INTO source_event_bindings (event_id, source_key, grant_revision, policy_digest) VALUES (?, ?, 1, 'd')").run(v1.event_id, restrictedKey);
      db.query("INSERT INTO source_event_bindings (event_id, source_key, grant_revision, policy_digest) VALUES (?, ?, 1, 'd')").run(v2.event_id, restrictedKey);
      // With ceiling=personal, v2 is above ceiling (restrictedKey floor=private), so v1 is current.
      expect(isCurrentVersion(db, v1.event_id, { ceiling: 1, source: { owner: true, purpose: "recall" } })).toBe(true);
      // Lower restrictedKey floor to personal -> v2 becomes visible and supersedes v1!
      setSourceGrant(db, {
        source_key: restrictedKey,
        expected_revision: 1,
        operation_id: "op-restrict-2",
        policy: { ...basePolicy, sensitivity_floor: "personal" },
      });
      expect(isCurrentVersion(db, v1.event_id, { ceiling: 1, source: { owner: true, purpose: "recall" } })).toBe(false);

      // Partial allowed_fields grant falls back cleanly to per-field SQL.
      setSourceGrant(db, {
        source_key: partialKey,
        expected_revision: 0,
        operation_id: "op-partial-1",
        policy: { ...basePolicy, allowed_fields: ["text"] },
      });
      const fallbackSql = sourceServingSql(db, { owner: true, purpose: "recall" }, 1);
      expect(fallbackSql!.sql).toContain("json_each");
    } finally {
      db.close();
    }
  });
});
