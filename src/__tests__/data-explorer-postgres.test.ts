/**
 * The PostgreSQL data explorer provider's workbench operations (namespaces, describe, browse, count, execute with the
 * row cap, cancel, batches, explain, export), with the `pg` driver replaced by a fake that records every statement and
 * its parameters and answers canned results. Nothing here connects to a database.
 */
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';

const h = vi.hoisted(() => {
    interface Call {
        client: number;
        text: string;
        values?: unknown[];
        rowMode?: string;
        queryMode?: string;
    }
    const state = {
        calls: [] as Call[],
        clients: [] as { index: number; processID: number; ended: boolean; config: unknown; onEnd?: () => void }[],
        respond: (_call: Call, _client: unknown): unknown => ({ fields: [], rows: [] }),
        connectFail: undefined as ((index: number) => Error | undefined) | undefined,
        /** Rows each `Execute` of a capped read asked for, and how many rows the fake server sent in all. */
        executes: [] as number[],
        sent: 0,
        /** Set by a test: the fake server throws when a read pulls more rows than this. */
        maxPull: undefined as number | undefined,
    };
    return { state };
});

vi.mock('pg', () => {
    /** The part of the driver's Query the provider's capped read builds on: it answers `Execute` page by page. */
    class Query {
        text: string;
        values?: unknown[];
        rows?: number;
        rowMode?: string;
        queryMode?: string;
        _result: { fields: unknown[]; rows: unknown[]; rowCount: number | null } = { fields: [], rows: [], rowCount: null };
        constructor(config: { text: string; values?: unknown[]; rows?: number; rowMode?: string; queryMode?: string }) {
            Object.assign(this, config);
        }
        handleDataRow(message: { row: unknown }): void {
            this._result.rows.push(message.row);
        }
        handlePortalSuspended(connection: { execute(o: { rows?: number }): void }): void {
            connection.execute({ rows: this.rows });
        }
    }
    class Client {
        index: number;
        processID: number;
        ended = false;
        config: unknown;
        onEnd?: () => void;
        constructor(config: unknown) {
            this.config = config;
            this.index = h.state.clients.length;
            this.processID = 1000 + this.index;
            h.state.clients.push(this);
        }
        async connect(): Promise<void> {
            const error = h.state.connectFail?.(this.index);
            if (error) throw error;
        }
        async query(q: string | { text: string; values?: unknown[]; rowMode?: string; queryMode?: string }, values?: unknown[] | ((error: Error | null, result?: unknown) => void)): Promise<unknown> {
            if (q instanceof Query) {
                // like the driver: a Query object answers itself, the result comes through the callback
                const done = values as (error: Error | null, result?: unknown) => void;
                if (typeof done !== 'function') throw new Error('a Query object must be run with a callback: the driver does not return a promise for it');
                this.portal(q).then((result) => done(null, result), (error) => done(error));
                return q;
            }
            const call =
                typeof q === 'string'
                    ? { client: this.index, text: q, values: values as unknown[] | undefined }
                    : { client: this.index, text: q.text, values: q.values ?? (values as unknown[] | undefined), rowMode: q.rowMode, queryMode: q.queryMode };
            h.state.calls.push(call);
            return h.state.respond(call, this);
        }
        /** A read through `Execute` with a row limit: the canned answer is sent page by page, until the driver syncs. */
        private portal(q: Query): Promise<unknown> {
            const call = { client: this.index, text: q.text, values: q.values, rowMode: q.rowMode, queryMode: q.queryMode };
            h.state.calls.push(call);
            const answer = h.state.respond(call, this) as { fields?: unknown[]; rows?: unknown[]; rowCount?: number | null };
            const all = answer.rows ?? [];
            let next = 0;
            return new Promise((resolve) => {
                const finish = (complete: boolean): void => resolve({ fields: answer.fields ?? [], rows: q._result.rows, rowCount: complete ? (answer.rowCount ?? null) : null });
                const connection = {
                    execute: ({ rows }: { rows?: number }): void => {
                        h.state.executes.push(rows ?? 0);
                        const end = rows ? Math.min(all.length, next + rows) : all.length;
                        for (; next < end; next++) {
                            h.state.sent++;
                            if (h.state.maxPull !== undefined && h.state.sent > h.state.maxPull) throw new Error(`more than ${h.state.maxPull} rows were pulled`);
                            q.handleDataRow({ row: all[next] });
                        }
                        if (next < all.length) q.handlePortalSuspended(connection);
                        else finish(true);
                    },
                    sync: (): void => finish(false),
                };
                connection.execute({ rows: q.rows });
            });
        }
        async end(): Promise<void> {
            this.ended = true;
            this.onEnd?.();
        }
    }
    return { Client, Query };
});

import {
    DataExplorerLanguage,
    DataExplorerOutputFormat,
    DataExplorerExecutionContext,
    DataExplorerOperationContext,
    DataExplorerObject,
    DataExplorerProviderOptions,
} from '@qodalis/cli-server-abstractions';
import { PostgresDataExplorerProvider } from '../../plugins/data-explorer-postgres/postgres-data-explorer-provider';
import { createCliServer, CliServerResult } from '../create-cli-server';

type Call = (typeof h.state.calls)[number];

const DE = '/api/qcli/data-explorer';

function options(extra: Partial<DataExplorerProviderOptions> = {}): DataExplorerProviderOptions {
    return { name: 'pg', description: 'PostgreSQL', language: DataExplorerLanguage.Sql, dialect: 'postgres', defaultOutputFormat: DataExplorerOutputFormat.Table, readOnly: true, ...extra };
}

function ctx(query: string, extra: Partial<DataExplorerExecutionContext> & { readOnly?: boolean; timeout?: number } = {}): DataExplorerExecutionContext {
    const { readOnly, timeout, ...rest } = extra;
    return { query, parameters: {}, options: options({ readOnly: readOnly ?? true, ...(timeout !== undefined ? { timeout } : {}) }), maxRows: 1000, ...rest };
}

function op(extra: { readOnly?: boolean; maxRows?: number; signal?: AbortSignal; timeout?: number } = {}): DataExplorerOperationContext {
    return { options: options({ readOnly: extra.readOnly ?? true, ...(extra.timeout !== undefined ? { timeout: extra.timeout } : {}) }), maxRows: extra.maxRows ?? 1000, signal: extra.signal };
}

function object(name: string, namespace?: string): DataExplorerObject {
    return { name, ...(namespace ? { namespace } : { namespace: 'public' }), label: name, type: 'table' };
}

const provider = () => new PostgresDataExplorerProvider({ connectionString: 'postgresql://demo:demo@localhost:5432/demo' });
const texts = (client?: number): string[] => h.state.calls.filter((c) => client === undefined || c.client === client).map((c) => c.text);
const withText = (fragment: string): Call[] => h.state.calls.filter((c) => c.text.includes(fragment));

/** Answers by the first rule whose pattern the statement's text matches. */
function script(rules: [RegExp, unknown | ((call: Call) => unknown)][]): void {
    h.state.respond = (call) => {
        for (const [pattern, answer] of rules) {
            if (pattern.test(call.text)) return typeof answer === 'function' ? (answer as (c: Call) => unknown)(call) : answer;
        }
        return { fields: [], rows: [] };
    };
}

const field = (name: string, dataTypeID = 25) => ({ name, dataTypeID });

beforeEach(() => {
    h.state.calls = [];
    h.state.clients = [];
    h.state.executes = [];
    h.state.sent = 0;
    h.state.maxPull = undefined;
    h.state.connectFail = undefined;
    h.state.respond = () => ({ fields: [], rows: [] });
});

describe('capabilities', () => {
    it('declares browse by page with sort, database-side cancel and parameters', () => {
        expect(provider().capabilities).toEqual({ browse: 'page', browseSort: true, cancel: 'database', parameters: true });
    });
});

