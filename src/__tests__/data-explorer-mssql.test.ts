/**
 * The SQL Server data explorer provider's workbench operations (namespaces and real primary keys, describe, browse,
 * count, execute with the row cap, several recordsets, cancel, batches, explain from the showplan XML, export), with
 * `mssql` replaced by a fake pool, transaction and request that record every statement and its parameters and answer
 * canned results (streamed requests emit their rows one by one and stop at `cancel()`). Nothing here connects to a
 * database.
 */
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';

const h = vi.hoisted(() => {
    interface Call {
        pool: number;
        via: 'pool' | 'transaction';
        text: string;
        params: Record<string, unknown>;
        stream: boolean;
        arrayRowMode: boolean | null;
    }
    interface ColumnMeta {
        index: number;
        name: string;
        length?: number;
        type: { declaration: string };
        precision?: number;
        scale?: number;
    }
    interface RecordsetSpec {
        columns: ColumnMeta[];
        rows: unknown[][];
        /** Streamed requests read from here when it is set (an endless source for the cap tests). */
        iterator?: Iterator<unknown[]>;
    }
    interface Answer {
        recordsets?: RecordsetSpec[];
        rowsAffected?: number[];
        /** The request never answers until it is cancelled. */
        hang?: boolean;
        error?: Error;
    }
    const state = {
        calls: [] as Call[],
        /** Transaction and pool events and statements, in order. */
        log: [] as string[],
        configs: [] as Record<string, unknown>[],
        connectionStrings: [] as unknown[],
        pools: [] as { index: number; closed: boolean }[],
        requests: [] as { canceled: boolean; cancelCalls: number; paused: number; resumed: number; emitted: number; call: Call }[],
        respond: (_call: Call): Answer => ({}),
        cancelThrows: false,
        connectFail: undefined as ((index: number) => Error | undefined) | undefined,
    };
    return { state };
});

vi.mock('mssql', async () => {
    const { EventEmitter } = await import('events');
    const NVarChar = { declaration: 'nvarchar' };
    const Int = { declaration: 'int' };

    class FakeRequest extends EventEmitter {
        stream: boolean | null = null;
        arrayRowMode: boolean | null = null;
        canceled = false;
        paused = false;
        params: Record<string, unknown> = {};
        record: (typeof h.state.requests)[number] | undefined;
        private wake: (() => void) | undefined;
        private cancelNow: (() => void) | undefined;
        constructor(private readonly poolIndex: number, private readonly via: 'pool' | 'transaction') {
            super();
        }
        input(name: string, ...rest: unknown[]): this {
            this.params[name] = rest.length === 2 ? rest[1] : rest[0];
            return this;
        }
        cancel(): void {
            if (h.state.cancelThrows) throw new Error('cancel failed');
            this.canceled = true;
            if (this.record) {
                this.record.canceled = true;
                this.record.cancelCalls++;
            }
            this.cancelNow?.();
            this.wake?.();
        }
        pause(): void {
            this.paused = true;
            if (this.record) this.record.paused++;
        }
        resume(): void {
            this.paused = false;
            if (this.record) this.record.resumed++;
            this.wake?.();
        }
        /** A plain batch (`sp_executesql` is not used): the fake answers it as it answers a query. */
        batch(text: string): Promise<unknown> {
            return this.query(text);
        }
        async query(text: string): Promise<unknown> {
            const call = { pool: this.poolIndex, via: this.via, text, params: { ...this.params }, stream: this.stream === true, arrayRowMode: this.arrayRowMode };
            h.state.calls.push(call);
            h.state.log.push(text);
            const record = { canceled: false, cancelCalls: 0, paused: 0, resumed: 0, emitted: 0, call };
            this.record = record;
            h.state.requests.push(record);
            const answer = h.state.respond(call);
            const cancelled = (): Error => Object.assign(new Error('Canceled.'), { code: 'ECANCEL' });
            if (answer.error) throw answer.error;
            if (answer.hang) {
                await new Promise<void>((resolve) => (this.cancelNow = resolve));
                if (this.stream) {
                    this.emit('error', cancelled());
                    this.emit('done', {});
                    return { recordsets: null };
                }
                throw cancelled();
            }
            const specs = answer.recordsets ?? [];
            if (!this.stream) {
                const recordsets = specs.map((s) => Object.assign([...s.rows], { columns: s.columns }));
                return { recordsets, recordset: recordsets[0], rowsAffected: answer.rowsAffected ?? [] };
            }
            for (const spec of specs) {
                this.emit('recordset', spec.columns);
                const iterator = spec.iterator ?? spec.rows[Symbol.iterator]();
                for (;;) {
                    while (this.paused && !this.canceled) await new Promise<void>((resolve) => (this.wake = resolve));
                    if (this.canceled) break;
                    const next = iterator.next();
                    if (next.done) break;
                    record.emitted++;
                    this.emit('row', next.value);
                    // The driver delivers rows as packets arrive
                    await new Promise<void>((resolve) => setImmediate(resolve));
                }
                if (this.canceled) {
                    this.emit('error', cancelled());
                    break;
                }
            }
            for (const n of answer.rowsAffected ?? []) this.emit('rowsaffected', n);
            this.emit('done', {});
            return { recordsets: null };
        }
    }

    class FakeTransaction {
        constructor(private readonly pool: { index: number }) {}
        async begin(): Promise<void> {
            h.state.log.push('BEGIN');
        }
        async commit(): Promise<void> {
            h.state.log.push('COMMIT');
        }
        async rollback(): Promise<void> {
            h.state.log.push('ROLLBACK');
        }
        get index(): number {
            return this.pool.index;
        }
    }

    class FakePool {
        index: number;
        constructor(config: Record<string, unknown>) {
            h.state.configs.push(config);
            this.index = h.state.pools.length;
            h.state.pools.push({ index: this.index, closed: false });
        }
        async connect(): Promise<void> {
            const error = h.state.connectFail?.(this.index);
            if (error) throw error;
        }
        async close(): Promise<void> {
            h.state.pools[this.index].closed = true;
        }
        request(): FakeRequest {
            return new FakeRequest(this.index, 'pool');
        }
        static parseConnectionString(connectionString: unknown): Record<string, unknown> {
            h.state.connectionStrings.push(connectionString);
            return { server: 'localhost', port: 1433, options: { encrypt: false }, pool: { max: 10, min: 0 } };
        }
    }

    return {
        ConnectionPool: FakePool,
        Transaction: FakeTransaction,
        Request: class extends FakeRequest {
            constructor(transaction: { index: number }) {
                super(transaction.index, 'transaction');
            }
        },
        connect: () => {
            throw new Error('the global pool must not be used');
        },
        NVarChar,
        Int,
    };
});

import {
    DataExplorerLanguage,
    DataExplorerOutputFormat,
    DataExplorerExecutionContext,
    DataExplorerOperationContext,
    DataExplorerObject,
    DataExplorerProviderOptions,
} from '@qodalis/cli-server-abstractions';
import { isSingleSelect, MssqlDataExplorerProvider } from '../../plugins/data-explorer-mssql/mssql-data-explorer-provider';
import { decimalText, inexactDecimalNotice, timeText } from '../../plugins/data-explorer-mssql/mssql-catalog';
import { createCliServer, CliServerResult } from '../create-cli-server';

type Call = (typeof h.state.calls)[number];
type Answer = ReturnType<typeof h.state.respond>;

const DE = '/api/qcli/data-explorer';

function options(extra: Partial<DataExplorerProviderOptions> = {}): DataExplorerProviderOptions {
    return { name: 'ms', description: 'SQL Server', language: DataExplorerLanguage.Sql, dialect: 'mssql', defaultOutputFormat: DataExplorerOutputFormat.Table, readOnly: true, ...extra };
}

function ctx(query: string, extra: Partial<DataExplorerExecutionContext> & { readOnly?: boolean; timeout?: number } = {}): DataExplorerExecutionContext {
    const { readOnly, timeout, ...rest } = extra;
    return { query, parameters: {}, options: options({ readOnly: readOnly ?? true, ...(timeout !== undefined ? { timeout } : {}) }), maxRows: 1000, ...rest };
}

function op(extra: { readOnly?: boolean; maxRows?: number; signal?: AbortSignal; timeout?: number } = {}): DataExplorerOperationContext {
    return { options: options({ readOnly: extra.readOnly ?? true, ...(extra.timeout !== undefined ? { timeout: extra.timeout } : {}) }), maxRows: extra.maxRows ?? 1000, signal: extra.signal };
}

function object(name: string, namespace = 'dbo'): DataExplorerObject {
    return { name, namespace, label: name, type: 'table' };
}

const provider = () => new MssqlDataExplorerProvider({ connectionString: 'Server=localhost,1433;Database=demo;User Id=sa;Password=Demo@12345' });
const withText = (fragment: string): Call[] => h.state.calls.filter((c) => c.text.includes(fragment));

const meta = (name: string, declaration: string, extra: Record<string, unknown> = {}) => ({ index: 0, name, type: { declaration }, ...extra }) as (typeof h.state.calls extends never ? never : { index: number; name: string; length?: number; type: { declaration: string }; precision?: number; scale?: number });
const recordset = (columns: ReturnType<typeof meta>[], rows: unknown[][]) => ({ columns, rows });
/** Rows that are catalog rows (by column name): the fake answers them as arrays in column order. */
const catalogSet = (names: string[], rows: Record<string, unknown>[]) => recordset(names.map((n) => meta(n, 'nvarchar')), rows.map((r) => names.map((n) => r[n])));

