/**
 * Fixes of the final code review of the Node data explorer (2026-12-27): the error scrubber, masked sorts,
 * the enforced write confirmation, bounded reads. Fake providers record what they are asked.
 */
import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import {
    DataExplorerCaller,
    DataExplorerExecutionContext,
    DataExplorerLanguage,
    DataExplorerOutputFormat,
    DataExplorerProviderOptions,
    DataExplorerResult,
    IDataExplorerProvider,
    scrubSecrets,
} from '@qodalis/cli-server-abstractions';
import { DataExplorerExecutor } from '../../plugins/data-explorer/data-explorer-executor';
import { DataExplorerRegistry } from '../../plugins/data-explorer/data-explorer-registry';
import { createDataExplorerController } from '../../plugins/data-explorer/data-explorer-controller';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { SqlDataExplorerProvider } from '../../plugins/data-explorer-sql/sql-data-explorer-provider';
import { DataExplorerMcpToolProvider } from '../mcp/providers/data-explorer-provider';
import vectors from './fixtures/2026-12-26-data-explorer-vectors.json';
import { ALLOWED_COMMANDS, REFUSED_COMMANDS } from '../../plugins/data-explorer-redis/redis-support';
import { REDIS_WRITE } from '../../plugins/data-explorer/policy/redis-policy';
import { engineFailure } from '../../plugins/data-explorer-elasticsearch/elasticsearch-support';
import { DataExplorerService } from '../../plugins/data-explorer/data-explorer-service';
import { createDataExplorerProvider } from '../../plugins/reports/providers/data-explorer';
import { ExactNumeric, InvalidParameterError, exactNumericParameters, bindNamedParameters } from '@qodalis/cli-server-abstractions';
import { redisWords } from '../../plugins/data-explorer/policy/redis-policy';
import { parseCommandArgs } from '../../plugins/data-explorer-redis/redis-support';
import { guardCsvText } from '../../plugins/data-explorer/data-explorer-export';
import { parseJsonKeepingBigIntegers } from '../../plugins/data-explorer-elasticsearch/elasticsearch-support';
import { canonicalJson, CONFIRMATION_TTL_MS } from '../../plugins/data-explorer/data-explorer-confirmation';

const L = DataExplorerLanguage;

function okResult(rows: unknown[][] = [[1]], extra: Partial<DataExplorerResult> = {}): DataExplorerResult {
    return { success: true, source: 'db', language: L.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table, executionTime: 1, columns: ['n'], rows, rowCount: rows.length, truncated: false, error: null, ...extra };
}

