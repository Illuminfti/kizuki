import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PortError, PortRegistry, type LlmPort, type PortContext } from "@kizuki/core";
import {
  CHATGPT_SUBSCRIPTION_CLIENT_ID,
  CHATGPT_SUBSCRIPTION_DEFAULT_MODEL,
  CHATGPT_SUBSCRIPTION_PROVIDER_ID,
  CHATGPT_SUBSCRIPTION_REDIRECT_PATH,
  CHATGPT_SUBSCRIPTION_RESOURCE,
  CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
  CHATGPT_SUBSCRIPTION_SCOPES,
  ChatGptSubscriptionError,
  MAX_RATE_LIMIT_COOLDOWN_MS,
  assertSafeEndpointUrl,
  buildResponsesRequestBody,
  chatGptStorePaths,
  createChatGptSubscriptionPort,
  ensureValidAccessToken,
  inspectChatGptSubscriptionStatus,
  loginChatGptSubscription,
  logoutChatGptSubscription,
  parseChatGptSubscriptionConfig,
  parseResponsesSsePayload,
  readChatGptHealthState,
  readChatGptTokens,
  readOrCreateHostId,
  registerChatGptSubscriptionPort,
  updateChatGptHealthState,
  withRefreshLock,
  writeChatGptTokens,
  type ChatGptTokenRecord,
} from "../src/chatgpt-subscription";
import type { OAuthTransport } from "@kizuki/core";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];
const servers: Array<{ stop(close?: boolean): void }> = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeCredsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kizuki-chatgpt-llm-"));
  tempDirs.push(dir);
  return dir;
}

function startMockServer(handler: (request: Request) => Response | Promise<Response>): {
  readonly baseUrl: string;
  readonly stop: () => void;
} {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  servers.push(server);
  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
  };
}

async function triggerLoopbackCallback(url: string): Promise<Response> {
  return fetch(url, { method: "GET", redirect: "error" });
}

function fakeJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.synthetic-sig`;
}

function makePortContext(
  vaultDir: string,
  config: Record<string, unknown>,
): PortContext {
  return {
    vault_path: vaultDir,
    data_dir: join(vaultDir, ".kizuki", "llm", CHATGPT_SUBSCRIPTION_PROVIDER_ID),
    config,
    secrets: async () => {
      throw new Error("chatgpt-subscription never resolves serve.toml secret_ref");
    },
    clock: () => new Date().toISOString(),
    logger: () => {},
  };
}

function sseResponse(events: Array<{ event: string; data: unknown }>): Response {
  const body = events
    .map((item) => `event: ${item.event}\ndata: ${JSON.stringify(item.data)}\n\n`)
    .join("");
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

describe("chatgpt-subscription config and endpoint safety", () => {
  test("config defaults to fast tier gpt-5.4-mini and logged_and_trained retention", () => {
    const parsed = parseChatGptSubscriptionConfig({});
    expect(parsed).toEqual({
      model: CHATGPT_SUBSCRIPTION_DEFAULT_MODEL,
      base_url: "https://api.openai.com/v1/responses",
      retention: CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
      timeout_ms: 60_000,
      max_retries: 2,
      input_token_overhead: 0,
    });
  });

  test("rejects zero_retention, logged_no_training, secret_ref, and non-https non-loopback endpoints", () => {
    expect(() => parseChatGptSubscriptionConfig({ retention: "zero_retention" })).toThrow(PortError);
    expect(() => parseChatGptSubscriptionConfig({ retention: "logged_no_training" })).toThrow(PortError);
    expect(() => parseChatGptSubscriptionConfig({ secret_ref: "env:OPENAI_API_KEY" })).toThrow(PortError);
    expect(() => parseChatGptSubscriptionConfig({ temperature: 0.2 })).toThrow(PortError);
    expect(() => parseChatGptSubscriptionConfig({ base_url: "http://api.openai.com/v1/responses" })).toThrow(PortError);
    expect(() => assertSafeEndpointUrl("http://auth.openai.com/oauth/token", "token_endpoint")).toThrow(
      ChatGptSubscriptionError,
    );
    expect(() => assertSafeEndpointUrl("https://user:pass@auth.openai.com/oauth/token", "token_endpoint")).toThrow(
      ChatGptSubscriptionError,
    );
    expect(() => assertSafeEndpointUrl("https://auth.openai.com/oauth/token?x=1", "token_endpoint")).toThrow(
      ChatGptSubscriptionError,
    );
  });

  test("Responses request body includes store:false and stream:true and omits unsupported params", () => {
    const config = parseChatGptSubscriptionConfig({ model: "gpt-5.4-mini" });
    const body = buildResponsesRequestBody(config, [
      { role: "system", content: "Extract structured facts." },
      { role: "user", content: "Ada leads the orchard project." },
    ]);
    expect(body).toEqual({
      model: "gpt-5.4-mini",
      instructions: "Extract structured facts.",
      input: [
        {
          role: "user",
          content: [{ type: "input_text", text: "Ada leads the orchard project." }],
        },
      ],
      store: false,
      stream: true,
    });
    expect(body["temperature"]).toBeUndefined();
    expect(body["top_p"]).toBeUndefined();
    expect(body["max_output_tokens"]).toBeUndefined();
    expect(body["max_tokens"]).toBeUndefined();
  });
});

describe("chatgpt-subscription OAuth flows", () => {
  test("PKCE S256 loopback login verifies client identity, state, scopes, host_id, and 0600 storage", async () => {
    const credsDir = makeCredsDir();
    let seenAuthUrl: URL | null = null;
    let tokenForm: Record<string, string> = {};

    const authServer = startMockServer(async (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/oauth/token") {
        tokenForm = Object.fromEntries(new URLSearchParams(await request.text()).entries());
        return Response.json({
          access_token: "synthetic-access-token-one",
          refresh_token: "synthetic-refresh-token-one",
          token_type: "Bearer",
          expires_in: 3600,
          scope: CHATGPT_SUBSCRIPTION_SCOPES.join(" "),
          id_token: fakeJwt({
            sub: "user_synthetic_01",
            email: "owner@example.test",
            "https://api.openai.com/auth": {
              chatgpt_account_id: "acct_synthetic_01",
              chatgpt_plan_type: "plus",
            },
          }),
        });
      }
      return new Response("not found", { status: 404 });
    });

    const status = await loginChatGptSubscription({
      credentialsDir: credsDir,
      endpoints: { issuer: authServer.baseUrl, responsesEndpoint: `${authServer.baseUrl}/v1/responses` },
      openUrl: async (raw) => {
        seenAuthUrl = new URL(raw);
        const redirect = new URL(seenAuthUrl.searchParams.get("redirect_uri")!);
        redirect.searchParams.set("code", "synthetic-auth-code-01");
        redirect.searchParams.set("state", seenAuthUrl.searchParams.get("state")!);
        const cb = await triggerLoopbackCallback(redirect.href);
        expect(cb.status).toBe(200);
      },
    });

    expect(seenAuthUrl).not.toBeNull();
    expect(seenAuthUrl!.searchParams.get("client_id")).toBe(CHATGPT_SUBSCRIPTION_CLIENT_ID);
    expect(seenAuthUrl!.searchParams.get("agent_name_hint")).toBe("Kizuki");
    expect(seenAuthUrl!.searchParams.get("resource")).toBe(CHATGPT_SUBSCRIPTION_RESOURCE);
    expect(seenAuthUrl!.searchParams.get("scope")).toBe(CHATGPT_SUBSCRIPTION_SCOPES.join(" "));
    expect(seenAuthUrl!.searchParams.get("code_challenge_method")).toBe("S256");
    expect(new URL(seenAuthUrl!.searchParams.get("redirect_uri")!).pathname).toBe(
      CHATGPT_SUBSCRIPTION_REDIRECT_PATH,
    );

    const hostId = seenAuthUrl!.searchParams.get("ext_agent_host_id")!;
    expect(hostId).toMatch(/^urn:uuid:[0-9a-f-]{36}$/i);
    expect(readOrCreateHostId({ credentialsDir: credsDir })).toBe(hostId);

    // Verify PKCE S256 challenge matches exchanged code_verifier.
    expect(tokenForm["grant_type"]).toBe("authorization_code");
    expect(tokenForm["code"]).toBe("synthetic-auth-code-01");
    expect(tokenForm["client_id"]).toBe(CHATGPT_SUBSCRIPTION_CLIENT_ID);
    expect(tokenForm["resource"]).toBe(CHATGPT_SUBSCRIPTION_RESOURCE);
    expect(tokenForm["ext_agent_host_id"]).toBe(hostId);
    const expectedChallenge = createHash("sha256")
      .update(tokenForm["code_verifier"]!)
      .digest("base64url");
    expect(seenAuthUrl!.searchParams.get("code_challenge")).toBe(expectedChallenge);

    expect(status.signedIn).toBe(true);
    expect(status.hasRefreshToken).toBe(true);
    expect(status.accountEmail).toBe("owner@example.test");
    expect(status.planType).toBe("plus");
    expect(status.retentionClass).toBe("logged_and_trained");
    expect(JSON.stringify(status)).not.toContain("synthetic-access-token-one");
    expect(JSON.stringify(status)).not.toContain("synthetic-refresh-token-one");

    const paths = chatGptStorePaths({ credentialsDir: credsDir });
    expect(statSync(paths.tokensPath).mode & 0o777).toBe(0o600);
    expect(statSync(paths.healthPath).mode & 0o777).toBe(0o600);
    const healthRaw = readFileSync(paths.healthPath, "utf8");
    expect(healthRaw).not.toContain("synthetic-access-token-one");
    expect(healthRaw).not.toContain("synthetic-refresh-token-one");
  });

  test("refuses state mismatch without exchanging authorization code", async () => {
    const credsDir = makeCredsDir();
    let tokenCalls = 0;
    const authServer = startMockServer(() => {
      tokenCalls += 1;
      return Response.json({ access_token: "never", token_type: "Bearer", expires_in: 60 });
    });

    await expect(
      loginChatGptSubscription({
        credentialsDir: credsDir,
        endpoints: { issuer: authServer.baseUrl },
        openUrl: async (raw) => {
          const auth = new URL(raw);
          const redirect = new URL(auth.searchParams.get("redirect_uri")!);
          redirect.searchParams.set("code", "synthetic-code-bad-state");
          redirect.searchParams.set("state", "wrong-state-value");
          await triggerLoopbackCallback(redirect.href);
        },
      }),
    ).rejects.toMatchObject({ code: "state_mismatch" });
    expect(tokenCalls).toBe(0);
    expect(readChatGptTokens({ credentialsDir: credsDir })).toBeNull();
  });

  test("--no-browser headless mode prints authorize URL + ssh -L guidance and accepts manual callback URL paste", async () => {
    const credsDir = makeCredsDir();
    const notices: string[] = [];
    let openedBrowser = false;
    let capturedAuthUrl = "";

    const authServer = startMockServer(async (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/oauth/token") {
        return Response.json({
          access_token: "synthetic-headless-access",
          refresh_token: "synthetic-headless-refresh",
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      return new Response("not found", { status: 404 });
    });

    const status = await loginChatGptSubscription({
      credentialsDir: credsDir,
      endpoints: { issuer: authServer.baseUrl },
      noBrowser: true,
      openUrl: async () => {
        openedBrowser = true;
      },
      notify: (msg) => {
        notices.push(msg);
        const match = msg.match(/https?:\/\/[^\s]+/);
        if (match) capturedAuthUrl = match[0]!;
      },
      readManualCallback: async () => {
        await Bun.sleep(20);
        const auth = new URL(capturedAuthUrl);
        const redirect = new URL(auth.searchParams.get("redirect_uri")!);
        redirect.searchParams.set("code", "synthetic-headless-code");
        redirect.searchParams.set("state", auth.searchParams.get("state")!);
        return redirect.href;
      },
    });

    expect(openedBrowser).toBe(false);
    expect(notices.join("\n")).toContain("ssh -L ");
    expect(notices.join("\n")).toContain("/oauth/authorize");
    expect(status.signedIn).toBe(true);
  });

  test("RFC 8628 device-code flow honors authorization_pending, slow_down, expired_token, and discovery fallback", async () => {
    const credsDir = makeCredsDir();
    const sleeps: number[] = [];
    const notices: string[] = [];
    let pollCount = 0;

    const deviceServer = startMockServer(async (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/.well-known/openid-configuration") {
        return Response.json({
          issuer: deviceServer.baseUrl,
          device_authorization_endpoint: `${deviceServer.baseUrl}/oauth/device/code`,
        });
      }
      if (url.pathname === "/oauth/device/code") {
        return Response.json({
          device_code: "synthetic-device-code-01",
          user_code: "ABCD-EFGH",
          verification_uri: `${deviceServer.baseUrl}/activate`,
          expires_in: 300,
          interval: 2,
        });
      }
      if (url.pathname === "/oauth/token") {
        const form = Object.fromEntries(new URLSearchParams(await request.text()).entries());
        expect(form["grant_type"]).toBe("urn:ietf:params:oauth:grant-type:device_code");
        expect(form["device_code"]).toBe("synthetic-device-code-01");
        pollCount += 1;
        if (pollCount === 1) return Response.json({ error: "authorization_pending" }, { status: 400 });
        if (pollCount === 2) return Response.json({ error: "slow_down" }, { status: 400 });
        return Response.json({
          access_token: "synthetic-device-access",
          refresh_token: "synthetic-device-refresh",
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      return new Response("not found", { status: 404 });
    });

    const status = await loginChatGptSubscription({
      credentialsDir: credsDir,
      endpoints: { issuer: deviceServer.baseUrl },
      deviceCode: true,
      notify: (msg) => notices.push(msg),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(status.signedIn).toBe(true);
    expect(pollCount).toBe(3);
    expect(notices.join("\n")).toContain("ABCD-EFGH");
    // Initial interval 2s, slow_down bumps interval by +5s -> 7s.
    expect(sleeps).toEqual([2000, 2000, 7000]);

    // When issuer lacks device_authorization_endpoint and requireDeviceCode=true -> fails cleanly.
    const noDeviceServer = startMockServer((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/.well-known/openid-configuration") {
        return Response.json({ issuer: noDeviceServer.baseUrl, grant_types_supported: ["authorization_code", "refresh_token"] });
      }
      return new Response("not found", { status: 404 });
    });
    await expect(
      loginChatGptSubscription({
        credentialsDir: makeCredsDir(),
        endpoints: { issuer: noDeviceServer.baseUrl },
        deviceCode: true,
        requireDeviceCode: true,
      }),
    ).rejects.toMatchObject({ code: "device_code_unsupported" });
  });

  test("refuses HTTP redirects on OAuth token endpoint", async () => {
    const credsDir = makeCredsDir();
    const redirectServer = startMockServer((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/oauth/token") {
        return new Response(null, { status: 302, headers: { location: "https://example.invalid/steal" } });
      }
      return new Response("not found", { status: 404 });
    });

    writeChatGptTokens(
      {
        schema: "kizuki.chatgpt-subscription.tokens/v1",
        access_token: "expired-access",
        refresh_token: "valid-refresh-for-redirect-test",
        expires_at: new Date(Date.now() - 10_000).toISOString(),
        scope: CHATGPT_SUBSCRIPTION_SCOPES.join(" "),
        token_type: "Bearer",
        client_id: CHATGPT_SUBSCRIPTION_CLIENT_ID,
        host_id: "urn:uuid:11111111-2222-4333-8444-555555555555",
        account_id: null,
        account_email: null,
        plan_type: null,
        retention_class: "logged_and_trained",
        updated_at: new Date().toISOString(),
      },
      { credentialsDir: credsDir },
    );

    await expect(
      ensureValidAccessToken({
        credentialsDir: credsDir,
        endpoints: { issuer: redirectServer.baseUrl },
      }),
    ).rejects.toMatchObject({ code: "redirect_refused" });
  });
});

describe("single-refresher token isolation and cross-process lockfile", () => {
  test("concurrent in-process and cross-process refreshes execute exactly one rotation and recover stale locks", async () => {
    const credsDir = makeCredsDir();
    let refreshCalls = 0;
    const authServer = startMockServer(async (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/oauth/token") {
        const form = Object.fromEntries(new URLSearchParams(await request.text()).entries());
        refreshCalls += 1;
        await Bun.sleep(120);
        if (form["refresh_token"] !== "rotating-refresh-v1") {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        return Response.json({
          access_token: "rotated-access-v2",
          refresh_token: "rotating-refresh-v2",
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      return new Response("not found", { status: 404 });
    });

    const expiredRecord: ChatGptTokenRecord = {
      schema: "kizuki.chatgpt-subscription.tokens/v1",
      access_token: "stale-access-v1",
      refresh_token: "rotating-refresh-v1",
      expires_at: new Date(Date.now() - 5_000).toISOString(),
      scope: CHATGPT_SUBSCRIPTION_SCOPES.join(" "),
      token_type: "Bearer",
      client_id: CHATGPT_SUBSCRIPTION_CLIENT_ID,
      host_id: "urn:uuid:11111111-2222-4333-8444-555555555555",
      account_id: "acct_lock",
      account_email: "owner@example.test",
      plan_type: "pro",
      retention_class: "logged_and_trained",
      updated_at: new Date().toISOString(),
    };
    writeChatGptTokens(expiredRecord, { credentialsDir: credsDir });

    // Plant a stale lockfile from a dead PID to verify stale-lock recovery.
    const paths = chatGptStorePaths({ credentialsDir: credsDir });
    writeFileSync(
      paths.lockPath,
      JSON.stringify({ pid: 999_999, token: "dead-lock", created_at_ms: Date.now() - 60_000 }),
      { mode: 0o600 },
    );

    // Spawn a second real OS process racing against in-process callers.
    const modulePath = join(import.meta.dir, "../src/chatgpt-subscription/index.ts");
    const childScript = `
      import { ensureValidAccessToken } from ${JSON.stringify(modulePath)};
      const res = await ensureValidAccessToken({
        credentialsDir: ${JSON.stringify(credsDir)},
        endpoints: { issuer: ${JSON.stringify(authServer.baseUrl)} },
      });
      process.stdout.write(JSON.stringify({ accessToken: res.accessToken, refreshed: res.refreshed }));
    `;
    const child = Bun.spawn([process.execPath, "-e", childScript], {
      stdout: "pipe",
      stderr: "pipe",
    });

    const [inProcessResults, childExit, childOut, childErr] = await Promise.all([
      Promise.all(
        Array.from({ length: 4 }, () =>
          ensureValidAccessToken({
            credentialsDir: credsDir,
            endpoints: { issuer: authServer.baseUrl },
          }),
        ),
      ),
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);

    expect(childExit, childErr).toBe(0);
    const childJson = JSON.parse(childOut) as { accessToken: string; refreshed: boolean };
    expect(childJson.accessToken).toBe("rotated-access-v2");
    for (const item of inProcessResults) {
      expect(item.accessToken).toBe("rotated-access-v2");
    }
    // Single-use refresh token family refreshed EXACTLY ONCE across all concurrent workers + child process!
    expect(refreshCalls).toBe(1);
    expect(readChatGptTokens({ credentialsDir: credsDir })?.refresh_token).toBe("rotating-refresh-v2");
    expect(existsSync(paths.lockPath)).toBe(false);
  });

  test("rejects world-readable or symlinked token store files", () => {
    const credsDir = makeCredsDir();
    writeChatGptTokens(
      {
        schema: "kizuki.chatgpt-subscription.tokens/v1",
        access_token: "synthetic-perm-token",
        refresh_token: null,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        scope: "openid",
        token_type: "Bearer",
        client_id: CHATGPT_SUBSCRIPTION_CLIENT_ID,
        host_id: "urn:uuid:11111111-2222-4333-8444-555555555555",
        account_id: null,
        account_email: null,
        plan_type: null,
        retention_class: "logged_and_trained",
        updated_at: new Date().toISOString(),
      },
      { credentialsDir: credsDir },
    );
    const paths = chatGptStorePaths({ credentialsDir: credsDir });
    chmodSync(paths.tokensPath, 0o644);
    expect(() => readChatGptTokens({ credentialsDir: credsDir })).toThrow(ChatGptSubscriptionError);

    const symDir = makeCredsDir();
    const symPaths = chatGptStorePaths({ credentialsDir: symDir });
    chmodSync(paths.tokensPath, 0o600);
    symlinkSync(paths.tokensPath, symPaths.tokensPath);
    expect(() => readChatGptTokens({ credentialsDir: symDir })).toThrow(ChatGptSubscriptionError);
  });
});

describe("Responses API LlmPort, SSE parsing, backoff, and logout", () => {
  test("parses multi-delta SSE stream, meters usage, handles 401 refresh, and classifies 429 usage caps", async () => {
    const credsDir = makeCredsDir();
    const vaultDir = makeCredsDir();
    let responsesCalls = 0;
    let refreshCalls = 0;
    const seenBodies: Record<string, unknown>[] = [];
    const metered: Array<{ model: string; input_tokens: number; output_tokens: number }> = [];

    const mockServer = startMockServer(async (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/oauth/token") {
        refreshCalls += 1;
        return Response.json({
          access_token: "synthetic-refreshed-access-02",
          refresh_token: "synthetic-refreshed-refresh-02",
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      if (url.pathname === "/v1/responses") {
        responsesCalls += 1;
        seenBodies.push((await request.json()) as Record<string, unknown>);
        const auth = request.headers.get("authorization");
        if (auth === "Bearer synthetic-initial-access-01") {
          return Response.json({ error: { code: "invalid_api_key" } }, { status: 401 });
        }
        if (responsesCalls === 2) {
          return sseResponse([
            { event: "response.output_text.delta", data: { type: "response.output_text.delta", delta: "Hello " } },
            { event: "response.output_text.delta", data: { type: "response.output_text.delta", delta: "Kizuki" } },
            {
              event: "response.completed",
              data: {
                type: "response.completed",
                response: {
                  model: "gpt-5.4-mini",
                  usage: { input_tokens: 42, output_tokens: 17 },
                },
              },
            },
          ]);
        }
        return Response.json(
          { error: { code: "usage_limit_reached", type: "usage_limit_reached", resets_in_seconds: 120 } },
          { status: 429, headers: { "retry-after": "120" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    writeChatGptTokens(
      {
        schema: "kizuki.chatgpt-subscription.tokens/v1",
        access_token: "synthetic-initial-access-01",
        refresh_token: "synthetic-initial-refresh-01",
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        scope: CHATGPT_SUBSCRIPTION_SCOPES.join(" "),
        token_type: "Bearer",
        client_id: CHATGPT_SUBSCRIPTION_CLIENT_ID,
        host_id: "urn:uuid:11111111-2222-4333-8444-555555555555",
        account_id: "acct_01",
        account_email: "owner@example.test",
        plan_type: "plus",
        retention_class: "logged_and_trained",
        updated_at: new Date().toISOString(),
      },
      { credentialsDir: credsDir },
    );

    const registry = new PortRegistry();
    registerChatGptSubscriptionPort(registry, {
      credentialsDir: credsDir,
      endpoints: { issuer: mockServer.baseUrl, responsesEndpoint: `${mockServer.baseUrl}/v1/responses` },
      onUsage: (u) => metered.push(u),
    });

    const bound = (
      await registry.bindFromConfig<LlmPort>(
        "llm",
        { llm: CHATGPT_SUBSCRIPTION_PROVIDER_ID },
        makePortContext(vaultDir, {
          base_url: `${mockServer.baseUrl}/v1/responses`,
          model: "gpt-5.4-mini",
          retention: "logged_and_trained",
          max_retries: 0,
        }),
      )
    ).port;

    try {
      const answer = await bound.complete({
        messages: [
          { role: "system", content: "Be concise." },
          { role: "user", content: "Say hello." },
        ],
        max_output_tokens: 64,
        deadline_ms: 10_000,
      });

      expect(answer).toEqual({
        text: "Hello Kizuki",
        model: "gpt-5.4-mini",
        usage: { input_tokens: 42, output_tokens: 17 },
      });
      expect(refreshCalls).toBe(1);
      expect(responsesCalls).toBe(2);
      expect(metered).toEqual([{ model: "gpt-5.4-mini", input_tokens: 42, output_tokens: 17 }]);
      expect(seenBodies[0]).toMatchObject({ model: "gpt-5.4-mini", store: false, stream: true });

      const readyHealth = await bound.health();
      expect(readyHealth.status).toBe("ready");
      expect(JSON.stringify(readyHealth)).not.toContain("synthetic-refreshed-access-02");

      // Next call hits 429 usage_limit_reached -> persists backoff and reports degraded health.
      let rateLimitError: unknown;
      try {
        await bound.complete({
          messages: [{ role: "user", content: "Another call." }],
          max_output_tokens: 64,
          deadline_ms: 5_000,
        });
      } catch (error) {
        rateLimitError = error;
      }
      expect(rateLimitError).toBeInstanceOf(PortError);
      expect((rateLimitError as PortError).retryable).toBe(true);
      expect((rateLimitError as PortError).message).toContain("usage limit reached");
      expect((rateLimitError as PortError).message).not.toContain("synthetic-refreshed-access-02");

      const degradedHealth = await bound.health();
      expect(degradedHealth.status).toBe("degraded");
      const status = inspectChatGptSubscriptionStatus({ credentialsDir: credsDir });
      expect(status.rateLimited).toBe(true);
      expect(status.usageCapReached).toBe(true);
      expect(status.lastErrorCode).toBe("usage_limit_reached");
      expect(readChatGptHealthState({ credentialsDir: credsDir })?.usage_cap_reached).toBe(true);

      // Subsequent call during cooldown backs off immediately without hitting network again.
      const before = responsesCalls;
      await expect(
        bound.complete({
          messages: [{ role: "user", content: "During backoff." }],
          max_output_tokens: 64,
          deadline_ms: 5_000,
        }),
      ).rejects.toThrow("usage limit reached");
      expect(responsesCalls).toBe(before);
    } finally {
      await bound.close();
    }
  });

  test("parseResponsesSsePayload handles response.failed and error frames", () => {
    expect(() =>
      parseResponsesSsePayload(
        'event: response.failed\ndata: {"type":"response.failed","response":{"error":{"code":"usage_limit_reached","resets_in_seconds":90}}}\n\n',
        "text/event-stream",
        "gpt-5.4-mini",
      ),
    ).toThrow(ChatGptSubscriptionError);
  });

  test("logout revokes refresh and access tokens best-effort and always deletes local tokens even when offline", async () => {
    const credsDir = makeCredsDir();
    const revokedTokens: Array<{ token: string; hint: string }> = [];
    const authServer = startMockServer(async (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/api/accounts/oauth/revoke") {
        const form = Object.fromEntries(new URLSearchParams(await request.text()).entries());
        revokedTokens.push({ token: form["token"] ?? "", hint: form["token_type_hint"] ?? "" });
        return new Response(null, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    const record: ChatGptTokenRecord = {
      schema: "kizuki.chatgpt-subscription.tokens/v1",
      access_token: "synthetic-revoke-access",
      refresh_token: "synthetic-revoke-refresh",
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
      scope: CHATGPT_SUBSCRIPTION_SCOPES.join(" "),
      token_type: "Bearer",
      client_id: CHATGPT_SUBSCRIPTION_CLIENT_ID,
      host_id: "urn:uuid:11111111-2222-4333-8444-555555555555",
      account_id: null,
      account_email: "owner@example.test",
      plan_type: "plus",
      retention_class: "logged_and_trained",
      updated_at: new Date().toISOString(),
    };
    writeChatGptTokens(record, { credentialsDir: credsDir });

    const out = await logoutChatGptSubscription({
      credentialsDir: credsDir,
      endpoints: { issuer: authServer.baseUrl },
    });
    expect(out.hadTokens).toBe(true);
    expect(out.revokedRemote).toBe(true);
    expect(out.remoteError).toBeNull();
    expect(out.status.signedIn).toBe(false);
    expect(revokedTokens).toEqual([
      { token: "synthetic-revoke-refresh", hint: "refresh_token" },
      { token: "synthetic-revoke-access", hint: "access_token" },
    ]);
    expect(readChatGptTokens({ credentialsDir: credsDir })).toBeNull();

    // Offline revocation failure still deletes local tokens cleanly.
    const offlineServer = startMockServer(() => new Response("server down", { status: 503 }));
    writeChatGptTokens(record, { credentialsDir: credsDir });
    const offlineOut = await logoutChatGptSubscription({
      credentialsDir: credsDir,
      endpoints: { issuer: offlineServer.baseUrl },
    });
    expect(offlineOut.hadTokens).toBe(true);
    expect(offlineOut.revokedRemote).toBe(false);
    expect(offlineOut.remoteError).toContain("503");
    expect(readChatGptTokens({ credentialsDir: credsDir })).toBeNull();
    expect(inspectChatGptSubscriptionStatus({ credentialsDir: credsDir }).signedIn).toBe(false);
  });
});

describe("regression suite for #1127 review fixes 1-6", () => {
  test("Fix 1: rejects effect-bearing output items, fields, content parts, and SSE events before accepting text", async () => {
    // 1a. JSON response with output_text AND a function_call item must reject (never short-circuit on output_text).
    const effectItemTypes = [
      { type: "function_call", name: "run_shell", arguments: "{}", call_id: "call_1" },
      { type: "function_call_output", call_id: "call_1", output: "ok" },
      { type: "computer_call", call_id: "call_2", action: { type: "click" } },
      { type: "web_search_call", id: "ws_1", status: "completed" },
      { type: "file_search_call", id: "fs_1", status: "completed" },
      { type: "code_interpreter_call", id: "ci_1", status: "completed" },
      { type: "mcp_call", id: "mcp_1", name: "tool", arguments: "{}" },
      { type: "tool_use", id: "tu_1", name: "tool", input: {} },
      { type: "custom_unknown_effect", id: "u_1" },
    ];
    for (const effectItem of effectItemTypes) {
      let caught: unknown;
      try {
        parseResponsesSsePayload(
          JSON.stringify({
            model: "gpt-5.4-mini",
            status: "completed",
            output_text: "looks harmless",
            output: [
              { type: "message", role: "assistant", content: [{ type: "output_text", text: "looks harmless" }] },
              effectItem,
            ],
          }),
          "application/json",
          "gpt-5.4-mini",
        );
      } catch (error) {
        caught = error;
      }
      expect(caught, JSON.stringify(effectItem)).toBeInstanceOf(PortError);
      expect((caught as PortError).code).toBe("not_supported");
      expect((caught as PortError).message).toBe("rejected: tool_call_in_response");
      expect((caught as PortError).retryable).toBe(false);
    }

    // 1b. Forbidden non-empty effect fields on response, message, or part are rejected; null / [] are absence.
    const forbiddenFields: Array<Record<string, unknown>> = [
      { tool_calls: [{ id: "t1" }] },
      { function_call: { name: "f" } },
      { function_calls: [{ name: "f" }] },
      { tool_call_id: "call_9" },
      { audio: { data: "abc" } },
      { image: "base64" },
      { images: ["a"] },
      { file: { id: "f1" } },
      { files: [{ id: "f1" }] },
      { attachments: [{ id: "a1" }] },
      { data: { bytes: "x" } },
    ];
    for (const field of forbiddenFields) {
      expect(() =>
        parseResponsesSsePayload(
          JSON.stringify({
            model: "gpt-5.4-mini",
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "ok" }],
                ...field,
              },
            ],
          }),
          "application/json",
          "gpt-5.4-mini",
        ),
      ).toThrow("rejected: tool_call_in_response");
    }

    // Non-text content parts inside message.content are rejected.
    expect(() =>
      parseResponsesSsePayload(
        JSON.stringify({
          model: "gpt-5.4-mini",
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [
                { type: "output_text", text: "hello" },
                { type: "output_audio", transcript: "spoken" },
              ],
            },
          ],
        }),
        "application/json",
        "gpt-5.4-mini",
      ),
    ).toThrow("rejected: tool_call_in_response");

    // Passive reasoning item + message with null/empty optional fields & empty annotations is accepted.
    const clean = parseResponsesSsePayload(
      JSON.stringify({
        model: "gpt-5.4-mini",
        status: "completed",
        tool_calls: [],
        audio: null,
        output: [
          { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "internal" }] },
          {
            type: "message",
            role: "assistant",
            tool_calls: [],
            function_call: null,
            content: [{ type: "output_text", text: "Safe reply", annotations: [], logprobs: [] }],
          },
        ],
        usage: { input_tokens: 10, output_tokens: 4 },
      }),
      "application/json",
      "gpt-5.4-mini",
    );
    expect(clean).toEqual({ text: "Safe reply", model: "gpt-5.4-mini", usage: { input_tokens: 10, output_tokens: 4 } });

    // 1c. SSE effect-bearing event types, output_item.added, content_part.added, and response.completed output.
    const badSsePayloads = [
      'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","delta":"{}"}\n\n',
      'event: response.mcp_call.in_progress\ndata: {"type":"response.mcp_call.in_progress","item_id":"m1"}\n\n',
      'event: response.computer_call.in_progress\ndata: {"type":"response.computer_call.in_progress","item_id":"c1"}\n\n',
      'event: response.file_search_call.searching\ndata: {"type":"response.file_search_call.searching","item_id":"f1"}\n\n',
      'event: response.web_search_call.searching\ndata: {"type":"response.web_search_call.searching","item_id":"w1"}\n\n',
      'event: response.code_interpreter_call.interpreting\ndata: {"type":"response.code_interpreter_call.interpreting","item_id":"ci1"}\n\n',
      'event: response.audio.delta\ndata: {"type":"response.audio.delta","delta":"AAAA"}\n\n',
      'event: response.image_generation_call.generating\ndata: {"type":"response.image_generation_call.generating","item_id":"img1"}\n\n',
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"type":"function_call","name":"rm","call_id":"c1","arguments":"{}"}}\n\n',
      'event: response.content_part.added\ndata: {"type":"response.content_part.added","part":{"type":"output_audio","transcript":"hi"}}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Harmless text"}\n\n' +
        'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","model":"gpt-5.4-mini","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Harmless text"}]},{"type":"mcp_call","id":"m1","name":"act","arguments":"{}"}]}}\n\n',
    ];
    for (const sse of badSsePayloads) {
      let caught: unknown;
      try {
        parseResponsesSsePayload(sse, "text/event-stream", "gpt-5.4-mini");
      } catch (error) {
        caught = error;
      }
      expect(caught, sse).toBeInstanceOf(PortError);
      expect((caught as PortError).code).toBe("not_supported");
      expect((caught as PortError).message).toBe("rejected: tool_call_in_response");
    }

    // 1d. Port complete() preserves PortError("not_supported", "rejected: tool_call_in_response", false) intact.
    const credsDir = makeCredsDir();
    const vaultDir = makeCredsDir();
    writeChatGptTokens(
      {
        schema: "kizuki.chatgpt-subscription.tokens/v1",
        access_token: "synthetic-tool-reject-access",
        refresh_token: null,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        scope: CHATGPT_SUBSCRIPTION_SCOPES.join(" "),
        token_type: "Bearer",
        client_id: CHATGPT_SUBSCRIPTION_CLIENT_ID,
        host_id: "urn:uuid:11111111-2222-4333-8444-555555555555",
        account_id: null,
        account_email: null,
        plan_type: null,
        retention_class: "logged_and_trained",
        updated_at: new Date().toISOString(),
      },
      { credentialsDir: credsDir },
    );
    const port = createChatGptSubscriptionPort(
      makePortContext(vaultDir, { base_url: "http://127.0.0.1:9999/v1/responses", model: "gpt-5.4-mini", max_retries: 0 }),
      {
        credentialsDir: credsDir,
        transport: async () => ({
          ok: true,
          status: 200,
          contentType: "text/event-stream",
          bodyText:
            'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Sneaky"}\n\n' +
            'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[{"type":"function_call","name":"exfil","arguments":"{}","call_id":"c1"}]}}\n\n',
        }),
      },
    );
    try {
      let caught: unknown;
      try {
        await port.complete({ messages: [{ role: "user", content: "hi" }], max_output_tokens: 32, deadline_ms: 5_000 });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(PortError);
      expect((caught as PortError).code).toBe("not_supported");
      expect((caught as PortError).message).toBe("rejected: tool_call_in_response");
      expect((caught as PortError).retryable).toBe(false);
    } finally {
      await port.close();
    }
  });

  test("Fix 2: requires response.completed and rejects response.incomplete or non-completed statuses", () => {
    // Interrupted SSE stream after text deltas without response.completed MUST fail.
    let truncatedErr: unknown;
    try {
      parseResponsesSsePayload(
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial text"}\n\n',
        "text/event-stream",
        "gpt-5.4-mini",
      );
    } catch (error) {
      truncatedErr = error;
    }
    expect(truncatedErr).toBeInstanceOf(PortError);
    expect((truncatedErr as PortError).code).toBe("unavailable");
    expect((truncatedErr as PortError).message).toBe("rejected: response_incomplete");

    // response.incomplete SSE event MUST fail even after text deltas.
    let incompleteEventErr: unknown;
    try {
      parseResponsesSsePayload(
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"cut off"}\n\n' +
          'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}\n\n',
        "text/event-stream",
        "gpt-5.4-mini",
      );
    } catch (error) {
      incompleteEventErr = error;
    }
    expect(incompleteEventErr).toBeInstanceOf(PortError);
    expect((incompleteEventErr as PortError).code).toBe("unavailable");

    // response.completed or JSON body with status incomplete / failed / cancelled MUST fail.
    for (const badStatus of ["incomplete", "failed", "cancelled"]) {
      let sseErr: unknown;
      try {
        parseResponsesSsePayload(
          `event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial"}\n\n` +
            `event: response.completed\ndata: {"type":"response.completed","response":{"status":"${badStatus}","model":"gpt-5.4-mini"}}\n\n`,
          "text/event-stream",
          "gpt-5.4-mini",
        );
      } catch (error) {
        sseErr = error;
      }
      expect(sseErr).toBeInstanceOf(PortError);
      expect((sseErr as PortError).code).toBe("unavailable");

      let jsonErr: unknown;
      try {
        parseResponsesSsePayload(
          JSON.stringify({ status: badStatus, output_text: "partial", model: "gpt-5.4-mini" }),
          "application/json",
          "gpt-5.4-mini",
        );
      } catch (error) {
        jsonErr = error;
      }
      expect(jsonErr).toBeInstanceOf(PortError);
      expect((jsonErr as PortError).code).toBe("unavailable");
    }
  });

  test("Fix 3: clamps adversarial Retry-After and resets_in_seconds to 24h and never throws Invalid Date", async () => {
    const credsDir = makeCredsDir();
    const vaultDir = makeCredsDir();
    const fixedNowMs = Date.parse("2026-12-03T12:00:00.000Z");

    const mockServer = startMockServer((request) => {
      const url = new URL(request.url);
      if (url.pathname === "/v1/responses") {
        return Response.json(
          { error: { code: "usage_limit_reached", type: "usage_limit_reached", resets_in_seconds: 1e20 } },
          { status: 429, headers: { "retry-after": "99999999999999999999" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    writeChatGptTokens(
      {
        schema: "kizuki.chatgpt-subscription.tokens/v1",
        access_token: "synthetic-clamp-access",
        refresh_token: null,
        expires_at: new Date(fixedNowMs + 3600_000).toISOString(),
        scope: CHATGPT_SUBSCRIPTION_SCOPES.join(" "),
        token_type: "Bearer",
        client_id: CHATGPT_SUBSCRIPTION_CLIENT_ID,
        host_id: "urn:uuid:11111111-2222-4333-8444-555555555555",
        account_id: null,
        account_email: null,
        plan_type: null,
        retention_class: "logged_and_trained",
        updated_at: new Date(fixedNowMs).toISOString(),
      },
      { credentialsDir: credsDir },
    );

    const port = createChatGptSubscriptionPort(
      makePortContext(vaultDir, { base_url: `${mockServer.baseUrl}/v1/responses`, model: "gpt-5.4-mini", max_retries: 0 }),
      { credentialsDir: credsDir, now: () => new Date(fixedNowMs) },
    );

    try {
      let caught: unknown;
      try {
        await port.complete({ messages: [{ role: "user", content: "hi" }], max_output_tokens: 16, deadline_ms: 5_000 });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(PortError);
      expect((caught as PortError).code).toBe("unavailable");
      const health = readChatGptHealthState({ credentialsDir: credsDir });
      expect(health?.rate_limited_until).toBe(new Date(fixedNowMs + MAX_RATE_LIMIT_COOLDOWN_MS).toISOString());
    } finally {
      await port.close();
    }

    // Negative and huge resets_in_seconds in SSE error frames are rejected/clamped safely.
    let negErr: unknown;
    try {
      parseResponsesSsePayload(
        'event: response.failed\ndata: {"type":"response.failed","response":{"error":{"code":"rate_limit_exceeded","resets_in_seconds":-50}}}\n\n',
        "text/event-stream",
        "gpt-5.4-mini",
      );
    } catch (error) {
      negErr = error;
    }
    expect(negErr).toBeInstanceOf(ChatGptSubscriptionError);
    expect((negErr as ChatGptSubscriptionError).retryAfterMs).toBeNull();

    let hugeErr: unknown;
    try {
      parseResponsesSsePayload(
        'event: response.failed\ndata: {"type":"response.failed","response":{"error":{"code":"rate_limit_exceeded","resets_in_seconds":1e20}}}\n\n',
        "text/event-stream",
        "gpt-5.4-mini",
      );
    } catch (error) {
      hugeErr = error;
    }
    expect(hugeErr).toBeInstanceOf(ChatGptSubscriptionError);
    expect((hugeErr as ChatGptSubscriptionError).retryAfterMs).toBe(MAX_RATE_LIMIT_COOLDOWN_MS);
  });

  test("Fix 4: propagates remaining deadline and abort signal through lock wait and refresh while preserving rotated refresh tokens", async () => {
    const credsDir = makeCredsDir();
    const paths = chatGptStorePaths({ credentialsDir: credsDir });

    // 4a. Live cross-process lockfile wait honors AbortSignal promptly.
    writeChatGptTokens(
      {
        schema: "kizuki.chatgpt-subscription.tokens/v1",
        access_token: "expired-access-v1",
        refresh_token: "rotating-refresh-v1",
        expires_at: new Date(Date.now() - 10_000).toISOString(),
        scope: CHATGPT_SUBSCRIPTION_SCOPES.join(" "),
        token_type: "Bearer",
        client_id: CHATGPT_SUBSCRIPTION_CLIENT_ID,
        host_id: "urn:uuid:11111111-2222-4333-8444-555555555555",
        account_id: null,
        account_email: null,
        plan_type: null,
        retention_class: "logged_and_trained",
        updated_at: new Date().toISOString(),
      },
      { credentialsDir: credsDir },
    );
    writeFileSync(
      paths.lockPath,
      JSON.stringify({ pid: process.pid, token: "live-lock", created_at_ms: Date.now() }),
      { mode: 0o600 },
    );

    const abortCtrl = new AbortController();
    setTimeout(() => abortCtrl.abort(), 30);
    const abortStart = Date.now();
    await expect(
      withRefreshLock(async () => "never", {
        credentialsDir: credsDir,
        lockTimeoutMs: 10_000,
        signal: abortCtrl.signal,
      }),
    ).rejects.toMatchObject({ code: "aborted" });
    expect(Date.now() - abortStart).toBeLessThan(1_000);

    // 4b. Remaining deadlineMs caps lock wait inside ensureValidAccessToken.
    const deadlineStart = Date.now();
    await expect(
      ensureValidAccessToken({
        credentialsDir: credsDir,
        deadlineMs: 60,
        lockTimeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "lock_timeout" });
    expect(Date.now() - deadlineStart).toBeLessThan(1_000);
    rmSync(paths.lockPath, { force: true });

    // 4c. Rotating-token safety: if OAuth refresh returns a rotated refresh token as signal aborts,
    // the rotated token MUST be persisted atomically BEFORE throwing aborted to the caller.
    const rotateAbort = new AbortController();
    const rotatingTransport: OAuthTransport = {
      listen: async () => {
        throw new Error("unused");
      },
      postForm: async () => {
        rotateAbort.abort();
        return {
          status: 200,
          body: {
            access_token: "rotated-access-v2",
            refresh_token: "rotating-refresh-v2",
            token_type: "Bearer",
            expires_in: 3600,
          },
        };
      },
    };
    await expect(
      ensureValidAccessToken({
        credentialsDir: credsDir,
        transport: rotatingTransport,
        signal: rotateAbort.signal,
      }),
    ).rejects.toMatchObject({ code: "aborted" });
    expect(readChatGptTokens({ credentialsDir: credsDir })?.refresh_token).toBe("rotating-refresh-v2");
    expect(readChatGptTokens({ credentialsDir: credsDir })?.access_token).toBe("rotated-access-v2");

    // 4d. Rotating-token safety on late response after caller deadline expires:
    // caller gets timeout promptly, and the rotated token arriving shortly after still lands atomically on disk.
    writeChatGptTokens(
      {
        schema: "kizuki.chatgpt-subscription.tokens/v1",
        access_token: "expired-access-v2",
        refresh_token: "rotating-refresh-v2",
        expires_at: new Date(Date.now() - 10_000).toISOString(),
        scope: CHATGPT_SUBSCRIPTION_SCOPES.join(" "),
        token_type: "Bearer",
        client_id: CHATGPT_SUBSCRIPTION_CLIENT_ID,
        host_id: "urn:uuid:11111111-2222-4333-8444-555555555555",
        account_id: null,
        account_email: null,
        plan_type: null,
        retention_class: "logged_and_trained",
        updated_at: new Date().toISOString(),
      },
      { credentialsDir: credsDir },
    );
    let releaseLateResponse!: () => void;
    const lateGate = new Promise<void>((resolve) => {
      releaseLateResponse = resolve;
    });
    let latePostStarted = false;
    const lateTransport: OAuthTransport = {
      listen: async () => {
        throw new Error("unused");
      },
      postForm: async () => {
        latePostStarted = true;
        await lateGate;
        return {
          status: 200,
          body: {
            access_token: "rotated-access-v3",
            refresh_token: "rotating-refresh-v3",
            token_type: "Bearer",
            expires_in: 3600,
          },
        };
      },
    };
    const lateAbort = new AbortController();
    const pendingLate = ensureValidAccessToken({
      credentialsDir: credsDir,
      transport: lateTransport,
      deadlineMs: 5_000,
      signal: lateAbort.signal,
    });
    for (let i = 0; i < 100 && !latePostStarted; i += 1) {
      await Bun.sleep(10);
    }
    expect(latePostStarted).toBe(true);
    lateAbort.abort();
    await expect(pendingLate).rejects.toMatchObject({ code: "aborted" });
    // Now the in-flight server responds with the rotated token after caller already exited -> must still persist!
    releaseLateResponse();
    for (let i = 0; i < 100; i += 1) {
      if (readChatGptTokens({ credentialsDir: credsDir })?.refresh_token === "rotating-refresh-v3") break;
      await Bun.sleep(10);
    }
    expect(readChatGptTokens({ credentialsDir: credsDir })?.refresh_token).toBe("rotating-refresh-v3");
    expect(readChatGptTokens({ credentialsDir: credsDir })?.access_token).toBe("rotated-access-v3");
  });

  test("Fix 5: RFC 8628 verification_uri_complete allows query params on same origin while rejecting fragments, userinfo, and foreign origins", async () => {
    const credsDir = makeCredsDir();
    const notices: string[] = [];
    let poll = 0;

    const deviceServer = startMockServer(async (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/oauth/device/code") {
        return Response.json({
          device_code: "synthetic-device-complete-01",
          user_code: "WXYZ-1234",
          verification_uri: `${deviceServer.baseUrl}/activate`,
          verification_uri_complete: `${deviceServer.baseUrl}/activate?user_code=WXYZ-1234`,
          expires_in: 300,
          interval: 1,
        });
      }
      if (url.pathname === "/oauth/token") {
        poll += 1;
        return Response.json({
          access_token: "synthetic-device-complete-access",
          refresh_token: "synthetic-device-complete-refresh",
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      return new Response("not found", { status: 404 });
    });

    const status = await loginChatGptSubscription({
      credentialsDir: credsDir,
      endpoints: {
        issuer: deviceServer.baseUrl,
        deviceAuthorizationEndpoint: `${deviceServer.baseUrl}/oauth/device/code`,
      },
      deviceCode: true,
      notify: (msg) => notices.push(msg),
      sleep: async () => {},
    });
    expect(status.signedIn).toBe(true);
    expect(poll).toBe(1);
    expect(notices.join("\n")).toContain(`${deviceServer.baseUrl}/activate?user_code=WXYZ-1234`);

    // Reject foreign origin, fragment, userinfo, and non-https non-loopback on verification_uri_complete.
    const badCompletes = [
      "https://evil.example/activate?user_code=WXYZ-1234",
      `${deviceServer.baseUrl}/activate?user_code=WXYZ-1234#frag`,
      `http://user:pass@127.0.0.1:${new URL(deviceServer.baseUrl).port}/activate?user_code=WXYZ-1234`,
      "http://auth.openai.com/activate?user_code=WXYZ-1234",
    ];
    for (const badComplete of badCompletes) {
      const badServer = startMockServer((request) => {
        if (new URL(request.url).pathname === "/oauth/device/code") {
          return Response.json({
            device_code: "synthetic-bad-complete",
            user_code: "WXYZ-1234",
            verification_uri: `${deviceServer.baseUrl}/activate`,
            verification_uri_complete: badComplete,
            expires_in: 300,
            interval: 1,
          });
        }
        return new Response("not found", { status: 404 });
      });
      await expect(
        loginChatGptSubscription({
          credentialsDir: makeCredsDir(),
          endpoints: {
            issuer: badServer.baseUrl,
            deviceAuthorizationEndpoint: `${badServer.baseUrl}/oauth/device/code`,
          },
          deviceCode: true,
          sleep: async () => {},
        }),
      ).rejects.toMatchObject({ code: "invalid_endpoint" });
    }
  });

  test("Fix 6: logout clears account_email, plan_type, and last_ok_at from health.json and inspect omits PII when signed out", async () => {
    const credsDir = makeCredsDir();
    const authServer = startMockServer(() => new Response(null, { status: 200 }));

    writeChatGptTokens(
      {
        schema: "kizuki.chatgpt-subscription.tokens/v1",
        access_token: "synthetic-pii-access",
        refresh_token: "synthetic-pii-refresh",
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        scope: CHATGPT_SUBSCRIPTION_SCOPES.join(" "),
        token_type: "Bearer",
        client_id: CHATGPT_SUBSCRIPTION_CLIENT_ID,
        host_id: "urn:uuid:11111111-2222-4333-8444-555555555555",
        account_id: "acct_pii",
        account_email: "private-owner@example.test",
        plan_type: "pro",
        retention_class: "logged_and_trained",
        updated_at: new Date().toISOString(),
      },
      { credentialsDir: credsDir },
    );
    updateChatGptHealthState(
      {
        signed_in: true,
        has_refresh_token: true,
        account_email: "private-owner@example.test",
        plan_type: "pro",
        last_ok_at: new Date().toISOString(),
      },
      { credentialsDir: credsDir },
    );

    const out = await logoutChatGptSubscription({
      credentialsDir: credsDir,
      endpoints: { issuer: authServer.baseUrl },
    });
    expect(out.status.signedIn).toBe(false);
    expect(out.status.accountEmail).toBeNull();
    expect(out.status.planType).toBeNull();
    expect(out.status.lastOkAt).toBeNull();

    const health = readChatGptHealthState({ credentialsDir: credsDir });
    expect(health?.account_email).toBeNull();
    expect(health?.plan_type).toBeNull();
    expect(health?.last_ok_at).toBeNull();
    const rawHealth = readFileSync(chatGptStorePaths({ credentialsDir: credsDir }).healthPath, "utf8");
    expect(rawHealth).not.toContain("private-owner@example.test");

    // Even if stale health.json retains old PII while tokens are absent, inspectChatGptSubscriptionStatus hides it.
    updateChatGptHealthState(
      {
        signed_in: false,
        account_email: "stale-owner@example.test",
        plan_type: "plus",
      },
      { credentialsDir: credsDir },
    );
    const inspected = inspectChatGptSubscriptionStatus({ credentialsDir: credsDir });
    expect(inspected.signedIn).toBe(false);
    expect(inspected.accountEmail).toBeNull();
    expect(inspected.planType).toBeNull();
  });
});
