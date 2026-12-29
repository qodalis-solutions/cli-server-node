import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { InMemoryConfigStore, JsonFileConfigStore, readUpgraded, renameRemovedPermissions } from '@qodalis/server-abstractions';

describe('provider ids stored by 3.0.0', () => {
    it('a section under qcli.secrets moves to qd.secrets once and the old values are removed', async () => {
        const store = new InMemoryConfigStore();
        await store.write('qcli.secrets', 'secrets', { keepVersions: 4 }, 0);
        const first = await readUpgraded(store, 'qd.secrets', 'secrets');
        expect(first.values).toEqual({ keepVersions: 4 });
        expect((await store.read('qd.secrets', 'secrets')).values).toEqual({ keepVersions: 4 });
        expect((await store.read('qcli.secrets', 'secrets')).values).toEqual({});
        // changed later under the new id
        await store.write('qd.secrets', 'secrets', { keepVersions: 9 }, first.version);
        expect((await readUpgraded(store, 'qd.secrets', 'secrets')).values).toEqual({ keepVersions: 9 });
    });

    it('a failed write under the new id (not a conflict) keeps the old section, returns its values and the next read retries', async () => {
        const store = new InMemoryConfigStore();
        await store.write('qcli.secrets', 'secrets', { keepVersions: 4 }, 0);
        const realWrite = store.write.bind(store);
        let failures = 1;
        store.write = (async (...args: Parameters<typeof realWrite>) => {
            if (failures-- > 0) throw new Error('redis unavailable');
            return realWrite(...args);
        }) as typeof store.write;
        const first = await readUpgraded(store, 'qd.secrets', 'secrets');
        expect(first.values).toEqual({ keepVersions: 4 });
        expect((await store.read('qcli.secrets', 'secrets')).values).toEqual({ keepVersions: 4 });
        expect((await store.read('qd.secrets', 'secrets')).values).toEqual({});
        const second = await readUpgraded(store, 'qd.secrets', 'secrets');
        expect(second.values).toEqual({ keepVersions: 4 });
        expect((await store.read('qd.secrets', 'secrets')).values).toEqual({ keepVersions: 4 });
        expect((await store.read('qcli.secrets', 'secrets')).values).toEqual({});
    });

    it('when both ids hold the section the new value wins and the old one is removed', async () => {
        const store = new InMemoryConfigStore();
        await store.write('qcli.secrets', 'secrets', { keepVersions: 4, old: true }, 0);
        await store.write('qd.secrets', 'secrets', { keepVersions: 7 }, 0);
        expect((await readUpgraded(store, 'qd.secrets', 'secrets')).values).toEqual({ keepVersions: 7 });
        expect((await store.read('qcli.secrets', 'secrets')).values).toEqual({});
    });

    it('connections and data-sources have the same rule; another provider is untouched', async () => {
        const store = new InMemoryConfigStore();
        await store.write('qcli.connections', 'c', { x: 1 }, 0);
        await store.write('qcli.data-sources', 'd', { y: 2 }, 0);
        await store.write('qcli.other', 'o', { z: 3 }, 0);
        expect((await readUpgraded(store, 'qd.connections', 'c')).values).toEqual({ x: 1 });
        expect((await readUpgraded(store, 'qd.data-sources', 'd')).values).toEqual({ y: 2 });
        expect((await readUpgraded(store, 'qd.other', 'o')).values).toEqual({});
        expect((await store.read('qcli.other', 'o')).values).toEqual({ z: 3 });
    });
});

describe('removed permission names stored by 3.0.0', () => {
    it('only the keys permission and permissions are renamed, deep in a value; other strings stay as written', () => {
        expect(
            renameRemovedPermissions({ permissions: ['dashboard:install', 'x'], b: { permission: 'dashboard:*', note: 'dashboard:install', list: ['dashboard:install'] }, c: 'dashboard:install' }),
        ).toEqual({ permissions: ['console:install', 'x'], b: { permission: 'console:*', note: 'dashboard:install', list: ['dashboard:install'] }, c: 'dashboard:install' });
    });

    it('a config file written by 3.0.0 reads them under the new names', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qd-cfg-'));
        const file = path.join(dir, 'config.json');
        fs.writeFileSync(file, JSON.stringify({ admin: { console: { version: 2, values: { permissions: ['dashboard:install'] } } } }));
        const store = new JsonFileConfigStore(file);
        expect((await store.read('admin', 'console')).values).toEqual({ permissions: ['console:install'] });
        fs.rmSync(dir, { recursive: true, force: true });
    });
});
