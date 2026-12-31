/** The `reports` terminal commands (output v2) and the MCP tools. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { ADMIN, MCP, startReports, sampleReport, type Harness } from './reports/reports-test-helpers';
import { protect, runCommand } from './command-test-helpers';

const harnesses: Harness[] = [];
const disposables: Array<() => void> = [];
afterEach(async () => {
    while (disposables.length) disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

async function start(options: Parameters<typeof startReports>[1] = {}) {
    const h = await startReports('memory', options);
    harnesses.push(h);
    await request(h.cli.app).post(ADMIN).send(sampleReport());
    await request(h.cli.app).post(ADMIN).send(sampleReport({ id: 'costs', title: 'Costs', category: 'Ops' }));
    return h;
}

describe('reports commands', () => {
    it('list and show', async () => {
        const h = await start();
        const list = await runCommand(h.cli, 'reports list', undefined, { outputVersion: 2 });
        expect(list.status).toBe(200);
        const table = list.body.outputs.find((o: any) => o.type === 'table');
        expect(table.rows.map((r: any[]) => r[0])).toEqual(['costs', 'sales']);
        expect((await runCommand(h.cli, 'reports list --category Ops --json')).text).toContain('"id": "costs"');
        expect((await runCommand(h.cli, 'reports list --q nothing')).plain).toContain('No reports');
        const show = await runCommand(h.cli, 'reports show sales');
        expect(show.plain).toContain('Sales');
        expect(show.plain).toContain('range');
        expect(show.plain).toContain('daily');
        expect((await runCommand(h.cli, 'reports show nope')).exitCode).toBe(1);
    });

    it('run: stats, a chart and the table through output v2; --param (repeated) and --tz reach the engine', async () => {
        const h = await start();
        const res = await runCommand(h.cli, 'reports run sales --param range=2026-12-01..2026-12-08 --param other=1 --tz Europe/Chisinau', undefined, { outputVersion: 2 });
        expect(res.exitCode).toBe(0);
        const types = res.body.outputs.map((o: any) => o.type);
        expect(types).toEqual(expect.arrayContaining(['heading', 'key-value', 'chart', 'table']));
        const stat = res.body.outputs.filter((o: any) => o.type === 'key-value').flatMap((o: any) => o.entries).find((e: any) => e.key === 'Total');
        expect(String(stat.value)).toContain('15');
        const chart = res.body.outputs.find((o: any) => o.type === 'chart');
        expect(chart).toMatchObject({ kind: 'bar', title: 'Trend' });
        // the fake data is outside the range: the axis covers the range and the data
        expect(chart.items.length).toBeGreaterThanOrEqual(7);
        const call = h.explorer.calls[0];
        expect(call.parameters).toEqual({ range_from: '2026-11-30T22:00:00.000Z', range_to: '2026-12-08T22:00:00.000Z' });
        const bad = await runCommand(h.cli, 'reports run sales --param range=nonsense');
        expect(bad.exitCode).toBe(1);
        expect(bad.plain).toMatch(/Range/);
        expect((await runCommand(h.cli, 'reports run sales --param noequals')).plain).toContain('key=value');
    });

    it('export answers a link to the file (the web terminal opens it); runs lists the stored runs', async () => {
        const h = await start({ configure: (b) => void b.publicBaseUrl('https://qd.test') });
        const res = await runCommand(h.cli, 'reports export sales --format csv --dataset daily', undefined, { outputVersion: 2 });
        expect(res.exitCode).toBe(0);
        const link = res.body.outputs.find((o: any) => o.type === 'link');
        expect(link.url).toMatch(/^https:\/\/qd\.test\/api\/qd\/reports\/files\//);
        expect(link.text).toBe('sales-daily-2026-12-19-1030.csv');
        const file = await request(h.cli.app).get(link.url.replace('https://qd.test', ''));
        expect(file.headers['content-disposition']).toContain('sales-daily-2026-12-19-1030.csv');
        const runs = await runCommand(h.cli, 'reports runs sales', undefined, { outputVersion: 2 });
        expect(runs.body.outputs.find((o: any) => o.type === 'table').rows).toHaveLength(1);
        expect((await runCommand(h.cli, 'reports export sales')).plain).toContain('usage');
        expect((await runCommand(h.cli, 'reports export sales --format pdf')).plain).toContain('not available');
    });

    it('schedules and schedule run', async () => {
        const h = await start({ scheduler: true });
        const s = (await request(h.cli.app).post(`${ADMIN}/sales/schedules`).send({ name: 'Daily', cron: '0 9 * * *', formats: ['json'] })).body;
        expect((await runCommand(h.cli, 'reports schedules sales')).plain).toContain('Daily');
        const ran = await runCommand(h.cli, `reports schedule run sales ${s.id}`);
        expect(ran.exitCode).toBe(0);
        expect(ran.plain).toContain('completed');
        expect((await runCommand(h.cli, 'reports schedule run sales nope')).exitCode).toBe(1);
    });
});

describe('reports MCP tools', () => {
    async function mcp() {
        const h = await start({ server: { mcp: true } });
        let id = 1;
        const rpc = (method: string, params?: unknown, token?: string) => {
            const req = request(h.cli.app).post(MCP).set('Content-Type', 'application/json').set('Accept', 'application/json, text/event-stream');
            if (token) req.set('Authorization', `Bearer ${token}`);
            return req.send({ jsonrpc: '2.0', id: id++, method, ...(params !== undefined ? { params } : {}) });
        };
        const own = new Set(h.plugin.mcpProviders[0].getTools().map((t) => t.name));
        const tools = async (token?: string): Promise<any[]> => (await rpc('tools/list', {}, token)).body.result.tools.filter((t: any) => own.has(t.name));
        const call = async (name: string, args: Record<string, unknown> = {}, token?: string) => (await rpc('tools/call', { name, arguments: args }, token)).body.result;
        return { h, tools, call };
    }

    it('lists, gets, runs (rows capped) and exports (a signed link); the reading tools and reports_compile are read-only', async () => {
        const { h, tools, call } = await mcp();
        const list = await tools();
        const readOnly = list.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name).sort();
        expect(readOnly).toEqual(['reports_compile', 'reports_export', 'reports_get', 'reports_list', 'reports_origins', 'reports_providers', 'reports_run', 'reports_run_status', 'reports_schema', 'reports_sources']);
        expect((await call('reports_list', { q: 'cost' })).structuredContent.items.map((i: any) => i.id)).toEqual(['costs']);
        expect((await call('reports_get', { id: 'sales' })).structuredContent).toMatchObject({ id: 'sales', version: 1 });
        expect((await call('reports_get', { id: 'nope' })).isError).toBe(true);
        h.explorer.answer = () => ({ rows: Array.from({ length: 80 }, (_, i) => [`2026-12-14T10:00:00Z`, i]) });
        const run = await call('reports_run', { id: 'sales', params: { range: 'last-7-days' }, timeZone: 'UTC' });
        expect(run.isError).toBe(false);
        expect(run.structuredContent.datasets.daily).toMatchObject({ rowCount: 80, columns: ['day', 'amount'] });
        expect(run.structuredContent.datasets.daily.rows).toHaveLength(50);
        const exported = await call('reports_export', { id: 'sales', format: 'csv', dataset: 'daily' });
        expect(exported.isError).toBe(false);
        const url = exported.structuredContent.url as string;
        expect((await request(h.cli.app).get(new URL(url).pathname)).status).toBe(200);
        expect((await call('reports_export', { id: 'sales', format: 'pdf' })).isError).toBe(true);
    });

    it('tools follow the caller\'s permissions', async () => {
        const { h, tools, call } = await mcp();
        const { plugin, tokens } = await protect(h.cli, { reader: ['commands:execute', 'reports:read'], runner: ['commands:execute', 'reports:read', 'reports:run'] });
        disposables.push(() => plugin.dispose());
        expect((await tools(tokens.reader)).map((t) => t.name).sort()).toEqual(['reports_get', 'reports_list', 'reports_run_status']);
        expect((await tools(tokens.runner)).map((t) => t.name).sort()).toEqual(['reports_export', 'reports_get', 'reports_list', 'reports_run', 'reports_run_status']);
        expect((await call('reports_list', {}, tokens.reader)).isError).toBe(false);
    });
});
