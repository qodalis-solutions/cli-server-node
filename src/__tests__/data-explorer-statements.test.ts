/**
 * Data explorer policy for the workbench: SQL statement splitting, write kinds, confirmation
 * estimates and object checks (shared vectors, spec: web-cli
 * docs/superpowers/specs/2026-12-26-data-explorer-workbench-design.md).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { describeTiming, expectLinear } from './data-explorer-timing';
import { join } from 'path';
import { DataExplorerLanguage, DataExplorerProviderOptions, parseMongoQuery } from '@qodalis/cli-server-abstractions';
import {
    SQL_DBLINK_FUNCTIONS,
    SQL_OUTSIDE_FUNCTIONS_MYSQL,
    SQL_OUTSIDE_FUNCTIONS_POSTGRES,
    SQL_OUTSIDE_FUNCTIONS_SQLITE,
    SQL_QUERY_TEXT_FUNCTIONS_MSSQL,
    SQL_QUERY_TEXT_FUNCTIONS_POSTGRES,
    SQL_QUERY_TEXT_PROCEDURES_MSSQL,
    SQL_SIDE_EFFECT_FUNCTIONS,
    filterListing,
    filterSchema,
    isObjectAllowed,
    maskedColumnError,
    mongoQueryCollections,
    objectAllowed,
    objectsError,
    outsideAccessError,
    queryTextFunctionError,
    readOnlyError,
    splitSqlStatements,
    sqlReadingFor,
    statementKind,
    writeEstimateQuery,
} from '../../plugins/data-explorer/data-explorer-policy';

const L = DataExplorerLanguage;

interface Vector {
    name: string;
    dialect?: any;
    language?: string;
    input: string;
    expected: any;
}

/** A pure policy decision: the input is `allowed` or `refused` on a source with these options (shared with the ports). */
interface PolicyRegression {
    name: string;
    language: string;
    dialect?: 'postgres' | 'mssql' | 'mysql' | 'sqlite';
    options?: { readOnly?: boolean; allowedObjects?: string[]; maskColumns?: string[]; dropColumns?: string[] };
    input: string;
    expected: 'allowed' | 'refused';
}

const file = JSON.parse(
    readFileSync(join(__dirname, 'fixtures', '2026-12-26-data-explorer-vectors.json'), 'utf8'),
) as Record<string, Vector[]> & { policyRegressions: PolicyRegression[] };

function opts(extra: Partial<DataExplorerProviderOptions> = {}): DataExplorerProviderOptions {
    return { name: 't', language: L.Sql, ...extra } as DataExplorerProviderOptions;
}

describe('splitSqlStatements vectors', () => {
    for (const v of file.sqlStatements) {
        it(v.name, () => {
            expect(splitSqlStatements(v.input, v.dialect)).toEqual(v.expected);
        });
    }
});

describe('statementKind vectors', () => {
    for (const v of file.writeKinds) {
        it(v.name, () => {
            expect(statementKind(v.language!, v.input, v.dialect)).toBe(v.expected);
        });
    }
});

describe('writeEstimateQuery vectors', () => {
    for (const v of file.confirmationEstimates) {
        it(v.name, () => {
            expect(writeEstimateQuery(v.language!, v.input, v.dialect)).toEqual(v.expected ?? undefined);
        });
    }
});

/**
 * The decision of the policy for a vector of `policyRegressions`, the way the executor takes it for each statement:
 * on a read-only source (`options.readOnly`, absent means not read-only) `readOnlyError` and `outsideAccessError`
 * (both with the vector's `dialect`); on a source with `allowedObjects`, `maskColumns` or `dropColumns`
 * `queryTextFunctionError`; then `objectsError` and `maskedColumnError`. Refused when any of them returns an error.
 */
function policyDecision(v: PolicyRegression): 'allowed' | 'refused' {
    const o = v.options ?? {};
    const source = opts({ language: v.language as DataExplorerLanguage, dialect: v.dialect, ...o });
    const restricted = !!(o.allowedObjects?.length || o.maskColumns?.length || o.dropColumns?.length);
    if (o.readOnly && readOnlyError(v.language, v.input, v.dialect)) return 'refused';
    if (o.readOnly && outsideAccessError(v.language, v.input, v.dialect)) return 'refused';
    if (restricted && queryTextFunctionError(v.language, v.input, v.dialect)) return 'refused';
    if (objectsError(source, v.input)) return 'refused';
    if (maskedColumnError(source, v.input)) return 'refused';
    return 'allowed';
}

