import { findConnectingPaths } from "./join-paths";
import type { JoinPath } from "./join-paths";
import type { OntologyStore } from "./store";
import { assertValidSensitivity, normalizeTermKey, tokenizeLower } from "./types";
import type {
  OntologyCertification,
  OntologyMetric,
  OntologySensitivity,
  OntologyTerm,
  OntologyTermFamily,
} from "./types";

export type AnswerabilityVerdict = "answerable" | "partial" | "unanswerable";
export type ConceptMatchKind =
  | "exact_canonical"
  | "exact_synonym"
  | "family_prefix"
  | "token_overlap"
  | "metric_match";

export interface ResolvedOntologyConcept {
  readonly queryConcept: string;
  readonly termId: string;
  readonly canonicalName: string;
  readonly matchedBy: ConceptMatchKind;
  readonly certification: OntologyCertification;
  readonly score: number;
  readonly domain: string;
  readonly sensitivity: OntologySensitivity;
}

export interface OntologyCoverageReport {
  readonly question: string;
  readonly sensitivityCeiling: OntologySensitivity;
  readonly candidates: string[];
  readonly coverage: number;
  readonly verdict: AnswerabilityVerdict;
  readonly resolved: ResolvedOntologyConcept[];
  readonly missing: string[];
  readonly joinPaths: JoinPath[];
  readonly suggestedMetrics: OntologyMetric[];
  readonly clarification: string | null;
}

export interface AnswerabilityOptions {
  readonly sensitivityCeiling?: OntologySensitivity | undefined;
  readonly allowedSubjects?: readonly string[] | null | undefined;
  readonly maxJoinHops?: number | undefined;
  readonly minTokenOverlap?: number | undefined;
}

const QUESTION_STOPWORDS: ReadonlySet<string> = new Set([
  "a", "about", "above", "across", "after", "all", "also", "am", "an", "and",
  "any", "are", "as", "at", "be", "because", "been", "before", "being", "between",
  "both", "but", "by", "can", "check", "compare", "connected", "connects", "could", "count",
  "current", "currently", "describe", "did", "do", "does", "doing", "done", "during", "each",
  "explain", "find", "for", "from", "get", "give", "had", "has", "have", "having",
  "he", "her", "here", "him", "his", "how", "i", "if", "in", "include",
  "into", "is", "it", "its", "know", "last", "link", "linked", "links", "list",
  "many", "may", "me", "might", "more", "most", "much", "my", "need", "no",
  "not", "now", "number", "of", "on", "one", "only", "or", "other", "our",
  "out", "over", "own", "please", "relate", "related", "relates", "relationship", "relationships", "same",
  "see", "she", "should", "show", "some", "status", "still", "such", "summarize", "summary",
  "tell", "than", "that", "the", "their", "them", "then", "there", "these", "they",
  "this", "those", "through", "to", "today", "total", "under", "up", "us", "use",
  "used", "using", "value", "values", "was", "we", "were", "what", "when", "where",
  "which", "while", "who", "whom", "why", "will", "with", "within", "without", "work",
  "works", "would", "you", "your",
]);

function tokenizeForMatching(text: string): string[] {
  return tokenizeLower(text).filter((tok) => !QUESTION_STOPWORDS.has(tok));
}

function tokenSetOverlapScore(qSet: ReadonlySet<string>, tSet: ReadonlySet<string>): number {
  if (qSet.size === 0 || tSet.size === 0) return 0;
  let hits = 0;
  for (const tok of qSet) if (tSet.has(tok)) hits += 1;
  if (hits === 0) return 0;
  return 0.6 * (hits / Math.min(qSet.size, tSet.size)) + 0.4 * (hits / (qSet.size + tSet.size - hits));
}

