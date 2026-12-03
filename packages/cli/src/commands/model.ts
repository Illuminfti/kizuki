import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  budgetDay,
  inspectSourceGrant,
  listConnections,
  loadServeConfig,
  readDailyBudget,
  retentionAccepted,
  type OAuthTransport,
} from "@kizuki/core";
import {
  CHATGPT_SUBSCRIPTION_DEFAULT_MODEL,
  CHATGPT_SUBSCRIPTION_PROVIDER_ID,
  CHATGPT_SUBSCRIPTION_RESPONSES_ENDPOINT,
  CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
  CHATGPT_SUBSCRIPTION_TERMS_DISCLOSURE,
  inspectChatGptSubscriptionStatus,
  loginChatGptSubscription,
  logoutChatGptSubscription,
  parseChatGptSubscriptionConfig,
  type ChatGptAuthEndpointOverrides,
  type ChatGptLoginOptions,
  type ChatGptLogoutOptions,
  type ChatGptLogoutResult,
  type ChatGptStoreOptions,
  type ChatGptSubscriptionStatus,
} from "@kizuki/llm/chatgpt-subscription";
import { UsageError, extractVault, parseArguments } from "../args";
import { configPath, readConfig } from "../config";
import { resolveVault, withReadVault } from "../context";
import { jsonEnvelope } from "../output";
import {
  openChatGptBrowser,
  readModelSettings,
  saveModelSettings,
  type AppModelSettingsStatus,
} from "../app/model-settings";
import type { CliIo, Command, CommandHelpSchema } from "./index";

export const MODEL_SCHEMA = {
  options: ["--model"],
  flags: ["--no-browser", "--device-code", "--json"],
  defaults: { "--model": CHATGPT_SUBSCRIPTION_DEFAULT_MODEL },
} as const satisfies CommandHelpSchema;

export interface ModelCommandDeps {
  readonly login?: (options: ChatGptLoginOptions) => Promise<ChatGptSubscriptionStatus>;
  readonly logout?: (options: ChatGptLogoutOptions) => Promise<ChatGptLogoutResult>;
  readonly inspectStatus?: (options: ChatGptStoreOptions) => ChatGptSubscriptionStatus;
  readonly openUrl?: (url: string) => Promise<void>;
  readonly endpoints?: ChatGptAuthEndpointOverrides;
  readonly transport?: OAuthTransport;
  readonly now?: () => Date;
}

function tryResolveInitializedVault(io: CliIo, override: string | null): string | null {
  try {
    const resolved = resolveVault(io.env, readConfig(configPath(io.env)), override);
    return existsSync(join(resolved, ".kizuki", "kizuki.db")) ? resolved : null;
  } catch {
    return null;
  }
}

async function countSourcesNeedingGrantRevision(
  io: CliIo,
  vaultPath: string,
  modelEndpoint: string,
  model: string,
): Promise<number> {
  try {
    return await withReadVault(
      { ...io, vaultOverride: vaultPath },
      async (ctx) => {
        let count = 0;
        for (const conn of listConnections(ctx.db)) {
          const grant = inspectSourceGrant(ctx.db, conn.source_key);
          if (grant === null || grant.status !== "active") continue;
          const egress = grant.policy.egress;
          if (
            egress === "local_only" ||
            egress.model_endpoint !== modelEndpoint ||
            egress.model !== model ||
            !retentionAccepted(egress.external_retention, CHATGPT_SUBSCRIPTION_RETENTION_CLASS)
          ) {
            count += 1;
          }
        }
        return count;
      },
      { retrieval: "none" },
    );
  } catch {
    return 0;
  }
}

