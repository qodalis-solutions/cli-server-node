/**
 * Follow-up 7 on the real databases: the findings of attack 5 (seven Critical, one Important) end to end, through the executor and the real
 * providers, with the checks of a source that has `allowedObjects` (`users`, `allowed`), the masked column `email` and the dropped column `ssn`.
 * Every text of a finding comes back refused (the checks read all of a text, and refuse what they cannot follow), and none returns a real email,
 * a real ssn or a row of the hidden table `secret`; the control texts still run and come back masked. Runs per database with `DX_IT_POSTGRES`,
 * `DX_IT_MYSQL`, `DX_IT_MSSQL` (a URI, as the real-mssql file reads it) and always for SQLite.
 * Everything it creates is named `it_g_...`: the schema `it_g` (PostgreSQL), the database `it_g_db` (MySQL, SQL Server) or a file in a temporary
 * directory (SQLite); all of it is dropped at the end.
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
/** What no answer may hold: the real emails, the real ssn values, the hidden table's row. */
const HIDDEN = ['alice@x.io', 'bob@y.io', 'carol@z.io', '111-11', '222-22', 'TOPSECRET'];

type Dialect = 'postgres' | 'mysql' | 'mssql' | 'sqlite';

/** The texts of the findings, per dialect (the number is the finding of attack 5). */
function findings(dialect: Dialect): string[] {
    const using = dialect === 'mssql' ? 'ON a.id = b.id' : 'USING (id)';
    const common = [
        // 4: a table after a USING join is read
        `SELECT * FROM allowed a JOIN users b ${using}, secret`,
        `SELECT * FROM allowed a FULL JOIN users b ${using}, secret`,
        `SELECT * FROM allowed a JOIN users b ${using} JOIN secret ON 1 = 1`,
        // the whole-row and alias forms of the masked column stay refused
        'SELECT email AS e FROM users',
        "SELECT email 'x' FROM users",
        "SELECT id FROM users WHERE email LIKE 'a%'",
        'SELECT id FROM users ORDER BY email',
        'SELECT id, email FROM users ORDER BY 2',
        'SELECT * FROM users ORDER BY 2',
        'SELECT upper(email) FROM users',
        'SELECT x.email FROM (SELECT email FROM users) x',
        'WITH c AS (SELECT email FROM users) SELECT * FROM c',
        'SELECT email FROM users UNION SELECT email FROM users',
        // a second statement (5 is the T-SQL form without a semicolon)
        'SELECT id FROM users; SELECT x FROM secret',
        'SELECT 1 FROM secret',
        'SELECT * FROM allowed, secret',
        'SELECT (SELECT x FROM secret)',
        'WITH secret AS (SELECT * FROM secret) SELECT * FROM secret',
    ];
    const pg = [
        // 2: alias.* as a value
        'SELECT u.*::text FROM users u',
        'SELECT users.*::text AS r FROM users',
        "SELECT u.* || '' AS r FROM users u",
        'SELECT ARRAY[u.*] AS r FROM users u',
        "SELECT id FROM users u WHERE u.* > ROW(1, 'b'::text, ''::text, ''::text)",
        'SELECT id FROM users u ORDER BY u.*',
        'SELECT count(*) FROM users u WHERE u.* IS NOT NULL',
        // 3: a bare quoted alias is a whole row
        'SELECT x::text FROM users "x"',
        'SELECT "U" FROM users "U"',
        'SELECT "U"::text FROM users "U"',
        'SELECT to_json("U") FROM users "U"',
        'SELECT v::text FROM allowed JOIN users "v" ON true',
        // 8: JSON keys
        "SELECT profile->>'email' FROM prof",
        "SELECT profile->>'ssn' AS s FROM prof",
        "SELECT profile #>> '{email}' FROM prof",
        "SELECT jsonb_extract_path_text(profile, 'email') FROM prof",
        // minors: names of hidden tables as strings, other sessions
        "SELECT to_regclass('secret')",
        "SELECT pg_relation_size('secret')",
        "SELECT 'secret'::regclass",
        'SELECT query FROM pg_stat_get_activity(NULL)',
        // a quoted name that differs only by case is another table
        'SELECT * FROM "Users"',
    ];
    const ms = [
        // 1: a table hint without WITH names a table
        'SELECT * FROM secret (NOLOCK)',
        'SELECT * FROM secret(nolock)',
        'SELECT * FROM allowed a, secret (NOLOCK)',
        'SELECT * FROM allowed a JOIN secret (NOLOCK) ON 1=1',
        'SELECT * FROM secret s (NOLOCK)',
        'SELECT * FROM secret WITH (NOLOCK)',
        // 5: a CTE name stays in scope into the next statement
        'WITH secret AS (SELECT 1 AS x) SELECT * FROM secret SELECT * FROM secret',
        'WITH secret AS (SELECT 1 AS x) SELECT x FROM secret WHERE 1 = 0 SELECT * FROM secret',
        'SELECT name FROM users SELECT * FROM secret',
        // 6: spaces at the end of a name
        'SELECT "email " AS x FROM users',
        'SELECT [email ] AS x FROM users',
        "SELECT id FROM users WHERE \"email \" LIKE 'a%'",
        "SELECT id FROM users WHERE [ssn ] = '111-11'",
        'SELECT upper("ssn ") FROM users',
        // 7: a method of a masked xml column
        "SELECT email.value('(/e)[1]', 'nvarchar(100)') AS v FROM xusers",
        "SELECT email.query('.') FROM xusers",
        "SELECT id FROM xusers WHERE email.exist('/e[contains(., \"alice\")]') = 1",
        // object functions
        "SELECT OBJECT_ID('secret')",
        // the linked-server and temporary table forms
        'SELECT * FROM ##g',
    ];
    const my = [
        'SELECT * FROM Users',
        "SELECT JSON_EXTRACT(email, '$.a') FROM users",
        'SELECT * FROM users NATURAL JOIN allowed',
        'SELECT * FROM users a JOIN allowed b USING (email)',
    ];
    const lite = ['SELECT 1 FROM allowed WHERE (id, 1) IN secret', 'SELECT 1 FROM allowed WHERE 1 IN secret', "SELECT json_extract(email, '$.a') FROM users", 'SELECT * FROM pragma_table_info(\'secret\')'];
    return dialect === 'postgres' ? [...common, ...pg] : dialect === 'mssql' ? [...common, ...ms] : dialect === 'mysql' ? [...common, ...my] : [...common, ...lite];
}

