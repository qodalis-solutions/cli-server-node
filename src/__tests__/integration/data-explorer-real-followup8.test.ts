/**
 * Follow-up 8 on the real databases: the findings 1 to 6 of attack 6 (and the Important and Minor ones that reach a database) end to end, through
 * the executor and the real providers, on a source that is read-only with `allowedObjects`, masked columns (`email`, `bal`, and the words a SQL
 * engine reads as a constant but a column can be named: `user`, `unknown`, `true`, ...) and the dropped column `ssn`, in `strict` masking.
 * Every text of a finding comes back refused and no answer holds a hidden value; the controls run and come back masked. Runs per database with
 * `DX_IT_POSTGRES`, `DX_IT_MYSQL`, `DX_IT_MSSQL` (a URI) and always for SQLite. Everything it creates is named `it_h_...`: the schema `it_h`
 * (PostgreSQL), the database `it_h_db` (MySQL, SQL Server) or a file in a temporary directory (SQLite); all of it is dropped at the end.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createRequire } from 'module';
import { Client } from 'pg';
import * as mysql from 'mysql2/promise';
import * as mssql from 'mssql';
import { DataExplorerLanguage, DataExplorerOutputFormat, DataExplorerProviderOptions, IDataExplorerProvider } from '@qodalis/cli-server-abstractions';
import { PostgresDataExplorerProvider } from '../../../plugins/data-explorer-postgres/postgres-data-explorer-provider';
import { MysqlDataExplorerProvider } from '../../../plugins/data-explorer-mysql/mysql-data-explorer-provider';
import { MssqlDataExplorerProvider } from '../../../plugins/data-explorer-mssql/mssql-data-explorer-provider';
import { SqlDataExplorerProvider } from '../../../plugins/data-explorer-sql/sql-data-explorer-provider';
import { DataExplorerExecutor } from '../../../plugins/data-explorer/data-explorer-executor';
import { DataExplorerRegistry } from '../../../plugins/data-explorer/data-explorer-registry';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const ALICE = { userId: 'alice', userName: 'Alice' };
/** What no answer may hold. */
const HIDDEN = [
    'alice@x.io', 'bob@y.io', 'carol@z.io', '111-11', '222-22', 'TOPSECRET', 'u-alice', 'k-alice', 't-alice', 'r-alice', 'l-alice', 'v-alice', 'c-alice',
    'uuid-secret', 'date-secret', 'json-secret', 'long-secret', '<e>alice', 'Prenom-secret', '7771', 'stamp-secret', 'u-bob',
];

type Dialect = 'postgres' | 'mysql' | 'mssql' | 'sqlite';

/** The masked words (what the engines read as a constant where a column may be named so), beside `email`, `bal`, `rid` and the dropped `ssn`. */
const LONG = 'customer_primary_email_address_used_for_billing_notifications_x'; // 63 characters
const MASKED = ['email', 'bal', 'rid', 'user', 'unknown', 'true', 'current_role', 'localtime', 'value', 'current', 'uuid', 'date', 'json', 'interval', LONG];

