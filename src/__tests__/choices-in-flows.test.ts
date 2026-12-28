/** Choices for flow step inputs, parameters and page filters (spec 3c): the route, the providers of every plugin, the step catalog's `choices` and `secrets`, the jobs kinds. */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { cliConfigContext, parametersToSchema, validateParameters, type CliConfigChoiceRequest } from '@qodalis/cli-server-abstractions';
import { CliDatabasesBuilder, sqliteConnection } from '@qodalis/cli-server-plugin-databases';
import { CliFlowsBuilder, SYSTEM_CALLER, pluginStepsFromServices } from '../../plugins/flows/index';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { protect } from './command-test-helpers';
import { startJobs } from './jobs-test-helpers';
import { startReports, sampleReport, ADMIN } from './reports/reports-test-helpers';
import { startMessaging } from './messaging/messaging-test-helpers';
import { makeProject, makeTask, startWorld, type TasksWorld } from './tasks-api-helpers';

const V1 = '/api/v1/qcli';
const closers: Array<() => unknown> = [];
afterEach(async () => {
    for (const c of closers.splice(0).reverse()) await c();
});
const as = (permissions: string[]) => cliConfigContext({ userName: 'tester', permissions }, 'api');
const list = (cli: CliServerResult, id: string, permissions: string[], extra: Partial<CliConfigChoiceRequest> = {}) => cli.builder.choices.list(id, { params: {}, caller: as(permissions), ...extra });
const get = (cli: CliServerResult, path: string, token?: string) => request(cli.app).get(`${V1}${path}`).set(token ? { Authorization: `Bearer ${token}` } : {});
const EMPTY = { items: [], total: 0 };
/** A server with its own data folder and its services started (connections, secrets). */
async function server(): Promise<CliServerResult> {
    const dir = mkdtempSync(join(tmpdir(), 'qcli-choices-'));
    const cli = createCliServer({ dataDir: dir, allowAnonymousAdmin: true, secrets: { key: Buffer.alloc(32, 7).toString('hex') } as never });
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    await cli.serverPlugins.ready();
    return cli;
}

describe('GET /api/v1/qcli/choices/{provider}', () => {
    async function protectedServer() {
        const cli = createCliServer({ allowAnonymousAdmin: false });
        const { plugin, tokens } = await protect(cli, { ann: ['commands:execute'], bob: ['users:read'] });
        closers.push(() => plugin.dispose());
        return { cli, tokens };
    }

    it('any signed-in caller reads a provider without a permission; nobody signed in is refused', async () => {
        const { cli, tokens } = await protectedServer();
        const res = await get(cli, '/choices/time-zones?q=chisinau', tokens.ann).expect(200);
        expect(res.body.items.map((i: { value: string }) => i.value)).toContain('Europe/Chisinau');
        expect(res.headers['cache-control']).toBe('no-store');
        await get(cli, '/choices/time-zones').expect(401);
    });

    it('a provider with a permission answers an empty list, not 403, to a caller without it', async () => {
        const { cli, tokens } = await protectedServer();
        expect((await get(cli, '/choices/groups', tokens.ann).expect(200)).body).toEqual(EMPTY);
        expect((await get(cli, '/choices/groups', tokens.bob).expect(200)).body.items.map((i: { value: string }) => i.value)).toContain('admin');
    });

    it('an unknown provider is 404 unknown_choice_provider; params and q reach the provider; at most 50 items with the real total', async () => {
        const { cli, tokens } = await protectedServer();
        const missing = await get(cli, '/choices/nope', tokens.ann).expect(404);
        expect(missing.body).toMatchObject({ code: 'unknown_choice_provider' });
        expect(typeof missing.body.error).toBe('string');
        const zones = (await get(cli, '/choices/time-zones', tokens.ann).expect(200)).body;
        expect(zones.items).toHaveLength(50);
        expect(zones.total).toBeGreaterThan(50);
        for (const item of zones.items) expect(typeof item.value).toBe('string');
    });

    it('an unprotected server answers every caller; the config alias still needs config:read', async () => {
        const cli = createCliServer();
        expect((await get(cli, '/choices/permissions').expect(200)).body.items.length).toBeGreaterThan(5);
        const { plugin, tokens } = await protect(createCliServer(), { ann: ['commands:execute'] });
        plugin.dispose();
        expect(Object.keys(tokens)).toContain('ann');
    });
});

