/** Attachments in messaging: validation, the provider capability, retries, records, capture and the providers' wire shapes. */
import { describe, it, expect, afterEach } from 'vitest';
import { createHmac } from 'crypto';
import request from 'supertest';
import { ProviderError, captureProviderType, consoleProviderType, webhookProviderType, type MessageAttachment, type MessagingService, type OutboundMessage, type ProviderDeps } from '../../plugins/messaging/index';
import { resendProviderType } from '../../plugins/messaging-resend/index';
import { telegramProviderType } from '../../plugins/messaging-telegram/index';
import { fcmProviderType } from '../../plugins/messaging-fcm/index';
import { smtpProviderType } from '../../plugins/messaging-smtp/index';
import { SMTPServer } from 'smtp-server';
import type { AddressInfo } from 'net';
import { protect } from './command-test-helpers';
import { ADMIN, STORES, FakeProvider, startMessaging, type Harness } from './messaging/messaging-test-helpers';

const harnesses: Harness[] = [];
const smtpServers: SMTPServer[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
    await Promise.all(smtpServers.splice(0).map((s) => new Promise((r) => s.close(() => r(undefined)))));
});

const PDF = Buffer.from('%PDF-1.4 hello é\u0000\u0001ÿ binary', 'latin1');
const att = (name = 'report.pdf', bytes: Buffer = PDF, extra: Record<string, unknown> = {}) => ({ name, contentType: 'application/pdf', content: bytes.toString('base64'), ...extra });

async function start(kind: (typeof STORES)[number], options: { max?: number; supports?: boolean } = {}) {
    const p = new FakeProvider('p1');
    p.attachments = options.supports ?? true;
    const h = await startMessaging(kind, {
        configure: (b) => {
            b.addProvider(p, 10);
            if (options.max !== undefined) b.maxAttachmentBytes(options.max);
        },
    });
    harnesses.push(h);
    const service = h.plugin.service as MessagingService;
    const post = (body: object, path = '/send') => request(h.cli.app).post(`${ADMIN}${path}`).send(body);
    return { h, p, service, post };
}
const mail = (extra: Record<string, unknown> = {}) => ({ channel: 'email', to: ['ana@example.com'], subject: 'Report', text: 'Attached', ...extra });

