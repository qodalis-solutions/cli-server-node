/** Every copy is visible (contract 29.1): heartbeats, the copies list, summed numbers, problems, live and ready, forwarded logs. */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliEventBus } from '../services/cli-event-bus';
import {
    COPY_TTL_MS,
    CopiesService,
    HEARTBEAT_MS,
    MAX_COPIES,
    ProblemTracker,
    consumersOf,
    sumEvents,
    validateHeartbeat,
    type CopiesSource,
    type Heartbeat,
} from '../events/copies';
import { LOG_REMOTE_PER_SECOND, RemoteLogs, validateRemoteLog, type RemoteLogEntry } from '../events/remote-logs';
import { CliEventCatalog } from '../events/cli-event-catalog';
import { CORE_EVENT_DECLARATIONS } from '../events/core-event-declarations';
import { Hub, HubTransport } from './copies-test-helpers';
import { V1, protect } from './command-test-helpers';

const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-26-copies-vectors.json'), 'utf8'));

describe('the vectors shared with the Python and .NET servers', () => {
    for (const c of vectors.heartbeatValidation as Array<{ name: string; bytes: number; input: unknown; expected: unknown }>) {
        it(`heartbeat: ${c.name}`, () => expect(validateHeartbeat(c.input, c.bytes)).toEqual(c.expected));
    }
    for (const c of vectors.sumEvents.cases as Array<{ name: string; heartbeats: Heartbeat[]; expected: { published: number; delivered: number; failed: number; groups: unknown[]; types: Array<{ type: string; published: number }> } }>) {
        it(`sum over copies: ${c.name}`, () => {
            const sum = sumEvents(c.heartbeats);
            expect({
                published: sum.published,
                delivered: sum.delivered,
                failed: sum.failed,
                groups: [...sum.groups.values()].sort((a, b) => a.group.localeCompare(b.group)),
                types: [...sum.types].map(([type, published]) => ({ type, published })).sort((a, b) => a.type.localeCompare(b.type)),
            }).toEqual(c.expected);
        });
    }
    for (const c of vectors.sumEvents.consumers as Array<{ group: string; heartbeats: Heartbeat[]; expected: number }>) {
        it(`consumers of ${c.group}`, () => expect(consumersOf(c.heartbeats, c.group)).toBe(c.expected));
    }
    for (const c of vectors.problems.cases as Array<{ name: string; steps: Array<{ at: number; startedAt?: number; copies: Array<{ version: string; plugins: string[]; runs: Heartbeat['runs'] }>; backlog: string[]; suppressed?: boolean; expect: string[] }> }>) {
        it(`problems: ${c.name}`, () => {
            const tracker = new ProblemTracker(vectors.problems.graceMs);
            let startedAt = 0;
            for (const step of c.steps) {
                startedAt = step.startedAt ?? startedAt;
                const copies = step.copies.map((x, i) => ({ instanceId: `c${i}`, role: 'all' as const, startedAt: '2026-12-26T10:00:00.000Z', host: '', health: [], status: { cpu: null, memory: null }, events: { published: 0, delivered: 0, failed: 0, groups: [], types: [] }, ...x }));
                const got = tracker.observe({ now: step.at, startedAt, suppressed: step.suppressed === true, copies, backlog: step.backlog });
                expect(got.map((p) => p.key), `at ${step.at}`).toEqual(step.expect);
            }
        });
    }
});

const source = (over: Partial<CopiesSource> = {}): CopiesSource => ({
    version: '1.0.0',
    plugins: () => ['jobs@1.0.0'],
    runs: () => ({ jobs: true, flows: null, outbox: null }),
    failing: () => [],
    status: () => ({ cpu: 2, cores: 4, memory: 100 }),
    eventsFailing: () => false,
    host: 'host-x',
    ...over,
});