describe('schema and namespaces', () => {
    it('lists every schema but the system ones, in one catalog query, naming non-default schemas schema.table', async () => {
        script([
            [
                /pg_catalog\.pg_class/,
                {
                    rows: [
                        { schema_name: 'public', table_name: 'order items', kind: 'r', column_name: 'order_id', data_type: 'integer', nullable: false, is_primary: true },
                        { schema_name: 'public', table_name: 'order items', kind: 'r', column_name: 'line', data_type: 'integer', nullable: false, is_primary: true },
                        { schema_name: 'public', table_name: 'order items', kind: 'r', column_name: 'sku', data_type: 'text', nullable: true, is_primary: false },
                        { schema_name: 'sales', table_name: 'orders', kind: 'r', column_name: 'id', data_type: 'bigint', nullable: false, is_primary: true },
                        { schema_name: 'sales', table_name: 'order_totals', kind: 'm', column_name: 'total', data_type: 'numeric(10,2)', nullable: true, is_primary: false },
                        { schema_name: 'sales', table_name: 'empty', kind: 'p', column_name: null, data_type: null, nullable: null, is_primary: null },
                    ],
                },
            ],
        ]);
        const schema = await provider().getSchemaAsync(options());
        expect(h.state.calls).toHaveLength(1);
        const sqlText = h.state.calls[0].text;
        expect(sqlText).toContain("n.nspname <> 'information_schema'");
        expect(sqlText).toContain("n.nspname !~ '^pg_'");
        expect(sqlText).toContain('is_primary');
        expect(h.state.calls[0].values).toBeUndefined();
        expect(schema.tables.map((t) => [t.name, t.namespace, t.type])).toEqual([
            ['order items', 'public', 'table'],
            ['sales.orders', 'sales', 'table'],
            ['sales.order_totals', 'sales', 'materialized view'],
            ['sales.empty', 'sales', 'partitioned table'],
        ]);
        expect(schema.tables[0].columns.map((c) => [c.name, c.primaryKey])).toEqual([['order_id', true], ['line', true], ['sku', false]]);
        expect(schema.tables[1].columns).toEqual([{ name: 'id', type: 'bigint', nullable: false, primaryKey: true }]);
        expect(schema.tables[3].columns).toEqual([]);
        expect(h.state.clients[0].ended).toBe(true);
    });
});

describe('describe', () => {
    const catalog = [
        [/pg_catalog\.pg_class c\s+JOIN pg_catalog\.pg_namespace n ON n\.oid = c\.relnamespace\s+WHERE n\.nspname = \$1 AND c\.relname = \$2$/, { rows: [{ kind: 'r', estimated_rows: 1234.5, total_size: '48 kB', table_size: '8192 bytes', index_size: '40 kB', comment: 'Customer orders', definition: null }] }],
        [/FROM pg_catalog\.pg_attribute a\s+JOIN pg_catalog\.pg_class c ON c\.oid = a\.attrelid\s+JOIN pg_catalog\.pg_namespace n ON n\.oid = c\.relnamespace\s+LEFT JOIN pg_catalog\.pg_attrdef/, {
            rows: [
                { name: 'id', type: 'bigint', nullable: false, default_value: null, identity: 'a', generated: '' },
                { name: 'customer_id', type: 'integer', nullable: false, default_value: null, identity: '', generated: '' },
                { name: 'code', type: 'character varying(12)', nullable: true, default_value: "'N/A'::character varying", identity: '', generated: '' },
                { name: 'total', type: 'numeric(10,2)', nullable: true, default_value: null, identity: '', generated: 's' },
            ],
        }],
        [/FROM pg_catalog\.pg_constraint con/, {
            rows: [
                { name: 'orders_fk', kind: 'f', columns: ['customer_id'], ref_schema: 'sales', ref_table: 'customers', ref_columns: ['id'] },
                { name: 'orders_pkey', kind: 'p', columns: ['id'], ref_schema: null, ref_table: null, ref_columns: null },
                { name: 'orders_code_key', kind: 'u', columns: ['code'], ref_schema: null, ref_table: null, ref_columns: null },
            ],
        }],
        [/FROM pg_catalog\.pg_index ix/, {
            rows: [
                { name: 'orders_pkey', is_unique: true, is_primary: true, method: 'btree', columns: ['id'] },
                { name: 'orders_customer_total', is_unique: false, is_primary: false, method: 'btree', columns: ['customer_id', 'lower(code)'] },
            ],
        }],
    ] as [RegExp, unknown][];

    it('reads columns, keys, indexes, references and properties with the schema and table bound', async () => {
        script(catalog);
        const details = await provider().describeObjectAsync!(object('sales.orders', 'sales'), op());
        expect(texts()[0]).toBe('BEGIN READ ONLY');
        expect(texts().at(-1)).toBe('ROLLBACK');
        const queries = h.state.calls.filter((c) => c.values);
        expect(queries).toHaveLength(4);
        for (const q of queries) expect(q.values).toEqual(['sales', 'orders']);
        for (const q of queries) expect(q.text).not.toContain('orders');
        expect(details.fields).toEqual([
            { name: 'id', type: 'bigint (identity always)', nullable: false, key: 'primary' },
            { name: 'customer_id', type: 'integer', nullable: false, key: 'foreign', references: { object: 'sales.customers', field: 'id' } },
            { name: 'code', type: 'character varying(12)', nullable: true, default: "'N/A'::character varying", key: 'unique' },
            { name: 'total', type: 'numeric(10,2) (generated, stored)', nullable: true },
        ]);
        expect(details.indexes).toEqual([
            { name: 'orders_pkey', fields: ['id'], unique: true, primary: true, type: 'btree' },
            { name: 'orders_customer_total', fields: ['customer_id', 'lower(code)'], unique: false, primary: false, type: 'btree' },
        ]);
        expect(details.references).toEqual([{ name: 'orders_fk', fields: ['customer_id'], object: 'sales.customers', referencedFields: ['id'] }]);
        expect(details.properties).toEqual([
            { name: 'type', value: 'table' },
            { name: 'estimated rows', value: '1235' },
            { name: 'total size', value: '48 kB' },
            { name: 'table size', value: '8192 bytes' },
            { name: 'index size', value: '40 kB' },
            { name: 'comment', value: 'Customer orders' },
        ]);
    });

    it('binds an object named "order items" and one with a quote as they are', async () => {
        script(catalog);
        await provider().describeObjectAsync!(object('order items'), op());
        await provider().describeObjectAsync!(object('we"ird'), op());
        const bound = h.state.calls.filter((c) => c.values).map((c) => c.values);
        expect(bound.slice(0, 4)).toEqual(Array(4).fill(['public', 'order items']));
        expect(bound.slice(4)).toEqual(Array(4).fill(['public', 'we"ird']));
    });

    it('answers a view with its definition and no sizes', async () => {
        script([
            [/WHERE n\.nspname = \$1 AND c\.relname = \$2$/, { rows: [{ kind: 'v', estimated_rows: 0, total_size: null, table_size: null, index_size: null, comment: null, definition: ' SELECT 1 AS a;' }] }],
        ]);
        const details = await provider().describeObjectAsync!(object('v'), op());
        expect(details.properties).toEqual([
            { name: 'type', value: 'view' },
            { name: 'estimated rows', value: '0' },
            { name: 'definition', value: ' SELECT 1 AS a;' },
        ]);
    });

    it('throws for an object the catalog does not know and still rolls back', async () => {
        await expect(provider().describeObjectAsync!(object('nope'), op())).rejects.toThrow('Unknown object: nope');
        expect(texts().at(-1)).toBe('ROLLBACK');
    });
});

