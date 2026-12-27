/**
 * The tasks MCP tools: their schemas and limits, which are read-only (the server's read-only switch hides and refuses the others), the
 * answers of each through the endpoint with the permissions and project roles of the routes, and the refusals a bad argument gets.
 */
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { disposeWorlds, makeProject, makeTask, startWorld, statusOf, type TasksWorld } from './tasks-api-helpers';

afterEach(disposeWorlds);

const EXEC = 'commands:execute';
const USERS = {
    ann: [EXEC, 'tasks:use'],
    vic: [EXEC, 'tasks:use'],
    mem: [EXEC, 'tasks:use'],
    out: [EXEC, 'tasks:use'],
    non: [EXEC],
};
const TOOLS = ['tasks_my_work', 'tasks_list', 'tasks_get', 'tasks_create', 'tasks_update', 'tasks_move', 'tasks_comment', 'tasks_projects'];
const READS = ['tasks_my_work', 'tasks_list', 'tasks_get', 'tasks_projects'];
const WRITES = ['tasks_create', 'tasks_update', 'tasks_move', 'tasks_comment'];

async function start(store: 'memory' | 'sql' = 'memory', mcp: boolean | { readOnly: boolean } = true) {
    const w = await startWorld({ store, users: USERS, server: { mcp }, configure: (b) => b.setClock(() => new Date('2026-12-27T10:00:00.000Z')).setTimeZone('UTC') });
    await makeProject(w, 'ann');
    const team = ['ann:admin', 'vic:viewer', 'mem:member'].map((x) => ({ kind: 'user', subjectId: x.split(':')[0], role: x.split(':')[1] }));
    await w.api('put', '/projects/RB/members', 'ann', { members: team }).expect(200);
    await w.api('post', '/projects/RB/labels', 'ann', { name: 'Bug' }).expect(201);
    let id = 1;
    const rpc = (method: string, params: unknown, who?: string) => {
        const r = request(w.cli.app).post('/api/qcli/mcp').set('Content-Type', 'application/json').set('Accept', 'application/json, text/event-stream');
        if (who) r.set('Authorization', `Bearer ${w.tokens[who]}`);
        return r.send({ jsonrpc: '2.0', id: id++, method, params });
    };
    const call = async (name: string, args: object, who: string) => (await rpc('tools/call', { name, arguments: args }, who)).body.result;
    const tools = () => w.tasks.mcpProviders[0].getTools();
    return { w, rpc, call, tools };
}

