import { Database } from "bun:sqlite";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { setGrant } from "@kizuki/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMemtEngine, defaultMemtRegistryPath } from "@kizuki/memt";
import type { MemtEngine, MemtSensitivity } from "@kizuki/memt";
import { createServer } from "../src/server";
import { call, errorOf } from "./client";
import type { ToolCallResult } from "./client";
import { mcpFixture } from "./helpers";
import type { McpFixture } from "./helpers";

setDefaultTimeout(60_000);

const HOUR = 3_600_000;

let fixture: McpFixture | null = null;
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
  fixture?.dispose();
  fixture = null;
});

/** Engrams fade within hours and have no grace period, so seeded engrams a few lived days old are fading. */
function liveWithEngine(): { running: McpFixture; engine: MemtEngine } {
  fixture = mcpFixture();
  const engine = createMemtEngine(fixture.vaultPath, {
    env: {},
    engramParams: { decayRate: 1, graceLivedHours: 0 },
  });
  cleanups.push(() => engine.close());
  return { running: fixture, engine };
}

async function connect(ctx: ReturnType<McpFixture["owner"]>, engine: MemtEngine): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createServer(ctx, { memtEngine: engine });
  const client = new Client({ name: "engram-test-client", version: "1.0.0" });
  await server.connect(serverSide);
  await client.connect(clientSide);
  await client.listTools();
  cleanups.unshift(async () => {
    await client.close();
    await server.close();
  });
  return client;
}

function ok(result: ToolCallResult): Record<string, unknown> {
  expect(result.isError).toBeUndefined();
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
}

function refusal(result: ToolCallResult): { error?: string; message?: string } {
  expect(result.isError).toBe(true);
  const payload = JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
  expect(Object.keys(payload).sort()).toEqual(["error", "message", "retry_after_seconds"]);
  return payload as { error?: string; message?: string };
}

async function engram(client: Client, fields: Record<string, unknown>): Promise<string> {
  const recorded = ok(await call(client, "memt_experience", { action: "record", ...fields }));
  return (recorded["experience"] as { id: string }).id;
}

/**
 * Records an engram 40 hours back in the shared "archive" scope, then marks
 * 30 later hours of that scope lived through one standing engram, so the
 * engram is old in lived time and, under the fast test dynamics, fading.
 */
function seedOld(
  engine: MemtEngine,
  fields: { condition: string; recommendation: string; outcome: "verified" | "observed"; sensitivity: MemtSensitivity; domain: string; citations?: string[] },
): string {
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR);
  const id = engine.experiences.recordExperience({
    scope_key: "archive",
    confidence: 0.9,
    now: hoursAgo(40).toISOString(),
    ...fields,
  }).experience.id;
  const tick = engine.experiences.recordExperience({
    domain: "clock",
    scope_key: "archive",
    sensitivity: "public",
    condition: "lived clock tick",
    recommendation: "keep the lived clock moving",
    now: hoursAgo(40).toISOString(),
  }).experience.id;
  for (let hours = 39; hours >= 10; hours -= 1) engine.experiences.setStanding(tick, true, hoursAgo(hours));
  return id;
}

type Trace = { strength: number; accessibility: number; state: string; use_count: number; standing: boolean; is_lesson: boolean };
type Link = { source_id: string; target_id: string; relation: string };
type Question = { id: string; engram_id: string; kind: string; status: string; surfaced_count: number; verdict?: string };

async function traceOf(client: Client, id: string): Promise<{ trace: Trace; links: Link[] }> {
  const read = ok(await call(client, "memt_experience", { action: "trace", id }));
  return { trace: read["trace"] as Trace, links: read["links"] as Link[] };
}

/** `PRAGMA data_version` moves on this connection whenever any other connection commits to the file. */
function watchCommits(path: string): { version(): number; close(): void } {
  const db = new Database(path, { readonly: true });
  return {
    version: () => db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version,
    close: () => db.close(),
  };
}

