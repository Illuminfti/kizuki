export {
  EVENT_LIMITS,
  EVENT_SCHEMA,
  SENSITIVITY_HINTS,
  SUBJECT_ROLES,
  raiseSensitivity,
  validateEventInput,
} from "./contracts/event";
export type {
  AttachmentRef,
  CaptureEvent,
  CaptureEventInput,
  SensitivityHint,
  SubjectRef,
  SubjectRole,
} from "./contracts/event";

export {
  ENTITY_PAGE_TYPES,
  PAGE_CANDIDATE_KEY,
  PAGE_CANDIDATE_SCHEMA,
  targetProblem,
  validatePageCandidate,
} from "./contracts/page-candidate";
export type { PageCandidate as StagedPageCandidate } from "./contracts/page-candidate";

export {
  AUTHORITY_TIERS,
  CLAIM_KINDS,
  CLAIM_SCHEMA,
  CLAIM_STATUSES,
  PROPOSAL_KINDS,
  PROPOSAL_SCHEMA,
  PROPOSAL_STATUSES,
  canonicalizeProducer,
  isAuthorityTier,
  isClaimKind,
  isClaimStatus,
  isProducer,
  validateClaim,
  validateProposal,
} from "./contracts/proposal";
export type {
  AuthorityTier,
  CanonicalProducer,
  Claim,
  ClaimKind,
  ClaimPolarity,
  ClaimStatus,
  ClaimTaint,
  FrontmatterScalar,
  FrontmatterValue,
  Producer,
  Proposal,
  ProposalKind,
  ProposalStatus,
} from "./contracts/proposal";

export {
  CLAIM_DEDUP_MIN,
  CLAIMS_SCHEMA_VERSION,
  CONFLICT_MARGIN,
  ClaimError,
  FIXTURE_EMBEDDING_SPACE,
  PREDICATE_REGISTRY,
  SINGLE_SOURCE_CAP,
  authorityFor,
  claimKey,
  claimsConflict,
  countClaims,
  countUnwrittenLiveClaims,
  countLiveClaimsByProducer,
  countWrittenLiveClaims,
  getClaim,
  getPredicate,
  hashBody as hashClaimBody,
  IDENTITY_LINK_STATUSES,
  IDENTITY_MERGE_MIN,
  initClaims,
  insertClaim,
  isRegisteredPredicate,
  isSingleValuedPredicate,
  listClaims,
  listLiveConflicts,
  listSubjectAliases,
  listSupersessions,
  listUnwrittenLiveClaims,
  markClaimReverted,
  markClaimsAfterPurge,
  markClaimsPurged,
  pendingRetrievalOps,
  reinstateClaim,
  resupersedeClaim,
  retryRetrievalOps,
  reviveUncontestedSkipped,
  upsertIdentityLink,
  supersedeLiveGroup,
  supersessionsForReceipt,
  normalizeObject,
  predicateIds,
  resolveConflict,
  scoreClaimPair,
  validityOverlaps,
} from "./claims";
export type {
  AuthorityAssignment,
  AuthorityDraft,
  ClaimsIo,
  ConflictClaim,
  ConflictRule,
  DedupMode,
  EventFacts,
  IdentityLink,
  IdentityLinkStatus,
  InsertClaimInput,
  InsertClaimResult,
  LiveClaimProducers,
  LiveConflict,
  LiveConflictMember,
  PredicateCardinality,
  PredicateSpec,
  Resolution,
  SubjectAlias,
  UpsertIdentityLinkInput,
} from "./claims";

export {
  AUTH_MODES,
  CONNECTOR_SCHEMA,
  HEALTH_STATES,
  HealthReport,
  freezeManifest,
  isAuthMode,
  isHealthState,
} from "./contracts/connector";
export type {
  AuthMode,
  Connector,
  Cursor,
  CursorStoreDelta,
  HealthReportInit,
  HealthState,
  Manifest,
  ManifestCapabilities,
  PurgePlan,
  RunContext,
  SecretResolver,
  SignInIo,
  SignInDisplay,
  ConnectionStateWriter,
  SyncBatch,
  SyncBatchStatus,
} from "./contracts/connector";
export {
  CONNECTOR_OPERATION_DEADLINE_MS,
  CONNECTOR_SIGN_IN_DEADLINE_MS,
  MAX_CURSOR_BYTES,
  MAX_CURSOR_STORE_BYTES,
  MAX_SYNC_BATCH_BYTES,
  MAX_SYNC_BATCH_EVENTS,
} from "./contracts/connector";

