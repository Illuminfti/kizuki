import { KizukiError } from "@kizuki/core";
import { isUid } from "./text";

/** Inclusive UID range; `first <= last` always holds after normalisation. */
export interface UidRange {
  first: number;
  last: number;
}

function parseNumber(raw: string): number {
  if (!/^[0-9]+$/.test(raw)) {
    throw new KizukiError("parse_error", "sequence set: malformed number");
  }
  const value = Number(raw);
  if (!isUid(value)) throw new KizukiError("parse_error", "sequence set: uid out of range");
  return value;
}

/** Sorts, clamps and coalesces so every set has exactly one wire form. */
export function normalize(ranges: UidRange[]): UidRange[] {
  const sorted = ranges
    .map((r) => (r.first <= r.last ? { first: r.first, last: r.last } : { first: r.last, last: r.first }))
    .sort((a, b) => a.first - b.first || a.last - b.last);
  const merged: UidRange[] = [];
  for (const range of sorted) {
    const prev = merged[merged.length - 1];
    if (prev !== undefined && range.first <= prev.last + 1) {
      prev.last = Math.max(prev.last, range.last);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

export function parseSet(text: string): UidRange[] {
  if (text.length === 0) return [];
  const ranges: UidRange[] = [];
  for (const piece of text.split(",")) {
    const bounds = piece.split(":");
    if (bounds.length === 1) {
      const only = parseNumber(bounds[0] ?? "");
      ranges.push({ first: only, last: only });
    } else if (bounds.length === 2) {
      ranges.push({ first: parseNumber(bounds[0] ?? ""), last: parseNumber(bounds[1] ?? "") });
    } else {
      throw new KizukiError("parse_error", "sequence set: malformed range");
    }
  }
  return normalize(ranges);
}

export function formatSet(ranges: UidRange[]): string {
  return normalize(ranges)
    .map((r) => (r.first === r.last ? `${r.first}` : `${r.first}:${r.last}`))
    .join(",");
}

export function addUids(ranges: UidRange[], added: readonly number[]): UidRange[] {
  for (const uid of added) {
    if (!isUid(uid)) throw new KizukiError("parse_error", "sequence set: uid out of range");
  }
  return normalize([...ranges, ...added.map((uid) => ({ first: uid, last: uid }))]);
}

export function addUid(ranges: UidRange[], uid: number): UidRange[] {
  return addUids(ranges, [uid]);
}

export function removeUid(ranges: UidRange[], uid: number): UidRange[] {
  const result: UidRange[] = [];
  for (const range of normalize(ranges)) {
    if (uid < range.first || uid > range.last) {
      result.push({ ...range });
      continue;
    }
    if (uid > range.first) result.push({ first: range.first, last: uid - 1 });
    if (uid < range.last) result.push({ first: uid + 1, last: range.last });
  }
  return result;
}

export function countUids(ranges: UidRange[]): number {
  return normalize(ranges).reduce((total, r) => total + (r.last - r.first + 1), 0);
}

export function* uids(ranges: UidRange[]): Generator<number> {
  for (const range of normalize(ranges)) {
    for (let uid = range.first; uid <= range.last; uid += 1) yield uid;
  }
}

/** Lazy wire-form chunks of at most `size` UIDs to bound command line length and walk cost. */
export function* chunk(ranges: UidRange[], size: number): Generator<string> {
  if (!Number.isInteger(size) || size < 1) {
    throw new KizukiError("parse_error", "sequence set: chunk size must be >= 1");
  }
  let current: UidRange[] = [];
  let count = 0;
  for (const range of normalize(ranges)) {
    let first = range.first;
    while (first <= range.last) {
      const last = Math.min(range.last, first + (size - count) - 1);
      current.push({ first, last });
      count += last - first + 1;
      first = last + 1;
      if (count === size) {
        yield formatSet(current);
        current = [];
        count = 0;
      }
    }
  }
  if (current.length > 0) yield formatSet(current);
}
