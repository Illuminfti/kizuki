import { readOwnerReceiptHistory } from "../../../core/src/serving/receipt-history";
import {
  HARNESS_EXPERIMENT_DOMAIN, MEMT_SENSITIVITIES, loadMemtConfig,
  readRegistryHistory, validExperimentQuery,
} from "../../../memt/src/registry-reader";
import { parseArguments, UsageError, type ParsedArguments as ParsedArgs } from "../args";
import { withReadVault, type ReadVaultContext } from "../context";
import { clean, jsonEnvelope } from "../output";
import { MEMT_SCHEMA, memtSubcommand } from "../option-schema";
import type { CliIo, Command } from "./index";

export function parseIntRange(raw: string | undefined, fallback: number, min: number, max: number, flagName: string): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^[0-9]+$/.test(raw) || !Number.isInteger(value) || value < min || value > max) {
    throw new UsageError(`invalid ${flagName} (expected ${min}..${max})`);
  }
  return value;
}

export function parseEnumOption<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  flagName: string,
  fallback: T,
): T {
  if (raw === undefined) return fallback;
  if (!(allowed as readonly string[]).includes(raw)) {
    throw new UsageError(`invalid ${flagName} (expected ${allowed.join("|")})`);
  }
  return raw as T;
}

export function parseCeiling(parsed: ParsedArgs) {
  return parseEnumOption(parsed.options.get("--ceiling"), MEMT_SENSITIVITIES, "--ceiling", "private");
}

export const runVault = (io: CliIo, fn: (ctx: ReadVaultContext) => Promise<number>): Promise<number> =>
  withReadVault(io, fn, { retrieval: "none" });

export function emitOk(
  io: CliIo,
  asJson: boolean,
  payload: Record<string, unknown>,
  renderText: () => void,
  status: "ok" | "degraded" = "ok",
  degraded?: readonly string[],
): number {
  if (asJson) {
    io.out(jsonEnvelope("memt", status, payload, degraded ? { degraded: [...degraded] } : undefined));
  } else {
    renderText();
  }
  return 0;
}

function runHistory(io: CliIo, parsed: ParsedArgs, rest: string[], asJson: boolean): Promise<number> {
  const ceiling = parseCeiling(parsed);
  const usage = "memt engram history --domain harness-sim --scope-key sim-PROJECT [--condition TAG] [--with-shared] [--ceiling L] [--limit N] [--json]";
  const scopeKey = parsed.options.get("--scope-key");
  const condition = parsed.options.get("--condition");
  const includeShared = parsed.flags.has("--with-shared");
  if (rest.length !== 1 || parsed.options.get("--domain") !== HARNESS_EXPERIMENT_DOMAIN ||
      scopeKey === undefined || !validExperimentQuery(scopeKey, condition) ||
      (includeShared && scopeKey === "sim-harnesses") ||
      [...parsed.options.keys()].some((k) => !["--scope-key", "--condition", "--domain", "--ceiling", "--limit"].includes(k)) ||
      [...parsed.flags].some((k) => k !== "--json" && k !== "--with-shared")) throw new UsageError(usage);
  const limit = parseIntRange(parsed.options.get("--limit"), 100, 1, 100, "--limit");
  return runVault(io, async (ctx) => {
    const reg = loadMemtConfig(ctx.vaultPath, io.env).registryPath;
    const result = await readOwnerReceiptHistory(ctx.db, ctx.vaultPath, (allowEvidence) =>
      readRegistryHistory(reg, {
        scopeKey, sensitivityCeiling: ceiling, limit, allowEvidence,
        ...(condition === undefined ? {} : { condition }),
      }, includeShared));
    ctx.assertCurrent();
    if (loadMemtConfig(ctx.vaultPath, io.env).registryPath !== reg) throw new Error("memory registry changed");
    return emitOk(io, asJson, { subcommand: "experience.history", ...result }, () => {
      for (const window of [result.history, result.shared]) {
        if (window === undefined) continue;
        for (const e of window.experiences) io.out(`engram ${clean(e.id)} ${clean(e.scope_key)} ${e.outcome} ${clean(e.condition)}`);
        io.out(`${window.experiences.length} records${window.truncated ? " (limited)" : ""}`);
      }
    });
  });
}

export const memtCommand: Command = {
  name: "memt",
  usage: "memt <status|recall|engram|questions|answer|dream|brief|sync|snapshot|deploy-check> [options] [--json]",
  summary:
    "record, recall, reinforce and consolidate engrams, brief a session, and sync and verify snapshots in the MemT-1.0 native memory layer",
  schema: MEMT_SCHEMA,
  async run(io: CliIo, args: string[]): Promise<number> {
    const parsed = parseArguments(args, { options: [...MEMT_SCHEMA.options], flags: [...MEMT_SCHEMA.flags] });
    const [typed, ...rest] = parsed.positionals;
    const subcommand = typed === undefined ? undefined : memtSubcommand(typed);
    if (subcommand === undefined) throw new UsageError(this.usage);
    const asJson = parsed.flags.has("--json");
    const history = subcommand === "engram" && rest[0] === "history";
    if (parsed.flags.has("--with-shared") && !history) {
      throw new UsageError("--with-shared requires memt engram history");
    }
    if (parsed.flags.has("--verification-stdin")) {
      if (subcommand !== "engram" || (rest[0] !== "add" && rest[0] !== "verify") ||
          parsed.options.has("--verification") || !io.readStdin) {
        throw new UsageError("--verification-stdin requires engram add or verify without --verification");
      }
      // Only accept a complete, bounded document. Never pass it through argv.
      const limit = 32_768;
      const text = await io.readStdin(limit + 1, "strict-utf8");
      if (!text.trim() || text.includes("\0") || Buffer.byteLength(text) > limit) {
        throw new UsageError("verification input must be nonempty text of at most 32768 bytes");
      }
      parsed.options.set("--verification", text);
    }

    // A receipt read still enters the normal vault and ledger checks.
    // It does not need the hybrid model, snapshot or writable bank.
    if (history) return runHistory(io, parsed, rest, asJson);
    const { runMemtOperation } = await import("./memt");
    return runMemtOperation(io, subcommand, parsed, rest, asJson);
  },
};
