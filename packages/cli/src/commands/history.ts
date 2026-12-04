import {
  OWNER,
  ServeError,
  compareRfc3339,
  isRfc3339,
  serveTimeline,
} from "@kizuki/core";
import {
  HISTORY_DEFAULT_BUDGET_BYTES,
  HISTORY_MAX_BUDGET_BYTES,
  HISTORY_MAX_SCAN,
  HISTORY_MIN_BUDGET_BYTES,
  sanitize,
} from "@kizuki/core/internal";
import { UsageError, parseArguments } from "../args";
import { withReadVault } from "../context";
import { jsonEnvelope } from "../output";
import type { CliIo, Command, CommandHelpSchema } from "./index";

const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const EXPAND_OFFSET_MAX = 100_000;
const EXPAND_SPAN_MAX = 2_000;
const EXPAND_DEFAULT_SPAN = 512;

function parseBoundedInt(
  flag: string,
  raw: string | undefined,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^[0-9]+$/.test(raw)) throw new UsageError(`invalid ${flag}`);
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new UsageError(`invalid ${flag}: must be between ${min} and ${max}`);
  }
  return value;
}

function parseIdentifierOption(flag: string, raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (!IDENTIFIER_PATTERN.test(raw)) {
    throw new UsageError(`invalid ${flag}: must be an identifier of at most 64 characters`);
  }
  return raw;
}

function parseDayOption(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (!DAY_PATTERN.test(raw)) {
    throw new UsageError("invalid --day: must be YYYY-MM-DD");
  }
  return raw;
}

function parseTimestampOption(flag: "--since" | "--until", raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (!isRfc3339(raw)) {
    throw new UsageError(`invalid ${flag}: must be an RFC3339 timestamp`);
  }
  return raw;
}

function parseIntegrityOption(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (!SHA256_PATTERN.test(raw)) {
    throw new UsageError("invalid --integrity: must be a sha256 hex digest");
  }
  return raw;
}

function sanitizeMultiline(text: string): string {
  return text
    .split(/\r\n|[\n\r]/)
    .map((line) => sanitize(line))
    .join("\n");
}

function quoteLines(text: string): string {
  return text
    .split(/\r\n|[\n\r]/)
    .map((line) => {
      const safe = sanitize(line);
      return safe.length === 0 ? ">" : `> ${safe}`;
    })
    .join("\n");
}

export const HISTORY_SCHEMA = {
  options: [
    "--node",
    "--budget-bytes",
    "--day",
    "--since",
    "--until",
    "--subject",
    "--connector",
    "--kind",
    "--limit",
    "--expand",
    "--offset",
    "--span",
    "--integrity",
  ],
  flags: ["--json"],
  defaults: {
    "--budget-bytes": String(HISTORY_DEFAULT_BUDGET_BYTES),
    "--offset": "0",
    "--span": String(EXPAND_DEFAULT_SPAN),
  },
  bounds: {
    "--node": "ht1:HANDLE",
    "--budget-bytes": `${HISTORY_MIN_BUDGET_BYTES}..${HISTORY_MAX_BUDGET_BYTES}`,
    "--day": "YYYY-MM-DD",
    "--since": "RFC3339",
    "--until": "RFC3339",
    "--subject": "identifier",
    "--connector": "identifier",
    "--kind": "identifier",
    "--limit": `1..${HISTORY_MAX_SCAN}`,
    "--expand": "event_id",
    "--offset": `0..${EXPAND_OFFSET_MAX}`,
    "--span": `1..${EXPAND_SPAN_MAX}`,
    "--integrity": "sha256",
  },
} as const satisfies CommandHelpSchema;

const TREE_ONLY_OPTIONS = [
  "--node",
  "--budget-bytes",
  "--day",
  "--since",
  "--until",
  "--subject",
  "--connector",
  "--kind",
  "--limit",
] as const;

const EXPAND_ONLY_OPTIONS = ["--offset", "--span", "--integrity"] as const;

