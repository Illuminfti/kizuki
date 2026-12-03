import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { toolAllowed, type ServeContext } from "@kizuki/core";
import { createEngramEvidenceAuthorizer } from "@kizuki/core/internal";
import { ExperienceBank, loadMemtConfig } from "@kizuki/memt";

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
    const db = new Database(config.registryPath, { readonly: true });
    try {
      const briefing = new ExperienceBank({ db }).briefing({
        sensitivityCeiling: principal.grant.ceiling,
        maxChars: Math.min(BRIEFING_DEFAULT_CHARS, Math.max(BRIEFING_MIN_CHARS, maxChars)),
        allow,
      });
      if (briefing.text.length === 0) return briefing.truncated ? "" : null;
      return briefing.text.length <= maxChars ? briefing.text : "";
    } finally {
      db.close();
    }
  };
}
