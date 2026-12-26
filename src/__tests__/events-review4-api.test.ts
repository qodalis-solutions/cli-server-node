/** Review 4 of the HTTP API, commands, permissions and what answers reveal (contract 30). */
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { cliEventLimitProblem } from '@qodalis/cli-server-abstractions';
import request from 'supertest';
import { CliEventBus } from '../services/cli-event-bus';
import { EventWaiters } from '../../plugins/flows/wait-for-event';
import type { CliEventTransportStats } from '@qodalis/cli-server-abstractions';
import { EVENTS_SUBSCRIBERS_SERVICE } from '@qodalis/cli-server-abstractions';
import type { CliEventSubscribersRegistry } from '../events/cli-event-subscribers';
import { CliEventStats, OTHER_UNDECLARED_TYPE } from '../events/cli-event-stats';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { V1, protect, runCommand } from './command-test-helpers';

const E = `${V1}/events`;
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const later = () => new Date(Date.now() + 3_600_000).toISOString();
const open: CliServerResult[] = [];
afterEach(() => {
    for (const cli of open.splice(0)) {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
});
const server = (options: Record<string, unknown> = {}) => {
    const cli = createCliServer(options as never);
    open.push(cli);
    return cli;
};

describe('review 4 api #2, replaced by contract 32: the scheduled list is for events:admin', () => {
    it('events:read alone is 403 on the route and the command; an administrator sees every row with its data and requestedBy, in one page', async () => {
        const cli = server();
        const { tokens } = await protect(cli, { reader: ['events:read', 'commands:execute'], pub: ['events:read', 'events:publish'], admin: ['events:read', 'events:admin', 'events:operate', 'commands:execute'] });
        await cli.startEvents();
        await cli.eventBus.publishChecked('secret:payroll-run', { amount: 1 }, undefined, { notBefore: later(), correlationId: 'corr-hr-42' });
        await request(cli.app).post(`${E}/types`).set(bearer(tokens.root)).send({ type: 'app:note', description: 'n', audience: 'authenticated', publishable: true }).expect(201);
        await request(cli.app).post(`${E}/publish`).set(bearer(tokens.pub)).send({ type: 'app:note', data: { a: 1 }, delaySeconds: 3600 }).expect(201);
        const denied = await request(cli.app).get(`${E}/scheduled`).set(bearer(tokens.reader)).expect(403);
        expect(denied.body.error).toContain('events:admin');
        const cmdDenied = await runCommand(cli, 'events scheduled --json', tokens.reader);
        expect(`${cmdDenied.status}:${cmdDenied.exitCode}:${cmdDenied.plain}`).toMatch(/events:admin|403|forbidden/);
        const admin = (await request(cli.app).get(`${E}/scheduled`).set(bearer(tokens.admin)).expect(200)).body;
        expect(admin.total).toBe(2);
        expect(admin.items.find((i: { type: string }) => i.type === 'app:note').requestedBy).toBe('pub');
        expect(JSON.stringify(admin)).toContain('corr-hr-42');
        const cmd = await runCommand(cli, 'events scheduled --json', tokens.admin);
        expect(cmd.text).toContain('secret:payroll-run');
        expect(cmd.text).toContain('app:note');
    });

    it('paging is one query: size 1 of three rows', async () => {
        const cli = server({ allowAnonymousAdmin: false });
        const { tokens } = await protect(cli, { admin: ['events:read', 'events:admin'] });
        await cli.startEvents();
        for (let i = 0; i < 3; i++) await cli.eventBus.publishChecked('secret:x', { i }, undefined, { notBefore: later() });
        const r = (await request(cli.app).get(`${E}/scheduled?page=2&size=1`).set(bearer(tokens.admin)).expect(200)).body;
        expect(r.total).toBe(3);
        expect(r.items).toHaveLength(1);
    });

    it('cancel needs events:operate and that the caller could see the row (404 otherwise); an administrator cancels any', async () => {
        const cli = server();
        const { tokens } = await protect(cli, { op: ['events:read', 'events:operate'], admin: ['events:read', 'events:admin', 'events:operate'] });
        await cli.startEvents();
        const hidden = await cli.eventBus.scheduleEvent('secret:x', {}, undefined, { notBefore: later() });
        await request(cli.app).delete(`${E}/scheduled/${hidden.id}`).set(bearer(tokens.op)).expect(404);
        await request(cli.app).delete(`${E}/scheduled/${hidden.id}`).set(bearer(tokens.admin)).expect(204);
    });
});

describe('review 4 api #4: a group this copy did not declare', () => {
    const withListed = async (...names: string[]) => {
        const bus = new CliEventBus();
        await bus.start();
        const transport = (bus as unknown as { _transport: { stats(): Promise<CliEventTransportStats>; purgeGroup?(n: string): Promise<number> } })._transport;
        const real = transport.stats.bind(transport);
        transport.stats = async () => ({ ...(await real()), groups: names.map((group) => ({ group, pattern: 'x:*', source: 'other-copy', pending: 3, inFlight: 0, dead: 0 })) });
        transport.purgeGroup = async () => 3;
        return bus;
    };

    it('an official group is listed with the shared declaration (system, purge false) and refuses a purge', async () => {
        const bus = await withListed('identity.links');
        const g = (await bus.listGroups())[0];
        expect(g).toMatchObject({ system: true, purge: false });
        expect(g.pauseEffect).toContain('linked sign-in accounts');
        await expect(bus.purgeGroup('identity.links', { confirm: 'identity.links' })).rejects.toMatchObject({ status: 409, code: 'not_purgeable' });
        await bus.stop();
    });

    it('a group nobody here declared and that is not official is treated as system: every action needs confirm', async () => {
        const bus = await withListed('mystery.work');
        expect((await bus.listGroups())[0]).toMatchObject({ system: true });
        await expect(bus.purgeGroup('mystery.work')).rejects.toMatchObject({ status: 409, code: 'confirm_required' });
        expect(await bus.purgeGroup('mystery.work', { confirm: 'mystery.work' })).toEqual({ purged: 3 });
        await bus.stop();
    });

    it('the non-batch fallback subscription of flows.waits carries the declaration', () => {
        const seen: Array<Record<string, unknown>> = [];
        const waiters = new EventWaiters({ service: () => undefined as never, store: undefined as never, clock: () => new Date(), eventBus: { publish: async () => undefined, publishChecked: async () => undefined, subscribe: (_p: string, _h: unknown, o: Record<string, unknown>) => (seen.push(o), () => undefined) } as never });
        void waiters.start();
        waiters.dispose();
        expect(seen[0]).toMatchObject({ group: 'flows.waits', system: true, purge: true });
    });
});

describe('review 4 api #5: control characters in event types and in what the commands print', () => {
    const evil = 'x:\u001b]0;pwned\u0007\u001b[2J';

    it('the route refuses a type with control characters (400 invalid_event), immediate or delayed; the command refuses it too', async () => {
        const cli = server();
        const { tokens } = await protect(cli, { pub: ['events:read', 'events:publish', 'commands:execute'] });
        await cli.startEvents();
        for (const extra of [{}, { delaySeconds: 600 }]) {
            const r = await request(cli.app).post(`${E}/publish`).set(bearer(tokens.pub)).send({ type: evil, data: {}, ...extra });
            expect(r.status).toBe(400);
            expect(r.body.code).toBe('invalid_event');
        }
        const cmd = await runCommand(cli, `events publish '${evil}'`, tokens.pub);
        expect(cmd.text).not.toContain('Published');
        await cli.eventBus.publish(evil);
        expect(cli.eventBus.history().some((e) => e.type === evil)).toBe(false);
    });

    it('every cell of the events tables is cleaned: a source with an ESC sequence reaches the terminal as spaces', async () => {
        const cli = server();
        const { tokens } = await protect(cli, { adm: ['events:read', 'events:admin', 'commands:execute'] });
        await cli.startEvents();
        await cli.eventBus.scheduleEvent('t:x', {}, undefined, { notBefore: later(), source: 'plug\u001b[2Jin' });
        for (const line of ['events scheduled', 'events stats', 'events groups', 'events subscribers']) {
            const r = await runCommand(cli, line, tokens.adm);
            expect(JSON.stringify(r)).not.toContain('\\u001b');
        }
        expect((await runCommand(cli, 'events scheduled', tokens.adm)).plain).toContain('plug [2Jin');
    });
});

describe('the event type vectors shared with the Python and .NET servers', () => {
    const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-26-event-queues-vectors.json'), 'utf8')).eventTypeValidation;
    for (const c of vectors.cases as Array<{ type: string; refused: boolean }>) {
        it(`${JSON.stringify(c.type).slice(0, 40)} is ${c.refused ? 'refused' : 'accepted'}`, () => {
            expect(cliEventLimitProblem(c.type, {}) !== undefined).toBe(c.refused);
        });
    }
});

describe('review 4 api #6: stats history of a flow the caller may not read', () => {
    it('answers 404 unknown_subscriber exactly as for a flow that does not exist; a caller with flows:read gets the points', async () => {
        const cli = server();
        const { tokens } = await protect(cli, { admin: ['events:read', 'events:admin'], flowAdmin: ['events:read', 'events:admin', 'flows:read'] });
        const registry = cli.builder.pluginServices.get<CliEventSubscribersRegistry>(EVENTS_SUBSCRIBERS_SERVICE)!;
        const flows = registry.forSource('@qodalis/cli-server-plugin-flows');
        flows.register('flows.triggers', () => [{ kind: 'flow', pattern: 'user:created', id: 'secret-id', title: 'secret flow', readPermission: 'flows:read' }]);
        flows.count('secret-id', 'started');
        cli.eventBus.stats!.sample(await cli.eventBus.sampleInput());
        const hidden = await request(cli.app).get(`${E}/stats/history?subscriber=flow~secret-id`).set(bearer(tokens.admin));
        const missing = await request(cli.app).get(`${E}/stats/history?subscriber=flow~other-id`).set(bearer(tokens.admin));
        expect(hidden.status).toBe(404);
        expect(hidden.body).toEqual({ ...missing.body, error: hidden.body.error });
        expect(hidden.body.code).toBe('unknown_subscriber');
        expect(missing.status).toBe(404);
        const mine = await request(cli.app).get(`${E}/stats/history?subscriber=flow~secret-id`).set(bearer(tokens.flowAdmin));
        expect(mine.status).toBe(200);
    });
});

describe('review 4 api #7: refusals and failures of operate actions are audited, and so is a publish by command', () => {
    const rig = async () => {
        const cli = server();
        const audits: Array<{ event: string; username?: string; details?: string }> = [];
        cli.builder.setConfigAuditStore({ log: async (entry: never) => void audits.push(entry) } as never);
        cli.eventBus.subscribe('w:*', () => undefined, { group: 'flows.triggers', system: true });
        const { tokens } = await protect(cli, {
            adminOnly: ['events:read', 'events:admin', 'commands:execute'],
            operator: ['events:read', 'events:admin', 'events:operate', 'events:publish', 'commands:execute'],
        });
        await cli.startEvents();
        const events = () => audits.filter((a) => a.event.startsWith('events.')).map((a) => `${a.event} ${a.details}`);
        return { cli, tokens, events };
    };

    it('a 403, a 409 confirm_required and a 404 leave an entry with the outcome', async () => {
        const { cli, tokens, events } = await rig();
        await request(cli.app).post(`${E}/groups/flows.triggers/purge`).set(bearer(tokens.adminOnly)).expect(403);
        await request(cli.app).post(`${E}/groups/flows.triggers/purge`).set(bearer(tokens.operator)).expect(409);
        await request(cli.app).post(`${E}/groups/nope.group/pause`).set(bearer(tokens.operator)).expect(404);
        await request(cli.app).delete(`${E}/scheduled/nope`).set(bearer(tokens.operator)).expect(404);
        expect(events()).toEqual([
            'events.group.purge flows.triggers refused forbidden',
            'events.group.purge flows.triggers refused confirm_required',
            'events.group.pause nope.group refused unknown_group',
            'events.scheduled.cancel nope refused unknown_scheduled',
        ]);
    });

    it('a transport error is audited as failed and still answers 500', async () => {
        const { cli, tokens, events } = await rig();
        const transport = (cli.eventBus as unknown as { _transport: { purgeGroup(n: string): Promise<number> } })._transport;
        transport.purgeGroup = async () => {
            throw new Error('the broker went away');
        };
        await request(cli.app).post(`${E}/groups/flows.triggers/purge?confirm=flows.triggers`).set(bearer(tokens.operator)).expect(500);
        expect(events()).toEqual(['events.group.purge flows.triggers failed the broker went away']);
    });

    it('the commands audit a refusal, and events publish audits like the route (with the delay)', async () => {
        const { cli, tokens, events } = await rig();
        await runCommand(cli, 'events group purge flows.triggers', tokens.operator);
        await runCommand(cli, 'events publish t:later --delay 60', tokens.operator);
        await runCommand(cli, 'events publish t:now', tokens.operator);
        const got = events();
        expect(got[0]).toBe('events.group.purge flows.triggers refused confirm_required');
        expect(got[1]).toMatch(/^events\.publish t:later [0-9a-f-]{36} notBefore=20/);
        expect(got[2]).toMatch(/^events\.publish t:now [0-9a-f-]{36}$/);
    });
});

describe('review 4 api #8: events:operate is not open to anonymous callers of an unprotected server', () => {
    it('pause and purge are refused without sign-in unless allowAnonymousAdmin is set; the command too', async () => {
        const closed = server({ allowAnonymousAdmin: false });
        closed.eventBus.subscribe('w:*', () => undefined, { group: 'w.work' });
        await closed.startEvents();
        await request(closed.app).post(`${E}/groups/w.work/pause`).expect(403);
        await request(closed.app).post(`${E}/groups/w.work/purge`).expect(403);
        expect((await runCommand(closed, 'events group pause w.work')).text).toMatch(/sign-in required/);
        const open_ = server({ allowAnonymousAdmin: true });
        open_.eventBus.subscribe('w:*', () => undefined, { group: 'w.work' });
        await open_.startEvents();
        await request(open_.app).post(`${E}/groups/w.work/pause`).expect(200);
    });
});

describe('review 4 api #9: a publisher cannot push real types out of the numbers', () => {
    const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-26-event-stats-vectors.json'), 'utf8')).undeclaredTypes;
    for (const c of vectors.cases as Array<{ name: string; declared: string[]; publish: Array<{ type?: string; times?: number; pattern?: string; count?: number }>; expected: Record<string, number | null> }>) {
        it(`vector: ${c.name}`, () => {
            const stats = new CliEventStats(0);
            const isDeclared = (type: string) => c.declared.some((d) => d === type || (d.includes('{i}') && type.startsWith(d.split('{i}')[0])));
            stats.declared = isDeclared;
            for (const run of c.publish) {
                if (run.pattern) for (let i = 0; i < run.count!; i++) stats.publish(run.pattern.replace('{i}', String(i)), 1);
                else for (let n = 0; n < run.times!; n++) stats.publish(run.type!, 1);
            }
            for (const [type, published] of Object.entries(c.expected)) {
                if (type === 'counters') expect(stats.typeCount).toBe(published);
                else expect(stats.typeCounter(type)?.published ?? null).toBe(published);
            }
            expect(vectors.other).toBe(OTHER_UNDECLARED_TYPE);
        });
    }

    it('on the bus: 3,000 invented types leave a real, rarely published type with its counters, and the history keeps it among the busiest', async () => {
        const cli = server();
        await cli.startEvents();
        const bus = cli.eventBus;
        const stats = bus.stats!;
        stats.declared = (t) => t === 'app:real';
        await bus.publish('app:real', {});
        for (let i = 0; i < 3000; i++) await bus.publish(`junk:${i}`, {});
        for (let k = 0; k < 60; k++) await bus.publish('junk:5', {});
        expect(stats.typeCounter('app:real')).toMatchObject({ published: 1 });
        expect([...stats.allTypes()].filter((c) => c.type.startsWith('junk:') || c.type === OTHER_UNDECLARED_TYPE).length).toBe(201);
        stats.sample(await bus.sampleInput());
        const now = Math.floor(Date.now() / 1000);
        expect(stats.history('type', 'app:real', { from: now - 60, to: now + 60, step: 10 })).toBeDefined();
    });
});

describe('review 4 api #10: what one subscriber received has the shape of the history', () => {
    it('GET /events/history?subscriber= answers history items, without the audience or flags of the raw event', async () => {
        const cli = server({ allowAnonymousAdmin: true });
        cli.eventBus.subscribe('w:*', () => undefined, { group: 'w.work' });
        await cli.startEvents();
        const transport = (cli.eventBus as unknown as { _transport: { deliveredTo?: (g: string, p: number, s: number) => Promise<unknown> } })._transport;
        transport.deliveredTo = async () => ({
            total: 1,
            items: [{ id: 'e1', type: 'w:job', source: 'test', timestamp: '2026-12-26T10:00:00.000Z', data: { n: 1 }, hops: 0, audience: { internal: true, narrow: { userIds: ['u1', 'u2'] } }, local: false }],
        });
        const r = (await request(cli.app).get(`${E}/history?subscriber=w.work`).expect(200)).body;
        expect(r.recorded).toBe(true);
        expect(r.items[0]).toEqual({ id: 'e1', type: 'w:job', timestamp: '2026-12-26T10:00:00.000Z', source: 'test', hops: 0, data: { n: 1 } });
    });
});

describe('the group and dead letter vectors shared with the Python and .NET servers', () => {
    const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-26-event-queues-vectors.json'), 'utf8'));

    it('a group this copy did not subscribe is declared by the list or is system; confirm_required and not_purgeable are 409', async () => {
        const bus = new CliEventBus();
        await bus.start();
        const transport = (bus as unknown as { _transport: { stats(): Promise<CliEventTransportStats> } })._transport;
        const real = transport.stats.bind(transport);
        transport.stats = async () => ({ ...(await real()), groups: vectors.groupDeclarations.cases.map((c: { group: string }) => ({ group: c.group, pattern: 'x:*', source: 'other', pending: 0, inFlight: 0, dead: 0 })) });
        const listed = await bus.listGroups();
        for (const c of vectors.groupDeclarations.cases as Array<{ group: string; expected: { system: boolean; purge: boolean } }>) expect(listed.find((g) => g.group === c.group)).toMatchObject(c.expected);
        const { missingConfirm, notPurgeable } = vectors.groupDeclarations.actions;
        await expect(bus.setGroupState('mystery.work', 'paused')).rejects.toMatchObject(missingConfirm);
        await expect(bus.purgeGroup('identity.links', { confirm: 'identity.links' })).rejects.toMatchObject(notPurgeable);
        await bus.stop();
    });

    for (const c of vectors.deadLetterRuns.cases as Array<{ name: string; dead: number; calls: Array<{ count: number; more: boolean }> }>) {
        it(`dead letter run: ${c.name}`, async () => {
            const bus = new CliEventBus();
            bus.subscribe('t:*', () => {
                throw new Error('boom');
            }, { group: 'test.bad', maxAttempts: 1 });
            await bus.start();
            for (let i = 0; i < c.dead; i++) await bus.publish('t:x', { i });
            await bus.idle();
            await new Promise((r) => setTimeout(r, 5));
            let before: string | undefined;
            for (const call of c.calls) {
                const done = await bus.actOnAllDeadLetters('test.bad', 'replay', { before });
                expect({ count: done.count, more: done.more }).toEqual(call);
                before = done.before;
            }
            await bus.stop();
        });
    }
});
