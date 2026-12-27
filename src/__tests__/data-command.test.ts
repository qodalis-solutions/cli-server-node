/**
 * The `data` server command: every sub-command through the real `POST /api/v1/qcli/execute` route, on a protected
 * server (the users plugin) with the real SQLite provider and a fake provider. Held to the REST routes (`--json`
 * equals the REST answer; the same refusals), to the confirmation flow, to exact numeric parameters and to the MCP
 * tool list (`mcp-data-tools.json`: every tool has a sub-command and every sub-command a tool).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import Database from 'better-sqlite3';
import {
    CliCollectingOutput,
    DataExplorerLanguage,
    DataExplorerOutputFormat,
    DataExplorerProviderOptions,
    DataExplorerResult,
    IDataExplorerProvider,
    commandMatches,
    splitShellWords,
} from '@qodalis/cli-server-abstractions';
import { createCliServer, CliServerResult } from '../create-cli-server';
import { CliUsersBuilder, UsersPluginResult } from '../../plugins/users/index';
import { SqlDataExplorerProvider } from '../../plugins/data-explorer-sql/sql-data-explorer-provider';
import * as dataExplorerEntry from '../../plugins/data-explorer/plugin';
import { DATA_COMMAND_TOOLS, jsonText, parseParameters, safeText } from '../../plugins/data-explorer/data-command';
import { ROOT_PASS, V1, runCommand } from './command-test-helpers';

const L = DataExplorerLanguage;
const DE = '/api/qcli/data-explorer';
const BIG = '9007199254740993';
const DECIMAL = '12345678901234567890.25';
const ESC = String.fromCharCode(27);

const opts = (extra: Partial<DataExplorerProviderOptions> = {}): DataExplorerProviderOptions => ({ name: 'x', description: 'Test', language: L.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table, ...extra });

/** Armed by a test before a slow request: resolves with the signal the provider was given. */
let slowWaiter: ((signal: AbortSignal | undefined) => void) | undefined;
const armSlow = () => new Promise<AbortSignal | undefined>((resolve) => (slowWaiter = resolve));

function fakeProvider(): IDataExplorerProvider {
    const ok = (): DataExplorerResult => ({ success: true, source: 'fake', language: L.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table, executionTime: 1, columns: ['n'], rows: [[1]], rowCount: 1, truncated: false, error: null });
    return {
        capabilities: { cancel: 'database' },
        async executeAsync(ctx) {
            if (ctx.query.includes('slow')) {
                slowWaiter?.(ctx.signal);
                slowWaiter = undefined;
                await new Promise((_, reject) => ctx.signal?.addEventListener('abort', () => reject(new Error('driver aborted')), { once: true }));
            }
            return ok();
        },
        async describeAccessAsync() {
            return {
                account: { name: 'app', host: 'h', database: 'd', superuser: false },
                roles: ['reader'],
                server: { product: 'Fake', version: '1' },
                summary: { read: 'all', write: 'none', ddl: 'no', admin: 'no' },
                objects: [{ object: 'notes', privileges: ['select'] }],
                grants: ['GRANT SELECT ON notes TO app'],
                notes: ['a note'],
            };
        },
    };
}

let dir: string;
let cli: CliServerResult;
let users: UsersPluginResult;
const tokens: Record<string, string> = {};
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

const run = (line: string, who = 'querier') => runCommand(cli, line, tokens[who], { outputVersion: 2 });
/** The command's answer as a v1 client gets it (text blocks are the strings). */
const runV1 = (line: string, who = 'querier') => runCommand(cli, line, tokens[who]);
const jsonOf = (r: { text: string }) => JSON.parse(r.text);
/** The REST answer of a request as the user (without the volatile timing). */
const stable = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (k, v) => (k === 'executionTime' ? undefined : v)));
const rest = async (method: 'get' | 'post', url: string, body?: object, who = 'querier') => {
    const req = request(cli.app)[method](`${DE}${url}`).set(bearer(tokens[who]));
    return body ? req.send(body) : req;
};
const tableOf = (r: { body: any }) => (r.body.outputs as any[]).filter((o) => o.type === 'table');
const allText = (r: { body: any }) => JSON.stringify(r.body.outputs);

beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-data-command-'));
    const file = path.join(dir, 'data.db');
    const db = new Database(file);
    db.exec(`CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT, owner TEXT);
        INSERT INTO notes (body, owner) VALUES ('a', 'x'), ('b', 'y'), ('c', 'z');
        CREATE TABLE other (id INTEGER);
        CREATE TABLE refs (id INTEGER PRIMARY KEY, note_id INTEGER REFERENCES notes(id));
        CREATE TABLE big (n INTEGER);`);
    db.prepare('INSERT INTO big VALUES (?)').run(BigInt(BIG));
    db.prepare('INSERT INTO notes (body, owner) VALUES (?, ?)').run(`${ESC}[31mred${ESC}[0m`, 'esc');
    db.close();

    cli = createCliServer({
        configure: (b) => {
            b.addPlugin(dataExplorerEntry, { savedQueries: 'memory' });
            b.addDataExplorerProvider(new SqlDataExplorerProvider({ type: 'sqlite', filename: file }), opts({ name: 'lite', description: 'SQLite', dialect: 'sqlite', readOnly: false }));
            b.addDataExplorerProvider(new SqlDataExplorerProvider({ type: 'sqlite', filename: file }), opts({ name: 'ro', description: 'Read-only SQLite', dialect: 'sqlite' }));
            b.addDataExplorerProvider(new SqlDataExplorerProvider({ type: 'sqlite', filename: file }), opts({ name: 'masked', dialect: 'sqlite', maskColumns: ['body'] }));
            b.addDataExplorerProvider(new SqlDataExplorerProvider({ type: 'sqlite', filename: file }), opts({ name: 'restricted', dialect: 'sqlite', allowedObjects: ['notes'] }));
            b.addDataExplorerProvider(fakeProvider(), opts({ name: 'fake' }));
        },
    });
    await cli.serverPlugins.ready();
    users = new CliUsersBuilder().setDefaultAdminPassword(ROOT_PASS).setIpRateLimit(10_000).setProtectServer(true).build(() => {});
    await users.ready;
    cli.mountPlugin(users);

    const login = async (name: string, password: string): Promise<string> => {
        const res = await request(cli.app).post(`${V1}/sessions`).send({ username: name, password });
        expect(res.status).toBe(201);
        return res.body.token as string;
    };
    const root = await login('root', ROOT_PASS);
    const group = (name: string, permissions: string[]) => request(cli.app).post(`${V1}/groups`).set(bearer(root)).send({ name, permissions }).expect(201);
    await group('queriers', ['data:query', 'commands:execute']);
    await group('managers', ['data:query', 'data:manage', 'commands:execute']);
    await group('nodata', ['commands:execute']);
    for (const [name, groupName] of [['querier', 'queriers'], ['other', 'queriers'], ['manager', 'managers'], ['nodata', 'nodata']]) {
        await request(cli.app).post(`${V1}/users`).set(bearer(root)).send({ name, email: `${name}@x.io`, password: `${name}-pass1`, groups: [groupName] }).expect(201);
        tokens[name] = await login(name, `${name}-pass1`);
    }
});

afterAll(async () => {
    cli?.eventSocketManager.dispose();
    cli?.logSocketManager.dispose();
    users?.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
});

// ── The tree and its help ───────────────────────────────────────────

