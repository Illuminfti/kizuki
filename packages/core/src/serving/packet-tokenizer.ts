import cl100kBase from "js-tiktoken/ranks/cl100k_base";

/** This packet's encoding, not a promise about the downstream model's tokenizer. */
export const PACKET_TOKENIZER_ID = "js-tiktoken@1.0.21/cl100k_base";

const PIECE_CACHE_MAX = 32_768;
const SEGMENT_CACHE_MAX = 4_096;
const EXACT_CACHE_MAX = 256;
const EXACT_CACHE_MAX_CHARS = 16_384;

let patRegexCached: RegExp | undefined;
let binRanks: RankTable | undefined;

const pieceCountCache = new Map<string, number>();
const segmentCountCache = new Map<string, number>();
const exactCountCache = new Map<string, number>();

function patRegex(): RegExp {
  patRegexCached ??= new RegExp(cl100kBase.pat_str, "ug");
  return patRegexCached;
}

type RankTable = { get(bin: string, from?: number, to?: number): number | undefined };

/**
 * The pinned cl100k_base is one "! 0 " line of 100,256 padded Base64 tokens.
 * Index the first quartet (three bytes) and exact byte length. The remaining
 * bytes stay in the bundled string, so no per-token Buffer or string is kept.
 * Bucket chains store rank + 1 to distinguish rank zero from an empty slot.
 */
function rankTable(): RankTable {
  if (binRanks !== undefined) return binRanks;
  const encoded = cl100kBase.bpe_ranks;
  const header = "! 0 ";
  const rankCount = 100_256;
  const maxBytes = 128;
  const keys = new Int32Array(rankCount + 1);
  const tails = new Uint32Array(rankCount + 1);
  const next = new Uint32Array(rankCount + 1);
  const heads = new Uint32Array(1 << 17);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const sextet = new Uint8Array(128); // Base64 padding "=" contributes zero bits.
  for (let i = 0; i < alphabet.length; i++) sextet[alphabet.charCodeAt(i)] = i;

  let entries = 0;
  for (let start = header.length; start < encoded.length;) {
    let end = encoded.indexOf(" ", start);
    if (end === -1) end = encoded.length;
    const padding = Number(encoded[end - 1] === "=") + Number(encoded[end - 2] === "=");
    const length = (end - start) * 3 / 4 - padding;
    if (!Number.isInteger(length) || length < 1 || length > maxBytes) throw new Error("Invalid cl100k_base rank");
    const key = sextet[encoded.charCodeAt(start)]! << 26 | sextet[encoded.charCodeAt(start + 1)]! << 20 |
      sextet[encoded.charCodeAt(start + 2)]! << 14 | sextet[encoded.charCodeAt(start + 3)]! << 8 | length;
    const slot = Math.imul(key, 0x9e3779b1) >>> 15;
    entries++;
    keys[entries] = key;
    tails[entries] = start + 4;
    next[entries] = heads[slot]!;
    heads[slot] = entries;
    start = end + 1;
  }
  if (!encoded.startsWith(header) || entries !== rankCount) throw new Error("Unexpected cl100k_base vocabulary");

  binRanks = {
    get(bin, from = 0, to = bin.length) {
      const length = to - from;
      if (length <= 0 || length > maxBytes) return undefined;
      const key = bin.charCodeAt(from) << 24 | (length > 1 ? bin.charCodeAt(from + 1) << 16 : 0) |
        (length > 2 ? bin.charCodeAt(from + 2) << 8 : 0) | length;
      const slot = Math.imul(key, 0x9e3779b1) >>> 15;
      let tail: string | undefined;
      for (let entry = heads[slot]!; entry !== 0; entry = next[entry]!) {
        if (keys[entry] !== key) continue;
        if (length <= 3) return entry - 1;
        // The key fixes the length. Compare the entire remaining Base64 suffix.
        tail ??= btoa(bin.slice(from + 3, to));
        if (encoded.startsWith(tail, tails[entry]!)) return entry - 1;
      }
      return undefined;
    },
  };
  return binRanks;
}