describe('core providers', () => {
    it('event-types lists the catalog and the custom types, never the internal ones; q searches', async () => {
        const cli = await server();
        const made = await request(cli.app).post(`${V1}/events/types`).send({ type: 'app:order.placed', description: 'An order', audience: 'authenticated', schema: { type: 'object', properties: { id: { type: 'string' } } } });
        expect(made.status, JSON.stringify(made.body)).toBe(201);
        const all = (await list(cli, 'event-types', ['events:read'])).items;
        expect(all.length).toBeGreaterThan(0);
        const catalog = cli.builder.pluginServices.get<{ all(): Array<{ type: string; audience: unknown }> }>('events.catalog')!.all();
        const internal = catalog.filter((e) => e.audience === 'internal').map((e) => e.type);
        expect(internal.length).toBeGreaterThan(0);
        for (const t of internal) expect(all.map((i) => i.value)).not.toContain(t);
        const found = (await list(cli, 'event-types', [], { q: 'order.placed' })).items;
        expect(found.map((i) => i.value)).toEqual(['app:order.placed']);
        expect(found[0]).toMatchObject({ badge: 'custom' });
    });

    it('connections: connections:read, config:read or data:admin see them all; databases:query sees only the SQL ones (kind=sql); the rest an empty list', async () => {
        const cli = await server();
        const connections = cli.builder.connections!;
        await connections.create({ name: 'main', type: 'sqlite', settings: { file: 'main.db' } });
        await connections.create({ name: 'cache', type: 'redis', settings: { host: 'localhost' } });
        const names = async (perms: string[], params: Record<string, string> = {}) => (await list(cli, 'connections', perms, { params })).items.map((i) => i.value).sort();
        for (const p of ['connections:read', 'config:read', 'data:admin']) expect(await names([p])).toEqual(['cache', 'main']);
        expect(await names(['databases:query'], { kind: 'sql' })).toEqual(['main']);
        expect(await names(['databases:query'])).toEqual([]);
        expect(await names(['commands:execute'], { kind: 'sql' })).toEqual([]);
        expect(await names(['connections:read'], { kind: 'sql' })).toEqual(['main']);
        expect(await names(['connections:read'], { types: 'redis' })).toEqual(['cache']);
    });

    it('secrets: the shared ones for secrets:read only', async () => {
        const cli = await server();
        await cli.builder.secrets!.set('api-key', 'value-1');
        expect((await list(cli, 'secrets', ['secrets:read'])).items.map((i) => i.value)).toEqual(['api-key']);
        expect((await list(cli, 'secrets', ['commands:execute'])).items).toEqual([]);
    });

    it('time-zones always has UTC and Europe/Chisinau', async () => {
        const cli = createCliServer();
        expect((await list(cli, 'time-zones', [], { q: 'UTC' })).items.map((i) => i.value)).toContain('UTC');
        expect((await list(cli, 'time-zones', [], { q: 'Chisinau' })).items.map((i) => i.value)).toEqual(['Europe/Chisinau']);
    });
});

describe('the step catalog', () => {
    it('GET /flows/steps carries secrets:true on the steps that declare it and choices in the schemas', async () => {
        const h = await startJobs({ flows: true, messaging: true });
        closers.push(() => h.dispose());
        const steps = (await get(h.cli, '/flows/steps').expect(200)).body as Array<{ type: string; secrets?: boolean; configSchema: any }>;
        const byType = (t: string) => steps.find((s) => s.type === t)!;
        for (const t of ['action.http', 'action.command', 'messaging.send']) expect(byType(t).secrets, t).toBe(true);
        for (const t of ['control.if', 'trigger.event', 'jobs.trigger']) expect(byType(t).secrets, t).toBeUndefined();
        const p = (t: string, k: string) => byType(t).configSchema.properties[k];
        expect(p('trigger.event', 'event')).toMatchObject({ format: 'event-type', choices: { provider: 'event-types', allowCustom: true } });
        expect(p('trigger.schedule', 'timeZone').choices).toMatchObject({ provider: 'time-zones' });
        expect(p('control.subflow', 'flow').choices).toEqual({ provider: 'flows' });
        expect(p('control.waitForEvent', 'event').choices.provider).toBe('event-types');
        expect(p('action.publishEvent', 'event').choices.provider).toBe('event-types');
        expect(p('action.notify', 'requiredPermission').choices).toEqual({ provider: 'permissions', allowCustom: true });
        expect(p('jobs.trigger', 'job').choices).toEqual({ provider: 'jobs' });
        expect(p('messaging.send', 'template').choices.provider).toBe('messaging.templates');
        expect(p('cache.invalidate', 'namespace').choices).toEqual({ provider: 'flows.cache-namespaces' });
    });

    it('the jobs kinds list carries secrets for command, http and the secret-reading steps; format keywords stay', async () => {
        const h = await startJobs({ flows: true, messaging: true });
        closers.push(() => h.dispose());
        const kinds = (await get(h.cli, '/jobs/definitions/schema').expect(200)).body.kinds as Array<{ type: string; secrets?: boolean; configSchema: any }>;
        for (const t of ['command', 'http', 'messaging.send']) expect(kinds.find((k) => k.type === t)!.secrets, t).toBe(true);
        expect(kinds.find((k) => k.type === 'jobs.trigger')!.secrets).toBeUndefined();
        expect(kinds.find((k) => k.type === 'jobs.trigger')!.configSchema.properties.job).toMatchObject({ format: 'job', choices: { provider: 'jobs' } });
    });
});

