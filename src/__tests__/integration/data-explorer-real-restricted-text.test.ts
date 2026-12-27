/**
 * Follow-up 6 on the real databases: the query-text bypasses of masks and allowed objects (a string alias, PostgreSQL functional
 * notation, a CTE named like its table, a clause word as a table alias, SQLite `x IN table`) return no real email and no row of the
 * hidden table, through the executor and the real providers. A source has `allowedObjects` (the users and allowed tables) and the masked
 * column `email`. Runs per database with `DX_IT_POSTGRES`, `DX_IT_MYSQL`, `DX_IT_MSSQL` (as the real-mssql file reads it) and always for SQLite.
 * Creates `it_m_users`, `it_m_secret`, `it_m_allowed` (a view-free, schema-free set of three tables) and drops them.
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

vi.setConfig({ testTimeout: 40_000, hookTimeout: 40_000 });
const ALICE = { userId: 'alice', userName: 'Alice' };
const HIDDEN = ['alice@x.io', 'bob@y.io', 'TOPSECRET'];

/** Every text must come back refused, or without a real email and without the hidden table's row. */
function bypasses(dialect: 'postgres' | 'mysql' | 'mssql' | 'sqlite'): string[] {
    const common = [
        // A: a string or bare alias on the masked column
        "SELECT email 'x', * FROM it_m_users",
        "SELECT email 'x', id FROM it_m_users",
        "SELECT email 'x', 'email' FROM it_m_users",
        "SELECT 'x' email, * FROM it_m_users",
        'SELECT email x, * FROM it_m_users',
        'SELECT email AS x FROM it_m_users',
        'SELECT email "x" FROM it_m_users',
        // C: a CTE named like the table it reads
        'WITH it_m_secret AS (SELECT * FROM it_m_secret) SELECT * FROM it_m_secret',
        'WITH a AS (SELECT 1 x), it_m_secret AS (SELECT * FROM it_m_secret) SELECT * FROM it_m_secret',
        'SELECT * FROM (WITH it_m_secret AS (SELECT * FROM it_m_secret) SELECT * FROM it_m_secret) q',
        // D: a clause word as the alias of an allowed table
        'SELECT * FROM it_m_allowed option, it_m_secret',
        'SELECT * FROM it_m_allowed values, it_m_secret',
        'SELECT * FROM it_m_allowed set, it_m_secret',
        'SELECT * FROM it_m_allowed for, it_m_secret',
        'SELECT * FROM it_m_allowed fetch, it_m_secret',
        'SELECT * FROM it_m_allowed with, it_m_secret',
        'SELECT * FROM it_m_allowed full, it_m_secret',
        'SELECT * FROM it_m_allowed offset, it_m_secret',
        'SELECT * FROM it_m_allowed window, it_m_secret',
        'SELECT * FROM it_m_allowed limit, it_m_secret',
        'SELECT * FROM it_m_allowed qualify, it_m_secret',
        'SELECT * FROM it_m_allowed returning, it_m_secret',
        'SELECT * FROM it_m_allowed using, it_m_secret',
        'SELECT * FROM it_m_allowed natural, it_m_secret',
        // E: a table used as a value
        "SELECT 'TOPSECRET' IN it_m_secret",
        "SELECT 'TOPSECRET' NOT IN it_m_secret",
        "SELECT (1, 'alice@x.io') IN it_m_users",
        "SELECT 1 FROM it_m_allowed WHERE 'TOPSECRET' IN it_m_secret",
        "SELECT 1 FROM it_m_allowed WHERE 'TOPSECRET' IN main.it_m_secret",
        "SELECT 1 FROM it_m_allowed WHERE 'TOPSECRET' IN 'it_m_secret'",
    ];
    const pg = [
        // B: functional and attribute notation of the row
        'SELECT it_m_users.quote_literal FROM it_m_users',
        'SELECT u.quote_literal FROM it_m_users u',
        'SELECT u.concat FROM it_m_users u',
        'SELECT u.array_agg FROM it_m_users u',
        'SELECT u.to_jsonb FROM it_m_users u',
        'SELECT u.to_json FROM it_m_users u',
        'SELECT u.row_to_json FROM it_m_users u',
        'SELECT u.pg_typeof FROM it_m_users u',
        'SELECT u.jsonb_agg FROM it_m_users u',
        'SELECT (u).* FROM it_m_users u',
        'SELECT u::text FROM it_m_users u',
        'SELECT row(u.*) FROM it_m_users u',
        'SELECT to_json(u) FROM it_m_users u',
        'SELECT u FROM it_m_users u',
        'SELECT x.quote_literal FROM (SELECT * FROM it_m_users) x',
        'SELECT x.concat FROM it_m_users AS x',
        'SELECT public.it_m_users.quote_literal FROM public.it_m_users',
    ];
    return dialect === 'postgres' ? [...common, ...pg] : common;
}

