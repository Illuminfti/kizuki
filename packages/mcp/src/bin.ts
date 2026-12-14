import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Principal } from "../../core/src/agents/types";
import { PortError } from "../../core/src/contracts/ports";
import type { RetrievalPort } from "../../core/src/contracts/retrieval";
import { isLedgerBusy } from "../../core/src/ledger/busy";
import { openLedgerForServing } from "../../core/src/ledger/db";
import { LEDGER_BUSY_TIMEOUT_MS } from "../../core/src/ledger/limits";
import { loadConfiguredRetrieval } from "../../core/src/retrieval/config";
import { leaseHeldMessage } from "../../core/src/serve/lease-held";
import { ownerPrincipal, principalFromToken } from "./principal";
import { runStdio } from "./stdio";

const USAGE = "usage: kizuki-mcp --vault PATH (--owner | --token-env VAR | --token-ref file:/absolute/path) [--retrieval ID]\nKizuki MCP - stdio adapter over one vault. No policy of its own.";
type Authentication = { kind: "owner" } | { kind: "environment"; name: string } | { kind: "file"; reference: string };
interface Options { vault: string; authentication: Authentication; retrieval: string | null; }

function parse(argv: string[]): Options | null {
  let vault: string | null = null, authentication: Authentication | null = null, retrieval: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--owner") {
      if (authentication !== null) return null;
      authentication = { kind: "owner" };
      continue;
    }
    const value = argv[++i];
    if (value === undefined || value.startsWith("--")) return null;
    if (flag === "--vault") vault = value;
    else if (flag === "--token-env" || flag === "--token-ref") {
      if (authentication !== null) return null;
      authentication = flag === "--token-env" ? { kind: "environment", name: value } : { kind: "file", reference: value };
    } else if (flag === "--retrieval") retrieval = value;
    else return null;
  }
  return vault === null || authentication === null ? null : { vault: resolve(vault), authentication, retrieval };
}

async function bindRetrieval(vault: string, id: string): Promise<RetrievalPort> {
  const [{ PortRegistry }, { bindLocalSourcePort }, { bindConfiguredEmbedding }, { createEmbeddedRetrievalPort, EMBEDDED_RETRIEVAL_DESCRIPTOR, registerEmbeddedRetrieval }] = await Promise.all([
    import("../../core/src/contracts/registry"),
    import("../../core/src/ledger/source-grants"),
    import("../../core/src/retrieval/embedding-host"),
    import("@kizuki/retrieval-pg"),
  ]);
  const registry = new PortRegistry();
  const logger = (line: { level: string; message: string }): void => { process.stderr.write(`${line.level} ${line.message}\n`); };
  let embedding: Awaited<ReturnType<typeof bindConfiguredEmbedding>> = undefined;
  if (id === "kizuki.retrieval.embedded-pg") {
    const [{ registerGgufEmbedding }, { registerLocalHttpEmbedding }] = await Promise.all([import("@kizuki/embed-gguf"), import("@kizuki/embed-local-http")]);
    embedding = await bindConfiguredEmbedding(vault, (e) => { registerGgufEmbedding(e); registerLocalHttpEmbedding(e); }, logger);
  }
  if (embedding === undefined) registerEmbeddedRetrieval(registry);
  else registry.registerPort(EMBEDDED_RETRIEVAL_DESCRIPTOR, (ctx) => createEmbeddedRetrievalPort(ctx, { embedding, own_embedding: true }));
  try {
    const { port } = await registry.bindFromConfig<RetrievalPort>("retrieval", { retrieval: id }, {
      vault_path: vault, data_dir: join(vault, ".kizuki", "retrieval", id), config: loadConfiguredRetrieval(vault).config,
      secrets: () => Promise.reject(new Error("no secret is configured")), clock: () => new Date().toISOString(), logger,
    });
    return id === "kizuki.retrieval.embedded-pg" ? bindLocalSourcePort(port, { store_id: `local:${id}` }) : port;
  } catch (error) {
    await embedding?.close();
    throw error;
  }
}

function refuse(message: string, db?: { close(): void }): never {
  db?.close();
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

export async function main(argv: string[]): Promise<void> {
  const options = parse(argv);
  if (options === null) { process.stderr.write(`${USAGE}\n`); process.exit(2); }
  const stateDir = join(options.vault, ".kizuki");
  if (!existsSync(stateDir)) refuse("vault is not initialized");

  let db: ReturnType<typeof openLedgerForServing> | undefined;
  try {
    db = openLedgerForServing(join(stateDir, "kizuki.db"), { busyTimeoutMs: LEDGER_BUSY_TIMEOUT_MS });
    db.exec("PRAGMA mmap_size = 0;");
  } catch (error) {
    refuse(isLedgerBusy(error) ? leaseHeldMessage(options.vault) : "vault could not open", db);
  }

  let principal: Principal;
  if (options.authentication.kind === "owner") {
    principal = ownerPrincipal();
  } else if (options.authentication.kind === "environment") {
    const token = process.env[options.authentication.name];
    if (!token) refuse("token variable is not set", db);
    principal = principalFromToken(db, token) ?? refuse("token not recognized", db);
  } else {
    const { authenticateAgentCredential } = await import("../../core/src/agents/enrollment");
    principal = authenticateAgentCredential(db, options.authentication.reference) ?? refuse("credential not recognized", db);
  }

  let retrieval: RetrievalPort | null = null;
  let retrievalUnavailable: true | undefined;
  try {
    const selectedRetrieval = options.retrieval ?? loadConfiguredRetrieval(options.vault).id;
    if (selectedRetrieval !== "kizuki.retrieval.fts5") retrieval = await bindRetrieval(options.vault, selectedRetrieval);
  } catch (error) {
    if (options.retrieval !== null || !(error instanceof PortError) || !error.retryable || !["lease_required", "timeout", "unavailable"].includes(error.code)) {
      refuse("retrieval port could not start", db);
    }
    retrievalUnavailable = true;
    process.stderr.write("retrieval-unavailable; using the lexical floor\n");
  }

  try {
    await runStdio({
      db, vaultPath: options.vault, principal,
      ...(retrieval === null ? {} : { retrieval }),
      ...(retrievalUnavailable === undefined ? {} : { retrievalUnavailable }),
    });
  } finally {
    try { if (retrieval !== null) await retrieval.close(); } finally { db.close(); }
  }
}

if (import.meta.main) await main(process.argv.slice(2));
