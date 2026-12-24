/** Identity plugin: link intents, link mode, linked accounts, unlinking and the administrator's routes (contract 4.2, 4.4). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { BASE, IDENTITY, addUser, auth, loginAs, startHarness, stubProvider, type FakeProfile, type Harness } from './identity-test-helpers';

const octocat: FakeProfile = { id: 583231, login: 'octocat', emails: [{ email: 'octo@example.com', primary: true, verified: true }] };
let h: Harness | undefined;
afterEach(async () => {
    vi.restoreAllMocks();
    await h?.close();
    h = undefined;
});

const intent = async (token: string, provider = 'github') => request(h!.cli.app).post(`${IDENTITY}/link-intents`).set(auth(token)).send({ provider });
const error = (location: URL) => location.searchParams.get('identityError');

/** The whole link flow of a signed-in user: intent, start, GitHub, callback (which only proves the account), then the Console's confirm. */
async function linkVia(token: string, profile: FakeProfile, doConfirm = true, extraQuery = ''): Promise<{ location: URL; confirm?: request.Response }> {
    const { intent: i } = (await intent(token)).body;
    const { location } = await h!.signIn(profile, { query: `?mode=link&intent=${i}${extraQuery}` });
    const code = location.searchParams.get('code');
    if (!doConfirm || location.searchParams.get('identity') !== 'confirm' || !code) return { location };
    return { location, confirm: await request(h!.cli.app).post(`${IDENTITY}/links/confirm`).set(auth(token)).send({ code }) };
}

describe('identity: link intents', () => {
    it('are issued to signed-in callers for a usable provider: { intent, expiresIn: 120 }', async () => {
        h = await startHarness();
        await addUser(h, 'mona');
        const token = await loginAs(h, 'mona');
        const res = await intent(token);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ intent: expect.stringMatching(/^v1\.[A-Za-z0-9_-]+$/), expiresIn: 120 });
        expect(res.headers['cache-control']).toBe('no-store');
        expect((await intent(token, 'nope')).body).toEqual({ error: 'unknown provider', code: 'unknown_provider' });
        expect((await request(h.cli.app).post(`${IDENTITY}/link-intents`).send({ provider: 'github' })).status).toBe(401);
        expect((await request(h.cli.app).post(`${IDENTITY}/link-intents`).set(auth(token)).send({})).body.code).toBe('invalid_provider');
    });

    it('are sealed (nothing kept), short lived, and for the provider they were made for', async () => {
        h = await startHarness({ extraProviders: [stubProvider('acme')] });
        await addUser(h, 'mona');
        const token = await loginAs(h, 'mona');
        const first = (await intent(token)).body.intent;
        expect(first).toMatch(/^v1\.[A-Za-z0-9_-]+$/);
        expect((await h.begin(`?mode=link&intent=${first}`)).res.status).toBe(302);
        // not single use: confirming needs the signed-in user's session, so a replay can only repeat the same link
        expect((await h.begin(`?mode=link&intent=${first}`)).res.status).toBe(302);
        const tampered = `${first.slice(0, 20)}${first[20] === 'A' ? 'B' : 'A'}${first.slice(21)}`;
        expect((await h.begin(`?mode=link&intent=${tampered}`)).res.body.code).toBe('invalid_intent');
        expect((await h.begin('?mode=link')).res.body.code).toBe('invalid_intent');
        expect((await h.begin('?mode=link&intent=made-up')).res.body.code).toBe('invalid_intent');

        const other = (await intent(token)).body.intent;
        expect((await h.begin(`?mode=link&intent=${other}`, 'acme')).res.body.code).toBe('invalid_intent');

        const stale = (await intent(token)).body.intent;
        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now + 121_000);
        expect((await h.begin(`?mode=link&intent=${stale}`)).res.body.code).toBe('invalid_intent');
    });

    it('at most 10 a minute per user', async () => {
        h = await startHarness();
        await addUser(h, 'mona');
        const token = await loginAs(h, 'mona');
        for (let i = 0; i < 10; i++) expect((await intent(token)).status).toBe(200);
        const limited = await intent(token);
        expect(limited.status).toBe(429);
        expect(limited.body.code).toBe('rate_limited');
        // another user has their own allowance
        await addUser(h, 'lisa');
        expect((await intent(await loginAs(h, 'lisa'))).status).toBe(200);
    });
});

