/**
 * The MCP data tools against a real PostgreSQL: `parameterTypes` binds a 64-bit integer above 2^53 and a 20-digit decimal
 * exactly, through the MCP endpoint. Runs only when `DX_IT_POSTGRES` holds a connection string. Creates `it_nfu_numbers`
 * and drops it at the end.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { Client } from 'pg';
import { DataExplorerLanguage, DataExplorerOutputFormat } from '@qodalis/cli-server-abstractions';
import { PostgresDataExplorerProvider } from '../../../plugins/data-explorer-postgres/postgres-data-explorer-provider';
import { createCliServer, CliServerResult } from '../../create-cli-server';

const URL_ = process.env.DX_IT_POSTGRES;
vi.setConfig({ testTimeout: 40_000, hookTimeout: 40_000 });

describe.skipIf(!URL_)('MCP data tools: parameterTypes against a real PostgreSQL', () => {
    let admin: Client;
    let cli: CliServerResult;
    let id = 1;

    beforeAll(async () => {
        admin = new Client({ connectionString: URL_ });
        await admin.connect();
        await admin.query('DROP TABLE IF EXISTS public.it_nfu_numbers');
        await admin.query('CREATE TABLE public.it_nfu_numbers (big bigint, dec numeric(30,2))');
        await admin.query("INSERT INTO public.it_nfu_numbers VALUES (9007199254740992, 12345678901234567890.12), (9007199254740993, 12345678901234567890.13), (9007199254740994, 12345678901234567890.12)");
        cli = createCliServer({
            mcp: true,
            configure: (b) => {
                b.addDataExplorerProvider(new PostgresDataExplorerProvider({ connectionString: URL_! }), {
                    name: 'pg', description: 'pg', language: DataExplorerLanguage.Sql, dialect: 'postgres', defaultOutputFormat: DataExplorerOutputFormat.Json, timeout: 20000, maxRows: 1000,
                });
            },
        });
    });

    afterAll(async () => {
        cli?.eventSocketManager.dispose();
        cli?.logSocketManager.dispose();
        if (admin) {
            await admin.query('DROP TABLE IF EXISTS public.it_nfu_numbers').catch(() => undefined);
            await admin.end();
        }
    });

    const call = async (name: string, args: object): Promise<any> => {
        const res = await request(cli.app)
            .post('/api/qcli/mcp')
            .set('Content-Type', 'application/json')
            .set('Accept', 'application/json, text/event-stream')
            .send(JSON.stringify({ jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name, arguments: args } }))
            .expect(200);
        expect(res.body.result, JSON.stringify(res.body)).toBeDefined();
        return res.body.result;
    };

    const QUERY = 'SELECT big::text AS big, dec::text AS dec FROM public.it_nfu_numbers WHERE big = @big AND dec = @dec';
    const PARAMS = { big: '9007199254740993', dec: '12345678901234567890.13' };
    const TYPES = { big: 'integer', dec: 'decimal' };

    it('data_query matches only the exact row (the neighbours of both values stay out)', async () => {
        const result = await call('data_query', { source: 'pg', query: QUERY, parameters: PARAMS, parameterTypes: TYPES });
        expect(result.isError, JSON.stringify(result)).toBeFalsy();
        expect(result.structuredContent.rows).toEqual([['9007199254740993', '12345678901234567890.13']]);
        const neighbour = await call('data_query', { source: 'pg', query: QUERY, parameters: { big: '9007199254740993', dec: '12345678901234567890.12' }, parameterTypes: TYPES });
        expect(neighbour.structuredContent.rows).toEqual([]);
    });

    it('data_export gives the same exact row, and data_explain accepts the typed parameters', async () => {
        const exported = await call('data_export', { source: 'pg', query: QUERY, parameters: PARAMS, parameterTypes: TYPES, format: 'csv' });
        expect(exported.isError, JSON.stringify(exported)).toBeFalsy();
        expect(JSON.stringify(exported.content)).toContain('9007199254740993');
        expect(JSON.stringify(exported.content)).toContain('12345678901234567890.13');
        const plan = await call('data_explain', { source: 'pg', query: QUERY, parameters: PARAMS, parameterTypes: TYPES });
        expect(plan.isError, JSON.stringify(plan)).toBeFalsy();
    });

    it('refuses a bad literal as invalid_parameter', async () => {
        const result = await call('data_query', { source: 'pg', query: QUERY, parameters: { big: '9007199254740993x', dec: '1' }, parameterTypes: TYPES });
        expect(result.isError).toBe(true);
        expect(result.structuredContent.errorCode).toBe('invalid_parameter');
    });
});