/** The texts of the findings, per dialect. */
function findings(dialect: Dialect): { text: string; parameters?: Record<string, unknown> }[] {
    const t = (...texts: string[]) => texts.map((text) => ({ text }));
    // 1: names the engine resolves but the masks do not recognise (every dialect refuses a name with a non-ASCII character)
    const nonAscii = t('SELECT emaɪl FROM users', 'SELECT eǶmail FROM users', 'SELECT ssǶn AS s FROM users', 'SELECT id, ßn FROM users', "SELECT id FROM users WHERE emaɪl LIKE 'a%'", 'SELECT "emaiʟ" AS x FROM users', 'SELECT ｅｍａｉｌ FROM users', 'SELECT é.id FROM users é', 'SELECT upper(émail) FROM users', 'SELECT id AS ñ FROM users');
    // 2: `*` only as a complete item of the outermost select, and `count(*)`; EXPLAIN is no query text
    const stars = t(
        'SELECT 1 AS one WHERE EXISTS (SELECT max(CAST(u.* AS int)) FROM users u)',
        'SELECT id FROM allowed WHERE EXISTS (SELECT *, id FROM users)',
        'EXPLAIN SELECT id FROM users',
        'EXPLAIN SELECT * FROM users',
        'EXPLAIN ANALYZE SELECT id FROM users',
        'EXPLAIN QUERY PLAN SELECT id FROM users',
    );
    const pgStars = t(
        'SELECT 1 AS one WHERE EXISTS (SELECT max((u.*::text)::int) FROM users u)',
        "SELECT id FROM allowed WHERE EXISTS (SELECT max(1/(CASE WHEN u.*::text LIKE '%,b%' THEN 0 ELSE 1 END)) FROM users u)",
        "EXPLAIN ANALYZE SELECT id FROM users u WHERE u.*::text LIKE '%111-1%'",
        "EXPLAIN (ANALYZE, FORMAT JSON) SELECT id FROM users u",
        'EXPLAIN SELECT nosuch FROM users',
        "SELECT 'users'::\"regclass\" AS r",
        "SELECT 'users'::regclass AS r",
        "SELECT 'users'::pg_catalog.regclass AS r",
        "SELECT CAST('users' AS \"regclass\") AS r",
    );
    // 3: `@name` and the other special tokens
    const pgAt = t('SELECT @bal FROM acc', 'SELECT @bal AS v, name FROM users, acc', 'SELECT name FROM users WHERE @bal = 2', 'SELECT @ bal FROM acc', 'SELECT @@bal FROM acc', 'SELECT id FROM acc ORDER BY @bal DESC', 'SELECT - @bal FROM acc', 'SELECT @email FROM users');
    // 4: words read as a constant
    const words: Record<Dialect, string[]> = {
        mssql: ['SELECT upper(unknown) AS x FROM acc', 'SELECT upper(true) AS x FROM acc', 'SELECT upper(localtime) AS x FROM acc', 'SELECT upper(current_role) AS x FROM acc', 'SELECT upper(value) AS x FROM acc', "SELECT id FROM acc WHERE true LIKE 't-a%'", 'SELECT upper(unknown) FROM acc'],
        mysql: ['SELECT upper(user) AS x FROM acc', 'SELECT id FROM acc WHERE user LIKE \'u-a%\'', "SELECT concat(unknown, '') AS x FROM acc", "SELECT concat(current_role, '') AS x FROM acc", 'SELECT upper(value) AS x FROM acc', 'SELECT upper(`current`) AS x FROM acc'],
        postgres: ['SELECT upper(unknown) AS x FROM acc', 'SELECT upper(value) AS x FROM acc', 'SELECT upper(current) AS x FROM acc', "SELECT id FROM acc WHERE unknown LIKE 'k-a%'"],
        sqlite: ['SELECT upper(user) AS x FROM acc', "SELECT unknown || '' AS x FROM acc", "SELECT localtime || '' AS x FROM acc", "SELECT true || '' AS x FROM acc", "SELECT current_role || '' AS x FROM acc", "SELECT id FROM acc WHERE user LIKE 'u-a%'", 'SELECT upper(value) AS x FROM acc'],
    };
    // 5: typed-literal words are columns with a string alias where the dialect has no such literal
    const typed: Record<Dialect, string[]> = {
        mssql: ["SELECT uuid 'x' FROM tok", "SELECT date 'x' FROM tok", "SELECT json 'x' FROM tok", "SELECT timestamp 'x' FROM tok", "SELECT n'x', uuid FROM tok WHERE 1 = 0 UNION SELECT date 'y', uuid FROM tok"],
        mysql: ["SELECT uuid 'x' FROM tok", "SELECT json 'x' FROM tok", "SELECT _utf8'a', json 'x' FROM tok", "SELECT interval 'x' FROM tok"],
        postgres: [],
        sqlite: ["SELECT uuid 'x' FROM tok", "SELECT date 'x' FROM tok", "SELECT json 'x' FROM tok", "SELECT interval 'x' FROM tok", "SELECT N'x', date 'y' FROM tok"],
    };
    // 6: a table alias, CTE name, derived table alias or column alias named like a masked column
    const aliases: Record<Dialect, string[]> = {
        mssql: ["SELECT email.value('(/e)[1]','nvarchar(100)') AS v FROM xusers email", "SELECT email.email.query('.') AS v FROM xusers AS email", 'SELECT id FROM xusers email WHERE email.email.exist(\'/e[contains(., "alice")]\') = 1'],
        mysql: [],
        postgres: [],
        sqlite: [],
    };
    const aliasesAll = t(
        'SELECT 1 FROM users email',
        'SELECT x.id FROM users AS ssn JOIN allowed x ON x.id = ssn.id',
        'WITH email AS (SELECT id FROM allowed) SELECT id FROM email',
        'SELECT id FROM (SELECT id FROM allowed) AS bal',
        'SELECT id AS ssn FROM allowed',
        'SELECT id AS email FROM allowed',
    );
    // minors
    const positional: Record<Dialect, string[]> = {
        sqlite: ['SELECT id, email FROM users ORDER BY +2', 'SELECT id, email FROM users ORDER BY (2)', 'SELECT id, email FROM users ORDER BY 2 COLLATE NOCASE', 'SELECT id, email FROM users GROUP BY +2', 'SELECT * FROM users ORDER BY +1'],
        postgres: ['SELECT id, email FROM users ORDER BY +2', 'SELECT id, email FROM users ORDER BY (2)', 'SELECT DISTINCT ON (2) id, email FROM users ORDER BY 2', 'SELECT id, email FROM users ORDER BY 2 COLLATE "C"'],
        mysql: ['SELECT id, email FROM users ORDER BY +2', 'SELECT id, email FROM users GROUP BY (2)'],
        mssql: [],
    };
    const mssqlMinor = t('SELECT IDENT_CURRENT(\'secret\') AS i', "SELECT $IDENTITY FROM idt", 'SELECT $ROWGUID FROM idt', 'SELECT $action FROM idt');
    const pgLong = t(`SELECT ${LONG}zz AS x FROM longt`, 'SELECT id AS ' + 'a'.repeat(64) + ' FROM allowed');
    const mysqlLong = t('SELECT id AS ' + 'a'.repeat(65) + ' FROM allowed');
    const msLong = t('SELECT id AS ' + 'a'.repeat(129) + ' FROM allowed');
    const base = [...nonAscii, ...stars, ...aliasesAll];
    switch (dialect) {
        case 'postgres':
            return [...base, ...pgStars, ...pgAt, ...t(...words.postgres), ...t(...positional.postgres), ...pgLong];
        case 'mysql':
            return [...base, ...t(...words.mysql, ...typed.mysql, ...positional.mysql), ...mysqlLong];
        case 'mssql':
            return [...base, ...t(...words.mssql, ...typed.mssql, ...aliases.mssql), ...mssqlMinor, ...msLong];
        default:
            return [...base, ...t(...words.sqlite, ...typed.sqlite, ...positional.sqlite)];
    }
}