describe("engrams over memt_experience, memt_recall and context_packet", () => {
  test("an agent records, recalls, uses, links, consolidates and answers engrams end to end", async () => {
    const { running, engine } = liveWithEngine();
    const agent = await connect(running.agent("reader-personal"), engine);

    const a = await engram(agent, {
      domain: "kettle",
      scope_key: "brew",
      sensitivity: "personal",
      condition: "kettle whistles before the water boils",
      recommendation: "clear the kettle spout before brewing",
      outcome: "verified",
      confidence: 0.9,
    });
    const b = await engram(agent, {
      domain: "kettle",
      scope_key: "pour",
      sensitivity: "personal",
      condition: "kettle lid rattles while pouring",
      recommendation: "press the kettle lid down with a cloth",
      outcome: "observed",
      confidence: 0.8,
    });

    const recalled = ok(await call(agent, "memt_recall", { query: "kettle", limit: 10 }));
    expect(recalled["next"]).toBe(
      'Report the engram_id of each engram you actually acted on with memt_experience action "used"; being shown an engram is not a use.',
    );
    const items = recalled["items"] as { source: string; engram_id?: string; trace?: Trace }[];
    const hitA = items.find((item) => item.engram_id === a);
    expect(hitA?.source).toBe("experience");
    expect(hitA?.trace).toMatchObject({ use_count: 0, state: "active", standing: false, is_lesson: false });
    for (const item of items.filter((i) => i.source === "system2")) expect("trace" in item).toBe(false);

    const used = ok(await call(agent, "memt_experience", { action: "used", ids: [a, b] }));
    expect(used).toMatchObject({ reinforced: [a, b], already_this_session: [], unknown: [], links_formed: 1 });

    const afterUse = await traceOf(agent, a);
    expect(afterUse.trace.use_count).toBe(1);
    expect(afterUse.trace.accessibility).toBeGreaterThan(hitA!.trace!.accessibility);
    expect(afterUse.links).toContainEqual(
      expect.objectContaining({ relation: "co_activated", source_id: a < b ? a : b, target_id: a < b ? b : a }),
    );

    const again = ok(await call(agent, "memt_experience", { action: "used", ids: [a] }));
    expect(again).toMatchObject({ reinforced: [], already_this_session: [a], links_formed: 0 });
    expect((await traceOf(agent, a)).trace.use_count).toBe(1);
    const explicitSession = ok(await call(agent, "memt_experience", { action: "used", ids: [a], session: "next-task" }));
    expect(explicitSession["reinforced"]).toEqual([a]);
    expect((await traceOf(agent, a)).trace.use_count).toBe(2);

    const otherConnection = await connect(running.agent("reader-personal"), engine);
    const fromOther = ok(await call(otherConnection, "memt_experience", { action: "used", ids: [b] }));
    expect(fromOther["reinforced"]).toEqual([b]);

    const standing = ok(await call(agent, "memt_experience", { action: "standing", id: a, standing: true }));
    expect((standing["trace"] as Trace).standing).toBe(true);

    const linked = ok(await call(agent, "memt_experience", { action: "link", source: b, target: a, relation: "supports" }));
    expect(linked).toMatchObject({ created: true, link: { source_id: b, target_id: a, relation: "supports", formed_by: "link" } });
    expect((await traceOf(agent, a)).links.map((l) => l.relation).sort()).toEqual(["co_activated", "supports"]);

    const lessonSource = seedOld(engine, {
      condition: "grinder jams on oily beans",
      recommendation: "run rice through the grinder",
      outcome: "observed",
      sensitivity: "personal",
      domain: "grinder",
    });
    const facts = [
      ["filter paper tears when wet", "rinse the filter paper first", "filter"],
      ["scale drifts after moving it", "tare the scale on a level counter", "scale"],
      ["milk froth collapses quickly", "use cold whole milk", "milk"],
      ["timer beeps twice at the end", "ignore the second timer beep", "timer"],
    ].map(([condition, recommendation, domain]) =>
      seedOld(engine, { condition: condition!, recommendation: recommendation!, outcome: "verified", sensitivity: "personal", domain: domain! }),
    );

    let queued = 0;
    for (let pass = 0; pass < 4 && queued < 5; pass += 1) {
      const report = ok(await call(agent, "memt_experience", { action: "consolidate" }));
      expect(report["ceiling"]).toBe("personal");
      expect(Object.keys(report).sort()).toEqual(
        ["action", "ceiling", "examined", "links_formed", "purged", "questions_queued", "questions_retired", "schema"],
      );
      queued += report["questions_queued"] as number;
    }
    expect(queued).toBe(5);

    const listed = ok(await call(agent, "memt_experience", { action: "questions", limit: 20 }));
    expect(listed["surfaced"]).toBe(true);
    const questions = listed["questions"] as Question[];
    expect(questions).toHaveLength(5);
    for (const q of questions) expect(q.surfaced_count).toBe(1);
    const questionFor = (id: string): Question => questions.find((q) => q.engram_id === id)!;
    expect(questionFor(lessonSource).kind).toBe("lesson");

    const lesson = ok(await call(agent, "memt_experience", {
      action: "answer",
      id: questionFor(lessonSource).id,
      answer: "Descale the grinder burrs monthly with rice tablets",
    }));
    const lessonId = (lesson["lesson"] as { id: string }).id;
    expect((lesson["question"] as Question).status).toBe("answered");
    const lessonRecall = ok(await call(agent, "memt_recall", { query: "descale burrs", limit: 10 }));
    const lessonHit = (lessonRecall["items"] as { engram_id?: string; trace?: Trace }[]).find((i) => i.engram_id === lessonId);
    expect(lessonHit?.trace?.is_lesson).toBe(true);

    const [stillTrue, changed, gone, unsure] = facts as [string, string, string, string];
    const useBefore = (await traceOf(agent, stillTrue)).trace.use_count;
    const kept = ok(await call(agent, "memt_experience", { action: "answer", id: questionFor(stillTrue).id, verdict: "still_true" }));
    expect(kept).toMatchObject({ question: { status: "answered", verdict: "still_true" } });
    expect("superseded_id" in kept).toBe(false);
    expect((await traceOf(agent, stillTrue)).trace.use_count).toBe(useBefore + 1);

    const replaced = ok(await call(agent, "memt_experience", {
      action: "answer",
      id: questionFor(changed).id,
      verdict: "changed",
      recommendation: "tare the scale after every move",
    }));
    expect(replaced["superseded_id"]).toBe(changed);
    expect((replaced["replacement"] as { recommendation: string }).recommendation).toBe("tare the scale after every move");

    const retired = ok(await call(agent, "memt_experience", { action: "answer", id: questionFor(gone).id, verdict: "no_longer_true" }));
    expect(retired["superseded_id"]).toBe(gone);
    expect("replacement" in retired).toBe(false);

    const unsureAnswer = ok(await call(agent, "memt_experience", { action: "answer", id: questionFor(unsure).id, verdict: "unsure" }));
    expect(unsureAnswer).toMatchObject({ question: { status: "answered", verdict: "unsure" } });
    expect("superseded_id" in unsureAnswer).toBe(false);

    const twice = refusal(await call(agent, "memt_experience", { action: "answer", id: questionFor(unsure).id, verdict: "unsure" }));
    expect(twice.error).toBe("not_found");
    const closed = refusal(await call(agent, "memt_experience", { action: "answer", id: questionFor(stillTrue).id, verdict: "changed" }));
    expect(closed.error).toBe("not_found");

    const packet = ok(await call(agent, "context_packet", { purpose: "session", query: "kettle", budget_tokens: 2000 }));
    const packetMd = (packet["data"] as { result: { data: { packetMd: string } } }).result.data.packetMd;
    expect(packetMd).toContain("## Engrams (MemT-1.0)");
    expect(packetMd).not.toContain("## Procedural Memory");
    expect(packetMd).toContain("### Standing");
    expect(packetMd).toContain(JSON.stringify(a));
    expect(packetMd).toContain("### Lessons");
    expect(packetMd.match(/## Engrams/g)).toHaveLength(1);
  });

  test("every engram write fails closed without the write grant, while reads require search + context_packet", async () => {
    const { running, engine } = liveWithEngine();
    const owner = await connect(running.owner(), engine);
    const searchOnly = await connect(running.agent("search-only"), engine);
    const id = await engram(owner, {
      domain: "ops",
      sensitivity: "public",
      condition: "printer jams on thick paper",
      recommendation: "feed thick paper through the manual tray",
      outcome: "verified",
    });
    const other = await engram(owner, {
      domain: "ops",
      scope_key: "scanner",
      sensitivity: "public",
      condition: "scanner glass streaks",
      recommendation: "wipe the scanner glass with alcohol",
    });
    const before = (await traceOf(owner, id)).trace;

    // search-only lacks context_packet, so even read-only memt_experience actions must fail closed.
    for (const args of [
      { action: "trace", id },
      { action: "questions" },
      { action: "search", query: "printer" },
    ]) {
      const refused = refusal(await call(searchOnly, "memt_experience", args));
      expect(refused.error).toBe("tool_not_granted");
      expect(refused.message).toBe("tool not granted");
    }

    // Granting search + context_packet (without propose) opens read-only actions while keeping every write closed.
    setGrant(running.db, "search-only", { ceiling: "private", tools: ["search", "context_packet"] });
    const reader = await connect(running.agent("search-only"), engine);

    for (const args of [
      { action: "used", ids: [id] },
      { action: "standing", id, standing: true },
      { action: "answer", id: "q_any", verdict: "still_true" },
      { action: "link", source: id, target: other, relation: "supports" },
      { action: "consolidate" },
    ]) {
      const refused = refusal(await call(reader, "memt_experience", args));
      expect(refused.error).toBe("tool_not_granted");
      expect(refused.message).toBe("tool not granted");
    }
    const after = await traceOf(owner, id);
    expect(after.trace).toMatchObject({ use_count: before.use_count, standing: false });
    expect(after.links).toEqual([]);

    const read = ok(await call(reader, "memt_experience", { action: "trace", id }));
    expect((read["trace"] as Trace).use_count).toBe(0);
    const listed = ok(await call(reader, "memt_experience", { action: "questions" }));
    expect(listed).toMatchObject({ surfaced: false, questions: [] });
  });

  test("an engram above the caller's ceiling is indistinguishable from a missing one in every action", async () => {
    const { running, engine } = liveWithEngine();
    const owner = await connect(running.owner(), engine);
    const agent = await connect(running.agent("reader-personal"), engine);

    const visible = await engram(owner, {
      domain: "boiler",
      sensitivity: "personal",
      condition: "boiler display flickers",
      recommendation: "reseat the boiler display cable",
    });
    const hidden = await engram(owner, {
      domain: "boiler",
      sensitivity: "private",
      condition: "boiler pressure valve sticks",
      recommendation: "tap the boiler pressure valve gently",
    });
    const hiddenTwin = await engram(owner, {
      domain: "boiler",
      sensitivity: "private",
      condition: "boiler pressure valve leaks",
      recommendation: "tighten the boiler pressure valve nut",
    });
    const hiddenOld = seedOld(engine, {
      condition: "boiler flue whistles in wind",
      recommendation: "fit the boiler flue cowl",
      outcome: "verified",
      sensitivity: "private",
      domain: "flue",
    });
    const missing = "exp_does_not_exist";

    const usedHidden = ok(await call(agent, "memt_experience", { action: "used", ids: [hidden] }));
    const usedMissing = ok(await call(agent, "memt_experience", { action: "used", ids: [missing] }));
    expect(usedHidden).toEqual({ ...usedMissing, unknown: [hidden] });
    expect((await traceOf(owner, hidden)).trace.use_count).toBe(0);

    for (const action of [
      (id: string) => ({ action: "standing", id, standing: true }),
      (id: string) => ({ action: "trace", id }),
      (id: string) => ({ action: "verify", id }),
      (id: string) => ({ action: "link", source: visible, target: id, relation: "contradicts" }),
      (id: string) => ({ action: "link", source: id, target: visible, relation: "supports" }),
    ]) {
      const forHidden = refusal(await call(agent, "memt_experience", action(hidden)));
      const forMissing = refusal(await call(agent, "memt_experience", action(missing)));
      expect(forHidden).toEqual(forMissing);
      expect(forHidden).toMatchObject({ error: "not_found", message: "engram not found" });
    }
    expect((await traceOf(owner, hidden)).trace.standing).toBe(false);
    expect((await traceOf(owner, visible)).links).toEqual([]);

    const personalPass = ok(await call(agent, "memt_experience", { action: "consolidate" }));
    expect(personalPass["questions_queued"]).toBe(0);
    expect((await traceOf(owner, hidden)).links).toEqual([]);
    ok(await call(owner, "memt_experience", { action: "consolidate" }));
    expect((await traceOf(owner, hidden)).links).toContainEqual(
      expect.objectContaining({ relation: "co_activated", source_id: hidden < hiddenTwin ? hidden : hiddenTwin }),
    );

    ok(await call(owner, "memt_experience", { action: "link", source: visible, target: hidden, relation: "supports" }));
    expect((await traceOf(owner, visible)).links.map((l) => l.target_id)).toEqual([hidden]);
    expect((await traceOf(agent, visible)).links).toEqual([]);

    const ownerQuestions = ok(await call(owner, "memt_experience", { action: "questions", limit: 20 }));
    const hiddenQuestion = (ownerQuestions["questions"] as Question[]).find((q) => q.engram_id === hiddenOld)!;
    expect(hiddenQuestion.kind).toBe("fact");
    expect(ok(await call(agent, "memt_experience", { action: "questions", limit: 20 }))["questions"]).toEqual([]);
    const answerHidden = refusal(await call(agent, "memt_experience", { action: "answer", id: hiddenQuestion.id, verdict: "no_longer_true" }));
    const answerMissing = refusal(await call(agent, "memt_experience", { action: "answer", id: "q_missing", verdict: "no_longer_true" }));
    expect(answerHidden).toEqual(answerMissing);
    expect(answerHidden.error).toBe("not_found");

    const recalled = ok(await call(agent, "memt_recall", { query: "boiler", limit: 20 }));
    const ids = (recalled["items"] as { engram_id?: string; lit_by?: string[] }[]).flatMap((i) => [i.engram_id, ...(i.lit_by ?? [])]);
    expect(ids).toContain(visible);
    for (const id of [hidden, hiddenTwin, hiddenOld]) expect(ids).not.toContain(id);

    const packet = ok(await call(agent, "context_packet", { purpose: "session", query: "boiler", budget_tokens: 2000 }));
    const packetMd = (packet["data"] as { result: { data: { packetMd: string } } }).result.data.packetMd;
    expect(packetMd).toContain(JSON.stringify(visible));
    for (const id of [hidden, hiddenTwin, hiddenOld, hiddenQuestion.id]) expect(packetMd).not.toContain(id);
  });

  test("memt_recall and context_packet never write the registry, even while showing an open question", async () => {
    const { running, engine } = liveWithEngine();
    const owner = await connect(running.owner(), engine);
    const agent = await connect(running.agent("reader-personal"), engine);
    const a = await engram(owner, {
      domain: "kettle",
      sensitivity: "personal",
      condition: "kettle base light stays off",
      recommendation: "reseat the kettle on its base",
    });
    const b = await engram(owner, {
      domain: "kettle",
      scope_key: "cord",
      sensitivity: "personal",
      condition: "kettle cord frays near the plug",
      recommendation: "replace the kettle cord",
    });
    ok(await call(owner, "memt_experience", { action: "used", ids: [a, b] }));
    const old = seedOld(engine, {
      condition: "kettle limescale flakes",
      recommendation: "boil vinegar water in the kettle",
      outcome: "observed",
      sensitivity: "personal",
      domain: "limescale",
    });
    ok(await call(owner, "memt_experience", { action: "consolidate" }));

    const watcher = watchCommits(defaultMemtRegistryPath(running.vaultPath));
    cleanups.push(async () => watcher.close());
    const version = watcher.version();

    const recalled = ok(await call(agent, "memt_recall", { query: "kettle", limit: 10 }));
    expect((recalled["items"] as { engram_id?: string }[]).some((i) => i.engram_id === a)).toBe(true);
    const packet = ok(await call(agent, "context_packet", { purpose: "session", query: "kettle", budget_tokens: 2000 }));
    const packetMd = (packet["data"] as { result: { data: { packetMd: string } } }).result.data.packetMd;
    expect(packetMd).toContain("### Open question");
    expect(packetMd).toContain(JSON.stringify(old));
    ok(await call(agent, "context_packet", { purpose: "session", query: "kettle", budget_tokens: 2000 }));
    expect(watcher.version()).toBe(version);

    const shown = ok(await call(owner, "memt_experience", { action: "questions" }));
    expect((shown["questions"] as Question[]).map((q) => [q.engram_id, q.surfaced_count])).toEqual([[old, 1]]);
    expect(watcher.version()).not.toBe(version);
  });

  test("the tool list and annotations are unchanged and the input schema refuses unknown actions and malformed arguments", async () => {
    const { running, engine } = liveWithEngine();
    const owner = await connect(running.owner(), engine);
    const listed = await owner.listTools();
    const memt = listed.tools.filter((tool) => tool.name.startsWith("memt_"));
    expect(memt.map((tool) => [tool.name, tool.annotations?.readOnlyHint])).toEqual([
      ["memt_status", true],
      ["memt_recall", true],
      ["memt_experience", false],
      ["memt_snapshot", false],
    ]);
    const experience = memt.find((tool) => tool.name === "memt_experience")!;
    expect(experience.title).toBe("MemT engrams");
    const action = (experience.inputSchema as { properties: Record<string, { enum?: string[] }> }).properties["action"];
    expect(action?.enum).toEqual([
      "record", "search", "verify", "record_facet", "handoff", "undo_handoff", "progress",
      "used", "standing", "questions", "answer", "link", "consolidate", "trace",
    ]);

    for (const args of [
      { action: "forget", id: "exp_x" },
      { action: "used", ids: "exp_x" },
      { action: "used", ids: [""] },
      { action: "used", ids: ["exp_x"], session: "" },
      { action: "standing", id: "exp_x", standing: "yes" },
      { action: "answer", id: "q_x", verdict: "maybe" },
      { action: "answer", id: "q_x", answer: "short" },
      { action: "link", source: "exp_a", target: "exp_b", relation: "co_activated" },
      { action: "trace", id: "exp_x", depth: 2 },
    ]) {
      const result = await call(owner, "memt_experience", args);
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("Input validation error");
    }

    for (const [args, message] of [
      [{ action: "used" }, "invalid arguments: ids are required for used"],
      [{ action: "standing", id: "exp_x" }, "engram not found"],
      [{ action: "trace" }, "invalid arguments: id is required for trace"],
      [{ action: "answer", verdict: "unsure" }, "invalid arguments: id is required for answer"],
      [{ action: "link", source: "exp_a", target: "exp_b" }, "invalid arguments: relation"],
    ] as const) {
      expect(refusal(await call(owner, "memt_experience", args)).message).toBe(message);
    }
    const id = await engram(owner, { domain: "ops", sensitivity: "public", condition: "fan hums", recommendation: "oil the fan" });
    expect(refusal(await call(owner, "memt_experience", { action: "standing", id })).message).toBe(
      "invalid arguments: standing is required for standing",
    );
    expect(refusal(await call(owner, "memt_experience", { action: "link", source: id, target: id, relation: "supports" })).message).toBe(
      "invalid arguments: source and target must differ",
    );
  });

  test("consolidate runs purge catch-up from event_purges, cascades to lessons, and scopes the reported purged count to the caller's ceiling", async () => {
    const { running, engine } = liveWithEngine();
    const owner = await connect(running.owner(), engine);
    const agent = await connect(running.agent("reader-personal"), engine);

    engine.experiences.recordExperience({
      domain: "kettle",
      scope_key: "personal",
      sensitivity: "personal",
      condition: "cited personal engram for purge",
      recommendation: "should vanish after consolidate",
      outcome: "verified",
      citations: ["event:ev_purged_personal"],
      confidence: 0.9,
    });
    const privateCited = engine.experiences.recordExperience({
      domain: "kettle",
      scope_key: "secret",
      sensitivity: "private",
      condition: "cited private engram for purge",
      recommendation: "must vanish physically without leaking count to personal agent",
      outcome: "verified",
      citations: ["event:ev_purged_private"],
      confidence: 0.9,
    });

    // Distill from a live source, then withdraw that exact evidence.
    const lessonSrcId = seedOld(engine, {
      domain: "kettle",
      sensitivity: "personal",
      condition: "source engram slated for lesson cascade purge",
      recommendation: "distill and then purge source",
      outcome: "observed",
      citations: ["event:" + running.eventId],
    });
    const pass = ok(await call(owner, "memt_experience", { action: "consolidate" }));
    expect(pass["purged"]).toBe(0);
    const qs = ok(await call(owner, "memt_experience", { action: "questions", limit: 20 }))["questions"] as Question[];
    const lessonQ = qs.find((q) => q.engram_id === lessonSrcId);
    expect(lessonQ).toBeDefined();
    const answered = ok(await call(owner, "memt_experience", {
      action: "answer",
      id: lessonQ!.id,
      answer: "Always verify lesson cascade purges cleanly with its source engram.",
    }));
    const lessonId = (answered["lesson"] as { id: string }).id;
    expect(engine.experiences.getExperience(lessonId)).not.toBeNull();

    // Mark the private event purged in the vault ledger; a personal-ceiling agent calls consolidate.
    running.db.query(
      `INSERT INTO event_purges (receipt_id, event_id, connector_id, reason, purged_at)
       VALUES (?, ?, 'fixture', 'owner_erasure', '2026-10-02T00:00:00Z')`,
    ).run("rcpt_purge_priv", "ev_purged_private");

    const agentPass = ok(await call(agent, "memt_experience", { action: "consolidate" }));
    expect(agentPass["purged"]).toBe(0);
    expect(engine.experiences.getExperience(privateCited.experience.id)).toBeNull();

    // Mark the personal + lesson-source events purged; personal agent sees all 3 personal removals (cited + source + lesson).
    running.db.query(
      `INSERT INTO event_purges (receipt_id, event_id, connector_id, reason, purged_at)
       VALUES (?, ?, 'fixture', 'owner_erasure', '2026-10-02T00:01:00Z')`,
    ).run("rcpt_purge_pers", "ev_purged_personal");
    running.db.query(
      `INSERT INTO event_purges (receipt_id, event_id, connector_id, reason, purged_at)
       VALUES (?, ?, 'fixture', 'owner_erasure', '2026-10-02T00:02:00Z')`,
    ).run("rcpt_purge_lsrc", running.eventId);

    const secondPass = ok(await call(agent, "memt_experience", { action: "consolidate" }));
    expect(secondPass["purged"]).toBe(3);
    expect(engine.experiences.getExperience(lessonSrcId)).toBeNull();
    expect(engine.experiences.getExperience(lessonId)).toBeNull();

    // Idempotent repeat pass reports 0 purged.
    const repeatPass = ok(await call(agent, "memt_experience", { action: "consolidate" }));
    expect(repeatPass["purged"]).toBe(0);
  });

  test("session packet briefing enforces live purge custody and scoped agent subject, type, and time grants", async () => {
    const { running, engine } = liveWithEngine();
    const owner = await connect(running.owner(), engine);
    const agent = await connect(running.agent("reader-personal"), engine);

    // Record an ungrounded engram and an engram citing the live fixture event.
    const ungrounded = engine.experiences.recordExperience({
      domain: "ops",
      scope_key: "general",
      sensitivity: "public",
      condition: "ungrounded routine check",
      recommendation: "run the ungrounded routine checklist",
      outcome: "verified",
      confidence: 0.9,
    }).experience.id;
    engine.experiences.setStanding(ungrounded, true);

    const liveCited = engine.experiences.recordExperience({
      domain: "ops",
      scope_key: "general",
      sensitivity: "public",
      condition: "live cited fixture check",
      recommendation: "follow the live cited event guidance",
      outcome: "verified",
      citations: [`event:${running.eventId}`],
      confidence: 0.92,
    }).experience.id;
    engine.experiences.setStanding(liveCited, true);

    const purgedCited = engine.experiences.recordExperience({
      domain: "ops",
      scope_key: "general",
      sensitivity: "public",
      condition: "purged evidence check",
      recommendation: "never leak purged event recommendation",
      outcome: "verified",
      citations: ["event:ev_live_purged_briefing"],
      confidence: 0.95,
    }).experience.id;
    engine.experiences.setStanding(purgedCited, true);

    running.db.query(
      `INSERT INTO event_purges (receipt_id, event_id, connector_id, reason, purged_at)
       VALUES (?, ?, 'fixture', 'owner_erasure', '2026-10-03T00:00:00Z')`,
    ).run("rcpt_purge_briefing", "ev_live_purged_briefing");

    // 1. Even before consolidate runs, the purged-citation engram is withheld for both owner and agent.
    const ownerPkt = ok(await call(owner, "context_packet", { purpose: "session", query: "purged evidence", budget_tokens: 2000 }));
    const ownerMd = (ownerPkt["data"] as { packet_md: string }).packet_md;
    expect(ownerMd).toContain("live cited event guidance");
    expect(ownerMd).toContain("ungrounded routine checklist");
    expect(ownerMd).not.toContain("never leak purged event recommendation");

    // 2. Empty subject grant must disclose zero engrams in context_packet (both briefing and procedural lines).
    setGrant(running.db, "reader-personal", {
      ceiling: "personal",
      tools: ["search", "context_packet"],
      subjects: [],
    });
    const emptySubjPkt = ok(await call(agent, "context_packet", { purpose: "session", query: "routine", budget_tokens: 2000 }));
    const emptySubjMd = (emptySubjPkt["data"] as { result: { data: { packetMd: string } } }).result.data.packetMd;
    expect(emptySubjMd).not.toContain("ungrounded routine checklist");
    expect(emptySubjMd).not.toContain("live cited event guidance");
    expect(emptySubjMd).not.toContain("never leak purged event recommendation");

    // 3. Empty types grant must also disclose zero engrams.
    setGrant(running.db, "reader-personal", {
      ceiling: "personal",
      tools: ["search", "context_packet"],
      subjects: null,
      types: [],
    });
    const emptyTypePkt = ok(await call(agent, "context_packet", { purpose: "session", query: "routine", budget_tokens: 2000 }));
    const emptyTypeMd = (emptyTypePkt["data"] as { result: { data: { packetMd: string } } }).result.data.packetMd;
    expect(emptyTypeMd).not.toContain("ungrounded routine checklist");
    expect(emptyTypeMd).not.toContain("live cited event guidance");

    // 4. Matching type grant admits ONLY the live event-backed engram and withholds ungrounded/purged ones.
    const evRow = running.db.query<{ kind: string; occurred_at: string }, [string]>(
      "SELECT kind, occurred_at FROM events WHERE event_id = ?",
    ).get(running.eventId)!;
    setGrant(running.db, "reader-personal", {
      ceiling: "personal",
      tools: ["search", "context_packet"],
      subjects: null,
      types: [evRow.kind],
    });
    const typedPkt = ok(await call(agent, "context_packet", { purpose: "session", query: "cited", budget_tokens: 2000 }));
    const typedMd = (typedPkt["data"] as { result: { data: { packetMd: string } } }).result.data.packetMd;
    expect(typedMd).toContain("live cited event guidance");
    expect(typedMd).not.toContain("ungrounded routine checklist");
    expect(typedMd).not.toContain("never leak purged event recommendation");

    // 5. Out-of-window time grant withholds the live cited event engram as well.
    setGrant(running.db, "reader-personal", {
      ceiling: "personal",
      tools: ["search", "context_packet"],
      subjects: null,
      types: [evRow.kind],
      since: "2099-01-01T00:00:00Z",
    });
    const futurePkt = ok(await call(agent, "context_packet", { purpose: "session", query: "cited", budget_tokens: 2000 }));
    const futureMd = (futurePkt["data"] as { result: { data: { packetMd: string } } }).result.data.packetMd;
    expect(futureMd).not.toContain("live cited event guidance");
  });
});

for (const mode of ["list", "answer", "propose-only"] as const) {
  test("question visibility and writes follow current evidence: "+mode, async () => {
    const {running,engine}=liveWithEngine();
    const client=await connect(running.agent("reader-private"),engine);
    const id=seedOld(engine,{domain:"archive",sensitivity:"personal",condition:"suppress withdrawn message",
      recommendation:"retain no stale prompt", outcome:"observed",citations:["event:"+running.eventId]});
    engine.experiences.consolidate();
    const question=engine.openQuestions({sensitivityCeiling:"private"}).find(q=>q.experienceId===id)!;
    expect(question.surfacedCount).toBe(0);
    if (mode==="propose-only") {
      setGrant(running.db,"reader-private",{ceiling:"private",tools:["propose"]});
    } else {
      running.db.query("INSERT INTO event_purges(receipt_id,event_id,connector_id,reason,purged_at) VALUES ('q-held',?,'fixture','held',datetime('now'))").run(running.eventId);
    }
    const result=await call(client,"memt_experience",mode==="list" ? {action:"questions",limit:1} :
      {action:"answer",id:question.id,answer:"This recommendation must not be stored if evidence has been withdrawn."});
    if (mode==="list") expect(ok(result).questions).toEqual([]);
    else expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("suppress withdrawn message");
    expect(engine.openQuestions({sensitivityCeiling:"private"}).find(q=>q.id===question.id)?.surfacedCount).toBe(0);
    expect(engine.experiences.searchExperiences({query:"withdrawn",sensitivityCeiling:"private"}).some(
      hit=>hit.experience.recommendation.includes("must not be stored"))).toBe(false);
  });
}

test("unavailable evidence never consumes the procedural packet quota", async () => {
  const {running,engine}=liveWithEngine();
  const client=await connect(running.owner(),engine);
  const fields={domain:"fixture",scope_key:"general",sensitivity:"personal" as const, outcome:"observed" as const};
  engine.experiences.recordExperience({...fields,condition:"fennel distant example across many independent systems",
    recommendation:"read the living record",confidence:0.71});
  const query = "fennel garlic thyme turnip";
  for(let i=0;i<64;i++) engine.experiences.recordExperience({...fields,scope_key:"isolated-"+i,condition:query,recommendation:"fennel held "+i,
    confidence:1,citations:["evt:held_context"]});
  running.db.query("INSERT INTO event_purges(receipt_id,event_id,connector_id,reason,purged_at) VALUES ('ctx-held',?,'fixture','held',datetime('now'))").run("held_context");
  const unfiltered=engine.experiences.searchExperiences({query,sensitivityCeiling:"private",outcomes:["verified","observed"],limit:12});
  expect(unfiltered).toHaveLength(12);
  expect(unfiltered.every(hit=>hit.experience.citations.includes("evt:held_context"))).toBe(true);
  const response=await call(client,"context_packet",{purpose:"session",query,budget_tokens:2000});
  expect(response.isError, response.content[0]?.text).toBeUndefined();
  const packet=ok(response);
  const text=(packet["data"] as {packet_md:string}).packet_md;
  expect(text).not.toContain("fennel held");
  expect(text).toContain("Do: read the living record");
});
