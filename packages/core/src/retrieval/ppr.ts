/**
 * Deterministic row-stochastic CSR Personalized PageRank (Haveliwala 2002).
 *
 * Implements power iteration: r_{t+1} = (1 - d) * p + d * M^T * r_t
 * with dangling-node teleportation to conserve total probability mass at 1.0.
 * Above PPR_MAX_NODES (unless opt_in is true), automatically falls back to
 * bounded deterministic decay-BFS so huge graphs stay sub-millisecond.
 */

import { compareDocIdAsc } from "./fusion";

export const DEFAULT_PPR_DAMPING = 0.85;
export const DEFAULT_PPR_MAX_ITER = 15;
export const DEFAULT_PPR_EPS = 1e-6;
export const PPR_MAX_NODES = 250_000;

export interface PprEdge {
  readonly from: string;
  readonly to: string;
  readonly weight?: number;
}

export interface PprConfig {
  readonly damping?: number;
  readonly max_iter?: number;
  readonly eps?: number;
  readonly max_nodes?: number;
  readonly opt_in?: boolean;
  readonly undirected?: boolean;
}

export interface SparseTransition {
  /** Sorted unique node ids in locale-independent codepoint ascending order. */
  readonly nodes: readonly string[];
  /** Node id to CSR row/column index mapping. */
  readonly nodeIndex: ReadonlyMap<string, number>;
  /** CSR row pointers, length nodes.length + 1. */
  readonly rowPtr: Uint32Array;
  /** CSR column indices, length nnz. */
  readonly colIdx: Uint32Array;
  /** Row-stochastic transition probabilities, length nnz. */
  readonly values: Float32Array;
  /** 1 if row has outgoing edges, 0 if dangling. */
  readonly hasOutgoing: Uint8Array;
}

export interface PprRunResult {
  readonly scores: Map<string, number>;
  readonly method: "ppr" | "decay-bfs";
  readonly iterations: number;
  readonly nodes: number;
}

function normalizePersonalizationInput(
  input: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
): Array<[string, number]> {
  if (input instanceof Map) {
    return [...input.entries()];
  }
  return Object.entries(input);
}

/**
 * Pure size-gate check. Returns true iff unique node count strictly exceeds
 * maxNodes and optIn is false. Early-exits as soon as the cap is exceeded.
 */
export function exceedsPprSizeGate(
  edges: Iterable<PprEdge>,
  maxNodes: number = PPR_MAX_NODES,
  optIn = false,
): boolean {
  if (optIn) return false;
  const unique = new Set<string>();
  for (const edge of edges) {
    unique.add(edge.from);
    if (unique.size > maxNodes) return true;
    unique.add(edge.to);
    if (unique.size > maxNodes) return true;
  }
  return false;
}

/**
 * Build a byte-deterministic row-stochastic CSR transition matrix.
 *
 * Parallel edges between the same (src, dst) pair sum their weights. Non-positive
 * and non-finite weights are dropped defensively. Node and column indices are
 * strictly sorted ascending so output is independent of input edge order.
 */
export function buildSparseTransition(
  edges: Iterable<PprEdge>,
  options: { readonly undirected?: boolean } = {},
): SparseTransition {
  const undirected = options.undirected === true;
  const nodeSet = new Set<string>();
  const triples: Array<[string, string, number]> = [];

  for (const edge of edges) {
    nodeSet.add(edge.from);
    nodeSet.add(edge.to);
    const weight = edge.weight ?? 1.0;
    if (weight <= 0 || !Number.isFinite(weight)) continue;
    triples.push([edge.from, edge.to, weight]);
    if (undirected && edge.from !== edge.to) {
      triples.push([edge.to, edge.from, weight]);
    }
  }

  const nodes = [...nodeSet].sort(compareDocIdAsc);
  const n = nodes.length;
  const nodeIndex = new Map<string, number>();
  for (let i = 0; i < n; i += 1) {
    nodeIndex.set(nodes[i]!, i);
  }

  const perRow: Array<Map<number, number>> = Array.from({ length: n }, () => new Map<number, number>());
  for (const [src, dst, w] of triples) {
    const si = nodeIndex.get(src)!;
    const di = nodeIndex.get(dst)!;
    const row = perRow[si]!;
    row.set(di, (row.get(di) ?? 0) + w);
  }

  let nnz = 0;
  for (let i = 0; i < n; i += 1) {
    nnz += perRow[i]!.size;
  }

  const rowPtr = new Uint32Array(n + 1);
  const colIdx = new Uint32Array(nnz);
  const values = new Float32Array(nnz);
  const hasOutgoing = new Uint8Array(n);

  let cursor = 0;
  rowPtr[0] = 0;
  for (let i = 0; i < n; i += 1) {
    const row = perRow[i]!;
    if (row.size > 0) {
      const sortedCols = [...row.keys()].sort((a, b) => a - b);
      let sum = 0;
      for (const c of sortedCols) {
        sum += row.get(c)!;
      }
      if (sum > 0) {
        hasOutgoing[i] = 1;
        for (const c of sortedCols) {
          colIdx[cursor] = c;
          values[cursor] = Math.fround(row.get(c)! / sum);
          cursor += 1;
        }
      }
    }
    rowPtr[i + 1] = cursor;
  }

  return {
    nodes,
    nodeIndex,
    rowPtr,
    colIdx: cursor === nnz ? colIdx : colIdx.subarray(0, cursor),
    values: cursor === nnz ? values : values.subarray(0, cursor),
    hasOutgoing,
  };
}

