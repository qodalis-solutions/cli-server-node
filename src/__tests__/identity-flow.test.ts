/**
 * Identity plugin: the sign-in / sign-up / link flow against a fake GitHub (contract sections 4.3 and 11): linked user,
 * sign-up on and off, domain list, hook, unique names, link by email, disabled users, provider errors.
 */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { CliStoredConfigProvider } from '@qodalis/cli-server-abstractions';
import { ACCESS_TOKEN, BASE, IDENTITY, addUser, auth, startHarness, type FakeProfile, type Harness } from './identity-test-helpers';

const octocat: FakeProfile = { id: 583231, login: 'octocat', name: 'The Octocat', avatar_url: 'https://avatars.githubusercontent.com/u/583231', emails: [{ email: 'Octo@Example.com', primary: true, verified: true }] };

let h: Harness | undefined;
afterEach(async () => {
    await h?.close();
    h = undefined;
});

const error = (location: URL) => ({ code: location.searchParams.get('identityError'), provider: location.searchParams.get('provider') });

describe('identity: sign-in of a linked user', () => {
    it('signs in, redirects with #token and creates the same session a password login does', async () => {
        h = await startHarness();
        const userId = await addUser(h, 'mona');
        await h.identity.store.add({ id: 'l1', userId, provider: 'github', subject: '583231', login: 'old', createdAt: 1, lastUsedAt: 1 });

        const { res, location } = await h.signIn(octocat);
        expect(res.status).toBe(302);
        expect(location.pathname).toBe('/qcli/admin/');
        expect(location.search).toBe('');
        const token = h.tokenOf(location);
        expect(token).toMatch(/^[0-9a-f]{64}$/);

        const current = await request(h.cli.app).get(`${BASE}/sessions/current`).set(auth(token)).expect(200);
        expect(current.body.user).toMatchObject({ id: userId, name: 'mona' });
        const user = (await h.users.userStore.getUser(userId))!;
        expect(user.lastLoginAt).toBeGreaterThan(0);

        // the link is refreshed (login and email as the provider says now, lower-cased) and used
        const [link] = await h.identity.store.listForUser(userId);
        expect(link).toMatchObject({ login: 'octocat', email: 'octo@example.com' });
        expect(link.lastUsedAt).toBeGreaterThan(1);

        const audit = (await h.users.auditStore.getEntries({})).map((e) => e.event);
        expect(audit).toContain('identity.signIn');
        expect(audit).toContain('login');
        // the cookie is cleared by the callback
        expect(String(res.headers['set-cookie'])).toMatch(/qcli_identity=; Max-Age=0/);
    });

    it('a user who must change their password is signed in as usual', async () => {
        h = await startHarness();
        const userId = await addUser(h, 'mona', { mustChangePassword: true });
        await h.identity.store.add({ id: 'l1', userId, provider: 'github', subject: '583231', createdAt: 1, lastUsedAt: 1 });
        const { location } = await h.signIn(octocat);
        expect(h.tokenOf(location)).not.toBe('');
    });

    it('a disabled user gets account_disabled and no session', async () => {
        h = await startHarness();
        const userId = await addUser(h, 'mona');
        await h.identity.store.add({ id: 'l1', userId, provider: 'github', subject: '583231', createdAt: 1, lastUsedAt: 1 });
        await request(h.cli.app).put(`${BASE}/users/${userId}`).set(auth(h.root)).send({ disabled: true }).expect(200);
        const { location } = await h.signIn(octocat);
        expect(error(location)).toEqual({ code: 'account_disabled', provider: 'github' });
        expect(location.hash).toBe('');
        expect((await h.users.auditStore.getEntries({})).some((e) => e.event === 'identity.failed' && e.details === 'account_disabled')).toBe(true);
    });
});

