import { journaledSegment } from "./extract-oversized";
import { inheritModelProducerIdentity, inheritModelProducerPlanning } from "../producer/fingerprint";
import { activeExtractReplay, activeExtractReplayEvent, ExtractReplayError } from "./extract-replay";
import type { LlmPort } from "../contracts/llm";
import type { ConsolidationConfig, ConsolidationRunReport } from "../contracts/consolidation";
import { pendingWorldCanonClaims, worldCanonPath, worldCanonTarget } from "../canon/world-materialization";
import { requireSourceTombstoneProposal, requiresSourceTombstoneBinding } from "../canon/source-tombstone";
import { restoreReturnedSources, returnedSourceArchives } from "../canon/source-restore";
import { inheritSourcePortBindings } from "../ledger/source-grants";
import { SelfOriginError, requireExternalEvents } from "../ledger/event-origin";
import { addDailyBudget, budgetDay, readDailyBudget, settleWriteReservations } from "./budget-ledger";
import { recoverCanonWritesOwned } from "../canon/recovery";
import { CanonRecoveryError, inspectCanonRecovery } from "../canon/write-intent";
import { tableExists } from "../ledger/schema";
import { ulid } from "../util/ulid";
import type { Database } from "bun:sqlite";
import { setImmediate as yieldToHost } from "node:timers/promises";
import { BudgetExhausted, resolveTarget, type BudgetTracker, type CanonIo, type TargetDecision } from "../canon";
import { applyCanonWriteOwned } from "../canon/apply";
import { CanonWriteError } from "../canon/errors";
import { requireCanonFiles, snapshotCanonIo, withCanonMutationAsync } from "../canon/io";
import { VaultMutationError, type VaultMutationScope } from "../vault/mutation-scope";
import { machineOriginPath } from "../canon/origin";
import type { Claim } from "../contracts/proposal";
import type { ClaimDraft, ProduceResult, ProducerDiagnostic, ProducerPort } from "../contracts/producer";
import type { DroppedDraftV2, ProduceResultV2, ProducerV2Port } from "../contracts/producer-v2";
import { formatProducerDiagnostic, readProducerDiagnostic } from "../producer/diagnostics";
import { invokeProducer, invokeProducerV2, type ValidatedProduceResult } from "../producer/result";
import type { WorldDraftInsert } from "../producer/world-drafts";
import { DEFAULT_EXTRACTION_CONFIG, type CanonQuarantineNotice, type ExtractionConfig, type RunModelReport, type RunOversizedReport } from "./types";
import {
  getClaim,
  prepareClaimInsert,
  retryRetrievalOps,
  listUnwrittenLiveClaims,
  reviveUncontestedSkipped,
  skipUnwrittenClaim,
  supersedePageRevisions,
  type ClaimsIo,
} from "../claims/store";
import {
  commitExtractCursor,
  extractDecisionCurrent,
  fileAndCompleteDurableExtractBatch,
  DurableExtractAuthorizationError,
  journalExtractBatch,
  mineLiveDrafts,
  producedClaimInput,
  readDurableExtractBatch,
  replayedPrefilterCounts,
  requeuePassedOverRecords,
  requireAtomicExtractReplay,
  type DurableExtractBatch,
  type MineResult,
  type RefusedExtractDraft,
} from "./extract";
import { isProducerV2, type ExtractionProducerPort } from "./extract-v2";
import { backoffRemaining, readRejections, recordRejection, writeRejections } from "./extract-rejections";
import { redactReceiptError } from "./receipts";
import { runWorldJobs } from "./world-jobs";
import { clearStuckPage, listQuarantinedPages, recordStuckPage, clearStuckClaim, recordStuckClaim } from "./write-quarantine";
import { reconcileCanonGraph } from "../canon/graph-maintenance";

const WRITE_PASS_LIMIT = 32;
const WRITE_PASS_SCAN = 256;
const LOCAL_EXTRACTION_STEP_LIMIT = 1_024;
export const STOP_REQUESTED = "serve:stop_requested";
export const SYSTEMIC_REJECTION = "model:systemic_rejection";
export const BUDGET_DAY = "model:budget_day";
const DAILY_CALLS = "model_calls_per_day";
const DAILY_OUTPUT_TOKENS = "model_output_tokens_per_day";
const SETTLE_WAIT_MS = 5_000;
const SETTLE_POLL_MS = 25;
const PAGE_GAP_MS = 2 * SETTLE_POLL_MS;
const NOT_SENT = { calls: 0, input_tokens: 0, output_tokens: 0 } as const;

export interface WritePassResult {
  readonly consolidation?: ConsolidationRunReport;
  readonly revived: number;
  readonly claims_extracted: number;
  readonly claims_written: number;
  readonly claims_written_extracted: number;
  readonly claims_deduped: number;
  readonly claims_superseded: number;
  readonly claims_skipped: Readonly<Record<string, number>>;
  readonly records_skipped: number;
  readonly records_prefiltered: Readonly<Record<string, number>>;
  readonly canon_writes: number;
  readonly canon_quarantined: readonly CanonQuarantineNotice[];
  readonly claims_rejected: Readonly<Record<string, number>>;
  readonly model: Omit<RunModelReport, "model_ref">;
  readonly oversized: RunOversizedReport;
  readonly stopped: string | null;
  readonly errors: readonly string[];
}

export interface WritePassOptions {
  readonly budget: BudgetTracker;
  readonly extraction?: ExtractionConfig;
  readonly consolidation?: ConsolidationConfig;
  readonly llm?: LlmPort;
  readonly stopRequested?: () => boolean;
  readonly run_id?: string;
  readonly model_ref?: string | null;
  readonly producer?: ExtractionProducerPort;
  readonly claims?: ClaimsIo;
  readonly now?: () => string;
}

