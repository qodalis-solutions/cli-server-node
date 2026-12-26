/** Groups are the queues (contract 28): declarations, `GET /events/groups`, rate, pause, purge, scheduled events and the shared vectors. */
import { describe, it, expect, afterEach, vi } from 'vitest';
import request from 'supertest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { EVENT_GROUP_DECLARATIONS, EventTokenBucket, releaseScheduledEvent, resolveEventDelay, type CliEvent, type CliEventGroupStats, type CliEventTransportStats } from '@qodalis/cli-server-abstractions';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliEventBus } from '../services/cli-event-bus';
import { MemoryEventTransport } from '../events/memory-event-transport';
import { CliFlowsBuilder } from '../../plugins/flows/index';
import { CliJobsBuilder } from '../../plugins/jobs/index';
import { V1, protect, runCommand } from './command-test-helpers';
import Database from 'better-sqlite3';
import { CliDatabases, CliMigrationRunner, sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import { createPublishEventStep } from '../../plugins/flows/steps/publish-event';

const E = `${V1}/events`;
const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-26-event-queues-vectors.json'), 'utf8'));

const open: CliServerResult[] = [];
afterEach(async () => {
    for (const cli of open.splice(0)) {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
});
const server = () => {
    const cli = createCliServer({ allowAnonymousAdmin: true });
    open.push(cli);
    return cli;
};

describe('the vectors shared with the Python and .NET servers', () => {
    for (const c of vectors.tokenBucket as Array<{ name: string; ratePerSecond: number; steps: Array<{ at: number; take: number; expect: number; msUntilToken?: number }> }>) {
        it(`token bucket: ${c.name}`, () => {
            const bucket = new EventTokenBucket(c.ratePerSecond, 0);
            for (const s of c.steps) {
                expect(bucket.take(s.take, s.at)).toBe(s.expect);
                if (s.msUntilToken !== undefined) expect(bucket.msUntilToken(s.at)).toBe(s.msUntilToken);
            }
        });
    }
    for (const c of vectors.scheduledValidation.cases as Array<{ name: string; input: { notBefore?: unknown; delaySeconds?: unknown }; expected: { ok: boolean; notBefore?: string; code?: string } }>) {
        it(`scheduled validation: ${c.name}`, () => {
            const got = resolveEventDelay(c.input, Date.parse(vectors.scheduledValidation.now));
            expect(got).toMatchObject(c.expected);
            if (c.expected.ok && !c.expected.notBefore) expect(got).not.toHaveProperty('notBefore');
        });
    }
    for (const c of vectors.scheduledRelease.cases as Array<{ name: string; row: never; releasedAt: string; expected: unknown }>) {
        it(`scheduled release: ${c.name}`, () => expect(releaseScheduledEvent(c.row, c.releasedAt)).toEqual(c.expected));
    }
    it('the system groups, with their purge flag and the sentence pausing them shows', () => {
        const declared = Object.entries(EVENT_GROUP_DECLARATIONS).map(([group, d]) => ({ group, ...d }));
        expect(declared).toEqual(vectors.systemGroups);
    });
});

describe('group declarations', () => {
    it('purge, pauseEffect and ratePerSecond are kept and listed; a plugin outside @qodalis cannot claim system', async () => {
        const cli = server();
        cli.eventBus.subscribe('mail:*', () => undefined, { group: 'mail.deliveries', title: 'Sends mail', ratePerSecond: 2, purge: false, pauseEffect: 'No mail is sent', maxAttempts: 3, parallel: 4 } as never);
        cli.eventBus.subscribe('x:*', () => undefined, { group: 'acme.things', system: true, source: 'acme-plugin' } as never);
        await cli.startEvents();
        const groups = (await request(cli.app).get(`${E}/groups`).expect(200)).body.items as Array<Record<string, unknown>>;
        expect(groups.find((g) => g.group === 'mail.deliveries')).toEqual({
            group: 'mail.deliveries', pattern: 'mail:*', source: 'core', title: 'Sends mail', purge: false, pauseEffect: 'No mail is sent', state: 'running', durable: false,
            parallel: 4, ratePerSecond: 2, maxAttempts: 3, pending: 0, inFlight: 0, dead: 0, consumers: 1,
        });
        expect(groups.find((g) => g.group === 'acme.things')).not.toHaveProperty('system');
        expect((await request(cli.app).get(`${E}/groups?q=mail`).expect(200)).body.total).toBe(1);
    });

    it('rejects a rate outside 0.1 to 1000', () => {
        const bus = new CliEventBus();
        for (const rate of [0, 0.05, 1001, Number.NaN]) expect(() => bus.subscribe('a:*', () => undefined, { group: 'a.b', ratePerSecond: rate })).toThrow(/ratePerSecond/);
        expect(() => bus.subscribe('a:*', () => undefined, { group: 'a.c', ratePerSecond: 0.1 })).not.toThrow();
    });

    it('a copy\'s own broadcast group (instance.*) is never listed and is unknown to every action', async () => {
        class WithInstance extends MemoryEventTransport {
            async stats(): Promise<CliEventTransportStats> {
                const s = await super.stats();
                const instance: CliEventGroupStats = { group: 'instance.0b1c2d3e-aaaa', pattern: '*', source: 'core', pending: 0, inFlight: 0, dead: 0 };
                return { ...s, groups: [...s.groups, instance] };
            }
        }
        const bus = new CliEventBus({ transport: new WithInstance() });
        bus.subscribe('a:*', () => undefined, { group: 'a.b' });
        await bus.start();
        expect((await bus.listGroups()).map((g) => g.group)).toEqual(['a.b']);
        expect(await bus.findGroup('instance.0b1c2d3e-aaaa')).toBeUndefined();
        expect(await bus.findGroup('a.b')).toBeDefined();
        await bus.stop();
    });

    it('a transport registers a group without consuming it: it is listed, nobody takes its events', async () => {
        const transport = new MemoryEventTransport();
        let handled = 0;
        const bus = new CliEventBus({ transport });
        await bus.start();
        await transport.addGroup({ name: 'a.b', pattern: 'a:*', maxAttempts: 5, source: 'core', handler: () => void handled++, consume: false });
        await bus.publish('a:one');
        expect(handled).toBe(0);
        expect((await transport.stats()).groups).toEqual([expect.objectContaining({ group: 'a.b', pending: 1 })]);
        // a copy that consumes it takes what waited
        await transport.addGroup({ name: 'a.b', pattern: 'a:*', maxAttempts: 5, source: 'core', handler: () => void handled++ });
        await bus.idle();
        expect(handled).toBe(1);
        await bus.stop();
    });
});

describe('the groups the server needs are flagged system', () => {
    it('flows.triggers, flows.waits and jobs.events are system groups with their pause sentence; identity.links is not purgeable', async () => {
        const cli = createCliServer({ allowAnonymousAdmin: true });
        open.push(cli);
        const flows = new CliFlowsBuilder().useMemory().setConsoleDir(false).setTaskSweep(0).setSettings(() => ({ maxParallelRuns: 10, workerIntervalMs: 50 })).build();
        cli.mountPlugin(flows);
        cli.mountPlugin(new CliJobsBuilder().build(cli.eventBus));
        await flows.ready;
        await cli.startEvents();
        const groups = (await request(cli.app).get(`${E}/groups?size=100`).expect(200)).body.items as Array<{ group: string; system?: boolean; purge: boolean; pauseEffect?: string }>;
        for (const name of ['flows.triggers', 'flows.waits', 'jobs.events']) {
            const d = EVENT_GROUP_DECLARATIONS[name];
            expect(groups.find((g) => g.group === name), name).toMatchObject({ system: true, purge: d.purge, pauseEffect: d.pauseEffect });
        }
        await flows.dispose();
    });
});

describe('rate limit on the memory transport', () => {
    afterEach(() => vi.useRealTimers());

    it('2 per second starts two deliveries now and then one every half second, in order', async () => {
        vi.useFakeTimers();
        const bus = new CliEventBus({ transport: new MemoryEventTransport() });
        const handled: number[] = [];
        bus.subscribe('w:*', (e) => void handled.push(e.data.n as number), { group: 'w.rate', ratePerSecond: 2, parallel: 100 });
        await bus.start();
        for (let i = 0; i < 10; i++) await bus.publish('w:job', { n: i });
        expect(handled).toEqual([0, 1]);
        await vi.advanceTimersByTimeAsync(500);
        expect(handled).toEqual([0, 1, 2]);
        await vi.advanceTimersByTimeAsync(500);
        expect(handled).toEqual([0, 1, 2, 3]);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(handled).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
        expect((await bus.listGroups())[0]).toMatchObject({ dead: 0, pending: 0, ratePerSecond: 2 });
        await bus.stop();
    });

    it('0.1 per second never loses a delivery: one now, the next after ten seconds, none dead', async () => {
        vi.useFakeTimers();
        const bus = new CliEventBus({ transport: new MemoryEventTransport() });
        const handled: number[] = [];
        bus.subscribe('w:*', (e) => void handled.push(e.data.n as number), { group: 'w.slow', ratePerSecond: 0.1 });
        await bus.start();
        for (let i = 0; i < 3; i++) await bus.publish('w:job', { n: i });
        expect(handled).toEqual([0]);
        await vi.advanceTimersByTimeAsync(9_900);
        expect(handled).toEqual([0]);
        await vi.advanceTimersByTimeAsync(200);
        expect(handled).toEqual([0, 1]);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(handled).toEqual([0, 1, 2]);
        expect((await bus.listGroups())[0]).toMatchObject({ dead: 0, pending: 0 });
        await bus.stop();
    });

    it('a batch group takes as many events as it has tokens', async () => {
        vi.useFakeTimers();
        const bus = new CliEventBus({ transport: new MemoryEventTransport() });
        const sizes: number[] = [];
        bus.subscribeBatch('w:*', (events) => void sizes.push(events.length), { group: 'w.batch', ratePerSecond: 5, maxBatch: 50 });
        await bus.start();
        await Promise.all(Array.from({ length: 12 }, (_, i) => bus.publish('w:job', { n: i })));
        await vi.advanceTimersByTimeAsync(0);
        expect(sizes.reduce((a, b) => a + b, 0)).toBe(5);
        await vi.advanceTimersByTimeAsync(1000);
        expect(sizes.reduce((a, b) => a + b, 0)).toBe(10);
        await vi.advanceTimersByTimeAsync(1000);
        expect(sizes.reduce((a, b) => a + b, 0)).toBe(12);
        await bus.stop();
    });
});

describe('pause and resume', () => {
    afterEach(() => vi.useRealTimers());

    it('memory: a paused group starts nothing new, what runs finishes, resume delivers the rest in order; other groups still get the events', async () => {
        const bus = new CliEventBus({ transport: new MemoryEventTransport() });
        const handled: number[] = [];
        const other: number[] = [];
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        bus.subscribe('w:*', async (e) => {
            if (e.data.n === 0) await gate;
            handled.push(e.data.n as number);
        }, { group: 'w.work', parallel: 5 });
        bus.subscribe('w:*', (e) => void other.push(e.data.n as number), { group: 'w.other' });
        await bus.start();
        await bus.publish('w:job', { n: 0 });
        expect(await bus.setGroupState('w.work', 'paused')).toEqual({ state: 'paused', previous: 'running', durable: false });
        for (let i = 1; i <= 3; i++) await bus.publish('w:job', { n: i });
        expect(other).toEqual([0, 1, 2, 3]);
        expect(handled).toEqual([]);
        let info = (await bus.listGroups()).find((g) => g.group === 'w.work')!;
        expect(info).toMatchObject({ state: 'paused', pending: 3, inFlight: 1, durable: false });
        release();
        await bus.idle();
        expect(handled).toEqual([0]); // what was running finished
        await bus.setGroupState('w.work', 'running');
        await bus.idle();
        expect(handled).toEqual([0, 1, 2, 3]);
        info = (await bus.listGroups()).find((g) => g.group === 'w.work')!;
        expect(info).toMatchObject({ state: 'running', pending: 0, dead: 0 });
        await bus.stop();
    });

    it('memory: a paused batch group is not drained; a retry that comes due while paused waits for the resume', async () => {
        vi.useFakeTimers();
        const bus = new CliEventBus({ transport: new MemoryEventTransport() });
        const sizes: number[] = [];
        bus.subscribeBatch('b:*', (events) => void sizes.push(events.length), { group: 'b.batch' });
        let attempts = 0;
        bus.subscribe('r:*', () => {
            if (++attempts === 1) throw new Error('boom');
        }, { group: 'r.retry' });
        await bus.start();
        await bus.setGroupState('b.batch', 'paused');
        await bus.publish('b:one');
        await bus.publish('b:two');
        await vi.advanceTimersByTimeAsync(1000);
        expect(sizes).toEqual([]);
        await bus.setGroupState('b.batch', 'running');
        await vi.advanceTimersByTimeAsync(0);
        expect(sizes).toEqual([2]);
        // the failed delivery is retried after 5 s; paused then, it waits and is not dead-lettered
        await bus.publish('r:one');
        expect(attempts).toBe(1);
        await bus.setGroupState('r.retry', 'paused');
        await vi.advanceTimersByTimeAsync(6000);
        expect(attempts).toBe(1);
        await bus.setGroupState('r.retry', 'running');
        await vi.advanceTimersByTimeAsync(0);
        expect(attempts).toBe(2);
        await bus.stop();
    });

    it('an instance group cannot be paused (404) and neither can an unknown one; a transport without pause answers 409', async () => {
        class NoPause extends MemoryEventTransport {
            setGroupState = undefined as never;
        }
        const bus = new CliEventBus({ transport: new NoPause() });
        bus.subscribe('a:*', () => undefined, { group: 'a.b' });
        await bus.start();
        await expect(bus.setGroupState('instance.abc', 'paused')).rejects.toMatchObject({ status: 404, code: 'unknown_group' });
        await expect(bus.setGroupState('no.such', 'paused')).rejects.toMatchObject({ status: 404, code: 'unknown_group' });
        await expect(bus.setGroupState('a.b', 'paused')).rejects.toMatchObject({ status: 409, code: 'not_supported_by_transport' });
        await bus.stop();
    });
});

describe('purge, replay all, discard all and the routes that operate a group', () => {
    const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    it('purge drops the pending deliveries of this group only: other groups, the one in flight and the dead letters stay', async () => {
        const cli = server();
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const done: number[] = [];
        const other: number[] = [];
        cli.eventBus.subscribe('w:*', async (e) => {
            if (e.data.n === 100) throw new Error('boom');
            if (e.data.n === 0) await gate;
            done.push(e.data.n as number);
        }, { group: 'w.work', maxAttempts: 1, parallel: 1 });
        cli.eventBus.subscribe('w:*', (e) => void other.push(e.data.n as number), { group: 'w.other' });
        await cli.startEvents();
        await cli.eventBus.publish('w:job', { n: 100 }); // a dead letter
        await sleep(20);
        await cli.eventBus.publish('w:job', { n: 0 }); // in flight (blocks the slot)
        for (let i = 1; i <= 4; i++) await cli.eventBus.publish('w:job', { n: i });
        await sleep(20);
        const res = await request(cli.app).post(`${E}/groups/w.work/purge`).expect(200);
        expect(res.body).toEqual({ group: 'w.work', purged: 4 });
        release();
        await cli.eventBus.idle();
        expect(done).toEqual([0]); // the in flight one finished, the four purged ones never ran
        expect(other).toEqual([100, 0, 1, 2, 3, 4]);
        const g = (await request(cli.app).get(`${E}/groups`).expect(200)).body.items.find((i: { group: string }) => i.group === 'w.work');
        expect(g).toMatchObject({ pending: 0, inFlight: 0, dead: 1 });
    });

    it('a group that declares purge: false answers 409 not_purgeable; a system group needs confirm=<group>; an instance group is 404', async () => {
        const cli = server();
        cli.eventBus.subscribe('i:*', () => undefined, { group: 'identity.links', ...{ system: true, purge: false, pauseEffect: 'Links stay' } });
        cli.eventBus.subscribe('j:*', () => undefined, { group: 'jobs.events', system: true });
        await cli.startEvents();
        const purge = await request(cli.app).post(`${E}/groups/identity.links/purge?confirm=identity.links`).expect(409);
        expect(purge.body.code).toBe('not_purgeable');
        const noConfirm = await request(cli.app).post(`${E}/groups/jobs.events/pause`).expect(409);
        expect(noConfirm.body.code).toBe('confirm_required');
        await request(cli.app).post(`${E}/groups/jobs.events/pause?confirm=other`).expect(409);
        const paused = await request(cli.app).post(`${E}/groups/jobs.events/pause?confirm=jobs.events`).expect(200);
        expect(paused.body).toMatchObject({ group: 'jobs.events', state: 'paused', previous: 'running', durable: false });
        const resumed = await request(cli.app).post(`${E}/groups/jobs.events/resume`).send({ confirm: 'jobs.events' }).expect(200);
        expect(resumed.body.state).toBe('running');
        const gone = await request(cli.app).post(`${E}/groups/instance.0b1c/pause`).expect(404);
        expect(gone.body.code).toBe('unknown_group');
        await request(cli.app).post(`${E}/groups/no.such/purge`).expect(404);
    });

    it('pause answers the group\'s pauseEffect so the Console can show it', async () => {
        const cli = server();
        cli.eventBus.subscribe('w:*', () => undefined, { group: 'w.work', pauseEffect: 'No work is done' });
        await cli.startEvents();
        expect((await request(cli.app).post(`${E}/groups/w.work/pause`).expect(200)).body).toEqual({ group: 'w.work', state: 'paused', previous: 'running', durable: false, pauseEffect: 'No work is done' });
    });

    it('replay all and discard all act on 500 dead letters per call and say whether more are left', async () => {
        const cli = server();
        let failing = true;
        const ran: string[] = [];
        cli.eventBus.subscribe('w:*', (e) => {
            if (failing) throw new Error('boom');
            ran.push(e.id);
        }, { group: 'w.work', maxAttempts: 1, parallel: 100 });
        await cli.startEvents();
        for (let i = 0; i < 700; i++) await cli.eventBus.publish('w:job', { n: i });
        await cli.eventBus.idle();
        const info = (id: string) => request(cli.app).get(`${E}/groups`).expect(200).then((r) => r.body.items.find((g: { group: string }) => g.group === id));
        expect(await info('w.work')).toMatchObject({ dead: 700 });
        failing = false;
        await new Promise((resolve) => setTimeout(resolve, 5));
        const first = await request(cli.app).post(`${E}/groups/w.work/dead-letters/replay-all`).expect(200);
        expect(first.body).toEqual({ group: 'w.work', count: 500, more: true, before: expect.any(String) });
        const second = await request(cli.app).post(`${E}/groups/w.work/dead-letters/replay-all?before=${encodeURIComponent(first.body.before)}`).expect(200);
        expect(second.body).toEqual({ group: 'w.work', count: 200, more: false, before: first.body.before });
        await cli.eventBus.idle();
        expect(ran).toHaveLength(700);
        failing = true;
        for (let i = 0; i < 600; i++) await cli.eventBus.publish('w:job', { n: i });
        await cli.eventBus.idle();
        await new Promise((resolve) => setTimeout(resolve, 5));
        const discarded = (await request(cli.app).post(`${E}/groups/w.work/dead-letters/discard-all`).expect(200)).body;
        expect(discarded).toEqual({ group: 'w.work', count: 500, more: true, before: expect.any(String) });
        expect((await request(cli.app).post(`${E}/groups/w.work/dead-letters/discard-all?before=${encodeURIComponent(discarded.before)}`).expect(200)).body).toEqual({ group: 'w.work', count: 100, more: false, before: discarded.before });
        expect(await info('w.work')).toMatchObject({ dead: 0 });
    });

    it('operating needs events:operate: 403 with events:admin alone; every action is audited with who, group and the count or the states', async () => {
        const cli = createCliServer({});
        open.push(cli);
        const audits: Array<{ event: string; username?: string; details?: string }> = [];
        cli.builder.setConfigAuditStore({ log: async (entry: never) => void audits.push(entry) } as never);
        cli.eventBus.subscribe('w:*', () => undefined, { group: 'w.work' });
        const { tokens } = await protect(cli, {
            adminOnly: ['commands:execute', 'events:read', 'events:admin'],
            operator: ['commands:execute', 'events:read', 'events:admin', 'events:operate'],
        });
        await cli.startEvents();
        for (const path of ['pause', 'resume', 'purge', 'dead-letters/replay-all', 'dead-letters/discard-all']) {
            const denied = await request(cli.app).post(`${E}/groups/w.work/${path}`).set(bearer(tokens.adminOnly)).expect(403);
            expect(denied.body.error).toContain('events:operate');
        }
        // reading is events:admin
        await request(cli.app).get(`${E}/groups`).set(bearer(tokens.adminOnly)).expect(200);
        await request(cli.app).post(`${E}/groups/w.work/pause`).set(bearer(tokens.operator)).expect(200);
        await request(cli.app).post(`${E}/groups/w.work/resume`).set(bearer(tokens.operator)).expect(200);
        await request(cli.app).post(`${E}/groups/w.work/purge`).set(bearer(tokens.operator)).expect(200);
        await request(cli.app).post(`${E}/groups/w.work/dead-letters/replay-all`).set(bearer(tokens.operator)).expect(200);
        await request(cli.app).post(`${E}/groups/w.work/dead-letters/discard-all`).set(bearer(tokens.operator)).expect(200);
        // The refused attempts of the first loop are audited too (contract 30)
        const operated = audits.filter((a) => a.event.startsWith('events.group.'));
        expect(operated.slice(0, 5).map((a) => [a.event, a.username, a.details])).toEqual(
            ['pause', 'resume', 'purge', 'replay-all', 'discard-all'].map((action) => [`events.group.${action}`, 'adminOnly', 'w.work refused forbidden']),
        );
        expect(operated.slice(5).map((a) => [a.event, a.username, a.details])).toEqual([
            ['events.group.pause', 'operator', 'w.work running -> paused'],
            ['events.group.resume', 'operator', 'w.work paused -> running'],
            ['events.group.purge', 'operator', 'w.work 0'],
            ['events.group.replay-all', 'operator', 'w.work 0'],
            ['events.group.discard-all', 'operator', 'w.work 0'],
        ]);
    });
});

describe('delayed events on the memory transport', () => {
    afterEach(() => vi.useRealTimers());
    const T0 = '2026-12-26T10:00:00.000Z';

    it('nothing sees a delayed event before it is due; then it is an ordinary event: same id, timestamp = release time, requestedAt = the request', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(T0));
        const bus = new CliEventBus();
        const broadcast: CliEvent[] = [];
        const grouped: CliEvent[] = [];
        bus.subscribe('m:*', (e) => void broadcast.push(e));
        bus.subscribe('m:*', (e) => void grouped.push(e), { group: 'm.work' });
        await bus.start();
        await bus.publish('m:later', { a: 1 }, undefined, { notBefore: '2026-12-26T10:00:03Z' });
        expect(broadcast).toEqual([]);
        expect(bus.history()).toEqual([]);
        expect(grouped).toEqual([]);
        const waiting = await bus.listScheduled('m:*', 1, 10);
        expect(waiting).toMatchObject({ total: 1, items: [{ type: 'm:later', notBefore: '2026-12-26T10:00:03.000Z', requestedAt: T0, source: 'core', hops: 0, data: { a: 1 } }] });
        expect(await bus.scheduledCounts()).toEqual({ 'm:later': 1 });
        // due at 3 s, released by the sweep at 5 s: never early, at most one sweep late
        await vi.advanceTimersByTimeAsync(4_000);
        expect(broadcast).toEqual([]);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(broadcast).toHaveLength(1);
        expect(grouped).toHaveLength(1);
        expect(broadcast[0]).toMatchObject({ id: waiting.items[0].id, type: 'm:later', timestamp: '2026-12-26T10:00:05.000Z', requestedAt: T0, data: { a: 1 } });
        expect(bus.history().map((e) => e.id)).toEqual([waiting.items[0].id]);
        expect((await bus.listScheduled(undefined, 1, 10)).total).toBe(0);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(broadcast).toHaveLength(1); // released once
        await bus.stop();
    });

    it('a release long after the request carries the release time, so a broadcast over 5 minutes old would not be dropped', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(T0));
        const bus = new CliEventBus();
        const seen: CliEvent[] = [];
        bus.subscribe('m:*', (e) => void seen.push(e));
        await bus.start();
        await bus.publish('m:later', {}, undefined, { notBefore: '2026-12-26T10:10:00Z' });
        await vi.advanceTimersByTimeAsync(10 * 60_000 + 5_000);
        expect(seen).toHaveLength(1);
        expect(Date.parse(seen[0].timestamp) - Date.parse(seen[0].requestedAt!)).toBeGreaterThanOrEqual(600_000);
        expect(Date.now() - Date.parse(seen[0].timestamp)).toBeLessThanOrEqual(5_000);
        await bus.stop();
    });

    it('a row whose publish failed stays and is retried by the next sweep', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(T0));
        let failures = 1;
        class Flaky extends MemoryEventTransport {
            async publish(events: CliEvent[]): Promise<void> {
                if (failures-- > 0) throw new Error('the broker is away');
                return super.publish(events);
            }
        }
        const bus = new CliEventBus({ transport: new Flaky(), scheduledSweepMs: 1000 });
        const seen: CliEvent[] = [];
        bus.subscribe('m:*', (e) => void seen.push(e));
        await bus.start();
        await bus.publish('m:later', {}, undefined, { notBefore: '2026-12-26T10:00:01Z' });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(seen).toEqual([]);
        expect((await bus.listScheduled(undefined, 1, 10)).total).toBe(1);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(seen).toHaveLength(1);
        expect((await bus.listScheduled(undefined, 1, 10)).total).toBe(0);
        await bus.stop();
    });

    it('refuses what it cannot keep: more than 7 days, a local event, a transport without a store, too many scheduled', async () => {
        const bus = new CliEventBus();
        await bus.start();
        const future = (ms: number) => new Date(Date.now() + ms).toISOString();
        await expect(bus.publishChecked('m:x', {}, undefined, { notBefore: future(8 * 86_400_000) })).rejects.toMatchObject({ status: 400, code: 'invalid_event' });
        await expect(bus.publishChecked('m:x', {}, undefined, { notBefore: '2026-12-26T18:00:00' })).rejects.toMatchObject({ status: 400, code: 'invalid_event' });
        await expect(bus.publishChecked('m:x', {}, undefined, { notBefore: future(60_000), local: true })).rejects.toMatchObject({ status: 400, code: 'invalid_event' });
        const store = bus.scheduledStore!;
        Object.assign(store, { limit: 2 });
        await bus.publishChecked('m:x', {}, undefined, { notBefore: future(60_000) });
        await bus.publishChecked('m:x', {}, undefined, { notBefore: future(60_000) });
        await expect(bus.publishChecked('m:x', {}, undefined, { notBefore: future(60_000) })).rejects.toMatchObject({ status: 429, code: 'too_many_scheduled' });
        // `publish` never rejects: the refusal is logged, nothing is scheduled
        await expect(bus.publish('m:x', {}, undefined, { notBefore: future(60_000) })).resolves.toBeUndefined();
        expect((await bus.listScheduled(undefined, 1, 10)).total).toBe(2);
        await bus.stop();

        class Durable extends MemoryEventTransport {
            readonly durable = true as never;
        }
        const durable = new CliEventBus({ transport: new Durable() });
        await durable.start();
        await expect(durable.publishChecked('m:x', {}, undefined, { notBefore: future(60_000) })).rejects.toMatchObject({ status: 409, code: 'delay_needs_database' });
        // a time that is not ahead is an ordinary publish, on any transport
        await expect(durable.publishChecked('m:x', {}, undefined, { notBefore: '2020-01-01T00:00:00Z' })).resolves.toBeUndefined();
        await durable.stop();
    });

    it('is counted as published when released, not when asked for', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(T0));
        const bus = new CliEventBus();
        await bus.start();
        await bus.publish('m:later', {}, undefined, { notBefore: '2026-12-26T10:00:03Z' });
        expect(bus.stats!.typeCounter('m:later')?.published ?? 0).toBe(0);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(bus.stats!.typeCounter('m:later')?.published).toBe(1);
        await bus.stop();
    });

    it('the HTTP route: delaySeconds or notBefore, never both; list, cancel (events:operate) and a 404 for one that went out', async () => {
        const cli = createCliServer({});
        open.push(cli);
        const audits: Array<{ event: string; details?: string }> = [];
        cli.builder.setConfigAuditStore({ log: async (entry: never) => void audits.push(entry) } as never);
        const { tokens } = await protect(cli, {
            publisher: ['commands:execute', 'events:read', 'events:publish', 'events:admin'],
            operator: ['commands:execute', 'events:read', 'events:publish', 'events:admin', 'events:operate'],
        });
        await cli.startEvents();
        const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
        const both = await request(cli.app).post(`${E}/publish`).set(bearer(tokens.publisher)).send({ type: 'm:later', delaySeconds: 30, notBefore: new Date(Date.now() + 60_000).toISOString() }).expect(400);
        expect(both.body.code).toBe('invalid_event');
        await request(cli.app).post(`${E}/publish`).set(bearer(tokens.publisher)).send({ type: 'm:later', delaySeconds: 99_999_999 }).expect(400);
        const made = await request(cli.app).post(`${E}/publish`).set(bearer(tokens.publisher)).send({ type: 'm:later', data: { k: 1 }, delaySeconds: 3600 }).expect(201);
        expect(made.body).toMatchObject({ type: 'm:later', notBefore: expect.any(String) });
        const listed = (await request(cli.app).get(`${E}/scheduled?type=m:*`).set(bearer(tokens.publisher)).expect(200)).body;
        expect(listed).toMatchObject({ total: 1, items: [{ id: made.body.id, type: 'm:later', source: 'manual', notBefore: made.body.notBefore, data: { k: 1 } }] });
        expect((await request(cli.app).get(`${E}/scheduled?type=other:*`).set(bearer(tokens.publisher)).expect(200)).body.total).toBe(0);
        await request(cli.app).delete(`${E}/scheduled/${made.body.id}`).set(bearer(tokens.publisher)).expect(403);
        await request(cli.app).delete(`${E}/scheduled/${made.body.id}`).set(bearer(tokens.operator)).expect(204);
        await request(cli.app).delete(`${E}/scheduled/${made.body.id}`).set(bearer(tokens.operator)).expect(404);
        expect(audits.map((a) => a.event)).toEqual(expect.arrayContaining(['events.publish', 'events.scheduled.cancel']));
        expect(audits.find((a) => a.event === 'events.publish')?.details).toContain('notBefore=');
    });

    it('the command: events publish --delay schedules, and a delay over 7 days is an error', async () => {
        const cli = server();
        await cli.startEvents();
        const ok = await runCommand(cli, 'events publish m:later --delay 30');
        expect(ok.exitCode).toBe(0);
        expect(ok.plain).toContain('Scheduled m:later');
        expect((await cli.eventBus.history?.length) ?? 0).toBe(0);
        const bad = await runCommand(cli, 'events publish m:later --delay 99999999');
        expect(bad.exitCode).toBe(1);
        expect(bad.plain).toContain('7 days');
    });

    it('the publish_event step: delaySeconds becomes notBefore; a refusal fails the step with its code', async () => {
        const bus = new CliEventBus();
        await bus.start();
        const step = createPublishEventStep({ eventBus: bus });
        const ctx = (config: Record<string, unknown>) => ({ config, context: { run: { correlationId: 'run-1', hops: 0 }, trigger: null } }) as never;
        const done = (await step(ctx({ event: 'm:later', delaySeconds: 30 }))) as { output: { id: string; notBefore: string } };
        expect(done.output.notBefore).toEqual(expect.any(String));
        const row = (await bus.listScheduled(undefined, 1, 10)).items[0];
        expect(row).toMatchObject({ id: done.output.id, source: 'flows', correlationId: 'run-1', hops: 1 });
        await expect(step(ctx({ event: 'm:later', delaySeconds: 99_999_999 }))).rejects.toMatchObject({ code: 'config_error' });
        class Durable extends MemoryEventTransport {
            readonly durable = true as never;
        }
        const durable = new CliEventBus({ transport: new Durable() });
        await durable.start();
        await expect(createPublishEventStep({ eventBus: durable })(ctx({ event: 'm:later', delaySeconds: 30 }))).rejects.toMatchObject({ code: 'delay_needs_database' });
        await bus.stop();
        await durable.stop();
    });
});

