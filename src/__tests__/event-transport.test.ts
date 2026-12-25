/** The bus over a transport (contract 4): groups, retries, dead letters, local events, held events, history. */
import { describe, it, expect, vi } from 'vitest';
import { eventRetryDelay, type CliEvent, type CliEventGroup, type CliEventTransportHost, type ICliEventTransport } from '@qodalis/cli-server-abstractions';
import express from 'express';
import { createCliServer } from '../create-cli-server';
import { CliEventBus, EVENT_HISTORY_SIZE, MAX_HELD_EVENTS } from '../services/cli-event-bus';
import { CliEventCatalog } from '../events/cli-event-catalog';
import { MemoryEventTransport } from '../events/memory-event-transport';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (cond: () => boolean, ms = 2000) => {
    const start = Date.now();
    while (!cond()) {
        if (Date.now() - start > ms) throw new Error('timeout');
        await sleep(5);
    }
};

function busWith(transport?: ICliEventTransport, extra: Record<string, unknown> = {}) {
    const catalog = new CliEventCatalog();
    catalog.add('core', [
        { type: 'a:one', description: 'x', group: 'T', audience: 'authenticated' },
        { type: 'a:two', description: 'x', group: 'T', audience: 'authenticated' },
        { type: 'a:local', description: 'x', group: 'T', audience: 'authenticated', local: true },
    ]);
    return new CliEventBus({ catalog: () => catalog, transport, ...extra });
}

describe('retry delays', () => {
    it('are fixed: 5 s, 30 s, 3 min, 18 min, then 18 min each', () => {
        expect([1, 2, 3, 4, 5, 6, 9].map(eventRetryDelay)).toEqual([5000, 30000, 180000, 1080000, 1080000, 1080000, 1080000]);
    });
});

describe('groups', () => {
    it('one handler of the group gets each event; broadcast subscribers all get it; publish resolves after the first delivery', async () => {
        const bus = busWith();
        const seen: string[] = [];
        bus.subscribe('a:*', () => void seen.push('broadcast'));
        bus.subscribe('a:*', () => void seen.push('group'), { group: 'test.group' });
        await bus.publish('a:one');
        expect(seen).toEqual(['broadcast', 'group']);
        const stats = await bus.transportStats();
        expect(stats).toMatchObject({ name: 'memory', durable: false, groups: [{ group: 'test.group', pattern: 'a:*', pending: 0, inFlight: 0, dead: 0 }] });
        expect(stats.groups[0].lastDeliveredAt).toBeDefined();
    });

    it('a group name is <plugin>.<purpose>; a second subscription of one name in a process throws', () => {
        const bus = busWith();
        expect(() => bus.subscribe('a:*', () => undefined, { group: 'nodot' })).toThrow(/invalid event group/);
        expect(() => bus.subscribe('a:*', () => undefined, { group: 'Bad.Name' })).toThrow(/invalid event group/);
        expect(() => bus.subscribe('a:*', () => undefined, { group: 'test.one', maxAttempts: 11 })).toThrow(/maxAttempts/);
        bus.subscribe('a:*', () => undefined, { group: 'test.two' });
        expect(() => bus.subscribe('a:one', () => undefined, { group: 'test.two' })).toThrow(/already subscribed/);
    });

    it('a failing handler is delivered again after the delay, with the same event id, until it succeeds', async () => {
        const bus = busWith(new MemoryEventTransport({ retryDelay: () => 10 }));
        await bus.start();
        const ids: string[] = [];
        bus.subscribe('a:one', (e) => {
            ids.push(e.id);
            if (ids.length < 3) throw new Error('not yet');
        }, { group: 'test.retry' });
        await bus.publish('a:one');
        await waitFor(() => ids.length === 3);
        expect(new Set(ids).size).toBe(1);
        await sleep(20);
        expect((await bus.transportStats()).groups[0]).toMatchObject({ pending: 0, dead: 0 });
    });

    it('after maxAttempts failures the event is a dead letter (error cut at 2,000 characters); replay delivers it again; discard removes', async () => {
        const bus = busWith(new MemoryEventTransport({ retryDelay: () => 5 }));
        await bus.start();
        let fail = true;
        const calls: string[] = [];
        bus.subscribe('a:one', (e) => {
            calls.push(e.id);
            if (fail) throw new Error('x'.repeat(3000));
        }, { group: 'test.dead', maxAttempts: 3 });
        await bus.publish('a:one');
        await waitFor(() => calls.length === 3);
        await sleep(20);
        const dead = await bus.deadLetters('test.dead', 1, 10);
        expect(dead.total).toBe(1);
        expect(dead.items[0]).toMatchObject({ id: calls[0], group: 'test.dead', attempts: 3 });
        expect(dead.items[0].error).toHaveLength(2000);
        expect(dead.items[0].event.type).toBe('a:one');
        expect((await bus.transportStats()).groups[0].dead).toBe(1);

        fail = false;
        expect(await bus.replay('test.dead')).toBe(1);
        await waitFor(() => calls.length === 4);
        expect((await bus.deadLetters('test.dead', 1, 10)).total).toBe(0);

        fail = true;
        await bus.publish('a:one');
        await sleep(60);
        expect(await bus.discard('test.dead')).toBe(1);
        expect((await bus.deadLetters('test.dead', 1, 10)).total).toBe(0);
    });

    it('a handler over the time limit is a failed delivery', async () => {
        const bus = busWith(new MemoryEventTransport({ retryDelay: () => 5, handlerTimeoutMs: 20 }));
        await bus.start();
        let calls = 0;
        bus.subscribe('a:one', async () => {
            calls++;
            if (calls === 1) await sleep(200);
        }, { group: 'test.slow' });
        await bus.publish('a:one');
        await waitFor(() => calls === 2);
    });

    it('unsubscribing a group stops this copy consuming; its pending events stay and continue after a new subscription', async () => {
        const bus = busWith(new MemoryEventTransport({ retryDelay: () => 20 }));
        await bus.start();
        let calls = 0;
        const off = bus.subscribe('a:one', () => {
            calls++;
            if (calls === 1) throw new Error('first fails');
        }, { group: 'test.pause' });
        await bus.publish('a:one');
        off();
        await sleep(80);
        expect(calls).toBe(1);
        expect((await bus.transportStats()).groups[0].pending).toBe(1);
        bus.subscribe('a:one', () => void calls++, { group: 'test.pause' });
        await waitFor(() => calls === 2, 3000);
    });
});

