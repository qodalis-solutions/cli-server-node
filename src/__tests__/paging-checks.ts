/** Shared checks for a paged list endpoint: total, first and last page, past the end, bounds, no overlap, the answer without `page`. */
import request from 'supertest';
import { expect } from 'vitest';

type App = Parameters<typeof request>[0];

export interface PagingCheck {
    app: App;
    /** The list's URL, with its filters (a query string is allowed). */
    url: string;
    /** How many rows the list holds with those filters. */
    total: number;
    headers?: Record<string, string>;
    /** An identity of a row, to see that pages do not overlap. */
    idOf?: (row: any) => string;
    /** The answer without `page` (the compatibility answer): its status and a check of the body. */
    compat?: (body: any) => void;
}

export async function expectPaged(c: PagingCheck): Promise<void> {
    const get = (qs: string) => request(c.app).get(`${c.url}${qs ? (c.url.includes('?') ? '&' : '?') + qs : ''}`).set(c.headers ?? {});
    const idOf = c.idOf ?? ((row: any) => JSON.stringify(row));
    const label = c.url;
    const first = await get('page=1&size=2');
    expect([label, first.status]).toEqual([label, 200]);
    expect([label, first.body.total, first.body.items.length]).toEqual([label, c.total, Math.min(2, c.total)]);
    const lastPage = Math.max(1, Math.ceil(c.total / 2));
    const last = await get(`page=${lastPage}&size=2`);
    expect([label, last.body.items.length, last.body.total]).toEqual([label, c.total - (lastPage - 1) * 2, c.total]);
    const beyond = await get(`page=${lastPage + 1}&size=2`);
    expect([label, beyond.status, beyond.body.items.length, beyond.body.total]).toEqual([label, 200, 0, c.total]);
    const seen: string[] = [];
    for (let p = 1; p <= lastPage; p++) seen.push(...(await get(`page=${p}&size=2`)).body.items.map(idOf));
    expect([label, new Set(seen).size, seen.length]).toEqual([label, c.total, c.total]);
    expect((await get('page=1&size=100')).status).toBe(200);
    for (const bad of ['size=101', 'size=0', 'size=-1', 'size=x', 'size=1.5', 'page=0', 'page=-2', 'page=x']) {
        const res = await get(`page=1&${bad}`.replace('page=1&page', 'page'));
        expect([label, bad, res.status]).toEqual([label, bad, 400]);
        expect(res.body.field).toBe(bad.split('=')[0]);
    }
    expect([label, (await get('page=1')).body.items.length]).toEqual([label, Math.min(20, c.total)]);
    if (c.compat) {
        const plain = await get('');
        expect([label, plain.status]).toEqual([label, 200]);
        c.compat(plain.body);
    }
}
