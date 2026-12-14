import { findConnectingPaths } from "./join-paths";
import type { JoinPath } from "./join-paths";
import type { OntologyStore } from "./store";
import { assertValidSensitivity, getOrInit, normalizeTermKey, tokenizeLower } from "./types";
import type { OntologyMetric, OntologyRelation, OntologySensitivity, OntologyTerm } from "./types";

export type OntologyRetrievePurpose = "information" | "relations" | "metrics" | "all";

export interface RetrieveOptions {
  readonly purpose?: OntologyRetrievePurpose | undefined;
  readonly maxChars?: number | undefined;
  readonly fullHits?: number | undefined;
  readonly sensitivityCeiling?: OntologySensitivity | undefined;
  readonly allowedSubjects?: readonly string[] | null | undefined;
  readonly limit?: number | undefined;
  readonly maxJoinHops?: number | undefined;
}

export interface ScoredOntologyTerm {
  readonly term: OntologyTerm;
  readonly score: number;
  readonly tier: "full" | "summary";
}

export interface OntologyRetrieveResult {
  readonly query: string;
  readonly purpose: OntologyRetrievePurpose;
  readonly sensitivityCeiling: OntologySensitivity;
  readonly terms: ScoredOntologyTerm[];
  readonly relations: OntologyRelation[];
  readonly joinPaths: JoinPath[];
  readonly metrics: OntologyMetric[];
  readonly rendered: string;
  readonly truncated: boolean;
  readonly totalChars: number;
}

interface ParsedQuery {
  readonly empty: boolean;
  readonly lower: string;
  readonly norm: string;
  readonly tokens: readonly string[];
}

function parseQuery(query: string): ParsedQuery {
  const trimmed = query.trim();
  if (trimmed.length === 0) return { empty: true, lower: "", norm: "", tokens: [] };
  return {
    empty: false,
    lower: trimmed.toLowerCase(),
    norm: normalizeTermKey(trimmed),
    tokens: tokenizeLower(trimmed, 2),
  };
}

function scoreTermAgainstQuery(term: OntologyTerm, q: ParsedQuery): number {
  if (q.empty) return 1.0;
  const canonLower = term.canonicalName.toLowerCase();
  if (term.normalizedKey === q.norm || canonLower === q.lower) return 1.0;
  if (term.synonyms.some((s) => s.toLowerCase() === q.lower || normalizeTermKey(s) === q.norm)) return 0.95;
  if (canonLower.includes(q.lower)) return 0.88;
  if (term.synonyms.some((s) => s.toLowerCase().includes(q.lower))) return 0.84;
  if (term.domain.toLowerCase() === q.lower) return 0.8;
  if (q.tokens.length === 0) return 0;

  const nameTokens = new Set(tokenizeLower(`${term.canonicalName} ${term.synonyms.join(" ")}`, 2));
  const attrTokens = new Set(tokenizeLower(term.attributes.map((a) => `${a.name} ${a.description ?? ""}`).join(" "), 2));
  const descTokens = new Set(tokenizeLower(`${term.description} ${term.domain} ${term.kind}`, 2));

  let nameHits = 0;
  let attrHits = 0;
  let descHits = 0;
  for (const tok of q.tokens) {
    if (nameTokens.has(tok)) nameHits += 1;
    else if (attrTokens.has(tok)) attrHits += 1;
    else if (descTokens.has(tok)) descHits += 1;
  }
  if (nameHits + attrHits + descHits === 0) return 0;
  const weighted = (nameHits + attrHits * 0.7 + descHits * 0.45) / q.tokens.length;
  return Number(Math.min(0.82, weighted).toFixed(4));
}

function scoreMetricAgainstQuery(metric: OntologyMetric, q: ParsedQuery): number {
  if (q.empty) return 1.0;
  const nameLower = metric.name.toLowerCase();
  if (normalizeTermKey(metric.name) === q.norm || nameLower === q.lower) return 1.0;
  if (nameLower.includes(q.lower)) return 0.85;
  if (q.tokens.length === 0) return 0;
  const mTokens = new Set(tokenizeLower(`${metric.name.replace(/_/g, " ")} ${metric.description} ${metric.grain}`, 2));
  let hits = 0;
  for (const tok of q.tokens) if (mTokens.has(tok)) hits += 1;
  return hits === 0 ? 0 : Number((0.75 * (hits / q.tokens.length)).toFixed(4));
}

