/** Who reacts to events (contract 26): `GET /events/subscribers`, the registry, the `events subscribers` command and the shared vectors. */
import { describe, it, expect, afterEach, vi } from 'vitest';
import http from 'http';
import { readFileSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { WebSocket } from 'ws';
import { AddressInfo } from 'net';
import { EVENTS_SUBSCRIBERS_SERVICE, queryEventSubscribers, type CliEventSubscriberEntry, type CliEventSubscribersRegistrar } from '@qodalis/cli-server-abstractions';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliEventSubscribersRegistry } from '../events/cli-event-subscribers';
import { CliFlowsBuilder, SYSTEM_CALLER, type CliFlowsPluginResult } from '../../plugins/flows/index';
import { CliJobsBuilder, SYSTEM_JOBS_CALLER } from '../../plugins/jobs/index';
import { V1, protect, runCommand } from './command-test-helpers';

const E = `${V1}/events`;
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Item {
    kind: string;
    pattern: string;
    source: string;
    id?: string;
    title?: string;
    link?: string;
    group?: string;
    count?: number;
    system?: boolean;
    key?: string;
}
const list = async (cli: CliServerResult, query = '') => (await request(cli.app).get(`${E}/subscribers${query}`).expect(200)).body as { items: Item[]; total: number; incomplete?: boolean };
/** Without the server's own plumbing (`system`), which every server has. */
const own = (items: Item[]) => items.filter((i) => !i.system);
const registrar = (cli: CliServerResult, source: string) => cli.builder.pluginServices.get<CliEventSubscribersRegistry>(EVENTS_SUBSCRIBERS_SERVICE)!.forSource(source);

const open: Array<{ cli: CliServerResult; flows?: CliFlowsPluginResult }> = [];
afterEach(async () => {
    vi.useRealTimers();
    for (const { cli, flows } of open.splice(0)) {
        await flows?.dispose();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
});
function server(options: Parameters<typeof createCliServer>[0] = { allowAnonymousAdmin: true }) {
    const cli = createCliServer(options);
    open.push({ cli });
    return cli;
}

describe('the vectors shared with the Python and .NET servers', () => {
    const file = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-26-event-subscribers-vectors.json'), 'utf8')) as {
        entries: CliEventSubscriberEntry[];
        cases: Array<{ name: string; can: string[]; query: { type?: string; kind?: string; q?: string; page: number; size: number }; expected: { items: unknown[]; total: number } }>;
        dedupe: { entries: CliEventSubscriberEntry[]; cases: Array<{ name: string; can: string[]; query: { type?: string; kind?: string; q?: string; page: number; size: number }; expected: { items: unknown[]; total: number } }> };
    };
    for (const c of file.dedupe.cases) {
        it(`dedupe: ${c.name}`, () => {
            expect(queryEventSubscribers(file.dedupe.entries, c.query, (p) => c.can.includes(p))).toEqual(c.expected);
        });
    }
    for (const c of file.cases) {
        it(c.name, () => {
            expect(queryEventSubscribers(file.entries, c.query, (p) => c.can.includes(p))).toEqual(c.expected);
        });
    }
});

