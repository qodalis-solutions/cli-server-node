/** What plugins register on the Cache tab (contract 35.4): flows compiled graphs and expressions, the events database transport's group rows, docker folder checks. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { databasesPluginEntry, sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import { eventsDatabasePluginEntry } from '@qodalis/cli-server-plugin-events-database';
import { createCliServer } from '../create-cli-server';
import { CliFlowsBuilder } from '../../plugins/flows/index';
import { V1 } from './command-test-helpers';
import { DOCKER, startDocker, type DockerHarness } from './docker/docker-test-helpers';

const closers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
    for (const c of closers.splice(0)) await c();
});

const registeredIds = async (cli: { cache: { storesStats(): Promise<Array<{ id: string; kind: string }>> } }) => (await cli.cache.storesStats()).filter((s) => s.kind === 'registered').map((s) => s.id);

const hello = { schema: 1, nodes: [{ id: 'trigger', type: 'trigger.manual', config: {} }, { id: 'done', type: 'control.end', config: { output: { text: '{{ trigger.input.name }}' } } }], edges: [{ id: 'e1', from: 'trigger', to: 'done', port: 'out' }] };

describe('flows registers its local caches', () => {
    it('compiled graphs and expressions are listed, count what they hold, clear and are gone when the plugin stops', async () => {
        const cli = createCliServer({ allowAnonymousAdmin: true });
        const flows = new CliFlowsBuilder().useMemory().setConsoleDir(false).build();
        cli.mountPlugin(flows);
        expect(await registeredIds(cli)).toEqual(['flows.compiled-graphs', 'flows.expressions']);
        await flows.service.create({ userId: 'root', userName: 'root', can: () => true, permissions: ['*'] } as never, { name: 'hello', definition: hello });
        await flows.service.publish({ userId: 'root', userName: 'root', can: () => true, permissions: ['*'] } as never, 'hello', {});
        const run = await request(cli.app).post(`${V1}/flows/hello/run`).send({ input: { name: 'x' } });
        expect(run.status).toBeLessThan(300);
        for (let i = 0; i < 100 && (await cli.cache.storesStats()).find((s) => s.id === 'flows.compiled-graphs')!.entries === 0; i++) await new Promise((r) => setTimeout(r, 20));
        const info = (id: string) => request(cli.app).get(`${V1}/cache/stats`).then((r) => (r.body.stores as Array<Record<string, any>>).find((s) => s.id === id)!);
        expect(await info('flows.compiled-graphs')).toMatchObject({ kind: 'registered', plugin: 'flows', canClear: true });
        expect((await info('flows.compiled-graphs')).entries).toBeGreaterThan(0);
        expect((await info('flows.expressions')).entries).toBeGreaterThan(0);
        expect((await request(cli.app).post(`${V1}/cache/clear`).send({ registered: 'flows.compiled-graphs' })).body.deleted).toBeGreaterThan(0);
        expect((await info('flows.compiled-graphs')).entries).toBe(0);
        await flows.dispose();
        expect(await registeredIds(cli)).toEqual([]);
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
});

describe('the events database transport registers its group rows', () => {
    it('stats only: the plugin passes a function, the transport never calls the cache', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'qcli-reg-events-'));
        const db = new Database(':memory:');
        closers.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
        const cli = createCliServer({ dataDir: dir, events: { transport: 'database' }, instanceId: 'copy-1' });
        cli.builder.addPlugin(databasesPluginEntry, { configure: (b: { addDatabase(name: string, o: object): unknown }) => b.addDatabase('main', { connection: sqliteConnection(db) }) });
        cli.builder.addPlugin(eventsDatabasePluginEntry, { database: 'main', pollMs: 25 });
        await cli.serverPlugins.ready();
        await cli.startEvents();
        closers.push(() => cli.eventBus.stop());
        cli.eventBus.subscribe('app:*', () => undefined, { group: 'test.reg' });
        await cli.eventBus.publish('app:one', {});
        await new Promise((r) => setTimeout(r, 100));
        const row = (await cli.cache.storesStats()).find((s) => s.id === 'events-database.groups');
        expect(row).toMatchObject({ kind: 'registered', plugin: 'events-database', canClear: false });
        expect(row!.entries).toBeGreaterThan(0);
        // the transport's own file does not call the cache
        const { readFileSync } = await import('fs');
        expect(readFileSync(join(__dirname, '../../plugins/events-database/database-event-transport.ts'), 'utf8')).not.toMatch(/ICliCache|registerLocal|\.cache\.(get|set|local)/);
    });
});

describe('docker registers its folder checks', () => {
    let h: DockerHarness | undefined;
    afterEach(async () => {
        await h?.dispose();
        h = undefined;
    });
    it('listed, clearable, gone when the plugin is disposed', async () => {
        h = await startDocker();
        await request(h.cli.app).get(`${DOCKER}/stacks`);
        const row = (await h.cli.cache.storesStats()).find((s) => s.id === 'docker.folder-checks');
        expect(row).toMatchObject({ kind: 'registered', plugin: 'docker', canClear: true });
        await h.cli.cache.registered('docker.folder-checks')!.clear!();
        expect((await h.cli.cache.storesStats()).find((s) => s.id === 'docker.folder-checks')!.entries).toBe(0);
    });
});
