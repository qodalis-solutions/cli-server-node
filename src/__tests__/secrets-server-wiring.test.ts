/** The second round's parts as a server wires them: the settings `secrets.keepVersions` and `secrets.dueSoonDays`, the expiry check at start, and use counted from settings, connections and flows. */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { cliConfigContext } from '@qodalis/cli-server-abstractions';
import { createCliServer } from '../create-cli-server';

const all = cliConfigContext(undefined, 'api');
const closers: Array<() => void> = [];
afterEach(() => {
    for (const c of closers.splice(0).reverse()) c();
});
const tempDir = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qcli-secrets-wire-'));
    closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
};
const server = async (dataDir: string) => {
    const cli = createCliServer({ dataDir });
    await cli.config.ready();
    await cli.serverPlugins.ready();
    closers.push(() => cli.builder.secrets?.stop());
    return cli;
};
const day = 86_400_000;

describe('the settings of the vault', () => {
    it('secrets.keepVersions and secrets.dueSoonDays have form hints, bounds, and change the vault at once', async () => {
        const cli = await server(tempDir());
        const view = await cli.config.get('secrets', all);
        const section = view.sections.find((s: any) => s.id === 'secrets')!;
        const keep = section.entries.find((e: any) => e.key === 'keepVersions')!;
        const soon = section.entries.find((e: any) => e.key === 'dueSoonDays')!;
        expect(keep).toMatchObject({ type: 'number', value: 10, unit: 'versions', group: 'History', validation: { min: 0, max: 50 } });
        expect(soon).toMatchObject({ type: 'number', value: 14, unit: 'days', group: 'Expiry' });
        await expect(cli.config.update('secrets', 'secrets', { changes: { keepVersions: 51 } }, all)).rejects.toBeTruthy();
        await expect(cli.config.update('secrets', 'secrets', { changes: { keepVersions: -1 } }, all)).rejects.toBeTruthy();
        await cli.config.update('secrets', 'secrets', { changes: { keepVersions: 2 } }, all);
        const s = cli.builder.secrets!;
        for (const v of ['value-one-111', 'value-two-222', 'value-three-3', 'value-four-44']) await s.set('h', v);
        expect((await s.versions('h')).items.map((v) => v.version)).toEqual([4, 3, 2]);
        await s.put('d', { value: 'dated-value-1', expiresAt: new Date(Date.now() + 20 * day).toISOString() });
        expect((await s.describe('d'))!.status).toBe('ok');
        await cli.config.update('secrets', 'secrets', { changes: { dueSoonDays: 30 } }, all);
        expect((await s.describe('d'))!.status).toBe('due_soon');
    });
});

const until = async (check: () => boolean, ms = 3000): Promise<void> => {
    const end = Date.now() + ms;
    while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    expect(check()).toBe(true);
};

describe('the expiry check in a server', () => {
    it('a notification for the holders of secrets:admin, an entry in the health list and one event for each change of state; a restart repeats nothing; ok again removes them', async () => {
        const dir = tempDir();
        const first = await server(dir);
        const s = first.builder.secrets!;
        await s.put('prod/db', { value: 'expired-value-1', expiresAt: new Date(Date.now() - day).toISOString() });
        await s.put('prod/api', { value: 'soon-value-1111', expiresAt: new Date(Date.now() + 2 * day).toISOString() });
        await until(() => !!first.builder.notifications.get('secret.expiry:prod/api'));
        first.builder.notifications.flush();
        s.stop();

        const second = createCliServer({ dataDir: dir });
        const events: any[] = [];
        second.eventBus.subscribe('secrets:expiring', (e: any) => void events.push(e.data), { title: 'test', system: true });
        await second.config.ready();
        await second.serverPlugins.ready();
        closers.push(() => second.builder.secrets?.stop());
        await until(() => !!second.builder.secrets);
        const note = second.builder.notifications.get('secret.expiry:prod/db');
        expect(note).toMatchObject({ kind: 'secret', severity: 'error', requiredPermission: 'secrets:admin', data: { name: 'prod/db', status: 'expired' } });
        expect(second.builder.notifications.get('secret.expiry:prod/api')).toMatchObject({ data: { status: 'due_soon' } });
        expect(second.serviceHealth.list().find((x) => x.id === 'secrets-expiry')).toMatchObject({ state: 'failing', lastError: '1 secret expired, 1 due soon' });
        expect(JSON.stringify([note, second.serviceHealth.list()])).not.toContain('expired-value-1');
        // The same state after a restart: no event
        await new Promise((r) => setTimeout(r, 150));
        expect(events).toEqual([]);

        const t = second.builder.secrets!;
        await t.put('prod/api', { expiresAt: new Date(Date.now() - day).toISOString() });
        await until(() => events.length === 1);
        expect(events[0]).toMatchObject({ name: 'prod/api', status: 'expired', at: expect.any(String) });
        await t.put('prod/db', { expiresAt: null });
        await t.put('prod/api', { expiresAt: null });
        await until(() => !second.serviceHealth.list().some((x) => x.id === 'secrets-expiry'));
        expect(second.builder.notifications.get('secret.expiry:prod/db')).toBeUndefined();
        expect(second.builder.notifications.get('secret.expiry:prod/api')).toBeUndefined();
    });
});

describe('use is counted per consumer', () => {
    it('a setting that points at a secret counts as setting, a flow read as flow, a plugin view as plugin:<id>', async () => {
        const cli = await server(tempDir());
        const s = cli.builder.secrets!;
        await s.set('shared/token', 'token-value-123');
        const flowSecrets = cli.builder.pluginServices.get<{ get(name: string): string | null }>('flows.secrets')!;
        expect(flowSecrets.get('shared/token')).toBe('token-value-123');
        expect(flowSecrets.get('nothing')).toBeNull();
        expect(s.usageOf('shared/token').map((u) => u.consumer)).toEqual(['flow']);
        s.scoped('weather').getSync('shared/token');
        expect(s.usageOf('shared/token').map((u) => u.consumer).sort()).toEqual(['flow', 'plugin:weather']);
    });
});
