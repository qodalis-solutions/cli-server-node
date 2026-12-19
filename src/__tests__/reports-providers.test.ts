/**
 * Data providers of the reports plugin: the registry and its API (providers, sources, schema, compile, preview, save, run),
 * custom providers (added in code and shared by a plugin that loads before reports), the dataset checks (`unknown_source`,
 * `builder_unsupported`, `query_unsupported`, `source_forbidden`), the upgrade of definitions saved before providers existed,
 * and the definition order of datasets in runs and exports.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { join, resolve } from 'path';
import type { CliPluginEntry } from '@qodalis/cli-server-abstractions';
import * as reportsEntry from '../../plugins/reports/plugin';
import {
    MemoryReportsStore,
    REPORTS_PROVIDERS_PREFIX,
    ReportError,
    csvExporter,
    runReport,
    unzipStore,
    upgradeDefinition,
    htmlExporter,
    type CompiledQuery,
    type ICliReports,
    type IReportDataProvider,
    type ReportDataRequest,
    type ReportDefinition,
} from '../../plugins/reports/index';
import { buildWorkbook } from '../../plugins/reports-xlsx/index';
import { createCliServer, type CliServerOptions, type CliServerResult } from '../create-cli-server';
import { protect } from './command-test-helpers';
import { ADMIN, STORES, sampleReport, startReports, type Harness } from './reports/reports-test-helpers';

const harnesses: Harness[] = [];
const disposables: Array<() => void> = [];
afterEach(async () => {
    while (disposables.length) disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

/** A provider of the test: `open` takes queries and the builder, `locked` needs `acme:locked`, `plain` takes neither, `slow` waits for its query's milliseconds. */
function acme(calls: ReportDataRequest[] = []): IReportDataProvider {
    return {
        id: 'acme',
        title: 'Acme',
        sources: () => [
            { id: 'open', title: 'Open', language: 'acme', capabilities: { query: true, builder: true, schema: true, parameters: true } },
            { id: 'locked', title: 'Locked', capabilities: { query: true, builder: false, schema: false, parameters: false } },
            { id: 'plain', title: 'Plain', capabilities: { query: false, builder: false, schema: false, parameters: true } },
        ],
        schema: async () => ({ tables: [{ name: 'things', columns: [{ name: 'id', type: 'integer' }] }] }),
        compile: (_source, model, _params, o): CompiledQuery => ({ query: `ACME from ${model.from.table}${o.lenient ? ' (lenient)' : ''}`, language: 'acme', parameters: {} }),
        validate: (ds) => {
            if (ds.source.options && 'bad' in ds.source.options) throw ReportError.of('invalid_definition', 'bad option', { path: 'source.options.bad' });
        },
        canUse: (caller, source) => source !== 'locked' || caller.can('acme:locked'),
        execute: async (request) => {
            calls.push(request);
            const wait = Number(/^wait (\d+)/.exec(request.query ?? '')?.[1] ?? 0);
            if (wait) await new Promise((r) => setTimeout(r, wait));
            return { columns: ['n'], rows: [[request.query ?? request.source]] };
        },
    };
}

const acmeReport = (over: Record<string, unknown> = {}) =>
    sampleReport({ id: 'on-acme', datasets: [{ id: 'd', source: { provider: 'acme', source: 'open', query: 'q1' } }], blocks: [{ id: 't', type: 'table', dataset: 'd' }], ...over });

async function start(options: Parameters<typeof startReports>[1] = {}, kind: (typeof STORES)[number] = 'memory') {
    const calls: ReportDataRequest[] = [];
    const h = await startReports(kind, { ...options, configure: (b, ctx) => { b.addDataProvider(acme(calls)); options.configure?.(b, ctx); } });
    harnesses.push(h);
    const api = (method: 'get' | 'post' | 'put' | 'delete', path: string, body?: object, token?: string) => {
        const r = request(h.cli.app)[method](`${ADMIN}${path}`);
        if (token) r.set('Authorization', `Bearer ${token}`);
        return body ? r.send(body) : r;
    };
    return { h, api, calls };
}

