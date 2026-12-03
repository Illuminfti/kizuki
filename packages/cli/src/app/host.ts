import { Database } from 'bun:sqlite';
import { setAttentionDisposition } from "@kizuki/core/world";
import { basename, join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { ServeError, SourceGrantError, UndoError, WorldViewError, CanonRecoveryError, getCanonReceipt, inspectCanonRecovery, OWNER, getClaimsEpoch, sourcePolicyEpoch, getCheckpoint, inspectCheckpoints, initAgents, inspectSourceGrant, installServeService, queryServeService, readServeIntent, readVaultId, listCanonReceipts, listConnections, loadConfiguredRetrieval, loadEmbeddingSelection, retentionAccepted, resumeSourceRevocation, revokeSourceGrant, runBackfill, runSync, runRail, serveSearch, setSourceGrant, undoReceipt, withDeadline } from '@kizuki/core';
import type { Checkpoint, Connector, SourceGrantPolicy, ServeContext } from '@kizuki/core';
import { activeWorldOps, worldOpInputKeys, serveWorldView } from '@kizuki/core/world';
import { ExperienceBank, SnapshotCustodyRegistry, allowedSensitivitiesForCeiling, loadMemtConfig, isMemtSensitivity, EXPERIENCE_OUTCOMES, type EngramTrace, type ExperienceOutcome, type ExperienceRecord, type MemtSensitivity } from '@kizuki/memt';
import { createGmailConnector, inspectGmailState, assertSameGmailIdentity } from '@kizuki/connector-gmail';
import { createGoogleCalendarConnector, inspectGoogleCalendarState, assertSameGoogleCalendarIdentity } from '@kizuki/connector-google-calendar';
import { inspectXApiState } from '@kizuki/connectors';
import { withReadVault, withVault, resolveVault } from '../context';
import { configPath, readConfig } from '../config';
import { closeHostConnector, DuplicateSourceError, enrollHostConnection, enrollSignedInConnection, listHostConnections, loadConnector, selectConnection } from '../connections';
import { gmailClient, gmailFields, gmailRequiredFields, openGmailBrowser, type GmailFactory } from '../gmail';
import { googleCalendarClient, googleCalendarFields, googleCalendarRequiredFields, googleCalendarId, openGoogleCalendarBrowser, type GoogleCalendarFactory } from '../google-calendar';
import { xApiRequiredFields } from '../x-api';
import { createOwnedRetrievalInventory } from '../owned-retrieval-inventory';
import { tryRefreshDerived } from '../derived';
import { createInitCommand, InitServiceError } from '../commands/init';
import { detectSupervisorKind } from '@kizuki/core';
import { serveSupervisorHost } from '../service-host';
import { createServeRuntime } from '../serve-runtime-llm';
import { openChatGptBrowser, readModelSelection, readModelSettings, saveModelSettings, testModelSettings } from './model-settings';
import {
    CHATGPT_SUBSCRIPTION_AUTHORIZATION_ENDPOINT,
    CHATGPT_SUBSCRIPTION_DEFAULT_MODEL,
    CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
    CHATGPT_SUBSCRIPTION_SCOPES,
    CHATGPT_SUBSCRIPTION_TERMS_DISCLOSURE,
    assertSafeEndpointUrl,
    loginChatGptSubscription,
    logoutChatGptSubscription,
    redactSecrets,
    validateChatGptModelName,
    type ChatGptAuthorizationPrompt,
    type ChatGptLoginOptions,
    type ChatGptLogoutOptions,
    type ChatGptLogoutResult,
    type ChatGptSubscriptionPortOptions,
    type ChatGptSubscriptionStatus,
} from '@kizuki/llm/chatgpt-subscription';
import { enrollAppAgentSetup, revokeAppAgent } from './agents';
import { inspectOwnerPageCorrectionTargets, inspectOwnerCorrectionPageCount, listAgents, serveCorrect, type Grant } from '@kizuki/core';
import type { CliIo } from '../commands';
import { APP_API_PREFIX, type AppCatalogEntry, type AppError, type AppLocalCapabilities, type AppMemtEngramTrace, type AppMemtExperienceItem, type AppMemtExperiencesResponse, type AppMemtStatus, type AppOperation, type AppOperationAuth, type AppRoute, type AppSource, type AppServiceStatus, type AppModelStatus, type AppModelTest, type AppWorldCorrectionTarget } from './protocol';
export interface AppHostDeps {
    gmail?: GmailFactory;
    calendar?: GoogleCalendarFactory;
    openGoogleUrl?: (url: string) => Promise<void>;
    chatgpt?: {
        login?: (options: ChatGptLoginOptions) => Promise<ChatGptSubscriptionStatus>;
        logout?: (options: ChatGptLogoutOptions) => Promise<ChatGptLogoutResult>;
        openUrl?: (url: string) => Promise<void>;
        portOptions?: ChatGptSubscriptionPortOptions;
    };
    supervisor?: typeof serveSupervisorHost;
    onRequest?: () => void;
}
class AppFailure extends Error {
    constructor(readonly code: string) { super(code); }
}
class AppOperationFailure extends AppFailure {
    constructor(code: string, readonly result: AppOperation['result']) { super(code); }
}
const ROUTES: Record<Exclude<AppRoute, 'world_view'>, readonly string[]> = {
    attention_disposition: ['cue', 'action', 'until'],
    status: [], catalog: [], initialize: ['path', 'no_service'], service_status: [], install_service: [], memt_status: [], memt_experiences: ['query', 'domain', 'outcome', 'ceiling', 'limit'], sources: [], enroll: ['provider', 'path', 'fields', 'calendar_id', 'source_key', 'new_source'],
    consent: ['source_key', 'expected_revision', 'operation_id', 'policy'], capture: ['source_key', 'mode'], query: ['text', 'limit'], activity: ['limit'], undo: ['receipt_id', 'cascade'], operation: ['id'],
    revoke: ['source_key', 'expected_revision', 'operation_id'], resume_revocation: ['source_key', 'operation_id'],
    model_status: [], model_save: ['expected_revision', 'selection', 'credential'], model_test: ['expected_revision'],
    model_chatgpt_login: ['model', 'no_browser', 'device_code'], model_chatgpt_logout: [],
    source_model_consent: ['source_key', 'expected_revision', 'expected_model_revision', 'operation_id', 'allow'], run_pass: [],
    agents: [], agent_enroll: ['name', 'grant', 'operation_id'], agent_revoke: ['name'],
    correction_targets: ['page_id'], correction_preview: ['claim_id', 'target', 'statement', 'object'], correct: ['claim_id', 'target', 'statement', 'object'],
};
/** A world_view request may carry any key a registered operation accepts; the shared reader then holds it to that operation's own keys. */
export function appWorldRouteKeys(): readonly string[] {
    return [...new Set(activeWorldOps().flatMap(worldOpInputKeys))];
}
function routeKeys(route: string): readonly string[] | undefined {
    if (route === 'world_view')
        return appWorldRouteKeys();
    return Object.hasOwn(ROUTES, route) ? ROUTES[route as Exclude<AppRoute, 'world_view'>] : undefined;
}
function object(value: unknown): Record<string, unknown> { if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new AppFailure('invalid_request'); return value as Record<string, unknown>; }
function string(value: unknown, max = 4096): string { if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value))
    throw new AppFailure('invalid_request'); return value; }
function boolean(value: unknown): boolean { if (value === undefined)
    return false; if (typeof value !== 'boolean')
    throw new AppFailure('invalid_request'); return value; }
