import { describe, expect, it } from 'vitest';
import { InMemoryConfigStore, cloudEventToEvent, readUpgraded } from '@qodalis/server-abstractions';
import { decodeEvent } from '@qodalis/server-plugin-events-rabbitmq';

const doc = (source: string) => ({ specversion: '1.0', id: 'e1', type: 'demo:ping', source, time: '2026-12-01T00:00:00.000Z', data: { a: 1 } });

describe('event sources stored by 3.0.0', () => {
    it('a message with source "qcli/x" is read as the event of source "x"; "qd/x" as before; an empty or foreign source is refused', () => {
        expect(cloudEventToEvent(doc('qcli/x'))).toMatchObject({ ok: true, event: { source: 'x', type: 'demo:ping' } });
        expect(cloudEventToEvent(doc('qd/x'))).toMatchObject({ ok: true, event: { source: 'x' } });
        expect(cloudEventToEvent(doc('qcli/')).ok).toBe(false);
        expect(cloudEventToEvent(doc('other/x')).ok).toBe(false);
        expect(decodeEvent(Buffer.from(JSON.stringify(doc('qcli/x'))))?.source).toBe('x');
    });
});

describe('provider ids stored by 3.0.0', () => {
    it('a section under qcli.secrets is read under qd.secrets and copied once; the old values stay', async () => {
        const store = new InMemoryConfigStore();
        await store.write('qcli.secrets', 'secrets', { keepVersions: 4 }, 0);
        const first = await readUpgraded(store, 'qd.secrets', 'secrets');
        expect(first.values).toEqual({ keepVersions: 4 });
        expect((await store.read('qd.secrets', 'secrets')).values).toEqual({ keepVersions: 4 });
        expect((await store.read('qcli.secrets', 'secrets')).values).toEqual({ keepVersions: 4 });
        // changed later under the new id: the old copy is not read again
        await store.write('qd.secrets', 'secrets', { keepVersions: 9 }, first.version);
        expect((await readUpgraded(store, 'qd.secrets', 'secrets')).values).toEqual({ keepVersions: 9 });
    });

    it('connections and data-sources have the same rule; another provider is untouched', async () => {
        const store = new InMemoryConfigStore();
        await store.write('qcli.connections', 'c', { x: 1 }, 0);
        await store.write('qcli.data-sources', 'd', { y: 2 }, 0);
        await store.write('qcli.other', 'o', { z: 3 }, 0);
        expect((await readUpgraded(store, 'qd.connections', 'c')).values).toEqual({ x: 1 });
        expect((await readUpgraded(store, 'qd.data-sources', 'd')).values).toEqual({ y: 2 });
        expect((await readUpgraded(store, 'qd.other', 'o')).values).toEqual({});
    });
});
