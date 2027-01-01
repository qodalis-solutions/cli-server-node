/**
 * The hostile-input timing of the data explorer policy for the workbench (statement splitting, write estimates, kinds, object
 * checks) at texts of `N` characters. The normal run (data-explorer-statements.test.ts) runs them at a small size, so every call
 * and shape stays covered on each pull request; the heavy run (data-explorer-statements.heavy.test.ts, `npm run test:heavy`)
 * runs them at 200,000 characters.
 */
import { DataExplorerLanguage } from '@qodalis/server-abstractions';
import type { DataExplorerProviderOptions } from '@qodalis/server-abstractions';
import {
    maskedColumnError,
    objectsError,
    readOnlyError,
    splitSqlStatements,
    statementKind,
    writeEstimateQuery,
} from '../../plugins/data-explorer/data-explorer-policy';
import { describeTiming, expectLinear } from './data-explorer-timing';

const L = DataExplorerLanguage;

function opts(extra: Partial<DataExplorerProviderOptions> = {}): DataExplorerProviderOptions {
    return { name: 't', language: L.Sql, ...extra } as DataExplorerProviderOptions;
}

/** Registers the timing suites at texts of `N` characters. */
export function statementsTimingSuite(N: number): void {
describeTiming(`hostile inputs of up to ${N.toLocaleString('en-US')} characters (every call grows linearly)`, () => {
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

describeTiming(`keyword runs of ${N.toLocaleString('en-US')} characters (every walker keeps to one pass)`, () => {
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
}
