/** The built-in webhook provider and the Resend, FCM, Telegram providers on recorded responses (never the network). */
import { describe, it, expect, afterEach } from 'vitest';
import { createHmac, createVerify, generateKeyPairSync } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { ProviderError, webhookProviderType, type ICliMessageProvider, type OutboundMessage, type ProviderDeps } from '../../plugins/messaging/index';
import { resendProviderType } from '../../plugins/messaging-resend/index';
import { fcmProviderType } from '../../plugins/messaging-fcm/index';
import { telegramProviderType } from '../../plugins/messaging-telegram/index';
import { ADMIN, PUBLIC, STORES, startMessaging, type Harness } from './messaging/messaging-test-helpers';

const fixture = (name: string): string => readFileSync(join(__dirname, 'fixtures', 'messaging', name), 'utf8');

interface Call {
    url: string;
    init: RequestInit & { headers: Record<string, string> };
}
type Answer = { status?: number; body?: string; headers?: Record<string, string> } | Error;

/** A fetch that answers from a script by URL substring (first match), and records the calls. */
function recorded(routes: Array<[string, Answer | Answer[]]>) {
    const calls: Call[] = [];
    const counters = new Map<string, number>();
    const fetchFn = (async (url: string, init: RequestInit & { headers: Record<string, string> }) => {
        calls.push({ url: String(url), init });
        const route = routes.find(([part]) => String(url).includes(part));
        if (!route) return new Response('not found', { status: 404 });
        const list = Array.isArray(route[1]) ? route[1] : [route[1]];
        const n = counters.get(route[0]) ?? 0;
        counters.set(route[0], n + 1);
        const answer = list[Math.min(n, list.length - 1)];
        if (answer instanceof Error) throw answer;
        return new Response(answer.body ?? '', { status: answer.status ?? 200, headers: answer.headers });
    }) as unknown as typeof fetch;
    return { fetch: fetchFn, calls };
}

const clock = { now: new Date('2026-12-14T10:00:00.000Z') };
const deps = (fetchFn: typeof fetch): ProviderDeps => ({ fetch: fetchFn, now: () => clock.now, capture: async () => undefined });
const msg = (extra: Partial<OutboundMessage> = {}): OutboundMessage => ({ id: 'M1', channel: 'email', to: ['ana@example.com'], subject: 'Hello', text: 'Body', category: 'transactional', tags: [], priority: 'normal', ...extra });
const rejection = async (p: Promise<unknown>): Promise<ProviderError> => {
    try {
        await p;
    } catch (err) {
        return err as ProviderError;
    }
    throw new Error('expected a rejection');
};

describe('webhook provider', () => {
    it('posts the JSON with the HMAC signature of the body', async () => {
        const { fetch: f, calls } = recorded([['hooks.example', { status: 200, headers: { 'x-message-id': 'remote-1' } }]]);
        const p = webhookProviderType.create('hook', { url: 'https://hooks.example/in', secret: 's3cret' }, deps(f));
        const result = await p.send(msg({ channel: 'chat', to: ['room-1'], subject: undefined, text: 'Hi', data: { a: 1 } }));
        expect(result).toEqual({ providerMessageId: 'remote-1', status: 'sent' });
        const body = String(calls[0].init.body);
        expect(JSON.parse(body)).toEqual({ id: 'M1', channel: 'chat', to: ['room-1'], subject: null, text: 'Hi', html: null, data: { a: 1 } });
        expect(calls[0].init.headers['X-Qcli-Signature']).toBe(`sha256=${createHmac('sha256', 's3cret').update(body).digest('hex')}`);
        expect(calls[0].init.headers['Content-Type']).toBe('application/json');
    });

    it('without a secret there is no signature; 5xx, 429, network errors are temporary, other 4xx permanent', async () => {
        const { fetch: f, calls } = recorded([
            ['a.example', { status: 200 }],
            ['b.example', { status: 503 }],
            ['c.example', { status: 429, headers: { 'retry-after': '9' } }],
            ['d.example', { status: 400 }],
            ['e.example', new Error('ECONNREFUSED')],
        ]);
        const make = (host: string) => webhookProviderType.create('h', { url: `https://${host}.example/` }, deps(f));
        await make('a').send(msg());
        expect(calls[0].init.headers['X-Qcli-Signature']).toBeUndefined();
        expect(await rejection(make('b').send(msg()))).toMatchObject({ permanent: false, code: 'http_503' });
        expect(await rejection(make('c').send(msg()))).toMatchObject({ permanent: false, retryAfterSeconds: 9 });
        expect(await rejection(make('d').send(msg()))).toMatchObject({ permanent: true });
        expect(await rejection(make('e').send(msg()))).toMatchObject({ permanent: false, code: 'network' });
        expect(() => webhookProviderType.create('h', { url: 'ftp://x' }, deps(f))).toThrow('invalid settings: url');
    });
});