describe('identity: link mode', () => {
    it('the callback proves the account and writes nothing; the signed-in confirm adds the link, then it is listed', async () => {
        h = await startHarness();
        const userId = await addUser(h, 'mona');
        const token = await loginAs(h, 'mona');
        const { intent: i } = (await intent(token)).body;
        const { res, location } = await h.signIn(octocat, { query: `?mode=link&intent=${i}&returnTo=${encodeURIComponent('/qcli/admin/account?tab=signin')}` });
        expect(res.status).toBe(302);
        expect(location.pathname + '?tab=' + location.searchParams.get('tab')).toBe('/qcli/admin/account?tab=signin');
        expect(location.searchParams.get('identity')).toBe('confirm');
        expect(location.searchParams.get('provider')).toBe('github');
        expect(location.searchParams.get('code')).toMatch(/^v1\.[A-Za-z0-9_-]+$/);
        expect(location.hash).toBe('');
        // nothing was written: a forged callback cannot link an account
        expect(await h.identity.store.listForUser(userId)).toEqual([]);
        expect((await h.users.auditStore.getEntries({})).some((e) => e.event === 'identity.link')).toBe(false);

        const confirm = await request(h.cli.app).post(`${IDENTITY}/links/confirm`).set(auth(token)).send({ code: location.searchParams.get('code') });
        expect(confirm.status).toBe(200);
        expect(confirm.body).toEqual({ link: { provider: 'github', id: 'github', title: 'GitHub', icon: 'github', login: 'octocat', email: 'octo@example.com', createdAt: expect.any(Number), lastUsedAt: expect.any(Number) } });
        expect((await h.identity.store.find('github', '583231'))!.userId).toBe(userId);
        expect((await h.users.auditStore.getEntries({})).some((e) => e.event === 'identity.link' && e.userId === userId)).toBe(true);

        const links = await request(h.cli.app).get(`${IDENTITY}/links`).set(auth(token)).expect(200);
        expect(links.body).toEqual({ links: [confirm.body.link], providers: [{ id: 'github', title: 'GitHub', icon: 'github' }], hasPassword: true });
        // a replay of the code repeats the same link (refreshes it)
        expect((await request(h.cli.app).post(`${IDENTITY}/links/confirm`).set(auth(token)).send({ code: location.searchParams.get('code') })).status).toBe(200);
        expect(await h.identity.store.listForUser(userId)).toHaveLength(1);
        // the person can now sign in with it
        expect(h.tokenOf((await h.signIn(octocat)).location)).not.toBe('');
    });

    it('a code started by another account is refused (403); a bad, tampered or expired one is 400 invalid_code', async () => {
        h = await startHarness();
        await addUser(h, 'mona');
        await addUser(h, 'lisa');
        const mona = await loginAs(h, 'mona');
        const lisa = await loginAs(h, 'lisa');
        const { location } = await linkVia(mona, octocat, false);
        const code = location.searchParams.get('code')!;
        const other = await request(h.cli.app).post(`${IDENTITY}/links/confirm`).set(auth(lisa)).send({ code });
        expect(other.status).toBe(403);
        expect(other.body).toEqual({ error: 'this link was started by another account', code: 'forbidden' });
        expect(await h.identity.store.find('github', '583231')).toBeUndefined();
        for (const bad of [undefined, '', 'nope', 42, `${code.slice(0, 20)}${code[20] === 'A' ? 'B' : 'A'}${code.slice(21)}`]) {
            const res = await request(h.cli.app).post(`${IDENTITY}/links/confirm`).set(auth(mona)).send({ code: bad });
            expect(res.status, String(bad)).toBe(400);
            expect(res.body).toEqual({ error: 'the link confirmation is missing, expired or invalid', code: 'invalid_code' });
        }
        // an intent is not a confirmation code (another purpose, another additional data)
        const { intent: i } = (await intent(mona)).body;
        expect((await request(h.cli.app).post(`${IDENTITY}/links/confirm`).set(auth(mona)).send({ code: i })).body.code).toBe('invalid_code');
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 121_000);
        expect((await request(h.cli.app).post(`${IDENTITY}/links/confirm`).set(auth(mona)).send({ code })).body.code).toBe('invalid_code');
    });

    it('the link goes to the intent’s user, whoever else is signed in in that browser', async () => {
        h = await startHarness();
        const mona = await addUser(h, 'mona');
        await addUser(h, 'lisa');
        const { confirm } = await linkVia(await loginAs(h, 'mona'), octocat);
        expect(confirm!.status).toBe(200);
        expect((await h.identity.store.listForUser(mona)).map((l) => l.subject)).toEqual(['583231']);
        expect(await h.identity.store.listForUser((await h.users.userStore.getUser('lisa'))!.id)).toEqual([]);
    });

    it('already_linked and provider_already_linked: at the callback, and again at the confirm when it changed in between', async () => {
        h = await startHarness();
        const mona = await addUser(h, 'mona');
        const lisa = await addUser(h, 'lisa');
        await h.identity.store.add({ id: 'b', userId: mona, provider: 'github', subject: '999', createdAt: 1, lastUsedAt: 1 });
        const token = await loginAs(h, 'mona');
        const taken = await linkVia(token, octocat);
        expect(error(taken.location)).toBe('provider_already_linked');
        expect(taken.confirm).toBeUndefined();
        expect((await h.identity.store.find('github', '999'))!.userId).toBe(mona);
        await h.identity.store.remove(mona, 'github');
        await h.identity.store.add({ id: 'a', userId: lisa, provider: 'github', subject: '583231', createdAt: 1, lastUsedAt: 1 });
        const again = await linkVia(token, octocat);
        expect(error(again.location)).toBe('already_linked');
        expect((await h.identity.store.find('github', '583231'))!.userId).toBe(lisa);

        // proven first, taken by someone else before the confirm
        await h.identity.store.remove(lisa, 'github');
        const { location } = await linkVia(token, octocat, false);
        const code = location.searchParams.get('code')!;
        await h.identity.store.add({ id: 'c', userId: lisa, provider: 'github', subject: '583231', createdAt: 1, lastUsedAt: 1 });
        const late = await request(h.cli.app).post(`${IDENTITY}/links/confirm`).set(auth(token)).send({ code });
        expect(late.status).toBe(409);
        expect(late.body).toEqual({ error: 'this GitHub account is already linked to another user', code: 'already_linked' });
        await h.identity.store.remove(lisa, 'github');
        await h.identity.store.add({ id: 'd', userId: mona, provider: 'github', subject: '999', createdAt: 1, lastUsedAt: 1 });
        const second = await request(h.cli.app).post(`${IDENTITY}/links/confirm`).set(auth(token)).send({ code });
        expect(second.status).toBe(409);
        expect(second.body).toEqual({ error: 'this account already has a GitHub account linked: unlink it first', code: 'provider_already_linked' });
    });

    it('a disabled user cannot start a link at the callback; confirms are 10 a minute per user', async () => {
        h = await startHarness();
        const mona = await addUser(h, 'mona');
        const token = await loginAs(h, 'mona');
        const i = (await intent(token)).body.intent;
        await request(h.cli.app).put(`${BASE}/users/${mona}`).set(auth(h.root)).send({ disabled: true }).expect(200);
        const refused = await h.signIn(octocat, { query: `?mode=link&intent=${i}` });
        expect(error(refused.location)).toBe('account_disabled');
        await request(h.cli.app).put(`${BASE}/users/${mona}`).set(auth(h.root)).send({ disabled: false }).expect(200);
        const again = await loginAs(h, 'mona');
        for (let n = 0; n < 10; n++) expect((await request(h.cli.app).post(`${IDENTITY}/links/confirm`).set(auth(again)).send({ code: 'x' })).status).toBe(400);
        const limited = await request(h.cli.app).post(`${IDENTITY}/links/confirm`).set(auth(again)).send({ code: 'x' });
        expect(limited.status).toBe(429);
        expect(limited.body.code).toBe('rate_limited');
    });
});