export const historyCommand: Command = {
  name: "history",
  usage:
    "history [--node HANDLE] [--budget-bytes N] [--day YYYY-MM-DD] [--since RFC3339] [--until RFC3339] [--subject ID] [--connector ID] [--kind ID] [--limit N] [--expand EVENT_ID [--offset N] [--span N] [--integrity SHA256]] [--json]",
  summary: "navigate authorized history as a budgeted binary tree and expand leaf evidence",
  schema: HISTORY_SCHEMA,
  async run(io: CliIo, args: string[]): Promise<number> {
    const parsed = parseArguments(args, {
      options: [...HISTORY_SCHEMA.options],
      flags: [...HISTORY_SCHEMA.flags],
    });
    if (parsed.positionals.length !== 0) throw new UsageError(this.usage);

    const asJson = parsed.flags.has("--json");
    const expandId = parseIdentifierOption("--expand", parsed.options.get("--expand"));

    if (expandId !== undefined) {
      for (const option of TREE_ONLY_OPTIONS) {
        if (parsed.options.has(option)) {
          throw new UsageError(`--expand cannot be combined with ${option}`);
        }
      }
      const offset = parseBoundedInt("--offset", parsed.options.get("--offset"), 0, EXPAND_OFFSET_MAX);
      const span = parseBoundedInt("--span", parsed.options.get("--span"), 1, EXPAND_SPAN_MAX);
      const integrity = parseIntegrityOption(parsed.options.get("--integrity"));

      return withReadVault(
        io,
        async (ctx) => {
          try {
            const envelope = serveTimeline(
              { db: ctx.db, vaultPath: ctx.vaultPath, principal: OWNER },
              {
                event_id: expandId,
                ...(offset === undefined ? {} : { offset }),
                ...(span === undefined ? {} : { span }),
                ...(integrity === undefined ? {} : { integrity }),
              },
            );
            ctx.assertCurrent();
            const chunk = envelope.quoted[0];
            const detail = envelope.data;
            if (chunk === undefined || detail === undefined) {
              if (asJson) {
                io.out(
                  jsonEnvelope("history", "error", envelope, {
                    error: {
                      code: "not_found",
                      message: "evidence unavailable or integrity mismatch",
                    },
                  }),
                );
              } else {
                io.err("error: evidence unavailable or integrity mismatch");
              }
              return 1;
            }
            if (asJson) {
              io.out(jsonEnvelope("history", "ok", envelope));
              return 0;
            }
            io.out(
              `event=${sanitize(chunk.event_id)} occurred_at=${sanitize(chunk.occurred_at)} kind=${sanitize(chunk.kind)} integrity=${detail.integrity} offset=${detail.offset} returned=${detail.returned} total=${detail.total} truncated=${detail.truncated}`,
            );
            io.out(quoteLines(chunk.text));
            return 0;
          } catch (error) {
            if (error instanceof ServeError) {
              if (asJson) {
                io.out(
                  jsonEnvelope("history", "error", null, {
                    error: { code: error.code, message: error.message },
                  }),
                );
                return error.code === "invalid_arguments" ? 2 : 1;
              }
              if (error.code === "invalid_arguments") throw new UsageError(error.message);
              io.err(`error: ${error.message}`);
              return 1;
            }
            throw error;
          }
        },
        { audit: true, retrieval: "none" },
      );
    }

    for (const option of EXPAND_ONLY_OPTIONS) {
      if (parsed.options.has(option)) {
        throw new UsageError(`${option} requires --expand EVENT_ID`);
      }
    }

    const node = parsed.options.get("--node");
    const budgetBytes = parseBoundedInt(
      "--budget-bytes",
      parsed.options.get("--budget-bytes"),
      HISTORY_MIN_BUDGET_BYTES,
      HISTORY_MAX_BUDGET_BYTES,
    );
    const day = parseDayOption(parsed.options.get("--day"));
    const since = parseTimestampOption("--since", parsed.options.get("--since"));
    const until = parseTimestampOption("--until", parsed.options.get("--until"));
    if (since !== undefined && until !== undefined && compareRfc3339(since, "since", until, "until") > 0) {
      throw new UsageError("invalid --since: must not be after --until");
    }
    const subject = parseIdentifierOption("--subject", parsed.options.get("--subject"));
    const connectorId = parseIdentifierOption("--connector", parsed.options.get("--connector"));
    const kind = parseIdentifierOption("--kind", parsed.options.get("--kind"));
    const limit = parseBoundedInt("--limit", parsed.options.get("--limit"), 1, HISTORY_MAX_SCAN);

    return withReadVault(
      io,
      async (ctx) => {
        try {
          const envelope = serveTimeline(
            { db: ctx.db, vaultPath: ctx.vaultPath, principal: OWNER },
            {
              view: "tree",
              ...(node === undefined ? {} : { node }),
              ...(budgetBytes === undefined ? {} : { budget_bytes: budgetBytes }),
              ...(day === undefined ? {} : { day }),
              ...(since === undefined ? {} : { since }),
              ...(until === undefined ? {} : { until }),
              ...(subject === undefined ? {} : { subject }),
              ...(connectorId === undefined ? {} : { connector_id: connectorId }),
              ...(kind === undefined ? {} : { kind }),
              ...(limit === undefined ? {} : { limit }),
            },
          );
          ctx.assertCurrent();
          const data = envelope.data;
          if (data === undefined) {
            throw new ServeError("error", "serving failed");
          }
          const degraded = data.coverage.truncated ? ["history-scan-capped"] : [];
          const withheld = envelope.denied.reduce((sum, item) => sum + item.count, 0);

          if (asJson) {
            io.out(
              jsonEnvelope("history", degraded.length === 0 ? "ok" : "degraded", envelope, {
                degraded,
              }),
            );
            return 0;
          }

          io.out(sanitizeMultiline(data.text));
          if (withheld > 0) {
            io.err(`withheld=${withheld} (excluded by access policy)`);
          }
          if (data.node.kind === "empty") {
            io.err("0 authorized events in window");
          } else if (data.node.kind === "leaf" && data.node.leaf !== null) {
            io.err(
              `leaf event_id=${data.node.leaf.event_id} integrity=${data.node.leaf.integrity} bytes=${data.used_bytes}/${data.budget_bytes}`,
            );
            io.err(
              `expand: kizuki history --expand ${data.node.leaf.event_id} --integrity ${data.node.leaf.integrity}`,
            );
          } else {
            const left = data.node.left;
            const right = data.node.right;
            io.err(
              `root=${data.root} left=${left?.handle ?? "none"}(n=${left?.count ?? 0}) right=${right?.handle ?? "none"}(n=${right?.count ?? 0}) bytes=${data.used_bytes}/${data.budget_bytes} scanned=${data.coverage.scanned} complete=${data.coverage.complete}`,
            );
          }
          return 0;
        } catch (error) {
          if (error instanceof ServeError) {
            if (asJson) {
              io.out(
                jsonEnvelope("history", "error", null, {
                  error: { code: error.code, message: error.message },
                }),
              );
              return error.code === "invalid_arguments" ? 2 : 1;
            }
            if (error.code === "invalid_arguments") throw new UsageError(error.message);
            io.err(`error: ${error.message}`);
            return 1;
          }
          throw error;
        }
      },
      { audit: true, retrieval: "none" },
    );
  },
};
