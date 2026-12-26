/**
 * Groups as queues on the database transport (contract 28): registered groups, rate, pause, purge, replay all and scheduled events, on SQLite
 * (two handles on one file) and, when QCLI_TEST_POSTGRES (or FLOWS_TEST_PG) is set, on PostgreSQL (two pools).
 */
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createCliEvent, type CliEvent, type CliEventGroup, type CliEventTransportHost } from '@qodalis/cli-server-abstractions';
import { postgresConnection, sqliteConnection, type CliSqlConnection } from '@qodalis/cli-server-plugin-databases';
import { CliEventBus } from '../services/cli-event-bus';
import { DatabaseEventTransport, EVENTS_TABLES, type DatabaseEventTransportOptions } from '../../plugins/events-database/database-event-transport';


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
            const query = async <T = Record<string, unknown>>(base: (typeof EVENTS_TABLES)[number], columns: string, where = ''): Promise<T[]> =>
                opened.connections[0].session((db) => db.query<T>(`SELECT ${columns} FROM "${opened.prefix}${base}"${where}`));
            return { make, count, query, opened };
        }

        const event = (type: string, n = 0, options: { id?: string } = {}) => createCliEvent(type, { n }, {}, { source: 'test', ...options });
        const group = (nameOfGroup: string, pattern: string, handler: CliEventGroup['handler'], maxAttempts = 5): CliEventGroup => ({ name: nameOfGroup, pattern, maxAttempts, source: 'test', handler });

        it('a group registered without consuming is listed and its deliveries wait for a copy that consumes it', async () => {
            const { make, count } = await rig();
            const web = await make(0, 'web');
            const worker = await make(1, 'worker');
            const handled: string[] = [];
            await web.transport.addGroup({ ...group('test.work', 't:*', () => void handled.push('web')), consume: false });
            await web.transport.publish([event('t:one')]);
            await sleep(200);
            expect(handled).toEqual([]);
            expect((await web.transport.stats()).groups).toEqual([expect.objectContaining({ group: 'test.work', pending: 1, maxAttempts: 5 })]);
            expect(await count('EventDeliveries', ` WHERE "GroupName" = 'test.work'`)).toBe(1);
            await worker.transport.addGroup(group('test.work', 't:*', () => void handled.push('worker')));
            await until(() => handled.length === 1);
            expect(handled).toEqual(['worker']);
        });

        it('a group at 0.1 per second claims one delivery now and never dead-letters the ones that have not started (the naive claim of 50 would)', async () => {
            let now = Date.parse('2026-12-26T10:00:00.000Z');
            const { make, query } = await rig({ clock: () => new Date(now) });
            const a = await make(0, 'copy-a');
            const handled: string[] = [];
            await a.transport.addGroup({ ...group('test.slow', 't:*', (e) => void handled.push(e.id), 3), ratePerSecond: 0.1 });
            await a.transport.publish(Array.from({ length: 50 }, (_, i) => event('t:job', i)));
            await until(() => handled.length === 1);
            await sleep(300);
            expect(handled).toHaveLength(1);
            let rows = await query<{ Attempts: unknown; Status: string }>('EventDeliveries', '"Attempts", "Status"', ` WHERE "GroupName" = 'test.slow'`);
            expect(rows).toHaveLength(49);
            expect(rows.every((r) => Number(r.Attempts) === 0 && r.Status === 'pending')).toBe(true);
            // ten seconds later a token is there again
            now += 10_000;
            await until(() => handled.length === 2);
            await sleep(100);
            expect(handled).toHaveLength(2);
            rows = await query('EventDeliveries', '"Attempts", "Status"', ` WHERE "GroupName" = 'test.slow'`);
            expect(rows).toHaveLength(48);
            expect(await a.transport.stats().then((s) => s.groups[0].dead)).toBe(0);
        });

        it('pause: the other copy stops within a poll, the pause is in the table, resume delivers; other groups are not affected', async () => {
            const { make, query } = await rig();
            const a = await make(0, 'copy-a');
            const b = await make(1, 'copy-b');
            const handled: string[] = [];
            const other: string[] = [];
            await a.transport.addGroup(group('test.work', 't:*', () => void handled.push('a')));
            await b.transport.addGroup(group('test.work', 't:*', () => void handled.push('b')));
            await b.transport.addGroup(group('test.other', 't:*', () => void other.push('b')));
            expect(await a.transport.setGroupState('test.work', 'paused')).toEqual({ durable: true });
            expect((await query<{ State: string }>('EventGroups', '"State"', ` WHERE "Name" = 'test.work'`))[0].State).toBe('paused');
            await a.transport.publish(Array.from({ length: 5 }, (_, i) => event('t:job', i)));
            await until(() => other.length === 5);
            await sleep(200);
            expect(handled).toEqual([]);
            expect((await b.transport.stats()).groups.find((g) => g.group === 'test.work')).toMatchObject({ state: 'paused', pauseDurable: true, pending: 5, dead: 0 });
            await b.transport.setGroupState('test.work', 'running');
            await until(() => handled.length === 5);
            expect((await a.transport.stats()).groups.find((g) => g.group === 'test.work')).not.toHaveProperty('state');
        });

        it('pause after a claim: the claimed deliveries that did not start are released and no attempt is counted', async () => {
            const { make, query } = await rig();
            const a = await make(0, 'copy-a');
            const handled: string[] = [];
            await a.transport.addGroup(group('test.work', 't:*', () => void handled.push('a'), 2));
            // The group is paused in the moment between the claim and the start of the handlers
            const inner = a.transport as unknown as { claim(g: unknown, limit: number): Promise<unknown[]> };
            const claim = inner.claim.bind(a.transport);
            let paused = false;
            inner.claim = async (g, limit) => {
                const claimed = await claim(g, limit);
                if (!paused && claimed.length) {
                    paused = true;
                    await a.transport.setGroupState('test.work', 'paused');
                }
                return claimed;
            };
            await a.transport.publish(Array.from({ length: 4 }, (_, i) => event('t:job', i)));
            await until(() => paused);
            await sleep(300);
            expect(handled).toEqual([]);
            const rows = await query<{ Attempts: unknown; ClaimToken: unknown; LeaseUntil: unknown; Status: string }>('EventDeliveries', '"Attempts", "ClaimToken", "LeaseUntil", "Status"', ` WHERE "GroupName" = 'test.work'`);
            expect(rows).toHaveLength(4);
            expect(rows.every((r) => Number(r.Attempts) === 0 && r.ClaimToken === null && r.LeaseUntil === null && r.Status === 'pending')).toBe(true);
            await a.transport.setGroupState('test.work', 'running');
            await until(() => handled.length === 4);
        });

        it('purge drops this group\'s pending deliveries only: another group, the one in flight and the dead letters stay', async () => {
            const { make, count } = await rig();
            const a = await make(0, 'copy-a');
            let release!: () => void;
            const gate = new Promise<void>((r) => (release = r));
            const done: number[] = [];
            await a.transport.addGroup({
                ...group('test.work', 't:*', async (e) => {
                    if (e.data.n === 100) throw new Error('boom');
                    if (e.data.n === 0) await gate;
                    done.push(e.data.n as number);
                }, 1),
                parallel: 1,
            });
            await a.transport.addGroup({ ...group('test.other', 't:*', () => undefined), consume: false });
            await a.transport.publish([event('t:job', 100)]);
            await until(async () => (await a.transport.stats()).groups.find((g) => g.group === 'test.work')!.dead === 1);
            await a.transport.publish([event('t:job', 0)]);
            await until(async () => (await a.transport.stats()).groups.find((g) => g.group === 'test.work')!.inFlight === 1);
            await a.transport.publish([1, 2, 3].map((n) => event('t:job', n)));
            await until(async () => (await a.transport.stats()).groups.find((g) => g.group === 'test.work')!.pending === 3);
            expect(await a.transport.purgeGroup('test.work')).toBe(3);
            release();
            await until(() => done.length === 1);
            await sleep(150);
            expect(done).toEqual([0]);
            const g = (await a.transport.stats()).groups.find((x) => x.group === 'test.work')!;
            expect(g).toMatchObject({ pending: 0, inFlight: 0, dead: 1 });
            // the events are still there for the other group
            expect(await count('EventDeliveries', ` WHERE "GroupName" = 'test.other'`)).toBe(5);
            expect(await a.transport.purgeGroup('test.work')).toBe(0);
        });

        it('replay all and discard all take at most the limit per call', async () => {
            const { make } = await rig();
            const a = await make(0, 'copy-a');
            let failing = true;
            const ran: string[] = [];
            await a.transport.addGroup(
                group('test.work', 't:*', (e) => {
                    if (failing) throw new Error('boom');
                    ran.push(e.id);
                }, 1),
            );
            await a.transport.publish(Array.from({ length: 30 }, (_, i) => event('t:job', i)));
            await until(async () => (await a.transport.stats()).groups[0].dead === 30, 15_000);
            failing = false;
            expect(await a.transport.replay('test.work', undefined, 20)).toBe(20);
            await until(() => ran.length === 20);
            expect(await a.transport.replay('test.work', undefined, 20)).toBe(10);
            await until(() => ran.length === 30);
            failing = true;
            await a.transport.publish(Array.from({ length: 12 }, (_, i) => event('t:job', 100 + i)));
            await until(async () => (await a.transport.stats()).groups[0].dead === 12);
            expect(await a.transport.discard('test.work', undefined, 5)).toBe(5);
            expect((await a.transport.stats()).groups[0].dead).toBe(7);
        });

        describe('scheduled events', () => {
            const buses: CliEventBus[] = [];
            afterEach(async () => {
                for (const b of buses.splice(0)) await b.stop().catch(() => undefined);
            });
            async function copyOf(r: Awaited<ReturnType<typeof rig>>, index: 0 | 1, id: string, sweepMs = 40) {
                const transport = new DatabaseEventTransport({ connection: r.opened.connections[index], tablePrefix: r.opened.prefix, ...FAST });
                const bus = new CliEventBus({ transport, instanceId: id, scheduledSweepMs: sweepMs });
                const seen: CliEvent[] = [];
                bus.subscribe('t:*', (e) => void seen.push(e));
                const grouped: CliEvent[] = [];
                bus.subscribe('t:*', (e) => void grouped.push(e), { group: 'test.work' });
                await transport.ready();
                await bus.start();
                buses.push(bus);
                return { bus, seen, grouped, transport };
            }
            const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();

            for (const releaser of ['publisher', 'other'] as const) {
                it(`a delayed event reaches the publishing copy and the other copy, once each, when ${releaser === 'publisher' ? 'the publishing copy releases it' : 'the other copy releases it'}`, async () => {
                    const r = await rig();
                    const a = await copyOf(r, 0, 'copy-a', releaser === 'publisher' ? 40 : 3_600_000);
                    const b = await copyOf(r, 1, 'copy-b', releaser === 'publisher' ? 3_600_000 : 40);
                    const requestedBefore = Date.now();
                    await a.bus.publish('t:later', { n: 1 }, undefined, { notBefore: inMs(400) });
                    // nothing is on the transport before it is due: no copy sees it, no delivery exists
                    await sleep(150);
                    expect([a.seen.length, b.seen.length, a.grouped.length + b.grouped.length]).toEqual([0, 0, 0]);
                    expect(await r.count('EventDeliveries', ` WHERE "GroupName" = 'test.work'`)).toBe(0);
                    expect(await a.bus.scheduledCounts()).toEqual({ 't:later': 1 });
                    await until(() => a.seen.length === 1 && b.seen.length === 1 && a.grouped.length + b.grouped.length === 1);
                    await sleep(200);
                    expect([a.seen.length, b.seen.length, a.grouped.length + b.grouped.length]).toEqual([1, 1, 1]);
                    expect(a.seen[0].id).toBe(b.seen[0].id);
                    // the release time, not the time it was asked for; the request is kept
                    expect(Date.parse(a.seen[0].timestamp)).toBeGreaterThanOrEqual(requestedBefore + 400);
                    expect(Date.parse(b.seen[0].timestamp)).toBeGreaterThanOrEqual(requestedBefore + 400);
                    expect(Date.parse(b.seen[0].requestedAt!)).toBeLessThan(requestedBefore + 300);
                    expect(await a.bus.scheduledCounts()).toEqual({});
                });
            }

            it('a copy that restarted or started after the request still gets the event: it is a row, fanned out at release', async () => {
                const r = await rig();
                const a = await copyOf(r, 0, 'copy-a', 3_600_000);
                await a.bus.publish('t:later', {}, undefined, { notBefore: inMs(500) });
                await a.bus.stop(); // the publishing copy goes away
                const late = await copyOf(r, 1, 'copy-late');
                await until(() => late.seen.length === 1 && late.grouped.length === 1);
            });

            it('cancel: 404 once a copy claimed the row; list by pattern; the limit is enforced', async () => {
                const r = await rig();
                const a = await copyOf(r, 0, 'copy-a', 3_600_000);
                await a.bus.publish('t:first_one', {}, undefined, { notBefore: inMs(60_000) });
                await a.bus.publish('t:second%x', {}, undefined, { notBefore: inMs(120_000) });
                await a.bus.publish('other:thing', {}, undefined, { notBefore: inMs(300) });
                expect((await a.bus.listScheduled('t:*', 1, 10)).items.map((e) => e.type)).toEqual(['t:first_one', 't:second%x']);
                expect((await a.bus.listScheduled('t:first_one', 1, 10)).total).toBe(1);
                expect((await a.bus.listScheduled('*', 1, 2)).items).toHaveLength(2);
                // The database decides what is due (contract 30), so the row is waited for instead of asking with a later clock
                await new Promise((resolve) => setTimeout(resolve, 400));
                const claimed = await a.bus.scheduledStore!.claimDue(new Date(), 10, 60_000);
                expect(claimed.map((c) => c.event.type)).toEqual(['other:thing']);
                expect(await a.bus.cancelScheduled(claimed[0].event.id)).toBe(false);
                const first = (await a.bus.listScheduled('t:first_one', 1, 10)).items[0];
                expect(await a.bus.cancelScheduled(first.id)).toBe(true);
                expect(await a.bus.cancelScheduled(first.id)).toBe(false);
                Object.assign(a.bus.scheduledStore!, { limit: 2 });
                await expect(a.bus.publishChecked('t:x', {}, undefined, { notBefore: inMs(60_000) })).rejects.toMatchObject({ status: 429, code: 'too_many_scheduled' });
            });

            it('retention never deletes a scheduled event: it is not an event row until it is released', async () => {
                const r = await rig();
                const a = await copyOf(r, 0, 'copy-a', 3_600_000);
                await a.bus.publish('t:later', {}, undefined, { notBefore: inMs(6 * 86_400_000) });
                await a.transport.maintain({ retention: true });
                expect((await a.bus.listScheduled(undefined, 1, 10)).total).toBe(1);
                expect(await r.count('Events')).toBe(0);
            });
        });
    });
}

suite('SQLite', sqliteBackend);
if (PG) suite('PostgreSQL', postgresBackend);
else describe.skip('database events transport on PostgreSQL (set QCLI_TEST_POSTGRES)', () => it('needs a PostgreSQL', () => undefined));
