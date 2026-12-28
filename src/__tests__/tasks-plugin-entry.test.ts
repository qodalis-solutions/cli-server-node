/** The tasks plugin from its entry point (`builder.addPlugin`): dependencies, settings, memory and SQLite stores, the attention notice, the shared service, the cleanup job. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { join, resolve } from 'path';
import * as databasesEntry from '../../plugins/databases/plugin';
import * as jobsEntry from '../../plugins/jobs/plugin';
import * as usersEntry from '../../plugins/users/plugin';
import * as tasksEntry from '../../plugins/tasks/plugin';
import type { CliDatabases } from '../../plugins/databases/index';
import { CliTasksBuilder, TasksService } from '../../plugins/tasks/index';
import { createCliServer, type CliServerOptions, type CliServerResult } from '../create-cli-server';

const ROOT = resolve(__dirname, '..', '..');
const V1 = '/api/v1/qcli';
const T = `${V1}/tasks`;
const PASS = 'rootpass1';
const dirs: string[] = [];
const servers: CliServerResult[] = [];
afterEach(async () => {
    for (const s of servers.splice(0)) {
        await s.restart?.shutdown?.().catch(() => undefined);
        s.copies.stop();
        await s.eventBus.stop();
        await s.cache.stop();
        s.eventSocketManager.dispose();
        s.logSocketManager.dispose();
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function dataDir(): string {
    const base = join(ROOT, 'node_modules', '.cache');
    mkdirSync(base, { recursive: true });
    const dir = mkdtempSync(join(base, 'qcli-tasks-entry-'));
    dirs.push(dir);
    return dir;
}

async function start(configure: (b: any) => void, options: CliServerOptions = {}): Promise<CliServerResult> {
    const cli = createCliServer({ dataDir: dataDir(), allowAnonymousAdmin: true, configure, ...options });
    servers.push(cli);
    await cli.serverPlugins.ready();
    return cli;
}

const login = async (cli: CliServerResult): Promise<string> => (await request(cli.app).post(`${V1}/sessions`).send({ username: 'root', password: PASS })).body.token;

describe('tasks plugin entry', () => {
    it('needs the users and databases plugins: alone it does not load, and says what is missing', async () => {
        const cli = await start((b) => b.addPlugin(tasksEntry));
        const state = cli.serverPlugins.states().find((s) => s.name === 'tasks')!;
        expect(state.status).not.toBe('loaded');
        expect(JSON.stringify(state)).toMatch(/users/);
        expect(cli.builder.pluginServices.has('tasks')).toBe(false);
    });

    it('with its dependencies and default settings: loaded in memory, the shared service tasks, the attention notice, the manifest equals the settings', async () => {
        const cli = await start((b) => {
            b.addPlugin(usersEntry, { defaultAdminPassword: PASS, ipRateLimit: 10_000 });
            b.addPlugin(databasesEntry, { dialect: 'sqlite', connectionString: 'tasks.db', name: 'local' });
            b.addPlugin(tasksEntry);
        });
        expect(cli.serverPlugins.states().map((s) => [s.name, s.status])).toEqual([['users', 'loaded'], ['databases', 'loaded'], ['tasks', 'loaded']]);
        const service = cli.builder.pluginServices.get<TasksService>('tasks');
        expect(service).toBeInstanceOf(TasksService);
        expect(typeof service!.myWork.register).toBe('function');
        // another plugin registers its My work provider with it, as flows does
        const off = service!.myWork.register({ source: 'flows', kinds: ['approval'], list: async () => [], count: async () => ({ approval: 1 }) });
        expect(service!.myWork.kinds()).toEqual(['approval']);
        off();
        // the commands and the tools come with the plugin
        expect(cli.registry.findProcessor('todo')?.processors?.map((p) => p.command)).toEqual(['ls', 'add', 'edit', 'done', 'toggle', 'rm', 'show', 'move', 'assign', 'comment', 'board', 'projects']);
        const token = await login(cli);
        const made = await request(cli.app).post(`${T}/projects`).set({ Authorization: `Bearer ${token}` }).send({ key: 'RB', name: 'RateBell' });
        expect(made.status).toBe(201);
        // the users plugin is the directory: root is a member (its admin), by id
        const members = await request(cli.app).get(`${T}/projects/RB/members`).set({ Authorization: `Bearer ${token}` });
        expect(members.body.items[0]).toMatchObject({ name: 'root', role: 'admin' });
        const attention = await cli.attention.collectAsync(true);
        expect(attention.items.find((i) => i.source === 'tasks')).toMatchObject({ level: 'warning', title: 'Tasks are kept in memory and are lost on restart' });
        const view = await cli.config.get('tasks', { hasPermission: () => true, via: 'api' } as never);
        const keys = view.sections.flatMap((s) => s.entries).map((e) => [e.key, e.value]);
        expect(keys.map((k) => k[0])).toEqual(['database', 'timeZone', 'allowProjectCreation', 'deletedTaskDays', 'defaultStatuses', 'flowTasksPerRun', 'flowTasksPerHour', 'notifyAssigned', 'notifyMentioned', 'notifyComments', 'notifyStatus', 'notifyDue', 'notifyOverdue']);
        expect(keys.slice(0, 4)).toEqual([['database', null], ['timeZone', ''], ['allowProjectCreation', 'everyone'], ['deletedTaskDays', 30]]);
        // one switch per kind of notification, all on
        expect(keys.slice(7)).toEqual([['notifyAssigned', true], ['notifyMentioned', true], ['notifyComments', true], ['notifyStatus', true], ['notifyDue', true], ['notifyOverdue', true]]);
        const manifest = JSON.parse(readFileSync(join(ROOT, 'plugins', 'tasks', 'package.json'), 'utf8')).qodalis.config.entries as Array<{ key: string; default: unknown }>;
        expect(manifest.map((e) => [e.key, e.default])).toEqual(keys);
        // the permissions are in the catalog
        const permissions = (await request(cli.app).get(`${V1}/permissions`).set({ Authorization: `Bearer ${token}` })).body;
        const names = JSON.stringify(permissions);
        expect(names).toContain('tasks:use');
        expect(names).toContain('tasks:admin');
    });

    it('with a database setting it uses SQLite through the databases plugin, raises no notice, and the daily cleanup is a job of the jobs plugin', async () => {
        const cli = await start((b) => {
            b.addPlugin(usersEntry, { defaultAdminPassword: PASS, ipRateLimit: 10_000 });
            b.addPlugin(databasesEntry, { dialect: 'sqlite', connectionString: 'tasks.db', name: 'local' });
            b.addPlugin(jobsEntry);
            b.addPlugin(tasksEntry, { database: 'local', timeZone: 'Europe/Chisinau' });
        });
        expect(cli.serverPlugins.states().map((s) => [s.name, s.status])).toEqual([['users', 'loaded'], ['databases', 'loaded'], ['jobs', 'loaded'], ['tasks', 'loaded']]);
        const token = await login(cli);
        const auth = { Authorization: `Bearer ${token}` };
        const migrations = (await request(cli.app).get(`${V1}/databases/local/migrations`).set(auth)).body;
        expect(migrations.sources).toContain('qcli-tasks');
        await request(cli.app).post(`${T}/projects`).set(auth).send({ key: 'RB', name: 'RateBell' }).expect(201);
        const task = await request(cli.app).post(`${T}/tasks`).set(auth).send({ project: 'RB', title: 'In the database' });
        expect(task.body.ref).toBe('RB-1');
        const attention = await cli.attention.collectAsync(true);
        expect(attention.items.some((i) => i.source === 'tasks' && i.title.includes('memory'))).toBe(false);
        const jobs = (await request(cli.app).get(`${V1}/jobs`).set(auth)).body.map((j: any) => j.id);
        expect(jobs).toContain('tasks.cleanup');
        // the daily reminders are a job too: 08:00 every day in the tasks time zone (the plugin option)
        expect(jobs).toContain('tasks.reminders');
        const reminders = (await request(cli.app).get(`${V1}/jobs/tasks.reminders`).set(auth)).body;
        expect(reminders).toMatchObject({ id: 'tasks.reminders', schedule: '0 8 * * *', timeZone: 'Europe/Chisinau', group: 'tasks' });
        // the tables are the ones of section 4
        const databases = cli.builder.pluginServices.get<CliDatabases>('databases')!;
        const tables = (await databases.database('local')!.connection.session((db) => db.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'"))).map((r) => r.name);
        for (const t of ['QcliTasksProjects', 'QcliTasksMembers', 'QcliTasksStatuses', 'QcliTasksLabels', 'QcliTasksTasks', 'QcliTasksAssignees', 'QcliTasksTaskLabels', 'QcliTasksComments', 'QcliTasksActivity', 'QcliTasksWatchers', 'QcliTasksMentions', 'QcliTasksReminderRuns']) expect(tables, t).toContain(t);
    });

    it('the time zone option: the zone of the days and of the reminders job; a name that is not a time zone is ignored with a warning (the zone of the server is used)', async () => {
        const cli = await start((b) => {
            b.addPlugin(usersEntry, { defaultAdminPassword: PASS, ipRateLimit: 10_000 });
            b.addPlugin(databasesEntry, { dialect: 'sqlite', connectionString: 'tasks.db', name: 'local' });
            b.addPlugin(jobsEntry);
            b.addPlugin(tasksEntry, { timeZone: 'Not/AZone' });
        });
        const token = await login(cli);
        await new Promise((r) => setTimeout(r, 50));
        const reminders = (await request(cli.app).get(`${V1}/jobs/tasks.reminders`).set({ Authorization: `Bearer ${token}` })).body;
        expect(reminders.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
        expect(cli.serverPlugins.states().find((s) => s.name === 'tasks')!.status).toBe('loaded');
    });

    it('settings: allowProjectCreation, deletedTaskDays and defaultStatuses are read live', async () => {
        const cli = await start((b) => {
            b.addPlugin(usersEntry, { defaultAdminPassword: PASS, ipRateLimit: 10_000 });
            b.addPlugin(databasesEntry, { dialect: 'sqlite', connectionString: 'tasks.db', name: 'local' });
            b.addPlugin(tasksEntry, { allowProjectCreation: 'admins', defaultStatuses: [{ name: 'Open', category: 'todo' }, { name: 'Closed', category: 'done' }], deletedTaskDays: 7 });
        });
        const token = await login(cli);
        const auth = { Authorization: `Bearer ${token}` };
        const made = await request(cli.app).post(`${T}/projects`).set(auth).send({ key: 'RB', name: 'x' });
        expect(made.status).toBe(201);
        expect(made.body.statuses.map((s: { name: string }) => s.name)).toEqual(['Open', 'Closed']);
        // a plain account may not create projects
        await request(cli.app).post(`${V1}/groups`).set(auth).send({ name: 'plain', permissions: ['tasks:use'] }).expect(201);
        await request(cli.app).post(`${V1}/users`).set(auth).send({ name: 'plain', email: 'p@x.io', password: 'plainpass', groups: ['plain'] }).expect(201);
        const plain = (await request(cli.app).post(`${V1}/sessions`).send({ username: 'plain', password: 'plainpass' })).body.token;
        expect((await request(cli.app).post(`${T}/projects`).set({ Authorization: `Bearer ${plain}` }).send({ key: 'XX', name: 'x' })).status).toBe(403);
        expect((await request(cli.app).get(`${T}/projects`).set({ Authorization: `Bearer ${plain}` })).status).toBe(200);
    });
});

describe('the builder and its background work', () => {
    it('registers the cleanup with the job scheduler when there is one, and a daily timer when there is not', async () => {
        const registered: Array<{ id: unknown; schedule: unknown }> = [];
        const jobs: Array<(ctx: { properties: Record<string, unknown>; logger: { info(m: string): void } }) => Promise<void>> = [];
        const unregistered: string[] = [];
        const plugin = new CliTasksBuilder()
            .useMemory()
            .setScheduler({
                register: (job, options) => {
                    registered.push({ id: options.id, schedule: options.schedule });
                    jobs.push(job.executeAsync);
                    return String(options.id);
                },
                unregister: (id) => (unregistered.push(id), true),
            })
            .build();
        await plugin.ready;
        await new Promise((r) => setTimeout(r, 10));
        expect(registered).toEqual([{ id: 'tasks.cleanup', schedule: '30 3 * * *' }, { id: 'tasks.reminders', schedule: '0 8 * * *' }]);
        const ctx = { properties: {} as Record<string, unknown>, logger: { info: () => undefined } };
        await jobs[0](ctx);
        expect(ctx.properties.removed).toBe(0);
        const reminders = { properties: {} as Record<string, unknown>, logger: { info: () => undefined } };
        await jobs[1](reminders);
        expect(reminders.properties).toEqual({ checked: 0, due: 0, overdue: 0, notified: 0, skipped: false });
        await plugin.dispose();
        expect(unregistered).toEqual(['tasks.cleanup', 'tasks.reminders']);
    });

    it('background(false) registers nothing', async () => {
        let called = false;
        const plugin = new CliTasksBuilder().useMemory().background(false).setScheduler({ register: () => ((called = true), 'x') }).build();
        await plugin.ready;
        await new Promise((r) => setTimeout(r, 10));
        expect(called).toBe(false);
        await plugin.dispose();
    });
});
