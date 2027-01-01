/**
 * Data explorer policy, third round of security fixes (spec: web-cli
 * docs/superpowers/specs/2026-12-26-data-explorer-workbench-design.md): the length bound, the hostile-input timing at
 * exactly 100,000 characters for every shape of the review's timing tables (star runs, dotted runs, emoji runs, the
 * SQL sweep), no regular expression built from request text, and the rules that need a returned value rather than an
 * allowed / refused decision (the decisions are `policyRegressions` vectors, shared with the Python and .NET ports).
 */
import { describe, expect, it } from 'vitest';
import { DataExplorerLanguage, DataExplorerProviderOptions } from '@qodalis/server-abstractions';
import {
    MAX_QUERY_LENGTH,
    applyColumnPolicy,
    filterSchema,
    isObjectAllowed,
    maskedColumnError,
    maskedResultError,
    objectsError,
    outsideAccessError,
    queryLengthError,
    queryObjects,
    queryTextFunctionError,
    readOnlyError,
    splitSqlStatements,
    statementKind,
    writeEstimateQuery,
} from '../../plugins/data-explorer/data-explorer-policy';
import { expectNoHang } from './data-explorer-timing';
import { round3TimingSuite } from './data-explorer-round3-timing';

const L = DataExplorerLanguage;
const N = MAX_QUERY_LENGTH;

function opts(extra: Partial<DataExplorerProviderOptions> = {}): DataExplorerProviderOptions {
    return { name: 't', language: L.Sql, ...extra } as DataExplorerProviderOptions;
}


describe('the length bound', () => {
    it('exports the bound and the check', () => {
        expect(MAX_QUERY_LENGTH).toBe(100000);
        expect(queryLengthError('a'.repeat(100000))).toBeUndefined();
        expect(queryLengthError('a'.repeat(100001))).toBe('The query is longer than 100,000 characters');
        expect(queryLengthError('')).toBeUndefined();
    });

    it('every checking function answers at once for a longer text', () => {
        const over = 'SELECT 1 /* ' + ' '.repeat(N) + ' */';
        const message = 'The query is longer than 100,000 characters';
        expect(readOnlyError(L.Sql, over)).toBe(message);
        expect(readOnlyError(L.Redis, over)).toBe(message);
        expect(readOnlyError(L.Elasticsearch, over)).toBe(message);
        expect(readOnlyError(L.Json, over)).toBe(message);
        expect(outsideAccessError(L.Sql, over)).toBe(message);
        expect(queryTextFunctionError(L.Sql, over)).toBe(message);
        expect(objectsError(opts({ allowedObjects: ['t'] }), over)).toBe(message);
        expect(maskedColumnError(opts({ maskColumns: ['email'] }), over)).toBe(message);
        expect(maskedColumnError(opts({ language: L.Elasticsearch, maskColumns: ['email'] }), over)).toBe(message);
        expect(maskedResultError(opts({ maskColumns: ['email'] }), over, ['a'])).toBe(message);
        expect(splitSqlStatements(over)).toEqual([over]);
        expect(splitSqlStatements(over, 'mssql')).toEqual([over]);
        expect(statementKind(L.Sql, over)).toBe('other-write');
        expect(statementKind(L.Redis, over)).toBe('other-write');
        expect(writeEstimateQuery(L.Sql, 'DELETE FROM t WHERE ' + ' '.repeat(N))).toBeUndefined();
        expect(queryObjects(L.Sql, over)).toBeUndefined();
        // Every call answers from the length alone: a single hang guard, no speed bound
        expectNoHang('over the bound', () => {
            readOnlyError(L.Sql, over);
            splitSqlStatements(over);
            queryObjects(L.Sql, over);
        });
    });

    it('a text of exactly the bound is still read', () => {
        const q = 'SELECT 1' + ' '.repeat(N - 8);
        expect(q.length).toBe(N);
        expect(readOnlyError(L.Sql, q)).toBeUndefined();
        expect(splitSqlStatements(q)).toEqual(['SELECT 1']);
        expect(statementKind(L.Sql, q)).toBe('read');
    });
});

// The hostile-input timing tables: a small text here (every call and shape stays covered on each pull request), the 100,000-character
// bound in data-explorer-policy-round3.heavy.test.ts (`npm run test:heavy`)
round3TimingSuite(4_000);