describe('GET /events/subscribers', () => {
    it('lists handlers with their source and group, not the core plumbing; a provider with a group replaces that group', async () => {
        const cli = server();
        cli.eventBus.subscribe('demo:*', () => undefined);
        cli.eventBus.subscribe('demo:one', () => undefined, { group: 'demo.worker' });
        cli.eventBus.subscribe('*', () => undefined, { group: 'plug.catchall', source: 'plug' });
        const before = await list(cli);
        expect(before.items.every((i) => i.kind === 'handler')).toBe(true);
        // the server's own subscriptions are listed too, as system, with what they do (contract 26.1)
        const system = before.items.filter((i) => i.system);
        expect(system.map((i) => [i.pattern, i.title])).toEqual(
            expect.arrayContaining([
                ['events:types-changed', 'Reloads the custom event types'],
                ['user:*', 'Makes the events sockets check again who they belong to'],
                ['group:*', 'Makes the events sockets check again who they belong to'],
                ['server:restart-required', 'Shows or clears the restart notice'],
            ]),
        );
        expect(system.every((i) => i.source === 'core' && i.title)).toBe(true);
        // the single fan-out of every event to the sockets is not a handler: the socket entries are that fan-out
        expect(before.items.some((i) => i.pattern === '*' && i.source === 'core')).toBe(false);
        expect(own(before.items).map((i) => [i.pattern, i.source, i.group])).toEqual([
            ['*', 'plug', 'plug.catchall'],
            ['demo:*', 'core', undefined],
            ['demo:one', 'core', 'demo.worker'],
        ]);
        registrar(cli, 'plug').register('plug.catchall', () => [{ kind: 'job', pattern: 'x:y', id: 'j1', title: 'J' }]);
        const after = await list(cli);
        expect(own(after.items).map((i) => [i.kind, i.pattern, i.source, i.group])).toEqual([
            ['job', 'x:y', 'plug', undefined],
            ['handler', 'demo:*', 'core', undefined],
            ['handler', 'demo:one', 'core', 'demo.worker'],
        ]);
    });

    it('the source is the registrar handle\'s, never the provider\'s', async () => {
        const cli = server();
        registrar(cli, 'honest').register(undefined, () => [{ kind: 'handler', pattern: 'a:b', source: 'forged' } as never]);
        expect(own((await list(cli)).items)).toEqual([{ kind: 'handler', pattern: 'a:b', source: 'honest', key: 'honest~a%3Ab' }]);
    });

    it('type uses the bus rule (exact, ns:*, *); kind, q, paging and the order', async () => {
        const cli = server();
        const r = registrar(cli, 'p');
        r.register(undefined, () => [
            { kind: 'handler', pattern: 'user:*', title: 'b' },
            { kind: 'handler', pattern: 'user:created', title: 'a' },
            { kind: 'handler', pattern: '*', title: 'c', group: 'p.all' },
            { kind: 'handler', pattern: 'order:paid' },
            { kind: 'job', pattern: 'user:created', id: 'def:j', title: 'Job' },
            { kind: 'flow', pattern: 'user:created', id: 'f', title: 'Flow' },
        ]);
        expect(own((await list(cli, '?type=user:created')).items).map((i) => [i.kind, i.pattern, i.title])).toEqual([
            ['flow', 'user:created', 'Flow'],
            ['job', 'user:created', 'Job'],
            ['handler', '*', 'c'],
            ['handler', 'user:*', 'b'],
            ['handler', 'user:created', 'a'],
        ]);
        expect(own((await list(cli, '?type=order:paid')).items).map((i) => i.pattern)).toEqual(['*', 'order:paid']);
        expect((await list(cli, '?kind=job')).total).toBe(1);
        expect((await list(cli, '?q=p.all')).items.map((i) => i.title)).toEqual(['c']);
        const everything = await list(cli, '?size=500');
        const page = await list(cli, '?size=2&page=2');
        expect(page.total).toBe(everything.total);
        expect(page.items).toEqual(everything.items.slice(2, 4));
        await request(cli.app).get(`${E}/subscribers?size=501`).expect(400);
        expect(everything.total).toBeGreaterThan(6);
    });

    it('needs events:admin', async () => {
        const cli = createCliServer({});
        open.push({ cli });
        const { tokens } = await protect(cli, { reader: ['events:read'], admin: ['events:read', 'events:admin'] });
        const denied = await request(cli.app).get(`${E}/subscribers`).set(bearer(tokens.reader)).expect(403);
        expect(denied.body.error).toContain('events:admin');
        await request(cli.app).get(`${E}/subscribers`).set(bearer(tokens.admin)).expect(200);
    });

    it('a malformed entry is left out, the answer is incomplete and the route does not fail', async () => {
        const cli = server();
        registrar(cli, 'sloppy').register(undefined, () => [{ kind: 'handler' } as never, { kind: 'handler', pattern: 7 } as never, { kind: 'handler', pattern: 'ok:*' }, null as never]);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            const answer = await list(cli);
            expect(answer.incomplete).toBe(true);
            expect(own(answer.items)).toEqual([{ kind: 'handler', pattern: 'ok:*', source: 'sloppy', key: 'sloppy~ok%3A%2A' }]);
        } finally {
            warn.mockRestore();
        }
    });

    it('a throwing provider is left out and the answer is incomplete; the rest is answered and the group is still replaced', async () => {
        const cli = server();
        cli.eventBus.subscribe('*', () => undefined, { group: 'bad.group', source: 'bad' });
        registrar(cli, 'bad').register('bad.group', () => {
            throw new Error('boom');
        });
        registrar(cli, 'good').register(undefined, () => [{ kind: 'handler', pattern: 'g:*' }]);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            const answer = await list(cli);
            expect(answer.incomplete).toBe(true);
            expect(own(answer.items)).toEqual([{ kind: 'handler', pattern: 'g:*', source: 'good', key: 'good~g%3A%2A' }]);
            expect(warn.mock.calls.some((c) => String(c[0]).includes('boom'))).toBe(true);
        } finally {
            warn.mockRestore();
        }
    });

    it('a provider slower than 2 s is left out (fake timers) and the rest is answered', async () => {
        const cli = server();
        registrar(cli, 'slow').register(undefined, () => new Promise(() => undefined));
        registrar(cli, 'fast').register(undefined, () => [{ kind: 'handler', pattern: 'f:*' }]);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            const pending = cli.builder.pluginServices.get<CliEventSubscribersRegistry>(EVENTS_SUBSCRIBERS_SERVICE)!.collect();
            await vi.advanceTimersByTimeAsync(1999);
            let settled = false;
            void pending.then(() => (settled = true));
            await vi.advanceTimersByTimeAsync(0);
            expect(settled).toBe(false);
            await vi.advanceTimersByTimeAsync(2);
            const { entries, incomplete } = await pending;
            expect(incomplete).toBe(true);
            expect(entries.filter((e) => !e.system).map((e) => e.source)).toEqual(['fast']);
        } finally {
            vi.useRealTimers();
            warn.mockRestore();
        }
    });

    it('over HTTP a provider slower than 2 s gives incomplete: true and the rest of the answer', async () => {
        const cli = server();
        let asked = false;
        registrar(cli, 'slow').register('slow.group', () => {
            asked = true;
            return new Promise(() => undefined);
        });
        registrar(cli, 'fast').register(undefined, () => [{ kind: 'handler', pattern: 'f:*' }]);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            const pending = request(cli.app).get(`${E}/subscribers`).then((r) => r);
            // the request reaches the route on real I/O; the provider's 2 s timer is fake
            for (let i = 0; i < 500 && !asked; i++) await new Promise((r) => setImmediate(r));
            expect(asked).toBe(true);
            await vi.advanceTimersByTimeAsync(2100);
            const res = await pending;
            expect(res.status).toBe(200);
            expect(res.body.incomplete).toBe(true);
            expect(own(res.body.items)).toEqual([{ kind: 'handler', pattern: 'f:*', source: 'fast', key: 'fast~f%3A%2A' }]);
        } finally {
            vi.useRealTimers();
            warn.mockRestore();
        }
    });

    it('sockets: connections per pattern, version 1 as `*`, never who', async () => {
        const cli = server();
        const srv = http.createServer(cli.app);
        await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
        cli.eventSocketManager.attach(srv);
        const port = (srv.address() as AddressInfo).port;
        const sockets: WebSocket[] = [];
        const connect = async (path: string) => {
            const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
            await new Promise((r) => ws.on('open', r));
            sockets.push(ws);
            return ws;
        };
        try {
            for (let i = 0; i < 2; i++) {
                const ws = await connect('/ws/v2/qcli/events');
                ws.send(JSON.stringify({ op: 'subscribe', id: 'a', patterns: ['demo:*', 'user:created'] }));
            }
            const third = await connect('/ws/v2/qcli/events');
            third.send(JSON.stringify({ op: 'subscribe', id: 'a', patterns: ['demo:*'] }));
            third.send(JSON.stringify({ op: 'subscribe', id: 'b', patterns: ['demo:*'] }));
            await connect('/ws/qcli/events');
            await sleep(200);
            const sock = (await list(cli, '?kind=socket')).items;
            expect(sock).toEqual([
                { kind: 'socket', pattern: '*', source: 'core', count: 1, key: 'socket~%2A' },
                { kind: 'socket', pattern: 'demo:*', source: 'core', count: 3, key: 'socket~demo%3A%2A' },
                { kind: 'socket', pattern: 'user:created', source: 'core', count: 2, key: 'socket~user%3Acreated' },
            ]);
            expect(Object.keys(sock[0]).sort()).toEqual(['count', 'key', 'kind', 'pattern', 'source']);
        } finally {
            for (const ws of sockets) ws.close();
            cli.eventSocketManager.dispose();
            await new Promise<void>((r) => srv.close(() => r()));
        }
    });

    it('the plugin handle of a builder plugin is stamped with its source (setEventSubscribers)', async () => {
        const cli = server();
        let got: CliEventSubscribersRegistrar | undefined;
        cli.mountPlugin({ prefix: '/api/v1/demo-sub', router: (await import('express')).Router(), setEventSubscribers: (r: CliEventSubscribersRegistrar) => (got = r) } as never);
        expect(got).toBeDefined();
        got!.register(undefined, () => [{ kind: 'handler', pattern: 'm:*' }]);
        const item = (await list(cli)).items.find((i) => i.pattern === 'm:*');
        expect(item?.system).toBeUndefined();
        expect(item?.source).toBe('/api/v1/demo-sub');
    });
});

