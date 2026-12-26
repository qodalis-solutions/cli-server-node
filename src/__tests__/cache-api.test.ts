/** The cache API and the `cache` command (contract section 14): permissions, stats, keys, entry, clear, audit. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createCliServer } from '../create-cli-server';
import { V1, protect, runCommand, subPermissions } from './command-test-helpers';

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const closers: Array<() => void> = [];
afterEach(() => {
    for (const c of closers.splice(0)) c();
});

async function rig() {
    const cli = createCliServer({});
    const audit: Array<Record<string, unknown>> = [];
    cli.builder.setConfigAuditStore({ log: async (entry: unknown) => void audit.push(entry as never) } as never);
    const { plugin, tokens } = await protect(cli, { reader: ['cache:read', 'commands:execute'], manager: ['cache:read', 'cache:manage', 'commands:execute'], nobody: ['commands:execute', 'admin:access'] });
    closers.push(() => plugin.dispose());
    await cli.cache.set('demo:a', { n: 1 }, { tags: ['t1'] });
    await cli.cache.set('demo:b', 'x'.repeat(5000));
    await cli.cache.set('other:c', [1, 2, 3], { tags: ['t1', 't2'] });
    await cli.cache.set('plain', true);
    await cli.cache.get('demo:a');
    await cli.cache.get('demo:missing');
    return { cli, tokens, audit };
}

describe('GET /cache/stats and /cache/keys', () => {
    it('stats: backend, shared, lists, sizes, limits, defaultTtl and the counters per namespace sorted by name; keys sorted, filtered, paged; both need cache:read', async () => {
        const { cli, tokens } = await rig();
        expect((await request(cli.app).get(`${V1}/cache/stats`).set(bearer(tokens.nobody))).status).toBe(403);
        const stats = (await request(cli.app).get(`${V1}/cache/stats`).set(bearer(tokens.reader)).expect(200)).body;
        expect(stats).toMatchObject({ backend: 'memory', shared: false, lists: true, defaultTtl: 300, maxEntries: 10000, maxBytes: 67108864 });
        // the users plugin keeps resolved principals in its namespace
        expect(stats.namespaces.map((n: { name: string }) => n.name)).toEqual(['default', 'demo', 'other']);
        expect(stats.namespaces.find((n: { name: string }) => n.name === 'demo')).toMatchObject({ entries: 2, hits: 1, misses: 1, sets: 2, evictions: 0, rejected: 0, factoryCount: 0, factoryMs: 0 });
        const keys = (await request(cli.app).get(`${V1}/cache/keys?namespace=demo&size=1`).set(bearer(tokens.reader)).expect(200)).body;
        expect(keys.total).toBe(2);
        expect(keys.items.map((k: { key: string }) => k.key)).toEqual(['demo:a']);
        expect(keys.items[0]).toMatchObject({ bytes: 7, tags: ['t1'] });
        expect(keys.items[0].expiresAt).toMatch(/^\d{4}-/);
        expect((await request(cli.app).get(`${V1}/cache/keys?q=PLAIN`).set(bearer(tokens.reader))).body.items.map((k: { key: string }) => k.key)).toEqual(['plain']);
        expect((await request(cli.app).get(`${V1}/cache/keys?namespace=default`).set(bearer(tokens.reader))).body.items.map((k: { key: string }) => k.key)).toEqual(['plain']);
        expect((await request(cli.app).get(`${V1}/cache/keys?size=101`).set(bearer(tokens.reader))).status).toBe(400);
    });
});

describe('GET /cache/entry and POST /cache/clear', () => {
    it('entry shows the value (cut at 4,096 characters) and needs cache:manage; 404 for an unknown key; 400 without a key', async () => {
        const { cli, tokens } = await rig();
        expect((await request(cli.app).get(`${V1}/cache/entry?key=demo:a`).set(bearer(tokens.reader))).status).toBe(403);
        const entry = (await request(cli.app).get(`${V1}/cache/entry?key=demo:a`).set(bearer(tokens.manager)).expect(200)).body;
        expect(entry).toMatchObject({ key: 'demo:a', bytes: 7, tags: ['t1'], value: '{"n":1}' });
        expect(entry.truncated).toBeUndefined();
        const big = (await request(cli.app).get(`${V1}/cache/entry?key=demo:b`).set(bearer(tokens.manager)).expect(200)).body;
        expect(big.value).toHaveLength(4096);
        expect(big.truncated).toBe(true);
        expect((await request(cli.app).get(`${V1}/cache/entry?key=nope`).set(bearer(tokens.manager))).body).toMatchObject({ code: 'not_found' });
        expect((await request(cli.app).get(`${V1}/cache/entry`).set(bearer(tokens.manager))).status).toBe(400);
    });

    it('an answer kept for one token is private: the entry route and the command show that it exists and its size, never its value (contract 22)', async () => {
        const { cli, tokens } = await rig();
        const key = 'http:GET:h:/v1/rates?|token:tok-1';
        await cli.cache.set(key, { status: 200, body: 'SECRET-OF-TOKEN-1' }, { tags: ['rates'] });
        const entry = (await request(cli.app).get(`${V1}/cache/entry?key=${encodeURIComponent(key)}`).set(bearer(tokens.manager)).expect(200)).body;
        expect(entry).toMatchObject({ key, private: true, value: '' });
        expect(entry.size).toBeGreaterThan(10);
        expect(JSON.stringify(entry)).not.toContain('SECRET');
        const shown = await runCommand(cli, `cache get "${key}"`, tokens.manager);
        expect(JSON.stringify(shown)).not.toContain('SECRET');
    });

    it('a private namespace shows key, size, expiry and tags, never the value: the entry route, the command and the keys list (contract 36)', async () => {
        const { cli, tokens } = await rig();
        const secrets = cli.cache.namespace('vault', { private: true });
        await secrets.set('k1', { token: 'SECRET-IN-VAULT' }, { tags: ['t'] });
        const entry = (await request(cli.app).get(`${V1}/cache/entry?key=vault:k1`).set(bearer(tokens.manager)).expect(200)).body;
        expect(entry).toMatchObject({ key: 'vault:k1', private: true, tags: ['vault:t'] });
        expect(entry.size).toBeGreaterThan(10);
        expect(entry.expiresAt).toMatch(/^\d{4}-/);
        expect(entry.value === undefined || entry.value === '').toBe(true);
        expect(JSON.stringify(entry)).not.toContain('SECRET');
        const keys = (await request(cli.app).get(`${V1}/cache/keys?namespace=vault`).set(bearer(tokens.reader)).expect(200)).body;
        expect(keys.items[0]).toMatchObject({ key: 'vault:k1', private: true });
        const shown = await runCommand(cli, 'cache get vault:k1', tokens.manager);
        expect(JSON.stringify(shown)).not.toContain('SECRET');
        expect(JSON.stringify(shown)).toContain('private');
        // a nested namespace of a private one is private too, and the step results of the flows plugin are
        await cli.cache.namespace('flows.steps').set('f:1', { auth: 'SECRET-STEP' });
        expect(JSON.stringify((await request(cli.app).get(`${V1}/cache/entry?key=${encodeURIComponent('flows.steps:f:1')}`).set(bearer(tokens.manager)).expect(200)).body)).not.toContain('SECRET');
        await secrets.namespace('inner').set('x', 'SECRET-INNER');
        expect(JSON.stringify((await request(cli.app).get(`${V1}/cache/entry?key=vault:inner:x`).set(bearer(tokens.manager)).expect(200)).body)).not.toContain('SECRET');
    });

    it('clear takes exactly one of key, tag, namespace and all; it needs cache:manage and is audited with what was cleared', async () => {
        const { cli, tokens, audit } = await rig();
        const clear = (token: string, body: object) => request(cli.app).post(`${V1}/cache/clear`).set(bearer(token)).send(body);
        expect((await clear(tokens.reader, { all: true })).status).toBe(403);
        expect((await clear(tokens.manager, {})).body).toMatchObject({ code: 'invalid_request' });
        expect((await clear(tokens.manager, { key: 'a', tag: 'b' })).status).toBe(400);
        expect((await clear(tokens.manager, { all: false })).status).toBe(400);
        expect((await clear(tokens.manager, { key: 'demo:a' })).body).toEqual({ deleted: 1 });
        expect((await clear(tokens.manager, { key: 'demo:a' })).body).toEqual({ deleted: 0 });
        expect((await clear(tokens.manager, { tag: 't1' })).body).toEqual({ deleted: 1 });
        expect((await clear(tokens.manager, { namespace: 'demo' })).body).toEqual({ deleted: 1 });
        expect((await clear(tokens.manager, { all: true })).body.deleted).toBeGreaterThanOrEqual(1);
        expect((await cli.cache.statistics()).entries).toBe(0);
        const clears = audit.filter((a) => a.event === 'cache.clear');
        expect(clears.map((a) => a.details)).toEqual(['key demo:a: 1 deleted', 'key demo:a: 0 deleted', 'tag t1: 1 deleted', 'namespace demo: 1 deleted', expect.stringMatching(/^everything: \d+ deleted$/)]);
        expect(clears[0]).toMatchObject({ username: 'manager', actor: 'manager' });
    });
});

describe('the cache command', () => {
    it('sub-commands and their permissions; stats, keys and get print; clear needs --yes and is audited', async () => {
        const { cli, tokens, audit } = await rig();
        expect(subPermissions(cli, 'cache')).toEqual({ stats: ['cache:read'], keys: ['cache:read'], get: ['cache:manage'], clear: ['cache:manage'] });
        expect((await runCommand(cli, 'cache stats', tokens.nobody)).exitCode).not.toBe(0);
        expect((await runCommand(cli, 'cache', tokens.nobody)).text).toContain('forbidden');
        const stats = await runCommand(cli, 'cache stats', tokens.reader);
        expect(stats.exitCode).toBe(0);
        expect(stats.plain).toContain('Backend memory');
        expect(stats.plain).toContain('demo');
        expect((await runCommand(cli, 'cache stats --namespace other', tokens.reader)).plain).not.toContain('demo ');
        const keys = await runCommand(cli, 'cache keys --namespace demo', tokens.reader);
        expect(keys.plain).toContain('demo:a');
        expect(keys.plain).toContain('2 key(s)');
        expect((await runCommand(cli, 'cache get demo:a', tokens.reader)).exitCode).not.toBe(0);
        const got = await runCommand(cli, 'cache get demo:a', tokens.manager);
        expect(got.plain).toContain('{"n":1}');
        expect((await runCommand(cli, 'cache get nope', tokens.manager)).exitCode).toBe(1);
        const noYes = await runCommand(cli, 'cache clear --tag t1', tokens.manager);
        expect(noYes.exitCode).toBe(1);
        expect((await cli.cache.keys('demo', '', 1, 10)).total + (await cli.cache.keys('other', '', 1, 10)).total + (await cli.cache.keys('default', '', 1, 10)).total).toBe(4);
        expect((await runCommand(cli, 'cache clear --tag t1 --key x --yes', tokens.manager)).exitCode).toBe(1);
        const cleared = await runCommand(cli, 'cache clear --tag t1 --yes', tokens.manager);
        expect(cleared.exitCode).toBe(0);
        expect(cleared.plain).toContain('Deleted 2');
        expect(audit.find((a) => a.event === 'cache.clear')).toMatchObject({ details: 'tag t1: 2 deleted', username: 'manager' });
    });
});

describe('an unprotected server', () => {
    it('an anonymous caller may read stats but not values or clearing, unless allowAnonymousAdmin', async () => {
        const cli = createCliServer({});
        await cli.cache.set('a:b', 1);
        expect((await request(cli.app).get(`${V1}/cache/stats`)).status).toBe(200);
        expect((await request(cli.app).get(`${V1}/cache/entry?key=a:b`)).status).toBe(403);
        expect((await request(cli.app).post(`${V1}/cache/clear`).send({ all: true })).status).toBe(403);
        const open = createCliServer({ allowAnonymousAdmin: true });
        await open.cache.set('a:b', 1);
        expect((await request(open.app).get(`${V1}/cache/entry?key=a:b`)).body.value).toBe('1');
        expect((await request(open.app).post(`${V1}/cache/clear`).send({ all: true })).body).toEqual({ deleted: 1 });
    });
});