describe('tasks MCP tools', () => {
    it('eight tools, the reads annotated read-only and the writes not, with the limits of the spec in their schemas', async () => {
        const { tools } = await start();
        const list = tools();
        expect(list.map((t) => t.name)).toEqual(TOOLS);
        for (const t of list) {
            expect(t.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
            expect(t.description.length).toBeGreaterThan(30);
            // the service decides, as for the routes
            expect(t.requiredPermissions).toEqual([]);
        }
        for (const n of READS) expect(list.find((t) => t.name === n)!.annotations).toEqual({ readOnlyHint: true });
        for (const n of WRITES) expect(list.find((t) => t.name === n)!.annotations?.readOnlyHint).toBe(false);
        const by = Object.fromEntries(list.map((t) => [t.name, t.inputSchema]));
        expect(by.tasks_create.required).toEqual(['project', 'title']);
        expect(by.tasks_create.properties.title).toMatchObject({ type: 'string', minLength: 1, maxLength: 300 });
        expect(by.tasks_create.properties.description).toMatchObject({ maxLength: 50_000 });
        expect(by.tasks_create.properties.assignees).toMatchObject({ type: 'array', maxItems: 20 });
        expect(by.tasks_create.properties.labels).toMatchObject({ type: 'array', maxItems: 10 });
        expect(by.tasks_create.properties.priority.enum).toEqual(['none', 'low', 'medium', 'high', 'urgent']);
        expect(by.tasks_comment.properties.body).toMatchObject({ maxLength: 50_000, minLength: 1 });
        expect(by.tasks_update.required).toEqual(['ref']);
        expect(by.tasks_update.properties.expectedVersion).toMatchObject({ type: 'integer', minimum: 1 });
        expect(by.tasks_list.properties.size).toMatchObject({ minimum: 1, maximum: 100 });
        expect(by.tasks_list.properties.category.enum).toEqual(['todo', 'active', 'done', 'open']);
        expect(by.tasks_move.required).toEqual(['ref', 'status']);
    });

    it('the server lists all eight to a signed-in account; with read-only on, only the four reads, and the writes are refused by name', async () => {
        const { rpc } = await start();
        const names = async (who: string) => (await rpc('tools/list', {}, who)).body.result.tools.map((t: { name: string }) => t.name).filter((n: string) => n.startsWith('tasks_'));
        expect((await names('ann')).sort()).toEqual([...TOOLS].sort());
        const ro = await start('memory', { readOnly: true });
        const roNames = (await ro.rpc('tools/list', {}, 'ann')).body.result.tools.map((t: { name: string }) => t.name).filter((n: string) => n.startsWith('tasks_'));
        expect(roNames.sort()).toEqual([...READS].sort());
        for (const name of WRITES) {
            const res = await ro.rpc('tools/call', { name, arguments: { ref: 'RB-1', project: 'RB', title: 'x', status: 'Done', body: 'x' } }, 'ann');
            expect(res.body.error?.message, name).toMatch(/not available: the MCP endpoint is read-only/);
        }
        // the reads still answer
        expect((await ro.call('tasks_projects', {}, 'ann')).isError).toBe(false);
    });

    it.each(['memory', 'sql'] as const)('create, get, list, update, move, comment, projects and my work, with the permissions and answers of the routes (%s)', async (store) => {
        const { w, call } = await start(store);
        const created = await call('tasks_create', { project: 'rb', title: 'Fix the login', description: 'see @mem', assignees: ['@mem'], labels: ['bug'], priority: 'high', dueAt: 'tomorrow', status: 'in progress' }, 'ann');
        expect(created.isError).toBe(false);
        expect(created.structuredContent).toMatchObject({ ref: 'RB-1', title: 'Fix the login', priority: 'high', dueAt: '2026-12-28T00:00:00.000Z', status: { name: 'In progress' }, assignees: [{ name: 'mem' }], labels: [{ name: 'Bug' }], version: 1 });
        expect(JSON.parse(created.content[0].text)).toMatchObject({ ref: 'RB-1' });
        // it is the task of the route
        const { watching: _w, ...route } = (await w.api('get', '/tasks/RB-1', 'ann')).body;
        expect(created.structuredContent).toEqual(route);

        const got = await call('tasks_get', { ref: 'rb-1' }, 'mem');
        expect(got.structuredContent).toMatchObject({ ref: 'RB-1', description: 'see @mem', watching: true, comments: { total: 0, items: [] } });
        // a read never writes: mem's mention is still unread after tasks_get (and after the route's GET above)
        expect((await w.api('get', '/my-work?kind=mentioned', 'mem')).body.items.map((i: { id: string }) => i.id)).toEqual(['RB-1']);

        const commented = await call('tasks_comment', { ref: 'RB-1', body: 'hello @ann' }, 'mem');
        expect(commented.structuredContent).toMatchObject({ body: 'hello @ann', author: { name: 'mem' } });
        expect((await call('tasks_get', { ref: 'RB-1' }, 'ann')).structuredContent.comments.total).toBe(1);

        const updated = await call('tasks_update', { ref: 'RB-1', title: 'Fix login', dueAt: 'none', addAssignees: ['ann'], removeAssignees: ['mem'], removeLabels: ['bug'], priority: 'low' }, 'mem');
        expect(updated.isError).toBe(false);
        expect(updated.structuredContent).toMatchObject({ title: 'Fix login', dueAt: null, priority: 'low', assignees: [{ name: 'ann' }], labels: [], version: 2 });
        const stale = await call('tasks_update', { ref: 'RB-1', title: 'Stale', expectedVersion: 1 }, 'mem');
        expect(stale.isError).toBe(true);
        expect(stale.structuredContent).toMatchObject({ error: 'conflict', task: { ref: 'RB-1', version: 2 } });
        const fresh = await call('tasks_update', { ref: 'RB-1', status: 'Review', expectedVersion: 2 }, 'mem');
        expect(fresh.structuredContent).toMatchObject({ status: { name: 'Review' }, version: 3 });

        // my work: RB-1 is assigned to ann (and watched by her); the mention in mem's comment is unread: opening the task does not read it
        const mine = await call('tasks_my_work', { kind: 'assigned' }, 'ann');
        expect(mine.structuredContent).toMatchObject({ total: 1, items: [{ kind: 'assigned', id: 'RB-1', source: 'tasks' }] });
        expect((await call('tasks_my_work', {}, 'ann')).structuredContent).toMatchObject({ totals: { assigned: 1, due: 0, mentioned: 1, watching: 1 } });
        await makeTask(w, 'ann', 'RB', { title: 'Second' });
        const done = statusOf((await w.api('get', '/projects/RB', 'ann')).body, 'Done');
        const moved = await call('tasks_move', { ref: 'RB-1', status: 'done' }, 'mem');
        expect(moved.structuredContent).toMatchObject({ status: { name: 'Done', category: 'done' } });
        const between = await call('tasks_move', { ref: 'RB-2', status: done, after: 'RB-1' }, 'mem');
        expect(between.structuredContent).toMatchObject({ ref: 'RB-2', status: { name: 'Done' } });
        const column = (await w.api('get', `/projects/RB/board/${done}`, 'ann')).body.items.map((t: { ref: string }) => t.ref);
        expect(column).toEqual(['RB-1', 'RB-2']);

        const listed = await call('tasks_list', { project: 'rb', category: 'done', sort: 'number', size: 1 }, 'vic');
        expect(listed.structuredContent).toMatchObject({ total: 2, items: [{ ref: 'RB-1' }] });
        expect((await call('tasks_list', { assignee: 'me' }, 'ann')).structuredContent.items.map((t: { ref: string }) => t.ref)).toEqual(['RB-1']);
        const projects = await call('tasks_projects', {}, 'out');
        expect(projects.structuredContent).toMatchObject({ total: 1, items: [{ key: 'RB', role: 'viewer', labels: ['Bug'], statuses: [{ name: 'Backlog', category: 'todo' }, { name: 'To do', category: 'todo' }, { name: 'In progress', category: 'active' }, { name: 'Review', category: 'active' }, { name: 'Done', category: 'done' }, { name: 'Cancelled', category: 'done' }] }] });
    });

    it('the permissions of the routes: a viewer reads and cannot write, an account without tasks:use gets forbidden, a hidden project is not found like a missing one', async () => {
        const { w, call } = await start();
        await makeProject(w, 'ann', { key: 'PR', name: 'Private', private: true });
        const hidden = await makeTask(w, 'ann', 'PR', { title: 'Hidden' });
        await makeTask(w, 'ann', 'RB', { title: 'Public' });
        for (const [name, args] of [
            ['tasks_create', { project: 'RB', title: 'x' }],
            ['tasks_update', { ref: 'RB-1', title: 'x' }],
            ['tasks_move', { ref: 'RB-1', status: 'Done' }],
            ['tasks_comment', { ref: 'RB-1', body: 'x' }],
        ] as Array<[string, object]>) {
            const viewer = await call(name, args, 'vic');
            expect(viewer.isError, name).toBe(true);
            expect(viewer.structuredContent, name).toMatchObject({ error: 'forbidden' });
            const none = await call(name, args, 'non');
            expect(none.structuredContent, name).toMatchObject({ error: 'forbidden', permission: 'tasks:use' });
        }
        expect((await call('tasks_get', { ref: 'RB-1' }, 'vic')).isError).toBe(false);
        for (const name of READS) expect((await call(name, name === 'tasks_get' ? { ref: 'RB-1' } : {}, 'non')).structuredContent, name).toMatchObject({ error: 'forbidden' });
        const missing = await call('tasks_get', { ref: 'PR-99' }, 'out');
        const unseen = await call('tasks_get', { ref: hidden.ref }, 'out');
        expect(unseen.isError).toBe(true);
        expect(unseen.structuredContent).toEqual(missing.structuredContent);
        expect(unseen.structuredContent).toEqual({ error: 'not_found', message: 'not found' });
        expect((await call('tasks_create', { project: 'PR', title: 'x' }, 'out')).structuredContent).toEqual({ error: 'not_found', message: 'not found' });
        expect((await call('tasks_projects', {}, 'out')).structuredContent.items.map((p: { key: string }) => p.key)).toEqual(['RB']);
        expect((await call('tasks_list', {}, 'out')).structuredContent.items.map((t: { ref: string }) => t.ref)).toEqual(['RB-1']);
    });

    it('bad arguments: the endpoint refuses the unknown, the missing and the mistyped, the service the values out of range', async () => {
        const { rpc, call, w } = await start();
        const refused = async (name: string, args: object) => (await rpc('tools/call', { name, arguments: args }, 'ann')).body.error?.message as string;
        expect(await refused('tasks_create', { project: 'RB' })).toMatch(/missing required argument 'title'/);
        expect(await refused('tasks_create', { project: 'RB', title: 'x', nope: 1 })).toMatch(/unknown argument 'nope'/);
        expect(await refused('tasks_create', { project: 'RB', title: 'x', assignees: 'mem' })).toMatch(/assignees.*array/);
        expect(await refused('tasks_create', { project: 'RB', title: 'x', priority: 'huge' })).toMatch(/must be one of/);
        expect(await refused('tasks_list', { size: 'ten' })).toMatch(/size.*integer/);
        // the limits of the spec are enforced by the service whatever the schema says
        const long = await call('tasks_create', { project: 'RB', title: 'x'.repeat(301) }, 'ann');
        expect(long.structuredContent).toMatchObject({ error: 'invalid_field', field: 'title' });
        expect((await call('tasks_create', { project: 'RB', title: 'x'.repeat(300) }, 'ann')).isError).toBe(false);
        const many = await call('tasks_create', { project: 'RB', title: 'y', assignees: Array.from({ length: 21 }, (_, i) => `u${i}`) }, 'ann');
        expect(many.structuredContent).toMatchObject({ error: 'invalid_field', field: 'assignees' });
        expect((await call('tasks_comment', { ref: 'RB-1', body: 'z'.repeat(50_001) }, 'ann')).structuredContent).toMatchObject({ error: 'invalid_field', field: 'body' });
        expect((await call('tasks_create', { project: 'RB', title: 'd', dueAt: 'someday' }, 'ann')).structuredContent).toMatchObject({ error: 'invalid_field', field: 'due' });
        expect((await call('tasks_list', { size: 500 }, 'ann')).structuredContent).toMatchObject({ error: 'invalid_field', field: 'size' });
        expect((await call('tasks_update', { ref: 'RB-1' }, 'ann')).structuredContent).toMatchObject({ error: 'invalid_request' });
        expect((await call('tasks_move', { ref: 'RB-1', status: 'nowhere' }, 'ann')).structuredContent).toMatchObject({ error: 'invalid_field', field: 'status' });
        expect(w.events.length).toBeGreaterThan(0);
    });
});

describe('the MCP tools without a protected server', () => {
    it('a server without sign-in answers as the system', async () => {
        const w: TasksWorld = await startWorld({ anonymous: true, server: { mcp: true } });
        const rpc = (name: string, args: object) => request(w.cli.app).post('/api/qcli/mcp').set('Content-Type', 'application/json').set('Accept', 'application/json, text/event-stream').send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
        await w.api('post', '/projects', undefined, { key: 'RB', name: 'RateBell' }).expect(201);
        const created = (await rpc('tasks_create', { project: 'RB', title: 'Anyone' })).body.result;
        expect(created.isError).toBe(false);
        expect(created.structuredContent.ref).toBe('RB-1');
    });
});
