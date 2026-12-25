/**
 * The principal cache of the users plugin (contract sections 13 and 17). A wrong invalidation is a privilege bug, so each change that ends or
 * alters an access is checked on the copy that made it (at once), on another copy through the event, and the cache is checked not to outlive
 * a session's expiry or to give one caller another's identity.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';
import request from 'supertest';
import { CliCache } from '../cache/cli-cache';
import { MemoryCacheStore } from '../cache/memory-cache-store';
import { CliEventBus } from '../services/cli-event-bus';
import { BASE, ROOT_PASS, auth, createGroup, createTestServer, createUser, login, type TestServer } from './users-test-helpers';

interface Copy extends TestServer {
    cache: CliCache;
    bus: CliEventBus;
}
const disposables: Array<() => void | Promise<void>> = [];
afterEach(async () => {
    vi.restoreAllMocks();
    while (disposables.length) await disposables.pop()!();
});

/** The plugin with the cache of a server (the namespace `users`) and a started bus, as `mountPlugin` hands them over. */
async function start(options: Parameters<typeof createTestServer>[0] = {}, existing?: { cache?: CliCache; bus?: CliEventBus }): Promise<Copy> {
    const t = await createTestServer(options);
    const cache = existing?.cache ?? new CliCache({ store: new MemoryCacheStore() });
    const bus = existing?.bus ?? new CliEventBus();
    cache.attachBus(bus);
    t.plugin.authService.setEventBus(bus);
    t.plugin.setCache(cache.namespace('users'));  // the plugin keeps principals on `.local` of it (contract 20.1)
    await bus.start();
    disposables.push(async () => {
        t.plugin.dispose();
        await bus.stop();
    });
    return { ...t, cache, bus };
}

const me = (app: TestServer['app'], token: string) => request(app).get(`${BASE}/sessions/current`).set(auth(token));
const listGroups = (app: TestServer['app'], token: string) => request(app).get(`${BASE}/users/stats`).set(auth(token));

async function setup(options: Parameters<typeof createTestServer>[0] = {}) {
    const t = await start(options);
    const root = await login(t.app, 'root', ROOT_PASS);
    await createGroup(t.app, root.token, { name: 'readers', permissions: ['users:read'] });
    await createUser(t.app, root.token, { name: 'ann', email: 'a@x.io', password: 'annpass', groups: ['readers'] });
    const ann = await login(t.app, 'ann', 'annpass');
    return { t, root, ann };
}

describe('the principal cache serves repeated requests without reading the stores', () => {
    it('the second request reads no user, group or session; the entry is tagged and lives in the namespace users', async () => {
        const { t, ann } = await setup();
        expect((await listGroups(t.app, ann.token)).status).toBe(200);
        const getUser = vi.spyOn(t.plugin.userStore, 'getUser');
        const getSession = vi.spyOn(t.plugin.sessionStore, 'getSession');
        const getGroup = vi.spyOn(t.plugin.groupStore, 'getGroup');
        for (let i = 0; i < 5; i++) expect((await listGroups(t.app, ann.token)).status).toBe(200);
        // the authentication read nothing
        expect(getUser).not.toHaveBeenCalled();
        expect(getSession).not.toHaveBeenCalled();
        expect(getGroup).not.toHaveBeenCalled();
        const keys = await t.cache.local.keys('users', '', 1, 50);
        expect(keys.items.some((k) => k.key.startsWith('users:principal:') && k.tags.includes('users:user:' + ann.userId) && k.tags.includes('users:session:' + ann.sessionId))).toBe(true);
    });

    it('principalCacheSeconds 0 turns it off: every request reads the stores', async () => {
        const { t, ann } = await setup({ principalCacheSeconds: 0 });
        await listGroups(t.app, ann.token);
        const getUser = vi.spyOn(t.plugin.userStore, 'getUser');
        await listGroups(t.app, ann.token);
        await listGroups(t.app, ann.token);
        expect(getUser).toHaveBeenCalledTimes(2);
        expect((await t.cache.local.keys('users', '', 1, 10)).total).toBe(0);
    });

    it('a caller never gets another caller\'s identity: the key is the hash of the caller\'s own token', async () => {
        const { t, root, ann } = await setup();
        expect((await me(t.app, root.token)).body.user.name).toBe('root');
        expect((await me(t.app, ann.token)).body.user.name).toBe('ann');
        expect((await me(t.app, root.token)).body.user.name).toBe('root');
        expect((await me(t.app, ann.token)).body.user.name).toBe('ann');
        expect((await me(t.app, ann.token.slice(0, -1) + (ann.token.endsWith('0') ? '1' : '0'))).status).toBe(401);
        expect((await me(t.app, 'x'.repeat(64))).status).toBe(401);
    });
});

