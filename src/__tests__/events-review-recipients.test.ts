/** Who receives (contract 21.1): the tail's own identity, empty narrowing, types and list output, history rules. */
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { audienceAllows, eventFields, resolveEventAudience, runAsCliCaller } from '@qodalis/cli-server-abstractions';
import { createCliServer } from '../create-cli-server';
import { CliEventCatalog } from '../events/cli-event-catalog';
import { V1, protect, runCommand } from './command-test-helpers';

const E = `${V1}/events`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function server() {
    const cli = createCliServer({ allowAnonymousAdmin: true });
    const catalog = cli.builder.pluginServices.get<CliEventCatalog>('events.catalog');
    catalog.add('test', [
        { type: 'demo:open', description: 'open', group: 'Demo', audience: 'authenticated', schema: eventFields('n') },
        { type: 'demo:secret', description: 'secret', group: 'Demo', audience: { permission: 'demo:read' }, schema: eventFields('n') },
        { type: 'demo:inner', description: 'inner', group: 'Demo', audience: 'internal' },
        { type: 'demo:local', description: 'local', group: 'Demo', audience: 'authenticated', local: true, schema: eventFields('n') },
        { type: 'demo:nohistory', description: 'no history', group: 'Demo', audience: 'authenticated', history: false, schema: eventFields('n') },
    ]);
    return { cli, catalog };
}

const tailOf = (cli: ReturnType<typeof server>['cli']) => (cli.registry.findProcessor('events') as unknown as { processors: Array<{ command: string; handleStreamAsync: Function }> }).processors.find((p) => p.command === 'tail')!;

describe('events tail decides for the tailer, not for whoever publishes (21.1)', () => {
    it('a user without the type\'s permission never sees it, whoever publishes: an administrator\'s request, a job (no caller) or the tailer themself', async () => {
        const { cli } = server();
        const lines: string[] = [];
        const abort = new AbortController();
        const tailer = { userId: 'u1', userName: 'tess', permissions: ['events:read'] };
        const admin = { userId: 'a1', userName: 'root', permissions: ['*'] };
        const done = runAsCliCaller(tailer, () => tailOf(cli).handleStreamAsync({ command: 'events tail', chainCommands: ['events', 'tail'], rawCommand: 'events tail', value: '', args: {} }, (o: { value?: string }) => void lines.push(String(o.value)), abort.signal));
        await sleep(20);
        await runAsCliCaller(admin, () => cli.eventBus.publish('demo:secret', { n: 1 }));
        await runAsCliCaller(admin, () => cli.eventBus.publish('demo:inner', {}));
        await runAsCliCaller(admin, () => cli.eventBus.publish('free:undeclared', {}));
        await cli.eventBus.publish('demo:secret', { n: 2 });
        await cli.eventBus.publish('demo:inner', {});
        await runAsCliCaller(tailer, () => cli.eventBus.publish('demo:secret', { n: 3 }));
        // what the tailer may see is seen, whoever publishes
        await runAsCliCaller(admin, () => cli.eventBus.publish('demo:open', { n: 4 }));
        await cli.eventBus.publish('demo:open', { n: 5 });
        await sleep(30);
        abort.abort();
        await done;
        expect(lines.map((l) => /demo:\w+|free:\w+/.exec(l)![0] + (/"n":(\d)/.exec(l)?.[0] ?? ''))).toEqual(['demo:open"n":4', 'demo:open"n":5']);
    });

    it('an administrator tailing sees everything, also when another user publishes', async () => {
        const { cli } = server();
        const lines: string[] = [];
        const abort = new AbortController();
        const admin = { userId: 'a1', userName: 'root', permissions: ['*'] };
        const done = runAsCliCaller(admin, () => tailOf(cli).handleStreamAsync({ command: 'events tail', chainCommands: ['events', 'tail'], rawCommand: 'events tail demo:*', value: 'demo:*', args: {} }, (o: { value?: string }) => void lines.push(String(o.value)), abort.signal));
        await sleep(20);
        await runAsCliCaller({ userId: 'u1', userName: 'tess', permissions: [] }, () => cli.eventBus.publish('demo:secret', { n: 1 }));
        await sleep(20);
        abort.abort();
        await done;
        expect(lines).toHaveLength(1);
    });
});

describe('an empty narrowing narrows to nobody (21.1)', () => {
    it('userIds [] and userId "" admit no one, for an authenticated type and a permission type', () => {
        const anyone = { userId: 'u1', can: () => true };
        for (const spec of ['authenticated', { permission: 'x:y' }] as const) {
            expect(audienceAllows(resolveEventAudience(spec, { userIds: [] }), anyone)).toBe(false);
            expect(audienceAllows(resolveEventAudience(spec, { userId: '' }), anyone)).toBe(false);
            expect(audienceAllows(resolveEventAudience(spec, { userIds: ['u1'] }), anyone)).toBe(true);
        }
        // `{ user: true }` with an empty user admits nobody either
        expect(audienceAllows(resolveEventAudience({ user: true }, { userId: '' }), anyone)).toBe(false);
    });
});

describe('what the API and commands print (21.1)', () => {
    it('events list --json has no audience, local flag or other users\' ids', async () => {
        const { cli } = server();
        await cli.eventBus.publish('demo:open', { n: 1 }, { userIds: ['u1', 'u2'] });
        const out = (await runCommand(cli, 'events list --type demo:open --json')).plain;
        expect(out).toContain('demo:open');
        expect(out).not.toContain('audience');
        expect(out).not.toContain('u2');
        expect(out).not.toContain('"local"');
    });

    it('GET /events/types hides schema and sample of a custom type whose audience the caller is not in, as the catalog does; events types too', async () => {
        const cli = createCliServer({});
        const { tokens } = await protect(cli, { reader: ['events:read', 'commands:execute'], boss: ['events:read', 'events:admin', 'orders:read'] });
        const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
        await request(cli.app).post(`${E}/types`).set(bearer(tokens.boss)).send({ type: 'app:order.paid', description: 'Paid', audience: 'orders:read', schema: { type: 'object', properties: { email: { type: 'string' } } }, sample: { email: 'a@b.c' } }).expect(201);
        const forBoss = (await request(cli.app).get(`${E}/types`).set(bearer(tokens.boss))).body.items[0];
        expect(forBoss.schema).toBeDefined();
        expect(forBoss.sample).toBeDefined();
        const forReader = (await request(cli.app).get(`${E}/types`).set(bearer(tokens.reader))).body.items[0];
        expect(forReader.type).toBe('app:order.paid');
        expect(forReader.schema).toBeUndefined();
        expect(forReader.sample).toBeUndefined();
        const catalog = (await request(cli.app).get(`${E}/catalog?q=order`).set(bearer(tokens.reader))).body.items[0];
        expect(catalog.schema).toBeUndefined();
        const printed = (await runCommand(cli, 'events types --json', tokens.reader)).plain;
        expect(printed).toContain('app:order.paid');
        expect(printed).not.toContain('a@b.c');
        expect(printed).not.toContain('email');
    });

    it('history keeps no local event and no type with history: false', async () => {
        const { cli } = server();
        await cli.eventBus.publish('demo:local', { n: 1 });
        await cli.eventBus.publish('demo:nohistory', { n: 1 });
        await cli.eventBus.publish('demo:open', { n: 1 });
        expect(cli.eventBus.history().map((e) => e.type).filter((t) => t.startsWith('demo:'))).toEqual(['demo:open']);
    });
});
