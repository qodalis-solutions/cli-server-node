/**
 * Follow-up 8 (policy level): the six classes of attack 6 and its Important and Minor findings, on a source with `allowedObjects`, masks and drops in
 * `strict` masking. The same texts run end to end on the four real databases in `integration/data-explorer-real-followup8.test.ts`; this file pins the
 * rules per dialect without a database. A refusal is `statementRefusal`'s (the order the executor takes the checks in).
 */
import { describe, expect, it } from 'vitest';
import { DataExplorerLanguage, DataExplorerProviderOptions } from '@qodalis/cli-server-abstractions';
import { INTERNAL_REFUSAL, isSqlNameAllowed, recognise, sqlReadingFor, tokenizeSql } from '../../plugins/data-explorer/data-explorer-policy';
import { statementRefusal } from '../../plugins/data-explorer/data-explorer-policy-ops';
import { COLUMN_WORDS_BY_DIALECT } from '../../plugins/data-explorer/policy/sql-grammar';

type Dialect = 'postgres' | 'mssql' | 'mysql' | 'sqlite';
const DIALECTS: Dialect[] = ['mssql', 'postgres', 'mysql', 'sqlite'];

const options = (dialect: Dialect | undefined, extra: Partial<DataExplorerProviderOptions> = {}): DataExplorerProviderOptions =>
    ({ name: 't', language: DataExplorerLanguage.Sql, dialect, allowedObjects: ['users', 'allowed', 'acc'], maskColumns: ['email', 'bal'], dropColumns: ['ssn'], ...extra }) as DataExplorerProviderOptions;
const refusal = (dialect: Dialect | undefined, text: string, extra: Partial<DataExplorerProviderOptions> = {}, params?: string[]): string | undefined =>
    statementRefusal(options(dialect, extra), text, { readOnly: true, ...(params ? { parameterNames: new Set(params) } : {}) })?.error;
/** Only the masks (no allowedObjects), and only the allowed objects (no masks): each check on its own. */
const masksOnly = (extra: Partial<DataExplorerProviderOptions> = {}) => ({ allowedObjects: undefined, ...extra });
const objectsOnly = (extra: Partial<DataExplorerProviderOptions> = {}) => ({ maskColumns: undefined, dropColumns: undefined, ...extra });

describe('1: a name outside printable ASCII is refused on a restricted source, in every dialect and none', () => {
    const names = ['emaɪl', 'eǶmail', 'ßn', 'ｅｍａｉｌ', 'émail', 'ssɴ', 'userç'];
    const shapes: ((n: string) => string)[] = [
        (n) => `SELECT ${n} FROM users`,
        (n) => `SELECT "${n}" FROM users`,
        (n) => `SELECT [${n}] FROM users`,
        (n) => `SELECT id AS ${n} FROM users`,
        (n) => `SELECT id AS "${n}" FROM users`,
        (n) => `SELECT id FROM users WHERE ${n} = 1`,
        (n) => `SELECT id FROM users ${n}`,
        (n) => `SELECT id FROM users u JOIN allowed ${n} ON ${n}.id = u.id`,
        (n) => `SELECT ${n}(id) FROM users`,
        (n) => `WITH ${n} AS (SELECT 1 AS x) SELECT x FROM ${n}`,
        (n) => `SELECT u.${n} FROM users u`,
        (n) => `SELECT id FROM ${n}`,
    ];
    for (const dialect of [...DIALECTS, undefined]) {
        for (const shape of shapes) {
            for (const name of names) {
                it(`${dialect ?? 'none'}: ${shape(name)}`, () => {
                    const error = refusal(dialect, shape(name));
                    expect(error, shape(name)).toBeDefined();
                });
            }
        }
    }

    it('the refusal names the identifier and says why', () => {
        const error = refusal('mssql', 'SELECT emaɪl FROM users')!;
        expect(error).toContain('Names with non-ASCII characters cannot be checked on a restricted source; this source restricts what may be read');
        expect(error).toContain('emaɪl');
    });

    it('applies with masks only and with allowed objects only', () => {
        for (const dialect of DIALECTS) {
            expect(refusal(dialect, 'SELECT emaɪl FROM users', masksOnly()), `${dialect} masks`).toMatch(/non-ASCII/);
            expect(refusal(dialect, 'SELECT emaɪl FROM users', objectsOnly()), `${dialect} objects`).toMatch(/non-ASCII/);
        }
    });

    it('does not apply to a name inside a string or a comment', () => {
        for (const dialect of DIALECTS) {
            expect(refusal(dialect, "SELECT id FROM users WHERE name = 'Zoë' -- émail\n"), dialect).toBeUndefined();
        }
    });

    it('a rule may spell a name with such characters: exactly that name is accepted and treated per the rule', () => {
        const rule = { allowedObjects: ['uni', 'tablé'], maskColumns: ['prénom'], dropColumns: ['ssn'] };
        for (const dialect of DIALECTS) {
            expect(refusal(dialect, 'SELECT id, prénom FROM uni', rule), `${dialect} plain`).toBeUndefined();
            expect(refusal(dialect, 'SELECT id, "prénom" FROM uni', rule), `${dialect} quoted`).toBeUndefined();
            expect(refusal(dialect, 'SELECT id FROM tablé', rule), `${dialect} table`).toBeUndefined();
            // treated per the rule: masked, so not in an expression
            expect(refusal(dialect, 'SELECT upper(prénom) FROM uni', rule), `${dialect} masked`).toMatch(/Masked column/);
            // the same letters decomposed (e + combining acute) are another name: refused
            expect(refusal(dialect, 'SELECT id, prénom FROM uni', rule), `${dialect} decomposed`).toBeDefined();
            // a different non-ASCII name is refused
            expect(refusal(dialect, 'SELECT id, prénoms FROM uni', rule), `${dialect} other`).toMatch(/non-ASCII/);
        }
    });
});

