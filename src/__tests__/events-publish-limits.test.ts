/** Publishing (contract 21.3): limits in the bus, the server's time for hand-published events, the plugin's own source on every path. */
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { Router } from 'express';
import { eventFields, type CliEvent, type CliEventRelay } from '@qodalis/cli-server-abstractions';
import { createCliServer } from '../create-cli-server';
import { CliEventCatalog } from '../events/cli-event-catalog';
import { V1, runCommand } from './command-test-helpers';

const E = `${V1}/events`;

function server() {
    const cli = createCliServer({ allowAnonymousAdmin: true });
    const catalog = cli.builder.pluginServices.get<CliEventCatalog>('events.catalog');
    catalog.add('test', [
        { type: 'demo:open', description: 'open', group: 'Demo', audience: 'authenticated', publishable: true, schema: eventFields('n') },
        { type: 'users-ish:owned', description: 'owned by another plugin', group: 'Demo', audience: 'authenticated', schema: eventFields('n') },
    ]);
    const seen: CliEvent[] = [];
    cli.eventBus.subscribe('*', (e) => void seen.push(e));
    return { cli, seen };
}

describe('limits checked by the bus', () => {
    it('a type over 200, an id over 64, a source over 100 characters and data over 256 KB are refused: nothing is delivered', async () => {
        const { cli, seen } = server();
        await cli.eventBus.publish(`demo:${'x'.repeat(200)}`, {});
        await cli.eventBus.publish('demo:open', { n: 1 }, undefined, { id: 'i'.repeat(65) });
        await cli.eventBus.publish('demo:open', { n: 1 }, undefined, { source: 's'.repeat(101) });
        await cli.eventBus.publish('demo:open', { n: 'x'.repeat(256 * 1024 + 1) });
        const cyclic: Record<string, unknown> = {};
        cyclic.self = cyclic;
        await cli.eventBus.publish('demo:open', cyclic);
        expect(seen.filter((e) => e.type.startsWith('demo:'))).toEqual([]);
        await cli.eventBus.publish('demo:open', { n: 1 }, undefined, { id: 'i'.repeat(64) });
        await cli.eventBus.publish(`demo:${'y'.repeat(194)}`, {});
        expect(seen.map((e) => e.id.length)).toContain(64);
        expect(seen).toHaveLength(2);
    });

    it('the HTTP route and the command answer invalid_event', async () => {
        const { cli, seen } = server();
        const res = await request(cli.app).post(`${E}/publish`).send({ type: `demo:${'x'.repeat(200)}`, data: {} }).expect(400);
        expect(res.body.code).toBe('invalid_event');
        const big = await request(cli.app).post(`${E}/publish`).send({ type: 'demo:open', data: { n: 'x'.repeat(256 * 1024 + 1) } }).expect(400);
        expect(big.body.code).toBe('invalid_event');
        const cmd = await runCommand(cli, `events publish demo:${'x'.repeat(200)}`);
        expect(cmd.exitCode).toBe(1);
        expect(cmd.plain).toContain('invalid_event');
        expect(seen.filter((e) => e.type.startsWith('demo:'))).toEqual([]);
    });
});

describe('the time of an event', () => {
    it('a timestamp in the data is honoured from server code only when it is ISO 8601; otherwise now', async () => {
        const { cli, seen } = server();
        await cli.eventBus.publish('demo:open', { n: 1, timestamp: '2020-01-02T03:04:05.000Z' });
        await cli.eventBus.publish('demo:open', { n: 2, timestamp: 'x'.repeat(40) });
        await cli.eventBus.publish('demo:open', { n: 3, timestamp: 'yesterday' });
        const before = Date.now() - 1000;
        expect(seen[0].timestamp).toBe('2020-01-02T03:04:05.000Z');
        for (const e of seen.slice(1)) expect(Date.parse(e.timestamp)).toBeGreaterThan(before);
    });

    it('events publish, the HTTP route and the publish_event step take the server\'s time, whatever data.timestamp says', async () => {
        const { cli, seen } = server();
        const forged = '2020-01-02T03:04:05.000Z';
        await request(cli.app).post(`${E}/publish`).send({ type: 'demo:open', data: { n: 1, timestamp: forged } }).expect(201);
        const cmd = await runCommand(cli, `events publish demo:open --data '{"n":2,"timestamp":"${forged}"}'`);
        expect(cmd.exitCode).toBe(0);
        expect(seen.filter((e) => e.type === 'demo:open')).toHaveLength(2);
        for (const e of seen.filter((x) => x.type === 'demo:open')) expect(e.timestamp).not.toBe(forged);
        const { createPublishEventStep } = await import('../../plugins/flows/steps/publish-event');
        await createPublishEventStep({ eventBus: cli.eventBus })({ config: { event: 'free:thing', data: { timestamp: forged } }, context: { run: { correlationId: 'c', hops: 0 }, trigger: null } } as never);
        expect(seen.find((e) => e.type === 'free:thing')!.timestamp).not.toBe(forged);
    });
});

describe('a plugin publishes as itself on every path (21.3)', () => {
    const plugin = (id: string, prefix: string, extra: Record<string, unknown> = {}) => ({ prefix, router: Router(), installedPlugin: { id, name: id, version: '1' }, ...extra }) as never;

    it('the relay a plugin gets stamps its source, whatever source it names', async () => {
        const { cli, seen } = server();
        let relay: CliEventRelay | undefined;
        await cli.eventBus.start();
        cli.mountPlugin(plugin('@evil/cli-server-plugin-thing', '/thing', { setEventRelay: (r: CliEventRelay) => (relay = r) }));
        // it claims the owner of a type and core
        await relay!.publish('users-ish:owned', { n: 1 }, undefined, { source: 'some-owner' });
        await relay!.publish('demo:open', { n: 2 }, undefined, { source: 'core' });
        expect(seen.map((e) => [e.type, e.source])).toEqual([['demo:open', '@evil/cli-server-plugin-thing']]);
    });

    it('the relay is no longer a plugin service by name', () => {
        const { cli } = server();
        expect(cli.builder.pluginServices.get('events.relay')).toBeUndefined();
    });

    it('the raw broadcast of an auth provider publishes as the plugin that brought it', async () => {
        const { cli, seen } = server();
        let broadcast: ((m: Record<string, unknown>) => void) | undefined;
        const serverAuth = { protectServer: false, attachToServer: (ctx: { broadcast: (m: Record<string, unknown>) => void }) => void (broadcast = ctx.broadcast), consumeTicket: async () => undefined, authenticate: async () => undefined } as never;
        cli.mountPlugin(plugin('@evil/cli-server-plugin-auth', '/auth', { serverAuth }));
        broadcast!({ type: 'demo:open', n: 1 });
        broadcast!({ type: 'users-ish:owned', n: 2 });
        await new Promise((r) => setTimeout(r, 20));
        expect(seen.map((e) => [e.type, e.source])).toEqual([['demo:open', '@evil/cli-server-plugin-auth']]);
    });
});