type PassTally = {
  -readonly [K in Exclude<
    keyof WritePassResult,
    "claims_rejected" | "claims_skipped" | "model" | "oversized" | "errors" | "records_prefiltered" | "canon_quarantined" | "consolidation"
  >]: WritePassResult[K];
} & {
  consolidation?: ConsolidationRunReport;
  readonly oversized: { segments: number; skipped: number };
  readonly claims_skipped: Record<string, number>;
  readonly records_prefiltered: Record<string, number>;
  readonly errors: string[];
  readonly canon_quarantined: CanonQuarantineNotice[];
};

interface RequestOutcome {
  readonly answered: boolean;
  readonly diagnostic?: ProducerDiagnostic;
  readonly usage_unknown?: true;
}

interface ProduceMetrics {
  calls: number;
  input_tokens: number;
  output_tokens: number;
  unavailable: number;
  wall_ms: number;
  rejected: Record<string, number>;
  answered: number;
  redacted: Record<string, number>;
  rejection?: { consecutive: number; rule: string };
  budget_spent?: string;
  last?: RequestOutcome;
}

type ExtractionProduceResult = ProduceResult | ProduceResultV2;
type Held<T> = { readonly held: true; readonly value: T; readonly contended: boolean } | { readonly held: false; readonly stopped: "recovery:held" | "lock:busy" };
type Page = "wrote" | "failed" | "done";

interface QuarantineCache {
  handles: Set<string>;
  earliestExpiryMs: number;
}

interface WritePassScanCache {
  quarantine: QuarantineCache | null;
  typedExhaustedAtDataVersion: number | null;
  typedExhaustedCeilingHeld: boolean;
  legacySupersededAtDataVersion: number | null;
  legacyQueue: Claim[] | null;
  legacyQueueIndex: number;
  legacyQueueDataVersion: number | null;
}

interface ExtractionPass {
  readonly run_id: string;
  readonly io: CanonIo;
  readonly db: Database;
  readonly claims: ClaimsIo;
  readonly producer: ExtractionProducerPort;
  readonly observed: ExtractionProducerPort;
  readonly metrics: ProduceMetrics;
  readonly model_ref: string | null;
  readonly limits: ExtractionConfig;
  readonly clock: () => string;
  readonly stopRequested: () => boolean;
  readonly decline: (dropped: readonly DroppedDraftV2[]) => void;
  readonly refuse: (refused: readonly RefusedExtractDraft[]) => void;
}

interface StepOutcome {
  readonly next: "continue" | "stop";
  readonly extracted: number;
  readonly deduped: number;
  readonly superseded: number;
  readonly skipped: number;
  readonly requeued: number;
  readonly segments: number;
  readonly oversized_skipped: number;
  readonly prefiltered?: Readonly<Record<string, number>>;
  readonly local_progress_only?: true;
  readonly stopped: string | null;
  readonly errors: readonly string[];
}

const emptyTally = (): PassTally => ({
  revived: 0, claims_extracted: 0, claims_written: 0, claims_written_extracted: 0, claims_deduped: 0,
  claims_superseded: 0, claims_skipped: {}, records_skipped: 0, records_prefiltered: {}, canon_writes: 0,
  canon_quarantined: [], oversized: { segments: 0, skipped: 0 }, stopped: null, errors: [],
});

const emptyMetrics = (): ProduceMetrics => ({
  calls: 0, input_tokens: 0, output_tokens: 0, unavailable: 0, wall_ms: 0, rejected: {}, answered: 0, redacted: {},
});

const countRejection = (metrics: ProduceMetrics, reason: string): void => {
  metrics.rejected[reason] = (metrics.rejected[reason] ?? 0) + 1;
};

function observe(metrics: ProduceMetrics, validated: ValidatedProduceResult<ExtractionProduceResult>, wallMs: number, stopped: boolean): void {
  const { result } = validated;
  metrics.wall_ms += wallMs;
  metrics.calls += result.usage.calls;
  metrics.input_tokens += result.usage.input_tokens;
  metrics.output_tokens += result.usage.output_tokens;
  for (const [kind, redacted] of Object.entries(result.usage.redacted ?? {})) metrics.redacted[kind] = (metrics.redacted[kind] ?? 0) + redacted;
  if (stopped && result.status === "unavailable") return;
  const diagnostic = result.status === "ok" ? undefined : readProducerDiagnostic(result.diagnostic);
  metrics.last = {
    answered: result.status === "ok",
    ...(diagnostic === undefined ? {} : { diagnostic }),
    ...(validated.usage_known ? {} : { usage_unknown: true }),
  };
  if (result.status === "ok") {
    metrics.answered += 1;
    for (const dropped of result.dropped ?? []) countRejection(metrics, dropped.reason);
  } else if (result.status === "rejected") {
    countRejection(metrics, result.reason);
  } else {
    metrics.unavailable += 1;
  }
}

function observedProducer(
  producer: ExtractionProducerPort,
  metrics: ProduceMetrics,
  record: (result?: ExtractionProduceResult) => void,
  spent: () => string | null,
  stopped: () => boolean,
): ExtractionProducerPort {
  const runProduce = async <R extends ExtractionProduceResult>(invoke: () => Promise<ValidatedProduceResult<R>>): Promise<R> => {
    const held = spent();
    if (held !== null) {
      metrics.budget_spent = held;
      return { status: "unavailable", reason: "unavailable", usage: NOT_SENT } as R;
    }
    const started = performance.now();
    record();
    const validated = await invoke();
    observe(metrics, validated, Math.max(0, Math.round(performance.now() - started)), stopped());
    if (validated.usage_known) record(validated.result);
    return validated.result;
  };
  if (isProducerV2(producer)) {
    const observed: ProducerV2Port = {
      descriptor: producer.descriptor,
      model_ref: producer.model_ref,
      health: () => producer.health(),
      close: () => producer.close(),
      produce: (input) => runProduce(() => invokeProducerV2(producer, input)),
    };
    return inheritSourcePortBindings(producer, inheritModelProducerIdentity(producer, observed));
  }
  const observed: ProducerPort = {
    descriptor: producer.descriptor,
    health: () => producer.health(),
    close: () => producer.close(),
    produce: (input) => runProduce(() => invokeProducer(producer, input)),
  };
  return inheritSourcePortBindings(producer, inheritModelProducerPlanning(producer, observed));
}

