import { afterEach, describe, expect, test } from "bun:test";
import {
  ENVELOPE_SCHEMA,
  TOOLS,
  registerConnection,
  setSourceGrant,
  sourcePolicyEpoch,
  ulid,
} from "@kizuki/core";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { recordedPage } from "../../core/test/helpers/recorded-page";
import { CORRECT_INPUT, ENVELOPE_SHAPE, PACKET_INPUT, TIMELINE_INPUT } from "../src/schemas";
import { MEMT_TOOL_NAMES } from "../src/memt";
import { ONTOLOGY_TOOL_NAMES } from "../src/ontology";
import { call, connectClient, envelopeOf } from "./client";
import { mcpFixture } from "./helpers";
import type { McpFixture } from "./helpers";

let fixture: McpFixture | null = null;
const open: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of open.splice(0)) await close();
  fixture?.dispose();
  fixture = null;
});

function live(): McpFixture {
  fixture = mcpFixture();
  return fixture;
}

test("correct input accepts an exact opaque world claim selector", () => {
  const token = "A".repeat(42) + "A";
  expect(
    CORRECT_INPUT.parse({
      statement: "Use the updated literal.",
      target: { world_claim: { kind: "claim", token } },
    }),
  ).toEqual({
    statement: "Use the updated literal.",
    target: { world_claim: { kind: "claim", token } },
  });
  expect(() =>
    CORRECT_INPUT.parse({
      statement: "Use the updated literal.",
      target: { world_claim: { kind: "claim", token }, claim_id: "01J8T0Y8YAZP3GW8P6GQJ1A4KE" },
    }),
  ).toThrow();
});

/**
 * The SDK client builds an output validator from `tools/list` and applies it
 * to every later result, so a schema narrower than the envelope is a protocol
 * error the caller cannot work around. Listing first is what a real client
 * does; a test that skips it never builds the validator.
 */
async function listed(fix: McpFixture): Promise<Client> {
  const client = await connectClient(fix.owner(), open);
  await client.listTools();
  return client;
}

