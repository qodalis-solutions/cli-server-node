/** Rules of contract 32 for copies, heartbeats and forwarded logs (review 5): a broken or hostile peer cannot exhaust, crash or mislead the server. */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { CliEventBus } from '../services/cli-event-bus';
import { COPY_TTL_MS, CopiesService, HEARTBEAT_MS, MAX_COPIES, cleanPeerText, sumEvents, validateHeartbeat, type CopiesSource, type Heartbeat } from '../events/copies';
import { LOG_REMOTE_PER_SECOND, RemoteLogs, validateRemoteLog, type RemoteLogEntry } from '../events/remote-logs';
import { Hub, HubTransport } from './copies-test-helpers';

const hb = (id: string, over: Record<string, unknown> = {}) => ({ instanceId: id, role: 'all', version: '1', startedAt: '2026-12-26T10:00:00.000Z', host: id, ...over });

describe('forwarded logs from many copies', () => {
    const buses: CliEventBus[] = [];
    beforeEach(() => vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] }));
    afterEach(async () => {
        for (const b of buses.splice(0)) await b.stop();
        vi.useRealTimers();
    });
    async function setup() {
        const hub = new Hub();
        const bus = new CliEventBus({ instanceId: 'me', transport: new HubTransport(hub) });
        const peer = new CliEventBus({ instanceId: 'peer', transport: new HubTransport(hub) });
        buses.push(bus, peer);
        await bus.start();
        await peer.start();
        const got: RemoteLogEntry[] = [];
        const remote = new RemoteLogs(bus, () => (e) => void got.push(e));
        remote.start();
        const send = (id: string) => peer.publish('log:remote', { instanceId: id, host: 'h', level: 'ERROR', message: `from ${id}` });
        return { got, send, remote };
    }

    it('a new copy is shown after 200 others came and went (their buckets are forgotten after 2 minutes)', async () => {
        const { got, send, remote } = await setup();
        for (let i = 0; i < MAX_COPIES; i++) await send(`old${i}`);
        expect(got).toHaveLength(MAX_COPIES);
        await vi.advanceTimersByTimeAsync(COPY_TTL_MS + 1000);
        await send('fresh');
        expect(got.at(-1)?.message).toBe('from fresh');
        remote.stop();
    });

    it('a new copy is shown even when the 200 are all recent: the one idle longest makes room, and the rate limit still holds', async () => {
        const { got, send, remote } = await setup();
        for (let i = 0; i < MAX_COPIES; i++) {
            await send(`c${i}`);
            await vi.advanceTimersByTimeAsync(10);
        }
        await send('fresh');
        expect(got.at(-1)?.message).toBe('from fresh');
        for (let i = 0; i < 40; i++) await send('rude');
        expect(got.filter((e) => e.instanceId === 'rude')).toHaveLength(LOG_REMOTE_PER_SECOND);
        remote.stop();
    });
});

describe('what a peer sends is data', () => {
    it('numbers stop at 2^53 - 1, and so do sums: no total becomes Infinity', () => {
        const big = hb('big', { events: { published: 1e308, delivered: 9007199254740991, failed: 3, groups: [{ group: 'g', delivered: 1e300, failed: 0, retried: 0, dead: 0 }], types: [{ type: 't', published: 1e308 }] }, status: { cpu: 1e308, cores: 1e30, memory: 1e308 } });
        const check = validateHeartbeat(big, 100);
        expect(check.ok).toBe(true);
        const beat = (check as { ok: true; heartbeat: Heartbeat }).heartbeat;
        expect(beat.events.published).toBe(Number.MAX_SAFE_INTEGER);
        expect(beat.status.cpu).toBe(Number.MAX_SAFE_INTEGER);
        const sum = sumEvents([beat, beat]);
        expect(sum.published).toBe(Number.MAX_SAFE_INTEGER);
        expect(sum.groups.get('g')?.delivered).toBe(Number.MAX_SAFE_INTEGER);
        expect(sum.types.get('t')).toBe(Number.MAX_SAFE_INTEGER);
        expect(JSON.parse(JSON.stringify({ p: sum.published })).p).toBe(Number.MAX_SAFE_INTEGER);
    });

    it('text loses control, bidirectional, zero-width and separator characters', () => {
        expect(cleanPeerText('evil‮host​⁦x y z﻿')).toBe('evil host  x y z');
        expect(validateRemoteLog({ instanceId: 'x‮', level: 'warn', message: 'a​b', host: 'h‮x' })).toMatchObject({ instanceId: 'x', message: 'a b', copy: 'h x' });
    });
});

