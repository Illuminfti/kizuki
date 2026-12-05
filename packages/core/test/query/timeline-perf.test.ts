import { describe, expect, test } from "bun:test";
import { openLedger } from "../../src/ledger/db";
import { previewText, timeline, timelineAuditCandidates } from "../../src/query/timeline";
import { accept } from "../../src/ledger/ledger";
import { validEvent } from "../fixtures";

describe("timeline instant index and previewText fast path", () => {
  test("timeline queries use events_occurred_instant_idx without TEMP B-TREE and use covering events_deleted_idx", () => {
    const db = openLedger(":memory:");
    try {
      const sqls: string[] = [];
      const spy = new Proxy(db, {
        get(target, key) {
          if (key === "query") {
            return (sql: string) => {
              sqls.push(sql);
              return target.query(sql);
            };
          }
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });

      timeline(spy, {
        ceiling: "private",
        since: "2020-01-01T00:00:00.000Z",
        until: "5000-01-01T00:00:00.000Z",
        limit: 10,
      });
      timeline(spy, { ceiling: "private", day: "2026-03-01", limit: 50 });
      timeline(spy, {
        ceiling: "private",
        after: { occurred_at: "2026-03-01T00:00:00.123Z", event_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV" },
        limit: 20,
      });
      timelineAuditCandidates(spy, { since: "2020-01-01T00:00:00.000Z", until: "5000-01-01T00:00:00.000Z", limit: 10 });

      expect(sqls.length).toBe(4);
      for (const sql of sqls) {
        const plan = db
          .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`)
          .all()
          .map((row) => row.detail)
          .join("\n");
        expect(plan).toContain("events_occurred_instant_idx");
        expect(plan).toContain("events_deleted_idx");
        expect(plan).not.toContain("USE TEMP B-TREE FOR ORDER BY");
      }
    } finally {
      db.close();
    }
  });

  test("submillisecond since/until bounds and wide offsets stay exact with expression index", () => {
    const db = openLedger(":memory:");
    try {
      const add = (id: string, occurred_at: string) => {
        const res = accept(db, { ...validEvent(), source_record_id: id, occurred_at });
        if (res.status !== "stored") throw new Error("failed to store fixture event");
        return res.event.event_id;
      };
      const before = add("before", "2026-01-01T00:00:00.123456788Z");
      const exact = add("exact", "2026-01-01T01:00:00.123456789+01:00");
      const after = add("after", "2026-01-01T00:00:00.123456790Z");
      const leap = add("leap", "2026-06-30T23:59:60Z");

      expect(
        timeline(db, {
          ceiling: "private",
          since: "2026-01-01T00:00:00.123456789Z",
          until: "2026-01-01T00:00:00.123456790Z",
        }).map((e) => e.event_id),
      ).toEqual([exact]);

      expect(
        timeline(db, {
          ceiling: "private",
          since: "2026-01-01T00:00:00.000Z",
          until: "2026-07-01T00:00:00.000Z",
        }).map((e) => e.event_id),
      ).toEqual([before, exact, after, leap]);
    } finally {
      db.close();
    }
  });

  test("single-pass previewText matches legacy reference on whitespace, Unicode, emojis, and large bodies", () => {
    const reference = (text: string) =>
      Array.from(text.replace(/\s+/g, " ").trim())
        .slice(0, 160)
        .join("");

    const samples = [
      "",
      "   \t\n\r  ",
      "  alpha\n\tbeta   gamma  ",
      "a".repeat(159) + "   b",
      "a".repeat(159) + "   ",
      "a".repeat(159) + "\u{1F600}tail",
      "a".repeat(160) + "\u{1F600}",
      "\u00a0hello\u3000world\u2003test\ufeff",
      "  word ".repeat(30_000),
    ];

    for (const sample of samples) {
      expect(previewText(sample)).toBe(reference(sample));
    }
  });
});
