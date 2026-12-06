import {
  getOrInit,
  maxOntologySensitivity,
  termMatchesAllowedSubjects,
  withinOntologySensitivity,
} from "./types";
import type { OntologyRelation, OntologySensitivity, OntologyTerm } from "./types";

export interface JoinPathEdge {
  readonly relationId: string;
  readonly fromTermId: string;
  readonly toTermId: string;
  readonly relationKind: string;
  readonly direction: "forward" | "reverse";
  readonly evidenceCount: number;
  readonly confidence: number;
  readonly isDefaultJoin: boolean;
  readonly sensitivity: OntologySensitivity;
}

export interface JoinPath {
  readonly fromTermId: string;
  readonly toTermId: string;
  readonly hops: number;
  readonly edges: JoinPathEdge[];
  readonly nodeIds: string[];
  readonly pathString: string;
  readonly totalEvidence: number;
  readonly allDefaultJoins: boolean;
  readonly maxSensitivity: OntologySensitivity;
}

export interface FindJoinPathOptions {
  readonly sensitivityCeiling?: OntologySensitivity | undefined;
  readonly maxHops?: number | undefined;
  readonly termMap?: ReadonlyMap<string, OntologyTerm> | undefined;
  readonly allowedSubjects?: readonly string[] | null | undefined;
  readonly preferDefaultJoins?: boolean | undefined;
}

interface SearchState {
  readonly nodeId: string;
  readonly hops: number;
  readonly nonDefaultCount: number;
  readonly totalEvidence: number;
  readonly edges: JoinPathEdge[];
  readonly nodeIds: string[];
  readonly maxSensitivity: OntologySensitivity;
  readonly lexicalKey: string;
}

function isNodeAllowed(nodeId: string, opts: FindJoinPathOptions): boolean {
  const { sensitivityCeiling: ceiling, termMap, allowedSubjects } = opts;
  if (termMap === undefined) {
    return !(allowedSubjects !== undefined && allowedSubjects !== null && allowedSubjects.length === 0);
  }
  const term = termMap.get(nodeId);
  if (term === undefined) return false;
  if (ceiling !== undefined && !withinOntologySensitivity(term.sensitivity, ceiling)) return false;
  return termMatchesAllowedSubjects(term, allowedSubjects);
}

function compareStates(a: SearchState, b: SearchState, preferDefault: boolean): number {
  if (a.hops !== b.hops) return a.hops - b.hops;
  if (preferDefault && a.nonDefaultCount !== b.nonDefaultCount) return a.nonDefaultCount - b.nonDefaultCount;
  if (a.totalEvidence !== b.totalEvidence) return b.totalEvidence - a.totalEvidence;
  return a.lexicalKey.localeCompare(b.lexicalKey);
}

export function formatJoinPath(
  nodeIds: readonly string[],
  edges: readonly JoinPathEdge[],
  termMap?: ReadonlyMap<string, OntologyTerm>,
): string {
  const first = nodeIds[0];
  if (first === undefined) return "";
  const label = (id: string): string => termMap?.get(id)?.canonicalName ?? id;
  if (edges.length === 0) return label(first);
  const parts: string[] = [label(first)];
  for (const edge of edges) {
    parts.push(
      edge.direction === "forward" ? `--[${edge.relationKind}]-->` : `<--[${edge.relationKind}]--`,
      label(edge.toTermId),
    );
  }
  return parts.join(" ");
}

function buildAdjacency(
  relations: readonly OntologyRelation[],
  opts: FindJoinPathOptions,
): Map<string, JoinPathEdge[]> {
  const preferDefault = opts.preferDefaultJoins ?? true;
  const adjacency = new Map<string, JoinPathEdge[]>();

  for (const rel of relations) {
    if (opts.sensitivityCeiling !== undefined && !withinOntologySensitivity(rel.sensitivity, opts.sensitivityCeiling)) continue;
    if (rel.sourceTermId === rel.targetTermId) continue;
    if (!isNodeAllowed(rel.sourceTermId, opts) || !isNodeAllowed(rel.targetTermId, opts)) continue;

    const shared = {
      relationId: rel.relationId,
      relationKind: rel.relationKind,
      evidenceCount: rel.evidenceCount,
      confidence: rel.confidence,
      isDefaultJoin: rel.isDefaultJoin,
      sensitivity: rel.sensitivity,
    };
    getOrInit(adjacency, rel.sourceTermId, () => []).push({
      ...shared, fromTermId: rel.sourceTermId, toTermId: rel.targetTermId, direction: "forward",
    });
    getOrInit(adjacency, rel.targetTermId, () => []).push({
      ...shared, fromTermId: rel.targetTermId, toTermId: rel.sourceTermId, direction: "reverse",
    });
  }

  for (const list of adjacency.values()) {
    list.sort((a, b) => {
      if (preferDefault && a.isDefaultJoin !== b.isDefaultJoin) return a.isDefaultJoin ? -1 : 1;
      if (a.evidenceCount !== b.evidenceCount) return b.evidenceCount - a.evidenceCount;
      if (a.confidence !== b.confidence) return b.confidence - a.confidence;
      return a.relationId.localeCompare(b.relationId);
    });
  }
  return adjacency;
}

