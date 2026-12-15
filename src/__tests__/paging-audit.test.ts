/** Paging of the audit log: filters plus q, newest first, { items, total }; the array without page; a store without count. */
import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { InMemoryAuditStore } from '../../plugins/audit/in-memory-audit-store';
import { createAuditController } from '../../plugins/audit/cli-audit-controller';
import { expectPaged } from './paging-checks';

async function app(withCount = true) {
    const store = new InMemoryAuditStore();
    for (let i = 0; i < 7; i++) await store.log({ timestamp: 1000 + i, event: i % 2 ? 'user_created' : 'login', username: `user${i}`, actor: 'root', details: `detail number ${i}` });
    const target: any = withCount ? store : Object.create(store, { count: { value: undefined } });
    const a = express();
    a.use('/audit', createAuditController(target));
    return a;
}

describe('audit pages', () => {
    it.each([true, false])('filters, q and newest first (store count: %s)', async (withCount) => {
        const a = await app(withCount);
        await expectPaged({ app: a, url: '/audit', total: 7, idOf: (e) => e.id, compat: (body) => expect(Array.isArray(body) && body.length === 7).toBe(true) });
        expect((await request(a).get('/audit?page=1&size=100')).body.items.map((e: any) => e.timestamp)).toEqual([1006, 1005, 1004, 1003, 1002, 1001, 1000]);
        await expectPaged({ app: a, url: '/audit?event=LOGIN', total: 4, idOf: (e) => e.id });
        await expectPaged({ app: a, url: '/audit?q=NUMBER%203', total: 1, idOf: (e) => e.id });
        await expectPaged({ app: a, url: '/audit?q=user&actor=root&from=1002&to=1006', total: 4, idOf: (e) => e.id });
        expect((await request(a).get('/audit?page=1&q=none')).body).toEqual({ items: [], total: 0 });
        expect((await request(a).get('/audit?page=1&from=bad')).status).toBe(400);
        // limit/offset keep working without page
        expect((await request(a).get('/audit?limit=2&offset=1')).body.map((e: any) => e.timestamp)).toEqual([1005, 1004]);
    });

    it.each([true, false])('GET /audit/stats counts the whole range by bucket and by event (store statistics: %s)', async (withStats) => {
        const a = await app(withStats);
        const res = (await request(a).get('/audit/stats?from=1000&to=1007&buckets=7')).body;
        expect(res.total).toBe(7);
        expect(res.buckets.map((b: any) => b.count)).toEqual([1, 1, 1, 1, 1, 1, 1]);
        expect(res.buckets[0].start).toBe(new Date(1000).toISOString());
        expect(res.buckets[6].end).toBe(new Date(1007).toISOString());
        expect(res.byEvent).toEqual([{ event: 'login', count: 4 }, { event: 'user_created', count: 3 }]);
        expect([res.byActor, res.actors]).toEqual([[{ actor: 'root', count: 7 }], 1]);
        expect([res.oldest, res.newest]).toEqual([1000, 1006]);
        expect(res.buckets[0].byEvent).toEqual([{ event: 'login', count: 1 }]);
        expect(res.buckets[1].byEvent).toEqual([{ event: 'user_created', count: 1 }]);
        const two = (await request(a).get('/audit/stats?from=1000&to=1007&buckets=2')).body;
        expect(two.buckets.map((b: any) => b.count)).toEqual([3, 4]);
        expect(two.buckets[1].byEvent).toEqual([{ event: 'login', count: 2 }, { event: 'user_created', count: 2 }]);
        const none = (await request(a).get('/audit/stats?from=1000&to=1007&q=zzz')).body;
        expect([none.total, none.oldest, none.newest, none.buckets[0].byEvent]).toEqual([0, null, null, []]);
        const filtered = (await request(a).get('/audit/stats?from=1000&to=1007&buckets=1&event=login&q=number')).body;
        expect([filtered.total, filtered.buckets[0].count, filtered.byEvent]).toEqual([4, 4, [{ event: 'login', count: 4 }]]);
        expect((await request(a).get('/audit/stats?from=1002&to=1004&buckets=2')).body.total).toBe(2);
        expect((await request(a).get('/audit/stats?buckets=201')).status).toBe(400);
        expect((await request(a).get('/audit/stats?from=1007&to=1000')).status).toBe(400);
        // actors: top 20 by count, the distinct number counts all, entries without an actor are left out
        const many = new InMemoryAuditStore();
        for (let i = 0; i < 25; i++) for (let k = 0; k <= i; k++) await many.log({ timestamp: 2000, event: 'e', username: 'u', actor: `a${String(i).padStart(2, '0')}` });
        await many.log({ timestamp: 2000, event: 'e', username: 'u' });
        const m = express();
        m.use('/audit', createAuditController(many));
        const actors = (await request(m).get('/audit/stats?from=2000&to=2001&buckets=1')).body;
        expect([actors.actors, actors.byActor.length, actors.byActor[0], actors.byActor[19]]).toEqual([25, 20, { actor: 'a24', count: 25 }, { actor: 'a05', count: 6 }]);
        // no cap of 1000 entries: more than a chunk
        const big = new InMemoryAuditStore(5000);
        for (let i = 0; i < 2500; i++) await big.log({ timestamp: 5000 + (i % 10), event: 'e', username: 'u' });
        const b = express();
        b.use('/audit', createAuditController(big));
        expect((await request(b).get('/audit/stats?from=5000&to=5010&buckets=10')).body.total).toBe(2500);
    });
});
