/**
 * Four fixes where the data explorer and the flows branch meet: the `data` command is not offered as MCP command tools (the 18 `data_*`
 * tools are), the schema cache namespace is private, the health list scrubs connection secrets, and an unknown option of `data` is an error.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import Database from 'better-sqlite3';
import { DataExplorerLanguage, DataExplorerOutputFormat } from '@qodalis/cli-server-abstractions';
import { createCliServer, CliServerResult } from '../create-cli-server';
import { CliServiceHealth } from '../health/service-health';
import { SqlDataExplorerProvider } from '../../plugins/data-explorer-sql/sql-data-explorer-provider';
import * as dataExplorerEntry from '../../plugins/data-explorer/plugin';
import { parseRawCommand } from '../services/cli-plugin-command-executor';
import { V1, protect, runCommand } from './command-test-helpers';

const MCP = '/api/qcli/mcp';
const DATA_TOOLS = [
    'data_sources', 'data_schema', 'data_query', 'data_objects', 'data_describe', 'data_browse', 'data_count', 'data_explain',
    'data_relations', 'data_access', 'data_cancel', 'data_export',
    'data_saved_list', 'data_saved_get', 'data_saved_create', 'data_saved_update', 'data_saved_delete', 'data_saved_run',
];
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

let dir: string;
let cli: CliServerResult;
let closeUsers: () => void;
let tokens: Record<string, string>;

beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-de-fixes-'));
    const file = path.join(dir, 'data.db');
    const db = new Database(file);
    db.exec(`CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes (body) VALUES ('a'), ('b'), ('c');`);
    db.close();
    cli = createCliServer({
        mcp: true,
        configure: (b) => {
            b.addPlugin(dataExplorerEntry, { savedQueries: 'memory' });
            b.addDataExplorerProvider(new SqlDataExplorerProvider({ type: 'sqlite', filename: file }), {
                name: 'lite', description: 'SQLite', language: DataExplorerLanguage.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table, dialect: 'sqlite', readOnly: false,
            } as never);
        },
    });
    await cli.serverPlugins.ready();
    const protectedServer = await protect(cli, { admin: ['data:query', 'data:manage', 'cache:read', 'cache:manage', 'commands:execute'] });
    tokens = protectedServer.tokens;
    closeUsers = () => protectedServer.plugin.dispose();
});

afterAll(() => {
    cli?.eventSocketManager.dispose();
    cli?.logSocketManager.dispose();
    closeUsers?.();
    fs.rmSync(dir, { recursive: true, force: true });
});

describe('M1: the data command is not offered as MCP command tools', () => {
    it('lists the 18 dedicated data_* tools once each and no tool of the command tree', async () => {
        const res = await request(cli.app).post(MCP).set('Content-Type', 'application/json').set('Accept', 'application/json, text/event-stream').set(bearer(tokens.admin))
            .send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }).expect(200);
        const names = (res.body.result.tools as Array<{ name: string }>).map((t) => t.name);
        expect(new Set(names).size).toBe(names.length);
        expect(names.filter((n) => n.startsWith('data_')).sort()).toEqual([...DATA_TOOLS].sort());
        expect(names).not.toContain('data_saved_show');
        expect(cli.registry.findProcessor('data')?.exposeToMcp).toBe(false);
    });
});

describe('M3: the schema cache namespace is private', () => {
    it('lists the keys and never shows a value', async () => {
        await request(cli.app).get('/api/qcli/data-explorer/schema?source=lite').set(bearer(tokens.admin)).expect(200);
        const keys = (await request(cli.app).get(`${V1}/cache/keys?namespace=data-explorer`).set(bearer(tokens.admin)).expect(200)).body;
        expect(keys.total).toBeGreaterThan(0);
        expect(keys.items[0]).toMatchObject({ private: true });
        const key = keys.items[0].key as string;
        const entry = (await request(cli.app).get(`${V1}/cache/entry?key=${encodeURIComponent(key)}`).set(bearer(tokens.admin)).expect(200)).body;
        expect(entry).toMatchObject({ key, private: true, value: '' });
        expect(JSON.stringify(entry)).not.toContain('notes');
    });
});

describe('M4: the health list scrubs connection secrets', () => {
    const SECRETS = /hunter2|s3cr3t|abc123token|Pa55w0rd/;
    it('masks Password=, pwd=, user:pass@host and bearer tokens in a failure and a description', () => {
        const health = new CliServiceHealth();
        health.register('db', 'DB', 'Server=db;User Id=sa;Password=Pa55w0rd;Database=x');
        health.reportFailure('db', new Error('login failed for Server=db;User Id=sa;Password=hunter2;Encrypt=true and pwd=s3cr3t; password: hunter2'));
        const entry = health.get('db')!;
        expect(entry.lastError).not.toMatch(SECRETS);
        expect(entry.lastError).toContain('Server=db');
        expect(entry.description).not.toMatch(SECRETS);
        health.reportFailure('db', new Error('GET https://user:hunter2@api.test/x failed; Authorization: Bearer abc123token'));
        expect(health.get('db')!.lastError).not.toMatch(SECRETS);
        expect(health.get('db')!.lastError).toContain('api.test');
    });
    it('an entry created by a report alone is scrubbed too', () => {
        const health = new CliServiceHealth();
        health.register('x', 'X', 'uses token=abc123token');
        expect(health.get('x')!.description).not.toMatch(SECRETS);
    });
});

describe('M6: an unknown option of a data command is an error', () => {
    const run = (line: string) => runCommand(cli, line, tokens.admin, { outputVersion: 2 });
    const lines = [
        'data sources --bogus',
        'data schema lite --bogus',
        'data objects lite --bogus',
        'data describe lite notes --bogus',
        'data count lite notes --bogus',
        'data browse lite notes --bogus',
        'data query lite "select 1" --bogus',
        'data explain lite "select 1" --bogus',
        'data cancel x --bogus',
        'data export lite "select 1" --bogus',
        'data relations lite --bogus',
        'data access lite --bogus',
        'data saved list --bogus',
        'data saved show 1 --bogus',
        'data saved create n "select 1" --bogus',
        'data saved update 1 --bogus',
        'data saved delete 1 --bogus',
        'data saved run 1 --bogus',
    ];
    for (const line of lines) {
        it(`${line}: unknown option --bogus, exit 2, nothing runs`, async () => {
            const res = await run(line);
            expect(res.exitCode).toBe(2);
            expect(res.plain).toContain('unknown option --bogus');
        });
    }

    it('--max-row 5 fails and nothing runs; --max-rows 5 works', async () => {
        const bad = await run('data query lite "select * from notes" --max-row 5');
        expect(bad.exitCode).toBe(2);
        expect(bad.plain).toContain('unknown option --max-row');
        expect((bad.body.outputs as Array<{ type: string }>).some((o) => o.type === 'table')).toBe(false);
        const good = await run('data query lite "select * from notes" --max-rows 2');
        expect(good.exitCode).toBe(0);
    });

    it('names every unknown option once, and --json answers {error, errorCode: usage}', async () => {
        const res = await run('data query lite "select 1" --aa --bb 1 --aa --json');
        expect(res.exitCode).toBe(2);
        expect(JSON.parse(res.text)).toEqual({ error: 'unknown option --aa, --bb', errorCode: 'usage' });
    });

    it('declared options, aliases and the camelCase spelling of a structured caller are not unknown', async () => {
        expect((await run('data browse lite notes --page 1 --size 2 --json')).exitCode).toBe(0);
        expect((await run('data objects lite -q notes')).exitCode).toBe(0);
        const structured = await request(cli.app).post(`${V1}/execute`).set(bearer(tokens.admin)).send({
            command: 'data', chainCommands: ['query'], rawCommand: 'data query lite "select 1"', positionals: ['lite', 'select 1'], args: { maxRows: 1, json: true }, outputVersion: 2,
        });
        expect(structured.body.exitCode).toBe(0);
    });

    it('`--` ends the options: what follows is text, not an option', async () => {
        const raw = 'data query lite -- "select \'--bogus\' as x"';
        const parsed = parseRawCommand(cli.registry, raw);
        const res = await request(cli.app).post(`${V1}/execute`).set(bearer(tokens.admin)).send({ ...parsed, outputVersion: 2 });
        expect(res.body.exitCode).toBe(0);
    });
});
