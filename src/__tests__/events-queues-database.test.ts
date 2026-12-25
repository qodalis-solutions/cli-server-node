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
    });
}

suite('SQLite', sqliteBackend);
if (PG) suite('PostgreSQL', postgresBackend);
else describe.skip('database events transport on PostgreSQL (set QCLI_TEST_POSTGRES)', () => it('needs a PostgreSQL', () => undefined));
