/**
 * Review amendments (contract section 13): the shared vectors (A10), returnTo under /api (A5), the administrator's reach (A3),
 * a user without a password (A4), atomic unlinking (A7), the sign-up rollback (A8), the missing-secret warning and the
 * terminal's operator rule (A9).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { CliUsersBuilder } from '../../plugins/users/index';
import { CliIdentityBuilder, InMemoryIdentityStore, validateReturnTo, pickUserName, withQuery, normalizeOrigins, type IdentityLink } from '../../plugins/identity/index';
import { BASE, IDENTITY, addUser, auth, loginAs, startHarness, stubProvider, type FakeProfile, type Harness } from './identity-test-helpers';
import { runInteractive } from './command-test-helpers';
import { createCliServer } from '../create-cli-server';

const octocat: FakeProfile = { id: 583231, login: 'octocat', emails: [{ email: 'octo@example.com', primary: true, verified: true }] };
let h: Harness | undefined;
afterEach(async () => {
    vi.restoreAllMocks();
    await h?.close();
    h = undefined;
});

const vectors = JSON.parse(readFileSync(join(__dirname, '../../plugins/identity/test/fixtures/2026-12-23-identity-vectors.json'), 'utf8')) as {
    returnTo: Array<{ value: string; allowedOrigins: string[]; valid: boolean }>;
    query: Array<{ returnTo: string; params: Record<string, string>; result: string }>;
    names: Array<{ login?: string; hookName?: string; email?: string; provider?: string; taken: string[]; name: string | null }>;
};

describe('identity: the shared vectors (A10)', () => {
    it.each(vectors.returnTo.map((v, i) => [i, v.value.slice(0, 50), v] as const))('returnTo #%i %j', (_i, _label, v) => {
        expect(validateReturnTo(v.value, normalizeOrigins(v.allowedOrigins)) !== undefined).toBe(v.valid);
    });
    it.each(vectors.query.map((v, i) => [i, v.returnTo, v] as const))('query #%i %s', (_i, _label, v) => {
        expect(withQuery(v.returnTo, v.params)).toBe(v.result);
    });
    it.each(vectors.names.map((v, i) => [i, JSON.stringify({ ...v, taken: v.taken.length }).slice(0, 60), v] as const))('name #%i %s', (_i, _label, v) => {
        const picked = pickUserName({ name: v.hookName, login: v.login, email: v.email }, new Set(v.taken.map((t) => t.toLowerCase())), v.provider ?? 'github');
        expect(picked ?? null).toBe(v.name);
    });
    it('the vectors file covers what it should', () => {
        expect(vectors.returnTo.length).toBeGreaterThan(50);
        expect(vectors.query.some((q) => /constructor|__proto__|toString/.test(q.returnTo))).toBe(true);
    });
});

describe('identity: returnTo under /api (A5)', () => {
    it('/start refuses it, also after the callback re-checks', async () => {
        h = await startHarness();
        for (const bad of ['/api', '/API/x', '/api/v1/qcli/sessions', '/x/../api/y']) {
            const res = await h.begin(`?returnTo=${encodeURIComponent(bad)}`);
            expect(res.res.status, bad).toBe(400);
            expect(res.res.body.code).toBe('invalid_return');
        }
        expect((await h.begin(`?returnTo=${encodeURIComponent('/apix')}`)).res.status).toBe(302);
    });
});

describe('identity: the administrator’s reach (A3)', () => {
    async function setup() {
        h = await startHarness({ signUp: true });
        const target = (await h.users.userStore.createUser({ name: 'boss', email: 'boss@example.com', groups: ['admin'] })).id;
        await h.identity.store.add({ id: 'l1', userId: target, provider: 'github', subject: '1', createdAt: 1, lastUsedAt: 1 });
        await request(h.cli.app).post(`${BASE}/groups`).set(auth(h.root)).send({ name: 'managers', permissions: ['users:read', 'users:update', 'commands:execute'] }).expect(201);
        await addUser(h, 'manager', { groups: ['managers'] });
        return { target, manager: await loginAs(h, 'manager') };
    }

    it('a caller who lacks the target’s permissions cannot unlink them (403, as the users routes refuse)', async () => {
        const { target, manager } = await setup();
        const res = await request(h!.cli.app).delete(`${IDENTITY}/users/${target}/links/github`).set(auth(manager));
        expect(res.status).toBe(403);
        expect(res.body).toEqual({ error: 'insufficient privileges for this user', code: 'forbidden' });
        expect(await h!.identity.store.countForUser(target)).toBe(1);
        // the same rule as the users route
        const users = await request(h!.cli.app).put(`${BASE}/users/${target}`).set(auth(manager)).send({ disabled: true });
        expect([users.status, users.body.error]).toEqual([403, 'insufficient privileges for this user']);
        // a user of a smaller group is fine
        const lowly = await h!.users.userStore.createUser({ name: 'lowly', email: 'low@example.com', groups: ['users'] });
        await h!.identity.store.add({ id: 'l2', userId: lowly.id, provider: 'github', subject: '2', createdAt: 1, lastUsedAt: 1 });
        await request(h!.cli.app).delete(`${IDENTITY}/users/${lowly.id}/links/github`).set(auth(manager)).expect(204);
        // root covers everything
        await request(h!.cli.app).delete(`${IDENTITY}/users/${target}/links/github`).set(auth(h!.root)).expect(204);
    });

    it('and the terminal refuses it the same way', async () => {
        const { target, manager } = await setup();
        const { runCommand } = await import('./command-test-helpers');
        expect((await runCommand(h!.cli, 'identity unlink github --user boss', manager)).plain).toMatch(/insufficient privileges for this user/);
        expect(await h!.identity.store.countForUser(target)).toBe(1);
    });
});

describe('identity: a user without a password sets one (A4)', () => {
    it('needs no current password while they have none, and then does', async () => {
        h = await startHarness({ signUp: true });
        const { location } = await h.signIn(octocat);
        const token = h.tokenOf(location);
        const id = (await h.users.userStore.getUser('octocat'))!.id;
        expect((await request(h.cli.app).get(`${IDENTITY}/links`).set(auth(token))).body.hasPassword).toBe(false);
        await request(h.cli.app).put(`${BASE}/users/${id}/password`).set(auth(token)).send({ password: 'brand-new-pass' }).expect(204);
        expect(await h.users.authService.hasPassword(id)).toBe(true);
        await request(h.cli.app).post(`${BASE}/sessions`).send({ username: 'octocat', password: 'brand-new-pass' }).expect(201);
        // other sessions end (as for any password change); the current one stays, and now a current password is needed
        const again = h.tokenOf((await h.signIn(octocat)).location);
        const missing = await request(h.cli.app).put(`${BASE}/users/${id}/password`).set(auth(again)).send({ password: 'another-new-pass' });
        expect([missing.status, missing.body.error]).toEqual([400, 'currentPassword is required']);
        await request(h.cli.app).put(`${BASE}/users/${id}/password`).set(auth(again)).send({ password: 'another-new-pass', currentPassword: 'brand-new-pass' }).expect(204);
    });

    it('a user with a password still needs it', async () => {
        h = await startHarness();
        const id = await addUser(h, 'mona');
        const token = await loginAs(h, 'mona');
        const res = await request(h.cli.app).put(`${BASE}/users/${id}/password`).set(auth(token)).send({ password: 'whatever-pass' });
        expect(res.status).toBe(400);
    });
});

describe('identity: unlinking is atomic (A7)', () => {
    it('two concurrent unlinks of the last two links of a user without a password: one wins, one is 409', async () => {
        h = await startHarness({ signUp: true, extraProviders: [stubProvider('acme')] });
        const { location } = await h.signIn(octocat);
        const token = h.tokenOf(location);
        const id = (await h.users.userStore.getUser('octocat'))!.id;
        await h.identity.store.add({ id: 'second', userId: id, provider: 'acme', subject: 'a1', createdAt: 5, lastUsedAt: 5 });
        for (let round = 0; round < 3; round++) {
            const [a, b] = await Promise.all([
                request(h.cli.app).delete(`${IDENTITY}/links/github`).set(auth(token)),
                request(h.cli.app).delete(`${IDENTITY}/links/acme`).set(auth(token)),
            ]);
            expect([a.status, b.status].sort()).toEqual([204, 409]);
            expect(await h.identity.store.countForUser(id)).toBe(1);
            // put the removed one back for the next round
            const left = (await h.identity.store.listForUser(id))[0].provider;
            const gone = left === 'github' ? 'acme' : 'github';
            await h.identity.store.add({ id: `r${round}`, userId: id, provider: gone, subject: `s${round}`, createdAt: 9 + round, lastUsedAt: 9 });
        }
    });

    it('the store’s unlink: removed, not_linked, last (keepOne), nothing removed when last', async () => {
        const store = new InMemoryIdentityStore();
        const link = (id: string, provider: string): IdentityLink => ({ id, userId: 'u', provider, subject: id, createdAt: 1, lastUsedAt: 1 });
        await store.add(link('a', 'github'));
        expect(await store.unlink('u', 'github', true)).toBe('last');
        expect(await store.countForUser('u')).toBe(1);
        expect(await store.unlink('u', 'gitlab', true)).toBe('not_linked');
        await store.add(link('b', 'gitlab'));
        expect(await Promise.all([store.unlink('u', 'github', true), store.unlink('u', 'gitlab', true)])).toEqual(['removed', 'last']);
        expect(await store.unlink('u', 'gitlab', false)).toBe('removed');
        expect(await store.countForUser('u')).toBe(0);
    });
});

describe('identity: the sign-up rollback (A8)', () => {
    it('removes the new user through the users plugin’s delete (audit entry and event) when the link cannot be added', async () => {
        class FailingStore extends InMemoryIdentityStore {
            async add(): Promise<never> {
                throw new Error('disk full');
            }
        }
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        h = await startHarness({ signUp: true, store: new FailingStore() });
        const events: string[] = [];
        h.cli.eventBus.subscribe('user:*', (e) => void events.push(e.type));
        const { location } = await h.signIn(octocat);
        expect(location.searchParams.get('identityError')).toBe('provider_error');
        expect(await h.users.userStore.getUser('octocat')).toBeUndefined();
        const audit = (await h.users.auditStore.getEntries({})).map((e) => e.event);
        expect(audit).toEqual(expect.arrayContaining(['user_created', 'user_deleted']));
        expect(events).toEqual(expect.arrayContaining(['user:created', 'user:deleted']));
    });
});

describe('identity: the missing secret and the operator rule (A9)', () => {
    it('without a secret one warning says so; with one, none', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const users = new CliUsersBuilder().build();
        const noSecret = new CliIdentityBuilder().addProvider(stubProvider('acme')).build(users);
        const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[identity]'));
        expect(lines).toEqual(['[identity] no secret is set: sign-in attempts only survive within this process; set the identity secret when the server runs as several processes']);
        warn.mockClear();
        const withSecret = new CliIdentityBuilder().setSecret('s').build(users);
        expect(warn.mock.calls.filter((c) => String(c[0]).startsWith('[identity]'))).toEqual([]);
        for (const p of [noSecret, withSecret]) p.dispose();
        users.dispose();
    });

    it('on a protected server a caller-less terminal is not the operator; on an unprotected one it is', async () => {
        h = await startHarness();
        await addUser(h, 'mona');
        const protectedRun = await runInteractive(h.cli, 'identity links --user mona', () => ({ cancelled: true }));
        expect(protectedRun.plain).toMatch(/sign in first/);

        const cli = createCliServer({ allowAnonymousAdmin: true });
        const users = new CliUsersBuilder().setProtectServer(false).setDefaultAdminPassword('rootpass1').build();
        await users.ready;
        cli.mountPlugin(users);
        const identity = new CliIdentityBuilder().setSecret('s').addProvider(stubProvider('acme')).build(users);
        cli.mountPlugin(identity);
        const mona = await users.userStore.createUser({ name: 'mona', email: 'm@example.com', groups: ['users'] });
        await identity.store.add({ id: 'l', userId: mona.id, provider: 'acme', subject: '1', login: 'mona-acme', createdAt: 1, lastUsedAt: 1 });
        const open = await runInteractive(cli, 'identity links --user mona', () => ({ cancelled: true }));
        expect(open.plain).toMatch(/mona-acme/);
        expect((await runInteractive(cli, 'identity unlink acme --user mona', () => ({ cancelled: true }))).plain).toMatch(/Unlinked acme from mona/);
        identity.dispose();
        users.dispose();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    });
});
