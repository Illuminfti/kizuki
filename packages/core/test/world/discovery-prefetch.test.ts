import { describe, expect, test } from "bun:test";
import { OWNER, OWNER_AGENT_GRANT, addAgent, authenticate } from "../../src/agents";
import { openLedger } from "../../src/ledger/db";
import type { ServeContext } from "../../src/serving/types";
import { serveWorldView } from "../../src/serving/world-view";
import { collectReadFrames } from "../../src/world/pipeline/frame";
import { worldSeed } from "../helpers/world-seed";

function findConcepts(ctx: ServeContext, label: string, cursor?: string) {
  const { data } = serveWorldView(ctx, {
    operation: "find_concepts",
    label,
    ...(cursor === undefined ? {} : { cursor }),
    valid: { kind: "all" },
    knownAt: { kind: "current" },
  });
  if (!("result" in data) || data.result.status === "unavailable") {
    throw new Error("find_concepts unavailable");
  }
  return data.result.data as unknown as {
    matches: { ref: { token: string }; labels: string[] }[];
    cursor: string | null;
    coverage: { status: string; gaps: string[] };
  };
}

describe("world discovery batching and pure parse cache safety", () => {
  test("batched discovery returns complete sorted matches and immediately rejects tampered admissions or semantics", async () => {
    const db = openLedger(":memory:");
    try {
      const first = await worldSeed(db, {
        kind: "concept",
        subject: "concept:alpha",
        label: "Alpha Architecture",
        discover: false,
      });
      const second = await worldSeed(db, {
        kind: "concept",
        subject: "concept:beta",
        label: "Beta Architecture",
        sourceKey: first.sourceKey,
        discover: false,
      });
      await worldSeed(db, {
        kind: "concept",
        subject: "concept:gamma",
        label: "Gamma Design",
        sourceKey: first.sourceKey,
        discover: false,
      });

      const ctx: ServeContext = { db, vaultPath: "/tmp/world-prefetch", principal: OWNER };
      const all = findConcepts(ctx, "");
      expect(all.matches.map((m) => m.labels[0])).toEqual([
        "Alpha Architecture",
        "Beta Architecture",
        "Gamma Design",
      ]);

      const filtered = findConcepts(ctx, "architecture");
      expect(filtered.matches.map((m) => m.labels[0])).toEqual([
        "Alpha Architecture",
        "Beta Architecture",
      ]);

      // Warm owner pure-parse cache must immediately miss if SQL tampers with admission JSON.
      db.query(
        "UPDATE claim_v2_support SET admission = json_set(admission, '$.semantic.polarity', 'negative') WHERE claim_id = ?",
      ).run(second.claims[0]!);
      const afterTamper = findConcepts(ctx, "architecture");
      expect(afterTamper.matches.map((m) => m.labels[0])).toEqual(["Alpha Architecture"]);
    } finally {
      db.close();
    }
  });

  test("scoped agent discovery preserves strict non-interference for matches and work counters", async () => {
    const db = openLedger(":memory:");
    try {
      const visible = await worldSeed(db, {
        kind: "concept",
        subject: "concept:public-a",
        label: "Shared Pattern A",
        floor: "public",
        discover: false,
      });
      await worldSeed(db, {
        kind: "concept",
        subject: "concept:public-b",
        label: "Shared Pattern B",
        floor: "public",
        sourceKey: visible.sourceKey,
        discover: false,
      });

      const agent = addAgent(db, "scoped-reader", {
        ...OWNER_AGENT_GRANT,
        ceiling: "public",
        subjects: ["concept:public-a", "concept:public-b"],
      });
      const principal = authenticate(db, agent.token)!;
      const ctx: ServeContext = { db, vaultPath: "/tmp/world-ni", principal };

      const before = collectReadFrames(() => findConcepts(ctx, "Shared"));
      expect(before.result.matches.map((m) => m.labels[0])).toEqual([
        "Shared Pattern A",
        "Shared Pattern B",
      ]);

      // Add multiple private concepts that this scoped reader cannot see.
      for (let i = 0; i < 6; i++) {
        await worldSeed(db, {
          kind: "concept",
          subject: `concept:hidden-${i}`,
          label: `Shared Hidden ${i}`,
          floor: "private",
          discover: false,
        });
      }

      const after = collectReadFrames(() => findConcepts(ctx, "Shared"));
      expect(after.result.matches).toEqual(before.result.matches);
      expect(after.frames.map((f) => f.stats)).toEqual(before.frames.map((f) => f.stats));
    } finally {
      db.close();
    }
  });
});