describe('resend provider', () => {
    const settings = { apiKey: 're_key_123456', from: 'Qodalis <noreply@example.com>', webhookSecret: `whsec_${Buffer.from('signing-key-bytes').toString('base64')}` };
    const make = (f: typeof fetch) => resendProviderType.create('resend', settings, deps(f)) as ICliMessageProvider;

    it('sends with the API key and an idempotency key and returns the id', async () => {
        const { fetch: f, calls } = recorded([['/emails', { status: 200, body: fixture('resend-send-ok.json') }]]);
        const result = await make(f).send(msg({ html: '<p>x</p>', headers: { 'List-Unsubscribe': '<https://u>' }, tags: ['order'] }));
        expect(result).toEqual({ providerMessageId: '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794', status: 'sent' });
        expect(calls[0].url).toBe('https://api.resend.com/emails');
        expect(calls[0].init.headers).toMatchObject({ Authorization: 'Bearer re_key_123456', 'Idempotency-Key': 'M1', 'Content-Type': 'application/json' });
        expect(JSON.parse(String(calls[0].init.body))).toEqual({ from: 'Qodalis <noreply@example.com>', to: ['ana@example.com'], subject: 'Hello', text: 'Body', html: '<p>x</p>', headers: { 'List-Unsubscribe': '<https://u>' }, tags: [{ name: 'tag', value: 'order' }] });
    });

    it('maps errors: 429 and 5xx temporary (Retry-After), 401 temporary (the next provider may work), invalid address permanent and suppressed', async () => {
        const { fetch: f } = recorded([
            ['/emails', [
                { status: 429, body: fixture('resend-error-rate-limit.json'), headers: { 'retry-after': '2' } },
                { status: 500, body: '{"message":"boom"}' },
                { status: 401, body: '{"message":"API key is invalid"}' },
                { status: 422, body: fixture('resend-error-invalid-to.json') },
                { status: 422, body: '{"name":"validation_error","message":"Missing `subject` field."}' },
                new Error('socket hang up'),
            ]],
        ]);
        const p = make(f);
        expect(await rejection(p.send(msg()))).toMatchObject({ permanent: false, retryAfterSeconds: 2 });
        expect(await rejection(p.send(msg()))).toMatchObject({ permanent: false, code: 'http_500' });
        expect(await rejection(p.send(msg()))).toMatchObject({ permanent: false, code: 'http_401' });
        expect(await rejection(p.send(msg()))).toMatchObject({ permanent: true, code: 'invalid_to_address', invalidAddresses: ['ana@example.com'] });
        expect(await rejection(p.send(msg()))).toMatchObject({ permanent: true, code: 'validation_error', invalidAddresses: undefined });
        expect(await rejection(p.send(msg()))).toMatchObject({ permanent: false, code: 'network' });
    });

    it('test() checks the key against the API', async () => {
        const ok = recorded([['/domains', { status: 200, body: '{"data":[]}' }]]);
        await make(ok.fetch).test!();
        expect(ok.calls[0].init.method).toBe('GET');
        const bad = recorded([['/domains', { status: 401 }]]);
        await expect(make(bad.fetch).test!()).rejects.toThrow(/API key is not valid/);
    });

    describe('webhook signatures (Svix)', () => {
        const sign = (id: string, ts: string, body: string, key = 'signing-key-bytes') => `v1,${createHmac('sha256', Buffer.from(key)).update(`${id}.${ts}.${body}`).digest('base64')}`;
        const req = (body: string, over: Record<string, string> = {}) => {
            const ts = String(Math.floor(clock.now.getTime() / 1000));
            return { headers: { 'svix-id': 'msg_1', 'svix-timestamp': ts, 'svix-signature': sign('msg_1', ts, body), ...over }, body };
        };
        const parse = (body: string, over?: Record<string, string>) => make(recorded([]).fetch).parseWebhook!(req(body, over));

        it('accepts a good signature (also one of several) and maps the events', () => {
            const id = '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794';
            expect(parse(fixture('resend-webhook-delivered.json'))).toEqual([{ providerMessageId: id, status: 'delivered', address: 'ana@example.com' }]);
            expect(parse(fixture('resend-webhook-bounced-permanent.json'))).toEqual([{ providerMessageId: id, status: 'bounced', address: 'ana@example.com', hard: true, detail: "The recipient's email address does not exist." }]);
            expect(parse(fixture('resend-webhook-bounced-transient.json'))[0]).toMatchObject({ status: 'bounced', hard: false });
            expect(parse(fixture('resend-webhook-complained.json'))[0]).toMatchObject({ status: 'complained' });
            expect(parse(fixture('resend-webhook-delayed.json'))[0]).toMatchObject({ status: 'event', detail: 'delivery delayed' });
            expect(parse(fixture('resend-webhook-failed.json'))[0]).toMatchObject({ status: 'failed', detail: 'reached_daily_quota' });
            expect(parse(fixture('resend-webhook-opened.json'))).toEqual([]);
            const body = fixture('resend-webhook-delivered.json');
            const ts = String(Math.floor(clock.now.getTime() / 1000));
            expect(parse(body, { 'svix-signature': `v1,${Buffer.from('nope').toString('base64')} ${sign('msg_1', ts, body)}` })).toHaveLength(1);
        });

        it('refuses a bad signature, a changed body, another key, a missing header, an old timestamp, a missing secret (401)', () => {
            const body = fixture('resend-webhook-delivered.json');
            const status = (fn: () => unknown) => {
                try {
                    fn();
                } catch (err) {
                    return (err as { status?: number }).status;
                }
                return 0;
            };
            expect(status(() => parse(body, { 'svix-signature': 'v1,AAAA' }))).toBe(401);
            expect(status(() => make(recorded([]).fetch).parseWebhook!({ ...req(body), body: body.replace('delivered', 'bounced') }))).toBe(401);
            const ts = String(Math.floor(clock.now.getTime() / 1000));
            expect(status(() => parse(body, { 'svix-signature': sign('msg_1', ts, body, 'other-key') }))).toBe(401);
            expect(status(() => parse(body, { 'svix-id': '' }))).toBe(401);
            expect(status(() => parse(body, { 'svix-signature': `v2,${sign('msg_1', ts, body).slice(3)}` }))).toBe(401);
            const old = String(Math.floor(clock.now.getTime() / 1000) - 600);
            expect(status(() => parse(body, { 'svix-timestamp': old, 'svix-signature': sign('msg_1', old, body) }))).toBe(401);
            const noSecret = resendProviderType.create('r', { apiKey: 'k', from: 'f@example.com' }, deps(recorded([]).fetch)) as ICliMessageProvider;
            expect(status(() => noSecret.parseWebhook!(req(body)))).toBe(401);
        });
    });
});

