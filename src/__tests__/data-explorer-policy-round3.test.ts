/**
 * Data explorer policy, third round of security fixes (spec: web-cli
 * docs/superpowers/specs/2026-12-26-data-explorer-workbench-design.md): the length bound, the hostile-input timing at
 * exactly 100,000 characters for every shape of the review's timing tables (star runs, dotted runs, emoji runs, the
 * SQL sweep), no regular expression built from request text, and the rules that need a returned value rather than an
 * allowed / refused decision (the decisions are `policyRegressions` vectors, shared with the Python and .NET ports).
 */
import { describe, expect, it } from 'vitest';
import { DataExplorerLanguage, DataExplorerProviderOptions } from '@qodalis/cli-server-abstractions';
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
    sqlObjects,
    statementKind,
    tokenizeSql,
    writeEstimateQuery,
} from '../../plugins/data-explorer/data-explorer-policy';
import { PatternSet, wildcardMatch } from '../../plugins/data-explorer/policy/patterns';
import { SQL_READINGS } from '../../plugins/data-explorer/policy/sql-lexer';
import { describeTiming, expectLinear, expectNoHang } from './data-explorer-timing';

const L = DataExplorerLanguage;
const N = MAX_QUERY_LENGTH;

function opts(extra: Partial<DataExplorerProviderOptions> = {}): DataExplorerProviderOptions {
    return { name: 't', language: L.Sql, ...extra } as DataExplorerProviderOptions;
}

/** The call `fn` must grow linearly with the length of its text (`at(n)` makes the call on a text of n characters). */
const linear = (label: string, at: (n: number) => () => unknown): void => expectLinear(label, at, N);
/** `unit` repeated and cut to exactly `length` characters. */
const repeat = (unit: string, length = N): string => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);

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

