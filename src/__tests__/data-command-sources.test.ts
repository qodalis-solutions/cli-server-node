/** `data sources list|types|add|set|rm` through the real execute route, on a protected server: the sources admin API as commands (`data:admin` is checked). */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import type { DataExplorerSourceType } from '@qodalis/cli-server-abstractions';
import * as dataExplorerEntry from '../../plugins/data-explorer/plugin';
import { createCliServer } from '../create-cli-server';
import { SqlDataExplorerProvider } from '../../plugins/data-explorer-sql/sql-data-explorer-provider';
import { protect, runCommand } from './command-test-helpers';

const closers: Array<() => void> = [];
afterEach(() => {
    for (const c of closers.splice(0).reverse()) c();
});

const sqliteType = (): DataExplorerSourceType => ({
    type: 'sqlite',
    title: 'SQLite',
    connectionTypes: ['sqlite'],
    language: 'sql' as never,
    dialect: 'sqlite',
    kind: 'relational',
    defaultOutputFormat: 'table' as never,
    create: (connection) => new SqlDataExplorerProvider({ type: 'sqlite', filename: String(connection.settings.file) }),
    check: async () => undefined,
});

async function rig() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-de-cmd-'));
    const file = path.join(dir, 'app.db');
    const db = new Database(file);
    db.exec("create table t(a integer); insert into t values (1),(2)");
    db.close();
    const cli = createCliServer({ dataDir: dir, configure: (b) => {
            b.addPlugin(dataExplorerEntry);
            b.addDataExplorerSourceType(sqliteType());
        },
    });
    const { plugin, tokens } = await protect(cli, { querier: ['commands:execute', 'data:query'], admin: ['commands:execute', 'data:query', 'data:admin'] });
    closers.push(() => plugin.dispose());
    await cli.serverPlugins.ready();
    closers.push(() => {
        cli.builder.connections?.stop();
        cli.builder.secrets?.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    await cli.builder.connections!.create({ name: 'app', type: 'sqlite', settings: { file } });
    return { cli, tokens };
}

describe('data sources', () => {
    it('add, list, set, query and rm as an administrator', async () => {
        const { cli, tokens } = await rig();
        const t = tokens.admin;
        const added = await runCommand(cli, 'data sources add main --connection app --type sqlite --max-rows 50 --timeout 5000 --json', t);
        expect(added.exitCode).toBe(0);
        expect(JSON.parse(added.text)).toMatchObject({ name: 'main', type: 'sqlite', connection: 'app', readOnly: true, maxRows: 50, timeoutMs: 5000, state: 'ready', origin: 'stored' });

        const listed = await runCommand(cli, 'data sources list --json', t);
        expect(JSON.parse(listed.text)).toMatchObject({ total: 1, items: [{ name: 'main' }] });
        expect((await runCommand(cli, 'data sources list', t)).plain).toContain('main');

        const set = await runCommand(cli, 'data sources set main --read-write --max-rows 10 --json', t);
        expect(set.exitCode).toBe(0);
        expect(JSON.parse(set.text)).toMatchObject({ readOnly: false, maxRows: 10, timeoutMs: 5000, version: 2 });

        const ran = await runCommand(cli, 'data query main "select count(*) as n from t" --json', t);
        expect(ran.exitCode).toBe(0);
        expect((await runCommand(cli, 'data sources types', t)).plain).toContain('sqlite');
        expect((await runCommand(cli, 'data sources', t)).plain).toContain('main');

        const removed = await runCommand(cli, 'data sources rm main --json', t);
        expect(removed.exitCode).toBe(0);
        expect(JSON.parse(removed.text)).toEqual({ deleted: true });
        expect((await runCommand(cli, 'data sources rm main', t)).exitCode).toBe(1);
    });

    it('refuses a mistake with exit 1 or 2 and names the field', async () => {
        const { cli, tokens } = await rig();
        const t = tokens.admin;
        const noConnection = await runCommand(cli, 'data sources add main', t);
        expect(noConnection.exitCode).toBe(2);
        const missing = await runCommand(cli, 'data sources add main --connection nope', t);
        expect(missing.exitCode).toBe(1);
        expect(missing.plain.toLowerCase()).toContain('connection');
        const bad = await runCommand(cli, 'data sources add main --connection app --max-rows abc', t);
        expect(bad.exitCode).toBe(2);
        const unknown = await runCommand(cli, 'data sources add main --connection app --nope 1', t);
        expect(unknown.exitCode).toBe(2);
        await runCommand(cli, 'data sources add main --connection app', t);
        expect((await runCommand(cli, 'data sources add main --connection app', t)).exitCode).toBe(1);
    });

    it('needs data:admin to change anything; data:query lists the sources it may use', async () => {
        const { cli, tokens } = await rig();
        await runCommand(cli, 'data sources add main --connection app', tokens.admin);
        const q = tokens.querier;
        for (const line of ['data sources add x --connection app', 'data sources set main --max-rows 3', 'data sources rm main', 'data sources types', 'data sources list']) {
            const r = await runCommand(cli, line, q);
            expect(r.exitCode, line).toBe(1);
            expect(r.plain, line).toContain('data:admin');
        }
        const own = await runCommand(cli, 'data sources', q);
        expect(own.exitCode).toBe(0);
        expect(own.plain).toContain('main');
    });
});