describe.each(STORES)('attachments in the service (%s store)', (kind) => {
    it('sends them to a capable provider as base64 and gives the size from the decoded bytes, never the given one', async () => {
        const { service, p } = await start(kind);
        const { id } = await service.send({ channel: 'email', to: ['ana@example.com'], subject: 'S', text: 'T', attachments: [{ name: 'a.pdf', contentType: 'application/pdf', content: PDF.toString('base64'), size: 1 }] });
        await service.tick();
        expect(p.sent).toHaveLength(1);
        const [a] = p.sent[0].attachments as MessageAttachment[];
        expect(a).toEqual({ name: 'a.pdf', contentType: 'application/pdf', content: PDF.toString('base64'), size: PDF.length });
        expect(Buffer.from(a.content, 'base64').equals(PDF)).toBe(true);
        expect((await service.store.getMessage(id))?.status).toBe('sent');
    });

    it('takes a Buffer or Uint8Array from code and normalizes it to base64', async () => {
        const { service, p } = await start(kind);
        await service.send({ channel: 'email', to: ['ana@example.com'], subject: 'S', text: 'T', attachments: [{ name: 'a.bin', content: PDF }, { name: 'b.bin', contentType: 'application/x-bin', content: new Uint8Array([1, 2, 3]) }] });
        await service.tick();
        const sent = p.sent[0].attachments!;
        expect(sent.map((x) => [x.name, x.contentType, x.size])).toEqual([['a.bin', 'application/octet-stream', PDF.length], ['b.bin', 'application/x-bin', 3]]);
        expect(Buffer.from(sent[1].content, 'base64')).toEqual(Buffer.from([1, 2, 3]));
    });

    it('the record and the list keep name, type and size only, never the content', async () => {
        const { service, post, h } = await start(kind);
        const res = await post(mail({ attachments: [att()] }));
        expect(res.status).toBe(202);
        const log = await request(h.cli.app).get(`${ADMIN}/messages`);
        expect(log.body.items[0].attachments).toEqual([{ name: 'report.pdf', contentType: 'application/pdf', size: PDF.length }]);
        expect(JSON.stringify(log.body)).not.toContain(PDF.toString('base64'));
        const one = await request(h.cli.app).get(`${ADMIN}/messages/${res.body.id}`);
        expect(one.body.attachments).toEqual([{ name: 'report.pdf', contentType: 'application/pdf', size: PDF.length }]);
        expect(JSON.stringify(one.body)).not.toContain(PDF.toString('base64'));
        expect((await service.store.getMessage(res.body.id))?.attachments).toEqual([{ name: 'report.pdf', contentType: 'application/pdf', size: PDF.length }]);
    });

    it('a message without attachments has an empty list', async () => {
        const { post, h } = await start(kind);
        const res = await post(mail());
        const one = await request(h.cli.app).get(`${ADMIN}/messages/${res.body.id}`);
        expect(one.body.attachments).toEqual([]);
    });

    it('the total size over maxAttachmentBytes is a 400 attachments_too_large (decoded bytes, all together)', async () => {
        const { post, service } = await start(kind, { max: 100 });
        const ok = await post(mail({ attachments: [att('a', Buffer.alloc(60)), att('b', Buffer.alloc(40))] }));
        expect(ok.status).toBe(202);
        const over = await post(mail({ attachments: [att('a', Buffer.alloc(60)), att('b', Buffer.alloc(41))] }));
        expect(over.status).toBe(400);
        expect(over.body.code).toBe('attachments_too_large');
        expect(over.body.field).toBe('attachments');
        const huge = await post(mail({ attachments: [att('a', Buffer.alloc(5000))] }));
        expect(huge.body.code).toBe('attachments_too_large');
        await expect(service.send({ channel: 'email', to: ['ana@example.com'], subject: 'S', text: 'T', attachments: [{ name: 'a', content: Buffer.alloc(101) }] })).rejects.toMatchObject({ code: 'attachments_too_large' });
    });

    it('the default limit is 10 MB', async () => {
        const { post } = await start(kind);
        expect((await post(mail({ attachments: [att('a', Buffer.alloc(10_485_761))] }))).body.code).toBe('attachments_too_large');
    });

    it('at most 10 attachments', async () => {
        const { post } = await start(kind);
        const ten = Array.from({ length: 10 }, (_, i) => att(`f${i}.txt`, Buffer.from('x')));
        expect((await post(mail({ attachments: ten }))).status).toBe(202);
        const res = await post(mail({ attachments: [...ten, att('f10.txt', Buffer.from('x'))] }));
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('too_many_attachments');
    });

    it.each([
        ['an empty name', att('')],
        ['a name over 200 characters', att('a'.repeat(201))],
        ['a slash', att('../etc/passwd')],
        ['a backslash', att('dir\\file.txt')],
        ['a control character', att('a\nb.txt')],
        ['a dot name', att('..')],
        ['a content type that is not one', att('a.txt', PDF, { contentType: 'not a type' })],
        ['content that is not base64', { name: 'a.txt', contentType: 'text/plain', content: 'not base64!!' }],
        ['a missing content', { name: 'a.txt', contentType: 'text/plain' }],
        ['a non-object', 'a.txt'],
    ])('refuses %s (400 invalid_attachment)', async (_label, bad) => {
        const { post } = await start(kind);
        const res = await post(mail({ attachments: [bad] }));
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid_attachment');
    });

    it('a name of 200 characters and a unicode name are fine', async () => {
        const { post } = await start(kind);
        expect((await post(mail({ attachments: [att('a'.repeat(200)), att('Raport lunar ăîș.pdf')] }))).status).toBe(202);
    });

    it('a provider without support: attachments_unsupported (400); supportsAttachments says so; no attachments still sends', async () => {
        const { post, service, p } = await start(kind, { supports: false });
        expect(service.supportsAttachments('email')).toBe(false);
        const res = await post(mail({ attachments: [att()] }));
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('attachments_unsupported');
        await expect(service.send({ channel: 'email', to: ['ana@example.com'], subject: 'S', text: 'T', attachments: [{ name: 'a', content: Buffer.from('x') }] })).rejects.toMatchObject({ code: 'attachments_unsupported' });
        expect((await post(mail())).status).toBe(202);
        await service.tick();
        expect(p.sent).toHaveLength(1);
        expect(p.sent[0].attachments).toBeUndefined();
    });

    it('supportsAttachments follows the provider of the channel (and the named one)', async () => {
        const { service } = await start(kind);
        expect(service.supportsAttachments('email')).toBe(true);
        expect(service.supportsAttachments('email', 'p1')).toBe(true);
        expect(service.supportsAttachments('email', 'other')).toBe(false);
        expect(service.supportsAttachments('push')).toBe(false);
    });

    it('with several providers the message goes to the one that supports attachments', async () => {
        const plain = new FakeProvider('plain');
        const capable = new FakeProvider('capable');
        capable.attachments = true;
        const h = await startMessaging(kind, { configure: (b) => b.addProvider(plain, 1).addProvider(capable, 2) });
        harnesses.push(h);
        const service = h.plugin.service as MessagingService;
        expect(service.supportsAttachments('email')).toBe(true);
        await service.send({ channel: 'email', to: ['ana@example.com'], subject: 'S', text: 'T', attachments: [{ name: 'a', content: Buffer.from('x') }] });
        await service.tick();
        expect(plain.sent).toHaveLength(0);
        expect(capable.sent).toHaveLength(1);
    });

    it('a retry sends the content again, also from a fresh service reading the same store', async () => {
        const { service, p, h } = await start(kind);
        p.script = [new ProviderError('try later', false), { providerMessageId: 'ok', status: 'sent' }];
        const { id } = await service.send({ channel: 'email', to: ['ana@example.com'], subject: 'S', text: 'T', attachments: [{ name: 'a.pdf', contentType: 'application/pdf', content: PDF }] });
        await service.tick();
        expect(p.sent).toHaveLength(1);
        expect((await service.store.getMessage(id))?.status).toBe('queued');
        h.advance(60);
        await service.tick();
        expect(p.sent).toHaveLength(2);
        expect(p.sent[1].attachments![0].content).toBe(PDF.toString('base64'));
        expect(Buffer.from(p.sent[1].attachments![0].content, 'base64').equals(PDF)).toBe(true);
    });

    it('a manual retry of a failed message still has the content', async () => {
        const { service, p, h } = await start(kind);
        p.script = [new ProviderError('bad', true), { providerMessageId: 'ok', status: 'sent' }];
        const { id } = await service.send({ channel: 'email', to: ['ana@example.com'], subject: 'S', text: 'T', attachments: [{ name: 'a.pdf', content: PDF }] });
        await service.tick();
        expect((await service.store.getMessage(id))?.status).toBe('failed');
        const res = await request(h.cli.app).post(`${ADMIN}/messages/${id}/retry`);
        expect(res.status).toBe(200);
        await service.tick();
        expect(p.sent[1].attachments![0].size).toBe(PDF.length);
    });

    it('if the content is gone the message fails with a clear error instead of sending without the files', async () => {
        const { service, p } = await start(kind);
        const { id } = await service.send({ channel: 'email', to: ['ana@example.com'], subject: 'S', text: 'T', attachments: [{ name: 'a.pdf', content: PDF }] });
        // Simulates a store that lost the content
        (service.store as { getAttachments: unknown }).getAttachments = async () => [];
        await service.tick();
        expect(p.sent).toHaveLength(0);
        const m = await service.store.getMessage(id);
        expect(m?.status).toBe('failed');
        expect(m?.error).toMatch(/no longer stored/);
    });

    it('the content goes with the message when it is cleaned up', async () => {
        const { service, h } = await start(kind);
        const { id } = await service.send({ channel: 'email', to: ['ana@example.com'], subject: 'S', text: 'T', attachments: [{ name: 'a.pdf', content: PDF }] });
        await service.tick();
        expect(await service.store.getAttachments(id)).toHaveLength(1);
        h.advance(100 * 86_400);
        expect(await service.cleanup()).toBeGreaterThan(0);
        expect(await service.store.getAttachments(id)).toEqual([]);
    });

    it('chat is split per recipient: each message keeps the files', async () => {
        const chat = new FakeProvider('chat', ['chat']);
        chat.attachments = true;
        const h = await startMessaging(kind, { configure: (b) => b.addProvider(chat) });
        harnesses.push(h);
        const service = h.plugin.service as MessagingService;
        await service.send({ channel: 'chat', to: ['1', '2'], text: 'T', attachments: [{ name: 'a.txt', contentType: 'text/plain', content: Buffer.from('hi') }] });
        await service.tick();
        await service.tick();
        expect(chat.sent.map((m) => m.to[0]).sort()).toEqual(['1', '2']);
        for (const m of chat.sent) expect(m.attachments![0]).toMatchObject({ name: 'a.txt', size: 2 });
    });

    it('GET /providers says which providers take attachments', async () => {
        const { h } = await start(kind);
        const res = await request(h.cli.app).get(`${ADMIN}/providers`);
        expect(res.body.items.find((x: { id: string }) => x.id === 'p1').attachments).toBe(true);
    });

    it('the API takes a body of several MB on /send only; other routes still stop at 1 MB', async () => {
        const { post, h } = await start(kind);
        const res = await post(mail({ attachments: [att('big.bin', Buffer.alloc(5_000_000, 7))] }));
        expect(res.status).toBe(202);
        const other = await request(h.cli.app).post(`${ADMIN}/suppressions`).send({ channel: 'email', address: 'x@example.com', reason: 'manual', detail: 'y'.repeat(2_000_000) });
        expect(other.status).toBe(413);
        // Over 16 MB is refused on /send too
        const huge = await request(h.cli.app).post(`${ADMIN}/send`).send(mail({ attachments: [att('huge.bin', Buffer.alloc(13_000_000, 7))] }));
        expect(huge.status).toBe(413);
    });

    it('on a protected server a 5 MB send is refused with 401 before its body is read, and accepted with a token', async () => {
        const { h } = await start(kind);
        const { tokens } = await protect(h.cli, { sender: ['messaging:send'] });
        const body = mail({ attachments: [att('big.bin', Buffer.alloc(5_000_000, 7))] });
        // The server answers 401 without reading the body and may close the connection while the client is still writing: that reset is the refusal too
        const anonymous = await request(h.cli.app).post(`${ADMIN}/send`).send(body).then((r) => r.status, (err: { code?: string }) => (['ECONNRESET', 'EPIPE'].includes(String(err.code)) ? 401 : Promise.reject(err)));
        expect(anonymous).toBe(401);
        const other = await request(h.cli.app).post(`${ADMIN}/suppressions`).set('Authorization', `Bearer ${tokens.sender}`).send({ detail: 'y'.repeat(2_000_000) });
        expect(other.status).toBe(413);
        const ok = await request(h.cli.app).post(`${ADMIN}/send`).set('Authorization', `Bearer ${tokens.sender}`).send(body);
        expect(ok.status).toBe(202);
    });
});