export {
  PORT_CONTRACTS,
  PORT_ERROR_CODES,
  PORT_KINDS,
  PortError,
  assertPortContract,
  isPortErrorCode,
  isPortKind,
  requirePortCapability,
  validatePortDescriptor,
} from "./contracts/ports";
export type {
  Port,
  PortContext,
  PortDescriptor,
  PortErrorCode,
  PortFactory,
  PortHealth,
  PortKind,
  PortLogLine,
} from "./contracts/ports";
export {
  PortRegistry,
  bindFromConfig,
  bindManyFromConfig,
  listPorts,
  registerPort,
  resolvePort,
} from "./contracts/registry";
export type {
  PortRegistration,
  PortSelection,
  PortsConfig,
} from "./contracts/registry";
export {
  MAX_RETRIEVAL_LIMIT,
  RETRIEVAL_CAPABILITIES,
  DOCUMENT_SCOPE_CAPABILITY,
  MAX_RETRIEVAL_DOCUMENT_SCOPE,
  retrievalDocumentScope,
  RETRIEVAL_CONTRACT,
  RETRIEVAL_CONTRACT_MINOR,
  PROVENANCE_ERASURE_CAPABILITY,
  MUTATION_FENCE_CAPABILITY,
  RETRIEVAL_DOC_KINDS,
  requireRetrievalCapability,
  validateAbsenceProof,
  validateProvenanceAbsenceProof,
  validateProvenanceEventIds,
  requireProvenanceErasure,
  validateGraphResult,
  validateRetrievalDoc,
  validateRetrievalMutationReport,
  validateRetrievalQuery,
  validateRetrievalResult,
} from "./contracts/retrieval";
export type {
  AbsenceProof,
  ProvenanceAbsenceProof,
  EmbedProgress,
  EntityRef,
  GraphEdge as RetrievalGraphEdge,
  GraphQueryOptions,
  GraphResult,
  RetrievalAuthority,
  RetrievalCapability,
  RetrievalDoc,
  RetrievalDocKind,
  RetrievalHit,
  RetrievalMutationReport,
  RetrievalMutationFence,
  RetrievalPort,
  RetrievalQuery,
  RetrievalResult,
  RetrievalScope,
  RetrievalDocumentScope,
} from "./contracts/retrieval";
export {
  FTS5_RETRIEVAL_DESCRIPTOR,
  FTS5_RETRIEVAL_ID,
  Fts5RetrievalPort,
  bareRetrievalId,
  createFts5RetrievalPort,
  eraseOwnedFts5Generation,
  registerFts5RetrievalPort,
  retrievalDocId,
  MAX_RERANK_CANDIDATES,
  RETRIEVAL_SENSITIVITY_CHOICE_CRITERIA,
  RETRIEVAL_SENSITIVITY_QUESTION_ID,
  mapSystemOneSensitivityChoice,
  rerankWithSystemOne,
  validateChoiceCriteriaDict,
} from "./retrieval";
export type {
  RerankWithSystemOneInput,
  SystemOneRankedCandidate,
  SystemOneRerankCandidate,
  SystemOneRerankResult,
  SystemOneRerankSensitivity,
} from "./retrieval";
export {
  EMBEDDING_CAPABILITIES,
  EMBEDDING_CONTRACT,
  EMBEDDING_CONTRACT_MINOR,
} from "./contracts/embedding";
export type {
  Chunk,
  EmbeddingCapability,
  EmbeddingPort,
  EmbeddingSpace,
} from "./contracts/embedding";
export {
  LLM_CAPABILITIES,
  LLM_CONTRACT,
  LLM_CONTRACT_MINOR,
  llmInputTokenOverhead,
  validateInputTokenOverhead,
} from "./contracts/llm";
export type {
  LlmCapability,
  LlmMessage,
  LlmPort,
  LlmRequest,
  LlmResponse,
  LlmUsage,
} from "./contracts/llm";
export {
  SYSTEMONE_ADMIT_NOUL_MIN,
  SYSTEMONE_CAPABILITIES,
  SYSTEMONE_CONTRACT,
  SYSTEMONE_CONTRACT_MINOR,
  SYSTEMONE_QUESTION_TYPES,
} from "./contracts/systemone";
export type {
  SystemOneAnswer,
  SystemOneCapability,
  SystemOneChoiceAnswer,
  SystemOneChoiceQuestion,
  SystemOneNoulAnswer,
  SystemOneNoulQuestion,
  SystemOnePort,
  SystemOneQuestion,
  SystemOneQuestionType,
  SystemOneRequest,
  SystemOneResponse,
  SystemOneScoreAnswer,
  SystemOneScoreQuestion,
  SystemOneState,
  SystemOneUsage,
} from "./contracts/systemone";
export {
  DROPPED_DRAFT_REASONS,
  PRODUCER_CAPABILITIES,
  PRODUCER_CONTRACT,
  PRODUCER_CONTRACT_MINOR,
  PRODUCER_REJECT_REASONS,
} from "./contracts/producer";
export type {
  ClaimDraft,
  ClaimDraftKind,
  ClaimDiagnostic,
  ClaimSummary,
  DroppedDraft,
  DroppedDraftReason,
  ExtractResponse,
  ModelUsage,
  ProduceInput,
  ProduceResult,
  ProducerCapability,
  ProducerDiagnostic,
  DiagnosticShape,
  ProducerPort,
  QuotedEvent,
  RejectReason,
} from "./contracts/producer";
export {
  EXTRACTION_SYSTEM_PROMPT,
  EXTRACT_BATCH,
  EXTRACT_INPUT_CHARS,
  MODEL_PRODUCER_DESCRIPTOR,
  MODEL_PRODUCER_ID,
  MODEL_PRODUCER_V2_DESCRIPTOR,
  MODEL_PRODUCER_V2_ID,
  admitExtractedClaims,
  buildExtractionMessages,
  createModelProducerPort,
  createModelProducerV2Port,
  escapeFenceText,
  hasFenceLeak,
  newFenceNonce,
  parseExtractResponse,
  registerModelProducerPort,
  registerModelProducerV2Port,
} from "./producer";
export type { ProducerV2Port, ProduceInputV2, ProduceResultV2 } from "./contracts/producer-v2";
export { PRODUCER_V2_CONTRACT } from "./contracts/producer-v2";
export type {
  ExtractionBatch,
  ModelProducerConfig,
  ModelProducerOptions,
  ModelProducerPort,
  ParseExtractResult,
} from "./producer";
export {
  NOTIFIER_CAPABILITIES,
  NOTIFIER_CONTRACT,
  NOTIFIER_CONTRACT_MINOR,
} from "./contracts/notifier";
export type {
  Notification,
  NotificationReceipt,
  NotifierCapability,
  NotifierPort,
} from "./contracts/notifier";
export {
  CANON_STORE_CONTRACT,
  JOURNAL_STORE_CONTRACT,
  LEDGER_STORE_CONTRACT,
  STORAGE_CAPABILITIES,
  STORAGE_CONTRACT_MINOR,
} from "./contracts/storage";
export type {
  CanonStoreEntry,
  CanonStorePort,
  CanonStoreWrite,
  CanonStoreWriteResult,
  JournalRecord,
  JournalStorePort,
  LedgerAppendResult,
  LedgerStorePort,
  StorageCapability,
  StoragePort,
  StoreAbsenceProof,
  StoreMutationReport,
} from "./contracts/storage";
export {
  SURFACE_CAPABILITIES,
  SURFACE_CONTRACT,
  SURFACE_CONTRACT_MINOR,
} from "./contracts/surface";
export type {
  SurfaceCapability,
  SurfacePort,
  SurfacePrincipal,
  SurfaceRequest,
  SurfaceResponse,
} from "./contracts/surface";
export {
  WORLD_VOCABULARY,
  WORLD_VOCABULARY_PREDICATES,
  WORLD_VOCABULARY_SCHEMA,
  getWorldVocabularySpec,
  isWorldVocabularyPredicate,
} from "./contracts/world-vocabulary";
export type {
  WorldEndpointKind,
  WorldObjectKind,
  WorldVocabularyPredicate,
  WorldVocabularySpec,
} from "./contracts/world-vocabulary";
export {
  RemotePortClient,
  connectRemotePort,
  createRemoteRetrievalPort,
  decodeRemoteValue,
  encodeRemoteValue,
  remoteDescribePath,
  remoteMethodPath,
  remoteMethodPrefix,
} from "./contracts/remote";
export type {
  RemoteEndpoint,
  RemotePortOptions,
} from "./contracts/remote";
export {
  CONFORMANCE_FAMILIES,
  conformanceContext,
  runContractConformance,
  runDrivenConformance,
  runEmbeddingConformance,
  runLlmConformance,
  runNotifierConformance,
  runProducerConformance,
  runRetrievalConformance,
  runStorageConformance,
  runSurfaceConformance,
  runSystemOneConformance,
} from "./contracts/conformance";
export type {
  ConformanceContext,
  ConformanceDeletionProof,
  ConformanceDriver,
  ConformanceFamily,
  ConformanceFamilyStatus,
  ConformanceFixtures,
  ConformanceHarness,
  ConformanceReport,
  ContractConformanceDefinition,
  DrivenConformanceHarness,
  EmbeddingConformanceHarness,
  LlmConformanceHarness,
  NotifierConformanceHarness,
  ProducerConformanceHarness,
  RetrievalConformanceFixtures,
  RetrievalConformanceHarness,
  StorageConformanceHarness,
  SurfaceConformanceHarness,
  SystemOneConformanceHarness,
} from "./contracts/conformance";
export {
  KIZUKI_ERROR_CODES,
  KizukiError,
  isKizukiErrorCode,
} from "./contracts/errors";
export type { KizukiErrorCode, KizukiErrorOptions } from "./contracts/errors";