function metricResult(metrics: ProduceMetrics): Pick<WritePassResult, "claims_rejected" | "model"> {
  const { last } = metrics;
  return {
    claims_rejected: metrics.rejected,
    model: {
      ...(last?.diagnostic === undefined ? {} : { diagnostic: last.diagnostic }),
      ...(metrics.rejection === undefined ? {} : { consecutive_rejections: metrics.rejection.consecutive, last_rejection_rule: metrics.rejection.rule }),
      ...(last?.usage_unknown === undefined ? {} : { usage_unknown: true }),
      ...(last === undefined ? {} : { answered: metrics.answered, last_request: last.answered ? ("answered" as const) : ("failed" as const) }),
      calls: metrics.calls,
      input_tokens: metrics.input_tokens,
      output_tokens: metrics.output_tokens,
      ...(Object.keys(metrics.redacted).length === 0 ? {} : { redacted: metrics.redacted }),
      unavailable: metrics.unavailable,
      wall_ms: metrics.wall_ms,
    },
  };
}

const producedCount = (result: ExtractionProduceResult): number =>
  result.status === "ok" ? ("claims" in result ? result.claims.length : result.response.claims.length) : 0;

const modelConfigured = (options: WritePassOptions): boolean =>
  typeof options.model_ref === "string" && options.model_ref.length > 0 && options.producer !== undefined && options.claims !== undefined;

const segregateLoopDecision = (decision: TargetDecision): TargetDecision =>
  decision.action === "create" ? { ...decision, rel_path: machineOriginPath(decision.rel_path) } : decision;

const passWriteLimit = (options: WritePassOptions): number =>
  Math.max(WRITE_PASS_LIMIT, options.budget.usage().canon_writes_per_run.limit);

const pauseBetweenPages = (contended: boolean): Promise<unknown> =>
  contended ? new Promise((resolve) => setTimeout(resolve, PAGE_GAP_MS)) : yieldToHost();

function freezeDefined<T extends object>(obj: T): Readonly<T> {
  return Object.freeze(Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined))) as Readonly<T>;
}

async function holdWriter<T>(
  io: CanonIo,
  work: (scope: VaultMutationScope, owned: CanonIo) => T | Promise<T>,
  waitMs = 0,
): Promise<Held<T>> {
  const deadline = performance.now() + waitMs;
  let contended = false;
  for (;;) {
    let entered = false;
    try {
      return await withCanonMutationAsync(io, async (scope, owned): Promise<Held<T>> => {
        entered = true;
        if (inspectCanonRecovery(owned.db).pending) {
          try { recoverCanonWritesOwned(scope, owned); }
          catch (error) { if (error instanceof CanonRecoveryError) return { held: false, stopped: "recovery:held" }; throw error; }
        }
        requireCanonFiles(scope, owned);
        return { held: true, value: await work(scope, owned), contended };
      });
    } catch (error) {
      if (!(error instanceof VaultMutationError) || error.code !== "writer_busy") throw error;
      if (entered || performance.now() >= deadline) return { held: false, stopped: "lock:busy" };
      contended = true;
      await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
    }
  }
}

async function withSettledReservations<T>(owned: CanonIo, fn: () => T | Promise<T>): Promise<T> {
  settleWriteReservations(owned.db, owned.vault_path);
  try {
    return await fn();
  } finally {
    settleWriteReservations(owned.db, owned.vault_path);
  }
}

export async function runWritePass(db: Database, vaultPath: string, options: WritePassOptions): Promise<WritePassResult> {
  return runWritePassPhase(db, vaultPath, options, "sync");
}

export async function runCanonWritePass(db: Database, vaultPath: string, options: WritePassOptions): Promise<WritePassResult> {
  return runWritePassPhase(db, vaultPath, options, "canon-only");
}

