/**
 * Deterministic multi-lane rank fusion primitives:
 * 1. Convex min-max normalization fusion (Bruch et al. 2023, arXiv:2210.11934).
 * 2. Weighted Reciprocal Rank Fusion (RRF).
 *
 * Every output is sorted by score descending with locale-independent codepoint
 * tie-breaking on doc_id ascending, carrying exact per-lane score attribution.
 */

export const DEFAULT_RRF_K = 60;
const DEGENERATE_RANGE_EPS = 1e-12;
const DEGENERATE_UNIFORM_SCORE = 0.5;

export interface LaneHit {
  readonly doc_id: string;
  readonly score: number;
}

export interface WeightedLane {
  readonly name: string;
  readonly hits: readonly LaneHit[];
  readonly weight: number;
}

export interface FusedHit {
  readonly doc_id: string;
  readonly score: number;
  readonly lane_scores: Readonly<Record<string, number>>;
}

export function compareDocIdAsc(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sortFusedHits(entries: Map<string, { score: number; lanes: Record<string, number> }>): FusedHit[] {
  const fused: FusedHit[] = [];
  for (const [doc_id, entry] of entries) {
    fused.push({
      doc_id,
      score: entry.score,
      lane_scores: entry.lanes,
    });
  }
  fused.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    return compareDocIdAsc(left.doc_id, right.doc_id);
  });
  return fused;
}

/**
 * N-lane min-max normalized convex-combination fusion (Bruch et al. 2023).
 *
 * Each active lane rescales its finite hit scores to [0, 1]. When all scores
 * in a lane are identical (max - min < 1e-12), every hit receives a uniform
 * 0.5 contribution so tied lanes stay informative without saturating to 1.0.
 * Duplicate doc_ids within one lane collapse to their highest finite score.
 */
export function convexMinMaxFusion(lanes: readonly WeightedLane[]): FusedHit[] {
  const totals = new Map<string, { score: number; lanes: Record<string, number> }>();

  for (const lane of lanes) {
    if (lane.hits.length === 0 || !Number.isFinite(lane.weight) || lane.weight <= 0) {
      continue;
    }

    const dedup = new Map<string, number>();
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (const hit of lane.hits) {
      if (!Number.isFinite(hit.score)) continue;
      const prior = dedup.get(hit.doc_id);
      if (prior === undefined || hit.score > prior) {
        dedup.set(hit.doc_id, hit.score);
      }
    }
    if (dedup.size === 0) continue;

    for (const score of dedup.values()) {
      if (score < min) min = score;
      if (score > max) max = score;
    }
    const range = max - min;
    const degenerate = Math.abs(range) < DEGENERATE_RANGE_EPS;

    for (const [docId, score] of dedup) {
      const normalized = degenerate ? DEGENERATE_UNIFORM_SCORE : (score - min) / range;
      const contrib = lane.weight * normalized;
      let acc = totals.get(docId);
      if (acc === undefined) {
        acc = { score: 0, lanes: {} };
        totals.set(docId, acc);
      }
      acc.score += contrib;
      acc.lanes[lane.name] = (acc.lanes[lane.name] ?? 0) + contrib;
    }
  }

  return sortFusedHits(totals);
}

/**
 * Weighted Reciprocal Rank Fusion over ranked lanes.
 *
 * Within each lane, a document at zero-based rank `i` contributes
 * `weight / (k + i + 1)`. Duplicate doc_ids inside one lane retain their
 * best (earliest) rank. Ties break on doc_id ascending.
 */
export function weightedRrfFusion(
  lanes: readonly WeightedLane[],
  k: number = DEFAULT_RRF_K,
): FusedHit[] {
  const effectiveK = Number.isFinite(k) && k >= 0 ? k : DEFAULT_RRF_K;
  const totals = new Map<string, { score: number; lanes: Record<string, number> }>();

  for (const lane of lanes) {
    if (lane.hits.length === 0 || !Number.isFinite(lane.weight) || lane.weight <= 0) {
      continue;
    }
    const seen = new Set<string>();
    let rank = 0;
    for (const hit of lane.hits) {
      if (seen.has(hit.doc_id)) continue;
      seen.add(hit.doc_id);
      const contrib = lane.weight / (effectiveK + rank + 1);
      rank += 1;
      let acc = totals.get(hit.doc_id);
      if (acc === undefined) {
        acc = { score: 0, lanes: {} };
        totals.set(hit.doc_id, acc);
      }
      acc.score += contrib;
      acc.lanes[lane.name] = (acc.lanes[lane.name] ?? 0) + contrib;
    }
  }

  return sortFusedHits(totals);
}

/** Equal-weight RRF convenience wrapper over ordered doc_id lists. */
export function reciprocalRankFusion(
  lists: readonly (readonly string[])[],
  k: number = DEFAULT_RRF_K,
): FusedHit[] {
  const lanes: WeightedLane[] = lists.map((ids, index) => ({
    name: `lane_${index}`,
    weight: 1.0,
    hits: ids.map((doc_id, rank) => ({ doc_id, score: ids.length - rank })),
  }));
  return weightedRrfFusion(lanes, k);
}