describe.each(STORES)('capture and console providers (%s store)', (kind) => {
    async function withBuiltin(type: 'capture' | 'console') {
        const logs: string[] = [];
        const h = await startMessaging(kind, {
            configure: (b) => b.setLogger({ info: (m) => logs.push(m), warn: () => undefined }),
        });
        harnesses.push(h);
        const service = h.plugin.service as MessagingService;
        service.addBuiltinProvider(type);
        return { h, service, logs };
    }

    it('capture keeps the attachments (names and sizes in the list, the bytes by id)', async () => {
        const { h, service } = await withBuiltin('capture');
        expect(service.supportsAttachments('email')).toBe(true);
        await service.send({ channel: 'email', to: ['ana@example.com'], subject: 'S', text: 'T', attachments: [{ name: 'report.pdf', contentType: 'application/pdf', content: PDF }, { name: 'b.csv', contentType: 'text/csv', content: Buffer.from('a,b\n1,2\n') }] });
        await service.tick();
        const list = await request(h.cli.app).get(`${ADMIN}/capture`);
        expect(list.body.total).toBe(1);
        const item = list.body.items[0];
        expect(item.attachments).toEqual([{ name: 'report.pdf', contentType: 'application/pdf', size: PDF.length }, { name: 'b.csv', contentType: 'text/csv', size: 8 }]);
        expect(JSON.stringify(list.body)).not.toContain(PDF.toString('base64'));
        const file = await request(h.cli.app).get(`${ADMIN}/capture/${item.id}/attachments/0`).buffer(true).parse((res, cb) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => cb(null, Buffer.concat(chunks)));
        });
        expect(file.status).toBe(200);
        expect(file.headers['content-type']).toContain('application/pdf');
        expect(file.headers['content-disposition']).toContain('report.pdf');
        expect((file.body as Buffer).equals(PDF)).toBe(true);
        expect((await request(h.cli.app).get(`${ADMIN}/capture/${item.id}/attachments/2`)).status).toBe(404);
        expect((await request(h.cli.app).get(`${ADMIN}/capture/${item.id}/attachments/x`)).status).toBe(404);
        expect((await request(h.cli.app).get(`${ADMIN}/capture/nope/attachments/0`)).status).toBe(404);
    });

    it('clearing the capture inbox drops the content too', async () => {
        const { h, service } = await withBuiltin('capture');
        await service.send({ channel: 'email', to: ['ana@example.com'], subject: 'S', text: 'T', attachments: [{ name: 'a.pdf', content: PDF }] });
        await service.tick();
        const id = (await request(h.cli.app).get(`${ADMIN}/capture`)).body.items[0].id;
        expect(await service.store.getAttachments(id)).toHaveLength(1);
        await service.clearCapture({ signedIn: false, can: () => true });
        expect(await service.store.getAttachments(id)).toEqual([]);
    });

    it('console logs names and sizes only', async () => {
        const { service, logs } = await withBuiltin('console');
        await service.send({ channel: 'email', to: ['ana@example.com'], subject: 'S', text: 'T', attachments: [{ name: 'report.pdf', content: PDF }] });
        await service.tick();
        const line = logs.find((l) => l.includes('report.pdf'))!;
        expect(line).toContain(`report.pdf (${PDF.length} bytes)`);
        expect(line).not.toContain(PDF.toString('base64'));
    });
});