function findPhraseOccurrences(haystackLower: string, phraseLower: string): Array<[number, number]> {
  const results: Array<[number, number]> = [];
  if (phraseLower.length < 2) return results;
  for (let fromIndex = 0; fromIndex < haystackLower.length; ) {
    const idx = haystackLower.indexOf(phraseLower, fromIndex);
    if (idx === -1) break;
    const before = idx > 0 ? haystackLower[idx - 1] ?? " " : " ";
    const after = idx + phraseLower.length < haystackLower.length ? haystackLower[idx + phraseLower.length] ?? " " : " ";
    if (!/[a-z0-9_]/.test(before) && !/[a-z0-9_]/.test(after)) {
      results.push([idx, idx + phraseLower.length]);
    }
    fromIndex = idx + phraseLower.length;
  }
  return results;
}

export function extractQuestionConcepts(question: string, visibleLexicon: readonly string[] = []): string[] {
  const trimmed = question.trim();
  if (trimmed.length === 0) return [];

  const chosenSpans: Array<{ start: number; end: number; text: string }> = [];
  const addSpanIfFree = (start: number, end: number, rawText: string): void => {
    const cleaned = rawText.trim().replace(/^["'`.,;:!?()[\]]+|["'`.,;:!?()[\]]+$/g, "");
    if (cleaned.length < 2 || QUESTION_STOPWORDS.has(cleaned.toLowerCase())) return;
    if (chosenSpans.some((s) => s.start < end && start < s.end)) return;
    chosenSpans.push({ start, end, text: cleaned });
  };

  for (const m of trimmed.matchAll(/"([^"]{2,})"|'([^']{2,})'/g)) {
    const inner = m[1] ?? m[2];
    if (inner !== undefined && m.index !== undefined) addSpanIfFree(m.index, m.index + m[0].length, inner);
  }

  const lowerQuestion = trimmed.toLowerCase();
  const sortedLexicon = [...new Set(visibleLexicon)]
    .map((e) => e.trim())
    .filter((e) => e.length >= 2 && !QUESTION_STOPWORDS.has(e.toLowerCase()))
    .sort((a, b) => b.length - a.length);
  for (const phrase of sortedLexicon) {
    for (const [start, end] of findPhraseOccurrences(lowerQuestion, phrase.toLowerCase())) {
      addSpanIfFree(start, end, trimmed.slice(start, end));
    }
  }

  for (const m of trimmed.matchAll(/\b[A-Za-z][A-Za-z0-9]*(?:[_:-][A-Za-z0-9]+)+\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b/g)) {
    if (m.index !== undefined) addSpanIfFree(m.index, m.index + m[0].length, m[0]);
  }

  for (const m of trimmed.matchAll(/\b([A-Z][A-Za-z0-9]*(?:\s+[A-Z][A-Za-z0-9]*)+)\b/g)) {
    if (m[1] === undefined || m.index === undefined) continue;
    const words = m[1].split(/\s+/);
    let offset = 0;
    while (words.length > 1 && QUESTION_STOPWORDS.has(words[0]!.toLowerCase())) {
      offset += words.shift()!.length + 1;
    }
    const candidate = words.join(" ");
    if (candidate.length >= 2) addSpanIfFree(m.index + offset, m.index + offset + candidate.length, candidate);
  }

  for (const m of trimmed.matchAll(/[A-Za-z0-9][A-Za-z0-9_-]*/g)) {
    const word = m[0];
    if (m.index === undefined || word.length < 2 || QUESTION_STOPWORDS.has(word.toLowerCase()) || /^\d+$/.test(word)) continue;
    addSpanIfFree(m.index, m.index + word.length, word);
  }

  chosenSpans.sort((a, b) => a.start - b.start);
  const seenKeys = new Set<string>();
  const concepts: string[] = [];
  for (const span of chosenSpans) {
    const norm = normalizeTermKey(span.text);
    if (norm.length === 0 || seenKeys.has(norm)) continue;
    seenKeys.add(norm);
    concepts.push(span.text);
  }
  return concepts;
}

interface IndexedTerm {
  readonly term: OntologyTerm;
  readonly canonicalLower: string;
  readonly synonymLowers: ReadonlySet<string>;
  readonly synonymNorms: ReadonlySet<string>;
  readonly tokenSet: ReadonlySet<string>;
}

interface IndexedMetric {
  readonly metric: OntologyMetric;
  readonly nameLower: string;
  readonly nameNorm: string;
  readonly nameTokenSet: ReadonlySet<string>;
  readonly fullTokenSet: ReadonlySet<string>;
}

interface CandidateResolution {
  readonly term?: OntologyTerm | undefined;
  readonly metric?: OntologyMetric | undefined;
  readonly matchedBy: ConceptMatchKind;
  readonly score: number;
}

function resolveConcept(
  concept: string,
  indexedTerms: readonly IndexedTerm[],
  indexedMetrics: readonly IndexedMetric[],
  familiesById: ReadonlyMap<string, OntologyTermFamily>,
  minTokenOverlap: number,
): CandidateResolution | null {
  const normConcept = normalizeTermKey(concept);
  const conceptLower = concept.trim().toLowerCase();
  const conceptTokenSet = new Set(tokenizeForMatching(concept));

  let best: CandidateResolution | null = null;
  const consider = (cand: CandidateResolution): void => {
    if (best === null || cand.score > best.score) {
      best = cand;
      return;
    }
    if (cand.score < best.score) return;
    const candCert = (cand.term?.certification ?? cand.metric?.certification) === "certified" ? 1 : 0;
    const bestCert = (best.term?.certification ?? best.metric?.certification) === "certified" ? 1 : 0;
    if (candCert !== bestCert) {
      if (candCert > bestCert) best = cand;
      return;
    }
    if ((cand.term?.evidenceCount ?? 0) > (best.term?.evidenceCount ?? 0)) best = cand;
  };

  for (const item of indexedTerms) {
    const { term } = item;
    if (term.normalizedKey === normConcept || item.canonicalLower === conceptLower) {
      consider({ term, matchedBy: "exact_canonical", score: 1.0 });
      continue;
    }
    if (item.synonymLowers.has(conceptLower) || item.synonymNorms.has(normConcept)) {
      consider({ term, matchedBy: "exact_synonym", score: 0.95 });
      continue;
    }
    const family = term.familyId !== null ? familiesById.get(term.familyId) : undefined;
    const baseName = family?.members[term.termId];
    if (
      family !== undefined &&
      (family.prefix.toLowerCase() === conceptLower || (baseName !== undefined && normalizeTermKey(baseName) === normConcept))
    ) {
      consider({ term, matchedBy: "family_prefix", score: 0.85 });
      continue;
    }
    const overlap = tokenSetOverlapScore(conceptTokenSet, item.tokenSet);
    if (overlap >= minTokenOverlap) {
      consider({ term, matchedBy: "token_overlap", score: Number((0.5 + 0.34 * overlap).toFixed(4)) });
    }
  }

  const metricThreshold = Math.max(minTokenOverlap, 0.6);
  for (const item of indexedMetrics) {
    const { metric } = item;
    if (item.nameNorm === normConcept || item.nameLower === conceptLower) {
      consider({ metric, matchedBy: "metric_match", score: 0.96 });
      continue;
    }
    const overlap = tokenSetOverlapScore(conceptTokenSet, item.fullTokenSet);
    if (overlap >= metricThreshold) {
      consider({ metric, matchedBy: "metric_match", score: Number((0.5 + 0.3 * overlap).toFixed(4)) });
    }
  }

  return best;
}

export function checkAnswerable(
  store: OntologyStore,
  question: string,
  opts: AnswerabilityOptions = {},
): OntologyCoverageReport {
  const sensitivityCeiling = assertValidSensitivity(opts.sensitivityCeiling ?? "public");
  const minTokenOverlap = opts.minTokenOverlap ?? 0.5;
  const { terms: visibleTerms, relations: visibleRelations, metrics: visibleMetrics } =
    store.listScopedSnapshot({ sensitivityCeiling, allowedSubjects: opts.allowedSubjects });

  const termMap = new Map<string, OntologyTerm>();
  const lexicon: string[] = [];
  const indexedTerms: IndexedTerm[] = visibleTerms.map((term) => {
    termMap.set(term.termId, term);
    lexicon.push(term.canonicalName, ...term.synonyms);
    return {
      term,
      canonicalLower: term.canonicalName.toLowerCase(),
      synonymLowers: new Set(term.synonyms.map((s) => s.toLowerCase())),
      synonymNorms: new Set(term.synonyms.map(normalizeTermKey)),
      tokenSet: new Set(tokenizeForMatching([term.canonicalName, ...term.synonyms, term.domain].join(" "))),
    };
  });

  const indexedMetrics: IndexedMetric[] = visibleMetrics.map((metric) => {
    const spaced = metric.name.replace(/_/g, " ");
    lexicon.push(metric.name, spaced);
    return {
      metric,
      nameLower: metric.name.toLowerCase(),
      nameNorm: normalizeTermKey(metric.name),
      nameTokenSet: new Set(tokenizeForMatching(spaced)),
      fullTokenSet: new Set(tokenizeForMatching(`${spaced} ${metric.description}`)),
    };
  });

  const familiesById = new Map(store.listTermFamilies().map((f) => [f.familyId, f]));
  const candidates = extractQuestionConcepts(question, lexicon);
  const resolved: ResolvedOntologyConcept[] = [];
  const missing: string[] = [];
  const suggestedMetricsById = new Map<string, OntologyMetric>();

  for (const concept of candidates) {
    const match = resolveConcept(concept, indexedTerms, indexedMetrics, familiesById, minTokenOverlap);
    if (match === null) {
      missing.push(concept);
      continue;
    }
    if (match.term !== undefined) {
      resolved.push({
        queryConcept: concept,
        termId: match.term.termId,
        canonicalName: match.term.canonicalName,
        matchedBy: match.matchedBy,
        certification: match.term.certification,
        score: match.score,
        domain: match.term.domain,
        sensitivity: match.term.sensitivity,
      });
    } else if (match.metric !== undefined) {
      suggestedMetricsById.set(match.metric.metricId, match.metric);
      resolved.push({
        queryConcept: concept,
        termId: match.metric.termId ?? match.metric.metricId,
        canonicalName: match.metric.name,
        matchedBy: "metric_match",
        certification: match.metric.certification,
        score: match.score,
        domain: match.metric.grain,
        sensitivity: match.metric.sensitivity,
      });
    }
  }

  const resolvedTermIdSet = new Set(resolved.map((r) => r.termId).filter((id) => termMap.has(id)));
  const questionTokenSet = new Set(tokenizeForMatching(question));
  for (const item of indexedMetrics) {
    const { metric } = item;
    if (
      (metric.termId !== null && resolvedTermIdSet.has(metric.termId)) ||
      tokenSetOverlapScore(questionTokenSet, item.nameTokenSet) >= 0.5
    ) {
      suggestedMetricsById.set(metric.metricId, metric);
    }
  }

  const joinPaths = findConnectingPaths(visibleRelations, [...resolvedTermIdSet], {
    sensitivityCeiling,
    termMap,
    allowedSubjects: opts.allowedSubjects,
    maxHops: opts.maxJoinHops ?? 6,
  });

  const coverage = candidates.length === 0 ? 0 : Number((resolved.length / candidates.length).toFixed(4));
  const verdict: AnswerabilityVerdict =
    candidates.length > 0 && coverage >= 0.85 ? "answerable" : coverage > 0 ? "partial" : "unanswerable";

  let clarification: string | null = null;
  if (candidates.length === 0) {
    clarification = "No domain concepts were detected in the question. Specify the entity, project, or metric you want to inspect.";
  } else if (coverage < 1.0) {
    const missingList = missing.map((m) => `"${m}"`).join(", ");
    clarification =
      resolved.length === 0
        ? `None of the requested concepts (${missingList}) exist in the visible ontology at sensitivity ceiling "${sensitivityCeiling}". Confirm the term names, certify synonyms, or broaden scope.`
        : `Found ${resolved.map((r) => r.canonicalName).join(", ")}, but could not resolve ${missingList} in the visible ontology at sensitivity ceiling "${sensitivityCeiling}". Clarify or map these terms before answering.`;
  }

  return {
    question,
    sensitivityCeiling,
    candidates,
    coverage,
    verdict,
    resolved,
    missing,
    joinPaths,
    suggestedMetrics: [...suggestedMetricsById.values()],
    clarification,
  };
}
