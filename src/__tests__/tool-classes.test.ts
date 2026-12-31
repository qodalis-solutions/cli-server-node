/**
 * The class of every tool of a server with all the plugins that load here: the table in the vectors file (`toolClasses`),
 * which the three servers share. The classes come from `QdTools.classify`, the same call the assistant's approval rules use.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { join, resolve } from 'path';
import { InMemoryFileStorageProvider } from '@qodalis/server-plugin-filesystem';
import type { QdCaller } from '@qodalis/server-abstractions';
import * as databasesEntry from '../../plugins/databases/plugin';
import * as jobsEntry from '../../plugins/jobs/plugin';
import * as messagingEntry from '../../plugins/messaging/plugin';
import * as contentEntry from '../../plugins/content/plugin';
import * as flowsEntry from '../../plugins/flows/plugin';
import * as reportsEntry from '../../plugins/reports/plugin';
import * as tasksEntry from '../../plugins/tasks/plugin';
import * as usersEntry from '../../plugins/users/plugin';
import * as identityEntry from '../../plugins/identity/plugin';
import * as docsEntry from '../../plugins/docs/plugin';
import * as portalEntry from '../../plugins/portal/plugin';
import * as publicApiEntry from '../../plugins/public-api/plugin';
import * as weatherEntry from '../../plugins/weather/plugin';
import * as siteEntry from '../../plugins/site/plugin';
import { AwsModule } from '@qodalis/server-plugin-aws';
import { CliHttpCommandProcessor } from '../processors/cli-http-command-processor';
import * as dataExplorerEntry from '../../plugins/data-explorer/plugin';
import { QdDockerBuilder, readDockerSettings } from '../../plugins/docker/index';
import { QdAdminBuilder } from '../../plugins/admin';
import { createQdServer, type QdServerResult } from '../create-qd-server';
import { selectTools, MAX_LISTED_TOOLS, type AiToolInfo } from '../../plugins/ai/tool-list';
import { QD_TOOLS_SERVICE, type QdTools } from '../tools/qd-tools';

// The AWS SDK is not needed to list the aws commands: every package is a module of stand-in classes
const sdkStandIn = vi.hoisted(() => () => new Proxy({ __esModule: true } as Record<string | symbol, unknown>, { get: (target, key) => (key in target || key === 'then' || typeof key === 'symbol' ? target[key] : class {}) }));
vi.mock('@aws-sdk/client-cloudwatch-logs', sdkStandIn);
vi.mock('@aws-sdk/client-cloudwatch', sdkStandIn);
vi.mock('@aws-sdk/client-dynamodb', sdkStandIn);
vi.mock('@aws-sdk/client-ec2', sdkStandIn);
vi.mock('@aws-sdk/client-ecs', sdkStandIn);
vi.mock('@aws-sdk/client-iam', sdkStandIn);
vi.mock('@aws-sdk/client-lambda', sdkStandIn);
vi.mock('@aws-sdk/client-s3', sdkStandIn);
vi.mock('@aws-sdk/client-sns', sdkStandIn);
vi.mock('@aws-sdk/client-sqs', sdkStandIn);
vi.mock('@aws-sdk/client-sts', sdkStandIn);
vi.mock('@aws-sdk/s3-request-presigner', sdkStandIn);

const ROOT = resolve(__dirname, '..', '..');
const VECTORS = join(__dirname, 'fixtures', '2026-12-30-ai-assistant-vectors.json');
const dirs: string[] = [];
const servers: QdServerResult[] = [];
afterEach(() => {
    for (const s of servers.splice(0)) {
        s.eventSocketManager.dispose();
        s.logSocketManager.dispose();
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Every plugin of this repo that loads without an outside system; the databases are SQLite files, Docker has no daemon (its tools are only listed). */
async function fullServer(): Promise<QdServerResult> {
    const base = join(ROOT, 'node_modules', '.cache');
    mkdirSync(base, { recursive: true });
    const dir = mkdtempSync(join(base, 'qd-tool-classes-'));
    dirs.push(dir);
    const cli = createQdServer({
        dataDir: dir,
        allowAnonymousAdmin: true,
        // The shell tools exist while the shell is on (here open to anyone, the users plugin then decides by permission)
        enableShell: true,
        shell: { allowAnonymous: true },
        configure: (b) => {
            b.setFileStorageProvider(new InMemoryFileStorageProvider());
            b.addPlugin(usersEntry, { defaultAdminPassword: 'rootpass1' });
            b.addPlugin(databasesEntry, { dialect: 'sqlite', connectionString: 'classes.db', name: 'local' });
            b.addPlugin(jobsEntry);
            b.addPlugin(dataExplorerEntry);
            b.addPlugin(messagingEntry, { database: 'local', secret: 'classes-secret', devProvider: 'capture' });
            b.addPlugin(contentEntry);
            b.addPlugin(flowsEntry);
            b.addPlugin(reportsEntry);
            b.addPlugin(tasksEntry);
            b.addPlugin(identityEntry);
            b.addPlugin(docsEntry);
            b.addPlugin(portalEntry);
            b.addPlugin(publicApiEntry);
            b.addPlugin(weatherEntry);
            b.addPlugin(siteEntry);
            b.addProcessor(new CliHttpCommandProcessor());
            b.addModule(new AwsModule());
        },
    });
    servers.push(cli);
    await cli.serverPlugins.ready();
    const docker = new QdDockerBuilder()
        .setSettings(() => readDockerSettings((key) => (key === 'endpoint' ? 'unix:///nonexistent/docker.sock' : undefined)))
        .setTesting({ sampler: false })
        .build();
    cli.mountPlugin(docker);
    const admin = new QdAdminBuilder().setCredentials('admin', 'pass').setJwtSecret('classes-secret').build({
        registry: cli.registry,
        eventSocketManager: cli.eventSocketManager,
        builder: cli.builder,
        executor: cli.executor,
        broadcastFn: () => {},
    });
    admin.logBuffer.restoreConsole();
    admin.statusSampler.stop();
    cli.mountPlugin(admin);
    return cli;
}

