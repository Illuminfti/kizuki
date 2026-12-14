import { modelWireJson } from "../world-model-completion";
import { afterEach, expect, test, setDefaultTimeout, setSystemTime } from "bun:test";
import { chmodSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { accept, listCanonReceipts, listClaims, listRunReceipts, setSourceGrant, sourcePolicyEpoch, ConnectionStateStore, runServeDaemon, withAbortSignal, type RetrievalDoc } from "@kizuki/core";
import { openLedger } from "@kizuki/core/testing";
import { createServeRuntime } from "../../src/serve-runtime";
import { DIRECT_RETRIEVAL_DESCRIPTOR, ReferenceRetrievalPort } from "../../../core/test/contracts/reference-retrieval";
import { temporaryPortContext } from "../../../core/test/contracts/fixtures";
import { createHelpers } from "../helpers";

// These tests spawn real CLI processes; bound them for a loaded host.
setDefaultTimeout(30_000);

const { cleanup, runCli, tempVault } = createHelpers();
const main = resolve(import.meta.dir, "../../src/main.ts");
const token = "synthetic-daemon-connector-token";

afterEach(cleanup);

function writeServeToml(vault: string, contents: string) {
  const path = join(vault, ".kizuki", "serve.toml");
  writeFileSync(path, contents, { mode: 0o600 });
  chmodSync(path, 0o600);
}

async function cli(env: Record<string, string | undefined>, ...args: string[]) {
  const child = Bun.spawn([process.execPath, main, ...args], {
    env: { PATH: process.env.PATH, ...env }, stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

function hasOrchardRole(db: ReturnType<typeof openLedger>): boolean {
  return db.query<{ n: number }, []>("SELECT count(*) AS n FROM claim_v2_semantics WHERE predicate='employment.role' AND json_extract(payload,'$.object.kind')='literal' AND json_extract(payload,'$.object.value')='orchard library collaborator'").get()!.n > 0;
}

async function exerciseModelJourney(mode: "legacy" | "local_only" | "model") {
  const setup = tempVault();
  const env = { ...setup.env, BEEPER_TOKEN: token };
  let emit = 0;
  let modelUnavailable = false;
  let modelRequests = 0;
  const modelPaths: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/v1/info") {
        return Response.json({ app: { name: "Beeper", version: "fixture" }, server: { status: "running" } });
      }
      if (url.pathname === "/v1/messages/search") {
        expect(request.headers.get("authorization")).toBe(`Bearer ${token}`);
        return Response.json({
          items: emit > 0 ? [{
            id: `new-message-${emit}`, accountID: "fixture-account", chatID: "fixture-chat", senderID: "fixture-sender",
            sortKey: String(emit + 1), timestamp: `2026-09-04T10:00:0${emit}Z`, text: "Ada joined the orchard library project.",
          }] : [],
          hasMore: false,
        });
      }
      if (url.pathname.endsWith("/chat/completions")) {
        modelPaths.push(url.pathname);
      }
      if (url.pathname === "/v1/chat/completions") {
        modelRequests += 1;
        if (modelUnavailable) return new Response("fixture unavailable", { status: 503 });
        const body = await request.json() as { messages: { content: string }[] };
        const prompt = body.messages[1]?.content ?? "";
        const v2EventId = /event:([0-9A-HJKMNP-TV-Z]{26})/.exec(prompt)?.[1];
        const v1EventId = /record ([A-Za-z0-9:_.-]+) from/.exec(prompt)?.[1];
        if (v2EventId === undefined && v1EventId === undefined) return new Response("invalid fixture prompt", { status: 400 });
        if (v1EventId !== undefined) {
          const subjectJson = /"subject":"((?:\\.|[^"])*)"/.exec(prompt)?.[1];
          if (subjectJson === undefined) return new Response("invalid fixture prompt", { status: 400 });
          const subject = JSON.parse(`"${subjectJson}"`) as string;
          return Response.json({
            id: "synthetic", object: "chat.completion", created: 1, model: "loopback",
            choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ claims: [{
              kind: "claim", subject, predicate: "employment.role", object: "orchard library collaborator",
              polarity: "positive", body: "Ada is an orchard library collaborator.", valid_from: null, valid_to: null,
              confidence: 0.7, sensitivity: "personal", event_ids: [v1EventId],
            }] }) } }],
            usage: { prompt_tokens: 10, completion_tokens: 10 },
          });
        }
        const eventId = v2EventId;
        const anchor = { event_id: eventId, start_utf16: 0, end_utf16: 3 };
        return Response.json({
          id: "synthetic", object: "chat.completion", created: 1, model: "loopback",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: modelWireJson({
            schema: "kizuki.producer-response/v2", mentions: [{ id: "m0", label: "Ada", anchor, candidate_refs: [] }], claims: [{
              id: "c0", subject: { kind: "mention", id: "m0" }, predicate: "employment.role",
              object: { kind: "literal", value: "orchard library collaborator" },
              perspective: { holder: null, speaker: null, addressee: null, mode: "asserted", interpretation: "explicit", anchors: [] },
              context: [], polarity: "positive", body: "Ada is an orchard library collaborator.", valid_from: null, valid_to: null,
              temporal_basis: "unknown", confidence: 0.7, sensitivity: "personal", anchors: [anchor],
            }],
          }, prompt) } }],
          usage: { prompt_tokens: 10, completion_tokens: 10 },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const endpoint = `http://127.0.0.1:${server.port}`;
  try {
    expect((await cli(env, "connect", "beeper", "--token-ref", "env:BEEPER_TOKEN", "--endpoint", endpoint)).exitCode).toBe(0);
    const enrolled = JSON.parse((await cli(env, "connect", "status", "--json")).stdout).data.connections[0];
    if (mode !== "legacy") {
      // This is a runtime composition fixture, not a policy-file custody test.
      // Grant through the trusted core seam so UID-mapped sandboxes do not
      // weaken or bypass the separate POSIX policy-file checks.
      const consent = openLedger(join(setup.vault, ".kizuki", "kizuki.db"));
      try {
        setSourceGrant(consent, {
          source_key: enrolled.source_key,
          expected_revision: 0,
          operation_id: mode === "model" ? "fixture-model-grant" : "fixture-local-grant",
          policy: {
          purposes: ["capture", "recall", "session", "derive", "extract", "export"],
          allowed_fields: ["text", "subjects", "attachments", "metadata"],
          retention: "persistent_owned_until_revoked",
          egress: mode === "model"
            ? { model_endpoint: `${endpoint}/v1/chat/completions`, model: "loopback", external_retention: "provider_managed" }
            : "local_only",
          sensitivity_floor: "public",
          },
        });
      } finally { consent.close(); }
    } else {
      // Historical pre-consent fixture only. Production enrollment always requires
      // consent; this row reconstructs an existing legacy connection at epoch zero.
      const historical = openLedger(join(setup.vault, ".kizuki", "kizuki.db"));
      try {
        historical.query("UPDATE connections SET consent_required=0 WHERE source_key=?").run(enrolled.source_key);
        expect(sourcePolicyEpoch(historical)).toBe(0);
      } finally { historical.close(); }
    }
    writeServeToml(
      setup.vault,
      `[ports.llm]\nid = "kizuki.llm.openai-compatible"\nbase_url = "${endpoint}/v1"\nmodel = "loopback"\ntimeout_ms = 1000\nmax_retries = 0\n`,
    );
    emit = 1;
    const served = await cli(env, "serve", "--once", "--no-http", "--json");
    expect(served.exitCode).toBe(0);
    const db = openLedger(join(setup.vault, ".kizuki", "kizuki.db"));
    try {
      const receipt = listRunReceipts(db, { limit: 20 }).find((item) => item.rail === "sync" && item.events_synced > 0);
      expect(receipt).toBeDefined();
      expect(receipt?.events_stored).toBeGreaterThan(0);
      if (mode === "local_only") {
        expect(receipt?.claims_extracted).toBe(0);
        expect(receipt?.model.calls).toBe(0);
        expect(modelRequests).toBe(0);
        expect(modelPaths).toEqual([]);
        expect(hasOrchardRole(db)).toBe(false);
      } else {
      expect(receipt?.claims_extracted).toBe(1);
      expect(receipt?.canon_writes).toBeGreaterThan(0);
      expect(receipt?.model.model_ref).toBe("kizuki.llm.openai-compatible:loopback@127.0.0.1");
      expect(receipt?.model.calls).toBe(1);
      expect(receipt?.model.input_tokens).toBe(10);
      expect(receipt?.model.output_tokens).toBe(10);
      expect(receipt?.claims_rejected).toEqual({});
      if (mode === "legacy") {
        expect(listClaims(db, { status: "live", limit: 20 }).some((claim) => claim.object === "orchard library collaborator")).toBe(true);
        expect(hasOrchardRole(db)).toBe(false);
        expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM claim_v2_support").get()!.n).toBe(0);
        expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM semantic_allocations").get()!.n).toBe(0);
        expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM source_grants").get()!.n).toBe(0);
        expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM source_event_bindings").get()!.n).toBe(0);
      } else expect(hasOrchardRole(db)).toBe(true);
      expect(listCanonReceipts(db, { limit: 20 }).some((item) => item.writer === "loop")).toBe(true);
      expect(modelPaths).toEqual(["/v1/chat/completions"]);
      }
    } finally {
      db.close();
    }
    if (mode === "local_only") {
      const captured = await cli(env, "query", "orchard");
      expect(captured.exitCode).toBe(0);
      expect(captured.stdout).toContain("Ada joined the orchard library project");
      expect(captured.stdout).not.toContain("orchard library collaborator");
      return;
    }
    const queried = await cli(env, "query", "orchard library collaborator");
    expect(queried.exitCode).toBe(0);
    expect(queried.stdout).toContain("orchard");
    expect(queried.stdout).toContain("collaborator");
    emit = 2;
    if (mode === "model") {
      writeServeToml(
        setup.vault,
        `[ports.llm]\nid = "kizuki.llm.openai-compatible"\nbase_url = "${endpoint}/v1"\nmodel = "other-model"\ntimeout_ms = 1000\nmax_retries = 0\n`,
      );
      expect((await cli(env, "serve", "--once", "--no-http", "--json")).exitCode).toBe(0);
      expect(modelRequests).toBe(1);
      expect(modelPaths).toEqual(["/v1/chat/completions"]);
      writeServeToml(
        setup.vault,
        `[ports.llm]\nid = "kizuki.llm.openai-compatible"\nbase_url = "${endpoint}/other"\nmodel = "loopback"\ntimeout_ms = 1000\nmax_retries = 0\n`,
      );
      expect((await cli(env, "serve", "--once", "--no-http", "--json")).exitCode).toBe(0);
      expect(modelRequests).toBe(1);
      expect(modelPaths).toEqual(["/v1/chat/completions"]);
      writeServeToml(
        setup.vault,
        `[ports.llm]\nid = "kizuki.llm.openai-compatible"\nbase_url = "${endpoint}/v1"\nmodel = "loopback"\ntimeout_ms = 1000\nmax_retries = 0\n`,
      );
    }
    modelUnavailable = true;
    expect((await cli(env, "serve", "--once", "--no-http", "--json")).exitCode).toBe(0);
    const afterUnavailable = openLedger(join(setup.vault, ".kizuki", "kizuki.db"));
    try {
      const receipts = listRunReceipts(afterUnavailable, { rail: "sync", limit: 20 });
      const latest = receipts.at(-1);
      expect(latest?.model.unavailable).toBe(1);
      expect(latest?.model.calls).toBe(1);
    } finally {
      afterUnavailable.close();
    }
    const doctor = await cli(env, "doctor");
    expect(doctor.stdout).toContain("unavailable=1");
  } finally {
    await server.stop(true);
  }
}