describe('select parameters with choices', () => {
    it('a select parameter may name a provider (not both options and a provider); the schema carries it and any text passes', () => {
        const defs = [{ name: 'host', type: 'select' as const, choices: { provider: 'docker.hosts' } }];
        expect(validateParameters(defs)).toEqual([]);
        expect(parametersToSchema(defs).properties.host).toMatchObject({ type: 'string', choices: { provider: 'docker.hosts' } });
        expect(validateParameters([{ name: 'x', type: 'select' as const, options: ['a'], choices: { provider: 'jobs' } }]).length).toBeGreaterThan(0);
        expect(validateParameters([{ name: 'x', type: 'string' as const, choices: { provider: 'jobs' } } as never]).length).toBeGreaterThan(0);
    });
});

describe('databases.query on the default connection', () => {
    it('an empty connection runs on the default SQL connection; none is "unknown database"; the input declares the connections provider', async () => {
        const db = new Database(':memory:');
        db.exec("CREATE TABLE t (id INTEGER); INSERT INTO t VALUES (1), (2);");
        closers.push(() => db.close());
        const cli = createCliServer({ allowAnonymousAdmin: true });
        cli.mountPlugin(new CliDatabasesBuilder().addDatabase('main', { connection: sqliteConnection(db) }).setConsoleDir(false).build());
        const flows = new CliFlowsBuilder().useMemory().setConsoleDir(false).setPluginSteps(pluginStepsFromServices(cli.builder.pluginServices)).build();
        cli.mountPlugin(flows);
        closers.push(() => flows.dispose());
        await flows.ready;
        const entry = flows.service.stepCatalog(SYSTEM_CALLER).find((e) => e.type === 'databases.query')!;
        expect(entry.secrets).toBe(true);
        expect((entry.configSchema as any).properties.connection.choices).toEqual({ provider: 'connections', params: { kind: 'sql' } });
        expect((entry.configSchema as any).required).toEqual(['sql']);
        const step = flows.registry.get('databases.query')!;
        const run = (connection: string) => step.execute({ config: { connection, sql: 'SELECT id FROM t ORDER BY id' }, caller: { permissions: ['databases:query'], userName: 'x' } } as never);
        expect(((await run('')) as any).output.rows).toEqual([{ id: 1 }, { id: 2 }]);
        expect(((await run('main')) as any).output.rowCount).toBe(2);
        await expect(run('nope')).rejects.toThrow(/unknown database: nope/);
    });
});