export {
  OAUTH_STATE_SCHEMA,
  OAuthError,
  OAuthSession,
  buildAuthorizationUrl,
  buildPkce,
  encodeOAuthState,
  parseOAuthState,
  parseTokenResponse,
  pkceChallenge,
  refreshTokens,
  revokeToken,
  signInWithBrowser,
} from "./auth";
export type {
  LoopbackListener,
  OAuthErrorCode,
  OAuthProvider,
  OAuthSessionInit,
  OAuthState,
  OAuthTransport,
  Pkce,
  SignInOptions,
  StatePersister,
  TokenSet,
} from "./auth";
export { loopbackTransport } from "./auth/loopback";

export {
  CORRECTION_MATCH_MIN,
  CORRECTION_MAX_PAGES,
  CORRECT_ERROR_CODES,
  CorrectError,
  OWNER_CONNECTOR_ID,
  bumpClaimsEpoch,
  correct,
  getClaimsEpoch,
  initClaimsEpoch,
  objectFromStatement,
  sourceRecordId,
  unifiedDiff,
} from "./correction";
export type {
  CorrectErrorCode,
  CorrectInput,
  CorrectIo,
  CorrectResult,
} from "./correction";

export { doctorVault } from "./vault/doctor";
export type { DoctorPageResult, DoctorVaultResult } from "./vault/doctor";
export { parseFrontmatter, serializePage } from "./vault/frontmatter";
export type { VaultPage } from "./vault/frontmatter";
export {
  DOCTRINE_VERSION,
  INIT_JOURNAL_SCHEMA,
  VAULT_DIR_MODE,
  VAULT_FILE_MODE,
  VAULT_INIT_ERROR_CODES,
  VaultInitError,
  assertVaultControl,
  hardenLedgerFile,
  initVault,
  inspectDoctrineFiles,
  inspectVaultControl,
  readInitJournal,
} from "./vault/init";
export type {
  ControlPathReport,
  DoctrineFileReport,
  DoctrineFileState,
  InitInventory,
  InitJournal,
  InitJournalAdopt,
  InitVaultOptions,
  InitVaultResult,
  VaultInitErrorCode,
} from "./vault/init";
export {
  CANONICAL_FRONTMATTER_KEYS,
  MAX_FRONTMATTER_ARRAY_ITEMS,
  MAX_FRONTMATTER_STRING_CHARS,
  PAGE_SENSITIVITIES,
  PAGE_STATUSES,
  PAGE_TAINTS,
  PAGE_TYPES,
  validateFrontmatterValue,
  validatePage,
} from "./vault/schema";
export type {
  PageSensitivity,
  PageStatus,
  PageTaint,
  PageType,
} from "./vault/schema";
export { WRITERS, archiveRelPath, isWriter } from "./vault/write";
export type { CanonWriteCapability, Writer } from "./vault/write";