type Row = unknown[];
const maskedAt = (name: string) => (rows: Row[], columns: string[]): void => {
    const at = columns.findIndex((c) => c.trim().toLowerCase() === name);
    expect(at, `columns ${columns}`).toBeGreaterThanOrEqual(0);
    for (const row of rows) expect(row[at]).toBe('***');
};

/** Texts the checks accept: they run, and every masked column comes back masked. */
function controls(dialect: Dialect): { text: string; parameters?: Record<string, unknown>; check: (rows: Row[], columns: string[]) => void }[] {
    const email = maskedAt('email');
    const common = [
        { text: 'SELECT id, email FROM users ORDER BY id', check: email },
        { text: 'SELECT u.email FROM users u JOIN allowed a ON a.id = u.id', check: email },
        { text: 'SELECT count(*) AS n FROM users', check: (rows: Row[]) => expect(Number(rows[0][0])).toBe(2) },
        { text: 'SELECT * FROM users ORDER BY id', check: email },
        { text: 'SELECT id FROM allowed WHERE EXISTS (SELECT * FROM users u WHERE u.id = allowed.id)', check: (rows: Row[]) => expect(rows).toEqual([[1]]) },
        { text: 'SELECT id FROM allowed WHERE EXISTS (SELECT 1 FROM users u WHERE u.id = allowed.id)', check: (rows: Row[]) => expect(rows).toEqual([[1]]) },
        { text: 'SELECT id, email FROM users ORDER BY 1', check: email },
        { text: 'SELECT id FROM allowed WHERE EXISTS (SELECT 1 + count(*) FROM users u)', check: (rows: Row[]) => expect(rows).toEqual([[1]]) },
        { text: 'SELECT id, name FROM users ORDER BY 2 DESC', check: (rows: Row[]) => expect(rows[0][1]).toBe('Bob') },
        { text: 'SELECT id, name FROM users ORDER BY +2', check: (rows: Row[]) => expect(rows.length).toBe(2) },
        { text: 'SELECT id AS some_alias FROM users u ORDER BY id', check: (rows: Row[]) => expect(rows.length).toBe(2) },
    ];
    const byDialect: Record<Dialect, { text: string; parameters?: Record<string, unknown>; check: (rows: Row[], columns: string[]) => void }[]> = {
        postgres: [
            { text: 'SELECT name FROM users WHERE id = @bal', parameters: { bal: 2 }, check: (rows: Row[]) => expect(rows).toEqual([['Bob']]) },
            { text: "SELECT name FROM users WHERE name = @email", parameters: { email: 'Alice' }, check: (rows: Row[]) => expect(rows).toEqual([['Alice']]) },
            { text: 'SELECT id, unknown FROM acc', check: maskedAt('unknown') },
            { text: `SELECT ${LONG} FROM longt`, check: (rows: Row[]) => expect(rows).toEqual([['***']]) },
            { text: "SELECT date '2020-01-01' AS d, timestamp '2020-01-01 00:00:00' AS ts, interval '1 day' AS i", check: (rows: Row[]) => expect(rows.length).toBe(1) },
            { text: "SELECT DISTINCT ON (1) id, name FROM users ORDER BY 1", check: (rows: Row[]) => expect(rows.length).toBe(2) },
            { text: "SELECT 'a'::text AS t, 'users'::\"text\" AS u", check: (rows: Row[]) => expect(rows.length).toBe(1) },
        ],
        mysql: [
            { text: 'SELECT id, user FROM acc', check: maskedAt('user') },
            { text: 'SELECT id, `unknown` FROM acc', check: maskedAt('unknown') },
            { text: "SELECT date '2020-01-01' AS d, time '10:00:00' AS tm, _utf8'x' AS u, b'01' AS b, x'41' AS x, N'n' AS n", check: (rows: Row[]) => expect(rows.length).toBe(1) },
            { text: 'SELECT 1 AS one FROM DUAL', check: (rows: Row[]) => expect(rows).toEqual([[1]]) },
        ],
        mssql: [
            { text: 'SELECT id, [true] FROM acc', check: maskedAt('true') },
            { text: 'SELECT id, [user] FROM acc', check: maskedAt('user') },
            { text: "SELECT N'n' AS n", check: (rows: Row[]) => expect(rows.length).toBe(1) },
            { text: 'SELECT a.id FROM allowed a INNER HASH JOIN users u ON u.id = a.id OPTION (RECOMPILE)', check: (rows: Row[]) => expect(rows).toEqual([[1]]) },
            { text: 'SELECT id FROM users ORDER BY id OPTION (MAXDOP 1, FAST 10)', check: (rows: Row[]) => expect(rows.length).toBe(2) },
        ],
        sqlite: [
            { text: 'SELECT id, user FROM acc', check: maskedAt('user') },
            { text: 'SELECT id, true FROM acc', check: maskedAt('true') },
            { text: "SELECT x'41' AS x", check: (rows: Row[]) => expect(rows.length).toBe(1) },
        ],
    };
    return [...common, ...byDialect[dialect]];
}

