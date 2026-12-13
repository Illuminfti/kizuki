import { afterEach, beforeEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { OWNER, OWNER_AGENT_GRANT, addAgent, authenticate, revokeAgent, setGrant } from "../../src/agents";
import { readClaimV2Semantic } from "../../src/claims/claim-v2-commit";
import { semanticKey } from "../../src/claims/claim-v2-keys";
import { wireDigest } from "../../src/world/views/store";
import { insertClaim } from "../../src/claims/store";
import { advanceCanonReadGeneration } from "../../src/canon/write-intent";
import { recordNativeCorrection } from "../../src/correction/evidence";
import { readWorldView, serveWorldView } from "@kizuki/core/world";
import { purgeEvents } from "../../src/ledger/purge";
import { accept } from "../../src/ledger/ledger";
import { inspectSourceGrant, revokeSourceGrant, setSourceGrant } from "../../src/ledger/source-grants";
import { assertNoninterference as checkNoninterference, hiddenScene, HIDDEN_MUTATIONS } from "../helpers/noninterference";
import type { NoninterferenceScene } from "../helpers/noninterference";
import { worldSeed } from "../helpers/world-seed";
import { collectReadFrames } from "../../src/world/pipeline/frame";
import { validEvent } from "../fixtures";
import { completeEmptyWorldSummaries, EMPTY_SUMMARY_MODEL } from "../helpers/world-consolidation";

setDefaultTimeout(120_000);
const scenes: NoninterferenceScene[] = [];
beforeEach(() => setSystemTime(new Date("2030-01-01T00:00:00.000Z")));
afterEach(() => { for (const made of scenes.splice(0)) made.dispose(); setSystemTime(); });
const WHEN = { valid: { kind: "all" }, knownAt: { kind: "current" } } as const;
const REQUIRED = { status: "new_view_required" } as const;
const concept = (made: NoninterferenceScene) => ({ operation: "concept", concept: made.refs.concept, ...WHEN });
function baseline(made: NoninterferenceScene) {
  const first = readWorldView(made.reader, concept(made));
  if (!("result" in first) || first.result.status !== "current" || !("validUntil" in first.result)) throw new Error("no baseline");
  return first.result.view;
}
async function setup() {
  const made = await completedScene(); scenes.push(made); return made;
}
async function completedScene() {
  const made = await hiddenScene({ model: EMPTY_SUMMARY_MODEL });
  await completeEmptyWorldSummaries(made.db, made.vaultPath);
  return made;
}
const assertNoninterference = (options: Parameters<typeof checkNoninterference>[0]) =>
  checkNoninterference({ scene: completedScene, ...options });
function revoke(made: NoninterferenceScene, sourceKey: string) {
  revokeSourceGrant(made.db, { source_key: sourceKey, expected_revision: 1, operation_id: "view-consent-revoke" });
}

/** Inject once after the read snapshot commits, before the audited gate's final check. */
function afterSnapshot(db: Database, mutate: () => void): Database {
  let fired = false;
  return new Proxy(db, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (key === "transaction") return (run: () => unknown) => {
      const transaction = target.transaction(run);
      const finish = (result: unknown) => {
        // Audit admission commits first. Only the projection returns a Served
        // body with `withheld`; nested savepoints must not trigger the race.
        if (!fired && !target.inTransaction && result !== null && typeof result === "object" && "withheld" in result) {
          fired = true; mutate();
        }
        return result;
      };
      return Object.assign(() => finish(transaction()), {
        immediate: () => finish(transaction.immediate()),
      });
    };
    return typeof value === "function" ? value.bind(target) : value;
  } });
}

