/**
 * Follow-up 7: the recogniser of restricted SQL sources (`policy/sql-grammar.ts`, judged by `policy/sql-restricted.ts`). On a source with
 * `allowedObjects`, or with masks or drops in `strict` masking, a text is accepted only when ALL of it is read by a small positive grammar.
 * The accepted and refused texts per dialect are the shared `policyRegressions` vectors (names start with `G`, `W`, `S`, `F`, `E`, `M`, `P`);
 * this file pins what a vector cannot: the facts the parser keeps, the messages, the nesting limit, the name matching and the linearity.
 */
import { describe, expect, it } from 'vitest';
import { DataExplorerLanguage, DataExplorerProviderOptions } from '@qodalis/cli-server-abstractions';
import { describeTiming, expectLinear } from './data-explorer-timing';
import {
    MAX_DEPTH,
    isSqlNameAllowed,
    maskedColumnError,
    maskedResultError,
    objectsError,
    recognise,
    sqlReadingFor,
    tokenizeSql,
} from '../../plugins/data-explorer/data-explorer-policy';
import { statementRefusal } from '../../plugins/data-explorer/data-explorer-policy-ops';

type Dialect = 'postgres' | 'mssql' | 'mysql' | 'sqlite';
const options = (dialect: Dialect | undefined, extra: Partial<DataExplorerProviderOptions> = {}): DataExplorerProviderOptions =>
    ({ name: 't', language: DataExplorerLanguage.Sql, dialect, allowedObjects: ['users', 'allowed'], maskColumns: ['email'], dropColumns: ['ssn'], ...extra }) as DataExplorerProviderOptions;
const refusal = (dialect: Dialect | undefined, text: string, extra: Partial<DataExplorerProviderOptions> = {}): string | undefined =>
    statementRefusal(options(dialect, extra), text, { readOnly: true })?.error;

const parse = (dialect: Dialect, text: string) => recognise(tokenizeSql(text, sqlReadingFor(dialect), true, true), dialect);

describe('the recogniser keeps the facts of a text', () => {
    it('collects every object, at every depth, in every clause', () => {
        const r = parse('postgres', 'SELECT (SELECT 1 FROM a) FROM b JOIN c ON c.x IN (SELECT 1 FROM d) WHERE EXISTS (SELECT 1 FROM e) ORDER BY (SELECT 1 FROM f) LIMIT (SELECT 1 FROM g)');
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.objects.map((o) => o.parts.map((p) => p.text).join('.'))).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    });

    it('keeps the quoting of each part and never lists a CTE', () => {
        const r = parse('postgres', 'WITH c AS (SELECT 1 AS x) SELECT * FROM c, "Public"."Users" u, s.t');
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.objects.map((o) => o.parts)).toEqual([[{ text: 'Public', quoted: true }, { text: 'Users', quoted: true }], [{ text: 's', quoted: false }, { text: 't', quoted: false }]]);
    });

    it('marks a plain item of the outermost select and nothing else', () => {
        const r = parse('postgres', 'SELECT email, upper(email), email AS e FROM users WHERE email = 1');
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.mentions.filter((m) => m.name === 'email').map((m) => m.plain)).toEqual([true, false, false, false]);
    });

    it('a set operation takes the plain mark away', () => {
        const r = parse('postgres', 'SELECT email FROM users UNION SELECT email FROM users');
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.mentions.every((m) => !m.plain)).toBe(true);
    });

    it('reads the positional references of the outermost select', () => {
        const r = parse('postgres', 'SELECT id, email FROM users ORDER BY 2 DESC, 1');
        expect(r.ok).toBe(true);
        if (r.ok) expect(r.positionals.map((p) => [p.kind, p.n, p.select?.items.length])).toEqual([['ORDER BY', 2, 2], ['ORDER BY', 1, 2]]);
    });

    it('is no judge of the rules: the same facts come out whatever the source masks', () => {
        const a = parse('mssql', 'SELECT [email] FROM users');
        expect(a.ok && a.mentions.map((m) => [m.name, m.plain])).toEqual([['email', true]]);
    });
});