test("the shipped HTTP model consumer writes searchable canon for an explicitly historical unbound epoch-zero source", () => exerciseModelJourney("legacy"), 30_000);
test("new source enrollment with a local_only grant refuses a generic loopback HTTP model", () => exerciseModelJourney("local_only"), 30_000);
test("an exact source model grant binds the shipped HTTP runtime and mismatched destinations stay offline", () => exerciseModelJourney("model"), 30_000);

test("a malformed model degrades daemon capture and fails strict foreground acquisition without leaking secrets", () => {
  const setup = tempVault();
  const canary = "synthetic-model-secret";
  const env = { ...setup.env, MODEL_KEY: canary };
  writeServeToml(
    setup.vault,
    '[ports.llm]\nid = "kizuki.llm.openai-compatible"\nmodel = "string-is-not-a-binding"\nsecret_ref = "env:MODEL_KEY"\n',
  );
  const command = runCli(env, "serve", "--once", "--no-http");
  expect(command.exitCode).toBe(0);
  expect(command.stderr).not.toContain(canary);
  const foreground = runCli(env, "serve", "run", "sync", "--json");
  expect(foreground.exitCode).toBe(1);
  expect(JSON.parse(foreground.stdout).data.errors).toEqual(["rail runtime acquisition failed"]);
  expect(JSON.stringify([command, foreground])).not.toContain(canary);
  const db = openLedger(join(setup.vault, ".kizuki", "kizuki.db"));
  try {
    expect(listCanonReceipts(db, { limit: 20 })).toEqual([]);
    const receipts = listRunReceipts(db, { rail: "sync", limit: 10 });
    expect(receipts[0]!.status).toBe("degraded");
    expect(receipts[0]!.errors).toContain("model configuration unavailable");
    expect(receipts[1]!.status).toBe("failed");
  } finally {
    db.close();
  }
}, 15_000);

