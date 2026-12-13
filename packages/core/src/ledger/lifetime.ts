import type { Database, Statement } from "bun:sqlite";

// Bun 1.3.14 closes its query cache and transaction statements, but uncached
// prepares can otherwise keep sqlite3_close_v2's connection alive until GC.
//
// Bun's own query() cache holds only the first 20 distinct SQL strings; every
// later query() prepares a new statement. Tracked here through a WeakRef, each
// one survived the collections that ran inside its synchronous job, and its
// native memory is invisible to the JS heap, so a long synchronous pass (a canon
// write loop) grew by one statement per query. query() therefore keeps a bounded
// cache of strongly held statements in front of Bun's. Every prepared statement
// stays weakly tracked for close(), and finalized ones are swept out of tracking.
//
// A cached statement is shared, so no iteration may keep it: SQLite holds an
// unfinished statement's read snapshot until it is reset, which leaves this
// connection reading stale rows and unable to write. An iteration left early
// (break, return, throw, or an abandoned iterator once collected) finalizes its
// statement, and a nested query() of SQL still mid-iteration gets another
// statement instead of resetting the outer loop. A caller that reuses one
// statement across early exits holds its own db.prepare().
type LiveStatement = Statement & { readonly isFinalized: boolean };
type Iterate = (this: LiveStatement, ...params: unknown[]) => IterableIterator<unknown>;
interface Iteration { readonly statement: LiveStatement; state: "pending" | "running" | "settled" }
interface Ownership {
  readonly prepare: Database["prepare"];
  readonly query: Database["query"];
  readonly close: Database["close"];
  /** Insertion-ordered by SQL; more than one statement only under nested iteration. */
  readonly queries: Map<string, LiveStatement[]>;
  /** Bun can implement query(sql) by calling the public prepare(sql). */
  preparingQuery: boolean;
  /** Cached statements whose iterate() is wrapped, with the SQL that caches them. */
  readonly shared: WeakMap<LiveStatement, string>;
  /** Iterations in flight per cached statement. */
  readonly iterating: Map<LiveStatement, number>;
  /** Prepared cursors need not belong to the query cache. A caller may
   * reuse or finalize its statement after breaking out of iteration. */
  readonly cursors: Set<WeakRef<LiveStatement>>;
  readonly abandoned: FinalizationRegistry<Iteration>;
  readonly statements: Set<WeakRef<LiveStatement>>;
  readonly seen: WeakSet<LiveStatement>;
  readonly collected: FinalizationRegistry<WeakRef<LiveStatement>>;
  sweepAt: number;
}
const ownership = new WeakMap<Database, Ownership>();

/** Distinct SQL strings one connection keeps prepared for query(). Eviction is
 * insertion-ordered: a hit stays allocation-free on the hot path. */
export const QUERY_CACHE_LIMIT = 512;

const SWEEP_FLOOR = 1024;

/** Autocommit alone does not exclude an old WAL snapshot. A partially
 * stepped SELECT holds one even when Database.inTransaction is false.
 * Only handles observed since open can attest to an idle statement set. */
export function ledgerCursorsSettled(db: Database): boolean {
  const owner = ownership.get(db);
  if (!owner) return false;
  for (const statement of owner.iterating.keys()) if (!statement.isFinalized) return false;
  for (const ref of owner.cursors) {
    const statement = ref.deref();
    if (statement && !statement.isFinalized) return false;
    owner.cursors.delete(ref);
  }
  return true;
}

function track(owner: Ownership, statement: LiveStatement, prepared: boolean): void {
  if (owner.seen.has(statement)) return;
  owner.seen.add(statement);
  // Finalized statements need no closing; dropping their references lets a
  // long synchronous pass of prepare/finalize pairs release them.
  if (owner.statements.size >= owner.sweepAt) {
    for (const reference of owner.statements) {
      const tracked = reference.deref();
      if (tracked !== undefined && !tracked.isFinalized) continue;
      owner.statements.delete(reference);
      owner.cursors.delete(reference);
      if (tracked !== undefined) owner.collected.unregister(tracked);
    }
    owner.sweepAt = Math.max(SWEEP_FLOOR, owner.statements.size * 2);
  }
  const reference = new WeakRef(statement);
  owner.statements.add(reference);
  owner.collected.register(statement, reference, statement);
  observeIteration(owner, statement, reference, prepared);
}