describe('upgradeDefinition', () => {
    const old = (source: unknown) => ({ id: 'r', title: 'R', parameters: [], blocks: [], datasets: [{ id: 'd', source, columns: [{ key: 'a', type: 'string' }] }] });
    const sourceOf = (d: any) => d.datasets[0].source;

    it('turns query, builder and handler sources into provider sources', () => {
        const model = { from: { table: 'orders' }, columns: [{ column: 'id' }] };
        expect(sourceOf(upgradeDefinition(old({ kind: 'query', source: 'main', query: 'select 1' })))).toEqual({ provider: 'data-explorer', source: 'main', query: 'select 1' });
        expect(sourceOf(upgradeDefinition(old({ kind: 'builder', source: 'main', model })))).toEqual({ provider: 'data-explorer', source: 'main', model });
        expect(sourceOf(upgradeDefinition(old({ kind: 'handler', handler: 'app.h' })))).toEqual({ provider: 'code', source: 'app.h' });
    });

    it('leaves the new shape alone, keeps the rest of the definition and does not change its input', () => {
        const current = old({ provider: 'acme', source: 'open', query: 'q' });
        expect(upgradeDefinition(current)).toBe(current);
        const input = old({ kind: 'handler', handler: 'h' });
        const out = upgradeDefinition(input) as any;
        expect(sourceOf(input)).toEqual({ kind: 'handler', handler: 'h' });
        expect(out.datasets[0].columns).toEqual([{ key: 'a', type: 'string' }]);
        expect(upgradeDefinition(undefined)).toBeUndefined();
        expect(upgradeDefinition({ id: 'x' })).toEqual({ id: 'x' });
    });
});

describe('stored definitions of the old shape', () => {
    const oldDefinition = (): ReportDefinition =>
        ({
            id: 'legacy',
            title: 'Legacy',
            origin: 'ui',
            version: 3,
            parameters: [],
            blocks: [],
            datasets: [
                { id: 'q', source: { kind: 'query', source: 'main', query: 'select 1' } },
                { id: 'h', source: { kind: 'handler', handler: 'app.h' } },
            ],
        }) as unknown as ReportDefinition;

    it('the memory store reads them in the provider shape', async () => {
        const store = new MemoryReportsStore();
        await store.saveDefinition(oldDefinition());
        const sources = (d: ReportDefinition) => d.datasets.map((x) => x.source);
        expect(sources((await store.getDefinition('legacy'))!)).toEqual([{ provider: 'data-explorer', source: 'main', query: 'select 1' }, { provider: 'code', source: 'app.h' }]);
        expect(sources((await store.listDefinitions())[0])).toEqual(sources((await store.getDefinition('legacy'))!));
    });

    it.each(STORES)('the %s store of a running plugin serves them upgraded (read, list) and they run', async (kind) => {
        const { h, api } = await start({ configure: (b) => b.addDataSource('app.h', async () => ({ columns: ['a'], rows: [[1]] })) }, kind);
        await h.plugin.store.saveDefinition(oldDefinition());
        const got = (await api('get', '/legacy')).body;
        expect(got.datasets.map((d: any) => d.source)).toEqual([{ provider: 'data-explorer', source: 'main', query: 'select 1' }, { provider: 'code', source: 'app.h' }]);
        expect((await api('get', '/')).body.items.map((i: any) => i.id)).toEqual(['legacy']);
        const run = (await api('post', '/legacy/run', {})).body;
        expect(run.status).toBe('completed');
        expect(run.datasets.h.rows).toEqual([[1]]);
    });

    it('import and save accept the old shape and store the new one', async () => {
        const { api } = await start({ configure: (b) => b.addDataSource('app.h', async () => ({ columns: ['a'], rows: [[1]] })) });
        const imported = await api('post', '/import', { definition: oldDefinition() });
        expect(imported.status).toBe(201);
        expect(imported.body.datasets.map((d: any) => d.source)).toEqual([{ provider: 'data-explorer', source: 'main', query: 'select 1' }, { provider: 'code', source: 'app.h' }]);
        const saved = await api('post', '/', { ...oldDefinition(), id: 'legacy2' });
        expect(saved.status).toBe(201);
        expect(saved.body.datasets[1].source).toEqual({ provider: 'code', source: 'app.h' });
        expect((await api('get', '/legacy2/definition')).body.datasets[0].source.provider).toBe('data-explorer');
    });
});