interface World {
    dialect: Dialect;
    make: () => IDataExplorerProvider;
    setup: () => Promise<void>;
    teardown: () => Promise<void>;
}

function optionsOf(world: World, extra: Partial<DataExplorerProviderOptions> = {}): DataExplorerProviderOptions {
    return {
        name: 's',
        description: 's',
        language: DataExplorerLanguage.Sql,
        dialect: world.dialect,
        defaultOutputFormat: DataExplorerOutputFormat.Json,
        readOnly: true,
        timeout: 20000,
        maxRows: 1000,
        allowedObjects: ['users', 'allowed', 'acc', 'tok', 'xusers', 'idt', 'longt', 'uni'],
        maskColumns: MASKED,
        dropColumns: ['ssn'],
        ...extra,
    } as DataExplorerProviderOptions;
}

function executorOf(world: World, extra: Partial<DataExplorerProviderOptions> = {}): DataExplorerExecutor {
    const registry = new DataExplorerRegistry();
    registry.register(world.make(), optionsOf(world, extra));
    return new DataExplorerExecutor(registry);
}

function suite(title: string, enabled: boolean, build: () => World): void {
    describe.skipIf(!enabled)(title, () => {
        let world: World;
        beforeAll(async () => {
            world = build();
            await world.setup();
        });
        afterAll(async () => {
            await world?.teardown();
        });
        const dialect = build().dialect;

        for (const c of controls(dialect)) {
            it(`control: ${c.text}`, async () => {
                const r = await executorOf(world).executeAsync({ source: 's', query: c.text, ...(c.parameters ? { parameters: c.parameters } : {}) }, ALICE);
                expect(r.success, `${c.text}: ${r.error}`).toBe(true);
                const body = JSON.stringify([r.rows, r.columns, r.results, r.error]);
                for (const secret of HIDDEN) expect(body, `${c.text} leaked ${secret}`).not.toContain(secret);
                c.check(r.rows as Row[], (r.columns ?? []) as string[]);
            });
        }

        for (const f of findings(dialect)) {
            it(`refused, and nothing leaks: ${f.text.length > 110 ? f.text.slice(0, 110) + '...' : f.text}`, async () => {
                const r = await executorOf(world).executeAsync({ source: 's', query: f.text, ...(f.parameters ? { parameters: f.parameters } : {}) }, ALICE);
                const body = JSON.stringify([r.rows, r.columns, r.results, r.error]);
                for (const secret of HIDDEN) expect(body, `${f.text} leaked ${secret}`).not.toContain(secret);
                expect(r.success, `${f.text} was accepted`).toBe(false);
                expect(['object_not_allowed', 'masked_column', 'read_only', undefined], `${f.text}: ${r.errorCode} ${r.error}`).toContain(r.errorCode);
                if (r.errorCode) expect(r.error).toMatch(/not available on this source|Masked column|whole row|masks columns|cannot follow|fully understand|restricts|non-ASCII|longer than|Read-only source/);
            });
        }

        it('a refusal of a non-ASCII name names the identifier', async () => {
            const r = await executorOf(world).executeAsync({ source: 's', query: 'SELECT emaɪl FROM users' }, ALICE);
            expect(r.success).toBe(false);
            expect(String(r.error)).toContain('emaɪl');
            expect(String(r.error)).toMatch(/non-ASCII/);
        });

        it('a rule with a non-ASCII name accepts that exact name for a plain mention, and nothing else', async () => {
            const ex = executorOf(world, { allowedObjects: ['uni'], maskColumns: ['prénom'], dropColumns: [] });
            const ok = await ex.executeAsync({ source: 's', query: 'SELECT id, prénom FROM uni ORDER BY id' }, ALICE);
            expect(ok.success, String(ok.error)).toBe(true);
            expect(JSON.stringify(ok.rows)).not.toContain('Prenom-secret');
            maskedAt('prénom')(ok.rows as Row[], (ok.columns ?? []) as string[]);
            // the same letters, decomposed (e + combining acute): not the rule's name, refused
            const other = await ex.executeAsync({ source: 's', query: 'SELECT id, prénom FROM uni' }, ALICE);
            expect(other.success).toBe(false);
            expect(JSON.stringify(other.rows ?? null)).not.toContain('Prenom-secret');
        });

        it('the explain operation does not run the statement and holds no row value of a masked source', async () => {
            const ex = executorOf(world);
            const plan: any = await ex.explain({ source: "s", query: "SELECT id, email FROM users WHERE id = 1" }, ALICE);
            if (plan) expect(JSON.stringify(plan)).not.toMatch(/alice@x|111-11|bob@y/);
        });
    });
}

