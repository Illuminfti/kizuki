import { getOrInit } from "./types";
import type { OntologyRelation, OntologyTerm } from "./types";

export const MIN_TWIN_JACCARD = 0.8;
export const MIN_EDGE_TWIN_JACCARD = 0.5;
export const MIN_PAIR_EVIDENCE = 3;
export const DEFAULT_HISTORY_TOKENS: ReadonlySet<string> = new Set(["HIST", "HISTORY", "ARCHIVE"]);

export interface TermFamilyCandidate {
  readonly entityId: string;
  readonly domain: string;
  readonly name: string;
  readonly termId: string;
  readonly attributes: readonly string[];
}

export interface TermFamilyEdge {
  readonly sourceEntityId: string;
  readonly targetEntityId: string;
  readonly sourceAttribute: string;
  readonly targetAttribute: string;
}

export interface DetectTermFamiliesOptions {
  readonly minTwinJaccard?: number | undefined;
  readonly minEdgeTwinJaccard?: number | undefined;
  readonly minPairEvidence?: number | undefined;
  readonly historyTokens?: ReadonlySet<string> | undefined;
}

export interface DetectedTermFamily {
  readonly familyId: string;
  readonly domain: string;
  readonly prefix: string;
  readonly members: Record<string, string>;
  readonly twins: number;
  readonly expanded: number;
  readonly mirroredEdges: number;
}

interface IndexedEntity {
  readonly id: string;
  readonly domain: string;
  readonly name: string;
  readonly prefix: string;
  readonly base: string;
  readonly attributes: ReadonlySet<string>;
  readonly isHistory: boolean;
  readonly termIds: string[];
}

export function stripLeadingPrefix(name: string, prefix: string): string {
  const upper = name.toUpperCase();
  const lead = `${prefix.toUpperCase()}_`;
  return upper.startsWith(lead) && upper !== lead ? upper.slice(lead.length) : upper;
}

export function attributeJaccard(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 && right.size === 0) return 0;
  let intersection = 0;
  for (const item of left) if (right.has(item)) intersection += 1;
  const union = left.size + right.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function edgeSignatureKey(baseA: string, attrA: string, baseB: string, attrB: string): string {
  const endA = `${baseA}::${attrA}`;
  const endB = `${baseB}::${attrB}`;
  return endA <= endB ? `${endA}|${endB}` : `${endB}|${endA}`;
}

function parseSignatureBases(sig: string): [string, string] {
  const sepIdx = sig.indexOf("|");
  const left = sig.slice(0, sepIdx);
  const right = sig.slice(sepIdx + 1);
  return [left.slice(0, left.indexOf("::")), right.slice(0, right.indexOf("::"))];
}

function indexCandidates(
  candidates: readonly TermFamilyCandidate[],
  historyTokens: ReadonlySet<string>,
): Map<string, IndexedEntity> {
  const entities = new Map<string, IndexedEntity>();
  for (const row of candidates) {
    const existing = entities.get(row.entityId);
    if (existing !== undefined) {
      if (!existing.termIds.includes(row.termId)) existing.termIds.push(row.termId);
      continue;
    }
    const tokens = row.name.toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
    if (tokens.length < 2) continue;
    const prefix = tokens[0]!;
    const attrs = new Set<string>();
    for (const rawAttr of row.attributes) {
      const trimmed = rawAttr.trim();
      if (trimmed.length > 0) attrs.add(stripLeadingPrefix(trimmed, prefix));
    }
    entities.set(row.entityId, {
      id: row.entityId,
      domain: row.domain,
      name: row.name,
      prefix,
      base: tokens.slice(1).join("_"),
      attributes: attrs,
      isHistory: historyTokens.has(tokens[tokens.length - 1]!),
      termIds: [row.termId],
    });
  }
  return entities;
}

function confirmPrefixPair(
  leftByBase: ReadonlyMap<string, IndexedEntity>,
  rightByBase: ReadonlyMap<string, IndexedEntity>,
  sharedSignatures: ReadonlySet<string>,
  minTwinJaccard: number,
  minEdgeTwinJaccard: number,
  minPairEvidence: number,
): { twins: string[]; mirrored: number } | null {
  const edgeBases = new Set<string>();
  for (const sig of sharedSignatures) {
    const [b1, b2] = parseSignatureBases(sig);
    edgeBases.add(b1);
    edgeBases.add(b2);
  }

  const sharedBases = [...leftByBase.keys()].filter((b) => rightByBase.has(b)).sort();
  const twins: string[] = [];
  for (const base of sharedBases) {
    const left = leftByBase.get(base)!;
    const right = rightByBase.get(base)!;
    if (left.isHistory || right.isHistory) continue;
    const threshold = edgeBases.has(base) ? minEdgeTwinJaccard : minTwinJaccard;
    if (attributeJaccard(left.attributes, right.attributes) >= threshold) twins.push(base);
  }

  const twinSet = new Set(twins);
  let mirrored = 0;
  for (const sig of sharedSignatures) {
    const [b1, b2] = parseSignatureBases(sig);
    if (twinSet.has(b1) && twinSet.has(b2)) mirrored += 1;
  }
  return twins.length + mirrored < minPairEvidence ? null : { twins, mirrored };
}

function expandSamePrefix(
  seeds: ReadonlySet<string>,
  neighbours: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  const found = new Set<string>(seeds);
  const frontier = [...seeds];
  while (frontier.length > 0) {
    const current = frontier.pop()!;
    for (const next of neighbours.get(current) ?? []) {
      if (!found.has(next)) {
        found.add(next);
        frontier.push(next);
      }
    }
  }
  return found;
}