describe('browse', () => {
    const columns = { rows: [{ name: 'id', pk_position: 1 }, { name: 'total', pk_position: 0 }, { name: 'note', pk_position: 0 }] };

    function browseScript(estimate: number, count = 7): void {
        script([
            [/pk_position/, columns],
            [/SELECT c\.reltuples::float8 AS estimated_rows/, { rows: [{ estimated_rows: estimate }] }],
            [/SELECT COUNT\(\*\)/, { fields: [field('n', 20)], rows: [[String(count)]] }],
            [/LIMIT \$1 OFFSET \$2/, { fields: [field('id', 23), field('total', 1700)], rows: [[1, '12.50'], [2, '7.00']] }],
        ]);
    }

    it('quotes each part of a schema-qualified name and the fields, sorts, and pages with bound limit and offset', async () => {
        browseScript(100, 7);
        const result = await provider().browseObjectAsync!(object('sales.orders', 'sales'), { object: 'sales.orders', page: 3, size: 25, sort: { field: 'total', descending: true } }, ['id', 'total'], op());
        const select = h.state.calls.find((c) => c.text.includes('LIMIT $1 OFFSET $2'))!;
        expect(select.text).toBe('SELECT "id", "total" FROM "sales"."orders" ORDER BY "total" DESC, "id" ASC LIMIT $1 OFFSET $2');
        expect(select.values).toEqual([25, 50]);
        expect(select.rowMode).toBe('array');
        expect(withText('pk_position')[0].values).toEqual(['sales', 'orders']);
        expect(result).toMatchObject({ columns: ['id', 'total'], columnTypes: ['int4', 'numeric'], rows: [[1, '12.50'], [2, '7.00']], rowCount: 2, page: 3, size: 25, total: 7, truncated: false });
        expect(texts()[0]).toBe('BEGIN READ ONLY');
        expect(texts().at(-1)).toBe('ROLLBACK');
    });

    it('orders by the primary key when there is no sort, and by the first column when there is no key', async () => {
        browseScript(100);
        await provider().browseObjectAsync!(object('order items'), { object: 'order items' }, undefined, op());
        expect(withText('LIMIT $1')[0].text).toBe('SELECT * FROM "public"."order items" ORDER BY "id" ASC LIMIT $1 OFFSET $2');
        h.state.calls = [];
        script([
            [/pk_position/, { rows: [{ name: 'a', pk_position: 0 }, { name: 'b', pk_position: 0 }] }],
            [/reltuples/, { rows: [{ estimated_rows: -1 }] }],
            [/SELECT COUNT\(\*\)/, { rows: [['3']] }],
        ]);
        await provider().browseObjectAsync!(object('keyless'), { object: 'keyless' }, undefined, op());
        expect(withText('LIMIT $1')[0].text).toBe('SELECT * FROM "public"."keyless" ORDER BY "a" ASC LIMIT $1 OFFSET $2');
    });

    it('doubles a quote inside a name', async () => {
        script([
            [/pk_position/, { rows: [{ name: 'we"ird', pk_position: 1 }] }],
            [/reltuples/, { rows: [{ estimated_rows: -1 }] }],
            [/SELECT COUNT\(\*\)/, { rows: [['0']] }],
        ]);
        await provider().browseObjectAsync!(object('x"y', 'sa"les'), { object: 'x"y' }, undefined, op());
        const select = withText('LIMIT $1')[0];
        expect(select.text).toBe('SELECT * FROM "sa""les"."x""y" ORDER BY "we""ird" ASC LIMIT $1 OFFSET $2');
        expect(withText('pk_position')[0].values).toEqual(['sa"les', 'x"y']);
    });

    it('takes the total from the estimate when it is at least 10000, with no COUNT', async () => {
        browseScript(250_000);
        const result = await provider().browseObjectAsync!(object('big'), { object: 'big' }, undefined, op());
        expect(result.total).toBe(250_000);
        expect(withText('COUNT(*)')).toHaveLength(0);
    });

    it('refuses a sort field and a field that the table does not have, without building the query', async () => {
        browseScript(100);
        await expect(provider().browseObjectAsync!(object('t'), { object: 't', sort: { field: 'x"; DROP TABLE y; --' } }, undefined, op())).rejects.toThrow('Cannot sort by');
        await expect(provider().browseObjectAsync!(object('t'), { object: 't' }, ['nope'], op())).rejects.toThrow('Unknown column: nope');
        expect(withText('LIMIT $1')).toHaveLength(0);
        expect(withText('DROP')).toHaveLength(0);
    });

    it('throws for an object with no columns (not in the catalog)', async () => {
        script([[/pk_position/, { rows: [] }]]);
        await expect(provider().browseObjectAsync!(object('nope'), { object: 'nope' }, undefined, op())).rejects.toThrow('Unknown object: nope');
    });

    it('sets the database-side statement timeout when the source has one', async () => {
        browseScript(100);
        await provider().browseObjectAsync!(object('t'), { object: 't' }, undefined, op({ timeout: 7000 }));
        const set = withText('set_config')[0];
        expect(set.values).toEqual(['statement_timeout', '7000', true]);
    });
});

describe('count', () => {
    it('counts exactly', async () => {
        script([
            [/reltuples/, { rows: [{ estimated_rows: 10 }] }],
            [/SELECT COUNT\(\*\)/, { rows: [['42']] }],
        ]);
        expect(await provider().countObjectAsync!(object('sales.orders', 'sales'), op())).toEqual({ count: 42, estimated: false });
        expect(withText('COUNT(*)')[0].text).toBe('SELECT COUNT(*) AS n FROM "sales"."orders"');
    });

    it('falls back to the estimate when the count hits the statement timeout', async () => {
        script([
            [/SELECT COUNT\(\*\)/, () => { throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }); }],
            [/reltuples/, { rows: [{ estimated_rows: 9_000_000.4 }] }],
        ]);
        const result = await provider().countObjectAsync!(object('huge'), op({ timeout: 10_000 }));
        expect(result).toEqual({ count: 9_000_000, estimated: true });
        // The count was given half the time, so there was time left for the estimate
        expect(withText('set_config')[0].values).toEqual(['statement_timeout', '5000', true]);
    });

    it('does not hide other failures', async () => {
        script([
            [/reltuples/, { rows: [{ estimated_rows: 1 }] }],
            [/SELECT COUNT\(\*\)/, () => { throw new Error('permission denied'); }],
        ]);
        await expect(provider().countObjectAsync!(object('t'), op())).rejects.toThrow('permission denied');
    });
});