export {
  BudgetExhausted,
  CANON_SCHEMA_VERSION,
  CANON_WRITE_BUDGETS,
  CanonWriteError,
  CanonRecoveryError,
  UndoError,
  PAGE_ACTIONS,
  RECEIPTS_PATH,
  RECEIPT_KINDS,
  applyCanonV4,
  applyCanonWrite,
  CanonPageUnreadable,
  chooseCandidate,
  createBudgetTracker,
  getCanonReceipt,
  getCanonReceiptRecord,
  countCanonReceipts,
  initCanon,
  inspectPageIndex,
  inspectCanonRecovery,
  inspectCanonRecoveryDetail,
  canonRecoveryNextStep,
  readCanonRecoveryHold,
  latestReceiptForPage,
  laterReceiptsForPage,
  listAuditReceipts,
  listCanonReceipts,
  nextReceiptForPage,
  ownerEdited,
  pageRelPath,
  parseReceiptLine,
  readReceiptsLog,
  rebuildPageIndex,
  receiptsForClaim,
  recoverCanonWrites,
  retryCanonProjectionObligations,
  resolveTarget,
  undoReceipt,
} from "./canon";
export type {
  ApplyCanonWriteOptions,
  AuditListOptions,
  AuditReceipt,
  BudgetLimits,
  BudgetTracker,
  BudgetUsage,
  CanonIo,
  CanonReceipt,
  CanonRecoveryDetail,
  CanonRecoveryHold,
  CanonRecoveryReport,
  CanonRecoverySummary,
  CanonStageInspection,
  CanonStageRecoveryRecord,
  CanonWriteBudget,
  CanonWriteErrorCode,
  EditReason,
  ListCanonReceiptsOptions,
  PageAction,
  PageCandidate,
  PageIndexEntry,
  ReceiptKind,
  RetrievalOpRef,
  TargetDecision,
  UndoErrorCode,
  UndoReceiptOptions,
} from "./canon";
export type { WritePageOptions } from "./vault/write";
export {
  MAX_CANON_DEPTH,
  MAX_CANON_PAGES,
  MAX_CANON_PAGE_BYTES,
  MAX_CANON_WALK_BYTES,
  SCAN_FAILURE_CODES,
  isLiveCanonPage,
  listCanonPages,
  listCanonPagesReport,
} from "./vault/pages";
export type {
  CanonPage,
  CanonPageReport,
  ScanFailureCode,
  SkippedPage,
} from "./vault/pages";
export type { CanonCapacity, CanonCapacityState } from "./vault/canon-limits";
export { readDerivedMeta, stampDerived } from "./derived-meta";
export type {
  DerivedLayer,
  DerivedMeta,
  DerivedStamp,
  DerivedStatus,
} from "./derived-meta";

export { canonicalSerialize, computeContentHash } from "./util/hash";
export { compareRfc3339 } from "./agents/time";
export { isRfc3339 } from "./util/time";
export { isUlid, ulid } from "./util/ulid";
export { isNonEmptyString, isPlainObject } from "./util/validate";
export type { ValidationResult } from "./util/validate";