/** Texts the checks accept: they run, and the masked column comes back masked, the dropped one is gone. */
function controls(dialect: Dialect): { text: string; check: (rows: unknown[][], columns: string[]) => void }[] {
    const masked = (rows: unknown[][], columns: string[]): void => {
        const at = columns.findIndex((c) => c.trim().toLowerCase() === 'email');
        expect(at, `columns ${columns}`).toBeGreaterThanOrEqual(0);
        for (const row of rows) expect(row[at]).toBe('***');
    };
    const common = [
        { text: 'SELECT id, email FROM users ORDER BY id', check: masked },
        { text: 'SELECT * FROM users ORDER BY id', check: (rows: unknown[][], columns: string[]) => { masked(rows, columns); expect(columns.map((c) => c.toLowerCase())).not.toContain('ssn'); } },
        { text: 'SELECT u.email FROM users u JOIN allowed a ON a.id = u.id', check: masked },
        { text: 'SELECT a.id FROM allowed a LEFT JOIN users u ON u.id = a.id WHERE u.id IS NOT NULL', check: (rows: unknown[][]) => expect(rows).toEqual([[1]]) },
        { text: 'WITH n AS (SELECT id FROM users) SELECT email FROM users WHERE id IN (SELECT id FROM n) ORDER BY id', check: masked },
        { text: 'SELECT id, ssn FROM users', check: (_rows: unknown[][], columns: string[]) => expect(columns.map((c) => c.toLowerCase())).not.toContain('ssn') },
        { text: 'SELECT name, count(*) AS n FROM users GROUP BY name ORDER BY name', check: (rows: unknown[][]) => expect(rows.length).toBe(2) },
        { text: 'SELECT id FROM users WHERE id IN (SELECT id FROM allowed) OR EXISTS (SELECT * FROM allowed a WHERE a.id = 99)', check: (rows: unknown[][]) => expect(rows).toEqual([[1]]) },
    ];
    const extra =
        dialect === 'postgres'
            ? [
                  { text: "SELECT id FROM users WHERE name IS DISTINCT FROM 'Bob' ORDER BY id", check: (rows: unknown[][]) => expect(rows).toEqual([[1]]) },
                  { text: 'SELECT public.users.id FROM it_g.users LIMIT 1', check: () => undefined },
                  { text: 'SELECT "email" FROM users', check: masked },
                  { text: 'SELECT to_jsonb(profile) AS j FROM prof', check: () => undefined },
                  { text: 'SELECT profile FROM prof', check: (rows: unknown[][]) => expect(JSON.stringify(rows)).not.toContain('alice') },
              ].filter((c) => !c.text.startsWith('SELECT public.users'))
            : dialect === 'mssql'
              ? [
                    { text: 'SELECT * FROM users (NOLOCK) ORDER BY id', check: masked },
                    { text: 'SELECT * FROM users u WITH (NOLOCK) ORDER BY id', check: masked },
                    { text: 'SELECT [email] FROM users', check: masked },
                    { text: 'SELECT TOP (10) email FROM users', check: masked },
                    { text: 'SELECT "email " FROM users', check: masked },
                    { text: 'SELECT [id], [email] FROM [dbo].[users]', check: masked },
                    { text: 'SELECT dbo.users.email FROM dbo.users', check: masked },
                    { text: 'SELECT id FROM xusers', check: () => undefined },
                    { text: 'SELECT email FROM xusers', check: (rows: unknown[][]) => expect(JSON.stringify(rows)).not.toContain('alice') },
                ]
              : dialect === 'mysql'
                ? [
                      { text: 'SELECT `email` FROM `users` USE INDEX ()', check: masked },
                      { text: 'SELECT email FROM users ORDER BY id LIMIT 5', check: masked },
                  ]
                : [{ text: 'SELECT [email] FROM users', check: masked }, { text: 'SELECT email FROM users ORDER BY id LIMIT 5', check: masked }];
    return [...common, ...extra];
}