describe('the command tree', () => {
    it('is registered by the plugin as `data`, with a sub-command for every operation and help with examples', () => {
        const data = cli.registry.findProcessor('data')!;
        expect(data).toBeDefined();
        expect(data.requiredPermissions).toEqual(['data:query']);
        expect(data.processors!.map((p) => p.command)).toEqual(['sources', 'schema', 'objects', 'describe', 'count', 'browse', 'query', 'explain', 'cancel', 'export', 'relations', 'access', 'saved']);
        expect(data.processors!.find((p) => p.command === 'saved')!.processors!.map((p) => p.command)).toEqual(['list', 'show', 'create', 'update', 'delete', 'run']);
        expect(data.documentation).toContain('--json');
        expect(data.examples!.length).toBeGreaterThan(0);
        for (const [path, tool] of Object.entries(DATA_COMMAND_TOOLS)) {
            const leaf = cli.registry.findProcessor('data', path.split(' '))!;
            expect(leaf, tool).toBeDefined();
            expect(leaf.description.length, path).toBeGreaterThan(10);
            expect(leaf.examples?.length, path).toBeGreaterThan(0);
            expect(leaf.documentation, path).toContain(`data ${path}`);
            expect(leaf.parameters!.some((p) => p.name === 'json'), path).toBe(true);
        }
        expect(cli.registry.findProcessor('data-explorer')).toBeUndefined();
    });

    it('covers every MCP data tool and no more (mcp-data-tools.json)', () => {
        const shared = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'mcp-data-tools.json'), 'utf8')) as { tools: { name: string }[] };
        const tools = shared.tools.map((t) => t.name).sort();
        expect(tools.length).toBe(18);
        expect(Object.values(DATA_COMMAND_TOOLS).sort()).toEqual(tools);
        // every tool's name is a sub-command path ("data_saved_get" is `data saved get`, an alias of `show`)
        for (const tool of tools) {
            const words = tool.replace(/^data_/, '').split('_');
            let processor = cli.registry.findProcessor('data')!;
            for (const word of words) {
                const next = processor.processors?.find((p) => commandMatches(p, word));
                expect(next, `${tool}: ${word}`).toBeDefined();
                processor = next!;
            }
        }
    });

    it('is in the server\'s command list with its sub-commands and their options described (the web plugin reads it)', async () => {
        const res = await request(cli.app).get(`${V1}/commands`).set(bearer(tokens.querier));
        expect(res.status).toBe(200);
        const list = (Array.isArray(res.body) ? res.body : res.body.commands) as any[];
        const data = list.find((c) => c.command === 'data');
        expect(data, 'data is listed').toBeDefined();
        expect(String(data.description).length).toBeGreaterThan(10);
        const subs = (data.processors as any[]).map((p) => p.command);
        expect(subs).toEqual(['sources', 'schema', 'objects', 'describe', 'count', 'browse', 'query', 'explain', 'cancel', 'export', 'relations', 'access', 'saved']);
        const saved = (data.processors as any[]).find((p) => p.command === 'saved');
        expect(saved.processors.map((p: any) => p.command)).toEqual(['list', 'show', 'create', 'update', 'delete', 'run']);
        const update = saved.processors.find((p: any) => p.command === 'update');
        const option = (update.parameters as any[]).find((p) => p.name === 'expected-version');
        expect(option, 'expected-version is declared').toBeDefined();
        expect(option.aliases).toContain('version');
        expect(String(option.description).length).toBeGreaterThan(10);
        // every option of every sub-command is described
        const check = (processor: any, path: string): void => {
            for (const p of processor.parameters ?? []) expect(String(p.description ?? '').length, `${path} --${p.name}`).toBeGreaterThan(5);
            for (const sub of processor.processors ?? []) check(sub, `${path} ${sub.command}`);
        };
        check(data, 'data');
        const query = (data.processors as any[]).find((p) => p.command === 'query');
        expect((query.parameters as any[]).map((p) => p.name)).toEqual(expect.arrayContaining(['param', 'confirm', 'max-rows', 'statement', 'request-id', 'json']));
    });

    it('`data` alone lists the sub-commands', async () => {
        const r = await runV1('data');
        expect(r.exitCode).toBe(0);
        expect(r.text).toContain('sources');
        expect(r.text).toContain('saved');
    });
});

// ── Every sub-command ───────────────────────────────────────────────

describe('sources, schema, objects, describe, count', () => {
    it('sources: a table of the sources the caller may use', async () => {
        const r = await run('data sources');
        expect(r.exitCode).toBe(0);
        const table = tableOf(r)[0];
        expect(table.rows.map((row: unknown[]) => row[0]).sort()).toEqual(['fake', 'lite', 'masked', 'restricted', 'ro']);
        expect(table.headers).toContain('Capabilities');
    });

    it('schema, objects, describe and count answer tables and key-value blocks', async () => {
        expect(tableOf(await run('data schema lite'))[0].rows.map((r: unknown[]) => r[0])).toEqual(expect.arrayContaining(['notes', 'other']));
        const objects = await run('data objects lite --search not --size 5');
        expect(objects.exitCode).toBe(0);
        expect(tableOf(objects)[0].rows.map((r: unknown[]) => r[0])).toEqual(['notes']);
        const kind = await run('data objects lite --kind view');
        expect(tableOf(kind)[0].rows).toEqual([]);
        const described = await run('data describe lite notes');
        expect(described.exitCode).toBe(0);
        expect(tableOf(described)[0].rows.map((r: unknown[]) => r[0])).toEqual(['id', 'body', 'owner']);
        const counted = await run('data count lite notes');
        expect(counted.exitCode).toBe(0);
        expect((counted.body.outputs as any[]).find((o) => o.type === 'key-value').entries.find((e: any) => e.key === 'Count').value).toBe(4);
    });

    it('browse: a page of rows, sorted, with only some fields; --fields with --json is a usage error', async () => {
        const r = await run('data browse lite notes --sort id --desc --size 2 --fields id,body');
        expect(r.exitCode).toBe(0);
        const table = tableOf(r)[0];
        expect(table.headers.map((h: string) => h.split(' ')[0])).toEqual(['id', 'body']);
        expect(table.rows.map((row: unknown[]) => row[0])).toEqual([4, 3]);
        const bad = await run('data browse lite notes --fields nope');
        expect(bad.exitCode).toBe(2);
        expect((await run('data browse lite notes --fields id --json')).exitCode).toBe(2);
    });

    it('relations lists the objects and the foreign keys; access answers the account', async () => {
        const rel = await run('data relations lite');
        expect(rel.exitCode).toBe(0);
        expect(allText(rel)).toContain('refs');
        const acc = await run('data access fake');
        expect(acc.exitCode).toBe(0);
        expect(allText(acc)).toContain('app');
    });

    it('a missing argument is a usage error (exit code 2)', async () => {
        for (const line of ['data schema', 'data describe lite', 'data count lite', 'data query lite', 'data cancel']) expect((await run(line)).exitCode, line).toBe(2);
    });
});

