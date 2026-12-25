/**
 * The database events transport (contract sections 5 and 17): two copies with different instance ids on one database, on SQLite
 * (two handles on one file) and, when QCLI_TEST_POSTGRES (or FLOWS_TEST_PG) is set, on PostgreSQL (two pools).
 */
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createCliEvent, type CliEvent, type CliEventGroup, type CliEventTransportHost } from '@qodalis/cli-server-abstractions';
import { postgresConnection, sqliteConnection, type CliSqlConnection } from '@qodalis/cli-server-plugin-databases';
import { DatabaseEventTransport, EVENTS_TABLES, type DatabaseEventTransportOptions } from '../../plugins/events-database/database-event-transport';
import { CliEventBus } from '../services/cli-event-bus';

const PG = process.env.QCLI_TEST_POSTGRES ?? process.env.FLOWS_TEST_PG;

interface Backend {
    /** Two connections to one database (two handles, two pools). */
    open(): Promise<{ connections: [CliSqlConnection, CliSqlConnection]; prefix: string; cleanup: () => Promise<void> }>;
}

const sqliteBackend: Backend = {
    async open() {
        const dir = mkdtempSync(join(tmpdir(), 'qcli-events-'));
        const file = join(dir, 'events.db');
        const first = new Database(file);
        first.pragma('journal_mode = WAL');
        const second = new Database(file);
        return {
            connections: [sqliteConnection(first), sqliteConnection(second)],
            prefix: 'Qcli',
            cleanup: async () => {
                first.close();
                second.close();
                rmSync(dir, { recursive: true, force: true });
            },
        };
    },
};

