import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// All mock variables must be created with vi.hoisted() so they are available
// inside the hoisted vi.mock() factory calls.
// ---------------------------------------------------------------------------

const {
    mockPgConnect,
    mockPgQuery,
    mockPgEnd,
    mockMysqlExecute,
    mockMysqlQuery,
    mockMysqlEnd,
    mockMysqlConnection,
    mockMssqlQuery,
    mockMssqlBegin,
    mockMssqlRollback,
    mockMssqlPoolClose,
    mockPool,
    mockRequest,
} = vi.hoisted(() => {
    const mockPgConnect = vi.fn();
    const mockPgQuery = vi.fn();
    const mockPgEnd = vi.fn();

    const mockMysqlExecute = vi.fn();
    const mockMysqlQuery = vi.fn();
    const mockMysqlEnd = vi.fn();
    const mockMysqlConnection = {
        execute: mockMysqlExecute,
        query: mockMysqlQuery,
        end: mockMysqlEnd,
    };
    const mockMssqlBegin = vi.fn();
    const mockMssqlRollback = vi.fn();

    const mockMssqlQuery = vi.fn();
    const mockMssqlPoolClose = vi.fn();
    const mockRequest = {
        query: mockMssqlQuery,
        input: vi.fn().mockReturnThis(),
    };
    const mockPool = {
        request: vi.fn().mockReturnValue(mockRequest),
        close: mockMssqlPoolClose,
    };

    return {
        mockPgConnect,
        mockPgQuery,
        mockPgEnd,
        mockMysqlExecute,
        mockMysqlQuery,
        mockMysqlEnd,
        mockMysqlConnection,
        mockMssqlQuery,
        mockMssqlBegin,
        mockMssqlRollback,
        mockMssqlPoolClose,
        mockPool,
        mockRequest,
    };
});

// ---------------------------------------------------------------------------
// Mock pg
// ---------------------------------------------------------------------------

vi.mock('pg', () => {
    const Client = vi.fn(function (this: any) {
        this.connect = mockPgConnect;
        this.query = mockPgQuery;
        this.end = mockPgEnd;
    });
    class Query {
        constructor(config: object) {
            Object.assign(this, config);
        }
    }
    return { Client, Query };
});

// ---------------------------------------------------------------------------
// Mock mysql2/promise
// ---------------------------------------------------------------------------

vi.mock('mysql2/promise', () => ({
    createConnection: vi.fn().mockResolvedValue(mockMysqlConnection),
}));

// ---------------------------------------------------------------------------
// Mock mssql
// ---------------------------------------------------------------------------

vi.mock('mssql', () => ({
    connect: vi.fn().mockResolvedValue(mockPool),
    // The provider opens a pool of its own per request: a fake pool that is the mock pool
    ConnectionPool: Object.assign(
        vi.fn(function (this: any) {
            Object.assign(this, mockPool, { connect: vi.fn().mockResolvedValue(undefined) });
        }),
        { parseConnectionString: vi.fn().mockReturnValue({}) },
    ),
    NVarChar: 'NVarChar',
    Int: 'Int',
    Transaction: vi.fn(function (this: any) {
        this.begin = mockMssqlBegin;
        this.rollback = mockMssqlRollback;
    }),
    Request: vi.fn(function (this: any) {
        this.query = mockMssqlQuery;
        this.input = mockRequest.input;
    }),
}));

// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------

import { PostgresDataExplorerProvider } from '@qodalis/cli-server-plugin-data-explorer-postgres';
import { MysqlDataExplorerProvider } from '@qodalis/cli-server-plugin-data-explorer-mysql';
import { MssqlDataExplorerProvider } from '@qodalis/cli-server-plugin-data-explorer-mssql';
import type { DataExplorerExecutionContext, DataExplorerProviderOptions } from '@qodalis/cli-server-abstractions';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeContext(query: string, name = 'test-db'): DataExplorerExecutionContext {
    return {
        query,
        options: {
            name,
            language: 'sql',
            defaultOutputFormat: 'table',
            // These tests cover the plain query path; read-only sources are tested below
            readOnly: false,
        },
    } as DataExplorerExecutionContext;
}

