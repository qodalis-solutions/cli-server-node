/** Form hints on setting definitions: visibleWhen and required, rows (items), the connection type's syntax, and entries without hints. */
import { describe, expect, it } from 'vitest';
import { CliConfigError, CliStoredConfigProvider, InMemoryConfigStore, cliConfigContext, validateCliConfigValue, type CliConfigSettingDefinition } from '@qodalis/cli-server-abstractions';
import { CliConfigRegistry } from '../config/cli-config-registry';
import { CliConfigService } from '../config/cli-config-service';

const ctx = cliConfigContext(undefined, 'api');
const hosts: CliConfigSettingDefinition[] = [
    { key: 'name', type: 'string', required: true, validation: { min: 2, pattern: '^[a-z]+$' } },
    { key: 'endpoint', type: 'url' },
    { key: 'tlsVerify', type: 'boolean', default: true },
];

async function rig(settings: CliConfigSettingDefinition[]) {
    const registry = new CliConfigRegistry();
    registry.setStore(new InMemoryConfigStore());
    const provider = new CliStoredConfigProvider({ id: 'hints', title: 'Hints', sections: [{ id: 'main', settings }] });
    registry.add(provider);
    registry.start();
    await registry.ready();
    const service = new CliConfigService(registry);
    const update = (changes: Record<string, unknown>) => service.update('hints', 'main', { changes: changes as never }, ctx);
    const entries = async () => Object.fromEntries((await service.get('hints', ctx)).sections[0].entries.map((e) => [e.key, e]));
    return { provider, service, update, entries };
}

describe('visibleWhen', () => {
    it.each([
        ['equals', { key: 'mode', equals: 'remote' }, 'remote', 'local'],
        ['in', { key: 'mode', in: ['remote', 'proxy'] }, 'proxy', 'local'],
        ['notEmpty', { key: 'mode', notEmpty: true }, 'x', ''],
    ])('a required setting hidden by %s is not in missingRequired()', async (_name, when, shown, hidden) => {
        const r = await rig([
            { key: 'mode', type: 'string', default: hidden },
            { key: 'token', type: 'string', required: true, visibleWhen: when as never },
        ]);
        expect(r.provider.missingRequired()).toEqual([]);
        await r.update({ mode: shown });
        expect(r.provider.missingRequired()).toEqual(['main.token']);
        await r.update({ mode: hidden === '' ? null : hidden });
        expect(r.provider.missingRequired()).toEqual([]);
    });

    it('a hidden setting keeps its stored value on an update of another key', async () => {
        const r = await rig([
            { key: 'mode', type: 'string', default: 'remote' },
            { key: 'token', type: 'string', visibleWhen: { key: 'mode', equals: 'remote' } },
        ]);
        await r.update({ token: 'abc' });
        await r.update({ mode: 'local' });
        expect(r.provider.value('main', 'token')).toBe('abc');
        expect((await r.entries()).token.visibleWhen).toEqual({ key: 'mode', equals: 'remote' });
    });
});

