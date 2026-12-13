import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { ExperienceBank, SnapshotCustodyRegistry, defaultMemtRegistryPath, openMemtRegistryDb } from '@kizuki/memt';
import { createHelpers } from './helpers';
import { createAppHost } from '../src/app/host';
import { Database } from 'bun:sqlite';
import { errorText } from '../src/output';
import type { CliIo } from '../src/commands';
import { worldFixture } from '../../core/test/serving/world-fixture';
import { openMcpSession } from './mcp-stdio-session';
const h = createHelpers();
afterEach(h.cleanup);
const policy = { purposes: ['capture', 'recall', 'session'], allowed_fields: ['text', 'subjects', 'metadata', 'attachments'], retention: 'persistent_owned_until_revoked', egress: 'local_only', sensitivity_floor: 'private' };
test('app reports caller input refusals as invalid_request and keeps internal failures unavailable', async () => {
    const setup = h.tempVault(), missing = '00000000000000000000000000';
    const io: CliIo = { env: { ...setup.env, KIZUKI_GMAIL_CLIENT_ID: '' }, vaultOverride: setup.vault, stdinIsTTY: false, stdoutIsTTY: false, stderrIsTTY: false, out() {}, err() {}, prompt: async () => '' };
    const host = createAppHost(io);
    const send = async (route: string, body: string) => { const response = await host.handle(new Request(`http://127.0.0.1/app/v1/${route}`, { method: 'POST', body })); return { status: response.status, json: await response.json() as any }; };
    const settled = async (route: string, body: unknown) => {
        const started = await send(route, JSON.stringify(body));
        if (!started.json.ok) return started.json;
        for (let i = 0; i < 200; i++) {
            const job = (await send('operation', JSON.stringify({ id: started.json.data.operation_id }))).json.data;
            if (job.state !== 'running') return job;
            await Bun.sleep(10);
        }
        throw Error('synthetic job did not finish');
    };
    const refused = { ok: false, error: { code: 'invalid_request', retryable: false } };
    try {
        for (const [route, body] of [
            ['status', '{'],
            ['consent', JSON.stringify({ source_key: missing, expected_revision: 0, operation_id: 'synthetic-policy', policy: { ...policy, allowed_fields: ['unknown-field'] } })],
            ['correction_preview', JSON.stringify({ claim_id: missing, statement: 'Synthetic correction' })],
            ['world_view', JSON.stringify({ operation: 'find_concepts', label: 'synthetic', valid: { kind: 'unknown' }, knownAt: { kind: 'current' } })],
            ['enroll', JSON.stringify({ provider: 'google-calendar', fields: ['summary'], calendar_id: 'primary' })],
            ['enroll', JSON.stringify({ provider: 'google-calendar', fields: ['summary'] })],
        ] as const) expect(await send(route, body), route).toEqual({ status: 400, json: refused });
        for (const [route, body] of [
            ['undo', { receipt_id: 'synthetic-receipt', cascade: false }],
            ['correct', { claim_id: missing, statement: 'Synthetic correction' }],
        ] as const) expect((await settled(route, body)).error, route).toEqual(refused.error);
        // An operator who has not configured the provider is misconfigured, not unavailable.
        expect((await settled('enroll', { provider: 'gmail', fields: ['text'] })).error).toEqual({ code: 'misconfigured', retryable: false });
        // A failure of this device is still unavailable, not a refusal.
        const db = new Database(join(setup.vault, '.kizuki', 'kizuki.db'));
        try { db.exec('DROP TABLE canon_receipts'); } finally { db.close(); }
        expect((await settled('undo', { receipt_id: 'synthetic-receipt', cascade: false })).error).toEqual({ code: 'unavailable', retryable: false });
    } finally { await host.close(); }
});
test.each([false, true])('app status refuses ledger replacement during read admission: schema error=%s', async schemaError => {
    const setup = h.tempVault(), path = join(setup.vault, '.kizuki', 'kizuki.db');
    const io: CliIo = { env: setup.env, vaultOverride: setup.vault, stdinIsTTY: false, stdoutIsTTY: false, stderrIsTTY: false, out() {}, err() {}, prompt: async () => '' };
    const host = createAppHost(io), original = Database.prototype.query;
    let armed = true;
    Database.prototype.query = function(this: Database, ...args: Parameters<typeof original>) {
        if (armed && args[0].includes('FROM agents LIMIT 0')) {
            armed = false;
            renameSync(path, `${path}.held`);
            if (schemaError) throw Error('synthetic schema failure after custody replacement');
        }
        return original.apply(this, args);
    } as typeof original;
    try {
        const response = await host.handle(new Request('http://127.0.0.1/app/v1/status', { method: 'POST', body: '{}' }));
        expect(armed).toBe(false);
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ ok: false, error: { code: 'custody_unavailable', retryable: false } });
    } finally { Database.prototype.query = original; if (!armed) renameSync(`${path}.held`, path); await host.close(); }
});
test('native local app enrolls folder, requires consent, captures and queries without a writer daemon', async () => {
    const setup = h.tempVault(), notes = join(setup.vault, '..', 'synthetic-notes');
    mkdirSync(notes);
    writeFileSync(join(notes, 'one.md'), '# Synthetic\n\nThe synthetic memory sentinel is chartreuse.');
    const io: CliIo = { env: setup.env, vaultOverride: setup.vault, stdinIsTTY: false, stdoutIsTTY: false, stderrIsTTY: false, out: () => { }, err: () => { }, prompt: async () => { throw Error('no prompt'); } };
    const host = createAppHost(io);
    async function call(route: string, body: unknown = {}) { const response = await host.handle(new Request('http://127.0.0.1/app/v1/' + route, { method: 'POST', body: JSON.stringify(body) })); return response.json() as Promise<any>; }
    async function done(id: string) { for (let i = 0; i < 200; i++) {
        const value = await call('operation', { id });
        if (value.data.state !== 'running')
            return value.data;
        await Bun.sleep(10);
    } throw Error('synthetic job did not finish'); }
    try {
        expect((await call('status')).data.vault.ready).toBe(true);
        const enrolled = await done((await call('enroll', { provider: 'markdown', path: notes })).data.operation_id);
        expect(enrolled.state).toBe('succeeded');
        const source = enrolled.result.source_key;
        const denied = await done((await call('capture', { source_key: source, mode: 'backfill' })).data.operation_id);
        expect(denied.state).toBe('failed');
        expect((await call('consent', { source_key: source, expected_revision: 0, operation_id: 'synthetic-app-grant', policy })).ok).toBe(true);
        const staleGrant = await call('consent', { source_key: source, expected_revision: 0, operation_id: 'synthetic-stale-grant', policy });
        expect(staleGrant.error.code).toBe('source_revision_conflict');
        const staleRevoke = await done((await call('revoke', { source_key: source, expected_revision: 0, operation_id: 'synthetic-stale-revoke' })).data.operation_id);
        expect(staleRevoke.error.code).toBe('source_revision_conflict');
        expect((await call('sources')).data.sources[0].consent).toBe('active');
        const capture = await done((await call('capture', { source_key: source, mode: 'backfill' })).data.operation_id);
        expect(capture.state).toBe('succeeded');
        expect(capture.counts.stored).toBe(1);
        expect((await call('sources')).data.sources[0].backfill_complete).toBe(true);
        const query = await call('query', { text: 'chartreuse' });
        expect(query.ok).toBe(true);
        expect(query.data.hits.some((hit: any) => hit.text.includes('chartreuse'))).toBe(true);
        expect((await call('query', { text: 'chartreuse', unknown: 'refuse' })).ok).toBe(false);
        const epoch = (await call('status')).data.visibility_epoch;
        expect((await done((await call('revoke', { source_key: source, expected_revision: 1, operation_id: 'synthetic-app-revoke' })).data.operation_id)).state).toBe('succeeded');
        expect((await call('status')).data.visibility_epoch).not.toBe(epoch);
        expect((await call('query', { text: 'chartreuse' })).data.hits).toHaveLength(0);
        const sources = (await call('sources')).data.sources;
        expect(sources[0].consent).toBe('denied');
        expect(sources[0].revoke_operation).toBe('synthetic-app-revoke');
        const erased = await done((await call('resume_revocation', { source_key: source, operation_id: 'synthetic-app-revoke' })).data.operation_id);
        expect(erased.state).toBe('succeeded');
        expect(erased.result.message).toContain('erasure');
        expect((await call('operation', { id: 'unknown' })).data.state).toBe('unknown');
    }
    finally {
        await host.close();
    }
});
test('app world view accepts only the closed shared-reader request shape', async () => {
    const setup = h.tempVault();
    const db = openLedger(join(setup.vault, '.kizuki', 'kizuki.db'));
    const seeded = await worldFixture(db);
    db.close();
    const io: CliIo = { env: setup.env, vaultOverride: setup.vault, stdinIsTTY: false, stdoutIsTTY: false, stderrIsTTY: false, out() {}, err() {}, prompt: async () => '' };
    const host = createAppHost(io);
    const call = async (body: unknown) => (await host.handle(new Request('http://127.0.0.1/app/v1/world_view', { method: 'POST', body: JSON.stringify(body) }))).json() as Promise<any>;
    try {
        const request = { operation: 'find_concepts', label: seeded.label, valid: { kind: 'all' }, knownAt: { kind: 'current' } };
        const found = await call(request);
        expect(found.ok, JSON.stringify(found)).toBe(true);
        expect(found.data.result.data.matches[0].labels).toEqual([seeded.label]);
        const detail = await call({ operation: 'concept', concept: found.data.result.data.matches[0].ref, valid: { kind: 'all' }, knownAt: { kind: 'current' } });
        expect(detail.data.result.data.definitions[0].object.value).toBe('Revise beliefs using evidence');
        expect((await call({ ...request, extra: true })).error.code).toBe('invalid_request');
        expect((await call({ operation: 'find_concepts', label: 'Missing', valid: { kind: 'all' }, knownAt: { kind: 'time', at: '2026-01-01T00:00:00.000Z' } })).data.result.reason).toBe('history');
    } finally { await host.close(); }
});
import { startApp } from '../src/commands/app';
import { appAssets } from '../src/app/assets';
test('app launcher embeds offline assets and never prints its session capability', async () => {
    const setup = h.tempVault(), output: string[] = [];
    let launched = '';
    const io: CliIo = { env: setup.env, vaultOverride: setup.vault, stdinIsTTY: false, stdoutIsTTY: false, stderrIsTTY: false, out: line => output.push(line), err: line => output.push(line), prompt: async () => { throw Error(); } };
    const app = await startApp(io, { noService: true }, async (url) => { launched = url; });
    try {
        const token = new URL(launched).hash.slice('#token='.length);
        expect(token).toMatch(/^kzs_[A-Za-z0-9_-]{43}$/);
        expect(output.join('')).not.toContain(token);
        for (const [path, asset] of Object.entries(appAssets)) {
            const response = await fetch(app.url + path);
            expect(response.status).toBe(200);
            expect(typeof asset.body).toBe('string');
            expect(await response.text()).toBe(asset.body);
        }
        const response = await fetch(app.url + '/app/v1/status', { method: 'POST', headers: { origin: app.url, authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: '{}' });
        expect(response.status).toBe(200);
        expect((await response.json() as any).data.setup_no_service).toBe(true);
    }
    finally {
        await app.close();
    }
});

test.each(['authenticated', 'asset', 'unauthorized', 'malformed'])('launcher failure retains the host only after an %s client request', async kind => {
    const env = h.isolatedEnv();
    const io: CliIo = { env, vaultOverride: null, stdinIsTTY: false, stdoutIsTTY: false, stderrIsTTY: false, out() {}, err() {}, prompt: async () => '' };
    let origin = '', connected = false, app: Awaited<ReturnType<typeof startApp>> | undefined;
    try {
        try {
            app = await startApp(io, { noService: true }, async (raw, observed) => {
                const url = new URL(raw); origin = url.origin;
                const token = url.hash.slice('#token='.length);
                const response = kind === 'asset' ? await fetch(origin + '/') : await fetch(origin + '/app/v1/status', {
                    method: 'POST', headers: {origin, authorization: 'Bearer ' + (kind === 'unauthorized' ? 'invalid' : token), 'content-type': 'application/json'},
                    body: kind === 'malformed' ? '{' : '{}',
                });
                await response.arrayBuffer();
                connected = observed?.() ?? false;
                throw Error('synthetic opener failure after request');
            });
        } catch (error) {
            expect((error as Error).message).toBe('app_browser_unavailable');
            const diagnostic = errorText(error);
            expect(diagnostic).toStartWith('app_browser_unavailable:');
            expect(diagnostic).toContain(process.platform === 'darwin' ? '/usr/bin/open' : '/usr/bin/xdg-open');
            expect(diagnostic).toContain('default web browser');
            expect(diagnostic).toContain('does not sign you in');
            expect(diagnostic).not.toContain('synthetic opener failure');
            expect(diagnostic).not.toContain(origin);
            expect(diagnostic).not.toContain('#token=');
        }
        expect(connected).toBe(kind === 'authenticated');
        if (kind === 'authenticated') {
            expect(app).toBeDefined();
            expect((await fetch(origin + '/')).status).toBe(200);
        } else {
            expect(app).toBeUndefined();
            await expect(fetch(origin + '/')).rejects.toThrow();
        }
    } finally { await app?.close(); }
});
test('first setup uses the visible default path without a supported supervisor and refuses unmarked adoption', async () => {
    const env = h.isolatedEnv(), io: CliIo = { env, vaultOverride: null, stdinIsTTY: false, stdoutIsTTY: false, stderrIsTTY: false, out: () => { }, err: () => { }, prompt: async () => { throw Error(); } }, host = createAppHost(io);
    const call = async (route: string, body: unknown = {}) => (await host.handle(new Request('http://127.0.0.1/app/v1/' + route, { method: 'POST', body: JSON.stringify(body) }))).json() as Promise<any>;
    try {
        const state = (await call('status')).data;
        expect(state.vault.ready).toBe(false);
        expect(state.setup_location).toBe(join(env.HOME!, 'Kizuki'));
        const start = await call('initialize');
        let result;
        for (let i = 0; i < 100; i++) {
            result = (await call('operation', { id: start.data.operation_id })).data;
            if (result.state !== 'running')
                break;
            await Bun.sleep(10);
        }
        expect(result.state).toBe('succeeded');
        expect((await call('status')).data.vault.ready).toBe(true);
        expect((await call('initialize')).ok).toBe(true); // Refusal is an operation result, never a second init.
    }
    finally {
        await host.close();
    }
    const folder = h.tempDir();
    writeFileSync(join(folder, 'keep.txt'), 'synthetic-owner-file');
    const separate = createAppHost({ ...io, vaultOverride: folder });
    try {
        const start = await separate.handle(new Request('http://127.0.0.1/app/v1/initialize', { method: 'POST', body: '{}' }));
        const id = (await start.json() as any).data.operation_id;
        await Bun.sleep(50);
        const result = await separate.handle(new Request('http://127.0.0.1/app/v1/operation', { method: 'POST', body: JSON.stringify({ id }) }));
        expect((await result.json() as any).data.state).toBe('failed');
    }
    finally {
        await separate.close();
    }
});
test('missing Google application config refuses before injected provider and browser capabilities', async () => {
    const setup = h.tempVault();
    let calls = 0;
    const io: CliIo = { env: { ...setup.env, KIZUKI_GMAIL_CLIENT_ID: '' }, vaultOverride: setup.vault, stdinIsTTY: false, stdoutIsTTY: false, stderrIsTTY: false, out: () => { }, err: () => { }, prompt: async () => { calls++; throw Error(); } };
    const host = createAppHost(io, { gmail: () => { calls++; throw Error(); }, openGoogleUrl: async () => { calls++; } });
    try {
        const response = await host.handle(new Request('http://127.0.0.1/app/v1/enroll', { method: 'POST', body: JSON.stringify({ provider: 'gmail', fields: ['text'] }) }));
        const id = (await response.json() as any).data.operation_id;
        await Bun.sleep(20);
        const result = await host.handle(new Request('http://127.0.0.1/app/v1/operation', { method: 'POST', body: JSON.stringify({ id }) }));
        expect((await result.json() as any).data.state).toBe('failed');
        expect(calls).toBe(0);
    }
    finally {
        await host.close();
    }
});
import { createGmailConnector, GMAIL_SCOPES } from '@kizuki/connector-gmail';
import { GmailFixture } from '../../connector-gmail/src/testing';
import type { OAuthTransport } from '@kizuki/core';
test('browser owner enrollment uses native SignInIo with false TTY flags and returns only safe identity projection', async () => {
    const setup = h.tempVault(), f = new GmailFixture(0);
    let reply!: (url: URL) => void;
    const callback = new Promise<URL>(resolve => { reply = resolve; });
    let opens = 0;
    const oauth: OAuthTransport = { listen: async () => ({ redirect_uri: 'http://127.0.0.1:39123/callback', callback: () => callback, close: async () => { } }), postForm: async () => ({ status: 200, body: { access_token: 'synthetic-app-oauth-access', refresh_token: 'synthetic-app-oauth-refresh', expires_in: 3600, scope: GMAIL_SCOPES.join(' '), token_type: 'Bearer' } }) };
    const io: CliIo = { env: { ...setup.env, KIZUKI_GMAIL_CLIENT_ID: 'synthetic' }, vaultOverride: setup.vault, stdinIsTTY: false, stdoutIsTTY: false, stderrIsTTY: false, out: () => { }, err: () => { }, prompt: async () => { throw Error('no terminal'); } };
    const host = createAppHost(io, { gmail: (config, deps) => createGmailConnector(config, { ...deps, fetch: f.fetch, now: f.now, oauth }), openGoogleUrl: async (raw) => { opens++; const url = new URL(raw); expect(url.origin).toBe('https://accounts.google.com'); const result = new URL('http://127.0.0.1:39123/callback'); result.searchParams.set('state', url.searchParams.get('state')!); result.searchParams.set('code', 'synthetic-code'); reply(result); } });
    const call = async (route: string, body: unknown = {}) => (await host.handle(new Request('http://127.0.0.1/app/v1/' + route, { method: 'POST', body: JSON.stringify(body) }))).json() as Promise<any>;
    try {
        const start = await call('enroll', { provider: 'gmail', fields: ['text'] });
        let done;
        for (let i = 0; i < 200; i++) {
            done = (await call('operation', { id: start.data.operation_id })).data;
            if (done.state !== 'running')
                break;
            await Bun.sleep(10);
        }
        expect(done.state).toBe('succeeded');
        expect(opens).toBe(1);
        const sources = await call('sources');
        expect(sources.data.sources[0].consent).toBe('required');
        expect(sources.data.sources[0].required_fields).toContain('text');
        expect(sources.data.sources[0].required_fields).not.toContain('attachments');
        expect(JSON.stringify(sources)).not.toContain('synthetic-app-oauth');
    }
    finally {
        await host.close();
    }
});
import { accept, applyCanonWrite, createBudgetTracker, insertClaim, registerConnection, resolveTarget, revokeSourceGrant, setSourceGrant } from '@kizuki/core';
import { openLedger } from '@kizuki/core/testing';
import { existsSync } from 'node:fs';
test('app activity and undo route through the existing native receipted writer', async () => {
    const setup = h.tempVault(), db = openLedger(join(setup.vault, '.kizuki/kizuki.db'));
    let receipt: string, page: string;
    try {
        const event = accept(db, { schema: 'kizuki.event/v1', connector_id: 'synthetic', source_record_id: 'app-audit-fixture', kind: 'message', occurred_at: '2026-01-01T00:00:00Z', observed_at: '2026-01-01T00:00:00Z', text: 'Synthetic works at SyntheticCo.', subjects: [{ subject_id: 'person:synthetic', role: 'about', display_name: 'Synthetic' }], sensitivity_hint: 'private', deleted: false, attachments: [], metadata: {} });
        if (event.status !== 'stored')
            throw Error('fixture refused');
        const result = await insertClaim({ db }, { kind: 'claim', target: 'people/synthetic', subject: 'person:synthetic', predicate: 'employment.works_at', object: 'syntheticco', polarity: 'positive', body: 'Synthetic works at SyntheticCo.', frontmatter: { type: 'person', title: 'Synthetic' }, provenance: [event.event.event_id], subjects: ['person:synthetic'], producer: 'deterministic', confidence: 0.8, sensitivity: 'private', taint: 'clean', events: [{ event_id: event.event.event_id, connector_id: 'synthetic', taint: 'untrusted', text: 'Synthetic works at SyntheticCo.' }] });
        if (result.outcome !== 'stored')
            throw Error('fixture claim refused');
        const io = { db, vault_path: setup.vault };
        const written = applyCanonWrite(io, result.claim, resolveTarget(io, result.claim), { writer: 'loop', budget: createBudgetTracker({ canon_writes_per_run: 2 }) });
        receipt = written.receipt_id;
        page = written.page_path;
    }
    finally {
        db.close();
    }
    const host = createAppHost({ env: setup.env, vaultOverride: setup.vault, stdinIsTTY: false, stdoutIsTTY: false, stderrIsTTY: false, out: () => { }, err: () => { }, prompt: async () => { throw Error(); } });
    const call = async (route: string, body: unknown = {}) => (await host.handle(new Request('http://127.0.0.1/app/v1/' + route, { method: 'POST', body: JSON.stringify(body) }))).json() as Promise<any>;
    try {
        expect((await call('activity')).data.receipts.some((row: any) => row.id === receipt)).toBe(true);
        const start = await call('undo', { receipt_id: receipt });
        let done;
        for (let i = 0; i < 100; i++) {
            done = (await call('operation', { id: start.data.operation_id })).data;
            if (done.state !== 'running')
                break;
            await Bun.sleep(10);
        }
        expect(done.state).toBe('succeeded');
        expect(existsSync(join(setup.vault, page))).toBe(false);
        expect((await call('activity')).data.receipts.some((row: any) => row.id === receipt && row.reverted)).toBe(true);
    }
    finally {
        await host.close();
    }
});
test('app agent onboarding stores the world_view and relay choices and the launched agent can read the world view', async () => {
    const setup = h.tempVault();
    const host = createAppHost({ env: setup.env, vaultOverride: setup.vault, stdinIsTTY: false, stdoutIsTTY: false, stderrIsTTY: false, out: () => { }, err: () => { }, prompt: async () => { throw Error(); } });
    const call = async (route: string, body: unknown = {}) => (await host.handle(new Request('http://127.0.0.1/app/v1/' + route, { method: 'POST', body: JSON.stringify(body) }))).json() as Promise<any>;
    const done = async (id: string) => { for (let i = 0; i < 200; i++) {
        const value = (await call('operation', { id })).data;
        if (value.state !== 'running') return value;
        await Bun.sleep(10);
    } throw Error('synthetic job did not finish'); };
    const grant = (tools: string[], relay: boolean) => ({ ceiling: 'personal', types: null, subjects: null, since: null, until: null, tools, rate_limit_per_minute: 60, relay_owner_corrections: relay });
    let session: { close(): Promise<void> } | undefined;
    try {
        const plain = await done((await call('agent_enroll', { name: 'plain-reader', operation_id: 'app-plain-reader', grant: grant(['search'], false) })).data.operation_id);
        expect(plain.state).toBe('succeeded');
        const wide = await done((await call('agent_enroll', { name: 'world-reader', operation_id: 'app-world-reader', grant: grant(['search', 'world_view'], true) })).data.operation_id);
        expect(wide.state).toBe('succeeded');
        expect(wide.result.agent.receipt.grant).toEqual(grant(['search', 'world_view'], true));
        const listed = (await call('agents')).data.agents as { name: string; grant: { tools: string[]; relay_owner_corrections: boolean } }[];
        expect(listed.find(agent => agent.name === 'plain-reader')!.grant).toMatchObject({ tools: ['search'], relay_owner_corrections: false });
        expect(listed.find(agent => agent.name === 'world-reader')!.grant).toMatchObject({ tools: ['search', 'world_view'], relay_owner_corrections: true });
        const args: string[] = wide.result.agent.mcp.args, tokenRef = args[args.indexOf('--token-ref') + 1]!;
        const opened = openMcpSession(setup.vault, tokenRef, h.tempDir('kizuki-app-world-home-'));
        session = opened; await opened.initialize();
        const reply = await opened.call('world_view', { operation: 'find_concepts', label: '', valid: { kind: 'all' }, knownAt: { kind: 'current' } });
        expect(reply.result?.isError ?? false).toBe(false);
        const plainRef = (plain.result.agent.mcp.args as string[]);
        const blocked = openMcpSession(setup.vault, plainRef[plainRef.indexOf('--token-ref') + 1]!, h.tempDir('kizuki-app-plain-home-'));
        try {
            await blocked.initialize();
            const refused = await blocked.call('world_view', { operation: 'find_concepts', label: '', valid: { kind: 'all' }, knownAt: { kind: 'current' } });
            expect(refused.result?.isError).toBe(true);
            expect(JSON.parse(refused.result!.content![0]!.text).error).toBe('tool_not_granted');
        } finally { await blocked.close(); }
    } finally { await session?.close(); await host.close(); }
}, 30_000);

test('app host rejects wrong API prefixes and non-POST methods and batches source checkpoints accurately', async () => {
    const setup = h.tempVault();
    const notesA = join(setup.vault, '..', 'notes-a'), notesB = join(setup.vault, '..', 'notes-b');
    mkdirSync(notesA); mkdirSync(notesB);
    writeFileSync(join(notesA, 'a.md'), '# Alpha\n\nAlpha synthetic note.\n');
    writeFileSync(join(notesB, 'b1.md'), '# Beta 1\n\nBeta first note.\n');
    writeFileSync(join(notesB, 'b2.md'), '# Beta 2\n\nBeta second note.\n');
    const io: CliIo = { env: setup.env, vaultOverride: setup.vault, stdinIsTTY: false, stdoutIsTTY: false, stderrIsTTY: false, out() {}, err() {}, prompt: async () => '' };
    const host = createAppHost(io);
    const call = async (route: string, body: unknown = {}) => (await host.handle(new Request('http://127.0.0.1/app/v1/' + route, { method: 'POST', body: JSON.stringify(body) }))).json() as Promise<any>;
    const done = async (id: string) => {
        for (let i = 0; i < 200; i++) {
            const value = (await call('operation', { id })).data;
            if (value.state !== 'running') return value;
            await Bun.sleep(10);
        }
        throw Error('synthetic job did not finish');
    };
    try {
        const wrongPrefix = await host.handle(new Request('http://127.0.0.1/other000status', { method: 'POST', body: '{}' }));
        expect(wrongPrefix.status).toBe(400);
        expect(await wrongPrefix.json()).toEqual({ ok: false, error: { code: 'invalid_request', retryable: false } });
        const wrongMethod = await host.handle(new Request('http://127.0.0.1/app/v1/status', { method: 'GET' }));
        expect(wrongMethod.status).toBe(400);
        expect(await wrongMethod.json()).toEqual({ ok: false, error: { code: 'invalid_request', retryable: false } });

        const keyA = (await done((await call('enroll', { provider: 'markdown', path: notesA })).data.operation_id)).result.source_key;
        const keyB = (await done((await call('enroll', { provider: 'markdown', path: notesB })).data.operation_id)).result.source_key;
        expect((await call('consent', { source_key: keyA, expected_revision: 0, operation_id: 'grant-a', policy })).ok).toBe(true);
        expect((await call('consent', { source_key: keyB, expected_revision: 0, operation_id: 'grant-b', policy })).ok).toBe(true);
        expect((await done((await call('capture', { source_key: keyA, mode: 'backfill' })).data.operation_id)).counts.stored).toBe(1);
        const midSources = (await call('sources')).data.sources as { source_key: string; last_run: string | null; backfill_complete: boolean | null }[];
        expect(midSources).toHaveLength(2);
        expect(midSources.find(s => s.source_key === keyA)?.backfill_complete).toBe(true);
        expect(midSources.find(s => s.source_key === keyA)?.last_run).toBeString();
        expect(midSources.find(s => s.source_key === keyB)).toMatchObject({ last_run: null, backfill_complete: null });

        expect((await done((await call('capture', { source_key: keyB, mode: 'backfill' })).data.operation_id)).counts.stored).toBe(2);
        const sources = (await call('sources')).data.sources as { source_key: string; last_run: string | null; backfill_complete: boolean | null }[];
        expect(sources).toHaveLength(2);
        expect(sources.find(s => s.source_key === keyA)?.backfill_complete).toBe(true);
        expect(sources.find(s => s.source_key === keyB)?.backfill_complete).toBe(true);
        expect(sources.find(s => s.source_key === keyB)?.last_run).toBeString();
    } finally {
        await host.close();
    }
});

test('memt_status and memt_experiences stay strictly read-only on an untouched vault, inspect populated data, and redact paths and secrets', async () => {
    const setup = h.tempVault();
    const env = {
        ...setup.env,
        KIZUKI_MEMT_URL: 'http://127.0.0.1:9999/secret-memt-path',
        KIZUKI_MEMT_API_KEY: 'SYNTHETIC_MEMT_SECRET_KEY',
        KIZUKI_MEMT_MODEL: 'memt-flash',
    };
    const io: CliIo = { env, vaultOverride: setup.vault, stdinIsTTY: false, stdoutIsTTY: false, stderrIsTTY: false, out() {}, err() {}, prompt: async () => '' };
    const host = createAppHost(io);
    const call = async (route: string, body: unknown = {}) => (await host.handle(new Request('http://127.0.0.1/app/v1/' + route, { method: 'POST', body: JSON.stringify(body) }))).json() as Promise<any>;
    const registryPath = defaultMemtRegistryPath(setup.vault);
    try {
        expect(existsSync(registryPath)).toBe(false);
        const initialStatus = await call('memt_status');
        expect(initialStatus.ok).toBe(true);
        expect(initialStatus.data).toMatchObject({
            mode: 'gpu_configured',
            enabled: true,
            gpu_configured: true,
            api_key_configured: true,
            registry_present: false,
            model: 'memt-flash',
            experiences: { total: 0, verified: 0, observed: 0, failed: 0, uninternalized: 0 },
            snapshots: { total: 0, clean: 0, stale: 0, purged_invalidated: 0, partitions: [] },
        });
        const initialExp = await call('memt_experiences', {});
        expect(initialExp).toEqual({ ok: true, data: { experiences: [], domains: [], truncated: false, mode: 'list' } });
        expect(await call('memt_experiences', { query: 'needle' })).toEqual({
            ok: true, data: { experiences: [], domains: [], truncated: false, mode: 'search' },
        });
        // Strictly read-only: inspecting an untouched vault must never create registry.sqlite.
        expect(existsSync(registryPath)).toBe(false);
        const serialized = JSON.stringify([initialStatus, initialExp]);
        for (const leaked of ['secret-memt-path', 'SYNTHETIC_MEMT_SECRET_KEY', setup.vault]) {
            expect(serialized).not.toContain(leaked);
        }

        // A visible event citation must resolve in the live ledger.
        const ledger = openLedger(join(setup.vault, '.kizuki', 'kizuki.db'));
        let citation: string;
        try {
            const at = '2026-11-25T10:00:00Z';
            const event = accept(ledger, {
                schema: 'kizuki.event/v1', connector_id: 'synthetic', source_record_id: 'canary-drill',
                kind: 'note', occurred_at: at, observed_at: at, text: 'Synthetic canary rollback drill',
                sensitivity_hint: 'public', deleted: false, subjects: [], attachments: [], metadata: {},
            });
            if (event.status !== 'stored') throw Error('fixture event refused');
            citation = 'event:' + event.event.event_id;
        } finally { ledger.close(); }
        const memtDb = openMemtRegistryDb(registryPath);
        try {
            const bank = new ExperienceBank({ db: memtDb });
            const custody = new SnapshotCustodyRegistry({ db: memtDb });
            bank.recordExperience({
                domain: 'deploy',
                scope_key: 'release-gate',
                sensitivity: 'public',
                condition: 'When canary rollback triggers on elevated latency',
                recommendation: 'Halt promotion and restore the prior verified artifact',
                verification: 'Verified across two staging drills',
                outcome: 'verified',
                confidence: 0.94,
                citations: [citation],
            });
            bank.recordExperience({
                domain: 'testing',
                scope_key: 'ci-suite',
                sensitivity: 'work',
                condition: 'When SQLite busy timeouts appear in parallel tests',
                recommendation: 'Ensure each fixture uses an isolated temporary vault',
                outcome: 'observed',
                confidence: 0.78,
            });
            bank.recordExperience({
                domain: 'security',
                scope_key: 'private-audit',
                sensitivity: 'private',
                condition: 'Private canary audit note for local custody',
                recommendation: 'Keep private findings restricted to private ceiling',
                outcome: 'failed',
                confidence: 0.45,
            });
            // The desktop list has no explicit project selector and must omit experiments.
            bank.recordExperience({
                domain: 'harness-sim',
                scope_key: 'sim-workspace',
                sensitivity: 'private',
                condition: 'canary rollback',
                recommendation: 'synthetic project evidence',
                outcome: 'verified',
            });
            custody.registerSnapshot({
                partition_key: 'default',
                sensitivity_ceiling: 'work',
                source_ids: [citation],
                snapshot_name: 'snap-default-v1.safetensors',
                identity_sha256: 'a'.repeat(64),
                event_watermark: '2026-11-25T10:00:00.000Z',
                taint_state: 'clean',
            });
            custody.registerSnapshot({
                partition_key: 'private-archive',
                sensitivity_ceiling: 'private',
                source_ids: ['event:syn-purged'],
                snapshot_name: 'snap-private-v1.safetensors',
                identity_sha256: 'b'.repeat(64),
                event_watermark: '2026-11-25T11:00:00.000Z',
                taint_state: 'purged_invalidated',
            });
        } finally {
            memtDb.close();
        }

        const liveStatus = await call('memt_status');
        expect(liveStatus.ok).toBe(true);
        expect(liveStatus.data.registry_present).toBe(true);
        expect(liveStatus.data.experiences).toEqual({ total: 3, verified: 1, observed: 1, failed: 1, uninternalized: 2 });
        expect(liveStatus.data.snapshots).toMatchObject({ total: 2, clean: 1, stale: 0, purged_invalidated: 1 });
        expect(liveStatus.data.snapshots.partitions).toHaveLength(2);

        const allExp = await call('memt_experiences', {});
        expect(allExp.ok).toBe(true);
        expect(allExp.data.mode).toBe('list');
        expect(allExp.data.experiences).toHaveLength(3);
        expect(allExp.data.domains).toEqual(['deploy', 'security', 'testing']);
        for (const item of allExp.data.experiences) {
            expect(item.trace).toMatchObject({ state: 'active', use_count: 0, standing: false, is_lesson: false, link_count: 0, last_used_at: null });
        }

        const publicOnly = await call('memt_experiences', { ceiling: 'public' });
        expect(publicOnly.ok).toBe(true);
        expect(publicOnly.data.experiences).toHaveLength(1);
        expect(publicOnly.data.experiences[0].domain).toBe('deploy');
        expect(publicOnly.data.experiences[0].citations).toEqual([citation]);
        expect(publicOnly.data.domains).toEqual(['deploy']);

        const verifiedOnly = await call('memt_experiences', { outcome: 'verified' });
        expect(verifiedOnly.ok).toBe(true);
        expect(verifiedOnly.data.experiences).toHaveLength(1);
        expect(verifiedOnly.data.experiences[0].outcome).toBe('verified');

        const searched = await call('memt_experiences', { query: 'canary rollback' });
        expect(searched.ok).toBe(true);
        expect(searched.data.mode).toBe('search');
        expect(searched.data.experiences[0].domain).toBe('deploy');
        expect(typeof searched.data.experiences[0].score).toBe('number');
        expect(searched.data.experiences[0].trace.state).toBe('active');

        for (const bad of [{ ceiling: 'root' }, { outcome: 'bogus' }, { limit: 999 }, { extra: true }]) {
            expect(await call('memt_experiences', bad)).toEqual({ ok: false, error: { code: 'invalid_request', retryable: false } });
        }
    } finally {
        await host.close();
    }
});

test.each(['list', 'search'])('memt_experiences %s checks live evidence before limiting rows, domains and links', async mode => {
    const setup = h.tempVault();
    const host = createAppHost({ env: setup.env, vaultOverride: setup.vault, stdinIsTTY: false, stdoutIsTTY: false, stderrIsTTY: false, out() {}, err() {}, prompt: async () => '' });
    const read = async (domain?: string) => {
        const body = JSON.stringify({ query: mode === 'search' ? 'needle' : '', domain, limit: 1 });
        const response = await host.handle(new Request('http://127.0.0.1/app/v1/memt_experiences', { method: 'POST', body }));
        expect(response.status).toBe(200);
        return (await response.json() as any).data;
    };
    const ledger = openLedger(join(setup.vault, '.kizuki', 'kizuki.db'));
    const db = openMemtRegistryDb(defaultMemtRegistryPath(setup.vault));
    try {
        const source_key = '01HZY000000000000000000001';
        registerConnection(ledger, 'synthetic', source_key);
        const grant = setSourceGrant(ledger, {
            source_key, expected_revision: 0, operation_id: 'fixture-grant',
            policy: { ...policy, purposes: ['capture', 'recall'] },
        });
        const bank = new ExperienceBank({ db });
        const record = (domain: string, citations: string[]) => bank.recordExperience({
            domain, citations, scope_key: 'sim-fixture', sensitivity: 'private', condition: 'needle',
            recommendation: 'Synthetic note', now: '2026-11-25T00:00:00Z',
        }).experience.id;
        const live = bank.recordExperience({
            domain: 'visible', scope_key: 'live', sensitivity: 'private',
            condition: 'Older needle in a longer ordinary note', recommendation: 'Keep this note visible',
            now: '2026-11-24T00:00:00Z',
        }).experience.id;
        // More than the domain limit and the lexical candidate limit sort ahead of the visible row.
        for (let i = 0; i < 65; i++) {
            const id = record('expired-' + i, ['source:' + source_key]);
            if (i === 0) bank.addLink({ sourceId: live, targetId: id, relation: 'supports', formedBy: 'fixture' });
        }
        record('missing', ['event:unknown']);
        // Older imports may predate canonical domain validation.
        const legacy = record('harness-sim', []);
        db.query("UPDATE experiences SET domain = 'Harness-Sim' WHERE id = ?").run(legacy);
        db.query("UPDATE experiences SET citations_json = '[42]' WHERE id = ?").run(record('malformed', []));
        const versions = () => [db, ledger].map(conn => conn.query<{ data_version: number }, []>('PRAGMA data_version').get()!.data_version);
        const before = versions();
        expect((await read('expired-0')).experiences[0].trace.link_count).toBe(1);
        revokeSourceGrant(ledger, { source_key, expected_revision: grant.revision, operation_id: 'fixture-revoke' });

        const result = await read();
        expect(result).toMatchObject({ mode, truncated: false, domains: ['visible'], experiences: [{ id: live, trace: { link_count: 0 } }] });
        expect('score' in result.experiences[0]).toBe(mode === 'search');
        expect('created_at' in result.experiences[0]).toBe(false);
        for (const hidden of ['expired-0', 'missing', 'malformed', 'Harness-Sim']) {
            expect(await read(hidden)).toEqual({ mode, truncated: false, domains: ['visible'], experiences: [] });
        }
        expect(versions()).toEqual(before);
    } finally { db.close(); ledger.close(); await host.close(); }
});

test('memt_experiences pushes outcome filters into SQL past 250 newer rows, aligns search and list on superseded rows, and fails closed on corrupt registry', async () => {
    const setup = h.tempVault();
    const io: CliIo = { env: setup.env, vaultOverride: setup.vault, stdinIsTTY: false, stdoutIsTTY: false, stderrIsTTY: false, out() {}, err() {}, prompt: async () => '' };
    const host = createAppHost(io);
    const call = async (route: string, body: unknown = {}) => (await host.handle(new Request('http://127.0.0.1/app/v1/' + route, { method: 'POST', body: JSON.stringify(body) }))).json() as Promise<any>;
    const registryPath = defaultMemtRegistryPath(setup.vault);
    try {
        const memtDb = openMemtRegistryDb(registryPath);
        try {
            const bank = new ExperienceBank({ db: memtDb });
            bank.recordExperience({
                domain: 'ops',
                scope_key: 'older-fail-1',
                sensitivity: 'work',
                condition: 'When older failed rollback condition triggers first',
                recommendation: 'Capture diagnostic receipt before retrying',
                outcome: 'failed',
                confidence: 0.35,
                now: '2026-11-24T01:00:00.000Z',
            });
            bank.recordExperience({
                domain: 'ops',
                scope_key: 'older-fail-2',
                sensitivity: 'work',
                condition: 'When older failed rollback condition triggers second',
                recommendation: 'Check disk quota and retry bounded sync',
                outcome: 'failed',
                confidence: 0.4,
                now: '2026-11-24T02:00:00.000Z',
            });
            bank.recordExperience({
                domain: 'legacy',
                scope_key: 'replaced-flow',
                sensitivity: 'work',
                condition: 'When zephyr_superseded_token appears during migration',
                recommendation: 'Use the current deterministic handoff instead',
                outcome: 'superseded',
                confidence: 0.5,
                now: '2026-11-24T03:00:00.000Z',
            });
            for (let i = 0; i < 260; i++) {
                const stamp = new Date(Date.UTC(2026, 10, 25, 0, 0, i)).toISOString();
                bank.recordExperience({
                    domain: 'build',
                    scope_key: `newer-verified-${i}`,
                    sensitivity: 'work',
                    condition: `When verified build step ${i} completes cleanly`,
                    recommendation: `Advance synthetic release marker ${i}`,
                    outcome: 'verified',
                    confidence: 0.9,
                    now: stamp,
                });
            }
        } finally {
            memtDb.close();
        }

        // More than 250 newer verified rows precede the two older failed rows.
        const failedAll = await call('memt_experiences', { outcome: 'failed', limit: 25 });
        expect(failedAll.ok).toBe(true);
        expect(failedAll.data.mode).toBe('list');
        expect(failedAll.data.truncated).toBe(false);
        expect(failedAll.data.experiences.map((item: any) => item.scope_key)).toEqual(['older-fail-2', 'older-fail-1']);

        const failedPage = await call('memt_experiences', { outcome: 'failed', limit: 1 });
        expect(failedPage.ok).toBe(true);
        expect(failedPage.data.truncated).toBe(true);
        expect(failedPage.data.experiences.map((item: any) => item.scope_key)).toEqual(['older-fail-2']);

        // List and search both include superseded rows when outcome is 'all'.
        const listedSuperseded = await call('memt_experiences', { domain: 'legacy', outcome: 'all', limit: 10 });
        expect(listedSuperseded.ok).toBe(true);
        expect(listedSuperseded.data.mode).toBe('list');
        expect(listedSuperseded.data.experiences.map((item: any) => item.outcome)).toEqual(['superseded']);

        const searchedAll = await call('memt_experiences', { query: 'zephyr_superseded_token', outcome: 'all', limit: 10 });
        expect(searchedAll.ok).toBe(true);
        expect(searchedAll.data.mode).toBe('search');
        expect(searchedAll.data.experiences).toHaveLength(1);
        expect(searchedAll.data.experiences[0].outcome).toBe('superseded');
        expect(searchedAll.data.experiences[0].scope_key).toBe('replaced-flow');

        const searchedSuperseded = await call('memt_experiences', { query: 'zephyr_superseded_token', outcome: 'superseded', limit: 10 });
        expect(searchedSuperseded.ok).toBe(true);
        expect(searchedSuperseded.data.experiences).toHaveLength(1);

        const searchedVerified = await call('memt_experiences', { query: 'zephyr_superseded_token', outcome: 'verified', limit: 10 });
        expect(searchedVerified.ok).toBe(true);
        expect(searchedVerified.data.experiences).toHaveLength(0);

        // Corrupt registry fails closed cleanly on both MemT routes.
        writeFileSync(registryPath, 'not-a-valid-sqlite-header');
        const corruptStatus = await call('memt_status');
        expect(corruptStatus.ok).toBe(true);
        expect(corruptStatus.data.mode).toBe('unavailable');
        const corruptExp = await call('memt_experiences', {});
        expect(corruptExp).toEqual({ ok: false, error: { code: 'unavailable', retryable: true } });
    } finally {
        await host.close();
    }
});