// ------------------------------------------------------------------ the providers' wire shapes

const msgWith = (attachments: MessageAttachment[], extra: Partial<OutboundMessage> = {}): OutboundMessage => ({
    id: 'M1',
    channel: 'email',
    to: ['ana@example.com'],
    subject: 'Hello',
    text: 'Body',
    category: 'transactional',
    tags: [],
    priority: 'normal',
    attachments,
    ...extra,
});
const A: MessageAttachment[] = [{ name: 'report.pdf', contentType: 'application/pdf', content: PDF.toString('base64'), size: PDF.length }, { name: 'data.csv', contentType: 'text/csv', content: Buffer.from('a,b\n').toString('base64'), size: 4 }];
const clock = new Date('2026-12-14T10:00:00.000Z');
const deps = (fetchFn: typeof fetch, extra: Partial<ProviderDeps> = {}): ProviderDeps => ({ fetch: fetchFn, now: () => clock, capture: async () => undefined, ...extra });

describe('providers declare the capability', () => {
    it('console, capture, webhook, smtp, resend, telegram yes; fcm no', () => {
        const d = deps(fetch);
        expect(consoleProviderType.create('c', {}, d).attachments).toBe(true);
        expect(captureProviderType.create('c', {}, d).attachments).toBe(true);
        expect(webhookProviderType.create('w', { url: 'https://x.example/h' }, d).attachments).toBe(true);
        expect(smtpProviderType.create('s', { host: 'h', from: 'a@b.co' }, d).attachments).toBe(true);
        expect(resendProviderType.create('r', { apiKey: 'k', from: 'a@b.co' }, d).attachments).toBe(true);
        expect(telegramProviderType.create('t', { botToken: '1:x' }, d).attachments).toBe(true);
        expect(fcmProviderType.create('f', { serviceAccount: JSON.stringify({ project_id: 'p', client_email: 'e@p.iam', private_key: 'k' }) }, d).attachments).toBeFalsy();
    });
});