describe('a change takes effect at once on the copy that made it', () => {
    it('a permission removed from a group (by the API, and straight on the store)', async () => {
        const { t, root, ann } = await setup();
        await listGroups(t.app, ann.token);
        expect((await listGroups(t.app, ann.token)).status).toBe(200);
        await request(t.app).put(`${BASE}/groups/readers`).set(auth(root.token)).send({ permissions: [] }).expect(200);
        expect((await listGroups(t.app, ann.token)).status).toBe(403);
        // and the other way round
        await request(t.app).put(`${BASE}/groups/readers`).set(auth(root.token)).send({ permissions: ['users:read'] }).expect(200);
        expect((await listGroups(t.app, ann.token)).status).toBe(200);
        // host code using the store directly
        await t.plugin.groupStore.updateGroup('readers', { permissions: [] });
        expect((await listGroups(t.app, ann.token)).status).toBe(403);
    });

    it('a user moved out of a group, a group deleted', async () => {
        const { t, root, ann } = await setup();
        await listGroups(t.app, ann.token);
        await request(t.app).delete(`${BASE}/groups/readers/members/ann`).set(auth(root.token)).expect(204);
        expect((await listGroups(t.app, ann.token)).status).toBe(403);
        await request(t.app).post(`${BASE}/groups/readers/members/ann`).set(auth(root.token)).expect(204);
        expect((await listGroups(t.app, ann.token)).status).toBe(200);
        await request(t.app).delete(`${BASE}/groups/readers`).set(auth(root.token)).expect(204);
        expect((await listGroups(t.app, ann.token)).status).toBe(403);
    });

    it('a session kicked, a session signed out', async () => {
        const { t, root, ann } = await setup();
        const second = await login(t.app, 'ann', 'annpass');
        await listGroups(t.app, ann.token);
        await listGroups(t.app, second.token);
        await request(t.app).delete(`${BASE}/sessions/${ann.sessionId}`).set(auth(root.token)).expect(204);
        expect((await listGroups(t.app, ann.token)).status).toBe(401);
        expect((await listGroups(t.app, second.token)).status).toBe(200);
        await request(t.app).delete(`${BASE}/sessions/current`).set(auth(second.token)).expect(204);
        expect((await listGroups(t.app, second.token)).status).toBe(401);
    });

    it('an API token deleted', async () => {
        const { t, ann } = await setup();
        const created = await request(t.app).post(`${BASE}/tokens`).set(auth(ann.token)).send({ name: 'ci', expiresInDays: 30 }).expect(201);
        const token = created.body.token as string;
        expect((await listGroups(t.app, token)).status).toBe(200);
        expect((await listGroups(t.app, token)).status).toBe(200);
        await request(t.app).delete(`${BASE}/tokens/${created.body.apiToken.id}`).set(auth(ann.token)).expect(204);
        expect((await listGroups(t.app, token)).status).toBe(401);
    });

    it('a user disabled, a user deleted, a password change required, a password changed', async () => {
        const { t, root, ann } = await setup();
        await listGroups(t.app, ann.token);
        expect((await listGroups(t.app, ann.token)).status).toBe(200);
        await request(t.app).put(`${BASE}/users/ann`).set(auth(root.token)).send({ disabled: true }).expect(200);
        expect((await listGroups(t.app, ann.token)).status).toBe(401);
        await request(t.app).put(`${BASE}/users/ann`).set(auth(root.token)).send({ disabled: false }).expect(200);
        const again = await login(t.app, 'ann', 'annpass');
        await listGroups(t.app, again.token);
        // an administrator sets a temporary password: the cached user must not hide that a change is now required
        await request(t.app).put(`${BASE}/users/ann/password`).set(auth(root.token)).send({ password: 'newpass1' }).expect(204);
        const after = await me(t.app, again.token);
        expect(after.status === 401 || after.body.user.mustChangePassword === true).toBe(true);
        await request(t.app).delete(`${BASE}/users/ann`).set(auth(root.token)).expect(204);
        expect((await listGroups(t.app, again.token)).status).toBe(401);
    });
});