describe('a text the grammar cannot follow is refused with the construct and the accepted form', () => {
    it('names the construct and its position', () => {
        const message = refusal('postgres', 'SELECT * FROM generate_series(1, 3) g');
        expect(message).toContain('cannot follow `generate_series`');
        expect(message).toContain('at position 15');
        expect(message).toContain('expected a table name');
    });

    it('names the second statement', () => {
        expect(refusal('mssql', 'SELECT 1 FROM users SELECT 2 FROM users')).toMatch(/cannot follow `SELECT` at position 21 after the end of the statement/);
    });

    it('says what to change for a masked column', () => {
        expect(refusal('postgres', "SELECT id FROM users WHERE email = 'a'")).toMatch(/Masked column 'email' can only be selected by its own name: it is in WHERE\. Select it as a plain item of the outermost SELECT list, without an alias/);
        expect(refusal('postgres', 'SELECT email AS e FROM users')).toMatch(/inside an expression or with an alias/);
        expect(refusal('mssql', "SELECT email.value('x') FROM users")).toMatch(/used as a name before a dot/);
    });

    it('says why a whole row is refused and where `*` is read', () => {
        expect(refusal('postgres', 'SELECT u.*::text FROM users u')).toMatch(/`u\.\*` anywhere but as a complete plain item of the outermost select list/);
        expect(refusal('postgres', 'SELECT u FROM users u')).toMatch(/'u' is a whole row/);
    });

    it('names the hidden object and, on a case-sensitive dialect, how names match', () => {
        expect(refusal('postgres', 'SELECT 1 FROM "Users"')).toMatch(/'Users' is not available on this source \(names match as the database reads them: an unquoted name is folded to lower case, a quoted one is exact\)/);
        expect(refusal('mysql', 'SELECT 1 FROM Users')).toMatch(/'Users' is not available on this source \(names match as the database reads them: case matters\)/);
        expect(refusal('mssql', 'SELECT 1 FROM secret')).toBe("'secret' is not available on this source");
    });

    it('says which statements are read', () => {
        expect(refusal('mysql', 'SHOW TABLES')).toMatch(/cannot follow a SHOW statement at position 1 \(expected SELECT, WITH, VALUES, INSERT, UPDATE or DELETE/);
        expect(statementRefusal(options('mysql'), 'CREATE VIEW v AS SELECT 1', { readOnly: false })?.error).toMatch(/cannot follow a query \(SELECT\) inside a CREATE statement/);
    });

    it('JSON operators on a masked source say why', () => {
        expect(refusal('postgres', "SELECT meta->>'email' FROM allowed")).toMatch(/the JSON operator or function ->>/);
        expect(refusal('postgres', "SELECT meta->>'k' FROM allowed", { maskColumns: undefined, dropColumns: undefined })).toBeUndefined();
    });
});

describe('what a source without masks or without allowed objects is not asked', () => {
    it('a source with only allowedObjects reads NATURAL JOIN, JSON operators and a positional sort', () => {
        const only = { maskColumns: undefined, dropColumns: undefined };
        expect(refusal('postgres', 'SELECT * FROM users NATURAL JOIN allowed', only)).toBeUndefined();
        expect(refusal('postgres', "SELECT meta->>'k' FROM users ORDER BY 1", only)).toBeUndefined();
        expect(refusal('postgres', 'SELECT u.*::text FROM users u', only)).toBeUndefined();
    });

    it('a source with only masks reads any table', () => {
        expect(refusal('postgres', 'SELECT id FROM anything', { allowedObjects: undefined })).toBeUndefined();
        expect(refusal('postgres', 'SELECT id FROM anything WHERE email = 1', { allowedObjects: undefined })).toMatch(/Masked column 'email'/);
    });

    it('a source without either option runs no check of this kind', () => {
        expect(statementRefusal({ name: 't', language: DataExplorerLanguage.Sql, dialect: 'postgres' } as DataExplorerProviderOptions, 'SELECT * FROM generate_series(1, 3) g; SELECT 2', { readOnly: false })).toBeUndefined();
    });

    it('masking `results` and `off` never refuse text because of a mask', () => {
        expect(refusal('postgres', "SELECT upper(email) FROM users WHERE email = 'a'", { masking: 'results' })).toBeUndefined();
        expect(refusal('postgres', "SELECT upper(email) FROM users WHERE email = 'a'", { masking: 'off' })).toBeUndefined();
        expect(refusal('postgres', 'SELECT 1 FROM secret', { masking: 'results' })).toMatch(/not available/);
    });
});

describe('the result check follows the plain mentions', () => {
    it('a plain mention is a reference the result must carry under that name', () => {
        expect(maskedResultError(options('postgres'), 'SELECT email FROM users', ['email'])).toBeUndefined();
        expect(maskedResultError(options('postgres'), 'SELECT email FROM users', ['x'])).toMatch(/Masked column 'email'/);
        // The name SQL Server answers has spaces at its end: the same name
        expect(maskedResultError(options('mssql'), 'SELECT "email " FROM users', ['email '])).toBeUndefined();
    });
});

describe('nesting is bounded', () => {
    it(`reads ${MAX_DEPTH - 34} nested parentheses, refuses deeper ones without overflowing the stack`, () => {
        const nest = (n: number): string => `SELECT ${'('.repeat(n)}1${')'.repeat(n)} FROM allowed`;
        expect(refusal('postgres', nest(30))).toBeUndefined();
        expect(refusal('postgres', nest(70))).toMatch(new RegExp(`more than ${MAX_DEPTH} levels deep`));
        expect(refusal('postgres', nest(40_000))).toMatch(/levels deep/);
        expect(refusal('mssql', `SELECT * FROM ${'('.repeat(40_000)}allowed`)).toMatch(/levels deep|nesting of at most/);
    });

    it('a long unary or cast chain is a loop, not a recursion', () => {
        expect(refusal('postgres', `SELECT ${'- '.repeat(20_000)}1 FROM allowed`)).toBeUndefined();
        expect(refusal('postgres', `SELECT id${'::int'.repeat(10_000)} FROM allowed`)).toBeUndefined();
    });
});

describe('names match as the engine resolves them', () => {
    const q = (text: string) => ({ text, quoted: true });
    const u = (text: string) => ({ text, quoted: false });
    it('PostgreSQL folds an unquoted name and compares a quoted one exactly', () => {
        expect(isSqlNameAllowed([u('USERS')], ['users'], 'postgres')).toBe(true);
        expect(isSqlNameAllowed([q('users')], ['users'], 'postgres')).toBe(true);
        expect(isSqlNameAllowed([q('Users')], ['users'], 'postgres')).toBe(false);
    });
    it('MySQL compares exactly', () => {
        expect(isSqlNameAllowed([u('Users')], ['users'], 'mysql')).toBe(false);
        expect(isSqlNameAllowed([u('users')], ['users'], 'mysql')).toBe(true);
    });
    it('SQL Server and SQLite ignore ASCII case, SQL Server also the spaces at the end', () => {
        expect(isSqlNameAllowed([u('USERS')], ['users'], 'mssql')).toBe(true);
        expect(isSqlNameAllowed([q('users  ')], ['users'], 'mssql')).toBe(true);
        expect(isSqlNameAllowed([q('users  ')], ['users'], 'sqlite')).toBe(false);
        expect(isSqlNameAllowed([u('USERS')], ['users'], 'sqlite')).toBe(true);
    });
    it('`*` stays inside a part', () => {
        expect(isSqlNameAllowed([u('sales'), u('orders')], ['sales.*'], 'postgres')).toBe(true);
        expect(isSqlNameAllowed([u('sales'), u('dbo'), u('secret')], ['sales.*'], 'mssql')).toBe(false);
        expect(isSqlNameAllowed([u('a'), u('b')], ['*'], 'postgres')).toBe(true);
        expect(isSqlNameAllowed([u('ord_1')], ['ord_*'], 'postgres')).toBe(true);
    });
    it('a bare pattern matches the last part, a dotted one the whole name', () => {
        expect(isSqlNameAllowed([u('db'), u('dbo'), u('users')], ['users'], 'mssql')).toBe(true);
        expect(isSqlNameAllowed([u('users')], ['dbo.users'], 'mssql')).toBe(false);
        expect(isSqlNameAllowed([u('dbo'), u('users')], ['dbo.users'], 'mssql')).toBe(true);
        expect(isSqlNameAllowed([u('db'), u('dbo'), u('users')], ['dbo.users'], 'mssql')).toBe(false);
    });
});

describe('a source without a dialect must pass every reading', () => {
    it('T-SQL only and PostgreSQL only forms are each refused', () => {
        expect(refusal(undefined, 'SELECT TOP 5 id FROM allowed')).toBeDefined();
        expect(refusal(undefined, 'SELECT id FROM allowed LIMIT 5')).toBeDefined();
        expect(refusal(undefined, 'SELECT id FROM allowed')).toBeUndefined();
    });
});

describeTiming('the checks are linear in the length of the text', () => {
    const N = 100_000;
    const shapes: [string, string, string, string][] = [
        ['wide select list', 'SELECT id', ', id + 1 AS x', ' FROM allowed'],
        ['AND chain', 'SELECT id FROM allowed WHERE id = 1', ' AND id = 1', ''],
        ['FROM list', 'SELECT 1 FROM allowed a0', ', allowed a', ''],
        ['JOIN chain', 'SELECT 1 FROM allowed a0', ' JOIN allowed a ON a.id = a0.id', ''],
        ['UNION chain', 'SELECT id FROM allowed', ' UNION ALL SELECT id FROM allowed', ''],
        ['IN list', 'SELECT id FROM allowed WHERE id IN (1', ', 2', ')'],
        ['CASE whens', 'SELECT CASE', ' WHEN id = 1 THEN 1', ' END FROM allowed'],
        ['CTE chain', 'WITH c0 AS (SELECT 1 AS x)', ', c AS (SELECT x FROM c0)', ' SELECT * FROM c0'],
        ['plain masked items', 'SELECT email', ', email', ' FROM users'],
    ];
    for (const [label, head, unit, tail] of shapes) {
        it(label, () => {
            expectLinear(label, (n) => {
                const text = head + unit.repeat(Math.max(1, Math.floor((n - head.length - tail.length) / unit.length))) + tail;
                return () => {
                    for (const d of ['mssql', 'postgres', 'mysql', 'sqlite', undefined] as (Dialect | undefined)[]) {
                        objectsError(options(d), text);
                        maskedColumnError(options(d), text);
                    }
                };
            }, N);
        });
    }
});
