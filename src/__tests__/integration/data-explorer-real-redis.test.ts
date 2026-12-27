/**
 * The data explorer against a real Redis, through the routes. Runs only when `DX_IT_REDIS` holds a connection URI
 * (for example `redis://127.0.0.1:16379`); uses the sample keys `greeting`, `counter`,
 * the hashes `user:1` and `user:2`, the list `queue:jobs`, the set `tags:popular`, the sorted set `scores` and the
 * stream `events`. Everything it creates is named `it_...` and is deleted at the end.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Redis from 'ioredis';
import { DataExplorerLanguage } from '@qodalis/cli-server-abstractions';
import { RedisDataExplorerProvider } from '../../../plugins/data-explorer-redis/redis-data-explorer-provider';
import { startRealServer, startServerWith, RealServer, firstSet, rid, sleep, textOf, confirmingRun } from './dx-real-helpers';

const URL_ = process.env.DX_IT_REDIS;
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe.skipIf(!URL_)('data explorer against a real Redis', () => {
    let s: RealServer;
    let admin: Redis;

    const SAMPLE = ['counter', 'events', 'greeting', 'queue:jobs', 'scores', 'tags:popular', 'user:1', 'user:2'];
    const mine = async (): Promise<string[]> => {
        const keys: string[] = [];
        let cursor = '0';
        do {
            const [next, batch] = await admin.scan(cursor, 'MATCH', 'it_*', 'COUNT', 500);
            cursor = next;
            keys.push(...batch);
        } while (cursor !== '0');
        return keys;
    };
    const wipe = async (): Promise<void> => {
        const keys = await mine();
        if (keys.length) await admin.del(...keys);
    };

    beforeAll(async () => {
        admin = new Redis(URL_!);
        await wipe();
        await admin.set('it_text', 'plain value');
        await admin.set('it_key with space', 'spaced');
        await admin.hset('it_hash', Object.fromEntries(Array.from({ length: 2500 }, (_, i) => [`f${i}`, `v${i}`])));
        await admin.rpush('it_list', ...Array.from({ length: 3500 }, (_, i) => `item ${i + 1}`));
        await admin.sadd('it_set', ...Array.from({ length: 1200 }, (_, i) => `m${i}`));
        await admin.zadd('it_zset', ...Array.from({ length: 1200 }, (_, i) => [i + 0.5, `z${i}`]).flat());
        for (let i = 0; i < 600; i++) await admin.xadd('it_stream', '*', 'n', String(i), 'tag', i % 2 ? 'odd' : 'even');
        await admin.set('it_expiring', 'soon', 'EX', 1000);
        s = startRealServer({
            language: DataExplorerLanguage.Redis,
            make: () => new RedisDataExplorerProvider({ connectionString: URL_! }),
            restricted: { allowedObjects: ['user:*', 'greeting', 'scores', 'it_text', 'it_expiring'], maskColumns: ['score', 'email'] },
        });
    });

    afterAll(async () => {
        s?.dispose();
        if (admin) {
            await wipe();
            admin.disconnect();
        }
    });

    const run = (source: string, query: string, extra: Record<string, unknown> = {}) => confirmingRun(s, source, query, extra);
    const browse = (source: string, object: string, extra: object = {}) => s.post('/objects/browse', { source, object, ...extra });

    /** Every row of an object, following the cursor to the end. */
    async function browseAll(source: string, object: string, size: number): Promise<{ rows: any[]; pages: number; columns: string[] }> {
        const rows: any[] = [];
        let cursor: string | undefined;
        let pages = 0;
        let columns: string[] = [];
        do {
            const res = (await browse(source, object, { size, ...(cursor ? { cursor } : {}) }).expect(200)).body;
            expect(res.success, JSON.stringify(res)).toBe(true);
            rows.push(...res.rows);
            columns = res.columns;
            cursor = res.nextCursor;
            pages++;
            expect(pages).toBeLessThan(200);
        } while (cursor);
        return { rows, pages, columns };
    }

    describe('sources and objects', () => {
        it('declares a key-value source with its capabilities', async () => {
            const res = await s.get('/sources').expect(200);
            const ro = res.body.find((x: any) => x.name === 'ro');
            expect(ro).toMatchObject({ kind: 'keyvalue', terms: { object: 'key', field: 'field' }, readOnly: true });
            expect(ro.capabilities).toMatchObject({ objects: true, describe: true, browse: 'cursor', browseSort: false, count: true, explain: false, cancel: 'request', parameters: false, multipleResults: false });
        });

        it('lists keys with a cursor and reaches the end', async () => {
            const seen: string[] = [];
            let cursor: string | undefined;
            let pages = 0;
            do {
                const res = (await s.get(`/objects?source=ro&size=7${cursor ? `&cursor=${cursor}` : ''}`).expect(200)).body;
                expect(res.items.length).toBeLessThanOrEqual(7);
                for (const item of res.items) expect(item).toMatchObject({ type: 'key', label: item.name });
                seen.push(...res.items.map((o: any) => o.name));
                cursor = res.nextCursor;
                pages++;
                expect(pages).toBeLessThan(100);
            } while (cursor);
            expect(new Set(seen).size).toBe(seen.length);
            expect(seen.sort()).toEqual([...SAMPLE, ...(await mine()), ].sort());
            expect(pages).toBeGreaterThan(1);
        });

        it('lists the type of each key and searches by q', async () => {
            const res = (await s.get('/objects?source=ro&size=100&q=user').expect(200)).body;
            expect(res.items.map((o: any) => [o.name, o.subtype]).sort()).toEqual([['user:1', 'hash'], ['user:2', 'hash']]);
            const types: Record<string, string> = {};
            let cursor: string | undefined;
            do {
                const page = (await s.get(`/objects?source=ro&size=100${cursor ? `&cursor=${cursor}` : ''}`).expect(200)).body;
                for (const o of page.items) types[o.name] = o.subtype;
                cursor = page.nextCursor;
            } while (cursor);
            expect(types).toMatchObject({ greeting: 'string', 'queue:jobs': 'list', 'tags:popular': 'set', scores: 'zset', events: 'stream', it_hash: 'hash' });
        });

        it('describes a key of each kind with type, ttl, encoding, memory and length', async () => {
            const prop = (res: any, name: string) => res.properties.find((p: any) => p.name === name)?.value;
            const hash = (await s.get('/objects/describe?source=ro&object=user:1').expect(200)).body;
            expect(hash.object).toMatchObject({ name: 'user:1', subtype: 'hash' });
            expect(prop(hash, 'type')).toBe('hash');
            expect(prop(hash, 'length')).toBe('3');
            expect(prop(hash, 'ttl')).toBe('no expiry');
            expect(prop(hash, 'encoding')).toBeTruthy();
            expect(prop(hash, 'memory')).toMatch(/^\d+ bytes$/);
            expect(hash.fields.map((f: any) => f.name)).toEqual(['field', 'value']);
            const session = (await s.get('/objects/describe?source=ro&object=it_expiring').expect(200)).body;
            expect(prop(session, 'ttl')).toMatch(/^\d+ s$/);
            for (const [key, type, length] of [['queue:jobs', 'list', '3'], ['tags:popular', 'set', '3'], ['scores', 'zset', '3'], ['events', 'stream', '2'], ['greeting', 'string', '11']]) {
                const res = (await s.get(`/objects/describe?source=ro&object=${encodeURIComponent(key)}`).expect(200)).body;
                expect(prop(res, 'type'), key).toBe(type);
                expect(prop(res, 'length'), key).toBe(length);
            }
        });

        it('describes a key whose name has a space', async () => {
            const res = (await s.get('/objects/describe?source=ro&object=' + encodeURIComponent('it_key with space')).expect(200)).body;
            expect(res.object.name).toBe('it_key with space');
        });

        it('answers 404 unknown_object for a key that does not exist', async () => {
            for (const name of ['nope', 'user:*', 'user:1 user:2']) {
                const res = await s.get('/objects/describe?source=ro&object=' + encodeURIComponent(name));
                expect(res.status, name).toBe(404);
                expect(res.body.errorCode).toBe('unknown_object');
            }
        });
    });

    describe('browse and count', () => {
        it('browses a string', async () => {
            const res = (await browse('ro', 'greeting').expect(200)).body;
            expect(res).toMatchObject({ success: true, columns: ['value'], rows: [['hello world']], truncated: false });
            expect(res.nextCursor).toBeUndefined();
        });

        it('browses a hash with a cursor to the end', async () => {
            const { rows, columns } = await browseAll('ro', 'it_hash', 200);
            expect(columns).toEqual(['field', 'value']);
            expect(new Map(rows)).toEqual(new Map(Array.from({ length: 2500 }, (_, i) => [`f${i}`, `v${i}`])));
            expect(rows).toHaveLength(2500);
        });

        it('browses a list in order with a cursor to the end', async () => {
            const { rows, columns, pages } = await browseAll('ro', 'it_list', 200);
            expect(columns).toEqual(['index', 'value']);
            expect(pages).toBe(18);
            expect(rows).toHaveLength(3500);
            expect(rows[0]).toEqual([0, 'item 1']);
            expect(rows[3499]).toEqual([3499, 'item 3500']);
        });

        it('browses a set and a sorted set to the end', async () => {
            const set = await browseAll('ro', 'it_set', 100);
            expect(new Set(set.rows.map((r) => r[0]))).toEqual(new Set(Array.from({ length: 1200 }, (_, i) => `m${i}`)));
            const zset = await browseAll('ro', 'it_zset', 100);
            expect(zset.columns).toEqual(['member', 'score']);
            expect(zset.rows).toHaveLength(1200);
            expect(zset.rows.find((r) => r[0] === 'z7')).toEqual(['z7', 7.5]);
        });

        it('browses a stream in id order with a cursor to the end', async () => {
            const { rows, columns } = await browseAll('ro', 'it_stream', 100);
            expect(columns).toEqual(['id', 'field', 'value']);
            const ids = [...new Set(rows.map((r) => r[0]))];
            expect(ids).toHaveLength(600);
            expect(ids.every((id, i) => i === 0 || BigInt(id.replace('-', '')) > BigInt(ids[i - 1].replace('-', '')))).toBe(true);
            expect(rows.filter((r) => r[1] === 'tag' && r[2] === 'odd')).toHaveLength(300);
            const small = (await browse('ro', 'events').expect(200)).body;
            expect(small.rows.map((r: any[]) => r[0])).toEqual(expect.arrayContaining([expect.stringMatching(/^\d+-\d+$/)]));
        });

        it('browses the sample keys of every type', async () => {
            expect((await browse('ro', 'queue:jobs').expect(200)).body.rows).toEqual([[0, 'job1'], [1, 'job2'], [2, 'job3']]);
            expect((await browse('ro', 'tags:popular').expect(200)).body.rows.map((r: any[]) => r[0]).sort()).toEqual(['mongo', 'postgres', 'redis']);
            expect(new Map((await browse('ro', 'scores').expect(200)).body.rows)).toEqual(new Map([['ana', 10], ['carol', 17], ['bob', 25]]));
            expect(new Map((await browse('ro', 'user:1').expect(200)).body.rows)).toEqual(new Map([['name', 'Ana'], ['email', 'ana@example.com'], ['age', '31']]));
        });

        it('browses a key whose name has a space', async () => {
            expect((await browse('ro', 'it_key with space').expect(200)).body.rows).toEqual([['spaced']]);
        });

        it('counts each type (a string is one row, as browse returns it), never as an estimate', async () => {
            for (const [key, expected] of [['it_hash', 2500], ['it_list', 3500], ['it_set', 1200], ['it_zset', 1200], ['it_stream', 600], ['greeting', 1]] as const) {
                expect((await s.post('/objects/count', { source: 'ro', object: key }).expect(200)).body, key).toMatchObject({ object: key, count: expected, estimated: false });
            }
        });

        it('answers unknown_object for a key that does not exist, and refuses a cursor that is not one', async () => {
            const missing = await browse('ro', 'nope');
            expect(missing.status).toBe(404);
            expect(missing.body.errorCode).toBe('unknown_object');
            expect((await browse('ro', 'it_hash', { cursor: '0; FLUSHALL' }).expect(200)).body.success).toBe(false);
            expect(await admin.exists('it_hash')).toBe(1);
        });
    });

    describe('execute', () => {
        it('runs reads of every type', async () => {
            expect(firstSet({ body: (await run('ro', 'GET greeting').expect(200)).body }).rows).toEqual([['greeting', 'hello world']]);
            expect(new Map(firstSet({ body: (await run('ro', 'HGETALL user:1').expect(200)).body }).rows)).toEqual(new Map([['name', 'Ana'], ['email', 'ana@example.com'], ['age', '31']]));
            expect(firstSet({ body: (await run('ro', 'LRANGE queue:jobs 0 -1').expect(200)).body }).rows.map((r: any[]) => r[r.length - 1])).toEqual(['job1', 'job2', 'job3']);
            expect(firstSet({ body: (await run('ro', 'SMEMBERS tags:popular').expect(200)).body }).rows).toHaveLength(3);
            const zset = firstSet({ body: (await run('ro', 'ZRANGE scores 0 -1 WITHSCORES').expect(200)).body });
            expect(zset.rows).toEqual([['ana', 10], ['carol', 17], ['bob', 25]]);
            const stream = firstSet({ body: (await run('ro', 'XRANGE events - +').expect(200)).body });
            expect(stream.rows.length).toBeGreaterThanOrEqual(2);
            expect(firstSet({ body: (await run('ro', 'DBSIZE').expect(200)).body }).rows).toEqual([['dbsize', expect.any(Number)]]);
            expect(firstSet({ body: (await run('ro', 'TTL it_expiring').expect(200)).body }).rows[0][1]).toBeGreaterThan(0);
            expect(firstSet({ body: (await run('ro', 'GET nope').expect(200)).body }).rows).toEqual([['nope', null]]);
        });

        it('keeps a 64-bit integer reply exact', async () => {
            await admin.set('it_n', '9007199254740992');
            const res = firstSet({ body: (await run('rw', 'INCR it_n').expect(200)).body });
            expect(res.rows).toEqual([['it_n', '9007199254740993']]);
            expect(await admin.get('it_n')).toBe('9007199254740993');
            expect(firstSet({ body: (await run('ro', 'GET it_n').expect(200)).body }).rows).toEqual([['it_n', '9007199254740993']]);
        });

        it('carries binary values as bytes, not as a broken string', async () => {
            await admin.set('it_bin', Buffer.from([0xde, 0xad, 0xbe, 0xef]));
            const res = firstSet({ body: (await run('ro', 'GET it_bin').expect(200)).body });
            expect(res.rows).toEqual([['it_bin', { $binary: '3q2+7w==', size: 4 }]]);
            const browsed = (await browse('ro', 'it_bin').expect(200)).body;
            expect(browsed.rows).toEqual([[{ $binary: '3q2+7w==', size: 4 }]]);
        });

        it('keeps multi-byte text as text', async () => {
            await admin.set('it_utf', 'zażółć 日本語 🙂');
            expect(firstSet({ body: (await run('ro', 'GET it_utf').expect(200)).body }).rows).toEqual([['it_utf', 'zażółć 日本語 🙂']]);
        });

        it('refuses several commands in one request', async () => {
            const res = (await run('ro', 'GET greeting; GET counter').expect(200)).body;
            expect(JSON.stringify(res)).not.toContain('hello world');
        });

        it('refuses the commands that act on the whole server or run code, even on the writable source', async () => {
            for (const query of ['FLUSHALL', 'FLUSHDB', 'CONFIG GET *', 'DEBUG SLEEP 0', "EVAL 'return 1' 0", 'SHUTDOWN', 'KEYS']) {
                expect((await run('rw', query).expect(200)).body.success, query).toBe(false);
            }
            expect(await admin.dbsize()).toBeGreaterThan(9);
        });

        it('cuts a long reply at maxRows', async () => {
            const set = firstSet({ body: (await run('ro', 'LRANGE it_list 0 -1').expect(200)).body });
            expect(set.rowCount).toBe(1000);
            expect(set.truncated).toBe(true);
        });
    });

    describe('writes', () => {
        it('writes strings, hashes, lists and deletes with the commands the source allows', async () => {
            expect((await run('rw', 'SET it_w1 hello').expect(200)).body.success).toBe(true);
            expect(await admin.get('it_w1')).toBe('hello');
            await run('rw', 'HSET it_w2 a 1 b 2').expect(200);
            expect(await admin.hgetall('it_w2')).toEqual({ a: '1', b: '2' });
            await run('rw', 'RPUSH it_w3 x y z').expect(200);
            expect(await admin.lrange('it_w3', 0, -1)).toEqual(['x', 'y', 'z']);
            const del = (await run('rw', 'DEL it_w1 it_w2 it_w3').expect(200)).body;
            expect(del.success).toBe(true);
            expect(await admin.exists('it_w1', 'it_w2', 'it_w3')).toBe(0);
        });

        it('asks for confirmation, then runs the confirmed request', async () => {
            await admin.set('it_conf', 'x');
            const first = (await run('rw', 'DEL it_conf', { confirmWrites: true }).expect(200)).body;
            expect(first).toMatchObject({ success: false, errorCode: 'confirmation_required' });
            expect(first.confirmation.statements).toEqual([expect.objectContaining({ kind: expect.any(String) })]);
            expect(await admin.exists('it_conf')).toBe(1);
            const second = (await run('rw', 'DEL it_conf', { confirmationToken: first.confirmation.token }).expect(200)).body;
            expect(second.success).toBe(true);
            expect(await admin.exists('it_conf')).toBe(0);
        });

        it('refuses a write on the read-only source and leaves the data alone', async () => {
            for (const query of ['SET it_text changed', 'DEL it_text', 'HSET it_hash f0 changed', 'EXPIRE it_text 1', 'RPUSH it_list x']) {
                expect((await run('ro', query).expect(200)).body, query).toMatchObject({ success: false, errorCode: 'read_only' });
            }
            expect(await admin.get('it_text')).toBe('plain value');
            expect(await admin.llen('it_list')).toBe(3500);
            expect(await admin.hget('it_hash', 'f0')).toBe('v0');
        });
    });

    describe('policy on the restricted source', () => {
        it('lists and describes only the allowed keys', async () => {
            const seen: string[] = [];
            let cursor: string | undefined;
            do {
                const res = (await s.get(`/objects?source=restricted&size=50${cursor ? `&cursor=${cursor}` : ''}`).expect(200)).body;
                seen.push(...res.items.map((o: any) => o.name));
                cursor = res.nextCursor;
            } while (cursor);
            expect(seen.sort()).toEqual(['greeting', 'it_expiring', 'it_text', 'scores', 'user:1', 'user:2']);
            expect((await s.get('/objects/describe?source=restricted&object=counter')).status).toBe(404);
            expect((await browse('restricted', 'counter')).status).toBe(404);
        });

        it('refuses a command on a key outside allowedObjects', async () => {
            for (const query of ['GET counter', 'HGETALL it_hash', 'MGET greeting counter', 'SCAN 0 MATCH *', 'KEYS *']) {
                expect((await run('restricted', query).expect(200)).body.success, query).toBe(false);
            }
            expect((await run('restricted', 'GET counter').expect(200)).body.errorCode).toBe('object_not_allowed');
            expect((await run('restricted', 'GET greeting').expect(200)).body.success).toBe(true);
        });

        it('masks the column in browse and execute', async () => {
            const res = (await browse('restricted', 'scores').expect(200)).body;
            expect(res.columns).toEqual(['member', 'score']);
            expect(res.rows.map((r: any[]) => r[1])).toEqual(['***', '***', '***']);
            const exec = firstSet({ body: (await run('restricted', 'ZRANGE scores 0 -1 WITHSCORES').expect(200)).body });
            expect(exec.rows.map((r: any[]) => r[1])).toEqual(['***', '***', '***']);
            expect(exec.rows.map((r: any[]) => r[0])).toEqual(['ana', 'carol', 'bob']);
        });
    });

    describe('explain', () => {
        it('is not supported by this source', async () => {
            const res = (await s.post('/explain', { source: 'ro', query: 'GET greeting' }).expect(200)).body;
            expect(res).toMatchObject({ success: false, errorCode: 'not_supported' });
        });
    });

    describe('cancel and timeout', () => {
        // The commands this source runs all answer at once; a long read is a reply of many rows, so the guard is the row cap.
        it('answers 404 for a request id that is not running', async () => {
            await s.post('/cancel', { requestId: rid('none') }).expect(404);
        });

        it('a long reply does not hold a connection after the answer', async () => {
            await run('ro', 'LRANGE it_list 0 -1').expect(200);
            await sleep(200);
            const clients = (await admin.client('LIST')) as string;
            expect(clients.split('\n').filter((l) => /cmd=(lrange|scan|type)/.test(l) && !/cmd=client/.test(l)).length).toBe(0);
        });
    });

    describe('export', () => {
        it('exports a query as CSV, JSON and NDJSON, more rows than one chunk', async () => {
            const capped = startRealServer({
                language: DataExplorerLanguage.Redis,
                make: () => new RedisDataExplorerProvider({ connectionString: URL_! }),
                restricted: {},
                common: { maxRows: 5000 },
            });
            try {
                const body = { source: 'ro', query: 'LRANGE it_list 0 -1' };
                const csv = await capped.download({ ...body, format: 'csv' }).expect(200);
                expect(csv.headers['content-type']).toMatch(/csv/);
                const lines = textOf(csv).replace(/^﻿/, '').trim().split('\r\n');
                expect(lines).toHaveLength(3501);
                expect(lines[3500]).toMatch(/item 3500$/);
                const json = JSON.parse(textOf(await capped.download({ ...body, format: 'json' }).expect(200)));
                expect(json).toHaveLength(3500);
                const nd = textOf(await capped.download({ ...body, format: 'ndjson' }).expect(200)).trim().split('\n');
                expect(nd).toHaveLength(3500);
            } finally {
                capped.dispose();
            }
        });

        it('exports a whole key', async () => {
            const res = await s.download({ source: 'ro', object: 'it_hash', format: 'ndjson' }).expect(200);
            expect(textOf(res).trim().split('\n').length).toBeGreaterThan(0);
        });

        it('stops at the export row limit and says which limit it was', async () => {
            const capped = startRealServer({
                language: DataExplorerLanguage.Redis,
                make: () => new RedisDataExplorerProvider({ connectionString: URL_! }),
                restricted: {},
                common: { exportMaxRows: 1200, maxRows: 5000 },
            });
            try {
                const res = await capped.download({ source: 'ro', query: 'LRANGE it_list 0 -1', format: 'ndjson' }).expect(200);
                expect(res.headers['x-qcli-export-max-rows']).toBe('1200');
                expect(textOf(res).trim().split('\n')).toHaveLength(1200);
            } finally {
                capped.dispose();
            }
        });

        it('refuses to export a command that is not a read, on the writable source too', async () => {
            const res = await s.download({ source: 'rw', query: 'DEL it_text', format: 'csv' }).expect(200);
            expect(res.headers['content-type']).toMatch(/json/);
            expect(JSON.parse(textOf(res))).toMatchObject({ success: false, errorCode: 'not_supported' });
            expect(await admin.exists('it_text')).toBe(1);
        });
    });
});