describe('flows and jobs', () => {
    const node = (id: string, type: string, config: object = {}) => ({ id, type, config });
    const edge = (from: string, to: string, port = 'out') => ({ id: `${from}_${to}_${port}`, from, to, port });

    async function withFlows(users?: Record<string, string[]>) {
        const cli = createCliServer(users ? {} : { allowAnonymousAdmin: true });
        const flows = new CliFlowsBuilder().useMemory().setConsoleDir(false).setTaskSweep(0).setSettings(() => ({ maxParallelRuns: 10, workerIntervalMs: 50 })).build();
        const jobs = new CliJobsBuilder().build(cli.eventBus);
        cli.mountPlugin(flows);
        cli.mountPlugin(jobs);
        await flows.ready;
        open.push({ cli, flows });
        const auth = users ? await protect(cli, users) : undefined;
        const create = async (name: string, definition: object, enable = true) => {
            const f = await flows.service.create(SYSTEM_CALLER, { name, definition: definition as never });
            await flows.service.publish(SYSTEM_CALLER, f.id, {});
            if (enable) await flows.service.setEnabled(SYSTEM_CALLER, f.id, true);
            return f;
        };
        return { cli, flows, jobs, tokens: auth?.tokens ?? {}, create };
    }
    const triggered = (event: string) => ({ schema: 1, nodes: [node('trigger', 'trigger.event', { event }), node('done', 'control.end')], edges: [edge('trigger', 'done')] });

    it('a flow with an event trigger, a waiting run and a job with on_event each appear with their fields; the groups they hold are replaced', async () => {
        const { cli, flows, create } = await withFlows();
        const welcome = await create('welcome', triggered('user:*'));
        await create('off', triggered('user:deleted'), false);
        await create('manual', { schema: 1, nodes: [node('trigger', 'trigger.manual'), node('done', 'control.end')], edges: [edge('trigger', 'done')] });
        const waiter = await create('waiter', { schema: 1, nodes: [node('trigger', 'trigger.manual'), node('w', 'control.waitForEvent', { event: 'acme:ping', timeout: '1h' }), node('done', 'control.end')], edges: [edge('trigger', 'w'), edge('w', 'done')] });
        await flows.service.startRun('waiter', {}, SYSTEM_CALLER);
        for (let i = 0; i < 100 && (await (flows as unknown as { store: { eventWaitCounts(n: number): Promise<unknown[]> } }).store.eventWaitCounts(10)).length === 0; i++) await sleep(20);
        const res = await list(cli);
        const byKind = (k: string) => res.items.filter((i) => i.kind === k);
        expect(byKind('flow')).toEqual([{ kind: 'flow', pattern: 'user:*', source: expect.any(String), id: welcome.id, title: 'welcome', link: `/flows/${welcome.id}`, key: `flow~${welcome.id}` }]);
        expect(byKind('flow-wait')).toEqual([{ kind: 'flow-wait', pattern: 'acme:ping', source: expect.any(String), id: waiter.id, title: 'waiter', link: `/flows/${waiter.id}`, count: 1, key: `flow-wait~${waiter.id}~acme%3Aping` }]);
        // the catch-all groups of flows are not handler entries any more
        expect(res.items.filter((i) => i.group === 'flows.triggers' || i.group === 'flows.waits')).toEqual([]);
        // flows' own bookkeeping (the steps and sources other plugins share) is a titled system handler of the flows plugin
        expect(byKind('handler').find((i) => i.pattern === 'server:plugins-changed')).toMatchObject({ system: true, title: expect.any(String), source: byKind('flow')[0].source });
        expect(byKind('flow')[0].source).toBe(byKind('flow-wait')[0].source);
        expect(res.incomplete).toBeUndefined();
    });

    it('a caller without flows:read sees the flow entry without id, title and link', async () => {
        const { cli, tokens, create } = await withFlows({ admin: ['events:read', 'events:admin'], both: ['events:read', 'events:admin', 'flows:read'] });
        const flow = await create('secret-flow', triggered('user:*'));
        const as = async (who: string) => (await request(cli.app).get(`${E}/subscribers?kind=flow`).set(bearer(tokens[who])).expect(200)).body.items as Item[];
        expect(await as('admin')).toEqual([{ kind: 'flow', pattern: 'user:*', source: expect.any(String) }]);
        expect(JSON.stringify(await as('admin'))).not.toContain(flow.id);
        expect((await as('both'))[0]).toMatchObject({ id: flow.id, title: 'secret-flow', link: `/flows/${flow.id}` });
        // what is hidden cannot be searched for
        const hidden = await request(cli.app).get(`${E}/subscribers?q=secret-flow`).set(bearer(tokens.admin)).expect(200);
        expect(hidden.body.total).toBe(0);
    });

    it('jobs: an enabled job with on_event is listed, a disabled one is not; no id/title/link without jobs:read', async () => {
        const { cli, jobs, tokens } = await withFlows({ admin: ['events:read', 'events:admin'], jr: ['events:read', 'events:admin', 'jobs:read'] });
        const run = { type: 'command', commands: ['echo hi'] };
        await jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: { name: 'nightly', title: 'Nightly', permissions: ['commands:execute'], onEvent: 'order:*', run } });
        await jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: { name: 'asleep', permissions: ['commands:execute'], onEvent: 'order:paid', enabled: false, run } });
        const as = async (who: string) => (await request(cli.app).get(`${E}/subscribers?kind=job`).set(bearer(tokens[who])).expect(200)).body.items as Item[];
        expect(await as('jr')).toEqual([{ kind: 'job', pattern: 'order:*', source: expect.any(String), id: 'def:nightly', title: 'Nightly', link: '/jobs/def%3Anightly', key: 'job~def%3Anightly' }]);
        expect(await as('admin')).toEqual([{ kind: 'job', pattern: 'order:*', source: expect.any(String) }]);
    });

    it('the stats (contract 27.1): a flow an event starts, a run an event resumes and a job an event starts are counted under their own keys', async () => {
        const { cli, flows, jobs, create } = await withFlows();
        // an undeclared type is internal and needs a permission to start or resume a flow: declare the two types
        cli.builder.pluginServices.get<{ add(source: string, d: object[]): void }>('events.catalog')!.add('core', [
            { type: 'acme:go', description: 'x', group: 'T', audience: 'authenticated' },
            { type: 'acme:ping', description: 'x', group: 'T', audience: 'authenticated' },
        ]);
        const welcome = await create('welcome', triggered('acme:go'));
        const waiter = await create('waiter', { schema: 1, nodes: [node('trigger', 'trigger.manual'), node('w', 'control.waitForEvent', { event: 'acme:ping', timeout: '1h' }), node('done', 'control.end')], edges: [edge('trigger', 'w'), edge('w', 'done')] });
        await jobs.definitions.create(SYSTEM_JOBS_CALLER, { definition: { name: 'nightly', title: 'Nightly', permissions: ['commands:execute'], onEvent: 'order:*', run: { type: 'command', commands: ['echo hi'] } } });
        await cli.startEvents();
        await sleep(150); // the trigger index follows the enabled flows within a moment
        await cli.eventBus.publish('acme:go', {});
        await flows.service.startRun('waiter', {}, SYSTEM_CALLER);
        const store = (flows as unknown as { store: { eventWaitCounts(n: number): Promise<unknown[]> } }).store;
        for (let i = 0; i < 100 && (await store.eventWaitCounts(10)).length === 0; i++) await sleep(20);
        await cli.eventBus.publish('acme:ping', {});
        await cli.eventBus.publish('order:paid', {});
        const stats = cli.eventBus.stats!;
        const delivered = (key: string) => stats.subscriberCounter(key)?.delivered ?? 0;
        for (let i = 0; i < 150 && !(delivered(`flow~${welcome.id}`) && delivered(`flow~${waiter.id}`) && delivered('job~def%3Anightly')); i++) await sleep(20);
        expect(delivered(`flow~${welcome.id}`)).toBe(1); // started
        expect(delivered(`flow~${waiter.id}`)).toBe(1); // resumed
        expect(delivered('job~def%3Anightly')).toBe(1);
        const rows = (await request(cli.app).get(`${E}/stats?subscribers=100`).expect(200)).body.subscribers as Array<{ key: string; title?: string; id?: string; kind: string }>;
        expect(rows.find((r) => r.key === `flow~${welcome.id}`)).toMatchObject({ kind: 'flow', id: welcome.id, title: 'welcome' });
        expect(rows.find((r) => r.key === 'job~def%3Anightly')).toMatchObject({ kind: 'job', title: 'Nightly' });
        // the groups the two plugins hold are counted too
        expect(stats.subscriberCounter('flows.triggers')!.delivered).toBeGreaterThan(0);
    });
});