function correctionText(value: unknown): string {
    if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) throw new AppFailure('invalid_request');
    return value;
}
function correctionTarget(input: Record<string, unknown>): { claim_id: string } | AppWorldCorrectionTarget {
    const legacy = Object.hasOwn(input, 'claim_id'), typed = Object.hasOwn(input, 'target');
    if (legacy === typed) throw new AppFailure('invalid_request');
    if (legacy) return { claim_id: string(input.claim_id, 128) };
    const target = object(input.target), ref = object(target.world_claim);
    if (Object.keys(target).length !== 1 || !Object.hasOwn(target, 'world_claim') ||
        Object.keys(ref).length !== 2 || ref.kind !== 'claim' || typeof ref.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(ref.token))
        throw new AppFailure('invalid_request');
    return Object.freeze({ world_claim: Object.freeze({ kind: 'claim' as const, token: ref.token }) });
}
function limit(value: unknown): number { if (value === undefined)
    return 20; if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > 50)
    throw new AppFailure('invalid_request'); return Number(value); }
function revision(value: unknown): number { if (!Number.isSafeInteger(value) || Number(value) < 0)
    throw new AppFailure('invalid_request'); return Number(value); }
function sourceKey(value: unknown): string { const key = string(value, 26); if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(key))
    throw new AppFailure('invalid_request'); return key; }
/** Input the caller got wrong: a refusal to correct, not a failure of this device. */
function refusesInput(error: unknown): boolean {
    return error instanceof ServeError && error.code === 'invalid_arguments'
        || error instanceof WorldViewError
        || error instanceof UndoError && error.code === 'receipt_unknown'
        || error instanceof SourceGrantError && ['invalid_source_request', 'invalid_source_policy', 'unsupported_retention', 'unsupported_egress'].includes(error.code);
}
/** The operator's desktop client for the provider; one that is not configured is a misconfiguration, not an outage. */
async function operatorClient(provider: string, env: Record<string, string | undefined>) {
    try { return await (provider === 'gmail' ? gmailClient : googleCalendarClient)(env); }
    catch { throw new AppFailure('misconfigured'); }
}
function failure(error: unknown): AppError {
    if (refusesInput(error)) return { code: 'invalid_request', retryable: false };
    if (error instanceof CanonRecoveryError) return { code: 'recovery_pending', retryable: false };
    if (error instanceof DuplicateSourceError) return { code: 'duplicate_identity', retryable: false };
    const code = error instanceof AppFailure ? error.code : error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    const allowed = ['invalid_request', 'no_vault', 'busy', 'writer_busy', 'unauthorized', 'consent_required', 'source_capture_denied', 'source_field_denied', 'revision_conflict', 'source_revision_conflict', 'source_not_enrolled', 'source_not_active', 'misconfigured', 'identity_conflict', 'custody_unknown', 'service_unavailable', 'configuration_invalid', 'configuration_unsupported', 'credential_invalid', 'custody_unavailable', 'transaction_unavailable', 'model_unconfigured', 'model_test_failed', 'processing_failed', 'mcp_unavailable', 'invalid_grant', 'credential_unsafe', 'credential_conflict', 'operation_conflict', 'name_conflict', 'migration_required', 'enrollment_busy', 'recovery_required', 'enrollment_unavailable', 'correction_failed', 'recovery_pending'];
    return { code: allowed.includes(code) ? code : 'unavailable', retryable: ['busy', 'writer_busy', 'unavailable', 'service_unavailable', 'transaction_unavailable'].includes(code) };
}
/** Strictly read-only, zero-network summary of optional local retrieval/embedding/MemT config; never discloses paths or secrets. */
function inspectLocalCapabilities(vaultPath: string, env: Record<string, string | undefined>): AppLocalCapabilities {
    let retrieval: AppLocalCapabilities['retrieval'] = 'unavailable';
    try {
        const id = loadConfiguredRetrieval(vaultPath).id;
        retrieval = id === 'kizuki.retrieval.fts5' ? 'fts5'
            : id === 'kizuki.retrieval.embedded-pg' ? 'embedded_pg'
            : id === 'kizuki.retrieval.pg' ? 'external_pg'
            : 'custom';
    } catch { retrieval = 'unavailable'; }
    let embedding: AppLocalCapabilities['embedding'] = 'unavailable';
    try {
        const selection = loadEmbeddingSelection(vaultPath);
        if (selection.state !== 'invalid') {
            embedding = selection.id === 'kizuki.embedding.none' ? 'none'
                : selection.id === 'kizuki.embedding.gguf' ? 'gguf'
                : selection.id === 'kizuki.embedding.local-http' ? 'local_http'
                : 'unavailable';
        }
    } catch { embedding = 'unavailable'; }
    let memt: AppLocalCapabilities['memt'] = 'unavailable';
    let memtModel: string | null = null;
    try {
        const config = loadMemtConfig(vaultPath, env);
        if (!config.enabled) memt = 'off';
        else if (config.url !== null) { memt = 'gpu_configured'; memtModel = config.model; }
        else if (existsSync(config.registryPath)) { memt = 'local_hybrid'; memtModel = config.model; }
        else memt = 'off';
    } catch { memt = 'unavailable'; }
    return { retrieval, embedding, memt, ...(memtModel !== null ? { memt_model: memtModel } : {}) };
}
function optionalFilterText(value: unknown, max: number): string {
    if (value === undefined) return '';
    if (typeof value !== 'string' || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw new AppFailure('invalid_request');
    return value.trim();
}
function parseMemtCitations(raw: string): string[] {
    if (raw === '[]' || raw.length === 0) return [];
    try {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === 'string');
    } catch { /* Treat malformed citation JSON as empty rather than crashing read inspection. */ }
    return [];
}
interface MemtExperienceSqlRow {
    id: string;
    domain: string;
    scope_key: string;
    sensitivity: string;
    condition: string;
    recommendation: string;
    verification: string;
    outcome: string;
    citations_json: string;
    confidence: number;
    use_count: number;
    internalized_in_snapshot: string | null;
    has_embedding: number;
    updated_at: string;
}
function projectEngramTrace(trace: EngramTrace): AppMemtEngramTrace {
    return {
        state: trace.state,
        strength: trace.strength,
        stability: trace.stability,
        accessibility: trace.accessibility,
        use_count: trace.useCount,
        last_used_at: trace.lastUsedAt,
        standing: trace.standing,
        is_lesson: trace.isLesson,
        link_count: trace.linkCount,
    };
}
function traceOf(bank: ExperienceBank, id: string): { trace?: AppMemtEngramTrace } {
    const trace = bank.getTrace(id);
    return trace === null ? {} : { trace: projectEngramTrace(trace) };
}
function projectMemtExperience(record: ExperienceRecord, score: number, trace: EngramTrace): AppMemtExperienceItem {
    return {
        id: record.id,
        domain: record.domain,
        scope_key: record.scope_key,
        sensitivity: record.sensitivity,
        condition: record.condition,
        recommendation: record.recommendation,
        verification: record.verification,
        outcome: record.outcome,
        confidence: record.confidence,
        use_count: record.use_count,
        citations: [...record.citations],
        internalized_in_snapshot: record.internalized_in_snapshot,
        has_embedding: record.has_embedding,
        updated_at: record.updated_at,
        ...(Number.isFinite(score) ? { score } : {}),
        trace: projectEngramTrace(trace),
    };
}
/** Strictly read-only, zero-network MemT status projection; never creates registry.sqlite or discloses paths/URLs/keys. */
function inspectAppMemtStatus(vaultPath: string, env: Record<string, string | undefined>): AppMemtStatus {
    const checked_at = new Date().toISOString();
    const emptyExperiences = { total: 0, verified: 0, observed: 0, failed: 0, uninternalized: 0 };
    const emptySnapshots = { total: 0, clean: 0, stale: 0, purged_invalidated: 0, partitions: [] };
    let config: ReturnType<typeof loadMemtConfig>;
    try { config = loadMemtConfig(vaultPath, env); }
    catch {
        return {
            mode: 'unavailable', enabled: false, gpu_configured: false, api_key_configured: false,
            registry_present: false, model: null, default_partition: 'default', checked_at,
            experiences: emptyExperiences, snapshots: emptySnapshots,
        };
    }
    const registryPresent = existsSync(config.registryPath);
    const gpuConfigured = config.enabled && config.url !== null;
    const mode: AppMemtStatus['mode'] = !config.enabled ? 'off' : gpuConfigured ? 'gpu_configured' : registryPresent ? 'local_hybrid' : 'off';
    if (!registryPresent) {
        return {
            mode, enabled: config.enabled, gpu_configured: gpuConfigured, api_key_configured: config.apiKey !== null,
            registry_present: false, model: config.model, default_partition: config.defaultPartition, checked_at,
            experiences: emptyExperiences, snapshots: emptySnapshots,
        };
    }
    let db: Database | null = null;
    try {
        db = new Database(config.registryPath, { readonly: true });
        const bank = new ExperienceBank({ db });
        const custody = new SnapshotCustodyRegistry({ db });
        const exp = bank.countExperiences();
        const snap = custody.countSnapshots();
        const partitions = custody.listSnapshots().slice(0, 64).map(row => ({
            partition_key: row.partition_key,
            sensitivity_ceiling: row.sensitivity_ceiling,
            snapshot_name: row.snapshot_name,
            event_watermark: row.event_watermark,
            taint_state: row.taint_state,
            source_count: row.source_ids.length,
            updated_at: row.updated_at,
        }));
        return {
            mode, enabled: config.enabled, gpu_configured: gpuConfigured, api_key_configured: config.apiKey !== null,
            registry_present: true, model: config.model, default_partition: config.defaultPartition, checked_at,
            experiences: { total: exp.total, verified: exp.verified, observed: exp.observed, failed: exp.failed, uninternalized: exp.uninternalized },
            snapshots: { total: snap.total, clean: snap.clean, stale: snap.stale, purged_invalidated: snap.purgedInvalidated, partitions },
        };
    } catch {
        return {
            mode: 'unavailable', enabled: config.enabled, gpu_configured: gpuConfigured, api_key_configured: config.apiKey !== null,
            registry_present: true, model: config.model, default_partition: config.defaultPartition, checked_at,
            experiences: emptyExperiences, snapshots: emptySnapshots,
        };
    } finally { db?.close(); }
}
/** Strictly read-only, zero-network MemT experience list and search; never creates registry.sqlite. */
function inspectAppMemtExperiences(
    vaultPath: string,
    env: Record<string, string | undefined>,
    input: { query: string; domain: string; outcome: 'all' | ExperienceOutcome; ceiling: MemtSensitivity; limit: number },
): AppMemtExperiencesResponse {
    let config: ReturnType<typeof loadMemtConfig>;
    try { config = loadMemtConfig(vaultPath, env); }
    catch { throw new AppFailure('unavailable'); }
    const mode: 'list' | 'search' = input.query.length > 0 ? 'search' : 'list';
    if (!existsSync(config.registryPath)) {
        return { experiences: [], domains: [], truncated: false, mode };
    }
    const outcomes: readonly ExperienceOutcome[] = input.outcome === 'all' ? EXPERIENCE_OUTCOMES : [input.outcome];
    let db: Database | null = null;
    try {
        db = new Database(config.registryPath, { readonly: true });
        const allowed = allowedSensitivitiesForCeiling(input.ceiling);
        const domains = db.query<{ domain: string }, string[]>(
            `SELECT DISTINCT domain FROM experiences WHERE sensitivity IN (${allowed.map(() => '?').join(', ')}) ORDER BY domain ASC LIMIT 64`,
        ).all(...allowed).map(row => row.domain);
        const bank = new ExperienceBank({ db });
        if (mode === 'search') {
            const hits = bank.searchExperiences({
                query: input.query,
                sensitivityCeiling: input.ceiling,
                ...(input.domain ? { domain: input.domain } : {}),
                outcomes,
                limit: input.limit + 1,
            });
            return {
                experiences: hits.slice(0, input.limit).map(hit => projectMemtExperience(hit.experience, hit.score, hit.trace)),
                domains,
                truncated: hits.length > input.limit,
                mode,
            };
        }
        const clauses: string[] = [
            `e.sensitivity IN (${allowed.map(() => '?').join(', ')})`,
            `e.outcome IN (${outcomes.map(() => '?').join(', ')})`,
        ];
        const params: (string | number)[] = [...allowed, ...outcomes];
        if (input.domain) {
            clauses.push('e.domain = ?');
            params.push(input.domain);
        }
        const rows = db.query<MemtExperienceSqlRow, (string | number)[]>(
            `SELECT e.id, e.domain, e.scope_key, e.sensitivity, e.condition, e.recommendation,
                    e.verification, e.outcome, e.citations_json, e.confidence, e.use_count,
                    e.internalized_in_snapshot,
                    (e.embedding IS NOT NULL AND length(e.embedding) > 0) AS has_embedding,
                    e.updated_at
             FROM experiences e
             WHERE ${clauses.join(' AND ')}
             ORDER BY e.updated_at DESC
             LIMIT ?`,
        ).all(...params, input.limit + 1);
        return {
            experiences: rows.slice(0, input.limit).map(row => ({
                id: row.id,
                domain: row.domain,
                scope_key: row.scope_key,
                sensitivity: isMemtSensitivity(row.sensitivity) ? row.sensitivity : 'private',
                condition: row.condition,
                recommendation: row.recommendation,
                verification: row.verification,
                outcome: row.outcome as ExperienceOutcome,
                confidence: row.confidence,
                use_count: row.use_count,
                citations: parseMemtCitations(row.citations_json),
                internalized_in_snapshot: row.internalized_in_snapshot,
                has_embedding: row.has_embedding !== 0,
                updated_at: row.updated_at,
                ...traceOf(bank, row.id),
            })),
            domains,
            truncated: rows.length > input.limit,
            mode,
        };
    } catch {
        throw new AppFailure('unavailable');
    } finally { db?.close(); }
}
const fullFields = ['text', 'subjects', 'metadata', 'attachments'];
const MAX_AUTH_NOTICES = 12;
const MAX_AUTH_NOTICE_CHARS = 512;
const CHATGPT_AUTH_CANCELLATION_HINT =
    'To cancel sign-in, close the sign-in tab without approving or stop kizuki app; no credentials are stored unless you complete sign-in.';
