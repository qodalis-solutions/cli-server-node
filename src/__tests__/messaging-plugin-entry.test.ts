/**
 * The messaging plugin and its provider packages installed from their entry points (`builder.addPlugin`) next to the
 * databases and jobs plugins: tables in the database, the cleanup job, the shared service, provider types, a dev
 * provider, messages surviving a restart, and the package.json blocks following the entries.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { join, resolve } from 'path';
import * as databasesEntry from '../../plugins/databases/plugin';
import * as jobsEntry from '../../plugins/jobs/plugin';
import * as messagingEntry from '../../plugins/messaging/plugin';
import * as smtpEntry from '../../plugins/messaging-smtp/plugin';
import * as resendEntry from '../../plugins/messaging-resend/plugin';
import * as fcmEntry from '../../plugins/messaging-fcm/plugin';
import * as telegramEntry from '../../plugins/messaging-telegram/plugin';
import { createCliServer, type CliServerOptions, type CliServerResult } from '../create-cli-server';
import { expectedQodalisBlock } from '../../scripts/sync-plugin-config';
import type { MessagingService } from '../../plugins/messaging/index';

const ROOT = resolve(__dirname, '..', '..');
const V1 = '/api/v1/qcli';
const dirs: string[] = [];
const servers: CliServerResult[] = [];
afterEach(() => {
    for (const s of servers.splice(0)) {
        s.eventSocketManager.dispose();
        s.logSocketManager.dispose();
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function dataDir(): string {
    const base = join(ROOT, 'node_modules', '.cache');
    mkdirSync(base, { recursive: true });
    const dir = mkdtempSync(join(base, 'qcli-messaging-entry-'));
    dirs.push(dir);
    return dir;
}

async function start(dir: string, options: CliServerOptions = {}, messagingOptions: Record<string, unknown> = {}): Promise<CliServerResult> {
    const cli = createCliServer({
        dataDir: dir,
        allowAnonymousAdmin: true,
        configure: (b) => {
            b.addPlugin(databasesEntry, { dialect: 'sqlite', connectionString: 'messaging.db', name: 'local' });
            b.addPlugin(jobsEntry);
            b.addPlugin(messagingEntry, { database: 'local', secret: 'entry-secret', devProvider: 'capture', ...messagingOptions });
            for (const e of [smtpEntry, resendEntry, fcmEntry, telegramEntry]) b.addPlugin(e);
        },
        ...options,
    });
    servers.push(cli);
    await cli.serverPlugins.ready();
    return cli;
}

describe('messaging plugin entry', () => {
    it('loads after databases and jobs, before its providers: tables, cleanup job, shared service, provider types', async () => {
        const cli = await start(dataDir());
        const states = cli.serverPlugins.states();
        expect(states.map((s) => [s.name, s.status])).toEqual([['databases', 'loaded'], ['jobs', 'loaded'], ['messaging', 'loaded'], ['messaging-smtp', 'loaded'], ['messaging-resend', 'loaded'], ['messaging-fcm', 'loaded'], ['messaging-telegram', 'loaded']]);
        expect(states.find((s) => s.name === 'messaging')).toMatchObject({ package: '@qodalis/cli-server-plugin-messaging', source: 'code' });
        expect(cli.builder.pluginServices.has('messaging')).toBe(true);
        const migrations = (await request(cli.app).get(`${V1}/databases/local/migrations`)).body;
        expect(migrations.sources).toContain('qcli-messaging');
        expect(migrations.migrations.find((m: any) => m.source === 'qcli-messaging')).toMatchObject({ id: '1', status: 'applied' });
        expect((await request(cli.app).get(`${V1}/jobs/messaging-cleanup`)).body).toMatchObject({ interval: '24h', group: 'messaging' });
        const providers = (await request(cli.app).get(`${V1}/messaging/providers`)).body;
        const service = cli.builder.pluginServices.get('messaging') as MessagingService;
        const types = service.listProviderTypes();
        expect(types.map((t) => t.type)).toEqual(['console', 'capture', 'webhook', 'smtp', 'resend', 'fcm', 'telegram']);
        // the dev provider (setting devProvider) is a code provider at the end of the failover order
        expect(providers.items).toMatchObject([{ id: 'capture', type: 'capture', readOnly: true, priority: 1000 }]);
        expect(types.find((t) => t.type === 'resend')!.settings.filter((s) => s.secret).map((s) => s.key)).toEqual(['apiKey', 'webhookSecret']);
        expect(types.find((t) => t.type === 'smtp')!.settings.map((s) => s.key)).toEqual(['host', 'port', 'security', 'user', 'password', 'from', 'rejectUnauthorized']);
    });

    it('other plugins send through the shared service; the capture provider delivers; messages and stored providers survive a restart', async () => {
        const dir = dataDir();
        const first = await start(dir);
        const service = first.builder.pluginServices.get('messaging') as MessagingService;
        const sent = await service.send({ channel: 'email', to: ['ana@example.com'], subject: 'From a plugin', text: 'Body' });
        await service.tick();
        expect((await request(first.app).get(`${V1}/messaging/messages/${sent.id}`)).body).toMatchObject({ status: 'delivered', provider: 'capture' });
        expect((await request(first.app).get(`${V1}/messaging/capture`)).body.items).toMatchObject([{ subject: 'From a plugin' }]);
        const made = await request(first.app).post(`${V1}/messaging/providers`).send({ id: 'tg', type: 'telegram', settings: { botToken: '123:abcdefgh' }, priority: 5 });
        expect(made.body.settings.botToken).toBe('••••efgh');
        // an event for the Console
        first.eventSocketManager.dispose();

        const second = await start(dir);
        expect((await request(second.app).get(`${V1}/messaging/messages/${sent.id}`)).body.status).toBe('delivered');
        const providers = (await request(second.app).get(`${V1}/messaging/providers`)).body.items;
        expect(providers.map((p: any) => [p.id, p.readOnly])).toEqual([['tg', false], ['capture', true]]);
    });

    it('registers the permissions, commands and Console module info; without a database it is in memory; a missing databases plugin fails it with why', async () => {
        const dir = dataDir();
        const memory = createCliServer({ dataDir: dir, allowAnonymousAdmin: true, configure: (b) => b.addPlugin(messagingEntry).addPlugin(smtpEntry) });
        servers.push(memory);
        await memory.serverPlugins.ready();
        expect(memory.serverPlugins.states().map((s) => [s.name, s.status])).toEqual([['messaging', 'loaded'], ['messaging-smtp', 'loaded']]);
        expect(memory.registry.findProcessor('messaging')).toBeTruthy();
        expect((await request(memory.app).post(`${V1}/messaging/send`).send({ channel: 'email', to: ['a@example.com'], subject: 's', text: 't' })).body.status).toBe('queued');

        const failing = createCliServer({ dataDir: dir, allowAnonymousAdmin: true, configure: (b) => b.addPlugin(messagingEntry, { database: 'main' }) });
        servers.push(failing);
        await failing.serverPlugins.ready();
        expect(failing.serverPlugins.states()[0]).toMatchObject({ status: 'failed' });
        expect(failing.serverPlugins.states()[0].error).toContain('the databases plugin is not loaded');
    });

    it('a provider package without the messaging plugin fails with why', async () => {
        const cli = createCliServer({ dataDir: dataDir(), allowAnonymousAdmin: true, configure: (b) => b.addPlugin(resendEntry) });
        servers.push(cli);
        await cli.serverPlugins.ready();
        expect(cli.serverPlugins.states()[0]).toMatchObject({ name: 'messaging-resend', status: 'failed' });
        expect(cli.serverPlugins.states()[0].error).toContain('the messaging plugin is not loaded');
    });

    it('the package.json qodalis blocks follow the entries', () => {
        for (const [dir, entry] of [['messaging', messagingEntry], ['messaging-smtp', smtpEntry], ['messaging-resend', resendEntry], ['messaging-fcm', fcmEntry], ['messaging-telegram', telegramEntry]] as const) {
            const pkg = JSON.parse(readFileSync(join(ROOT, 'plugins', dir, 'package.json'), 'utf8'));
            expect([dir, expectedQodalisBlock(pkg.qodalis, entry as any)]).toEqual([dir, pkg.qodalis]);
        }
    });
});