describe('identity: API tokens never change sign-in methods', () => {
    it('are refused 403 on link-intents, links/confirm and the own unlink; reading links works', async () => {
        h = await startHarness();
        const mona = await addUser(h, 'mona');
        const session = await loginAs(h, 'mona');
        const created = await request(h.cli.app).post(`${BASE}/tokens`).set(auth(session)).send({ name: 'ci' }).expect(201);
        const apiToken = created.body.token as string;
        await h.identity.store.add({ id: 'l1', userId: mona, provider: 'github', subject: '1', createdAt: 1, lastUsedAt: 1 });
        const denied = { error: 'API tokens cannot change sign-in methods', code: 'forbidden' };
        const a = await request(h.cli.app).post(`${IDENTITY}/link-intents`).set(auth(apiToken)).send({ provider: 'github' });
        expect([a.status, a.body]).toEqual([403, denied]);
        const b = await request(h.cli.app).post(`${IDENTITY}/links/confirm`).set(auth(apiToken)).send({ code: 'x' });
        expect([b.status, b.body]).toEqual([403, denied]);
        const c = await request(h.cli.app).delete(`${IDENTITY}/links/github`).set(auth(apiToken));
        expect([c.status, c.body]).toEqual([403, denied]);
        expect(await h.identity.store.countForUser(mona)).toBe(1);
        expect((await request(h.cli.app).get(`${IDENTITY}/links`).set(auth(apiToken))).status).toBe(200);
        // a token of the administrator may still use the administrator routes
        const rootToken = (await request(h.cli.app).post(`${BASE}/tokens`).set(auth(h.root)).send({ name: 'ops' }).expect(201)).body.token as string;
        await request(h.cli.app).delete(`${IDENTITY}/users/${mona}/links/github`).set(auth(rootToken)).expect(204);
    });

    it('the terminal refuses it for your own unlink too', async () => {
        h = await startHarness();
        const mona = await addUser(h, 'mona');
        const session = await loginAs(h, 'mona');
        const apiToken = (await request(h.cli.app).post(`${BASE}/tokens`).set(auth(session)).send({ name: 'ci' }).expect(201)).body.token as string;
        await h.identity.store.add({ id: 'l1', userId: mona, provider: 'github', subject: '1', createdAt: 1, lastUsedAt: 1 });
        const { runCommand } = await import('./command-test-helpers');
        expect((await runCommand(h.cli, 'identity unlink github', apiToken)).plain).toMatch(/API tokens cannot change sign-in methods/);
        expect(await h.identity.store.countForUser(mona)).toBe(1);
        expect((await runCommand(h.cli, 'identity unlink github', session)).plain).toMatch(/Unlinked github from mona/);
    });
});