describe('the provider registry and its API', () => {
    it('lists the built-in and added providers; sources and a schema come with their provider', async () => {
        const { api } = await start();
        expect((await api('get', '/providers')).body).toEqual([{ id: 'data-explorer', title: 'Data explorer' }, { id: 'code', title: 'Code' }, { id: 'acme', title: 'Acme' }]);
        const all = (await api('get', '/sources')).body;
        expect(all.filter((s: any) => s.provider === 'acme').map((s: any) => s.id)).toEqual(['open', 'locked', 'plain']);
        expect(all[0]).toMatchObject({ provider: 'data-explorer', id: 'main', capabilities: { query: true, builder: true, schema: true, parameters: true } });
        expect((await api('get', '/sources?provider=acme')).body[0]).toMatchObject({ provider: 'acme', id: 'open', language: 'acme' });
        expect((await api('get', '/sources?provider=nope')).body).toMatchObject({ code: 'unknown_source' });
        expect((await api('get', '/sources/acme/open/schema')).body.tables[0].name).toBe('things');
        expect((await api('get', '/sources/acme/locked/schema')).body.code).toBe('schema_unsupported');
        expect((await api('get', '/sources/acme/missing/schema')).body.code).toBe('unknown_source');
        expect((await api('get', '/sources/data-explorer/main/schema')).body.tables[0].columns[0]).toMatchObject({ name: 'id' });
    });

    it('the code provider lists its handlers with their declared parameters', async () => {
        const { api } = await start({
            configure: (b) => b.addDataSource('app.h', async () => [[1]], { title: 'App numbers', description: 'Some numbers', params: [{ key: 'country', label: 'Country', type: 'string' }] }),
        });
        const [source] = (await api('get', '/sources?provider=code')).body;
        expect(source).toMatchObject({ provider: 'code', id: 'app.h', title: 'App numbers', description: 'Some numbers', capabilities: { query: false, builder: false, schema: false, parameters: true, params: [{ key: 'country' }] } });
    });

    it('compile goes to the provider; lenient; a provider without compile or a source without the builder refuses', async () => {
        const { api } = await start();
        const model = { from: { table: 'orders' }, columns: [{ column: 'id' }] };
        expect((await api('post', '/compile', { provider: 'acme', source: 'open', model })).body).toEqual({ query: 'ACME from orders (lenient)', language: 'acme', parameters: {} });
        expect((await api('post', '/compile', { provider: 'code', source: 'x', model })).body.code).toBe('unknown_source');
        expect((await api('post', '/compile', { provider: 'nope', source: 'x', model })).body.code).toBe('unknown_source');
    });

    it('a later provider with the same id replaces the earlier one (logged)', async () => {
        const warnings: string[] = [];
        const { h, api } = await start({
            configure: (b) => b.setLogger({ warn: (m) => warnings.push(m) }).addDataProvider({ ...acme(), title: 'Acme 2', sources: () => [{ id: 'only', title: 'Only', capabilities: { query: true, builder: false, schema: false, parameters: false } }] }),
        });
        expect(h.plugin.service.dataProviders().get('acme')!.title).toBe('Acme 2');
        expect((await api('get', '/sources?provider=acme')).body.map((s: any) => s.id)).toEqual(['only']);
        expect(warnings.join('\n')).toMatch(/"acme" is replaced/);
        expect(() => h.plugin.service.addDataProvider({ ...acme(), id: 'Bad Id' })).toThrow(/needs an id/);
    });
});

