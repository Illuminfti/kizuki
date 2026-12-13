import type { Database } from "bun:sqlite";
import { isLedgerBusy } from "../ledger/busy";
import { withTableSnapshot } from "../ledger/schema";
import { purgeReadEpoch } from "../derived-holds";
import { canonReadGeneration } from "../canon/write-intent";
import { sourcePolicyEpoch } from "../ledger/source-grants";
import { auditRowChanges, withCommittedAuditChanges } from "../agents/audit";
import {
  resolvePrincipal,
  denyClassesOf,
  toolAllowed,
} from "../agents";
import {
  hasBoundServingAudit,
  assertSettledRead,
  ledgerChangeToken,
  ledgerUnchanged,
  type LedgerChangeToken,
  withReadPublication,
  recordServingAudit as recordAudit,
  reserveServingAudit as reserveAudit,
  type FinishAudit,
} from "./audit-capability";
export { guardLedgerRead } from "./audit-capability";
import type {
  AuditDenial,
  AuditItem,
  DenyReason,
  Principal,
  Tool,
} from "../agents";
import type { ClaimsIo } from "../claims/store";
import { claimReader } from "./claims";
import { claimsEpoch } from "./epoch";
import { createRedactor, redactValue } from "./redact";
import { compareText } from "../util/order";
import { isPlainObject } from "../util/validate";
import { sameServingAuthority, LEDGER_BUSY_RETRY_AFTER_SECONDS, ServeError, ENVELOPE_SCHEMA, ENVELOPE_V2_SCHEMA } from "./types";
import { sealEnvelope } from "./v2/envelope";
import { validatePublication } from "./v2/publication";
import type {
  CanonChunk,
  Denied,
  QuotedChunk,
  ServeContext,
  ResponseContract,
  ResponseEnvelope,
} from "./types";

/** Keeps one audit row bounded while owner envelope counts stay exact. */
const AUDIT_DENIAL_CAP = 200;

/**
 * A refused call is audited before its arguments are validated, so the bag
 * that reaches the row is whatever the caller sent. These caps keep one row
 * small enough to store and read; the count says how much was dropped.
 */
const AUDIT_KEY_CAP = 32;
const AUDIT_ITEM_CAP = 64;
const AUDIT_DEPTH_CAP = 3;
/** A ceiling on the whole bag, so the three caps above cannot multiply. */
const AUDIT_LEAF_CAP = 192;
/**
 * No tool argument is named this: every input schema is a closed object of
 * fixed keys, so the marker can never be mistaken for something the caller
 * sent. It is a number, which the audit layer records rather than hashes.
 */
const TRUNCATION_KEY = "+truncated";

export interface Served<T> {
  scopedMessage?: "dry_run";
  canon: CanonChunk[];
  quoted: QuotedChunk[];
  /** Ids and reasons: audited in full, collapsed to counts for the owner. */
  withheld: AuditDenial[];
  data?: T;
  /** Ids the call created, merged into the audited arguments. */
  audit_ids?: Record<string, string[]>;
  /** Authorized claim metadata actually included in the text projection. */
  audit_served?: AuditItem[];
  /** Event metadata in a report that carries no quoted source body. */
  audit_events?: AuditItem[];
  /** Evidence used by a data-only projection, such as graph edges. */
  authorization?: {
    pages: { id: string; hash: string; sensitivity?: import("../agents").Sensitivity }[];
    events: { id: string; sensitivity?: import("../agents").Sensitivity }[];
    claims?: import("./claims").ClaimPublication[];
    world?: readonly import("../world/dependencies").WorldDependencies[];
    retrieval?: readonly import("./retrieval-domain").RetrievalDomain[];
    purpose?: import("../ledger/source-grants").SourcePurpose;
  };
}

export interface ServeCall {
  /**
   * Authority re-resolved for this call. A tool must read the grant from
   * here, never from the context a long-lived client connected with.
   */
  ctx: ServeContext;
  /** The audit row's instant, so a rendered brief and its row agree. */
  at: string;
  /** Pre-read claims epoch from the gate's entry snapshot when already fetched. */
  claimsEpoch?: number;
}

/**
 * The audited argument bag. Absent optional arguments are dropped rather than
 * recorded as nulls, so an audit row shows what the caller actually asked for.
 */
export function auditArguments(args: object): Record<string, unknown> {
  const shaped: Record<string, unknown> = {};
  for (const key of Object.keys(args)) {
    const property = Object.getOwnPropertyDescriptor(args, key);
    if (property !== undefined && (!Object.hasOwn(property, "value") || property.value !== undefined))
      Object.defineProperty(shaped, key, property);
  }
  return shaped;
}

interface Budget {
  leaves: number;
  dropped: number;
}

function boundedProperty(
  target: object,
  key: string,
  property: PropertyDescriptor,
  depth: number,
  budget: Budget,
): void {
  if (Object.hasOwn(property, "value")) {
    Object.defineProperty(target, key, { value: boundedValue(property.value, depth, budget), enumerable: true, configurable: true });
  } else if (budget.leaves <= 0 || depth > AUDIT_DEPTH_CAP) {
    budget.dropped += 1;
    Object.defineProperty(target, key, { value: null, enumerable: true, configurable: true });
  } else {
    budget.leaves -= 1;
    // The shared audit shaper reads descriptors and emits an accessor marker.
    // Keeping the descriptor here must never execute captured getter code.
    Object.defineProperty(target, key, { ...property, enumerable: true, configurable: true });
  }
}

