/** The step result cache in a real run (contract 35.6): hit, miss, key from the run, invalidation on publish/disable/delete, debug run, cache.invalidate. */
import http from 'http';
import { AddressInfo } from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { guardedFetch, type GuardedFetchFn } from '@qodalis/cli-server-abstractions';
import { createCliServer } from '../create-cli-server';
import { CliFlowsBuilder } from '../../plugins/flows/index';
import { SYSTEM_CALLER } from '../../plugins/flows/service';
import { V1, runCommand } from './command-test-helpers';

const closers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
    for (const c of closers.splice(0).reverse()) await c();
});

async function rig(options: { cacheNamespaces?: string[] } = {}) {
    let calls = 0;
    const server = http.createServer((req, res) => {
        calls++;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ path: req.url, n: calls }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    closers.push(() => void server.close());
    const port = (server.address() as AddressInfo).port;
    const local: GuardedFetchFn = (url, o) => guardedFetch(url, { ...o, allowPrivate: true });
    const cli = createCliServer({ allowAnonymousAdmin: true });
    const flows = new CliFlowsBuilder().useMemory().setConsoleDir(false).setHttpClient(local).setSettings(() => ({ cacheNamespaces: options.cacheNamespaces ?? [] })).build();
    cli.mountPlugin(flows);
    closers.push(async () => {
        await flows.dispose();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
    const definition = (extra: Record<string, unknown> = {}) => ({
        schema: 1,
        permissions: ['http:request'],
        nodes: [
            { id: 'trigger', type: 'trigger.manual', config: {} },
            { id: 'get', type: 'action.http', config: { url: `http://127.0.0.1:${port}/rate/{{ trigger.input.code }}`, cache: { key: '{{ trigger.input.code }}', ttlSeconds: 60 }, ...extra } },
            { id: 'done', type: 'control.end', config: { output: '{{ steps.get.output }}' } },
        ],
        edges: [
            { id: 'e1', from: 'trigger', to: 'get', port: 'out' },
            { id: 'e2', from: 'get', to: 'done', port: 'out' },
        ],
    });
    const api = (method: 'get' | 'post' | 'put' | 'delete', path: string, body?: object) => {
        const r = request(cli.app)[method](`${V1}/flows${path}`);
        return body ? r.send(body) : r;
    };
    const finished = async (runId: string) => {
        for (let i = 0; i < 200; i++) {
            const run = (await api('get', `/runs/${runId}`)).body;
            if (['completed', 'failed', 'cancelled', 'timed_out'].includes(run.status)) return run;
            await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error('the run did not finish');
    };
    const run = async (code: string, extra: object = {}) => finished((await api('post', '/rates/run', { input: { code }, ...extra })).body.runId ?? '');
    return { cli, flows, api, definition, run, calls: () => calls, finished };
}

describe('the cache option of action.http in runs', () => {
    it('the second run with the same key does not call; another key does; the output says cached: true', async () => {
        const t = await rig();
        await t.api('post', '', { name: 'rates', definition: t.definition() });
        await t.api('post', '/rates/publish', {});
        const first = await t.run('EUR');
        expect(first.status).toBe('completed');
        expect(first.output.body).toMatchObject({ n: 1 });
        expect(first.output.cached).toBeUndefined();
        const second = await t.run('EUR');
        expect(second.output).toMatchObject({ body: { n: 1 }, cached: true });
        expect(t.calls()).toBe(1);
        expect((await t.run('SEK')).output.body).toMatchObject({ n: 2 });
        expect(t.calls()).toBe(2);
        // listed on the cache API under the namespace flows.steps, never with its value for a reader
        const stats = (await request(t.cli.app).get(`${V1}/cache/stats`)).body;
        expect(stats.namespaces.find((n: { name: string }) => n.name === 'flows.steps')).toMatchObject({ entries: 2 });
    });

    it('publishing again, disabling and deleting the flow drop its entries', async () => {
        const t = await rig();
        await t.api('post', '', { name: 'rates', definition: t.definition() });
        await t.api('post', '/rates/publish', {});
        await t.run('EUR');
        const draft = (await t.api('get', '/rates')).body;
        await t.api('put', '/rates', { expectedRevision: draft.draftRevision, definition: t.definition({ headers: { 'x-v': '2' } }) });
        expect((await t.api('post', '/rates/publish', {})).status).toBeLessThan(300);
        expect((await t.run('EUR')).output.cached).toBeUndefined();
        expect(t.calls()).toBe(2);
        await t.api('post', '/rates/enable', {});
        await t.api('post', '/rates/disable', {});
        expect((await t.run('EUR')).output.cached).toBeUndefined();
        expect(t.calls()).toBe(3);
        await t.api('delete', '/rates');
        const entries = (await request(t.cli.app).get(`${V1}/cache/keys?namespace=flows.steps`)).body;
        expect(entries.total).toBe(0);
    });

    it('a debug run reads from the cache (the trace says "from cache") and never stores', async () => {
        const t = await rig();
        await t.api('post', '', { name: 'rates', definition: t.definition() });
        await t.api('post', '/rates/publish', {});
        const debugRun = await t.run('EUR', { debug: true });
        expect(debugRun.status).toBe('completed');
        expect(t.calls()).toBe(1);
        // nothing was stored by the debug run
        expect((await t.run('EUR')).output.cached).toBeUndefined();
        expect(t.calls()).toBe(2);
        const hit = await t.finished((await t.api('post', '/rates/run', { input: { code: 'EUR' }, debug: true })).body.runId);
        const trace = JSON.stringify((await t.api('get', `/runs/${hit.id}/steps`)).body);
        expect(trace).toContain('from cache');
        expect(t.calls()).toBe(2);
    });

    it('a result that fails is not stored', async () => {
        const t = await rig();
        await t.api('post', '', { name: 'rates', definition: t.definition({ expectStatus: [404] }) });
        await t.api('post', '/rates/publish', {});
        expect((await t.run('EUR')).status).toBe('failed');
        expect((await t.run('EUR')).status).toBe('failed');
        expect(t.calls()).toBe(2);
    });
});

describe('the key of the step cache stays secret (contract 39)', () => {
    it('the keys list, the entry route, the command, the stats and the runs never show it; clearing everything is harmless', async () => {
        const t = await rig();
        await t.api('post', '', { name: 'rates', definition: t.definition() });
        await t.api('post', '/rates/publish', {});
        const first = await t.run('EUR');
        const secret = (await t.cli.cache.get<string>('flows.steps-key:key'))!;
        expect(Buffer.from(secret, 'base64').length).toBe(32);
        const listing = (await request(t.cli.app).get(`${V1}/cache/keys?namespace=flows.steps-key`).expect(200)).body;
        expect(listing.items).toHaveLength(1);
        expect(listing.items[0]).toMatchObject({ key: 'flows.steps-key:key', private: true });
        const entry = (await request(t.cli.app).get(`${V1}/cache/entry?key=${encodeURIComponent('flows.steps-key:key')}`).expect(200)).body;
        expect(entry).toMatchObject({ key: 'flows.steps-key:key', private: true, value: '' });
        const everything = [
            JSON.stringify(listing),
            JSON.stringify(entry),
            JSON.stringify((await request(t.cli.app).get(`${V1}/cache/stats`)).body),
            JSON.stringify((await request(t.cli.app).get(`${V1}/cache/keys?namespace=flows.steps`)).body),
            JSON.stringify(await runCommand(t.cli, 'cache get flows.steps-key:key')),
            JSON.stringify(first),
            JSON.stringify((await t.api('get', `/runs/${first.id}/steps`)).body),
            JSON.stringify((await t.api('get', '/rates')).body),
        ].join('\n');
        expect(everything).not.toContain(secret);
        expect(everything).not.toContain(encodeURIComponent(secret));
        // "Clear everything" removes the key entry with the results: the process keeps its copy, and the next run just calls and stores again
        expect((await request(t.cli.app).post(`${V1}/cache/clear`).send({ all: true }).expect(200)).body.deleted).toBeGreaterThanOrEqual(2);
        expect(await t.cli.cache.get('flows.steps-key:key')).toBeUndefined();
        expect((await t.run('EUR')).output.cached).toBeUndefined();
        expect((await t.run('EUR')).output.cached).toBe(true);
        expect(t.calls()).toBe(2);
    });

    it('the server announces a lost key and the flows plugin drops its copy: a cache:invalidated for the namespace reaches it through the bus', async () => {
        const t = await rig();
        await t.api('post', '', { name: 'rates', definition: t.definition() });
        await t.api('post', '/rates/publish', {});
        await t.run('EUR');
        const before = (await t.cli.cache.get<string>('flows.steps-key:key'))!;
        await t.cli.cache.deleteByPrefix('flows.steps-key:');
        await t.cli.eventBus.publish('cache:invalidated', { origin: 'another-copy', namespace: 'flows.steps-key', all: true });
        for (let i = 0; i < 100 && !(await t.cli.cache.get('flows.steps-key:key')); i++) {
            await t.run('EUR');
            await new Promise((r) => setTimeout(r, 10));
        }
        const after = await t.cli.cache.get<string>('flows.steps-key:key');
        expect(after).toBeTruthy();
        expect(after).not.toBe(before);
        // the first run after the loss called again: the old result is never hit
        expect(t.calls()).toBe(2);
    });
});

describe('the cache.invalidate step in a run', () => {
    const invalidateFlow = (config: Record<string, unknown>, permissions = ['flows:cache']) => ({
        schema: 1,
        permissions,
        nodes: [
            { id: 'trigger', type: 'trigger.manual', config: {} },
            { id: 'drop', type: 'cache.invalidate', config },
            { id: 'done', type: 'control.end', config: { output: '{{ steps.drop.output }}' } },
        ],
        edges: [
            { id: 'e1', from: 'trigger', to: 'drop', port: 'out' },
            { id: 'e2', from: 'drop', to: 'done', port: 'out' },
        ],
    });

    it('deletes entries by tag in flows.steps and in a namespace of the option; refuses another at publish', async () => {
        const t = await rig({ cacheNamespaces: ['content'] });
        await t.cli.cache.namespace('content').set('a', 1, { tags: ['articles'] });
        await t.cli.cache.namespace('content').set('b', 2);
        expect((await t.api('post', '', { name: 'drop', definition: invalidateFlow({ namespace: 'content', tags: ['articles'] }) })).status).toBe(201);
        expect((await t.api('post', '/drop/publish', {})).status).toBeLessThan(300);
        const run = await t.finished((await t.api('post', '/drop/run', {})).body.runId);
        expect(run).toMatchObject({ status: 'completed', output: { namespace: 'content', deleted: 1 } });
        expect(await t.cli.cache.namespace('content').get('a')).toBeUndefined();
        expect(await t.cli.cache.namespace('content').get('b')).toBe(2);
        const refused = await t.api('post', '', { name: 'bad', definition: invalidateFlow({ namespace: 'users', tags: ['x'] }) });
        expect([201, 400]).toContain(refused.status);
        const issues = (await t.api('post', '/bad/validate', {})).body;
        expect(JSON.stringify(issues)).toContain('namespace');
    });

    it('needs flows:cache granted by the flow and is in the permission catalog; the option is a setting of the plugin', async () => {
        const t = await rig();
        await t.api('post', '', { name: 'drop', definition: invalidateFlow({ namespace: 'flows.steps', tags: ['flow:x'] }, []) });
        const published = await t.api('post', '/drop/publish', {});
        expect(published.status).toBe(400);
        expect(JSON.stringify(published.body)).toContain('flows:cache');
        const { FLOWS_PERMISSION_ENTRIES } = await import('../../plugins/flows/controller');
        expect(FLOWS_PERMISSION_ENTRIES.find((p) => p.name === 'flows:cache')).toMatchObject({ group: 'Flows' });
        const { settings } = await import('../../plugins/flows/plugin');
        expect(settings.find((s) => s.key === 'cacheNamespaces')).toMatchObject({ type: 'string[]', default: [] });
        void SYSTEM_CALLER;
    });
});
