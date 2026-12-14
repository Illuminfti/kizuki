import { lstatSync } from "node:fs";
import { join } from "node:path";
import { OWNER } from "../../../core/src/agents/types";
import { retrievalDocId } from "../../../core/src/retrieval/ids";
import type { SearchHit } from "../../../core/src/search/query";
import { serveSearch } from "../../../core/src/serving/search";
import { ENVELOPE_SCHEMA, ENVELOPE_V2_SCHEMA } from "../../../core/src/serving/types";
import { UsageError, parseArguments, requirePositional } from "../args";
import { configPath, readConfig } from "../config";
import { resolveVault, withReadVault, withVault, type ReadVaultContext, type VaultContext } from "../context";
import { indexFreshness } from "../derived";
import { clean, jsonEnvelope } from "../output";
import type { CliIo, Command, CommandHelpSchema } from "./index";

const RESPONSE_CONTRACT_OPTION = "--response-contract";
const RESPONSE_CONTRACT_BOUND = `${ENVELOPE_SCHEMA}|${ENVELOPE_V2_SCHEMA}`;

const SCOPES = ["canon", "ledger", "all"] as const;
type SearchScope = (typeof SCOPES)[number];

function parseLimit(raw: string): number {
  if (!/^[0-9]+$/.test(raw)) throw new UsageError("invalid --limit");
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 50) {
    throw new UsageError("invalid --limit");
  }
  return value;
}

function formatHit(hit: SearchHit & { truncated?: true }): string {
  const snippet = clean(hit.snippet) + (hit.truncated === true ? "…" : "");
  if (hit.scope === "canon") {
    return `page ${hit.doc_id} ${hit.path} ${hit.sensitivity} ${snippet}`;
  }
  return `event ${hit.doc_id} ${hit.connector_id} ${hit.occurred_at} ${snippet}`;
}

export const QUERY_SCHEMA = {
  options: ["--scope", "--limit", RESPONSE_CONTRACT_OPTION],
  flags: ["--json", "--degraded", "--full-text"],
  defaults: { "--scope": "all", "--limit": "20" },
  bounds: { "--scope": "canon|ledger|all", "--limit": "1..50", [RESPONSE_CONTRACT_OPTION]: RESPONSE_CONTRACT_BOUND },
} as const satisfies CommandHelpSchema;

