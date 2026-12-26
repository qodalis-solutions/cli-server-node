/** Contract 3A.1: declarations decide audience, ownership, locality, wire data and triggering. */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import {
    audienceAllows,
    checkEventTrigger,
    cliEventBusWithSource,
    eventFields,
    limitWireData,
    MAX_EVENT_HOPS,
    MAX_WIRE_DATA_BYTES,
    type CliEvent,
    type CliEventDeclaration,
} from '@qodalis/cli-server-abstractions';
import { CliEventBus } from '../services/cli-event-bus';
import { CliEventCatalog } from '../events/cli-event-catalog';
import { CORE_EVENT_DECLARATIONS } from '../events/core-event-declarations';
import { ADMIN_EVENTS } from '../../plugins/admin/events';
import { AUDIT_EVENTS } from '../../plugins/audit/events';
import { DATABASES_EVENTS } from '../../plugins/databases/events';
import { DOCKER_EVENTS } from '../../plugins/docker/events';
import { FLOWS_EVENTS } from '../../plugins/flows/events';
import { JOBS_EVENTS, JOB_DEFINITION_EVENTS } from '../../plugins/jobs/events';
import { MESSAGING_EVENTS } from '../../plugins/messaging/events';
import { REPORTS_EVENTS } from '../../plugins/reports/events';
import { TASKS_EVENTS } from '../../plugins/tasks/events';
import { USERS_EVENTS } from '../../plugins/users/events';

const decl = (type: string, extra: Partial<CliEventDeclaration> = {}): CliEventDeclaration => ({ type, description: type, group: 'T', ...extra });

function setup(source: string, declarations: CliEventDeclaration[], warn: (m: string) => void = () => undefined) {
    const catalog = new CliEventCatalog(warn);
    catalog.add(source, declarations);
    const bus = new CliEventBus({ catalog: () => catalog });
    const events: CliEvent[] = [];
    bus.subscribe('*', (e) => void events.push(e));
    return { catalog, bus, events };
}

describe('audience comes from the declaration', () => {
    it('an undeclared type is internal', async () => {
        const { bus, events } = setup('p', []);
        await bus.publish('x:y', {}, { permission: 'whatever' });
        expect(events[0].audience).toEqual({ internal: true });
    });

    it('each kind resolves onto the event; the publisher only supplies the user', async () => {
        const { bus, events } = setup('core', [
            decl('a:perm', { audience: { permission: 'a:read' } }),
            decl('a:user', { audience: { user: true } }),
            decl('a:both', { audience: { permission: 'a:read', user: true } }),
            decl('a:auth', { audience: 'authenticated' }),
            decl('a:int', { audience: 'internal' }),
        ]);
        await bus.publish('a:perm', {}, { userId: 'u1' });
        await bus.publish('a:user', {}, { userId: 'u1' });
        await bus.publish('a:both', {}, { userId: 'u1' });
        await bus.publish('a:auth', {}, { userId: 'u1' });
        await bus.publish('a:int', {}, { userId: 'u1' });
        // a publisher's userId narrows a permission type (a:perm); for a `user` declaration it is the user
        expect(events.map((e) => e.audience)).toEqual([{ permission: 'a:read', narrow: { userId: 'u1' } }, { userId: 'u1' }, { permission: 'a:read', userId: 'u1' }, { authenticated: true, narrow: { userId: 'u1' } }, { internal: true }]);
    });

    it('audienceAllows: internal never; authenticated needs a principal when sign-in is required', () => {
        const principal = { userId: 'u1', can: (p: string) => p === 'a:read' };
        expect(audienceAllows({ internal: true }, principal, true)).toBe(false);
        expect(audienceAllows({ authenticated: true }, principal, true)).toBe(true);
        expect(audienceAllows({ authenticated: true }, undefined, true)).toBe(false);
        expect(audienceAllows({ authenticated: true }, undefined, false)).toBe(true);
        expect(audienceAllows({ permission: 'a:read' }, principal, true)).toBe(true);
        expect(audienceAllows({ permission: 'b:read' }, principal, true)).toBe(false);
        expect(audienceAllows({ userId: 'u1' }, principal, true)).toBe(true);
        expect(audienceAllows({ userId: 'u2' }, principal, true)).toBe(false);
    });
});

