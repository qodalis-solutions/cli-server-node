/** The events API and commands (contract section 9): publish, custom types, transport, history, connections, dead letters. */
import { describe, it, expect } from 'vitest';
import http from 'http';
import request from 'supertest';
import { WebSocket } from 'ws';
import { AddressInfo } from 'net';
import { eventFields, type CliEvent } from '@qodalis/cli-server-abstractions';
import { createCliServer, CliServerResult } from '../create-cli-server';
import { CustomEventTypes } from '../events/custom-event-types';
import { CliEventCatalog } from '../events/cli-event-catalog';
import { V1, protect, runCommand } from './command-test-helpers';

const E = `${V1}/events`;
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function server() {
    const cli = createCliServer({ allowAnonymousAdmin: true });
    const catalog = cli.builder.pluginServices.get<CliEventCatalog>('events.catalog');
    catalog.add('test', [
        { type: 'demo:open', description: 'open', group: 'Demo', audience: 'authenticated', publishable: true, schema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] } },
        { type: 'demo:closed', description: 'closed', group: 'Demo', audience: 'authenticated', schema: eventFields('n') },
        { type: 'demo:secret', description: 'secret', group: 'Demo', audience: { permission: 'demo:read' }, schema: eventFields('n') },
        { type: 'demo:inner', description: 'inner', group: 'Demo', audience: 'internal' },
    ]);
    return { cli, catalog };
}

describe('POST /events/publish', () => {
    it('publishes a publishable declared type (201, source manual) and an undeclared one; refuses a reserved type; checks the schema', async () => {
        const { cli } = server();
        const seen: CliEvent[] = [];
        cli.eventBus.subscribe('*', (e) => void seen.push(e));
        const ok = await request(cli.app).post(`${E}/publish`).send({ type: 'demo:open', data: { n: 1 } }).expect(201);
        expect(ok.body).toMatchObject({ type: 'demo:open', id: expect.any(String) });
        expect(seen.find((e) => e.type === 'demo:open')).toMatchObject({ id: ok.body.id, source: 'manual', data: { n: 1 } });
        await request(cli.app).post(`${E}/publish`).send({ type: 'free:thing' }).expect(201);
        const reserved = await request(cli.app).post(`${E}/publish`).send({ type: 'demo:closed', data: {} }).expect(403);
        expect(reserved.body.code).toBe('reserved_event_type');
        const bad = await request(cli.app).post(`${E}/publish`).send({ type: 'demo:open', data: { n: 'x' } }).expect(400);
        expect(bad.body).toMatchObject({ code: 'invalid_data', issues: [{ field: 'n' }] });
        const missing = await request(cli.app).post(`${E}/publish`).send({ type: 'demo:open', data: {} }).expect(400);
        expect(missing.body.issues[0].message).toContain('required');
        await request(cli.app).post(`${E}/publish`).send({ type: 'nonsense' }).expect(400);
    });
});

