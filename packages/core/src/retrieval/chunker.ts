/**
 * Deterministic content-addressed chunker and embedding sidecar cache.
 *
 * Supports heading-aware Markdown, code-symbol-aware source files,
 * conversation-turn-aware transcripts, and plain token-window splitting.
 * Content hashes key the sidecar cache on (embedding_space, sha256(chunk))
 * so unchanged text and metadata-only edits incur zero redundant embed calls.
 */

import { PortError } from "../contracts/ports";
import type { RetrievalDoc } from "../contracts/retrieval";
import { sha256Hex } from "../util/hash";

export type ChunkMode = "auto" | "markdown" | "code" | "conversation" | "plain";
export type ResolvedChunkMode = Exclude<ChunkMode, "auto">;

export interface DeterministicChunk {
  readonly chunk_id: string;
  readonly doc_id: string;
  readonly index: number;
  readonly text: string;
  /** SHA-256 of the raw chunk text alone. */
  readonly text_hash: string;
  /** SHA-256 of framed [title, chunk_text] matching embedDocs input framing. */
  readonly content_hash: string;
  readonly mode: ResolvedChunkMode;
  readonly heading?: string;
}

export interface ChunkOptions {
  readonly tokens?: number;
  readonly overlap?: number;
  readonly mode?: ChunkMode;
  readonly countTokens?: (text: string) => number;
  readonly maxChunks?: number;
  readonly preserveHeadingContext?: boolean;
}

export class ChunkBudgetError extends PortError {
  constructor(readonly limit: number) {
    super("budget_exhausted", `document exceeds ${limit} retrieval chunks`, false);
  }
}

export function chunkTextHash(text: string): string {
  return sha256Hex(text);
}

/**
 * Framed content hash incorporating document title and chunk body.
 * Metadata-only edits (subjects, authority, updated_at, provenance) preserve
 * the exact same content hash, while title or body edits invalidate it.
 */
