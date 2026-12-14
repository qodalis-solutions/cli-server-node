/** Sending, delivery (retries, failover, permanent errors), idempotency, sendAt, suppression, rate limit, masking, cancel/retry, stats. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { BACKOFF_SECONDS, ProviderError, type MessagingService } from '../../plugins/messaging/index';
import { ADMIN, PUBLIC, STORES, FakeProvider, startMessaging, type Harness } from './messaging/messaging-test-helpers';

const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});

async function start(kind: (typeof STORES)[number], providers: Array<[FakeProvider, number?]> = [[new FakeProvider('p1')]], configure?: Parameters<typeof startMessaging>[1]) {
    const h = await startMessaging(kind, {
        ...configure,
        configure: (b, ctx) => {
            for (const [p, priority] of providers) b.addProvider(p, priority);
            configure?.configure?.(b, ctx);
        },
    });
    harnesses.push(h);
    const service = h.plugin.service as MessagingService;
    const send = (body: object) => request(h.cli.app).post(`${ADMIN}/send`).send(body);
    const get = async (id: string) => (await request(h.cli.app).get(`${ADMIN}/messages/${id}`)).body;
    return { h, service, send, get };
}

const mail = (extra: object = {}) => ({ channel: 'email', to: ['ana@example.com'], subject: 'Hi', text: 'Hello', ...extra });

describe.each(STORES)('delivery (%s)', (kind) => {
    it('send → queued → sent through the worker; the timeline and the audit keep the story; the status event is published', async () => {
        const p = new FakeProvider('p1');
        const { h, service, send, get } = await start(kind, [[p]]);
        const res = await send(mail());
        expect([res.status, res.body.status]).toEqual([202, 'queued']);
        expect(await service.tick()).toBe(1);
        const m = await get(res.body.id);
        expect(m).toMatchObject({ status: 'sent', provider: 'p1', providerMessageId: 'ok-1', attempts: 1, to: ['ana@example.com'], subject: 'Hi', text: 'Hello' });
        expect(m.events.map((e: any) => e.status)).toEqual(['queued', 'sent']);
        expect(p.sent[0]).toMatchObject({ id: res.body.id, channel: 'email', to: ['ana@example.com'], subject: 'Hi', category: 'transactional' });
        // only an id in the audit entry of the send
        expect(h.audit.find((a) => a.event === 'messaging.send')).toMatchObject({ target: `messaging:message/${res.body.id}`, properties: { id: res.body.id } });
        expect(JSON.stringify(h.audit)).not.toContain('ana@example.com');
        expect(h.events.map((e) => [e.type, e.data.status, e.audience])).toEqual([
            ['messaging:status', 'queued', { permission: 'messaging:read' }],
            ['messaging:status', 'sent', { permission: 'messaging:read' }],
        ]);
        expect(await service.tick()).toBe(0);
    });

    it('a provider that says delivered makes it delivered at once', async () => {
        const { service, send, get } = await start(kind, [[new FakeProvider('p1', ['email'], [{ providerMessageId: 'd', status: 'delivered' }])]]);
        const { body } = await send(mail());
        await service.tick();
        expect((await get(body.id)).status).toBe('delivered');
    });

    it('validates the message', async () => {
        const { send } = await start(kind);
        const field = async (body: object) => (await send(body)).body.field;
        expect(await field({ ...mail(), channel: 'fax' })).toBe('channel');
        expect(await field({ channel: 'email', subject: 's', text: 't' })).toBe('to');
        expect(await field({ ...mail(), to: ['not-an-email'] })).toBe('to');
        expect(await field({ ...mail(), subject: undefined })).toBe('subject');
        expect(await field({ channel: 'email', to: ['a@b.co'], subject: 's' })).toBe('text');
        expect(await field({ ...mail(), category: 'spam' })).toBe('category');
        expect(await field({ ...mail(), priority: 'urgent' })).toBe('priority');
        expect(await field({ ...mail(), sendAt: 'tomorrow-ish' })).toBe('sendAt');
        expect(await field({ ...mail(), tags: ['x'.repeat(65)] })).toBe('tags');
        expect(await field({ ...mail(), template: 'nope' })).toBe('template');
        expect(await field({ ...mail(), to: Array.from({ length: 51 }, (_, i) => `a${i}@b.co`) })).toBe('to');
        expect((await send(mail({ to: ['Ana@Example.COM'] }))).status).toBe(202);
    });

    it('temporary errors retry with the backoff (fake clock), then succeed; the attempts are on the timeline', async () => {
        const temp = new ProviderError('timeout', false);
        const p = new FakeProvider('p1', ['email'], [temp, temp, { providerMessageId: 'ok', status: 'sent' }]);
        const { h, service, send, get } = await start(kind, [[p]]);
        const { body } = await send(mail());
        await service.tick();
        let m = await get(body.id);
        expect([m.status, m.attempts, m.nextAttemptAt]).toEqual(['queued', 1, new Date(h.clock.now.getTime() + 30_000).toISOString()]);
        // not due yet
        h.advance(29);
        expect(await service.tick()).toBe(0);
        h.advance(1);
        await service.tick();
        m = await get(body.id);
        expect([m.status, m.attempts, m.nextAttemptAt]).toEqual(['queued', 2, new Date(h.clock.now.getTime() + 120_000).toISOString()]);
        h.advance(120);
        await service.tick();
        m = await get(body.id);
        expect([m.status, m.attempts, m.error]).toEqual(['sent', 3, null]);
        expect(m.events.map((e: any) => e.status)).toEqual(['queued', 'queued', 'queued', 'sent']);
        expect(m.events[1].detail).toContain('retry 1 in 30 s');
    });

    it('five retries per provider (30 s, 2 m, 10 m, 30 m, 2 h), then the next provider from the start, then failed', async () => {
        const temp = new ProviderError('down', false);
        const p1 = new FakeProvider('p1', ['email'], [temp]);
        const p2 = new FakeProvider('p2', ['email'], [temp]);
        const { h, service, send, get } = await start(kind, [[p1, 1], [p2, 2]]);
        const { body } = await send(mail());
        const delays: number[] = [];
        for (let i = 0; i < 20; i++) {
            const before = h.clock.now.getTime();
            await service.tick();
            const m = await get(body.id);
            if (m.status === 'failed') break;
            delays.push((new Date(m.nextAttemptAt).getTime() - before) / 1000);
            h.clock.now = new Date(m.nextAttemptAt);
        }
        // p1: first try + 5 retries, p2: the same; the switch is immediate (p2's first try is in the same pass as p1's last)
        expect(delays).toEqual([...BACKOFF_SECONDS, ...BACKOFF_SECONDS]);
        expect(p1.sent).toHaveLength(6);
        expect(p2.sent).toHaveLength(6);
        const m = await get(body.id);
        expect([m.status, m.attempts, m.provider]).toEqual(['failed', 12, 'p2']);
        expect(m.error).toBe('down');
        expect(m.events.some((e: any) => /failing over/.test(e.detail ?? ''))).toBe(true);
    });

    it('failover: the second provider delivers when the first keeps failing; Retry-After overrides the backoff', async () => {
        const p1 = new FakeProvider('p1', ['email'], [new ProviderError('slow down', false, 'http_429', 7)]);
        const p2 = new FakeProvider('p2', ['email']);
        const { h, service, send, get } = await start(kind, [[p1, 1], [p2, 2]]);
        const { body } = await send(mail());
        await service.tick();
        expect(new Date((await get(body.id)).nextAttemptAt).getTime() - h.clock.now.getTime()).toBe(7000);
        for (let i = 0; i < 12; i++) {
            const m = await get(body.id);
            if (m.status === 'sent') break;
            h.clock.now = new Date(m.nextAttemptAt);
            await service.tick();
        }
        expect(await get(body.id)).toMatchObject({ status: 'sent', provider: 'p2' });
        expect(p2.sent).toHaveLength(1);
    });

    it('a permanent error fails the message at once without trying another provider; an invalid address is suppressed', async () => {
        const p1 = new FakeProvider('p1', ['email'], [new ProviderError('mailbox does not exist', true, 'smtp_550', undefined, ['ana@example.com'])]);
        const p2 = new FakeProvider('p2');
        const { h, service, send, get } = await start(kind, [[p1, 1], [p2, 2]]);
        const { body } = await send(mail());
        await service.tick();
        expect(await get(body.id)).toMatchObject({ status: 'failed', error: 'mailbox does not exist', attempts: 1 });
        expect(p2.sent).toHaveLength(0);
        // the address is suppressed with the reason invalid
        const again = await send(mail());
        expect(again.body.status).toBe('suppressed');
        const sup = (await request(h.cli.app).get(`${ADMIN}/suppressions`)).body.items;
        expect(sup).toMatchObject([{ channel: 'email', address: 'ana@example.com', reason: 'invalid' }]);
    });
});

describe.each(STORES)('scheduling, idempotency, suppression and limits (%s)', (kind) => {
    it('sendAt holds the message until its time; a past time sends now', async () => {
        const p = new FakeProvider('p1');
        const { h, service, send, get } = await start(kind, [[p]]);
        const at = new Date(h.clock.now.getTime() + 3_600_000).toISOString();
        const { body } = await send(mail({ sendAt: at }));
        expect(await service.tick()).toBe(0);
        h.advance(3599);
        expect(await service.tick()).toBe(0);
        h.advance(1);
        expect(await service.tick()).toBe(1);
        expect((await get(body.id)).status).toBe('sent');
        const past = await send(mail({ sendAt: new Date(h.clock.now.getTime() - 86_400_000).toISOString() }));
        await service.tick();
        expect((await get(past.body.id)).status).toBe('sent');
    });

    it('the same idempotency key within 24 hours returns the first message; after 24 hours a new one', async () => {
        const p = new FakeProvider('p1');
        const { h, service, send } = await start(kind, [[p]]);
        const first = await send(mail({ idempotencyKey: 'order-1' }));
        const second = await send(mail({ idempotencyKey: 'order-1', subject: 'other' }));
        expect(second.body).toEqual(first.body);
        await service.tick();
        const third = await send(mail({ idempotencyKey: 'order-1' }));
        expect(third.body).toEqual({ id: first.body.id, status: 'sent', ids: [first.body.id] });
        expect(p.sent).toHaveLength(1);
        h.advance(24 * 3600 + 1);
        const fourth = await send(mail({ idempotencyKey: 'order-1' }));
        expect(fourth.body.id).not.toBe(first.body.id);
    });

    it('suppression: a suppressed address gets nothing (final status at once); the others are still sent; unsubscribe applies to marketing only', async () => {
        const p = new FakeProvider('p1');
        const { service, send, get } = await start(kind, [[p]]);
        await service.addSuppression({ ...({} as never), signedIn: false, can: () => true }, { channel: 'email', address: 'Bad@Example.com', reason: 'bounce' });
        await service.addSuppression({ signedIn: false, can: () => true }, { channel: 'email', address: 'unsub@example.com', reason: 'unsubscribe' });
        const refused = await send(mail({ to: ['bad@example.com'] }));
        expect(refused.body.status).toBe('suppressed');
        expect(await service.tick()).toBe(0);
        const partial = await send(mail({ to: ['bad@example.com', 'good@example.com'] }));
        expect(partial.body.status).toBe('queued');
        await service.tick();
        expect(p.sent[0].to).toEqual(['good@example.com']);
        expect((await get(partial.body.id)).events[0].detail).toContain('suppressed (bounce)');
        // an unsubscribed address still gets transactional mail, not marketing
        expect((await send(mail({ to: ['unsub@example.com'] }))).body.status).toBe('queued');
        expect((await send(mail({ to: ['unsub@example.com'], category: 'marketing' }))).body.status).toBe('suppressed');
    });

    it('rate limit per recipient and channel: 20 an hour by default; high-priority transactional is exempt; the window slides', async () => {
        const { h, send } = await start(kind, [[new FakeProvider('p1')]], { configure: (b) => b.perRecipientPerHour(3) });
        for (let i = 0; i < 3; i++) expect((await send(mail())).body.status).toBe('queued');
        const limited = await send(mail());
        expect(limited.body.status).toBe('rate_limited');
        // a limited message does not count, another recipient and channel are separate
        expect((await send(mail({ to: ['other@example.com'] }))).body.status).toBe('queued');
        expect((await send(mail({ priority: 'high' }))).body.status).toBe('queued');
        expect((await send(mail({ priority: 'high', category: 'marketing' }))).body.status).toBe('rate_limited');
        h.advance(3601);
        expect((await send(mail())).body.status).toBe('queued');
    });

    it('cancel a queued message; retry a failed one; other states are refused (409)', async () => {
        const p = new FakeProvider('p1', ['email'], [new ProviderError('no', true), { providerMessageId: 'ok', status: 'sent' }]);
        const { service, send, get } = await start(kind, [[p]]);
        const queued = await send(mail({ sendAt: '2030-01-01T00:00:00Z' }));
        const cancel = await request(harnesses[0].cli.app).post(`${ADMIN}/messages/${queued.body.id}/cancel`);
        expect(cancel.body).toMatchObject({ id: queued.body.id, status: 'cancelled' });
        expect((await get(queued.body.id)).events.map((e: any) => e.status)).toEqual(['queued', 'cancelled']);
        expect((await request(harnesses[0].cli.app).post(`${ADMIN}/messages/${queued.body.id}/cancel`)).status).toBe(409);
        expect((await request(harnesses[0].cli.app).post(`${ADMIN}/messages/${queued.body.id}/retry`)).status).toBe(409);
        const failing = await send(mail());
        await service.tick();
        expect((await get(failing.body.id)).status).toBe('failed');
        expect((await request(harnesses[0].cli.app).post(`${ADMIN}/messages/${failing.body.id}/retry`)).body.status).toBe('queued');
        await service.tick();
        expect((await get(failing.body.id)).status).toBe('sent');
        expect((await request(harnesses[0].cli.app).post(`${ADMIN}/messages/nope/retry`)).status).toBe(404);
    });

    it('the log: filters, paging, newest first; stats by status and provider', async () => {
        const p = new FakeProvider('p1');
        const { h, service, send } = await start(kind, [[p]]);
        const a = await send(mail({ to: ['a@example.com'], tags: ['x'], template: undefined }));
        h.advance(1);
        const b = await send({ channel: 'email', to: ['b@example.com'], subject: 'S', text: 'T', tags: ['y'] });
        h.advance(1);
        await service.tick();
        await send(mail({ to: ['c@example.com'], sendAt: '2031-01-01T00:00:00Z' }));
        const log = async (q: string) => (await request(h.cli.app).get(`${ADMIN}/messages?${q}`)).body;
        expect((await log('')).items.map((m: any) => m.to[0])).toEqual(['c@example.com', 'b@example.com', 'a@example.com']);
        expect((await log('status=sent')).total).toBe(2);
        expect((await log('status=queued')).items.map((m: any) => m.to[0])).toEqual(['c@example.com']);
        expect((await log('to=A@example')).items.map((m: any) => m.id)).toEqual([a.body.id]);
        expect((await log('to=example.com')).total).toBe(3);
        expect((await log('to=100%25')).total).toBe(0);
        expect((await log('tag=y')).items.map((m: any) => m.id)).toEqual([b.body.id]);
        expect((await log('size=1&page=2')).items.map((m: any) => m.to[0])).toEqual(['b@example.com']);
        expect((await log('since=' + encodeURIComponent(new Date(h.clock.now.getTime() - 1500).toISOString()))).total).toBe(2);
        expect((await request(h.cli.app).get(`${ADMIN}/messages?status=weird`)).body.field).toBe('status');
        const stats = (await request(h.cli.app).get(`${ADMIN}/stats`)).body;
        expect(stats.byStatus).toEqual({ queued: 1, sent: 2 });
        expect(stats.byProvider).toEqual([{ provider: 'p1', sent: 2, delivered: 0, failed: 0, bounced: 0 }]);
    });

    it('a message with no provider for its channel fails with a clear error; a forced provider is the only one used', async () => {
        const p1 = new FakeProvider('p1');
        const p2 = new FakeProvider('p2');
        const { service, send, get } = await start(kind, [[p1, 1], [p2, 2]]);
        const push = await send({ channel: 'push', to: ['token'], subject: 'S', text: 'T' });
        await service.tick();
        expect(await get(push.body.id)).toMatchObject({ status: 'failed', error: 'no provider for the push channel' });
        const forced = await send(mail({ provider: 'p2' }));
        await service.tick();
        expect(await get(forced.body.id)).toMatchObject({ status: 'sent', provider: 'p2' });
        expect(p1.sent).toHaveLength(0);
        const missing = await send(mail({ provider: 'ghost' }));
        await service.tick();
        expect((await get(missing.body.id)).error).toContain('named ghost');
    });

    it('a recipient resolver gives the addresses of a user; without one it is a 400', async () => {
        const p = new FakeProvider('p1');
        const { service, send } = await start(kind, [[p]], { configure: (b) => b.setRecipientResolver((userId, channel) => (userId === 'u1' ? [`u1-${channel}@example.com`] : [])) });
        const ok = await send({ channel: 'email', userId: 'u1', subject: 'S', text: 'T' });
        expect(ok.status).toBe(202);
        await service.tick();
        expect(p.sent[0].to).toEqual(['u1-email@example.com']);
        expect((await send({ channel: 'email', userId: 'nobody', subject: 'S', text: 'T' })).body.field).toBe('to');
    });

    it('the daily cleanup deletes finished messages older than the retention; queued ones stay; stuck sending messages are requeued', async () => {
        const p = new FakeProvider('p1');
        const { h, service, send, get } = await start(kind, [[p]], { configure: (b) => b.retentionDays(10) });
        const old = await send(mail());
        await service.tick();
        const queued = await send(mail({ sendAt: '2031-01-01T00:00:00Z' }));
        h.advance(9 * 86400);
        expect(await service.cleanup()).toBe(0);
        h.advance(2 * 86400);
        expect(await service.cleanup()).toBe(1);
        expect((await request(h.cli.app).get(`${ADMIN}/messages/${old.body.id}`)).status).toBe(404);
        expect((await get(queued.body.id)).status).toBe('queued');
        // a crash between the claim and the answer
        const stuck = await send(mail());
        await service.store.claim(stuck.body.id, h.clock.now.toISOString(), { token: 'TOK', leaseUntil: new Date(h.clock.now.getTime() + 300_000).toISOString() });
        expect(await service.store.requeueStuck(h.clock.now.toISOString())).toBe(0);
        h.advance(301);
        expect(await service.store.requeueStuck(h.clock.now.toISOString())).toBe(1);
        expect((await get(stuck.body.id)).status).toBe('queued');
        void PUBLIC;
    });
});
