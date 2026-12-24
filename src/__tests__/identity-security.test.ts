/**
 * Identity plugin security rules (contract 10): state and cookie checks, returnTo validation, rate limits, the password
 * form switch, PKCE, and the access token never leaving the plugin.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { deriveCookieKey, openCookie, sealCookie, type AttemptCookie } from '../../plugins/identity/index';
import { BASE, IDENTITY, SECRET, ACCESS_TOKEN, addUser, auth, loginAs, startHarness, stubProvider, type FakeProfile, type Harness } from './identity-test-helpers';

const octocat: FakeProfile = { id: 583231, login: 'octocat', emails: [{ email: 'octo@example.com', primary: true, verified: true }] };
let h: Harness | undefined;
afterEach(async () => {
    vi.restoreAllMocks();
    await h?.close();
    h = undefined;
});

const key = deriveCookieKey(SECRET);
const attempt = (extra: Partial<AttemptCookie> = {}): AttemptCookie => ({ state: 'known-state', verifier: 'v', provider: 'github', returnTo: '/qcli/admin/', mode: 'signin', exp: Date.now() + 60_000, ...extra });
const cookieFor = (a: AttemptCookie) => `qcli_identity=${sealCookie(key, a)}`;
const where = (res: request.Response) => new URL(res.headers.location as string, 'http://server.test');

describe('identity: state and cookie', () => {
    it('no cookie, a missing or different state: invalid_state (the cookie is cleared all the same)', async () => {
        h = await startHarness();
        const noCookie = await h.callback(undefined, '?code=x&state=y');
        expect(noCookie.status).toBe(302);
        expect(where(noCookie).searchParams.get('identityError')).toBe('invalid_state');
        expect(String(noCookie.headers['set-cookie'])).toMatch(/qcli_identity=; Max-Age=0/);

        const started = await h.begin();
        const wrong = await h.callback(started.cookie, '?code=x&state=not-the-state');
        expect(where(wrong).searchParams.get('identityError')).toBe('invalid_state');
        const missing = await h.callback(started.cookie, '?code=x');
        expect(where(missing).searchParams.get('identityError')).toBe('invalid_state');
        // the attempt is not consumed by a wrong state on the server, but the browser's cookie is gone: nothing can resume it
        expect(String(missing.headers['set-cookie'])).toMatch(/Max-Age=0/);
    });

    it('an expired, tampered or foreign-key cookie is invalid_state', async () => {
        h = await startHarness();
        const expired = await h.callback(cookieFor(attempt({ exp: Date.now() - 1 })), '?code=x&state=known-state');
        expect(where(expired).searchParams.get('identityError')).toBe('invalid_state');

        const sealed = cookieFor(attempt());
        const middle = Math.floor(sealed.length / 2);
        const tampered = `${sealed.slice(0, middle)}${sealed[middle] === 'A' ? 'B' : 'A'}${sealed.slice(middle + 1)}`;
        expect(where(await h.callback(tampered, '?error=access_denied&state=known-state')).searchParams.get('identityError')).toBe('invalid_state');

        const otherKey = deriveCookieKey('another-secret');
        const forged = `qcli_identity=${sealCookie(otherKey, attempt())}`;
        expect(where(await h.callback(forged, '?error=access_denied&state=known-state')).searchParams.get('identityError')).toBe('invalid_state');
        // sanity: the same cookie sealed with the right key is accepted
        expect(where(await h.callback(sealed, '?error=access_denied&state=known-state')).searchParams.get('identityError')).toBe('access_denied');
    });

    it('a cookie made for another provider is invalid_state', async () => {
        h = await startHarness({ extraProviders: [stubProvider('acme')] });
        const acme = await h.begin('', 'acme');
        expect(acme.res.status).toBe(302);
        const res = await h.callback(acme.cookie, `?code=x&state=${acme.state}`);
        expect(where(res).searchParams.get('identityError')).toBe('invalid_state');
        expect(where(res).searchParams.get('provider')).toBe('github');
    });

    it('a PKCE verifier that does not belong to the challenge is refused by the provider: provider_error', async () => {
        h = await startHarness();
        const started = await h.begin();
        const code = h.fake.authorize(octocat, 'a-challenge-of-another-verifier');
        const res = await h.callback(started.cookie, `?code=${code}&state=${started.state}`);
        expect(where(res).searchParams.get('identityError')).toBe('provider_error');
    });

    it('the cookie is sealed: version prefix, no plaintext state or verifier, attributes as the contract says', async () => {
        h = await startHarness();
        const started = await h.begin();
        const header = String(started.res.headers['set-cookie']);
        expect(header).toMatch(/^qcli_identity=v1\.[A-Za-z0-9_-]+; Max-Age=600; Path=\/api\/v1\/qcli\/identity; HttpOnly; SameSite=Lax$/);
        const opened = openCookie(key, started.cookie.split('=').slice(1).join('='))!;
        expect(opened).toMatchObject({ state: started.state, provider: 'github', returnTo: '/qcli/admin/', mode: 'signin' });
        expect(opened.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(started.cookie).not.toContain(started.state!);
        expect(started.res.headers['cache-control']).toBe('no-store');
    });

    it('Secure on https (a trusted proxy’s X-Forwarded-Proto, or an https publicUrl), and the callback clears it the same way', async () => {
        h = await startHarness({ trustProxy: true });
        const res = await request(h.cli.app).get(`${IDENTITY}/github/start`).set('X-Forwarded-Proto', 'https').set('X-Forwarded-Host', 'cli.example.com');
        expect(String(res.headers['set-cookie'])).toMatch(/; HttpOnly; SameSite=Lax; Secure$/);
        expect(new URL(res.headers.location).searchParams.get('redirect_uri')).toBe('https://cli.example.com/api/v1/qcli/identity/github/callback');
        const done = await request(h.cli.app).get(`${IDENTITY}/github/callback?state=x`).set('X-Forwarded-Proto', 'https').set('X-Forwarded-Host', 'cli.example.com');
        expect(String(done.headers['set-cookie'])).toMatch(/Max-Age=0.*; Secure$/);
        await h.close();

        h = await startHarness({ publicUrl: 'https://plugins.example.com/' });
        const pub = await h.begin();
        expect(String(pub.res.headers['set-cookie'])).toMatch(/; Secure$/);
        expect(pub.authorize!.searchParams.get('redirect_uri')).toBe('https://plugins.example.com/api/v1/qcli/identity/github/callback');
    });
});

describe('identity: returnTo', () => {
    it('accepts root-relative paths and refuses everything that could leave the server', async () => {
        h = await startHarness();
        for (const ok of ['/', '/x', '/qcli/admin/account?tab=1#f', '/a/b%20c']) {
            const { res, cookie } = await h.begin(`?returnTo=${encodeURIComponent(ok)}`);
            expect(res.status, ok).toBe(302);
            expect(openCookie(key, cookie.split('=').slice(1).join('='))!.returnTo).toBe(ok);
        }
        for (const bad of ['//evil.com', '/\\evil.com', '/x\\y', 'https://evil.com/', 'http://localhost:1/', 'javascript:alert(1)', 'data:text/html,x', 'evil.com', '', '/a b', '/x\r\nSet-Cookie: a=b', `/${'x'.repeat(2100)}`]) {
            const { res } = await h.begin(`?returnTo=${encodeURIComponent(bad)}`);
            expect(res.status, JSON.stringify(bad)).toBe(400);
            expect(res.body.code).toBe('invalid_return');
        }
        expect((await h.begin('?returnTo=/x&returnTo=/y')).res.status).toBe(400);
        expect((await h.begin('?mode=other')).res.body.code).toBe('invalid_mode');
    });

    it('accepts absolute URLs only for allowedReturnOrigins (exact origin, no credentials)', async () => {
        h = await startHarness({ returnOrigins: ['https://plugins.qodalis.com', 'http://localhost:4200/'] });
        for (const ok of ['https://plugins.qodalis.com/', 'https://plugins.qodalis.com/a?b=1', 'http://localhost:4200/x']) {
            expect((await h.begin(`?returnTo=${encodeURIComponent(ok)}`)).res.status, ok).toBe(302);
        }
        for (const bad of ['https://plugins.qodalis.com.evil.com/', 'https://evil.com/https://plugins.qodalis.com/', 'http://plugins.qodalis.com/', 'https://plugins.qodalis.com:8443/', 'https://user:pw@plugins.qodalis.com/', 'ftp://plugins.qodalis.com/']) {
            expect((await h.begin(`?returnTo=${encodeURIComponent(bad)}`)).res.status, bad).toBe(400);
        }
    });

    it('the callback goes to the returnTo of the cookie, which is checked again; the token is a fragment, errors a query', async () => {
        h = await startHarness({ signUp: true, returnOrigins: ['https://plugins.qodalis.com'] });
        const signedIn = await h.signIn(octocat, { query: `?returnTo=${encodeURIComponent('https://plugins.qodalis.com/after?x=1#old')}` });
        expect(signedIn.res.headers.location).toMatch(/^https:\/\/plugins\.qodalis\.com\/after\?x=1#token=[0-9a-f]{64}$/);

        // a cookie sealed with the right key but a returnTo the server would never have accepted
        const forged = await h.callback(cookieFor(attempt({ returnTo: '//evil.com/x' })), '?error=access_denied&state=known-state');
        expect(forged.headers.location).toBe('/qcli/admin/?identityError=access_denied&provider=github');
        const absolute = await h.callback(cookieFor(attempt({ returnTo: 'https://evil.com/' })), '?error=access_denied&state=known-state');
        expect(absolute.headers.location).toBe('/qcli/admin/?identityError=access_denied&provider=github');

        const failed = await h.callback(cookieFor(attempt({ returnTo: '/x?a=1&identityError=old#frag' })), '?error=access_denied&state=known-state');
        expect(failed.headers.location).toBe('/x?a=1&identityError=access_denied&provider=github#frag');
    });
});

describe('identity: rate limits', () => {
    it('/start answers 429 rate_limited after 30 a minute per address', async () => {
        h = await startHarness();
        for (let i = 0; i < 30; i++) expect((await h.begin()).res.status).toBe(302);
        const limited = await h.begin();
        expect(limited.res.status).toBe(429);
        expect(limited.res.body).toEqual({ error: 'too many requests, try again later', code: 'rate_limited' });
    });

    it('/callback redirects with identityError=rate_limited', async () => {
        h = await startHarness();
        for (let i = 0; i < 30; i++) await h.callback(undefined, '?state=x');
        const limited = await h.callback(undefined, '?state=x');
        expect(limited.status).toBe(302);
        expect(where(limited).searchParams.get('identityError')).toBe('rate_limited');
    });
});

describe('identity: the password form switch', () => {
    it('off: members of admin still sign in, everyone else gets 403 password_sign_in_disabled after the right password', async () => {
        h = await startHarness({ passwordSignIn: false });
        await addUser(h, 'mona');
        await addUser(h, 'boss', { groups: ['admin'] });
        const login = (username: string, password: string) => request(h!.cli.app).post(`${BASE}/sessions`).send({ username, password });
        expect((await login('root', 'rootpass1')).status).toBe(201);
        expect((await login('boss', 'bosspass')).status).toBe(201);
        const refused = await login('mona', 'monapass');
        expect(refused.status).toBe(403);
        expect(refused.body).toEqual({ error: 'password sign-in is disabled', code: 'password_sign_in_disabled' });
        // a wrong password is still 401: the refusal tells a stranger nothing about who exists
        expect((await login('mona', 'wrong')).status).toBe(401);
        expect((await login('nobody', 'wrong')).status).toBe(401);
        expect((await request(h.cli.app).get(`${IDENTITY}/providers`)).body.password).toBe(false);
        expect((await h.users.auditStore.getEntries({})).some((e) => e.event === 'login_failed' && e.username === 'mona')).toBe(true);
    });

    it('follows the setting live (config provider identity), and changes nothing by default', async () => {
        h = await startHarness();
        await addUser(h, 'mona');
        const login = () => request(h!.cli.app).post(`${BASE}/sessions`).send({ username: 'mona', password: 'monapass' });
        expect((await login()).status).toBe(201);
        const settings = h.identity.configProviders.find((c) => c.id === 'identity') as unknown as { update(s: string, c: object, v: undefined): Promise<unknown> };
        await settings.update('settings', { passwordSignIn: false }, undefined);
        expect((await login()).status).toBe(403);
        expect((await request(h.cli.app).get(`${IDENTITY}/providers`)).body.password).toBe(false);
        await settings.update('settings', { passwordSignIn: true }, undefined);
        expect((await login()).status).toBe(201);
    });

    it('signing in with a provider still works while the form is off', async () => {
        h = await startHarness({ passwordSignIn: false, signUp: true });
        const { location } = await h.signIn(octocat);
        expect(h.tokenOf(location)).not.toBe('');
    });
});

describe('identity: the provider’s access token', () => {
    it('is never in a response, a redirect, a header, a log line or the audit log; it only goes to the provider', async () => {
        const logged: string[] = [];
        for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
            vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' ')));
        }
        h = await startHarness({ signUp: true });
        const seen: string[] = [];
        const note = (res: request.Response) => seen.push(JSON.stringify([res.status, res.headers, res.text, res.body]));

        const ok = await h.signIn(octocat);
        note(ok.res);
        const token = h.tokenOf(ok.location);
        note(await request(h.cli.app).get(`${BASE}/sessions/current`).set(auth(token)));
        note(await request(h.cli.app).get(`${IDENTITY}/links`).set(auth(token)));
        note(await request(h.cli.app).get(`${IDENTITY}/providers`));
        // failures with the token already issued: the profile call fails, the organizations are refused
        h.fake.userStatus = 500;
        note((await h.signIn(octocat)).res);
        h.fake.userStatus = undefined;
        const links = await h.users.auditStore.getEntries({});

        expect(seen.join('\n')).not.toContain(ACCESS_TOKEN);
        expect(logged.join('\n')).not.toContain(ACCESS_TOKEN);
        expect(JSON.stringify(links)).not.toContain(ACCESS_TOKEN);
        expect(JSON.stringify(await h.identity.store.listForUser((await h.users.userStore.getUser('octocat'))!.id))).not.toContain(ACCESS_TOKEN);
        // it did go to the provider, as a bearer token
        expect(h.fake.requests.some((r) => r.url === '/user' && r.headers.authorization === `Bearer ${ACCESS_TOKEN}`)).toBe(true);
        // the client secret goes to the token endpoint only, and the code verifier with it
        const exchange = h.fake.requests.find((r) => r.url === '/login/oauth/access_token')!;
        expect(new URLSearchParams(exchange.body).get('client_secret')).toBe('client-secret');
        expect(new URLSearchParams(exchange.body).get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(exchange.headers.accept).toBe('application/json');
        expect(h.fake.requests.find((r) => r.url === '/user')!.headers['user-agent']).toBe('qodalis-cli-server');
        expect(`${seen.join('')}${logged.join('')}`).not.toContain('client-secret');
    });
});
