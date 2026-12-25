/** Rules added by the review of the .NET port (contract section 22) that bind the Node server too. */
import { describe, expect, it } from 'vitest';
import { audienceAllows, createCliEvent, cloudEventToEvent, eventToCloudEvent } from '@qodalis/cli-server-abstractions';
import { decodeEvent, encodeEvent } from '../../plugins/events-rabbitmq/codec';
import { MemoryEventTransport } from '../events/memory-event-transport';

describe('a narrowing to nobody survives every hop (22)', () => {
    const event = createCliEvent('a:one', {}, { authenticated: true, narrow: { userIds: [] } } as never, { source: 'test' });
    const nobody = { userId: 'u1', permissions: [] as string[] };

    it('the audience reaches no one at the start, through the CloudEvents document and through the RabbitMQ codec', () => {
        expect(audienceAllows(event.audience, nobody as never)).toBe(false);
        const viaWire = cloudEventToEvent(JSON.parse(JSON.stringify(eventToCloudEvent(event)))) as { ok: true; event: typeof event };
        expect(viaWire.event.audience.narrow?.userIds).toEqual([]);
        expect(audienceAllows(viaWire.event.audience, nobody as never)).toBe(false);
        const viaRabbit = decodeEvent(encodeEvent(event))!;
        expect(viaRabbit.audience.narrow?.userIds).toEqual([]);
        expect(audienceAllows(viaRabbit.audience, nobody as never)).toBe(false);
    });
});

describe('a publish that was not taken fails (22)', () => {
    it('the memory transport refuses a publish once it is stopped', async () => {
        const transport = new MemoryEventTransport();
        await transport.stop();
        await expect(transport.publish([createCliEvent('a:one', {}, {}, { source: 'test' })])).rejects.toThrow(/stopped/);
    });
});

// ------------------------------------------------------------------ the response cache (22)
import express from 'express';
import request from 'supertest';
import { cliResponseCache } from '@qodalis/cli-server-abstractions';
import { CliCache } from '../cache/cli-cache';
import { MemoryCacheStore } from '../cache/memory-cache-store';

function cached(options: { tags?: string[] } = {}) {
    const cache = new CliCache({ store: new MemoryCacheStore() });
    const calls = { n: 0 };
    const app = express();
    app.use('/api', cliResponseCache({ cache, ttl: 60, tags: options.tags ?? ['t'] }) as never);
    app.get('/api/*', (_req, res) => {
        calls.n++;
        res.setHeader('Access-Control-Allow-Origin', 'https://one.example');
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.json({ n: calls.n });
    });
    return { app, calls, cache };
}
const settle = () => new Promise((r) => setTimeout(r, 30));

describe('the response cache (22)', () => {
    it('a key or a tag over the length limit is answered uncached, never an error', async () => {
        const long = cached();
        const res = await request(long.app).get(`/api/x?q=${'a'.repeat(700)}`);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ n: 1 });
        await settle();
        expect((await request(long.app).get(`/api/x?q=${'a'.repeat(700)}`)).body).toEqual({ n: 2 });
        const tagged = cached({ tags: ['t'.repeat(600)] });
        expect((await request(tagged.app).get('/api/y')).status).toBe(200);
        await settle();
        expect((await request(tagged.app).get('/api/y')).body).toEqual({ n: 2 });
    });

    it('the table of known paths never stops new paths from being cached', async () => {
        const { app, calls } = cached();
        // 10,000 distinct paths fill the table; the next path is still cached
        for (let i = 0; i < 10_000; i++) await request(app).get(`/api/p${i}`);
        await settle();
        await request(app).get('/api/late');
        await settle();
        const before = calls.n;
        expect((await request(app).get('/api/late')).headers['x-cache']).toBe('HIT');
        expect(calls.n).toBe(before);
    }, 120_000);

    it('Access-Control-* headers are never stored with an answer', async () => {
        const { app } = cached();
        await request(app).get('/api/cors').set('Origin', 'https://one.example');
        await settle();
        const hit = await request(app).get('/api/cors').set('Origin', 'https://two.example');
        expect(hit.headers['x-cache']).toBe('HIT');
        expect(Object.keys(hit.headers).filter((h) => h.startsWith('access-control-'))).toEqual([]);
    });
});

