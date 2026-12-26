/**
 * The permission matrix of section 5 over every route (the table is the shared vectors file): no permission, tasks:use outside a project,
 * viewer, member, project admin and tasks:admin, on a public and on a private project, on both stores. Then what must not differ between a
 * project that is hidden and one that does not exist: the answer, and the reads the plugin makes to give it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { disposeWorlds, startWorld, type TasksWorld } from './tasks-api-helpers';

afterEach(disposeWorlds);

const vectors = JSON.parse(readFileSync(join(__dirname, 'fixtures', '2026-12-26-tasks-vectors.json'), 'utf8'));
const matrix = vectors.permissionMatrix as {
    actors: Record<string, string[]>;
    projects: Record<'public' | 'private', { key: string; private: boolean }>;
    members: Record<string, string>;
    routes: Array<{
        id: string; method: 'GET' | 'POST' | 'PUT' | 'DELETE'; path: string; query?: string; body?: unknown; prepare?: string[]; scope: 'global' | 'project';
        expect: Record<'public' | 'private', Record<string, number>>;
        expectResult?: Record<'public' | 'private', Record<string, { ok: boolean; error?: string } | null>>;
    }>;
};
const ACTORS = Object.keys(matrix.actors);
const NOT_FOUND = { error: 'not_found', message: 'not found' };

interface Fixture {
    key: string;
    kind: 'public' | 'private';
    doneStatusId: string;
}

describe.each(['memory', 'sql'] as const)('the permission matrix (%s)', (store) => {
    let counter = 100;

    async function build() {
        const w = await startWorld({ store, users: matrix.actors });
        const members = (): Array<{ kind: string; subjectId: string; role: string }> => [{ kind: 'user', subjectId: 'root', role: 'admin' }, ...Object.entries(matrix.members).map(([name, role]) => ({ kind: 'user', subjectId: name, role }))];
        const fixtures: Record<string, Fixture> = {};
        const make = async (key: string, kind: 'public' | 'private'): Promise<Fixture> => {
            const created = await w.api('post', '/projects', 'root', { key, name: `Project ${key}`, private: kind === 'private' });
            expect(created.status, `creating ${key}`).toBe(201);
            await w.api('put', `/projects/${key}/members`, 'root', { members: members() }).expect(200);
            return { key, kind, doneStatusId: created.body.statuses.find((s: { name: string }) => s.name === 'Done').id };
        };
        for (const kind of ['public', 'private'] as const) fixtures[kind] = await make(matrix.projects[kind].key, kind);
        return { w, fixtures, make, members };
    }

    it('has every route of section 6 in the table', async () => {
        const have = new Set(matrix.routes.map((r) => `${r.method} ${r.path.replace(/\{[^}]+\}/g, ':p')}`));
        for (const route of [
            'GET /projects', 'POST /projects', 'GET /projects/:p', 'PUT /projects/:p', 'DELETE /projects/:p', 'POST /projects/:p/archive', 'POST /projects/:p/unarchive', 'GET /projects/:p/members', 'PUT /projects/:p/members',
            'GET /projects/:p/statuses', 'POST /projects/:p/statuses', 'PUT /projects/:p/statuses/:p', 'DELETE /projects/:p/statuses/:p', 'PUT /projects/:p/statuses/order', 'GET /projects/:p/labels', 'POST /projects/:p/labels',
            'PUT /projects/:p/labels/:p', 'DELETE /projects/:p/labels/:p', 'GET /projects/:p/board', 'GET /projects/:p/board/:p', 'GET /tasks', 'POST /tasks', 'GET /tasks/:p', 'PUT /tasks/:p', 'DELETE /tasks/:p', 'POST /tasks/:p/move',
            'POST /tasks/bulk', 'GET /tasks/:p/comments', 'POST /tasks/:p/comments', 'PUT /tasks/:p/comments/:p', 'DELETE /tasks/:p/comments/:p', 'GET /tasks/:p/activity', 'PUT /tasks/:p/watch', 'DELETE /tasks/:p/watch', 'GET /my-work', 'GET /my-work/count', 'POST /my-work/mentions/read', 'GET /people',
        ]) expect(have.has(route), route).toBe(true);
    });

    it('every route, every actor, both kinds of project: the status of the table, and 404 is always the same body', async () => {
        const { w, fixtures, make, members } = await build();
        const failures: string[] = [];
        let cases = 0;
        for (const route of matrix.routes) {
            for (const kind of ['public', 'private'] as const) {
                for (const actor of ACTORS) {
                    cases++;
                    let fixture = fixtures[kind];
                    const vars: Record<string, string> = { unique: String(++counter), newKey: `K${++counter}` };
                    const prepare = route.prepare ?? [];
                    if (prepare.includes('project')) fixture = await make(`F${++counter}`, kind);
                    vars.key = fixture.key;
                    vars.doneStatusId = fixture.doneStatusId;
                    if (prepare.includes('archived')) await w.api('post', `/projects/${fixture.key}/archive`, 'root').expect(200);
                    if (prepare.includes('task')) {
                        const t = await w.api('post', '/tasks', 'root', { project: fixture.key, title: 'Prepared' });
                        vars.ref = t.body.ref;
                        vars.version = String(t.body.version);
                    }
                    if (prepare.includes('status')) vars.extraStatusId = (await w.api('post', `/projects/${fixture.key}/statuses`, 'root', { name: `Prepared ${vars.unique}`, category: 'active' })).body.id;
                    if (prepare.includes('label')) vars.labelId = (await w.api('post', `/projects/${fixture.key}/labels`, 'root', { name: `prepared ${vars.unique}` })).body.id;
                    if (prepare.includes('ownComment') || prepare.includes('otherComment')) {
                        // an own comment is the actor's when the actor can comment in the project, else root's
                        const canComment = ['member', 'projectAdmin', 'tasksAdmin'].includes(actor);
                        const author = prepare.includes('ownComment') && canComment ? actor : 'root';
                        const c = await w.api('post', `/tasks/${vars.ref}/comments`, author, { body: 'Prepared comment' });
                        vars.commentId = c.body.id;
                    }
                    const fill = (text: string) => text.replace(/\{(\w+)\}/g, (_, name: string) => vars[name] ?? `{${name}}`);
                    const deep = (value: unknown): unknown => {
                        if (typeof value === 'string') {
                            if (value === '$members') return members();
                            if (value === '$statusIds') return statusIds;
                            const filled = fill(value);
                            return /^\{version\}$/.test(value) ? Number(filled) : filled;
                        }
                        if (Array.isArray(value)) return value.map(deep);
                        if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deep(v)]));
                        return value;
                    };
                    let statusIds: string[] = [];
                    if (JSON.stringify(route.body ?? '').includes('$statusIds')) statusIds = (await w.api('get', `/projects/${fixture.key}/statuses`, 'root')).body.items.map((s: { id: string }) => s.id);
                    const body = route.body === undefined ? undefined : (deep(route.body) as object);
                    const res = await w.api(route.method.toLowerCase() as 'get', `${fill(route.path)}${fill(route.query ?? '')}`, actor, body);
                    const want = route.expect[kind][actor];
                    const label = `${route.id} as ${actor} on the ${kind} project`;
                    if (res.status !== want) failures.push(`${label}: ${res.status}, wanted ${want} ${JSON.stringify(res.body).slice(0, 160)}`);
                    else if (want === 404 && JSON.stringify(res.body) !== JSON.stringify(NOT_FOUND)) failures.push(`${label}: a 404 with another body ${JSON.stringify(res.body)}`);
                    else if (route.expectResult) {
                        const result = route.expectResult[kind][actor];
                        const got = res.body.results?.[0];
                        if (result && (got?.ok !== result.ok || got?.error !== result.error)) failures.push(`${label}: result ${JSON.stringify(got)}, wanted ${JSON.stringify(result)}`);
                    }
                }
            }
        }
        expect(failures).toEqual([]);
        expect(cases).toBe(matrix.routes.length * 2 * ACTORS.length);
    }, 120_000);

    it('the matrix says what the rules say: viewer reads, member writes tasks, admin the project, tasks:admin deletes it', () => {
        const status = (id: string, kind: 'public' | 'private', actor: string) => matrix.routes.find((r) => r.id === id)!.expect[kind][actor];
        expect(status('task.get', 'private', 'outsider')).toBe(404);
        expect(status('task.get', 'public', 'outsider')).toBe(200);
        expect(status('task.update', 'public', 'outsider')).toBe(403);
        expect(status('task.update', 'private', 'viewer')).toBe(403);
        expect(status('task.update', 'private', 'member')).toBe(200);
        expect(status('statuses.post', 'private', 'member')).toBe(403);
        expect(status('statuses.post', 'private', 'projectAdmin')).toBe(201);
        expect(status('project.delete', 'private', 'projectAdmin')).toBe(403);
        expect(status('project.delete', 'private', 'tasksAdmin')).toBe(204);
        for (const route of matrix.routes) for (const kind of ['public', 'private'] as const) expect(route.expect[kind].none, route.id).toBe(403);
    });
});

describe.each(['memory', 'sql'] as const)('hidden is not distinguishable from missing (%s)', (store) => {
    /** Records which store calls a request makes. */
    function record(w: TasksWorld): string[] {
        const log: string[] = [];
        const target = w.tasks.store as unknown as Record<string, unknown>;
        for (const name of Object.getOwnPropertyNames(Object.getPrototypeOf(target))) {
            const original = target[name];
            if (name === 'constructor' || typeof original !== 'function') continue;
            target[name] = (...args: unknown[]) => {
                log.push(name);
                return (original as (...a: unknown[]) => unknown).apply(target, args);
            };
        }
        return log;
    }

    it('the same answer and the same reads for a private project of someone else and a key nobody made, on every route that names a project or a task', async () => {
        const w = await startWorld({ store, users: { ann: ['tasks:use'], bob: ['tasks:use'] } });
        const project = (await w.api('post', '/projects', 'ann', { key: 'PRV', name: 'Private', private: true })).body;
        const task = (await w.api('post', '/tasks', 'ann', { project: 'PRV', title: 'secret' })).body;
        const comment = (await w.api('post', '/tasks/PRV-1/comments', 'ann', { body: 'secret' })).body;
        const log = record(w);
        const missingId = '5b1c1d52-7a0f-4f6e-9c77-0d2f6b7a9e11';
        const cases: Array<[string, string, string, string, object?]> = [
            // [method, hidden path, missing path, label, body]
            ['get', '/projects/PRV', '/projects/ZZ', 'project'],
            ['get', `/projects/${project.id}`, `/projects/${missingId}`, 'project by id'],
            ['put', '/projects/PRV', '/projects/ZZ', 'update project', { name: 'x', expectedVersion: 1 }],
            ['delete', '/projects/PRV?confirm=PRV', '/projects/ZZ?confirm=ZZ', 'delete project'],
            ['post', '/projects/PRV/archive', '/projects/ZZ/archive', 'archive'],
            ['get', '/projects/PRV/members', '/projects/ZZ/members', 'members'],
            ['put', '/projects/PRV/members', '/projects/ZZ/members', 'set members', { members: [] }],
            ['get', '/projects/PRV/board', '/projects/ZZ/board', 'board'],
            ['get', `/projects/PRV/board/${missingId}`, `/projects/ZZ/board/${missingId}`, 'board page'],
            ['get', '/projects/PRV/statuses', '/projects/ZZ/statuses', 'statuses'],
            ['post', '/projects/PRV/statuses', '/projects/ZZ/statuses', 'add status', { name: 'x', category: 'todo' }],
            ['put', `/projects/PRV/statuses/${missingId}`, `/projects/ZZ/statuses/${missingId}`, 'save status', { name: 'x' }],
            ['delete', `/projects/PRV/statuses/${missingId}?moveTo=${missingId}`, `/projects/ZZ/statuses/${missingId}?moveTo=${missingId}`, 'delete status'],
            ['get', '/projects/PRV/labels', '/projects/ZZ/labels', 'labels'],
            ['post', '/projects/PRV/labels', '/projects/ZZ/labels', 'add label', { name: 'x' }],
            ['get', '/tasks?project=PRV', '/tasks?project=ZZ', 'list by project'],
            ['get', '/tasks?parent=PRV-1', '/tasks?parent=ZZ-1', 'list by parent'],
            ['post', '/tasks', '/tasks', 'create task', { project: 'PRV', title: 'x' }],
            ['get', '/tasks/PRV-1', '/tasks/ZZ-1', 'task'],
            ['get', `/tasks/${task.id}`, `/tasks/${missingId}`, 'task by id'],
            ['put', '/tasks/PRV-1', '/tasks/ZZ-1', 'update task', { title: 'x', expectedVersion: 1 }],
            ['put', `/tasks/${task.id}`, `/tasks/${missingId}`, 'update task by id', { title: 'x', expectedVersion: 1 }],
            ['delete', '/tasks/PRV-1?expectedVersion=1', '/tasks/ZZ-1?expectedVersion=1', 'delete task'],
            ['post', '/tasks/PRV-1/move', '/tasks/ZZ-1/move', 'move', { statusId: missingId }],
            ['get', '/tasks/PRV-1/comments', '/tasks/ZZ-1/comments', 'comments'],
            ['post', '/tasks/PRV-1/comments', '/tasks/ZZ-1/comments', 'add comment', { body: 'x' }],
            ['put', `/tasks/PRV-1/comments/${comment.id}`, `/tasks/ZZ-1/comments/${comment.id}`, 'edit comment', { body: 'x' }],
            ['delete', `/tasks/PRV-1/comments/${comment.id}`, `/tasks/ZZ-1/comments/${comment.id}`, 'delete comment'],
            ['get', '/tasks/PRV-1/activity', '/tasks/ZZ-1/activity', 'activity'],
            ['put', '/tasks/PRV-1/watch', '/tasks/ZZ-1/watch', 'watch'],
            ['delete', '/tasks/PRV-1/watch', '/tasks/ZZ-1/watch', 'unwatch'],
            ['get', '/people?project=PRV', '/people?project=ZZ', 'people'],
        ];
        for (const [method, hidden, missing, label, body] of cases) {
            log.length = 0;
            const a = await w.api(method as 'get', hidden, 'bob', body);
            const hiddenReads = [...log];
            log.length = 0;
            const b = await w.api(method as 'get', missing, 'bob', label === 'create task' ? { ...body, project: 'ZZ' } : body);
            const missingReads = [...log];
            expect(a.status, label).toBe(404);
            expect(b.status, label).toBe(404);
            expect(a.body, label).toEqual(NOT_FOUND);
            expect(b.body, label).toEqual(a.body);
            expect(hiddenReads, `${label}: the reads`).toEqual(missingReads);
        }
        // a bulk answer for a hidden task and a missing one, and the reads
        log.length = 0;
        const hiddenBulk = await w.api('post', '/tasks/bulk', 'bob', { refs: ['PRV-1'], set: { priority: 'low' } });
        const hiddenReads = [...log];
        log.length = 0;
        const missingBulk = await w.api('post', '/tasks/bulk', 'bob', { refs: ['ZZ-1'], set: { priority: 'low' } });
        expect(hiddenBulk.body.results[0]).toEqual({ ref: 'PRV-1', ok: false, error: 'not_found', message: 'not found' });
        expect({ ...missingBulk.body.results[0], ref: 'PRV-1' }).toEqual(hiddenBulk.body.results[0]);
        expect(hiddenReads).toEqual([...log]);
        // and the one who may see it gets what is there
        expect((await w.api('get', '/tasks/PRV-1', 'ann')).status).toBe(200);
    });

    it('a hidden project does not show up in a list, a count, a search, a person\'s work or its events', async () => {
        const w = await startWorld({ store, users: { ann: ['tasks:use'], bob: ['tasks:use'] } });
        await w.api('post', '/projects', 'ann', { key: 'PRV', name: 'Private', private: true }).expect(201);
        await w.api('post', '/tasks', 'ann', { project: 'PRV', title: 'needle', assignees: ['ann'] }).expect(201);
        expect((await w.api('get', '/projects', 'bob')).body).toEqual({ items: [], total: 0 });
        expect((await w.api('get', '/tasks?q=needle', 'bob')).body).toEqual({ items: [], total: 0 });
        expect((await w.api('get', '/tasks?q=PRV-1', 'bob')).body).toEqual({ items: [], total: 0 });
        expect((await w.api('get', '/my-work', 'bob')).body.total).toBe(0);
        expect((await w.api('get', '/tasks?assignee=ann', 'bob')).body.total).toBe(0);
    });
});
