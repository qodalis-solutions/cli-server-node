/** Templates, providers, webhooks, unsubscribe, capture, masking, permissions on every route, commands and MCP. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { MessagingError, ProviderError, type MessagingService, type ProviderType } from '../../plugins/messaging/index';
import { ADMIN, PUBLIC, STORES, FakeProvider, startMessaging, type Harness } from './messaging/messaging-test-helpers';
import { smtpProviderType } from '../../plugins/messaging-smtp/index';
import { protect, runCommand } from './command-test-helpers';

const harnesses: Harness[] = [];
const disposables: Array<() => void> = [];
afterEach(async () => {
    while (disposables.length) disposables.pop()!();
    while (harnesses.length) await harnesses.pop()!.dispose();
});

/** A provider type for the tests: a token (secret) and a label; it records what it was created with. */
const created: Array<{ id: string; settings: Record<string, unknown> }> = [];
const echoType: ProviderType = {
    type: 'echo',
    title: 'Echo',
    channels: ['email', 'chat'],
    settings: [
        { key: 'token', label: 'Token', type: 'string', required: true, secret: true },
        { key: 'label', label: 'Label', type: 'string', default: 'none' },
    ],
    create(id, settings) {
        created.push({ id, settings });
        const p = new FakeProvider(id, ['email', 'chat']);
        (p as { type: string }).type = 'echo';
        (p as FakeProvider & { test?: () => Promise<void> }).test = async () => {
            if (settings.token === 'bad-token-0000') throw new Error('credentials refused');
        };
        return p;
    },
};

const DEFAULTS = [
    { key: 'content.comment.pending', channel: 'email' as const, language: 'en', subject: 'Comment waiting on {{ title }}', text: 'Hi {{ name }}, {{ count | number:0 }} comment(s).', html: '<p>Hi {{ name }}</p>' },
    { key: 'content.comment.pending', channel: 'email' as const, language: 'pt', subject: 'Comentário em {{ title }}', text: 'Olá {{ name }}' },
];

async function start(kind: (typeof STORES)[number], extra: Parameters<typeof startMessaging>[1] = {}) {
    const p = new FakeProvider('p1');
    const h = await startMessaging(kind, {
        ...extra,
        configure: (b, ctx) => {
            b.registerProviderType(echoType);
            b.addProvider(p, 10);
            for (const t of DEFAULTS) b.addTemplate(t);
            extra.configure?.(b, ctx);
        },
    });
    harnesses.push(h);
    const service = h.plugin.service as MessagingService;
    const api = (method: 'get' | 'post' | 'put' | 'delete', path: string, body?: object) => {
        const r = request(h.cli.app)[method](`${ADMIN}${path}`);
        return body ? r.send(body) : r;
    };
    return { h, p, service, api };
}