describe('the copies service', () => {
    const buses: CliEventBus[] = [];
    const services: CopiesService[] = [];
    beforeEach(() => vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] }));
    afterEach(async () => {
        for (const s of services.splice(0)) s.stop();
        for (const b of buses.splice(0)) await b.stop();
        vi.useRealTimers();
    });

    async function copy(hub: Hub | undefined, id: string, over: Partial<CopiesSource> = {}, start = true) {
        const catalog = new CliEventCatalog();
        catalog.add('core', CORE_EVENT_DECLARATIONS);
        const bus = new CliEventBus({ instanceId: id, catalog: () => catalog, ...(hub ? { transport: new HubTransport(hub) } : {}) });
        buses.push(bus);
        await bus.start();
        const service = new CopiesService(bus, source(over));
        services.push(service);
        if (start) {
            service.start();
            await vi.advanceTimersByTimeAsync(0);
        }
        return { bus, service };
    }

    it('sends a heartbeat at once and every 15 seconds, with what the copy runs and its health', async () => {
        const hub = new Hub();
        const a = await copy(hub, 'a', { runs: () => ({ jobs: true, flows: false, outbox: null }), failing: () => [{ id: 'db', name: 'Database', error: 'down' }] }, false);
        const b = await copy(hub, 'b');
        let received = 0;
        b.bus.subscribeUnlisted('server:heartbeat', (e) => void (e.data.instanceId === 'a' && received++));
        a.service.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(received).toBe(1);
        await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 3);
        expect(received).toBe(4);
        const seen = b.service.copies().find((c) => c.instanceId === 'a')!;
        expect(seen).toMatchObject({ self: false, role: 'all', version: '1.0.0', host: 'host-x', plugins: ['jobs@1.0.0'], runs: { jobs: true, flows: false, outbox: null, groups: [] }, health: [{ id: 'db', name: 'Database', error: 'down' }], status: { cpu: 2, cores: 4, memory: 100 } });
        expect(seen.heartbeatAge).toBeLessThan(15);
        expect(b.service.copies()[0]).toMatchObject({ instanceId: 'b', self: true, heartbeatAge: 0 });
    });

    it('a heartbeat is internal: it is not kept in the history and does not trigger anything', async () => {
        const hub = new Hub();
        const a = await copy(hub, 'a');
        const b = await copy(hub, 'b');
        await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
        const seen: Array<{ audience: unknown }> = [];
        b.bus.subscribe('server:heartbeat', (e) => void seen.push(e as never));
        await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
        expect(seen[0].audience).toMatchObject({ internal: true });
        expect(b.bus.history().some((e) => e.type === 'server:heartbeat')).toBe(false);
        expect(a.service.copies()).toHaveLength(2);
    });

    it('on the memory transport nothing is sent and the copy still lists itself', async () => {
        const a = await copy(undefined, 'solo');
        const publish = vi.spyOn(a.bus, 'publish');
        await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 2);
        expect(publish).not.toHaveBeenCalledWith('server:heartbeat', expect.anything());
        expect(a.service.copies().map((c) => c.instanceId)).toEqual(['solo']);
    });

    it('keeps the last heartbeat of a copy for 2 minutes', async () => {
        const hub = new Hub();
        const a = await copy(hub, 'a');
        const b = await copy(hub, 'b');
        await a.service.tick();
        a.service.stop();
        await vi.advanceTimersByTimeAsync(COPY_TTL_MS - 5000);
        expect(b.service.copies().map((c) => c.instanceId)).toContain('a');
        await vi.advanceTimersByTimeAsync(10_000);
        expect(b.service.copies().map((c) => c.instanceId)).toEqual(['b']);
        expect(b.service.heartbeatOf('a')).toBeUndefined();
    });

    it('carries the numbers of the groups this copy consumes and the busiest types', async () => {
        const hub = new Hub();
        const a = await copy(hub, 'a');
        let n = 0;
        a.bus.subscribe('w:*', () => void n++, { group: 'x.work' });
        for (let i = 0; i < 5; i++) await a.bus.publish('w:one');
        await a.bus.idle();
        const hb = a.service.build();
        expect(hb.runs.groups).toEqual(['x.work']);
        expect(hb.events.groups).toEqual([expect.objectContaining({ group: 'x.work', delivered: 5, failed: 0 })]);
        expect(hb.events.types[0]).toMatchObject({ type: 'w:one', published: 5 });
        expect(n).toBe(5);
    });

    it('drops a heartbeat that is malformed or over 64 KB, and counts it', async () => {
        const hub = new Hub();
        const a = await copy(hub, 'a');
        const evil = await copy(hub, 'evil', {}, false);
        await evil.bus.publish('server:heartbeat', { hello: 'there' });
        await evil.bus.publish('server:heartbeat', { instanceId: 'z', role: 'all', version: '1', startedAt: new Date().toISOString(), host: 'x'.repeat(70_000) });
        expect(a.service.droppedHeartbeats).toBe(2);
        expect(a.service.copies().map((c) => c.instanceId)).toEqual(['a']);
    });

    it('remembers at most 200 copies, and another copy cannot take this copy\'s id', async () => {
        const hub = new Hub();
        const a = await copy(hub, 'a');
        const peer = await copy(hub, 'peer', {}, false);
        const hb = (id: string) => ({ instanceId: id, role: 'all', version: '1', startedAt: new Date().toISOString(), host: id });
        for (let i = 0; i < MAX_COPIES + 20; i++) await peer.bus.publish('server:heartbeat', hb(`c${i}`));
        expect(a.service.copies()).toHaveLength(MAX_COPIES + 1);
        expect(a.service.droppedHeartbeats).toBe(20);
        await peer.bus.publish('server:heartbeat', { ...hb('a'), host: 'impostor' });
        expect(a.service.copies()[0]).toMatchObject({ instanceId: 'a', host: 'host-x' });
        // A copy that is already known may still send a new one
        await peer.bus.publish('server:heartbeat', { ...hb('c3'), host: 'moved' });
        expect(a.service.copies().find((c) => c.instanceId === 'c3')?.host).toBe('moved');
    });

    it('reports a group with a backlog that no copy consumes only after 60 seconds, and ends it when a copy consumes it', async () => {
        const hub = new Hub();
        hub.groups = [{ group: 'mail.send', pattern: 'm:*', source: 'test', pending: 3, inFlight: 0, dead: 0 }];
        const reports: Array<[string, boolean]> = [];
        const a = await copy(hub, 'a', { report: (key, _t, failing) => void reports.push([key, failing]) });
        const b = await copy(hub, 'b');
        await vi.advanceTimersByTimeAsync(45_000);
        expect(a.service.problems()).toEqual([]);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(a.service.problems().map((p) => p.key)).toEqual(['no_consumer:mail.send']);
        expect(reports).toContainEqual(['no_consumer:mail.send', true]);
        expect(a.bus.consumersOf?.('mail.send')).toBe(0);
        b.bus.subscribe('m:*', () => undefined, { group: 'mail.send' });
        await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 2);
        expect(a.bus.consumersOf?.('mail.send')).toBe(1);
        expect(a.service.problems()).toEqual([]);
        expect(reports).toContainEqual(['no_consumer:mail.send', false]);
    });

    it('reports copies on different versions after 60 seconds and nothing while the events service fails', async () => {
        const hub = new Hub();
        let failing = false;
        const a = await copy(hub, 'a', { eventsFailing: () => failing });
        await copy(hub, 'b', { version: '2.0.0' });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(a.service.problems()).toEqual([]);
        await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
        expect(a.service.problems().map((p) => p.key)).toEqual(['versions']);
        failing = true;
        await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
        expect(a.service.problems()).toEqual([]);
    });

    it('does not report a problem while the transport does not answer (a heartbeat gap is not a missing copy)', async () => {
        const hub = new Hub();
        const a = await copy(hub, 'a', { runs: () => ({ jobs: false, flows: null, outbox: null }) });
        vi.spyOn(a.bus, 'transportStats').mockRejectedValue(new Error('down'));
        await vi.advanceTimersByTimeAsync(120_000);
        expect(a.service.problems()).toEqual([]);
    });
});

