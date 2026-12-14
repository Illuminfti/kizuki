import { admitsEvidence, type EvidenceCheck } from "./evidence";
import type { Database } from "bun:sqlite";
import { isPlainObject, parseStringArrayJson, sha256Hex } from "./db";
import { evidenceCommitment, historyPattern, validExperimentQuery } from "./history";

interface Entry {
  id: string;
  scope_key: string;
  condition: string;
  verification: string;
  recommendation: string;
  created_at: string;
  citations_json: string;
}

interface Lesson {
  id: string;
  problem: string;
  first: string;
  second: string;
  reviewed: readonly string[];
  digest: string;
  seal?: string;
  created: string;
}

interface Proof {
  id: string;
  recordHash: string;
  evidence: string | null;
  sealed: boolean;
  created: string;
  project: string;
  privatePhrases: readonly string[];
  problem: string;
  round: number;
  digest: string;
  test: string;
}

const tag = (value: string): string => sha256Hex(value).slice(0, 24);
const condition = (problem: string, id: string) => `simhistory simkey${tag(problem)} simid${id}`;
const digest = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const source = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{24}$/.test(v);

function record(row: Entry): Record<string, unknown> | null {
  if (!row.verification || row.verification.length > 32_768) return null;
  try {
    const v: unknown = JSON.parse(row.verification);
    return isPlainObject(v) ? v : null;
  } catch { return null; }
}

