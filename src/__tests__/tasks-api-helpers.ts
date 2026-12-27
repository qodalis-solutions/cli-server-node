/** The tasks plugin mounted on a server with the users plugin: callers with the permissions of a table, an `api` function and the events the plugin published. */
import Database from 'better-sqlite3';
import request from 'supertest';
import type { CliEvent } from '@qodalis/cli-server-abstractions';
import { createCliServer, type CliServerOptions, type CliServerResult } from '../create-cli-server';
import { CliTasksBuilder, type CliTasksPluginResult } from '../../plugins/tasks/index';
import { protect } from './command-test-helpers';
import { countingConnection, realDatabase, type StoreKind } from './tasks-test-helpers';

export const TASKS = '/api/v1/qcli/tasks';

export interface TasksWorld {
    cli: CliServerResult;
    tasks: CliTasksPluginResult;
    /** The statements the SQL store ran (empty for memory). */
    statements: string[];
    ids: Record<string, string>;
    tokens: Record<string, string>;
    events: CliEvent[];
    /** The users plugin (absent for an anonymous server): tests count or change what it knows. */
    users?: Awaited<ReturnType<typeof protect>>['plugin'];
    api(method: 'get' | 'post' | 'put' | 'delete', path: string, who?: string, body?: object): request.Test;
    dispose(): Promise<void>;
}

export interface WorldOptions {
    store?: StoreKind;
    /** Users by name with their permissions (a group of their own holds them); the account `root` always exists. */
    users?: Record<string, string[]>;
    configure?: (builder: CliTasksBuilder) => void;
    /** The server without the users plugin: everyone is the system. */
    anonymous?: boolean;
    /** Options of the server itself (its notifications are kept in memory unless given). */
    server?: CliServerOptions;
}

const open: Array<() => Promise<void>> = [];

/** Disposes every world started since the last call (`afterEach`). */
export async function disposeWorlds(): Promise<void> {
    for (const close of open.splice(0)) await close();
}

export async function startWorld(options: WorldOptions = {}): Promise<TasksWorld> {
    const cli = createCliServer({ allowAnonymousAdmin: true, notifications: { file: false }, ...options.server });
    const builder = new CliTasksBuilder().background(false);
    let db: Database.Database | undefined;
    let statements: string[] = [];
    let clearAfterReady: (() => Promise<void>) | undefined;
    if (options.store === 'sql') {
        db = new Database(':memory:');
        const counted = countingConnection(db);
        statements = counted.statements;
        builder.useConnection(counted.connection);
    } else if (options.store && options.store !== 'memory') {
        const real = await realDatabase(options.store);
        await real.clear().catch(() => undefined);
        builder.useConnection(real.connection, { tablePrefix: real.prefix });
        clearAfterReady = () => real.clear();
    } else {
        builder.useMemory();
    }
    options.configure?.(builder);
    const tasks = builder.build();
    cli.mountPlugin(tasks);
    await tasks.ready;
    await clearAfterReady?.();
    // A running server has started its events: the cache then listens for the events that drop its entries
    await cli.startEvents();
    const events: CliEvent[] = [];
    cli.eventBus.subscribe('task:*', (e) => void events.push(e));
    let tokens: Record<string, string> = {};
    let usersPlugin: TasksWorld['users'];
    const ids: Record<string, string> = {};
    if (!options.anonymous) {
        const auth = await protect(cli, options.users ?? {});
        tokens = auth.tokens;
        usersPlugin = auth.plugin;
        for (const name of Object.keys(tokens)) ids[name] = (await auth.plugin.userStore.getUser(name))!.id;
    }
    const api: TasksWorld['api'] = (method, path, who, body) => {
        let r = request(cli.app)[method](`${TASKS}${path}`);
        if (who) r = r.set({ Authorization: `Bearer ${tokens[who]}` });
        const test = body ? r.send(body) : r;
        // The notifications of a write are sent after its answer: a test that reads the bell next waits for them
        const then = test.then.bind(test);
        test.then = ((ok: (res: request.Response) => unknown, bad: (err: unknown) => unknown) => then(async (res) => (await tasks.whenNotified(), res)).then(ok, bad)) as typeof test.then;
        return test;
    };
    const dispose = async () => {
        await tasks.dispose();
        cli.copies.stop();
        await cli.eventBus.stop();
        await cli.cache.stop();
        cli.eventSocketManager.dispose();
        cli.logSocketManager.dispose();
        db?.close();
    };
    open.push(dispose);
    return { cli, tasks, statements, ids, tokens, events, users: usersPlugin, api, dispose };
}

/** A project made by `who` with the given extra members; returns its view. */
export async function makeProject(world: TasksWorld, who: string, body: Record<string, unknown> = {}): Promise<Record<string, any>> {
    const res = await world.api('post', '/projects', who, { key: 'RB', name: 'RateBell', ...body });
    if (res.status !== 201) throw new Error(`project: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
}

export async function makeTask(world: TasksWorld, who: string, project: string, body: Record<string, unknown> = {}): Promise<Record<string, any>> {
    const res = await world.api('post', '/tasks', who, { project, title: 'A task', ...body });
    if (res.status !== 201) throw new Error(`task: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
}

/** The status of a project by name. */
export function statusOf(project: Record<string, any>, name: string): string {
    return (project.statuses as Array<{ id: string; name: string }>).find((s) => s.name === name)!.id;
}
