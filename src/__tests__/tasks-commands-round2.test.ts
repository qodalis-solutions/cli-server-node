/**
 * The commands and tools after the second review (spec section 17): an unknown option is an error, one status-name matcher everywhere,
 * `task:moved` from every command and tool that changes a status, the retry of a command that writes on the version it read, a scoped API
 * token cannot use the tools, "your only project" counts only projects the person can write to, and the `todo` tree is not offered twice.
 */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { disposeWorlds, makeProject, makeTask, startWorld, statusOf, TASKS, type TasksWorld } from './tasks-api-helpers';
import { runCommand } from './command-test-helpers';

afterEach(disposeWorlds);

const EXEC = 'commands:execute';
const USERS = {
    ann: [EXEC, 'tasks:use'],
    bob: [EXEC, 'tasks:use'],
    cy: [EXEC, 'tasks:use'],
    tad: [EXEC, 'tasks:admin'],
};
const TOOLS = ['tasks_my_work', 'tasks_list', 'tasks_get', 'tasks_create', 'tasks_update', 'tasks_move', 'tasks_comment', 'tasks_projects'];

async function start(store: 'memory' | 'sql') {
    const w = await startWorld({ store, users: USERS, server: { mcp: true }, configure: (b) => b.setClock(() => new Date('2026-12-27T10:00:00.000Z')).setTimeZone('UTC') });
    await makeProject(w, 'ann');
    await w.api('put', '/projects/RB/members', 'ann', { members: [['ann', 'admin'], ['bob', 'member']].map(([subjectId, role]) => ({ kind: 'user', subjectId, role })) }).expect(200);
    let id = 1;
    const callWith = async (token: string, name: string, args: object) => {
        const res = await request(w.cli.app).post('/api/qcli/mcp').set('Content-Type', 'application/json').set('Accept', 'application/json, text/event-stream').set('Authorization', `Bearer ${token}`).send({ jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name, arguments: args } });
        return res.body.result;
    };
    const call = (name: string, args: object, who: string) => callWith(w.tokens[who], name, args);
    return { w, call, callWith };
}

// `runCommand` takes the server, not the world
const runAs = (w: TasksWorld, line: string, who = 'ann') => runCommand(w.cli, line, w.tokens[who], { outputVersion: 2 });