describe('S9: no regular expression is built from request text', () => {
    it('the checks construct none, on every language, whatever the request holds', () => {
        const RealRegExp = RegExp;
        let constructed = 0;
        (globalThis as { RegExp: unknown }).RegExp = new Proxy(RealRegExp, {
            construct(target, args, newTarget) {
                constructed++;
                return Reflect.construct(target, args, newTarget);
            },
            apply(target, thisArg, args) {
                constructed++;
                return Reflect.apply(target, thisArg, args);
            },
        });
        try {
            const sql = ['SELECT * FROM orders WHERE a.b.c = 1', 'SELECT [use] FROM orders o JOIN (customers) c ON 1=1', "SELECT '(' FROM t"];
            for (const q of sql) {
                for (const o of [{ allowedObjects: ['orders*', 'public.*'] }, { maskColumns: ['email', '*.ssn', 'users.ssn'] }, { dropColumns: ['email*'], readOnly: true }]) {
                    objectsError(opts(o), q);
                    maskedColumnError(opts(o), q);
                    readOnlyError(L.Sql, q, 'mssql');
                    outsideAccessError(L.Sql, q);
                    statementKind(L.Sql, q);
                    writeEstimateQuery(L.Sql, 'DELETE FROM t WHERE ' + q.slice(0, 20));
                }
            }
            const es = ['GET /orders/_search?sort=a*b*c*d:desc&q=x*:y', 'GET /orders/_search\n{"fields":["a*"],"aggs":{"x":{"terms":{"field":"y"}}}}'];
            for (const q of es) {
                for (const o of [{ allowedObjects: ['orders*'] }, { maskColumns: ['email', '*.ssn'] }]) {
                    objectsError(opts({ ...o, language: L.Elasticsearch }), q);
                    maskedColumnError(opts({ ...o, language: L.Elasticsearch }), q);
                }
            }
            const mongo = ["db.orders.find({email: 'a'}).sort({'a.b': 1})", "db.orders.aggregate([{$group: {_id: '$a.b.c'}}])"];
            for (const q of mongo) {
                maskedColumnError(opts({ language: L.Shell, maskColumns: ['email', 'a.*'] }), q);
                objectsError(opts({ language: L.Shell, allowedObjects: ['orders*'] }), q);
            }
            objectsError(opts({ language: L.Redis, allowedObjects: ['rates:*'] }), 'KEYS rates:a*b*');
            isObjectAllowed('a.b', ['a.*', 'b'], L.Sql);
            applyColumnPolicy({ columns: ['a', 'ssn'], rows: [[1, 2]] } as never, opts({ maskColumns: ['*.ssn'] }));
        } finally {
            (globalThis as { RegExp: unknown }).RegExp = RealRegExp;
        }
        expect(constructed).toBe(0);
    });
});