function readOnlyContext(query: string): DataExplorerExecutionContext {
    return { query, options: { name: 'test-db', language: 'sql', defaultOutputFormat: 'table' } } as DataExplorerExecutionContext;
}

function makeProviderOptions(name = 'test-db'): DataExplorerProviderOptions {
    return { name } as DataExplorerProviderOptions;
}

// ===========================================================================
// PostgresDataExplorerProvider
// ===========================================================================

describe('PostgresDataExplorerProvider', () => {
    let provider: PostgresDataExplorerProvider;

    beforeEach(() => {
        vi.clearAllMocks();
        provider = new PostgresDataExplorerProvider({
            connectionString: 'postgresql://demo:demo@localhost:5432/demo',
        });
        mockPgConnect.mockResolvedValue(undefined);
        mockPgEnd.mockResolvedValue(undefined);
    });

    // -----------------------------------------------------------------------
    // Instantiation
    // -----------------------------------------------------------------------

    it('should be instantiable', () => {
        expect(provider).toBeDefined();
    });

    // -----------------------------------------------------------------------
    // executeAsync — happy path
    // -----------------------------------------------------------------------

    it('should execute a query and return tabular results', async () => {
        mockPgQuery.mockResolvedValueOnce({
            fields: [{ name: 'id' }, { name: 'name' }],
            rows: [
                { id: 1, name: 'Alice' },
                { id: 2, name: 'Bob' },
            ],
        });

        const result = await provider.executeAsync(makeContext('SELECT id, name FROM users'));

        expect(result.success).toBe(true);
        expect(result.columns).toEqual(['id', 'name']);
        expect(result.rows).toEqual([
            [1, 'Alice'],
            [2, 'Bob'],
        ]);
        expect(result.rowCount).toBe(2);
        expect(result.truncated).toBe(false);
        expect(result.error).toBeNull();
    });

    it('should return empty rows when query returns no records', async () => {
        mockPgQuery.mockResolvedValueOnce({
            fields: [{ name: 'id' }, { name: 'name' }],
            rows: [],
        });

        const result = await provider.executeAsync(makeContext('SELECT * FROM empty_table'));

        expect(result.success).toBe(true);
        expect(result.columns).toEqual(['id', 'name']);
        expect(result.rows).toHaveLength(0);
        expect(result.rowCount).toBe(0);
    });

    // -----------------------------------------------------------------------
    // executeAsync — error handling
    // -----------------------------------------------------------------------

    it('should return error result when connection fails', async () => {
        mockPgConnect.mockRejectedValueOnce(new Error('ECONNREFUSED'));

        const result = await provider.executeAsync(makeContext('SELECT 1'));

        expect(result.success).toBe(false);
        expect(result.error).toBe('ECONNREFUSED');
        expect(result.rows).toEqual([]);
        expect(result.columns).toBeNull();
    });

    it('should return error result when query fails', async () => {
        mockPgQuery.mockRejectedValueOnce(new Error('syntax error near "SELEKT"'));

        const result = await provider.executeAsync(makeContext('SELEKT 1'));

        expect(result.success).toBe(false);
        expect(result.error).toMatch(/syntax error/i);
    });

    it('should call client.end() even when the query throws', async () => {
        mockPgQuery.mockRejectedValueOnce(new Error('query failed'));

        await provider.executeAsync(makeContext('BAD SQL'));

        expect(mockPgEnd).toHaveBeenCalledOnce();
    });

    // -----------------------------------------------------------------------
    // executeAsync — metadata
    // -----------------------------------------------------------------------

    it('should populate source, language, defaultOutputFormat on success', async () => {
        mockPgQuery.mockResolvedValueOnce({ fields: [{ name: 'val' }], rows: [{ val: 42 }] });

        const result = await provider.executeAsync(makeContext('SELECT 42 AS val', 'pg-db'));

        expect(result.source).toBe('pg-db');
        expect(result.language).toBe('sql');
        expect(result.defaultOutputFormat).toBe('table');
        expect(typeof result.executionTime).toBe('number');
    });

    // -----------------------------------------------------------------------
    // getSchemaAsync
    // -----------------------------------------------------------------------

    it('should return tables with columns and primary key info (one catalog query)', async () => {
        mockPgQuery.mockResolvedValueOnce({
            rows: [
                { schema_name: 'public', table_name: 'users', kind: 'r', column_name: 'id', data_type: 'integer', nullable: false, is_primary: true },
                { schema_name: 'public', table_name: 'users', kind: 'r', column_name: 'name', data_type: 'character varying(120)', nullable: true, is_primary: false },
                { schema_name: 'public', table_name: 'user_view', kind: 'v', column_name: 'id', data_type: 'integer', nullable: false, is_primary: false },
            ],
        });

        const schema = await provider.getSchemaAsync(makeProviderOptions('pg-db'));

        expect(mockPgQuery).toHaveBeenCalledTimes(1);
        expect(schema.source).toBe('pg-db');
        expect(schema.tables).toHaveLength(2);

        const usersTable = schema.tables.find((t) => t.name === 'users')!;
        expect(usersTable.type).toBe('table');
        expect(usersTable.namespace).toBe('public');

        const idCol = usersTable.columns.find((c) => c.name === 'id')!;
        expect(idCol.primaryKey).toBe(true);
        expect(idCol.nullable).toBe(false);

        const nameCol = usersTable.columns.find((c) => c.name === 'name')!;
        expect(nameCol.primaryKey).toBe(false);
        expect(nameCol.nullable).toBe(true);

        const viewTable = schema.tables.find((t) => t.name === 'user_view')!;
        expect(viewTable.type).toBe('view');
    });
});