describe('items (rows)', () => {
    const list = { key: 'hosts', type: 'json' as const, items: { fields: hosts } };
    const keyed = { key: 'byName', type: 'json' as const, items: { fields: hosts, keyField: 'name' } };

    it('an array whose row breaks a field is refused with the row index and key; a valid one is stored unchanged', async () => {
        const r = await rig([list]);
        const err = (await r.update({ hosts: [{ name: 'main', endpoint: 'https://a.example' }, { name: 'B' }] }).catch((e) => e)) as CliConfigError;
        expect(err.status).toBe(400);
        expect(err.errors!.hosts).toMatch(/^\[1\]\.name: /);
        const missing = (await r.update({ hosts: [{ endpoint: 'https://a.example' }] }).catch((e) => e)) as CliConfigError;
        expect(missing.errors!.hosts).toBe('[0].name: is required');
        const unknown = (await r.update({ hosts: [{ name: 'ab', nope: 1 }] }).catch((e) => e)) as CliConfigError;
        expect(unknown.errors!.hosts).toBe('[0].nope: unknown field');
        expect(((await r.update({ hosts: 'x' }).catch((e) => e)) as CliConfigError).errors!.hosts).toBe('must be a list of rows');
        const rows = [{ name: 'main', endpoint: 'https://a.example', tlsVerify: false }, { name: 'other' }];
        await r.update({ hosts: rows });
        expect(r.provider.value('main', 'hosts')).toEqual(rows);
    });

    it('with keyField an object keyed by that field is accepted and a row whose key differs is refused', async () => {
        const r = await rig([keyed]);
        const ok = { main: { endpoint: 'https://a.example' }, other: { name: 'other', tlsVerify: false } };
        await r.update({ byName: ok });
        expect(r.provider.value('main', 'byName')).toEqual(ok);
        const differs = (await r.update({ byName: { main: { name: 'other' } } }).catch((e) => e)) as CliConfigError;
        expect(differs.errors!.byName).toBe("[main].name: must equal the key 'main'");
        const badKey = (await r.update({ byName: { 'X!': {} } }).catch((e) => e)) as CliConfigError;
        expect(badKey.errors!.byName).toMatch(/^\[X!\]\.name: /);
        expect(((await r.update({ byName: [] }).catch((e) => e)) as CliConfigError).errors!.byName).toBe('must be an object keyed by name');
    });

    it('the entry carries the fields as data (no functions)', async () => {
        const r = await rig([{ ...list, items: { fields: [{ ...hosts[0], validate: () => undefined, apply: () => undefined }] } }]);
        const entry = (await r.entries()).hosts;
        expect(entry.items!.fields[0]).toMatchObject({ key: 'name', required: true });
        expect(JSON.stringify(entry)).not.toContain('function');
        expect(Object.keys(entry.items!.fields[0])).not.toContain('validate');
    });
});

describe('hints are returned as declared', () => {
    it('placeholder, unit, group and advanced reach the API; a setting without them has none of those keys', async () => {
        const r = await rig([
            { key: 'a', type: 'number', placeholder: '30', unit: 'days', group: 'Limits', advanced: true },
            { key: 'b', type: 'number' },
        ]);
        const e = await r.entries();
        expect(e.a).toMatchObject({ placeholder: '30', unit: 'days', group: 'Limits', advanced: true });
        for (const key of ['placeholder', 'unit', 'group', 'advanced', 'visibleWhen', 'items', 'choices', 'connection', 'resolved', 'secretRef']) expect(key in e.b).toBe(false);
    });
});

describe('type connection (syntax only)', () => {
    const optional = { type: 'connection' as const, connection: { optional: true } };
    const required = { type: 'connection' as const, connection: { kind: 'sql' } };

    it("accepts '' and a name, and 'none' whether the setting is optional or not", () => {
        for (const value of ['', 'main', 'db-1.prod_a']) expect(validateCliConfigValue(required, value)).toBeUndefined();
        expect(validateCliConfigValue(optional, 'none')).toBeUndefined();
        expect(validateCliConfigValue(required, 'none')).toBeUndefined();
        expect(validateCliConfigValue(required, 'default')).toMatch(/connection name/);
        for (const bad of ['-x', 'has space', 'x'.repeat(65), 'a/b']) expect(validateCliConfigValue(required, bad)).toMatch(/connection name/);
        expect(validateCliConfigValue(required, 5)).toBe('must be a connection name');
    });

    it('is checked by the connections hook when one is set, and gets resolved in the entry', async () => {
        const registry = new CliConfigRegistry();
        registry.setStore(new InMemoryConfigStore());
        registry.add(new CliStoredConfigProvider({ id: 'conn', title: 'Conn', sections: [{ id: 'main', settings: [{ key: 'db', type: 'connection', connection: { kind: 'sql' } }] }] }));
        registry.start();
        await registry.ready();
        const service = new CliConfigService(registry, {
            connections: () => ({
                check: (_d, value) => (value === 'main' ? undefined : `no connection ${value}`),
                resolve: (_d, value) => (value === 'main' ? { name: 'main', type: 'postgres', isDefault: false } : null),
            }),
        });
        const err = (await service.update('conn', 'main', { changes: { db: 'ghost' } }, ctx).catch((e) => e)) as CliConfigError;
        expect(err.errors).toEqual({ db: 'no connection ghost' });
        await service.update('conn', 'main', { changes: { db: 'main' } }, ctx);
        const entry = (await service.get('conn', ctx)).sections[0].entries[0];
        expect(entry.resolved).toEqual({ name: 'main', type: 'postgres', isDefault: false });
    });
});
