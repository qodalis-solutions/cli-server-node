/** The tasks and flows plugins mounted together, in either order, on one server with the users plugin: the world of the tests of section 19. */
import Database from 'better-sqlite3';
import request from 'supertest';
import { COMMANDS_EXECUTOR_SERVICE, type CliEvent, type CliPluginCommandExecutor } from '@qodalis/cli-server-abstractions';
import { DEFAULT_TASKS_SETTINGS, type TasksSettings } from '../../plugins/tasks/service';
import { createCliServer, type CliServerResult } from '../create-cli-server';
import { CliTasksBuilder, type CliTasksPluginResult } from '../../plugins/tasks/index';
import { CliFlowsBuilder, SYSTEM_CALLER, type CliFlowsPluginResult } from '../../plugins/flows/index';
import { protect } from './command-test-helpers';
import { countingConnection } from './tasks-test-helpers';

export const TASKS = '/api/v1/qcli/tasks';
export const FLOWS = '/api/v1/qcli/flows';

export type Order = 'tasks-first' | 'flows-first';
export const ORDERS: Order[] = ['tasks-first', 'flows-first'];

export interface Both {
    cli: CliServerResult;
    tasks: CliTasksPluginResult;
    flows: CliFlowsPluginResult;
    statements: string[];
    ids: Record<string, string>;
    tokens: Record<string, string>;
    events: CliEvent[];
    users: Awaited<ReturnType<typeof protect>>['plugin'];
    api(method: 'get' | 'post' | 'put' | 'delete', path: string, who?: string, body?: object): request.Test;
    flowApi(method: 'get' | 'post' | 'put' | 'delete', path: string, who?: string, body?: object): request.Test;
    dispose(): Promise<void>;
}

const open: Array<() => Promise<void>> = [];
export async function disposeBoth(): Promise<void> {
    for (const close of open.splice(0)) await close();
}

export interface BothOptions {
    order?: Order;
    store?: 'memory' | 'sql';
    users?: Record<string, string[]>;
    /** Mount only one of the plugins. */
    only?: 'tasks' | 'flows';
    flowsBackground?: boolean;
    configureFlows?: (b: CliFlowsBuilder) => void;
    /** `action.command` runs through the server's command executor. */
    commands?: boolean;
    /** Overrides of the tasks settings (`flowTasksPerRun`, ...). */
    tasksSettings?: Partial<TasksSettings>;
}

export async function startBoth(options: BothOptions = {}): Promise<Both> {
    const cli = createCliServer({ allowAnonymousAdmin: true, notifications: { file: false } });
    const tasksBuilder = new CliTasksBuilder().background(false);
    if (options.tasksSettings) tasksBuilder.setSettings(() => ({ ...DEFAULT_TASKS_SETTINGS, ...options.tasksSettings }));
    let db: Database.Database | undefined;
    let statements: string[] = [];
    if (options.store === 'sql') {
        db = new Database(':memory:');
        const counted = countingConnection(db);
        statements = counted.statements;
        tasksBuilder.useConnection(counted.connection);
    } else tasksBuilder.useMemory();
    const tasks = tasksBuilder.build();
    const flowsBuilder = new CliFlowsBuilder().useMemory().setConsoleDir(false);
    if (options.flowsBackground === false) flowsBuilder.background(false);
    if (options.commands) flowsBuilder.setExecutor(() => cli.builder.pluginServices.get<CliPluginCommandExecutor>(COMMANDS_EXECUTOR_SERVICE));
    options.configureFlows?.(flowsBuilder);
    const flows = flowsBuilder.build();
    const mount = options.only === 'tasks' ? [tasks] : options.only === 'flows' ? [flows] : options.order === 'flows-first' ? [flows, tasks] : [tasks, flows];
    for (const plugin of mount) cli.mountPlugin(plugin as never);
    await Promise.all([tasks.ready, flows.ready]);
    await cli.startEvents();
    const events: CliEvent[] = [];
    cli.eventBus.subscribe('*', (e) => void events.push(e));
    const auth = await protect(cli, options.users ?? {});
    const ids: Record<string, string> = {};
    for (const name of Object.keys(auth.tokens)) ids[name] = (await auth.plugin.userStore.getUser(name))!.id;
    const call = (prefix: string): Both['api'] => (method, path, who, body) => {
        let r = request(cli.app)[method](`${prefix}${path}`);
        if (who) r = r.set({ Authorization: `Bearer ${auth.tokens[who]}` });
        const test = body ? r.send(body) : r;
        const then = test.then.bind(test);
        test.then = ((ok: (res: request.Response) => unknown, bad: (err: unknown) => unknown) => then(async (res) => (await tasks.whenNotified(), res)).then(ok, bad)) as typeof test.then;
        return test;
    };
    const dispose = async () => {
        await tasks.dispose();
        await flows.dispose();
        cli.copies.stop();
        await cli.eventBus.stop();
        await cli.cache.stop();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
        db?.close();
    };
    open.push(dispose);
    return { cli, tasks, flows, statements, ids, tokens: auth.tokens, events, users: auth.plugin, api: call(TASKS), flowApi: call(FLOWS), dispose };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function until<T>(read: () => Promise<T | undefined | false> | T | undefined | false, what = 'the condition', ms = 10_000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
        const v = await read();
        if (v) return v as T;
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await sleep(25);
    }
}