describe('ownership and source', () => {
    it('a plugin view stamps its own id and cannot name another source', async () => {
        const { bus, events } = setup('@x/p', [decl('p:done')]);
        const view = cliEventBusWithSource(bus, '@x/p');
        await view.publish('p:done', {}, undefined, { source: 'other' });
        expect(events[0].source).toBe('@x/p');
    });

    it('a plugin cannot publish a type another plugin declared', async () => {
        const { bus, events } = setup('@x/p', [decl('p:done')]);
        const view = cliEventBusWithSource(bus, '@x/other');
        await view.publish('p:done');
        expect(events).toHaveLength(0);
    });

    it('a type that is not publishable is refused for the manual source; a publishable one is accepted', async () => {
        const { bus, events } = setup('@x/p', [decl('p:closed'), decl('p:open', { publishable: true })]);
        await cliEventBusWithSource(bus, 'manual').publish('p:closed');
        await cliEventBusWithSource(bus, 'manual').publish('p:open');
        expect(events.map((e) => e.type)).toEqual(['p:open']);
    });

    it('the host bus (source core) may publish plugin types', async () => {
        const { bus, events } = setup('@x/p', [decl('p:done')]);
        await bus.publish('p:done');
        expect(events).toHaveLength(1);
    });

    it('trust lets one source publish a core type', async () => {
        const { bus, events } = setup('core', [decl('c:changed', { audience: 'authenticated' })]);
        bus.trust('@x/admin', ['c:changed']);
        await cliEventBusWithSource(bus, '@x/admin').publish('c:changed');
        await cliEventBusWithSource(bus, '@x/other').publish('c:changed');
        expect(events).toHaveLength(1);
    });
});

describe('chains', () => {
    it('an event published from a handler carries causation, correlation and hops+1', async () => {
        const { bus, events } = setup('core', [decl('c:a', { audience: 'authenticated' }), decl('c:b', { audience: 'authenticated' })]);
        bus.subscribe('c:a', async () => void (await bus.publish('c:b')));
        await bus.publish('c:a');
        const [a, b] = events;
        expect(a.hops).toBe(0);
        expect(b.causationId).toBe(a.id);
        expect(b.correlationId).toBe(a.id);
        expect(b.hops).toBe(1);
    });

    it('a chain longer than 16 hops stops', async () => {
        const { bus, events } = setup('core', [decl('c:loop', { audience: 'authenticated' })]);
        bus.subscribe('c:loop', async () => void (await bus.publish('c:loop')));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        await bus.publish('c:loop');
        warn.mockRestore();
        expect(events.length).toBe(MAX_EVENT_HOPS + 1);
        expect(Math.max(...events.map((e) => e.hops ?? 0))).toBe(MAX_EVENT_HOPS);
    });
});

describe('local', () => {
    it('a local declaration marks the event local; a publish can mark one too', async () => {
        const { bus, events } = setup('core', [decl('c:l', { local: true, audience: 'authenticated' }), decl('c:n', { audience: 'authenticated' })]);
        await bus.publish('c:l');
        await bus.publish('c:n');
        await bus.publish('c:n', {}, undefined, { local: true });
        expect(events.map((e) => !!e.local)).toEqual([true, false, true]);
    });
});

describe('data on the wire', () => {
    const schema = eventFields('a', 'b');
    it('only the fields of the schema leave', () => {
        expect(limitWireData(schema, { a: 1, b: 2, secret: 3 })).toEqual({ a: 1, b: 2 });
    });
    it('more than 16 KB becomes {truncated:true}', () => {
        expect(MAX_WIRE_DATA_BYTES).toBe(16384);
        expect(limitWireData(schema, { a: 'x'.repeat(MAX_WIRE_DATA_BYTES + 1) })).toEqual({ truncated: true });
    });
});

describe('legacy declarations', () => {
    it('permission "x" is audience {permission:"x"}, with one warning per plugin', () => {
        const warn = vi.fn();
        const { catalog } = setup('@x/old', [decl('o:a', { permission: 'x:read', schema: eventFields('a') }), decl('o:b', { permission: 'x:read', schema: eventFields('a') })], warn);
        expect(catalog.find('o:a')!.audience).toEqual({ permission: 'x:read' });
        expect(warn).toHaveBeenCalledTimes(1);
    });
    it('no audience at all is internal', () => {
        const warn = vi.fn();
        const { catalog } = setup('@x/old', [decl('o:c', { schema: eventFields('a') })], warn);
        expect(catalog.find('o:c')!.audience).toBe('internal');
        expect(warn).toHaveBeenCalledTimes(1);
    });
});