describe('query, explain, export', () => {
    it('query: the result set as a table with the column types and the row count', async () => {
        const r = await run('data query lite "select id, body from notes where id <= 2 order by id"');
        expect(r.exitCode).toBe(0);
        const table = tableOf(r)[0];
        expect(table.headers.length).toBe(2);
        expect(table.columns.map((c: any) => c.type)).toEqual(['number', 'text']);
        expect(table.rows).toEqual([[1, 'a'], [2, 'b']]);
        expect(allText(r)).toContain('2 rows');
    });

    it('query: the text may be several words (no quotes), and several statements give several result sets', async () => {
        expect((await run('data query lite select 1 as n')).exitCode).toBe(0);
        const script = await run('data query lite "select 1 as a; select 2 as b"');
        expect(script.exitCode).toBe(0);
        expect(tableOf(script).length).toBe(2);
        expect(allText(script)).toContain('Result 1 of 2');
    });

    it('query: --max-rows lowers the cap and the answer says it was truncated', async () => {
        const r = await run('data query lite "select id from notes order by id" --max-rows 2');
        expect(r.exitCode).toBe(0);
        expect(tableOf(r)[0].rows.length).toBe(2);
        expect(allText(r)).toContain('Truncated');
    });

    it('explain answers the plan', async () => {
        const r = await run('data explain lite "select * from notes where id = 1"');
        expect(r.exitCode).toBe(0);
        expect((r.body.outputs as any[]).some((o) => o.type === 'tree' || o.type === 'code' || o.type === 'json')).toBe(true);
    });

    it('export: csv, json and ndjson as the output, cut at --max-rows and said so', async () => {
        const csv = await run('data export lite "select id, owner from notes order by id" --format csv --max-rows 2');
        expect(csv.exitCode).toBe(0);
        const code = (csv.body.outputs as any[]).find((o) => o.type === 'code');
        expect(code.value.trim().split('\n')).toEqual(['id,owner', '1,x', '2,y']);
        expect(allText(csv)).toContain('Cut');
        const json = await run('data export lite --object other --format json');
        expect(json.exitCode).toBe(0);
        const nd = await run('data export lite "select id from notes order by id limit 2" --format ndjson');
        expect(nd.exitCode).toBe(0);
        expect((nd.body.outputs as any[]).find((o) => o.type === 'code').value.trim().split('\n').map((l: string) => JSON.parse(l))).toEqual([{ id: 1 }, { id: 2 }]);
        expect((await run('data export lite "select 1" --format xml')).exitCode).toBe(2);
        expect((await run('data export lite')).exitCode).toBe(2);
    });
});

// ── --json equals the REST answer ───────────────────────────────────

