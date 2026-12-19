/** The reports plugin on a protected server: the permission catalog, what each route needs, the data rights of writers and runners. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { ADMIN, FILES, startReports, sampleReport, type Harness } from './reports/reports-test-helpers';
import { protect, runCommand } from './command-test-helpers';

const harnesses: Harness[] = [];
const disposables: Array<() => void> = [];
afterEach(async () => {
    while (disposables.length) disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

const ROLES: Record<string, string[]> = {
    none: ['commands:execute'],
    reader: ['commands:execute', 'reports:read'],
    runner: ['commands:execute', 'reports:read', 'reports:run'],
    writer: ['commands:execute', 'reports:read', 'reports:write', 'data:query'],
    writerSecret: ['commands:execute', 'reports:read', 'reports:write', 'data:query', 'data:secret'],
    writerNoData: ['commands:execute', 'reports:read', 'reports:write'],
    admin: ['commands:execute', 'reports:read', 'reports:write', 'reports:admin', 'data:query'],
    scheduler: ['commands:execute', 'reports:read', 'reports:run', 'reports:schedule'],
    billing: ['commands:execute', 'reports:read', 'reports:run', 'billing.view'],
};
const holders = (...needs: string[]) => Object.keys(ROLES).filter((r) => needs.every((n) => ROLES[r].includes(n)));

async function protectedServer() {
    const h = await startReports('memory', {
        scheduler: true,
        configure: (b) =>
            b
                .addDataSource('app.h', async () => ({ columns: ['a'], rows: [[1]] }))
                .addReport({ id: 'app.secret', title: 'Secret', requiredPermission: 'billing.view', parameters: [], datasets: [{ id: 'd', source: { provider: 'code', source: 'app.h' } }], blocks: [{ id: 't', type: 'table', dataset: 'd' }] }),
    });
    harnesses.push(h);
    const { plugin, tokens } = await protect(h.cli, ROLES);
    disposables.push(() => plugin.dispose());
    const call = (method: 'get' | 'post' | 'put' | 'delete', path: string, token?: string, body?: object) => {
        const r = request(h.cli.app)[method](`${ADMIN}${path}`);
        if (token) r.set('Authorization', `Bearer ${token}`);
        return body ? r.send(body) : r;
    };
    await call('post', '/', tokens.root, sampleReport());
    return { h, tokens, call };
}

describe('reports permissions', () => {
    it('the five permissions are in the catalog, group Reports, with their texts', async () => {
        const h = await startReports('memory');
        harnesses.push(h);
        const entries = h.cli.builder.permissions.all().filter((p: any) => p.group === 'Reports');
        expect(entries.map((p: any) => [p.name, p.surface])).toEqual([['reports:read', 'cli'], ['reports:run', 'cli'], ['reports:write', 'cli'], ['reports:schedule', 'cli'], ['reports:admin', 'cli']]);
        expect(entries.every((p: any) => p.description.length > 10)).toBe(true);
    });

    it('every route refuses a missing session (401) and a role without the right (403)', async () => {
        const { tokens, call } = await protectedServer();
        type Route = [method: 'get' | 'post' | 'put' | 'delete', path: string, body: object | undefined, allowed: string[]];
        const read = holders('reports:read');
        const run = holders('reports:run');
        // writing needs the right to query the source too (the writers without data rights are refused: source_forbidden)
        const write = holders('reports:write', 'data:query');
        const routes: Route[] = [
            ['get', '/', undefined, read],
            ['get', '/categories', undefined, read],
            ['get', '/sales', undefined, read],
            ['get', '/sales/definition', undefined, read],
            ['get', '/sales/runs', undefined, read],
            ['put', '/sales/favorite', undefined, read],
            ['post', '/sales/run', {}, run],
            ['get', '/sales/export?format=json', undefined, run],
            ['post', '/preview', { definition: sampleReport({ id: 'p' }) }, write],
            ['post', '/compile', { provider: 'data-explorer', source: 'main', model: { from: { table: 'orders' }, columns: [{ column: 'id' }] } }, write],
            ['get', '/sources', undefined, holders('reports:write')],
            ['get', '/sources/data-explorer/main/schema', undefined, write],
            ['post', '/', sampleReport({ id: 'created-by-role' }), write],
            ['post', '/import', { definition: sampleReport({ id: 'imported-by-role' }) }, write],
            ['post', '/sales/duplicate', {}, write],
            ['get', '/sales/schedules', undefined, holders('reports:schedule')],
        ];
        for (const [method, path, body, allowed] of routes) {
            expect((await call(method, path, undefined, body)).status, `${method} ${path} without a session`).toBe(401);
            for (const role of Object.keys(tokens).filter((r) => r !== 'root')) {
                const res = await call(method, path, tokens[role], body);
                if (allowed.includes(role)) expect(res.status, `${role} ${method} ${path}`).not.toBe(403);
                else expect(res.status, `${role} ${method} ${path}`).toBe(403);
            }
            expect((await call(method, path, tokens.root, body)).status, `root ${method} ${path}`).not.toBe(403);
        }
    });

    it('a reports:run holder runs and exports without data rights (the plugin reads the source), but cannot write or preview', async () => {
        const { h, tokens, call } = await protectedServer();
        const run = await call('post', '/sales/run', tokens.runner, {});
        expect(run.status).toBe(200);
        expect(run.body.status).toBe('completed');
        // the data explorer was asked as the plugin (no caller), so the runner needs no data:query
        expect(h.explorer.calls[0].caller).toBeUndefined();
        expect((await call('get', '/sales/export?format=csv', tokens.runner)).status).toBe(200);
        expect((await call('post', '/preview', tokens.runner, { definition: sampleReport({ id: 'x' }) })).status).toBe(403);
        expect(h.audit.find((a) => a.event === 'reports.export')).toMatchObject({ username: 'runner' });
    });

    it('writing, previewing and compiling need the right to query the source (403 source_forbidden), handler datasets need reports:admin', async () => {
        const { tokens, call } = await protectedServer();
        const onSecret = sampleReport({ id: 'on-secret', datasets: [{ id: 'daily', source: { provider: 'data-explorer', source: 'secret', query: 'select 1' } }], blocks: [] });
        const onMain = sampleReport({ id: 'on-main' });
        for (const [route, secretBody, mainBody] of [['/', onSecret, onMain], ['/preview', { definition: onSecret }, { definition: onMain }], ['/import', { definition: onSecret }, { definition: onMain }]] as const) {
            const refused = await call('post', route, tokens.writer, secretBody);
            expect([refused.status, refused.body.code, refused.body.source], route).toEqual([403, 'source_forbidden', 'secret']);
            expect((await call('post', route, tokens.writerNoData, mainBody)).body.code, route).toBe('source_forbidden');
        }
        expect((await call('post', '/', tokens.writerSecret, onSecret)).status).toBe(201);
        expect((await call('post', '/compile', tokens.writer, { provider: 'data-explorer', source: 'secret', model: { from: { table: 'orders' }, columns: [{ column: 'id' }] } })).body.code).toBe('source_forbidden');
        expect((await call('get', '/sources', tokens.writer)).body.map((s: any) => [s.provider, s.id])).toEqual([['data-explorer', 'main'], ['data-explorer', 'cache']]);
        expect((await call('get', '/sources/data-explorer/secret/schema', tokens.writer)).body.code).toBe('source_forbidden');
        expect((await call('get', '/sources', tokens.writerSecret)).body.map((s: any) => [s.provider, s.id])).toEqual([['data-explorer', 'main'], ['data-explorer', 'secret'], ['data-explorer', 'cache']]);
        expect((await call('get', '/sources?provider=code', tokens.admin)).body.map((s: any) => [s.provider, s.id])).toEqual([['code', 'app.h']]);
        expect((await call('get', '/sources?provider=code', tokens.writer)).body).toEqual([]);

        const handler = sampleReport({ id: 'by-handler', datasets: [{ id: 'd', source: { provider: 'code', source: 'app.h' } }], blocks: [] });
        expect((await call('post', '/', tokens.writer, handler)).body.code).toBe('source_forbidden');
        expect((await call('post', '/', tokens.admin, handler)).status).toBe(201);
    });

    it('a report with requiredPermission is hidden from, and refused to, those without it', async () => {
        const { tokens, call } = await protectedServer();
        expect((await call('get', '/', tokens.runner)).body.items.map((i: any) => i.id)).toEqual(['sales']);
        expect((await call('get', '/', tokens.billing)).body.items.map((i: any) => i.id)).toEqual(['sales', 'app.secret']);
        expect((await call('get', '/app.secret', tokens.runner)).status).toBe(403);
        expect((await call('post', '/app.secret/run', tokens.runner, {})).status).toBe(403);
        expect((await call('get', '/app.secret/export?format=json', tokens.runner)).status).toBe(403);
        expect((await call('post', '/app.secret/run', tokens.billing, {})).status).toBe(200);
        expect((await call('get', '/categories', tokens.runner)).status).toBe(200);
    });

    it('the signed file link works without a session on a protected server; the API behind it does not', async () => {
        const { h, tokens, call } = await protectedServer();
        await call('get', '/sales/export?format=html', tokens.runner);
        const runId = (await call('get', '/sales/runs', tokens.reader)).body.items[0].id;
        const link = (await call('post', `/sales/runs/${runId}/link`, tokens.runner, { format: 'html' })).body;
        expect((await request(h.cli.app).get(new URL(link.url).pathname)).status).toBe(200);
        expect((await request(h.cli.app).get(`${ADMIN}/sales`)).status).toBe(401);
        expect((await request(h.cli.app).get(`${FILES}/x.y`)).status).toBe(404);
        // making a link needs reports:run
        expect((await call('post', `/sales/runs/${runId}/link`, tokens.reader, { format: 'html' })).status).toBe(403);
    });

    it('schedules need reports:schedule (and jobs); the terminal commands check the same rights', async () => {
        const { h, tokens, call } = await protectedServer();
        expect((await call('get', '/sales/schedules', tokens.runner)).status).toBe(403);
        expect((await call('get', '/sales/schedules', tokens.scheduler)).body).toEqual([]);
        const list = await runCommand(h.cli, 'reports list', tokens.reader);
        expect(list.plain).toContain('sales');
        expect((await runCommand(h.cli, 'reports run sales', tokens.reader)).status).toBe(403);
        expect((await runCommand(h.cli, 'reports run sales', tokens.runner)).plain).toContain('Sales');
    });
});
