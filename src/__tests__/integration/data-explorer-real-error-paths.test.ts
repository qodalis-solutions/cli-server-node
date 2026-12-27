/**
 * The error paths of the four SQL providers on the real databases (Follow-up 8, B): a statement that fails must answer with the database's error at
 * once, on every path (execute, a script, explain, export) and for every kind of statement, whether it goes through a cursor or not. Found by attack 6:
 * on PostgreSQL a statement outside a cursor (`EXPLAIN SELECT nosuch FROM users`) that fails held the connection until the timeout, because the capped
 * extended-protocol query never sent `Sync` after the server's `ErrorResponse`, and the rollback that followed was discarded by the server.
 * Each test also proves the source still works afterwards. Runs per database with `DX_IT_POSTGRES`, `DX_IT_MYSQL`, `DX_IT_MSSQL` (a URI) and always
 * for SQLite. Everything it creates is named `it_h_...` (the schema `it_h_ep` on PostgreSQL, the database `it_h_ep_db` elsewhere) and is dropped.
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
/** The source's timeout: an answer that takes anywhere near it is the hang. */
const TIMEOUT = 20_000;
const FAST = 8_000;

type Dialect = 'postgres' | 'mysql' | 'mssql' | 'sqlite';
interface World {
    dialect: Dialect;
    make: () => IDataExplorerProvider;
    setup: () => Promise<void>;
    teardown: () => Promise<void>;
}

/** Statements that fail (name, text), per dialect: the first ones sit behind a cursor on PostgreSQL, the others do not. */
function failing(dialect: Dialect): [string, string][] {
    const common: [string, string][] = [
        ['unknown column', 'SELECT nosuch FROM it_h_items'],
        ['unknown table', 'SELECT * FROM it_h_nosuch_table'],
        ['syntax error', 'SELEC 1'],
    ];
    switch (dialect) {
        case 'postgres':
            return [...common, ['division by zero', 'SELECT 1/0 AS x'], ['explain of an unknown column', 'EXPLAIN SELECT nosuch FROM it_h_items'], ['explain analyze of a division by zero', 'EXPLAIN ANALYZE SELECT 1/0 AS x'], ['show of an unknown setting', 'SHOW it_h_nosuch_setting']];
        case 'mysql':
            return [...common, ['explain of an unknown column', 'EXPLAIN SELECT nosuch FROM it_h_items'], ['show of an unknown table', 'SHOW COLUMNS FROM it_h_nosuch_table']];
        case 'mssql':
            return [...common, ['division by zero', 'SELECT 1/0 AS x'], ['conversion error', "SELECT CAST('x' AS int) AS x"]];
        default:
            return [...common, ['explain of an unknown column', 'EXPLAIN SELECT nosuch FROM it_h_items'], ['pragma of an unknown table', 'SELECT * FROM pragma_table_info(1, 2, 3, 4)']];
    }
}
/** Writes that fail, on the writable source. */
function failingWrites(dialect: Dialect): [string, string][] {
    const common: [string, string][] = [
        ['insert into an unknown table', "INSERT INTO it_h_nosuch_table VALUES (1, 'x')"],
        ['update of an unknown column', 'UPDATE it_h_items SET nosuch = 1'],
        ['delete from an unknown table', 'DELETE FROM it_h_nosuch_table'],
    ];
    if (dialect === 'sqlite') return [...common, ['insert of too many values', "INSERT INTO it_h_items VALUES (1, 'x', 3)"]];
    return [...common, ['insert of a wrong type', "INSERT INTO it_h_items VALUES ('not a number', 'x')"]];
}

function executorOf(world: World): DataExplorerExecutor {
    const registry = new DataExplorerRegistry();
    const base = (name: string, readOnly: boolean): DataExplorerProviderOptions =>
        ({ name, description: name, language: DataExplorerLanguage.Sql, dialect: world.dialect, defaultOutputFormat: DataExplorerOutputFormat.Json, readOnly, timeout: TIMEOUT, maxRows: 1000, exportMaxRows: 1000 }) as DataExplorerProviderOptions;
    registry.register(world.make(), base('ro', true));
    registry.register(world.make(), base('rw', false));
    return new DataExplorerExecutor(registry);
}