describe('execute', () => {
    it('returns rows as arrays with the columns, so two columns named id both survive', async () => {
        script([[/SELECT a\.id/, { fields: [field('id', 23), field('id', 23), field('name', 25)], rows: [[1, 10, 'x'], [2, 20, 'y']] }]]);
        const result = await provider().executeAsync(ctx('SELECT a.id, b.id, a.name FROM a JOIN b ON true', { maxRows: undefined }));
        expect(result).toMatchObject({ success: true, columns: ['id', 'id', 'name'], columnTypes: ['int4', 'int4', 'text'], rows: [[1, 10, 'x'], [2, 20, 'y']], rowCount: 2 });
        expect(h.state.calls.find((c) => c.text.startsWith('SELECT a.id'))!.rowMode).toBe('array');
    });

    it('passes 64-bit integers and decimals through as the driver gives them, and names the type', async () => {
        script([[/SELECT n/, { fields: [field('big', 20), field('dec', 1700), field('ts', 1184), field('b', 17), field('j', 3802), field('odd', 99999)], rows: [['9007199254740993', '12345678901234567890.123456789', new Date('2026-12-26T10:00:00Z'), Buffer.from([1, 2]), { a: 1 }, 'x']] }]]);
        const result = await provider().executeAsync(ctx('SELECT n', { maxRows: undefined }));
        expect(result.rows[0]).toEqual(['9007199254740993', '12345678901234567890.123456789', new Date('2026-12-26T10:00:00Z'), Buffer.from([1, 2]), { a: 1 }, 'x']);
        expect(result.columnTypes).toEqual(['int8', 'numeric', 'timestamptz', 'bytea', 'jsonb', 'oid:99999']);
    });

    it('answers a write with no rows and affectedRows', async () => {
        script([[/UPDATE/, { fields: [], rows: [], rowCount: 3, command: 'UPDATE' }]]);
        const result = await provider().executeAsync(ctx('UPDATE t SET a = 1', { readOnly: false }));
        expect(result).toMatchObject({ success: true, columns: [], rows: [], rowCount: 0, affectedRows: 3 });
    });

    it('reads at most maxRows + 1 rows through a server-side cursor in the read-only transaction', async () => {
        let fetched = 0;
        script([
            [/FETCH FORWARD (\d+)/, (call) => {
                const n = Number(/FETCH FORWARD (\d+)/.exec(call.text)![1]);
                fetched += n;
                return { fields: [field('n', 23)], rows: Array.from({ length: n }, (_, i) => [i]) };
            }],
        ]);
        const result = await provider().executeAsync(ctx('SELECT n FROM generate_series(1, 1000000000) n', { maxRows: 10 }));
        expect(result.rowCount).toBe(11);
        expect(fetched).toBe(11);
        expect(texts()).toEqual([
            'BEGIN READ ONLY',
            'DECLARE qcli_cursor NO SCROLL CURSOR FOR SELECT n FROM generate_series(1, 1000000000) n',
            'FETCH FORWARD 11 FROM qcli_cursor',
            'CLOSE qcli_cursor',
            'ROLLBACK',
        ]);
    });

    it('binds parameters on the cursor declaration', async () => {
        script([[/FETCH/, { fields: [field('id', 23)], rows: [[1]] }]]);
        await provider().executeAsync({ ...ctx('SELECT id FROM t WHERE a = @a'), parameters: { a: 'x' } });
        const declare = withText('DECLARE')[0];
        expect(declare.text).toBe('DECLARE qcli_cursor NO SCROLL CURSOR FOR SELECT id FROM t WHERE a = $1');
        expect(declare.values).toEqual(['x']);
    });

    it('uses one transaction committed at the end for a writable select, and no cursor for a write', async () => {
        script([[/FETCH/, { fields: [field('id', 23)], rows: [[1]] }]]);
        await provider().executeAsync(ctx('SELECT id FROM t', { readOnly: false }));
        expect(texts()).toEqual(['BEGIN', 'DECLARE qcli_cursor NO SCROLL CURSOR FOR SELECT id FROM t', 'FETCH FORWARD 1001 FROM qcli_cursor', 'CLOSE qcli_cursor', 'COMMIT']);
        h.state.calls = [];
        await provider().executeAsync(ctx('DELETE FROM t', { readOnly: false }));
        expect(texts()).toEqual(['DELETE FROM t']);
        h.state.calls = [];
        await provider().executeAsync(ctx('SELECT * INTO copy FROM t', { readOnly: false }));
        expect(texts()).toEqual(['SELECT * INTO copy FROM t']);
    });

    it('keeps a WITH query on the cursor in a read-only source only', async () => {
        script([[/FETCH/, { fields: [field('x', 23)], rows: [] }]]);
        await provider().executeAsync(ctx('-- the totals\nWITH c AS (SELECT 1 AS x) SELECT * FROM c'));
        expect(withText('DECLARE')).toHaveLength(1);
        h.state.calls = [];
        await provider().executeAsync(ctx('WITH c AS (DELETE FROM t RETURNING *) SELECT * FROM c', { readOnly: false }));
        expect(withText('DECLARE')).toHaveLength(0);
    });

    it('sets the statement timeout inside the transaction from the source timeout', async () => {
        await provider().executeAsync(ctx('SELECT 1', { timeout: 5000 }));
        expect(texts().slice(0, 2)).toEqual(['BEGIN READ ONLY', 'SELECT set_config($1, $2, $3)']);
        expect(withText('set_config')[0].values).toEqual(['statement_timeout', '5000', true]);
    });

    it('sets it for the session on a writable source without a cursor', async () => {
        await provider().executeAsync(ctx('DELETE FROM t', { readOnly: false, timeout: 5000 }));
        expect(withText('set_config')[0].values).toEqual(['statement_timeout', '5000', false]);
    });

    it('answers an error as a failed result and closes the connection', async () => {
        script([[/SELECT/, () => { throw new Error('relation "x" does not exist'); }]]);
        const result = await provider().executeAsync(ctx('SELECT * FROM x'));
        expect(result).toMatchObject({ success: false, error: 'relation "x" does not exist' });
        expect(h.state.clients[0].ended).toBe(true);
        expect(texts().at(-1)).toBe('ROLLBACK');
    });
});

describe('cancel', () => {
    /** A statement that never answers until its connection is closed, as a long query on a real one. */
    function hang(pattern: RegExp): void {
        h.state.respond = (call, client) => {
            if (pattern.test(call.text)) {
                return new Promise((_, reject) => {
                    (client as { onEnd?: () => void }).onEnd = () => reject(new Error('Connection terminated'));
                });
            }
            return { fields: [], rows: [] };
        };
    }

    it('cancels on the database with pg_cancel_backend on a second connection and closes the first', async () => {
        hang(/pg_sleep_long/);
        const controller = new AbortController();
        const running = provider().executeAsync(ctx('SELECT pg_sleep_long()', { signal: controller.signal }));
        await vi.waitFor(() => expect(withText('pg_sleep_long')).toHaveLength(1));
        controller.abort(new Error('cancelled by the caller'));
        await expect(running).rejects.toThrow('cancelled by the caller');
        const cancel = withText('pg_cancel_backend')[0];
        expect(cancel.client).toBe(1);
        expect(cancel.values).toEqual([h.state.clients[0].processID]);
        expect(h.state.clients[0].ended).toBe(true);
        expect(h.state.clients[1].ended).toBe(true);
    });

    it('swallows a cancel that fails and still closes the first connection', async () => {
        hang(/pg_sleep_long/);
        h.state.connectFail = (index) => (index === 1 ? new Error('too many connections') : undefined);
        const controller = new AbortController();
        const running = provider().executeAsync(ctx('SELECT pg_sleep_long()', { signal: controller.signal }));
        await vi.waitFor(() => expect(withText('pg_sleep_long')).toHaveLength(1));
        controller.abort();
        await expect(running).rejects.toThrow();
        expect(h.state.clients[0].ended).toBe(true);
        expect(h.state.clients[1].ended).toBe(true);
    });

    it('also cancels a browse and a count', async () => {
        hang(/pk_position|COUNT/);
        const controller = new AbortController();
        const running = provider().browseObjectAsync!(object('t'), { object: 't' }, undefined, op({ signal: controller.signal }));
        await vi.waitFor(() => expect(withText('pk_position')).toHaveLength(1));
        controller.abort();
        await expect(running).rejects.toThrow();
        expect(withText('pg_cancel_backend')).toHaveLength(1);
    });

    it('does not start when the signal is already aborted, and leaves no connection open', async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(provider().executeAsync(ctx('SELECT 1', { signal: controller.signal }))).rejects.toThrow();
        expect(h.state.clients.every((c) => c.ended)).toBe(true);
    });
});

