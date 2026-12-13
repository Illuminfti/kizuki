import type { EvidenceCheck } from "./evidence";
import type { Database, SQLQueryBindings } from "bun:sqlite";
import { isPlainObject, sha256Hex, type MemtSensitivity } from "./db";
import type { ExperienceRecord } from "./experience";

export interface ExperimentQuery {
  readonly allowEvidence?: EvidenceCheck | undefined;
  readonly scopeKey: string;
  readonly sensitivityCeiling: MemtSensitivity;
  readonly condition?: string;
  readonly limit?: number;
}

export interface ExperimentWindow {
  readonly experiences: ExperienceRecord[];
  readonly truncated: boolean;
}

/** The helper's fixed-width identity is never a similarity hint. */
export function managedExperiment(domain: string, scope: string, condition: string): boolean {
  return domain === "harness-sim" && validExperimentQuery(scope) &&
    /^simhistory simkey[0-9a-f]{24} simid[0-9a-f]{24}$/.test(condition);
}

/** null denotes a legacy receipt. Never downgrade a malformed new one. */
export function evidenceCommitment(citations: readonly string[], proof: unknown): string | null | undefined {
  const values = citations.filter(c => c.startsWith("sim-evidence:"));
  if (values.length === 0) return null;
  if (values.length !== 1 || typeof proof !== "string" || !/^[0-9a-f]{64}$/.test(proof)) return undefined;
  const [value] = values;
  return value && /^sim-evidence:[0-9a-f]{64}$/.test(value) ? value.slice("sim-evidence:".length) : undefined;
}

/** A pending trial receives one verdict. The writer serializes the plan
 * first, so the exact prefix also protects numeric case order and whitespace. */
export function requireCompletion(
  previous: string, next: string, outcome: string, citations: readonly string[],
): void {
  const pending: unknown = JSON.parse(previous);
  const completed: unknown = JSON.parse(next);
  const suffix = ',"verdict":null}';
  if (!previous.endsWith(suffix) || !next.startsWith(previous.slice(0, -suffix.length) + ',"verdict":{') ||
      !isPlainObject(pending) || pending.kind !== "attempt" || pending.verdict !== null || !isPlainObject(pending.plan) ||
      !isPlainObject(completed) || completed.kind !== "attempt" || !isPlainObject(completed.verdict) ||
      JSON.stringify(completed.plan) !== JSON.stringify(pending.plan) ||
      typeof completed.verdict.retained !== "boolean" ||
      outcome !== (completed.verdict.retained ? "observed" : "failed")) throw new Error("experiment plan is frozen");
  const plans = citations.filter(c => c.startsWith("sim-plan:"));
  const scores = citations.filter(c => c.startsWith("sim-verdict:"));
  const evidence = evidenceCommitment(citations, completed.verdict.proof);
  if (evidence === undefined) throw new Error("malformed evidence commitment");
  if (plans.length === 0 && scores.length === 0 && evidence === null) return; // Pre-seal client.
  if (plans.length > 1 || (plans.length === 1 && plans[0] !== "sim-plan:" + sha256Hex(previous)) ||
      scores.length !== 1 || scores[0] !== "sim-verdict:" + sha256Hex(next) ||
      typeof completed.verdict.receipt !== "string" || !/^[0-9a-f]{64}$/.test(completed.verdict.receipt) ||
      !citations.includes("sha256:" + completed.verdict.receipt)) {
    throw new Error("incomplete experiment receipts");
  }
}

export function validExperimentQuery(scope: string, condition?: string): boolean {
  return /^sim-[a-z0-9][a-z0-9._-]{0,63}$/.test(scope) && !scope.includes("..") &&
    (condition === undefined || /^sim(?:key|id)[0-9a-f]{24}$/.test(condition) ||
      (scope === "sim-harnesses" && /^[0-9a-f]{24}$/.test(condition)));
}

const HEX_ID = "[0-9a-f]".repeat(24);

/** Callers validate tags before interpolation. Bind the entire GLOB as
 * one parameter. A literal prefix allows a mismatch to exit immediately. */