describe('webhook provider with attachments', () => {
    it('puts them in the JSON body (base64) and the signature covers them', async () => {
        const calls: Array<{ body: string; headers: Record<string, string> }> = [];
        const fetchFn = (async (_url: string, init: { body: string; headers: Record<string, string> }) => {
            calls.push({ body: init.body, headers: init.headers });
            return new Response('', { status: 200 });
        }) as unknown as typeof fetch;
        const p = webhookProviderType.create('hook', { url: 'https://hooks.example/in', secret: 's3cret' }, deps(fetchFn));
        await p.send(msgWith(A, { channel: 'chat', to: ['room'] }));
        const body = JSON.parse(calls[0].body);
        expect(body.attachments).toEqual(A);
        expect(Buffer.from(body.attachments[0].content, 'base64').equals(PDF)).toBe(true);
        expect(calls[0].headers['X-Qcli-Signature']).toBe(`sha256=${createHmac('sha256', 's3cret').update(calls[0].body).digest('hex')}`);
        // Changing an attachment changes the signature
        const tampered = calls[0].body.replace(A[1].content, Buffer.from('zzzz').toString('base64'));
        expect(`sha256=${createHmac('sha256', 's3cret').update(tampered).digest('hex')}`).not.toBe(calls[0].headers['X-Qcli-Signature']);
    });

    it('without attachments the body has no attachments key', async () => {
        const calls: string[] = [];
        const fetchFn = (async (_u: string, init: { body: string }) => {
            calls.push(init.body);
            return new Response('', { status: 200 });
        }) as unknown as typeof fetch;
        const p = webhookProviderType.create('hook', { url: 'https://hooks.example/in' }, deps(fetchFn));
        await p.send({ ...msgWith([]), attachments: undefined, channel: 'chat', to: ['r'] });
        expect(Object.keys(JSON.parse(calls[0]))).not.toContain('attachments');
    });
});

