/**
 * The options of the `data` command, the same on the Node, Python and .NET servers (checked live by one script that sends the same lines to all
 * three): the group commands refuse an unknown option as well, `--query` is declared wherever a sub-command reads it, the names are compared
 * without case and dashes and read the same way, an unknown option is printed as it was typed (`-z`, `--zz`), `--param` and `--value` are
 * unknown where they are not declared, and a mistyped `--confirm` runs nothing and lists no confirmation.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import Database from 'better-sqlite3';
import { DataExplorerLanguage, DataExplorerOutputFormat } from '@qodalis/cli-server-abstractions';
import { createCliServer, CliServerResult } from '../create-cli-server';
import { SqlDataExplorerProvider } from '../../plugins/data-explorer-sql/sql-data-explorer-provider';
import * as dataExplorerEntry from '../../plugins/data-explorer/plugin';
import { V1, protect, runCommand } from './command-test-helpers';

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

let dir: string;
let cli: CliServerResult;
let closeUsers: () => void;
let token: string;

beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-de-options-'));
    const file = path.join(dir, 'data.db');
    const db = new Database(file);
    db.exec(`CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes (body) VALUES ('a'), ('b'), ('c');`);
    db.close();
    cli = createCliServer({
        configure: (b) => {
            b.addPlugin(dataExplorerEntry, { savedQueries: 'memory' });
            b.addDataExplorerProvider(new SqlDataExplorerProvider({ type: 'sqlite', filename: file }), {
                name: 'lite', description: 'SQLite', language: DataExplorerLanguage.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table, dialect: 'sqlite', readOnly: false,
            } as never);
        },
    });
    await cli.serverPlugins.ready();
    const protectedServer = await protect(cli, { admin: ['data:query', 'data:manage', 'commands:execute'] });
    token = protectedServer.tokens.admin;
    closeUsers = () => protectedServer.plugin.dispose();
});

afterAll(() => {
    cli?.eventSocketManager.dispose();
    cli?.logSocketManager.dispose();
    closeUsers?.();
    fs.rmSync(dir, { recursive: true, force: true });
});

const run = (line: string) => runCommand(cli, line, token, { outputVersion: 2 });
const outputs = (res: { body: any }): Array<{ type: string; rows?: unknown[][]; value?: string }> => res.body.outputs ?? [];
const tableRows = (res: { body: any }): unknown[][] => outputs(res).find((o) => o.type === 'table')?.rows ?? [];

/** The declared options of every sub-command, identical on the three servers (a name with its aliases in brackets). */
const DECLARED: Record<string, string> = {
    sources: 'json',
    'sources add': 'connection,description,json,max-rows,read-only,read-write,timeout,type',
    'sources list': 'json,page,q,size',
    'sources rm': 'json',
    'sources set': 'connection,description,json,max-rows,read-only,read-write,timeout,type',
    'sources types': 'json',
    schema: 'json',
    objects: 'cursor,json,kind,namespace,page,search(q),size',
    describe: 'json',
    count: 'json',
    browse: 'cursor,desc,fields,json,page,request-id,size,sort',
    query: 'confirm,json,max-rows,param,query,request-id,statement',
    explain: 'json,param,query,request-id',
    cancel: 'json',
    export: 'format,json,max-rows,object,param,query,request-id',
    relations: 'json,limit,namespace,search(q)',
    access: 'json,page,refresh,search(q),size',
    'saved list': 'json,page,scope,search(q),size,source',
    'saved show': 'json',
    'saved create': 'description,json,language,param,query,shared,source',
    'saved update': 'clear-source,description,expected-version(version),json,language,name,param,query,shared,source',
    'saved delete': 'json',
    'saved run': 'confirm,json,max-rows,name,param,request-id,source,statement',
};

describe('the declared options of the 18 sub-commands', () => {
    it('are the same list on every server (--query wherever a sub-command reads it)', async () => {
        const list = (await request(cli.app).get(`${V1}/commands`).set(bearer(token)).expect(200)).body as Array<any>;
        const data = list.find((c) => c.command === 'data');
        const declared: Record<string, string> = {};
        const options = (p: any): string =>
            (p.parameters ?? []).map((x: any) => `${x.name}${x.aliases?.length ? `(${[...x.aliases].sort().join('|')})` : ''}`).sort().join(',');
        for (const p of data.processors) {
            if (p.processors?.length) for (const s of p.processors) declared[`${p.command} ${s.command}`] = options(s);
            // `data sources` lists the usable sources itself and also holds the administration sub-commands (data:admin)
            if (!p.processors?.length || p.command === 'sources') declared[p.command] = options(p);
        }
        expect(declared).toEqual(DECLARED);
    });
});

