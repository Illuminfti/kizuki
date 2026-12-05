import { Database } from "bun:sqlite";
import { existsSync, lstatSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { PortError } from "../../core/src/contracts/ports";
import type { RetrievalPort } from "../../core/src/contracts/retrieval";
import { withControlWait } from "../../core/src/ledger/busy";
import { ConnectionStateStore, createConnectionStateReader } from "../../core/src/ledger/connection-state";
import type { ConnectionStateReader } from "../../core/src/ledger/connection-state";
import { LEDGER_SCHEMA_VERSION, openLedger } from "../../core/src/ledger/db";
import { inspectLedgerIdentity, LedgerIdentityError } from "../../core/src/ledger/identity";
import { ledgerAccepted, readLedgerMark, sealLedger } from "../../core/src/ledger/mark";
import { LedgerReadError, ledgerNotReadyError, openReadyLedgerRead } from "../../core/src/ledger/read-context";
import type { LedgerReadContext } from "../../core/src/ledger/read-context";
import { initSearch } from "../../core/src/search/schema";
import { readServeIntent } from "../../core/src/serve/intent";
import { withLeaseHeldRefusal } from "../../core/src/serve/lease-held";
import { assertBoundVaultId, ensureVaultId, readVaultId } from "../../core/src/serve/vault-id";
import { assertVaultControl } from "../../core/src/vault/init";
import { INVOCATION, shellQuote } from "./runtime";
import { inspectConfiguredRetrieval, loadConfiguredEmbedding, openConfiguredRetrieval } from "./retrieval-runtime";
import type { CliIo } from "./commands/index";
import {
  type KizukiConfig,
  configPath,
  readConfig,
} from "./config";

export function resolveVault(
  env: Record<string, string | undefined>,
  config: KizukiConfig,
  override: string | null,
): string {
  if (override !== null && override.length > 0) {
    return resolveVaultOverride(override, config);
  }
  const fromEnv = env.KIZUKI_VAULT;
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return resolve(fromEnv);
  }
  if (config.default_vault !== undefined && config.default_vault.length > 0) {
    return resolve(config.default_vault);
  }
  let where = "the user config file";
  try { where = configPath(env); } catch { /* An unusable config location is reported by the config reader. */ }
  throw new Error(
    `no vault configured; pass --vault <path|name>, set KIZUKI_VAULT, or set default_vault in ${where}. ` +
    "To create a vault run: kizuki init <path>",
  );
}

function resolveVaultOverride(value: string, config: KizukiConfig): string {
  if (!value.includes("/")) {
    if (!Object.hasOwn(config.vaults, value)) {
      const known = Object.keys(config.vaults).sort();
      throw new Error(
        `unknown vault: ${value}; known: ${known.join(", ") || "(none)"}`,
      );
    }
    const named = config.vaults[value];
    if (named === undefined) {
      throw new Error(`unknown vault: ${value}`);
    }
    return resolve(named);
  }
  return resolve(value);
}

function peekLedgerIdentity(vaultPath: string, dbPath: string): void {
  try {
    inspectLedgerIdentity(vaultPath);
  } catch (error) {
    if (error instanceof LedgerIdentityError && error.code === "invalid_ledger" && error.diagnostic?.kind === "semantic") {
      throw new Error(`vault ledger is not a Kizuki database or has no usable schema version: ${dbPath}; run: kizuki init [phase=${error.diagnostic.phase} kind=semantic reason=${error.diagnostic.reason}]`, { cause: error });
    }
    throw error;
  }
}

/** The one init invocation that migrates without changing the service choice:
 * init installs and starts a service unless told not to, so only a vault whose
 * recorded intent is an installed service may omit --no-service. */
function migrationCommand(vaultPath: string): string {
  let installed = false;
  try { installed = readServeIntent(vaultPath) === "installed"; } catch { /* An unreadable intent never installs a service. */ }
  const command = `${INVOCATION} init ${shellQuote(vaultPath)} --no-default`;
  return installed ? `${command} (keeps the installed service)` : `${command} --no-service`;
}

/** A sealed ledger from an older release. Only the explicit init writer
 * migrates it, so every other verb names that one command. */
export class LedgerMigrationRequiredError extends Error {
  readonly code = "migration_required";
  constructor(readonly vaultPath: string, readonly from: number, readonly to: number) {
    super(`migration_required: ledger v${from} needs migration to v${to}; run: ${migrationCommand(vaultPath)}`);
    this.name = "LedgerMigrationRequiredError";
  }
}