describe('the outbox keeps the absolute time of a delayed event', () => {
    afterEach(() => vi.useRealTimers());

    it('delaySeconds is stored as notBefore when the row is written; a row relayed after its time goes out at once, one relayed before it is scheduled', async () => {
        const bus = new CliEventBus();
        await bus.start();
        const seen: CliEvent[] = [];
        bus.subscribe('o:*', (e) => void seen.push(e));
        const db = new Database(':memory:');
        const connection = sqliteConnection(db);
        const databases = new CliDatabases();
        databases.add(new CliMigrationRunner('main', { connection, tablePrefix: 'T' }));
        databases.setEventRelay({ publish: (t, d, a, o) => bus.publishDurable(t, d, a, o) });
        const outbox = databases.outbox('main', { relayMs: 3_600_000 });
        await outbox.ready();
        const enqueue = (type: string, options: object) => connection.session(async (session) => void (await outbox.enqueue(session, type, {}, {}, options)));
        const before = Date.now();
        await enqueue('o:soon', { delaySeconds: 0.05 }); // due almost at once
        await enqueue('o:far', { delaySeconds: 3600 });
        const rows = await connection.session((session) => session.query<{ Type: string; OptionsJson: string }>('SELECT "Type", "OptionsJson" FROM "TEventOutbox" ORDER BY "Type"'));
        const far = JSON.parse(rows.find((r) => r.Type === 'o:far')!.OptionsJson);
        expect(Date.parse(far.notBefore)).toBeGreaterThanOrEqual(before + 3_600_000);
        expect(far.delaySeconds).toBeUndefined();
        expect(Date.parse(far.requestedAt)).toBeGreaterThanOrEqual(before);
        // the relay is late: the 0.05 s row is past its time and goes out at once; the other one waits in the scheduled events store
        await new Promise((r) => setTimeout(r, 120));
        expect(await outbox.relayOnce()).toBe(2);
        expect(seen.map((e) => e.type)).toEqual(['o:soon']);
        expect((await bus.listScheduled(undefined, 1, 10)).items.map((e) => e.type)).toEqual(['o:far']);
        // and the type that is both is refused when the row is written
        await expect(enqueue('o:bad', { delaySeconds: 5, notBefore: new Date(Date.now() + 9000).toISOString() })).rejects.toThrow(/not both/);
        databases.dispose();
        db.close();
        await bus.stop();
    });
});

