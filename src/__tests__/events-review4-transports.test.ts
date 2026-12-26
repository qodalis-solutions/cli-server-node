/**
 * Review 4 of the transports (contract 30): the database transport on SQLite (two handles on one file) and, when QCLI_TEST_POSTGRES is set, on PostgreSQL.
 */
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createCliEvent, type CliEvent, type CliEventGroup, type CliEventTransportHost } from '@qodalis/cli-server-abstractions';
import { postgresConnection, sqliteConnection, type CliSqlConnection } from '@qodalis/cli-server-plugin-databases';
import { CliEventBus } from '../services/cli-event-bus';
import { MemoryEventTransport } from '../events/memory-event-transport';
import { CliEventBus as Bus } from '../services/cli-event-bus';
import { RabbitEventTransport, type GroupStateStore } from '../../plugins/events-rabbitmq/rabbit-event-transport';
import { groupStateStore } from '../../plugins/events-rabbitmq/plugin';
import { DatabaseEventTransport, EVENTS_TABLES, type DatabaseEventTransportOptions } from '../../plugins/events-database/database-event-transport';

const PG = process.env.QCLI_TEST_POSTGRES ?? process.env.FLOWS_TEST_PG;

interface Backend {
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
                for (const table of [...EVENTS_TABLES, 'ScheduledEvents'].reverse().concat(['MigrationRuns', 'Migrations'] as never)) await pools[0].query(`DROP TABLE IF EXISTS "${prefix}${table}"`);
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

const event = (type: string, n = 0) => createCliEvent(type, { n }, {}, { source: 'test' });
const FAST: Partial<DatabaseEventTransportOptions> = { pollMs: 25, batchWindowMs: 5, groupCacheMs: 0, retryDelay: () => 30, stopWaitMs: 100, refreshMs: 60_000 };

function suite(name: string, backend: Backend): void {
    describe(`review 4 on the database transport on ${name}`, () => {
        const cleanups: Array<() => Promise<void>> = [];
        const transports: DatabaseEventTransport[] = [];
        afterEach(async () => {
            for (const t of transports.splice(0)) await t.stop().catch(() => undefined);
            for (const c of cleanups.splice(0)) await c().catch(() => undefined);
        });

        async function rig() {
            const opened = await backend.open();
            cleanups.push(opened.cleanup);
            const make = async (index: 0 | 1, id: string, options: Partial<DatabaseEventTransportOptions> = {}) => {
                const transport = new DatabaseEventTransport({ connection: opened.connections[index], tablePrefix: opened.prefix, ...FAST, ...options });
                const host: CliEventTransportHost = {
                    instanceId: id,
                    deliverBroadcast: async () => undefined,
                    log: { warn: () => undefined, error: () => undefined },
                    health: { ok: () => undefined, failing: () => undefined },
                };
                await transport.ready();
                await transport.start(host);
                transports.push(transport);
                return transport;
            };
            const query = async <T = Record<string, unknown>>(base: string, columns: string, where = ''): Promise<T[]> => opened.connections[0].session((db) => db.query<T>(`SELECT ${columns} FROM "${opened.prefix}${base}"${where}`));
            return { make, query, opened };
        }
        const event = (type: string, n = 0) => createCliEvent(type, { n }, {}, { source: 'test' });
        const group = (nameOfGroup: string, pattern: string, handler: CliEventGroup['handler'], extra: Partial<CliEventGroup> = {}): CliEventGroup => ({ name: nameOfGroup, pattern, maxAttempts: 5, source: 'test', handler, ...extra });

        it('transports #1: a paused group stays paused after a restart and when a group is added: nothing is delivered before its state is read', async () => {
            const { make } = await rig();
            const first = await make(0, 'one');
            const handled: string[] = [];
            await first.addGroup(group('test.work', 't:*', (e) => void handled.push(e.id)));
            await first.setGroupState('test.work', 'paused');
            await first.stop();
            for (let i = 0; i < 5; i++) {
                const second = await make(1, 'two');
                await second.publish([event('t:x', i)]);
                await second.stop();
            }
            // A new copy starts with a long poll: only the wake of addGroup could deliver before the first full poll
            const fresh = await make(0, 'three', { pollMs: 5_000 });
            await fresh.addGroup(group('test.work', 't:*', (e) => void handled.push(e.id)));
            await sleep(400);
            expect(handled).toEqual([]);
            expect((await fresh.stats()).groups.find((g) => g.group === 'test.work')).toMatchObject({ state: 'paused', pending: 5 });
            await fresh.setGroupState('test.work', 'running');
            await until(() => handled.length === 5);
        });

        it('api #4: the declaration of a group is stored with it, so a copy that did not subscribe it still lists it as system and not purgeable', async () => {
            const { make } = await rig();
            const a = await make(0, 'copy-a');
            await a.addGroup(group('plug.work', 't:*', () => undefined, { declaration: { system: true, purge: false, pauseEffect: 'Nothing runs', title: 'Plug' } }));
            const b = await make(1, 'copy-b');
            const bus = new CliEventBus({ transport: b });
            await bus.start();
            const listed = (await bus.listGroups()).find((g) => g.group === 'plug.work');
            expect(listed).toMatchObject({ system: true, purge: false, pauseEffect: 'Nothing runs', consumers: 0 });
            await expect(bus.purgeGroup('plug.work', { confirm: 'plug.work' })).rejects.toMatchObject({ status: 409, code: 'not_purgeable' });
            await bus.stop();
        });

        it('transports #11: a failed release of claims (the database blips) is logged and the pass goes on with the other groups', async () => {
            const { make } = await rig();
            const logs: string[] = [];
            const a = await make(0, 'copy-a');
            (a as unknown as { host: CliEventTransportHost }).host.log.warn = (m: string) => void logs.push(m);
            const handled: string[] = [];
            await a.addGroup(group('test.one', 't:*', () => void handled.push('one')));
            await a.addGroup(group('test.two', 'u:*', () => void handled.push('two')));
            const inner = a as unknown as { claim(g: { name: string }, limit: number): Promise<unknown[]>; releaseClaims(c: unknown[]): Promise<void> };
            const claim = inner.claim.bind(a);
            let paused = false;
            inner.claim = async (g, limit) => {
                const claimed = await claim(g, limit);
                if (!paused && claimed.length && g.name === 'test.one') {
                    paused = true;
                    await a.setGroupState('test.one', 'paused');
                }
                return claimed;
            };
            inner.releaseClaims = async () => {
                throw new Error('the database blipped');
            };
            await a.publish([event('t:job', 1)]);
            await until(() => paused);
            await a.publish([event('u:job', 1)]);
            // The other group is served in spite of the failed release
            await until(() => handled.includes('two'));
            expect(logs.join(' ')).toContain('test.one');
        });
    });
}

suite('SQLite', sqliteBackend);
if (PG) suite('PostgreSQL', postgresBackend);

describe('review 4 transports #2: pausing is one entry per group', () => {
    it('two copies pausing different groups at the same moment keep both in the shared store', async () => {
        const stored = new Map<string, boolean>();
        const store: GroupStateStore = { durable: true, read: async () => [...stored.keys()], set: async (g, p) => void (p ? stored.set(g, true) : stored.delete(g)) };
        const opts = { url: 'amqp://nowhere', secret: 'x'.repeat(40), groupStates: store };
        const a = new RabbitEventTransport(opts);
        const b = new RabbitEventTransport(opts);
        await Promise.all([a.setGroupState('test.one', 'paused'), b.setGroupState('test.two', 'paused')]);
        expect([...stored.keys()].sort()).toEqual(['test.one', 'test.two']);
        await a.setGroupState('test.one', 'running');
        expect([...stored.keys()]).toEqual(['test.two']);
    });

    it('groupStateStore keeps one config entry per group and reads them back', async () => {
        const values: Record<string, unknown> = {};
        const config = {
            source: 'file',
            read: async () => ({ values: { ...values }, version: 1 }),
            write: async (_p: string, _s: string, changes: Record<string, unknown>) => {
                for (const [k, v] of Object.entries(changes)) if (v === null) delete values[k]; else values[k] = v;
                return { values: { ...values }, version: 2 };
            },
        };
        const store = groupStateStore(config as never, 'events-rabbitmq');
        await store.set('flows.triggers', true);
        await store.set('jobs.events', true);
        expect((await store.read()).sort()).toEqual(['flows.triggers', 'jobs.events']);
        await store.set('flows.triggers', false);
        expect(await store.read()).toEqual(['jobs.events']);
    });
});

describe.skipIf(!process.env.QCLI_TEST_RABBITMQ)('review 4 transports #3: a pause is applied from the announcement on RabbitMQ', () => {
    const all: RabbitEventTransport[] = [];
    afterEach(async () => {
        for (const t of all.splice(0)) await t.stop().catch(() => undefined);
    });
    it('with a config store in memory on each copy, the other copy stops too (it follows the announcement, no store needed)', async () => {
        const exchange = `qcli.test.rv4.${Math.random().toString(36).slice(2, 8)}`;
        const memStore = (): GroupStateStore => {
            const p = new Set<string>();
            return { durable: false, read: async () => [...p], set: async (g, on) => void (on ? p.add(g) : p.delete(g)) };
        };
        const copy = async (id: string, groupStates?: GroupStateStore) => {
            const t = new RabbitEventTransport({ url: process.env.QCLI_TEST_RABBITMQ!, secret: 'a-secret-that-is-at-least-32-characters-long', exchange, stopWaitMs: 200, ...(groupStates ? { groupStates } : {}) });
            await t.start({ instanceId: id, deliverBroadcast: async () => undefined, log: { warn: () => undefined, error: () => undefined }, health: { ok: () => undefined, failing: () => undefined } });
            all.push(t);
            return t;
        };
        const a = await copy('a', memStore());
        const b = await copy('b');
        const got: string[] = [];
        const g = (who: string) => ({ name: 'test.work', pattern: 't:*', maxAttempts: 3, source: 'test', handler: (_e: CliEvent) => void got.push(who) });
        await a.addGroup(g('a'));
        await b.addGroup(g('b'));
        expect(await a.setGroupState('test.work', 'paused')).toEqual({ durable: false });
        await sleep(500);
        await a.publish(Array.from({ length: 6 }, (_, i) => event('t:x', i)));
        await sleep(800);
        expect(got).toEqual([]);
    });
});

describe('review 4 transports #7: replay all and discard all end', () => {
    const failing = async () => {
        const bus = new Bus();
        bus.subscribe('t:*', () => { throw new Error('boom'); }, { group: 'test.bad', maxAttempts: 1 });
        await bus.start();
        for (let i = 0; i < 600; i++) await bus.publish('t:x', { i });
        await bus.idle();
        await sleep(5);
        return bus;
    };

    it('replay all on a group whose handler fails at once (maxAttempts 1) ends when the run is repeated with the `before` it answered', async () => {
        const bus = await failing();
        const first = await bus.actOnAllDeadLetters('test.bad', 'replay');
        expect(first).toMatchObject({ count: 500, more: true });
        const second = await bus.actOnAllDeadLetters('test.bad', 'replay', { before: first.before });
        expect(second).toMatchObject({ count: 100, more: false, before: first.before });
        await bus.stop();
    });

    it('discard all of 600 takes two calls: more, then done', async () => {
        const bus = await failing();
        const first = await bus.actOnAllDeadLetters('test.bad', 'discard');
        expect(first).toMatchObject({ count: 500, more: true });
        expect(await bus.actOnAllDeadLetters('test.bad', 'discard', { before: first.before })).toMatchObject({ count: 100, more: false });
        await bus.stop();
    });
});

describe('review 4 transports #11: a full memory queue of a paused group refuses publishes instead of dead-lettering', () => {
    it('with the bound reached the publish fails and nothing becomes a dead letter; the waiting events are delivered after the resume', async () => {
        const transport = new MemoryEventTransport({ maxPending: 5 });
        const logs: string[] = [];
        await transport.start({ instanceId: 'a', deliverBroadcast: async () => undefined, log: { warn: (m) => void logs.push(m), error: (m) => void logs.push(m) }, health: { ok: () => undefined, failing: () => undefined } });
        const handled: string[] = [];
        await transport.addGroup({ name: 'test.work', pattern: 't:*', maxAttempts: 3, source: 'test', handler: (e) => void handled.push(e.id) });
        await transport.setGroupState('test.work', 'paused');
        for (let i = 0; i < 5; i++) await transport.publish([event('t:x', i)]);
        await expect(transport.publish([event('t:x', 99)])).rejects.toThrow(/test\.work is full/);
        expect(logs.join(' ')).toContain('test.work');
        // said once a minute, not once per publish
        await expect(transport.publish([event('t:x', 100)])).rejects.toThrow(/test\.work is full/);
        await expect(transport.publish([event('t:x', 101)])).rejects.toThrow(/test\.work is full/);
        expect(logs.filter((l) => l.includes('test.work'))).toHaveLength(1);
        expect((await transport.stats()).groups[0]).toMatchObject({ pending: 5, dead: 0 });
        await transport.setGroupState('test.work', 'running');
        await until(() => handled.length === 5);
        expect((await transport.stats()).groups[0]).toMatchObject({ dead: 0 });
        await transport.stop();
    });
});

describe('review 5: a full paused group does not stop the other groups', () => {
    it('the other groups and the broadcast subscribers get the event, the caller is not failed, and the full group refuses only its own', async () => {
        const bus = new CliEventBus({ transport: new MemoryEventTransport({ maxPending: 3 }) });
        const running: string[] = [];
        const everyone: string[] = [];
        bus.subscribe('p:*', () => undefined, { group: 'p.slow' });
        bus.subscribe('*', (e) => void running.push(e.id), { group: 'all.events' });
        bus.subscribe('p:*', (e) => void everyone.push(e.id));
        await bus.start();
        await bus.setGroupState('p.slow', 'paused');
        const ids: string[] = [];
        for (let i = 0; i < 6; i++) {
            await bus.publish('p:x', { i });
        }
        await bus.idle();
        expect(running).toHaveLength(6);
        expect(everyone).toHaveLength(6);
        expect(ids).toHaveLength(0);
        expect((await bus.transportStats()).groups.find((g) => g.group === 'p.slow')).toMatchObject({ pending: 3, dead: 0 });
        await bus.setGroupState('p.slow', 'running');
        await bus.stop();
    });

    it('a transport-level publish serves every other group before it throws, and names only the full group', async () => {
        const transport = new MemoryEventTransport({ maxPending: 2 });
        await transport.start({ instanceId: 'a', deliverBroadcast: async () => undefined, log: { warn: () => undefined, error: () => undefined }, health: { ok: () => undefined, failing: () => undefined } });
        const other: string[] = [];
        await transport.addGroup({ name: 'a.full', pattern: 'p:*', maxAttempts: 1, source: 't', handler: () => undefined });
        await transport.addGroup({ name: 'b.other', pattern: '*', maxAttempts: 1, source: 't', handler: (e) => void other.push(e.id) });
        await transport.setGroupState('a.full', 'paused');
        for (let i = 0; i < 5; i++) await transport.publish([event('p:x', i)]).catch((e) => expect((e as { groups: string[] }).groups).toEqual(['a.full']));
        await transport.idle();
        expect(other).toHaveLength(5);
        await transport.stop();
    });
});