function openReadyOrMigration(vaultPath: string, options: { audit?: boolean } = {}): LedgerReadContext {
  try { return openReadyLedgerRead(vaultPath, options); }
  catch (error) {
    if (!(error instanceof LedgerReadError) || error.code !== "migration_required") throw error;
    let version: number;
    try { version = inspectLedgerIdentity(vaultPath).schemaVersion; } catch { throw error; }
    if (version >= LEDGER_SCHEMA_VERSION) throw error;
    throw new LedgerMigrationRequiredError(vaultPath, version, LEDGER_SCHEMA_VERSION);
  }
}

/** Existing positive floors gate explicit writers before they repair or migrate.
 * Missing/legacy unsealed ledgers retain the explicit init migration path. */
export function assertSealedLedgerReady(vaultPath: string, options: { allowMigration?: boolean } = {}): void {
  try { lstatSync(join(vaultPath, ".kizuki", "ledger-mark")); }
  catch (error) {
    // Explicit init may repair an interrupted, unsealed bootstrap. A present
    // entry, including a dangling symlink, still goes through native custody.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const floor = readLedgerMark(vaultPath);
  if (floor === null || floor === 0) return;
  // A sealed historical ledger is safe to migrate only after its identity has
  // been read without mutation. The current-schema readiness reader correctly
  // refuses old versions, but init is the explicit migration writer.
  const identity = inspectLedgerIdentity(vaultPath);
  if (options.allowMigration === true && identity.schemaVersion < LEDGER_SCHEMA_VERSION) {
    if (identity.accepted < floor) throw ledgerNotReadyError(vaultPath, identity.accepted, floor);
    return;
  }
  const binding = openReadyOrMigration(vaultPath);
  binding.close();
}

function assertWriterFloor(vaultPath: string, db: Database): void {
  const floor = readLedgerMark(vaultPath);
  if (floor !== null) {
    const accepted = ledgerAccepted(db);
    if (accepted < floor) throw ledgerNotReadyError(vaultPath, accepted, floor);
  }
}

function assertVaultLayout(path: string): string {
  const absolutePath = resolve(path);
  const control = join(absolutePath, ".kizuki");
  const archive = join(absolutePath, "archive");
  const dbPath = join(control, "kizuki.db");
  if (!existsSync(control) || !existsSync(archive)) {
    throw new Error(`vault is not initialized: ${absolutePath}; run: kizuki init ${absolutePath}`);
  }
  const identity = readVaultId(absolutePath);
  if (identity === null) {
    throw new Error(
      `vault identity missing: ${absolutePath}; run: kizuki init ${absolutePath}`,
    );
  }
  if (!existsSync(dbPath) || !statSync(dbPath).isFile()) {
    throw new Error(
      `vault ledger missing: ${absolutePath}; run: kizuki init ${absolutePath}`,
    );
  }
  return absolutePath;
}

export function assertVault(path: string): string {
  const absolutePath = assertVaultLayout(path);
  peekLedgerIdentity(absolutePath, join(absolutePath, ".kizuki", "kizuki.db"));
  assertVaultControl(absolutePath);
  assertSealedLedgerReady(absolutePath);
  // Remint a snapshot-cloned identity once this volume lands on a new machine.
  ensureVaultId(absolutePath);
  return absolutePath;
}

export function openVaultDb(vaultPath: string): Database {
  const db = openLedger(join(vaultPath, ".kizuki", "kizuki.db"));
  initSearch(db);
  return db;
}

export interface VaultContext {
  configPath: string;
  vaultPath: string;
  db: Database;
  store: ConnectionStateStore;
  retrieval?: RetrievalPort;
  retrievalUnavailable?: true | "configured-engine-unavailable";
}

export async function withVault<T>(
  io: CliIo,
  fn: (ctx: VaultContext) => Promise<T>,
  options: { retrieval?: "required" | "optional" | "none"; nonblockingSeal?: boolean } = {},
): Promise<T> {
  const path = configPath(io.env);
  const config = readConfig(path);
  const resolved = resolveVault(io.env, config, io.vaultOverride);
  // Opening, migrating, sealing and every ingest batch below are writes. A
  // live serve rail makes them contend, and contention is a lease the caller
  // can wait out, never a raw lock failure.
  return withLeaseHeldRefusal(resolved, () => withOpenVault(io, fn, options, path, resolved));
}

async function withOpenVault<T>(
  io: CliIo,
  fn: (ctx: VaultContext) => Promise<T>,
  options: { retrieval?: "required" | "optional" | "none"; nonblockingSeal?: boolean },
  path: string,
  resolved: string,
): Promise<T> {
  const vaultPath = assertVault(resolved);
  const db = openVaultDb(vaultPath);
  const store = new ConnectionStateStore(join(vaultPath, ".kizuki"));
  let retrieval: RetrievalPort | undefined;
  try {
    assertWriterFloor(vaultPath, db);
    let retrievalUnavailable: true | undefined;
    if (options.retrieval !== "none") {
      try { retrieval = await openConfiguredRetrieval(vaultPath); }
      catch (error) {
        // A live host may hold the optional engine. Reads still use the ledger floor;
        // configuration errors and required mutation/rebuild bindings remain failures.
        if (options.retrieval !== "optional" || !(error instanceof PortError) ||
            !error.retryable || !["lease_required", "timeout", "unavailable"].includes(error.code)) throw error;
        retrievalUnavailable = true;
      }
    }
    const result = await fn({ configPath: path, vaultPath, db, store,
      ...(retrieval === undefined ? {} : { retrieval }),
      ...(retrievalUnavailable === undefined ? {} : { retrievalUnavailable }),
    });
    if (options.nonblockingSeal) withControlWait(db, () => sealLedger(vaultPath, db), 0);
    else sealLedger(vaultPath, db);
    return result;
  } finally {
    try { await retrieval?.close(); } finally { db.close(); }
  }
}

export interface ReadVaultContext extends Omit<VaultContext, "store"> {
  store: ConnectionStateReader;
  assertCurrent(): void;
  /** TUI closes its reader before the separately confirmed writer, then reopens it. */
  pauseForMutation<T>(work: () => Promise<T>): Promise<T>;
}

/** Inspection plus optional serving audit; never migrations, runtime binding or identity adoption. */
export async function withReadVault<T>(
  io: CliIo,
  fn: (ctx: ReadVaultContext) => Promise<T>,
  options: { audit?: boolean; retrieval?: "bound" | "optional" | "none" } = {},
): Promise<T> {
  const path = configPath(io.env);
  const resolved = resolveVault(io.env, readConfig(path), io.vaultOverride);
  // A read verb keeps a private audit writer; ordinary daemon activity must
  // never turn either handle into `database is locked`.
  return withLeaseHeldRefusal(resolved, () => withOpenReadVault(io, fn, options, path, resolved));
}

async function withOpenReadVault<T>(
  io: CliIo,
  fn: (ctx: ReadVaultContext) => Promise<T>,
  options: { audit?: boolean; retrieval?: "bound" | "optional" | "none" },
  path: string,
  resolved: string,
): Promise<T> {
  const vaultPath = assertVaultLayout(resolved);
  assertVaultControl(vaultPath, { repairPermissions: false });
  assertBoundVaultId(vaultPath);
  let binding = openReadyOrMigration(vaultPath, { audit: options.audit ?? false });
  let paused = false;
  let retrieval: RetrievalPort | undefined;
  try {
    // `optional` declares a configured engine unavailable without touching it. `bound` is for
    // the reads that rank by vector: it binds the engine when it is free, and a live host that
    // holds it leaves that read on the ledger floor with the answer saying so.
    let retrievalUnavailable = options.retrieval !== undefined && options.retrieval !== "none" && inspectConfiguredRetrieval(vaultPath);
    if (retrievalUnavailable && options.retrieval === "bound" && loadConfiguredEmbedding(vaultPath).id !== "kizuki.embedding.none") {
      try { retrieval = await openConfiguredRetrieval(vaultPath); retrievalUnavailable = false; }
      catch (error) {
        if (!(error instanceof PortError) || !error.retryable ||
            !["lease_required", "timeout", "unavailable"].includes(error.code)) throw error;
      }
    }
    const result = await fn({ configPath: path, vaultPath, get db() { binding.assertCurrent(); return binding.db; },
      ...(retrieval === undefined ? {} : { retrieval }),
      store: createConnectionStateReader(join(vaultPath, ".kizuki")), assertCurrent: () => binding.assertCurrent(),
      async pauseForMutation(work) {
        if (paused) throw new Error("read context is already paused");
        binding.assertCurrent(); paused = true; binding.close();
        try { return await work(); }
        finally {
          assertVaultControl(vaultPath, { repairPermissions: false });
          assertBoundVaultId(vaultPath);
          binding = openReadyLedgerRead(vaultPath, { audit: options.audit ?? false }); paused = false;
        }
      },
      ...(retrievalUnavailable ? { retrievalUnavailable: "configured-engine-unavailable" as const } : {}),
    });
    binding.assertCurrent();
    return result;
  } finally {
    try { await retrieval?.close(); } finally { binding.close(); }
  }
}
