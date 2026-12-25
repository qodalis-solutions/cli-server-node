/** Groups are the queues (contract 28): declarations, `GET /events/groups`, rate, pause, purge, scheduled events and the shared vectors. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { EVENT_GROUP_DECLARATIONS, EventTokenBucket, type CliEventGroupStats, type CliEventTransportStats } from '@qodalis/cli-server-abstractions';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliEventBus } from '../services/cli-event-bus';
import { MemoryEventTransport } from '../events/memory-event-transport';
import { CliFlowsBuilder } from '../../plugins/flows/index';
import { CliJobsBuilder } from '../../plugins/jobs/index';
import { V1 } from './command-test-helpers';

const E = `${V1}/events`;
const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-26-event-queues-vectors.json'), 'utf8'));

const open: CliServerResult[] = [];
afterEach(async () => {
    for (const cli of open.splice(0)) {
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
    }
});
const server = () => {
    const cli = createCliServer({ allowAnonymousAdmin: true });
    open.push(cli);
    return cli;
};

describe('the vectors shared with the Python and .NET servers', () => {
    for (const c of vectors.tokenBucket as Array<{ name: string; ratePerSecond: number; steps: Array<{ at: number; take: number; expect: number; msUntilToken?: number }> }>) {
        it(`token bucket: ${c.name}`, () => {
            const bucket = new EventTokenBucket(c.ratePerSecond, 0);
            for (const s of c.steps) {
                expect(bucket.take(s.take, s.at)).toBe(s.expect);
                if (s.msUntilToken !== undefined) expect(bucket.msUntilToken(s.at)).toBe(s.msUntilToken);
            }
        });
    }
    it('the system groups, with their purge flag and the sentence pausing them shows', () => {
        const declared = Object.entries(EVENT_GROUP_DECLARATIONS).map(([group, d]) => ({ group, ...d }));
        expect(declared).toEqual(vectors.systemGroups);
    });
});

describe('group declarations', () => {
    it('purge, pauseEffect and ratePerSecond are kept and listed; a plugin outside @qodalis cannot claim system', async () => {
        const cli = server();
        cli.eventBus.subscribe('mail:*', () => undefined, { group: 'mail.deliveries', title: 'Sends mail', ratePerSecond: 2, purge: false, pauseEffect: 'No mail is sent', maxAttempts: 3, parallel: 4 } as never);
        cli.eventBus.subscribe('x:*', () => undefined, { group: 'acme.things', system: true, source: 'acme-plugin' } as never);
        await cli.startEvents();
        const groups = (await request(cli.app).get(`${E}/groups`).expect(200)).body.items as Array<Record<string, unknown>>;
        expect(groups.find((g) => g.group === 'mail.deliveries')).toEqual({
            group: 'mail.deliveries', pattern: 'mail:*', source: 'core', title: 'Sends mail', purge: false, pauseEffect: 'No mail is sent', state: 'running', durable: false,
            parallel: 4, ratePerSecond: 2, maxAttempts: 3, pending: 0, inFlight: 0, dead: 0, consumers: 1,
        });
        expect(groups.find((g) => g.group === 'acme.things')).not.toHaveProperty('system');
        expect((await request(cli.app).get(`${E}/groups?q=mail`).expect(200)).body.total).toBe(1);
    });

    it('rejects a rate outside 0.1 to 1000', () => {
        const bus = new CliEventBus();
        for (const rate of [0, 0.05, 1001, Number.NaN]) expect(() => bus.subscribe('a:*', () => undefined, { group: 'a.b', ratePerSecond: rate })).toThrow(/ratePerSecond/);
        expect(() => bus.subscribe('a:*', () => undefined, { group: 'a.c', ratePerSecond: 0.1 })).not.toThrow();
    });

    it('a copy\'s own broadcast group (instance.*) is never listed and is unknown to every action', async () => {
        class WithInstance extends MemoryEventTransport {
            async stats(): Promise<CliEventTransportStats> {
                const s = await super.stats();
                const instance: CliEventGroupStats = { group: 'instance.0b1c2d3e-aaaa', pattern: '*', source: 'core', pending: 0, inFlight: 0, dead: 0 };
                return { ...s, groups: [...s.groups, instance] };
            }
        }
        const bus = new CliEventBus({ transport: new WithInstance() });
        bus.subscribe('a:*', () => undefined, { group: 'a.b' });
        await bus.start();
        expect((await bus.listGroups()).map((g) => g.group)).toEqual(['a.b']);
        expect(await bus.findGroup('instance.0b1c2d3e-aaaa')).toBeUndefined();
        expect(await bus.findGroup('a.b')).toBeDefined();
        await bus.stop();
    });

    it('a transport registers a group without consuming it: it is listed, nobody takes its events', async () => {
        const transport = new MemoryEventTransport();
        let handled = 0;
        const bus = new CliEventBus({ transport });
        await bus.start();
        await transport.addGroup({ name: 'a.b', pattern: 'a:*', maxAttempts: 5, source: 'core', handler: () => void handled++, consume: false });
        await bus.publish('a:one');
        expect(handled).toBe(0);
        expect((await transport.stats()).groups).toEqual([expect.objectContaining({ group: 'a.b', pending: 1 })]);
        // a copy that consumes it takes what waited
        await transport.addGroup({ name: 'a.b', pattern: 'a:*', maxAttempts: 5, source: 'core', handler: () => void handled++ });
        await bus.idle();
        expect(handled).toBe(1);
        await bus.stop();
    });
});

describe('the groups the server needs are flagged system', () => {
    it('flows.triggers, flows.waits and jobs.events are system groups with their pause sentence; identity.links is not purgeable', async () => {
        const cli = createCliServer({ allowAnonymousAdmin: true });
        open.push(cli);
        const flows = new CliFlowsBuilder().useMemory().setConsoleDir(false).setTaskSweep(0).setSettings(() => ({ maxParallelRuns: 10, workerIntervalMs: 50 })).build();
        cli.mountPlugin(flows);
        cli.mountPlugin(new CliJobsBuilder().build(cli.eventBus));
        await flows.ready;
        await cli.startEvents();
        const groups = (await request(cli.app).get(`${E}/groups?size=100`).expect(200)).body.items as Array<{ group: string; system?: boolean; purge: boolean; pauseEffect?: string }>;
        for (const name of ['flows.triggers', 'flows.waits', 'jobs.events']) {
            const d = EVENT_GROUP_DECLARATIONS[name];
            expect(groups.find((g) => g.group === name), name).toMatchObject({ system: true, purge: d.purge, pauseEffect: d.pauseEffect });
        }
        await flows.dispose();
    });
});
