/**
 * The `connection` setting type with the service: resolution of '' and 'none', the config API's existence and kind checks, `resolved`,
 * `context.connections.forSetting`, the `connections` choice provider and the usage a setting reports.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CliConfigError, cliConfigContext, type CliPluginConnections, type CliPluginContext, type CliPluginEntry } from '@qodalis/cli-server-abstractions';
import { createCliServer, type CliServerResult } from '../create-cli-server';

const dirs: string[] = [];
const servers: CliServerResult[] = [];
afterEach(() => {
    for (const s of servers.splice(0)) {
        s.builder.secrets?.stop();
        s.builder.connections?.stop();
    }
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const admin = cliConfigContext(undefined, 'api');

async function rig() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-conn-settings-'));
    dirs.push(dir);
    const seen: { connections?: CliPluginConnections } = {};
    const entry = {
        plugin: { id: 'probe', package: '@acme/probe' },
        createPlugin: async (context: CliPluginContext) => {
            seen.connections = context.connections;
            await context.settings({
                id: 'probe',
                title: 'Probe',
                sections: [
                    {
                        id: 'main',
                        settings: [
                            { key: 'db', type: 'connection', connection: { kind: 'sql' }, requiresRestart: true },
                            { key: 'cache', type: 'connection', connection: { types: ['redis'], optional: true } },
                            { key: 'plain', type: 'string' },
                        ],
                    },
                ],
            });
            return undefined;
        },
    } as CliPluginEntry;
    const cli = createCliServer({ dataDir: dir, configure: (b) => void b.addPlugin(entry, {}) });
    servers.push(cli);
    await cli.serverPlugins.ready();
    return { cli, seen, dir, connections: cli.builder.connections! };
}

const entryOf = async (cli: CliServerResult, key: string) => (await cli.builder.config.get('probe', admin)).sections[0].entries.find((e) => e.key === key)!;
const set = (cli: CliServerResult, changes: Record<string, unknown>) => cli.builder.config.update('probe', 'main', { changes: changes as never }, admin);

describe('the connection setting', () => {
    it("'' resolves to the default of the declared kind, and to nothing when the kind has none; 'none' to nothing", async () => {
        const { cli, seen, connections } = await rig();
        expect(seen.connections!.forSetting('db')).toBeUndefined();
        await connections.create({ name: 'main', type: 'postgres', settings: { host: 'h', database: 'd' } });
        expect(seen.connections!.forSetting('db')).toMatchObject({ name: 'main', kind: 'sql' });
        // the redis setting is declared by type: the kind of redis has no connection yet
        expect(seen.connections!.forSetting('cache')).toBeUndefined();
        await set(cli, { cache: 'none' });
        expect(seen.connections!.forSetting('cache')).toBeUndefined();
        // `none` is a value of every connection setting, not only the optional ones
        await set(cli, { db: 'none' });
        expect(seen.connections!.forSetting('db')).toBeUndefined();
    });

    it('context.connections.forSetting returns the named connection, and nothing for an unknown setting', async () => {
        const { cli, seen, connections } = await rig();
        await connections.create({ name: 'one', type: 'postgres', settings: { host: 'h', database: 'd' } });
        await connections.create({ name: 'two', type: 'mysql', settings: { host: 'h', database: 'd' } });
        await set(cli, { db: 'two' });
        expect(seen.connections!.forSetting('db')).toMatchObject({ name: 'two', type: 'mysql', connectionString: 'mysql://h:3306/d' });
        expect(seen.connections!.forSetting('plain')).toBeUndefined();
        expect(seen.connections!.forSetting('ghost')).toBeUndefined();
        expect(seen.connections!.forSetting('db', 'nosuchsection')).toBeUndefined();
    });

    it('the config API refuses an unknown name and a connection of another kind (400)', async () => {
        const { cli, connections } = await rig();
        await connections.create({ name: 'cache', type: 'redis', settings: { host: 'r' } });
        await connections.create({ name: 'main', type: 'postgres', settings: { host: 'h', database: 'd' } });
        const unknown = (await set(cli, { db: 'ghost' }).catch((e) => e)) as CliConfigError;
        expect(unknown.status).toBe(400);
        expect(unknown.errors!.db).toContain('ghost');
        const wrongKind = (await set(cli, { db: 'cache' }).catch((e) => e)) as CliConfigError;
        expect(wrongKind.status).toBe(400);
        expect(wrongKind.errors!.db).toMatch(/redis|sql/);
        const wrongType = (await set(cli, { cache: 'main' }).catch((e) => e)) as CliConfigError;
        expect(wrongType.errors!.cache).toMatch(/redis/);
        expect((await set(cli, { db: 'main' })).applied).toEqual(['db']);
        expect((await set(cli, { db: '' })).applied).toEqual(['db']);
    });

    it('the entry carries resolved { name, type, isDefault }', async () => {
        const { cli, connections } = await rig();
        expect((await entryOf(cli, 'db')).resolved).toBeNull();
        await connections.create({ name: 'a', type: 'postgres', settings: { host: 'h', database: 'd' } });
        await connections.create({ name: 'b', type: 'mysql', settings: { host: 'h', database: 'd' } });
        expect((await entryOf(cli, 'db')).resolved).toEqual({ name: 'a', type: 'postgres', isDefault: true });
        await set(cli, { db: 'b' });
        expect((await entryOf(cli, 'db')).resolved).toEqual({ name: 'b', type: 'mysql', isDefault: false });
    });

    it('the choice provider connections honours kind and types and marks the default', async () => {
        const { cli, connections } = await rig();
        await connections.create({ name: 'a', type: 'postgres', settings: { host: 'h', database: 'd' } });
        await connections.create({ name: 'b', type: 'mysql', settings: { host: 'h', database: 'd' } });
        await connections.create({ name: 'r', type: 'redis', settings: { host: 'r' } });
        const all = await cli.builder.config.choices('connections', { params: {} }, admin);
        expect(all.items.map((c) => c.value).sort()).toEqual(['a', 'b', 'r']);
        const sql = await cli.builder.config.choices('connections', { params: { kind: 'sql' } }, admin);
        expect(sql.items.map((c) => c.value).sort()).toEqual(['a', 'b']);
        expect(sql.items.find((c) => c.value === 'a')).toMatchObject({ badge: 'default' });
        expect(sql.items.find((c) => c.value === 'b')!.badge).toBeUndefined();
        const types = await cli.builder.config.choices('connections', { params: { types: 'mysql,redis' } }, admin);
        expect(types.items.map((c) => c.value).sort()).toEqual(['b', 'r']);
    });

    it('usedBy lists the setting with its requiresRestart, for a named use and for the default', async () => {
        const { cli, connections } = await rig();
        await connections.create({ name: 'a', type: 'postgres', settings: { host: 'h', database: 'd' } });
        await connections.create({ name: 'b', type: 'postgres', settings: { host: 'h', database: 'd' } });
        // db is '' (the default, a)
        expect(connections.usedBy('a')).toEqual([{ kind: 'setting', provider: 'probe', section: 'main', key: 'db', requiresRestart: true, implicit: true }]);
        expect(connections.usedBy('b')).toEqual([]);
        await set(cli, { db: 'b' });
        expect(connections.usedBy('a')).toEqual([]);
        expect(connections.usedBy('b')).toEqual([{ kind: 'setting', provider: 'probe', section: 'main', key: 'db', requiresRestart: true }]);
    });

    it('the usage of a secret includes the connections that point at it or hold it', async () => {
        const { cli, connections } = await rig();
        const secrets = cli.builder.secrets!;
        await secrets.set('shared:pw', 'shared-password-1');
        await connections.create({ name: 'a', type: 'postgres', settings: { host: 'h', database: 'd', password: { secretRef: 'shared:pw' } } });
        await connections.create({ name: 'b', type: 'postgres', settings: { host: 'h', database: 'd', password: 'own-password-12' } });
        expect(secrets.usages('shared:pw')).toEqual([{ kind: 'connection', connection: 'a' }]);
        expect(secrets.usages('connection:b:password')).toEqual([{ kind: 'connection', connection: 'b' }]);
    });
});
