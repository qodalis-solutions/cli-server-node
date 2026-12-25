/** Groups are the queues (contract 28): declarations, `GET /events/groups`, rate, pause, purge, scheduled events and the shared vectors. */
import { describe, it, expect, afterEach, vi } from 'vitest';
import request from 'supertest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { EVENT_GROUP_DECLARATIONS, EventTokenBucket, type CliEventGroupStats, type CliEventTransportStats } from '@qodalis/cli-server-abstractions';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliEventBus } from '../services/cli-event-bus';
import { MemoryEventTransport } from '../events/memory-event-transport';
import { CliFlowsBuilder } from '../../plugins/flows/index';
import { CliJobsBuilder } from '../../plugins/jobs/index';
import { V1, protect } from './command-test-helpers';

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
        const first = await request(cli.app).post(`${E}/groups/w.work/dead-letters/replay-all`).expect(200);
        expect(first.body).toEqual({ group: 'w.work', count: 500, more: true });
        const second = await request(cli.app).post(`${E}/groups/w.work/dead-letters/replay-all`).expect(200);
        expect(second.body).toEqual({ group: 'w.work', count: 200, more: false });
        await cli.eventBus.idle();
        expect(ran).toHaveLength(700);
        failing = true;
        for (let i = 0; i < 600; i++) await cli.eventBus.publish('w:job', { n: i });
        await cli.eventBus.idle();
        expect((await request(cli.app).post(`${E}/groups/w.work/dead-letters/discard-all`).expect(200)).body).toEqual({ group: 'w.work', count: 500, more: true });
        expect((await request(cli.app).post(`${E}/groups/w.work/dead-letters/discard-all`).expect(200)).body).toEqual({ group: 'w.work', count: 100, more: false });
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
        const operated = audits.filter((a) => a.event.startsWith('events.group.'));
        expect(operated.map((a) => [a.event, a.username, a.details])).toEqual([
            ['events.group.pause', 'operator', 'w.work running -> paused'],
            ['events.group.resume', 'operator', 'w.work paused -> running'],
            ['events.group.purge', 'operator', 'w.work 0'],
            ['events.group.replay-all', 'operator', 'w.work 0'],
            ['events.group.discard-all', 'operator', 'w.work 0'],
        ]);
    });
});
