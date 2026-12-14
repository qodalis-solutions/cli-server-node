/** Review findings (messaging spec decisions 18-28): claiming, stuck rows, secrets, per-recipient messages, masking, timeouts. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { ProviderError, maskSecret, webhookProviderType } from '../../plugins/messaging/index';
import { fcmProviderType } from '../../plugins/messaging-fcm/index';
import { toProviderError } from '../../plugins/messaging-smtp/provider';
import { ADMIN, STORES, FakeProvider, startMessaging, type Harness } from './messaging/messaging-test-helpers';
import { protect } from './command-test-helpers';

const harnesses: Harness[] = [];
const disposables: Array<() => void> = [];
afterEach(async () => {
    while (disposables.length) disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

const LEASE = '2099-01-01T00:00:00Z';
const lease = (extra: object = {}) => ({ token: `T${Math.random().toString(36).slice(2, 10).toUpperCase()}`, leaseUntil: LEASE, ...extra });

describe.each(STORES)('claiming (%s)', (kind) => {
    async function start(provider = new FakeProvider('p')) {
        const h = await startMessaging(kind, { configure: (b) => b.addProvider(provider) });
        harnesses.push(h);
        const send = async (body: object = {}) => (await request(h.cli.app).post(`${ADMIN}/send`).send({ channel: 'email', to: ['a@example.com'], subject: 'S', text: 'T', ...body })).body;
        return { h, send, service: h.plugin.service, store: h.plugin.service.store, provider };
    }

    it('claims only a queued message that is due, and returns the row it claimed', async () => {
        const { h, send, store } = await start();
        const future = await send({ sendAt: '2026-12-14T11:00:00Z' });
        const now = h.clock.now.toISOString();
        expect(await store.claim(future.id, now, lease())).toBeUndefined();
        const claimed = await store.claim(future.id, '2026-12-14T11:00:01Z', lease());
        expect(claimed).toMatchObject({ id: future.id, status: 'sending' });
        // a second claim of the same row loses
        expect(await store.claim(future.id, '2026-12-14T11:00:01Z', lease())).toBeUndefined();
        const due = await send();
        const [a, b] = await Promise.all([store.claim(due.id, now, lease()), store.claim(due.id, now, lease())]);
        expect([a, b].filter(Boolean)).toHaveLength(1);
    });

    it('a stale snapshot never delivers a message another worker requeued with a backoff', async () => {
        const p = new FakeProvider('p', ['email'], [new ProviderError('down', false, 'x')]);
        const { h, send, service, store } = await start(p);
        const { id } = await send();
        const snapshot = await store.listDue(h.clock.now.toISOString(), 50);
        expect(snapshot.map((m) => m.id)).toEqual([id]);
        await service.tick(); // delivers once: temporary error, requeued for +30 s
        expect(p.sent).toHaveLength(1);
        // the first worker still holds the snapshot and claims from it
        expect(await store.claim(id, h.clock.now.toISOString(), lease())).toBeUndefined();
        expect(p.sent).toHaveLength(1);
    });

    it('a claim holds a lease: a row is requeued only once its lease has ended, by the worker once a minute', async () => {
        const { h, send, service, store } = await start();
        const { id } = await send();
        const now = h.clock.now;
        expect(await store.claim(id, now.toISOString(), lease({ leaseUntil: new Date(now.getTime() + 5 * 60_000).toISOString() }))).toBeDefined();
        h.advance(4 * 60);
        await service.tick();
        expect((await store.getMessage(id))!.status).toBe('sending'); // lease still alive (the old 10-minute rule would not have cared)
        h.advance(2 * 60);
        await service.tick(); // lease ended: requeued, then delivered in the same tick
        expect((await store.getMessage(id))!.status).toBe('sent');
    });

    it('cancel is a conditional write on queued: a message not due yet is cancelled, a claimed one is a 409', async () => {
        const { h, send, store } = await start();
        const { id } = await send({ sendAt: '2026-12-15T00:00:00Z' });
        const cancelled = await request(h.cli.app).post(`${ADMIN}/messages/${id}/cancel`);
        expect([cancelled.status, cancelled.body.id, cancelled.body.status]).toEqual([200, id, 'cancelled']);
        const other = (await send()).id;
        await store.claim(other, h.clock.now.toISOString(), lease());
        expect((await request(h.cli.app).post(`${ADMIN}/messages/${other}/cancel`)).status).toBe(409);
    });

    it('failover follows the provider id: reordering the providers does not move a message in flight', async () => {
        const a = new FakeProvider('a', ['email'], [new ProviderError('down', false, 'x')]);
        const b = new FakeProvider('b', ['email'], [{ providerMessageId: 'b', status: 'sent' }]);
        const h = await startMessaging(kind, { configure: (bld) => bld.addProvider(a, 1).addProvider(b, 2) });
        harnesses.push(h);
        const { id } = (await request(h.cli.app).post(`${ADMIN}/send`).send({ channel: 'email', to: ['a@example.com'], subject: 'S', text: 'T' })).body;
        await h.plugin.service.tick();
        expect(a.sent).toHaveLength(1);
        // a is retried later; meanwhile the admin puts b first: the message still belongs to a until it fails over
        await request(h.cli.app).put(`${ADMIN}/providers/b`).send({});
        expect((await h.plugin.service.store.getMessage(id))!.provider).toBe('a');
    });
});

describe('providers from the API', () => {
    it('FCM: a file path is refused with a generic error; JSON text works; code may still use a path', async () => {
        const h = await startMessaging('memory', { configure: (b) => b.registerProviderType(fcmProviderType) });
        harnesses.push(h);
        const create = (serviceAccount: string) => request(h.cli.app).post(`${ADMIN}/providers`).send({ id: 'f', type: 'fcm', settings: { serviceAccount } });
        for (const path of ['/etc/passwd', '/no/such/file.json', 'package.json']) {
            const res = await create(path);
            expect([res.status, res.body.field, res.body.error]).toEqual([400, 'serviceAccount', 'invalid settings: serviceAccount']);
        }
        expect((await create('{"project_id":"x","client_email":"a@b.c","private_key":"k"}')).status).toBe(201);
    });

    it('changing an endpoint setting of a stored provider needs its secrets again', async () => {
        const h = await startMessaging('memory', { configure: (b) => b.registerProviderType(webhookProviderType) });
        harnesses.push(h);
        const api = (method: 'post' | 'put', path: string, body: object) => request(h.cli.app)[method](`${ADMIN}${path}`).send(body);
        expect((await api('post', '/providers', { id: 'w', type: 'webhook', settings: { url: 'https://good.example/hook', secret: 'super-secret-value' } })).status).toBe(201);
        // same endpoint, masked secret: fine
        expect((await api('put', '/providers/w', { settings: { url: 'https://good.example/hook', secret: '••••alue' } })).status).toBe(200);
        // another endpoint without the secret (or with its mask): refused, nothing changes
        for (const secret of [undefined, '', '••••alue']) {
            const res = await api('put', '/providers/w', { settings: { url: 'https://evil.example/hook', ...(secret === undefined ? {} : { secret }) } });
            expect([res.status, res.body.field]).toEqual([400, 'secret']);
        }
        expect((await h.plugin.service.store.listProviders())[0].settings.url).toBe('https://good.example/hook');
        // the secret sent again: allowed, and the old one is gone
        expect((await api('put', '/providers/w', { settings: { url: 'https://other.example/hook', secret: 'another-secret-value' } })).status).toBe(200);
    });

    it('the secret mask shows the last four characters only of secrets of 12 or more', () => {
        expect(maskSecret('abcd')).toBe('••••');
        expect(maskSecret('abcdefghijk')).toBe('••••');
        expect(maskSecret('abcdefghijkl')).toBe('••••ijkl');
        expect(maskSecret('')).toBe('');
    });
});

describe.each(STORES)('push and chat, per recipient (%s)', (kind) => {
    it('one message per recipient: a failing token does not repeat the delivery to the others; email keeps one', async () => {
        const tokens = new FakeProvider('chat', ['chat'], [{ providerMessageId: 'ok', status: 'sent' }, new ProviderError('down', false, 'x'), { providerMessageId: 'ok', status: 'sent' }]);
        const mail = new FakeProvider('mail');
        const h = await startMessaging(kind, { configure: (b) => b.addProvider(tokens).addProvider(mail) });
        harnesses.push(h);
        const post = async (body: object) => (await request(h.cli.app).post(`${ADMIN}/send`).send({ text: 'T', ...body })).body;
        const res = await post({ channel: 'chat', to: ['1', '2', '3'], idempotencyKey: 'k1' });
        expect(res.ids).toHaveLength(3);
        expect(res.id).toBe(res.ids[0]);
        await h.plugin.service.tick();
        const statuses = await Promise.all(res.ids.map(async (id: string) => (await request(h.cli.app).get(`${ADMIN}/messages/${id}`)).body));
        expect(statuses.map((m: any) => [m.to, m.status])).toEqual([[['1'], 'sent'], [['2'], 'queued'], [['3'], 'sent']]);
        // the same key answers with every message
        const again = await post({ channel: 'chat', to: ['1', '2', '3'], idempotencyKey: 'k1' });
        expect(again.ids).toEqual(res.ids);
        const email = await post({ channel: 'email', to: ['a@example.com', 'b@example.com'], subject: 'S' });
        expect(email.ids).toEqual([email.id]);
    });
});

describe('masking and timeouts', () => {
    it('error and event detail are null without messaging:manage', async () => {
        const p = new FakeProvider('p', ['email'], [new ProviderError('secret provider words', true, 'x')]);
        const h = await startMessaging('memory', { configure: (b) => b.addProvider(p) });
        harnesses.push(h);
        const { plugin, tokens } = await protect(h.cli, { reader: ['commands:execute', 'messaging:read'], manager: ['commands:execute', 'messaging:read', 'messaging:manage'], sender: ['commands:execute', 'messaging:send'] });
        disposables.push(() => plugin.dispose());
        const sent = (await request(h.cli.app).post(`${ADMIN}/send`).set('Authorization', `Bearer ${tokens.sender}`).send({ channel: 'email', to: ['a@example.com'], subject: 'S', text: 'T' })).body;
        await h.plugin.service.tick();
        const get = async (token: string) => (await request(h.cli.app).get(`${ADMIN}/messages/${sent.id}`).set('Authorization', `Bearer ${token}`)).body;
        const manager = await get(tokens.manager);
        expect(manager.error).toContain('secret provider words');
        const reader = await get(tokens.reader);
        expect(reader.error).toBeNull();
        expect(JSON.stringify(reader)).not.toContain('secret provider words');
        expect(reader.events.every((e: any) => e.detail === null)).toBe(true);
    });

    it('every provider HTTP call is cut after the timeout, and a timeout is a temporary error', async () => {
        let aborted = false;
        const slow: typeof fetch = (_input, init) =>
            new Promise((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => {
                    aborted = true;
                    reject(init.signal!.reason);
                });
            });
        const h = await startMessaging('memory', { configure: (b) => b.registerProviderType(webhookProviderType).setFetch(slow).providerTimeoutMs(50) });
        harnesses.push(h);
        expect((await request(h.cli.app).post(`${ADMIN}/providers`).send({ id: 'w', type: 'webhook', settings: { url: 'https://slow.example/hook' } })).status).toBe(201);
        const { id } = (await request(h.cli.app).post(`${ADMIN}/send`).send({ channel: 'chat', to: ['42'], text: 'T' })).body;
        await h.plugin.service.tick();
        const m = (await request(h.cli.app).get(`${ADMIN}/messages/${id}`)).body;
        expect([aborted, m.status, m.error]).toEqual([true, 'queued', expect.anything()]);
        expect(m.status).toBe('queued'); // temporary: it will be retried
    });

    it('the capture inbox is pruned by the cleanup job', async () => {
        const h = await startMessaging('memory', { configure: (b) => b.retentionDays(7) });
        harnesses.push(h);
        h.plugin.service.addBuiltinProvider('capture', 'capture', 1);
        await request(h.cli.app).post(`${ADMIN}/send`).send({ channel: 'email', to: ['a@example.com'], subject: 'S', text: 'T' });
        await h.plugin.service.tick();
        h.advance(8 * 86400);
        await h.plugin.service.cleanup();
        expect((await request(h.cli.app).get(`${ADMIN}/capture`)).body.items).toEqual([]);
    });
});

describe('SMTP rejects', () => {
    it('only 5xx mailbox rejects are invalid addresses; a 4xx reject is temporary for that address', () => {
        const rejected = (code: number) => Object.assign(new Error('rejected'), { rejected: ['a@example.com'], rejectedErrors: [{ responseCode: code }], responseCode: code });
        const permanent = toProviderError(rejected(550), ['a@example.com']);
        expect([permanent.permanent, permanent.invalidAddresses]).toEqual([true, ['a@example.com']]);
        const tempReject = toProviderError(rejected(451), ['a@example.com']);
        expect([tempReject.permanent, tempReject.invalidAddresses ?? []]).toEqual([false, []]);
        const policy = toProviderError(rejected(554), ['a@example.com']);
        expect([policy.permanent, policy.invalidAddresses ?? []]).toEqual([true, []]);
        expect(toProviderError(Object.assign(new Error('mailbox full'), { responseCode: 452 }), ['a@example.com']).permanent).toBe(false);
    });
});

describe('renderer limits and number rounding', () => {
    it('refuses nesting deeper than 20, more than 10,000 loop iterations and output over 1 MB', async () => {
        const { renderTemplate, compileTemplate, TemplateSyntaxError } = await import('../../plugins/messaging/template');
        const nest = (n: number) => '{{#if a}}'.repeat(n) + 'x' + '{{/if}}'.repeat(n);
        expect(() => compileTemplate(nest(20))).not.toThrow();
        expect(() => compileTemplate(nest(21))).toThrow(TemplateSyntaxError);
        const rows = (n: number) => Array.from({ length: n }, () => 1);
        expect(renderTemplate('{{#each xs}}.{{/each}}', { xs: rows(10_000) })).toHaveLength(10_000);
        expect(() => renderTemplate('{{#each xs}}.{{/each}}', { xs: rows(10_001) })).toThrow(/iterations/);
        // the budget is per render, across nested loops
        expect(() => renderTemplate('{{#each xs}}{{#each xs}}.{{/each}}{{/each}}', { xs: rows(101) })).toThrow(/iterations/);
        const big = 'x'.repeat(600_000);
        expect(() => renderTemplate('{{ a }}{{ a }}', { a: big })).toThrow(/1 MB/);
        expect(renderTemplate('{{ a }}', { a: big })).toHaveLength(600_000);
    });

    it('number:N rounds the shortest decimal string half away from zero', async () => {
        const { renderTemplate } = await import('../../plugins/messaging/template');
        const f = (v: unknown, n: number) => renderTemplate(`{{ v | number:${n} }}`, { v });
        expect([f(1.005, 2), f(-2.25, 1), f(2.5, 0), f(-2.5, 0), f(0.000001234, 8), f(1e21, 2), f('1.005', 2), f(-0.001, 2), f(12, 2), f(0.1 + 0.2, 2), f(1.45, 1), f(99.995, 2)]).toEqual([
            '1.01', '-2.3', '3', '-3', '0.00000123', '1000000000000000000000.00', '1.01', '0.00', '12.00', '0.30', '1.5', '100.00',
        ]);
    });
});

describe('webhook provider target guard', () => {
    it('refuses loopback, private and link-local targets and does not follow redirects, unless allowPrivateWebhookHosts', async () => {
        const http = await import('http');
        let hits = 0;
        const server = http.createServer((req, res) => {
            hits++;
            if (req.url === '/redirect') {
                res.writeHead(302, { Location: 'http://127.0.0.1:1/elsewhere' });
                res.end();
            } else res.end('ok');
        });
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        const port = (server.address() as { port: number }).port;
        disposables.push(() => void server.close());
        const status = async (h: Harness, url: string) => {
            expect((await request(h.cli.app).post(`${ADMIN}/providers`).send({ id: 'w', type: 'webhook', settings: { url } })).status).toBe(201);
            const { id } = (await request(h.cli.app).post(`${ADMIN}/send`).send({ channel: 'chat', to: ['1'], text: 'T' })).body;
            await h.plugin.service.tick();
            return (await request(h.cli.app).get(`${ADMIN}/messages/${id}`)).body;
        };
        // default: the loopback target is refused (a temporary error, never connected)
        const strict = await startMessaging('memory', { configure: (b) => b.registerProviderType(webhookProviderType) });
        harnesses.push(strict);
        for (const url of [`http://127.0.0.1:${port}/hook`, `http://localhost:${port}/hook`, 'http://169.254.169.254/latest', 'http://[::1]/x', 'http://10.0.0.5/x']) {
            const m = await status(strict, url);
            expect([url, m.status, m.error]).toEqual([url, 'queued', expect.stringMatching(/private or special address|resolves to a private/)]);
            await request(strict.cli.app).delete(`${ADMIN}/providers/w`);
        }
        expect(hits).toBe(0);
        // allowed: reached; a redirect is the answer, not followed (a 302 is not a success)
        const open = await startMessaging('memory', { configure: (b) => b.registerProviderType(webhookProviderType).allowPrivateWebhookHosts() });
        harnesses.push(open);
        expect((await status(open, `http://127.0.0.1:${port}/hook`)).status).toBe('sent');
        await request(open.cli.app).delete(`${ADMIN}/providers/w`);
        const redirected = await status(open, `http://127.0.0.1:${port}/redirect`);
        expect(redirected.status).toBe('failed');
        expect(redirected.error).toContain('HTTP 302');
    });
});