describe('a warning of another copy reaches this copy\'s logs', () => {
    const buses: CliEventBus[] = [];
    const logs: RemoteLogs[] = [];
    beforeEach(() => vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] }));
    afterEach(async () => {
        for (const l of logs.splice(0)) l.stop();
        for (const b of buses.splice(0)) await b.stop();
        vi.useRealTimers();
    });
    async function node(hub: Hub | undefined, id: string) {
        const bus = new CliEventBus({ instanceId: id, ...(hub ? { transport: new HubTransport(hub) } : {}) });
        buses.push(bus);
        await bus.start();
        const got: RemoteLogEntry[] = [];
        const remote = new RemoteLogs(bus, () => (entry) => void got.push(entry));
        remote.start();
        logs.push(remote);
        const line = (level: string, message: string, extra: Record<string, unknown> = {}) => bus.publish('log:entry', { level, message, source: 'svc', ...extra }, undefined, { local: true });
        return { bus, got, line, remote };
    }

    it('forwards warn and error lines with the copy\'s name, not info lines, and not lines that came from another copy', async () => {
        const hub = new Hub();
        const a = await node(hub, 'a');
        const b = await node(hub, 'b');
        await a.line('WARN', 'disk almost full');
        await a.line('ERROR', 'it broke');
        await a.line('INFO', 'hello');
        await a.line('WARN', 'echo', { copy: 'elsewhere' });
        expect(b.got.map((e) => [e.level, e.message, e.instanceId])).toEqual([['WARN', 'disk almost full', 'a'], ['ERROR', 'it broke', 'a']]);
        expect(b.got[0].copy.length).toBeGreaterThan(0);
        expect(a.got).toEqual([]);
    });

    it('sends nothing on the memory transport', async () => {
        const a = await node(undefined, 'a');
        const publish = vi.spyOn(a.bus, 'publish');
        await a.line('ERROR', 'x');
        expect(publish).not.toHaveBeenCalledWith('log:remote', expect.anything());
    });

    it('forwards at most 20 lines a second per copy, and again the next second', async () => {
        const hub = new Hub();
        const a = await node(hub, 'a');
        const b = await node(hub, 'b');
        for (let i = 0; i < 50; i++) await a.line('ERROR', `e${i}`);
        expect(b.got).toHaveLength(LOG_REMOTE_PER_SECOND);
        expect(a.remote.skipped).toBe(30);
        await vi.advanceTimersByTimeAsync(1000);
        for (let i = 0; i < 5; i++) await a.line('ERROR', `again${i}`);
        expect(b.got).toHaveLength(LOG_REMOTE_PER_SECOND + 5);
    });

    it('a peer that sends more than 20 a second is cut off by the receiver as well, and bad lines are dropped', async () => {
        const hub = new Hub();
        const b = await node(hub, 'b');
        const rude = await node(hub, 'rude');
        // The sender's own limit is bypassed by publishing the forwarded type directly
        for (let i = 0; i < 40; i++) await rude.bus.publish('log:remote', { instanceId: 'rude', host: 'h', level: 'ERROR', message: `m${i}` });
        await rude.bus.publish('log:remote', { instanceId: 'rude2', level: 'INFO', message: 'not a warning' });
        await rude.bus.publish('log:remote', 'nope' as never);
        expect(b.got).toHaveLength(LOG_REMOTE_PER_SECOND);
        expect(validateRemoteLog({ instanceId: 'x', level: 'warn', message: 'a\u001b[0mb', host: 'h\nx' })).toMatchObject({ level: 'WARN', message: 'a [0mb', copy: 'h x' });
        expect(validateRemoteLog({ instanceId: 'x', level: 'debug', message: 'm' })).toBeUndefined();
    });
});