/** A writable source whose provider records every statement it is asked to run. */
function writable(extra: Partial<DataExplorerProviderOptions> = {}, now?: () => number, secret?: string) {
    const ran: string[] = [];
    const provider: IDataExplorerProvider = {
        capabilities: { browse: 'page', cancel: 'database' },
        async executeAsync(ctx: DataExplorerExecutionContext) {
            ran.push(ctx.query);
            return /count\(/i.test(ctx.query) ? okResult([[3]]) : okResult([[1]], { affectedRows: 1 });
        },
        async executeBatchAsync(ctx, statements) {
            ran.push(...statements.map((t) => `batch:${t}`));
            return statements.map((t) => ({ columns: ['n'], rows: [[1]], rowCount: 1, truncated: false, executionTime: 1, statement: t }));
        },
        async explainAsync(ctx) {
            ran.push(`explain:${ctx.query}`);
            return { format: 'text', text: 'plan', raw: 'plan' };
        },
        async exportRowsAsync(ctx, onRows) {
            ran.push(`export:${ctx.query}`);
            await onRows(['n'], [[1]]);
        },
    };
    const registry = new DataExplorerRegistry();
    registry.register(provider, { name: 'db', description: 'd', language: L.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table, readOnly: false, ...extra });
    registry.register(provider, { name: 'other', description: 'd', language: L.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table, readOnly: false });
    const executor = new DataExplorerExecutor(registry, { now, confirmationSecret: secret === undefined ? undefined : () => secret });
    const writes = () => ran.filter((q) => /^(batch:)?(DELETE|UPDATE|INSERT|DROP)/i.test(q));
    return { registry, executor, ran, writes };
}

const ALICE: DataExplorerCaller = { userId: 'alice', userName: 'Alice' };
const BOB: DataExplorerCaller = { userId: 'bob', userName: 'Bob' };
const DELETE = 'DELETE FROM users WHERE id = 1';

describe('scrubSecrets', () => {
    it.each([
        ['connect ECONNREFUSED http://elastic:s3cr3t@es.local:9200', 's3cr3t'],
        ['getaddrinfo failed for redis://:hunter2@cache:6379', 'hunter2'],
        ['Login failed. Server=db;User Id=sa;Password=P@ss w0rd!;Database=x', 'w0rd!'],
        ['bad conn postgres://user:pa%40ss@host/db?sslmode=require&password=abc123', 'abc123'],
        ['bad conn postgres://user:pa%40ss@host/db', 'pa%40ss'],
        ['401 {"headers":{"authorization":"Bearer eyJhbGciOi.abc.def"}}', 'eyJhbGciOi'],
        ['request failed Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
        ['ApiKey VGhpc0lzQUtleQ== rejected', 'VGhpc0lzQUtleQ'],
        ["pwd='my secret' invalid", 'my secret'],
    ])('removes the secret from %s', (text, secret) => {
        const out = scrubSecrets(text);
        expect(out).not.toContain(secret);
        expect(out).toContain('***');
    });

    it('leaves ordinary text and host names alone', () => {
        const text = 'connect ECONNREFUSED 127.0.0.1:5432 (password authentication is required)';
        expect(scrubSecrets(text)).toBe(text);
        expect(scrubSecrets('relation "orders" does not exist')).toBe('relation "orders" does not exist');
    });

    it('keeps the host of a URL with credentials', () => {
        expect(scrubSecrets('http://u:p@es.local:9200/x')).toBe('http://***@es.local:9200/x');
    });
});

describe('write confirmation is enforced (finding 7)', () => {
    it('refuses a write without a token, with the details and a token, and runs nothing but the count', async () => {
        const { executor, writes } = writable();
        const first = await executor.executeAsync({ source: 'db', query: DELETE }, ALICE);
        expect(first).toMatchObject({ success: false, errorCode: 'confirmation_required' });
        expect(first.confirmation!.token).toMatch(/^v1\./);
        expect(first.confirmation!.statements[0]).toMatchObject({ statement: DELETE, kind: 'delete' });
        expect(writes()).toEqual([]);
    });

    it('runs the write with the token of its preview, once', async () => {
        const { executor, writes } = writable();
        const first = await executor.executeAsync({ source: 'db', query: DELETE }, ALICE);
        const token = first.confirmation!.token;
        expect((await executor.executeAsync({ source: 'db', query: DELETE, confirmationToken: token }, ALICE)).success).toBe(true);
        expect(writes()).toEqual([DELETE]);
        const again = await executor.executeAsync({ source: 'db', query: DELETE, confirmationToken: token }, ALICE);
        expect(again).toMatchObject({ success: false, errorCode: 'confirmation_required' });
        expect(again.confirmation!.token).not.toBe(token);
        expect(writes()).toEqual([DELETE]);
    });

    it('refuses confirmed: true and confirmWrites without a token, and a garbage token', async () => {
        const { executor, writes } = writable();
        for (const extra of [{ confirmed: true }, { confirmed: true, confirmWrites: true }, { confirmationToken: 'v1.x.y.z' }, { confirmationToken: '' }, { confirmationToken: 'a'.repeat(5000) }]) {
            const r = await executor.executeAsync({ source: 'db', query: DELETE, ...extra } as never, ALICE);
            expect(r).toMatchObject({ success: false, errorCode: 'confirmation_required' });
            expect(r.confirmation!.token).toEqual(expect.any(String));
        }
        expect(writes()).toEqual([]);
    });

    it.each([
        ['another text', { query: 'DELETE FROM users WHERE id = 2' }],
        ['a text with another space', { query: 'DELETE FROM users  WHERE id = 1' }],
        ['other parameters', { parameters: { id: 2 } }],
        ['another source', { source: 'other' }],
    ])('refuses a token used with %s, and the right call still works afterwards', async (_name, change) => {
        const { executor, writes } = writable();
        const request = { source: 'db', query: DELETE, parameters: { id: 1 } };
        const { confirmation } = await executor.executeAsync(request, ALICE);
        const wrong = await executor.executeAsync({ ...request, ...change, confirmationToken: confirmation!.token } as never, ALICE);
        expect(wrong).toMatchObject({ success: false, errorCode: 'confirmation_required' });
        expect(writes()).toEqual([]);
        // a refused token is not spent
        expect((await executor.executeAsync({ ...request, confirmationToken: confirmation!.token }, ALICE)).success).toBe(true);
    });

    it('refuses a token of another caller, and of the same user without an API token', async () => {
        const { executor, writes } = writable();
        const { confirmation } = await executor.executeAsync({ source: 'db', query: DELETE }, ALICE);
        for (const who of [BOB, undefined, { ...ALICE, tokenId: 't1' }]) {
            const r = await executor.executeAsync({ source: 'db', query: DELETE, confirmationToken: confirmation!.token }, who);
            expect(r.errorCode).toBe('confirmation_required');
        }
        expect(writes()).toEqual([]);
        expect((await executor.executeAsync({ source: 'db', query: DELETE, confirmationToken: confirmation!.token }, ALICE)).success).toBe(true);
    });

    it('refuses an expired token (5 minutes)', async () => {
        let now = 1_000_000;
        const { executor, writes } = writable({}, () => now);
        const { confirmation } = await executor.executeAsync({ source: 'db', query: DELETE }, ALICE);
        now += CONFIRMATION_TTL_MS - 1;
        const early = await executor.executeAsync({ source: 'db', query: DELETE, confirmationToken: confirmation!.token }, ALICE);
        expect(early.success).toBe(true);
        const stale = await executor.executeAsync({ source: 'db', query: DELETE }, ALICE);
        now += CONFIRMATION_TTL_MS + 1;
        expect((await executor.executeAsync({ source: 'db', query: DELETE, confirmationToken: stale.confirmation!.token }, ALICE)).errorCode).toBe('confirmation_required');
        expect(writes()).toEqual([DELETE]);
    });

    it('covers a whole script with one token and refuses a changed statement', async () => {
        const { executor, writes } = writable();
        const script = 'SELECT 1; DELETE FROM users WHERE id = 1; UPDATE users SET a = 1';
        const first = await executor.executeAsync({ source: 'db', query: script }, ALICE);
        expect(first.confirmation!.statements.map((s) => s.kind)).toEqual(['delete', 'update']);
        const changed = await executor.executeAsync({ source: 'db', query: script.replace('a = 1', 'a = 2'), confirmationToken: first.confirmation!.token }, ALICE);
        expect(changed.errorCode).toBe('confirmation_required');
        expect(writes()).toEqual([]);
        expect((await executor.executeAsync({ source: 'db', query: script, confirmationToken: first.confirmation!.token }, ALICE)).success).toBe(true);
        expect(writes()).toEqual(['batch:DELETE FROM users WHERE id = 1', 'batch:UPDATE users SET a = 1']);
    });

    it('binds the token to the statement a script run chooses', async () => {
        const { executor, writes } = writable();
        const script = 'DELETE FROM users WHERE id = 1; DELETE FROM users WHERE id = 2';
        const all = await executor.executeAsync({ source: 'db', query: script }, ALICE);
        const one = await executor.executeAsync({ source: 'db', query: script, statement: 1, confirmationToken: all.confirmation!.token }, ALICE);
        expect(one.errorCode).toBe('confirmation_required');
        expect(writes()).toEqual([]);
    });

    it('does not ask for reads, and does not ask a trusted in-process run (which can only read)', async () => {
        const { executor, writes, ran } = writable();
        expect((await executor.executeAsync({ source: 'db', query: 'SELECT 1' }, ALICE)).success).toBe(true);
        const trusted = await executor.executeAsync({ source: 'db', query: 'SELECT 1; SELECT 2' }, undefined, { readOnly: true, trusted: true });
        expect(trusted.success).toBe(true);
        // a trusted run that asks to write is refused as read-only, never asked
        expect(await executor.executeAsync({ source: 'db', query: DELETE }, undefined, { readOnly: true, trusted: true })).toMatchObject({ errorCode: 'read_only' });
        expect(writes()).toEqual([]);
        expect(ran.length).toBeGreaterThan(0);
    });

    it('accepts a token from another instance that shares the confirmationSecret, and not one made with another secret', async () => {
        const a = writable({}, undefined, 'shared-secret');
        const b = writable({}, undefined, 'shared-secret');
        const c = writable({}, undefined, 'other-secret');
        const { confirmation } = await a.executor.executeAsync({ source: 'db', query: DELETE }, ALICE);
        expect((await c.executor.executeAsync({ source: 'db', query: DELETE, confirmationToken: confirmation!.token }, ALICE)).errorCode).toBe('confirmation_required');
        expect((await b.executor.executeAsync({ source: 'db', query: DELETE, confirmationToken: confirmation!.token }, ALICE)).success).toBe(true);
        // without a shared secret every process has its own key
        const d = writable();
        const e = writable();
        const own = await d.executor.executeAsync({ source: 'db', query: DELETE }, ALICE);
        expect((await e.executor.executeAsync({ source: 'db', query: DELETE, confirmationToken: own.confirmation!.token }, ALICE)).errorCode).toBe('confirmation_required');
    });

    it('no entry point of the executor runs a write for an untrusted caller without a token', async () => {
        const { executor, writes, ran } = writable();
        const proto = Object.getOwnPropertyNames(Object.getPrototypeOf(executor)).filter((n) => n !== 'constructor' && !n.startsWith('_'));
        const publicMethods = proto.filter((n) => typeof (executor as never)[n] === 'function');
        // Every public method is listed: adding an entry point makes this test fail until its write behaviour is covered here
        expect(publicMethods.sort()).toEqual(
            ['askConfirmation', 'audit', 'estimate', 'executeAsync', 'executeStatements', 'failure', 'finishResult', 'notRunSets', 'listObjects', 'describeObject', 'browseObject', 'countObject', 'explain', 'exportRows', 'listRelations', 'describeAccess', 'refuse', 'runBatch', 'runOne', 'touchesOneDocument', 'visibleSchema'].sort(),
        );
        const caller = ALICE;
        await executor.executeAsync({ source: 'db', query: DELETE, confirmed: true, confirmWrites: true } as never, caller);
        await executor.executeAsync({ source: 'db', query: 'SELECT 1; DELETE FROM t', confirmed: true } as never, caller);
        await executor.executeAsync({ source: 'db', query: 'DROP TABLE t', statement: 0, confirmed: true } as never, caller);
        await executor.explain({ source: 'db', query: DELETE }, caller);
        await executor.exportRows({ source: 'db', query: DELETE }, caller, {}, async () => undefined);
        await executor.exportRows({ source: 'db', query: 'INSERT INTO t VALUES (1)' }, caller, {}, async () => undefined);
        await executor.browseObject('db', { object: 'users' }, caller);
        await executor.countObject('db', 'users', caller);
        await executor.describeObject('db', 'users', caller);
        await executor.listObjects('db', {}, caller);
        expect(writes()).toEqual([]);
        // explain sends the statement to the provider's explain only, never to execute
        expect(ran.filter((q) => q.startsWith('explain:'))).toEqual([`explain:${DELETE}`]);
        expect(ran.filter((q) => q.startsWith('export:'))).toEqual([]);
    });
});

describe('write confirmation on the REST route', () => {
    function app() {
        const h = writable();
        const router = createDataExplorerController(h.registry, h.executor, { caller: (req) => (req.headers['x-user'] ? { userId: String(req.headers['x-user']) } : undefined) });
        const server = express();
        server.use(express.json());
        server.use('/api/qcli/data-explorer', router);
        return { ...h, server };
    }
    const post = (server: express.Express, body: object, user = 'alice') => request(server).post('/api/qcli/data-explorer/execute').set('x-user', user).send(body);

    it('answers confirmation_required with the token, then runs with it, once', async () => {
        const { server, writes } = app();
        const first = await post(server, { source: 'db', query: DELETE });
        expect(first.status).toBe(200);
        expect(first.body).toMatchObject({ success: false, errorCode: 'confirmation_required', confirmation: { token: expect.any(String) } });
        const second = await post(server, { source: 'db', query: DELETE, confirmationToken: first.body.confirmation.token });
        expect(second.body.success).toBe(true);
        const third = await post(server, { source: 'db', query: DELETE, confirmationToken: first.body.confirmation.token });
        expect(third.body.errorCode).toBe('confirmation_required');
        expect(writes()).toEqual([DELETE]);
    });

    it('refuses confirmed: true alone, another caller\'s token and a token that is not a string', async () => {
        const { server, writes } = app();
        expect((await post(server, { source: 'db', query: DELETE, confirmed: true, confirmWrites: true })).body.errorCode).toBe('confirmation_required');
        const first = await post(server, { source: 'db', query: DELETE });
        expect((await post(server, { source: 'db', query: DELETE, confirmationToken: first.body.confirmation.token }, 'bob')).body.errorCode).toBe('confirmation_required');
        expect((await post(server, { source: 'db', query: DELETE, confirmationToken: 5 })).status).toBe(400);
        expect(writes()).toEqual([]);
    });
});

describe('canonicalJson', () => {
    it('sorts keys, drops undefined, writes bigint as digits and keeps array order', () => {
        expect(canonicalJson({ b: 1, a: { d: [3, 1], c: undefined }, e: 10n, f: NaN })).toBe('{"a":{"d":[3,1]},"b":1,"e":"10","f":null}');
        expect(canonicalJson({})).toBe('{}');
    });
});

describe('browse sort on a masked or dropped column (finding 1)', () => {
    /** A provider that sorts, lists `salary` and `ssn`, and records every browse. */
    function sorting(kind: 'sql' | 'document') {
        const browses: unknown[] = [];
        const names = kind === 'sql' ? ['id', 'salary', 'ssn'] : ['id', 'pay', 'address', 'address.city'];
        const provider: IDataExplorerProvider = {
            capabilities: { browse: 'page', browseSort: true },
            async executeAsync() {
                return okResult();
            },
            async listObjectsAsync() {
                return { items: [{ name: 'emp', label: 'emp', type: 'table' }], total: 1 };
            },
            async describeObjectAsync() {
                return { fields: names.map((n) => ({ name: n, type: 'text' })), indexes: [], references: [], properties: [] };
            },
            async browseObjectAsync(_o, req, fields) {
                browses.push({ req, fields });
                return { columns: fields ?? names, rows: [], rowCount: 0, truncated: false, executionTime: 1, size: 5 };
            },
        };
        return { provider, browses };
    }
    const exec = (provider: IDataExplorerProvider, extra: Partial<DataExplorerProviderOptions>) => {
        const registry = new DataExplorerRegistry();
        registry.register(provider, { name: 'db', description: 'd', language: kindOf(extra), defaultOutputFormat: DataExplorerOutputFormat.Table, ...extra });
        return { registry, executor: new DataExplorerExecutor(registry) };
    };
    const kindOf = (extra: Partial<DataExplorerProviderOptions>) => extra.language ?? L.Sql;

    it.each([
        ['relational', 'sql', { maskColumns: ['salary'] }, 'salary'],
        ['document (a nested mask)', 'document', { language: L.Json, maskColumns: ['address.city'] }, 'address'],
        ['document (the masked field itself)', 'document', { language: L.Json, maskColumns: ['pay'] }, 'pay'],
    ] as const)('refuses a sort by a masked field with masked_column, %s', async (_name, kind, extra, field) => {
        const { provider, browses } = sorting(kind);
        const { executor } = exec(provider, extra);
        const result = await executor.browseObject('db', { object: 'emp', sort: { field } }, ALICE);
        expect(result).toMatchObject({ success: false, errorCode: 'masked_column' });
        expect(browses).toEqual([]);
        // an unmasked field still sorts
        const fine = await executor.browseObject('db', { object: 'emp', sort: { field: 'id' } }, ALICE);
        expect(fine.success).toBe(true);
    });

    it('refuses a sort by a dropped column as not a field, and never lists it', async () => {
        const { provider, browses } = sorting('sql');
        const { executor } = exec(provider, { dropColumns: ['ssn'] });
        expect(await executor.browseObject('db', { object: 'emp', sort: { field: 'ssn' } }, ALICE)).toMatchObject({ success: false, errorCode: 'not_supported' });
        const described = await executor.describeObject('db', 'emp', ALICE);
        expect(described.success && described.fields.map((f) => f.name)).toEqual(['id', 'salary']);
        const ok = await executor.browseObject('db', { object: 'emp' }, ALICE);
        expect(ok.success).toBe(true);
        // the provider is asked for the described fields only
        expect((browses.at(-1) as { fields: string[] }).fields).toEqual(['id', 'salary']);
    });

    it('a real SQLite source: the order of masked values is not shown through browse, and a browse masks the value', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-dx-sort-'));
        try {
            const file = path.join(dir, 'emp.db');
            const db = new Database(file);
            db.exec("CREATE TABLE emp (name TEXT, salary INTEGER); INSERT INTO emp VALUES ('ann', 900), ('bob', 100), ('cy', 500);");
            db.close();
            const { executor } = exec(new SqlDataExplorerProvider({ type: 'sqlite', filename: file }), { dialect: 'sqlite', maskColumns: ['salary'] });
            const sorted = await executor.browseObject('db', { object: 'emp', sort: { field: 'salary', descending: true } }, ALICE);
            expect(sorted).toMatchObject({ success: false, errorCode: 'masked_column' });
            const plain = await executor.browseObject('db', { object: 'emp' }, ALICE);
            expect(plain.success && plain.rows).toEqual([['ann', '***'], ['bob', '***'], ['cy', '***']]);
            // the query path says the same thing
            expect(await executor.executeAsync({ source: 'db', query: 'SELECT name FROM emp ORDER BY salary DESC' }, ALICE)).toMatchObject({ errorCode: 'masked_column' });
            // through the MCP tool
            const tools = new DataExplorerMcpToolProvider(executor['registry'], executor).getTools();
            const browse = tools.find((t) => t.name === 'data_browse')!;
            const answer = await browse.call({ source: 'db', object: 'emp', sort: { field: 'salary' } }, {} as never);
            expect(answer.isError).toBe(true);
            expect(answer.structured).toMatchObject({ errorCode: 'masked_column' });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('shared vectors of this review', () => {
    it.each((vectors as any).canonicalJson as { name: string; input: unknown; expected: string }[])('canonical JSON: $name', ({ input, expected }) => {
        expect(canonicalJson(input)).toBe(expected);
    });

    it.each((vectors as any).redisQuoting as { name: string; input: string; words: string[] }[])('Redis quoting (policy and provider read the same words): $name', ({ input, words }) => {
        expect(redisWords(input)).toEqual(words);
        expect(parseCommandArgs(input)).toEqual(words);
    });

    it('the Redis allow-list, its writes and its refused set are the ones the vectors state, in order', () => {
        const v = (vectors as any).redisCommands;
        expect([...ALLOWED_COMMANDS]).toEqual(v.allowed);
        expect([...REDIS_WRITE]).toEqual(v.writes);
        expect([...REFUSED_COMMANDS].sort()).toEqual([...v.refusedOnEverySource].sort());
    });
});

describe('a statement cut at the row cap does not skip the next ones, on SQLite (finding 6)', () => {
    it('runs the write after a read that was cut and reports both, in one transaction', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-dx-cut-'));
        try {
            const file = path.join(dir, 'cut.db');
            const db = new Database(file);
            db.exec('CREATE TABLE big (n INTEGER); CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (0);');
            const insert = db.prepare('INSERT INTO big VALUES (?)');
            for (let i = 0; i < 50; i++) insert.run(i);
            db.close();
            const registry = new DataExplorerRegistry();
            registry.register(new SqlDataExplorerProvider({ type: 'sqlite', filename: file }), { name: 'lite', description: 'd', language: L.Sql, dialect: 'sqlite', defaultOutputFormat: DataExplorerOutputFormat.Table, readOnly: false, maxRows: 3 });
            const executor = new DataExplorerExecutor(registry);
            const query = 'SELECT n FROM big; UPDATE t SET x = 1';
            const asked = await executor.executeAsync({ source: 'lite', query }, ALICE);
            const result = await executor.executeAsync({ source: 'lite', query, confirmationToken: asked.confirmation!.token }, ALICE);
            expect(result.success).toBe(true);
            expect(result.results!.map((r) => [r.statement, r.rowCount, r.truncated, r.affectedRows])).toEqual([['SELECT n FROM big', 3, true, undefined], ['UPDATE t SET x = 1', 0, false, 1]]);
            const check = new Database(file, { readonly: true });
            expect(check.prepare('SELECT x FROM t').get()).toEqual({ x: 1 });
            check.close();
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('connection errors never carry credentials (unconfirmed item a)', () => {
    const LEAK = 'connect ECONNREFUSED http://elastic:s3cr3t@es.local:9200 (Password=hunter2; token=abc123)';
    const clean = (text: string | null | undefined) => {
        expect(text).toBeTruthy();
        for (const secret of ['s3cr3t', 'hunter2', 'abc123']) expect(text, text ?? '').not.toContain(secret);
    };
    /** A provider whose every operation fails with a driver message that holds credentials. */
    const leaking = (mode: 'throw' | 'answer'): IDataExplorerProvider => {
        const fail = async (): Promise<never> => {
            throw new Error(LEAK);
        };
        return {
            capabilities: { browse: 'page', cancel: 'database' },
            async executeAsync(ctx) {
                if (mode === 'throw') throw new Error(LEAK);
                return { ...okResult(), success: false, error: LEAK, rows: [], rowCount: 0, columns: null, source: ctx.options.name };
            },
            executeBatchAsync: fail,
            listObjectsAsync: async () => ({ items: [{ name: 'users', label: 'users', type: 'table' }], total: 1 }),
            describeObjectAsync: fail,
            browseObjectAsync: fail,
            countObjectAsync: fail,
            explainAsync: fail,
            exportRowsAsync: fail,
            describeAccessAsync: async () => {
                throw new Error(LEAK);
            },
        };
    };

    it.each(['throw', 'answer'] as const)('the executor scrubs a failure a provider %ss, on every operation', async (mode) => {
        const registry = new DataExplorerRegistry();
        registry.register(leaking(mode), { name: 'db', description: 'd', language: L.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table, readOnly: true });
        const executor = new DataExplorerExecutor(registry);
        clean((await executor.executeAsync({ source: 'db', query: 'SELECT 1' }, ALICE)).error);
        clean((await executor.executeAsync({ source: 'db', query: 'SELECT 1; SELECT 2' }, ALICE)).error);
        const asFailure = (r: { success: boolean; error?: string }) => (r.success ? undefined : r.error);
        clean(asFailure(await executor.describeObject('db', 'users', ALICE)));
        clean(asFailure(await executor.browseObject('db', { object: 'users' }, ALICE)));
        clean(asFailure(await executor.countObject('db', 'users', ALICE)));
        clean(asFailure(await executor.explain({ source: 'db', query: 'SELECT 1' }, ALICE)));
        clean(asFailure(await executor.exportRows({ source: 'db', query: 'SELECT 1' }, ALICE, {}, async () => undefined)));
        const access = await executor.describeAccess('db', {}, ALICE);
        clean(asFailure(access) ?? JSON.stringify(access));
    });

    it('the Elasticsearch failure helper masks the node URL of a connection error and an engine reason', () => {
        const refused = engineFailure(Object.assign(new Error(LEAK), { code: 'ECONNREFUSED' })) as Error & { code?: string };
        clean(refused.message);
        expect(refused.code).toBe('ECONNREFUSED');
        const same = new Error('connect ECONNREFUSED 127.0.0.1:9200');
        expect(engineFailure(same)).toBe(same);
        clean((engineFailure({ meta: { statusCode: 401, body: { error: { reason: LEAK } } }, message: LEAK }) as Error).message);
    });
});

describe('reports run through the trusted service and are not capped at 1000 rows (unconfirmed item e)', () => {
    function reportsOver(rows: number, sourceOptions: Partial<DataExplorerProviderOptions> = {}) {
        const seen: { maxRows?: number }[] = [];
        const registry = new DataExplorerRegistry();
        registry.register(
            {
                async executeAsync(ctx) {
                    seen.push({ maxRows: ctx.maxRows });
                    const all = Array.from({ length: rows }, (_, i) => [i]);
                    return okResult(all.slice(0, ctx.maxRows === undefined ? all.length : ctx.maxRows + 1));
                },
            },
            { name: 'db', description: 'd', language: L.Sql, dialect: 'sqlite', defaultOutputFormat: DataExplorerOutputFormat.Table, readOnly: true, ...sourceOptions },
        );
        const executor = new DataExplorerExecutor(registry);
        const service = new DataExplorerService({ registry: () => registry, executor: () => executor });
        const provider = createDataExplorerProvider({ dataExplorer: () => service });
        return { provider, seen, executor };
    }
    const request = (extra: object = {}) => ({ source: 'db', query: 'SELECT n FROM t', parameters: {}, resolved: {}, ...extra }) as never;

    it('the reports provider passes no caller, so the service runs it as trusted: 2500 rows come back whole when nobody set maxRows', async () => {
        const { provider } = reportsOver(2500);
        const result = await provider.execute(request());
        expect(result.rows).toHaveLength(2500);
        expect(result.truncated).toBe(false);
    });

    it('a maxRows of the report, or of the source, still cuts it', async () => {
        const cut = await reportsOver(2500).provider.execute(request({ maxRows: 100 }));
        expect(cut.rows).toHaveLength(100);
        expect(cut.truncated).toBe(true);
        const bySource = await reportsOver(2500, { maxRows: 700 }).provider.execute(request());
        expect(bySource.rows).toHaveLength(700);
    });

    it('the same query through the API (a caller, no maxRows on the source) is capped at 1000', async () => {
        const { executor } = reportsOver(2500);
        const result = await executor.executeAsync({ source: 'db', query: 'SELECT n FROM t' }, ALICE);
        expect(result.rowCount).toBe(1000);
        expect(result.truncated).toBe(true);
    });

    it('the data explorer service is called from one place in plugins/reports, with no caller (source scan)', () => {
        const root = path.join(__dirname, '..', '..', 'plugins', 'reports');
        const callers: string[] = [];
        const walk = (dir: string): void => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                if (['node_modules', 'dist', 'console'].includes(entry.name)) continue;
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) walk(full);
                // a call of the service's execute on a data explorer service (`de.execute(`, `dataExplorer().execute(`, `explorer.execute(`)
                else if (/\.ts$/.test(entry.name) && /\b(de|explorer|dataExplorer\(\)|dataExplorerService)\.execute\(/.test(fs.readFileSync(full, 'utf8'))) callers.push(path.relative(root, full));
            }
        };
        walk(root);
        expect(callers).toEqual(['providers/data-explorer.ts']);
        const source = fs.readFileSync(path.join(root, 'providers', 'data-explorer.ts'), 'utf8');
        expect(source).not.toMatch(/\bcaller:/);
        expect(source.match(/de\.execute\(/g)).toHaveLength(1);
    });
});

describe('exact numeric parameters: the rule, per dialect (coordinator item C)', () => {
    const types = { big: 'integer', dec: 'decimal', free: 'number' };

    it('leaves JSON numbers, other types and untyped strings alone', () => {
        const parameters = { big: 5, dec: 1.5, text: '9007199254740993', other: '12' };
        expect(exactNumericParameters(parameters, { big: 'integer', dec: 'decimal', text: 'text' }, 'postgres')).toEqual(parameters);
        expect(exactNumericParameters(parameters, undefined, 'mysql')).toBe(parameters);
    });

    it('makes a numeric string an ExactNumeric for PostgreSQL, MySQL and SQL Server, a BigInt or the text for SQLite', () => {
        const parameters = { big: '9007199254740993', dec: '0.12345678901234567891', free: ' -1234567890123456789 ' };
        for (const dialect of ['postgres', 'mysql', 'mssql']) {
            const out = exactNumericParameters(parameters, types, dialect);
            expect(out.big).toEqual(new ExactNumeric('9007199254740993', true));
            expect((out.dec as ExactNumeric).text).toBe('0.12345678901234567891');
            expect((out.free as ExactNumeric).text).toBe('-1234567890123456789');
        }
        const lite = exactNumericParameters(parameters, types, 'sqlite');
        expect(lite).toEqual({ big: 9007199254740993n, dec: '0.12345678901234567891', free: -1234567890123456789n });
    });

    it.each([
        ['abc', 'integer', 'is not a valid integer'],
        ['1.5', 'integer', 'is not a valid integer'],
        ['1e5', 'decimal', 'is not a valid number'],
        ['', 'number', 'is not a valid number'],
        ['12abc', 'decimal', 'is not a valid number'],
    ])('refuses %j as %s, naming the parameter', (value, type, reason) => {
        for (const dialect of ['postgres', 'mysql', 'mssql', 'sqlite']) {
            let error: unknown;
            try {
                exactNumericParameters({ amount: value }, { amount: type }, dialect);
            } catch (e) {
                error = e;
            }
            expect(error, dialect).toBeInstanceOf(InvalidParameterError);
            expect((error as Error).message).toContain('@amount');
            expect((error as Error).message).toContain(reason);
        }
    });

    it('refuses a value the database cannot hold, naming the parameter', () => {
        expect(() => exactNumericParameters({ n: '9223372036854775808' }, { n: 'integer' }, 'sqlite')).toThrow(/@n.*64 bits/);
        expect(() => exactNumericParameters({ n: '1'.repeat(39) }, { n: 'decimal' }, 'mssql')).toThrow(/@n.*38 digits/);
        expect(() => exactNumericParameters({ n: '1'.repeat(66) }, { n: 'decimal' }, 'mysql')).toThrow(/@n.*65 digits/);
        // wider than int64 is still fine for PostgreSQL (numeric), MySQL (DECIMAL(65,0)) and SQL Server (decimal(38,0))
        expect(() => exactNumericParameters({ n: '9223372036854775808' }, { n: 'integer' }, 'postgres')).not.toThrow();
        const mysql = bindNamedParameters('SELECT @n', exactNumericParameters({ n: '9223372036854775808' }, { n: 'integer' }, 'mysql'), 'question');
        expect(mysql.sql).toBe('SELECT CAST(? AS DECIMAL(65,0))');
        const mssql = bindNamedParameters('SELECT @n', exactNumericParameters({ n: '9223372036854775808' }, { n: 'integer' }, 'mssql'), 'named');
        expect(mssql.sql).toBe('SELECT CAST(@n AS decimal(38,0))');
    });

    it('the executor applies it for the source dialect and refuses a bad literal with invalid_parameter before anything runs', async () => {
        const seen: unknown[] = [];
        const make = (dialect: string) => {
            const registry = new DataExplorerRegistry();
            registry.register(
                {
                    async executeAsync(ctx) {
                        seen.push(ctx.parameters);
                        return okResult();
                    },
                },
                { name: 'db', description: 'd', language: L.Sql, dialect: dialect as never, defaultOutputFormat: DataExplorerOutputFormat.Table, readOnly: true },
            );
            return new DataExplorerExecutor(registry);
        };
        const ok = await make('postgres').executeAsync({ source: 'db', query: 'SELECT @big', parameters: { big: '9007199254740993' }, parameterTypes: { big: 'integer' } }, ALICE);
        expect(ok.success).toBe(true);
        expect(seen[0]).toEqual({ big: new ExactNumeric('9007199254740993', true) });
        seen.length = 0;
        const bad = await make('mysql').executeAsync({ source: 'db', query: 'SELECT @amount', parameters: { amount: 'twelve' }, parameterTypes: { amount: 'decimal' } }, ALICE);
        expect(bad).toMatchObject({ success: false, errorCode: 'invalid_parameter' });
        expect(bad.error).toContain('@amount');
        expect(seen).toEqual([]);
    });

    it('the route accepts parameterTypes, refuses an unknown type with 400, and passes it to explain and export too', async () => {
        const seen: { parameters: unknown }[] = [];
        const registry = new DataExplorerRegistry();
        registry.register(
            {
                async executeAsync(ctx) {
                    seen.push({ parameters: ctx.parameters });
                    return okResult();
                },
                async explainAsync(ctx) {
                    seen.push({ parameters: ctx.parameters });
                    return { format: 'text', text: 'p', raw: 'p' };
                },
                async exportRowsAsync(ctx, onRows) {
                    seen.push({ parameters: ctx.parameters });
                    await onRows(['n'], [[1]]);
                },
            },
            { name: 'db', description: 'd', language: L.Sql, dialect: 'postgres', defaultOutputFormat: DataExplorerOutputFormat.Table, readOnly: true },
        );
        const server = express();
        server.use(express.json());
        server.use('/api/qcli/data-explorer', createDataExplorerController(registry, new DataExplorerExecutor(registry), {}));
        const base = { source: 'db', query: 'SELECT @n', parameters: { n: '12345678901234567890' }, parameterTypes: { n: 'decimal' } };
        expect((await request(server).post('/api/qcli/data-explorer/execute').send(base)).body.success).toBe(true);
        expect((await request(server).post('/api/qcli/data-explorer/explain').send(base)).status).toBe(200);
        expect((await request(server).post('/api/qcli/data-explorer/export').send({ ...base, format: 'csv' })).status).toBe(200);
        expect(seen).toHaveLength(3);
        for (const entry of seen) expect(entry.parameters).toEqual({ n: new ExactNumeric('12345678901234567890', false) });
        const unknown = await request(server).post('/api/qcli/data-explorer/execute').send({ ...base, parameterTypes: { n: 'money' } });
        expect(unknown.status).toBe(400);
        expect(unknown.body.error).toContain('parameterTypes.n');
        expect((await request(server).post('/api/qcli/data-explorer/explain').send({ ...base, parameterTypes: { n: 'integer' }, parameters: { n: 'x' } })).body.errorCode).toBe('invalid_parameter');
    });

    it('a confirmation token covers the parameter types: another type is another statement', async () => {
        const { executor } = writable();
        const req = { source: 'db', query: 'DELETE FROM t WHERE id = @id', parameters: { id: '9007199254740993' } };
        const asked = await executor.executeAsync({ ...req, parameterTypes: { id: 'integer' } }, ALICE);
        expect((await executor.executeAsync({ ...req, confirmationToken: asked.confirmation!.token }, ALICE)).errorCode).toBe('confirmation_required');
        expect((await executor.executeAsync({ ...req, parameterTypes: { id: 'text' }, confirmationToken: asked.confirmation!.token }, ALICE)).errorCode).toBe('confirmation_required');
    });
});

describe('exact numeric parameters on a real SQLite file (coordinator item C)', () => {
    it('an integer above 2^53 is bound as a 64-bit integer: found by WHERE and returned exact; a decimal stays text (documented limit)', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-dx-exact-'));
        try {
            const file = path.join(dir, 'x.db');
            const db = new Database(file);
            db.exec("CREATE TABLE t (n INTEGER, d TEXT); INSERT INTO t VALUES (9007199254740993, '0.12345678901234567891'), (9007199254740992, 'x');");
            db.close();
            const registry = new DataExplorerRegistry();
            registry.register(new SqlDataExplorerProvider({ type: 'sqlite', filename: file }), { name: 'lite', description: 'd', language: L.Sql, dialect: 'sqlite', defaultOutputFormat: DataExplorerOutputFormat.Table, readOnly: true });
            const executor = new DataExplorerExecutor(registry);
            const found = await executor.executeAsync({ source: 'lite', query: 'SELECT n, d, @big AS echoed FROM t WHERE n = @big AND d = @dec', parameters: { big: '9007199254740993', dec: '0.12345678901234567891' }, parameterTypes: { big: 'integer', dec: 'decimal' } }, ALICE);
            expect(found).toMatchObject({ success: true, rowCount: 1 });
            expect(found.rows).toEqual([['9007199254740993', '0.12345678901234567891', '9007199254740993']]);
            // the neighbour that a double would have confused with it is not matched
            const other = await executor.executeAsync({ source: 'lite', query: 'SELECT n FROM t WHERE n = @big', parameters: { big: '9007199254740992' }, parameterTypes: { big: 'integer' } }, ALICE);
            expect(other.rows).toEqual([["9007199254740992"]]);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('minor findings fixed in the engine and the providers', () => {
    const names = 'abcdefghijklmnopqrstuvwxyz'.split('');
    function listing(options: object) {
        const registry = new DataExplorerRegistry();
        registry.register(
            {
                capabilities: { browse: 'page', browseSort: true, cancel: 'request' },
                async executeAsync() {
                    return okResult();
                },
                async listObjectsAsync(request) {
                    const size = request.size ?? 50;
                    const page = request.page ?? 1;
                    const all = names.map((name) => ({ name, type: 'table' }) as never);
                    return { items: all.slice((page - 1) * size, page * size), total: all.length };
                },
                async describeObjectAsync() {
                    return { fields: [{ name: 'id', type: 'int' }, { name: 'ssn', type: 'text' }], properties: [{ name: 'sql', value: 'CREATE TABLE t (id int, ssn text)' }, { name: 'rows', value: '3' }] };
                },
            },
            { name: 'db', description: 'd', language: L.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table, readOnly: true, ...options },
        );
        return new DataExplorerExecutor(registry);
    }

    it('minor 1: with allowedObjects the total does not count what is hidden on other pages, and every page agrees', async () => {
        const executor = listing({ allowedObjects: names.filter((n) => n !== 'z') });
        const first = await executor.listObjects('db', { size: 10, page: 1 }, ALICE);
        const third = await executor.listObjects('db', { size: 10, page: 3 }, ALICE);
        expect((first as any).total).toBe(25);
        expect((third as any).total).toBe(25);
        expect((third as any).items.map((o: any) => o.name)).toEqual(['u', 'v', 'w', 'x', 'y']);
    });

    it('minor 4: a table definition and a view definition are left out of describe when columns are dropped or masked', async () => {
        const dropped = (await listing({ dropColumns: ['ssn'] }).describeObject('db', 'a', ALICE)) as any;
        expect(dropped.properties.map((p: any) => p.name)).toEqual(['rows']);
        expect(JSON.stringify(dropped)).not.toContain('CREATE TABLE');
        const plain = (await listing({}).describeObject('db', 'a', ALICE)) as any;
        expect(plain.properties.map((p: any) => p.name)).toEqual(['sql', 'rows']);
    });

    it('minor 8: the CSV guard sees through blanks and full-width signs', () => {
        for (const text of ['=1+1', ' =1+1', '\t=1', '\uFF1D1+1', '\uFF0B1', '\uFF20SUM(A1)', '  @x']) expect(guardCsvText(text), text).toBe(`'${text}`);
        for (const text of ['hello', '-12.5', '12', '', ' hello', 'a=b']) expect(guardCsvText(text), text).toBe(text);
    });

    it('minor 13: a stored text that looks like the old bigint marker is only text', () => {
        const parsed = parseJsonKeepingBigIntegers('{"a":"\\u0001bigint:12","b":9007199254740993}', true) as any;
        expect(parsed.a).toBe('\u0001bigint:12');
        expect(parsed.b).toBe(9007199254740993n);
    });
});