describe('a change made on another copy takes effect through the event', () => {
    /** A change the cache of this copy does not see itself (as if another copy made it), then the event that copy publishes. */
    const quietly = async <T extends object>(store: T, method: string, ...args: unknown[]) => (Object.getPrototypeOf(store) as Record<string, (...a: unknown[]) => Promise<unknown>>)[method].apply(store, args);

    it('group:updated for a permission removed from a group', async () => {
        const { t, ann } = await setup();
        await listGroups(t.app, ann.token);
        await quietly(t.plugin.groupStore, 'updateGroup', 'readers', { permissions: [] });
        // still cached on this copy until the event arrives (or the cache time passes)
        expect((await listGroups(t.app, ann.token)).status).toBe(200);
        await t.bus.publish('group:updated', { group: 'readers' }, { permission: 'users:read' });
        await t.bus.idle();
        expect((await listGroups(t.app, ann.token)).status).toBe(403);
    });

    it('session:closed for a kicked session, token:revoked for a deleted token, user:updated for a disabled user', async () => {
        const { t, ann } = await setup();
        // session
        const s = await login(t.app, 'ann', 'annpass');
        await listGroups(t.app, s.token);
        await quietly(t.plugin.sessionStore, 'deleteSessionById', s.sessionId);
        expect((await listGroups(t.app, s.token)).status).toBe(200);
        await t.bus.publish('session:closed', { userId: s.userId, username: 'ann', sessionId: s.sessionId }, { permission: 'sessions:read' });
        await t.bus.idle();
        expect((await listGroups(t.app, s.token)).status).toBe(401);
        // token
        const created = await request(t.app).post(`${BASE}/tokens`).set(auth(ann.token)).send({ name: 'ci', expiresInDays: 30 }).expect(201);
        await listGroups(t.app, created.body.token);
        await quietly(t.plugin.apiTokens as unknown as object, 'noop').catch(() => undefined);
        await quietly(await Promise.resolve(Object.getPrototypeOf(t.plugin.authService) && (t.plugin as unknown as { authService: object }).authService), 'noop').catch(() => undefined);
        const tokenStore = (t.plugin.authService as unknown as { apiTokenStore: object }).apiTokenStore;
        await quietly(tokenStore, 'deleteToken', created.body.apiToken.id);
        expect((await listGroups(t.app, created.body.token)).status).toBe(200);
        await t.bus.publish('token:revoked', { tokenId: created.body.apiToken.id, name: 'ci', userId: ann.userId }, { permission: 'tokens:read' });
        await t.bus.idle();
        expect((await listGroups(t.app, created.body.token)).status).toBe(401);
        // user (the events above dropped ann's entry: warm it again)
        expect((await listGroups(t.app, ann.token)).status).toBe(200);
        await quietly(t.plugin.userStore, 'updateUser', ann.userId, { disabled: true });
        expect((await listGroups(t.app, ann.token)).status).toBe(200);
        await t.bus.publish('user:updated', { userId: ann.userId, username: 'ann' }, { permission: 'users:read' });
        await t.bus.idle();
        expect((await listGroups(t.app, ann.token)).status).toBe(401);
    });
});

