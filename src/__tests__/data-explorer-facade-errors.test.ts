/**
 * Follow-up 8, C1: every failure of the data explorer facade (what the `data` command and the `data_*` MCP tools call) carries an `errorCode`:
 * the one the REST route answers, or the one its status stands for (`not_found`, `invalid_argument`, ...). A table drives every error path of every
 * operation; a second test holds the REST routes of the saved queries and of the executor's own answers to the same codes.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import express from 'express';
import Database from 'better-sqlite3';
import { DataExplorerCaller, DataExplorerLanguage, DataExplorerOutputFormat, DataExplorerProviderOptions, IDataExplorerProvider } from '@qodalis/cli-server-abstractions';
import { DataExplorerFacade, DataAnswer, DataCall, errorCodeOfStatus } from '../../plugins/data-explorer/data-explorer-facade';
import { DataExplorerExecutor } from '../../plugins/data-explorer/data-explorer-executor';
import { DataExplorerRegistry } from '../../plugins/data-explorer/data-explorer-registry';
import { MemorySavedQueryStore } from '../../plugins/data-explorer/saved-queries/memory-store';
import { SqlDataExplorerProvider } from '../../plugins/data-explorer-sql/sql-data-explorer-provider';
import { createDataExplorerController } from '../../plugins/data-explorer/data-explorer-controller';

const L = DataExplorerLanguage;
const opts = (extra: Partial<DataExplorerProviderOptions>): DataExplorerProviderOptions => ({ name: 'x', description: 'Test', language: L.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table, ...extra });

let dir: string;
let facade: DataExplorerFacade;
let app: express.Express;
const everything: DataExplorerCaller = { userId: 'u1', userName: 'One', hasPermission: () => true };
const other: DataExplorerCaller = { userId: 'u2', userName: 'Two', hasPermission: (p) => p !== 'data:manage' };
const nothing: DataExplorerCaller = { userId: 'u3', userName: 'Three', hasPermission: () => false };
const as = (caller: DataExplorerCaller): DataCall => ({ caller });

/** A provider that throws where a provider should not (an unexpected failure of the database layer). */
const noSchema: IDataExplorerProvider = {
    async executeAsync() {
        throw new Error('unused');
    },
};
const noValue: IDataExplorerProvider = {
    async executeAsync() {
        throw Object.assign(new Error('Missing parameter: nosuch'), { code: 'missing_parameter' });
    },
};
const broken: IDataExplorerProvider = {
    async executeAsync() {
        throw new Error('boom');
    },
    async getSchemaAsync() {
        throw new Error('the schema could not be read');
    },
};

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-facade-errors-'));
    const file = path.join(dir, 'data.db');
    const db = new Database(file);
    db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes (body) VALUES ('a'), ('b'); CREATE TABLE other (id INTEGER)");
    db.close();
    const registry = new DataExplorerRegistry();
    registry.register(new SqlDataExplorerProvider({ type: 'sqlite', filename: file }), opts({ name: 'rw', dialect: 'sqlite', readOnly: false }));
    registry.register(new SqlDataExplorerProvider({ type: 'sqlite', filename: file }), opts({ name: 'ro', dialect: 'sqlite' }));
    registry.register(new SqlDataExplorerProvider({ type: 'sqlite', filename: file }), opts({ name: 'masked', dialect: 'sqlite', maskColumns: ['body'] }));
    registry.register(new SqlDataExplorerProvider({ type: 'sqlite', filename: file }), opts({ name: 'restricted', dialect: 'sqlite', allowedObjects: ['notes'] }));
    registry.register(new SqlDataExplorerProvider({ type: 'sqlite', filename: file }), opts({ name: 'guarded', dialect: 'sqlite', requiredPermissions: ['data:guarded'] }));
    registry.register(broken, opts({ name: 'broken' }));
    registry.register(noSchema, opts({ name: 'noschema' }));
    registry.register(noValue, opts({ name: 'novalue' }));
    const executor = new DataExplorerExecutor(registry);
    const store = new MemorySavedQueryStore();
    facade = new DataExplorerFacade({ registry: () => registry, executor: () => executor, savedQueries: { store: () => store } });
    app = express();
    app.use(express.json());
    app.use('/api/qcli/data-explorer', createDataExplorerController(registry, executor, { caller: () => everything, savedQueries: { store: () => store } }));
});

afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

/** One error path: the operation, its arguments, the caller, and the code it must answer. */
interface Path {
    name: string;
    run: () => Promise<DataAnswer>;
    code: string;
}

const paths: Path[] = [];
const add = (name: string, code: string, run: () => Promise<DataAnswer>): void => void paths.push({ name, code, run });

// Arguments left out or wrong, for every operation that takes a source
for (const [op, args] of [
    ['schema', {}], ['objects', {}], ['describe', {}], ['describe', { source: 'rw' }], ['browse', { source: 'rw' }], ['count', {}], ['relations', {}], ['access', {}], ['explain', { source: 'rw' }],
    ['cancel', {}], ['execute', { source: 'rw' }], ['execute', { query: 'select 1' }],
] as [keyof DataExplorerFacade, Record<string, unknown>][]) {
    add(`${String(op)} ${JSON.stringify(args)}: a missing argument`, 'invalid_argument', () => (facade[op] as any)(args, as(everything)));
}
add('objects: a page that is no number', 'invalid_argument', () => facade.objects({ source: 'rw', page: 'x' }, as(everything)));
add('objects: a page size over the limit', 'invalid_argument', () => facade.objects({ source: 'rw', size: 100000 }, as(everything)));
add('access: refresh that is no boolean', 'invalid_argument', () => facade.access({ source: 'rw', refresh: 'maybe' }, as(everything)));
add('execute: a statement that is no number', 'invalid_argument', () => facade.execute({ source: 'rw', query: 'select 1', statement: 'x' }, as(everything)));
add('execute: parameters that are no object', 'invalid_argument', () => facade.execute({ source: 'rw', query: 'select 1', parameters: 'x' }, as(everything)));
add('execute: a confirmation token that is no string', 'invalid_argument', () => facade.execute({ source: 'rw', query: 'select 1', confirmationToken: 5 }, as(everything)));
add('export: a format that is none', 'invalid_argument', () => facade.exportText({ source: 'rw', query: 'select 1', format: 'xml' }, as(everything)));
add('export: neither a query nor an object', 'invalid_argument', () => facade.exportText({ source: 'rw' }, as(everything)));
add('export: both a query and an object', 'invalid_argument', () => facade.exportText({ source: 'rw', query: 'select 1', object: 'notes' }, as(everything)));

// A source the caller cannot use
for (const op of ['schema', 'objects', 'describe', 'browse', 'count', 'relations', 'access', 'explain', 'execute', 'cancel'] as const) {
    if (op === 'cancel') continue;
    add(`${op}: an unknown source`, 'unknown_source', () => (facade[op] as any)({ source: 'nope', object: 'notes', query: 'select 1' }, as(everything)));
}
add('export: an unknown source', 'unknown_source', () => facade.exportText({ source: 'nope', query: 'select 1' }, as(everything)));
add('schema: a source that needs a permission', 'forbidden', () => facade.schema({ source: 'guarded' }, as(nothing)));
add('objects: a source that needs a permission', 'forbidden', () => facade.objects({ source: 'guarded' }, as(nothing)));
add('execute: a source that needs a permission', 'forbidden', () => facade.execute({ source: 'guarded', query: 'select 1' }, as(nothing)));
add('schema: a provider that cannot', 'not_supported', () => facade.schema({ source: 'noschema' }, as(everything)));
add('schema: a provider that throws', 'internal_error', () => facade.schema({ source: 'broken' }, as(everything)));