describe('policyRegressions vectors', () => {
    for (const v of file.policyRegressions) {
        it(v.name, () => {
            expect(policyDecision(v)).toBe(v.expected);
        });
    }
});

describe('sqlReadingFor', () => {
    it('maps each dialect to one reading and an unknown one to the standard reading', () => {
        expect(sqlReadingFor('postgres').dollarQuotes).toBe(true);
        expect(sqlReadingFor('mssql').brackets).toBe(true);
        expect(sqlReadingFor('mysql').mysqlComments).toBe(true);
        expect(sqlReadingFor('sqlite').brackets).toBe(true);
        expect(sqlReadingFor(undefined)).toEqual({});
    });
});

describe('per-statement read-only check', () => {
    it('the executor checks each split statement on its own', () => {
        const parts = splitSqlStatements('SELECT 1; DELETE FROM t; SELECT 2');
        expect(readOnlyError(L.Sql, 'SELECT 1; DELETE FROM t; SELECT 2')).toBeDefined();
        expect(parts.map((p) => readOnlyError(L.Sql, p) === undefined)).toEqual([true, false, true]);
    });

    it('a whole batch is still refused as one text', () => {
        expect(readOnlyError(L.Sql, 'SELECT 1; SELECT 2')).toBe('Read-only source: run one statement at a time');
    });
});

describe('objectAllowed', () => {
    const object = { name: 'public.users', namespace: 'public', label: 'users', type: 'table' };

    it('allows everything without patterns', () => {
        expect(objectAllowed(object, {})).toBe(true);
        expect(objectAllowed(object, { allowedObjects: [] })).toBe(true);
    });

    it('matches the name, the label or the qualified label', () => {
        expect(objectAllowed(object, { allowedObjects: ['public.users'] })).toBe(true);
        expect(objectAllowed(object, { allowedObjects: ['users'] })).toBe(true);
        expect(objectAllowed({ ...object, name: 'u1' }, { allowedObjects: ['public.users'] })).toBe(true);
        expect(objectAllowed(object, { allowedObjects: ['public.*'] })).toBe(true);
        expect(objectAllowed(object, { allowedObjects: ['orders'] })).toBe(false);
        expect(objectAllowed(object, { allowedObjects: ['other.users'] })).toBe(false);
    });

    it('filterSchema uses it for tables with a namespace', () => {
        const schema = {
            source: 's',
            tables: [
                { name: 'public.users', namespace: 'public', type: 'table', columns: [] },
                { name: 'public.orders', namespace: 'public', type: 'table', columns: [] },
                { name: 'plain', type: 'table', columns: [] },
            ],
        };
        const names = (o: Partial<DataExplorerProviderOptions>) =>
            filterSchema(schema as any, opts(o)).tables.map((t) => t.name);
        expect(names({ allowedObjects: ['users'] })).toEqual(['public.users']);
        expect(names({ allowedObjects: ['public.o*'] })).toEqual(['public.orders']);
        expect(names({ allowedObjects: ['plain'] })).toEqual(['plain']);
        expect(names({})).toEqual(['public.users', 'public.orders', 'plain']);
    });
});

