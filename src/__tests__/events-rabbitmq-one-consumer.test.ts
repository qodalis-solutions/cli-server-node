/**
 * RabbitMQ, one consumer per group (contract 34): the state read, its application, the attach and `setGroupState` of one group run one at a time,
 * and a read that began before this copy's own pause or resume is thrown away. A fake amqplib driver: no broker is needed.
 */
import { describe, expect, it } from 'vitest';
import { RabbitEventTransport } from '../../plugins/events-rabbitmq/rabbit-event-transport';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fakeBroker(initiallyPaused = false) {
    const consumers: Array<{ tag: string; queue: string }> = [];
    const markers = new Set<string>(initiallyPaused ? ['qx.paused.test.work'] : []);
    let tagN = 0;
    /** When set, a passive declare decides its answer at once and then waits for the gate (a read that began earlier and ends later). */
    let gate: Promise<void> | undefined;
    const channel = (): any => {
        const handlers: Record<string, () => void> = {};
        return {
            on(event: string, fn: () => void) { handlers[event] = fn; return this; },
            assertExchange: async () => ({}),
            assertQueue: async (queue: string) => { if (queue.includes('.paused.')) markers.add(queue); return { queue }; },
            bindQueue: async () => ({}),
            prefetch: async () => ({}),
            consume: async (queue: string) => { await sleep(20); const tag = `tag${++tagN}`; consumers.push({ tag, queue }); return { consumerTag: tag }; },
            cancel: async (tag: string) => { const i = consumers.findIndex((c) => c.tag === tag); if (i >= 0) consumers.splice(i, 1); },
            checkQueue: async (queue: string) => {
                const exists = markers.has(queue);
                const wait = gate;
                if (wait) await wait; else await sleep(3);
                if (queue.includes('.paused.') && !exists) { const err: any = new Error('404'); err.code = 404; handlers.close?.(); throw err; }
                return { messageCount: 0 };
            },
            deleteQueue: async (queue: string) => { markers.delete(queue); },
            close: async () => undefined,
            nack() {}, ack() {}, // The broker confirms a publish at once (a publish that is never confirmed makes `setGroupState` wait for the 10 s publish timeout)
            publish: (_exchange: string, _key: string, _body: unknown, _options: unknown, confirm?: (err: Error | null) => void) => { confirm?.(null); return true; }, waitForConfirms: async () => undefined,
        };
    };
    const driver: any = { connect: async () => ({ on() {}, createChannel: async () => channel(), createConfirmChannel: async () => channel(), close: async () => undefined }) };
    return {
        driver,
        markers,
        groupConsumers: () => consumers.filter((c) => c.queue.endsWith('test.work')).length,
        hold: () => { let release!: () => void; gate = new Promise<void>((r) => { release = r; }); return () => { gate = undefined; release(); }; },
    };
}

async function started(initiallyPaused = false) {
    const broker = fakeBroker(initiallyPaused);
    const transport = new RabbitEventTransport({ url: 'amqp://x', secret: 'a-secret-that-is-at-least-32-characters-long', exchange: 'qx', driver: broker.driver, stateRefreshMs: 1_000_000 } as any);
    await transport.start({ instanceId: 'a', deliverBroadcast: async () => undefined, log: { warn: () => {}, error: () => {} }, health: { ok() {}, failing() {} } } as any);
    await transport.addGroup({ name: 'test.work', pattern: 't:*', maxAttempts: 3, source: 'test', handler: async () => {} } as any);
    return { broker, transport, t: transport as any };
}

describe('RabbitMQ: one consumer per group', () => {
    it('two overlapping refreshes leave one consumer and a pause cancels it', async () => {
        const { broker, transport, t } = await started();
        expect(broker.groupConsumers()).toBe(1);
        await transport.setGroupState('test.work', 'paused');
        expect(broker.groupConsumers()).toBe(0);
        broker.markers.delete('qx.paused.test.work');
        await Promise.all([t.refreshStates(), t.applyAnnouncement({ data: { group: 'test.work' } })]);
        expect(broker.groupConsumers()).toBe(1);
        broker.markers.add('qx.paused.test.work');
        await t.refreshStates();
        expect(broker.groupConsumers()).toBe(0);
        await transport.stop();
    });

    it('a refresh that began before this copy\'s pause does not resume it', async () => {
        const { broker, transport, t } = await started();
        const release = broker.hold();
        const refresh = t.refreshStates();
        await sleep(10);
        const pause = transport.setGroupState('test.work', 'paused');
        await sleep(80);
        release();
        await Promise.all([refresh, pause]);
        expect(broker.groupConsumers()).toBe(0);
        await transport.stop();
    });

    it('a refresh that began before this copy\'s resume does not pause it again', async () => {
        const { broker, transport, t } = await started(true);
        expect(broker.groupConsumers()).toBe(0);
        const release = broker.hold();
        const refresh = t.refreshStates();
        await sleep(10);
        const resume = transport.setGroupState('test.work', 'running');
        await sleep(80);
        release();
        await Promise.all([refresh, resume]);
        expect(broker.groupConsumers()).toBe(1);
        await transport.stop();
    });
});
