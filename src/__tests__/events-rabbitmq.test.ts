/**
 * The RabbitMQ events transport (contract sections 6, 3A.5 and 17). The codec tests need no broker; the rest run when QCLI_TEST_RABBITMQ is set,
 * e.g. `docker run --rm -d -p 55672:5672 rabbitmq:4` and QCLI_TEST_RABBITMQ=amqp://guest:guest@localhost:55672. Every test uses an exchange of its own.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createCliEvent, type CliEvent, type CliEventGroup, type CliEventTransportHost } from '@qodalis/cli-server-abstractions';
import { RabbitEventTransport, RETRY_SUFFIXES, type RabbitEventTransportOptions } from '../../plugins/events-rabbitmq/rabbit-event-transport';
import { SIGNATURE_HEADER, bindingKey, decodeEvent, encodeEvent, routingKey, sign, validSignature } from '../../plugins/events-rabbitmq/codec';
import { CliEventBus } from '../services/cli-event-bus';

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

describe('events-rabbitmq codec', () => {
    it('routing and binding keys: `:` becomes `.`, `*` is `#`, `ns:*` is `ns.#`', () => {
        expect(routingKey('job:completed')).toBe('job.completed');
        expect(bindingKey('*')).toBe('#');
        expect(bindingKey('job:*')).toBe('job.#');
        expect(bindingKey('job:completed')).toBe('job.completed');
    });

    it('an event is a CloudEvents 1.0 document with the qcli extensions and comes back whole', () => {
        const event = createCliEvent('demo:ping', { note: 'hi' }, { userId: 'u1' }, { source: 'demo', correlationId: 'c1', causationId: 'p1', hops: 2 });
        const doc = JSON.parse(encodeEvent(event).toString());
        expect(doc).toMatchObject({ specversion: '1.0', id: event.id, type: 'demo:ping', source: 'qcli/demo', datacontenttype: 'application/json', data: { note: 'hi' }, qcliaudience: { userId: 'u1' }, qclicorrelationid: 'c1', qclicausationid: 'p1', qclihops: 2 });
        expect(decodeEvent(encodeEvent(event))).toEqual(event);
        expect(decodeEvent(Buffer.from('not json'))).toBeUndefined();
        expect(decodeEvent(Buffer.from('{"specversion":"0.3"}'))).toBeUndefined();
    });

    it('the signature is the hex HMAC-SHA256 of the body; a changed body, a wrong key or a malformed header fail', () => {
        const body = encodeEvent(createCliEvent('a:b', {}));
        const signature = sign(SECRET, body);
        expect(signature).toMatch(/^[0-9a-f]{64}$/);
        expect(validSignature(SECRET, body, signature)).toBe(true);
        expect(validSignature(SECRET, Buffer.concat([body, Buffer.from(' ')]), signature)).toBe(false);
        expect(validSignature('another-secret-that-is-also-32-characters!!', body, signature)).toBe(false);
        expect(validSignature(SECRET, body, 'zz')).toBe(false);
        expect(validSignature(SECRET, body, undefined)).toBe(false);
    });

    it('decodes strictly (contract section 6): a time, a source of ours and a whole hop count are required', () => {
        const base = { specversion: '1.0', id: 'e1', type: 'a:b', source: 'qcli/test', time: '2026-01-01T00:00:00.000Z', data: {} };
        const decode = (doc: Record<string, unknown>) => decodeEvent(Buffer.from(JSON.stringify(doc)));
        expect(decode(base)).toMatchObject({ id: 'e1', source: 'test', hops: 0 });
        expect(decode({ ...base, time: undefined })).toBeUndefined();
        expect(decode({ ...base, source: 'somebody-else' })).toBeUndefined();
        expect(decode({ ...base, source: 'qcli/' })).toBeUndefined();
        expect(decode({ ...base, qclihops: 1.5 })).toBeUndefined();
        expect(decode({ ...base, qclihops: -1 })).toBeUndefined();
        expect(decode({ ...base, qclihops: '2' })).toBeUndefined();
        expect(decode({ ...base, qclihops: 2 })).toMatchObject({ hops: 2 });
        expect(decode({ ...base, data: [1] })).toBeUndefined();
    });

    it('the transport refuses a short secret, and publish rejects at once while the broker is down', async () => {
        expect(() => new RabbitEventTransport({ url: 'amqp://x', secret: 'short' })).toThrow('at least 32');
        const health: string[] = [];
        const transport = new RabbitEventTransport({ url: 'amqp://guest:guest@127.0.0.1:1', secret: SECRET, reconnectMinMs: 60_000 });
        await transport.start({ instanceId: 'x', deliverBroadcast: async () => undefined, log: { warn: () => undefined, error: () => undefined }, health: { ok: () => health.push('ok'), failing: (m) => health.push(`failing: ${m}`) } });
        await expect(transport.publish([createCliEvent('a:b', {})])).rejects.toThrow('not connected');
        expect(health[0]).toMatch(/^failing: the events broker is not reachable/);
        await transport.stop();
    });
});

describe.skipIf(!URL)('events-rabbitmq transport (QCLI_TEST_RABBITMQ)', () => {
    interface Copy {
        transport: RabbitEventTransport;
        id: string;
        received: CliEvent[];
        logs: string[];
        health: string[];
    }
    const copies: Copy[] = [];
    const queues: string[] = [];
    let exchange = '';

    afterEach(async () => {
        for (const copy of copies.splice(0)) await copy.transport.stop().catch(() => undefined);
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const amqp = require('amqplib') as typeof import('amqplib');
        const connection = await amqp.connect(URL!);
        const channel = await connection.createChannel();
        for (const queue of queues.splice(0)) await channel.deleteQueue(queue).catch(() => undefined);
        await connection.close().catch(() => undefined);
        const again = await amqp.connect(URL!);
        const ch = await again.createChannel();
        await ch.deleteExchange(exchange).catch(() => undefined);
        await again.close().catch(() => undefined);
    });

    const fresh = () => {
        exchange = `t${Math.random().toString(36).slice(2, 10)}`;
        return exchange;
    };
    const FAST: Partial<RabbitEventTransportOptions> = { retryDelaysMs: [120, 120, 120, 120], reconnectMinMs: 50, reconnectMaxMs: 200, handlerTimeoutMs: 2000 };

    async function make(id: string, options: Partial<RabbitEventTransportOptions> = {}): Promise<Copy> {
        const transport = new RabbitEventTransport({ url: URL!, secret: SECRET, exchange, ...FAST, ...options });
        const copy: Copy = { transport, id, received: [], logs: [], health: [] };
        const host: CliEventTransportHost = {
            instanceId: id,
            deliverBroadcast: async (event) => void copy.received.push(event),
            log: { warn: (m) => void copy.logs.push(`warn: ${m}`), error: (m) => void copy.logs.push(`error: ${m}`) },
            health: { ok: () => void copy.health.push('ok'), failing: (m) => void copy.health.push(`failing: ${m}`) },
        };
        await transport.start(host);
        copies.push(copy);
        return copy;
    }
    const event = (type: string, n = 0, options: { id?: string } = {}) => createCliEvent(type, { n }, {}, { source: 'test', ...options });
    const group = (name: string, pattern: string, handler: CliEventGroup['handler'], maxAttempts = 5, extra: Partial<CliEventGroup> = {}): CliEventGroup => {
        queues.push(`${exchange}.${name}`, `${exchange}.${name}.dead`, ...RETRY_SUFFIXES.map((s) => `${exchange}.${name}.retry.${s}`));
        return { name, pattern, maxAttempts, source: 'test', handler, ...extra };
    };

    it('a broadcast subscriber of each copy sees an event published by the other, and not its own copy twice', async () => {
        fresh();
        const a = await make('copy-a');
        const b = await make('copy-b');
        await a.transport.publish([event('t:from-a')]);
        await until(() => b.received.length === 1);
        await b.transport.publish([event('t:from-b')]);
        await until(() => a.received.length === 1);
        await sleep(150);
        expect(b.received.map((e) => e.type)).toEqual(['t:from-a']);
        expect(a.received.map((e) => e.type)).toEqual(['t:from-b']);
        expect(b.received[0]).toMatchObject({ source: 'test', hops: 0, data: { n: 0 }, audience: {} });
        expect(a.health).toEqual(['ok']);
    });

    it('a group of both copies delivers each event once in total', async () => {
        fresh();
        const a = await make('copy-a');
        const b = await make('copy-b');
        const handled: Array<[string, string]> = [];
        await a.transport.addGroup(group('test.work', 't:*', (e) => void handled.push(['a', e.id])));
        await b.transport.addGroup(group('test.work', 't:*', (e) => void handled.push(['b', e.id])));
        const events = Array.from({ length: 30 }, (_, i) => event('t:job', i));
        await a.transport.publish(events.slice(0, 15));
        await b.transport.publish(events.slice(15));
        await until(() => handled.length >= 30);
        await sleep(200);
        expect(handled.map(([, id]) => id).sort()).toEqual(events.map((e) => e.id).sort());
        expect(new Set(handled.map(([who]) => who)).size).toBe(2);
    });

    it('a failing handler is retried through the retry queues and dead-lettered after maxAttempts; replay delivers it again, discard deletes it', async () => {
        fresh();
        const a = await make('copy-a');
        let fail = true;
        const calls: number[] = [];
        await a.transport.addGroup(group('test.retry', 't:*', () => {
            calls.push(Date.now());
            if (fail) throw new Error('x'.repeat(2500));
        }, 3));
        const sent = event('t:bad', 1);
        await a.transport.publish([sent]);
        await until(async () => (await a.transport.stats()).groups[0].dead === 1);
        expect(calls).toHaveLength(3);
        // the retry delay held it back (120 ms each)
        expect(calls[1] - calls[0]).toBeGreaterThanOrEqual(100);
        const listed = await a.transport.deadLetters('test.retry', 1, 10);
        expect(listed.total).toBe(1);
        expect(listed.items[0]).toMatchObject({ id: sent.id, group: 'test.retry', attempts: 3, event: { type: 't:bad', data: { n: 1 } } });
        expect(listed.items[0].error).toHaveLength(2000);
        expect(a.logs.some((l) => l.startsWith('error:') && l.includes('dead letter'))).toBe(true);
        fail = false;
        expect(await a.transport.replay('test.retry', [sent.id])).toBe(1);
        await until(() => calls.length === 4);
        await until(async () => (await a.transport.stats()).groups[0].pending === 0);
        expect((await a.transport.deadLetters('test.retry', 1, 10)).total).toBe(0);
        // discard
        fail = true;
        const second = event('t:bad', 2);
        await a.transport.publish([second]);
        await until(async () => (await a.transport.stats()).groups[0].dead === 1);
        expect(await a.transport.discard('test.retry', [second.id])).toBe(1);
        expect((await a.transport.stats()).groups[0].dead).toBe(0);
        expect(await a.transport.replay('test.unknown', undefined)).toBe(0);
    });

    it('what the binding matches beyond the pattern is acknowledged and dropped', async () => {
        fresh();
        const a = await make('copy-a');
        const handled: string[] = [];
        await a.transport.addGroup(group('test.pattern', 'a:*', (e) => void handled.push(e.type)));
        // routing key a.b.c matches the binding a.# but the type is not in the namespace a:
        await a.transport.publish([event('a.b:c'), event('a:real')]);
        await until(() => handled.length === 1);
        await sleep(200);
        expect(handled).toEqual(['a:real']);
        expect((await a.transport.stats()).groups[0]).toMatchObject({ pending: 0, dead: 0 });
    });

    it('a message with a bad signature or a body that is no CloudEvents goes to the dead queue of the group; a broadcast one is dropped and counted', async () => {
        fresh();
        const a = await make('copy-a');
        const b = await make('copy-b');
        const handled: string[] = [];
        await a.transport.addGroup(group('test.sig', 't:*', (e) => void handled.push(e.type)));
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const amqp = require('amqplib') as typeof import('amqplib');
        const connection = await amqp.connect(URL!);
        const channel = await connection.createConfirmChannel();
        const good = encodeEvent(event('t:signed'));
        const props = (signature: string) => ({ persistent: true, messageId: 'forged-1', appId: 'attacker', contentType: 'application/cloudevents+json', headers: { [SIGNATURE_HEADER]: signature } });
        const send = (key: string, body: Buffer, signature: string) => new Promise<void>((resolve, reject) => channel.publish(exchange, key, body, props(signature), (err) => (err ? reject(err) : resolve())));
        await send('t.forged', good, 'f'.repeat(64));
        const notCloud = Buffer.from('{"hello":"world"}');
        await send('t.plain', notCloud, sign(SECRET, notCloud));
        await send('t.signed', good, sign(SECRET, good));
        await until(async () => (await a.transport.stats()).groups[0].dead === 2);
        await until(() => handled.length === 1);
        expect(handled).toEqual(['t:signed']);
        const letters = (await a.transport.deadLetters('test.sig', 1, 10)).items;
        expect(letters.map((l) => l.error).sort()).toEqual(['bad signature', 'not a CloudEvents message']);
        // the other copy's broadcast queue saw all three: the forged one is dropped and counted, the plain one carries no event, the signed one arrives
        await until(() => b.received.length === 1);
        expect(b.transport.droppedBroadcasts).toBe(1);
        expect(b.received[0].type).toBe('t:signed');
        await connection.close();
    });

    it('a batch group: the handler gets what is ready (at most maxBatch), one call at a time, and a failing call retries every event of it', async () => {
        fresh();
        const a = await make('copy-a');
        const calls: number[] = [];
        let active = 0;
        let overlap = false;
        let failNext = true;
        await a.transport.addGroup(group('test.batch', 't:*', () => undefined, 5, {
            batch: {
                maxBatch: 20,
                handler: async (events) => {
                    if (++active > 1) overlap = true;
                    calls.push(events.length);
                    await sleep(30);
                    active--;
                    if (failNext) {
                        failNext = false;
                        throw new Error('whole batch fails');
                    }
                },
            },
        }));
        await a.transport.publish(Array.from({ length: 50 }, (_, i) => event('t:n', i)));
        await until(async () => calls.reduce((n, c) => n + c, 0) >= 50 + calls[0] && (await a.transport.stats()).groups[0].pending === 0);
        expect(overlap).toBe(false);
        expect(Math.max(...calls)).toBeLessThanOrEqual(20);
        expect(calls[0]).toBeGreaterThan(0);
        // the events of the failed call came back once
        expect(calls.reduce((n, c) => n + c, 0)).toBe(50 + calls[0]);
        expect((await a.transport.stats()).groups[0].dead).toBe(0);
    });

    it('pending deliveries wait in the broker: a copy started later (after the first one stopped) handles them', async () => {
        fresh();
        const a = await make('copy-a');
        await a.transport.addGroup(group('test.keep', 't:*', () => undefined));
        await a.transport.stop();
        const b = await make('copy-b');
        await b.transport.publish([event('t:late', 1), event('t:late', 2), event('t:late', 3)]);
        const handled: string[] = [];
        await b.transport.addGroup(group('test.keep', 't:*', (e) => void handled.push(e.type)));
        await until(() => handled.length === 3);
    });

    it('the connection reconnects: publish rejects while it is down, the groups consume again after', async () => {
        fresh();
        const a = await make('copy-a');
        const handled: string[] = [];
        await a.transport.addGroup(group('test.reconnect', 't:*', (e) => void handled.push(e.type)));
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await (a.transport as any).connection.close();
        await expect(a.transport.publish([event('t:down')])).rejects.toThrow('not connected');
        expect(a.health.at(-1)).toMatch(/^failing/);
        await until(() => a.health.at(-1) === 'ok');
        await a.transport.publish([event('t:up')]);
        await until(() => handled.length === 1);
        expect(handled).toEqual(['t:up']);
    });

    it('a group consumer channel that closes alone is opened again with its consumer', async () => {
        fresh();
        const a = await make('copy-a');
        const handled: string[] = [];
        await a.transport.addGroup(group('test.channel', 't:*', (e) => void handled.push(e.type)));
        await a.transport.publish([event('t:before')]);
        await until(() => handled.length === 1);
        // the broker closes the channel of the group (a channel-level error): the connection stays
        const runtime = (a.transport as unknown as { groups: Map<string, { channel: { close(): Promise<void> } }> }).groups.get('test.channel')!;
        await runtime.channel.close();
        await sleep(300);
        await a.transport.publish([event('t:after')]);
        await until(() => handled.length === 2);
        expect(handled).toEqual(['t:before', 't:after']);
    });

    it('a signed broadcast older than 5 minutes is dropped and counted; a fresh one arrives', async () => {
        fresh();
        const b = await make('copy-b', { maxBroadcastAgeMs: 5 * 60_000 });
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const amqp = require('amqplib') as typeof import('amqplib');
        const connection = await amqp.connect(URL!);
        const channel = await connection.createConfirmChannel();
        const send = (type: string, time: string) =>
            new Promise<void>((resolve, reject) => {
                const body = encodeEvent(createCliEvent(type, { timestamp: time, n: 1 }, {}, { source: 'test' }));
                channel.publish(exchange, routingKey(type), body, { persistent: true, messageId: type, appId: 'copy-x', contentType: 'application/cloudevents+json', headers: { [SIGNATURE_HEADER]: sign(SECRET, body) } }, (err) => (err ? reject(err) : resolve()));
            });
        await send('t:old', new Date(Date.now() - 6 * 60_000).toISOString());
        await send('t:fresh', new Date().toISOString());
        await until(() => b.received.length === 1);
        expect(b.received[0].type).toBe('t:fresh');
        expect(b.transport.droppedBroadcasts).toBe(1);
        await connection.close();
    });

    it('the bus over the RabbitMQ transport: a group acts once across two buses, and the broadcast reaches the other bus', async () => {
        fresh();
        const bus1 = new CliEventBus({ transport: new RabbitEventTransport({ url: URL!, secret: SECRET, exchange, ...FAST }), instanceId: 'bus-1' });
        const bus2 = new CliEventBus({ transport: new RabbitEventTransport({ url: URL!, secret: SECRET, exchange, ...FAST }), instanceId: 'bus-2' });
        queues.push(`${exchange}.test.bus`, `${exchange}.test.bus.dead`, ...RETRY_SUFFIXES.map((s) => `${exchange}.test.bus.retry.${s}`));
        const grouped: string[] = [];
        const broadcast: string[] = [];
        bus1.subscribe('z:*', (e) => void grouped.push(`1:${e.type}`), { group: 'test.bus' });
        bus2.subscribe('z:*', (e) => void grouped.push(`2:${e.type}`), { group: 'test.bus' });
        bus2.subscribe('z:*', (e) => void broadcast.push(e.type));
        await Promise.all([bus1.start(), bus2.start()]);
        try {
            await bus1.publish('z:hello', { n: 1 });
            await until(() => grouped.length === 1 && broadcast.length === 1);
            await sleep(150);
            expect(grouped).toHaveLength(1);
            expect(broadcast).toEqual(['z:hello']);
        } finally {
            await bus1.stop();
            await bus2.stop();
        }
    });
});