export { inspectOpenLedgerHealth as inspectLedgerHealth } from "./ledger/db";
export {
  LEDGER_BUSY_TIMEOUT_MS,
  LEDGER_DOCTOR_ROW_CAP,
  LEDGER_ID_MAX,
  LEDGER_KIND_MAX,
  MAX_READ_SINCE,
  REPLAY_PAGE_SIZE,
} from "./ledger/limits";
export {
  LEDGER_STORE_ERROR_CODES,
  LedgerStoreError,
  isLedgerStoreError,
} from "./ledger/errors";
export {
  readCheckpoint,
  readRailCursor,
  writeRailCursor,
} from "./ledger/checkpoints";
export {
  accept,
  count,
  countSince,
  latestLedgerCursor,
  normalizeReplayFilter,
  readSince,
  replay,
  replayLive,
} from "./ledger/ledger";
export type {
  AcceptDependencies,
  AcceptErrorKind,
  AcceptResult,
  LedgerCursor,
  LedgerPage,
  ReplayFilter,
} from "./ledger/ledger";
export type { LedgerHealth, LedgerHealthFailure } from "./ledger/integrity";
export {
  PURGE_CONNECTOR_ID_MAX,
  PURGE_ERROR_CODES,
  PURGE_PREVIEW_ID_LIMIT,
  PURGE_REASON_MAX_BYTES,
  PURGE_SLA_SECONDS,
  PURGE_SCHEMA_VERSION,
  PurgeError,
  applyPurgeV5,
  createVaultFts5Port,
  inspectPurgeHealth,
  isHeld,
  listHistoricalConnectorIds,
  normalizePurgeReason,
  previewPurge,
  purgeNeedsCompletion,
  readHolds,
  resolvePurgeConnectorId,
  resumePendingPurges,
  resumePurge,
  runPurge,
  verifyPurge,
} from "./ledger/purge";
export { PURGE_STORE_NAMES } from "./ledger/purge-stores";
export type { PurgeErasure, PurgeStoreName, PurgeStoreProof } from "./ledger/purge-stores";
export { findPurgeSuppression, liftPurgeSuppressions, listPurgeSuppressions } from "./ledger/purge-suppression";
export type { PurgeSuppression } from "./ledger/purge-suppression";
export type {
  CanonHold,
  PurgeErrorCode,
  PurgeFilter,
  PurgeHealth,
  PurgeHealthFailure,
  PurgeOp,
  PurgeOperationResult,
  PendingPurgeReport,
  PurgeOutcome,
  PurgePhaseOptions,
  PurgePreview,
  PurgeProof,
  PurgeReceipt,
  PurgeRewriteRef,
  PurgeRunOptions,
  PurgeStorePresence,
  PurgeVerifyReport,
} from "./ledger/purge";
export {
  LedgerError,
  disconnect,
  getCheckpoint,
  getConnection,
  inspectCheckpoints,
  inspectConnections,
  listCheckpoints,
  listConnectionRuns,
  listConnections,
  registerConnection,
  requireActiveConnection,
} from "./ledger/connections";
export type {
  Checkpoint,
  Connection,
  ConnectionConfig,
  ConnectionRun,
  ConnectionRunStatus,
  Inspected,
} from "./ledger/connections";
export { cursorStoreDeltaError, cursorStoreOverflow, readCursorStore } from "./ledger/cursor-store";
export { scopedSecretResolver } from "./ledger/secret-scope";
export { assertConnectorBrowserUrl, guardedSignInIo } from "./ledger/sign-in-guard";
export { DeadlineError, withDeadline, withAbortSignal } from "./util/deadline";
export { sha256Hex } from "./util/hash";
export {
  ConnectionStateStore,
  createConnectionStateReader,
  CONNECTION_CONFIG_SCHEMA,
  MAX_CONNECTION_STATE_BYTES,
} from "./ledger/connection-state";
export type { ConnectionStateReader } from "./ledger/connection-state";
export { enrollConnection } from "./ledger/enroll";
export { createStatePersister } from "./ledger/state-persister";
export type { StatePersisterHandle } from "./ledger/state-persister";
export { isSecretRef, parseSecretRef } from "./contracts/secret-ref";
export type { SecretRef, SecretRefScheme } from "./contracts/secret-ref";
export type { DrainSlice, RunResult, RunToCompletionOptions } from "./ingest/run";
export type { SourceTombstoneContext } from "./canon/source-tombstone";
export {
  DEFAULT_MAX_BATCHES,
  runBackfill,
  runBatch,
  runSync,
  runToCompletion,
} from "./ingest/run";
export {
  MASS_WITHDRAWAL_FLOOR,
  MASS_WITHDRAWAL_SHARE,
  MASS_WITHDRAWAL_STATE,
  massWithdrawalDetail,
  massWithdrawalHeld,
  massWithdrawalHoldOf,
  parseMassWithdrawalDetail,
} from "./ingest/withdrawal-hold";
export type { MassWithdrawalHold } from "./ingest/withdrawal-hold";
export {
  DETERMINISTIC_PRODUCER_BUDGET,
  produceForEvent,
  proposalsForEvent,
} from "./staging/producers";
export { MAX_PROPOSAL_BODY_CHARS } from "./staging/proposals";
export type { DeterministicProduceResult } from "./staging/producers";
export { BACKUP_SCHEMA, exportVault, restoreVault, verifyBackup } from "./export";
export { SNAPSHOT_SCHEMA, backupVault, exclusionWarnings, isSnapshotBackup, restoreSnapshot, verifySnapshot } from "./snapshot";
export type { BackupOptions, SnapshotExclusions, SnapshotManifest, SnapshotRestoreReport } from "./snapshot";
export type {
  BackupSchemaVersions,
  BackupSnapshot,
  ExportManifest,
  ExportManifestEntry,
  ExportOptions,
  PortableLocalAdapter,
  RestoreOptions,
  RestoreReport,
} from "./export";

export type {
  DocScope,
  SearchHit,
  SearchOptions,
  SearchRebuildResult,
  SearchResult,
} from "./search";

export type {
  GraphEdge,
  GraphEdgeKind,
  GraphRebuildResult,
  NeighborOptions,
  NeighborResult,
} from "./graph";

