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
    });
}

suite('SQLite', sqliteBackend);
if (PG) suite('PostgreSQL', postgresBackend);