describe('publish and groups on the memory transport', () => {
    it('publish awaits the broadcast subscribers in order, then starts each group without waiting for it; idle() waits for the groups', async () => {
        const bus = busWith();
        const order: string[] = [];
        bus.subscribe('a:*', async () => {
            await sleep(10);
            order.push('broadcast-1');
        });
        bus.subscribe('a:*', () => void order.push('broadcast-2'));
        bus.subscribe('a:*', () => void order.push('group-sync'), { group: 'test.sync' });
        bus.subscribe('a:*', async () => {
            await sleep(30);
            order.push('group-async');
        }, { group: 'test.async' });
        await bus.publish('a:one');
        // the sync group has finished, the async one has started
        expect(order).toEqual(['broadcast-1', 'broadcast-2', 'group-sync']);
        await bus.idle();
        expect(order).toEqual(['broadcast-1', 'broadcast-2', 'group-sync', 'group-async']);
    });
});

describe('parallel', () => {
    it('is 1 to 100 (default 10) and reaches the transport with the group', async () => {
        const transport = new FakeTransport();
        const bus = busWith(transport);
        await bus.start();
        expect(() => bus.subscribe('a:*', () => undefined, { group: 'x.zero', parallel: 0 })).toThrow('parallel is 1 to 100');
        expect(() => bus.subscribe('a:*', () => undefined, { group: 'x.big', parallel: 101 })).toThrow('parallel is 1 to 100');
        bus.subscribe('a:*', () => undefined, { group: 'x.default' });
        bus.subscribe('a:*', () => undefined, { group: 'x.wide', parallel: 100 });
        expect(transport.groups.map((g) => [g.name, g.parallel])).toEqual([['x.default', 10], ['x.wide', 100]]);
    });
});

describe('local events and history', () => {
    it('a local event (declared or by option) reaches this copy\'s broadcast subscribers and no group', async () => {
        const bus = busWith();
        const broadcast: string[] = [];
        const group: string[] = [];
        bus.subscribe('a:*', (e) => void broadcast.push(e.type));
        bus.subscribe('a:*', (e) => void group.push(e.type), { group: 'test.local' });
        await bus.publish('a:local');
        await bus.publish('a:two', {}, undefined, { local: true });
        await bus.publish('a:one');
        expect(broadcast).toEqual(['a:local', 'a:two', 'a:one']);
        expect(group).toEqual(['a:one']);
    });

    it('the history ring keeps the last 1,000 events', async () => {
        const bus = busWith();
        for (let i = 0; i < EVENT_HISTORY_SIZE + 50; i++) await bus.publish('a:one', { i });
        const history = bus.history();
        expect(history).toHaveLength(EVENT_HISTORY_SIZE);
        expect(history[0].data.i).toBe(50);
        expect(history[history.length - 1].data.i).toBe(EVENT_HISTORY_SIZE + 49);
    });
});