// ===========================================================================
// MysqlDataExplorerProvider
// ===========================================================================

describe('MysqlDataExplorerProvider', () => {
    let provider: MysqlDataExplorerProvider;

    beforeEach(() => {
        vi.clearAllMocks();
        provider = new MysqlDataExplorerProvider({
            connectionString: 'mysql://root:demo@localhost:3306/demo',
        });
        mockMysqlEnd.mockResolvedValue(undefined);
    });

    // -----------------------------------------------------------------------
    // Instantiation
    // -----------------------------------------------------------------------

    it('should be instantiable', () => {
        expect(provider).toBeDefined();
    });

    // -----------------------------------------------------------------------
    // executeAsync — happy path
    // -----------------------------------------------------------------------

    it('should execute a query and return tabular results', async () => {
        mockMysqlExecute.mockResolvedValueOnce([
            [{ id: 1, email: 'a@b.com' }, { id: 2, email: 'c@d.com' }],
            [{ name: 'id' }, { name: 'email' }] as any,
        ]);

        const result = await provider.executeAsync(makeContext('SELECT id, email FROM users'));

        expect(result.success).toBe(true);
        expect(result.columns).toEqual(['id', 'email']);
        expect(result.rows).toEqual([
            [1, 'a@b.com'],
            [2, 'c@d.com'],
        ]);
        expect(result.rowCount).toBe(2);
    });

    it('should return empty rows when query returns no records', async () => {
        mockMysqlExecute.mockResolvedValueOnce([
            [],
            [{ name: 'id' }] as any,
        ]);

        const result = await provider.executeAsync(makeContext('SELECT * FROM empty'));

        expect(result.success).toBe(true);
        expect(result.columns).toEqual(['id']);
        expect(result.rows).toHaveLength(0);
    });

    // -----------------------------------------------------------------------
    // executeAsync — error handling
    // -----------------------------------------------------------------------

    it('should return error result when query throws', async () => {
        mockMysqlExecute.mockRejectedValueOnce(new Error('Table not found'));

        const result = await provider.executeAsync(makeContext('SELECT * FROM nonexistent'));

        expect(result.success).toBe(false);
        expect(result.error).toBe('Table not found');
        expect(result.rows).toEqual([]);
    });

    it('should call connection.end() even when query throws', async () => {
        mockMysqlExecute.mockRejectedValueOnce(new Error('oops'));

        await provider.executeAsync(makeContext('SELECT 1'));

        expect(mockMysqlEnd).toHaveBeenCalledOnce();
    });

    // -----------------------------------------------------------------------
    // executeAsync — metadata
    // -----------------------------------------------------------------------

    it('should populate result metadata on success', async () => {
        mockMysqlExecute.mockResolvedValueOnce([
            [{ n: 1 }],
            [{ name: 'n' }] as any,
        ]);

        const result = await provider.executeAsync(makeContext('SELECT 1 AS n', 'mysql-db'));

        expect(result.source).toBe('mysql-db');
        expect(result.language).toBe('sql');
        expect(result.truncated).toBe(false);
        expect(typeof result.executionTime).toBe('number');
    });

    // -----------------------------------------------------------------------
    // getSchemaAsync
    // -----------------------------------------------------------------------

    it('should return tables with columns (one catalog query)', async () => {
        mockMysqlExecute.mockResolvedValueOnce([
            [
                { table_name: 'orders', table_type: 'BASE TABLE', column_name: 'order_id', column_type: 'int', is_nullable: 'NO', column_key: 'PRI' },
                { table_name: 'orders', table_type: 'BASE TABLE', column_name: 'amount', column_type: 'decimal(10,2)', is_nullable: 'YES', column_key: '' },
                { table_name: 'order_view', table_type: 'VIEW', column_name: 'order_id', column_type: 'int', is_nullable: 'NO', column_key: '' },
            ],
            [],
        ]);

        const schema = await provider.getSchemaAsync(makeProviderOptions('mysql-db'));

        expect(mockMysqlExecute).toHaveBeenCalledTimes(1);
        expect(schema.source).toBe('mysql-db');
        expect(schema.tables).toHaveLength(2);

        const ordersTable = schema.tables.find((t) => t.name === 'orders')!;
        expect(ordersTable.type).toBe('table');

        const pkCol = ordersTable.columns.find((c) => c.name === 'order_id')!;
        expect(pkCol.primaryKey).toBe(true);
        expect(pkCol.nullable).toBe(false);

        const amountCol = ordersTable.columns.find((c) => c.name === 'amount')!;
        expect(amountCol.primaryKey).toBe(false);
        expect(amountCol.nullable).toBe(true);

        const viewTable = schema.tables.find((t) => t.name === 'order_view')!;
        expect(viewTable.type).toBe('view');
    });
});

