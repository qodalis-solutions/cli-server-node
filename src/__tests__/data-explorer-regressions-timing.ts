/**
 * The hostile-input timing of every new check of the data explorer policy's second round (N1): every call on runs of the
 * words the checks look for, at texts of `N` characters. The normal run (data-explorer-policy-regressions.test.ts) runs them
 * at a small size, so every call and shape stays covered on each pull request; the heavy run
 * (data-explorer-policy-regressions.heavy.test.ts, `npm run test:heavy`) runs them at 200,000 characters.
 */
import { DataExplorerLanguage } from '@qodalis/server-abstractions';
import type { DataExplorerProviderOptions } from '@qodalis/server-abstractions';
import {
    SQL_DBLINK_FUNCTIONS,
    SQL_OUTSIDE_FUNCTIONS_MYSQL,
    SQL_OUTSIDE_FUNCTIONS_POSTGRES,
    SQL_OUTSIDE_FUNCTIONS_SQLITE,
    SQL_QUERY_TEXT_FUNCTIONS_MSSQL,
    SQL_QUERY_TEXT_FUNCTIONS_POSTGRES,
    SQL_QUERY_TEXT_PROCEDURES_MSSQL,
    SQL_SIDE_EFFECT_FUNCTIONS,
    maskedColumnError,
    objectsError,
    outsideAccessError,
    queryObjects,
    queryTextFunctionError,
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

/** Registers the N1 timing suite at texts of `N` characters. */
export function regressionsTimingSuite(N: number): void {
describeTiming(`N1: no check scans past the next token (up to ${N.toLocaleString('en-US')} characters, each call grows linearly)`, () => {
    const linear = (label: string, at: (n: number) => () => unknown): void => expectLinear(label, at, N);
    const names = (...lists: readonly (readonly string[])[]): string => lists.flat().join('/**/ ') + '/**/ ';

    /** The words the new checks look for, each as a run, alone and behind a `SELECT 1`. */
    const words = [
        'EXEC ', 'EXECUTE ', 'EXEC /*!', 'EXEC --', 'EXECUTE/*!*/ /*!', 'exec -- x\n', 'EXEC N', "EXEC '", '/*!', '/*M!', 'IF ', 'WHILE ', 'DECLARE ',
        'BEGIN ', 'BEGIN TRAN ', 'BEGIN TRY ', 'DO ', 'CALL ', 'PREPARE ', 'DEALLOCATE ', 'CREATE FUNCTION ', 'CREATE OR REPLACE ', 'ALTER PROC ',
        'USE ', 'SHUTDOWN ', 'WAITFOR ', 'DBCC SHOW_STATISTICS ', 'pg_stats ', 'xp_ ', 'sp_executesql ', 'INTO OUTFILE ', 'INTO ',
        'DELETE ', 'DELETE FROM ', 'DELETE TOP (', 'INSERT INTO ', 'TRUNCATE ', 'GRANT SELECT ON ', 'REVOKE SELECT ON a FROM ', 'LOCK ',
        'VACUUM ', 'COPY ', 'DROP TABLE ', 'DROP TABLE a, ', 'DROP INDEX i ON ', 'CREATE INDEX i ON ', 'RENAME TABLE a TO b, ', 'COMMENT ON COLUMN ',
        'SHOW COLUMNS IN ', 'UPDATE ', 'WITH ', 'SELECT ', 'ON ', 'REINDEX ', 'CLUSTER ', 'ANALYZE ', 'HANDLER ',
        'dm_exec_sql_text/**/(', 'dblink_exec -- c\n(', 'pg_sleep /* c */ (', 'dblink_exec(', 'SLEEP (',
    ];
    const buildInputs = (N: number): Record<string, string> => {
    const repeat = (unit: string): string => unit.repeat(Math.ceil(N / unit.length)).slice(0, N);
    const inputs: Record<string, string> = {};
    const afterSelect = new Set(['EXEC ', 'EXECUTE ', 'EXEC /*!', 'EXEC --', '/*!', 'IF ', 'BEGIN ', 'DO ', 'USE ', 'DELETE ', 'DROP TABLE a, ', 'GRANT SELECT ON ', 'INTO ', 'WAITFOR ']);
    for (const word of words) {
        inputs[word] = repeat(word);
        if (afterSelect.has(word)) inputs[`SELECT 1 ${word}`] = `SELECT 1 ${word}`.concat(repeat(word)).slice(0, N);
    }
    // Every refused function name in turn, each followed by a comment, and each followed by a `(`
    const lists: Record<string, readonly string[]> = {
        'query text (PostgreSQL)': SQL_QUERY_TEXT_FUNCTIONS_POSTGRES,
        dblink: SQL_DBLINK_FUNCTIONS,
        'query text (SQL Server)': SQL_QUERY_TEXT_FUNCTIONS_MSSQL,
        'procedures (SQL Server)': SQL_QUERY_TEXT_PROCEDURES_MSSQL,
        'outside (PostgreSQL)': SQL_OUTSIDE_FUNCTIONS_POSTGRES,
        'outside (MySQL)': SQL_OUTSIDE_FUNCTIONS_MYSQL,
        'outside (SQLite)': SQL_OUTSIDE_FUNCTIONS_SQLITE,
        'side effects': SQL_SIDE_EFFECT_FUNCTIONS,
    };
    for (const [label, list] of Object.entries(lists)) {
        inputs[`${label}: every name, then a comment`] = repeat(names(list));
        inputs[`${label}: every name, then a parenthesis`] = repeat(list.map((n) => `${n} (`).join(''));
        inputs[`SELECT 1, ${label}: every name, then a comment`] = 'SELECT 1, ' + repeat(names(list));
    }
    return inputs;
    };

    for (const name of Object.keys(buildInputs(N))) {
        it(
            name,
            () => {
                const calls = (input: string): [string, () => unknown][] => [
                    ['readOnlyError', () => readOnlyError(L.Sql, input)],
                    ['objectsError', () => objectsError(opts({ allowedObjects: ['t'] }), input)],
                    ['maskedColumnError', () => maskedColumnError(opts({ maskColumns: ['email'] }), input)],
                    ['statementKind', () => statementKind(L.Sql, input)],
                    ['outsideAccessError', () => outsideAccessError(L.Sql, input)],
                    ['outsideAccessError mssql', () => outsideAccessError(L.Sql, input, 'mssql')],
                    ['queryTextFunctionError', () => queryTextFunctionError(L.Sql, input)],
                    ['queryObjects', () => queryObjects(L.Sql, input)],
                    ...(['postgres', 'mssql', 'mysql', 'sqlite', undefined] as const).map(
                        (d): [string, () => unknown] => [`splitSqlStatements ${d}`, () => splitSqlStatements(input, d)],
                    ),
                    ...(['postgres', 'mssql', 'mysql', undefined] as const).map(
                        (d): [string, () => unknown] => [`writeEstimateQuery ${d}`, () => writeEstimateQuery(L.Sql, input, d)],
                    ),
                ];
                calls('').forEach(([label], index) => linear(`${label}: ${name}`, (n) => calls(buildInputs(n)[name])[index][1]));
            },
            120_000,
        );
    }

    it('the reviewed input: EXEC /*! on every source with restrictions', () => {
        const inputAt = (n: number): string => 'SELECT 1 ' + 'EXEC /*!'.repeat(n / 8);
        for (const options of [{ allowedObjects: ['t'] }, { maskColumns: ['email'] }, { dropColumns: ['email'] }]) {
            linear('objectsError', (n) => { const input = inputAt(n); return () => objectsError(opts(options), input); });
            linear('maskedColumnError', (n) => { const input = inputAt(n); return () => maskedColumnError(opts(options), input); });
        }
        linear('queryTextFunctionError', (n) => { const input = inputAt(n); return () => queryTextFunctionError(L.Sql, input); });
        linear('readOnlyError', (n) => { const input = inputAt(n); return () => readOnlyError(L.Sql, input); });
    });

    it('Mongo and Elasticsearch masks on hostile bodies', () => {
        const documents = (N: number): [string, string, DataExplorerLanguage][] => [
            ['mongo deep arrays', 'db.u.aggregate(' + '['.repeat(N), L.Json],
            ['mongo many stages', 'db.u.aggregate([' + '{$project: {a: "$email"}},'.repeat(N / 26) + '])', L.Json],
            ['mongo many keys', 'db.u.aggregate([{$group: {' + 'a: 1, '.repeat(N / 6) + '}}])', L.Json],
            ['es deep object', 'POST /a/_search\n' + '{"a":'.repeat(N / 5) + '1' + '}'.repeat(N / 5), L.Elasticsearch],
            ['es many keys', 'POST /a/_search\n{' + '"a":1,'.repeat(N / 6) + '"b":2}', L.Elasticsearch],
            ['es ndjson', 'POST /a/_msearch\n' + '{}\n'.repeat(N / 3), L.Elasticsearch],
            ['es many parameters', 'GET /a/_search?' + 'a=b&'.repeat(N / 4), L.Elasticsearch],
            ['es encoded path', 'GET /' + '%25'.repeat(N / 3) + '/_search', L.Elasticsearch],
            ['es long index list', 'GET /' + 'a,'.repeat(N / 2) + '/_search', L.Elasticsearch],
        ];
        documents(N).forEach(([name], index) => {
            const at = (n: number) => documents(n)[index];
            linear(`maskedColumnError ${name}`, (n) => { const [, input, language] = at(n); return () => maskedColumnError(opts({ language, maskColumns: ['email'] }), input); });
            linear(`objectsError ${name}`, (n) => { const [, input, language] = at(n); return () => objectsError(opts({ language, allowedObjects: ['a*'] }), input); });
            linear(`readOnlyError ${name}`, (n) => { const [, input, language] = at(n); return () => readOnlyError(language, input); });
        });
    });
});
}