async function runWritePassPhase(
  db: Database,
  vaultPath: string,
  options: WritePassOptions,
  phase: "sync" | "canon-only",
): Promise<WritePassResult> {
  const { budget, extraction, consolidation, llm, stopRequested, run_id, model_ref, producer, claims, now } = options;
  const capturedClaims: ClaimsIo | undefined =
    claims === undefined
      ? undefined
      : freezeDefined({
          db: claims.db,
          retrieval: claims.retrieval,
          vault_path: claims.vault_path,
          now: claims.now,
          historical_source_write: claims.historical_source_write,
        }) as ClaimsIo;
  options = freezeDefined({
    budget, extraction, consolidation, llm, stopRequested, run_id, model_ref, producer, claims: capturedClaims, now,
  }) as WritePassOptions;
  if (options.claims !== undefined && options.claims.db !== db) throw new Error("claims ledger does not match write pass");
  if (phase === "canon-only" && !modelConfigured(options)) {
    throw new Error("canon-only requires a bound model producer and claims ledger");
  }
  requireAtomicExtractReplay(db);
  const replayPass =
    tableExists(db, "extract_replay_receipts") &&
    db.query("SELECT 1 FROM extract_oversized_records WHERE replay_operation_id IS NOT NULL LIMIT 1").get() !== null;
  const io = snapshotCanonIo({ db, vault_path: vaultPath, ...(options.now === undefined ? {} : { now: options.now }) });
  const tally = emptyTally();
  const metrics = emptyMetrics();
  const result = (): WritePassResult => ({
    ...tally,
    claims_skipped: { ...tally.claims_skipped },
    oversized: { ...tally.oversized },
    records_prefiltered: { ...tally.records_prefiltered },
    ...metricResult(metrics),
  });

  const opened = await holdWriter(io, (_scope, owned) => { tally.revived = reviveUncontestedSkipped(owned.db); });
  if (!opened.held) { tally.stopped = opened.stopped; return result(); }
  if (phase === "sync") {
    if (options.producer !== undefined && options.claims !== undefined) {
      await runExtraction(io, options, options.producer, options.claims, metrics, tally);
      if (tally.stopped === STOP_REQUESTED || tally.stopped === "recovery:held" || tally.stopped === "lock:busy") return result();
    }
    if (!replayPass) {
      const jobs = await runWorldJobs({
        db, vaultPath,
        now: options.now ?? (() => new Date().toISOString()),
        stopRequested: options.stopRequested ?? (() => false),
        modelConfigured: modelConfigured(options),
        ...(options.llm === undefined ? {} : { llm: options.llm }),
        ...(options.consolidation === undefined ? {} : { consolidation: options.consolidation }),
      });
      if (jobs.consolidation !== undefined) tally.consolidation = jobs.consolidation;
      tally.errors.push(...jobs.errors);
      if (jobs.stopped) { tally.stopped = jobs.reason ?? STOP_REQUESTED; return result(); }
    }
  }
  if (!modelConfigured(options)) return result();
  const errorsBeforeRestore = tally.errors.length;
  const stoppedBeforeRestore = tally.stopped;
  await restoreSourcePages(io, options, tally);
  if (tally.stopped !== stoppedBeforeRestore || tally.errors.length > errorsBeforeRestore) return result();
  await writeCanon(io, options, tally);
  return result();
}

async function restoreSourcePages(io: CanonIo, options: WritePassOptions, tally: PassTally): Promise<void> {
  const limit = passWriteLimit(options);
  const attempts = returnedSourceArchives(io.db, Math.max(WRITE_PASS_SCAN, limit)).length;
  const errorsBefore = tally.errors.length;
  const stoppedBefore = tally.stopped;
  for (let attempt = 0; attempt < attempts && tally.canon_writes < limit; attempt++) {
    if (options.stopRequested?.() === true) { tally.stopped = STOP_REQUESTED; return; }
    const step = await holdWriter(
      io,
      (scope, owned) =>
        withSettledReservations(owned, async () => {
          try {
            const outcome = await restoreReturnedSources(scope, owned, 1, options.budget, 1);
            tally.canon_writes += outcome.restored;
            if (outcome.stopped !== undefined) tally.stopped = outcome.stopped;
            return outcome.restored + outcome.kept;
          } catch (error) {
            tally.errors.push(redactReceiptError(error));
            return 0;
          }
        }),
      SETTLE_WAIT_MS,
    );
    if (!step.held) { tally.stopped = step.stopped; return; }
    if (tally.stopped !== stoppedBefore || tally.errors.length > errorsBefore || step.value === 0) return;
    if (inspectCanonRecovery(io.db).pending) { tally.stopped = "recovery:held"; return; }
    if (attempt + 1 < attempts && tally.canon_writes < limit) await pauseBetweenPages(step.contended);
  }
}

function loadQuarantineCache(db: Database, now: string): QuarantineCache {
  const handles = new Set<string>();
  let earliestExpiryMs = Number.POSITIVE_INFINITY;
  for (const row of listQuarantinedPages(db, now)) {
    handles.add(row.handle);
    const untilMs = Date.parse(row.until);
    if (Number.isFinite(untilMs) && untilMs < earliestExpiryMs) earliestExpiryMs = untilMs;
  }
  return { handles, earliestExpiryMs };
}

const currentDataVersion = (db: Database): number =>
  db.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version ?? -1;

async function writeCanon(io: CanonIo, options: WritePassOptions, tally: PassTally): Promise<void> {
  const limit = passWriteLimit(options);
  const now = options.now ?? (() => new Date().toISOString());
  const attempted = new Set<string>();
  const capacity = { ceilingHeld: false };
  const scanCache: WritePassScanCache = {
    quarantine: null, typedExhaustedAtDataVersion: null, typedExhaustedCeilingHeld: false,
    legacySupersededAtDataVersion: null, legacyQueue: null, legacyQueueIndex: 0, legacyQueueDataVersion: null,
  };
  for (let attempts = 0; attempts < limit && tally.canon_writes < limit; attempts++) {
    if (options.stopRequested?.() === true) { tally.stopped = STOP_REQUESTED; return; }
    reconcileCanonGraph(io.db, io.vault_path);
    const step = await holdWriter(
      io,
      (scope, owned) =>
        withSettledReservations(owned, () => {
          const currentNow = now();
          const nowMs = Date.parse(currentNow);
          const dv = currentDataVersion(owned.db);
          if (scanCache.quarantine === null || (Number.isFinite(nowMs) && nowMs >= scanCache.quarantine.earliestExpiryMs)) {
            scanCache.quarantine = loadQuarantineCache(owned.db, currentNow);
          }
          return writeNextPage(scope, owned, options.budget, tally, attempted, currentNow, capacity, scanCache, dv);
        }),
      SETTLE_WAIT_MS,
    );
    if (!step.held) { tally.stopped = step.stopped; return; }
    if (step.value === "done") return;
    if (inspectCanonRecovery(io.db).pending) { tally.stopped = "recovery:held"; return; }
    if (attempts + 1 < limit && tally.canon_writes < limit) await pauseBetweenPages(step.contended);
  }
}