function uncache(owner: Ownership, statement: LiveStatement): void {
  const sql = owner.shared.get(statement);
  const pool = sql === undefined ? undefined : owner.queries.get(sql);
  if (sql === undefined || pool === undefined) return;
  const index = pool.indexOf(statement);
  if (index !== -1) pool.splice(index, 1);
  if (pool.length === 0) owner.queries.delete(sql);
}

function settle(owner: Ownership, iteration: Iteration, exhausted: boolean): void {
  const started = iteration.state === "running";
  iteration.state = "settled";
  owner.abandoned.unregister(iteration);
  if (!started) return;
  const { statement } = iteration;
  const left = (owner.iterating.get(statement) ?? 1) - 1;
  if (left > 0) { owner.iterating.set(statement, left); return; }
  owner.iterating.delete(statement);
  if (exhausted || statement.isFinalized) return;
  // Only finalization releases a snapshot without executing the statement again.
  uncache(owner, statement);
  statement.finalize();
}

function observeIteration(owner: Ownership, statement: LiveStatement, ref: WeakRef<LiveStatement>, owned: boolean): void {
  const iterate = statement.iterate as Iterate;
  function* run(this: LiveStatement, iteration: Iteration, params: unknown[]): Generator<unknown, void, undefined> {
    iteration.state = "running";
    owner.iterating.set(this, (owner.iterating.get(this) ?? 0) + 1);
    let exhausted = false;
    try {
      yield* Reflect.apply(iterate, this, params);
      exhausted = true;
    } finally { settle(owner, iteration, exhausted); }
  }
  // Bun leaves a prepared SELECT stepped after iterator.return(). Its
  // caller still owns it and may reuse it instead of finalizing it. A
  // successful get/all/values/raw/run resets just this statement. Install
  // observers before callers can bind a callback. Cached queries follow
  // settle() instead and never need these wrappers.
  let stepped = false;
  function reset(): void {
    owner.cursors.delete(ref);
    stepped = false;
  }
  if (owned) {
    for (const method of ["get", "all", "values", "raw", "run"] as const) {
      const consume = Reflect.get(statement, method);
      if (typeof consume !== "function") continue;
      Reflect.set(statement, method, function complete(this: LiveStatement) {
        if (this !== statement) {
          const receiver = Reflect.get(this, method);
          if (receiver === complete) throw new TypeError("invalid statement receiver");
          return Reflect.apply(receiver, this, arguments);
        }
        const result = arguments.length === 0 ? consume.call(this)
          : arguments.length === 1 ? consume.call(this, arguments[0])
          : Reflect.apply(consume, this, arguments);
        if (stepped) reset();
        return result;
      });
    }
  }
  function* prepared(this: LiveStatement, params: unknown[]): Generator<unknown, void, undefined> {
    // A bind error before the first row starts no new cursor. A resumed
    // iterator may step again after a separate consumer reset the same SQL.
    for (const row of Reflect.apply(iterate, this, params)) {
      if (!stepped) {
        owner.cursors.add(ref);
        stepped = true;
      }
      yield row;
    }
    if (stepped) reset();
  }
  function sharedIterate(this: LiveStatement, ...params: unknown[]): Generator<unknown, void, undefined> {
    // A method borrowed with call() steps the receiver, even when it
    // belongs to a different connection. Its own observer must own the hold.
    if (this !== statement) {
      const receiver = this.iterate as Iterate;
      if (receiver === sharedIterate) throw new TypeError("invalid statement receiver");
      return Reflect.apply(receiver, this, params) as Generator<unknown, void, undefined>;
    }
    if (owned) return prepared.call(this, params);
    const iteration: Iteration = { statement: this, state: "pending" };
    const generator = Reflect.apply(run, this, [iteration, params]) as Generator<unknown, void, undefined>;
    owner.abandoned.register(generator, iteration, iteration);
    return generator;
  }
  Object.defineProperties(statement, {
    iterate: { configurable: true, enumerable: true, writable: true, value: sharedIterate },
    [Symbol.iterator]: { configurable: true, writable: true, value: function(this: LiveStatement) { return this.iterate(); } },
  });
}