test.each(["resume", "evidence"])("shared scoped card evidence survives composition and %s output revocation removes pending output", async (operation) => {
  const made = await setup();
  const shared = readWorldView(made.reader, {
    operation: "share", of: { operation: "concept", concept: made.refs.concept }, ...WHEN,
  });
  if (!("result" in shared) || !("data" in shared.result) || shared.result.data.schema !== "kizuki.resume-handle/v1")
    throw new Error("no shared handle");
  const peer = addAgent(made.db, "composition-peer", made.reader.principal.grant);
  const reader = { ...made.reader, principal: authenticate(made.db, peer.token)! };
  const resume = { operation: "resume", handle: shared.result.data.handle, ...WHEN };
  const resumed = serveWorldView(reader, resume);
  if (!("result" in resumed.data) || resumed.data.result.status !== "current" || resumed.data.result.data.schema !== "kizuki.concept-card/v1")
    throw new Error("shared card did not resume");
  expect(resumed.data.result.view).toHaveProperty("token");
  const evidence = resumed.data.result.data.definitions[0]!.assessments[0]!.evidence[0]!;
  const lookup = { operation: "evidence", evidence, ...WHEN };
  const quoted = serveWorldView(reader, lookup);
  expect(quoted.quoted).toHaveLength(1);
  expect(quoted.quoted[0]).toMatchObject({ evidence, tainted: true });
  expect(JSON.stringify(quoted)).not.toContain(made.visible.concept.eventId);
  const tokens = () => made.db.query("SELECT token_hash FROM world_view_tokens ORDER BY token_hash").all();
  const before = tokens();
  const auditCount = () => made.db.query<{ n: number }, []>("SELECT count(*) AS n FROM agent_audit").get()!.n;
  const audited = auditCount();
  let revoked = false;
  const db = afterSnapshot(made.db, () => { revoked = true; revoke(made, made.visible.concept.sourceKey); });
  const result = serveWorldView({ ...reader, db }, operation === "resume" ? resume : lookup);
  expect(revoked).toBe(true);
  expect(result.quoted).toEqual([]);
  expect(result.data).toEqual(operation === "resume"
    ? { schema: "kizuki.world-view/v1", operation: "resume", result: REQUIRED }
    : { status: "not_found" });
  expect(tokens()).toEqual(before);
  expect(auditCount()).toBe(audited + 1);
});

test("unreadable resume handles preserve bytes, errors and work across hidden mutations", async () => {
  let completed = 0;
  await assertNoninterference({ mutations: HIDDEN_MUTATIONS, cases: (made) => {
    const shared = readWorldView({ ...made.reader, principal: OWNER }, {
      operation: "share", of: { operation: "concept", concept: made.hidden.ref }, ...WHEN,
    });
    if (!("result" in shared) || !("data" in shared.result) || shared.result.data.schema !== "kizuki.resume-handle/v1") throw new Error("no handle");
    const handle = shared.result.data.handle;
    return [{ name: "unreadable resume", run: (ctx) => {
      const value = serveWorldView(ctx, { operation: "resume", handle, ...WHEN });
      expect(value.data).toMatchObject({ result: REQUIRED });
      completed++;
      return value;
    } }];
  } });
  expect(completed).toBe(HIDDEN_MUTATIONS.length * 4);
});

test("resume rejects a claim outside the reader's type grant before projection, including after erasure", async () => {
  let completed = 0;
  await assertNoninterference({
    scene: async () => {
      const made = await hiddenScene();
      const agent = addAgent(made.db, "capture-only-reader", { ...OWNER_AGENT_GRANT, types: ["note"] });
      return { ...made, reader: { ...made.reader, principal: authenticate(made.db, agent.token)! } };
    },
    mutations: [{ name: "unreadable claim purge", apply: (made) => {
      purgeEvents(made.db, made.vaultPath, { event_id: made.visible.concept.eventId }, "synthetic-claim-purge");
    } }],
    cases: (made) => {
      const shared = readWorldView({ ...made.reader, principal: OWNER }, {
        operation: "share", of: { operation: "concept", concept: made.visible.concept.ref }, ...WHEN,
      });
      if (!("result" in shared) || !("data" in shared.result) || shared.result.data.schema !== "kizuki.resume-handle/v1") throw new Error("no handle");
      const handle = shared.result.data.handle;
      return [{ name: "claim-denied resume", run: (ctx) => {
        const value = serveWorldView(ctx, { operation: "resume", handle, ...WHEN });
        expect(value.data).toMatchObject({ result: REQUIRED });
        completed++;
        return value;
      } }];
    },
  });
  expect(completed).toBe(4);
});