describe('commands', () => {
    it('events groups, group pause/resume/purge with --confirm, scheduled and cancel', async () => {
        const cli = server();
        cli.eventBus.subscribe('w:*', () => undefined, { group: 'w.work', title: 'Does work', pauseEffect: 'No work is done' });
        cli.eventBus.subscribe('j:*', () => undefined, { group: 'jobs.events', system: true });
        await cli.startEvents();
        const groups = await runCommand(cli, 'events groups');
        expect(groups.exitCode).toBe(0);
        expect(groups.plain).toContain('w.work');
        expect(groups.plain).toContain('jobs.events');
        const paused = await runCommand(cli, 'events group pause w.work');
        expect(paused.exitCode).toBe(0);
        expect(paused.plain).toContain('w.work is paused');
        expect(paused.plain).toContain('No work is done');
        expect((await runCommand(cli, 'events groups --json')).plain).toContain('"state": "paused"');
        expect((await runCommand(cli, 'events group resume w.work')).exitCode).toBe(0);
        const needs = await runCommand(cli, 'events group purge jobs.events');
        expect(needs.exitCode).toBe(1);
        expect(needs.plain).toContain('confirm_required');
        expect((await runCommand(cli, 'events group purge jobs.events --confirm jobs.events')).plain).toContain('Purged 0');
        expect((await runCommand(cli, 'events group pause instance.abc')).plain).toContain('unknown_group');
        // scheduled
        await runCommand(cli, 'events publish w:later --delay 600');
        const scheduled = await runCommand(cli, 'events scheduled --json');
        const { items } = JSON.parse(scheduled.plain.slice(scheduled.plain.indexOf('{')));
        expect(items).toHaveLength(1);
        expect((await runCommand(cli, `events cancel ${items[0].id}`)).plain).toContain('Cancelled');
        expect((await runCommand(cli, `events cancel ${items[0].id}`)).exitCode).toBe(1);
        expect((await runCommand(cli, 'events scheduled')).plain).toContain('Nothing is scheduled');
    });

    it('the operating commands need events:operate; reading groups needs events:admin', async () => {
        const cli = createCliServer({});
        open.push(cli);
        cli.eventBus.subscribe('w:*', () => undefined, { group: 'w.work' });
        const { tokens } = await protect(cli, {
            reader: ['commands:execute', 'events:read'],
            admin: ['commands:execute', 'events:read', 'events:admin'],
            operator: ['commands:execute', 'events:read', 'events:admin', 'events:operate'],
        });
        await cli.startEvents();
        expect((await runCommand(cli, 'events groups', tokens.reader)).exitCode).not.toBe(0);
        expect((await runCommand(cli, 'events groups', tokens.admin)).exitCode).toBe(0);
        for (const line of ['events group pause w.work', 'events group purge w.work', 'events cancel x']) {
            const denied = await runCommand(cli, line, tokens.admin);
            expect(`${denied.status}:${denied.exitCode}:${denied.plain}`, line).toMatch(/events:operate|403|forbidden/);
        }
        expect((await runCommand(cli, 'events group pause w.work', tokens.operator)).exitCode).toBe(0);
    });
});