describe.each(STORES)('templates (%s)', (kind) => {
    it('a template renders per language with the fallback pt-BR → pt → en; the log keeps what was sent', async () => {
        const { service, api, p } = await start(kind);
        const send = (language: string) => api('post', '/send', { channel: 'email', to: ['a@example.com'], template: 'content.comment.pending', language, data: { title: 'T<1>', name: 'Ana<b>', count: 2 } });
        const en = (await send('en')).body;
        const ptBR = (await send('pt-BR')).body;
        const de = (await send('de')).body;
        await service.tick();
        expect(p.sent.map((m) => [m.subject, m.text])).toEqual([
            ['Comment waiting on T<1>', 'Hi Ana<b>, 2 comment(s).'],
            ['Comentário em T<1>', 'Olá Ana<b>'],
            ['Comment waiting on T<1>', 'Hi Ana<b>, 2 comment(s).'],
        ]);
        // html is escaped
        expect(p.sent[0].html).toBe('<p>Hi Ana&lt;b&gt;</p>');
        const m = (await api('get', `/messages/${en.id}`)).body;
        expect(m).toMatchObject({ template: 'content.comment.pending', language: 'en', data: { title: 'T<1>', name: 'Ana<b>', count: 2 } });
        void ptBR;
        void de;
        expect((await api('post', '/send', { channel: 'email', to: ['a@example.com'], template: 'content.comment.pending', language: 'xx!' })).body.field).toBe('language');
    });

    it('an admin override wins, its version grows; reset goes back to the default; a syntax error is a 400 with the position', async () => {
        const { api, p, service } = await start(kind);
        const listed = (await api('get', '/templates')).body.items;
        expect(listed.map((t: any) => [t.key, t.language, t.isDefault, t.version])).toEqual([['content.comment.pending', 'en', true, 1], ['content.comment.pending', 'pt', true, 1]]);
        const put = await api('put', '/templates/content.comment.pending/email/en', { subject: 'New: {{ title }}', text: 'Changed {{ name }}' });
        expect(put.body).toMatchObject({ version: 2, isDefault: false, subject: 'New: {{ title }}' });
        expect((await api('put', '/templates/content.comment.pending/email/en', { subject: 'Again', text: 'x' })).body.version).toBe(3);
        const one = (await api('get', '/templates/content.comment.pending/email/en')).body;
        expect(one).toMatchObject({ isDefault: false, version: 3 });
        expect(Object.keys(one).sort()).toEqual(['channel', 'html', 'isDefault', 'key', 'language', 'subject', 'text', 'updatedAt', 'updatedBy', 'version']);
        await api('post', '/send', { channel: 'email', to: ['a@example.com'], template: 'content.comment.pending', data: {} });
        await service.tick();
        expect(p.sent[0].subject).toBe('Again');
        expect((await api('get', '/templates')).body.items.find((t: any) => t.language === 'en')).toMatchObject({ isDefault: false, version: 3 });
        expect((await api('delete', '/templates/content.comment.pending/email/en')).status).toBe(204);
        expect((await api('delete', '/templates/content.comment.pending/email/en')).status).toBe(404);
        expect((await api('get', '/templates/content.comment.pending/email/en')).body).toMatchObject({ isDefault: true, version: 1 });
        const bad = await api('put', '/templates/x.y/email/en', { text: 'Hi {{ name', subject: 'ok' });
        expect([bad.status, bad.body.position, bad.body.line, bad.body.column, bad.body.field]).toEqual([400, 3, 1, 4, 'text']);
        const multi = await api('put', '/templates/x.y/email/en', { text: 'line one\nline {{#if a}}two' });
        expect([multi.body.position, multi.body.line, multi.body.column]).toEqual([14, 2, 6]);
        expect((await api('put', '/templates/x.y/email/en', { text: '', subject: 's' })).body.field).toBe('text');
        expect((await api('put', '/templates/x.y/fax/en', { text: 't' })).body.field).toBe('channel');
        expect((await api('get', '/templates/none/email/en')).status).toBe(404);
        // a new template of the admin's own
        expect((await api('put', '/templates/custom.one/chat/en', { text: 'Hello {{ n }}' })).body.version).toBe(1);
    });

    it('preview by key or by source; the test send goes to the given address with the tag test', async () => {
        const { api, p, service } = await start(kind);
        const byKey = await api('post', '/templates/preview', { key: 'content.comment.pending', channel: 'email', language: 'en', data: { title: 'T', name: 'N', count: 3.5 } });
        expect(byKey.body).toEqual({ subject: 'Comment waiting on T', text: 'Hi N, 4 comment(s).', html: '<p>Hi N</p>' });
        const bySource = await api('post', '/templates/preview', { source: { text: '{{#each xs}}{{ this }},{{/each}}' }, data: { xs: [1, 2] } });
        expect(bySource.body).toEqual({ subject: null, text: '1,2,', html: null });
        expect((await api('post', '/templates/preview', { source: { text: '{{#if a}}' } })).body).toMatchObject({ position: 0, line: 1, column: 1 });
        expect((await api('post', '/templates/preview', { key: 'nope', channel: 'email' })).status).toBe(404);
        const test = await api('post', '/templates/test', { key: 'content.comment.pending', channel: 'email', language: 'en', data: { name: 'N' }, to: 'me@example.com' });
        expect([test.status, Object.keys(test.body)]).toEqual([202, ['id']]);
        await service.tick();
        expect(p.sent[0]).toMatchObject({ to: ['me@example.com'], tags: ['test'] });
    });
});