function toBinaryBytes(piece: string): string {
  for (let i = 0; i < piece.length; i += 1) {
    if (piece.charCodeAt(i) >= 128) {
      return Buffer.from(piece, "utf8").toString("latin1");
    }
  }
  return piece;
}

// A merge changes just the pair starting here and the one immediately
// before it. On long runs a tournament over small blocks finds that pair
// without rescanning or shifting the entire suffix on every iteration.
// Use byte offsets as stable identities. Equal ranks always go left.
function mergeLongPiece(bin: string, table: RankTable): { starts: Int32Array; len: number } {
  const n = bin.length;
  const left = new Int32Array(n + 1);
  const right = new Int32Array(n + 1);
  const ranks = new Int32Array(n + 1);
  const missing = 0x7fffffff;
  const block = 8;
  let leaves = 1;
  while (leaves * block < n) leaves *= 2;
  const winners = new Int32Array(leaves * 2).fill(n);
  const pairRank = (i: number) => right[i]! === n ? missing :
    table.get(bin, i, right[right[i]!]!) ?? missing;
  for (let i = 0; i <= n; i++) {
    left[i] = i - 1;
    right[i] = i + 1;
  }
  for (let i = 0; i < n; i++) ranks[i] = pairRank(i);
  ranks[n] = missing;
  const scan = (node: number) => {
    const start = (node - leaves) * block;
    const end = Math.min(start + block, n);
    let best = n;
    for (let i = start; i < end; i++) if (ranks[i]! < ranks[best]!) best = i;
    winners[node] = best;
  };
  const combine = (node: number) => {
    const a = winners[node * 2]!, b = winners[node * 2 + 1]!;
    winners[node] = ranks[a]! <= ranks[b]! ? a : b;
  };
  for (let i = leaves; i < winners.length; i++) scan(i);
  for (let i = leaves - 1; i > 0; i--) combine(i);
  const refresh = (node: number) => {
    scan(node);
    while (node > 1) {
      node = Math.floor(node / 2);
      combine(node);
    }
  };
  for (let i = winners[1]!; i !== n; i = winners[1]!) {
    const prev = left[i]!, removed = right[i]!, end = right[removed]!;
    right[i] = end;
    left[end] = i;
    ranks[removed] = missing;
    ranks[i] = pairRank(i);
    if (prev >= 0) ranks[prev] = pairRank(prev);
    const node = leaves + Math.floor(i / block);
    refresh(node);
    if (prev >= 0 && Math.floor(prev / block) !== Math.floor(i / block)) refresh(leaves + Math.floor(prev / block));
    if (Math.floor(removed / block) !== Math.floor(i / block)) refresh(leaves + Math.floor(removed / block));
  }
  // The left links are dead. Return the ordered cuts in that allocation.
  let len = 0;
  for (let i = 0; i < n; i = right[i]!) left[len++] = i;
  left[len] = n;
  return { starts: left, len };
}

function bpeMergeStarts(bin: string, table: RankTable): { starts: Int32Array; len: number } {
  const n = bin.length;
  if (n >= 128) return mergeLongPiece(bin, table);
  const starts = new Int32Array(n + 1);
  for (let i = 0; i <= n; i += 1) starts[i] = i;
  let len = n;
  while (len > 1) {
    let minRank = Infinity;
    let minIdx = -1;
    for (let i = 0; i < len - 1; i += 1) {
      const rank = table.get(bin, starts[i]!, starts[i + 2]!);
      if (rank !== undefined && rank < minRank) {
        minRank = rank;
        minIdx = i;
      }
    }
    if (minIdx === -1) break;
    for (let i = minIdx + 1; i < len; i += 1) starts[i] = starts[i + 1]!;
    len -= 1;
  }
  return { starts, len };
}

function bpePieceCount(piece: string): number {
  return pieceCountCache.get(piece) ?? countUncachedPiece(piece);
}

