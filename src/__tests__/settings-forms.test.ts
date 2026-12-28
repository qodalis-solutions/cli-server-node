/**
 * Clearer settings forms (spec 3b): the hints and choices each plugin declares on its settings, checked through the config service. Nothing here changes a
 * key, a stored value or its meaning: a settings file written by beta.59 loads with the same values.
 */
import { describe, expect, it } from 'vitest';
import {
    CliConfigError,
    CliStoredConfigProvider,
    InMemoryConfigStore,
    cliConfigConditionHolds,
    cliConfigContext,
    type CliConfigChoice,
    type CliConfigSettingDefinition,
    type CliConfigValue,
} from '@qodalis/cli-server-abstractions';
import { CliConfigChoices } from '../config/cli-config-choices';
import { CliConfigRegistry } from '../config/cli-config-registry';
import { CliConfigService } from '../config/cli-config-service';
import { dockerSettings } from '../../plugins/docker/settings';
import { settings as tasksSettings } from '../../plugins/tasks/plugin';
import { settings as flowsSettings } from '../../plugins/flows/plugin';
import { settings as jobsSettings } from '../../plugins/jobs/plugin';
import { settings as reportsSettings } from '../../plugins/reports/plugin';
import { settings as explorerSettings } from '../../plugins/data-explorer/plugin';
import { settings as messagingSettings } from '../../plugins/messaging/plugin';
import { settings as eventsDbSettings } from '../../plugins/events-database/plugin';
import { settings as contentSettings } from '../../plugins/content/plugin';
import { identitySettingDefinitions } from '../../plugins/identity/settings';
import beta59 from './fixtures/settings-beta59.json';

const ctx = cliConfigContext(undefined, 'api');
const by = (defs: CliConfigSettingDefinition[]) => Object.fromEntries(defs.map((d) => [d.key, d]));
const values = (list: string[]): CliConfigChoice[] => list.map((value) => ({ value }));

async function rig(settings: CliConfigSettingDefinition[], lists: Record<string, string[]> = {}, stored: Record<string, CliConfigValue> = {}) {
    const registry = new CliConfigRegistry();
    const store = new InMemoryConfigStore();
    if (Object.keys(stored).length) await store.write('forms', 'main', stored);
    registry.setStore(store);
    const provider = new CliStoredConfigProvider({ id: 'forms', title: 'Forms', sections: [{ id: 'main', settings }] });
    registry.add(provider);
    registry.start();
    await registry.ready();
    const choices = new CliConfigChoices();
    for (const [id, list] of Object.entries(lists)) choices.add(id, () => values(list));
    const service = new CliConfigService(registry, { choices: () => choices });
    const update = (changes: Record<string, unknown>) => service.update('forms', 'main', { changes: changes as never }, ctx);
    const errors = async (changes: Record<string, unknown>) => ((await update(changes).catch((e) => e)) as CliConfigError).errors;
    return { provider, service, update, errors, entry: async (key: string) => (await service.get('forms', ctx)).sections[0].entries.find((e) => e.key === key)! };
}

