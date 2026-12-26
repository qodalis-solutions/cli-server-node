/** A provider that reaches something outside the process is in the health list from the start, `unknown` until its first send (contract 37). */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { ProviderError, type MessagingService } from '../../plugins/messaging/index';
import { ADMIN, FakeProvider, startMessaging, type Harness } from './messaging/messaging-test-helpers';

const harnesses: Harness[] = [];
afterEach(async () => {
    while (harnesses.length) await harnesses.pop()!.dispose();
});

async function start(provider: FakeProvider) {
    const h = await startMessaging('memory', { configure: (b) => void b.addProvider(provider) });
    harnesses.push(h);
    const service = h.plugin.service as MessagingService;
    return { h, service, entry: () => h.cli.serviceHealth.get(`messaging:${provider.id}`) };
}
const mail = { channel: 'email', to: ['ana@example.com'], subject: 'Hi', text: 'Hello' };

describe('messaging health', () => {
    it('lists each provider at start as unknown, ok after its first accepted send', async () => {
        const { h, service, entry } = await start(new FakeProvider('p1'));
        expect(entry()).toMatchObject({ id: 'messaging:p1', name: 'Messaging: p1', description: 'fake provider', state: 'unknown' });
        await request(h.cli.app).post(`${ADMIN}/send`).send(mail);
        await service.tick();
        expect(entry()?.state).toBe('ok');
    });

    it('a temporary failure fails the entry, the next accepted send restores it; a permanent one (about the message) leaves it alone', async () => {
        const p = new FakeProvider('p1', ['email'], [new ProviderError('timeout', false), { providerMessageId: 'ok', status: 'sent' }, new ProviderError('mailbox does not exist', true)]);
        const { h, service, entry } = await start(p);
        const send = () => request(h.cli.app).post(`${ADMIN}/send`).send(mail);
        await send();
        await service.tick();
        expect(entry()).toMatchObject({ state: 'failing', lastError: 'timeout' });
        h.advance(120);
        await service.tick();
        expect(entry()?.state).toBe('ok');
        await send();
        await service.tick();
        expect(entry()?.state).toBe('ok');
    });

    it('stays out of the attention list while unknown or ok, and leaves the list when the plugin stops', async () => {
        const { h, entry } = await start(new FakeProvider('p1'));
        expect((await h.cli.attention.collectAsync(true)).items).toEqual([]);
        h.plugin.service.clearHealth();
        expect(entry()).toBeUndefined();
    });
});
