import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { TOOLS, accept, listAudit, revokeAgent, setGrant } from "@kizuki/core";
import { HISTORY_TREE_SCHEMA } from "@kizuki/core/internal";
import { MEMT_TOOL_NAMES } from "../src/memt";
import { ONTOLOGY_TOOL_NAMES } from "../src/ontology";
import { call, connectClient, envelopeOf, errorOf } from "./client";
import { mcpFixture } from "./helpers";
import type { McpFixture } from "./helpers";

setDefaultTimeout(60_000);

let fixture: McpFixture | null = null;
const open: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of open.splice(0)) await close();
  fixture?.dispose();
  fixture = null;
});

function seedChronologicalEvents(running: McpFixture): { ids: string[]; tailMarker: string } {
  const ids: string[] = [];
  const tailMarker = "TAIL-MARKER-9C4E-DRILLDOWN";
  for (let index = 0; index < 8; index += 1) {
    const hour = String(11 + index).padStart(2, "0");
    const isLast = index === 7;
    const text = isLast
      ? `Event ${index} summary prefix ${"x".repeat(220)} ${tailMarker}`
      : `Chronological milestone ${index} discussing keyboard accessibility and local custody.`;
    const result = accept(running.db, {
      schema: "kizuki.event/v1",
      connector_id: "fixture",
      source_record_id: `hist-mcp-${index}`,
      kind: "message",
      occurred_at: `2026-02-28T${hour}:00:00Z`,
      observed_at: "2026-03-01T00:00:00Z",
      text,
      subjects: [{ subject_id: "person:ada", role: "from" }],
      sensitivity_hint: index % 2 === 0 ? "public" : "personal",
      deleted: false,
      attachments: [],
      metadata: {},
    });
    if (result.status !== "stored") {
      throw new Error(`failed to seed event ${index}: ${result.status}`);
    }
    ids.push(result.event.event_id);
  }
  return { ids, tailMarker };
}

function forbiddenV2Keys(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(forbiddenV2Keys);
  if (value === null || typeof value !== "object") return [];
  const blocked = new Set([
    "event_id",
    "connector_id",
    "source_key",
    "page_id",
    "denied",
    "source_policy",
    "epoch",
  ]);
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => [
    ...(blocked.has(key) ? [key] : []),
    ...forbiddenV2Keys(child),
  ]);
}

