/**
 * Composition-root opener. Not the public policy boundary: callers still go
 * through accept, purge, ingest, and the receipted writer for mutation.
 */
export { listPurgedEventIds } from "./ledger/purge";
export { LEDGER_SCHEMA_VERSION, openLedger, openLedgerForServing } from "./ledger/db";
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
export { createEngramEvidenceAuthorizer } from "./serving/engram-auth";
export type { EngramAuthCandidate } from "./serving/engram-auth";
export {
  HISTORY_DEFAULT_BUDGET_BYTES,
  HISTORY_HANDLE_PREFIX,
  HISTORY_MAX_BUDGET_BYTES,
  HISTORY_MAX_SCAN,
  HISTORY_MIN_BUDGET_BYTES,
  HISTORY_TREE_SCHEMA,
  isHistoryTreeData,
  readHistoryTree,
  truncateUtf8,
} from "./serving/history";
export type {
  HistoryTreeArgs,
  HistoryTreeArgsV2,
  HistoryTreeChildRef,
  HistoryTreeChildRefV2,
  HistoryTreeCoverage,
  HistoryTreeData,
  HistoryTreeDataV2,
  HistoryTreeLeafRef,
  HistoryTreeLeafRefV2,
  HistoryTreeNode,
  HistoryTreeNodeV2,
  HistoryTreeView,
} from "./serving/history";
export type { MemtHealthSnapshot } from "./serving/types";
