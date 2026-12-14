/**
 * Composition-root opener. Not the public policy boundary: callers still go
 * through accept, purge, ingest, and the receipted writer for mutation.
 */
export { listPurgedEventIds } from "./ledger/purge";
export { LEDGER_SCHEMA_VERSION, openLedgerForServing } from "./ledger/serve-open";
export { openLedger } from "./ledger/db";
export { ledgerAccepted, readLedgerMark, sealLedger } from "./ledger/mark";
export {
  LEDGER_READY_DEADLINE_MS,
  ledgerNotReadyError,
  openLedgerRead,
  openReadyLedgerRead,
  LedgerReadError,
} from "./ledger/read-context";
export type { LedgerReadContext } from "./ledger/read-context";
export { inspectLedgerIdentity, LedgerIdentityError } from "./ledger/identity";
export { parseSqliteRuntime, readSqliteRuntime } from "./ledger/runtime";
export type { SqliteRuntime } from "./ledger/runtime";
export { assertBoundVaultId } from "./serve/vault-id";
export { SERVICE_BROKER_REAP_SECONDS, SERVICE_READY_SECONDS, SERVICE_REFUSAL_EXIT } from "./serve/units";
export { startServiceCustody, runServiceCustodyBroker, validateServiceCustodyLaunch, ServiceCustodyError } from "./serve/custody";
export type { ServiceCustodyFailure, ServiceCustodyHandle } from "./serve/custody";
export { indexEvent, indexEvents, indexPage, initSearch, removeCanonPath, removeDoc } from "./search";
export { eventRetrievalDoc, publishLedgerEvent } from "./retrieval/events";
export { initGraph } from "./graph";
export { boundScrubText, neutralizeControlTags, sanitizeCapturedText, scrubText, tallyRedactions } from "./producer/scrub";
export { rebuildDerived, rebuildWorldLayer } from "./derived";

/** Shared output scrubber for composition roots; hooks always select the agent grade. */
export { createRedactor } from "./serving/redact";
export { sanitize, stripAnsi } from "./terminal-text";
export { beginIngest, INGEST_PAUSE_MS, INGEST_SLICE_MS } from "./ingest/pace";
export type { IngestClock, IngestSession } from "./ingest/pace";
export { withControlWait } from "./ledger/busy";

export { reconcileDerivedPages, reconcileDerivedPagesWhenChanged } from "./derived-refresh";
export { resolveStaleCanonHold, resolveStaleCanonHoldOwned } from "./canon/recovery";
export type { ResolveStaleCanonHoldOptions, StaleCanonHoldResolution } from "./canon/recovery";
export { CANON_RECOVERY_RESOLUTIONS_PATH, readCanonRecoveryResolutions } from "./canon/stage-recovery";
export type { CanonRecoveryResolutionRecord } from "./canon/stage-recovery";
export { trimServingCaches } from "./serving/canon";
export { packetTokens } from "./serving/packet-tokenizer";
export { collectCanonSummaries, createEngramEvidenceAuthorizer } from "./serving/engram-auth";
export type { EngramAuthCandidate } from "./serving/engram-auth";
export { guardLedgerRead } from "./serving/gate";
export { observeRecallSearch } from "./serving/search";
export { sameServingAuthority, type MemtHealthSnapshot } from "./serving/types";
export {
  MemoryHistoryError,
  createMemorySnapshot,
  diffMemoryState,
  listMemoryHistory,
  planMemoryRevert,
  revertMemoryBatch,
} from "./canon/history";
export type {
  CreateMemorySnapshotOptions,
  ListMemoryHistoryOptions,
  MemoryClaimDiff,
  MemoryHistoryEntry,
  MemoryHistoryErrorCode,
  MemoryPageDiff,
  MemoryRevertPlan,
  MemorySnapshot,
  MemoryStateDiff,
  PlannedMemoryRevertItem,
  ResolvedMemoryRef,
  RevertMemoryBatchOptions,
  RevertMemoryBatchResult,
} from "./canon/history";
export { DEFAULT_CONNECTION_RUNS_KEEP, pruneConnectionRuns } from "./ledger/connections";