test("offline serve keeps the host retrieval capability bound for recovery sweeps", async () => {
  const setup = tempVault();
  const db = openLedger(join(setup.vault, ".kizuki", "kizuki.db"));
  const temporary = temporaryPortContext(DIRECT_RETRIEVAL_DESCRIPTOR);
  const retrieval = new ReferenceRetrievalPort(temporary.ctx);
  const runtime = await createServeRuntime({ db, vaultPath: setup.vault,
    store: new ConnectionStateStore(join(setup.vault, ".kizuki")),
    env: setup.env, err: () => {}, retrieval });
  try {
    expect(runtime.hooks.model_ref).toBeNull();
    expect(runtime.hooks.producer).toBeUndefined();
    expect(runtime.hooks.claims?.retrieval).toBe(retrieval);
    await runtime.close();
    // The caller owns the shared retrieval lifetime; closing model bindings leaves it usable.
    expect((await retrieval.health()).status).toBe("ready");
  } finally { await runtime.close(); await retrieval.close(); temporary.cleanup(); db.close(); }
});

test("stopping a daemon during host retrieval refresh cancels the wait and records the stop before further derived work", async () => {
  const setup = tempVault();
  const db = openLedger(join(setup.vault, ".kizuki", "kizuki.db"));
  const temporary = temporaryPortContext(DIRECT_RETRIEVAL_DESCRIPTOR);
  let enter!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  let refreshed = false;
  let seenSignal: AbortSignal | undefined;
  const retrieval = Object.assign(new ReferenceRetrievalPort(temporary.ctx), {
    rebuildFromDocuments: async (_docs: unknown, options?: { signal?: AbortSignal }) => {
      seenSignal = options?.signal;
      enter();
      await withAbortSignal(new Promise<void>(() => {}), seenSignal);
      refreshed = true;
    },
  });
  const stop = new AbortController();
  try {
    const daemon = runServeDaemon(db, setup.vault, {
      once: true, rails: ["retrieval-sweep"], http: false, signal: stop.signal,
      acquireRuntime: ({ signal }) => createServeRuntime({ db, vaultPath: setup.vault,
        store: new ConnectionStateStore(join(setup.vault, ".kizuki")), env: setup.env, err: () => {}, retrieval, signal }),
    });
    await entered;
    stop.abort();
    await daemon;
    expect(seenSignal?.aborted).toBe(true);
    expect(refreshed).toBe(false);
    expect(listRunReceipts(db)).toMatchObject([{ status: "stopped", stopped: "serve:stop_requested", errors: [] }]);
  } finally { await retrieval.close(); temporary.cleanup(); db.close(); }
});