test("source consent denial invalidates a conditional baseline uniformly and preserves fresh not_found", async () => {
  const made = await setup(), priorView = baseline(made);
  revoke(made, made.visible.concept.sourceKey);
  const denied = readWorldView(made.reader, { ...concept(made), priorView });
  const unknown = readWorldView(made.reader, { ...concept(made), priorView: { kind: "view", token: "A".repeat(43) } });
  expect(denied).toEqual(unknown);
  expect(denied).toMatchObject({ result: REQUIRED });
  expect(readWorldView(made.reader, concept(made))).toEqual({ status: "not_found" });
});

async function duplicateLabelSupport(made: NoninterferenceScene) {
  const input = { operation: "find_concepts", label: "Bayesian updating", ...WHEN };
  const before = readWorldView(made.reader, input);
  if (!("result" in before) || before.result.status !== "current") throw new Error("no discovery");
  // Source-supplied endpoints are namespace-bound. Independent owner evidence
  // can attest the existing object through the shared native support writer.
  for (const claimId of made.visible.concept.claims.slice(0, 2)) {
    const semantic = readClaimV2Semantic(made.db, claimId);
    if (semantic?.discriminator !== "assertion") throw new Error("no assertion");
    const text = "Independent owner evidence for the existing concept.";
    const event = recordNativeCorrection(made.db, {
      ...validEvent(), connector_id: "kizuki.owner", source_record_id: `view-support-${claimId}`,
      text, sensitivity_hint: "public", subjects: [{ subject_id: semantic.subject.id, role: "about" }], metadata: { world_target: {
        claim_id: claimId, semantic_key: semanticKey(semantic), subject: semantic.subject, predicate: semantic.predicate,
      } },
    }, "a".repeat(64));
    const supported = { ...semantic, schema: "kizuki.claim/v2" as const,
      perspective: { ...semantic.perspective, anchors: [] },
      anchors: [{ event_id: event.event_id, start_utf16: 0, end_utf16: text.length }] };
    const stored = await insertClaim({ db: made.db }, {
      kind: "claim", body: text, provenance: [event.event_id], producer: "owner", intent: "correct",
      confidence: 1, sensitivity: "public", subjects: [semantic.subject.id], semantic: supported,
      events: [{ event_id: event.event_id, connector_id: "kizuki.owner", taint: "owner", text }],
      world_admission: { schema: "kizuki.world-admission/v1", semantic: supported,
        rendering: { body: text, frontmatter: {} }, authority: "owner_authored", confidence: 1, epistemicKind: "model_inference" },
    });
    expect(stored.outcome).toBe("duplicate");
    if (stored.outcome !== "duplicate") throw new Error("no independent support");
    expect(stored.claim.claim_id).toBe(claimId);
  }
  const after = readWorldView(made.reader, input);
  if (!("result" in after) || after.result.status !== "current") throw new Error("no surviving discovery");
  expect(after.result.data).toEqual(before.result.data);
}

function deniedDiscoveryBaseline(made: NoninterferenceScene) {
  const input = { operation: "find_concepts", label: "Bayesian updating", ...WHEN };
  const first = readWorldView(made.reader, input);
  if (!("result" in first) || first.result.status !== "current" || !("validUntil" in first.result)) throw new Error("no discovery baseline");
  revoke(made, made.visible.concept.sourceKey);
  const fresh = readWorldView(made.reader, input);
  if (!("result" in fresh) || fresh.result.status !== "current") throw new Error("no surviving projection");
  expect(fresh.result.data).toEqual(first.result.data);
  return { ...input, priorView: first.result.view };
}

test("baseline dependencies lose consent even when independent support preserves every projected byte", async () => {
  const made = await setup();
  await duplicateLabelSupport(made);
  const input = deniedDiscoveryBaseline(made);
  expect(serveWorldView(made.reader, input).data).toMatchObject({ result: REQUIRED });
});