export type { TimelineEntry, TimelineOptions } from "./query";

export type { DerivedRebuildResult } from "./derived";

export { diffLines } from "./util/diff";
export type { DiffLine } from "./util/diff";

export {
  AGENT_SCHEMA_VERSION,
  AgentEnrollmentError,
  DEFAULT_DENY_CLASSES,
  DEFAULT_GRANT,
  EVENT_CLASSES,
  LIFECYCLE_ACTIONS,
  MAX_AUDIT_PAGE,
  MAX_RATE_LIMIT_PER_MINUTE,
  OWNER,
  OWNER_AGENT_GRANT,
  SENSITIVITY_ORDER,
  TOOLS,
  addAgent,
  amendAgentGrant,
  authenticateAgentCredential,
  readAgentCredentialToken,
  applyAgentsV9,
  authenticate,
  authorize,
  checkRate,
  denyClassesOf,
  filterServable,
  getAgent,
  initAgents,
  inspectAgents,
  isSensitivity,
  listAudit,
  listAuditPage,
  listAgents,
  listQuarantinedAgents,
  recordAudit,
  enrollAgent,
  enrollAppAgent,
  previewAgentEnrollment,
  revokeAgentEnrollment,
  reserveAudit,
  resolvePrincipal,
  revokeAgent,
  rotateToken,
  setGrant,
  shapeArguments,
  toolAllowed,
} from "./agents";
export type {
  Agent,
  AgentFinding,
  AgentEnrollmentRequest,
  AgentGrantRequest,
  AgentGrantResult,
  AgentInventoryEntry,
  AgentEnrollmentErrorCode,
  AgentEnrollmentResult,
  AppAgentEnrollmentRequest,
  AppAgentEnrollmentResult,
  AuditDenial,
  AuditItem,
  AuditPage,
  AuditRow,
  DenyReason,
  EventClass,
  Grant,
  LifecycleAction,
  Principal,
  Sensitivity,
  Servable,
  Tool,
} from "./agents";

export {
  SENSITIVITY_ERROR_CODES,
  SENSITIVITY_SCHEMA_VERSION,
  SOURCE_CLASSES,
  SOURCE_CLASS_POLICY,
  SensitivityError,
  applyConnectionSensitivity,
  applySensitivityV6,
  connectorSensitivityFor,
  getConnectorSensitivity,
  initSensitivity,
  labelClaimSensitivity,
  parseSensitivity,
  policyForConnector,
  policyForSourceClass,
  policyFromManifest,
  raiseConnectorSensitivityFloor,
  resolveSensitivity,
  seedConnectorSensitivity,
  sensitivityOrPrivate,
  sourceClassForConnector,
  stricter,
} from "./sensitivity";
export type {
  ConnectorSensitivity,
  ResolveSensitivityInput,
  SensitivityErrorCode,
  SensitivityPolicy,
  SensitivityRefinement,
  SensitivityResolution,
  SensitivitySetBy,
  SourceClass,
} from "./sensitivity";

export {
  CanonUnreadableError,
  ENTITY_TYPES,
  ENVELOPE_SCHEMA,
  ServeError,
  scopedWriterRefusal,
  dispatchServeTool,
  gate,
  PACKET_PURPOSES,
  PACKET_SECTIONS,
  serveContextPacket,
  serveCorrect,
  serveEntities,
  serveGetPage,
  serveGraph,
  serveHealth,
  servePropose,
  serveSearch,
  serveTimeline,
  serveWorldView,
  WorldViewError,
  isWorldWireToken,
  readWorldView,
} from "./serving";
export type {
  CanonChunk,
  ContextPacketArgs,
  ContextPacketData,
  SessionEmptyReason,
  SessionReport,
  SessionSection,
  SessionSectionReport,
  CorrectArgs,
  CorrectData,
  CorrectTarget,
  Denied,
  EntitiesArgs,
  EntitiesData,
  Envelope,
  GetPageArgs,
  GraphArgs,
  GraphData,
  HealthData,
  PacketPurpose,
  PacketSection,
  ProposeArgs,
  ProposeData,
  QuotedChunk,
  QuotedPageChunk,
  RewrittenPage,
  SearchArgs,
  SearchData,
  ServeContext,
  SubjectLabel,
  SubjectLabelDegradation,
  Served,
  TimelineArgs,
  TimelineExpandData,
  WorldKnownAt,
  WorldObjectRef,
  WorldReadInput,
  WorldReadResult,
  WorldViewEnvelope,
  WorldSnapshotRef,
  WorldValidQuery,
} from "./serving";

