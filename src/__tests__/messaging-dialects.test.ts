/** Fields at their longest and values that differ only in case, on every store the tests run on (PostgreSQL and MySQL with MESSAGING_TEST_PG / MESSAGING_TEST_MYSQL). */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { ProviderError } from '../../plugins/messaging/index';
import { ADMIN, STORES, FakeProvider, startMessaging, type Harness } from './messaging/messaging-test-helpers';

const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});

describe.each(STORES)('limits and case on %s', (kind) => {
    it('stores a message with every field at its longest and reads it back whole', async () => {
        const p = new FakeProvider('p'.repeat(64), ['email'], [new ProviderError('e'.repeat(900), false)]);
        const h = await startMessaging(kind, { configure: (b) => b.addProvider(p) });
        harnesses.push(h);
        const body = {
            channel: 'email',
            to: [`${'a'.repeat(64)}@${'d'.repeat(63)}.${'e'.repeat(63)}.${'f'.repeat(60)}.com`.slice(0, 320)],
            subject: 's'.repeat(500),
            text: 't'.repeat(200_000),
            html: `<p>${'h'.repeat(200_000)}</p>`,
            userId: 'u'.repeat(200),
            idempotencyKey: 'k'.repeat(190),
            tags: Array.from({ length: 20 }, (_, i) => `${'x'.repeat(60)}${String(i).padStart(4, '0')}`),
            provider: 'p'.repeat(64),
            data: { big: 'd'.repeat(50_000) },
            language: 'zh-Hant-TW',
        };
        const sent = (await request(h.cli.app).post(`${ADMIN}/send`).send(body)).body;
        expect(sent, JSON.stringify(sent)).toMatchObject({ status: 'queued' });
        await h.plugin.service.tick();
        const m = (await request(h.cli.app).get(`${ADMIN}/messages/${sent.id}`)).body;
        expect([m.subject.length, m.text.length, m.html.length, m.userId.length, m.idempotencyKey.length, m.tags.length, m.provider.length]).toEqual([500, 200_000, 200_007, 200, 190, 20, 64]);
        expect(m.to).toEqual(body.to);
        expect(m.error!.length).toBeLessThanOrEqual(500);
        expect(m.data.big).toHaveLength(50_000);
        // the same idempotency key answers with the first message
        expect((await request(h.cli.app).post(`${ADMIN}/send`).send(body)).body.id).toBe(sent.id);
        // too long is a 400, not a 500
        const field = async (extra: object) => (await request(h.cli.app).post(`${ADMIN}/send`).send({ channel: 'email', to: ['a@example.com'], subject: 's', text: 't', ...extra })).body.field;
        expect(await field({ idempotencyKey: 'k'.repeat(191) })).toBe('idempotencyKey');
        expect(await field({ subject: 's'.repeat(501) })).toBe('subject');
        expect(await field({ language: 'en-' + 'x'.repeat(40) })).toBe('language');
    });

    it('device tokens, chat ids, template keys and provider message ids that differ only in case are different values', async () => {
        const push = new FakeProvider('push', ['push'], [{ providerMessageId: 'Msg', status: 'sent' }]);
        const h = await startMessaging(kind, { configure: (b) => b.addProvider(push) });
        harnesses.push(h);
        const api = (method: 'get' | 'post' | 'put' | 'delete', path: string, b?: object) => request(h.cli.app)[method](`${ADMIN}${path}`).send(b);
        await api('post', '/suppressions', { channel: 'push', address: 'AbCdEf' });
        expect((await api('post', '/suppressions', { channel: 'push', address: 'abcdef' })).status).toBe(201);
        expect((await api('post', '/suppressions', { channel: 'push', address: 'AbCdEf' })).status).toBe(409);
        expect((await api('get', '/suppressions?channel=push')).body.items.map((s: any) => s.address).sort()).toEqual(['AbCdEf', 'abcdef']);
        expect((await api('post', '/send', { channel: 'push', to: ['ABCDEF'], text: 't' })).body.status).toBe('queued');
        expect((await api('post', '/send', { channel: 'push', to: ['abcdef'], text: 't' })).body.status).toBe('suppressed');
        expect((await api('delete', '/suppressions/push/AbCdEf')).status).toBe(204);
        expect((await api('get', '/suppressions?channel=push')).body.items.map((s: any) => s.address)).toEqual(['abcdef']);
        // the email channel lowercases
        await api('post', '/suppressions', { channel: 'email', address: 'MiXeD@Example.com' });
        expect((await api('get', '/suppressions?channel=email')).body.items.map((s: any) => s.address)).toEqual(['mixed@example.com']);
        // template keys
        await api('put', '/templates/Order.Paid/chat/en', { text: 'upper {{ n }}' });
        await api('put', '/templates/order.paid/chat/en', { text: 'lower {{ n }}' });
        expect((await api('get', '/templates')).body.items.map((t: any) => [t.key, t.text])).toEqual([['Order.Paid', 'upper {{ n }}'], ['order.paid', 'lower {{ n }}']]);
        expect((await api('get', '/templates/order.paid/chat/en')).body.text).toBe('lower {{ n }}');
        // provider message ids: the webhook finds the exact one
        await api('post', '/send', { channel: 'push', to: ['tok1'], text: 't' });
        await h.plugin.service.tick();
        const found = await h.plugin.store.findByProviderMessageId('push', 'Msg-1');
        expect(found).toBeTruthy();
        expect(await h.plugin.store.findByProviderMessageId('push', 'msg-1')).toBeUndefined();
    });
});