test("the daemon's rail hooks carry the same embedding-configured fact doctor and serve status read", async () => {
  const setup = tempVault();
  const db = openLedger(join(setup.vault, ".kizuki", "kizuki.db"));
  const open = () => createServeRuntime({ db, vaultPath: setup.vault,
    store: new ConnectionStateStore(join(setup.vault, ".kizuki")), env: setup.env, err: () => {} });
  try {
    const none = await open();
    expect(none.hooks.embedding_configured).toBe(false);
    await none.close();
    writeServeToml(setup.vault, '[ports]\nembedding = "kizuki.embedding.gguf"\n');
    const gguf = await open();
    expect(gguf.hooks.embedding_configured).toBe(true);
    await gguf.close();
    writeServeToml(setup.vault, '[ports]\nembedding = "kizuki.embedding.unknown"\n');
    const unreadable = await open();
    expect(unreadable.hooks.embedding_configured).toBe(false);
    await unreadable.close();
  } finally { db.close(); }
});

test("serve refresh propagates configured retrieval max_text_bytes to the rebuild source byte budget", async () => {
  const setup = tempVault();
  const db = openLedger(join(setup.vault, ".kizuki", "kizuki.db"));
  const temporary = temporaryPortContext(DIRECT_RETRIEVAL_DESCRIPTOR);
  let calls = 0;
  const retrieval = Object.assign(new ReferenceRetrievalPort(temporary.ctx), {
    rebuildFromDocuments: async (_docs: Iterable<RetrievalDoc>) => {
      calls += 1;
    },
  });
  try {
    // Sparse file exceeding DEFAULT_REBUILD_BUDGET.max_source_bytes (64 MiB), skipped as oversize during canon parse.
    const oversized = join(setup.vault, "oversized-budget-probe.md");
    writeFileSync(oversized, "");
    truncateSync(oversized, 64 * 1024 * 1024 + 1);

    const runtime = await createServeRuntime({
      db,
      vaultPath: setup.vault,
      store: new ConnectionStateStore(join(setup.vault, ".kizuki")),
      env: setup.env,
      err: () => {},
      retrieval,
    });
    try {
      const withoutOverride = await runtime.hooks.refresh!();
      expect(withoutOverride.degraded).toContain("retrieval refresh unavailable");
      expect(calls).toBe(0);

      writeServeToml(
        setup.vault,
        '[ports.retrieval]\nid = "kizuki.retrieval.embedded-pg"\nmax_text_bytes = 134217728\n',
      );
      const withOverride = await runtime.hooks.refresh!();
      expect(withOverride.degraded).not.toContain("retrieval refresh unavailable");
      expect(calls).toBe(1);
    } finally {
      await runtime.close();
    }
  } finally {
    await retrieval.close();
    temporary.cleanup();
    db.close();
  }
});

