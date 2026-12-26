/** The numbers of the events (contract 27.1 and 27.2): counters, history, rates, the routes, the command and the shared vectors. */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { EVENTS_SUBSCRIBERS_SERVICE, type CliEventSubscribersRegistrar } from '@qodalis/cli-server-abstractions';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliEventBus } from '../services/cli-event-bus';
import { MemoryEventTransport } from '../events/memory-event-transport';
import { CliEventSubscribersRegistry } from '../events/cli-event-subscribers';
import {
    BUSIEST_PER_INTERVAL,
    CliEventStats,
    MAX_COUNTED_SUBSCRIBERS,
    MAX_COUNTED_TYPES,
    MAX_ERROR_CHARS,
    StatsInputError,
    StatsSeries,
    busiest,
    busiestTiered,
    foldPoints,
    historyWindow,
    rateOf,
    statsAnswer,
} from '../events/cli-event-stats';
import { V1, protect, runCommand } from './command-test-helpers';

const E = `${V1}/events`;
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const noGauges = new Map();

describe('the vectors shared with the Python and .NET servers', () => {
    const file = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-26-event-stats-vectors.json'), 'utf8'));
    for (const c of file.fold) it(`fold: ${c.name}`, () => expect(foldPoints(c.start, c.points)).toEqual(c.expected));
    for (const c of file.rates) it(`rate: ${c.name}`, () => expect(rateOf(c.deltas, c.intervalSeconds)).toBe(c.expected));
    for (const c of file.history) {
        it(`history: ${c.name}`, () => {
            // The points of every case: two hours, one every 10 seconds (the file says how they are made)
            const series = new StatsSeries();
            for (let i = 0; i < 720; i++) series.add([1_000_000_200 + i * 10, 1, 2, i % 100 === 0 ? 1 : 0, i, 0, 0]);
            series.compact(c.compactAt);
            expect(series.range(c.query.from, c.query.to, c.query.step)).toEqual(c.expected);
        });
    }
    for (const c of file.ordering) it(`ordering: ${c.name}`, () => expect(statsAnswer(c.types, c.subscribers, c.limits)).toEqual(c.expected));
    for (const c of file.busiest) it(`busiest: ${c.name}`, () => expect(busiest(c.candidates, c.n)).toEqual(c.expected));
    for (const c of file.busiestTiers) it(`busiestTiers: ${c.name}`, () => expect(busiestTiered(c.tiers, c.n)).toEqual(c.expected));
    for (const c of file.windows) {
        it(`window: ${c.name}`, () => {
            if (c.error) {
                let thrown: unknown;
                try {
                    historyWindow(c.query, c.now);
                } catch (err) {
                    thrown = err;
                }
                expect(thrown).toBeInstanceOf(StatsInputError);
                expect((thrown as StatsInputError).field).toBe(c.error.field);
            } else expect(historyWindow(c.query, c.now)).toEqual(c.expected);
        });
    }
});