describeTiming('F1/F2/S9/S11 and the review timing tables, up to 100,000 characters (each call grows linearly)', () => {
    /** Every call of the policy on one SQL text. */
    const sqlCalls = (input: string): [string, () => unknown][] => [
        ['readOnlyError', () => readOnlyError(L.Sql, input)],
        ['readOnlyError mssql', () => readOnlyError(L.Sql, input, 'mssql')],
        ['outsideAccessError', () => outsideAccessError(L.Sql, input)],
        ['outsideAccessError mssql', () => outsideAccessError(L.Sql, input, 'mssql')],
        ['queryTextFunctionError', () => queryTextFunctionError(L.Sql, input)],
        ['objectsError', () => objectsError(opts({ allowedObjects: ['public.*', 'orders'] }), input)],
        ['maskedColumnError mask', () => maskedColumnError(opts({ maskColumns: ['email', '*.ssn'] }), input)],
        ['maskedColumnError drop, restricted, writable', () => maskedColumnError(opts({ dropColumns: ['email'], allowedObjects: ['orders'], readOnly: false }), input)],
        ['maskedResultError', () => maskedResultError(opts({ maskColumns: ['email', '*.ssn'] }), input, ['a'])],
        ['statementKind', () => statementKind(L.Sql, input)],
        ['queryObjects', () => queryObjects(L.Sql, input)],
        ['sqlObjects', () => sqlObjects(input)],
        ...(['postgres', 'mssql', 'mysql', 'sqlite', undefined] as const).map(
            (d): [string, () => unknown] => [`splitSqlStatements ${d}`, () => splitSqlStatements(input, d)],
        ),
        ...(['postgres', 'mssql', 'mysql', undefined] as const).map(
            (d): [string, () => unknown] => [`writeEstimateQuery ${d}`, () => writeEstimateQuery(L.Sql, input, d)],
        ),
    ];

    /** Every call of the policy on the SQL text `at(n)` of n characters grows linearly. */
    const sqlLinear = (label: string, at: (n: number) => string): void => {
        sqlCalls('').forEach(([name], index) => linear(`${name}: ${label}`, (n) => sqlCalls(at(n))[index][1]));
    };

    // The words of the second review's table, the structural shapes of the third review's sweep, and what round 3 reads
    const units = [
        'EXEC ', 'EXECUTE ', 'EXEC /*!', 'EXEC --', 'EXECUTE/*!*/ /*!', '/*!', 'IF ', 'WHILE ', 'DECLARE ', 'BEGIN ', 'BEGIN TRAN ', 'DO ', 'CALL ',
        'PREPARE ', 'CREATE FUNCTION ', 'CREATE OR REPLACE ', 'USE ', 'SHUTDOWN ', 'WAITFOR ', 'DBCC SHOW_STATISTICS ', 'INTO OUTFILE ', 'INTO ', 'DELETE ',
        'DELETE FROM ', 'DELETE TOP (', 'INSERT INTO ', 'TRUNCATE ', 'GRANT SELECT ON ', 'LOCK ', 'COPY ', 'DROP TABLE ', 'DROP TABLE a, ', 'DROP INDEX i ON ',
        'RENAME TABLE a TO b, ', 'COMMENT ON COLUMN ', 'SHOW COLUMNS IN ', 'UPDATE ', 'WITH ', 'SELECT ', 'ON ', 'ON\n', 'END\n', 'END.', 'END, ',
        'dm_exec_sql_text/**/(', 'dblink_exec -- c\n(', 'pg_sleep /* c */ (', 'SLEEP (', '(', '[', '{', ')', 'a.', 'a..', '"a".', 'a AS (SELECT 1), ',
        'a(x) AS (SELECT 1), ', 'U&"a" ', '\r', '$a$ ', "'", '"', '`', '/* /* ', '*/ ', '/*!50000 ', 'BEGIN SELECT 1; ', 'IF 1=1 BEGIN ',
        'WHERE a IN (SELECT 1) AND ', 'FROM (', 'FROM a)', 'UPDATE a, ', 'TRUNCATE a, ', 'LOCK a, ', 'EXEC @a ', "N'", 'SELECT a INTO b ', 'REFERENCES a ',
        'FROM (SELECT * ', 'WITH x(a) AS (', 'SELECT * UNION ', 'a * ', 'FOR XML ', 'FOR SYSTEM_TIME ', 'JOIN a USING (', 'STRAIGHT_JOIN a ', 'CROSS APPLY a ',
        'FROM (a, ', 'FROM ((((', 'EXISTS (SELECT * ', 'TABLE a UNION ', 'WINDOW w AS (', 'USE INDEX (', 'AS t(a, b) ', 'SELECT [use], ', 'x CASCADE ',
        'é', '😀', '😀a', 'a😀', 'é',
    ];
    for (const unit of units) {
        for (const prefix of ['', 'SELECT 1 ']) {
            const label = `${prefix}${JSON.stringify(unit)}`;
            it(
                label,
                () => {
                    expect((prefix + repeat(unit)).slice(0, N).length).toBe(N);
                    sqlLinear(label, (n) => (prefix + repeat(unit, n)).slice(0, n));
                },
                120_000,
            );
        }
    }

    // The write estimate and the kind: a condition made of the words
    for (const unit of ['😀', 'END\n', 'END.', 'END, ', 'ON\n', 'IF ', 'WHERE ', '(a = 1) AND ', 'open = 1 AND ', "a = ') ' AND "]) {
        it(`UPDATE ... WHERE ${JSON.stringify(unit)}`, () => {
            const prefix = 'UPDATE t SET a=1 WHERE ';
            expect((prefix + repeat(unit, N - prefix.length)).length).toBe(N);
            sqlLinear(`update ${JSON.stringify(unit)}`, (n) => prefix + repeat(unit, n - prefix.length));
            sqlLinear(`delete ${JSON.stringify(unit)}`, (n) => 'DELETE FROM t WHERE ' + repeat(unit, n - 20));
        }, 120_000);
    }

    it('S11: a run of emoji is read in linear time and is one token per emoji', () => {
        expect('😀'.repeat(N / 2).length).toBe(N);
        for (const reading of SQL_READINGS) {
            linear('tokenize emoji', (n) => {
                const emoji = '😀'.repeat(n / 2);
                return () => tokenizeSql(emoji, reading);
            });
        }
        const tokens = tokenizeSql('SELECT 😀😀 FROM t');
        expect(tokens.map((t) => t.raw)).toEqual(['SELECT', '😀', '😀', 'FROM', 't']);
        expect(tokens.every((t) => !/[\ud800-\udfff]/.test(t.raw.replace(/[\ud800-\udbff][\udc00-\udfff]/g, '')))).toBe(true);
    });

    it('F1: stars in a field, in every place a request names one, on a source with masks', () => {
        const requestsOf = (stars: string): string[] => [
            `GET /orders/_search?sort=${stars}z`,
            `GET /orders/_search?fields=${stars}z`,
            `GET /orders/_search?docvalue_fields=${stars}z`,
            `GET /orders/_search?stored_fields=${stars}z`,
            `GET /orders/_search?_source=${stars}z`,
            `GET /orders/_search?q=${stars}z:x`,
            `GET /orders/_search?q=${stars}z&df=${stars}`,
            `POST /orders/_search\n{"sort":["${stars}z"]}`,
            `POST /orders/_search\n{"sort":[{"${stars}z":"asc"}]}`,
            `POST /orders/_search\n{"fields":["${stars}z"]}`,
            `POST /orders/_search\n{"docvalue_fields":["${stars}z"]}`,
            `POST /orders/_search\n{"aggs":{"a":{"terms":{"field":"${stars}z"}}}}`,
            `POST /orders/_search\n{"aggs":{"${stars}z":{"terms":{"field":"a"}}}}`,
            `POST /orders/_search\n{"highlight":{"fields":{"${stars}z":{}}}}`,
            `POST /orders/_search\n{"_source":{"includes":["${stars}z"]}}`,
            `POST /orders/_search\n{"query":{"multi_match":{"query":"x","fields":["${stars}z"]}}}`,
        ];
        const sources = [opts({ language: L.Elasticsearch, maskColumns: ['email', '*.ssn', 'c*c*c*c*c*x'] }), opts({ language: L.Elasticsearch, dropColumns: ['email'] })];
        sources.forEach((source, s) => {
            requestsOf('').forEach((_, index) => {
                linear(`source ${s} request ${index}`, (n) => {
                    const input = requestsOf('*'.repeat(n - 60))[index].slice(0, n);
                    return () => {
                        maskedColumnError(source, input);
                        readOnlyError(L.Elasticsearch, input);
                        objectsError({ ...source, allowedObjects: ['orders'] }, input);
                    };
                });
            });
        });
    });

    it('F1/S9: the matcher takes the star runs a regular expression made exponential in linear time', () => {
        const text = 'a'.repeat(N);
        linear('wildcardMatch', (n) => {
            const t = 'a'.repeat(n);
            return () => wildcardMatch('*a*a*a*a*a*a*a*a*a*b', t);
        });
        expect(wildcardMatch('*a*a*a*a*a*a*a*a*a*b', text)).toBe(false);
        expect(wildcardMatch('*a*a*a*a*a*a*a*a*a*', text)).toBe(true);
        const set = new PatternSet(['c*c*c*c*c*c*c*c*x', 'email'], true);
        linear('PatternSet', (n) => {
            const t = 'c'.repeat(n) + 'z';
            return () => set.matches(t);
        });
        linear('isObjectAllowed sql', (n) => {
            const t = 'a'.repeat(n);
            return () => isObjectAllowed(t, ['*a*a*a*a*a*a*b'], L.Sql);
        });
        linear('isObjectAllowed redis', (n) => {
            const t = 'a'.repeat(n);
            return () => isObjectAllowed(t, ['*a*a*a*a*a*a*b'], L.Redis);
        });
    });

    it('F2: dotted runs in Mongo, Elasticsearch and scripts, on sources with masks and drops', () => {
        const masks = [opts({ language: L.Json, maskColumns: ['email', '*.ssn'] }), opts({ language: L.Shell, dropColumns: ['email', 'x.*.y'] })];
        const mongoTexts = (dotted: string): string[] => [
            `db.orders.distinct('${dotted}a')`,
            `db.orders.aggregate([{$project: {x: '$${dotted}a'}}])`,
            `db.orders.aggregate([{$group: {_id: null, '${dotted}a': {$sum: 1}}}])`,
            `db.orders.find({}).sort({'${dotted}a': 1})`,
            `db.orders.aggregate([{$lookup: {from: 'c', localField: '${dotted}a', foreignField: 'x', as: 'y'}}])`,
        ];
        masks.forEach((source, s) => {
            mongoTexts('').forEach((_, index) => {
                linear(`mongo source ${s} text ${index}`, (n) => {
                    const input = mongoTexts(repeat('a.', n - 80))[index];
                    return () => maskedColumnError(source, input);
                });
            });
        });
        const es = opts({ language: L.Elasticsearch, maskColumns: ['email', '*.ssn'] });
        const esTexts = (dotted: string): string[] => [
            `GET /orders/_search?sort=${dotted}a`,
            `GET /orders/_search?q=${dotted}a:x`,
            `POST /orders/_search\n{"fields":["${dotted}a"]}`,
            `POST /orders/_search\n{"script_fields":{"x":{"script":"doc['${dotted}a']"}}}`,
            `POST /orders/_search\n{"query":{"script":{"script":{"source":"${dotted}a"}}}}`,
        ];
        esTexts('').forEach((_, index) => {
            linear(`es text ${index}`, (n) => {
                const input = esTexts(repeat('a.', n - 80))[index];
                return () => maskedColumnError(es, input);
            });
        });
    });

    it('Mongo, Elasticsearch and Redis on hostile bodies', () => {
        const documents = (n: number): [string, string, DataExplorerLanguage][] => [
            ['mongo deep arrays', 'db.u.aggregate(' + '['.repeat(n - 20), L.Json],
            ['mongo many stages', 'db.u.aggregate([' + repeat('{$project: {a: "$email"}},', n - 20) + '])', L.Json],
            ['mongo many keys', 'db.u.aggregate([{$group: {' + repeat('a: 1, ', n - 20) + '}}])', L.Json],
            ['es deep object', 'POST /a/_search\n' + repeat('{"a":', (4 * n) / 5) + '1' + '}'.repeat(n / 25), L.Elasticsearch],
            ['es many keys', 'POST /a/_search\n{' + repeat('"a":1,', n - 40) + '"b":2}', L.Elasticsearch],
            ['es ndjson', 'POST /a/_msearch\n' + repeat('{}\n', n - 20), L.Elasticsearch],
            ['es many parameters', 'GET /a/_search?' + repeat('a=b&', n - 20), L.Elasticsearch],
            ['es many sort items', 'GET /a/_search?sort=' + repeat('x,', n - 30), L.Elasticsearch],
            ['es encoded path', 'GET /' + repeat('%25', n - 30) + '/_search', L.Elasticsearch],
            ['es long index list', 'GET /' + repeat('a,', n - 30) + '/_search', L.Elasticsearch],
            ['es many dots in the path', 'GET /' + repeat('./', n - 30) + '_search', L.Elasticsearch],
            ['redis many words', 'MGET ' + repeat('k ', n - 20), L.Redis],
            ['redis many quotes', 'GET ' + repeat('"', n - 20), L.Redis],
            ['redis long pattern', 'KEYS ' + repeat('*a', n - 20), L.Redis],
        ];
        documents(N).forEach(([name], index) => {
            const at = (n: number) => documents(n)[index];
            linear(`maskedColumnError ${name}`, (n) => { const [, input, language] = at(n); return () => maskedColumnError(opts({ language, maskColumns: ['email', '*.ssn'] }), input); });
            linear(`objectsError ${name}`, (n) => { const [, input, language] = at(n); return () => objectsError(opts({ language, allowedObjects: ['a*', 'k*'] }), input); });
            linear(`readOnlyError ${name}`, (n) => { const [, input, language] = at(n); return () => readOnlyError(language, input); });
            linear(`statementKind ${name}`, (n) => { const [, input, language] = at(n); return () => statementKind(language, input); });
        });
    });
});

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