/** Install before the first SQL operation. Fluent methods stay with Bun; the
 * query() cache and explicit connection closure own statement finalization. */
export function manageDatabaseLifetime(db: Database): Database {
  if (ownership.has(db)) return db;
  const statements = new Set<WeakRef<LiveStatement>>();
  const state: Ownership = {
    prepare: db.prepare, query: db.query, close: db.close,
    preparingQuery: false, queries: new Map(), shared: new WeakMap(), iterating: new Map(), cursors: new Set(),
    // A collection callback has no caller to report to; close() finalizes anything left.
    abandoned: new FinalizationRegistry(iteration => { try { settle(state, iteration, false); } catch { /* close() retries */ } }),
    statements, seen: new WeakSet(),
    collected: new FinalizationRegistry(reference => { statements.delete(reference); state.cursors.delete(reference); }),
    sweepAt: SWEEP_FLOOR,
  };
  ownership.set(db, state);
  Object.defineProperties(db, {
    prepare: { configurable: true, writable: true, value: function prepare(this: Database, ...args: Parameters<Database["prepare"]>) {
      const owner = ownership.get(this);
      const statement = Reflect.apply(owner?.prepare ?? state.prepare, this, args) as LiveStatement;
      if (owner !== undefined && !owner.preparingQuery) track(owner, statement, true);
      return statement;
    } },
    query: { configurable: true, writable: true, value: function query(this: Database, sql: string) {
      const owner = ownership.get(this);
      if (owner === undefined) return Reflect.apply(state.query, this, [sql]);
      const pool = owner.queries.get(sql);
      if (pool !== undefined) for (const cached of pool) if (!cached.isFinalized && !owner.iterating.has(cached)) return cached;
      // Track the result once, even when Bun goes through our prepare().
      const previous = owner.preparingQuery;
      let statement: LiveStatement;
      owner.preparingQuery = true;
      try {
        statement = Reflect.apply(owner.query, this, [sql]) as LiveStatement;
        // A nested query can hit the statement still used by its outer loop.
        if (owner.iterating.has(statement)) statement = this.prepare(sql) as LiveStatement;
      } finally { owner.preparingQuery = previous; }
      track(owner, statement, false);
      owner.shared.set(statement, sql);
      const live = pool?.filter(cached => !cached.isFinalized) ?? [];
      live.push(statement);
      owner.queries.delete(sql);
      owner.queries.set(sql, live);
      // An evicted statement stays tracked: its holder can use it until close().
      if (owner.queries.size > QUERY_CACHE_LIMIT) owner.queries.delete(owner.queries.keys().next().value!);
      return statement;
    } },
    close: { configurable: true, writable: true, value: function close(this: Database, ...args: Parameters<Database["close"]>) {
      const owner = ownership.get(this);
      const errors: unknown[] = [];
      if (owner !== undefined) {
        owner.queries.clear();
        owner.iterating.clear();
        owner.cursors.clear();
        for (const reference of owner.statements) {
          const statement = reference.deref();
          if (statement === undefined) { owner.statements.delete(reference); continue; }
          try {
            if (!statement.isFinalized) statement.finalize();
            if (!statement.isFinalized) throw new Error("database statement did not finalize");
            owner.statements.delete(reference);
            owner.collected.unregister(statement);
          } catch (error) { errors.push(error); }
        }
      }
      let result: ReturnType<Database["close"]>;
      try { result = Reflect.apply(owner?.close ?? state.close, this, args); }
      catch (error) { errors.push(error); }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, "database close failed");
      return result;
    } },
  });
  return db;
}