const administrator: QdCaller = { userId: 'root', userName: 'root', permissions: ['*'] };

async function currentClasses(): Promise<Record<string, string>> {
    const cli = await fullServer();
    const tools = cli.builder.pluginServices.get<QdTools>(QD_TOOLS_SERVICE)!;
    const names = (await tools.list(administrator)).map((t) => t.name).sort();
    const classes: Record<string, string> = {};
    for (const name of names) classes[name] = await tools.classify(administrator, name, {});
    return classes;
}

describe('tool classes', () => {
    it('never has a command that opts out of its parent mark (readOnly === false), and no mark on both sides', async () => {
        const cli = await fullServer();
        const walk = (p: { command: string; readOnly?: boolean; destructive?: boolean; processors?: unknown[] }, path: string[]): string[] => [
            ...(p.readOnly === false || p.destructive === false || (p.readOnly && p.destructive) ? [path.join(' ')] : []),
            ...(p.processors ?? []).flatMap((c) => walk(c as never, [...path, (c as { command: string }).command])),
        ];
        expect(cli.registry.processors.flatMap((r) => walk(r, [r.command]))).toEqual([]);
    }, 60_000);

    it('loads the site plugin: its tools exist, and what makes a site public or runs code for visitors is destructive', async () => {
        const classes = await currentClasses();
        for (const name of ['site_sites_list', 'site_pages_list', 'site_page_get', 'site_blocks_catalog', 'site_themes_list']) expect(classes[name], name).toBe('read');
        for (const name of ['site_page_create', 'site_page_update', 'site_theme_apply', 'site_maintenance_set']) expect(classes[name], name).toBe('change');
        for (const name of ['site_publish', 'site_script_set', 'site_scripts_add', 'site_pages_publish', 'site_versions_activate', 'site_sites_rm', 'site_pages_rm']) expect(classes[name], name).toBe('destructive');
    }, 60_000);

    it('classes fs_move and fs_copy by overwrite: replacing what is at the destination loses it', async () => {
        const cli = await fullServer();
        const tools = cli.builder.pluginServices.get<QdTools>(QD_TOOLS_SERVICE)!;
        for (const name of ['fs_move', 'fs_copy']) {
            expect(await tools.classify(administrator, name, { from: ['/a'], to: '/b' }), name).toBe('change');
            expect(await tools.classify(administrator, name, { from: ['/a'], to: '/b', overwrite: false }), name).toBe('change');
            expect(await tools.classify(administrator, name, { from: ['/a'], to: '/b', overwrite: true }), name).toBe('destructive');
        }
        expect(await tools.classify(administrator, 'fs_rename', { path: '/a', name: 'b' })).toBe('change');
    }, 60_000);

    it('a person on the Site page (plugin site) gets the site_* tools listed up front on a server with more than 40 tools', async () => {
        const cli = await fullServer();
        const tools = cli.builder.pluginServices.get<QdTools>(QD_TOOLS_SERVICE)!;
        const visible = (await tools.list(administrator)) as unknown as AiToolInfo[];
        expect(visible.length).toBeGreaterThan(MAX_LISTED_TOOLS);
        const names = selectTools({ visible, builtin: [], pagePlugin: 'site', loaded: [] }).map((t) => t.name);
        const siteTools = visible.filter((t) => t.provider === 'site').map((t) => t.name);
        expect(siteTools.length).toBeGreaterThan(10);
        expect(siteTools).toContain('site_publish');
        expect(names).toEqual([...new Set([...siteTools, 'server_info'])].sort());
        // another page does not pull them in
        expect(selectTools({ visible, builtin: [], pagePlugin: 'flows', loaded: [] }).some((t) => t.name.startsWith('site_'))).toBe(false);
    }, 60_000);

    it('classes flows_import by its overwrite argument', async () => {
        const cli = await fullServer();
        const tools = cli.builder.pluginServices.get<QdTools>(QD_TOOLS_SERVICE)!;
        expect(await tools.classify(administrator, 'flows_import', { yaml: 'x' })).toBe('change');
        expect(await tools.classify(administrator, 'flows_import', { yaml: 'x', overwrite: false })).toBe('change');
        expect(await tools.classify(administrator, 'flows_import', { yaml: 'x', overwrite: true })).toBe('destructive');
    }, 60_000);

    it('keeps every effect out of read: http and a mount test that connect to a given address are not read', async () => {
        const classes = await currentClasses();
        for (const name of ['http_get', 'http_post', 'secrets_mount-test', 'messaging_send', 'fs_write', 'events_types']) expect(classes[name], name).not.toBe('read');
    }, 60_000);

    it('the descriptions that steer a model to the right tool say so', async () => {
        const cli = await fullServer();
        const tools = cli.builder.pluginServices.get<QdTools>(QD_TOOLS_SERVICE)!;
        const description = async (name: string) => (await tools.list(administrator)).find((t) => t.name === name)!.description;
        expect(await description('flows_import')).toMatch(/^Creates flows from YAML text \(the usual way to create a flow\): imports them as drafts, all or none /);
        expect(await description('flows_save_draft')).toMatch(/^Creates a flow/);
        for (const name of ['flows_actions_create', 'flows_action_save']) expect(await description(name), name).toMatch(/^A custom action is a reusable step, not a flow \(to create a flow use flows_import\)\. /);
        expect(await description('plugins_installed')).toMatch(/ The plugins built into this server's code are not listed here: server_info names every loaded plugin\.$/);
        expect(await description('reports_create')).toMatch(/ Read the guide topic reports and the columns of the data source \(data tools\) before you write the definition\.$/);
    }, 60_000);

    it('match the vectors file for every tool of the server with all plugins', async () => {
        const classes = await currentClasses();
        const expected = JSON.parse(readFileSync(VECTORS, 'utf8')).toolClasses as Record<string, string>;
        expect(Object.keys(classes)).toEqual(Object.keys(expected).sort());
        for (const [name, cls] of Object.entries(classes)) expect([name, cls]).toEqual([name, expected[name]]);
    }, 60_000);
});