export function detectTermFamilies(
  candidates: readonly TermFamilyCandidate[],
  edges: readonly TermFamilyEdge[],
  options: DetectTermFamiliesOptions = {},
): DetectedTermFamily[] {
  const minTwinJaccard = options.minTwinJaccard ?? MIN_TWIN_JACCARD;
  const minEdgeTwinJaccard = options.minEdgeTwinJaccard ?? MIN_EDGE_TWIN_JACCARD;
  const minPairEvidence = options.minPairEvidence ?? MIN_PAIR_EVIDENCE;
  const historyTokens = options.historyTokens ?? DEFAULT_HISTORY_TOKENS;

  const entities = indexCandidates(candidates, historyTokens);
  const byPrefix = new Map<string, Map<string, IndexedEntity>>();
  const signatures = new Map<string, Set<string>>();
  const neighbours = new Map<string, Set<string>>();
  const prefixesByDomain = new Map<string, Set<string>>();
  const prefixKey = (domain: string, prefix: string): string => `${domain}\u0000${prefix}`;

  for (const entity of entities.values()) {
    const baseMap = getOrInit(byPrefix, prefixKey(entity.domain, entity.prefix), () => new Map());
    if (!baseMap.has(entity.base)) baseMap.set(entity.base, entity);
    getOrInit(prefixesByDomain, entity.domain, () => new Set()).add(entity.prefix);
  }

  for (const edge of edges) {
    const a = entities.get(edge.sourceEntityId);
    const b = entities.get(edge.targetEntityId);
    if (!a || !b || a.id === b.id || a.domain !== b.domain || a.prefix !== b.prefix) continue;
    getOrInit(neighbours, a.id, () => new Set()).add(b.id);
    getOrInit(neighbours, b.id, () => new Set()).add(a.id);
    getOrInit(signatures, prefixKey(a.domain, a.prefix), () => new Set()).add(
      edgeSignatureKey(
        a.base,
        stripLeadingPrefix(edge.sourceAttribute, a.prefix),
        b.base,
        stripLeadingPrefix(edge.targetAttribute, b.prefix),
      ),
    );
  }

  const confirmedMembers = new Map<string, Map<string, IndexedEntity>>();
  const mirroredCounts = new Map<string, number>();

  for (const domain of [...prefixesByDomain.keys()].sort()) {
    const prefixes = [...(prefixesByDomain.get(domain) ?? [])].sort();
    for (let i = 0; i < prefixes.length; i += 1) {
      for (let j = i + 1; j < prefixes.length; j += 1) {
        const keyP = prefixKey(domain, prefixes[i]!);
        const keyQ = prefixKey(domain, prefixes[j]!);
        const mapP = byPrefix.get(keyP);
        const mapQ = byPrefix.get(keyQ);
        if (!mapP || !mapQ) continue;

        const sigQ = signatures.get(keyQ);
        const sharedSigs = new Set<string>();
        if (sigQ) {
          for (const sig of signatures.get(keyP) ?? []) {
            if (sigQ.has(sig)) sharedSigs.add(sig);
          }
        }
        const confirmed = confirmPrefixPair(
          mapP, mapQ, sharedSigs, minTwinJaccard, minEdgeTwinJaccard, minPairEvidence,
        );
        if (confirmed === null) continue;

        const membersP = getOrInit(confirmedMembers, keyP, () => new Map());
        const membersQ = getOrInit(confirmedMembers, keyQ, () => new Map());
        for (const base of confirmed.twins) {
          const entP = mapP.get(base);
          const entQ = mapQ.get(base);
          if (entP) membersP.set(base, entP);
          if (entQ) membersQ.set(base, entQ);
        }
        mirroredCounts.set(keyP, (mirroredCounts.get(keyP) ?? 0) + confirmed.mirrored);
        mirroredCounts.set(keyQ, (mirroredCounts.get(keyQ) ?? 0) + confirmed.mirrored);
      }
    }
  }

  const families: DetectedTermFamily[] = [];
  const assignedTerms = new Set<string>();
  for (const key of [...confirmedMembers.keys()].sort()) {
    const sepIdx = key.indexOf("\u0000");
    const domain = key.slice(0, sepIdx);
    const prefix = key.slice(sepIdx + 1);
    const twinIds = new Set([...confirmedMembers.get(key)!.values()].map((e) => e.id));
    const memberIds = expandSamePrefix(twinIds, neighbours);
    const sortedMemberIds = [...memberIds].sort((a, b) =>
      (entities.get(a)?.name ?? a).localeCompare(entities.get(b)?.name ?? b),
    );

    const members: Record<string, string> = {};
    for (const entityId of sortedMemberIds) {
      const entity = entities.get(entityId);
      if (!entity) continue;
      for (const termId of entity.termIds) {
        if (assignedTerms.has(termId)) continue;
        assignedTerms.add(termId);
        members[termId] = entity.base;
      }
    }

    families.push({
      familyId: `fam:${domain.toLowerCase()}:${prefix.toLowerCase()}`,
      domain,
      prefix,
      members,
      twins: twinIds.size,
      expanded: memberIds.size - twinIds.size,
      mirroredEdges: mirroredCounts.get(key) ?? 0,
    });
  }
  return families;
}

export function detectTermFamiliesFromOntology(
  terms: readonly OntologyTerm[],
  relations: readonly OntologyRelation[],
  options: DetectTermFamiliesOptions = {},
): DetectedTermFamily[] {
  return detectTermFamilies(
    terms.map((term) => ({
      entityId: term.termId,
      domain: term.domain,
      name: term.canonicalName,
      termId: term.termId,
      attributes: term.attributes.map((attr) => attr.name),
    })),
    relations.map((rel) => ({
      sourceEntityId: rel.sourceTermId,
      targetEntityId: rel.targetTermId,
      sourceAttribute: rel.relationKind,
      targetAttribute: rel.relationKind,
    })),
    options,
  );
}
