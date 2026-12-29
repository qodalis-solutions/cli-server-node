import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { InMemoryConfigStore, JsonFileConfigStore, readUpgraded, renameRemovedPermissions } from '@qodalis/server-abstractions';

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

describe('removed permission names stored by 3.0.0', () => {
    it('dashboard:install and dashboard:* are read as console:install and console:*, deep in a value; other strings stay', () => {
        expect(renameRemovedPermissions({ a: ['dashboard:install', 'x'], b: { c: 'dashboard:*', d: 'dashboard:other' } })).toEqual({ a: ['console:install', 'x'], b: { c: 'console:*', d: 'dashboard:other' } });
    });

    it('a config file written by 3.0.0 reads them under the new names', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qd-cfg-'));
        const file = path.join(dir, 'config.json');
        fs.writeFileSync(file, JSON.stringify({ admin: { console: { version: 2, values: { who: ['dashboard:install'] } } } }));
        const store = new JsonFileConfigStore(file);
        expect((await store.read('admin', 'console')).values).toEqual({ who: ['console:install'] });
        fs.rmSync(dir, { recursive: true, force: true });
    });
});
