/**
 * The commands that manage sources, connections and secrets apply the rule of their routes: a signed-in caller needs the
 * permission; an anonymous one (a server without sign-in) is refused the administrator permissions unless the host allows
 * anonymous administration. Checked through the execute route and, with no route in between, on the processors themselves.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import type { DataExplorerSourceType } from '@qodalis/cli-server-abstractions';
import * as dataExplorerEntry from '../../plugins/data-explorer/plugin';
import { SqlDataExplorerProvider } from '../../plugins/data-explorer-sql/sql-data-explorer-provider';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { protect, runCommand, runInteractive } from './command-test-helpers';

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

async function rig(options: { protectServer: boolean; allowAnonymousAdmin?: boolean }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-anon-cmd-'));
    const file = path.join(dir, 'app.db');
    new Database(file).close();
    const cli = createCliServer({
        dataDir: dir,
        ...(options.allowAnonymousAdmin !== undefined ? { allowAnonymousAdmin: options.allowAnonymousAdmin } : {}),
        configure: (b) => {
            b.addPlugin(dataExplorerEntry);
            b.addDataExplorerSourceType(sqliteType());
        },
    });
    let tokens: Record<string, string> = {};
    if (options.protectServer) {
        const p = await protect(cli, {
            // each holds commands:execute and data:query (the `data` command's own permission) plus what it is named after
            reader: ['commands:execute', 'data:query', 'secrets:read', 'connections:read'],
            admin: ['commands:execute', 'data:query', 'secrets:read', 'secrets:write', 'secrets:reveal', 'secrets:admin', 'connections:read', 'connections:write', 'data:admin'],
        });
        tokens = p.tokens;
        closers.push(() => p.plugin.dispose());
    }
    await cli.serverPlugins.ready();
    closers.push(() => {
        cli.builder.connections?.stop();
        cli.builder.secrets?.stop();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    await cli.builder.connections!.create({ name: 'app', type: 'sqlite', settings: { file } });
    await cli.builder.secrets!.set('seed', 'seed-value-123');
    return { cli, tokens, file };
}

/** [command line, the permission it needs]. */
const WRITING: Array<[string, string]> = [
    ['secrets set a --value hunter2hunter2', 'secrets:write'],
    ['secrets rm seed', 'secrets:write'],
    ['secrets reveal seed --reason because', 'secrets:reveal'],
    ['secrets migrate', 'secrets:admin'],
    ['secrets rekey', 'secrets:admin'],
    ['connections add c2 --type sqlite --set file=/tmp/qcli-anon-c2.db', 'connections:write'],
    ['connections set app --set file=/tmp/qcli-anon-app2.db', 'connections:write'],
    ['connections rm app', 'connections:write'],
    ['connections test app', 'connections:write'],
    ['connections default app', 'connections:write'],
    ['data sources add s1 --connection app --type sqlite', 'data:admin'],
    ['data sources set s1 --max-rows 5', 'data:admin'],
    ['data sources rm s1', 'data:admin'],
    ['data sources list', 'data:admin'],
    ['data sources types', 'data:admin'],
];
const READING = ['secrets list', 'secrets status', 'connections list', 'connections types', 'data sources'];

const refused = (r: { status: number; text: string; plain: string }, permission: string): boolean =>
    (r.status === 403 || /sign-in required|forbidden/.test(r.plain)) && (r.status === 403 || r.plain.includes(permission));

async function untouched(cli: CliServerResult): Promise<void> {
    expect(cli.builder.secrets!.getSync('a')).toBeUndefined();
    expect(cli.builder.secrets!.getSync('seed')).toBe('seed-value-123');
    expect(cli.builder.connections!.get('c2')).toBeUndefined();
    expect(cli.builder.connections!.get('app')).toBeDefined();
}

describe('commands that manage sources, connections and secrets', () => {
    it('signed in: the permission of the route decides', async () => {
        const { cli, tokens } = await rig({ protectServer: true });
        for (const [line, permission] of WRITING) {
            expect(refused(await runCommand(cli, line, tokens.reader), permission), `reader: ${line}`).toBe(true);
        }
        await untouched(cli);
        for (const line of READING) {
            const r = await runCommand(cli, line, tokens.reader);
            expect(r.status, line).toBe(200);
        }
        // `data sources` lists what the reader may use; the administrator's commands run
        for (const [line, permission] of WRITING.filter(([l]) => !/secrets rm|connections rm|secrets rekey|connections default|connections set|connections test/.test(l))) {
            const r = await runCommand(cli, line, tokens.admin);
            expect(refused(r, permission), `admin: ${line} -> ${r.plain}`).toBe(false);
        }
    });

    it('anonymous without the host setting: the administrator commands are refused, the reading ones run', async () => {
        const { cli } = await rig({ protectServer: false, allowAnonymousAdmin: false });
        for (const [line, permission] of WRITING) {
            const r = await runCommand(cli, line);
            expect(refused(r, permission), `anonymous: ${line} -> ${r.plain}`).toBe(true);
        }
        await untouched(cli);
        for (const line of READING) expect((await runCommand(cli, line)).exitCode, line).toBe(0);
    });

    it('anonymous without the host setting: the processors refuse by themselves too (a terminal with no route in between)', async () => {
        const { cli } = await rig({ protectServer: false, allowAnonymousAdmin: false });
        for (const [line, permission] of WRITING) {
            const r = await runInteractive(cli, line, () => ({ cancelled: true }));
            expect(r.exitCode, line).toBe(1);
            expect(r.plain, line).toContain(`forbidden: missing permission ${permission}`);
        }
        await untouched(cli);
        for (const line of READING) expect((await runInteractive(cli, line, () => ({ cancelled: true }))).exitCode, line).toBe(0);
    });

    it('anonymous with the host setting: everything runs', async () => {
        const { cli } = await rig({ protectServer: false, allowAnonymousAdmin: true });
        for (const [line, permission] of WRITING.filter(([l]) => /^(data sources (add|list|types)|secrets set|connections add)/.test(l))) {
            const web = await runCommand(cli, line);
            expect(refused(web, permission), `${line} -> ${web.plain}`).toBe(false);
        }
        expect(cli.builder.secrets!.getSync('a')).toBe('hunter2hunter2');
        const term = await runInteractive(cli, 'data sources rm s1', () => ({ cancelled: true }));
        expect(term.plain).not.toContain('forbidden');
        expect((await runInteractive(cli, 'secrets rm a', () => ({ cancelled: true }))).exitCode).toBe(0);
    });
});