describe('fcm provider', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const account = JSON.stringify({ project_id: 'demo-project', client_email: 'sa@demo-project.iam.gserviceaccount.com', private_key: privateKey });
    const token = (n = 1) => ({ status: 200, body: JSON.stringify({ access_token: `ya29.token-${n}`, expires_in: 3600 }) });
    const make = (routes: Array<[string, Answer | Answer[]]>) => {
        const r = recorded(routes);
        return { ...r, provider: fcmProviderType.create('fcm', { serviceAccount: account }, deps(r.fetch)) as ICliMessageProvider };
    };

    it('signs the OAuth assertion with the service account key, caches the token until it expires, sends data as strings', async () => {
        const { provider, calls } = make([['oauth2', [token(1), token(2)]], ['messages:send', { status: 200, body: fixture('fcm-send-ok.json') }]]);
        const result = await provider.send(msg({ channel: 'push', to: ['tok-1'], subject: 'Title', text: 'Body', data: { n: 5, s: 'x', o: { a: 1 } }, priority: 'high' }));
        expect(result.providerMessageId).toContain('projects/demo-project/messages/');
        const oauth = calls[0];
        const assertion = new URLSearchParams(String(oauth.init.body)).get('assertion')!;
        const [h, c, s] = assertion.split('.');
        expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
        expect(JSON.parse(Buffer.from(c, 'base64url').toString())).toMatchObject({ iss: 'sa@demo-project.iam.gserviceaccount.com', scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token' });
        expect(createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(s, 'base64url'))).toBe(true);
        expect(calls[1].url).toBe('https://fcm.googleapis.com/v1/projects/demo-project/messages:send');
        expect(calls[1].init.headers.Authorization).toBe('Bearer ya29.token-1');
        expect(JSON.parse(String(calls[1].init.body))).toEqual({ message: { token: 'tok-1', notification: { title: 'Title', body: 'Body' }, data: { n: '5', s: 'x', o: '{"a":1}' }, android: { priority: 'HIGH' } } });
        await provider.send(msg({ channel: 'push', to: ['tok-1'] }));
        expect(calls.filter((x) => x.url.includes('oauth2'))).toHaveLength(1);
        clock.now = new Date(clock.now.getTime() + 3600_000);
        await provider.send(msg({ channel: 'push', to: ['tok-1'] }));
        expect(calls.filter((x) => x.url.includes('oauth2'))).toHaveLength(2);
        expect(calls.at(-1)!.init.headers.Authorization).toBe('Bearer ya29.token-2');
        clock.now = new Date('2026-12-14T10:00:00.000Z');
    });

    it('error mapping: UNREGISTERED and a bad token are permanent and the token is suppressed; a bad payload is permanent only; UNAVAILABLE, quota and 401 are temporary', async () => {
        const answers: Answer[] = [
            { status: 404, body: fixture('fcm-error-unregistered.json') },
            { status: 400, body: fixture('fcm-error-invalid-token.json') },
            { status: 400, body: fixture('fcm-error-invalid-payload.json') },
            { status: 503, body: fixture('fcm-error-unavailable.json') },
            { status: 429, body: fixture('fcm-error-quota.json'), headers: { 'retry-after': '30' } },
            new Error('ETIMEDOUT'),
        ];
        const { provider } = make([['oauth2', token()], ['messages:send', answers]]);
        const m = msg({ channel: 'push', to: ['tok-x'] });
        expect(await rejection(provider.send(m))).toMatchObject({ permanent: true, code: 'UNREGISTERED', invalidAddresses: ['tok-x'] });
        expect(await rejection(provider.send(m))).toMatchObject({ permanent: true, code: 'INVALID_ARGUMENT', invalidAddresses: ['tok-x'] });
        expect(await rejection(provider.send(m))).toMatchObject({ permanent: true, code: 'INVALID_ARGUMENT', invalidAddresses: [] });
        expect(await rejection(provider.send(m))).toMatchObject({ permanent: false, code: 'UNAVAILABLE' });
        expect(await rejection(provider.send(m))).toMatchObject({ permanent: false, code: 'QUOTA_EXCEEDED', retryAfterSeconds: 30 });
        expect(await rejection(provider.send(m))).toMatchObject({ permanent: false, code: 'network' });
    });

    it('401 refreshes the token once and retries; several tokens: the good ones are sent, the dead ones come back as invalid', async () => {
        const first = make([['oauth2', [token(1), token(2)]], ['messages:send', [{ status: 401, body: '{"error":{"code":401,"status":"UNAUTHENTICATED"}}' }, { status: 200, body: fixture('fcm-send-ok.json') }]]]);
        await first.provider.send(msg({ channel: 'push', to: ['t'] }));
        expect(first.calls.map((c) => c.init.headers.Authorization ?? 'oauth')).toEqual(['oauth', 'Bearer ya29.token-1', 'oauth', 'Bearer ya29.token-2']);
        const many = make([['oauth2', token()], ['messages:send', [{ status: 200, body: fixture('fcm-send-ok.json') }, { status: 404, body: fixture('fcm-error-unregistered.json') }, { status: 200, body: fixture('fcm-send-ok.json') }]]]);
        const result = await many.provider.send(msg({ channel: 'push', to: ['good-1', 'dead', 'good-2'] }));
        expect(result.invalidAddresses).toEqual(['dead']);
        expect(many.calls.filter((c) => c.url.includes('messages:send'))).toHaveLength(3);
        // a temporary error on any token retries the whole message
        const temp = make([['oauth2', token()], ['messages:send', [{ status: 200, body: fixture('fcm-send-ok.json') }, { status: 503, body: fixture('fcm-error-unavailable.json') }]]]);
        expect(await rejection(temp.provider.send(msg({ channel: 'push', to: ['a', 'b'] })))).toMatchObject({ permanent: false });
    });

    it('the service account may be a file path; a bad one is refused when the provider is created; test() fetches a token', async () => {
        expect(() => fcmProviderType.create('f', { serviceAccount: '{"project_id":"x"}' }, deps(recorded([]).fetch))).toThrow('invalid settings: serviceAccount');
        expect(() => fcmProviderType.create('f', { serviceAccount: '/no/such/file.json' }, deps(recorded([]).fetch))).toThrow('invalid settings: serviceAccount');
        const bad = make([['oauth2', { status: 400, body: '{"error":"invalid_grant"}' }]]);
        await expect(bad.provider.test!()).rejects.toThrow(/oauth_400|HTTP 400/);
        const ok = make([['oauth2', token()]]);
        await ok.provider.test!();
    });
});