// ===========================================================================
// MssqlDataExplorerProvider
// ===========================================================================

describe('MssqlDataExplorerProvider', () => {
    let provider: MssqlDataExplorerProvider;

    beforeEach(() => {
        vi.clearAllMocks();
        provider = new MssqlDataExplorerProvider({
            connectionString: 'Server=localhost,1433;Database=master;User Id=sa;Password=Demo@12345',
        });
        mockMssqlPoolClose.mockResolvedValue(undefined);
        mockPool.request.mockReturnValue(mockRequest);
        mockRequest.input.mockReturnThis();
    });

    // -----------------------------------------------------------------------
    // Instantiation
    // -----------------------------------------------------------------------

    it('should be instantiable', () => {
        expect(provider).toBeDefined();
    });

    // -----------------------------------------------------------------------
    // executeAsync — happy path
    // -----------------------------------------------------------------------

    it('should execute a query and return tabular results', async () => {
        const recordset = [
            { ProductID: 1, Name: 'Widget' },
            { ProductID: 2, Name: 'Gadget' },
        ];
        (recordset as any).columns = { ProductID: {}, Name: {} };

        mockMssqlQuery.mockResolvedValueOnce({ recordset });

        const result = await provider.executeAsync(makeContext('SELECT ProductID, Name FROM Products'));

        expect(result.success).toBe(true);
        expect(result.columns).toEqual(['ProductID', 'Name']);
        expect(result.rows).toEqual([
            [1, 'Widget'],
            [2, 'Gadget'],
        ]);
        expect(result.rowCount).toBe(2);
    });

    it('should fall back to Object.keys of first row when recordset.columns is null', async () => {
        const recordset = [{ id: 1, val: 'hello' }];
        (recordset as any).columns = null;

        mockMssqlQuery.mockResolvedValueOnce({ recordset });

        const result = await provider.executeAsync(makeContext('SELECT id, val FROM t'));

        expect(result.success).toBe(true);
        expect(result.columns).toEqual(['id', 'val']);
        expect(result.rows).toEqual([[1, 'hello']]);
    });

    it('should return empty columns and rows for empty recordset', async () => {
        const recordset: unknown[] = [];
        (recordset as any).columns = null;

        mockMssqlQuery.mockResolvedValueOnce({ recordset });

        const result = await provider.executeAsync(makeContext('SELECT 1 WHERE 1=0'));

        expect(result.success).toBe(true);
        expect(result.columns).toEqual([]);
        expect(result.rows).toHaveLength(0);
    });

    // -----------------------------------------------------------------------
    // executeAsync — error handling
    // -----------------------------------------------------------------------

    it('should return error result when pool.request().query() throws', async () => {
        mockMssqlQuery.mockRejectedValueOnce(new Error('Login failed'));

        const result = await provider.executeAsync(makeContext('SELECT 1'));

        expect(result.success).toBe(false);
        expect(result.error).toBe('Login failed');
        expect(result.rows).toEqual([]);
    });

    it('should close the pool even when query throws', async () => {
        mockMssqlQuery.mockRejectedValueOnce(new Error('oops'));

        await provider.executeAsync(makeContext('SELECT 1'));

        expect(mockMssqlPoolClose).toHaveBeenCalledOnce();
    });

    // -----------------------------------------------------------------------
    // executeAsync — metadata
    // -----------------------------------------------------------------------

    it('should populate result metadata on success', async () => {
        const recordset: unknown[] = [{ x: 1 }];
        (recordset as any).columns = { x: {} };
        mockMssqlQuery.mockResolvedValueOnce({ recordset });

        const result = await provider.executeAsync(makeContext('SELECT 1 AS x', 'mssql-db'));

        expect(result.source).toBe('mssql-db');
        expect(result.language).toBe('sql');
        expect(result.truncated).toBe(false);
        expect(typeof result.executionTime).toBe('number');
    });

    // -----------------------------------------------------------------------
    // getSchemaAsync
    // -----------------------------------------------------------------------

    it('should return tables with columns and real primary keys (one catalog query)', async () => {
        mockMssqlQuery.mockResolvedValueOnce({
            recordset: [
                { schema_name: 'dbo', table_name: 'Customers', kind: 'U ', column_name: 'CustomerID', type_name: 'int', max_length: 4, precision: 10, scale: 0, is_nullable: 0, is_primary: 1 },
                { schema_name: 'dbo', table_name: 'Customers', kind: 'U ', column_name: 'FullName', type_name: 'nvarchar', max_length: 200, precision: 0, scale: 0, is_nullable: 1, is_primary: 0 },
                { schema_name: 'dbo', table_name: 'CustomerView', kind: 'V ', column_name: 'CustomerID', type_name: 'int', max_length: 4, precision: 10, scale: 0, is_nullable: 0, is_primary: 0 },
            ],
        });

        const schema = await provider.getSchemaAsync(makeProviderOptions('mssql-db'));

        expect(mockMssqlQuery).toHaveBeenCalledTimes(1);
        expect(schema.source).toBe('mssql-db');
        expect(schema.tables).toHaveLength(2);

        const customersTable = schema.tables.find((t) => t.name === 'Customers')!;
        expect(customersTable.type).toBe('table');

        const pkCol = customersTable.columns.find((c) => c.name === 'CustomerID')!;
        expect(pkCol.primaryKey).toBe(true);   // from sys.indexes.is_primary_key
        expect(pkCol.nullable).toBe(false);
        expect(pkCol.type).toBe('int');

        const nameCol = customersTable.columns.find((c) => c.name === 'FullName')!;
        expect(nameCol.primaryKey).toBe(false);
        expect(nameCol.nullable).toBe(true);
        expect(nameCol.type).toBe('nvarchar(100)');

        const viewTable = schema.tables.find((t) => t.name === 'CustomerView')!;
        expect(viewTable.type).toBe('view');
    });

    it('should close the pool after getSchemaAsync completes', async () => {
        mockMssqlQuery.mockResolvedValueOnce({ recordset: [] });

        await provider.getSchemaAsync(makeProviderOptions());

        expect(mockMssqlPoolClose).toHaveBeenCalledOnce();
    });
});

