/**
 * Test harness of the identity plugin: a fake GitHub (authorize is a no-op the test performs, token, user, emails, orgs)
 * on a real port, and a real server (`createCliServer`) with the users plugin (protected), the identity plugin and the
 * GitHub provider pointed at the fake.
 */
import { createHash } from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { expect } from 'vitest';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliUsersBuilder, type UsersPluginResult } from '../../plugins/users/index';
import { CliIdentityBuilder, type CliIdentityPluginResult, type ICliIdentityProvider, type ICliIdentityStore } from '../../plugins/identity/index';
import { gitHubIdentityProvider, type GitHubIdentityOptions } from '../../plugins/identity-github/index';

export const BASE = '/api/v1/qcli';
export const IDENTITY = `${BASE}/identity`;
export const ROOT_PASS = 'rootpass1';
export const SECRET = 'test-identity-secret';
/** What the fake issues as an access token: it must never appear in a response, a redirect or a log. */
export const ACCESS_TOKEN = 'gho_FAKE_ACCESS_TOKEN_must_never_leak';

export interface FakeProfile {
    id: number;
    login: string;
    name?: string;
    avatar_url?: string;
    /** `/user/emails`; absent: 404 (the scope was not granted). */
    emails?: Array<{ email: string; primary: boolean; verified: boolean }>;
    orgs?: string[];
}

export interface Recorded {
    method: string;
    url: string;
    headers: http.IncomingHttpHeaders;
    body: string;
}

/** GitHub as far as the provider uses it. */
export class FakeGitHub {
    readonly requests: Recorded[] = [];
    private readonly codes = new Map<string, { profile: FakeProfile; challenge: string }>();
    private server!: http.Server;
    url = '';
    /** The token endpoint answers this body (status 200) instead of a token. */
    tokenError?: Record<string, unknown>;
    /** `/user` answers this status. */
    userStatus?: number;

    async start(): Promise<this> {
        this.server = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => this.handle(req, res, Buffer.concat(chunks).toString('utf8')));
        });
        await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
        this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
        return this;
    }

    async close(): Promise<void> {
        this.server.closeAllConnections?.();
        await new Promise<void>((resolve) => this.server.close(() => resolve()));
    }

    /** The person approved at GitHub: a code bound to the PKCE challenge the authorize URL carried. */
    authorize(profile: FakeProfile, challenge: string): string {
        const code = `code-${this.codes.size + 1}`;
        this.codes.set(code, { profile, challenge });
        return code;
    }

    private handle(req: http.IncomingMessage, res: http.ServerResponse, body: string): void {
        this.requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
        const json = (status: number, value: unknown) => {
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(value));
        };
        const path = (req.url ?? '').split('?')[0];
        const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1];
        if (req.method === 'POST' && path === '/login/oauth/access_token') {
            if (this.tokenError) return json(200, this.tokenError);
            const form = new URLSearchParams(body);
            const entry = this.codes.get(form.get('code') ?? '');
            const verifier = form.get('code_verifier') ?? '';
            const ok = entry && form.get('client_id') === 'client-id' && form.get('client_secret') === 'client-secret' && createHash('sha256').update(verifier).digest('base64url') === entry.challenge;
            if (!ok) return json(200, { error: 'bad_verification_code' });
            this.codes.delete(form.get('code')!);
            this.issued.set(ACCESS_TOKEN, entry!.profile);
            return json(200, { access_token: ACCESS_TOKEN, token_type: 'bearer', scope: 'read:user,user:email' });
        }
        const profile = bearer ? this.issued.get(bearer) : undefined;
        if (!profile) return json(401, { message: 'Bad credentials' });
        if (path === '/user') return this.userStatus ? json(this.userStatus, { message: 'nope' }) : json(200, { id: profile.id, login: profile.login, name: profile.name ?? null, avatar_url: profile.avatar_url ?? null });
        if (path === '/user/emails') return profile.emails ? json(200, profile.emails) : json(404, { message: 'Not Found' });
        if (path === '/user/orgs') return json(200, (profile.orgs ?? []).map((login) => ({ login })));
        json(404, { message: 'Not Found' });
    }
    private readonly issued = new Map<string, FakeProfile>();
}