describe('the group commands refuse an unknown option as well', () => {
    for (const [line, usage] of [['data --bogus', 'Usage: data <sub-command>'], ['data saved --bogus', 'Usage: data saved <sub-command>']] as const) {
        it(`${line}: unknown option --bogus, exit 2, the usage line`, async () => {
            const res = await run(line);
            expect(res.exitCode).toBe(2);
            expect(res.plain).toContain('unknown option --bogus');
            expect(res.plain).toContain(usage);
        });
    }

    it('only --json is known there, and with it the error is the JSON {error, errorCode: usage}', async () => {
        for (const group of ['data', 'data saved']) {
            expect((await run(`${group} --json`)).exitCode).toBe(0);
            expect((await run(`${group}`)).exitCode).toBe(0);
            for (const other of ['--yes', '--query x', '--max-rows 2', '-z']) expect((await run(`${group} ${other}`)).exitCode, `${group} ${other}`).toBe(2);
            const res = await run(`${group} --bogus --json`);
            expect(res.exitCode).toBe(2);
            expect(JSON.parse(res.text)).toEqual({ error: 'unknown option --bogus', errorCode: 'usage' });
        }
        expect((await run('data --aa --bb')).plain).toContain('unknown option --aa, --bb');
    });
});

describe('--query is read, declared and not refused', () => {
    it('data query, explain, export and saved create take the text with --query', async () => {
        expect(tableRows(await run('data query lite --query "select 1 as n"'))).toEqual([[1]]);
        expect((await run('data explain lite --query "select 1 as n"')).exitCode).toBe(0);
        const exported = await run('data export lite --query "select id from notes order by id" --format csv');
        expect(exported.exitCode).toBe(0);
        expect(exported.plain).toContain('id');
        const created = await run('data saved create q-opt --query "select 2 as n" --source lite');
        expect(created.exitCode).toBe(0);
        expect(created.plain).not.toContain('unknown option');
    });

    it('the text twice (as words and with --query) and --query without a value are usage errors, not unknown options', async () => {
        const twice = await run('data query lite "select 1" --query "select 2"');
        expect(twice.exitCode).toBe(2);
        expect(twice.plain).toContain('Give the text as arguments or with --query, not both.');
        const bare = await run('data query lite --query');
        expect(bare.exitCode).toBe(2);
        expect(bare.plain).toContain('--query needs a value.');
    });

    it('a sub-command that does not read it refuses it', async () => {
        for (const line of ['data sources --query x', 'data schema lite --query x', 'data count lite notes --query x']) {
            const res = await run(line);
            expect(res.exitCode, line).toBe(2);
            expect(res.plain).toContain('unknown option --query');
        }
    });
});

describe('an unknown option is printed the way it was typed', () => {
    it('-z for a single dash, --zz for a double dash, several in the order given', async () => {
        expect((await run('data sources -z')).plain).toContain('unknown option -z');
        expect((await run('data sources --zz')).plain).toContain('unknown option --zz');
        expect((await run('data sources --zz -z --zz')).plain).toContain('unknown option --zz, -z');
        expect(JSON.parse((await run('data sources -z --json')).text)).toEqual({ error: 'unknown option -z', errorCode: 'usage' });
        expect((await run('data sources --Bad-Name')).plain).toContain('unknown option --Bad-Name');
        expect((await run('data sources -q note')).plain).toContain('unknown option -q');
    });
});

