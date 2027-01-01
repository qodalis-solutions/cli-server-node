/**
 * The hostile-input timing tables of the data explorer policy (round 3): every call of the policy on every shape of the
 * review's timing tables, at a text of `N` characters. The normal run (data-explorer-policy-round3.test.ts) runs them at a
 * small size, so every call and every shape stays covered on each pull request; the heavy run
 * (data-explorer-policy-round3.heavy.test.ts, `npm run test:heavy`) runs them at the full 100,000-character bound.
 */
import { expect, it } from 'vitest';
import { DataExplorerLanguage, DataExplorerProviderOptions } from '@qodalis/server-abstractions';
import {
    isObjectAllowed,
    maskedColumnError,
    maskedResultError,
    objectsError,
    outsideAccessError,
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
import { describeTiming, expectLinear } from './data-explorer-timing';

const L = DataExplorerLanguage;

function opts(extra: Partial<DataExplorerProviderOptions> = {}): DataExplorerProviderOptions {
    return { name: 't', language: L.Sql, ...extra } as DataExplorerProviderOptions;
}

/** `unit` repeated and cut to exactly `length` characters. */
const repeatTo = (unit: string, length: number): string => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);

/** Registers the timing suite at texts of `N` characters. */
export function round3TimingSuite(N: number): void {
/** `unit` repeated and cut to `length` characters (the size of the suite by default). */
const repeat = (unit: string, length = N): string => repeatTo(unit, length);
/** The call `fn` must grow linearly with the length of its text (`at(n)` makes the call on a text of n characters). */
const linear = (label: string, at: (n: number) => () => unknown): void => expectLinear(label, at, N);

describeTiming(`F1/F2/S9/S11 and the review timing tables, up to ${N.toLocaleString('en-US')} characters (each call grows linearly)`, () => {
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
}