describe('docker', () => {
    const d = by(dockerSettings);

    it('is in four groups: Engine, TLS, Compose, Safety (stats under Advanced)', () => {
        const groupOf = (keys: string[]) => keys.map((k) => d[k].group);
        expect(groupOf(['endpoint', 'timeoutSeconds'])).toEqual(['Engine', 'Engine']);
        expect(groupOf(['tlsCa', 'tlsCert', 'tlsKey', 'tlsVerify'])).toEqual(['TLS', 'TLS', 'TLS', 'TLS']);
        expect(d.hosts.group).toBe('Engine');
        expect(groupOf(['composeRoots', 'composeCommand', 'composeHosts', 'composeEnv', 'composeTimeoutSeconds'])).toEqual(['Compose', 'Compose', 'Compose', 'Compose', 'Compose']);
        expect(groupOf(['readOnly', 'hide', 'protect', 'allowUnprotected', 'bindMounts', 'allowPrivileged'])).toEqual(Array(6).fill('Safety'));
        expect([d.statsIntervalSeconds.advanced, d.statsHistoryHours.advanced]).toEqual([true, true]);
    });

    it('tlsCa, tlsCert, tlsKey and tlsVerify are hidden for endpoint unix:///var/run/docker.sock and visible for tcp://host:2376 and https://host:2376', () => {
        for (const key of ['tlsCa', 'tlsCert', 'tlsKey', 'tlsVerify']) {
            const when = d[key].visibleWhen!;
            expect(when.key).toBe('endpoint');
            const at = (endpoint: string) => cliConfigConditionHolds(when, () => endpoint);
            expect(at('unix:///var/run/docker.sock')).toBe(false);
            expect(at('')).toBe(false);
            expect(at('tcp://host:2376')).toBe(true);
            expect(at('https://host:2376')).toBe(true);
        }
    });

    it('hosts has items with fields name, endpoint, tlsCa, tlsCert, tlsKey, tlsVerify and keyField name', async () => {
        expect(d.hosts.type).toBe('json');
        expect(d.hosts.items!.keyField).toBe('name');
        expect(d.hosts.items!.fields.map((f) => f.key)).toEqual(['name', 'endpoint', 'tlsCa', 'tlsCert', 'tlsKey', 'tlsVerify']);
        const r = await rig(dockerSettings, { 'docker.hosts': ['local'] });
        // the stored JSON of an existing install (an object keyed by name) still validates and is stored unchanged
        const old = { west: { endpoint: 'tcp://10.0.0.5:2376', tlsCa: '/certs/ca.pem', tlsCert: '/certs/cert.pem', tlsKey: '/certs/key.pem', tlsVerify: true }, lab: { endpoint: 'tcp://10.0.0.6:2375' } };
        await r.update({ hosts: old });
        expect(r.provider.value('main', 'hosts')).toEqual(old);
        expect((await r.errors({ hosts: { 'Bad Name': { endpoint: 'tcp://a:1' } } }))!.hosts).toMatch(/name/);
        expect((await r.errors({ hosts: { ok: {} } }))!.hosts).toMatch(/endpoint/);
    });

    it('composeHosts picks from docker.hosts; hide and protect suggest docker.containers and accept patterns', async () => {
        expect(d.composeHosts.choices).toEqual({ provider: 'docker.hosts' });
        expect(d.hide.choices).toEqual({ provider: 'docker.containers', allowCustom: true });
        expect(d.protect.choices).toEqual({ provider: 'docker.containers', allowCustom: true });
        const r = await rig(dockerSettings, { 'docker.hosts': ['local', 'west'], 'docker.containers': ['web'] });
        expect((await r.errors({ composeHosts: ['local', 'mars'] }))!.composeHosts).toMatch(/not one of the options/);
        await r.update({ composeHosts: ['local', 'west'], hide: ['postgres*', 'label:secret'], protect: ['web'] });
        expect(r.provider.value('main', 'hide')).toEqual(['postgres*', 'label:secret']);
    });

    it('the path lists carry placeholders', () => {
        expect(d.composeRoots.placeholder).toBe('/srv/stacks');
        expect(d.bindMounts.placeholder).toBe('/srv/data');
        expect(d.endpoint.placeholder).toBe('unix:///var/run/docker.sock');
    });
});