describe('2: `*` only as a complete item of the outermost select, and as the whole argument of count(*)', () => {
    for (const dialect of DIALECTS) {
        it(`${dialect}: refused where a whole row can leave the query`, () => {
            const bad = [
                'SELECT 1 AS one WHERE EXISTS (SELECT max(CAST(u.* AS int)) FROM users u)',
                'SELECT id FROM allowed WHERE EXISTS (SELECT *, id FROM users)',
                'SELECT id FROM allowed WHERE EXISTS (SELECT u.*, 1 FROM users u)',
                'SELECT id FROM allowed WHERE EXISTS (SELECT 1 + CAST(u.* AS int) FROM users u)',
                'SELECT count(*) + * FROM users',
                'SELECT id FROM allowed WHERE id IN (SELECT * FROM users)',
                'SELECT x.* FROM (SELECT * FROM users) x',
            ];
            for (const text of bad) expect(refusal(dialect, text), text).toBeDefined();
        });
        it(`${dialect}: accepted`, () => {
            const good = [
                'SELECT * FROM users',
                'SELECT u.* FROM users u',
                'SELECT count(*) FROM users',
                'SELECT count(*) AS n, name FROM users GROUP BY name',
                'SELECT id FROM allowed WHERE EXISTS (SELECT * FROM users)',
                'SELECT id FROM allowed WHERE NOT EXISTS (SELECT * FROM users u WHERE u.id = allowed.id)',
                'SELECT id FROM allowed WHERE EXISTS (SELECT 1 FROM users)',
                'SELECT id FROM allowed WHERE EXISTS (SELECT id FROM users)',
                'SELECT 1 + count(*) FROM users',
            ];
            for (const text of good) expect(refusal(dialect, text), text).toBeUndefined();
        });
    }

    it('postgres: the cast of a whole row in an EXISTS select list (the error text carried the row)', () => {
        expect(refusal('postgres', 'SELECT 1 AS one WHERE EXISTS (SELECT max((u.*::text)::int) FROM users u)')).toMatch(/whole row|anywhere but as a complete plain item/);
        expect(refusal('postgres', "SELECT id FROM allowed WHERE EXISTS (SELECT max(1/(CASE WHEN u.*::text LIKE '%,b%' THEN 0 ELSE 1 END)) FROM users u)")).toBeDefined();
    });

    it('EXPLAIN is no text a restricted source runs, whatever its options (the explain operation is the way)', () => {
        const texts = ['EXPLAIN SELECT id FROM users', 'EXPLAIN ANALYZE SELECT id FROM users', 'EXPLAIN (ANALYZE, FORMAT JSON) SELECT id FROM users', 'EXPLAIN QUERY PLAN SELECT id FROM users', 'EXPLAIN SELECT * FROM users', 'ANALYZE users'];
        for (const dialect of [...DIALECTS, undefined]) {
            for (const text of texts) {
                expect(refusal(dialect, text), `${dialect} ${text}`).toBeDefined();
                expect(refusal(dialect, text, masksOnly()), `${dialect} masks ${text}`).toBeDefined();
                expect(refusal(dialect, text, objectsOnly()), `${dialect} objects ${text}`).toBeDefined();
            }
        }
        expect(refusal('postgres', 'EXPLAIN SELECT id FROM users')).toMatch(/explain operation/);
    });
});

