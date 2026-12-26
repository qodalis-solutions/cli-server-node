/** Each database is in the health list from the start (`databases:<name>`): unknown until a session opened, failing when opening one failed (contract 37). */
import { describe, it, expect, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { CliDatabasesBuilder, sqliteConnection, type CliSqlConnection } from '@qodalis/cli-server-plugin-databases';
import { createCliServer, type CliServerResult } from '../create-cli-server';

const open: Array<() => void> = [];
afterEach(() => open.splice(0).forEach((f) => f()));

function mount(connection: CliSqlConnection) {
    const cli: CliServerResult = createCliServer({});
    const plugin = new CliDatabasesBuilder().addDatabase('main', { connection }).build();
    cli.mountPlugin(plugin as never);
    open.push(() => {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
    return { cli, plugin };
}

describe('databases health', () => {
    it('lists the database at start as unknown and ok after its first session', async () => {
        const db = new Database(':memory:');
        open.push(() => db.close());
        const { cli, plugin } = mount(sqliteConnection(db));
        expect(cli.serviceHealth.get('databases:main')).toMatchObject({ name: 'Database: main', description: 'SQLite', state: 'unknown' });
        await plugin.databases.overview();
        expect(cli.serviceHealth.get('databases:main')?.state).toBe('ok');
    });

    it('a connection that cannot be opened fails the entry; a query that fails inside a session does not; the next session restores it', async () => {
        const db = new Database(':memory:');
        open.push(() => db.close());
        const real = sqliteConnection(db);
        let down = true;
        const flaky: CliSqlConnection = { ...real, session: (fn) => (down ? Promise.reject(new Error('connection refused')) : real.session(fn)) };
        const { cli, plugin } = mount(flaky);
        await expect(plugin.databases.database('main')!.connection.session(async () => 1)).rejects.toThrow('connection refused');
        expect(cli.serviceHealth.get('databases:main')).toMatchObject({ state: 'failing', lastError: 'connection refused' });
        expect((await cli.attention.collectAsync(true)).items.map((i) => i.id)).toContain('service:databases:main');
        down = false;
        await plugin.databases.database('main')!.connection.session(async () => 1);
        expect(cli.serviceHealth.get('databases:main')?.state).toBe('ok');
        await expect(plugin.databases.database('main')!.connection.session(async () => Promise.reject(new Error('syntax error')))).rejects.toThrow('syntax error');
        expect(cli.serviceHealth.get('databases:main')?.state).toBe('ok');
    });

    it('leaves the list when the plugin stops', () => {
        const db = new Database(':memory:');
        open.push(() => db.close());
        const { cli, plugin } = mount(sqliteConnection(db));
        plugin.databases.dispose();
        expect(cli.serviceHealth.get('databases:main')).toBeUndefined();
    });
});
