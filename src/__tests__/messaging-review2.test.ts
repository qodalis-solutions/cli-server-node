/** Messaging decisions 30-41: leases, secrets, idempotency, SMTP refusals, parallel delivery, drain, conditional writes, shapes. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { createHmac } from 'crypto';
import { ProviderError, type OutboundMessage, type ProviderSendResult } from '../../plugins/messaging/index';
import { fcmProviderType } from '../../plugins/messaging-fcm/index';
import { resendProviderType } from '../../plugins/messaging-resend/index';
import { smtpProviderType } from '../../plugins/messaging-smtp/index';
import { toProviderError } from '../../plugins/messaging-smtp/provider';
import { ADMIN, PUBLIC, STORES, FakeProvider, startMessaging, type Harness } from './messaging/messaging-test-helpers';

const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});
const mail = (extra: object = {}) => ({ channel: 'email', to: ['a@example.com'], subject: 'S', text: 'T', ...extra });
const gate = () => {
    let release!: () => void;
    const promise = new Promise<void>((r) => (release = r));
    return { promise, release };
};

describe.each(STORES)('lease and parallel delivery (%s)', (kind) => {
    it('a send that outlives its lease is discarded: the message was requeued and the late result writes nothing', async () => {
        const hold = gate();
        let calls = 0;
        const slow = {
            id: 'slow',
            type: 'fake',
            channels: ['email'] as const,
            async send(): Promise<ProviderSendResult> {
                calls++;
                if (calls === 1) await hold.promise;
                return { providerMessageId: `m${calls}`, status: 'sent' };
            },
        };
        const h = await startMessaging(kind, { configure: (b) => b.addProvider(slow as never).sendTimeouts({ leaseMs: 60_000, sendDeadlineMs: 600_000 }) });
        harnesses.push(h);
        const { id } = (await request(h.cli.app).post(`${ADMIN}/send`).send(mail())).body;
        const first = h.plugin.service.tick();
        for (let i = 0; i < 200 && calls < 1; i++) await new Promise((r) => setTimeout(r, 25)); // the send is under way
        h.advance(120); // the lease (60 s) ended while the send is still alive
        await h.plugin.service.tick(); // requeues it (and does not deliver: the first tick is still running)
        expect((await h.plugin.store.getMessage(id))!.status).toBe('queued');
        hold.release();
        await first;
        // the first send's result was discarded; the requeued message was delivered again (second call), and that result stands
        const m = (await h.plugin.store.getMessage(id))!;
        expect([calls, m.status, m.providerMessageId]).toEqual([2, 'sent', 'm2']);
    });

    it('a send past the overall deadline is a temporary error (retried), whatever step it was in', async () => {
        const stuck = { id: 'stuck', type: 'fake', channels: ['email'] as const, send: () => new Promise<ProviderSendResult>(() => undefined) };
        const h = await startMessaging(kind, { configure: (b) => b.addProvider(stuck as never).sendTimeouts({ sendDeadlineMs: 40 }) });
        harnesses.push(h);
        const { id } = (await request(h.cli.app).post(`${ADMIN}/send`).send(mail())).body;
        await h.plugin.service.tick();
        const m = (await h.plugin.store.getMessage(id))!;
        expect([m.status, m.error]).toEqual(['queued', expect.stringContaining('did not finish')]);
    });

    it('delivers up to 4 at a time; shutdown stops claiming and waits for the sends in flight', async () => {
        const hold = gate();
        let running = 0;
        let peak = 0;
        const slow = {
            id: 'p',
            type: 'fake',
            channels: ['email'] as const,
            async send(): Promise<ProviderSendResult> {
                running++;
                peak = Math.max(peak, running);
                await hold.promise;
                running--;
                return { providerMessageId: 'x', status: 'sent' };
            },
        };
        const h = await startMessaging(kind, { configure: (b) => b.addProvider(slow as never).concurrency(4) });
        harnesses.push(h);
        const ids = [] as string[];
        for (let i = 0; i < 9; i++) ids.push((await request(h.cli.app).post(`${ADMIN}/send`).send(mail({ to: [`u${i}@example.com`] }))).body.id);
        const tick = h.plugin.service.tick();
        for (let i = 0; i < 200 && running < 4; i++) await new Promise((r) => setTimeout(r, 25));
        expect(peak).toBe(4);
        const draining = h.plugin.dispose();
        let drained = false;
        void draining.then(() => (drained = true));
        await new Promise((r) => setTimeout(r, 30));
        expect(drained).toBe(false); // waiting for the four in flight
        hold.release();
        await draining;
        await tick;
        const statuses = await Promise.all(ids.map(async (id) => (await h.plugin.store.getMessage(id))!.status));
        // the four in flight finished; the others were not claimed after shutdown began
        expect(statuses.filter((s) => s === 'sent').length).toBeGreaterThanOrEqual(4);
        expect(statuses.filter((s) => s === 'sent').length).toBeLessThan(9);
        expect(statuses.filter((s) => s === 'sending')).toEqual([]);
    });

    it('a webhook, cancel or retry only writes while the status is what it read: a message claimed meanwhile is untouched', async () => {
        const h = await startMessaging(kind, { configure: (b) => b.addProvider(new FakeProvider('p')) });
        harnesses.push(h);
        const { id } = (await request(h.cli.app).post(`${ADMIN}/send`).send(mail())).body;
        const store = h.plugin.store;
        const m = (await store.getMessage(id))!;
        // a worker claims it between the cancel's read and write
        await store.claim(id, h.clock.now.toISOString(), { token: 'TOK', leaseUntil: '2099-01-01T00:00:00Z' });
        expect(await store.updateMessage({ ...m, status: 'cancelled' }, undefined, { onlyFrom: ['queued'] })).toBe(false);
        expect((await store.getMessage(id))!.status).toBe('sending');
        // a write by a holder of another claim is refused, the right one is accepted
        expect(await store.updateMessage({ ...m, status: 'sent', claimToken: null, leaseUntil: null }, undefined, { claimToken: 'OTHER' })).toBe(false);
        expect(await store.updateMessage({ ...m, status: 'sent', claimToken: null, leaseUntil: null }, undefined, { claimToken: 'TOK' })).toBe(true);
    });
});

describe.each(STORES)('secrets and idempotency (%s)', (kind) => {
    it('an undecryptable stored secret never fails the list: the provider shows an error and is not used until it is entered again; enc1: values are refused', async () => {
        const h = await startMessaging(kind, { configure: (b) => b.registerProviderType(resendProviderType) });
        harnesses.push(h);
        const api = (method: 'get' | 'post' | 'put', path: string, body?: object) => request(h.cli.app)[method](`${ADMIN}${path}`).send(body);
        expect((await api('post', '/providers', { id: 'r', type: 'resend', settings: { apiKey: 're_key_123456', from: 'a@example.com' } })).status).toBe(201);
        const [record] = await h.plugin.store.listProviders();
        // the stored secret was made with another server secret: it cannot be opened
        await h.plugin.store.saveProvider({ ...record, settings: { ...record.settings, apiKey: 'enc1:AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA==.AAAA' } });
        await h.plugin.service.start();
        const list = await api('get', '/providers');
        expect(list.status).toBe(200);
        expect(list.body.items[0]).toMatchObject({ id: 'r', error: 'secret cannot be decrypted; enter it again' });
        const { id } = (await api('post', '/send', mail({ provider: 'r' }))).body;
        await h.plugin.service.tick();
        expect((await api('get', `/messages/${id}`)).body.status).toBe('failed'); // not used: no provider
        expect((await api('put', '/providers/r', { settings: { apiKey: 'enc1:AAAA.BBBB.CCCC' } })).status).toBe(400);
        const fixed = await api('put', '/providers/r', { settings: { apiKey: 're_new_key_123456' } });
        expect(fixed.status).toBe(200);
        expect(fixed.body.error).toBeUndefined();
    });

    it('idempotency keys are case-sensitive, refuse #, and concurrent duplicates all get the first message', async () => {
        const h = await startMessaging(kind, { configure: (b) => b.addProvider(new FakeProvider('p')) });
        harnesses.push(h);
        const post = (key: string) => request(h.cli.app).post(`${ADMIN}/send`).send(mail({ idempotencyKey: key }));
        expect((await post('has#hash')).body.field).toBe('idempotencyKey');
        const lower = (await post('abc')).body.id;
        const upper = (await post('ABC')).body.id;
        expect(upper).not.toBe(lower);
        const same = await Promise.all(Array.from({ length: 6 }, () => post('race')));
        expect(new Set(same.map((r) => r.body.id)).size).toBe(1);
        expect(same.every((r) => r.status === 202)).toBe(true);
        const all = (await request(h.cli.app).get(`${ADMIN}/messages?size=100`)).body.items;
        expect(all.filter((m: any) => m.idempotencyKey === 'race')).toHaveLength(1);
    });

    it('rejectUnauthorized is an endpoint setting: changing it needs the secrets again', async () => {
        const h = await startMessaging(kind, { configure: (b) => b.registerProviderType(smtpProviderType) });
        harnesses.push(h);
        const api = (method: 'post' | 'put', path: string, body: object) => request(h.cli.app)[method](`${ADMIN}${path}`).send(body);
        expect((await api('post', '/providers', { id: 'm', type: 'smtp', settings: { host: '127.0.0.1', from: 'a@example.com', password: 'a-long-password-1' } })).status).toBe(201);
        const res = await api('put', '/providers/m', { settings: { rejectUnauthorized: false } });
        expect([res.status, res.body.field]).toEqual([400, 'password']);
        expect((await api('put', '/providers/m', { settings: { rejectUnauthorized: false, password: 'another-long-password' } })).status).toBe(200);
    });
});

describe('SMTP refusals (decision 33)', () => {
    const rcpt = (code: number, address = 'a@example.com') => Object.assign(new Error('refused'), { rejected: [address], rejectedErrors: [{ responseCode: code }], responseCode: code, command: 'RCPT TO' });
    it('only RCPT 550/551/553 suppress; a refused MAIL FROM is temporary; a DATA-stage 5xx fails without suppression', () => {
        expect(toProviderError(rcpt(550), ['a@example.com']).invalidAddresses).toEqual(['a@example.com']);
        const mailFrom = toProviderError(Object.assign(new Error('sender refused'), { responseCode: 550, command: 'MAIL FROM' }), ['a@example.com']);
        expect([mailFrom.permanent, mailFrom.invalidAddresses ?? []]).toEqual([false, []]);
        const data = toProviderError(Object.assign(new Error('spam'), { responseCode: 554, command: 'DATA' }), ['a@example.com']);
        expect([data.permanent, data.invalidAddresses ?? []]).toEqual([true, []]);
        const data550 = toProviderError(Object.assign(new Error('rejected content'), { responseCode: 550, command: 'DATA' }), ['a@example.com']);
        expect([data550.permanent, data550.invalidAddresses ?? []]).toEqual([true, []]);
        const mixed = Object.assign(new Error('x'), { rejected: ['a@example.com', 'b@example.com'], rejectedErrors: [{ responseCode: 550 }, { responseCode: 450 }], responseCode: 550, command: 'RCPT TO' });
        expect(toProviderError(mixed, ['a@example.com', 'b@example.com']).permanent).toBe(false);
    });
});

describe('FCM 404 handling (decision 37)', () => {
    it('suppresses a token only on UNREGISTERED; another 404 or 403 is a configuration error (temporary)', async () => {
        const { generateKeyPairSync } = await import('crypto');
        const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
        const account = JSON.stringify({ project_id: 'demo', client_email: 'sa@demo.iam.gserviceaccount.com', private_key: privateKey });
        const answer = (status: number, error: object) => async (url: string | URL | Request) => String(url).includes('oauth2') ? new Response(JSON.stringify({ access_token: 't', expires_in: 3600 })) : new Response(JSON.stringify({ error }), { status });
        const send = async (status: number, error: object) => {
            const provider = fcmProviderType.create('f', { serviceAccount: account }, { fetch: answer(status, error) as never, now: () => new Date(), capture: async () => undefined });
            const m: OutboundMessage = { id: 'M', channel: 'push', to: ['tok'], text: 'x', category: 'transactional', tags: [], priority: 'normal' };
            return provider.send(m).then(() => undefined, (e: ProviderError) => e);
        };
        expect(await send(404, { status: 'NOT_FOUND', message: 'unregistered', details: [{ errorCode: 'UNREGISTERED' }] })).toMatchObject({ permanent: true, invalidAddresses: ['tok'] });
        const wrongProject = await send(404, { status: 'NOT_FOUND', message: 'Requested entity was not found.' });
        expect([wrongProject!.permanent, wrongProject!.invalidAddresses ?? []]).toEqual([false, []]);
        const mismatch = await send(403, { status: 'PERMISSION_DENIED', message: 'SenderId mismatch', details: [{ errorCode: 'SENDER_ID_MISMATCH' }] });
        expect([mismatch!.permanent, mismatch!.invalidAddresses ?? []]).toEqual([false, []]);
    });
});

describe.each(STORES)('wire shapes and audit (%s)', (kind) => {
    it('a default template has updatedAt null; a bad unsubscribe token on GET is an HTML 400 page; cancel and retry return the message; test send answers { id }', async () => {
        const h = await startMessaging(kind, {
            configure: (b) => {
                b.addProvider(new FakeProvider('p', ['email'], [new ProviderError('no', true)]));
                b.addTemplate({ key: 'welcome', channel: 'email', subject: 'Hi', text: 'Hello {{ name }}' });
            },
        });
        harnesses.push(h);
        const api = (method: 'get' | 'post' | 'delete', path: string, body?: object) => request(h.cli.app)[method](`${ADMIN}${path}`).send(body);
        const tpl = (await api('get', '/templates/welcome/email/en')).body;
        expect(tpl.updatedAt).toBeNull();
        const bad = await request(h.cli.app).get(`${PUBLIC}/unsubscribe?t=garbage`);
        expect([bad.status, bad.headers['content-type']]).toEqual([400, expect.stringContaining('text/html')]);
        const queued = (await api('post', '/send', mail({ sendAt: '2031-01-01T00:00:00Z' }))).body;
        const cancelled = await api('post', `/messages/${queued.id}/cancel`);
        expect([cancelled.body.id, cancelled.body.status, Array.isArray(cancelled.body.events)]).toEqual([queued.id, 'cancelled', true]);
        const failing = (await api('post', '/send', mail())).body;
        await h.plugin.service.tick();
        const retried = await api('post', `/messages/${failing.id}/retry`);
        expect([retried.body.id, retried.body.status]).toEqual([failing.id, 'queued']);
        const test = await api('post', '/templates/test', { key: 'welcome', channel: 'email', to: 'a@example.com', data: { name: 'Ana' } });
        expect(Object.keys(test.body)).toEqual(['id']);
    });

    it('DELETE /capture is audited; the console provider logs masked addresses', async () => {
        const logs: string[] = [];
        const h = await startMessaging(kind, { configure: (b) => b.setLogger({ info: (m: string) => logs.push(m), warn: () => undefined }) });
        harnesses.push(h);
        h.plugin.service.addBuiltinProvider('console', 'console', 1);
        await request(h.cli.app).post(`${ADMIN}/send`).send(mail({ to: ['jane.doe@example.com'] }));
        await h.plugin.service.tick();
        expect(logs.join('\n')).not.toContain('jane.doe@example.com');
        expect(logs.join('\n')).toContain('j***@example.com');
        expect((await request(h.cli.app).delete(`${ADMIN}/capture`)).status).toBe(204);
        expect(h.audit.map((a) => a.event)).toContain('messaging.capture.clear');
    });
});

describe('Resend webhook replay and typed bodies (decisions 39, 40)', () => {
    it('a replayed svix-id is accepted and ignored; a signed body with wrong field types is a 400', async () => {
        const clock = { now: new Date('2026-12-14T10:00:00Z') };
        const h = await startMessaging('memory', { configure: (b) => b.registerProviderType(resendProviderType).setClock(() => clock.now) });
        harnesses.push(h);
        const key = Buffer.from('signing-key-bytes');
        const secret = `whsec_${key.toString('base64')}`;
        await request(h.cli.app).post(`${ADMIN}/providers`).send({ id: 'resend', type: 'resend', settings: { apiKey: 're_key_123456', from: 'a@example.com', webhookSecret: secret } });
        const post = (body: object, svixId: string) => {
            const text = JSON.stringify(body);
            const ts = String(Math.floor(clock.now.getTime() / 1000));
            const sig = `v1,${createHmac('sha256', key).update(`${svixId}.${ts}.${text}`).digest('base64')}`;
            return request(h.cli.app).post(`${PUBLIC}/webhooks/resend`).set('Content-Type', 'application/json').set('svix-id', svixId).set('svix-timestamp', ts).set('svix-signature', sig).send(text);
        };
        const service = h.plugin.service as unknown as { providers: Map<string, { provider: { parseWebhook(r: unknown): unknown[] } }> };
        const provider = service.providers.get('resend')!.provider;
        const req = (id: string) => {
            const text = JSON.stringify({ type: 'email.delivered', data: { email_id: 'e1', to: ['a@example.com'] } });
            const ts = String(Math.floor(clock.now.getTime() / 1000));
            return { headers: { 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': `v1,${createHmac('sha256', key).update(`${id}.${ts}.${text}`).digest('base64')}` }, body: text };
        };
        expect(provider.parseWebhook(req('msg_a'))).toHaveLength(1);
        expect(provider.parseWebhook(req('msg_a'))).toEqual([]);
        expect(provider.parseWebhook(req('msg_b'))).toHaveLength(1);
        clock.now = new Date(clock.now.getTime() + 11 * 60_000 - 1000);
        // remembered for 10 minutes: after that the id is forgotten (the timestamp tolerance rejects such an old delivery anyway)
        expect((await post({ type: 'email.delivered', data: { email_id: 5 } }, 'msg_c')).status).toBe(400);
        expect((await post({ type: ['x'], data: {} }, 'msg_d')).status).toBe(400);
        expect((await post({ type: 'email.delivered', data: { email_id: 'e', to: 'not-a-list' } }, 'msg_e')).status).toBe(400);
        expect((await post({ type: 'email.delivered', data: { email_id: 'unknown' } }, 'msg_f')).status).toBe(200);
    });
});

describe.each(STORES)('decision 42 (%s)', (kind) => {
    it('Retry-After is capped at 2 h; a failed message has nextAttemptAt null; CR/LF in a subject becomes a space', async () => {
        const p = new FakeProvider('p', ['email'], [new ProviderError('slow down', false, 'rate', 86_400), new ProviderError('no', true)]);
        const h = await startMessaging(kind, { configure: (b) => b.addProvider(p) });
        harnesses.push(h);
        const { id } = (await request(h.cli.app).post(`${ADMIN}/send`).send(mail({ subject: 'Line one\r\nBcc: x@evil.example' }))).body;
        expect((await h.plugin.store.getMessage(id))!.subject).toBe('Line one Bcc: x@evil.example');
        await h.plugin.service.tick();
        const queued = (await h.plugin.store.getMessage(id))!;
        expect(Date.parse(queued.nextAttemptAt!) - h.clock.now.getTime()).toBe(7200 * 1000);
        h.advance(7201);
        await h.plugin.service.tick();
        const failed = (await h.plugin.store.getMessage(id))!;
        expect([failed.status, failed.nextAttemptAt]).toEqual(['failed', null]);
    });

    it('suppression is checked again at delivery: a message queued before the address bounced is not sent', async () => {
        const p = new FakeProvider('p');
        const h = await startMessaging(kind, { configure: (b) => b.addProvider(p) });
        harnesses.push(h);
        const { id } = (await request(h.cli.app).post(`${ADMIN}/send`).send(mail({ to: ['a@example.com', 'b@example.com'], sendAt: '2026-12-14T11:00:00Z' }))).body;
        await request(h.cli.app).post(`${ADMIN}/suppressions`).send({ channel: 'email', address: 'a@example.com', reason: 'manual' });
        h.advance(3700);
        await h.plugin.service.tick();
        expect(p.sent[0].to).toEqual(['b@example.com']);
        const other = (await request(h.cli.app).post(`${ADMIN}/send`).send(mail({ to: ['c@example.com'], sendAt: '2026-12-14T12:00:00Z' }))).body.id;
        await request(h.cli.app).post(`${ADMIN}/suppressions`).send({ channel: 'email', address: 'c@example.com', reason: 'manual' });
        h.advance(3700);
        await h.plugin.service.tick();
        expect((await h.plugin.store.getMessage(other))!.status).toBe('suppressed');
        void id;
    });

    it('an anonymous webhook body over 1 MB is refused while streaming', async () => {
        const h = await startMessaging(kind, { configure: (b) => b.addProvider(new FakeProvider('p')) });
        harnesses.push(h);
        const big = JSON.stringify({ pad: 'x'.repeat(1_100_000) });
        const res = await request(h.cli.app).post(`${PUBLIC}/webhooks/p`).set('Content-Type', 'application/json').send(big);
        expect(res.status).toBe(413);
    });
});

describe('SMTP without STARTTLS (decision 42)', () => {
    it('is a temporary configuration error, not a permanent failure', () => {
        const e = toProviderError(Object.assign(new Error('Server does not support STARTTLS'), { code: 'ESOCKET', responseCode: 530 }), ['a@example.com']);
        expect([e.permanent, e.invalidAddresses ?? []]).toEqual([false, []]);
        const refused = toProviderError(Object.assign(new Error('TLS not available'), { command: 'STARTTLS', responseCode: 454 }), ['a@example.com']);
        expect(refused.permanent).toBe(false);
    });
});

describe.each(STORES)('a freed slot is filled at once (%s)', (kind) => {
    it('with two slots, a message queued while one send is slow is delivered before the slow one finishes', async () => {
        const hold = gate();
        const done: string[] = [];
        const provider = {
            id: 'p',
            type: 'fake',
            channels: ['email'] as const,
            async send(m: OutboundMessage): Promise<ProviderSendResult> {
                if (m.subject === 'slow') await hold.promise;
                done.push(m.subject!);
                return { providerMessageId: m.id, status: 'sent' };
            },
        };
        const h = await startMessaging(kind, { configure: (b) => b.addProvider(provider as never).concurrency(2) });
        harnesses.push(h);
        await request(h.cli.app).post(`${ADMIN}/send`).send(mail({ subject: 'slow', to: ['s@example.com'] }));
        const first = h.plugin.service.tick();
        await new Promise((r) => setTimeout(r, 150));
        // the worker is busy with the slow send; a new message arrives and the worker is woken
        await request(h.cli.app).post(`${ADMIN}/send`).send(mail({ subject: 'fast', to: ['f@example.com'] }));
        void h.plugin.service.tick();
        for (let i = 0; i < 200 && !done.includes('fast'); i++) await new Promise((r) => setTimeout(r, 25));
        expect(done).toEqual(['fast']); // delivered while the slow one is still sending
        hold.release();
        await first;
        expect(done).toEqual(['fast', 'slow']);
    });
});