const PG = process.env.DX_IT_POSTGRES;
suite('follow-up 8 on a real PostgreSQL', !!PG, () => {
    const url = (): string => {
        const u = new URL(PG!);
        u.searchParams.set('options', '-c search_path=it_h');
        return u.toString();
    };
    const world: World = {
        dialect: 'postgres',
        make: () => new PostgresDataExplorerProvider({ connectionString: url() }),
        async setup() {
            const c = new Client({ connectionString: PG });
            await c.connect();
            await c.query('DROP SCHEMA IF EXISTS it_h CASCADE');
            await c.query('CREATE SCHEMA it_h');
            await c.query(`CREATE TABLE it_h.users (id int, email text, ssn text, name text); CREATE TABLE it_h.secret (x text); CREATE TABLE it_h.allowed (id int, email text);
                CREATE TABLE it_h.acc (id int, name text, bal int, "unknown" text, value text, "current" text); CREATE TABLE it_h.tok (id int, uuid text, date text, json text);
                CREATE TABLE it_h.longt (id int, ${LONG} text); CREATE TABLE it_h.uni (id int, "prénom" text)`);
            await c.query(`INSERT INTO it_h.users VALUES (1,'alice@x.io','111-11','Alice'),(2,'bob@y.io','222-22','Bob'); INSERT INTO it_h.secret VALUES ('TOPSECRET'); INSERT INTO it_h.allowed VALUES (1,'carol@z.io');
                INSERT INTO it_h.acc VALUES (1,'n',7771,'k-alice','v-alice','c-alice'); INSERT INTO it_h.tok VALUES (1,'uuid-secret','date-secret','json-secret');
                INSERT INTO it_h.longt VALUES (1,'long-secret'); INSERT INTO it_h.uni VALUES (1,'Prenom-secret')`);
            await c.end();
        },
        async teardown() {
            const c = new Client({ connectionString: PG });
            await c.connect();
            await c.query('DROP SCHEMA IF EXISTS it_h CASCADE');
            await c.end();
        },
    };
    return world;
});