function countUncachedPiece(piece: string): number {
  const bin = toBinaryBytes(piece);
  let count: number;
  if (bin.length <= 1) {
    count = bin.length;
  } else {
    const table = rankTable();
    count = table.get(bin) !== undefined ? 1 : bpeMergeStarts(bin, table).len;
  }
  if (piece.length <= 256) {
    if (pieceCountCache.size >= PIECE_CACHE_MAX) pieceCountCache.clear();
    pieceCountCache.set(piece, count);
  }
  return count;
}

function countSegment(segment: string): number {
  const cached = segmentCountCache.get(segment);
  if (cached !== undefined) return cached;
  const regex = patRegex();
  regex.lastIndex = 0;
  let total = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(segment)) !== null) total += bpePieceCount(match[0]);
  if (segment.length <= 4_096) {
    if (segmentCountCache.size >= SEGMENT_CACHE_MAX) segmentCountCache.clear();
    segmentCountCache.set(segment, total);
  }
  return total;
}

/**
 * Bundled ranks; special-token-looking source text is encoded as ordinary text.
 *
 * Under cl100k_base's pat_str, no regex branch can cross a `\n` followed by a
 * printable non-space ASCII character (33..126), so splitting at those
 * boundaries is exact and lets incremental packet packing reuse per-line counts.
 */
export function packetTokens(value: string): number {
  if (value.length === 0) return 0;
  if (value.length > EXACT_CACHE_MAX_CHARS) return countPacket(value);
  return exactCountCache.get(value) ?? cachePacket(value);
}

function cachePacket(value: string): number {
  const count = countPacket(value);
  if (exactCountCache.size >= EXACT_CACHE_MAX) exactCountCache.clear();
  exactCountCache.set(value, count);
  return count;
}

function countPacket(value: string): number {
  let nl = value.indexOf("\n");
  if (nl === -1) return countSegment(value);
  // The final line may extend a packet counted on the previous iteration.
  // Ignore a terminal newline when finding that boundary.
  if (value.length <= EXACT_CACHE_MAX_CHARS) {
    const last = value.lastIndexOf("\n", value.length - 2);
    const next = value.charCodeAt(last + 1);
    if (last > nl && next >= 33 && next <= 126) {
      const prefix = exactCountCache.get(value.slice(0, last + 1));
      if (prefix !== undefined) return prefix + countSegment(value.slice(last + 1));
    }
  }
  let start = 0;
  let total = 0;
  while (nl !== -1 && nl + 1 < value.length) {
    const nextCode = value.charCodeAt(nl + 1);
    if (nextCode >= 33 && nextCode <= 126) {
      total += countSegment(value.slice(start, nl + 1));
      start = nl + 1;
    }
    nl = value.indexOf("\n", nl + 1);
  }
  return total + countSegment(value.slice(start));
}

/** Longest prefix of `value` that fits `budget` tokens. Stops encoding at `budget`. */
export function packetPrefix(value: string, budget: number): string {
  if (budget <= 0 || value.length === 0) return "";
  if (packetTokens(value) <= budget) return value;
  if (!Number.isInteger(budget)) return value;
  const regex = patRegex();
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  let remaining = budget;
  while ((match = regex.exec(value)) !== null) {
    const piece = match[0];
    const count = bpePieceCount(piece);
    if (count < remaining) {
      remaining -= count;
      continue;
    }
    // Ordinary BPE tokens concatenate to the original bytes. Decode the exact
    // byte prefix once, including a possible partial UTF-8 sequence at the end.
    const bytes = Buffer.from(value.slice(0, regex.lastIndex), "utf8");
    let end = bytes.length;
    if (count > remaining) {
      const bin = toBinaryBytes(piece);
      end -= bin.length - bpeMergeStarts(bin, rankTable()).starts[remaining]!;
    }
    return new TextDecoder().decode(bytes.subarray(0, end));
  }
  return value;
}
