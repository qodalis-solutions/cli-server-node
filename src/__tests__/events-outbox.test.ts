/** The event outbox (contract section 7): written in the caller's transaction, relayed in order, kept while the transport refuses, one relay at a time. */
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import type { CliEvent, CliEventRelay } from '@qodalis/cli-server-abstractions';
import { CliDatabases, CliMigrationRunner, postgresConnection, sqliteConnection, type CliSqlConnection, type CliSqlSession } from '@qodalis/cli-server-plugin-databases';
import { CliEventBus } from '../services/cli-event-bus';
import { MemoryEventTransport } from '../events/memory-event-transport';

const PG = process.env.QCLI_TEST_POSTGRES ?? process.env.FLOWS_TEST_PG;

const tx = async (connection: CliSqlConnection, fn: (db: CliSqlSession) => Promise<void>, commit = true): Promise<void> => {
    await connection.session(async (db) => {
        await db.exec(db.dialect === 'sqlite' ? 'BEGIN IMMEDIATE' : 'BEGIN');
        try {
            await fn(db);
            await db.exec(commit ? 'COMMIT' : 'ROLLBACK');
        } catch (err) {
            await db.exec('ROLLBACK');
            throw err;
        }
    });
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function suite(name: string, open: () => Promise<{ connections: CliSqlConnection[]; prefix: string; cleanup: () => Promise<void> }>): void {
    describe(`event outbox on ${name}`, () => {
        const cleanups: Array<() => Promise<void>> = [];
        afterEach(async () => {
            for (const c of cleanups.splice(0)) await c().catch(() => undefined);
        });

        async function rig(relay: CliEventRelay, which = 0, outboxOptions: { batch?: number } = {}) {
            const opened = await open();
            cleanups.push(opened.cleanup);
            const databases = new CliDatabases();
            databases.add(new CliMigrationRunner('main', { connection: opened.connections[which], tablePrefix: opened.prefix }));
            databases.setEventRelay(relay);
            const outbox = databases.outbox('main', { relayMs: 3_600_000, ...outboxOptions });
            cleanups.push(async () => databases.dispose());
            await outbox.ready();
            const rows = async (): Promise<number> => Number((await opened.connections[which].session((db) => db.query<{ n: unknown }>(`SELECT COUNT(*) AS n FROM "${opened.prefix}EventOutbox"`)))[0].n);
            return { opened, databases, outbox, rows, connection: opened.connections[which] };
        }

        it('a failed schema check is tried again at the next use and a failing relay cycle is logged, the relay never stops for good', async () => {
            const { outbox } = await rig({ publish: async () => undefined });
            const o = outbox as unknown as { _ready: Promise<void>; readyFailed: boolean; makeReady: () => Promise<void>; cycle: () => Promise<number>; options: { onError?: (m: string) => void; relayMs?: number }; lastRelayError: number };
            const failed = Promise.reject(new Error('blip'));
            failed.catch(() => undefined);
            o._ready = failed;
            o.readyFailed = true;
            await expect(outbox.ready()).resolves.toBeUndefined();
            // a cycle that throws is logged by the interval's catch, and the next tick still runs
            const messages: string[] = [];
            o.options.onError = (m) => void messages.push(m);
            o.options.relayMs = 15;
            let calls = 0;
            o.cycle = async () => {
                calls++;
                throw new Error('boom');
            };
            outbox.stop();
            outbox.start();
            await sleep(120);
            outbox.stop();
            expect(calls).toBeGreaterThan(2);
            expect(messages).toHaveLength(1);
            expect(messages[0]).toContain('boom');
        });

        it('the event is published when the transaction commits and not when it rolls back; the row is deleted after', async () => {
            const bus = new CliEventBus();
            const seen: CliEvent[] = [];
            bus.subscribe('o:*', (e) => void seen.push(e));
            const { outbox, rows, connection } = await rig({ publish: (t, d, a, o) => bus.publishDurable(t, d, a, o) });
            await tx(connection, async (db) => void (await outbox.enqueue(db, 'o:rolled-back', { n: 1 })), false);
            expect(await outbox.relayOnce()).toBe(0);
            expect(await rows()).toBe(0);
            let id = '';
            await tx(connection, async (db) => {
                id = await outbox.enqueue(db, 'o:committed', { n: 2 }, { userId: 'u1' }, { source: 'orders', correlationId: 'c1' });
            });
            expect(await rows()).toBe(1);
            expect(seen).toHaveLength(0);
            expect(await outbox.relayOnce()).toBe(1);
            expect(await rows()).toBe(0);
            expect(seen).toHaveLength(1);
            expect(seen[0]).toMatchObject({ id, type: 'o:committed', source: 'orders', correlationId: 'c1', data: { n: 2 } });
        });

        it('a full paused group fails nobody: publishChecked and the relay succeed, the row is relayed once and the other groups get the event once (contract 33)', async () => {
            const bus = new CliEventBus({ transport: new MemoryEventTransport({ maxPending: 2 }) });
            const other: string[] = [];
            const everyone: string[] = [];
            bus.subscribe('o:*', () => undefined, { group: 'o.slow' });
            bus.subscribe('o:*', (e) => void other.push(e.id), { group: 'o.other' });
            bus.subscribe('o:*', (e) => void everyone.push(e.id));
            await bus.start();
            await bus.setGroupState('o.slow', 'paused');
            let relayed = 0;
            const { outbox, rows, connection } = await rig({
                publish: async (t, d, a, o) => {
                    relayed++;
                    await bus.publishDurable(t, d, a, o, true);
                },
            });
            for (let i = 0; i < 4; i++) await expect(bus.publishChecked('o:direct', { i })).resolves.toBeUndefined();
            await tx(connection, async (db) => {
                for (let i = 0; i < 3; i++) await outbox.enqueue(db, 'o:row', { i });
            });
            expect(await outbox.relayOnce()).toBe(3);
            expect(await outbox.relayOnce()).toBe(0);
            expect(await rows()).toBe(0);
            expect(relayed).toBe(3);
            await bus.idle();
            expect(other).toHaveLength(7);
            expect(new Set(other).size).toBe(7);
            expect(everyone).toHaveLength(7);
            await bus.setGroupState('o.slow', 'running');
            await bus.stop();
        });

        it('rows relay in the order they were enqueued, and stay while the transport refuses', async () => {
            const published: string[] = [];
            let refuse = true;
            const { outbox, rows, connection } = await rig({
                publish: async (type) => {
                    if (refuse) throw new Error('broker down');
                    published.push(type);
                },
            });
            await tx(connection, async (db) => {
                for (let i = 0; i < 5; i++) await outbox.enqueue(db, `o:n${i}`);
            });
            expect(await outbox.relayOnce()).toBe(0);
            expect(await rows()).toBe(5);
            refuse = false;
            expect(await outbox.relayOnce()).toBe(5);
            expect(published).toEqual(['o:n0', 'o:n1', 'o:n2', 'o:n3', 'o:n4']);
            expect(await rows()).toBe(0);
        });

        it('a delay that can never be stored is refused when the row is written (over 16 KB of UTF-8), an immediate event of any size is not', async () => {
            const { outbox, rows, connection } = await rig({ publish: async () => undefined });
            const big = { text: 'é'.repeat(9000) };
            await expect(tx(connection, async (db) => void (await outbox.enqueue(db, 'o:later', big, undefined, { delaySeconds: 60 })))).rejects.toThrow(/at most 16 KB/);
            expect(await rows()).toBe(0);
            await tx(connection, async (db) => void (await outbox.enqueue(db, 'o:now', big)));
            await tx(connection, async (db) => void (await outbox.enqueue(db, 'o:later-small', { n: 1 }, undefined, { delaySeconds: 60 })));
            expect(await rows()).toBe(2);
        });

        it('a delayed row the transport refuses for good is removed; one refused because the store is full is kept and does not hold up the rows behind it', async () => {
            const published: string[] = [];
            const messages: string[] = [];
            const { outbox, rows, connection } = await rig(
                {
                    publish: async (type) => {
                        if (type === 'o:forever') throw Object.assign(new Error('the transport holds no delayed events'), { refused: true });
                        if (type.startsWith('o:full')) throw Object.assign(new Error('too many scheduled'), { deferred: true });
                        published.push(type);
                    },
                },
                0,
                { batch: 2 },
            );
            (outbox as unknown as { options: { onError?: (m: string) => void } }).options.onError = (m) => void messages.push(m);
            await tx(connection, async (db) => {
                await outbox.enqueue(db, 'o:forever');
                await outbox.enqueue(db, 'o:full1');
                await outbox.enqueue(db, 'o:full2');
                for (let i = 0; i < 3; i++) await outbox.enqueue(db, `o:ok${i}`);
            });
            // First cycle (2 rows): the forever row goes, the full one is deferred. Next cycles skip the deferred rows and serve the ones behind them
            await outbox.relayOnce();
            await outbox.relayOnce();
            await outbox.relayOnce();
            await outbox.relayOnce();
            expect(published).toEqual(['o:ok0', 'o:ok1', 'o:ok2']);
            expect(await rows()).toBe(2);
            expect(messages.some((m) => m.includes('o:forever') && m.includes('removed'))).toBe(true);
        });

        it('a partial refusal deletes only the relayed rows', async () => {
            const published: string[] = [];
            const { outbox, rows, connection } = await rig({
                publish: async (type) => {
                    if (type === 'o:bad') throw new Error('refused');
                    published.push(type);
                },
            });
            await tx(connection, async (db) => {
                await outbox.enqueue(db, 'o:a');
                await outbox.enqueue(db, 'o:bad');
                await outbox.enqueue(db, 'o:c');
            });
            expect(await outbox.relayOnce()).toBe(2);
            expect(published).toEqual(['o:a', 'o:c']);
            expect(await rows()).toBe(1);
        });
    });
}

suite('SQLite', async () => {
    const db = new Database(':memory:');
    return { connections: [sqliteConnection(db)], prefix: 'Qcli', cleanup: async () => void db.close() };
});

if (PG) {
    suite('PostgreSQL', async () => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { Pool } = require('pg') as typeof import('pg');
        const pool = new Pool({ connectionString: PG, max: 8 });
        const prefix = `T${Math.random().toString(36).slice(2, 8)}`;
        return {
            connections: [postgresConnection(pool as never)],
            prefix,
            cleanup: async () => {
                for (const table of ['EventOutbox', 'MigrationRuns', 'Migrations']) await pool.query(`DROP TABLE IF EXISTS "${prefix}${table}"`);
                await pool.end();
            },
        };
    });

    describe('event outbox: one relay at a time (PostgreSQL advisory lock)', () => {
        it('a second copy relaying while the first holds the lock publishes nothing; each row is published once', async () => {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const { Pool } = require('pg') as typeof import('pg');
            const pools = [new Pool({ connectionString: PG, max: 6 }), new Pool({ connectionString: PG, max: 6 })];
            const prefix = `T${Math.random().toString(36).slice(2, 8)}`;
            const published: string[] = [];
            let release!: () => void;
            const gate = new Promise<void>((resolve) => (release = resolve));
            const make = (index: number, slow: boolean) => {
                const databases = new CliDatabases();
                databases.add(new CliMigrationRunner('main', { connection: postgresConnection(pools[index] as never), tablePrefix: prefix }));
                databases.setEventRelay({
                    publish: async (type) => {
                        if (slow) await gate;
                        published.push(`${index}:${type}`);
                    },
                });
                return { databases, outbox: databases.outbox('main', { relayMs: 3_600_000 }) };
            };
            const first = make(0, true);
            const second = make(1, false);
            try {
                await first.outbox.ready();
                await second.outbox.ready();
                await first.outbox.relayOnce().catch(() => undefined);
                await pools[0].query(`INSERT INTO "${prefix}EventOutbox" ("Id","Type","DataJson","AudienceJson","OptionsJson","CreatedAt") VALUES ('1','o:one','{}','{}','{}','2026-12-25T10:00:00.000Z')`);
                const slowRun = first.outbox.relayOnce();
                await sleep(200);
                // the first copy holds the lock inside its publish: the second finds it taken
                expect(await second.outbox.relayOnce()).toBe(0);
                expect(published).toEqual([]);
                release();
                expect(await slowRun).toBe(1);
                expect(published).toEqual(['0:o:one']);
                expect(await second.outbox.relayOnce()).toBe(0);
            } finally {
                first.databases.dispose();
                second.databases.dispose();
                for (const table of ['EventOutbox', 'MigrationRuns', 'Migrations']) await pools[0].query(`DROP TABLE IF EXISTS "${prefix}${table}"`);
                await Promise.all(pools.map((p) => p.end()));
            }
        });
    });
}