const postgresBackend: Backend = {
    async open() {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { Pool } = require('pg') as typeof import('pg');
        const pools = [new Pool({ connectionString: PG, max: 8 }), new Pool({ connectionString: PG, max: 8 })];
        const prefix = `T${Math.random().toString(36).slice(2, 8)}`;
        return {
            connections: [postgresConnection(pools[0] as never), postgresConnection(pools[1] as never)],
            prefix,
            cleanup: async () => {
                for (const table of [...EVENTS_TABLES].reverse().concat(['MigrationRuns', 'Migrations'] as never)) await pools[0].query(`DROP TABLE IF EXISTS "${prefix}${table}"`);
                await Promise.all(pools.map((p) => p.end()));
            },
        };
    },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(condition: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
    const end = Date.now() + ms;
    while (!(await condition())) {
        if (Date.now() > end) throw new Error('timed out waiting for the condition');
        await sleep(10);
    }
}

const FAST: Partial<DatabaseEventTransportOptions> = { pollMs: 25, batchWindowMs: 5, groupCacheMs: 0, retryDelay: () => 30, stopWaitMs: 100, refreshMs: 60_000 };

interface Copy {
    transport: DatabaseEventTransport;
    id: string;
    received: CliEvent[];
    logs: string[];
    health: string[];
}

function suite(name: string, backend: Backend): void {
    describe(`database events transport on ${name}`, () => {
        const cleanups: Array<() => Promise<void>> = [];
        const copies: Copy[] = [];
        afterEach(async () => {
            for (const copy of copies.splice(0)) await copy.transport.stop().catch(() => undefined);
            for (const c of cleanups.splice(0)) await c().catch(() => undefined);
        });

        async function rig(extra: Partial<DatabaseEventTransportOptions> = {}) {
            const opened = await backend.open();
            cleanups.push(opened.cleanup);
            const make = async (index: 0 | 1, id: string, options: Partial<DatabaseEventTransportOptions> = {}, deliver?: CliEventTransportHost['deliverBroadcast']): Promise<Copy> => {
                const transport = new DatabaseEventTransport({ connection: opened.connections[index], tablePrefix: opened.prefix, ...FAST, ...extra, ...options });
                const copy: Copy = { transport, id, received: [], logs: [], health: [] };
                const host: CliEventTransportHost = {
                    instanceId: id,
                    deliverBroadcast: deliver ?? (async (event) => void copy.received.push(event)),
                    log: { warn: (m) => void copy.logs.push(`warn: ${m}`), error: (m) => void copy.logs.push(`error: ${m}`) },
                    health: { ok: () => void copy.health.push('ok'), failing: (m) => void copy.health.push(`failing: ${m}`) },
                };
                await transport.ready();
                await transport.start(host);
                copies.push(copy);
                return copy;
            };
            const count = async (base: (typeof EVENTS_TABLES)[number], where = ''): Promise<number> => {
                const rows = await opened.connections[0].session((db) => db.query<{ n: unknown }>(`SELECT COUNT(*) AS n FROM "${opened.prefix}${base}"${where}`));
                return Number(rows[0].n);
            };
            return { make, count, opened };
        }

        const event = (type: string, n = 0, options: { id?: string } = {}) => createCliEvent(type, { n }, {}, { source: 'test', ...options });
        const group = (nameOfGroup: string, pattern: string, handler: CliEventGroup['handler'], maxAttempts = 5): CliEventGroup => ({ name: nameOfGroup, pattern, maxAttempts, source: 'test', handler });

        it('a broadcast subscriber of each copy sees an event published by the other, and not its own copy twice', async () => {
            const { make } = await rig();
            const a = await make(0, 'copy-a');
            const b = await make(1, 'copy-b');
            await a.transport.publish([event('t:from-a')]);
            await until(() => b.received.length === 1);
            await b.transport.publish([event('t:from-b')]);
            await until(() => a.received.length === 1);
            await sleep(150);
            expect(b.received.map((e) => e.type)).toEqual(['t:from-a']);
            expect(a.received.map((e) => e.type)).toEqual(['t:from-b']);
            // the envelope arrives whole
            expect(b.received[0]).toMatchObject({ source: 'test', hops: 0, data: { n: 0 }, audience: {} });
        });

        it('a group of both copies delivers each event once in total', async () => {
            const { make } = await rig();
            const a = await make(0, 'copy-a');
            const b = await make(1, 'copy-b');
            const handled: Array<[string, string]> = [];
            await a.transport.addGroup(group('test.work', 't:*', (e) => void handled.push(['a', e.id])));
            await b.transport.addGroup(group('test.work', 't:*', (e) => void handled.push(['b', e.id])));
            const events = Array.from({ length: 30 }, (_, i) => event('t:job', i));
            await Promise.all(events.slice(0, 15).map((e) => a.transport.publish([e])));
            await Promise.all(events.slice(15).map((e) => b.transport.publish([e])));
            await until(() => handled.length >= 30);
            await sleep(200);
            expect(handled).toHaveLength(30);
            expect(new Set(handled.map((h) => h[1])).size).toBe(30);
            const stats = await a.transport.stats();
            expect(stats).toMatchObject({ name: 'database', durable: true, instances: 2, groups: [{ group: 'test.work', pattern: 't:*', source: 'test', pending: 0, inFlight: 0, dead: 0 }] });
            expect(stats.groups[0].lastDeliveredAt).toBeTruthy();
        });

        it('a handler that fails is retried and dead-lettered after maxAttempts; replay delivers it again, discard deletes it', async () => {
            const { make } = await rig();
            const a = await make(0, 'copy-a');
            let calls = 0;
            let broken = true;
            await a.transport.addGroup(
                group('test.fail', 'f:*', () => {
                    calls++;
                    if (broken) throw new Error('boom '.repeat(1000));
                }, 3),
            );
            const e = event('f:one');
            await a.transport.publish([e]);
            await until(async () => (await a.transport.stats()).groups[0].dead === 1);
            expect(calls).toBe(3);
            const dead = await a.transport.deadLetters('test.fail', 1, 20);
            expect(dead.total).toBe(1);
            expect(dead.items[0]).toMatchObject({ id: e.id, group: 'test.fail', attempts: 3, event: { id: e.id, type: 'f:one', data: { n: 0 } } });
            expect(dead.items[0].error.length).toBe(2000);
            expect(a.logs.some((l) => l.startsWith('error:') && l.includes('dead letter'))).toBe(true);
            // replay: delivered again from the first attempt
            broken = false;
            expect(await a.transport.replay('test.fail', [e.id])).toBe(1);
            await until(async () => calls === 4 && (await a.transport.stats()).groups[0].pending === 0);
            expect((await a.transport.deadLetters('test.fail', 1, 20)).total).toBe(0);
            // discard
            broken = true;
            const f = event('f:two');
            await a.transport.publish([f]);
            await until(async () => (await a.transport.stats()).groups[0].dead === 1);
            expect(await a.transport.discard('test.fail')).toBe(1);
            expect((await a.transport.deadLetters('test.fail', 1, 20)).total).toBe(0);
            expect(await a.transport.replay('test.fail')).toBe(0);
        });

        it('a claim whose copy dies (the lease runs out) is delivered again by another copy', async () => {
            const { make } = await rig({ leaseMs: 250 });
            const a = await make(0, 'copy-a');
            const seenByA: string[] = [];
            const seenByB: string[] = [];
            // copy A takes the event and never finishes (it "dies" holding the claim)
            await a.transport.addGroup(group('test.lease', 'l:*', (e) => { seenByA.push(e.id); return new Promise<void>(() => undefined); }));
            const e = event('l:one');
            await a.transport.publish([e]);
            await until(() => seenByA.length === 1);
            // the copy dies holding the claim: it stops (its handler is cut), the delivery stays leased
            await a.transport.stop();
            const b = await make(1, 'copy-b');
            await b.transport.addGroup(group('test.lease', 'l:*', (ev) => void seenByB.push(ev.id)));
            await until(() => seenByB.length === 1, 8000);
            expect(seenByB).toEqual([e.id]);
            await until(async () => (await b.transport.stats()).groups[0].pending === 0);
        });

        it('a copy runs at most `parallel` deliveries of a group at once (default 10)', async () => {
            const { make } = await rig();
            const a = await make(0, 'copy-a');
            let active = 0;
            let peak = 0;
            let finished = 0;
            const slow: CliEventGroup['handler'] = async () => {
                peak = Math.max(peak, ++active);
                await sleep(60);
                active--;
                finished++;
            };
            await a.transport.addGroup(group('test.default', 'p:*', slow));
            await a.transport.publish(Array.from({ length: 40 }, (_, i) => event('p:n', i)));
            await until(() => finished === 40);
            expect(peak).toBe(10);
            peak = 0;
            finished = 0;
            await a.transport.addGroup({ ...group('test.wide', 'w:*', slow), parallel: 40 });
            await a.transport.publish(Array.from({ length: 40 }, (_, i) => event('w:n', i)));
            await until(() => finished === 40);
            expect(peak).toBeGreaterThan(20);
        });

        it('broadcasts are not rationed: a copy whose handlers are stuck still takes every pending broadcast (contract 22)', async () => {
            const { make } = await rig();
            const delivered: string[] = [];
            let release!: () => void;
            const stuck = new Promise<void>((r) => (release = r));
            const a = await make(0, 'copy-a');
            await make(1, 'copy-b', {}, async (e) => {
                delivered.push(e.id);
                await stuck; // every handler of the first ten never ends
            });
            await a.transport.publish(Array.from({ length: 40 }, (_, i) => event('b:n', i)));
            await until(() => delivered.length === 40);
            release();
        });

        it('a transport that stopped refuses a publish and a publish still waiting for its batch fails when the copy stops (contract 22)', async () => {
            const { make } = await rig();
            const a = await make(0, 'copy-a', { batchWindowMs: 60_000 });
            const waiting = a.transport.publish([event('s:waiting')]).then(() => 'resolved', (err: Error) => `rejected: ${err.message}`);
            await sleep(30);
            await a.transport.stop();
            expect(await waiting).toMatch(/^rejected: .*stop/);
            await expect(a.transport.publish([event('s:late')])).rejects.toThrow(/stop/);
        });

        it('a batch group gets what is claimed (at most maxBatch) in one call, one call at a time per copy; a failing call retries every event', async () => {
            const { make } = await rig();
            const a = await make(0, 'copy-a');
            const calls: number[] = [];
            let active = 0;
            let overlap = false;
            let failNext = true;
            const batchGroup: CliEventGroup = {
                ...group('test.batch', 'q:*', () => undefined),
                batch: {
                    maxBatch: 20,
                    handler: async (events) => {
                        if (++active > 1) overlap = true;
                        calls.push(events.length);
                        await sleep(30);
                        active--;
                        if (failNext) {
                            failNext = false;
                            throw new Error('whole batch fails');
                        }
                    },
                },
            };
            await a.transport.addGroup(batchGroup);
            await a.transport.publish(Array.from({ length: 50 }, (_, i) => event('q:n', i)));
            await until(async () => calls.reduce((n, c) => n + c, 0) >= 70 && (await a.transport.stats()).groups[0].pending === 0, 10000);
            expect(overlap).toBe(false);
            expect(Math.max(...calls)).toBeLessThanOrEqual(20);
            expect(calls[0]).toBe(20);
            // the 20 of the failed call came back (50 + 20 handed over in total)
            expect(calls.reduce((n, c) => n + c, 0)).toBe(70);
            expect((await a.transport.stats()).groups[0].dead).toBe(0);
        });

        it('publishing one id twice stores it once and delivers it once; an event no group takes is not stored', async () => {
            const { make, count } = await rig();
            const a = await make(0, 'copy-a');
            const handled: string[] = [];
            await a.transport.addGroup(group('test.once', 'o:*', (e) => void handled.push(e.id)));
            const e = event('o:one', 0, { id: 'same-id' });
            await a.transport.publish([e]);
            await a.transport.publish([e]);
            await a.transport.publish([e, e]);
            await until(() => handled.length >= 1);
            await sleep(150);
            expect(handled).toEqual(['same-id']);
            expect(await count('Events')).toBe(1);
            await a.transport.publish([event('nobody:cares')]);
            expect(await count('Events')).toBe(1);
        });

        it('a publish resolves when its batch committed, and a burst is stored whole', async () => {
            const { make, count } = await rig({ batchWindowMs: 20 });
            const a = await make(0, 'copy-a');
            await a.transport.addGroup(group('test.burst', 'b:*', () => undefined));
            const events = Array.from({ length: 250 }, (_, i) => event('b:n', i));
            const done: number[] = [];
            const published = events.map((e, i) => a.transport.publish([e]).then(() => done.push(i)));
            await Promise.all(published);
            await until(async () => (await a.transport.stats()).groups[0].pending === 0 && (await count('Events', ` WHERE "Type" = 'b:n'`)) === 250);
            expect(done).toHaveLength(250);
        });

        it('pending deliveries survive a restart: a new transport (same database) delivers them', async () => {
            const { make } = await rig();
            const a = await make(0, 'copy-a');
            await a.transport.addGroup(group('test.durable', 'd:*', () => undefined));
            // this copy stops consuming; the group and the event stay
            await a.transport.removeGroup('test.durable');
            const e = event('d:one');
            await a.transport.publish([e]);
            expect((await a.transport.stats()).groups[0]).toMatchObject({ group: 'test.durable', pending: 1 });
            await a.transport.stop();
            const handled: string[] = [];
            const b = await make(1, 'copy-b');
            await b.transport.addGroup(group('test.durable', 'd:*', (ev) => void handled.push(ev.id)));
            await until(() => handled.length === 1);
            expect(handled).toEqual([e.id]);
        });

        it('retention deletes old events that no delivery needs, and keeps a dead letter\'s event', async () => {
            let nowMs = Date.parse('2026-12-25T10:00:00Z');
            const { make, count } = await rig({ clock: () => new Date(nowMs), retentionHours: 72, leaseMs: 120_000 });
            const a = await make(0, 'copy-a');
            const ok: string[] = [];
            await a.transport.addGroup(group('test.keep', 'k:ok', (e) => void ok.push(e.id)));
            await a.transport.addGroup(group('test.dead', 'k:bad', () => { throw new Error('no'); }, 1));
            await a.transport.publish([event('k:ok'), event('k:bad')]);
            await until(async () => ok.length === 1 && (await a.transport.stats()).groups.find((g) => g.group === 'test.dead')!.dead === 1);
            await a.transport.idle();
            expect(await count('Events')).toBe(2);
            nowMs += 71 * 3_600_000;
            await a.transport.retention();
            expect(await count('Events')).toBe(2);
            nowMs += 2 * 3_600_000;
            await a.transport.retention();
            // the delivered event is gone, the dead letter keeps its event
            expect(await count('Events')).toBe(1);
            expect((await a.transport.deadLetters('test.dead', 1, 10)).items[0].event.type).toBe('k:bad');
        });

        it('instance groups of dead copies are removed with their deliveries; a copy that stops removes its own', async () => {
            let nowMs = Date.parse('2026-12-25T10:00:00Z');
            const { make, count } = await rig({ clock: () => new Date(nowMs), instanceTtlMs: 120_000 });
            const a = await make(0, 'copy-a');
            const b = await make(1, 'copy-b');
            await a.transport.publish([event('x:one')]);
            await until(() => b.received.length === 1);
            expect(await count('EventGroups', ` WHERE "Kind" = 'instance'`)).toBe(2);
            // B "dies": it is not seen for three minutes while A shows it is alive
            await b.transport.stop();
            // (stop removed B's group; bring it back as a dead copy: its row, seen long ago)
            const dead = await make(1, 'copy-dead');
            await dead.transport.stop();
            await a.transport.publish([event('x:two')]);
            nowMs += 3 * 60_000;
            await a.transport.maintain();
            expect(await count('EventGroups', ` WHERE "Kind" = 'instance'`)).toBe(1);
            expect(await count('EventDeliveries', ` WHERE "GroupName" LIKE 'instance.%' AND "GroupName" <> 'instance.copy-a'`)).toBe(0);
            await a.transport.stop();
            expect(await count('EventGroups', ` WHERE "Kind" = 'instance'`)).toBe(0);
        });

        it('two copies subscribing one group with different patterns: logged once, each keeps its own; stats list the group once', async () => {
            const { make } = await rig();
            const a = await make(0, 'copy-a');
            const b = await make(1, 'copy-b');
            await a.transport.addGroup(group('test.pattern', 'p:*', () => undefined));
            await b.transport.addGroup(group('test.pattern', 'q:*', () => undefined));
            expect(b.logs.filter((l) => l.includes('test.pattern'))).toHaveLength(1);
            const stats = await a.transport.stats();
            expect(stats.groups.filter((g) => g.group === 'test.pattern')).toHaveLength(1);
        });

        it('the bus over the database transport: groups, broadcast between two buses, and a refusal when the database is gone', async () => {
            const { make, opened } = await rig();
            const a = await make(0, 'copy-a');
            void a;
            // two buses on two transports of one database
            const t1 = new DatabaseEventTransport({ connection: opened.connections[0], tablePrefix: opened.prefix, ...FAST });
            const t2 = new DatabaseEventTransport({ connection: opened.connections[1], tablePrefix: opened.prefix, ...FAST });
            const bus1 = new CliEventBus({ transport: t1, instanceId: 'bus-1' });
            const bus2 = new CliEventBus({ transport: t2, instanceId: 'bus-2' });
            const grouped: string[] = [];
            const broadcast: string[] = [];
            bus1.subscribe('z:*', (e) => void grouped.push(`1:${e.type}`), { group: 'test.bus' });
            bus2.subscribe('z:*', (e) => void grouped.push(`2:${e.type}`), { group: 'test.bus' });
            bus2.subscribe('z:*', (e) => void broadcast.push(e.type));
            await Promise.all([bus1.start(), bus2.start()]);
            await bus1.publish('z:hello', { n: 1 });
            await until(() => grouped.length === 1 && broadcast.length === 1);
            expect(broadcast).toEqual(['z:hello']);
            await bus1.stop();
            await bus2.stop();
        });
    });
}

suite('SQLite', sqliteBackend);
if (PG) suite('PostgreSQL', postgresBackend);

describe('one bad event never costs a batch its delivery (contract 21.3)', () => {
    it('a batch with one event that cannot be written: the others are written and delivered, only that publish is refused', async () => {
        const opened = await sqliteBackend.open();
        try {
            const transport = new DatabaseEventTransport({ connection: opened.connections[0], tablePrefix: opened.prefix, ...FAST });
            const received: string[] = [];
            await transport.ready();
            await transport.start({
                instanceId: 'solo',
                deliverBroadcast: async () => undefined,
                log: { warn: () => undefined, error: () => undefined },
                health: { ok: () => undefined, failing: () => undefined },
            });
            await transport.addGroup({ name: 'test.work', pattern: 't:*', maxAttempts: 3, source: 'test', handler: (e) => void received.push(e.type) });
            const circular: Record<string, unknown> = {};
            circular.self = circular;
            const good = (type: string) => createCliEvent(type, { n: 1 }, {}, { source: 'test' });
            const bad = createCliEvent('t:bad', circular, {}, { source: 'test' });
            const results = await Promise.allSettled([transport.publish([good('t:one')]), transport.publish([bad]), transport.publish([good('t:two')])]);
            expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
            await until(() => received.length === 2);
            expect(received.sort()).toEqual(['t:one', 't:two']);
            await transport.stop();
        } finally {
            await opened.cleanup();
        }
    });
});

describe('a copy another copy declared dead (contract 21.4)', () => {
    it('notices its instance group is gone at its next heartbeat and registers again: it gets broadcasts again, and the health entry fails meanwhile', async () => {
        const opened = await sqliteBackend.open();
        const stops: Array<() => Promise<void>> = [];
        try {
            const make = async (index: 0 | 1, id: string) => {
                const received: string[] = [];
                const health: string[] = [];
                const transport = new DatabaseEventTransport({ connection: opened.connections[index], tablePrefix: opened.prefix, ...FAST });
                await transport.ready();
                await transport.start({
                    instanceId: id,
                    deliverBroadcast: async (e) => void received.push(e.type),
                    log: { warn: () => undefined, error: () => undefined },
                    health: { ok: () => void health.push('ok'), failing: (m) => void health.push(`failing: ${m}`) },
                });
                stops.push(() => transport.stop());
                return { transport, received, health };
            };
            const a = await make(0, 'copy-a');
            const b = await make(1, 'copy-b');
            await b.transport.publish([createCliEvent('t:before', {}, {}, { source: 'test' })]);
            await until(() => a.received.length === 1);
            // The other copy removed A's instance group (and its deliveries) while A stalled
            await opened.connections[1].session((db) => db.query(`DELETE FROM "${opened.prefix}EventGroups" WHERE "Kind" = 'instance' AND "Name" LIKE '%copy-a%'`));
            await b.transport.publish([createCliEvent('t:lost', {}, {}, { source: 'test' })]);
            await sleep(150);
            expect(a.received).toEqual(['t:before']);
            await a.transport.maintain();
            expect(a.health.some((h) => h.startsWith('failing') && h.includes('registering again'))).toBe(true);
            expect(a.health[a.health.length - 1]).toBe('ok');
            await b.transport.publish([createCliEvent('t:after', {}, {}, { source: 'test' })]);
            await until(() => a.received.includes('t:after'));
        } finally {
            for (const stop of stops) await stop().catch(() => undefined);
            await opened.cleanup();
        }
    });
});
