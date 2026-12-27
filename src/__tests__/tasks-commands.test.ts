/**
 * The `todo` command tree: every command through the server's execute route as a person with their permissions, the permission and project
 * role each needs (the service decides: the same answers as the routes), the `--json` shape of each, the v2 output blocks, the way refs, dates,
 * people, labels and statuses are written, and that every command calls the service methods the routes call.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { disposeWorlds, makeProject, makeTask, startWorld, statusOf, type TasksWorld } from './tasks-api-helpers';
import { runCommand, subPermissions } from './command-test-helpers';

afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await disposeWorlds();
});

const EXEC = 'commands:execute';
const USERS = {
    ann: [EXEC, 'tasks:use'],
    vic: [EXEC, 'tasks:use'],
    mem: [EXEC, 'tasks:use'],
    pat: [EXEC, 'tasks:use'],
    out: [EXEC, 'tasks:use'],
    tad: [EXEC, 'tasks:admin'],
    non: [EXEC],
};

async function start(store: 'memory' | 'sql', clock?: () => Date) {
    const w = await startWorld({ store, users: USERS, configure: clock ? (b) => b.setClock(clock) : undefined });
    await makeProject(w, 'ann');
    const roles = { members: [['ann', 'admin'], ['vic', 'viewer'], ['mem', 'member'], ['pat', 'admin']].map(([subjectId, role]) => ({ kind: 'user', subjectId, role })) };
    await w.api('put', '/projects/RB/members', 'ann', roles).expect(200);
    return w;
}

const run = (w: TasksWorld, line: string, who = 'ann') => runCommand(w.cli, line, w.tokens[who], { outputVersion: 2 });
const asJson = async (w: TasksWorld, line: string, who = 'ann') => {
    const r = await run(w, line, who);
    expect(r.exitCode, `${line}: ${r.text}`).toBe(0);
    return JSON.parse(r.text);
};

describe.each(['memory', 'sql'] as const)('todo commands (%s)', (store) => {
    it('is one command tree named todo with the twelve verbs, none of which needs a permission of the executor (the service decides, as for the routes)', async () => {
        const w = await start(store);
        const root = w.cli.registry.findProcessor('todo')!;
        expect(root.module).toBe('tasks');
        expect(Object.keys(subPermissions(w.cli, 'todo')).sort()).toEqual(['add', 'assign', 'board', 'comment', 'done', 'edit', 'ls', 'move', 'projects', 'rm', 'show', 'toggle']);
        // no other server command is called todo
        expect(w.cli.registry.processors.filter((p) => p.command === 'todo')).toHaveLength(1);
        const listed = (await runCommand(w.cli, 'help', w.tokens.ann)).status;
        expect(listed).toBeLessThan(500);
    });

    // [command line, the project role it needs]; {ref} is a task of RB, {done} a status name
    const COMMANDS: Array<[string, 'use' | 'viewer' | 'member' | 'admin']> = [
        ['todo ls', 'use'],
        ['todo ls --all --project RB', 'viewer'],
        ['todo projects', 'use'],
        ['todo show {ref}', 'viewer'],
        ['todo board RB', 'viewer'],
        ['todo add "New one" -p RB', 'member'],
        ['todo edit {ref} "Renamed"', 'member'],
        ['todo done {ref}', 'member'],
        ['todo toggle {ref}', 'member'],
        ['todo move {ref} "In progress"', 'member'],
        ['todo assign {ref} @mem', 'member'],
        ['todo comment {ref} "hello"', 'member'],
        ['todo rm {ref} --yes', 'admin'],
    ];
    const ACTORS: Array<[string, 'none' | 'use' | 'viewer' | 'member' | 'admin']> = [['non', 'none'], ['out', 'use'], ['vic', 'viewer'], ['mem', 'member'], ['pat', 'admin'], ['tad', 'admin']];
    const rank = { none: 0, use: 1, viewer: 2, member: 3, admin: 4 } as const;

    it.each(COMMANDS)('%s: needs %s (every actor, exit code and the same words as the route)', async (line, need) => {
        const w = await start(store);
        // `out` is an account with tasks:use who is no member: a viewer of the public project, who can see nothing private
        for (const [who, role] of ACTORS) {
            const task = await makeTask(w, 'ann', 'RB', { title: 'Subject' });
            const r = await run(w, line.replace('{ref}', task.ref), who);
            const effective = who === 'out' ? (need === 'use' ? 'use' : 'viewer') : role;
            const allowed = rank[effective] >= rank[need] && role !== 'none';
            expect(r.exitCode, `${who} runs ${line}: ${r.text}`).toBe(allowed ? 0 : 1);
            if (!allowed) expect(r.text, `${who} runs ${line}`).toMatch(role === 'none' ? /requires tasks:use/ : /requires the project role/);
        }
    });

    it('a project the person cannot see answers exactly as one that does not exist, and an account with tasks:admin only is an administrator everywhere', async () => {
        const w = await start(store);
        await makeProject(w, 'ann', { key: 'PR', name: 'Private', private: true });
        const hidden = await makeTask(w, 'ann', 'PR', { title: 'Hidden' });
        const missing = await run(w, 'todo show PR-99', 'out');
        const unseen = await run(w, `todo show ${hidden.ref}`, 'out');
        expect(unseen.exitCode).toBe(1);
        expect(unseen.text).toBe(missing.text);
        expect(unseen.text).toBe('Error: not found');
        expect((await run(w, 'todo board PR', 'out')).text).toBe('Error: not found');
        expect((await run(w, 'todo add x -p PR', 'out')).text).toBe('Error: not found');
        expect((await run(w, `todo show ${hidden.ref}`, 'tad')).exitCode).toBe(0);
        expect((await asJson(w, 'todo projects --json', 'out')).items.map((p: { key: string }) => p.key)).toEqual(['RB']);
    });

    it('--json is the answer of the route: ls and projects a page, the others the task, show with its comments, rm what was deleted', async () => {
        const w = await start(store);
        const added = await asJson(w, 'todo add "First" -p RB -a @mem --priority high --json');
        expect(added).toMatchObject({ ref: 'RB-1', title: 'First', priority: 'high', assignees: [{ name: 'mem' }], status: { name: 'Backlog', category: 'todo' }, version: 1 });
        // a task read adds the caller's watching flag to what a write answers
        const { watching, ...api } = (await w.api('get', '/tasks/RB-1', 'ann')).body;
        expect(watching).toBe(true);
        expect(added).toEqual(api);
        const list = await asJson(w, 'todo ls --all --json');
        expect(list).toMatchObject({ total: 1 });
        expect(list.items[0]).toMatchObject({ ref: 'RB-1' });
        expect(list).toEqual((await w.api('get', '/tasks?sort=due', 'ann')).body);
        expect(await asJson(w, 'todo projects --json')).toMatchObject({ total: 1, items: [{ key: 'RB', role: 'admin', openCount: 1, taskCount: 1 }] });
        await asJson(w, 'todo comment RB-1 "A comment for @pat" --json').then((c) => expect(c).toMatchObject({ body: 'A comment for @pat', author: { name: 'ann' } }));
        const shown = await asJson(w, 'todo show rb-1 --json');
        expect(shown).toMatchObject({ ref: 'RB-1', description: '', watching: true, comments: { total: 1, items: [{ body: 'A comment for @pat' }] } });
        const edited = await asJson(w, 'todo edit RB-1 --priority low --json');
        expect(edited).toMatchObject({ priority: 'low', version: 2 });
        expect((await asJson(w, 'todo move RB-1 "In progress" --json')).status.name).toBe('In progress');
        expect((await asJson(w, 'todo assign RB-1 @pat --json')).assignees.map((a: { name: string }) => a.name).sort()).toEqual(['mem', 'pat']);
        expect((await asJson(w, 'todo done RB-1 --json')).status).toMatchObject({ name: 'Done', category: 'done' });
        expect((await asJson(w, 'todo toggle RB-1 --json')).status).toMatchObject({ name: 'Backlog', category: 'todo' });
        const board = await asJson(w, 'todo board RB --json');
        expect(board).toEqual((await w.api('get', '/projects/RB/board', 'ann')).body);
        expect(await asJson(w, 'todo rm RB-1 --yes --json')).toEqual({ deleted: 'RB-1' });
        expect((await w.api('get', '/tasks/RB-1', 'ann')).status).toBe(404);
    });

    it('output v2: ls is a table with a row command per task, show a heading with key-values and the comments, board a table per status, projects a table', async () => {
        const w = await start(store);
        await makeTask(w, 'ann', 'RB', { title: 'Alpha', assignees: ['mem'], priority: 'urgent', dueAt: '2026-12-30' });
        await makeTask(w, 'ann', 'RB', { title: 'Beta' });
        const ls = (await run(w, 'todo ls --all')).body.outputs[0];
        expect(ls.type).toBe('table');
        expect(ls.columns.map((c: { title: string; type: string }) => [c.title, c.type])).toEqual([['Ref', 'code'], ['Title', 'text'], ['Status', 'text'], ['Priority', 'status'], ['Assignees', 'text'], ['Labels', 'tags'], ['Due', 'datetime']]);
        expect(ls.rows).toHaveLength(2);
        expect(ls.rows[0]).toContain('Alpha');
        expect(ls.rowCommands).toEqual(['todo show RB-1', 'todo show RB-2']);
        expect(ls.page).toMatchObject({ skip: 0, take: 20, total: 2 });
        await w.api('post', '/tasks/RB-1/comments', 'ann', { body: 'one' }).expect(201);
        const show = (await run(w, 'todo show RB-1')).body.outputs;
        expect(show.map((b: { type: string }) => b.type)).toEqual(['heading', 'key-value', 'table']);
        expect(show[0].text).toBe('RB-1  Alpha');
        expect(show[1].entries.map((e: { key: string }) => e.key)).toEqual(['Project', 'Status', 'Priority', 'Assignees', 'Reporter', 'Labels', 'Due', 'Parent', 'Subtasks', 'Watching', 'Created', 'Updated']);
        const board = (await run(w, 'todo board')).body.outputs;
        expect(board[0]).toMatchObject({ type: 'heading', text: 'RB  RateBell' });
        expect(board.filter((b: { type: string; level?: number }) => b.type === 'heading' && b.level === 2).map((b: { text: string }) => b.text)).toEqual(['Backlog (2)', 'To do (0)', 'In progress (0)', 'Review (0)', 'Done (0)', 'Cancelled (0)']);
        expect(board.filter((b: { type: string }) => b.type === 'table')).toHaveLength(1);
        const projects = (await run(w, 'todo projects')).body.outputs[0];
        expect(projects.columns.map((c: { title: string }) => c.title)).toEqual(['Key', 'Name', 'Role', 'Open', 'Tasks', 'Visibility', 'State']);
        expect(projects.rows[0]).toEqual(['RB', 'RateBell', 'admin', 2, 2, 'public', 'active']);
        // the plain text of a v1 client is the same table
        const plain = (await runCommand(w.cli, 'todo ls --all', w.tokens.ann)).plain;
        expect(plain).toContain('RB-1');
        expect(plain).toContain('Alpha');
    });

    it('ls: mine and open by default, soonest first; --all, --project, --status, --label, --assignee, --pending, --completed, --overdue, a text, pages', async () => {
        const clock = () => new Date('2026-12-27T10:00:00.000Z');
        const w = await start(store, clock);
        const bug = (await w.api('post', '/projects/RB/labels', 'ann', { name: 'Bug' })).body.id;
        const done = statusOf((await w.api('get', '/projects/RB', 'ann')).body, 'Done');
        const t = async (title: string, extra: Record<string, unknown>) => (await makeTask(w, 'ann', 'RB', { title, ...extra })).ref;
        await t('mine late', { assignees: ['ann'], dueAt: '2026-12-20' });
        await t('mine soon', { assignees: ['ann'], dueAt: '2026-12-29', labels: [bug] });
        await t('mine undated', { assignees: ['ann'] });
        await t('mine done', { assignees: ['ann'], statusId: done });
        await t('theirs', { assignees: ['mem'], priority: 'high' });
        await makeProject(w, 'ann', { key: 'OT', name: 'Other' });
        await makeTask(w, 'ann', 'OT', { title: 'other project', assignees: ['ann'] });
        const titles = async (line: string, who = 'ann') => (await asJson(w, `${line} --json`, who)).items.map((i: { title: string }) => i.title);
        // soonest first, tasks without a date last (their order among themselves is by id)
        for (const line of ['todo ls', 'todo']) {
            const list = await titles(line);
            expect(list.slice(0, 2)).toEqual(['mine late', 'mine soon']);
            expect(list.slice(2).sort()).toEqual(['mine undated', 'other project']);
        }
        expect(await titles('todo ls -p rb')).toEqual(['mine late', 'mine soon', 'mine undated']);
        expect(await titles('todo ls --all --project OT')).toEqual(['other project']);
        expect(await titles('todo ls --assignee @mem')).toEqual(['theirs']);
        expect(await titles('todo ls --overdue')).toEqual(['mine late']);
        expect(await titles('todo ls --completed')).toEqual(['mine done']);
        expect(await titles('todo ls --all --pending --label bug')).toEqual(['mine soon']);
        expect(await titles('todo ls --status Done')).toEqual(['mine done']);
        expect(await titles('todo ls --all --priority high')).toEqual(['theirs']);
        expect(await titles('todo ls --all soon')).toEqual(['mine soon']);
        expect(await titles('todo ls --all RB-3')).toEqual(['mine undated']);
        expect(await titles('todo ls --all --sort title --size 2')).toEqual(['mine done', 'mine late']);
        expect(await titles('todo ls --all --sort title --size 2 --page 2')).toEqual(['mine soon', 'mine undated']);
        expect((await run(w, 'todo ls --pending --completed')).text).toBe('Error: --pending and --completed exclude each other');
        expect((await run(w, 'todo ls --overdue --assignee @nobody')).text).toBe('No tasks.');
    });

    it('add: the title, -p, -a, -l, --due, --priority; the project is the only one when not given; people, labels and statuses by name; dates as typed', async () => {
        const clock = () => new Date('2026-12-27T10:00:00.000Z');
        const w = await start(store, clock);
        await w.api('post', '/projects/RB/labels', 'ann', { name: 'Bug' }).expect(201);
        await w.api('post', '/projects/RB/labels', 'ann', { name: 'UI' }).expect(201);
        const a = await asJson(w, 'todo add "Fix the login page" -a @mem -a @pat -l bug,ui --due fri --priority high --status "in-progress" --json');
        expect(a).toMatchObject({ ref: 'RB-1', title: 'Fix the login page', priority: 'high', dueAt: '2027-01-01T00:00:00.000Z', status: { name: 'In progress' } });
        expect(a.assignees.map((p: { name: string }) => p.name).sort()).toEqual(['mem', 'pat']);
        expect(a.labels.map((l: { name: string }) => l.name).sort()).toEqual(['Bug', 'UI']);
        expect((await asJson(w, 'todo add two --due +3d --json')).dueAt).toBe('2026-12-30T00:00:00.000Z');
        expect((await asJson(w, 'todo add three --due tomorrow --json')).dueAt).toBe('2026-12-28T00:00:00.000Z');
        // a due date is a day: an ISO time keeps its date part as written
        expect((await asJson(w, 'todo add four --due 2026-12-30T08:15:00Z --json')).dueAt).toBe('2026-12-30T00:00:00.000Z');
        expect((await asJson(w, 'todo add four-b --due 2026-12-30T23:15:00-08:00 --json')).dueAt).toBe('2026-12-30T00:00:00.000Z');
        const text = await run(w, 'todo add "Write the docs" -p rb');
        expect(text.exitCode).toBe(0);
        expect(text.text).toBe('Created RB-6: Write the docs');
        expect((await run(w, 'todo add five --due someday')).text).toMatch(/^Error: .*someday is not a date.* \(dueAt\)$/);
        expect((await run(w, 'todo add six -l nolabel')).text).toMatch(/nolabel is not a label of this project \(labels\)/);
        expect((await run(w, 'todo add')).text).toBe('Error: give a title: todo add "title"');
        expect((await run(w, 'todo add seven --priority huge')).text).toMatch(/priority must be one of/);
        // two projects: the project must be named
        await makeProject(w, 'ann', { key: 'OT', name: 'Other' });
        expect((await run(w, 'todo add eight')).text).toBe('Error: name the project with -p KEY (OT, RB)');
        expect((await asJson(w, 'todo add eight -p OT --json')).ref).toBe('OT-1');
        expect((await run(w, 'todo add nine -p NOPE')).text).toBe('Error: not found');
    });

    it('--due passes the text to the service (words, ISO); none, clear and - are the command line\'s words for no date', async () => {
        const w = await start(store, () => new Date('2026-12-27T10:00:00.000Z'));
        const spy = vi.spyOn(w.tasks.service, 'resolveDueAt');
        expect((await asJson(w, 'todo add a --due Fri --json')).dueAt).toBe('2027-01-01T00:00:00.000Z');
        expect(spy).toHaveBeenCalledWith('Fri', 'dueAt');
        expect((await asJson(w, 'todo add b --due none --json')).dueAt).toBeNull();
        for (const word of ['none', 'CLEAR', '-']) {
            await asJson(w, 'todo edit RB-1 --due +1w --json');
            expect((await asJson(w, `todo edit RB-1 --due ${word} --json`)).dueAt, word).toBeNull();
        }
        expect((await run(w, 'todo edit RB-1 --due 2026-02-31')).text).toMatch(/\(dueAt\)$/);
    });

    it('edit: the title, --due (also none), --priority, labels and people added with + and removed with -, all in one write', async () => {
        const clock = () => new Date('2026-12-27T10:00:00.000Z');
        const w = await start(store, clock);
        for (const name of ['bug', 'ui', 'docs']) await w.api('post', '/projects/RB/labels', 'ann', { name }).expect(201);
        await asJson(w, 'todo add "Old title" -a @mem -l bug --due tomorrow --json');
        const edited = await asJson(w, 'todo edit rb-1 "New title" --due +3d --priority urgent -l +ui +docs -bug -a +@pat -@mem --json');
        expect(edited).toMatchObject({ title: 'New title', priority: 'urgent', dueAt: '2026-12-30T00:00:00.000Z', version: 2 });
        expect(edited.labels.map((l: { name: string }) => l.name).sort()).toEqual(['docs', 'ui']);
        expect(edited.assignees.map((p: { name: string }) => p.name)).toEqual(['pat']);
        // one write: one activity row of each change, a single new version
        const activity = (await w.api('get', '/tasks/RB-1/activity', 'ann')).body.items.filter((a: { kind: string }) => a.kind === 'changed').map((a: { field: string }) => a.field).sort();
        expect(activity).toEqual(['assignees', 'dueAt', 'labels', 'priority', 'title']);
        expect((await asJson(w, 'todo edit RB-1 --due none --json')).dueAt).toBeNull();
        expect((await asJson(w, 'todo edit RB-1 -l bug -l -ui --json')).labels.map((l: { name: string }) => l.name).sort()).toEqual(['bug', 'docs']);
        expect((await run(w, 'todo edit RB-1')).text).toMatch(/^Error: nothing to change/);
        expect((await run(w, 'todo edit')).text).toBe('Error: name the task: todo edit <ref> ["new title"]');
        expect((await run(w, 'todo edit RB-1 -a +@nobody')).text).toMatch(/nobody cannot be named here/);
        expect((await run(w, 'todo edit RB-99 "x"')).text).toBe('Error: not found');
        // a change that changes nothing writes nothing
        const before = (await w.api('get', '/tasks/RB-1', 'ann')).body.version;
        await run(w, 'todo edit RB-1 "New title"');
        expect((await w.api('get', '/tasks/RB-1', 'ann')).body.version).toBe(before);
    });

    it('done goes to the first done status of the workflow, toggle between it and the first todo status, move by name in any spelling', async () => {
        const w = await start(store);
        const project = (await w.api('get', '/projects/RB', 'ann')).body;
        const t = await makeTask(w, 'ann', 'RB', { title: 'T', statusId: statusOf(project, 'In progress') });
        expect((await run(w, `todo done ${t.ref}`)).text).toBe('RB-1 is done (Done)');
        expect((await w.api('get', '/tasks/RB-1', 'ann')).body.completedAt).not.toBeNull();
        expect((await run(w, 'todo toggle RB-1')).text).toBe('RB-1 is now Backlog');
        expect((await w.api('get', '/tasks/RB-1', 'ann')).body.completedAt).toBeNull();
        expect((await run(w, 'todo toggle RB-1')).text).toBe('RB-1 is now Done');
        // the order of the workflow decides: put Cancelled before Done
        const ids = project.statuses.map((s: { id: string }) => s.id);
        const [backlog, todo, doing, review, done, cancelled] = ids;
        await w.api('put', '/projects/RB/statuses/order', 'ann', { ids: [backlog, todo, doing, review, cancelled, done] }).expect(200);
        await run(w, 'todo toggle RB-1');
        expect((await run(w, 'todo done RB-1')).text).toBe('RB-1 is done (Cancelled)');
        for (const spelling of ['in-progress', 'IN PROGRESS', 'in_progress', '"In progress"']) {
            expect((await run(w, `todo move RB-1 ${spelling}`)).text).toBe('RB-1 moved to In progress');
        }
        expect((await run(w, 'todo move RB-1 nowhere')).text).toMatch(/nowhere is not a status of RB \(Backlog, To do, In progress, Review, Cancelled, Done\)/);
        expect((await run(w, 'todo move RB-1')).text).toBe('Error: name the status: todo move <ref> <status>');
        // a task is addressed by its id too
        expect((await run(w, `todo done ${t.id}`)).exitCode).toBe(0);
    });

    it('assign adds people (--only replaces them), comment mentions, rm needs --yes and keeps the task 30 days', async () => {
        const w = await start(store);
        await makeTask(w, 'ann', 'RB', { title: 'T', assignees: ['mem'] });
        expect((await run(w, 'todo assign RB-1 @pat')).text).toBe('RB-1 is assigned to mem, pat');
        expect((await run(w, 'todo assign RB-1 @ann,@vic')).text).toBe('RB-1 is assigned to ann, mem, pat, vic');
        expect((await run(w, 'todo assign RB-1 @vic --only')).text).toBe('RB-1 is assigned to vic');
        expect((await run(w, 'todo assign RB-1')).text).toBe('Error: name who: todo assign <ref> @user');
        expect((await run(w, 'todo assign RB-1 @stranger')).text).toMatch(/stranger cannot be named here/);
        expect((await run(w, 'todo comment RB-1 "see @pat"')).text).toBe('Commented on RB-1');
        expect((await w.api('get', '/my-work?kind=mentioned', 'pat')).body.items.map((i: { id: string }) => i.id)).toEqual(['RB-1']);
        expect((await run(w, 'todo comment RB-1')).text).toBe('Error: give the comment: todo comment <ref> "text"');
        expect((await run(w, 'todo rm RB-1', 'pat')).text).toBe('Error: this deletes RB-1: add --yes to confirm');
        expect((await run(w, 'todo rm RB-1 --yes', 'pat')).text).toBe('RB-1 is deleted.');
        expect((await run(w, 'todo show RB-1')).text).toBe('Error: not found');
    });

    it('board without a key takes the only project, and says which to name when there are several', async () => {
        const w = await start(store);
        expect((await run(w, 'todo board')).exitCode).toBe(0);
        await makeProject(w, 'ann', { key: 'OT', name: 'Other' });
        expect((await run(w, 'todo board')).text).toBe('Error: name the project with -p KEY (OT, RB)');
        expect((await run(w, 'todo board ot')).body.outputs[0]).toMatchObject({ type: 'heading', text: 'OT  Other' });
        expect((await run(w, 'todo board --project OT')).body.outputs[0]).toMatchObject({ text: 'OT  Other' });
    });

    it('every command calls the service methods the routes call, with the caller of the request, and nothing else', async () => {
        const w = await start(store);
        const t = await makeTask(w, 'ann', 'RB', { title: 'T' });
        const service = w.tasks.service as unknown as Record<string, (...a: unknown[]) => unknown>;
        const calls: string[] = [];
        const spied = new Set<string>();
        // The public methods: the ones the routes call, and the ones added for commands and tools
        const routes = readFileSync(join(__dirname, '..', '..', 'plugins', 'tasks', 'controller.ts'), 'utf8');
        const publicNames = new Set([...routes.matchAll(/service\.(\w+)\(/g)].map((m) => m[1]).concat(['updateTaskLatest', 'deleteTaskLatest']));
        for (const name of publicNames) {
            const original = service[name].bind(service);
            vi.spyOn(service, name).mockImplementation((...args: unknown[]) => {
                if (!spied.has(name)) spied.add(name);
                calls.push(name);
                return original(...args);
            });
        }
        const expectCalls = async (line: string, want: string[]) => {
            calls.length = 0;
            const r = await run(w, line);
            expect(r.exitCode, `${line}: ${r.text}`).toBe(0);
            expect([...new Set(calls)].sort(), line).toEqual([...want].sort());
        };
        await expectCalls('todo ls', ['listTasks']);
        await expectCalls('todo add "A"', ['listProjects', 'createTask']);
        await expectCalls(`todo show ${t.ref}`, ['getTask', 'listComments']);
        await expectCalls(`todo edit ${t.ref} "B" -l +x`.replace(' -l +x', ' --priority low'), ['updateTaskLatest']);
        await expectCalls(`todo done ${t.ref}`, ['listStatuses', 'moveTask']);
        await expectCalls(`todo toggle ${t.ref}`, ['getTask', 'listStatuses', 'moveTask']);
        await expectCalls(`todo move ${t.ref} "In progress"`, ['listStatuses', 'moveTask']);
        await expectCalls(`todo assign ${t.ref} @mem`, ['updateTaskLatest']);
        await expectCalls(`todo comment ${t.ref} "x"`, ['addComment']);
        await expectCalls('todo board RB', ['board']);
        await expectCalls('todo projects', ['listProjects']);
        await expectCalls(`todo rm ${t.ref} --yes`, ['deleteTaskLatest']);
    });

    it('a caller that sends only structured args and positionals (no raw line) is understood', async () => {
        const w = await start(store);
        const res = await (await import('supertest')).default(w.cli.app)
            .post('/api/v1/qcli/execute')
            .set('Authorization', `Bearer ${w.tokens.ann}`)
            .send({ command: 'todo', chainCommands: ['add'], rawCommand: '', positionals: ['From a script'], args: { project: 'RB', label: [], priority: 'low' }, outputVersion: 2 });
        expect(res.body.exitCode, JSON.stringify(res.body)).toBe(0);
        expect((await w.api('get', '/tasks/RB-1', 'ann')).body).toMatchObject({ title: 'From a script', priority: 'low' });
    });
});