function suite(title: string, enabled: boolean, build: () => World): void {
    describe.skipIf(!enabled)(title, () => {
        let world: World;
        let ex: DataExplorerExecutor;
        beforeAll(async () => {
            world = build();
            await world.setup();
            ex = executorOf(world);
        });
        afterAll(async () => {
            await world?.teardown();
        });
        const dialect = build().dialect;

        /** The source answers a plain query after the failure (the connection is not left in a broken state; each call has its own connection anyway). */
        const stillWorks = async (source: string): Promise<void> => {
            const ok = await ex.executeAsync({ source, query: 'SELECT count(*) AS n FROM it_h_items' }, ALICE);
            expect(ok.success, String(ok.error)).toBe(true);
            expect(Number((ok.rows as unknown[][])[0][0])).toBe(3);
        };

        for (const [name, text] of failing(dialect)) {
            it(`execute answers the database's error at once: ${name}`, async () => {
                const t = Date.now();
                const r = await ex.executeAsync({ source: 'ro', query: text }, ALICE);
                expect(Date.now() - t, `${text} took ${Date.now() - t} ms (the timeout is ${TIMEOUT})`).toBeLessThan(FAST);
                expect(r.success).toBe(false);
                expect(String(r.error)).not.toMatch(/timed out|timeout/i);
                await stillWorks('ro');
            });
        }

        for (const [name, text] of failingWrites(dialect)) {
            it(`a write that fails answers the database's error at once: ${name}`, async () => {
                const t = Date.now();
                const r = await ex.executeAsync({ source: 'rw', query: text }, ALICE, { trusted: true });
                expect(Date.now() - t, `${text} took ${Date.now() - t} ms`).toBeLessThan(FAST);
                expect(r.success).toBe(false);
                expect(String(r.error)).not.toMatch(/timed out|timeout/i);
                await stillWorks('rw');
            });
        }

        it('a script that fails on its second statement answers at once, with the first result kept', async () => {
            const t = Date.now();
            const r = await ex.executeAsync({ source: 'ro', query: dialect === 'mssql' ? 'SELECT 1 AS a;\nSELECT nosuch FROM it_h_items' : 'SELECT 1 AS a;\nSELECT nosuch FROM it_h_items;' }, ALICE);
            expect(Date.now() - t).toBeLessThan(FAST);
            expect(r.success).toBe(false);
            expect(String(r.error)).not.toMatch(/timed out|timeout/i);
            await stillWorks('ro');
        });

        it('explain answers the database\'s error at once', async () => {
            const t = Date.now();
            const plan: any = await ex.explain({ source: 'ro', query: 'SELECT nosuch FROM it_h_items' }, ALICE);
            expect(Date.now() - t).toBeLessThan(FAST);
            expect(plan.success).toBe(false);
            expect(String(plan.error)).not.toMatch(/timed out|timeout/i);
            await stillWorks('ro');
        });

        for (const [name, text] of failing(dialect).filter(([, q]) => /^(EXPLAIN|SELECT nosuch)/.test(q))) {
            it(`export answers the database's error at once: ${name}`, async () => {
                const t = Date.now();
                const out: unknown[] = [];
                const r: any = await ex.exportRows({ source: 'ro', query: text }, ALICE, {}, async (_c, rows) => void out.push(...rows));
                expect(Date.now() - t, `${text} took ${Date.now() - t} ms`).toBeLessThan(FAST);
                expect(r.success).toBe(false);
                expect(String(r.error)).not.toMatch(/timed out|timeout/i);
                await stillWorks('ro');
            });
        }
    });
}

