/**
 * The `data-explorer` service plugins get from `context.services` (spec: web-cli
 * docs/superpowers/specs/2026-12-19-reports-plugin-design.md, section 15.1): sources with their dialect, the schema and a
 * read-only `execute` through the API's executor; named @parameters on a SQLite source.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { join, resolve } from 'path';
import {
    CliPluginContext,
    DataExplorerAuditEntry,
    DataExplorerLanguage,
    DataExplorerOutputFormat,
    DATA_EXPLORER_SERVICE,
    ICliDataExplorerService,
} from '@qodalis/cli-server-abstractions';
import { DataExplorerExecutor, DataExplorerRegistry, DataExplorerService } from '@qodalis/cli-server-plugin-data-explorer';
import { SqlDataExplorerProvider } from '@qodalis/cli-server-plugin-data-explorer-sql';
import * as dataExplorerEntry from '../../plugins/data-explorer/plugin';
import * as sqlEntry from '../../plugins/data-explorer-sql/plugin';
import { createCliServer, type CliServerResult } from '../create-cli-server';

const ROOT = resolve(__dirname, '..', '..');
const dirs: string[] = [];
const servers: CliServerResult[] = [];
afterEach(() => {
    for (const s of servers.splice(0)) {
        s.eventSocketManager.dispose();
        s.logSocketManager.dispose();
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
    const base = join(ROOT, 'node_modules', '.cache');
    mkdirSync(base, { recursive: true });
    const dir = mkdtempSync(join(base, 'qcli-de-service-'));
    dirs.push(dir);
    return dir;
}

/** A SQLite file with a table `sales` of five rows. */
function seed(dir: string): string {
    const file = join(dir, 'shop.db');
    const db = new Database(file);
    db.exec(`CREATE TABLE sales (id INTEGER PRIMARY KEY, region TEXT, amount REAL, sold_at TEXT);
        INSERT INTO sales (region, amount, sold_at) VALUES ('north', 10, '2026-12-01'), ('north', 20, '2026-12-02'),
          ('south', 30, '2026-12-03'), ('east', 40, '2026-12-04'), ('west', 50, '2026-12-05')`);
    db.close();
    return file;
}

