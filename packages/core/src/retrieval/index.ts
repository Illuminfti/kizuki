import { registerFts5RetrievalPort } from "./fts5";

export {
  FTS5_DOCUMENTS_SCHEMA,
  FTS5_RETRIEVAL_ENGINE_REL,
  FTS5_RETRIEVAL_SCHEMA,
  FTS5_RETRIEVAL_STORE_REL,
  UNLABELED_SENSITIVITY,
  initFts5RetrievalStore,
} from "./schema";
export {
  bareRetrievalId,
  isNamespacedRetrievalId,
  retrievalDocId,
  retrievalDocKind,
} from "./ids";
export {
  FTS5_RETRIEVAL_DESCRIPTOR,
  FTS5_RETRIEVAL_ID,
  Fts5RetrievalPort,
  createFts5RetrievalPort,
  eraseOwnedFts5Generation,
  registerFts5RetrievalPort,
} from "./fts5";
export type { Fts5AttachmentSearchOptions } from "./fts5";
export {
  ATTACHMENT_MODALITIES,
  ATTACHMENT_SUMMARY_CODE_POINTS,
  MAX_RAW_ATTACHMENT_SUMMARY_CHARS,
  THREAD_METADATA_KEYS,
  attachmentMatchesFilter,
  classifyAttachmentModality,
  eventMatchesThreadId,
  eventRetrievalText,
  extractThreadId,
  formatAttachmentSearchText,
  parseEventAttachments,
  parseIndexedAttachmentMarkers,
} from "./attachments";
export type {
  AttachmentFilter,
  AttachmentModality,
  AttachmentProvenance,
  AttachmentSourceInput,
  ExtractedAttachment,
  IndexedAttachmentMarker,
  ServedAttachment,
} from "./attachments";
export { eventRetrievalDoc, publishLedgerEvent } from "./events";
export {
  MAX_RERANK_CANDIDATES,
  RETRIEVAL_SENSITIVITY_CHOICE_CRITERIA,
  RETRIEVAL_SENSITIVITY_QUESTION_ID,
  mapSystemOneSensitivityChoice,
  rerankWithSystemOne,
  validateChoiceCriteriaDict,
} from "./systemone-rerank";
export type {
  RerankWithSystemOneInput,
  SystemOneRankedCandidate,
  SystemOneRerankCandidate,
  SystemOneRerankResult,
  SystemOneRerankSensitivity,
} from "./systemone-rerank";

export {
  DEFAULT_RRF_K,
  compareDocIdAsc,
  convexMinMaxFusion,
  reciprocalRankFusion,
  weightedRrfFusion,
} from "./fusion";
export type { FusedHit, LaneHit, WeightedLane } from "./fusion";
export {
  DEFAULT_PPR_DAMPING,
  DEFAULT_PPR_EPS,
  DEFAULT_PPR_MAX_ITER,
  PPR_MAX_NODES,
  buildSparseTransition,
  decayBfsExpand,
  exceedsPprSizeGate,
  personalizedPageRank,
  runPprScoresArray,
  runPprWithMatrix,
} from "./ppr";
export type {
  PprConfig,
  PprEdge,
  PprRunResult,
  SparseTransition,
} from "./ppr";
export {
  ChunkBudgetError,
  ChunkEmbeddingCache,
  chunkContentHash,
  chunkDocumentDeterministic,
  chunkTextHash,
  decodeFloat32Blob,
  detectChunkMode,
  encodeFloat32Blob,
} from "./chunker";
export type {
  ChunkMode,
  ChunkOptions,
  DeterministicChunk,
  ResolvedChunkMode,
} from "./chunker";
export {
  INT8_PREFILTER_THRESHOLD,
  KIND_BIT,
  NormalizedVectorSlab,
  l2NormalizeInto,
} from "./vector-index";
export type {
  VectorSearchFilter,
  VectorSearchHit,
  VectorSearchResult,
  VectorSlabEntry,
} from "./vector-index";
export {
  NATIVE_RETRIEVAL_STORE_REL,
  NativeRetrievalDb,
  TRIGRAM_SIMILARITY_THRESHOLD,
  canonicalJson,
  extractTrigrams,
  trigramSimilarity,
} from "./native-store";
export type {
  NativeCandidateRow,
  NativeChunkingParams,
  NativeCorpusSize,
  NativeHealthCounts,
  NativePendingRow,
  NativeStoredEdge,
  SqlQueryRows,
} from "./native-store";

registerFts5RetrievalPort();
