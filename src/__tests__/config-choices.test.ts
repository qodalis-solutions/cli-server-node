/** Choice providers: the route, the 200 cap, validation of a setting against its provider, the core providers and the manifest. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { CliStoredConfigProvider, CliConfigError, cliConfigContext, cliPluginConfigManifest, type CliConfigChoice } from '@qodalis/cli-server-abstractions';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliAdminBuilder, type CliAdminPluginResult } from '../../plugins/admin';

const V1 = '/api/v1/qcli';
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const COLORS: CliConfigChoice[] = [{ value: 'red', label: 'Red', badge: 'warm' }, { value: 'green', label: 'Green' }, { value: 'blue', label: 'Blue sky' }];

const definitions = () => [
    { key: 'color', type: 'string' as const, choices: { provider: 'colors' }, placeholder: 'red', unit: 'x', group: 'Look', advanced: true },
    { key: 'palette', type: 'string[]' as const, choices: { provider: 'colors' } },
    { key: 'free', type: 'string[]' as const, choices: { provider: 'colors', allowCustom: true } },
    { key: 'plain', type: 'string' as const },
    { key: 'db', type: 'connection' as const, connection: { kind: 'sql', optional: true } },
];

describe('choice providers', () => {
    let cli: CliServerResult;
    let admin: CliAdminPluginResult;
    let token: string;
    const seen: Array<{ q?: string; params: Record<string, string> }> = [];

    beforeAll(async () => {
        cli = createCliServer({
            configure: (b) => {
                b.addChoiceProvider('colors', (req) => {
                    seen.push({ q: req.q, params: req.params });
                    return COLORS;
                });
                b.addChoiceProvider('many', () => Array.from({ length: 450 }, (_, i) => ({ value: `item-${i}` })));
                b.addConfigProvider(new CliStoredConfigProvider({ id: 'paint', title: 'Paint', sections: [{ id: 'main', settings: definitions() }] }));
            },
        });
        admin = new CliAdminBuilder().setCredentials('admin', 'adminpass').setJwtSecret('jwt-secret-for-tests').build({ registry: cli.registry, eventSocketManager: cli.eventSocketManager, builder: cli.builder, broadcastFn: () => {} });
        admin.logBuffer.restoreConsole();
        cli.mountPlugin(admin);
        token = (await request(cli.app).post(`${V1}/auth/login`).send({ username: 'admin', password: 'adminpass' })).body.token;
    });
    afterAll(() => admin.dispose());

    it('the route lists a registered provider and filters by q on value and label; other query parameters reach the provider', async () => {
        const all = await request(cli.app).get(`${V1}/config/choices/colors`).set(bearer(token)).expect(200);
        expect(all.body).toEqual({ items: COLORS, total: 3 });
        expect(all.headers['cache-control']).toBe('no-store');
        expect((await request(cli.app).get(`${V1}/config/choices/colors?q=SKY`).set(bearer(token)).expect(200)).body).toEqual({ items: [COLORS[2]], total: 1 });
        expect((await request(cli.app).get(`${V1}/config/choices/colors?q=gr`).set(bearer(token)).expect(200)).body.items.map((c: CliConfigChoice) => c.value)).toEqual(['green']);
        await request(cli.app).get(`${V1}/config/choices/colors?kind=sql&limit=3`).set(bearer(token)).expect(200);
        expect(seen.at(-1)!.params).toEqual({ kind: 'sql', limit: '3' });
    });

    it('more than 200 are cut to 200, total says how many matched', async () => {
        const res = (await request(cli.app).get(`${V1}/config/choices/many`).set(bearer(token)).expect(200)).body;
        expect(res.items).toHaveLength(200);
        expect(res.total).toBe(450);
        expect((await request(cli.app).get(`${V1}/config/choices/many?q=item-44`).set(bearer(token)).expect(200)).body.total).toBe(11);
    });

    it('an unknown provider is 404 unknown_choice_provider; without the admin session 401', async () => {
        const res = await request(cli.app).get(`${V1}/config/choices/nope`).set(bearer(token)).expect(404);
        expect(res.body).toMatchObject({ code: 'unknown_choice_provider' });
        await request(cli.app).get(`${V1}/config/choices/colors`).expect(401);
    });

    it('a duplicate or invalid provider id is refused', () => {
        expect(() => cli.builder.addChoiceProvider('colors', () => [])).toThrow('already registered');
        expect(() => cli.builder.addChoiceProvider('Bad Id', () => [])).toThrow('invalid choice provider id');
    });

    const update = (changes: Record<string, unknown>) => cli.builder.config.update('paint', 'main', { changes: changes as never }, cliConfigContext(undefined, 'api'));

    it('a string setting with choices refuses a value outside the list (400 on the key) and accepts one inside', async () => {
        const err = (await update({ color: 'purple' }).catch((e) => e)) as CliConfigError;
        expect(err.status).toBe(400);
        expect(Object.keys(err.errors!)).toEqual(['color']);
        expect((await update({ color: 'green' })).applied).toEqual(['color']);
        expect((await update({ color: '' })).applied).toEqual(['color']);
        expect((await update({ color: null })).applied).toEqual(['color']);
    });

    it('string[] checks every item; allowCustom accepts anything', async () => {
        const err = (await update({ palette: ['red', 'teal'] }).catch((e) => e)) as CliConfigError;
        expect(err.status).toBe(400);
        expect(err.errors!.palette).toContain('teal');
        expect((await update({ palette: ['red', 'blue'] })).applied).toEqual(['palette']);
        expect((await update({ free: ['anything', 'goes-*'] })).applied).toEqual(['free']);
    });

    it('the config API entry carries choices, connection and the hints as declared; a setting that declares none gets none of those keys', async () => {
        const view = await cli.builder.config.get('paint', cliConfigContext(undefined, 'api'));
        const entries = Object.fromEntries(view.sections[0].entries.map((e) => [e.key, e]));
        expect(entries.color).toMatchObject({ choices: { provider: 'colors' }, placeholder: 'red', unit: 'x', group: 'Look', advanced: true });
        expect(entries.free.choices).toEqual({ provider: 'colors', allowCustom: true });
        expect(entries.db).toMatchObject({ type: 'connection', connection: { kind: 'sql', optional: true } });
        expect(Object.keys(entries.plain).sort()).toEqual(['default', 'description', 'key', 'label', 'mutable', 'origin', 'requiresRestart', 'sensitive', 'source', 'type', 'value']);
    });

    it('cliPluginConfigManifest carries choices, connection, editor and the hints; nothing for a setting without them', () => {
        const manifest = cliPluginConfigManifest([
            { ...definitions()[0], editor: 'tags' } as never,
            definitions()[3] as never,
            definitions()[4] as never,
        ]);
        expect(manifest.entries[0]).toMatchObject({ key: 'color', editor: 'tags', choices: { provider: 'colors' }, placeholder: 'red', unit: 'x', group: 'Look', advanced: true });
        expect(manifest.entries[2]).toMatchObject({ connection: { kind: 'sql', optional: true } });
        expect(Object.keys(manifest.entries[1]).sort()).toEqual(['default', 'key', 'type']);
    });

    it('the core providers: permissions (only what the caller holds), time-zones, cache-namespaces, mcp-tools, secrets', async () => {
        const caller = cliConfigContext({ userName: 'u', permissions: ['config:read', 'cache:read'] });
        const perms = await cli.builder.config.choices('permissions', { params: {} }, caller);
        const names = perms.items.map((c) => c.value);
        expect(names).toContain('config:read');
        expect(names).toContain('cache:read');
        expect(names).not.toContain('secrets:read');
        const everything = await cli.builder.config.choices('permissions', { params: {} }, cliConfigContext(undefined));
        expect(everything.items.map((c) => c.value)).toContain('secrets:read');
        expect((await cli.builder.config.choices('time-zones', { q: 'Chisinau', params: {} }, caller)).items.map((c) => c.value)).toEqual(['Europe/Chisinau']);
        await cli.cache.namespace('probe').set('k', 1);
        expect((await cli.builder.config.choices('cache-namespaces', { params: {} }, caller)).items.map((c) => c.value)).toContain('probe');
        expect((await cli.builder.config.choices('mcp-tools', { params: {} }, caller)).total).toBeGreaterThanOrEqual(0);
        // secrets: the list needs secrets:read, and shows shared secrets only
        await cli.serverPlugins.ready();
        await cli.builder.secrets!.set('shared-one', 'a-shared-value');
        await cli.builder.secrets!.set('config:x:y:z', 'managed-value', { managed: true });
        await cli.builder.secrets!.set('owned', 'owned-value-1', { owner: 'a-plugin' });
        expect((await cli.builder.config.choices('secrets', { params: {} }, caller)).items).toEqual([]);
        const reader = cliConfigContext({ userName: 'u', permissions: ['config:read', 'secrets:read'] });
        expect((await cli.builder.config.choices('secrets', { params: {} }, reader)).items.map((c) => c.value)).toEqual(['shared-one']);
        cli.builder.secrets!.stop();
    });

    it('a choice request without config:read is 403', async () => {
        const err = await cli.builder.config.choices('colors', { params: {} }, cliConfigContext({ userName: 'u', permissions: ['cache:read'] })).catch((e) => e);
        expect(err).toBeInstanceOf(CliConfigError);
        expect(err.status).toBe(403);
    });
});
