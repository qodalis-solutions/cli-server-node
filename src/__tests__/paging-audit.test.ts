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
});
