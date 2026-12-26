/** Two copies over the database events transport (SQLite, two handles on one file): heartbeats, the copies list and forwarded log lines (contract 29.1). */
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import { DatabaseEventTransport } from '../../plugins/events-database/database-event-transport';
import { CliEventBus } from '../services/cli-event-bus';
import { CopiesService, type CopiesSource } from '../events/copies';
import { RemoteLogs, type RemoteLogEntry } from '../events/remote-logs';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(condition: () => boolean, ms = 8000): Promise<void> {
    const end = Date.now() + ms;
    while (!condition()) {
        if (Date.now() > end) throw new Error('timed out waiting for the condition');
        await sleep(10);
    }
}
const FAST = { pollMs: 25, batchWindowMs: 5, groupCacheMs: 0, retryDelay: () => 30, stopWaitMs: 100, refreshMs: 60_000 };
const source = (version: string): CopiesSource => ({ version, plugins: () => ['jobs@1'], runs: () => ({ jobs: true, flows: null, outbox: null }), failing: () => [], status: () => ({ cpu: 1, memory: 50 }), eventsFailing: () => false });

describe('copies over the database transport', () => {
    const cleanups: Array<() => Promise<void> | void> = [];
    afterEach(async () => {
        for (const c of cleanups.splice(0).reverse()) await c();
    });

    async function rig() {
        const dir = mkdtempSync(join(tmpdir(), 'qcli-copies-'));
        const file = join(dir, 'events.db');
        const first = new Database(file);
        first.pragma('journal_mode = WAL');
        const second = new Database(file);
        cleanups.push(() => {
            first.close();
            second.close();
            rmSync(dir, { recursive: true, force: true });
        });
        const make = async (db: Database.Database, id: string, version: string) => {
            const transport = new DatabaseEventTransport({ connection: sqliteConnection(db), tablePrefix: 'Qcli', ...FAST });
            await transport.ready();
            const bus = new CliEventBus({ instanceId: id, transport });
            await bus.start();
            const service = new CopiesService(bus, source(version));
            const got: RemoteLogEntry[] = [];
            const logs = new RemoteLogs(bus, () => (entry) => void got.push(entry));
            service.start();
            logs.start();
            cleanups.push(async () => {
                service.stop();
                logs.stop();
                await bus.stop();
            });
            return { bus, service, got };
        };
        return { a: await make(first, 'copy-a', '1.0.0'), b: await make(second, 'copy-b', '2.0.0') };
    }

    it('each copy sees the other through its heartbeat, with its version, and sums nothing it did not receive', async () => {
        const { a, b } = await rig();
        await a.service.tick();
        await b.service.tick();
        await until(() => a.service.copies().length === 2 && b.service.copies().length === 2);
        const seen = a.service.copies().find((c) => c.instanceId === 'copy-b')!;
        expect(seen).toMatchObject({ self: false, role: 'all', version: '2.0.0', runs: { jobs: true } });
        expect(b.service.heartbeatOf('copy-a')?.version).toBe('1.0.0');
        // The groups of the shared table count every copy that consumes them
        a.bus.subscribe('x:*', () => undefined, { group: 'x.work' });
        await a.service.tick();
        await until(() => b.service.heartbeatOf('copy-a')?.runs.groups.includes('x.work') === true);
        expect(b.service.consumersOf('x.work')).toBe(1);
        expect(a.service.droppedHeartbeats + b.service.droppedHeartbeats).toBe(0);
    });

    it('a warning on one copy reaches the other with the first copy\'s name, an info line does not', async () => {
        const { a, b } = await rig();
        await a.bus.publish('log:entry', { level: 'INFO', message: 'quiet', source: 's' }, undefined, { local: true });
        await a.bus.publish('log:entry', { level: 'ERROR', message: 'boom', source: 's' }, undefined, { local: true });
        await until(() => b.got.length === 1);
        await sleep(100);
        expect(b.got).toHaveLength(1);
        expect(b.got[0]).toMatchObject({ level: 'ERROR', message: 'boom', instanceId: 'copy-a' });
        expect(a.got).toHaveLength(0);
    });
});