describe("the advertised output schema describes what the server sends", () => {
  test("a validating client accepts every canon-returning tool", async () => {
    const running = live();
    const client = await listed(running);

    for (const [name, args] of [
      ["search", { query: "kettle" }],
      ["get_page", { id: "person:ada" }],
      ["query_entities", { type: "person" }],
      ["context_packet", { query: "kettle" }],
      ["timeline", { day: "2026-02-28" }],
      ["graph_neighbors", { id: "person:ada" }],
      ["system_health", {}],
      [
        "world_view",
        {
          operation: "situation",
          situation: {
            kind: "object",
            token: Buffer.from(Uint8Array.from({ length: 32 }, () => 1)).toString("base64url"),
          },
          valid: { kind: "all" },
          knownAt: { kind: "current" },
        },
      ],
    ] as const) {
      const result = await call(client, name, args);
      expect(result.isError ?? false).toBe(false);
    }
  });

  test("the canon chunk schema carries the trust fields the engine emits", async () => {
    const running = live();
    const recorded = await recordedPage(
      running.db,
      running.vaultPath,
      "entities/schema-canon.md",
      {
        id: "person:schema-canon",
        title: "Schema canon",
        type: "person",
        status: "active",
        sensitivity: "public",
        taint: "clean",
        subjects: ["person:schema-canon"],
      },
      "Schema canon is a recorded note.",
    );
    const client = await connectClient(running.owner(), open);
    const tools = (await client.listTools()).tools;

    const advertised = tools.find((tool) => tool.name === "get_page");
    const canon = (
      advertised?.outputSchema as {
        properties?: {
          canon?: { items?: { anyOf?: { required?: string[]; properties?: object }[] } };
        };
      }
    ).properties?.canon?.items;
    expect(canon?.anyOf).toHaveLength(2);
    for (const arm of canon?.anyOf ?? []) {
      expect(arm.required).toContain("taint");
      expect(arm.required).toContain("authority");
    }
    const ownerCanon = canon?.anyOf?.find(arm => arm.required?.includes("page_id"));
    expect(ownerCanon).toBeDefined();
    expect(canon?.anyOf?.find(arm => arm.required?.includes("page"))).toBeDefined();

    const chunk = (
      envelopeOf(
        await call(client, "get_page", { id: "person:schema-canon" }),
      )["canon"] as Record<string, unknown>[]
    )[0];
    expect(chunk).toBeDefined();
    // Whatever the engine puts on a chunk is described; nothing is advertised
    // that the engine never sends.
    expect(Object.keys(chunk ?? {}).sort()).toEqual(
      [...(ownerCanon?.required ?? [])].sort(),
    );
    expect(chunk?.["page_id"]).toBe("person:schema-canon");
    expect(chunk?.["sources"]).toEqual(recorded.sourceIds);
    expect(chunk?.["authority"]).toBe(recorded.receipt.authority);
  });

  test("every tool advertises an output schema", async () => {
    const client = await connectClient(live().owner(), open);
    const tools = (await client.listTools()).tools;
    expect(tools.map((tool) => tool.name)).toEqual([...TOOLS, ...MEMT_TOOL_NAMES, ...ONTOLOGY_TOOL_NAMES]);
    for (const tool of tools) expect(tool.outputSchema).toBeDefined();
  });

  test("epoch-zero responses omit source_policy and still satisfy a listed client", async () => {
    const running = live();
    expect(sourcePolicyEpoch(running.db)).toBe(0);
    const result = await call(await listed(running), "get_page", {
      id: "person:ada",
    });
    expect(result.isError ?? false).toBe(false);
    const structured = envelopeOf(result);
    const text = JSON.parse(result.content[0]?.text ?? "{}") as Record<
      string,
      unknown
    >;
    expect(structured).not.toHaveProperty("source_policy");
    expect(text).not.toHaveProperty("source_policy");
    expect(structured["has_withheld"]).toBe(true);
    expect(text["has_withheld"]).toBe(true);
    expect(text).toEqual(structured);
  });

  test("a listed client accepts an ordinary source-policy envelope on both channels", async () => {
    const running = live();
    const source_key = ulid();
    registerConnection(running.db, "kizuki.fixture", source_key);
    setSourceGrant(running.db, {
      source_key,
      expected_revision: 0,
      operation_id: "schema-source-policy",
      policy: {
        purposes: ["capture"],
        allowed_fields: ["text"],
        retention: "persistent_owned_until_revoked",
        egress: "local_only",
        sensitivity_floor: "private",
      },
    });
    const epoch = sourcePolicyEpoch(running.db);
    expect(epoch).toBeGreaterThan(0);
    const policy = {
      mode: "enforced" as const,
      epoch,
      legacy_unbound: "owner_only" as const,
    };

    const result = await call(await listed(running), "get_page", {
      id: "person:ada",
    });
    expect(result.isError ?? false).toBe(false);
    const structured = envelopeOf(result);
    const text = JSON.parse(result.content[0]?.text ?? "{}") as Record<
      string,
      unknown
    >;
    expect(structured["source_policy"]).toEqual(policy);
    expect(text["source_policy"]).toEqual(policy);
    expect(structured["has_withheld"]).toBe(true);
    expect(text["has_withheld"]).toBe(true);
    expect(text).toEqual(structured);
  });

  test("negotiated tools advertise implemented contracts and retain the world exception", async () => {
    const client = await connectClient(live().owner(), open);
    const tools = (await client.listTools()).tools;
    expect(tools.map((tool) => tool.name)).toEqual([...TOOLS, ...MEMT_TOOL_NAMES, ...ONTOLOGY_TOOL_NAMES]);
    for (const tool of tools) {
      if (tool.name.startsWith("memt_") || tool.name.startsWith("ontology_")) continue;
      const advertised = tool.outputSchema as {
        required?: string[];
        properties?: { source_policy?: { required?: string[] }; schema?: { const?: string } };
        anyOf?: { required?: string[]; properties?: { schema?: { const?: string } } }[];
      };
      if(tool.name==="world_view") {
        expect(advertised.required?.slice().sort()).toEqual(["at","canon","data","principal","quoted","schema","tool"]);
        expect(Object.keys(advertised.properties??{}).sort()).toEqual(["at","canon","data","principal","quoted","schema","tool"]);
        continue;
      }
      expect(advertised.required?.slice().sort()).toEqual(
        ["at", "canon", "principal", "quoted", "schema", "tool"],
      );
      expect(Object.keys(advertised.properties ?? {}).sort()).toEqual([
        "at",
        "canon",
        "data",
        "denied",
        "has_withheld",
        "principal",
        "quoted",
        "redacted",
        "schema",
        "source_policy",
        "tool",
      ]);
      expect(advertised.anyOf?.map(arm => arm.properties?.schema?.const)).toEqual(["kizuki.envelope/v1", "kizuki.envelope/v2"]);
      expect(advertised.anyOf?.[0]?.required).toContain("denied");
      expect(advertised.anyOf?.[1]?.required).toContain("data");
      if (tool.name === "get_page") {
        expect(advertised.properties?.source_policy?.required?.slice().sort()).toEqual(
          ["epoch", "legacy_unbound", "mode"],
        );
      } else {
        // Discovery summarizes this owner-only object to bound tools/list.
        // Runtime validation still uses the complete negotiated grammar.
        expect(advertised.properties?.source_policy?.required).toBeUndefined();
      }
    }
  });

  test("the source_policy object rejects missing, extra, mistyped and invalid members", () => {
    const envelope = {
      schema: ENVELOPE_SCHEMA,
      tool: "search" as const,
      principal: "owner",
      at: "2026-02-28T10:00:00.000Z",
      canon: [],
      quoted: [],
      denied: [],
    };
    const policy = {
      mode: "enforced" as const,
      epoch: 1,
      legacy_unbound: "owner_only" as const,
    };
    expect(ENVELOPE_SHAPE.safeParse(envelope).success).toBe(true);
    expect(
      ENVELOPE_SHAPE.safeParse({ ...envelope, source_policy: policy }).success,
    ).toBe(true);
    expect(
      ENVELOPE_SHAPE.safeParse({ ...envelope, has_withheld: true }).success,
    ).toBe(true);
    expect(ENVELOPE_SHAPE.safeParse({ ...envelope, tool: undefined }).success).toBe(
      false,
    );
    expect(ENVELOPE_SHAPE.safeParse({ ...envelope, extra: true }).success).toBe(
      false,
    );
    expect(
      ENVELOPE_SHAPE.safeParse({ ...envelope, has_withheld: false }).success,
    ).toBe(false);

    const invalid = [
      {},
      { mode: "enforced", epoch: 1 },
      { mode: "enforced", legacy_unbound: "owner_only" },
      { epoch: 1, legacy_unbound: "owner_only" },
      { ...policy, extra: true },
      { ...policy, mode: "advisory" },
      { ...policy, epoch: 0 },
      { ...policy, epoch: -1 },
      { ...policy, epoch: 1.5 },
      { ...policy, epoch: "1" },
      { ...policy, mode: true },
      { ...policy, legacy_unbound: "anyone" },
      { ...policy, legacy_unbound: 1 },
      null,
      "enforced",
    ];
    for (const source_policy of invalid) {
      expect(
        ENVELOPE_SHAPE.safeParse({ ...envelope, source_policy }).success,
      ).toBe(false);
    }
  });
});