function sanitizeLiveAuthUrl(raw: string): string {
    try {
        return assertSafeEndpointUrl(raw.trim(), 'authorization_url', { allowQuery: true }).href;
    } catch {
        return '';
    }
}
function sanitizeAuthDestination(raw: string): string {
    try {
        const parsed = assertSafeEndpointUrl(raw.trim(), 'authorization_destination', { allowQuery: true });
        return `${parsed.origin}${parsed.pathname}`;
    } catch {
        return CHATGPT_SUBSCRIPTION_AUTHORIZATION_ENDPOINT;
    }
}
function sanitizeAuthNotice(raw: string): string {
    const stripped = redactSecrets(raw)
        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
        .replace(/https?:\/\/[^\s]+/g, match => sanitizeAuthDestination(match))
        .replace(/\s+/g, ' ')
        .trim();
    return stripped.length > MAX_AUTH_NOTICE_CHARS ? `${stripped.slice(0, MAX_AUTH_NOTICE_CHARS - 3)}...` : stripped;
}
export function createAppHost(baseIo: CliIo, deps: AppHostDeps = {}, options: { noService?: boolean } = {}) {
    const supervisor = deps.supervisor ?? serveSupervisorHost;
    const config = readConfig(configPath(baseIo.env));
    const hasSelection = baseIo.vaultOverride !== null || Boolean(baseIo.env.KIZUKI_VAULT) || Boolean(config.default_vault);
    let selected = hasSelection ? resolveVault(baseIo.env, config, baseIo.vaultOverride) : join(baseIo.env.HOME ?? homedir(), 'Kizuki');
    const jobs = new Map<string, AppOperation>(), pending = new Set<Promise<void>>(), active = new Set<Connector>();
    const closeController = new AbortController();
    let mutation = false, closed = false, initializationIncomplete = false;
    let lastModelTest: AppModelTest | null = null;
    const io = (): CliIo => ({ ...baseIo, vaultOverride: selected, out: () => { }, err: () => { }, prompt: async () => { throw new AppFailure('unavailable'); } });
    const ready = () => !initializationIncomplete && existsSync(join(selected, '.kizuki', 'kizuki.db'));
    const context = <T>(fn: Parameters<typeof withVault<T>>[1], retrieval: 'none' | 'required' = 'none') => { if (!ready())
        throw new AppFailure('no_vault'); return withVault(io(), fn, { retrieval }); };
    const readContext = <T>(fn: Parameters<typeof withReadVault<T>>[1], audit = false) => {
        if (!ready()) throw new AppFailure('no_vault');
        return withReadVault(io(), fn, { audit, retrieval: audit ? 'optional' : 'none' });
    };
    function operation(kind: string, work: (job: AppOperation) => Promise<AppOperation['result']>, urgent = false) {
        if (closed || mutation && !urgent)
            throw new AppFailure('busy');
        if (jobs.size >= 32) {
            const old = [...jobs.values()].find(item => item.state !== 'running');
            if (!old)
                throw new AppFailure('busy');
            jobs.delete(old.id);
        }
        const job: AppOperation = { id: randomUUID(), kind, state: 'running', stage: 'starting', counts: null, result: null, error: null };
        jobs.set(job.id, job);
        if (!urgent)
            mutation = true;
        const task = Promise.resolve().then(() => work(job)).then(result => { job.result = result; job.stage = 'complete'; job.state = 'succeeded'; }, error => { if (error instanceof AppOperationFailure) job.result = error.result; job.error = failure(error); job.stage = 'stopped'; job.state = 'failed'; }).finally(() => { if (!urgent)
            mutation = false; pending.delete(task); });
        pending.add(task);
        return { operation_id: job.id };
    }
    async function modelStatus(): Promise<AppModelStatus> {
        const status = await readModelSettings(selected, baseIo.env, { reconcile: false });
        return { ...status, last_test: lastModelTest?.revision === status.revision ? lastModelTest : null };
    }
    function modelSelection() {
        try { return readModelSelection(selected, { reconcile: false }); }
        catch { return null; }
    }
    function catalog(): AppCatalogEntry[] {
        return [
            { id: 'markdown', title: 'Local notes', available: true, detail: 'Choose a local Markdown folder. Consent is required before reading history.', fields: [], required_fields: ['text', 'subjects', 'metadata'] },
            { id: 'gmail', title: 'Gmail', available: /^[A-Za-z0-9._-]{1,512}$/.test(baseIo.env.KIZUKI_GMAIL_CLIENT_ID ?? ''), detail: 'Configure operator KIZUKI_GMAIL_CLIENT_ID to enable browser sign-in. No app registration is performed here. Read-only Gmail permission and source consent are separate.', fields: ['text', 'subjects', 'headers', 'labels', 'attachments'], required_fields: fullFields },
            { id: 'google-calendar', title: 'Google Calendar', available: /^[A-Za-z0-9._-]{1,512}$/.test(baseIo.env.KIZUKI_GOOGLE_CALENDAR_CLIENT_ID ?? ''), detail: 'Configure operator KIZUKI_GOOGLE_CALENDAR_CLIENT_ID to enable browser sign-in. Google permits viewing all calendars; Kizuki reads only your selected calendar.', fields: ['summary', 'description', 'location', 'attendees', 'attachments'], required_fields: fullFields },
        ];
    }
    async function execute(route: AppRoute, input: Record<string, unknown>): Promise<unknown> {
        // The shared reader allocates opaque, principal-scoped wire references
        // inside its own transaction. The App must use that one reader, not
        // fabricate stable identifiers from its own view state.
        if (route === 'world_view') return context(async ctx => {
            const envelope = serveWorldView({ db: ctx.db, vaultPath: ctx.vaultPath, principal: OWNER }, input);
            return input.operation === 'evidence' ? envelope : envelope.data;
        });
        if (route === 'attention_disposition') return context(async ctx => {
            const action = string(input.action, 10);
            if (action !== 'dismiss' && action !== 'snooze') throw new AppFailure('invalid_request');
            return setAttentionDisposition({ db: ctx.db, vaultPath: ctx.vaultPath, principal: OWNER }, string(input.cue, 43), action, input.until);
        });
        if (route === 'catalog')
            return { sources: catalog() };
        if (route === 'agents') return readContext(async ctx => {
            return { agents: listAgents(ctx.db).map(({ agent_id, name, grant, revoked_at }) => ({ agent_id, name, grant, revoked_at })) };
        });
        if (route === 'agent_enroll') {
            const name = string(input.name, 64), id = string(input.operation_id, 64), grant = object(input.grant) as unknown as Grant;
            return operation('agent_enroll', async () => context(async ctx => {
                const agent = enrollAppAgentSetup(ctx.vaultPath, { name, grant, operation_id: id });
                return { agent, message: agent.mcp === null ? 'Setup needs attention. The receipt shows the current access and credential state.' : 'Agent access is ready. Add this configuration to your MCP client on this device.' };
            }));
        }
        if (route === 'agent_revoke') {
            const name = string(input.name, 64);
            return operation('agent_revoke', async () => context(async ctx => {
                const receipt = revokeAppAgent(ctx.vaultPath, name);
                return { agent: { receipt, mcp: null }, message: receipt.authority === 'revoked' ? 'Agent access was revoked. Existing connections must recheck access on every call.' : 'The receipt shows the current agent access state.' };
            }), true);
        }
        if (route === 'correction_targets') {
            const page = string(input.page_id, 256);
            return context(async ctx => inspectOwnerPageCorrectionTargets(ctx, page));
        }
        if (route === 'correction_preview' || route === 'correct') {
            const args = { target: correctionTarget(input), statement: correctionText(input.statement),
                ...(input.object === undefined ? {} : { object: string(input.object, 4096) }) };
            if (route === 'correction_preview') {
                const preview = async (ctx: Pick<ServeContext, 'db' | 'vaultPath' | 'retrieval'>) => {
                    const result = await serveCorrect({ ...ctx, principal: OWNER }, { ...args, dry_run: true });
                    if (!result.data) throw new AppFailure('correction_failed');
                    return { answer: result.data.answer, affected_pages: inspectOwnerCorrectionPageCount(ctx, result.data.superseded.map(claim => claim.claim_id)) };
                };
                return 'world_claim' in args.target ? context(preview) : readContext(preview, true);
            }
            return operation('correct', async () => context(async ctx => {
                initAgents(ctx.db);
                const result = await serveCorrect({ ...ctx, principal: OWNER }, args);
                if (!result.data) throw new AppFailure('correction_failed');
                const pending = result.data.recovery_pending;
                if (pending === undefined) tryRefreshDerived(ctx.db, ctx.vaultPath);
                // Jobs outlive source revocation. Keep their durable projection
                // free of source-derived subject names and page contents.
                const projection = { message: pending !== undefined
                    ? 'Correction recorded; canon completion is unconfirmed and recovery remains pending. Run kizuki recover --json before another change.'
                    : result.data.rewritten.length > 0
                    ? `Correction recorded. ${result.data.rewritten.length} memory page(s) rewritten.`
                    : 'Correction is recorded; no memory pages were rewritten.', rewritten_pages: result.data.rewritten.length,
                    ...(result.data.receipt_id === null ? {} : { receipt_id: result.data.receipt_id }),
                    ...(pending === undefined ? {} : { recovery_pending: pending.map(({ receipt_id, phase }) => ({ receipt_id, phase })) }) };
                if (pending !== undefined) throw new AppOperationFailure('recovery_pending', projection);
                if (result.denied.some(denial => denial.reason === 'error')) throw new AppOperationFailure('correction_failed', projection);
                return projection;
            }));
        }
        if (route === 'status') {
            const vaultReady = ready();
            const epoch = vaultReady ? await readContext(async (ctx) => `${sourcePolicyEpoch(ctx.db)}:${getClaimsEpoch(ctx.db)}:${modelSelection()?.revision ?? 'model-unavailable'}`) : 'uninitialized';
            return { visibility_epoch: epoch, vault: { ready: vaultReady, name: basename(selected) }, setup_location: selected, setup_no_service: options.noService === true, setup_supervisor: detectSupervisorKind(baseIo.env), operations: [...jobs.values()] };
        }
        if (route === 'model_status') return readContext(async () => modelStatus());
        if (route === 'model_save') {
            const expected = string(input.expected_revision, 128);
            return context(async () => {
                // The backend strictly validates both nested objects and bounds
                // the write-only key. Neither the request nor raw errors enter jobs.
                const status = await saveModelSettings(selected, {
                    expected_revision: expected,
                    selection: object(input.selection) as Parameters<typeof saveModelSettings>[1]['selection'],
                    credential: object(input.credential) as Parameters<typeof saveModelSettings>[1]['credential'],
                }, baseIo.env);
                lastModelTest = null;
                return { ...status, last_test: null };
            });
        }
        if (route === 'model_test') {
            const expected = string(input.expected_revision, 128);
            return operation('model_test', async job => context(async () => {
                job.stage = 'testing_connection';
                const result = await testModelSettings(selected, expected, baseIo.env, deps.chatgpt?.portOptions);
                if (!closed && modelSelection()?.revision === result.revision) lastModelTest = result;
                if (result.outcome !== 'succeeded') throw new AppFailure('model_test_failed');
                return { message: 'The model answered the connection test. No imported information was sent.' };
            }));
        }
        if (route === 'model_chatgpt_login') {
            const rawModel = input.model === undefined ? CHATGPT_SUBSCRIPTION_DEFAULT_MODEL : string(input.model, 256);
            try { validateChatGptModelName(rawModel); } catch { throw new AppFailure('invalid_request'); }
            const noBrowser = boolean(input.no_browser);
            const deviceCode = boolean(input.device_code);
            return operation('model_chatgpt_login', async job => {
                if (!ready()) throw new AppFailure('no_vault');
                job.stage = 'awaiting_chatgpt';
                const portOpts = deps.chatgpt?.portOptions;
                const notices: string[] = [];
                const defaultDest = portOpts?.endpoints?.authorizationEndpoint
                    ?? (portOpts?.endpoints?.issuer
                        ? `${portOpts.endpoints.issuer.replace(/\/+$/, '')}/oauth/authorize`
                        : CHATGPT_SUBSCRIPTION_AUTHORIZATION_ENDPOINT);
                const authState: AppOperationAuth = {
                    provider: 'ChatGPT (OpenAI)',
                    flow: deviceCode ? 'device_code' : 'pkce_loopback',
                    destination: sanitizeAuthDestination(defaultDest),
                    requested_access: `ChatGPT subscription inference (${CHATGPT_SUBSCRIPTION_RETENTION_CLASS}); scopes: ${CHATGPT_SUBSCRIPTION_SCOPES.join(', ')}`,
                    auth_url: '',
                    browser_opened: false,
                    user_code: null,
                    ssh_port_forward: null,
                    auth_notices: notices,
                    cancellation: CHATGPT_AUTH_CANCELLATION_HINT,
                };
                job.auth = authState;
                try {
                    await (deps.chatgpt?.login ?? loginChatGptSubscription)({
                        env: baseIo.env,
                        noBrowser,
                        deviceCode,
                        signal: closeController.signal,
                        openUrl: deps.chatgpt?.openUrl ?? openChatGptBrowser,
                        onAuthorization: (prompt: ChatGptAuthorizationPrompt) => {
                            authState.provider = prompt.provider;
                            authState.flow = prompt.flow;
                            authState.destination = sanitizeAuthDestination(prompt.destination);
                            authState.requested_access = `ChatGPT subscription inference (${CHATGPT_SUBSCRIPTION_RETENTION_CLASS}); scopes: ${prompt.requestedAccess.join(', ')}`;
                            authState.auth_url = sanitizeLiveAuthUrl(prompt.authorizationUrl);
                            authState.browser_opened = prompt.browserOpened;
                            authState.user_code = prompt.userCode;
                            authState.ssh_port_forward = prompt.sshPortForward;
                        },
                        notify: (rawLine: string) => {
                            const urlMatch = rawLine.match(/https?:\/\/[^\s]+/);
                            if (urlMatch !== null && authState.auth_url.length === 0) {
                                const safe = sanitizeLiveAuthUrl(urlMatch[0]);
                                if (safe.length > 0) {
                                    authState.auth_url = safe;
                                    authState.destination = sanitizeAuthDestination(safe);
                                }
                            }
                            const sshMatch = rawLine.match(/ssh -L \d+:127\.0\.0\.1:\d+ <host>/);
                            if (sshMatch !== null && authState.ssh_port_forward === null) {
                                authState.ssh_port_forward = sshMatch[0];
                            }
                            const codeMatch = rawLine.match(/enter code:\s*([A-Za-z0-9-]{4,64})/i);
                            if (codeMatch !== null && authState.user_code === null) {
                                authState.user_code = codeMatch[1]!;
                            }
                            const clean = sanitizeAuthNotice(rawLine);
                            if (clean.length > 0 && notices.length < MAX_AUTH_NOTICES && !notices.includes(clean)) {
                                notices.push(clean);
                            }
                        },
                        ...(portOpts?.endpoints === undefined ? {} : { endpoints: portOpts.endpoints }),
                        ...(portOpts?.oauthTransport === undefined ? {} : { transport: portOpts.oauthTransport }),
                        ...(portOpts?.credentialsDir === undefined ? {} : { credentialsDir: portOpts.credentialsDir }),
                    });
                } finally {
                    delete job.auth;
                }
                job.stage = 'saving_settings';
                return context(async () => {
                    const current = await readModelSettings(selected, baseIo.env);
                    const baseUrl = portOpts?.endpoints?.responsesEndpoint;
                    await saveModelSettings(selected, {
                        expected_revision: current.revision,
                        selection: { kind: 'chatgpt_subscription', model: rawModel, ...(baseUrl === undefined ? {} : { base_url: baseUrl }) },
                        credential: { action: 'clear' },
                    }, baseIo.env);
                    lastModelTest = null;
                    return {
                        message: 'Signed in with ChatGPT. Subscription inference uses logged_and_trained terms; review Sources before extraction sends source text.',
                        chatgpt_subscription: {
                            signed_in: true,
                            model: rawModel,
                            retention_class: CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
                            terms_disclosure: CHATGPT_SUBSCRIPTION_TERMS_DISCLOSURE,
                        },
                    };
                });
            });
        }
        if (route === 'model_chatgpt_logout') {
            return operation('model_chatgpt_logout', async job => {
                if (!ready()) throw new AppFailure('no_vault');
                job.stage = 'signing_out';
                const portOpts = deps.chatgpt?.portOptions;
                await (deps.chatgpt?.logout ?? logoutChatGptSubscription)({
                    env: baseIo.env,
                    ...(portOpts?.endpoints === undefined ? {} : { endpoints: portOpts.endpoints }),
                    ...(portOpts?.oauthTransport === undefined ? {} : { transport: portOpts.oauthTransport }),
                    ...(portOpts?.credentialsDir === undefined ? {} : { credentialsDir: portOpts.credentialsDir }),
                });
                return context(async () => {
                    const current = await readModelSettings(selected, baseIo.env);
                    if (current.selection.kind === 'chatgpt_subscription') {
                        await saveModelSettings(selected, {
                            expected_revision: current.revision,
                            selection: { kind: 'none' },
                            credential: { action: 'clear' },
                        }, baseIo.env);
                    }
                    lastModelTest = null;
                    return {
                        message: 'Signed out of ChatGPT. Stored tokens were deleted and subscription model rails stopped.',
                        chatgpt_subscription: {
                            signed_in: false,
                            retention_class: CHATGPT_SUBSCRIPTION_RETENTION_CLASS,
                            terms_disclosure: CHATGPT_SUBSCRIPTION_TERMS_DISCLOSURE,
                        },
                    };
                });
            }, true);
        }
        if (route === 'source_model_consent') {
            const key = sourceKey(input.source_key), expected = revision(input.expected_revision), id = string(input.operation_id, 128);
            const modelRevision = string(input.expected_model_revision, 128);
            if (typeof input.allow !== 'boolean') throw new AppFailure('invalid_request');
            return context(async ctx => {
                // No await separates the observed configuration and grant CAS.
                // A later endpoint change leaves this exact grant mismatched.
                const configured = readModelSelection(selected);
                if (configured.revision !== modelRevision) throw new AppFailure('revision_conflict');
                const grant = inspectSourceGrant(ctx.db, key);
                if (!grant || grant.status !== 'active') throw new AppFailure('source_not_active');
                const hasModel = configured.selection.kind === 'openai_compatible' || configured.selection.kind === 'chatgpt_subscription';
                if (input.allow && !hasModel) throw new AppFailure('model_unconfigured');
                const egress: SourceGrantPolicy['egress'] = input.allow && configured.selection.kind === 'openai_compatible'
                    ? { model_endpoint: configured.selection.model_endpoint, model: configured.selection.model, external_retention: 'provider_managed' }
                    : input.allow && configured.selection.kind === 'chatgpt_subscription'
                        ? { model_endpoint: configured.selection.model_endpoint, model: configured.selection.model, external_retention: CHATGPT_SUBSCRIPTION_RETENTION_CLASS }
                        : 'local_only';
                try {
                    const result = setSourceGrant(ctx.db, { source_key: key, expected_revision: expected, operation_id: id, policy: { ...grant.policy, egress } });
                    return { source_key: key, revision: result.revision, status: result.status };
                } catch (error) {
                    // An intervening policy edit changes the reconstructed request.
                    // Ask for a fresh revision; never replay it over newer fields.
                    if (error && typeof error === 'object' && 'code' in error && error.code === 'operation_conflict') throw new AppFailure('source_revision_conflict');
                    throw error;
                }
            });
        }
        if (route === 'run_pass') return operation('run_pass', async job => context(async ctx => {
            job.stage = 'processing';
            const receipt = await runRail(ctx.db, ctx.vaultPath, 'sync', {
                acquireRuntime: () => createServeRuntime({
                    ...ctx,
                    env: baseIo.env,
                    err: () => {},
                    ...(deps.chatgpt?.portOptions === undefined ? {} : { chatgptOptions: deps.chatgpt.portOptions }),
                }),
            });
            job.counts = { stored: receipt.events_stored, duplicates: receipt.events_duplicate, errors: receipt.errors.length };
            const result: AppOperation['result'] = {
                message: receipt.status === 'failed' ? 'Processing stopped. The run receipt records what happened.'
                    : receipt.model.model_ref === null ? 'Capture pass finished. Choose a model and permit source use to organise imported information.'
                    : receipt.status === 'ok' ? 'Processing pass finished. The run receipt records its changes.'
                    : 'Processing finished with items that need attention. Check the run receipt and source permissions.',
                run: { run_id: receipt.run_id, status: receipt.status, canon_writes: receipt.canon_writes, claims_extracted: receipt.claims_extracted, model_calls: receipt.model.calls, model_configured: receipt.model.model_ref !== null },
            };
            if (receipt.status === 'failed') throw new AppOperationFailure('processing_failed', result);
            return result;
        }));
        if (route === 'service_status') {
            if (!ready()) throw new AppFailure('no_vault');
            // Keep synchronous supervisor queries off the privacy-epoch polling route.
            const host = supervisor(baseIo.env, selected);
            const status: AppServiceStatus = { intent: 'unknown', kind: host.kind, state: 'unknown', detail: 'Background activity could not be confirmed. Refresh to check again.', checked_at: new Date().toISOString(), local_capabilities: inspectLocalCapabilities(selected, baseIo.env) };
            try {
                status.intent = readServeIntent(selected);
                const id = readVaultId(selected);
                if (!id) return status;
                const observed = queryServeService(selected, host);
                if (observed.bound_elsewhere !== undefined) {
                    status.state = 'absent';
                    status.other_workspace = true;
                    status.detail = 'The background service belongs to another workspace that shares this one\'s identity, which usually means this is a copy. Nothing was changed. Run this copy in the foreground or manage the service from the original workspace.';
                    return status;
                }
                status.state = observed.state === 'active' && !observed.enabled ? 'unknown' : observed.state;
                status.detail = status.state === 'active' ? 'The native background service is active. Each source still needs permission; automatic organisation also needs a working model.'
                    : status.state === 'none' ? 'This device has no supported background supervisor. Capture and search remain available in the app.'
                    : status.state === 'unknown' ? status.detail
                    : status.intent === 'opted-out' ? 'Background activity was explicitly turned off during setup. You can enable it here.'
                    : 'The background service is not active. Enable it here to install or repair the existing native service.';
            } catch { /* A failed read or supervisor probe is unknown, never healthy. */ }
            return status;
        }
        if (route === 'install_service') {
            return operation('install_service', async () => {
                if (!ready()) throw new AppFailure('no_vault');
                try { installServeService(selected, supervisor(baseIo.env, selected)); }
                catch { throw new AppFailure('service_unavailable'); }
                return { message: 'Background setup finished. Check Settings for the observed service state.' };
            });
        }
        if (route === 'memt_status') {
            return readContext(async ctx => inspectAppMemtStatus(ctx.vaultPath, baseIo.env));
        }
        if (route === 'memt_experiences') {
            const query = optionalFilterText(input.query, 500);
            const domain = optionalFilterText(input.domain, 128);
            const rawOutcome = input.outcome === undefined ? 'all' : input.outcome;
            if (typeof rawOutcome !== 'string' || (rawOutcome !== 'all' && !(EXPERIENCE_OUTCOMES as readonly string[]).includes(rawOutcome))) {
                throw new AppFailure('invalid_request');
            }
            const rawCeiling = input.ceiling === undefined ? 'private' : input.ceiling;
            if (!isMemtSensitivity(rawCeiling)) throw new AppFailure('invalid_request');
            const count = limit(input.limit);
            return readContext(async ctx => inspectAppMemtExperiences(ctx.vaultPath, baseIo.env, {
                query,
                domain,
                outcome: rawOutcome as 'all' | ExperienceOutcome,
                ceiling: rawCeiling,
                limit: count,
            }));
        }
        if (route === 'operation') {
            const id = string(input.id, 128);
            return jobs.get(id) ?? { id, kind: 'unknown', state: 'unknown', stage: 'unknown', counts: null, result: null, error: null };
        }
        if (route === 'initialize') {
            const path = input.path === undefined ? selected : resolve(string(input.path));
            const noService = boolean(input.no_service) || options.noService === true;
            return operation('initialize', async () => {
                if (ready())
                    throw new AppFailure('invalid_request');
                let code;
                try { code = await createInitCommand(supervisor).run({ ...io(), vaultOverride: null }, [path, '--default', ...(noService ? ['--no-service'] : [])]); }
                catch (error) {
                    if (error instanceof InitServiceError) {
                        selected = path;
                        initializationIncomplete = false;
                        throw new AppFailure('service_unavailable');
                    }
                    // A database file alone does not prove that initialization secured the vault.
                    if (path === selected) initializationIncomplete = true;
                    throw error;
                }
                if (code !== 0)
                    throw new AppFailure('unavailable');
                selected = path;
                initializationIncomplete = false;
                return { message: 'Workspace created. Check Settings for background activity.' };
            });
        }
        if (route === 'sources')
            return readContext(async (ctx) => {
                const rows = listConnections(ctx.db, { includeDisconnected: true });
                if (rows.length > 64)
                    throw new AppFailure('unavailable');
                if (rows.length === 0)
                    return { sources: [] };
                const configured = modelSelection();
                // Single batched checkpoint query avoids N+1 SQLite reads as sources grow.
                const checkpoints = new Map<string, Checkpoint | 'invalid'>();
                for (const item of inspectCheckpoints(ctx.db, rows.map(row => row.source_key))) {
                    if (item.ok) checkpoints.set(`${item.value.connector_id}\0${item.value.source_key}`, item.value);
                    else checkpoints.set(`${item.connector_id}\0${item.source_key}`, 'invalid');
                }
                return { sources: rows.map(row => {
                        const grant = inspectSourceGrant(ctx.db, row.source_key);
                        const cached = checkpoints.get(`${row.connector_id}\0${row.source_key}`);
                        const checkpoint = cached === 'invalid' ? getCheckpoint(ctx.db, row.connector_id, row.source_key) : (cached ?? null);
                        let required = ['text', 'subjects', 'metadata'], state = row.disconnected_at ? 'disconnected' : 'enrolled';
                        if (row.connector_id === 'kizuki.gmail' || row.connector_id === 'kizuki.google-calendar' || row.connector_id === 'kizuki.x') {
                            // Explicit authenticated owner inspection; never reused for capture admission.
                            try {
                                const bytes = ctx.store.read(row);
                                if (!bytes)
                                    throw new Error();
                                required = row.connector_id === 'kizuki.gmail' ? gmailRequiredFields(inspectGmailState(bytes).fields) : row.connector_id === 'kizuki.google-calendar' ? googleCalendarRequiredFields(inspectGoogleCalendarState(bytes).fields) : xApiRequiredFields(inspectXApiState(bytes).selection);
                            }
                            catch {
                                required = [];
                                state = 'needs_attention';
                            }
                        }
                        const modelConsent: AppSource['model_consent'] = !grant || grant.status !== 'active' ? 'unavailable'
                            : grant.policy.egress === 'local_only' ? 'local_only'
                            : configured === null ? 'unavailable'
                            : (configured.selection.kind === 'openai_compatible'
                                && configured.selection.model_endpoint === grant.policy.egress.model_endpoint
                                && configured.selection.model === grant.policy.egress.model)
                              || (configured.selection.kind === 'chatgpt_subscription'
                                && configured.selection.model_endpoint === grant.policy.egress.model_endpoint
                                && configured.selection.model === grant.policy.egress.model
                                && retentionAccepted(grant.policy.egress.external_retention, CHATGPT_SUBSCRIPTION_RETENTION_CLASS))
                              ? 'current' : 'different_model';
                        const source: AppSource = { source_key: row.source_key, connector_id: row.connector_id, display_name: row.connector_id.replace('kizuki.', ''), state, consent: grant?.status ?? 'required', revision: grant?.revision ?? 0, required_fields: required, last_run: checkpoint?.last_run_at ?? null, backfill_complete: checkpoint?.backfill_complete ?? null, stored: checkpoint?.last_result.stored ?? 0, errors: checkpoint?.last_result.errors.length ?? 0, revoke_operation: grant?.revoke_operation ?? null, purge_blockers: grant?.purge_blockers ?? [], model_consent: modelConsent };
                        return source;
                    }) };
            });
        if (route === 'query') {
            const query = string(input.text, 2000), count = limit(input.limit);
            return readContext(async (ctx) => {
                const result = await serveSearch({ db: ctx.db, vaultPath: ctx.vaultPath, principal: OWNER, ...(ctx.retrievalUnavailable ? { retrievalUnavailable: ctx.retrievalUnavailable } : {}) }, { query, scope: 'all', limit: count });
                return { hits: [...result.canon.map(hit => ({ id: hit.page_id, scope: 'canon', title: hit.title, text: hit.excerpt, citations: hit.sources, sensitivity: hit.sensitivity, taint: hit.taint, ...(hit.subject_labels === undefined ? {} : { subject_labels: hit.subject_labels }) })), ...result.quoted.map(hit => ({ id: hit.event_id, scope: 'ledger', title: hit.connector_id, text: hit.text, ...(hit.truncated === true ? { truncated: true } : {}), citations: [...new Set([hit.event_id, ...(hit.subject_labels ?? []).flatMap(label => label.evidence.flatMap(item => item.sources))])], sensitivity: hit.sensitivity, taint: 'quoted', ...(hit.subject_labels === undefined ? {} : { subject_labels: hit.subject_labels }) }))], withheld: result.denied.reduce((n, item) => n + item.count, 0), degraded: result.data?.degraded ?? [] };
            }, true);
        }
        if (route === 'activity') {
            const count = limit(input.limit);
            // Read newest receipts directly without scanning the full claims table for contested keys unused here.
            return readContext(async (ctx) => ({ receipts: listCanonReceipts(ctx.db, { newest_first: true, limit: count }).map(row => ({ id: row.receipt_id, at: row.at, action: row.page_action, page: row.page_path, reverted: row.reverted_by !== null })) }));
        }
        if (route === 'consent') {
            const key = sourceKey(input.source_key), expected = revision(input.expected_revision), id = string(input.operation_id, 128);
            return context(async (ctx) => {
                const result = setSourceGrant(ctx.db, { source_key: key, expected_revision: expected, operation_id: id, policy: object(input.policy) as unknown as SourceGrantPolicy });
                return { source_key: key, revision: result.revision, status: result.status };
            });
        }
        if (route === 'revoke') {
            const key = sourceKey(input.source_key), expected = revision(input.expected_revision), id = string(input.operation_id, 128);
            return operation('revoke', async () => context(async (ctx) => {
                revokeSourceGrant(ctx.db, { source_key: key, expected_revision: expected, operation_id: id });
                return { source_key: key, message: 'Access denied. Physical erasure remains a separate resumable operation.' };
            }), true);
        }
        if (route === 'resume_revocation') {
            const key = sourceKey(input.source_key), id = string(input.operation_id, 128);
            return operation('resume_revocation', async () => context(async (ctx) => {
                const before = inspectSourceGrant(ctx.db, key);
                if (!before || before.revoke_operation !== id)
                    throw new AppFailure('invalid_request');
                const inventory = createOwnedRetrievalInventory(ctx.vaultPath);
                let result;
                try {
                    result = await resumeSourceRevocation(ctx.db, ctx.vaultPath, id, { ownedRetrieval: inventory });
                }
                finally {
                    await inventory.close();
                }
                return { source_key: key, message: result.status === 'purged' && result.purge_blockers.length === 0 && !inventory.diagnostic() ? 'Owned erasure completed; external copies are outside this operation.' : 'Access remains denied; erasure is pending.' };
            }));
        }
        if (route === 'undo') {
            const id = string(input.receipt_id, 128), cascade = boolean(input.cascade);
            return operation('undo', async () => context(async (ctx) => {
                const original = getCanonReceipt(ctx.db, id);
                let result;
                try { result = await undoReceipt({ db: ctx.db, vault_path: ctx.vaultPath, ...(ctx.retrieval === undefined ? {} : { retrieval: ctx.retrieval }) }, id, { cascade }); }
                catch (error) {
                    const pending = inspectCanonRecovery(ctx.db);
                    if (pending.pending && pending.receipt_id !== null && pending.page_path === original?.page_path) {
                        throw new AppOperationFailure('recovery_pending', { message: 'Undo completion is unconfirmed; recovery remains pending. Run kizuki recover --json before another change.',
                            recovery_pending: [{ receipt_id: pending.receipt_id, phase: 'write' }] });
                    }
                    throw error;
                }
                if (result.projection_pending === true) throw new AppOperationFailure('recovery_pending', {
                    receipt_id: result.receipt_id, message: 'The memory change is undone. Retrieval updates remain pending; run kizuki recover --json before another change.',
                    recovery_pending: [{ receipt_id: result.receipt_id, phase: 'projection' }],
                });
                tryRefreshDerived(ctx.db, ctx.vaultPath);
                return { receipt_id: result.receipt_id, message: 'Receipt undone.' };
            }, 'required'));
        }
        if (route === 'capture') {
            const key = sourceKey(input.source_key), mode = string(input.mode, 8);
            if (mode !== 'backfill' && mode !== 'sync')
                throw new AppFailure('invalid_request');
            return operation('capture', async (job) => context(async (ctx) => {
                const row = listConnections(ctx.db).find(item => item.source_key === key);
                if (!row)
                    throw new AppFailure('invalid_request');
                const connection = selectConnection(ctx.db, ctx.store, row.connector_id, key), connector = await loadConnector(connection, ctx.store, ctx.db, baseIo.env);
                active.add(connector);
                try {
                    job.stage = 'capturing';
                    job.counts = { stored: 0, duplicates: 0, errors: 0 };
                    for (let batch = 0; batch < 10; batch++) {
                        if (closed)
                            throw new AppFailure('custody_unknown');
                        const before = getCheckpoint(ctx.db, row.connector_id, key)?.cursor ?? null;
                        const result = await (mode === 'backfill' ? runBackfill : runSync)(ctx.db, connector, row.connector_id, key);
                        job.counts.stored += result.stored;
                        job.counts.duplicates += result.duplicates;
                        job.counts.errors += result.errors.length;
                        if (result.suppressed !== undefined)
                            job.counts.suppressed = (job.counts.suppressed ?? 0) + result.suppressed;
                        if (result.errors.length)
                            throw new AppFailure('unavailable');
                        const after = getCheckpoint(ctx.db, row.connector_id, key)?.cursor ?? null;
                        if (after === before)
                            break;
                    }
                    tryRefreshDerived(ctx.db, ctx.vaultPath);
                    return { source_key: key, message: 'Bounded capture pass finished. Coverage and pending history remain source-specific.' };
                }
                finally {
                    try {
                        await closeHostConnector(connector);
                    }
                    finally {
                        active.delete(connector);
                    }
                }
            }));
        }
        if (route === 'enroll') {
            const provider = string(input.provider, 32), newSource = boolean(input.new_source), key = input.source_key === undefined ? undefined : sourceKey(input.source_key);
            if (newSource && key !== undefined)
                throw new AppFailure('invalid_request');
            if (provider === 'markdown') {
                if (input.fields !== undefined || input.calendar_id !== undefined || key !== undefined || newSource)
                    throw new AppFailure('invalid_request');
                const path = resolve(string(input.path));
                return operation('enroll', async () => context(async (ctx) => {
                    const old = listHostConnections(ctx.db, ctx.store, 'kizuki.markdown-folder', { includeDisconnected: true }).find(item => item.state?.config.path === path);
                    if (old)
                        return { source_key: old.connection.source_key, message: 'Existing source selected; consent unchanged.' };
                    const row = await enrollHostConnection(ctx.db, ctx.store, 'kizuki.markdown-folder', { schema: 'kizuki.cli.connection-state/v1', connector_id: 'kizuki.markdown-folder', config: { path } });
                    return { source_key: row.source_key, message: 'Folder enrolled. Grant consent before capture.' };
                }));
            }
            if (provider !== 'gmail' && provider !== 'google-calendar' || input.path !== undefined)
                throw new AppFailure('invalid_request');
            if (!Array.isArray(input.fields) || input.fields.some(field => typeof field !== 'string'))
                throw new AppFailure('invalid_request');
            const supported = catalog().find(item => item.id === provider)!.fields;
            if (input.fields.some(field => !supported.includes(field)) || new Set(input.fields).size !== input.fields.length || provider === 'gmail' && input.fields.length === 0)
                throw new AppFailure('invalid_request');
            const fields = provider === 'gmail' ? gmailFields(input.fields.join(',')) : googleCalendarFields(input.fields.length ? input.fields.join(',') : 'none');
            let calendar: string | undefined;
            try { calendar = provider === 'google-calendar' ? googleCalendarId(input.calendar_id === undefined ? undefined : string(input.calendar_id, 1024)) : undefined; }
            catch { throw new AppFailure('invalid_request'); }
            if (provider === 'gmail' && input.calendar_id !== undefined)
                throw new AppFailure('invalid_request');
            return operation('enroll', async (job) => {
                // Configuration refusal precedes protected state, browser and provider I/O.
                const client = await operatorClient(provider, baseIo.env);
                return context(async (ctx) => {
                    const id = provider === 'gmail' ? 'kizuki.gmail' : 'kizuki.google-calendar', rows = listConnections(ctx.db, { includeDisconnected: true }).filter(row => row.connector_id === id);
                    const previous = newSource ? undefined : key === undefined ? (rows.length === 1 ? rows[0] : undefined) : rows.find(row => row.source_key === key);
                    if (key !== undefined && !previous || !newSource && key === undefined && rows.length > 1)
                        throw new AppFailure('invalid_request');
                    const bytes = previous ? ctx.store.read(previous) : null;
                    if (previous && !bytes)
                        throw new AppFailure('unavailable');
                    const identity = bytes ? (provider === 'gmail' ? inspectGmailState(bytes) : inspectGoogleCalendarState(bytes)) : null;
                    if (identity && (JSON.stringify(identity.fields) !== JSON.stringify(fields) || 'calendar_id' in identity && identity.calendar_id !== calendar))
                        throw new AppFailure('identity_conflict');
                    const runtime = bytes ? { previousState: bytes } : {};
                    const connector = provider === 'gmail' ? (deps.gmail ?? createGmailConnector)({ client, fields: gmailFields((input.fields as string[]).join(',')), ...(identity ? { expected_account: identity.account_id } : {}) }, runtime) : (deps.calendar ?? createGoogleCalendarConnector)({ client, calendar_id: calendar!, fields: googleCalendarFields((input.fields as string[]).length ? (input.fields as string[]).join(',') : 'none'), ...(identity ? { expected_account: identity.account_id } : {}) }, runtime);
                    active.add(connector);
                    job.stage = 'awaiting_google';
                    try {
                        const row = await enrollSignedInConnection(ctx.db, ctx.store, connector, { prompt: async () => { throw new AppFailure('unavailable'); }, notify: () => { }, openUrl: deps.openGoogleUrl ?? (provider === 'gmail' ? openGmailBrowser : openGoogleCalendarBrowser) }, key, provider === 'gmail' ? assertSameGmailIdentity : assertSameGoogleCalendarIdentity, newSource);
                        return { source_key: row.source_key, message: 'Source enrolled. Consent is separate from Google authorization.' };
                    }
                    finally {
                        try {
                            await closeHostConnector(connector);
                        }
                        finally {
                            active.delete(connector);
                        }
                    }
                });
            });
        }
        throw new AppFailure('invalid_request');
    }
    return {
        async handle(request: Request): Promise<Response> {
            try {
                if (closed)
                    throw new AppFailure('unavailable');
                if (request.method !== 'POST')
                    throw new AppFailure('invalid_request');
                const { pathname } = new URL(request.url);
                if (!pathname.startsWith(APP_API_PREFIX))
                    throw new AppFailure('invalid_request');
                const route = pathname.slice(APP_API_PREFIX.length);
                const keys = routeKeys(route);
                if (keys === undefined)
                    throw new AppFailure('invalid_request');
                let raw: unknown;
                try { raw = await request.json(); }
                catch (error) { if (error instanceof SyntaxError) throw new AppFailure('invalid_request'); throw error; }
                const input = object(raw);
                if (Object.keys(input).some(key => !keys.includes(key)))
                    throw new AppFailure('invalid_request');
                deps.onRequest?.();
                return Response.json({ ok: true, data: await execute(route as AppRoute, input) });
            }
            catch (error) {
                return Response.json({ ok: false, error: failure(error) }, { status: 400 });
            }
        },
        async close() {
            closed = true;
            closeController.abort();
            try {
                const results = await withDeadline(
                    Promise.allSettled([...active].map(connector => closeHostConnector(connector)))
                        .then(async connectorResults => {
                            await Promise.allSettled([...pending]);
                            return connectorResults;
                        }),
                    5000,
                    'app shutdown deadline',
                );
                if (results.some(result => result.status === 'rejected'))
                    throw new Error('connector_close_failed');
            }
            catch {
                throw new AppFailure('custody_unknown');
            }
        },
    };
}