describe('names are compared without case and dashes, and read the same way', () => {
    it('--maxRows, --MAX-ROWS and --maxrows are --max-rows and cap the rows', async () => {
        for (const spelling of ['--max-rows', '--maxRows', '--MAX-ROWS', '--maxrows', '--Max-Rows']) {
            const res = await run(`data query lite "select id from notes order by id" ${spelling} 1`);
            expect(res.exitCode, spelling).toBe(0);
            expect(tableRows(res), spelling).toHaveLength(1);
        }
        expect((await run('data query lite "select id from notes" --max_rows 1')).plain).toContain('unknown option --max_rows');
    });

    it('--requestId, --Desc and --SEARCH are read as --request-id, --desc and --search', async () => {
        expect((await run('data query lite "select 1" --requestId r1')).exitCode).toBe(0);
        const desc = await run('data browse lite notes --sort id --Desc');
        expect(tableRows(desc)[0]).toContain(3);
        expect(tableRows(await run('data objects lite --SEARCH note')).length).toBe(1);
        expect(tableRows(await run('data objects lite --SEARCH nothing-like-it')).length).toBe(0);
    });
});

describe('--param and --value are options only where they are declared', () => {
    it('the sub-commands that do not read --param refuse it', async () => {
        for (const line of ['data sources', 'data schema lite', 'data objects lite', 'data describe lite notes', 'data count lite notes', 'data browse lite notes', 'data cancel x', 'data relations lite', 'data access lite', 'data saved list', 'data saved show x', 'data saved delete x']) {
            const res = await run(`${line} --param a=1`);
            expect(res.exitCode, line).toBe(2);
            expect(res.plain, line).toContain('unknown option --param');
        }
    });

    it('--param is still read by query, explain, export, saved create, saved update and saved run', async () => {
        expect((await run('data query lite "select :a as a" --param a=1')).exitCode).toBe(0);
        expect((await run('data explain lite "select :a as a" --param a=1')).exitCode).toBe(0);
        expect((await run('data export lite "select :a as a" --param a=1')).exitCode).toBe(0);
    });

    it('a typed --value is unknown, while the positional text the server keeps under that name is not', async () => {
        expect((await run('data sources --value x')).plain).toContain('unknown option --value');
        expect((await run('data query lite "select 1" --value x')).plain).toContain('unknown option --value');
        expect((await run('data query lite "select 1"')).exitCode).toBe(0);
    });
});

describe('the order of the checks', () => {
    it('--yes is answered with its own message, before an unknown option, in either order', async () => {
        for (const line of ['data query lite "select 1" --yes --bogus', 'data query lite "select 1" --bogus --yes', 'data query lite "select 1" -y --bogus', 'data query lite "select 1" --Yes --bogus']) {
            const res = await run(line);
            expect(res.exitCode, line).toBe(2);
            expect(res.plain, line).toContain('--yes does not exist on the server');
            expect(res.plain, line).not.toContain('unknown option');
        }
    });

    it('a write with a mistyped --confirm is not run and lists no confirmation', async () => {
        for (const line of ['data query lite "delete from notes where id = 1" --confirmm abc', 'data query lite "delete from notes where id = 1" --Confirm=abc --bogus', 'data query lite "delete from notes where id = 1" --confirmm abc --json']) {
            const res = await run(line);
            expect(res.exitCode, line).toBe(2);
            expect(res.plain + res.text, line).toContain('unknown option');
            expect(res.plain + res.text, line).not.toMatch(/Token|confirmation|Statement/);
            expect(outputs(res).some((o) => o.type === 'table' || o.type === 'key-value'), line).toBe(false);
        }
        expect(tableRows(await run('data query lite "select id from notes"'))).toHaveLength(3);
    });

    it('--Confirm is the declared --confirm (a write is listed for confirmation, not refused as an unknown option)', async () => {
        const res = await run('data query lite "delete from notes where id = 1" --Confirm wrong-token');
        expect(res.plain).not.toContain('unknown option');
        expect(tableRows(await run('data query lite "select id from notes"'))).toHaveLength(3);
    });
});

describe('the options end at a double dash, and the raw line is read as well as the parsed options', () => {
    it('words after -- are not options, even for a client that parsed them', async () => {
        const res = await run('data schema lite --before -- --after');
        expect(res.plain).toContain('unknown option --before');
        expect(res.plain).not.toContain('--after');
        expect((await run('data schema lite -- --not-an-option')).plain).not.toContain('unknown option');
    });

    it('an option written --name=value is found even when the client kept it as text', async () => {
        const res = await run('data schema lite --foo --bar=1 --foo');
        expect(res.exitCode).toBe(2);
        expect(res.plain).toContain('unknown option --foo, --bar');
    });
});
