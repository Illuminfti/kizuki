import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import {
  PortError,
  budgetDay,
  inspectSourceGrant,
  readDailyBudget,
  runRail,
  setSourceGrant,
  type SourceGrantPolicy,
} from "@kizuki/core";
import { openLedger } from "@kizuki/core/testing";
import {
  CHATGPT_SUBSCRIPTION_PROVIDER_ID,
  CHATGPT_SUBSCRIPTION_SCOPES,
  chatGptStorePaths,
  inspectChatGptSubscriptionStatus,
  readChatGptTokens,
  updateChatGptHealthState,
} from "@kizuki/llm/chatgpt-subscription";
import { createAppHost } from "../src/app/host";
import { runConnectConsent } from "../src/commands/connect-consent";
import { doctorCommand } from "../src/commands/doctor";
import type { CliIo } from "../src/commands/index";
import { createModelCommand } from "../src/commands/model";
import { createServeRuntime, inspectModelBinding } from "../src/serve-runtime-llm";
import { createHelpers } from "./helpers";
import { modelWireJson } from "./world-model-completion";

setDefaultTimeout(30_000);

const helpers = createHelpers();
const servers: Array<{ stop(close?: boolean): void }> = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  helpers.cleanup();
});

function startMockServer(handler: (request: Request) => Response | Promise<Response>): {
  readonly baseUrl: string;
} {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  servers.push(server);
  return { baseUrl: `http://127.0.0.1:${server.port}` };
}

async function hitCallback(url: string): Promise<Response> {
  return fetch(url, { method: "GET", redirect: "error" });
}

function makeIo(env: Record<string, string | undefined>, vaultOverride: string | null): {
  readonly io: CliIo;
  readonly stdout: string[];
  readonly stderr: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      env,
      vaultOverride,
      stdinIsTTY: false,
      stdoutIsTTY: false,
      stderrIsTTY: false,
      out: (line) => stdout.push(line),
      err: (line) => stderr.push(line),
      prompt: async () => "",
    },
  };
}

