/** Tasks through the API on both stores: create, limits, update and the version, subtasks, delete, move, the board, bulk. */
import { afterEach, describe, expect, it } from 'vitest';
import { isRank } from '../../plugins/tasks/ranks';
import { disposeWorlds, makeProject, makeTask, startWorld, statusOf, type TasksWorld } from './tasks-api-helpers';

afterEach(disposeWorlds);

const USERS = { ann: ['tasks:use'], bob: ['tasks:use'], cy: ['tasks:use'], dee: ['tasks:use'], boss: ['tasks:admin'], nobody: [] as string[] };

describe.each(['memory', 'sql'] as const)('tasks (%s)', (store) => {
    let clock = Date.UTC(2026, 11, 26, 12, 0, 0);
    const world = (extra: Parameters<typeof startWorld>[0] = {}) => startWorld({ store, users: USERS, configure: (b) => b.setClock(() => new Date(clock)), ...extra });
    /** A project RB where ann is admin, bob a member, cy a viewer; dee is outside. */
    async function team(w: TasksWorld, over: Record<string, unknown> = {}) {
        const p = await makeProject(w, 'ann', over);
        await w.api('put', '/projects/RB/members', 'ann', { members: [{ kind: 'user', subjectId: 'ann', role: 'admin' }, { kind: 'user', subjectId: 'bob', role: 'member' }, { kind: 'user', subjectId: 'cy', role: 'viewer' }] }).expect(200);
        return (await w.api('get', '/projects/RB', 'ann')).body as typeof p;
    }

    describe('create', () => {
        it('numbers RB-1, RB-2, ..., starts in the first todo status, at the end of the column, reporter and assignees watch', async () => {
            const w = await world();
            const p = await team(w);
            const a = await makeTask(w, 'bob', 'RB', { title: '  First  ', assignees: ['cy', 'ann'], priority: 'high', dueAt: '2026-12-30', startAt: '2026-12-27T08:00:00Z' });
            expect(a).toMatchObject({
                ref: 'RB-1', number: 1, projectKey: 'RB', title: 'First', description: '', priority: 'high', parentId: null, parentRef: null, subtaskCount: 0, completedAt: null, version: 1, source: null,
                dueAt: '2026-12-30T00:00:00.000Z', startAt: '2026-12-27T08:00:00.000Z',
            });
            expect(a.status).toMatchObject({ id: statusOf(p, 'Backlog'), name: 'Backlog', category: 'todo' });
            expect(a.reporter).toMatchObject({ id: w.ids.bob, name: 'bob' });
            expect(a.assignees.map((x: { name: string }) => x.name).sort()).toEqual(['ann', 'cy']);
            const b = await makeTask(w, 'bob', 'RB');
            expect(b.ref).toBe('RB-2');
            expect(b.rank > a.rank).toBe(true);
            expect(isRank(a.rank) && isRank(b.rank)).toBe(true);
            const watchers = await w.tasks.store.listWatchers(a.id);
            expect(watchers.sort()).toEqual([w.ids.ann, w.ids.bob, w.ids.cy].sort());
            const log = (await w.api('get', '/tasks/RB-1/activity', 'ann')).body;
            expect(log.items).toEqual([expect.objectContaining({ kind: 'created', field: null, actor: { id: w.ids.bob, name: 'bob' } })]);
            expect(w.events.at(-1)).toMatchObject({ type: 'task:created' });
            expect((await w.api('get', '/tasks/RB-1', 'bob')).body.watching).toBe(true);
            expect((await w.api('get', '/tasks/RB-1', 'dee')).status).toBe(200); // public project
        });

        it('a task made in a done status is completed; one made in another status is not; the ref is also the id', async () => {
            const w = await world();
            const p = await team(w);
            const done = await makeTask(w, 'bob', 'RB', { statusId: statusOf(p, 'Done') });
            expect(done.completedAt).toBeTruthy();
            expect((await makeTask(w, 'bob', 'RB', { statusId: statusOf(p, 'Review') })).completedAt).toBeNull();
            expect((await w.api('get', `/tasks/${done.id}`, 'bob')).body.ref).toBe('RB-1');
        });

        it('only a member creates, in a project they can see: a viewer is 403, a stranger 404', async () => {
            const w = await world();
            await team(w, { private: true });
            expect((await w.api('post', '/tasks', 'cy', { project: 'RB', title: 'x' })).status).toBe(403);
            expect((await w.api('post', '/tasks', 'dee', { project: 'RB', title: 'x' })).status).toBe(404);
            expect((await w.api('post', '/tasks', 'dee', { project: 'NOPE', title: 'x' })).body).toEqual({ error: 'not_found', message: 'not found' });
            expect((await w.api('post', '/tasks', 'bob', { title: 'x' })).status).toBe(404);
        });

        it('source and sourceRef are for tasks:admin (what created the task when it was not a person)', async () => {
            const w = await world();
            await team(w);
            expect((await w.api('post', '/tasks', 'bob', { project: 'RB', title: 'x', source: 'flows' })).status).toBe(403);
            const made = await w.api('post', '/tasks', 'boss', { project: 'RB', title: 'from a flow', source: 'flows', sourceRef: 'run-1' });
            expect(made.status).toBe(201);
            expect(made.body).toMatchObject({ source: 'flows', sourceRef: 'run-1' });
        });

        it('limits: title 300 characters (code points), description and comment 50,000, 20 assignees, 10 labels, each 400 invalid_field naming the field', async () => {
            const w = await world();
            const p = await team(w);
            const post = (body: Record<string, unknown>) => w.api('post', '/tasks', 'bob', { project: 'RB', title: 'ok', ...body });
            expect((await post({ title: '😀'.repeat(300) })).status).toBe(201);
            const long = await post({ title: '😀'.repeat(301) });
            expect(long.status).toBe(400);
            expect(long.body).toMatchObject({ error: 'invalid_field', field: 'title' });
            expect((await post({ title: '   ' })).body).toMatchObject({ field: 'title' });
            expect((await post({ title: 5 })).body).toMatchObject({ field: 'title' });
            expect((await w.api('post', '/tasks', 'bob', { project: 'RB' })).body).toMatchObject({ field: 'title' });
            expect((await post({ description: 'd'.repeat(50_000) })).status).toBe(201);
            expect((await post({ description: 'd'.repeat(50_001) })).body).toMatchObject({ error: 'invalid_field', field: 'description' });
            // 20 assignees: accounts that can see the project
            const labels: string[] = [];
            for (let i = 0; i < 11; i++) labels.push((await w.api('post', '/projects/RB/labels', 'ann', { name: `l${i}` })).body.id);
            expect((await post({ labels: labels.slice(0, 10) })).status).toBe(201);
            expect((await post({ labels })).body).toMatchObject({ error: 'invalid_field', field: 'labels' });
            const crowd = Array.from({ length: 21 }, (_, i) => `person${i}`);
            expect((await post({ assignees: crowd })).body).toMatchObject({ error: 'invalid_field', field: 'assignees' });
            expect((await post({ assignees: ['bob', 'bob', 'ann'] })).body.assignees).toHaveLength(2);
            expect((await post({ priority: 'asap' })).body).toMatchObject({ field: 'priority' });
            expect((await post({ dueAt: 'tomorrow' })).body).toMatchObject({ field: 'dueAt' });
            expect((await post({ dueAt: '2026-02-31T00:00:00Z' })).body).toMatchObject({ field: 'dueAt' });
            expect((await post({ startAt: '2026-12-30', dueAt: '2026-12-29' })).body).toMatchObject({ field: 'startAt' });
            expect((await post({ statusId: 'nope' })).body).toMatchObject({ field: 'statusId' });
            expect((await post({ labels: ['00000000-0000-4000-8000-000000000001'] })).body).toMatchObject({ field: 'labels' });
            expect((await post({ labels: 'bug' })).body).toMatchObject({ field: 'labels' });
            expect((await post({ colour: 'red' })).body).toMatchObject({ error: 'invalid_field', field: 'colour' });
            // a status of another project
            const other = await makeProject(w, 'ann', { key: 'OT', name: 'Other' });
            expect((await post({ statusId: statusOf(other, 'Done') })).body).toMatchObject({ field: 'statusId' });
            void p;
        });

        it('assignees must be accounts that can see the project: a stranger to a private one, a disabled or unknown one is 400, whichever they are', async () => {
            const w = await world();
            await team(w, { private: true });
            const post = (assignees: string[]) => w.api('post', '/tasks', 'bob', { project: 'RB', title: 'x', assignees });
            const stranger = await post(['dee']);
            const unknown = await post(['ghost']);
            expect(stranger.status).toBe(400);
            expect(stranger.body).toMatchObject({ error: 'invalid_field', field: 'assignees' });
            expect(unknown.body).toMatchObject({ error: 'invalid_field', field: 'assignees' });
            // no permission at all (not even tasks:use)
            expect((await post(['nobody'])).body).toMatchObject({ field: 'assignees' });
            // tasks:admin sees every project, so they can be named
            expect((await post(['boss'])).status).toBe(201);
        });
    });

    describe('update and the version', () => {
        it('changes what is sent, writes one activity row per changed field, bumps the version, keeps the rest', async () => {
            const w = await world();
            const p = await team(w);
            const label = (await w.api('post', '/projects/RB/labels', 'ann', { name: 'bug' })).body;
            const t = await makeTask(w, 'bob', 'RB', { title: 'Old', description: 'was' });
            const res = await w.api('put', '/tasks/RB-1', 'bob', { expectedVersion: 1, title: 'New', description: 'is', priority: 'urgent', assignees: ['cy'], labels: [label.id], dueAt: '2026-12-31', statusId: statusOf(p, 'In progress') });
            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({ title: 'New', description: 'is', priority: 'urgent', version: 2, dueAt: '2026-12-31T00:00:00.000Z', status: { name: 'In progress', category: 'active' } });
            expect(res.body.assignees.map((a: { name: string }) => a.name)).toEqual(['cy']);
            expect(res.body.labels.map((l: { name: string }) => l.name)).toEqual(['bug']);
            expect(res.body.reporter.name).toBe('bob');
            const log = (await w.api('get', '/tasks/RB-1/activity', 'bob')).body.items as Array<{ field: string | null; kind: string; from: unknown; to: unknown }>;
            expect(log.filter((l) => l.kind === 'changed').map((l) => l.field).sort()).toEqual(['assignees', 'description', 'dueAt', 'labels', 'priority', 'status', 'title']);
            const title = log.find((l) => l.field === 'title')!;
            expect([title.from, title.to]).toEqual(['Old', 'New']);
            expect(log.find((l) => l.field === 'status')).toMatchObject({ from: { name: 'Backlog' }, to: { name: 'In progress' } });
            // cy was assigned: they now watch the task
            expect(await w.tasks.store.listWatchers(t.id)).toContain(w.ids.cy);
            // the events carry the names of the changed fields only
            const updated = w.events.filter((e) => e.type === 'task:updated').at(-1)!;
            expect((updated.data.fields as string[]).sort()).toEqual(['assignees', 'description', 'dueAt', 'labels', 'priority', 'title']);
            expect(w.events.filter((e) => e.type === 'task:moved').at(-1)!.data.fields).toEqual(['status']);
            expect(JSON.stringify(updated.data)).not.toMatch(/Old|New|urgent|2026-12-31/);
        });

        it('a write that changes nothing is 200 with the same version and no activity row', async () => {
            const w = await world();
            await team(w);
            await makeTask(w, 'bob', 'RB', { title: 'Same' });
            const res = await w.api('put', '/tasks/RB-1', 'bob', { expectedVersion: 1, title: 'Same' });
            expect(res.body.version).toBe(1);
            expect((await w.api('get', '/tasks/RB-1/activity', 'bob')).body.total).toBe(1);
        });

        it('every write carries expectedVersion; a stale one is 409 conflict with the current task; the same on delete', async () => {
            const w = await world();
            await team(w);
            await makeTask(w, 'bob', 'RB', { title: 'v1' });
            expect((await w.api('put', '/tasks/RB-1', 'bob', { title: 'x' })).body).toMatchObject({ error: 'invalid_field', field: 'expectedVersion' });
            expect((await w.api('put', '/tasks/RB-1', 'bob', { title: 'x', expectedVersion: 0 })).body).toMatchObject({ field: 'expectedVersion' });
            expect((await w.api('put', '/tasks/RB-1', 'bob', { title: 'v2', expectedVersion: 1 })).status).toBe(200);
            const stale = await w.api('put', '/tasks/RB-1', 'ann', { title: 'mine', expectedVersion: 1 });
            expect(stale.status).toBe(409);
            expect(stale.body).toMatchObject({ error: 'conflict', task: { ref: 'RB-1', title: 'v2', version: 2 } });
            expect((await w.api('get', '/tasks/RB-1', 'ann')).body.title).toBe('v2');
            expect((await w.api('delete', '/tasks/RB-1?expectedVersion=1', 'ann')).status).toBe(409);
            expect((await w.api('delete', '/tasks/RB-1', 'ann')).body).toMatchObject({ field: 'expectedVersion' });
            expect((await w.api('delete', '/tasks/RB-1', 'ann', { expectedVersion: 1 })).status).toBe(409);
            expect((await w.api('delete', '/tasks/RB-1?expectedVersion=2', 'ann')).status).toBe(204);
        });

        it('changing the status by PUT puts the task at the end of that column and sets or clears completedAt', async () => {
            const w = await world();
            const p = await team(w);
            const done = statusOf(p, 'Done');
            const t1 = await makeTask(w, 'bob', 'RB');
            await makeTask(w, 'bob', 'RB', { statusId: done });
            const moved = await w.api('put', '/tasks/RB-1', 'bob', { expectedVersion: 1, statusId: done });
            expect(moved.body.completedAt).toBeTruthy();
            const board = (await w.api('get', '/projects/RB/board', 'bob')).body.statuses.find((s: { name: string }) => s.name === 'Done');
            expect(board.items.map((i: { ref: string }) => i.ref)).toEqual(['RB-2', 'RB-1']);
            const back = await w.api('put', '/tasks/RB-1', 'bob', { expectedVersion: 2, statusId: statusOf(p, 'To do') });
            expect(back.body.completedAt).toBeNull();
            void t1;
        });

        it('a done task moved to another done status keeps its completedAt', async () => {
            const w = await world();
            const p = await team(w);
            const t = await makeTask(w, 'bob', 'RB', { statusId: statusOf(p, 'Done') });
            clock += 60_000;
            const res = await w.api('put', '/tasks/RB-1', 'bob', { expectedVersion: 1, statusId: statusOf(p, 'Cancelled') });
            expect(res.body.completedAt).toBe(t.completedAt);
        });

        it('a viewer cannot write (403), a stranger sees nothing (404)', async () => {
            const w = await world();
            await team(w, { private: true });
            await makeTask(w, 'bob', 'RB');
            expect((await w.api('put', '/tasks/RB-1', 'cy', { title: 'x', expectedVersion: 1 })).status).toBe(403);
            expect((await w.api('put', '/tasks/RB-1', 'dee', { title: 'x', expectedVersion: 1 })).status).toBe(404);
            expect((await w.api('put', '/tasks/RB-9', 'bob', { title: 'x', expectedVersion: 1 })).status).toBe(404);
            expect((await w.api('put', '/tasks/rb-1', 'bob', { title: 'x', expectedVersion: 1 })).status).toBe(404);
        });
    });

    describe('subtasks', () => {
        it('one level, same project: a parent has no parent, a task with subtasks cannot become one, never itself', async () => {
            const w = await world();
            await team(w);
            await makeProject(w, 'ann', { key: 'OT', name: 'Other' });
            const parent = await makeTask(w, 'bob', 'RB', { title: 'parent' });
            const child = await makeTask(w, 'bob', 'RB', { title: 'child', parentId: 'RB-1' });
            expect(child).toMatchObject({ parentId: parent.id, parentRef: 'RB-1' });
            expect((await w.api('get', '/tasks/RB-1', 'bob')).body.subtaskCount).toBe(1);
            const bad = async (body: Record<string, unknown>) => (await w.api('post', '/tasks', 'bob', { project: 'RB', title: 'x', ...body })).body;
            expect(await bad({ parentId: 'RB-2' })).toMatchObject({ error: 'invalid_field', field: 'parentId' }); // a subtask itself
            expect(await bad({ parentId: 'RB-99' })).toMatchObject({ field: 'parentId' });
            expect(await bad({ parentId: 'nope' })).toMatchObject({ field: 'parentId' });
            const foreign = await makeTask(w, 'ann', 'OT');
            expect(await bad({ parentId: foreign.id })).toMatchObject({ field: 'parentId' });
            expect(await bad({ parentId: 'OT-1' })).toMatchObject({ field: 'parentId' });
            const put = async (ref: string, body: Record<string, unknown>) => (await w.api('put', `/tasks/${ref}`, 'bob', { expectedVersion: 1, ...body })).body;
            expect(await put('RB-1', { parentId: 'RB-1' })).toMatchObject({ field: 'parentId' }); // itself
            expect(await put('RB-1', { parentId: 'RB-2' })).toMatchObject({ field: 'parentId' }); // it has subtasks, and RB-2 is a subtask
            const other = await makeTask(w, 'bob', 'RB', { title: 'other' });
            expect(await put('RB-3', { parentId: 'RB-1' })).toMatchObject({ parentRef: 'RB-1' });
            // RB-1 has subtasks: it cannot become a subtask of the other one
            expect(await put('RB-1', { parentId: other.ref })).toMatchObject({ field: 'parentId' });
            expect(await put('RB-2', { parentId: null })).toMatchObject({ parentId: null, parentRef: null });
            expect((await w.api('get', '/tasks?parent=RB-1', 'bob')).body.items.map((t: { ref: string }) => t.ref)).toEqual(['RB-3']);
            expect((await w.api('get', '/tasks?parent=none&project=RB', 'bob')).body.items.map((t: { ref: string }) => t.ref).sort()).toEqual(['RB-1', 'RB-2']);
        });
    });

    describe('delete', () => {
        it('is for the project admin, soft: gone for everybody, its subtasks with it, the number never comes back; the cleanup removes it after the retention', async () => {
            const w = await world();
            await team(w);
            await makeTask(w, 'bob', 'RB', { title: 'parent' });
            await makeTask(w, 'bob', 'RB', { title: 'child', parentId: 'RB-1' });
            expect((await w.api('delete', '/tasks/RB-1?expectedVersion=1', 'bob')).status).toBe(403);
            expect((await w.api('delete', '/tasks/RB-1?expectedVersion=1', 'ann')).status).toBe(204);
            await w.api('get', '/tasks/RB-1', 'ann').expect(404);
            await w.api('get', '/tasks/RB-2', 'ann').expect(404);
            expect((await w.api('get', '/tasks', 'ann')).body.total).toBe(0);
            expect((await w.api('get', '/projects/RB/board', 'ann')).body.statuses.every((s: { total: number }) => s.total === 0)).toBe(true);
            expect((await makeTask(w, 'bob', 'RB')).ref).toBe('RB-3');
            expect(w.events.some((e) => e.type === 'task:deleted' && e.data.ref === 'RB-1')).toBe(true);
            // 29 days later: still kept; 31: removed for good
            clock += 29 * 86_400_000;
            expect(await w.tasks.cleanup()).toBe(0);
            clock += 2 * 86_400_000;
            expect(await w.tasks.cleanup()).toBe(2);
            expect(await w.tasks.cleanup()).toBe(0);
            expect((await makeTask(w, 'bob', 'RB')).ref).toBe('RB-4');
        });

        it('deletedTaskDays is a setting', async () => {
            const w = await world({ configure: (b) => b.setClock(() => new Date(clock)).setSettings(() => ({ allowProjectCreation: 'everyone', deletedTaskDays: 2, defaultStatuses: [] })) });
            await team(w);
            await makeTask(w, 'bob', 'RB');
            await w.api('delete', '/tasks/RB-1?expectedVersion=1', 'ann').expect(204);
            clock += 86_400_000;
            expect(await w.tasks.cleanup()).toBe(0);
            clock += 2 * 86_400_000;
            expect(await w.tasks.cleanup()).toBe(1);
        });
    });

    describe('move', () => {
        async function column(w: TasksWorld, status = 'Backlog') {
            return ((await w.api('get', '/projects/RB/board', 'bob')).body.statuses.find((s: { name: string }) => s.name === status).items as Array<{ ref: string }>).map((i) => i.ref);
        }

        it('puts a card before or after another, at the end without neighbours, in the same or another status, without a version', async () => {
            const w = await world();
            const p = await team(w);
            for (let i = 0; i < 4; i++) await makeTask(w, 'bob', 'RB');
            const backlog = statusOf(p, 'Backlog');
            expect(await column(w)).toEqual(['RB-1', 'RB-2', 'RB-3', 'RB-4']);
            const mv = (ref: string, body: Record<string, unknown>) => w.api('post', `/tasks/${ref}/move`, 'bob', body);
            expect((await mv('RB-4', { statusId: backlog, before: 'RB-1' })).body.version).toBe(2);
            expect(await column(w)).toEqual(['RB-4', 'RB-1', 'RB-2', 'RB-3']);
            await mv('RB-4', { statusId: backlog, after: 'RB-2' });
            expect(await column(w)).toEqual(['RB-1', 'RB-2', 'RB-4', 'RB-3']);
            await mv('RB-1', { statusId: backlog });
            expect(await column(w)).toEqual(['RB-2', 'RB-4', 'RB-3', 'RB-1']);
            await mv('RB-3', { statusId: backlog, after: 'RB-2', before: 'RB-4' });
            expect(await column(w)).toEqual(['RB-2', 'RB-3', 'RB-4', 'RB-1']);
            // both in the wrong order: before wins
            await mv('RB-1', { statusId: backlog, after: 'RB-4', before: 'RB-2' });
            expect(await column(w)).toEqual(['RB-1', 'RB-2', 'RB-3', 'RB-4']);
            // by id too
            const id3 = (await w.api('get', '/tasks/RB-3', 'bob')).body.id;
            await mv('RB-4', { statusId: backlog, before: id3 });
            expect(await column(w)).toEqual(['RB-1', 'RB-2', 'RB-4', 'RB-3']);
            // to another status: between its cards
            const inProgress = statusOf(p, 'In progress');
            await mv('RB-1', { statusId: inProgress });
            await mv('RB-2', { statusId: inProgress });
            await mv('RB-3', { statusId: inProgress, before: 'RB-2' });
            expect(await column(w, 'In progress')).toEqual(['RB-1', 'RB-3', 'RB-2']);
            expect(await column(w)).toEqual(['RB-4']);
            // a move that is the same place changes the version but not the order
            await mv('RB-3', { statusId: inProgress, after: 'RB-1' });
            expect(await column(w, 'In progress')).toEqual(['RB-1', 'RB-3', 'RB-2']);
        });

        it('a neighbour that is missing, in another status, itself or not a ref sends the card to the end', async () => {
            const w = await world();
            const p = await team(w);
            for (let i = 0; i < 3; i++) await makeTask(w, 'bob', 'RB');
            await makeTask(w, 'bob', 'RB', { statusId: statusOf(p, 'To do') });
            const backlog = statusOf(p, 'Backlog');
            for (const [i, body] of [{ before: 'RB-99' }, { before: 'RB-4' }, { after: 'RB-4' }, { before: 'RB-1' }, { after: 'zzz' }, { before: 'OT-1' }].entries()) {
                // each time RB-1 goes first, then the move under test
                await w.api('post', '/tasks/RB-1/move', 'bob', { statusId: backlog, before: 'RB-2' });
                await w.api('post', '/tasks/RB-1/move', 'bob', { statusId: backlog, ...body });
                expect((await column(w)).at(-1), `case ${i}`).toBe('RB-1');
            }
        });

        it('checks the status, reads the body strictly, and needs member rights', async () => {
            const w = await world();
            const p = await team(w, { private: true });
            await makeTask(w, 'bob', 'RB');
            const mv = (who: string, body: object) => w.api('post', '/tasks/RB-1/move', who, body);
            expect((await mv('bob', {})).body).toMatchObject({ error: 'invalid_field', field: 'statusId' });
            expect((await mv('bob', { statusId: 'x' })).body).toMatchObject({ field: 'statusId' });
            expect((await mv('bob', { statusId: statusOf(p, 'Done'), place: 1 })).body).toMatchObject({ field: 'place' });
            expect((await mv('cy', { statusId: statusOf(p, 'Done') })).status).toBe(403);
            expect((await mv('dee', { statusId: statusOf(p, 'Done') })).status).toBe(404);
            // into done: completed; out: cleared; the activity records the status change only
            const done = await mv('bob', { statusId: statusOf(p, 'Done') });
            expect(done.body.completedAt).toBeTruthy();
            expect((await mv('bob', { statusId: statusOf(p, 'To do') })).body.completedAt).toBeNull();
            const log = (await w.api('get', '/tasks/RB-1/activity', 'bob')).body.items as Array<{ field: string | null }>;
            expect(log.filter((l) => l.field === 'status')).toHaveLength(2);
            // within a status the order is not a field of the history
            await mv('bob', { statusId: statusOf(p, 'To do') });
            expect(((await w.api('get', '/tasks/RB-1/activity', 'bob')).body.items as unknown[]).length).toBe(log.length);
            expect(w.events.filter((e) => e.type === 'task:moved').map((e) => e.data.fields)).toEqual([['status'], ['status'], ['rank']]);
        });

        it('equal ranks are renumbered before the move, and a rank past 64 characters renumbers the column in the same write', async () => {
            const w = await world();
            const p = await team(w);
            const backlog = statusOf(p, 'Backlog');
            for (let i = 0; i < 4; i++) await makeTask(w, 'bob', 'RB');
            // the store is written directly, behind the plugin's back: the cached board is dropped by hand
            const set = async (id: string, rank: string) => {
                await w.tasks.store.updateTask(id, { set: { rank }, activity: [], watchers: [], mentions: [], now: new Date(clock).toISOString() });
                await w.cli.cache.deleteByPrefix('tasks:');
            };
            const board = async () => (await w.api('get', '/projects/RB/board', 'bob')).body.statuses[0].items as Array<{ id: string; ref: string; rank: string }>;
            const ids = (await board()).map((i) => i.id);
            // the same rank on three cards (two people moved to the same place): the one that sorts last by id is the anchor
            for (const id of ids.slice(0, 3)) await set(id, 'M');
            const tied = (await board()).filter((i) => i.rank === 'M');
            expect(tied).toHaveLength(3);
            const anchor = tied[2];
            const moving = (await board()).find((i) => i.rank !== 'M')!;
            await w.api('post', `/tasks/${moving.ref}/move`, 'bob', { statusId: backlog, before: anchor.ref }).expect(200);
            const after = await board();
            expect(new Set(after.map((i) => i.rank)).size).toBe(4);
            expect(after.map((i) => i.rank)).toEqual(after.map((i) => i.rank).sort());
            expect(after.findIndex((i) => i.ref === moving.ref)).toBe(after.findIndex((i) => i.ref === anchor.ref) - 1);
            // a rank that would grow past 64 characters: between a 64-character rank and the one above it
            const [a, b, c, d] = after.map((i) => i.id);
            await set(a, 'V' + 'z'.repeat(63));
            await set(b, 'W');
            await set(c, 'X');
            await set(d, 'Y');
            const refs = Object.fromEntries((await board()).map((i) => [i.id, i.ref]));
            await w.api('post', `/tasks/${refs[d]}/move`, 'bob', { statusId: backlog, after: refs[a] }).expect(200);
            const long = await board();
            expect(long.map((i) => i.ref)).toEqual([refs[a], refs[d], refs[b], refs[c]]);
            expect(Math.max(...long.map((i) => i.rank.length))).toBeLessThanOrEqual(3);
            expect(long.map((i) => i.rank)).toEqual(long.map((i) => i.rank).sort());
        });
    });

    describe('the board', () => {
        it('gives the first 50 of each status by rank with its total, and pages the rest', async () => {
            const w = await world();
            const p = await team(w);
            for (let i = 0; i < 57; i++) await makeTask(w, 'bob', 'RB', { title: `t${i}` });
            const board = (await w.api('get', '/projects/RB/board', 'cy')).body;
            expect(board.project).toMatchObject({ key: 'RB', archived: false });
            expect(board.statuses.map((s: { name: string }) => s.name)).toEqual(['Backlog', 'To do', 'In progress', 'Review', 'Done', 'Cancelled']);
            const backlog = board.statuses[0];
            expect(backlog.total).toBe(57);
            expect(backlog.items).toHaveLength(50);
            expect(backlog.items[0].ref).toBe('RB-1');
            expect(board.statuses.slice(1).every((s: { total: number; items: unknown[] }) => s.total === 0 && s.items.length === 0)).toBe(true);
            const next = (await w.api('get', `/projects/RB/board/${backlog.id}?page=2&size=50`, 'cy')).body;
            expect(next.total).toBe(57);
            expect(next.items.map((i: { ref: string }) => i.ref)).toEqual(['RB-51', 'RB-52', 'RB-53', 'RB-54', 'RB-55', 'RB-56', 'RB-57']);
            expect((await w.api('get', `/projects/RB/board/${backlog.id}`, 'cy')).body.items).toHaveLength(50);
            expect((await w.api('get', `/projects/RB/board/${backlog.id}?size=20`, 'cy')).body.items).toHaveLength(20);
            expect((await w.api('get', `/projects/RB/board/${backlog.id}?page=x`, 'cy')).body).toMatchObject({ field: 'page' });
            await w.api('get', '/projects/RB/board/00000000-0000-4000-8000-000000000001', 'cy').expect(404);
            // cards carry what a card shows, not the description
            expect(backlog.items[0]).toMatchObject({ title: 't0', priority: 'none', assignees: [], labels: [], subtaskCount: 0 });
            expect(backlog.items[0]).not.toHaveProperty('description');
            void p;
        });
    });

    describe('bulk', () => {
        it('applies one change to up to 200 tasks and answers per task; each task is checked on its own', async () => {
            const w = await world();
            const p = await team(w);
            await makeProject(w, 'ann', { key: 'PV', name: 'Private', private: true });
            const label = (await w.api('post', '/projects/RB/labels', 'ann', { name: 'bug' })).body;
            for (let i = 0; i < 3; i++) await makeTask(w, 'bob', 'RB', { assignees: ['cy'] });
            await makeTask(w, 'ann', 'PV', { title: 'private one' });
            const res = await w.api('post', '/tasks/bulk', 'bob', {
                refs: ['RB-1', 'RB-2', 'RB-3', 'PV-1', 'RB-99', 'bogus', 'RB-1'],
                set: { statusId: statusOf(p, 'Done'), priority: 'low', addAssignees: ['ann'], removeAssignees: ['cy'], addLabels: [label.id], dueAt: '2027-01-02' },
            });
            expect(res.status).toBe(200);
            expect(res.body.results.map((r: { ref: string; ok: boolean; error?: string }) => [r.ref, r.ok, r.error])).toEqual([
                ['RB-1', true, undefined], ['RB-2', true, undefined], ['RB-3', true, undefined],
                ['PV-1', false, 'not_found'], ['RB-99', false, 'not_found'], ['bogus', false, 'not_found'],
            ]);
            expect(res.body).toMatchObject({ succeeded: 3, failed: 3 });
            const one = res.body.results[0].task;
            expect(one).toMatchObject({ priority: 'low', dueAt: '2027-01-02T00:00:00.000Z', version: 2, status: { name: 'Done' } });
            expect(one.completedAt).toBeTruthy();
            expect(one.assignees.map((a: { name: string }) => a.name)).toEqual(['ann']);
            expect(one.labels.map((l: { name: string }) => l.name)).toEqual(['bug']);
            // the private task was not touched, and the answer for it is the one for a task that does not exist
            const hidden = res.body.results[3];
            expect(hidden).toEqual({ ref: 'PV-1', ok: false, error: 'not_found', message: 'not found' });
            expect(res.body.results[4]).toEqual({ ...hidden, ref: 'RB-99' });
            expect((await w.api('get', '/tasks/PV-1', 'ann')).body.version).toBe(1);
        });

        it('a task the caller may see but not write answers forbidden for that task; another project, another rule', async () => {
            const w = await world();
            await team(w);
            await makeTask(w, 'bob', 'RB');
            const res = await w.api('post', '/tasks/bulk', 'cy', { refs: ['RB-1'], set: { priority: 'high' } });
            expect(res.status).toBe(200);
            expect(res.body.results[0]).toMatchObject({ ref: 'RB-1', ok: false, error: 'forbidden' });
            // a status of another project is a per-task problem
            const other = await makeProject(w, 'ann', { key: 'OT', name: 'Other' });
            const bad = await w.api('post', '/tasks/bulk', 'ann', { refs: ['RB-1'], set: { statusId: statusOf(other, 'Done') } });
            expect(bad.body.results[0]).toMatchObject({ ok: false, error: 'invalid_field', field: 'statusId' });
        });

        it('at most 200 refs, at least one, a change that names something, known keys only', async () => {
            const w = await world();
            await team(w);
            const refs = (n: number) => Array.from({ length: n }, (_, i) => `RB-${i + 1}`);
            expect((await w.api('post', '/tasks/bulk', 'bob', { refs: refs(200), set: { priority: 'low' } })).status).toBe(200);
            const over = await w.api('post', '/tasks/bulk', 'bob', { refs: refs(201), set: { priority: 'low' } });
            expect(over.status).toBe(400);
            expect(over.body).toMatchObject({ error: 'invalid_field', field: 'refs' });
            expect((await w.api('post', '/tasks/bulk', 'bob', { refs: [], set: { priority: 'low' } })).body).toMatchObject({ field: 'refs' });
            expect((await w.api('post', '/tasks/bulk', 'bob', { refs: ['RB-1'], set: {} })).body).toMatchObject({ field: 'set' });
            expect((await w.api('post', '/tasks/bulk', 'bob', { refs: ['RB-1'], set: { title: 'x' } })).body).toMatchObject({ field: 'title' });
            expect((await w.api('post', '/tasks/bulk', 'bob', { refs: ['RB-1'], set: { priority: 'now' } })).body).toMatchObject({ field: 'set.priority' });
            expect((await w.api('post', '/tasks/bulk', 'bob', { refs: [5], set: { priority: 'low' } })).body).toMatchObject({ field: 'refs' });
            expect((await w.api('post', '/tasks/bulk', 'bob', { refs: ['RB-1'], set: { addAssignees: 'ann' } })).body).toMatchObject({ field: 'set.addAssignees' });
        });
    });
});
