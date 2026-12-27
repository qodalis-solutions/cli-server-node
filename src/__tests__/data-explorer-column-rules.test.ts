/**
 * V1 (2026-12-27): a mask or drop rule in any form the configuration accepts (`salary`, `emp.salary`, `*.salary`, `sal*`,
 * `*.sal*`, any case) is honoured by browse sort, `fields`, describe, relations and `columnTypes` exactly as by the query path:
 * one function (`columnHit` / `columnMatcher`) decides.
 */
import { describe, it, expect } from 'vitest';
import {
    DataExplorerCaller,
    DataExplorerLanguage,
    DataExplorerOutputFormat,
    DataExplorerProviderOptions,
    IDataExplorerProvider,
} from '@qodalis/cli-server-abstractions';
import { DataExplorerExecutor } from '../../plugins/data-explorer/data-explorer-executor';
import { DataExplorerRegistry } from '../../plugins/data-explorer/data-explorer-registry';
import { DataExplorerMcpToolProvider } from '../mcp/providers/data-explorer-provider';
import { applyColumnPolicy } from '../../plugins/data-explorer/policy/results';

const L = DataExplorerLanguage;
const ALICE: DataExplorerCaller = { userId: 'alice', userName: 'Alice' };

function build(language: DataExplorerLanguage, names: string[], extra: Partial<DataExplorerProviderOptions>) {
    const browses: { fields?: string[] }[] = [];
    const provider: IDataExplorerProvider = {
        capabilities: { browse: 'page', browseSort: true },
        async executeAsync() {
            throw new Error('not used');
        },
        async listObjectsAsync() {
            return { items: [{ name: 'emp', label: 'emp', type: 'table' }], total: 1 };
        },
        async describeObjectAsync() {
            return { fields: names.map((n) => ({ name: n, type: 'text' })), indexes: [{ name: 'i', fields: ['salary'], unique: false }], references: [], properties: [] };
        },
        async browseObjectAsync(_o, _req, fields) {
            browses.push({ fields });
            const cols = fields ?? names;
            return { columns: cols, columnTypes: cols.map(() => 'text'), rows: [cols.map((c) => `v-${c}`)], rowCount: 1, truncated: false, executionTime: 1, size: 5 };
        },
    };
    const registry = new DataExplorerRegistry();
    registry.register(provider, { name: 'db', description: 'd', language, defaultOutputFormat: DataExplorerOutputFormat.Table, ...extra });
    const executor = new DataExplorerExecutor(registry);
    return { executor, registry, browses };
}

const SQL_FORMS = ['salary', 'emp.salary', '*.salary', 'sal*', '*.sal*', 'EMP.Salary', 'public.emp.salary', 's?lary'.replace('?', 'a')];