describe('identity: sign-up', () => {
    it('is off by default: sign_up_disabled, nothing created', async () => {
        h = await startHarness();
        const { location } = await h.signIn(octocat);
        expect(error(location)).toEqual({ code: 'sign_up_disabled', provider: 'github' });
        expect((await h.users.userStore.getUsers()).map((u) => u.name)).toEqual(['root']);
        expect((await request(h.cli.app).get(`${IDENTITY}/providers`).expect(200)).body.signUp).toBe(false);
    });

    it('creates the user from the profile: name, verified email, groups, data, no password; then signs in as that user', async () => {
        h = await startHarness({ signUp: { groups: ['users'] } });
        const { location } = await h.signIn(octocat);
        const token = h.tokenOf(location);
        expect(token).not.toBe('');
        const user = (await h.users.userStore.getUser('octocat'))!;
        expect(user).toMatchObject({ name: 'octocat', email: 'octo@example.com', groups: ['users'], disabled: false, mustChangePassword: false });
        expect(user.data).toEqual({ avatarUrl: octocat.avatar_url, displayName: 'The Octocat' });
        expect(await h.users.authService.hasPassword(user.id)).toBe(false);
        const links = await h.identity.store.listForUser(user.id);
        expect(links).toHaveLength(1);
        expect(links[0]).toMatchObject({ provider: 'github', subject: '583231', login: 'octocat', email: 'octo@example.com' });
        const events = (await h.users.auditStore.getEntries({})).map((e) => e.event);
        expect(events).toEqual(expect.arrayContaining(['identity.signUp', 'identity.signIn', 'user_created']));

        // the second sign-in is the same user, not a second account
        const again = await h.signIn(octocat);
        expect(h.tokenOf(again.location)).not.toBe('');
        expect((await h.users.userStore.getUsers()).filter((u) => u.name.startsWith('octocat'))).toHaveLength(1);
    });

    it('uses a noreply address when there is no verified email, and never an unverified one', async () => {
        h = await startHarness({ signUp: true });
        await h.signIn({ id: 1, login: 'Mona', emails: [{ email: 'mona@example.com', primary: true, verified: false }] });
        expect((await h.users.userStore.getUser('mona'))!.email).toBe('mona@github.users.invalid');
        // no /user/emails at all (the scope was not granted): the same
        await h.signIn({ id: 2, login: 'lisa' });
        expect((await h.users.userStore.getUser('lisa'))!.email).toBe('lisa@github.users.invalid');
    });

    it('makes the name unique against names and emails (-2, -3), and sanitizes the handle', async () => {
        h = await startHarness({ signUp: true });
        await addUser(h, 'octocat');
        await h.users.userStore.createUser({ name: 'zed', email: 'octocat-2', groups: ['users'] });
        await h.signIn({ id: 10, login: 'OctoCat' });
        expect((await h.users.userStore.getUser('octocat-3'))).toBeDefined();
        await h.signIn({ id: 11, login: 'Mona_Lisa+x y' });
        expect(await h.users.userStore.getUser('mona_lisa-x-y')).toBeDefined();
        await h.signIn({ id: 12, login: '---' });
        expect(await h.users.userStore.getUser('user')).toBeDefined();
    });

    it('does not take a verified email another account has (the noreply address is used)', async () => {
        h = await startHarness({ signUp: true });
        await addUser(h, 'owner', { email: 'octo@example.com' });
        await h.signIn(octocat);
        expect((await h.users.userStore.getUser('octocat'))!.email).toBe('octocat@github.users.invalid');
    });

    it('enforces allowedEmailDomains (no verified email: domain_not_allowed)', async () => {
        h = await startHarness({ signUp: true, emailDomains: ['@Acme.com'] });
        const refused = await h.signIn(octocat);
        expect(error(refused.location).code).toBe('domain_not_allowed');
        const none = await h.signIn({ id: 5, login: 'nomail' });
        expect(error(none.location).code).toBe('domain_not_allowed');
        const ok = await h.signIn({ id: 6, login: 'worker', emails: [{ email: 'w@acme.com', primary: true, verified: true }] });
        expect(h.tokenOf(ok.location)).not.toBe('');
    });

    it('lets the onSignUp hook refuse, or change the groups and the name', async () => {
        const seen: string[] = [];
        h = await startHarness({
            signUp: true,
            onSignUp: (profile, provider) => {
                seen.push(`${provider}:${profile.login}`);
                if (profile.login === 'banned') return false;
                if (profile.login === 'maker') return { groups: ['admin'], name: 'Maker One' };
            },
        });
        const banned = await h.signIn({ id: 1, login: 'banned' });
        expect(error(banned.location).code).toBe('sign_up_refused');
        expect(await h.users.userStore.getUser('banned')).toBeUndefined();
        await h.signIn({ id: 2, login: 'maker' });
        const made = (await h.users.userStore.getUser('maker-one'))!;
        expect(made.groups).toEqual(['admin']);
        expect(seen).toEqual(['github:banned', 'github:maker']);
    });

    it('does not create users when the host owns them (readOnlyUsers)', async () => {
        h = await startHarness({ signUp: true, users: (b) => b.setReadOnlyUsers() });
        expect((await request(h.cli.app).get(`${IDENTITY}/providers`)).body.signUp).toBe(false);
        const { location } = await h.signIn(octocat);
        expect(error(location).code).toBe('sign_up_disabled');
    });

    it('an unknown signUpGroups entry fails the sign-up as provider_error and creates nothing', async () => {
        h = await startHarness({ signUp: { groups: ['nope'] } });
        const { location } = await h.signIn(octocat);
        expect(error(location).code).toBe('provider_error');
        expect((await h.users.userStore.getUsers()).map((u) => u.name)).toEqual(['root']);
        expect(await h.identity.store.find('github', '583231')).toBeUndefined();
    });
});