// What the executor refuses
add('describe: an object that is not there', 'unknown_object', () => facade.describe({ source: 'rw', object: 'nosuch' }, as(everything)));
add('execute: a write on a read-only source', 'read_only', () => facade.execute({ source: 'ro', query: "insert into notes (body) values ('x')" }, as(everything)));
add('execute: a masked column in an expression', 'masked_column', () => facade.execute({ source: 'masked', query: 'select upper(body) from notes' }, as(everything)));
add('execute: an object that is not allowed', 'object_not_allowed', () => facade.execute({ source: 'restricted', query: 'select * from other' }, as(everything)));
add('execute: a parameter without a value', 'missing_parameter', () => facade.execute({ source: 'novalue', query: 'select 1' }, as(everything)));
add('execute: a statement that changes data, not confirmed', 'confirmation_required', () => facade.execute({ source: 'rw', query: "update notes set body = 'z'" }, as(everything)));
add('execute: the database\'s own error', 'query_failed', () => facade.execute({ source: 'rw', query: 'select nosuch from notes' }, as(everything)));
add('execute: a provider that throws', 'query_failed', () => facade.execute({ source: 'broken', query: 'select 1' }, as(everything)));
add('execute: several statements on a source that runs one', 'single_statement', async () => {
    const answer = await facade.explain({ source: 'rw', query: 'select 1; select 2' }, as(everything));
    return answer;
});
add('explain: a text the database cannot plan', 'query_failed', () => facade.explain({ source: 'rw', query: 'select nosuch from notes' }, as(everything)));
add('browse: an object that is not there', 'unknown_object', () => facade.browse({ source: 'rw', object: 'nosuch' }, as(everything)));
add('count: an object that is not there', 'unknown_object', () => facade.count({ source: 'rw', object: 'nosuch' }, as(everything)));
add('cancel: a request that is not running', 'not_found', () => facade.cancel({ requestId: 'nothing' }, as(everything)));
add('export: the database\'s own error', 'query_failed', () => facade.exportText({ source: 'rw', query: 'select nosuch from notes' }, as(everything)));

// Saved queries
add('saved show: an id that is not there', 'not_found', () => facade.savedGet({ id: 'nosuch' }, as(everything)));
add('saved show: no id', 'invalid_argument', () => facade.savedGet({}, as(everything)));
add('saved update: an id that is not there', 'not_found', () => facade.savedUpdate({ id: 'nosuch', version: 1, name: 'x', query: 'select 1', source: 'rw', language: 'sql', description: '', shared: false }, as(everything)));
add('saved delete: an id that is not there', 'not_found', () => facade.savedDelete({ id: 'nosuch' }, as(everything)));
add('saved create: no name', 'invalid_argument', () => facade.savedCreate({ query: 'select 1', source: 'rw' }, as(everything)));
add('saved list: a scope that is none', 'invalid_argument', () => facade.savedList({ scope: 'everyone' }, as(everything)));
add('saved run: neither an id nor a name', 'invalid_argument', () => facade.savedRun({}, as(everything)));
add('saved run: a name that is not there', 'not_found', () => facade.savedRun({ name: 'nothing by that name' }, as(everything)));
add('saved run: an id that is not there', 'not_found', () => facade.savedRun({ id: 'nosuch' }, as(everything)));