export function chunkContentHash(text: string, title = ""): string {
  return sha256Hex(JSON.stringify([title, text]));
}

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const FENCE_RE = /^\s*(```|~~~)/;
const CODE_SYMBOL_RE =
  /^(?:export\s+(?:default\s+)?)?(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const\s+\w+\s*=\s*(?:async\s*)?\(|def\s+\w+|fn\s+\w+|struct\s+\w+|impl\b|trait\s+\w+|module\s+\w+)/;
const CONVERSATION_TURN_RE =
  /^(?:\[[^\]]{4,40}\]\s+)?(?:User|Assistant|System|Human|AI|Speaker\s*\d+|[A-Z][a-zA-Z0-9_.-]{1,24}):\s+/;

export function detectChunkMode(text: string): ResolvedChunkMode {
  const lines = text.split("\n");
  let headings = 0;
  let codeSymbols = 0;
  let turns = 0;
  let inFence = false;

  for (const line of lines) {
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (HEADING_RE.test(line)) headings += 1;
    if (CODE_SYMBOL_RE.test(line)) codeSymbols += 1;
    if (CONVERSATION_TURN_RE.test(line)) turns += 1;
  }

  if (turns >= 2 && turns >= headings && turns >= codeSymbols) {
    return "conversation";
  }
  if (headings >= 1 && headings >= codeSymbols) {
    return "markdown";
  }
  if (codeSymbols >= 2) {
    return "code";
  }
  return "plain";
}

function defaultCountTokens(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  let count = 0;
  let inWord = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    const space = code === 32 || code === 9 || code === 10 || code === 13;
    if (space) {
      inWord = false;
    } else if (!inWord) {
      inWord = true;
      count += 1;
    }
  }
  return count;
}

function splitPlainWords(
  text: string,
  size: number,
  overlap: number,
  maxChunks: number,
): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [""];
  const chunks: string[] = [];
  for (let start = 0; start < words.length; ) {
    if (chunks.length >= maxChunks) throw new ChunkBudgetError(maxChunks);
    const end = Math.min(words.length, start + size);
    chunks.push(words.slice(start, end).join(" "));
    if (end === words.length) break;
    start = Math.max(start + 1, end - overlap);
  }
  return chunks;
}

/** Count complete spans using caller tokenizer and cut only at Unicode boundaries. */
function splitByTokenizer(
  text: string,
  size: number,
  overlap: number,
  count: (text: string) => number,
  maxChunks: number,
): string[] {
  if (text.length === 0) return [""];
  const offsets = new Uint32Array(text.length + 1);
  let length = 0;
  let offset = 0;
  for (const character of text) {
    offsets[length++] = offset;
    offset += character.length;
  }
  offsets[length] = offset;
  const span = (start: number, end: number) => text.slice(offsets[start], offsets[end]);
  const chunks: string[] = [];

  for (let start = 0; start < length; ) {
    if (chunks.length >= maxChunks) throw new ChunkBudgetError(maxChunks);
    let low = start;
    let high = length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (count(span(start, middle)) <= size) low = middle;
      else high = middle - 1;
    }
    let end = low;
    if (end === start) {
      throw new PortError("budget_exhausted", "one character exceeds the embedding chunk budget", false);
    }
    if (end < length) {
      for (let at = end; at > start + 1; at -= 1) {
        if (/\s/u.test(span(at - 1, at))) {
          end = at;
          break;
        }
      }
    }
    chunks.push(span(start, end).trim());
    if (end === length) break;
    low = start + 1;
    high = end;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (count(span(middle, end)) <= overlap) high = middle;
      else low = middle + 1;
    }
    if (/\s/u.test(span(start, end))) {
      while (low < end && !/\s/u.test(span(low - 1, low))) low += 1;
    }
    start = low;
  }
  return chunks;
}

interface Section {
  readonly text: string;
  readonly heading?: string;
}

function splitMarkdownSections(text: string): Section[] {
  const lines = text.split("\n");
  const sections: Section[] = [];
  const headingStack: Array<{ level: number; text: string }> = [];
  let buffer: string[] = [];
  let currentHeading: string | undefined;
  let inFence = false;

  const flush = () => {
    const joined = buffer.join("\n").trim();
    if (joined.length > 0) {
      sections.push(currentHeading === undefined ? { text: joined } : { text: joined, heading: currentHeading });
    }
    buffer = [];
  };

  for (const line of lines) {
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      buffer.push(line);
      continue;
    }
    if (!inFence) {
      const match = HEADING_RE.exec(line);
      if (match !== null) {
        flush();
        const level = match[1]!.length;
        const headingText = match[2]!.trim();
        while (headingStack.length > 0 && headingStack[headingStack.length - 1]!.level >= level) {
          headingStack.pop();
        }
        headingStack.push({ level, text: headingText });
        currentHeading = headingStack.map((item) => item.text).join(" > ");
        buffer.push(line);
        continue;
      }
    }
    buffer.push(line);
  }
  flush();
  return sections.length === 0 ? [{ text: text.trim() }] : sections;
}

function splitCodeSections(text: string): Section[] {
  const lines = text.split("\n");
  const sections: Section[] = [];
  let buffer: string[] = [];

  const flush = () => {
    const joined = buffer.join("\n").trim();
    if (joined.length > 0) sections.push({ text: joined });
    buffer = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (i > 0 && CODE_SYMBOL_RE.test(line) && buffer.length > 0) {
      // Keep immediately preceding doc-comment lines attached to the new symbol.
      const attachedComments: string[] = [];
      while (buffer.length > 0) {
        const tail = buffer[buffer.length - 1]!.trim();
        if (tail.startsWith("//") || tail.startsWith("/*") || tail.startsWith("*") || tail.startsWith("*/") || tail.startsWith("#")) {
          attachedComments.unshift(buffer.pop()!);
        } else {
          break;
        }
      }
      flush();
      buffer.push(...attachedComments);
    }
    buffer.push(line);
  }
  flush();
  return sections.length === 0 ? [{ text: text.trim() }] : sections;
}

function splitConversationSections(text: string): Section[] {
  const lines = text.split("\n");
  const sections: Section[] = [];
  let buffer: string[] = [];

  const flush = () => {
    const joined = buffer.join("\n").trim();
    if (joined.length > 0) sections.push({ text: joined });
    buffer = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (i > 0 && CONVERSATION_TURN_RE.test(line) && buffer.length > 0) {
      flush();
    }
    buffer.push(line);
  }
  flush();
  return sections.length === 0 ? [{ text: text.trim() }] : sections;
}

function packSections(
  sections: readonly Section[],
  size: number,
  overlap: number,
  countTokens: ((text: string) => number) | undefined,
  maxChunks: number,
  preserveHeadingContext: boolean,
): Array<{ text: string; heading?: string }> {
  const measure = countTokens ?? defaultCountTokens;
  const out: Array<{ text: string; heading?: string }> = [];
  let pendingText = "";
  let pendingHeading: string | undefined;

  const pushChunk = (text: string, heading: string | undefined) => {
    if (out.length >= maxChunks) throw new ChunkBudgetError(maxChunks);
    out.push(heading === undefined ? { text } : { text, heading });
  };

  const flushPending = () => {
    if (pendingText.length > 0) {
      pushChunk(pendingText, pendingHeading);
      pendingText = "";
      pendingHeading = undefined;
    }
  };

  for (const section of sections) {
    const sectionTokens = measure(section.text);
    if (sectionTokens > size) {
      flushPending();
      const remainingBudget = Math.max(0, maxChunks - out.length);
      if (remainingBudget === 0) throw new ChunkBudgetError(maxChunks);
      const prefix =
        preserveHeadingContext && section.heading !== undefined
          ? `${section.heading}\n`
          : "";
      const prefixTokens = prefix.length > 0 ? measure(prefix) : 0;
      const bodyBudget = prefixTokens > 0 && prefixTokens < size ? size - prefixTokens : size;
      const effectiveOverlap = Math.min(overlap, Math.max(0, bodyBudget - 1));
      const subParts =
        countTokens !== undefined
          ? splitByTokenizer(section.text, bodyBudget, effectiveOverlap, countTokens, remainingBudget)
          : splitPlainWords(section.text, bodyBudget, effectiveOverlap, remainingBudget);
      for (let i = 0; i < subParts.length; i += 1) {
        const part = subParts[i]!;
        const withContext =
          i > 0 && prefix.length > 0 && prefixTokens < size && !part.startsWith(prefix)
            ? `${prefix}${part}`
            : part;
        pushChunk(withContext, section.heading);
      }
      continue;
    }

    if (pendingText.length === 0) {
      pendingText = section.text;
      pendingHeading = section.heading;
      continue;
    }

    const sameHeading = pendingHeading === section.heading;
    const candidate = `${pendingText}\n\n${section.text}`;
    if (sameHeading && measure(candidate) <= size) {
      pendingText = candidate;
    } else {
      flushPending();
      pendingText = section.text;
      pendingHeading = section.heading;
    }
  }
  flushPending();
  return out;
}

/**
 * Deterministically split a RetrievalDoc into content-addressed chunks.
 */
export function chunkDocumentDeterministic(
  doc: Pick<RetrievalDoc, "doc_id" | "title" | "text">,
  options: ChunkOptions = {},
): DeterministicChunk[] {
  const size = Math.max(1, Math.floor(options.tokens ?? 800));
  const overlap = Math.max(0, Math.min(size - 1, Math.floor(options.overlap ?? 120)));
  const maxChunks = options.maxChunks ?? Infinity;
  const preserveHeadingContext = options.preserveHeadingContext !== false;
  const requestedMode = options.mode ?? "auto";
  const resolvedMode: ResolvedChunkMode =
    requestedMode === "auto" ? detectChunkMode(doc.text) : requestedMode;

  let rawChunks: Array<{ text: string; heading?: string }>;
  if (doc.text.trim().length === 0) {
    rawChunks = [{ text: "" }];
  } else if (resolvedMode === "plain") {
    const parts =
      options.countTokens !== undefined
        ? splitByTokenizer(doc.text, size, overlap, options.countTokens, maxChunks)
        : splitPlainWords(doc.text, size, overlap, maxChunks);
    rawChunks = parts.map((text) => ({ text }));
  } else {
    const sections =
      resolvedMode === "markdown"
        ? splitMarkdownSections(doc.text)
        : resolvedMode === "code"
          ? splitCodeSections(doc.text)
          : splitConversationSections(doc.text);
    rawChunks = packSections(
      sections,
      size,
      overlap,
      options.countTokens,
      maxChunks,
      preserveHeadingContext,
    );
  }

  return rawChunks.map((entry, index) => ({
    chunk_id: `${doc.doc_id}#${index}`,
    doc_id: doc.doc_id,
    index,
    text: entry.text,
    text_hash: chunkTextHash(entry.text),
    content_hash: chunkContentHash(entry.text, doc.title),
    mode: resolvedMode,
    ...(entry.heading === undefined ? {} : { heading: entry.heading }),
  }));
}

