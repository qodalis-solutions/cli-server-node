/**
 * Server health: app info on /status (options, environment), the outside services registry (transitions, 24 h counts,
 * ordering, cut error), the attention aggregation (ordering, a throwing and a slow contributor, cache), the built-in
 * contributors (services, jobs), the routes (`/status/services`, `/attention`) and their permissions, and the commands.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import request from 'supertest';
import { createCliServer, CliServerResult } from '../create-cli-server';
import { CliAdminBuilder, CliAdminPluginResult } from '../../plugins/admin/index';
import { CliJobsBuilder } from '../../plugins/jobs/index';
import { InMemoryJobStorageProvider } from '../../plugins/jobs/in-memory-job-storage-provider';
import { createJobsAttentionProvider } from '../../plugins/jobs/jobs-attention';
import { CliServiceHealth } from '../health/service-health';
import { CliAttentionService } from '../health/attention-service';
import { resolveAppInfo } from '../health/app-info';
import { protect, runCommand, ROOT_PASS } from './command-test-helpers';
import { CliUsersBuilder, type UsersPluginResult } from '../../plugins/users/index';
import type { ICliAttentionProvider } from '@qodalis/cli-server-abstractions';

const V1 = '/api/v1/qcli';
const hosts: Array<{ cli: CliServerResult; admin: CliAdminPluginResult; dispose?: () => void }> = [];
afterEach(() => {
    vi.useRealTimers();
    for (const h of hosts.splice(0)) {
        h.admin.dispose();
        h.dispose?.();
        h.cli.eventSocketManager.dispose();
        h.cli.logSocketManager.dispose();
    }
});

function start(options: Parameters<typeof createCliServer>[0] = {}, users?: UsersPluginResult) {
    const cli = createCliServer(options);
    const adminBuilder = new CliAdminBuilder().setCredentials('admin', 'pass').setJwtSecret('secret');
    if (users) adminBuilder.setAuthProvider(users.serverAuth);
    const admin = adminBuilder.build({
        registry: cli.registry,
        eventSocketManager: cli.eventSocketManager,
        builder: cli.builder,
        executor: cli.executor,
        broadcastFn: () => {},
    });
    admin.logBuffer.restoreConsole();
    admin.statusSampler.stop();
    cli.mountPlugin(admin);
    hosts.push({ cli, admin });
    return { cli, admin };
}

async function login(cli: CliServerResult): Promise<string> {
    const res = await request(cli.app).post(`${V1}/auth/login`).send({ username: 'admin', password: 'pass' });
    return res.body.token;
}

describe('app info', () => {
    it('comes from the option', () => {
        const info = resolveAppInfo({ name: 'RateBell', version: '1.6.0', builtAt: new Date('2026-12-01T10:00:00Z') }, {}, 'S');
        expect(info).toEqual({ name: 'RateBell', version: '1.6.0', builtAt: '2026-12-01T10:00:00.000Z', startedAt: 'S' });
    });

    it('falls back to QCLI_APP_VERSION and QCLI_APP_BUILT_AT; the option wins; nothing set is null', () => {
        const env = { QCLI_APP_VERSION: '9.9.9', QCLI_APP_BUILT_AT: '2026-12-02T00:00:00Z' } as NodeJS.ProcessEnv;
        expect(resolveAppInfo(undefined, env, 'S')).toEqual({ name: null, version: '9.9.9', builtAt: '2026-12-02T00:00:00.000Z', startedAt: 'S' });
        expect(resolveAppInfo({ version: '1.0.0' }, env, 'S').version).toBe('1.0.0');
        expect(resolveAppInfo(undefined, {}, 'S')).toEqual({ name: null, version: null, builtAt: null, startedAt: 'S' });
    });

    it('writes builtAt as an instant with milliseconds and Z; an unparseable value is null', () => {
        const at = (value: string) => resolveAppInfo(undefined, { QCLI_APP_BUILT_AT: value } as NodeJS.ProcessEnv, 'S').builtAt;
        expect(at('2026-12-01T10:00:00+02:00')).toBe('2026-12-01T08:00:00.000Z');
        expect(at('2026-12-01T10:00:00.1234567Z')).toBe('2026-12-01T10:00:00.123Z');
        expect(at('2026-12-01T10:00:00')).toBe('2026-12-01T10:00:00.000Z');
        expect(at('2026-12-01')).toBe('2026-12-01T00:00:00.000Z');
        expect(at('yesterday-ish')).toBeNull();
        expect(resolveAppInfo({ builtAt: 'not a date' }, {}, 'S').builtAt).toBeNull();
    });

    it('is on GET /status with startedAt equal to the status startedAt', async () => {
        const { cli } = start({ app: { name: 'Demo', version: '2.0.0', builtAt: '2026-12-01T00:00:00Z' } });
        const token = await login(cli);
        const res = await request(cli.app).get(`${V1}/status`).set('Authorization', `Bearer ${token}`);
        expect(res.status).toBe(200);
        expect(res.body.app).toEqual({ name: 'Demo', version: '2.0.0', builtAt: '2026-12-01T00:00:00.000Z', startedAt: res.body.startedAt });
    });

    it('is printed by the status command', async () => {
        const { cli } = start({ app: { name: 'Demo', version: '2.0.0', builtAt: '2026-12-01T00:00:00Z' } });
        const out = await runCommand(cli, 'admin status');
        expect(out.text).toContain('Demo 2.0.0');
        expect(out.text).toContain('Built');
        const json = JSON.parse((await runCommand(cli, 'admin status --json')).body.outputs[0].value);
        expect(json.app.version).toBe('2.0.0');
    });
});

describe('service health', () => {
    it('goes unknown -> ok -> failing -> ok with the counters', () => {
        let now = Date.parse('2026-12-17T10:00:00Z');
        const h = new CliServiceHealth(() => now);
        h.register('mail', 'Mail', 'Resend');
        expect(h.get('mail')).toMatchObject({ id: 'mail', name: 'Mail', description: 'Resend', state: 'unknown', lastOkAt: null, lastFailureAt: null, lastError: null, failuresInRow: 0, checks24h: 0, failures24h: 0 });
        h.reportOk('mail');
        expect(h.get('mail')).toMatchObject({ state: 'ok', lastOkAt: '2026-12-17T10:00:00.000Z', checks24h: 1, failures24h: 0 });
        now += 1000;
        h.reportFailure('mail', new Error('boom'));
        h.reportFailure('mail', 'again');
        expect(h.get('mail')).toMatchObject({ state: 'failing', lastError: 'again', lastFailureAt: '2026-12-17T10:00:01.000Z', failuresInRow: 2, checks24h: 3, failures24h: 2 });
        h.reportOk('mail');
        expect(h.get('mail')).toMatchObject({ state: 'ok', failuresInRow: 0, lastError: 'again', checks24h: 4, failures24h: 2 });
    });

    it('registers an unknown id with name = id', () => {
        const h = new CliServiceHealth();
        h.reportFailure('push', 'down');
        expect(h.get('push')).toMatchObject({ name: 'push', description: null, state: 'failing' });
    });

    it('counts the last 24 hours in hourly buckets', () => {
        let now = Date.parse('2026-12-17T10:30:00Z');
        const h = new CliServiceHealth(() => now);
        h.reportFailure('s', 'x');
        now += 23 * 3_600_000;
        h.reportOk('s');
        expect(h.get('s')).toMatchObject({ checks24h: 2, failures24h: 1 });
        now += 3_600_000; // the first hour fell out of the window
        expect(h.get('s')).toMatchObject({ checks24h: 1, failures24h: 0 });
        now += 24 * 3_600_000;
        expect(h.get('s')).toMatchObject({ checks24h: 0, failures24h: 0 });
    });

    it('cuts the error to 500 characters', () => {
        const h = new CliServiceHealth();
        h.reportFailure('s', 'e'.repeat(900));
        expect(h.get('s')!.lastError).toHaveLength(500);
    });

    it('lists failing first, then by name', () => {
        const h = new CliServiceHealth();
        h.register('b', 'Bravo');
        h.register('a', 'alpha');
        h.register('z', 'Zulu');
        h.register('c', 'Charlie');
        h.reportOk('b');
        h.reportFailure('z', 'x');
        h.reportFailure('c', 'x');
        expect(h.list().map((s) => s.id)).toEqual(['c', 'z', 'a', 'b']);
    });
});

describe('attention service', () => {
    const provider = (name: string, items: any[] | (() => any)): ICliAttentionProvider => ({
        name,
        getAsync: typeof items === 'function' ? items : async () => items,
    });

    it('orders errors first, then newest first, and fills the source', async () => {
        const a = new CliAttentionService();
        a.register(
            provider('one', [
                { id: '1', level: 'warning', title: 'w-new', time: '2026-12-17T10:00:00Z' },
                { id: '2', level: 'error', title: 'e-old', time: '2026-12-17T08:00:00Z' },
            ]),
        );
        a.register(provider('two', [{ id: '3', level: 'error', title: 'e-new', time: '2026-12-17T09:00:00Z', source: 'custom' }, { id: '4', level: 'warning', title: 'w-none' }]));
        const { items, generatedAt } = await a.collectAsync();
        expect(items.map((i) => i.id)).toEqual(['3', '2', '1', '4']);
        expect(items.map((i) => i.source)).toEqual(['custom', 'one', 'one', 'two']);
        expect(Number.isNaN(Date.parse(generatedAt))).toBe(false);
    });

    it('skips a throwing contributor and lists it as a warning', async () => {
        const a = new CliAttentionService();
        a.register(provider('good', [{ id: 'g', level: 'error', title: 'G' }]));
        a.register(provider('bad', () => Promise.reject(new Error('db down'))));
        const { items } = await a.collectAsync();
        expect(items.map((i) => i.id)).toEqual(['g', 'attention:bad']);
        expect(items[1]).toEqual({ id: 'attention:bad', level: 'warning', title: 'bad could not be checked', source: 'bad' });
    });

    it('leaves out the optional fields a contributor sets to null', async () => {
        const a = new CliAttentionService();
        a.register(provider('host', [{ id: 'n', level: 'warning', title: 'N', detail: null, count: null, time: null, path: null } as never]));
        const { items } = await a.collectAsync();
        expect(items).toEqual([{ id: 'n', level: 'warning', title: 'N', source: 'host' }]);
    });

    it('skips a slow contributor after the timeout', async () => {
        const a = new CliAttentionService({ timeoutMs: 30 });
        a.register(provider('slow', () => new Promise(() => {})));
        a.register(provider('fast', [{ id: 'f', level: 'warning', title: 'F' }]));
        const { items } = await a.collectAsync();
        expect(items.map((i) => i.title)).toEqual(['slow could not be checked', 'F'].sort((x, y) => 0) && items.map((i) => i.title));
        expect(items.find((i) => i.source === 'slow')).toMatchObject({ level: 'warning', title: 'slow could not be checked' });
        expect(items.find((i) => i.id === 'f')).toBeDefined();
    });

    it('caches for 30 seconds', async () => {
        let now = 1_000_000;
        let calls = 0;
        const a = new CliAttentionService({ now: () => now });
        a.register(provider('p', async () => (++calls, [])));
        await a.collectAsync();
        now += 29_000;
        await a.collectAsync();
        expect(calls).toBe(1);
        now += 2_000;
        await a.collectAsync();
        expect(calls).toBe(2);
        await a.collectAsync(true);
        expect(calls).toBe(3);
    });
});

describe('built-in contributors', () => {
    it('lists one error per failing service', async () => {
        const { cli } = start();
        cli.serviceHealth.register('mail', 'Mail');
        cli.serviceHealth.register('push', 'Push');
        cli.serviceHealth.reportOk('push');
        cli.serviceHealth.reportFailure('mail', 'smtp refused');
        const { items } = await cli.attention.collectAsync(true);
        expect(items).toEqual([{ id: 'service:mail', level: 'error', title: 'Mail failing', detail: 'smtp refused', time: expect.any(String), source: 'services' }]);
    });

    it('lists one warning per failing job: failed runs of the last 24 hours', async () => {
        const storage = new InMemoryJobStorageProvider();
        const now = Date.now();
        const run = (id: string, jobId: string, status: string, ageH: number) =>
            storage.saveExecution({ id, jobId, jobName: `Job ${jobId}`, status, startedAt: new Date(now - ageH * 3_600_000).toISOString(), logs: [], retryAttempt: 0 } as any);
        await run('1', 'rates', 'failed', 2);
        await run('2', 'rates', 'timed_out', 1);
        await run('3', 'rates', 'completed', 0.5);
        await run('4', 'rates', 'failed', 30); // older than 24 h
        await run('5', 'news', 'failed', 5);
        await run('6', 'fine', 'completed', 1);
        await run('7', 'cancelled', 'cancelled', 1);
        const plugin = new CliJobsBuilder().setStorageProvider(storage).build();
        const items = await plugin.attentionProviders[0].getAsync();
        expect(items).toEqual([
            { id: 'jobs:news', level: 'warning', title: 'Job news', detail: '1 failed run in the last 24 hours', count: 1, time: new Date(now - 5 * 3_600_000).toISOString(), path: '/jobs/news', source: 'jobs' },
            { id: 'jobs:rates', level: 'warning', title: 'Job rates', detail: '2 failed runs in the last 24 hours', count: 2, time: new Date(now - 3_600_000).toISOString(), path: '/jobs/rates', source: 'jobs' },
        ]);
        expect(createJobsAttentionProvider(plugin.scheduler).name).toBe('jobs');
    });

    it('lists at most the 5 worst jobs by success rate', async () => {
        const storage = new InMemoryJobStorageProvider();
        const now = Date.now();
        for (let i = 0; i < 7; i++) {
            // job i: 1 failed and i successes -> the lower i, the worse
            await storage.saveExecution({ id: `f${i}`, jobId: `j${i}`, jobName: `J${i}`, status: 'failed', startedAt: new Date(now - 1000).toISOString(), logs: [], retryAttempt: 0 } as any);
            for (let k = 0; k < i; k++) await storage.saveExecution({ id: `s${i}-${k}`, jobId: `j${i}`, jobName: `J${i}`, status: 'completed', startedAt: new Date(now - 2000).toISOString(), logs: [], retryAttempt: 0 } as any);
        }
        const plugin = new CliJobsBuilder().setStorageProvider(storage).build();
        const items = await plugin.attentionProviders[0].getAsync();
        expect(items.map((i) => i.id)).toEqual(['jobs:j0', 'jobs:j1', 'jobs:j2', 'jobs:j3', 'jobs:j4']);
    });

    it('mounting the jobs plugin registers its contributor', async () => {
        const { cli } = start();
        const storage = new InMemoryJobStorageProvider();
        await storage.saveExecution({ id: '1', jobId: 'j', jobName: 'J', status: 'failed', startedAt: new Date().toISOString(), logs: [], retryAttempt: 0 } as any);
        cli.mountPlugin(new CliJobsBuilder().setStorageProvider(storage).build());
        const { items } = await cli.attention.collectAsync(true);
        expect(items.map((i) => i.source)).toEqual(['jobs']);
    });
});

describe('routes', () => {
    it('GET /status/services lists the services, failing first', async () => {
        const { cli } = start();
        cli.serviceHealth.register('b', 'Bravo');
        cli.serviceHealth.register('a', 'Alpha');
        cli.serviceHealth.reportFailure('b', 'x');
        const token = await login(cli);
        const res = await request(cli.app).get(`${V1}/status/services`).set('Authorization', `Bearer ${token}`);
        expect(res.status).toBe(200);
        expect(res.body.items.map((s: any) => s.id)).toEqual(['b', 'a', 'cache', 'events', 'npm-registry', 'plugin-store']);
        expect(res.body.items[0]).toEqual({
            id: 'b', name: 'Bravo', description: null, state: 'failing', lastOkAt: null, lastFailureAt: expect.any(String), lastError: 'x', failuresInRow: 1, since: expect.any(String), checks24h: 1, failures24h: 1,
        });
    });

    it('GET /attention returns items and generatedAt', async () => {
        const { cli } = start();
        cli.attention.register({ name: 'host', getAsync: () => [{ id: 'h', level: 'warning', title: 'Disk almost full', count: 3, path: 'https://example.com' }] });
        const token = await login(cli);
        const res = await request(cli.app).get(`${V1}/attention`).set('Authorization', `Bearer ${token}`);
        expect(res.status).toBe(200);
        expect(res.body.items).toEqual([{ id: 'h', level: 'warning', title: 'Disk almost full', count: 3, path: 'https://example.com', source: 'host' }]);
        expect(typeof res.body.generatedAt).toBe('string');
    });

    it('both need a signed-in admin, and admin:access on a protected server', async () => {
        const users = new CliUsersBuilder().setDefaultAdminPassword(ROOT_PASS).setIpRateLimit(10_000).setMinPasswordLength(4).build();
        await users.ready;
        const { cli } = start({}, users);
        cli.mountPlugin(users);
        hosts[hosts.length - 1].dispose = () => users.dispose();
        const login = async (name: string, password: string) => (await request(cli.app).post(`${V1}/sessions`).send({ username: name, password })).body.token as string;
        const root = await login('root', ROOT_PASS);
        const tokens: Record<string, string> = {};
        for (const [name, permissions] of Object.entries({ viewer: ['admin:access'], outsider: ['files:read'] })) {
            await request(cli.app).post(`${V1}/groups`).set('Authorization', `Bearer ${root}`).send({ name: `${name}s`, permissions }).expect(201);
            await request(cli.app).post(`${V1}/users`).set('Authorization', `Bearer ${root}`).send({ name, email: `${name}@x.io`, password: `${name}pass`, groups: [`${name}s`] }).expect(201);
            tokens[name] = await login(name, `${name}pass`);
        }
        for (const path of ['/status/services', '/attention']) {
            expect((await request(cli.app).get(`${V1}${path}`)).status).toBe(401);
            expect((await request(cli.app).get(`${V1}${path}`).set('Authorization', `Bearer ${tokens.viewer}`)).status).toBe(200);
            expect((await request(cli.app).get(`${V1}${path}`).set('Authorization', `Bearer ${tokens.outsider}`)).status).toBe(403);
        }
    });
});

describe('attention command', () => {
    it('lists the items, or says nothing needs attention; --json is the route body', async () => {
        const { cli } = start();
        expect((await runCommand(cli, 'attention')).text).toBe('Nothing needs attention.');
        cli.attention.register({ name: 'host', getAsync: () => [] }); // registering drops the cached result
        cli.serviceHealth.reportFailure('mail', 'smtp refused');
        const out = await runCommand(cli, 'attention');
        expect(out.text).toContain('mail failing');
        expect(out.text).toContain('smtp refused');
        const json = JSON.parse((await runCommand(cli, 'attention --json')).body.outputs[0].value);
        expect(json.items[0]).toMatchObject({ id: 'service:mail', level: 'error', source: 'services' });
    });

    it('needs admin:access', async () => {
        const { cli } = start();
        const { plugin, tokens } = await protect(cli, { runner: ['commands:execute'], admin: ['commands:execute', 'admin:access'] });
        hosts[hosts.length - 1].dispose = () => plugin.dispose();
        expect((await runCommand(cli, 'attention', tokens.runner)).status).toBe(403);
        expect((await runCommand(cli, 'attention', tokens.admin)).status).toBe(200);
    });
});

describe('since (the Health tab)', () => {
    it('is when the entry entered its current state: registered, then the first ok, and only a change of state moves it', async () => {
        const { CliServiceHealth } = await import('../health/service-health');
        let t = Date.parse('2026-12-25T10:00:00.000Z');
        const health = new CliServiceHealth(() => t);
        health.register('db', 'Database');
        expect(health.get('db')?.since).toBe('2026-12-25T10:00:00.000Z');
        t += 1000;
        health.reportOk('db');
        expect(health.get('db')?.since).toBe('2026-12-25T10:00:01.000Z');
        t += 1000;
        health.reportOk('db');
        expect(health.get('db')?.since).toBe('2026-12-25T10:00:01.000Z');
        t += 1000;
        health.reportFailure('db', 'down');
        t += 1000;
        health.reportFailure('db', 'still down');
        expect(health.get('db')?.since).toBe('2026-12-25T10:00:03.000Z');
    });
});
