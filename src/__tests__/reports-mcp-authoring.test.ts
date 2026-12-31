/** The MCP tools that build reports: providers, sources, schema (read) and create, update, delete, preview, compile, schedules (write, hidden in read-only mode). */
import { validList } from '../../plugins/reports/service';
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { ADMIN, MCP, startReports, sampleReport, type Harness } from './reports/reports-test-helpers';
import { protect } from './command-test-helpers';

const harnesses: Harness[] = [];
const disposables: Array<() => void> = [];
afterEach(async () => {
    while (disposables.length) disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

async function mcp(options: Parameters<typeof startReports>[1] = {}) {
    const h = await startReports('memory', { server: { mcp: true }, ...options });
    harnesses.push(h);
    let id = 1;
    const rpc = (method: string, params?: unknown, token?: string) => {
        const req = request(h.cli.app).post(MCP).set('Content-Type', 'application/json').set('Accept', 'application/json, text/event-stream');
        if (token) req.set('Authorization', `Bearer ${token}`);
        return req.send({ jsonrpc: '2.0', id: id++, method, ...(params !== undefined ? { params } : {}) });
    };
    const own = new Set(h.plugin.mcpProviders[0].getTools().map((t) => t.name));
    const tools = async (token?: string): Promise<any[]> => (await rpc('tools/list', {}, token)).body.result.tools.filter((t: any) => own.has(t.name));
    const call = async (name: string, args: Record<string, unknown> = {}, token?: string) => (await rpc('tools/call', { name, arguments: args }, token)).body.result;
    const callRaw = async (name: string, args: Record<string, unknown> = {}, token?: string) => (await rpc('tools/call', { name, arguments: args }, token)).body;
    return { h, tools, call, callRaw };
}

const definition = (over: Record<string, unknown> = {}) => sampleReport({ id: 'mine', title: 'Mine', ...over });

describe('reports MCP: providers, sources and schemas', () => {
    it('lists providers, sources (all or one provider) and the schema of a source', async () => {
        const { tools, call } = await mcp();
        const names = (await tools()).map((t) => t.name);
        expect(names).toEqual(expect.arrayContaining(['reports_providers', 'reports_sources', 'reports_schema']));
        const providers = await call('reports_providers');
        expect(providers.isError).toBe(false);
        expect(providers.structuredContent.providers.map((p: any) => p.id)).toEqual(expect.arrayContaining(['data-explorer', 'code']));
        const all = await call('reports_sources');
        expect(all.structuredContent.sources.map((s: any) => `${s.provider}/${s.id}`)).toEqual(expect.arrayContaining(['data-explorer/main', 'data-explorer/secret']));
        const one = await call('reports_sources', { provider: 'data-explorer' });
        expect(one.structuredContent.sources.every((s: any) => s.provider === 'data-explorer')).toBe(true);
        expect(one.structuredContent.sources.find((s: any) => s.id === 'main').capabilities).toMatchObject({ query: true, builder: true, schema: true });
        const schema = await call('reports_schema', { provider: 'data-explorer', source: 'main' });
        expect(schema.structuredContent.tables[0]).toMatchObject({ name: 'orders' });
        expect((await call('reports_schema', { provider: 'data-explorer', source: 'nope' })).isError).toBe(true);
        expect((await call('reports_sources', { provider: 'nope' })).isError).toBe(true);
    });
});

describe('reports MCP: building reports', () => {
    it('create, get, update with the version, a stale version, delete', async () => {
        const { h, call } = await mcp();
        const created = await call('reports_create', { definition: definition() });
        expect(created.isError).toBe(false);
        expect(created.structuredContent).toMatchObject({ id: 'mine', origin: 'ui', version: 1 });
        expect((await call('reports_create', { definition: definition() })).structuredContent).toMatchObject({ code: 'id_taken' });
        const got = (await call('reports_get', { id: 'mine' })).structuredContent;
        const updated = await call('reports_update', { id: 'mine', definition: { ...got, title: 'Mine 2' } });
        expect(updated.isError).toBe(false);
        expect(updated.structuredContent).toMatchObject({ title: 'Mine 2', version: 2 });
        const stale = await call('reports_update', { id: 'mine', definition: { ...got, title: 'Stale' } });
        expect(stale.isError).toBe(true);
        expect(stale.structuredContent).toMatchObject({ code: 'stale_version', version: 2 });
        expect((await call('reports_update', { id: 'nope', definition: got })).isError).toBe(true);
        expect(h.audit.map((a) => a.event)).toEqual(expect.arrayContaining(['reports.report.create', 'reports.report.update']));
        const deleted = await call('reports_delete', { id: 'mine' });
        expect(deleted.structuredContent).toEqual({ deleted: 'mine' });
        expect((await call('reports_get', { id: 'mine' })).isError).toBe(true);
        expect((await call('reports_delete', { id: 'mine' })).isError).toBe(true);
    });

    it('a definition error returns the path and the message, so the client can fix it', async () => {
        const { call } = await mcp();
        const bad = await call('reports_create', { definition: definition({ blocks: [{ id: 'b', type: 'table', dataset: 'zzz' }] }) });
        expect(bad.isError).toBe(true);
        expect(bad.content[0].text).toMatch(/^blocks\[0\]\.dataset: /);
        expect(bad.structuredContent).toMatchObject({ code: 'invalid_definition', path: 'blocks[0].dataset' });
        const noTitle = await call('reports_create', { definition: { id: 'x' } });
        expect(noTitle.content[0].text).toMatch(/title/);
        const preview = await call('reports_preview', { definition: definition({ datasets: [{ id: 'd', source: { provider: 'nope', source: 's', query: 'q' } }], blocks: [] }) });
        expect(preview.isError).toBe(true);
        expect(preview.structuredContent.code).toBe('unknown_source');
        // The error names the valid values
        expect(preview.content[0].text).toMatch(/unknown data provider "nope"; providers: .*data-explorer/);
        const schemaOfNothing = await call('reports_schema', { provider: 'demo-sqlite', source: 'users' });
        expect(schemaOfNothing.isError).toBe(true);
        expect(schemaOfNothing.content[0].text).toMatch(/^.*unknown data provider "demo-sqlite"; providers: /);
        const badSource = await call('reports_schema', { provider: 'data-explorer', source: 'nope' });
        expect(badSource.content[0].text).toMatch(/unknown source "nope" of the provider "data-explorer"; sources: .*main/);
    });

    it('preview runs an unsaved definition (rows capped), compile shows the builder query', async () => {
        const { h, call } = await mcp();
        h.explorer.answer = () => ({ rows: Array.from({ length: 80 }, (_, i) => ['2026-12-14T10:00:00Z', i]) });
        const preview = await call('reports_preview', { definition: definition(), params: { range: 'last-7-days' }, maxRows: 100 });
        expect(preview.isError).toBe(false);
        expect(preview.structuredContent.status).toBe('completed');
        expect(preview.structuredContent.datasets.daily).toMatchObject({ rowCount: 80, columns: ['day', 'amount'] });
        expect(preview.structuredContent.datasets.daily.rows).toHaveLength(50);
        expect((await request(h.cli.app).get(`${ADMIN}/mine`)).status).toBe(404);
        const model = { from: { table: 'orders' }, columns: [{ column: 'created_at', bucket: 'day', as: 'day' }, { column: 'total', aggregate: 'sum', as: 'revenue' }], limit: 10 };
        const compiled = await call('reports_compile', { provider: 'data-explorer', source: 'main', model });
        expect(compiled.isError).toBe(false);
        expect(compiled.structuredContent).toMatchObject({ language: 'sql' });
        expect(compiled.structuredContent.query).toContain('SUM(');
        const badModel = await call('reports_compile', { provider: 'data-explorer', source: 'main', model: { from: { table: 'nope' }, columns: [{ column: 'x' }] } });
        expect(badModel.isError).toBe(true);
        expect(badModel.structuredContent.code).toBe('unknown_column');
    });

    it('schedules: create, update, delete (and a bad cron has its path)', async () => {
        const { call } = await mcp({ scheduler: true });
        await call('reports_create', { definition: definition() });
        const created = await call('reports_schedule_create', { reportId: 'mine', schedule: { name: 'Daily', cron: '0 9 * * *', formats: ['json'] } });
        expect(created.isError).toBe(false);
        const sid = created.structuredContent.id;
        expect(created.structuredContent).toMatchObject({ name: 'Daily', cron: '0 9 * * *', timeZone: 'UTC', enabled: true });
        const bad = await call('reports_schedule_create', { reportId: 'mine', schedule: { name: 'Bad', cron: 'nope' } });
        expect(bad.isError).toBe(true);
        expect(bad.content[0].text).toMatch(/^cron: /);
        const updated = await call('reports_schedule_update', { reportId: 'mine', scheduleId: sid, schedule: { cron: '0 10 * * *', enabled: false } });
        expect(updated.structuredContent).toMatchObject({ cron: '0 10 * * *', enabled: false, name: 'Daily' });
        expect((await call('reports_schedule_delete', { reportId: 'mine', scheduleId: sid })).structuredContent).toEqual({ deleted: sid });
        expect((await call('reports_schedule_delete', { reportId: 'mine', scheduleId: sid })).isError).toBe(true);
    });

    it('a server without the jobs plugin answers jobs_unavailable', async () => {
        const { call } = await mcp();
        await call('reports_create', { definition: definition() });
        const r = await call('reports_schedule_create', { reportId: 'mine', schedule: { name: 'x', cron: '0 9 * * *' } });
        expect(r.isError).toBe(true);
        expect(r.structuredContent.code).toBe('jobs_unavailable');
    });
});

describe('reports MCP: read-only mode and permissions', () => {
    it('read-only hides every tool that changes data or runs an unsaved definition', async () => {
        const { tools, callRaw } = await mcp({ server: { mcp: { readOnly: true } } });
        const names = (await tools()).map((t) => t.name).sort();
        expect(names).toEqual(['reports_compile', 'reports_export', 'reports_get', 'reports_list', 'reports_origins', 'reports_providers', 'reports_run', 'reports_run_status', 'reports_schema', 'reports_sources']);
        const refused = await callRaw('reports_create', { definition: definition() });
        expect(refused.error ?? refused.result?.isError).toBeTruthy();
    });

    it('the write tools need reports:write (schedules: reports:schedule), the builder reads too', async () => {
        const { h, tools, call, callRaw } = await mcp({ scheduler: true });
        await request(h.cli.app).post(ADMIN).send(sampleReport());
        const { plugin, tokens } = await protect(h.cli, {
            reader: ['commands:execute', 'reports:read'],
            writer: ['commands:execute', 'reports:read', 'reports:write', 'data:query'],
            scheduler: ['commands:execute', 'reports:read', 'reports:schedule'],
        });
        disposables.push(() => plugin.dispose());
        expect((await tools(tokens.reader)).map((t) => t.name).sort()).toEqual(['reports_get', 'reports_list', 'reports_run_status']);
        const writerTools = (await tools(tokens.writer)).map((t) => t.name);
        expect(writerTools).toEqual(expect.arrayContaining(['reports_create', 'reports_update', 'reports_delete', 'reports_preview', 'reports_compile', 'reports_providers', 'reports_sources', 'reports_schema']));
        expect(writerTools).not.toContain('reports_schedule_create');
        expect((await tools(tokens.scheduler)).map((t) => t.name)).toEqual(expect.arrayContaining(['reports_schedule_create', 'reports_schedule_update', 'reports_schedule_delete']));
        expect((await call('reports_create', { definition: definition() }, tokens.writer)).isError).toBe(false);
        // the writer has no right to the data explorer source `secret`
        const secret = await call('reports_create', { definition: definition({ id: 'sec', datasets: [{ id: 'd', source: { provider: 'data-explorer', source: 'secret', query: 'select 1' } }], blocks: [] }) }, tokens.writer);
        expect(secret.isError).toBe(true);
        expect(secret.structuredContent.code).toBe('source_forbidden');
        const denied = await callRaw('reports_create', { definition: definition({ id: 'again' }) }, tokens.reader);
        expect(denied.error ?? denied.result?.isError).toBeTruthy();
    });
});

describe('validList', () => {
    it('sorts, shows at most 20 and marks the rest', () => {
        const many = Array.from({ length: 25 }, (_, i) => `p${String(i).padStart(2, '0')}`);
        expect(validList('providers', ['b', 'a'])).toBe('; providers: a, b');
        expect(validList('providers', many)).toBe(`; providers: ${many.slice(0, 20).join(', ')}, …`);
        expect(validList('sources', [])).toBe('');
    });
});