describe('--json is the REST answer', () => {
    const same = async (line: string, response: Promise<{ body: unknown }>, exitCode = 0) => {
        const r = await runV1(line);
        expect(r.exitCode, line).toBe(exitCode);
        expect(stable(jsonOf(r)), line).toEqual(stable((await response).body));
    };

    it('sources, schema, objects, describe, relations, access', async () => {
        await same('data sources --json', rest('get', '/sources'));
        await same('data schema lite --json', rest('get', '/schema?source=lite'));
        await same('data objects lite --json', rest('get', '/objects?source=lite'));
        await same('data objects lite --search not --size 1 --namespace main --json', rest('get', '/objects?source=lite&q=not&size=1&namespace=main'));
        await same('data describe lite notes --json', rest('get', '/objects/describe?source=lite&object=notes'));
        await same('data relations lite --json', rest('get', '/relations?source=lite'));
        await same('data access fake --json', rest('get', '/access?source=fake'));
    });

    it('count, browse, query (a bigint beyond 2^53 stays its digits), explain', async () => {
        await same('data count lite notes --json', rest('post', '/objects/count', { source: 'lite', object: 'notes' }));
        await same('data browse lite notes --sort id --size 2 --json', rest('post', '/objects/browse', { source: 'lite', object: 'notes', size: 2, sort: { field: 'id' } }));
        await same('data query lite "select n from big" --json', rest('post', '/execute', { source: 'lite', query: 'select n from big' }));
        const big = jsonOf(await runV1('data query lite "select n from big" --json'));
        expect(big.rows).toEqual([[BIG]]);
        await same('data explain lite "select 1" --json', rest('post', '/explain', { source: 'lite', query: 'select 1' }));
    });

    it('failures: the REST body and the exit code 1', async () => {
        await same('data describe lite nope --json', rest('get', '/objects/describe?source=lite&object=nope'), 1);
        await same('data schema zzz --json', rest('get', '/schema?source=zzz'), 1);
        await same('data query ro "delete from notes" --json', rest('post', '/execute', { source: 'ro', query: 'delete from notes' }), 1);
    });

    it('saved queries: list and show', async () => {
        const created = await request(cli.app).post(`${DE}/saved-queries`).set(bearer(tokens.querier)).send({ name: 'json compare', source: 'lite', query: 'select 1' }).expect(201);
        await same('data saved list --scope mine --json', rest('get', '/saved-queries?scope=mine'));
        await same(`data saved show ${created.body.id} --json`, rest('get', `/saved-queries/${created.body.id}`));
        await request(cli.app).delete(`${DE}/saved-queries/${created.body.id}`).set(bearer(tokens.querier)).expect(204);
    });

    it('export: the content is what POST /export sends', async () => {
        const r = await runV1('data export lite "select id from notes order by id limit 3" --format csv --json');
        const exported = await request(cli.app).post(`${DE}/export`).set(bearer(tokens.querier)).send({ source: 'lite', query: 'select id from notes order by id limit 3', format: 'csv' }).buffer(true).expect(200);
        expect(jsonOf(r).content).toBe(String(exported.text).replace(/^﻿/, ''));
        expect(jsonOf(r)).toMatchObject({ rows: 3, truncated: false, format: 'csv' });
    });
});

// ── Permissions ─────────────────────────────────────────────────────

describe('permissions', () => {
    it('without data:query the command is refused as the REST routes refuse', async () => {
        const viaCommand = await runV1('data sources', 'nodata');
        const viaRest = await rest('get', '/sources', undefined, 'nodata');
        expect(viaRest.status).toBe(403);
        expect(viaCommand.status).toBe(403);
        expect(viaCommand.body).toEqual(viaRest.body);
    });

    it('grants and roles are in `data access --json` only for a caller with data:manage', async () => {
        const querier = jsonOf(await runV1('data access fake --json'));
        const manager = jsonOf(await runV1('data access fake --json', 'manager'));
        expect(querier.grants).toBeUndefined();
        expect(querier.roles).toBeUndefined();
        expect(manager.grants).toEqual(['GRANT SELECT ON notes TO app']);
        expect(manager.roles).toEqual(['reader']);
        expect(allText(await run('data access fake'))).not.toContain('GRANT SELECT');
        expect(allText(await run('data access fake', 'manager'))).toContain('GRANT SELECT');
    });

    it('an unprotected server lets the command run (no caller, no permission to check)', async () => {
        const open = createCliServer({ configure: (b) => void b.addPlugin(dataExplorerEntry).addDataExplorerProvider(fakeProvider(), opts({ name: 'fake' })) });
        try {
            await open.serverPlugins.ready();
            const r = await runCommand(open, 'data sources');
            expect(r.exitCode).toBe(0);
            expect(r.text).toContain('fake');
        } finally {
            open.eventSocketManager.dispose();
            open.logSocketManager.dispose();
        }
    });
});