describe('custom types', () => {
    it('create, list, update and delete; invalid input has issues; a taken type is 409; stored in the config store and read again at start', async () => {
        const { cli, catalog } = server();
        const body = { type: 'app:order.paid', description: 'An order was paid', audience: 'orders:read', schema: { type: 'object', properties: { id: { type: 'string', description: 'order id' } } } };
        const created = await request(cli.app).post(`${E}/types`).send(body).expect(201);
        expect(created.body).toMatchObject({ type: 'app:order.paid', group: 'Custom', publishable: true, custom: true, source: 'custom', audience: { permission: 'orders:read' } });
        expect(catalog.find('app:order.paid')?.custom).toBe(true);
        await request(cli.app).post(`${E}/types`).send(body).expect(409).expect((r) => expect(r.body.code).toBe('type_taken'));
        const invalid = await request(cli.app).post(`${E}/types`).send({ type: 'Bad Type', audience: 'x' }).expect(400);
        expect(invalid.body.code).toBe('invalid_type');
        expect(invalid.body.issues.map((i: { field: string }) => i.field).sort()).toEqual(['audience', 'description', 'type']);
        const list = await request(cli.app).get(`${E}/types`).expect(200);
        expect(list.body).toMatchObject({ total: 1, items: [{ type: 'app:order.paid' }] });
        // a flow or a person can publish it, and the bus gives it the declared audience
        const seen: CliEvent[] = [];
        cli.eventBus.subscribe('app:*', (e) => void seen.push(e));
        await request(cli.app).post(`${E}/publish`).send({ type: 'app:order.paid', data: { id: 'o1' } }).expect(201);
        expect(seen[0].audience).toEqual({ permission: 'orders:read' });

        // kept in the config store: a fresh catalog reads it back
        const again = new CliEventCatalog();
        await new CustomEventTypes(again, () => cli.builder.config.registry.defaultStore).load();
        expect(again.find('app:order.paid')).toMatchObject({ description: 'An order was paid', custom: true });

        const updated = await request(cli.app).put(`${E}/types/app:order.paid`).send({ ...body, description: 'Paid' }).expect(200);
        expect(updated.body.description).toBe('Paid');
        await request(cli.app).put(`${E}/types/demo:open`).send(body).expect(404);
        await request(cli.app).delete(`${E}/types/app:order.paid`).expect(204);
        expect(catalog.find('app:order.paid')).toBeUndefined();
        await request(cli.app).delete(`${E}/types/app:order.paid`).expect(404);
    });

    it('at most 200 custom types', async () => {
        const { cli } = server();
        for (let i = 0; i < 200; i++) await request(cli.app).post(`${E}/types`).send({ type: `app:t${i}`, description: 'x', audience: 'internal' }).expect(201);
        await request(cli.app).post(`${E}/types`).send({ type: 'app:one-more', description: 'x', audience: 'internal' }).expect(400);
    }, 60_000);
});

describe('GET /events/transport, /history, /catalog', () => {
    it('transport: name, durable, instanceId and the groups sorted by name', async () => {
        const { cli } = server();
        cli.eventBus.subscribe('demo:*', () => undefined, { group: 'zeta.group' });
        cli.eventBus.subscribe('demo:*', () => undefined, { group: 'alpha.group' });
        const res = await request(cli.app).get(`${E}/transport`).expect(200);
        expect(res.body).toMatchObject({ name: 'memory', durable: false, instanceId: cli.instanceId });
        expect(res.body.groups.map((g: { group: string }) => g.group)).toEqual(['alpha.group', 'zeta.group']);
    });

    it('history: newest first, type is a pattern, q, correlationId; internal events only for events:admin', async () => {
        const { cli } = server();
        await cli.eventBus.publish('demo:open', { n: 1 });
        await cli.eventBus.publish('demo:closed', { n: 2, hidden: 'x' }, undefined, { correlationId: 'c-1' });
        await cli.eventBus.publish('demo:inner', { secretValue: 1 });
        const all = await request(cli.app).get(`${E}/history`).expect(200);
        // anonymous with allowAnonymousAdmin is an administrator: it sees internal events with all their data
        expect(all.body.items.map((i: { type: string }) => i.type).slice(0, 3)).toEqual(['demo:inner', 'demo:closed', 'demo:open']);
        expect(all.body.items[1]).toMatchObject({ source: 'core', correlationId: 'c-1', hops: 0, data: { n: 2, hidden: 'x' } });
        expect((await request(cli.app).get(`${E}/history?type=demo:open`)).body.items.map((i: { type: string }) => i.type)).toEqual(['demo:open']);
        expect((await request(cli.app).get(`${E}/history?correlationId=c-1`)).body.total).toBe(1);
        expect((await request(cli.app).get(`${E}/history?q=closed&size=1`)).body).toMatchObject({ total: 1 });
    });

    it('catalog: the source filter; a protected server lists a type outside the caller\'s audience without schema and sample', async () => {
        const cli = createCliServer({});
        cli.builder.pluginServices.get<CliEventCatalog>('events.catalog').add('test', [
            { type: 'demo:secret', description: 's', group: 'D', audience: { permission: 'demo:read' }, schema: eventFields('n'), sample: { n: 1 } },
            { type: 'demo:plain', description: 'p', group: 'D', audience: 'authenticated', schema: eventFields('n'), sample: { n: 1 } },
        ]);
        const { tokens } = await protect(cli, { reader: ['events:read'], boss: ['events:read', 'demo:read'] });
        const find = async (token: string, type: string) => (await request(cli.app).get(`${E}/catalog?q=${type}&size=100`).set(bearer(token)).expect(200)).body.items.find((i: { type: string }) => i.type === type);
        expect(await find(tokens.reader, 'demo:secret')).not.toHaveProperty('schema');
        expect(await find(tokens.reader, 'demo:secret')).not.toHaveProperty('sample');
        expect(await find(tokens.reader, 'demo:plain')).toHaveProperty('schema');
        expect(await find(tokens.boss, 'demo:secret')).toHaveProperty('schema');
        const bySource = await request(cli.app).get(`${E}/catalog?source=test&size=100`).set(bearer(tokens.reader)).expect(200);
        expect(bySource.body.items.map((i: { type: string }) => i.type)).toEqual(['demo:plain', 'demo:secret']);
    });
});