describe('batches', () => {
    it('runs a read-only script on one connection inside one read-only transaction that is rolled back', async () => {
        script([
            [/SELECT 1/, { fields: [field('a', 23)], rows: [[1]] }],
            [/SELECT 2/, { fields: [field('b', 23), field('c', 23)], rows: [[2, 3]] }],
        ]);
        const sets = await provider().executeBatchAsync!(ctx('SELECT 1; SELECT 2, 3', { maxRows: undefined }), ['SELECT 1 AS a', 'SELECT 2 AS b, 3 AS c']);
        expect(sets.map((s) => [s.columns, s.rows, s.statement])).toEqual([
            [['a'], [[1]], 'SELECT 1 AS a'],
            [['b', 'c'], [[2, 3]], 'SELECT 2 AS b, 3 AS c'],
        ]);
        expect(h.state.clients).toHaveLength(1);
        expect(texts().filter((t) => t === 'BEGIN READ ONLY')).toHaveLength(1);
        expect(texts().at(-1)).toBe('ROLLBACK');
        expect(texts()).not.toContain('COMMIT');
    });

    it('reads every statement of a script through the cursor, at most maxRows + 1 rows each', async () => {
        const answers = [{ fields: [field('a', 23)], rows: [[1], [2], [3]] }, { fields: [field('b', 23)], rows: [[4]] }];
        script([[/FETCH FORWARD/, () => answers.shift()]]);
        const sets = await provider().executeBatchAsync!(ctx('x', { maxRows: 2 }), ['SELECT a FROM t', 'SELECT b FROM u']);
        expect(sets.map((s) => s.rows)).toEqual([[[1], [2], [3]], [[4]]]);
        expect(withText('FETCH FORWARD 3')).toHaveLength(2);
        expect(texts().filter((t) => t.startsWith('DECLARE'))).toHaveLength(2);
        expect(texts().filter((t) => t === 'CLOSE qcli_cursor')).toHaveLength(2);
        expect(h.state.clients).toHaveLength(1);
    });

    it('commits a writable script at the end', async () => {
        script([[/INSERT/, { fields: [], rows: [], rowCount: 1 }]]);
        const sets = await provider().executeBatchAsync!(ctx('x', { readOnly: false }), ['INSERT INTO t VALUES (1)', 'INSERT INTO t VALUES (2)']);
        expect(sets.map((s) => s.affectedRows)).toEqual([1, 1]);
        expect(texts()).toEqual(['BEGIN', 'INSERT INTO t VALUES (1)', 'INSERT INTO t VALUES (2)', 'COMMIT']);
    });

    it('throws the first failure naming the statement, with the sets that completed, and rolls back', async () => {
        script([
            [/SELECT 1/, { fields: [field('a', 23)], rows: [[1]] }],
            [/BOOM/, () => { throw new Error('syntax error at or near "BOOM"'); }],
        ]);
        const error = await provider().executeBatchAsync!(ctx('x', { readOnly: false, maxRows: undefined }), ['SELECT 1 AS a', 'BOOM', 'SELECT 3']).catch((e) => e);
        expect(error.message).toBe('Statement 2 failed: syntax error at or near "BOOM"');
        expect(error.results).toHaveLength(1);
        expect(error.results[0]).toMatchObject({ columns: ['a'], rows: [[1]], statement: 'SELECT 1 AS a' });
        expect(texts()).toEqual(['BEGIN', 'SELECT 1 AS a', 'BOOM', 'ROLLBACK']);
        expect(withText('SELECT 3')).toHaveLength(0);
    });

    it('reports a missing parameter before connecting', async () => {
        const error = await provider().executeBatchAsync!({ ...ctx('x'), parameters: { b: 1 } }, ['SELECT @a']).catch((e) => e);
        expect(error.code).toBe('missing_parameter');
        expect(error.results).toEqual([]);
        expect(h.state.clients).toHaveLength(0);
    });
});

describe('explain', () => {
    const plan = [
        {
            Plan: {
                'Node Type': 'Nested Loop',
                'Join Type': 'Inner',
                'Total Cost': 17.45,
                'Plan Rows': 12,
                Plans: [
                    { 'Node Type': 'Seq Scan', 'Relation Name': 'customers', Alias: 'c', 'Total Cost': 1.5, 'Plan Rows': 4, Filter: "(country = 'SE'::text)" },
                    { 'Node Type': 'Index Scan', 'Index Name': 'orders_customer_idx', 'Relation Name': 'orders', 'Total Cost': 3.9, 'Plan Rows': 3, 'Index Cond': '(customer_id = c.id)', 'Scan Direction': 'Forward' },
                ],
            },
        },
    ];

    it('asks for the plan in a read-only transaction without ANALYZE and builds the tree', async () => {
        script([[/EXPLAIN/, { fields: [field('QUERY PLAN', 114)], rows: [[plan]] }]]);
        const result = await provider().explainAsync!(ctx('SELECT * FROM customers c JOIN orders o ON o.customer_id = c.id'));
        expect(texts()).toEqual(['BEGIN READ ONLY', 'EXPLAIN (FORMAT JSON) SELECT * FROM customers c JOIN orders o ON o.customer_id = c.id', 'ROLLBACK']);
        expect(texts().join(' ')).not.toMatch(/ANALYZE/i);
        expect(result.format).toBe('tree');
        expect(result.raw).toEqual(plan);
        expect(result.plan).toMatchObject({ label: 'Nested Loop', cost: 17.45, rows: 12 });
        expect(result.plan!.children.map((c) => [c.label, c.cost, c.rows, c.detail])).toEqual([
            ['Seq Scan on customers', 1.5, 4, "Filter: (country = 'SE'::text)"],
            ['Index Scan using orders_customer_idx on orders', 3.9, 3, 'Index Cond: (customer_id = c.id)'],
        ]);
        expect(result.plan!.children[1].properties).toEqual([{ name: 'Scan Direction', value: 'Forward' }]);
    });

    it('binds parameters and falls back to text for an answer it does not know', async () => {
        script([[/EXPLAIN/, { fields: [field('QUERY PLAN', 25)], rows: [['Seq Scan on t']] }]]);
        const result = await provider().explainAsync!({ ...ctx('SELECT * FROM t WHERE a = @a'), parameters: { a: 1 } });
        expect(withText('EXPLAIN')[0].values).toEqual([1]);
        expect(withText('EXPLAIN')[0].text).toBe('EXPLAIN (FORMAT JSON) SELECT * FROM t WHERE a = $1');
        expect(result).toEqual({ format: 'text', text: 'Seq Scan on t', raw: 'Seq Scan on t' });
    });
});

describe('export', () => {
    function cursorRows(total: number): void {
        let sent = 0;
        script([
            [/FETCH FORWARD (\d+)/, (call) => {
                const n = Math.min(Number(/FETCH FORWARD (\d+)/.exec(call.text)![1]), total - sent);
                const rows = Array.from({ length: n }, (_, i) => [sent + i, `row ${sent + i}`]);
                sent += n;
                return { fields: [field('id', 23), field('label', 25)], rows };
            }],
        ]);
    }

    it('hands over chunks of 500 rows, fetching the next only after the receiver answered', async () => {
        cursorRows(1200);
        const events: string[] = [];
        const sizes: number[] = [];
        await provider().exportRowsAsync!(ctx('SELECT id, label FROM t', { maxRows: 100_000 }), async (columns, rows) => {
            expect(columns).toEqual(['id', 'label']);
            sizes.push(rows.length);
            events.push(`start ${sizes.length}`);
            await new Promise((resolve) => setTimeout(resolve, 5));
            events.push(`end ${sizes.length}`);
        });
        expect(sizes).toEqual([500, 500, 200]);
        const log = h.state.calls.filter((c) => c.text.startsWith('FETCH')).map((c) => c.text);
        expect(log).toEqual(Array(3).fill('FETCH FORWARD 500 FROM qcli_cursor'));
        expect(events).toEqual(['start 1', 'end 1', 'start 2', 'end 2', 'start 3', 'end 3']);
        expect(texts().at(-1)).toBe('ROLLBACK');
    });

    it('stops after maxRows + 1 rows', async () => {
        cursorRows(10_000);
        let total = 0;
        await provider().exportRowsAsync!(ctx('SELECT id, label FROM t', { maxRows: 600 }), async (_c, rows) => void (total += rows.length));
        expect(total).toBe(601);
        expect(h.state.calls.filter((c) => c.text.startsWith('FETCH')).map((c) => c.text)).toEqual(['FETCH FORWARD 500 FROM qcli_cursor', 'FETCH FORWARD 101 FROM qcli_cursor']);
    });

    it('stops on abort and cancels the statement on the database', async () => {
        cursorRows(10_000);
        const controller = new AbortController();
        const running = provider().exportRowsAsync!(ctx('SELECT id, label FROM t', { maxRows: 100_000, signal: controller.signal }), async () => {
            controller.abort();
            await new Promise((resolve) => setTimeout(resolve, 5));
        });
        await expect(running).rejects.toThrow();
        expect(h.state.calls.filter((c) => c.text.startsWith('FETCH'))).toHaveLength(1);
        expect(withText('pg_cancel_backend')).toHaveLength(1);
        expect(h.state.clients[0].ended).toBe(true);
    });

    it('refuses a statement that returns no rows', async () => {
        await expect(provider().exportRowsAsync!(ctx('DELETE FROM t', { readOnly: false, maxRows: 10 }), async () => undefined)).rejects.toThrow('Only a query that returns rows can be exported');
    });
});

