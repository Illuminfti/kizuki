import { DeadlineError, KizukiError, HealthReport, OAuthSession, freezeManifest, isSecretRef, loopbackTransport, parseOAuthState, revokeToken, signInWithBrowser, withDeadline,
  type CaptureEventInput, type Connector, type ConnectionStateWriter, type HealthState, type OAuthProvider, type OAuthTransport, type SecretResolver, type SignInIo, type StatePersister, type SyncBatch } from "@kizuki/core";
import type { SignInContext } from "@kizuki/core/contracts";
import { ApiBudget, HttpFailure, X_API_ORIGIN, X_API_REQUEST_MS, fieldsQuery, request, type XApiFetch } from "./client";
import { parseAccount, parsePage, type XApiPage } from "./parse";
import { MAX_WALK_PAGES, X_API_CONNECTOR_ID, X_API_CURSOR_SCHEMA, X_API_SCOPES, X_API_STATE_SCHEMA, checkClientId, compareInstants, digest, encodeCursor, encodeState, failure, failureRule, hasRequiredScopes, id,
  nativeClient, newCredentialGeneration, normalizedFailure, parseCursor, parseState, planDigest, postIdOf, requiresCredentialRecovery, selection, upgradeState,
  type XApiCursor, type XApiPlan, type XApiRefreshIntent, type XApiSelection, type XApiState } from "./state";

export interface XApiConfig { client_id?: string; redirect_uri?: string; secret_ref?: string; selection?: XApiSelection; expected_account?: string; recover_credentials?: true; }
export interface XApiDeps { persist?: StatePersister; fetch?: XApiFetch; oauth?: OAuthTransport; now?: () => Date; clock?: () => number; }
const COVERAGE = "X own-post API window; history capped; provider deletion coverage unavailable; real-account qualification pending";
const ME_URL = `${X_API_ORIGIN}/2/users/me`, TOKEN_URL = `${X_API_ORIGIN}/2/oauth2/token`, REVOKE_URL = `${X_API_ORIGIN}/2/oauth2/revoke`;
const MANIFEST = freezeManifest({ schema: "kizuki.connector/v1", connector_id: X_API_CONNECTOR_ID, version: "0.2.0", contract_minor: 3,
  implementation: "@kizuki/connector-x/api", allowed_egress: ["api.x.com", "x.com"], cursor_schema: X_API_CURSOR_SCHEMA, kinds: ["post"],
  capabilities: { backfill: true, sync: true, tombstones: false, purge: false, fixture: true }, required_secrets: [],
  emits_sensitivity_hint: true, default_sensitivity: "private", sensitivity_floor: "private", auth_modes: ["oauth", "secret_ref", "sign_in"] });
interface Custody { state: XApiState; persist: StatePersister; refreshIntent: XApiRefreshIntent | null; }
interface TokenAdmission { budget: ApiBudget; refusal: ReturnType<typeof failure> | null; rateLimited: boolean; }
const coverageDetail = (cursor: string): string => `${COVERAGE}; ${parseCursor(cursor).phase === "idle" ? "available window drained" : "continuation pending"}`;
const planEntries = (events: readonly CaptureEventInput[]) => events.map((e) => ({ id: postIdOf(e), hash: digest(e) }));