describe('3: PostgreSQL `@` is a prefix operator; a parameter only where the request lists it', () => {
    const masked = { maskColumns: ['bal', 'pin'] };
    it('postgres: `@name` reads the column, as the server will', () => {
        for (const text of ['SELECT @bal FROM acc', 'SELECT @bal AS v FROM acc', 'SELECT name FROM users WHERE @bal = 2', 'SELECT id FROM acc ORDER BY @bal DESC', 'SELECT - @bal FROM acc', 'SELECT @ bal FROM acc', 'SELECT @@bal FROM acc', 'SELECT @ @bal FROM acc']) {
            expect(refusal('postgres', text, masked), text).toMatch(/Masked column/);
            expect(refusal('postgres', text, masked, ['other']), `${text} with another parameter`).toMatch(/Masked column/);
        }
    });
    it('postgres: with the name in the request\'s parameters it is a parameter (the binder rewrites it)', () => {
        expect(refusal('postgres', 'SELECT name FROM users WHERE id = @id', masked, ['id'])).toBeUndefined();
        expect(refusal('postgres', 'SELECT name FROM users WHERE name = @bal AND id = @id', masked, ['bal', 'id'])).toBeUndefined();
        expect(refusal('postgres', 'SELECT name FROM users WHERE id IN (@id)', masked, ['id'])).toBeUndefined();
        // the names compare exactly: the binder takes `@ID` for the parameter `ID` only
        expect(refusal('postgres', 'SELECT name FROM users WHERE name = @PIN', masked, ['pin'])).toMatch(/Masked column/);
        // a space makes it an operator again (the binder leaves `@ pin` alone)
        expect(refusal('postgres', 'SELECT name FROM users WHERE x = @ pin', masked, ['pin'])).toMatch(/Masked column/);
    });
    it('postgres: the parameter of a masked name is not a way to read the column', () => {
        // the binder replaces `@bal` by `$1` and sends the value: the column is never read
        expect(refusal('postgres', 'SELECT @bal FROM acc', masked, ['bal'])).toBeUndefined();
    });
    it('the other dialects read `@name` as a variable or parameter (it never names a column)', () => {
        for (const dialect of ['mssql', 'mysql', 'sqlite'] as Dialect[]) {
            expect(refusal(dialect, 'SELECT name FROM users WHERE id = @bal', masked), dialect).toBeUndefined();
            expect(refusal(dialect, 'SELECT name FROM users WHERE id = @@bal', masked), dialect).toBeUndefined();
        }
        // with no dialect every reading judges: the PostgreSQL one reads the column
        expect(refusal(undefined, 'SELECT name FROM users WHERE id = @bal', masked)).toMatch(/Masked column/);
        expect(refusal(undefined, 'SELECT name FROM users WHERE id = @bal', masked, ['bal'])).toBeUndefined();
    });
    it('T-SQL `$IDENTITY`, `$ROWGUID` and `$action` stand for columns under another name: refused', () => {
        for (const text of ['SELECT $IDENTITY FROM users', 'SELECT $ROWGUID FROM users', 'SELECT $action FROM users', 'SELECT id FROM users WHERE $identity = 1']) {
            expect(refusal('mssql', text), text).toBeDefined();
        }
    });
    it('SQLite `?NNN`, `:name`, `$name`, `@name` are bound parameters and read nothing', () => {
        for (const text of ['SELECT name FROM users WHERE id = ?1', 'SELECT name FROM users WHERE id = :bal', 'SELECT name FROM users WHERE id = $bal', 'SELECT name FROM users WHERE id = @bal', 'SELECT name FROM users WHERE id = ?']) {
            expect(refusal('sqlite', text, masked), text).toBeUndefined();
        }
    });
    it('MySQL `@var` and `@@var` read session variables', () => {
        expect(refusal('mysql', 'SELECT @v AS a, @@version AS b', masked)).toBeUndefined();
    });
});

describe('4: words an engine can read as a column are column mentions where it does', () => {
    const rule = (word: string) => ({ allowedObjects: ['t'], maskColumns: [word], dropColumns: undefined });
    for (const dialect of DIALECTS) {
        for (const word of [...COLUMN_WORDS_BY_DIALECT[dialect]]) {
            const w = word.toLowerCase();
            it(`${dialect}: ${w} is a column where the engine reads it as one`, () => {
                expect(refusal(dialect, `SELECT upper(${w}) AS x FROM t`, rule(w)), 'in an expression').toMatch(/Masked column/);
                expect(refusal(dialect, `SELECT id FROM t WHERE ${w} IS NOT NULL`, rule(w)), 'in a filter').toMatch(/Masked column/);
                expect(refusal(dialect, `SELECT ${w} FROM t`, rule(w)), 'plain').toBeUndefined();
            });
        }
    }
    it('the words that are constants in a dialect stay constants there', () => {
        // live facts (see Follow-up 8): PostgreSQL answers its own value for `user`, `current_user`, `true`, `localtime`; MySQL for `true`, `localtime`, `current_user`
        for (const [dialect, word] of [['postgres', 'user'], ['postgres', 'current_user'], ['postgres', 'true'], ['postgres', 'localtime'], ['postgres', 'session_user'], ['mysql', 'true'], ['mysql', 'localtime'], ['mysql', 'current_user'], ['mssql', 'user'], ['mssql', 'current_user'], ['sqlite', 'current_date'], ['postgres', 'null']] as [Dialect, string][]) {
            expect(refusal(dialect, `SELECT upper(${word}) AS x FROM t`, rule(word)), `${dialect} ${word}`).toBeUndefined();
        }
    });
});