/** Serialize a Float32Array to an owned little-endian Uint8Array BLOB for SQLite. */
export function encodeFloat32Blob(vector: Float32Array): Uint8Array {
  const copy = new Uint8Array(vector.byteLength);
  copy.set(new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength));
  return copy;
}

/** Deserialize a SQLite BLOB (Uint8Array / ArrayBufferView) back into a Float32Array. */
export function decodeFloat32Blob(blob: Uint8Array, expectedDims?: number): Float32Array {
  if (blob.byteLength % 4 !== 0) {
    throw new PortError("space_mismatch", "corrupt vector blob byte length", false);
  }
  const dims = blob.byteLength / 4;
  if (expectedDims !== undefined && dims !== expectedDims) {
    throw new PortError("space_mismatch", "vector blob dimensions do not match space", false);
  }
  const aligned = new ArrayBuffer(blob.byteLength);
  new Uint8Array(aligned).set(blob);
  return new Float32Array(aligned);
}

/**
 * Bounded in-memory LRU sidecar cache keyed by (embedding_space, content_hash).
 * For isolated callers only. The native store reads the current SQLite snapshot.
 */
export class ChunkEmbeddingCache {
  private readonly entries = new Map<string, Float32Array>();
  hits = 0;
  misses = 0;

  constructor(private readonly maxEntries = 16_384) {}

  private cacheKey(spaceId: string, contentHash: string): string {
    return `${spaceId}\0${contentHash}`;
  }

  get(spaceId: string, contentHash: string): Float32Array | undefined {
    const key = this.cacheKey(spaceId, contentHash);
    const value = this.entries.get(key);
    if (value === undefined) {
      this.misses += 1;
      return undefined;
    }
    this.hits += 1;
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(spaceId: string, contentHash: string, vector: Float32Array): void {
    const key = this.cacheKey(spaceId, contentHash);
    this.entries.delete(key);
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, new Float32Array(vector));
  }

  delete(spaceId: string, contentHash: string): boolean {
    return this.entries.delete(this.cacheKey(spaceId, contentHash));
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
