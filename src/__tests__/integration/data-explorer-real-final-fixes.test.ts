/**
 * The final review fixes against real databases, through the routes: write confirmation by token (finding 7), the row cap
 * bounding what the server reads (findings 3 and 4), the sort on a masked column (finding 1), the MongoDB projection of nested
 * documents (finding 2), exact numeric parameters (item C) and Redis quoting (item D). Each block runs only when its variable
 * holds the connection string (`DX_IT_POSTGRES`, `DX_IT_MYSQL`, `DX_IT_MONGO`, `DX_IT_REDIS`). Everything created is named
 * `it_nfix_...` and is removed at the end.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import pg from 'pg';
import mysql from 'mysql2/promise';
import Redis from 'ioredis';
import { MongoClient } from 'mongodb';
import { DataExplorerLanguage } from '@qodalis/cli-server-abstractions';
import { PostgresDataExplorerProvider } from '../../../plugins/data-explorer-postgres/postgres-data-explorer-provider';
import { MysqlDataExplorerProvider } from '../../../plugins/data-explorer-mysql/mysql-data-explorer-provider';
import { MongoDataExplorerProvider } from '../../../plugins/data-explorer-mongo/mongo-data-explorer-provider';
import { RedisDataExplorerProvider } from '../../../plugins/data-explorer-redis/redis-data-explorer-provider';
import { startServerWith, RealServer } from './dx-real-helpers';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** The two calls of a write: the first is refused with a token, the second sends it. */
async function writeFlow(s: RealServer, source: string, query: string, extra: Record<string, unknown> = {}) {
    const first = (await s.post('/execute', { source, query, ...extra })).body;
    expect(first).toMatchObject({ success: false, errorCode: 'confirmation_required' });
    expect(typeof first.confirmation.token).toBe('string');
    // `confirmed: true` is not a confirmation
    const bare = (await s.post('/execute', { source, query, ...extra, confirmed: true, confirmWrites: true })).body;
    expect(bare).toMatchObject({ success: false, errorCode: 'confirmation_required' });
    const second = (await s.post('/execute', { source, query, ...extra, confirmationToken: first.confirmation.token })).body;
    // a token is single use
    const again = (await s.post('/execute', { source, query, ...extra, confirmationToken: first.confirmation.token })).body;
    expect(again).toMatchObject({ success: false, errorCode: 'confirmation_required' });
    return second;
}