/** A transport that records what it is given and can be told to refuse. */
class FakeTransport implements ICliEventTransport {
    readonly name = 'fake';
    readonly durable = true;
    published: CliEvent[][] = [];
    groups: CliEventGroup[] = [];
    host?: CliEventTransportHost;
    refuse = false;
    started = false;
    async start(host: CliEventTransportHost) {
        this.host = host;
        this.started = true;
    }
    async stop() {
        this.started = false;
    }
    async publish(events: CliEvent[]) {
        if (this.refuse) throw new Error('broker down');
        this.published.push(events);
    }
    async addGroup(group: CliEventGroup) {
        this.groups.push(group);
    }
    async removeGroup(name: string) {
        this.groups = this.groups.filter((g) => g.name !== name);
    }
    async stats() {
        return { name: this.name, durable: true, groups: [] };
    }
    async deadLetters() {
        return { items: [], total: 0 };
    }
    async replay() {
        return 0;
    }
    async discard() {
        return 0;
    }
}

describe('start, stop and a transport that is not the memory one', () => {
    it('events published before start are held and sent in order at start; groups subscribed earlier are added', async () => {
        const t = new FakeTransport();
        const bus = busWith();
        bus.useTransport(t);
        bus.subscribe('a:*', () => undefined, { group: 'test.early' });
        await bus.publish('a:one', { n: 1 });
        await bus.publish('a:two', { n: 2 });
        expect(t.published).toEqual([]);
        await bus.start();
        expect(t.started).toBe(true);
        expect(t.groups.map((g) => g.name)).toEqual(['test.early']);
        expect(t.published.flat().map((e) => e.data.n)).toEqual([1, 2]);
        // a group subscribed after start joins the running transport
        bus.subscribe('a:one', () => undefined, { group: 'test.late' });
        await sleep(5);
        expect(t.groups.map((g) => g.name)).toEqual(['test.early', 'test.late']);
        await bus.stop();
        expect(t.started).toBe(false);
    });

    it('holds at most 10,000 events: the oldest are dropped', async () => {
        const t = new FakeTransport();
        const bus = busWith();
        bus.useTransport(t);
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        for (let i = 0; i < MAX_HELD_EVENTS + 5; i++) await bus.publish('a:one', { i });
        await bus.start();
        const sent = t.published.flat();
        expect(sent).toHaveLength(MAX_HELD_EVENTS);
        expect(sent[0].data.i).toBe(5);
        vi.restoreAllMocks();
    });

    it('a refusing transport never makes publish fail: this copy\'s broadcast subscribers still get the event and the service is reported failing', async () => {
        const t = new FakeTransport();
        const health = { ok: vi.fn(), failing: vi.fn() };
        const bus = busWith(t, { health });
        await bus.start();
        t.refuse = true;
        const seen: string[] = [];
        bus.subscribe('a:*', (e) => void seen.push(e.type));
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        await expect(bus.publish('a:one')).resolves.toBeUndefined();
        vi.restoreAllMocks();
        expect(seen).toEqual(['a:one']);
        expect(health.failing).toHaveBeenCalledWith(expect.stringContaining('broker down'));
        t.refuse = false;
        await bus.publish('a:two');
        expect(health.ok).toHaveBeenCalled();
    });

    it('a transport delivers an event of another copy to this copy\'s broadcast subscribers', async () => {
        const t = new FakeTransport();
        const bus = busWith(t);
        await bus.start();
        const seen: string[] = [];
        bus.subscribe('a:*', (e) => void seen.push(e.id));
        await t.host!.deliverBroadcast({ id: 'remote-1', type: 'a:one', timestamp: new Date().toISOString(), data: {}, audience: { authenticated: true }, source: 'x', hops: 0 });
        expect(seen).toEqual(['remote-1']);
        expect(bus.history().some((e) => e.id === 'remote-1')).toBe(true);
    });
});