describe('the data-explorer service in the server', () => {
    it('is there for a plugin of default order, before the sources are added, and sees them later with their dialect', async () => {
        const dir = tempDir();
        const file = seed(dir);
        let seenAtLoad: ICliDataExplorerService | undefined;
        let sourcesAtLoad: unknown[] = [];
        const probe = {
            order: 50,
            plugin: { id: 'probe', package: 'probe' },
            createPlugin(context: CliPluginContext) {
                seenAtLoad = context.services.get<ICliDataExplorerService>(DATA_EXPLORER_SERVICE);
                sourcesAtLoad = seenAtLoad?.sources() ?? [];
                return undefined;
            },
        };
        const cli = createCliServer({
            dataDir: dir,
            allowAnonymousAdmin: true,
            configure: (b) => {
                b.addPlugin(sqlEntry, { name: 'shop', type: 'sqlite', filename: file, readOnly: false });
                b.addPlugin(probe);
                b.addPlugin(dataExplorerEntry);
            },
        });
        servers.push(cli);
        await cli.serverPlugins.ready();

        expect(seenAtLoad).toBeDefined();
        expect(sourcesAtLoad).toEqual([]);
        expect(cli.builder.pluginServices.get(DATA_EXPLORER_SERVICE)).toBe(seenAtLoad);

        const service = seenAtLoad!;
        expect(service.sources()).toEqual([
            { name: 'shop', language: 'sql', dialect: 'sqlite', readOnly: true, description: expect.any(String) },
        ]);

        // The API lists the dialect too
        const listed = (await request(cli.app).get('/api/qcli/data-explorer/sources')).body;
        expect(listed).toEqual([expect.objectContaining({ name: 'shop', dialect: 'sqlite' })]);

        // A parameterized query (array expanded, named values), through the same executor as the API
        const result = await service.execute({
            source: 'shop',
            query: 'SELECT region, SUM(amount) AS total FROM sales WHERE region IN (@regions) AND sold_at >= @from GROUP BY region ORDER BY region',
            parameters: { regions: ['north', 'south'], from: '2026-12-02' },
        });
        expect(result.success).toBe(true);
        expect(result.columns).toEqual(['region', 'total']);
        expect(result.rows).toEqual([['north', 20], ['south', 30]]);

        // The schema
        const schema = await service.schema('shop');
        expect(schema.tables.map((t) => t.name)).toEqual(['sales']);
        await expect(service.schema('nope')).rejects.toThrow(/Unknown data source/);
    });

    it('refuses writes even when the source allows them, and an injection attempt stays a value', async () => {
        const dir = tempDir();
        const file = seed(dir);
        const cli = createCliServer({
            dataDir: dir,
            allowAnonymousAdmin: true,
            configure: (b) => {
                b.addPlugin(dataExplorerEntry);
                b.addPlugin(sqlEntry, { name: 'shop', type: 'sqlite', filename: file, readOnly: false });
            },
        });
        servers.push(cli);
        await cli.serverPlugins.ready();
        const service = cli.builder.pluginServices.get<ICliDataExplorerService>(DATA_EXPLORER_SERVICE)!;

        const write = await service.execute({ source: 'shop', query: "INSERT INTO sales (region, amount) VALUES ('x', 1)" });
        expect(write.success).toBe(false);
        expect(write.errorCode).toBe('read_only');
        const check = new Database(file, { readonly: true });
        expect(check.prepare('SELECT COUNT(*) AS n FROM sales').get()).toEqual({ n: 5 });

        const attack = await service.execute({ source: 'shop', query: 'SELECT COUNT(*) AS n FROM sales WHERE region = @r', parameters: { r: "'; DROP TABLE sales; --" } });
        expect(attack.success).toBe(true);
        expect(attack.rows).toEqual([[0]]);
        expect(check.prepare('SELECT COUNT(*) AS n FROM sales').get()).toEqual({ n: 5 });
        check.close();

        // The API still writes on that source (the service's read-only is its own)
        const viaApi = await request(cli.app).post('/api/qcli/data-explorer/execute').send({ source: 'shop', query: "INSERT INTO sales (region, amount) VALUES ('x', 1)" });
        expect(viaApi.status).toBe(200);
    });

    it('answers missing_parameter and unknown sources in the result', async () => {
        const dir = tempDir();
        const file = seed(dir);
        const cli = createCliServer({
            dataDir: dir,
            allowAnonymousAdmin: true,
            configure: (b) => b.addPlugin(sqlEntry, { name: 'shop', type: 'sqlite', filename: file }),
        });
        servers.push(cli);
        await cli.serverPlugins.ready();
        const service = cli.builder.pluginServices.get<ICliDataExplorerService>(DATA_EXPLORER_SERVICE)!;
        const missing = await service.execute({ source: 'shop', query: 'SELECT @a, @b', parameters: { a: 1 } });
        expect(missing).toMatchObject({ success: false, errorCode: 'missing_parameter' });
        expect(missing.error).toContain('@b');
        expect(await service.execute({ source: 'nope', query: 'SELECT 1' })).toMatchObject({ success: false, errorCode: 'unknown_source' });
    });

    it('exists on a server with no data explorer source at all', async () => {
        const cli = createCliServer({ dataDir: tempDir(), allowAnonymousAdmin: true });
        servers.push(cli);
        await cli.serverPlugins.ready();
        const service = cli.builder.pluginServices.get<ICliDataExplorerService>(DATA_EXPLORER_SERVICE)!;
        expect(service.sources()).toEqual([]);
        expect(await service.execute({ source: 'x', query: 'SELECT 1' })).toMatchObject({ success: false, errorCode: 'unknown_source' });
        expect(service.canQuery({}, 'x')).toBe(false);
    });
});