describe('the counters under a fake clock', () => {
    const T0 = 1_700_000_000_000;

    it('counts per type and per subscriber key, with the last error cut', () => {
        const stats = new CliEventStats(T0);
        stats.publish('a:one', T0);
        stats.publish('a:one', T0 + 5);
        stats.typeDelivered('a:one');
        const c = stats.subscriber('grp', { kind: 'handler', source: 'core', pattern: 'a:*', group: 'grp' });
        stats.deliveredTo(c, T0 + 6);
        stats.failedFor(c, T0 + 7, 'x'.repeat(1000));
        stats.retriedFor(c);
        stats.deadFor(c);
        expect(stats.typeCounter('a:one')).toMatchObject({ published: 2, delivered: 1, lastPublishedAt: T0 + 5 });
        expect(stats.subscriberCounter('grp')).toMatchObject({ delivered: 1, failed: 1, retried: 1, deadLettered: 1, lastDeliveredAt: T0 + 6, lastFailedAt: T0 + 7 });
        expect(stats.subscriberCounter('grp')!.lastError).toHaveLength(MAX_ERROR_CHARS);
        expect(MAX_ERROR_CHARS).toBe(300);
        expect(stats.totalsOf()).toMatchObject({ published: 2, delivered: 1, failed: 1 });
    });

    it('keeps at most 2,000 types and 2,000 subscriber keys, the least recently used leave', () => {
        const stats = new CliEventStats(T0);
        expect([MAX_COUNTED_TYPES, MAX_COUNTED_SUBSCRIBERS]).toEqual([2000, 2000]);
        stats.publish('keep:me', T0);
        for (let i = 0; i < 2100; i++) {
            stats.publish(`t:${i}`, T0 + i);
            stats.publish('keep:me', T0 + i); // used all the time
        }
        expect(stats.typeCount).toBeLessThanOrEqual(2000);
        expect(stats.typeCounter('keep:me')).toBeDefined();
        expect(stats.typeCounter('t:0')).toBeUndefined();
        expect(stats.typeCounter('t:2099')).toBeDefined();
        for (let i = 0; i < 2100; i++) stats.subscriber(`s${i}`, { kind: 'handler', source: 'core' });
        expect(stats.subscriberCount).toBeLessThanOrEqual(2000);
        expect(stats.subscriberCounter('s2099')).toBeDefined();
        expect(stats.subscriberCounter('s0')).toBeUndefined();
    });

    it('rates are per second over the last minute and history points hold the counts of their interval', () => {
        const stats = new CliEventStats(T0);
        for (let i = 0; i < 8; i++) {
            for (let n = 0; n < 6; n++) stats.publish('a:one', T0 + i * 10_000);
            stats.sample({ now: T0 + (i + 1) * 10_000, gauges: noGauges });
        }
        // 8 intervals of 6: the rate looks at the last 6 only
        expect(stats.totalsOf().rates.published).toBe(0.6);
        expect(stats.typeRow(stats.typeCounter('a:one')!).rate).toBe(0.6);
        const t = Math.floor(T0 / 1000);
        const points = stats.history('total', undefined, { from: t, to: t + 100, step: 10 })!;
        expect(points).toHaveLength(8);
        expect(points[0]).toEqual([t + 10, 6, 0, 0, 0, 0, 0]);
        // the type has its own series; a type nobody published has none
        expect(stats.history('type', 'a:one', { from: t, to: t + 100, step: 10 })).toHaveLength(8);
        expect(stats.history('type', 'never:seen', { from: t, to: t + 100, step: 10 })).toBeUndefined();
    });

    it('records the gauges of the sampler and only the 50 busiest types and subscribers of an interval', () => {
        const stats = new CliEventStats(T0);
        for (let i = 0; i < 60; i++) {
            for (let n = 0; n <= i; n++) stats.publish(`t:${String(i).padStart(2, '0')}`, T0);
            const c = stats.subscriber(`k${String(i).padStart(2, '0')}`, { kind: 'handler', source: 'core' });
            for (let n = 0; n <= i; n++) stats.deliveredTo(c, T0);
        }
        stats.sample({ now: T0 + 10_000, gauges: new Map([['k59', { pending: 4, inFlight: 1, dead: 2 }]]) });
        const w = { from: Math.floor(T0 / 1000), to: Math.floor(T0 / 1000) + 20, step: 10 };
        expect(BUSIEST_PER_INTERVAL).toBe(50);
        expect(stats.history('type', 't:59', w)).toHaveLength(1);
        expect(stats.history('type', 't:10', w)).toHaveLength(1);
        expect(stats.history('type', 't:09', w)).toBeUndefined(); // the 10 least busy have no series
        expect(stats.history('subscriber', 'k59', w)![0]).toEqual([w.from + 10, 0, 60, 0, 4, 1, 2]);
        expect(stats.history('subscriber', 'k00', w)).toBeUndefined();
        expect(stats.history('total', undefined, w)![0]).toEqual([w.from + 10, 1830, 0, 0, 4, 1, 2]);
        // but every type still has its counters
        expect(stats.typeCounter('t:00')!.published).toBe(1);
    });

    it('the sampler runs on an unref-ed timer and stops', () => {
        vi.useFakeTimers();
        try {
            const stats = new CliEventStats();
            let ticks = 0;
            stats.start(async () => {
                ticks++;
                return { now: Date.now(), gauges: noGauges };
            });
            vi.advanceTimersByTime(35_000);
            expect(ticks).toBe(3);
            stats.stop();
            vi.advanceTimersByTime(60_000);
            expect(ticks).toBe(3);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('the bus counts deliveries', () => {
    it('handlers, groups, retries and dead letters of a failing group', async () => {
        const bus = new CliEventBus({ transport: new MemoryEventTransport({ retryDelay: () => 5 }) });
        let broadcast = 0;
        bus.subscribe('a:*', () => void broadcast++, { source: 'plug' });
        bus.subscribe(
            'a:*',
            () => {
                throw new Error('y'.repeat(500));
            },
            { source: 'plug2' },
        );
        bus.subscribe(
            'a:*',
            () => {
                throw new Error('always fails');
            },
            { group: 'test.fails', maxAttempts: 2, source: 'plug' },
        );
        bus.subscribe('a:*', () => undefined, { group: 'test.fine', source: 'plug' });
        await bus.start();
        await bus.publish('a:one');
        await bus.publish('b:other');
        await sleep(60);
        await bus.idle();
        await bus.stop();
        const s = bus.stats!;
        expect(s.typeCounter('a:one')).toMatchObject({ published: 1, delivered: 2 }); // plug broadcast + test.fine (the failing ones are not deliveries)
        expect(s.subscriberCounter('plug~a%3A%2A')).toMatchObject({ delivered: 1, failed: 0 });
        const thrower = s.subscriberCounter('plug2~a%3A%2A')!;
        expect(thrower).toMatchObject({ delivered: 0, failed: 1 });
        expect(thrower.lastError).toHaveLength(300);
        expect(s.subscriberCounter('test.fails')).toMatchObject({ delivered: 0, failed: 2, retried: 1, deadLettered: 1, lastError: 'always fails' });
        expect(s.subscriberCounter('test.fine')).toMatchObject({ delivered: 1, failed: 0 });
        expect(s.typeCounter('b:other')).toMatchObject({ published: 1, delivered: 0 });
        expect(broadcast).toBe(1);
    });

    it('turned off, nothing is counted', async () => {
        const bus = new CliEventBus({ stats: false });
        bus.subscribe('a:*', () => undefined);
        await bus.publish('a:one');
        expect(bus.stats).toBeUndefined();
    });

    it('counting adds little to a publish: 200,000 publishes with a handler', async () => {
        const run = async (stats: boolean, publishes: number) => {
            const bus = new CliEventBus({ stats });
            bus.subscribe('perf:*', () => undefined, { source: 'core' });
            const start = process.hrtime.bigint();
            for (let i = 0; i < publishes; i++) await bus.publish('perf:tick');
            return Number(process.hrtime.bigint() - start) / 1e6;
        };
        await run(true, 20_000); // warm up
        // Interleaved rounds, the fastest of each side: a busy machine slows both sides of a round alike and a slow round
        // is dropped, so what is left is the cost of counting (about 5 % measured), not of the load
        const on: number[] = [];
        const off: number[] = [];
        for (let round = 0; round < 5; round++) {
            on.push(await run(true, 40_000));
            off.push(await run(false, 40_000));
        }
        expect(Math.min(...on)).toBeLessThan(Math.min(...off) * 1.5 + 20);
    }, 60_000);
});

describe('GET /events/stats and its routes', () => {
    const open: CliServerResult[] = [];
    afterEach(() => {
        for (const cli of open.splice(0)) {
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
            cli.eventBus.stats?.stop();
        }
    });
    const server = (options: Parameters<typeof createCliServer>[0] = { allowAnonymousAdmin: true }) => {
        const cli = createCliServer(options);
        open.push(cli);
        return cli;
    };
    const sampleNow = async (cli: CliServerResult, atMs = Date.now()) => {
        const input = await cli.eventBus.sampleInput();
        cli.eventBus.stats!.sample({ ...input, now: atMs });
    };

    it('answers the numbers per type and per subscriber after a few publishes', async () => {
        const cli = server();
        cli.eventBus.subscribe('order:*', () => undefined, { source: 'shop', title: 'Counts orders' });
        // The server publishes a few events of its own while it starts: the totals are counted from here
        const before = (await request(cli.app).get(`${E}/stats`).expect(200)).body.totals;
        for (let i = 0; i < 3; i++) await cli.eventBus.publish('order:created', { n: i });
        await cli.eventBus.publish('order:paid', {});
        await sampleNow(cli);
        const body = (await request(cli.app).get(`${E}/stats`).expect(200)).body;
        expect(body).toMatchObject({ enabled: true, instanceId: cli.instanceId, instances: 1 });
        expect(Date.parse(body.since)).not.toBeNaN();
        expect(body.totals).toMatchObject({ published: before.published + 4, delivered: before.delivered + 4, failed: 0, pending: 0, inFlight: 0, dead: 0, socketsSent: 0, socketsDropped: 0, connections: 0 });
        expect(body.totals.rates.published).toBeGreaterThanOrEqual(0.4);
        expect(body.types.find((t: { type: string }) => t.type === 'order:created')).toMatchObject({ published: 3, delivered: 3 });
        expect(body.types.map((t: { type: string }) => t.type).filter((t: string) => t.startsWith('order:'))).toEqual(['order:created', 'order:paid']);
        const shop = body.subscribers.find((s: { key: string }) => s.key === 'shop~order%3A%2A');
        expect(shop).toMatchObject({ kind: 'handler', source: 'shop', title: 'Counts orders', delivered: 4, failed: 0, pending: 0, dead: 0 });
        const limited = (await request(cli.app).get(`${E}/stats?types=1&subscribers=1`).expect(200)).body;
        expect(limited.types).toHaveLength(1);
        expect(limited.subscribers).toHaveLength(1);
        await request(cli.app).get(`${E}/stats?types=0`).expect(400);
        await request(cli.app).get(`${E}/stats?subscribers=101`).expect(400);
    });

    it('answers the history of the totals, of one type and of one subscriber; no_history when never among the busiest', async () => {
        const cli = server();
        cli.eventBus.subscribe('order:*', () => undefined, { source: 'shop' });
        const now = Date.now();
        await cli.eventBus.publish('order:created', {});
        await sampleNow(cli, now - 10_000);
        await cli.eventBus.publish('order:created', {});
        await cli.eventBus.publish('order:created', {});
        await sampleNow(cli, now);
        const total = (await request(cli.app).get(`${E}/stats/history`).expect(200)).body;
        expect(total).toMatchObject({ enabled: true, step: 10 });
        // (the server may publish events of its own in the same interval)
        expect(total.points.map((p: { published: number }) => p.published).slice(-2).map((n: number, i: number) => n >= i + 1)).toEqual([true, true]);
        expect(Object.keys(total.points[0])).toEqual(['t', 'published', 'delivered', 'failed', 'pending', 'inFlight', 'dead']);
        const type = (await request(cli.app).get(`${E}/stats/history?type=order:created`).expect(200)).body;
        expect(type.points).toHaveLength(2);
        const sub = (await request(cli.app).get(`${E}/stats/history?subscriber=shop~order%253A%252A`).expect(200)).body;
        expect(sub.points.map((p: { delivered: number }) => p.delivered)).toEqual([1, 2]);
        const missing = await request(cli.app).get(`${E}/stats/history?type=never:published`).expect(404);
        expect(missing.body.code).toBe('no_history');
        await request(cli.app).get(`${E}/stats/history?from=abc`).expect(400);
        await request(cli.app).get(`${E}/stats/history?from=${Math.floor(now / 1000)}&to=${Math.floor(now / 1000) - 5}`).expect(400);
        // an older window answers 5-minute buckets
        const old = (await request(cli.app).get(`${E}/stats/history?from=${Math.floor(now / 1000) - 7200}`).expect(200)).body;
        expect(old.step).toBe(300);
    });

    it('the numbers of one type and one subscriber, also when not among the busiest', async () => {
        const cli = server();
        cli.eventBus.subscribe('order:*', () => undefined, { source: 'shop' });
        await cli.eventBus.publish('order:created', {});
        const type = (await request(cli.app).get(`${E}/types/order:created/stats`).expect(200)).body;
        expect(type).toMatchObject({ enabled: true, type: 'order:created', published: 1, delivered: 1, step: 10, points: [] });
        expect(type.lastPublishedAt).toBeDefined();
        await sampleNow(cli);
        expect((await request(cli.app).get(`${E}/types/order:created/stats`).expect(200)).body.points).toHaveLength(1);
        // a declared type that was never published answers zeros; an unknown one is 404
        const declared = (await request(cli.app).get(`${E}/types/events:types-changed/stats`).expect(200)).body;
        expect(declared).toMatchObject({ published: 0, delivered: 0, rate: 0, points: [] });
        await request(cli.app).get(`${E}/types/nobody:knows/stats`).expect(404);
        const key = 'shop~order%3A%2A';
        const sub = (await request(cli.app).get(`${E}/subscribers/${key}/stats`).expect(200)).body;
        expect(sub).toMatchObject({ enabled: true, key, kind: 'handler', source: 'shop', delivered: 1, step: 10 });
        // a client that encoded the key once more finds it too
        await request(cli.app).get(`${E}/subscribers/${encodeURIComponent(key)}/stats`).expect(200);
        // a subscriber nothing was delivered to answers zeros; an unknown key is 404
        cli.eventBus.subscribe('quiet:*', () => undefined, { source: 'shop' });
        expect((await request(cli.app).get(`${E}/subscribers/shop~quiet%3A%2A/stats`).expect(200)).body).toMatchObject({ delivered: 0, failed: 0, rate: 0 });
        const unknown = await request(cli.app).get(`${E}/subscribers/nothing~here/stats`).expect(404);
        expect(unknown.body.code).toBe('unknown_subscriber');
    });

    it('shows the retries and dead letters of a group from the transport', async () => {
        const cli = server();
        cli.eventBus.subscribe(
            'a:*',
            () => {
                throw new Error('nope');
            },
            { group: 'test.fails', maxAttempts: 1, source: 'shop' },
        );
        cli.eventBus.subscribe('a:*', () => undefined, { group: 'test.fine', source: 'shop' });
        await cli.startEvents();
        await cli.eventBus.publish('a:one', {});
        await cli.eventBus.idle();
        await sampleNow(cli);
        const body = (await request(cli.app).get(`${E}/stats`).expect(200)).body;
        expect(body.totals).toMatchObject({ failed: 1, dead: 1 });
        // the ones with failures or dead letters come first
        expect(body.subscribers[0]).toMatchObject({ key: 'test.fails', failed: 1, deadLettered: 1, dead: 1, lastError: 'nope' });
        expect(body.subscribers.find((s: { key: string }) => s.key === 'test.fine')).toMatchObject({ delivered: 1, dead: 0 });
        const history = (await request(cli.app).get(`${E}/stats/history?subscriber=test.fails`).expect(200)).body;
        expect(history.points[0]).toMatchObject({ failed: 1, dead: 1 });
    });

    it('flows and jobs report started, resumed and failed through the service; each is listed under its own key', async () => {
        const cli = server();
        const registry = cli.builder.pluginServices.get<CliEventSubscribersRegistry>(EVENTS_SUBSCRIBERS_SERVICE)!;
        const flows: CliEventSubscribersRegistrar = registry.forSource('@qodalis/cli-server-plugin-flows');
        flows.register('flows.triggers', () => [{ kind: 'flow', pattern: 'user:created', id: 'f1', title: 'welcome', link: '/flows/f1' }]);
        flows.count('f1', 'started');
        flows.count('f1', 'started');
        flows.count('f1', 'resumed');
        flows.count('f1', 'failed');
        flows.count('gone', 'started'); // a flow that is not listed (deleted): not shown
        const jobs = registry.forSource('@qodalis/cli-server-plugin-jobs');
        jobs.register('jobs.events', () => [{ kind: 'job', pattern: 'job:failed', id: 'def:on-fail', title: 'Tell on failure' }]);
        jobs.count('def:on-fail', 'started');
        const body = (await request(cli.app).get(`${E}/stats?subscribers=100`).expect(200)).body;
        const rows = body.subscribers as Array<Record<string, unknown>>;
        expect(rows.find((r) => r.key === 'flow~f1')).toMatchObject({ kind: 'flow', id: 'f1', title: 'welcome', delivered: 3, failed: 1, source: '@qodalis/cli-server-plugin-flows' });
        expect(rows.find((r) => r.key === 'job~def%3Aon-fail')).toMatchObject({ kind: 'job', title: 'Tell on failure', delivered: 1 });
        expect(rows.find((r) => r.key === 'flow~gone')).toBeUndefined();
        // a plugin that is neither flows nor jobs and names no kind is not counted
        registry.forSource('other').count('x', 'started');
        expect(cli.eventBus.stats!.subscriberCounter('flow~x')).toBeUndefined();
    });

    it('does not show a flow to a caller who may not read flows', async () => {
        const cli = server({});
        const { tokens } = await protect(cli, { admin: ['events:read', 'events:admin'], full: ['events:read', 'events:admin', 'flows:read'] });
        const registry = cli.builder.pluginServices.get<CliEventSubscribersRegistry>(EVENTS_SUBSCRIBERS_SERVICE)!;
        const flows = registry.forSource('@qodalis/cli-server-plugin-flows');
        flows.register('flows.triggers', () => [{ kind: 'flow', pattern: 'user:created', id: 'secret-id', title: 'secret flow', readPermission: 'flows:read' }]);
        flows.count('secret-id', 'started');
        const keys = async (who: string) => ((await request(cli.app).get(`${E}/stats?subscribers=100`).set(bearer(tokens[who])).expect(200)).body.subscribers as Array<{ key: string }>).map((s) => s.key);
        expect(await keys('admin')).not.toContain('flow~secret-id');
        expect(JSON.stringify((await request(cli.app).get(`${E}/stats?subscribers=100`).set(bearer(tokens.admin))).body)).not.toContain('secret');
        expect(await keys('full')).toContain('flow~secret-id');
        await request(cli.app).get(`${E}/subscribers/flow~secret-id/stats`).set(bearer(tokens.admin)).expect(404);
        await request(cli.app).get(`${E}/subscribers/flow~secret-id/stats`).set(bearer(tokens.full)).expect(200);
    });

    it('needs events:admin on every route', async () => {
        const cli = server({});
        const { tokens } = await protect(cli, { reader: ['events:read'], admin: ['events:read', 'events:admin'] });
        for (const path of ['/stats', '/stats/history', '/types/a:b/stats', '/subscribers/x~y/stats', '/history?subscriber=x']) {
            const denied = await request(cli.app).get(`${E}${path}`).set(bearer(tokens.reader));
            expect(denied.status, path).toBe(403);
            expect(denied.body.error).toContain('events:admin');
        }
        await request(cli.app).get(`${E}/stats`).set(bearer(tokens.admin)).expect(200);
    });

    it('answers enabled: false when the numbers are off (the option eventStats)', async () => {
        const cli = server({ allowAnonymousAdmin: true, eventStats: false });
        await cli.eventBus.publish('a:one', {});
        for (const path of ['/stats', '/stats/history', '/types/a:one/stats', '/subscribers/core~x/stats']) {
            expect((await request(cli.app).get(`${E}${path}`).expect(200)).body, path).toEqual({ enabled: false });
        }
    });

    it('answers enabled: false with QCLI_EVENT_STATS=0', async () => {
        vi.stubEnv('QCLI_EVENT_STATS', '0');
        try {
            const cli = server();
            expect((await request(cli.app).get(`${E}/stats`).expect(200)).body).toEqual({ enabled: false });
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('history?subscriber= says that the memory transport does not record deliveries', async () => {
        const cli = server();
        cli.eventBus.subscribe('a:*', () => undefined, { group: 'test.fine', source: 'shop' });
        await cli.startEvents();
        const body = (await request(cli.app).get(`${E}/history?subscriber=test.fine`).expect(200)).body;
        expect(body).toEqual({ items: [], total: 0, recorded: false });
        await request(cli.app).get(`${E}/history?subscriber=nothing`).expect(404);
    });

    it('the command events stats prints the same numbers', async () => {
        const cli = server();
        cli.eventBus.subscribe('order:*', () => undefined, { source: 'shop', title: 'Counts orders' });
        await cli.eventBus.publish('order:created', {});
        const table = await runCommand(cli, 'events stats');
        expect(table.status).toBe(200);
        expect(table.plain).toContain('order:created');
        expect(table.plain).toContain('Counts orders');
        const json = JSON.parse((await runCommand(cli, 'events stats --json')).plain);
        expect(json.enabled).toBe(true);
        expect(json.totals.published).toBeGreaterThanOrEqual(1);
        const type = JSON.parse((await runCommand(cli, 'events stats --type order:created --json')).plain);
        expect(type).toMatchObject({ type: 'order:created', published: 1 });
        const sub = JSON.parse((await runCommand(cli, 'events stats --subscriber shop~order%3A%2A --json')).plain);
        expect(sub).toMatchObject({ key: 'shop~order%3A%2A', delivered: 1 });
        expect((await runCommand(cli, 'events stats --type nobody:knows')).plain).toContain('no event type');
    });

    it('the command needs events:admin', async () => {
        const cli = server({});
        const { tokens } = await protect(cli, { reader: ['events:read'] });
        const denied = await runCommand(cli, 'events stats', tokens.reader);
        expect(denied.plain + JSON.stringify(denied.body)).toMatch(/events:admin|forbidden|permission/i);
        expect(denied.exitCode).not.toBe(0);
    });
});

describe('GET /events/subscribers lists one entry per key', () => {
    it('two subscriptions of one source and pattern are one entry with their count', async () => {
        const cli = createCliServer({ allowAnonymousAdmin: true });
        try {
            cli.eventBus.subscribe('user:*', () => undefined, { source: 'cache', title: 'Forgets cached sign-ins', system: true });
            cli.eventBus.subscribe('user:*', () => undefined, { source: 'cache', title: 'Drops the cached list', system: true });
            cli.eventBus.subscribe('user:*', () => undefined, { source: 'other' });
            const body = (await request(cli.app).get(`${E}/subscribers?q=user:*&size=100`).expect(200)).body as { items: Array<{ key: string; title?: string; count?: number }>; total: number };
            const cache = body.items.filter((i) => i.key === 'cache~user%3A%2A');
            expect(cache).toHaveLength(1);
            expect(cache[0].count).toBe(2);
            expect(cache[0].title).toBe('Forgets cached sign-ins');
            expect(body.items.find((i) => i.key === 'other~user%3A%2A')!.count).toBeUndefined();
        } finally {
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
            cli.eventBus.stats?.stop();
        }
    });
});


describe('internal traffic in the numbers (contract 27)', () => {
    const T0 = 1_700_000_000_000;

    it('the 50 busiest history keeps declared non-internal types in preference to internal ones', () => {
        const stats = new CliEventStats(T0);
        stats.declared = () => true;
        stats.internal = (type) => type.startsWith('int:');
        for (let i = 0; i < 30; i++) for (let n = 0; n < 100; n++) stats.publish(`int:${i}`, T0);
        for (let i = 0; i < 45; i++) stats.publish(`pub:${i}`, T0);
        stats.sample({ now: T0 + 10_000, gauges: noGauges });
        const t = Math.floor(T0 / 1000);
        const has = (type: string) => stats.history('type', type, { from: t, to: t + 100, step: 10 }) !== undefined;
        expect(Array.from({ length: 45 }, (_, i) => has(`pub:${i}`)).every(Boolean)).toBe(true);
        expect(Array.from({ length: 30 }, (_, i) => has(`int:${i}`)).filter(Boolean)).toHaveLength(BUSIEST_PER_INTERVAL - 45);
    });

    it('a local event is not published traffic: no counter, no total', async () => {
        const bus = new CliEventBus();
        let seen = 0;
        bus.subscribe('log:*', () => void seen++, { source: 'core' });
        await bus.publish('log:entry', { level: 'INFO' }, undefined, { local: true });
        await bus.publish('real:event');
        expect(seen).toBe(1);
        expect(bus.stats!.typeCounter('log:entry')).toBeUndefined();
        expect(bus.stats!.totalsOf()).toMatchObject({ published: 1, delivered: 0 });
        expect(bus.stats!.typeCounter('real:event')).toMatchObject({ published: 1 });
    });

    it('rows carry internal for a declared internal type, ?internal=0 leaves them out of types but not out of the totals', async () => {
        const cli = createCliServer({ allowAnonymousAdmin: true });
        try {
            for (let i = 0; i < 5; i++) await cli.eventBus.publish('server:heartbeat', { n: i });
            await cli.eventBus.publish('order:created', {});
            const all = (await request(cli.app).get(`${E}/stats?types=100`).expect(200)).body;
            const rowOf = (body: { types: Array<{ type: string; internal?: boolean }> }, type: string) => body.types.find((t) => t.type === type);
            expect(rowOf(all, 'server:heartbeat')).toMatchObject({ published: 5, internal: true });
            expect(rowOf(all, 'order:created')).toBeDefined();
            expect(rowOf(all, 'order:created')!.internal).toBeUndefined();
            for (const q of ['internal=0', 'internal=false']) {
                const body = (await request(cli.app).get(`${E}/stats?types=100&${q}`).expect(200)).body;
                expect(rowOf(body, 'server:heartbeat')).toBeUndefined();
                expect(rowOf(body, 'order:created')).toBeDefined();
                expect(body.totals.published).toBe(all.totals.published);
            }
            const kept = (await request(cli.app).get(`${E}/stats?types=100&internal=1`).expect(200)).body;
            expect(rowOf(kept, 'server:heartbeat')).toBeDefined();
            await request(cli.app).get(`${E}/stats?internal=maybe`).expect(400);
            const one = (await request(cli.app).get(`${E}/types/server:heartbeat/stats`).expect(200)).body;
            expect(one).toMatchObject({ type: 'server:heartbeat', internal: true });
        } finally {
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
            cli.eventBus.stats?.stop();
        }
    });
});
