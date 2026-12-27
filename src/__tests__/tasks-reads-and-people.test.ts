/**
 * A read never writes (spec section 17): opening a task through the route, `tasks_get`, `todo show` or any internal lookup leaves the caller's
 * unread mentions as they are; only `POST /my-work/mentions/read` reads them. And `GET /people?project=`: who may be assigned and mentioned.
 */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { disposeWorlds, makeProject, makeTask, startWorld, statusOf } from './tasks-api-helpers';
import { runCommand } from './command-test-helpers';

afterEach(disposeWorlds);

const EXEC = 'commands:execute';

describe.each(['memory', 'sql'] as const)('a read never writes (%s)', (store) => {
    async function start() {
        const w = await startWorld({ store, users: { ann: [EXEC, 'tasks:use'], bob: [EXEC, 'tasks:use'] }, server: { mcp: true } });
        await makeProject(w, 'ann');
        await w.api('put', '/projects/RB/members', 'ann', { members: [['ann', 'admin'], ['bob', 'member']].map(([subjectId, role]) => ({ kind: 'user', subjectId, role })) }).expect(200);
        await makeTask(w, 'ann', 'RB', { title: 'One', description: 'ask @bob' });
        await makeTask(w, 'ann', 'RB', { title: 'Two', description: 'ask @bob' });
        let id = 1;
        const call = async (name: string, args: object) => (await request(w.cli.app).post('/api/qcli/mcp').set('Content-Type', 'application/json').set('Accept', 'application/json, text/event-stream').set('Authorization', `Bearer ${w.tokens.bob}`).send({ jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name, arguments: args } })).body.result;
        const unread = async () => (await w.api('get', '/my-work?kind=mentioned', 'bob')).body.items.map((i: { id: string }) => i.id).sort();
        const run = (line: string) => runCommand(w.cli, line, w.tokens.bob, { outputVersion: 2 });
        return { w, call, unread, run };
    }

    it('GET /tasks/{ref}, tasks_get, todo show, todo toggle, tasks_move with after, tasks_update with a version and a status, todo edit by id: the mentions stay unread', async () => {
        const { w, call, unread, run } = await start();
        const project = (await w.api('get', '/projects/RB', 'ann')).body;
        expect(await unread()).toEqual(['RB-1', 'RB-2']);
        const one = (await w.api('get', '/tasks/RB-1', 'bob')).body;
        expect(await unread()).toEqual(['RB-1', 'RB-2']);
        expect((await call('tasks_get', { ref: 'RB-1' })).isError).toBe(false);
        expect(await unread()).toEqual(['RB-1', 'RB-2']);
        expect((await run('todo show RB-1')).exitCode).toBe(0);
        expect((await run('todo show RB-1 --json')).exitCode).toBe(0);
        expect(await unread()).toEqual(['RB-1', 'RB-2']);
        // the writes that look the task up to learn its project or its status
        expect((await run('todo toggle RB-1')).exitCode).toBe(0);
        expect((await call('tasks_move', { ref: 'RB-1', status: 'In progress', after: 'RB-2' })).isError).toBe(false);
        expect((await call('tasks_update', { ref: 'RB-1', status: 'Done', expectedVersion: (await w.api('get', '/tasks/RB-1', 'bob')).body.version })).isError).toBe(false);
        expect((await run(`todo edit ${one.id} --status "To do"`)).exitCode).toBe(0);
        expect((await run(`todo edit ${one.id} -l +nolabel`)).exitCode).toBe(1);
        expect(await unread()).toEqual(['RB-1', 'RB-2']);
        void project;
        // the count and the badge agree
        expect((await w.api('get', '/my-work/count', 'bob')).body.totals.mentioned).toBe(2);
        // only the call that says so reads them
        expect((await w.api('post', '/my-work/mentions/read', 'bob', { refs: ['RB-1'] }).expect(200)).body).toEqual({ marked: 1, mentioned: 1 });
        expect(await unread()).toEqual(['RB-2']);
    });

    it('the person who is mentioned is the only one whose mentions a call marks', async () => {
        const { w } = await start();
        // ann opening or marking changes nothing for bob
        await w.api('get', '/tasks/RB-1', 'ann').expect(200);
        expect((await w.api('post', '/my-work/mentions/read', 'ann', { all: true }).expect(200)).body).toEqual({ marked: 0, mentioned: 0 });
        expect((await w.api('get', '/my-work/count', 'bob')).body.totals.mentioned).toBe(2);
    });

    it('marked counts only the caller\'s rows that changed: a task they cannot see, a deleted one and a task with nothing unread count for nothing', async () => {
        const { w } = await start();
        await makeProject(w, 'ann', { key: 'PR', name: 'Private', private: true });
        await w.api('put', '/projects/PR/members', 'ann', { members: [{ kind: 'user', subjectId: 'ann', role: 'admin' }, { kind: 'user', subjectId: 'bob', role: 'member' }] }).expect(200);
        const secret = await makeTask(w, 'ann', 'PR', { title: 'Secret', description: 'for @bob' });
        // bob is removed from the private project: the mention is in a task he cannot see now
        await w.api('put', '/projects/PR/members', 'ann', { members: [{ kind: 'user', subjectId: 'ann', role: 'admin' }] }).expect(200);
        const gone = await makeTask(w, 'ann', 'RB', { title: 'Gone', description: 'ask @bob' });
        await w.api('delete', `/tasks/${gone.ref}?expectedVersion=${gone.version}`, 'ann').expect(204);
        const res = await w.api('post', '/my-work/mentions/read', 'bob', { all: true }).expect(200);
        expect(res.body).toEqual({ marked: 2, mentioned: 0 });
        // by ref: what cannot be seen is skipped and counts for nothing; a task already read neither
        expect((await w.api('post', '/my-work/mentions/read', 'bob', { refs: [secret.ref, 'RB-1', 'RB-9'] }).expect(200)).body).toEqual({ marked: 0, mentioned: 0 });
        // the hidden mention is still unread for when bob can see the task again
        await w.api('put', '/projects/PR/members', 'ann', { members: [{ kind: 'user', subjectId: 'ann', role: 'admin' }, { kind: 'user', subjectId: 'bob', role: 'member' }] }).expect(200);
        expect((await w.api('get', '/my-work?kind=mentioned', 'bob')).body.items.map((i: { id: string }) => i.id)).toEqual(['PR-1']);
    });
});

