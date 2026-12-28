/**
 * The reports plugin installed from its entry point (`builder.addPlugin`) next to the databases and jobs plugins, and as a
 * package installed at runtime (the store): the tables in the database of the databases plugin (`qcli-reports`), the schedule
 * jobs, the shared `reports` service, the capabilities, reports shipped by other plugins, the link secret kept across a
 * restart, and the routes, commands and Console page of an installed copy.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import type { CliPluginEntry, CliServerPluginRecord } from '@qodalis/cli-server-abstractions';
import * as databasesEntry from '../../plugins/databases/plugin';
import * as jobsEntry from '../../plugins/jobs/plugin';
import * as reportsEntry from '../../plugins/reports/plugin';
import * as auditEntry from '../../plugins/audit/plugin';
import * as usersEntry from '../../plugins/users/plugin';
import { REPORTS_DEFINITIONS_PREFIX, type ICliReports } from '../../plugins/reports/index';
import { createCliServer, type CliServerOptions, type CliServerResult } from '../create-cli-server';
import { runCommand } from './command-test-helpers';
import { sampleReport } from './reports/reports-test-helpers';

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
    const dir = mkdtempSync(join(base, 'qcli-reports-entry-'));
    dirs.push(dir);
    return dir;
}

async function start(dir: string, configure: (b: any) => void, options: CliServerOptions = {}): Promise<CliServerResult> {
    const cli = createCliServer({ dataDir: dir, allowAnonymousAdmin: true, configure, ...options });
    servers.push(cli);
    await cli.serverPlugins.ready();
    return cli;
}

const full = (extra: Record<string, unknown> = {}) => (b: any) => {
    b.addPlugin(databasesEntry, { dialect: 'sqlite', connectionString: 'reports.db', name: 'local' });
    b.addPlugin(jobsEntry);
    b.addPlugin(reportsEntry, { database: 'local', ...extra });
};

describe('reports plugin entry', () => {
    it('loads after databases and jobs: SQLite tables, the shared service, capabilities, a schedule as a job after a restart, the link secret kept', async () => {
        const dir = dataDir();
        const handler = async () => ({ columns: ['plan', 'n'], rows: [['free', 3]] });
        const options = { dataSources: { 'app.h': handler }, publicBaseUrl: 'https://qcli.test' };
        const first = await start(dir, full(options));
        expect(first.serverPlugins.states().map((s) => [s.name, s.status])).toEqual([['databases', 'loaded'], ['jobs', 'loaded'], ['reports', 'loaded']]);
        expect(first.serverPlugins.states().find((s) => s.name === 'reports')).toMatchObject({ package: '@qodalis/cli-server-plugin-reports', source: 'code' });
        expect(first.builder.pluginServices.has('reports')).toBe(true);
        const migrations = (await request(first.app).get(`${V1}/databases/local/migrations`)).body;
        expect(migrations.sources).toContain('qcli-reports');
        expect(migrations.migrations.find((m: any) => m.source === 'qcli-reports')).toMatchObject({ id: '1', status: 'applied' });
        const caps = (await request(first.app).get(`${V1}/capabilities`)).body;
        expect(caps.reports).toMatchObject({ schedules: true, builder: true });
        expect(caps.jobs.filters).toHaveLength(6);

        const def = sampleReport({ id: 'plans', title: 'Plans', datasets: [{ id: 'd', source: { provider: 'code', source: 'app.h' } }], blocks: [{ id: 't', type: 'table', dataset: 'd' }] });
        expect((await request(first.app).post(`${V1}/reports`).send(def)).status).toBe(201);
        const schedule = (await request(first.app).post(`${V1}/reports/plans/schedules`).send({ name: 'Daily', cron: '0 9 * * *', formats: ['json'] })).body;
        const jobs = (await request(first.app).get(`${V1}/jobs`)).body.map((j: any) => j.id);
        expect(jobs).toContain(`reports:schedule:${schedule.id}`);
        expect((await request(first.app).get(`${V1}/jobs/reports:schedule:${schedule.id}`)).body).toMatchObject({ group: 'reports', tags: ['reports', 'report:plans'], schedule: '0 9 * * *' });
        await request(first.app).get(`${V1}/reports/plans/export?format=json`);
        const runId = (await request(first.app).get(`${V1}/reports/plans/runs`)).body.items[0].id;
        const link = (await request(first.app).post(`${V1}/reports/plans/runs/${runId}/link`).send({ format: 'json' })).body;
        expect((await request(first.app).get(link.url.replace('https://qcli.test', ''))).status).toBe(200);
        // with a database the secret is in the store (shared by an API and its workers), not in a file; the restart below checks it is kept
        expect(existsSync(join(dir, 'plugin-data', 'reports', 'link-secret'))).toBe(false);
        expect(existsSync(join(dir, 'reports', 'files', runId))).toBe(true);
        first.eventSocketManager.dispose();

        // after a restart: the report, its run, the schedule's job and the old link are all there
        const second = await start(dir, full(options));
        expect((await request(second.app).get(`${V1}/reports/plans`)).body).toMatchObject({ id: 'plans', origin: 'ui' });
        expect((await request(second.app).get(`${V1}/reports/plans/runs`)).body.total).toBe(1);
        expect((await request(second.app).get(`${V1}/jobs`)).body.map((j: any) => j.id)).toContain(`reports:schedule:${schedule.id}`);
        expect((await request(second.app).get(link.url.replace('https://qcli.test', ''))).status).toBe(200);
        const ran = await request(second.app).post(`${V1}/reports/plans/run`).send({});
        expect(ran.body.datasets.d.rows).toEqual([['free', 3]]);
    });

    it('settings: the defaults, the database a secret-free key, and a database that is not loaded fails the plugin with why; without one it is in memory', async () => {
        const dir = dataDir();
        const memory = await start(dir, (b) => b.addPlugin(reportsEntry));
        expect(memory.serverPlugins.states()[0]).toMatchObject({ name: 'reports', status: 'loaded' });
        expect((await request(memory.app).post(`${V1}/reports`).send(sampleReport({ datasets: [], blocks: [] }))).status).toBe(201);
        const view = await memory.config.get('reports', { hasPermission: () => true, via: 'api' } as never);
        const keys = view.sections.flatMap((s) => s.entries).map((e) => [e.key, e.value]);
        expect(keys).toEqual([['database', null], ['maxRows', 50000], ['timeoutSeconds', 60], ['runRetentionDays', 30], ['filesDir', ''], ['definitionFiles', []], ['definitionDirectory', ''], ['definitionUrls', []], ['definitionUrlToken', null], ['definitionMode', 'code'], ['linkSecret', null]]);

        const broken = await start(dataDir(), (b) => b.addPlugin(reportsEntry, { database: 'missing' }));
        const state = broken.serverPlugins.states()[0];
        expect(state.status).toBe('failed');
        expect(state.error).toMatch(/databases plugin is not loaded/);
    });

    it('plugins that load before reports share reports.definitions:<id>; later ones get the shared service', async () => {
        const dir = dataDir();
        const shipper: CliPluginEntry = {
            plugin: { id: 'jobs-like', package: '@acme/jobs-like' },
            order: 10,
            createPlugin: async (context) => {
                context.services.set(`${REPORTS_DEFINITIONS_PREFIX}jobs`, (reports: ICliReports) => {
                    reports.addDataSource('jobs.runs', async () => ({ columns: ['n'], rows: [[1]] }));
                    reports.add({ id: 'jobs.runs', title: 'Runs', parameters: [], datasets: [{ id: 'd', source: { provider: 'code', source: 'jobs.runs' } }], blocks: [] });
                });
            },
        };
        const late: CliPluginEntry = {
            plugin: { id: 'late', package: '@acme/late' },
            order: 90,
            createPlugin: async (context) => {
                const reports = context.services.get<ICliReports>('reports');
                reports?.add({ id: 'late.report', title: 'Late', parameters: [], datasets: [], blocks: [] });
            },
        };
        const cli = await start(dir, (b) => {
            b.addPlugin(shipper);
            b.addPlugin(reportsEntry);
            b.addPlugin(late);
        });
        expect(cli.serverPlugins.states().map((s) => s.status)).toEqual(['loaded', 'loaded', 'loaded']);
        const list = (await request(cli.app).get(`${V1}/reports`)).body.items;
        expect(list.map((i: any) => [i.id, i.origin])).toEqual([['late.report', 'code'], ['jobs.runs', 'code']]);
        expect((await request(cli.app).post(`${V1}/reports/jobs.runs/run`).send({})).body.datasets.d.rows).toEqual([[1]]);
    });

    it('the jobs, audit and users plugins ship their reports (before and after reports loads)', async () => {
        const dir = dataDir();
        const cli = await start(dir, (b) => {
            b.addPlugin(jobsEntry);
            b.addPlugin(auditEntry);
            b.addPlugin(reportsEntry);
        });
        const ids = (await request(cli.app).get(`${V1}/reports`)).body.items.map((i: any) => i.id);
        expect(ids).toEqual(['audit.actions-per-user', 'jobs.failed-by-job', 'jobs.runs-by-outcome']);
        // a failing job, then the reports read the scheduler's history and the audit log
        const scheduler = cli.builder.pluginServices.get('jobs.scheduler') as any;
        scheduler.register({ executeAsync: async () => { throw new Error('boom'); } }, { id: 'flaky', name: 'Flaky', maxRetries: 0 });
        await scheduler.triggerAsync('flaky').catch(() => undefined);
        await new Promise((r) => setTimeout(r, 100));
        const failed = (await request(cli.app).post(`${V1}/reports/jobs.failed-by-job/run`).send({ params: { range: 'today' } })).body;
        expect(failed.status).toBe('completed');
        expect(failed.datasets.failures.rows.map((r: any[]) => [r[0], r[2]])).toEqual([['flaky', 1]]);
        expect(failed.stats.total.value).toBe(1);
        expect(failed.charts['by-job'].categories).toEqual(['Flaky']);
        const byOutcome = (await request(cli.app).post(`${V1}/reports/jobs.runs-by-outcome/run`).send({})).body;
        expect(byOutcome.datasets.runs.rows.some((r: any[]) => r[1] === 'failed')).toBe(true);
        const audit = (await request(cli.app).post(`${V1}/reports/audit.actions-per-user/run`).send({})).body;
        expect(audit.status).toBe('completed');

        const withUsers = await start(dataDir(), (b) => {
            b.addPlugin(usersEntry, { defaultAdminPassword: 'rootpass1', protectServer: false });
            b.addPlugin(reportsEntry);
        });
        expect(withUsers.serverPlugins.states().map((s) => s.status)).toEqual(['loaded', 'loaded']);
        const login = await request(withUsers.app).post(`${V1}/sessions`).send({ username: 'root', password: 'rootpass1' });
        const signups = (await request(withUsers.app).post(`${V1}/reports/users.signups-per-week/run`).set('Authorization', `Bearer ${login.body.token}`).send({ params: { range: 'last-7-days' }, timeZone: 'UTC' })).body;
        expect(signups.status).toBe('completed');
        expect(signups.stats.total.value).toBe(1);
        expect(signups.charts['by-week'].series[0].values.some((v: number) => v === 1)).toBe(true);
    });

    it('an installed copy (the store) adds the routes, the commands and the Console page', async () => {
        const dir = dataDir();
        const pkgDir = join(ROOT, 'plugins', 'reports');
        const version = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).version;
        const target = join(dir, 'server-plugins', 'node_modules', '@qodalis', 'cli-server-plugin-reports');
        mkdirSync(target, { recursive: true });
        for (const f of ['package.json', 'dist']) cpSync(join(pkgDir, f), join(target, f), { recursive: true });
        // the Console build the package ships (copied by copy-console at publish)
        mkdirSync(join(target, 'console'), { recursive: true });
        writeFileSync(join(target, 'console', 'extension.js'), '/*! @qodalis/console-module-reports 1.0.0 */\nexport default {};\n');
        const record: CliServerPluginRecord = { name: 'reports', package: '@qodalis/cli-server-plugin-reports', version, integrity: 'sha512-test', installedAt: '2026-12-19T10:00:00.000Z', installedBy: 'admin' };
        writeFileSync(join(dir, 'server-plugins', 'installed.json'), JSON.stringify({ plugins: [record] }));
        const cli = await start(dir, () => undefined);
        expect(cli.serverPlugins.states()[0]).toMatchObject({ name: 'reports', status: 'loaded', source: 'marketplace' });
        expect((await request(cli.app).get(`${V1}/reports`)).body).toEqual({ items: [], total: 0 });
        await request(cli.app).post(`${V1}/reports`).send(sampleReport({ datasets: [], blocks: [] }));
        expect((await runCommand(cli, 'reports list')).plain).toContain('sales');
        const page = await request(cli.app).get('/qcli/reports/extension.js');
        expect(page.status).toBe(200);
        expect(page.text).toContain('export default');
        expect(cli.builder.consoleExtensions.find((e) => e.id === 'reports')).toMatchObject({ group: 'insights', permission: 'reports:read', widgets: ['overview'], entry: expect.stringMatching(/^\/qcli\/reports\/extension\.js/) });
    });
});