function searchAdjacency(
  adjacency: ReadonlyMap<string, readonly JoinPathEdge[]>,
  fromTermId: string,
  toTermId: string,
  opts: FindJoinPathOptions,
): JoinPath | null {
  const maxHops = opts.maxHops ?? 6;
  const preferDefault = opts.preferDefaultJoins ?? true;
  const { termMap } = opts;

  if (!isNodeAllowed(fromTermId, opts) || !isNodeAllowed(toTermId, opts)) return null;

  const startSens: OntologySensitivity = termMap?.get(fromTermId)?.sensitivity ?? "public";
  if (fromTermId === toTermId) {
    return {
      fromTermId,
      toTermId,
      hops: 0,
      edges: [],
      nodeIds: [fromTermId],
      pathString: formatJoinPath([fromTermId], [], termMap),
      totalEvidence: 0,
      allDefaultJoins: true,
      maxSensitivity: startSens,
    };
  }
  if (maxHops <= 0) return null;

  let frontier: SearchState[] = [{
    nodeId: fromTermId,
    hops: 0,
    nonDefaultCount: 0,
    totalEvidence: 0,
    edges: [],
    nodeIds: [fromTermId],
    maxSensitivity: startSens,
    lexicalKey: fromTermId,
  }];
  const finalized = new Set<string>([fromTermId]);

  for (let depth = 1; depth <= maxHops && frontier.length > 0; depth += 1) {
    const nextLayer = new Map<string, SearchState>();
    for (const current of frontier) {
      for (const edge of adjacency.get(current.nodeId) ?? []) {
        const nextNode = edge.toTermId;
        if (finalized.has(nextNode) || current.nodeIds.includes(nextNode)) continue;
        const nextNodeSens = termMap?.get(nextNode)?.sensitivity ?? "public";
        const candidate: SearchState = {
          nodeId: nextNode,
          hops: depth,
          nonDefaultCount: current.nonDefaultCount + (edge.isDefaultJoin ? 0 : 1),
          totalEvidence: current.totalEvidence + edge.evidenceCount,
          edges: [...current.edges, edge],
          nodeIds: [...current.nodeIds, nextNode],
          maxSensitivity: maxOntologySensitivity(
            maxOntologySensitivity(current.maxSensitivity, edge.sensitivity),
            nextNodeSens,
          ),
          lexicalKey: `${current.lexicalKey}|${edge.relationId}|${nextNode}`,
        };
        const existing = nextLayer.get(nextNode);
        if (existing === undefined || compareStates(candidate, existing, preferDefault) < 0) {
          nextLayer.set(nextNode, candidate);
        }
      }
    }

    const goal = nextLayer.get(toTermId);
    if (goal !== undefined) {
      return {
        fromTermId,
        toTermId,
        hops: goal.hops,
        edges: goal.edges,
        nodeIds: goal.nodeIds,
        pathString: formatJoinPath(goal.nodeIds, goal.edges, termMap),
        totalEvidence: goal.totalEvidence,
        allDefaultJoins: goal.nonDefaultCount === 0,
        maxSensitivity: goal.maxSensitivity,
      };
    }

    frontier = [...nextLayer.values()].sort((a, b) => compareStates(a, b, preferDefault));
    for (const state of frontier) finalized.add(state.nodeId);
  }

  return null;
}

export function findJoinPath(
  relations: readonly OntologyRelation[],
  fromTermId: string,
  toTermId: string,
  opts: FindJoinPathOptions = {},
): JoinPath | null {
  return searchAdjacency(buildAdjacency(relations, opts), fromTermId, toTermId, opts);
}

export function findConnectingPaths(
  relations: readonly OntologyRelation[],
  termIds: readonly string[],
  opts: FindJoinPathOptions = {},
): JoinPath[] {
  const uniqueIds = [...new Set(termIds.filter((id) => id.length > 0))];
  if (uniqueIds.length < 2) return [];

  const adjacency = buildAdjacency(relations, opts);
  const candidatePaths: JoinPath[] = [];
  for (let i = 0; i < uniqueIds.length; i += 1) {
    for (let j = i + 1; j < uniqueIds.length; j += 1) {
      const path = searchAdjacency(adjacency, uniqueIds[i]!, uniqueIds[j]!, opts);
      if (path !== null) candidatePaths.push(path);
    }
  }

  candidatePaths.sort((a, b) => {
    if (a.hops !== b.hops) return a.hops - b.hops;
    if (a.allDefaultJoins !== b.allDefaultJoins) return a.allDefaultJoins ? -1 : 1;
    if (a.totalEvidence !== b.totalEvidence) return b.totalEvidence - a.totalEvidence;
    return a.pathString.localeCompare(b.pathString);
  });

  const parent = new Map(uniqueIds.map((id) => [id, id]));
  const find = (x: string): string => {
    let curr = x;
    while (parent.get(curr) !== curr) curr = parent.get(curr) ?? curr;
    return curr;
  };

  const selected: JoinPath[] = [];
  for (const path of candidatePaths) {
    const rootA = find(path.fromTermId);
    const rootB = find(path.toTermId);
    if (rootA !== rootB) {
      parent.set(rootA, rootB);
      selected.push(path);
    }
  }
  return selected;
}