/** A provider with a fixed id that is configured and never signs anyone in (the cookie of another provider). */
export function stubProvider(id = 'acme'): ICliIdentityProvider {
    return {
        id,
        title: 'Acme',
        icon: 'unknown-icon',
        configured: () => true,
        authorizeUrl: ({ state, redirectUri }) => `https://acme.example/authorize?state=${state}&redirect_uri=${encodeURIComponent(redirectUri)}`,
        profile: async () => ({ subject: 'acme-1' }),
    };
}

export interface HarnessOptions {
    signUp?: boolean | { groups?: string[] };
    linkByEmail?: boolean;
    emailDomains?: string[];
    passwordSignIn?: boolean;
    onSignUp?: Parameters<CliIdentityBuilder['onSignUp']>[0];
    returnOrigins?: string[];
    publicUrl?: string;
    store?: ICliIdentityStore;
    github?: GitHubIdentityOptions | false;
    extraProviders?: ICliIdentityProvider[];
    trustProxy?: boolean | number;
    /** Mount the identity plugin after the server started (a provider added later). */
    users?: (b: CliUsersBuilder) => void;
}

export interface Harness {
    cli: CliServerResult;
    users: UsersPluginResult;
    identity: CliIdentityPluginResult;
    fake: FakeGitHub;
    root: string;
    /** `GET /start`; returns the response, the cookie to send back and the authorize URL's query. */
    begin(query?: string, provider?: string): Promise<{ res: request.Response; cookie: string; authorize?: URL; state?: string }>;
    /** `GET /callback` with the cookie and query. */
    callback(cookie: string | undefined, query: string, provider?: string): Promise<request.Response>;
    /** A whole sign-in: start, approval at the fake GitHub, callback. */
    signIn(profile: FakeProfile, options?: { query?: string; extraCallbackQuery?: string }): Promise<{ res: request.Response; location: URL }>;
    /** A signed-in user's session token, from a sign-in that redirected with `#token=`. */
    tokenOf(location: URL): string;
    close(): Promise<void>;
}

export const cookieOf = (res: request.Response): string => String(res.headers['set-cookie']?.[0] ?? '').split(';')[0];

/** Starts the fake GitHub and a protected server with identity. */
export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
    const fake = await new FakeGitHub().start();
    const cli = createCliServer({ allowAnonymousAdmin: true });
    const usersBuilder = new CliUsersBuilder().setDefaultAdminPassword(ROOT_PASS).setIpRateLimit(10_000).setMinPasswordLength(4);
    if (options.trustProxy) usersBuilder.setTrustProxy(options.trustProxy);
    options.users?.(usersBuilder);
    const users = usersBuilder.build(cli.eventBus);
    await users.ready;
    cli.mountPlugin(users);

    const builder = new CliIdentityBuilder().setSecret(SECRET).useEventBus(cli.eventBus);
    if (options.publicUrl) builder.setPublicUrl(options.publicUrl);
    if (options.signUp) builder.allowSignUp(typeof options.signUp === 'object' ? options.signUp : {});
    if (options.linkByEmail) builder.linkByEmail();
    if (options.emailDomains) builder.allowEmailDomains(...options.emailDomains);
    if (options.passwordSignIn !== undefined) builder.passwordSignIn(options.passwordSignIn);
    if (options.onSignUp) builder.onSignUp(options.onSignUp);
    if (options.returnOrigins) builder.allowReturnOrigins(...options.returnOrigins);
    if (options.store) builder.setStore(options.store);
    if (options.github !== false) builder.addProvider(gitHubIdentityProvider({ clientId: 'client-id', clientSecret: 'client-secret', baseUrl: fake.url, apiUrl: fake.url, ...(options.github ?? {}) }));
    for (const p of options.extraProviders ?? []) builder.addProvider(p);
    const identity = builder.build(users);
    cli.mountPlugin(identity);

    // (a server whose users belong to the host has no root)
    const rootLogin = await request(cli.app).post(`${BASE}/sessions`).send({ username: 'root', password: ROOT_PASS });
    const root = rootLogin.status === 201 ? (rootLogin.body.token as string) : '';

    const begin: Harness['begin'] = async (query = '', provider = 'github') => {
        const res = await request(cli.app).get(`${IDENTITY}/${provider}/start${query}`);
        const location = res.headers.location as string | undefined;
        const authorize = res.status === 302 && location ? new URL(location) : undefined;
        return { res, cookie: cookieOf(res), authorize, state: authorize?.searchParams.get('state') ?? undefined };
    };
    const callback: Harness['callback'] = (cookie, query, provider = 'github') => {
        const req = request(cli.app).get(`${IDENTITY}/${provider}/callback${query}`);
        return cookie ? req.set('Cookie', cookie) : req;
    };
    const harness: Harness = {
        cli,
        users,
        identity,
        fake,
        root,
        begin,
        callback,
        async signIn(profile, o = {}) {
            const started = await begin(o.query);
            if (!started.authorize) throw new Error(`start answered ${started.res.status} ${JSON.stringify(started.res.body)}`);
            const code = fake.authorize(profile, started.authorize.searchParams.get('code_challenge')!);
            const res = await callback(started.cookie, `?code=${code}&state=${started.state}${o.extraCallbackQuery ?? ''}`);
            return { res, location: new URL(res.headers.location as string, 'http://server.test') };
        },
        tokenOf: (location) => new URLSearchParams(location.hash.slice(1)).get('token') ?? '',
        async close() {
            identity.dispose();
            users.dispose();
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
            await fake.close();
        },
    };
    return harness;
}