describe.each(STORES)('providers (%s)', (kind) => {
    it('create, mask secrets, update keeping a masked secret, test, disable, delete; code providers are read-only', async () => {
        const { h, api, service } = await start(kind);
        const made = await api('post', '/providers', { id: 'mine', type: 'echo', settings: { token: 'secret-abcd1234' }, priority: 5 });
        expect(made.status).toBe(201);
        expect(made.body).toMatchObject({ id: 'mine', type: 'echo', channels: ['email', 'chat'], priority: 5, enabled: true, readOnly: false, settings: { token: '••••1234', label: 'none' } });
        // stored encrypted (the server has a secret), the provider got the clear value
        const stored = (await h.plugin.store.listProviders())[0];
        expect(String(stored.settings.token)).toMatch(/^enc1:/);
        expect(created.at(-1)).toMatchObject({ id: 'mine', settings: { token: 'secret-abcd1234' } });
        const list = (await api('get', '/providers')).body;
        expect(list.items.map((p: any) => [p.id, p.readOnly])).toEqual([['mine', false], ['p1', true]]);
        expect(Object.keys(list)).toEqual(['items', 'total']);
        expect(Object.keys(list.items[0]).sort()).toEqual(['attachments', 'channels', 'enabled', 'id', 'priority', 'readOnly', 'settings', 'type']);
        expect(JSON.stringify(list)).not.toContain('secret-abcd1234');
        // updating with the masked value keeps the secret
        const upd = await api('put', '/providers/mine', { settings: { token: '••••1234', label: 'L' }, enabled: false });
        expect(upd.body).toMatchObject({ enabled: false, settings: { token: '••••1234', label: 'L' } });
        expect(created.at(-1)!.settings.token).toBe('secret-abcd1234');
        // an omitted or empty secret is kept (a reorder is PUT { priority })
        expect((await api('put', '/providers/mine', { priority: 9 })).body).toMatchObject({ priority: 9, settings: { token: '••••1234' } });
        expect((await api('put', '/providers/mine', { settings: { token: '' } })).body.settings.token).toBe('••••1234');
        expect(created.at(-1)!.settings.token).toBe('secret-abcd1234');
        await api('put', '/providers/mine', { settings: { token: 'bad-token-0000' } });
        expect((await api('post', '/providers/mine/test')).body).toEqual({ ok: false, error: 'credentials refused' });
        await api('put', '/providers/mine', { settings: { token: 'good-token-9999' } });
        expect((await api('post', '/providers/mine/test')).body).toEqual({ ok: true });
        // validation
        expect((await api('post', '/providers', { id: 'x', type: 'nope' })).body.field).toBe('type');
        expect((await api('post', '/providers', { id: 'x', type: 'echo', settings: {} })).body.field).toBe('token');
        expect((await api('post', '/providers', { id: 'mine', type: 'echo', settings: { token: 't' } })).status).toBe(409);
        expect((await api('post', '/providers', { id: 'bad id!', type: 'echo', settings: { token: 't' } })).body.field).toBe('id');
        expect((await api('post', '/providers', { id: 'x', type: 'echo', settings: { token: 't' }, channels: ['sms'] })).body.field).toBe('channels');
        expect((await api('put', '/providers/p1', { enabled: false })).status).toBe(409);
        expect((await api('delete', '/providers/p1')).status).toBe(409);
        expect((await api('put', '/providers/ghost', {})).status).toBe(404);
        expect((await api('delete', '/providers/mine')).status).toBe(204);
        expect((await api('delete', '/providers/mine')).status).toBe(404);
        void service;
        expect(h.audit.map((a) => a.event).filter((e) => e.startsWith('messaging.provider'))).toEqual(['messaging.provider.create', ...Array(5).fill('messaging.provider.update'), 'messaging.provider.delete']);
        expect(JSON.stringify(h.audit)).not.toContain('secret-abcd1234');
    });

    it('a disabled provider is skipped; the failover order follows the priority; stored providers start with the service', async () => {
        const { h, api, service, p } = await start(kind);
        await api('post', '/providers', { id: 'first', type: 'echo', settings: { token: 'tok-aaaaaaaa' }, channels: ['email'], priority: 1 });
        const first = () => (service as any).providers.get('first').provider as FakeProvider;
        await api('post', '/send', { channel: 'email', to: ['a@example.com'], subject: 'S', text: 'T' });
        await service.tick();
        expect(first().sent).toHaveLength(1);
        expect(p.sent).toHaveLength(0);
        await api('put', '/providers/first', { enabled: false });
        await api('post', '/send', { channel: 'email', to: ['b@example.com'], subject: 'S', text: 'T' });
        await service.tick();
        expect(p.sent).toHaveLength(1);
        // a restart: the provider is rebuilt from the store
        (service as any).providers.delete('first');
        await service.start();
        expect((await api('get', '/providers')).body.items.find((x: any) => x.id === 'first')).toMatchObject({ enabled: false });
        void h;
    });

    it('a stored provider of an unknown type (its package is not installed) is listed with the error and does not stop the others', async () => {
        const { h, api, service } = await start(kind);
        await h.plugin.store.saveProvider({ id: 'orphan', type: 'ghost', channels: ['email'], settings: {}, priority: 1, enabled: true });
        await service.start();
        const orphan = (await api('get', '/providers')).body.items.find((x: any) => x.id === 'orphan');
        expect(orphan).toMatchObject({ type: 'ghost', channels: ['email'] });
        expect(service.providerErrors.get('orphan')).toContain('unknown provider type: ghost');
    });
});