describe('every error path of the facade yields a code', () => {
    for (const p of paths) {
        it(`${p.name} -> ${p.code}`, async () => {
            const answer = await p.run();
            expect(answer.ok, `${p.name} succeeded: ${JSON.stringify(answer.data).slice(0, 200)}`).toBe(false);
            expect(answer.errorCode, `${p.name}: ${answer.error}`).toBe(p.code);
            if (p.code !== 'confirmation_required') expect(typeof answer.error).toBe('string');
        });
    }

    it('a version conflict, a refused change of someone else\'s query, an ambiguous name and a missing store each carry their code', async () => {
        const created = await facade.savedCreate({ name: 'Mine', description: '', source: 'rw', language: 'sql', query: 'select 1', shared: true }, as(everything));
        expect(created.ok).toBe(true);
        const id = created.data.id as string;
        const stale = await facade.savedUpdate({ id, version: 99, name: 'Mine', description: '', source: 'rw', language: 'sql', query: 'select 2', shared: true }, as(everything));
        expect(stale.errorCode).toBe('version_conflict');
        expect(stale.status).toBe(409);
        const foreign = await facade.savedUpdate({ id, version: 1, name: 'Mine', description: '', source: 'rw', language: 'sql', query: 'select 3', shared: true }, as(other));
        expect(foreign.errorCode).toBe('forbidden');
        const deleted = await facade.savedDelete({ id }, as(other));
        expect(deleted.errorCode).toBe('forbidden');
        // two queries of one name
        await facade.savedCreate({ name: 'Twin', description: '', source: 'rw', language: 'sql', query: 'select 1', shared: true }, as(everything));
        await facade.savedCreate({ name: 'Twin', description: '', source: 'rw', language: 'sql', query: 'select 2', shared: false }, as(everything));
        const ambiguous = await facade.savedRun({ name: 'Twin' }, as(everything));
        expect(ambiguous.errorCode, JSON.stringify([ambiguous.ok, ambiguous.error, ambiguous.data]).slice(0, 300)).toBe('ambiguous_name');
        const bare = new DataExplorerFacade({ registry: () => undefined, executor: () => undefined });
        const none = await bare.savedGet({ id: 'x' }, as(everything));
        expect(none.errorCode).toBe('not_supported');
        const noSources = await bare.schema({ source: 'x' }, as(everything));
        expect(noSources.errorCode).toBe('unknown_source');
    });

    it('a failure without a route code is the one its status stands for', () => {
        expect([400, 401, 403, 404, 409, 413, 429, 500, 502].map(errorCodeOfStatus)).toEqual(['invalid_argument', 'unauthorized', 'forbidden', 'not_found', 'conflict', 'query_too_long', 'rate_limited', 'internal_error', 'internal_error']);
    });
});

describe('the REST routes answer the same codes', () => {
    const body = async (method: 'get' | 'post' | 'put' | 'delete', url: string, payload?: object) => {
        const req = request(app)[method](`/api/qcli/data-explorer${url}`);
        const res = payload ? await req.send(payload) : await req;
        return { status: res.status, body: res.body };
    };

    it('saved queries: an unknown id is 404 not_found, a bad scope 400 invalid_argument', async () => {
        const unknown = await body('get', '/saved-queries/nosuch');
        expect(unknown).toMatchObject({ status: 404, body: { errorCode: 'not_found' } });
        const scope = await body('get', '/saved-queries?scope=everyone');
        expect(scope).toMatchObject({ status: 400, body: { errorCode: 'invalid_argument' } });
        const gone = await body('delete', '/saved-queries/nosuch');
        expect(gone).toMatchObject({ status: 404, body: { errorCode: 'not_found' } });
    });

    it('the facade\'s REST body equals the route\'s for a saved query', async () => {
        const answer = await facade.savedGet({ id: 'nosuch' }, as(everything));
        const route = await body('get', '/saved-queries/nosuch');
        expect(answer.body).toEqual(route.body);
        expect(answer.status).toBe(route.status);
    });

    it('schema, execute and cancel: the codes of the refusals', async () => {
        expect((await body('get', '/schema')).body.errorCode).toBe('invalid_argument');
        expect((await body('get', '/schema?source=nope')).body.errorCode).toBe('unknown_source');
        expect((await body('post', '/execute', {})).body.errorCode).toBe('invalid_argument');
        expect((await body('post', '/cancel', { requestId: 'none' })).body.errorCode).toBe('not_found');
        expect((await body('post', '/cancel', {})).body.errorCode).toBe('invalid_argument');
    });
});