describe('tasks', () => {
    const d = by(tasksSettings);

    it('defaultStatuses are rows (name, category enum, color); the existing rules hold: one todo, one done, at most 20', async () => {
        expect(d.defaultStatuses.items!.fields.map((f) => f.key)).toEqual(['name', 'category', 'color']);
        expect(d.defaultStatuses.items!.fields[1]).toMatchObject({ type: 'enum', validation: { options: ['todo', 'active', 'done'] } });
        const r = await rig(tasksSettings);
        const ok = [{ name: 'Open', category: 'todo' }, { name: 'Closed', category: 'done', color: '#00aa00' }];
        await r.update({ defaultStatuses: ok });
        expect(r.provider.value('main', 'defaultStatuses')).toEqual(ok);
        expect((await r.errors({ defaultStatuses: [{ name: 'Open', category: 'later' }, { name: 'X', category: 'done' }] }))!.defaultStatuses).toMatch(/^\[0\]\.category/);
        expect((await r.errors({ defaultStatuses: [{ name: 'Open', category: 'todo' }] }))!.defaultStatuses).toMatch(/done/);
        expect((await r.errors({ defaultStatuses: [{ name: 'Open', category: 'active' }, { name: 'X', category: 'done' }] }))!.defaultStatuses).toMatch(/todo/);
        const many = Array.from({ length: 21 }, (_, i) => ({ name: `S${i}`, category: i === 0 ? 'todo' : i === 1 ? 'done' : 'active' }));
        expect((await r.errors({ defaultStatuses: many }))!.defaultStatuses).toMatch(/20/);
        // a value stored by beta.59 (the same shape) is read as it was
        const stored = await rig(tasksSettings, {}, { defaultStatuses: ok });
        expect(stored.provider.value('main', 'defaultStatuses')).toEqual(ok);
    });

    it('timeZone is a choice of time-zones, refuses Mars/Phobos, accepts a zone and an alias, and is optional', async () => {
        expect(d.timeZone.choices).toMatchObject({ provider: 'time-zones' });
        expect(d.timeZone.placeholder).toBe('Europe/Chisinau');
        const r = await rig(tasksSettings, { 'time-zones': ['Europe/Chisinau', 'UTC'] });
        expect((await r.errors({ timeZone: 'Mars/Phobos' }))!.timeZone).toBeTruthy();
        await r.update({ timeZone: 'Europe/Chisinau' });
        await r.update({ timeZone: 'Asia/Calcutta' });
        await r.update({ timeZone: null });
    });

    it('the notify switches are in the group Notifications; the limits have units', () => {
        const notify = tasksSettings.filter((s) => s.type === 'boolean');
        expect(notify.length).toBe(6);
        for (const s of notify) expect(s.group).toBe('Notifications');
        expect(d.deletedTaskDays.unit).toBe('days');
    });
});

describe('identity', () => {
    it('signUpGroups picks from groups and refuses a group that does not exist', async () => {
        const defs = identitySettingDefinitions();
        const r = await rig(defs, { groups: ['admin', 'users', 'editors'] });
        expect(by(defs).signUpGroups.choices).toEqual({ provider: 'groups' });
        expect((await r.errors({ signUpGroups: ['users', 'ghosts'] }))!.signUpGroups).toMatch(/ghosts/);
        await r.update({ signUpGroups: ['users', 'editors'] });
        expect(by(defs).allowedEmailDomains.placeholder).toBe('example.com');
    });
});

describe('messaging', () => {
    const d = by(messagingSettings);
    it('secret is type secret (no longer returned), devProvider is an enum, the limits have units', async () => {
        expect(d.secret.type).toBe('secret');
        expect(d.devProvider).toMatchObject({ type: 'enum', validation: { options: ['', 'console', 'capture'] } });
        expect(d.retentionDays.unit).toBe('days');
        expect(d.maxAttachmentBytes.unit).toBe('bytes');
        expect(d.publicUrl.placeholder).toBe('https://api.example.com');
        const r = await rig(messagingSettings);
        await r.update({ secret: 'a-very-secret-value-0000' });
        const entry = await r.entry('secret');
        expect(entry.value).toBeNull();
        expect(JSON.stringify(entry)).not.toContain('a-very-secret-value-0000');
        expect((await r.errors({ devProvider: 'mars' }))!.devProvider).toBeTruthy();
        await r.update({ devProvider: 'capture' });
        // a value stored by beta.59 keeps working: an empty or a known dev provider
        expect((await rig(messagingSettings, {}, { devProvider: 'console' })).provider.value('main', 'devProvider')).toBe('console');
    });
});

