/**
 * The MySQL data explorer provider's workbench operations (describe, browse, count, execute with the row cap, cancel,
 * batches, explain, export), with `mysql2/promise` replaced by a fake connection that records every statement and its
 * parameters and answers canned results (a prepared statement's rows come from a real object-mode stream, so the
 * provider's stop-reading-and-drop-the-connection is exercised). Nothing here connects to a database.
 */
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';

const h = vi.hoisted(() => {
    interface Call {
        client: number;
        kind: 'query' | 'execute' | 'stream';
        text: string;
        values?: unknown[];
        options?: Record<string, unknown>;
    }
    interface StreamSpec {
        /** `undefined` makes the answer a write header. */
        fields: unknown[] | undefined;
        rows: Iterator<unknown>;
        header?: Record<string, unknown>;
        pulled: number;
        /** The statement runs for ever: the stream announces its fields and then never answers a row. */
        stall?: boolean;
    }
    const state = {
        calls: [] as Call[],
        configs: [] as Record<string, unknown>[],
        timeZoneSets: [] as number[],
        clients: [] as { index: number; threadId: number; ended: boolean; destroyed: boolean }[],
        /** Answers `query` and `execute`: `[rows, fields]`. */
        respond: (_call: Call): unknown => [[], []],
        /** Answers a streamed prepared statement. */
        streamOf: (_call: Call): StreamSpec | Error => ({ fields: [], rows: [][Symbol.iterator](), pulled: 0 }),
        streams: [] as StreamSpec[],
        connectFail: undefined as ((index: number) => Error | undefined) | undefined,
    };
    return { state };
});