test("hidden purge of revoked baseline evidence preserves conditional bytes, errors and work", async () => {
  let completed = 0;
  await assertNoninterference({
    scene: async () => {
      const made = await hiddenScene();
      await duplicateLabelSupport(made);
      return made;
    },
    mutations: [{ name: "revoked support purge", apply: (made) => {
      purgeEvents(made.db, made.vaultPath, { event_id: made.visible.concept.eventId }, "synthetic-revoked-support-purge");
    } }],
    cases: (made) => {
      const input = deniedDiscoveryBaseline(made);
      return [{ name: "denied discovery baseline", run: (ctx) => {
        const value = serveWorldView(ctx, input);
        expect(value.data).toMatchObject({ result: REQUIRED });
        completed++;
        return value;
      } }];
    },
  });
  expect(completed).toBe(4);
});

test("purge erases discovery label payload and dependencies while independent evidence keeps the object alive", async () => {
  const made = await setup();
  await worldSeed(made.db, {
    sourceKey: made.visible.concept.sourceKey, subject: "topic:bayes", label: "Independent survivor", discover: false,
  });
  await completeEmptyWorldSummaries(made.db, made.vaultPath);
  const input = { operation: "find_concepts", label: "Bayesian updating", ...WHEN };
  const first = readWorldView(made.reader, input);
  if (!("result" in first) || first.result.status !== "current" || !("validUntil" in first.result)) throw new Error("no discovery baseline");
  expect(JSON.stringify(first.result.data)).toContain("Bayesian updating");
  purgeEvents(made.db, made.vaultPath, { event_id: made.visible.concept.eventId }, "synthetic-label-purge");
  expect(readWorldView(made.reader, { ...input, priorView: first.result.view })).toMatchObject({ result: REQUIRED });
  const retained = made.db.query<{ projection: Uint8Array }, []>("SELECT projection FROM world_view_tokens").all();
  expect(retained.some((row) => Buffer.from(row.projection).toString().includes("Bayesian updating"))).toBe(false);
  expect(made.db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  await completeEmptyWorldSummaries(made.db, made.vaultPath);
  expect(readWorldView(made.reader, concept(made))).toMatchObject({ result: { status: "current", data: { concept: { labels: [{ text: "Independent survivor" }] } } } });
});

test("hidden consent revoked after projection preserves conditional bytes, errors and work at the audited seam", async () => {
  const armed = new WeakSet<NoninterferenceScene>();
  let completed = 0, revoked = 0;
  await assertNoninterference({
    mutations: [{ name: "hidden source revoke after snapshot", apply: (made) => { armed.add(made); } }],
    cases: (made) => {
      const priorView = baseline(made);
      return [{ name: "audited conditional read", run: (ctx) => {
        const db = afterSnapshot(ctx.db, () => { if (armed.has(made)) { revoke(made, made.hidden.sourceKey); revoked++; } });
        const value = serveWorldView({ ...ctx, db }, { ...concept(made), priorView });
        expect(value.data).toMatchObject({ result: { status: "unchanged", view: priorView } });
        completed++;
        return value;
      } }];
    },
  });
  expect(completed).toBe(4);
  expect(revoked).toBe(1);
});

test("hidden purge after projection preserves conditional bytes, errors and work at the audited seam", async () => {
  const armed = new WeakSet<NoninterferenceScene>();
  let completed = 0, purged = 0;
  await assertNoninterference({
    mutations: [{ name: "hidden purge after snapshot", apply: (made) => { armed.add(made); } }],
    cases: (made) => {
      const priorView = baseline(made);
      return [{ name: "audited conditional read", run: (ctx) => {
        const db = afterSnapshot(ctx.db, () => {
          if (armed.has(made)) {
            purgeEvents(made.db, made.vaultPath, { event_id: made.hidden.eventId }, "synthetic-hidden-race-purge");
            purged++;
          }
        });
        const value = serveWorldView({ ...ctx, db }, { ...concept(made), priorView });
        expect(value.data).toMatchObject({ result: { status: "unchanged", view: priorView } });
        completed++;
        return value;
      } }];
    },
  });
  expect(completed).toBe(4);
  expect(purged).toBe(1);
});

test("visible purge after projection discards conditional data and the retained baseline", async () => {
  const made = await setup(), priorView = baseline(made);
  const db = afterSnapshot(made.db, () => {
    purgeEvents(made.db, made.vaultPath, { event_id: made.visible.concept.eventId }, "synthetic-visible-race-purge");
  });
  expect(serveWorldView({ ...made.reader, db }, { ...concept(made), priorView }).data).toMatchObject({ result: REQUIRED });
  expect(readWorldView(made.reader, { ...concept(made), priorView })).toMatchObject({ result: REQUIRED });
});

test("unrelated canon publication after projection preserves conditional bytes, errors and work", async () => {
  const armed = new WeakSet<NoninterferenceScene>();
  let advanced = 0;
  await assertNoninterference({
    mutations: [{ name: "unrelated canon generation after snapshot", apply: (made) => { armed.add(made); } }],
    cases: (made) => {
      const priorView = baseline(made);
      return [{ name: "audited conditional read", run: (ctx) => {
        const db = afterSnapshot(ctx.db, () => {
          if (armed.has(made)) {
            made.db.transaction(() => advanceCanonReadGeneration(made.db)).immediate();
            advanced++;
          }
        });
        const value = serveWorldView({ ...ctx, db }, { ...concept(made), priorView });
        expect(value.data).toMatchObject({ result: { status: "unchanged", view: priorView } });
        return value;
      } }];
    },
  });
  expect(advanced).toBe(1);
});

test.each(["erased", "expired", "revoked", "quarantined"])("resume %s after projection returns uniform invalidation", async (cause) => {
  const made = await setup();
  const shared = readWorldView(made.reader, {
    operation: "share", of: { operation: "concept", concept: made.refs.concept }, ...WHEN,
  });
  if (!("result" in shared) || !("data" in shared.result) || shared.result.data.schema !== "kizuki.resume-handle/v1") throw new Error("no handle");
  const owner = { ...made.reader, principal: OWNER };
  const db = afterSnapshot(made.db, () => {
    if (cause === "erased") made.db.query("DELETE FROM world_resume_handles").run();
    if (cause === "expired") setSystemTime(new Date("2030-01-02T00:00:00.000Z"));
    if (cause === "revoked") revokeAgent(made.db, "narrow-reader");
    if (cause === "quarantined") made.db.query("UPDATE agents SET quarantined_at=? WHERE name='narrow-reader'").run(new Date().toISOString());
  });
  const input = { operation: "resume", handle: shared.result.data.handle, ...WHEN };
  const value = serveWorldView({ ...owner, db }, input).data;
  expect(value).toMatchObject({ result: REQUIRED });
  expect(value).toEqual(readWorldView(owner, { ...input, handle: "A".repeat(43) }));
  expect(readWorldView(owner, input)).toEqual(value);
  expect(JSON.stringify(value)).not.toContain("Bayesian updating");
});

function incompleteSource(made: NoninterferenceScene, sourceKey: string) {
  const result = JSON.stringify({ stored: 1, duplicates: 0, errors: [], proposals_created: 0, withdrawn: 0, retractions_filed: 0, cursor: null });
  made.db.query(`INSERT INTO checkpoints(connector_id,source_key,cursor,mode,updated_at,last_run_at,last_result,backfill_complete)
    VALUES ('world.fixture',?,NULL,'backfill',?,?,?,0)`).run(sourceKey, new Date().toISOString(), new Date().toISOString(), result);
}

test("coverage-only source revocation after projection removes its gap before the conditional answer", async () => {
  const made = await setup(), priorView = baseline(made);
  incompleteSource(made, made.visible.situation.sourceKey);
  const db = afterSnapshot(made.db, () => revoke(made, made.visible.situation.sourceKey));
  const input = { ...concept(made), priorView };
  const value = serveWorldView({ ...made.reader, db }, input).data;
  expect(value).toMatchObject({ result: { status: "unchanged", view: priorView } });
  expect(value).toEqual(readWorldView(made.reader, input));
});

test.each(["unfinished", "malformed coverage"])("%s checkpoint after projection cannot return unchanged", async (state) => {
  const made = await setup(), priorView = baseline(made);
  const db = afterSnapshot(made.db, () => {
    incompleteSource(made, made.visible.situation.sourceKey);
    if (state === "malformed coverage") made.db.query("UPDATE checkpoints SET last_result=json_set(last_result,'$.coverage','invalid') WHERE source_key=?")
      .run(made.visible.situation.sourceKey);
  });
  const input = { ...concept(made), priorView };
  const value = serveWorldView({ ...made.reader, db }, input).data;
  expect(value).toMatchObject({ result: { status: "incomplete", reasons: ["coverage"] } });
  expect(value).toEqual(readWorldView(made.reader, input));
});

test("coverage-only purge after projection removes the purged source's gap", async () => {
  const made = await setup(), priorView = baseline(made);
  incompleteSource(made, made.visible.situation.sourceKey);
  const db = afterSnapshot(made.db, () => {
    purgeEvents(made.db, made.vaultPath, { event_id: made.visible.situation.eventId }, "synthetic-coverage-race-purge");
  });
  const input = { ...concept(made), priorView };
  const value = serveWorldView({ ...made.reader, db }, input).data;
  expect(value).toMatchObject({ result: { status: "unchanged", view: priorView } });
  expect(value).toEqual(readWorldView(made.reader, input));
});

test("newly extract-granted backlog after projection makes the conditional answer incomplete", async () => {
  const made = await setup();
  const initial = inspectSourceGrant(made.db, made.visible.situation.sourceKey)!;
  setSourceGrant(made.db, { source_key: initial.source_key, expected_revision: initial.revision, operation_id: "view-extraction-disabled",
    policy: { ...initial.policy, purposes: initial.policy.purposes.filter(purpose => purpose !== "extract") } });
  const grant = inspectSourceGrant(made.db, made.visible.situation.sourceKey)!;
  expect(accept(made.db, { ...validEvent(), connector_id: "world.fixture", source_record_id: "new-extraction-backlog",
    text: "New authorized backlog.", sensitivity_hint: "public", subjects: [{ subject_id: "project:launch", role: "about" }] },
  { source: { source_key: grant.source_key, expected_revision: grant.revision } }).status).toBe("stored");
  const priorView = baseline(made);
  const db = afterSnapshot(made.db, () => setSourceGrant(made.db, {
    source_key: grant.source_key, expected_revision: grant.revision, operation_id: "view-extraction-backlog",
    policy: { ...grant.policy, purposes: [...grant.policy.purposes, "extract"] },
  }));
  const input = { ...concept(made), priorView };
  const value = serveWorldView({ ...made.reader, db }, input).data;
  expect(value).toMatchObject({ result: { status: "incomplete", reasons: ["pending_consolidation"] } });
  expect(value).toEqual(readWorldView(made.reader, input));
});

test("hidden checkpoint after projection preserves conditional bytes, errors and work", async () => {
  const armed = new WeakSet<NoninterferenceScene>();
  let changed = 0;
  await assertNoninterference({
    mutations: [{ name: "hidden checkpoint after snapshot", apply: (made) => { armed.add(made); } }],
    cases: (made) => {
      const priorView = baseline(made);
      return [{ name: "audited conditional read", run: (ctx) => {
        const db = afterSnapshot(ctx.db, () => {
          if (armed.has(made)) { incompleteSource(made, made.hidden.sourceKey); changed++; }
        });
        const value = serveWorldView({ ...ctx, db }, { ...concept(made), priorView });
        expect(value.data).toMatchObject({ result: { status: "unchanged", view: priorView } });
        return value;
      } }];
    },
  });
  expect(changed).toBe(1);
});

test("visible consent revoked after projection prevents stale data and unchanged at the audited seam", async () => {
  const made = await setup(), priorView = baseline(made);
  const db = afterSnapshot(made.db, () => revoke(made, made.visible.concept.sourceKey));
  const value = serveWorldView({ ...made.reader, db }, { ...concept(made), priorView });
  expect(value.data).toMatchObject({ result: REQUIRED });
  expect(JSON.stringify(value)).not.toContain("Bayesian updating");
  expect(made.db.query("SELECT denied FROM agent_audit WHERE tool='world_view' ORDER BY at DESC LIMIT 1").get()).toEqual({ denied: "[]" });
});

test("a fresh read reprojects once after visible consent denial without retaining the discarded token", async () => {
  const made = await setup();
  const tokens = () => made.db.query("SELECT token_hash FROM world_view_tokens ORDER BY token_hash").all();
  const before = tokens();
  const db = afterSnapshot(made.db, () => revoke(made, made.visible.concept.sourceKey));
  expect(serveWorldView({ ...made.reader, db }, concept(made)).data).toEqual({ status: "not_found" });
  expect(tokens()).toEqual(before);
});

test("publication reprojection refreshes claim proofs without resetting the request allowance", async () => {
  const made = await setup();
  const extra = await worldSeed(made.db, { sourceKey: made.visible.concept.sourceKey, subject: "topic:bayes", label: "Bayesian updating", discover: false,
    predicates: Array.from({ length: 70 }, (_, i) => ({ predicate: "concept.example", object: { kind: "literal" as const, value: `Reprojection example ${i}.` } })) });
  const db = afterSnapshot(made.db, () => made.db.query("UPDATE claims SET status='superseded' WHERE claim_id=?").run(extra.claims.at(-1)!));
  const observed = collectReadFrames(() => serveWorldView({ ...made.reader, db }, concept(made)));
  expect(observed.frames.length).toBeGreaterThan(1);
  expect(observed.frames.reduce((sum, frame) => sum + frame.stats.claimsVerified, 0)).toBeLessThanOrEqual(129);
  expect(observed.result.data).toMatchObject({ result: { status: "unavailable", reason: "budget" } });
  expect(observed.result.canon).toEqual([]);
  expect(observed.result.quoted).toEqual([]);
});

test("a grant narrowed after projection invalidates the baseline under current authority", async () => {
  const made = await setup(), priorView = baseline(made);
  const latest = () => made.db.query<{ grant_epoch: number; n: number }, []>(
    "SELECT grant_epoch, count(*) OVER () AS n FROM agent_audit WHERE tool='world_view' ORDER BY rowid DESC LIMIT 1",
  ).get();
  const originalCount = latest()?.n ?? 0;
  if (made.reader.principal.kind !== "agent") throw new Error("expected reader");
  const admitted = made.reader.principal.grant_epoch;
  const db = afterSnapshot(made.db, () => setGrant(made.db, "narrow-reader", { subjects: [] }));
  const result = serveWorldView({ ...made.reader, db }, { ...concept(made), priorView });
  expect(result.data).toMatchObject({ result: REQUIRED });
  expect(result.quoted).toEqual([]);
  expect(result.canon).toEqual([]);
  // The result obeys the narrowed grant. The reservation still belongs to
  // the grant in effect when the call was counted against its rate limit.
  expect(latest()).toEqual({ grant_epoch: admitted, n: originalCount + 1 });
});

test("a claim retired after projection cannot publish its card or retained token", async () => {
  const made = await setup();
  const tokens = () => made.db.query("SELECT token_hash FROM world_view_tokens ORDER BY token_hash").all();
  const before = tokens();
  const db = afterSnapshot(made.db, () => {
    // Isolate the retirement boundary: the source and its support stay live.
    made.db.query("UPDATE claims SET status='superseded' WHERE claim_id=?").run(made.visible.concept.claims[0]!);
  });
  expect(serveWorldView({ ...made.reader, db }, concept(made)).data).toEqual({ status: "not_found" });
  expect(tokens()).toEqual(before);
  expect(readWorldView(made.reader, concept(made))).toEqual({ status: "not_found" });
});

test("a new authorized sibling after projection appears on the next read while the issued baseline retains exact snapshot bytes", async () => {
  const made = await setup();
  const sibling = await worldSeed(made.db, {
    sourceKey: made.visible.concept.sourceKey,
    predicates: [{ predicate: "concept.definition", object: { kind: "literal", value: "Compare the latest evidence" } }],
  });
  const added = sibling.claims[2]!;
  made.db.query("UPDATE claims SET status='superseded' WHERE claim_id=?").run(added);
  await completeEmptyWorldSummaries(made.db, made.vaultPath);
  const db = afterSnapshot(made.db, () => {
    made.db.query("UPDATE claims SET status='live' WHERE claim_id=?").run(added);
  });
  const first = serveWorldView({ ...made.reader, db }, concept(made)).data;
  if (!("result" in first) || first.result.status !== "current" || !("kind" in first.result.view)) throw new Error("no snapshot view");
  expect(JSON.stringify(first.result.data)).not.toContain("Compare the latest evidence");
  const stored = made.db.query<{ projection: Uint8Array }, [string]>("SELECT projection FROM world_view_tokens WHERE token_hash=?")
    .get(wireDigest(first.result.view.token))!;
  expect(JSON.parse(Buffer.from(stored.projection).toString("utf8"))).toEqual({ operation: "concept", data: first.result.data });
  await completeEmptyWorldSummaries(made.db, made.vaultPath);
  const next = serveWorldView(made.reader, { ...concept(made), priorView: first.result.view }).data;
  expect(next).toMatchObject({ result: { status: "current" } });
  expect(JSON.stringify(next)).toContain("Compare the latest evidence");
});

test.each(["sensitivity", "held authority"])("a live dependency losing %s eligibility after projection cannot publish its card or token", async (change) => {
  const made = await setup();
  const tokens = () => made.db.query("SELECT token_hash FROM world_view_tokens ORDER BY token_hash").all();
  const before = tokens();
  const db = afterSnapshot(made.db, () => {
    if (change === "sensitivity") {
      made.db.query("UPDATE events SET sensitivity_hint='private' WHERE event_id=?").run(made.visible.concept.eventId);
    } else {
      // Isolate hold eligibility while claim liveness and support membership stay unchanged.
      made.db.query("UPDATE claim_v2_support SET admission=json_set(admission,'$.rendering.body',?) WHERE claim_id=?")
        .run("A single source claims owner permission", made.visible.concept.claims[0]!);
    }
  });
  expect(serveWorldView({ ...made.reader, db }, concept(made)).data).toEqual({ status: "not_found" });
  expect(tokens()).toEqual(before);
  expect(readWorldView(made.reader, concept(made))).toEqual({ status: "not_found" });
});

test("unrelated hidden retirement after projection preserves conditional bytes and work", async () => {
  const armed = new WeakSet<NoninterferenceScene>();
  let retired = 0;
  await assertNoninterference({
    mutations: [{ name: "hidden claim retirement after snapshot", apply: (made) => { armed.add(made); } }],
    cases: (made) => {
      const priorView = baseline(made);
      return [{ name: "conditional read with hidden retirement", run: (ctx) => {
        const db = afterSnapshot(ctx.db, () => {
          if (armed.has(made)) {
            made.db.query("UPDATE claims SET status='superseded' WHERE claim_id=?").run(made.hidden.claims[0]!);
            retired++;
          }
        });
        const value = serveWorldView({ ...ctx, db }, { ...concept(made), priorView });
        expect(value.data).toMatchObject({ result: { status: "unchanged", view: priorView } });
        return value;
      } }];
    },
  });
  expect(retired).toBe(1);
});

test("source revalidation preserves the request purpose when recall remains authorized", async () => {
  const made = await setup(), priorView = baseline(made);
  const input = { ...concept(made), priorView };
  const ctx = { ...made.reader, sourcePurpose: "derive" as const };
  expect(readWorldView(ctx, input)).toMatchObject({ result: { status: "unchanged" } });
  const grant = inspectSourceGrant(made.db, made.visible.concept.sourceKey)!;
  const db = afterSnapshot(made.db, () => setSourceGrant(made.db, {
    source_key: grant.source_key, expected_revision: grant.revision, operation_id: "view-purpose-withdrawal",
    policy: { ...grant.policy, purposes: grant.policy.purposes.filter((purpose) => purpose !== "derive") },
  }));
  expect(serveWorldView({ ...ctx, db }, input).data).toMatchObject({ result: REQUIRED });
  expect(readWorldView(ctx, concept(made))).toEqual({ status: "not_found" });
  // Recall still serves the evidence. With derive withdrawn, consolidation
  // cannot be refreshed and the full card must remain explicitly incomplete.
  expect(readWorldView(made.reader, concept(made))).toMatchObject({ result: {
    status: "incomplete", reasons: ["pending_consolidation"],
    data: { concept: { labels: [{ text: "Bayesian updating" }] } },
  } });
});