describe('datasets are checked against their provider on save, preview, import and duplicate', () => {
    it('answers unknown_source for an unknown provider or source', async () => {
        const { api } = await start();
        const withSource = (source: Record<string, unknown>) => acmeReport({ datasets: [{ id: 'd', source }] });
        expect((await api('post', '/', withSource({ provider: 'nope', source: 'x', query: 'q' }))).body).toMatchObject({ code: 'unknown_source' });
        const unknownSource = await api('post', '/', withSource({ provider: 'acme', source: 'missing', query: 'q' }));
        expect([unknownSource.status, unknownSource.body.code]).toEqual([400, 'unknown_source']);
        expect((await api('post', '/preview', { definition: withSource({ provider: 'nope', source: 'x', query: 'q' }) })).body.code).toBe('unknown_source');
        expect((await api('post', '/import', { definition: withSource({ provider: 'acme', source: 'missing', query: 'q' }) })).body.code).toBe('unknown_source');
        expect((await api('post', '/', withSource({ provider: 'code', source: 'not.registered' }))).body.code).toBe('unknown_source');
    });

    it('answers builder_unsupported and query_unsupported from the capabilities', async () => {
        const { api } = await start();
        const model = { from: { table: 'orders' }, columns: [{ column: 'id' }] };
        const withSource = (source: Record<string, unknown>) => acmeReport({ datasets: [{ id: 'd', source }] });
        expect((await api('post', '/', withSource({ provider: 'acme', source: 'locked', model }))).body).toMatchObject({ code: 'builder_unsupported' });
        expect((await api('post', '/', withSource({ provider: 'acme', source: 'plain', query: 'q' }))).body).toMatchObject({ code: 'query_unsupported' });
        expect((await api('post', '/', withSource({ provider: 'data-explorer', source: 'cache', model }))).body).toMatchObject({ code: 'builder_unsupported' });
        expect((await api('post', '/', withSource({ provider: 'acme', source: 'open', model }))).status).toBe(201);
    });

    it('checks the shape: provider id pattern, one of query and model, options an object, and the provider validate hook', async () => {
        const { api } = await start();
        const withSource = (source: Record<string, unknown>) => acmeReport({ datasets: [{ id: 'd', source }] });
        const model = { from: { table: 'orders' }, columns: [{ column: 'id' }] };
        const path = async (source: Record<string, unknown>) => (await api('post', '/', withSource(source))).body;
        expect(await path({ provider: 'Bad Provider', source: 'x', query: 'q' })).toMatchObject({ code: 'invalid_definition', path: 'datasets[0].source.provider' });
        expect(await path({ source: 'x', query: 'q' })).toMatchObject({ code: 'invalid_definition', path: 'datasets[0].source.provider' });
        expect(await path({ provider: 'acme', source: 'open', query: 'q', model })).toMatchObject({ code: 'invalid_definition', path: 'datasets[0].source' });
        expect(await path({ provider: 'acme', source: 'open', query: 'q', options: [] })).toMatchObject({ code: 'invalid_definition', path: 'datasets[0].source.options' });
        expect(await path({ provider: 'acme', source: 'open', query: 'q', options: { bad: 1 } })).toMatchObject({ code: 'invalid_definition', path: 'source.options.bad' });
        expect(await path({ provider: 'data-explorer', source: 'main' })).toMatchObject({ code: 'invalid_definition', path: 'source' });
        expect((await api('post', '/', withSource({ provider: 'acme', source: 'open', query: 'q', options: { fine: 1 } }))).status).toBe(201);
    });

    it('a duplicate of a report whose provider is gone is refused', async () => {
        const { h, api } = await start();
        await api('post', '/', acmeReport());
        (h.plugin.service.dataProviders() as Map<string, IReportDataProvider>).delete('acme');
        expect((await api('post', '/on-acme/duplicate', {})).body.code).toBe('unknown_source');
    });
});