describe.skipIf(!process.env.DX_IT_POSTGRES)('final fixes against a real PostgreSQL', () => {
    const URL_ = process.env.DX_IT_POSTGRES!;
    let s: RealServer;
    let admin: pg.Client;

    beforeAll(async () => {
        admin = new pg.Client({ connectionString: URL_ });
        await admin.connect();
        await admin.query('DROP TABLE IF EXISTS it_nfix_t, it_nfix_n');
        await admin.query('CREATE TABLE it_nfix_t (id int PRIMARY KEY, secret text)');
        await admin.query("INSERT INTO it_nfix_t SELECT g, 'x' || g FROM generate_series(1, 5) g");
        await admin.query('CREATE TABLE it_nfix_n (b bigint, d numeric(40,15))');
        s = startServerWith([
            { provider: new PostgresDataExplorerProvider({ connectionString: URL_ }), options: { name: 'rw', language: DataExplorerLanguage.Sql, dialect: 'postgresql', readOnly: false, maxRows: 100 } },
            { provider: new PostgresDataExplorerProvider({ connectionString: URL_ }), options: { name: 'masked', language: DataExplorerLanguage.Sql, dialect: 'postgresql', maskColumns: ['secret'] } },
        ]);
    });
    afterAll(async () => {
        s?.dispose();
        await admin?.query('DROP TABLE IF EXISTS it_nfix_t, it_nfix_n').catch(() => undefined);
        await admin?.end();
    });

    it('finding 7: a write needs the token of its own first answer', async () => {
        const done = await writeFlow(s, 'rw', "INSERT INTO it_nfix_t VALUES (100, 'w')");
        expect(done.success).toBe(true);
        expect((await admin.query('SELECT count(*)::int AS n FROM it_nfix_t WHERE id = 100')).rows[0].n).toBe(1);
        // a token for other text is refused
        const first = (await s.post('/execute', { source: 'rw', query: "DELETE FROM it_nfix_t WHERE id = 100" })).body;
        const other = (await s.post('/execute', { source: 'rw', query: 'DELETE FROM it_nfix_t', confirmationToken: first.confirmation.token })).body;
        expect(other.errorCode).toBe('confirmation_required');
        expect((await admin.query('SELECT count(*)::int AS n FROM it_nfix_t')).rows[0].n).toBe(6);
    });

    it('finding 3: a data-modifying CTE with RETURNING reads at most maxRows + 1 rows, and its effects complete', async () => {
        await admin.query('DELETE FROM it_nfix_t WHERE id >= 1000');
        const done = await writeFlow(s, 'rw', 'WITH ins AS (INSERT INTO it_nfix_t SELECT g, $$y$$ FROM generate_series(1000, 5999) g RETURNING id) SELECT id FROM ins');
        expect(done).toMatchObject({ success: true, rowCount: 100, truncated: true });
        expect((await admin.query('SELECT count(*)::int AS n FROM it_nfix_t WHERE id >= 1000')).rows[0].n).toBe(5000);
    });

    it('finding 3: a plain read of ten million generated rows stops at the cap', async () => {
        const started = Date.now();
        const res = (await s.post('/execute', { source: 'rw', query: 'SELECT g FROM generate_series(1, 10000000) g' })).body;
        expect(res).toMatchObject({ success: true, rowCount: 100, truncated: true });
        expect(Date.now() - started).toBeLessThan(10_000);
    });

    it('finding 1: a sort on a masked column is refused, a sort on another column works', async () => {
        const refused = (await s.post('/objects/browse', { source: 'masked', object: 'it_nfix_t', sort: { field: 'secret' } })).body;
        expect(refused).toMatchObject({ success: false, errorCode: 'masked_column' });
        const ok = (await s.post('/objects/browse', { source: 'masked', object: 'it_nfix_t', sort: { field: 'id' }, size: 3 })).body;
        expect(ok.success).toBe(true);
        expect(ok.rows.map((r: any) => r.secret)).toEqual(['***', '***', '***'].map((v) => ok.rows[0].secret));
    });

    it('item C: a bigint above 2^53 and a 20-digit decimal are exact in WHERE and in the result', async () => {
        const types = { b: 'integer', d: 'decimal' };
        const parameters = { b: '9007199254740993', d: '12345.123456789012345' };
        const inserted = await writeFlow(s, 'rw', 'INSERT INTO it_nfix_n VALUES (@b, @d)', { parameters, parameterTypes: types });
        expect(inserted.success).toBe(true);
        await admin.query('INSERT INTO it_nfix_n VALUES (9007199254740992, 12345.123456789012346)');
        const found = (await s.post('/execute', { source: 'rw', query: 'SELECT b::text AS b, d::text AS d FROM it_nfix_n WHERE b = @b AND d = @d', parameters, parameterTypes: types })).body;
        expect(found.success).toBe(true);
        expect(found.rows).toEqual([['9007199254740993', '12345.123456789012345']]);
        const bad = (await s.post('/execute', { source: 'rw', query: 'SELECT @b', parameters: { b: 'twelve' }, parameterTypes: { b: 'integer' } })).body;
        expect(bad).toMatchObject({ success: false, errorCode: 'invalid_parameter' });
        expect(bad.error).toContain('@b');
    });
});