describe('permissions on a protected server', () => {
    it('events:admin guards connections, types, dead letters and internal history; events:publish guards publish', async () => {
        const cli = createCliServer({});
        const catalog = cli.builder.pluginServices.get<CliEventCatalog>('events.catalog');
        catalog.add('test', [{ type: 'demo:inner', description: 'i', group: 'D', audience: 'internal', schema: eventFields('a') }, { type: 'demo:mine', description: 'm', group: 'D', audience: 'authenticated', schema: eventFields('a') }]);
        const { tokens } = await protect(cli, { reader: ['events:read'], publisher: ['events:read', 'events:publish'], admin: ['events:read', 'events:admin'] });
        await cli.eventBus.publish('demo:inner', { a: 1, secret: 2 });
        await cli.eventBus.publish('demo:mine', { a: 1, secret: 2 });
        for (const [method, path, perm] of [
            ['get', '/connections', 'events:admin'],
            ['post', '/types', 'events:admin'],
            ['get', '/dead-letters?group=x.y', 'events:admin'],
            ['post', '/dead-letters/replay', 'events:operate'],
            ['post', '/publish', 'events:publish'],
        ] as const) {
            const res = await (request(cli.app) as any)[method](`${E}${path}`).set(bearer(tokens.reader)).send({});
            expect(res.status, `${method} ${path}`).toBe(403);
            expect(res.body.error).toContain(perm);
        }
        await request(cli.app).post(`${E}/publish`).set(bearer(tokens.publisher)).send({ type: 'free:x' }).expect(201);
        await request(cli.app).get(`${E}/connections`).set(bearer(tokens.admin)).expect(200);
        const readerHistory = (await request(cli.app).get(`${E}/history`).set(bearer(tokens.reader)).expect(200)).body.items;
        expect(readerHistory.some((i: { type: string }) => i.type === 'demo:inner')).toBe(false);
        expect(readerHistory.find((i: { type: string }) => i.type === 'demo:mine').data).toEqual({ a: 1 });
        const adminHistory = (await request(cli.app).get(`${E}/history`).set(bearer(tokens.admin)).expect(200)).body.items;
        expect(adminHistory.find((i: { type: string }) => i.type === 'demo:inner').data).toEqual({ a: 1, secret: 2 });
        expect(adminHistory.find((i: { type: string }) => i.type === 'demo:mine').data).toEqual({ a: 1, secret: 2 });
    });
});