describe('S10: a dotted mask pattern works for results', () => {
    const rowsOf = (result: { rows: unknown }): unknown => result.rows;

    it('SQL: `users.ssn` and `*.ssn` match a result column called ssn, in rows of arrays and of objects', () => {
        for (const pattern of ['ssn', 'users.ssn', '*.ssn', 'SSN', 'users.SSN']) {
            const array = applyColumnPolicy({ columns: ['id', 'ssn'], rows: [[1, '123']] } as never, opts({ maskColumns: [pattern] }));
            expect(rowsOf(array), pattern).toEqual([[1, '***']]);
            const object = applyColumnPolicy({ rows: [{ id: 1, ssn: '123' }] } as never, opts({ maskColumns: [pattern] }));
            expect(rowsOf(object), pattern).toEqual([{ id: 1, ssn: '***' }]);
            const dropped = applyColumnPolicy({ columns: ['id', 'ssn'], rows: [[1, '123']] } as never, opts({ dropColumns: [pattern] }));
            expect(dropped.columns, pattern).toEqual(['id']);
            expect(rowsOf(dropped), pattern).toEqual([[1]]);
        }
    });

    it('SQL: a pattern that ends in a wildcard (`users.*`) names no column of a result and masks nothing', () => {
        const result = applyColumnPolicy({ columns: ['id', 'ssn'], rows: [[1, '123']] } as never, opts({ maskColumns: ['users.*'] }));
        expect(rowsOf(result)).toEqual([[1, '123']]);
    });

    it('SQL: a JSON column is masked as a document', () => {
        const result = applyColumnPolicy(
            { columns: ['id', 'data'], rows: [[1, '{"contact":{"email":"a@b.c","name":"n"}}']] } as never,
            opts({ maskColumns: ['contact.email'] }),
        );
        expect(rowsOf(result)).toEqual([[1, '{"contact":{"email":"***","name":"n"}}']]);
    });

    it('documents: `contact.email` is masked by email, contact.email, *.email and contact.*', () => {
        for (const pattern of ['email', 'contact.email', '*.email', 'contact.*', 'CONTACT.EMAIL']) {
            const result = applyColumnPolicy(
                { rows: [{ name: 'n', contact: { email: 'a@b.c', phone: '1' }, other: { email: 'x' } }] } as never,
                opts({ language: L.Shell, maskColumns: [pattern] }),
            );
            const row = (rowsOf(result) as Record<string, any>[])[0];
            expect(row.contact.email, pattern).toBe('***');
            expect(row.name, pattern).toBe('n');
            if (pattern === 'contact.email' || pattern === 'CONTACT.EMAIL') {
                expect(row.contact.phone, pattern).toBe('1');
                expect(row.other.email, pattern).toBe('x');
            }
            if (pattern === 'contact.*') {
                expect(row.contact.phone, pattern).toBe('***');
                expect(row.other.email, pattern).toBe('x');
            }
        }
    });

    it('documents: a dotted pattern drops the nested key', () => {
        const result = applyColumnPolicy(
            { rows: [{ contact: { email: 'a@b.c', phone: '1' } }] } as never,
            opts({ language: L.Shell, dropColumns: ['contact.email'] }),
        );
        expect(rowsOf(result)).toEqual([{ contact: { phone: '1' } }]);
    });

    it('Elasticsearch: a flattened key of the fields response is masked by the last part, the path and a pattern over it', () => {
        for (const pattern of ['email', 'contact.email', '*.email', 'contact.*']) {
            const result = applyColumnPolicy(
                { rows: [{ fields: { 'contact.email': ['a@b.c'], status: ['paid'] } }] } as never,
                opts({ language: L.Elasticsearch, maskColumns: [pattern] }),
            );
            expect(rowsOf(result), pattern).toEqual([{ fields: { 'contact.email': '***', status: ['paid'] } }]);
        }
    });

    it('Elasticsearch: a hit under _source is masked by a path from the hit', () => {
        const result = applyColumnPolicy(
            { rows: [{ hits: { hits: [{ _source: { contact: { email: 'a@b.c' } } }] } }] } as never,
            opts({ language: L.Elasticsearch, maskColumns: ['contact.email'] }),
        );
        expect(JSON.stringify(rowsOf(result))).toContain('"email":"***"');
    });

    it('the schema drops a column by `table.column` and by the last part', () => {
        const schema = {
            tables: [
                { name: 'public.users', columns: [{ name: 'id' }, { name: 'ssn' }] },
                { name: 'public.orders', columns: [{ name: 'id' }, { name: 'ssn' }] },
            ],
        } as never;
        const one = filterSchema(schema, opts({ dropColumns: ['users.ssn'] }));
        expect(one.tables.map((t) => t.columns.map((c) => c.name))).toEqual([['id'], ['id', 'ssn']]);
        const any = filterSchema(schema, opts({ dropColumns: ['*.ssn'] }));
        expect(any.tables.map((t) => t.columns.map((c) => c.name))).toEqual([['id'], ['id']]);
    });
});

describe('F3: the dialect decides which words are statements', () => {
    it('readOnlyError takes the dialect: USE is a MySQL and SQL Server statement, no PostgreSQL one', () => {
        const q = 'SELECT 1 USE otherdb';
        expect(readOnlyError(L.Sql, q, 'postgres')).toBeUndefined();
        expect(readOnlyError(L.Sql, q, 'sqlite')).toBeUndefined();
        expect(readOnlyError(L.Sql, q, 'mysql')).toBe('Read-only source: USE is not allowed');
        expect(readOnlyError(L.Sql, q, 'mssql')).toBe('Read-only source: USE is not allowed');
        expect(readOnlyError(L.Sql, q)).toBe('Read-only source: USE is not allowed');
    });

    it('a word is a statement in statement position only: the message names the word', () => {
        expect(readOnlyError(L.Sql, 'SELECT id, backup FROM orders', 'postgres')).toBeUndefined(); // an ordinary name on PostgreSQL
        expect(readOnlyError(L.Sql, 'SELECT a FROM orders BACKUP DATABASE x')).toBe('Read-only source: BACKUP is not allowed');
        expect(readOnlyError(L.Sql, "SELECT a FROM orders WHERE b = 1 KILL 53", 'mssql')).toBe('Read-only source: KILL is not allowed');
        expect(readOnlyError(L.Sql, 'SELECT o.lock FROM orders o')).toBeUndefined();
        expect(readOnlyError(L.Sql, 'SELECT a FROM orders LOCK TABLES x')).toBe('Read-only source: LOCK is not allowed');
    });

    it('the invariant: a text readOnlyError accepts (no dialect) is a read for statementKind', () => {
        for (const q of ['SELECT id, archive FROM orders', 'SELECT o.status FROM orders o', 'SHOW CREATE TABLE orders', 'SELECT [use] FROM orders']) {
            expect(readOnlyError(L.Sql, q), q).toBeUndefined();
            expect(statementKind(L.Sql, q), q).toBe('read');
        }
    });
});