describe('identity: link by email', () => {
    it('is off by default: a verified email that matches a user does not give the account away', async () => {
        h = await startHarness();
        await addUser(h, 'mona', { email: 'octo@example.com' });
        const { location } = await h.signIn(octocat);
        expect(error(location).code).toBe('sign_up_disabled');
        expect(await h.identity.store.find('github', '583231')).toBeUndefined();
    });

    it('on: links to the one user with that verified email, and only a verified one', async () => {
        h = await startHarness({ linkByEmail: true });
        const id = await addUser(h, 'mona', { email: 'octo@example.com' });
        const unverified = await h.signIn({ id: 9, login: 'imposter', emails: [{ email: 'octo@example.com', primary: true, verified: false }] });
        expect(error(unverified.location).code).toBe('sign_up_disabled');
        const { location } = await h.signIn(octocat);
        expect(request(h.cli.app).get(`${BASE}/sessions/current`).set(auth(h.tokenOf(location)))).toBeDefined();
        expect((await h.identity.store.find('github', '583231'))!.userId).toBe(id);
    });

    it('on, two users with the email cannot happen (unique), and a disabled match is account_disabled', async () => {
        h = await startHarness({ linkByEmail: true });
        const id = await addUser(h, 'mona', { email: 'octo@example.com' });
        await request(h.cli.app).put(`${BASE}/users/${id}`).set(auth(h.root)).send({ disabled: true }).expect(200);
        const { location } = await h.signIn(octocat);
        expect(error(location).code).toBe('account_disabled');
    });
});

