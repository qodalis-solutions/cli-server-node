/**
 * The class of every tool of a server with all the plugins that load here: the table in the vectors file (`toolClasses`),
 * which the three servers share. The classes come from `QdTools.classify`, the same call the assistant's approval rules use.
 */
import { afterEach, describe, expect, it } from 'vitest';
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
import * as dataExplorerEntry from '../../plugins/data-explorer/plugin';
import { QdDockerBuilder, readDockerSettings } from '../../plugins/docker/index';
import { QdAdminBuilder } from '../../plugins/admin';
import { createQdServer, type QdServerResult } from '../create-qd-server';
import { QD_TOOLS_SERVICE, type QdTools } from '../tools/qd-tools';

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
    it('match the vectors file for every tool of the server with all plugins', async () => {
        const classes = await currentClasses();
        const expected = JSON.parse(readFileSync(VECTORS, 'utf8')).toolClasses as Record<string, string>;
        expect(Object.keys(classes)).toEqual(Object.keys(expected).sort());
        for (const [name, cls] of Object.entries(classes)) expect([name, cls]).toEqual([name, expected[name]]);
    }, 60_000);
});