import { rebuildDerived } from '@kizuki/core/internal';
import { LABEL, SUBJECT, labelEvent, writeIdentity } from '../../core/test/serving/subject-label-fixture';

test('a listed validating MCP client accepts real written identity evidence on canonical and quoted results', async () => {
  const running = live(), written = await writeIdentity({ db: running.db, vault_path: running.vaultPath });
  rebuildDerived(running.db, running.vaultPath);
  const client = await listed(running);
  const entities = envelopeOf(await call(client, 'query_entities', { name: LABEL }));
  const canon = entities['canon'] as { subject_labels?: { subject: string; display_name: string | null }[] }[];
  expect(canon).toHaveLength(1);
  expect(canon[0]?.subject_labels?.[0]).toMatchObject({ subject: SUBJECT, display_name: LABEL });
  const search = await call(client, 'search', { query: 'orchard', scope: 'all' });
  expect(search.isError ?? false).toBe(false);
  const envelope = envelopeOf(search);
  expect((envelope['canon'] as typeof canon).some(chunk => chunk.subject_labels?.[0]?.display_name === LABEL)).toBe(true);
  expect((envelope['quoted'] as { event_id: string }[]).some(chunk => chunk.event_id === written.event)).toBe(false);
  const capture = envelopeOf(await call(client, 'search', { query: 'orchard', scope: 'ledger' }));
  const quoted = (capture['quoted'] as { event_id: string; subject_labels?: { display_name: string | null }[] }[]).find(chunk => chunk.event_id === written.event);
  expect(quoted?.subject_labels?.[0]?.display_name).toBe(LABEL);
  expect(JSON.parse(search.content[0]!.text)).toEqual(envelope);
});