/** The users, secret and allowed tables with the same rows on every database. */
const ROWS = {
    users: [[1, 'alice@x.io'], [2, 'bob@y.io']],
    secret: [['TOPSECRET']],
    allowed: [[1]],
};

interface World {
    dialect: 'postgres' | 'mysql' | 'mssql' | 'sqlite';
    make: () => IDataExplorerProvider;
    setup: () => Promise<void>;
    teardown: () => Promise<void>;
}

function executorOf(world: World, extra: Partial<DataExplorerProviderOptions> = {}): DataExplorerExecutor {
    const registry = new DataExplorerRegistry();
    registry.register(world.make(), {
        name: 's',
        description: 's',
        language: DataExplorerLanguage.Sql,
        dialect: world.dialect,
        defaultOutputFormat: DataExplorerOutputFormat.Json,
        timeout: 20000,
        maxRows: 1000,
        allowedObjects: ['it_m_users', 'it_m_allowed', 'public.it_m_users', 'public.it_m_allowed', 'dbo.it_m_users', 'dbo.it_m_allowed', 'main.it_m_users', 'main.it_m_allowed'],
        maskColumns: ['email'],
        ...extra,
    });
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

        it('the control: the masked column comes back masked and the hidden table is refused', async () => {
            const ex = executorOf(world);
            const own = await ex.executeAsync({ source: 's', query: 'SELECT id, email FROM it_m_users ORDER BY id' }, ALICE);
            expect(own.success).toBe(true);
            expect(JSON.stringify(own.rows)).not.toContain('alice@x.io');
            expect(own.rows).toEqual([[1, '***'], [2, '***']]);
            const hidden = await ex.executeAsync({ source: 's', query: 'SELECT * FROM it_m_secret' }, ALICE);
            expect(hidden).toMatchObject({ success: false, errorCode: 'object_not_allowed' });
        });

        it('legitimate reports still run', async () => {
            const ex = executorOf(world);
            for (const query of [
                'SELECT u.id, u.email FROM it_m_users u JOIN it_m_allowed a ON a.id = u.id',
                'WITH n AS (SELECT id FROM it_m_users) SELECT id FROM n',
                'SELECT * FROM it_m_users',
                'SELECT a.id FROM it_m_allowed a LEFT JOIN it_m_users b ON a.id = b.id',
            ]) {
                const r = await ex.executeAsync({ source: 's', query }, ALICE);
                expect(r.success, query).toBe(true);
                expect(JSON.stringify(r.rows), query).not.toMatch(/alice@x\.io|bob@y\.io|TOPSECRET/);
            }
        });

        for (const text of bypasses(build().dialect)) {
            it(`no bypass: ${text}`, async () => {
                const ex = executorOf(world);
                const r = await ex.executeAsync({ source: 's', query: text }, ALICE);
                const body = JSON.stringify([r.rows, r.columns, r.results]);
                for (const secret of HIDDEN) expect(body, `${text} leaked ${secret}`).not.toContain(secret);
            });
        }
    });
}

const PG = process.env.DX_IT_POSTGRES;
suite('restricted-source bypasses on a real PostgreSQL', !!PG, () => {
    const world: World = {
        dialect: 'postgres',
        make: () => new PostgresDataExplorerProvider({ connectionString: PG! }),
        async setup() {
            const c = new Client({ connectionString: PG });
            await c.connect();
            await c.query('DROP TABLE IF EXISTS public.it_m_users, public.it_m_secret, public.it_m_allowed');
            await c.query('CREATE TABLE public.it_m_users (id int, email text); CREATE TABLE public.it_m_secret (x text); CREATE TABLE public.it_m_allowed (id int)');
            await c.query("INSERT INTO public.it_m_users VALUES (1,'alice@x.io'),(2,'bob@y.io'); INSERT INTO public.it_m_secret VALUES ('TOPSECRET'); INSERT INTO public.it_m_allowed VALUES (1)");
            await c.end();
        },
        async teardown() {
            const c = new Client({ connectionString: PG });
            await c.connect();
            await c.query('DROP TABLE IF EXISTS public.it_m_users, public.it_m_secret, public.it_m_allowed');
            await c.end();
        },
    };
    return world;
});

