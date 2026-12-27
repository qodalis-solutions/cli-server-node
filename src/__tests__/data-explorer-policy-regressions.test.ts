/**
 * Data explorer policy, second round of security fixes (spec: web-cli
 * docs/superpowers/specs/2026-12-26-data-explorer-workbench-design.md): the hostile-input timing of every new check,
 * the two exported checks the executor calls per statement, and the rules that need a returned value rather than an
 * allowed / refused decision (the decisions are `policyRegressions` vectors, shared with the Python and .NET ports).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { DataExplorerLanguage, DataExplorerProviderOptions } from '@qodalis/cli-server-abstractions';
import {
    SQL_DBLINK_FUNCTIONS,
    SQL_OUTSIDE_FUNCTIONS_MYSQL,
    SQL_OUTSIDE_FUNCTIONS_POSTGRES,
    SQL_OUTSIDE_FUNCTIONS_SQLITE,
    SQL_QUERY_TEXT_FUNCTIONS_MSSQL,
    SQL_QUERY_TEXT_FUNCTIONS_POSTGRES,
    SQL_QUERY_TEXT_PROCEDURES_MSSQL,
    SQL_SIDE_EFFECT_FUNCTIONS,
    isObjectAllowed,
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

describeTiming('N1: no check scans past the next token (up to 200,000 characters, each call grows linearly)', () => {
    const N = 200_000;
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

describe('outsideAccessError and queryTextFunctionError (the two checks the executor calls per statement)', () => {
    it('outsideAccessError names the function, the statement word or the syntax', () => {
        expect(outsideAccessError(L.Sql, "SELECT dblink_exec('x', 'y')")).toBe('Read-only source: function dblink_exec is not allowed');
        expect(outsideAccessError(L.Sql, 'SELECT pg_sleep(5)')).toBe('Read-only source: function pg_sleep is not allowed');
        expect(outsideAccessError(L.Sql, 'SELECT 1 SHUTDOWN')).toBe('Read-only source: SHUTDOWN is not allowed');
        expect(outsideAccessError(L.Sql, "SELECT 1 EXEC xp_cmdshell 'dir'")).toBe('Read-only source: EXEC is not allowed');
        expect(outsideAccessError(L.Sql, "SELECT xp_cmdshell('dir')")).toBe('Read-only source: xp_cmdshell is not allowed');
        expect(outsideAccessError(L.Sql, 'SELECT sys_exec FROM t WHERE sp_oacreate = 1')).toBe('Read-only source: sp_oacreate is not allowed');
        expect(outsideAccessError(L.Sql, "SELECT * INTO OUTFILE '/tmp/x' FROM t")).toBe('Read-only source: INTO OUTFILE is not allowed');
        expect(outsideAccessError(L.Sql, 'SELECT 1\r-- x\rSELECT 2')).toBe('Read-only source: end lines with \\n or \\r\\n');
        expect(outsideAccessError(L.Sql, 'SELECT U&"pg\\005fsleep"(1)')).toContain('Unicode');
    });

    it('outsideAccessError does not judge the statement structure: a write is not "outside"', () => {
        expect(outsideAccessError(L.Sql, 'DELETE FROM t')).toBeUndefined();
        expect(outsideAccessError(L.Sql, 'SELECT 1; SELECT 2')).toBeUndefined();
        // `execute` is a name on PostgreSQL and MySQL; on SQL Server (and when the dialect is not known) it is a reserved word, a call
        expect(outsideAccessError(L.Sql, 'SELECT copy, call, execute, prepare, do FROM t', 'postgres')).toBeUndefined();
        expect(outsideAccessError(L.Sql, 'SELECT copy, call, prepare, do FROM t')).toBeUndefined();
        expect(outsideAccessError(L.Sql, 'SELECT execute FROM t')).toBe('Read-only source: EXECUTE is not allowed');
        expect(outsideAccessError(L.Redis, 'FLUSHALL')).toBeUndefined();
        expect(outsideAccessError(L.Elasticsearch, 'DELETE /logs')).toBeUndefined();
    });

    it('the SQL Server words depend on the dialect: all for SQL Server or none given, USE and KILL for MySQL, none for the others', () => {
        for (const word of ['SHUTDOWN', 'KILL 5', 'DBCC FREEPROCCACHE', 'RECONFIGURE', 'BACKUP DATABASE x', 'RESTORE DATABASE x', 'USE x', 'WAITFOR DELAY 1', 'CHECKPOINT']) {
            const q = `SELECT 1 ${word}`;
            expect(outsideAccessError(L.Sql, q), word).toBeDefined();
            expect(outsideAccessError(L.Sql, q, 'mssql'), word).toBeDefined();
        }
        expect(outsideAccessError(L.Sql, 'SELECT 1 USE x', 'mysql')).toBeDefined();
        expect(outsideAccessError(L.Sql, 'SELECT 1 KILL 5', 'mysql')).toBeDefined();
        expect(outsideAccessError(L.Sql, 'SELECT 1 SHUTDOWN', 'mysql')).toBeUndefined();
        expect(outsideAccessError(L.Sql, 'SELECT backup, restore, checkpoint, use FROM t', 'postgres')).toBeUndefined();
        expect(outsideAccessError(L.Sql, 'SELECT backup, restore, checkpoint FROM t', 'sqlite')).toBeUndefined();
        // the functions are refused whatever the dialect
        expect(outsideAccessError(L.Sql, 'SELECT pg_sleep(1)', 'postgres')).toBeDefined();
        expect(outsideAccessError(L.Sql, 'SELECT SLEEP(1)', 'mysql')).toBeDefined();
    });

    it('readOnlyError calls outsideAccessError: whatever the second refuses the first refuses', () => {
        for (const q of ["SELECT set_config('a','b',false)", 'SELECT 1 KILL 5', "SELECT 1 EXEC sp_who", 'SELECT * FROM OPENQUERY(a, b)', 'SELECT nextval(x)', 'SELECT lo_import(x)']) {
            expect(outsideAccessError(L.Sql, q), q).toBeDefined();
            expect(readOnlyError(L.Sql, q), q).toBeDefined();
        }
    });

    it('queryTextFunctionError names what it refused', () => {
        expect(queryTextFunctionError(L.Sql, "SELECT query_to_xml('select 1', true, true, '')")).toBe(
            'This source restricts objects or columns: function query_to_xml is not allowed',
        );
        expect(queryTextFunctionError(L.Sql, "EXEC sp_executesql N'select 1'")).toBe('This source restricts objects or columns: sp_executesql is not allowed');
        expect(queryTextFunctionError(L.Sql, "EXEC ('select 1')")).toBe('This source restricts objects or columns: EXEC of query text is not allowed');
        expect(queryTextFunctionError(L.Sql, 'CREATE FUNCTION f() RETURNS int AS $$ select 1 $$ LANGUAGE sql')).toBe(
            'This source restricts objects or columns: CREATE of a routine is not allowed',
        );
        expect(queryTextFunctionError(L.Sql, 'DO $$ BEGIN END $$')).toBe('This source restricts objects or columns: DO is not allowed');
        expect(queryTextFunctionError(L.Sql, 'CALL p()')).toBe('This source restricts objects or columns: CALL is not allowed');
        expect(queryTextFunctionError(L.Sql, 'PREPARE s AS SELECT 1')).toBe('This source restricts objects or columns: PREPARE is not allowed');
        expect(queryTextFunctionError(L.Json, 'db.u.find({$where: "1"})')).toContain('server-side JavaScript');
        expect(queryTextFunctionError(L.Redis, 'EVAL x 0')).toBeUndefined();
    });

    it('queryTextFunctionError is no judge of writes or objects', () => {
        expect(queryTextFunctionError(L.Sql, 'DELETE FROM secret')).toBeUndefined();
        expect(queryTextFunctionError(L.Sql, 'SELECT pg_sleep(1)')).toBeUndefined();
        expect(queryTextFunctionError(L.Sql, 'SELECT prepare, do, call, execute, copy FROM t', 'postgres')).toBeUndefined();
        expect(queryTextFunctionError(L.Sql, 'SELECT prepare, do, call, copy FROM t')).toBeUndefined();
        expect(queryTextFunctionError(L.Sql, 'SELECT execute FROM t')).toBe('This source restricts objects or columns: EXECUTE of query text is not allowed');
    });

    it('objectsError and maskedColumnError keep calling queryTextFunctionError', () => {
        for (const q of ["SELECT ts_rewrite('a'::tsquery, 'select 1')", "EXEC sp_prepexec @h, NULL, N'x'", 'CREATE PROC p AS SELECT 1']) {
            expect(queryTextFunctionError(L.Sql, q), q).toBeDefined();
            expect(objectsError(opts({ allowedObjects: ['t'] }), q), q).toBe(queryTextFunctionError(L.Sql, q));
            expect(maskedColumnError(opts({ maskColumns: ['email'] }), q), q).toBe(queryTextFunctionError(L.Sql, q));
        }
    });

    it('a table, column or alias of the name of a refused function stays usable (N7)', () => {
        const o = opts({ allowedObjects: ['dblink', 'prepare', 'sleep'], readOnly: true });
        for (const q of ['SELECT * FROM dblink', 'SELECT prepare, sleep FROM prepare', 'SELECT a AS do, b AS call FROM sleep', 'SELECT count(*) FROM dblink']) {
            expect(readOnlyError(L.Sql, q), q).toBeUndefined();
            expect(outsideAccessError(L.Sql, q), q).toBeUndefined();
            expect(queryTextFunctionError(L.Sql, q), q).toBeUndefined();
            expect(objectsError(o, q), q).toBeUndefined();
        }
    });
});

describe('N2 and N3: the lists are exported and every name in them is refused where it should be', () => {
    it('every name of the outside and side-effect lists is refused on a read-only source, spelled as a call', () => {
        for (const name of [...SQL_OUTSIDE_FUNCTIONS_POSTGRES, ...SQL_OUTSIDE_FUNCTIONS_MYSQL, ...SQL_OUTSIDE_FUNCTIONS_SQLITE, ...SQL_SIDE_EFFECT_FUNCTIONS]) {
            for (const q of [`SELECT ${name}('x')`, `SELECT ${name.toUpperCase()}\n('x')`, `SELECT ${name} /* c */ ('x')`, `SELECT "${name}"('x')`, `SELECT x.${name}('x')`]) {
                expect(readOnlyError(L.Sql, q), q).toBe(`Read-only source: function ${name} is not allowed`);
                expect(outsideAccessError(L.Sql, q), q).toBe(`Read-only source: function ${name} is not allowed`);
                expect(statementKind(L.Sql, q), q).toBe('other-write');
            }
        }
    });

    it('every name of the query-text lists is refused on a source with restrictions, in the spellings of the review', () => {
        for (const name of [...SQL_QUERY_TEXT_FUNCTIONS_POSTGRES, ...SQL_DBLINK_FUNCTIONS, ...SQL_QUERY_TEXT_FUNCTIONS_MSSQL]) {
            for (const q of [`SELECT ${name}('x')`, `SELECT * FROM ${name.toUpperCase()} /* c */ ('x') t`, `SELECT * FROM pg_catalog . "${name}" ('x')`, `SELECT ${name}\n-- c\n('x')`]) {
                expect(queryTextFunctionError(L.Sql, q), q).toContain(name);
            }
        }
        for (const name of SQL_QUERY_TEXT_PROCEDURES_MSSQL) {
            expect(queryTextFunctionError(L.Sql, `EXEC ${name} N'select 1'`), name).toContain(name);
            expect(queryTextFunctionError(L.Sql, `DECLARE @p sysname = N'${name}' SELECT 1 FROM ${name}`), name).toContain(name);
        }
    });

    it('whole families are refused by prefix: crosstab*, pg_logical_slot_*, dm_*, xp_*, pragma_*, lo_*, pg_ls_*, pg_advisory_*', () => {
        for (const name of ['crosstab9', 'pg_logical_slot_future_changes', 'dm_exec_requests', 'dm_os_wait_stats', 'xp_regwrite', 'pragma_database_list']) {
            expect(queryTextFunctionError(L.Sql, `SELECT * FROM ${name}()`), name).toContain(name);
        }
        for (const name of ['lo_whatever', 'pg_ls_future', 'pg_advisory_future', 'pg_try_advisory_future', 'dblink_future', 'pg_sleep_future', 'pg_background_future']) {
            expect(readOnlyError(L.Sql, `SELECT ${name}(1)`), name).toBe(`Read-only source: function ${name} is not allowed`);
        }
    });
});

describe('N4: the count query of a write', () => {
    it('is one read around the condition on lines of its own', () => {
        expect(writeEstimateQuery(L.Sql, 'DELETE FROM t WHERE id = 1')).toEqual({ object: 't', countQuery: 'SELECT COUNT(*) FROM t WHERE (\nid = 1\n)' });
        expect(writeEstimateQuery(L.Sql, 'DELETE FROM t WHERE id = 1 -- x')?.countQuery).toBe('SELECT COUNT(*) FROM t WHERE (\nid = 1 -- x\n)');
        expect(writeEstimateQuery(L.Sql, 'DELETE FROM t')?.countQuery).toBe('SELECT COUNT(*) FROM t');
    });

    it('every count it returns passes readOnlyError, outsideAccessError and queryTextFunctionError and is one statement under every reading', () => {
        const inputs = [
            'DELETE FROM t WHERE id = 1', 'DELETE FROM t WHERE id = 1 -- x', 'DELETE FROM t WHERE a = 1 /* c */', 'UPDATE t SET a = 1 WHERE id IN (SELECT id FROM u WHERE b = 2)',
            "DELETE FROM t WHERE name = 'a;b'", 'DELETE FROM t WHERE a = 1 SHUTDOWN', 'DELETE FROM t WHERE (a = 1', 'DELETE FROM t WHERE a = 1)', 'DELETE FROM t WHERE a = 1) OR (1 = 1',
            "DELETE FROM t WHERE pg_sleep(1) IS NULL", 'DELETE FROM t WHERE a = 1 KILL 5', "DELETE FROM t WHERE a = '\\' ) ; DROP TABLE u; --'", 'DELETE FROM t WHERE a = 1 -- )\n) OR (1=1',
        ];
        for (const input of inputs) {
            for (const dialect of ['postgres', 'mssql', 'mysql', 'sqlite', undefined] as const) {
                const estimate = writeEstimateQuery(L.Sql, input, dialect);
                if (!estimate) continue;
                const q = estimate.countQuery;
                expect(readOnlyError(L.Sql, q), `${dialect}: ${input}`).toBeUndefined();
                expect(outsideAccessError(L.Sql, q, dialect), `${dialect}: ${input}`).toBeUndefined();
                expect(queryTextFunctionError(L.Sql, q, dialect), `${dialect}: ${input}`).toBeUndefined();
                expect(statementKind(L.Sql, q), `${dialect}: ${input}`).toBe('read');
                for (const d of ['postgres', 'mssql', 'mysql', 'sqlite', undefined] as const) {
                    expect(splitSqlStatements(q, d), `${dialect}/${d}: ${input}`).toHaveLength(1);
                }
            }
        }
    });
});

describe('readOnlyError and statementKind agree', () => {
    const file = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-26-data-explorer-vectors.json'), 'utf8')) as Record<string, { input: string; language?: string; options?: { readOnly?: boolean } }[]>;
    const sqlInputs = new Set<string>();
    for (const section of ['policyRegressions', 'writeKinds', 'confirmationEstimates'] as const) {
        for (const v of file[section]) if (v.language === 'sql') sqlInputs.add(v.input);
    }
    for (const v of file.sqlStatements) sqlInputs.add(v.input);

    it('a SQL text the read-only check accepts is a read (readOnlyError undefined implies statementKind read)', () => {
        let accepted = 0;
        for (const input of sqlInputs) {
            if (readOnlyError(L.Sql, input) !== undefined) continue;
            accepted++;
            expect(statementKind(L.Sql, input), input).toBe('read');
            expect(outsideAccessError(L.Sql, input), input).toBeUndefined();
        }
        expect(accepted).toBeGreaterThan(50);
    });
});

describe('N5 and N6: a block or routine in one piece is as severe as the worst thing in it', () => {
    it('does not split a T-SQL block, and says the kind of the worst statement in it', () => {
        const piece = 'IF 1=0 BEGIN SELECT 1; DELETE FROM b; END';
        for (const dialect of ['mssql', undefined] as const) expect(splitSqlStatements(piece, dialect)).toEqual([piece]);
        expect(statementKind(L.Sql, piece)).toBe('delete');
        expect(statementKind(L.Sql, 'IF 1=0 BEGIN SELECT 1; DELETE FROM b; DROP TABLE c; END')).toBe('ddl');
    });

    it('a piece with a routine and a delete is shown as ddl: ddl wins over the data writes (the text of the piece is what the confirmation shows)', () => {
        const piece = "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'select 1'; DELETE FROM audit";
        expect(splitSqlStatements(piece, 'postgres')).toEqual([piece]);
        expect(statementKind(L.Sql, piece)).toBe('ddl');
    });

    it('statementKind of a piece does not turn words in strings or comments into writes', () => {
        expect(statementKind(L.Sql, "IF 1=1 BEGIN SELECT 'DELETE FROM a' /* DROP TABLE b */; END")).toBe('read');
        expect(statementKind(L.Sql, 'SELECT 1; SELECT 2')).toBe('read');
    });
});

describe('P1: write targets', () => {
    it('the objects of a write include its target, and a write with an unknown target has no objects', () => {
        const o = opts({ allowedObjects: ['orders'] });
        expect(queryObjects(L.Sql, 'DELETE TOP (10) secret')).toContain('secret');
        expect(queryObjects(L.Sql, 'TRUNCATE TABLE orders, secret')).toEqual(expect.arrayContaining(['orders', 'secret']));
        expect(queryObjects(L.Sql, 'ALTER TABLE orders RENAME TO secret')).toEqual(expect.arrayContaining(['orders', 'secret']));
        expect(queryObjects(L.Sql, 'GRANT SELECT ON secret TO x')).toContain('secret');
        expect(queryObjects(L.Sql, 'DROP INDEX i')).toBeUndefined();
        expect(queryObjects(L.Sql, 'PRAGMA table_info(secret)')).toBeUndefined();
        expect(objectsError(o, 'DROP INDEX i')).toBe('This source only accepts queries that name the objects they read');
        expect(objectsError(o, 'DELETE secret WHERE 1=1')).toBe("'secret' is not available on this source");
    });
});

describe('P2, P3, P4, P5: values returned', () => {
    const masked = opts({ language: L.Json, maskColumns: ['email'] });

    it('Mongo: a masked field read under another name is refused by the masked-column message, by the root variable by its own', () => {
        expect(maskedColumnError(masked, "db.u.aggregate([{$project: {e: '$email'}}])")).toBe("Masked column 'email' can only be selected by its own name");
        expect(maskedColumnError(masked, "db.u.distinct('email')")).toBe("Masked column 'email' can only be selected by its own name");
        expect(maskedColumnError(masked, "db.u.aggregate([{$project: {e: '$user.email.address'}}])")).toBe("Masked column 'email' can only be selected by its own name");
        expect(maskedColumnError(masked, "db.u.aggregate([{$group: {_id: null, d: {$push: '$$ROOT'}}}])")).toContain('$$ROOT');
        expect(maskedColumnError(masked, 'db.u.aggregate([{$replaceRoot: {newRoot: "$a"}}])')).toContain('$replaceRoot');
        expect(maskedColumnError(masked, 'db.u.find(')).toContain('cannot be read');
        expect(maskedColumnError(masked, "db.u.find({email: 'a'}, {email: 1})")).toBeUndefined();
    });

    it('Mongo: a source with allowedObjects only is not asked for masks', () => {
        expect(maskedColumnError(opts({ language: L.Json, allowedObjects: ['u'] }), "db.u.aggregate([{$project: {e: '$email'}}])")).toBeUndefined();
    });

    it('Elasticsearch: a masked field in a place that returns it under another key is refused; an invalid body too', () => {
        const es = opts({ language: L.Elasticsearch, maskColumns: ['email'] });
        expect(maskedColumnError(es, 'GET /u/_search\n{"aggs":{"x":{"terms":{"field":"email"}}}}')).toBe("Masked column 'email' can only be selected by its own name");
        expect(maskedColumnError(es, 'GET /u/_search\n{"sort":[{"email":"asc"}]}')).toBe("Masked column 'email' can only be selected by its own name");
        expect(maskedColumnError(es, 'GET /u/_search\n{"script_fields":{"x":{"script":"1"}}}')).toBe('This source masks columns: script_fields is not allowed');
        expect(maskedColumnError(es, 'GET /_sql?format=txt\n{"query":"select 1"}')).toBe('This source masks columns: _sql is not allowed');
        expect(maskedColumnError(es, 'GET /u/_search\n{"query":')).toBe('This source masks columns: a body that is not JSON is not allowed');
        expect(maskedColumnError(es, 'GET /u/_search\n{"query":{"term":{"email":"x"}}}')).toBeUndefined();
        expect(maskedColumnError(es, 'GET /u/_search\n{"aggs":{"x":{"terms":{"field":"status"}}}}')).toBeUndefined();
    });

    it('Elasticsearch: the index part is decoded up to 3 times and split at the comma; every part must be allowed', () => {
        const es = opts({ language: L.Elasticsearch, allowedObjects: ['orders*'] });
        expect(queryObjects(L.Elasticsearch, 'GET /orders%2Csecret/_search')).toEqual(['orders', 'secret']);
        expect(queryObjects(L.Elasticsearch, 'GET /orders%252Csecret/_search')).toEqual(['orders', 'secret']);
        expect(queryObjects(L.Elasticsearch, 'GET /orders%25252Csecret/_search')).toEqual(['orders', 'secret']);
        expect(queryObjects(L.Elasticsearch, 'GET /orders%2525252Csecret/_search')).toBeUndefined();
        expect(queryObjects(L.Elasticsearch, 'GET /orders%2F..%2Fsecret/_search')).toBeUndefined();
        expect(objectsError(es, 'GET /orders%2Csecret/_search')).toBe("'secret' is not available on this source");
        expect(objectsError(es, 'GET /orders*/_search')).toBeUndefined();
        expect(objectsError(es, 'GET /_all/_search')).toBe('This source only accepts queries that name the objects they read');
        expect(readOnlyError(L.Elasticsearch, 'POST /logs/%5Fdoc/_search')).toContain('is not allowed');
    });

    it('names match case-sensitively outside SQL and case-insensitively in SQL', () => {
        expect(isObjectAllowed('ORDERS', ['orders'], L.Json)).toBe(false);
        expect(isObjectAllowed('ORDERS', ['orders'], L.Sql)).toBe(true);
        expect(isObjectAllowed('ORDERS', ['orders'])).toBe(true);
        expect(isObjectAllowed('RATES:x', ['rates:*'], L.Redis)).toBe(false);
    });

    it('Redis: a pattern with a bracket or a backslash, and the commands that name no key, are refused under allowedObjects', () => {
        const redis = opts({ language: L.Redis, allowedObjects: ['rates:*'] });
        for (const q of ['KEYS rates:*[:x', 'KEYS rates:\\*', 'SCAN 0 MATCH rates:*[a', 'FLUSHDB', 'FLUSHALL', 'RANDOMKEY', 'EVAL "x" 0']) {
            expect(objectsError(redis, q), q).toBe('This source only accepts queries that name the objects they read');
        }
        expect(objectsError(redis, 'KEYS rates:*')).toBeUndefined();
    });
});
