import { inspectSourceCoverage } from "@kizuki/core/world";
import { sourceCoverageLines } from "../source-coverage";
import { inspectSourceGrant, listConnections, massWithdrawalHoldOf, retentionAccepted, resumeSourceRevocation, revokeSourceGrant, setSourceGrant } from "@kizuki/core";
import {
  CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
  CHATGPT_SUBSCRIPTION_TERMS_DISCLOSURE,
} from "@kizuki/llm/chatgpt-subscription";
import { readModelSelection } from "../app/model-settings";
import { createOwnedRetrievalInventory, OwnedRetrievalInventoryError } from "../owned-retrieval-inventory";
import { parseArguments, UsageError } from "../args";
import { withReadVault, withVault } from "../context";
import { egressDestination, egressRetention, egressView } from "../egress-view";
import { connectConsentSchema } from "../option-schema";
import { clean, jsonEnvelope } from "../output";
import { consentHint, expectedRevision, readSourcePolicy } from "../source-consent";
import { withdrawalHoldLine } from "../withdrawal-hold";
import type { CliIo } from "./index";

export async function runConnectConsent(io: CliIo, args: string[]): Promise<number> {
  const action = args[0];
  const schema = connectConsentSchema(action);
  if (schema === undefined) throw new UsageError("invalid arguments");
  const parsed = parseArguments(args.slice(1), schema);
  const source = parsed.options.get("--source");
  if (parsed.positionals.length !== 0) throw new UsageError("invalid arguments");
  if (source === undefined || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(source)) throw new UsageError("connect consent requires --source KEY");
  const operation = parsed.options.get("--operation-id");
  if (action !== "status" && (operation === undefined || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(operation) || operation.startsWith("complete:"))) throw new UsageError("--operation-id requires a unique identifier (1-128 ASCII letters, digits, _, ., :, -)");
  const revision = action === "grant" || action === "revoke" ? expectedRevision(parsed.options.get("--expected-revision")) : undefined;
  const file = parsed.options.get("--policy");
  if (action === "grant" && file === undefined) throw new UsageError("connect grant requires --policy FILE");
  const policy = file === undefined ? undefined : readSourcePolicy(file);
  return (action === "status" ? withReadVault : withVault)(io, async (ctx) => {
    // Consent outlives the connection: an owner must reach a disconnected source to inspect, widen or revoke it.
    const enrolled = listConnections(ctx.db, { includeDisconnected: true }).find((connection) => connection.source_key === source);
    if (enrolled === undefined) throw new Error("source_not_enrolled");
    let receipt;
    if (action === "grant") receipt = setSourceGrant(ctx.db, { source_key: source, expected_revision: revision!, operation_id: operation!, policy });
    if (action === "revoke") receipt = revokeSourceGrant(ctx.db, { source_key: source, expected_revision: revision!, operation_id: operation! });
    let maintenanceError: string | null = null;
    let grant = inspectSourceGrant(ctx.db, source);
    if (action === "resume-revocation") {
      if (grant === null || grant.revoke_operation !== operation) throw new Error("source_revocation_scope_mismatch");
      const inventory = createOwnedRetrievalInventory(ctx.vaultPath);
      try { grant = await resumeSourceRevocation(ctx.db, ctx.vaultPath, operation!, { ownedRetrieval: inventory }); }
      catch (error) {
        if (!(error instanceof OwnedRetrievalInventoryError)) throw error;
        maintenanceError = "owned_retrieval_inventory_unavailable";
        grant = inspectSourceGrant(ctx.db, source);
      } finally {
        try { await inventory.close(); } catch { maintenanceError = "owned_retrieval_shutdown_unavailable"; }
        maintenanceError = inventory.diagnostic() ?? maintenanceError;
      }
    }
    const coverage = action === "status" ? inspectSourceCoverage(ctx.db).find(report => report.source_key === source) : undefined;
    const hold = enrolled.disconnected_at === null ? massWithdrawalHoldOf(ctx.db, enrolled.connector_id, source) : null;
    const egress = egressView(ctx.vaultPath, grant);
    let configuredChatGpt: { readonly model_endpoint: string; readonly model: string } | null = null;
    try {
      const sel = readModelSelection(ctx.vaultPath, { reconcile: false }).selection;
      if (sel.kind === "chatgpt_subscription") {
        configuredChatGpt = { model_endpoint: sel.model_endpoint, model: sel.model };
      }
    } catch {
      configuredChatGpt = null;
    }
    const grantTargetsChatGpt =
      grant !== null &&
      grant.status === "active" &&
      grant.policy.egress !== "local_only" &&
      ((configuredChatGpt !== null &&
        grant.policy.egress.model_endpoint === configuredChatGpt.model_endpoint) ||
        grant.policy.egress.model_endpoint === "https://api.openai.com/v1/responses");
    const showChatGptTerms = configuredChatGpt !== null || grantTargetsChatGpt;
    const chatGptNeedsRevision =
      configuredChatGpt !== null &&
      grant !== null &&
      grant.status === "active" &&
      (grant.policy.egress === "local_only" ||
        grant.policy.egress.model_endpoint !== configuredChatGpt.model_endpoint ||
        grant.policy.egress.model !== configuredChatGpt.model ||
        !retentionAccepted(grant.policy.egress.external_retention, CHATGPT_SUBSCRIPTION_RETENTION_CLASS));
    const purge = maintenanceError !== null ? "pending" : grant?.status === "purged" && grant.purge_blockers.length === 0 ? "complete" : grant?.status === "denied" ? "pending" : "not_requested";
    const pending = action === "resume-revocation" && (purge !== "complete" || maintenanceError !== null);
    if (parsed.flags.has("--json")) {
      io.out(
        jsonEnvelope("connect", pending ? "degraded" : "ok", {
          ...(coverage === undefined ? {} : { coverage }),
          source_key: source,
          receipt: receipt ?? null,
          grant,
          egress,
          ...(showChatGptTerms ? { chatgpt_subscription_terms: CHATGPT_SUBSCRIPTION_TERMS_DISCLOSURE } : {}),
          purge,
          maintenance_error: maintenanceError,
          hold,
        }),
      );
    } else {
      if (coverage !== undefined) for (const line of sourceCoverageLines(coverage)) io.out(line);
      io.out(`source=${source} consent=${grant?.status ?? "required"} revision=${grant?.revision ?? 0} purge=${purge}`);
      io.out(`egress=${clean(egressDestination(egress))} retention=${clean(egressRetention(egress))}`);
      if (showChatGptTerms) {
        io.out(`terms: ${CHATGPT_SUBSCRIPTION_TERMS_DISCLOSURE}`);
      }
      if (chatGptNeedsRevision && grant !== null) {
        io.out(
          `note: configured ChatGPT subscription (${configuredChatGpt!.model_endpoint} ${configuredChatGpt!.model}, retention=${CHATGPT_SUBSCRIPTION_RETENTION_CLASS}) requires a new source grant revision (--expected-revision ${grant.revision}).`,
        );
      }
      if (maintenanceError !== null) io.out(maintenanceError);
      if (hold !== null) io.out(withdrawalHoldLine(enrolled.connector_id, source, hold));
      if (receipt !== undefined) io.out(`operation_id=${receipt.operation_id} receipt_revision=${receipt.revision}`);
      if (grant === null) io.out(consentHint(ctx.db, source));
      if (grant?.status === "denied") {
        io.out(`purge_blockers=${grant.purge_blockers.join(",") || "resume_required"}`);
        io.out(`Resume physical purge separately: kizuki connect resume-revocation --source ${source} --operation-id ${grant.revoke_operation}`);
      }
    }
    return pending ? 1 : 0;
  }, { retrieval: "none" });
}
