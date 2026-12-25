/** Flows over the database events transport (contract section 17): a wait registered through one copy is resumed by an event consumed by the other. */
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import { DatabaseEventTransport } from '../../plugins/events-database/database-event-transport';
import { SqlFlowsStore } from '../../plugins/flows/sql-store';
import { EventWaiters } from '../../plugins/flows/wait-for-event';
import { CliEventBus } from '../services/cli-event-bus';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean | Promise<boolean>, ms = 8000) => {
    const end = Date.now() + ms;
    while (!(await cond())) {
        if (Date.now() > end) throw new Error('timed out');
        await sleep(15);
    }
};

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
    for (const c of cleanups.splice(0).reverse()) await c();
});

describe('flows event waits over the database transport, two copies on one database', () => {
    it('a wait registered through copy A is resumed once, by whichever copy consumes the event; no wait is left after delivery or run end', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'qcli-flows-two-'));
        const file = join(dir, 'x.db');
        const handles = [new Database(file), new Database(file)];
        handles[0].pragma('journal_mode = WAL');
        cleanups.push(() => {
            handles.forEach((h) => h.close());
            rmSync(dir, { recursive: true, force: true });
        });
        const signals: string[] = [];
        const make = async (i: number) => {
            {
                const connection = sqliteConnection(handles[i]);
                const store = new SqlFlowsStore({ connection });
                await store.ready();
                const transport = new DatabaseEventTransport({ connection, pollMs: 25, batchWindowMs: 5, groupCacheMs: 0, retryDelay: () => 30, stopWaitMs: 100 });
                await transport.ready();
                const bus = new CliEventBus({ transport, instanceId: `copy-${i}` });
                const waiters = new EventWaiters({
                    service: () => ({ signal: async (runId: string, nodeId: string) => void signals.push(`${i}:${runId}:${nodeId}`) }) as never,
                    store,
                    eventBus: bus,
                    clock: () => new Date(),
                });
                await waiters.start();
                cleanups.push(async () => {
                    waiters.dispose();
                    await bus.stop();
                });
                return { store, bus, waiters };
            }
        };
        // one after the other: two SQLite handles applying migrations at the same moment lock each other out
        const copies = [await make(0), await make(1)];
        await Promise.all(copies.map((c) => c.bus.start()));
        await sleep(150);
        const [a, b] = copies;
        // the wait is registered through copy A's step
        const register = (runId: string) =>
            a.waiters.step().execute!({
                config: { event: 'order:paid', timeout: '1h', match: { 'data.shop': 'north' } },
                runId,
                nodeId: 'wait',
                visit: 1,
                now: () => new Date(),
                caller: { permissions: [] },
            } as never);
        await register('run-1');
        await register('run-2');
        expect((await a.store.eventWaitsOfTypes(['order:paid'])).length).toBe(2);
        // copy B publishes the event; one handler of the group acts, on whichever copy
        await b.bus.publish('order:paid', { shop: 'north' });
        await until(() => signals.length >= 2);
        await sleep(200);
        expect(signals.map((s) => s.split(':').slice(1).join(':')).sort()).toEqual(['run-1:wait', 'run-2:wait']);
        // no wait is left after delivery
        expect(await a.store.eventWaitsOfTypes(['order:paid'])).toEqual([]);
        // a wait of a run that ended is dropped with the run
        await register('run-3');
        expect((await b.store.eventWaitsOfTypes(['order:paid'])).length).toBe(1);
        await a.waiters.runEnded('run-3');
        expect(await b.store.eventWaitsOfTypes(['order:paid'])).toEqual([]);
        // an event that does not match leaves a wait in place; it is read once, and never delivered twice
        await register('run-4');
        await b.bus.publish('order:paid', { shop: 'south' });
        await sleep(300);
        expect(signals).toHaveLength(2);
        expect((await a.store.eventWaitsOfTypes(['order:paid'])).length).toBe(1);
    });
});