describe('resend provider with attachments', () => {
    it('sends attachments: [{ filename, content (base64), content_type }]', async () => {
        const calls: Array<{ body: string }> = [];
        const fetchFn = (async (_u: string, init: { body: string }) => {
            calls.push({ body: init.body });
            return new Response(JSON.stringify({ id: 're_1' }), { status: 200 });
        }) as unknown as typeof fetch;
        const p = resendProviderType.create('r', { apiKey: 'key', from: 'Qodalis <a@b.co>' }, deps(fetchFn));
        await p.send(msgWith(A));
        expect(JSON.parse(calls[0].body).attachments).toEqual([
            { filename: 'report.pdf', content: A[0].content, content_type: 'application/pdf' },
            { filename: 'data.csv', content: A[1].content, content_type: 'text/csv' },
        ]);
    });
});

describe('telegram provider with attachments', () => {
    it('sends the text, then one sendDocument (multipart) per attachment, to each chat', async () => {
        const calls: Array<{ url: string; body: unknown }> = [];
        const fetchFn = (async (url: string, init: { body: unknown }) => {
            calls.push({ url: String(url), body: init.body });
            return new Response(JSON.stringify({ ok: true, result: { message_id: calls.length } }), { status: 200 });
        }) as unknown as typeof fetch;
        const p = telegramProviderType.create('tg', { botToken: '123:SECRET' }, deps(fetchFn));
        await p.send(msgWith(A, { channel: 'chat', to: ['100'] , subject: undefined }));
        expect(calls.map((c) => c.url.split('/').pop())).toEqual(['sendMessage', 'sendDocument', 'sendDocument']);
        const form = calls[1].body as FormData;
        expect(form).toBeInstanceOf(FormData);
        expect(form.get('chat_id')).toBe('100');
        const file = form.get('document') as File;
        expect(file.name).toBe('report.pdf');
        expect(file.type).toBe('application/pdf');
        expect(Buffer.from(await file.arrayBuffer()).equals(PDF)).toBe(true);
        expect(((calls[2].body as FormData).get('document') as File).name).toBe('data.csv');
    });

    it('a failed document is handled like the text: a blocked chat is permanent and suppressed, a 429 is temporary', async () => {
        const mk = (documentAnswer: { status: number; body: object }) => {
            const fetchFn = (async (url: string) => {
                if (String(url).endsWith('sendMessage')) return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
                return new Response(JSON.stringify(documentAnswer.body), { status: documentAnswer.status });
            }) as unknown as typeof fetch;
            return telegramProviderType.create('tg', { botToken: '123:SECRET' }, deps(fetchFn));
        };
        const blocked = await mk({ status: 403, body: { ok: false, description: 'Forbidden: bot was blocked by the user' } }).send(msgWith(A, { channel: 'chat', to: ['100'] })).catch((e) => e);
        expect(blocked).toBeInstanceOf(ProviderError);
        expect(blocked).toMatchObject({ permanent: true, invalidAddresses: ['100'] });
        const limited = await mk({ status: 429, body: { ok: false, description: 'Too Many Requests', parameters: { retry_after: 7 } } }).send(msgWith(A, { channel: 'chat', to: ['100'] })).catch((e) => e);
        expect(limited).toMatchObject({ permanent: false, retryAfterSeconds: 7 });
    });
});