describe('5: typed literals and prefixed strings only where the dialect has them', () => {
    const rule = (word: string) => ({ allowedObjects: ['t'], maskColumns: [word], dropColumns: undefined });
    it('where the dialect has no such literal the word is a column with a string alias: a masked one is refused', () => {
        const cases: [Dialect, string][] = [
            ['mssql', 'uuid'], ['mssql', 'date'], ['mssql', 'json'], ['mssql', 'timestamp'], ['mssql', 'interval'],
            ['mysql', 'uuid'], ['mysql', 'json'], ['mysql', 'text'],
            ['sqlite', 'uuid'], ['sqlite', 'date'], ['sqlite', 'json'], ['sqlite', 'timestamp'], ['sqlite', 'interval'],
        ];
        for (const [dialect, word] of cases) expect(refusal(dialect, `SELECT ${word} 'x' FROM t`, rule(word)), `${dialect} ${word}`).toMatch(/Masked column/);
    });
    it('an unmasked word with a string alias is a column mention (accepted)', () => {
        for (const dialect of ['mssql', 'sqlite'] as Dialect[]) expect(refusal(dialect, "SELECT date 'x' FROM t", { allowedObjects: ['t'], maskColumns: ['other'] }), dialect).toBeUndefined();
    });
    it('where the dialect has the literal it is no column', () => {
        const cases: [Dialect, string][] = [
            ['postgres', "SELECT date '2020-01-01' AS d, uuid 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11' AS u, interval '1 day' AS i, json '{}' AS j"],
            ['mysql', "SELECT date '2020-01-01' AS d, time '10:00:00' AS t, timestamp '2020-01-01 10:00:00' AS ts"],
        ];
        for (const [dialect, text] of cases) expect(refusal(dialect, text, { allowedObjects: ['t'], maskColumns: ['date', 'uuid', 'interval', 'json', 'time', 'timestamp'] }), dialect).toBeUndefined();
    });
    it('prefixed strings by dialect', () => {
        const masked = (word: string) => ({ allowedObjects: ['t'], maskColumns: [word], dropColumns: undefined });
        // N'x': SQL Server (upper case), MySQL, PostgreSQL; not SQLite
        expect(refusal('mssql', "SELECT N'x' AS a", masked('N'))).toBeUndefined();
        expect(refusal('mysql', "SELECT N'x' AS a", masked('N'))).toBeUndefined();
        expect(refusal('postgres', "SELECT N'x' AS a", masked('N'))).toBeUndefined();
        expect(refusal('sqlite', "SELECT N'x' FROM t", masked('N'))).toMatch(/Masked column/);
        // lower case n'x' is a column and an alias on SQL Server
        expect(refusal('mssql', "SELECT n'x' FROM t", masked('n'))).toMatch(/Masked column/);
        // X'41': MySQL, PostgreSQL, SQLite; not SQL Server
        for (const dialect of ['mysql', 'postgres', 'sqlite'] as Dialect[]) expect(refusal(dialect, "SELECT X'41' AS a", masked('x')), dialect).toBeUndefined();
        expect(refusal('mssql', "SELECT x'41' FROM t", masked('x'))).toMatch(/Masked column/);
        // B'01': MySQL, PostgreSQL
        for (const dialect of ['mysql', 'postgres'] as Dialect[]) expect(refusal(dialect, "SELECT B'01' AS a", masked('b')), dialect).toBeUndefined();
        for (const dialect of ['mssql', 'sqlite'] as Dialect[]) expect(refusal(dialect, "SELECT B'01' FROM t", masked('b')), dialect).toMatch(/Masked column/);
        // _utf8'x': MySQL only
        expect(refusal('mysql', "SELECT _utf8'x' AS a", masked('_utf8'))).toBeUndefined();
        for (const dialect of ['postgres', 'sqlite', 'mssql'] as Dialect[]) expect(refusal(dialect, "SELECT _utf8'x' FROM t", masked('_utf8')), dialect).toBeDefined();
    });
});

describe('6: an alias or a CTE named like a masked or dropped column is refused', () => {
    const texts = [
        'SELECT 1 FROM users email',
        'SELECT 1 FROM users AS email',
        'SELECT x.id FROM users AS ssn JOIN allowed x ON x.id = ssn.id',
        'WITH email AS (SELECT id FROM allowed) SELECT id FROM email',
        'SELECT id FROM (SELECT id FROM allowed) AS bal',
        'SELECT id FROM (SELECT id FROM allowed) bal',
        'SELECT id AS ssn FROM allowed',
        'SELECT id AS "EMAIL" FROM allowed',
        'SELECT 1 FROM users EMAIL',
    ];
    for (const dialect of DIALECTS) {
        it(`${dialect}: refused, and the message says to rename the alias`, () => {
            for (const text of texts) expect(refusal(dialect, text), text).toMatch(/Masked column .* alias/);
        });
    }
    it('an alias that is no rule is fine; with no masks any alias is fine', () => {
        for (const dialect of DIALECTS) {
            expect(refusal(dialect, 'SELECT u.id FROM users u JOIN allowed a ON a.id = u.id'), dialect).toBeUndefined();
            expect(refusal(dialect, 'WITH n AS (SELECT id FROM allowed) SELECT id FROM n'), dialect).toBeUndefined();
            expect(refusal(dialect, 'SELECT id AS email FROM allowed', objectsOnly()), dialect).toBeUndefined();
        }
    });
    it('the T-SQL method of a masked xml column through an alias', () => {
        expect(refusal('mssql', "SELECT email.value('(/e)[1]','nvarchar(100)') AS v FROM xusers email", { allowedObjects: ['xusers'] })).toBeDefined();
    });
});