/**
 * Run Personalized PageRank power iteration and return the raw Float32Array
 * score vector indexed by matrix.nodes, avoiding Map allocation on hot paths.
 */
export function runPprScoresArray(
  matrix: SparseTransition,
  personalization: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
  cfg: PprConfig = {},
): { readonly scores: Float32Array; readonly iterations: number } {
  const n = matrix.nodes.length;
  if (n === 0) {
    return { scores: new Float32Array(0), iterations: 0 };
  }

  const rawDamping = cfg.damping ?? DEFAULT_PPR_DAMPING;
  const damping = Math.fround(
    Math.min(0.999, Math.max(0.0, Number.isFinite(rawDamping) ? rawDamping : DEFAULT_PPR_DAMPING)),
  );
  const maxIter = Math.max(0, Math.floor(cfg.max_iter ?? DEFAULT_PPR_MAX_ITER));
  const eps = cfg.eps ?? DEFAULT_PPR_EPS;

  const p = new Float32Array(n);
  let pSum = 0;
  const entries = normalizePersonalizationInput(personalization);
  entries.sort((left, right) => compareDocIdAsc(left[0], right[0]));
  for (const [id, weight] of entries) {
    const idx = matrix.nodeIndex.get(id);
    if (idx !== undefined && weight > 0 && Number.isFinite(weight)) {
      p[idx] = p[idx]! + weight;
      pSum += weight;
    }
  }
  if (pSum > 0) {
    const invPSum = 1.0 / pSum;
    for (let i = 0; i < n; i += 1) {
      p[i] = p[i]! * invPSum;
    }
  } else {
    p.fill(1.0 / n);
  }

  let r = new Float32Array(p);
  let next = new Float32Array(n);
  const { rowPtr, colIdx, values, hasOutgoing } = matrix;
  let iterations = 0;

  for (let iter = 0; iter < maxIter; iter += 1) {
    iterations = iter + 1;
    let danglingMass = 0;
    for (let i = 0; i < n; i += 1) {
      if (hasOutgoing[i] === 0) {
        danglingMass += r[i]!;
      }
    }

    const teleportScale = (1.0 - damping) + damping * danglingMass;
    for (let i = 0; i < n; i += 1) {
      next[i] = teleportScale * p[i]!;
    }

    for (let i = 0; i < n; i += 1) {
      if (hasOutgoing[i] === 0) continue;
      const ri = r[i]!;
      if (ri === 0) continue;
      const start = rowPtr[i]!;
      const end = rowPtr[i + 1]!;
      const scaled = damping * ri;
      for (let k = start; k < end; k += 1) {
        const j = colIdx[k]!;
        next[j] = next[j]! + scaled * values[k]!;
      }
    }

    let nextSum = 0;
    for (let i = 0; i < n; i += 1) {
      nextSum += next[i]!;
    }
    if (nextSum > 0) {
      const invSum = 1.0 / nextSum;
      for (let i = 0; i < n; i += 1) {
        next[i] = next[i]! * invSum;
      }
    }

    let delta = 0;
    for (let i = 0; i < n; i += 1) {
      delta += Math.abs(next[i]! - r[i]!);
    }

    const tmp = r;
    r = next;
    next = tmp;
    next.fill(0);

    if (delta < eps) break;
  }

  return { scores: r, iterations };
}

/**
 * Run Personalized PageRank over a pre-built CSR transition matrix.
 *
 * Byte-deterministic across repeated runs with identical inputs.
 * Keys absent from the graph and non-positive weights are ignored.
 * If personalization has zero valid mass, falls back to uniform teleport.
 */
export function runPprWithMatrix(
  matrix: SparseTransition,
  personalization: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
  cfg: PprConfig = {},
): { readonly scores: Map<string, number>; readonly iterations: number } {
  const { scores: vec, iterations } = runPprScoresArray(matrix, personalization, cfg);
  const scores = new Map<string, number>();
  for (let i = 0; i < matrix.nodes.length; i += 1) {
    scores.set(matrix.nodes[i]!, vec[i]!);
  }
  return { scores, iterations };
}