describe('column rules of browse equal the query path (V1)', () => {
    describe.each(SQL_FORMS)('SQL rule %s', (rule) => {
        const names = ['id', 'salary', 'ssn'];
        it('mask: sorting by the field is refused, as the query path masks it', async () => {
            const { executor, browses } = build(L.Sql, names, { maskColumns: [rule] });
            // the rule masks the column in a result of the query path
            const probe = applyColumnPolicy({ success: true, columns: ['salary'], rows: [[900]] } as never, { language: L.Sql, maskColumns: [rule] } as never);
            expect((probe.rows as unknown[][])[0][0]).toBe('***');
            const sorted = await executor.browseObject('db', { object: 'emp', sort: { field: 'salary' } }, ALICE);
            expect(sorted).toMatchObject({ success: false, errorCode: 'masked_column' });
            expect(browses).toEqual([]);
            const described = await executor.describeObject('db', 'emp', ALICE);
            expect(described.success && described.fields.find((f) => f.name === 'salary')?.masked).toBe(true);
            expect((await executor.browseObject('db', { object: 'emp', sort: { field: 'id' } }, ALICE)).success).toBe(true);
        });
        it('drop: the field is gone from describe, from `fields` and from columnTypes', async () => {
            const { executor, browses } = build(L.Sql, names, { dropColumns: [rule] });
            const described = await executor.describeObject('db', 'emp', ALICE);
            expect(described.success && described.fields.map((f) => f.name)).toEqual(['id', 'ssn']);
            expect(described.success && described.indexes).toEqual([]);
            const answer = await executor.browseObject('db', { object: 'emp' }, ALICE);
            expect((browses.at(-1) as { fields: string[] }).fields).toEqual(['id', 'ssn']);
            expect(answer.success && answer.columns).toEqual(['id', 'ssn']);
            expect(await executor.browseObject('db', { object: 'emp', sort: { field: 'salary' } }, ALICE)).toMatchObject({ success: false, errorCode: 'not_supported' });
        });
        it('MCP data_browse refuses the sort and never lists the dropped field', async () => {
            const masked = build(L.Sql, names, { maskColumns: [rule] });
            const tools = new DataExplorerMcpToolProvider(masked.registry, masked.executor).getTools();
            const browse = tools.find((t) => t.name === 'data_browse')!;
            const answer = await browse.call({ source: 'db', object: 'emp', sort: { field: 'salary' } }, {} as never);
            expect(answer.isError).toBe(true);
            expect(answer.structured).toMatchObject({ errorCode: 'masked_column' });
            const dropped = build(L.Sql, names, { dropColumns: [rule] });
            const t2 = new DataExplorerMcpToolProvider(dropped.registry, dropped.executor).getTools();
            const ok = await t2.find((t) => t.name === 'data_browse')!.call({ source: 'db', object: 'emp' }, {} as never);
            expect(JSON.stringify(ok)).not.toContain('v-salary');
        });
    });

    it('a rule that names no column (`emp.*`) matches nothing, in browse and in the query path alike', async () => {
        const { executor } = build(L.Sql, ['id', 'salary'], { maskColumns: ['emp.*'] });
        const described = await executor.describeObject('db', 'emp', ALICE);
        expect(described.success && described.fields.every((f) => !f.masked)).toBe(true);
    });

    describe.each([
        ['address.city', 'address'],
        ['*.city', 'address'],
        ['city', 'address'],
        ['address.*', 'address'],
        ['pay', 'pay'],
    ])('document rule %s', (rule, sortField) => {
        it('mask: a sort by the field (or the object holding it) is refused', async () => {
            const { executor } = build(L.Json, ['id', 'pay', 'address', 'address.city'], { maskColumns: [rule] });
            expect(await executor.browseObject('db', { object: 'emp', sort: { field: sortField } }, ALICE)).toMatchObject({ success: false, errorCode: 'masked_column' });
            expect((await executor.browseObject('db', { object: 'emp', sort: { field: 'id' } }, ALICE)).success).toBe(true);
        });
        it('mask: a sort by the dotted path itself is refused', async () => {
            const { executor } = build(L.Json, ['id', 'pay', 'address', 'address.city'], { maskColumns: [rule] });
            if (rule === 'pay') return;
            expect(await executor.browseObject('db', { object: 'emp', sort: { field: 'address.city' } }, ALICE)).toMatchObject({ success: false, errorCode: 'masked_column' });
        });
    });

    it('a document mask `email` also covers the path contact.email', async () => {
        const { executor } = build(L.Json, ['id', 'contact', 'contact.email'], { maskColumns: ['email'] });
        expect(await executor.browseObject('db', { object: 'emp', sort: { field: 'contact.email' } }, ALICE)).toMatchObject({ success: false, errorCode: 'masked_column' });
    });
});

import { ConfirmationTokens } from '../../plugins/data-explorer/data-explorer-confirmation';