describe('telegram provider', () => {
    const make = (routes: Array<[string, Answer | Answer[]]>) => {
        const r = recorded(routes);
        return { ...r, provider: telegramProviderType.create('tg', { botToken: '123:SECRET-TOKEN' }, deps(r.fetch)) as ICliMessageProvider };
    };

    it('sends sendMessage with the chat id, the subject and text, and the parse mode from data', async () => {
        const { provider, calls } = make([['sendMessage', { status: 200, body: fixture('telegram-send-ok.json') }]]);
        const result = await provider.send(msg({ channel: 'chat', to: ['123456'], subject: 'Alert', text: '*bold*', data: { parseMode: 'Markdown' } }));
        expect(result).toEqual({ providerMessageId: '123456:4711', status: 'sent' });
        expect(calls[0].url).toBe('https://api.telegram.org/bot123:SECRET-TOKEN/sendMessage');
        expect(JSON.parse(String(calls[0].init.body))).toEqual({ chat_id: '123456', text: 'Alert\n*bold*', parse_mode: 'Markdown' });
        await provider.send(msg({ channel: 'chat', to: ['1'], subject: undefined, text: 'plain', data: { parseMode: 'Evil' } }));
        expect(JSON.parse(String(calls[1].init.body))).toEqual({ chat_id: '1', text: 'plain' });
    });

    it('error mapping: a blocked bot or unknown chat is permanent and the chat is suppressed; 429 honours retry_after; 5xx temporary; other 400 permanent', async () => {
        const { provider } = make([
            ['sendMessage', [
                { status: 403, body: fixture('telegram-error-blocked.json') },
                { status: 400, body: fixture('telegram-error-chat-not-found.json') },
                { status: 429, body: fixture('telegram-error-rate-limit.json') },
                { status: 502, body: '{"ok":false}' },
                { status: 400, body: fixture('telegram-error-bad-markup.json') },
                { status: 401, body: '{"ok":false,"description":"Unauthorized"}' },
                new Error('fetch failed for https://api.telegram.org/bot123:SECRET-TOKEN/sendMessage'),
            ]],
        ]);
        const m = msg({ channel: 'chat', to: ['777'] });
        expect(await rejection(provider.send(m))).toMatchObject({ permanent: true, code: 'blocked', invalidAddresses: ['777'] });
        expect(await rejection(provider.send(m))).toMatchObject({ permanent: true, code: 'chat_not_found', invalidAddresses: ['777'] });
        expect(await rejection(provider.send(m))).toMatchObject({ permanent: false, retryAfterSeconds: 17 });
        expect(await rejection(provider.send(m))).toMatchObject({ permanent: false });
        expect(await rejection(provider.send(m))).toMatchObject({ permanent: true, invalidAddresses: [] });
        expect(await rejection(provider.send(m))).toMatchObject({ permanent: false, code: 'unauthorized' });
        const network = await rejection(provider.send(m));
        expect(network).toMatchObject({ permanent: false, code: 'network' });
        // the bot token is in the URL: never in an error
        expect(network.message).not.toContain('SECRET-TOKEN');
    });

    it('several chats: the reachable ones are sent, a blocked one comes back as invalid; test() calls getMe', async () => {
        const { provider } = make([['sendMessage', [{ status: 200, body: fixture('telegram-send-ok.json') }, { status: 403, body: fixture('telegram-error-blocked.json') }]], ['getMe', { status: 200, body: fixture('telegram-getme.json') }]]);
        const result = await provider.send(msg({ channel: 'chat', to: ['1', '2'] }));
        expect(result.invalidAddresses).toEqual(['2']);
        await provider.test!();
        const bad = make([['getMe', { status: 401, body: '{"ok":false,"description":"Unauthorized"}' }]]);
        await expect(bad.provider.test!()).rejects.toThrow(/Unauthorized/);
    });
});