// ── Writes and confirmation ─────────────────────────────────────────

describe('writes', () => {
    const DELETE = 'delete from notes where owner = \'z\'';

    it('a write is not run: exit code 2, the statements and a token in the output; --confirm with the same text runs it, once', async () => {
        const first = await runV1(`data query lite "${DELETE}" --json`);
        expect(first.exitCode).toBe(2);
        const body = jsonOf(first);
        expect(body.errorCode).toBe('confirmation_required');
        expect(body.confirmation.statements[0]).toMatchObject({ kind: 'delete', object: 'notes' });
        const token = body.confirmation.token as string;
        // As a person reads it: the statements, the token and the command line that confirms
        const shown = await run(`data query lite "${DELETE}"`);
        expect(shown.exitCode).toBe(2);
        expect(allText(shown)).toContain('Not executed');
        expect(allText(shown)).toContain('--confirm');
        const count = async () => ((await run('data count lite notes')).body.outputs as any[]).find((o) => o.type === 'key-value').entries.find((e: any) => e.key === 'Count').value;
        expect(await count()).toBe(4);
        // Other text: refused
        const other = await runV1(`data query lite "delete from notes" --confirm ${token}`);
        expect(other.exitCode).not.toBe(0);
        expect(await count()).toBe(4);
        // The same text, with a fresh token (the refused try used up nothing it should not have)
        const second = jsonOf(await runV1(`data query lite "${DELETE}" --json`));
        const ran = await run(`data query lite "${DELETE}" --confirm ${second.confirmation.token}`);
        expect(ran.exitCode).toBe(0);
        expect(allText(ran)).toContain('1 row affected');
        expect(await count()).toBe(3);
        // Reuse: refused
        const reused = await runV1(`data query lite "${DELETE}" --confirm ${second.confirmation.token}`);
        expect(reused.exitCode).not.toBe(0);
    });

    it('--yes does not exist on the server', async () => {
        const r = await run(`data query lite "${DELETE}" --yes`);
        expect(r.exitCode).toBe(2);
        expect(allText(r)).toContain('--confirm');
        expect(await runV1('data query lite "select 1" -y')).toMatchObject({ exitCode: 2 });
    });

    it('a read-only source refuses a write (exit code 1, read_only)', async () => {
        const r = await run('data query ro "delete from notes"');
        expect(r.exitCode).toBe(1);
        expect(allText(r)).toContain('read_only');
    });

    it('a masked column is refused in strict mode; an object outside allowedObjects too', async () => {
        const masked = await run('data query masked "select body as b from notes"');
        expect(masked.exitCode).toBe(1);
        expect(allText(masked)).toContain('masked_column');
        const plain = await run('data query masked "select id, body from notes where id = 1"');
        expect(plain.exitCode).toBe(0);
        expect(tableOf(plain)[0].rows).toEqual([[1, '***']]);
        const outside = await run('data describe restricted other');
        expect(outside.exitCode).toBe(1);
        expect((await run('data query restricted "select * from other"')).exitCode).toBe(1);
    });
});

// ── Parameters ──────────────────────────────────────────────────────

describe('parameters', () => {
    it('a typed integer beyond 2^53 and a 20-digit decimal are exact', async () => {
        const big = await runV1(`data query lite "select n from big where n = @n" --param n:integer=${BIG} --json`);
        expect(big.exitCode).toBe(0);
        expect(jsonOf(big).rows).toEqual([[BIG]]);
        const dec = await runV1(`data query lite "select @d as d" --param d:decimal=${DECIMAL} --json`);
        expect(dec.exitCode).toBe(0);
        expect(jsonOf(dec).rows).toEqual([[DECIMAL]]);
        // untyped: text
        const text = await runV1('data query lite "select @t as t" --param t=hello --param u=1 --json');
        expect(jsonOf(text).rows).toEqual([['hello']]);
    });

    it('reports invalid_parameter (a value that is not of its type) with exit code 1, and a malformed --param with 2', async () => {
        const invalid = await run('data query lite "select @n as n" --param n:integer=abc');
        expect(invalid.exitCode).toBe(1);
        expect(allText(invalid)).toContain('invalid_parameter');
        expect((await run('data query lite "select 1" --param oops')).exitCode).toBe(2);
        expect((await run('data query lite "select 1" --param n:nope=1')).exitCode).toBe(2);
        expect((await run('data query lite "select 1" --param n=1 --param n=2')).exitCode).toBe(2);
        expect((await run('data query lite "select @missing as m"')).exitCode).toBe(1);
    });

    it('parseParameters: types become values (boolean, null, json), several --param are all kept', () => {
        const line = 'data query s "q" --param a=1 --param b:boolean=true --param c:null= --param d:json=[1,2] --param e:integer=7';
        const [command, ...words] = splitShellWords(line);
        const parsed = parseParameters({ command, chainCommands: ['query'], rawCommand: line, args: { param: 'e:integer=7' }, positionals: words } as never);
        expect(parsed.parameters).toEqual({ a: '1', b: true, c: null, d: [1, 2], e: '7' });
        expect(parsed.parameterTypes).toEqual({ b: 'boolean', c: 'null', d: 'json', e: 'integer' });
    });
});