test("serve refresh runs on cold port, skips unchanged back-to-back calls, invalidates on mutation, and never caches failures", async () => {
  const setup = tempVault();
  const db = openLedger(join(setup.vault, ".kizuki", "kizuki.db"));
  const temporary = temporaryPortContext(DIRECT_RETRIEVAL_DESCRIPTOR);
  let calls = 0;
  let lastDocIds: string[] = [];
  let shouldFail = false;
  const retrieval = Object.assign(new ReferenceRetrievalPort(temporary.ctx), {
    rebuildFromDocuments: async (docs: Iterable<RetrievalDoc>) => {
      calls += 1;
      if (shouldFail) throw new Error("synthetic retrieval failure");
      lastDocIds = [...docs].map((doc) => doc.doc_id);
    },
  });
  const openRuntime = () =>
    createServeRuntime({
      db,
      vaultPath: setup.vault,
      store: new ConnectionStateStore(join(setup.vault, ".kizuki")),
      env: setup.env,
      err: () => {},
      retrieval,
    });
  try {
    // Allow initial vault files to leave the 2-second racy window so canonFilesStamp settles.
    setSystemTime(Date.now() + 2_100);

    const firstRuntime = await openRuntime();
    try {
      // First call on a port instance always executes rebuildFromDocuments.
      const first = await firstRuntime.hooks.refresh!();
      expect(first.degraded).not.toContain("retrieval refresh unavailable");
      expect(calls).toBe(1);

      // Immediate back-to-back call with unchanged DB and canon skips rebuildFromDocuments.
      const second = await firstRuntime.hooks.refresh!();
      expect(second.degraded).not.toContain("retrieval refresh unavailable");
      expect(calls).toBe(1);
    } finally {
      await firstRuntime.close();
    }

    // A fresh runtime sharing the same retrieval port instance still sees the settled stamp.
    const secondRuntime = await openRuntime();
    try {
      const third = await secondRuntime.hooks.refresh!();
      expect(third.degraded).not.toContain("retrieval refresh unavailable");
      expect(calls).toBe(1);

      // Mutating the ledger invalidates the stamp and triggers a rebuild carrying the new event.
      const captured = accept(db, {
        schema: "kizuki.event/v1",
        connector_id: "fixture",
        source_record_id: "refresh-invalidation-1",
        kind: "message",
        occurred_at: "2026-09-04T10:00:00Z",
        observed_at: "2026-09-04T10:00:01Z",
        text: "Synthetic event invalidating retrieval refresh cache.",
        subjects: [],
        sensitivity_hint: "public",
        deleted: false,
        attachments: [],
        metadata: {},
      });
      expect(captured.status).toBe("stored");
      if (captured.status !== "stored") throw new Error("capture failed");

      const afterCapture = await secondRuntime.hooks.refresh!();
      expect(afterCapture.degraded).not.toContain("retrieval refresh unavailable");
      expect(calls).toBe(2);
      expect(lastDocIds).toContain(`event:${captured.event.event_id}`);

      // Back-to-back after successful rebuild skips again.
      await secondRuntime.hooks.refresh!();
      expect(calls).toBe(2);

      // A failed rebuild must never stamp the cache, so the next refresh retries without further mutation.
      const secondCapture = accept(db, {
        schema: "kizuki.event/v1",
        connector_id: "fixture",
        source_record_id: "refresh-invalidation-2",
        kind: "message",
        occurred_at: "2026-09-04T10:05:00Z",
        observed_at: "2026-09-04T10:05:01Z",
        text: "Synthetic event during transient retrieval failure.",
        subjects: [],
        sensitivity_hint: "public",
        deleted: false,
        attachments: [],
        metadata: {},
      });
      expect(secondCapture.status).toBe("stored");
      shouldFail = true;
      const failed = await secondRuntime.hooks.refresh!();
      expect(failed.degraded).toContain("retrieval refresh unavailable");
      expect(calls).toBe(3);

      shouldFail = false;
      const recovered = await secondRuntime.hooks.refresh!();
      expect(recovered.degraded).not.toContain("retrieval refresh unavailable");
      expect(calls).toBe(4);
      if (secondCapture.status === "stored") {
        expect(lastDocIds).toContain(`event:${secondCapture.event.event_id}`);
      }
    } finally {
      await secondRuntime.close();
    }
  } finally {
    setSystemTime();
    await retrieval.close();
    temporary.cleanup();
    db.close();
  }
});