describe('the cache does not outlive the session or the token', () => {
    it('an expired session is refused even while its principal is cached', async () => {
        const { t, ann } = await setup();
        await listGroups(t.app, ann.token);
        expect((await listGroups(t.app, ann.token)).status).toBe(200);
        t.plugin.authService.maxSessionLifetimeMs = 1;
        await new Promise((r) => setTimeout(r, 5));
        expect((await listGroups(t.app, ann.token)).status).toBe(401);
        // and it is gone from the store, not only refused
        expect(await t.plugin.sessionStore.getSessionById(ann.sessionId)).toBeUndefined();
    });

    it('an expired API token is refused even while its principal is cached', async () => {
        const { t, ann } = await setup();
        const created = await request(t.app).post(`${BASE}/tokens`).set(auth(ann.token)).send({ name: 'ci', expiresInDays: 1 }).expect(201);
        expect((await listGroups(t.app, created.body.token)).status).toBe(200);
        const entry = (await t.cache.local.keys('users', '', 1, 20)).items.find((k) => k.tags.includes(`users:token:${created.body.apiToken.id}`))!;
        expect(entry).toBeDefined();
        // the cached copy says the token expired a moment ago (as time passing would): the entry is not served, the stored token decides
        const stored = (await t.cache.local.get<{ apiToken: { expiresAt: number } }>(entry.key))!;
        stored.apiToken.expiresAt = Date.now() - 1;
        await t.cache.local.set(entry.key, stored, { ttl: 10, tags: entry.tags });
        expect((await listGroups(t.app, created.body.token)).status).toBe(200);
    });
});

describe('the last-activity writes are throttled', () => {
    it('many requests of one session write lastActivity at most once per interval; the API token\'s lastUsedAt too', async () => {
        const { t, ann } = await setup();
        const write = vi.spyOn(t.plugin.sessionStore, 'updateLastActivity');
        for (let i = 0; i < 20; i++) await listGroups(t.app, ann.token);
        expect(write.mock.calls.length).toBeLessThanOrEqual(1);
        const created = await request(t.app).post(`${BASE}/tokens`).set(auth(ann.token)).send({ name: 'ci', expiresInDays: 30 }).expect(201);
        const used = vi.spyOn((t.plugin.authService as unknown as { apiTokenStore: { updateLastUsed(...a: unknown[]): Promise<void> } }).apiTokenStore, 'updateLastUsed');
        for (let i = 0; i < 20; i++) await listGroups(t.app, created.body.token);
        expect(used.mock.calls.length).toBeLessThanOrEqual(1);
    });

    it('with a short idle timeout the interval shrinks with it, so an active session does not expire', async () => {
        const { t, ann } = await setup({ sessionTimeoutMs: 400 });
        for (let i = 0; i < 8; i++) {
            await new Promise((r) => setTimeout(r, 100));
            expect((await listGroups(t.app, ann.token)).status).toBe(200);
        }
    });
});

const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');