function boundedValue(value: unknown, depth: number, budget: Budget): unknown {
  if (budget.leaves <= 0 || depth > AUDIT_DEPTH_CAP) {
    budget.dropped += 1;
    return null;
  }
  if (Array.isArray(value)) {
    budget.dropped += Math.max(0, value.length - AUDIT_ITEM_CAP);
    const shaped: unknown[] = new Array(Math.min(value.length, AUDIT_ITEM_CAP));
    for (let index = 0; index < shaped.length; index += 1) {
      const key = String(index);
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (property !== undefined) boundedProperty(shaped, key, property, depth + 1, budget);
    }
    return shaped;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    budget.dropped += Math.max(0, keys.length - AUDIT_KEY_CAP);
    const shaped = Object.create(null) as Record<string, unknown>;
    for (const key of keys.slice(0, AUDIT_KEY_CAP)) {
      if (depth === 0 && key === TRUNCATION_KEY) {
        budget.dropped += 1;
        continue;
      }
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (property !== undefined) boundedProperty(shaped, key, property, depth + 1, budget);
    }
    return shaped;
  }
  budget.leaves -= 1;
  return value;
}

/**
 * Bounds the row a caller can grow: key count, array length, nesting, and a
 * ceiling on the whole bag. A dropped value becomes null and the count of
 * them rides on one extra key, so the row stays honest about what is missing.
 */
function boundedArguments(
  args: Record<string, unknown>,
): Record<string, unknown> {
  // Fast path for flat plain-object arguments (typical read tool calls):
  // zero recursive allocations, preserves descriptor safety (never invokes getters).
  if (isPlainObject(args)) {
    const keys = Object.keys(args);
    if (keys.length <= AUDIT_KEY_CAP) {
      let fast = true;
      const shaped = Object.create(null) as Record<string, unknown>;
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i]!;
        if (key === TRUNCATION_KEY) {
          fast = false;
          break;
        }
        const property = Object.getOwnPropertyDescriptor(args, key);
        if (property === undefined || !Object.hasOwn(property, "value")) {
          fast = false;
          break;
        }
        const v = property.value;
        if (v !== null && typeof v === "object") {
          fast = false;
          break;
        }
        shaped[key] = v;
      }
      if (fast) return shaped;
    }
  }
  const budget: Budget = { leaves: AUDIT_LEAF_CAP, dropped: 0 };
  const shaped = boundedValue(args, 0, budget) as Record<string, unknown>;
  if (budget.dropped === 0) return shaped;
  // The shared shaper accepts 32 root entries. Reserve one for omission
  // evidence: integer-index keys enumerate before it regardless of insertion.
  const keys = Object.keys(shaped);
  for (const key of keys.slice(AUDIT_KEY_CAP - 1)) {
    delete shaped[key];
    budget.dropped += 1;
  }
  const result = Object.create(null) as Record<string, unknown>;
  result[TRUNCATION_KEY] = budget.dropped;
  return Object.defineProperties(result, Object.getOwnPropertyDescriptors(shaped));
}

/**
 * The claim store's io, carrying the process's one retrieval connection when
 * the host bound one.
 */
export function claimsIo(ctx: ServeContext): ClaimsIo {
  if (ctx.principal.kind !== "owner" || ctx.selection !== undefined) {
    const reader = claimReader(ctx.db, ctx.principal.grant, { owner: ctx.principal.kind === "owner", purpose: "recall" }, ctx.selection);
    return { db: ctx.db, ...(ctx.scopedMutationCurrent === undefined ? {} : { beforeCommit: ctx.scopedMutationCurrent }), visibility: reader.visibility, deny_classes: denyClassesOf(ctx.principal.grant),
      ...(ctx.retrieval === undefined ? {} : { retrieval: ctx.retrieval }),
    };
  }
  return {
    db: ctx.db,
    ...(ctx.scopedMutationCurrent === undefined ? {} : { beforeCommit: ctx.scopedMutationCurrent }),
    deny_classes: denyClassesOf(ctx.principal.grant),
    ...(ctx.retrieval === undefined ? {} : { retrieval: ctx.retrieval }),
  };
}

export function principalName(principal: Principal): string {
  return principal.kind === "owner" ? principal.name : principal.agent.name;
}