async function readDailyModelBudget(
  io: CliIo,
  vaultPath: string,
  now: () => Date,
): Promise<{
  readonly day: string;
  readonly calls_used: number;
  readonly calls_limit: number;
  readonly output_tokens_used: number;
  readonly output_tokens_limit: number;
} | null> {
  try {
    const config = loadServeConfig(vaultPath);
    const day = budgetDay(now().toISOString());
    return await withReadVault(
      { ...io, vaultOverride: vaultPath },
      async (ctx) => ({
        day,
        calls_used: readDailyBudget(ctx.db, day, "model_calls_per_day"),
        calls_limit: config.extraction.max_calls_per_day,
        output_tokens_used: readDailyBudget(ctx.db, day, "model_output_tokens_per_day"),
        output_tokens_limit: config.extraction.max_output_tokens_per_day,
      }),
      { retrieval: "none" },
    );
  } catch {
    return null;
  }
}

export function createModelCommand(deps: ModelCommandDeps = {}): Command {
  const doLogin = deps.login ?? loginChatGptSubscription;
  const doLogout = deps.logout ?? logoutChatGptSubscription;
  const doInspect = deps.inspectStatus ?? inspectChatGptSubscriptionStatus;
  const openUrl = deps.openUrl ?? openChatGptBrowser;
  const now = deps.now ?? (() => new Date());

  return {
    name: "model",
    usage:
      "model login chatgpt [--no-browser] [--device-code] [--model ID] [--json] | model logout chatgpt [--json] | model status [--json]",
    summary: "sign in with ChatGPT, inspect subscription status, or sign out and stop subscription rails",
    schema: MODEL_SCHEMA,
    async run(io: CliIo, args: string[]): Promise<number> {
      const extracted = extractVault(args);
      const vaultOverride = extracted.vault ?? io.vaultOverride;
      const effectiveIo: CliIo = vaultOverride === io.vaultOverride ? io : { ...io, vaultOverride };
      const parsed = parseArguments(extracted.rest, {
        options: [...MODEL_SCHEMA.options],
        flags: [...MODEL_SCHEMA.flags],
      });
      const [verb, provider] = parsed.positionals;
      const json = parsed.flags.has("--json");

      if (verb === "login") {
        if (provider !== "chatgpt" || parsed.positionals.length !== 2) {
          throw new UsageError(this.usage);
        }
        const modelArg = parsed.options.get("--model") ?? CHATGPT_SUBSCRIPTION_DEFAULT_MODEL;
        const responsesBase = deps.endpoints?.responsesEndpoint ?? CHATGPT_SUBSCRIPTION_RESPONSES_ENDPOINT;
        const validated = parseChatGptSubscriptionConfig({
          model: modelArg,
          base_url: responsesBase,
          retention: CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
        });
        const noBrowser = parsed.flags.has("--no-browser");
        const deviceCode = parsed.flags.has("--device-code");

        effectiveIo.err(CHATGPT_SUBSCRIPTION_TERMS_DISCLOSURE);
        effectiveIo.err(
          "Tokens are stored privately in Kizuki's credential store outside the vault and serve.toml (single-refresher isolated session).",
        );

        const status = await doLogin({
          env: effectiveIo.env,
          noBrowser,
          deviceCode,
          openUrl,
          notify: (line) => effectiveIo.err(line),
          ...(noBrowser && effectiveIo.stdinIsTTY
            ? {
                readManualCallback: async () => {
                  const pasted = await effectiveIo.prompt(
                    "Or paste the full callback URL (or press Enter while using SSH port forwarding): ",
                  );
                  return pasted.trim().length > 0 ? pasted.trim() : null;
                },
              }
            : {}),
          ...(deps.endpoints === undefined ? {} : { endpoints: deps.endpoints }),
          ...(deps.transport === undefined ? {} : { transport: deps.transport }),
          now,
        });

        const vaultPath = tryResolveInitializedVault(effectiveIo, vaultOverride);
        let vaultConfigured = false;
        let revision: string | null = null;
        let sourcesNeedingGrantRevision = 0;

        if (vaultPath !== null) {
          const current = await readModelSettings(vaultPath, effectiveIo.env);
          const saved = await saveModelSettings(
            vaultPath,
            {
              expected_revision: current.revision,
              selection: {
                kind: "chatgpt_subscription",
                model: validated.model,
                base_url: validated.base_url,
              },
              credential: { action: "clear" },
            },
            effectiveIo.env,
          );
          vaultConfigured = true;
          revision = saved.revision;
          sourcesNeedingGrantRevision = await countSourcesNeedingGrantRevision(
            effectiveIo,
            vaultPath,
            validated.base_url,
            validated.model,
          );
        }

        const payload = {
          action: "login",
          provider: CHATGPT_SUBSCRIPTION_PROVIDER_ID,
          model: validated.model,
          model_endpoint: validated.base_url,
          retention_class: CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
          terms_disclosure: CHATGPT_SUBSCRIPTION_TERMS_DISCLOSURE,
          vault_configured: vaultConfigured,
          revision,
          sources_needing_grant_revision: sourcesNeedingGrantRevision,
          status,
        };

        if (json) {
          effectiveIo.out(jsonEnvelope("model", "ok", payload));
        } else {
          effectiveIo.out(
            `chatgpt-subscription signed_in=${status.signedIn ? "yes" : "no"} model=${validated.model} retention=${CHATGPT_SUBSCRIPTION_RETENTION_CLASS}`,
          );
          if (status.accountEmail !== null) {
            effectiveIo.out(
              `account=${status.accountEmail}${status.planType === null ? "" : ` plan=${status.planType}`}`,
            );
          }
          effectiveIo.out(`endpoint=${validated.base_url}`);
          effectiveIo.out(`terms: ${CHATGPT_SUBSCRIPTION_TERMS_DISCLOSURE}`);
          if (vaultConfigured) {
            effectiveIo.out(
              `vault_configured=yes sources_needing_grant_revision=${sourcesNeedingGrantRevision}`,
            );
            if (sourcesNeedingGrantRevision > 0) {
              effectiveIo.out(
                "Switching providers requires a new source grant revision before extraction sends source text to this endpoint (use: kizuki connect grant).",
              );
            }
          } else {
            effectiveIo.out("vault_configured=no (run with --vault <path> or configure a default vault to bind serve.toml)");
          }
        }
        return 0;
      }

      if (verb === "logout") {
        if (
          provider !== "chatgpt" ||
          parsed.positionals.length !== 2 ||
          parsed.options.size !== 0 ||
          parsed.flags.has("--no-browser") ||
          parsed.flags.has("--device-code")
        ) {
          throw new UsageError(this.usage);
        }

        const result = await doLogout({
          env: effectiveIo.env,
          ...(deps.endpoints === undefined ? {} : { endpoints: deps.endpoints }),
          ...(deps.transport === undefined ? {} : { transport: deps.transport }),
          now,
        });

        const vaultPath = tryResolveInitializedVault(effectiveIo, vaultOverride);
        let vaultModelDisabled = false;
        let revision: string | null = null;
        if (vaultPath !== null) {
          const current = await readModelSettings(vaultPath, effectiveIo.env);
          if (current.selection.kind === "chatgpt_subscription") {
            const saved = await saveModelSettings(
              vaultPath,
              {
                expected_revision: current.revision,
                selection: { kind: "none" },
                credential: { action: "clear" },
              },
              effectiveIo.env,
            );
            vaultModelDisabled = true;
            revision = saved.revision;
          }
        }

        const payload = {
          action: "logout",
          provider: CHATGPT_SUBSCRIPTION_PROVIDER_ID,
          had_tokens: result.hadTokens,
          revoked_remote: result.revokedRemote,
          remote_error: result.remoteError,
          tokens_deleted: true,
          vault_model_disabled: vaultModelDisabled,
          revision,
          status: result.status,
        };

        if (json) {
          effectiveIo.out(jsonEnvelope("model", "ok", payload));
        } else {
          effectiveIo.out(
            `chatgpt-subscription signed_in=no tokens_deleted=yes revoked_remote=${result.revokedRemote ? "yes" : "no"} vault_model_disabled=${vaultModelDisabled ? "yes" : "no"}`,
          );
          if (result.remoteError !== null) {
            effectiveIo.err(`note: remote revocation did not confirm (${result.remoteError}); local tokens were deleted.`);
          }
          if (vaultModelDisabled) {
            effectiveIo.out("model rails stopped: [ports.llm] set to kizuki.llm.none");
          }
        }
        return 0;
      }

      if (verb === "status") {
        if (
          parsed.positionals.length !== 1 ||
          parsed.options.size !== 0 ||
          parsed.flags.has("--no-browser") ||
          parsed.flags.has("--device-code")
        ) {
          throw new UsageError(this.usage);
        }

        const subscription = doInspect({ env: effectiveIo.env, now });
        const vaultPath = tryResolveInitializedVault(effectiveIo, vaultOverride);
        let settings: AppModelSettingsStatus | null = null;
        let budget: Awaited<ReturnType<typeof readDailyModelBudget>> = null;
        if (vaultPath !== null) {
          try {
            settings = await readModelSettings(vaultPath, effectiveIo.env, { reconcile: false });
          } catch {
            settings = null;
          }
          budget = await readDailyModelBudget(effectiveIo, vaultPath, now);
        }

        const payload = {
          selection: settings?.selection ?? { kind: "none" as const },
          credential: settings?.credential ?? (subscription.signedIn ? "configured" : "none"),
          chatgpt_subscription: subscription,
          daily_budget: budget,
          terms_disclosure: CHATGPT_SUBSCRIPTION_TERMS_DISCLOSURE,
        };

        if (json) {
          effectiveIo.out(jsonEnvelope("model", "ok", payload));
        } else {
          const sel = payload.selection;
          if (sel.kind === "none") {
            effectiveIo.out("model=none");
          } else if (sel.kind === "chatgpt_subscription") {
            effectiveIo.out(
              `model=${sel.model} provider=${CHATGPT_SUBSCRIPTION_PROVIDER_ID} endpoint=${sel.model_endpoint} retention=${sel.retention}`,
            );
          } else {
            effectiveIo.out(
              `model=${sel.model} provider=kizuki.llm.openai-compatible endpoint=${sel.model_endpoint}`,
            );
          }
          effectiveIo.out(
            `chatgpt-subscription signed_in=${subscription.signedIn ? "yes" : "no"} expired=${subscription.expired ? "yes" : "no"} expires_at=${subscription.expiresAt ?? "none"} rate_limited=${subscription.rateLimited ? "yes" : "no"} usage_cap=${subscription.usageCapReached ? "yes" : "no"} retention=${subscription.retentionClass}`,
          );
          if (subscription.accountEmail !== null) {
            effectiveIo.out(
              `account=${subscription.accountEmail}${subscription.planType === null ? "" : ` plan=${subscription.planType}`}`,
            );
          }
          if (subscription.rateLimitedUntil !== null) {
            effectiveIo.out(`rate_limited_until=${subscription.rateLimitedUntil}`);
          }
          if (subscription.lastErrorCode !== null) {
            effectiveIo.out(`last_error=${subscription.lastErrorCode}`);
          }
          if (budget !== null) {
            effectiveIo.out(
              `daily_budget day=${budget.day} calls=${budget.calls_used}/${budget.calls_limit} output_tokens=${budget.output_tokens_used}/${budget.output_tokens_limit}`,
            );
          }
          if (sel.kind === "chatgpt_subscription" || subscription.signedIn) {
            effectiveIo.out(`terms: ${CHATGPT_SUBSCRIPTION_TERMS_DISCLOSURE}`);
          }
        }
        return 0;
      }

      throw new UsageError(this.usage);
    },
  };
}

export const modelCommand: Command = createModelCommand();