// ===========================================================================
// Read-only sources (the default): a read-only transaction, always rolled back
// ===========================================================================

describe('SQL providers on read-only sources', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockPgConnect.mockResolvedValue(undefined);
        mockPgEnd.mockResolvedValue(undefined);
        mockMysqlEnd.mockResolvedValue(undefined);
        mockMssqlPoolClose.mockResolvedValue(undefined);
    });

    it('Postgres runs the query in BEGIN READ ONLY, one statement (extended protocol), and rolls back', async () => {
        mockPgQuery.mockResolvedValue({ fields: [{ name: 'id' }], rows: [{ id: 1 }] });
        const provider = new PostgresDataExplorerProvider({ connectionString: 'postgresql://x' });
        const result = await provider.executeAsync(readOnlyContext('SELECT 1 AS id'));
        expect(result.success).toBe(true);
        expect(mockPgQuery.mock.calls.map((c) => c[0])).toEqual([
            'BEGIN READ ONLY',
            { text: 'SELECT 1 AS id', queryMode: 'extended', rowMode: 'array' },
            'ROLLBACK',
        ]);
    });

    it('Postgres rolls back when the query fails', async () => {
        mockPgQuery.mockImplementation(async (q: string | { text: string }) => {
            if ((typeof q === 'string' ? q : q.text).startsWith('DELETE')) throw new Error('cannot execute DELETE in a read-only transaction');
            return { fields: [], rows: [] };
        });
        const provider = new PostgresDataExplorerProvider({ connectionString: 'postgresql://x' });
        const result = await provider.executeAsync(readOnlyContext('DELETE FROM t'));
        expect(result.success).toBe(false);
        expect(result.error).toContain('read-only transaction');
        expect(mockPgQuery.mock.calls.map((c) => c[0])).toEqual([
            'BEGIN READ ONLY',
            { text: 'DELETE FROM t', queryMode: 'extended', rowMode: 'array' },
            'ROLLBACK',
        ]);
    });

    it('Postgres runs queries of writable sources as one statement too', async () => {
        mockPgQuery.mockResolvedValue({ fields: [], rows: [] });
        const provider = new PostgresDataExplorerProvider({ connectionString: 'postgresql://x' });
        await provider.executeAsync(makeContext('UPDATE t SET a = 1'));
        expect(mockPgQuery.mock.calls.map((c) => c[0])).toEqual([{ text: 'UPDATE t SET a = 1', queryMode: 'extended', rowMode: 'array' }]);
    });

    it('MySQL runs the query in START TRANSACTION READ ONLY and rolls back', async () => {
        mockMysqlQuery.mockResolvedValue([[], []]);
        mockMysqlExecute.mockResolvedValue([[{ id: 1 }], [{ name: 'id' }]]);
        const provider = new MysqlDataExplorerProvider({ connectionString: 'mysql://x' });
        const result = await provider.executeAsync(readOnlyContext('SELECT 1 AS id'));
        expect(result.success).toBe(true);
        // the session reads dates in UTC first (a real driver builds Dates in the time zone of the process otherwise)
        expect(mockMysqlQuery.mock.calls.map((c) => c[0])).toEqual(["SET time_zone = '+00:00'", 'SET SESSION TRANSACTION READ ONLY', 'START TRANSACTION READ ONLY', 'ROLLBACK']);
    });

    it('SQL Server runs the query in a transaction that is rolled back', async () => {
        mockMssqlBegin.mockResolvedValue(undefined);
        mockMssqlRollback.mockResolvedValue(undefined);
        mockMssqlQuery.mockResolvedValue({ recordset: Object.assign([{ id: 1 }], { columns: { id: {} } }) });
        const provider = new MssqlDataExplorerProvider({ connectionString: 'mssql://x' });
        const result = await provider.executeAsync(readOnlyContext('SELECT 1 AS id'));
        expect(result.success).toBe(true);
        expect(mockMssqlBegin).toHaveBeenCalledTimes(1);
        expect(mockMssqlRollback).toHaveBeenCalledTimes(1);
        expect(mockPool.request).not.toHaveBeenCalled();
    });
});