describe('Mongo policy through the query reader', () => {
    it('refuses a parse error with the parser message', () => {
        expect(readOnlyError(L.Json, 'db.users.find(')).toMatch(/position/);
        expect(readOnlyError(L.Json, 'db.users.find({a: new Date()})')).toMatch(/position/);
    });

    it('refuses writes, allows show', () => {
        expect(readOnlyError(L.Json, 'db.users.updateOne({}, {$set: {a: 1}})')).toContain('Read-only source');
        expect(readOnlyError(L.Json, 'show dbs')).toBeUndefined();
        expect(readOnlyError(L.Json, 'show databases')).toBeUndefined();
        expect(readOnlyError(L.Json, 'show collections')).toBeUndefined();
        expect(readOnlyError(L.Json, "db.getCollection('a-b').find({})")).toBeUndefined();
        expect(readOnlyError(L.Json, 'db.users.estimatedDocumentCount()')).toBeUndefined();
    });

    it('refuses $out and $merge, also with unicode escapes in the key', () => {
        for (const q of [
            'db.u.aggregate([{$out: "x"}])',
            'db.u.aggregate([{"\\u0024merge": {into: "x"}}])',
            'db.u.aggregate([{$match: {}}, {"$out": "x"}])',
        ]) {
            expect(readOnlyError(L.Json, q), q).toBe('Read-only source: $out and $merge are not allowed');
        }
    });

    it('takes the collection from the parsed query', () => {
        const o = opts({ language: L.Json, allowedObjects: ['users'] });
        expect(objectsError(o, "db.getCollection('users').find({})")).toBeUndefined();
        expect(objectsError(o, "db.getCollection('secrets').find({})")).toContain('secrets');
        expect(objectsError(o, 'db.users.find(')).toBe('This source only accepts queries that name the objects they read');
        expect(objectsError(o, 'show collections')).toBeUndefined();
    });
});

describe('Redis read list', () => {
    it('keeps the reads the policy always allowed', () => {
        for (const q of ['STRLEN k', 'GETRANGE k 0 1', 'HMGET h a', 'HLEN h', 'HEXISTS h a', 'LINDEX l 0', 'SISMEMBER s a', 'ZREVRANGE z 0 1', 'ZCARD z', 'ZSCORE z a']) {
            expect(readOnlyError(L.Redis, q), q).toBeUndefined();
        }
    });

    it('allows the scans, ranges and the read subcommands of OBJECT and MEMORY', () => {
        for (const q of ['HSCAN h 0', 'SSCAN s 0', 'ZSCAN z 0', 'XRANGE s - +', 'OBJECT ENCODING k', 'object idletime k', 'OBJECT REFCOUNT k', 'OBJECT FREQ k', 'MEMORY USAGE k']) {
            expect(readOnlyError(L.Redis, q), q).toBeUndefined();
        }
        for (const q of ['OBJECT HELP', 'OBJECT', 'MEMORY PURGE', 'MEMORY', 'SET a 1']) {
            expect(readOnlyError(L.Redis, q), q).toBeDefined();
        }
    });

    it('names the key of OBJECT and MEMORY, not the subcommand', () => {
        const o = opts({ language: L.Redis, allowedObjects: ['rates:*'] });
        expect(objectsError(o, 'OBJECT ENCODING rates:usd')).toBeUndefined();
        expect(objectsError(o, 'MEMORY USAGE secret')).toContain('secret');
        expect(objectsError(o, 'HSCAN secret 0')).toContain('secret');
    });
});