describe('running datasets through a provider', () => {
    it('hands the provider the request: source, query, parameters, resolved values, options, time left, origin', async () => {
        const { api, calls } = await start();
        const def = acmeReport({
            parameters: [{ key: 'range', label: 'Range', type: 'dateRange', default: 'last-7-days' }, { key: 'plan', label: 'Plan', type: 'string' }],
            datasets: [{ id: 'd', source: { provider: 'acme', source: 'open', query: 'q1', options: { fast: true } }, params: { since: 'range.from' } }],
        });
        expect((await api('post', '/', def)).status).toBe(201);
        const run = (await api('post', '/on-acme/run', { params: { plan: 'pro' } })).body;
        expect(run.status).toBe('completed');
        expect(run.datasets.d.rows).toEqual([['q1']]);
        expect(calls[0]).toMatchObject({ source: 'open', query: 'q1', options: { fast: true }, maxRows: 50_000, origin: 'reports', timeZone: 'UTC' });
        expect(calls[0].caller).toBeUndefined();
        expect(calls[0].parameters).toMatchObject({ plan: 'pro', since: expect.any(String), range_from: expect.any(String), range_to: expect.any(String) });
        expect(calls[0].resolved.range).toMatchObject({ from: expect.any(String), to: expect.any(String) });
        expect(calls[0].timeoutMs).toBeGreaterThan(0);
        expect(calls[0].timeoutMs).toBeLessThanOrEqual(60_000);
    });

    it('a provider removed after the save fails only its dataset (unknown_source), not the run', async () => {
        const { h, api } = await start();
        const def = acmeReport({
            datasets: [
                { id: 'gone', source: { provider: 'acme', source: 'open', query: 'q' } },
                { id: 'kept', source: { provider: 'data-explorer', source: 'main', query: 'select 1' } },
            ],
            blocks: [],
        });
        expect((await api('post', '/', def)).status).toBe(201);
        (h.plugin.service.dataProviders() as Map<string, IReportDataProvider>).delete('acme');
        const run = (await api('post', '/on-acme/run', {})).body;
        expect(run.status).toBe('partial');
        expect(run.datasets.gone.error.code).toBe('unknown_source');
        expect(run.datasets.kept.error).toBeUndefined();
    });

    it('a code report on a provider that registers later runs once it is there', async () => {
        const { h } = await start();
        const service = h.plugin.service;
        service.add({ id: 'late.report', title: 'Late', parameters: [], datasets: [{ id: 'd', source: { provider: 'late', source: 's', query: 'x' } }], blocks: [] });
        expect((await service.run('late.report', {})).datasets.d.error?.code).toBe('unknown_source');
        service.addDataProvider({ ...acme(), id: 'late' });
        expect((await service.run('late.report', {})).datasets.d.rows).toEqual([['x']]);
    });
});

