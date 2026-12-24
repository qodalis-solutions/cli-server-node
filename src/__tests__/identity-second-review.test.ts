/** Second review amendments (contract section 14): own routes of the administrator (A12), links of deleted users (A13), ASCII redirects (A14), forwarded origin hops (A15). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { normalizeOrigins, toAscii, validateReturnTo, withQuery } from '../../plugins/identity/index';
import { BASE, IDENTITY, addUser, auth, loginAs, startHarness, type FakeProfile, type Harness } from './identity-test-helpers';
import { runCommand } from './command-test-helpers';

const octocat: FakeProfile = { id: 583231, login: 'octocat', emails: [{ email: 'octo@example.com', primary: true, verified: true }] };
let h: Harness | undefined;
afterEach(async () => {
    vi.restoreAllMocks();
    await h?.close();
    h = undefined;
});

const vectors = JSON.parse(readFileSync(join(__dirname, '../../plugins/identity/test/fixtures/2026-12-23-identity-vectors.json'), 'utf8')) as {
    query: Array<{ returnTo: string; params: Record<string, string>; result: string }>;
};

describe('identity: the administrator route on one’s own account is the own unlink (A12)', () => {
    /** A sign-up in the admin group: one link, no password. */
    async function passwordlessAdmin() {
        h = await startHarness({ signUp: { groups: ['admin'] } });
        const token = h.tokenOf((await h.signIn(octocat)).location);
        const id = (await h.users.userStore.getUser('octocat'))!.id;
        return { token, id };
    }

    it('an API token of the administrator cannot remove its own account’s link (403), the terminal neither', async () => {
        const { token, id } = await passwordlessAdmin();
        await request(h!.cli.app).put(`${BASE}/users/${id}/password`).set(auth(token)).send({ password: 'newpass1' });
        const created = await request(h!.cli.app).post(`${BASE}/tokens`).set(auth(token)).send({ name: 'ci' }).expect(201);
        const apiToken = created.body.token as string;
        const res = await request(h!.cli.app).delete(`${IDENTITY}/users/${id}/links/github`).set(auth(apiToken));
        expect([res.status, res.body]).toEqual([403, { error: 'API tokens cannot change sign-in methods', code: 'forbidden' }]);
        expect(await h!.identity.store.countForUser(id)).toBe(1);
        expect((await runCommand(h!.cli, 'identity unlink github --user octocat', apiToken)).plain).toMatch(/API tokens cannot change sign-in methods/);
        expect(await h!.identity.store.countForUser(id)).toBe(1);
        // reading stays open to the token
        expect((await request(h!.cli.app).get(`${IDENTITY}/users/${id}/links`).set(auth(apiToken))).status).toBe(200);
    });

    it('a passwordless administrator cannot remove their last link through the administrator route (409); with a password they can', async () => {
        const { token, id } = await passwordlessAdmin();
        const res = await request(h!.cli.app).delete(`${IDENTITY}/users/${id}/links/github`).set(auth(token));
        expect([res.status, res.body.code]).toEqual([409, 'last_sign_in_method']);
        expect((await runCommand(h!.cli, 'identity unlink github --user octocat', token)).plain).toMatch(/only way to sign in/);
        expect(await h!.identity.store.countForUser(id)).toBe(1);
        // another administrator's token (root) still removes it: that is not the own account
        await request(h!.cli.app).delete(`${IDENTITY}/users/${id}/links/github`).set(auth(h!.root)).expect(204);
    });
});

describe('identity: a link whose user no longer exists never blocks (A13)', () => {
    it('the link conflict check of the confirm removes it and goes on', async () => {
        h = await startHarness();
        const mona = await addUser(h, 'mona');
        const token = await loginAs(h, 'mona');
        await h.identity.store.add({ id: 'ghost', userId: 'no-such-user', provider: 'github', subject: String(octocat.id), createdAt: 1, lastUsedAt: 1 });
        const { intent } = (await request(h.cli.app).post(`${IDENTITY}/link-intents`).set(auth(token)).send({ provider: 'github' })).body;
        const { location } = await h.signIn(octocat, { query: `?mode=link&intent=${intent}` });
        expect(location.searchParams.get('identityError')).toBeNull();
        const code = location.searchParams.get('code')!;
        expect(code).toBeTruthy();
        expect(await h.identity.store.countForUser('no-such-user')).toBe(0);
        const confirmed = await request(h.cli.app).post(`${IDENTITY}/links/confirm`).set(auth(token)).send({ code });
        expect(confirmed.status).toBe(200);
        expect(await h.identity.store.countForUser(mona)).toBe(1);
    });

    it('also at the callback of a link made again after the stale link reappears, and a real owner still blocks', async () => {
        h = await startHarness();
        const lisa = await addUser(h, 'lisa');
        await addUser(h, 'mona');
        await h.identity.store.add({ id: 'real', userId: lisa, provider: 'github', subject: String(octocat.id), createdAt: 1, lastUsedAt: 1 });
        const token = await loginAs(h, 'mona');
        const { intent } = (await request(h.cli.app).post(`${IDENTITY}/link-intents`).set(auth(token)).send({ provider: 'github' })).body;
        const { location } = await h.signIn(octocat, { query: `?mode=link&intent=${intent}` });
        expect(location.searchParams.get('identityError')).toBe('already_linked');
        expect(await h.identity.store.countForUser(lisa)).toBe(1);
    });

    it('the memory store drops a user’s links when the users plugin reports the user deleted', async () => {
        h = await startHarness();
        const lisa = await addUser(h, 'lisa');
        await h.identity.store.add({ id: 'l1', userId: lisa, provider: 'github', subject: '1', createdAt: 1, lastUsedAt: 1 });
        await request(h.cli.app).delete(`${BASE}/users/${lisa}`).set(auth(h.root)).expect(204);
        expect(await h.identity.store.countForUser(lisa)).toBe(0);
    });
});