export function historyPattern(tag?: string): string {
  const problem = tag?.startsWith("simkey") ? tag : "simkey" + HEX_ID;
  const id = tag?.startsWith("simid") ? tag : "simid" + HEX_ID;
  return "simhistory " + problem + " " + id;
}

const RESULT_STATE = `CASE WHEN e.outcome = 'failed' THEN 0 WHEN e.outcome = 'verified' THEN 2
  WHEN json_valid(e.verification) THEN
    CASE WHEN json_extract(e.verification, '$.verdict.passed') < json_extract(e.verification, '$.verdict.total') THEN 1
         WHEN json_type(e.verification, '$.verdict') = 'object' THEN 2 ELSE 3 END
  ELSE 3 END`;

/** A single problem needs just its newest scored trial, the newest
 * representative of each state, then recency. Keep O(limit) ids while
 * streaming. Preserve SQLite's timestamp and id ordering on ties. */
function focusedWindow<Row>(
  db: Database, projection: string, where: string, params: SQLQueryBindings[], limit: number,
): Row[] {
  const recent: string[] = [];
  const first: (string | undefined)[] = [];
  let scored: string | undefined;
  // A full result can end the iterator early. Finalize our own cursor
  // before the snapshot closes, even when the caller uses a raw handle.
  using candidates = db.prepare<{id:string;state:number},SQLQueryBindings[]>(
    `SELECT e.id, ${RESULT_STATE} AS state FROM experiences e WHERE ${where}
     ORDER BY e.created_at DESC, e.id ASC`,
  );
  for (const {id,state} of candidates.iterate(...params)) {
    if (recent.length < limit) recent.push(id);
    if (state !== 3) scored ??= id;
    first[state] ??= id;
    if (recent.length === limit && first[0] && first[1] && first[2] && first[3]) break;
  }
  const picked = new Set<string>();
  for (const id of [scored, ...first, ...recent]) {
    if (id !== undefined) picked.add(id);
    if (picked.size === limit) break;
  }
  return db.query<Row,[string]>(
    `SELECT ${projection} FROM experiences e WHERE id IN (SELECT value FROM json_each(?))
      ORDER BY e.created_at DESC, e.id ASC`,
  ).all(JSON.stringify([...picked]));
}

/** Preserve the newest trial per problem, then rejections, partial gains and clean
 * runs. Rank only this scope. The small common case doesn't sort windows.
 * The caller still verifies every returned receipt and computes the verdict.
 * Only opaque tags, ids, timestamps and a state ordinal enter the sort. */
export function experimentWindow<Row>(
  db: Database,
  projection: string,
  where: string,
  params: SQLQueryBindings[],
  limit: number,
  singleProblem = false,
  admittedKeys?: readonly string[],
): { rows: Row[]; truncated: boolean } {
  // Fetch only keys until we know the page is complete. A miss or
  // sparse result must not scan the same eligibility predicate twice.
  const keys = admittedKeys ?? db.query<{id:string},SQLQueryBindings[]>(
    `SELECT e.id FROM experiences e WHERE ${where} LIMIT ?`,
  ).all(...params,limit+1).map(row=>row.id);
  if (!keys.length) return {rows:[],truncated:false};
  if (keys.length <= limit) {
    const rows = db.query<Row,[string]>(
      `SELECT ${projection} FROM experiences e WHERE id IN (SELECT value FROM json_each(?))
       ORDER BY e.created_at DESC, e.id ASC`,
    ).all(JSON.stringify(keys));
    return { rows, truncated: false };
  }
  if (singleProblem) return {rows:focusedWindow<Row>(db,projection,where,params,limit),truncated:true};
  const rows = db.query<Row, SQLQueryBindings[]>(
    `WITH eligible AS (
       SELECT e.id, e.created_at, substr(e.condition, length('simhistory ') + 1, length('simkey') + 24) AS problem_tag,
         ${RESULT_STATE} AS state
       FROM experiences e WHERE ${where}
     ), ranked AS (
       SELECT id, created_at, state,
         row_number() OVER (PARTITION BY problem_tag ORDER BY state = 3, created_at DESC, id) AS problem_rank,
         row_number() OVER (PARTITION BY problem_tag, state ORDER BY created_at DESC, id) AS state_rank
       FROM eligible
     ), picked AS (
       SELECT id, created_at FROM ranked
       ORDER BY CASE WHEN problem_rank = 1 AND state != 3 THEN 0
                     WHEN state_rank = 1 AND state != 3 THEN 1 + state
                     WHEN problem_rank = 1 THEN 4 WHEN state_rank = 1 THEN 5 ELSE 6 END,
                created_at DESC, id LIMIT ?
     )
     SELECT ${projection} FROM picked JOIN experiences e ON e.id = picked.id
     ORDER BY picked.created_at DESC, picked.id`,
  ).all(...params, limit);
  return { rows, truncated: true };
}