describe('instance id', () => {
    it('is the option, else a UUID, and is given to the transport', async () => {
        const t = new FakeTransport();
        const bus = busWith(t, { instanceId: 'copy-7' });
        await bus.start();
        expect(bus.instanceId).toBe('copy-7');
        expect(t.host!.instanceId).toBe('copy-7');
        expect(busWith().instanceId).toMatch(/^[0-9a-f-]{36}$/);
    });
});

describe('the server: instance id and transport selection', () => {
    const fake = (name: string) => ({ prefix: `/${name}`, router: express.Router(), eventTransport: new FakeTransport() });

    it('instanceId: the option wins, then QCLI_INSTANCE_ID, else a UUID; it is the socket hello and the bus id', async () => {
        const a = createCliServer({ instanceId: 'opt-1' });
        expect(a.instanceId).toBe('opt-1');
        expect(a.eventSocketManager.instanceId).toBe('opt-1');
        process.env.QCLI_INSTANCE_ID = 'env-2';
        try {
            expect(createCliServer({}).instanceId).toBe('env-2');
        } finally {
            delete process.env.QCLI_INSTANCE_ID;
        }
        expect(createCliServer({}).instanceId).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('two plugins setting the transport fail the mount, naming both; memory ignores transport plugins', () => {
        const cli = createCliServer({});
        cli.mountPlugin(fake('first') as never);
        expect(() => cli.mountPlugin(fake('second') as never)).toThrow(/second.*first/);
        const memory = createCliServer({ events: { transport: 'memory' } });
        memory.mountPlugin(fake('first') as never);
        expect(memory.eventBus.transportName).toBe('memory');
    });

    it('the mounted transport plugin is used; database or rabbitmq without the plugin fails the start', async () => {
        const cli = createCliServer({});
        cli.mountPlugin(fake('first') as never);
        expect(cli.eventBus.transportName).toBe('fake');
        await cli.startEvents();
        const missing = createCliServer({ events: { transport: 'rabbitmq' } });
        await expect(missing.startEvents()).rejects.toThrow(/rabbitmq/);
    });
});

describe('publishDurable (the outbox relay)', () => {
    it('the transport takes the event first and this copy then delivers it; a refusal rejects and delivers nothing; the id and source of the row are kept', async () => {
        const transport = new FakeTransport();
        const bus = busWith(transport);
        await bus.start();
        const seen: CliEvent[] = [];
        bus.subscribe('o:*', (e) => void seen.push(e));
        await bus.publishDurable('o:one', { n: 1 }, undefined, { id: 'fixed-id', source: 'orders' });
        expect(transport.published[0][0]).toMatchObject({ id: 'fixed-id', source: 'orders' });
        expect(seen.map((e) => e.id)).toEqual(['fixed-id']);
        transport.refuse = true;
        await expect(bus.publishDurable('o:two', {}, undefined, { id: 'second' })).rejects.toThrow('broker down');
        expect(seen).toHaveLength(1);
        const stopped = busWith(new FakeTransport());
        await expect(stopped.publishDurable('o:three')).rejects.toThrow('not started');
    });
});

describe('batch groups on the memory transport', () => {
    it('the handler gets what is queued (at most maxBatch) in one call, one call at a time; a failure retries every event of the call; the validation', async () => {
        const bus = busWith(new MemoryEventTransport({ retryDelay: () => 10 }));
        await bus.start();
        const calls: string[][] = [];
        let fail = true;
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        let first = true;
        bus.subscribeBatch('a:*', async (events) => {
            calls.push(events.map((e) => String(e.data.n)));
            if (first) {
                first = false;
                await gate;
                return;
            }
            if (fail) {
                fail = false;
                throw new Error('boom');
            }
        }, { group: 'test.batch', maxBatch: 3 });
        expect(() => bus.subscribeBatch('a:*', () => undefined, { group: 'x.big', maxBatch: 201 })).toThrow('maxBatch is 1 to 200');
        await bus.publish('a:one', { n: 1 });
        // while the first call is running the next events queue; they go in the next call, 3 at a time
        for (let n = 2; n <= 6; n++) await bus.publish('a:one', { n });
        expect(calls).toEqual([['1']]);
        release();
        await bus.idle();
        await sleep(100);
        await bus.idle();
        // [2,3,4] failed (retried later), [5,6] ran, then the retried 2,3,4 came back together
        expect(calls[1]).toEqual(['2', '3', '4']);
        expect(calls.flat().filter((n) => n === '2')).toHaveLength(2);
        expect((await bus.transportStats()).groups[0]).toMatchObject({ group: 'test.batch', pending: 0, dead: 0 });
    });

    it('after maxAttempts every event of a failing batch is a dead letter', async () => {
        const bus = busWith(new MemoryEventTransport({ retryDelay: () => 5 }));
        await bus.start();
        bus.subscribeBatch('a:*', () => { throw new Error('no'); }, { group: 'test.dead', maxAttempts: 2 });
        await bus.publish('a:one', { n: 1 });
        await bus.publish('a:one', { n: 2 });
        await sleep(100);
        await bus.idle();
        expect((await bus.transportStats()).groups[0].dead).toBe(2);
    });
});

describe('the memory transport keeps the contract of a group (21.4)', () => {
    const memoryGroup = (over: Partial<CliEventGroup> & { name: string; handler: CliEventGroup['handler'] }): CliEventGroup => ({ pattern: 'a:*', maxAttempts: 1, source: 'test', ...over });
    const event = (n: number): CliEvent => ({ id: `e${n}`, type: 'a:one', timestamp: new Date().toISOString(), source: 'test', data: { n }, audience: {}, hops: 0 });

    it('honours `parallel`: never more deliveries of a group at once than that, and all of them finish', async () => {
        const transport = new MemoryEventTransport();
        await transport.start({ instanceId: 'x', deliverBroadcast: async () => undefined, log: { warn: () => undefined, error: () => undefined }, health: { ok: () => undefined, failing: () => undefined } });
        let running = 0;
        let peak = 0;
        let done = 0;
        await transport.addGroup(
            memoryGroup({
                name: 'p.work',
                parallel: 2,
                handler: async () => {
                    running++;
                    peak = Math.max(peak, running);
                    await sleep(15);
                    running--;
                    done++;
                },
            }),
        );
        await transport.publish(Array.from({ length: 12 }, (_, i) => event(i)));
        await waitFor(() => done === 12);
        expect(peak).toBe(2);
        await transport.stop();
    });

    it('keeps at most 1,000 dead letters per group, the oldest dropped', async () => {
        const transport = new MemoryEventTransport();
        await transport.start({ instanceId: 'x', deliverBroadcast: async () => undefined, log: { warn: () => undefined, error: () => undefined }, health: { ok: () => undefined, failing: () => undefined } });
        await transport.addGroup(memoryGroup({ name: 'p.fail', handler: () => { throw new Error('no'); } }));
        await transport.publish(Array.from({ length: 1100 }, (_, i) => event(i)));
        const dead = await transport.deadLetters('p.fail', 1, 2000);
        expect(dead.total).toBe(1000);
        const ids = new Set(dead.items.map((d) => d.id));
        expect(ids.has('e0')).toBe(false);
        expect(ids.has('e99')).toBe(false);
        expect(ids.has('e100')).toBe(true);
        expect(ids.has('e1099')).toBe(true);
        await transport.stop();
    });

    it('a group nobody consumes here keeps its events without timers (at most 10,000, the oldest dropped) and delivers them when a subscriber comes', async () => {
        const transport = new MemoryEventTransport();
        await transport.start({ instanceId: 'x', deliverBroadcast: async () => undefined, log: { warn: () => undefined, error: () => undefined }, health: { ok: () => undefined, failing: () => undefined } });
        const received: string[] = [];
        await transport.addGroup(memoryGroup({ name: 'p.gone', handler: () => void received.push('first') }));
        await transport.removeGroup('p.gone');
        const timers = vi.spyOn(globalThis, 'setTimeout');
        await transport.publish(Array.from({ length: 10_005 }, (_, i) => event(i)));
        // a failed delivery that comes due while nobody consumes does not loop on a timer either
        expect(timers).not.toHaveBeenCalled();
        timers.mockRestore();
        expect((await transport.stats()).groups[0].pending).toBe(10_000);
        const ids: string[] = [];
        await transport.addGroup(memoryGroup({ name: 'p.gone', parallel: 100, handler: (e) => void ids.push(e.id) }));
        await waitFor(() => ids.length === 10_000, 10_000);
        expect(ids[0]).toBe('e5');
        expect(ids).not.toContain('e4');
        expect((await transport.stats()).groups[0].pending).toBe(0);
        await transport.stop();
    });
});
