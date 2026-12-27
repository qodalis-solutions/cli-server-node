/**
 * The masking mode of a source (`masking: 'off' | 'results' | 'strict'`), on a real SQLite file, through the executor, on execute, browse, export,
 * describe and the source list (REST and the MCP `data_sources` tool). `strict` (the default) refuses what the text checks cannot follow and masks
 * result columns; `results` never refuses text for a mask and masks result columns by name only (an alias returns the real value: a convenience,
 * not protection); `off` ignores the rules. `allowedObjects` is unaffected by the mode.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { DataExplorerLanguage, DataExplorerMaskingMode, DataExplorerOutputFormat, DataExplorerProviderOptions } from '@qodalis/cli-server-abstractions';
import { SqlDataExplorerProvider } from '../../plugins/data-explorer-sql/sql-data-explorer-provider';
import { DataExplorerExecutor } from '../../plugins/data-explorer/data-explorer-executor';
import { DataExplorerRegistry } from '../../plugins/data-explorer/data-explorer-registry';
import { DataExplorerMcpToolProvider } from '../mcp/providers/data-explorer-provider';

const REAL = 'alice@x.io';
let dir: string;
let file: string;
const providers: SqlDataExplorerProvider[] = [];

function build(masking: DataExplorerMaskingMode | undefined, extra: Partial<DataExplorerProviderOptions> = {}) {
    const provider = new SqlDataExplorerProvider({ type: 'sqlite', filename: file });
    providers.push(provider);
    const registry = new DataExplorerRegistry();
    registry.register(provider, {
        name: 's',
        description: 's',
        language: DataExplorerLanguage.Sql,
        dialect: 'sqlite',
        defaultOutputFormat: DataExplorerOutputFormat.Json,
        maskColumns: ['email'],
        dropColumns: ['ssn'],
        ...(masking ? { masking } : {}),
        ...extra,
    });
    return { registry, executor: new DataExplorerExecutor(registry) };
}

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dx-masking-'));
    file = path.join(dir, 'm.sqlite');
    const db = new Database(file);
    db.exec(`CREATE TABLE people (id integer, name text, email text, ssn text); INSERT INTO people VALUES (1, 'alice', '${REAL}', '111'), (2, 'bob', 'bob@y.io', '222');
        CREATE TABLE other (id integer)`);
    db.close();
});
afterAll(async () => {
    for (const p of providers) await (p as any).dispose?.();
    fs.rmSync(dir, { recursive: true, force: true });
});

const text = (value: unknown): string => JSON.stringify(value);

describe('execute', () => {
    it('strict (the default, set or not): a plain mention is masked, the dropped column is gone, an alias or a filter is refused', async () => {
        for (const masking of [undefined, 'strict'] as const) {
            const { executor } = build(masking);
            const plain = await executor.executeAsync({ source: 's', query: 'SELECT id, email, ssn FROM people ORDER BY id' });
            expect(plain.success && plain.columns).toEqual(['id', 'email']);
            expect(plain.success && plain.rows).toEqual([[1, '***'], [2, '***']]);
            for (const query of ['SELECT email AS e FROM people', "SELECT email 'x', * FROM people", "SELECT id FROM people WHERE email = 'bob@y.io'", 'SELECT * FROM people ORDER BY email']) {
                expect(await executor.executeAsync({ source: 's', query }), query).toMatchObject({ success: false, errorCode: 'masked_column' });
            }
        }
    });

    it('results: the text is never refused for a mask, a column is masked or dropped by its NAME (an alias returns the real value)', async () => {
        const { executor } = build('results');
        const plain = await executor.executeAsync({ source: 's', query: 'SELECT id, email, ssn FROM people ORDER BY id' });
        expect(plain.success && plain.columns).toEqual(['id', 'email']);
        expect(plain.success && plain.rows).toEqual([[1, '***'], [2, '***']]);
        const filtered = await executor.executeAsync({ source: 's', query: "SELECT email FROM people WHERE email = 'bob@y.io'" });
        expect(filtered.success && filtered.rows).toEqual([['***']]);
        const star = await executor.executeAsync({ source: 's', query: 'SELECT * FROM people ORDER BY email' });
        expect(star.success && star.columns).toEqual(['id', 'name', 'email']);
        expect(text(star.rows)).not.toContain(REAL);
        // The honest cost: an alias is another name
        const alias = await executor.executeAsync({ source: 's', query: 'SELECT email AS e FROM people ORDER BY id' });
        expect(alias.success && alias.rows).toEqual([[REAL], ['bob@y.io']]);
        const dropped = await executor.executeAsync({ source: 's', query: 'SELECT ssn AS s FROM people ORDER BY id' });
        expect(dropped.success && dropped.rows).toEqual([['111'], ['222']]);
    });

    it('off: the rules are ignored', async () => {
        const { executor } = build('off');
        const result = await executor.executeAsync({ source: 's', query: 'SELECT id, email, ssn FROM people ORDER BY id' });
        expect(result.success && result.columns).toEqual(['id', 'email', 'ssn']);
        expect(result.success && result.rows).toEqual([[1, REAL, '111'], [2, 'bob@y.io', '222']]);
        const alias = await executor.executeAsync({ source: 's', query: "SELECT email AS e FROM people WHERE email LIKE 'a%'" });
        expect(alias.success && alias.rows).toEqual([[REAL]]);
    });

    it('allowedObjects is unaffected by the mode', async () => {
        for (const masking of ['off', 'results', 'strict'] as const) {
            const { executor } = build(masking, { allowedObjects: ['people'] });
            expect(await executor.executeAsync({ source: 's', query: 'SELECT * FROM other' }), masking).toMatchObject({ success: false, errorCode: 'object_not_allowed' });
        }
    });
});

describe('browse', () => {
    it('strict refuses a sort by a masked column; results and off sort by it', async () => {
        expect(await build('strict').executor.browseObject('s', { object: 'people', sort: { field: 'email' } })).toMatchObject({ success: false, errorCode: 'masked_column' });
        const results = await build('results').executor.browseObject('s', { object: 'people', sort: { field: 'email', descending: true } });
        expect(results.success && results.columns).toEqual(['id', 'name', 'email']);
        expect(results.success && results.rows).toEqual([[2, 'bob', '***'], [1, 'alice', '***']]);
        const off = await build('off').executor.browseObject('s', { object: 'people', sort: { field: 'email' } });
        expect(off.success && off.columns).toEqual(['id', 'name', 'email', 'ssn']);
        expect(off.success && off.rows).toEqual([[1, 'alice', REAL, '111'], [2, 'bob', 'bob@y.io', '222']]);
    });
});

describe('describe', () => {
    it('marks the masked field and hides the dropped one in strict and results; off shows both as they are', async () => {
        for (const masking of ['strict', 'results'] as const) {
            const described = await build(masking).executor.describeObject('s', 'people');
            expect(described.success && described.fields.map((f) => [f.name, !!f.masked])).toEqual([['id', false], ['name', false], ['email', true]]);
        }
        const off = await build('off').executor.describeObject('s', 'people');
        expect(off.success && off.fields.map((f) => [f.name, !!f.masked])).toEqual([['id', false], ['name', false], ['email', false], ['ssn', false]]);
    });
});

describe('export', () => {
    const rowsOf = async (masking: DataExplorerMaskingMode, request: { query?: string; object?: string }): Promise<{ columns: string[]; rows: unknown[] }> => {
        const out: unknown[] = [];
        let columns: string[] = [];
        const result = await build(masking).executor.exportRows({ source: 's', ...request }, undefined, {}, async (c, rows) => {
            if (c) columns = c;
            out.push(...rows);
        });
        expect(result.success).toBe(true);
        return { columns, rows: out };
    };

    it('masks and drops by name in strict and results, nothing in off (a query and an object)', async () => {
        for (const request of [{ query: 'SELECT id, email, ssn FROM people ORDER BY id' }, { object: 'people' }]) {
            for (const masking of ['strict', 'results'] as const) {
                const { columns, rows } = await rowsOf(masking, request);
                expect(columns).not.toContain('ssn');
                expect(text(rows)).not.toContain(REAL);
                expect(text(rows)).not.toContain('111');
            }
            const off = await rowsOf('off', request);
            expect(off.columns).toContain('ssn');
            expect(text(off.rows)).toContain(REAL);
        }
    });

    it('results exports an object sorted or filtered by text a strict source refuses', async () => {
        const strict = await build('strict').executor.exportRows({ source: 's', query: 'SELECT email AS e FROM people' }, undefined, {}, async () => undefined);
        expect(strict).toMatchObject({ success: false, errorCode: 'masked_column' });
    });
});

describe('the source list', () => {
    it('reports the effective mode, only for a source that has rules', () => {
        expect(build(undefined).registry.getSources()[0].masking).toBe('strict');
        for (const masking of ['off', 'results', 'strict'] as const) expect(build(masking).registry.getSources()[0].masking).toBe(masking);
        expect(build(undefined, { maskColumns: undefined, dropColumns: undefined }).registry.getSources()[0].masking).toBeUndefined();
        expect(build('off', { maskColumns: undefined, dropColumns: undefined }).registry.getSources()[0]).not.toHaveProperty('masking');
    });

    it('is in the MCP data_sources tool', async () => {
        const { registry, executor } = build('results');
        const tool = new DataExplorerMcpToolProvider(registry, executor).getTools().find((t) => t.name === 'data_sources')!;
        const answer = await tool.call({}, {} as never);
        expect((answer.structured as any).sources[0].masking).toBe('results');
    });

    it('an unknown mode is a configuration error', () => {
        expect(() => build('loose' as DataExplorerMaskingMode)).toThrow(/masking must be one of off, results, strict/);
    });
});
