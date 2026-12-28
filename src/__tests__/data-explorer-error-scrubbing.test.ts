/**
 * V3 (2026-12-27): no error that leaves the data explorer carries a credential. A provider (and a store, and a caller
 * lookup) that fails with a connection string is driven through EVERY route, the router's error handler and EVERY MCP tool;
 * the routes and tools are enumerated from the router and the tool provider, so a new one without a case fails here.
 */
import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { DataExplorerLanguage, DataExplorerOutputFormat, IDataExplorerProvider } from '@qodalis/cli-server-abstractions';
import { DataExplorerExecutor } from '../../plugins/data-explorer/data-explorer-executor';
import { DataExplorerRegistry } from '../../plugins/data-explorer/data-explorer-registry';
import { createDataExplorerController } from '../../plugins/data-explorer/data-explorer-controller';
import { MemorySavedQueryStore } from '../../plugins/data-explorer/saved-queries/memory-store';
import { DataExplorerMcpToolProvider } from '../mcp/providers/data-explorer-provider';

const LEAK = 'connection failed postgres://admin:hunter2@db.local:5432/x?sslmode=require password=s3cret; token=abc123xyz';
const SECRETS = ['hunter2', 's3cret', 'abc123xyz'];
const fail = async (): Promise<never> => {
    throw new Error(LEAK);
};

const leaking: IDataExplorerProvider = {
    capabilities: { browse: 'page', cancel: 'database' },
    executeAsync: fail,
    executeBatchAsync: fail,
    getSchemaAsync: fail,
    listObjectsAsync: fail,
    describeObjectAsync: fail,
    browseObjectAsync: fail,
    countObjectAsync: fail,
    explainAsync: fail,
    exportRowsAsync: fail,
    listRelationsAsync: fail,
    describeAccessAsync: fail,
};

class LeakingStore extends MemorySavedQueryStore {
    list(): never { throw new Error(LEAK); }
    get(): never { throw new Error(LEAK); }
    create(): never { throw new Error(LEAK); }
    update(): never { throw new Error(LEAK); }
    delete(): never { throw new Error(LEAK); }
    countByOwner(): never { throw new Error(LEAK); }
}

function world(callerThrows = false) {
    const registry = new DataExplorerRegistry();
    registry.register(leaking, { name: 'db', description: 'd', language: DataExplorerLanguage.Sql, dialect: 'postgres', defaultOutputFormat: DataExplorerOutputFormat.Table, readOnly: false });
    const executor = new DataExplorerExecutor(registry);
    const store = new LeakingStore() as any;
    const caller = callerThrows ? () => { throw new Error(LEAK); } : undefined;
    const router = createDataExplorerController(registry, executor, { caller, savedQueries: { store: () => store } });
    const app = express();
    app.use(express.json());
    app.use('/de', router);
    return { app, router, registry, executor, store };
}

/** Every route of the router, as `METHOD path`, saved queries included. */
function routesOf(stack: any[], prefix = ''): string[] {
    const out: string[] = [];
    for (const layer of stack) {
        if (layer.route) for (const m of Object.keys(layer.route.methods)) out.push(`${m.toUpperCase()} ${prefix}${layer.route.path}`);
        else if (layer.name === 'router' && layer.handle?.stack) out.push(...routesOf(layer.handle.stack, prefix + (layer.regexp?.source.includes('saved-queries') ? '/saved-queries' : '')));
    }
    return out;
}