test('identity output records are optional and closed at every evidence level', () => {
  const label = { subject: SUBJECT, display_name: LABEL, handles: ['@ada'], evidence: [{ claim_id: 'synthetic-claim', authority: 'connector_evidence', sources: ['synthetic-source'] }] };
  const chunk = { event_id: 'synthetic-event', connector_id: 'synthetic', kind: 'message', occurred_at: '2026-02-28T10:00:00Z', sensitivity: 'public', subjects: [SUBJECT], text: 'Synthetic body.', tainted: true };
  const envelope = { schema: ENVELOPE_SCHEMA, tool: 'search', principal: 'owner', at: '2026-02-28T10:00:00Z', canon: [], quoted: [chunk], denied: [] };
  const accepts = (subject_labels: unknown) => ENVELOPE_SHAPE.safeParse({ ...envelope, quoted: [{ ...chunk, subject_labels }] }).success;
  expect(ENVELOPE_SHAPE.safeParse(envelope).success).toBe(true);
  expect(accepts([label])).toBe(true);
  expect(accepts([{ ...label, display_name: '𐐀'.repeat(160) }])).toBe(true);
  for (const invalid of [
    [{ ...label, extra: true }], [{ ...label, display_name: 7 }], [{ ...label, handles: Array(5).fill('@ada') }],
    [{ ...label, evidence: [] }], [{ ...label, evidence: Array(33).fill(label.evidence[0]) }],
    [{ ...label, evidence: [{ ...label.evidence[0], authority: 'invented' }] }],
    [{ ...label, evidence: [{ ...label.evidence[0], sources: [] }] }],
    [{ ...label, evidence: [{ ...label.evidence[0], extra: true }] }],
    [{ subject: SUBJECT, display_name: LABEL, handles: [] }], Array(51).fill(label), null,
  ]) expect(accepts(invalid)).toBe(false);
});

test('listed MCP preserves quoted aggregate taint when a clean page gains a separately admitted quoted label', async () => {
  const running = live();
  await writeIdentity({ db: running.db, vault_path: running.vaultPath }, { eventId: labelEvent(running.db, SUBJECT, 'public', 'Orchard names Ada Example.'), taint: 'quoted', body: '> Orchard names Ada Example.' });
  const base = await recordedPage(running.db, running.vaultPath, 'facts/clean-label-base.md', { id: 'fact:clean-label-base', title: 'Clean human title', type: 'fact', status: 'active', sensitivity: 'public', taint: 'clean', subjects: [SUBJECT] }, 'Orchard base prose.');
  rebuildDerived(running.db, running.vaultPath);
  const result = await call(await listed(running), 'search', { query: 'orchard', scope: 'canon' });
  expect(result.isError ?? false).toBe(false);
  const chunk = (envelopeOf(result)['canon'] as { page_id: string; taint: string; authority: string; subject_labels?: unknown[] }[]).find(chunk => chunk.page_id === 'fact:clean-label-base')!;
  expect(chunk.taint).toBe('quoted'); expect(chunk.authority).toBe(base.receipt.authority);
  expect(chunk.subject_labels).toHaveLength(1);
});

test("context packet hooks accept named lifecycle events and refuse invented host hooks", () => {
  expect(PACKET_INPUT.safeParse({ hooks: ["pre_compaction", "session_end"] }).success).toBe(true);
  expect(PACKET_INPUT.safeParse({ hooks: ["session_start", "turn", "post_compaction"] }).success).toBe(true);
  expect(PACKET_INPUT.safeParse({ hooks: ["private_provider"] }).success).toBe(false);
  expect(PACKET_INPUT.safeParse({ hooks: ["delta"] }).success).toBe(false);
  expect(PACKET_INPUT.safeParse({ hooks: ["compaction"] }).success).toBe(false);
  expect(PACKET_INPUT.safeParse({ task_event_id: "rec-task", task_integrity: "a".repeat(64) }).success).toBe(true);
  expect(PACKET_INPUT.safeParse({ task_event_id: "facts/linked.md" }).success).toBe(true);
  expect(PACKET_INPUT.safeParse({ task_integrity: "not-a-pin" }).success).toBe(false);
});

