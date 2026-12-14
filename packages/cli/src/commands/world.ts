import { lstatSync } from "node:fs";
import { join } from "node:path";
import { OWNER } from "../../../core/src/agents/types";
import { ServeError } from "../../../core/src/serving/types";
import { isWorldWireToken } from "../../../core/src/world/ops/parse";
import { WorldViewError } from "../../../core/src/world/ops/types";
import { UsageError, parseArguments } from "../args";
import { configPath, readConfig } from "../config";
import { resolveVault, withReadVault, withVault } from "../context";
import { jsonEnvelope } from "../output";
import type { CliIo, Command, CommandHelpSchema } from "./index";
import { WORLD_CLI_OPS } from "./world/ops";
import type { WorldCliEntry } from "./world/ops";

/** `kizuki world`, generated from the entries: usage, options and bounds all follow the operations that have a command-line form. */
export function createWorldCommand(entries: readonly WorldCliEntry[]): Command {
  const ops = entries.flatMap((entry) => (entry.cli === null ? [] : [{ name: entry.name, cli: entry.cli }]));
  const schema: CommandHelpSchema = {
    options: ["--operation", "--prior-view", ...new Set(ops.flatMap((op) => op.cli.options))],
    flags: ["--json", "--share"],
    bounds: {
      ...ops.reduce((all, op) => ({ ...all, ...op.cli.bounds }), {}),
      "--operation": ops.map((op) => op.name).join("|"),
      "--prior-view": "32-byte base64url view token",
    },
  };
  const usage = ops
    .map((op) => ["world --operation", op.name, op.cli.usage, "[--json]"].filter((part) => part !== "").join(" "))
    .join(" | ");
  return {
    name: "world",
    usage,
    summary: "discover and read admitted Concepts and Situations in your current scope",
    schema,
    async run(io: CliIo, args: string[]): Promise<number> {
      const parsed = parseArguments(args, { options: [...schema.options], flags: [...schema.flags] });
      if (parsed.positionals.length !== 0) throw new UsageError(usage);
      const name = parsed.options.get("--operation") ?? (parsed.options.has("--resume") ? "resume" : undefined);
      const op = ops.find((candidate) => candidate.name === name);
      if (op === undefined) throw new UsageError(usage);
      for (const option of parsed.options.keys())
        if (option !== "--operation" && option !== "--prior-view" && !op.cli.options.includes(option)) throw new UsageError(usage);
      const built = await op.cli.buildInput(parsed.options);
      if (built === null) throw new UsageError(usage);
      let input: Record<string, unknown> = { operation: op.name, ...built };
      const prior = parsed.options.get("--prior-view");
      if (prior !== undefined) {
        if (!isWorldWireToken(prior)) throw new UsageError(usage);
        input.priorView = { kind: "view", token: prior };
      }
      if (parsed.flags.has("--share")) {
        if (built.card !== undefined) throw new UsageError("--card cannot be combined with --share; share the Situation and select the card on a fresh read");
        if ((op.name !== "concept" && op.name !== "situation") || prior !== undefined) throw new UsageError(usage);
        input = { operation: "share", of: { operation: op.name, [op.name]: built[op.name] }, valid: built.valid, knownAt: built.knownAt };
      }
      const resolvedVault = resolveVault(io.env, readConfig(configPath(io.env)), io.vaultOverride);
      const hasEndpoint = lstatSync(join(resolvedVault, ".kizuki", "serve.endpoint"), { throwIfNoEntry: false }) !== undefined;
      const daemon = hasEndpoint ? (await import("./daemon-read")).liveReadDaemon(io) : undefined;
      try {
        // The writer issuing the view references lives with the process serving the view.
        const envelope = daemon === undefined
          ? await withVault(io, async ctx => {
            const { serveWorldView } = await import("../../../core/src/serving/world-view");
            return serveWorldView({ db: ctx.db, vaultPath: ctx.vaultPath, principal: OWNER }, input);
          }, { retrieval: "none" })
          : await withReadVault({ ...io, vaultOverride: daemon.vaultPath }, async () => daemon.world(input), { retrieval: "none" });
        const data = envelope.data;
        if (parsed.flags.has("--json")) io.out(jsonEnvelope("world", "ok", envelope));
        else if ("status" in data) io.out("not found");
        else {
          const { result } = data;
          if (result.status === "unavailable") io.out(`World view unavailable: ${result.reason}.`);
          else if (result.status === "new_view_required")
            io.out(input.operation === "resume"
              ? "A new view is required: discover the object again or use a new resume handle."
              : "A new view is required: read again without --prior-view.");
          else if (result.status === "unchanged")
            io.out(`Unchanged since the prior view. It stays valid until ${result.validUntil}.`);
          else {
            const renderer = ops.find((candidate) => candidate.name === input.operation)!.cli;
            for (const line of renderer.render(result.data, envelope.quoted)) io.out(line);
            if ("validUntil" in result) io.out(`View: ${result.view.token} (valid until ${result.validUntil})`);
            const notice = op.cli.notice?.(result.data);
            if (notice) io.err(notice);
          }
        }
      } catch (error) {
        if (error instanceof WorldViewError || (error instanceof ServeError && error.code === "invalid_arguments"))
          throw new UsageError(usage);
        throw error;
      }
      return 0;
    },
  };
}

export const worldCommand: Command = createWorldCommand(WORLD_CLI_OPS);
