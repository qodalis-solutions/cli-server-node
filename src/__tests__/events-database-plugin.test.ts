/** The events-database plugin in a server: the entry mounts the transport, the bus uses it, the outbox relays through it. */
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { databasesPluginEntry, sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import { eventsDatabasePluginEntry } from '@qodalis/cli-server-plugin-events-database';
import { Router } from 'express';
import { eventFields } from '@qodalis/cli-server-abstractions';
import { createCliServer } from '../create-cli-server';
import type { CliDatabases } from '@qodalis/cli-server-plugin-databases';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dirs: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
    for (const c of closers.splice(0)) c();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('events-database as a server plugin', () => {
    it('with QCLI_EVENTS_TRANSPORT=database the bus runs over the database; a group acts once; the outbox relays through it', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'qcli-events-plugin-'));
        dirs.push(dir);
        const db = new Database(':memory:');
        closers.push(() => db.close());
        const cli = createCliServer({ dataDir: dir, events: { transport: 'database' }, instanceId: 'copy-1' });
        cli.builder.addPlugin(databasesPluginEntry, { configure: (b: { addDatabase(name: string, o: object): unknown }) => b.addDatabase('main', { connection: sqliteConnection(db) }) });
        cli.builder.addPlugin(eventsDatabasePluginEntry, { database: 'main', pollMs: 25 });
        await cli.serverPlugins.ready();
        await cli.startEvents();
        closers.push(() => void cli.eventBus.stop());
        expect(cli.eventBus.transportName).toBe('database');
        expect((await cli.eventBus.transportStats()).name).toBe('database');

        const got: string[] = [];
        cli.eventBus.subscribe('app:*', (e) => void got.push(e.type), { group: 'test.plugin' });
        await sleep(100);
        await cli.eventBus.publish('app:one', { n: 1 });
        // the outbox of the same database publishes through the same transport
        const databases = cli.builder.pluginServices.get<CliDatabases>('databases')!;
        const outbox = databases.outbox('main', { relayMs: 3_600_000 });
        await outbox.ready();
        await sqliteConnection(db).session(async (s) => void (await outbox.enqueue(s, 'app:two', { n: 2 })));
        expect(await outbox.relayOnce()).toBe(1);
        const end = Date.now() + 5000;
        while (got.length < 2 && Date.now() < end) await sleep(20);
        expect(got.sort()).toEqual(['app:one', 'app:two']);
        databases.dispose();
    });

    it('without the plugin, the database transport option fails the start; without the databases plugin the entry leaves the server on memory', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'qcli-events-plugin-'));
        dirs.push(dir);
        const failing = createCliServer({ dataDir: dir, events: { transport: 'database' } });
        await expect(failing.startEvents()).rejects.toThrow(/mount the events-database plugin/);
        const dir2 = mkdtempSync(join(tmpdir(), 'qcli-events-plugin-'));
        dirs.push(dir2);
        const cli = createCliServer({ dataDir: dir2 });
        cli.builder.addPlugin(eventsDatabasePluginEntry, {});
        const states = await cli.serverPlugins.ready();
        expect(states.find((s) => s.name === 'events-database')?.status).toBe('needs-configuration');
        await cli.startEvents();
        expect(cli.eventBus.transportName).toBe('memory');
    });

    it('a plugin\'s outbox handle stamps that plugin\'s source (it cannot name another) and the relay publishes the row as that source and ownership applies: its own type goes, a type of another plugin is refused and the row removed', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'qcli-outbox-plugin-'));
        dirs.push(dir);
        const db = new Database(':memory:');
        closers.push(() => db.close());
        const cli = createCliServer({ dataDir: dir });
        cli.builder.addPlugin(databasesPluginEntry, { configure: (b: { addDatabase(name: string, o: object): unknown }) => b.addDatabase('main', { connection: sqliteConnection(db) }) });
        let outboxOf: ((database: string) => { enqueue(session: never, type: string, data?: Record<string, unknown>, audience?: Record<string, unknown>, options?: Record<string, unknown>): Promise<string> }) | undefined;
        const entry = (id: string, type: string) => ({
            plugin: { id, package: `@acme/cli-server-plugin-${id}`, title: id },
            order: 50,
            settings: [],
            createPlugin: async (context: { outbox?: typeof outboxOf }) => {
                if (id === 'orders') outboxOf = context.outbox;
                return {
                    prefix: `/${id}`,
                    router: Router(),
                    installedPlugin: { id: `@acme/cli-server-plugin-${id}`, name: id, version: '1' },
                    events: [{ type, description: type, group: id, audience: 'authenticated', schema: eventFields('n') }],
                } as never;
            },
        });
        cli.builder.addPlugin(entry('orders', 'orders:paid') as never, {});
        cli.builder.addPlugin(entry('billing', 'billing:sent') as never, {});
        await cli.serverPlugins.ready();
        await cli.startEvents();
        const seen: Array<[string, string]> = [];
        cli.eventBus.subscribe('*', (e) => {
            if (e.type.includes(':paid') || e.type.includes(':sent')) seen.push([e.type, e.source]);
        });
        const databases = cli.builder.pluginServices.get<CliDatabases>('databases')!;
        const handle = outboxOf!('main');
        await databases.outbox('main', { relayMs: 3_600_000 }).ready();
        await sqliteConnection(db).session(async (s) => {
            // naming another plugin's source changes nothing: the row is stamped with this plugin's
            await handle.enqueue(s as never, 'orders:paid', { n: 1 }, undefined, { source: '@acme/cli-server-plugin-billing' });
            // a type another plugin declared: stamped with this plugin's source too, so the relay will refuse it
            await handle.enqueue(s as never, 'billing:sent', { n: 2 });
        });
        const rows = await sqliteConnection(db).session((s) => s.query<{ OptionsJson: string }>('SELECT "OptionsJson" FROM "QcliEventOutbox" ORDER BY "CreatedAt"'));
        expect(rows.map((r) => JSON.parse(r.OptionsJson).source)).toEqual(['@acme/cli-server-plugin-orders', '@acme/cli-server-plugin-orders']);
        const outbox = databases.outbox('main');
        // both rows leave the table: the one the stamped source owns is published, the one it does not own is refused, logged, removed and counted
        expect(await outbox.relayOnce()).toBe(2);
        await sleep(50);
        expect(seen).toEqual([['orders:paid', '@acme/cli-server-plugin-orders']]);
        expect(outbox.refused).toBe(1);
        expect(await sqliteConnection(db).session((x) => x.query('SELECT "Id" FROM "QcliEventOutbox"'))).toEqual([]);
        // and the relay is not blocked: the next row goes through
        await sqliteConnection(db).session(async (x) => void (await handle.enqueue(x as never, 'orders:paid', { n: 3 })));
        expect(await outbox.relayOnce()).toBe(1);
        await sleep(30);
        expect(seen.map((e) => e[0])).toEqual(['orders:paid', 'orders:paid']);
        databases.dispose();
    });
});