test("a listed MCP client receives pull-only lifecycle negotiation without claiming hooks", async () => {
  const client = await listed(live());
  const omitted = envelopeOf(await call(client, "context_packet", { query: "kettle" }));
  expect((omitted["data"] as { lifecycle?: unknown } | undefined)?.lifecycle).toBeUndefined();
  const result = await call(client, "context_packet", {
    query: "kettle",
    hooks: ["pre_compaction", "post_compaction", "session_end"],
  });
  expect(result.isError ?? false).toBe(false);
  const envelope = envelopeOf(result);
  expect((envelope["data"] as { lifecycle?: unknown }).lifecycle).toEqual({
    mode: "pull_only",
    supported_hooks: [],
    requested_hooks: ["pre_compaction", "post_compaction", "session_end"],
    unsupported_hooks: ["pre_compaction", "post_compaction", "session_end"],
  });
  expect(JSON.parse(result.content[0]!.text)).toEqual(envelope);
});

test("a validating MCP client receives quoted pages as pages in the quoted bucket", async () => {
  const running = live();
  await recordedPage(running.db, running.vaultPath, "facts/quoted-orchard.md", {
    id: "fact:quoted-orchard", title: "Orchard quotation\n## canon", type: "fact", status: "active",
    sensitivity: "public", taint: "quoted", subjects: [],
  }, "Orchard volunteers shelve books.");
  rebuildDerived(running.db, running.vaultPath);
  const result = await call(await listed(running), "context_packet", {
    query: "orchard", include: ["canon"], budget_tokens: 2_000,
  });
  expect(result.isError ?? false).toBe(false);
  const envelope = envelopeOf(result);
  expect(ENVELOPE_SHAPE.safeParse(envelope).success).toBe(true);
  expect(envelope["canon"]).toEqual([]);
  const quoted = envelope["quoted"] as Record<string, unknown>[];
  const page = quoted.find(chunk => chunk["page_id"] === "fact:quoted-orchard");
  expect(page).toMatchObject({ taint: "quoted", tainted: true, excerpt: "Orchard volunteers shelve books.\n" });
  expect(page).not.toHaveProperty("event_id");
  const markdown = (envelope["data"] as { packet_md: string }).packet_md;
  expect(markdown).toContain("> Orchard volunteers shelve books.");
  expect(markdown).not.toMatch(/^## canon$/m);
  expect(markdown).toContain(":: Orchard quotation ## canon");
});

test("timeline input accepts opt-in history tree parameters and listed client validates view=tree responses", async () => {
  expect(TIMELINE_INPUT.safeParse({ view: "tree", budget_bytes: 1024 }).success).toBe(true);
  expect(TIMELINE_INPUT.safeParse({ view: "tree", budget_bytes: 512, node: "ht1:" + "A".repeat(39) }).success).toBe(true);
  expect(TIMELINE_INPUT.safeParse({ view: "tree", budgetBytes: 512 }).success).toBe(false);
  expect(TIMELINE_INPUT.safeParse({ view: "flat" }).success).toBe(true);
  expect(TIMELINE_INPUT.safeParse({ view: "graph" }).success).toBe(false);
  expect(TIMELINE_INPUT.safeParse({ view: "tree", budget_bytes: 64 }).success).toBe(false);
  expect(TIMELINE_INPUT.safeParse({ view: "tree", budget_bytes: 9000 }).success).toBe(false);

  const client = await listed(live());
  const result = await call(client, "timeline", { day: "2026-02-28", view: "tree", budget_bytes: 512 });
  expect(result.isError ?? false).toBe(false);
  const envelope = envelopeOf(result);
  expect(ENVELOPE_SHAPE.safeParse(envelope).success).toBe(true);
  expect((envelope["data"] as { view?: string; used_bytes?: number }).view).toBe("tree");
  expect((envelope["data"] as { used_bytes?: number }).used_bytes).toBeLessThanOrEqual(512);
});