describe.each(STORES)('providers through the server (%s)', (kind) => {
    const harnesses: Harness[] = [];
    afterEach(async () => {
        while (harnesses.length) await harnesses.pop()!.dispose();
    });

    it('a Resend provider made in the API: a signed webhook updates the status and suppresses the address; a bad signature is 401', async () => {
        const r = recorded([['/emails', { status: 200, body: fixture('resend-send-ok.json') }]]);
        const h = await startMessaging(kind, { configure: (b) => b.setFetch(r.fetch).registerProviderType(resendProviderType).setClock(() => clock.now) });
        harnesses.push(h);
        const api = (method: 'get' | 'post', path: string, body?: object) => request(h.cli.app)[method](`${ADMIN}${path}`).send(body);
        const webhookSecret = `whsec_${Buffer.from('signing-key-bytes').toString('base64')}`;
        expect((await api('post', '/providers', { id: 'resend', type: 'resend', settings: { apiKey: 're_key_123456', from: 'noreply@example.com', webhookSecret } })).status).toBe(201);
        const sent = (await api('post', '/send', { channel: 'email', to: ['ana@example.com'], subject: 'Hello', text: 'Body' })).body;
        await h.plugin.service.tick();
        expect((await api('get', `/messages/${sent.id}`)).body).toMatchObject({ status: 'sent', provider: 'resend', providerMessageId: '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794' });
        let counter = 0;
        const post = (body: string, signature?: string, svixId = `msg_${++counter}`) => {
            const ts = String(Math.floor(clock.now.getTime() / 1000));
            const sig = signature ?? `v1,${createHmac('sha256', Buffer.from('signing-key-bytes')).update(`${svixId}.${ts}.${body}`).digest('base64')}`;
            return request(h.cli.app).post(`${PUBLIC}/webhooks/resend`).set('Content-Type', 'application/json').set('svix-id', svixId).set('svix-timestamp', ts).set('svix-signature', sig).send(body);
        };
        // h.clock drives the service; the provider checks the timestamp against the same clock
        clock.now = h.clock.now;
        expect((await post(fixture('resend-webhook-delivered.json'))).status).toBe(200);
        expect((await api('get', `/messages/${sent.id}`)).body.status).toBe('delivered');
        expect((await post(fixture('resend-webhook-bounced-permanent.json'), 'v1,AAAA')).status).toBe(401);
        expect((await api('get', `/messages/${sent.id}`)).body.status).toBe('delivered');
        expect((await post(fixture('resend-webhook-bounced-permanent.json'))).status).toBe(200);
        expect((await api('get', `/messages/${sent.id}`)).body.status).toBe('bounced');
        expect((await api('get', '/suppressions')).body.items).toMatchObject([{ address: 'ana@example.com', reason: 'bounce' }]);
        expect((await api('post', '/send', { channel: 'email', to: ['ana@example.com'], subject: 'Again', text: 'x' })).body.status).toBe('suppressed');
        clock.now = new Date('2026-12-14T10:00:00.000Z');
    });

    it('an FCM provider: a dead device token is suppressed as invalid and the message still counts as sent for the live one', async () => {
        const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
        const r = recorded([['oauth2', { status: 200, body: JSON.stringify({ access_token: 't', expires_in: 3600 }) }], ['messages:send', [{ status: 200, body: fixture('fcm-send-ok.json') }, { status: 404, body: fixture('fcm-error-unregistered.json') }]]]);
        const h = await startMessaging(kind, { configure: (b) => b.setFetch(r.fetch).registerProviderType(fcmProviderType) });
        harnesses.push(h);
        const api = (method: 'get' | 'post', path: string, body?: object) => request(h.cli.app)[method](`${ADMIN}${path}`).send(body);
        const serviceAccount = JSON.stringify({ project_id: 'demo-project', client_email: 'sa@x.iam', private_key: privateKey });
        expect((await api('post', '/providers', { id: 'fcm', type: 'fcm', settings: { serviceAccount } })).body.settings.serviceAccount).toMatch(/^••••/);
        const sent = (await api('post', '/send', { channel: 'push', to: ['live-token', 'dead-token'], subject: 'T', text: 'B' })).body;
        await h.plugin.service.tick();
        expect((await api('get', `/messages/${sent.id}`)).body.status).toBe('sent');
        expect((await api('get', '/suppressions?channel=push')).body.items).toMatchObject([{ channel: 'push', address: 'dead-token', reason: 'invalid' }]);
        expect((await api('post', '/send', { channel: 'push', to: ['dead-token'], subject: 'T', text: 'B' })).body.status).toBe('suppressed');
    });
});
