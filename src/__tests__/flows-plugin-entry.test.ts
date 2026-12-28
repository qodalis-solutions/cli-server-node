/** The flows plugin from its entry point (`builder.addPlugin`): settings, memory and SQLite stores, the attention notice, the shared service, shutdown. */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { join, resolve } from 'path';
import * as databasesEntry from '../../plugins/databases/plugin';
import * as jobsEntry from '../../plugins/jobs/plugin';
import * as flowsEntry from '../../plugins/flows/plugin';
import { MemoryFlowsStore } from '../../plugins/flows/memory-store';
import type { CliFlowsBuilder } from '../../plugins/flows/builder';
import { createCliServer, type CliServerOptions, type CliServerResult } from '../create-cli-server';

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
    const dir = mkdtempSync(join(base, 'qcli-flows-entry-'));
    dirs.push(dir);
    return dir;
}

async function start(configure: (b: any) => void, options: CliServerOptions = {}): Promise<CliServerResult> {
    const cli = createCliServer({ dataDir: dataDir(), allowAnonymousAdmin: true, configure, ...options });
    servers.push(cli);
    await cli.serverPlugins.ready();
    return cli;
}

const hello = {
    schema: 1,
    nodes: [
        { id: 'trigger', type: 'trigger.manual', config: {} },
        { id: 'done', type: 'control.end', config: { output: { ok: true } } },
    ],
    edges: [{ id: 'e1', from: 'trigger', to: 'done', port: 'out' }],
};

async function runHello(cli: CliServerResult): Promise<string> {
    const made = await request(cli.app).post(`${V1}/flows`).send({ name: 'hello', definition: hello });
    expect(made.status).toBe(201);
    await request(cli.app).post(`${V1}/flows/hello/publish`).send({});
    const run = await request(cli.app).post(`${V1}/flows/hello/run`).send({});
    for (let i = 0; i < 100; i++) {
        const r = (await request(cli.app).get(`${V1}/flows/runs/${run.body.runId}`)).body;
        if (r.status === 'completed') return r.status;
        await new Promise((res) => setTimeout(res, 50));
    }
    throw new Error('the run did not complete');
}

describe('flows plugin entry', () => {
    it('default settings: loaded, in memory, the shared service, the attention notice, the manifest equals the settings', async () => {
        const cli = await start((b) => b.addPlugin(flowsEntry));
        expect(cli.serverPlugins.states()[0]).toMatchObject({ name: 'flows', status: 'loaded', package: '@qodalis/cli-server-plugin-flows' });
        expect(cli.builder.pluginServices.has('flows')).toBe(true);
        expect(await runHello(cli)).toBe('completed');
        const attention = await cli.attention.collectAsync(true);
        expect(attention.items.find((i) => i.source === 'flows')).toMatchObject({ level: 'warning', title: 'Flows are kept in memory and are lost on restart' });
        const view = await cli.config.get('flows', { hasPermission: () => true, via: 'api' } as never);
        const keys = view.sections.flatMap((s) => s.entries).map((e) => [e.key, e.value]);
        expect(keys).toEqual([['database', null], ['definitionFiles', []], ['definitionDirectory', ''], ['definitionMode', 'code'], ['httpAllowedHosts', []], ['cacheNamespaces', []], ['maxRunSeconds', 86400], ['maxRunDays', 30], ['maxRunSteps', 10000], ['runRetentionDays', 30], ['workerIntervalMs', 2000], ['maxParallelRuns', 10]]);
        const manifest = JSON.parse(readFileSync(join(ROOT, 'plugins', 'flows', 'package.json'), 'utf8')).qodalis.config.entries as Array<{ key: string; default: unknown }>;
        expect(manifest.map((e) => [e.key, e.default])).toEqual(keys);
    });

    it('with a database setting it uses SQLite through the databases plugin and raises no notice', async () => {
        const cli = await start((b) => {
            b.addPlugin(databasesEntry, { dialect: 'sqlite', connectionString: 'flows.db', name: 'local' });
            b.addPlugin(jobsEntry);
            b.addPlugin(flowsEntry, { database: 'local' });
        });
        expect(cli.serverPlugins.states().map((s) => [s.name, s.status])).toEqual([['databases', 'loaded'], ['jobs', 'loaded'], ['flows', 'loaded']]);
        const migrations = (await request(cli.app).get(`${V1}/databases/local/migrations`)).body;
        expect(migrations.sources).toContain('qcli-flows');
        expect(await runHello(cli)).toBe('completed');
        const attention = await cli.attention.collectAsync(true);
        expect(attention.items.some((i) => i.source === 'flows' && i.title.includes('memory'))).toBe(false);
        // the daily prune is a job of the jobs plugin
        const jobs = (await request(cli.app).get(`${V1}/jobs`)).body.map((j: any) => j.id);
        expect(jobs).toContain('flows:prune-runs');
    });

    it('a database that is not loaded fails the plugin with why', async () => {
        const cli = await start((b) => b.addPlugin(flowsEntry, { database: 'missing' }));
        const state = cli.serverPlugins.states()[0];
        expect(state.status).toBe('failed');
        expect(state.error).toMatch(/databases plugin is not loaded/);
    });

    it('shutdown drains the plugin: the store is closed', async () => {
        let closed = 0;
        class SpyStore extends MemoryFlowsStore {
            override async close(): Promise<void> {
                closed++;
                return super.close();
            }
        }
        const cli = await start((b) => b.addPlugin(flowsEntry, { configure: (flows: CliFlowsBuilder) => flows.useStore(new SpyStore()) }));
        expect(await runHello(cli)).toBe('completed');
        expect(closed).toBe(0);
        await cli.restart.shutdown();
        expect(closed).toBe(1);
    });

    it('with the messaging and jobs plugins loaded before it, their steps are in the catalog (their entries share flows.steps:<id>)', async () => {
        const messagingEntry = await import('../../plugins/messaging/plugin');
        const cli = await start((b) => {
            b.addPlugin(jobsEntry);
            b.addPlugin(messagingEntry);
            b.addPlugin(flowsEntry);
        });
        expect(cli.serverPlugins.states().map((s) => [s.name, s.status])).toEqual([['jobs', 'loaded'], ['messaging', 'loaded'], ['flows', 'loaded']]);
        const steps = (await request(cli.app).get(`${V1}/flows/steps`)).body as Array<{ type: string; plugin: string; requiredPermissions: string[] }>;
        expect(steps.find((s) => s.type === 'messaging.send')).toMatchObject({ plugin: 'messaging', requiredPermissions: ['messaging:send'] });
        expect(steps.find((s) => s.type === 'jobs.trigger')).toMatchObject({ plugin: 'jobs', requiredPermissions: ['jobs:manage'] });
    });
});
