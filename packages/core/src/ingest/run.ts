import { parseScanCoverage, type PassCoverage, type ScanCoverage } from "../contracts/source-coverage";
import { sourceCaptureAdmission, type SourceAdmission } from "../ledger/source-grants";
import type { Database } from "bun:sqlite";
import { setImmediate as yieldToHost } from "node:timers/promises";
import type { Connector, CursorStoreDelta, Manifest, SyncBatch } from "../contracts/connector";
import {
  EVENT_LIMITS,
  validateEventInput,
  type CaptureEventInput,
} from "../contracts/event";
import {
  CONNECTOR_OPERATION_DEADLINE_MS,
  MAX_CURSOR_STORE_BYTES,
  MAX_CURSOR_STORE_ENTRIES,
  MAX_CURSOR_STORE_KEY_BYTES,
  MAX_SYNC_BATCH_BYTES,
  MAX_SYNC_BATCH_EVENTS,
} from "../contracts/connector";
import { KizukiError } from "../contracts/errors";
import {
  assertCursorSize,
  checkpointModeCursor,
  getCheckpoint,
  hasSuccessfulSyncRun,
  LedgerError,
  type Checkpoint,
  type ConnectionRun,
  requireActiveConnection,
  type ConnectionRunStatus,
} from "../ledger/connections";
import { isLedgerBusy, runImmediate } from "../ledger/busy";
import {
  applyCursorStore,
  cursorStoreDeltaError,
  cursorStoreOverflow,
  readCursorStore,
} from "../ledger/cursor-store";
import { LedgerStoreError } from "../ledger/errors";
import {
  acceptInBatch,
  createAcceptBatchContext,
  type AcceptBatchContext,
} from "../ledger/ledger";
import { resolveSensitivity } from "../sensitivity/resolve";
import { getConnectorSensitivity } from "../sensitivity/store";
import { cascadeTombstone, produceForEvent } from "../staging/producers";
import type { ProducerGrants } from "../staging/producers";
import { fileProposal, StagingError } from "../staging/proposals";
import type { SourceTombstoneContext } from "../canon/source-tombstone";
import { DeadlineError, withDeadline } from "../util/deadline";
import { ulid } from "../util/ulid";
import { cloneExactJson } from "../util/validate";

/**
 * What the manifest of the connector a batch came from grants that source.
 * The host reads it from the connector it enrolled, never from an event, so
 * captured metadata cannot ask for an authority its own source was not given.
 */
export function sourceGrants(manifest: Manifest): ProducerGrants {
  return { page_candidates: manifest.capabilities.page_candidates === true };
}