describe('a full used-token set does not refuse every write', () => {
    const binding = { caller: 'a', source: 's', statements: ['DELETE FROM t'], parameters: {} } as never;
    it('evicts expired entries first, then the oldest, and keeps single use for the rest', () => {
        let t = 1_000_000;
        const tokens = new ConfirmationTokens(() => 'k', () => t, 3);
        const issued = [0, 1, 2, 3].map(() => tokens.issue(binding));
        expect(tokens.consume(issued[0], binding)).toBe(true);
        expect(tokens.consume(issued[1], binding)).toBe(true);
        expect(tokens.consume(issued[2], binding)).toBe(true);
        // full of live entries: the next write is still accepted, the oldest entry is evicted
        expect(tokens.consume(issued[3], binding)).toBe(true);
        expect(tokens.consume(issued[3], binding)).toBe(false);
        expect(tokens.consume(issued[2], binding)).toBe(false);
        // the evicted one (the oldest, still unexpired) is the documented trade-off: it can be used once more
        expect(tokens.consume(issued[0], binding)).toBe(true);
        // expired entries go first
        t += 6 * 60_000;
        const fresh = tokens.issue(binding);
        expect(tokens.consume(fresh, binding)).toBe(true);
        expect(tokens.consume(fresh, binding)).toBe(false);
    });
});

import { exactNumericParameters, InvalidParameterError } from '@qodalis/cli-server-abstractions';

describe('a MySQL decimal with more than 30 places is refused, not cut', () => {
    it('refuses 31 places, accepts 30', () => {
        expect(() => exactNumericParameters({ d: '0.' + '1'.repeat(31) }, { d: 'decimal' }, 'mysql')).toThrow(InvalidParameterError);
        expect(() => exactNumericParameters({ d: '0.' + '1'.repeat(30) }, { d: 'decimal' }, 'mysql')).not.toThrow();
    });
});

import { scrubSecrets } from '@qodalis/cli-server-abstractions';

describe('the scrubber removes a password that holds an @', () => {
    it('postgres://u:p@ss@host', () => {
        expect(scrubSecrets('bad postgres://admin:p@ssw0rd@db.local:5432/x')).toBe('bad postgres://***@db.local:5432/x');
        expect(scrubSecrets('see http://h/x then mail a@b.c')).toBe('see http://h/x then mail a@b.c');
    });
});

describe('V1 documents and quoted rules (follow-up 4)', () => {
    it.each([
        [['address'], 'address.city', true],
        [['address'], 'address.geo.lat', true],
        [['address'], 'addressbook.x', false],
        [['b.c'], 'a.b.c', true],
        [['b.c'], 'a.b.c.d', true],
        [['b.c'], 'a.b', false],
        [['c'], 'a.b.c', true],
        [['*.city'], 'address.city', true],
        [['a.b'], 'x.a.b.c', true],
    ])('document rule %j covers the path %s: %s', async (rules, field, covered) => {
        const names = ['id', 'address', 'address.city', 'address.geo.lat', 'addressbook.x', 'a.b.c', 'a.b.c.d', 'a.b', 'x.a.b.c'];
        const masked = build(L.Json, names, { maskColumns: rules });
        const described = await masked.executor.describeObject('db', 'emp', ALICE);
        expect(described.success && described.fields.find((f) => f.name === field)?.masked === true).toBe(covered);
        const sorted = await masked.executor.browseObject('db', { object: 'emp', sort: { field } }, ALICE);
        if (covered) expect(sorted.success).toBe(false);
        const dropped = build(L.Json, names, { dropColumns: rules });
        const d2 = await dropped.executor.describeObject('db', 'emp', ALICE);
        expect(d2.success && d2.fields.some((f) => f.name === field)).toBe(!covered);
        const b = await dropped.executor.browseObject('db', { object: 'emp' }, ALICE);
        expect(covered ? (dropped.browses.at(-1)!.fields ?? []).includes(field) : true).toBe(!covered);
        expect(b.success).toBe(true);
    });

    it.each([['"salary"'], ['[salary]'], ['`salary`'], ["'salary'"], ['emp."salary"'], ['"emp"."salary"'], ['emp.[salary]'], ['*."salary"']])('the quoted SQL rule %s is the same as the unquoted one', async (rule) => {
        const { executor } = build(L.Sql, ['id', 'salary'], { maskColumns: [rule] });
        const probe = applyColumnPolicy({ success: true, columns: ['salary'], rows: [[900]] } as never, { language: L.Sql, maskColumns: [rule] } as never);
        expect((probe.rows as unknown[][])[0][0]).toBe('***');
        expect(await executor.browseObject('db', { object: 'emp', sort: { field: 'salary' } }, ALICE)).toMatchObject({ success: false, errorCode: 'masked_column' });
    });
});