export class XApiConnector implements Connector {
  private state: XApiState | null = null;
  private session: OAuthSession | null = null;
  private custody: Custody | null = null;
  private admission: TokenAdmission | null = null;
  private operationBudget: ApiBudget | null = null;
  private generation = 0;
  private busy = false;
  private disabled = false;
  private reloadRequired = false;
  private readonly custodyWork = new Set<Promise<unknown>>();
  private last: HealthState = "misconfigured";
  private lastSuccess: string | undefined;
  private readonly config: XApiConfig;
  private readonly deps: XApiDeps;
  private readonly transport: OAuthTransport;
  private readonly now: () => Date;
  constructor(config: XApiConfig = {}, deps: XApiDeps = {}) {
    if (config.secret_ref !== undefined && (!isSecretRef(config.secret_ref) || Buffer.byteLength(config.secret_ref) > 4096 || /[\x00-\x1f\x7f]/.test(config.secret_ref))) throw failure("misconfigured");
    if (config.recover_credentials !== undefined && config.recover_credentials !== true) throw failure("misconfigured");
    if (config.redirect_uri !== undefined) nativeClient({ id: config.client_id, redirect_uri: config.redirect_uri });
    if (config.expected_account !== undefined) { try { id(config.expected_account); } catch { throw failure("misconfigured"); } }
    this.config = { ...config, ...(config.selection === undefined ? {} : { selection: selection(config.selection) }) };
    this.deps = { ...deps }; this.now = deps.now ?? (() => new Date());
    this.transport = deps.oauth ?? loopbackTransport({ postTimeoutMs: X_API_REQUEST_MS });
  }
  manifest() { return freezeManifest({ ...MANIFEST, required_secrets: this.config.secret_ref === undefined ? [] : [this.config.secret_ref] }); }
  async health() {
    const state = this.disabled || (this.state !== null && this.state.revocation !== "active") ? "disabled" : this.coolingDown(this.state) ? "rate_limited" : this.last;
    return new HealthReport({ state, checked_at: this.now().toISOString(), detail: COVERAGE, last_success_at: this.lastSuccess });
  }
  private provider(): OAuthProvider {
    return { name: X_API_CONNECTOR_ID, authorization_url: "https://x.com/i/oauth2/authorize", token_url: TOKEN_URL, revocation_url: REVOKE_URL, client_id: checkClientId(this.config.client_id), scopes: [...X_API_SCOPES] };
  }
  private selected(): XApiSelection { if (this.config.selection === undefined) throw failure("misconfigured"); return selection(this.config.selection); }
  private coolingDown(state: XApiState | null): boolean { return state?.retry_at != null && Date.parse(state.retry_at) > this.now().getTime(); }
  private matchesBinding(state: XApiState, appDigest: string, selectedDigest: string): boolean {
    return state.app === appDigest && digest(state.selection) === selectedDigest && (this.config.expected_account === undefined || state.oauth.account.id === this.config.expected_account);
  }
  private live(generation = this.generation): void { if (this.disabled || this.reloadRequired || generation !== this.generation) throw failure("unavailable"); }
  private assertIdle(checkLive = true): void { if (checkLive) this.live(); if (this.disabled || this.busy || this.custodyWork.size > 0) throw failure("unavailable"); }
  private require(): XApiState { this.live(); if (this.state === null || this.session === null || this.state.revocation !== "active") throw failure("unauthenticated"); return this.state; }
  private clearSession(): void { this.session?.forget(); this.session = null; this.state = null; this.custody = null; }
  private invalidate(generation: number): void {
    if (generation !== this.generation) return;
    this.generation++; this.reloadRequired = true; this.last = "unauthenticated"; this.clearSession();
  }
  private async withOp<T>(fn: (budget: ApiBudget) => Promise<T>): Promise<T> {
    this.busy = true; const budget = new ApiBudget(this.deps.clock); this.operationBudget = budget;
    try { return await fn(budget); } finally { this.operationBudget = null; this.busy = false; }
  }
  private runTracked<T>(fn: () => Promise<T>, deadline?: [number, string]): Promise<T> {
    let work!: Promise<T>;
    work = Promise.resolve().then(fn).finally(() => { this.custodyWork.delete(work); });
    this.custodyWork.add(work);
    void work.catch(() => undefined);
    return deadline ? withDeadline(work, deadline[0], deadline[1]) : work;
  }
  private tokenTransport(generation: number): OAuthTransport {
    return {
      listen: (path) => this.transport.listen(path),
      postForm: async (url, form) => {
        this.live(generation);
        const admission = this.admission;
        if (admission === null || admission.budget !== this.operationBudget || (url !== TOKEN_URL && url !== REVOKE_URL)) throw failure("unavailable");
        try { admission.budget.requestMs(); } catch (error) { admission.refusal = normalizedFailure(error); throw error; }
        const custody = this.custody;
        if (custody === null) throw failure("misconfigured");
        const refreshing = url === TOKEN_URL;
        if (refreshing) {
          if (form.grant_type !== "refresh_token" || form.refresh_token !== custody.state.oauth.tokens.refresh_token ||
            form.client_id !== this.config.client_id || custody.refreshIntent !== null || requiresCredentialRecovery(custody.state)) throw failure("credential_recovery_required");
          const current = upgradeState(custody.state, custody.state.schema === X_API_STATE_SCHEMA ? custody.state.native_client : nativeClient({ id: this.config.client_id, redirect_uri: this.config.redirect_uri }));
          const intent: XApiRefreshIntent = { intent_id: newCredentialGeneration(), generation: current.credential_generation, account: current.oauth.account.id, app: current.app, scope_digest: digest(current.oauth.tokens.scope) };
          // The exact original Core CAS must commit the intent before any refresh POST.
          await this.commitCustody(custody, { ...current, refresh_pending: intent }, generation);
          custody.refreshIntent = intent; this.live(generation); admission.budget.remaining();
        }
        const response = await this.transport.postForm(url, form);
        if (response.status === 429) {
          // Preserve cooldown through original custody, including late delivery; ambiguous outcomes stay fenced.
          if (refreshing) this.assertRefreshIntent(custody);
          const next = { ...custody.state, retry_at: new Date(this.now().getTime() + 60_000).toISOString() };
          await this.commitCustody(custody, next.schema === X_API_STATE_SCHEMA ? { ...next, refresh_pending: null } : next, generation);
          custody.refreshIntent = null; admission.rateLimited = true;
        }
        return response;
      },
    };
  }
  private assertRefreshIntent(custody: Custody): void {
    const state = custody.state, intent = custody.refreshIntent;
    if (state.schema !== X_API_STATE_SCHEMA || intent === null || state.refresh_pending === null ||
      digest(state.refresh_pending) !== digest(intent) || state.credential_generation !== intent.generation ||
      state.oauth.account.id !== intent.account || state.app !== intent.app || digest(state.oauth.tokens.scope) !== intent.scope_digest) throw failure("credential_recovery_required");
  }
  private async commitCustody(custody: Custody, next: XApiState, generation: number): Promise<void> {
    await this.runTracked(() => custody.persist(encodeState(next)));
    custody.state = next;
    if (generation === this.generation && !this.disabled && !this.reloadRequired) this.state = next;
  }
  private async persist(next: XApiState, budget: ApiBudget, generation = this.generation): Promise<void> {
    this.live(generation);
    const custody = this.custody;
    if (custody === null) throw failure("misconfigured");
    const bytes = encodeState(next), ms = Math.min(X_API_REQUEST_MS, budget.remaining());
    try {
      await this.runTracked(async () => { this.live(generation); await custody.persist(bytes); custody.state = next; }, [ms, "X persistence deadline"]);
      this.live(generation); this.state = next;
    } catch (error) { this.invalidate(generation); throw failure(error instanceof DeadlineError ? "timeout" : "unavailable"); }
  }
  async connect(resolve: SecretResolver): Promise<void> {
    this.assertIdle(false);
    const provider = this.provider(), selected = this.selected();
    if (this.config.secret_ref === undefined || this.deps.persist === undefined) throw failure("misconfigured");
    return this.withOp(async (budget) => {
      const generation = ++this.generation;
      this.clearSession(); this.reloadRequired = false;
      try {
        const bytes = await withDeadline(resolve(this.config.secret_ref!), Math.min(X_API_REQUEST_MS, budget.remaining()), "X state read deadline");
        this.live(generation);
        const state = parseState(new TextEncoder().encode(bytes));
        if (!this.matchesBinding(state, digest(provider.client_id), digest(selected))) throw failure("identity_mismatch");
        const custody: Custody = { state, persist: this.deps.persist!, refreshIntent: null };
        this.state = state; this.custody = custody;
        if (requiresCredentialRecovery(state)) throw failure("credential_recovery_required");
        if (state.schema === X_API_STATE_SCHEMA && this.config.redirect_uri !== undefined && this.config.redirect_uri !== state.native_client.redirect_uri) throw failure("identity_mismatch");
        if (state.revocation !== "active") { this.last = "disabled"; return; }
        this.session = new OAuthSession({
          provider, state: state.oauth, transport: this.tokenTransport(generation), now: this.now,
          persist: async (rawOAuth) => {
            const oauth = parseOAuthState(rawOAuth, X_API_CONNECTOR_ID);
            if (oauth.account.id !== custody.state.oauth.account.id) throw failure("identity_mismatch");
            this.assertRefreshIntent(custody);
            if (custody.state.schema !== X_API_STATE_SCHEMA) throw failure("invalid_state");
            await this.commitCustody(custody, { ...custody.state, oauth, credential_generation: newCredentialGeneration(), refresh_pending: null }, generation);
            custody.refreshIntent = null;
          },
        });
        if (!this.coolingDown(state) && parseAccount(await this.call(new URL(ME_URL), budget)) !== state.oauth.account.id) throw failure("identity_mismatch");
        this.last = "degraded";
      } catch (error) {
        if (failureRule(error) === "rate_limited" && generation === this.generation && this.state !== null && !this.reloadRequired) { this.last = "rate_limited"; return; }
        this.invalidate(generation); throw error instanceof DeadlineError ? failure("timeout") : normalizedFailure(error);
      }
    });
  }
  async signIn(io: SignInIo, writer: ConnectionStateWriter, context?: SignInContext) {
    this.assertIdle();
    if (this.state?.revocation === "pending") throw failure("unavailable");
    if (context?.mode !== "new" && context?.mode !== "replace") throw failure("misconfigured");
    const provider = this.provider(), selected = this.selected(), appDigest = digest(provider.client_id), selectedDigest = digest(selected);
    const client = nativeClient({ id: provider.client_id, redirect_uri: this.config.redirect_uri });
    let previous: XApiState | null = null;
    if (context.mode === "replace") {
      previous = parseState(context.previous_state);
      if (previous.revocation === "pending") throw failure("unavailable");
      if (requiresCredentialRecovery(previous) !== (this.config.recover_credentials === true) ||
        (this.config.recover_credentials === true && previous.revocation !== "active")) throw failure("credential_recovery_required");
      if ((previous.schema === X_API_STATE_SCHEMA && digest(previous.native_client) !== digest(client)) ||
        !this.matchesBinding(previous, appDigest, selectedDigest)) throw failure("identity_mismatch");
    } else if (this.state !== null || this.config.recover_credentials === true) throw failure("unavailable");
    // Only a trusted explicitly supplied transport may attempt interactive native callback enrollment.
    if (this.deps.oauth === undefined) throw failure("misconfigured");
    this.busy = true;
    const generation = this.generation, budget = new ApiBudget(this.deps.clock, 120_000);
    let active = true, listener: Awaited<ReturnType<OAuthTransport["listen"]>> | null = null;
    const guard = () => { if (!active) throw failure("timeout"); this.live(generation); };
    const transport: OAuthTransport = {
      listen: async (path) => withDeadline(this.transport.listen(path).then((opened) => {
        if (!active || opened.redirect_uri !== client.redirect_uri) { void opened.close().catch(() => undefined); throw failure(active ? "misconfigured" : "timeout"); }
        return (listener = opened);
      }), budget.remaining(), "X callback deadline"),
      postForm: async (url, form) => {
        if (!active || url !== provider.token_url) throw failure("unavailable");
        this.live(generation);
        return this.runTracked(() => this.transport.postForm(url, form), [budget.requestMs(), "X authorization exchange deadline"]);
      },
    };
    try {
      return await withDeadline((async () => {
        const tokens = await signInWithBrowser(provider, io, transport, { timeoutMs: budget.remaining(), now: this.now });
        guard();
        if (!hasRequiredScopes(tokens.scope) || tokens.refresh_token === null) throw failure("unauthenticated");
        const account = parseAccount(await request(new URL(ME_URL), tokens.access_token, budget, this.deps.fetch, () => this.now().getTime()));
        guard();
        if ((this.config.expected_account !== undefined && account !== this.config.expected_account) ||
          (previous !== null && previous.oauth.account.id !== account)) throw failure("identity_mismatch");
        const state: XApiState = {
          schema: X_API_STATE_SCHEMA, app: appDigest, selection: selected, native_client: client, credential_generation: newCredentialGeneration(), refresh_pending: null,
          oauth: { schema: "kizuki.oauth-state/v1", provider: X_API_CONNECTOR_ID, account: { id: account, display: "X account" }, tokens, written_at: this.now().toISOString() },
          checkpoint: previous?.checkpoint ?? null, pending: previous?.pending ?? null, retry_at: previous?.retry_at ?? null, revocation: "active",
        };
        const bytes = encodeState(state), ms = Math.min(X_API_REQUEST_MS, budget.remaining());
        this.invalidate(generation); const targetGeneration = this.generation;
        const assertActive = () => { if (!active || this.disabled || this.generation !== targetGeneration) throw failure("unavailable"); };
        await this.runTracked(() => { assertActive(); return writer.write(bytes); }, [ms, "X enrollment persistence deadline"]);
        assertActive();
        return { display: "X account" };
      })(), budget.remaining(), "X sign-in deadline");
    } catch (error) { throw error instanceof DeadlineError ? failure("timeout") : normalizedFailure(error); }
    finally { active = false; if (listener !== null) void (listener as Awaited<ReturnType<OAuthTransport["listen"]>>).close().catch(() => undefined); this.busy = false; }
  }
  private async token<T>(start: () => Promise<T>, budget: ApiBudget): Promise<T> {
    const generation = this.generation, ms = Math.min(X_API_REQUEST_MS, budget.remaining());
    const admission: TokenAdmission = { budget, refusal: null, rateLimited: false };
    this.admission = admission;
    try {
      const result = await this.runTracked(() => { this.live(generation); return start(); }, [ms, "X token deadline"]);
      this.live(generation); return result;
    } catch (error) {
      if (admission.refusal !== null) throw admission.refusal;
      if (admission.rateLimited && generation === this.generation && !this.disabled && !this.reloadRequired) { this.last = "rate_limited"; throw failure("rate_limited"); }
      this.invalidate(generation); throw failure(error instanceof DeadlineError ? "timeout" : "unauthenticated");
    } finally { if (this.admission === admission) this.admission = null; }
  }
  private async call(url: URL, budget: ApiBudget): Promise<Record<string, unknown>> {
    this.require(); const generation = this.generation, session = this.session!;
    const get = (access: string) => request(url, access, budget, this.deps.fetch, () => this.now().getTime());
    let access = await this.token(() => session.accessToken(), budget);
    try {
      let response: Record<string, unknown>;
      try { response = await get(access); }
      catch (error) {
        if (!(error instanceof HttpFailure) || error.status !== 401) throw error;
        await this.token(() => session.refresh(), budget);
        response = await get(await this.token(() => session.accessToken(), budget));
      }
      this.live(generation); return response;
    } catch (error) {
      if (error instanceof HttpFailure) {
        if (error.status === 401) { this.invalidate(generation); throw failure("unauthenticated"); }
        if (error.status === 429) {
          await this.persist({ ...this.require(), retry_at: new Date(this.now().getTime() + (error.retrySeconds ?? 60) * 1000).toISOString() }, budget);
          this.last = "rate_limited"; throw failure("rate_limited");
        }
        if (error.status === 402) throw failure("billing_required");
        if (error.status === 403) throw failure("permission_denied");
      }
      throw error;
    }
  }
  backfill(cursor: string | null = null): Promise<SyncBatch> { return this.run(cursor); }
  sync(cursor: string | null): Promise<SyncBatch> { return this.run(cursor); }
  private initial(account: string, selected: XApiSelection, committed: string | null): XApiCursor {
    const end = this.now().toISOString();
    if (compareInstants(end, selected.history_start) <= 0) throw failure("misconfigured");
    return { schema: X_API_CURSOR_SCHEMA, account, selection: digest(selected), phase: "walk", committed, lower: committed, end, newest: null, next: null, pages: 0, seen: [], restarts: 0 };
  }
  private async page(base: XApiCursor, selected: XApiSelection, budget: ApiBudget): Promise<{ page: XApiPage; base: XApiCursor }> {
    const fetchPage = async (cursor: XApiCursor) => {
      const query = fieldsQuery(selected);
      query.set("max_results", "100"); query.set("start_time", selected.history_start); query.set("end_time", cursor.end);
      if (cursor.lower !== null) query.set("since_id", cursor.lower);
      if (cursor.next !== null) query.set("pagination_token", cursor.next);
      const page = parsePage(await this.call(new URL(`${X_API_ORIGIN}/2/users/${cursor.account}/tweets?${query}`), budget), cursor.account, selected, this.now().toISOString());
      if (page.events.some((e) => compareInstants(e.occurred_at, selected.history_start) < 0 || compareInstants(e.occurred_at, cursor.end) > 0)) throw failure("pagination_gap");
      return page;
    };
    try { return { page: await fetchPage(base), base }; }
    catch (error) {
      // Restart an expired continuation once against the exact frozen window; never advance lower.
      if (!(error instanceof HttpFailure) || error.status !== 400 || base.next === null || base.restarts !== 0) throw error;
      const restarted = { ...base, next: null, seen: [], restarts: 1 };
      return { page: await fetchPage(restarted), base: restarted };
    }
  }
  private next(base: XApiCursor, page: XApiPage): XApiCursor {
    if (base.lower !== null && page.events.some((e) => BigInt(postIdOf(e)) <= BigInt(base.lower!))) throw failure("pagination_gap");
    const newest = page.newest === null || (base.newest !== null && BigInt(base.newest) > BigInt(page.newest)) ? base.newest : page.newest;
    if (page.next === null) return { ...base, phase: "idle", committed: newest ?? base.committed, lower: null, newest: null, next: null, pages: 0, seen: [], restarts: 0 };
    if (base.pages >= MAX_WALK_PAGES || base.seen.includes(digest(page.next))) throw failure("pagination_gap");
    return { ...base, newest, next: page.next, pages: base.pages + 1, seen: [...base.seen, digest(page.next)] };
  }
  private async replay(plan: XApiPlan, state: XApiState, budget: ApiBudget): Promise<SyncBatch> {
    if (plan.entries.length === 0) return { events: [], cursor: plan.next, detail: coverageDetail(plan.next) };
    const query = fieldsQuery(state.selection); query.set("ids", plan.entries.map((entry) => entry.id).join(","));
    const page = parsePage(await this.call(new URL(`${X_API_ORIGIN}/2/tweets?${query}`), budget), state.oauth.account.id, state.selection, plan.observed, "lookup");
    if (digest(planEntries(page.events)) !== digest(plan.entries)) throw failure("snapshot_changed");
    return { events: page.events, cursor: plan.next, detail: coverageDetail(plan.next) };
  }
  private async run(cursor: string | null): Promise<SyncBatch> {
    if (cursor !== null) parseCursor(cursor);
    this.assertIdle(false);
    // A never-connected registry instance is a typed admission refusal; fenced sessions return an unavailable batch.
    if (this.state === null && !this.reloadRequired) throw failure("unauthenticated");
    return this.withOp(async (budget) => {
      try {
        let state = this.require();
        if (this.coolingDown(state)) throw failure("rate_limited");
        if (cursor !== state.checkpoint && cursor !== state.pending?.next) throw failure("invalid_cursor");
        if (parseAccount(await this.call(new URL(ME_URL), budget)) !== state.oauth.account.id) { this.invalidate(this.generation); throw failure("identity_mismatch"); }
        state = this.require();
        if (state.pending !== null && cursor === state.pending.base) return await this.replay(state.pending, state, budget);
        if (state.pending !== null) { await this.persist({ ...state, checkpoint: state.pending.next, pending: null, retry_at: null }, budget); state = this.require(); }
        const decoded = cursor === null ? null : parseCursor(cursor);
        const base = decoded === null || decoded.phase === "idle" ? this.initial(state.oauth.account.id, state.selection, decoded?.committed ?? null) : decoded;
        const fetched = await this.page(base, state.selection, budget), next = encodeCursor(this.next(fetched.base, fetched.page));
        const observed = fetched.page.events[0]?.observed_at ?? this.now().toISOString();
        if (next !== cursor) {
          const draft = { base: cursor, next, observed, entries: planEntries(fetched.page.events) };
          await this.persist({ ...this.require(), pending: { id: planDigest(draft), ...draft }, retry_at: null }, budget);
        } else if (fetched.page.events.length !== 0) throw failure("pagination_gap");
        this.last = "degraded"; this.lastSuccess = this.now().toISOString();
        return { events: fetched.page.events, cursor: next, detail: coverageDetail(next) };
      } catch (error) {
        const rule = failureRule(error);
        if (this.state !== null) this.last = rule === "unreachable" ? "unreachable" : rule === "rate_limited" ? "rate_limited" : "degraded";
        return { events: [], cursor, status: "unavailable", detail: error instanceof HttpFailure ? failure("provider_error").message : normalizedFailure(error).message };
      }
    });
  }
  /** Provider authorization revocation is explicit; it does not delete provider content. */
  async revokeProviderAccess(): Promise<void> {
    this.assertIdle();
    const state = this.state;
    if (state === null) throw failure("unauthenticated");
    return this.withOp(async (budget) => {
      try {
        if (state.revocation === "revoked") return;
        if (state.revocation === "active") await this.persist({ ...state, revocation: "pending" }, budget);
        if (this.coolingDown(state)) throw failure("rate_limited");
        for (const tok of [state.oauth.tokens.refresh_token!, state.oauth.tokens.access_token]) {
          await this.token(() => revokeToken(this.provider(), tok, this.tokenTransport(this.generation)), budget);
        }
        await this.persist({ ...this.state!, revocation: "revoked", retry_at: null }, budget);
      } finally { await this.close(); }
    });
  }
  /** Contract revoke is immediate local cessation, including during provider failure. */
  async revoke(): Promise<void> { await this.close(); }
  /** Drain original CAS work before host DB release; settlement is not a successful-save receipt. */
  async closeForHost(): Promise<void> {
    const deadline = Date.now() + 5000;
    await this.close();
    try {
      while (this.custodyWork.size > 0) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("deadline");
        await withDeadline(Promise.allSettled([...this.custodyWork]), remaining, "X host close deadline");
      }
    } catch { throw new KizukiError("unavailable", "X credential_custody_unknown; shutdown deadline expired; inspect durable state before reauthorization"); }
  }
  async close(): Promise<void> { this.disabled = true; this.generation++; this.clearSession(); }
  async purgeSource(_subject: string): Promise<never> { throw failure("not_supported"); }
  async fixture() {
    return parsePage({ data: [{ id: "100", author_id: "7", created_at: "2026-01-02T00:00:00Z", text: "Synthetic own post." }], meta: { result_count: 1 } },
      "7", selection({ fields: [], history_start: "2026-01-01T00:00:00Z", wire_profile: "tweet-v2" }), "2026-01-03T00:00:00Z").events;
  }
}
export function createXApiConnector(config: XApiConfig = {}, deps: XApiDeps = {}): XApiConnector { return new XApiConnector(config, deps); }
