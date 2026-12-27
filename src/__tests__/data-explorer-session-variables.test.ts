/**
 * Statements that only assign or declare the statement's own variables (MySQL `SET @x := 2`, T-SQL `DECLARE @x int` and
 * `SET @x = 1`) change no data: a writable source runs them without a confirmation. Every other `SET` still asks, and a
 * variable statement in front of a write does not take the write's confirmation away. Fake provider that records what runs.
 */
import { describe, it, expect } from 'vitest';
import {
    DataExplorerCaller,
    DataExplorerLanguage,
    DataExplorerOutputFormat,
    DataExplorerProviderOptions,
    DataExplorerResult,
    IDataExplorerProvider,
} from '@qodalis/cli-server-abstractions';
import { DataExplorerExecutor } from '../../plugins/data-explorer/data-explorer-executor';
import { DataExplorerRegistry } from '../../plugins/data-explorer/data-explorer-registry';

const L = DataExplorerLanguage;
const ALICE: DataExplorerCaller = { userId: 'alice', userName: 'Alice' };

function okResult(rows: unknown[][]): DataExplorerResult {
    return { success: true, source: 'db', language: L.Sql, defaultOutputFormat: DataExplorerOutputFormat.Table, executionTime: 1, columns: ['n'], rows, rowCount: rows.length, truncated: false, error: null };
}

function writable(dialect: 'mysql' | 'mssql' | 'postgres', extra: Partial<DataExplorerProviderOptions> = {}) {
    const ran: string[] = [];
    const provider: IDataExplorerProvider = {
        capabilities: { browse: 'page', cancel: 'database', multipleResults: true },
        async executeAsync(ctx) {
            ran.push(ctx.query);
            return okResult([[3]]);
        },
        async executeBatchAsync(_ctx, statements) {
            ran.push(...statements.map((t) => `batch:${t}`));
            return statements.map((t) => ({ columns: ['n'], rows: [[3]], rowCount: 1, truncated: false, executionTime: 1, statement: t }));
        },
    };
    const registry = new DataExplorerRegistry();
    registry.register(provider, { name: 'db', description: 'd', language: L.Sql, dialect, defaultOutputFormat: DataExplorerOutputFormat.Table, readOnly: false, ...extra });
    return { executor: new DataExplorerExecutor(registry, {}), ran };
}

describe('session and local variables are no writes', () => {
    it.each([
        ['mysql', 'SET @x := 2; SELECT @x + 1'],
        ['mysql', 'SET @x = 2'],
        ['mysql', 'SET @x := 1, @y := (SELECT COUNT(*) FROM t)'],
        ['mssql', 'DECLARE @x int; SET @x = 1; SELECT @x'],
        ['mssql', 'DECLARE @x int'],
    ] as const)('%s runs %s without a confirmation', async (dialect, query) => {
        const { executor, ran } = writable(dialect);
        const result = await executor.executeAsync({ source: 'db', query }, ALICE);
        expect(result.errorCode).toBeUndefined();
        expect(result.success).toBe(true);
        expect(ran.length).toBeGreaterThan(0);
    });

    it.each([
        'SET @x := 2; DELETE FROM t',
        'SET @x := 2; UPDATE t SET a = 1',
        'SET GLOBAL max_connections = 1',
        'SET @@global.x = 1',
        'SET SESSION sql_log_bin = 0',
        'SET ROLE admin',
        'SET LOCAL statement_timeout = 5',
        'SET IDENTITY_INSERT t ON',
        'SET @x := 2; SET GLOBAL y = 1',
        'SELECT 1; SET GLOBAL y = 1',
        'SET @x = 1, GLOBAL y = 2',
    ])('%s still asks for the token of the whole text', async (query) => {
        const { executor, ran } = writable('mysql');
        const first = await executor.executeAsync({ source: 'db', query }, ALICE);
        expect(first).toMatchObject({ success: false, errorCode: 'confirmation_required' });
        expect(ran.filter((q) => !/count\(/i.test(q))).toEqual([]);
        const second = await executor.executeAsync({ source: 'db', query, confirmationToken: first.confirmation!.token }, ALICE);
        expect(second.success).toBe(true);
        expect(ran.some((q) => q.includes(query) || q.includes(query.split(';')[0]))).toBe(true);
    });

    it('is still refused on a read-only source (the read-only check is unchanged)', async () => {
        const { executor, ran } = writable('mysql', { readOnly: true });
        for (const query of ['SET @x := 2', 'SET @x := 2; SELECT @x + 1', 'DECLARE @x int']) {
            const result = await executor.executeAsync({ source: 'db', query }, ALICE);
            expect(result, query).toMatchObject({ success: false, errorCode: 'read_only' });
        }
        expect(ran).toEqual([]);
    });
});