describe('Important: PostgreSQL RETURNING old / new on a writable restricted source', () => {
    const writable = (dialect: Dialect) => (text: string) => statementRefusal(options(dialect, { readOnly: false, allowedObjects: ['users'] }), text, { readOnly: false })?.error;
    it('the whole row before or after is refused, a masked column by name is the plain item it always was', () => {
        const pg = writable('postgres');
        for (const text of ["UPDATE users SET name = 'x' RETURNING old", "UPDATE users SET name = 'x' RETURNING new", "UPDATE users SET name = 'x' RETURNING old::text", "UPDATE users SET name = 'x' RETURNING to_jsonb(new)", "DELETE FROM users RETURNING old.*::text", "UPDATE users SET name = 'x' RETURNING row_to_json(old)"]) {
            expect(pg(text), text).toMatch(/whole row|anywhere but as a complete plain item/);
        }
        expect(pg("UPDATE users SET name = 'x' RETURNING old.email")).toBeUndefined();
        expect(pg("UPDATE users SET name = 'x' RETURNING id, name")).toBeUndefined();
        expect(pg("UPDATE users SET name = 'x' RETURNING upper(old.email)")).toMatch(/Masked column/);
    });
});

describe('Minor: bounded recursion, and an internal error refuses', () => {
    it('chains of AT TIME ZONE and INTERVAL are refused at the depth limit, not thrown', () => {
        const at = `SELECT id${" AT TIME ZONE 'UTC'".repeat(5000)} FROM users`;
        const interval = `SELECT ${'INTERVAL '.repeat(6000)}'1' FROM users`;
        for (const dialect of ['postgres', 'mssql'] as Dialect[]) expect(refusal(dialect, at), dialect).toMatch(/levels deep|fully understand/);
        for (const dialect of ['postgres', 'mysql'] as Dialect[]) expect(() => refusal(dialect, interval), dialect).not.toThrow();
        expect(refusal('postgres', interval)).toBeDefined();
        expect(refusal(undefined, at)).toBeDefined();
    });
    it('a throw inside the recogniser refuses with a clear message', () => {
        const tokens = tokenizeSql('SELECT 1', sqlReadingFor('postgres'), true, true);
        const exploding = new Proxy(tokens, {
            get(target, prop, receiver) {
                if (prop === 'length') return 5;
                if (typeof prop === 'string' && /^\d+$/.test(prop)) throw new RangeError('Maximum call stack size exceeded');
                return Reflect.get(target, prop, receiver);
            },
        });
        const result = recognise(exploding as typeof tokens, 'postgres');
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error).toBe(INTERNAL_REFUSAL);
        expect(INTERNAL_REFUSAL).toMatch(/fully understand/);
    });
});

describe('Minor: positional ORDER BY, GROUP BY and DISTINCT ON in every spelling', () => {
    const spellings = ['+2', '(2)', '2 COLLATE NOCASE', '2 COLLATE "C"', '((2))', '+ (2)', '1 + 1', '-2', '2 DESC', '(2) DESC'];
    for (const dialect of DIALECTS) {
        it(`${dialect}: a numeric expression that can point at a masked item is refused`, () => {
            for (const s of spellings) {
                const collation = s.includes('COLLATE') && dialect !== 'sqlite' && dialect !== 'postgres' ? undefined : s;
                if (!collation) continue;
                expect(refusal(dialect, `SELECT id, email FROM users ORDER BY ${s}`), `ORDER BY ${s}`).toBeDefined();
                if (dialect !== 'mssql') expect(refusal(dialect, `SELECT id, email FROM users GROUP BY ${s}`), `GROUP BY ${s}`).toBeDefined();
                expect(refusal(dialect, `SELECT * FROM users ORDER BY ${s}`), `star ORDER BY ${s}`).toBeDefined();
            }
        });
        it(`${dialect}: it is fine when nothing masked can be at that position`, () => {
            expect(refusal(dialect, 'SELECT id, name FROM users ORDER BY +2'), dialect).toBeUndefined();
            expect(refusal(dialect, 'SELECT id, name FROM users ORDER BY 2 DESC'), dialect).toBeUndefined();
            expect(refusal(dialect, 'SELECT id, name FROM users ORDER BY (1)'), dialect).toBeUndefined();
        });
    }
    it('postgres: DISTINCT ON takes positions too', () => {
        expect(refusal('postgres', 'SELECT DISTINCT ON (2) id, email FROM users ORDER BY 2')).toBeDefined();
        expect(refusal('postgres', 'SELECT DISTINCT ON (2) id, name FROM users ORDER BY 2')).toBeUndefined();
        expect(refusal('postgres', 'SELECT DISTINCT ON (name) id, name FROM users ORDER BY name')).toBeUndefined();
    });
    it('the plain integer form is the position it always was', () => {
        expect(refusal('postgres', 'SELECT id, email FROM users ORDER BY 2')).toMatch(/masked column 'email'/);
        expect(refusal('postgres', 'SELECT id, email FROM users ORDER BY 1')).toBeUndefined();
    });
});