describeTiming('hostile inputs of up to 200,000 characters (every call grows linearly)', () => {
    const N = 200_000;
    const inputsAt = (N: number): Record<string, string> => ({
        'unterminated string': "SELECT '" + 'a'.repeat(N),
        'unterminated block comment': 'SELECT /*' + ' '.repeat(N),
        'unterminated nested comment': 'SELECT ' + '/*'.repeat(N / 2),
        'unterminated dollar quote': 'SELECT $$' + 'a'.repeat(N),
        'many dollar signs': 'SELECT ' + '$'.repeat(N),
        'many dollar tags': 'SELECT ' + '$a$ '.repeat(N / 4),
        'run of semicolons': ';'.repeat(N),
        'run of parentheses': 'SELECT ' + '('.repeat(N),
        'run of closing parentheses': 'SELECT ' + ')'.repeat(N),
        'nested calls': 'SELECT ' + 'a('.repeat(N / 2),
        'run of single quotes': "SELECT " + "'".repeat(N),
        'run of double quotes': 'SELECT ' + '"'.repeat(N),
        'run of backticks': 'SELECT ' + '`'.repeat(N),
        'run of backslashes': "SELECT '" + '\\'.repeat(N),
        'run of brackets': 'SELECT ' + '['.repeat(N),
        'run of block comments': '/**/'.repeat(N / 4) + 'SELECT 1',
        'run of mysql executable comments': '/*!'.repeat(N / 3),
        'run of line comments': '-- x\n'.repeat(N / 5),
        'run of statements': 'DELETE FROM t WHERE a = 1; '.repeat(N / 27),
        'long where': 'DELETE FROM t WHERE ' + 'a = 1 AND '.repeat(N / 10) + 'b = 2',
        'many ctes': 'WITH ' + 'a AS (SELECT 1), '.repeat(N / 17) + 'z AS (SELECT 1) SELECT 1',
        'repeated FROM (': 'SELECT ' + 'FROM ('.repeat(N / 6),
        'keyword in a dotted chain': 'SELECT * FROM a' + '.FROM.a'.repeat(N / 7),
        'long table list': 'SELECT * FROM ' + 't, '.repeat(N / 3),
        'cte name used many times': 'WITH a AS (SELECT 1) SELECT * FROM ' + 'a, '.repeat(N / 3),
        'same cte name many times': 'WITH ' + 'a AS (SELECT 1), '.repeat(N / 17) + 'b AS (SELECT 1) SELECT * FROM a, a, a',
        'many closing parentheses after cte': 'WITH a AS (' + 'SELECT ('.repeat(N / 9) + ')'.repeat(N / 9),
        'mongo nesting': 'db.u.find(' + '{a:'.repeat(N / 3),
        'mongo brackets': 'db.u.aggregate(' + '['.repeat(N),
        'mongo stage names': 'db.u.aggregate([' + '{$lookup: {from: "x"}},'.repeat(N / 23) + '])',
        'mongo escapes': "db.u.find({a: '" + '\\u0041'.repeat(N / 6),
        'mongo quotes': 'db.u.find(' + '"'.repeat(N),
        'redis quotes': 'GET ' + '"'.repeat(N),
        'redis words': 'MGET ' + 'a '.repeat(N / 2),
        'elasticsearch lines': 'POST /a/_search\n' + '{}\n'.repeat(N / 3),
        'elasticsearch slashes': 'GET ' + '/'.repeat(N),
    });

    for (const name of Object.keys(inputsAt(N))) {
        it(name, () => {
            const calls = (input: string): [string, () => unknown][] => {
              const list: [string, () => unknown][] = [
                ...(['postgres', 'mssql', 'mysql', 'sqlite', undefined] as const).map(
                    (d): [string, () => unknown] => [`split ${d}`, () => splitSqlStatements(input, d)],
                ),
                ...(['postgres', 'mssql', 'mysql', undefined] as const).map(
                    (d): [string, () => unknown] => [`estimate ${d}`, () => writeEstimateQuery(L.Sql, input, d)],
                ),
                ['estimate mongo', () => writeEstimateQuery(L.Json, input)],
            ];
            for (const language of [L.Sql, L.Json, L.Shell, L.Redis, L.Elasticsearch]) {
                list.push([`kind ${language}`, () => statementKind(language, input)]);
                list.push([`readOnly ${language}`, () => readOnlyError(language, input)]);
                list.push([`masked ${language}`, () => maskedColumnError(opts({ language, maskColumns: ['email'] }), input)]);
                list.push([`objects ${language}`, () => objectsError(opts({ language, allowedObjects: ['t'] }), input)]);
            }
            return list;
            };
            calls('').forEach(([label], index) => expectLinear(`${label}: ${name}`, (n) => calls(inputsAt(n)[name])[index][1], N));
        }, 120_000);
    }
});