function collapse(withheld: AuditDenial[]): Denied[] {
  const counts = new Map<DenyReason, number>();
  for (const entry of withheld) {
    counts.set(entry.reason, (counts.get(entry.reason) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((left, right) => compareText(left.reason, right.reason));
}

function boundedForAudit(withheld: AuditDenial[]): AuditDenial[] {
  if (withheld.length <= AUDIT_DENIAL_CAP) return withheld;
  const remainder = collapse(withheld.slice(AUDIT_DENIAL_CAP));
  return [
    ...withheld.slice(0, AUDIT_DENIAL_CAP),
    ...remainder.map(({ reason, count }) => ({ id: `more:${count}`, reason })),
  ];
}

/**
 * Authority is read from the store on every call, never taken from the
 * context a client connected with. A stdio session outlives the grant it
 * started with, so revocation and a narrowed grant have to reach a live
 * connection without waiting for a restart.
 */
function liveContext(ctx: ServeContext): ServeContext | null {
  const current = resolvePrincipal(ctx.db, ctx.principal);
  if (current === null) return null;
  return { ...ctx, principal: current };
}

function assertPublicationAuthority(ctx: ServeContext, live: ServeContext): void {
  const current = liveContext(ctx);
  if (current === null) throw new ServeError("unknown_agent", "unknown agent");
  if (!sameServingAuthority(live.principal, current.principal)) {
    throw new ServeError("error", "authority changed during request; retry");
  }
}

function servedItems(canon: CanonChunk[], quoted: QuotedChunk[]): AuditItem[] {
  return [
    ...canon.map((chunk) => ({
      id: chunk.page_id,
      sensitivity: chunk.sensitivity,
      taint: chunk.taint,
      authority: chunk.authority,
      provenance_count: chunk.sources.length,
    })),
    ...quoted.map((chunk) => ({
      id: chunk.event_id,
      sensitivity: chunk.sensitivity,
      taint: "quoted",
      authority: null,
      provenance_count: 1,
    })),
  ];
}

interface Entered {
  live: ServeContext;
  bound: boolean;
  /** `null` when an unbound writable owner read defers its single-tx audit write to exit. */
  finishAudit: FinishAudit | null;
}

interface GateEpochs {
  sourceEpoch: number;
  purgeEpoch: number;
  canonGeneration: number | null;
  claimsEpoch: number | null;
  /** SQLite change token captured atomically with the read epochs. */
  changeToken?: LedgerChangeToken;
}

interface GateEpochCache {
  dv: number;
  sv: number;
  netTc: number;
  sourceEpoch: number;
  purgeEpoch: number;
  canonGeneration: number | null;
  claimsEpoch: number | null;
}

interface GateStatements {
  queryOnly: ReturnType<Database["query"]>;
  epochsFull?: ReturnType<Database["query"]>;
  epochsFullToken?: ReturnType<Database["query"]>;
  epochsCanon?: ReturnType<Database["query"]>;
  epochsCanonToken?: ReturnType<Database["query"]>;
  epochsBase?: ReturnType<Database["query"]>;
  epochsBaseToken?: ReturnType<Database["query"]>;
  epochCache?: GateEpochCache;
}

const gateStatementsByDb = new WeakMap<Database, GateStatements>();

function gateStatements(db: Database): GateStatements {
  let cached = gateStatementsByDb.get(db);
  if (cached !== undefined) return cached;
  cached = {
    queryOnly: db.query<{ query_only: number }, []>("PRAGMA query_only"),
  };
  gateStatementsByDb.set(db, cached);
  return cached;
}

function isReadOnlyTool(tool: Tool): boolean {
  return tool !== "propose" && tool !== "correct";
}

function canDeferOwnerReadAudit(
  ctx: ServeContext,
  tool: Tool,
  refusal: ServeError | undefined,
): boolean {
  if (refusal !== undefined) return false;
  if (ctx.principal.kind !== "owner") return false;
  if (!isReadOnlyTool(tool)) return false;
  if (!toolAllowed(ctx.principal.grant, tool)) return false;
  // Query-only handles without a bound audit writer must fail before `run()`.
  const qo = gateStatements(ctx.db).queryOnly.get() as { query_only: number } | null;
  if (qo?.query_only !== 0) {
    return false;
  }
  return true;
}

function snapshotUnchanged(
  db: Database,
  before: Pick<GateEpochs, "changeToken">,
): boolean {
  return ledgerUnchanged(db, before.changeToken);
}

function readGateEpochs(
  db: Database,
  options: { includeClaims: boolean; includeCanon: boolean; captureToken?: boolean },
): GateEpochs {
  const stmts = gateStatements(db);
  const withToken = options.captureToken === true;
  // Owner-only cache: scoped agents must never share or hit an epoch cache
  // populated by owner reads (preserves strict cross-principal non-interference).
  // Bound admissions use the token only for this call. Their separate
  // writer changes the reader's data version on every reservation.
  const canCache = withToken && !db.inTransaction && !hasBoundServingAudit(db);
  let preToken: { dv: number; sv: number; tc: number; netTc: number } | null = null;
  if (canCache) {
    const token = ledgerChangeToken(db);
    if (token !== null) {
      const netTc = token.tc - auditRowChanges(db);
      preToken = { dv: token.dv, sv: token.sv, tc: token.tc, netTc };
      const cached = stmts.epochCache;
      if (
        cached !== undefined &&
        cached.dv === token.dv &&
        cached.sv === token.sv &&
        cached.netTc === netTc &&
        (!options.includeCanon || cached.canonGeneration !== null) &&
        (!options.includeClaims || cached.claimsEpoch !== null)
      ) {
        return {
          sourceEpoch: cached.sourceEpoch,
          purgeEpoch: cached.purgeEpoch,
          canonGeneration: options.includeCanon ? cached.canonGeneration : null,
          claimsEpoch: options.includeClaims ? cached.claimsEpoch : null,
          ...(withToken ? { changeToken: { dv: token.dv, sv: token.sv, tc: token.tc } } : {}),
        };
      }
    }
  }
  const storeCache = (epochs: GateEpochs): void => {
    if (!canCache || preToken === null) return;
    const prev = stmts.epochCache;
    const sameSnapshot =
      prev !== undefined &&
      prev.dv === preToken.dv &&
      prev.sv === preToken.sv &&
      prev.netTc === preToken.netTc;
    stmts.epochCache = {
      dv: preToken.dv,
      sv: preToken.sv,
      netTc: preToken.netTc,
      sourceEpoch: epochs.sourceEpoch,
      purgeEpoch: epochs.purgeEpoch,
      canonGeneration: epochs.canonGeneration ?? (sameSnapshot ? prev.canonGeneration : null),
      claimsEpoch: epochs.claimsEpoch ?? (sameSnapshot ? prev.claimsEpoch : null),
    };
  };
  try {
    if (options.includeClaims && options.includeCanon) {
      const stmt = withToken
        ? (stmts.epochsFullToken ??= db.query(
            `SELECT
               (SELECT coalesce(max(sequence), 0) FROM source_grant_receipts) AS source_epoch,
               (SELECT count(*) FROM purge_batches) AS purge_epoch,
               (SELECT generation FROM canon_read_generation WHERE singleton = 1) AS canon_generation,
               (SELECT count(*) FROM claims WHERE authority = 'owner_correction')
                 + (SELECT count(*) FROM claim_supersessions) AS claims_delta,
               (SELECT data_version FROM pragma_data_version) AS dv,
               (SELECT schema_version FROM pragma_schema_version) AS sv,
               total_changes() AS tc`,
          ))
        : (stmts.epochsFull ??= db.query(
            `SELECT
               (SELECT coalesce(max(sequence), 0) FROM source_grant_receipts) AS source_epoch,
               (SELECT count(*) FROM purge_batches) AS purge_epoch,
               (SELECT generation FROM canon_read_generation WHERE singleton = 1) AS canon_generation,
               (SELECT count(*) FROM claims WHERE authority = 'owner_correction')
                 + (SELECT count(*) FROM claim_supersessions) AS claims_delta`,
          ));
      const row = stmt.get() as {
        source_epoch: number;
        purge_epoch: number;
        canon_generation: number | null;
        claims_delta: number;
        dv?: number;
        sv?: number;
        tc?: number;
      } | null;
      if (row !== null) {
        const canonGeneration =
          row.canon_generation !== null && Number.isSafeInteger(row.canon_generation) && row.canon_generation >= 0
            ? row.canon_generation
            : canonReadGeneration(db);
        const result: GateEpochs = {
          sourceEpoch: row.source_epoch,
          purgeEpoch: row.purge_epoch,
          canonGeneration,
          claimsEpoch: row.source_epoch + row.claims_delta,
          ...(withToken && row.dv !== undefined ? { changeToken: { dv: row.dv, sv: row.sv!, tc: row.tc! } } : {}),
        };
        storeCache(result);
        return result;
      }
    } else if (!options.includeClaims && options.includeCanon) {
      const stmt = withToken
        ? (stmts.epochsCanonToken ??= db.query(
            `SELECT
               (SELECT coalesce(max(sequence), 0) FROM source_grant_receipts) AS source_epoch,
               (SELECT count(*) FROM purge_batches) AS purge_epoch,
               (SELECT generation FROM canon_read_generation WHERE singleton = 1) AS canon_generation,
               (SELECT data_version FROM pragma_data_version) AS dv,
               (SELECT schema_version FROM pragma_schema_version) AS sv,
               total_changes() AS tc`,
          ))
        : (stmts.epochsCanon ??= db.query(
            `SELECT
               (SELECT coalesce(max(sequence), 0) FROM source_grant_receipts) AS source_epoch,
               (SELECT count(*) FROM purge_batches) AS purge_epoch,
               (SELECT generation FROM canon_read_generation WHERE singleton = 1) AS canon_generation`,
          ));
      const row = stmt.get() as {
        source_epoch: number;
        purge_epoch: number;
        canon_generation: number | null;
        dv?: number;
        sv?: number;
        tc?: number;
      } | null;
      if (row !== null) {
        const canonGeneration =
          row.canon_generation !== null && Number.isSafeInteger(row.canon_generation) && row.canon_generation >= 0
            ? row.canon_generation
            : canonReadGeneration(db);
        const result: GateEpochs = {
          sourceEpoch: row.source_epoch,
          purgeEpoch: row.purge_epoch,
          canonGeneration,
          claimsEpoch: null,
          ...(withToken && row.dv !== undefined ? { changeToken: { dv: row.dv, sv: row.sv!, tc: row.tc! } } : {}),
        };
        storeCache(result);
        return result;
      }
    } else if (!options.includeClaims && !options.includeCanon) {
      const stmt = withToken
        ? (stmts.epochsBaseToken ??= db.query(
            `SELECT
               (SELECT coalesce(max(sequence), 0) FROM source_grant_receipts) AS source_epoch,
               (SELECT count(*) FROM purge_batches) AS purge_epoch,
               (SELECT data_version FROM pragma_data_version) AS dv,
               (SELECT schema_version FROM pragma_schema_version) AS sv,
               total_changes() AS tc`,
          ))
        : (stmts.epochsBase ??= db.query(
            `SELECT
               (SELECT coalesce(max(sequence), 0) FROM source_grant_receipts) AS source_epoch,
               (SELECT count(*) FROM purge_batches) AS purge_epoch`,
          ));
      const row = stmt.get() as {
        source_epoch: number;
        purge_epoch: number;
        dv?: number;
        sv?: number;
        tc?: number;
      } | null;
      if (row !== null) {
        const result: GateEpochs = {
          sourceEpoch: row.source_epoch,
          purgeEpoch: row.purge_epoch,
          canonGeneration: null,
          claimsEpoch: null,
          ...(withToken && row.dv !== undefined ? { changeToken: { dv: row.dv, sv: row.sv!, tc: row.tc! } } : {}),
        };
        storeCache(result);
        return result;
      }
    }
  } catch (error) {
    // Minimal test ledgers without optional tables fall back to table-checked helpers.
    if (!(error instanceof Error) || !error.message.includes("no such table")) throw error;
  }
  const fallback: GateEpochs = {
    sourceEpoch: sourcePolicyEpoch(db),
    purgeEpoch: purgeReadEpoch(db),
    canonGeneration: options.includeCanon ? canonReadGeneration(db) : null,
    claimsEpoch: options.includeClaims ? claimsEpoch(db) : null,
  };
  storeCache(fallback);
  return fallback;
}

/**
 * The single enforcement point below the prompt layer. The rolling count
 * and the row are one reservation (a revoked client's stale limit still
 * bounds it), then the row is marked unknown_agent or tool_not_granted
 * when those apply. Every path out of here leaves that one row behind.
 */
function enter(
  ctx: ServeContext,
  tool: Tool,
  args: Record<string, unknown>,
  at: string,
  refusal?: ServeError,
): Entered {
  // Only a bound reader publishes through a different connection. Its
  // writer lock cannot dislodge a pinned SELECT on this handle.
  const bound = hasBoundServingAudit(ctx.db);
  if (bound) assertSettledRead(ctx.db);
  if (!bound && canDeferOwnerReadAudit(ctx, tool, refusal)) {
    const live = liveContext(ctx)!;
    return {
      bound,
      live: {
        ...live,
        requestCanon: live.requestCanon ?? new Map(),
        sourcePurpose: live.sourcePurpose ?? "recall",
        redactor: createRedactor(live.principal, live.servingSecrets),
      },
      finishAudit: null,
    };
  }
  const bag = boundedArguments(args);
  const live = liveContext(ctx);
  const reserved = reserveAudit(
    ctx.db,
    live?.principal ?? ctx.principal,
    tool,
    bag,
    at,
  );
  if (!reserved.allow) {
    throw new ServeError("rate_limited", "rate limited", {
      retry_after_seconds: reserved.retry_after_seconds,
    });
  }
  if (live === null) {
    reserved.finish(bag, [], [
      { id: `tool:${tool}`, reason: "unknown_agent" },
    ]);
    throw new ServeError("unknown_agent", "unknown agent");
  }
  // Authority came first, so a revoked agent still reads unknown_agent. The
  // grant check comes after: a contract refusal never depends on what the
  // caller may read.
  if (refusal !== undefined) {
    reserved.finish(bag, [], [
      { id: `tool:${tool}`, reason: refusal.code },
    ]);
    throw refusal;
  }
  if (!toolAllowed(live.principal.grant, tool)) {
    reserved.finish(bag, [], [
      { id: `tool:${tool}`, reason: "tool_not_granted" },
    ]);
    throw new ServeError("tool_not_granted", "tool not granted");
  }
  try {
    const current: ServeContext = {
      ...live,
      requestCanon: live.requestCanon ?? new Map(),
      sourcePurpose: tool === "correct" ? "correction" : tool === "propose" ? "derive" : live.sourcePurpose ?? "recall",
      redactor: createRedactor(live.principal, live.servingSecrets),
    };
    if (bound) assertSettledRead(live.db);
    return { bound, live: current, finishAudit: reserved.finish };
  } catch (error) {
    failed(live, tool, args, at, reserved.finish, error);
  }
}

/**
 * Audits and throws a refusal decided before the tool ran, such as a
 * contract it cannot be served under. It takes the same rate reservation and
 * leaves the same one audit row as any refused call, and reads nothing.
 */
export function refuseCall(
  ctx: ServeContext,
  tool: Tool,
  args: Record<string, unknown>,
  refusal: ServeError,
): never {
  try {
    enter(ctx, tool, args, new Date().toISOString(), refusal);
  } catch (error) {
    if (error instanceof ServeError || !isLedgerBusy(error)) throw error;
    throw ledgerBusyServeError(error);
  }
  throw refusal;
}

/** Contention reads as a retry, never as a broken engine or a denied grant. */
export function ledgerBusyServeError(error: unknown): ServeError {
  return new ServeError(
    "busy",
    "the ledger is busy while another writer holds it; retry this call",
    { retry_after_seconds: LEDGER_BUSY_RETRY_AFTER_SECONDS, cause: error },
  );
}

/** Whatever `run` threw becomes an audited refusal with a stable message. */
function failed(
  live: ServeContext,
  tool: Tool,
  args: Record<string, unknown>,
  at: string,
  finishAudit: FinishAudit | null,
  error: unknown,
): never {
  const bag = boundedArguments(args);
  const record = (reason: DenyReason, extra: AuditDenial[] = [], attempts?: number): void => {
    const denied = boundedForAudit([{ id: `tool:${tool}`, reason }, ...extra]);
    if (finishAudit === null) {
      recordAudit(
        live.db,
        live.principal,
        tool,
        bag,
        [],
        denied,
        at,
        attempts === undefined ? undefined : { attempts },
      );
    } else {
      finishAudit(bag, [], denied);
    }
  };
  if (error instanceof ServeError) {
    record(error.code, error.denials);
    throw error;
  }
  if (isLedgerBusy(error)) {
    // The audit row is itself a write; a busy ledger may refuse it too. The
    // caller still gets the typed refusal rather than a raw lock failure.
    try { record("busy", [], 1); } catch { /* recorded when the ledger frees up */ }
    throw ledgerBusyServeError(error);
  }
  if (error instanceof RangeError) {
    record("invalid_arguments");
    throw new ServeError(
      "invalid_arguments",
      "invalid arguments: request out of range",
      { cause: error },
    );
  }
  record("error");
  throw new ServeError("error", "serving failed", { cause: error });
}

function envelopeOf<T, C extends ResponseContract, V = T | null, Q extends readonly unknown[] = readonly import("../contracts/scoped-tools").QuotedChunkV2[]>(
  live: ServeContext,
  tool: Tool,
  args: Record<string, unknown>,
  at: string,
  finishAudit: FinishAudit | null,
  served: Served<T>,
  contract: C,
  knownPolicyEpoch?: number,
): ResponseEnvelope<T, C, V, Q> {
  const auditArgs = boundedArguments(
    served.audit_ids === undefined ? args : { ...args, ...served.audit_ids },
  );
  const auditServed = [...servedItems(served.canon, served.quoted), ...(served.audit_served ?? []), ...(served.audit_events ?? [])];
  const auditDenied = boundedForAudit(served.withheld);
  if (finishAudit === null) {
    recordAudit(live.db, live.principal, tool, auditArgs, auditServed, auditDenied, at);
  } else {
    finishAudit(auditArgs, auditServed, auditDenied);
  }

  // The one serving-output seam: sources redact before they truncate or pack,
  // and this pass covers every string that reaches the caller, whatever built it.
  const redactor = live.redactor ?? createRedactor(live.principal, live.servingSecrets);
  if (contract === ENVELOPE_V2_SCHEMA) {
    // Resolve internal identities before redaction; credential-shaped raw IDs
    // must not become different lookup keys. Only the closed scoped DTO is
    // redacted and published, preserving literal source text as quoted text.
    return redactValue(redactor, sealEnvelope(live, tool, at, served.canon, served.quoted, served.data ?? null, served.scopedMessage)) as unknown as ResponseEnvelope<T, C, V, Q>;
  }
  const { canon, quoted, data } = redactValue(redactor, { canon: served.canon, quoted: served.quoted, data: served.data });
  // Read once: conditional extra queries would expose the first hidden source
  // through work counters even when the v2 projector omits policy metadata.
  const policyEpoch = knownPolicyEpoch ?? sourcePolicyEpoch(live.db);
  return {
    schema: ENVELOPE_SCHEMA,
    tool,
    principal: principalName(live.principal),
    at,
    canon,
    quoted,
    denied: live.principal.kind === "owner" ? collapse(served.withheld) : [],
    ...(live.principal.kind === "owner" && served.withheld.length > 0 ? { has_withheld: true as const } : {}),
    ...(policyEpoch === 0 ? {} : { source_policy: { mode: "enforced" as const, epoch: policyEpoch, legacy_unbound: "owner_only" as const } }),
    ...(Object.keys(redactor.counts).length === 0 ? {} : { redacted: { ...redactor.counts } }),
    ...(data === undefined ? {} : { data }),
  } as ResponseEnvelope<T, C, V, Q>;
}

function changedDuringRead(): ServeError {
  return new ServeError("busy", "the ledger changed during this read; retry this call",
    { retry_after_seconds: LEDGER_BUSY_RETRY_AFTER_SECONDS });
}

/** Pin expensive evidence checks on the reader. A bound v1 read holds the
 * writer only for the final token comparison, admission and sealed audit. */
function publishV1<T, C extends ResponseContract, V, Q extends readonly unknown[]>(
  ctx: ServeContext,
  entered: Entered,
  tool: Tool,
  args: Record<string, unknown>,
  at: string,
  served: Served<T>,
  contract: C,
  before: GateEpochs,
  asynchronous: boolean,
): ResponseEnvelope<T, C, V, Q> {
  const { live, finishAudit, bound } = entered;
  const recheck = (): GateEpochs => {
    const after = readGateEpochs(live.db, {
      includeClaims: before.claimsEpoch !== null, includeCanon: isReadOnlyTool(tool), captureToken: bound,
    });
    if (after.purgeEpoch !== before.purgeEpoch) throw new ServeError("held", "canon unavailable during purge recovery");
    if (before.canonGeneration !== null && after.canonGeneration !== before.canonGeneration) throw new ServeError("held", "canon changed during request; retry");
    if (after.sourceEpoch !== before.sourceEpoch) throw new ServeError("error",
      asynchronous ? "source authorization changed during request; retry" : "source authorization changed during serving");
    if (before.claimsEpoch !== null && after.claimsEpoch !== before.claimsEpoch) {
      throw new ServeError("error", "memory changed during request; retry");
    }
    if (bound || asynchronous || before.claimsEpoch !== null) assertPublicationAuthority(ctx, live);
    // A caller can reset its SELECT just before returning, and a tombstone
    // need not advance an epoch. Recheck the actual evidence on a change.
    if (bound) {
      // Minimal ledgers fall back to individual epoch reads. This transaction
      // already pinned them, so capture the same snapshot's token here.
      if (!after.changeToken) {
        const token = ledgerChangeToken(live.db);
        if (!token) throw changedDuringRead();
        after.changeToken = token;
      }
      live.requestCanon?.clear();
      validatePublication(live, tool, served);
    }
    return after;
  };
  const publish = (epoch: number) => envelopeOf<T, C, V, Q>(live, tool, args, at, finishAudit, served, contract, epoch);
  let epoch: number;
  try {
    if (bound) {
      let verified = before;
      for (let attempt = 0; ; attempt++) {
        // Try the original observation first. If another transaction won,
        // verify the existing result again without re-running the tool.
        if (attempt === 0 || snapshotUnchanged(live.db, verified)) {
          const result = withReadPublication(live.db, () => {
            if (!snapshotUnchanged(live.db, verified)) return null;
            if (live.principal.kind === "agent") assertPublicationAuthority(ctx, live);
            return publish(verified.sourceEpoch);
          });
          if (result !== null) return result;
        }
        if (attempt >= 3) throw changedDuringRead();
        assertSettledRead(live.db);
        verified = live.db.transaction(recheck).deferred();
        assertSettledRead(live.db);
      }
    }
    if (snapshotUnchanged(live.db, before)) {
      if (live.principal.kind === "agent") assertPublicationAuthority(ctx, live);
      epoch = before.sourceEpoch;
    } else {
      epoch = recheck().sourceEpoch;
    }
  } catch (error) {
    failed(live, tool, args, at, finishAudit, error);
  }
  return publish(epoch);
}

export function gate<T, C extends ResponseContract = typeof ENVELOPE_SCHEMA, V = T | null, Q extends readonly unknown[] = readonly import("../contracts/scoped-tools").QuotedChunkV2[]>(
  ctx: ServeContext,
  tool: Tool,
  args: Record<string, unknown>,
  run: (call: ServeCall) => Served<T>,
  contract: C = ENVELOPE_SCHEMA as C,
  /** Recheck before publication. Health refreshes run in a new read snapshot and must be repeatable. */
  recheck?: (call: ServeCall, served: Served<T>) => Served<T>,
): ResponseEnvelope<T, C, V, Q> {
  try {
    return gated(ctx, tool, args, run, contract, recheck);
  } catch (error) {
    // Reserving and updating the audit row are writes outside `failed`.
    if (error instanceof ServeError || !isLedgerBusy(error)) throw error;
    throw ledgerBusyServeError(error);
  }
}

function gated<T, C extends ResponseContract, V = T | null, Q extends readonly unknown[] = readonly import("../contracts/scoped-tools").QuotedChunkV2[]>(
  ctx: ServeContext,
  tool: Tool,
  args: Record<string, unknown>,
  run: (call: ServeCall) => Served<T>,
  contract: C,
  recheck?: (call: ServeCall, served: Served<T>) => Served<T>,
): ResponseEnvelope<T, C, V, Q> {
  const at = new Date().toISOString();
  const health = tool === "system_health";
  if (health && ctx.db.inTransaction) throw new ServeError("error", "health publication cannot nest");
  const entered = enter(ctx, tool, args, at);
  const { live, finishAudit, bound } = entered;
  try {
    if (recheck !== undefined && !health) {
      try {
        const served = run({ ctx: live, at });
        const commitRecheck = () =>
          withReadPublication(live.db, () => withTableSnapshot(live.db, () => {
            const current = liveContext(live);
            if (current === null) throw new ServeError("unknown_agent", "unknown agent");
            if (!toolAllowed(current.principal.grant, tool)) throw new ServeError("tool_not_granted", "tool not granted");
            const fresh = { ...current, redactor: createRedactor(current.principal, current.servingSecrets) };
            const final = recheck({ ctx: fresh, at }, served);
            validatePublication(fresh, tool, final);
            return envelopeOf<T, C, V, Q>(fresh, tool, args, at, finishAudit, final, contract);
          }));
        return live.principal.kind === "owner" && isReadOnlyTool(tool)
          ? withCommittedAuditChanges(live.db, commitRecheck)
          : commitRecheck();
      } catch (error) {
        failed(live, tool, args, at, finishAudit, error);
      }
    }
    // Scoped health combines multiple projections. Both envelope versions
    // need one read snapshot and the same publication-time authority check.
    if (contract === ENVELOPE_V2_SCHEMA || health) {
      const writesDb = !isReadOnlyTool(tool);
      try {
        if (writesDb) {
          return live.db.transaction(() => {
            assertPublicationAuthority(ctx, live);
            const served = run({ ctx: live, at });
            return envelopeOf<T, C, V, Q>(live, tool, args, at, finishAudit, served, contract);
          }).immediate();
        }
        // One-shot hooks run before pinning. An evidence-dependent MCP count
        // must see the same ledger as the other counts, including on retries.
        // Neither kind of callback runs under the writer lock.
        const companion = health && contract === ENVELOPE_V2_SCHEMA && !live.memtHealthInSnapshot
          ? live.memtHealth?.(live) : undefined;
        const read = companion === undefined ? live : { ...live, memtHealth: () => companion };
        const epochOpts = { includeClaims: tool === "query_entities" || health, includeCanon: true };
        const checkEpochs = (before: GateEpochs, after: GateEpochs): void => {
          if (after.purgeEpoch !== before.purgeEpoch) throw new ServeError("held", "canon unavailable during purge recovery");
          if (after.canonGeneration !== before.canonGeneration) throw new ServeError("held", "canon changed during request; retry");
          if (after.sourceEpoch !== before.sourceEpoch) throw new ServeError("error", "source authorization changed during serving");
          if (before.claimsEpoch !== null && after.claimsEpoch !== before.claimsEpoch) throw new ServeError("error", "memory changed during request; retry");
        };
        // One rate reservation and one final audit. Never rescan a vault
        // inside BEGIN IMMEDIATE. Even a commit that only seems to add an
        // audit might also contain an unversioned tombstone or a new binding.
        let prior: { before: GateEpochs; served: Served<T> } | undefined;
        for (let attempt=0;;attempt++) {
          if (bound) assertSettledRead(live.db);
          const snapshot = live.db.transaction(() => withTableSnapshot(live.db, () => {
            assertPublicationAuthority(ctx, live);
            const before = readGateEpochs(live.db, { ...epochOpts, captureToken: health || bound });
            const call = { ctx: read, at };
            if (prior === undefined) return { before, served: run(call) };
            checkEpochs(prior.before,before);
            if (!recheck) throw new ServeError("error", "missing health projection");
            live.requestCanon?.clear();
            return { before, served: recheck(call,prior.served) };
          })).deferred();
          const {before,served} = snapshot;
          if (bound) assertSettledRead(live.db);
          const publish = () => withTableSnapshot(live.db, () => {
            checkEpochs(before,readGateEpochs(live.db,epochOpts));
            assertPublicationAuthority(ctx, live);
            if ((health || bound) && !snapshotUnchanged(live.db, before)) {
              if (health) return null;
              validatePublication(live, tool, served);
            }
            return envelopeOf<T, C, V, Q>(live, tool, args, at, finishAudit, served, contract);
          });
          const commitSnapshotRead = () => withReadPublication(live.db, publish);
          // Skip even the lock attempt when already stale, except for
          // the final authorization check before a retryable refusal.
          if (!health || !recheck || attempt >= 2 || snapshotUnchanged(live.db,before)) {
            const result = live.principal.kind === "owner"
              ? withCommittedAuditChanges(live.db, commitSnapshotRead)
              : commitSnapshotRead();
            if (result !== null) return result;
          }
          if (!recheck || attempt >= 2) {
            throw changedDuringRead();
          }
          prior = snapshot;
        }
      } catch (error) {
        failed(live, tool, args, at, finishAudit, error);
      }
    }
    let served: Served<T>;
    let before: GateEpochs;
    try {
      before = readGateEpochs(live.db, {
        includeClaims: tool === "query_entities",
        includeCanon: isReadOnlyTool(tool),
        captureToken: (bound || live.principal.kind === "owner") && isReadOnlyTool(tool),
      });
      served = run({ ctx: live, at, ...(before.claimsEpoch === null ? {} : { claimsEpoch: before.claimsEpoch }) });
    } catch (error) {
      failed(live, tool, args, at, finishAudit, error);
    }
    return publishV1<T, C, V, Q>(ctx, entered, tool, args, at, served, contract, before, false);
  } finally {
    live.requestCanon?.clear();
  }
}

/**
 * The same gate for a tool whose work is asynchronous. The claim store is
 * async because a retrieval port may be bound to it, so the two write tools
 * come through here; nothing else about the order changes.
 */
export async function gateAsync<T, C extends ResponseContract = typeof ENVELOPE_SCHEMA, V = T | null, Q extends readonly unknown[] = readonly import("../contracts/scoped-tools").QuotedChunkV2[]>(
  ctx: ServeContext,
  tool: Tool,
  args: Record<string, unknown>,
  run: (call: ServeCall) => Promise<Served<T>>,
  contract: C = ENVELOPE_SCHEMA as C,
): Promise<ResponseEnvelope<T, C, V, Q>> {
  try {
    return await gatedAsync(ctx, tool, args, run, contract);
  } catch (error) {
    if (error instanceof ServeError || !isLedgerBusy(error)) throw error;
    throw ledgerBusyServeError(error);
  }
}

async function gatedAsync<T, C extends ResponseContract, V = T | null, Q extends readonly unknown[] = readonly import("../contracts/scoped-tools").QuotedChunkV2[]>(
  ctx: ServeContext,
  tool: Tool,
  args: Record<string, unknown>,
  run: (call: ServeCall) => Promise<Served<T>>,
  contract: C,
): Promise<ResponseEnvelope<T, C, V, Q>> {
  const at = new Date().toISOString();
  const entered = enter(ctx, tool, args, at);
  const { live, finishAudit, bound } = entered;
  try {
  if (contract === ENVELOPE_V2_SCHEMA) {
    try {
      const served = await run({ ctx: live, at });
      const commitAsyncV2 = () =>
        withReadPublication(live.db, () => withTableSnapshot(live.db, () => {
          assertPublicationAuthority(ctx, live);
          validatePublication(live, tool, served);
          return envelopeOf<T, C, V, Q>(live, tool, args, at, finishAudit, served, contract);
        }));
      return live.principal.kind === "owner" && isReadOnlyTool(tool)
        ? withCommittedAuditChanges(live.db, commitAsyncV2)
        : commitAsyncV2();
    } catch (error) {
      failed(live, tool, args, at, finishAudit, error);
    }
  }
  let served: Served<T>;
  let before: GateEpochs;
  try {
    before = readGateEpochs(live.db, {
      includeClaims: tool === "search" || tool === "context_packet",
      includeCanon: isReadOnlyTool(tool),
      captureToken: (bound || live.principal.kind === "owner") && isReadOnlyTool(tool),
    });
    served = await run({ ctx: live, at, ...(before.claimsEpoch === null ? {} : { claimsEpoch: before.claimsEpoch }) });
  } catch (error) {
    failed(live, tool, args, at, finishAudit, error);
  }
  return publishV1<T, C, V, Q>(ctx, entered, tool, args, at, served, contract, before, true);
  } finally {
    live.requestCanon?.clear();
  }
}