describe('source rights (canUse)', () => {
    const ROLES = {
        writer: ['commands:execute', 'reports:read', 'reports:write', 'data:query'],
        writerLocked: ['commands:execute', 'reports:read', 'reports:write', 'data:query', 'acme:locked'],
        runner: ['commands:execute', 'reports:read', 'reports:run'],
    };

    it('a provider that refuses the caller makes save, preview, import, compile, schema and sources answer source_forbidden', async () => {
        const { h, api } = await start();
        const { plugin, tokens } = await protect(h.cli, ROLES);
        disposables.push(() => plugin.dispose());
        const locked = acmeReport({ id: 'on-locked', datasets: [{ id: 'd', source: { provider: 'acme', source: 'locked', query: 'q' } }] });
        for (const [route, body] of [['/', locked], ['/preview', { definition: locked }], ['/import', { definition: locked }]] as const) {
            const refused = await api('post', route, body, tokens.writer);
            expect([refused.status, refused.body.code, refused.body.source], route).toEqual([403, 'source_forbidden', 'locked']);
        }
        // source rights come before id_taken: a refused caller cannot probe ids
        await api('post', '/', locked, tokens.writerLocked);
        expect((await api('post', '/', locked, tokens.writer)).body.code).toBe('source_forbidden');
        expect((await api('post', '/', locked, tokens.writerLocked)).body.code).toBe('id_taken');
        expect((await api('post', '/compile', { provider: 'acme', source: 'locked', model: { from: { table: 't' }, columns: [{ column: 'id' }] } }, tokens.writer)).body.code).toBe('source_forbidden');
        expect((await api('get', '/sources/acme/locked/schema', undefined, tokens.writer)).body.code).toBe('source_forbidden');
        expect((await api('post', '/on-locked/duplicate', {}, tokens.writer)).body.code).toBe('source_forbidden');
        expect((await api('post', '/on-locked/duplicate', {}, tokens.writerLocked)).status).toBe(201);
        // a runner needs no source rights: a run reads with the plugin's access
        expect((await api('post', '/on-locked/run', {}, tokens.runner)).body.status).toBe('completed');
    });
});

describe('a provider shared by a plugin that loads before reports', () => {
    const dirs: string[] = [];
    const servers: CliServerResult[] = [];
    afterEach(() => {
        for (const s of servers.splice(0)) {
            s.eventSocketManager.dispose();
            s.logSocketManager.dispose();
        }
        for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    });

    const startServer = async (configure: (b: any) => void, options: CliServerOptions = {}) => {
        const base = join(resolve(__dirname, '..', '..'), 'node_modules', '.cache');
        mkdirSync(base, { recursive: true });
        const dir = mkdtempSync(join(base, 'qcli-reports-providers-'));
        dirs.push(dir);
        const cli = createCliServer({ dataDir: dir, allowAnonymousAdmin: true, configure, ...options });
        servers.push(cli);
        await cli.serverPlugins.ready();
        return cli;
    };

    it('reports.providers:<id> (a provider, or a function taking the service) is added when reports loads', async () => {
        const direct: CliPluginEntry = { plugin: { id: 'acme-a', package: '@acme/a' }, order: 10, createPlugin: async (context) => { context.services.set(`${REPORTS_PROVIDERS_PREFIX}acme`, acme()); } };
        const viaFunction: CliPluginEntry = {
            plugin: { id: 'acme-b', package: '@acme/b' },
            order: 11,
            createPlugin: async (context) => {
                context.services.set(`${REPORTS_PROVIDERS_PREFIX}acme-fn`, (reports: ICliReports) => {
                    expect(typeof reports.addDataProvider).toBe('function');
                    return { ...acme(), id: 'acme-fn', title: 'Acme fn' };
                });
            },
        };
        const late: CliPluginEntry = {
            plugin: { id: 'acme-late', package: '@acme/late' },
            order: 90,
            createPlugin: async (context) => context.services.get<ICliReports>('reports')!.addDataProvider({ ...acme(), id: 'acme-late', title: 'Acme late' }),
        };
        const cli = await startServer((b) => {
            b.addPlugin(direct);
            b.addPlugin(viaFunction);
            b.addPlugin(reportsEntry);
            b.addPlugin(late);
        });
        expect(cli.serverPlugins.states().map((s) => s.status)).toEqual(['loaded', 'loaded', 'loaded', 'loaded']);
        const V1 = '/api/v1/qcli/reports';
        expect((await request(cli.app).get(`${V1}/providers`)).body.map((p: any) => p.id)).toEqual(['data-explorer', 'code', 'acme', 'acme-fn', 'acme-late']);
        expect((await request(cli.app).get(`${V1}/sources?provider=acme-fn`)).body.map((s: any) => s.id)).toEqual(['open', 'locked', 'plain']);
        expect((await request(cli.app).post(`${V1}`).send(acmeReport({ datasets: [{ id: 'd', source: { provider: 'acme-fn', source: 'open', query: 'hello' } }] }))).status).toBe(201);
        expect((await request(cli.app).post(`${V1}/on-acme/run`).send({})).body.datasets.d.rows).toEqual([['hello']]);
    });

    it('the plugin option dataProviders adds providers too', async () => {
        const cli = await startServer((b) => b.addPlugin(reportsEntry, { dataProviders: [acme()] }));
        expect((await request(cli.app).get('/api/v1/qcli/reports/providers')).body.map((p: any) => p.id)).toContain('acme');
    });
});