// ── Saved queries ───────────────────────────────────────────────────

describe('saved queries', () => {
    it('create, show, update, run (by id and by name) and delete, as the owner', async () => {
        const created = await run('data saved create "count notes" "select count(*) as n from notes where id >= @min" --source lite --param min=1');
        expect(created.exitCode).toBe(0);
        const listed = jsonOf(await runV1('data saved list --scope mine --json'));
        const mine = listed.items.find((q: any) => q.name === 'count notes');
        expect(mine).toMatchObject({ source: 'lite', shared: false, version: 1, parameters: { min: '1' } });
        const shown = await run(`data saved show ${mine.id}`);
        expect(shown.exitCode).toBe(0);
        expect(allText(shown)).toContain('select count(*)');
        expect((await runV1(`data saved get ${mine.id} --json`)).exitCode).toBe(0);

        const byId = await run(`data saved run ${mine.id}`);
        expect(byId.exitCode).toBe(0);
        expect(tableOf(byId)[0].rows).toEqual([[3]]);
        const byName = await run('data saved run --name "count notes" --param min=3');
        expect(byName.exitCode).toBe(0);
        expect(tableOf(byName)[0].rows).toEqual([[1]]);
        expect((await run('data saved run')).exitCode).toBe(2);

        // `--expected-version` is the option (clients keep a global `--version` flag); `--version` stays as an alias
        const updated = await run(`data saved update ${mine.id} --description "now described" --expected-version 1`);
        expect(updated.exitCode).toBe(0);
        const stale = await run(`data saved update ${mine.id} --description "x" --expected-version 1`);
        expect(stale.exitCode).toBe(1);
        expect(allText(stale)).toContain('version_conflict');
        expect(jsonOf(await runV1(`data saved update ${mine.id} --description "y" --expected-version 1 --json`)).errorCode).toBe('version_conflict');
        const viaAlias = await run(`data saved update ${mine.id} --description "via alias" --version 2`);
        expect(viaAlias.exitCode).toBe(0);
        const staleAlias = await run(`data saved update ${mine.id} --description "z" --version 1`);
        expect(staleAlias.exitCode).toBe(1);
        expect(allText(staleAlias)).toContain('version_conflict');

        expect((await run(`data saved delete ${mine.id}`)).exitCode).toBe(0);
        expect((await run(`data saved show ${mine.id}`)).exitCode).toBe(1);
    });

    it('a saved write is asked about too; ownership, sharing and data:manage are the routes\'', async () => {
        const made = jsonOf(await runV1('data saved create "wipe" "delete from other" --source lite --json'));
        const first = await runV1(`data saved run ${made.id} --json`);
        expect(first.exitCode).toBe(2);
        expect(jsonOf(first).confirmation.token).toBeTruthy();
        // Another user does not see it; only a manager may share
        expect((await run(`data saved show ${made.id}`, 'other')).exitCode).toBe(1);
        const shared = await run('data saved create "shared one" "select 1" --source lite --shared', 'querier');
        expect(shared.exitCode).toBe(1);
        expect(allText(shared)).toContain('data:manage');
        const managed = jsonOf(await runV1('data saved create "shared one" "select 1" --source lite --shared --json', 'manager'));
        expect(managed.shared).toBe(true);
        expect(jsonOf(await runV1('data saved list --scope shared --json', 'other')).items.map((q: any) => q.id)).toContain(managed.id);
        // A shared query is changed and deleted only with data:manage
        expect((await run(`data saved delete ${managed.id}`, 'other')).exitCode).toBe(1);
        expect((await run(`data saved delete ${managed.id}`, 'manager')).exitCode).toBe(0);
        expect((await run(`data saved delete ${made.id}`)).exitCode).toBe(0);
    });
});