const SQ = { name: 'n', query: 'SELECT 1', source: 'db', shared: false };
const CASES: Record<string, { url: string; body?: object }> = {
    'GET /sources': { url: '/de/sources' },
    'GET /source-types': { url: '/de/source-types' },
    'GET /schema': { url: '/de/schema?source=db' },
    'GET /objects': { url: '/de/objects?source=db' },
    'GET /objects/describe': { url: '/de/objects/describe?source=db&object=users' },
    'GET /relations': { url: '/de/relations?source=db' },
    'GET /access': { url: '/de/access?source=db' },
    'POST /objects/browse': { url: '/de/objects/browse', body: { source: 'db', object: 'users' } },
    'POST /objects/count': { url: '/de/objects/count', body: { source: 'db', object: 'users' } },
    'POST /execute': { url: '/de/execute', body: { source: 'db', query: 'SELECT 1' } },
    'POST /explain': { url: '/de/explain', body: { source: 'db', query: 'SELECT 1' } },
    'POST /cancel': { url: '/de/cancel', body: { requestId: 'nope' } },
    'POST /export': { url: '/de/export', body: { source: 'db', query: 'SELECT 1', format: 'csv' } },
    'GET /saved-queries/': { url: '/de/saved-queries' },
    'POST /saved-queries/': { url: '/de/saved-queries', body: SQ },
    'GET /saved-queries/:id': { url: '/de/saved-queries/abc' },
    'PUT /saved-queries/:id': { url: '/de/saved-queries/abc', body: { ...SQ, version: 1 } },
    'DELETE /saved-queries/:id': { url: '/de/saved-queries/abc' },
};

const noLeak = (text: string, where: string) => {
    for (const secret of SECRETS) expect(text, `${where}: ${text}`).not.toContain(secret);
};

async function send(app: express.Express, key: string) {
    const c = CASES[key];
    const method = key.split(' ')[0].toLowerCase() as 'get' | 'post' | 'put' | 'delete';
    let req = request(app)[method](c.url);
    if (c.body) req = req.send(c.body);
    return req;
}

describe('every route of the data explorer scrubs its errors (V3)', () => {
    it('has a case for every route of the router (a new route needs one)', () => {
        const { router } = world();
        expect(routesOf((router as any).stack).sort()).toEqual(Object.keys(CASES).sort());
    });

    it.each(Object.keys(CASES))('%s: a provider, a store failing with a connection string', async (key) => {
        const { app } = world();
        const res = await send(app, key);
        noLeak(res.text ?? '', key);
        noLeak(JSON.stringify(res.body ?? {}), key);
        noLeak(JSON.stringify(res.headers), key);
    });

    // `/source-types` answers from the installed types and asks nobody who the caller is
    it.each(Object.keys(CASES).filter((key) => key !== 'GET /source-types'))('%s: a caller lookup failing with a connection string (the route and router error handlers)', async (key) => {
        const { app } = world(true);
        const res = await send(app, key);
        noLeak(res.text ?? '', key);
        noLeak(JSON.stringify(res.headers), key);
        expect(res.status).toBeGreaterThanOrEqual(400);
    });
});

describe('every MCP data tool scrubs its errors (V3)', () => {
    const ARGS: Record<string, Record<string, unknown>> = {
        data_sources: {},
        data_schema: { source: 'db' },
        data_query: { source: 'db', query: 'SELECT 1' },
        data_objects: { source: 'db' },
        data_describe: { source: 'db', object: 'users' },
        data_browse: { source: 'db', object: 'users' },
        data_count: { source: 'db', object: 'users' },
        data_explain: { source: 'db', query: 'SELECT 1' },
        data_relations: { source: 'db' },
        data_access: { source: 'db' },
        data_cancel: { requestId: 'nope' },
        data_export: { source: 'db', query: 'SELECT 1' },
        data_saved_list: {},
        data_saved_get: { id: 'abc' },
        data_saved_create: { name: 'n', query: 'SELECT 1', source: 'db' },
        data_saved_update: { id: 'abc', version: 1, name: 'n', query: 'SELECT 1', source: 'db' },
        data_saved_delete: { id: 'abc' },
        data_saved_run: { id: 'abc' },
    };
    const tools = () => {
        const { registry, executor, store } = world();
        return new DataExplorerMcpToolProvider(registry, executor, undefined, { store: () => store } as never).getTools();
    };

    it('has a case for every tool (a new tool needs one)', () => {
        expect(tools().map((t) => t.name).sort()).toEqual(Object.keys(ARGS).sort());
    });

    it.each(Object.keys(ARGS))('%s', async (name) => {
        const tool = tools().find((t) => t.name === name)!;
        const answer = await tool.call(ARGS[name], {} as never);
        noLeak(JSON.stringify(answer), name);
        noLeak(answer.text ?? '', name);
    });
});