describe('smtp provider with attachments', () => {
    it('the attachments reach the mail as MIME parts with their name, type and exact bytes', async () => {
        const received: string[] = [];
        const server = new SMTPServer({
            authOptional: true,
            disabledCommands: ['STARTTLS'],
            onData(stream, _s, cb) {
                const chunks: Buffer[] = [];
                stream.on('data', (c) => chunks.push(c));
                stream.on('end', () => {
                    received.push(Buffer.concat(chunks).toString('utf8'));
                    cb();
                });
            },
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        smtpServers.push(server);
        const port = (server.server.address() as AddressInfo).port;
        const p = smtpProviderType.create('smtp', { host: '127.0.0.1', port, from: 'Qodalis <noreply@example.com>', security: 'none', rejectUnauthorized: false }, deps(fetch));
        await p.send(msgWith(A));
        const mime = received[0];
        expect(mime).toMatch(/Content-Type: multipart\/mixed/);
        expect(mime).toMatch(/Content-Type: application\/pdf; name=report\.pdf/);
        expect(mime).toMatch(/filename=report\.pdf/);
        expect(mime).toMatch(/Content-Type: text\/csv; name=data\.csv/);
        // The base64 of the file is in the body (wrapped at 76 columns by MIME), so compare without line breaks
        const body = mime.replace(/\r?\n/g, '');
        expect(body).toContain(A[0].content);
        expect(body).toContain(A[1].content);
    });
});