describe.each(['memory', 'sql'] as const)('the todo commands, round 2 (%s)', (store) => {
    const run = (w: TasksWorld, line: string, who = 'ann') => runAs(w, line, who);

    it('an unknown option is an error with exit code 1, never ignored; a title that starts with a dash is still a title', async () => {
        const { w } = await start(store);
        await makeTask(w, 'ann', 'RB', { title: 'One', assignees: ['ann'] });
        const ls = await run(w, 'todo ls --asignee bob');
        expect([ls.exitCode, ls.text]).toEqual([1, 'Error: unknown option --asignee']);
        const edit = await run(w, 'todo edit RB-1 --prio high');
        expect([edit.exitCode, edit.text]).toEqual([1, 'Error: unknown option --prio']);
        // several, with a value glued by `=`, on every command
        const add = await run(w, 'todo add "x" --foo=1 --bar');
        expect([add.exitCode, add.text]).toEqual([1, 'Error: unknown option --foo, --bar']);
        for (const line of ['todo done RB-1 --now', 'todo show RB-1 --full', 'todo rm RB-1 --force', 'todo move RB-1 Done --fast', 'todo assign RB-1 @bob --all', 'todo comment RB-1 "hi" --loud', 'todo board RB --wide', 'todo projects --all']) {
            const r = await run(w, line);
            expect(r.exitCode, line).toBe(1);
            expect(r.text, line).toMatch(/^Error: unknown option --/);
        }
        // nothing was written by the refused ones
        expect((await w.api('get', '/tasks', 'ann')).body.total).toBe(1);
        // known options and a title that starts with a dash still work
        expect((await run(w, 'todo ls --all --json')).exitCode).toBe(0);
        const dash = await run(w, 'todo add "-minus one" -p RB');
        expect(dash.exitCode).toBe(0);
        expect((await w.api('get', '/tasks?q=minus', 'ann')).body.items[0].title).toBe('-minus one');
    });

    it('one status-name matcher in every command: case, spaces, dashes and underscores do not matter', async () => {
        const { w } = await start(store);
        const t = await makeTask(w, 'ann', 'RB', { title: 'One' });
        const status = async () => (await w.api('get', `/tasks/${t.ref}`, 'ann')).body.status.name;
        for (const [line, name] of [
            ['todo move RB-1 in-progress', 'In progress'],
            ['todo move RB-1 TO_DO', 'To do'],
            ['todo edit RB-1 --status IN_PROGRESS', 'In progress'],
            ['todo edit RB-1 --status "to-do"', 'To do'],
        ] as const) {
            const r = await run(w, line);
            expect(r.exitCode, `${line}: ${r.text}`).toBe(0);
            expect(await status(), line).toBe(name);
        }
        const added = await run(w, 'todo add two -p RB --status in-progress --json');
        expect(JSON.parse(added.text).status.name).toBe('In progress');
        // the names that do not match say so
        expect((await run(w, 'todo move RB-1 nowhere')).text).toMatch(/nowhere is not a status of RB/);
    });

    it('the tools match status names the same way as the commands, with and without a version and with before/after', async () => {
        const { w, call } = await start(store);
        const t = await makeTask(w, 'ann', 'RB', { title: 'One' });
        const other = await makeTask(w, 'ann', 'RB', { title: 'Two' });
        const project = (await w.api('get', '/projects/RB', 'ann')).body;
        const status = async (ref: string) => (await w.api('get', `/tasks/${ref}`, 'ann')).body.status.name;
        const moved = await call('tasks_move', { ref: 'RB-1', status: 'in-progress' }, 'ann');
        expect(moved.isError).toBe(false);
        expect(await status('RB-1')).toBe('In progress');
        // before/after (it compared the lower-case names before, so `in-progress` failed here)
        const placed = await call('tasks_move', { ref: 'RB-2', status: 'In_Progress', after: 'RB-1' }, 'ann');
        expect(placed.isError, JSON.stringify(placed)).toBe(false);
        expect(await status('RB-2')).toBe('In progress');
        const column = (await w.api('get', `/projects/RB/board/${statusOf(project, 'In progress')}`, 'ann')).body.items.map((x: { ref: string }) => x.ref);
        expect(column).toEqual(['RB-1', 'RB-2']);
        // a version: the same matcher
        const version = (await w.api('get', `/tasks/${t.ref}`, 'ann')).body.version;
        const updated = await call('tasks_update', { ref: 'RB-1', status: 'to-do', expectedVersion: version }, 'ann');
        expect(updated.isError, JSON.stringify(updated)).toBe(false);
        expect(await status('RB-1')).toBe('To do');
        void other;
        // and a status that does not exist is a field error, not a crash
        const bad = await call('tasks_move', { ref: 'RB-1', status: 'nowhere', after: 'RB-2' }, 'ann');
        expect(bad.isError).toBe(true);
        expect(bad.structuredContent).toMatchObject({ error: 'invalid_field', field: 'status' });
    });

    it('every status change of a command or a tool publishes task:moved with the statuses and bumps the version', async () => {
        const { w, call } = await start(store);
        const project = (await w.api('get', '/projects/RB', 'ann')).body;
        const id = (name: string) => statusOf(project, name);
        await makeTask(w, 'ann', 'RB', { title: 'One' });
        const moves = () => w.events.filter((e) => e.type === 'task:moved');
        const version = async () => (await w.api('get', '/tasks/RB-1', 'ann')).body.version;
        const doing = async (what: string, change: () => Promise<unknown>, from: string, to: string) => {
            const before = moves().length;
            const v = await version();
            await change();
            const after = moves();
            expect(after.length, what).toBe(before + 1);
            expect(after[after.length - 1].data, what).toMatchObject({ ref: 'RB-1', fromStatusId: id(from), toStatusId: id(to) });
            expect(await version(), what).toBeGreaterThan(v);
        };
        await doing('todo move', () => run(w, 'todo move RB-1 "In progress"'), 'Backlog', 'In progress');
        await doing('todo done', () => run(w, 'todo done RB-1'), 'In progress', 'Done');
        await doing('todo toggle (back)', () => run(w, 'todo toggle RB-1'), 'Done', 'Backlog');
        await doing('todo toggle (to done)', () => run(w, 'todo toggle RB-1'), 'Backlog', 'Done');
        await doing('todo edit --status', () => run(w, 'todo edit RB-1 --status "To do"'), 'Done', 'To do');
        await doing('tasks_update { status }', () => call('tasks_update', { ref: 'RB-1', status: 'In progress' }, 'ann'), 'To do', 'In progress');
        await doing('tasks_update { status, expectedVersion }', async () => call('tasks_update', { ref: 'RB-1', status: 'Done', expectedVersion: await version() }, 'ann'), 'In progress', 'Done');
        await doing('tasks_move', () => call('tasks_move', { ref: 'RB-1', status: 'Backlog' }, 'ann'), 'Done', 'Backlog');
        await makeTask(w, 'ann', 'RB', { title: 'Two' });
        await doing('tasks_move with after', () => call('tasks_move', { ref: 'RB-1', status: 'In progress', after: 'RB-2' }, 'ann'), 'Backlog', 'In progress');
        // a command that does not change the status publishes no move
        const before = moves().length;
        await run(w, 'todo edit RB-1 "Renamed"');
        expect(moves().length).toBe(before);
    });

    it('a command writes on the version it read: a concurrent write in between is kept and the command goes through; after 3 conflicts it fails with conflict', async () => {
        const { w } = await start(store);
        await makeTask(w, 'ann', 'RB', { title: 'One', priority: 'none' });
        const realStore = w.tasks.store;
        const original = realStore.updateTask.bind(realStore);
        let concurrent = 0;
        // A write of someone else lands after the command read the task and before it writes
        realStore.updateTask = async (id, change) => {
            if (concurrent > 0) {
                concurrent--;
                const current = (await realStore.getTask({ id }))!;
                await original(id, { expectedVersion: current.version, set: { priority: 'low' }, activity: [], watchers: [], mentions: [], now: '2026-12-27T10:00:01.000Z' });
            }
            return original(id, change);
        };
        concurrent = 1;
        const r = await run(w, 'todo edit RB-1 "New title" --json');
        expect(r.exitCode, r.text).toBe(0);
        const task = (await w.api('get', '/tasks/RB-1', 'ann')).body;
        // the title of the command and the priority of the other write, on version 3
        expect([task.title, task.priority, task.version]).toEqual(['New title', 'low', 3]);
        // three conflicts in a row: the command gives up
        concurrent = 5;
        const failed = await run(w, 'todo edit RB-1 "Never"');
        expect(failed.exitCode).toBe(1);
        expect(failed.text).toMatch(/^Error: it was changed by someone else/);
        expect((await w.api('get', '/tasks/RB-1', 'ann')).body.title).toBe('New title');
    });

    it('a scoped API token (without tasks:use) cannot use any tool, though its owner holds tasks:use', async () => {
        const { w, call, callWith } = await start(store);
        await makeTask(w, 'ann', 'RB', { title: 'One' });
        const own = await call('tasks_list', {}, 'ann');
        expect(own.isError).toBe(false);
        const created = await request(w.cli.app).post('/api/v1/qcli/tokens').set('Authorization', `Bearer ${w.tokens.ann}`).send({ name: 'scoped', permissions: [EXEC] }).expect(201);
        const token = created.body.token as string;
        expect(token).toMatch(/^qcli_pat_/);
        const args: Record<string, object> = {
            tasks_my_work: {},
            tasks_list: {},
            tasks_get: { ref: 'RB-1' },
            tasks_create: { project: 'RB', title: 'x' },
            tasks_update: { ref: 'RB-1', title: 'x' },
            tasks_move: { ref: 'RB-1', status: 'Done' },
            tasks_comment: { ref: 'RB-1', body: 'x' },
            tasks_projects: {},
        };
        for (const name of TOOLS) {
            const r = await callWith(token, name, args[name]);
            expect(r.isError, name).toBe(true);
            expect(r.structuredContent, name).toMatchObject({ error: 'forbidden', permission: 'tasks:use' });
        }
        // and the routes say the same to that token
        expect((await request(w.cli.app).get(`${TASKS}/tasks`).set('Authorization', `Bearer ${token}`)).status).toBe(403);
        // nothing was written
        expect((await w.api('get', '/tasks', 'ann')).body.total).toBe(1);
        // a token that carries tasks:use works
        const wide = await request(w.cli.app).post('/api/v1/qcli/tokens').set('Authorization', `Bearer ${w.tokens.ann}`).send({ name: 'wide', permissions: [EXEC, 'tasks:use'] }).expect(201);
        expect((await callWith(wide.body.token, 'tasks_list', {})).isError).toBe(false);
    });

    it('"your only project" counts the projects you can write to: a public one you only read does not count', async () => {
        const { w } = await start(store);
        // cy sees RB (public) as a viewer; cy has one project of their own
        expect((await run(w, 'todo add "x"', 'cy')).text).toMatch(/there is no project to add the task to/);
        await w.api('post', '/projects', 'cy', { key: 'CY', name: 'Cy own' }).expect(201);
        const added = await run(w, 'todo add "Mine" --json', 'cy');
        expect(added.exitCode, added.text).toBe(0);
        expect(JSON.parse(added.text).projectKey).toBe('CY');
        // `todo board` without a key takes the same project
        expect((await run(w, 'todo board', 'cy')).exitCode).toBe(0);
        // a second project of their own: they must say which
        await w.api('post', '/projects', 'cy', { key: 'C2', name: 'Cy two' }).expect(201);
        expect((await run(w, 'todo add "y"', 'cy')).text).toMatch(/name the project with -p KEY \(CY, C2\)/);
        // an archived one does not count
        await w.api('post', '/projects/C2/archive', 'cy').expect(200);
        expect((await run(w, 'todo add "z"', 'cy')).exitCode).toBe(0);
    });

    it('the todo tree is not offered as MCP tools next to tasks_*; the tasks tools are', async () => {
        const { w } = await start(store);
        const res = await request(w.cli.app).post('/api/qcli/mcp').set('Content-Type', 'application/json').set('Accept', 'application/json, text/event-stream').set('Authorization', `Bearer ${w.tokens.ann}`).send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
        const names = (res.body.result.tools as Array<{ name: string }>).map((t) => t.name);
        expect(names.filter((n) => n.startsWith('todo'))).toEqual([]);
        for (const tool of TOOLS) expect(names).toContain(tool);
        // the commands still run in the terminal
        expect((await run(w, 'todo ls')).exitCode).toBe(0);
    });
});