function responsesSse(text: string, model = "gpt-5.4-mini", inputTokens = 120, outputTokens = 45): Response {
  const mid = Math.max(1, Math.floor(text.length / 2));
  const payload =
    `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: text.slice(0, mid) })}\n\n` +
    `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: text.slice(mid) })}\n\n` +
    `event: response.completed\ndata: ${JSON.stringify({
      type: "response.completed",
      response: { model, usage: { input_tokens: inputTokens, output_tokens: outputTokens } },
    })}\n\n`;
  return new Response(payload, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function extractPromptTextFromResponsesBody(body: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof body["instructions"] === "string") parts.push(body["instructions"]);
  const input = body["input"];
  if (Array.isArray(input)) {
    for (const item of input) {
      if (item && typeof item === "object" && Array.isArray((item as { content?: unknown }).content)) {
        for (const block of (item as { content: Array<{ text?: unknown }> }).content) {
          if (typeof block?.text === "string") parts.push(block.text);
        }
      }
    }
  }
  return parts.join("\n");
}

function fakeJwt(claims: Record<string, unknown>): string {
  const h = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${h}.${p}.sig`;
}

describe("CLI, runtime, source consent, doctor, and Local App integration for ChatGPT subscription (#1127)", () => {
  test("full lifecycle: login -> grant revision required -> scrubbed/fenced extraction + daily budget -> doctor/status -> logout stops rails", async () => {
    const setup = helpers.tempVault();
    const credsDir = helpers.tempDir("kizuki-cli-chatgpt-creds-");
    const env = { ...setup.env, KIZUKI_CREDENTIALS_DIR: credsDir };
    const secretInNote = "Bearer synthetic-secret-bearer-token-987654321";
    writeFileSync(
      join(setup.notes, "ada.md"),
      `Ada leads the orchard library project.\nDebug header: ${secretInNote}\n`,
    );

    const seenResponsesRequests: Array<{ auth: string | null; body: Record<string, unknown>; prompt: string }> = [];
    let revokeCount = 0;

    const mockServer = startMockServer(async (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/oauth/token") {
        return Response.json({
          access_token: "synthetic-cli-access-token",
          refresh_token: "synthetic-cli-refresh-token",
          token_type: "Bearer",
          expires_in: 3600,
          scope: CHATGPT_SUBSCRIPTION_SCOPES.join(" "),
          id_token: fakeJwt({
            sub: "user_cli_01",
            email: "owner@example.test",
            "https://api.openai.com/auth": { chatgpt_plan_type: "plus" },
          }),
        });
      }
      if (url.pathname === "/api/accounts/oauth/revoke") {
        revokeCount += 1;
        return new Response(null, { status: 200 });
      }
      if (url.pathname === "/v1/responses") {
        const body = (await request.json()) as Record<string, unknown>;
        const prompt = extractPromptTextFromResponsesBody(body);
        seenResponsesRequests.push({ auth: request.headers.get("authorization"), body, prompt });
        const eventId = /event:([0-9A-HJKMNP-TV-Z]{26})/.exec(prompt)?.[1];
        if (eventId === undefined) {
          return responsesSse("OK", "gpt-5.4-mini", 10, 2);
        }
        const anchor = { event_id: eventId, start_utf16: 0, end_utf16: 3 };
        const json = modelWireJson(
          {
            schema: "kizuki.producer-response/v2",
            mentions: [{ id: "m0", label: "Ada", anchor, candidate_refs: [] }],
            claims: [
              {
                id: "c0",
                subject: { kind: "mention", id: "m0" },
                predicate: "employment.role",
                object: { kind: "literal", value: "orchard library lead" },
                body: "Ada leads the orchard library project.",
                polarity: "positive",
                perspective: {
                  holder: null,
                  speaker: null,
                  addressee: null,
                  mode: "asserted",
                  interpretation: "explicit",
                  anchors: [],
                },
                context: [],
                valid_from: null,
                valid_to: null,
                temporal_basis: "unknown",
                confidence: 0.7,
                sensitivity: "private",
                anchors: [anchor],
              },
            ],
          },
          prompt,
        );
        return responsesSse(json, "gpt-5.4-mini", 180, 64);
      }
      return new Response("not found", { status: 404 });
    });

    const endpoints = {
      issuer: mockServer.baseUrl,
      responsesEndpoint: `${mockServer.baseUrl}/v1/responses`,
    };

    const cmd = createModelCommand({
      endpoints,
      openUrl: async (raw) => {
        const auth = new URL(raw);
        const redirect = new URL(auth.searchParams.get("redirect_uri")!);
        redirect.searchParams.set("code", "synthetic-cli-auth-code");
        redirect.searchParams.set("state", auth.searchParams.get("state")!);
        await hitCallback(redirect.href);
      },
    });

    // 1. Login with ChatGPT
    const loginRun = makeIo(env, setup.vault);
    const loginCode = await cmd.run(loginRun.io, ["login", "chatgpt", "--model", "gpt-5.4-mini", "--json"]);
    expect(loginCode).toBe(0);
    const loginEnvelope = JSON.parse(loginRun.stdout.join("\n"));
    expect(loginEnvelope.status).toBe("ok");
    expect(loginEnvelope.data.provider).toBe(CHATGPT_SUBSCRIPTION_PROVIDER_ID);
    expect(loginEnvelope.data.retention_class).toBe("logged_and_trained");
    expect(loginEnvelope.data.vault_configured).toBe(true);
    expect(loginEnvelope.data.status.signedIn).toBe(true);
    expect(loginRun.stderr.join("\n")).toContain("logged_and_trained");

    // Tokens NEVER in serve.toml or stdout/stderr.
    const serveToml = readFileSync(join(setup.vault, ".kizuki", "serve.toml"), "utf8");
    expect(serveToml).toContain(`id = "${CHATGPT_SUBSCRIPTION_PROVIDER_ID}"`);
    expect(serveToml).toContain('retention = "logged_and_trained"');
    expect(serveToml).not.toContain("synthetic-cli-access-token");
    expect(serveToml).not.toContain("synthetic-cli-refresh-token");
    expect(serveToml).not.toContain("secret_ref");
    expect(loginRun.stdout.join("\n")).not.toContain("synthetic-cli-access-token");
    expect(loginRun.stderr.join("\n")).not.toContain("synthetic-cli-access-token");

    // 2. Enroll markdown source and grant with zero_retention -> MUST NOT send to ChatGPT subscription!
    const connected = helpers.runCli(env, "connect", "markdown-folder", "--source", setup.notes);
    expect(connected.exitCode, connected.stderr).toBe(0);
    const sourceKey = connected.stdout.match(/source=([0-9A-HJKMNP-TV-Z]{26})/)![1]!;

    const basePolicy: Omit<SourceGrantPolicy, "egress"> = {
      purposes: ["capture", "recall", "session", "correction", "audit", "derive", "extract", "export"],
      allowed_fields: ["text", "subjects", "metadata"],
      retention: "persistent_owned_until_revoked",
      sensitivity_floor: "private",
    };

    // Grant revision 1 with zero_retention -> refused for logged_and_trained ChatGPT subscription.
    const zeroPolicyFile = join(setup.root, "policy-zero.json");
    writeFileSync(
      zeroPolicyFile,
      JSON.stringify({
        ...basePolicy,
        egress: {
          model_endpoint: `${mockServer.baseUrl}/v1/responses`,
          model: "gpt-5.4-mini",
          external_retention: "zero_retention",
        },
      }),
      { mode: 0o600 },
    );
    const grantZeroIo = makeIo(env, setup.vault);
    expect(
      await runConnectConsent(grantZeroIo.io, [
        "grant",
        "--source",
        sourceKey,
        "--policy",
        zeroPolicyFile,
        "--expected-revision",
        "0",
        "--operation-id",
        "grant-zero-1",
      ]),
    ).toBe(0);
    expect(grantZeroIo.stdout.join("\n")).toContain("logged_and_trained");
    expect(grantZeroIo.stdout.join("\n")).toContain("requires a new source grant revision");

    // Backfill source into ledger.
    const backfill = helpers.runCli(env, "backfill", "markdown-folder", "--source", sourceKey);
    expect(backfill.exitCode, backfill.stderr).toBe(0);

    // Run sync rail under zero_retention grant -> 0 model calls!
    const db1 = openLedger(join(setup.vault, ".kizuki", "kizuki.db"));
    try {
      const { ConnectionStateStore } = await import("@kizuki/core");
      const store = new ConnectionStateStore(join(setup.vault, ".kizuki"));
      const rt1 = await createServeRuntime({
        db: db1,
        vaultPath: setup.vault,
        store,
        env,
        err: () => {},
        chatgptOptions: { endpoints },
      });
      try {
        const receipt1 = await runRail(db1, setup.vault, "sync", { hooks: rt1.hooks });
        expect(receipt1.model.calls).toBe(0);
        expect(seenResponsesRequests).toHaveLength(0);
      } finally {
        await rt1.close();
      }

      // 3. Grant revision 2 accepting logged_and_trained on the ChatGPT Responses endpoint -> extraction runs!
      setSourceGrant(db1, {
        source_key: sourceKey,
        expected_revision: 1,
        operation_id: "grant-chatgpt-sub-2",
        policy: {
          ...basePolicy,
          egress: {
            model_endpoint: `${mockServer.baseUrl}/v1/responses`,
            model: "gpt-5.4-mini",
            external_retention: "logged_and_trained",
          },
        },
      });
      expect(inspectSourceGrant(db1, sourceKey)?.revision).toBe(2);

      const rt2 = await createServeRuntime({
        db: db1,
        vaultPath: setup.vault,
        store,
        env,
        err: () => {},
        chatgptOptions: { endpoints },
      });
      try {
        const receipt2 = await runRail(db1, setup.vault, "sync", { hooks: rt2.hooks });
        expect(receipt2.status).toBe("ok");
        expect(receipt2.model.calls).toBeGreaterThanOrEqual(1);
        expect(receipt2.claims_extracted).toBeGreaterThanOrEqual(1);
        expect(receipt2.canon_writes).toBeGreaterThanOrEqual(1);
      } finally {
        await rt2.close();
      }

      // Verify pre-egress scrubber & nonce fence remained active on the Responses payload!
      expect(seenResponsesRequests.length).toBeGreaterThanOrEqual(1);
      const sent = seenResponsesRequests[0]!;
      expect(sent.auth).toBe("Bearer synthetic-cli-access-token");
      expect(sent.body).toMatchObject({ model: "gpt-5.4-mini", store: false, stream: true });
      expect(sent.prompt).toContain("<<<KZ-QUOTE ");
      expect(sent.prompt).toContain("[redacted:bearer]");
      expect(sent.prompt).not.toContain("synthetic-secret-bearer-token-987654321");

      // Verify daily budget ledger recorded calls and output tokens!
      const today = budgetDay(new Date().toISOString());
      expect(readDailyBudget(db1, today, "model_calls_per_day")).toBeGreaterThanOrEqual(1);
      expect(readDailyBudget(db1, today, "model_output_tokens_per_day")).toBeGreaterThanOrEqual(64);
    } finally {
      db1.close();
    }

    // 4. Simulate rate-limit backoff state and verify `doctor` & `model status` report honestly with zero secrets.
    const untilIso = new Date(Date.now() + 300_000).toISOString();
    updateChatGptHealthState(
      {
        rate_limited_until: untilIso,
        usage_cap_reached: true,
        last_error_code: "usage_limit_reached",
        last_error_at: new Date().toISOString(),
      },
      { env },
    );

    const statusIo = makeIo(env, setup.vault);
    expect(await cmd.run(statusIo.io, ["status", "--json"])).toBe(0);
    const statusJson = JSON.parse(statusIo.stdout.join("\n"));
    expect(statusJson.data.selection.kind).toBe("chatgpt_subscription");
    expect(statusJson.data.chatgpt_subscription.signedIn).toBe(true);
    expect(statusJson.data.chatgpt_subscription.rateLimited).toBe(true);
    expect(statusJson.data.chatgpt_subscription.usageCapReached).toBe(true);
    expect(statusJson.data.daily_budget.calls_used).toBeGreaterThanOrEqual(1);
    expect(statusJson.data.terms_disclosure).toContain("logged_and_trained");
    expect(statusIo.stdout.join("\n")).not.toContain("synthetic-cli-access-token");

    const doctorIo = makeIo(env, setup.vault);
    const doctorExit = await doctorCommand.run(doctorIo.io, []);
    expect(doctorExit).toBe(0);
    const doctorOut = doctorIo.stdout.join("\n");
    expect(doctorOut).toContain("chatgpt-subscription configured=yes signed_in=yes");
    expect(doctorOut).toContain("rate_limited=yes");
    expect(doctorOut).toContain("usage_cap=yes");
    expect(doctorOut).toContain("retention=logged_and_trained");
    expect(doctorOut).toContain("ChatGPT subscription data terms differ from API zero-retention routing");
    expect(doctorOut).not.toContain("synthetic-cli-access-token");

    // 5. Logout revokes tokens, removes credential file, and disables model rails in serve.toml.
    const logoutIo = makeIo(env, setup.vault);
    expect(await cmd.run(logoutIo.io, ["logout", "chatgpt", "--json"])).toBe(0);
    const logoutJson = JSON.parse(logoutIo.stdout.join("\n"));
    expect(logoutJson.data.revoked_remote).toBe(true);
    expect(logoutJson.data.tokens_deleted).toBe(true);
    expect(logoutJson.data.vault_model_disabled).toBe(true);
    expect(revokeCount).toBe(2);
    expect(readChatGptTokens({ env })).toBeNull();
    expect(inspectChatGptSubscriptionStatus({ env }).signedIn).toBe(false);
    expect(existsSync(chatGptStorePaths({ env }).tokensPath)).toBe(false);

    const afterLogoutToml = readFileSync(join(setup.vault, ".kizuki", "serve.toml"), "utf8");
    expect(afterLogoutToml).toContain('id = "kizuki.llm.none"');
    expect(afterLogoutToml).not.toContain(CHATGPT_SUBSCRIPTION_PROVIDER_ID);

    // Next sync rail has model_ref === null (rails stopped cleanly).
    const db2 = openLedger(join(setup.vault, ".kizuki", "kizuki.db"));
    try {
      const { ConnectionStateStore } = await import("@kizuki/core");
      const rt3 = await createServeRuntime({
        db: db2,
        vaultPath: setup.vault,
        store: new ConnectionStateStore(join(setup.vault, ".kizuki")),
        env,
        err: () => {},
      });
      try {
        expect(rt3.hooks.model_ref).toBeNull();
        expect(rt3.hooks.producer).toBeUndefined();
      } finally {
        await rt3.close();
      }
    } finally {
      db2.close();
    }
  });

  test("Local App host exposes ChatGPT sign-in, test, logged_and_trained source consent, and sign-out", async () => {
    const setup = helpers.tempVault();
    const credsDir = helpers.tempDir("kizuki-app-chatgpt-creds-");
    const env = { ...setup.env, KIZUKI_CREDENTIALS_DIR: credsDir };
    writeFileSync(join(setup.notes, "grace.md"), "Grace works on compiler tooling.");

    const mockServer = startMockServer(async (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/oauth/token") {
        return Response.json({
          access_token: "synthetic-app-sub-access",
          refresh_token: "synthetic-app-sub-refresh",
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      if (url.pathname === "/api/accounts/oauth/revoke") {
        return new Response(null, { status: 200 });
      }
      if (url.pathname === "/v1/responses") {
        return responsesSse("OK", "gpt-5.4-mini", 12, 3);
      }
      return new Response("not found", { status: 404 });
    });

    const host = createAppHost(
      {
        env,
        vaultOverride: setup.vault,
        stdinIsTTY: false,
        stdoutIsTTY: false,
        stderrIsTTY: false,
        out() {},
        err() {},
        prompt: async () => "",
      },
      {
        chatgpt: {
          openUrl: async (raw) => {
            const auth = new URL(raw);
            const redirect = new URL(auth.searchParams.get("redirect_uri")!);
            redirect.searchParams.set("code", "synthetic-app-code");
            redirect.searchParams.set("state", auth.searchParams.get("state")!);
            await hitCallback(redirect.href);
          },
          portOptions: {
            credentialsDir: credsDir,
            endpoints: {
              issuer: mockServer.baseUrl,
              responsesEndpoint: `${mockServer.baseUrl}/v1/responses`,
            },
          },
        },
      },
    );

    const call = async (route: string, body: unknown = {}) => {
      const res = await host.handle(
        new Request(`http://127.0.0.1/app/v1/${route}`, {
          method: "POST",
          body: JSON.stringify(body),
        }),
      );
      return (await res.json()) as any;
    };
    const settle = async (id: string) => {
      for (let i = 0; i < 300; i += 1) {
        const job = (await call("operation", { id })).data;
        if (job.state !== "running") return job;
        await Bun.sleep(10);
      }
      throw new Error("app operation timed out");
    };

    try {
      // Invalid model name is rejected synchronously with invalid_request.
      const invalid = await call("model_chatgpt_login", { model: "bad model with spaces" });
      expect(invalid).toEqual({ ok: false, error: { code: "invalid_request", retryable: false } });

      // Sign in via App operation.
      const loginOp = await settle((await call("model_chatgpt_login", { model: "gpt-5.4-mini" })).data.operation_id);
      expect(loginOp.state).toBe("succeeded");
      expect(loginOp.result.chatgpt_subscription.signed_in).toBe(true);
      expect(loginOp.result.chatgpt_subscription.retention_class).toBe("logged_and_trained");

      const status = (await call("model_status")).data;
      expect(status.selection.kind).toBe("chatgpt_subscription");
      expect(status.selection.retention).toBe("logged_and_trained");
      expect(status.credential).toBe("configured");
      expect(status.subscription.signed_in).toBe(true);
      expect(JSON.stringify(status)).not.toContain("synthetic-app-sub-access");
      expect(JSON.stringify(status)).not.toContain("synthetic-app-sub-refresh");

      // Connection test succeeds over Responses API.
      const tested = await settle((await call("model_test", { expected_revision: status.revision })).data.operation_id);
      expect(tested.state).toBe("succeeded");

      // Enroll source + local consent + grant model consent -> records external_retention: logged_and_trained.
      const enrolled = await settle((await call("enroll", { provider: "markdown", path: setup.notes })).data.operation_id);
      const sourceKey = enrolled.result.source_key;
      const localPolicy: SourceGrantPolicy = {
        purposes: ["capture", "recall", "session", "correction", "audit", "derive", "extract", "export"],
        allowed_fields: ["text", "subjects", "metadata"],
        retention: "persistent_owned_until_revoked",
        egress: "local_only",
        sensitivity_floor: "private",
      };
      expect((await call("consent", { source_key: sourceKey, expected_revision: 0, operation_id: "app-sub-1", policy: localPolicy })).ok).toBe(true);
      expect(
        (
          await call("source_model_consent", {
            source_key: sourceKey,
            expected_revision: 1,
            expected_model_revision: status.revision,
            operation_id: "app-sub-2",
            allow: true,
          })
        ).ok,
      ).toBe(true);

      const db = openLedger(join(setup.vault, ".kizuki", "kizuki.db"));
      try {
        const grant = inspectSourceGrant(db, sourceKey);
        expect(grant?.policy.egress).toEqual({
          model_endpoint: `${mockServer.baseUrl}/v1/responses`,
          model: "gpt-5.4-mini",
          external_retention: "logged_and_trained",
        });
      } finally {
        db.close();
      }
      expect((await call("sources")).data.sources[0].model_consent).toBe("current");

      // Sign out via App operation -> revokes, deletes tokens, turns model off.
      const logoutOp = await settle((await call("model_chatgpt_logout")).data.operation_id);
      expect(logoutOp.state).toBe("succeeded");
      const afterLogout = (await call("model_status")).data;
      expect(afterLogout.selection).toEqual({ kind: "none" });
      expect(readChatGptTokens({ credentialsDir: credsDir })).toBeNull();
    } finally {
      await host.close();
    }
  });

  test("implementation never reads or references external Codex CLI auth stores", () => {
    const llmSubDir = join(import.meta.dir, "../../llm/src/chatgpt-subscription");
    const files = [
      ...readdirSync(llmSubDir).map((name) => join(llmSubDir, name)),
      join(import.meta.dir, "../src/commands/model.ts"),
      join(import.meta.dir, "../src/serve-runtime-llm.ts"),
    ];
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      expect(content).not.toContain(".codex");
      expect(content).not.toContain("CODEX_HOME");
    }
  });

  test("Fix 7: invalid chatgpt-subscription serve.toml propagates PortError(config_invalid) unmasked to inspectModelBinding, createServeRuntime, and doctor", async () => {
    const setup = helpers.tempVault();
    const credsDir = helpers.tempDir("kizuki-cli-chatgpt-invalid-");
    const env = { ...setup.env, KIZUKI_CREDENTIALS_DIR: credsDir };
    writeFileSync(
      join(setup.vault, ".kizuki", "serve.toml"),
      `[ports.llm]\nid = "${CHATGPT_SUBSCRIPTION_PROVIDER_ID}"\nmodel = "gpt-5.4-mini"\nretention = "zero_retention"\n`,
      { mode: 0o600 },
    );

    // inspectModelBinding surfaces PortError("config_invalid") directly instead of masking as AppModelSettingsError.
    let inspectErr: unknown;
    try {
      await inspectModelBinding(setup.vault, env);
    } catch (error) {
      inspectErr = error;
    }
    expect(inspectErr).toBeInstanceOf(PortError);
    expect((inspectErr as PortError).code).toBe("config_invalid");
    expect((inspectErr as PortError).message).toContain("logged_and_trained");

    // createServeRuntime surfaces PortError("config_invalid") directly instead of "configuration snapshot unavailable".
    const db = openLedger(join(setup.vault, ".kizuki", "kizuki.db"));
    try {
      const { ConnectionStateStore } = await import("@kizuki/core");
      let bindErr: unknown;
      try {
        await createServeRuntime({
          db,
          vaultPath: setup.vault,
          store: new ConnectionStateStore(join(setup.vault, ".kizuki")),
          env,
          err: () => {},
        });
      } catch (error) {
        bindErr = error;
      }
      expect(bindErr).toBeInstanceOf(PortError);
      expect((bindErr as PortError).code).toBe("config_invalid");
      expect((bindErr as PortError).message).toContain("logged_and_trained");
    } finally {
      db.close();
    }

    // doctor reports the exact model_config_error cleanly instead of a custody failure.
    const doctorIo = makeIo(env, setup.vault);
    await doctorCommand.run(doctorIo.io, ["--json"]);
    const doc = JSON.parse(doctorIo.stdout.join("\n"));
    expect(doc.data.model_config_error).toContain("logged_and_trained");
    expect(JSON.stringify(doc.data.problems)).not.toContain("model configuration inspection unavailable");
  });

  test("Fix 8: App model_chatgpt_login surfaces live auth URL, SSH/device fallback instructions, and cancellation while awaiting sign-in, then clears ephemeral auth", async () => {
    const setup = helpers.tempVault();
    const credsDir = helpers.tempDir("kizuki-app-chatgpt-auth-ui-");
    const env = { ...setup.env, KIZUKI_CREDENTIALS_DIR: credsDir };

    const mockServer = startMockServer(async (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/oauth/token") {
        return Response.json({
          access_token: "synthetic-app-auth-ui-access",
          refresh_token: "synthetic-app-auth-ui-refresh",
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      if (url.pathname === "/oauth/device/code") {
        return Response.json({
          device_code: "synthetic-app-device-code",
          user_code: "QWER-9876",
          verification_uri: `${mockServer.baseUrl}/activate`,
          verification_uri_complete: `${mockServer.baseUrl}/activate?user_code=QWER-9876`,
          expires_in: 300,
          interval: 1,
        });
      }
      return new Response("not found", { status: 404 });
    });

    const host = createAppHost(
      {
        env,
        vaultOverride: setup.vault,
        stdinIsTTY: false,
        stdoutIsTTY: false,
        stderrIsTTY: false,
        out() {},
        err() {},
        prompt: async () => "",
      },
      {
        chatgpt: {
          openUrl: async () => {
            throw new Error("no desktop browser available");
          },
          portOptions: {
            credentialsDir: credsDir,
            endpoints: {
              issuer: mockServer.baseUrl,
              responsesEndpoint: `${mockServer.baseUrl}/v1/responses`,
            },
          },
        },
      },
    );

    const call = async (route: string, body: unknown = {}) => {
      const res = await host.handle(
        new Request(`http://127.0.0.1/app/v1/${route}`, {
          method: "POST",
          body: JSON.stringify(body),
        }),
      );
      return (await res.json()) as any;
    };

    try {
      // Trigger login where browser launch fails -> job stays running with full fallback auth guidance!
      const started = await call("model_chatgpt_login", { model: "gpt-5.4-mini" });
      expect(started.ok).toBe(true);
      const opId = started.data.operation_id as string;

      let runningJob: any = null;
      for (let i = 0; i < 100; i += 1) {
        const current = (await call("operation", { id: opId })).data;
        if (current.state === "running" && current.stage === "awaiting_chatgpt" && current.auth?.auth_url) {
          runningJob = current;
          break;
        }
        await Bun.sleep(10);
      }
      expect(runningJob).not.toBeNull();
      expect(runningJob.auth.provider).toBe("ChatGPT (OpenAI)");
      expect(runningJob.auth.flow).toBe("pkce_loopback");
      expect(runningJob.auth.browser_opened).toBe(false);
      expect(runningJob.auth.destination).toBe(`${mockServer.baseUrl}/oauth/authorize`);
      expect(runningJob.auth.requested_access).toContain("logged_and_trained");
      expect(runningJob.auth.auth_url).toStartWith(`${mockServer.baseUrl}/oauth/authorize?`);
      expect(runningJob.auth.ssh_port_forward).toMatch(/^ssh -L \d+:127\.0\.0\.1:\d+ <host>$/);
      expect(runningJob.auth.auth_notices.join("\n")).toContain("No desktop browser could be opened");
      expect(runningJob.auth.cancellation).toContain("cancel");
      // Never exposes code_verifier, access_token, refresh_token, or separate state field.
      expect(runningJob.auth.state).toBeUndefined();
      expect(runningJob.auth.code_verifier).toBeUndefined();
      expect(JSON.stringify(runningJob)).not.toContain("code_verifier");
      expect(JSON.stringify(runningJob)).not.toContain("synthetic-app-auth-ui-access");

      // Verify shipped client.js renders provider, destination, live auth_url, SSH forward, and cancellation!
      const clientSource = readFileSync(join(import.meta.dir, "../src/app/ui/client.js"), "utf8");
      class MiniEl {
        children: MiniEl[] = [];
        attributes: Record<string, string> = {};
        listeners: Record<string, ((e: any) => unknown)[]> = {};
        ownText = "";
        className = "";
        value = "";
        open = false;
        hidden = false;
        disabled = false;
        constructor(public tag = "div") {}
        get tagName() { return this.tag.toUpperCase(); }
        set textContent(t: string) { this.ownText = t; this.children = []; }
        get textContent(): string { return this.ownText + this.children.map((c) => c.textContent).join(""); }
        append(...nodes: MiniEl[]) { this.children.push(...nodes); }
        prepend(node: MiniEl) { this.children.unshift(node); }
        replaceChildren(...nodes: MiniEl[]) { this.children = []; this.ownText = ""; this.append(...nodes); }
        setAttribute(k: string, v: string) { this.attributes[k] = v; if (k === "class") this.className = v; if (k === "value") this.value = v; }
        getAttribute(k: string) { return this.attributes[k] ?? null; }
        addEventListener(n: string, fn: (e: any) => unknown) { (this.listeners[n] ??= []).push(fn); }
        contains(node: MiniEl): boolean { return this === node || this.children.some((c) => c.contains(node)); }
        querySelector(sel: string): MiniEl | null {
          return this.children.find((c) => sel.startsWith(".") ? c.className.split(" ").includes(sel.slice(1)) : sel.startsWith("#") ? c.attributes.id === sel.slice(1) : c.tag === sel) ??
            this.children.map((c) => c.querySelector(sel)).find(Boolean) ?? null;
        }
        showModal() { this.open = true; }
        close() { this.open = false; }
        focus() {}
        select() {}
        scrollIntoView() {}
      }
      const ids = new Map(["main", "dialog", "notification", "navigation", "view-label", "refresh"].map((id) => [id, new MiniEl()]));
      const doc = new MiniEl() as MiniEl & Record<string, unknown>;
      doc.getElementById = (id: string) => ids.get(id) ?? ids.get("main")!.querySelector(`#${id}`) ?? ids.get("dialog")!.querySelector(`#${id}`);
      doc.createElement = (tag: string) => new MiniEl(tag);
      doc.createTextNode = (text: string) => { const n = new MiniEl("text"); n.textContent = text; return n; };
      doc.createElementNS = (_ns: string, tag: string) => new MiniEl(tag);
      const wordmark = new MiniEl(); wordmark.className = "wordmark"; doc.append(wordmark);
      const vmCtx = createContext({
        document: doc,
        window: new MiniEl(),
        Node: MiniEl,
        URLSearchParams,
        AbortController,
        TextEncoder,
        crypto,
        Intl,
        console,
        navigator: { clipboard: { async writeText() {} } },
        location: { hash: "", pathname: "/", search: "" },
        history: { replaceState() {} },
        sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        setTimeout: () => 1,
        clearTimeout() {},
        setInterval() {},
      });
      runInContext(clientSource, vmCtx);
      const bannerNode = runInContext(
        `bearer='synthetic'; state.operation=${JSON.stringify(runningJob)}; renderOperation();`,
        vmCtx,
      ) as MiniEl;
      const collectAll = (node: MiniEl): MiniEl[] => [node, ...node.children.flatMap(collectAll)];
      const nodes = collectAll(bannerNode);
      expect(bannerNode.textContent).toContain("Waiting for ChatGPT sign-in");
      expect(bannerNode.textContent).toContain("ChatGPT (OpenAI)");
      expect(bannerNode.textContent).toContain(runningJob.auth.destination);
      expect(bannerNode.textContent).toContain(runningJob.auth.ssh_port_forward);
      expect(bannerNode.textContent).toContain(runningJob.auth.cancellation);
      const urlTextarea = nodes.find((n) => n.tag === "textarea");
      expect(urlTextarea?.value).toBe(runningJob.auth.auth_url);
      const linkNode = nodes.find((n) => n.tag === "a");
      expect(linkNode?.getAttribute("href")).toBe(runningJob.auth.auth_url);

      // Complete sign-in using the surfaced auth_url -> succeeds and clears ephemeral auth from job!
      const authUrl = new URL(runningJob.auth.auth_url);
      const redirect = new URL(authUrl.searchParams.get("redirect_uri")!);
      redirect.searchParams.set("code", "synthetic-surfaced-auth-code");
      redirect.searchParams.set("state", authUrl.searchParams.get("state")!);
      expect((await hitCallback(redirect.href)).status).toBe(200);

      let finishedJob: any = null;
      for (let i = 0; i < 200; i += 1) {
        const current = (await call("operation", { id: opId })).data;
        if (current.state !== "running") {
          finishedJob = current;
          break;
        }
        await Bun.sleep(10);
      }
      expect(finishedJob?.state).toBe("succeeded");
      expect(finishedJob.auth).toBeUndefined();
      expect(JSON.stringify(finishedJob)).not.toContain("synthetic-app-auth-ui-access");
      expect(JSON.stringify(finishedJob)).not.toContain("synthetic-app-auth-ui-refresh");

      // Also verify explicit no_browser: true skips browser launch and surfaces exact auth URL + SSH notice.
      const noBrowserStarted = await call("model_chatgpt_login", { model: "gpt-5.4-mini", no_browser: true });
      expect(noBrowserStarted.ok).toBe(true);
      const nbId = noBrowserStarted.data.operation_id as string;
      let nbJob: any = null;
      for (let i = 0; i < 100; i += 1) {
        const current = (await call("operation", { id: nbId })).data;
        if (current.state === "running" && current.stage === "awaiting_chatgpt" && current.auth?.auth_url) {
          nbJob = current;
          break;
        }
        await Bun.sleep(10);
      }
      expect(nbJob?.auth?.browser_opened).toBe(false);
      expect(nbJob?.auth?.auth_notices.join("\n")).toContain("Browser launch skipped");
      expect(nbJob?.auth?.ssh_port_forward).toMatch(/^ssh -L \d+:127\.0\.0\.1:\d+ <host>$/);
      const nbAuthUrl = new URL(nbJob.auth.auth_url);
      const nbRedirect = new URL(nbAuthUrl.searchParams.get("redirect_uri")!);
      nbRedirect.searchParams.set("code", "synthetic-nb-code");
      nbRedirect.searchParams.set("state", nbAuthUrl.searchParams.get("state")!);
      expect((await hitCallback(nbRedirect.href)).status).toBe(200);
      for (let i = 0; i < 200; i += 1) {
        const current = (await call("operation", { id: nbId })).data;
        if (current.state !== "running") {
          expect(current.state).toBe("succeeded");
          expect(current.auth).toBeUndefined();
          break;
        }
        await Bun.sleep(10);
      }
    } finally {
      await host.close();
    }
  });
});