/**
 * Bounded deterministic decay-BFS expansion fallback for graphs exceeding
 * PPR_MAX_NODES. Only touches the local neighborhood of personalization seeds.
 */
export function decayBfsExpand(
  edges: Iterable<PprEdge>,
  personalization: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
  options: {
    readonly maxHops?: number;
    readonly decay?: number;
    readonly maxVisited?: number;
    readonly undirected?: boolean;
  } = {},
): Map<string, number> {
  const maxHops = Math.max(1, Math.floor(options.maxHops ?? 2));
  const decay = Math.min(0.99, Math.max(0.05, options.decay ?? 0.5));
  const maxVisited = Math.max(1, Math.floor(options.maxVisited ?? 4_096));
  const undirected = options.undirected === true;

  const seedEntries = normalizePersonalizationInput(personalization)
    .filter(([, weight]) => weight > 0 && Number.isFinite(weight))
    .sort((left, right) => compareDocIdAsc(left[0], right[0]));
  if (seedEntries.length === 0) return new Map();

  let seedSum = 0;
  for (const [, w] of seedEntries) seedSum += w;

  const scores = new Map<string, number>();
  let frontier = new Map<string, number>();
  for (const [id, w] of seedEntries) {
    const norm = w / seedSum;
    scores.set(id, (scores.get(id) ?? 0) + norm);
    frontier.set(id, (frontier.get(id) ?? 0) + norm);
  }

  const edgeList: Array<[string, string, number]> = [];
  for (const edge of edges) {
    const w = edge.weight ?? 1.0;
    if (w <= 0 || !Number.isFinite(w)) continue;
    edgeList.push([edge.from, edge.to, w]);
    if (undirected && edge.from !== edge.to) {
      edgeList.push([edge.to, edge.from, w]);
    }
  }

  for (let hop = 0; hop < maxHops && frontier.size > 0 && scores.size < maxVisited; hop += 1) {
    const outgoing = new Map<string, Map<string, number>>();
    for (const [src, dst, w] of edgeList) {
      if (!frontier.has(src)) continue;
      let neighbors = outgoing.get(src);
      if (neighbors === undefined) {
        neighbors = new Map<string, number>();
        outgoing.set(src, neighbors);
      }
      neighbors.set(dst, (neighbors.get(dst) ?? 0) + w);
    }

    const nextFrontier = new Map<string, number>();
    const frontierNodes = [...frontier.keys()].sort(compareDocIdAsc);
    for (const node of frontierNodes) {
      const mass = frontier.get(node)!;
      const neighbors = outgoing.get(node);
      if (neighbors === undefined || neighbors.size === 0) continue;
      const sortedTargets = [...neighbors.keys()].sort(compareDocIdAsc);
      let weightSum = 0;
      for (const target of sortedTargets) weightSum += neighbors.get(target)!;
      if (weightSum <= 0) continue;
      for (const target of sortedTargets) {
        if (!scores.has(target) && scores.size >= maxVisited) continue;
        const share = mass * decay * (neighbors.get(target)! / weightSum);
        scores.set(target, (scores.get(target) ?? 0) + share);
        nextFrontier.set(target, (nextFrontier.get(target) ?? 0) + share);
      }
    }
    frontier = nextFrontier;
  }

  const total = [...scores.values()].reduce((acc, v) => acc + v, 0);
  const sorted = new Map<string, number>();
  for (const id of [...scores.keys()].sort(compareDocIdAsc)) {
    const value = scores.get(id)!;
    sorted.set(id, total > 0 ? value / total : value);
  }
  return sorted;
}

/**
 * Run Personalized PageRank with explicit PPR_MAX_NODES size-gate fallback to
 * decay-BFS so huge graphs never stall retrieval.
 */
export function personalizedPageRank(
  edges: Iterable<PprEdge>,
  personalization: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
  cfg: PprConfig = {},
): PprRunResult {
  const maxNodes = cfg.max_nodes ?? PPR_MAX_NODES;
  const optIn = cfg.opt_in === true;
  const materialized = Array.isArray(edges) ? edges : [...edges];

  if (exceedsPprSizeGate(materialized, maxNodes, optIn)) {
    const scores = decayBfsExpand(materialized, personalization, {
      maxHops: 2,
      decay: 0.5,
      ...(cfg.undirected === undefined ? {} : { undirected: cfg.undirected }),
    });
    return {
      scores,
      method: "decay-bfs",
      iterations: 2,
      nodes: scores.size,
    };
  }

  const matrix = buildSparseTransition(materialized, {
    ...(cfg.undirected === undefined ? {} : { undirected: cfg.undirected }),
  });
  const { scores, iterations } = runPprWithMatrix(matrix, personalization, cfg);
  return {
    scores,
    method: "ppr",
    iterations,
    nodes: matrix.nodes.length,
  };
}
