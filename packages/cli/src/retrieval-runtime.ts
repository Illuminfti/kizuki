import { join } from "node:path";
import { PortError } from "../../core/src/contracts/ports";
import { PortRegistry } from "../../core/src/contracts/registry";
import type { EmbeddingPort } from "../../core/src/contracts/embedding";
import type { RetrievalPort } from "../../core/src/contracts/retrieval";
import { bindLocalSourcePort } from "../../core/src/ledger/source-grants";
import { loadConfiguredRetrieval } from "../../core/src/retrieval/config";
import { bindConfiguredEmbedding } from "../../core/src/retrieval/embedding-host";
import { loadEmbeddingSelection } from "../../core/src/serve/config";

export interface ConfiguredEmbedding {
  id: string;
  config: Record<string, unknown>;
}

function hostContext(
  vaultPath: string,
  kind: "retrieval",
  id: string,
  config: Record<string, unknown>,
) {
  return {
    vault_path: vaultPath,
    data_dir: join(vaultPath, ".kizuki", kind, id),
    config,
    secrets: async () => {
      throw new Error(`no ${kind} secret is configured`);
    },
    clock: () => new Date().toISOString(),
    logger: () => {},
  };
}

/** Shared selection for CLI rebuild; opening the engine is a host concern. */
export function loadConfiguredEmbedding(vaultPath: string): ConfiguredEmbedding {
  const selection = loadEmbeddingSelection(vaultPath);
  if (selection.state === "invalid") {
    throw new PortError("config_invalid", selection.id === undefined ? selection.message : `${selection.message} ${selection.id}`, false);
  }
  return { id: selection.id, config: selection.config };
}

/**
 * Whether the vault configures an embedding port: the one fact doctor, `serve
 * status` and the daemon's sweep share to decide if `embed-backfill` has work.
 * An unreadable selection counts as not configured; rebuild names the refusal.
 */
export function embeddingConfigured(vaultPath: string): boolean {
  try {
    return loadConfiguredEmbedding(vaultPath).id !== "kizuki.embedding.none";
  } catch {
    return false;
  }
}

/** Lazy-load embedding ports only when an embedding backend is actually configured. */
export async function openConfiguredEmbedding(vaultPath: string): Promise<EmbeddingPort | undefined> {
  if (loadConfiguredEmbedding(vaultPath).id === "kizuki.embedding.none") return undefined;
  const [{ registerGgufEmbedding }, { registerLocalHttpEmbedding }] = await Promise.all([
    import("@kizuki/embed-gguf"),
    import("@kizuki/embed-local-http"),
  ]);
  return bindConfiguredEmbedding(vaultPath, (registry) => {
    registerGgufEmbedding(registry);
    registerLocalHttpEmbedding(registry);
  });
}

export async function openConfiguredRetrieval(
  vaultPath: string,
  selected?: string,
  options: { embedding?: EmbeddingPort; backgroundStartup?: (ready: Promise<void>) => void } = {},
): Promise<RetrievalPort | undefined> {
  const configured = loadConfiguredRetrieval(vaultPath);
  const id = selected ?? configured.id;
  if (id === "kizuki.retrieval.fts5") return undefined;
  const registry = new PortRegistry();
  // Every process that writes the engine must cut chunks the way the embedder
  // wants them, so the configured embedding port is bound with it unless the
  // caller brings its own.
  const [{ createEmbeddedRetrievalPort, EMBEDDED_RETRIEVAL_DESCRIPTOR, registerEmbeddedRetrieval }, embedding] = await Promise.all([
    import("@kizuki/retrieval-pg"),
    options.embedding !== undefined
      ? Promise.resolve(options.embedding)
      : id === "kizuki.retrieval.embedded-pg"
        ? openConfiguredEmbedding(vaultPath)
        : Promise.resolve(undefined),
  ]);
  const owned = options.embedding === undefined;
  if (embedding !== undefined || options.backgroundStartup !== undefined) {
    registry.registerPort(
      EMBEDDED_RETRIEVAL_DESCRIPTOR,
      (ctx) => createEmbeddedRetrievalPort(ctx, {
        ...(embedding === undefined ? {} : { embedding, own_embedding: owned }),
        ...(options.backgroundStartup === undefined ? {} : { backgroundStartup: options.backgroundStartup }),
      }),
    );
  } else {
    registerEmbeddedRetrieval(registry);
  }
  try {
    const bound = await registry.bindFromConfig<RetrievalPort>("retrieval", { retrieval: id }, hostContext(
      vaultPath,
      "retrieval",
      id,
      configured.config,
    ));
    // Only this host-created embedded implementation receives the local capability.
    return id === "kizuki.retrieval.embedded-pg" ? bindLocalSourcePort(bound.port, { store_id: `local:${id}` }) : bound.port;
  } catch (error) {
    // A busy engine leaves the embedding port this call opened with nobody to close it.
    if (owned) await embedding?.close();
    throw error;
  }
}

/** The embedded factory is a writer. Inspection must not acquire it or repair its files. */
export function inspectConfiguredRetrieval(vaultPath: string): boolean {
  const selected = loadConfiguredRetrieval(vaultPath).id;
  if (selected === "kizuki.retrieval.fts5") return false;
  if (selected === "kizuki.retrieval.embedded-pg") return true;
  throw new PortError("unavailable", "configured retrieval port is not registered", false);
}