test("serve refresh measures the recheck from completion and discards unverified stamps", async () => {
  const setup = tempVault();
  const db = openLedger(join(setup.vault, ".kizuki", "kizuki.db"));
  const temporary = temporaryPortContext(DIRECT_RETRIEVAL_DESCRIPTOR);
  let calls = 0;
  let duration = 31 * 60_000;
  const retrieval = Object.assign(new ReferenceRetrievalPort(temporary.ctx), {
    rebuildFromDocuments: async () => {
      calls += 1;
      setSystemTime(Date.now() + duration);
    },
  });
  try {
    const runtime = await createServeRuntime({ db, vaultPath: setup.vault,
      store: new ConnectionStateStore(join(setup.vault, ".kizuki")), env: setup.env, err: () => {}, retrieval });
    const refreshAt = async (now: number) => {
      setSystemTime(now);
      expect((await runtime.hooks.refresh!()).degraded).not.toContain("retrieval refresh unavailable");
      return calls;
    };
    try {
      expect(await refreshAt(Date.now() + 3_000)).toBe(1);
      const completedAt = Date.now();
      const due = completedAt + 30 * 60_000;
      duration = 0;
      expect(await refreshAt(completedAt)).toBe(1);
      expect(await refreshAt(due - 1)).toBe(1);
      expect(await refreshAt(due)).toBe(2);

      // A file inside the racy window prevents stamping. Removing it restores
      // the original signature, which cannot vouch for the latest rebuild.
      const transient = join(setup.vault, "transient.md");
      writeFileSync(transient, "---\nstatus: archived\n---\n");
      expect(await refreshAt(statSync(transient).ctimeMs)).toBe(3);
      rmSync(transient);
      expect(await refreshAt(due + 1)).toBe(4);

      // A rebuild across a backward clock step must not be cached.
      duration = -1;
      expect(await refreshAt(due)).toBe(5);
      duration = 0;
      expect(await refreshAt(due)).toBe(6);
    } finally { await runtime.close(); }
  } finally {
    setSystemTime();
    await retrieval.close();
    temporary.cleanup();
    db.close();
  }
});