describe('the cache (22)', () => {
    it('a caller that joins a flight after an invalidation gets no value from before it: a new flight starts', async () => {
        const cache = new CliCache({ store: new MemoryCacheStore() });
        let runs = 0;
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const factory = async () => {
            const n = ++runs;
            if (n === 1) await gate;
            return `value-${n}`;
        };
        const early = cache.getOrCreate('ns:k', factory, { ttl: 60 });
        await settle();
        await cache.deleteByPrefix('ns:'); // the data changed while the factory ran
        const late = cache.getOrCreate('ns:k', factory, { ttl: 60 });
        await settle();
        release();
        expect(await late).toBe('value-2');
        expect(runs).toBe(2);
        await early;
    });

    it('a plugin reaches only its own namespace of cache.local too', async () => {
        const root = new CliCache({ store: new MemoryCacheStore() });
        const view = root.namespace('plug');
        await view.local.set('k', 1);
        expect(await root.local.get('plug:k')).toBe(1);
        expect(await view.local.get('k')).toBe(1);
        await root.local.set('other:k', 2);
        expect(await view.local.get('other:k')).toBeUndefined();
        expect(await view.local.get('../other:k')).toBeUndefined();
    });
});

// ------------------------------------------------------------------ sockets (23)
import http from 'http';
import { AddressInfo } from 'net';
import { WebSocket } from 'ws';
import { createCliServer } from '../create-cli-server';

describe('every socket checks the origin (23)', () => {
    it('a cross-site upgrade to the logs and shell sockets of a server without sign-in or allowed origins is refused (403)', async () => {
        const cli = createCliServer({ enableShell: true, shell: { allowAnonymous: true } } as never);
        const server = http.createServer(cli.app);
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        cli.eventSocketManager.attach(server);
        cli.logSocketManager.attach(server);
        const port = (server.address() as AddressInfo).port;
        const upgrade = (path: string, headers: Record<string, string>): Promise<number> =>
            new Promise((resolve) => {
                const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
                ws.on('open', () => (ws.close(), resolve(101)));
                ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
                ws.on('error', () => resolve(0));
            });
        try {
            for (const path of ['/ws/v1/qcli/logs', '/ws/v1/qcli/shell']) {
                expect(await upgrade(path, { Origin: 'https://evil.example' })).toBe(403);
                expect(await upgrade(path, { Origin: `http://127.0.0.1:${port}` })).toBe(101);
                expect(await upgrade(path, {})).toBe(101);
            }
        } finally {
            cli.eventSocketManager.dispose();
            await new Promise<void>((r) => server.close(() => r()));
        }
    });
});

describe('the host guard (23)', () => {
    it('with trustProxy both the Host and the forwarded host must be allowed: a page cannot name an allowed host in a header it sets', async () => {
        const cli = createCliServer({ allowedHosts: ['app.example'], trustProxy: true } as never);
        const get = (host: string, forwarded?: string) => {
            const r = request(cli.app).get('/api/v1/qcli/version').set('Host', host);
            return (forwarded ? r.set('X-Forwarded-Host', forwarded) : r).then((res) => res.status);
        };
        expect(await get('app.example')).toBe(200);
        expect(await get('app.example', 'app.example')).toBe(200);
        expect(await get('evil.example', 'localhost')).toBe(403);
        expect(await get('evil.example', 'app.example')).toBe(403);
        expect(await get('app.example', 'evil.example')).toBe(403);
    });
});

describe('a store that cannot be reached (23)', () => {
    it('a shared store whose lock fails is not a held lock: the factory runs at once and the caller is served uncached', async () => {
        class Down extends MemoryCacheStore {
            readonly shared = true;
            async lock(): Promise<never> {
                throw new Error('redis is down');
            }
        }
        const cache = new CliCache({ store: new Down() as never });
        const started = Date.now();
        expect(await cache.getOrCreate('ns:k', async () => ({ n: 1 }), { ttl: 60 })).toEqual({ n: 1 });
        expect(Date.now() - started).toBeLessThan(1000);
    });
});

describe('the attempts header of a message (contract 23)', () => {
    it('a header that is not a whole number counts as 0, so the message is always settled', async () => {
        const { attemptsOf } = await import('../../plugins/events-rabbitmq/rabbit-event-transport');
        expect(attemptsOf({ properties: { headers: { 'x-qcli-attempts': 'x' } } })).toBe(0);
        expect(attemptsOf({ properties: { headers: { 'x-qcli-attempts': 2.5 } } })).toBe(0);
        expect(attemptsOf({ properties: { headers: { 'x-qcli-attempts': -1 } } })).toBe(0);
        expect(attemptsOf({ properties: { headers: { 'x-qcli-attempts': 3 } } })).toBe(3);
        expect(attemptsOf({ properties: {} })).toBe(0);
    });
});