// ── Access ──────────────────────────────────────────────────────────

describe.skipIf(!URL_)('access against a real Redis', () => {
    const USER = 'it_rel_ro';
    const PASSWORD = 'it_rel_pw';
    let admin: Redis;
    let s: RealServer;

    const urlFor = (user: string, password: string): string => {
        const url = new URL(URL_!);
        url.username = user;
        url.password = password;
        return url.toString();
    };

    beforeAll(async () => {
        admin = new Redis(URL_!);
        await admin.call('ACL', 'DELUSER', USER);
        // the account may read the keys user:* and read its own rules (without +acl|getuser it could not tell what it may do)
        await admin.call('ACL', 'SETUSER', USER, 'on', `>${PASSWORD}`, '~user:*', '+@read', '+acl|whoami', '+acl|getuser', '+info');
        s = startServerWith([
            { provider: new RedisDataExplorerProvider({ connectionString: URL_! }), options: { name: 'adm', language: DataExplorerLanguage.Redis } },
            { provider: new RedisDataExplorerProvider({ connectionString: urlFor(USER, PASSWORD) }), options: { name: 'ro', language: DataExplorerLanguage.Redis } },
            { provider: new RedisDataExplorerProvider({ connectionString: urlFor(USER, PASSWORD) }), options: { name: 'blind', language: DataExplorerLanguage.Redis } },
        ]);
    });

    afterAll(async () => {
        s?.dispose();
        if (admin) {
            await admin.call('ACL', 'DELUSER', USER).catch(() => undefined);
            admin.disconnect();
        }
    });

    it('has no diagram', async () => {
        const sources = (await s.get('/sources').expect(200)).body;
        expect(sources.find((x: any) => x.name === 'adm').capabilities).toMatchObject({ relations: false, access: true });
        expect((await s.get('/relations?source=adm').expect(400)).body.errorCode).toBe('not_supported');
    });

    it('describes the default user: +@all on every key', async () => {
        const res = (await s.get('/access?source=adm&refresh=true').expect(200)).body;
        expect(res.account).toEqual({ name: 'default', superuser: true });
        expect(res.server).toMatchObject({ product: 'Redis' });
        expect(res.summary).toEqual({ read: 'all', write: 'all', ddl: 'no', admin: 'yes' });
        expect(res.objects).toEqual({ items: [], total: 0 });
        expect(res.grants).toEqual(expect.arrayContaining(['keys: ~*', 'commands: +@all']));
    });

    it('describes an account with +@read on user:*: read some, write none', async () => {
        const res = (await s.get('/access?source=ro&refresh=true').expect(200)).body;
        expect(res.account).toEqual({ name: USER, superuser: false });
        expect(res.summary).toEqual({ read: 'some', write: 'none', ddl: 'no', admin: 'no' });
        expect(res.grants).toEqual(expect.arrayContaining(['keys: ~user:*']));
        expect(res.grants.find((g: string) => g.startsWith('commands:'))).toContain('+@read');
    });

    it('says unknown, with a note, for an account that may not read its own rules', async () => {
        await admin.call('ACL', 'SETUSER', USER, 'resetkeys', '~user:*', '-acl|getuser');
        const res = (await s.get('/access?source=blind&refresh=true').expect(200)).body;
        expect(res.account.name).toBe(USER);
        expect(res.summary).toEqual({ read: 'unknown', write: 'unknown', ddl: 'unknown', admin: 'unknown' });
        expect(res.notes[0]).toContain("Could not read the account's rules");
    });
});