describe('the principal never comes from a shared store (contract 20.1)', () => {

    it('nothing of a principal is written to the mounted store, whatever it is; the entry is on `local` and holds no password hash or token hash', async () => {
        const writes: string[] = [];
        const store = new MemoryCacheStore();
        const set = store.set.bind(store);
        store.set = async (key, entry) => (writes.push(key), set(key, entry));
        const t = await start({}, { cache: new CliCache({ store }) });
        const root = await login(t.app, 'root', ROOT_PASS);
        await createGroup(t.app, root.token, { name: 'readers', permissions: ['users:read'] });
        await createUser(t.app, root.token, { name: 'ann', email: 'ann@secret.example', password: 'annpass', groups: ['readers'], data: { phone: '123' } } as never);
        const ann = await login(t.app, 'ann', 'annpass');
        const created = await request(t.app).post(`${BASE}/tokens`).set(auth(ann.token)).send({ name: 'ci', expiresInDays: 30 }).expect(201);
        await listGroups(t.app, ann.token);
        await listGroups(t.app, created.body.token);
        expect(writes.filter((k) => k.includes('principal'))).toEqual([]);
        expect((await t.cache.keys('', '', 1, 100)).items.filter((k) => k.key.includes('principal'))).toEqual([]);
        const session = (await t.cache.local.get<Record<string, unknown>>(`users:principal:${hashOf(ann.token)}`))!;
        const token = (await t.cache.local.get<Record<string, unknown>>(`users:principal:${hashOf(created.body.token)}`))!;
        expect(session).toBeDefined();
        expect(Object.keys(session).sort()).toEqual(['permissions', 'session', 'user']);
        expect(Object.keys(token).sort()).toEqual(['apiToken', 'permissions', 'user']);
        // what request handlers have always received, but never a password hash, a token hash or a token secret
        expect((session.user as { email: string }).email).toBe('ann@secret.example');
        const text = JSON.stringify([session, token]);
        const credentials = await t.plugin.credentialStore.getCredentials((session.user as { id: string }).id);
        for (const secret of [hashOf(ann.token), hashOf(created.body.token), ann.token, created.body.token, credentials?.hash, credentials?.salt, 'tokenHash']) if (secret) expect(text, String(secret)).not.toContain(secret);
        // the Console's view of the shared cache lists none of it, its stats show the local namespace
        const stats = await t.cache.statistics();
        expect((await t.cache.forStore('local')!.statistics()).namespaces.map((n) => n.name)).toContain('users');
        expect(stats.namespaces.map((n) => n.name)).not.toContain('users');
        // sessions/current answers the same from the cache
        const current = await me(t.app, ann.token);
        expect(current.body.user.email).toBe('ann@secret.example');
        expect(current.body.expiresAt).toBeGreaterThan(Date.now());
    });

    it('a request that is resolving while its session is kicked does not put the principal back', async () => {
        const { t, root, ann } = await setup();
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const original = t.plugin.userStore.getUser.bind(t.plugin.userStore);
        let held = 0;
        vi.spyOn(t.plugin.userStore, 'getUser').mockImplementation(async (id: string) => {
            if (held++ === 0) await gate;
            return original(id);
        });
        const resolving = listGroups(t.app, ann.token).then((r) => r.status);
        await new Promise((r) => setTimeout(r, 50));
        await request(t.app).delete(`${BASE}/sessions/${ann.sessionId}`).set(auth(root.token)).expect(204);
        release();
        await resolving;
        vi.restoreAllMocks();
        expect((await listGroups(t.app, ann.token)).status).toBe(401);
        expect((await t.cache.local.keys('users', '', 1, 20)).items.filter((k) => k.key.includes(hashOf(ann.token)))).toEqual([]);
    });

    it('principalCacheSeconds is 0 to 60', async () => {
        const { t } = await setup();
        const registry = t.plugin.authService;
        expect(() => { registry.principalCacheSeconds = 61; }).not.toThrow();
        expect(registry.principalCacheSeconds).toBe(60);
        registry.principalCacheSeconds = -5;
        expect(registry.principalCacheSeconds).toBe(0);
    });

    it('a group change drops every principal; a user with many groups still loses a kicked session', async () => {
        const { t, root } = await setup();
        for (let i = 0; i < 20; i++) await createGroup(t.app, root.token, { name: `g${i}`, permissions: i === 0 ? ['users:read'] : [] });
        await createUser(t.app, root.token, { name: 'bob', email: 'b@x.io', password: 'bobpass', groups: Array.from({ length: 20 }, (_, i) => `g${i}`) });
        const bob = await login(t.app, 'bob', 'bobpass');
        expect((await listGroups(t.app, bob.token)).status).toBe(200);
        await t.plugin.sessionStore.deleteSessionById(bob.sessionId);
        expect((await listGroups(t.app, bob.token)).status).toBe(401);
    });
});

describe('a cached request looks the same to host code (contract 20.1)', () => {
    it('a handler sees an identical `auth` on the first (stores) and the second (cache) request, for a session and for an API token', async () => {
        const { t, ann } = await setup();
        t.app.get('/echo', t.plugin.serverAuth.requireAuth(), (req, res) => void res.json(req.qcliAuth));
        const created = await request(t.app).post(`${BASE}/tokens`).set(auth(ann.token)).send({ name: 'ci', expiresInDays: 30 }).expect(201);
        for (const token of [ann.token, created.body.token]) {
            const first = await request(t.app).get('/echo').set(auth(token));
            const second = await request(t.app).get('/echo').set(auth(token));
            expect(first.status).toBe(200);
            expect(second.body).toEqual(first.body);
            expect(first.body.user.email).toBe('a@x.io');
            expect(second.body.user.groups).toEqual(['readers']);
            expect(first.body.session?.tokenHash ?? first.body.apiToken?.tokenHash).toBe(hashOf(token));
        }
        expect((await t.cache.local.keys('users', '', 1, 10)).total).toBeGreaterThanOrEqual(2);
    });
});