describe('identity: unlink', () => {
    async function signedUp(): Promise<{ token: string; userId: string }> {
        h = await startHarness({ signUp: true });
        const { location } = await h.signIn(octocat);
        const token = h.tokenOf(location);
        return { token, userId: (await h.users.userStore.getUser('octocat'))!.id };
    }

    it('the last way to sign in cannot go (409 last_sign_in_method); with a password it can (204)', async () => {
        const { token, userId } = await signedUp();
        const refused = await request(h!.cli.app).delete(`${IDENTITY}/links/github`).set(auth(token));
        expect(refused.status).toBe(409);
        expect(refused.body.code).toBe('last_sign_in_method');
        expect(await h!.identity.store.countForUser(userId)).toBe(1);
        const links = await request(h!.cli.app).get(`${IDENTITY}/links`).set(auth(token)).expect(200);
        expect(links.body.hasPassword).toBe(false);

        await h!.users.authService.setPassword(userId, 'a-new-password');
        await request(h!.cli.app).delete(`${IDENTITY}/links/github`).set(auth(token)).expect(204);
        expect(await h!.identity.store.countForUser(userId)).toBe(0);
        const missing = await request(h!.cli.app).delete(`${IDENTITY}/links/github`).set(auth(token));
        expect(missing.status).toBe(404);
        expect(missing.body).toEqual({ error: 'this account is not linked to that provider', code: 'not_linked' });
        const unlinked = (await h!.users.auditStore.getEntries({})).find((e) => e.event === 'identity.unlink')!;
        expect(unlinked).toMatchObject({ username: 'octocat', actor: 'octocat', properties: { provider: 'github' } });
    });

    it('an administrator may remove someone’s last link (users:read to look, users:update to remove)', async () => {
        const { userId } = await signedUp();
        await addUser(h!, 'plain');
        const plain = await loginAs(h!, 'plain');
        const peek = await request(h!.cli.app).get(`${IDENTITY}/users/${userId}/links`).set(auth(h!.root)).expect(200);
        expect(peek.body.links.map((l: any) => l.provider)).toEqual(['github']);
        const denied = await request(h!.cli.app).get(`${IDENTITY}/users/${userId}/links`).set(auth(plain));
        expect(denied.status).toBe(403);
        expect(denied.body).toEqual({ error: 'forbidden: missing permission users:read', code: 'forbidden' });
        expect((await request(h!.cli.app).delete(`${IDENTITY}/users/${userId}/links/github`).set(auth(plain))).status).toBe(403);
        expect((await request(h!.cli.app).get(`${IDENTITY}/users/nobody/links`).set(auth(h!.root))).body.code).toBe('user_not_found');
        await request(h!.cli.app).delete(`${IDENTITY}/users/${userId}/links/github`).set(auth(h!.root)).expect(204);
        expect(await h!.identity.store.countForUser(userId)).toBe(0);
        const entry = (await h!.users.auditStore.getEntries({})).find((e) => e.event === 'identity.unlink')!;
        expect(entry).toMatchObject({ username: 'octocat', actor: 'root' });
    });

    it('the signed-in routes need a sign-in', async () => {
        h = await startHarness();
        for (const [method, path] of [['get', '/links'], ['delete', '/links/github'], ['get', '/users/x/links'], ['delete', '/users/x/links/github']] as const) {
            const res = await request(h.cli.app)[method](`${IDENTITY}${path}`);
            expect(res.status, path).toBe(401);
        }
    });
});