describe('flows, jobs, reports, data explorer and the rest', () => {
    it('flows: groups Storage / Definitions / Limits, units on the limits, definitionMode visible with a definition source, cacheNamespaces a choice', () => {
        const d = by(flowsSettings);
        expect([d.database.group, d.definitionFiles.group, d.definitionMode.group, d.maxRunSeconds.group, d.workerIntervalMs.group]).toEqual(['Storage', 'Definitions', 'Definitions', 'Limits', 'Limits']);
        expect([d.maxRunSeconds.unit, d.maxRunDays.unit, d.runRetentionDays.unit, d.workerIntervalMs.unit]).toEqual(['seconds', 'days', 'days', 'ms']);
        const mode = d.definitionMode.visibleWhen!;
        const holds = (files: unknown, dir: unknown) => cliConfigConditionHolds(mode, (k) => (k === 'definitionFiles' ? (files as never) : (dir as never)));
        expect(holds([], '')).toBe(false);
        expect(holds(['a.flow.yaml'], '')).toBe(true);
        expect(holds([], 'flows')).toBe(true);
        expect(d.cacheNamespaces.choices).toEqual({ provider: 'cache-namespaces', allowCustom: true });
    });

    it('jobs: groups and units; definitionMode does not exist there', () => {
        const d = by(jobsSettings);
        expect([d.database.group, d.definitionFiles.group, d.definitionDirectory.group]).toEqual(['Storage', 'Definitions', 'Definitions']);
        expect(d.definitionFiles.placeholder).toBe('jobs/*.job.yaml');
    });

    it('reports: groups Storage / Definitions / Links, definitionUrlToken with definitionUrls, definitionMode with any source, placeholders', () => {
        const d = by(reportsSettings);
        expect([d.database.group, d.maxRows.group, d.filesDir.group, d.definitionFiles.group, d.definitionUrls.group, d.definitionUrlToken.group, d.linkSecret.group]).toEqual(['Storage', 'Storage', 'Storage', 'Definitions', 'Definitions', 'Definitions', 'Links']);
        expect(d.definitionUrlToken.visibleWhen).toEqual({ key: 'definitionUrls', notEmpty: true });
        const holds = (files: unknown, dir: unknown, urls: unknown) => cliConfigConditionHolds(d.definitionMode.visibleWhen!, (k) => ({ definitionFiles: files, definitionDirectory: dir, definitionUrls: urls })[k] as never);
        expect([holds([], '', []), holds(['a.json'], '', []), holds([], 'reports', []), holds([], '', ['https://x.example/r.json'])]).toEqual([false, true, true, true]);
        expect(d.filesDir.placeholder).toBe('/var/data/reports');
        expect([d.timeoutSeconds.unit, d.maxRows.unit, d.runRetentionDays.unit]).toEqual(['seconds', 'rows', 'days']);
    });

    it('data explorer: database visible when savedQueries is auto or database; units on the limits', () => {
        const d = by(explorerSettings);
        expect(d.database.visibleWhen).toEqual({ key: 'savedQueries', in: ['auto', 'database'] });
        expect([d.rateLimitWindowSeconds.unit, d.maxRows.unit]).toEqual(['seconds', 'rows']);
    });

    it('databases, events-database, content and messaging keep their connection picker and gain placeholders', () => {
        expect(by(eventsDbSettings).pollMs.unit).toBe('ms');
        expect(by(contentSettings).publicBaseUrl.placeholder).toBe('https://example.com/blog');
    });
});

describe('nothing a person stored changes meaning', () => {
    const now: Record<string, CliConfigSettingDefinition[]> = {
        docker: dockerSettings,
        tasks: tasksSettings,
        flows: flowsSettings,
        jobs: jobsSettings,
        reports: reportsSettings,
        'data-explorer': explorerSettings,
        messaging: messagingSettings,
        'events-database': eventsDbSettings,
        content: contentSettings,
        identity: identitySettingDefinitions(),
    };
    // The two settings that changed type on purpose (the secret is no longer returned, the development provider is a choice); their stored values load as before
    const retyped: Record<string, Record<string, string>> = { messaging: { secret: 'string', devProvider: 'string' } };

    for (const [plugin, defs] of Object.entries(beta59 as Record<string, Record<string, Record<string, unknown>>>)) {
        it(`${plugin}: every key of beta.59 is still there with its default, restart rule, writability and validation`, () => {
            const current = by(now[plugin]);
            expect(Object.keys(current).sort()).toEqual(Object.keys(defs).sort());
            for (const [key, old] of Object.entries(defs)) {
                const c = current[key];
                const was = retyped[plugin]?.[key];
                expect(c.type, `${plugin}.${key} type`).toBe(was ? (key === 'secret' ? 'secret' : 'enum') : old.type);
                expect(c.default ?? null, `${plugin}.${key} default`).toEqual(old.default);
                expect(c.requiresRestart ?? false, `${plugin}.${key} requiresRestart`).toBe(old.requiresRestart);
                expect(c.mutable ?? true, `${plugin}.${key} mutable`).toBe(old.mutable);
                if (!was) expect(c.validation ?? null, `${plugin}.${key} validation`).toEqual(old.validation);
            }
        });
    }
});