/** A handle-local proof is useful only at the same database snapshot.
 * Other connections change data_version. The local counter is monotone
 * across savepoint rollbacks, so never publish a memo from a caller's tx. */
export function registryStamp(db: Database): string {
  const row = db.query<{stamp:string},[]>(
    `SELECT printf('%lld:%lld:%lld',
        (SELECT data_version FROM pragma_data_version),
        (SELECT schema_version FROM pragma_schema_version),
        total_changes()) AS stamp`,
  ).get();
  if (!row) throw new Error("registry generation unavailable");
  return row.stamp;
}

interface Conditions {
  scope: string;
  generation: string;
  keys: Set<string>;
}

const conditionSets = new WeakMap<Database,Conditions>();
const MAX_CONDITIONS = 8192;

/** Check exact identities including noncanonical recommendations and
 * historical tombstones. Return a commit action when the sole writer
 * is our known insert path. The caller runs it after the outer COMMIT. */
export function checkNewCondition(
  db: Database, scope: string, condition: string, outer: boolean,
): (() => void) | null {
  const collision = () => { throw new Error("experiment already recorded. Use a new round"); };
  const exact = () => {
    if (db.query("SELECT 1 FROM experiences WHERE domain='harness-sim' AND scope_key=? AND condition=? LIMIT 1")
      .get(scope,condition)) collision();
    return null;
  };
  if (!outer || db.query(`SELECT 1 FROM sqlite_schema WHERE type='trigger'
      UNION ALL SELECT 1 FROM sqlite_temp_schema WHERE type='trigger' LIMIT 1`).get()) return exact();
  const generation = registryStamp(db);
  const known = conditionSets.get(db);
  let keys: Set<string>;
  if (known?.scope === scope && known.generation === generation) {
    keys = known.keys;
  } else {
    // Use the covering scope index to decline very large scopes without
    // copying their contents. At most one bounded set per DB handle.
    conditionSets.delete(db);
    if (db.query("SELECT 1 FROM experiences WHERE domain='harness-sim' AND scope_key=? LIMIT 1 OFFSET ?")
        .get(scope,MAX_CONDITIONS-1)) return exact();
    keys = new Set<string>();
    for (const row of db.query<{condition:string},[string]>(
      `SELECT condition FROM experiences WHERE domain='harness-sim' AND scope_key=?
        AND condition GLOB 'simhistory simkey* simid*' AND octet_length(condition) = ${condition.length}`,
    ).iterate(scope)) keys.add(row.condition);
  }
  if (keys.has(condition)) collision();
  if (keys.size >= MAX_CONDITIONS) return exact();
  // FTS5 writes its shadow tables *during* COMMIT. Sample the resulting
  // local change count only afterwards, but never bless a peer's commit
  // between this snapshot and publication of the memo.
  const snapshot = generation.slice(0,generation.lastIndexOf(":")+1);
  return () => {
    const next = registryStamp(db);
    if (!next.startsWith(snapshot)) return;
    keys.add(condition);
    conditionSets.set(db,{scope,generation:next,keys});
  };
}
