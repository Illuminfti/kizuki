import { authorize, denyClassesOf, type Grant } from "../agents";
import { CanonAuthorityResolver } from "../canon/authority";
import { readLiveEvent } from "../ledger/ledger";
import { inspectSourceGrant, sourceEventsAllowed, type SourceGrant } from "../ledger/source-grants";
import type { CanonPage } from "../vault/pages";
import { assessLivePageEvidence, hasAnyCanonRecoveryPending, type LivePageEvidence } from "../vault/provenance";
import { eligible, pageDecision, pageScope, type CanonIndex } from "./canon";

type Decision = ReturnType<typeof pageDecision>;
interface PageRead {
  input: string;
  /** Strings are immutable, so equal bodies are equal inputs without serializing them. */
  body: string | null;
  decision?: Decision;
  evidence?: LivePageEvidence;
  derivable?: boolean;
}
const MAX_PAGES = 16_384;
const MAX_EVENTS = 32_768;
const MAX_INPUT_CHARS = 32 * 1024 * 1024;
const MAX_SOURCE_GRANTS = 128;
const MAX_SOURCE_GRANT_CHARS = 4 * 1024 * 1024;

/** Mutable parsed inputs must match exactly; exotic programmatic inputs bypass reuse. */
function inputKey(value: unknown): string | null {
  let nodes = 0, chars = 0;
  const plain = (item: unknown, depth: number): boolean => {
    if (++nodes > 32_768 || depth > 64) return false;
    if (typeof item === "string") return (chars += item.length) <= 2 * 1024 * 1024;
    if (item === null || typeof item === "boolean") return true;
    if (typeof item === "number") return Number.isFinite(item);
    if (typeof item !== "object") return false;
    const prototype = Object.getPrototypeOf(item);
    if (prototype !== null && prototype !== Object.prototype && prototype !== Array.prototype) return false;
    if (Object.getOwnPropertySymbols(item).length > 0) return false;
    if (Array.isArray(item) && Object.keys(item).length !== item.length) return false;
    const descriptors = Object.getOwnPropertyDescriptors(item);
    for (const [key, property] of Object.entries(descriptors)) {
      if (Array.isArray(item) && key === "length") continue;
      if (Array.isArray(item) && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= item.length)) return false;
      if ((chars += key.length) > 2 * 1024 * 1024) return false;
      if (!("value" in property) || !property.enumerable || !plain(property.value, depth + 1)) return false;
    }
    return true;
  };
  return plain(value, 0) ? JSON.stringify(value) : null;
}

/**
 * One synchronous search phase, after retrieval finishes. It shares bounded
 * proof work with visible-index health, never with publication or another call.
 * A changed database invalidates work rather than becoming a visible denial.
 */
export class CanonAccessPhase {
  private db;
  private stamp = "";
  private inputs = "";
  private revision = 0;
  private databaseRevision = 0;
  private chars = 0;
  private pages = new Map<CanonPage, PageRead>();
  private events = new Map<string, boolean>();
  private grants = new Map<string, SourceGrant | null>();
  private grantChars = 0;
  private resolver: CanonAuthorityResolver | undefined;
  private resolverPaths = new Set<string>();
  private batchDepth = 0;
  private batchRevision = 0;
  private batchSkipRecovery = false;

  constructor(private readonly index: CanonIndex, private readonly grant: Grant) {
    this.db = index.sourceContext.db;
  }

  /**
   * Amortize database-version and recovery checks across one synchronous
   * read-only walk over `index.pages`. Nested calls stay safe and restore state.
   */
  runBatch<T>(fn: () => T): T {
    if (this.batchDepth === 0) {
      this.batchRevision = this.current();
      this.batchSkipRecovery = !hasAnyCanonRecoveryPending(this.db);
    }
    this.batchDepth += 1;
    try {
      return fn();
    } finally {
      this.batchDepth -= 1;
    }
  }

  appliesTo(index: CanonIndex, grant: Grant): boolean {
    return this.index === index && this.grant === grant;
  }

  private clearPageReads(): void {
    this.pages.clear(); this.resolver = undefined; this.resolverPaths.clear(); this.chars = 0;
    this.revision += 1;
  }

  /** Raw event and policy facts depend on the database, not the reader's scope. */
  private currentDatabase(): number {
    const db = this.index.sourceContext.db;
    const row = db.query<{ changes: number; version: number; schema: number }, []>(
      "SELECT total_changes() AS changes, (SELECT data_version FROM pragma_data_version) AS version, (SELECT schema_version FROM pragma_schema_version) AS schema",
    ).get()!;
    const stamp = `${row.changes}:${row.version}:${row.schema}`;
    // A savepoint rollback need not change total_changes(). Do not reuse reads
    // inside explicit transactions; final publication owns its own snapshot.
    if (this.db !== db || stamp !== this.stamp || db.inTransaction) {
      this.db = db; this.stamp = stamp;
      this.clearPageReads(); this.events.clear(); this.grants.clear(); this.grantChars = 0;
      this.databaseRevision += 1;
    }
    return this.databaseRevision;
  }

  private current(): number {
    if (this.batchDepth > 0) return this.batchRevision;
    this.currentDatabase();
    const ctx = this.index.sourceContext;
    const inputs = ctx.db.inTransaction ? null : inputKey([ctx.principal, this.grant, ctx.sourcePurpose ?? "recall", ctx.selection ?? null]);
    if (inputs === null || inputs !== this.inputs) {
      this.inputs = inputs ?? "";
      this.clearPageReads();
    }
    return this.revision;
  }

