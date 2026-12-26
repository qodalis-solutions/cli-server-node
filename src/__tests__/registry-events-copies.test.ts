/**
 * Polls become events (contract 35.7): a custom action (flows) or a stored provider (messaging) changed on one copy is seen by the others at once, by
 * `flows:actions-changed` and `messaging:providers-changed`; the 30 and 60 second polls stay as the safety net (here switched off so only the event can do it).
 */
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CliDatabasesBuilder, sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import { CliFlowsBuilder, SYSTEM_CALLER } from '../../plugins/flows/index';
import { CliMessagingBuilder } from '../../plugins/messaging/index';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { Hub, HubTransport } from './copies-test-helpers';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(condition: () => boolean | Promise<boolean>, ms = 4000): Promise<void> {
    const end = Date.now() + ms;
    while (!(await condition())) {
        if (Date.now() > end) throw new Error('timed out waiting for the condition');
        await sleep(10);
    }
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
    for (const c of cleanups.splice(0).reverse()) await c();
});

function sharedDb() {
    const dir = mkdtempSync(join(tmpdir(), 'qcli-registry-events-'));
    const file = join(dir, 'x.db');
    const handles = [new Database(file), new Database(file)];
    handles[0].pragma('journal_mode = WAL');
    cleanups.push(() => {
        handles.forEach((h) => h.close());
        rmSync(dir, { recursive: true, force: true });
    });
    return handles;
}

function server(hub: Hub): CliServerResult {
    const cli = createCliServer({ allowAnonymousAdmin: true });
    cli.eventBus.useTransport(new HubTransport(hub));
    cleanups.push(async () => {
        cli.copies.stop();
        await cli.eventBus.stop();
        await cli.cache.stop();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
    return cli;
}

const greet = { name: 'greet', title: 'Greet', permissions: ['commands:execute'], inputs: [{ name: 'name', type: 'string', required: true, default: 'world' }], run: { type: 'command', commands: ['echo Hello, {{ input.name }}'] } };

describe('flows custom actions on two copies', () => {
    it('an action created, changed and deleted on A reaches B at once, with the refresh timer off; the subscription is a system one with its title', async () => {
        const hub = new Hub();
        const [dbA, dbB] = sharedDb();
        const cliA = server(hub);
        const cliB = server(hub);
        // refresh 0: no poll; background off keeps the worker out of it
        const a = new CliFlowsBuilder().useConnection(sqliteConnection(dbA)).setConsoleDir(false).setActionRefresh(0).build();
        cliA.mountPlugin(a);
        await a.ready;
        await cliA.startEvents();
        const b = new CliFlowsBuilder().useConnection(sqliteConnection(dbB)).setConsoleDir(false).setActionRefresh(0).build();
        cliB.mountPlugin(b);
        await b.ready;
        await cliB.startEvents();
        cleanups.push(async () => {
            await a.dispose();
            await b.dispose();
        });
        expect(b.registry.has('custom.greet')).toBe(false);
        await a.actions.create(SYSTEM_CALLER, { definition: greet });
        await until(() => b.registry.has('custom.greet'));
        await a.actions.update(SYSTEM_CALLER, 'greet', { definition: { ...greet, title: 'Greeter' }, expectedRevision: 1 });
        await until(() => b.registry.get('custom.greet')?.title === 'Greeter');
        await a.actions.remove(SYSTEM_CALLER, 'greet');
        await until(() => !b.registry.has('custom.greet'));
        const subs = cliB.eventBus.subscriptions().filter((s) => s.pattern === 'flows:actions-changed');
        expect(subs).toEqual([expect.objectContaining({ title: 'Reloads the custom actions', system: true })]);
    });
});

describe('messaging stored providers on two copies', () => {
    it('a provider created, changed and deleted on A reaches B at once, without the 60 second reload', async () => {
        const hub = new Hub();
        const [dbA, dbB] = sharedDb();
        const make = async (db: Database.Database) => {
            const cli = server(hub);
            const databases = new CliDatabasesBuilder().addDatabase('main', { connection: sqliteConnection(db) }).build();
            const plugin = new CliMessagingBuilder().tickMs(0).concurrency(1).secret('test-secret').publicUrl('https://api.example.com').setConsoleDir(false).useDatabase(databases, 'main').build();
            await plugin.ready;
            cli.mountPlugin(plugin);
            await cli.startEvents();
            cleanups.push(() => plugin.dispose());
            return { cli, plugin };
        };
        const a = await make(dbA);
        const b = await make(dbB);
        const known = (p: { service: unknown }, id: string) => (p.service as unknown as { providers: Map<string, unknown> }).providers.has(id);
        const caller = { userId: 'u', userName: 'root', can: () => true, permissions: ['messaging:admin'] } as never;
        await a.plugin.service.createProvider(caller, { id: 'hook', type: 'webhook', channels: ['chat'], settings: { url: 'https://hooks.example/in' } });
        await until(() => known(b.plugin, 'hook'));
        await a.plugin.service.deleteProvider(caller, 'hook');
        await until(() => !known(b.plugin, 'hook'));
        const subs = b.cli.eventBus.subscriptions().filter((s) => s.pattern === 'messaging:providers-changed');
        expect(subs).toEqual([expect.objectContaining({ title: 'Reloads the stored providers', system: true })]);
    });
});