describe.each(['memory', 'sql'] as const)('GET /people?project= (%s)', (store) => {
    async function start() {
        const w = await startWorld({ store, users: { ann: ['tasks:use'], bob: ['tasks:use'], cy: ['tasks:use'], dee: ['tasks:use'], tad: ['tasks:admin'], non: ['commands:execute'], off: ['tasks:use'] } });
        await request(w.cli.app).put('/api/v1/qcli/users/off').set('Authorization', `Bearer ${w.tokens.root}`).send({ disabled: true }).expect(200);
        await w.tasks.service.cache!.local.deleteByTag('directory');
        return w;
    }
    const names = (body: { items: Array<{ name: string }> }) => body.items.map((p) => p.name);

    it('a project that is not private: every enabled account with tasks:use or tasks:admin, members or not', async () => {
        const w = await start();
        await makeProject(w, 'ann');
        await w.api('put', '/projects/RB/members', 'ann', { members: [{ kind: 'user', subjectId: 'ann', role: 'admin' }] }).expect(200);
        const res = await w.api('get', '/people?project=RB', 'bob').expect(200);
        // not the disabled account, not the one without tasks permissions; root holds everything (`*`), tasks:admin included
        expect(names(res.body)).toEqual(['ann', 'bob', 'cy', 'dee', 'root', 'tad']);
        expect(res.body.total).toBe(6);
        // the same set may be assigned and mentioned
        const t = await makeTask(w, 'ann', 'RB', { title: 'x', assignees: ['dee', 'tad'], description: '@cy' });
        expect(t.assignees.map((a: { name: string }) => a.name).sort()).toEqual(['dee', 'tad']);
        expect((await w.api('post', '/tasks', 'ann', { project: 'RB', title: 'y', assignees: ['off'] })).status).toBe(400);
        expect((await w.api('post', '/tasks', 'ann', { project: 'RB', title: 'y', description: 'hi @non' })).status).toBe(400);
        expect((await w.api('post', '/tasks', 'ann', { project: 'RB', title: 'y', description: 'hi @tad' })).status).toBe(201);
    });

    it('a private project: its members (by user or by group) and the accounts with tasks:admin (root among them)', async () => {
        const w = await start();
        await makeProject(w, 'ann', { key: 'PR', name: 'Private', private: true });
        await w.api('put', '/projects/PR/members', 'ann', { members: [{ kind: 'user', subjectId: 'ann', role: 'admin' }, { kind: 'user', subjectId: 'bob', role: 'member' }, { kind: 'group', subjectId: 'cys', role: 'viewer' }] }).expect(200);
        const res = await w.api('get', '/people?project=PR', 'ann').expect(200);
        expect(names(res.body)).toEqual(['ann', 'bob', 'cy', 'root', 'tad']);
        // dee holds tasks:use but is no member: nothing here is seen and nobody is named
        expect((await w.api('get', '/people?project=PR', 'dee')).status).toBe(404);
        expect((await w.api('post', '/tasks', 'ann', { project: 'PR', title: 'y', assignees: ['dee'] })).status).toBe(400);
        // an administrator sees it too
        expect(names((await w.api('get', '/people?project=PR', 'tad').expect(200)).body)).toEqual(['ann', 'bob', 'cy', 'root', 'tad']);
    });

    it('pages and a text filter; the project is required; a project that does not exist is 404; no tasks permission is 403', async () => {
        const w = await start();
        await makeProject(w, 'ann');
        const page = await w.api('get', '/people?project=RB&size=2&page=2', 'ann').expect(200);
        expect([page.body.total, names(page.body)]).toEqual([6, ['cy', 'dee']]);
        expect(names((await w.api('get', '/people?project=RB&q=DE', 'ann').expect(200)).body)).toEqual(['dee']);
        expect((await w.api('get', '/people', 'ann')).body).toMatchObject({ error: 'invalid_field', field: 'project' });
        expect((await w.api('get', '/people?project=ZZ', 'ann')).status).toBe(404);
        expect((await w.api('get', '/people?project=RB', 'non')).status).toBe(403);
        void statusOf;
    });
});