export {
  CALIBRATION_BAND,
  CONFIDENCE_SPREAD_MIN,
  CRASH_POINTS,
  DEFAULT_RAILS,
  DEFAULT_SERVE_CONFIG,
  EMPTY_STREAK,
  FILE_NOTIFIER_ID,
  HEARTBEAT_SECONDS,
  InjectedCrash,
  LEASE_RECLAIM_HEARTBEATS,
  RAIL_IDS,
  RETRIEVAL_SLA_SECONDS,
  RUN_RECEIPTS_PATH,
  RUN_RECEIPT_RETENTION_DAYS,
  SERVE_INTENT_PATH,
  SERVE_PID_PATH,
  SERVE_SCHEMA_VERSION,
  SERVE_SURFACE_ID,
  SERVE_TOKEN_PATH,
  SUPERVISOR_KINDS,
  ServeDaemonError,
  VAULT_ID_PATH,
  WRITER_LEASE,
  acquireLease,
  addDailyBudget,
  applyServeV7,
  briefPath,
  budgetDay,
  createFileNotifier,
  createServeSurfacePort,
  describeSupervisorNone,
  detectSupervisorKind,
  dueRails,
  emptyRunTotals,
  ensureVaultId,
  getRunReceipt,
  heartbeatLease,
  initServe,
  inspectServeDoctor,
  installServeService,
  isCrashPoint,
  isRailId,
  isServeIntent,
  launchdLabel,
  launchdPlistPath,
  listDailyBudget,
  listRunReceipts,
  listSchedules,
  loadConfiguredModelRef,
  loadEmbeddingSelection,
  loadServeConfig,
  orphanJournalReceipts,
  persistRunReceipt,
  pidAlive,
  pruneRunReceipts,
  queryServeService,
  readBootId,
  readDailyBudget,
  readLease,
  readRunReceiptsLog,
  readServeIntent,
  readServeEndpoint,
  readServePid,
  readServeProcessMarker,
  requestServeStop,
  retrySkippedRecords,
  ServeStopError,
  type ServeStopResult,
  readVaultId,
  realSupervisorHost,
  reclaimDeadLease,
  recoverRunJournal,
  redactReceiptError,
  releaseLease,
  renderLaunchdPlist,
  renderSystemdUnit,
  runRail,
  runServeDaemon,
  runServeOnce,
  runWritePass,
  runCanonWritePass,
  seedSchedules,
  serveExecHint,
  servePidPath,
  serveStatus,
  startServeHttp,
  systemdUnitName,
  systemdUnitPath,
  thisProcess,
  uninstallServeService,
  writeServeIntent,
} from "./serve";
export type {
  CalibrationDoctor,
  CrashPoint,
  ExtractionProducerPort,
  LeaseAcquireResult,
  LeaseProcess,
  LeaseRow,
  LeaseState,
  ModelDoctor,
  RailDoctor,
  RailHooks,
  RailHooksV2,
  RailRefreshReport,
  RailRuntime,
  RailRuntimeContext,
  RailRuntimeV2,
  RailId,
  RailSpec,
  RailSyncDrain,
  RailSyncResult,
  RunRailOptions,
  RunRailOptionsV2,
  RunReceipt,
  RunExecution,
  RunStatus,
  ScheduleRow,
  ServeConfig,
  ServeDaemonOptions,
  ServeDaemonOptionsV2,
  ServeDoctorOptions,
  ServeDoctorReport,
  ServeEndpoint,
  ServeHttpHandle,
  ServeHttpOptions,
  ServeIntent,
  ServeStatus,
  ServeSurfaceOptions,
  StoreDoctor,
  SupervisorHost,
  SupervisorKind,
  SupervisorLastExit,
  SupervisorState,
  SupervisorStatus,
  UnitSpec,
  WritePassOptions,
  WritePassResult,
} from "./serve";

export { bindConfiguredEmbedding } from "./retrieval/embedding-host";
export { loadConfiguredRetrieval, persistConfiguredRetrieval, readRetrievalPortState, readRetrievalEngineSpace, readRetrievalEngineRefusal, editRetrievalPortToml } from "./retrieval/config";
export type { ConfiguredRetrieval, RetrievalPortState } from "./retrieval/config";
export { tryAdvisoryFileLock } from "./util/advisory-file-lock";
export type { AdvisoryFileLock } from "./util/advisory-file-lock";

export {
  countRetrievalDocuments,
  readRetrievalDocuments,
  rebuildRetrieval,
  resolveRebuildBudget,
  DEFAULT_REBUILD_BUDGET,
} from "./retrieval/rebuild";
export type { RebuildBudget } from "./retrieval/rebuild";
export { planFullReembed, embeddingThroughputFromReceipts, formatReembedRefusal } from "./retrieval/reembed";
export type { ReembedPlan } from "./retrieval/reembed";
export { claimRetrievalDoc } from "./claims/store";
export { countCaptureFanout, isCaptureFanoutSkip } from "./claims/capture-fanout";
export type { CaptureFanoutCounts } from "./claims/capture-fanout";

export { ESTATE_IMPORT_LIMITS } from "./contracts/estate-import";
export type { EstateIssueCode, EstateImportIssue, EstateImportMapping, EstateImportReport, EstateSlice, EstateRecord, EstateAuthorization } from "./contracts/estate-import";
export { EstateImportError, planEstateImport } from "./import/estate";
export {
  asLeaseHeld,
  LEASE_HELD_CODE,
  leaseHeldMessage,
  ledgerLeaseHolder,
  LedgerLeaseHeldError,
  withLeaseHeldRefusal,
} from "./serve/lease-held";
export { isLedgerBusy } from "./ledger/busy";
export { evaluateQualification, QUALIFICATION_WINDOW_MS } from "./serve/qualification";
export type { QualificationProfile, QualificationRail, QualificationReceipt, QualificationProcess, QualificationSample } from "./serve/qualification";