function renderFullTerm(
  term: OntologyTerm,
  incident: readonly OntologyRelation[],
  termMap: ReadonlyMap<string, OntologyTerm>,
): string {
  const familySuffix = term.familyId !== null ? ` family=${term.familyId}` : "";
  const lines = [
    `### ${term.canonicalName} [${term.certification}] (${term.kind}, domain=${term.domain}, sensitivity=${term.sensitivity}${familySuffix})`,
  ];
  if (term.description.length > 0) lines.push(`Description: ${term.description}`);
  if (term.synonyms.length > 0) lines.push(`Synonyms: ${term.synonyms.join(", ")}`);
  if (term.attributes.length > 0) {
    lines.push(
      `Attributes: ${term.attributes
        .map((a) => `${a.name}${a.values?.length ? `=${a.values.slice(0, 3).join("|")}` : ""}`)
        .join(", ")}`,
    );
  }
  if (incident.length > 0) {
    const relText = incident
      .slice(0, 8)
      .map((r) => {
        const tag = `${r.relationKind}${r.isDefaultJoin ? "*" : ""}`;
        if (r.sourceTermId === term.termId) {
          return `--[${tag}]--> ${termMap.get(r.targetTermId)?.canonicalName ?? r.targetTermId} (ev=${r.evidenceCount})`;
        }
        return `<--[${tag}]-- ${termMap.get(r.sourceTermId)?.canonicalName ?? r.sourceTermId} (ev=${r.evidenceCount})`;
      })
      .join("; ");
    lines.push(`Relations: ${relText}`);
  }
  if (term.provenance.length > 0) lines.push(`Provenance: ${term.provenance.slice(0, 6).join(", ")}`);
  return lines.join("\n");
}

function renderCompactTerm(term: OntologyTerm): string {
  const desc = term.description.length > 90 ? `${term.description.slice(0, 87).trimEnd()}...` : term.description;
  return `- [${term.certification}] ${term.canonicalName} (${term.domain}/${term.kind}, ev=${term.evidenceCount})${desc ? `: ${desc}` : ""}`;
}