describe('identity: the sign-in guard answers carry a code', () => {
    it('401 and 403 of the identity routes (the router mounted without the server gate, which answers first on a protected server)', async () => {
        const { createTestServer } = await import('./users-test-helpers');
        const { CliIdentityBuilder } = await import('../../plugins/identity/index');
        const server = await createTestServer();
        const identity = new CliIdentityBuilder().addProvider(stubProvider('acme')).build(server.plugin);
        server.app.use(identity.prefix, identity.router);
        for (const [method, path] of [['get', '/links'], ['post', '/link-intents'], ['delete', '/links/acme'], ['get', '/users/x/links'], ['delete', '/users/x/links/acme']] as const) {
            const res = await request(server.app)[method](`${IDENTITY}${path}`);
            expect(res.status, path).toBe(401);
            expect(res.body, path).toEqual({ error: 'unauthorized', code: 'unauthorized' });
        }
        const root = (await request(server.app).post(`${BASE}/sessions`).send({ username: 'root', password: 'admin123' })).body.token as string;
        await request(server.app).post(`${BASE}/users`).set(auth(root)).send({ name: 'plain', email: 'p@example.com', password: 'plainpass' }).expect(201);
        const plain = (await request(server.app).post(`${BASE}/sessions`).send({ username: 'plain', password: 'plainpass' })).body.token as string;
        const denied = await request(server.app).get(`${IDENTITY}/users/x/links`).set(auth(plain));
        expect(denied.body).toEqual({ error: 'forbidden: missing permission users:read', code: 'forbidden' });
        identity.dispose();
        server.plugin.dispose();
    });
});
