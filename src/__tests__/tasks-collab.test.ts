/** Comments, mentions, activity, watchers, the task lists and their filters, people and My work through the API, on both stores. */
import { afterEach, describe, expect, it } from 'vitest';
import { disposeWorlds, makeProject, makeTask, startWorld, statusOf, type TasksWorld } from './tasks-api-helpers';

afterEach(disposeWorlds);

const USERS = { ann: ['tasks:use'], bob: ['tasks:use'], cy: ['tasks:use'], dee: ['tasks:use'], boss: ['tasks:admin'] };

describe.each(['memory', 'sql'] as const)('tasks: people and lists (%s)', (store) => {
    let clock = Date.UTC(2026, 11, 26, 12, 0, 0);
    const world = (extra: Parameters<typeof startWorld>[0] = {}) => startWorld({ store, users: USERS, configure: (b) => b.setClock(() => new Date(clock)), ...extra });
    async function team(w: TasksWorld, over: Record<string, unknown> = {}) {
        const p = await makeProject(w, 'ann', over);
        await w.api('put', '/projects/RB/members', 'ann', { members: [{ kind: 'user', subjectId: 'ann', role: 'admin' }, { kind: 'user', subjectId: 'bob', role: 'member' }, { kind: 'user', subjectId: 'cy', role: 'viewer' }] }).expect(200);
        return (await w.api('get', '/projects/RB', 'ann')).body as typeof p;
    }

    describe('comments', () => {
        it('a member comments; the list is paged oldest first with the author; an edit shows editedAt; a delete leaves a tombstone without the text', async () => {
            const w = await world();
            await team(w);
            await makeTask(w, 'bob', 'RB');
            const first = await w.api('post', '/tasks/RB-1/comments', 'bob', { body: 'Looks **good**' });
            expect(first.status).toBe(201);
            expect(first.body).toMatchObject({ body: 'Looks **good**', author: { name: 'bob' }, editedAt: null, deletedAt: null });
            clock += 1000;
            const second = await w.api('post', '/tasks/RB-1/comments', 'ann', { body: 'Thanks' });
            clock += 1000;
            const edited = await w.api('put', `/tasks/RB-1/comments/${first.body.id}`, 'bob', { body: 'Looks great' });
            expect(edited.body).toMatchObject({ body: 'Looks great', editedAt: new Date(clock).toISOString(), deletedAt: null });
            const list = (await w.api('get', '/tasks/RB-1/comments', 'cy')).body;
            expect(list.total).toBe(2);
            expect(list.items.map((c: { author: { name: string } }) => c.author.name)).toEqual(['bob', 'ann']);
            expect((await w.api('get', '/tasks/RB-1/comments?size=1&page=2', 'cy')).body.items[0].id).toBe(second.body.id);
            clock += 1000;
            await w.api('delete', `/tasks/RB-1/comments/${first.body.id}`, 'bob').expect(204);
            const after = (await w.api('get', '/tasks/RB-1/comments', 'cy')).body.items[0];
            expect(after).toMatchObject({ id: first.body.id, body: null, deletedAt: new Date(clock).toISOString() });
            await w.api('put', `/tasks/RB-1/comments/${first.body.id}`, 'bob', { body: 'again' }).expect(404);
            const log = (await w.api('get', '/tasks/RB-1/activity', 'cy')).body.items.map((a: { kind: string }) => a.kind);
            expect(log.filter((k: string) => k.startsWith('comment'))).toEqual(['comment_deleted', 'comment_edited', 'commented', 'commented']);
            expect(w.events.filter((e) => e.type === 'task:commented')).toHaveLength(4);
        });

        it('who may do what: a viewer reads only; a member edits only their own and deletes their own; an admin deletes anyone\'s but edits no one\'s', async () => {
            const w = await world();
            await team(w, { private: true });
            await makeTask(w, 'bob', 'RB');
            const mine = (await w.api('post', '/tasks/RB-1/comments', 'bob', { body: 'bob says' })).body;
            const theirs = (await w.api('post', '/tasks/RB-1/comments', 'ann', { body: 'ann says' })).body;
            expect((await w.api('post', '/tasks/RB-1/comments', 'cy', { body: 'x' })).status).toBe(403);
            expect((await w.api('post', '/tasks/RB-1/comments', 'dee', { body: 'x' })).status).toBe(404);
            expect((await w.api('get', '/tasks/RB-1/comments', 'dee')).status).toBe(404);
            expect((await w.api('put', `/tasks/RB-1/comments/${theirs.id}`, 'bob', { body: 'x' })).status).toBe(403);
            expect((await w.api('delete', `/tasks/RB-1/comments/${theirs.id}`, 'bob')).status).toBe(403);
            expect((await w.api('put', `/tasks/RB-1/comments/${mine.id}`, 'ann', { body: 'x' })).status).toBe(403);
            expect((await w.api('delete', `/tasks/RB-1/comments/${mine.id}`, 'ann')).status).toBe(204);
            expect((await w.api('put', `/tasks/RB-1/comments/${theirs.id}`, 'ann', { body: 'ann again' })).status).toBe(200);
            expect((await w.api('delete', `/tasks/RB-1/comments/${theirs.id}`, 'boss')).status).toBe(204);
            // a comment id of another task, or an unknown one
            await w.api('delete', '/tasks/RB-1/comments/00000000-0000-4000-8000-000000000001', 'ann').expect(404);
        });

        it('a comment is 1 to 50,000 characters', async () => {
            const w = await world();
            await team(w);
            await makeTask(w, 'bob', 'RB');
            const post = (body: unknown) => w.api('post', '/tasks/RB-1/comments', 'bob', { body } as object);
            expect((await post('c'.repeat(50_000))).status).toBe(201);
            expect((await post('c'.repeat(50_001))).body).toMatchObject({ error: 'invalid_field', field: 'body' });
            expect((await post('')).body).toMatchObject({ field: 'body' });
            expect((await post('   ')).body).toMatchObject({ field: 'body' });
            expect((await post(7)).body).toMatchObject({ field: 'body' });
            expect((await w.api('post', '/tasks/RB-1/comments', 'bob', { body: 'x', extra: 1 })).status).toBe(201);
        });
    });

    describe('mentions', () => {
        it('@name in a comment or a description is parsed and checked: someone who cannot see the project is 400, a name that is nobody is plain text', async () => {
            const w = await world();
            await team(w, { private: true });
            await makeTask(w, 'bob', 'RB');
            const ok = await w.api('post', '/tasks/RB-1/comments', 'bob', { body: 'Hi @cy and @ANN, ping @nobody-here, mail me at bob@example.com' });
            expect(ok.status).toBe(201);
            const bad = await w.api('post', '/tasks/RB-1/comments', 'bob', { body: 'Hello @dee' });
            expect(bad.status).toBe(400);
            expect(bad.body).toMatchObject({ error: 'invalid_field', field: 'body' });
            expect((await w.api('put', '/tasks/RB-1', 'bob', { expectedVersion: 1, description: 'cc @dee' })).body).toMatchObject({ error: 'invalid_field', field: 'description' });
            expect((await w.api('post', '/tasks', 'bob', { project: 'RB', title: 'x', description: 'for @dee' })).body).toMatchObject({ field: 'description' });
            // code is not text of people
            expect((await w.api('post', '/tasks/RB-1/comments', 'bob', { body: 'run `ask @dee` or\n```\n@dee\n```' })).status).toBe(201);
            // tasks:admin sees every project, so they may be named
            expect((await w.api('post', '/tasks/RB-1/comments', 'bob', { body: 'fyi @boss' })).status).toBe(201);
        });

        it('keeps the unread mentions for My work until they are marked read (opening a task does not); editing mentions only the new names', async () => {
            const w = await world();
            await team(w);
            await makeTask(w, 'bob', 'RB', { title: 'Plan', description: 'with @cy' });
            const c = (await w.api('post', '/tasks/RB-1/comments', 'bob', { body: 'hello @ann' })).body;
            const mentioned = async (who: string) => (await w.api('get', '/my-work?kind=mentioned', who)).body;
            expect((await mentioned('ann')).items.map((i: { id: string }) => i.id)).toEqual(['RB-1']);
            expect((await mentioned('cy')).total).toBe(1);
            expect((await mentioned('bob')).total).toBe(0);
            // A read never writes: opening the task leaves the mention unread; only the call that says so reads it
            await w.api('get', '/tasks/RB-1', 'ann').expect(200);
            expect((await mentioned('ann')).total).toBe(1);
            expect((await w.api('post', '/my-work/mentions/read', 'ann', { refs: ['RB-1'] }).expect(200)).body).toEqual({ marked: 1, mentioned: 0 });
            expect((await mentioned('ann')).total).toBe(0);
            expect((await mentioned('cy')).total).toBe(1);
            // an edit that keeps @ann and adds @cy mentions cy (once more), not ann
            await w.api('put', `/tasks/RB-1/comments/${c.id}`, 'bob', { body: 'hello @ann and @cy' }).expect(200);
            expect((await mentioned('ann')).total).toBe(0);
            expect((await mentioned('cy')).items).toHaveLength(1);
            expect((await mentioned('cy')).totals.mentioned).toBe(1);
        });
    });

    describe('activity and watching', () => {
        it('lists the history newest first, paged, with who, when, field, from and to', async () => {
            const w = await world();
            const p = await team(w);
            await makeTask(w, 'bob', 'RB', { title: 'one' });
            clock += 5000;
            await w.api('put', '/tasks/RB-1', 'ann', { expectedVersion: 1, title: 'two', priority: 'low' }).expect(200);
            clock += 5000;
            await w.api('post', '/tasks/RB-1/move', 'bob', { statusId: statusOf(p, 'Done') }).expect(200);
            const log = (await w.api('get', '/tasks/RB-1/activity', 'cy')).body;
            expect(log.total).toBe(4);
            expect(log.items.map((a: { kind: string; field: string | null }) => [a.kind, a.field])).toEqual([['changed', 'status'], ['changed', expect.any(String)], ['changed', expect.any(String)], ['created', null]]);
            expect(log.items[0]).toMatchObject({ actor: { name: 'bob' }, at: new Date(clock).toISOString(), from: { name: 'Backlog' }, to: { name: 'Done' } });
            expect(new Set(log.items.slice(1, 3).map((a: { field: string }) => a.field))).toEqual(new Set(['title', 'priority']));
            expect(log.items[1].actor.name).toBe('ann');
            expect((await w.api('get', '/tasks/RB-1/activity?size=2&page=2', 'cy')).body.items).toHaveLength(2);
            expect((await w.api('get', '/tasks/RB-9/activity', 'cy')).status).toBe(404);
        });

        it('watch and unwatch are the caller\'s own; any reader may; the answer says whether they watch', async () => {
            const w = await world();
            await team(w);
            await makeTask(w, 'bob', 'RB');
            expect((await w.api('get', '/tasks/RB-1', 'cy')).body.watching).toBe(false);
            expect((await w.api('put', '/tasks/RB-1/watch', 'cy')).body).toEqual({ watching: true });
            expect((await w.api('get', '/tasks/RB-1', 'cy')).body.watching).toBe(true);
            await w.api('put', '/tasks/RB-1/watch', 'cy').expect(200);
            expect(await w.tasks.store.listWatchers((await w.api('get', '/tasks/RB-1', 'cy')).body.id)).toHaveLength(2);
            expect((await w.api('delete', '/tasks/RB-1/watch', 'cy')).body).toEqual({ watching: false });
            expect((await w.api('get', '/tasks/RB-1', 'cy')).body.watching).toBe(false);
            expect((await w.api('get', '/tasks/RB-1', 'bob')).body.watching).toBe(true);
        });
    });

    describe('the list of tasks', () => {
        async function filled(w: TasksWorld) {
            const p = await team(w);
            await makeProject(w, 'ann', { key: 'PV', name: 'Private', private: true });
            const bug = (await w.api('post', '/projects/RB/labels', 'ann', { name: 'Bug' })).body;
            const day = 86_400_000;
            const iso = (offset: number) => new Date(clock + offset).toISOString();
            clock += 1000;
            await makeTask(w, 'bob', 'RB', { title: 'Write the docs', description: 'about the API', priority: 'low', assignees: ['ann'], dueAt: iso(-day) });
            clock += 1000;
            await makeTask(w, 'bob', 'RB', { title: 'Fix login', priority: 'urgent', assignees: ['bob', 'cy'], labels: [bug.id], dueAt: iso(2 * day), statusId: statusOf(p, 'In progress') });
            clock += 1000;
            await makeTask(w, 'ann', 'RB', { title: 'Ship it', priority: 'medium', statusId: statusOf(p, 'Done'), dueAt: iso(-3 * day) });
            clock += 1000;
            await makeTask(w, 'ann', 'RB', { title: 'Sub of docs', parentId: 'RB-1', assignees: ['ann'] });
            clock += 1000;
            await makeTask(w, 'ann', 'PV', { title: 'Secret plan', priority: 'high' });
            return { p, bug };
        }
        const refs = (res: { body: { items: Array<{ ref: string }> } }) => res.body.items.map((t) => t.ref);

        it('lists across the projects the caller sees, newest change first by default, with the total', async () => {
            const w = await world();
            await filled(w);
            const all = await w.api('get', '/tasks', 'ann');
            expect(all.body.total).toBe(5);
            expect(refs(all)).toEqual(['PV-1', 'RB-4', 'RB-3', 'RB-2', 'RB-1']);
            expect((await w.api('get', '/tasks', 'bob')).body.total).toBe(4);
            expect(refs(await w.api('get', '/tasks', 'boss'))).toHaveLength(5);
            expect(refs(await w.api('get', '/tasks?size=2&page=2', 'ann'))).toEqual(['RB-3', 'RB-2']);
            expect(all.body.items[0]).not.toHaveProperty('description');
        });

        it('filters: project, status, category, assignee (me, name, id), reporter, label, priority, due, parent, q', async () => {
            const w = await world();
            const { bug } = await filled(w);
            const f = async (query: string, who = 'ann') => refs(await w.api('get', `/tasks${query}`, who)).sort();
            expect(await f('?project=PV')).toEqual(['PV-1']);
            expect(await f('?project=RB&status=Done')).toEqual(['RB-3']);
            expect(await f('?status=in progress')).toEqual(['RB-2']);
            expect(await f('?category=todo')).toEqual(['PV-1', 'RB-1', 'RB-4']);
            expect(await f('?category=active')).toEqual(['RB-2']);
            expect(await f('?assignee=me')).toEqual(['RB-1', 'RB-4']);
            expect(await f('?assignee=me', 'bob')).toEqual(['RB-2']);
            expect(await f('?assignee=cy')).toEqual(['RB-2']);
            expect(await f(`?assignee=${w.ids.cy}`)).toEqual(['RB-2']);
            expect(await f('?assignee=ghost')).toEqual([]);
            expect(await f('?reporter=bob')).toEqual(['RB-1', 'RB-2']);
            expect(await f('?reporter=me')).toEqual(['PV-1', 'RB-3', 'RB-4']);
            expect(await f(`?label=${bug.id}`)).toEqual(['RB-2']);
            expect(await f('?label=bug')).toEqual(['RB-2']);
            expect(await f('?priority=urgent')).toEqual(['RB-2']);
            expect(await f('?due=overdue')).toEqual(['RB-1']); // RB-3 is overdue but done
            expect(await f('?due=week')).toEqual(['RB-2']);
            expect(await f('?due=none')).toEqual(['PV-1', 'RB-4']);
            expect(await f('?parent=RB-1')).toEqual(['RB-4']);
            expect(await f('?parent=none&project=RB')).toEqual(['RB-1', 'RB-2', 'RB-3']);
            expect(await f('?q=LOGIN')).toEqual(['RB-2']);
            expect(await f('?q=api')).toEqual(['RB-1']);
            expect(await f('?q=RB-3')).toEqual(['RB-3']);
            expect(await f('?q=100%25')).toEqual([]);
            expect(await f('?assignee=me&category=todo&project=RB')).toEqual(['RB-1', 'RB-4']);
        });

        it('a filter on a project the caller cannot see is 404 like a missing one', async () => {
            const w = await world();
            await filled(w);
            for (const q of ['?project=PV', '?project=NOPE', '?parent=PV-1', '?parent=RB-99']) expect((await w.api('get', `/tasks${q}`, 'bob')).body, q).toEqual({ error: 'not_found', message: 'not found' });
        });

        it('sorts by created, updated, due, priority, title and number, ascending or descending (-), and refuses the rest', async () => {
            const w = await world();
            await filled(w);
            const s = async (sort: string) => refs(await w.api('get', `/tasks?sort=${sort}&project=RB`, 'ann'));
            expect(await s('created')).toEqual(['RB-1', 'RB-2', 'RB-3', 'RB-4']);
            expect(await s('-created')).toEqual(['RB-4', 'RB-3', 'RB-2', 'RB-1']);
            expect(await s('due')).toEqual(['RB-3', 'RB-1', 'RB-2', 'RB-4']);
            expect(await s('-due')).toEqual(['RB-2', 'RB-1', 'RB-3', 'RB-4']);
            expect(await s('-priority')).toEqual(['RB-2', 'RB-3', 'RB-1', 'RB-4']);
            expect(await s('title')).toEqual(['RB-2', 'RB-3', 'RB-4', 'RB-1']);
            expect(await s('number')).toEqual(['RB-1', 'RB-2', 'RB-3', 'RB-4']);
            expect(await s('-number')).toEqual(['RB-4', 'RB-3', 'RB-2', 'RB-1']);
            expect(await s('-updated')).toEqual(['RB-4', 'RB-3', 'RB-2', 'RB-1']);
            for (const bad of ['name', '--created', 'created:desc', '']) {
                const r = await w.api('get', `/tasks?sort=${bad}`, 'ann');
                if (bad === '') expect(r.status).toBe(200);
                else expect(r.body, bad).toMatchObject({ error: 'invalid_field', field: 'sort' });
            }
        });

        it('validates the filters and the paging like the other lists: 400 invalid_field with the field', async () => {
            const w = await world();
            await filled(w);
            for (const [q, field] of [['?category=later', 'category'], ['?priority=asap', 'priority'], ['?due=never', 'due'], ['?page=0', 'page'], ['?page=abc', 'page'], ['?size=0', 'size'], ['?size=101', 'size'], ['?size=2.5', 'size'], ['?status[]=a', 'status']] as const) {
                const r = await w.api('get', `/tasks${q}`, 'ann');
                expect(r.status, q).toBe(400);
                expect(r.body, q).toMatchObject({ error: 'invalid_field', field });
            }
            expect((await w.api('get', '/tasks?size=100', 'ann')).status).toBe(200);
        });

        it('a list is a fixed number of statements however many tasks it holds (SQL), and the board too', async () => {
            if (store !== 'sql') return;
            const w = await world();
            await team(w);
            for (let i = 0; i < 30; i++) await makeTask(w, 'bob', 'RB', { assignees: ['ann', 'cy'] });
            const count = async (path: string) => {
                w.statements.length = 0;
                await w.cli.cache.deleteByPrefix('tasks:');
                const r = await w.api('get', path, 'ann');
                expect(r.status).toBe(200);
                return w.statements.length;
            };
            const small = await count('/tasks?size=3&project=RB');
            const big = await count('/tasks?size=30&project=RB');
            expect(big).toBe(small);
            expect(big).toBeLessThanOrEqual(20);
            const board = await count('/projects/RB/board');
            for (let i = 0; i < 20; i++) await makeTask(w, 'bob', 'RB', { assignees: ['ann'] });
            expect(await count('/projects/RB/board')).toBe(board);
        });
    });

    describe('people', () => {
        it('lists who can be named in a project: accounts that can see it, by name, paged; a stranger to a private project is not there', async () => {
            const w = await world();
            await team(w, { private: true });
            const names = async (query: string, who = 'bob') => ((await w.api('get', `/people?project=RB${query}`, who)).body.items as Array<{ name: string }>).map((p) => p.name);
            // root (all permissions) and tasks:admin see every project; members and group members too
            expect(await names('')).toEqual(['ann', 'boss', 'bob', 'cy', 'root'].sort((a, b) => a.localeCompare(b)));
            expect(await names('&q=B')).toEqual(['boss', 'bob'].sort((a, b) => a.localeCompare(b)));
            expect(await names('&size=2&page=2')).toEqual(['boss', 'cy']);
            expect((await w.api('get', '/people?project=RB', 'bob')).body.total).toBe(5);
            expect((await w.api('get', '/people', 'bob')).body).toMatchObject({ field: 'project' });
            expect((await w.api('get', '/people?project=RB', 'dee')).status).toBe(404);
            // a public project: every account with tasks:use
            await makeProject(w, 'ann', { key: 'OP', name: 'Open' });
            expect(((await w.api('get', '/people?project=OP', 'dee')).body.items as unknown[]).length).toBe(6);
        });
    });

    describe('My work', () => {
        it('assigned (open tasks), due (within three days or overdue), mentioned and watching, the most urgent first, with the count per kind', async () => {
            const w = await world();
            const p = await team(w);
            const day = 86_400_000;
            const iso = (offset: number) => new Date(clock + offset).toISOString();
            clock += 1000;
            await makeTask(w, 'bob', 'RB', { title: 'low and soon', priority: 'low', assignees: ['ann'], dueAt: iso(day) });
            clock += 1000;
            await makeTask(w, 'bob', 'RB', { title: 'urgent', priority: 'urgent', assignees: ['ann'] });
            clock += 1000;
            await makeTask(w, 'bob', 'RB', { title: 'later', priority: 'low', assignees: ['ann'], dueAt: iso(10 * day) });
            clock += 1000;
            await makeTask(w, 'bob', 'RB', { title: 'done', assignees: ['ann'], statusId: statusOf(p, 'Done'), dueAt: iso(-day) });
            clock += 1000;
            await makeTask(w, 'bob', 'RB', { title: 'overdue', priority: 'medium', assignees: ['ann'], dueAt: iso(-2 * day) });
            clock += 1000;
            await makeTask(w, 'bob', 'RB', { title: 'not mine', assignees: ['cy'] });
            await w.api('put', '/tasks/RB-6/watch', 'ann').expect(200);
            const mine = (await w.api('get', '/my-work', 'ann')).body;
            expect(mine.totals).toEqual({ assigned: 4, due: 2, mentioned: 0, watching: 5 });
            expect(mine.unavailable).toEqual([]);
            const order = mine.items.map((i: { kind: string; title: string }) => `${i.kind}:${i.title}`);
            // urgent first (it is in assigned and watching), then medium, then low; the newest first among equals
            expect(order[0]).toMatch(/urgent$/);
            expect(order[1]).toMatch(/urgent$/);
            expect(mine.items[0]).toMatchObject({ id: 'RB-2', subtitle: 'RB-2 · RateBell', url: '/x/tasks?task=RB-2', source: 'tasks', state: 'Backlog', priority: 'urgent' });
            const due = (await w.api('get', '/my-work?kind=due', 'ann')).body;
            expect(due.items.map((i: { title: string }) => i.title)).toEqual(['overdue', 'low and soon']);
            expect(due.total).toBe(2);
            const assigned = await w.api('get', '/my-work?kind=assigned&size=3', 'ann');
            expect(assigned.body.items.map((i: { title: string }) => i.title)).toEqual(['urgent', 'overdue', 'later']);
            expect(assigned.body.total).toBe(4);
            expect((await w.api('get', '/my-work?kind=assigned&size=3&page=2', 'ann')).body.items.map((i: { title: string }) => i.title)).toEqual(['low and soon']);
            expect((await w.api('get', '/my-work', 'dee')).body.total).toBe(0);
            expect((await w.api('get', '/my-work?kind=other', 'ann')).body).toMatchObject({ error: 'invalid_field', field: 'kind' });
            // a task in a project the person lost sight of leaves their work
            await w.api('put', '/projects/RB', 'ann', { private: true, expectedVersion: 1 }).expect(200);
            await w.api('put', '/projects/RB/members', 'ann', { members: [{ kind: 'user', subjectId: 'bob', role: 'admin' }] }).expect(200);
            expect((await w.api('get', '/my-work', 'ann')).body.total).toBe(0);
        });
    });
});