describe('triggers', () => {
    const catalog = new CliEventCatalog();
    catalog.add('s', [
        decl('t:ok', { audience: 'authenticated' }),
        decl('t:no', { audience: 'authenticated', triggers: false }),
        decl('t:perm', { audience: { permission: 'secret:read' } }),
        decl('t:user', { audience: { user: true } }),
        decl('t:internal', { audience: 'internal' }),
    ]);
    const holds = (...p: string[]) => (x: string) => p.includes(x);
    it('triggers:false is event_not_triggerable', () => expect(checkEventTrigger(catalog.find('t:no'), holds())?.code).toBe('event_not_triggerable'));
    it('a user-only type is event_not_triggerable', () => expect(checkEventTrigger(catalog.find('t:user'), holds())?.code).toBe('event_not_triggerable'));
    it('a permission type needs the permission: event_permission', () => {
        expect(checkEventTrigger(catalog.find('t:perm'), holds())?.code).toBe('event_permission');
        expect(checkEventTrigger(catalog.find('t:perm'), holds('secret:read'))).toBeNull();
    });
    it('an ordinary type and an undeclared one are fine', () => {
        expect(checkEventTrigger(catalog.find('t:ok'), holds())).toBeNull();
        expect(checkEventTrigger(undefined, holds())).toBeNull();
    });
});

describe('the catalog covers every type the code publishes', () => {
    const all = new CliEventCatalog();
    const sets: Array<[string, readonly CliEventDeclaration[]]> = [
        ['core', CORE_EVENT_DECLARATIONS],
        ['admin', ADMIN_EVENTS],
        ['audit', AUDIT_EVENTS],
        ['databases', DATABASES_EVENTS],
        ['docker', DOCKER_EVENTS],
        ['flows', FLOWS_EVENTS],
        ['jobs', [...JOBS_EVENTS, ...JOB_DEFINITION_EVENTS]],
        ['messaging', MESSAGING_EVENTS],
        ['reports', REPORTS_EVENTS],
        ['tasks', TASKS_EVENTS],
        ['users', USERS_EVENTS],
    ];
    for (const [source, list] of sets) all.add(source, [...list]);

    const walk = (dir: string, out: string[] = []): string[] => {
        for (const name of readdirSync(dir)) {
            if (['node_modules', 'dist', '__tests__', 'test', 'scripts'].includes(name)) continue;
            const full = join(dir, name);
            if (statSync(full).isDirectory()) walk(full, out);
            else if (full.endsWith('.ts') && !full.endsWith('.d.ts')) out.push(full);
        }
        return out;
    };

    it('every literal type passed to publish is declared with an audience and a schema', () => {
        const root = join(__dirname, '..', '..');
        const files = [...walk(join(root, 'src')), ...walk(join(root, 'plugins'))];
        const found = new Map<string, string>();
        for (const file of files) {
            const text = readFileSync(file, 'utf8');
            for (const m of text.matchAll(/\.publish\(\s*\n?\s*'([a-zA-Z][\w.-]*:[\w.:-]+)'/g)) found.set(m[1], file);
        }
        expect(found.size).toBeGreaterThan(5);
        const undeclared = [...found].filter(([type]) => !all.find(type)).map(([type, file]) => `${type} (${file.replace(root, '')})`);
        expect(undeclared).toEqual([]);
        for (const [type] of found) {
            const entry = all.find(type)!;
            expect(entry.audience, type).toBeDefined();
            if (entry.audience !== 'internal') expect(entry.schema, `${type} has a schema`).toBeDefined();
        }
    });

    it('every declaration of this repository has a real schema (internal ones need none)', () => {
        const without = sets.flatMap(([source, list]) => list.filter((d) => d.audience !== 'internal' && !d.schema).map((d) => `${source}: ${d.type}`));
        expect(without).toEqual([]);
    });

    it('every property of every schema has a JSON Schema type (written, or taken from the sample)', () => {
        const catalog = new CliEventCatalog();
        for (const [source, list] of sets) catalog.add(source, list);
        const untyped = catalog.all().flatMap((e) => Object.entries(((e.schema as { properties?: Record<string, { type?: unknown }> } | undefined)?.properties) ?? {}).filter(([, def]) => !def || typeof def.type !== 'string').map(([key]) => `${e.type}.${key}`));
        expect(untyped).toEqual([]);
    });

    it('the types published through constants and computed names are declared', () => {
        for (const type of ['config:changed', 'notification:changed', 'server:restarting', 'server:restart-required', 'console:extensions-changed', 'dashboard:extensions-changed', 'docker:operation', 'databases:migration-run', 'reports:export-ready', 'reports:export-failed', 'reports:source-error', 'flow:source-error', 'job:source-error', 'job:created', 'job:updated', 'job:deleted', 'job:started', 'job:completed', 'job:failed', 'user:created', 'group:created', 'token:created', 'session-kicked', 'log:entry', 'audit:recorded', 'command:executed', 'fs:changed', 'messaging:status']) {
            expect(all.find(type), type).toBeDefined();
        }
    });
});