describeTiming('keyword runs of 200,000 characters (every walker keeps to one pass)', () => {
    const N = 200_000;
    const KEYWORDS = ['USING', 'JOIN', 'FROM', 'ON', 'WITH', 'AS', 'UNION', 'VALUES', 'LATERAL'];
    const inputsAt = (N: number): Record<string, string> => {
    const inputs: Record<string, string> = {
        'the reviewed USING list': 'DELETE FROM t ' + 'USING a '.repeat(N / 8),
        'USING runs with no name': 'DELETE FROM t ' + 'USING '.repeat(N / 6),
        'a USING list under a SELECT': 'SELECT email FROM t ' + 'USING a '.repeat(N / 8),
        'USING with commas': 'DELETE FROM t USING ' + 'a, '.repeat(N / 3),
        'USING of parentheses': 'DELETE FROM t ' + 'USING (a) '.repeat(N / 10),
    };
    for (const keyword of KEYWORDS) {
        inputs[`${keyword} alone`] = `${keyword} `.repeat(Math.floor(N / (keyword.length + 1)));
        inputs[`${keyword} with a name`] = `${keyword} a `.repeat(Math.floor(N / (keyword.length + 3)));
        if (keyword === 'USING' || keyword === 'FROM' || keyword === 'AS') {
            inputs[`${keyword} with parentheses`] = `${keyword} (a) `.repeat(Math.floor(N / (keyword.length + 5)));
        }
    }
    return inputs;
    };

    for (const name of Object.keys(inputsAt(N))) {
        it(name, () => {
            const calls = (input: string): [string, () => unknown][] => [
                ['objectsError', () => objectsError(opts({ allowedObjects: ['t'] }), input)],
                ['maskedColumnError', () => maskedColumnError(opts({ maskColumns: ['email'] }), input)],
                ['readOnlyError', () => readOnlyError(L.Sql, input)],
                ['statementKind', () => statementKind(L.Sql, input)],
                ...(['postgres', 'mssql', 'mysql', 'sqlite', undefined] as const).map(
                    (d): [string, () => unknown] => [`splitSqlStatements ${d}`, () => splitSqlStatements(input, d)],
                ),
                ...(['postgres', 'mssql', 'mysql', undefined] as const).map(
                    (d): [string, () => unknown] => [`writeEstimateQuery ${d}`, () => writeEstimateQuery(L.Sql, input, d)],
                ),
            ];
            calls('').forEach(([label], index) => expectLinear(`${label}: ${name}`, (n) => calls(inputsAt(n)[name])[index][1], N));
        }, 120_000);
    }
});

describe('objectAllowed and the query check are one rule', () => {
    const patterns = ['users', 'dbo.users', 'dbo.*', 'public.u*', '*.users', 'U*', 'sales.*.orders', 'other.dbo.users', '*'];
    const names = ['users', 'Users', 'dbo.users', 'DBO.Users', 'otherdb.dbo.users', 'other.dbo.users', 'public.users', 'public.orders', 'sales.eu.orders', 'orders'];  // four-part names are refused by the query check since follow-up 7

    // The query check reads a name as its dialect does (follow-up 7): SQLite and SQL Server ignore case as `objectAllowed` does, PostgreSQL folds an unquoted name and MySQL is exact
    it('agrees with objectsError on `SELECT * FROM <name>` for every pattern and name, with and without a namespace', () => {
        for (const pattern of patterns) {
            for (const name of names) {
                const decided = objectsError(opts({ allowedObjects: [pattern], dialect: 'sqlite' }), `SELECT * FROM ${name}`) === undefined;
                const parts = name.split('.');
                const label = parts[parts.length - 1];
                const objects = [
                    { name, label, type: 'table' },
                    ...(parts.length > 1 ? [{ name, namespace: parts[parts.length - 2], label, type: 'table' }] : []),
                ];
                for (const object of objects) {
                    expect(objectAllowed(object, { allowedObjects: [pattern], language: L.Sql }), `${pattern} vs ${name} ${JSON.stringify(object)}`).toBe(decided);
                }
                expect(isObjectAllowed(name, [pattern]), `${pattern} vs ${name}`).toBe(decided);
            }
        }
    });

    it('never shows a schema entry of another database for a schema pattern, as the query is refused too', () => {
        const schema = {
            source: 's',
            tables: [
                { name: 'otherdb.dbo.users', namespace: 'dbo', type: 'table', columns: [] },
                { name: 'dbo.users', namespace: 'dbo', type: 'table', columns: [] },
            ],
        };
        const shown = filterSchema(schema as any, opts({ allowedObjects: ['dbo.users'] })).tables.map((t) => t.name);
        expect(shown).toEqual(['dbo.users']);
        expect(objectsError(opts({ allowedObjects: ['dbo.users'] }), 'SELECT * FROM otherdb.dbo.users')).toBeDefined();
    });

    it('does not allow an object by its label alone', () => {
        expect(objectAllowed({ name: 'secret', label: 'users', type: 'table' }, { allowedObjects: ['users'] })).toBe(false);
        expect(objectAllowed({ name: 'x.secret', namespace: 'x', label: 'users', type: 'table' }, { allowedObjects: ['x.users'] })).toBe(false);
    });

    it('matches the whole name for the languages other than SQL', () => {
        for (const language of [L.Json, L.Shell, L.Redis, L.Elasticsearch]) {
            expect(isObjectAllowed('secret.orders', ['orders'], language), language).toBe(false);
            expect(isObjectAllowed('orders', ['orders'], language), language).toBe(true);
            expect(isObjectAllowed('secret.orders', ['*.orders'], language), language).toBe(true);
        }
        expect(isObjectAllowed('secret.orders', ['orders'], L.Sql)).toBe(true);
        expect(isObjectAllowed('secret.orders', ['orders'])).toBe(true);
    });

    it('lists only the collections of a Mongo source that a query could read', () => {
        const o = opts({ language: L.Json, allowedObjects: ['orders'] });
        const listing = { columns: ['name'], rows: [{ name: 'orders' }, { name: 'secret.orders' }, { name: 'admin' }], rowCount: 3 } as any;
        expect(filterListing(listing, o, 'show collections').rows).toEqual([{ name: 'orders' }]);
        const schema = { source: 'm', tables: [{ name: 'orders', type: 'collection', columns: [] }, { name: 'secret.orders', type: 'collection', columns: [] }] };
        expect(filterSchema(schema as any, o).tables.map((t) => t.name)).toEqual(['orders']);
    });
});