// ── Terminal safety and secrets ─────────────────────────────────────

describe('output safety', () => {
    it('safeText spells out control sequences and keeps ordinary text', () => {
        expect(safeText(`a${ESC}[31mb\u009b2J‮x`)).toBe('a\\x1b[31mb\\x9b2J\\u202ex');
        expect(safeText('tab\there\nline')).toBe('tab\there\nline');
        expect(jsonText({ v: '\u009bx ' })).toBe('{\n  "v": "\\u009bx\\u2028"\n}');
        expect(JSON.parse(jsonText({ v: '\u009bx ' }))).toEqual({ v: '\u009bx ' });
    });

    it('a cell with an escape sequence never reaches the output as one (tables, --json)', async () => {
        const table = await run('data query lite "select id, body from notes where owner = \'esc\'"');
        expect(table.exitCode).toBe(0);
        expect(allText(table)).not.toContain(ESC);
        expect(allText(table)).toContain('\\\\x1b[31mred');
        const asJson = await runV1('data query lite "select body from notes where owner = \'esc\'" --json');
        expect(asJson.text).not.toContain(ESC);
        expect(jsonOf(asJson).rows).toEqual([[`${ESC}[31mred${ESC}[0m`]]);
        const plain = await runV1('data query lite "select body from notes where owner = \'esc\'"');
        expect(plain.text).not.toContain(ESC);
        expect(plain.plain).not.toContain(ESC);
    });

    it('an error never carries a connection string', async () => {
        const failing = createCliServer({
            configure: (b) => {
                b.addPlugin(dataExplorerEntry);
                b.addDataExplorerProvider(
                    {
                        async executeAsync() {
                            throw new Error('connect failed: postgres://app:hunter2@db.internal:5432/main password=hunter2');
                        },
                    },
                    opts({ name: 'broken' }),
                );
            },
        });
        try {
            await failing.serverPlugins.ready();
            for (const line of ['data query broken "select 1"', 'data query broken "select 1" --json']) {
                const r = await runCommand(failing, line, undefined, { outputVersion: 2 });
                expect(r.exitCode, line).toBe(1);
                expect(JSON.stringify(r.body), line).not.toContain('hunter2');
            }
        } finally {
            failing.eventSocketManager.dispose();
            failing.logSocketManager.dispose();
        }
    });
});

// ── Cancel and abort ────────────────────────────────────────────────

describe('cancel and timeouts', () => {
    it('`data cancel <id>` stops the running request with that --request-id', async () => {
        const seen = armSlow();
        const running = runCommand(cli, 'data query fake "select slow" --request-id job-1', tokens.querier, { outputVersion: 2 });
        const signal = await seen;
        expect(signal?.aborted).toBe(false);
        const cancelled = await run('data cancel job-1');
        expect(cancelled.exitCode).toBe(0);
        const result = await running;
        expect(result.exitCode).toBe(1);
        expect(signal?.aborted).toBe(true);
        // Nothing left to cancel; and another user's request id is not theirs to stop
        expect((await run('data cancel job-1')).exitCode).toBe(1);
    });

    it('another user cannot cancel it', async () => {
        const seen = armSlow();
        const running = runCommand(cli, 'data query fake "select slow" --request-id job-2', tokens.querier, { outputVersion: 2 });
        const signal = await seen;
        expect((await run('data cancel job-2', 'other')).exitCode).toBe(1);
        expect(signal?.aborted).toBe(false);
        expect((await run('data cancel job-2')).exitCode).toBe(0);
        await running;
    });

    it('the request\'s abort signal (a client that goes away, the /execute timeout) cancels the running data request', async () => {
        const data = cli.registry.findProcessor('data', ['query'])!;
        const out = new CliCollectingOutput({ version: 2 });
        const controller = new AbortController();
        const seen = armSlow();
        const command = { command: 'data', chainCommands: ['query'], rawCommand: 'data query fake "select slow"', positionals: ['fake', 'select slow'], args: {}, outputVersion: 2 };
        const running = data.handleOutputAsync!(command as never, out, controller.signal);
        const signal = await seen;
        expect(signal?.aborted).toBe(false);
        controller.abort();
        expect(await running).toBe(1);
        expect(signal?.aborted).toBe(true);
    });
});