describe('through the routes', () => {
    let dir: string;
    let cli: CliServerResult;

    beforeAll(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-pg-routes-'));
        cli = createCliServer({
            dataDir: dir,
            allowAnonymousAdmin: true,
            configure: (b) => {
                b.addDataExplorerProvider(provider(), options({ name: 'pg', maxRows: 1000, timeout: 30_000 }));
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
        script([
            [/pg_catalog\.pg_class c\s+JOIN pg_catalog\.pg_namespace n ON n\.oid = c\.relnamespace\s+LEFT JOIN pg_catalog\.pg_attribute/, {
                rows: [
                    { schema_name: 'public', table_name: 'order items', kind: 'r', column_name: 'id', data_type: 'integer', nullable: false, is_primary: true },
                    { schema_name: 'sales', table_name: 'orders', kind: 'r', column_name: 'id', data_type: 'bigint', nullable: false, is_primary: true },
                ],
            }],
            [/relkind::text AS kind, c\.reltuples/, { rows: [{ kind: 'r', estimated_rows: 5, total_size: null, table_size: null, index_size: null, comment: null, definition: null }] }],
            [/a\.attidentity/, { rows: [{ name: 'id', type: 'bigint', nullable: false, default_value: null, identity: '', generated: '' }] }],
            [/pg_catalog\.pg_constraint con/, { rows: [{ name: 'orders_pkey', kind: 'p', columns: ['id'], ref_schema: null, ref_table: null, ref_columns: null }] }],
            [/pg_catalog\.pg_index ix/, { rows: [{ name: 'orders_pkey', is_unique: true, is_primary: true, method: 'btree', columns: ['id'] }] }],
            [/pk_position/, { rows: [{ name: 'id', pk_position: 1 }] }],
            [/SELECT c\.reltuples::float8 AS estimated_rows/, { rows: [{ estimated_rows: 2 }] }],
            [/SELECT COUNT\(\*\) AS n/, { rows: [['2']] }],
            [/LIMIT \$1 OFFSET \$2/, { fields: [field('id', 20)], rows: [['9007199254740993'], ['2']] }],
            [/EXPLAIN \(FORMAT JSON\)/, { fields: [field('QUERY PLAN', 114)], rows: [[[{ Plan: { 'Node Type': 'Seq Scan', 'Relation Name': 'orders', 'Total Cost': 1, 'Plan Rows': 2 } }]]] }],
            [/FETCH FORWARD/, { fields: [field('a', 23), field('b', 23)], rows: [[1, 2]] }],
        ]);
    });

    it('lists the source with the namespace term "schema"', async () => {
        const res = await request(cli.app).get(`${DE}/sources`).expect(200);
        expect(res.body.find((x: { name: string }) => x.name === 'pg').terms).toEqual({ object: 'table', field: 'column', namespace: 'schema' });
    });

    it('lists the objects with their namespaces', async () => {
        const res = await request(cli.app).get(`${DE}/objects?source=pg`).expect(200);
        expect(res.body.items.map((o: { name: string; namespace: string }) => [o.name, o.namespace])).toEqual([['order items', 'public'], ['sales.orders', 'sales']]);
    });

    it('describes, browses and explains through the executor', async () => {
        const described = (await request(cli.app).get(`${DE}/objects/describe?source=pg&object=${encodeURIComponent('sales.orders')}`).expect(200)).body;
        expect(described.fields[0]).toMatchObject({ name: 'id', key: 'primary' });
        expect(h.state.calls.filter((c) => c.values && c.values[0] === 'sales' && c.values[1] === 'orders').length).toBeGreaterThan(0);
        const browsed = (await request(cli.app).post(`${DE}/objects/browse`).send({ source: 'pg', object: 'order items', size: 2 }).expect(200)).body;
        expect(browsed).toMatchObject({ success: true, columns: ['id'], columnTypes: ['int8'], rows: [['9007199254740993'], ['2']], total: 2 });
        expect((await request(cli.app).post(`${DE}/objects/browse`).send({ source: 'pg', object: 'x"; DROP TABLE y; --' })).status).toBe(404);
        const explained = (await request(cli.app).post(`${DE}/explain`).send({ source: 'pg', query: 'SELECT * FROM sales.orders' }).expect(200)).body;
        expect(explained).toMatchObject({ source: 'pg', format: 'tree', plan: { label: 'Seq Scan on orders', cost: 1, rows: 2 } });
    });

    it('executes two statements on one connection', async () => {
        const res = (await request(cli.app).post(`${DE}/execute`).send({ source: 'pg', query: 'SELECT 1 AS a, 2 AS b; SELECT 1 AS a, 2 AS b' }).expect(200)).body;
        expect(res.success).toBe(true);
        expect(res.results).toHaveLength(2);
        expect(res.results[1]).toMatchObject({ columns: ['a', 'b'], rows: [[1, 2]] });
        const execClients = new Set(h.state.calls.filter((c) => c.text.startsWith('DECLARE')).map((c) => c.client));
        expect(execClients.size).toBe(1);
    });
});

describe('relations', () => {
    const columns = {
        rows: [
            { schema_name: 'public', table_name: 'customers', kind: 'r', column_name: 'id', data_type: 'integer', nullable: false },
            { schema_name: 'public', table_name: 'customers', kind: 'r', column_name: 'email', data_type: 'text', nullable: true },
            { schema_name: 'public', table_name: 'order items', kind: 'r', column_name: 'order_id', data_type: 'bigint', nullable: false },
            { schema_name: 'public', table_name: 'order items', kind: 'r', column_name: 'line', data_type: 'integer', nullable: false },
            { schema_name: 'public', table_name: 'order items', kind: 'r', column_name: 'sku', data_type: 'text', nullable: true },
            { schema_name: 'sales', table_name: 'orders', kind: 'r', column_name: 'id', data_type: 'bigint', nullable: false },
            { schema_name: 'sales', table_name: 'orders', kind: 'r', column_name: 'customer_id', data_type: 'integer', nullable: true },
            { schema_name: 'sales', table_name: 'orders', kind: 'r', column_name: 'parent_id', data_type: 'bigint', nullable: true },
            { schema_name: 'sales', table_name: 'big_orders', kind: 'v', column_name: 'id', data_type: 'bigint', nullable: true },
        ],
    };
    const keys = {
        rows: [
            { schema_name: 'public', table_name: 'customers', name: 'customers_pkey', kind: 'p', columns: ['id'] },
            { schema_name: 'public', table_name: 'customers', name: 'customers_email_key', kind: 'u', columns: ['email'] },
            { schema_name: 'public', table_name: 'order items', name: 'order items_pkey', kind: 'p', columns: ['order_id', 'line'] },
            { schema_name: 'sales', table_name: 'orders', name: 'orders_pkey', kind: 'p', columns: ['id'] },
            { schema_name: 'sales', table_name: 'orders', name: 'orders_pair_key', kind: 'u', columns: ['customer_id', 'parent_id'] },
        ],
    };
    const foreignKeys = {
        rows: [
            { schema_name: 'public', table_name: 'order items', name: 'items_order_fk', columns: ['order_id'], ref_schema: 'sales', ref_table: 'orders', ref_columns: ['id'], on_delete: 'c', on_update: 'a' },
            { schema_name: 'sales', table_name: 'orders', name: 'orders_customer_fk', columns: ['customer_id'], ref_schema: 'public', ref_table: 'customers', ref_columns: ['id'], on_delete: 'n', on_update: 'r' },
            { schema_name: 'sales', table_name: 'orders', name: 'orders_parent_fk', columns: ['parent_id'], ref_schema: 'sales', ref_table: 'orders', ref_columns: ['id'], on_delete: 'd', on_update: 'a' },
        ],
    };
    const relationsScript = (): void =>
        script([
            [/has_any_column_privilege/, columns],
            [/con\.contype IN \('p', 'u'\)/, keys],
            [/con\.contype = 'f'/, foreignKeys],
        ]);

    it('has the capability member and reads three catalog queries, one per kind of thing, with the schema bound', async () => {
        relationsScript();
        const result = await provider().listRelationsAsync!({}, op());
        const queries = h.state.calls.filter((c) => c.values);
        expect(queries).toHaveLength(3);
        for (const q of queries) expect(q.values).toEqual([null]);
        for (const q of queries) expect(q.text).not.toMatch(/orders|customers/);
        expect(queries[0].text).toContain('has_any_column_privilege');
        expect(queries[1].text).toContain("con.contype IN ('p', 'u')");
        expect(queries[2].text).toContain("con.contype = 'f'");
        expect(queries[2].text).toContain('con.confdeltype');
        expect(texts()[0]).toBe('BEGIN READ ONLY');
        expect(texts().at(-1)).toBe('ROLLBACK');
        expect(result.objects.map((o) => [o.name, o.namespace, o.type])).toEqual([
            ['customers', 'public', 'table'],
            ['order items', 'public', 'table'],
            ['sales.orders', 'sales', 'table'],
            ['sales.big_orders', 'sales', 'view'],
        ]);
    });

    it('binds the namespace asked for', async () => {
        relationsScript();
        await provider().listRelationsAsync!({ namespace: 'sales' }, op());
        for (const q of h.state.calls.filter((c) => c.values)) expect(q.values).toEqual(['sales']);
    });

    it('marks primary, unique (single column only) and foreign keys, keeps composite keys in order, and a self reference', async () => {
        relationsScript();
        const { objects, relations } = await provider().listRelationsAsync!({}, op());
        const keyOf = (object: string, field: string) => objects.find((o) => o.name === object)!.fields.find((f) => f.name === field)!.key;
        expect(keyOf('customers', 'id')).toBe('primary');
        expect(keyOf('customers', 'email')).toBe('unique');
        expect(keyOf('order items', 'order_id')).toBe('primary');
        expect(keyOf('order items', 'line')).toBe('primary');
        // a composite unique key marks no column; a foreign key column is foreign
        expect(keyOf('sales.orders', 'customer_id')).toBe('foreign');
        expect(keyOf('sales.orders', 'parent_id')).toBe('foreign');
        expect(objects.find((o) => o.name === 'customers')!.fields[1]).toEqual({ name: 'email', type: 'text', nullable: true, key: 'unique' });
        // a primary key is never nullable
        expect(objects.find((o) => o.name === 'order items')!.fields[0].nullable).toBe(false);
        expect(relations).toEqual([
            { name: 'items_order_fk', from: { object: 'order items', fields: ['order_id'] }, to: { object: 'sales.orders', fields: ['id'] }, onDelete: 'cascade', onUpdate: 'no action' },
            { name: 'orders_customer_fk', from: { object: 'sales.orders', fields: ['customer_id'] }, to: { object: 'customers', fields: ['id'] }, onDelete: 'set null', onUpdate: 'restrict' },
            { name: 'orders_parent_fk', from: { object: 'sales.orders', fields: ['parent_id'] }, to: { object: 'sales.orders', fields: ['id'] }, onDelete: 'set default', onUpdate: 'no action' },
        ]);
    });

    it('keeps the fields of a composite foreign key in constraint order', async () => {
        script([
            [/has_any_column_privilege/, { rows: [{ schema_name: 'public', table_name: 'a', kind: 'r', column_name: 'x', data_type: 'integer', nullable: false }] }],
            [/con\.contype IN \('p', 'u'\)/, { rows: [] }],
            [/con\.contype = 'f'/, { rows: [{ schema_name: 'public', table_name: 'a', name: 'fk', columns: ['y', 'x'], ref_schema: 'public', ref_table: 'b', ref_columns: ['q', 'p'], on_delete: 'a', on_update: 'a' }] }],
        ]);
        const { relations } = await provider().listRelationsAsync!({}, op());
        expect(relations[0].from.fields).toEqual(['y', 'x']);
        expect(relations[0].to.fields).toEqual(['q', 'p']);
    });
});

describe('access', () => {
    const identity = { name: 'it_rel_ro', superuser: false, create_role: false, create_db: false, replication: false, bypass_rls: false, database: 'shop', version: '16.4', can_create_in_database: false, can_create_in_schema: false };
    const priv = (schema: string, table: string, verbs: string[]) => ({
        schema_name: schema,
        table_name: table,
        ...Object.fromEntries(['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger'].map((v) => [`can_${v}`, verbs.includes(v)])),
    });
    /** The request the server makes: nothing to list, `allowed` filters by the names given (all when none). */
    const request = (...allowedNames: string[]) => ({ objects: async () => [] as DataExplorerObject[], allowed: (o: { name: string }) => allowedNames.length === 0 || allowedNames.includes(o.name) });
    const accessScript = (over: { identity?: object | Error; objects?: object[] | Error; roles?: object[]; grants?: object[] } = {}): void =>
        script([
            [/WITH RECURSIVE member_of/, { rows: over.roles ?? [] }],
            [/FROM pg_catalog\.pg_roles r\s+WHERE r\.rolname = current_user/, () => { if (over.identity instanceof Error) throw over.identity; return { rows: [over.identity ?? identity] }; }],
            [/pg_catalog\.has_table_privilege/, () => { if (over.objects instanceof Error) throw over.objects; return { rows: over.objects ?? [] }; }],
            [/aclexplode/, { rows: over.grants ?? [] }],
        ]);

    it('reads the role, its memberships, the effective privileges of the listed objects and the grants, with the names bound as arrays', async () => {
        accessScript({
            roles: [{ role_name: 'readers' }],
            objects: [priv('public', 'customers', ['select']), priv('sales', 'orders', ['select'])],
            grants: [{ schema_name: 'public', table_name: 'customers', grantee: 'it_rel_ro', privileges: ['SELECT'] }, { schema_name: 'sales', table_name: 'orders', grantee: 'PUBLIC', privileges: ['INSERT', 'SELECT'] }],
        });
        const result = await provider().describeAccessAsync!(request(), op());
        // one query over every table, with no value to bind and no name spliced
        const objectsQuery = h.state.calls.find((c) => c.text.includes('has_table_privilege'))!;
        expect(objectsQuery.values).toBeUndefined();
        expect(objectsQuery.text).not.toMatch(/customers|orders/);
        expect(objectsQuery.text).toContain("has_schema_privilege(n.oid, 'USAGE')");
        expect(result.account).toEqual({ name: 'it_rel_ro', database: 'shop', superuser: false });
        expect(result.roles).toEqual(['readers']);
        expect(result.server).toEqual({ product: 'PostgreSQL', version: '16.4' });
        expect(result.objects).toEqual([
            { object: 'customers', namespace: 'public', privileges: ['select'] },
            { object: 'sales.orders', namespace: 'sales', privileges: ['select'] },
        ]);
        expect(result.summary.read).toBe('all');
        expect(result.grants).toEqual(['GRANT SELECT ON "public"."customers" TO "it_rel_ro"', 'GRANT INSERT, SELECT ON "sales"."orders" TO PUBLIC']);
        expect(result.notes).toEqual([]);
        // each catalog call is its own read-only transaction
        expect(texts().filter((t) => t === 'BEGIN READ ONLY')).toHaveLength(4);
    });

    it('says read some and write none for a read-only account with mixed grants', async () => {
        accessScript({ objects: [priv('public', 'customers', ['select']), priv('public', 'orders', []), priv('sales', 'orders', [])] });
        const result = await provider().describeAccessAsync!(request(), op());
        expect(result.summary).toEqual({ read: 'some', write: 'none', ddl: 'no', admin: 'no' });
        // the objects the account cannot use are part of the summary
        expect(result.objects.map((o) => [o.object, o.privileges])).toEqual([['customers', ['select']], ['orders', []], ['sales.orders', []]]);
        // allowedObjects narrows the summary too
        const narrowed = await provider().describeAccessAsync!(request('customers'), op());
        expect(narrowed.summary).toMatchObject({ read: 'all', write: 'none' });
    });

    it('says read all and write some for an account that writes one table', async () => {
        accessScript({ objects: [priv('public', 'customers', ['select', 'insert', 'update', 'delete']), priv('public', 'orders', ['select'])] });
        const result = await provider().describeAccessAsync!(request(), op());
        expect(result.summary).toMatchObject({ read: 'all', write: 'some' });
    });

    it('says everything for a superuser, also when no object is listed', async () => {
        accessScript({ identity: { ...identity, name: 'postgres', superuser: true, can_create_in_database: true, can_create_in_schema: true } });
        const none = await provider().describeAccessAsync!(request(), op());
        expect(none.summary).toEqual({ read: 'all', write: 'all', ddl: 'yes', admin: 'yes' });
        expect(none.account.superuser).toBe(true);
    });

    it('decides ddl from CREATE on the database or on a schema, and admin from CREATEROLE, REPLICATION or BYPASSRLS', async () => {
        accessScript({ identity: { ...identity, can_create_in_schema: true, create_role: true } });
        const result = await provider().describeAccessAsync!(request(), op());
        expect(result.summary).toMatchObject({ ddl: 'yes', admin: 'yes' });
        accessScript({ identity: { ...identity, can_create_in_database: true, bypass_rls: true } });
        expect((await provider().describeAccessAsync!(request(), op())).summary).toMatchObject({ ddl: 'yes', admin: 'yes' });
        accessScript({ identity: { ...identity, create_db: true } });
        expect((await provider().describeAccessAsync!(request(), op())).summary).toMatchObject({ ddl: 'no', admin: 'no', read: 'unknown', write: 'unknown' });
    });

    it('degrades a failing catalog call to unknown and a note instead of failing', async () => {
        accessScript({ objects: new Error('permission denied for table pg_auth_members') });
        const result = await provider().describeAccessAsync!(request(), op());
        expect(result.account.name).toBe('it_rel_ro');
        expect(result.summary).toMatchObject({ read: 'unknown', write: 'unknown', ddl: 'no', admin: 'no' });
        expect(result.objects).toEqual([]);
        expect(result.notes).toEqual(['Could not read the object privileges: permission denied for table pg_auth_members']);
        accessScript({ identity: new Error('boom') });
        const blind = await provider().describeAccessAsync!(request(), op());
        expect(blind.account.name).toBe('(unknown)');
        expect(blind.summary).toEqual({ read: 'unknown', write: 'unknown', ddl: 'unknown', admin: 'unknown' });
        expect(blind.notes[0]).toBe('Could not read the account: boom');
    });
});

describe('the row cap bounds what the server reads (finding 3)', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => [i]);

    it('reads a data-modifying WITH, INSERT ... RETURNING and a SELECT with the word into through portals, never more than maxRows + 1 rows', async () => {
        script([[/./, { fields: [field('n', 23)], rows: many(5000) }]]);
        h.state.maxPull = 11;
        for (const query of [
            'WITH t AS (DELETE FROM events RETURNING *) SELECT * FROM t',
            'INSERT INTO events SELECT * FROM src RETURNING *',
            'WITH t AS (SELECT * FROM events) SELECT * FROM t',
            "SELECT * INTO copy FROM events",
        ]) {
            h.state.calls = [];
            h.state.sent = 0;
            h.state.executes = [];
            const result = await provider().executeAsync({ ...ctx(query, { readOnly: false }), maxRows: 10 });
            expect(result, query).toMatchObject({ success: true, rowCount: 11 });
            expect(h.state.sent, query).toBe(11);
            // pages of at most the rows still wanted, never a bare Execute for all rows
            expect(h.state.executes.every((n) => n > 0 && n <= 11), query).toBe(true);
            expect(withText('DECLARE')).toHaveLength(0);
        }
    });

    it('stops at the cap with pages of 500 and asks for exactly the rest on the last one', async () => {
        script([[/./, { fields: [field('n', 23)], rows: many(5000) }]]);
        h.state.maxPull = 1201;
        const result = await provider().executeAsync({ ...ctx('INSERT INTO t SELECT 1 RETURNING n', { readOnly: false }), maxRows: 1200 });
        expect(result.rowCount).toBe(1201);
        expect(h.state.executes).toEqual([500, 500, 201]);
    });

    it('keeps a plain SELECT whose text only holds the word into on the cursor, and a real INTO off it', async () => {
        script([[/FETCH/, { fields: [field('n', 23)], rows: [[1]] }]]);
        await provider().executeAsync(ctx("SELECT * FROM events WHERE note = 'into' -- into", { readOnly: false }));
        expect(withText('DECLARE')).toHaveLength(1);
        h.state.calls = [];
        await provider().executeAsync(ctx('SELECT * INTO copy FROM t', { readOnly: false }));
        expect(withText('DECLARE')).toHaveLength(0);
    });

    it('bounds an export of a writable source too', async () => {
        script([[/./, { fields: [field('n', 23)], rows: many(5000) }]]);
        h.state.maxPull = 21;
        const chunks: number[] = [];
        await provider().exportRowsAsync!({ ...ctx('WITH t AS (SELECT * FROM events) SELECT * FROM t', { readOnly: false }), maxRows: 20 }, async (_c, rows) => void chunks.push(rows.length));
        expect(chunks.reduce((a, b) => a + b, 0)).toBe(21);
    });

    it('a batch whose first statement is cut at the cap still runs the later statements and reports each', async () => {
        script([
            [/SELECT \* FROM big/, { fields: [field('n', 23)], rows: many(5000) }],
            [/UPDATE t/, { fields: [], rows: [], rowCount: 7 }],
        ]);
        h.state.maxPull = 4;
        const sets = await provider().executeBatchAsync!({ ...ctx('x', { readOnly: false }), maxRows: 3 }, ['WITH c AS (SELECT 1) SELECT * FROM big', 'UPDATE t SET x = 1']);
        expect(sets.map((s) => [s.statement, s.rowCount, s.affectedRows])).toEqual([
            ['WITH c AS (SELECT 1) SELECT * FROM big', 4, undefined],
            ['UPDATE t SET x = 1', 0, 7],
        ]);
        expect(texts()).toEqual(expect.arrayContaining(['BEGIN', 'COMMIT']));
    });
});

describe('exact numeric parameters (coordinator item C)', () => {
    it('binds a numeric string as text with a cast to int8 or numeric, so it is compared exactly', async () => {
        const { exactNumericParameters } = await import('@qodalis/cli-server-abstractions');
        script([[/FETCH/, { fields: [field('n', 23)], rows: [[1]] }]]);
        const parameters = exactNumericParameters({ big: '9007199254740993', dec: '12345678901234567890.25', huge: '9223372036854775808', ids: ['9007199254740993', 5] }, { big: 'integer', dec: 'decimal', huge: 'integer', ids: 'integer' }, 'postgres');
        await provider().executeAsync({ ...ctx('SELECT n FROM t WHERE a = @big AND b = @dec AND c = @huge AND d IN (@ids)'), parameters });
        const declare = withText('DECLARE')[0];
        expect(declare.text).toBe('DECLARE qcli_cursor NO SCROLL CURSOR FOR SELECT n FROM t WHERE a = $1::int8 AND b = $2::numeric AND c = $3::numeric AND d IN ($4::int8, $5)');
        expect(declare.values).toEqual(['9007199254740993', '12345678901234567890.25', '9223372036854775808', '9007199254740993', 5]);
    });
});
