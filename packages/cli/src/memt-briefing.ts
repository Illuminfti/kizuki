import { existsSync } from "node:fs";
import { toolAllowed, type ServeContext } from "@kizuki/core";
import { createEngramEvidenceAuthorizer } from "@kizuki/core/internal";
import { withReadOnlyBank, loadMemtConfig } from "@kizuki/memt";

export const BRIEFING_DEFAULT_CHARS = 2_000;
const BRIEFING_MIN_CHARS = 200;

/**
 * The engram briefing this CLI hands core for session packets. Read-only: it
 * opens an existing registry read-only and never creates one. Every engram is
 * revalidated against live ledger purges, source consent, and caller grant
 * bounds (ceiling, subjects, types, time window, deny classes).
 */
export function memtBriefingPort(
  env: Record<string, string | undefined>,
): NonNullable<ServeContext["memtBriefing"]> {
  return (ctx, { maxChars }) => {
    const { principal } = ctx;
    if (
      principal.kind === "agent" &&
      !(toolAllowed(principal.grant, "search") && toolAllowed(principal.grant, "context_packet"))
    ) {
      return null;
    }
    const config = loadMemtConfig(ctx.vaultPath, env);
    if (!config.enabled || !existsSync(config.registryPath)) return null;
    const allow = createEngramEvidenceAuthorizer(ctx, principal);
    const text = withReadOnlyBank(config.registryPath, bank => {
      const briefing = bank.briefing({
        sensitivityCeiling: principal.grant.ceiling,
        maxChars: Math.min(BRIEFING_DEFAULT_CHARS, Math.max(BRIEFING_MIN_CHARS, maxChars)),
        allowEvidence: allow,
      });
      if (briefing.text.length === 0) return briefing.truncated ? "" : null;
      return briefing.text.length <= maxChars ? briefing.text : "";
    });
    const selected = loadMemtConfig(ctx.vaultPath, env);
    return selected.enabled && selected.registryPath === config.registryPath ? text : null;
  };
}