describe.skipIf(!process.env.DX_IT_MYSQL)('final fixes against a real MySQL', () => {
    const URL_ = process.env.DX_IT_MYSQL!;
    let s: RealServer;
    let admin: mysql.Connection;
    const sql = async (text: string, values: unknown[] = []): Promise<any[]> => (await admin.query(text, values))[0] as any[];

    beforeAll(async () => {
        admin = await mysql.createConnection({ uri: URL_ });
        await sql('DROP TABLE IF EXISTS it_nfix_t, it_nfix_n, it_nfix_big');
        await sql('CREATE TABLE it_nfix_big (id INT PRIMARY KEY) ENGINE=InnoDB');
        for (let i = 0; i < 200; i++) await sql('INSERT INTO it_nfix_big VALUES (?)', [i]);
        await sql('CREATE TABLE it_nfix_t (id INT PRIMARY KEY, secret VARCHAR(20)) ENGINE=InnoDB');
        await sql("INSERT INTO it_nfix_t VALUES (1, 'a'), (2, 'b'), (3, 'c')");
        await sql('CREATE TABLE it_nfix_n (b BIGINT, d DECIMAL(40,15)) ENGINE=InnoDB');
        s = startServerWith([
            { provider: new MysqlDataExplorerProvider({ connectionString: URL_ }), options: { name: 'rw', language: DataExplorerLanguage.Sql, dialect: 'mysql', readOnly: false, maxRows: 50 } },
            { provider: new MysqlDataExplorerProvider({ connectionString: URL_ }), options: { name: 'ro', language: DataExplorerLanguage.Sql, dialect: 'mysql', maskColumns: ['secret'] } },
        ]);
    });
    afterAll(async () => {
        s?.dispose();
        await sql('DROP TABLE IF EXISTS it_nfix_t, it_nfix_n, it_nfix_big, it_nfix_ddl').catch(() => undefined);
        await admin?.end();
    });

    it('finding 7: a write needs the token of its own first answer', async () => {
        const done = await writeFlow(s, 'rw', "INSERT INTO it_nfix_t VALUES (100, 'w')");
        expect(done.success).toBe(true);
        expect(Number((await sql('SELECT COUNT(*) AS n FROM it_nfix_t WHERE id = 100'))[0].n)).toBe(1);
    });

    it('finding 3: a cross join of millions of rows stops at the cap', async () => {
        const started = Date.now();
        const res = (await s.post('/execute', { source: 'rw', query: 'SELECT a.id AS n FROM it_nfix_big a, it_nfix_big b, it_nfix_big c' })).body;
        expect(res).toMatchObject({ success: true, rowCount: 50, truncated: true });
        expect(Date.now() - started).toBeLessThan(15_000);
    });

    it('finding 6: a failing statement of a script reports the ones after it as not run', async () => {
        const res = (await s.post('/execute', { source: 'ro', query: 'SELECT 1; SELECT * FROM it_nfix_missing; SELECT 3' })).body;
        expect(res.success).toBe(false);
        expect(res.results.length).toBe(3);
        expect(res.results[2].error).toBeTruthy();
    });

    it('finding 1: a sort on a masked column is refused', async () => {
        const refused = (await s.post('/objects/browse', { source: 'ro', object: 'it_nfix_t', sort: { field: 'secret' } })).body;
        expect(refused).toMatchObject({ success: false, errorCode: 'masked_column' });
    });

    it('item d: DDL in a read-only source never runs (the session itself is read-only)', async () => {
        const res = (await s.post('/execute', { source: 'ro', query: 'CREATE TABLE it_nfix_ddl (a int)' })).body;
        expect(res.success).toBe(false);
        expect(Number((await sql("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'it_nfix_ddl'"))[0].n)).toBe(0);
    });

    it('item C: a bigint above 2^53 and a 20-digit decimal are exact in WHERE and in the result', async () => {
        const types = { b: 'integer', d: 'decimal' };
        const parameters = { b: '9007199254740993', d: '12345.123456789012345' };
        const inserted = await writeFlow(s, 'rw', 'INSERT INTO it_nfix_n VALUES (@b, @d)', { parameters, parameterTypes: types });
        expect(inserted.success).toBe(true);
        await sql('INSERT INTO it_nfix_n VALUES (9007199254740992, 12345.123456789012346)');
        const found = (await s.post('/execute', { source: 'rw', query: 'SELECT CAST(b AS CHAR) AS b, CAST(d AS CHAR) AS d FROM it_nfix_n WHERE b = @b AND d = @d', parameters, parameterTypes: types })).body;
        expect(found.success).toBe(true);
        expect(found.rows).toEqual([['9007199254740993', '12345.123456789012345']]);
        const direct = (await s.post('/execute', { source: 'rw', query: 'SELECT b, d FROM it_nfix_n WHERE b = @b', parameters: { b: '9007199254740993' }, parameterTypes: { b: 'integer' } })).body;
        expect(direct.rows).toHaveLength(1);
        expect(String(direct.rows[0][0])).toBe('9007199254740993');
    });
});