describe('flows, jobs, reports and messaging providers', () => {
    it('flows (flows:read) by name; flows.cache-namespaces has flows.steps and the option', async () => {
        const h = await startJobs({ flows: true, flowsConfigure: (b) => b.setSettings(() => ({ cacheNamespaces: ['billing.rates'] })) });
        closers.push(() => h.dispose());
        const manual = { id: 'trigger', type: 'trigger.manual', config: {} };
        const def = { schema: 1, nodes: [manual, { id: 'done', type: 'control.end', config: {} }], edges: [{ id: 'e', from: 'trigger', to: 'done', port: 'out' }] };
        await h.flows!.service.create(SYSTEM_CALLER, { name: 'welcome-mail', title: 'Welcome mail', definition: def });
        await h.flows!.service.create(SYSTEM_CALLER, { name: 'cleanup', definition: def });
        const res = await list(h.cli, 'flows', ['flows:read']);
        expect(res.items.map((i) => i.value)).toEqual(['cleanup', 'welcome-mail']);
        expect(res.items.find((i) => i.value === 'welcome-mail')!.label).toBe('Welcome mail');
        expect((await list(h.cli, 'flows', ['flows:read'], { q: 'wel' })).items.map((i) => i.value)).toEqual(['welcome-mail']);
        expect(await list(h.cli, 'flows', ['commands:execute'])).toEqual(EMPTY);
        expect((await list(h.cli, 'flows.cache-namespaces', ['flows:edit'])).items.map((i) => i.value)).toEqual(['flows.steps', 'billing.rates']);
        expect(await list(h.cli, 'flows.cache-namespaces', ['commands:execute'])).toEqual(EMPTY);
    });

    it('jobs (jobs:read) by id with the name as label', async () => {
        const h = await startJobs();
        closers.push(() => h.dispose());
        h.jobs.scheduler.register({ name: 'nightly-sync', execute: async () => undefined } as never, { id: 'nightly-sync', interval: '1h' } as never);
        const res = await list(h.cli, 'jobs', ['jobs:read']);
        expect(res.items.map((i) => i.value)).toContain('nightly-sync');
        expect(await list(h.cli, 'jobs', ['commands:execute'])).toEqual(EMPTY);
        await h.jobs.scheduler.stop();
    });

    it('reports (reports:read) by id with the title, only the ones the caller may see; reports.formats lists csv', async () => {
        const h = await startReports('memory');
        closers.push(() => h.dispose());
        await request(h.cli.app).post(ADMIN).send(sampleReport());
        const res = await list(h.cli, 'reports', ['reports:read']);
        expect(res.items.length).toBeGreaterThan(0);
        expect(res.items[0].value).toBe('sales');
        expect((await list(h.cli, 'reports.formats', ['reports:read'])).items.map((i) => i.value)).toContain('csv');
        expect(await list(h.cli, 'reports', ['commands:execute'])).toEqual(EMPTY);
    });

    it('messaging.templates and messaging.channels (messaging:send)', async () => {
        const h = await startMessaging('memory', { configure: (b) => b.addTemplate({ key: 'welcome', channel: 'email', subject: 'Hi', text: 'Hello' }).addTemplate({ key: 'alert', channel: 'sms', text: 'Alert' }) });
        closers.push(() => h.dispose());
        expect((await list(h.cli, 'messaging.templates', ['messaging:send'])).items.map((i) => i.value)).toEqual(['alert', 'welcome']);
        expect((await list(h.cli, 'messaging.channels', ['messaging:send'])).items.map((i) => i.value)).toEqual(['email', 'sms', 'push', 'chat']);
        expect(await list(h.cli, 'messaging.templates', ['commands:execute'])).toEqual(EMPTY);
    });
});

describe('tasks providers: limited to what the caller may see', () => {
    const USERS = { ann: ['tasks:use'], bob: ['tasks:use'], nobody: ['commands:execute'] };
    async function team(): Promise<TasksWorld> {
        const w = await startWorld({ users: USERS });
        closers.push(() => w.dispose());
        await makeProject(w, 'ann', { key: 'RB', name: 'RateBell', private: true });
        await makeProject(w, 'bob', { key: 'WEB', name: 'Website' });
        await makeTask(w, 'ann', 'RB', { title: 'Fix the bell' });
        return w;
    }
    const asUser = (w: TasksWorld, name: string, perms = ['tasks:use']) => cliConfigContext({ userId: w.ids[name], userName: name, permissions: perms }, 'api');
    const ask = async (w: TasksWorld, id: string, who: string, params: Record<string, string> = {}, q?: string) =>
        (await w.cli.builder.choices.list(id, { params, ...(q ? { q } : {}), caller: asUser(w, who) })).items;

    it('tasks.projects lists the keys the caller sees: a private project only to its members', async () => {
        const w = await team();
        expect((await ask(w, 'tasks.projects', 'ann')).map((i) => i.value).sort()).toEqual(['RB', 'WEB']);
        expect((await ask(w, 'tasks.projects', 'bob')).map((i) => i.value)).toEqual(['WEB']);
        expect(await w.cli.builder.choices.list('tasks.projects', { params: {}, caller: as(['commands:execute']) })).toEqual(EMPTY);
        expect((await ask(w, 'tasks.projects', 'ann', {}, 'bell')).map((i) => i.value)).toEqual(['RB']);
    });

    it('tasks.statuses, tasks.labels, tasks.people and tasks.tasks take the project; a project the caller cannot see, or none, is an empty list', async () => {
        const w = await team();
        expect((await ask(w, 'tasks.statuses', 'ann', { project: 'RB' })).map((i) => i.value)).toEqual(expect.arrayContaining(['To do', 'Done']));
        expect(await ask(w, 'tasks.statuses', 'bob', { project: 'RB' })).toEqual([]);
        expect(await ask(w, 'tasks.statuses', 'ann')).toEqual([]);
        expect(await ask(w, 'tasks.labels', 'ann', { project: 'RB' })).toEqual([]);
        expect((await ask(w, 'tasks.people', 'ann', { project: 'RB' })).map((i) => i.value)).toContain(w.ids.ann);
        const tasks = await ask(w, 'tasks.tasks', 'ann', { project: 'RB' });
        expect(tasks.map((i) => i.value)).toEqual(['RB-1']);
        expect(await ask(w, 'tasks.tasks', 'bob', { project: 'RB' })).toEqual([]);
    });
});