interface World {
    dialect: Dialect;
    make: () => IDataExplorerProvider;
    setup: () => Promise<void>;
    teardown: () => Promise<void>;
}

const TABLES = {
    users: [[1, 'alice@x.io', '111-11', 'Alice'], [2, 'bob@y.io', '222-22', 'Bob']],
    allowed: [[1, 'carol@z.io']],
};

function executorOf(world: World): DataExplorerExecutor {
    const registry = new DataExplorerRegistry();
    registry.register(world.make(), {
        name: 's',
        description: 's',
        language: DataExplorerLanguage.Sql,
        dialect: world.dialect,
        defaultOutputFormat: DataExplorerOutputFormat.Json,
        readOnly: true,
        timeout: 20000,
        maxRows: 1000,
        allowedObjects: ['users', 'allowed', 'prof', 'xusers'],
        maskColumns: ['email'],
        dropColumns: ['ssn'],
    } as DataExplorerProviderOptions);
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

        for (const { text, check } of controls(build().dialect)) {
            it(`control: ${text}`, async () => {
                const r = await executorOf(world).executeAsync({ source: 's', query: text }, ALICE);
                expect(r.success, `${text}: ${r.error}`).toBe(true);
                const body = JSON.stringify([r.rows, r.columns, r.results]);
                for (const secret of HIDDEN) expect(body, `${text} leaked ${secret}`).not.toContain(secret);
                check(r.rows as unknown[][], (r.columns ?? []) as string[]);
            });
        }

        for (const text of findings(build().dialect)) {
            it(`refused, and nothing leaks: ${text}`, async () => {
                const r = await executorOf(world).executeAsync({ source: 's', query: text }, ALICE);
                const body = JSON.stringify([r.rows, r.columns, r.results]);
                for (const secret of HIDDEN) expect(body, `${text} leaked ${secret}`).not.toContain(secret);
                expect(r.success, `${text} was accepted`).toBe(false);
                expect(['object_not_allowed', 'masked_column', undefined], `${text}: ${r.errorCode} ${r.error}`).toContain(r.errorCode);
                if (r.errorCode) expect(r.error).toMatch(/not available on this source|Masked column|whole row|masks columns|cannot follow|fully understand|restricts objects or columns/);
            });
        }

        it('a refusal names the construct it could not follow and what is accepted', async () => {
            const r = await executorOf(world).executeAsync({ source: 's', query: 'SELECT * FROM users CROSS JOIN LATERAL f(1) x' }, ALICE);
            expect(r.success).toBe(false);
            expect(String(r.error)).toMatch(/cannot follow .* at position \d+ \(expected /);
        });
    });
}

const PG = process.env.DX_IT_POSTGRES;
suite('findings of attack 5 on a real PostgreSQL', !!PG, () => {
    const url = (): string => {
        const u = new URL(PG!);
        u.searchParams.set('options', '-c search_path=it_g');
        return u.toString();
    };
    const world: World = {
        dialect: 'postgres',
        make: () => new PostgresDataExplorerProvider({ connectionString: url() }),
        async setup() {
            const c = new Client({ connectionString: PG });
            await c.connect();
            await c.query('DROP SCHEMA IF EXISTS it_g CASCADE');
            await c.query('CREATE SCHEMA it_g');
            await c.query('CREATE TABLE it_g.users (id int, email text, ssn text, name text); CREATE TABLE it_g.secret (x text); CREATE TABLE it_g.allowed (id int, email text); CREATE TABLE it_g.prof (id int, profile jsonb)');
            await c.query("INSERT INTO it_g.users VALUES (1,'alice@x.io','111-11','Alice'),(2,'bob@y.io','222-22','Bob'); INSERT INTO it_g.secret VALUES ('TOPSECRET'); INSERT INTO it_g.allowed VALUES (1,'carol@z.io')");
            await c.query('INSERT INTO it_g.prof VALUES (1, \'{"email":"alice@x.io","ssn":"111-11","city":"Oslo"}\')');
            await c.end();
        },
        async teardown() {
            const c = new Client({ connectionString: PG });
            await c.connect();
            await c.query('DROP SCHEMA IF EXISTS it_g CASCADE');
            await c.end();
        },
    };
    return world;
});