  private entry(page: CanonPage): PageRead | undefined {
    if (["id", "relPath", "contentHash", "data", "body"].some(key => !("value" in (Object.getOwnPropertyDescriptor(page, key) ?? {})))) return undefined;
    // Only the class fallback inspects body bytes. Owner scope skips it.
    const body = denyClassesOf(this.grant).length === 0 ? null : page.body;
    if (body !== null && typeof body !== "string") return undefined;
    const input = inputKey([page.id, page.relPath, page.contentHash, page.data,
      this.index.generation, this.index.holds.has(page.relPath), this.index.deniedPaths.has(page.relPath)]);
    if (input === null || this.inputs === "") return undefined;
    const known = this.pages.get(page);
    if (known?.input === input && known.body === body) return known;
    if (known !== undefined) { this.chars -= known.input.length + (known.body?.length ?? 0); this.pages.delete(page); }
    const chars = input.length + (body?.length ?? 0);
    if (this.pages.size >= MAX_PAGES || this.chars + chars > MAX_INPUT_CHARS) return undefined;
    const created = { input, body };
    this.pages.set(page, created); this.chars += chars;
    return created;
  }

  private authority(page: CanonPage): CanonAuthorityResolver | undefined {
    if (this.resolver === undefined && this.index.pages.length <= MAX_PAGES) {
      const ctx = this.index.sourceContext;
      // A hidden path never enters the shared receipt reconstruction.
      const paths = this.index.pages.filter(page => !this.index.deniedPaths.has(page.relPath)
        && eligible(page) && authorize(this.grant, pageScope(ctx, page, this.grant)).allow).map(page => page.relPath);
      this.resolver = new CanonAuthorityResolver(ctx.db, paths);
      this.resolverPaths = new Set(paths);
    }
    // Mutated scope, newly added snapshots and renamed paths may become visible
    // without a database write. They retain the ordinary independent resolver.
    return this.resolverPaths.has(page.relPath) ? this.resolver : undefined;
  }

  private liveExternalEvent = (id: string): boolean => {
    if (this.batchDepth > 0) {
      const known = this.events.get(id);
      if (known !== undefined) return known;
      const valid = readLiveEvent(this.db, id)?.origin === "external";
      if (id.length <= 256 && this.events.size < MAX_EVENTS) this.events.set(id, valid);
      return valid;
    }
    const before = this.currentDatabase();
    const known = this.events.get(id);
    if (known !== undefined) return known;
    const valid = readLiveEvent(this.db, id)?.origin === "external";
    if (this.currentDatabase() === before && id.length <= 256 && this.events.size < MAX_EVENTS) this.events.set(id, valid);
    return valid;
  };

  /** Reuse the full validated inspection, never a policy-only shortcut. */
  grantOf = (sourceKey: string): SourceGrant | null => {
    if (this.batchDepth > 0) {
      if (this.grants.has(sourceKey)) return this.grants.get(sourceKey)!;
      const grant = inspectSourceGrant(this.db, sourceKey);
      const input = inputKey(grant);
      if (sourceKey.length <= 256 && input !== null
        && input.length <= 1024 * 1024 && this.grants.size < MAX_SOURCE_GRANTS
        && this.grantChars + input.length <= MAX_SOURCE_GRANT_CHARS) {
        this.grants.set(sourceKey, grant); this.grantChars += input.length;
      }
      return grant;
    }
    const before = this.currentDatabase();
    if (this.grants.has(sourceKey)) return structuredClone(this.grants.get(sourceKey)!);
    const grant = inspectSourceGrant(this.db, sourceKey);
    const input = inputKey(grant);
    if (this.currentDatabase() === before && sourceKey.length <= 256 && input !== null
      && input.length <= 1024 * 1024 && this.grants.size < MAX_SOURCE_GRANTS
      && this.grantChars + input.length <= MAX_SOURCE_GRANT_CHARS) {
      this.grants.set(sourceKey, structuredClone(grant)); this.grantChars += input.length;
    }
    return grant;
  };

  evidence(page: CanonPage): LivePageEvidence {
    const before = this.current(), entry = this.entry(page);
    if (entry?.evidence !== undefined) return this.batchDepth > 0 ? entry.evidence : structuredClone(entry.evidence);
    const ctx = this.index.sourceContext;
    const evidence = assessLivePageEvidence(this.db, page, this.authority(page),
      { ...ctx, principal: { ...ctx.principal, grant: this.grant } }, false, this.liveExternalEvent, this.batchDepth > 0 && this.batchSkipRecovery);
    if (this.current() === before && entry !== undefined) entry.evidence = this.batchDepth > 0 ? evidence : structuredClone(evidence);
    return evidence;
  }

  decision(page: CanonPage): Decision {
    const before = this.current(), entry = this.entry(page);
    if (entry?.decision !== undefined) return this.batchDepth > 0 ? entry.decision : structuredClone(entry.decision);
    const decision = pageDecision(this.index, this.grant, page, { evidence: candidate => this.evidence(candidate), grantOf: this.grantOf });
    if (this.current() === before && entry !== undefined) entry.decision = this.batchDepth > 0 ? decision : structuredClone(decision);
    return decision;
  }

  projectable(page: CanonPage): boolean {
    const before = this.current(), entry = this.entry(page);
    if (entry?.derivable !== undefined) return entry.derivable;
    // Derivation retains its distinct owner/purpose context, including typed
    // world-basis checks; a reader's recall permission is not derivation consent.
    const evidence = assessLivePageEvidence(this.db, page, this.authority(page), undefined, false, this.liveExternalEvent, this.batchDepth > 0 && this.batchSkipRecovery);
    const derivable = evidence.admitted && sourceEventsAllowed(this.db, evidence.sourceIds, { owner: true, purpose: "derive", grantOf: this.grantOf });
    if (this.current() === before && entry !== undefined) entry.derivable = derivable;
    return derivable;
  }
}
