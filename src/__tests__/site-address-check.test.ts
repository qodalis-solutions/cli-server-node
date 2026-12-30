/** POST /sites/address-check: the rules of the save path, answered without saving. */
import { afterEach, describe, expect, it } from 'vitest';
import { api, startSite, STORES, type Harness } from './site/site-test-helpers';

describe.each(STORES)('site: address check (%s)', (kind) => {
    let h: Harness;
    afterEach(async () => h?.dispose());
    const start = async () => {
        h = await startSite(kind);
        return api(h);
    };

    it('accepts a free path and answers the address on this server', async () => {
        const a = await start();
        const res = await a.post('/sites/address-check', { pathPrefix: '/blog', hosts: [] });
        expect(res.status).toBe(200);
        expect(res.body.ok).toBe(true);
        expect(res.body.errors).toEqual([]);
        expect(res.body.addresses).toHaveLength(1);
        expect(res.body.addresses[0]).toMatchObject({ state: 'served' });
        expect(res.body.addresses[0].url).toMatch(/^http:\/\/[^/]+\/blog$/);
        // The root of the server
        expect((await a.post('/sites/address-check', { pathPrefix: '' })).body.addresses[0].url).toMatch(/^http:\/\/[^/]+\/$/);
    });

    it('reports the same invalid values as the save path, with the field and the code', async () => {
        const a = await start();
        const reserved = await a.post('/sites/address-check', { pathPrefix: '/qd' });
        expect(reserved.body.ok).toBe(false);
        expect(reserved.body.errors[0]).toMatchObject({ field: 'pathPrefix', code: 'reserved_prefix' });
        expect((await a.post('/sites/address-check', { pathPrefix: '/Bad Path' })).body.errors[0]).toMatchObject({ field: 'pathPrefix', code: 'invalid' });
        expect((await a.post('/sites/address-check', { pathPrefix: '/a', hosts: ['not a host'] })).body.errors[0]).toMatchObject({ field: 'hosts', code: 'invalid' });
        const both = await a.post('/sites/address-check', { pathPrefix: '/api', hosts: ['x y'] });
        expect(both.body.errors.map((e: any) => e.field).sort()).toEqual(['hosts', 'pathPrefix']);
        expect(both.body.addresses).toEqual([]);
        // The save path says the same for the same values
        expect((await a.post('/sites', { name: 'X', pathPrefix: '/qd' })).body.code).toBe('reserved_prefix');
    });

    it('names the site that has the address, and leaves the site being edited out', async () => {
        const a = await start();
        const first = await a.site({ name: 'First', pathPrefix: '/a', hosts: ['a.example.com'] });
        const taken = await a.post('/sites/address-check', { pathPrefix: '/a', hosts: ['a.example.com', 'b.example.com'] });
        expect(taken.body.ok).toBe(false);
        expect(taken.body.errors[0]).toMatchObject({ field: 'pathPrefix', code: 'address_taken' });
        expect(taken.body.errors[0].message).toContain('First');
        expect(taken.body.addresses.find((x: any) => x.host === 'a.example.com')).toMatchObject({ state: 'taken', takenBy: { id: first.id, name: 'First' } });
        expect(taken.body.addresses.find((x: any) => x.host === 'b.example.com').state).not.toBe('taken');
        // Editing the first site itself: no clash
        expect((await a.post('/sites/address-check', { siteId: first.id, pathPrefix: '/a', hosts: ['a.example.com'] })).body.ok).toBe(true);
        // Another prefix on the same host is free
        expect((await a.post('/sites/address-check', { pathPrefix: '/other', hosts: ['a.example.com'] })).body.ok).toBe(true);
    });

    it('says when the server does not accept a host name yet (a server without sign-in)', async () => {
        const a = await start();
        const res = await a.post('/sites/address-check', { pathPrefix: '', hosts: ['site.example.org', 'localhost'] });
        expect(res.body.ok).toBe(true);
        const byHost = Object.fromEntries(res.body.addresses.map((x: any) => [x.host, x]));
        expect(byHost['site.example.org']).toMatchObject({ state: 'host_not_allowed', url: 'https://site.example.org/' });
        expect(byHost['localhost'].state).toBe('served');
    });

    it('is 404 for an unknown site and 400 for a body that is not an object; saves nothing', async () => {
        const a = await start();
        expect((await a.post('/sites/address-check', { siteId: 'nope', pathPrefix: '/a' })).status).toBe(404);
        expect((await a.post('/sites/address-check', [1] as any)).status).toBe(400);
        expect((await a.get('/sites')).body.total).toBe(0);
    });
});