/** Answers by the first rule whose pattern the statement's text matches. */
function script(rules: [RegExp, Answer | ((call: Call) => Answer)][]): void {
    h.state.respond = (call) => {
        for (const [pattern, answer] of rules) {
            if (pattern.test(call.text)) return typeof answer === 'function' ? answer(call) : answer;
        }
        return {};
    };
}

function* counting(total: number, row: (i: number) => unknown[]): Generator<unknown[]> {
    for (let i = 0; i < total; i++) yield row(i);
}

beforeEach(() => {
    h.state.calls = [];
    h.state.log = [];
    h.state.configs = [];
    h.state.connectionStrings = [];
    h.state.pools = [];
    h.state.requests = [];
    h.state.cancelThrows = false;
    h.state.connectFail = undefined;
    h.state.respond = () => ({});
});

describe('capabilities and connection', () => {
    it('declares browse by page with sort, database-side cancel and parameters', () => {
        expect(provider().capabilities).toEqual({ browse: 'page', browseSort: true, cancel: 'database', parameters: true });
    });

    it('opens a pool of one of its own per request (never the global pool), with the source timeout as the request timeout, and closes it', async () => {
        script([[/SELECT 1/, { recordsets: [recordset([meta('x', 'int')], [[1]])] }]]);
        await provider().executeAsync(ctx('SELECT 1 AS x', { timeout: 7000, maxRows: undefined }));
        await provider().executeAsync(ctx('SELECT 1 AS x', { maxRows: undefined }));
        expect(h.state.pools).toHaveLength(2);
        expect(h.state.pools.every((p) => p.closed)).toBe(true);
        expect(h.state.connectionStrings[0]).toBe('Server=localhost,1433;Database=demo;User Id=sa;Password=Demo@12345');
        expect(h.state.configs[0]).toMatchObject({ requestTimeout: 7000, pool: { min: 0, max: 1 } });
        expect(h.state.configs[1]).not.toHaveProperty('requestTimeout');
    });
});

describe('schema and namespaces', () => {
    it('lists every schema but the system ones in one query with the real primary keys, not identity columns', async () => {
        const names = ['schema_name', 'table_name', 'kind', 'column_name', 'type_name', 'max_length', 'precision', 'scale', 'is_nullable', 'is_primary'];
        const row = (o: Record<string, unknown>) => ({ kind: 'U ', max_length: 4, precision: 10, scale: 0, is_nullable: 0, is_primary: 0, type_name: 'int', ...o });
        script([
            [/FROM sys\.objects o/, {
                recordsets: [catalogSet(names, [
                    row({ schema_name: 'dbo', table_name: 'order items', column_name: 'Id', is_primary: 0 }),
                    row({ schema_name: 'dbo', table_name: 'order items', column_name: 'OrderId', is_primary: 1 }),
                    row({ schema_name: 'dbo', table_name: 'order items', column_name: 'Line', is_primary: 1 }),
                    row({ schema_name: 'dbo', table_name: 'order items', column_name: 'Sku', type_name: 'varchar', max_length: 120, is_nullable: 1 }),
                    row({ schema_name: 'sales', table_name: 'Orders', column_name: 'Note', type_name: 'nvarchar', max_length: -1, is_nullable: 1 }),
                    row({ schema_name: 'sales', table_name: 'Orders', column_name: 'Total', type_name: 'decimal', precision: 10, scale: 2 }),
                    row({ schema_name: 'sales', table_name: 'Orders', column_name: 'At', type_name: 'datetime2', scale: 3 }),
                    row({ schema_name: 'sales', table_name: 'OrderView', kind: 'V ', column_name: 'Total', type_name: 'decimal', precision: 10, scale: 2 }),
                ])],
            }],
        ]);
        const schema = await provider().getSchemaAsync(options());
        expect(h.state.calls).toHaveLength(1);
        const sqlText = h.state.calls[0].text;
        expect(sqlText).toContain('is_primary_key');
        expect(sqlText).not.toMatch(/identity/i);
        expect(sqlText).toContain("s.name NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest')");
        expect(sqlText).toContain("s.name NOT LIKE 'db[_]%'");
        expect(schema.tables.map((t) => [t.name, t.namespace, t.type])).toEqual([
            ['order items', 'dbo', 'table'],
            ['sales.Orders', 'sales', 'table'],
            ['sales.OrderView', 'sales', 'view'],
        ]);
        expect(schema.tables[0].columns.map((c) => [c.name, c.type, c.nullable, c.primaryKey])).toEqual([
            ['Id', 'int', false, false],
            ['OrderId', 'int', false, true],
            ['Line', 'int', false, true],
            ['Sku', 'varchar(120)', true, false],
        ]);
        expect(schema.tables[1].columns.map((c) => c.type)).toEqual(['nvarchar(max)', 'decimal(10,2)', 'datetime2(3)']);
        expect(h.state.pools[0].closed).toBe(true);
    });
});