export interface RunResult {
  coverage?: PassCoverage;
  /** Set only by a call that stopped on a slice limit or a stop request while the connector still had more to read. */
  has_more?: true;
  stored: number;
  duplicates: number;
  /**
   * Records refused because an earlier purge removed them and the owner has not
   * lifted it. A refusal advances the cursor: it is reported, not retried, and
   * it is not persisted with the run.
   */
  suppressed?: number;
  errors: string[];
  proposals_created: number;
  withdrawn: number;
  retractions_filed: number;
  cursor: string | null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function emptyResult(cursor: string | null): RunResult {
  return {
    stored: 0,
    duplicates: 0,
    errors: [],
    proposals_created: 0,
    withdrawn: 0,
    retractions_filed: 0,
    cursor,
  };
}

type EventResult = Omit<RunResult, "cursor">;

/** Upper bounds per write transaction when a pacer is active so a waiting daemon is never starved. */
const PACED_CHUNK_MAX_EVENTS = 128;
const PACED_CHUNK_MAX_MS = 100;

function processEventBody(
  db: Database,
  input: unknown,
  grants: ProducerGrants,
  batchCtx: AcceptBatchContext,
  source?: SourceAdmission,
  context?: SourceTombstoneContext,
  prevalidated = false,
): EventResult {
  const result: EventResult = {
    stored: 0,
    duplicates: 0,
    errors: [],
    proposals_created: 0,
    withdrawn: 0,
    retractions_filed: 0,
  };
  const accepted = acceptInBatch(db, input, batchCtx, {
    ...(source === undefined ? {} : { source }),
    prevalidated,
  });
  if (accepted.status === "error") {
    switch (accepted.kind) {
      case "infrastructure":
        throw new LedgerStoreError("infrastructure", accepted.error);
      case "validation":
        result.errors.push(accepted.error);
        return result;
      default: {
        const _exhaustive: never = accepted.kind;
        throw new LedgerStoreError("infrastructure", String(_exhaustive));
      }
    }
  }
  if (accepted.status === "duplicate") {
    result.duplicates = 1;
    return result;
  }
  if (accepted.status === "suppressed") {
    result.suppressed = 1;
    return result;
  }

  result.stored = 1;
  if (accepted.event.deleted) {
    const cascade = cascadeTombstone(db, accepted.event, context);
    result.withdrawn = cascade.withdrawn.length;
    result.retractions_filed = cascade.retractions_filed.length;
    return result;
  }
  const produced = produceForEvent(accepted.event, grants);
  if (produced.status !== "ok") return result;
  for (const proposal of produced.proposals) {
    // Acceptance and extraction are separate steps. A proposal the
    // staging contract refuses is this event's error and not grounds to
    // unwrite the raw row the ledger already accepted: rolling that back
    // would drop the text from the estate outright rather than leave it
    // unextracted.
    // fileProposal validates before it writes and files under its own
    // savepoint, so nothing half staged survives the refusal.
    try {
      if (fileProposal(db, proposal).outcome === "stored") {
        result.proposals_created += 1;
      }
    } catch (error) {
      if (!(error instanceof StagingError)) throw error;
      result.errors.push(error.message);
    }
  }
  return result;
}

const HAS_MORE_ERROR = "sync batch has_more must be an own boolean data property";

/** Envelope JSON bounds: deep enough for a valid event, capped at the batch byte ceiling. */
const BATCH_JSON_LIMITS = {
  maxDepth: EVENT_LIMITS.metadataDepth + 2,
  maxKeysPerObject: EVENT_LIMITS.metadataKeysPerObject,
  maxArrayLength: Math.max(MAX_SYNC_BATCH_EVENTS, EVENT_LIMITS.metadataArrayLength),
  maxStringBytes: MAX_SYNC_BATCH_BYTES,
  maxKeyBytes: EVENT_LIMITS.metadataKeyBytes,
  maxTotalBytes: MAX_SYNC_BATCH_BYTES,
} as const;

/** A cursor_store delta: flat, bounded, no reserved keys. */
const CURSOR_STORE_JSON_LIMITS = {
  maxDepth: 2,
  maxKeysPerObject: MAX_CURSOR_STORE_ENTRIES,
  maxArrayLength: 0,
  maxStringBytes: MAX_CURSOR_STORE_BYTES,
  maxKeyBytes: MAX_CURSOR_STORE_KEY_BYTES,
  maxTotalBytes: MAX_SYNC_BATCH_BYTES,
} as const;

/** Own data property only; accessors return null without executing. */
function ownData(
  object: object,
  key: string,
): { present: false } | { present: true; value: unknown } | null {
  const property = Object.getOwnPropertyDescriptor(object, key);
  if (property === undefined) return { present: false };
  if (!Object.hasOwn(property, "value")) return null;
  return { present: true, value: property.value };
}

function batchShapeError(errors: string[]): string {
  for (const error of errors) {
    if (error.includes(`exceeds ${MAX_SYNC_BATCH_BYTES}`)) {
      return `sync batch exceeds ${MAX_SYNC_BATCH_BYTES} bytes`;
    }
  }
  return errors[0] ?? "sync batch could not be read as plain data";
}

/**
 * Snapshot a connector batch into frozen exact JSON before any live inspect
 * or serialize. Accessors and toJSON stay unexecuted; failures are content-free.
 */
function ingressBatch(
  batch: SyncBatch,
): { ok: true; value: SyncBatch } | { ok: false; error: string } {
  try {
    const hasMoreField = ownData(batch, "has_more");
    if (hasMoreField === null || (hasMoreField.present && typeof hasMoreField.value !== "boolean")) {
      return { ok: false, error: HAS_MORE_ERROR };
    }
    const eventsField = ownData(batch, "events");
    if (eventsField === null || !eventsField.present) {
      return { ok: false, error: "sync batch events must be an own data property" };
    }
    const cursorField = ownData(batch, "cursor");
    if (cursorField === null || !cursorField.present) {
      return { ok: false, error: "sync batch cursor must be an own data property" };
    }
    const statusField = ownData(batch, "status");
    if (statusField === null) {
      return { ok: false, error: "sync batch status must be an own data property" };
    }
    const detailField = ownData(batch, "detail");
    if (detailField === null) {
      return { ok: false, error: "sync batch detail must be an own data property" };
    }

    const storeField = ownData(batch, "cursor_store");
    if (storeField === null) {
      return { ok: false, error: "sync batch cursor_store must be an own data property" };
    }
    let cursorStore: CursorStoreDelta | undefined;
    if (storeField.present && storeField.value !== undefined) {
      const storeErrors: string[] = [];
      const cloned = cloneExactJson(storeField.value, "cursor_store", CURSOR_STORE_JSON_LIMITS, storeErrors);
      const problem = cloned === undefined
        ? "cursor_store could not be read as plain data"
        : cursorStoreDeltaError(cloned);
      if (problem !== null) return { ok: false, error: problem };
      cursorStore = cloned as CursorStoreDelta;
    }
    const coverageField = ownData(batch, "coverage");
    if (coverageField === null) return { ok: false, error: "sync batch coverage must be an own data property" };
    let coverage: ScanCoverage | undefined;
    if (coverageField.present) {
      const failures: string[] = [];
      const safe = cloneExactJson(coverageField.value, "coverage", { maxDepth: 4, maxKeysPerObject: 8, maxArrayLength: 512, maxStringBytes: 1024, maxKeyBytes: 64, maxTotalBytes: 262144 }, failures);
      try { coverage = parseScanCoverage(safe); }
      catch { return { ok: false, error: "sync batch coverage is invalid" }; }
    }

    let cursor: string | null;
    try {
      cursor = assertCursorSize(cursorField.value as string | null, "cursor");
    } catch (error) {
      return {
        ok: false,
        error: error instanceof LedgerError ? error.message : "cursor is not a cursor",
      };
    }

    const eventsValue = eventsField.value;
    if (!Array.isArray(eventsValue)) {
      return { ok: false, error: "events: must be an array" };
    }
    const length = Object.getOwnPropertyDescriptor(eventsValue, "length")?.value;
    if (typeof length === "number" && length > MAX_SYNC_BATCH_EVENTS) {
      return { ok: false, error: `sync batch exceeds ${MAX_SYNC_BATCH_EVENTS} events` };
    }

    const errors: string[] = [];
    const cloned = cloneExactJson(eventsValue, "events", BATCH_JSON_LIMITS, errors);
    if (cloned === undefined || !Array.isArray(cloned)) {
      return { ok: false, error: batchShapeError(errors) };
    }
    if (Buffer.byteLength(JSON.stringify(cloned), "utf8") > MAX_SYNC_BATCH_BYTES) {
      return { ok: false, error: `sync batch exceeds ${MAX_SYNC_BATCH_BYTES} bytes` };
    }

    // The snapshot must not inherit hostile completion/status fields from Object.prototype.
    const snapshot = Object.assign(Object.create(null), {
      events: cloned as unknown as CaptureEventInput[],
      ...(coverage === undefined ? {} : { coverage }),
      cursor,
      ...(cursorStore === undefined ? {} : { cursor_store: cursorStore }),
      ...(hasMoreField.present ? { has_more: hasMoreField.value as boolean } : {}),
      ...(statusField.present && (statusField.value === "ok" || statusField.value === "unavailable")
        ? { status: statusField.value }
        : {}),
      ...(detailField.present && typeof detailField.value === "string"
        ? { detail: detailField.value }
        : {}),
    }) as SyncBatch;
    return { ok: true, value: Object.freeze(snapshot) };
  } catch {
    return { ok: false, error: "sync batch could not be read as plain data" };
  }
}

function runIngressedBatch(
  db: Database,
  batch: SyncBatch,
  grants: ProducerGrants,
  source?: SourceAdmission,
  context?: SourceTombstoneContext,
  pace?: () => void,
  prevalidated?: WeakSet<object>,
): RunResult {
  const result: RunResult = {
    stored: 0,
    duplicates: 0,
    errors: [],
    proposals_created: 0,
    withdrawn: 0,
    retractions_filed: 0,
    cursor: batch.cursor,
  };

  const events = batch.events;
  if (events.length === 0) return result;

  // Batch commits eliminate per-event fsync overhead while a per-event savepoint
  // preserves exact single-event rollback and abort semantics. When a pacer is
  // active, bounded chunks leave the ledger free for a waiting daemon.
  let index = 0;
  let aborted = false;
  while (index < events.length && !aborted) {
    const startIndex = index;
    const chunk = runImmediate(db, () => {
      const batchCtx = createAcceptBatchContext(db, source);
      const chunkStart = pace === undefined ? 0 : performance.now();
      const chunkLimit = pace === undefined
        ? events.length
        : Math.min(events.length, startIndex + PACED_CHUNK_MAX_EVENTS);
      let cursor = startIndex;
      let stored = 0;
      let duplicates = 0;
      let suppressed = 0;
      let hasSuppressed = false;
      const errors: string[] = [];
      let proposals_created = 0;
      let withdrawn = 0;
      let retractions_filed = 0;
      let chunkAborted = false;
      const runEvent = db.transaction(
        (input: unknown, alreadyValid: boolean) =>
          processEventBody(db, input, grants, batchCtx, source, context, alreadyValid),
      );
      while (cursor < chunkLimit) {
        const input = events[cursor];
        cursor += 1;
        const alreadyValid =
          prevalidated !== undefined &&
          typeof input === "object" &&
          input !== null &&
          prevalidated.has(input);
        try {
          const event = runEvent.immediate(input, alreadyValid);
          stored += event.stored;
          duplicates += event.duplicates;
          if (event.suppressed !== undefined) {
            hasSuppressed = true;
            suppressed += event.suppressed;
          }
          if (event.errors.length > 0) errors.push(...event.errors);
          proposals_created += event.proposals_created;
          withdrawn += event.withdrawn;
          retractions_filed += event.retractions_filed;
        } catch (error) {
          // Contention is not a bad record, and it is not this source failing.
          // Each write above already retried within its bound; past that the
          // checkpoint stays where it was, so the caller replays this batch from
          // the same cursor and the events already committed deduplicate.
          if (isLedgerBusy(error)) throw error;
          errors.push(errorText(error));
          if (error instanceof LedgerStoreError) {
            chunkAborted = true;
            break;
          }
        }
        if (pace !== undefined && cursor < chunkLimit && performance.now() - chunkStart >= PACED_CHUNK_MAX_MS) {
          break;
        }
      }
      return { cursor, stored, duplicates, suppressed, hasSuppressed, errors, proposals_created, withdrawn, retractions_filed, chunkAborted };
    });
    index = chunk.cursor;
    result.stored += chunk.stored;
    result.duplicates += chunk.duplicates;
    if (chunk.hasSuppressed) result.suppressed = (result.suppressed ?? 0) + chunk.suppressed;
    if (chunk.errors.length > 0) result.errors.push(...chunk.errors);
    result.proposals_created += chunk.proposals_created;
    result.withdrawn += chunk.withdrawn;
    result.retractions_filed += chunk.retractions_filed;
    if (chunk.chunkAborted) return result;
    pace?.();
  }

  // bun:sqlite close() can leave this batch in the WAL; PASSIVE copies idle frames.
  db.exec("PRAGMA wal_checkpoint(PASSIVE)");
  return result;
}

/**
 * The grants are the caller's to name: this seam is handed a batch with no
 * connector behind it, so nothing here can decide what that batch is entitled
 * to, and a default would decide it by omission.
 */
export function runBatch(
  db: Database,
  batch: SyncBatch,
  grants: ProducerGrants,
  source?: SourceAdmission,
  context?: SourceTombstoneContext,
  pace?: () => void,
): RunResult {
  const ingress = ingressBatch(batch);
  if (!ingress.ok) return refusedRun(ingress.error, null);
  return runIngressedBatch(db, ingress.value, grants, source, context, pace);
}

/**
 * Why this batch may not run under the enrolled connection's grants, or null.
 * Authority belongs to the connector the host enrolled: the grant is read from
 * that manifest, so an event carrying a different source's id — or a kind the
 * manifest never declared — would be staged under authority nobody gave it.
 * One mismatch refuses the whole batch rather than the event, because a batch
 * that mixes sources is not a batch this connection can vouch for.
 *
 * The message names only the enrolled id: every other string on this path came
 * from the connector, and a runner's error is not where one is echoed back.
 */
function batchRefusal(
  manifest: Manifest,
  connector_id: string,
  batch: SyncBatch,
): string | null {
  if (manifest.connector_id !== connector_id) {
    return `${connector_id}: manifest connector_id does not match the enrolled connection`;
  }
  const kinds = new Set(manifest.kinds);
  for (const event of batch.events) {
    if (event.connector_id !== connector_id) {
      return `${connector_id}: batch carries an event from another connector`;
    }
    if (!kinds.has(event.kind)) {
      return `${connector_id}: batch carries a kind the manifest does not declare`;
    }
  }
  return null;
}

/**
 * A side-map change needs the declaration that lent the map, and has to fit
 * the bound once merged. Refused before any event is stored, so an oversized
 * delta cannot leave a stored batch behind a checkpoint that never advances.
 */
function storeRefusal(
  current: ReadonlyMap<string, string> | null,
  batch: SyncBatch,
): string | null {
  if (batch.cursor_store === undefined) return null;
  if (current === null) return "batch carries cursor_store without the manifest capability";
  return cursorStoreOverflow(current, batch.cursor_store);
}

function refusedRun(reason: string, cursor: string | null): RunResult {
  return {
    stored: 0,
    duplicates: 0,
    errors: [reason],
    proposals_created: 0,
    withdrawn: 0,
    retractions_filed: 0,
    cursor,
  };
}

/**
 * The connector supplies a hint, but the enrolled connection supplies the
 * authority that turns it into a serving label. Preserve malformed inputs for
 * `accept` so this trusted step cannot turn a bad connector event into a
 * valid private one.
 */
function labelBatch(
  db: Database,
  connectorId: string,
  sourceKey: string,
  batch: SyncBatch,
): { batch: SyncBatch; prevalidated: WeakSet<object> } {
  const policy = getConnectorSensitivity(db, connectorId, sourceKey);
  const floor = policy?.floor ?? "private";
  const defaultSensitivity = policy?.default_sensitivity ?? "private";
  // An owner-lowered default trusts the owner's labels, not a missing one:
  // a record that arrives without a label is unknown, and unknown is private.
  const unlabeled = policy?.set_by === "grant" ? "private" : undefined;
  const prevalidated = new WeakSet<object>();
  const events = batch.events.map((input) => {
    const validated = validateEventInput(input);
    if (!validated.ok) return input;
    const resolved = resolveSensitivity({
      connector_floor: floor,
      connector_default: defaultSensitivity,
      ...(validated.value.sensitivity_hint === undefined
        ? unlabeled === undefined ? {} : { event_hint: unlabeled }
        : { event_hint: validated.value.sensitivity_hint }),
    }).sensitivity;
    if (validated.value.sensitivity_hint === resolved) {
      prevalidated.add(validated.value);
      return validated.value;
    }
    const labeled = Object.freeze({
      ...validated.value,
      sensitivity_hint: resolved,
    });
    if (validated.value.text.length < EVENT_LIMITS.textBytes - 1024) {
      prevalidated.add(labeled);
    }
    return labeled;
  });
  return { batch: { ...batch, events }, prevalidated };
}

function isUnavailable(error: unknown, batch: SyncBatch | null): boolean {
  if (batch?.status === "unavailable") return true;
  if (error instanceof DeadlineError) return true;
  if (error instanceof KizukiError) {
    switch (error.code) {
      case "unauthenticated":
      case "unreachable":
      case "rate_limited":
      case "missing_secret":
      case "provider_error":
      case "timeout":
      case "unavailable":
        return true;
      case "misconfigured":
      case "protocol":
      case "unknown_connector":
      case "parse_error":
      case "not_supported":
      case "malformed_record":
      case "source_schema":
      case "corrupted":
        return false;
      default: {
        const _exhaustive: never = error.code;
        return _exhaustive;
      }
    }
  }
  return false;
}

function decodeAttemptedCursor(cursor: string): string | null {
  try {
    return assertCursorSize(cursor, "attempted_cursor");
  } catch {
    return null;
  }
}

function persistCheckpointRow(
  db: Database,
  connector_id: string,
  source_key: string,
  cursor: string | null,
  mode: "backfill" | "sync",
  result: RunResult,
  backfillComplete: boolean,
): Checkpoint {
  const at = new Date().toISOString();
  db.query(
    `INSERT INTO checkpoints
       (connector_id, source_key, cursor, mode, updated_at, last_run_at, last_result, backfill_complete, backfill_cursor, sync_cursor)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (connector_id, source_key) DO UPDATE SET
       cursor = excluded.cursor,
       mode = excluded.mode,
       updated_at = excluded.updated_at,
       last_run_at = excluded.last_run_at,
       last_result = excluded.last_result,
       backfill_complete = CASE
         WHEN excluded.backfill_complete = 1 THEN 1
         ELSE checkpoints.backfill_complete
       END,
       backfill_cursor = CASE
         WHEN excluded.mode = 'backfill' THEN excluded.cursor
         ELSE checkpoints.backfill_cursor
       END,
       sync_cursor = CASE
         WHEN excluded.mode = 'sync' THEN excluded.cursor
         ELSE checkpoints.sync_cursor
       END`,
  ).run(
    connector_id,
    source_key,
    cursor,
    mode,
    at,
    at,
    JSON.stringify(result),
    backfillComplete ? 1 : 0,
    mode === "backfill" ? cursor : null,
    mode === "sync" ? cursor : null,
  );
  const checkpoint = getCheckpoint(db, connector_id, source_key);
  if (checkpoint === null) throw new LedgerError("saved checkpoint was not found");
  return checkpoint;
}

/**
 * The one ingest write path: bind to the live connection, store resume
 * state, and append an immutable run receipt. last_result.cursor is the
 * cursor that was actually committed.
 */
function persistRun(
  db: Database,
  connector_id: string,
  source_key: string,
  mode: "backfill" | "sync",
  previous_cursor: string | null,
  attempted_cursor: string | null,
  result: RunResult,
  status: ConnectionRunStatus,
  backfillComplete = false,
  cursorStore?: CursorStoreDelta,
  pass?: { scan?: ScanCoverage; completed?: boolean; errorClass?: string },
): RunResult {
  const committed_cursor =
    status === "ok" ? assertCursorSize(attempted_cursor, "attempted_cursor") : previous_cursor;
  const storedResult: RunResult = {
    stored: result.stored,
    duplicates: result.duplicates,
    errors: result.errors,
    proposals_created: result.proposals_created,
    withdrawn: result.withdrawn,
    retractions_filed: result.retractions_filed,
    cursor: committed_cursor,
  };
  const started = new Date().toISOString();
  return runImmediate(db, (): RunResult => {
    requireActiveConnection(db, connector_id, source_key);
    const prior = getCheckpoint(db, connector_id, source_key)?.last_result.coverage;
    storedResult.coverage = {
      scan: pass?.scan ?? prior?.scan ?? null,
      last_successful_pass_at: pass?.completed === true ? started : prior?.last_successful_pass_at ?? null,
      last_error_class: status === "ok" ? null : pass?.errorClass ?? status,
    };
    const checkpoint = persistCheckpointRow(
      db,
      connector_id,
      source_key,
      committed_cursor,
      mode,
      storedResult,
      backfillComplete,
    );
    // The map moves only with the checkpoint that describes it: a run that
    // did not commit its cursor leaves the map where the last commit put it.
    if (status === "ok" && cursorStore !== undefined) {
      applyCursorStore(db, connector_id, source_key, cursorStore);
    }
    const run: ConnectionRun = {
      run_id: ulid(),
      connector_id,
      source_key,
      mode,
      started_at: started,
      finished_at: checkpoint.last_run_at,
      previous_cursor,
      attempted_cursor:
        attempted_cursor === null
          ? null
          : attempted_cursor === committed_cursor
            ? committed_cursor
            : decodeAttemptedCursor(attempted_cursor),
      committed_cursor,
      stored: storedResult.stored,
      duplicates: storedResult.duplicates,
      errors: storedResult.errors,
      status,
    };
    db.query(
      `INSERT INTO connection_runs
         (run_id, connector_id, source_key, mode, started_at, finished_at,
          previous_cursor, attempted_cursor, committed_cursor,
          stored, duplicates, errors, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      run.run_id,
      run.connector_id,
      run.source_key,
      run.mode,
      run.started_at,
      run.finished_at,
      run.previous_cursor,
      run.attempted_cursor,
      run.committed_cursor,
      run.stored,
      run.duplicates,
      JSON.stringify(run.errors),
      run.status,
    );
    return checkpoint.last_result;
  });
}

interface ConnectorStep { result: RunResult; terminal: boolean; continue_empty?: boolean; }

async function runConnector(
  db: Database,
  connector: Connector,
  connector_id: string,
  source_key: string,
  mode: "backfill" | "sync",
  context?: SourceTombstoneContext,
  pace?: () => void,
): Promise<ConnectorStep> {
  const checkpoint = getCheckpoint(db, connector_id, source_key);
  const storedPrevious = checkpointModeCursor(checkpoint, mode);
  let admission: SourceAdmission | null;
  try {
    requireActiveConnection(db, connector_id, source_key);
    admission = sourceCaptureAdmission(db, connector_id, source_key);
  } catch (error) {
    return { result: refusedRun(errorText(error), storedPrevious), terminal: false };
  }

  const manifest = connector.manifest();
  if (manifest.connector_id !== connector_id) {
    const result = refusedRun(
      `${connector_id}: manifest connector_id does not match the enrolled connection`,
      storedPrevious,
    );
    return { result: persistRun(db, connector_id, source_key, mode, storedPrevious, storedPrevious, result, "refused"), terminal: false };
  }
  if (mode === "backfill" && manifest.capabilities.backfill !== true) {
    const result = refusedRun(
      `${connector_id}: manifest does not declare backfill`,
      storedPrevious,
    );
    return { result: persistRun(db, connector_id, source_key, mode, storedPrevious, storedPrevious, result, "refused"), terminal: false };
  }
  if (mode === "sync" && manifest.capabilities.sync !== true) {
    const result = refusedRun(
      `${connector_id}: manifest does not declare sync`,
      storedPrevious,
    );
    return { result: persistRun(db, connector_id, source_key, mode, storedPrevious, storedPrevious, result, "refused"), terminal: false };
  }

  const previous =
    mode === "sync" &&
    storedPrevious === null &&
    manifest.capabilities.sync_from_backfill_before_first_success === true &&
    checkpoint !== null &&
    checkpoint.backfill_cursor !== null &&
    !hasSuccessfulSyncRun(db, connector_id, source_key)
      ? checkpoint.backfill_cursor
      : storedPrevious;

  // A connector that declared a host-held side map is lent the committed one;
  // any other keeps the two-argument call it was written against.
  const hostStore = manifest.capabilities.cursor_store === "host";
  const cursorStore = hostStore ? readCursorStore(db, connector_id, source_key) : null;
  const lent = cursorStore === null ? undefined : { cursor_store: cursorStore };

  let received: SyncBatch;
  try {
    received = await withDeadline(
      mode === "backfill"
        ? connector.backfill(previous, lent)
        : connector.sync(previous, lent),
      CONNECTOR_OPERATION_DEADLINE_MS,
      `${mode} timed out`,
    );
  } catch (error) {
    const result = refusedRun(errorText(error), previous);
    const status: ConnectionRunStatus = isUnavailable(error, null)
      ? "unavailable"
      : "failed";
    return { result: persistRun(db, connector_id, source_key, mode, previous, previous, result, status, false, undefined, { errorClass: error instanceof KizukiError ? error.code : error instanceof DeadlineError ? "timeout" : status }), terminal: false };
  }

  const ingress = ingressBatch(received);
  if (!ingress.ok) {
    const result = refusedRun(ingress.error, previous);
    return { result: persistRun(db, connector_id, source_key, mode, previous, previous, result, "refused"), terminal: false };
  }
  const batch = ingress.value;
  const hasMore = batch.has_more;

  if (batch.status === "unavailable") {
    const result = refusedRun(
      batch.detail ?? `${connector_id}: connector unavailable`,
      previous,
    );
    return { result: persistRun(db, connector_id, source_key, mode, previous, batch.cursor, result, "unavailable", false, undefined, batch.coverage === undefined ? undefined : { scan: batch.coverage }), terminal: false };
  }

  const refusal = batchRefusal(manifest, connector_id, batch) ?? storeRefusal(cursorStore, batch);
  if (refusal !== null) {
    const result = refusedRun(refusal, previous);
    return { result: persistRun(db, connector_id, source_key, mode, previous, batch.cursor, result, "refused"), terminal: false };
  }

  // `batch` already passed `ingressBatch`; `labelBatch` only stamps host-resolved sensitivity.
  const labeled = labelBatch(db, connector_id, source_key, batch);
  const processed = runIngressedBatch(
    db,
    labeled.batch,
    sourceGrants(manifest),
    admission ?? undefined,
    context,
    pace,
    labeled.prevalidated,
  );
  const status: ConnectionRunStatus = processed.errors.length === 0 ? "ok" : "failed";
  const persisted = persistRun(
    db,
    connector_id,
    source_key,
    mode,
    previous,
    batch.cursor,
    processed,
    status,
    (mode === "backfill" || manifest.capabilities.sync_covers_backfill === true) && status === "ok" && hasMore === false,
    batch.cursor_store,
    { ...(batch.coverage === undefined ? {} : { scan: batch.coverage }), completed: status === "ok" && hasMore === false },
  );
  const result = processed.suppressed === undefined ? persisted : { ...persisted, suppressed: processed.suppressed };
  return { result, terminal: status === "ok" && hasMore === false, continue_empty: status === "ok" && hasMore === true };
}

export async function runBackfill(
  db: Database,
  connector: Connector,
  connector_id: string,
  source_key: string,
  context?: SourceTombstoneContext,
): Promise<RunResult> {
  return (await runConnector(db, connector, connector_id, source_key, "backfill", context)).result;
}

export async function runSync(
  db: Database,
  connector: Connector,
  connector_id: string,
  source_key: string,
  context?: SourceTombstoneContext,
): Promise<RunResult> {
  return (await runConnector(db, connector, connector_id, source_key, "sync", context)).result;
}

/**
 * A bounded share of a drain. A call under a slice reads at least one batch,
 * then stops as soon as either limit is spent, leaving the connector's cursor
 * where the last batch committed it so the next call resumes there.
 */
export interface DrainSlice {
  max_batches?: number;
  /** Milliseconds after which no further batch starts; the batch in flight finishes. */
  deadline_ms?: number;
}

export interface RunToCompletionOptions {
  /** Finish and checkpoint the current bounded batch, then start no further batch. */
  signal?: AbortSignal;
  /** Upper bound on batches per call; exceeding it is an error, not a silent stop. */
  maxBatches?: number;
  /** Host-owned vault path, required when a source tombstone targets receipted canon. */
  vault_path?: string;
  /** Yield with `has_more` instead of draining to exhaustion. */
  slice?: DrainSlice;
  /** Read before every batch; true ends the call with `has_more`. */
  stopRequested?: () => boolean;
  /** Called after each committed event and batch, outside a transaction. */
  pace?: () => void;
}

/** Batches beyond this are treated as a connector that will not settle. */
export const DEFAULT_MAX_BATCHES = 10_000;

function drained(result: RunResult): boolean {
  return result.stored + result.duplicates + (result.suppressed ?? 0) + result.errors.length === 0;
}

function absorb(total: RunResult, batch: RunResult): void {
  total.stored += batch.stored;
  total.duplicates += batch.duplicates;
  if (batch.suppressed !== undefined) total.suppressed = (total.suppressed ?? 0) + batch.suppressed;
  total.errors.push(...batch.errors);
  total.proposals_created += batch.proposals_created;
  total.withdrawn += batch.withdrawn;
  total.retractions_filed += batch.retractions_filed;
}

/**
 * Repeats a bounded-batch connector until it returns an empty batch, a null
 * cursor, successful terminal batch, or an error. An empty batch is a connector
 * saying it has nothing left to give; a connector with more to read has to say so by returning some
 * of it. Each batch and its checkpoint are committed before the next call, so
 * an interruption resumes from the last durable checkpoint rather than
 * replaying the run, and a connector that throws mid-run still returns what
 * the batches before it stored.
 */
export async function runToCompletion(
  db: Database,
  connector: Connector,
  connector_id: string,
  source_key: string,
  mode: "backfill" | "sync",
  opts?: RunToCompletionOptions,
): Promise<RunResult> {
  const maxBatches = opts?.maxBatches ?? DEFAULT_MAX_BATCHES;
  if (!Number.isSafeInteger(maxBatches) || maxBatches <= 0) {
    throw new TypeError("runToCompletion: maxBatches must be a positive integer");
  }
  const slice = opts?.slice;
  if (slice?.max_batches !== undefined && (!Number.isSafeInteger(slice.max_batches) || slice.max_batches <= 0)) {
    throw new TypeError("runToCompletion: slice.max_batches must be a positive integer");
  }
  if (slice?.deadline_ms !== undefined && (!Number.isFinite(slice.deadline_ms) || slice.deadline_ms < 0)) {
    throw new TypeError("runToCompletion: slice.deadline_ms must be finite and non-negative");
  }
  const stored = (): string | null =>
    checkpointModeCursor(getCheckpoint(db, connector_id, source_key), mode);
  const total: RunResult = emptyResult(stored());
  const context = opts?.vault_path === undefined ? undefined : { vault_path: opts.vault_path };
  const started = performance.now();
  const sliceSpent = (batches: number): boolean => slice !== undefined &&
    (batches >= (slice.max_batches ?? Infinity) || performance.now() - started >= (slice.deadline_ms ?? Infinity));
  for (let batch = 0; batch < maxBatches; batch += 1) {
    if (opts?.stopRequested?.() === true || opts?.signal?.aborted) return { ...total, has_more: true };
    // A slice always reads one batch, so a spent deadline cannot starve a source.
    if (batch > 0 && sliceSpent(batch)) return { ...total, has_more: true };
    const before = stored();
    const { result, terminal, continue_empty } = await runConnector(db, connector, connector_id, source_key, mode, context, opts?.pace);
    opts?.pace?.();
    absorb(total, result);
    total.cursor = stored();
    if (result.coverage !== undefined) total.coverage = result.coverage;
    // Deliver host callbacks even after a terminal batch, before another connection starts.
    await yieldToHost();
    if (result.errors.length > 0) return total;
    if (terminal) return total;
    if (total.cursor === null) return total;
    if (drained(result) && !continue_empty) return total;
    if (opts?.stopRequested?.() === true || opts?.signal?.aborted) return { ...total, has_more: true };
    if (total.cursor === before) {
      total.errors.push("run made no progress");
      return total;
    }
  }
  if (sliceSpent(maxBatches)) return { ...total, has_more: true };
  total.errors.push(`run did not complete within ${maxBatches} batches`);
  return total;
}
