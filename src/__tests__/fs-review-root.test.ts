/** Review 2026-12-30, M2: the root `/` cannot be deleted on any storage. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import { appFor, makeHarness, Harness, StorageKind } from './fs-contract-harness';

describe.each(['in-memory', 'json', 'sqlite'] as StorageKind[])('delete of the root (%s storage)', (kind) => {
    let h: Harness;
    const app = () => appFor(h).app;
    beforeEach(async () => {
        h = await makeHarness(kind);
        await h.put('a/x.txt', 'x');
    });
    afterEach(() => h.cleanup());

    it('m2: DELETE /rm of the root is 400 invalid_target and /rm batch too', async () => {
        const one = await request(app()).delete('/fs/rm').query({ path: '/' });
        expect([one.status, one.body.code]).toEqual([400, 'invalid_target']);
        const many = await request(app()).post('/fs/rm').send({ paths: ['/'] });
        expect(many.status).toBe(400);
        expect(many.body.results[0].code).toBe('invalid_target');
        expect((await h.provider.list('/')).length).toBeGreaterThan(0);
    });
});