export function retrieveOntology(
  store: OntologyStore,
  query: string,
  opts: RetrieveOptions = {},
): OntologyRetrieveResult {
  const purpose: OntologyRetrievePurpose = opts.purpose ?? "all";
  const maxChars = Math.max(64, Math.floor(opts.maxChars ?? 4000));
  const fullHits = Math.max(0, Math.floor(opts.fullHits ?? 2));
  const limit = Math.max(1, Math.floor(opts.limit ?? 20));
  const sensitivityCeiling = assertValidSensitivity(opts.sensitivityCeiling ?? "public");

  const { terms: visibleTerms, relations: visibleRelations, metrics: visibleMetrics } =
    store.listScopedSnapshot({ sensitivityCeiling, allowedSubjects: opts.allowedSubjects });
  const parsedQuery = parseQuery(query);
  const termMap = new Map(visibleTerms.map((t) => [t.termId, t]));

  const certRank = (c: string): number => (c === "certified" ? 0 : 1);
  const scoredTerms: ScoredOntologyTerm[] = visibleTerms
    .map((term) => ({ term, score: scoreTermAgainstQuery(term, parsedQuery) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) =>
      certRank(a.term.certification) - certRank(b.term.certification) ||
      b.score - a.score ||
      b.term.evidenceCount - a.term.evidenceCount ||
      a.term.normalizedKey.localeCompare(b.term.normalizedKey),
    )
    .slice(0, limit)
    .map((entry, idx) => ({ term: entry.term, score: entry.score, tier: idx < fullHits ? "full" : "summary" }));

  const returnedTermIds = scoredTerms.map((s) => s.term.termId);
  const returnedTermIdSet = new Set(returnedTermIds);

  const relevantRelations: OntologyRelation[] = [];
  const incidentByTerm = new Map<string, OntologyRelation[]>();
  for (const rel of visibleRelations) {
    const hasSrc = returnedTermIdSet.has(rel.sourceTermId);
    const hasDst = returnedTermIdSet.has(rel.targetTermId);
    if (!hasSrc && !hasDst) continue;
    relevantRelations.push(rel);
    if (hasSrc) getOrInit(incidentByTerm, rel.sourceTermId, () => []).push(rel);
    if (hasDst && rel.targetTermId !== rel.sourceTermId) {
      getOrInit(incidentByTerm, rel.targetTermId, () => []).push(rel);
    }
  }

  const joinPaths = findConnectingPaths(visibleRelations, returnedTermIds, {
    sensitivityCeiling,
    termMap,
    allowedSubjects: opts.allowedSubjects,
    maxHops: opts.maxJoinHops ?? 6,
  });

  const rankedMetrics = visibleMetrics
    .map((metric) => {
      let score = scoreMetricAgainstQuery(metric, parsedQuery);
      if (metric.termId !== null && returnedTermIdSet.has(metric.termId)) score = Math.max(score, 0.75);
      return { metric, score };
    })
    .filter((entry) => entry.score > 0 || parsedQuery.empty)
    .sort((a, b) =>
      certRank(a.metric.certification) - certRank(b.metric.certification) ||
      b.score - a.score ||
      a.metric.name.localeCompare(b.metric.name),
    )
    .map((entry) => entry.metric);

  const sections: string[] = [
    `Ontology Retrieval (purpose=${purpose}, ceiling=${sensitivityCeiling}, terms=${scoredTerms.length}, metrics=${rankedMetrics.length})`,
  ];

  if (purpose === "information" || purpose === "all") {
    const fullEntries = scoredTerms.filter((s) => s.tier === "full");
    const compactEntries = scoredTerms.filter((s) => s.tier === "summary");
    if (fullEntries.length > 0) {
      sections.push("## Full Terms", ...fullEntries.map((e) => renderFullTerm(e.term, incidentByTerm.get(e.term.termId) ?? [], termMap)));
    }
    if (compactEntries.length > 0) {
      sections.push("## Compact Terms", ...compactEntries.map((e) => renderCompactTerm(e.term)));
    }
  }

  if (purpose === "relations" || purpose === "all") {
    if (joinPaths.length > 0) {
      sections.push(
        "## Join Paths",
        ...joinPaths.map((jp) => `- (${jp.hops} hop${jp.hops === 1 ? "" : "s"}, ev=${jp.totalEvidence}) ${jp.pathString}`),
      );
    } else if (purpose === "relations" && relevantRelations.length > 0) {
      sections.push(
        "## Relations",
        ...relevantRelations.slice(0, 12).map((rel) => {
          const src = termMap.get(rel.sourceTermId)?.canonicalName ?? rel.sourceTermId;
          const dst = termMap.get(rel.targetTermId)?.canonicalName ?? rel.targetTermId;
          return `- ${src} --[${rel.relationKind}${rel.isDefaultJoin ? "*" : ""}]--> ${dst} (ev=${rel.evidenceCount})`;
        }),
      );
    }
  }

  if ((purpose === "metrics" || purpose === "all") && rankedMetrics.length > 0) {
    sections.push(
      "## Metrics",
      ...rankedMetrics.map((m) => `- [${m.certification}] ${m.name} (grain=${m.grain}): ${m.description} | expr: ${m.expression}`),
    );
  }

  let rendered = "";
  let truncated = false;
  for (const chunk of sections) {
    const candidate = rendered.length === 0 ? chunk : `${rendered}\n${chunk}`;
    if (candidate.length <= maxChars) {
      rendered = candidate;
      continue;
    }
    truncated = true;
    const remaining = maxChars - rendered.length;
    if (remaining > 16) {
      const sep = rendered.length === 0 ? "" : "\n";
      const sliceLen = Math.max(0, remaining - sep.length - 3);
      if (sliceLen > 0) rendered = `${rendered}${sep}${chunk.slice(0, sliceLen).trimEnd()}...`;
    }
    break;
  }
  if (rendered.length > maxChars) {
    rendered = `${rendered.slice(0, Math.max(0, maxChars - 3))}...`;
    truncated = true;
  }

  return {
    query,
    purpose,
    sensitivityCeiling,
    terms: scoredTerms,
    relations: relevantRelations,
    joinPaths,
    metrics: rankedMetrics,
    rendered,
    truncated,
    totalChars: rendered.length,
  };
}