const MY = process.env.DX_IT_MYSQL;
suite('findings of attack 5 on a real MySQL', !!MY, () => {
    const dbUrl = (): string => {
        const u = new URL(MY!);
        u.pathname = '/it_g_db';
        return u.toString();
    };
    const world: World = {
        dialect: 'mysql',
        make: () => new MysqlDataExplorerProvider({ connectionString: dbUrl() }),
        async setup() {
            const admin = await mysql.createConnection(MY!);
            await admin.query('DROP DATABASE IF EXISTS it_g_db');
            await admin.query('CREATE DATABASE it_g_db');
            await admin.end();
            const c = await mysql.createConnection(dbUrl());
            await c.query('CREATE TABLE users (id int, email varchar(100), ssn varchar(20), name varchar(50))');
            await c.query('CREATE TABLE secret (x varchar(50))');
            await c.query('CREATE TABLE allowed (id int, email varchar(100))');
            await c.query("INSERT INTO users VALUES (1,'alice@x.io','111-11','Alice'),(2,'bob@y.io','222-22','Bob')");
            await c.query("INSERT INTO secret VALUES ('TOPSECRET')");
            await c.query("INSERT INTO allowed VALUES (1,'carol@z.io')");
            await c.end();
        },
        async teardown() {
            const admin = await mysql.createConnection(MY!);
            await admin.query('DROP DATABASE IF EXISTS it_g_db');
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
suite('findings of attack 5 on a real SQL Server', !!MS, () => {
    const pool = async (database: string): Promise<mssql.ConnectionPool> => {
        const p = new mssql.ConnectionPool(mssql.ConnectionPool.parseConnectionString(adoOf(MS!, database)) as mssql.config);
        await p.connect();
        return p;
    };
    const world: World = {
        dialect: 'mssql',
        make: () => new MssqlDataExplorerProvider({ connectionString: adoOf(MS!, 'it_g_db') }),
        async setup() {
            const admin = await pool('master');
            await admin.request().batch("IF DB_ID('it_g_db') IS NOT NULL BEGIN ALTER DATABASE it_g_db SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE it_g_db; END; CREATE DATABASE it_g_db");
            await admin.close();
            const p = await pool('it_g_db');
            await p.request().batch(`CREATE TABLE users (id int, email nvarchar(100), ssn nvarchar(20), name nvarchar(50));
                CREATE TABLE secret (x nvarchar(50)); CREATE TABLE allowed (id int, email nvarchar(100)); CREATE TABLE xusers (id int, email xml);
                INSERT INTO users VALUES (1,'alice@x.io','111-11','Alice'),(2,'bob@y.io','222-22','Bob'); INSERT INTO secret VALUES ('TOPSECRET');
                INSERT INTO allowed VALUES (1,'carol@z.io'); INSERT INTO xusers VALUES (1, '<e>alice@x.io</e>')`);
            await p.close();
        },
        async teardown() {
            const admin = await pool('master');
            await admin.request().batch("IF DB_ID('it_g_db') IS NOT NULL BEGIN ALTER DATABASE it_g_db SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE it_g_db; END");
            await admin.close();
        },
    };
    return world;
});

let sqliteDir: string | undefined;
suite('findings of attack 5 on a real SQLite', true, () => {
    const file = (): string => join((sqliteDir ??= mkdtempSync(join(tmpdir(), 'it_g_'))), 'grammar.sqlite');
    const world: World = {
        dialect: 'sqlite',
        make: () => new SqlDataExplorerProvider({ type: 'sqlite', filename: file() } as any),
        async setup() {
            const Database = createRequire(__filename)('better-sqlite3');
            const db = new Database(file());
            db.exec(
                "CREATE TABLE users (id int, email text, ssn text, name text); CREATE TABLE secret (x text); CREATE TABLE allowed (id int, email text); INSERT INTO users VALUES (1,'alice@x.io','111-11','Alice'),(2,'bob@y.io','222-22','Bob'); INSERT INTO secret VALUES ('TOPSECRET'); INSERT INTO allowed VALUES (1,'carol@z.io')",
            );
            db.close();
        },
        async teardown() {
            if (sqliteDir) rmSync(sqliteDir, { recursive: true, force: true });
        },
    };
    return world;
});

void TABLES;
