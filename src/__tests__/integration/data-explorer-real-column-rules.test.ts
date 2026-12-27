/**
 * V1 on a real PostgreSQL: mask and drop rules in every form (`salary`, `it_nv_emp.salary`, `*.salary`, `sal*`) are honoured by
 * browse sort, `fields` and MCP `data_browse` as by the query path. Runs only with `DX_IT_POSTGRES`. Creates `it_nv_emp`, drops it.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Client } from 'pg';
import { DataExplorerLanguage, DataExplorerOutputFormat, DataExplorerProviderOptions } from '@qodalis/cli-server-abstractions';
import { PostgresDataExplorerProvider } from '../../../plugins/data-explorer-postgres/postgres-data-explorer-provider';
import { DataExplorerExecutor } from '../../../plugins/data-explorer/data-explorer-executor';
import { DataExplorerRegistry } from '../../../plugins/data-explorer/data-explorer-registry';
import { DataExplorerMcpToolProvider } from '../../mcp/providers/data-explorer-provider';

const URL_ = process.env.DX_IT_POSTGRES;
vi.setConfig({ testTimeout: 40_000, hookTimeout: 40_000 });
const ALICE = { userId: 'alice', userName: 'Alice' };

describe.skipIf(!URL_)('column rules on a real PostgreSQL (V1)', () => {
    let admin: Client;
    const providers: PostgresDataExplorerProvider[] = [];

    beforeAll(async () => {
        admin = new Client({ connectionString: URL_ });
        await admin.connect();
        await admin.query('DROP TABLE IF EXISTS public.it_nv_emp');
        await admin.query('CREATE TABLE public.it_nv_emp (name text, salary int, ssn text)');
        await admin.query("INSERT INTO public.it_nv_emp VALUES ('ann', 900, 's1'), ('bob', 100, 's2'), ('cy', 500, 's3')");
    });
    afterAll(async () => {
        for (const p of providers) await (p as any).dispose?.();
        await admin?.query('DROP TABLE IF EXISTS public.it_nv_emp').catch(() => undefined);
        await admin?.end();
    });

    const build = (extra: Partial<DataExplorerProviderOptions>) => {
        const provider = new PostgresDataExplorerProvider({ connectionString: URL_! });
        providers.push(provider);
        const registry = new DataExplorerRegistry();
        registry.register(provider, { name: 'pg', description: 'pg', language: DataExplorerLanguage.Sql, dialect: 'postgres', defaultOutputFormat: DataExplorerOutputFormat.Json, timeout: 20000, maxRows: 1000, ...extra });
        const executor = new DataExplorerExecutor(registry);
        return { registry, executor };
    };

    describe.each(['salary', 'it_nv_emp.salary', '*.salary', 'sal*', 'public.it_nv_emp.salary'])('rule %s', (rule) => {
        it('mask: the query path and browse agree: the sort is refused, the values are masked', async () => {
            const { registry, executor } = build({ maskColumns: [rule] });
            const query = await executor.executeAsync({ source: 'pg', query: 'SELECT name FROM public.it_nv_emp ORDER BY salary' }, ALICE);
            expect(query).toMatchObject({ success: false, errorCode: 'masked_column' });
            const sorted = await executor.browseObject('pg', { object: 'it_nv_emp', sort: { field: 'salary' } }, ALICE);
            expect(sorted).toMatchObject({ success: false, errorCode: 'masked_column' });
            const plain = await executor.browseObject('pg', { object: 'it_nv_emp', sort: { field: 'name' } }, ALICE);
            expect(plain.success && plain.rows).toEqual([['ann', '***', 's1'], ['bob', '***', 's2'], ['cy', '***', 's3']]);
            const browse = new DataExplorerMcpToolProvider(registry, executor).getTools().find((t) => t.name === 'data_browse')!;
            const answer = await browse.call({ source: 'pg', object: 'it_nv_emp', sort: { field: 'salary' } }, {} as never);
            expect(answer.isError).toBe(true);
            expect(answer.structured).toMatchObject({ errorCode: 'masked_column' });
        });
        it('drop: the column is neither a field, nor sortable, nor in the rows (REST path and MCP)', async () => {
            const { registry, executor } = build({ dropColumns: [rule] });
            const described = await executor.describeObject('pg', 'it_nv_emp', ALICE);
            expect(described.success && described.fields.map((f) => f.name)).toEqual(['name', 'ssn']);
            const browsed = await executor.browseObject('pg', { object: 'it_nv_emp' }, ALICE);
            expect(browsed.success && browsed.columns).toEqual(['name', 'ssn']);
            expect(browsed.success && browsed.rows.map((r) => (r as unknown[]).length)).toEqual([2, 2, 2]);
            expect(await executor.browseObject('pg', { object: 'it_nv_emp', sort: { field: 'salary' } }, ALICE)).toMatchObject({ success: false });
            const browse = new DataExplorerMcpToolProvider(registry, executor).getTools().find((t) => t.name === 'data_browse')!;
            const answer = await browse.call({ source: 'pg', object: 'it_nv_emp' }, {} as never);
            expect(JSON.stringify(answer)).not.toMatch(/salary|900/);
        });
    });
});