describe('Minor: identifiers longer than the engine keeps are refused', () => {
    it('PostgreSQL 63 bytes, MySQL 64 characters, SQL Server 128, SQLite none', () => {
        const name = (n: number): string => 'a'.repeat(n);
        const q = (n: number): string => `SELECT id AS ${name(n)} FROM allowed`;
        expect(refusal('postgres', q(63))).toBeUndefined();
        expect(refusal('postgres', q(64))).toMatch(/longer than the database keeps/);
        expect(refusal('mysql', q(64))).toBeUndefined();
        expect(refusal('mysql', q(65))).toMatch(/longer than/);
        expect(refusal('mssql', q(128))).toBeUndefined();
        expect(refusal('mssql', q(129))).toMatch(/longer than/);
        expect(refusal('sqlite', q(500))).toBeUndefined();
        // with no dialect the strictest reading applies
        expect(refusal(undefined, q(64))).toMatch(/longer than/);
        // a column named at the exact limit works, the same name plus a letter (cut by PostgreSQL) does not
        const col = 'customer_primary_email_address_used_for_billing_notifications_x';
        expect(col.length).toBe(63);
        expect(refusal('postgres', `SELECT ${col} FROM acc`, { maskColumns: [col] })).toBeUndefined();
        expect(refusal('postgres', `SELECT ${col}zz AS x FROM acc`, { maskColumns: [col] })).toMatch(/longer than/);
    });
});

describe('Minor: a wildcard allowedObjects pattern never matches a system catalog', () => {
    const allowed = (dialect: Dialect, parts: [string, boolean][], patterns: string[]) => isSqlNameAllowed(parts.map(([text, quoted]) => ({ text, quoted })), patterns, dialect);
    it('needs an exact entry', () => {
        for (const dialect of DIALECTS) {
            for (const name of [['sys', 'columns'], ['information_schema', 'columns'], ['pg_catalog', 'pg_class'], ['mysql', 'user'], ['performance_schema', 'threads']]) {
                const parts = name.map((n) => [n, false] as [string, boolean]);
                expect(allowed(dialect, parts, ['*']), `${dialect} * ${name}`).toBe(false);
                expect(allowed(dialect, parts, ['c*']), `${dialect} c* ${name}`).toBe(false);
                expect(allowed(dialect, parts, [`${name[0]}.*`]), `${dialect} ${name[0]}.* ${name}`).toBe(false);
                expect(allowed(dialect, parts, [`${name[0]}.${name[1]}`]), `${dialect} exact ${name}`).toBe(true);
            }
        }
        expect(allowed('postgres', [['pg_class', false]], ['*'])).toBe(false);
        expect(allowed('postgres', [['pg_class', false]], ['pg_class'])).toBe(true);
        expect(allowed('sqlite', [['sqlite_master', false]], ['sqlite_*'])).toBe(false);
        expect(allowed('sqlite', [['sqlite_master', false]], ['sqlite_master'])).toBe(true);
        expect(allowed('mssql', [['sysobjects', false]], ['*'])).toBe(false);
        expect(allowed('mssql', [['dbo', false], ['sys', false], ['x', false]], ['*'])).toBe(false);
    });
    it('the other tables are matched by a wildcard as before', () => {
        expect(allowed('postgres', [['orders', false]], ['*'])).toBe(true);
        expect(allowed('postgres', [['public', false], ['orders', false]], ['public.*'])).toBe(true);
        expect(allowed('mysql', [['shop', false], ['systems', false]], ['shop.*'])).toBe(true);
        expect(refusal('postgres', 'SELECT * FROM information_schema.columns', { allowedObjects: ['*'] })).toMatch(/not available on this source/);
        expect(refusal('postgres', 'SELECT * FROM information_schema.columns', { allowedObjects: ['information_schema.columns'] })).toBeUndefined();
    });
});

describe('Minor: a quoted type name in a cast is read like the unquoted one', () => {
    it('`::"regclass"` and CAST(... AS "regclass") are refused like `::regclass`', () => {
        for (const text of ["SELECT 'users'::regclass AS r", "SELECT 'users'::\"regclass\" AS r", "SELECT CAST('users' AS \"regclass\") AS r", "SELECT CAST('users' AS regclass) AS r", "SELECT 'users'::pg_catalog.\"regclass\" AS r", "SELECT 'users'::\"pg_catalog\".regclass AS r"]) {
            expect(refusal('postgres', text), text).toMatch(/resolves an object by name/);
        }
        expect(refusal('postgres', "SELECT 'users'::text AS r, 'x'::\"text\" AS t")).toBeUndefined();
    });
});