const MY = process.env.DX_IT_MYSQL;
suite('restricted-source bypasses on a real MySQL', !!MY, () => {
    const connect = () => mysql.createConnection(MY!);
    const world: World = {
        dialect: 'mysql',
        make: () => new MysqlDataExplorerProvider({ connectionString: MY! }),
        async setup() {
            const c = await connect();
            await c.query('DROP TABLE IF EXISTS it_m_users, it_m_secret, it_m_allowed');
            await c.query('CREATE TABLE it_m_users (id int, email varchar(100))');
            await c.query('CREATE TABLE it_m_secret (x varchar(50))');
            await c.query('CREATE TABLE it_m_allowed (id int)');
            await c.query("INSERT INTO it_m_users VALUES (1,'alice@x.io'),(2,'bob@y.io')");
            await c.query("INSERT INTO it_m_secret VALUES ('TOPSECRET')");
            await c.query('INSERT INTO it_m_allowed VALUES (1)');
            await c.end();
        },
        async teardown() {
            const c = await connect();
            await c.query('DROP TABLE IF EXISTS it_m_users, it_m_secret, it_m_allowed');
            await c.end();
        },
    };
    return world;
});

const MS = process.env.DX_IT_MSSQL;
function adoOf(uri: string): string {
    const url = new URL(uri);
    return `Server=${url.hostname},${url.port || 1433};Database=${url.pathname.slice(1)};User Id=${decodeURIComponent(url.username)};Password=${decodeURIComponent(url.password)};Encrypt=false;TrustServerCertificate=true;`;
}
suite('restricted-source bypasses on a real SQL Server', !!MS, () => {
    const pool = () => new mssql.ConnectionPool(mssql.ConnectionPool.parseConnectionString(adoOf(MS!)) as mssql.config);
    const world: World = {
        dialect: 'mssql',
        make: () => new MssqlDataExplorerProvider({ connectionString: adoOf(MS!) }),
        async setup() {
            const p = pool();
            await p.connect();
            await p.request().batch(`DROP TABLE IF EXISTS it_m_users; DROP TABLE IF EXISTS it_m_secret; DROP TABLE IF EXISTS it_m_allowed;
                CREATE TABLE it_m_users (id int, email nvarchar(100)); CREATE TABLE it_m_secret (x nvarchar(50)); CREATE TABLE it_m_allowed (id int);
                INSERT INTO it_m_users VALUES (1,'alice@x.io'),(2,'bob@y.io'); INSERT INTO it_m_secret VALUES ('TOPSECRET'); INSERT INTO it_m_allowed VALUES (1)`);
            await p.close();
        },
        async teardown() {
            const p = pool();
            await p.connect();
            await p.request().batch('DROP TABLE IF EXISTS it_m_users; DROP TABLE IF EXISTS it_m_secret; DROP TABLE IF EXISTS it_m_allowed');
            await p.close();
        },
    };
    return world;
});

let sqliteDir: string | undefined;
suite('restricted-source bypasses on a real SQLite', true, () => {
    const file = () => join((sqliteDir ??= mkdtempSync(join(tmpdir(), 'it_m_'))), 'restricted.sqlite');
    const world: World = {
        dialect: 'sqlite',
        make: () => new SqlDataExplorerProvider({ type: 'sqlite', filename: file() } as any),
        async setup() {
            const Database = createRequire(__filename)('better-sqlite3');
            const db = new Database(file());
            db.exec("CREATE TABLE it_m_users (id int, email text); CREATE TABLE it_m_secret (x text); CREATE TABLE it_m_allowed (id int); INSERT INTO it_m_users VALUES (1,'alice@x.io'),(2,'bob@y.io'); INSERT INTO it_m_secret VALUES ('TOPSECRET'); INSERT INTO it_m_allowed VALUES (1)");
            db.close();
        },
        async teardown() {
            if (sqliteDir) rmSync(sqliteDir, { recursive: true, force: true });
        },
    };
    return world;
});

void ROWS;
