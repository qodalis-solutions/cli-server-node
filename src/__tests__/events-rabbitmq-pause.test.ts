/**
 * A pause on RabbitMQ lives in the broker (contract 32): a durable marker queue `<exchange>.paused.<group>` that exists while the group is paused.
 * Runs when QCLI_TEST_RABBITMQ is set, e.g. `docker run --rm -d -p 45672:5672 rabbitmq:4` and QCLI_TEST_RABBITMQ=amqp://guest:guest@localhost:45672.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createCliEvent, type CliEvent, type CliEventGroup } from '@qodalis/cli-server-abstractions';
import { RabbitEventTransport } from '../../plugins/events-rabbitmq/rabbit-event-transport';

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

describe.skipIf(!URL)('a pause lives in the broker (RabbitMQ)', () => {
    const transports: RabbitEventTransport[] = [];
    afterEach(async () => {
        for (const t of transports.splice(0)) await t.stop().catch(() => undefined);
    });
    const exchangeOf = () => `qcli.test.pause.${Math.random().toString(36).slice(2, 10)}`;
    async function copy(id: string, exchange: string, extra: { stateRefreshMs?: number } = {}) {
        const logs: string[] = [];
        const transport = new RabbitEventTransport({ url: URL!, secret: SECRET, exchange, retryDelaysMs: [200, 400, 600, 800], stopWaitMs: 300, ...extra });
        await transport.start({ instanceId: id, deliverBroadcast: async () => undefined, log: { warn: (m) => void logs.push(m), error: (m) => void logs.push(m) }, health: { ok: () => undefined, failing: () => undefined } });
        transports.push(transport);
        return { transport, logs };
    }
    const event = (type: string, n = 0) => createCliEvent(type, { n }, {}, { source: 'test' });
    const group = (name: string, handler: CliEventGroup['handler']): CliEventGroup => ({ name, pattern: 't:*', maxAttempts: 3, source: 'test', handler });
    const stateOf = async (t: RabbitEventTransport, name: string) => (await t.stats()).groups.find((g) => g.group === name)?.state ?? 'running';

    it('two copies read the same state; a copy that restarts is paused from its first moment and never consumes before it has read it', async () => {
        const exchange = exchangeOf();
        const handled: string[] = [];
        const a = await copy('a', exchange);
        const b = await copy('b', exchange);
        await a.transport.addGroup(group('test.work', () => void handled.push('a')));
        await b.transport.addGroup(group('test.work', () => void handled.push('b')));
        expect(await a.transport.setGroupState('test.work', 'paused')).toEqual({ durable: true });
        await until(async () => (await stateOf(b.transport, 'test.work')) === 'paused');
        await a.transport.publish(Array.from({ length: 4 }, (_, i) => event('t:x', i)));
        await sleep(400);
        expect(handled).toEqual([]);
        // b restarts: a new process on the same broker
        await b.transport.stop();
        const b2 = await copy('b2', exchange);
        await b2.transport.addGroup(group('test.work', () => void handled.push('b2')));
        expect(await stateOf(b2.transport, 'test.work')).toBe('paused');
        await sleep(400);
        expect(handled).toEqual([]);
        expect((await b2.transport.stats()).groups[0]).toMatchObject({ state: 'paused', pauseDurable: true, pending: 4 });
        // resume on any copy: every copy delivers again, the messages that waited are handled
        await b2.transport.setGroupState('test.work', 'running');
        await until(() => handled.length === 4);
        await until(async () => (await stateOf(a.transport, 'test.work')) === 'running');
    });

    it('two pauses of different groups at the same moment both hold, on every copy', async () => {
        const exchange = exchangeOf();
        const a = await copy('a', exchange);
        const b = await copy('b', exchange);
        const c = await copy('c', exchange, { stateRefreshMs: 60_000 });
        for (const t of [a, b, c]) {
            await t.transport.addGroup(group('test.one', () => undefined));
            await t.transport.addGroup(group('test.two', () => undefined));
        }
        await Promise.all([a.transport.setGroupState('test.one', 'paused'), b.transport.setGroupState('test.two', 'paused')]);
        for (const t of [a, b, c]) {
            await until(async () => (await stateOf(t.transport, 'test.one')) === 'paused' && (await stateOf(t.transport, 'test.two')) === 'paused');
        }
        await a.transport.setGroupState('test.one', 'running');
        await until(async () => (await stateOf(c.transport, 'test.one')) === 'running');
        expect(await stateOf(c.transport, 'test.two')).toBe('paused');
    });

    it('a copy follows a pause it missed within a refresh (no announcement needed)', async () => {
        const exchange = exchangeOf();
        const a = await copy('a', exchange);
        const b = await copy('b', exchange, { stateRefreshMs: 150 });
        await a.transport.addGroup(group('test.work', () => undefined));
        await b.transport.addGroup(group('test.work', () => undefined));
        // The marker is made by someone else (a copy whose announcement was lost)
        const sneaky = await copy('sneak', exchange);
        (sneaky.transport as unknown as { publish: () => Promise<void> }).publish = async () => undefined;
        await sneaky.transport.setGroupState('test.work', 'paused');
        await until(async () => (await stateOf(b.transport, 'test.work')) === 'paused');
    });

    it('never consumes for a group whose state cannot be read: the events wait, and delivery starts when the state is read', async () => {
        const exchange = exchangeOf();
        const handled: string[] = [];
        const { transport, logs } = await copy('a', exchange, { stateRefreshMs: 3_600_000 });
        const t = transport as unknown as { markerExists: (group: string) => Promise<boolean> };
        const real = t.markerExists.bind(transport);
        t.markerExists = async () => {
            throw new Error('the broker blipped');
        };
        await transport.addGroup(group('test.work', () => void handled.push('x')));
        await transport.publish(Array.from({ length: 3 }, (_, i) => event('t:x', i)));
        await sleep(500);
        expect(handled).toEqual([]);
        expect(logs.join(' ')).toContain('not consumed until it can be read');
        t.markerExists = real;
        await (transport as unknown as { refreshStates: () => Promise<void> }).refreshStates();
        await until(() => handled.length === 3);
    });
});