export const queryCommand: Command = {
  name: "query",
  usage: `query <text> [--scope canon|ledger|all] [--limit 1..50] [${RESPONSE_CONTRACT_OPTION} ${RESPONSE_CONTRACT_BOUND}] [--json] [--degraded] [--full-text]`,
  summary: "search current authorized evidence through configured retrieval and the lexical floor",
  schema: QUERY_SCHEMA,
  async run(io: CliIo, args: string[]): Promise<number> {
    const parsed = parseArguments(args, {
      options: [...QUERY_SCHEMA.options],
      flags: [...QUERY_SCHEMA.flags],
    });
    const [text] = requirePositional(parsed.positionals, 1);
    if (text === undefined) throw new UsageError(this.usage);

    const rawScope = parsed.options.get("--scope") ?? QUERY_SCHEMA.defaults["--scope"];
    if (!(SCOPES as readonly string[]).includes(rawScope)) {
      throw new UsageError(this.usage);
    }
    const rawLimit = parsed.options.get("--limit");
    const limit = rawLimit === undefined ? Number(QUERY_SCHEMA.defaults["--limit"]) : parseLimit(rawLimit);
    const allowDegraded = parsed.flags.has("--degraded");
    const fullText = parsed.flags.has("--full-text");
    const requestedContract = parsed.options.get(RESPONSE_CONTRACT_OPTION);
    const contract = requestedContract === ENVELOPE_SCHEMA ? undefined : requestedContract;

    const request = { query: text, scope: rawScope as SearchScope, limit, ...(fullText ? { full_text: true } : {}) };
    const resolvedVault = resolveVault(io.env, readConfig(configPath(io.env)), io.vaultOverride);
    const hasEndpoint = lstatSync(join(resolvedVault, ".kizuki", "serve.endpoint"), { throwIfNoEntry: false }) !== undefined;
    const daemonModule = hasEndpoint ? await import("./daemon-read") : undefined;
    const daemon = daemonModule?.liveReadDaemon(io);
    const contractTools = contract === undefined ? undefined : await import("../response-contract");

    const read = async (
      ctx: ReadVaultContext | VaultContext,
      useDaemon: typeof daemon,
      extraDegraded: readonly string[] = [],
    ): Promise<number> => {
      // Unsupported selectors go through Core's audited refusal even when the index is stale.
      const freshness = contract === undefined || contract === ENVELOPE_V2_SCHEMA
        ? indexFreshness(ctx.db, ctx.vaultPath)
        : undefined;
      if (freshness !== undefined && !freshness.fresh && !allowDegraded) {
        io.err(`error: search index is stale (${freshness.degraded.join(", ")}); run a sync/import or pass --degraded`);
        return 1;
      }
      const serve = {
        db: ctx.db, vaultPath: ctx.vaultPath, principal: OWNER,
        ...(ctx.retrieval === undefined ? {} : { retrieval: ctx.retrieval }),
        ...(ctx.retrievalUnavailable ? { retrievalUnavailable: ctx.retrievalUnavailable } : {}),
      };
      if (contract !== undefined) {
        const envelope = useDaemon === undefined
          ? await contractTools!.serveV2(serve, "search", request, contract)
          : await useDaemon.searchV2(request, contract);
        if ("assertCurrent" in ctx) ctx.assertCurrent();
        // V2 search exposes bounded gaps. Keep structured results on their
        // existing wire contract and surface the same gaps to text callers.
        const served = parsed.flags.has("--json") ? [] :
          (envelope.data as { gaps?: readonly string[] } | null)?.gaps ?? [];
        const degraded = [...new Set([...(freshness?.degraded ?? []), ...served, ...extraDegraded])];
        if (degraded.length > 0) io.err(`degraded=${degraded.join(",")}`);
        if (parsed.flags.has("--json")) {
          io.out(contractTools!.cliResultV2("query", envelope));
          return 0;
        }
        if (envelope.canon.length === 0 && envelope.quoted.length === 0) io.err("0 hits");
        for (const chunk of envelope.canon) io.out(`page ${chunk.sensitivity} ${clean(chunk.title)} ${clean(chunk.excerpt)}`);
        for (const chunk of envelope.quoted) io.out(`event-version-ref:${chunk.eventVersion.token} ${chunk.occurred.kind === "known" ? chunk.occurred.from : "unknown time"} ${clean(chunk.text)}`);
        return 0;
      }

      const envelope = useDaemon === undefined ? await serveSearch(serve, request) : await useDaemon.search(request);
      const hits: (SearchHit & { truncated?: true })[] = [
        ...envelope.canon.map((chunk, index): SearchHit => ({
          doc_id: retrievalDocId("page", chunk.page_id), scope: "canon", title: chunk.title,
          path: chunk.path, page_type: chunk.type, sensitivity: chunk.sensitivity,
          taint: chunk.taint, authority: chunk.authority ?? "model_inference", occurred_at: "",
          connector_id: "", subjects: chunk.subjects, snippet: chunk.excerpt, rank: index,
          coverage: envelope.data?.coverage?.[chunk.page_id] ?? 1,
        })),
        ...envelope.quoted.map((chunk, index): SearchHit & { truncated?: true } => ({
          doc_id: retrievalDocId("event", chunk.event_id), scope: "ledger", title: `${chunk.connector_id} ${chunk.kind}`,
          path: "", page_type: chunk.kind, sensitivity: chunk.sensitivity,
          taint: "quoted", authority: "connector_evidence", occurred_at: chunk.occurred_at,
          connector_id: chunk.connector_id, subjects: chunk.subjects, snippet: chunk.text, rank: index,
          ...(chunk.truncated === true ? { truncated: true as const } : {}),
          coverage: envelope.data?.coverage?.[chunk.event_id] ?? 1,
        })),
      ];
      if ("assertCurrent" in ctx) ctx.assertCurrent();
      const withheld = envelope.denied.reduce((sum, item) => sum + item.count, 0);
      const hasWithheld = envelope.has_withheld === true;
      const degraded = [...new Set([...(freshness?.degraded ?? []), ...(envelope.data?.degraded ?? []), ...extraDegraded])];
      if (withheld > 0) io.err(`withheld=${withheld} (excluded by access policy)`);
      if (degraded.length > 0) io.err(`degraded=${degraded.join(",")}`);

      if (parsed.flags.has("--json")) {
        io.out(
          jsonEnvelope(
            "query",
            degraded.length === 0 ? "ok" : "degraded",
            { hits, withheld, ...(hasWithheld ? { has_withheld: true } : {}) },
            { degraded },
          ),
        );
        return 0;
      }
      if (hits.length === 0 && withheld === 0) {
        io.err("0 hits");
      }
      for (const hit of hits) io.out(formatHit(hit));
      return 0;
    };

    const readIo = daemon === undefined ? io : { ...io, vaultOverride: daemon.vaultPath };
    if (contract === undefined) {
      try {
        return await withReadVault(readIo, ctx => read(ctx, daemon), {
          audit: daemon === undefined,
          retrieval: daemon === undefined ? "bound" : "none",
        });
      } catch (error) {
        // Explicit daemon refusals (auth, contract, endpoint change, HTTP errors) never replay locally.
        // Only a transport timeout or unreachable loopback socket falls back to the audited local floor.
        if (daemon !== undefined && daemonModule !== undefined &&
            error instanceof daemonModule.DaemonReadUnavailableError && error.fallbackEligible) {
          return withReadVault(
            readIo,
            ctx => read(ctx, undefined, ["daemon-read-unavailable"]),
            { audit: true, retrieval: "optional" },
          );
        }
        throw error;
      }
    }
    // Scoped references need a writer. The daemon owns that write when it serves the query.
    const scoped = daemon === undefined
      ? withVault(io, ctx => read(ctx, undefined), { retrieval: "optional" })
      : withReadVault(readIo, ctx => read(ctx, daemon), { retrieval: "none" });
    return scoped.catch(error => contractTools!.contractFailure(io, "query", parsed.flags.has("--json"), error));
  },
};
