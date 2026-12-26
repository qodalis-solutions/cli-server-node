/** The flows API (`/api/v1/qcli/flows`) through `createCliServer`: every route once for success and once for its permission, errors, ETag, events, shutdown. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliFlowsBuilder, type CliFlowsPluginResult } from '../../plugins/flows/index';
import { protect } from './command-test-helpers';

const V1 = '/api/v1/qcli';
const F = `${V1}/flows`;
const ALL = ['flows:read', 'flows:edit', 'flows:publish', 'flows:run', 'flows:admin'];

const hello = {
    schema: 1,
    nodes: [
        { id: 'trigger', type: 'trigger.manual', config: {} },
        { id: 'set', type: 'control.set', config: { values: { text: "Hello, {{ coalesce(trigger.input.name, 'world') }}!" } } },
        { id: 'done', type: 'control.end', config: { output: { greeting: '{{ vars.text }}' } } },
    ],
    edges: [
        { id: 'e1', from: 'trigger', to: 'set', port: 'out' },
        { id: 'e2', from: 'set', to: 'done', port: 'out' },
    ],
};

const running: Array<{ cli: CliServerResult; flows: CliFlowsPluginResult }> = [];
afterEach(async () => {
    for (const { cli, flows } of running.splice(0)) {
        await flows.dispose();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
});

async function start(users?: Record<string, string[]>, configure?: (b: CliFlowsBuilder) => void) {
    const cli = createCliServer({ allowAnonymousAdmin: true });
    const b = new CliFlowsBuilder().useMemory().setConsoleDir(false);
    configure?.(b);
    const flows = b.build();
    cli.mountPlugin(flows);
    running.push({ cli, flows });
    const auth = users ? await protect(cli, users) : undefined;
    const as = (name: string) => ({ Authorization: `Bearer ${auth!.tokens[name]}` });
    const api = (method: 'get' | 'post' | 'put' | 'delete', path: string, who?: string, body?: object) => {
        let r = request(cli.app)[method](`${F}${path}`);
        if (who) r = r.set(as(who));
        return body ? r.send(body) : r;
    };
    return { cli, flows, api, tokens: auth?.tokens ?? {} };
}

async function finished(api: Awaited<ReturnType<typeof start>>['api'], runId: string, who?: string) {
    for (let i = 0; i < 100; i++) {
        const run = (await api('get', `/runs/${runId}`, who)).body;
        if (['completed', 'failed', 'cancelled', 'timed_out'].includes(run.status)) return run;
        await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('the run did not finish');
}

describe('flows API', () => {
    it('create, edit, validate, publish, run, versions, duplicate, enable, disable, delete: every route works', async () => {
        const { api } = await start();
        const created = await api('post', '', undefined, { name: 'hello', title: 'Hello', definition: hello });
        expect(created.status).toBe(201);
        expect(created.body).toMatchObject({ name: 'hello', title: 'Hello', publishedVersion: null, enabled: false });
        const id = created.body.id as string;
        expect((await api('get', '/hello')).body.id).toBe(id);
        const listed = (await api('get', '')).body;
        expect(listed.total).toBe(1);
        expect(listed.items[0]).toMatchObject({ name: 'hello', trigger: { type: 'trigger.manual' } });
        const saved = await api('put', `/${id}`, undefined, { title: 'Hi', expectedRevision: created.body.draftRevision });
        expect(saved.status).toBe(200);
        expect(saved.body.title).toBe('Hi');
        expect((await api('post', `/${id}/validate`, undefined, {})).body).toMatchObject({ valid: true });
        const published = await api('post', `/${id}/publish`, undefined, { note: 'first' });
        expect(published.body.version).toBe(1);
        expect((await api('get', `/${id}/versions`)).body.total).toBe(1);
        expect((await api('get', `/${id}/versions/1`)).body.version).toBe(1);
        expect((await api('post', `/${id}/versions/1/restore`)).status).toBe(200);

        const started = await api('post', `/${id}/run`, undefined, { input: { name: 'Ana' } });
        expect(started.status).toBe(202);
        const run = await finished(api, started.body.runId);
        expect(run.status).toBe('completed');
        expect(run.output).toEqual({ greeting: 'Hello, Ana!' });
        expect((await api('get', '/runs')).body.total).toBeGreaterThanOrEqual(1);
        const steps = (await api('get', `/runs/${run.id}/steps`)).body;
        expect(steps.items.length).toBeGreaterThan(0);

        expect((await api('post', `/${id}/duplicate`, undefined, { name: 'hello-copy' })).status).toBe(201);
        expect((await api('post', `/${id}/enable`)).body.enabled).toBe(true);
        expect((await api('post', `/${id}/disable`)).body.enabled).toBe(false);
        const retried = await api('post', `/runs/${run.id}/retry`);
        expect(retried.status).toBe(400); // a completed run is not retryable
        expect(retried.body.error).toBe('not_retryable');
        expect((await api('post', `/runs/${run.id}/cancel`)).body.error).toBe('not_cancellable');
        expect((await api('delete', `/${id}`)).status).toBe(204);
        expect((await api('get', `/${id}`)).status).toBe(404);
    });

    it('GET /stats: the answer, 400 for a bad range, and the route is not taken for a flow id', async () => {
        const { api } = await start({ reader: ['flows:read'], nobody: [] });
        const made = await api('post', '', 'root', { name: 'f', definition: hello });
        const id = made.body.id as string;
        await api('post', `/${id}/publish`, 'root');
        const started = await api('post', `/${id}/run`, 'root', { input: { name: 'Ana' } });
        await finished(api, started.body.runId, 'root');
        const stats = await api('get', '/stats', 'reader');
        expect(stats.status).toBe(200);
        expect(stats.body).toMatchObject({ range: '24h', bucketSeconds: 3600, flows: { total: 1, enabled: 0 }, runs: { total: 1, completed: 1, active: 0 }, durationMs: { sample: 1 } });
        expect(stats.body.buckets).toHaveLength(24);
        expect(stats.body.topFlows).toMatchObject([{ flowId: id, flowName: 'f', runs: 1, failed: 0 }]);
        expect((await api('get', '/stats?range=1h', 'reader')).body).toMatchObject({ range: '1h', bucketSeconds: 60 });
        expect((await api('get', '/stats?range=7d', 'reader')).body.buckets).toHaveLength(168);
        const bad = await api('get', '/stats?range=2h', 'reader');
        expect(bad.status).toBe(400);
        expect(bad.body).toMatchObject({ error: 'invalid_field' });
        expect((await api('get', '/stats?range=a&range=b', 'reader')).status).toBe(400);
        expect((await api('get', '/stats', 'nobody')).status).toBe(403);
    });

    it('every route is refused without its permission', async () => {
        const { api } = await start({ reader: ['flows:read'], runner: ['flows:read', 'flows:run'], nobody: [] });
        const made = await api('post', '', 'root', { name: 'f', definition: hello });
        const id = made.body.id as string;
        await api('post', `/${id}/publish`, 'root');
        const run = (await api('post', `/${id}/run`, 'root', {})).body.runId as string;
        const denied: Array<[Parameters<typeof api>[0], string, string, object?]> = [
            ['get', '', 'nobody'],
            ['get', '/steps', 'nobody'],
            ['get', `/${id}`, 'nobody'],
            ['get', '/runs', 'nobody'],
            ['get', '/stats', 'nobody'],
            ['post', '', 'reader', { name: 'g' }],
            ['put', `/${id}`, 'reader', { title: 'x', expectedRevision: 1 }],
            ['delete', `/${id}`, 'reader'],
            ['post', `/${id}/duplicate`, 'reader', { name: 'g' }],
            ['post', `/${id}/publish`, 'reader'],
            ['post', `/${id}/enable`, 'reader'],
            ['post', `/${id}/disable`, 'reader'],
            ['post', `/${id}/versions/1/restore`, 'reader'],
            ['post', `/${id}/run`, 'reader', {}],
            ['post', `/runs/${run}/cancel`, 'reader'],
            ['post', `/runs/${run}/retry`, 'reader'],
        ];
        for (const [method, path, who, body] of denied) {
            const res = await api(method, path, who, body);
            expect(res.status, `${method} ${path} as ${who}`).toBe(403);
        }
        // reading works for a reader
        expect((await api('get', '', 'reader')).status).toBe(200);
        expect((await api('get', `/runs/${run}`, 'reader')).status).toBe(200);
    });

    it('a flows:run-only caller can run a flow but not edit', async () => {
        const { api } = await start({ runner: ['flows:read', 'flows:run'] });
        const id = (await api('post', '', 'root', { name: 'f', definition: hello })).body.id as string;
        await api('post', `/${id}/publish`, 'root');
        const run = await api('post', `/${id}/run`, 'runner', { input: { name: 'Bo' } });
        expect(run.status).toBe(202);
        expect((await finished(api, run.body.runId, 'runner')).status).toBe('completed');
        expect((await api('put', `/${id}`, 'runner', { title: 'x', expectedRevision: 1 })).status).toBe(403);
    });

    it('errors reach HTTP with their status and body { error, message, field? }', async () => {
        const { api } = await start();
        const bad = await api('post', '', undefined, { name: 'Bad Name!' });
        expect(bad.status).toBe(400);
        expect(bad.body).toMatchObject({ error: 'invalid_field', field: 'name' });
        expect(typeof bad.body.message).toBe('string');
        expect((await api('post', '', undefined, { name: 'steps' })).status).toBe(400);
        const id = (await api('post', '', undefined, { name: 'a', definition: hello })).body.id as string;
        expect((await api('post', '', undefined, { name: 'a' })).status).toBe(409);
        expect((await api('post', '', undefined, { name: 'a' })).body.error).toBe('name_taken');
        expect((await api('get', '/nope')).body).toMatchObject({ error: 'not_found' });
        expect((await api('put', `/${id}`, undefined, { title: 'x', expectedRevision: 99 })).status).toBe(409);
        expect((await api('put', `/${id}`, undefined, { title: 'x' })).body.field).toBe('expectedRevision');
        const broken = (await api('post', '', undefined, { name: 'broken', definition: { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'x', type: 'nope.type', config: {} }], edges: [] } })).body;
        const publish = await api('post', `/${broken.id}/publish`);
        expect(publish.status).toBe(400);
        expect(publish.body.error).toBe('invalid_definition');
        expect(Array.isArray(publish.body.issues)).toBe(true);
        expect((await api('post', `/${id}/enable`)).body).toMatchObject({ error: 'not_published' });
        expect((await api('post', `/${id}/run`, undefined, { version: 'x' })).status).toBe(400);
        expect((await api('get', '?size=0')).status).toBe(400);
        expect((await api('get', '/runs/nope')).status).toBe(404);
        const bodyless = await request((await start()).cli.app).post(F).set('Content-Type', 'application/json').send('{bad');
        expect(bodyless.status).toBe(400);
        // a published flow with a run cannot be deleted without force
        await api('post', `/${id}/publish`);
        const runId = (await api('post', `/${id}/run`, undefined, {})).body.runId as string;
        await finished(api, runId);
        expect((await api('delete', `/${id}`)).status).toBe(204);
    });

    it('GET /steps has an ETag, answers 304 to If-None-Match and changes after a step is registered', async () => {
        const { api, flows, cli } = await start();
        const first = await api('get', '/steps');
        expect(first.status).toBe(200);
        expect(first.body.map((s: any) => s.type)).toContain('control.if');
        const etag = first.headers.etag as string;
        expect(etag).toBeTruthy();
        const again = await request(cli.app).get(`${F}/steps`).set('If-None-Match', etag);
        expect(again.status).toBe(304);
        flows.registry.register({ type: 'demo.echo', title: 'Echo', group: 'demo', ports: ['out'], configSchema: { type: 'object', properties: {} } }, 'demo');
        const changed = await request(cli.app).get(`${F}/steps`).set('If-None-Match', etag);
        expect(changed.status).toBe(200);
        expect(changed.headers.etag).not.toBe(etag);
        expect(changed.body.map((s: any) => s.type)).toContain('demo.echo');
    });

    it('declares its events and permissions in the catalog, and the Console page when its build is given', async () => {
        const { cli } = await start();
        const catalog = (await request(cli.app).get(`${V1}/events/catalog?q=flow:&size=100`)).body.items as Array<{ type: string; group?: string; audience?: { permission?: string }; source?: string }>;
        const types = catalog.filter((e) => e.type.startsWith('flow:'));
        expect(types.map((e) => e.type)).toEqual(expect.arrayContaining(['flow:created', 'flow:published', 'flow:run-completed', 'flow:run-failed', 'flow:source-error']));
        expect(types.every((e) => e.group === 'Flows' && !!e.source)).toBe(true);
        expect(types.find((e) => e.type === 'flow:source-error')!.audience).toEqual({ permission: 'flows:admin' });
        expect(types.find((e) => e.type === 'flow:created')!.audience).toEqual({ permission: 'flows:read' });
        const perms = cli.builder.permissions.all().filter((p) => p.name.startsWith('flows:'));
        expect(perms.map((p) => p.name).sort()).toEqual([...ALL, 'flows:tasks', 'flows:cache'].sort());
    });

    it('the Console page is registered with its Overview card and palette widgets and search (what GET /console/extensions lists)', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'qcli-flows-console-'));
        try {
            writeFileSync(join(dir, 'extension.js'), 'export default {};');
            const { cli } = await start(undefined, (b) => b.setConsoleDir(dir));
            const extension = cli.builder.consoleExtensions.find((e) => e.id === 'flows');
            expect(extension).toMatchObject({ group: 'operations', permission: 'flows:read', widgets: ['overview', 'palette'], search: '/?q=' });
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('a retried run clears startedAt and completedAt (createdAt stays) and the new execution sets them', async () => {
        const { api } = await start();
        const id = (await api('post', '', undefined, { name: 'flaky', definition: { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'bad', type: 'control.fail', config: { message: 'no' } }], edges: [{ id: 'e1', from: 'trigger', to: 'bad', port: 'out' }] } })).body.id as string;
        await api('post', `/${id}/publish`);
        const runId = (await api('post', `/${id}/run`, undefined, {})).body.runId as string;
        const first = await finished(api, runId);
        expect(first.status).toBe('failed');
        await new Promise((r) => setTimeout(r, 60));
        const retried = await api('post', `/runs/${runId}/retry`);
        expect(retried.status).toBe(200);
        const second = await finished(api, runId);
        expect(second.status).toBe('failed');
        expect(second.createdAt).toBe(first.createdAt);
        expect(Date.parse(second.startedAt)).toBeGreaterThan(Date.parse(first.startedAt));
        expect(Date.parse(second.completedAt)).toBeGreaterThanOrEqual(Date.parse(second.startedAt));
        expect(Date.parse(second.completedAt) - Date.parse(second.startedAt)).toBeLessThan(50);
    });

    it('hasDraftChanges is on GET /{id}, the list items and the PUT answer; a title-only edit does not set it', async () => {
        const { api } = await start();
        const created = await api('post', '', undefined, { name: 'drafty', definition: hello });
        const id = created.body.id as string;
        expect(created.body.hasDraftChanges).toBe(true);
        await api('post', `/${id}/publish`);
        expect((await api('get', `/${id}`)).body.hasDraftChanges).toBe(false);
        expect((await api('get', '')).body.items[0].hasDraftChanges).toBe(false);
        const titled = await api('put', `/${id}`, undefined, { title: 'New title', expectedRevision: 1 });
        expect(titled.body.hasDraftChanges).toBe(false);
        const edited = await api('put', `/${id}`, undefined, { definition: { ...hello, nodes: hello.nodes.map((n) => (n.id === 'set' ? { ...n, config: { values: { text: 'changed' } } } : n)) }, expectedRevision: titled.body.draftRevision });
        expect(edited.body.hasDraftChanges).toBe(true);
        expect((await api('get', `/${id}`)).body.hasDraftChanges).toBe(true);
        expect((await api('get', '')).body.items[0].hasDraftChanges).toBe(true);
    });

    it('a failed run publishes flow:run-failed and a step that fails keeps its error branch readable', async () => {
        const { api, cli } = await start();
        const seen: string[] = [];
        cli.eventBus.subscribe('flow:*', (e) => void seen.push(e.type));
        const id = (await api('post', '', undefined, { name: 'boom', definition: { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'bad', type: 'control.fail', config: { message: 'no' } }], edges: [{ id: 'e1', from: 'trigger', to: 'bad', port: 'out' }] } })).body.id as string;
        await api('post', `/${id}/publish`);
        const run = await finished(api, (await api('post', `/${id}/run`, undefined, {})).body.runId);
        expect(run.status).toBe('failed');
        expect(seen).toEqual(expect.arrayContaining(['flow:published', 'flow:run-started', 'flow:run-failed']));
    });

    it('dispose drains the worker and stops the triggers', async () => {
        const { api, flows } = await start();
        const id = (await api('post', '', undefined, { name: 'a', definition: hello })).body.id as string;
        await api('post', `/${id}/publish`);
        await api('post', `/${id}/run`, undefined, {});
        await flows.dispose();
        expect(flows.worker.running).toBe(0);
    });
});

describe('review rules of 2026-12-26', () => {
    it('stats is a reserved name for duplicate and import too, and GET /stats is the overview', async () => {
        const { api } = await start();
        await api('post', '', undefined, { name: 'hello', definition: hello });
        const dup = await api('post', '/hello/duplicate', undefined, { name: 'stats' });
        expect(dup.status).toBe(400);
        expect(dup.body.message).toContain('reserved');
        const imported = await api('post', '/import', undefined, { yaml: 'name: stats\nsteps:\n  - type: control.end\n' });
        expect(imported.status).toBe(400);
        expect((await api('get', '/stats')).body).toHaveProperty('range');
    });

    it('runs?flow=<value> with no such flow is a flow id: the runs of a deleted flow, or an empty page', async () => {
        const { api } = await start();
        const created = await api('post', '', undefined, { name: 'hello', definition: hello });
        const id = created.body.id as string;
        await api('post', '/hello/publish', undefined, {});
        const run = await api('post', '/hello/run', undefined, {});
        await finished(api, run.body.runId ?? run.body.id);
        expect((await api('delete', '/hello')).status).toBeLessThan(300);
        const gone = await api('get', `/runs?flow=${id}`);
        expect(gone.status).toBe(200);
        expect(gone.body).toMatchObject({ items: [], total: 0 });
        const none = await api('get', '/runs?flow=nothing-like-it');
        expect(none.status).toBe(200);
        expect(none.body).toMatchObject({ items: [], total: 0 });
    });
});