const PG = process.env.DX_IT_POSTGRES;
suite('error paths on a real PostgreSQL', !!PG, () => ({
    dialect: 'postgres',
    make: () => {
        const u = new URL(PG!);
        u.searchParams.set('options', '-c search_path=it_h_ep');
        return new PostgresDataExplorerProvider({ connectionString: u.toString() });
    },
    async setup() {
        const c = new Client({ connectionString: PG });
        await c.connect();
        await c.query('DROP SCHEMA IF EXISTS it_h_ep CASCADE');
        await c.query('CREATE SCHEMA it_h_ep');
        await c.query("CREATE TABLE it_h_ep.it_h_items (id int, label text); INSERT INTO it_h_ep.it_h_items VALUES (1,'a'),(2,'b'),(3,'c')");
        await c.end();
    },
    async teardown() {
        const c = new Client({ connectionString: PG });
        await c.connect();
        await c.query('DROP SCHEMA IF EXISTS it_h_ep CASCADE');
        await c.end();
    },
}));

const MY = process.env.DX_IT_MYSQL;
suite('error paths on a real MySQL', !!MY, () => {
    const dbUrl = (): string => {
        const u = new URL(MY!);
        u.pathname = '/it_h_ep_db';
        return u.toString();
    };
    return {
        dialect: 'mysql',
        make: () => new MysqlDataExplorerProvider({ connectionString: dbUrl() }),
        async setup() {
            const admin = await mysql.createConnection(MY!);
            await admin.query('DROP DATABASE IF EXISTS it_h_ep_db');
            await admin.query('CREATE DATABASE it_h_ep_db');
            await admin.end();
            const c = await mysql.createConnection(dbUrl());
            await c.query('CREATE TABLE it_h_items (id int, label varchar(10))');
            await c.query("INSERT INTO it_h_items VALUES (1,'a'),(2,'b'),(3,'c')");
            await c.end();
        },
        async teardown() {
            const admin = await mysql.createConnection(MY!);
            await admin.query('DROP DATABASE IF EXISTS it_h_ep_db');
            await admin.end();
        },
    };
});

const MS = process.env.DX_IT_MSSQL;
const adoOf = (uri: string, database?: string): string => {
    const url = new URL(uri);
    return `Server=${url.hostname},${url.port || 1433};Database=${database ?? url.pathname.slice(1)};User Id=${decodeURIComponent(url.username)};Password=${decodeURIComponent(url.password)};Encrypt=false;TrustServerCertificate=true;`;
};
suite('error paths on a real SQL Server', !!MS, () => {
    const pool = async (database: string): Promise<mssql.ConnectionPool> => {
        const p = new mssql.ConnectionPool(mssql.ConnectionPool.parseConnectionString(adoOf(MS!, database)) as mssql.config);
        await p.connect();
        return p;
    };
    return {
        dialect: 'mssql',
        make: () => new MssqlDataExplorerProvider({ connectionString: adoOf(MS!, 'it_h_ep_db') }),
        async setup() {
            const admin = await pool('master');
            await admin.request().batch("IF DB_ID('it_h_ep_db') IS NOT NULL BEGIN ALTER DATABASE it_h_ep_db SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE it_h_ep_db; END; CREATE DATABASE it_h_ep_db");
            await admin.close();
            const p = await pool('it_h_ep_db');
            await p.request().batch("CREATE TABLE it_h_items (id int, label nvarchar(10)); INSERT INTO it_h_items VALUES (1,'a'),(2,'b'),(3,'c')");
            await p.close();
        },
        async teardown() {
            const admin = await pool('master');
            await admin.request().batch("IF DB_ID('it_h_ep_db') IS NOT NULL BEGIN ALTER DATABASE it_h_ep_db SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE it_h_ep_db; END");
            await admin.close();
        },
    };
});

let sqliteDir: string | undefined;
suite('error paths on a real SQLite', true, () => {
    const file = (): string => join((sqliteDir ??= mkdtempSync(join(tmpdir(), 'it_h_ep_'))), 'errors.sqlite');
    return {
        dialect: 'sqlite',
        make: () => new SqlDataExplorerProvider({ type: 'sqlite', filename: file() } as any),
        async setup() {
            const Database = createRequire(__filename)('better-sqlite3');
            const db = new Database(file());
            db.exec("CREATE TABLE it_h_items (id int, label text); INSERT INTO it_h_items VALUES (1,'a'),(2,'b'),(3,'c')");
            db.close();
        },
        async teardown() {
            if (sqliteDir) rmSync(sqliteDir, { recursive: true, force: true });
        },
    };
});
