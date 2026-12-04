# Sign in with ChatGPT (Subscription Inference)

Kizuki can run extraction, canon writing, and consolidation inference on your own ChatGPT subscription using OpenAI's official open-source client OAuth flow ("Sign in with ChatGPT") and the Responses API (`POST https://api.openai.com/v1/responses`), without a separate API key or router account.

## Privacy and Data Terms (`logged_and_trained`)

ChatGPT subscription data terms differ from OpenAI API zero-retention routing:

- Kizuki explicitly declares retention class `logged_and_trained` for `kizuki.llm.chatgpt-subscription`.
- `zero_retention` and `logged_no_training` cannot be declared on this provider.
- Source consent remains separate and explicit. Switching a vault from another model provider (or from `kizuki.llm.none`) to `kizuki.llm.chatgpt-subscription` requires a new source grant revision naming the ChatGPT Responses endpoint (`https://api.openai.com/v1/responses`), model ID, and an accepted retention class (`logged_and_trained` or `provider_managed`).
- Kizuki's pre-egress secret scrubber, nonce fence, sensitivity floors, and daily extraction budgets apply unchanged.
- No new MCP tools are added; this is strictly a model-port provider and owner configuration surface.

## Sign In (Desktop and Headless)

### Desktop browser flow

```bash
kizuki model login chatgpt
```

By default, Kizuki:

1. Generates a persistent opaque local `ext_agent_host_id` (`urn:uuid:...`) stored outside the vault and `serve.toml`.
2. Starts a short-lived loopback callback server on `http://127.0.0.1:<ephemeral-port>/auth/callback` with PKCE S256 and a cryptographic `state` nonce.
3. Opens `https://auth.openai.com/oauth/authorize` (`client_id=dynamic_agent_client`, `agent_name_hint=Kizuki`, `resource=https://api.openai.com/v1`, scopes `openid profile email offline_access resource.invoke chatgpt.tokens.use.direct`).
4. Exchanges the authorization code for an access token and rotating refresh token, saving them only in Kizuki's private credential directory (`0600` file permissions, atomic write).
5. Writes non-secret provider selection (`id = "kizuki.llm.chatgpt-subscription"`, `base_url`, `model`, `retention = "logged_and_trained"`) to `.kizuki/serve.toml`.

To pick a different subscription model tier (default fast tier: `gpt-5.4-mini`):

```bash
kizuki model login chatgpt --model gpt-5.4-mini
```

### Headless / SSH flow (`--no-browser` and `--device-code`)

On a headless server or remote SSH session:

```bash
kizuki model login chatgpt --no-browser
```

Kizuki skips desktop browser launch, prints the authorization URL, and prints the exact `ssh -L <port>:127.0.0.1:<port> <host>` command to forward the loopback callback from a machine with a browser. In an interactive terminal, you may also paste the final callback URL directly.

If `--device-code` is passed, Kizuki checks for a configured or OIDC-discovered RFC 8628 `device_authorization_endpoint` and polls `urn:ietf:params:oauth:grant-type:device_code` (honoring `authorization_pending`, `slow_down`, `expired_token`, and `access_denied`). When the issuer does not advertise a device authorization endpoint, Kizuki falls back cleanly to headless PKCE loopback sign-in.

### Local App

The local Kizuki App (`kizuki app`) exposes matching Sign in with ChatGPT, Sign out of ChatGPT, connection test, status, and `logged_and_trained` terms disclosure controls under **Settings -> Organise with a model** and **Sources -> Model use**.

## Single-Refresher Token Isolation

OpenAI issues single-use rotating refresh tokens. Two clients refreshing the same token family can invalidate the session.

- Kizuki signs in on its own and **never** reads or copies tokens from another CLI or external auth store.
- Tokens are stored only under Kizuki's private credential store directory (`$KIZUKI_CREDENTIALS_DIR`, `$XDG_CONFIG_HOME/kizuki/credentials`, or `~/.config/kizuki/credentials`) as `kizuki.llm.chatgpt-subscription.json` (`0600`, atomic temp + `fsync` + `rename`). Tokens are never written into `.kizuki/serve.toml` or any vault file.
- A cross-process advisory lockfile (`kizuki.llm.chatgpt-subscription.refresh.lock`) with stale-lock recovery serializes refreshes across the background daemon and foreground CLI processes. After acquiring the lock, a waiting process re-reads disk state and reuses any token already rotated by the previous lock holder without issuing a duplicate refresh.

## Responses API, Rate Limits, and Daily Budgets

- Inference calls `POST https://api.openai.com/v1/responses` with `{ model, instructions, input, store: false, stream: true }`, omitting subscription-unsupported parameters (`temperature`, `top_p`, `max_output_tokens`).
- Responses SSE events (`response.output_text.delta`, `response.completed`, `response.failed`, `error`) are parsed with bounded response sizes, request deadlines, HTTP redirect refusal (`redirect: "error"`), and secret redaction on every error path.
- Input and output token counts reported by `response.completed` are metered into Kizuki's existing SQLite `budget_ledger` (`model_calls_per_day` and `model_output_tokens_per_day`).
- HTTP `429`, `usage_limit_reached`, and `Retry-After` responses persist sanitized non-secret backoff metadata (`rate_limited_until`, `usage_cap_reached`, `last_error_code`) in `kizuki.llm.chatgpt-subscription.health.json` so the daemon backs off cleanly instead of hammering the endpoint.

## Checking Status and Health

```bash
kizuki model status
kizuki model status --json
kizuki doctor
```

Both `kizuki model status` and `kizuki doctor` report:

- Active provider, model, endpoint, and `logged_and_trained` retention disclosure
- Whether a ChatGPT subscription session is signed in, token expiry, account email/plan metadata (when present), active rate-limit or usage-cap backoff window, and last error code
- Daily call and output-token budget occupancy (in `kizuki model status`)

No access tokens or refresh tokens ever appear in CLI output, App responses, run receipts, or logs.

## Sign Out and Revocation

```bash
kizuki model logout chatgpt
```

Logout acquires the refresh lock, revokes stored refresh and access tokens best-effort at `https://auth.openai.com/api/accounts/oauth/revoke`, unconditionally deletes the local token file even when offline or already revoked, resets sanitized health state to signed out, and sets `.kizuki/serve.toml` `[ports.llm]` back to `kizuki.llm.none` so model rails stop cleanly while local capture and search continue uninterrupted.