describe('events subscribers (command)', () => {
    it('prints the table and honours --type and --kind', async () => {
        const cli = server();
        registrar(cli, 'p').register(undefined, () => [
            { kind: 'job', pattern: 'order:*', id: 'def:n', title: 'Nightly' },
            { kind: 'handler', pattern: 'user:*' },
        ]);
        const all = await runCommand(cli, 'events subscribers');
        expect(all.exitCode).toBe(0);
        expect(all.plain).toContain('Nightly');
        expect(all.plain).toContain('order:*');
        expect(all.plain).toContain('user:*');
        const jobs = await runCommand(cli, 'events subscribers --kind job');
        expect(jobs.plain).toContain('Nightly');
        expect(jobs.plain).not.toContain('user:*');
        const typed = await runCommand(cli, 'events subscribers --type user:created');
        expect(typed.plain).toContain('user:*');
        expect(typed.plain).not.toContain('Nightly');
    });

    it('needs events:admin', async () => {
        const cli = createCliServer({});
        open.push({ cli });
        const { tokens } = await protect(cli, { reader: ['events:read'] });
        const denied = await runCommand(cli, 'events subscribers', tokens.reader);
        expect(denied.plain + JSON.stringify(denied.body)).toMatch(/events:admin|forbidden|permission/i);
        expect(denied.exitCode).not.toBe(0);
    });
});