export { DECLARED_RETENTION_CLASSES, EXTERNAL_RETENTION_CLASSES, retentionAccepted, consentsToJudge, SOURCE_PURPOSES, SOURCE_FIELDS, SourceGrantError, sourcePolicyEpoch, sourceCaptureAdmission, inspectSourceGrant, setSourceGrant, revokeSourceGrant, resumeSourceRevocation, bindLocalSourcePort, bindSourceModelPort, bindSourceJudgePort, bindEpochZeroProducerPort } from "./ledger/source-grants";
export type { ExternalRetention, DeclaredRetention, SourcePurpose, SourceModelEgress, SourceGrantPolicy, SourceGrant, SourceGrantRequest, SourceGrantReceipt, SourceAdmission } from "./ledger/source-grants";

export type { OwnedSourceRetrievalInventory, OwnedSourceRetrievalStore, SourceStoreStatus } from "./ledger/source-stores";

export { openOwnedDirectory } from "./util/owned-directory";
export type { OwnedDirectory, OwnedDirectoryIdentity } from "./util/owned-directory";
export { openSourceChild, SourceReadError } from "./util/source-read";
export type { SourceReadFailure } from "./util/source-read";
export { inspectOwnerPageCorrectionTargets, inspectOwnerCorrectionPageCount } from "./serving/owner-correction-targets";

export { AppModelSettingsError, readAppModelConfiguration, saveAppModelConfiguration, readAppManagedModelCredential, classifyAppModelCredential, readAppModelFileCredential } from "./serve/model-settings";
export type { AppModelSettingsFailure, AppModelDocument, AppModelCredentialChange, AppModelSettingsUpdate, AppModelConfigurationValidator } from "./serve/model-settings";
export { normalizeSourceModelEndpoint, normalizeSourceModelName } from "./ledger/source-grants";

export { replayEmptyExtractSegment, parseEmptySegmentReplayPlan, parseEmptySegmentReplaySupersessionPlan, ExtractReplayError, type EmptySegmentReplayPlan, type EmptySegmentReplaySupersessionPlan, type ExtractReplayPlan, type EmptySegmentReplayReceipt } from "./serve/extract-replay";
export { backfillSourceWindow, sourceBackfillSnapshot, parseSourceBackfillPlan, SourceBackfillError,
  type SourceBackfillPlan, type SourceBackfillResult } from "./serve/source-backfill";
export { modelProducerInputTokenOverhead, modelProducerFingerprint } from "./producer/fingerprint";

export {
  MemoryHistoryError,
  createMemorySnapshot,
  diffMemoryState,
  listMemoryHistory,
  revertMemoryBatch,
} from "./canon/history";
export type {
  CreateMemorySnapshotOptions,
  ListMemoryHistoryOptions,
  MemoryClaimDiff,
  MemoryHistoryEntry,
  MemoryHistoryErrorCode,
  MemoryPageDiff,
  MemorySnapshot,
  MemoryStateDiff,
  ResolvedMemoryRef,
  RevertMemoryBatchOptions,
  RevertMemoryBatchResult,
} from "./canon/history";

export {
  DEFAULT_CONNECTION_RUNS_KEEP,
  pruneConnectionRuns,
} from "./ledger/connections";

export {
  ChunkBudgetError,
  ChunkEmbeddingCache,
  DEFAULT_PPR_DAMPING,
  DEFAULT_PPR_EPS,
  DEFAULT_PPR_MAX_ITER,
  DEFAULT_RRF_K,
  HYBRID_RETRIEVAL_DESCRIPTOR,
  HYBRID_RETRIEVAL_ENGINE_REL,
  HYBRID_RETRIEVAL_ID,
  HybridRetrievalPort,
  INT8_PREFILTER_THRESHOLD,
  KIND_BIT,
  NATIVE_RETRIEVAL_STORE_REL,
  NativeRetrievalDb,
  NormalizedVectorSlab,
  PPR_MAX_NODES,
  TRIGRAM_SIMILARITY_THRESHOLD,
  buildSparseTransition,
  chunkContentHash,
  chunkDocumentDeterministic,
  chunkDocumentDeterministic as chunkDocumentStructured,
  chunkTextHash,
  compareDocIdAsc,
  convexMinMaxFusion,
  createHybridRetrievalPort,
  decayBfsExpand,
  decodeFloat32Blob,
  detectChunkMode,
  encodeFloat32Blob,
  eraseOwnedHybridGeneration,
  exceedsPprSizeGate,
  extractTrigrams,
  l2NormalizeInto,
  personalizedPageRank,
  personalizedPageRank as runPpr,
  reciprocalRankFusion,
  registerHybridRetrievalPort,
  runPprScoresArray,
  runPprWithMatrix,
  trigramSimilarity,
  validateHybridGeneration,
  weightedRrfFusion,
} from "./retrieval";
export type {
  ChunkMode,
  ChunkOptions,
  DeterministicChunk,
  FusedHit,
  HybridFusionMode,
  HybridLaneWeights,
  HybridRetrievalOptions,
  LaneHit,
  NativeCandidateRow,
  NativeChunkingParams,
  NativeCorpusSize,
  NativeHealthCounts,
  NativePendingRow,
  NativeStoredEdge,
  PprConfig,
  PprEdge,
  PprRunResult,
  ResolvedChunkMode,
  SparseTransition,
  SqlQueryRows,
  VectorSearchFilter,
  VectorSearchHit,
  VectorSearchResult,
  VectorSlabEntry,
  WeightedLane,
} from "./retrieval";