vi.mock('mysql2/promise', async () => {
    const { Readable } = await import('stream');
    class FakeConnection {
        index: number;
        threadId: number;
        constructor(config: Record<string, unknown>) {
            h.state.configs.push(config);
            this.index = h.state.clients.length;
            this.threadId = 500 + this.index;
            h.state.clients.push({ index: this.index, threadId: this.threadId, ended: false, destroyed: false });
        }
        connection = {
            execute: (options: { sql: string; values?: unknown[]; rowsAsArray?: boolean }) => {
                const call = { client: this.index, kind: 'stream' as const, text: options.sql, values: options.values, options };
                h.state.calls.push(call);
                return {
                    stream: () => {
                        const spec = h.state.streamOf(call);
                        const readable = new Readable({
                            objectMode: true,
                            highWaterMark: 1,
                            read() {
                                if (spec instanceof Error) {
                                    this.destroy(spec);
                                    return;
                                }
                                if (h.state.streams.indexOf(spec) < 0) {
                                    h.state.streams.push(spec);
                                    this.emit('fields', spec.fields);
                                    if (!spec.fields) {
                                        this.push(spec.header ?? { affectedRows: 0 });
                                        this.push(null);
                                        return;
                                    }
                                }
                                if (spec.stall) return;
                                const next = spec.rows.next();
                                if (next.done) this.push(null);
                                else {
                                    spec.pulled++;
                                    this.push(next.value);
                                }
                            },
                        });
                        return readable;
                    },
                };
            },
        };
        async query(text: string, values?: unknown[]): Promise<unknown> {
            // Every session first reads dates in UTC (asserted once, in the connection test): not part of the sequences below
            if (text === "SET time_zone = '+00:00'") {
                h.state.timeZoneSets.push(this.index);
                return [[], []];
            }
            const call = { client: this.index, kind: 'query' as const, text, values };
            h.state.calls.push(call);
            return h.state.respond(call);
        }
        async execute(text: string, values?: unknown[]): Promise<unknown> {
            const call = { client: this.index, kind: 'execute' as const, text, values };
            h.state.calls.push(call);
            return h.state.respond(call);
        }
        async end(): Promise<void> {
            h.state.clients[this.index].ended = true;
        }
        destroy(): void {
            h.state.clients[this.index].destroyed = true;
        }
    }
    return {
        createConnection: vi.fn(async (config: Record<string, unknown>) => {
            const connection = new FakeConnection(config);
            const error = h.state.connectFail?.(connection.index);
            if (error) throw error;
            return connection;
        }),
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
import { MysqlDataExplorerProvider } from '../../plugins/data-explorer-mysql/mysql-data-explorer-provider';
import { createCliServer, CliServerResult } from '../create-cli-server';

type Call = (typeof h.state.calls)[number];

const DE = '/api/qcli/data-explorer';

function options(extra: Partial<DataExplorerProviderOptions> = {}): DataExplorerProviderOptions {
    return { name: 'my', description: 'MySQL', language: DataExplorerLanguage.Sql, dialect: 'mysql', defaultOutputFormat: DataExplorerOutputFormat.Table, readOnly: true, ...extra };
}

function ctx(query: string, extra: Partial<DataExplorerExecutionContext> & { readOnly?: boolean; timeout?: number } = {}): DataExplorerExecutionContext {
    const { readOnly, timeout, ...rest } = extra;
    return { query, parameters: {}, options: options({ readOnly: readOnly ?? true, ...(timeout !== undefined ? { timeout } : {}) }), maxRows: 1000, ...rest };
}

function op(extra: { readOnly?: boolean; maxRows?: number; signal?: AbortSignal; timeout?: number } = {}): DataExplorerOperationContext {
    return { options: options({ readOnly: extra.readOnly ?? true, ...(extra.timeout !== undefined ? { timeout: extra.timeout } : {}) }), maxRows: extra.maxRows ?? 1000, signal: extra.signal };
}

const object = (name: string): DataExplorerObject => ({ name, label: name, type: 'table' });
const provider = () => new MysqlDataExplorerProvider({ connectionString: 'mysql://root:demo@localhost:3306/demo' });
const texts = (kinds: string[] = ['query']): string[] => h.state.calls.filter((c) => kinds.includes(c.kind)).map((c) => c.text);
const withText = (fragment: string): Call[] => h.state.calls.filter((c) => c.text.includes(fragment));

/** Answers `query` and `execute` by the first rule whose pattern the text matches, as `[rows, fields]`. */
function script(rules: [RegExp, unknown | ((call: Call) => unknown)][]): void {
    h.state.respond = (call) => {
        for (const [pattern, answer] of rules) {
            if (pattern.test(call.text)) return typeof answer === 'function' ? (answer as (c: Call) => unknown)(call) : answer;
        }
        return [[], []];
    };
}

const field = (name: string, columnType = 253, extra: Record<string, unknown> = {}) => ({ name, columnType, characterSet: 224, flags: 0, ...extra });

/** Rows for the streamed prepared statement. */
function streaming(fields: unknown[] | undefined, rows: Iterable<unknown> = [], header?: Record<string, unknown>): void {
    h.state.streamOf = () => ({ fields, rows: rows[Symbol.iterator](), header, pulled: 0 });
}

function* counting(total: number, row: (i: number) => unknown): Generator<unknown> {
    for (let i = 0; i < total; i++) yield row(i);
}

beforeEach(() => {
    h.state.calls = [];
    h.state.configs = [];
    h.state.timeZoneSets = [];
    h.state.clients = [];
    h.state.streams = [];
    h.state.connectFail = undefined;
    h.state.respond = () => [[], []];
    h.state.streamOf = () => ({ fields: [], rows: [][Symbol.iterator](), pulled: 0 });
});

describe('capabilities and connection', () => {
    it('declares browse by page with sort, database-side cancel and parameters', () => {
        expect(provider().capabilities).toEqual({ browse: 'page', browseSort: true, cancel: 'database', parameters: true });
    });

    it('keeps 64-bit integers and decimals exact (strings beyond what a number holds) and reads rows as arrays', async () => {
        await provider().executeAsync(ctx('SELECT 1', { maxRows: undefined }));
        expect(h.state.configs[0]).toMatchObject({ uri: 'mysql://root:demo@localhost:3306/demo', supportBigNumbers: true, bigNumberStrings: false, decimalNumbers: false, rowsAsArray: true });
    });

    it('reads dates and times in UTC, whatever the time zone of the process (found against a real server)', async () => {
        await provider().executeAsync(ctx('SELECT 1', { maxRows: undefined }));
        // a date stays the text the database wrote; a datetime is read as UTC and the session converts a timestamp to UTC
        expect(h.state.configs[0]).toMatchObject({ timezone: 'Z', dateStrings: ['DATE'] });
        expect(h.state.timeZoneSets).toEqual([0]);
    });
});

describe('schema', () => {
    it('lists the current database in one catalog query with the real primary keys and bare names', async () => {
        script([
            [/information_schema\.TABLES t/, [[
                { table_name: 'order items', table_type: 'BASE TABLE', column_name: 'order_id', column_type: 'int', is_nullable: 'NO', column_key: 'PRI' },
                { table_name: 'order items', table_type: 'BASE TABLE', column_name: 'line', column_type: 'int unsigned', is_nullable: 'NO', column_key: 'PRI' },
                { table_name: 'order items', table_type: 'BASE TABLE', column_name: 'sku', column_type: 'varchar(40)', is_nullable: 'YES', column_key: 'UNI' },
                { table_name: 'v', table_type: 'VIEW', column_name: 'a', column_type: 'int', is_nullable: 'YES', column_key: '' },
                { table_name: 'nothing', table_type: 'BASE TABLE', column_name: null, column_type: null, is_nullable: null, column_key: null },
            ], []]],
        ]);
        const schema = await provider().getSchemaAsync(options());
        expect(h.state.calls).toHaveLength(1);
        expect(h.state.calls[0].text).toContain('t.TABLE_SCHEMA = DATABASE()');
        expect(schema.tables.map((t) => [t.name, t.namespace, t.type])).toEqual([['order items', undefined, 'table'], ['v', undefined, 'view'], ['nothing', undefined, 'table']]);
        expect(schema.tables[0].columns.map((c) => [c.name, c.type, c.primaryKey])).toEqual([['order_id', 'int', true], ['line', 'int unsigned', true], ['sku', 'varchar(40)', false]]);
        expect(h.state.clients[0].ended).toBe(true);
    });
});

describe('describe', () => {
    const catalog = [
        [/FROM information_schema\.TABLES\s+WHERE TABLE_SCHEMA = DATABASE\(\) AND TABLE_NAME = \?$/, [[{ table_type: 'BASE TABLE', engine: 'InnoDB', table_rows: 1500, data_length: 49152, index_length: 16384, collation: 'utf8mb4_0900_ai_ci', comment: 'Orders' }], []]],
        [/FROM information_schema\.COLUMNS\s+WHERE/, [[
            { name: 'id', type: 'bigint unsigned', nullable: 'NO', default_value: null, column_key: 'PRI', extra: 'auto_increment' },
            { name: 'customer_id', type: 'int', nullable: 'NO', default_value: null, column_key: 'MUL', extra: '' },
            { name: 'ref', type: 'varchar(20)', nullable: 'YES', default_value: 'n/a', column_key: 'UNI', extra: '' },
            { name: 'total', type: 'decimal(10,2)', nullable: 'YES', default_value: null, column_key: '', extra: 'STORED GENERATED' },
        ], []]],
        [/KEY_COLUMN_USAGE/, [[
            { name: 'orders_customer_fk', column_name: 'customer_id', ref_schema: 'demo', ref_table: 'customers', ref_column: 'id', same_database: 1 },
            { name: 'orders_audit_fk', column_name: 'audit_id', ref_schema: 'audit', ref_table: 'log', ref_column: 'id', same_database: 0 },
        ], []]],
        [/information_schema\.STATISTICS/, [[
            { name: 'PRIMARY', non_unique: 0, column_name: 'id', index_type: 'BTREE' },
            { name: 'orders_customer_total', non_unique: 1, column_name: 'customer_id', index_type: 'BTREE' },
            { name: 'orders_customer_total', non_unique: 1, column_name: 'total', index_type: 'BTREE' },
            { name: 'ref_unique', non_unique: 0, column_name: 'ref', index_type: 'HASH' },
        ], []]],
        [/information_schema\.VIEWS/, [[{ definition: 'select 1' }], []]],
    ] as [RegExp, unknown][];

    it('reads columns, keys, indexes, references and properties with the table name bound', async () => {
        script(catalog);
        const details = await provider().describeObjectAsync!(object('orders'), op());
        expect(texts()).toEqual(['SET SESSION TRANSACTION READ ONLY', 'START TRANSACTION READ ONLY', 'ROLLBACK']);
        const catalogCalls = h.state.calls.filter((c) => c.kind === 'execute');
        expect(catalogCalls).toHaveLength(4);
        for (const call of catalogCalls) {
            expect(call.values).toEqual(['orders']);
            expect(call.text).not.toContain('orders');
        }
        expect(details.fields).toEqual([
            { name: 'id', type: 'bigint unsigned (auto_increment)', nullable: false, key: 'primary' },
            { name: 'customer_id', type: 'int', nullable: false, key: 'foreign', references: { object: 'customers', field: 'id' } },
            { name: 'ref', type: 'varchar(20)', nullable: true, default: 'n/a', key: 'unique' },
            { name: 'total', type: 'decimal(10,2) (generated, stored)', nullable: true },
        ]);
        expect(details.indexes).toEqual([
            { name: 'PRIMARY', fields: ['id'], unique: true, primary: true, type: 'btree' },
            { name: 'orders_customer_total', fields: ['customer_id', 'total'], unique: false, primary: false, type: 'btree' },
            { name: 'ref_unique', fields: ['ref'], unique: true, primary: false, type: 'hash' },
        ]);
        expect(details.references).toEqual([
            { name: 'orders_customer_fk', fields: ['customer_id'], object: 'customers', referencedFields: ['id'] },
            { name: 'orders_audit_fk', fields: ['audit_id'], object: 'audit.log', referencedFields: ['id'] },
        ]);
        expect(details.properties).toEqual([
            { name: 'type', value: 'table' },
            { name: 'engine', value: 'InnoDB' },
            { name: 'collation', value: 'utf8mb4_0900_ai_ci' },
            { name: 'estimated rows', value: '1500' },
            { name: 'data size', value: '48 kB' },
            { name: 'index size', value: '16 kB' },
            { name: 'comment', value: 'Orders' },
        ]);
    });

    it('binds an object named "order items" or with a backtick as it is, and gives a view its definition', async () => {
        script([
            [/FROM information_schema\.TABLES\s+WHERE/, [[{ table_type: 'VIEW', engine: null, table_rows: null, data_length: null, index_length: null, collation: null, comment: 'VIEW' }], []]],
            [/information_schema\.VIEWS/, [[{ definition: 'select `a` from `t`' }], []]],
        ]);
        const details = await provider().describeObjectAsync!(object('we`ird view'), op());
        expect(h.state.calls.filter((c) => c.kind === 'execute').every((c) => (c.values as string[])[0] === 'we`ird view')).toBe(true);
        expect(details.properties).toEqual([{ name: 'type', value: 'view' }, { name: 'definition', value: 'select `a` from `t`' }]);
    });

    it('throws for an object the catalog does not know', async () => {
        await expect(provider().describeObjectAsync!(object('nope'), op())).rejects.toThrow('Unknown object: nope');
        expect(texts().at(-1)).toBe('ROLLBACK');
    });
});

describe('browse and count', () => {
    function browseScript(estimate: number | null, count = 7): void {
        script([
            [/pk_position/, [[{ name: 'id', pk_position: 1 }, { name: 'total', pk_position: 0 }], []]],
            [/SELECT TABLE_ROWS AS table_rows/, [[{ table_rows: estimate }], []]],
            [/SELECT COUNT\(\*\) AS n/, [[[String(count)]], []]],
            [/LIMIT \? OFFSET \?/, [[[1, '12.50'], [2, '7.00']], [field('id', 3), field('total', 246)]]],
        ]);
    }

    it('quotes the name and fields with backticks, sorts, and pages with bound limit and offset', async () => {
        browseScript(100);
        const result = await provider().browseObjectAsync!(object('order items'), { object: 'order items', page: 3, size: 25, sort: { field: 'total', descending: true } }, ['id', 'total'], op());
        const select = withText('LIMIT ? OFFSET ?')[0];
        expect(select.text).toBe('SELECT `id`, `total` FROM `order items` ORDER BY `total` DESC, `id` ASC LIMIT ? OFFSET ?');
        expect(select.values).toEqual([25, 50]);
        expect(withText('pk_position')[0].values).toEqual(['order items']);
        expect(result).toMatchObject({ columns: ['id', 'total'], columnTypes: ['int', 'decimal'], rows: [[1, '12.50'], [2, '7.00']], page: 3, size: 25, total: 7 });
        expect(texts().slice(0, 2)).toEqual(['SET SESSION TRANSACTION READ ONLY', 'START TRANSACTION READ ONLY']);
        expect(texts().at(-1)).toBe('ROLLBACK');
    });

    it('doubles a backtick inside a name and orders by the first column when there is no key', async () => {
        script([
            [/pk_position/, [[{ name: 'a`b', pk_position: 0 }], []]],
            [/TABLE_ROWS/, [[{ table_rows: null }], []]],
            [/COUNT/, [[[0]], []]],
        ]);
        await provider().browseObjectAsync!(object('x`y'), { object: 'x`y' }, undefined, op());
        expect(withText('LIMIT ? OFFSET ?')[0].text).toBe('SELECT * FROM `x``y` ORDER BY `a``b` ASC LIMIT ? OFFSET ?');
    });

    it('takes the total from the estimate when it is at least 10000, with no COUNT', async () => {
        browseScript(250_000);
        const result = await provider().browseObjectAsync!(object('big'), { object: 'big' }, undefined, op());
        expect(result.total).toBe(250_000);
        expect(withText('COUNT(*)')).toHaveLength(0);
    });

    it('refuses a sort field or field the table does not have', async () => {
        browseScript(100);
        await expect(provider().browseObjectAsync!(object('t'), { object: 't', sort: { field: 'x`; DROP TABLE y; --' } }, undefined, op())).rejects.toThrow('Cannot sort by');
        await expect(provider().browseObjectAsync!(object('t'), { object: 't' }, ['nope'], op())).rejects.toThrow('Unknown column: nope');
        expect(withText('LIMIT')).toHaveLength(0);
    });

    it('counts exactly', async () => {
        browseScript(5, 42);
        expect(await provider().countObjectAsync!(object('order items'), op())).toEqual({ count: 42, estimated: false });
        expect(withText('COUNT(*)')[0].text).toBe('SELECT COUNT(*) AS n FROM `order items`');
    });

    it('falls back to the estimate when the count hits the execution time limit (half the timeout)', async () => {
        script([
            [/SELECT COUNT\(\*\)/, () => { throw Object.assign(new Error('Query execution was interrupted, maximum statement execution time exceeded'), { errno: 3024 }); }],
            [/TABLE_ROWS/, [[{ table_rows: 8_000_000 }], []]],
        ]);
        expect(await provider().countObjectAsync!(object('huge'), op({ timeout: 10_000 }))).toEqual({ count: 8_000_000, estimated: true });
        expect(withText('MAX_EXECUTION_TIME')[0].values).toEqual([5000]);
    });

    it('does not hide other failures', async () => {
        script([
            [/TABLE_ROWS/, [[{ table_rows: 1 }], []]],
            [/SELECT COUNT\(\*\)/, () => { throw Object.assign(new Error('denied'), { errno: 1142 }); }],
        ]);
        await expect(provider().countObjectAsync!(object('t'), op())).rejects.toThrow('denied');
    });
});

describe('execute', () => {
    it('returns rows as arrays with the columns, so two columns named id both survive, and names the types', async () => {
        streaming([field('id', 3), field('id', 8, { flags: 32 }), field('amount', 246), field('name', 253), field('blob', 252, { characterSet: 63 })], [[1, '9007199254740993', '12345678901234567890.123456789', 'x', Buffer.from([1])]]);
        const result = await provider().executeAsync(ctx('SELECT a.id, b.id, a.amount, a.name, a.blob FROM a JOIN b'));
        expect(result).toMatchObject({
            success: true,
            columns: ['id', 'id', 'amount', 'name', 'blob'],
            columnTypes: ['int', 'bigint unsigned', 'decimal', 'varchar', 'blob'],
            rows: [[1, '9007199254740993', '12345678901234567890.123456789', 'x', Buffer.from([1])]],
            rowCount: 1,
        });
        expect(h.state.calls.find((c) => c.kind === 'stream')!.options).toMatchObject({ rowsAsArray: true });
    });

    it('answers a write with no rows and affectedRows', async () => {
        streaming(undefined, [], { affectedRows: 3 });
        const result = await provider().executeAsync(ctx('UPDATE t SET a = 1', { readOnly: false }));
        expect(result).toMatchObject({ success: true, columns: [], rows: [], rowCount: 0, affectedRows: 3 });
        expect(texts()).toEqual([]);
    });

    it('stops reading after maxRows + 1 rows, drops the connection and never leaves it open', async () => {
        streaming([field('n', 3)], counting(1_000_000_000, (i) => [i]));
        const result = await provider().executeAsync(ctx('SELECT n FROM huge', { maxRows: 10 }));
        expect(result.rowCount).toBe(11);
        expect(result.rows).toHaveLength(11);
        // The fake stream only produces a row when the provider asks for it
        expect(h.state.streams[0].pulled).toBeLessThanOrEqual(12);
        expect(h.state.clients[0]).toMatchObject({ destroyed: true, ended: false });
        expect(texts()).toEqual(['SET SESSION TRANSACTION READ ONLY', 'START TRANSACTION READ ONLY']);
    });

    it('ends the connection normally and rolls back when the read was not cut short', async () => {
        streaming([field('n', 3)], [[1], [2]]);
        const result = await provider().executeAsync(ctx('SELECT n FROM t', { maxRows: 10 }));
        expect(result.rowCount).toBe(2);
        expect(texts()).toEqual(['SET SESSION TRANSACTION READ ONLY', 'START TRANSACTION READ ONLY', 'ROLLBACK']);
        expect(h.state.clients[0]).toMatchObject({ destroyed: false, ended: true });
    });

    it('runs the statement prepared with its values bound', async () => {
        streaming([field('id', 3)], [[1]]);
        await provider().executeAsync({ ...ctx('SELECT id FROM t WHERE a = @a AND b IN (@b)'), parameters: { a: "'; DROP TABLE x; --", b: [1, 2] } });
        const call = h.state.calls.find((c) => c.kind === 'stream')!;
        expect(call.text).toBe('SELECT id FROM t WHERE a = ? AND b IN (?, ?)');
        expect(call.values).toEqual(["'; DROP TABLE x; --", 1, 2]);
    });

    it('sets the database-side time limit from the source timeout, and falls back to MariaDB\'s variable', async () => {
        streaming([field('n', 3)], [[1]]);
        await provider().executeAsync(ctx('SELECT 1', { timeout: 5000 }));
        expect(texts().slice(0, 3)).toEqual(['SET SESSION MAX_EXECUTION_TIME = ?', 'SET SESSION TRANSACTION READ ONLY', 'START TRANSACTION READ ONLY']);
        expect(withText('MAX_EXECUTION_TIME')[0].values).toEqual([5000]);
        h.state.calls = [];
        script([[/MAX_EXECUTION_TIME/, () => { throw Object.assign(new Error('Unknown system variable'), { errno: 1193 }); }]]);
        await provider().executeAsync(ctx('SELECT 1', { timeout: 5000 }));
        expect(withText('max_statement_time')[0].values).toEqual([5]);
    });

    it('answers an error as a failed result and closes the connection', async () => {
        h.state.streamOf = () => new Error("Table 'demo.x' doesn't exist");
        const result = await provider().executeAsync(ctx('SELECT * FROM x'));
        expect(result).toMatchObject({ success: false, error: "Table 'demo.x' doesn't exist" });
        expect(texts().at(-1)).toBe('ROLLBACK');
        expect(h.state.clients[0].destroyed || h.state.clients[0].ended).toBe(true);
    });
});

describe('cancel', () => {
    it('kills the query on a second connection with the thread id, and drops the first connection', async () => {
        // A statement that runs until the connection is dropped
        h.state.streamOf = () => ({ fields: [field('n', 3)], rows: [][Symbol.iterator](), pulled: 0, stall: true });
        const controller = new AbortController();
        const running = provider().executeAsync(ctx('SELECT SLEEP(100)', { signal: controller.signal, maxRows: 100_000_000 }));
        await vi.waitFor(() => expect(h.state.calls.some((c) => c.kind === 'stream')).toBe(true));
        controller.abort(new Error('cancelled by the caller'));
        await expect(running).rejects.toThrow('cancelled by the caller');
        const kill = withText('KILL QUERY')[0];
        expect(kill.client).toBe(1);
        expect(kill.text).toBe('KILL QUERY 500');
        expect(h.state.clients[0]).toMatchObject({ destroyed: true, ended: false });
        expect(h.state.clients[1].ended).toBe(true);
    });

    it('swallows a kill that fails and still drops the first connection', async () => {
        h.state.streamOf = () => ({ fields: [field('n', 3)], rows: [][Symbol.iterator](), pulled: 0, stall: true });
        h.state.connectFail = (index) => (index === 1 ? new Error('too many connections') : undefined);
        const controller = new AbortController();
        const running = provider().executeAsync(ctx('SELECT SLEEP(100)', { signal: controller.signal, maxRows: 100_000_000 }));
        await vi.waitFor(() => expect(h.state.calls.some((c) => c.kind === 'stream')).toBe(true));
        controller.abort();
        await expect(running).rejects.toThrow();
        expect(h.state.clients[0].destroyed).toBe(true);
    });

    it('also stops a browse', async () => {
        h.state.respond = (call) => (/pk_position/.test(call.text) ? new Promise(() => undefined) : [[], []]);
        const controller = new AbortController();
        const running = provider().browseObjectAsync!(object('t'), { object: 't' }, undefined, op({ signal: controller.signal }));
        await vi.waitFor(() => expect(withText('pk_position')).toHaveLength(1));
        controller.abort();
        await expect(running).rejects.toThrow();
        expect(withText('KILL QUERY')).toHaveLength(1);
        expect(h.state.clients[0].destroyed).toBe(true);
    });

    it('does not leave a connection that arrives after an abort open', async () => {
        const controller = new AbortController();
        controller.abort();
        await expect(provider().executeAsync(ctx('SELECT 1', { signal: controller.signal }))).rejects.toThrow();
        await vi.waitFor(() => expect(h.state.clients.every((c) => c.destroyed || c.ended)).toBe(true));
    });
});

describe('batches', () => {
    it('runs a read-only script on one connection inside one read-only transaction that is rolled back', async () => {
        const answers = [[field('a', 3)], [field('b', 3), field('c', 3)]];
        const rows = [[[1]], [[2, 3]]];
        h.state.streamOf = () => ({ fields: answers.shift(), rows: rows.shift()![Symbol.iterator](), pulled: 0 });
        const sets = await provider().executeBatchAsync!(ctx('x', { maxRows: 5 }), ['SELECT 1 AS a', 'SELECT 2 AS b, 3 AS c']);
        expect(sets.map((s) => [s.columns, s.rows, s.statement])).toEqual([
            [['a'], [[1]], 'SELECT 1 AS a'],
            [['b', 'c'], [[2, 3]], 'SELECT 2 AS b, 3 AS c'],
        ]);
        expect(h.state.clients).toHaveLength(1);
        expect(texts()).toEqual(['SET SESSION TRANSACTION READ ONLY', 'START TRANSACTION READ ONLY', 'ROLLBACK']);
        expect(h.state.calls.filter((c) => c.kind === 'stream')).toHaveLength(2);
    });

    it('a statement cut at the row cap does not skip the statements after it: the write runs and is reported (finding 6)', async () => {
        let n = 0;
        h.state.streamOf = () =>
            ++n === 1
                ? { fields: [field('a', 3)], rows: counting(500, (i) => [i])[Symbol.iterator](), pulled: 0 }
                : { fields: undefined, rows: [][Symbol.iterator](), header: { affectedRows: 7 }, pulled: 0 };
        const sets = await provider().executeBatchAsync!({ ...ctx('x', { readOnly: false }), maxRows: 3 }, ['SELECT a FROM big', 'UPDATE t SET x = 1']);
        expect(sets.map((x) => [x.statement, x.rowCount, x.affectedRows])).toEqual([['SELECT a FROM big', 4, undefined], ['UPDATE t SET x = 1', 0, 7]]);
        expect(h.state.calls.filter((c) => c.kind === 'stream')).toHaveLength(2);
        expect(texts()).toEqual(['START TRANSACTION', 'COMMIT']);
    });

    it('commits a writable script at the end', async () => {
        h.state.streamOf = () => ({ fields: undefined, rows: [][Symbol.iterator](), header: { affectedRows: 1 }, pulled: 0 });
        const sets = await provider().executeBatchAsync!(ctx('x', { readOnly: false }), ['INSERT INTO t VALUES (1)', 'INSERT INTO t VALUES (2)']);
        expect(sets.map((s) => s.affectedRows)).toEqual([1, 1]);
        expect(texts()).toEqual(['START TRANSACTION', 'COMMIT']);
    });

    it('throws the first failure naming the statement, with the sets that completed, and rolls back', async () => {
        let n = 0;
        h.state.streamOf = () => (++n === 1 ? { fields: [field('a', 3)], rows: [[1]][Symbol.iterator](), pulled: 0 } : new Error('You have an error in your SQL syntax'));
        const error = await provider().executeBatchAsync!(ctx('x', { readOnly: false }), ['SELECT 1 AS a', 'BOOM', 'SELECT 3']).catch((e) => e);
        expect(error.message).toBe('Statement 2 failed: You have an error in your SQL syntax');
        expect(error.results).toHaveLength(1);
        expect(error.results[0]).toMatchObject({ columns: ['a'], rows: [[1]], statement: 'SELECT 1 AS a' });
        expect(texts()).toEqual(['START TRANSACTION', 'ROLLBACK']);
        expect(h.state.calls.filter((c) => c.kind === 'stream')).toHaveLength(2);
    });
});

describe('explain', () => {
    const plan = {
        query_block: {
            select_id: 1,
            cost_info: { query_cost: '5.40' },
            nested_loop: [
                { table: { table_name: 'c', access_type: 'ALL', rows_examined_per_scan: 4, filtered: '100.00', cost_info: { prefix_cost: '1.05' } } },
                {
                    table: {
                        table_name: 'o',
                        access_type: 'ref',
                        possible_keys: ['customer_idx'],
                        key: 'customer_idx',
                        used_key_parts: ['customer_id'],
                        rows_examined_per_scan: 3,
                        attached_condition: '(`o`.`x` > 1)',
                        cost_info: { prefix_cost: '5.40' },
                    },
                },
            ],
        },
    };

    it('asks for the plan in a read-only transaction without ANALYZE and builds the tree', async () => {
        script([[/EXPLAIN/, [[[JSON.stringify(plan)]], [field('EXPLAIN', 253)]]]]);
        const result = await provider().explainAsync!(ctx('SELECT * FROM c JOIN o ON o.customer_id = c.id'));
        expect(texts(['query', 'execute'])).toEqual(['SET SESSION TRANSACTION READ ONLY', 'START TRANSACTION READ ONLY', 'EXPLAIN FORMAT=JSON SELECT * FROM c JOIN o ON o.customer_id = c.id', 'ROLLBACK']);
        expect(texts(['query', 'execute']).join(' ')).not.toMatch(/ANALYZE/i);
        expect(result.format).toBe('tree');
        expect(result.plan).toMatchObject({ label: 'Query block #1', cost: 5.4 });
        const loop = result.plan!.children[0];
        expect(loop.label).toBe('Nested loop');
        expect(loop.children.map((c) => [c.label, c.cost, c.rows, c.detail])).toEqual([
            ['ALL on c', 1.05, 4, undefined],
            ['ref on o using customer_idx', 5.4, 3, '(`o`.`x` > 1)'],
        ]);
        expect(loop.children[1].properties).toEqual([
            { name: 'possible_keys', value: 'customer_idx' },
            { name: 'used_key_parts', value: 'customer_id' },
        ]);
    });

    it('walks ordering, grouping, unions and subqueries', async () => {
        const nested = { query_block: { select_id: 1, ordering_operation: { using_filesort: true, grouping_operation: { using_temporary_table: true, table: { table_name: 't', access_type: 'index' } } }, attached_subqueries: [{ query_block: { select_id: 2, table: { table_name: 'u', access_type: 'eq_ref' } } }] } };
        script([[/EXPLAIN/, [[[nested]], []]]]);
        const result = await provider().explainAsync!(ctx('SELECT 1'));
        expect(result.plan!.children.map((c) => c.label)).toEqual(['Order', 'Query block #2'].map((l) => (l === 'Query block #2' ? 'Subquery #2' : l)));
        expect(result.plan!.children[0].children[0].label).toBe('Group');
        expect(result.plan!.children[0].children[0].children[0].label).toBe('index on t');
    });

    it('binds parameters and falls back to the JSON as text for a shape it does not know', async () => {
        const odd = { something: 'else' };
        script([[/EXPLAIN/, [[[JSON.stringify(odd)]], []]]]);
        const result = await provider().explainAsync!({ ...ctx('SELECT * FROM t WHERE a = @a'), parameters: { a: 1 } });
        expect(withText('EXPLAIN FORMAT=JSON')[0].values).toEqual([1]);
        expect(withText('EXPLAIN FORMAT=JSON')[0].text).toBe('EXPLAIN FORMAT=JSON SELECT * FROM t WHERE a = ?');
        expect(result.format).toBe('text');
        expect(result.text).toBe(JSON.stringify(odd, null, 2));
    });
});

describe('export', () => {
    it('hands over chunks of 500 rows, pulling more only after the receiver answered', async () => {
        streaming([field('id', 3), field('label', 253)], counting(1200, (i) => [i, `row ${i}`]));
        const events: string[] = [];
        const sizes: number[] = [];
        await provider().exportRowsAsync!(ctx('SELECT id, label FROM t', { maxRows: 100_000 }), async (columns, rows) => {
            expect(columns).toEqual(['id', 'label']);
            sizes.push(rows.length);
            events.push(`start ${sizes.length}`);
            const pulledBefore = h.state.streams[0].pulled;
            await new Promise((resolve) => setTimeout(resolve, 10));
            // The stream was paused while the receiver worked: at most the stream's own look-ahead was read meanwhile
            expect(h.state.streams[0].pulled - pulledBefore).toBeLessThanOrEqual(2);
            events.push(`end ${sizes.length}`);
        });
        expect(sizes).toEqual([500, 500, 200]);
        expect(events).toEqual(['start 1', 'end 1', 'start 2', 'end 2', 'start 3', 'end 3']);
        expect(texts().at(-1)).toBe('ROLLBACK');
    });

    it('stops after maxRows + 1 rows', async () => {
        streaming([field('id', 3)], counting(1_000_000, (i) => [i]));
        let total = 0;
        await provider().exportRowsAsync!(ctx('SELECT id FROM t', { maxRows: 600 }), async (_c, rows) => void (total += rows.length));
        expect(total).toBe(601);
        expect(h.state.streams[0].pulled).toBeLessThanOrEqual(603);
        expect(h.state.clients[0].destroyed).toBe(true);
    });

    it('stops on abort, kills the query and drops the connection', async () => {
        streaming([field('id', 3)], counting(1_000_000, (i) => [i]));
        const controller = new AbortController();
        const running = provider().exportRowsAsync!(ctx('SELECT id FROM t', { maxRows: 100_000, signal: controller.signal }), async () => {
            controller.abort();
            await new Promise((resolve) => setTimeout(resolve, 5));
        });
        await expect(running).rejects.toThrow();
        expect(withText('KILL QUERY')).toHaveLength(1);
        expect(h.state.clients[0].destroyed).toBe(true);
    });

    it('refuses a statement that returns no rows', async () => {
        streaming(undefined, [], { affectedRows: 1 });
        await expect(provider().exportRowsAsync!(ctx('DELETE FROM t', { readOnly: false, maxRows: 10 }), async () => undefined)).rejects.toThrow('Only a query that returns rows can be exported');
    });
});

describe('through the routes', () => {
    let dir: string;
    let cli: CliServerResult;

    beforeAll(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-my-routes-'));
        cli = createCliServer({
            dataDir: dir,
            allowAnonymousAdmin: true,
            configure: (b) => {
                b.addDataExplorerProvider(provider(), options({ name: 'my', maxRows: 1000, timeout: 30_000 }));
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
            [/information_schema\.TABLES t/, [[
                { table_name: 'orders', table_type: 'BASE TABLE', column_name: 'id', column_type: 'bigint', is_nullable: 'NO', column_key: 'PRI' },
            ], []]],
            [/pk_position/, [[{ name: 'id', pk_position: 1 }], []]],
            [/SELECT TABLE_ROWS AS table_rows/, [[{ table_rows: 3 }], []]],
            [/SELECT COUNT\(\*\) AS n/, [[[3]], []]],
            [/LIMIT \? OFFSET \?/, [[['9007199254740993'], [2]], [field('id', 8)]]],
            [/EXPLAIN FORMAT=JSON/, [[[JSON.stringify({ query_block: { select_id: 1, table: { table_name: 'orders', access_type: 'ALL', rows_examined_per_scan: 3 } } })]], []]],
        ]);
        h.state.streamOf = () => ({ fields: [field('a', 3), field('b', 3)], rows: [[1, 2]][Symbol.iterator](), pulled: 0 });
    });

    it('lists the objects and browses through the executor', async () => {
        const objects = (await request(cli.app).get(`${DE}/objects?source=my`).expect(200)).body;
        expect(objects.items.map((o: { name: string }) => o.name)).toEqual(['orders']);
        const browsed = (await request(cli.app).post(`${DE}/objects/browse`).send({ source: 'my', object: 'orders', size: 2 }).expect(200)).body;
        expect(browsed).toMatchObject({ success: true, columns: ['id'], columnTypes: ['bigint'], rows: [['9007199254740993'], [2]], total: 3 });
        expect((await request(cli.app).post(`${DE}/objects/browse`).send({ source: 'my', object: 'x`; DROP TABLE y; --' })).status).toBe(404);
        const explained = (await request(cli.app).post(`${DE}/explain`).send({ source: 'my', query: 'SELECT * FROM orders' }).expect(200)).body;
        expect(explained).toMatchObject({ source: 'my', format: 'tree', plan: { label: 'Query block #1' } });
    });

    it('executes two statements on one connection', async () => {
        const res = (await request(cli.app).post(`${DE}/execute`).send({ source: 'my', query: 'SELECT 1 AS a, 2 AS b; SELECT 1 AS a, 2 AS b' }).expect(200)).body;
        expect(res.success).toBe(true);
        expect(res.results).toHaveLength(2);
        expect(res.results[1]).toMatchObject({ columns: ['a', 'b'], rows: [[1, 2]] });
        expect(new Set(h.state.calls.filter((c) => c.kind === 'stream').map((c) => c.client)).size).toBe(1);
    });
});

describe('relations', () => {
    const columns = [[
        { table_name: 'customers', table_type: 'BASE TABLE', column_name: 'id', column_type: 'int', is_nullable: 'NO' },
        { table_name: 'customers', table_type: 'BASE TABLE', column_name: 'email', column_type: 'varchar(80)', is_nullable: 'YES' },
        { table_name: 'orders', table_type: 'BASE TABLE', column_name: 'id', column_type: 'int', is_nullable: 'NO' },
        { table_name: 'orders', table_type: 'BASE TABLE', column_name: 'customer_id', column_type: 'int', is_nullable: 'YES' },
        { table_name: 'orders', table_type: 'BASE TABLE', column_name: 'parent_id', column_type: 'int', is_nullable: 'YES' },
        { table_name: 'order items', table_type: 'BASE TABLE', column_name: 'order_id', column_type: 'int', is_nullable: 'NO' },
        { table_name: 'order items', table_type: 'BASE TABLE', column_name: 'line', column_type: 'int', is_nullable: 'NO' },
        { table_name: 'big', table_type: 'VIEW', column_name: 'id', column_type: 'int', is_nullable: 'YES' },
    ], []];
    const keys = [[
        { table_name: 'customers', index_name: 'PRIMARY', non_unique: 0, column_name: 'id' },
        { table_name: 'customers', index_name: 'email_uq', non_unique: 0, column_name: 'email' },
        { table_name: 'orders', index_name: 'PRIMARY', non_unique: 0, column_name: 'id' },
        { table_name: 'orders', index_name: 'pair_uq', non_unique: 0, column_name: 'customer_id' },
        { table_name: 'orders', index_name: 'pair_uq', non_unique: 0, column_name: 'parent_id' },
        { table_name: 'order items', index_name: 'PRIMARY', non_unique: 0, column_name: 'order_id' },
        { table_name: 'order items', index_name: 'PRIMARY', non_unique: 0, column_name: 'line' },
    ], []];
    const foreignKeys = [[
        { table_name: 'order items', name: 'items_order_fk', column_name: 'order_id', ref_schema: 'shop', ref_table: 'orders', ref_column: 'id', same_database: 1, on_delete: 'CASCADE', on_update: 'NO ACTION' },
        { table_name: 'orders', name: 'orders_customer_fk', column_name: 'customer_id', ref_schema: 'shop', ref_table: 'customers', ref_column: 'id', same_database: 1, on_delete: 'SET NULL', on_update: 'RESTRICT' },
        { table_name: 'orders', name: 'orders_parent_fk', column_name: 'parent_id', ref_schema: 'shop', ref_table: 'orders', ref_column: 'id', same_database: 1, on_delete: 'SET DEFAULT', on_update: 'NO ACTION' },
        { table_name: 'orders', name: 'orders_audit_fk', column_name: 'customer_id', ref_schema: 'audit', ref_table: 'log', ref_column: 'id', same_database: 0, on_delete: 'RESTRICT', on_update: 'RESTRICT' },
    ], []];
    const relationsScript = (): void =>
        script([
            [/information_schema\.TABLES t/, columns],
            [/information_schema\.STATISTICS/, keys],
            [/information_schema\.KEY_COLUMN_USAGE k/, foreignKeys],
        ]);

    it('reads three catalog queries of the current database, one per kind of thing, in a read-only transaction', async () => {
        relationsScript();
        const result = await provider().listRelationsAsync!({}, op());
        const catalogCalls = h.state.calls.filter((c) => c.kind === 'execute');
        expect(catalogCalls).toHaveLength(3);
        for (const call of catalogCalls) {
            expect(call.text).toContain('= DATABASE()');
            expect(call.values).toBeUndefined();
        }
        expect(catalogCalls[2].text).toContain('REFERENTIAL_CONSTRAINTS');
        expect(texts()).toEqual(['SET SESSION TRANSACTION READ ONLY', 'START TRANSACTION READ ONLY', 'ROLLBACK']);
        expect(result.objects.map((o) => [o.name, o.namespace, o.type])).toEqual([['customers', undefined, 'table'], ['orders', undefined, 'table'], ['order items', undefined, 'table'], ['big', undefined, 'view']]);
    });

    it('marks keys, keeps composite keys, a self reference and the rules, and names a foreign database as database.table', async () => {
        relationsScript();
        const { objects, relations } = await provider().listRelationsAsync!({}, op());
        const keyOf = (o: string, f: string) => objects.find((x) => x.name === o)!.fields.find((x) => x.name === f)!.key;
        expect(keyOf('customers', 'id')).toBe('primary');
        expect(keyOf('customers', 'email')).toBe('unique');
        expect(keyOf('order items', 'line')).toBe('primary');
        // a composite unique index marks nothing; a foreign key column is foreign
        expect(keyOf('orders', 'parent_id')).toBe('foreign');
        expect(keyOf('orders', 'customer_id')).toBe('foreign');
        expect(relations).toEqual([
            { name: 'items_order_fk', from: { object: 'order items', fields: ['order_id'] }, to: { object: 'orders', fields: ['id'] }, onDelete: 'cascade', onUpdate: 'no action' },
            { name: 'orders_customer_fk', from: { object: 'orders', fields: ['customer_id'] }, to: { object: 'customers', fields: ['id'] }, onDelete: 'set null', onUpdate: 'restrict' },
            { name: 'orders_parent_fk', from: { object: 'orders', fields: ['parent_id'] }, to: { object: 'orders', fields: ['id'] }, onDelete: 'set default', onUpdate: 'no action' },
            { name: 'orders_audit_fk', from: { object: 'orders', fields: ['customer_id'] }, to: { object: 'audit.log', fields: ['id'] }, onDelete: 'restrict', onUpdate: 'restrict' },
        ]);
    });

    it('keeps a composite foreign key in key order', async () => {
        script([
            [/information_schema\.TABLES t/, [[{ table_name: 'a', table_type: 'BASE TABLE', column_name: 'x', column_type: 'int', is_nullable: 'NO' }], []]],
            [/information_schema\.KEY_COLUMN_USAGE k/, [[
                { table_name: 'a', name: 'fk', column_name: 'y', ref_schema: 'shop', ref_table: 'b', ref_column: 'q', same_database: 1, on_delete: 'CASCADE', on_update: 'CASCADE' },
                { table_name: 'a', name: 'fk', column_name: 'x', ref_schema: 'shop', ref_table: 'b', ref_column: 'p', same_database: 1, on_delete: 'CASCADE', on_update: 'CASCADE' },
            ], []]],
        ]);
        const { relations } = await provider().listRelationsAsync!({}, op());
        expect(relations).toHaveLength(1);
        expect(relations[0].from.fields).toEqual(['y', 'x']);
        expect(relations[0].to.fields).toEqual(['q', 'p']);
    });
});

describe('access', () => {
    const identity = (account = 'it_rel_ro@%', version = '8.4.2') => [[{ account, db: 'shop', version }], []];
    const grantsRows = (...lines: string[]) => [lines.map((line) => ({ [`Grants for ${'it_rel_ro'}@%`]: line })), []];
    const listed = (...names: string[]): DataExplorerObject[] => names.map(object);
    const accessScript = (grants: string[] | Error, extra: { using?: string[] | Error; account?: string; version?: string } = {}): void =>
        script([
            [/^SELECT CURRENT_USER\(\)/, identity(extra.account, extra.version)],
            [/^SHOW GRANTS FOR CURRENT_USER\(\) USING/, () => { if (extra.using instanceof Error) throw extra.using; return grantsRows(...(extra.using ?? [])); }],
            [/^SHOW GRANTS$/, () => { if (grants instanceof Error) throw grants; return grantsRows(...grants); }],
        ]);
    const access = (names: string[]) => provider().describeAccessAsync!({ objects: async () => listed(...names), allowed: () => true }, op());

    it('reads CURRENT_USER() and SHOW GRANTS (no table name spliced anywhere) and splits the account into name and host', async () => {
        accessScript(["GRANT USAGE ON *.* TO `it_rel_ro`@`%`", "GRANT SELECT ON `shop`.`customers` TO `it_rel_ro`@`%`"], { account: 'it_rel_ro@10.0.%' });
        const result = await access(['customers', 'orders']);
        expect(texts(['query'])).toEqual(['SHOW GRANTS']);
        expect(h.state.calls.filter((c) => c.kind === 'execute').map((c) => c.text)).toEqual(['SELECT CURRENT_USER() AS account, DATABASE() AS db, VERSION() AS version']);
        expect(result.account).toEqual({ name: 'it_rel_ro', host: '10.0.%', database: 'shop', superuser: false });
        expect(result.server).toEqual({ product: 'MySQL', version: '8.4.2' });
        expect(result.grants).toEqual(["GRANT USAGE ON *.* TO `it_rel_ro`@`%`", "GRANT SELECT ON `shop`.`customers` TO `it_rel_ro`@`%`"]);
    });

    it('reads a table-level grant as read some, write none', async () => {
        accessScript(["GRANT USAGE ON *.* TO `it_rel_ro`@`%`", "GRANT SELECT ON `shop`.`customers` TO `it_rel_ro`@`%`"]);
        const result = await access(['customers', 'orders']);
        expect(result.objects).toEqual([{ object: 'customers', privileges: ['select'] }, { object: 'orders', privileges: [] }]);
        expect(result.summary).toEqual({ read: 'some', write: 'none', ddl: 'no', admin: 'no' });
    });

    it('expands a database-level grant to every object of that database, and a global one to all', async () => {
        accessScript(["GRANT SELECT, INSERT, UPDATE, DELETE ON `shop`.* TO `app`@`%`", "GRANT SELECT ON `other`.* TO `app`@`%`"]);
        const db = await access(['customers', 'orders']);
        expect(db.objects[0].privileges).toEqual(['select', 'insert', 'update', 'delete']);
        expect(db.summary).toEqual({ read: 'all', write: 'all', ddl: 'no', admin: 'no' });
        accessScript(["GRANT SELECT ON *.* TO `app`@`%`"]);
        const global = await access(['customers', 'orders']);
        expect(global.summary).toMatchObject({ read: 'all', write: 'none' });
        // no object listed: the summary is about the grants
        expect((await access([])).summary).toMatchObject({ read: 'all', write: 'none' });
        // a grant on tables only is some, as MySQL shows no other table
        accessScript(["GRANT SELECT, INSERT ON `shop`.`orders` TO `app`@`%`"]);
        expect((await access(['orders'])).summary).toMatchObject({ read: 'some', write: 'some' });
    });

    it('mixes global, database and table grants: the effective privileges are their union', async () => {
        accessScript([
            "GRANT SELECT ON *.* TO `app`@`%`",
            "GRANT INSERT ON `shop`.* TO `app`@`%`",
            "GRANT UPDATE, DELETE ON `shop`.`orders` TO `app`@`%`",
            "GRANT DELETE ON `elsewhere`.`orders` TO `app`@`%`",
        ]);
        const result = await access(['customers', 'orders']);
        expect(result.objects).toEqual([
            { object: 'customers', privileges: ['select', 'insert'] },
            { object: 'orders', privileges: ['select', 'insert', 'update', 'delete'] },
        ]);
        expect(result.summary).toMatchObject({ read: 'all', write: 'some' });
    });

    it('treats ALL PRIVILEGES WITH GRANT OPTION on *.* as a superuser, and shows GRANT OPTION as a verb', async () => {
        accessScript(["GRANT ALL PRIVILEGES ON *.* TO `root`@`%` WITH GRANT OPTION"], { account: 'root@%' });
        const root = await access(['customers']);
        expect(root.account.superuser).toBe(true);
        expect(root.summary).toEqual({ read: 'all', write: 'all', ddl: 'yes', admin: 'yes' });
        expect(root.objects[0].privileges).toContain('grant option');
        expect(root.objects[0].privileges).toContain('select');
        accessScript(["GRANT SELECT ON `shop`.* TO `a`@`%` WITH GRANT OPTION"]);
        const some = await access(['customers']);
        expect(some.objects[0].privileges).toEqual(['select', 'grant option']);
        expect(some.account.superuser).toBe(false);
        expect(some.summary.admin).toBe('no');
    });

    it('reads the spelled-out privileges of MySQL 8 next to dynamic ones as a superuser (found against a real 8.4 root)', async () => {
        accessScript([
            'GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, RELOAD, SHUTDOWN, PROCESS, FILE, REFERENCES, INDEX, ALTER, SHOW DATABASES, SUPER, CREATE VIEW, CREATE USER, TRIGGER, CREATE ROLE, DROP ROLE ON *.* TO `root`@`%` WITH GRANT OPTION',
            'GRANT ALLOW_NONEXISTENT_DEFINER,APPLICATION_PASSWORD_ADMIN,AUDIT_ADMIN,ROLE_ADMIN,SYSTEM_USER ON *.* TO `root`@`%` WITH GRANT OPTION',
        ], { account: 'root@%' });
        const result = await access(['customers']);
        expect(result.account).toMatchObject({ name: 'root', host: '%', superuser: true });
        expect(result.summary).toEqual({ read: 'all', write: 'all', ddl: 'yes', admin: 'yes' });
    });

    it('matches wildcard database names, with an escaped underscore literal', async () => {
        accessScript(["GRANT SELECT ON `sh%`.* TO `a`@`%`"]);
        expect((await access(['customers'])).objects[0].privileges).toEqual(['select']);
        accessScript(["GRANT SELECT ON `shop\\_x`.* TO `a`@`%`", "GRANT SELECT ON `sh_p`.* TO `a`@`%`"]);
        expect((await access(['customers'])).objects[0].privileges).toEqual(['select']);
        accessScript(["GRANT SELECT ON `shop\\_x`.* TO `a`@`%`"]);
        expect((await access(['customers'])).objects[0].privileges).toEqual([]);
    });

    it('ignores column-level grants, and says ddl yes for create, alter or drop and admin yes for administrator privileges', async () => {
        accessScript(["GRANT SELECT (id, email), UPDATE (email) ON `shop`.`customers` TO `a`@`%`", "GRANT CREATE, DROP ON `shop`.* TO `a`@`%`", "GRANT PROCESS, SYSTEM_VARIABLES_ADMIN ON *.* TO `a`@`%`"]);
        const result = await access(['customers']);
        expect(result.objects[0].privileges).toEqual(['create', 'drop']);
        expect(result.summary).toMatchObject({ read: 'none', write: 'none', ddl: 'yes', admin: 'yes' });
    });

    it('reads the roles of the account and the grants again USING them, quoting each part of a role name', async () => {
        accessScript(["GRANT `reporting`@`%`, `ro``x`@`h` TO `app`@`%`", "GRANT USAGE ON *.* TO `app`@`%`"], {
            using: ["GRANT USAGE ON *.* TO `app`@`%`", "GRANT SELECT ON `shop`.* TO `reporting`@`%`", "GRANT `reporting`@`%`, `ro``x`@`h` TO `app`@`%`"],
        });
        const result = await access(['customers']);
        expect(result.roles).toEqual(['reporting', 'ro`x@h']);
        expect(texts(['query']).at(-1)).toBe('SHOW GRANTS FOR CURRENT_USER() USING `reporting`@`%`, `ro``x`@`h`');
        expect(result.objects[0].privileges).toEqual(['select']);
        expect(result.grants).toHaveLength(3);
    });

    it('degrades a failing SHOW GRANTS to unknown and a note, and names MariaDB', async () => {
        accessScript(new Error('SELECT command denied'), { version: '11.4.2-MariaDB' });
        const result = await access(['customers']);
        expect(result.summary).toEqual({ read: 'unknown', write: 'unknown', ddl: 'unknown', admin: 'unknown' });
        expect(result.grants).toBeUndefined();
        expect(result.notes).toEqual(['Could not read the grants: SELECT command denied']);
        expect(result.server.product).toBe('MariaDB');
        // a failing role query keeps the plain grants and says so
        accessScript(["GRANT `r`@`%` TO `a`@`%`", "GRANT SELECT ON `shop`.* TO `a`@`%`"], { using: new Error('syntax error near USING') });
        const roles = await access(['customers']);
        expect(roles.objects[0].privileges).toEqual(['select']);
        expect(roles.notes).toEqual(['Could not read the grants of the roles: syntax error near USING']);
    });
});

describe('exact numeric parameters (coordinator item C)', () => {
    it('wraps the placeholder of a numeric string in CAST(? AS SIGNED) or DECIMAL(65,s), so MySQL compares it exactly and not as a double', async () => {
        const { exactNumericParameters } = await import('@qodalis/cli-server-abstractions');
        streaming([field('n', 3)], [[1]]);
        const parameters = exactNumericParameters({ big: '9007199254740993', dec: '12345678901234567890.25', n: 5 }, { big: 'integer', dec: 'decimal', n: 'integer' }, 'mysql');
        await provider().executeAsync({ ...ctx('SELECT n FROM t WHERE a = @big AND b = @dec AND c = @n'), parameters });
        const call = h.state.calls.find((c) => c.kind === 'stream')!;
        expect(call.text).toBe('SELECT n FROM t WHERE a = CAST(? AS SIGNED) AND b = CAST(? AS DECIMAL(65,2)) AND c = ?');
        expect(call.values).toEqual(['9007199254740993', '12345678901234567890.25', 5]);
    });
});
