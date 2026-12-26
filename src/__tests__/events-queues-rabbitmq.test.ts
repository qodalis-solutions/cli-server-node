/**
 * Groups as queues on RabbitMQ (contract 28). Runs when QCLI_TEST_RABBITMQ is set, e.g. `docker run --rm -d -p 55672:5672 rabbitmq:4`
 * and QCLI_TEST_RABBITMQ=amqp://guest:guest@localhost:55672. Every test uses an exchange of its own.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createCliEvent, type CliEvent, type CliEventGroup, type CliEventTransportHost } from '@qodalis/cli-server-abstractions';
import Database from 'better-sqlite3';
import { DatabaseScheduledEventStore, createScheduledEventsTable, sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import { CliEventBus } from '../services/cli-event-bus';
import { RabbitEventTransport, type RabbitEventTransportOptions } from '../../plugins/events-rabbitmq/rabbit-event-transport';

const URL = process.env.QCLI_TEST_RABBITMQ;
const SECRET = 'a-secret-that-is-at-least-32-characters-long';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(condition: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
    const end = Date.now() + ms;
    while (!(await condition())) {
        if (Date.now() > end) throw new Error('timed out waiting for the condition');
        await sleep(20);
    }
}

describe.skipIf(!URL)('groups as queues on RabbitMQ', () => {
    const transports: RabbitEventTransport[] = [];
    afterEach(async () => {
        for (const t of transports.splice(0)) await t.stop().catch(() => undefined);
    });

    const exchangeOf = () => `qcli.test.queues.${Math.random().toString(36).slice(2, 10)}`;
    async function copy(id: string, exchange: string, extra: Partial<RabbitEventTransportOptions> = {}) {
        const transport = new RabbitEventTransport({ url: URL!, secret: SECRET, exchange, retryDelaysMs: [200, 400, 600, 800], requeueDelayMs: 50, stopWaitMs: 500, ...extra });
        const logs: string[] = [];
        const received: CliEvent[] = [];
        const host: CliEventTransportHost = {
            instanceId: id,
            deliverBroadcast: async (e) => void received.push(e),
            log: { warn: (m) => void logs.push(m), error: (m) => void logs.push(m) },
            health: { ok: () => undefined, failing: () => undefined },
        };
        await transport.start(host);
        transports.push(transport);
        return { transport, logs, received };
    }
    const event = (type: string, n = 0) => createCliEvent(type, { n }, {}, { source: 'test' });
    const group = (name: string, pattern: string, handler: CliEventGroup['handler'], extra: Partial<CliEventGroup> = {}): CliEventGroup => ({ name, pattern, maxAttempts: 5, source: 'test', handler, ...extra });

    it('a rate of 5 per second starts five deliveries at once and the rest at that pace, none lost', async () => {
        const { transport } = await copy('a', exchangeOf());
        const at: number[] = [];
        await transport.addGroup(group('test.rate', 't:*', () => void at.push(Date.now()), { ratePerSecond: 5, parallel: 50 }));
        const start = Date.now();
        await transport.publish(Array.from({ length: 12 }, (_, i) => event('t:job', i)));
        await until(() => at.length === 12);
        // 5 at once, then one every 200 ms: the 12th is about 1.4 s in
        expect(at.slice(0, 5).every((t) => t - start < 600)).toBe(true);
        expect(at[11] - start).toBeGreaterThan(1000);
        expect((await transport.stats()).groups[0]).toMatchObject({ dead: 0 });
    });

    it('pause: the consumer is cancelled, the events wait in the queue, resume delivers them; another copy follows through the store and the announcement', async () => {
        const exchange = exchangeOf();
        let stored: string[] = [];
        const groupStates = { durable: true, read: async () => [...stored], set: async (name: string, paused: boolean) => void (stored = paused ? [...new Set([...stored, name])] : stored.filter((n) => n !== name)) };
        const a = await copy('a', exchange, { groupStates, stateRefreshMs: 60_000 });
        const b = await copy('b', exchange, { groupStates, stateRefreshMs: 60_000 });
        const handled: string[] = [];
        await a.transport.addGroup(group('test.work', 't:*', () => void handled.push('a')));
        await b.transport.addGroup(group('test.work', 't:*', () => void handled.push('b')));
        expect(await a.transport.setGroupState('test.work', 'paused')).toEqual({ durable: true });
        expect(stored).toEqual(['test.work']);
        await sleep(300); // the announcement reaches b
        await a.transport.publish(Array.from({ length: 4 }, (_, i) => event('t:job', i)));
        await sleep(500);
        expect(handled).toEqual([]);
        expect((await b.transport.stats()).groups[0]).toMatchObject({ state: 'paused', pauseDurable: true, pending: 4, dead: 0 });
        await b.transport.setGroupState('test.work', 'running');
        await until(() => handled.length === 4);
        expect((await a.transport.stats()).groups[0]).not.toHaveProperty('state');
    });

    it('without a shared store the pause is in this process and the answer says durable: false', async () => {
        const { transport } = await copy('a', exchangeOf());
        await transport.addGroup(group('test.work', 't:*', () => undefined));
        expect(await transport.setGroupState('test.work', 'paused')).toEqual({ durable: false });
        expect((await transport.stats()).groups[0]).toMatchObject({ state: 'paused', pauseDurable: false });
    });

    it('pause with deliveries the broker already pushed: they go back to the queue and no attempt is counted', async () => {
        const { transport } = await copy('a', exchangeOf());
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const handled: number[] = [];
        // prefetch 4 (parallel): one running, three held unstarted by the rate limit's buffer
        await transport.addGroup(group('test.work', 't:*', async (e) => { await gate; handled.push(e.data.n as number); }, { parallel: 4, ratePerSecond: 1 }));
        await transport.publish(Array.from({ length: 4 }, (_, i) => event('t:job', i)));
        await until(async () => (await transport.stats()).groups[0].inFlight === 1);
        await sleep(100);
        await transport.setGroupState('test.work', 'paused');
        release();
        await until(() => handled.length === 1);
        await sleep(300);
        // three are in the queue again, not retried, not dead
        const g = (await transport.stats()).groups[0];
        expect(g).toMatchObject({ state: 'paused', pending: 3, dead: 0, inFlight: 0 });
        await transport.setGroupState('test.work', 'running');
        await until(() => handled.length === 4, 15_000);
        expect((await transport.stats()).groups[0].dead).toBe(0);
    });

    it('purge drops the group queue and its retry queues, never the dead letters or the other groups', async () => {
        const { transport } = await copy('a', exchangeOf(), { retryDelaysMs: [1500, 1500, 1500, 1500] });
        const calls: number[] = [];
        await transport.addGroup(
            group('test.work', 't:*', (e) => {
                calls.push(e.data.n as number);
                if (e.data.n === 100 || (e.data.n === 7 && calls.filter((n) => n === 7).length === 1)) throw new Error('boom');
            }, { maxAttempts: 2 }),
        );
        await transport.addGroup(group('test.other', 't:*', () => undefined));
        await transport.publish([event('t:job', 100)]); // fails twice: dead after 1.5 s
        await until(async () => (await transport.stats()).groups.find((g) => g.group === 'test.work')!.dead === 1, 15_000);
        await transport.publish([event('t:job', 7)]); // fails once: waits in a retry queue
        await until(() => calls.filter((n) => n === 7).length === 1);
        await sleep(200);
        await transport.setGroupState('test.work', 'paused');
        await transport.publish([event('t:job', 1), event('t:job', 2)]);
        await sleep(300);
        expect(await transport.purgeGroup('test.work')).toBe(3);
        const g = (await transport.stats()).groups.find((x) => x.group === 'test.work')!;
        expect(g).toMatchObject({ pending: 0, dead: 1 });
        await transport.setGroupState('test.work', 'running');
        await sleep(2000);
        expect(calls.filter((n) => n === 7)).toHaveLength(1); // the retry was purged
    });

    it('replay all and discard all take at most the limit per call', async () => {
        const { transport } = await copy('a', exchangeOf());
        let failing = true;
        const ran: string[] = [];
        await transport.addGroup(group('test.work', 't:*', (e) => { if (failing) throw new Error('boom'); ran.push(e.id); }, { maxAttempts: 1 }));
        await transport.publish(Array.from({ length: 9 }, (_, i) => event('t:job', i)));
        await until(async () => (await transport.stats()).groups[0].dead === 9);
        failing = false;
        expect(await transport.replay('test.work', undefined, 5)).toBe(5);
        await until(() => ran.length === 5);
        expect((await transport.stats()).groups[0].dead).toBe(4);
        failing = true;
        expect(await transport.discard('test.work', undefined, 3)).toBe(3);
        expect((await transport.stats()).groups[0].dead).toBe(1);
    });

    describe('delayed events (the table of a database; there is no broker-side delay)', () => {
        const buses: CliEventBus[] = [];
        const dbs: Database.Database[] = [];
        afterEach(async () => {
            for (const b of buses.splice(0)) await b.stop().catch(() => undefined);
            for (const d of dbs.splice(0)) d.close();
        });
        async function store() {
            const db = new Database(':memory:');
            dbs.push(db);
            const connection = sqliteConnection(db);
            await connection.session((session) => createScheduledEventsTable(session, {}));
            return new DatabaseScheduledEventStore(connection, {});
        }
        async function busCopy(id: string, exchange: string, scheduledEvents: DatabaseScheduledEventStore | undefined, sweepMs: number) {
            const transport = new RabbitEventTransport({ url: URL!, secret: SECRET, exchange, stopWaitMs: 300, scheduledEvents });
            const bus = new CliEventBus({ transport, instanceId: id, scheduledSweepMs: sweepMs });
            const seen: CliEvent[] = [];
            bus.subscribe('t:*', (e) => void seen.push(e));
            const grouped: CliEvent[] = [];
            bus.subscribe('t:*', (e) => void grouped.push(e), { group: 'test.work' });
            await bus.start();
            buses.push(bus);
            return { bus, seen, grouped };
        }

        it('reaches the publishing copy and the other copy; the release time is the event time, so a request older than 5 minutes is not dropped as a replay', async () => {
            const exchange = exchangeOf();
            const shared = await store();
            const a = await busCopy('a', exchange, shared, 3_600_000);
            const b = await busCopy('b', exchange, shared, 50);
            await a.bus.publish('t:later', { n: 1 }, undefined, { notBefore: new Date(Date.now() + 300).toISOString() });
            await sleep(100);
            expect([a.seen.length, b.seen.length]).toEqual([0, 0]);
            await until(() => a.seen.length === 1 && b.seen.length === 1 && a.grouped.length + b.grouped.length === 1);
            expect(a.seen[0].id).toBe(b.seen[0].id);
            // a row asked for ten minutes ago and released now: the broadcast carries the release time and the request (qclirequestedat)
            const old = new Date(Date.now() - 10 * 60_000).toISOString();
            await shared.add({ id: 'c0ffee00-0000-4000-8000-000000000001', type: 't:old', data: {}, audience: {}, source: 'core', hops: 0, notBefore: old, requestedAt: old }, { maxRows: 100, maxOwnerRows: 100 });
            await until(() => a.seen.some((e) => e.type === 't:old') && b.seen.some((e) => e.type === 't:old'));
            const received = a.seen.find((e) => e.type === 't:old')!;
            expect(received.requestedAt).toBe(old);
            expect(Date.now() - Date.parse(received.timestamp)).toBeLessThan(5_000);
        });

        it('without a database for it a delayed publish is refused: 409 delay_needs_database', async () => {
            const a = await busCopy('a', exchangeOf(), undefined, 50);
            await expect(a.bus.publishChecked('t:later', {}, undefined, { notBefore: new Date(Date.now() + 60_000).toISOString() })).rejects.toMatchObject({ status: 409, code: 'delay_needs_database' });
        });
    });
});