describe('connections', () => {
    it('lists the open events sockets with protocol, subscriptions, sent and dropped', async () => {
        const { cli } = server();
        const srv = http.createServer(cli.app);
        await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
        cli.eventSocketManager.attach(srv);
        const port = (srv.address() as AddressInfo).port;
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/v2/qcli/events`);
        await new Promise((r) => ws.on('open', r));
        ws.send(JSON.stringify({ op: 'subscribe', id: 'a', patterns: ['demo:*'] }));
        await sleep(100);
        try {
            const res = await request(cli.app).get(`${E}/connections`).expect(200);
            expect(res.body).toMatchObject({ total: 1, items: [{ protocol: 2, subscriptions: 1, dropped: 0, address: expect.any(String) }] });
            expect(res.body.items[0].sent).toBeGreaterThanOrEqual(2);
            const legacy = await request(cli.app).get(`${V1}/ws/clients`);
            expect([200, 404]).toContain(legacy.status);
        } finally {
            ws.close();
            cli.eventSocketManager.dispose();
            await new Promise<void>((r) => srv.close(() => r()));
        }
    });
});

describe('dead letters', () => {
    async function withDeadLetter(cli: CliServerResult) {
        let fail = true;
        cli.eventBus.subscribe('demo:open', () => {
            if (fail) throw new Error('boom');
        }, { group: 'demo.worker', maxAttempts: 1 });
        await cli.eventBus.publish('demo:open', { n: 1 });
        await cli.eventBus.idle();
        return { heal: () => (fail = false) };
    }

    it('list, replay and discard through the API; group_required and unknown_group', async () => {
        const { cli } = server();
        const { heal } = await withDeadLetter(cli);
        await request(cli.app).get(`${E}/dead-letters`).expect(400).expect((r) => expect(r.body.code).toBe('group_required'));
        await request(cli.app).get(`${E}/dead-letters?group=nope.group`).expect(404).expect((r) => expect(r.body.code).toBe('unknown_group'));
        const list = await request(cli.app).get(`${E}/dead-letters?group=demo.worker`).expect(200);
        expect(list.body).toMatchObject({ total: 1, items: [{ group: 'demo.worker', attempts: 1, error: 'boom', event: { type: 'demo:open' } }] });
        heal();
        const replayed = await request(cli.app).post(`${E}/dead-letters/replay`).send({ group: 'demo.worker' }).expect(200);
        expect(replayed.body).toMatchObject({ replayed: 1, more: false });
        await sleep(30);
        expect((await request(cli.app).get(`${E}/dead-letters?group=demo.worker`)).body.total).toBe(0);
        const again = server();
        await withDeadLetter(again.cli);
        const id = (await request(again.cli.app).get(`${E}/dead-letters?group=demo.worker`)).body.items[0].id;
        expect((await request(again.cli.app).post(`${E}/dead-letters/discard`).send({ group: 'demo.worker', ids: [id] }).expect(200)).body).toEqual({ discarded: 1 });
        await request(again.cli.app).post(`${E}/dead-letters/discard`).send({}).expect(400);
    });

    it('the commands: transport, dead-letters, replay and discard need --id or --all (discard also --yes), list, types, connections', async () => {
        const { cli } = server();
        await withDeadLetter(cli);
        expect((await runCommand(cli, 'events transport')).plain).toContain('demo.worker');
        expect((await runCommand(cli, 'events dead-letters --group demo.worker')).plain).toContain('demo:open');
        expect((await runCommand(cli, 'events replay --group demo.worker')).exitCode).toBe(1);
        expect((await runCommand(cli, 'events discard --group demo.worker --all')).exitCode).toBe(1);
        expect((await runCommand(cli, 'events discard --group demo.worker --all --yes')).exitCode).toBe(0);
        expect((await runCommand(cli, 'events dead-letters --group nope.group')).exitCode).toBe(1);
        expect((await runCommand(cli, 'events types add app:x.y --description "X happened" --audience authenticated')).exitCode).toBe(0);
        expect((await runCommand(cli, 'events types')).plain).toContain('app:x.y');
        expect((await runCommand(cli, 'events types remove app:x.y')).exitCode).toBe(1);
        expect((await runCommand(cli, 'events types remove app:x.y --yes')).exitCode).toBe(0);
        await cli.eventBus.publish('demo:closed', { n: 5 });
        expect((await runCommand(cli, 'events list --type demo:closed')).plain).toContain('demo:closed');
        expect((await runCommand(cli, 'events connections')).exitCode).toBe(0);
    });

    it('events tail streams the events the caller may see until stopped', async () => {
        const { cli } = server();
        const tail = (cli.registry.findProcessor('events') as unknown as { processors: Array<{ command: string; handleStreamAsync: Function }> }).processors.find((p) => p.command === 'tail')!;
        const lines: string[] = [];
        const abort = new AbortController();
        const done = tail.handleStreamAsync({ command: 'events tail', chainCommands: ['events', 'tail'], rawCommand: 'events tail demo:*', value: 'demo:*', args: {} }, (o: { value?: string }) => void lines.push(String(o.value)), abort.signal);
        await sleep(20);
        await cli.eventBus.publish('demo:closed', { n: 7, hidden: 'x' });
        await cli.eventBus.publish('other:thing', {});
        await sleep(20);
        abort.abort();
        expect(await done).toBe(0);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('demo:closed');
        expect(lines[0]).toContain('"n":7');
    });
});
