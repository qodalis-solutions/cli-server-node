/** The declared audience is applied by the copy that delivers, from its own catalog (contract 21.1). */
import { describe, it, expect } from 'vitest';
import { eventFields, createCliEvent, resolveEventAudience, type CliEvent } from '@qodalis/cli-server-abstractions';
import request from 'supertest';
import { CliEventBus } from '../services/cli-event-bus';
import { CustomEventTypes } from '../events/custom-event-types';
import { createCliServer } from '../create-cli-server';
import { V1 } from './command-test-helpers';
import { CliEventCatalog } from '../events/cli-event-catalog';

function copy(audience: unknown) {
    const catalog = new CliEventCatalog();
    if (audience !== undefined) catalog.add('test', [{ type: 'app:paid', description: 'paid', group: 'Test', audience: audience as never, schema: eventFields('n') }]);
    const bus = new CliEventBus({ catalog: () => catalog } as never);
    const seen: CliEvent[] = [];
    bus.subscribe('*', (e) => void seen.push(e));
    const arrive = (event: CliEvent) => (bus as unknown as { _deliverFromOtherCopy(e: CliEvent): Promise<void> })._deliverFromOtherCopy(event);
    return { catalog, bus, seen, arrive };
}
const publishedElsewhere = (declared: unknown, published?: Record<string, unknown>): CliEvent => {
    const event = createCliEvent('app:paid', { n: 1 });
    event.source = 'custom';
    event.audience = resolveEventAudience(declared as never, published as never);
    return event;
};

describe('an event from another copy', () => {
    it('is delivered to the audience this copy declares: a type narrowed here is narrowed here, whatever the publisher believed', async () => {
        const here = copy({ permission: 'orders:read' });
        await here.arrive(publishedElsewhere('authenticated'));
        expect(here.seen[0].audience).toEqual({ permission: 'orders:read' });
    });

    it('a type deleted here is internal here', async () => {
        const here = copy(undefined);
        await here.arrive(publishedElsewhere('authenticated'));
        expect(here.seen[0].audience).toEqual({ internal: true });
    });

    it('the publisher\'s narrowing still travels (users, permission, an empty list)', async () => {
        const here = copy('authenticated');
        await here.arrive(publishedElsewhere('authenticated', { userIds: ['u1', 'u2'] }));
        await here.arrive(publishedElsewhere('authenticated', { userId: 'u3' }));
        await here.arrive(publishedElsewhere('authenticated', { userIds: [] }));
        expect(here.seen.map((e) => e.audience.narrow)).toEqual([{ userIds: ['u1', 'u2'] }, { userId: 'u3' }, { userIds: [] }]);
    });

    it('a { user: true } type keeps the publisher\'s user', async () => {
        const here = copy({ user: true });
        await here.arrive(publishedElsewhere({ user: true }, { userId: 'u9' }));
        expect(here.seen[0].audience).toEqual({ userId: 'u9' });
    });
});

describe('custom types reach every copy (21.1)', () => {
    /** One config store two copies share (the shared database of a deployment). */
    const sharedStore = () => {
        const values: Record<string, unknown> = {};
        return {
            read: async () => ({ values: { ...values } }),
            write: async (_p: string, _s: string, patch: Record<string, unknown>) => {
                for (const [k, v] of Object.entries(patch)) if (v === null) delete values[k];
                else values[k] = v;
            },
        };
    };
    const body = { type: 'app:order.paid', description: 'Paid', audience: 'authenticated', schema: { type: 'object', properties: { id: { type: 'string' } } } };

    it('a type created, narrowed and deleted on one copy is created, narrowed and deleted on the other when it reloads', async () => {
        const store = sharedStore();
        const a = { catalog: new CliEventCatalog() };
        const b = { catalog: new CliEventCatalog() };
        const typesA = new CustomEventTypes(a.catalog, () => store as never);
        const typesB = new CustomEventTypes(b.catalog, () => store as never);
        await typesA.create(body, 'ann');
        await typesB.load();
        expect(b.catalog.find('app:order.paid')?.audience).toBe('authenticated');
        await typesA.update('app:order.paid', { ...body, audience: 'orders:read' }, 'ann');
        await typesB.load();
        expect(b.catalog.find('app:order.paid')?.audience).toEqual({ permission: 'orders:read' });
        await typesA.remove('app:order.paid', 'ann');
        await typesB.load();
        expect(b.catalog.find('app:order.paid')).toBeUndefined();
    });

    it('a change announces events:types-changed, and the server reads the types again when it arrives (and not the plugins\' own types)', async () => {
        const cli = createCliServer({ allowAnonymousAdmin: true });
        const catalog = cli.builder.pluginServices.get<CliEventCatalog>('events.catalog');
        await cli.builder.config.ready();
        const seen: string[] = [];
        cli.eventBus.subscribe('events:types-changed', () => void seen.push('changed'));
        await request(cli.app).post(`${V1}/events/types`).send(body).expect(201);
        expect(seen).toEqual(['changed']);
        // Another copy wrote the store; its announcement arrives here
        const store = cli.builder.config.registry.defaultStore;
        await store.write('events', 'types', { 'app:other': { type: 'app:other', description: 'x', group: 'Custom', audience: 'internal', publishable: true } as never });
        expect(catalog.find('app:other')).toBeUndefined();
        await cli.eventBus.publish('events:types-changed', {});
        await new Promise((r) => setTimeout(r, 50));
        expect(catalog.find('app:other')).toBeDefined();
        expect(catalog.find('events:types-changed')?.audience).toBe('internal');
        expect(catalog.find('config:changed')).toBeDefined();
        // internal, not triggerable, and out of the history
        expect(cli.eventBus.history().some((e) => e.type === 'events:types-changed')).toBe(false);
    });
});
