/**
 * The menu badge and the mentions of My work: `GET /my-work/count` (counts only, cached for a moment, dropped by what changes them),
 * `POST /my-work/mentions/read` (task refs or all), and the registry of My work providers as a service another plugin resolves.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { MyWorkProvider } from '../../plugins/tasks/my-work';
import type { TasksService } from '../../plugins/tasks/service';
import { disposeWorlds, makeProject, makeTask, startWorld } from './tasks-api-helpers';

afterEach(disposeWorlds);

const DAY = { timeZone: expect.any(String), today: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) };
const USERS = { ann: ['tasks:use'], bob: ['tasks:use'], none: [] as string[] };

async function start(store: 'memory' | 'sql') {
    const w = await startWorld({ store, users: USERS });
    await makeProject(w, 'ann');
    await w.api('put', '/projects/RB/members', 'ann', { members: [{ kind: 'user', subjectId: 'ann', role: 'admin' }, { kind: 'user', subjectId: 'bob', role: 'member' }] }).expect(200);
    return w;
}
const count = async (w: Awaited<ReturnType<typeof start>>, who: string) => (await w.api('get', '/my-work/count', who)).body;

describe.each(['memory', 'sql'] as const)('My work count and mentions (%s)', (store) => {
    it('answers the counts per kind and the total that is waiting on the person: assigned and mentioned (due is a part of assigned, watching is for information)', async () => {
        const w = await start(store);
        expect(await count(w, 'bob')).toEqual({ total: 0, totals: { assigned: 0, due: 0, mentioned: 0, watching: 0 }, unavailable: [], ...DAY });
        await makeTask(w, 'ann', 'RB', { title: 'One', assignees: ['bob'], dueAt: new Date(Date.now() + 86_400_000).toISOString() });
        await makeTask(w, 'ann', 'RB', { title: 'Two', description: 'ping @bob' });
        await makeTask(w, 'bob', 'RB', { title: 'Three' });
        expect(await count(w, 'bob')).toEqual({ total: 2, totals: { assigned: 1, due: 1, mentioned: 1, watching: 2 }, unavailable: [], ...DAY });
        expect((await count(w, 'ann')).totals).toEqual({ assigned: 0, due: 0, mentioned: 0, watching: 2 });
        expect((await w.api('get', '/my-work/count', 'none')).status).toBe(403);
        expect((await w.api('get', '/my-work/count')).status).toBe(401);
    });

    it('is counts only: no task is read, and a second ask within the moment is answered from the cache', async () => {
        const w = await start(store);
        await makeTask(w, 'ann', 'RB', { title: 'One', assignees: ['bob'] });
        await count(w, 'bob');
        if (store === 'sql') {
            w.statements.length = 0;
            await w.tasks.service.cache!.deleteByTag('lists');
            await count(w, 'bob');
            const sql = w.statements.filter((s) => /Tasks/.test(s));
            expect(sql.length).toBeGreaterThan(0);
            // every statement on the tasks is a COUNT: a badge never loads rows
            for (const s of sql) expect(s, s).toMatch(/COUNT\(\*\)/);
            const before = w.statements.length;
            await count(w, 'bob');
            expect(w.statements.length).toBe(before);
        }
        // any task write drops it: the next ask sees it at once
        expect((await count(w, 'bob')).totals.assigned).toBe(1);
        await makeTask(w, 'ann', 'RB', { title: 'Two', assignees: ['bob'] });
        expect((await count(w, 'bob')).totals.assigned).toBe(2);
        await makeTask(w, 'ann', 'RB', { title: 'Three', assignees: ['ann'] });
        // the counts of one person are not another's
        expect([(await count(w, 'bob')).totals.assigned, (await count(w, 'ann')).totals.assigned]).toEqual([2, 1]);
    });

    it('mentions read: by task ref, by id, all, in any spelling of "all"; what cannot be seen is skipped; the count follows at once and the person is told by an event', async () => {
        const w = await start(store);
        const t1 = await makeTask(w, 'ann', 'RB', { title: 'One', description: 'cc @bob' });
        await makeTask(w, 'ann', 'RB', { title: 'Two', description: 'cc @bob' });
        await makeTask(w, 'ann', 'RB', { title: 'Three', description: 'cc @bob' });
        await makeProject(w, 'ann', { key: 'PR', name: 'Private', private: true });
        const hidden = await makeTask(w, 'ann', 'PR', { title: 'Hidden' });
        expect((await count(w, 'bob')).totals.mentioned).toBe(3);

        const some = await w.api('post', '/my-work/mentions/read', 'bob', { refs: ['rb-1'.toUpperCase(), hidden.ref, 'RB-99', t1.id] }).expect(200);
        // marked counts the caller's mention rows that changed: the one on RB-1 (named twice, by ref and by id), none for what cannot be seen
        expect(some.body).toEqual({ marked: 1, mentioned: 2 });
        expect((await count(w, 'bob')).totals.mentioned).toBe(2);
        expect((await w.api('get', '/my-work?kind=mentioned', 'bob')).body.items.map((i: { id: string }) => i.id).sort()).toEqual(['RB-2', 'RB-3']);
        const read = w.events.filter((e) => e.type === 'task:mentions-read');
        expect(read).toHaveLength(1);
        expect(read[0].data).toMatchObject({ actor: { name: 'bob' }, marked: 1 });

        expect((await w.api('post', '/my-work/mentions/read', 'bob', { all: true }).expect(200)).body).toEqual({ marked: 2, mentioned: 0 });
        // nothing unread: nothing changed, and the person's other windows are not told again
        expect((await w.api('post', '/my-work/mentions/read', 'bob', { all: true }).expect(200)).body).toEqual({ marked: 0, mentioned: 0 });
        expect((await w.api('post', '/my-work/mentions/read', 'bob', { refs: ['RB-1'] }).expect(200)).body).toEqual({ marked: 0, mentioned: 0 });
        expect(w.events.filter((e) => e.type === 'task:mentions-read')).toHaveLength(2);
        await makeTask(w, 'ann', 'RB', { title: 'Four', description: 'cc @bob' });
        // `ids` is the old name of `refs`, and `ids: 'all'` of `all: true`
        expect((await w.api('post', '/my-work/mentions/read', 'bob', { ids: 'all' }).expect(200)).body).toEqual({ marked: 1, mentioned: 0 });
        await makeTask(w, 'ann', 'RB', { title: 'Four b', description: 'cc @bob' });
        expect((await w.api('post', '/my-work/mentions/read', 'bob', { ids: ['RB-5'] }).expect(200)).body).toEqual({ marked: 1, mentioned: 0 });
        // another person's mentions are not touched
        await makeTask(w, 'bob', 'RB', { title: 'Five', description: 'cc @ann' });
        await w.api('post', '/my-work/mentions/read', 'bob', { all: true }).expect(200);
        expect((await count(w, 'ann')).totals.mentioned).toBe(1);
    });

    it('opening a task does not read its mentions (a read never writes); marking them drops the count at once; a bad body is refused; the system has no mentions', async () => {
        const w = await start(store);
        await makeTask(w, 'ann', 'RB', { title: 'One', description: 'cc @bob' });
        expect((await count(w, 'bob')).totals.mentioned).toBe(1);
        await w.api('get', '/tasks/RB-1', 'bob').expect(200);
        expect((await count(w, 'bob')).totals.mentioned).toBe(1);
        await w.api('post', '/my-work/mentions/read', 'bob', { refs: ['RB-1'] }).expect(200);
        expect((await count(w, 'bob')).totals.mentioned).toBe(0);
        for (const body of [{}, { refs: [] }, { refs: 'some' }, { refs: [1] }, { refs: Array.from({ length: 201 }, (_, i) => `RB-${i + 1}`) }]) {
            const res = await w.api('post', '/my-work/mentions/read', 'bob', body);
            expect(res.status, JSON.stringify(body).slice(0, 40)).toBe(400);
            expect(res.body).toMatchObject({ error: 'invalid_field', field: 'refs' });
        }
        expect((await w.api('post', '/my-work/mentions/read', 'none', { all: true })).status).toBe(403);
        const alone = await startWorld({ store, anonymous: true });
        expect((await alone.api('post', '/my-work/mentions/read', undefined, { all: true })).status).toBe(400);
    });

    it('the providers of other plugins are counted too: the service tasks is shared, a provider registered with it is in the count and in the total, a slow one is named', async () => {
        const w = await start(store);
        const tasks = w.cli.builder.pluginServices.get<TasksService>('tasks');
        expect(tasks).toBe(w.tasks.service);
        const provider: MyWorkProvider = { source: 'flows', kinds: ['approval'], list: async () => [], count: async () => ({ approval: 3 }) };
        const off = tasks!.myWork.register(provider);
        expect(await count(w, 'bob')).toEqual({ total: 3, totals: { assigned: 0, due: 0, mentioned: 0, watching: 0, approval: 3 }, unavailable: [], ...DAY });
        off();
        const w2 = await startWorld({ store, users: USERS, configure: (b) => b.setMyWorkTimeout(50) });
        w2.cli.builder.pluginServices.get<TasksService>('tasks')!.myWork.register({ source: 'slow', kinds: ['slow'], list: async () => [], count: () => new Promise(() => undefined) });
        const answer = (await w2.api('get', '/my-work/count', 'bob')).body;
        expect(answer).toMatchObject({ total: 0, unavailable: ['slow'] });
        expect(answer.totals.slow).toBeUndefined();
    });
});