describe('RabbitMQ details (review of the Python port)', () => {
    it('a broadcast stamped in the future is not fresh and an old one is a replay', async () => {
        const { broadcastAgeProblem } = await import('../../plugins/events-rabbitmq/rabbit-event-transport');
        expect(broadcastAgeProblem(1000, 300_000)).toBeUndefined();
        expect(broadcastAgeProblem(-30_000, 300_000)).toBeUndefined();
        expect(broadcastAgeProblem(-3_600_000, 300_000)).toBe('future');
        expect(broadcastAgeProblem(301_000, 300_000)).toBe('old');
    });

    it('decoding refuses a time that is not ISO 8601 and hops beyond the bound', async () => {
        const { cloudEventToEvent } = await import('@qodalis/cli-server-abstractions');
        const good = { specversion: '1.0', id: '1', type: 'a:b', time: '2026-12-25T10:00:00.000Z', source: 'qcli/x', data: {} };
        expect(cloudEventToEvent(good).event).toBeDefined();
        expect(cloudEventToEvent({ ...good, time: 'yesterday' }).event).toBeUndefined();
        expect(cloudEventToEvent({ ...good, time: '2026-12-25' }).event).toBeUndefined();
        expect(cloudEventToEvent({ ...good, qclihops: 2000 }).event).toBeUndefined();
        expect(cloudEventToEvent({ ...good, qclihops: 16 }).event).toBeDefined();
    });

    it('a failed republish is requeued after the delay, not at once', async () => {
        const { RabbitEventTransport } = await import('../../plugins/events-rabbitmq/rabbit-event-transport');
        const transport = new RabbitEventTransport({ url: 'amqp://x', secret: 's'.repeat(40), requeueDelayMs: 80 } as never);
        const nacks: number[] = [];
        const started = Date.now();
        await (transport as unknown as { requeueLater(c: unknown, m: unknown): Promise<void> }).requeueLater({ nack: () => void nacks.push(Date.now() - started) }, {});
        expect(nacks).toHaveLength(1);
        expect(nacks[0]).toBeGreaterThanOrEqual(70);
    });
});

describe('events tail follows its principal (contract 25)', () => {
    it('resolves the caller again on the refresh and ends the stream with the session', async () => {
        const { EventsTailProcessor } = await import('../processors/cli-events-command-processor');
        const { runAsCliCaller } = await import('@qodalis/cli-server-abstractions');
        const lines: string[] = [];
        const answers: Array<unknown> = [undefined];
        const tail = new EventsTailProcessor({ find: () => undefined } as never, () => ({ subscribeInternal: () => () => undefined }) as never, () => async () => answers.shift() as never);
        (tail as unknown as { refreshMs: number }).refreshMs = 20;
        const ctrl = new AbortController();
        const ctx = { userId: 'u1', userName: 'ann', permissions: ['events:read'] } as never;
        const code = await runAsCliCaller(ctx, () => tail.handleStreamAsync({ command: 'tail', value: '', chainCommands: [], args: {} } as never, (o) => void lines.push(String((o as { value: string }).value)), ctrl.signal));
        expect(code).toBe(0);
        expect(lines.some((l) => l.includes('session ended'))).toBe(true);
    });
});

describe('the memory transport (review of the Python port)', () => {
    it('delivers thousands of waiting entries to a synchronous handler without recursing', async () => {
        const { CliEventBus } = await import('../services/cli-event-bus');
        const bus = new CliEventBus();
        const seen: string[] = [];
        let first = true;
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        bus.subscribe(
            'm:*',
            (event) => {
                if (first) {
                    first = false;
                    return gate;
                }
                seen.push(event.id);
            },
            { group: 't.mem', parallel: 1 },
        );
        await bus.start();
        for (let i = 0; i < 5000; i++) await bus.publish('m:one', { i });
        release();
        for (let i = 0; i < 200 && seen.length < 4999; i++) await new Promise((r) => setTimeout(r, 20));
        expect(seen).toHaveLength(4999);
        await bus.stop();
    });
});