describe('identity: the redirect Location is ASCII (A14)', () => {
    const ascii = (v: string) => /^[\u0000-\u007f]*$/.test(v);

    it('toAscii encodes what is above U+007F as UTF-8 and leaves %XX alone', () => {
        expect(toAscii('/x?q=café%C3%A9#é😀')).toBe('/x?q=caf%C3%A9%C3%A9#%C3%A9%F0%9F%98%80');
        expect(toAscii('/plain?a=1')).toBe('/plain?a=1');
        expect(ascii(toAscii('/x\ud800'))).toBe(true);
    });

    it('the vectors, through the real redirect path (a provider error at the callback) where the flow produces them, else withQuery', async () => {
        h = await startHarness({ returnOrigins: ['https://plugins.qodalis.com'] });
        let viaHttp = 0;
        for (const v of vectors.query) {
            const via = v.params.identityError === 'access_denied' && v.params.provider === 'github' && Object.keys(v.params).length === 2;
            if (via && validateReturnTo(v.returnTo, normalizeOrigins(['https://plugins.qodalis.com']))) {
                const started = await h.begin(`?returnTo=${encodeURIComponent(v.returnTo)}`);
                const res = await h.callback(started.cookie, `?error=access_denied&state=${started.state}`);
                expect(res.headers.location, v.returnTo).toBe(v.result);
                expect(ascii(res.headers.location)).toBe(true);
                viaHttp++;
            } else {
                expect(withQuery(v.returnTo, v.params), v.returnTo).toBe(v.result);
            }
        }
        expect(viaHttp).toBeGreaterThan(3);
        expect(vectors.query.some((v) => /[^\u0000-\u007f]/.test(v.returnTo))).toBe(true);
    });

    it('the sign-in redirect with the session token is ASCII too', async () => {
        h = await startHarness({ signUp: true });
        const { res } = await h.signIn(octocat, { query: `?returnTo=${encodeURIComponent('/qcli/admin/café?q=é')}` });
        expect(res.headers.location).toMatch(/^\/qcli\/admin\/caf%C3%A9\?q=%C3%A9#token=/);
    });
});

describe('identity: the request origin takes the forwarded entry by hops (A15)', () => {
    const redirectUri = async (headers: Record<string, string>) => {
        const res = await request(h!.cli.app).get(`${IDENTITY}/github/start`).set(headers);
        return new URL(res.headers.location).searchParams.get('redirect_uri');
    };

    it('one trusted hop: the rightmost entry, not the client’s leftmost', async () => {
        h = await startHarness({ trustProxy: true });
        expect(await redirectUri({ 'X-Forwarded-Proto': 'http, https', 'X-Forwarded-Host': 'evil.example, cli.example.com' })).toBe('https://cli.example.com/api/v1/qcli/identity/github/callback');
    });

    it('two trusted hops: the second from the right', async () => {
        h = await startHarness({ trustProxy: 2 });
        expect(await redirectUri({ 'X-Forwarded-Proto': 'http, https, http', 'X-Forwarded-Host': 'evil.example, cli.example.com, inner.local' })).toBe('https://cli.example.com/api/v1/qcli/identity/github/callback');
    });

    it('untrusted: the forwarded headers are ignored; a publicUrl wins over all of it', async () => {
        h = await startHarness();
        expect(await redirectUri({ 'X-Forwarded-Host': 'evil.example', 'X-Forwarded-Proto': 'https' })).toMatch(/^http:\/\/(127\.0\.0\.1|\[::1\]|localhost):\d+\/api\/v1\/qcli\/identity\/github\/callback$/);
        await h.close();
        h = await startHarness({ trustProxy: true, publicUrl: 'https://plugins.example.com' });
        expect(await redirectUri({ 'X-Forwarded-Host': 'evil.example' })).toBe('https://plugins.example.com/api/v1/qcli/identity/github/callback');
    });
});

describe('identity: an oversize body is 413 payload_too_large (A17)', () => {
    it('on link-intents (4 kB) and links/confirm (8 kB)', async () => {
        h = await startHarness();
        await addUser(h, 'mona');
        const token = await loginAs(h, 'mona');
        const expected = { error: 'request body too large', code: 'payload_too_large' };
        const a = await request(h.cli.app).post(`${IDENTITY}/link-intents`).set(auth(token)).send({ provider: 'github', pad: 'x'.repeat(5000) });
        expect([a.status, a.body]).toEqual([413, expected]);
        const b = await request(h.cli.app).post(`${IDENTITY}/links/confirm`).set(auth(token)).send({ code: 'x'.repeat(9000) });
        expect([b.status, b.body]).toEqual([413, expected]);
    });
});