describe('the copies service against a hostile peer', () => {
    const buses: CliEventBus[] = [];
    const services: CopiesService[] = [];
    beforeEach(() => vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] }));
    afterEach(async () => {
        for (const s of services.splice(0)) s.stop();
        for (const b of buses.splice(0)) await b.stop();
        vi.useRealTimers();
    });
    const source = (over: Partial<CopiesSource> = {}): CopiesSource => ({ version: '1.0.0', plugins: () => [], runs: () => ({ jobs: null, flows: null, outbox: null }), failing: () => [], status: () => ({ cpu: 2, cores: 4, memory: 100 }), eventsFailing: () => false, host: 'h', ...over });
    async function pair(over: Partial<CopiesSource> = {}) {
        const hub = new Hub();
        const a = new CliEventBus({ instanceId: 'a', transport: new HubTransport(hub) });
        const peer = new CliEventBus({ instanceId: 'peer', transport: new HubTransport(hub) });
        buses.push(a, peer);
        await a.start();
        await peer.start();
        const service = new CopiesService(a, source(over));
        services.push(service);
        return { a, peer, service };
    }

    it('when 200 copies are remembered the stalest is replaced by a new one', async () => {
        const { peer, service } = await pair();
        service.start();
        for (let i = 0; i < MAX_COPIES; i++) {
            await peer.publish('server:heartbeat', hb(`c${i}`));
            await vi.advanceTimersByTimeAsync(10);
        }
        await peer.publish('server:heartbeat', hb('real'));
        const ids = service.copies().map((c) => c.instanceId);
        expect(ids).toContain('real');
        expect(ids).not.toContain('c0');
        expect(ids).toHaveLength(MAX_COPIES + 1);
    });

    it('a heartbeat that claims this copy\'s own id is dropped', async () => {
        const { peer, service } = await pair();
        service.start();
        await peer.publish('server:heartbeat', hb('a', { host: 'impostor' }));
        expect(service.copies()).toHaveLength(1);
        expect(service.copies()[0].host).toBe('h');
    });

    it('the CPU is sampled once per beat: building an answer does not sample', async () => {
        let samples = 0;
        const { service } = await pair({ status: () => ({ cpu: ++samples, cores: 4, memory: 1 }) });
        service.start();
        await vi.advanceTimersByTimeAsync(0);
        const afterStart = samples;
        service.build();
        service.build();
        service.copies();
        service.heartbeats();
        service.heartbeatOf('a');
        expect(samples).toBe(afterStart);
        await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
        expect(samples).toBe(afterStart + 1);
        expect(service.build().status.cpu).toBe(samples);
    });
});

describe('summed type rows', () => {
    it('keep the budget of 200 undeclared names, the rest is "(other undeclared)", and a forged count cannot overflow', async () => {
        const { addPeerTypes } = await import('../events/cli-event-stats-api');
        const rows = [{ type: 'job:done', published: 5, delivered: 0, rate: 0 }];
        const declared = (t: string) => t.includes(':');
        const peer = new Map<string, number>([['job:done', 3], ['job:new', 2]]);
        for (let i = 0; i < 1000; i++) peer.set(`junk${i}`, Number.MAX_SAFE_INTEGER);
        const started = Date.now();
        addPeerTypes(rows, peer, declared);
        expect(rows.find((r) => r.type === 'job:done')?.published).toBe(8);
        expect(rows.find((r) => r.type === 'job:new')?.published).toBe(2);
        expect(rows.filter((r) => r.type.startsWith('junk'))).toHaveLength(200);
        expect(rows.find((r) => r.type === '(other undeclared)')?.published).toBe(Number.MAX_SAFE_INTEGER);
        expect(rows).toHaveLength(1 + 1 + 200 + 1);
        expect(Date.now() - started).toBeLessThan(500);
    });

    it('count the undeclared names this copy already has toward the budget', async () => {
        const { addPeerTypes } = await import('../events/cli-event-stats-api');
        const rows = Array.from({ length: 190 }, (_, i) => ({ type: `mine${i}`, published: 1, delivered: 0, rate: 0 }));
        addPeerTypes(rows, new Map(Array.from({ length: 30 }, (_, i) => [`theirs${i}`, 1] as [string, number])), () => false);
        expect(rows.filter((r) => r.type.startsWith('theirs'))).toHaveLength(10);
        expect(rows.find((r) => r.type === '(other undeclared)')?.published).toBe(20);
    });
});

describe('internal events are declared by the core', () => {
    it('log:remote and server:heartbeat are refused by the publish route on a server without the admin plugin', async () => {
        const request = (await import('supertest')).default;
        const { createCliServer } = await import('../create-cli-server');
        const cli = createCliServer({ allowAnonymousAdmin: true });
        for (const type of ['log:remote', 'server:heartbeat']) {
            const r = await request(cli.app).post('/api/v1/qcli/events/publish').send({ type, data: { instanceId: 'x', level: 'ERROR', message: 'forged' } }).expect(403);
            expect(r.body.code).toBe('reserved_event_type');
        }
    });
});