describe.each(STORES)('webhooks, unsubscribe and capture (%s)', (kind) => {
    it('provider webhooks update the status and the suppression list; unknown ids are ignored; a bad signature is 401', async () => {
        const { h, api, service, p } = await start(kind);
        const first = (await api('post', '/send', { channel: 'email', to: ['a@example.com', 'b@example.com'], subject: 'S', text: 'T' })).body;
        await service.tick();
        const hook = (body: object = {}) => request(h.cli.app).post(`${PUBLIC}/webhooks/p1`).send(body);
        const status = async () => (await api('get', `/messages/${first.id}`)).body;
        p.webhookEvents = [{ providerMessageId: 'ok-1', status: 'delivered', detail: 'delivered' }];
        expect((await hook({ any: 'thing' })).status).toBe(200);
        expect((await status()).status).toBe('delivered');
        expect(p.webhookRequests[0].body).toBe('{"any":"thing"}');
        // a soft bounce does not suppress, a hard one does (the address the provider names)
        p.webhookEvents = [{ providerMessageId: 'ok-1', status: 'event', detail: 'delayed' }, { providerMessageId: 'unknown', status: 'bounced', hard: true, address: 'zzz@example.com' }];
        await hook();
        expect((await status()).events.at(-1)).toMatchObject({ status: 'delivered', detail: 'p1: delayed' });
        expect((await api('get', '/suppressions')).body.total).toBe(0);
        // two recipients: a bounce for one of them is only recorded (the other was delivered)
        p.webhookEvents = [{ providerMessageId: 'ok-1', status: 'bounced', hard: true, address: 'a@example.com', detail: 'no mailbox' }];
        await hook();
        expect((await status()).status).toBe('delivered');
        expect((await api('get', '/suppressions')).body.total).toBe(0);
        // one recipient named by the event: the message is bounced and the address suppressed
        const single = (await api('post', '/send', { channel: 'email', to: ['s@example.com'], subject: 'S', text: 'T' })).body;
        await service.tick();
        p.webhookEvents = [{ providerMessageId: 'ok-2', status: 'bounced', hard: true, address: 's@example.com', detail: 'no mailbox' }];
        await hook();
        expect((await api('get', `/messages/${single.id}`)).body.status).toBe('bounced');
        expect((await api('get', '/suppressions')).body.items).toMatchObject([{ channel: 'email', address: 's@example.com', reason: 'bounce', detail: 'no mailbox' }]);
        // a late "delivered" does not move a bounced message back
        p.webhookEvents = [{ providerMessageId: 'ok-2', status: 'delivered' }];
        await hook();
        expect((await api('get', `/messages/${single.id}`)).body.status).toBe('bounced');
        // a complaint
        const second = (await api('post', '/send', { channel: 'email', to: ['c@example.com'], subject: 'S', text: 'T' })).body;
        await service.tick();
        p.webhookEvents = [{ providerMessageId: 'ok-3', status: 'complained', address: 'c@example.com' }];
        await hook();
        expect((await api('get', `/messages/${second.id}`)).body.status).toBe('complained');
        expect((await api('get', '/suppressions?q=c%40')).body.items.map((s: any) => [s.address, s.reason])).toEqual([['c@example.com', 'complaint']]);
        // bad signature and unknown provider
        const bad = new MessagingError('the webhook signature is not valid', 401);
        p.parseWebhook = () => {
            throw bad;
        };
        expect((await hook()).status).toBe(401);
        expect((await request(h.cli.app).post(`${PUBLIC}/webhooks/ghost`).send({})).status).toBe(404);
        // no sign-in needed on a protected server
        const { plugin } = await protect(h.cli, {});
        disposables.push(() => plugin.dispose());
        expect((await hook()).status).toBe(401);
        expect((await request(h.cli.app).get(`${ADMIN}/messages`)).status).toBe(401);
    });

    it('marketing email carries a signed List-Unsubscribe link; GET and POST unsubscribe; a tampered link is refused; only marketing is blocked afterwards', async () => {
        const { h, api, service, p } = await start(kind);
        await api('post', '/send', { channel: 'email', to: ['m@example.com'], subject: 'Sale', text: 'T', category: 'marketing' });
        await api('post', '/send', { channel: 'email', to: ['m@example.com'], subject: 'Receipt', text: 'T' });
        await service.tick();
        expect(p.sent[0].headers!['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
        expect(p.sent[1].headers).toBeUndefined();
        const link = /<(https:\/\/api\.example\.com)(\/api\/qd\/messaging\/unsubscribe\?t=[^>]+)>/.exec(p.sent[0].headers!['List-Unsubscribe'])!;
        expect((await request(h.cli.app).get(link[2].replace(/.$/, 'X'))).status).toBe(400);
        expect((await request(h.cli.app).get(`${PUBLIC}/unsubscribe`)).status).toBe(400);
        const ok = await request(h.cli.app).get(link[2]);
        expect([ok.status, ok.headers['content-type']]).toEqual([200, expect.stringContaining('text/html')]);
        // GET only asks for confirmation (a mail scanner following the link must not unsubscribe anyone)
        expect(ok.text).toContain('<form method="post"');
        expect((await api('get', '/suppressions')).body.total).toBe(0);
        // a multibyte tampered token is a 400, never a 500
        expect((await request(h.cli.app).post(`${PUBLIC}/unsubscribe?t=${encodeURIComponent('é.é')}`)).status).toBe(400);
        expect((await request(h.cli.app).post(link[2])).body).toEqual({ ok: true });
        expect((await api('get', '/suppressions')).body.items).toMatchObject([{ address: 'm@example.com', reason: 'unsubscribe' }]);
        expect((await api('post', '/send', { channel: 'email', to: ['m@example.com'], subject: 'Sale', text: 'T', category: 'marketing' })).body.status).toBe('suppressed');
        expect((await api('post', '/send', { channel: 'email', to: ['m@example.com'], subject: 'Receipt', text: 'T' })).body.status).toBe('queued');
    });

    it('the capture provider keeps a fake inbox (Console tab); DELETE empties it', async () => {
        const { api, service } = await start(kind, { configure: (b) => void b });
        service.addBuiltinProvider('capture', 'capture', 1);
        await api('post', '/send', { channel: 'email', to: ['a@example.com'], subject: 'Inbox', text: 'Body', html: '<b>Body</b>', data: { n: 1 } });
        await api('post', '/send', { channel: 'chat', to: ['42'], text: 'Hello chat' });
        await service.tick();
        const inbox = (await api('get', '/capture')).body.items;
        expect(inbox.map((c: any) => [c.channel, c.to, c.subject, c.text])).toEqual([['chat', ['42'], null, 'Hello chat'], ['email', ['a@example.com'], 'Inbox', 'Body']]);
        expect(inbox[1]).toMatchObject({ html: '<b>Body</b>', data: { n: 1 } });
        expect(Object.keys(inbox[0]).sort()).toEqual(['attachments', 'channel', 'createdAt', 'data', 'html', 'id', 'subject', 'text', 'to']);
        expect((await api('get', '/messages')).body.items.map((m: any) => m.status)).toEqual(['delivered', 'delivered']);
        expect((await api('delete', '/capture')).status).toBe(204);
        expect((await api('get', '/capture')).body.items).toEqual([]);
    });

    it('the console provider logs and counts delivered', async () => {
        const logs: string[] = [];
        const { api, service } = await start(kind, { configure: (b) => b.setLogger({ info: (m) => void logs.push(m), warn: () => undefined }) });
        service.addBuiltinProvider('console', 'console', 1);
        const { body } = await api('post', '/send', { channel: 'sms', to: ['+40700000000'], text: 'code 1234' });
        await service.tick();
        expect((await api('get', `/messages/${body.id}`)).body.status).toBe('delivered');
        expect(logs.some((l) => l.includes('code 1234'))).toBe(true);
    });
});

describe('permissions and masking', () => {
    async function protectedServer(mcp = false) {
        const { h, p, service } = await start('memory', { server: mcp ? { mcp: true } : {} });
        const { plugin, tokens } = await protect(h.cli, {
            none: ['commands:execute'],
            sender: ['commands:execute', 'messaging:send'],
            reader: ['commands:execute', 'messaging:read'],
            manager: ['commands:execute', 'messaging:read', 'messaging:manage'],
            admin: ['commands:execute', 'messaging:admin'],
        });
        disposables.push(() => plugin.dispose());
        const call = (method: 'get' | 'post' | 'put' | 'delete', path: string, token?: string, body?: object) => {
            const r = request(h.cli.app)[method](`${ADMIN}${path}`);
            if (token) r.set('Authorization', `Bearer ${token}`);
            return body ? r.send(body) : r;
        };
        return { h, p, service, tokens, call };
    }

    it('the four permissions are in the catalog, group Messaging', async () => {
        const { h } = await protectedServer();
        const entries = h.cli.builder.permissions.all().filter((p: any) => p.group === 'Messaging');
        expect(entries.map((p: any) => p.name)).toEqual(['messaging:send', 'messaging:read', 'messaging:manage', 'messaging:admin']);
    });

    it('every route needs its permission: 401 without a token, 403 without the permission, allowed with it', async () => {
        const { tokens, call, service, p } = await protectedServer();
        const sent = (await call('post', '/send', tokens.sender, { channel: 'email', to: ['a@example.com'], subject: 'S', text: 'T' })).body;
        await service.tick();
        void p;
        // [method, path, body, permission holder, the status that proves the route was reached]
        const routes: Array<[string, string, object | undefined, string, number]> = [
            ['post', '/send', { channel: 'email', to: ['a@example.com'], subject: 'S', text: 'T' }, 'sender', 202],
            ['get', '/messages', undefined, 'reader', 200],
            ['get', `/messages/${sent.id}`, undefined, 'reader', 200],
            ['get', '/stats', undefined, 'reader', 200],
            ['get', '/capture', undefined, 'reader', 200],
            ['post', `/messages/${sent.id}/retry`, undefined, 'manager', 409],
            ['post', `/messages/${sent.id}/cancel`, undefined, 'manager', 409],
            ['delete', '/capture', undefined, 'manager', 204],
            ['get', '/templates', undefined, 'manager', 200],
            ['get', '/templates/content.comment.pending/email/en', undefined, 'manager', 200],
            ['put', '/templates/t.k/email/en', { text: 'x' }, 'manager', 200],
            ['delete', '/templates/t.k/email/en', undefined, 'manager', 204],
            ['post', '/templates/preview', { source: { text: 'x' } }, 'manager', 200],
            ['post', '/templates/test', { key: 'content.comment.pending', channel: 'email', to: 'a@example.com' }, 'manager', 202],
            ['get', '/providers', undefined, 'admin', 200],
            ['post', '/providers', { id: 'z', type: 'echo', settings: { token: 'tttt' } }, 'admin', 201],
            ['put', '/providers/z', { enabled: false }, 'admin', 200],
            ['post', '/providers/z/test', undefined, 'admin', 200],
            ['delete', '/providers/z', undefined, 'admin', 204],
            ['get', '/suppressions', undefined, 'admin', 200],
            ['post', '/suppressions', { channel: 'email', address: 's@example.com' }, 'admin', 201],
            ['delete', '/suppressions/email/s@example.com', undefined, 'admin', 204],
        ];
        for (const [method, path, body, holder, ok] of routes) {
            const label = `${method} ${path}`;
            expect([label, (await call(method as never, path, undefined, body)).status]).toEqual([label, 401]);
            expect([label, (await call(method as never, path, tokens.none, body)).status]).toEqual([label, 403]);
            for (const other of ['sender', 'reader', 'manager', 'admin'].filter((u) => u !== holder)) {
                // manager holds read too; the others hold only their own
                if (other === 'manager' && ['reader', 'sender'].includes(holder) && holder === 'reader') continue;
                expect([label, other, (await call(method as never, path, tokens[other], body)).status === 403]).toEqual([label, other, true]);
            }
            expect([label, (await call(method as never, path, tokens[holder], body)).status]).toEqual([label, ok]);
        }
    });

    it('addresses are masked and bodies omitted without messaging:manage; the manager sees everything', async () => {
        const { tokens, call, service } = await protectedServer();
        const body = { channel: 'email', to: ['jane@example.com'], subject: 'Secret subject', text: 'Secret body', html: '<p>x</p>', data: { k: 'v' } };
        const sent = (await call('post', '/send', tokens.sender, body)).body;
        await service.tick();
        const masked = (await call('get', `/messages/${sent.id}`, tokens.reader)).body;
        expect(masked.to).toEqual(['j***@example.com']);
        for (const field of ['subject', 'text', 'html', 'data']) expect(masked[field]).toBeNull();
        expect(masked.rendered).toEqual({ subject: null, text: null, html: null });
        expect(masked.events.every((e: any) => e.detail === null)).toBe(true);
        const list = (await call('get', '/messages', tokens.reader)).body.items[0];
        expect(list.to).toEqual(['j***@example.com']);
        expect(JSON.stringify(masked)).not.toContain('Secret');
        const full = (await call('get', `/messages/${sent.id}`, tokens.manager)).body;
        expect(full).toMatchObject({ to: ['jane@example.com'], subject: 'Secret subject', text: 'Secret body', html: '<p>x</p>', data: { k: 'v' }, rendered: { subject: 'Secret subject', text: 'Secret body', html: '<p>x</p>' } });
        expect(Object.keys(full).sort()).toEqual(['attachments', 'attempts', 'category', 'channel', 'createdAt', 'createdBy', 'data', 'error', 'events', 'html', 'id', 'idempotencyKey', 'language', 'nextAttemptAt', 'priority', 'provider', 'providerMessageId', 'rendered', 'sendAt', 'status', 'subject', 'tags', 'template', 'text', 'to', 'updatedAt', 'userId']);
        expect((await call('get', '/messages?to=jane@example.com', tokens.reader)).body.total).toBe(1);
    });

    it('terminal commands follow the permissions and work: send, log, show, retry, providers, templates, suppress', async () => {
        const { h, tokens, service } = await protectedServer();
        const run = async (line: string, token = tokens.manager) => runCommand(h.cli, line, token);
        expect((await run('messaging log', tokens.none)).status).toBe(403);
        expect((await run('messaging log', tokens.reader)).status).toBe(200);
        expect((await run('messaging providers list', tokens.manager)).status).toBe(403);
        const sent = await run("messaging send --channel email --to ana@example.com --subject Hi --text Hello --json", tokens.sender);
        expect(sent.status).toBe(200);
        const id = /"id": "(\w+)"/.exec(sent.text)![1];
        await service.tick();
        const log = await run('messaging log --status sent');
        expect(log.text).toContain(id);
        expect((await run(`messaging show ${id}`)).text).toContain('ana@example.com');
        expect((await run(`messaging show ${id}`, tokens.reader)).text).toContain('a***@example.com');
        expect((await run(`messaging retry ${id}`)).exitCode).toBe(1);
        expect((await run('messaging providers list', tokens.admin)).text).toContain('p1');
        // an SMTP provider that does not verify the certificate is flagged in the list
        service.registerProviderType(smtpProviderType);
        await service.createProvider({ name: 'test', can: () => true } as any, { id: 'mail', type: 'smtp', settings: { host: '127.0.0.1', from: 'a@example.com', security: 'none', rejectUnauthorized: false } });
        const listed = (await run('messaging providers list', tokens.admin)).text;
        expect(listed).toContain('(certificate not verified)');
        expect(listed.match(/certificate not verified/g)).toHaveLength(1);
        expect((await run('messaging providers test p1', tokens.admin)).status).toBe(200);
        expect((await run('messaging templates list')).text).toContain('content.comment.pending');
        // lists page with --skip/--take, JSON carries the total
        const page = JSON.parse((await run('messaging providers list --json --take 1 --skip 0', tokens.admin)).text);
        expect([page.items.length, page.total >= 2]).toEqual([1, true]);
        const second = JSON.parse((await run('messaging providers list --json --take 1 --skip 1', tokens.admin)).text);
        expect(second.items[0].id).not.toBe(page.items[0].id);
        expect(JSON.parse((await run('messaging templates list --json --take 1', tokens.manager)).text).items).toHaveLength(1);
        const preview = await run("messaging templates preview content.comment.pending --channel email --data '{\"name\":\"Ana\",\"count\":1,\"title\":\"T\"}'");
        expect(preview.text).toContain('Hi Ana, 1 comment(s).');
        expect((await run('messaging suppress add x@example.com', tokens.admin)).exitCode).toBe(0);
        expect((await run('messaging suppress list', tokens.admin)).text).toContain('x@example.com');
        expect((await run('messaging suppress rm x@example.com', tokens.admin)).exitCode).toBe(0);
        expect((await run('messaging send --channel email --to nope --subject s --text t', tokens.sender)).exitCode).toBe(1);
    });

    it('MCP: messaging_send changes data, the other tools are read-only; permissions filter the list', async () => {
        const { h, tokens } = await protectedServer(true);
        let id = 1;
        const rpc = (method: string, params: unknown, token?: string) => {
            const r = request(h.cli.app).post('/api/qd/mcp').set('Content-Type', 'application/json').set('Accept', 'application/json, text/event-stream');
            if (token) r.set('Authorization', `Bearer ${token}`);
            return r.send({ jsonrpc: '2.0', id: id++, method, params });
        };
        // the commands are tools too (the structured ones win where the names are the same)
        const own = new Set(h.plugin.mcpProviders[0].getTools().map((t) => t.name));
        const tools = async (token: string) => (await rpc('tools/list', {}, token)).body.result.tools.filter((t: any) => own.has(t.name));
        const all = await tools(tokens.root);
        expect(all.map((t: any) => t.name).sort()).toEqual(['messaging_log', 'messaging_message', 'messaging_providers', 'messaging_send']);
        expect(all.find((t: any) => t.name === 'messaging_send').annotations).toEqual({ destructiveHint: true });
        expect(all.find((t: any) => t.name === 'messaging_log').annotations).toEqual({ readOnlyHint: true });
        expect((await tools(tokens.sender)).map((t: any) => t.name)).toEqual(['messaging_send']);
        expect((await tools(tokens.reader)).map((t: any) => t.name).sort()).toEqual(['messaging_log', 'messaging_message']);
        expect((await tools(tokens.admin)).map((t: any) => t.name)).toEqual(['messaging_providers']);
        const call = async (name: string, args: object, token: string) => (await rpc('tools/call', { name, arguments: args }, token)).body.result;
        const sent = await call('messaging_send', { channel: 'email', to: ['ana@example.com'], subject: 'S', text: 'T' }, tokens.sender);
        expect([sent.isError, sent.structuredContent.status]).toEqual([false, 'queued']);
        expect((await call('messaging_send', { channel: 'email', to: ['bad'], subject: 'S', text: 'T' }, tokens.sender)).isError).toBe(true);
        const log = await call('messaging_log', { size: 5 }, tokens.reader);
        expect(log.structuredContent.items[0].to).toEqual(['a***@example.com']);
        expect((await call('messaging_message', { id: sent.structuredContent.id }, tokens.reader)).structuredContent.events[0].status).toBe('queued');
        expect((await call('messaging_providers', {}, tokens.admin)).structuredContent.items[0].id).toBe('p1');
    });
});

void ProviderError;
