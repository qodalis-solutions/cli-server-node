/**
 * Groups as queues on RabbitMQ (contract 28). Runs when QCLI_TEST_RABBITMQ is set, e.g. `docker run --rm -d -p 55672:5672 rabbitmq:4`
 * and QCLI_TEST_RABBITMQ=amqp://guest:guest@localhost:55672. Every test uses an exchange of its own.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createCliEvent, type CliEvent, type CliEventGroup, type CliEventTransportHost } from '@qodalis/cli-server-abstractions';
import { RabbitEventTransport, type RabbitEventTransportOptions } from '../../plugins/events-rabbitmq/rabbit-event-transport';

const URL = process.env.QCLI_TEST_RABBITMQ;
const SECRET = 'a-secret-that-is-at-least-32-characters-long';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(condition: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
    const end = Date.now() + ms;
    while (!(await condition())) {
        if (Date.now() > end) throw new Error('timed out waiting for the condition');
        await sleep(20);
    }
}

describe.skipIf(!URL)('groups as queues on RabbitMQ', () => {
    const transports: RabbitEventTransport[] = [];
    afterEach(async () => {
        for (const t of transports.splice(0)) await t.stop().catch(() => undefined);
    });

    const exchangeOf = () => `qcli.test.queues.${Math.random().toString(36).slice(2, 10)}`;
    async function copy(id: string, exchange: string, extra: Partial<RabbitEventTransportOptions> = {}) {
        const transport = new RabbitEventTransport({ url: URL!, secret: SECRET, exchange, retryDelaysMs: [200, 400, 600, 800], requeueDelayMs: 50, stopWaitMs: 500, ...extra });
        const logs: string[] = [];
        const received: CliEvent[] = [];
        const host: CliEventTransportHost = {
            instanceId: id,
            deliverBroadcast: async (e) => void received.push(e),
            log: { warn: (m) => void logs.push(m), error: (m) => void logs.push(m) },
            health: { ok: () => undefined, failing: () => undefined },
        };
        await transport.start(host);
        transports.push(transport);
        return { transport, logs, received };
    }
    const event = (type: string, n = 0) => createCliEvent(type, { n }, {}, { source: 'test' });
    const group = (name: string, pattern: string, handler: CliEventGroup['handler'], extra: Partial<CliEventGroup> = {}): CliEventGroup => ({ name, pattern, maxAttempts: 5, source: 'test', handler, ...extra });

    it('a rate of 5 per second starts five deliveries at once and the rest at that pace, none lost', async () => {
        const { transport } = await copy('a', exchangeOf());
        const at: number[] = [];
        await transport.addGroup(group('test.rate', 't:*', () => void at.push(Date.now()), { ratePerSecond: 5, parallel: 50 }));
        const start = Date.now();
        await transport.publish(Array.from({ length: 12 }, (_, i) => event('t:job', i)));
        await until(() => at.length === 12);
        // 5 at once, then one every 200 ms: the 12th is about 1.4 s in
        expect(at.slice(0, 5).every((t) => t - start < 600)).toBe(true);
        expect(at[11] - start).toBeGreaterThan(1000);
        expect((await transport.stats()).groups[0]).toMatchObject({ dead: 0 });
    });
});