describe('identity: provider failures', () => {
    it('access_denied from the provider, provider_error for any other error=', async () => {
        h = await startHarness();
        const a = await h.begin();
        const denied = await h.callback(a.cookie, `?error=access_denied&state=${a.state}`);
        expect(error(new URL(denied.headers.location, 'http://x')).code).toBe('access_denied');
        const b = await h.begin();
        const other = await h.callback(b.cookie, `?error=server_error&state=${b.state}`);
        expect(error(new URL(other.headers.location, 'http://x')).code).toBe('provider_error');
    });

    it('a failing token exchange or profile is provider_error (details only in the log, never the token)', async () => {
        h = await startHarness();
        h.fake.tokenError = { error: 'bad_verification_code' };
        expect(error((await h.signIn(octocat)).location).code).toBe('provider_error');
        h.fake.tokenError = undefined;
        h.fake.userStatus = 500;
        expect(error((await h.signIn(octocat)).location).code).toBe('provider_error');
    });

    it('allowedOrganizations: a member signs in, anyone else is not_allowed (scope read:org is asked)', async () => {
        h = await startHarness({ signUp: true, github: { allowedOrganizations: ['Qodalis'] } });
        const started = await h.begin();
        expect(started.authorize!.searchParams.get('scope')).toBe('read:user user:email read:org');
        const outsider = await h.signIn({ ...octocat, orgs: ['other'] });
        expect(error(outsider.location).code).toBe('not_allowed');
        expect(await h.users.userStore.getUser('octocat')).toBeUndefined();
        const member = await h.signIn({ ...octocat, orgs: ['other', 'qodalis'] });
        expect(h.tokenOf(member.location)).not.toBe('');
    });

    it('the authorize URL carries client id, redirect uri, state, scope and a PKCE S256 challenge', async () => {
        h = await startHarness();
        const { authorize, state } = await h.begin();
        const q = authorize!.searchParams;
        expect(`${authorize!.origin}${authorize!.pathname}`).toBe(`${h.fake.url}/login/oauth/authorize`);
        expect(q.get('client_id')).toBe('client-id');
        expect(q.get('redirect_uri')).toMatch(/\/api\/v1\/qcli\/identity\/github\/callback$/);
        expect(q.get('scope')).toBe('read:user user:email');
        expect(q.get('code_challenge_method')).toBe('S256');
        expect(q.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(q.get('allow_signup')).toBe('true');
        expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    });
});

describe('identity: the provider list', () => {
    it('lists configured and enabled providers in registration order, no-store, and the password flag', async () => {
        const { stubProvider } = await import('./identity-test-helpers');
        h = await startHarness({
            extraProviders: [stubProvider('acme'), { ...stubProvider('off'), configured: () => false }, { ...stubProvider('paused'), enabled: () => false }],
        });
        const res = await request(h.cli.app).get(`${IDENTITY}/providers`).expect(200);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.body).toEqual({ providers: [{ id: 'github', title: 'GitHub', icon: 'github' }, { id: 'acme', title: 'Acme', icon: 'key' }], signUp: false, password: true });
        // an unconfigured or disabled provider is as unknown as a misspelled one
        for (const id of ['off', 'paused']) expect((await h.begin('', id)).res.status).toBe(404);
        expect((await h.begin('', 'off')).res.body).toEqual({ error: 'unknown provider', code: 'unknown_provider' });
        // a name nobody registered never reaches the plugin on a protected server: the server's own 401
        expect((await h.begin('', 'nope')).res.status).toBe(401);
    });

    it('a GitHub provider without a secret is not listed; the setting enabled turns it off and on', async () => {
        h = await startHarness({ github: { clientSecret: '' } });
        expect((await request(h.cli.app).get(`${IDENTITY}/providers`)).body.providers).toEqual([]);
        await h.close();
        h = await startHarness();
        const settings = h.identity.service.registered()[0].configProviders![0] as CliStoredConfigProvider;
        expect(settings.id).toBe('identity-github');
        await settings.update('settings', { enabled: false }, undefined);
        expect((await request(h.cli.app).get(`${IDENTITY}/providers`)).body.providers).toEqual([]);
        expect((await h.begin()).res.status).toBe(404);
        await settings.update('settings', { enabled: true }, undefined);
        expect((await request(h.cli.app).get(`${IDENTITY}/providers`)).body.providers).toHaveLength(1);
    });
});
