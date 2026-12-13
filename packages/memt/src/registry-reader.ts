import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  defaultMemtRegistryPath, defaultMemtSnapshotDir, evictOldestIfFull, isPlainObject,
  assertRegistryBinding, openReadOnlyRegistry, registryIdentity,
} from "./db";
import type { Database } from "bun:sqlite";
import { experimentHistory } from "./experience-reader";
import type { EvidenceCheck } from "./evidence";
import { registryStamp, type ExperimentQuery } from "./history";
import { normalizeMemTModel, type MemTModelFamily } from "./protocol";

export { MEMT_SENSITIVITIES, registryIdentity } from "./db";
export { HARNESS_EXPERIMENT_DOMAIN } from "./experience-reader";
export { validExperimentQuery } from "./history";

const MAX_SERVE_TOML_BYTES = 65_536;
const MAX_TOML_CACHE_ENTRIES = 64;

interface CachedMemtToml {
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly size: number;
  readonly ino: number;
  readonly table: Readonly<Record<string, unknown>>;
}

const memtTomlCache = new Map<string, CachedMemtToml>();

function loadMemtTomlTable(tomlPath: string): Readonly<Record<string, unknown>> {
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(tomlPath);
  } catch {
    memtTomlCache.delete(tomlPath);
    return {};
  }
  const cached = memtTomlCache.get(tomlPath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.ctimeMs === st.ctimeMs && cached.size === st.size && cached.ino === st.ino) {
    return cached.table;
  }
  let table: Record<string, unknown> = {};
  try {
    if (st.size <= MAX_SERVE_TOML_BYTES) {
      const parsed: unknown = Bun.TOML.parse(readFileSync(tomlPath, "utf8"));
      if (isPlainObject(parsed) && isPlainObject(parsed["memt"])) table = parsed["memt"];
    }
  } catch {
    table = {};
  }
  const frozen = Object.freeze({ ...table });
  evictOldestIfFull(memtTomlCache, MAX_TOML_CACHE_ENTRIES);
  memtTomlCache.set(tomlPath, { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, ino: st.ino, table: frozen });
  return frozen;
}

export interface MemtConfig {
  readonly enabled: boolean;
  readonly url: string | null;
  readonly apiKey: string | null;
  readonly model: MemTModelFamily | null;
  readonly probeTimeoutMs: number;
  readonly requestTimeoutMs: number;
  readonly offlineBackoffMs: number;
  readonly defaultLeaseTtlSeconds: number;
  readonly snapshotDir: string;
  readonly registryPath: string;
  readonly rrfK: number;
  readonly defaultPartition: string;
}

function readBoundedInt(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
}

function readNonEmptyStr(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeOptionalUrl(value: unknown): string | null {
  const trimmed = readNonEmptyStr(value);
  if (trimmed === null) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString().replace(/\/+$/, "") : null;
  } catch {
    return null;
  }
}

export function loadMemtConfig(
  vaultPath: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): MemtConfig {
  const memtTable = loadMemtTomlTable(join(vaultPath, ".kizuki", "serve.toml"));
  const envEnabledRaw = env["KIZUKI_MEMT_ENABLED"]?.trim().toLowerCase();
  const enabled =
    envEnabledRaw === "false" || envEnabledRaw === "0"
      ? false
      : envEnabledRaw === "true" || envEnabledRaw === "1"
        ? true
        : typeof memtTable["enabled"] === "boolean"
          ? memtTable["enabled"]
          : true;

  return Object.freeze({
    enabled,
    url: normalizeOptionalUrl(env["KIZUKI_MEMT_URL"]) ?? normalizeOptionalUrl(memtTable["url"] ?? memtTable["endpoint"]),
    apiKey: readNonEmptyStr(env["KIZUKI_MEMT_API_KEY"]) ?? readNonEmptyStr(memtTable["api_key"]),
    model: normalizeMemTModel(env["KIZUKI_MEMT_MODEL"] ?? memtTable["model"]) ?? null,
    probeTimeoutMs: readBoundedInt(memtTable["probe_timeout_ms"], 1_200, 100, 15_000),
    requestTimeoutMs: readBoundedInt(memtTable["request_timeout_ms"], 20_000, 500, 300_000),
    offlineBackoffMs: readBoundedInt(memtTable["offline_backoff_ms"], 15_000, 500, 300_000),
    defaultLeaseTtlSeconds: readBoundedInt(memtTable["lease_ttl_seconds"], 300, 1, 3600),
    snapshotDir: readNonEmptyStr(memtTable["snapshot_dir"]) ?? defaultMemtSnapshotDir(vaultPath),
    registryPath: readNonEmptyStr(memtTable["registry_path"]) ?? defaultMemtRegistryPath(vaultPath),
    rrfK: readBoundedInt(memtTable["rrf_k"], 60, 1, 500),
    defaultPartition: readNonEmptyStr(memtTable["default_partition"]) ?? "default",
  });
}

/** A synchronous reader has no reason to configure WAL, initialize FTS, migrate
 * a registry or wait for another writer. Don't hold a handle between calls. */
export function withRegistrySnapshot<T>(path: string, read: (db: Database) => T): T {
  const { db, identity: prior } = openReadOnlyRegistry(path);
  try {
    // Ranking gets one coherent snapshot. A concurrent retirement can
    // change that same file while the projection is being assembled.
    const revision = registryStamp(db);
    const result = db.transaction(() => read(db)).deferred();
    assertRegistryBinding(db, path, prior);
    if (registryStamp(db) !== revision) throw new Error("memory registry changed");
    return result;
  } finally { db.close(); }
}

/** Read both windows in the same admitted registry snapshot. */
export function readRegistryHistory(
  path: string, query: ExperimentQuery & { readonly allowEvidence: EvidenceCheck }, includeShared: boolean,
) {
  const read = (db?: Database) => {
    const window = (scopeKey: string) => db === undefined
      ? { experiences: [], truncated: false }
      : experimentHistory(db, { ...query, scopeKey });
    return {
      registry_present: db !== undefined,
      history: window(query.scopeKey),
      ...(includeShared ? { shared: window("sim-harnesses") } : {}),
    };
  };
  return registryIdentity(path) === null ? read() : withRegistrySnapshot(path, read);
}