// Match the private writer's narrow shared schema. An extra field, unsafe
// recommendation, citation or literal project name would leak via native
// search even if the shorter helper response omitted it.
const unsafe = /\b(?:bearer|private[ _-]?key|secret|password|passwd|seed phrase|mnemonic|credential|oauth|api[ _-]?key|access[ _-]?token|authorization)\b|\.env\b|\bsk-|gh[pousr]_|github_pat_|exp[ _-][a-z0-9]{9}[ _-][a-f0-9]{12}|AKIA|AIza|xox[baprs]-|[A-Za-z0-9_]{32,}|\d{9,}|\d+\.\d+\.\d+\.\d+/i;
const words = (s: string) => " " + s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join(" ") + " ";
function safe(s: unknown): s is string {
  return typeof s === "string" && s.trim().length > 0 && /^[a-z0-9 .,()+_'-]{1,240}$/i.test(s) && !unsafe.test(s) && !unsafe.test(s.replace(/[_-]/g, " "));
}

function lesson(row: Entry): Lesson | null {
  const v = record(row);
  if (!v || v.kind !== "shared" || !isPlainObject(v.lesson) || typeof v.lesson.problem !== "string" ||
      !Array.isArray(v.sources) || v.sources.length !== 2) return null;
  const [a,b] = v.sources;
  if (!source(a) || !source(b) || a >= b) return null;
  const problem = v.lesson.problem;
  const reviewed = [problem, v.lesson.context, v.lesson.guidance, v.lesson.check];
  if (!reviewed.every(safe) || !validExperimentQuery("sim-" + problem) ||
      reviewed.some(text => [a,b].some(key => text.toLowerCase().includes(key))) ||
      row.recommendation !== "Experiment evidence" ||
      row.condition !== condition(problem, tag(`shared:${a}:${b}`))) return null;
  // Canonical compact serialization rejects duplicates and unknown fields.
  const lesson = { problem, context:v.lesson.context, guidance:v.lesson.guidance, check:v.lesson.check };
  if (JSON.stringify({ kind:"shared", lesson, sources:[a,b] }) !== row.verification) return null;
  const hash = sha256Hex(row.verification);
  const cites = parseStringArrayJson(row.citations_json);
  const seal = cites.find(c => c.startsWith("sim-support:"));
  if (!cites.includes("sha256:" + hash) || cites.length !== (seal ? 2 : 1)) return null;
  return { id: row.id, problem, first: condition(problem, a), second: condition(problem, b),
    reviewed, digest:hash, ...(seal ? { seal } : {}), created:row.created_at };
}

function identifier(v: unknown): v is string {
  return safe(v) && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(v) && !v.includes("..");
}

// Rebuild the exact wire form. JSON.stringify otherwise moves numeric-looking
// case names ahead of other keys, breaking sorted maps with keys like 2, 10.
function caseMap(keys: string[], cases: Record<string,unknown>): string {
  return "{" + keys.map(k => JSON.stringify(k) + ":" + String(cases[k])).join(",") + "}";
}

function proof(row: Entry): Proof | null {
  const v = record(row);
  if (row.recommendation !== "Experiment evidence" || !v || v.kind !== "attempt" || !isPlainObject(v.plan) || !isPlainObject(v.verdict) ||
      !validExperimentQuery(row.scope_key) || row.scope_key === "sim-harnesses") return null;
  const p = v.plan, score = v.verdict;
  const project = row.scope_key.slice(4);
  if (!identifier(p.problem) || typeof p.round !== "number" || !Number.isInteger(p.round) || p.round < 1 || p.round > 0xffffffff ||
      ![p.candidate,p.model,p.harness,p.benchmark].every(identifier) ||
      ![p.diagnosis,p.edit,p.why].every(safe) || (p.prior !== undefined && !source(p.prior)) ||
      !Array.isArray(p.files) || p.files.length === 0 || p.files.length > 12 || !p.files.every(identifier) ||
      new Set(p.files).size !== p.files.length || !Array.isArray(p.predicted) || !p.predicted.length ||
      !isPlainObject(p.baseline) || !isPlainObject(score.results) || score.retained !== true ||
      !digest(score.proof) || !digest(score.receipt) || score.proof === score.receipt) return null;
  if (row.condition !== condition(p.problem, tag(`${project}:${p.problem}:${p.round}:${p.candidate}`))) return null;
  const baseline = p.baseline, results = score.results;
  const keys = Object.keys(baseline).sort();
  if (keys.length === 0 || keys.length > 32 || keys.length !== Object.keys(results).length ||
      score.passed !== keys.length || score.total !== keys.length ||
      !keys.every(key => identifier(key) && typeof baseline[key] === "boolean" && results[key] === true) ||
      !p.predicted.every(key => typeof key === "string" && Object.hasOwn(baseline, key) && baseline[key] === false) ||
      !keys.some(key => baseline[key] === false)) return null;
  if (!Array.isArray(score.fixed) || !Array.isArray(score.missed) || score.missed.length !== 0 ||
      !Array.isArray(score.regressions) || score.regressions.length !== 0 ||
      JSON.stringify(score.fixed) !== JSON.stringify(keys.filter(k => baseline[k] === false))) return null;
  // Canonical byte equality also rejects duplicates and unknown fields.
  const fields = JSON.stringify({ problem:p.problem, round:p.round, candidate:p.candidate,
    diagnosis:p.diagnosis, edit:p.edit, why:p.why, files:p.files, model:p.model, harness:p.harness, benchmark:p.benchmark });
  const rest = JSON.stringify({ predicted:[...new Set(p.predicted)].sort(), prior:p.prior });
  const frozen = fields.slice(0,-1) + ',"baseline":' + caseMap(keys, baseline) + ',' + rest.slice(1);
  const prefix = '{"kind":"attempt","plan":' + frozen + ',"verdict":';
  const scoreFields = JSON.stringify({ receipt:score.receipt, proof:score.proof, fixed:score.fixed, missed:[],
    regressions:[], passed:keys.length, total:keys.length, retained:true });
  if (row.verification !== prefix + '{"results":' + caseMap(keys,results) + ',' + scoreFields.slice(1) + '}') return null;
  const cites = parseStringArrayJson(row.citations_json);
  const initial = sha256Hex(prefix + 'null}');
  const recordHash = sha256Hex(row.verification);
  const starts = cites.filter(c => c.startsWith("sim-plan:"));
  const seals = cites.filter(c => c.startsWith("sim-verdict:"));
  const evidence = evidenceCommitment(cites, score.proof);
  if (evidence === undefined || (evidence !== null && seals.length !== 1) ||
      !cites.includes("sha256:" + score.receipt) || !cites.includes("sha256:" + initial) ||
      starts.length > 1 || seals.length > 1 ||
      (starts.length === 1 && (starts[0] !== "sim-plan:" + initial || seals.length !== 1)) ||
      (seals.length === 1 && seals[0] !== "sim-verdict:" + recordHash)) return null;
  return { id: row.id, recordHash, evidence, sealed:seals.length === 1, created:row.created_at, project, round: p.round, digest: score.proof, problem: p.problem,
    privatePhrases: [...(typeof p.diagnosis === "string" && p.diagnosis.length >= 12 ? [p.diagnosis] : []),
      ...p.files.filter((file: string) => file.includes("."))].map(words),
    test: JSON.stringify([p.benchmark, p.edit, p.files, keys.map(k => [k, baseline[k]])]) };
}

// Reserved summaries cannot be downgraded to ordinary notes by changing a tag.
function reservedEvidence(alias: string): string {
  return `(${alias}.recommendation = 'Experiment evidence' OR lower(ltrim(${alias}.condition)) LIKE 'simhistory%' OR
    CASE WHEN json_valid(${alias}.verification) THEN
      coalesce(json_extract(${alias}.verification, '$.kind') IN ('shared','attempt'), 0) ELSE 0 END)`;
}

/** Attest the dependencies of explicitly requested work-level summaries.
 * Inspect only their exact support pairs, inside the caller's read snapshot.
 * Neither project identity, evidence text nor a failure reason leaves this
 * gate. Orphaned rows remain in the audit history, outside active recall. */
export function supportedLessonIds(db: Database, filter: {
  readonly sourceCondition?: string;
  readonly onlyId?: string;
  readonly allowEvidence?: EvidenceCheck | undefined;
  readonly allowSupport?: ((row: Pick<Entry, "id" | "scope_key" | "created_at" | "citations_json">) => boolean) | undefined;
  readonly tag?: string;
} = {}): string[] {
  const {sourceCondition,onlyId,tag} = filter;
  const labels: Lesson[] = [];
  const needed = new Set<string>();
  const extra: string[] = [], params: string[] = [];
  if (onlyId !== undefined) { extra.push("id = ?"); params.push(onlyId); }
  if (tag !== undefined && tag.length !== 24) {
    extra.push("condition GLOB ?");
    params.push(historyPattern(tag));
  }
  const support = tag?.length === 24 ? tag : sourceCondition?.slice(-24);
  if (support !== undefined) {
    extra.push(`instr(verification,?)>0 AND CASE WHEN json_valid(verification) THEN
      ? IN (json_extract(verification,'$.sources[0]'),json_extract(verification,'$.sources[1]'))
      ELSE 0 END`);
    params.push(support,support);
  }
  for (const row of db.query<Entry, string[]>(
    `SELECT id, scope_key, condition, verification, citations_json, recommendation, created_at FROM experiences e
     WHERE domain = 'harness-sim' AND scope_key = 'sim-harnesses'
       AND sensitivity = 'work' AND outcome = 'verified' AND recommendation = 'Experiment evidence'
       ${extra.length ? "AND " + extra.join(" AND ") : ""}`,
  ).iterate(...params)) {
    if (filter.allowEvidence && !admitsEvidence(filter.allowEvidence, row.citations_json)) continue;
    const link = lesson(row);
    if (!link || (sourceCondition !== undefined && link.first !== sourceCondition && link.second !== sourceCondition)) continue;
    labels.push(link);
    needed.add(link.first);
    needed.add(link.second);
  }
  if (labels.length === 0) return [];
  const inputs = new Map<string, Proof | null>();
  for (const row of db.query<Entry, [string]>(
    `SELECT id, scope_key, condition, verification, citations_json, recommendation, created_at FROM experiences
     WHERE domain = 'harness-sim' AND sensitivity = 'private' AND outcome = 'observed'
       AND condition IN (SELECT value FROM json_each(?))`,
  ).iterate(JSON.stringify([...needed]))) {
    const denied = (filter.allowEvidence && !admitsEvidence(filter.allowEvidence, row.citations_json)) ||
      (filter.allowSupport && !filter.allowSupport(row));
    // Even an unavailable duplicate prevents a unique support match.
    inputs.set(row.condition, inputs.has(row.condition) || denied ? null : proof(row));
  }
  const eligible: string[] = [];
  for (const entry of labels) {
    const a = inputs.get(entry.first), b = inputs.get(entry.second);
    if (!a || !b || a.project !== b.project || a.problem !== entry.problem || b.problem !== entry.problem ||
        a.round === b.round || a.digest === b.digest || a.test !== b.test ||
        (a.evidence !== null && a.evidence === b.evidence) ||
        a.evidence === b.digest || b.evidence === a.digest ||
        entry.reviewed.some(text => {
          const value = words(text);
          return value.includes(words(a.project)) ||
            value.includes(" " + words(a.project).replaceAll(" ", "") + " ") ||
            a.privatePhrases.some(phrase => value.includes(phrase)) ||
            b.privatePhrases.some(phrase => value.includes(phrase));
        })) continue;
    const extended = a.evidence !== null || b.evidence !== null;
    if (entry.seal !== undefined || extended) {
      const pair = [a,b].map(row => extended ? [row.id, row.recordHash, row.evidence] : [row.id, row.recordHash]);
      const version = extended ? "sim-support-v2" : "sim-support-v1";
      if (entry.seal !== "sim-support:" + sha256Hex(JSON.stringify([version, entry.digest, pair]))) continue;
    } else if (a.sealed || b.sealed || a.created > entry.created || b.created > entry.created) continue;
    eligible.push(entry.id);
  }
  return eligible;
}


/** Resolve provenance for an explicit purge, including retired and now
 * ineligible lessons. These edges can *only* extend an erasure, never
 * attest a lesson for retrieval. Scope the reverse index to this transaction.
 */
export function erasureDependents(db: Database): (id: string) => readonly string[] {
  const support = db.query<Pick<Entry,"condition"|"scope_key"|"verification">, [string]>(
    `SELECT condition,scope_key,verification FROM experiences
     WHERE id=? AND domain='harness-sim' AND scope_key<>'sim-harnesses'`,
  );
  let edges: Map<string, string[]> | undefined;
  const bySource = () => {
    const index = new Map<string,string[]>();
    for (const row of db.query<Pick<Entry,"id"|"verification">, []>(
      `SELECT id,verification FROM experiences e
       WHERE domain='harness-sim' AND scope_key='sim-harnesses' AND ${reservedEvidence("e")}`,
    ).iterate()) {
      // Prefer parsed sources. Also recover exact compact pairs in damaged
      // historical JSON (for example a truncated closing brace). A bare key
      // quoted in free text or another project is never a provenance edge.
      const keys = new Set<string>();
      try {
        const data: unknown = JSON.parse(row.verification);
        if (isPlainObject(data) && data.kind==="shared" && Array.isArray(data.sources)) {
          for (const key of data.sources) if (source(key)) keys.add(key);
        }
      } catch {
        const match = /"sources"\s*:\s*\[\s*"([0-9a-f]{24})"\s*,\s*"([0-9a-f]{24})"\s*\]/.exec(row.verification);
        if (match) { keys.add(match[1]!); keys.add(match[2]!); }
      }
      for (const key of keys) {
        const ids = index.get(key);
        if (ids) ids.push(row.id);
        else index.set(key,[row.id]);
      }
    }
    return index;
  };
  return (id) => {
    const row = support.get(id);
    if (!row || !validExperimentQuery(row.scope_key)) return [];
    const key = /^simhistory simkey[0-9a-f]{24} simid([0-9a-f]{24})$/.exec(row.condition)?.[1];
    if (!key) return [];
    // A legacy verify could replace the serialized plan with free text.
    // The immutable tag is still an erasure edge, but only when ownership
    // is unambiguous. Never use this recovery rule to qualify a lesson.
    const linked = (edges ??= bySource()).get(key);
    if (!linked?.length) return [];
    let parsed: unknown;
    try { parsed = JSON.parse(row.verification); } catch { /* pre-seal correction */ }
    if (isPlainObject(parsed) && parsed.kind === "attempt" && isPlainObject(parsed.plan)) {
      const p = parsed.plan;
      if (typeof p.problem === "string" && typeof p.round === "number" && typeof p.candidate === "string" &&
          tag(`${row.scope_key.slice(4)}:${p.problem}:${p.round}:${p.candidate}`) === key) return linked;
    }
    const rival = db.query(`SELECT 1 FROM experiences
      WHERE domain='harness-sim' AND scope_key<>'sim-harnesses' AND id<>?
        AND substr(condition,-30)=? LIMIT 1`).get(id," simid"+key);
    if (rival) throw new Error("ambiguous experiment provenance during erasure");
    return linked;
  };
}