describe('Mongo collections come from the parsed query', () => {
    const collections = (text: string) => {
        const parsed = parseMongoQuery(text);
        if ('error' in parsed) throw new Error(parsed.error);
        return mongoQueryCollections(parsed);
    };

    it('lists the target and every collection a stage reads or writes, at any depth', () => {
        expect(collections('show collections')).toEqual([]);
        expect(collections('db.a.find({})')).toEqual(['a']);
        expect(
            collections(
                "db.a.aggregate([{$lookup: {from: 'b', as: 'x', pipeline: [{$unionWith: {coll: 'c', pipeline: [{$graphLookup: {from: 'd', startWith: '$a', connectFromField: 'a', connectToField: 'b', as: 'g'}}]}}]}}, {$facet: {f: [{$lookup: {from: 'e', as: 'y'}}]}}, {$merge: {into: 'f'}}, {$out: {coll: 'g'}}])",
            ),
        ).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    });

    it('names the problem when a stage cannot be read', () => {
        expect(collections("db.a.aggregate([{$lookup: {from: 5, as: 'x'}}])")).toEqual({ error: expect.stringContaining('$lookup') });
        expect(collections("db.a.aggregate([{$out: {db: 'x', coll: 'y'}}])")).toEqual({ error: expect.stringContaining('another database') });
    });

    it('is the message of objectsError', () => {
        const o = opts({ language: L.Json, allowedObjects: ['a'] });
        expect(objectsError(o, "db.a.aggregate([{$out: {db: 'x', coll: 'a'}}])")).toContain('another database');
    });
});