describe('Minor: name-revealing functions are on the deny-list', () => {
    it('IDENT_CURRENT and its siblings', () => {
        for (const text of ["SELECT IDENT_CURRENT('secret')", "SELECT ident_seed('secret')", "SELECT SCHEMA_NAME(1)", "SELECT FILE_NAME(1)", "SELECT DATABASEPROPERTYEX('x', 'Collation')"]) {
            expect(refusal('mssql', text), text).toBeDefined();
        }
        expect(refusal('postgres', "SELECT current_setting('data_directory')")).toBeDefined();
    });
});

describe('forms the grammar models since Follow-up 8 (each safe and small)', () => {
    it('MySQL FROM DUAL', () => {
        expect(refusal('mysql', 'SELECT 1 AS one FROM DUAL')).toBeUndefined();
        expect(refusal('mysql', 'SELECT 1 AS one FROM DUAL WHERE 1 = 1')).toBeUndefined();
        expect(refusal('mysql', 'SELECT 1 FROM dual, secret')).toMatch(/not available on this source/);
        // not a table on the other engines: an object that must be allowed
        expect(refusal('postgres', 'SELECT 1 FROM DUAL')).toMatch(/not available on this source/);
    });
    it('FOR SHARE (PostgreSQL, MySQL) and LOCK IN SHARE MODE (MySQL) follow; FOR UPDATE and FOR JSON do not', () => {
        const writable = (dialect: Dialect, text: string) => statementRefusal(options(dialect, { readOnly: false }), text, { readOnly: false })?.error;
        expect(writable('postgres', 'SELECT id FROM users FOR SHARE')).toBeUndefined();
        expect(writable('postgres', 'SELECT id FROM users u FOR SHARE OF u NOWAIT')).toBeUndefined();
        expect(writable('mysql', 'SELECT id FROM users FOR SHARE')).toBeUndefined();
        expect(writable('mysql', 'SELECT id FROM users LOCK IN SHARE MODE')).toBeUndefined();
        expect(writable('mysql', 'SELECT id FROM users FOR SHARE SKIP LOCKED')).toBeUndefined();
        expect(writable('postgres', 'SELECT id FROM users FOR UPDATE')).toMatch(/FOR UPDATE/);
        expect(writable('mysql', 'SELECT id FROM users FOR UPDATE')).toMatch(/FOR UPDATE/);
        expect(writable('mssql', 'SELECT id FROM users FOR JSON PATH')).toMatch(/FOR JSON/);
        expect(writable('sqlite', 'SELECT id FROM users FOR SHARE')).toBeDefined();
        // a read-only source keeps its classification of a locking read
        expect(refusal('postgres', 'SELECT id FROM users FOR SHARE')).toBeUndefined(); // the read-only transaction of PostgreSQL refuses a lock itself
        expect(refusal('mysql', 'SELECT id FROM users LOCK IN SHARE MODE')).toMatch(/Read-only|read-only|lock/i);
    });
    it('T-SQL join hints and OPTION (...) with a fixed list of query hints', () => {
        for (const text of [
            'SELECT a.id FROM allowed a INNER HASH JOIN users u ON u.id = a.id',
            'SELECT a.id FROM allowed a LEFT OUTER LOOP JOIN users u ON u.id = a.id',
            'SELECT a.id FROM allowed a FULL MERGE JOIN users u ON u.id = a.id',
            'SELECT id FROM users OPTION (RECOMPILE)',
            'SELECT id FROM users ORDER BY id OPTION (MAXDOP 1, FAST 10)',
            'SELECT id FROM users OPTION (HASH JOIN, FORCE ORDER, OPTIMIZE FOR UNKNOWN)',
            'WITH c AS (SELECT id FROM users) SELECT id FROM c OPTION (MAXRECURSION 5)',
        ]) {
            expect(refusal('mssql', text), text).toBeUndefined();
        }
        for (const text of [
            'SELECT a.id FROM allowed a INNER REMOTE JOIN users u ON u.id = a.id',
            'SELECT a.id FROM allowed a HASH JOIN users u ON u.id = a.id',
            "SELECT id FROM users OPTION (QUERYTRACEON 3604)",
            "SELECT id FROM users OPTION (USE HINT ('DISABLE_OPTIMIZER_ROWGOAL'))",
            'SELECT id FROM users OPTION (RECOMPILE, MAXDOP)',
            'SELECT id FROM (SELECT id FROM users OPTION (RECOMPILE)) x',
            'SELECT id FROM users FOR JSON PATH',
            'SELECT * FROM OPENROWSET(x)',
            'SELECT * FROM generate_series(1, 2)',
        ]) {
            expect(refusal('mssql', text), text).toBeDefined();
        }
    });
});