describe('datasets follow the definition order, not the order they finish in', () => {
    const def = (): ReportDefinition => ({
        id: 'ordered',
        title: 'Ordered',
        origin: 'code',
        version: 1,
        parameters: [],
        datasets: [
            { id: 'slow', source: { provider: 'acme', source: 'open', query: 'wait 60' } },
            { id: 'fast', source: { provider: 'acme', source: 'open', query: 'fast' } },
            { id: 'mid', source: { provider: 'acme', source: 'open', query: 'wait 20' } },
        ],
        blocks: [],
    });

    const run = async () => {
        const provider = acme();
        return runReport({
            definition: def(),
            timeZone: 'UTC',
            maxRows: 100,
            timeoutMs: 5000,
            executeDataset: async (ds, bound, signal, context) => {
                const r = await provider.execute({ source: ds.source.source, query: ds.source.query, parameters: bound, resolved: context.resolved, maxRows: 100, timeoutMs: 5000, signal, timeZone: 'UTC', services: undefined, origin: 'reports' });
                return r as never;
            },
        });
    };

    it('run.datasets', async () => {
        const r = await run();
        expect(Object.keys(r.datasets)).toEqual(['slow', 'fast', 'mid']);
    });

    it('the CSV zip entries, the XLSX sheets and the HTML failure list', async () => {
        const r = await run();
        expect(unzipStore(await csvExporter.export(r, def(), {})).map((f) => f.name)).toEqual(['slow.csv', 'fast.csv', 'mid.csv']);
        // a run reopened from storage may have its keys in another order: the definition still decides
        const shuffled = { ...r, datasets: { mid: r.datasets.mid, fast: r.datasets.fast, slow: r.datasets.slow } };
        expect(unzipStore(await csvExporter.export(shuffled, def(), {})).map((f) => f.name)).toEqual(['slow.csv', 'fast.csv', 'mid.csv']);
        expect((await buildWorkbook(shuffled, def())).worksheets.map((w) => w.name)).toEqual(['Summary', 'slow', 'fast', 'mid']);
        const failing = { ...shuffled, datasets: { mid: { ...r.datasets.mid, error: { code: 'x', message: 'mid failed' } }, slow: { ...r.datasets.slow, error: { code: 'x', message: 'slow failed' } }, fast: r.datasets.fast } };
        const html = (await htmlExporter.export(failing, def(), {})).toString('utf8');
        expect(html.indexOf('slow failed')).toBeGreaterThan(-1);
        expect(html.indexOf('slow failed')).toBeLessThan(html.indexOf('mid failed'));
    });

    it('through the API run (stored and reopened) too', async () => {
        const { api } = await start();
        await api('post', '/', { ...def(), origin: undefined });
        const body = (await api('post', '/ordered/run', {})).body;
        expect(Object.keys(body.datasets)).toEqual(['slow', 'fast', 'mid']);
        expect(Object.keys((await api('get', `/ordered/runs/${body.id}`)).body.datasets)).toEqual(['slow', 'fast', 'mid']);
    });
});
