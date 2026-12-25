/** Every cache the server holds is listed and managed through the same routes and command (contract 24.1). */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createCliServer } from '../create-cli-server';
import { V1, protect, runCommand } from './command-test-helpers';

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const closers: Array<() => void> = [];
afterEach(() => {
    for (const c of closers.splice(0)) c();
});

async function rig() {
    const cli = createCliServer({});
    const { plugin, tokens } = await protect(cli, { manager: ['cache:read', 'cache:manage', 'commands:execute'] } as never);
    closers.push(() => plugin.dispose());
    await cli.cache.set('demo:a', { n: 1 });
    await cli.cache.local.set('mine:x', { secret: 'no' });
    await cli.cache.local.set('users:principal:abc', { permissions: ['*'] });
    await cli.cache.set('users:principal:def', { permissions: ['*'] });
    await cli.cache.set('http:/x|token:7', { body: 'private' });
    return { cli, tokens, get: (path: string) => request(cli.app).get(`${V1}/cache/${path}`).set(bearer(tokens.manager)) };
}

describe('private entries of a plugin namespace', () => {
    it('a per-token answer kept by the public API (key public-api:http:...|token:<id>) is private in every store', async () => {
        const { get, cli } = await rig();
        await cli.cache.set('public-api:http:GET:h:/v1/rates?|token:tok-9', { body: 'SECRET-TOKEN-9' });
        const body = (await get(`entry?key=${encodeURIComponent('public-api:http:GET:h:/v1/rates?|token:tok-9')}`).expect(200)).body;
        expect(body).toMatchObject({ private: true, value: '' });
        expect(JSON.stringify(body)).not.toContain('SECRET');
    });
});

describe('the stores of the cache (contract 24.1)', () => {
    it('stats lists main and local, each with its numbers, and no namespace carries the (local) suffix', async () => {
        const { get } = await rig();
        const stats = (await get('stats').expect(200)).body;
        expect(stats.stores.map((s: { id: string }) => s.id)).toEqual(['main', 'local']);
        expect(stats.stores[0]).toMatchObject({ id: 'main', kind: 'memory', shared: false, lists: true });
        expect(stats.stores[1]).toMatchObject({ id: 'local', kind: 'memory', shared: false, lists: true });
        expect(typeof stats.stores[1].entries).toBe('number');
        expect(stats.namespaces.some((n: { name: string }) => n.name.includes('(local)'))).toBe(false);
        const local = (await get('stats?store=local').expect(200)).body;
        expect(local.namespaces.map((n: { name: string }) => n.name)).toEqual(['mine', 'users']);
        expect(local.stores.length).toBe(2);
    });

    it('keys, entry, delete and clear work on the local store like on main; an unknown store is 400 unknown_store', async () => {
        const { get, cli, tokens } = await rig();
        expect((await get('keys?store=local&namespace=mine').expect(200)).body.items.map((k: { key: string }) => k.key)).toEqual(['mine:x']);
        expect((await get('entry?store=local&key=mine:x').expect(200)).body.value).toBe('{"secret":"no"}');
        expect((await get('entry?key=mine:x')).status).toBe(404);
        expect((await get('stats?store=nope')).body).toMatchObject({ code: 'unknown_store' });
        expect((await get('keys?store=nope')).status).toBe(400);
        const clear = (body: object) => request(cli.app).post(`${V1}/cache/clear`).set(bearer(tokens.manager)).send(body);
        expect((await clear({ store: 'nope', all: true })).body).toMatchObject({ code: 'unknown_store' });
        expect((await clear({ store: 'local', namespace: 'mine' })).body).toEqual({ deleted: 1 });
        expect(await cli.cache.local.get('mine:x')).toBeUndefined();
        expect(await cli.cache.get('demo:a')).toEqual({ n: 1 }); // main untouched
        expect((await clear({ store: 'local', all: true })).body.deleted).toBeGreaterThanOrEqual(1);
        expect(await cli.cache.get('demo:a')).toEqual({ n: 1 });
    });

    it('a principal (users namespace) and a per-token answer answer {private, size} in every store, by route and by command, and the value never appears', async () => {
        const { get, cli, tokens } = await rig();
        for (const [store, key] of [['local', 'users:principal:abc'], ['main', 'users:principal:def'], ['main', 'http:/x|token:7']] as const) {
            const body = (await get(`entry?store=${store}&key=${encodeURIComponent(key)}`).expect(200)).body;
            expect(body).toMatchObject({ private: true, value: '' });
            expect(body.size).toBeGreaterThan(0);
            expect(JSON.stringify(body)).not.toContain('permissions');
            expect(JSON.stringify(body)).not.toContain('private"}');
            const out = JSON.stringify(await runCommand(cli, `cache get ${key} --store ${store}`, tokens.manager));
            expect(out).not.toContain('permissions');
            expect(out).not.toContain('"*"');
        }
    });

    it('the cache command takes --store: stats, keys, get and clear', async () => {
        const { cli, tokens } = await rig();
        const run = async (line: string) => JSON.stringify(await runCommand(cli, line, tokens.manager));
        expect(await run('cache keys --store local --namespace mine')).toContain('mine:x');
        expect(await run('cache keys --store local --namespace mine')).not.toContain('demo:a');
        expect(await run('cache stats --store nope')).toContain('unknown store');
        expect(await run('cache clear --store local --namespace mine --yes')).toContain('Deleted 1');
        expect(await cli.cache.get('demo:a')).toEqual({ n: 1 });
    });
});

describe('private flag on the keys list', () => {
    it('items of /cache/keys carry private: true for users: keys and per-token answers, and nothing for the others', async () => {
        const { get } = await rig();
        const main = (await get('keys?size=100').expect(200)).body.items as Array<{ key: string; private?: boolean }>;
        expect(main.find((k) => k.key === 'users:principal:def')?.private).toBe(true);
        expect(main.find((k) => k.key === 'http:/x|token:7')?.private).toBe(true);
        expect(main.find((k) => k.key === 'demo:a')?.private).toBeUndefined();
        const local = (await get('keys?store=local&size=100').expect(200)).body.items as Array<{ key: string; private?: boolean }>;
        expect(local.find((k) => k.key === 'users:principal:abc')?.private).toBe(true);
    });
});