describe('the API', () => {
    const open: CliServerResult[] = [];
    const peers: Array<{ bus: CliEventBus; service: CopiesService }> = [];
    beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
    afterEach(async () => {
        for (const p of peers.splice(0)) {
            p.service.stop();
            await p.bus.stop();
        }
        for (const cli of open.splice(0)) {
            cli.copies.stop();
            await cli.eventBus.stop();
            cli.eventSocketManager.dispose();
            cli.logSocketManager.dispose();
        }
        vi.useRealTimers();
    });
    const server = (hub?: Hub) => {
        const cli = createCliServer({ allowAnonymousAdmin: true });
        if (hub) cli.eventBus.useTransport(new HubTransport(hub));
        open.push(cli);
        return cli;
    };
    async function peer(hub: Hub, id: string) {
        const bus = new CliEventBus({ instanceId: id, transport: new HubTransport(hub) });
        await bus.start();
        const service = new CopiesService(bus, source());
        const p = { bus, service };
        peers.push(p);
        return p;
    }

    it('live answers at once, ready only when the stores, the transport and the plugins started, both without sign-in and with nothing revealed', async () => {
        const cli = server();
        const live = await request(cli.app).get(`${V1}/status/live`).expect(200);
        expect(live.body).toEqual({ status: 'ok' });
        const before = await request(cli.app).get(`${V1}/status/ready`).expect(503);
        expect(before.text).toBe('');
        await cli.startEvents();
        const after = await request(cli.app).get(`${V1}/status/ready`).expect(200);
        expect(after.body).toEqual({ status: 'ok' });
    });

    it('ready stays 503 while a plugin is still starting', async () => {
        const cli = server();
        let release!: () => void;
        cli.mountPlugin({ prefix: '/api/v1/qcli/slow', router: (_q: unknown, _s: unknown, n: () => void) => n(), ready: new Promise<void>((r) => (release = r)) } as never);
        await cli.startEvents();
        await request(cli.app).get(`${V1}/status/ready`).expect(503);
        release();
        await vi.advanceTimersByTimeAsync(0);
        await request(cli.app).get(`${V1}/status/ready`).expect(200);
    });

    it('lists the copies and sums the event numbers over them; ?copy= asks for one', async () => {
        const hub = new Hub();
        hub.groups = [{ group: 'b.work', pattern: 'w:*', source: 'test', pending: 0, inFlight: 0, dead: 0 }];
        const cli = server(hub);
        await cli.startEvents();
        const b = await peer(hub, 'copy-b');
        b.bus.subscribe('w:*', () => undefined, { group: 'b.work', title: 'Does work' });
        for (let i = 0; i < 3; i++) await b.bus.publish('w:job');
        await b.bus.idle();
        b.service.start();
        await vi.advanceTimersByTimeAsync(0);
        await cli.eventBus.publish('w:local');
        await cli.copies.tick();

        const copies = (await request(cli.app).get(`${V1}/status/copies`).expect(200)).body;
        expect(copies.instanceId).toBe(cli.instanceId);
        expect(copies.items.map((c: { instanceId: string }) => c.instanceId).sort()).toEqual([cli.instanceId, 'copy-b'].sort());
        expect(copies.problems).toEqual([]);
        expect(copies.transport).toBe('shared');

        const sum = (await request(cli.app).get(`${V1}/events/stats?types=100&subscribers=100`).expect(200)).body;
        expect(sum.copies).toBe(2);
        expect(sum.totals.published).toBeGreaterThanOrEqual(4);
        expect(sum.subscribers.find((s: { group?: string }) => s.group === 'b.work')).toMatchObject({ delivered: 3 });
        expect(sum.types.find((t: { type: string }) => t.type === 'w:job').published).toBe(3);

        const one = (await request(cli.app).get(`${V1}/events/stats?copy=copy-b&types=100&subscribers=100`).expect(200)).body;
        expect(one).toMatchObject({ instanceId: 'copy-b', copies: 1 });
        expect(one.totals.published).toBe(3);
        expect(one.types.map((t: { type: string }) => t.type)).toContain('w:job');
        expect(one.types.map((t: { type: string }) => t.type)).not.toContain('w:local');

        const own = (await request(cli.app).get(`${V1}/events/stats?copy=${cli.instanceId}&types=100`).expect(200)).body;
        expect(own.instanceId).toBe(cli.instanceId);
        expect(own.types.find((t: { type: string }) => t.type === 'w:job')).toBeUndefined();
        await request(cli.app).get(`${V1}/events/stats?copy=nobody`).expect(404).expect((r) => expect(r.body.code).toBe('unknown_copy'));

        const groups = (await request(cli.app).get(`${V1}/events/groups?size=100`).expect(200)).body.items as Array<{ group: string; consumers: number }>;
        expect(groups.find((g) => g.group === 'b.work')?.consumers).toBe(1);
    });

    it('the copies list needs admin:access, live and ready need nothing', async () => {
        const hub = new Hub();
        const cli = server(hub);
        const { tokens } = await protect(cli, { viewer: ['events:read'], ops: ['admin:access'] });
        await cli.startEvents();
        await request(cli.app).get(`${V1}/status/live`).expect(200);
        await request(cli.app).get(`${V1}/status/ready`).expect(200);
        await request(cli.app).get(`${V1}/status/copies`).expect(401);
        await request(cli.app).get(`${V1}/status/copies`).set('Authorization', `Bearer ${tokens.viewer}`).expect(403);
        const ok = await request(cli.app).get(`${V1}/status/copies`).set('Authorization', `Bearer ${tokens.ops}`).expect(200);
        expect(ok.body.items).toHaveLength(1);
        // Nothing of the copy leaks through the probes
        const live = await request(cli.app).get(`${V1}/status/live`);
        expect(JSON.stringify(live.body)).not.toContain(cli.instanceId);
    });

    it('the problems are health entries and items that need attention, with their 60 seconds', async () => {
        const hub = new Hub();
        hub.groups = [{ group: 'mail.send', pattern: 'm:*', source: 'test', pending: 2, inFlight: 0, dead: 0 }];
        const cli = server(hub);
        await cli.startEvents();
        vi.useRealTimers();
        vi.useFakeTimers({ toFake: ['Date'] });
        const t0 = Date.now();
        vi.setSystemTime(t0 + 30_000);
        await cli.copies.tick();
        expect(cli.serviceHealth.list().filter((s) => s.id.startsWith('copies:'))).toEqual([]);
        vi.setSystemTime(t0 + 70_000);
        await cli.copies.tick();
        vi.setSystemTime(t0 + 140_000);
        await cli.copies.tick();
        expect(cli.serviceHealth.get('copies:no_consumer:mail.send')?.state).toBe('failing');
        const attention = await cli.attention.collectAsync(true);
        expect(attention.items.find((i) => i.id === 'copies:no_consumer:mail.send')).toMatchObject({ level: 'error', path: '/events' });
        const statusServices = await request(cli.app).get(`${V1}/status/copies`).expect(200);
        expect(statusServices.body.problems[0]).toMatchObject({ kind: 'no_consumer', key: 'no_consumer:mail.send' });
    });
});