function writeNextPage(
  scope: VaultMutationScope,
  io: CanonIo,
  budget: BudgetTracker,
  tally: PassTally,
  attempted: Set<string>,
  now: string,
  capacity: { ceilingHeld: boolean },
  scanCache: WritePassScanCache,
  dataVersion: number,
): Page {
  const { db } = io;
  const quarantineCache = scanCache.quarantine!;
  const holdNewPages = (error: unknown): boolean => {
    if (!(error instanceof CanonWriteError) || error.code !== "canon_ceiling") return false;
    if (!capacity.ceilingHeld) tally.errors.push(redactReceiptError(error));
    capacity.ceilingHeld = true;
    return true;
  };
  const skipTyped = scanCache.typedExhaustedAtDataVersion === dataVersion && scanCache.typedExhaustedCeilingHeld === capacity.ceilingHeld;
  const excluded =
    quarantineCache.handles.size === 0
      ? attempted
      : attempted.size === 0
        ? quarantineCache.handles
        : new Set([...attempted, ...quarantineCache.handles]);
  const typed = skipTyped ? undefined : pendingWorldCanonClaims(db, 1, excluded, capacity.ceilingHeld)[0];
  if (typed !== undefined) {
    const { handle, claims: typedClaims } = typed;
    attempted.add(handle);
    const path = worldCanonPath(handle);
    const receiptBoundary = lastReceiptRow(db);
    const before = occupyingWriteIds(db, receiptBoundary);
    try {
      const receipt = applyCanonWriteOwned(scope, io, typedClaims, worldCanonTarget(db, typedClaims[0]!.claim_id), { writer: "loop", budget });
      tally.canon_writes += 1;
      tally.claims_written += receipt.claim_ids.length;
      tally.claims_written_extracted += typedClaims.filter((c) => c.producer === "model" && receipt.claim_ids.includes(c.claim_id)).length;
      clearStuckPage(db, handle);
      quarantineCache.handles.delete(handle);
      return "wrote";
    } catch (error) {
      if (error instanceof BudgetExhausted) { tally.stopped = error.stopped; return "done"; }
      tally.canon_writes += newOccupyingWrites(before, occupyingWriteIds(db, receiptBoundary));
      if (holdNewPages(error)) return "failed";
      const reason = redactReceiptError(error);
      tally.errors.push(`${reason} (page ${handle} at ${path})`);
      if (!(error instanceof CanonRecoveryError)) {
        const held = recordStuckPage(db, { handle, path, reason }, now);
        if (held !== null) {
          quarantineCache.handles.add(handle);
          const untilMs = Date.parse(held.until);
          if (Number.isFinite(untilMs) && untilMs < quarantineCache.earliestExpiryMs) quarantineCache.earliestExpiryMs = untilMs;
          tally.canon_quarantined.push({ handle, path, attempts: held.attempts, until: held.until });
          tally.errors.push(`typed page ${handle} at ${path} set aside until ${held.until} after ${held.attempts} failed passes`);
        }
      }
      return "failed";
    }
  }
  scanCache.typedExhaustedAtDataVersion = dataVersion;
  scanCache.typedExhaustedCeilingHeld = capacity.ceilingHeld;

  const retry = { excluded: [...attempted], now };
  if (scanCache.legacySupersededAtDataVersion !== dataVersion) {
    db.transaction(() => {
      for (const claim of listUnwrittenLiveClaims(db, WRITE_PASS_SCAN, false, retry).reverse()) {
        supersedePageRevisions(db, claim.claim_id, claim.created_at);
      }
    })();
    scanCache.legacySupersededAtDataVersion = dataVersion;
    scanCache.legacyQueue = null;
    scanCache.legacyQueueIndex = 0;
  }
  if (scanCache.legacyQueue === null || scanCache.legacyQueueDataVersion !== dataVersion || scanCache.legacyQueueIndex >= scanCache.legacyQueue.length) {
    scanCache.legacyQueue = listUnwrittenLiveClaims(db, WRITE_PASS_SCAN, true, retry);
    scanCache.legacyQueueIndex = 0;
    scanCache.legacyQueueDataVersion = dataVersion;
  }
  while (scanCache.legacyQueueIndex < scanCache.legacyQueue.length) {
    const queued = scanCache.legacyQueue[scanCache.legacyQueueIndex++]!;
    if (attempted.has(queued.claim_id)) continue;
    const claim = getClaim(db, queued.claim_id);
    if (claim === null || claim.status !== "live" || claim.receipt_id !== null) continue;
    attempted.add(claim.claim_id);
    try {
      if (requiresSourceTombstoneBinding(db, claim)) requireSourceTombstoneProposal(db, claim, io);
      else requireExternalEvents(db, claim.provenance);
      const decision = segregateLoopDecision(resolveTarget(io, claim));
      if (decision.action === "skip" || (capacity.ceilingHeld && decision.action === "create")) continue;
      const receiptBoundary = lastReceiptRow(db);
      const before = occupyingWriteIds(db, receiptBoundary);
      try {
        applyCanonWriteOwned(scope, io, claim, decision, { writer: "loop", budget });
        tally.canon_writes += 1;
        tally.claims_written += 1;
        if (claim.producer === "model") tally.claims_written_extracted += 1;
        clearStuckClaim(db, claim.claim_id);
        return "wrote";
      } catch (error) {
        if (!(error instanceof BudgetExhausted)) {
          const committed = newOccupyingWrites(before, occupyingWriteIds(db, receiptBoundary));
          tally.canon_writes += committed;
          tally.claims_written += committed;
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof SelfOriginError || holdNewPages(error)) continue;
      if (error instanceof CanonWriteError && error.code === "page_exists") {
        if (skipUnwrittenClaim(db, claim.claim_id, io.now?.() ?? new Date().toISOString())) {
          tally.claims_skipped["page_exists"] = (tally.claims_skipped["page_exists"] ?? 0) + 1;
        }
        continue;
      }
      if (error instanceof BudgetExhausted) { tally.stopped = error.stopped; return "done"; }
      tally.errors.push(redactReceiptError(error));
      if (!(error instanceof CanonRecoveryError)) {
        const held = recordStuckClaim(db, claim.claim_id, error instanceof CanonWriteError ? error.code : "canon_write_failed", now);
        if (held !== null) tally.errors.push(`legacy claim set aside until ${held.until} after ${held.attempts} failed passes; see doctor`);
      }
      return "failed";
    }
  }
  return "done";
}

function lastReceiptRow(db: Database): number {
  if (!tableExists(db, "canon_receipts")) return 0;
  return db.query<{ row_id: number | null }, []>("SELECT max(rowid) AS row_id FROM canon_receipts").get()?.row_id ?? 0;
}

/** New SQLite receipts, live reservations, and pending intents (never historical IDs or the JSONL log). */
function occupyingWriteIds(db: Database, afterReceiptRow: number): Set<string> {
  const ids = new Set<string>();
  const queries: readonly [string, string, (string | number)[]][] = [
    ["canon_receipts", "SELECT receipt_id FROM canon_receipts WHERE rowid > ? AND writer = 'loop'", [afterReceiptRow]],
    ["canon_write_reservations", "SELECT receipt_id FROM canon_write_reservations", []],
    ["canon_write_intents", "SELECT receipt_id FROM canon_write_intents", []],
  ];
  for (const [table, sql, params] of queries) {
    if (!tableExists(db, table)) continue;
    for (const row of db.query<{ receipt_id: string }, (string | number)[]>(sql).all(...params)) ids.add(row.receipt_id);
  }
  return ids;
}

function newOccupyingWrites(before: Set<string>, after: Set<string>): number {
  let added = 0;
  for (const id of after) if (!before.has(id)) added += 1;
  return added;
}

const systemicNotice = (consecutive: number, rule: string, until: string): string =>
  `model refused ${consecutive} requests in a row (${rule}); backing off until ${until}`;

const refusalLines = (refused: readonly RefusedExtractDraft[]): string[] => [
  ...new Set(
    refused.map((draft) =>
      draft.reason === "support_admission_conflict"
        ? `claim refused: support ${draft.support_key.slice(0, 16)} conflicts with immutable admission (${draft.fields.join(",")})`
        : `claims refused: subject ${draft.subject_id.slice(0, 16)} is classified twice in one decision`,
    ),
  ),
];

const settled = (next: StepOutcome["next"], fields: Partial<Omit<StepOutcome, "next">> = {}): StepOutcome => ({
  next, extracted: 0, deduped: 0, superseded: 0, skipped: 0, requeued: 0, segments: 0, oversized_skipped: 0, stopped: null, errors: [], ...fields,
});

function modelStop(reason: string, diagnostic: ProducerDiagnostic | undefined): string {
  return diagnostic?.stage === "transport" && diagnostic.rule === "http" && diagnostic.http_status === 429
    ? "model:rate_limited"
    : `model:${reason}`;
}

async function runExtraction(
  io: CanonIo,
  options: WritePassOptions,
  producer: ExtractionProducerPort,
  claims: ClaimsIo,
  metrics: ProduceMetrics,
  tally: PassTally,
): Promise<void> {
  const { db } = io;
  const runId = options.run_id ?? ulid();
  const clock = options.now ?? (() => new Date().toISOString());
  const limits = options.extraction ?? DEFAULT_EXTRACTION_CONFIG;
  let produced = 0;
  const recordUsage = (report: ReturnType<typeof metricResult>): void => {
    db.query(
      "INSERT INTO extract_usage(run_id,model_ref,metrics,created_at,holder_pid) VALUES (?,?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET metrics=excluded.metrics",
    ).run(runId, options.model_ref ?? null, JSON.stringify({ ...report, claims_extracted: produced }), new Date().toISOString(), process.pid);
  };
  const spent = (): string | null => {
    const day = budgetDay(clock());
    if (readDailyBudget(db, day, DAILY_CALLS) >= limits.max_calls_per_day) {
      return `max_calls_per_day=${limits.max_calls_per_day} is spent for ${day}`;
    }
    if (readDailyBudget(db, day, DAILY_OUTPUT_TOKENS) >= limits.max_output_tokens_per_day) {
      return `max_output_tokens_per_day=${limits.max_output_tokens_per_day} is spent for ${day}`;
    }
    return null;
  };
  const observed = observedProducer(
    producer,
    metrics,
    (result) => {
      if (result === undefined) {
        addDailyBudget(db, budgetDay(clock()), DAILY_CALLS, 1);
      } else {
        produced += producedCount(result);
        const extraCalls = Number.isSafeInteger(result.usage.calls) ? Math.max(0, result.usage.calls - 1) : 0;
        if (extraCalls > 0) addDailyBudget(db, budgetDay(clock()), DAILY_CALLS, extraCalls);
        const billed = result.usage.output_tokens;
        addDailyBudget(db, budgetDay(clock()), DAILY_OUTPUT_TOKENS, Number.isSafeInteger(billed) && billed > 0 ? billed : 0);
        if (result.status === "ok") { writeRejections(db, null); delete metrics.rejection; }
      }
      recordUsage(
        result === undefined
          ? metricResult({ ...metrics, calls: metrics.calls + 1, last: { answered: false, usage_unknown: true } })
          : metricResult(metrics),
      );
    },
    spent,
    () => options.stopRequested?.() === true,
  );
  const recordDropped = (items: readonly { readonly reason: string }[], adjustProduced: boolean): void => {
    if (items.length === 0) return;
    for (const item of items) countRejection(metrics, item.reason);
    if (adjustProduced) produced -= items.length;
    recordUsage(metricResult(metrics));
  };
  const pass: ExtractionPass = {
    run_id: runId, io, db, claims, producer, observed, metrics,
    stopRequested: () => options.stopRequested?.() === true,
    model_ref: options.model_ref ?? null, limits, clock,
    decline: (dropped) => recordDropped(dropped, true),
    refuse: (refused) => recordDropped(refused, false),
  };
  const started = Date.parse(clock());
  const history = readRejections(db, clock());
  if (history !== null) metrics.rejection = { consecutive: history.consecutive, rule: history.rule };
  const waiting = backoffRemaining(history, clock());
  if (history !== null && waiting !== null) {
    tally.stopped = SYSTEMIC_REJECTION;
    tally.errors.push(systemicNotice(history.consecutive, history.rule, waiting));
    return;
  }
  for (let taken = 0, steps = 0, localSteps = 0; taken < pass.limits.max_calls_per_pass && localSteps < LOCAL_EXTRACTION_STEP_LIMIT; steps++) {
    if (steps > 0) await yieldToHost();
    if (options.stopRequested?.() === true) { tally.stopped = STOP_REQUESTED; return; }
    if (steps > 0 && Date.parse(clock()) - started >= pass.limits.max_pass_seconds * 1_000) return;
    const requested = metrics.calls;
    let outcome: StepOutcome;
    try {
      outcome = await extractionStep(pass);
    } catch (error) {
      if (error instanceof ExtractReplayError) { tally.stopped = `extract:${error.code}`; return; }
      if (!(error instanceof DurableExtractAuthorizationError)) throw error;
      tally.stopped = `source:${error.code}`;
      return;
    }
    tally.claims_extracted += outcome.extracted;
    tally.claims_deduped += outcome.deduped;
    tally.claims_superseded += outcome.superseded;
    tally.records_skipped = Math.max(0, tally.records_skipped + outcome.skipped - outcome.requeued);
    tally.oversized.segments += outcome.segments;
    tally.oversized.skipped += outcome.oversized_skipped;
    for (const [reason, records] of Object.entries(outcome.prefiltered ?? {})) {
      tally.records_prefiltered[reason] = (tally.records_prefiltered[reason] ?? 0) + records;
    }
    tally.errors.push(...outcome.errors);
    tally.stopped = outcome.stopped;
    if (metrics.calls > 0 && metrics.last?.usage_unknown !== true) recordUsage(metricResult(metrics));
    if (outcome.next === "stop") return;
    if (metrics.calls > requested || outcome.local_progress_only !== true) taken++;
    else localSteps++;
  }
}

async function extractionStep(pass: ExtractionPass): Promise<StepOutcome> {
  const { io, db, claims, producer, observed, metrics, model_ref, limits, clock } = pass;
  const replay = await holdWriter(io, async () => {
    const pending = readDurableExtractBatch(db, producer);
    if (pending === null) return null;
    const replayEvent = activeExtractReplayEvent(db, producer);
    if (replayEvent !== null && (pending.model_inputs.length !== 1 || pending.model_inputs[0]?.event_id !== replayEvent)) {
      throw new ExtractReplayError("unsettled_work");
    }
    const approvedReplay = pending.model_inputs.length === 1 ? activeExtractReplay(db, pending.model_inputs[0]!.event_id, producer) : null;
    const replayEnd = approvedReplay !== null && journaledSegment(db, pending.model_inputs.map((input) => input.event_id))?.end === approvedReplay.end_utf16;
    const filed = await fileProducedDrafts(claims, pending, producer, pass);
    if (filed === null) return settled("stop", { errors: ["extract cursor changed before durable batch commit"] });
    const prefiltered = replayedPrefilterCounts(db, pending, producer);
    return settled(replayEnd ? "stop" : "continue", {
      ...(replayEnd ? { stopped: "extract:replay_complete" } : {}),
      deduped: filed.deduped,
      superseded: filed.superseded,
      errors: refusalLines(filed.refused),
      ...(prefiltered === undefined ? {} : { prefiltered }),
    });
  });
  if (!replay.held) return settled("stop", { stopped: replay.stopped });
  if (replay.value !== null) return replay.value;

  const sent = metrics.calls;
  const earlier = metrics.last;
  const history = readRejections(db, clock());
  const request = history?.narrow == null ? limits : { ...limits, records_per_request: 1 };
  const mined = isProducerV2(observed) ? await mineLiveDrafts(db, observed, request) : await mineLiveDrafts(db, observed, request);
  const fresh = metrics.last === earlier ? undefined : metrics.last?.diagnostic;
  const diagnostic = fresh === undefined ? [] : [formatProducerDiagnostic(fresh)];

  switch (mined.mined.status) {
    case "unavailable":
      if (pass.stopRequested()) return settled("stop", { stopped: STOP_REQUESTED });
      if (metrics.budget_spent !== undefined) return settled("stop", { stopped: BUDGET_DAY, errors: [`model budget: ${metrics.budget_spent}`] });
      return settled("stop", { stopped: modelStop(mined.mined.reason, fresh), errors: diagnostic });
    case "rejected": {
      const errors = [mined.mined.reason, ...diagnostic];
      const head = mined.model_inputs?.[0]?.event_id;
      if (mined.mined.reason === "budget_exhausted" || metrics.calls === sent || head === undefined) return settled("stop", { errors });
      const rule = fresh !== undefined && "rule" in fresh ? String(fresh.rule) : mined.mined.reason;
      const refused = recordRejection(history, { head, rule, single: mined.model_inputs?.length === 1 }, clock());
      metrics.rejection = { consecutive: refused.state.consecutive, rule };
      if (mined.replay !== undefined) {
        writeRejections(db, { ...refused.state, passed_over: history?.passed_over ?? [] });
        return settled("stop", { stopped: "extract:replay_rejected", errors });
      }
      if (refused.action.kind === "narrow") {
        writeRejections(db, refused.state);
        return settled(history?.narrow === head ? "stop" : "continue", { errors });
      }
      if (refused.action.kind === "trip") {
        const requeue = refused.action.requeue;
        const held = await holdWriter(io, () =>
          db.transaction(() => {
            const requeued = requeuePassedOverRecords(db, requeue);
            writeRejections(db, refused.state);
            return requeued;
          }).immediate(),
        );
        if (!held.held) return settled("stop", { stopped: held.stopped, errors });
        return settled("stop", { stopped: SYSTEMIC_REJECTION, requeued: held.value, errors: [...errors, systemicNotice(refused.state.consecutive, rule, refused.state.backoff_until!)] });
      }
      const { segment, ...whole } = mined;
      const twice = { ...whole, mined: { status: "skipped" as const, reason: "rejected on its own twice" } };
      const outcome = await advance(pass, segment === undefined ? twice : { ...twice, skipped: { event_id: segment.event_id, chars: segment.chars, done: segment.start } }, errors);
      if (outcome.next !== "continue") return outcome;
      writeRejections(db, segment === undefined ? refused.state : { ...refused.state, passed_over: refused.state.passed_over.filter((id) => id !== head) });
      if (!refused.action.pause) return outcome;
      return { ...outcome, next: "stop", stopped: SYSTEMIC_REJECTION, errors: [...outcome.errors, systemicNotice(refused.state.consecutive, rule, refused.state.backoff_until!)] };
    }
    case "skipped":
    case "deferred":
      return advance(pass, mined);
    case "empty":
      return mined.cursor === null ? settled("stop") : advance(pass, mined);
    case "ok":
      return settle(pass, mined, async () => {
        const journal = journalExtractBatch(db, mined, model_ref, producer);
        pass.decline(journal.dropped);
        const extracted = mined.mined.status === "ok" ? mined.mined.count - journal.dropped.length : 0;
        if (!journal.journaled) return advanceHeld(pass, { ...mined, mined: { status: "empty" } });
        const durable = readDurableExtractBatch(db, producer);
        if (durable === null) throw new Error("durable extraction decision is missing");
        const filed = await fileProducedDrafts(claims, durable, producer, pass);
        return filed === null
          ? settled("stop", { errors: ["extract cursor changed before commit"] })
          : settled("continue", {
              extracted,
              deduped: filed.deduped + journal.repeated,
              superseded: filed.superseded,
              errors: refusalLines(filed.refused),
              segments: mined.segment === undefined ? 0 : 1,
              ...(mined.prefiltered === undefined ? {} : { prefiltered: mined.prefiltered }),
            });
      });
  }
}

const advance = (pass: ExtractionPass, mined: MineResult, errors: readonly string[] = []): Promise<StepOutcome> =>
  settle(pass, mined, () => advanceHeld(pass, mined, errors));

function advanceHeld(pass: ExtractionPass, mined: MineResult, errors: readonly string[] = []): StepOutcome {
  if (!commitExtractCursor(pass.db, mined, pass.run_id, pass.producer)) {
    return settled("stop", { errors: [...errors, "extract cursor changed before commit"] });
  }
  const prefiltered = mined.prefiltered === undefined ? {} : { prefiltered: mined.prefiltered };
  if (mined.skipped !== undefined) return settled("continue", { oversized_skipped: 1, errors, ...prefiltered });
  if (mined.mined.status === "skipped") {
    return settled("continue", { skipped: 1, errors: [...errors, `record skipped: ${mined.mined.reason}`], ...prefiltered });
  }
  const noModelWork = mined.mined.status === "empty" || (mined.mined.status === "deferred" && mined.mined.count === 0);
  const prefilterOnly = noModelWork && mined.prefiltered !== undefined && (mined.mode === "deferred" || (mined.model_inputs?.length ?? 0) === 0);
  const deniedFrontier =
    mined.mined.status === "deferred" && mined.mode === "frontier" && (mined.input_ids?.length ?? 0) > 0 && (mined.model_inputs?.length ?? 0) === 0;
  return settled("continue", {
    segments: mined.segment === undefined ? 0 : 1,
    errors,
    ...prefiltered,
    ...(prefilterOnly || deniedFrontier ? { local_progress_only: true } : {}),
  });
}

async function settle(pass: ExtractionPass, mined: MineResult, file: () => StepOutcome | Promise<StepOutcome>): Promise<StepOutcome> {
  const held = await holdWriter(
    pass.io,
    () => (extractDecisionCurrent(pass.db, mined) ? file() : settled("stop", { errors: ["extraction inputs changed during the request"] })),
    SETTLE_WAIT_MS,
  );
  if (!held.held) return settled("stop", { stopped: held.stopped });
  if (mined.replay !== undefined && mined.segment?.end === mined.replay.end_utf16 && held.value.next === "continue") {
    return { ...held.value, next: "stop", stopped: "extract:replay_complete" };
  }
  return held.value;
}

async function fileProducedDrafts(
  io: ClaimsIo,
  batch: DurableExtractBatch,
  producer: ExtractionProducerPort,
  pass: Pick<ExtractionPass, "run_id" | "refuse">,
): Promise<{ deduped: number; superseded: number; refused: readonly RefusedExtractDraft[] } | null> {
  const prepared = [];
  for (const draft of batch.filing_drafts) {
    prepared.push(
      await prepareClaimInsert(
        io,
        batch.filing_version === 2 ? (draft as WorldDraftInsert) : producedClaimInput(io.db, draft as ClaimDraft, "model", batch.model_ref),
      ),
    );
  }
  const filed = fileAndCompleteDurableExtractBatch(io.db, batch, producer, prepared, pass.run_id, pass.refuse);
  if (filed === null) return null;
  let deduped = 0;
  let superseded = 0;
  for (const result of filed.results) {
    if (result.outcome === "stored") superseded += result.superseded.length;
    else if (result.outcome === "duplicate") deduped += 1;
  }
  await retryRetrievalOps(io);
  return { deduped, superseded, refused: filed.refused };
}