describe('the depth limit is structural: every recursive production goes through the one counter', () => {
    const shapes: Record<string, { dialects: Dialect[]; build: (n: number) => string }> = {
        parentheses: { dialects: DIALECTS, build: (n) => `SELECT ${'('.repeat(n)}1${')'.repeat(n)} FROM users` },
        subqueries: { dialects: DIALECTS, build: (n) => `SELECT ${'(SELECT '.repeat(n)}1${')'.repeat(n)} FROM users` },
        case: { dialects: DIALECTS, build: (n) => `SELECT ${'CASE WHEN '.repeat(n)}1${' THEN 1 END'.repeat(n)} FROM users` },
        'call arguments': { dialects: DIALECTS, build: (n) => `SELECT ${'abs('.repeat(n)}1${')'.repeat(n)} FROM users` },
        exists: { dialects: DIALECTS, build: (n) => `SELECT 1 WHERE ${'EXISTS (SELECT 1 WHERE '.repeat(n)}1=1${')'.repeat(n)}` },
        'in lists': { dialects: DIALECTS, build: (n) => `SELECT 1 WHERE ${'1 IN ('.repeat(n)}1${')'.repeat(n)}` },
        between: { dialects: DIALECTS, build: (n) => `SELECT 1 WHERE 1 ${'BETWEEN 1 '.repeat(n)}AND 2${' AND 2'.repeat(n - 1)}` },
        'at time zone': { dialects: ['postgres', 'mssql'], build: (n) => `SELECT id${" AT TIME ZONE 'UTC'".repeat(n)} FROM users` },
        interval: { dialects: ['mysql'], build: (n) => `SELECT ${'INTERVAL '.repeat(n)}'1' FROM users` },
        array: { dialects: ['postgres'], build: (n) => `SELECT ${'ARRAY['.repeat(n)}1${']'.repeat(n)}` },
        subscripts: { dialects: ['postgres'], build: (n) => `SELECT ${'x['.repeat(n)}1${']'.repeat(n)} FROM users` },
        'derived tables': { dialects: DIALECTS, build: (n) => `SELECT 1 FROM ${'(SELECT 1 FROM '.repeat(n)}users${') x'.repeat(n)}` },
        'parenthesised joins': { dialects: DIALECTS, build: (n) => `SELECT 1 FROM ${'('.repeat(n)}users${')'.repeat(n)}` },
    };
    for (const [name, shape] of Object.entries(shapes)) {
        for (const dialect of shape.dialects) {
            for (const n of [65, 5000]) {
                it(`${name} ${n} deep (${dialect}) is refused with the nesting message`, () => {
                    let error: string | undefined;
                    expect(() => (error = refusal(dialect, shape.build(n)))).not.toThrow();
                    expect(error, name).toBeDefined();
                    expect(error).toMatch(/levels deep|nesting of at most 64|longer than/);
                    if (name !== 'parenthesised joins' && n === 65 && name !== 'case' && name !== 'exists') expect(error).toMatch(/more than 64 levels deep|nesting of at most 64/);
                });
            }
        }
    }
    it('a prefix operator run is a loop, not recursion', () => {
        expect(() => refusal('postgres', `SELECT ${'- '.repeat(5000)}1 FROM users`)).not.toThrow();
    });
    it('iterates the productions: each is a method that calls enter(), and nothing else recurses without one', async () => {
        const { readFileSync } = await import('fs');
        const { join } = await import('path');
        const { RECURSIVE_PRODUCTIONS } = await import('../../plugins/data-explorer/policy/sql-grammar');
        const source = readFileSync(join(__dirname, '../../plugins/data-explorer/policy/sql-grammar.ts'), 'utf8');
        for (const method of RECURSIVE_PRODUCTIONS) {
            const at = source.search(new RegExp(`\\n    private ${method}\\(`));
            expect(at, method).toBeGreaterThan(0);
            const next = source.slice(at + 10).search(/\n    (private |\/\*\*)/);
            const body = source.slice(at, at + 10 + (next < 0 ? source.length : next));
            expect(body, `${method} counts its depth`).toMatch(/this\.enter\(\)/);
        }
        // every enter() of the file sits in a listed production or in one of the named sub-steps below
        const allowed = new Set([...RECURSIVE_PRODUCTIONS, 'select', 'orderOrGroupList', 'tablePrimary']);
        let method = '';
        for (const line of source.split('\n')) {
            const m = /^    (?:private |public )?(?:async )?(\w+)\(/.exec(line);
            if (m) method = m[1];
            if (line.includes('this.enter()') && !/^\s*(\*|\/\/)/.test(line)) expect(allowed.has(method), `enter() in ${method}`).toBe(true);
        }
        // a call that re-enters expression parsing from outside the listed productions would need its own counter: exprCore is the one entry
        expect(source.match(/this\.exprCore\(/g)!.length).toBeGreaterThan(0);
    });
});