describe('describe', () => {
    const catalog: [RegExp, Answer][] = [
        [/o\.type AS kind, CAST\(ep\.value/, { recordsets: [catalogSet(['kind', 'comment', 'definition'], [{ kind: 'U ', comment: 'Orders', definition: null }])] }],
        [/FROM sys\.columns c\s+JOIN sys\.objects o ON o\.object_id = c\.object_id\s+JOIN sys\.schemas s ON s\.schema_id = o\.schema_id\s+JOIN sys\.types/, {
            recordsets: [catalogSet(['name', 'type_name', 'max_length', 'precision', 'scale', 'is_nullable', 'is_identity', 'is_computed', 'is_persisted', 'default_value'], [
                { name: 'Id', type_name: 'bigint', max_length: 8, precision: 19, scale: 0, is_nullable: 0, is_identity: 1, is_computed: 0, is_persisted: null, default_value: null },
                { name: 'CustomerId', type_name: 'int', max_length: 4, precision: 10, scale: 0, is_nullable: 0, is_identity: 0, is_computed: 0, is_persisted: null, default_value: null },
                { name: 'Ref', type_name: 'nvarchar', max_length: 40, precision: 0, scale: 0, is_nullable: 1, is_identity: 0, is_computed: 0, is_persisted: null, default_value: "(N'n/a')" },
                { name: 'Total', type_name: 'decimal', max_length: 9, precision: 10, scale: 2, is_nullable: 1, is_identity: 0, is_computed: 1, is_persisted: 1, default_value: null },
            ])],
        }],
        [/FROM sys\.indexes i/, {
            recordsets: [catalogSet(['index_name', 'is_unique', 'is_primary_key', 'type_desc', 'column_name'], [
                { index_name: 'PK_Orders', is_unique: 1, is_primary_key: 1, type_desc: 'CLUSTERED', column_name: 'Id' },
                { index_name: 'IX_Orders_Customer', is_unique: 0, is_primary_key: 0, type_desc: 'NONCLUSTERED', column_name: 'CustomerId' },
                { index_name: 'IX_Orders_Customer', is_unique: 0, is_primary_key: 0, type_desc: 'NONCLUSTERED', column_name: 'Total' },
                { index_name: 'UQ_Orders_Ref', is_unique: 1, is_primary_key: 0, type_desc: 'NONCLUSTERED', column_name: 'Ref' },
            ])],
        }],
        [/FROM sys\.foreign_keys fk/, {
            recordsets: [catalogSet(['name', 'column_name', 'ref_schema', 'ref_table', 'ref_column'], [
                { name: 'FK_Orders_Customers', column_name: 'CustomerId', ref_schema: 'sales', ref_table: 'Customers', ref_column: 'Id' },
            ])],
        }],
        [/sys\.dm_db_partition_stats ps\s+JOIN sys\.objects o ON o\.object_id = ps\.object_id\s+JOIN sys\.schemas s ON s\.schema_id = o\.schema_id\s+WHERE s\.name = @p1 AND o\.name = @p2$/, {
            recordsets: [catalogSet(['row_count', 'data_pages', 'used_pages'], [{ row_count: 1500, data_pages: 6, used_pages: 10 }])],
        }],
    ];

    it('reads columns, keys, indexes, references and properties with the schema and table bound', async () => {
        script(catalog);
        const details = await provider().describeObjectAsync!(object('sales.Orders', 'sales'), op());
        expect(h.state.log[0]).toBe('BEGIN');
        expect(h.state.log.at(-1)).toBe('ROLLBACK');
        expect(h.state.calls).toHaveLength(5);
        for (const call of h.state.calls) {
            expect(call.params).toEqual({ p1: 'sales', p2: 'Orders' });
            expect(call.via).toBe('transaction');
            expect(call.text).not.toContain('Orders');
        }
        expect(details.fields).toEqual([
            { name: 'Id', type: 'bigint (identity)', nullable: false, key: 'primary' },
            { name: 'CustomerId', type: 'int', nullable: false, key: 'foreign', references: { object: 'sales.Customers', field: 'Id' } },
            { name: 'Ref', type: 'nvarchar(20)', nullable: true, default: "(N'n/a')", key: 'unique' },
            { name: 'Total', type: 'decimal(10,2) (computed, persisted)', nullable: true },
        ]);
        expect(details.indexes).toEqual([
            { name: 'PK_Orders', fields: ['Id'], unique: true, primary: true, type: 'clustered' },
            { name: 'IX_Orders_Customer', fields: ['CustomerId', 'Total'], unique: false, primary: false, type: 'nonclustered' },
            { name: 'UQ_Orders_Ref', fields: ['Ref'], unique: true, primary: false, type: 'nonclustered' },
        ]);
        expect(details.references).toEqual([{ name: 'FK_Orders_Customers', fields: ['CustomerId'], object: 'sales.Customers', referencedFields: ['Id'] }]);
        expect(details.properties).toEqual([
            { name: 'type', value: 'table' },
            { name: 'estimated rows', value: '1500' },
            { name: 'data size', value: '48 kB' },
            { name: 'index size', value: '32 kB' },
            { name: 'comment', value: 'Orders' },
        ]);
    });

    it('describes a view with its definition, and without sizes when the account cannot read the partition statistics', async () => {
        script([
            [/o\.type AS kind, CAST\(ep\.value/, { recordsets: [catalogSet(['kind', 'comment', 'definition'], [{ kind: 'V ', comment: null, definition: 'CREATE VIEW v AS SELECT 1 AS a' }])] }],
            [/dm_db_partition_stats/, { error: Object.assign(new Error('The user does not have permission to perform this action.'), { number: 297 }) }],
        ]);
        const details = await provider().describeObjectAsync!(object('v'), op());
        expect(details.properties).toEqual([{ name: 'type', value: 'view' }, { name: 'definition', value: 'CREATE VIEW v AS SELECT 1 AS a' }]);
    });

    it('throws for an object the catalog does not know', async () => {
        await expect(provider().describeObjectAsync!(object('nope'), op())).rejects.toThrow('Unknown object: nope');
        expect(h.state.log.at(-1)).toBe('ROLLBACK');
    });
});

describe('browse and count', () => {
    function browseScript(estimate: number | null, count = 7): void {
        script([
            [/pk_position/, { recordsets: [catalogSet(['name', 'pk_position'], [{ name: 'Id', pk_position: 1 }, { name: 'Total', pk_position: 0 }])] }],
            [/SELECT SUM\(ps\.row_count\)/, { recordsets: [catalogSet(['estimated_rows'], [{ estimated_rows: estimate }])] }],
            [/SELECT COUNT_BIG\(\*\)/, { recordsets: [catalogSet(['n'], [{ n: String(count) }])] }],
            [/OFFSET @p1 ROWS/, { recordsets: [recordset([meta('Id', 'int'), meta('Total', 'decimal', { precision: 10, scale: 2 })], [[1, 12.5], [2, 7]])] }],
        ]);
    }

    it('quotes each part with brackets, sorts, and pages with OFFSET and FETCH bound', async () => {
        browseScript(100);
        const result = await provider().browseObjectAsync!(object('sales.order items', 'sales'), { object: 'sales.order items', page: 3, size: 25, sort: { field: 'Total', descending: true } }, ['Id', 'Total'], op());
        const select = withText('OFFSET @p1 ROWS')[0];
        expect(select.text).toBe('SELECT [Id], [Total] FROM [sales].[order items] ORDER BY [Total] DESC, [Id] ASC OFFSET @p1 ROWS FETCH NEXT @p2 ROWS ONLY');
        expect(select.params).toEqual({ p1: 50, p2: 25 });
        expect(select.arrayRowMode).toBe(true);
        expect(withText('pk_position')[0].params).toEqual({ p1: 'sales', p2: 'order items' });
        expect(result).toMatchObject({ columns: ['Id', 'Total'], columnTypes: ['int', 'decimal(10,2)'], rows: [[1, '12.50'], [2, '7.00']], page: 3, size: 25, total: 7 });
        expect(h.state.log[0]).toBe('BEGIN');
        expect(h.state.log.at(-1)).toBe('ROLLBACK');
    });

    it('doubles a closing bracket inside a name and orders by the first column when there is no key', async () => {
        script([
            [/pk_position/, { recordsets: [catalogSet(['name', 'pk_position'], [{ name: 'a]b', pk_position: 0 }])] }],
            [/SUM\(ps\.row_count\)/, { recordsets: [catalogSet(['estimated_rows'], [{ estimated_rows: null }])] }],
            [/COUNT_BIG/, { recordsets: [catalogSet(['n'], [{ n: '0' }])] }],
        ]);
        await provider().browseObjectAsync!(object('x]y', 'sa]les'), { object: 'x]y' }, undefined, op());
        expect(withText('OFFSET @p1 ROWS')[0].text).toBe('SELECT * FROM [sa]]les].[x]]y] ORDER BY [a]]b] ASC OFFSET @p1 ROWS FETCH NEXT @p2 ROWS ONLY');
        expect(withText('pk_position')[0].params).toEqual({ p1: 'sa]les', p2: 'x]y' });
    });

    it('takes the total from the estimate when it is at least 10000, with no COUNT', async () => {
        browseScript(250_000);
        const result = await provider().browseObjectAsync!(object('big'), { object: 'big' }, undefined, op());
        expect(result.total).toBe(250_000);
        expect(withText('COUNT_BIG')).toHaveLength(0);
    });

    it('refuses a sort field or field the table does not have', async () => {
        browseScript(100);
        await expect(provider().browseObjectAsync!(object('t'), { object: 't', sort: { field: 'x]; DROP TABLE y; --' } }, undefined, op())).rejects.toThrow('Cannot sort by');
        await expect(provider().browseObjectAsync!(object('t'), { object: 't' }, ['nope'], op())).rejects.toThrow('Unknown column: nope');
        expect(withText('OFFSET')).toHaveLength(0);
    });

    it('counts exactly', async () => {
        browseScript(5, 42);
        expect(await provider().countObjectAsync!(object('sales.orders', 'sales'), op())).toEqual({ count: 42, estimated: false });
        expect(withText('COUNT_BIG')[0].text).toBe('SELECT COUNT_BIG(*) AS n FROM [sales].[orders]');
    });

    it('falls back to the estimate when the count times out (half the timeout)', async () => {
        script([
            [/pk_position/, { recordsets: [catalogSet(['name', 'pk_position'], [{ name: 'Id', pk_position: 1 }])] }],
            [/COUNT_BIG/, { error: Object.assign(new Error('Timeout: Request failed to complete in 5000ms'), { code: 'ETIMEOUT' }) }],
            [/SUM\(ps\.row_count\)/, { recordsets: [catalogSet(['estimated_rows'], [{ estimated_rows: '8000000' }])] }],
        ]);
        expect(await provider().countObjectAsync!(object('huge'), op({ timeout: 10_000 }))).toEqual({ count: 8_000_000, estimated: true });
        expect(h.state.configs[0]).toMatchObject({ requestTimeout: 5000 });
        expect(h.state.configs[1]).toMatchObject({ requestTimeout: 10_000 });
    });

    it('does not hide other failures', async () => {
        script([
            [/pk_position/, { recordsets: [catalogSet(['name', 'pk_position'], [{ name: 'Id', pk_position: 1 }])] }],
            [/COUNT_BIG/, { error: Object.assign(new Error('denied'), { code: 'EREQUEST' }) }],
        ]);
        await expect(provider().countObjectAsync!(object('t'), op())).rejects.toThrow('denied');
    });
});

describe('execute', () => {
    it('returns rows as arrays with the columns, so two columns named id both survive, and names the types', async () => {
        script([[/SELECT a\.id/, {
            recordsets: [recordset(
                [meta('id', 'int'), meta('id', 'bigint'), meta('name', 'nvarchar', { length: 100 }), meta('note', 'varchar', { length: 65535 }), meta('amount', 'numeric', { precision: 18, scale: 4 }), meta('at', 'datetime2', { scale: 7 }), meta('b', 'varbinary', { length: 16 })],
                [[1, '9007199254740993', 'x', 'y', 12.5, new Date('2026-12-26T10:00:00Z'), Buffer.from([1])]],
            )],
        }]]);
        const result = await provider().executeAsync(ctx('SELECT a.id, b.id, a.name FROM a JOIN b'));
        expect(result).toMatchObject({
            success: true,
            columns: ['id', 'id', 'name', 'note', 'amount', 'at', 'b'],
            columnTypes: ['int', 'bigint', 'nvarchar(50)', 'varchar(max)', 'numeric(18,4)', 'datetime2(7)', 'varbinary(16)'],
            rows: [[1, '9007199254740993', 'x', 'y', '12.5000', new Date('2026-12-26T10:00:00Z'), Buffer.from([1])]],
            rowCount: 1,
        });
        expect(h.state.calls[0]).toMatchObject({ stream: true, arrayRowMode: true, via: 'transaction' });
        expect(result.results).toBeUndefined();
    });

    it('writes a time as SQL Server does and a uniqueidentifier in lower case with dashes', async () => {
        const at = (ms: number, delta = 0): Date => Object.assign(new Date(Date.UTC(1970, 0, 1, 3, 4, 5, ms)), { nanosecondsDelta: delta });
        script([[/SELECT t/, {
            recordsets: [recordset(
                [meta('t7', 'time', { scale: 7 }), meta('t3', 'time', { scale: 3 }), meta('t0', 'time', { scale: 0 }), meta('g', 'uniqueidentifier'), meta('n', 'nvarchar', { length: 10 })],
                [[at(123, 0.0004567), at(500), at(0), '6F9619FF-8B86-D011-B42D-00C04FC964FF', 'ABC']],
            )],
        }]]);
        const result = await provider().executeAsync(ctx('SELECT t7, t3, t0, g, n FROM t'));
        expect(result.rows).toEqual([['03:04:05.1234567', '03:04:05.5', '03:04:05', '6f9619ff-8b86-d011-b42d-00c04fc964ff', 'ABC']]);
        expect(timeText(at(10))).toBe('03:04:05.01');
        expect(timeText(new Date(Date.UTC(1970, 0, 1, 23, 59, 59, 999)))).toBe('23:59:59.999');
    });

    it('answers the first recordset as the result and every recordset in results', async () => {
        script([[/SELECT 1/, { recordsets: [recordset([meta('a', 'int')], [[1]]), recordset([meta('b', 'int'), meta('c', 'int')], [[2, 3], [4, 5]])] }]]);
        const result = await provider().executeAsync(ctx('SELECT 1 AS a; SELECT 2 AS b, 3 AS c UNION ALL SELECT 4, 5'));
        expect(result).toMatchObject({ columns: ['a'], rows: [[1]], rowCount: 1 });
        expect(result.results!.map((s) => [s.columns, s.rows, s.rowCount])).toEqual([[['a'], [[1]], 1], [['b', 'c'], [[2, 3], [4, 5]], 2]]);
    });

    it('answers a write with no rows and the rows it changed', async () => {
        script([[/UPDATE/, { recordsets: [], rowsAffected: [2, 1] }]]);
        const result = await provider().executeAsync(ctx('UPDATE t SET a = 1', { readOnly: false }));
        expect(result).toMatchObject({ success: true, columns: [], rows: [], rowCount: 0, affectedRows: 3 });
        expect(h.state.calls[0].via).toBe('pool');
        expect(h.state.log).toEqual(['UPDATE t SET a = 1']);
    });

    it('stops reading after maxRows + 1 rows by cancelling the request', async () => {
        script([[/FROM huge/, { recordsets: [{ columns: [meta('n', 'int')], rows: [], iterator: counting(1_000_000_000, (i) => [i]) }] }]]);
        const result = await provider().executeAsync(ctx('SELECT n FROM huge', { maxRows: 10 }));
        expect(result.rowCount).toBe(11);
        expect(result.rows).toHaveLength(11);
        expect(h.state.requests[0]).toMatchObject({ cancelCalls: 1, emitted: 11 });
        expect(h.state.log.at(-1)).toBe('ROLLBACK');
        expect(h.state.pools[0].closed).toBe(true);
    });

    it('applies the cap to each recordset it reads', async () => {
        script([[/FROM t/, { recordsets: [recordset([meta('a', 'int')], [[1], [2]])] }]]);
        const result = await provider().executeAsync(ctx('SELECT a FROM t', { maxRows: 10 }));
        expect(result.rows).toEqual([[1], [2]]);
        expect(h.state.requests[0].cancelCalls).toBe(0);
    });

    it('passes the parameters by name as inputs', async () => {
        script([[/FROM t/, { recordsets: [recordset([meta('id', 'int')], [[1]])] }]]);
        await provider().executeAsync({ ...ctx('SELECT id FROM t WHERE a = @a AND b IN (@b)'), parameters: { a: "'; DROP TABLE x; --", b: [1, 2] } });
        expect(h.state.calls[0].text).toBe('SELECT id FROM t WHERE a = @a AND b IN (@b_0, @b_1)');
        expect(h.state.calls[0].params).toEqual({ a: "'; DROP TABLE x; --", b_0: 1, b_1: 2 });
    });

    it('answers an error as a failed result, rolls back and closes the pool', async () => {
        script([[/FROM x/, { error: new Error("Invalid object name 'x'.") }]]);
        const result = await provider().executeAsync(ctx('SELECT * FROM x'));
        expect(result).toMatchObject({ success: false, error: "Invalid object name 'x'." });
        expect(h.state.log.at(-1)).toBe('ROLLBACK');
        expect(h.state.pools[0].closed).toBe(true);
    });
});

describe('cancel', () => {
    it('calls request.cancel() on the running request and closes the pool', async () => {
        script([[/WAITFOR_LONG/, { hang: true }]]);
        const controller = new AbortController();
        const running = provider().executeAsync(ctx('SELECT WAITFOR_LONG', { signal: controller.signal }));
        await vi.waitFor(() => expect(withText('WAITFOR_LONG')).toHaveLength(1));
        controller.abort(new Error('cancelled by the caller'));
        await expect(running).rejects.toThrow('cancelled by the caller');
        expect(h.state.requests[0]).toMatchObject({ canceled: true, cancelCalls: 1 });
        expect(h.state.pools[0].closed).toBe(true);
    });

    it('swallows a cancel that fails and still closes the pool', async () => {
        script([[/WAITFOR_LONG/, { hang: true }]]);
        h.state.cancelThrows = true;
        const controller = new AbortController();
        const running = provider().executeAsync(ctx('SELECT WAITFOR_LONG', { signal: controller.signal }));
        await vi.waitFor(() => expect(withText('WAITFOR_LONG')).toHaveLength(1));
        controller.abort();
        await expect(running).rejects.toThrow();
        expect(h.state.pools[0].closed).toBe(true);
    });

    it('also cancels a browse', async () => {
        script([[/pk_position/, { hang: true }]]);
        const controller = new AbortController();
        const running = provider().browseObjectAsync!(object('t'), { object: 't' }, undefined, op({ signal: controller.signal }));
        await vi.waitFor(() => expect(withText('pk_position')).toHaveLength(1));
        controller.abort();
        await expect(running).rejects.toThrow();
        expect(h.state.requests[0].cancelCalls).toBe(1);
        expect(h.state.pools[0].closed).toBe(true);
    });

    it('does not start when the signal is already aborted, and closes the pool', async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(provider().executeAsync(ctx('SELECT 1', { signal: controller.signal }))).rejects.toThrow();
        expect(h.state.pools.every((p) => p.closed)).toBe(true);
    });
});

describe('batches', () => {
    it('sends each statement as its own batch inside one transaction that is rolled back, every recordset a set', async () => {
        script([
            [/^SELECT 1/, { recordsets: [recordset([meta('a', 'int')], [[1]]), recordset([meta('b', 'int')], [[2]])] }],
            [/^INSERT/, { recordsets: [], rowsAffected: [2, 1] }],
        ]);
        const sets = await provider().executeBatchAsync!(ctx('x', { maxRows: 5 }), ['SELECT 1 AS a; SELECT 2 AS b', 'INSERT INTO t VALUES (1)']);
        expect(sets.map((s) => [s.columns, s.rows, s.affectedRows, s.statement])).toEqual([
            [['a'], [[1]], undefined, 'SELECT 1 AS a; SELECT 2 AS b'],
            [['b'], [[2]], undefined, 'SELECT 1 AS a; SELECT 2 AS b'],
            [[], [], 3, 'INSERT INTO t VALUES (1)'],
        ]);
        expect(h.state.log).toEqual(['BEGIN', 'SELECT 1 AS a; SELECT 2 AS b', 'INSERT INTO t VALUES (1)', 'ROLLBACK']);
        expect(h.state.pools).toHaveLength(1);
    });

    it('commits a writable script at the end', async () => {
        script([[/^INSERT/, { recordsets: [], rowsAffected: [1] }]]);
        const sets = await provider().executeBatchAsync!(ctx('x', { readOnly: false }), ['INSERT INTO t VALUES (1)', 'INSERT INTO t VALUES (2)']);
        expect(sets.map((s) => s.affectedRows)).toEqual([1, 1]);
        expect(h.state.log).toEqual(['BEGIN', 'INSERT INTO t VALUES (1)', 'INSERT INTO t VALUES (2)', 'COMMIT']);
    });

    it('throws the first failure naming the statement, with the sets that completed, and rolls back', async () => {
        script([
            [/^SELECT 1/, { recordsets: [recordset([meta('a', 'int')], [[1]])] }],
            [/BOOM/, { error: new Error("Incorrect syntax near 'BOOM'.") }],
        ]);
        const error = await provider().executeBatchAsync!(ctx('x', { readOnly: false }), ['SELECT 1 AS a', 'BOOM', 'SELECT 3']).catch((e) => e);
        expect(error.message).toBe("Statement 2 failed: Incorrect syntax near 'BOOM'.");
        expect(error.results).toHaveLength(1);
        expect(error.results[0]).toMatchObject({ columns: ['a'], rows: [[1]], statement: 'SELECT 1 AS a' });
        expect(h.state.log).toEqual(['BEGIN', 'SELECT 1 AS a', 'BOOM', 'ROLLBACK']);
    });
});

describe('explain', () => {
    const xml = `<?xml version="1.0"?><ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan" Version="1.5"><BatchSequence><Batch><Statements><StmtSimple StatementText="SELECT * FROM c JOIN o ON o.CustomerId = c.Id WHERE c.Id &gt; 1"><QueryPlan><RelOp NodeId="0" PhysicalOp="Nested Loops" LogicalOp="Inner Join" EstimateRows="12" EstimateIO="0" EstimateCPU="0.00004" AvgRowSize="40" EstimatedTotalSubtreeCost="0.0173" Parallel="0"><OutputList/><NestedLoops Optimized="0"><RelOp NodeId="1" PhysicalOp="Clustered Index Scan" LogicalOp="Clustered Index Scan" EstimateRows="4" EstimatedTotalSubtreeCost="0.0033" TableCardinality="4"><IndexScan Ordered="0"><Object Database="[demo]" Schema="[dbo]" Table="[Customers]" Index="[PK_Customers]" IndexKind="Clustered"/></IndexScan></RelOp><RelOp NodeId="2" PhysicalOp="Index Seek" LogicalOp="Index Seek" EstimateRows="3" EstimatedTotalSubtreeCost="0.0032"><IndexScan><Object Database="[demo]" Schema="[dbo]" Table="[Orders]" Index="[IX_Orders_Customer]"/><SeekPredicates><SeekPredicateNew><SeekKeys><Prefix ScanType="EQ"><RangeColumns><ColumnReference Column="CustomerId"/></RangeColumns></Prefix></SeekKeys></SeekPredicateNew></SeekPredicates></IndexScan></RelOp></NestedLoops></RelOp></QueryPlan></StmtSimple></Statements></Batch></BatchSequence></ShowPlanXML>`;

    it('turns SHOWPLAN_XML on in a batch of its own, sends the statement, turns it off, and builds the tree from the RelOps', async () => {
        script([[/FROM c JOIN o/, { recordsets: [recordset([meta('Microsoft SQL Server 2005 XML Showplan', 'xml')], [[xml]])] }]]);
        const result = await provider().explainAsync!(ctx('SELECT * FROM c JOIN o ON o.CustomerId = c.Id WHERE c.Id > 1'));
        expect(h.state.log).toEqual(['BEGIN', 'SET SHOWPLAN_XML ON', 'SELECT * FROM c JOIN o ON o.CustomerId = c.Id WHERE c.Id > 1', 'SET SHOWPLAN_XML OFF', 'ROLLBACK']);
        expect(new Set(h.state.calls.map((c) => c.pool)).size).toBe(1);
        expect(result.format).toBe('tree');
        expect(result.raw).toBe(xml);
        expect(result.plan).toMatchObject({ label: 'Nested Loops (Inner Join)', cost: 0.0173, rows: 12 });
        expect(result.plan!.children.map((c) => [c.label, c.cost, c.rows, c.detail])).toEqual([
            ['Clustered Index Scan', 0.0033, 4, 'dbo.Customers (PK_Customers)'],
            ['Index Seek', 0.0032, 3, 'dbo.Orders (IX_Orders_Customer)'],
        ]);
        expect(result.plan!.properties).toEqual([
            { name: 'EstimateIO', value: '0' },
            { name: 'EstimateCPU', value: '0.00004' },
            { name: 'AvgRowSize', value: '40' },
            { name: 'Parallel', value: '0' },
        ]);
    });

    it('turns the showplan option off even when the statement fails, binds parameters, and never runs the statement outside the option', async () => {
        script([[/FROM t/, { error: new Error("Invalid object name 't'.") }]]);
        await expect(provider().explainAsync!({ ...ctx('SELECT * FROM t WHERE a = @a'), parameters: { a: 1 } })).rejects.toThrow("Invalid object name 't'.");
        // A batch takes no parameters: the names are declared in front of the statement (the plan needs their types, not their values)
        expect(h.state.log).toEqual(['BEGIN', 'SET SHOWPLAN_XML ON', 'DECLARE @a bigint;\nSELECT * FROM t WHERE a = @a', 'SET SHOWPLAN_XML OFF', 'ROLLBACK']);
        expect(withText('FROM t')[0].params).toEqual({});
    });

    it('explain with parameters (unconfirmed item c): the statement is sent only between SHOWPLAN_XML ON and OFF, and never when ON fails', async () => {
        script([[/UPDATE t/, { recordsets: [recordset([meta('plan', 'xml')], [['<ShowPlanXML/>']])] }]]);
        await provider().explainAsync!({ ...ctx('UPDATE t SET a = @a WHERE b = @b', { readOnly: false }), parameters: { a: 1, b: 'x' } });
        const log = h.state.log;
        const at = log.indexOf('DECLARE @a bigint, @b nvarchar(max);\nUPDATE t SET a = @a WHERE b = @b');
        expect(at).toBeGreaterThan(0);
        expect(log.indexOf('SET SHOWPLAN_XML ON')).toBeLessThan(at);
        expect(at).toBeLessThan(log.indexOf('SET SHOWPLAN_XML OFF'));
        expect(log.filter((t) => t.includes('UPDATE t'))).toHaveLength(1);
        expect(log.at(-1)).toBe('ROLLBACK');
        // the option could not be turned on: nothing else is sent, and the transaction is rolled back
        h.state.log = [];
        script([[/SHOWPLAN_XML ON/, { error: new Error('SHOWPLAN permission denied') }]]);
        await expect(provider().explainAsync!({ ...ctx('DELETE FROM t WHERE a = @a'), parameters: { a: 1 } })).rejects.toThrow('SHOWPLAN permission denied');
        expect(h.state.log).toEqual(['BEGIN', 'SET SHOWPLAN_XML ON', 'ROLLBACK']);
    });

    it('answers the XML as text when it holds no operator', async () => {
        const odd = '<ShowPlanXML><BatchSequence/></ShowPlanXML>';
        script([[/FROM t/, { recordsets: [recordset([meta('plan', 'xml')], [[odd]])] }]]);
        const result = await provider().explainAsync!(ctx('SELECT * FROM t'));
        expect(result).toEqual({ format: 'text', text: odd, raw: odd });
    });

    it('answers several top operators under one node', async () => {
        const two = '<ShowPlanXML><RelOp PhysicalOp="Table Scan" LogicalOp="Table Scan" EstimateRows="1" EstimatedTotalSubtreeCost="1"/><RelOp PhysicalOp="Index Seek" LogicalOp="Index Seek" EstimateRows="2" EstimatedTotalSubtreeCost="2"/></ShowPlanXML>';
        script([[/FROM t/, { recordsets: [recordset([meta('plan', 'xml')], [[two]])] }]]);
        const result = await provider().explainAsync!(ctx('SELECT * FROM t'));
        expect(result.plan!.label).toBe('Query plan');
        expect(result.plan!.children.map((c) => c.label)).toEqual(['Table Scan', 'Index Seek']);
    });
});

describe('export', () => {
    it('hands over chunks of 500 rows, pausing the request while the receiver works', async () => {
        script([[/FROM t/, { recordsets: [recordset([meta('id', 'int'), meta('label', 'nvarchar', { length: 20 })], Array.from({ length: 1200 }, (_, i) => [i, `row ${i}`]))] }]]);
        const events: string[] = [];
        const sizes: number[] = [];
        await provider().exportRowsAsync!(ctx('SELECT id, label FROM t', { maxRows: 100_000 }), async (columns, rows) => {
            expect(columns).toEqual(['id', 'label']);
            sizes.push(rows.length);
            events.push(`start ${sizes.length}`);
            const emitted = h.state.requests[0].emitted;
            // Every full chunk pauses the request; the last, short one is sent after the request ended
            expect(h.state.requests[0].paused).toBeGreaterThanOrEqual(Math.min(sizes.length, 2));
            await new Promise((resolve) => setTimeout(resolve, 15));
            // Paused while the receiver worked: no row came in meanwhile
            expect(h.state.requests[0].emitted).toBe(emitted);
            events.push(`end ${sizes.length}`);
        });
        expect(sizes).toEqual([500, 500, 200]);
        expect(events).toEqual(['start 1', 'end 1', 'start 2', 'end 2', 'start 3', 'end 3']);
        expect(h.state.requests[0].resumed).toBe(2);
        expect(h.state.log.at(-1)).toBe('ROLLBACK');
    });

    it('stops after maxRows + 1 rows by cancelling', async () => {
        script([[/FROM t/, { recordsets: [{ columns: [meta('id', 'int')], rows: [], iterator: counting(1_000_000, (i) => [i]) }] }]]);
        let total = 0;
        await provider().exportRowsAsync!(ctx('SELECT id FROM t', { maxRows: 600 }), async (_c, rows) => void (total += rows.length));
        expect(total).toBe(601);
        expect(h.state.requests[0]).toMatchObject({ cancelCalls: 1, emitted: 601 });
    });

    it('stops on abort and cancels the request', async () => {
        script([[/FROM t/, { recordsets: [{ columns: [meta('id', 'int')], rows: [], iterator: counting(1_000_000, (i) => [i]) }] }]]);
        const controller = new AbortController();
        const running = provider().exportRowsAsync!(ctx('SELECT id FROM t', { maxRows: 100_000, signal: controller.signal }), async () => {
            controller.abort();
            await new Promise((resolve) => setTimeout(resolve, 5));
        });
        await expect(running).rejects.toThrow();
        expect(h.state.requests[0].cancelCalls).toBeGreaterThanOrEqual(1);
        expect(h.state.pools[0].closed).toBe(true);
    });

    it('reads only the first recordset of a batch, and refuses a statement that returns no rows', async () => {
        script([[/FROM t/, { recordsets: [recordset([meta('a', 'int')], [[1]]), recordset([meta('b', 'int')], [[2]])] }]]);
        const seen: unknown[][] = [];
        await provider().exportRowsAsync!(ctx('SELECT a FROM t; SELECT b FROM t', { maxRows: 10 }), async (_c, rows) => void seen.push(...(rows as unknown[][])));
        expect(seen).toEqual([[1]]);
        script([[/DELETE/, { recordsets: [], rowsAffected: [1] }]]);
        await expect(provider().exportRowsAsync!(ctx('DELETE FROM t', { readOnly: false, maxRows: 10 }), async () => undefined)).rejects.toThrow('Only a query that returns rows can be exported');
    });
});

describe('through the routes', () => {
    let dir: string;
    let cli: CliServerResult;

    beforeAll(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-ms-routes-'));
        cli = createCliServer({
            dataDir: dir,
            allowAnonymousAdmin: true,
            configure: (b) => {
                b.addDataExplorerProvider(provider(), options({ name: 'ms', maxRows: 1000, timeout: 30_000 }));
            },
        });
        await cli.serverPlugins.ready();
    });

    afterAll(() => {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    beforeEach(() => {
        const schemaNames = ['schema_name', 'table_name', 'kind', 'column_name', 'type_name', 'max_length', 'precision', 'scale', 'is_nullable', 'is_primary'];
        script([
            [/FROM sys\.objects o\s+JOIN sys\.schemas s ON s\.schema_id = o\.schema_id\s+LEFT JOIN sys\.columns/, {
                recordsets: [catalogSet(schemaNames, [
                    { schema_name: 'dbo', table_name: 'order items', kind: 'U ', column_name: 'Id', type_name: 'int', max_length: 4, precision: 10, scale: 0, is_nullable: 0, is_primary: 1 },
                    { schema_name: 'sales', table_name: 'Orders', kind: 'U ', column_name: 'Id', type_name: 'bigint', max_length: 8, precision: 19, scale: 0, is_nullable: 0, is_primary: 1 },
                ])],
            }],
            [/o\.type AS kind, CAST\(ep\.value/, { recordsets: [catalogSet(['kind', 'comment', 'definition'], [{ kind: 'U ', comment: null, definition: null }])] }],
            [/FROM sys\.columns c\s+JOIN sys\.objects o ON o\.object_id = c\.object_id\s+JOIN sys\.schemas s ON s\.schema_id = o\.schema_id\s+JOIN sys\.types/, {
                recordsets: [catalogSet(['name', 'type_name', 'max_length', 'precision', 'scale', 'is_nullable', 'is_identity', 'is_computed', 'is_persisted', 'default_value'], [{ name: 'Id', type_name: 'bigint', max_length: 8, precision: 19, scale: 0, is_nullable: 0, is_identity: 0, is_computed: 0, is_persisted: null, default_value: null }])],
            }],
            [/FROM sys\.indexes i/, { recordsets: [catalogSet(['index_name', 'is_unique', 'is_primary_key', 'type_desc', 'column_name'], [{ index_name: 'PK_Orders', is_unique: 1, is_primary_key: 1, type_desc: 'CLUSTERED', column_name: 'Id' }])] }],
            [/pk_position/, { recordsets: [catalogSet(['name', 'pk_position'], [{ name: 'Id', pk_position: 1 }])] }],
            [/SUM\(ps\.row_count\)/, { recordsets: [catalogSet(['estimated_rows'], [{ estimated_rows: 2 }])] }],
            [/COUNT_BIG/, { recordsets: [catalogSet(['n'], [{ n: '2' }])] }],
            [/OFFSET @p1 ROWS/, { recordsets: [recordset([meta('Id', 'bigint')], [['9007199254740993'], ['2']])] }],
            [/SHOWPLAN/, {}],
            [/SELECT \* FROM Orders/, { recordsets: [recordset([meta('plan', 'xml')], [['<ShowPlanXML><RelOp PhysicalOp="Clustered Index Scan" LogicalOp="Clustered Index Scan" EstimateRows="2" EstimatedTotalSubtreeCost="0.5"><IndexScan><Object Schema="[sales]" Table="[Orders]" Index="[PK_Orders]"/></IndexScan></RelOp></ShowPlanXML>']])] }],
            [/^SELECT 1 AS a/, { recordsets: [recordset([meta('a', 'int'), meta('b', 'int')], [[1, 2]])] }],
        ]);
    });

    it('lists the source with the namespace term "schema"', async () => {
        const res = await request(cli.app).get(`${DE}/sources`).expect(200);
        expect(res.body.find((x: { name: string }) => x.name === 'ms').terms).toEqual({ object: 'table', field: 'column', namespace: 'schema' });
    });

    it('lists the objects with their namespaces and describes and browses a schema-qualified one', async () => {
        const objects = (await request(cli.app).get(`${DE}/objects?source=ms`).expect(200)).body;
        expect(objects.items.map((o: { name: string; namespace: string }) => [o.name, o.namespace])).toEqual([['order items', 'dbo'], ['sales.Orders', 'sales']]);
        const described = (await request(cli.app).get(`${DE}/objects/describe?source=ms&object=${encodeURIComponent('sales.Orders')}`).expect(200)).body;
        expect(described.fields[0]).toMatchObject({ name: 'Id', key: 'primary' });
        expect(h.state.calls.some((c) => c.params.p1 === 'sales' && c.params.p2 === 'Orders')).toBe(true);
        const browsed = (await request(cli.app).post(`${DE}/objects/browse`).send({ source: 'ms', object: 'sales.Orders', size: 2 }).expect(200)).body;
        expect(browsed).toMatchObject({ success: true, columns: ['Id'], columnTypes: ['bigint'], rows: [['9007199254740993'], ['2']], total: 2 });
        expect((await request(cli.app).post(`${DE}/objects/browse`).send({ source: 'ms', object: 'x]; DROP TABLE y; --' })).status).toBe(404);
    });

    it('explains and executes two statements on one connection', async () => {
        const explained = (await request(cli.app).post(`${DE}/explain`).send({ source: 'ms', query: 'SELECT * FROM Orders' }).expect(200)).body;
        expect(explained).toMatchObject({ source: 'ms', format: 'tree', plan: { label: 'Clustered Index Scan', cost: 0.5, rows: 2, detail: 'sales.Orders (PK_Orders)' } });
        h.state.calls = [];
        h.state.pools = [];
        const res = (await request(cli.app).post(`${DE}/execute`).send({ source: 'ms', query: 'SELECT 1 AS a, 2 AS b; SELECT 1 AS a, 2 AS b' }).expect(200)).body;
        expect(res.success).toBe(true);
        expect(res.results).toHaveLength(2);
        expect(res.results[1]).toMatchObject({ columns: ['a', 'b'], rows: [[1, 2]] });
        expect(new Set(h.state.calls.map((c) => c.pool)).size).toBe(1);
    });
});

describe('relations', () => {
    const columns = catalogSet(['schema_name', 'table_name', 'kind', 'column_name', 'type_name', 'max_length', 'precision', 'scale', 'is_nullable'], [
        { schema_name: 'dbo', table_name: 'Customers', kind: 'U ', column_name: 'Id', type_name: 'int', max_length: 4, precision: 10, scale: 0, is_nullable: 0 },
        { schema_name: 'dbo', table_name: 'Customers', kind: 'U ', column_name: 'Email', type_name: 'nvarchar', max_length: 160, precision: 0, scale: 0, is_nullable: 1 },
        { schema_name: 'sales', table_name: 'Orders', kind: 'U ', column_name: 'Id', type_name: 'bigint', max_length: 8, precision: 19, scale: 0, is_nullable: 0 },
        { schema_name: 'sales', table_name: 'Orders', kind: 'U ', column_name: 'CustomerId', type_name: 'int', max_length: 4, precision: 10, scale: 0, is_nullable: 1 },
        { schema_name: 'sales', table_name: 'Orders', kind: 'U ', column_name: 'ParentId', type_name: 'bigint', max_length: 8, precision: 19, scale: 0, is_nullable: 1 },
        { schema_name: 'sales', table_name: 'Lines', kind: 'U ', column_name: 'OrderId', type_name: 'bigint', max_length: 8, precision: 19, scale: 0, is_nullable: 0 },
        { schema_name: 'sales', table_name: 'Lines', kind: 'U ', column_name: 'Line', type_name: 'int', max_length: 4, precision: 10, scale: 0, is_nullable: 0 },
        { schema_name: 'sales', table_name: 'V_Big', kind: 'V ', column_name: 'Id', type_name: 'bigint', max_length: 8, precision: 19, scale: 0, is_nullable: 1 },
    ]);
    const keys = catalogSet(['schema_name', 'table_name', 'index_name', 'is_primary_key', 'column_name'], [
        { schema_name: 'dbo', table_name: 'Customers', index_name: 'PK_Customers', is_primary_key: 1, column_name: 'Id' },
        { schema_name: 'dbo', table_name: 'Customers', index_name: 'UQ_Email', is_primary_key: 0, column_name: 'Email' },
        { schema_name: 'sales', table_name: 'Orders', index_name: 'PK_Orders', is_primary_key: 1, column_name: 'Id' },
        { schema_name: 'sales', table_name: 'Orders', index_name: 'UQ_Pair', is_primary_key: 0, column_name: 'CustomerId' },
        { schema_name: 'sales', table_name: 'Orders', index_name: 'UQ_Pair', is_primary_key: 0, column_name: 'ParentId' },
        { schema_name: 'sales', table_name: 'Lines', index_name: 'PK_Lines', is_primary_key: 1, column_name: 'OrderId' },
        { schema_name: 'sales', table_name: 'Lines', index_name: 'PK_Lines', is_primary_key: 1, column_name: 'Line' },
    ]);
    const foreignKeys = catalogSet(['schema_name', 'table_name', 'name', 'column_name', 'ref_schema', 'ref_table', 'ref_column', 'on_delete', 'on_update'], [
        { schema_name: 'sales', table_name: 'Lines', name: 'FK_Lines_Orders', column_name: 'OrderId', ref_schema: 'sales', ref_table: 'Orders', ref_column: 'Id', on_delete: 'CASCADE', on_update: 'NO_ACTION' },
        { schema_name: 'sales', table_name: 'Orders', name: 'FK_Orders_Customers', column_name: 'CustomerId', ref_schema: 'dbo', ref_table: 'Customers', ref_column: 'Id', on_delete: 'SET_NULL', on_update: 'NO_ACTION' },
        { schema_name: 'sales', table_name: 'Orders', name: 'FK_Orders_Parent', column_name: 'ParentId', ref_schema: 'sales', ref_table: 'Orders', ref_column: 'Id', on_delete: 'SET_DEFAULT', on_update: 'CASCADE' },
    ]);
    const relationsScript = (): void =>
        script([
            [/FROM sys\.objects o\s+JOIN sys\.schemas s ON s\.schema_id = o\.schema_id\s+LEFT JOIN sys\.columns c/, { recordsets: [columns] }],
            [/FROM sys\.indexes i\s+JOIN sys\.objects o/, { recordsets: [keys] }],
            [/FROM sys\.foreign_keys fk/, { recordsets: [foreignKeys] }],
        ]);

    it('reads three catalog queries inside a rolled-back transaction with the schema bound (null for all)', async () => {
        relationsScript();
        await provider().listRelationsAsync!({}, op());
        expect(h.state.calls).toHaveLength(3);
        for (const call of h.state.calls) {
            expect(call.params).toEqual({ p1: null });
            expect(call.via).toBe('transaction');
            expect(call.text).toContain('@p1 IS NULL OR s.name = @p1');
            expect(call.text).not.toMatch(/Orders|Customers/);
        }
        expect(h.state.log[0]).toBe('BEGIN');
        expect(h.state.log.at(-1)).toBe('ROLLBACK');
        h.state.calls = [];
        await provider().listRelationsAsync!({ namespace: 'sales' }, op());
        for (const call of h.state.calls) expect(call.params).toEqual({ p1: 'sales' });
    });

    it('names default-schema objects bare, marks the keys, keeps composite keys and a self reference, and reads the rules', async () => {
        relationsScript();
        const { objects, relations } = await provider().listRelationsAsync!({}, op());
        expect(objects.map((o) => [o.name, o.namespace, o.type])).toEqual([['Customers', 'dbo', 'table'], ['sales.Orders', 'sales', 'table'], ['sales.Lines', 'sales', 'table'], ['sales.V_Big', 'sales', 'view']]);
        const keyOf = (o: string, f: string) => objects.find((x) => x.name === o)!.fields.find((x) => x.name === f)!.key;
        expect(keyOf('Customers', 'Id')).toBe('primary');
        expect(keyOf('Customers', 'Email')).toBe('unique');
        expect(keyOf('sales.Lines', 'Line')).toBe('primary');
        expect(keyOf('sales.Orders', 'ParentId')).toBe('foreign');
        expect(objects[0].fields[1]).toEqual({ name: 'Email', type: 'nvarchar(80)', nullable: true, key: 'unique' });
        expect(relations).toEqual([
            { name: 'FK_Lines_Orders', from: { object: 'sales.Lines', fields: ['OrderId'] }, to: { object: 'sales.Orders', fields: ['Id'] }, onDelete: 'cascade', onUpdate: 'no action' },
            { name: 'FK_Orders_Customers', from: { object: 'sales.Orders', fields: ['CustomerId'] }, to: { object: 'Customers', fields: ['Id'] }, onDelete: 'set null', onUpdate: 'no action' },
            { name: 'FK_Orders_Parent', from: { object: 'sales.Orders', fields: ['ParentId'] }, to: { object: 'sales.Orders', fields: ['Id'] }, onDelete: 'set default', onUpdate: 'cascade' },
        ]);
    });
});

describe('access', () => {
    const identity = (extra: Record<string, unknown> = {}) =>
        catalogSet(['login_name', 'user_name', 'db', 'is_sysadmin', 'is_db_owner', 'version'], [{ login_name: 'it_rel_ro', user_name: 'it_rel_ro', db: 'shop', is_sysadmin: 0, is_db_owner: 0, version: '16.0.4135.4', ...extra }]);
    const permissions = (...names: string[]) => catalogSet(['permission_name'], names.map((permission_name) => ({ permission_name })));
    const perms = (schema: string, table: string, verbs: string[]) => ({
        schema_name: schema,
        table_name: table,
        ...Object.fromEntries(['select', 'insert', 'update', 'delete', 'references', 'alter', 'control'].map((v) => [`can_${v}`, verbs.includes(v) ? 1 : 0])),
    });
    const objectColumns = ['schema_name', 'table_name', 'can_select', 'can_insert', 'can_update', 'can_delete', 'can_references', 'can_alter', 'can_control'];
    const listed = (...names: [string, string][]): DataExplorerObject[] => names.map(([name, namespace]) => ({ name: namespace === 'dbo' ? name : `${namespace}.${name}`, namespace, label: name, type: 'table' }));
    const accessScript = (over: { identity?: Answer | Error; permissions?: string[] | Error; roles?: string[]; objects?: Record<string, unknown>[] | Error; grants?: Record<string, unknown>[] } = {}): void =>
        script([
            [/SUSER_SNAME\(\)/, () => (over.identity instanceof Error ? { error: over.identity } : { recordsets: [identity()] })],
            [/fn_my_permissions/, () => (over.permissions instanceof Error ? { error: over.permissions } : { recordsets: [permissions(...(over.permissions ?? []))] })],
            [/sys\.database_role_members/, { recordsets: [catalogSet(['role_name'], (over.roles ?? []).map((role_name) => ({ role_name })))] }],
            [/HAS_PERMS_BY_NAME/, () => (over.objects instanceof Error ? { error: over.objects } : { recordsets: [catalogSet(objectColumns, over.objects ?? [])] })],
            [/sys\.database_permissions/, { recordsets: [catalogSet(['state', 'permission', 'class_desc', 'schema_name', 'object_name', 'grantee'], over.grants ?? [])] }],
        ]);
    /** The server's request: `allowed` lets the given objects through (all when none are given). */
    const access = (...names: [string, string][]) =>
        provider().describeAccessAsync!({ objects: async () => listed(...names), allowed: (o) => names.length === 0 || listed(...names).some((l) => l.name === o.name) }, op());

    it('reads the login, the database permissions, the roles and the permissions per table with no name spliced', async () => {
        accessScript({
            permissions: ['CONNECT', 'SELECT'],
            roles: ['db_datareader'],
            objects: [perms('dbo', 'Customers', ['select', 'references']), perms('sales', 'Orders', ['select']), perms('sales', 'Hidden', ['select'])],
            grants: [{ state: 'GRANT', permission: 'SELECT', class_desc: 'DATABASE', schema_name: null, object_name: null, grantee: 'db_datareader' }, { state: 'DENY', permission: 'DELETE', class_desc: 'OBJECT_OR_COLUMN', schema_name: 'sales', object_name: 'Orders', grantee: 'it_rel_ro' }],
        });
        const result = await access(['Customers', 'dbo'], ['Orders', 'sales']);
        expect(h.state.calls).toHaveLength(5);
        expect(h.state.calls[0].text).toContain("IS_SRVROLEMEMBER('sysadmin')");
        expect(h.state.calls[1].text).toContain("fn_my_permissions(NULL, 'DATABASE')");
        expect(h.state.calls[3].text).toContain('HAS_PERMS_BY_NAME');
        for (const call of h.state.calls) expect(call.text).not.toMatch(/Customers|Orders/);
        expect(result.account).toEqual({ name: 'it_rel_ro', database: 'shop', superuser: false });
        expect(result.server).toEqual({ product: 'SQL Server', version: '16.0.4135.4' });
        expect(result.roles).toEqual(['db_datareader']);
        // only the listed objects are reported, named as /objects names them
        expect(result.objects).toEqual([
            { object: 'Customers', namespace: 'dbo', privileges: ['select', 'references'] },
            { object: 'sales.Orders', namespace: 'sales', privileges: ['select'] },
        ]);
        expect(result.summary).toEqual({ read: 'all', write: 'none', ddl: 'no', admin: 'no' });
        expect(result.grants).toEqual(['GRANT SELECT TO [db_datareader]', 'DENY DELETE ON [sales].[Orders] TO [it_rel_ro]']);
    });

    it('says write some and read some for mixed permissions', async () => {
        accessScript({ objects: [perms('dbo', 'Customers', ['select', 'insert']), perms('dbo', 'Orders', [])] });
        const result = await access(['Customers', 'dbo'], ['Orders', 'dbo']);
        expect(result.summary).toMatchObject({ read: 'some', write: 'some' });
    });

    it('treats a sysadmin or db_owner as everything, also with no listed object', async () => {
        script([
            [/SUSER_SNAME\(\)/, { recordsets: [identity({ login_name: 'sa', user_name: 'dbo', is_sysadmin: 1, is_db_owner: 1 })] }],
        ]);
        const result = await access();
        expect(result.summary).toEqual({ read: 'all', write: 'all', ddl: 'yes', admin: 'yes' });
        expect(result.account).toMatchObject({ name: 'sa', superuser: true });
        expect(result.roles).toEqual(['sysadmin']);
    });

    it('decides ddl and admin from the database permissions and from ALTER or CONTROL on a table', async () => {
        accessScript({ permissions: ['CREATE TABLE', 'CONNECT'] });
        expect((await access()).summary).toMatchObject({ ddl: 'yes', admin: 'no' });
        accessScript({ permissions: ['CONTROL'] });
        expect((await access()).summary).toMatchObject({ ddl: 'yes', admin: 'yes' });
        accessScript({ permissions: ['CONNECT'], objects: [perms('dbo', 'Customers', ['select', 'alter'])] });
        expect((await access(['Customers', 'dbo'])).summary).toMatchObject({ ddl: 'yes', admin: 'no' });
        accessScript({ permissions: ['CONNECT'] });
        expect((await access()).summary).toMatchObject({ ddl: 'no', admin: 'no' });
    });

    it('degrades a failing catalog call to unknown and a note instead of failing', async () => {
        accessScript({ objects: new Error('The SELECT permission was denied on the object') });
        const result = await access(['Customers', 'dbo']);
        expect(result.summary).toMatchObject({ read: 'unknown', write: 'unknown' });
        expect(result.objects).toEqual([]);
        expect(result.notes).toEqual(['Could not read the object permissions: The SELECT permission was denied on the object']);
        accessScript({ permissions: new Error('denied') });
        const noPermissions = await access();
        expect(noPermissions.summary).toMatchObject({ ddl: 'unknown', admin: 'unknown' });
    });
});

describe('decimal and money values are exact text (finding 5) and a cut at the cap does not skip later statements (finding 6)', () => {
    const typed = (name: string, type: string, pk = 0, precision = 0, scale = 0) => ({ name, pk_position: pk, type_name: type, precision, scale });
    const catalog = (rows: Record<string, unknown>[]) => catalogSet(['name', 'pk_position', 'type_name', 'precision', 'scale'], rows);

    it('browse casts decimal, numeric, money and smallmoney columns to text in the statement, sorts the column and keeps the column types', async () => {
        script([
            [/pk_position/, { recordsets: [catalog([typed('Id', 'int', 1), typed('Price', 'decimal', 0, 38, 2), typed('Cash', 'money', 0, 19, 4), typed('Small', 'smallmoney', 0, 10, 4), typed('Name', 'nvarchar')])] }],
            [/SELECT SUM\(ps\.row_count\)/, { recordsets: [catalogSet(['estimated_rows'], [{ estimated_rows: 1 }])] }],
            [/SELECT COUNT_BIG\(\*\)/, { recordsets: [catalogSet(['n'], [{ n: '1' }])] }],
            [/OFFSET @p1 ROWS/, { recordsets: [recordset([meta('Id', 'int'), meta('Price', 'varchar', { length: 64 }), meta('Cash', 'varchar', { length: 40 }), meta('Small', 'varchar', { length: 64 }), meta('Name', 'nvarchar', { length: 20 })], [[1, '12345678901234567890123456789012345.89', '922337203685477.5807', '214748.3647', 'x']])] }],
        ]);
        const result = await provider().browseObjectAsync!(object('t'), { object: 't', sort: { field: 'Price', descending: true } }, undefined, op());
        const text = withText('OFFSET @p1 ROWS')[0].text;
        expect(text).toBe(
            'SELECT [qcli_t].[Id], CAST([qcli_t].[Price] AS varchar(64)) AS [Price], CONVERT(varchar(40), [qcli_t].[Cash], 2) AS [Cash], CONVERT(varchar(40), [qcli_t].[Small], 2) AS [Small], [qcli_t].[Name] ' +
                'FROM [dbo].[t] AS [qcli_t] ORDER BY [qcli_t].[Price] DESC, [qcli_t].[Id] ASC OFFSET @p1 ROWS FETCH NEXT @p2 ROWS ONLY',
        );
        expect(result.rows).toEqual([[1, '12345678901234567890123456789012345.89', '922337203685477.5807', '214748.3647', 'x']]);
        expect(result.columnTypes).toEqual(['int', 'decimal(38,2)', 'money', 'smallmoney', 'nvarchar(10)']);
    });

    it('browse of a table without decimal columns keeps its statement as it was', async () => {
        script([
            [/pk_position/, { recordsets: [catalog([typed('Id', 'int', 1), typed('Name', 'nvarchar')])] }],
            [/SELECT SUM\(ps\.row_count\)/, { recordsets: [catalogSet(['estimated_rows'], [{ estimated_rows: 1 }])] }],
            [/SELECT COUNT_BIG\(\*\)/, { recordsets: [catalogSet(['n'], [{ n: '1' }])] }],
            [/OFFSET @p1 ROWS/, { recordsets: [recordset([meta('Id', 'int'), meta('Name', 'nvarchar')], [[1, 'x']])] }],
        ]);
        await provider().browseObjectAsync!(object('t'), { object: 't' }, undefined, op());
        expect(withText('OFFSET @p1 ROWS')[0].text).toBe('SELECT * FROM [dbo].[t] ORDER BY [Id] ASC OFFSET @p1 ROWS FETCH NEXT @p2 ROWS ONLY');
    });

    it('a query result carries decimal and money numbers as text with the column scale, and says which columns may have lost digits', async () => {
        script([[/SELECT d/, { recordsets: [recordset([meta('a', 'decimal', { precision: 38, scale: 2 }), meta('b', 'money'), meta('c', 'decimal', { precision: 10, scale: 3 }), meta('e', 'numeric', { precision: 30, scale: 0 })], [[12345678901234568, 5, 1.5, 1e25]])] }]]);
        const result = await provider().executeAsync(ctx('SELECT d'));
        expect(result.rows).toEqual([['12345678901234568.00', '5.0000', '1.500', '10000000000000000905969664']]);
        expect(result.messages).toHaveLength(1);
        expect(result.messages![0]).toMatch(/decimal\(38,2\), money, numeric\(30,0\) may have lost digits/);
        expect(result.messages![0]).not.toMatch(/decimal\(10,3\)/);
        expect(decimalText(0.1 + 0.2, 2)).toBe('0.30');
        expect(inexactDecimalNotice([meta('c', 'decimal', { precision: 15, scale: 2 }), meta('s', 'smallmoney')])).toBeUndefined();
    });

    it('does not cancel a batch at the cap: the rows past it are dropped and the statement after it runs', async () => {
        script([
            [/FROM big/, { recordsets: [recordset([meta('n', 'int')], Array.from({ length: 50 }, (_, i) => [i])), recordset([meta('m', 'int')], [[1], [2]])] }],
        ]);
        const result = await provider().executeAsync({ ...ctx('SELECT n FROM big\nUPDATE t SET x = 1', { readOnly: false }), maxRows: 5 });
        expect(result.success).toBe(true);
        expect(h.state.requests[0]).toMatchObject({ canceled: false, emitted: 52 });
        const sets = result.results!;
        expect(sets.map((x) => x.rowCount)).toEqual([6, 2]);
    });

    it('still cancels a lone SELECT at the cap (nothing runs after it), and recognises it', async () => {
        script([[/FROM big/, { recordsets: [recordset([meta('n', 'int')], Array.from({ length: 50 }, (_, i) => [i]))] }]]);
        const result = await provider().executeAsync({ ...ctx('SELECT n FROM big ORDER BY n OFFSET 0 ROWS FETCH NEXT 40 ROWS ONLY;'), maxRows: 5 });
        expect(result.rowCount).toBe(6);
        expect(h.state.requests[0].canceled).toBe(true);
        for (const text of ['SELECT 1', 'SELECT a, (SELECT 1) FROM t WHERE x IN (SELECT y FROM u)', 'select * from big;']) expect(isSingleSelect(text), text).toBe(true);
        for (const text of ['SELECT 1; SELECT 2', 'SELECT 1 SELECT 2', 'SELECT * FROM big\nUPDATE t SET x = 1', 'SELECT 1 UNION SELECT 2', 'UPDATE t SET x = 1', 'SELECT 1 EXEC p', 'SELECT * INTO c FROM t INSERT t2 VALUES (1)', '-- c\nWITH c AS (SELECT 1) SELECT * FROM c', 'SELECT 1; DROP TABLE t']) {
            expect(isSingleSelect(text), text).toBe(false);
        }
    });
});

describe('exact numeric parameters (coordinator item C)', () => {
    it('casts the text the driver sends to bigint or decimal(38,s) on the server, since tedious sends a decimal parameter through parseFloat', async () => {
        const { exactNumericParameters } = await import('@qodalis/cli-server-abstractions');
        script([[/FROM t/, { recordsets: [recordset([meta('n', 'int')], [[1]])] }]]);
        const parameters = exactNumericParameters({ big: '9007199254740993', dec: '12345678901234567890.25', n: 5 }, { big: 'integer', dec: 'decimal', n: 'integer' }, 'mssql');
        await provider().executeAsync({ ...ctx('SELECT n FROM t WHERE a = @big AND b = @dec AND c = @n'), parameters });
        const call = withText('FROM t')[0];
        expect(call.text).toBe('SELECT n FROM t WHERE a = CAST(@big AS bigint) AND b = CAST(@dec AS decimal(38,2)) AND c = @n');
        expect(call.params).toEqual({ big: '9007199254740993', dec: '12345678901234567890.25', n: 5 });
    });
});