// ===========================================================================
// Named @parameters (a query without parameters runs untouched: the tests above)
// ===========================================================================

describe('SQL providers bind @name parameters', () => {
    const withParams = (query: string, parameters: Record<string, unknown>, readOnly = false): DataExplorerExecutionContext =>
        ({ query, parameters, options: { name: 'test-db', language: 'sql', defaultOutputFormat: 'table', readOnly } }) as DataExplorerExecutionContext;

    beforeEach(() => {
        vi.clearAllMocks();
        mockPgConnect.mockResolvedValue(undefined);
        mockPgEnd.mockResolvedValue(undefined);
        mockMysqlEnd.mockResolvedValue(undefined);
        mockMssqlPoolClose.mockResolvedValue(undefined);
        mockMssqlBegin.mockResolvedValue(undefined);
        mockMssqlRollback.mockResolvedValue(undefined);
        mockRequest.input.mockReturnThis();
    });

    it('Postgres sends $1, $2 with the values (array expanded, name reused)', async () => {
        mockPgQuery.mockResolvedValue({ fields: [{ name: 'id' }], rows: [{ id: 1 }] });
        const provider = new PostgresDataExplorerProvider({ connectionString: 'postgresql://x' });
        const from = new Date('2026-12-01T00:00:00Z');
        const result = await provider.executeAsync(withParams('SELECT id FROM t WHERE a = @a AND id IN (@ids) AND d >= @d AND b = @a', { a: 'x', ids: [1, 2], d: from }, true));
        expect(result.success).toBe(true);
        expect(mockPgQuery.mock.calls.map((c) => c[0])).toEqual([
            'BEGIN READ ONLY',
            { text: 'SELECT id FROM t WHERE a = $1 AND id IN ($2, $3) AND d >= $4 AND b = $1', values: ['x', 1, 2, from], queryMode: 'extended', rowMode: 'array' },
            'ROLLBACK',
        ]);
    });

    it('Postgres keeps an injection attempt a value', async () => {
        mockPgQuery.mockResolvedValue({ fields: [], rows: [] });
        const provider = new PostgresDataExplorerProvider({ connectionString: 'postgresql://x' });
        await provider.executeAsync(withParams('SELECT 1 WHERE n = @n', { n: "'; DROP TABLE x; --" }));
        expect(mockPgQuery.mock.calls[0][0]).toEqual({ text: 'SELECT 1 WHERE n = $1', values: ["'; DROP TABLE x; --"], queryMode: 'extended', rowMode: 'array' });
    });

    it('Postgres answers a missing parameter with its code, without running anything', async () => {
        const provider = new PostgresDataExplorerProvider({ connectionString: 'postgresql://x' });
        const result = await provider.executeAsync(withParams('SELECT @a, @b', { a: 1 }));
        expect(result.success).toBe(false);
        expect(result.errorCode).toBe('missing_parameter');
        expect(result.error).toContain('@b');
        expect(mockPgQuery).not.toHaveBeenCalled();
    });

    it('MySQL sends ? with the values repeated per occurrence', async () => {
        mockMysqlQuery.mockResolvedValue([[], []]);
        mockMysqlExecute.mockResolvedValue([[{ id: 1 }], [{ name: 'id' }]]);
        const provider = new MysqlDataExplorerProvider({ connectionString: 'mysql://x' });
        const result = await provider.executeAsync(withParams("SELECT id FROM t WHERE a = @a AND b IN (@ids) OR c = @a AND e = 'x@y.z'", { a: 'x', ids: [1, 2] }, true));
        expect(result.success).toBe(true);
        expect(mockMysqlExecute).toHaveBeenCalledWith("SELECT id FROM t WHERE a = ? AND b IN (?, ?) OR c = ? AND e = 'x@y.z'", ['x', 1, 2, 'x']);
    });

    it('MySQL answers a missing parameter with its code', async () => {
        const provider = new MysqlDataExplorerProvider({ connectionString: 'mysql://x' });
        const result = await provider.executeAsync(withParams('SELECT @a', { b: 1 }));
        expect(result.errorCode).toBe('missing_parameter');
        expect(mockMysqlExecute).not.toHaveBeenCalled();
    });

    it('SQL Server keeps @name and passes the values by name, in the read-only transaction too', async () => {
        mockMssqlQuery.mockResolvedValue({ recordset: Object.assign([{ id: 1 }], { columns: { id: {} } }) });
        const provider = new MssqlDataExplorerProvider({ connectionString: 'mssql://x' });
        const result = await provider.executeAsync(withParams('SELECT @@ROWCOUNT, id FROM t WHERE a = @a AND id IN (@ids)', { a: 'x', ids: [1, 2] }, true));
        expect(result.success).toBe(true);
        expect(mockMssqlQuery).toHaveBeenCalledWith('SELECT @@ROWCOUNT, id FROM t WHERE a = @a AND id IN (@ids_0, @ids_1)');
        expect(mockRequest.input.mock.calls).toEqual([['a', 'x'], ['ids_0', 1], ['ids_1', 2]]);
        expect(mockMssqlBegin).toHaveBeenCalledTimes(1);
    });

    it('SQL Server on a writable source binds on the pool request', async () => {
        mockMssqlQuery.mockResolvedValue({ recordset: Object.assign([], { columns: {} }) });
        const provider = new MssqlDataExplorerProvider({ connectionString: 'mssql://x' });
        await provider.executeAsync(withParams('SELECT @a', { a: 1 }));
        expect(mockPool.request).toHaveBeenCalledTimes(1);
        expect(mockRequest.input).toHaveBeenCalledWith('a', 1);
    });

    it('SQL Server answers a missing parameter with its code', async () => {
        const provider = new MssqlDataExplorerProvider({ connectionString: 'mssql://x' });
        const result = await provider.executeAsync(withParams('SELECT @a', { b: 1 }));
        expect(result.errorCode).toBe('missing_parameter');
        expect(mockMssqlQuery).not.toHaveBeenCalled();
    });

    it('runs queries without parameters as they are (no rewriting)', async () => {
        mockMysqlExecute.mockResolvedValue([[], []]);
        const provider = new MysqlDataExplorerProvider({ connectionString: 'mysql://x' });
        await provider.executeAsync(withParams('SELECT @x := 1, @@version', {}));
        expect(mockMysqlExecute).toHaveBeenCalledWith('SELECT @x := 1, @@version');
    });
});