export const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

/** A user with a password and groups (as the administrator). */
export async function addUser(h: Harness, name: string, extra: Record<string, unknown> = {}): Promise<string> {
    const res = await request(h.cli.app).post(`${BASE}/users`).set(auth(h.root)).send({ name, email: `${name}@example.com`, password: `${name}pass`, ...extra }).expect(201);
    return res.body.id as string;
}

export async function loginAs(h: Harness, name: string, password = `${name}pass`): Promise<string> {
    return (await request(h.cli.app).post(`${BASE}/sessions`).send({ username: name, password }).expect(201)).body.token as string;
}

/** The contract every `ICliIdentityStore` keeps (also run on PostgreSQL by users-postgres.test.ts). */
export async function identityStoreContract(store: ICliIdentityStore, users: [string, string]): Promise<void> {
    const [a, b] = users;
    const link = (id: string, userId: string, provider: string, subject: string) => ({ id, userId, provider, subject, login: `${subject}-login`, createdAt: 10, lastUsedAt: 10 });
    await store.add(link('11111111-1111-4111-8111-111111111111', a, 'github', '1'));
    await store.add(link('22222222-2222-4222-8222-222222222222', a, 'gitlab', '7'));
    await expect(store.add(link('33333333-3333-4333-8333-333333333333', b, 'github', '1'))).rejects.toMatchObject({ name: 'IdentityLinkConflictError' });
    await expect(store.add(link('44444444-4444-4444-8444-444444444444', a, 'github', '2'))).rejects.toMatchObject({ name: 'IdentityLinkConflictError' });
    expect(await store.find('github', '1')).toMatchObject({ userId: a, login: '1-login', createdAt: 10 });
    expect(await store.find('github', '2')).toBeUndefined();
    expect((await store.listForUser(a)).map((l) => l.provider).sort()).toEqual(['github', 'gitlab']);
    expect(await store.countForUser(a)).toBe(2);
    expect(await store.countForUser(b)).toBe(0);
    // touch keeps what it is not given
    await store.touch('11111111-1111-4111-8111-111111111111', undefined, 'e@x.io', 99);
    expect(await store.find('github', '1')).toMatchObject({ login: '1-login', email: 'e@x.io', lastUsedAt: 99 });
    await store.touch('11111111-1111-4111-8111-111111111111', 'new', undefined, 100);
    expect(await store.find('github', '1')).toMatchObject({ login: 'new', email: 'e@x.io', lastUsedAt: 100 });
    expect(await store.remove(a, 'github')).toBe(true);
    expect(await store.remove(a, 'github')).toBe(false);
    expect(await store.countForUser(a)).toBe(1);
    // unlink is atomic: the last link stays with keepOne, and two concurrent unlinks cannot take both
    expect(await store.unlink(a, 'gitlab', true)).toBe('last');
    expect(await store.unlink(a, 'nope', true)).toBe('not_linked');
    await store.add(link('55555555-5555-4555-8555-555555555555', a, 'github', '1'));
    expect((await Promise.all([store.unlink(a, 'github', true), store.unlink(a, 'gitlab', true)])).sort()).toEqual(['last', 'removed']);
    expect(await store.countForUser(a)).toBe(1);
}