export const DONE = ['completed', 'failed', 'cancelled', 'timed_out'];
export async function runsOf(w: Both, flow: string) {
    return (await w.flows.service.runs(SYSTEM_CALLER, { flow, size: 100 })).items as Array<{ id: string; status: string; hops: number }>;
}
export async function finishedRun(w: Both, runId: string) {
    return until(async () => {
        const run = await w.flows.service.run(SYSTEM_CALLER, runId);
        return DONE.includes(run.status) ? run : undefined;
    }, `run ${runId} to finish`);
}
export async function waitingRun(w: Both, runId: string) {
    return until(async () => (await w.flows.service.run(SYSTEM_CALLER, runId)).status === 'waiting' || undefined, `run ${runId} to wait`);
}

/** A flow with a trigger and the given steps in a row (each leaves by `out` to the next; the last to `end`), published and enabled. */
export async function publishFlow(w: Both, name: string, trigger: { type: string; config: object }, steps: Array<{ id: string; type: string; config: object }>, permissions: string[] = ['tasks:use'], extraEdges: object[] = [], extraNodes: object[] = []): Promise<string> {
    const nodes = [{ id: 'trigger', ...trigger }, ...steps, { id: 'finish', type: 'control.end', config: { output: { ok: true } } }, ...extraNodes];
    const chain = ['trigger', ...steps.map((s) => s.id), 'finish'];
    const edges = [...chain.slice(1).map((to, i) => ({ id: `e${i + 1}`, from: chain[i], to, port: 'out' })), ...extraEdges];
    const flow = await w.flows.service.create(SYSTEM_CALLER, { name, definition: { schema: 1, permissions, nodes, edges } });
    const errors = flow.issues.filter((i: { severity: string }) => i.severity === 'error');
    if (errors.length) throw new Error(`flow ${name}: ${JSON.stringify(errors)}`);
    await w.flows.service.publish(SYSTEM_CALLER, flow.id, {});
    await w.flows.service.setEnabled(SYSTEM_CALLER, flow.id, true);
    return flow.id;
}

/** Makes a flow a member of a project (a person with flows:read does it). */
export async function addFlowMember(w: Both, key: string, flowId: string, role: 'viewer' | 'member' | 'admin' = 'member', keep: Array<{ kind: string; subjectId: string; role: string }> = []): Promise<void> {
    const current = (await w.api('get', `/projects/${key}/members`, 'root')).body.items as Array<{ kind: string; subjectId: string; role: string }>;
    const members = [...current.filter((m) => !(m.kind === 'flow' && m.subjectId === flowId)).map(({ kind, subjectId, role: r }) => ({ kind, subjectId, role: r })), ...keep, { kind: 'flow', subjectId: flowId, role }];
    const res = await w.api('put', `/projects/${key}/members`, 'root', { members });
    if (res.status !== 200) throw new Error(`members: ${res.status} ${JSON.stringify(res.body)}`);
}

export async function newProject(w: Both, who: string, key: string, body: object = {}): Promise<Record<string, any>> {
    const res = await w.api('post', '/projects', who, { key, name: key, ...body });
    if (res.status !== 201) throw new Error(`project ${key}: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
}

export async function newTask(w: Both, who: string, project: string, body: object = {}): Promise<Record<string, any>> {
    const res = await w.api('post', '/tasks', who, { project, title: 'A task', ...body });
    if (res.status !== 201) throw new Error(`task: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
}

export const statusId = (project: Record<string, any>, name: string): string => (project.statuses as Array<{ id: string; name: string }>).find((s) => s.name === name)!.id;
