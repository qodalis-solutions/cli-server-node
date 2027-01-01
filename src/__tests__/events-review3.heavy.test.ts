/**
 * Heavy: the table of known paths of the response cache is bound at 10,000 paths (a constant of the middleware): filling it takes
 * 10,000 requests (`npm run test:heavy`; run before a release). The normal run fills 25 paths.
 */
import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { cached, settle } from './events-review3-cache';

describe('the response cache (22), at its bound', () => {
    it('the table of known paths never stops new paths from being cached', async () => {
        const { app, calls } = cached();
        // 10,000 distinct paths fill the table; the next path is still cached
        for (let i = 0; i < 10_000; i++) await request(app).get(`/api/p${i}`);
        await settle();
        await request(app).get('/api/late');
        await settle();
        const before = calls.n;
        expect((await request(app).get('/api/late')).headers['x-cache']).toBe('HIT');
        expect(calls.n).toBe(before);
    }, 120_000);
});
