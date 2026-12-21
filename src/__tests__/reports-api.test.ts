/** The reports admin API on every store: definitions, runs, exports, downloads, signed links, favorites, sources, preview, compile. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { existsSync } from 'fs';
import { join } from 'path';
import { ADMIN, FILES, STORES, sampleReport, startReports, type Harness } from './reports/reports-test-helpers';

const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});

async function start(kind: (typeof STORES)[number], options: Parameters<typeof startReports>[1] = {}) {
    const h = await startReports(kind, options);
    harnesses.push(h);
    const api = (method: 'get' | 'post' | 'put' | 'delete', path: string, body?: object) => {
        const r = request(h.cli.app)[method](`${ADMIN}${path}`);
        return body ? r.send(body) : r;
    };
    return { h, api };
}

describe.each(STORES)('reports API (%s store)', (kind) => {
    it('creates, lists (paged, filtered), reads, updates with a revision check, duplicates, exports and deletes a UI report', async () => {
        const { h, api } = await start(kind);
        const created = await api('post', '/', sampleReport());
        expect(created.status).toBe(201);
        expect(created.body).toMatchObject({ id: 'sales', origin: 'ui', version: 1, createdAt: '2026-12-19T10:30:00.000Z' });
        expect((await api('post', '/', sampleReport())).body).toMatchObject({ code: 'id_taken' });
        expect((await api('post', '/', sampleReport({ id: 'providers' }))).body).toMatchObject({ code: 'invalid_definition', path: 'id' });
        await api('post', '/', sampleReport({ id: 'costs', title: 'Costs', category: 'Finance' }));
        await api('post', '/', sampleReport({ id: 'users', title: 'Users', category: 'Product' }));

        const list = (await api('get', '/')).body;
        expect(list.total).toBe(3);
        expect(list.items.map((i: any) => i.id)).toEqual(['costs', 'sales', 'users']);
        expect(list.items[0]).toMatchObject({ origin: 'ui', favorite: false, datasets: 1, blocks: 3 });
        expect(list.items[0].datasets).toBe(1);
        expect(Object.keys(list.items[0])).not.toContain('source');
        expect((await api('get', '/?size=2&page=2')).body.items.map((i: any) => i.id)).toEqual(['users']);
        expect((await api('get', '/?category=Product')).body.total).toBe(1);
        expect((await api('get', '/?q=cost')).body.items.map((i: any) => i.id)).toEqual(['costs']);
        expect((await api('get', '/?origin=code')).body.total).toBe(0);
        expect((await api('get', '/categories')).body).toEqual(['Finance', 'Product']);

        const got = (await api('get', '/sales')).body;
        expect(got.datasets[0].source.query).toContain('select day');
        const updated = await api('put', '/sales', { ...got, title: 'Sales 2' });
        expect(updated.body).toMatchObject({ title: 'Sales 2', version: 2 });
        const stale = await api('put', '/sales', { ...got, title: 'Again' });
        expect([stale.status, stale.body.code]).toEqual([409, 'stale_version']);
        expect((await api('put', '/nope', { ...got, id: 'nope' })).status).toBe(404);

        const copy = await api('post', '/sales/duplicate', { title: 'Copy of sales' });
        expect([copy.status, copy.body.id, copy.body.title, copy.body.version]).toEqual([201, 'sales-copy', 'Copy of sales', 1]);
        expect((await api('get', '/sales/definition')).headers['content-disposition']).toContain('sales.json');

        expect((await api('delete', '/costs')).status).toBe(204);
        expect((await api('get', '/costs')).status).toBe(404);
        expect(h.audit.map((a) => a.event)).toEqual(expect.arrayContaining(['reports.report.create', 'reports.report.update', 'reports.report.duplicate', 'reports.report.delete']));
    });

    it('a code report is listed, runnable and read-only; its id cannot be taken; a handler data source feeds it', async () => {
        const { api } = await start(kind, {
            configure: (b) =>
                b
                    .addDataSource('app.stats', async (params) => ({ columns: ['plan', 'n'], rows: [['free', 10], ['pro', 3], [String(params.country ?? 'any'), 1]] }))
                    .addReport({
                        id: 'app.plans',
                        title: 'Plans',
                        parameters: [{ key: 'country', label: 'Country', type: 'string' }],
                        datasets: [{ id: 'plans', source: { provider: 'code', source: 'app.stats' } }],
                        blocks: [{ id: 'by', type: 'chart', dataset: 'plans', chart: { kind: 'donut', x: 'plan', series: [{ column: 'n' }] } }],
                    }),
        });
        const item = (await api('get', '/')).body.items[0];
        expect(item).toMatchObject({ id: 'app.plans', origin: 'code' });
        const run = (await api('post', '/app.plans/run', { params: { country: 'RO' } })).body;
        expect(run.status).toBe('completed');
        expect(run.datasets.plans.rows[2]).toEqual(['RO', 1]);
        expect(run.charts.by).toMatchObject({ kind: 'donut', categories: ['free', 'pro', 'RO'], total: 14 });
        expect((await api('post', '/', sampleReport({ id: 'app.plans' }))).body.code).toBe('id_taken');
        expect((await api('put', '/app.plans', { ...(await api('get', '/app.plans')).body })).body.code).toBe('code_report');
        expect((await api('delete', '/app.plans')).body.code).toBe('code_report');
        // a code report can be duplicated into a UI report (its handler datasets need reports:admin: fine on an open server)
        expect((await api('post', '/app.plans/duplicate', {})).body).toMatchObject({ id: 'app.plans-copy', origin: 'ui' });
    });

    it('imports a definition (id_taken without overwrite) and refuses an invalid one with its path', async () => {
        const { api } = await start(kind);
        const def = sampleReport({ id: 'imported' });
        expect((await api('post', '/import', { definition: def })).status).toBe(201);
        expect((await api('post', '/import', { definition: def })).body.code).toBe('id_taken');
        const over = await api('post', '/import', { definition: { ...def, title: 'Replaced' }, overwrite: true });
        expect(over.body).toMatchObject({ title: 'Replaced', version: 2 });
        const bad = await api('post', '/', sampleReport({ id: 'bad', blocks: [{ id: 'x', type: 'stat', dataset: 'nope', value: 'a' }] }));
        expect([bad.status, bad.body.code, bad.body.path]).toEqual([400, 'invalid_definition', 'blocks[0].dataset']);
        expect((await api('post', '/', sampleReport({ id: 'compile' }))).body.code).toBe('invalid_definition');
    });

    it('runs a report: parameters bound by name, presets resolved, stats, charts, errors; the run is stored without rows', async () => {
        const { h, api } = await start(kind);
        await api('post', '/', sampleReport());
        const res = await api('post', '/sales/run', { params: { range: 'last-7-days' }, timeZone: 'Europe/Chisinau' });
        expect(res.status).toBe(200);
        const run = res.body;
        expect(run).toMatchObject({ reportId: 'sales', status: 'completed', timeZone: 'Europe/Chisinau', trigger: 'manual', reportVersion: 1 });
        expect(run.params.range).toEqual({ from: '2026-12-12T22:00:00.000Z', to: '2026-12-19T22:00:00.000Z' });
        expect(run.stats.total.value).toBe(15);
        expect(run.charts.trend.categories).toHaveLength(7);
        const call = h.explorer.calls[0];
        expect(call).toMatchObject({ source: 'main', origin: 'reports', maxRows: 50000 });
        expect(call.caller).toBeUndefined();
        // only the names the query uses are bound
        expect(Object.keys(call.parameters!).sort()).toEqual(['range_from', 'range_to']);
        expect(call.parameters!.range_from).toBe('2026-12-12T22:00:00.000Z');

        const runs = (await api('get', '/sales/runs')).body;
        expect(runs.total).toBe(1);
        expect(runs.items[0]).toMatchObject({ id: run.id, status: 'completed', stats: { total: { value: 15 } } });
        const stored = (await api('get', `/sales/runs/${run.id}`)).body;
        expect(stored).toMatchObject({ id: run.id, rowsKept: false });
        expect(stored.datasets.daily).toMatchObject({ rowCount: 2, rows: [] });
        expect(stored.charts.trend.categories).toHaveLength(7);
        expect((await api('get', '/sales/runs/nope')).status).toBe(404);

        expect((await api('post', '/sales/run', { params: { range: 'someday' } })).body).toMatchObject({ code: 'invalid_parameter', parameter: 'range' });
        h.explorer.answer = () => ({ success: false, error: 'boom', errorCode: 'read_only' } as never);
        const failed = (await api('post', '/sales/run', {})).body;
        expect(failed.status).toBe('failed');
        expect(failed.datasets.daily.error).toMatchObject({ code: 'read_only' });
    });

    it('a builder dataset is compiled for the source dialect and run with its bound values; compile shows the SQL', async () => {
        const { h, api } = await start(kind);
        const model = { from: { table: 'orders' }, columns: [{ column: 'created_at', bucket: 'day', as: 'day' }, { column: 'total', aggregate: 'sum', as: 'amount' }], where: [{ column: 'created_at', op: 'inRange', value: { param: 'range' } }] };
        await api('post', '/', sampleReport({ id: 'built', datasets: [{ id: 'daily', source: { provider: 'data-explorer', source: 'main', model } }], blocks: [{ id: 'total', type: 'stat', dataset: 'daily', value: 'amount' }] }));
        const run = (await api('post', '/built/run', { params: { range: { from: '2026-12-01', to: '2026-12-08' } } })).body;
        expect(run.status).toBe('completed');
        const call = h.explorer.calls[0];
        expect(call.query).toContain(`date("orders"."created_at") AS "day"`);
        expect(call.query).toContain('"orders"."created_at" >= @p0 AND "orders"."created_at" < @p1');
        expect(call.parameters).toEqual({ p0: '2026-12-01T00:00:00.000Z', p1: '2026-12-08T00:00:00.000Z' });
        const compiled = await api('post', '/compile', { provider: 'data-explorer', source: 'secret', model });
        expect(compiled.status).toBe(200);
        expect(compiled.body.language).toBe('sql');
        // timestamptz column in a postgres source: bucketed in UTC
        expect(compiled.body.query).toContain(`date_trunc('day', "orders"."created_at", 'UTC')`);
        expect(compiled.body.parameters).toEqual({ p0: null, p1: null });
        expect((await api('post', '/compile', { provider: 'data-explorer', source: 'main', model: { ...model, columns: [{ column: 'nope' }] } })).body).toMatchObject({ code: 'unknown_column', column: 'nope' });
        expect((await api('post', '/compile', { provider: 'data-explorer', source: 'cache', model })).body.code).toBe('builder_unsupported');
        expect((await api('post', '/compile', { provider: 'data-explorer', source: 'zzz', model })).body.code).toBe('unknown_source');
    });

    it('lists the sources (with builder support) and a source schema; previews without storing', async () => {
        const { h, api } = await start(kind);
        const sources = (await api('get', '/sources')).body;
        expect(sources.map((s: any) => [s.provider, s.id, s.dialect, s.capabilities.builder])).toEqual([['data-explorer', 'main', 'sqlite', true], ['data-explorer', 'secret', 'postgres', true], ['data-explorer', 'cache', undefined, false]]);
        expect((await api('get', '/providers')).body).toEqual([{ id: 'data-explorer', title: 'Data explorer' }, { id: 'code', title: 'Code' }]);
        expect((await api('get', '/sources/data-explorer/main/schema')).body.tables[0].columns[0]).toMatchObject({ name: 'id' });
        const preview = await api('post', '/preview', { definition: sampleReport({ id: 'draft' }), params: { range: 'today' }, maxRows: 5000 });
        expect(preview.status).toBe(200);
        expect(preview.body.status).toBe('completed');
        expect(h.explorer.calls[0].maxRows).toBe(200);
        expect((await api('get', '/draft')).status).toBe(404);
        expect((await api('get', '/draft/runs')).status).toBe(404);
    });

    it('exports: the file with Content-Disposition (RFC 5987 too); the run is stored with its rows and the file; the stored run exports again', async () => {
        const { h, api } = await start(kind);
        await api('post', '/', sampleReport());
        const params = encodeURIComponent(JSON.stringify({ range: 'last-7-days' }));
        const csv = await api('get', `/sales/export?format=csv&dataset=daily&params=${params}`).buffer(true).parse((res, cb) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => cb(null, Buffer.concat(chunks)));
        });
        expect(csv.status).toBe(200);
        expect(csv.headers['content-type']).toBe('text/csv; charset=utf-8');
        expect(csv.headers['content-disposition']).toBe(`attachment; filename="sales-daily-2026-12-19-1030.csv"; filename*=UTF-8''sales-daily-2026-12-19-1030.csv`);
        expect((csv.body as Buffer).toString('utf8')).toBe('﻿Day,Amount\r\n2026-12-14T10:00:00Z,10\r\n2026-12-15T10:00:00Z,5\r\n');

        const runs = (await api('get', '/sales/runs')).body;
        expect(runs.items[0]).toMatchObject({ trigger: 'export', files: [{ format: 'csv', name: 'sales-daily-2026-12-19-1030.csv' }] });
        const runId = runs.items[0].id;
        expect((await api('get', `/sales/runs/${runId}`)).body.rowsKept).toBe(true);
        expect(existsSync(join(h.dir, 'files', runId, 'sales-daily-2026-12-19-1030.csv'))).toBe(true);

        // another format of the stored run, without running the report again
        const callsBefore = h.explorer.calls.length;
        const html = await api('get', `/sales/runs/${runId}/export?format=html`);
        expect(html.status).toBe(200);
        expect(html.text).toContain('<title>Sales</title>');
        expect(h.explorer.calls.length).toBe(callsBefore);
        // one usable dataset: a single CSV even without dataset=
        const single = await api('get', `/sales/export?format=csv`);
        expect(single.headers['content-type']).toBe('text/csv; charset=utf-8');
        expect((await api('get', '/sales/export?format=pdf')).body).toMatchObject({ code: 'format_unavailable' });
        expect((await api('get', '/sales/export?format=csv&params=%7Bnot-json')).body).toMatchObject({ code: 'invalid_parameter' });
        expect(h.audit.filter((a) => a.event === 'reports.export').length).toBeGreaterThanOrEqual(3);
    });

    it('a run that was not exported has no rows to export (404 not_found); its summary stays', async () => {
        const { api } = await start(kind);
        await api('post', '/', sampleReport());
        const run = (await api('post', '/sales/run', {})).body;
        const res = await api('get', `/sales/runs/${run.id}/export?format=csv`);
        expect([res.status, res.body.code]).toEqual([404, 'not_found']);
    });

    it('signed links: valid without sign-in, tampered 404, expired 410, bounded by the retention', async () => {
        const { h, api } = await start(kind);
        await api('post', '/', sampleReport());
        await api('get', '/sales/export?format=html');
        const runId = (await api('get', '/sales/runs')).body.items[0].id;
        const made = await api('post', `/sales/runs/${runId}/link`, { format: 'html', expiresInHours: 2 });
        expect(made.status).toBe(201);
        expect(new URL(made.body.url).pathname).toMatch(new RegExp(`^${FILES}/[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$`));
        expect(made.body.expiresAt).toBe('2026-12-19T12:30:00.000Z');
        const ok = await request(h.cli.app).get(new URL(made.body.url).pathname);
        expect(ok.status).toBe(200);
        expect(ok.headers['content-disposition']).toContain('attachment');
        expect(ok.text).toContain('<title>Sales</title>');
        const [payload, sig] = made.body.token.split('.');
        const tampered = `${sig[0] === 'A' ? 'B' : 'A'}${sig.slice(1)}`;
        expect((await request(h.cli.app).get(`${FILES}/${payload}.${tampered}`)).status).toBe(404);
        const forged = Buffer.from(`${runId}.csv.9999999999`).toString('base64url');
        expect((await request(h.cli.app).get(`${FILES}/${forged}.${sig}`)).status).toBe(404);
        expect((await request(h.cli.app).get(`${FILES}/garbage`)).status).toBe(404);
        expect((await api('post', `/sales/runs/${runId}/link`, { format: 'html', expiresInHours: 24 * 31 })).body).toMatchObject({ code: 'invalid_parameter', parameter: 'expiresInHours' });
        h.clock.now = new Date('2026-12-19T13:00:00.000Z');
        const expired = await request(h.cli.app).get(new URL(made.body.url).pathname);
        expect([expired.status, expired.body.code]).toEqual([410, 'link_expired']);
        expect(h.audit.some((a) => a.event === 'reports.link.create')).toBe(true);
    });

    it('favorites, per user; retention deletes old runs and their files', async () => {
        const { h, api } = await start(kind);
        await api('post', '/', sampleReport());
        expect((await api('put', '/sales/favorite')).status).toBe(204);
        expect((await api('get', '/?favorite=true')).body.items.map((i: any) => [i.id, i.favorite])).toEqual([['sales', true]]);
        expect((await api('delete', '/sales/favorite')).status).toBe(204);
        expect((await api('get', '/?favorite=true')).body.total).toBe(0);

        await api('get', '/sales/export?format=html');
        await api('post', '/sales/run', {});
        const old = (await api('get', '/sales/runs')).body.items.find((r: any) => r.trigger === 'export');
        expect(existsSync(join(h.dir, 'files', old.id))).toBe(true);
        h.clock.now = new Date('2027-02-01T00:00:00.000Z');
        expect(await h.plugin.service.cleanup()).toBe(2);
        expect((await api('get', '/sales/runs')).body.total).toBe(0);
        expect(existsSync(join(h.dir, 'files', old.id))).toBe(false);
    });

    it('deleting a report removes its runs and files; the capabilities say what is available', async () => {
        const { h, api } = await start(kind);
        await api('post', '/', sampleReport());
        await api('get', '/sales/export?format=json');
        const runId = (await api('get', '/sales/runs')).body.items[0].id;
        await api('delete', '/sales');
        expect(existsSync(join(h.dir, 'files', runId))).toBe(false);
        const caps = (await request(h.cli.app).get('/api/v1/qcli/capabilities')).body;
        expect(caps.reports.formats.map((f: any) => f.format)).toEqual(['csv', 'json', 'html', 'svg']);
        expect(caps.reports).toMatchObject({ schedules: false, delivery: [], builder: true, attachments: false });
        expect((await request(h.cli.app).get('/api/qcli/capabilities')).body.reports.builder).toBe(true);
    });

    it('without the data explorer the builder is unavailable and a dataset on a source is refused when writing', async () => {
        const { h, api } = await start(kind, { noExplorer: true });
        expect((await request(h.cli.app).get('/api/v1/qcli/capabilities')).body.reports.builder).toBe(false);
        expect((await api('post', '/', sampleReport())).body.code).toBe('source_forbidden');
        expect((await api('get', '/sources')).body).toEqual([]);
    });

    it('rows beyond maxRows are cut and the dataset says truncated', async () => {
        const { h, api } = await start(kind, { settings: { maxRows: 3 } });
        await api('post', '/', sampleReport());
        h.explorer.answer = () => ({ rows: Array.from({ length: 5 }, (_, i) => [`2026-12-1${i}T10:00:00Z`, i]) });
        const run = (await api('post', '/sales/run', {})).body;
        expect(run.datasets.daily).toMatchObject({ rowCount: 3, truncated: true });
        expect(h.explorer.calls[0].maxRows).toBe(3);
    });
});
