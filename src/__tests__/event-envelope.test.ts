/** The event envelope (id, source, correlation, causation, hops) and its absence from the flat WebSocket message. */
import { describe, it, expect } from 'vitest';
import express from 'express';
import { CliEvent, ICliEventBus, cliEventBusFromBroadcast, cliEventBusWithSource, toCliEventMessage } from '@qodalis/cli-server-abstractions';
import { CliEventBus } from '../services/cli-event-bus';
import { createCliServer } from '../create-cli-server';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function record(bus: CliEventBus): CliEvent[] {
    const events: CliEvent[] = [];
    bus.subscribe('*', (e) => void events.push(e));
    return events;
}

describe('event envelope', () => {
    it('publish gives every event a uuid id, source "core" and hops 0', async () => {
        const bus = new CliEventBus();
        const events = record(bus);
        await bus.publish('a:one');
        await bus.publish('a:two', { x: 1 }, { permission: 'p:read' });
        expect(events).toHaveLength(2);
        for (const e of events) {
            expect(e.id).toMatch(UUID_V4);
            expect(e.source).toBe('core');
            expect(e.hops).toBe(0);
            expect(e.correlationId).toBeUndefined();
            expect(e.causationId).toBeUndefined();
        }
        expect(events[0].id).not.toBe(events[1].id);
    });

    it('options set id, source, correlationId, causationId and hops', async () => {
        const bus = new CliEventBus();
        const events = record(bus);
        await bus.publish('a:one', { x: 1 }, undefined, { id: 'evt-1', source: 'flows', correlationId: 'run-9', causationId: 'evt-0', hops: 3 });
        expect(events[0]).toMatchObject({ id: 'evt-1', source: 'flows', correlationId: 'run-9', causationId: 'evt-0', hops: 3, data: { x: 1 } });
    });

    it('ignores a hops that is not a whole number of 0 or more', async () => {
        const bus = new CliEventBus();
        const events = record(bus);
        await bus.publish('a:one', {}, undefined, { hops: -2 });
        await bus.publish('a:one', {}, undefined, { hops: 1.5 });
        expect(events.map((e) => e.hops)).toEqual([0, 0]);
    });

    it('the websocket message has no envelope fields', async () => {
        const bus = new CliEventBus();
        const events = record(bus);
        await bus.publish('job:started', { id: 'payload-id', source: 'payload-source', hops: 'x' }, undefined, { id: 'evt-1', source: 'flows', correlationId: 'c', causationId: 'd', hops: 2 });
        const message = toCliEventMessage(events[0]);
        expect(Object.keys(message).sort()).toEqual(['hops', 'id', 'source', 'timestamp', 'type']);
        expect(message).toMatchObject({ id: 'payload-id', source: 'payload-source', hops: 'x', type: 'job:started' });
        expect(message).not.toHaveProperty('correlationId');
        expect(message).not.toHaveProperty('causationId');
    });

    it('a bus over a broadcast function sends the flat message and gives subscribers the envelope', async () => {
        const sent: Record<string, unknown>[] = [];
        const bus = cliEventBusFromBroadcast((m) => void sent.push(m));
        const seen: CliEvent[] = [];
        bus.subscribe('*', (e) => void seen.push(e));
        await bus.publish('a:one', { n: 1 }, undefined, { source: 'x' });
        expect(Object.keys(sent[0]).sort()).toEqual(['n', 'timestamp', 'type']);
        expect(seen[0]).toMatchObject({ source: 'x', hops: 0 });
        expect(seen[0].id).toMatch(UUID_V4);
    });
});

describe('event source of a plugin', () => {
    const mountProbe = () => {
        const cli = createCliServer({ cliRoutes: false });
        let bus: ICliEventBus | undefined;
        cli.mountPlugin({ prefix: '/api/v1/qcli/probe', router: express.Router(), cliRoutes: false, installedPlugin: { id: '@x/probe', name: 'probe' }, setEventBus: (b: ICliEventBus) => void (bus = b) } as never);
        const events = record(cli.eventBus as CliEventBus);
        return { cli, bus: bus!, events };
    };

    it('an event a plugin publishes carries the plugin\'s id as source', async () => {
        const { bus, events } = mountProbe();
        await bus.publish('probe:done', { n: 1 });
        expect(events[0]).toMatchObject({ type: 'probe:done', source: '@x/probe', data: { n: 1 } });
    });

    it('a plugin cannot name another source: its own id is stamped', async () => {
        const { bus, events } = mountProbe();
        await bus.publish('probe:done', {}, undefined, { source: 'other', hops: 2 });
        expect(events[0]).toMatchObject({ source: '@x/probe', hops: 2 });
    });

    it('the host\'s bus publishes as core', async () => {
        const { cli, events } = mountProbe();
        await cli.eventBus.publish('host:done');
        expect(events[0].source).toBe('core');
    });

    it('subscribing through the wrapped bus works and unsubscribes', async () => {
        const base = new CliEventBus();
        const wrapped = cliEventBusWithSource(base, 'p');
        const seen: CliEvent[] = [];
        const off = wrapped.subscribe('a:*', (e) => void seen.push(e));
        await base.publish('a:one');
        await wrapped.publish('a:two');
        off();
        await wrapped.publish('a:three');
        expect(seen.map((e) => [e.type, e.source])).toEqual([['a:one', 'core'], ['a:two', 'p']]);
    });
});
