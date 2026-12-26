/** Review 4 of the HTTP API, commands, permissions and what answers reveal (contract 30). */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { CliEventBus } from '../services/cli-event-bus';
import { EventWaiters } from '../../plugins/flows/wait-for-event';
import type { CliEventTransportStats } from '@qodalis/cli-server-abstractions';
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

describe('review 4 api #2: the scheduled list is seen like the history', () => {
    it('a reader with events:read only does not see internal rows; total counts what is left; admin sees all with requestedBy', async () => {
        const cli = server();
        const { tokens } = await protect(cli, { reader: ['events:read', 'commands:execute'], pub: ['events:read', 'events:publish'], admin: ['events:read', 'events:admin', 'events:operate', 'commands:execute'] });
        await cli.startEvents();
        await cli.eventBus.publishChecked('secret:payroll-run', { amount: 1 }, undefined, { notBefore: later(), correlationId: 'corr-hr-42' });
        await request(cli.app).post(`${E}/types`).set(bearer(tokens.root)).send({ type: 'app:note', description: 'n', audience: 'authenticated', publishable: true }).expect(201);
        await request(cli.app).post(`${E}/publish`).set(bearer(tokens.pub)).send({ type: 'app:note', data: { a: 1 }, delaySeconds: 3600 }).expect(201);
        const reader = (await request(cli.app).get(`${E}/scheduled`).set(bearer(tokens.reader)).expect(200)).body;
        expect(reader.total).toBe(1);
        expect(reader.items.map((i: { type: string }) => i.type)).toEqual(['app:note']);
        expect(JSON.stringify(reader)).not.toContain('corr-hr-42');
        expect(reader.items[0]).not.toHaveProperty('requestedBy');
        const admin = (await request(cli.app).get(`${E}/scheduled`).set(bearer(tokens.admin)).expect(200)).body;
        expect(admin.total).toBe(2);
        expect(admin.items.find((i: { type: string }) => i.type === 'app:note').requestedBy).toBe('pub');
        const cmd = await runCommand(cli, 'events scheduled --json', tokens.reader);
        expect(cmd.text).not.toContain('secret:payroll-run');
        expect(cmd.text).toContain('app:note');
    });

    it('paging happens after the filter: size 1 for a reader with three hidden rows', async () => {
        const cli = server({ allowAnonymousAdmin: false });
        const { tokens } = await protect(cli, { reader: ['events:read'] });
        await cli.startEvents();
        for (let i = 0; i < 3; i++) await cli.eventBus.publishChecked('secret:x', { i }, undefined, { notBefore: later() });
        const r = (await request(cli.app).get(`${E}/scheduled?page=1&size=1`).set(bearer(tokens.reader)).expect(200)).body;
        expect(r).toEqual({ total: 0, items: [] });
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