describe('DataExplorerService on its own', () => {
    function setup(sourceOptions: Record<string, unknown> = {}) {
        const dir = tempDir();
        const file = seed(dir);
        const registry = new DataExplorerRegistry();
        const options = {
            name: 'shop',
            description: 'Shop',
            language: DataExplorerLanguage.Sql,
            dialect: 'sqlite' as const,
            defaultOutputFormat: DataExplorerOutputFormat.Table,
            readOnly: false,
            ...sourceOptions,
        };
        registry.register(new SqlDataExplorerProvider({ type: 'sqlite', filename: file }), options);
        const audit: DataExplorerAuditEntry[] = [];
        const executor = new DataExplorerExecutor(registry, { audit: () => async (e) => void audit.push(e) });
        const service = new DataExplorerService({ registry: () => registry, executor: () => executor });
        return { service, audit, file, executor };
    }

    it('lowers the row cap with maxRows and never raises it', async () => {
        const { service } = setup({ maxRows: 3 });
        const lower = await service.execute({ source: 'shop', query: 'SELECT id FROM sales ORDER BY id', maxRows: 2 });
        expect(lower.rows).toHaveLength(2);
        expect(lower.truncated).toBe(true);
        const higher = await service.execute({ source: 'shop', query: 'SELECT id FROM sales ORDER BY id', maxRows: 100 });
        expect(higher.rows).toHaveLength(3);
        expect(higher.truncated).toBe(true);
    });

    it('writes the origin and the caller into the audit entry', async () => {
        const { service, audit } = setup();
        await service.execute({ source: 'shop', query: 'SELECT 1', origin: 'reports', caller: { userId: 'u1', userName: 'ann' } });
        await service.execute({ source: 'shop', query: 'DELETE FROM sales', origin: 'reports' });
        expect(audit).toHaveLength(2);
        expect(audit[0]).toMatchObject({ event: 'data_query', userId: 'u1', userName: 'ann', metadata: { source: 'shop', origin: 'reports', success: true } });
        expect(audit[1].metadata).toMatchObject({ origin: 'reports', success: false });
    });

    it('gives up after timeoutMs and when the signal aborts', async () => {
        const registry = new DataExplorerRegistry();
        registry.register(
            { executeAsync: () => new Promise(() => undefined) },
            { name: 'slow', description: '', language: DataExplorerLanguage.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table },
        );
        const executor = new DataExplorerExecutor(registry);
        const service = new DataExplorerService({ registry: () => registry, executor: () => executor });
        const timedOut = await service.execute({ source: 'slow', query: 'SELECT 1', timeoutMs: 30 });
        expect(timedOut).toMatchObject({ success: false });
        expect(timedOut.error).toContain('timed out after 30ms');

        const controller = new AbortController();
        const pending = service.execute({ source: 'slow', query: 'SELECT 1', signal: controller.signal });
        setTimeout(() => controller.abort(), 20);
        expect((await pending).error).toBe('Query cancelled');
        expect((await service.execute({ source: 'slow', query: 'SELECT 1', signal: AbortSignal.abort() })).error).toBe('Query cancelled');
    });

    it('does not rate-limit a service call without a caller; a caller keeps its bucket; anonymous API callers stay limited', async () => {
        const { service, executor } = (() => {
            const r = setup({ rateLimit: { maxQueries: 2, windowSeconds: 60 } });
            return { service: r.service, executor: r.executor };
        })();
        for (let i = 0; i < 6; i++) expect((await service.execute({ source: 'shop', query: 'SELECT 1' })).success).toBe(true);
        const ann = { userId: 'ann', userName: 'ann' };
        expect((await service.execute({ source: 'shop', query: 'SELECT 1', caller: ann })).success).toBe(true);
        expect((await service.execute({ source: 'shop', query: 'SELECT 1', caller: ann })).success).toBe(true);
        expect(await service.execute({ source: 'shop', query: 'SELECT 1', caller: ann })).toMatchObject({ success: false, errorCode: 'rate_limited' });
        // The API path (executor without run options) and no caller: the anonymous bucket, still limited, untouched by the service
        expect((await executor.executeAsync({ source: 'shop', query: 'SELECT 1' })).success).toBe(true);
        expect((await executor.executeAsync({ source: 'shop', query: 'SELECT 1' })).success).toBe(true);
        expect(await executor.executeAsync({ source: 'shop', query: 'SELECT 1' })).toMatchObject({ success: false, errorCode: 'rate_limited' });
    });

    it('canQuery follows the source permissions and data:query', () => {
        const { service } = setup({ requiredPermissions: ['reports:data'] });
        const holder = (...held: string[]) => ({ hasPermission: (p: string) => held.includes(p) });
        expect(service.canQuery(holder('data:query', 'reports:data'), 'shop')).toBe(true);
        expect(service.canQuery(holder('data:query'), 'shop')).toBe(false);
        expect(service.canQuery(holder('reports:data'), 'shop')).toBe(false);
        expect(service.canQuery({}, 'shop')).toBe(true); // an open server checks nothing
        expect(service.canQuery({}, 'missing')).toBe(false);
    });

    it('lists no schema for a source without schema support', async () => {
        const registry = new DataExplorerRegistry();
        registry.register(
            { executeAsync: vi.fn() },
            { name: 'plain', description: '', language: DataExplorerLanguage.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table },
        );
        const service = new DataExplorerService({ registry: () => registry, executor: () => undefined });
        await expect(service.schema('plain')).rejects.toThrow(/no schema support/);
    });
});