describe('refused function groups', () => {
    it('are exported as constants and the policy refuses every name in them', () => {
        const restricted = [...SQL_QUERY_TEXT_FUNCTIONS_POSTGRES, ...SQL_DBLINK_FUNCTIONS, ...SQL_QUERY_TEXT_FUNCTIONS_MSSQL];
        for (const name of restricted) {
            const error = objectsError(opts({ allowedObjects: ['t'] }), `SELECT ${name}('x')`);
            expect(error, name).toContain(name);
            expect(maskedColumnError(opts({ maskColumns: ['email'] }), `SELECT * FROM ${name}('x')`), name).toContain(name);
        }
        for (const name of SQL_QUERY_TEXT_PROCEDURES_MSSQL) {
            expect(objectsError(opts({ allowedObjects: ['t'] }), `EXEC ${name} N'select 1'`), name).toContain(name);
        }
        for (const name of [...SQL_OUTSIDE_FUNCTIONS_POSTGRES, ...SQL_OUTSIDE_FUNCTIONS_MYSQL, ...SQL_OUTSIDE_FUNCTIONS_SQLITE]) {
            expect(readOnlyError(L.Sql, `SELECT ${name}('x')`), name).toBe(`Read-only source: function ${name} is not allowed`);
            expect(statementKind(L.Sql, `SELECT ${name}('x')`), name).toBe('other-write');
        }
        for (const name of SQL_SIDE_EFFECT_FUNCTIONS) {
            expect(statementKind(L.Sql, `SELECT ${name}('x')`), name).toBe('other-write');
        }
    });

    it('do not refuse a name that is not called', () => {
        expect(objectsError(opts({ allowedObjects: ['t'] }), 'SELECT dblink, query_to_xml FROM t')).toBeUndefined();
        expect(readOnlyError(L.Sql, 'SELECT load_file, readfile FROM t')).toBeUndefined();
    });
});

describe('Redis scans and KEYS', () => {
    const o = opts({ language: L.Redis, allowedObjects: ['rates:*'] });

    it('refuses a repeated option and reads the pattern of a single one', () => {
        expect(objectsError(o, 'SCAN 0 MATCH rates:* MATCH *')).toBeDefined();
        expect(readOnlyError(L.Redis, 'SCAN 0 MATCH rates:* MATCH *')).toBe('Read-only source: SCAN with MATCH given twice is not allowed');
        expect(readOnlyError(L.Redis, 'HSCAN h 0 COUNT 1 COUNT 2')).toBe('Read-only source: HSCAN with COUNT given twice is not allowed');
        expect(readOnlyError(L.Redis, 'SCAN 0 MATCH a COUNT 10 TYPE string')).toBeUndefined();
        expect(objectsError(o, 'SCAN 0 MATCH rates:* COUNT 10')).toBeUndefined();
        expect(objectsError(o, 'SCAN 0')).toBe('This source only accepts queries that name the objects they read');
    });

    it('allows KEYS only for a pattern an allowed pattern covers', () => {
        expect(objectsError(o, 'KEYS rates:*')).toBeUndefined();
        expect(objectsError(o, 'KEYS rates:usd*')).toBeUndefined();
        expect(objectsError(o, 'KEYS *')).toContain("'*'");
        expect(objectsError(o, 'KEYS')).toBe('This source only accepts queries that name the objects they read');
    });
});

describe('writeEstimateQuery holds the count to one read', () => {
    it('never returns a count query that is not one statement under every reading', () => {
        const inputs = [
            "DELETE FROM t WHERE a = 'a\\'' ; DROP TABLE u; --'",
            "DELETE FROM t WHERE a = 'x\\'; DROP TABLE u; -- '",
            'DELETE FROM t WHERE x=1\nGO\nDELETE FROM u',
            'DELETE FROM t WHERE id = 1 DROP TABLE u',
            'DELETE FROM t WHERE id = 1 /* ; */ DROP TABLE u',
            'DELETE FROM t WHERE id = 1 -- x\nDROP TABLE u',
            'UPDATE t SET a = 1 WHERE id = 1 EXEC sp_who',
            'UPDATE t SET a = 1 DROP TABLE u WHERE id = 1',
            'DELETE FROM t WHERE id = 1 delete from u',
            'DELETE FROM t WHERE a = $$ x $$ DROP TABLE u',
            'DELETE FROM [t] WHERE a = 1 DROP TABLE u',
        ];
        for (const input of inputs) {
            for (const dialect of ['postgres', 'mssql', 'mysql', 'sqlite', undefined] as const) {
                const estimate = writeEstimateQuery(L.Sql, input, dialect);
                if (!estimate) continue;
                expect(readOnlyError(L.Sql, estimate.countQuery), `${dialect}: ${input}`).toBeUndefined();
                for (const d of ['postgres', 'mssql', 'mysql', 'sqlite', undefined] as const) {
                    expect(splitSqlStatements(estimate.countQuery, d), `${dialect}/${d}: ${input}`).toHaveLength(1);
                }
            }
        }
    });
});