describe('system subscriptions (contract 26.1)', () => {
    it('system is honoured for the core and the official plugins only (a list of ids, not a scope); a title is kept for anyone', async () => {
        const cli = server();
        const view = (source: string) => ({ subscribe: (p: string, h: () => void, o?: object) => cli.eventBus.subscribe(p, h, { ...o, source }) });
        view('@qodalis/cli-server-plugin-flows').subscribe('a:*', () => undefined, { system: true, title: 'Official bookkeeping' });
        view('@qodalis/cli-server-plugin-lookalike').subscribe('b:*', () => undefined, { system: true, title: 'Claims to be system' });
        const items = (await list(cli)).items;
        expect(items.find((i) => i.pattern === 'a:*')).toMatchObject({ system: true, title: 'Official bookkeeping' });
        expect(items.find((i) => i.pattern === 'b:*')).toMatchObject({ title: 'Claims to be system' });
        expect(items.find((i) => i.pattern === 'b:*')?.system).toBeUndefined();
    });

    it('the sign-in cache and the cache listeners are listed with their titles; their internal event types are in the catalog for an events:admin caller', async () => {
        const cli = createCliServer({});
        open.push({ cli });
        const { tokens } = await protect(cli, { admin: ['events:read', 'events:admin'] });
        // the cache listeners attach to the bus when the server starts its events
        await cli.startEvents();
        const items = (await request(cli.app).get(`${E}/subscribers?kind=handler&size=500`).set(bearer(tokens.admin)).expect(200)).body.items as Item[];
        const cache = items.filter((i) => i.source === 'cache' && i.system);
        expect(cache.map((i) => [i.pattern, i.title])).toEqual(expect.arrayContaining([['user:*', 'Forgets cached sign-ins'], ['group:*', 'Forgets cached sign-ins'], ['session:*', 'Forgets cached sign-ins'], ['token:*', 'Forgets cached sign-ins']]));
        // an internal type is listed by the catalog (without its fields for a caller outside its audience); events:admin sees the whole declaration
        const catalog = (await request(cli.app).get(`${E}/catalog?q=events:types-changed`).set(bearer(tokens.admin)).expect(200)).body.items as Array<{ type: string; audience: unknown }>;
        expect(catalog).toEqual([expect.objectContaining({ type: 'events:types-changed', audience: 'internal' })]);
    });
});