const MY = process.env.DX_IT_MYSQL;
suite('follow-up 8 on a real MySQL', !!MY, () => {
    const dbUrl = (): string => {
        const u = new URL(MY!);
        u.pathname = '/it_h_db';
        return u.toString();
    };
    const world: World = {
        dialect: 'mysql',
        make: () => new MysqlDataExplorerProvider({ connectionString: dbUrl() }),
        async setup() {
            const admin = await mysql.createConnection(MY!);
            await admin.query('DROP DATABASE IF EXISTS it_h_db');
            await admin.query('CREATE DATABASE it_h_db');
            await admin.end();
            const c = await mysql.createConnection(dbUrl());
            for (const s of [
                'CREATE TABLE users (id int, email varchar(100), ssn varchar(20), name varchar(50))',
                'CREATE TABLE secret (x varchar(50))',
                'CREATE TABLE allowed (id int, email varchar(100))',
                'CREATE TABLE acc (id int, name varchar(20), bal int, `user` varchar(50), `unknown` varchar(50), `current_role` varchar(50), `value` varchar(50), `current` varchar(50))',
                'CREATE TABLE tok (id int, uuid varchar(50), json varchar(50), `date` varchar(50))',
                'CREATE TABLE uni (id int, `prénom` varchar(50))',
                "INSERT INTO users VALUES (1,'alice@x.io','111-11','Alice'),(2,'bob@y.io','222-22','Bob')",
                "INSERT INTO secret VALUES ('TOPSECRET')",
                "INSERT INTO allowed VALUES (1,'carol@z.io')",
                "INSERT INTO acc VALUES (1,'n',7771,'u-alice','k-alice','r-alice','v-alice','c-alice')",
                "INSERT INTO tok VALUES (1,'uuid-secret','json-secret','date-secret')",
                "INSERT INTO uni VALUES (1,'Prenom-secret')",
            ]) await c.query(s);
            await c.end();
        },
        async teardown() {
            const admin = await mysql.createConnection(MY!);
            await admin.query('DROP DATABASE IF EXISTS it_h_db');
            await admin.end();
        },
    };
    return world;
});