describe.skipIf(!process.env.DX_IT_MONGO)('final fixes against a real MongoDB', () => {
    const URL_ = process.env.DX_IT_MONGO!;
    const DATABASE = 'it_nfix_db';
    let s: RealServer;
    let client: MongoClient;

    beforeAll(async () => {
        client = new MongoClient(URL_);
        await client.connect();
        await client.db(DATABASE).dropDatabase();
        await client.db(DATABASE).collection('it_nfix_docs').insertMany([
            { n: 1, a: { b: 'hidden', c: 'seen', d: { e: 1, f: 2 } }, secret: { x: 1, y: 2 }, name: 'one' },
            { n: 2, a: { b: 'hidden', c: 'seen', d: { e: 3, f: 4 } }, secret: { x: 3, y: 4 }, name: 'two' },
        ]);
        s = startServerWith([
            { provider: new MongoDataExplorerProvider({ connectionString: URL_, database: DATABASE }), options: { name: 'nested', language: DataExplorerLanguage.Mongo, dropColumns: ['a.b', 'a.d.e'], maskColumns: ['secret.x'] } },
        ]);
    });
    afterAll(async () => {
        s?.dispose();
        await client?.db(DATABASE).dropDatabase().catch(() => undefined);
        await client?.close();
    });

    it('finding 2: browse, export by object and describe work when a dropped path is inside a document and its parent is listed', async () => {
        const browse = (await s.post('/objects/browse', { source: 'nested', object: 'it_nfix_docs', sort: { field: 'n' } })).body;
        expect(browse.success).toBe(true);
        expect(browse.rows[0].a).toEqual({ c: 'seen', d: { f: 2 } });
        expect(browse.rows[0].secret.x).not.toBe(1);
        expect(browse.rows[0].secret.y).toBe(2);
        const sorted = (await s.post('/objects/browse', { source: 'nested', object: 'it_nfix_docs', sort: { field: 'secret' } })).body;
        expect(sorted).toMatchObject({ success: false, errorCode: 'masked_column' });
        const described = (await s.post('/objects/describe', { source: 'nested', object: 'it_nfix_docs' })).body;
        expect(JSON.stringify(described)).not.toContain('"a.b"');
        const exported = await s.download({ source: 'nested', object: 'it_nfix_docs', format: 'json' });
        expect(exported.status).toBe(200);
        const text = (exported.body as Buffer).toString('utf8');
        expect(text).not.toContain('hidden');
        expect(text).toContain('seen');
    });
});

describe.skipIf(!process.env.DX_IT_REDIS)('final fixes against a real Redis', () => {
    const URL_ = process.env.DX_IT_REDIS!;
    let s: RealServer;
    let admin: Redis;
    const KEYS = ['it_nfix:hash', 'it_nfix:big', 'it_nfix:set', 'it_nfix:list', 'it_nfix:w', "it_nfix:a'b\"c\\d"];

    beforeAll(async () => {
        admin = new Redis(URL_);
        await admin.del(...KEYS);
        const pipeline = admin.pipeline();
        for (let i = 0; i < 3000; i++) {
            pipeline.hset('it_nfix:hash', `f${i}`, `v${i}`);
            pipeline.sadd('it_nfix:set', `m${i}`);
            pipeline.rpush('it_nfix:list', `l${i}`);
            pipeline.set(`it_nfix:k${i}`, '1');
        }
        await pipeline.exec();
        await admin.set('it_nfix:big', 'x'.repeat(3 * 1024 * 1024));
        s = startServerWith([
            { provider: new RedisDataExplorerProvider({ connectionString: URL_ }), options: { name: 'rw', language: DataExplorerLanguage.Redis, readOnly: false, maxRows: 100 } },
        ]);
    });
    afterAll(async () => {
        s?.dispose();
        await admin?.del(...KEYS).catch(() => undefined);
        const loose = await admin?.keys('it_nfix:k*');
        if (loose?.length) await admin.del(...loose);
        admin?.disconnect();
    });

    it('finding 4: HGETALL, SMEMBERS, LRANGE and KEYS stop at the cap with the cut flagged', async () => {
        for (const query of ['HGETALL it_nfix:hash', 'SMEMBERS it_nfix:set', 'LRANGE it_nfix:list 0 -1', 'KEYS it_nfix:k*']) {
            const res = (await s.post('/execute', { source: 'rw', query })).body;
            expect(res.success, query).toBe(true);
            expect(res.rowCount, query).toBeLessThanOrEqual(100);
            expect(res.truncated, query).toBe(true);
        }
    });

    it('finding 4: a 3 MiB string comes back cut at 1 MiB and flagged', async () => {
        const res = (await s.post('/execute', { source: 'rw', query: 'GET it_nfix:big' })).body;
        expect(res.success).toBe(true);
        expect(res.truncated).toBe(true);
        expect(JSON.stringify(res.rows).length).toBeLessThan(1_100_000);
    });

    it('finding 7: SET needs the token', async () => {
        const done = await writeFlow(s, 'rw', 'SET it_nfix:w 1');
        expect(done.success).toBe(true);
        expect(await admin.get('it_nfix:w')).toBe('1');
    });

    it("item D: a key with a single quote, a double quote and a backslash is written and read with redis-cli quoting", async () => {
        const key = "it_nfix:a'b\"c\\d";
        const set = await writeFlow(s, 'rw', 'SET "it_nfix:a\'b\\"c\\\\d" "line\\nbreak"');
        expect(set.success).toBe(true);
        expect(await admin.get(key)).toBe('line\nbreak');
        const got = (await s.post('/execute', { source: 'rw', query: 'GET "it_nfix:a\'b\\"c\\\\d"' })).body;
        expect(got.success).toBe(true);
        expect(JSON.stringify(got.rows)).toContain('line');
    });
});