describe("MCP timeline history tree (opt-in, zero new tools)", () => {
  test("does not add a new MCP tool and keeps tools/list within 38 KB", async () => {
    fixture = mcpFixture();
    const client = await connectClient(fixture.owner(), open);
    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name)).toEqual([
      ...TOOLS,
      ...MEMT_TOOL_NAMES,
      ...ONTOLOGY_TOOL_NAMES,
    ]);
    const totalBytes = Buffer.byteLength(JSON.stringify(listed), "utf8");
    expect(totalBytes).toBeLessThanOrEqual(38 * 1024);
  });

  test("owner navigates tree to leaf and recovers original text via integrity-checked timeline expansion", async () => {
    fixture = mcpFixture();
    const { ids, tailMarker } = seedChronologicalEvents(fixture);
    const client = await connectClient(fixture.owner(), open);
    await client.listTools();

    const rootCall = await call(client, "timeline", {
      day: "2026-02-28",
      view: "tree",
      budget_bytes: 1024,
    });
    expect(rootCall.isError ?? false).toBe(false);
    const rootEnv = envelopeOf(rootCall);
    const rootData = rootEnv["data"] as {
      schema: string;
      view: string;
      budget_bytes: number;
      used_bytes: number;
      text: string;
      root: string;
      coverage: { scanned: number; complete: boolean; truncated: boolean };
      node: {
        kind: string;
        count: number;
        right: { handle: string } | null;
        leaf: { event_id: string; integrity: string } | null;
      };
    };
    expect(rootData.schema).toBe(HISTORY_TREE_SCHEMA);
    expect(rootData.view).toBe("tree");
    expect(rootData.budget_bytes).toBe(1024);
    expect(rootData.used_bytes).toBe(Buffer.byteLength(rootData.text, "utf8"));
    expect(rootData.used_bytes).toBeLessThanOrEqual(1024);
    expect(rootData.coverage).toEqual({ scanned: 9, complete: true, truncated: false });
    expect(rootData.node.kind).toBe("internal");

    // Walk down the right (newest) branch to reach the newest leaf.
    let current = rootData.node;
    let steps = 0;
    while (current.kind === "internal" && current.right !== null) {
      const next = await call(client, "timeline", {
        day: "2026-02-28",
        view: "tree",
        node: current.right.handle,
        budget_bytes: 1024,
      });
      expect(next.isError ?? false).toBe(false);
      current = (envelopeOf(next)["data"] as typeof rootData).node;
      steps += 1;
      expect(steps).toBeLessThanOrEqual(8);
    }

    expect(current.kind).toBe("leaf");
    expect(current.leaf?.event_id).toBe(ids[ids.length - 1]);
    expect(current.leaf?.integrity).toMatch(/^[0-9a-f]{64}$/);

    // Drill down to full original text via existing integrity-checked expansion.
    const expanded = await call(client, "timeline", {
      event_id: current.leaf!.event_id,
      integrity: current.leaf!.integrity,
      offset: 0,
      span: 1000,
    });
    expect(expanded.isError ?? false).toBe(false);
    const expandedEnv = envelopeOf(expanded);
    const quoted = expandedEnv["quoted"] as { event_id: string; text: string; tainted: true }[];
    expect(quoted).toHaveLength(1);
    expect(quoted[0]?.event_id).toBe(ids[ids.length - 1]);
    expect(quoted[0]?.text).toContain(tailMarker);
    expect(quoted[0]?.tainted).toBe(true);
  });

  test("scoped v2 agent navigates with opaque eventVersion refs and never receives raw IDs", async () => {
    fixture = mcpFixture();
    const { tailMarker } = seedChronologicalEvents(fixture);
    const client = await connectClient(fixture.agent("reader-personal"), open);
    await client.listTools();

    const rootCall = await call(client, "timeline", {
      day: "2026-02-28",
      view: "tree",
      budget_bytes: 1024,
    });
    expect(rootCall.isError ?? false).toBe(false);
    const rootEnv = envelopeOf(rootCall);
    expect(rootEnv["schema"]).toBe("kizuki.envelope/v2");
    expect(forbiddenV2Keys(rootEnv)).toEqual([]);

    const rootData = rootEnv["data"] as {
      used_bytes: number;
      budget_bytes: number;
      text: string;
      node: {
        kind: string;
        right: { handle: string } | null;
        leaf: {
          eventVersion: { kind: "event_version"; token: string };
          integrity: string;
        } | null;
      };
    };
    expect(rootData.used_bytes).toBeLessThanOrEqual(1024);

    let current = rootData.node;
    while (current.kind === "internal" && current.right !== null) {
      const next = await call(client, "timeline", {
        day: "2026-02-28",
        view: "tree",
        node: current.right.handle,
        budget_bytes: 1024,
      });
      expect(next.isError ?? false).toBe(false);
      const nextEnv = envelopeOf(next);
      expect(forbiddenV2Keys(nextEnv)).toEqual([]);
      current = (nextEnv["data"] as typeof rootData).node;
    }

    expect(current.kind).toBe("leaf");
    expect(current.leaf?.eventVersion.kind).toBe("event_version");

    const expanded = await call(client, "timeline", {
      eventVersion: current.leaf!.eventVersion,
      integrity: current.leaf!.integrity,
      offset: 0,
      span: 1000,
    });
    expect(expanded.isError ?? false).toBe(false);
    const expandedEnv = envelopeOf(expanded);
    expect(forbiddenV2Keys(expandedEnv)).toEqual([]);
    const quoted = expandedEnv["quoted"] as { text: string; tainted: true }[];
    expect(quoted).toHaveLength(1);
    expect(quoted[0]?.text).toContain(tailMarker);
  });

  test("rejects cross-principal, tampered, stale, and ungranted calls fail-closed and audits them", async () => {
    fixture = mcpFixture();
    seedChronologicalEvents(fixture);
    const ownerClient = await connectClient(fixture.owner(), open);
    const agentClient = await connectClient(fixture.agent("reader-personal"), open);
    const searchOnlyClient = await connectClient(fixture.agent("search-only"), open);
    await ownerClient.listTools();
    await agentClient.listTools();

    // Ungranted tool stays refused.
    const ungranted = await call(searchOnlyClient, "timeline", { view: "tree" });
    expect(ungranted.isError).toBe(true);
    expect(errorOf(ungranted).error).toBe("tool_not_granted");

    // Cross-principal handle replay fails closed.
    const ownerRoot = envelopeOf(
      await call(ownerClient, "timeline", { day: "2026-02-28", view: "tree" }),
    );
    const ownerHandle = (ownerRoot["data"] as { root: string }).root;
    const crossPrincipal = await call(agentClient, "timeline", {
      day: "2026-02-28",
      view: "tree",
      node: ownerHandle,
    });
    expect(crossPrincipal.isError).toBe(true);
    expect(errorOf(crossPrincipal).error).toBe("not_found");

    // Malformed handle fails with invalid_arguments.
    const malformed = await call(agentClient, "timeline", {
      day: "2026-02-28",
      view: "tree",
      node: "not-a-valid-handle",
    });
    expect(malformed.isError).toBe(true);
    expect(errorOf(malformed).error).toBe("invalid_arguments");

    // Stale handle after grant narrowing fails closed.
    const agentRoot = envelopeOf(
      await call(agentClient, "timeline", { day: "2026-02-28", view: "tree" }),
    );
    const agentChild = (agentRoot["data"] as { node: { left: { handle: string } } }).node.left.handle;
    setGrant(fixture.db, "reader-personal", { ceiling: "public" });
    const afterNarrow = await call(agentClient, "timeline", {
      day: "2026-02-28",
      view: "tree",
      node: agentChild,
    });
    expect(afterNarrow.isError).toBe(true);
    expect(errorOf(afterNarrow).error).toBe("not_found");

    // Stale handle after revocation fails closed as unknown_agent.
    revokeAgent(fixture.db, "reader-personal");
    const afterRevoke = await call(agentClient, "timeline", {
      day: "2026-02-28",
      view: "tree",
      node: agentChild,
    });
    expect(afterRevoke.isError).toBe(true);
    expect(errorOf(afterRevoke).error).toBe("unknown_agent");

    const audited = listAudit(fixture.db, "reader-personal", { limit: 10 }).filter(
      (row) => row.tool === "timeline",
    );
    expect(audited.length).toBeGreaterThanOrEqual(4);
  });
});