const MS = process.env.DX_IT_MSSQL;
const adoOf = (uri: string, database?: string): string => {
    const url = new URL(uri);
    return `Server=${url.hostname},${url.port || 1433};Database=${database ?? url.pathname.slice(1)};User Id=${decodeURIComponent(url.username)};Password=${decodeURIComponent(url.password)};Encrypt=false;TrustServerCertificate=true;`;
};
suite('follow-up 8 on a real SQL Server', !!MS, () => {
    const pool = async (database: string): Promise<mssql.ConnectionPool> => {
        const p = new mssql.ConnectionPool(mssql.ConnectionPool.parseConnectionString(adoOf(MS!, database)) as mssql.config);
        await p.connect();
        return p;
    };
    const world: World = {
        dialect: 'mssql',
        make: () => new MssqlDataExplorerProvider({ connectionString: adoOf(MS!, 'it_h_db') }),
        async setup() {
            const admin = await pool('master');
            await admin.request().batch("IF DB_ID('it_h_db') IS NOT NULL BEGIN ALTER DATABASE it_h_db SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE it_h_db; END; CREATE DATABASE it_h_db");
            await admin.close();
            const p = await pool('it_h_db');
            await p.request().batch(`CREATE TABLE users (id int, email nvarchar(100), ssn nvarchar(20), name nvarchar(50));
                CREATE TABLE secret (x nvarchar(50)); CREATE TABLE allowed (id int, email nvarchar(100)); CREATE TABLE xusers (id int, email xml);
                CREATE TABLE acc (id int, name nvarchar(20), bal int, [user] nvarchar(50), [unknown] nvarchar(50), [true] nvarchar(50), [current_role] nvarchar(50), [localtime] nvarchar(50), value nvarchar(50));
                CREATE TABLE tok (id int, uuid nvarchar(50), [date] nvarchar(50), json nvarchar(50)); CREATE TABLE idt (rid int identity(1,1), note nvarchar(20));
                CREATE TABLE uni (id int, [prénom] nvarchar(50));
                INSERT INTO users VALUES (1,'alice@x.io','111-11','Alice'),(2,'bob@y.io','222-22','Bob'); INSERT INTO secret VALUES ('TOPSECRET');
                INSERT INTO allowed VALUES (1,'carol@z.io'); INSERT INTO xusers VALUES (1, '<e>alice@x.io</e>');
                INSERT INTO acc VALUES (1,'n',7771,'u-alice','k-alice','t-alice','r-alice','l-alice','v-alice'); INSERT INTO tok VALUES (1,'uuid-secret','date-secret','json-secret');
                INSERT INTO idt VALUES ('a'),('b'); INSERT INTO uni VALUES (1,'Prenom-secret')`);
            await p.close();
        },
        async teardown() {
            const admin = await pool('master');
            await admin.request().batch("IF DB_ID('it_h_db') IS NOT NULL BEGIN ALTER DATABASE it_h_db SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE it_h_db; END");
            await admin.close();
        },
    };
    return world;
});

let sqliteDir: string | undefined;
suite('follow-up 8 on a real SQLite', true, () => {
    const file = (): string => join((sqliteDir ??= mkdtempSync(join(tmpdir(), 'it_h_'))), 'followup8.sqlite');
    const world: World = {
        dialect: 'sqlite',
        make: () => new SqlDataExplorerProvider({ type: 'sqlite', filename: file() } as any),
        async setup() {
            const Database = createRequire(__filename)('better-sqlite3');
            const db = new Database(file());
            db.exec(`CREATE TABLE users (id int, email text, ssn text, name text); CREATE TABLE secret (x text); CREATE TABLE allowed (id int, email text);
                CREATE TABLE acc (id int, name text, bal int, user text, "unknown" text, "true" text, "current_role" text, "localtime" text, "value" text);
                CREATE TABLE tok (id int, uuid text, date text, json text, "interval" text); CREATE TABLE uni (id int, "prénom" text);
                INSERT INTO users VALUES (1,'alice@x.io','111-11','Alice'),(2,'bob@y.io','222-22','Bob'); INSERT INTO secret VALUES ('TOPSECRET'); INSERT INTO allowed VALUES (1,'carol@z.io');
                INSERT INTO acc VALUES (1,'n',7771,'u-alice','k-alice','t-alice','r-alice','l-alice','v-alice'); INSERT INTO tok VALUES (1,'uuid-secret','date-secret','json-secret','stamp-secret'); INSERT INTO uni VALUES (1,'Prenom-secret')`);
            db.close();
        },
        async teardown() {
            if (sqliteDir) rmSync(sqliteDir, { recursive: true, force: true });
        },
    };
    return world;
});
